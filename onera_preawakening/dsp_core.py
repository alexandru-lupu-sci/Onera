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
from concurrent.futures import ThreadPoolExecutor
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


def extract_epoch_metrics(seg_raw: mne.io.BaseRaw, ep_dur_sec: float):
    """Contiguous non-overlapping epoch extraction and per-epoch PTP/step feature extraction.

    Drops any trailing partial epoch, excludes tibial/leg EMG leads from ``emg_picks``,
    and propagates ``seg_raw._onera_nonfin_mask`` (from un-interpolated NaN/Inf samples)
    as ``NaN`` in metric arrays for QC rejection. All amplitude/step arrays are in Volts
    (and Volts/sample).

    Returns:
        7-tuple ``(eeg_ep (E, C_eeg, T_ep), eeg_ptp (E, C_eeg), eeg_step (E, C_eeg),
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
            np.empty((0, len(eeg_picks), 0), dtype=np.float64),
            np.empty((0, len(eeg_picks)), dtype=np.float64),
            np.empty((0, len(eeg_picks)), dtype=np.float64),
            np.empty((0, len(emg_picks)), dtype=np.float64),
            eeg_picks,
            emg_picks,
            ep_samps,
        )

    raw_data = seg_raw.get_data()
    raw_nonfin = getattr(seg_raw, "_onera_nonfin_mask", None)
    if len(eeg_picks) > 0:
        eeg_ep = np.ascontiguousarray(
            raw_data[eeg_picks, :n_used].reshape(len(eeg_picks), n_ep, ep_samps).transpose(1, 0, 2)
        )
        eeg_ptp = np.empty((n_ep, len(eeg_picks)), dtype=np.float64)
        eeg_step = np.empty((n_ep, len(eeg_picks)), dtype=np.float64)
        for ei in range(n_ep):
            sl = eeg_ep[ei]
            eeg_ptp[ei] = np.ptp(sl, axis=1)
            eeg_step[ei] = np.max(np.abs(np.diff(sl, axis=1)), axis=1)
        if raw_nonfin is not None and raw_nonfin.shape[0] == raw_data.shape[0] and raw_nonfin.shape[1] >= n_used:
            nf_eeg = raw_nonfin[eeg_picks, :n_used].reshape(len(eeg_picks), n_ep, ep_samps).transpose(1, 0, 2)
            nf_ep_eeg = np.any(nf_eeg, axis=2)
            eeg_ptp[nf_ep_eeg] = np.nan
            eeg_step[nf_ep_eeg] = np.nan
    else:
        eeg_ep = np.empty((n_ep, 0, ep_samps), dtype=np.float64)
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


def evaluate_artifact_masks(
    eeg_ptp: np.ndarray,
    eeg_step: np.ndarray,
    emg_ptp: np.ndarray,
    sfreq: float,
    flat_uv: float,
    ptp_uv: float,
    step_uv_ms: float,
    emg_uv: float,
):
    """Vectorized 4-criterion artifact QC in exclusive priority order.

    Inputs ``eeg_ptp``, ``eeg_step``, ``emg_ptp`` are ``(E, C)`` in Volts (or V/sample);
    thresholds are ``flat_uv``, ``ptp_uv``, ``emg_uv`` in uV and ``step_uv_ms`` in uV/ms.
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
        flat_m = np.isfinite(eeg_ptp) & (eeg_ptp < flat_lim)
        ptp_m = (np.isfinite(eeg_ptp) & (eeg_ptp > ptp_lim)) | nonfin_eeg
        step_m = np.isfinite(eeg_step) & (eeg_step > step_lim)
        chan_fail_counts = np.sum(flat_m | ptp_m | step_m, axis=0, dtype=int)
        ep_flat = np.any(flat_m, axis=1)
        ep_ptp = np.any(ptp_m, axis=1)
        ep_step = np.any(step_m, axis=1)
    else:
        chan_fail_counts = np.zeros(0, dtype=int)
        ep_flat = np.zeros(n_ep, dtype=bool)
        ep_ptp = np.zeros(n_ep, dtype=bool)
        ep_step = np.zeros(n_ep, dtype=bool)

    if n_emg > 0:
        emg_m = (~np.isfinite(emg_ptp)) | (emg_ptp > emg_lim)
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
        "Min Amplitude (Flatline)": np.sum(flat_m[r_flat], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_flat)) else np.zeros(n_eeg, dtype=int),
        "Max Amplitude (PTP)": np.sum(ptp_m[r_ptp], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_ptp)) else np.zeros(n_eeg, dtype=int),
        "Voltage Step": np.sum(step_m[r_step], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_step)) else np.zeros(n_eeg, dtype=int),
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
        st = Path(raw_path).stat()
        cache_key = (str(Path(raw_path).resolve()), st.st_mtime_ns, st.st_size, tuple(bounds))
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

    bads_set = set(bad_channels or [])
    bads_to_drop = [ch for ch in raw.ch_names if ch in bads_set]
    keep_idx = [i for i, ch in enumerate(raw.ch_names) if ch not in bads_set]
    keep_names = [raw.ch_names[i] for i in keep_idx]
    if not keep_names:
        raise ValueError("All channels were excluded.")

    interp_requested = [ch for ch in (interp_channels or []) if ch in keep_names]
    interp_req_set = set(interp_requested)
    raw_refs = list(ref_channels or [])
    eff_refs = [ch for ch in raw_refs if ch in keep_names and ch not in interp_req_set]
    if fallback_default_refs and raw_refs and not eff_refs:
        eff_refs = [
            ch for ch in DEFAULT_REF_CANDIDATES
            if ch in keep_names and ch not in interp_req_set
        ][:2]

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

    val_psd = None
    if compute_validation_psd:
        _report(92, "Computing filter validation & Awakening #1 PSD...")
        if raw_ex_eeg is not None and segments and raw_ex_eeg.shape[1] >= 4:
            nfft_pre = min(2048, raw_ex_eeg.shape[1])
            f_pre, p_pre = compute_welch_psd_mt(raw_ex_eeg, raw_sfreq, nperseg=nfft_pre, noverlap=0, fmin=0.0, fmax=60.0)
            aft_eeg = segments[0].get_data(picks="eeg")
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
