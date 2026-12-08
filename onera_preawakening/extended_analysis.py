"""Extended pre-awakening DSP engines: REM Density, SO–Spindle PAC, Complexity, Hot Zone, dwPLI², and Physiology.

Conventions & units:
- MNE ``Raw.get_data()`` is in Volts; EEG/EOG/ECG/EMG pipelines scale by ``1e6`` to uV
  (power in ``uV**2`` / ``uV**2/Hz``, slopes in ``uV/s``), while respiration uses native
  scale-invariant units. Note :func:`compute_so_spindle_coupling` takes ``data_uv`` in
  **uV**, whereas :func:`compute_complexity_analysis` and :func:`compute_wpli_connectivity`
  accept optional pre-epoched ``eeg_ep`` in **Volts**.
- Pre-awakening timeline windows span negative relative minutes ``[-total_dur_min, 0.0]``
  (``0.0`` = awakening); internal event timestamps are seconds from segment start.
- Implements Vinck et al. (2011) Eq. 32 ``dwPLI²``, Ferri et al. (2010) REM Atonia
  Index, and Zar (1999) / Berens (2009) Rayleigh p-values (no FDR corrections).
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
import logging
import math
import re
from pathlib import Path
from typing import Any

import antropy
import mne
import numpy as np
import pandas as pd
from scipy import fft as scipy_fft
from scipy import signal as scipy_signal
import yasa

from onera_common.eeg_shared import read_raw_eeg, safe_get_raw_data

from .core import (
    CLINICAL_BANDS,
    _detect_lr_pairs,
    classify_eeg_region,
    df_to_records,
    filter_valid_bands,
    get_worker_count,
    sanitize_json_value,
)
from .dsp_core import aggregate_psd_uv
from .io_markers import get_raw_marker_offset_sec

_EOG_VERT_RE = re.compile(r"(?:^|[\s_-])(?:VEOG|EOG[_-]?V|V[_-]?EOG|EOG[_-]?VER)(?:$|[\s_-])", re.IGNORECASE)
_EOG_HORZ_RE = re.compile(r"(?:^|[\s_-])(?:HEOG|EOG[_-]?H|H[_-]?EOG|EOG[_-]?HOR)(?:$|[\s_-])", re.IGNORECASE)
_EOG_STRIP_RE = re.compile(r"(?:^(?:EOG|EEG)\s+|[-_](?:M1|M2|A1|A2|REF|AVG)$)", re.IGNORECASE)
_POSTERIOR_HZ_RE = re.compile(r"^(?:P|PO|O)\d*z?$", re.IGNORECASE)
_FRONTAL_HZ_RE = re.compile(r"^(?:FP|AF|F)\d*z?$", re.IGNORECASE)
_MA_MARKER_RE = re.compile(r"^(?:\+?\s*MA|MICRO[\s_-]?AROUSAL|AROUSAL)$", re.IGNORECASE)


def _clean_eog_token(ch_name: str) -> str:
    """Upper-case ``ch_name`` after stripping leading ``EOG``/``EEG`` and trailing reference suffixes."""
    s = str(ch_name or "").strip()
    s = _EOG_STRIP_RE.sub("", s).strip().upper()
    return s


def _is_vertical_eog(ch_name: str) -> bool:
    """Return True if ``ch_name`` matches vertical EOG naming conventions."""
    u = str(ch_name or "").upper()
    return bool(_EOG_VERT_RE.search(u) or "VEOG" in u or "EOG_V" in u or "EOG-V" in u)


def auto_detect_eog_channels(ch_names: list[str]) -> dict[str, Any]:
    """Auto-detect EOG montage (L/R pairs -> HEOG+VEOG -> generic -> VEOG-only).

    Returns ``{"eog_ch1": str, "eog_ch2": str, "montage": "binocular"|"bipolar_hv"|"single"|"none"}``.
    """
    if not ch_names:
        return {"eog_ch1": "", "eog_ch2": "", "montage": "none"}

    tok_map: dict[str, str] = {}
    for ch in ch_names:
        tok = _clean_eog_token(ch)
        if tok and tok not in tok_map:
            tok_map[tok] = ch

    def _find_by_tokens(cands: tuple[str, ...]) -> str | None:
        for c in cands:
            if c in tok_map:
                return tok_map[c]
        for ch in ch_names:
            u = _clean_eog_token(ch)
            for c in cands:
                if u == c or u.startswith(c + "-") or u.startswith(c + "_"):
                    return ch
        return None

    lr_pairs = [
        (("LOC", "EOG_LOC", "EOGLOC"), ("ROC", "EOG_ROC", "EOGROC")),
        (("EOG_L", "EOGL", "EOG-L", "LEOG", "EOG_LEFT", "EOGLEFT"), ("EOG_R", "EOGR", "EOG-R", "REOG", "EOG_RIGHT", "EOGRIGHT")),
        (("E1",), ("E2",)),
        (("EOG1", "EOG_1"), ("EOG2", "EOG_2")),
    ]
    for left_cands, right_cands in lr_pairs:
        l_ch = _find_by_tokens(left_cands)
        r_ch = _find_by_tokens(right_cands)
        if l_ch and r_ch and l_ch != r_ch:
            return {"eog_ch1": l_ch, "eog_ch2": r_ch, "montage": "binocular"}

    horiz_ch: str | None = None
    vert_ch: str | None = None
    generic_eog: list[str] = []
    for ch in ch_names:
        u = ch.upper()
        if _EOG_HORZ_RE.search(u) or "HEOG" in u or "EOG_H" in u or "EOG-H" in u or "EOGH" in _clean_eog_token(ch):
            if horiz_ch is None:
                horiz_ch = ch
        elif _is_vertical_eog(ch):
            if vert_ch is None:
                vert_ch = ch
        elif any(k in u for k in ("EOG", "LOC", "ROC")) or re.match(r"^E[12](?:$|[-_\s])", u):
            generic_eog.append(ch)

    if horiz_ch:
        return {
            "eog_ch1": horiz_ch,
            "eog_ch2": vert_ch or "",
            "montage": "bipolar_hv" if vert_ch else "single",
        }
    if generic_eog:
        if len(generic_eog) >= 2:
            return {"eog_ch1": generic_eog[0], "eog_ch2": generic_eog[1], "montage": "binocular"}
        return {"eog_ch1": generic_eog[0], "eog_ch2": vert_ch or "", "montage": "bipolar_hv" if vert_ch else "single"}
    if vert_ch:
        return {"eog_ch1": vert_ch, "eog_ch2": "", "montage": "single"}
    return {"eog_ch1": "", "eog_ch2": "", "montage": "none"}


def resolve_eog_channels(
    ch_names: list[str],
    eog_ch1: str = "AUTO",
    eog_ch2: str = "AUTO",
) -> tuple[str, str, dict[str, Any]]:
    """Resolve primary/secondary EOG leads from explicit selections or AUTO detection.

    When ``eog_ch1`` is explicit and ``eog_ch2 == "AUTO"``, forces ``ch2=""`` to avoid
    silently pairing a manual lead with an unrelated auto-detected channel.
    Returns ``(ch1, ch2, auto_detect_dict)``.
    """
    auto_det = auto_detect_eog_channels(ch_names)
    ch_set = set(ch_names)
    ch1 = auto_det["eog_ch1"] if eog_ch1 == "AUTO" else (eog_ch1 if eog_ch1 in ch_set else "")
    if eog_ch2 == "AUTO":
        # Avoid pairing a user-chosen single channel with an unrelated auto-detected ch2.
        ch2 = auto_det["eog_ch2"] if eog_ch1 == "AUTO" else ""
    else:
        ch2 = eog_ch2 if (eog_ch2 and eog_ch2 in ch_set and eog_ch2 != ch1) else ""
    return ch1, ch2, auto_det


def _bandpass_eog_uv(sig_uv: np.ndarray, sf: float) -> np.ndarray:
    """Zero-phase 4th-order Butterworth bandpass ``[0.5, min(5.0, nyq - 0.5)]`` Hz on ``sig_uv`` (uV; ``sf`` Hz), median-centering if ``< 30`` samples."""
    arr = np.asarray(sig_uv, dtype=np.float64)
    nyq = 0.5 * float(sf)
    hi = min(5.0, nyq - 0.5)
    if arr.size < 30 or hi <= 0.6:
        return arr - np.median(arr) if arr.size else arr
    sos = scipy_signal.butter(4, [0.5, hi], btype="bandpass", fs=float(sf), output="sos")
    try:
        return scipy_signal.sosfiltfilt(sos, arr)
    except ValueError:
        return arr - np.median(arr)


def _detect_rems_single_channel(
    sig_uv: np.ndarray,
    sf: float,
    analysis_mask: np.ndarray,
    min_amp_uv: float,
    dur_min: float,
    dur_max: float,
) -> tuple[list[dict[str, float]], np.ndarray]:
    """Detect rapid eye movements on one EOG channel (uV, Hz, ``dur_min``/``max`` in s).

    Enforces artifact cap ``max(325, 4 * min_amp_uv)`` uV, ``0.25 s`` refractory distance,
    and minimum rise slope; returns ``(events, filtered_uv)`` with ``start_s``, ``peak_s``,
    ``end_s``, ``dur_s``, ``amp_uv``, and ``slope_uv_s``.
    """
    filt = _bandpass_eog_uv(sig_uv, sf)
    if filt.size < 16 or not np.any(analysis_mask):
        return [], filt

    work = np.where(analysis_mask, filt, 0.0)
    max_amp = max(325.0, float(min_amp_uv) * 4.0)
    min_dist = max(1, int(round(0.25 * sf)))
    peaks, _ = scipy_signal.find_peaks(
        np.abs(work),
        height=(float(min_amp_uv), max_amp),
        prominence=float(min_amp_uv) * 0.55,
        distance=min_dist,
    )

    max_half_samps = max(2, int(round(float(dur_max) * sf)))
    min_slope = float(min_amp_uv) / max(0.6, float(dur_max))
    events: list[dict[str, float]] = []

    for pk in peaks:
        if not analysis_mask[pk]:
            continue
        sgn = 1.0 if filt[pk] >= 0 else -1.0
        s0 = pk
        lim_l = max(0, pk - max_half_samps)
        while s0 > lim_l and (sgn * filt[s0 - 1]) > 0:
            # Stop expansion at an inflection valley after 0.12 s so adjacent eye movements do not merge.
            if abs(filt[s0 - 1]) > abs(filt[s0]) * 1.15 and (pk - s0) >= int(0.12 * sf):
                break
            s0 -= 1
        s1 = pk
        lim_r = min(len(filt) - 1, pk + max_half_samps)
        while s1 < lim_r and (sgn * filt[s1 + 1]) > 0:
            if abs(filt[s1 + 1]) > abs(filt[s1]) * 1.15 and (s1 - pk) >= int(0.12 * sf):
                break
            s1 += 1

        dur_s = (s1 - s0) / sf
        if not (float(dur_min) <= dur_s <= float(dur_max)):
            continue
        amp_uv = abs(float(filt[pk]))
        rise_dt = max(1.0 / sf, (pk - s0) / sf)
        fall_dt = max(1.0 / sf, (s1 - pk) / sf)
        rise_slope = amp_uv / rise_dt
        fall_slope = amp_uv / fall_dt
        if rise_slope < min_slope:
            continue

        events.append({
            "start_s": float(s0 / sf),
            "peak_s": float(pk / sf),
            "end_s": float(s1 / sf),
            "dur_s": float(dur_s),
            "amp_uv": float(amp_uv),
            "slope_uv_s": float(0.5 * (rise_slope + fall_slope)),
        })
    return events, filt


def _detect_rems_from_arrays(
    arr1_uv: np.ndarray,
    arr2_uv: np.ndarray | None,
    ch1_name: str,
    ch2_name: str,
    sf: float,
    analysis_mask: np.ndarray,
    min_amp_uv: float,
    dur_min: float,
    dur_max: float,
) -> tuple[list[dict[str, float]], np.ndarray, str]:
    """Dispatch REM detection across Single-Channel, Bipolar H+V (``< 0.25 s`` dedup keeping larger amplitude), or Binocular (YASA).

    Returns ``(events, display_trace_uv, montage_label)``.
    """
    if arr2_uv is None or not ch2_name or ch2_name == ch1_name:
        events, filt = _detect_rems_single_channel(arr1_uv, sf, analysis_mask, min_amp_uv, dur_min, dur_max)
        return events, filt, "Single-Channel"

    if _is_vertical_eog(ch2_name) or _is_vertical_eog(ch1_name):
        ev1, filt1 = _detect_rems_single_channel(arr1_uv, sf, analysis_mask, min_amp_uv, dur_min, dur_max)
        ev2, filt2 = _detect_rems_single_channel(arr2_uv, sf, analysis_mask, min_amp_uv, dur_min, dur_max)
        merged: list[dict[str, float]] = []
        for cand in sorted(ev1 + ev2, key=lambda d: d["peak_s"]):
            if merged and abs(cand["peak_s"] - merged[-1]["peak_s"]) < 0.25:
                if cand["amp_uv"] > merged[-1]["amp_uv"]:
                    merged[-1] = cand
            else:
                merged.append(cand)
        disp = filt2 if _is_vertical_eog(ch1_name) and not _is_vertical_eog(ch2_name) else filt1
        return merged, disp, "Bipolar H+V"

    # Binocular anti-correlated detection via yasa.rem_detect()
    filt1 = _bandpass_eog_uv(arr1_uv, sf)
    filt2 = _bandpass_eog_uv(arr2_uv, sf)
    disp = 0.5 * (filt1 - filt2)
    if not np.any(analysis_mask):
        return [], disp, "Binocular (YASA)"

    # YASA rem_detect filters for stage code 4 (REM); silence transient warnings on quiet windows.
    mask_hypno = np.where(analysis_mask, 4, 0).astype(np.int32)
    max_amp = max(325.0, float(min_amp_uv) * 4.0)
    yasa_logger = logging.getLogger("yasa")
    prev_lvl = yasa_logger.level
    rem_df = pd.DataFrame()
    try:
        yasa_logger.setLevel(logging.ERROR)
        res = yasa.rem_detect(
            arr1_uv,
            arr2_uv,
            sf=float(sf),
            hypno=mask_hypno,
            include=4,
            amplitude=(float(min_amp_uv), max_amp),
            duration=(float(dur_min), float(dur_max)),
            freq_rem=(0.5, min(5.0, 0.5 * float(sf) - 0.5)),
            verbose=False,
        )
        if res is not None:
            rem_df = res.summary()
    except Exception:
        rem_df = pd.DataFrame()
    finally:
        yasa_logger.setLevel(prev_lvl)

    events: list[dict[str, float]] = []
    if not rem_df.empty:
        for _, r in rem_df.iterrows():
            pk_s = float(r.get("Peak", 0.0))
            pk_idx = max(0, min(len(analysis_mask) - 1, int(round(pk_s * sf))))
            if not analysis_mask[pk_idx]:
                continue
            amp1 = float(r.get("LOCAbsValPeak", 0.0))
            amp2 = float(r.get("ROCAbsValPeak", 0.0))
            slopes = [
                float(r[c])
                for c in ("LOCAbsRiseSlope", "ROCAbsRiseSlope", "LOCAbsFallSlope", "ROCAbsFallSlope")
                if c in rem_df.columns and pd.notna(r[c])
            ]
            events.append({
                "start_s": float(r.get("Start", pk_s)),
                "peak_s": pk_s,
                "end_s": float(r.get("End", pk_s)),
                "dur_s": float(r.get("Duration", 0.0)),
                "amp_uv": 0.5 * (amp1 + amp2) if (amp1 > 0 and amp2 > 0) else max(amp1, amp2),
                "slope_uv_s": float(np.mean(slopes)) if slopes else 0.0,
            })
    return events, disp, "Binocular (YASA)"


def compute_whole_night_rem_density(
    raw_path: Path | None,
    df_stages: pd.DataFrame,
    df_markers: pd.DataFrame,
    raw_vmrk_path: Path | None,
    marker_path: Path | None,
    marker_fs: float,
    eog_ch1: str,
    eog_ch2: str = "",
    min_amp_uv: float = 50.0,
    dur_min: float = 0.3,
    dur_max: float = 1.2,
) -> float | None:
    """Compute whole-night REM density (REMs/min) across scored REM bouts loading only EOG channels.

    Merges REM epochs within ``<= 5 s`` (with +/-5 s IIR padding), decimates when
    ``raw_sf > 180 Hz``, requires ``> 0.05 min`` clean REM duration, and returns ``float | None``.
    """
    if raw_path is None or not Path(raw_path).is_file() or df_stages.empty or not eog_ch1:
        return None
    rem_rows = df_stages[df_stages["Stage_YASA"] == "REM"].sort_values("Position")
    if rem_rows.empty:
        return None

    try:
        raw = read_raw_eeg(Path(raw_path), preload=False)
    except Exception:
        return None
    if eog_ch1 not in raw.ch_names:
        return None
    ch2_eff = eog_ch2 if (eog_ch2 and eog_ch2 in raw.ch_names and eog_ch2 != eog_ch1) else ""

    raw_sf = float(raw.info["sfreq"])
    raw_max_time = float(raw.times[-1])
    eff_m_fs = max(1.0, float(marker_fs))
    raw_offset_sec = get_raw_marker_offset_sec(
        df_markers, raw_vmrk_path, eff_m_fs, raw_fs=raw_sf, marker_path=marker_path
    )
    last_rem_sec = ((float(rem_rows["Position"].max()) - 1.0) / eff_m_fs) + raw_offset_sec
    # Reset offset when markers are already referenced to a trimmed raw recording.
    if last_rem_sec > raw_max_time + 1.0:
        raw_offset_sec = 0.0

    bouts: list[tuple[float, float]] = []
    for _, row in rem_rows.iterrows():
        t0 = max(0.0, ((float(row["Position"]) - 1.0) / eff_m_fs) + raw_offset_sec)
        t1 = min(raw_max_time, t0 + 30.0)
        if t1 - t0 < 2.0:
            continue
        if bouts and t0 - bouts[-1][1] <= 5.0:
            bouts[-1] = (bouts[-1][0], max(bouts[-1][1], t1))
        else:
            bouts.append((t0, t1))

    if not bouts:
        return None

    picks = [raw.ch_names.index(eog_ch1)]
    if ch2_eff:
        picks.append(raw.ch_names.index(ch2_eff))

    decim = max(1, int(raw_sf // 100)) if raw_sf > 180.0 else 1
    eff_sf = raw_sf / decim
    pad_sec = 5.0
    total_rems = 0
    total_rem_min = 0.0

    for t0, t1 in bouts:
        t0_pad = max(0.0, t0 - pad_sec)
        t1_pad = min(raw_max_time, t1 + pad_sec)
        idx_t = raw.time_as_index([t0_pad, t1_pad, t0, t1])
        s0_pad = max(0, int(idx_t[0]))
        s1_pad = min(int(raw.n_times), int(idx_t[1]) + 1)
        rel_s0 = max(0, int(idx_t[2]) - s0_pad)
        rel_s1 = min(s1_pad - s0_pad, max(rel_s0 + 1, int(idx_t[3]) - s0_pad))
        if rel_s1 - rel_s0 < int(2.0 * raw_sf):
            continue

        arr_uv = safe_get_raw_data(raw, picks=picks, start=s0_pad, stop=s1_pad) * 1e6
        # Replace non-finite samples with channel median before IIR filtering and track valid sample mask
        ch_meds = [
            float(np.nanmedian(arr_uv[ri])) if np.any(np.isfinite(arr_uv[ri])) else 0.0
            for ri in range(arr_uv.shape[0])
        ]
        arr_fin = np.isfinite(arr_uv)
        if not np.all(arr_fin):
            for ri in range(arr_uv.shape[0]):
                arr_uv[ri] = np.where(arr_fin[ri], arr_uv[ri], ch_meds[ri])

        if decim > 1:
            arr_uv = scipy_signal.resample_poly(arr_uv, 1, decim, axis=-1)
            c0 = max(0, int(round(rel_s0 / decim)))
            c1 = min(arr_uv.shape[1], max(c0 + 1, int(round(rel_s1 / decim))))
            arr_uv = arr_uv[:, c0:c1]
            if np.all(arr_fin[:, rel_s0:rel_s1]):
                mask_all = np.ones(arr_uv.shape[1], dtype=bool)
            else:
                src_fin = np.all(arr_fin[:, rel_s0:rel_s1], axis=0)
                idx_map = np.clip(np.round(np.arange(arr_uv.shape[1]) * decim).astype(int), 0, max(0, src_fin.size - 1))
                mask_all = src_fin[idx_map] if src_fin.size else np.zeros(arr_uv.shape[1], dtype=bool)
        else:
            arr_uv = arr_uv[:, rel_s0:rel_s1]
            mask_all = np.all(arr_fin[:, rel_s0:rel_s1], axis=0)

        n_s = arr_uv.shape[1]
        clean_s = int(np.sum(mask_all))
        if n_s < int(2.0 * eff_sf) or clean_s < int(2.0 * eff_sf):
            continue
        evs, _, _ = _detect_rems_from_arrays(
            arr_uv[0],
            arr_uv[1] if ch2_eff else None,
            eog_ch1,
            ch2_eff,
            eff_sf,
            mask_all,
            min_amp_uv,
            dur_min,
            dur_max,
        )
        total_rems += len(evs)
        total_rem_min += clean_s / eff_sf / 60.0

    if total_rem_min <= 0.05:
        return None
    return round(total_rems / total_rem_min, 2)


def _downsample_minmax_trace(values: np.ndarray, total_dur_min: float, max_bins: int = 700) -> tuple[list[float], list[float]]:
    """Compress waveform ``values`` (uV) onto ``<= 2 * max_bins`` min/max envelope points in relative minutes ``[-total_dur_min, 0.0]``."""
    n = int(values.size)
    if n == 0:
        return [], []
    if n <= max_bins * 2:
        ts = np.linspace(-total_dur_min, 0.0, n)
        return np.round(ts, 5).tolist(), np.round(values, 2).tolist()
    edges = np.linspace(0, n, max_bins + 1, dtype=int)
    starts = edges[:-1]
    mins = np.minimum.reduceat(values, starts)
    maxs = np.maximum.reduceat(values, starts)
    mids = 0.5 * (edges[:-1] + edges[1:]) / max(1, n - 1)
    t_mids = -total_dur_min + mids * total_dur_min
    out_t = np.empty(max_bins * 2, dtype=np.float64)
    out_v = np.empty(max_bins * 2, dtype=np.float64)
    dt = (total_dur_min / max_bins) * 0.25
    out_t[0::2] = t_mids - dt
    out_t[1::2] = t_mids + dt
    out_v[0::2] = mins
    out_v[1::2] = maxs
    return np.round(out_t, 5).tolist(), np.round(out_v, 2).tolist()


def _format_hms(sec: float) -> str:
    """Format non-negative seconds as ``HH:MM:SS``."""
    s = max(0, int(round(sec)))
    return f"{s // 3600:02d}:{(s % 3600) // 60:02d}:{s % 60:02d}"


def _stage_at_rel_min(win_stages: list[dict[str, Any]], rel_min: float) -> str:
    """Return canonical sleep stage containing ``rel_min <= 0`` (unclipped ``st_t0``/``st_t1``), else ``"UNS"``."""
    for st in win_stages:
        if float(st.get("st_t0", 0.0)) <= rel_min <= float(st.get("st_t1", 0.0)):
            return str(st.get("stage", "UNS"))
    return "UNS"


def compute_rem_density(
    selected_segment: mne.io.BaseRaw | None,
    clean_ep_mask: np.ndarray | None,
    ep_dur: float,
    win_stages: list[dict[str, Any]],
    win_markers: list[dict[str, Any]],
    rejected_intervals: list[tuple[float, float]],
    eog_ch1: str = "AUTO",
    eog_ch2: str = "AUTO",
    min_amp_uv: float = 50.0,
    dur_min: float = 0.3,
    dur_max: float = 1.2,
    rem_only: bool = True,
    whole_night_density: float | None = None,
    awake_start_sec: float | None = None,
    rec_label: str = "",
    segment_idx: int | None = None,
) -> tuple[dict[str, Any], pd.DataFrame, pd.DataFrame]:
    """Detect rapid eye movements, phasic/tonic REM %, 3 s mini-epoch density, and stimulus contrast.

    Gates on ``>= 29.95 s`` REM when ``rem_only=True`` and ``>= 0.02 min`` analyzed duration
    (returning ``status`` ``"ok"|"empty"|"no_eog"|"no_rem"``; note short clean rejection
    emits ``montage="None"``). Computes pre/post contrast around the last interior
    experimental marker when both sides have ``>= 0.1 min`` clean data. Returns
    ``(json_payload, events_df, summary_df)``.
    """
    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    if selected_segment is None or selected_segment.n_times < 30:
        return {
            "status": "empty",
            "message": "No preprocessed signal available for REM density.",
        }, pd.DataFrame(), pd.DataFrame()

    all_chs = list(selected_segment.ch_names)
    ch1, ch2, auto_det = resolve_eog_channels(all_chs, eog_ch1=eog_ch1, eog_ch2=eog_ch2)

    if not ch1:
        return sanitize_json_value({
            "status": "no_eog",
            "message": "No EOG channel detected in this recording. Select an EOG Channel above if available.",
            "awakening_num": awake_num,
            "recording_label": rec_label or "",
            "available_channels": all_chs,
            "eog_ch1": "",
            "eog_ch2": "",
            "montage": "None",
            "whole_night_rem_density": whole_night_density,
        }), pd.DataFrame(), pd.DataFrame()

    sf = float(selected_segment.info["sfreq"])
    n_times = int(selected_segment.n_times)
    total_dur_sec = n_times / sf
    total_dur_min = total_dur_sec / 60.0

    # Sample-level clean mask (leave unscreened partial-epoch tail excluded, matching spectral_features)
    if clean_ep_mask is not None and len(clean_ep_mask) > 0:
        clean_mask = np.zeros(n_times, dtype=bool)
        ep_samps = max(1, int(round(float(ep_dur) * sf)))
        for ei, is_c in enumerate(clean_ep_mask):
            if is_c:
                s0 = ei * ep_samps
                s1 = min(n_times, (ei + 1) * ep_samps)
                if s1 > s0:
                    clean_mask[s0:s1] = True
    else:
        clean_mask = np.ones(n_times, dtype=bool)

    # Sample-level REM stage mask
    rem_mask = np.zeros(n_times, dtype=bool)
    for st in win_stages:
        if str(st.get("stage", "")) == "REM":
            t0_s = max(0.0, (float(st["c_t0"]) + total_dur_min) * 60.0)
            t1_s = min(total_dur_sec, (float(st["c_t1"]) + total_dur_min) * 60.0)
            i0 = max(0, int(round(t0_s * sf)))
            i1 = min(n_times, int(round(t1_s * sf)))
            if i1 > i0:
                rem_mask[i0:i1] = True

    is_bipolar_hv = bool(ch2) and (_is_vertical_eog(ch1) or _is_vertical_eog(ch2))
    montage_init = "Bipolar H+V" if is_bipolar_hv else ("Binocular (YASA)" if ch2 else "Single-Channel")
    rem_dur_sec = float(np.sum(rem_mask)) / sf
    # 29.95 s tolerates slight rounding jitter on a nominal 30 s REM epoch.
    if rem_only and rem_dur_sec < 29.95:
        summary_df = pd.DataFrame([{
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "EOG_Montage": f"{ch1}" + (f" / {ch2}" if ch2 else ""),
            "Scope": "REM Epochs Only",
            "Analyzed_Dur_min": 0.0,
            "REMs_Count": 0,
            "REM_Density_per_min": None,
            "MiniEpoch_3s_Density_Pct": None,
            "Phasic_REM_Pct": None,
            "Tonic_REM_Pct": None,
            "Mean_Amp_uV": None,
            "Mean_Dur_s": None,
            "Mean_Slope_uV_s": None,
            "Whole_Night_REM_Density_per_min": whole_night_density,
        }])
        return sanitize_json_value({
            "status": "no_rem",
            "message": f"No full REM epoch (>= 30 s) in Awakening #{awake_num} (switch to a REM awakening or toggle Full Window)",
            "awakening_num": awake_num,
            "recording_label": rec_label or "",
            "available_channels": all_chs,
            "eog_ch1": ch1,
            "eog_ch2": ch2,
            "montage": montage_init,
            "rem_only": True,
            "whole_night_rem_density": whole_night_density,
        }), pd.DataFrame(), summary_df

    analysis_mask = (rem_mask & clean_mask) if rem_only else clean_mask
    analyzed_samps = int(np.sum(analysis_mask))
    analyzed_dur_min = analyzed_samps / sf / 60.0

    picks = [all_chs.index(ch1)]
    if ch2:
        picks.append(all_chs.index(ch2))
    raw_eog_uv = selected_segment.get_data(picks=picks) * 1e6

    if analyzed_dur_min < 0.02:
        summary_df = pd.DataFrame([{
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "EOG_Montage": f"{ch1}" + (f" / {ch2}" if ch2 else ""),
            "Scope": "REM Epochs Only" if rem_only else "Full Window",
            "Analyzed_Dur_min": round(analyzed_dur_min, 2),
            "REMs_Count": 0,
            "REM_Density_per_min": None,
            "MiniEpoch_3s_Density_Pct": None,
            "Phasic_REM_Pct": None,
            "Tonic_REM_Pct": None,
            "Mean_Amp_uV": None,
            "Mean_Dur_s": None,
            "Mean_Slope_uV_s": None,
            "Whole_Night_REM_Density_per_min": whole_night_density,
        }])
        return sanitize_json_value({
            "status": "no_rem" if rem_only else "empty",
            "message": f"Clean {'REM ' if rem_only else ''}duration in Awakening #{awake_num} is too short after artifact rejection.",
            "awakening_num": awake_num,
            "recording_label": rec_label or "",
            "available_channels": all_chs,
            "eog_ch1": ch1,
            "eog_ch2": ch2,
            "montage": "None",
            "rem_only": bool(rem_only),
            "whole_night_rem_density": whole_night_density,
        }), pd.DataFrame(), summary_df

    events, disp_trace_uv, montage_lbl = _detect_rems_from_arrays(
        raw_eog_uv[0],
        raw_eog_uv[1] if ch2 else None,
        ch1,
        ch2,
        sf,
        analysis_mask,
        float(min_amp_uv),
        float(dur_min),
        float(dur_max),
    )

    rems_count = len(events)
    rem_density = round(rems_count / analyzed_dur_min, 2) if analyzed_dur_min > 0 else None

    # 3-second mini-epoch density (%)
    bin_samps = max(1, int(round(3.0 * sf)))
    n_3s_bins = n_times // bin_samps
    valid_3s = 0
    hit_3s = 0
    for bi in range(n_3s_bins):
        mid_idx = bi * bin_samps + bin_samps // 2
        if not analysis_mask[mid_idx]:
            continue
        valid_3s += 1
        b0 = bi * 3.0
        b1 = (bi + 1) * 3.0
        if any(ev["start_s"] <= b1 and ev["end_s"] >= b0 for ev in events):
            hit_3s += 1
    mini_3s_pct = round(100.0 * hit_3s / valid_3s, 1) if valid_3s > 0 else 0.0

    # Phasic vs Tonic REM spans: pad each REM by +-1.0s and merge gaps <= 3.0s
    phasic_intervals_s: list[tuple[float, float]] = []
    for ev in sorted(events, key=lambda e: e["start_s"]):
        p0 = max(0.0, ev["start_s"] - 1.0)
        p1 = min(total_dur_sec, ev["end_s"] + 1.0)
        if phasic_intervals_s and p0 - phasic_intervals_s[-1][1] <= 3.0:
            phasic_intervals_s[-1] = (phasic_intervals_s[-1][0], max(phasic_intervals_s[-1][1], p1))
        else:
            phasic_intervals_s.append((p0, p1))

    phasic_mask = np.zeros(n_times, dtype=bool)
    phasic_spans_min: list[list[float]] = []
    for p0, p1 in phasic_intervals_s:
        i0 = max(0, int(round(p0 * sf)))
        i1 = min(n_times, int(round(p1 * sf)))
        if i1 > i0:
            phasic_mask[i0:i1] = True
            phasic_spans_min.append([round((p0 / 60.0) - total_dur_min, 4), round((p1 / 60.0) - total_dur_min, 4)])

    phasic_samps = int(np.sum(phasic_mask & analysis_mask))
    phasic_pct = round(100.0 * phasic_samps / max(1, analyzed_samps), 1)
    tonic_pct = round(max(0.0, 100.0 - phasic_pct), 1)

    mean_amp = round(float(np.mean([e["amp_uv"] for e in events])), 1) if events else None
    mean_dur = round(float(np.mean([e["dur_s"] for e in events])), 3) if events else None
    mean_slope = round(float(np.mean([e["slope_uv_s"] for e in events])), 1) if events else None

    # Pre- vs post-stimulus REM density contrast when an experimental marker falls inside the window
    stim_contrast: dict[str, Any] | None = None
    exp_markers = [
        m for m in win_markers
        if m.get("is_exp") and (-total_dur_min + 0.05) < float(m.get("time_min", 0.0)) < -0.05
    ]
    if exp_markers:
        mk = exp_markers[-1]
        mk_min = float(mk["time_min"])
        split_idx = max(1, min(n_times - 1, int(round((mk_min + total_dur_min) * 60.0 * sf))))
        pre_min = float(np.sum(analysis_mask[:split_idx])) / sf / 60.0
        post_min = float(np.sum(analysis_mask[split_idx:])) / sf / 60.0
        if pre_min >= 0.1 and post_min >= 0.1:
            pre_cnt = sum(1 for e in events if ((e["peak_s"] / 60.0) - total_dur_min) < mk_min)
            post_cnt = sum(1 for e in events if ((e["peak_s"] / 60.0) - total_dur_min) >= mk_min)
            pre_d = round(pre_cnt / pre_min, 2)
            post_d = round(post_cnt / post_min, 2)
            stim_contrast = {
                "marker_name": str(mk.get("desc", "Stimulus")),
                "marker_time_min": round(mk_min, 2),
                "pre_count": pre_cnt,
                "post_count": post_cnt,
                "pre_density": pre_d,
                "post_density": post_d,
                "delta_density": round(post_d - pre_d, 2),
            }

    ev_rows: list[dict[str, Any]] = []
    ev_out: list[dict[str, Any]] = []
    base_sec = float(awake_start_sec) if awake_start_sec is not None else 0.0
    for idx_ev, ev in enumerate(events, 1):
        rel_min = (ev["peak_s"] / 60.0) - total_dur_min
        stage_lbl = _stage_at_rel_min(win_stages, rel_min)
        ts_str = _format_hms(base_sec + ev["peak_s"]) if awake_start_sec is not None else _format_hms(ev["peak_s"])
        ev_out.append({
            "idx": idx_ev,
            "time_min": round(rel_min, 4),
            "t0_min": round((ev["start_s"] / 60.0) - total_dur_min, 4),
            "t1_min": round((ev["end_s"] / 60.0) - total_dur_min, 4),
            "dur_s": round(ev["dur_s"], 3),
            "amp_uv": round(ev["amp_uv"], 1),
            "slope_uv_s": round(ev["slope_uv_s"], 1),
            "stage": stage_lbl,
        })
        ev_rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "REM_Idx": idx_ev,
            "Time_HHMMSS": ts_str,
            "Rel_Time_min": round(rel_min, 3),
            "Start_s": round(ev["start_s"], 2),
            "Duration_s": round(ev["dur_s"], 3),
            "Amplitude_uV": round(ev["amp_uv"], 1),
            "Slope_uV_s": round(ev["slope_uv_s"], 1),
            "Stage": stage_lbl,
            "Montage": montage_lbl,
        })

    events_df = pd.DataFrame(ev_rows)
    summary_df = pd.DataFrame([{
        "Recording": rec_label or "",
        "Awakening": awake_num,
        "EOG_Montage": f"{montage_lbl}: {ch1}" + (f" / {ch2}" if ch2 else ""),
        "Scope": "REM Epochs Only" if rem_only else "Full Window",
        "Analyzed_Dur_min": round(analyzed_dur_min, 2),
        "REMs_Count": rems_count,
        "REM_Density_per_min": rem_density,
        "MiniEpoch_3s_Density_Pct": mini_3s_pct,
        "Phasic_REM_Pct": phasic_pct,
        "Tonic_REM_Pct": tonic_pct,
        "Mean_Amp_uV": mean_amp,
        "Mean_Dur_s": mean_dur,
        "Mean_Slope_uV_s": mean_slope,
        "Whole_Night_REM_Density_per_min": whole_night_density,
        "Stim_Pre_Density": stim_contrast["pre_density"] if stim_contrast else None,
        "Stim_Post_Density": stim_contrast["post_density"] if stim_contrast else None,
    }])

    tr_times, tr_uv = _downsample_minmax_trace(disp_trace_uv, total_dur_min, max_bins=650)

    payload = sanitize_json_value({
        "status": "ok",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "available_channels": all_chs,
        "eog_ch1": ch1,
        "eog_ch2": ch2,
        "montage": montage_lbl,
        "rem_only": bool(rem_only),
        "min_amp_uv": float(min_amp_uv),
        "dur_min": float(dur_min),
        "dur_max": float(dur_max),
        "total_dur_min": round(total_dur_min, 4),
        "whole_night_rem_density": whole_night_density,
        "summary": {
            "rems_count": rems_count,
            "analyzed_dur_min": round(analyzed_dur_min, 2),
            "rem_density_per_min": rem_density,
            "mini_epoch_3s_pct": mini_3s_pct,
            "phasic_rem_pct": phasic_pct,
            "tonic_rem_pct": tonic_pct,
            "mean_amp_uv": mean_amp,
            "mean_dur_s": mean_dur,
            "mean_slope_uv_s": mean_slope,
            "whole_night_rem_density": whole_night_density,
        },
        "stim_contrast": stim_contrast,
        "trace": {
            "times_min": tr_times,
            "values_uv": tr_uv,
            "label": (
                ch2
                if (is_bipolar_hv and _is_vertical_eog(ch1) and not _is_vertical_eog(ch2))
                else (ch1 if (is_bipolar_hv or not ch2) else f"{ch1} - {ch2}")
            ),
        },
        "events": ev_out,
        "phasic_spans_min": phasic_spans_min,
        "stages": win_stages,
        "markers": win_markers,
        "rejected_intervals": [[round(float(a), 5), round(float(b), 5)] for a, b in rejected_intervals],
        "table": df_to_records(events_df),
    })
    return payload, events_df, summary_df


def extract_window_ma_summary(
    win_stages: list[dict[str, Any]],
    win_markers: list[dict[str, Any]],
    total_dur_min: float,
    df_stages: pd.DataFrame | None = None,
) -> dict[str, Any]:
    """Count micro-arousals (+MA tags on scored stages or arousal markers) inside the pre-awakening window."""
    ma_count = sum(1 for st in win_stages if bool(st.get("has_ma")))
    if ma_count == 0 and win_markers:
        ma_count = sum(1 for mk in win_markers if _MA_MARKER_RE.match(str(mk.get("desc", "")).strip()))

    rec_has_ma = ma_count > 0
    if not rec_has_ma and df_stages is not None and not df_stages.empty and "Description" in df_stages.columns:
        rec_has_ma = bool(df_stages["Description"].astype(str).str.contains(r"\+\s*MA\b", case=False, regex=True).any())

    dur = max(0.05, float(total_dur_min))
    return {
        "ma_count": int(ma_count),
        "ma_density_per_min": round(ma_count / dur, 2),
        "recording_has_ma": bool(rec_has_ma),
    }


def _phase_zone_label(deg: float) -> str:
    """Map preferred phase ``deg`` in ``[-180, 180]`` onto cortical up/down/transition state label."""
    if abs(deg) <= 45.0:
        return "Up-state (0°)"
    if abs(deg) >= 135.0:
        return "Down-state (±180°)"
    return "Down→Up (-90°)" if deg < 0 else "Up→Down (+90°)"


def _rayleigh_p_value(n: int, r: float) -> float | None:
    """Compute Zar (1999) / Berens (2009) Rayleigh p-value for ``n >= 2`` and MVL ``r`` in ``[0, 1]``."""
    if n < 2 or not math.isfinite(float(r)):
        return None
    rn = max(0.0, min(float(n), float(n) * float(r)))
    inner = max(0.0, 1.0 + 4.0 * n + 4.0 * (float(n) * float(n) - rn * rn))
    exp_arg = math.sqrt(inner) - (1.0 + 2.0 * n)
    p = max(0.0, min(1.0, math.exp(min(0.0, exp_arg))))
    return float(f"{p:.4g}") if p < 1e-4 else round(p, 6)


def compute_so_spindle_coupling(
    data_uv: np.ndarray,
    sf: float,
    ch_names: list[str],
    sp_df: pd.DataFrame,
    sw_df: pd.DataFrame,
    ma_summary: dict[str, Any],
    rec_label: str = "",
    segment_idx: int | None = None,
    sp_fmin: float = 12.0,
    sp_fmax: float = 15.0,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Compute SO–spindle phase-amplitude coupling (0.3–1.5 Hz SO phase at sigma envelope peak) and +MA stats.

    Expects ``data_uv`` ``(n_ch, n_times)`` already in **uV**. Matches spindle peaks
    within ``[Start - 0.25 s, End + 0.25 s]`` of SOs; reports MVL/Rayleigh p only when
    ``c_cnt >= 2`` (``c_cnt == 1`` still populates ``Preferred_SO_Phase_deg``) and an
    18-bin histogram in ``[-180, 180]`` deg. Returns ``(json_payload, coupling_df)``.
    """
    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    n_ch, n_times = data_uv.shape if data_uv.ndim == 2 else (0, 0)
    ma_cnt = int(ma_summary.get("ma_count", 0))
    ma_dens = float(ma_summary.get("ma_density_per_min", 0.0))
    rec_has_ma = bool(ma_summary.get("recording_has_ma", False))

    so_phases: np.ndarray | None = None
    sigma_env: np.ndarray | None = None
    if n_ch > 0 and n_times >= 30 and sf > 4.0 and not sp_df.empty and not sw_df.empty:
        sf_f = float(sf)
        nyq = 0.5 * sf_f
        hi_so = min(1.5, nyq - 0.5)
        # Pad FFT to next smooth length so hilbert avoids slow prime-length transforms before slicing back to n_times.
        nfast = int(scipy_fft.next_fast_len(n_times))
        data64 = np.asarray(data_uv, dtype=np.float64)
        if hi_so > 0.4:
            so_filt = None
            try:
                so_filt = mne.filter.filter_data(
                    data64,
                    sf_f,
                    0.3,
                    hi_so,
                    method="fir",
                    l_trans_bandwidth=0.2,
                    h_trans_bandwidth=0.2,
                    verbose=False,
                )
            except Exception:
                try:
                    sos_so = scipy_signal.butter(4, [0.3, hi_so], btype="bandpass", fs=sf_f, output="sos")
                    so_filt = scipy_signal.sosfiltfilt(sos_so, data64, axis=-1)
                except Exception:
                    so_filt = None
            if so_filt is not None:
                so_phases = np.angle(scipy_signal.hilbert(so_filt, N=nfast, axis=-1)[..., :n_times])

        sp_lo = max(1.0, float(sp_fmin))
        sp_hi = min(float(sp_fmax), nyq - 1.6)
        if sp_hi > sp_lo + 0.5:
            sp_filt = None
            try:
                sp_filt = mne.filter.filter_data(
                    data64,
                    sf_f,
                    sp_lo,
                    sp_hi,
                    method="fir",
                    l_trans_bandwidth=1.5,
                    h_trans_bandwidth=1.5,
                    verbose=False,
                )
            except Exception:
                try:
                    sos_sp = scipy_signal.butter(4, [sp_lo, min(float(sp_fmax), nyq - 0.5)], btype="bandpass", fs=sf_f, output="sos")
                    sp_filt = scipy_signal.sosfiltfilt(sos_sp, data64, axis=-1)
                except Exception:
                    sp_filt = None
            if sp_filt is not None:
                sigma_env = np.abs(scipy_signal.hilbert(sp_filt, N=nfast, axis=-1)[..., :n_times])

    all_phases: list[float] = []
    rows: list[dict[str, Any]] = []
    total_sp = 0
    total_sw = 0
    total_coupled = 0

    for ci, ch in enumerate(ch_names):
        ch_sp = sp_df[sp_df["Channel"] == ch] if (not sp_df.empty and "Channel" in sp_df.columns) else pd.DataFrame()
        ch_sw = sw_df[sw_df["Channel"] == ch] if (not sw_df.empty and "Channel" in sw_df.columns) else pd.DataFrame()
        sp_cnt = int(len(ch_sp))
        sw_cnt = int(len(ch_sw))
        total_sp += sp_cnt
        total_sw += sw_cnt

        ch_phases: list[float] = []
        if sp_cnt > 0 and sw_cnt > 0 and so_phases is not None:
            # Pad SO intervals by +/-0.25 s to capture spindles peaking on SO up-state flanks.
            sw_starts = ch_sw["Start"].to_numpy(dtype=np.float64) - 0.25
            sw_ends = ch_sw["End"].to_numpy(dtype=np.float64) + 0.25
            for _, sr in ch_sp.iterrows():
                pk_idx: int | None = None
                if sigma_env is not None and "Start" in ch_sp.columns and "End" in ch_sp.columns:
                    i0 = max(0, min(n_times - 1, int(round(float(sr["Start"]) * sf))))
                    i1 = max(i0 + 1, min(n_times, int(round(float(sr["End"]) * sf)) + 1))
                    pk_idx = i0 + int(np.argmax(sigma_env[ci, i0:i1]))
                    pk_s = pk_idx / float(sf)
                else:
                    pk_s = float(sr["Peak"]) if ("Peak" in ch_sp.columns and pd.notna(sr["Peak"])) else 0.5 * (float(sr["Start"]) + float(sr["End"]))
                    pk_idx = max(0, min(n_times - 1, int(round(pk_s * sf))))
                if np.any((pk_s >= sw_starts) & (pk_s <= sw_ends)):
                    ch_phases.append(float(so_phases[ci, pk_idx]))

        c_cnt = len(ch_phases)
        total_coupled += c_cnt
        all_phases.extend(ch_phases)
        if c_cnt >= 2:
            z = np.mean(np.exp(1j * np.asarray(ch_phases, dtype=np.float64)))
            r_val = float(np.abs(z))
            mvl = round(r_val, 3)
            ray_p = _rayleigh_p_value(c_cnt, r_val)
            pref_deg = round(float(np.degrees(np.angle(z))), 1) if r_val > 1e-12 else None
            zone = _phase_zone_label(pref_deg) if pref_deg is not None else "—"
        elif c_cnt == 1:
            mvl = None
            ray_p = None
            pref_deg = round(float(np.degrees(ch_phases[0])), 1)
            zone = _phase_zone_label(pref_deg)
        else:
            mvl = None
            ray_p = None
            pref_deg = None
            zone = "—"

        rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Channel": ch,
            "Total_Spindles": sp_cnt,
            "Total_SO": sw_cnt,
            "Coupled_Spindles": c_cnt,
            "Coupled_Pct": round(100.0 * c_cnt / sp_cnt, 1) if sp_cnt > 0 else None,
            "SO_Spindle_MVL": mvl,
            "Rayleigh_p": ray_p,
            "Preferred_SO_Phase_deg": pref_deg,
            "Phase_Zone": zone,
            "MA_Count": ma_cnt,
            "MA_Density_per_min": ma_dens,
        })

    n_all = len(all_phases)
    if n_all >= 2:
        z_all = np.mean(np.exp(1j * np.asarray(all_phases, dtype=np.float64)))
        r_all = float(np.abs(z_all))
        g_mvl = round(r_all, 3)
        g_ray_p = _rayleigh_p_value(n_all, r_all)
        g_deg = round(float(np.degrees(np.angle(z_all))), 1) if r_all > 1e-12 else None
        g_zone = _phase_zone_label(g_deg) if g_deg is not None else "—"
    elif n_all == 1:
        g_mvl = None
        g_ray_p = None
        g_deg = round(float(np.degrees(all_phases[0])), 1)
        g_zone = _phase_zone_label(g_deg)
    else:
        g_mvl = None
        g_ray_p = None
        g_deg = None
        g_zone = "—"

    edges_deg = np.linspace(-180.0, 180.0, 19)
    if all_phases:
        ph_deg = np.degrees(np.asarray(all_phases, dtype=np.float64))
        counts, _ = np.histogram(ph_deg, bins=edges_deg)
        bin_counts = [int(x) for x in counts.tolist()]
    else:
        bin_counts = [0] * 18

    coupling_df = pd.DataFrame(rows)
    payload = sanitize_json_value({
        "summary": {
            "total_spindles": total_sp,
            "total_so": total_sw,
            "coupled_spindles": total_coupled,
            "coupled_pct": round(100.0 * total_coupled / total_sp, 1) if total_sp > 0 else 0.0,
            "mvl": g_mvl,
            "rayleigh_p": g_ray_p,
            "preferred_phase_deg": g_deg,
            "preferred_phase_zone": g_zone,
            "ma_count": ma_cnt,
            "ma_density_per_min": ma_dens,
            "recording_has_ma": rec_has_ma,
        },
        "histogram": {
            "bin_edges_deg": [round(float(x), 1) for x in edges_deg.tolist()],
            "bin_counts": bin_counts,
            "mvl": g_mvl,
            "rayleigh_p": g_ray_p,
            "preferred_phase_deg": g_deg,
        },
        "table": df_to_records(coupling_df),
    })
    return payload, coupling_df


def compute_complexity_analysis(
    selected_segment: mne.io.BaseRaw | None,
    clean_psd_bundle: dict[str, Any] | None,
    clean_ep_mask: np.ndarray | None,
    ep_dur: float,
    bin_sec: float = 60.0,
    win_stages: list[dict[str, Any]] | None = None,
    win_markers: list[dict[str, Any]] | None = None,
    h_freq: float = 45.0,
    rec_label: str = "",
    segment_idx: int | None = None,
    *,
    eeg_ep: np.ndarray | None = None,
    eeg_picks: np.ndarray | None = None,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Compute LZC, Permutation Entropy, Spectral Entropy, and Hjorth parameters across clean epochs.

    ``clean_psd_bundle["psd_uv"]`` is in ``uV**2/Hz``; optional ``eeg_ep`` is in **Volts**
    (scaled ``* 1e6`` internally). Computes Spectral Entropy (0–1, ``0.5–min(45, h_freq, nyq) Hz``),
    Hjorth Activity (``uV**2``), Mobility (Hz, ``/(2*pi)``), Complexity, and LZC/PE (``order=3, delay=1``)
    after polyphase resampling to canonical 100 Hz. Returns ``(json_payload, comp_df)``.
    """
    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    if (
        selected_segment is None
        or clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_ep_mask is None
        or not np.any(clean_ep_mask)
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for signal complexity analysis.",
        }, pd.DataFrame()

    if eeg_picks is None:
        eeg_picks = mne.pick_types(selected_segment.info, eeg=True)
    if len(eeg_picks) == 0:
        return {"status": "empty", "message": "No EEG channels available."}, pd.DataFrame()

    sf = float(selected_segment.info["sfreq"])
    ep_samps = int(round(float(ep_dur) * sf))
    n_ep_mask = len(clean_ep_mask)
    n_used = n_ep_mask * ep_samps
    if ep_samps < 16 or n_used > int(selected_segment.n_times):
        return {"status": "empty", "message": "Epoch configuration invalid for complexity."}, pd.DataFrame()

    eeg_names = [selected_segment.ch_names[p] for p in eeg_picks]
    valid_idx = np.flatnonzero(clean_ep_mask)
    if eeg_ep is not None and eeg_ep.shape[:2] == (n_ep_mask, len(eeg_picks)) and eeg_ep.shape[2] == ep_samps:
        eeg_clean = np.ascontiguousarray(eeg_ep[valid_idx] * 1e6)
    else:
        raw_uv = selected_segment.get_data(picks=eeg_picks, start=0, stop=n_used) * 1e6
        eeg_ep_arr = raw_uv.reshape(len(eeg_picks), n_ep_mask, ep_samps).transpose(1, 0, 2)
        eeg_clean = np.ascontiguousarray(eeg_ep_arr[valid_idx])  # (n_clean, n_ch, ep_samps)
    n_clean, n_ch, _ = eeg_clean.shape

    # Spectral Entropy (0.5 Hz up to min(45 Hz, h_freq, Nyquist)) directly from precomputed clean Welch PSDs
    psd_uv = np.asarray(clean_psd_bundle["psd_uv"], dtype=np.float64)
    freqs = np.asarray(clean_psd_bundle["freqs"], dtype=np.float64)
    hi_cap = min(45.0, float(h_freq)) if (h_freq is not None and float(h_freq) > 0.5) else 45.0
    hi_cap = min(hi_cap, 0.5 * sf)
    f_mask = (freqs >= 0.5) & (freqs <= hi_cap)
    psd_sub = psd_uv[:, :, f_mask] if np.any(f_mask) else psd_uv
    psd_sum = np.maximum(np.sum(psd_sub, axis=-1, keepdims=True), 1e-24)
    p_norm = np.maximum(psd_sub / psd_sum, 1e-18)
    n_fbins = max(2, psd_sub.shape[-1])
    spec_en_ep = -np.sum(p_norm * np.log2(p_norm), axis=-1) / math.log2(n_fbins)  # (n_clean, n_ch)

    # Hjorth Parameters vectorized on clean epochs (pass sf then divide by 2*pi so Mobility is true Hz)
    hj_act_ep = np.var(eeg_clean, axis=-1)
    hj_mob_ep, hj_comp_ep = antropy.hjorth_params(eeg_clean, sf=float(sf), axis=-1)
    hj_mob_ep = hj_mob_ep / (2.0 * math.pi)

    # Anti-aliased polyphase resampling to a single canonical 100 Hz target rate for comparable LZC & PE
    target_sf = 100.0
    if sf > target_sf + 1e-3:
        if abs(sf - round(sf)) < 1e-3:
            frac = Fraction(100, int(round(sf)))
        else:
            frac = Fraction(target_sf / sf).limit_denominator(1000)
        eeg_dec = scipy_signal.resample_poly(eeg_clean, frac.numerator, frac.denominator, axis=-1, padtype="line")
    else:
        eeg_dec = eeg_clean

    if eeg_dec.shape[-1] < 4:
        return {"status": "empty", "message": "Epoch too short after decimation for complexity."}, pd.DataFrame()

    lzc_ep = np.empty((n_clean, n_ch), dtype=np.float64)
    perm_ep = np.empty((n_clean, n_ch), dtype=np.float64)

    def _compute_ch(ci: int) -> tuple[int, np.ndarray, np.ndarray]:
        l_col = np.empty(n_clean, dtype=np.float64)
        p_col = np.empty(n_clean, dtype=np.float64)
        for ei in range(n_clean):
            sig = eeg_dec[ei, ci]
            med = float(np.median(sig))
            l_col[ei] = float(antropy.lziv_complexity(sig > med, normalize=True))
            p_col[ei] = float(antropy.perm_entropy(sig, order=3, delay=1, normalize=True))
        return ci, l_col, p_col

    nw = min(get_worker_count(), n_ch)
    if nw > 1 and n_ch >= 4 and n_clean >= 8:
        with ThreadPoolExecutor(max_workers=nw) as ex:
            for ci, l_c, p_c in ex.map(_compute_ch, range(n_ch)):
                lzc_ep[:, ci] = l_c
                perm_ep[:, ci] = p_c
    else:
        for ci in range(n_ch):
            _, l_c, p_c = _compute_ch(ci)
            lzc_ep[:, ci] = l_c
            perm_ep[:, ci] = p_c

    rows: list[dict[str, Any]] = []
    per_channel: list[dict[str, Any]] = []
    for ci, ch in enumerate(eeg_names):
        lzc_m = round(float(np.nanmean(lzc_ep[:, ci])), 4)
        perm_m = round(float(np.nanmean(perm_ep[:, ci])), 4)
        spec_m = round(float(np.nanmean(spec_en_ep[:, ci])), 4)
        act_m = round(float(np.nanmean(hj_act_ep[:, ci])), 2)
        mob_m = round(float(np.nanmean(hj_mob_ep[:, ci])), 4)
        comp_m = round(float(np.nanmean(hj_comp_ep[:, ci])), 4)
        rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Channel": ch,
            "Clean_Epochs": n_clean,
            "LZC": lzc_m,
            "Perm_Entropy": perm_m,
            "Spectral_Entropy": spec_m,
            "Hjorth_Activity_uV2": act_m,
            "Hjorth_Mobility": mob_m,
            "Hjorth_Complexity": comp_m,
        })
        per_channel.append({
            "channel": ch,
            "lzc": lzc_m,
            "perm_entropy": perm_m,
            "spectral_entropy": spec_m,
            "hjorth_activity": act_m,
            "hjorth_mobility": mob_m,
            "hjorth_complexity": comp_m,
        })

    comp_df = pd.DataFrame(rows)

    # Time-course across pre-awakening window bins (aligned with Trajectory bins)
    total_dur_min = float(selected_segment.times[-1]) / 60.0 if len(selected_segment.times) > 0 else 10.0
    dur_min = max(0.25, total_dur_min)
    bin_w_sec = max(15.0, min(300.0, float(bin_sec)))
    bin_w_min = bin_w_sec / 60.0
    n_bins = max(1, int(math.ceil(dur_min / bin_w_min - 1e-9)))
    bin_edges = [max(-dur_min, -i * bin_w_min) for i in range(n_bins, -1, -1)]
    bin_edges[0] = -dur_min
    bin_edges[-1] = 0.0

    ep_start_sec = valid_idx.astype(np.float64) * float(ep_dur)
    ep_t0_min = (ep_start_sec / 60.0) - dur_min
    ep_t1_min = ((ep_start_sec + float(ep_dur)) / 60.0) - dur_min
    ep_center_min = 0.5 * (ep_t0_min + ep_t1_min)

    bin_centers: list[float] = []
    tc_series: dict[str, list[float | None]] = {
        "LZC": [],
        "Perm_Entropy": [],
        "Spectral_Entropy": [],
        "Hjorth_Mobility": [],
        "Hjorth_Complexity": [],
    }
    for bi in range(len(bin_edges) - 1):
        t0, t1 = float(bin_edges[bi]), float(bin_edges[bi + 1])
        if t1 - t0 < 1e-5:
            continue
        bin_centers.append(round(0.5 * (t0 + t1), 4))
        is_last = bi == (len(bin_edges) - 2)
        m = (ep_center_min >= t0) & ((ep_center_min <= t1) if is_last else (ep_center_min < t1))
        # Fall back to interval overlap when epochs exceed bin width so narrow bins are not left empty.
        if not np.any(m) and float(ep_dur) > bin_w_sec:
            m = (ep_t0_min < t1 - 1e-9) & (ep_t1_min > t0 + 1e-9)
        if np.any(m):
            tc_series["LZC"].append(round(float(np.nanmean(lzc_ep[m])), 4))
            tc_series["Perm_Entropy"].append(round(float(np.nanmean(perm_ep[m])), 4))
            tc_series["Spectral_Entropy"].append(round(float(np.nanmean(spec_en_ep[m])), 4))
            tc_series["Hjorth_Mobility"].append(round(float(np.nanmean(hj_mob_ep[m])), 4))
            tc_series["Hjorth_Complexity"].append(round(float(np.nanmean(hj_comp_ep[m])), 4))
        else:
            for k in tc_series:
                tc_series[k].append(None)

    summary = {
        "n_clean": n_clean,
        "n_channels": n_ch,
        "mean_lzc": round(float(comp_df["LZC"].mean()), 4),
        "mean_perm_entropy": round(float(comp_df["Perm_Entropy"].mean()), 4),
        "mean_spectral_entropy": round(float(comp_df["Spectral_Entropy"].mean()), 4),
        "mean_hjorth_activity": round(float(comp_df["Hjorth_Activity_uV2"].mean()), 2),
        "mean_hjorth_mobility": round(float(comp_df["Hjorth_Mobility"].mean()), 4),
        "mean_hjorth_complexity": round(float(comp_df["Hjorth_Complexity"].mean()), 4),
    }

    payload = sanitize_json_value({
        "status": "ok",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "bin_sec": int(round(bin_w_sec)),
        "total_dur_min": round(dur_min, 4),
        "summary": summary,
        "per_channel": per_channel,
        "time_course": {
            "bin_centers_min": bin_centers,
            "series": tc_series,
            "stages": win_stages or [],
            "markers": win_markers or [],
            "total_dur_min": round(dur_min, 4),
            "bin_sec": int(round(bin_w_sec)),
        },
        "table": df_to_records(comp_df),
    })
    return payload, comp_df


def compute_posterior_hot_zone(
    clean_psd_bundle: dict[str, Any] | None,
    use_median: bool = False,
) -> dict[str, Any]:
    """Compute Siclari-style Posterior Hot Zone metrics across parietal/occipital channels.

    Uses absolute ``uV**2`` power in SWA (1–4 Hz) and HF (20–45 Hz), yielding
    ``hot_zone_index = ln(Post_HF) - ln(Post_SWA)`` and ``frontal_post_swa_ratio``,
    or ``status: "absent"``.
    """
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
    ):
        return {
            "status": "absent",
            "message": "No clean epochs available for Posterior Hot Zone computation.",
            "channels": [],
        }

    ch_names = list(clean_psd_bundle["ch_names"])
    post_chs = [c for c in ch_names if _POSTERIOR_HZ_RE.match(c.strip())]
    if not post_chs:
        return {
            "status": "absent",
            "message": "No parietal/occipital channels (P3, P4, O1, O2, Pz, Oz) detected.",
            "channels": [],
        }

    freqs = np.asarray(clean_psd_bundle["freqs"], dtype=np.float64)
    f_hi = float(freqs[-1]) if freqs.size else 45.0
    psd_ch = aggregate_psd_uv(clean_psd_bundle, use_median=use_median)

    hz_bands: list[tuple[float, float, str]] = []
    if f_hi > 1.5:
        hz_bands.append((1.0, min(4.0, f_hi), "Post_SWA"))
    if f_hi > 20.5:
        hz_bands.append((20.0, min(45.0, f_hi), "Post_HF"))
    hz_bands = filter_valid_bands(hz_bands, freqs)
    if not hz_bands:
        return {"status": "absent", "message": "Frequency range too narrow for Hot Zone.", "channels": post_chs}

    bp = yasa.bandpower_from_psd(psd_ch, freqs, ch_names=ch_names, bands=hz_bands, relative=False)
    if "Chan" in bp.columns:
        bp = bp.set_index("Chan")

    post_swa = float(bp.loc[post_chs, "Post_SWA"].mean()) if "Post_SWA" in bp.columns else None
    post_hf = float(bp.loc[post_chs, "Post_HF"].mean()) if "Post_HF" in bp.columns else None
    hz_index = (
        round(math.log(max(post_hf, 1e-12)) - math.log(max(post_swa, 1e-12)), 4)
        if (post_swa is not None and post_hf is not None and post_swa > 0 and post_hf > 0)
        else None
    )

    frontal_chs = [c for c in ch_names if _FRONTAL_HZ_RE.match(c.strip())]
    fp_swa_ratio = None
    if frontal_chs and "Post_SWA" in bp.columns and post_swa and post_swa > 1e-12:
        front_swa = float(bp.loc[frontal_chs, "Post_SWA"].mean())
        fp_swa_ratio = round(front_swa / post_swa, 3)

    return sanitize_json_value({
        "status": "ok",
        "message": "",
        "channels": post_chs,
        "post_swa_uv2": round(post_swa, 3) if post_swa is not None else None,
        "post_hf_uv2": round(post_hf, 3) if post_hf is not None else None,
        "hot_zone_index": hz_index,
        "frontal_post_swa_ratio": fp_swa_ratio,
        "hf_range": f"20–{min(45.0, f_hi):g} Hz" if post_hf is not None else "Unavailable",
    })


def compute_wpli_connectivity(
    selected_segment: mne.io.BaseRaw | None,
    clean_ep_mask: np.ndarray | None,
    ep_dur: float,
    h_freq: float = 45.0,
    hot_zone: dict[str, Any] | None = None,
    rec_label: str = "",
    segment_idx: int | None = None,
    *,
    eeg_ep: np.ndarray | None = None,
    eeg_picks: np.ndarray | None = None,
) -> tuple[dict[str, Any], pd.DataFrame, pd.DataFrame]:
    """Compute debiased squared wPLI (``dwPLI²``, Vinck et al., 2011 Eq. 32) across clean sub-segments.

    Accepts optional pre-epoched ``eeg_ep`` in **Volts**; segments epochs into
    ``min(4 s, ep_dur)`` 50%-overlap Hanning windows (requiring ``>= 4`` chunks and
    ``>= 2`` EEG channels), clips ``dwPLI²`` to ``[0, 1]``, summarizes Global,
    Frontal–Parietal, and Inter-hemispheric means, and merges optional ``hot_zone`` into
    the summary row. Returns ``(json_payload, pairs_df, batch_summary_df)``.
    """
    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    if selected_segment is None or clean_ep_mask is None or not np.any(clean_ep_mask):
        return {
            "status": "empty",
            "message": "No clean epochs available for dwPLI² functional connectivity.",
        }, pd.DataFrame(), pd.DataFrame()

    if eeg_picks is None:
        eeg_picks = mne.pick_types(selected_segment.info, eeg=True)
    if len(eeg_picks) < 2:
        return {
            "status": "empty",
            "message": "Need at least 2 EEG channels to compute dwPLI² connectivity.",
        }, pd.DataFrame(), pd.DataFrame()

    sf = float(selected_segment.info["sfreq"])
    ep_samps = int(round(float(ep_dur) * sf))
    n_ep_mask = len(clean_ep_mask)
    n_used = n_ep_mask * ep_samps
    if ep_samps < 16 or n_used > int(selected_segment.n_times):
        return {"status": "empty", "message": "Invalid epoch geometry for dwPLI²."}, pd.DataFrame(), pd.DataFrame()

    eeg_names = [selected_segment.ch_names[p] for p in eeg_picks]
    valid_idx = np.flatnonzero(clean_ep_mask)
    if eeg_ep is not None and eeg_ep.shape[:2] == (n_ep_mask, len(eeg_picks)) and eeg_ep.shape[2] == ep_samps:
        eeg_clean = eeg_ep[valid_idx] * 1e6
    else:
        raw_uv = selected_segment.get_data(picks=eeg_picks, start=0, stop=n_used) * 1e6
        eeg_ep_arr = raw_uv.reshape(len(eeg_picks), n_ep_mask, ep_samps).transpose(1, 0, 2)
        eeg_clean = eeg_ep_arr[valid_idx]  # (n_clean, n_ch, ep_samps)

    sub_len = min(int(round(4.0 * sf)), ep_samps)
    step = max(1, sub_len // 2)
    seg_chunks: list[np.ndarray] = []
    for ei in range(eeg_clean.shape[0]):
        pos = 0
        while pos + sub_len <= ep_samps:
            seg_chunks.append(eeg_clean[ei, :, pos:pos + sub_len])
            pos += step
        if pos == 0:
            seg_chunks.append(eeg_clean[ei])

    if len(seg_chunks) < 4:
        return {
            "status": "empty",
            "message": "Need at least 4 clean EEG segments to estimate debiased squared wPLI (dwPLI²) connectivity.",
        }, pd.DataFrame(), pd.DataFrame()

    segs = np.stack(seg_chunks, axis=0)  # (N_seg, n_ch, sub_len)
    segs = segs - np.mean(segs, axis=-1, keepdims=True)
    win = np.hanning(segs.shape[-1])[None, None, :]
    X = np.fft.rfft(segs * win, axis=-1)
    freqs = np.fft.rfftfreq(segs.shape[-1], d=1.0 / sf)

    max_allowed = float(h_freq) if (h_freq and h_freq > 0) else 45.0
    bands = [
        (lo, min(hi, max_allowed), b_name)
        for lo, hi, b_name in CLINICAL_BANDS
        if lo < max_allowed
    ]

    n_ch = len(eeg_names)
    regions = [classify_eeg_region(c) for c in eeg_names]
    lr_pairs = _detect_lr_pairs(eeg_names)
    lr_pair_set: set[tuple[str, str]] = set()
    for _, r_ch, l_ch in lr_pairs:
        lr_pair_set.add((r_ch, l_ch))
        lr_pair_set.add((l_ch, r_ch))

    fp_mask = np.zeros((n_ch, n_ch), dtype=bool)
    ih_mask = np.zeros((n_ch, n_ch), dtype=bool)
    upper_mask = np.triu(np.ones((n_ch, n_ch), dtype=bool), k=1)

    for i in range(n_ch):
        for j in range(i + 1, n_ch):
            if {regions[i], regions[j]} == {"Frontal", "Parietal"}:
                fp_mask[i, j] = True
            if (eeg_names[i], eeg_names[j]) in lr_pair_set:
                ih_mask[i, j] = True

    matrices_out: dict[str, list[list[float]]] = {}
    band_summaries: dict[str, dict[str, Any]] = {}
    band_names: list[str] = []

    hz_data = hot_zone or {}
    batch_row: dict[str, Any] = {
        "Recording": rec_label or "",
        "Awakening": awake_num,
        "Clean_Segments": len(seg_chunks),
        "Posterior_Channels": "+".join(hz_data.get("channels") or []) or "None",
        "Posterior_SWA_1_4_uV2": hz_data.get("post_swa_uv2"),
        "Posterior_HF_20_45_uV2": hz_data.get("post_hf_uv2"),
        "Posterior_HotZone_Index": hz_data.get("hot_zone_index"),
    }

    band_mats: dict[str, np.ndarray] = {}
    for lo, hi, b_name in bands:
        f_idx = np.flatnonzero((freqs >= lo) & (freqs <= hi) & (freqs < 0.5 * sf - 1e-9))
        if f_idx.size == 0:
            continue
        band_names.append(b_name)
        mat_acc = np.zeros((n_ch, n_ch), dtype=np.float64)
        for fi in f_idx:
            xf = X[:, :, fi]  # (N_seg, n_ch)
            # Vinck et al. (2011) Eq. 32 estimator: ((sum Im)^2 - sum Im^2) / ((sum |Im|)^2 - sum Im^2).
            im_s = np.imag(xf[:, :, None] * np.conj(xf[:, None, :]))
            sum_im = np.sum(im_s, axis=0)
            sum_abs = np.sum(np.abs(im_s), axis=0)
            sum_sq = np.sum(im_s * im_s, axis=0)
            num = sum_im * sum_im - sum_sq
            den = sum_abs * sum_abs - sum_sq
            safe_den = np.where(den > 1e-20, den, 1.0)
            mat_acc += np.where(den > 1e-20, num / safe_den, 0.0)
        mat = mat_acc / float(len(f_idx))
        np.fill_diagonal(mat, 0.0)
        # Clip small negative finite-sample debiasing overshoot to [0, 1].
        mat = np.clip(0.5 * (mat + mat.T), 0.0, 1.0)
        band_mats[b_name] = mat
        matrices_out[b_name] = np.round(mat, 4).tolist()

        g_mean = round(float(np.mean(mat[upper_mask])), 4) if np.any(upper_mask) else 0.0
        fp_mean = round(float(np.mean(mat[fp_mask])), 4) if np.any(fp_mask) else None
        ih_mean = round(float(np.mean(mat[ih_mask])), 4) if np.any(ih_mask) else None

        tri_vals = np.where(upper_mask, mat, -1.0)
        best_flat = int(np.argmax(tri_vals))
        bi, bj = divmod(best_flat, n_ch)
        best_val = round(float(mat[bi, bj]), 4)

        band_summaries[b_name] = {
            "global_mean": g_mean,
            "frontal_parietal": fp_mean,
            "inter_hemispheric": ih_mean,
            "strongest_pair": f"{eeg_names[bi]}–{eeg_names[bj]}",
            "strongest_val": best_val,
        }

        safe_b = b_name.replace(" ", "_")
        batch_row[f"{safe_b}_Global_dwPLI2"] = g_mean
        batch_row[f"{safe_b}_Frontal_Parietal_dwPLI2"] = fp_mean
        batch_row[f"{safe_b}_InterHem_dwPLI2"] = ih_mean

    pair_rows: list[dict[str, Any]] = []
    for i in range(n_ch):
        for j in range(i + 1, n_ch):
            row_p: dict[str, Any] = {
                "Recording": rec_label or "",
                "Awakening": awake_num,
                "Pair": f"{eeg_names[i]}–{eeg_names[j]}",
                "Channel_1": eeg_names[i],
                "Channel_2": eeg_names[j],
                "Region_Pair": f"{regions[i]}–{regions[j]}",
                "Homologous_LR": "Yes" if (eeg_names[i], eeg_names[j]) in lr_pair_set else "No",
            }
            for b_name in band_names:
                row_p[f"{b_name}_dwPLI2"] = round(float(band_mats[b_name][i, j]), 4)
            pair_rows.append(row_p)

    pairs_df = pd.DataFrame(pair_rows)
    batch_summary_df = pd.DataFrame([batch_row]) if band_names else pd.DataFrame()

    payload = sanitize_json_value({
        "status": "ok" if band_names else "empty",
        "message": "" if band_names else "No frequency bins available in selected range.",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "channels": eeg_names,
        "bands": band_names,
        "n_segments": len(seg_chunks),
        "matrices": matrices_out,
        "summaries": band_summaries,
        "table": df_to_records(pairs_df),
    })
    return payload, pairs_df, batch_summary_df


def auto_detect_physiology_channels(ch_names: list[str]) -> dict[str, str]:
    """Auto-detect ECG, Chin/Submental EMG (preferred over generic EMG, excluding limb leads), and Respiration leads."""
    ecg_ch = ""
    emg_chin = ""
    emg_any = ""
    resp_ch = ""

    for ch in ch_names:
        u = ch.upper()
        if not ecg_ch and any(k in u for k in ("ECG", "EKG", "HEART", "PULSE")):
            ecg_ch = ch
        if any(k in u for k in ("CHIN", "SUBMENT", "MENTALIS")):
            if not emg_chin:
                emg_chin = ch
        elif "EMG" in u and not any(k in u for k in ("LEG", "TIB", "ARM")):
            if not emg_any:
                emg_any = ch
        if not resp_ch and any(k in u for k in ("RESP", "FLOW", "THOR", "ABDO", "AIRFLOW", "BREATH", "BELT", "THERM", "NASAL", "EFFORT")):
            resp_ch = ch

    return {
        "ecg_ch": ecg_ch,
        "emg_ch": emg_chin or emg_any,
        "resp_ch": resp_ch,
    }


def _compute_stim_delta(
    times_min: list[float],
    values: list[float],
    stim_min: float | None,
) -> dict[str, Any] | None:
    """Compute pre (``< stim_min``) vs post (``>= stim_min``) mean and ``delta``, or ``None`` if either side is empty."""
    if stim_min is None or not times_min or not values:
        return None
    t_arr = np.asarray(times_min, dtype=np.float64)
    v_arr = np.asarray(values, dtype=np.float64)
    pre = v_arr[(t_arr < stim_min) & np.isfinite(v_arr)]
    post = v_arr[(t_arr >= stim_min) & np.isfinite(v_arr)]
    if pre.size == 0 or post.size == 0:
        return None
    pre_m = round(float(np.mean(pre)), 2)
    post_m = round(float(np.mean(post)), 2)
    return {
        "pre": pre_m,
        "post": post_m,
        "delta": round(post_m - pre_m, 2),
    }


def compute_physiology_analysis(
    selected_segment: mne.io.BaseRaw | None,
    win_stages: list[dict[str, Any]],
    win_markers: list[dict[str, Any]],
    rejected_intervals: list[tuple[float, float]],
    ecg_ch: str = "AUTO",
    emg_ch: str = "AUTO",
    resp_ch: str = "AUTO",
    notch_freq: float = 50.0,
    rec_label: str = "",
    segment_idx: int | None = None,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Analyze cardiac ECG/HRV, Chin EMG atonia/twitches, and Respiration across ``[-total_dur_min, 0.0]`` min.

    - **ECG**: ``5–25 Hz`` bandpass, QRS envelope + polarity lock, ``[300, 2000] ms`` and
      +/-25% median RR filter -> HR (BPM), SDNN & adjacent-beat RMSSD (ms), 5 s trace.
    - **EMG**: ``10–90 Hz`` + ``Q=30`` notch harmonics, 1 s RMS (uV), Ferri (2010) REM
      Atonia Index (requiring ``>= 30`` REM s), 100 ms RMS twitches, 5 s trace.
    - **Resp**: ``0.08–0.8 Hz`` (native units), IBI ``[1.5, 15] s`` -> breaths/min, IBI SD (s), 10 s trace.
    Returns ``(json_payload, summary_df)``.
    """
    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    if selected_segment is None or selected_segment.n_times < 30:
        return {"status": "empty", "message": "No preprocessed recording loaded."}, pd.DataFrame()

    all_chs = list(selected_segment.ch_names)
    auto_det = auto_detect_physiology_channels(all_chs)

    res_ecg = auto_det["ecg_ch"] if ecg_ch == "AUTO" else (ecg_ch if ecg_ch in all_chs else "")
    res_emg = auto_det["emg_ch"] if emg_ch == "AUTO" else (emg_ch if emg_ch in all_chs else "")
    res_resp = auto_det["resp_ch"] if resp_ch == "AUTO" else (resp_ch if resp_ch in all_chs else "")

    sf = float(selected_segment.info["sfreq"])
    n_times = int(selected_segment.n_times)
    total_dur_sec = n_times / sf
    total_dur_min = total_dur_sec / 60.0

    exp_markers = [
        m for m in win_markers
        if m.get("is_exp") and (-total_dur_min + 0.05) < float(m.get("time_min", 0.0)) < -0.05
    ]
    stim_mk = exp_markers[-1] if exp_markers else None
    stim_min = float(stim_mk["time_min"]) if stim_mk else None

    # 1. Cardiac (ECG)
    ecg_out: dict[str, Any] = {
        "detected": False,
        "channel": "",
        "message": "No ECG channel detected",
    }
    if res_ecg:
        ecg_uv = selected_segment.get_data(picks=[res_ecg])[0] * 1e6
        nyq = 0.5 * sf
        hi_ecg = min(25.0, nyq - 1.0)
        if hi_ecg > 6.0 and n_times > int(2.0 * sf):
            sos_ecg = scipy_signal.butter(4, [5.0, hi_ecg], btype="bandpass", fs=sf, output="sos")
            ecg_f = scipy_signal.sosfiltfilt(sos_ecg, ecg_uv)
            d_sq = np.diff(ecg_f, prepend=ecg_f[0]) ** 2
            win_qrs = max(1, int(round(0.12 * sf)))
            qrs_env = np.convolve(d_sq, np.ones(win_qrs, dtype=np.float64) / win_qrs, mode="same")
            prom = max(1e-6, float(np.percentile(qrs_env, 95) * 0.22))
            raw_pks, _ = scipy_signal.find_peaks(qrs_env, distance=max(1, int(round(0.35 * sf))), prominence=prom)
            ref_rad = max(1, int(round(0.08 * sf)))
            # Determine dominant QRS polarity across candidates so biphasic R/S waves never alternate
            pos_vals: list[float] = []
            neg_vals: list[float] = []
            for p in raw_pks:
                i0 = max(0, p - ref_rad)
                i1 = min(n_times, p + ref_rad + 1)
                win_sig = ecg_f[i0:i1]
                if win_sig.size:
                    pos_vals.append(float(np.max(win_sig)))
                    neg_vals.append(float(-np.min(win_sig)))
            use_pos = bool(not pos_vals or np.median(pos_vals) >= np.median(neg_vals))
            refrac_samps = max(1, int(round(0.30 * sf)))
            r_peaks: list[int] = []
            for p in raw_pks:
                i0 = max(0, p - ref_rad)
                i1 = min(n_times, p + ref_rad + 1)
                win_sig = ecg_f[i0:i1]
                if not win_sig.size:
                    continue
                pk_exact = i0 + int(np.argmax(win_sig) if use_pos else np.argmin(win_sig))
                if not r_peaks or (pk_exact - r_peaks[-1]) >= refrac_samps:
                    r_peaks.append(pk_exact)
                else:
                    # Keep whichever peak inside the refractory window has larger R-wave amplitude.
                    cur_amp = ecg_f[pk_exact] if use_pos else -ecg_f[pk_exact]
                    prev_amp = ecg_f[r_peaks[-1]] if use_pos else -ecg_f[r_peaks[-1]]
                    if cur_amp > prev_amp:
                        r_peaks[-1] = pk_exact

            r_arr = np.asarray(r_peaks, dtype=np.int64)
            rr_s = np.diff(r_arr) / sf if r_arr.size >= 2 else np.empty(0, dtype=np.float64)
            rr_ms = rr_s * 1000.0
            phys_ok = (rr_ms >= 300.0) & (rr_ms <= 2000.0)
            if np.sum(phys_ok) >= 3:
                med_series = pd.Series(np.where(phys_ok, rr_ms, np.nan)).rolling(7, center=True, min_periods=1).median().to_numpy()
                clean_rr_mask = phys_ok & (np.abs(rr_ms - med_series) <= 0.25 * med_series)
            else:
                clean_rr_mask = phys_ok

            clean_rr = rr_ms[clean_rr_mask]
            if clean_rr.size >= 2:
                hr_beats = 60000.0 / clean_rr
                mean_hr = round(float(np.mean(hr_beats)), 1)
                sdnn = round(float(np.std(clean_rr, ddof=1)), 1)
                # RMSSD across adjacent clean beats only
                adj_ok = clean_rr_mask[:-1] & clean_rr_mask[1:]
                diffs = np.diff(rr_ms)[adj_ok]
                rmssd = round(float(np.sqrt(np.mean(diffs ** 2))), 1) if diffs.size >= 1 else None

                beat_t_s = 0.5 * (r_arr[:-1] + r_arr[1:]) / sf
                beat_t_clean = beat_t_s[clean_rr_mask]
                bin_w = 5.0
                n_bins = max(1, int(math.ceil(total_dur_sec / bin_w)))
                t_trace: list[float] = []
                v_trace: list[float | None] = []
                for bi in range(n_bins):
                    b0, b1 = bi * bin_w, min(total_dur_sec, (bi + 1) * bin_w)
                    bm = (beat_t_clean >= b0) & (beat_t_clean < b1)
                    tc_min = ((0.5 * (b0 + b1)) / 60.0) - total_dur_min
                    t_trace.append(round(tc_min, 4))
                    v_trace.append(round(float(np.mean(hr_beats[bm])), 2) if np.any(bm) else None)

                # Linearly interpolate occasional empty 5s bins for visual continuity
                v_series = pd.Series(v_trace, dtype="float64").interpolate(limit=2).tolist()
                v_clean_trace = [round(float(x), 2) if pd.notna(x) else None for x in v_series]
                stim_d = _compute_stim_delta(t_trace, [x if x is not None else np.nan for x in v_clean_trace], stim_min)

                ecg_out = {
                    "detected": True,
                    "channel": res_ecg,
                    "n_beats": int(clean_rr.size + 1),
                    "mean_hr_bpm": mean_hr,
                    "hrv_rmssd_ms": rmssd,
                    "hrv_sdnn_ms": sdnn,
                    "times_min": t_trace,
                    "values": v_clean_trace,
                    "unit": "BPM",
                    "stim_delta": stim_d,
                }
            else:
                ecg_out["channel"] = res_ecg
                ecg_out["message"] = f"Too few clean R-peaks detected on '{res_ecg}'."

    # 2. Chin EMG
    emg_out: dict[str, Any] = {
        "detected": False,
        "channel": "",
        "message": "No Chin EMG channel detected",
    }
    if res_emg:
        emg_uv = selected_segment.get_data(picks=[res_emg])[0] * 1e6
        nyq = 0.5 * sf
        hi_emg = min(90.0, nyq - 1.0)
        if hi_emg > 15.0 and n_times > int(2.0 * sf):
            sos_emg = scipy_signal.butter(4, [10.0, hi_emg], btype="bandpass", fs=sf, output="sos")
            emg_f = scipy_signal.sosfiltfilt(sos_emg, emg_uv)
            if notch_freq and notch_freq > 0:
                for hk in np.arange(float(notch_freq), hi_emg, float(notch_freq)):
                    if 10.0 < hk < nyq - 1.0:
                        b_n, a_n = scipy_signal.iirnotch(float(hk), 30.0, fs=sf)
                        emg_f = scipy_signal.filtfilt(b_n, a_n, emg_f)

            # 1-second RMS across window
            samps_1s = max(1, int(round(1.0 * sf)))
            n_1s = n_times // samps_1s
            rms_1s = np.sqrt(np.mean(emg_f[:n_1s * samps_1s].reshape(n_1s, samps_1s) ** 2, axis=1)) if n_1s > 0 else np.empty(0)
            mean_rms = round(float(np.mean(rms_1s)), 2) if rms_1s.size else None

            # REM Atonia Index (Ferri et al., 2010) across REM epochs
            rem_1s_mask = np.zeros(n_1s, dtype=bool)
            for st in win_stages:
                if str(st.get("stage", "")) == "REM":
                    t0_s = max(0.0, (float(st["c_t0"]) + total_dur_min) * 60.0)
                    t1_s = min(total_dur_sec, (float(st["c_t1"]) + total_dur_min) * 60.0)
                    i0 = max(0, int(round(t0_s)))
                    i1 = min(n_1s, int(round(t1_s)))
                    if i1 > i0:
                        rem_1s_mask[i0:i1] = True

            atonia_idx = None
            if int(np.sum(rem_1s_mask)) >= 30 and n_1s >= 30:
                # Ferri et al. (2010) REM Atonia Index: P(amp <= 1 uV) / (1 - P(1 < amp <= 2 uV))
                # computed after subtracting a 60 s centered minimum noise floor.
                rect_1s = np.mean(np.abs(emg_f[:n_1s * samps_1s].reshape(n_1s, samps_1s)), axis=1)
                bg_min = pd.Series(rect_1s).rolling(60, center=True, min_periods=1).min().to_numpy()
                norm_amp = np.maximum(0.0, rect_1s - bg_min)
                rem_amp = norm_amp[rem_1s_mask]
                p_le1 = float(np.mean(rem_amp <= 1.0))
                p_1_2 = float(np.mean((rem_amp > 1.0) & (rem_amp <= 2.0)))
                denom = 1.0 - p_1_2
                atonia_idx = (
                    round(float(np.clip(p_le1 / denom, 0.0, 1.0)), 3)
                    if denom > 1e-6
                    else None
                )

            # Phasic Twitch detection on 100 ms RMS bins
            samps_100ms = max(1, int(round(0.1 * sf)))
            n_100 = n_times // samps_100ms
            twitch_cnt = 0
            if n_100 >= 10:
                rms_100 = np.sqrt(np.mean(emg_f[:n_100 * samps_100ms].reshape(n_100, samps_100ms) ** 2, axis=1))
                tonic_base = float(np.percentile(rms_100, 25))
                tw_thresh = max(3.0 * tonic_base, tonic_base + 5.0)
                above = rms_100 > tw_thresh
                # Merge bursts with index step <= 5 (empty gap < 0.5 s)
                idx_on = np.flatnonzero(above)
                if idx_on.size > 0:
                    bursts: list[list[int]] = [[int(idx_on[0]), int(idx_on[0])]]
                    for k_i in idx_on[1:]:
                        if int(k_i) - bursts[-1][1] <= 5:
                            bursts[-1][1] = int(k_i)
                        else:
                            bursts.append([int(k_i), int(k_i)])
                    for b0, b1 in bursts:
                        dur_tw = (b1 - b0 + 1) * 0.1
                        if 0.1 <= dur_tw <= 5.0:
                            twitch_cnt += 1

            twitch_dens = round(twitch_cnt / max(0.05, total_dur_min), 2)

            # 5s trace
            bin_5s = max(1, int(round(5.0 * sf)))
            n_5s = max(1, n_times // bin_5s)
            t_emg: list[float] = []
            v_emg: list[float] = []
            for bi in range(n_5s):
                s0 = bi * bin_5s
                s1 = min(n_times, (bi + 1) * bin_5s)
                if s1 <= s0:
                    continue
                tc_min = ((0.5 * (s0 + s1) / sf) / 60.0) - total_dur_min
                t_emg.append(round(tc_min, 4))
                v_emg.append(round(float(np.sqrt(np.mean(emg_f[s0:s1] ** 2))), 2))

            stim_d_emg = _compute_stim_delta(t_emg, v_emg, stim_min)
            emg_out = {
                "detected": True,
                "channel": res_emg,
                "filter_range_hz": f"10–{hi_emg:g} Hz",
                "mean_rms_uv": mean_rms,
                "atonia_index": atonia_idx,
                "twitch_count": int(twitch_cnt),
                "twitch_density_per_min": twitch_dens,
                "times_min": t_emg,
                "values": v_emg,
                "unit": "µV RMS",
                "stim_delta": stim_d_emg,
            }

    # 3. Respiration
    resp_out: dict[str, Any] = {
        "detected": False,
        "channel": "",
        "message": "No Respiration channel detected",
    }
    if res_resp:
        resp_raw = selected_segment.get_data(picks=[res_resp])[0]
        nyq = 0.5 * sf
        hi_r = min(0.8, nyq - 0.1)
        if hi_r > 0.15 and n_times > int(4.0 * sf):
            sos_r = scipy_signal.butter(3, [0.08, hi_r], btype="bandpass", fs=sf, output="sos")
            resp_f = scipy_signal.sosfiltfilt(sos_r, resp_raw)
            iqr_90_10 = float(np.percentile(resp_f, 90) - np.percentile(resp_f, 10))
            prom_r = max(1e-12, 0.30 * float(np.std(resp_f)), 0.22 * iqr_90_10)
            b_pks, _ = scipy_signal.find_peaks(resp_f, distance=max(1, int(round(1.5 * sf))), prominence=prom_r)
            ibi_s = np.diff(b_pks) / sf if b_pks.size >= 2 else np.empty(0)
            clean_ibi = ibi_s[(ibi_s >= 1.5) & (ibi_s <= 15.0)]
            if clean_ibi.size >= 2:
                br_beats = 60.0 / clean_ibi
                mean_br = round(float(np.mean(br_beats)), 1)
                br_sd = round(float(np.std(clean_ibi, ddof=1)), 2)

                b_times_s = 0.5 * (b_pks[:-1] + b_pks[1:]) / sf
                b_times_clean = b_times_s[(ibi_s >= 1.5) & (ibi_s <= 15.0)]
                bin_w = 10.0
                n_bins = max(1, int(math.ceil(total_dur_sec / bin_w)))
                t_resp: list[float] = []
                v_resp: list[float | None] = []
                for bi in range(n_bins):
                    b0, b1 = bi * bin_w, min(total_dur_sec, (bi + 1) * bin_w)
                    bm = (b_times_clean >= b0) & (b_times_clean < b1)
                    t_resp.append(round(((0.5 * (b0 + b1)) / 60.0) - total_dur_min, 4))
                    v_resp.append(round(float(np.mean(br_beats[bm])), 2) if np.any(bm) else None)
                v_resp_interp = [
                    round(float(x), 2) if pd.notna(x) else None
                    for x in pd.Series(v_resp, dtype="float64").interpolate(limit=2).tolist()
                ]
                stim_d_resp = _compute_stim_delta(t_resp, [x if x is not None else np.nan for x in v_resp_interp], stim_min)
                resp_out = {
                    "detected": True,
                    "channel": res_resp,
                    "n_breaths": int(clean_ibi.size + 1),
                    "mean_br_bpm": mean_br,
                    "br_variability_sd_s": br_sd,
                    "times_min": t_resp,
                    "values": v_resp_interp,
                    "unit": "breaths/min",
                    "stim_delta": stim_d_resp,
                }
            else:
                resp_out["channel"] = res_resp
                resp_out["message"] = f"Too few clean breaths detected on '{res_resp}'."

    row_summary = {
        "Recording": rec_label or "",
        "Awakening": awake_num,
        "Window_Dur_min": round(total_dur_min, 2),
        "ECG_Channel": ecg_out.get("channel") or "None",
        "Mean_HR_BPM": ecg_out.get("mean_hr_bpm"),
        "HRV_RMSSD_ms": ecg_out.get("hrv_rmssd_ms"),
        "HRV_SDNN_ms": ecg_out.get("hrv_sdnn_ms"),
        "EMG_Channel": emg_out.get("channel") or "None",
        "EMG_Mean_RMS_uV": emg_out.get("mean_rms_uv"),
        "REM_Atonia_Index": emg_out.get("atonia_index"),
        "EMG_Twitch_Count": emg_out.get("twitch_count"),
        "EMG_Twitch_Density_per_min": emg_out.get("twitch_density_per_min"),
        "Resp_Channel": resp_out.get("channel") or "None",
        "Mean_Breathing_Rate_bpm": resp_out.get("mean_br_bpm"),
        "Breath_Variability_SD_s": resp_out.get("br_variability_sd_s"),
        "Stimulus_Marker": str(stim_mk.get("desc")) if stim_mk else "None",
        "HR_Delta_BPM": (ecg_out.get("stim_delta") or {}).get("delta"),
        "EMG_RMS_Delta_uV": (emg_out.get("stim_delta") or {}).get("delta"),
        "Resp_Delta_bpm": (resp_out.get("stim_delta") or {}).get("delta"),
    }
    phys_df = pd.DataFrame([row_summary])

    payload = sanitize_json_value({
        "status": "ok",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "available_channels": all_chs,
        "total_dur_min": round(total_dur_min, 4),
        "ecg": ecg_out,
        "emg": emg_out,
        "resp": resp_out,
        "stim_marker": {
            "name": str(stim_mk.get("desc")),
            "time_min": round(float(stim_mk["time_min"]), 2),
        } if stim_mk else None,
        "stages": win_stages,
        "markers": win_markers,
        "rejected_intervals": [[round(float(a), 5), round(float(b), 5)] for a, b in rejected_intervals],
        "table": df_to_records(phys_df),
    })
    return payload, phys_df
