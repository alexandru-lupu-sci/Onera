"""Shared within-subject and multi-participant group aggregation engine.

Implements strict anti-pseudoreplication participant-first averaging:
  1. Awakenings are averaged within each participant per condition first.
  2. Group Mean, SD, SEM, and 95% CI (Student-t, ``ddof=1``; ``None``/``NaN``
     for ``n < 2``) are computed across participants.

Scale & Unit Conventions:
  - PSD and STFT power arrays arrive in linear ``µV²/Hz`` and are converted to
    ``dB re 1 µV²/Hz`` *before* averaging across channels, awakenings, or subjects.
  - Topomap bandpower uses linear units (``%`` relative or ``µV²`` absolute).
  - Connectivity uses debiased squared wPLI (``dwPLI²``) bounded in ``[0, 1]``.
  - Micro-architecture phase coupling pools complex resultant vectors weighted by
    coupled spindle count with Zar (1999) / Berens (2009) Rayleigh p-values.

Dispatches both the 6 batch study group figures (``compute_study_group_figure``)
and the 10 within-subject publication modules (``compute_within_subject_module``).
"""

from __future__ import annotations

import base64
import math
import re
from typing import Any, Callable

import mne
import numpy as np
import pandas as pd
from scipy import signal as scipy_signal
from scipy import stats as scipy_stats

from .core import classify_eeg_region, sanitize_json_value
from .topomap import _interpolate_band_grid, build_topomap_interpolator


_STD_1020_CANON_MAP: dict[str, str] | None = None
_LEGACY_1020_ALIASES: dict[str, str] = {"T3": "T7", "T4": "T8", "T5": "P7", "T6": "P8"}


def _canonical_1020_channel(ch: str) -> str:
    """Normalize heterogeneous 10-20 casing and legacy T3/T4/T5/T6 aliases to canonical 10-20 names.

    Lazily caches ``_STD_1020_CANON_MAP`` from MNE's ``standard_1020`` montage
    and falls back to uppercased trimmed labels for non-10-20 channels.
    """
    global _STD_1020_CANON_MAP
    if _STD_1020_CANON_MAP is None:
        try:
            mont = mne.channels.make_standard_montage("standard_1020")
            _STD_1020_CANON_MAP = {n.upper(): n for n in mont.ch_names}
        except Exception:
            _STD_1020_CANON_MAP = {}
    raw_ch = str(ch or "").strip()
    u = _LEGACY_1020_ALIASES.get(raw_ch.upper(), raw_ch.upper())
    return _STD_1020_CANON_MAP.get(u, raw_ch.upper())


BIOMARKER_DEFS: dict[str, dict[str, Any]] = {
    "rem_density_per_min": {"label": "REM Density", "unit": "REMs/min", "y_label": "REM Density (REMs/min)", "zero_line": False},
    "rem_3s_density_pct": {"label": "3s REM Density", "unit": "%", "y_label": "3s Mini-Epoch REM Density (%)", "zero_line": False},
    "phasic_rem_pct": {"label": "Phasic REM", "unit": "%", "y_label": "Phasic REM (%)", "zero_line": False},
    "spindle_density": {"label": "Spindle Density", "unit": "/min", "y_label": "Spindle Density (/min)", "zero_line": False},
    "so_density": {"label": "SO Density", "unit": "/min", "y_label": "Slow Oscillation Density (/min)", "zero_line": False},
    "so_spindle_mvl": {"label": "SO–Spindle MVL", "unit": "MVL", "y_label": "SO–Spindle Coupling (MVL)", "zero_line": False},
    "lzc": {"label": "LZC", "unit": "0–1", "y_label": "Lempel-Ziv Complexity (0–1)", "zero_line": False},
    "spectral_entropy": {"label": "Spectral Entropy", "unit": "0–1", "y_label": "Spectral Entropy (0–1)", "zero_line": False},
    "aperiodic_exponent": {"label": "1/f Exponent", "unit": "slope", "y_label": "1/f Aperiodic Exponent", "zero_line": False},
    "posterior_hot_zone": {"label": "Posterior Hot Zone Index", "unit": "log ratio", "y_label": "Posterior Hot Zone Index (ln HF − ln SWA)", "zero_line": True},
    "frontal_alpha_asymmetry": {"label": "Frontal Alpha Asymmetry", "unit": "ln R − ln L", "y_label": "Frontal Alpha Asymmetry (ln R − ln L)", "zero_line": True},
    "heart_rate_bpm": {"label": "Heart Rate", "unit": "BPM", "y_label": "Heart Rate (BPM)", "zero_line": False},
    "hrv_rmssd_ms": {"label": "HRV RMSSD", "unit": "ms", "y_label": "HRV RMSSD (ms)", "zero_line": False},
    "rem_atonia_index": {"label": "REM Atonia Index", "unit": "0–1", "y_label": "REM Atonia Index (0–1)", "zero_line": False},
}


def normalize_stage(stage_str: Any) -> str:
    """Normalize raw sleep-stage labels (mapping empty/dash/None/nan to ``"Unknown"`` and ``"R"`` to ``"REM"``)."""
    s = str(stage_str or "").strip()
    if not s or s in ("—", "-", "None", "nan", "NaN"):
        return "Unknown"
    if s.upper() == "R":
        return "REM"
    return s


def extract_primary_event(
    win_markers: list[dict[str, Any]] | None,
    event_markers: list[str] | None = None,
    summary_event_type: str = "",
) -> str:
    """Resolve the primary experimental marker inside a pre-awakening window.

    Precedence:
      1. ``summary_event_type`` if present and allowed by ``event_markers``.
      2. Latest experimental marker in ``win_markers``.
      3. Latest marker of any kind when ``event_markers`` filter is empty.
      4. ``"No Event"`` fallback.
    """
    ev_set = {str(x).strip() for x in (event_markers or []) if str(x).strip()}
    sum_ev = str(summary_event_type or "").strip()
    if sum_ev and sum_ev not in ("—", "-", "None", "nan"):
        if not ev_set or sum_ev in ev_set:
            return sum_ev

    markers = win_markers or []
    exp_candidates: list[tuple[float, str]] = []
    any_candidates: list[tuple[float, str]] = []
    for mk in markers:
        desc = str(mk.get("desc") or mk.get("label") or "").strip()
        if not desc:
            continue
        raw_t = mk.get("time_min")
        t_min = float(raw_t) if raw_t is not None else -999.0
        if bool(mk.get("is_exp")) or (ev_set and desc in ev_set):
            exp_candidates.append((t_min, desc))
        else:
            any_candidates.append((t_min, desc))

    if exp_candidates:
        exp_candidates.sort(key=lambda item: item[0])
        return exp_candidates[-1][1]
    if not ev_set and any_candidates:
        any_candidates.sort(key=lambda item: item[0])
        return any_candidates[-1][1]
    return "No Event"


def stage_passes_filter(dominant_stage: str, stage_filter: str) -> bool:
    """Check whether slash-delimited ``dominant_stage`` tokens match ``stage_filter`` (``nrem`` requires N1/N2/N3 only)."""
    flt = str(stage_filter or "all").strip().lower()
    if flt in ("", "all"):
        return True
    tokens = [normalize_stage(tok).upper() for tok in str(dominant_stage or "").split("/") if tok.strip()]
    if not tokens:
        return False
    if flt == "nrem":
        return all(t in ("N1", "N2", "N3") for t in tokens)
    if flt == "rem":
        return tokens == ["REM"]
    return tokens == [flt.upper()]


def resolve_group_label(item: dict[str, Any], group_by: str) -> str:
    """Map an awakening cache entry to its condition label for ``overall``, ``stage``, ``night``, or ``event`` grouping."""
    gb = str(group_by or "event").strip().lower()
    if gb == "overall":
        return "Overall Mean"
    if gb == "stage":
        st = normalize_stage(item.get("dominant_stage") or item.get("last_stage") or "Unknown")
        return st if st != "Unknown" else "Unstaged"
    if gb == "night":
        nt = str(item.get("night") or "").strip()
        return nt if nt and nt != "—" else "Default Night"
    # default: event
    ev = str(item.get("primary_event") or "").strip()
    return ev if ev and ev != "None" else "No Event"


def filter_and_group_items(
    items: list[dict[str, Any]],
    *,
    group_by: str = "event",
    stage_filter: str = "all",
    exclude_flagged: bool = True,
) -> dict[str, list[dict[str, Any]]]:
    """Filter awakenings by QC flag and sleep stage, returning an insertion-ordered condition dict."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    for it in items:
        if exclude_flagged and bool(it.get("flagged")):
            continue
        dom = str(it.get("dominant_stage") or it.get("last_stage") or "Unknown")
        if not stage_passes_filter(dom, stage_filter):
            continue
        lbl = resolve_group_label(it, group_by)
        grouped.setdefault(lbl, []).append(it)
    return grouped


def _plural(n: int, singular: str, plural: str | None = None) -> str:
    """Format an integer count with singular or plural noun inflection."""
    return f"{n} {singular}" if n == 1 else f"{n} {plural or (singular + 's')}"


def format_condition_legend(cond: str, n_participants: int, n_awakenings: int, *, within_subject: bool = False) -> str:
    """Format an APA legend string showing awakening counts (and participant counts for group mode)."""
    if within_subject:
        return f"{cond} (n = {_plural(n_awakenings, 'awakening')})"
    return f"{cond} (n = {_plural(n_participants, 'participant')}, {_plural(n_awakenings, 'awakening')})"


def _fin_round(val: Any, ndigits: int = 4) -> float | None:
    """Round finite numeric ``val`` to ``ndigits``, returning ``None`` for missing or non-finite values."""
    if val is None:
        return None
    try:
        fv = float(val)
    except (TypeError, ValueError):
        return None
    return round(fv, ndigits) if math.isfinite(fv) else None


def _align_1d_to_grid(xs: np.ndarray, ys: np.ndarray, ref_x: np.ndarray) -> np.ndarray | None:
    """Interpolate a 1D curve onto ``ref_x`` without bridging across artifact NaN gaps."""
    if xs.size == 0 or ys.size != xs.size or not np.any(np.isfinite(ys)):
        return None
    if xs.size == ref_x.size and np.allclose(xs, ref_x, atol=1e-2):
        return ys
    fin = np.isfinite(ys)
    n_fin = int(np.sum(fin))
    if n_fin == 0:
        return None
    if n_fin == 1:
        # Snap isolated single-bin recordings onto the nearest bin within ~half a bin width
        x_single = float(xs[fin][0])
        y_single = float(ys[fin][0])
        bin_step = float(np.median(np.diff(ref_x))) if ref_x.size > 1 else 1.0
        dists = np.abs(ref_x - x_single)
        best_i = int(np.argmin(dists))
        if float(dists[best_i]) <= 0.55 * max(1e-6, abs(bin_step)):
            out = np.full(ref_x.shape, np.nan, dtype=np.float64)
            out[best_i] = y_single
            return out
        return None
    interp_y = np.interp(ref_x, xs[fin], ys[fin], left=np.nan, right=np.nan)
    # Require nearest source bin to be finite so np.interp does not bridge rejected NaN spans
    in_range = (ref_x >= float(xs[0]) - 1e-4) & (ref_x <= float(xs[-1]) + 1e-4)
    nearest_idx = np.argmin(np.abs(xs[:, None] - ref_x[None, :]), axis=0)
    return np.where(in_range & fin[nearest_idx], interp_y, np.nan)


def _rayleigh_p_from_r(n: int, r: float) -> float | None:
    """Compute Rayleigh circular uniformity p-value from sample size ``n`` and MVL ``r`` in [0, 1] (Zar, 1999)."""
    if n < 2 or not math.isfinite(float(r)):
        return None
    rn = max(0.0, min(float(n), float(n) * float(r)))
    inner = max(0.0, 1.0 + 4.0 * n + 4.0 * (float(n) * float(n) - rn * rn))
    exp_arg = math.sqrt(inner) - (1.0 + 2.0 * n)
    p = max(0.0, min(1.0, math.exp(min(0.0, exp_arg))))
    return float(f"{p:.4g}") if p < 1e-4 else round(p, 6)


def compute_scalar_stats(values: list[float] | np.ndarray, error_bar: str = "sem") -> dict[str, float]:
    """Compute finite ``{mean, sd, sem, ci95, err, n}`` using ``ddof=1`` and Student-t 95% CI."""
    arr = np.asarray([float(v) for v in values if v is not None and math.isfinite(float(v))], dtype=np.float64)
    n = int(arr.size)
    if n == 0:
        return {"mean": float("nan"), "sd": float("nan"), "sem": float("nan"), "ci95": float("nan"), "err": float("nan"), "n": 0}
    mean_v = float(np.mean(arr))
    if n == 1:
        return {"mean": mean_v, "sd": float("nan"), "sem": float("nan"), "ci95": float("nan"), "err": float("nan"), "n": 1}
    sd_v = float(np.std(arr, ddof=1))
    sem_v = sd_v / math.sqrt(n)
    ci95_v = float(scipy_stats.t.ppf(0.975, df=n - 1) * sem_v)
    err_v = ci95_v if str(error_bar or "sem").lower() == "ci95" else sem_v
    return {"mean": mean_v, "sd": sd_v, "sem": sem_v, "ci95": ci95_v, "err": err_v, "n": n}


def _aggregate_array_stack(stack: np.ndarray, error_bar: str = "sem") -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Compute ``(mean, sd, sem, err)`` along axis 0 with per-cell ``df = n_valid - 1`` CI95."""
    # Pre-mask NaNs and use bounded denominators to avoid NumPy warnings on all-NaN or n=1 cells
    n_valid = np.sum(np.isfinite(stack), axis=0)
    safe_stack = np.where(np.isfinite(stack), stack, 0.0)
    with np.errstate(invalid="ignore", divide="ignore"):
        mean_arr = np.where(n_valid > 0, np.sum(safe_stack, axis=0) / np.maximum(1, n_valid), np.nan)
        diff_sq = np.where(np.isfinite(stack), (stack - mean_arr[None, ...]) ** 2, 0.0)
        sd_arr = np.where(n_valid > 1, np.sqrt(np.sum(diff_sq, axis=0) / np.maximum(1, n_valid - 1)), np.nan)
        sem_arr = np.where(n_valid > 1, sd_arr / np.sqrt(np.maximum(1, n_valid)), np.nan)
    if str(error_bar or "sem").lower() == "ci95":
        t_crit = np.ones_like(n_valid, dtype=np.float64)
        uniq_n = np.unique(n_valid[n_valid > 1])
        for un in uniq_n:
            t_crit[n_valid == un] = float(scipy_stats.t.ppf(0.975, df=int(un) - 1))
        err_arr = np.where(n_valid > 1, sem_arr * t_crit, np.nan)
    else:
        err_arr = sem_arr
    return mean_arr, sd_arr, sem_arr, err_arr


def aggregate_condition_arrays(
    cond_items: list[dict[str, Any]],
    extract_fn: Callable[[dict[str, Any]], np.ndarray | None],
    *,
    error_bar: str = "sem",
    within_subject: bool = False,
) -> dict[str, Any] | None:
    """Aggregate multidimensional metric arrays per condition using participant-first or within-subject stats.

    Populates ``participant_values`` when ``within_subject=True`` or ``subject_means`` otherwise,
    keying participants by ``participant -> recording_key -> S_{idx}`` fallback.
    """
    if within_subject:
        valid_arrs: list[np.ndarray] = []
        for it in cond_items:
            arr = extract_fn(it)
            if arr is not None and np.any(np.isfinite(arr)):
                valid_arrs.append(np.asarray(arr, dtype=np.float64))
        if not valid_arrs:
            return None
        stack = np.stack(valid_arrs, axis=0)
        mean_a, sd_a, sem_a, err_a = _aggregate_array_stack(stack, error_bar=error_bar)
        return {
            "mean": mean_a,
            "sd": sd_a,
            "sem": sem_a,
            "err": err_a,
            "n_participants": 1,
            "n_awakenings": len(valid_arrs),
            "participant_values": valid_arrs,
        }

    # Strict anti-pseudoreplication: average awakenings within each participant first
    by_subj: dict[str, list[np.ndarray]] = {}
    n_aw_used = 0
    for idx, it in enumerate(cond_items):
        arr = extract_fn(it)
        if arr is None or not np.any(np.isfinite(arr)):
            continue
        subj = str(it.get("participant") or it.get("recording_key") or f"S_{idx}")
        by_subj.setdefault(subj, []).append(np.asarray(arr, dtype=np.float64))
        n_aw_used += 1

    if not by_subj:
        return None

    subj_means: list[tuple[str, np.ndarray, int]] = []
    for subj, arrs in by_subj.items():
        s_stack = np.stack(arrs, axis=0)
        s_mean, _, _, _ = _aggregate_array_stack(s_stack, error_bar=error_bar)
        if np.any(np.isfinite(s_mean)):
            subj_means.append((subj, s_mean, len(arrs)))

    if not subj_means:
        return None

    grp_stack = np.stack([item[1] for item in subj_means], axis=0)
    mean_a, sd_a, sem_a, err_a = _aggregate_array_stack(grp_stack, error_bar=error_bar)
    return {
        "mean": mean_a,
        "sd": sd_a,
        "sem": sem_a,
        "err": err_a,
        "n_participants": len(subj_means),
        "n_awakenings": n_aw_used,
        "subject_means": [(s, m, k) for s, m, k in subj_means],
    }


def _resolve_contrast_pair(cond_names: list[str], cond_a: str | None, cond_b: str | None) -> tuple[str, str] | None:
    """Validate distinct contrast conditions ``(cond_a, cond_b)``, defaulting to the first two or ``None``."""
    if len(cond_names) < 2:
        return None
    ca = str(cond_a or "").strip()
    cb = str(cond_b or "").strip()
    if ca in cond_names and cb in cond_names and ca != cb:
        return ca, cb
    return cond_names[0], cond_names[1]


def compute_compact_stft_linear(
    selected_segment: mne.io.BaseRaw | None,
    fmax: float = 30.0,
    win_sec: float = 4.0,
    n_freq_out: int = 50,
    n_time_out: int = 120,
    selected_chans: list[str] | None = None,
    rej_mask: np.ndarray | None = None,
    ep_dur: float | None = None,
) -> dict[str, Any] | None:
    """Compute a compact artifact-masked Hamming STFT matrix (float32 linear ``µV²/Hz``, 75% overlap).

    Returns ``{freqs, times_min, t_min, t_max, f_min, f_max, power_linear}`` resampled to
    ``n_freq_out x n_time_out`` with times in relative minutes ``[-dur, 0]``.
    """
    if selected_segment is None:
        return None
    eeg_picks = mne.pick_types(selected_segment.info, eeg=True)
    if selected_chans:
        ch_set = set(selected_chans)
        sel_picks = [p for p in eeg_picks if selected_segment.ch_names[p] in ch_set]
        if sel_picks:
            eeg_picks = np.asarray(sel_picks, dtype=int)
    if len(eeg_picks) == 0:
        return None
    data_uv = selected_segment.get_data(picks=eeg_picks) * 1e6
    sf = float(selected_segment.info["sfreq"])
    if data_uv.shape[1] < max(8, int(round(sf * 2.0))):
        return None
    nperseg = max(8, min(int(round(win_sec * sf)), data_uv.shape[1]))
    noverlap = min(int(round(nperseg * 0.75)), max(0, nperseg - 1))

    sxx_acc = None
    freqs = np.empty(0)
    times = np.empty(0)
    for row in data_uv:
        f_r, t_r, s_r = scipy_signal.spectrogram(
            row, fs=sf, window="hamming", nperseg=nperseg, noverlap=noverlap, scaling="density"
        )
        freqs, times = f_r, t_r
        sxx_acc = s_r if sxx_acc is None else (sxx_acc + s_r)
    if sxx_acc is None or freqs.size == 0 or times.size == 0:
        return None
    sxx_mean = sxx_acc / float(data_uv.shape[0])

    if rej_mask is not None and ep_dur is not None and float(ep_dur) > 0 and len(rej_mask) > 0:
        ep_d = float(ep_dur)
        # Drop any STFT frame whose [t - half_win, t + half_win] footprint touches a rejected epoch or unscreened tail
        half_win = 0.5 * float(nperseg) / float(sf)
        screened_end = float(len(rej_mask)) * ep_d
        clean_frame = np.ones(times.size, dtype=bool)
        for ri in np.flatnonzero(np.asarray(rej_mask, dtype=bool)):
            r0, r1 = float(ri) * ep_d, float(ri + 1) * ep_d
            clean_frame &= ~((times + half_win > r0 + 1e-9) & (times - half_win < r1 - 1e-9))
        clean_frame &= (times + half_win <= screened_end + 1e-6)
        if not np.any(clean_frame):
            return None
        sxx_mean[:, ~clean_frame] = np.nan

    f_mask = (freqs >= 0.5) & (freqs <= float(fmax))
    freqs_sub = freqs[f_mask]
    sxx_sub = sxx_mean[f_mask, :]
    if freqs_sub.size < 2 or times.size < 2:
        return None

    total_dur_min = float(selected_segment.times[-1]) / 60.0
    times_rel = (times / 60.0) - total_dur_min

    # Resample to common compact grid (n_freq_out x n_time_out) while preserving artifact NaNs
    f_grid = np.linspace(float(freqs_sub[0]), float(freqs_sub[-1]), n_freq_out)
    t_grid = np.linspace(float(times_rel[0]), float(times_rel[-1]), n_time_out)

    fin_t = np.isfinite(sxx_sub[0, :])
    if int(np.sum(fin_t)) < 2:
        return None

    f_interp = np.full((n_freq_out, sxx_sub.shape[1]), np.nan, dtype=np.float64)
    for ti in np.flatnonzero(fin_t):
        f_interp[:, ti] = np.interp(f_grid, freqs_sub, sxx_sub[:, ti])

    # Preserve rejected STFT gaps on the resampled time axis using nearest source-frame finiteness
    nearest_idx = np.argmin(np.abs(times_rel[:, None] - t_grid[None, :]), axis=0)
    grid_clean = fin_t[nearest_idx]
    ft_interp = np.full((n_freq_out, n_time_out), np.nan, dtype=np.float32)
    for fi in range(n_freq_out):
        row_t = np.interp(t_grid, times_rel[fin_t], f_interp[fi, fin_t], left=np.nan, right=np.nan)
        row_t = np.where(grid_clean, row_t, np.nan)
        ft_interp[fi, :] = row_t.astype(np.float32)

    return {
        "freqs": np.round(f_grid, 4).tolist(),
        "times_min": np.round(t_grid, 5).tolist(),
        "t_min": float(t_grid[0]),
        "t_max": float(t_grid[-1]),
        "f_min": float(f_grid[0]),
        "f_max": float(f_grid[-1]),
        "power_linear": ft_interp,
    }


def _select_roi_channels(ch_names: list[str], roi: str, custom_channels: list[str] | None = None) -> list[str]:
    """Filter ``ch_names`` to an anatomical ROI (``Frontal``/``Central``/``Parietal``/``Occipital``), ``Custom``, or all."""
    r = str(roi or "All EEG").strip()
    if r == "Custom":
        if not custom_channels:
            return []
        cset = set(custom_channels)
        return [c for c in ch_names if c in cset]
    if r in ("Frontal", "Central", "Parietal", "Occipital"):
        return [c for c in ch_names if classify_eeg_region(c) == r]
    return list(ch_names)


def compute_group_psd(
    items: list[dict[str, Any]],
    *,
    group_by: str = "event",
    stage_filter: str = "all",
    exclude_flagged: bool = True,
    error_bar: str = "sem",
    roi: str = "All EEG",
    custom_channels: list[str] | None = None,
    within_subject: bool = False,
) -> dict[str, Any]:
    """Aggregate condition PSD curves (dB re 1 µV²/Hz) and 1/f aperiodic parameters across an ROI.

    Aligns each awakening onto the widest common frequency grid, averages ROI channels
    in the dB domain, falls back to ``aperiodic_mean`` when ``roi == "All EEG"`` lacks
    per-channel fits, and returns condition curves plus band/aperiodic summary tables.
    """
    grouped = filter_and_group_items(
        items, group_by=group_by, stage_filter=stage_filter, exclude_flagged=exclude_flagged
    )
    if not grouped:
        return {"status": "empty", "message": "No awakenings match the current QC/stage filter."}

    # Determine widest common frequency grid & union of band definitions across items
    ref_freqs = None
    best_span_key = (-1.0, -1)
    band_by_name: dict[str, Any] = {}
    for cond_items in grouped.values():
        for it in cond_items:
            fr = it.get("psd_freqs")
            if fr is not None and len(fr) >= 4:
                fr_arr = np.asarray(fr, dtype=np.float64)
                s_key = (float(fr_arr[-1] - fr_arr[0]), int(fr_arr.size))
                if s_key > best_span_key:
                    best_span_key = s_key
                    ref_freqs = fr_arr
                for b in (it.get("selected_bands") or []):
                    if len(b) >= 3 and str(b[2]) not in band_by_name:
                        band_by_name[str(b[2])] = b
    ref_bands: list[Any] = list(band_by_name.values())
    if ref_freqs is None:
        return {"status": "empty", "message": "No PSD spectra available in the selected awakenings."}

    curves_out: list[dict[str, Any]] = []
    ap_summary_rows: list[dict[str, Any]] = []
    stats_rows: list[dict[str, Any]] = []
    available_channels: set[str] = set()
    for it in items:
        for ch in it.get("psd_ch_names") or []:
            available_channels.add(ch)

    err_label = "±95% CI" if str(error_bar).lower() == "ci95" else "±SEM"

    for cond_name, cond_items in grouped.items():
        def _extract_psd_db(it: dict[str, Any]) -> np.ndarray | None:
            fr = it.get("psd_freqs")
            chs = it.get("psd_ch_names") or []
            p_mat = it.get("psd_agg_uv")
            if fr is None or p_mat is None or not chs:
                return None
            sel_chs = _select_roi_channels(chs, roi, custom_channels)
            if not sel_chs:
                return None
            idx = [chs.index(c) for c in sel_chs]
            p_sub = np.asarray(p_mat, dtype=np.float64)[idx, :]
            fin_p = np.isfinite(p_sub)
            # Convert linear power to dB before ROI/participant averaging so skewed log-normal power doesn't bias means
            db_sub = np.where(fin_p, 10.0 * np.log10(np.maximum(np.where(fin_p, p_sub, 1.0), 1e-12)), np.nan)
            cnt_v = np.sum(np.isfinite(db_sub), axis=0)
            sum_v = np.sum(np.where(np.isfinite(db_sub), db_sub, 0.0), axis=0)
            with np.errstate(invalid="ignore", divide="ignore"):
                db_vec = np.where(cnt_v > 0, sum_v / np.maximum(cnt_v, 1), np.nan)
            fr_arr = np.asarray(fr, dtype=np.float64)
            if fr_arr.size != ref_freqs.size or not np.allclose(fr_arr, ref_freqs, atol=1e-3):
                fin_db = np.isfinite(db_vec)
                if int(np.sum(fin_db)) < 2:
                    return None
                db_vec = np.interp(ref_freqs, fr_arr[fin_db], db_vec[fin_db], left=np.nan, right=np.nan)
            return db_vec

        agg = aggregate_condition_arrays(cond_items, _extract_psd_db, error_bar=error_bar, within_subject=within_subject)
        if agg is None:
            continue

        # Aperiodic exponent & offset participant-first (or within-subject) stats
        def _extract_ap(it: dict[str, Any]) -> np.ndarray | None:
            ap_ch = it.get("aperiodic_ch") or {}
            chs = it.get("psd_ch_names") or list(ap_ch.keys())
            sel_chs = _select_roi_channels(chs, roi, custom_channels)
            exps = [
                float(ap_ch[c]["exponent"])
                for c in sel_chs
                if c in ap_ch and ap_ch[c].get("exponent") is not None and math.isfinite(float(ap_ch[c]["exponent"]))
            ]
            offs = [
                float(ap_ch[c]["offset"])
                for c in sel_chs
                if c in ap_ch and ap_ch[c].get("offset") is not None and math.isfinite(float(ap_ch[c]["offset"]))
            ]
            if not exps:
                if str(roi or "All EEG").strip() == "All EEG":
                    ap_m = it.get("aperiodic_mean") or {}
                    e_m, o_m = ap_m.get("exponent"), ap_m.get("offset")
                    if (
                        e_m is not None
                        and o_m is not None
                        and math.isfinite(float(e_m))
                        and math.isfinite(float(o_m))
                    ):
                        return np.array([float(e_m), float(o_m)], dtype=np.float64)
                return None
            return np.array([float(np.mean(exps)), float(np.mean(offs)) if offs else np.nan], dtype=np.float64)

        ap_agg = aggregate_condition_arrays(cond_items, _extract_ap, error_bar=error_bar, within_subject=within_subject)

        leg_lbl = format_condition_legend(
            cond_name, agg["n_participants"], agg["n_awakenings"], within_subject=within_subject
        )
        curves_out.append({
            "condition": cond_name,
            "label": leg_lbl,
            "freqs": np.round(ref_freqs, 4).tolist(),
            "mean_db": [round(float(v), 4) if math.isfinite(v) else None for v in agg["mean"]],
            "err_db": [round(float(v), 4) if math.isfinite(v) else 0.0 for v in agg["err"]],
            "n_participants": agg["n_participants"],
            "n_awakenings": agg["n_awakenings"],
        })

        exp_m = _fin_round(ap_agg["mean"][0], 3) if ap_agg else None
        exp_sd = _fin_round(ap_agg["sd"][0], 3) if ap_agg else None
        exp_err = _fin_round(ap_agg["err"][0], 3) if ap_agg else None
        off_m = _fin_round(ap_agg["mean"][1], 3) if ap_agg else None
        off_sd = _fin_round(ap_agg["sd"][1], 3) if ap_agg else None
        off_err = _fin_round(ap_agg["err"][1], 3) if ap_agg else None
        ap_n_p = ap_agg["n_participants"] if ap_agg else 0
        ap_n_aw = ap_agg["n_awakenings"] if ap_agg else 0

        ap_summary_rows.append({
            "condition": cond_name,
            "label": leg_lbl,
            "exponent_mean": exp_m,
            "exponent_err": exp_err,
            "offset_mean": off_m,
            "offset_err": off_err,
            "n_participants": ap_n_p,
            "n_awakenings": ap_n_aw,
        })

        s_row: dict[str, Any] = {
            "Condition": cond_name,
            "ROI": roi,
            "Error_Type": "CI95" if str(error_bar or "sem").lower() == "ci95" else "SEM",
            "N_Participants": agg["n_participants"],
            "N_Awakenings": agg["n_awakenings"],
            "AP_N_Participants": ap_n_p,
            "Exponent_Mean": exp_m,
            "Exponent_SD": exp_sd,
            "Exponent_Err": exp_err,
            "Offset_Mean": off_m,
            "Offset_SD": off_sd,
            "Offset_Err": off_err,
        }
        # Band mean dB summary
        for b in ref_bands:
            if len(b) >= 3:
                lo, hi, bn = float(b[0]), float(b[1]), str(b[2])
                bm = (ref_freqs >= lo) & (ref_freqs <= hi)
                if np.any(bm) and np.any(np.isfinite(agg["mean"][bm])):
                    s_row[f"{bn}_Mean_dB"] = round(float(np.nanmean(agg["mean"][bm])), 3)
        stats_rows.append(s_row)

    if not curves_out:
        return {"status": "empty", "message": f"No channels matched ROI '{roi}' in selected awakenings."}

    stats_df = pd.DataFrame(stats_rows)
    return sanitize_json_value({
        "status": "ok",
        "figure": "psd",
        "roi": roi,
        "err_label": err_label,
        "available_channels": sorted(available_channels),
        "conditions": [c["condition"] for c in curves_out],
        "curves": curves_out,
        "bands": ref_bands,
        "aperiodic_summary": ap_summary_rows,
        "apa_data": {
            "curves": curves_out,
            "bands": ref_bands,
            "show_bands": True,
            "err_label": err_label,
        },
        "stats_table": {
            "columns": list(stats_df.columns),
            "rows": stats_df.to_dict(orient="records"),
        },
    })


def compute_group_topomap(
    items: list[dict[str, Any]],
    *,
    group_by: str = "event",
    stage_filter: str = "all",
    exclude_flagged: bool = True,
    error_bar: str = "sem",
    cond_a: str | None = None,
    cond_b: str | None = None,
    show_diff: bool = True,
    within_subject: bool = False,
) -> dict[str, Any]:
    """Build condition scalp topomaps (64x64 uint8 grids) and optional contrast difference row.

    Requires at least 3 canonical 10-20 channels present in >=50% of awakenings, uses a
    shared per-band ``viridis`` scale (and symmetric ``RdBu_r`` for ``cond_a - cond_b``),
    infers relative ``%`` vs linear ``µV²`` units from the awakening with the most bands,
    and returns scalp-mean statistics.
    """
    grouped = filter_and_group_items(
        items, group_by=group_by, stage_filter=stage_filter, exclude_flagged=exclude_flagged
    )
    if not grouped:
        return {"status": "empty", "message": "No awakenings match the current QC/stage filter."}

    # Determine common canonical 10-20 EEG channels and union of bands across surviving awakenings
    ch_counts: dict[str, int] = {}
    best_item_bands: list[Any] = []
    extra_bands_by_name: dict[str, Any] = {}
    is_rel = False
    n_items_bp = 0
    for cond_items in grouped.values():
        for it in cond_items:
            bp_ch = it.get("bandpower_ch") or {}
            if not bp_ch:
                continue
            n_items_bp += 1
            it_bands = list(it.get("selected_bands") or [])
            if len(it_bands) > len(best_item_bands):
                best_item_bands = it_bands
                is_rel = bool(it.get("is_relative"))
            for b in it_bands:
                if len(b) >= 3 and str(b[2]) not in extra_bands_by_name:
                    extra_bands_by_name[str(b[2])] = b
            seen_canon: set[str] = set()
            for ch in bp_ch.keys():
                c_can = _canonical_1020_channel(ch)
                if c_can not in seen_canon:
                    seen_canon.add(c_can)
                    ch_counts[c_can] = ch_counts.get(c_can, 0) + 1

    ref_bands: list[Any] = list(best_item_bands)
    seen_bnames = {str(b[2]) for b in ref_bands if len(b) >= 3}
    for bn_ex, b_ex in extra_bands_by_name.items():
        if bn_ex not in seen_bnames:
            ref_bands.append(b_ex)
            seen_bnames.add(bn_ex)

    if n_items_bp == 0 or not ref_bands:
        return {"status": "empty", "message": "No clean bandpower data available for scalp topographies."}

    # Keep channels present in >= 50% of surviving awakenings
    min_req = max(1, int(math.ceil(0.5 * n_items_bp)))
    cand_chs = [c for c, cnt in ch_counts.items() if cnt >= min_req]
    if len(cand_chs) < 3:
        cand_chs = sorted(ch_counts.keys())
    if len(cand_chs) < 3:
        return {"status": "skipped", "message": "Need at least 3 EEG channels for group scalp topographies."}

    info_tmp = mne.create_info(cand_chs, sfreq=250.0, ch_types=["eeg"] * len(cand_chs))
    info_tmp.set_montage("standard_1020", match_case=False, on_missing="ignore", verbose="ERROR")
    valid_idx = [
        i for i, ch in enumerate(info_tmp["chs"])
        if ch["loc"] is not None and bool(np.all(np.isfinite(ch["loc"][:3]))) and np.any(ch["loc"][:3] != 0)
    ]
    if len(valid_idx) < 3:
        return {"status": "skipped", "message": "Fewer than 3 channels matched standard 10–20 coordinates."}

    info_sub = mne.pick_info(info_tmp, valid_idx)
    ch_order = list(info_sub.ch_names)
    ch_order_canon = [_canonical_1020_channel(c) for c in ch_order]
    ch_order_canon_set = set(ch_order_canon)
    topo_interp = build_topomap_interpolator(info_sub, res=64)
    band_names = [str(b[2]) for b in ref_bands if len(b) >= 3]

    # Aggregate (n_bands, n_chs) per condition
    cond_means: dict[str, dict[str, Any]] = {}
    stats_rows: list[dict[str, Any]] = []
    for cond_name, cond_items in grouped.items():
        def _extract_bp_mat(it: dict[str, Any]) -> np.ndarray | None:
            bp_ch = it.get("bandpower_ch") or {}
            if not bp_ch:
                return None
            canon_bp: dict[str, dict[str, list[float]]] = {}
            for ch_raw, bmap in bp_ch.items():
                if not isinstance(bmap, dict):
                    continue
                c_can = _canonical_1020_channel(ch_raw)
                if c_can not in ch_order_canon_set:
                    continue
                bucket = canon_bp.setdefault(c_can, {})
                for bn_k, val_k in bmap.items():
                    if val_k is not None and math.isfinite(float(val_k)):
                        bucket.setdefault(str(bn_k), []).append(float(val_k))
            mat = np.full((len(band_names), len(ch_order)), np.nan, dtype=np.float64)
            has_any = False
            for bi, bn in enumerate(band_names):
                for ci, c_can in enumerate(ch_order_canon):
                    vals_c = (canon_bp.get(c_can) or {}).get(bn)
                    if vals_c:
                        mat[bi, ci] = float(np.mean(vals_c))
                        has_any = True
            return mat if has_any else None

        agg = aggregate_condition_arrays(cond_items, _extract_bp_mat, error_bar=error_bar, within_subject=within_subject)
        if agg is None:
            continue
        cond_means[cond_name] = agg

        unit_arrs = (
            agg["participant_values"]
            if within_subject
            else [item[1] for item in agg["subject_means"]]
        )
        err_type_str = "CI95" if str(error_bar or "sem").lower() == "ci95" else "SEM"
        for bi, bn in enumerate(band_names):
            vals = agg["mean"][bi, :]
            if np.any(np.isfinite(vals)):
                unit_scalp_means = [
                    float(np.nanmean(u_arr[bi, :]))
                    for u_arr in unit_arrs
                    if np.any(np.isfinite(u_arr[bi, :]))
                ]
                sc_st = compute_scalar_stats(unit_scalp_means, error_bar=error_bar)
                n_part_b = (1 if sc_st["n"] > 0 else 0) if within_subject else int(sc_st["n"])
                n_aw_b = sum(
                    1
                    for it in cond_items
                    if any(
                        isinstance(bmap, dict)
                        and _canonical_1020_channel(ch_r) in ch_order_canon_set
                        and bmap.get(bn) is not None
                        and math.isfinite(float(bmap.get(bn)))
                        for ch_r, bmap in (it.get("bandpower_ch") or {}).items()
                    )
                )
                stats_rows.append({
                    "Condition": cond_name,
                    "Band": bn,
                    "Scalp_Mean": _fin_round(sc_st["mean"], 4) if sc_st["n"] else round(float(np.nanmean(vals)), 4),
                    "Mean_Err": _fin_round(sc_st["err"], 4),
                    "Error_Type": err_type_str,
                    "N_Channels": int(np.sum(np.isfinite(vals))),
                    "N_Participants": n_part_b,
                    "N_Awakenings": n_aw_b,
                })

    if not cond_means:
        return {"status": "empty", "message": "Unable to compute group topomap averages."}

    # Shared per-band scale across condition rows
    shared_vlim: dict[str, tuple[float, float]] = {}
    for bi, bn in enumerate(band_names):
        all_vals = np.concatenate([
            cm["mean"][bi, :][np.isfinite(cm["mean"][bi, :])] for cm in cond_means.values()
        ])
        if all_vals.size == 0:
            shared_vlim[bn] = (0.0, 1.0)
        else:
            lo = float(np.min(all_vals))
            hi = float(np.max(all_vals))
            if hi <= lo:
                hi = lo + 1e-4
            shared_vlim[bn] = (lo, hi)

    base_cmap = "viridis"
    base_unit = "%" if is_rel else "µV²"

    rows_out: list[dict[str, Any]] = []
    for cond_name, cm in cond_means.items():
        bands_row = []
        for bi, bn in enumerate(band_names):
            vals = cm["mean"][bi, :]
            # Impute missing channel means before RBF/Clough-Tocher scalp interpolation
            vals = np.where(np.isfinite(vals), vals, float(np.nanmean(vals)) if np.any(np.isfinite(vals)) else 0.0)
            g = _interpolate_band_grid(topo_interp, vals, vlim=shared_vlim[bn])
            g["name"] = bn
            bands_row.append(g)
        lbl_str = format_condition_legend(
            cond_name, cm["n_participants"], cm["n_awakenings"], within_subject=within_subject
        )
        rows_out.append({
            "label": f"{cond_name} (n={cm['n_participants']})" if not within_subject else f"{cond_name} (n={cm['n_awakenings']})",
            "raw_label": cond_name,
            "legend_label": lbl_str,
            "cmap": base_cmap,
            "unit": base_unit,
            "bands": bands_row,
        })

    cond_list = list(cond_means.keys())
    pair = _resolve_contrast_pair(cond_list, cond_a, cond_b) if show_diff else None
    if pair is not None:
        ca, cb = pair
        diff_mat = cond_means[ca]["mean"] - cond_means[cb]["mean"]
        diff_bands = []
        for bi, bn in enumerate(band_names):
            dv = diff_mat[bi, :]
            # Neutralize non-finite contrast sensors to zero diff before spatial interpolation
            dv = np.where(np.isfinite(dv), dv, 0.0)
            max_abs = float(np.max(np.abs(dv))) if dv.size else 0.1
            max_abs = max(1e-4, max_abs)
            g_d = _interpolate_band_grid(topo_interp, dv, vlim=(-max_abs, max_abs))
            g_d["name"] = bn
            g_d["cmap"] = "RdBu_r"
            diff_bands.append(g_d)
        rows_out.append({
            "label": f"{ca} − {cb}",
            "raw_label": f"{ca} - {cb}",
            "cmap": "RdBu_r",
            "unit": f"Δ {base_unit}",
            "is_diff": True,
            "bands": diff_bands,
        })

    stats_df = pd.DataFrame(stats_rows)
    plot_payload = sanitize_json_value({
        "status": "ok",
        "cmap": base_cmap,
        "unit": base_unit,
        "geometry": topo_interp["geometry"],
        "rows": rows_out,
    })
    return sanitize_json_value({
        "status": "ok",
        "figure": "topomap",
        "conditions": cond_list,
        "contrast": list(pair) if pair else None,
        "plot_data": plot_payload,
        "apa_data": plot_payload,
        "stats_table": {
            "columns": list(stats_df.columns),
            "rows": stats_df.to_dict(orient="records"),
        },
    })


def _extract_trajectory_metric(it: dict[str, Any], metric: str) -> tuple[np.ndarray | None, np.ndarray | None, str]:
    """Extract ``(times_min, values, y_label)`` for a band, complexity, ratio, or physiology metric."""
    m = str(metric or "SWA").strip()
    if m in ("LZC", "Spectral_Entropy", "Hjorth_Complexity"):
        tc = (it.get("complexity") or {}).get("time_course") or {}
        xs = tc.get("bin_centers_min") or []
        ys = (tc.get("series") or {}).get(m) or []
        if not xs or len(ys) != len(xs):
            return None, None, "Index (0–1)"
        return np.asarray(xs, dtype=np.float64), np.array([float(v) if v is not None else np.nan for v in ys], dtype=np.float64), (
            "Lempel-Ziv Complexity (0–1)" if m == "LZC" else ("Spectral Entropy (0–1)" if m == "Spectral_Entropy" else "Hjorth Complexity")
        )
    if m == "Heart_Rate":
        ecg = (it.get("physiology") or {}).get("ecg") or {}
        xs = ecg.get("times_min") or []
        ys = ecg.get("values") or []
        if not ecg.get("detected") or not xs or len(ys) != len(xs):
            return None, None, "Heart Rate (BPM)"
        return np.asarray(xs, dtype=np.float64), np.array([float(v) if v is not None else np.nan for v in ys], dtype=np.float64), "Heart Rate (BPM)"
    if m == "Chin_EMG_RMS":
        emg = (it.get("physiology") or {}).get("emg") or {}
        xs = emg.get("times_min") or []
        ys = emg.get("values") or []
        if not emg.get("detected") or not xs or len(ys) != len(xs):
            return None, None, "Chin EMG RMS (µV)"
        return np.asarray(xs, dtype=np.float64), np.array([float(v) if v is not None else np.nan for v in ys], dtype=np.float64), "Chin EMG RMS (µV)"

    tr = it.get("trajectory") or {}
    xs = tr.get("bin_centers_min") or []
    if not xs:
        return None, None, "Power"
    if m in (tr.get("ratio_series") or {}):
        ys = tr["ratio_series"][m]
        return np.asarray(xs, dtype=np.float64), np.array([float(v) if v is not None else np.nan for v in ys], dtype=np.float64), f"{m} Ratio"
    bs = tr.get("band_series") or {}
    if m in bs:
        ys = bs[m]
        unit = str(tr.get("unit") or "µV²")
        y_lbl = f"{m} Relative Power (%)" if unit == "%" else f"{m} Power ({unit})"
        return np.asarray(xs, dtype=np.float64), np.array([float(v) if v is not None else np.nan for v in ys], dtype=np.float64), y_lbl
    return None, None, "Power"


def compute_group_trajectory(
    items: list[dict[str, Any]],
    *,
    group_by: str = "event",
    stage_filter: str = "all",
    exclude_flagged: bool = True,
    error_bar: str = "sem",
    metric: str = "SWA",
    within_subject: bool = False,
) -> dict[str, Any]:
    """Compute pre-awakening metric trajectories, linear OLS slopes (/min), and cross-unit stats.

    Automatically resolves ``SWA`` <-> ``Delta`` naming differences across presets and
    projects each awakening onto the reference time axis (relative ``[-dur, 0]`` min).
    """
    grouped = filter_and_group_items(
        items, group_by=group_by, stage_filter=stage_filter, exclude_flagged=exclude_flagged
    )
    if not grouped:
        return {"status": "empty", "message": "No awakenings match the current QC/stage filter."}

    # Collect available band/ratio trajectory metrics and auto-resolve SWA <-> Delta preset differences
    avail_band_metrics: list[str] = []
    avail_ratio_metrics: list[str] = []
    seen_bm: set[str] = set()
    seen_rm: set[str] = set()
    for cond_items in grouped.values():
        for it in cond_items:
            tr_it = it.get("trajectory") or {}
            for bk in list(tr_it.get("band_names") or (tr_it.get("band_series") or {}).keys()):
                if bk not in seen_bm:
                    seen_bm.add(bk)
                    avail_band_metrics.append(bk)
            for rk in list((tr_it.get("ratio_series") or {}).keys()):
                if rk not in seen_rm:
                    seen_rm.add(rk)
                    avail_ratio_metrics.append(rk)
    avail_metrics = avail_band_metrics + avail_ratio_metrics

    eff_metric = str(metric or "SWA").strip()

    def _scan_ref_grid(m_key: str) -> tuple[np.ndarray | None, float, str]:
        rx = None
        rdur = 10.0
        yl_out = m_key
        best_span = (-1.0, -1)
        for cond_items in grouped.values():
            for it in cond_items:
                xs, ys, yl = _extract_trajectory_metric(it, m_key)
                if xs is not None and ys is not None and np.any(np.isfinite(ys)):
                    s_key = (float(xs[-1] - xs[0]), int(xs.size))
                    if s_key > best_span:
                        best_span = s_key
                        rx = xs
                        rdur = float(it.get("total_dur_min") or abs(float(xs[0])) or 10.0)
                        yl_out = yl
        return rx, rdur, yl_out

    ref_x, ref_dur, y_label = _scan_ref_grid(eff_metric)
    if ref_x is None:
        if eff_metric == "SWA" and "Delta" in avail_band_metrics:
            eff_metric = "Delta"
            ref_x, ref_dur, y_label = _scan_ref_grid(eff_metric)
        elif eff_metric == "Delta" and "SWA" in avail_band_metrics:
            eff_metric = "SWA"
            ref_x, ref_dur, y_label = _scan_ref_grid(eff_metric)

    if ref_x is None:
        return {
            "status": "empty",
            "metric": eff_metric,
            "available_band_metrics": avail_band_metrics,
            "available_metrics": avail_metrics,
            "message": f"No clean trajectory data available for '{eff_metric}'.",
        }

    err_label = "±95% CI" if str(error_bar).lower() == "ci95" else "±SEM"
    band_series: dict[str, list[float | None]] = {}
    err_series: dict[str, list[float | None]] = {}
    series_labels: dict[str, str] = {}
    stats_rows: list[dict[str, Any]] = []

    for cond_name, cond_items in grouped.items():
        def _extract_aligned(it: dict[str, Any]) -> np.ndarray | None:
            xs, ys, _ = _extract_trajectory_metric(it, eff_metric)
            if xs is None or ys is None or not np.any(np.isfinite(ys)):
                return None
            return _align_1d_to_grid(xs, ys, ref_x)

        agg = aggregate_condition_arrays(cond_items, _extract_aligned, error_bar=error_bar, within_subject=within_subject)
        if agg is None:
            continue
        band_series[cond_name] = [round(float(v), 4) if math.isfinite(v) else None for v in agg["mean"]]
        err_series[cond_name] = [round(float(v), 4) if math.isfinite(v) else 0.0 for v in agg["err"]]
        series_labels[cond_name] = format_condition_legend(
            cond_name, agg["n_participants"], agg["n_awakenings"], within_subject=within_subject
        )

        fin_m = np.isfinite(agg["mean"])
        slope_val = None
        if np.sum(fin_m) >= 2:
            slope_val = round(float(np.polyfit(ref_x[fin_m], agg["mean"][fin_m], 1)[0]), 4)
        unit_arrs = (
            agg["participant_values"]
            if within_subject
            else [item[1] for item in agg["subject_means"]]
        )
        unit_t_means = [
            float(np.nanmean(u_arr))
            for u_arr in unit_arrs
            if np.any(np.isfinite(u_arr))
        ]
        tr_st = compute_scalar_stats(unit_t_means, error_bar=error_bar)
        stats_rows.append({
            "Condition": cond_name,
            "Metric": eff_metric,
            "Mean": _fin_round(tr_st["mean"], 4) if tr_st["n"] else (_fin_round(np.nanmean(agg["mean"]), 4) if np.any(fin_m) else None),
            "Mean_Err": _fin_round(tr_st["err"], 4),
            "Error_Type": "CI95" if str(error_bar or "sem").lower() == "ci95" else "SEM",
            "Start_Val": round(float(agg["mean"][fin_m][0]), 4) if np.any(fin_m) else None,
            "End_Val": round(float(agg["mean"][fin_m][-1]), 4) if np.any(fin_m) else None,
            "Linear_Slope_per_min": slope_val,
            "N_Participants": agg["n_participants"],
            "N_Awakenings": agg["n_awakenings"],
        })

    if not band_series:
        return {
            "status": "empty",
            "metric": eff_metric,
            "available_band_metrics": avail_band_metrics,
            "available_metrics": avail_metrics,
            "message": f"No valid values for '{eff_metric}' after filtering.",
        }

    plot_payload = sanitize_json_value({
        "status": "ok",
        "total_dur_min": round(ref_dur, 4),
        "bin_centers_min": [round(float(x), 4) for x in ref_x],
        "band_series": band_series,
        "err_series": err_series,
        "err_label": err_label,
        "series_labels": series_labels,
        "y_label": y_label,
        "unit": "",
        "markers": [],
    })
    stats_df = pd.DataFrame(stats_rows)
    return sanitize_json_value({
        "status": "ok",
        "figure": "trajectory",
        "metric": eff_metric,
        "available_band_metrics": avail_band_metrics,
        "available_metrics": avail_metrics,
        "y_label": y_label,
        "err_label": err_label,
        "conditions": list(band_series.keys()),
        "plot_data": plot_payload,
        "apa_data": plot_payload,
        "stats_table": {
            "columns": list(stats_df.columns),
            "rows": stats_df.to_dict(orient="records"),
        },
    })


def compute_group_spectrogram(
    items: list[dict[str, Any]],
    *,
    group_by: str = "event",
    stage_filter: str = "all",
    exclude_flagged: bool = True,
    error_bar: str = "sem",
    cond_a: str | None = None,
    cond_b: str | None = None,
    show_diff: bool = True,
    cmap: str = "RdBu_r",
    within_subject: bool = False,
) -> dict[str, Any]:
    """Aggregate condition time-frequency STFT spectrograms (dB re 1 µV²/Hz) and contrast difference.

    Aligns each recording onto the widest common ``(freq, time_min)`` grid in dB while
    preserving artifact gaps, scales condition panels to shared 5th–95th percentiles as
    uint8 base64 payloads, and scales optional ``cond_a - cond_b`` diffs to ±98th pct.
    """
    grouped = filter_and_group_items(
        items, group_by=group_by, stage_filter=stage_filter, exclude_flagged=exclude_flagged
    )
    if not grouped:
        return {"status": "empty", "message": "No awakenings match the current QC/stage filter."}

    ref_stft = None
    best_cov = (-1.0, -1.0)
    for cond_items in grouped.values():
        for it in cond_items:
            st = it.get("stft")
            if st and st.get("power_linear") is not None:
                cov = (abs(float(st.get("t_max", 0.0)) - float(st.get("t_min", 0.0))), float(st.get("f_max", 0.0)))
                if cov > best_cov:
                    best_cov = cov
                    ref_stft = st
    if ref_stft is None:
        return {"status": "empty", "message": "No STFT spectrogram cache available."}

    ref_freqs = np.asarray(ref_stft["freqs"], dtype=np.float64)
    ref_times = np.asarray(ref_stft["times_min"], dtype=np.float64)
    t_min, t_max = float(ref_stft["t_min"]), float(ref_stft["t_max"])
    f_min, f_max = float(ref_stft["f_min"]), float(ref_stft["f_max"])
    n_f, n_t = int(ref_freqs.size), int(ref_times.size)

    cond_db: dict[str, np.ndarray] = {}
    cond_meta: dict[str, dict[str, Any]] = {}
    for cond_name, cond_items in grouped.items():
        def _extract_db(it: dict[str, Any]) -> np.ndarray | None:
            st = it.get("stft")
            if not st or st.get("power_linear") is None:
                return None
            arr = np.asarray(st["power_linear"], dtype=np.float64)
            if arr.ndim != 2 or arr.shape[0] < 2 or arr.shape[1] < 2:
                return None
            # Log-transform before alignment/averaging to match dB-domain spectral aggregation
            db_arr = np.where(np.isfinite(arr), 10.0 * np.log10(np.maximum(arr, 1e-12)), np.nan)
            st_freqs = np.asarray(st.get("freqs") or [], dtype=np.float64)
            st_times = np.asarray(st.get("times_min") or [], dtype=np.float64)
            if (
                arr.shape == (n_f, n_t)
                and st_freqs.size == n_f
                and st_times.size == n_t
                and np.allclose(st_freqs, ref_freqs, atol=1e-3)
                and np.allclose(st_times, ref_times, atol=1e-3)
            ):
                return db_arr
            if st_freqs.size != arr.shape[0] or st_times.size != arr.shape[1]:
                return None

            fin_t = np.any(np.isfinite(db_arr), axis=0)
            if int(np.sum(fin_t)) < 2:
                return None

            f_aligned = np.full((n_f, st_times.size), np.nan, dtype=np.float64)
            for ti in np.flatnonzero(fin_t):
                col = db_arr[:, ti]
                fin_f = np.isfinite(col)
                if int(np.sum(fin_f)) >= 2:
                    f_aligned[:, ti] = np.interp(ref_freqs, st_freqs[fin_f], col[fin_f], left=np.nan, right=np.nan)

            # Preserve rejected-epoch NaN holes on the aligned time grid without linear bridging
            in_range = (ref_times >= st_times[0] - 1e-4) & (ref_times <= st_times[-1] + 1e-4)
            nearest_idx = np.argmin(np.abs(st_times[:, None] - ref_times[None, :]), axis=0)
            valid_grid = in_range & fin_t[nearest_idx]
            out_db = np.full((n_f, n_t), np.nan, dtype=np.float64)
            for fi in range(n_f):
                row_vals = f_aligned[fi, :]
                fin_r = np.isfinite(row_vals)
                if int(np.sum(fin_r)) >= 2:
                    interp_row = np.interp(ref_times, st_times[fin_r], row_vals[fin_r], left=np.nan, right=np.nan)
                    out_db[fi, :] = np.where(valid_grid, interp_row, np.nan)
            return out_db if np.any(np.isfinite(out_db)) else None

        agg = aggregate_condition_arrays(cond_items, _extract_db, error_bar=error_bar, within_subject=within_subject)
        if agg is not None:
            cond_db[cond_name] = agg["mean"]
            cond_meta[cond_name] = agg

    if not cond_db:
        return {"status": "empty", "message": "No aligned STFT spectrograms available."}

    # Shared 5th-95th percentile scale across all conditions (already averaged in dB domain)
    all_db_flat = np.concatenate([m[np.isfinite(m)] for m in cond_db.values()])
    vmin, vmax = np.percentile(all_db_flat, [5, 95]) if all_db_flat.size else (-20.0, 20.0)
    if not math.isfinite(vmin) or not math.isfinite(vmax) or vmax <= vmin:
        vmin, vmax = -20.0, 20.0

    panels: list[dict[str, Any]] = []
    stats_rows: list[dict[str, Any]] = []
    for cname, db_mat in cond_db.items():
        agg = cond_meta[cname]
        # Replace non-finite holes with vmin so uint8 color encoding stays bounded cleanly
        db_safe = np.where(np.isfinite(db_mat), db_mat, vmin)
        clipped = np.clip(db_safe, vmin, vmax)
        norm = (clipped - vmin) / max(1e-9, float(vmax - vmin))
        u8 = np.clip(np.round(norm * 255.0), 0, 255).astype(np.uint8)
        b64 = base64.b64encode(np.ascontiguousarray(u8).tobytes()).decode("ascii")
        lbl_str = format_condition_legend(
            cname, agg["n_participants"], agg["n_awakenings"], within_subject=within_subject
        )
        panels.append({
            "condition": cname,
            "label": lbl_str,
            "n_freq": n_f,
            "n_time": n_t,
            "t_min": t_min,
            "t_max": t_max,
            "f_min": f_min,
            "f_max": f_max,
            "vmin": round(float(vmin), 3),
            "vmax": round(float(vmax), 3),
            "cmap": cmap,
            "is_diff": False,
            "cbar_label": "Power Spectral Density (dB re 1 µV²/Hz)",
            "matrix_u8_b64": b64,
        })
        stats_rows.append({
            "Condition": cname,
            "Mean_dB": round(float(np.nanmean(db_mat)), 3),
            "P5_dB": round(float(np.nanpercentile(db_mat, 5)), 3),
            "P95_dB": round(float(np.nanpercentile(db_mat, 95)), 3),
            "N_Participants": agg["n_participants"],
            "N_Awakenings": agg["n_awakenings"],
        })

    cond_list = list(cond_db.keys())
    pair = _resolve_contrast_pair(cond_list, cond_a, cond_b) if show_diff else None
    if pair is not None:
        ca, cb = pair
        diff_db = cond_db[ca] - cond_db[cb]
        d_abs = float(np.nanpercentile(np.abs(diff_db[np.isfinite(diff_db)]), 98)) if np.any(np.isfinite(diff_db)) else 3.0
        d_abs = max(0.5, d_abs)
        # Map non-finite contrast cells to neutral 0.0 dB before symmetric uint8 quantization
        diff_safe = np.where(np.isfinite(diff_db), diff_db, 0.0)
        d_clipped = np.clip(diff_safe, -d_abs, d_abs)
        d_norm = (d_clipped + d_abs) / (2.0 * d_abs)
        d_u8 = np.clip(np.round(d_norm * 255.0), 0, 255).astype(np.uint8)
        d_b64 = base64.b64encode(np.ascontiguousarray(d_u8).tobytes()).decode("ascii")
        panels.append({
            "condition": f"{ca} - {cb}",
            "label": f"{ca} − {cb} (Difference)",
            "n_freq": n_f,
            "n_time": n_t,
            "t_min": t_min,
            "t_max": t_max,
            "f_min": f_min,
            "f_max": f_max,
            "vmin": round(-d_abs, 3),
            "vmax": round(d_abs, 3),
            "cmap": "RdBu_r",
            "is_diff": True,
            "cbar_label": "Δ Power Spectral Density (dB)",
            "matrix_u8_b64": d_b64,
        })

    stats_df = pd.DataFrame(stats_rows)
    plot_payload = sanitize_json_value({
        "status": "ok",
        "cmap": cmap,
        "panels": panels,
        "freqs": np.round(ref_freqs, 3).tolist(),
        "times_min": np.round(ref_times, 4).tolist(),
    })
    return sanitize_json_value({
        "status": "ok",
        "figure": "spectrogram",
        "conditions": cond_list,
        "contrast": list(pair) if pair else None,
        "plot_data": plot_payload,
        "apa_data": plot_payload,
        "stats_table": {
            "columns": list(stats_df.columns),
            "rows": stats_df.to_dict(orient="records"),
        },
    })


def _extract_biomarker_scalar(it: dict[str, Any], biomarker: str) -> float | None:
    """Extract a scalar biomarker from an awakening cache entry (covering all 14 ``BIOMARKER_DEFS`` keys)."""
    b = str(biomarker or "rem_density_per_min").strip()
    rem_s = (it.get("rem") or {}).get("summary") or {}
    mic_s = (it.get("micro") or {}).get("summary") or {}
    coup = (it.get("micro") or {}).get("coupling") or {}
    comp_s = (it.get("complexity") or {}).get("summary") or {}
    ap_m = it.get("aperiodic_mean") or {}
    hz = (it.get("asymmetry") or {}).get("hot_zone") or {}
    ecg = (it.get("physiology") or {}).get("ecg") or {}
    emg = (it.get("physiology") or {}).get("emg") or {}

    val: Any = None
    if b == "rem_density_per_min":
        val = rem_s.get("rem_density_per_min")
    elif b == "rem_3s_density_pct":
        val = rem_s.get("mini_epoch_3s_pct")
    elif b == "phasic_rem_pct":
        val = rem_s.get("phasic_rem_pct")
    elif b == "spindle_density":
        val = mic_s.get("mean_sp_density")
    elif b == "so_density":
        val = mic_s.get("mean_sw_density")
    elif b == "so_spindle_mvl":
        # Support both nested coupling.summary and legacy flat coupling schemas
        coup_sum = coup.get("summary") if isinstance(coup.get("summary"), dict) else coup
        val = (coup_sum or {}).get("mvl")
    elif b == "lzc":
        val = comp_s.get("mean_lzc")
    elif b == "spectral_entropy":
        val = comp_s.get("mean_spectral_entropy")
    elif b == "aperiodic_exponent":
        val = ap_m.get("exponent")
    elif b == "posterior_hot_zone":
        val = hz.get("hot_zone_index")
    elif b == "frontal_alpha_asymmetry":
        val = (it.get("asymmetry") or {}).get("frontal_alpha_asym")
    elif b == "heart_rate_bpm":
        val = ecg.get("mean_hr_bpm") if ecg.get("detected") else None
    elif b == "hrv_rmssd_ms":
        val = ecg.get("hrv_rmssd_ms") if ecg.get("detected") else None
    elif b == "rem_atonia_index":
        val = emg.get("atonia_index") if emg.get("detected") else None

    if val is None:
        return None
    try:
        fv = float(val)
        return fv if math.isfinite(fv) else None
    except (TypeError, ValueError):
        return None


def compute_group_biomarker(
    items: list[dict[str, Any]],
    *,
    group_by: str = "event",
    stage_filter: str = "all",
    exclude_flagged: bool = True,
    error_bar: str = "sem",
    biomarker: str = "rem_density_per_min",
    within_subject: bool = False,
) -> dict[str, Any]:
    """Compare any scalar biomarker in ``BIOMARKER_DEFS`` across conditions with ``paired_links`` for >=2 conditions."""
    grouped = filter_and_group_items(
        items, group_by=group_by, stage_filter=stage_filter, exclude_flagged=exclude_flagged
    )
    if not grouped:
        return {"status": "empty", "message": "No awakenings match the current QC/stage filter."}

    bdef = BIOMARKER_DEFS.get(biomarker, {"label": biomarker, "unit": "", "y_label": biomarker, "zero_line": False})
    err_label = "±95% CI" if str(error_bar).lower() == "ci95" else "±SEM"

    conds_out: list[dict[str, Any]] = []
    stats_rows: list[dict[str, Any]] = []
    subj_cond_map: dict[str, list[str]] = {}

    for cond_name, cond_items in grouped.items():
        if within_subject:
            vals = []
            pts = []
            for idx, it in enumerate(cond_items):
                v = _extract_biomarker_scalar(it, biomarker)
                if v is not None:
                    vals.append(v)
                    pts.append({
                        "participant": f"Awakening #{it.get('awakening_num', idx + 1)}",
                        "value": round(v, 4),
                        "n_awakenings": 1,
                    })
            if not vals:
                continue
            st = compute_scalar_stats(vals, error_bar=error_bar)
            n_p, n_aw = 1, len(vals)
        else:
            by_subj: dict[str, list[float]] = {}
            n_aw = 0
            for idx, it in enumerate(cond_items):
                v = _extract_biomarker_scalar(it, biomarker)
                if v is None:
                    continue
                subj = str(it.get("participant") or it.get("recording_key") or f"S_{idx}")
                by_subj.setdefault(subj, []).append(v)
                n_aw += 1
            if not by_subj:
                continue
            pts = []
            subj_vals = []
            for subj in sorted(by_subj.keys()):
                sv = float(np.mean(by_subj[subj]))
                subj_vals.append(sv)
                pts.append({
                    "participant": subj,
                    "value": round(sv, 4),
                    "n_awakenings": len(by_subj[subj]),
                })
                subj_cond_map.setdefault(subj, []).append(cond_name)
            st = compute_scalar_stats(subj_vals, error_bar=error_bar)
            n_p = len(subj_vals)

        conds_out.append({
            "label": cond_name,
            "mean": round(st["mean"], 4),
            "sd": _fin_round(st["sd"], 4),
            "sem": _fin_round(st["sem"], 4),
            "ci95": _fin_round(st["ci95"], 4),
            "err": round(st["err"], 4) if math.isfinite(st["err"]) else 0.0,
            "n_participants": n_p,
            "n_awakenings": n_aw,
            "points": pts,
        })
        stats_rows.append({
            "Condition": cond_name,
            "Biomarker": bdef["label"],
            "Mean": round(st["mean"], 4),
            "SD": _fin_round(st["sd"], 4),
            "SEM": _fin_round(st["sem"], 4),
            "CI95": _fin_round(st["ci95"], 4),
            "N_Participants": n_p,
            "N_Awakenings": n_aw,
        })

    if not conds_out:
        return {"status": "empty", "message": f"No valid values found for '{bdef['label']}'."}

    paired_links = [
        {"participant": subj}
        for subj, c_list in sorted(subj_cond_map.items())
        if len(set(c_list)) >= 2
    ]

    plot_payload = sanitize_json_value({
        "status": "ok",
        "biomarker": biomarker,
        "biomarker_label": bdef["label"],
        "y_label": bdef["y_label"],
        "x_label": "Condition",
        "err_label": err_label,
        "zero_line": bool(bdef.get("zero_line")),
        "conditions": conds_out,
        "paired_links": paired_links,
        "within_subject": within_subject,
    })
    stats_df = pd.DataFrame(stats_rows)
    return sanitize_json_value({
        "status": "ok",
        "figure": "biomarker",
        "biomarker": biomarker,
        "err_label": err_label,
        "conditions": [c["label"] for c in conds_out],
        "plot_data": plot_payload,
        "apa_data": plot_payload,
        "stats_table": {
            "columns": list(stats_df.columns),
            "rows": stats_df.to_dict(orient="records"),
        },
    })


def compute_group_wpli(
    items: list[dict[str, Any]],
    *,
    group_by: str = "event",
    stage_filter: str = "all",
    exclude_flagged: bool = True,
    error_bar: str = "sem",
    band: str = "Alpha",
    cond_a: str | None = None,
    cond_b: str | None = None,
    show_diff: bool = True,
    within_subject: bool = False,
) -> dict[str, Any]:
    """Aggregate symmetric debiased squared wPLI matrices (``dwPLI²`` in ``[0, 1]``) on shared canonical channels.

    Intersects canonical 10-20 channels (>=2 required), falls back to the first available
    band when needed, scales conditions via shared ``cividis`` ``[0, max(0.10, peak)]``,
    and optionally adds an ``RdBu_r`` ``cond_a - cond_b`` difference matrix.
    """
    grouped = filter_and_group_items(
        items, group_by=group_by, stage_filter=stage_filter, exclude_flagged=exclude_flagged
    )
    if not grouped:
        return {"status": "empty", "message": "No awakenings match the current QC/stage filter."}

    # Determine common canonical EEG channels and union of available bands across surviving dwPLI² entries
    common_canons: list[str] | None = None
    avail_bands: list[str] = []
    avail_band_set: set[str] = set()
    for cond_items in grouped.values():
        for it in cond_items:
            wp = it.get("wpli") or {}
            chs = wp.get("channels") or []
            mats = wp.get("matrices") or {}
            if not chs or not mats:
                continue
            for b_cand in list(wp.get("bands") or mats.keys()):
                if b_cand not in avail_band_set:
                    avail_band_set.add(b_cand)
                    avail_bands.append(b_cand)
            it_canons: list[str] = []
            seen_it: set[str] = set()
            for c in chs:
                cc = _canonical_1020_channel(c)
                if cc not in seen_it:
                    seen_it.add(cc)
                    it_canons.append(cc)
            if common_canons is None:
                common_canons = it_canons
            else:
                common_canons = [cc for cc in common_canons if cc in seen_it]

    common_chs = list(common_canons or [])
    if len(common_chs) < 2:
        return {"status": "empty", "message": "Need at least 2 common EEG channels with dwPLI² data across awakenings."}

    target_band = band if band in avail_bands else (avail_bands[0] if avail_bands else band)
    n_ch = len(common_chs)
    upper_mask = np.triu(np.ones((n_ch, n_ch), dtype=bool), k=1)

    cond_mats: dict[str, dict[str, Any]] = {}
    for cname, cond_items in grouped.items():
        def _extract_wpli_mat(it: dict[str, Any]) -> np.ndarray | None:
            wp = it.get("wpli") or {}
            chs = wp.get("channels") or []
            mat_raw = (wp.get("matrices") or {}).get(target_band)
            if not chs or mat_raw is None:
                return None
            canon_to_idx: dict[str, int] = {}
            for ci_w, ch_w in enumerate(chs):
                cc = _canonical_1020_channel(ch_w)
                if cc not in canon_to_idx:
                    canon_to_idx[cc] = ci_w
            if any(cc not in canon_to_idx for cc in common_chs):
                return None
            idx = [canon_to_idx[cc] for cc in common_chs]
            sub = np.asarray(mat_raw, dtype=np.float64)[np.ix_(idx, idx)]
            return sub

        agg = aggregate_condition_arrays(cond_items, _extract_wpli_mat, error_bar=error_bar, within_subject=within_subject)
        if agg is not None:
            cond_mats[cname] = agg

    if not cond_mats:
        return {"status": "empty", "message": f"No dwPLI² connectivity data available for band '{target_band}'."}

    vmax_shared = max(
        0.10,
        max(float(np.nanmax(cm["mean"])) if np.any(np.isfinite(cm["mean"])) else 0.1 for cm in cond_mats.values()),
    )

    panels: list[dict[str, Any]] = []
    stats_rows: list[dict[str, Any]] = []
    for cname, agg in cond_mats.items():
        mat = np.where(np.isfinite(agg["mean"]), agg["mean"], 0.0)
        np.fill_diagonal(mat, 0.0)
        g_mean = round(float(np.mean(mat[upper_mask])), 4) if np.any(upper_mask) else 0.0
        lbl_str = format_condition_legend(
            cname, agg["n_participants"], agg["n_awakenings"], within_subject=within_subject
        )
        panels.append({
            "condition": cname,
            "label": lbl_str,
            "channels": common_chs,
            "band": target_band,
            "matrix": np.round(mat, 4).tolist(),
            "vmin": 0.0,
            "vmax": round(vmax_shared, 4),
            "diverging": False,
            "cmap": "cividis",
        })
        stats_rows.append({
            "Condition": cname,
            "Band": target_band,
            "Global_Mean_dwPLI2": g_mean,
            "Max_Pair_dwPLI2": round(float(np.max(mat[upper_mask])), 4) if np.any(upper_mask) else 0.0,
            "N_Channels": n_ch,
            "N_Participants": agg["n_participants"],
            "N_Awakenings": agg["n_awakenings"],
        })

    cond_list = list(cond_mats.keys())
    pair = _resolve_contrast_pair(cond_list, cond_a, cond_b) if show_diff else None
    if pair is not None:
        ca, cb = pair
        diff_mat = cond_mats[ca]["mean"] - cond_mats[cb]["mean"]
        diff_mat = np.where(np.isfinite(diff_mat), diff_mat, 0.0)
        np.fill_diagonal(diff_mat, 0.0)
        m_abs = max(0.05, float(np.max(np.abs(diff_mat))))
        panels.append({
            "condition": f"{ca} - {cb}",
            "label": f"{ca} − {cb} (Difference)",
            "channels": common_chs,
            "band": target_band,
            "matrix": np.round(diff_mat, 4).tolist(),
            "vmin": round(-m_abs, 4),
            "vmax": round(m_abs, 4),
            "diverging": True,
            "cmap": "RdBu_r",
        })

    stats_df = pd.DataFrame(stats_rows)
    plot_payload = sanitize_json_value({
        "status": "ok",
        "band": target_band,
        "available_bands": avail_bands,
        "channels": common_chs,
        "panels": panels,
    })
    return sanitize_json_value({
        "status": "ok",
        "figure": "wpli",
        "band": target_band,
        "available_bands": avail_bands,
        "conditions": cond_list,
        "contrast": list(pair) if pair else None,
        "plot_data": plot_payload,
        "apa_data": plot_payload,
        "stats_table": {
            "columns": list(stats_df.columns),
            "rows": stats_df.to_dict(orient="records"),
        },
    })


def compute_study_group_figure(
    items: list[dict[str, Any]],
    *,
    figure: str = "psd",
    group_by: str = "event",
    stage_filter: str = "all",
    exclude_flagged: bool = True,
    error_bar: str = "sem",
    cond_a: str | None = None,
    cond_b: str | None = None,
    params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Dispatch any of the 6 Batch Study Group Figures with strict participant-first averaging.

    Supported ``figure`` values: ``"psd"``, ``"topomap"``, ``"trajectory"``,
    ``"spectrogram"``, ``"biomarker"``, and ``"wpli"``. Supported ``params`` keys:
    ``roi``, ``channels``, ``metric``, ``cmap``, ``biomarker``, ``band``, and ``show_diff``.
    """
    p = params or {}
    fig_k = str(figure or "psd").strip().lower()
    if fig_k == "psd":
        return compute_group_psd(
            items,
            group_by=group_by,
            stage_filter=stage_filter,
            exclude_flagged=exclude_flagged,
            error_bar=error_bar,
            roi=str(p.get("roi") or "All EEG"),
            custom_channels=p.get("channels"),
        )
    if fig_k == "topomap":
        return compute_group_topomap(
            items,
            group_by=group_by,
            stage_filter=stage_filter,
            exclude_flagged=exclude_flagged,
            error_bar=error_bar,
            cond_a=cond_a,
            cond_b=cond_b,
            show_diff=bool(p.get("show_diff", True)),
        )
    if fig_k == "trajectory":
        return compute_group_trajectory(
            items,
            group_by=group_by,
            stage_filter=stage_filter,
            exclude_flagged=exclude_flagged,
            error_bar=error_bar,
            metric=str(p.get("metric") or "SWA"),
        )
    if fig_k == "spectrogram":
        return compute_group_spectrogram(
            items,
            group_by=group_by,
            stage_filter=stage_filter,
            exclude_flagged=exclude_flagged,
            error_bar=error_bar,
            cond_a=cond_a,
            cond_b=cond_b,
            show_diff=bool(p.get("show_diff", True)),
            cmap=str(p.get("cmap") or "RdBu_r"),
        )
    if fig_k == "biomarker":
        return compute_group_biomarker(
            items,
            group_by=group_by,
            stage_filter=stage_filter,
            exclude_flagged=exclude_flagged,
            error_bar=error_bar,
            biomarker=str(p.get("biomarker") or "rem_density_per_min"),
        )
    if fig_k == "wpli":
        return compute_group_wpli(
            items,
            group_by=group_by,
            stage_filter=stage_filter,
            exclude_flagged=exclude_flagged,
            error_bar=error_bar,
            band=str(p.get("band") or "Alpha"),
            cond_a=cond_a,
            cond_b=cond_b,
            show_diff=bool(p.get("show_diff", True)),
        )
    raise ValueError(f"Unsupported group figure kind: {figure}")


# =========================================================================
# Within-Subject Single-Recording Module Aggregators (Mean All / By Cond)
# =========================================================================

def compute_within_subject_module(
    items: list[dict[str, Any]],
    *,
    module: str,
    scope: str = "mean",
    group_by: str = "event",
    cond_a: str | None = None,
    cond_b: str | None = None,
    params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute within-subject Mean (All) or By Condition payload across ±SEM for 10 publication modules.

    Filters to ``n_clean > 0`` awakenings for EEG modules (``spectral``, ``topomap``,
    ``spectrogram``, ``trajectory``, ``complexity``, ``asymmetry``, ``connectivity``, ``micro``)
    while retaining all awakenings for ``rem`` and ``physiology``. Pools SO-spindle coupling
    via coupled-count weighted complex resultants for ``micro``.
    """
    p = params or {}
    eff_group_by = "overall" if str(scope).lower() == "mean" else (group_by if group_by in ("event", "stage") else "event")
    grouped = filter_and_group_items(items, group_by=eff_group_by, stage_filter="all", exclude_flagged=False)
    if not grouped:
        return {"status": "empty", "message": "No clean awakenings available for averaging."}

    # Ensure clean items with >0 clean epochs for EEG modules
    clean_items = [it for it in items if int(it.get("n_clean") or 0) > 0]
    mod = str(module or "").strip().lower()
    cond_names = list(grouped.keys())
    meta_out: dict[str, Any] = {
        "scope": scope,
        "group_by": eff_group_by,
        "conditions": cond_names,
        "n_awakenings_total": len(items),
        "n_awakenings_clean": len(clean_items),
        "condition_counts": {k: len(v) for k, v in grouped.items()},
    }

    if mod == "spectral":
        res = compute_group_psd(
            clean_items,
            group_by=eff_group_by,
            stage_filter="all",
            exclude_flagged=False,
            error_bar="sem",
            roi="All EEG",
            within_subject=True,
        )
        res["meta"] = meta_out
        return res

    if mod == "topomap":
        res = compute_group_topomap(
            clean_items,
            group_by=eff_group_by,
            stage_filter="all",
            exclude_flagged=False,
            error_bar="sem",
            cond_a=cond_a,
            cond_b=cond_b,
            show_diff=(len(grouped) >= 2),
            within_subject=True,
        )
        res["meta"] = meta_out
        return res

    if mod == "spectrogram":
        if not clean_items:
            return {"status": "empty", "message": "No clean awakenings available for spectrogram.", "meta": meta_out}
        res = compute_group_spectrogram(
            clean_items,
            group_by=eff_group_by,
            stage_filter="all",
            exclude_flagged=False,
            error_bar="sem",
            cond_a=cond_a,
            cond_b=cond_b,
            show_diff=(len(grouped) >= 2),
            cmap=str(p.get("cmap") or "RdBu_r"),
            within_subject=True,
        )
        res["meta"] = meta_out
        return res

    if mod == "trajectory":
        clean_grouped = filter_and_group_items(clean_items, group_by=eff_group_by, stage_filter="all", exclude_flagged=False)
        if not clean_grouped:
            return {"status": "empty", "message": "No clean awakenings for trajectory averaging.", "meta": meta_out}
        # In Mean (All), average each band & ratio across awakenings with ±SEM ribbons;
        # in By Condition, plot the selected metric (defaulting to "SWA" with SWA <-> Delta fallback) across conditions with ±SEM ribbons.
        if str(scope).lower() == "mean":
            first_tr: dict[str, Any] = {}
            best_tr_key = (-1.0, -1)
            b_names: list[str] = []
            r_names: list[str] = []
            b_set: set[str] = set()
            r_set: set[str] = set()
            for it in clean_items:
                tr_c = it.get("trajectory") or {}
                xs_c = tr_c.get("bin_centers_min")
                if xs_c:
                    s_key = (float(xs_c[-1]) - float(xs_c[0]), len(xs_c))
                    if s_key > best_tr_key:
                        best_tr_key = s_key
                        first_tr = tr_c
                    for bn_c in list(tr_c.get("band_names") or (tr_c.get("band_series") or {}).keys()):
                        if bn_c not in b_set:
                            b_set.add(bn_c)
                            b_names.append(bn_c)
                    for rn_c in list((tr_c.get("ratio_series") or {}).keys()):
                        if rn_c not in r_set:
                            r_set.add(rn_c)
                            r_names.append(rn_c)
            if not first_tr:
                return {"status": "empty", "message": "No trajectory data available.", "meta": meta_out}
            ref_x = np.asarray(first_tr["bin_centers_min"], dtype=np.float64)
            dur = float(first_tr.get("total_dur_min") or 10.0)
            unit = str(first_tr.get("unit") or "µV²")

            band_series: dict[str, list[float | None]] = {}
            err_series: dict[str, list[float | None]] = {}
            for bn in b_names:
                def _ext_b(it: dict[str, Any], bname: str = bn) -> np.ndarray | None:
                    tr = it.get("trajectory") or {}
                    xs = np.asarray(tr.get("bin_centers_min") or [], dtype=np.float64)
                    ys_raw = (tr.get("band_series") or {}).get(bname)
                    if xs.size == 0 or not ys_raw:
                        return None
                    ys = np.array([float(v) if v is not None else np.nan for v in ys_raw], dtype=np.float64)
                    return _align_1d_to_grid(xs, ys, ref_x)
                agg = aggregate_condition_arrays(clean_items, _ext_b, error_bar="sem", within_subject=True)
                if agg is not None:
                    band_series[bn] = [round(float(v), 4) if math.isfinite(v) else None for v in agg["mean"]]
                    err_series[bn] = [round(float(v), 4) if math.isfinite(v) else 0.0 for v in agg["err"]]

            ratio_series: dict[str, list[float | None]] = {}
            for rn in r_names:
                def _ext_r(it: dict[str, Any], rname: str = rn) -> np.ndarray | None:
                    tr = it.get("trajectory") or {}
                    xs = np.asarray(tr.get("bin_centers_min") or [], dtype=np.float64)
                    ys_raw = (tr.get("ratio_series") or {}).get(rname)
                    if xs.size == 0 or not ys_raw:
                        return None
                    ys = np.array([float(v) if v is not None else np.nan for v in ys_raw], dtype=np.float64)
                    return _align_1d_to_grid(xs, ys, ref_x)
                agg = aggregate_condition_arrays(clean_items, _ext_r, error_bar="sem", within_subject=True)
                if agg is not None:
                    ratio_series[rn] = [round(float(v), 4) if math.isfinite(v) else None for v in agg["mean"]]
                    err_series[rn] = [round(float(v), 4) if math.isfinite(v) else 0.0 for v in agg["err"]]

            rows_tbl = []
            for i, xv in enumerate(ref_x):
                rd: dict[str, Any] = {"Bin_Center_min": round(float(xv), 2), "N_Awakenings": len(clean_items)}
                for bn in b_names:
                    rd[bn] = band_series.get(bn, [None])[i] if bn in band_series else None
                for rn in r_names:
                    rd[rn] = ratio_series.get(rn, [None])[i] if rn in ratio_series else None
                rows_tbl.append(rd)
            df_t = pd.DataFrame(rows_tbl)
            return sanitize_json_value({
                "status": "ok",
                "mode": "mean",
                "meta": meta_out,
                "bin_sec": int(first_tr.get("bin_sec") or 60),
                "total_dur_min": round(dur, 4),
                "unit": unit,
                "bin_centers_min": [round(float(x), 4) for x in ref_x],
                "band_names": b_names,
                "band_series": band_series,
                "ratio_series": ratio_series,
                "err_series": err_series,
                "err_label": "±SEM",
                "markers": [],
                "table": {"columns": list(df_t.columns), "rows": rows_tbl},
            })

        metric = str(p.get("metric") or "SWA")
        res = compute_group_trajectory(
            clean_items,
            group_by=eff_group_by,
            stage_filter="all",
            exclude_flagged=False,
            error_bar="sem",
            metric=metric,
            within_subject=True,
        )
        res["mode"] = "condition"
        res["meta"] = meta_out
        return res

    if mod == "complexity":
        clean_grouped = filter_and_group_items(clean_items, group_by=eff_group_by, stage_filter="all", exclude_flagged=False)
        if not clean_grouped:
            return {"status": "empty", "message": "No clean awakenings for complexity averaging.", "meta": meta_out}

        groups_bar: list[dict[str, Any]] = []
        tc_band_series: dict[str, list[float | None]] = {}
        tc_err_series: dict[str, list[float | None]] = {}
        tc_labels: dict[str, str] = {}
        ref_x = None
        ref_dur = 10.0
        best_tc_span = (-1.0, -1)
        for it in clean_items:
            tc = (it.get("complexity") or {}).get("time_course") or {}
            xs_tc = tc.get("bin_centers_min")
            if xs_tc:
                s_key = (float(xs_tc[-1]) - float(xs_tc[0]), len(xs_tc))
                if s_key > best_tc_span:
                    best_tc_span = s_key
                    ref_x = np.asarray(xs_tc, dtype=np.float64)
                    ref_dur = float(tc.get("total_dur_min") or 10.0)

        rows_tbl: list[dict[str, Any]] = []
        for cname, c_items in clean_grouped.items():
            lzc_vals = [float((it.get("complexity") or {}).get("summary", {}).get("mean_lzc")) for it in c_items if (it.get("complexity") or {}).get("summary", {}).get("mean_lzc") is not None]
            sp_vals = [float((it.get("complexity") or {}).get("summary", {}).get("mean_spectral_entropy")) for it in c_items if (it.get("complexity") or {}).get("summary", {}).get("mean_spectral_entropy") is not None]
            pe_vals = [float((it.get("complexity") or {}).get("summary", {}).get("mean_perm_entropy")) for it in c_items if (it.get("complexity") or {}).get("summary", {}).get("mean_perm_entropy") is not None]
            hj_vals = [float((it.get("complexity") or {}).get("summary", {}).get("mean_hjorth_complexity")) for it in c_items if (it.get("complexity") or {}).get("summary", {}).get("mean_hjorth_complexity") is not None]
            st_lzc = compute_scalar_stats(lzc_vals, error_bar="sem")
            st_sp = compute_scalar_stats(sp_vals, error_bar="sem")
            st_pe = compute_scalar_stats(pe_vals, error_bar="sem")
            st_hj = compute_scalar_stats(hj_vals, error_bar="sem")
            groups_bar.append({
                "label": cname,
                "lzc": round(st_lzc["mean"], 4) if st_lzc["n"] else None,
                "lzc_err": round(st_lzc["sem"], 4) if math.isfinite(st_lzc["sem"]) else 0.0,
                "spectral_entropy": round(st_sp["mean"], 4) if st_sp["n"] else None,
                "spectral_entropy_err": round(st_sp["sem"], 4) if math.isfinite(st_sp["sem"]) else 0.0,
                "n_awakenings": st_lzc["n"],
            })
            rows_tbl.append({
                "Condition": cname,
                "N_Awakenings": st_lzc["n"],
                "LZC_Mean": round(st_lzc["mean"], 4) if st_lzc["n"] else None,
                "LZC_SEM": _fin_round(st_lzc["sem"], 4),
                "Spectral_Entropy_Mean": round(st_sp["mean"], 4) if st_sp["n"] else None,
                "Spectral_Entropy_SEM": _fin_round(st_sp["sem"], 4),
                "Perm_Entropy_Mean": round(st_pe["mean"], 4) if st_pe["n"] else None,
                "Hjorth_Complexity_Mean": round(st_hj["mean"], 4) if st_hj["n"] else None,
            })
            if ref_x is not None:
                def _ext_lzc(it: dict[str, Any]) -> np.ndarray | None:
                    tc = (it.get("complexity") or {}).get("time_course") or {}
                    xs = np.asarray(tc.get("bin_centers_min") or [], dtype=np.float64)
                    ys_raw = (tc.get("series") or {}).get("LZC") or []
                    if xs.size == 0 or not ys_raw:
                        return None
                    ys = np.array([float(v) if v is not None else np.nan for v in ys_raw], dtype=np.float64)
                    return _align_1d_to_grid(xs, ys, ref_x)
                agg_tc = aggregate_condition_arrays(c_items, _ext_lzc, error_bar="sem", within_subject=True)
                if agg_tc is not None:
                    tc_band_series[cname] = [round(float(v), 4) if math.isfinite(v) else None for v in agg_tc["mean"]]
                    tc_err_series[cname] = [round(float(v), 4) if math.isfinite(v) else 0.0 for v in agg_tc["err"]]
                    tc_labels[cname] = format_condition_legend(cname, 1, agg_tc["n_awakenings"], within_subject=True)

        # Also per-channel mean when scope == "mean"
        per_ch_out: list[dict[str, Any]] = []
        if str(scope).lower() == "mean":
            ch_lzc: dict[str, list[float]] = {}
            ch_sp: dict[str, list[float]] = {}
            for it in clean_items:
                for row_c in (it.get("complexity") or {}).get("per_channel") or []:
                    ch_nm = str(row_c.get("channel") or "")
                    if ch_nm:
                        if row_c.get("lzc") is not None:
                            ch_lzc.setdefault(ch_nm, []).append(float(row_c["lzc"]))
                        if row_c.get("spectral_entropy") is not None:
                            ch_sp.setdefault(ch_nm, []).append(float(row_c["spectral_entropy"]))
            for ch_nm in ch_lzc.keys():
                sl = compute_scalar_stats(ch_lzc[ch_nm])
                ss = compute_scalar_stats(ch_sp.get(ch_nm, []))
                per_ch_out.append({
                    "channel": ch_nm,
                    "lzc": round(sl["mean"], 4) if sl["n"] else 0.0,
                    "lzc_err": round(sl["sem"], 4) if math.isfinite(sl["sem"]) else 0.0,
                    "spectral_entropy": round(ss["mean"], 4) if ss["n"] else 0.0,
                    "spectral_entropy_err": round(ss["sem"], 4) if math.isfinite(ss["sem"]) else 0.0,
                })

        return sanitize_json_value({
            "status": "ok",
            "meta": meta_out,
            "groups": groups_bar,
            "per_channel": per_ch_out,
            "time_course": {
                "bin_centers_min": [round(float(x), 4) for x in ref_x] if ref_x is not None else [],
                "band_series": tc_band_series,
                "err_series": tc_err_series,
                "err_label": "±SEM",
                "series_labels": tc_labels,
                "total_dur_min": round(ref_dur, 4),
                "y_label": "Lempel-Ziv Complexity (0–1)",
            },
            "table": {"columns": list(rows_tbl[0].keys()) if rows_tbl else [], "rows": rows_tbl},
        })

    if mod == "connectivity":
        res = compute_group_wpli(
            clean_items,
            group_by=eff_group_by,
            stage_filter="all",
            exclude_flagged=False,
            error_bar="sem",
            band=str(p.get("band") or "Alpha"),
            cond_a=cond_a,
            cond_b=cond_b,
            show_diff=(len(grouped) >= 2),
            within_subject=True,
        )
        res["meta"] = meta_out
        return res

    if mod == "asymmetry":
        clean_grouped = filter_and_group_items(clean_items, group_by=eff_group_by, stage_filter="all", exclude_flagged=False)
        if not clean_grouped:
            return {"status": "empty", "message": "No clean awakenings for asymmetry averaging.", "meta": meta_out}
        band = str(p.get("band") or "Alpha")
        pairs_rows: list[dict[str, Any]] = []
        ap_rows: list[dict[str, Any]] = []
        hz_rows: list[dict[str, Any]] = []
        for cname, c_items in clean_grouped.items():
            pair_vals: dict[str, list[float]] = {}
            ap_vals: dict[str, list[float]] = {}
            hz_vals: list[float] = []
            for it in c_items:
                asym = it.get("asymmetry") or {}
                for pr in asym.get("pairs") or []:
                    v = (pr.get("values") or {}).get(band)
                    if v is not None and math.isfinite(float(v)):
                        pair_vals.setdefault(str(pr["pair"]), []).append(float(v))
                for ap in asym.get("ap_gradients") or []:
                    v = (ap.get("log_values") or {}).get(band)
                    if v is not None and math.isfinite(float(v)):
                        ap_vals.setdefault(str(ap["label"]), []).append(float(v))
                hz_v = (asym.get("hot_zone") or {}).get("hot_zone_index")
                if hz_v is not None and math.isfinite(float(hz_v)):
                    hz_vals.append(float(hz_v))

            for plbl, vs in pair_vals.items():
                st = compute_scalar_stats(vs)
                pairs_rows.append({
                    "condition": cname,
                    "label": f"{plbl} ({cname})" if len(clean_grouped) > 1 else plbl,
                    "value": round(st["mean"], 4),
                    "err": round(st["sem"], 4) if math.isfinite(st["sem"]) else 0.0,
                    "n_awakenings": st["n"],
                })
            for albl, vs in ap_vals.items():
                st = compute_scalar_stats(vs)
                ap_rows.append({
                    "condition": cname,
                    "label": f"{albl} ({cname})" if len(clean_grouped) > 1 else albl,
                    "value": round(st["mean"], 4),
                    "err": round(st["sem"], 4) if math.isfinite(st["sem"]) else 0.0,
                    "n_awakenings": st["n"],
                })
            st_hz = compute_scalar_stats(hz_vals)
            hz_rows.append({
                "Condition": cname,
                "N_Awakenings": st_hz["n"],
                "Hot_Zone_Mean": round(st_hz["mean"], 4) if st_hz["n"] else None,
                "Hot_Zone_SEM": _fin_round(st_hz["sem"], 4),
            })

        return sanitize_json_value({
            "status": "ok",
            "meta": meta_out,
            "band": band,
            "pair_items": pairs_rows,
            "ap_items": ap_rows,
            "hot_zone_rows": hz_rows,
            "table": {"columns": list(hz_rows[0].keys()) if hz_rows else [], "rows": hz_rows},
        })

    if mod == "rem":
        res = compute_group_biomarker(
            items,
            group_by=eff_group_by,
            stage_filter="all",
            exclude_flagged=False,
            error_bar="sem",
            biomarker=str(p.get("biomarker") or "rem_density_per_min"),
            within_subject=True,
        )
        # Build summary table across all REM metrics per condition
        rem_tbl = []
        for cname, c_items in grouped.items():
            d_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "rem_density_per_min")) is not None]
            m3_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "rem_3s_density_pct")) is not None]
            ph_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "phasic_rem_pct")) is not None]
            s_d = compute_scalar_stats(d_v)
            s_3 = compute_scalar_stats(m3_v)
            s_p = compute_scalar_stats(ph_v)
            rem_tbl.append({
                "Condition": cname,
                "N_Awakenings": s_d["n"],
                "REM_Density_Mean": round(s_d["mean"], 2) if s_d["n"] else None,
                "REM_Density_SEM": _fin_round(s_d["sem"], 2),
                "MiniEpoch_3s_Pct_Mean": round(s_3["mean"], 1) if s_3["n"] else None,
                "Phasic_REM_Pct_Mean": round(s_p["mean"], 1) if s_p["n"] else None,
            })
        res["meta"] = meta_out
        res["summary_table"] = {"columns": list(rem_tbl[0].keys()) if rem_tbl else [], "rows": rem_tbl}
        return res

    if mod == "micro":
        clean_grouped = filter_and_group_items(clean_items, group_by=eff_group_by, stage_filter="all", exclude_flagged=False)
        if not clean_grouped:
            return {"status": "empty", "message": "No clean awakenings for Spindles & SO averaging.", "meta": meta_out}
        res = compute_group_biomarker(
            clean_items,
            group_by=eff_group_by,
            stage_filter="all",
            exclude_flagged=False,
            error_bar="sem",
            biomarker=str(p.get("biomarker") or "spindle_density"),
            within_subject=True,
        )
        micro_tbl = []
        coupling_panels = []
        for cname, c_items in clean_grouped.items():
            sp_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "spindle_density")) is not None]
            so_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "so_density")) is not None]
            mv_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "so_spindle_mvl")) is not None]
            s_sp, s_so, s_mv = compute_scalar_stats(sp_v), compute_scalar_stats(so_v), compute_scalar_stats(mv_v)
            micro_tbl.append({
                "Condition": cname,
                "N_Awakenings": s_sp["n"],
                "Spindle_Density_Mean": round(s_sp["mean"], 2) if s_sp["n"] else None,
                "Spindle_Density_SEM": _fin_round(s_sp["sem"], 2),
                "SO_Density_Mean": round(s_so["mean"], 2) if s_so["n"] else None,
                "SO_Density_SEM": _fin_round(s_so["sem"], 2),
                "Coupling_MVL_Mean": round(s_mv["mean"], 3) if s_mv["n"] else None,
            })
            # Pool polar coupling histogram counts across awakenings in condition
            pooled_counts = None
            edges = None
            sin_sum, cos_sum, n_c_tot = 0.0, 0.0, 0
            for it in c_items:
                cp = (it.get("micro") or {}).get("coupling") or {}
                cp_sum = cp.get("summary") if isinstance(cp.get("summary"), dict) else cp
                cp_hist = cp.get("histogram") if isinstance(cp.get("histogram"), dict) else cp
                bc = cp_hist.get("bin_counts") or []
                be = cp_hist.get("bin_edges_deg") or []
                if bc:
                    arr_c = np.asarray(bc, dtype=np.float64)
                    pooled_counts = arr_c if pooled_counts is None else (pooled_counts + arr_c if pooled_counts.shape == arr_c.shape else pooled_counts)
                    if edges is None and be:
                        edges = be
                pref_v = cp_sum.get("preferred_phase_deg")
                mvl_v = cp_sum.get("mvl")
                w_raw = cp_sum.get("coupled_spindles") if cp_sum.get("coupled_spindles") is not None else cp_sum.get("n_coupled")
                w = float(w_raw) if w_raw is not None else 0.0
                if w > 0:
                    # Single coupled spindle contributes unit vector r_k = 1.0 (intra-recording MVL undefined)
                    r_k = 1.0 if int(round(w)) == 1 else (float(mvl_v) if mvl_v is not None else None)
                    if r_k is None or not math.isfinite(r_k):
                        continue
                    if pref_v is not None and math.isfinite(float(pref_v)):
                        rad = math.radians(float(pref_v))
                        # Pool circular phase preference weighted by coupled spindle count * MVL
                        cos_sum += w * r_k * math.cos(rad)
                        sin_sum += w * r_k * math.sin(rad)
                        n_c_tot += int(round(w))
                    elif abs(r_k) <= 1e-9:
                        # Exact antipodal cancellation has undefined phase yet still contributes N to denominator
                        n_c_tot += int(round(w))
            if pooled_counts is not None and np.sum(pooled_counts) > 0:
                r_pool = (math.hypot(cos_sum, sin_sum) / float(n_c_tot)) if n_c_tot > 0 else 0.0
                g_mvl = round(r_pool, 3) if n_c_tot >= 2 else None
                g_ray_p = _rayleigh_p_from_r(n_c_tot, r_pool) if n_c_tot >= 2 else None
                g_deg = round(math.degrees(math.atan2(sin_sum, cos_sum)), 1) if (n_c_tot > 0 and math.hypot(cos_sum, sin_sum) > 1e-12) else None
                coupling_panels.append({
                    "condition": cname,
                    "bin_counts": pooled_counts.tolist(),
                    "bin_edges_deg": edges or [],
                    "mvl": g_mvl,
                    "rayleigh_p": g_ray_p,
                    "preferred_phase_deg": g_deg,
                })
        res["meta"] = meta_out
        res["summary_table"] = {"columns": list(micro_tbl[0].keys()) if micro_tbl else [], "rows": micro_tbl}
        res["coupling_panels"] = coupling_panels
        return res

    if mod == "physiology":
        # Average HR, EMG RMS, and Breathing Rate time-courses across awakenings per condition
        dur = max([0.25] + [float(it.get("total_dur_min") or 0.0) for it in items])
        def _agg_phys_modality(mod_key: str, y_lbl: str) -> dict[str, Any]:
            ref_t = None
            best_p_span = (-1.0, -1)
            for it in items:
                md = (it.get("physiology") or {}).get(mod_key) or {}
                ts_p = md.get("times_min")
                if md.get("detected") and ts_p:
                    s_key = (float(ts_p[-1]) - float(ts_p[0]), len(ts_p))
                    if s_key > best_p_span:
                        best_p_span = s_key
                        ref_t = np.asarray(ts_p, dtype=np.float64)
            if ref_t is None:
                return {"detected": False, "series": [], "y_label": y_lbl}
            series_out = []
            for cname, c_items in grouped.items():
                def _ext_p(it: dict[str, Any]) -> np.ndarray | None:
                    md = (it.get("physiology") or {}).get(mod_key) or {}
                    xs = np.asarray(md.get("times_min") or [], dtype=np.float64)
                    ys_raw = md.get("values") or []
                    if not md.get("detected") or xs.size == 0 or len(ys_raw) != xs.size:
                        return None
                    ys = np.array([float(v) if v is not None else np.nan for v in ys_raw], dtype=np.float64)
                    return _align_1d_to_grid(xs, ys, ref_t)
                agg = aggregate_condition_arrays(c_items, _ext_p, error_bar="sem", within_subject=True)
                if agg is not None:
                    series_out.append({
                        "condition": cname,
                        "label": format_condition_legend(cname, 1, agg["n_awakenings"], within_subject=True),
                        "times_min": [round(float(x), 4) for x in ref_t],
                        "values": [round(float(v), 3) if math.isfinite(v) else None for v in agg["mean"]],
                        "err": [round(float(v), 3) if math.isfinite(v) else 0.0 for v in agg["err"]],
                    })
            return {"detected": bool(series_out), "series": series_out, "y_label": y_lbl, "err_label": "±SEM", "total_dur_min": dur}

        phys_tbl = []
        for cname, c_items in grouped.items():
            hr_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "heart_rate_bpm")) is not None]
            rm_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "hrv_rmssd_ms")) is not None]
            at_v = [v for it in c_items if (v := _extract_biomarker_scalar(it, "rem_atonia_index")) is not None]
            sh, sr, sa = compute_scalar_stats(hr_v), compute_scalar_stats(rm_v), compute_scalar_stats(at_v)
            phys_tbl.append({
                "Condition": cname,
                "N_Awakenings": max(sh["n"], sr["n"], sa["n"]),
                "HR_BPM_Mean": round(sh["mean"], 1) if sh["n"] else None,
                "HR_BPM_SEM": _fin_round(sh["sem"], 1),
                "HRV_RMSSD_Mean": round(sr["mean"], 1) if sr["n"] else None,
                "REM_Atonia_Mean": round(sa["mean"], 3) if sa["n"] else None,
            })
        return sanitize_json_value({
            "status": "ok",
            "meta": meta_out,
            "total_dur_min": dur,
            "ecg": _agg_phys_modality("ecg", "Heart Rate (BPM)"),
            "emg": _agg_phys_modality("emg", "Chin EMG RMS (µV)"),
            "resp": _agg_phys_modality("resp", "Breathing Rate (breaths/min)"),
            "table": {"columns": list(phys_tbl[0].keys()) if phys_tbl else [], "rows": phys_tbl},
        })

    raise ValueError(f"Unsupported within-subject module: {module}")


def build_awakening_group_entry(
    *,
    participant: str,
    night: str,
    recording_key: str,
    label: str,
    awakening_idx: int,
    n_clean: int,
    flagged: bool,
    dominant_stage: str,
    last_stage: str,
    primary_event: str,
    total_dur_min: float,
    selected_bands: list[tuple[float, float, str]],
    power_norm: str,
    is_relative: bool,
    psd_freqs: np.ndarray | None = None,
    psd_ch_names: list[str] | None = None,
    psd_agg_uv: np.ndarray | None = None,
    bp_df: pd.DataFrame | None = None,
    ap_df: pd.DataFrame | None = None,
    ap_payload: dict[str, Any] | None = None,
    traj_payload: dict[str, Any] | None = None,
    comp_payload: dict[str, Any] | None = None,
    micro_payload: dict[str, Any] | None = None,
    rem_payload: dict[str, Any] | None = None,
    asym_payload: dict[str, Any] | None = None,
    hz_payload: dict[str, Any] | None = None,
    wpli_payload: dict[str, Any] | None = None,
    phys_payload: dict[str, Any] | None = None,
    stft_compact: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Assemble a compact per-awakening cache dict for Group Figures & Within-Subject averaging.

    Stores float32 ``psd_agg_uv`` and compact ``stft`` arrays, excludes ``Region:*`` and
    ``Global_Mean_PSD`` summary rows from per-channel maps, and retains ``frontal_alpha_asym``.
    """
    bandpower_ch: dict[str, dict[str, float]] = {}
    if bp_df is not None and not bp_df.empty and "Channel" in bp_df.columns:
        b_cols = [b[2] for b in selected_bands if b[2] in bp_df.columns]
        for _, row in bp_df.iterrows():
            ch = str(row["Channel"])
            if ch.startswith("Region:"):
                continue
            bandpower_ch[ch] = {
                bn: float(row[bn])
                for bn in b_cols
                if pd.notna(row[bn]) and math.isfinite(float(row[bn]))
            }

    aperiodic_ch: dict[str, dict[str, float]] = {}
    if ap_df is not None and not ap_df.empty and "Channel" in ap_df.columns:
        for _, row in ap_df.iterrows():
            ch = str(row["Channel"])
            if ch == "Global_Mean_PSD":
                continue
            exp_v = row.get("Exponent")
            off_v = row.get("Offset")
            if pd.notna(exp_v) and pd.notna(off_v):
                aperiodic_ch[ch] = {
                    "exponent": float(exp_v),
                    "offset": float(off_v),
                    "r2": float(row["R2"]) if pd.notna(row.get("R2")) else None,
                }

    ap_summary = (ap_payload or {}).get("summary") or {}
    aperiodic_mean = {
        "exponent": ap_summary.get("mean_exponent"),
        "offset": ap_summary.get("mean_offset"),
        "r2": ap_summary.get("mean_r2"),
    }

    frontal_alpha_asym = None
    asym_pairs = (asym_payload or {}).get("pairs") or []
    if asym_pairs:
        f_vals = [
            float((p.get("values") or {}).get("Alpha"))
            for p in asym_pairs
            if (p.get("values") or {}).get("Alpha") is not None
            and classify_eeg_region(str(p.get("right_ch") or "")) == "Frontal"
            and classify_eeg_region(str(p.get("left_ch") or "")) == "Frontal"
        ]
        if f_vals:
            frontal_alpha_asym = round(float(np.mean(f_vals)), 4)

    asym_clean = None
    if asym_payload and asym_payload.get("status") == "ok":
        asym_clean = {
            "pairs": asym_payload.get("pairs") or [],
            "ap_gradients": asym_payload.get("ap_gradients") or [],
            "hot_zone": hz_payload if (hz_payload and hz_payload.get("status") == "ok") else asym_payload.get("hot_zone"),
            "frontal_alpha_asym": frontal_alpha_asym,
        }
    elif hz_payload and hz_payload.get("status") == "ok":
        asym_clean = {
            "pairs": [],
            "ap_gradients": [],
            "hot_zone": hz_payload,
            "frontal_alpha_asym": frontal_alpha_asym,
        }

    wpli_clean = None
    if wpli_payload and wpli_payload.get("status") == "ok":
        wpli_clean = {
            "channels": wpli_payload.get("channels") or [],
            "bands": wpli_payload.get("bands") or [],
            "matrices": wpli_payload.get("matrices") or {},
        }

    phys_clean = None
    if phys_payload and phys_payload.get("status") == "ok":
        phys_clean = {
            "ecg": phys_payload.get("ecg") or {},
            "emg": phys_payload.get("emg") or {},
            "resp": phys_payload.get("resp") or {},
        }

    return {
        "participant": participant,
        "night": night,
        "recording_key": recording_key,
        "label": label,
        "awakening_idx": int(awakening_idx),
        "awakening_num": int(awakening_idx) + 1,
        "n_clean": int(n_clean),
        "flagged": bool(flagged),
        "dominant_stage": normalize_stage(dominant_stage),
        "last_stage": normalize_stage(last_stage),
        "primary_event": primary_event or "No Event",
        "total_dur_min": float(total_dur_min),
        "selected_bands": list(selected_bands),
        "power_norm": power_norm,
        "is_relative": bool(is_relative),
        "psd_freqs": np.asarray(psd_freqs, dtype=np.float32) if psd_freqs is not None else None,
        "psd_ch_names": list(psd_ch_names or []),
        "psd_agg_uv": np.asarray(psd_agg_uv, dtype=np.float32) if psd_agg_uv is not None else None,
        "bandpower_ch": bandpower_ch,
        "aperiodic_ch": aperiodic_ch,
        "aperiodic_mean": aperiodic_mean,
        "trajectory": {
            "bin_centers_min": (traj_payload or {}).get("bin_centers_min") or [],
            "band_names": (traj_payload or {}).get("band_names") or [],
            "band_series": (traj_payload or {}).get("band_series") or {},
            "ratio_series": (traj_payload or {}).get("ratio_series") or {},
            "bin_sec": (traj_payload or {}).get("bin_sec") or 60,
            "unit": (traj_payload or {}).get("unit") or "µV²",
            "total_dur_min": (traj_payload or {}).get("total_dur_min") or float(total_dur_min),
        } if (traj_payload and traj_payload.get("status") == "ok") else None,
        "complexity": {
            "summary": (comp_payload or {}).get("summary") or {},
            "per_channel": (comp_payload or {}).get("per_channel") or [],
            "time_course": (comp_payload or {}).get("time_course") or {},
        } if (comp_payload and comp_payload.get("status") == "ok") else None,
        "micro": {
            "summary": (micro_payload or {}).get("summary") or {},
            "coupling": (micro_payload or {}).get("coupling") or {},
        } if (micro_payload and micro_payload.get("status") == "ok") else None,
        "rem": {
            "summary": (rem_payload or {}).get("summary") or {},
        } if (rem_payload and rem_payload.get("status") == "ok") else None,
        "asymmetry": asym_clean,
        "wpli": wpli_clean,
        "physiology": phys_clean,
        "stft": stft_compact,
    }
