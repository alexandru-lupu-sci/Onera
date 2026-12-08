"""2D scalp topography interpolation and dynamic pre/post-stimulus topomap engine.

Conventions:
- MNE planar coordinates (``+x`` right, ``+y`` nose) are Y-inverted into normalized
  ``[0, 1]`` HTML5 Canvas top-down coordinates (``y=0`` nose, ``y=1`` occiput).
- Pre-awakening timeline bounds (``slider_min``, ``t_low``, ``t_high``,
  ``target_stim_min``, ``rejected_intervals``) are in relative minutes
  ``[-total_dur_min, 0.0]`` (``0.0`` = awakening), whereas sub-window lengths
  (``sub_win_sec``, ``pre_win_sec``, ``post_win_sec``) are in seconds.
- ``clean_psd_bundle`` inputs are in ``µV²/Hz`` and require an MNE ``"eeg_info"``
  attached by the caller (e.g., ``session.py``) with >= 3 localized 10-20 EEG channels.
"""

from __future__ import annotations

import base64
import math
from typing import Any

import mne
from mne.viz.topomap import _GridData, _get_pos_outlines
import numpy as np
import pandas as pd
import yasa

from .core import filter_valid_bands, sanitize_json_value
from .io_markers import extract_window_stages_and_markers


def build_topomap_interpolator(info_sub: mne.Info, res: int = 64) -> dict[str, Any]:
    """Build reusable MNE cubic Clough-Tocher interpolator and top-down canvas geometry.

    Args:
        info_sub: Subset ``mne.Info`` containing >= 3 localized EEG channels.
        res: Square interpolation grid resolution (pixels per side).

    Returns:
        Dict with keys ``interp`` (``_GridData``), ``xi``, ``yi``, ``head_mask``, and
        normalized ``[0, 1]`` top-down ``geometry`` (head, nose, ears, sensors).
    """
    pos, outlines = _get_pos_outlines(info_sub, None, sphere=None)
    cx, cy = float(outlines["clip_origin"][0]), float(outlines["clip_origin"][1])
    rx, ry = float(outlines["clip_radius"][0]), float(outlines["clip_radius"][1])
    xs = np.linspace(cx - rx, cx + rx, res)
    ys = np.linspace(cy - ry, cy + ry, res)
    xi, yi = np.meshgrid(xs, ys)
    interp = _GridData(pos, image_interp="cubic", extrapolate="head", origin=(cx, cy), radii=(rx, ry), border="mean")
    # Small radial slack avoids clipping border pixels along the elliptical head outline.
    head_mask = (((xi - cx) / max(rx, 1e-9)) ** 2 + ((yi - cy) / max(ry, 1e-9)) ** 2) <= 1.005

    def _norm_xy(x_arr: Any, y_arr: Any) -> list[list[float]]:
        pts: list[list[float]] = []
        for xv, yv in zip(x_arr, y_arr):
            nx = (float(xv) - (cx - rx)) / (2.0 * rx)
            # Flip MNE bottom-up +y (nose) into top-down HTML5 Canvas y=0 coordinates.
            ny = 1.0 - ((float(yv) - (cy - ry)) / (2.0 * ry))
            pts.append([round(nx, 5), round(ny, 5)])
        return pts

    sensors = []
    for idx, ch_name in enumerate(info_sub.ch_names):
        nx = (float(pos[idx, 0]) - (cx - rx)) / (2.0 * rx)
        # Match outline Y-flip so sensor overlays align with rendered topomap pixels.
        ny = 1.0 - ((float(pos[idx, 1]) - (cy - ry)) / (2.0 * ry))
        sensors.append({"name": ch_name, "x": round(nx, 5), "y": round(ny, 5)})

    geometry = {
        "res": int(res),
        "head": _norm_xy(*outlines["head"]) if "head" in outlines else [],
        "nose": _norm_xy(*outlines["nose"]) if "nose" in outlines else [],
        "ear_left": _norm_xy(*outlines["ear_left"]) if "ear_left" in outlines else [],
        "ear_right": _norm_xy(*outlines["ear_right"]) if "ear_right" in outlines else [],
        "sensors": sensors,
    }
    return {
        "interp": interp,
        "xi": xi,
        "yi": yi,
        "head_mask": head_mask,
        "geometry": geometry,
    }


def _interpolate_band_grid(
    topo_interp: dict[str, Any],
    vals: np.ndarray,
    vlim: tuple[float | None, float | None] | None = None,
) -> dict[str, Any]:
    """Interpolate channel values onto a ``res x res`` (default 64x64) top-down ``uint8`` grid.

    Non-finite sensor inputs and interpolated pixels are imputed with the finite
    channel mean; degenerate limits (``vmax <= vmin``) clamp ``vmax = vmin + 1e-6``.
    Returns ``{vmin, vmax, grid_u8_b64, ch_values}``.
    """
    vals_arr = np.asarray(vals, dtype=np.float64)
    fin_m = np.isfinite(vals_arr)
    mean_v = float(np.mean(vals_arr[fin_m])) if np.any(fin_m) else 0.0
    vals_clean = np.where(fin_m, vals_arr, mean_v)
    grid = topo_interp["interp"].set_values(vals_clean)(topo_interp["xi"], topo_interp["yi"])
    grid = np.where(np.isfinite(grid), grid, mean_v)

    if vlim is not None and vlim[0] is not None and vlim[1] is not None:
        vmin, vmax = float(vlim[0]), float(vlim[1])
    else:
        vmin = float(vlim[0]) if (vlim is not None and vlim[0] is not None) else (float(np.min(vals_clean)) if vals_clean.size else 0.0)
        vmax = float(vlim[1]) if (vlim is not None and vlim[1] is not None) else (float(np.max(vals_clean)) if vals_clean.size else 1.0)
    if not math.isfinite(vmin):
        vmin = 0.0
    if not math.isfinite(vmax) or vmax <= vmin:
        vmax = vmin + 1e-6

    # Flip row order so row 0 corresponds to the top (nose) in HTML5 Canvas ImageData.
    grid_top = grid[::-1, :]
    norm = np.clip((grid_top - vmin) / (vmax - vmin), 0.0, 1.0)
    u8 = np.round(norm * 255.0).astype(np.uint8)
    grid_b64 = base64.b64encode(np.ascontiguousarray(u8).tobytes()).decode("ascii")
    return {
        "vmin": round(vmin, 4),
        "vmax": round(vmax, 4),
        "grid_u8_b64": grid_b64,
        "ch_values": [round(float(v), 4) if math.isfinite(float(v)) else None for v in vals],
    }


def compute_whole_window_topomap_data(
    bp_df: pd.DataFrame,
    clean_psd_bundle: dict[str, Any] | None,
    selected_bands: list[tuple[float, float, str]],
    power_norm_label: str,
    segment_idx: int | None,
    window_min: float,
    recording_label: str = "",
    cached_interp: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute MNE 2D cubic-interpolated topomap grids for whole-window canvas rendering.

    Units follow ``power_norm_label`` (``"%"`` when ``"Relative"`` in label, else
    ``"µV²"``) matching ``bp_df``. Callers passing ``cached_interp`` must ensure its
    channel order matches localized ``clean_psd_bundle["eeg_info"]``. When
    ``status == "ok"``, attaches a non-JSON-serializable ``"_interp"`` object that the
    caller must pop before HTTP/JSON serialization.
    """
    if (
        bp_df is None
        or bp_df.empty
        or clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("eeg_info") is None
        or not selected_bands
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for scalp topography.",
        }

    eeg_info = clean_psd_bundle["eeg_info"]
    bp_indexed = bp_df.set_index("Channel")
    valid_chs = [
        i for i, ch in enumerate(eeg_info["chs"])
        if ch["loc"] is not None
        and bool(np.all(np.isfinite(ch["loc"][:3])))
        and np.any(ch["loc"][:3] != 0)
        and eeg_info["ch_names"][i] in bp_indexed.index
    ]

    if len(valid_chs) < 3:
        return {
            "status": "skipped",
            "message": "Topomap skipped: fewer than 3 EEG channels matched standard 10–20 coordinates.",
        }

    info_sub = mne.pick_info(eeg_info, valid_chs)
    ch_order = info_sub.ch_names
    topo_interp = cached_interp if cached_interp is not None else build_topomap_interpolator(info_sub, res=64)

    is_rel = "Relative" in power_norm_label
    cmap = "viridis"
    unit = "%" if is_rel else "µV²"
    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    title = f"Whole-Window Scalp Topography ({window_min:g} min Average) — {power_norm_label}"
    subtitle = f"Recording: {recording_label} | Awakening #{awake_num} | Clean Epochs: {clean_psd_bundle['n_clean']}"

    bands_out = []
    for _, _, b_name in selected_bands:
        if b_name not in bp_indexed.columns:
            continue
        vals = bp_indexed.loc[ch_order, b_name].to_numpy(dtype=float)
        grid_data = _interpolate_band_grid(topo_interp, vals)
        grid_data["name"] = b_name
        bands_out.append(grid_data)
    if not bands_out:
        return {
            "status": "skipped",
            "message": "Topomap skipped: insufficient frequency bins for selected bands.",
        }

    payload = sanitize_json_value({
        "status": "ok",
        "title": title,
        "subtitle": subtitle,
        "message": "",
        "cmap": cmap,
        "unit": unit,
        "geometry": topo_interp["geometry"],
        "bands": bands_out,
    })
    # Attach non-JSON-serializable interpolator after sanitization so caller can cache and pop it.
    payload["_interp"] = topo_interp
    return payload


def build_topo_precomp(
    clean_psd_bundle: dict[str, Any] | None,
    selected_segment: mne.io.BaseRaw | None,
    awakenings: pd.DataFrame,
    segment_idx: int | None,
    df_markers: pd.DataFrame,
    df_stages: pd.DataFrame,
    event_markers: list[str],
    fs: float,
    selected_bands: list[tuple[float, float, str]],
    is_relative: bool,
    use_median: bool,
    use_fixed_scale: bool,
    sub_win_sec: float,
    awake_marker: str = "",
) -> dict[str, Any] | None:
    """Precompute localized channels, cubic interpolator, fixed-scale limits, and timeline context.

    Returns ``None`` if fewer than 3 localized EEG channels or zero clean epochs/valid
    bands are available. Times in the returned dict use relative minutes ``<= 0.0``
    (``segment_idx`` 0-based; ``fs`` is marker sample rate in Hz; ``sub_win_sec`` in s).
    """
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
        or clean_psd_bundle.get("eeg_info") is None
        or selected_segment is None
        or not selected_bands
    ):
        return None

    eeg_info = clean_psd_bundle["eeg_info"]
    psd_ch_names = clean_psd_bundle["ch_names"]
    valid_chs = [
        i for i, ch in enumerate(eeg_info["chs"])
        if ch["loc"] is not None
        and bool(np.all(np.isfinite(ch["loc"][:3])))
        and np.any(ch["loc"][:3] != 0)
        and eeg_info["ch_names"][i] in psd_ch_names
    ]
    if len(valid_chs) < 3:
        return None
    freqs = clean_psd_bundle["freqs"]
    valid_bands = filter_valid_bands(selected_bands, freqs)
    if not valid_bands:
        return None

    info_sub = mne.pick_info(eeg_info, valid_chs)
    topo_interp = build_topomap_interpolator(info_sub, res=64)
    ch_order = info_sub.ch_names
    ch_indices = [psd_ch_names.index(ch) for ch in ch_order]
    psd_all_uv = clean_psd_bundle["psd_uv"][:, ch_indices, :]
    ep_dur = float(clean_psd_bundle["ep_dur"])
    total_dur_min = float(selected_segment.times[-1]) / 60.0

    ep_start_sec = clean_psd_bundle["ep_start_sec"]
    ep_t0_min = (ep_start_sec / 60.0) - total_dur_min
    ep_t1_min = ((ep_start_sec + ep_dur) / 60.0) - total_dur_min
    ep_center_min = 0.5 * (ep_t0_min + ep_t1_min)
    sub_win_min = float(sub_win_sec) / 60.0

    vlim_map: dict[str, tuple[float, float]] = {}
    if use_fixed_scale:
        # Sample 15 probe windows and 2nd–98th percentiles to anchor stable global color limits
        # without single-epoch outliers compressing the scale.
        step_grid = np.linspace(-total_dur_min, max(-total_dur_min + 0.01, -sub_win_min), 15)
        win_psd_list: list[np.ndarray] = []
        for ws in step_grid:
            we = ws + sub_win_min
            m = (ep_center_min >= ws) & (ep_center_min <= we)
            if not np.any(m):
                m = (ep_t0_min < we) & (ep_t1_min > ws)
            if np.any(m):
                agg = np.median(psd_all_uv[m], axis=0) if use_median else np.mean(psd_all_uv[m], axis=0)
                win_psd_list.append(agg)
        if win_psd_list:
            stacked_psd = np.vstack(win_psd_list)
            bp_all_wins = yasa.bandpower_from_psd(
                stacked_psd, freqs, bands=valid_bands, relative=is_relative
            )
            for _, _, b_name in valid_bands:
                b_vals = bp_all_wins[b_name].to_numpy(dtype=float) * (100.0 if is_relative else 1.0)
                vlim_map[b_name] = (
                    float(np.nanpercentile(b_vals, 2)),
                    float(np.nanpercentile(b_vals, 98)),
                )

    win_stages, win_markers = extract_window_stages_and_markers(
        awakenings=awakenings,
        df_stages=df_stages,
        df_markers=df_markers,
        segment_idx=segment_idx,
        total_dur_min=total_dur_min,
        fs=fs,
        awake_marker=awake_marker,
        event_markers=event_markers,
    )
    target_stim_min: float | None = None
    target_stim_name: str | None = None
    # Iterate without breaking so we select the last experimental stimulus before awakening.
    for wm in win_markers:
        if wm.get("is_exp"):
            target_stim_min = float(wm["time_min"])
            target_stim_name = str(wm["desc"])

    return {
        "topo_interp": topo_interp,
        "ch_order": ch_order,
        "psd_all_uv": psd_all_uv,
        "freqs": freqs,
        "ep_t0_min": ep_t0_min,
        "ep_t1_min": ep_t1_min,
        "ep_center_min": ep_center_min,
        "total_dur_min": total_dur_min,
        "sub_win_min": sub_win_min,
        "is_relative": is_relative,
        "use_median": use_median,
        "use_fixed_scale": use_fixed_scale,
        "vlim_map": vlim_map,
        "win_stages": win_stages,
        "win_markers": win_markers,
        "target_stim_min": target_stim_min,
        "target_stim_name": target_stim_name,
    }


def compute_dynamic_topomap_data(
    topo_precomp: dict[str, Any] | None,
    selected_bands: list[tuple[float, float, str]],
    compare_stim: bool,
    slider_min: float,
    rejected_intervals: list[tuple[float, float]],
    recording_label: str = "",
    segment_idx: int | None = None,
    pre_win_sec: float | None = None,
    post_win_sec: float | None = None,
) -> dict[str, Any]:
    """Compute sliding-window or split-screen topomap grids and relative-minute timeline metadata.

    Falls back to single-window mode with ``fallback_notice`` when ``compare_stim=True``
    but no experimental stimulus marker exists in the pre-awakening window. ``slider_min``
    is in negative relative minutes ``[-total_dur_min, 0.0]``; ``pre_win_sec`` and
    ``post_win_sec`` are in seconds. Returns JSON-safe payload with ``status``, ``rows``,
    ``windows``, and ``timeline``.
    """
    if topo_precomp is None or not selected_bands:
        return {
            "status": "skipped",
            "message": "Topomap skipped: need at least 3 EEG channels with 10–20 coordinates and >= 1 clean epoch.",
            "timeline": None,
        }

    topo_interp = topo_precomp["topo_interp"]
    ch_order = topo_precomp["ch_order"]
    psd_all_uv = topo_precomp["psd_all_uv"]
    freqs = topo_precomp["freqs"]
    ep_t0_min = topo_precomp["ep_t0_min"]
    ep_t1_min = topo_precomp["ep_t1_min"]
    ep_center_min = topo_precomp["ep_center_min"]
    total_dur_min = topo_precomp["total_dur_min"]
    sub_win_min = topo_precomp["sub_win_min"]
    is_relative = topo_precomp["is_relative"]
    use_median = topo_precomp["use_median"]
    use_fixed_scale = topo_precomp["use_fixed_scale"]
    vlim_map = dict(topo_precomp["vlim_map"])
    win_stages = topo_precomp["win_stages"]
    win_markers = topo_precomp["win_markers"]
    target_stim_min = topo_precomp["target_stim_min"]
    target_stim_name = topo_precomp["target_stim_name"]

    fallback_notice = ""
    if compare_stim and target_stim_min is None:
        fallback_notice = (
            "No experimental stimulus marker found in this pre-awakening window. "
            "Displaying standard single-window view instead."
        )

    if compare_stim and target_stim_min is not None:
        pre_min = (float(pre_win_sec) / 60.0) if (pre_win_sec is not None and float(pre_win_sec) > 0) else sub_win_min
        post_min = (float(post_win_sec) / 60.0) if (post_win_sec is not None and float(post_win_sec) > 0) else sub_win_min
        t_low_pre = max(-total_dur_min, target_stim_min - pre_min)
        t_high_pre = target_stim_min
        t_low_post = target_stim_min
        t_high_post = min(0.0, target_stim_min + post_min)

        # Strict one-sided epoch boundaries prevent stimulus-straddling epochs from bleeding between sides.
        mask_pre = (ep_center_min >= t_low_pre) & (ep_t1_min <= t_high_pre)
        if not np.any(mask_pre):
            mask_pre = (ep_t1_min > t_low_pre + 1e-9) & (ep_t0_min < t_high_pre - 1e-9) & (ep_t1_min <= t_high_pre + 1e-9)

        mask_post = (ep_t0_min >= t_low_post) & (ep_center_min <= t_high_post)
        if not np.any(mask_post):
            mask_post = (ep_t0_min >= t_low_post - 1e-9) & (ep_t0_min < t_high_post - 1e-9)

        windows_to_plot = [
            {"label": "BASELINE", "mask": mask_pre, "t_low": t_low_pre, "t_high": t_high_pre},
            {"label": "STIMULATION", "mask": mask_post, "t_low": t_low_post, "t_high": t_high_post},
        ]
    else:
        t_low = float(slider_min)
        t_high = t_low + sub_win_min
        if t_high > 0.0:
            t_high = 0.0
            t_low = max(-total_dur_min, t_high - sub_win_min)
        if t_low < -total_dur_min:
            t_low = -total_dur_min
            t_high = min(0.0, t_low + sub_win_min)

        in_win_mask = (ep_center_min >= t_low) & (ep_center_min <= t_high)
        if not np.any(in_win_mask):
            in_win_mask = (ep_t0_min < t_high) & (ep_t1_min > t_low)

        windows_to_plot = [
            {"label": "", "mask": in_win_mask, "t_low": t_low, "t_high": t_high},
        ]

    eff_bands = filter_valid_bands(selected_bands, freqs)
    if not eff_bands:
        return {
            "status": "skipped",
            "message": "Topomap skipped: insufficient frequency bins for selected bands.",
            "timeline": None,
        }

    for w_item in windows_to_plot:
        m_cur = w_item["mask"]
        w_item["n_clean"] = int(np.sum(m_cur))
        w_item["dur_sec"] = int(round((w_item["t_high"] - w_item["t_low"]) * 60.0))
        if w_item["n_clean"] > 0:
            psd_slice_agg = (
                np.median(psd_all_uv[m_cur], axis=0)
                if use_median else np.mean(psd_all_uv[m_cur], axis=0)
            )
            bp_slice = yasa.bandpower_from_psd(
                psd_slice_agg, freqs, ch_names=ch_order, bands=eff_bands, relative=is_relative
            )
            if is_relative:
                for _, _, b_name in eff_bands:
                    bp_slice[b_name] = bp_slice[b_name] * 100.0
            if "Chan" in bp_slice.columns:
                bp_slice = bp_slice.set_index("Chan")
            w_item["bp_df"] = bp_slice
        else:
            w_item["bp_df"] = None

    # In split-screen dynamic mode, pair-lock color limits across Baseline and Stimulation
    # so visual contrast reflects genuine power differences.
    if not use_fixed_scale and len(windows_to_plot) == 2:
        for _, _, b_name in eff_bands:
            pair_vals = [
                w_item["bp_df"].loc[ch_order, b_name].to_numpy(dtype=float)
                for w_item in windows_to_plot if w_item["bp_df"] is not None
            ]
            if pair_vals:
                concat_vals = np.concatenate(pair_vals)
                vlim_map[b_name] = (float(np.nanmin(concat_vals)), float(np.nanmax(concat_vals)))

    stage_check_time = (
        target_stim_min
        if (compare_stim and target_stim_min is not None)
        else 0.5 * (windows_to_plot[0]["t_low"] + windows_to_plot[0]["t_high"])
    )
    current_stage_label = "Unknown"
    for st_item in win_stages:
        if st_item["st_t0"] <= stage_check_time <= st_item["st_t1"]:
            current_stage_label = st_item["stage"]

    active_stim_label = "None (Baseline)"
    if not (compare_stim and target_stim_min is not None):
        t_low_s = windows_to_plot[0]["t_low"]
        t_high_s = windows_to_plot[0]["t_high"]
        for wm in win_markers:
            if wm["is_exp"]:
                if t_low_s >= wm["time_min"]:
                    active_stim_label = wm["desc"]
                elif t_high_s > wm["time_min"]:
                    active_stim_label = f"{wm['desc']} (Partial Overlap)"

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    if compare_stim and target_stim_min is not None:
        scale_note = "Global Window Scale" if use_fixed_scale else "Pair-Locked Pre/Post Scale"
        d_pre = windows_to_plot[0]["dur_sec"]
        d_post = windows_to_plot[1]["dur_sec"]
        title = f"Split-Screen: Pre- vs. Post-Stimulus ({target_stim_name})"
        subtitle = (
            f"{recording_label} | Awakening #{awake_num} | Stage at Onset: {current_stage_label} | "
            f"Baseline {d_pre}s vs. Stim {d_post}s | {scale_note}"
        )
    else:
        title = (
            f"Time-Resolved Topography: [{windows_to_plot[0]['t_low']:.2f} to {windows_to_plot[0]['t_high']:.2f} min]"
        )
        subtitle = (
            f"{recording_label} | Awakening #{awake_num} | Stage: {current_stage_label} | "
            f"Stimulus: {active_stim_label} | Clean Epochs: {windows_to_plot[0]['n_clean']}"
        )

    cmap = "viridis"
    unit = "%" if is_relative else "µV²"

    rows_out: list[dict[str, Any]] = []
    for win_data in windows_to_plot:
        bp_slice = win_data["bp_df"]
        n_clean = win_data["n_clean"]
        row_label = (
            f"{win_data['label']} ({win_data['dur_sec']}s, n={n_clean})"
            if win_data["label"]
            else f"n={n_clean} epochs"
        )
        bands_row = []
        empty_msg = ""
        if bp_slice is not None and n_clean > 0:
            for _, _, b_name in eff_bands:
                vals = bp_slice.loc[ch_order, b_name].to_numpy(dtype=float)
                vlim = vlim_map.get(b_name, (None, None))
                g = _interpolate_band_grid(topo_interp, vals, vlim=vlim)
                g["name"] = b_name
                bands_row.append(g)
        else:
            empty_msg = (
                f"All epochs in {win_data['label'] or 'window'} "
                f"[{win_data['t_low']:.2f}, {win_data['t_high']:.2f}] min were rejected as artifacts."
            )
        rows_out.append({
            "label": row_label,
            "raw_label": win_data["label"],
            "t_low": round(float(win_data["t_low"]), 4),
            "t_high": round(float(win_data["t_high"]), 4),
            "dur_sec": int(win_data["dur_sec"]),
            "n_clean": int(n_clean),
            "empty_msg": empty_msg,
            "bands": bands_row,
        })

    windows_meta = [
        {
            "label": w["label"],
            "t_low": round(float(w["t_low"]), 4),
            "t_high": round(float(w["t_high"]), 4),
            "dur_sec": int(w["dur_sec"]),
            "n_clean": int(w["n_clean"]),
        }
        for w in windows_to_plot
    ]

    return sanitize_json_value({
        "status": "ok",
        "message": "",
        "fallback_notice": fallback_notice,
        "title": title,
        "subtitle": subtitle,
        "cmap": cmap,
        "unit": unit,
        "geometry": topo_interp["geometry"],
        "rows": rows_out,
        "windows": windows_meta,
        "active_stage": current_stage_label,
        "active_stim": active_stim_label,
        "n_clean": windows_meta[0]["n_clean"],
        "timeline": {
            "total_dur_min": round(float(total_dur_min), 4),
            "sub_win_min": round(float(sub_win_min), 4),
            "stages": win_stages,
            "markers": win_markers,
            "rejected_intervals": [[round(float(a), 5), round(float(b), 5)] for a, b in rejected_intervals],
            "target_stim_min": target_stim_min,
            "target_stim_name": target_stim_name,
            "windows": windows_meta,
        },
    })
