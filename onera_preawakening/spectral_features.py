"""Aperiodic (1/f) decomposition, binned bandpower trajectories, micro-architecture, and asymmetry gradients.

Units & conventions:
- Spectral inputs (``psd_uv``) are in ``uV**2/Hz``; aperiodic fits operate in
  ``log10(P)`` vs ``log10(f)`` space (``power_db = 10 * power_log10``, ``mae`` in
  log10 units, ``bw_hz`` as FWHM).
- Trajectory and event timelines use relative minutes ``[-total_dur_min, 0.0]`` with
  0-based ``segment_idx`` (output ``Awakening``/``awakening_num`` are 1-based).
- Micro-architecture scales MNE ``BaseRaw`` Volts by ``1e6`` to uV for YASA detectors.
- Asymmetry uses natural-log contrasts: hemispheric ``ln(R) - ln(L)`` and
  anterior-posterior ``ln(Anterior) - ln(Posterior)`` plus linear ``Anterior / Posterior``.
"""

from __future__ import annotations

import logging
import math
import re
from typing import Any

import mne
import numpy as np
import pandas as pd
from scipy import optimize as scipy_optimize
from scipy import signal as scipy_signal
import yasa

from .core import build_backward_bin_edges, detect_lr_pairs, df_to_records, filter_valid_bands, sanitize_json_value
from .dsp_core import aggregate_psd_uv
from .extended_analysis import (
    compute_posterior_hot_zone,
    compute_so_spindle_coupling,
    extract_window_ma_summary,
)


def _fit_single_spectrum_1f(
    freqs: np.ndarray,
    psd_uv: np.ndarray,
    fmin: float = 1.0,
    fmax: float = 40.0,
    max_n_peaks: int = 6,
    min_peak_height: float = 0.12,
    bw_limits: tuple[float, float] = (0.5, 6.0),
) -> dict[str, Any] | None:
    """Fit FOOOF-style log-log aperiodic (``1/f``) baseline plus Gaussian oscillatory peaks.

    Fits ``log10(P) = offset - exponent * log10(f) + sum Gaussians`` across four stages
    (robust ``soft_l1`` baseline -> iterative MAD-thresholded peak extraction -> bounded
    multi-Gaussian fit pruning ``< 0.75 * min_peak_height`` or boundary-pinned peaks ->
    OLS refit + iterative joint bounded refinement dropping edge-sliding peaks with
    ``exponent`` in ``[-2, 8]``). Returns ``None`` if ``< 6`` finite positive bins lie
    in ``[fmin, fmax]`` Hz; otherwise returns dict with ``freqs``, ``exponent``,
    ``offset``, ``r_squared``, ``mae`` (log10 units), sorted ``peaks``,
    ``aperiodic_db``, ``full_fit_db``, and ``periodic_db``.
    """
    f_arr = np.asarray(freqs, dtype=np.float64)
    p_arr = np.asarray(psd_uv, dtype=np.float64)
    lo = max(float(fmin), float(f_arr[0]) if f_arr.size else 0.5, 0.5)
    hi = min(float(fmax), float(f_arr[-1]) if f_arr.size else 40.0)
    mask = (f_arr >= lo) & (f_arr <= hi) & np.isfinite(p_arr) & (p_arr > 0)
    if np.sum(mask) < 6:
        return None

    f_sub = f_arr[mask]
    log_f = np.log10(f_sub)
    y = np.log10(np.maximum(p_arr[mask], 1e-12))

    slope0, intercept0 = np.polyfit(log_f, y, 1)
    init_ap = np.array([intercept0, max(0.0, -slope0)], dtype=np.float64)
    res_rob = scipy_optimize.least_squares(
        lambda params: (params[0] - params[1] * log_f) - y,
        init_ap,
        loss="soft_l1",
        f_scale=0.1,
    )
    ap_off0, ap_exp0 = float(res_rob.x[0]), float(res_rob.x[1])
    ap0_curve = ap_off0 - ap_exp0 * log_f

    flat_res = y - ap0_curve
    # 2.3548 = 2*sqrt(2*ln(2)) converts Gaussian FWHM (bw_limits) to standard deviation sigma.
    sigma_lo = max(0.15, float(bw_limits[0]) / 2.3548)
    sigma_hi = max(sigma_lo + 0.1, float(bw_limits[1]) / 2.3548)
    df_step = float(np.median(np.diff(f_sub))) if len(f_sub) > 1 else 0.25
    f_lo = float(f_sub[0])
    f_hi = float(f_sub[-1])
    # Reject Gaussians whose center slides within half a frequency bin of either fit-range edge.
    edge_margin = max(1e-3, min(0.5 * df_step, 0.25))
    min_ret = float(min_peak_height) * 0.75

    def _is_valid_peak(c_k: float, a_k: float) -> bool:
        return a_k >= min_ret and (f_lo + edge_margin) < c_k < (f_hi - edge_margin)

    peaks_init: list[tuple[float, float, float]] = []
    work_res = flat_res.copy()
    for _ in range(max_n_peaks):
        # 1.4826 scales MAD to match standard deviation for normally distributed residuals.
        mad = float(np.median(np.abs(work_res - np.median(work_res)))) * 1.4826
        thresh = max(float(min_peak_height), 1.5 * mad)
        cand_pks, _ = scipy_signal.find_peaks(work_res, height=thresh)
        if cand_pks.size == 0:
            break
        pk_idx = int(cand_pks[int(np.argmax(work_res[cand_pks]))])
        pk_val = float(work_res[pk_idx])
        cf = float(f_sub[pk_idx])
        half_lvl = 0.5 * pk_val
        li = pk_idx
        while li > 0 and work_res[li] > half_lvl:
            li -= 1
        ri = pk_idx
        while ri < len(work_res) - 1 and work_res[ri] > half_lvl:
            ri += 1
        fwhm = max(df_step, float(f_sub[ri] - f_sub[li]))
        sig = float(np.clip(fwhm / 2.3548, sigma_lo, sigma_hi))
        peaks_init.append((cf, pk_val, sig))
        work_res = work_res - pk_val * np.exp(-0.5 * ((f_sub - cf) / sig) ** 2)

    peaks_final: list[dict[str, float]] = []
    retained_params: list[tuple[float, float, float]] = []
    g_total = np.zeros_like(y)
    if peaks_init:
        p0_list: list[float] = []
        lb_list: list[float] = []
        ub_list: list[float] = []
        for cf, amp, sig in peaks_init:
            p0_list.extend([cf, amp, sig])
            lb_list.extend([max(lo, cf - 2.0), 0.01, sigma_lo])
            ub_list.extend([min(hi, cf + 2.0), max(amp * 2.5, 1.5), sigma_hi])
        p0 = np.asarray(p0_list, dtype=np.float64)
        lb = np.asarray(lb_list, dtype=np.float64)
        ub = np.asarray(ub_list, dtype=np.float64)
        n_pk = len(peaks_init)

        def _gauss_sum(params: np.ndarray) -> np.ndarray:
            acc = np.zeros_like(f_sub)
            for k in range(n_pk):
                c_k, a_k, s_k = params[3 * k], params[3 * k + 1], params[3 * k + 2]
                acc += a_k * np.exp(-0.5 * ((f_sub - c_k) / s_k) ** 2)
            return acc

        try:
            opt = scipy_optimize.least_squares(
                lambda params: _gauss_sum(params) - flat_res,
                p0,
                bounds=(lb, ub),
                max_nfev=300,
            )
            best_p = opt.x
        except Exception:
            best_p = p0

        for k in range(n_pk):
            c_k = float(best_p[3 * k])
            a_k = float(best_p[3 * k + 1])
            s_k = float(best_p[3 * k + 2])
            if _is_valid_peak(c_k, a_k):
                retained_params.append((c_k, a_k, s_k))
                g_total += a_k * np.exp(-0.5 * ((f_sub - c_k) / s_k) ** 2)

    y_ap_target = y - g_total
    A = np.vstack([np.ones_like(log_f), -log_f]).T
    coef, _, _, _ = np.linalg.lstsq(A, y_ap_target, rcond=None)
    ap_offset = float(coef[0])
    ap_exponent = float(coef[1])

    while retained_params:
        n_ret = len(retained_params)
        jp0: list[float] = [ap_offset, float(np.clip(ap_exponent, -2.0, 8.0))]
        jlb: list[float] = [-np.inf, -2.0]
        jub: list[float] = [np.inf, 8.0]
        for c_k, a_k, s_k in retained_params:
            jp0.extend([c_k, a_k, s_k])
            jlb.extend([max(lo, c_k - 2.0), 0.01, sigma_lo])
            jub.extend([min(hi, c_k + 2.0), max(a_k * 2.5, 1.5), sigma_hi])

        def _joint_res(params: np.ndarray) -> np.ndarray:
            acc = params[0] - params[1] * log_f
            for k in range(n_ret):
                c_k, a_k, s_k = params[2 + 3 * k], params[2 + 3 * k + 1], params[2 + 3 * k + 2]
                acc = acc + a_k * np.exp(-0.5 * ((f_sub - c_k) / s_k) ** 2)
            return acc - y

        try:
            jopt = scipy_optimize.least_squares(
                _joint_res,
                np.asarray(jp0, dtype=np.float64),
                bounds=(np.asarray(jlb, dtype=np.float64), np.asarray(jub, dtype=np.float64)),
                max_nfev=200,
            )
            jbest = jopt.x
        except Exception:
            for c_k, a_k, s_k in retained_params:
                peaks_final.append({
                    "cf_hz": round(c_k, 2),
                    "power_log10": round(a_k, 4),
                    "power_db": round(a_k * 10.0, 2),
                    "bw_hz": round(s_k * 2.3548, 2),
                })
            break

        next_params: list[tuple[float, float, float]] = []
        for k in range(n_ret):
            c_k = float(jbest[2 + 3 * k])
            a_k = float(jbest[2 + 3 * k + 1])
            s_k = float(jbest[2 + 3 * k + 2])
            if _is_valid_peak(c_k, a_k):
                next_params.append((c_k, a_k, s_k))

        if len(next_params) == n_ret:
            ap_offset = float(jbest[0])
            ap_exponent = float(jbest[1])
            g_total = np.zeros_like(y)
            for c_k, a_k, s_k in next_params:
                g_total += a_k * np.exp(-0.5 * ((f_sub - c_k) / s_k) ** 2)
                peaks_final.append({
                    "cf_hz": round(c_k, 2),
                    "power_log10": round(a_k, 4),
                    "power_db": round(a_k * 10.0, 2),
                    "bw_hz": round(s_k * 2.3548, 2),
                })
            break

        # Drop boundary-sliding or sub-threshold Gaussians and refit aperiodic baseline/remaining peaks.
        retained_params = next_params
        g_total = np.zeros_like(y)
        for c_k, a_k, s_k in retained_params:
            g_total += a_k * np.exp(-0.5 * ((f_sub - c_k) / s_k) ** 2)
        coef, _, _, _ = np.linalg.lstsq(A, y - g_total, rcond=None)
        ap_offset = float(coef[0])
        ap_exponent = float(coef[1])
        peaks_final = []

    if peaks_final:
        peaks_final.sort(key=lambda pk: pk["power_db"], reverse=True)

    ap_line = ap_offset - ap_exponent * log_f
    y_fit = ap_line + g_total

    ss_res = float(np.sum((y - y_fit) ** 2))
    ss_tot = float(np.sum((y - np.mean(y)) ** 2))
    r_squared = float(np.clip(1.0 - ss_res / max(ss_tot, 1e-12), 0.0, 1.0))
    mae = float(np.mean(np.abs(y - y_fit)))

    return {
        "freqs": np.round(f_sub, 4).tolist(),
        "exponent": round(ap_exponent, 4),
        "offset": round(ap_offset, 4),
        "r_squared": round(r_squared, 4),
        "mae": round(mae, 4),
        "peaks": peaks_final,
        "aperiodic_db": np.round(ap_line * 10.0, 4).tolist(),
        "full_fit_db": np.round(y_fit * 10.0, 4).tolist(),
        "periodic_db": np.round(g_total * 10.0, 4).tolist(),
    }


def compute_aperiodic_decomposition(
    clean_psd_bundle: dict[str, Any] | None,
    use_median: bool = False,
    fmin: float = 1.0,
    fmax: float = 40.0,
    rec_label: str = "",
    segment_idx: int | None = None,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Fit ``1/f`` slope/offset and Gaussian peaks on mean and per-channel ``uV**2/Hz`` PSDs.

    Constrains fitting range to ``[max(0.5, fmin), min(freqs[-1], max(lo+4, fmax))]`` Hz.
    Returns ``(json_payload, per_channel_aperiodic_df)``.
    """
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for aperiodic 1/f decomposition.",
        }, pd.DataFrame()

    freqs = np.asarray(clean_psd_bundle["freqs"], dtype=np.float64)
    ch_names = list(clean_psd_bundle["ch_names"])
    if freqs.size < 6 or not ch_names:
        return {"status": "empty", "message": "Insufficient frequency bins for 1/f fit."}, pd.DataFrame()

    lo = max(0.5, float(fmin))
    hi = min(float(freqs[-1]), max(lo + 4.0, float(fmax)))

    psd_ch = aggregate_psd_uv(clean_psd_bundle, use_median=use_median)
    # Geometric mean across channels matches compute_psd_curve_summary (mean of channel dB) to prevent Jensen offset.
    mean_psd = np.power(10.0, np.mean(np.log10(np.maximum(psd_ch, 1e-12)), axis=0))
    mean_fit = _fit_single_spectrum_1f(freqs, mean_psd, fmin=lo, fmax=hi)
    if mean_fit is None:
        return {"status": "empty", "message": "Fitting range contains too few frequency bins."}, pd.DataFrame()

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    fit_range_str = f"{lo:g}-{hi:g}"
    rows: list[dict[str, Any]] = []

    for ci, ch in enumerate(ch_names):
        fit_ch = _fit_single_spectrum_1f(freqs, psd_ch[ci], fmin=lo, fmax=hi)
        if fit_ch is None:
            continue
        pks = fit_ch["peaks"]
        p0 = pks[0] if pks else None
        all_pks_str = "; ".join(f"{pk['cf_hz']:.1f} Hz ({pk['power_db']:+.1f} dB)" for pk in pks) if pks else "None"
        rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Channel": ch,
            "Fit_Range_Hz": fit_range_str,
            "Exponent": fit_ch["exponent"],
            "Offset": fit_ch["offset"],
            "R2": fit_ch["r_squared"],
            "MAE": fit_ch["mae"],
            "N_Peaks": len(pks),
            "Primary_Peak_Hz": p0["cf_hz"] if p0 else None,
            "Primary_Peak_Power_dB": p0["power_db"] if p0 else None,
            "Primary_Peak_BW_Hz": p0["bw_hz"] if p0 else None,
            "All_Peaks": all_pks_str,
        })

    ap_df = pd.DataFrame(rows)
    summary = {
        "mean_exponent": mean_fit["exponent"],
        "mean_offset": mean_fit["offset"],
        "mean_r2": mean_fit["r_squared"],
        "ch_mean_exponent": round(float(ap_df["Exponent"].mean()), 4) if not ap_df.empty else mean_fit["exponent"],
        "ch_mean_r2": round(float(ap_df["R2"].mean()), 4) if not ap_df.empty else mean_fit["r_squared"],
        "n_peaks_mean": len(mean_fit["peaks"]),
        "primary_peak": mean_fit["peaks"][0] if mean_fit["peaks"] else None,
        "fmin": round(lo, 2),
        "fmax": round(hi, 2),
    }

    payload = sanitize_json_value({
        "status": "ok",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "summary": summary,
        "overlay": {
            "freqs": mean_fit["freqs"],
            "aperiodic_db": mean_fit["aperiodic_db"],
            "full_fit_db": mean_fit["full_fit_db"],
            "periodic_db": mean_fit["periodic_db"],
            "peaks": mean_fit["peaks"],
            "exponent": mean_fit["exponent"],
            "offset": mean_fit["offset"],
            "r_squared": mean_fit["r_squared"],
        },
        "table": df_to_records(ap_df),
    })
    return payload, ap_df


def compute_trajectory_data(
    clean_psd_bundle: dict[str, Any] | None,
    selected_bands: list[tuple[float, float, str]],
    is_relative: bool,
    use_median: bool,
    bin_sec: float,
    total_dur_min: float,
    win_stages: list[dict[str, Any]],
    win_markers: list[dict[str, Any]],
    channels: list[str] | None = None,
    rec_label: str = "",
    segment_idx: int | None = None,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Compute backward-binned bandpower and arousal-ratio trajectories over ``[-total_dur_min, 0.0]`` min.

    Clamps ``bin_sec`` to ``[15, 300]`` s, evaluates selected bands in ``%`` or ``uV**2``,
    and computes ``SWA/Beta`` and ``Alpha/Theta`` strictly from absolute bandpower (``uV**2``).
    Empty bins emit ``None``; returns ``(json_payload, trajectory_df)``.
    """
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
        or not selected_bands
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for trajectory analysis.",
        }, pd.DataFrame()

    all_chs = list(clean_psd_bundle["ch_names"])
    valid_chs = [c for c in (channels or []) if c in all_chs] or all_chs
    ch_idx = [all_chs.index(c) for c in valid_chs]
    psd_uv = clean_psd_bundle["psd_uv"][:, ch_idx, :]
    freqs = np.asarray(clean_psd_bundle["freqs"], dtype=np.float64)
    ep_start_sec = np.asarray(clean_psd_bundle["ep_start_sec"], dtype=np.float64)
    ep_dur = float(clean_psd_bundle["ep_dur"])
    dur_min = max(0.25, float(total_dur_min))

    ep_t0_min = (ep_start_sec / 60.0) - dur_min
    ep_t1_min = ((ep_start_sec + ep_dur) / 60.0) - dur_min
    ep_center_min = 0.5 * (ep_t0_min + ep_t1_min)

    bin_w_sec = max(15.0, min(300.0, float(bin_sec)))
    bin_w_min = bin_w_sec / 60.0
    # Anchor bins backward from t=0.0 so the final bin sits flush against awakening on partial windows.
    bin_edges = build_backward_bin_edges(dur_min, bin_w_min)

    f_hi_max = float(freqs[-1]) if freqs.size else 45.0
    ratio_bands = [
        (0.5, min(4.0, f_hi_max), "_SWA"),
        (4.0, min(8.0, f_hi_max), "_Theta"),
        (8.0, min(12.0, f_hi_max), "_Alpha"),
        (15.0, min(25.0, f_hi_max), "_Beta"),
    ]
    ratio_bands_ok = filter_valid_bands(ratio_bands, freqs)
    valid_selected_bands = filter_valid_bands(selected_bands, freqs)
    if not valid_selected_bands:
        return {
            "status": "empty",
            "message": "Insufficient frequency bins for trajectory bandpower.",
        }, pd.DataFrame()

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    band_names = [b[2] for b in valid_selected_bands]
    series_bands: dict[str, list[float | None]] = {bn: [] for bn in band_names}
    series_ratios: dict[str, list[float | None]] = {"SWA/Beta": [], "Alpha/Theta": []}
    bin_centers: list[float] = []
    rows: list[dict[str, Any]] = []

    for bi in range(len(bin_edges) - 1):
        t0 = float(bin_edges[bi])
        t1 = float(bin_edges[bi + 1])
        if t1 - t0 < 1e-5:
            continue
        tc = 0.5 * (t0 + t1)
        bin_centers.append(round(tc, 4))

        is_last = bi == (len(bin_edges) - 2)
        m = (ep_center_min >= t0) & ((ep_center_min <= t1) if is_last else (ep_center_min < t1))
        # Fall back to interval overlap when an epoch is longer than bin_w_sec to avoid spurious empty bins.
        if not np.any(m) and ep_dur > bin_w_sec:
            m = (ep_t0_min < t1 - 1e-9) & (ep_t1_min > t0 + 1e-9)
        n_bin_ep = int(np.sum(m))

        bin_stage = "UNS"
        for st_item in win_stages:
            if st_item["st_t0"] <= tc <= st_item["st_t1"]:
                bin_stage = st_item["stage"]

        row_d: dict[str, Any] = {
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Bin_Start_min": round(t0, 2),
            "Bin_End_min": round(t1, 2),
            "Bin_Center_min": round(tc, 2),
            "Stage": bin_stage,
            "Clean_Epochs": n_bin_ep,
        }

        if n_bin_ep > 0:
            ep_slice = psd_uv[m]
            agg_ch = np.median(ep_slice, axis=0) if use_median else np.mean(ep_slice, axis=0)
            bp_sel = yasa.bandpower_from_psd(
                agg_ch, freqs, ch_names=valid_chs, bands=valid_selected_bands, relative=is_relative
            )
            for bn in band_names:
                val = float(bp_sel[bn].mean()) * (100.0 if is_relative else 1.0)
                val_r = round(val, 4) if math.isfinite(val) else None
                series_bands[bn].append(val_r)
                row_d[bn] = val_r

            if ratio_bands_ok:
                bp_abs = yasa.bandpower_from_psd(
                    agg_ch, freqs, ch_names=valid_chs, bands=ratio_bands_ok, relative=False
                )
                swa_v = float(bp_abs["_SWA"].mean()) if "_SWA" in bp_abs.columns else np.nan
                th_v = float(bp_abs["_Theta"].mean()) if "_Theta" in bp_abs.columns else np.nan
                al_v = float(bp_abs["_Alpha"].mean()) if "_Alpha" in bp_abs.columns else np.nan
                be_v = float(bp_abs["_Beta"].mean()) if "_Beta" in bp_abs.columns else np.nan
            else:
                swa_v = th_v = al_v = be_v = np.nan

            sb_ratio = round(swa_v / be_v, 3) if (math.isfinite(swa_v) and math.isfinite(be_v) and be_v > 1e-12) else None
            at_ratio = round(al_v / th_v, 3) if (math.isfinite(al_v) and math.isfinite(th_v) and th_v > 1e-12) else None
            series_ratios["SWA/Beta"].append(sb_ratio)
            series_ratios["Alpha/Theta"].append(at_ratio)
            row_d["SWA_Beta_Ratio"] = sb_ratio
            row_d["Alpha_Theta_Ratio"] = at_ratio
        else:
            for bn in band_names:
                series_bands[bn].append(None)
                row_d[bn] = None
            series_ratios["SWA/Beta"].append(None)
            series_ratios["Alpha/Theta"].append(None)
            row_d["SWA_Beta_Ratio"] = None
            row_d["Alpha_Theta_Ratio"] = None

        rows.append(row_d)

    traj_df = pd.DataFrame(rows)
    unit = "%" if is_relative else "µV²"
    payload = sanitize_json_value({
        "status": "ok" if rows else "empty",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "bin_sec": int(round(bin_w_sec)),
        "total_dur_min": round(dur_min, 4),
        "unit": unit,
        "channels": valid_chs,
        "all_channels": all_chs,
        "bin_centers_min": bin_centers,
        "band_names": band_names,
        "band_series": series_bands,
        "ratio_series": series_ratios,
        "stages": win_stages,
        "markers": win_markers,
        "table": df_to_records(traj_df),
    })
    return payload, traj_df


def compute_micro_architecture(
    selected_segment: mne.io.BaseRaw | None,
    clean_ep_mask: np.ndarray | None,
    ep_dur: float,
    win_stages: list[dict[str, Any]],
    win_markers: list[dict[str, Any]],
    rejected_intervals: list[tuple[float, float]],
    sp_fmin: float = 12.0,
    sp_fmax: float = 15.0,
    rec_label: str = "",
    segment_idx: int | None = None,
    ma_summary: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], pd.DataFrame, pd.DataFrame]:
    """Detect spindles (``sp_fmin``–``sp_fmax`` Hz), slow oscillations (0.3–1.5 Hz), coupling, and +MA density.

    Converts MNE EEG Volts -> ``uV`` (``* 1e6``) inside ``clean_ep_mask`` (requires
    ``> 0.05 min`` clean EEG), expresses event bounds in relative minutes ``[-total_dur_min, 0.0]``,
    and delegates SO–spindle coupling to :func:`compute_so_spindle_coupling`.
    Returns ``(json_payload, micro_df, coupling_df)``.
    """
    if selected_segment is None or clean_ep_mask is None or len(clean_ep_mask) == 0:
        return {
            "status": "empty",
            "message": "No clean epochs available for spindle & slow-oscillation detection.",
        }, pd.DataFrame(), pd.DataFrame()

    eeg_picks = mne.pick_types(selected_segment.info, eeg=True)
    if len(eeg_picks) == 0:
        return {"status": "empty", "message": "No EEG channels available."}, pd.DataFrame(), pd.DataFrame()

    sf = float(selected_segment.info["sfreq"])
    n_times = int(selected_segment.n_times)
    total_dur_min = float(selected_segment.times[-1]) / 60.0
    ep_samps = int(round(float(ep_dur) * sf))

    clean_hypno = np.zeros(n_times, dtype=np.int32)
    for ei, is_clean in enumerate(clean_ep_mask):
        if is_clean:
            s0 = ei * ep_samps
            s1 = min(n_times, (ei + 1) * ep_samps)
            if s1 > s0:
                clean_hypno[s0:s1] = 1

    clean_samps = int(np.sum(clean_hypno == 1))
    clean_dur_min = clean_samps / sf / 60.0
    if clean_dur_min <= 0.05:
        return {
            "status": "empty",
            "message": "Clean EEG duration is too short (< 3 s) for spindle/SO detection.",
        }, pd.DataFrame(), pd.DataFrame()

    eeg_names = [selected_segment.ch_names[p] for p in eeg_picks]
    data_uv = selected_segment.get_data(picks=eeg_picks) * 1e6

    # Silence transient YASA warnings when short windows contain zero spindles or slow waves.
    yasa_logger = logging.getLogger("yasa")
    prev_lvl = yasa_logger.level
    sp_df = pd.DataFrame()
    sw_df = pd.DataFrame()
    try:
        yasa_logger.setLevel(logging.ERROR)
        try:
            sp_res = yasa.spindles_detect(
                data_uv,
                sf=sf,
                ch_names=eeg_names,
                hypno=clean_hypno,
                include=(1,),
                freq_sp=(float(sp_fmin), float(sp_fmax)),
                verbose=False,
            )
            if sp_res is not None:
                sp_df = sp_res.summary()
        except Exception:
            sp_df = pd.DataFrame()

        try:
            sw_res = yasa.sw_detect(
                data_uv,
                sf=sf,
                ch_names=eeg_names,
                hypno=clean_hypno,
                include=(1,),
                freq_sw=(0.3, 1.5),
                verbose=False,
            )
            if sw_res is not None:
                sw_df = sw_res.summary()
        except Exception:
            sw_df = pd.DataFrame()
    finally:
        yasa_logger.setLevel(prev_lvl)

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    rows: list[dict[str, Any]] = []
    spindle_events: list[dict[str, Any]] = []
    sw_events: list[dict[str, Any]] = []

    for ch in eeg_names:
        ch_sp = sp_df[sp_df["Channel"] == ch] if (not sp_df.empty and "Channel" in sp_df.columns) else pd.DataFrame()
        ch_sw = sw_df[sw_df["Channel"] == ch] if (not sw_df.empty and "Channel" in sw_df.columns) else pd.DataFrame()

        sp_cnt = int(len(ch_sp))
        sw_cnt = int(len(ch_sw))
        rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Channel": ch,
            "Clean_Dur_min": round(clean_dur_min, 2),
            "Spindle_Count": sp_cnt,
            "Spindle_Density_per_min": round(sp_cnt / clean_dur_min, 2),
            "Spindle_Mean_Dur_s": round(float(ch_sp["Duration"].mean()), 3) if sp_cnt > 0 else None,
            "Spindle_Mean_Amp_uV": round(float(ch_sp["Amplitude"].mean()), 2) if sp_cnt > 0 else None,
            "Spindle_Mean_Freq_Hz": round(float(ch_sp["Frequency"].mean()), 2) if sp_cnt > 0 else None,
            "SW_Count": sw_cnt,
            "SW_Density_per_min": round(sw_cnt / clean_dur_min, 2),
            "SW_Mean_PTP_uV": round(float(ch_sw["PTP"].mean()), 2) if sw_cnt > 0 else None,
            "SW_Mean_Freq_Hz": round(float(ch_sw["Frequency"].mean()), 2) if sw_cnt > 0 else None,
            "SW_Mean_Slope_uV_s": round(float(ch_sw["Slope"].mean()), 1) if sw_cnt > 0 else None,
        })

    if not sp_df.empty:
        for _, r in sp_df.iterrows():
            spindle_events.append({
                "channel": str(r["Channel"]),
                "t0_min": round((float(r["Start"]) / 60.0) - total_dur_min, 4),
                "t1_min": round((float(r["End"]) / 60.0) - total_dur_min, 4),
                "freq_hz": round(float(r["Frequency"]), 2),
                "amp_uv": round(float(r["Amplitude"]), 1),
                "dur_s": round(float(r["Duration"]), 2),
            })

    if not sw_df.empty:
        for _, r in sw_df.iterrows():
            sw_events.append({
                "channel": str(r["Channel"]),
                "t0_min": round((float(r["Start"]) / 60.0) - total_dur_min, 4),
                "t1_min": round((float(r["End"]) / 60.0) - total_dur_min, 4),
                "ptp_uv": round(float(r["PTP"]), 1),
                "freq_hz": round(float(r["Frequency"]), 2),
                "slope": round(float(r["Slope"]), 1),
            })

    micro_df = pd.DataFrame(rows)
    eff_ma = ma_summary if ma_summary is not None else extract_window_ma_summary(win_stages, win_markers, total_dur_min)
    coupling_payload, coupling_df = compute_so_spindle_coupling(
        data_uv=data_uv,
        sf=sf,
        ch_names=eeg_names,
        sp_df=sp_df,
        sw_df=sw_df,
        ma_summary=eff_ma,
        rec_label=rec_label,
        segment_idx=segment_idx,
        sp_fmin=float(sp_fmin),
        sp_fmax=float(sp_fmax),
    )

    def _safe_mean(series_name: str, ndigits: int = 2) -> float | None:
        if micro_df.empty or series_name not in micro_df.columns:
            return None
        s = pd.to_numeric(micro_df[series_name], errors="coerce").dropna()
        return round(float(s.mean()), ndigits) if not s.empty else None

    summary = {
        "clean_dur_min": round(clean_dur_min, 2),
        "sp_range": f"{sp_fmin:g}-{sp_fmax:g} Hz",
        "total_spindles": int(len(spindle_events)),
        "mean_sp_density": _safe_mean("Spindle_Density_per_min", 2) or 0.0,
        "mean_sp_amp": _safe_mean("Spindle_Mean_Amp_uV", 1),
        "mean_sp_freq": _safe_mean("Spindle_Mean_Freq_Hz", 2),
        "total_sw": int(len(sw_events)),
        "mean_sw_density": _safe_mean("SW_Density_per_min", 2) or 0.0,
        "mean_sw_ptp": _safe_mean("SW_Mean_PTP_uV", 1),
        "mean_sw_slope": _safe_mean("SW_Mean_Slope_uV_s", 1),
    }

    payload = sanitize_json_value({
        "status": "ok",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "channels": eeg_names,
        "total_dur_min": round(total_dur_min, 4),
        "summary": summary,
        "spindle_events": spindle_events,
        "sw_events": sw_events,
        "coupling": coupling_payload,
        "stages": win_stages,
        "markers": win_markers,
        "rejected_intervals": [[round(float(a), 5), round(float(b), 5)] for a, b in rejected_intervals],
        "table": df_to_records(micro_df),
    })
    return payload, micro_df, coupling_df


def compute_asymmetry_gradients(
    clean_psd_bundle: dict[str, Any] | None,
    use_median: bool = False,
    rec_label: str = "",
    segment_idx: int | None = None,
    *,
    hot_zone: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Compute hemispheric ``ln(R) - ln(L)``, Anterior–Posterior gradients, and Posterior Hot Zone.

    Uses absolute ``uV**2`` power in SWA/Theta/Alpha/Beta; emits ``Frontal vs Posterior``
    only when both occipital and parietal leads exist; reuses ``hot_zone`` if supplied.
    Returns ``(json_payload, asym_df)``.
    """
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for asymmetry & gradient analysis.",
        }, pd.DataFrame()

    freqs = np.asarray(clean_psd_bundle["freqs"], dtype=np.float64)
    ch_names = list(clean_psd_bundle["ch_names"])
    f_hi_max = float(freqs[-1]) if freqs.size else 45.0

    asym_bands = [
        (0.5, min(4.0, f_hi_max), "SWA"),
        (4.0, min(8.0, f_hi_max), "Theta"),
        (8.0, min(12.0, f_hi_max), "Alpha"),
        (15.0, min(25.0, f_hi_max), "Beta"),
    ]
    asym_bands = filter_valid_bands(asym_bands, freqs)
    band_labels = [b[2] for b in asym_bands]
    if not asym_bands or not ch_names:
        return {"status": "empty", "message": "Insufficient frequency bins or EEG channels."}, pd.DataFrame()

    psd_ch = aggregate_psd_uv(clean_psd_bundle, use_median=use_median)
    bp = yasa.bandpower_from_psd(psd_ch, freqs, ch_names=ch_names, bands=asym_bands, relative=False)
    if "Chan" in bp.columns:
        bp = bp.set_index("Chan")

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    pairs = detect_lr_pairs(ch_names)
    pair_items: list[dict[str, Any]] = []
    rows: list[dict[str, Any]] = []

    for pair_lbl, r_ch, l_ch in pairs:
        p_dict: dict[str, Any] = {"pair": pair_lbl, "right_ch": r_ch, "left_ch": l_ch, "values": {}}
        row_d: dict[str, Any] = {
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Category": "Hemispheric Pair",
            "Region_or_Pair": pair_lbl,
            "Channels": f"R:{r_ch} vs L:{l_ch}",
        }
        for bn in band_labels:
            rv = float(bp.loc[r_ch, bn])
            lv = float(bp.loc[l_ch, bn])
            asym = round(math.log(max(rv, 1e-12)) - math.log(max(lv, 1e-12)), 4) if (rv > 0 and lv > 0) else None
            p_dict["values"][bn] = asym
            row_d[f"{bn}_Index"] = asym
        pair_items.append(p_dict)
        rows.append(row_d)

    frontal_chs = [c for c in ch_names if re.match(r"^(Fp|AF|F)\d*z?$", c, flags=re.IGNORECASE)]
    occipital_chs = [c for c in ch_names if re.match(r"^O\d*z?$", c, flags=re.IGNORECASE)]
    parietal_chs = [c for c in ch_names if re.match(r"^(P|PO)\d*z?$", c, flags=re.IGNORECASE)]
    posterior_chs = occipital_chs + [c for c in parietal_chs if c not in occipital_chs]

    ap_defs: list[tuple[str, list[str], list[str]]] = []
    if frontal_chs and occipital_chs:
        ap_defs.append(("Frontal vs Occipital", frontal_chs, occipital_chs))
    if frontal_chs and parietal_chs:
        ap_defs.append(("Frontal vs Parietal", frontal_chs, parietal_chs))
    if frontal_chs and posterior_chs and (occipital_chs and parietal_chs):
        ap_defs.append(("Frontal vs Posterior", frontal_chs, posterior_chs))

    ap_items: list[dict[str, Any]] = []
    for ap_lbl, ant_chs, post_chs in ap_defs:
        ap_dict: dict[str, Any] = {
            "label": ap_lbl,
            "ant_chs": ant_chs,
            "post_chs": post_chs,
            "log_values": {},
            "ratios": {},
        }
        row_ap: dict[str, Any] = {
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Category": "Anterior-Posterior",
            "Region_or_Pair": ap_lbl,
            "Channels": f"{'+'.join(ant_chs)} / {'+'.join(post_chs)}",
        }
        for bn in band_labels:
            ant_m = float(bp.loc[ant_chs, bn].mean())
            post_m = float(bp.loc[post_chs, bn].mean())
            log_g = round(math.log(max(ant_m, 1e-12)) - math.log(max(post_m, 1e-12)), 4) if (ant_m > 0 and post_m > 0) else None
            ratio_v = round(ant_m / max(post_m, 1e-12), 3) if post_m > 1e-12 else None
            ap_dict["log_values"][bn] = log_g
            ap_dict["ratios"][bn] = ratio_v
            row_ap[f"{bn}_Index"] = log_g
            row_ap[f"{bn}_Ratio"] = ratio_v
        ap_items.append(ap_dict)
        rows.append(row_ap)

    eff_hot_zone = hot_zone if hot_zone is not None else compute_posterior_hot_zone(clean_psd_bundle, use_median=use_median)
    if eff_hot_zone.get("status") == "ok":
        rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Category": "Posterior Hot Zone",
            "Region_or_Pair": "Posterior Hot Zone (1–4 vs 20–45 Hz)",
            "Channels": "+".join(eff_hot_zone.get("channels") or []),
            "Posterior_SWA_1_4_uV2": eff_hot_zone.get("post_swa_uv2"),
            "Posterior_HF_20_45_uV2": eff_hot_zone.get("post_hf_uv2"),
            "Posterior_HotZone_Index": eff_hot_zone.get("hot_zone_index"),
        })

    # Backfill ratio columns when only hemispheric-pair rows exist to preserve a consistent table schema.
    asym_df = pd.DataFrame(rows)
    if not asym_df.empty:
        for bn in band_labels:
            if f"{bn}_Ratio" not in asym_df.columns:
                asym_df[f"{bn}_Ratio"] = None

    has_ok = bool(pair_items or ap_items or eff_hot_zone.get("status") == "ok")
    payload = sanitize_json_value({
        "status": "ok" if has_ok else "empty",
        "message": "" if has_ok else "No homologous left/right pairs or frontal/posterior channels found.",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "bands": band_labels,
        "pairs": pair_items,
        "ap_gradients": ap_items,
        "hot_zone": eff_hot_zone,
        "table": df_to_records(asym_df),
    })
    return payload, asym_df
