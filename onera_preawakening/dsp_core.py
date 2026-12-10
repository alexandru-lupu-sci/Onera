"""Core DSP engines: FIR filtering, preprocessing, Welch PSD, epoch QC, bandpower, and STFT.

Conventions & units:
- MNE ``BaseRaw`` segments and extracted epoch arrays (``eeg_ep``, ``eeg_ptp``,
  ``eeg_step``, ``emg_ptp``) are in **Volts (V)**, whereas artifact thresholds
  (``flat_uv``, ``ptp_uv``, ``emg_uv`` in ``uV``; ``step_uv_ms`` in ``uV/ms``) scale
  internally to Volts.
- :func:`compute_welch_psd_mt` returns ``(freqs_hz, psd)`` in ``input_unit**2/Hz``
  (``V**2/Hz`` for MNE data); :func:`compute_clean_psd_bundle` scales by ``1e12`` so
  ``bundle["psd_uv"]`` has shape ``(n_clean, n_eeg, n_freqs)`` in **uV**2/Hz**.
- Bandpower tables emit **%** (``0-100``) when ``is_relative=True`` or **uV**2** when
  ``False``; PSD curves and STFT spectrograms use **dB** re ``1 uV**2/Hz``.
- ``segment_idx`` is 0-based; report columns and subtitles use 1-based ``segment_idx + 1``.
"""

from __future__ import annotations

import base64
from collections import OrderedDict
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
import copy
import os
from pathlib import Path
from typing import Any, Callable

import mne
import numpy as np
import pandas as pd
from scipy import signal as scipy_signal
import yasa

from onera_common.eeg_shared import classify_sleep_channels, read_raw_eeg, safe_get_raw_data

from .core import DEFAULT_REF_CANDIDATES, classify_eeg_region, filter_valid_bands, get_worker_count, sanitize_json_value
from .io_markers import get_raw_marker_offset_sec


def design_composite_fir_kernel(
    sfreq: float,
    l_freq: float | None,
    h_freq: float | None,
    notch_freq: float | None,
) -> np.ndarray | None:
    """Design a single odd-length linear-phase FIR kernel combining bandpass and harmonic notches.

    All frequency inputs are in Hz (``None`` or ``<= 0`` disables an edge/notch). Time-domain
    convolution (frequency-domain product) fuses bandpass and fundamental/harmonic notch
    filters (width ``f/200``, ``1.0 Hz`` transition); returns ``None`` if no filter is active.
    """
    sf = float(sfreq)
    nyq = sf / 2.0
    lf = float(l_freq) if (l_freq is not None and float(l_freq) > 0) else None
    hf = float(h_freq) if (h_freq is not None and float(h_freq) > 0 and float(h_freq) < nyq) else None
    h = None
    if lf is not None or hf is not None:
        h = mne.filter.create_filter(None, sf, lf, hf, fir_design="firwin", verbose="ERROR")

    nf = float(notch_freq) if (notch_freq is not None and float(notch_freq) > 0) else 0.0
    if nf > 0:
        notches = np.arange(nf, nyq, nf)
        if len(notches) > 0:
            nw = notches / 200.0
            tb = 1.0
            lf_n = notches + nw / 2.0 + tb / 2.0
            hf_n = notches - nw / 2.0 - tb / 2.0
            valid = (lf_n + tb / 2.0 < nyq) & (hf_n - tb / 2.0 > 0)
            if np.any(valid):
                # In mne.filter.create_filter, passing l_freq > h_freq specifies band-stop (notch) bands.
                h_notch = mne.filter.create_filter(
                    None,
                    sf,
                    l_freq=lf_n[valid],
                    h_freq=hf_n[valid],
                    l_trans_bandwidth=tb / 2.0,
                    h_trans_bandwidth=tb / 2.0,
                    fir_design="firwin",
                    verbose="ERROR",
                )
                h = h_notch if h is None else scipy_signal.oaconvolve(h, h_notch)
    return h


def apply_fir_oaconvolve_mt(
    data_2d: np.ndarray,
    kernel: np.ndarray | None,
    sfreq: float,
    l_freq: float | None = None,
    h_freq: float | None = None,
    notch_freq: float = 0.0,
) -> np.ndarray:
    """Apply zero-phase reflect-padded FFT FIR filtering across ``(n_ch, n_times)`` data.

    Multithreads across channels when ``n_ch >= 4``; falls back to sequential MNE
    ``filter_data``/``notch_filter`` (with ``l_freq``/``h_freq``/``notch_freq`` in Hz) when
    ``kernel is None`` or ``n_times < len(kernel)``.
    """
    if data_2d.shape[0] == 0:
        return data_2d.copy()
    sf = float(sfreq)
    if kernel is not None and data_2d.shape[1] >= len(kernel):
        pad = len(kernel) - 1
        half = pad // 2
        n_t = data_2d.shape[1]

        def _run_chunk(xc: np.ndarray) -> np.ndarray:
            xp = np.pad(xc, ((0, 0), (pad, pad)), mode="reflect")
            y = scipy_signal.oaconvolve(xp, kernel[None, :], mode="valid", axes=-1)
            # Offset by (pad - half) to center the symmetric odd FIR kernel for exact zero phase.
            start = pad - half
            return y[:, start:start + n_t]

        nw = min(get_worker_count(), data_2d.shape[0])
        if nw > 1 and data_2d.shape[0] >= 4:
            chunks = np.array_split(data_2d, nw, axis=0)
            with ThreadPoolExecutor(max_workers=nw) as ex:
                return np.vstack(list(ex.map(_run_chunk, chunks)))
        return _run_chunk(data_2d)

    out = np.array(data_2d, dtype=np.float64, copy=True)
    nyq = sf / 2.0
    lf = float(l_freq) if (l_freq is not None and float(l_freq) > 0) else None
    hf = float(h_freq) if (h_freq is not None and float(h_freq) > 0 and float(h_freq) < nyq) else None
    if lf is not None or hf is not None:
        out = mne.filter.filter_data(out, sf, lf, hf, fir_design="firwin", verbose="ERROR")
    nf = float(notch_freq) if (notch_freq is not None and float(notch_freq) > 0) else 0.0
    if nf > 0:
        notches = np.arange(nf, nyq, nf)
        # Drop harmonics whose stop+transition edges touch Nyquist to prevent MNE ValueError.
        notches = notches[notches + (notches / 400.0) + 1.0 < nyq]
        if len(notches) > 0:
            out = mne.filter.notch_filter(out, sf, notches, verbose="ERROR")
    return out


def compute_welch_psd_mt(
    data: np.ndarray,
    sfreq: float,
    nperseg: int,
    noverlap: int,
    fmin: float = 0.0,
    fmax: float | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute multithreaded Hamming-window Welch density PSD along axis ``-1``.

    Accepts 2D ``(C, T)`` or 3D ``(E, C, T)`` arrays (multithreaded along axis ``0`` for
    ``>= 4`` items), clamps ``nperseg``/``noverlap``, filters ``[fmin, fmax]`` Hz, and
    returns ``(freqs_hz, psd_density)`` in ``input_unit**2/Hz``.
    """
    nperseg_i = max(2, min(int(nperseg), int(data.shape[-1])))
    noverlap_i = min(int(noverlap), nperseg_i - 1)
    n_items = data.shape[0]
    nw = min(get_worker_count(), n_items)
    if nw > 1 and n_items >= 4:
        chunks = np.array_split(data, nw, axis=0)

        def _run_w(chunk: np.ndarray):
            return scipy_signal.welch(
                chunk, fs=sfreq, window="hamming", nperseg=nperseg_i, noverlap=noverlap_i, axis=-1
            )

        with ThreadPoolExecutor(max_workers=nw) as ex:
            res = list(ex.map(_run_w, chunks))
        freqs = res[0][0]
        psd = np.concatenate([r[1] for r in res], axis=0)
    else:
        freqs, psd = scipy_signal.welch(
            data, fs=sfreq, window="hamming", nperseg=nperseg_i, noverlap=noverlap_i, axis=-1
        )
    mask = freqs >= float(fmin)
    if fmax is not None:
        mask = mask & (freqs <= float(fmax))
    return freqs[mask], psd[..., mask]


def _is_leg_emg_channel(ch_name: str) -> bool:
    """Identify tibial/leg EMG leads so limb movements do not reject scalp EEG epochs."""
    u = str(ch_name or "").upper()
    return any(k in u for k in ("TIB", "LEG"))


def extract_epoch_metrics(
    seg_raw: mne.io.BaseRaw,
    ep_dur_sec: float,
    *,
    return_epochs: bool = True,
):
    """Contiguous non-overlapping epoch extraction and per-epoch PTP/step feature extraction.

    Drops any trailing partial epoch, excludes tibial/leg EMG leads from ``emg_picks``,
    and propagates ``seg_raw._onera_nonfin_mask`` (from un-interpolated NaN/Inf samples)
    as ``NaN`` in metric arrays for QC rejection. All amplitude/step arrays are in Volts
    (and Volts/sample). When ``return_epochs=False``, skips allocating the 3D ``eeg_ep``
    array and returns ``None`` in its slot.

    Returns:
        7-tuple ``(eeg_ep (E, C_eeg, T_ep) or None, eeg_ptp (E, C_eeg), eeg_step (E, C_eeg),
        emg_ptp (E, C_emg), eeg_picks, emg_picks, ep_samps)``.
    """
    sf = float(seg_raw.info["sfreq"])
    eeg_picks = mne.pick_types(seg_raw.info, eeg=True)
    emg_picks = np.array(
        [
            p
            for p in mne.pick_types(seg_raw.info, emg=True)
            if not _is_leg_emg_channel(seg_raw.ch_names[p])
        ],
        dtype=int,
    )
    ep_samps = int(round(float(ep_dur_sec) * sf))
    n_times = int(seg_raw.n_times)
    n_ep = (n_times // ep_samps) if ep_samps >= 2 else 0
    n_used = n_ep * ep_samps

    if n_ep == 0:
        return (
            np.empty((0, len(eeg_picks), 0), dtype=np.float64) if return_epochs else None,
            np.empty((0, len(eeg_picks)), dtype=np.float64),
            np.empty((0, len(eeg_picks)), dtype=np.float64),
            np.empty((0, len(emg_picks)), dtype=np.float64),
            eeg_picks,
            emg_picks,
            ep_samps,
        )

    raw_data = getattr(seg_raw, "_data", None)
    if raw_data is None:
        raw_data = seg_raw.get_data()
    raw_nonfin = getattr(seg_raw, "_onera_nonfin_mask", None)
    if len(eeg_picks) > 0:
        n_eeg = len(eeg_picks)
        eeg_ep = np.empty((n_ep, n_eeg, ep_samps), dtype=np.float64) if return_epochs else None
        eeg_ptp = np.empty((n_ep, n_eeg), dtype=np.float64)
        eeg_step = np.empty((n_ep, n_eeg), dtype=np.float64)
        for ci, p in enumerate(eeg_picks):
            ch_ep = raw_data[int(p), :n_used].reshape(n_ep, ep_samps)
            if eeg_ep is not None:
                eeg_ep[:, ci, :] = ch_ep
            eeg_ptp[:, ci] = np.ptp(ch_ep, axis=1)
            eeg_step[:, ci] = np.max(np.abs(np.diff(ch_ep, axis=1)), axis=1)
        if raw_nonfin is not None and raw_nonfin.shape[0] == raw_data.shape[0] and raw_nonfin.shape[1] >= n_used:
            nf_eeg = raw_nonfin[eeg_picks, :n_used].reshape(n_eeg, n_ep, ep_samps).transpose(1, 0, 2)
            nf_ep_eeg = np.any(nf_eeg, axis=2)
            eeg_ptp[nf_ep_eeg] = np.nan
            eeg_step[nf_ep_eeg] = np.nan
    else:
        eeg_ep = np.empty((n_ep, 0, ep_samps), dtype=np.float64) if return_epochs else None
        eeg_ptp = np.empty((n_ep, 0), dtype=np.float64)
        eeg_step = np.empty((n_ep, 0), dtype=np.float64)

    if len(emg_picks) > 0:
        emg_ep = raw_data[emg_picks, :n_used].reshape(len(emg_picks), n_ep, ep_samps).transpose(1, 0, 2)
        emg_ptp = np.ptp(emg_ep, axis=2)
        if raw_nonfin is not None and raw_nonfin.shape[0] == raw_data.shape[0] and raw_nonfin.shape[1] >= n_used:
            nf_emg = raw_nonfin[emg_picks, :n_used].reshape(len(emg_picks), n_ep, ep_samps).transpose(1, 0, 2)
            emg_ptp[np.any(nf_emg, axis=2)] = np.nan
    else:
        emg_ptp = np.empty((n_ep, 0), dtype=np.float64)

    return eeg_ep, eeg_ptp, eeg_step, emg_ptp, eeg_picks, emg_picks, ep_samps


ARTIFACT_CRITERIA_SPECS: tuple[tuple[str, str, str, str, str, float], ...] = (
    # (short_id, enabled_key, thresh_key, thresh_label, disabled_label, default_thresh)
    ("flat", "flat_enabled", "flat_uv", "Flat", "Flatline", 0.5),
    ("ptp", "ptp_enabled", "ptp_uv", "PTP", "EEG PTP", 400.0),
    ("step", "step_enabled", "step_uv_ms", "Step", "Step", 50.0),
    ("emg", "emg_enabled", "emg_uv", "EMG", "EMG", 100.0),
)


def normalize_artifact_config(cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    """Return normalized artifact config dict with float thresholds and boolean ``*_enabled`` flags."""
    src = cfg or {}
    out: dict[str, Any] = {}
    for _, en_k, val_k, _, _, default_v in ARTIFACT_CRITERIA_SPECS:
        raw_v = src.get(val_k, default_v)
        out[val_k] = float(default_v if raw_v is None else raw_v)
        out[en_k] = bool(src.get(en_k, True)) if src.get(en_k) is not None else True
    return out


def get_disabled_artifact_criteria(cfg: dict[str, Any] | None = None) -> tuple[str, ...]:
    """Return sorted short IDs of disabled artifact criteria (e.g. ``("emg",)``)."""
    norm = normalize_artifact_config(cfg)
    return tuple(sorted(
        short_id
        for short_id, en_k, _, _, _, _ in ARTIFACT_CRITERIA_SPECS
        if not norm[en_k]
    ))


def format_disabled_criteria_audit(cfg: dict[str, Any] | None = None, *, suffix: str = "") -> str:
    """Format ``" · "``-joined audit string for disabled criteria (e.g. ``"EMG: Disabled"``)."""
    norm = normalize_artifact_config(cfg)
    parts = [
        f"{dis_lbl}: Disabled{suffix}"
        for _, en_k, _, _, dis_lbl, _ in ARTIFACT_CRITERIA_SPECS
        if not norm[en_k]
    ]
    return " · ".join(parts)


def evaluate_artifact_masks(
    eeg_ptp: np.ndarray,
    eeg_step: np.ndarray,
    emg_ptp: np.ndarray,
    sfreq: float,
    flat_uv: float,
    ptp_uv: float,
    step_uv_ms: float,
    emg_uv: float,
    *,
    flat_enabled: bool = True,
    ptp_enabled: bool = True,
    step_enabled: bool = True,
    emg_enabled: bool = True,
):
    """Vectorized 4-criterion artifact QC in exclusive priority order.

    Inputs ``eeg_ptp``, ``eeg_step``, ``emg_ptp`` are ``(E, C)`` in Volts (or V/sample);
    thresholds are ``flat_uv``, ``ptp_uv``, ``emg_uv`` in uV and ``step_uv_ms`` in uV/ms.
    Individual criteria can be skipped via ``*_enabled=False`` flags, while
    non-finite EEG/EMG samples are always rejected unconditionally.
    Rejects epochs by exclusive priority: Flatline -> PTP (incl. non-finite EEG) ->
    Voltage Step -> EMG Activity (incl. non-finite EMG). ``chan_fail_counts`` records
    non-exclusive total failures whereas ``criterion_chan_counts`` aligns with the
    exclusive ``drop_counts`` buckets.

    Returns:
        6-tuple ``(valid_idx, rej_mask, drop_counts, chan_fail_counts,
        emg_fail_counts, criterion_chan_counts)``.
    """
    n_ep = eeg_ptp.shape[0] if eeg_ptp.ndim == 2 else (emg_ptp.shape[0] if emg_ptp.ndim == 2 else 0)
    n_eeg = eeg_ptp.shape[1] if eeg_ptp.ndim == 2 else 0
    n_emg = emg_ptp.shape[1] if emg_ptp.ndim == 2 else 0
    empty_counts = {
        "Retained (Clean)": 0,
        "Min Amplitude (Flatline)": 0,
        "Max Amplitude (PTP)": 0,
        "Voltage Step": 0,
        "EMG Activity": 0,
    }
    empty_chan_breakdown = {
        "Min Amplitude (Flatline)": np.zeros(n_eeg, dtype=int),
        "Max Amplitude (PTP)": np.zeros(n_eeg, dtype=int),
        "Voltage Step": np.zeros(n_eeg, dtype=int),
        "EMG Activity": np.zeros(n_emg, dtype=int),
    }
    if n_ep == 0:
        return (
            np.empty(0, dtype=int),
            np.empty(0, dtype=bool),
            empty_counts,
            np.zeros(n_eeg, dtype=int),
            np.zeros(n_emg, dtype=int),
            empty_chan_breakdown,
        )

    flat_lim = float(flat_uv) * 1e-6
    ptp_lim = float(ptp_uv) * 1e-6
    # Convert uV/ms slope threshold into Volts per sample (dt_ms = 1000 / sfreq).
    step_lim = float(step_uv_ms) * (1000.0 / float(sfreq)) * 1e-6
    emg_lim = float(emg_uv) * 1e-6

    if n_eeg > 0:
        nonfin_eeg = (~np.isfinite(eeg_ptp)) | (~np.isfinite(eeg_step))
        flat_m = (np.isfinite(eeg_ptp) & (eeg_ptp < flat_lim)) if flat_enabled else np.zeros((n_ep, n_eeg), dtype=bool)
        ptp_m = (
            (np.isfinite(eeg_ptp) & (eeg_ptp > ptp_lim)) if ptp_enabled else np.zeros((n_ep, n_eeg), dtype=bool)
        ) | nonfin_eeg
        step_m = (np.isfinite(eeg_step) & (eeg_step > step_lim)) if step_enabled else np.zeros((n_ep, n_eeg), dtype=bool)
        chan_fail_counts = np.sum(flat_m | ptp_m | step_m, axis=0, dtype=int)
        ep_flat = np.any(flat_m, axis=1) if flat_enabled else np.zeros(n_ep, dtype=bool)
        ep_ptp = np.any(ptp_m, axis=1)
        ep_step = np.any(step_m, axis=1) if step_enabled else np.zeros(n_ep, dtype=bool)
    else:
        chan_fail_counts = np.zeros(0, dtype=int)
        ep_flat = np.zeros(n_ep, dtype=bool)
        ep_ptp = np.zeros(n_ep, dtype=bool)
        ep_step = np.zeros(n_ep, dtype=bool)

    if n_emg > 0:
        nonfin_emg = ~np.isfinite(emg_ptp)
        emg_m = (
            (np.isfinite(emg_ptp) & (emg_ptp > emg_lim)) if emg_enabled else np.zeros((n_ep, n_emg), dtype=bool)
        ) | nonfin_emg
        emg_fail_counts = np.sum(emg_m, axis=0, dtype=int)
        ep_emg = np.any(emg_m, axis=1)
    else:
        emg_fail_counts = np.zeros(0, dtype=int)
        ep_emg = np.zeros(n_ep, dtype=bool)

    r_flat = ep_flat
    r_ptp = (~r_flat) & ep_ptp
    r_step = (~r_flat) & (~r_ptp) & ep_step
    r_emg = (~r_flat) & (~r_ptp) & (~r_step) & ep_emg
    rej_mask = r_flat | r_ptp | r_step | r_emg
    valid_idx = np.flatnonzero(~rej_mask)
    drop_counts = {
        "Retained (Clean)": int(len(valid_idx)),
        "Min Amplitude (Flatline)": int(np.sum(r_flat)),
        "Max Amplitude (PTP)": int(np.sum(r_ptp)),
        "Voltage Step": int(np.sum(r_step)),
        "EMG Activity": int(np.sum(r_emg)),
    }
    # Slice channel counts by exclusive epoch masks so per-channel totals reconcile with drop_counts.
    criterion_chan_counts = {
        "Min Amplitude (Flatline)": np.sum(flat_m[r_flat], axis=0, dtype=int) if (n_eeg > 0 and flat_enabled and np.any(r_flat)) else np.zeros(n_eeg, dtype=int),
        "Max Amplitude (PTP)": np.sum(ptp_m[r_ptp], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_ptp)) else np.zeros(n_eeg, dtype=int),
        "Voltage Step": np.sum(step_m[r_step], axis=0, dtype=int) if (n_eeg > 0 and step_enabled and np.any(r_step)) else np.zeros(n_eeg, dtype=int),
        "EMG Activity": np.sum(emg_m[r_emg], axis=0, dtype=int) if (n_emg > 0 and np.any(r_emg)) else np.zeros(n_emg, dtype=int),
    }
    return valid_idx, rej_mask, drop_counts, chan_fail_counts, emg_fail_counts, criterion_chan_counts


def aggregate_psd_uv(clean_psd_bundle: dict[str, Any], use_median: bool = False) -> np.ndarray:
    """Reduce 3D ``(E, C, F)`` ``psd_uv`` (uV**2/Hz) to 2D ``(C, F)`` and memoize in place on the bundle."""
    cache_key = "psd_agg_median" if use_median else "psd_agg_mean"
    cached = clean_psd_bundle.get(cache_key)
    if cached is not None:
        return cached
    psd_uv = np.asarray(clean_psd_bundle["psd_uv"], dtype=np.float64)
    agg = np.nanmedian(psd_uv, axis=0) if use_median else np.nanmean(psd_uv, axis=0)
    clean_psd_bundle[cache_key] = agg
    return agg


def compute_clean_psd_bundle(
    eeg_ep: np.ndarray,
    valid_idx: np.ndarray,
    sfreq: float,
    ep_samps: int,
    eeg_names: list[str],
    ep_dur: float,
    h_freq: float,
    *,
    clean_ep_mask: np.ndarray | None = None,
) -> dict[str, Any] | None:
    """Compute Welch PSDs on ``eeg_ep[valid_idx]`` (V -> ``uV**2/Hz``) and pack bundle dict.

    Uses a 4 s Hamming window (capped at ``ep_samps``; 50% overlap if ``< ep_samps`` else
    0%) from ``0.5`` to ``min(45.0, h_freq)`` Hz. Does not attach ``"eeg_info"`` (callers
    needing topomaps add it separately). Returns ``None`` if no clean epochs or EEG channels.
    """
    n_clean = int(len(valid_idx))
    if n_clean <= 0 or not eeg_names:
        return None
    w_samps = min(int(round(4.0 * float(sfreq))), int(ep_samps))
    ov_samps = int(w_samps * 0.50) if w_samps < int(ep_samps) else 0
    max_f = min(45.0, float(h_freq) if (h_freq and float(h_freq) > 0) else 45.0)
    freqs_b, psd_v2_b = compute_welch_psd_mt(
        eeg_ep[valid_idx],
        float(sfreq),
        nperseg=w_samps,
        noverlap=ov_samps,
        fmin=0.5,
        fmax=max_f,
    )
    bundle: dict[str, Any] = {
        "psd_uv": psd_v2_b * 1e12,
        "freqs": freqs_b,
        "ch_names": list(eeg_names),
        "ep_start_sec": valid_idx.astype(np.float64) * float(ep_dur),
        "ep_dur": float(ep_dur),
        "n_clean": n_clean,
    }
    if clean_ep_mask is not None:
        bundle["clean_ep_mask"] = clean_ep_mask
    return bundle


def compute_bandpower_table(
    clean_psd_bundle: dict[str, Any] | None,
    selected_bands: list[tuple[float, float, str]],
    is_relative: bool,
    use_median: bool,
    rec_label: str,
    segment_idx: int | None,
    power_norm_label: str,
) -> pd.DataFrame:
    """Compute per-channel YASA bandpower DataFrame (``%`` or ``uV**2``, rounded to 4 decimals).

    Prepends ``Recording``, 1-based ``Awakening`` (``"Unknown"`` if ``segment_idx is None``),
    and ``Metric``.
    """
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
        or not selected_bands
    ):
        return pd.DataFrame()

    freqs = clean_psd_bundle["freqs"]
    valid_bands = filter_valid_bands(selected_bands, freqs)
    if not valid_bands:
        return pd.DataFrame()
    eeg_ch_names = clean_psd_bundle["ch_names"]
    psd_agg = aggregate_psd_uv(clean_psd_bundle, use_median=use_median)

    bp = yasa.bandpower_from_psd(
        psd_agg,
        freqs,
        ch_names=eeg_ch_names,
        bands=valid_bands,
        relative=is_relative,
    )
    if is_relative:
        band_cols = [b[2] for b in valid_bands]
        bp[band_cols] = bp[band_cols] * 100.0

    if "Chan" in bp.columns:
        bp_df = bp.rename(columns={"Chan": "Channel"}).round(4)
    else:
        bp.index.name = "Channel"
        bp_df = bp.reset_index().round(4)

    bp_df.insert(0, "Recording", rec_label or "")
    awake_id = segment_idx + 1 if segment_idx is not None else "Unknown"
    bp_df.insert(1, "Awakening", awake_id)
    bp_df.insert(2, "Metric", power_norm_label)
    return bp_df


def format_batch_bandpower_df(
    psd_bundle: dict[str, Any],
    selected_bands: list[tuple[float, float, str]],
    *,
    is_relative: bool,
    use_median: bool,
    power_norm_label: str,
    aw_num: int,
    ep_dur: float,
    n_clean: int,
    n_total: int,
    include_regional_rows: bool = False,
    qc_flag: str | None = None,
    overrides_applied: str | None = None,
) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Build batch/study bandpower table (plus optional ``Regional Mean`` / ``Global Mean`` rows).

    Prepends ``Awakening`` (1-based ``aw_num``), ``Epoch_Length_s``, ``Clean_Epochs``,
    ``Total_Epochs``, ``Retention_Pct``, ``Metric``, ``Aggregation``, and optional
    ``QC_Flag`` / ``Overrides_Applied``. Returns ``(df_aw, ch_only_df)``.
    """
    freqs_in = psd_bundle["freqs"]
    valid_bands = filter_valid_bands(selected_bands, freqs_in)
    if not valid_bands:
        empty_df = pd.DataFrame()
        return empty_df, empty_df
    psd_agg = aggregate_psd_uv(psd_bundle, use_median=use_median)
    bp = yasa.bandpower_from_psd(
        psd_agg,
        freqs_in,
        ch_names=psd_bundle["ch_names"],
        bands=valid_bands,
        relative=is_relative,
    )
    if is_relative:
        b_cols = [b[2] for b in valid_bands]
        bp[b_cols] = bp[b_cols] * 100.0
    if "Chan" in bp.columns:
        df_aw = bp.rename(columns={"Chan": "Channel"}).round(4)
    else:
        bp.index.name = "Channel"
        df_aw = bp.reset_index().round(4)

    ch_only_df = df_aw.copy()

    if include_regional_rows:
        ch_regions = [classify_eeg_region(c) for c in df_aw["Channel"]]
        df_aw.insert(0, "Row_Type", "Channel")
        df_aw.insert(1, "Region", ch_regions)

        avg_cols = [b[2] for b in valid_bands if b[2] in df_aw.columns]
        if "TotalAbsPow" in df_aw.columns:
            avg_cols.append("TotalAbsPow")

        reg_rows: list[dict[str, Any]] = []
        if avg_cols:
            region_order = ["Frontal", "Central", "Parietal", "Occipital", "Temporal", "Other"]
            present_regions = [reg for reg in region_order if reg in ch_regions]
            for reg in present_regions:
                sub_df = df_aw[df_aw["Region"] == reg]
                if sub_df.empty:
                    continue
                row_d: dict[str, Any] = {
                    "Row_Type": "Regional Mean",
                    "Region": reg,
                    "Channel": f"Region: {reg}",
                }
                for c_num in avg_cols:
                    row_d[c_num] = round(float(sub_df[c_num].mean()), 4)
                if "FreqRes" in df_aw.columns:
                    row_d["FreqRes"] = df_aw["FreqRes"].iloc[0]
                if "Relative" in df_aw.columns:
                    row_d["Relative"] = df_aw["Relative"].iloc[0]
                reg_rows.append(row_d)
            if not df_aw.empty:
                g_row: dict[str, Any] = {
                    "Row_Type": "Regional Mean",
                    "Region": "Global Mean",
                    "Channel": "Region: Global Mean",
                }
                for c_num in avg_cols:
                    g_row[c_num] = round(float(df_aw[c_num].mean()), 4)
                if "FreqRes" in df_aw.columns:
                    g_row["FreqRes"] = df_aw["FreqRes"].iloc[0]
                if "Relative" in df_aw.columns:
                    g_row["Relative"] = df_aw["Relative"].iloc[0]
                reg_rows.append(g_row)

        if reg_rows:
            df_aw = pd.concat([df_aw, pd.DataFrame(reg_rows)], ignore_index=True)

    ret_pct = round(100.0 * n_clean / max(1, n_total), 1)
    if overrides_applied is not None:
        df_aw.insert(0, "Overrides_Applied", overrides_applied or "None")
    if qc_flag is not None:
        df_aw.insert(0, "QC_Flag", qc_flag)
    df_aw.insert(0, "Aggregation", "Median" if use_median else "Mean")
    df_aw.insert(0, "Metric", power_norm_label)
    df_aw.insert(0, "Retention_Pct", ret_pct)
    df_aw.insert(0, "Total_Epochs", n_total)
    df_aw.insert(0, "Clean_Epochs", n_clean)
    df_aw.insert(0, "Epoch_Length_s", ep_dur)
    df_aw.insert(0, "Awakening", aw_num)
    return df_aw, ch_only_df


def compute_psd_curve_summary(
    psd_ep_uv: np.ndarray | None,
    freqs: np.ndarray | None,
    use_median: bool = False,
) -> dict[str, Any] | None:
    """Convert 3D ``(E, C, F)`` or 2D ``(C, F)`` ``uV**2/Hz`` PSD to dB (re ``1 uV**2/Hz``) and summarize across channels.

    Returns JSON-safe ``{freqs, mean_db, std_db, n_channels}`` using population SD
    (``ddof=0``), or ``None`` if empty.
    """
    if psd_ep_uv is None or freqs is None or len(freqs) == 0 or psd_ep_uv.shape[0] == 0:
        return None
    if psd_ep_uv.ndim == 3:
        agg = np.median(psd_ep_uv, axis=0) if use_median else np.mean(psd_ep_uv, axis=0)
    else:
        agg = psd_ep_uv
    ch_db = 10.0 * np.log10(np.maximum(agg, 1e-12))
    m_db = np.mean(ch_db, axis=0)
    s_db = np.std(ch_db, axis=0) if ch_db.shape[0] > 1 else np.zeros_like(m_db)
    return sanitize_json_value({
        "freqs": np.round(freqs, 4).tolist(),
        "mean_db": np.round(m_db, 4).tolist(),
        "std_db": np.round(s_db, 4).tolist(),
        "n_channels": int(ch_db.shape[0]),
    })


def compute_stft_spectrogram(
    selected_segment: mne.io.BaseRaw | None,
    selected_chans: list[str],
    win_sec: float,
    fmax: float,
    awakenings: pd.DataFrame,
    segment_idx: int | None,
    df_markers: pd.DataFrame,
    event_markers: list[str],
    fs: float,
    recording_label: str,
) -> dict[str, Any]:
    """Compute power-averaged Hamming STFT spectrogram (87.5% overlap, density, dB re ``1 uV**2/Hz``).

    Clips power to 5th–95th percentiles, subsamples columns to 1600 when ``> 1800``, and
    returns Base64 row-major ``(n_freq, n_time)`` ``uint8`` matrix in relative minutes
    ``[-total_dur_min, 0.0]``. Note ``selected_segment.info["sfreq"]`` drives the STFT
    while ``fs`` is the marker timeline rate (Hz) used to place event overlays.
    """
    if not selected_chans or selected_segment is None:
        return {"status": "empty", "message": "Please select at least one EEG channel."}

    valid_picks = [ch for ch in selected_chans if ch in selected_segment.ch_names]
    if not valid_picks:
        return {"status": "empty", "message": "Selected channels not found in recording."}

    data_nd_uv = selected_segment.get_data(picks=valid_picks) * 1e6
    actual_sfreq = float(selected_segment.info["sfreq"])
    nperseg = max(2, min(int(round(float(win_sec) * actual_sfreq)), int(data_nd_uv.shape[1])))
    noverlap = min(int(round(nperseg * 0.875)), max(0, nperseg - 1))

    if data_nd_uv.shape[0] > 1:
        def _run_spec(row: np.ndarray):
            return scipy_signal.spectrogram(
                row,
                fs=actual_sfreq,
                window="hamming",
                nperseg=nperseg,
                noverlap=noverlap,
                scaling="density",
            )

        with ThreadPoolExecutor(max_workers=min(data_nd_uv.shape[0], 8)) as ex:
            spec_res = list(ex.map(_run_spec, data_nd_uv))
        freqs, times, _ = spec_res[0]
        sxx_mean = np.mean(np.stack([r[2] for r in spec_res]), axis=0)
    else:
        freqs, times, sxx_mean = scipy_signal.spectrogram(
            data_nd_uv[0],
            fs=actual_sfreq,
            window="hamming",
            nperseg=nperseg,
            noverlap=noverlap,
            scaling="density",
        )

    freq_mask = (freqs >= 0.5) & (freqs <= float(fmax))
    freqs_plot = freqs[freq_mask]
    sxx_plot = sxx_mean[freq_mask, :]
    if sxx_plot.size == 0 or len(times) == 0:
        return {"status": "empty", "message": "Insufficient samples for STFT spectrogram."}

    sxx_db = 10.0 * np.log10(np.maximum(sxx_plot, 1e-12))
    vmin, vmax = np.percentile(sxx_db, [5, 95])
    if not np.isfinite(vmin) or not np.isfinite(vmax) or vmax <= vmin:
        vmin = float(np.nanmin(sxx_db)) if np.isfinite(np.nanmin(sxx_db)) else 0.0
        vmax = vmin + 1.0
    sxx_clipped = np.clip(sxx_db, vmin, vmax)

    total_dur_min = float(selected_segment.times[-1]) / 60.0
    times_rel_mins = (times / 60.0) - total_dur_min

    if sxx_clipped.shape[1] > 1800:
        step_idx = np.linspace(0, sxx_clipped.shape[1] - 1, 1600, dtype=int)
        sxx_clipped = sxx_clipped[:, step_idx]
        times_rel_mins = times_rel_mins[step_idx]

    norm = (sxx_clipped - vmin) / max(1e-9, float(vmax - vmin))
    u8 = np.clip(np.round(norm * 255.0), 0, 255).astype(np.uint8)
    matrix_b64 = base64.b64encode(np.ascontiguousarray(u8).tobytes()).decode("ascii")

    events_out: list[dict[str, Any]] = []
    if not awakenings.empty and segment_idx is not None and not df_markers.empty and event_markers:
        fs_tfr = float(fs)
        awake_pos = float(awakenings.iloc[segment_idx]["Position"])
        min_ev_pos = awake_pos - (total_dur_min * 60.0 * fs_tfr)
        active_ev = df_markers[
            (df_markers["Description"].isin(event_markers)) &
            (df_markers["Position"] >= min_ev_pos) &
            (df_markers["Position"] <= awake_pos)
        ]
        for _, ev_row in active_ev.iterrows():
            ev_rel_min = (float(ev_row["Position"]) - awake_pos) / fs_tfr / 60.0
            if -total_dur_min <= ev_rel_min <= 0.0:
                events_out.append({
                    "time_min": round(ev_rel_min, 4),
                    "label": str(ev_row["Description"]),
                })

    chan_label = "+".join(valid_picks) if len(valid_picks) <= 4 else f"Mean of {len(valid_picks)} EEG channels"
    awake_num = (segment_idx + 1) if segment_idx is not None else 0

    return sanitize_json_value({
        "status": "ok",
        "title": f"Pre-Awakening Spectrogram ({chan_label})",
        "subtitle": f"Recording: {recording_label or ''} | Awakening #{awake_num}",
        "n_freq": int(u8.shape[0]),
        "n_time": int(u8.shape[1]),
        "freqs": np.round(freqs_plot, 4).tolist(),
        "times_min": np.round(times_rel_mins, 5).tolist(),
        "t_min": float(times_rel_mins[0]),
        "t_max": float(times_rel_mins[-1]),
        "f_min": float(freqs_plot[0]),
        "f_max": float(freqs_plot[-1]),
        "vmin": round(float(vmin), 3),
        "vmax": round(float(vmax), 3),
        "matrix_u8_b64": matrix_b64,
        "events": events_out,
    })


def normalize_filter_freqs(l_freq: Any, h_freq: Any, notch_freq: Any) -> tuple[float, float, float]:
    """Canonicalize ``(l_freq, h_freq, notch_freq)`` matching preprocessing defaults."""
    l_val = float(l_freq) if (l_freq is not None and float(l_freq) > 0) else 0.0
    h_val = float(h_freq) if (h_freq is not None and float(h_freq) > 0) else 45.0
    n_val = float(notch_freq) if (notch_freq is not None and float(notch_freq) > 0) else 0.0
    return (l_val, h_val, n_val)


def resolve_effective_marker_fs(
    detected_fs: float | None,
    rec_override: dict[str, Any] | None = None,
    global_cfg: dict[str, Any] | None = None,
) -> float:
    """Resolve effective marker/sampling rate using ``override -> detected -> global -> 500 Hz``."""
    ov = rec_override or {}
    if ov.get("fs") is not None and float(ov["fs"]) > 0:
        return float(ov["fs"])
    if detected_fs is not None and float(detected_fs) > 0:
        return float(detected_fs)
    g_fs = (global_cfg or {}).get("fs", 500.0)
    return float(g_fs) if (g_fs is not None and float(g_fs) > 0) else 500.0


def resolve_effective_preprocess_channels(
    ch_names: Sequence[str],
    bad_channels: Sequence[str] | None,
    interp_channels: Sequence[str] | None,
    ref_channels: Sequence[str] | None,
    *,
    fallback_default_refs: bool = False,
) -> tuple[list[str], list[int], list[str], list[str], list[str]]:
    """Resolve dropped bads, kept channel indices/names, canonical interp targets, and effective refs."""
    bads_set = set(bad_channels or ())
    bads_to_drop = [ch for ch in ch_names if ch in bads_set]
    keep_idx = [i for i, ch in enumerate(ch_names) if ch not in bads_set]
    keep_names = [ch_names[i] for i in keep_idx]
    interp_req_set = {ch for ch in (interp_channels or ()) if ch in keep_names}
    interp_requested = [ch for ch in keep_names if ch in interp_req_set]
    raw_refs = list(ref_channels or ())
    eff_refs = [ch for ch in raw_refs if ch in keep_names and ch not in interp_req_set]
    if fallback_default_refs and raw_refs and not eff_refs:
        eff_refs = [
            ch for ch in DEFAULT_REF_CANDIDATES
            if ch in keep_names and ch not in interp_req_set
        ][:2]
    return bads_to_drop, keep_idx, keep_names, interp_requested, eff_refs


def resolve_study_preprocess_config(
    ch_names: Sequence[str],
    global_prep_cfg: dict[str, Any] | None,
    rec_override: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute canonical per-recording preprocessing config shared by Batch Study and drill-down."""
    g_prep = global_prep_cfg or {}
    ov = rec_override or {}
    raw_bads = list(ov.get("bad_channels", g_prep.get("bad_channels", [])) or ())
    raw_interps = list(ov.get("interp_channels", g_prep.get("interp_channels", [])) or ())
    raw_refs = list(ov.get("ref_channels", g_prep.get("ref_channels", [])) or ())
    bads_to_drop, _, _, interp_requested, eff_refs = resolve_effective_preprocess_channels(
        ch_names,
        raw_bads,
        raw_interps,
        raw_refs,
        fallback_default_refs=True,
    )
    l_val, h_val, n_val = normalize_filter_freqs(
        ov.get("l_freq", g_prep.get("l_freq", 0.3)),
        ov.get("h_freq", g_prep.get("h_freq", 45.0)),
        ov.get("notch_freq", g_prep.get("notch_freq", 50.0)),
    )
    return {
        "ref_channels": list(eff_refs),
        "bad_channels": list(bads_to_drop),
        "interp_channels": list(interp_requested),
        "l_freq": l_val,
        "h_freq": h_val,
        "notch_freq": n_val,
    }


def _resolve_companion_data_file(raw_path: Path) -> Path | None:
    """Resolve companion binary data file for BrainVision ``.vhdr`` or EEGLAB ``.set``."""
    sfx = raw_path.suffix.lower()
    if sfx == ".vhdr":
        try:
            with open(raw_path, "r", encoding="utf-8", errors="ignore") as fh:
                for _ in range(30):
                    line = fh.readline()
                    if not line:
                        break
                    ls = line.strip()
                    if ls.lower().startswith("datafile="):
                        dval = ls.split("=", 1)[1].strip()
                        if dval:
                            for cand in (raw_path.parent / dval, raw_path.parent / Path(dval).name):
                                if cand.is_file():
                                    return cand
        except OSError:
            pass
        fallback = raw_path.with_suffix(".eeg")
        return fallback if fallback.is_file() else None
    if sfx == ".set":
        fdt = raw_path.with_suffix(".fdt")
        return fdt if fdt.is_file() else None
    return None


def _stat_fingerprint(path: Path) -> tuple[str, int, int]:
    """Return ``(normalized_resolved_path, size_bytes, mtime_ns)`` for ``path``."""
    st = path.stat()
    norm = os.path.normcase(str(path.resolve()))
    return (norm, int(st.st_size), int(st.st_mtime_ns))


def build_file_fingerprint(
    path: Path | str | None,
    *,
    include_companion: bool = False,
) -> tuple[Any, ...] | None:
    """Return stat fingerprint for ``path`` (and optional companion ``.eeg``/``.fdt`` binary)."""
    if path is None:
        return None
    p = Path(path)
    primary = _stat_fingerprint(p)
    if not include_companion:
        return primary
    comp = _resolve_companion_data_file(p)
    comp_fp = _stat_fingerprint(comp) if comp is not None else None
    return (primary, comp_fp)


def build_preprocess_cache_key(
    *,
    raw_path: Path | str,
    marker_path: Path | str | None,
    raw_vmrk_path: Path | str | None,
    ch_names: Sequence[str],
    awake_marker: str,
    window_min: float,
    marker_fs: float,
    snap_to_wake: bool,
    snap_wake_tol_sec: float,
    awakenings: pd.DataFrame,
    bad_channels: Sequence[str] | None,
    interp_channels: Sequence[str] | None,
    ref_channels: Sequence[str] | None,
    fallback_default_refs: bool,
    l_freq: float | None,
    h_freq: float | None,
    notch_freq: float | None,
    disabled_artifact_criteria: Sequence[str] | None = None,
) -> tuple[Any, ...] | None:
    """Build strict cache key binding raw/marker file identities, targeting, and preprocessing config.

    Returns ``None`` if any required file cannot be ``stat()``'d so missing/unreadable files
    never store or match stale cache entries.
    """
    try:
        raw_fp = build_file_fingerprint(raw_path, include_companion=True)
        marker_fp = build_file_fingerprint(marker_path) if marker_path is not None else None
        vmrk_fp = build_file_fingerprint(raw_vmrk_path) if raw_vmrk_path is not None else None
    except OSError:
        return None

    bads_to_drop, _, keep_names, interp_requested, eff_refs = resolve_effective_preprocess_channels(
        ch_names,
        bad_channels,
        interp_channels,
        ref_channels,
        fallback_default_refs=fallback_default_refs,
    )
    eff_ref_set = set(eff_refs)
    eff_refs_key = tuple(ch for ch in keep_names if ch in eff_ref_set)

    if awakenings is not None and not awakenings.empty and "Position" in awakenings.columns:
        aw_positions = tuple(round(float(p), 4) for p in awakenings["Position"].tolist())
    else:
        aw_positions = ()

    l_key = round(float(l_freq), 6) if (l_freq is not None and float(l_freq) > 0) else 0.0
    h_key = round(float(h_freq), 6) if (h_freq is not None and float(h_freq) > 0) else 0.0
    n_key = round(float(notch_freq), 6) if (notch_freq is not None and float(notch_freq) > 0) else 0.0
    snap_on = bool(snap_to_wake)
    snap_tol_key = round(float(snap_wake_tol_sec), 6) if snap_on else 0.0
    disabled_key = tuple(sorted({
        str(c).strip().lower()
        for c in (disabled_artifact_criteria or ())
        if str(c).strip()
    }))

    return (
        raw_fp,
        marker_fp,
        vmrk_fp,
        tuple(ch_names),
        str(awake_marker or ""),
        round(float(window_min), 6),
        round(float(marker_fs), 6),
        snap_on,
        snap_tol_key,
        aw_positions,
        tuple(bads_to_drop),
        tuple(interp_requested),
        eff_refs_key,
        l_key,
        h_key,
        n_key,
        disabled_key,
    )


def estimate_preprocess_result_bytes(prep_res: dict[str, Any]) -> int:
    """Estimate compact ``float32`` RAM footprint (bytes) of cached segments, masks, and metrics."""
    total = 0
    for seg in prep_res.get("segments") or ():
        n_ch = len(getattr(seg, "ch_names", ()))
        n_t = int(getattr(seg, "n_times", 0))
        data = getattr(seg, "_data", None)
        if data is not None and hasattr(data, "shape"):
            total += int(data.shape[0] * data.shape[1] * 4)
        else:
            total += int(n_ch * n_t * 4)
        nf_mask = getattr(seg, "_onera_nonfin_mask", None)
        if nf_mask is not None and hasattr(nf_mask, "nbytes"):
            total += int(nf_mask.nbytes)
    for ep_list in (prep_res.get("epoch_metrics_by_len") or {}).values():
        for eeg_ptp, eeg_step, emg_ptp, _ in ep_list:
            total += int(
                getattr(eeg_ptp, "nbytes", 0)
                + getattr(eeg_step, "nbytes", 0)
                + getattr(emg_ptp, "nbytes", 0)
            )
    return total


def _pack_prep_result_entry(prep_res: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    """Compact segments into contiguous ``float32`` arrays + copied metadata and epoch metrics."""
    packed_segs: list[tuple[np.ndarray, Any, np.ndarray | None]] = []
    nbytes = 0
    for seg in prep_res.get("segments") or ():
        raw_arr = getattr(seg, "_data", None)
        if raw_arr is None:
            raw_arr = seg.get_data()
        arr_f32 = np.ascontiguousarray(raw_arr, dtype=np.float32)
        nf_mask = getattr(seg, "_onera_nonfin_mask", None)
        nf_copy = np.ascontiguousarray(nf_mask, dtype=bool) if nf_mask is not None else None
        nbytes += int(arr_f32.nbytes + (nf_copy.nbytes if nf_copy is not None else 0))
        packed_segs.append((arr_f32, seg.info.copy(), nf_copy))

    packed_metrics: dict[float, list[tuple[np.ndarray, np.ndarray, np.ndarray, float]]] = {}
    for ep_k, aw_list in (prep_res.get("epoch_metrics_by_len") or {}).items():
        copied_list: list[tuple[np.ndarray, np.ndarray, np.ndarray, float]] = []
        for eeg_ptp, eeg_step, emg_ptp, sf in aw_list:
            p_cp = np.array(eeg_ptp, dtype=np.float64, copy=True)
            s_cp = np.array(eeg_step, dtype=np.float64, copy=True)
            e_cp = np.array(emg_ptp, dtype=np.float64, copy=True)
            nbytes += int(p_cp.nbytes + s_cp.nbytes + e_cp.nbytes)
            copied_list.append((p_cp, s_cp, e_cp, float(sf)))
        packed_metrics[round(float(ep_k), 3)] = copied_list

    return nbytes, {
        "packed_segments": packed_segs,
        "raw_sfreq": prep_res.get("raw_sfreq"),
        "raw_offset_sec": prep_res.get("raw_offset_sec", 0.0),
        "bads_dropped": list(prep_res.get("bads_dropped") or ()),
        "valid_interp_chs": list(prep_res.get("valid_interp_chs") or ()),
        "interp_notices": list(prep_res.get("interp_notices") or ()),
        "ref_channels": list(prep_res.get("ref_channels") or ()),
        "val_psd": copy.deepcopy(prep_res.get("val_psd")),
        "epoch_metrics_by_len": packed_metrics,
    }


def _unpack_prep_result_entry(packed: dict[str, Any], *, cache_hit: bool) -> dict[str, Any]:
    """Rehydrate ``float64`` MNE ``RawArray`` segments and copied metadata from packed LRU entry."""
    segments: list[mne.io.RawArray] = []
    for arr_f32, info_cp, nf_copy in packed.get("packed_segments") or ():
        raw_seg = mne.io.RawArray(arr_f32.astype(np.float64, copy=True), info_cp.copy(), verbose="ERROR")
        if nf_copy is not None:
            raw_seg._onera_nonfin_mask = nf_copy.copy()
        segments.append(raw_seg)

    metrics_out: dict[float, list[tuple[np.ndarray, np.ndarray, np.ndarray, float]]] = {
        ep_k: [(p.copy(), s.copy(), e.copy(), float(sf)) for p, s, e, sf in aw_list]
        for ep_k, aw_list in (packed.get("epoch_metrics_by_len") or {}).items()
    }
    return {
        "segments": segments,
        "raw_sfreq": packed.get("raw_sfreq"),
        "raw_offset_sec": packed.get("raw_offset_sec", 0.0),
        "bads_dropped": list(packed.get("bads_dropped") or ()),
        "valid_interp_chs": list(packed.get("valid_interp_chs") or ()),
        "interp_notices": list(packed.get("interp_notices") or ()),
        "ref_channels": list(packed.get("ref_channels") or ()),
        "cache_hit": cache_hit,
        "val_psd": copy.deepcopy(packed.get("val_psd")),
        "epoch_metrics_by_len": metrics_out,
    }


class PreprocessLRUCache:
    """Bounded in-memory LRU cache storing compact ``float32`` preprocessed awakening bundles."""

    def __init__(self, *, max_entries: int = 8, max_bytes: int = 1024 * 1024 * 1024) -> None:
        """Initialize LRU store capped by both ``max_entries`` and ``max_bytes``."""
        self._max_entries = max(1, int(max_entries))
        self._max_bytes = max(1, int(max_bytes))
        self._entries: OrderedDict[tuple[Any, ...], tuple[int, dict[str, Any]]] = OrderedDict()
        self._total_bytes: int = 0

    @property
    def total_bytes(self) -> int:
        """Return currently retained RAM estimate in bytes."""
        return self._total_bytes

    def __len__(self) -> int:
        return len(self._entries)

    def __contains__(self, key: tuple[Any, ...] | None) -> bool:
        return key is not None and key in self._entries

    def clear(self) -> None:
        """Evict all cached entries and reset byte counter."""
        self._entries.clear()
        self._total_bytes = 0

    def pop(self, key: tuple[Any, ...] | None) -> bool:
        """Remove ``key`` if present and decrement tracked RAM bytes; return True if removed."""
        if key is None or key not in self._entries:
            return False
        old_bytes, _ = self._entries.pop(key)
        self._total_bytes = max(0, self._total_bytes - old_bytes)
        return True

    def get(self, key: tuple[Any, ...] | None) -> dict[str, Any] | None:
        """Rehydrate cloned ``float64`` result with ``cache_hit=True`` and promote to MRU."""
        if key is None or key not in self._entries:
            return None
        self._entries.move_to_end(key)
        _, stored = self._entries[key]
        return _unpack_prep_result_entry(stored, cache_hit=True)

    def put(self, key: tuple[Any, ...] | None, prep_res: dict[str, Any]) -> None:
        """Pack and insert ``prep_res`` under ``key``, evicting LRU entries to enforce caps."""
        if key is None:
            return
        nbytes, packed = _pack_prep_result_entry(prep_res)
        if nbytes > self._max_bytes:
            return
        if key in self._entries:
            old_bytes, _ = self._entries.pop(key)
            self._total_bytes = max(0, self._total_bytes - old_bytes)
        while self._entries and (
            len(self._entries) >= self._max_entries or (self._total_bytes + nbytes) > self._max_bytes
        ):
            _, (ev_bytes, _) = self._entries.popitem(last=False)
            self._total_bytes = max(0, self._total_bytes - ev_bytes)
        self._entries[key] = (nbytes, packed)
        self._total_bytes += nbytes


def preprocess_awakening_segments(
    *,
    raw_path: Path,
    raw_hdr: Any = None,
    df_markers: pd.DataFrame,
    awakenings: pd.DataFrame,
    raw_vmrk_path: Path | None,
    marker_path: Path | None,
    marker_fs: float,
    window_min: float,
    bad_channels: list[str],
    interp_channels: list[str],
    ref_channels: list[str],
    l_freq: float | None,
    h_freq: float | None,
    notch_freq: float | None,
    fallback_default_refs: bool = False,
    require_eeg: bool = False,
    strict_interp_errors: bool = False,
    compute_validation_psd: bool = False,
    ram_cache_get: Callable[[tuple[Any, ...]], list[np.ndarray] | None] | None = None,
    ram_cache_set: Callable[[tuple[Any, ...], list[np.ndarray]], None] | None = None,
    progress_cb: Callable[[int, str], None] | None = None,
) -> dict[str, Any]:
    """Extract, re-reference, composite-FIR filter, and interpolate pre-awakening segments.

    Reads +/-20 s padded windows from ``raw_path`` (optionally reusing a 1.5 GiB-capped
    ``float32`` RAM cache), drops ``bad_channels``, applies ``standard_1020`` montage,
    re-references EEG/refs (with optional ``DEFAULT_REF_CANDIDATES[:2]`` fallback), filters
    EEG/EOG (``l_freq``..``h_freq`` + ``notch_freq`` Hz) and EMG (10..``min(90, nyq-1)`` Hz),
    crops and spherically interpolates ``interp_channels`` (requiring EEG type, 10-20
    coords, and >= 3 good localized EEG channels), preserves ``_onera_nonfin_mask`` for
    un-interpolated corrupted channels, and optionally computes Awakening #1 post-reref
    vs post-filter validation PSD (0–60 Hz).

    Raises:
        ValueError: If all channels are excluded or ``require_eeg=True`` leaves no EEG leads.

    Returns:
        Dict with ``segments``, ``raw_sfreq`` (Hz), ``raw_offset_sec`` (s),
        ``bads_dropped``, ``valid_interp_chs``, ``interp_notices``, ``ref_channels``,
        ``cache_hit``, and ``val_psd``.
    """
    def _report(pct: int, msg: str) -> None:
        if progress_cb is not None:
            progress_cb(pct, msg)

    _report(5, "Reading EEG header & aligning timeline...")
    raw = raw_hdr if raw_hdr is not None else read_raw_eeg(raw_path, preload=False)
    raw_sfreq = float(raw.info["sfreq"])
    raw_max_time = float(raw.times[-1])
    analysis_win_sec = float(window_min) * 60.0

    raw_offset_sec = get_raw_marker_offset_sec(
        df_markers, raw_vmrk_path, float(marker_fs), raw_fs=raw_sfreq, marker_path=marker_path
    )
    last_aw_sec = ((float(awakenings["Position"].max()) - 1.0) / float(marker_fs)) + raw_offset_sec
    # Guard against false-positive offset alignment pushing awakenings beyond EOF.
    if last_aw_sec > raw_max_time + 1.0:
        raw_offset_sec = 0.0

    # Symmetric 20 s padding absorbs low-frequency FIR edge transients before final crop.
    pad_sec = 20.0
    bounds: list[tuple[int, int, int, int]] = []
    for _, row in awakenings.iterrows():
        t_end = max(0.0, min(((float(row["Position"]) - 1.0) / float(marker_fs)) + raw_offset_sec, raw_max_time))
        t_start = max(0.0, t_end - analysis_win_sec)
        t_s_pad = max(0.0, t_start - pad_sec)
        t_e_pad = min(t_end + pad_sec, raw_max_time)
        idx_t = raw.time_as_index([t_s_pad, t_e_pad, t_start, t_end])
        s0_pad = max(0, int(idx_t[0]))
        s1_pad = min(int(idx_t[1]) + 1, int(raw.n_times))
        if s1_pad <= s0_pad:
            s1_pad = min(s0_pad + 1, int(raw.n_times))
        rel_s0 = max(0, min(int(idx_t[2]) - s0_pad, s1_pad - s0_pad - 1))
        rel_s1 = min(max(rel_s0 + 1, int(idx_t[3]) + 1 - s0_pad), s1_pad - s0_pad)
        bounds.append((s0_pad, s1_pad, rel_s0, rel_s1))

    cached_bufs: list[np.ndarray] | None = None
    cache_hit = False
    if ram_cache_get is not None and ram_cache_set is not None:
        raw_fp = build_file_fingerprint(raw_path, include_companion=True)
        cache_key = (raw_fp, tuple(bounds))
        # Bound float32 RAM buffer cache at 1.5 GiB on very long/high-channel recordings.
        est_bytes = sum((b[1] - b[0]) for b in bounds) * len(raw.ch_names) * 4
        if est_bytes <= int(1.5 * (1024 ** 3)):
            cached_bufs = ram_cache_get(cache_key)
            cache_hit = cached_bufs is not None
            if not cache_hit:
                _report(15, "Caching buffered awakening windows into RAM...")
                cached_bufs = [
                    safe_get_raw_data(raw, start=s0, stop=s1).astype(np.float32)
                    for s0, s1, _, _ in bounds
                ]
                ram_cache_set(cache_key, cached_bufs)

    bads_to_drop, keep_idx, keep_names, interp_requested, eff_refs = resolve_effective_preprocess_channels(
        raw.ch_names,
        bad_channels,
        interp_channels,
        ref_channels,
        fallback_default_refs=fallback_default_refs,
    )
    if not keep_names:
        raise ValueError("All channels were excluded.")
    interp_req_set = set(interp_requested)

    final_types = classify_sleep_channels(keep_names, ref_chs=eff_refs)
    info_clean = mne.create_info(
        keep_names,
        raw_sfreq,
        ch_types=[final_types[c] for c in keep_names],
    )
    info_clean.set_montage("standard_1020", match_case=False, on_missing="ignore", verbose="ERROR")

    valid_interp_chs: list[str] = []
    failed_interp_chs: list[str] = []
    interp_notices: list[str] = []
    if interp_requested:
        good_eeg_with_pos = 0
        ch_has_pos: dict[str, bool] = {}
        for ci_idx, ch_nm in enumerate(keep_names):
            loc = info_clean["chs"][ci_idx]["loc"]
            has_pos = (
                loc is not None
                and np.all(np.isfinite(loc[:3]))
                and bool(np.any(loc[:3] != 0))
            )
            ch_has_pos[ch_nm] = has_pos
            if final_types[ch_nm] == "eeg" and has_pos and ch_nm not in interp_req_set:
                good_eeg_with_pos += 1
        for ch_nm in interp_requested:
            if final_types.get(ch_nm) != "eeg":
                failed_interp_chs.append(ch_nm)
                interp_notices.append(
                    f"Dropped '{ch_nm}' instead of interpolating (not classified as an EEG channel)."
                )
            elif not ch_has_pos.get(ch_nm, False):
                failed_interp_chs.append(ch_nm)
                interp_notices.append(
                    f"Dropped '{ch_nm}' instead of interpolating (no standard 10–20 coordinates found)."
                )
            elif good_eeg_with_pos < 3:
                failed_interp_chs.append(ch_nm)
                interp_notices.append(
                    f"Dropped '{ch_nm}' instead of interpolating (need at least 3 good EEG channels with 10–20 coordinates)."
                )
            else:
                valid_interp_chs.append(ch_nm)

    ref_set = set(eff_refs)
    ref_pos = [j for j, c in enumerate(keep_names) if c in ref_set]
    eeg_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "eeg"]
    eog_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "eog"]
    emg_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "emg"]
    eeg_eog_pos = eeg_pos + eog_pos
    if require_eeg and not eeg_pos:
        raise ValueError("No EEG channels remaining after channel selection.")

    _report(28, "Designing composite zero-phase FIR kernels...")
    notch_val = float(notch_freq) if (notch_freq is not None and float(notch_freq) > 0) else 0.0
    l_val = float(l_freq) if (l_freq is not None and float(l_freq) > 0) else None
    h_val = float(h_freq) if (h_freq is not None and float(h_freq) > 0) else None
    h_eeg = design_composite_fir_kernel(raw_sfreq, l_val, h_val, notch_val) if eeg_eog_pos else None

    emg_hfreq = min(90.0, (raw_sfreq / 2.0) - 1.0)
    emg_lo_arg = 10.0 if emg_hfreq > 15.0 else None
    emg_hi_arg = emg_hfreq if emg_hfreq > 15.0 else None
    h_emg = (
        design_composite_fir_kernel(raw_sfreq, emg_lo_arg, emg_hi_arg, notch_val)
        if (emg_pos and (emg_hi_arg is not None or notch_val > 0))
        else None
    )

    segments: list[mne.io.BaseRaw] = []
    raw_ex_eeg = None
    total_segs = max(1, len(bounds))
    for idx, (s0_pad, s1_pad, rel_s0, rel_s1) in enumerate(bounds):
        _report(32 + int(56.0 * (idx / total_segs)), f"Filtering Awakening {idx + 1} of {len(bounds)}...")
        if cached_bufs is not None:
            seg_all = cached_bufs[idx][keep_idx].astype(np.float64, copy=True)
        else:
            seg_all = safe_get_raw_data(raw, picks=keep_idx, start=s0_pad, stop=s1_pad).astype(np.float64, copy=True)

        orig_nonfin = ~np.isfinite(seg_all)
        has_nonfin = bool(np.any(orig_nonfin))

        if ref_pos:
            if has_nonfin:
                ref_blk = seg_all[ref_pos]
                ref_fin = np.isfinite(ref_blk)
                ref_cnt = np.sum(ref_fin, axis=0, keepdims=True)
                ref_mean = np.where(
                    ref_cnt > 0,
                    np.sum(np.where(ref_fin, ref_blk, 0.0), axis=0, keepdims=True) / np.maximum(1, ref_cnt),
                    0.0,
                )
            else:
                ref_mean = np.mean(seg_all[ref_pos], axis=0, keepdims=True)
            if eeg_pos:
                seg_all[eeg_pos] -= ref_mean
            # Subtract reference mean from reference channels too so DC offsets stay consistent.
            seg_all[ref_pos] -= ref_mean

        # Impute non-finite samples with channel median before FFT convolution so NaNs do not spread.
        if has_nonfin:
            for ci_nf in range(seg_all.shape[0]):
                row_nf = seg_all[ci_nf]
                fin_r = np.isfinite(row_nf)
                if not np.all(fin_r):
                    med_r = float(np.median(row_nf[fin_r])) if np.any(fin_r) else 0.0
                    seg_all[ci_nf] = np.where(fin_r, row_nf, med_r)

        if compute_validation_psd and idx == 0 and eeg_pos:
            raw_ex_eeg = seg_all[eeg_pos, rel_s0:rel_s1].copy()

        if eeg_eog_pos and (h_eeg is not None or l_val is not None or h_val is not None or notch_val > 0):
            seg_all[eeg_eog_pos] = apply_fir_oaconvolve_mt(
                seg_all[eeg_eog_pos], h_eeg, raw_sfreq, l_freq=l_val, h_freq=h_val, notch_freq=notch_val
            )
        if emg_pos and (h_emg is not None or emg_hi_arg is not None or notch_val > 0):
            seg_all[emg_pos] = apply_fir_oaconvolve_mt(
                seg_all[emg_pos], h_emg, raw_sfreq, l_freq=emg_lo_arg, h_freq=emg_hi_arg, notch_freq=notch_val
            )

        cropped = np.ascontiguousarray(seg_all[:, rel_s0:rel_s1])
        seg_raw = mne.io.RawArray(cropped, info_clean.copy(), verbose="ERROR")
        to_drop_seg = list(failed_interp_chs)
        repaired_interp_set: set[str] = set()
        if valid_interp_chs:
            try:
                seg_raw.info["bads"] = list(valid_interp_chs)
                seg_raw.interpolate_bads(reset_bads=True, mode="accurate", verbose="ERROR")
                repaired_interp_set.update(valid_interp_chs)
            except Exception as interp_exc:
                if strict_interp_errors and idx == 0:
                    interp_notices.append(f"Dropped uninterpolable bad channels ({interp_exc})")
                seg_raw.info["bads"] = []
                to_drop_seg.extend(valid_interp_chs)
        if to_drop_seg:
            drop_here = [ch for ch in to_drop_seg if ch in seg_raw.ch_names]
            if drop_here:
                seg_raw.drop_channels(drop_here)
            if require_eeg and len(mne.pick_types(seg_raw.info, eeg=True)) == 0:
                raise ValueError("No EEG channels remaining after dropping uninterpolable bad channels.")
        # Preserve original non-finite mask on un-interpolated channels so epoch QC rejects corrupted windows.
        crop_nonfin = orig_nonfin[:, rel_s0:rel_s1]
        if np.any(crop_nonfin):
            kept_pos = [keep_names.index(c) for c in seg_raw.ch_names]
            nf_kept = np.ascontiguousarray(crop_nonfin[kept_pos]).copy()
            if repaired_interp_set:
                for ci_k, cname in enumerate(seg_raw.ch_names):
                    if cname in repaired_interp_set:
                        nf_kept[ci_k, :] = False
            if np.any(nf_kept):
                seg_raw._onera_nonfin_mask = nf_kept
        segments.append(seg_raw)
        _report(32 + int(56.0 * ((idx + 1) / total_segs)), f"Preprocessed Awakening {idx + 1} of {len(bounds)}...")

    val_psd = None
    if compute_validation_psd:
        _report(92, "Computing filter validation & Awakening #1 PSD...")
        if raw_ex_eeg is not None and segments and raw_ex_eeg.shape[1] >= 4:
            aft_picks = mne.pick_types(segments[0].info, eeg=True)
            if len(aft_picks) > 0:
                nfft_pre = min(2048, raw_ex_eeg.shape[1])
                f_pre, p_pre = compute_welch_psd_mt(raw_ex_eeg, raw_sfreq, nperseg=nfft_pre, noverlap=0, fmin=0.0, fmax=60.0)
                aft_eeg = segments[0].get_data(picks=aft_picks)
                f_aft, p_aft = compute_welch_psd_mt(
                    aft_eeg, raw_sfreq, nperseg=min(2048, aft_eeg.shape[1]), noverlap=0, fmin=0.0, fmax=60.0
                )
                val_psd = {
                    "before": compute_psd_curve_summary(p_pre * 1e12, f_pre),
                    "after": compute_psd_curve_summary(p_aft * 1e12, f_aft),
                }

    return {
        "segments": segments,
        "raw_sfreq": raw_sfreq,
        "raw_offset_sec": float(raw_offset_sec),
        "bads_dropped": bads_to_drop,
        "valid_interp_chs": valid_interp_chs,
        "interp_notices": interp_notices,
        "ref_channels": eff_refs,
        "cache_hit": cache_hit,
        "val_psd": val_psd,
    }
