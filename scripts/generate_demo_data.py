"""Generate synthetic BrainVision polysomnography demo recordings for Onera.

Launches an interactive HTML5 local web application (FastAPI + Uvicorn + HTML5
Canvas) in your browser by default, or runs non-interactively via CLI flags.

Run interactive HTML5 app (opens in browser):
    uv run python scripts/generate_demo_data.py

Or non-interactively via CLI flags:
    uv run python scripts/generate_demo_data.py --out demo_data --recordings 2 --sfreq 200
"""

from __future__ import annotations

import argparse
import asyncio
import re
import signal
import socket
import sys
import threading
import time
import webbrowser
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
from scipy import signal as sp_signal

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DEMO_DIR = REPO_ROOT / "demo_data"

CH_NAMES = ["F3", "F4", "C3", "C4", "P3", "P4", "O1", "O2", "EOG1", "EMG1", "M1", "M2"]
VALID_STAGES = ("W", "N1", "N2", "N3", "REM")

# Spatial topography weights across the 8 cortical EEG derivations:
# (sdelta/fdelta, theta, alpha, sigma, beta)
SPATIAL_WEIGHTS = {
    "F3": (1.25, 1.10, 0.72, 0.90, 1.05),
    "F4": (1.22, 1.08, 0.74, 0.88, 1.05),
    "C3": (1.00, 1.00, 0.95, 1.15, 1.00),
    "C4": (1.02, 1.00, 0.95, 1.12, 1.00),
    "P3": (0.85, 0.95, 1.15, 1.10, 0.95),
    "P4": (0.85, 0.95, 1.15, 1.08, 0.95),
    "O1": (0.70, 0.90, 1.38, 0.65, 0.92),
    "O2": (0.72, 0.90, 1.35, 0.65, 0.92),
}


def _pink_noise(rng: np.random.Generator, n: int, sfreq: float, beta: float = 1.35) -> np.ndarray:
    """Synthesize unit-variance 1/f^beta noise in the frequency domain."""
    freqs = np.fft.rfftfreq(n, d=1.0 / sfreq)
    spec = rng.standard_normal(len(freqs)) + 1j * rng.standard_normal(len(freqs))
    # Amplitude scales by 1/f^(beta/2) so PSD scales as 1/f^beta; scale[0]=0 removes DC.
    scale = np.zeros_like(freqs)
    scale[1:] = 1.0 / (freqs[1:] ** (beta / 2.0))
    y = np.fft.irfft(spec * scale, n=n)
    return y / (np.std(y) + 1e-12)


def _band_noise(
    rng: np.random.Generator, n: int, sfreq: float, lo: float, hi: float
) -> np.ndarray:
    """Synthesize unit-variance band-limited noise via 4th-order zero-phase Butterworth filter."""
    nyq = sfreq / 2.0
    # Keep upper cutoff strictly below Nyquist at low sampling rates (e.g. EMG 75 Hz at 100 Hz fs).
    hi_eff = min(hi, nyq - 1.0)
    sos = sp_signal.butter(4, [lo, hi_eff], btype="bandpass", fs=sfreq, output="sos")
    x = sp_signal.sosfiltfilt(sos, rng.standard_normal(n))
    return x / (np.std(x) + 1e-12)


def _normalize_artifact_times(
    artifact_times_sec: dict[str, float | list[float]] | None,
) -> dict[str, list[float]]:
    out: dict[str, list[float]] = {}
    if not artifact_times_sec:
        return out
    for key, val in artifact_times_sec.items():
        if isinstance(val, (list, tuple)):
            times = [float(v) for v in val]
        elif val is not None:
            times = [float(val)]
        else:
            times = []
        if times:
            out[key] = times
    return out


def _resolve_channels(channels: list[str] | None) -> list[str]:
    if channels is None:
        return list(CH_NAMES)
    wanted = set(channels)
    active = [ch for ch in CH_NAMES if ch in wanted]
    if not active:
        raise ValueError("At least one valid channel from CH_NAMES must be selected.")
    return active


def synthesize_psg(
    stage_plan: list[str],
    stim_intervals_sec: list[tuple[float, float]],
    artifact_times_sec: dict[str, float | list[float]],
    sfreq: float = 200.0,
    seed: int = 42,
    line_noise_hz: float = 50.0,
    channels: list[str] | None = None,
    line_noise_uv: float = 12.0,
    drift_uv: float = 20.0,
    pink_noise_uv: float = 1.6,
    band_gains: dict[str, float] | None = None,
) -> np.ndarray:
    """Generate multi-channel PSG voltage data (in microvolts, shape n_ch x n_times)."""
    active_channels = _resolve_channels(channels)
    gains_in = band_gains or {}
    g_delta = float(np.clip(gains_in.get("delta", 1.0), 0.0, 3.0))
    g_theta = float(np.clip(gains_in.get("theta", 1.0), 0.0, 3.0))
    g_alpha = float(np.clip(gains_in.get("alpha", 1.0), 0.0, 3.0))
    g_sigma = float(np.clip(gains_in.get("sigma", 1.0), 0.0, 3.0))
    g_beta = float(np.clip(gains_in.get("beta", 1.0), 0.0, 3.0))
    g_eog = float(np.clip(gains_in.get("eog", 1.0), 0.0, 3.0))
    g_emg = float(np.clip(gains_in.get("emg", 1.0), 0.0, 3.0))

    rng = np.random.default_rng(seed)
    ep_samps = int(round(30.0 * sfreq))
    n_times = len(stage_plan) * ep_samps
    t = np.arange(n_times, dtype=np.float64) / sfreq

    # Shared frequency-band carriers (uV normalized to unit std)
    n_sdelta = _band_noise(rng, n_times, sfreq, 0.5, 2.0)
    n_fdelta = _band_noise(rng, n_times, sfreq, 2.0, 4.0)
    n_theta = _band_noise(rng, n_times, sfreq, 4.0, 7.5)
    n_alpha = _band_noise(rng, n_times, sfreq, 8.5, 11.5)
    n_sigma = _band_noise(rng, n_times, sfreq, 12.0, 14.8)
    n_beta = _band_noise(rng, n_times, sfreq, 16.0, 28.0)
    n_emg = _band_noise(rng, n_times, sfreq, 20.0, 75.0)
    n_eog_slow = _band_noise(rng, n_times, sfreq, 0.25, 0.7)
    n_eog_rem = _band_noise(rng, n_times, sfreq, 0.5, 2.0)
    n_pink_shared = _pink_noise(rng, n_times, sfreq, beta=1.4)

    n_eeg = 8
    eeg_base = np.zeros((n_eeg, n_times), dtype=np.float64)
    eog = np.zeros(n_times, dtype=np.float64)
    emg = np.zeros(n_times, dtype=np.float64)

    t_ep = np.arange(ep_samps, dtype=np.float64) / sfreq

    for ei, st in enumerate(stage_plan):
        s0 = ei * ep_samps
        s1 = s0 + ep_samps
        sl = slice(s0, s1)

        if st == "W":
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 2.0, 2.0, 5.0, 18.0, 2.0, 10.0, 4.0
            blinks = np.zeros(ep_samps, dtype=np.float64)
            for bt in np.arange(2.0, 28.0, 4.5):
                blinks += 120.0 * np.exp(-0.5 * ((t_ep - bt) / 0.15) ** 2)
            eog[sl] = g_eog * (blinks + 8.0 * n_alpha[sl] + 6.0 * n_eog_slow[sl])
            emg[sl] = g_emg * (28.0 * n_emg[sl] + 4.0 * n_pink_shared[sl])
        elif st == "N1":
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 7.0, 5.0, 10.0, 3.0, 1.5, 1.5, 4.0
            eog[sl] = g_eog * (28.0 * n_eog_slow[sl] + 4.0 * n_theta[sl])
            emg[sl] = g_emg * (7.5 * n_emg[sl] + 2.0 * n_pink_shared[sl])
        elif st == "N2":
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 14.0, 9.0, 9.0, 2.0, 5.0, 1.2, 5.0
            sp_env = np.zeros(ep_samps, dtype=np.float64)
            for st_s in np.arange(2.0, 28.0, 5.5):
                sp_env += np.exp(-0.5 * ((t_ep - st_s) / 0.40) ** 2)
            kc_center = 10.0 + (ei % 3) * 4.0
            kt = t_ep - kc_center
            # Biphasic K-complex: -65 uV negative peak followed by +35 uV rebound 380 ms later.
            kc = g_delta * (-65.0 * np.exp(-0.5 * (kt / 0.14) ** 2) + 35.0 * np.exp(-0.5 * ((kt - 0.38) / 0.18) ** 2))
            spindle_burst = (18.0 * g_sigma) * sp_env * n_sigma[sl]
            eog[sl] = g_eog * (6.0 * n_sdelta[sl] + 4.0 * n_eog_slow[sl])
            emg[sl] = g_emg * (4.5 * n_emg[sl] + 1.2 * n_pink_shared[sl])
        elif st == "N3":
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 56.0, 18.0, 10.0, 2.0, 3.0, 1.0, 8.0
            eog[sl] = g_eog * (20.0 * n_sdelta[sl] + 4.0 * n_eog_slow[sl])
            emg[sl] = g_emg * (3.5 * n_emg[sl] + 1.0 * n_pink_shared[sl])
        else:  # REM
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 4.0, 5.0, 10.0, 2.5, 1.0, 1.5, 4.0
            rems = np.zeros(ep_samps, dtype=np.float64)
            for rt0 in np.arange(2.5, 27.5, 5.5):
                rt = t_ep - rt0
                sign = 1.0 if int(round(rt0 * 10 + ei)) % 2 == 0 else -1.0
                rems += sign * 45.0 * np.exp(-0.5 * (rt / 0.18) ** 2) * np.sin(2.0 * np.pi * 1.2 * rt)
            eog[sl] = g_eog * (rems + 14.0 * n_eog_rem[sl] + 4.0 * n_theta[sl])
            emg[sl] = g_emg * (0.7 * n_emg[sl] + 0.3 * n_pink_shared[sl])

        a_sd_eff = a_sd * g_delta
        a_fd_eff = a_fd * g_delta
        a_th_eff = a_th * g_theta
        a_al_eff = a_al * g_alpha
        a_sg_eff = a_sg * g_sigma
        a_be_eff = a_be * g_beta
        a_pk_eff = a_pk * (float(pink_noise_uv) / 1.6 if pink_noise_uv != 1.6 else 1.0)

        # Weight shared carriers by 10-20 topography for realistic spatial gradients and coherence.
        for ci, ch in enumerate(CH_NAMES[:n_eeg]):
            w_del, w_th, w_al, w_sg, w_be = SPATIAL_WEIGHTS[ch]
            sig = (
                (w_del * a_sd_eff) * n_sdelta[sl]
                + (w_del * a_fd_eff) * n_fdelta[sl]
                + (w_th * a_th_eff) * n_theta[sl]
                + (w_al * a_al_eff) * n_alpha[sl]
                + (w_sg * a_sg_eff) * n_sigma[sl]
                + (w_be * a_be_eff) * n_beta[sl]
                + a_pk_eff * n_pink_shared[sl]
            )
            if st == "N2":
                sig = sig + (w_sg * spindle_burst) + (0.9 * w_del * kc)
            eeg_base[ci, sl] = sig

    # Add subtle independent pink sensor noise per EEG electrode
    if pink_noise_uv > 0:
        for ci in range(n_eeg):
            eeg_base[ci] += float(pink_noise_uv) * _pink_noise(rng, n_times, sfreq, beta=1.2)

    # Apply stimulus-related spectral modulation inside stimulation intervals
    for t_s0, t_s1 in stim_intervals_sec:
        i0 = max(0, int(round(t_s0 * sfreq)))
        i1 = min(n_times, int(round(t_s1 * sfreq)))
        if i1 > i0:
            fade = np.hanning(max(4, min(i1 - i0, int(round(4.0 * sfreq)))))
            half_f = len(fade) // 2
            env = np.ones(i1 - i0, dtype=np.float64)
            env[:half_f] = fade[:half_f]
            env[-half_f:] = fade[-half_f:]
            sl_stim = slice(i0, i1)
            for ci, ch in enumerate(CH_NAMES[:n_eeg]):
                if ch.startswith(("F", "C")):
                    eeg_base[ci, sl_stim] += env * 9.0 * g_theta * n_theta[sl_stim]
                if ch.startswith(("P", "O")):
                    eeg_base[ci, sl_stim] += env * 7.5 * g_alpha * n_alpha[sl_stim]

    # Inject controlled transient artifacts (single timestamp or list of timestamps)
    norm_arts = _normalize_artifact_times(artifact_times_sec)
    for a_t in norm_arts.get("movement", []):
        c_idx = int(round(a_t * sfreq))
        half_w = int(round(1.2 * sfreq))
        i0, i1 = max(0, c_idx - half_w), min(n_times, c_idx + half_w)
        if i1 > i0:
            tt = np.linspace(-1.0, 1.0, i1 - i0)
            burst = 290.0 * np.exp(-2.5 * tt ** 2) * np.sin(2.0 * np.pi * 2.2 * tt)
            eeg_base[0, i0:i1] += burst
            eeg_base[1, i0:i1] += 0.85 * burst

    for a_t in norm_arts.get("step", []):
        if n_times > 20:
            s_idx = min(n_times - 10, max(10, int(round(a_t * sfreq))))
            pop = 260.0 * np.exp(-np.arange(int(round(0.4 * sfreq))) / max(1.0, 0.08 * sfreq))
            end_p = min(n_times, s_idx + len(pop))
            eeg_base[2, s_idx:end_p] += pop[: end_p - s_idx]

    for a_t in norm_arts.get("emg_burst", []):
        e_idx = int(round(a_t * sfreq))
        half_w = int(round(1.0 * sfreq))
        i0, i1 = max(0, e_idx - half_w), min(n_times, e_idx + half_w)
        if i1 > i0:
            env_e = np.hanning(i1 - i0)
            emg[i0:i1] += env_e * 95.0 * g_emg * n_emg[i0:i1]

    # Common-mode slow drift across EEG and mastoids cancels under linked-mastoid re-referencing.
    drift_scale = float(drift_uv) / 20.0
    drift = drift_scale * (20.0 * np.sin(2.0 * np.pi * 0.35 * t) + 10.0 * np.sin(2.0 * np.pi * 0.12 * t))
    if line_noise_hz > 0 and line_noise_hz < (sfreq / 2.0) and line_noise_uv > 0:
        line_hum = float(line_noise_uv) * np.sin(2.0 * np.pi * float(line_noise_hz) * t)
    else:
        line_hum = np.zeros(n_times, dtype=np.float64)

    m_noise_amp = max(0.0, float(pink_noise_uv) * 0.625) if pink_noise_uv != 1.6 else 1.0
    m1 = drift + m_noise_amp * _pink_noise(rng, n_times, sfreq, beta=1.0)
    m2 = drift + m_noise_amp * _pink_noise(rng, n_times, sfreq, beta=1.0)

    full_uv = np.zeros((len(CH_NAMES), n_times), dtype=np.float64)
    full_uv[:n_eeg] = eeg_base + drift[None, :] + line_hum[None, :]
    full_uv[8] = eog + 0.5 * line_hum
    full_uv[9] = emg + 0.6 * line_hum
    full_uv[10] = m1
    full_uv[11] = m2

    # Always synthesize all 12 channels before slicing so RNG draws stay deterministic per seed.
    if active_channels == CH_NAMES:
        return full_uv
    keep_idx = [CH_NAMES.index(ch) for ch in active_channels]
    return full_uv[keep_idx]


def write_brainvision_and_markers(
    out_dir: Path,
    raw_stem: str,
    markers_stem: str,
    sfreq: float,
    data_uv: np.ndarray,
    stage_plan: list[str],
    ma_epochs: set[int],
    exp_events_sec: list[tuple[str, float]],
    crop_offset_sec: float = 0.0,
    start_timestamp: str = "20260115230000000000",
    ch_names: list[str] | None = None,
) -> dict[str, Path]:
    """Write INT_16 BrainVision triplet (.vhdr/.eeg/.vmrk) and paired .Markers CSV."""
    active_ch = list(ch_names) if ch_names is not None else list(CH_NAMES)
    out_dir.mkdir(parents=True, exist_ok=True)
    eeg_path = out_dir / f"{raw_stem}.eeg"
    vmrk_path = out_dir / f"{raw_stem}.vmrk"
    vhdr_path = out_dir / f"{raw_stem}.vhdr"
    markers_path = out_dir / f"{markers_stem}.Markers"

    # BrainVision INT_16 multiplexed layout: +-3276.7 uV range at 0.1 uV/bit, transposed to n_times x n_ch.
    resolution_uv = 0.1
    scaled = np.clip(np.round(data_uv / resolution_uv), -32767, 32767).astype("<i2")
    scaled.T.tofile(eeg_path)

    interval_us = int(round(1_000_000.0 / sfreq))
    ch_lines = "\n".join(
        f"Ch{i + 1}={ch},,{resolution_uv},µV" for i, ch in enumerate(active_ch)
    )
    vhdr_txt = (
        "Brain Vision Data Exchange Header File Version 1.0\n"
        "[Common Infos]\n"
        "Codepage=UTF-8\n"
        f"DataFile={eeg_path.name}\n"
        f"MarkerFile={vmrk_path.name}\n"
        "DataFormat=BINARY\n"
        "DataOrientation=MULTIPLEXED\n"
        f"NumberOfChannels={len(active_ch)}\n"
        f"SamplingInterval={interval_us}\n"
        "\n[Binary Infos]\n"
        "BinaryFormat=INT_16\n"
        "\n[Channel Infos]\n"
        f"{ch_lines}\n"
    )
    vhdr_path.write_text(vhdr_txt, encoding="utf-8")

    sorted_events = sorted(exp_events_sec, key=lambda x: x[1])
    vmrk_lines = [
        "Brain Vision Data Exchange Marker File, Version 1.0",
        "[Common Infos]",
        "Codepage=UTF-8",
        f"DataFile={eeg_path.name}",
        "",
        "[Marker Infos]",
        f"Mk1=New Segment,,1,1,0,{start_timestamp}",
    ]
    # BrainVision .vmrk and .Markers positions are 1-indexed; crop_offset_sec shifts .Markers to LightsOff.
    for idx, (desc, t_sec) in enumerate(sorted_events, start=2):
        pos = 1 + int(round(t_sec * sfreq))
        vmrk_lines.append(f"Mk{idx}=Comment,{desc},{pos},1,0")
    vmrk_path.write_text("\n".join(vmrk_lines) + "\n", encoding="utf-8")

    ep_sec = 30.0
    ep_samps = int(round(ep_sec * sfreq))
    marker_rows: list[tuple[int, str, str, int, int]] = []
    for desc, t_sec in sorted_events:
        if t_sec < crop_offset_sec - 1e-6:
            continue
        pos = 1 + int(round((t_sec - crop_offset_sec) * sfreq))
        marker_rows.append((pos, "Comment", desc, pos, 1))

    for ei, st in enumerate(stage_plan):
        ep_t_sec = ei * ep_sec
        if ep_t_sec < crop_offset_sec - 1e-6:
            continue
        pos = 1 + int(round((ep_t_sec - crop_offset_sec) * sfreq))
        label = f"{st}+MA" if ei in ma_epochs else st
        marker_rows.append((pos, "Sleep Stage", label, pos, ep_samps))

    # Place Comment triggers before Sleep Stage entries when sharing the exact sample position.
    marker_rows.sort(key=lambda r: (r[0], 0 if r[1] != "Sleep Stage" else 1))
    interval_ms = 1000.0 / sfreq
    mk_lines = [
        f"Sampling rate: {int(round(sfreq))} Hz, SamplingInterval: {interval_ms:.3f} ms",
        "Type, Description, Position, Length, Channel",
    ]
    for _, mtype, desc, pos, length in marker_rows:
        mk_lines.append(f"{mtype}, {desc}, {pos}, {length}, All")
    markers_path.write_text("\n".join(mk_lines) + "\n", encoding="utf-8")

    return {
        "vhdr": vhdr_path,
        "vmrk": vmrk_path,
        "eeg": eeg_path,
        "markers": markers_path,
    }


def _sanitize_prefix(raw_prefix: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", (raw_prefix or "").strip()).strip("_")
    return cleaned or "Demo"


def _plan_30min() -> list[str]:
    plan = (
        ["W"] * 6
        + ["N1"] * 3
        + ["N2"] * 13
        + ["N3"] * 8
        + ["W"] * 2
        + ["N1"] * 3
        + ["N2"] * 9
        + ["REM"] * 10
        + ["W"] * 6
    )
    assert len(plan) == 60
    return plan


def _plan_60min() -> list[str]:
    plan = (
        ["W"] * 6
        + ["N1"] * 6
        + ["N2"] * 18
        + ["N3"] * 12
        + ["W"] * 3
        + ["N1"] * 4
        + ["N2"] * 25
        + ["W"] * 3
        + ["N1"] * 4
        + ["N2"] * 6
        + ["REM"] * 23
        + ["W"] * 10
    )
    assert len(plan) == 120
    return plan


def _plan_90min() -> list[str]:
    plan = (
        _plan_60min()
        + ["N1"] * 4
        + ["N2"] * 24
        + ["N3"] * 10
        + ["N2"] * 6
        + ["REM"] * 12
        + ["W"] * 4
    )
    assert len(plan) == 180
    return plan


def _build_recording_spec(
    rec_index: int,
    duration_min: int,
    layout: str,
    name_prefix: str,
    include_events: bool,
    include_artifacts: bool,
) -> dict[str, Any]:
    """Build stage plan, events, artifacts, and folder/stem metadata for one recording."""
    if duration_min == 30:
        stage_plan = _plan_30min()
        base_events = [
            ("LightsOff", 120.0),
            ("Start_Music_Happy", 750.0),
            ("Start_DreamReport", 900.0),
            ("Stop_DreamReport", 960.0),
            ("Stop_Music_Sad", 1470.0),
            ("Start_DreamReport", 1620.0),
            ("Stop_DreamReport", 1710.0),
        ]
        stims = [(750.0, 900.0), (1470.0, 1620.0)]
        arts = {"movement": 450.0, "emg_burst": 1280.0}
        ma_epochs = {14, 40}
    elif duration_min == 90:
        stage_plan = _plan_90min()
        base_events = [
            ("LightsOff", 120.0),
            ("Start_Music_Happy", 1020.0),
            ("Start_DreamReport", 1260.0),
            ("Stop_DreamReport", 1350.0),
            ("Stop_Music_Sad", 1980.0),
            ("Start_DreamReport", 2220.0),
            ("Stop_DreamReport", 2310.0),
            ("Start_Music_Happy", 3060.0),
            ("Start_DreamReport", 3300.0),
            ("Stop_DreamReport", 3390.0),
            ("Stop_Music_Sad", 4680.0),
            ("Start_DreamReport", 4920.0),
            ("Stop_DreamReport", 5010.0),
        ]
        stims = [(1020.0, 1260.0), (1980.0, 2220.0), (3060.0, 3300.0), (4680.0, 4920.0)]
        arts = {"movement": 735.0, "step": 2100.0, "emg_burst": 4800.0}
        ma_epochs = {18, 58, 138}
    else:
        stage_plan = _plan_60min()
        base_events = [
            ("LightsOff", 120.0),
            ("Start_Music_Happy", 1020.0),
            ("Start_DreamReport", 1260.0),
            ("Stop_DreamReport", 1350.0),
            ("Stop_Music_Sad", 1980.0),
            ("Start_DreamReport", 2220.0),
            ("Stop_DreamReport", 2310.0),
            ("Start_Music_Happy", 3060.0),
            ("Start_DreamReport", 3300.0),
            ("Stop_DreamReport", 3390.0),
        ]
        stims = [(1020.0, 1260.0), (1980.0, 2220.0), (3060.0, 3300.0)]
        arts = {"movement": 735.0, "step": 825.0, "emg_burst": 920.0}
        ma_epochs = {18, 58}

    # In mixed layout, rec 1 stays flat/uncropped while rec 2+ use BIDS + LightsOff cropping to exercise both modes.
    use_bids = (layout == "bids") or (layout == "mixed" and rec_index >= 2)
    safe_prefix = _sanitize_prefix(name_prefix)
    if use_bids:
        sub_rel = Path(f"sub-{rec_index:02d}") / "ses-01"
        raw_stem = f"sub-{rec_index:02d}_ses-01_task-sleep_eeg"
        markers_stem = f"sub-{rec_index:02d}_ses-01_task-sleep_eeg_Scored"
        crop_offset_sec = 120.0
    else:
        sub_rel = Path(".")
        suffix = "Baseline_Night" if rec_index == 1 else f"Night_{rec_index:02d}"
        raw_stem = f"{safe_prefix}{rec_index:02d}_{suffix}"
        markers_stem = raw_stem
        crop_offset_sec = 0.0

    if include_events:
        exp_events = base_events
        stim_intervals = stims
        ma_set = ma_epochs
    else:
        exp_events = [("LightsOff", 120.0)] if crop_offset_sec > 0.0 else []
        stim_intervals = []
        ma_set = set()

    artifact_times = arts if include_artifacts else {}
    day = 14 + rec_index
    start_ts = f"202601{day:02d}230000000000"

    return {
        "sub_rel": sub_rel,
        "raw_stem": raw_stem,
        "markers_stem": markers_stem,
        "stage_plan": stage_plan,
        "exp_events": exp_events,
        "stim_intervals": stim_intervals,
        "artifact_times": artifact_times,
        "ma_epochs": ma_set,
        "crop_offset_sec": crop_offset_sec,
        "start_timestamp": start_ts,
    }


def generate_demo_dataset(
    out_dir: str | Path = DEFAULT_DEMO_DIR,
    sfreq: int = 200,
    recordings: int = 2,
    seed: int = 42,
    duration_min: int | None = None,
    layout: str = "mixed",
    line_noise_hz: float = 50.0,
    include_artifacts: bool = True,
    include_events: bool = True,
    name_prefix: str = "Demo",
) -> list[dict[str, Path]]:
    """Generate 1 to 3 synthetic demo sleep recordings ready for Onera."""
    if sfreq < 100:
        raise ValueError("--sfreq must be >= 100 Hz so 50/60 Hz notch and 0.3-45 Hz bandpass stay valid.")
    if recordings < 1 or recordings > 3:
        raise ValueError("--recordings must be between 1 and 3.")
    if layout not in ("mixed", "flat", "bids"):
        raise ValueError("--layout must be one of: mixed, flat, bids.")

    root = Path(out_dir).expanduser()
    created: list[dict[str, Path]] = []

    for rec_idx in range(1, recordings + 1):
        if duration_min is None:
            rec_dur = 60 if rec_idx == 1 else 30
        else:
            rec_dur = int(duration_min)

        spec = _build_recording_spec(
            rec_index=rec_idx,
            duration_min=rec_dur,
            layout=layout,
            name_prefix=name_prefix,
            include_events=include_events,
            include_artifacts=include_artifacts,
        )
        rec_seed = seed + (rec_idx - 1) * 101
        data_uv = synthesize_psg(
            stage_plan=spec["stage_plan"],
            stim_intervals_sec=spec["stim_intervals"],
            artifact_times_sec=spec["artifact_times"],
            sfreq=float(sfreq),
            seed=rec_seed,
            line_noise_hz=float(line_noise_hz),
        )
        target_dir = root / spec["sub_rel"]
        paths = write_brainvision_and_markers(
            target_dir,
            raw_stem=str(spec["raw_stem"]),
            markers_stem=str(spec["markers_stem"]),
            sfreq=float(sfreq),
            data_uv=data_uv,
            stage_plan=spec["stage_plan"],
            ma_epochs=spec["ma_epochs"],
            exp_events_sec=spec["exp_events"],
            crop_offset_sec=float(spec["crop_offset_sec"]),
            start_timestamp=str(spec["start_timestamp"]),
        )
        created.append(paths)

    return created


def _estimate_size_mb(durations: list[int], sfreq: int, n_channels: int = len(CH_NAMES)) -> float:
    total_samples = sum(d * 60 * sfreq for d in durations)
    # Raw INT_16 .eeg payload size in MiB (n_channels * 2 bytes per sample).
    return (total_samples * max(1, n_channels) * 2) / (1024.0 * 1024.0)


def build_natural_stage_plan(
    duration_min: int,
    seed: int = 42,
    randomize: bool = False,
) -> list[str]:
    """Build a realistic 30-second-epoch sleep stage plan for any duration (1-240 min)."""
    dur = max(1, min(240, int(duration_min)))
    n_epochs = dur * 2
    rng = np.random.default_rng(seed)

    if not randomize:
        if dur == 30:
            return _plan_30min()
        if dur == 60:
            return _plan_60min()
        if dur == 90:
            return _plan_90min()

    # Very short recordings (1-19 min): compact representative arc
    if n_epochs < 40:
        weights = [("W", 0.14), ("N1", 0.12), ("N2", 0.30), ("N3", 0.18), ("REM", 0.16), ("W", 0.10)]
        if randomize:
            jitter = rng.uniform(0.7, 1.35, size=len(weights))
            raw_counts = [max(1, int(round(w * j * n_epochs))) for (_, w), j in zip(weights, jitter)]
        else:
            raw_counts = [max(1 if n_epochs >= 6 else 0, int(round(w * n_epochs))) for _, w in weights]
        plan: list[str] = []
        for (st, _), cnt in zip(weights, raw_counts):
            plan.extend([st] * cnt)
        if not plan:
            plan = ["W"] * n_epochs
        while len(plan) < n_epochs:
            plan.insert(len(plan) // 2, "N2")
        return plan[:n_epochs]

    # Ultradian cycles (~85-95 min per cycle, scaled smoothly to target n_epochs)
    plan = []
    # Initial sleep onset latency (4-12% Wake, 4-8% N1)
    init_w = max(2, min(12, int(round(n_epochs * (rng.uniform(0.03, 0.08) if randomize else 0.05)))))
    init_n1 = max(2, min(8, int(round(n_epochs * (rng.uniform(0.03, 0.07) if randomize else 0.04)))))
    end_w = max(2, min(12, int(round(n_epochs * (rng.uniform(0.04, 0.09) if randomize else 0.06)))))
    body_epochs = max(10, n_epochs - init_w - init_n1 - end_w)

    n_cycles = max(1, min(4, int(round(dur / 75.0))))
    cycle_len_base = body_epochs // n_cycles

    plan.extend(["W"] * init_w)
    plan.extend(["N1"] * init_n1)

    remaining = body_epochs
    for ci in range(n_cycles):
        c_len = remaining if ci == n_cycles - 1 else cycle_len_base
        remaining -= c_len
        # Earlier cycles have more N3; later cycles have more REM
        frac_progress = ci / max(1, n_cycles - 1) if n_cycles > 1 else 0.5
        n3_frac = max(0.05, 0.34 - 0.22 * frac_progress)
        rem_frac = min(0.36, 0.14 + 0.18 * frac_progress)
        if randomize:
            n3_frac *= float(rng.uniform(0.7, 1.3))
            rem_frac *= float(rng.uniform(0.75, 1.3))
        n3_cnt = max(2 if ci == 0 else 0, int(round(c_len * n3_frac)))
        rem_cnt = max(2, int(round(c_len * rem_frac)))
        wake_mid = 2 if (c_len >= 30 and (ci > 0 or randomize)) else 0
        n1_mid = 2 if (c_len >= 24 and ci > 0) else 0
        n2_pre = max(2, (c_len - n3_cnt - rem_cnt - wake_mid - n1_mid) * 2 // 3)
        n2_post = max(0, c_len - n3_cnt - rem_cnt - wake_mid - n1_mid - n2_pre)

        if ci > 0 and wake_mid:
            plan.extend(["W"] * wake_mid)
        if ci > 0 and n1_mid:
            plan.extend(["N1"] * n1_mid)
        plan.extend(["N2"] * n2_pre)
        plan.extend(["N3"] * n3_cnt)
        plan.extend(["N2"] * n2_post)
        plan.extend(["REM"] * rem_cnt)

    plan.extend(["W"] * end_w)
    if len(plan) < n_epochs:
        plan.extend(["W"] * (n_epochs - len(plan)))
    return plan[:n_epochs]


def auto_events_and_artifacts(
    stage_plan: list[str],
    include_events: bool = True,
    include_lightsoff: bool = True,
    include_dream_reports: bool = True,
    include_music: bool = True,
    artifact_types: list[str] | None = None,
    artifact_density: str = "low",
    seed: int = 42,
    custom_events: list[tuple[str, float]] | None = None,
) -> dict[str, Any]:
    """Derive bounded experimental events, +MA epochs, stim intervals, and artifact timestamps."""
    n_ep = max(1, len(stage_plan))
    total_sec = n_ep * 30.0
    rng = np.random.default_rng(seed + 19)

    exp_events: list[tuple[str, float]] = []
    stim_intervals: list[tuple[float, float]] = []
    ma_epochs: set[int] = set()

    if include_events:
        if include_lightsoff and total_sec >= 60.0:
            lo_t = 120.0 if total_sec >= 240.0 else round(total_sec * 0.08, 1)
            exp_events.append(("LightsOff", min(total_sec - 15.0, max(5.0, lo_t))))

        # Locate sleep transitions / REM / late N2 anchors for dream reports & music
        sleep_eps = [i for i, st in enumerate(stage_plan) if st in ("N2", "N3", "REM")]
        if sleep_eps:
            n_probes = 1 if total_sec < 1200 else (2 if total_sec < 2700 else 3)
            span_start = max(1, sleep_eps[0])
            span_end = max(span_start + 1, sleep_eps[-1])
            anchors = np.linspace(span_start + 1, span_end, num=n_probes + 2, dtype=int)[1:-1]
            for idx_a, ep_a in enumerate(anchors):
                t_center = min(total_sec - 30.0, max(30.0, ep_a * 30.0))
                if include_music:
                    stim_len = min(180.0, max(30.0, total_sec * 0.06))
                    t_s0 = max(15.0, t_center - stim_len)
                    t_s1 = min(total_sec - 20.0, t_center)
                    if t_s1 > t_s0 + 10.0:
                        label = "Start_Music_Happy" if idx_a % 2 == 0 else "Stop_Music_Sad"
                        exp_events.append((label, round(t_s0, 1)))
                        stim_intervals.append((round(t_s0, 1), round(t_s1, 1)))
                if include_dream_reports:
                    t_dr0 = min(total_sec - 18.0, max(20.0, t_center))
                    t_dr1 = min(total_sec - 5.0, t_dr0 + min(90.0, max(20.0, total_sec * 0.03)))
                    exp_events.append(("Start_DreamReport", round(t_dr0, 1)))
                    if t_dr1 > t_dr0 + 5.0:
                        exp_events.append(("Stop_DreamReport", round(t_dr1, 1)))

        # Micro-arousals (+MA) on sleep epochs (N1/N2/N3/REM)
        candidates = [i for i, st in enumerate(stage_plan) if st != "W"]
        if candidates:
            n_ma = max(1, min(6, n_ep // 40 or 1))
            chosen = rng.choice(candidates, size=min(n_ma, len(candidates)), replace=False)
            ma_epochs = {int(c) for c in chosen}

    if custom_events:
        for name, t_sec in custom_events:
            clean_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(name).strip()) or "Event"
            clamped_t = float(np.clip(float(t_sec), 0.0, max(0.0, total_sec - 1.0)))
            exp_events.append((clean_name, round(clamped_t, 2)))

    exp_events.sort(key=lambda x: x[1])

    # Spread selected artifact types evenly across the recording based on density
    active_types = [t for t in (artifact_types or []) if t in ("movement", "step", "emg_burst")]
    density = (artifact_density or "low").lower()
    if density == "high":
        count_per_type = max(2, min(12, int(round(total_sec / 480.0)) + 1))
    elif density == "medium":
        count_per_type = max(1, min(6, int(round(total_sec / 1200.0)) + 1))
    else:
        count_per_type = 1

    artifact_times: dict[str, list[float]] = {}
    if active_types and total_sec >= 15.0:
        margin = min(15.0, total_sec * 0.1)
        lo_t, hi_t = margin, max(margin + 2.0, total_sec - margin)
        for ti, art_kind in enumerate(active_types):
            times: list[float] = []
            for k in range(count_per_type):
                frac = (k + 0.35 + 0.22 * ti) / max(1.0, count_per_type)
                frac = min(0.96, max(0.04, frac % 1.0))
                jitter = float(rng.uniform(-0.04, 0.04)) * (hi_t - lo_t)
                t_art = float(np.clip(lo_t + frac * (hi_t - lo_t) + jitter, 3.0, total_sec - 3.0))
                times.append(round(t_art, 2))
            artifact_times[art_kind] = sorted(times)

    return {
        "exp_events": exp_events,
        "stim_intervals": stim_intervals,
        "ma_epochs": ma_epochs,
        "artifact_times": artifact_times,
    }


def _downsample_minmax(arr: np.ndarray, max_points: int) -> list[float]:
    """Decimate signal to chronological [min, max] pairs per bin so fast spikes stay visible."""
    n = int(arr.shape[0])
    if n <= max_points or max_points < 4:
        return np.round(arr, 2).tolist()
    n_bins = max_points // 2
    edges = np.linspace(0, n, n_bins + 1, dtype=int)
    out = np.empty(n_bins * 2, dtype=np.float64)
    for bi in range(n_bins):
        seg = arr[edges[bi] : edges[bi + 1]]
        if seg.size == 0:
            v = float(arr[min(n - 1, edges[bi])])
            out[2 * bi] = v
            out[2 * bi + 1] = v
        else:
            idx_min = int(np.argmin(seg))
            idx_max = int(np.argmax(seg))
            if idx_min <= idx_max:
                out[2 * bi] = seg[idx_min]
                out[2 * bi + 1] = seg[idx_max]
            else:
                out[2 * bi] = seg[idx_max]
                out[2 * bi + 1] = seg[idx_min]
    return np.round(out, 2).tolist()


def _channel_kind(ch: str) -> str:
    if ch.startswith("EOG"):
        return "eog"
    if ch.startswith("EMG"):
        return "emg"
    if ch in ("M1", "M2"):
        return "misc"
    return "eeg"


def synthesize_preview_epoch(
    stage_plan: list[str],
    epoch_idx: int,
    sfreq: float = 200.0,
    seed: int = 42,
    channels: list[str] | None = None,
    line_noise_hz: float = 50.0,
    line_noise_uv: float = 12.0,
    drift_uv: float = 20.0,
    pink_noise_uv: float = 1.6,
    band_gains: dict[str, float] | None = None,
    artifact_times_sec: dict[str, float | list[float]] | None = None,
    stim_intervals_sec: list[tuple[float, float]] | None = None,
    exp_events_sec: list[tuple[str, float]] | None = None,
    ma_epochs: set[int] | None = None,
    reference_mastoid: bool = False,
    window_sec: int = 30,
    max_points: int = 1200,
) -> dict[str, Any]:
    """Synthesize a fast single-epoch preview with Welch PSD band breakdown."""
    if not stage_plan:
        stage_plan = ["W"]
    n_ep = len(stage_plan)
    ep_idx = max(0, min(n_ep - 1, int(epoch_idx)))
    win_sec = 10 if int(window_sec) <= 10 else 30
    active_channels = _resolve_channels(channels)

    # Synthesize 1-to-3 epoch neighborhood so zero-phase filtering has clean boundaries
    lo_ep = max(0, ep_idx - 1)
    hi_ep = min(n_ep - 1, ep_idx + 1)
    sub_plan = stage_plan[lo_ep : hi_ep + 1]
    slice_t0 = lo_ep * 30.0
    slice_t1 = (hi_ep + 1) * 30.0
    local_ep_offset = ep_idx - lo_ep

    # Shift stims and artifacts into slice-local coordinates
    local_stims: list[tuple[float, float]] = []
    for t0, t1 in (stim_intervals_sec or []):
        if t1 >= slice_t0 and t0 <= slice_t1:
            local_stims.append((max(0.0, t0 - slice_t0), min(slice_t1 - slice_t0, t1 - slice_t0)))

    norm_arts = _normalize_artifact_times(artifact_times_sec)
    local_arts: dict[str, list[float]] = {}
    for k, times in norm_arts.items():
        shifted = [t - slice_t0 for t in times if (slice_t0 - 2.0) <= t <= (slice_t1 + 2.0)]
        if shifted:
            local_arts[k] = shifted

    # Include M1/M2 temporarily for linked-mastoid referencing even when deselected in UI; omitted from payload below.
    synth_channels = list(active_channels)
    if reference_mastoid:
        for m_ch in ("M1", "M2"):
            if m_ch not in synth_channels:
                synth_channels.append(m_ch)
        synth_channels = _resolve_channels(synth_channels)

    raw_uv = synthesize_psg(
        stage_plan=sub_plan,
        stim_intervals_sec=local_stims,
        artifact_times_sec=local_arts,
        sfreq=float(sfreq),
        seed=int(seed) + lo_ep * 17,
        line_noise_hz=float(line_noise_hz),
        channels=synth_channels,
        line_noise_uv=float(line_noise_uv),
        drift_uv=float(drift_uv),
        pink_noise_uv=float(pink_noise_uv),
        band_gains=band_gains,
    )

    ep_samps = int(round(30.0 * sfreq))
    win_samps = int(round(win_sec * sfreq))
    s0 = local_ep_offset * ep_samps
    s1 = min(raw_uv.shape[1], s0 + win_samps)
    win_uv = raw_uv[:, s0:s1].copy()

    if reference_mastoid:
        mastoid_indices = [i for i, ch in enumerate(synth_channels) if ch in ("M1", "M2")]
        if mastoid_indices:
            ref = np.mean(win_uv[mastoid_indices, :], axis=0)
            for i, ch in enumerate(synth_channels):
                if _channel_kind(ch) == "eeg":
                    win_uv[i, :] -= ref

    # Welch PSD on primary cortical EEG channel
    eeg_candidates = [i for i, ch in enumerate(synth_channels) if _channel_kind(ch) == "eeg"]
    psd_ch_idx = (
        synth_channels.index("C3")
        if "C3" in synth_channels
        else (eeg_candidates[0] if eeg_candidates else 0)
    )
    psd_ch_name = synth_channels[psd_ch_idx]
    sig_for_psd = win_uv[psd_ch_idx]
    nperseg = min(len(sig_for_psd), max(64, int(round(4.0 * sfreq))))
    freqs, psd = sp_signal.welch(sig_for_psd, fs=float(sfreq), nperseg=nperseg)
    trapz = getattr(np, "trapezoid", None) or np.trapz  # NumPy 2.0 removed np.trapz

    def _band_pwr(f_lo: float, f_hi: float) -> float:
        mask = (freqs >= f_lo) & (freqs < f_hi)
        if not np.any(mask):
            return 0.0
        return float(trapz(psd[mask], freqs[mask]))

    bands_abs = {
        "delta": _band_pwr(0.5, 4.0),
        "theta": _band_pwr(4.0, 8.0),
        "alpha": _band_pwr(8.0, 12.0),
        "sigma": _band_pwr(12.0, 15.0),
        "beta": _band_pwr(15.0, 30.0),
    }
    total_bp = sum(bands_abs.values()) + 1e-12
    psd_bands = {
        k: {"uv2": round(v, 2), "pct": round((v / total_bp) * 100.0, 1)}
        for k, v in bands_abs.items()
    }
    line_uv2 = _band_pwr(line_noise_hz - 1.5, line_noise_hz + 1.5) if line_noise_hz > 0 else 0.0

    ch_payload = []
    for ch in active_channels:
        idx = synth_channels.index(ch)
        samples = _downsample_minmax(win_uv[idx], max_points=max_points)
        ch_payload.append({"name": ch, "kind": _channel_kind(ch), "samples": samples})

    win_start_sec = ep_idx * 30.0
    win_end_sec = win_start_sec + win_sec
    events_in_win = [
        {"name": name, "t_sec": round(t_sec, 2), "rel_sec": round(t_sec - win_start_sec, 2)}
        for name, t_sec in (exp_events_sec or [])
        if win_start_sec <= t_sec <= win_end_sec
    ]
    arts_in_win = []
    for kind, times in norm_arts.items():
        for t_a in times:
            if win_start_sec <= t_a <= win_end_sec:
                arts_in_win.append(
                    {"kind": kind, "t_sec": round(t_a, 2), "rel_sec": round(t_a - win_start_sec, 2)}
                )

    return {
        "epoch_idx": ep_idx,
        "total_epochs": n_ep,
        "stage": stage_plan[ep_idx],
        "has_ma": ep_idx in (ma_epochs or set()),
        "start_sec": win_start_sec,
        "window_sec": win_sec,
        "sfreq": float(sfreq),
        "psd_channel": psd_ch_name,
        "psd_bands": psd_bands,
        "line_uv2": round(line_uv2, 2),
        "channels": ch_payload,
        "events_in_window": events_in_win,
        "artifacts_in_window": arts_in_win,
    }


def get_presets() -> list[dict[str, Any]]:
    """Return built-in step-by-step presets for the HTML5 Demo Generator."""
    plan_quick = _plan_60min()
    ev_quick = auto_events_and_artifacts(
        plan_quick,
        include_events=True,
        include_lightsoff=True,
        include_dream_reports=True,
        include_music=True,
        artifact_types=["movement", "step", "emg_burst"],
        artifact_density="low",
        seed=42,
    )
    # Use canonical quick events/ma for quick_demo preview fidelity
    quick_spec = _build_recording_spec(1, 60, "mixed", "Demo", True, True)

    plan_short = build_natural_stage_plan(15, seed=42, randomize=False)
    ev_short = auto_events_and_artifacts(
        plan_short,
        include_events=True,
        include_lightsoff=True,
        include_dream_reports=True,
        include_music=True,
        artifact_types=["movement", "emg_burst"],
        artifact_density="low",
        seed=42,
    )

    plan_cycle = _plan_90min()
    cycle_spec = _build_recording_spec(1, 90, "flat", "Demo", True, True)

    plan_bids = _plan_60min()
    bids_spec = _build_recording_spec(1, 60, "bids", "Demo", True, True)

    plan_scratch = ["W"] * 20

    return [
        {
            "id": "quick_demo",
            "title": "Quick Onera Demo",
            "badge": "Default",
            "summary": "2 recordings (60m flat + 30m BIDS) with 50 Hz noise, artifacts & events",
            "config": {
                "recordings": 2,
                "duration_min": 60,
                "layout": "mixed",
                "name_prefix": "Demo",
                "sfreq": 200,
                "seed": 42,
                "line_noise_hz": 50,
                "line_noise_uv": 12.0,
                "drift_uv": 20.0,
                "pink_noise_uv": 1.6,
                "channels": list(CH_NAMES),
                "band_gains": {"delta": 1.0, "theta": 1.0, "alpha": 1.0, "sigma": 1.0, "beta": 1.0, "eog": 1.0, "emg": 1.0},
                "artifact_types": ["movement", "step", "emg_burst"],
                "artifact_density": "low",
                "include_events": True,
                "include_lightsoff": True,
                "include_dream_reports": True,
                "include_music": True,
                "stage_plan": plan_quick,
                "ma_epochs": sorted(quick_spec["ma_epochs"]),
                "custom_events": [],
                "preview_events": [{"name": n, "t_sec": t} for n, t in quick_spec["exp_events"]],
                "preview_stims": list(quick_spec["stim_intervals"]),
                "preview_artifacts": ev_quick["artifact_times"],
            },
        },
        {
            "id": "short_15m",
            "title": "Short Test (15m)",
            "badge": "Fast ~1.8 MB",
            "summary": "1 compact 15-min recording covering all 5 stages for rapid pipeline checks",
            "config": {
                "recordings": 1,
                "duration_min": 15,
                "layout": "flat",
                "name_prefix": "Test",
                "sfreq": 200,
                "seed": 42,
                "line_noise_hz": 50,
                "line_noise_uv": 10.0,
                "drift_uv": 15.0,
                "pink_noise_uv": 1.6,
                "channels": list(CH_NAMES),
                "band_gains": {"delta": 1.0, "theta": 1.0, "alpha": 1.0, "sigma": 1.0, "beta": 1.0, "eog": 1.0, "emg": 1.0},
                "artifact_types": ["movement", "emg_burst"],
                "artifact_density": "low",
                "include_events": True,
                "include_lightsoff": True,
                "include_dream_reports": True,
                "include_music": True,
                "stage_plan": plan_short,
                "ma_epochs": sorted(ev_short["ma_epochs"]),
                "custom_events": [],
            },
        },
        {
            "id": "cycle_90m",
            "title": "Full Cycle (90m)",
            "badge": "250 Hz",
            "summary": "1 clinical 90-min sleep cycle with 4 DreamReport/Music windows & artifacts",
            "config": {
                "recordings": 1,
                "duration_min": 90,
                "layout": "flat",
                "name_prefix": "Cycle",
                "sfreq": 250,
                "seed": 42,
                "line_noise_hz": 50,
                "line_noise_uv": 12.0,
                "drift_uv": 20.0,
                "pink_noise_uv": 1.6,
                "channels": list(CH_NAMES),
                "band_gains": {"delta": 1.0, "theta": 1.0, "alpha": 1.0, "sigma": 1.0, "beta": 1.0, "eog": 1.0, "emg": 1.0},
                "artifact_types": ["movement", "step", "emg_burst"],
                "artifact_density": "medium",
                "include_events": True,
                "include_lightsoff": True,
                "include_dream_reports": True,
                "include_music": True,
                "stage_plan": plan_cycle,
                "ma_epochs": sorted(cycle_spec["ma_epochs"]),
                "custom_events": [],
            },
        },
        {
            "id": "bids_study",
            "title": "BIDS 3-Night Study",
            "badge": "60 Hz US",
            "summary": "3 BIDS sub-XX/ses-01 nights (60m each), 250 Hz, 60 Hz hum & LightsOff crop",
            "config": {
                "recordings": 3,
                "duration_min": 60,
                "layout": "bids",
                "name_prefix": "Study",
                "sfreq": 250,
                "seed": 101,
                "line_noise_hz": 60,
                "line_noise_uv": 12.0,
                "drift_uv": 20.0,
                "pink_noise_uv": 1.6,
                "channels": list(CH_NAMES),
                "band_gains": {"delta": 1.0, "theta": 1.0, "alpha": 1.0, "sigma": 1.0, "beta": 1.0, "eog": 1.0, "emg": 1.0},
                "artifact_types": ["movement", "step", "emg_burst"],
                "artifact_density": "medium",
                "include_events": True,
                "include_lightsoff": True,
                "include_dream_reports": True,
                "include_music": True,
                "stage_plan": plan_bids,
                "ma_epochs": sorted(bids_spec["ma_epochs"]),
                "custom_events": [],
            },
        },
        {
            "id": "from_scratch",
            "title": "From Scratch",
            "badge": "Clean Canvas",
            "summary": "10-min clean signal (0 Hz hum, 0 drift) ready to paint stages & tweak bands",
            "config": {
                "recordings": 1,
                "duration_min": 10,
                "layout": "flat",
                "name_prefix": "Synthetic",
                "sfreq": 200,
                "seed": 7,
                "line_noise_hz": 0,
                "line_noise_uv": 0.0,
                "drift_uv": 0.0,
                "pink_noise_uv": 1.2,
                "channels": list(CH_NAMES),
                "band_gains": {"delta": 1.0, "theta": 1.0, "alpha": 1.0, "sigma": 1.0, "beta": 1.0, "eog": 1.0, "emg": 1.0},
                "artifact_types": [],
                "artifact_density": "low",
                "include_events": False,
                "include_lightsoff": False,
                "include_dream_reports": False,
                "include_music": False,
                "stage_plan": plan_scratch,
                "ma_epochs": [],
                "custom_events": [],
            },
        },
    ]


def generate_custom_dataset(
    config: dict[str, Any],
    progress_cb: Callable[[float, str], None] | None = None,
) -> list[dict[str, Path]]:
    """Generate 1-5 customizable BrainVision + .Markers recordings from web UI settings."""
    out_dir = Path(str(config.get("out_dir") or DEFAULT_DEMO_DIR)).expanduser().resolve()
    preset_id = str(config.get("preset_id") or "")
    is_modified = bool(config.get("is_modified", True))

    # Unmodified quick_demo delegates to generate_demo_dataset for bit-for-bit parity with CLI defaults.
    if preset_id == "quick_demo" and not is_modified:
        if progress_cb:
            progress_cb(0.15, "Synthesizing canonical Quick Onera Demo (60m flat + 30m BIDS)...")
        created = generate_demo_dataset(
            out_dir=out_dir,
            sfreq=int(config.get("sfreq", 200)),
            recordings=2,
            seed=int(config.get("seed", 42)),
            duration_min=None,
            layout="mixed",
            line_noise_hz=float(config.get("line_noise_hz", 50.0)),
            include_artifacts=True,
            include_events=True,
            name_prefix=str(config.get("name_prefix") or "Demo"),
        )
        if progress_cb:
            progress_cb(1.0, "Export complete.")
        return created

    sfreq = int(config.get("sfreq", 200))
    if sfreq < 100 or sfreq > 1000:
        raise ValueError("Sampling frequency must be between 100 and 1000 Hz.")
    recordings = int(config.get("recordings", 1))
    if recordings < 1 or recordings > 5:
        raise ValueError("Number of recordings must be between 1 and 5.")
    layout = str(config.get("layout") or "flat")
    if layout not in ("mixed", "flat", "bids"):
        raise ValueError("Layout must be mixed, flat, or bids.")

    seed = int(config.get("seed", 42))
    safe_prefix = _sanitize_prefix(str(config.get("name_prefix") or "Demo"))
    active_channels = _resolve_channels(config.get("channels"))

    raw_plan = config.get("stage_plan")
    if isinstance(raw_plan, list) and len(raw_plan) >= 2:
        stage_plan = [s if s in VALID_STAGES else "W" for s in raw_plan]
    else:
        dur_min = int(config.get("duration_min", 15))
        stage_plan = build_natural_stage_plan(dur_min, seed=seed)

    ma_in = config.get("ma_epochs") or []
    ma_epochs_base = {int(i) for i in ma_in if 0 <= int(i) < len(stage_plan)}

    custom_events_raw = config.get("custom_events") or []
    custom_events: list[tuple[str, float]] = []
    for ev in custom_events_raw:
        if isinstance(ev, dict):
            custom_events.append((str(ev.get("name") or "Event"), float(ev.get("t_sec", 0.0))))
        elif isinstance(ev, (list, tuple)) and len(ev) >= 2:
            custom_events.append((str(ev[0]), float(ev[1])))

    include_events = bool(config.get("include_events", True))
    include_lightsoff = bool(config.get("include_lightsoff", True))
    include_dream_reports = bool(config.get("include_dream_reports", True))
    include_music = bool(config.get("include_music", True))
    artifact_types = list(config.get("artifact_types") or [])
    artifact_density = str(config.get("artifact_density") or "low")
    line_noise_hz = float(config.get("line_noise_hz", 50.0))
    line_noise_uv = float(config.get("line_noise_uv", 12.0))
    drift_uv = float(config.get("drift_uv", 20.0))
    pink_noise_uv = float(config.get("pink_noise_uv", 1.6))
    band_gains = dict(config.get("band_gains") or {})

    created: list[dict[str, Path]] = []
    for rec_idx in range(1, recordings + 1):
        if progress_cb:
            progress_cb(
                (rec_idx - 1) / float(recordings),
                f"Synthesizing recording {rec_idx} of {recordings} ({len(stage_plan) * 0.5:.1f} min @ {sfreq} Hz)...",
            )

        rec_seed = seed + (rec_idx - 1) * 101
        ev_info = auto_events_and_artifacts(
            stage_plan=stage_plan,
            include_events=include_events,
            include_lightsoff=include_lightsoff,
            include_dream_reports=include_dream_reports,
            include_music=include_music,
            artifact_types=artifact_types,
            artifact_density=artifact_density,
            seed=rec_seed,
            custom_events=custom_events,
        )
        # Preserve explicit user-painted +MA epochs alongside auto +MA if events enabled
        rec_ma = set(ma_epochs_base)
        if include_events:
            rec_ma |= ev_info["ma_epochs"]

        use_bids = (layout == "bids") or (layout == "mixed" and rec_idx >= 2)
        if use_bids:
            sub_rel = Path(f"sub-{rec_idx:02d}") / "ses-01"
            raw_stem = f"sub-{rec_idx:02d}_ses-01_task-sleep_eeg"
            markers_stem = f"sub-{rec_idx:02d}_ses-01_task-sleep_eeg_Scored"
            lo_events = [t for n, t in ev_info["exp_events"] if n == "LightsOff"]
            crop_offset_sec = float(lo_events[0]) if lo_events else 0.0
        else:
            sub_rel = Path(".")
            suffix = "Baseline_Night" if rec_idx == 1 else f"Night_{rec_idx:02d}"
            raw_stem = f"{safe_prefix}{rec_idx:02d}_{suffix}"
            markers_stem = raw_stem
            crop_offset_sec = 0.0

        data_uv = synthesize_psg(
            stage_plan=stage_plan,
            stim_intervals_sec=ev_info["stim_intervals"],
            artifact_times_sec=ev_info["artifact_times"],
            sfreq=float(sfreq),
            seed=rec_seed,
            line_noise_hz=line_noise_hz,
            channels=active_channels,
            line_noise_uv=line_noise_uv,
            drift_uv=drift_uv,
            pink_noise_uv=pink_noise_uv,
            band_gains=band_gains,
        )

        day = 14 + rec_idx
        start_ts = f"202601{day:02d}230000000000"
        target_dir = out_dir / sub_rel
        paths = write_brainvision_and_markers(
            target_dir,
            raw_stem=raw_stem,
            markers_stem=markers_stem,
            sfreq=float(sfreq),
            data_uv=data_uv,
            stage_plan=stage_plan,
            ma_epochs=rec_ma,
            exp_events_sec=ev_info["exp_events"],
            crop_offset_sec=crop_offset_sec,
            start_timestamp=start_ts,
            ch_names=active_channels,
        )
        created.append(paths)

    if progress_cb:
        progress_cb(1.0, f"Exported {len(created)} recording(s) to {out_dir}")
    return created


def _pick_free_port(host: str) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


def launch_web_app(
    host: str = "127.0.0.1",
    port: int = 0,
    open_browser: bool = True,
    auto_exit: bool = True,
) -> int:
    """Launch the interactive HTML5 Onera Demo Generator web application."""
    if str(REPO_ROOT) not in sys.path:
        sys.path.insert(0, str(REPO_ROOT))

    import uvicorn
    from onera_demo.backend import app, lifecycle

    chosen_port = int(port) if int(port) > 0 else _pick_free_port(host)

    class _DemoServer(uvicorn.Server):
        def handle_exit(self, sig: int, frame: object) -> None:
            lifecycle.mark_shutting_down()
            super().handle_exit(sig, frame)

        def install_signal_handlers(self) -> None:
            super().install_signal_handlers()
            # Hook terminal close (SIGHUP) and Windows console/Hub stop (SIGBREAK) for clean SSE exit.
            for sig_name in ("SIGHUP", "SIGBREAK"):
                sig = getattr(signal, sig_name, None)
                if sig is not None:
                    try:
                        signal.signal(sig, self.handle_exit)
                    except (OSError, ValueError):
                        pass

    def _on_ready(srv: uvicorn.Server) -> None:
        url = f"http://{host}:{chosen_port}"
        for _ in range(300):
            if getattr(srv, "should_exit", False):
                return
            if getattr(srv, "started", False):
                if open_browser:
                    webbrowser.open(url)
                print(f"\nOnera Demo Generator is running at {url}", flush=True)
                if auto_exit:
                    print(
                        "Simply close your browser tab when you are finished (this window will close automatically).",
                        flush=True,
                    )
                else:
                    print(
                        "When you are finished, close the browser tab and click the X button to close this window.",
                        flush=True,
                    )
                return
            time.sleep(0.05)

    config = uvicorn.Config(
        app,
        host=host,
        port=chosen_port,
        log_level="warning",
        timeout_graceful_shutdown=2,
    )
    server = _DemoServer(config)

    lifecycle.configure(
        shutdown_callback=lambda: setattr(server, "should_exit", True),
        grace_seconds=5.0,
        enabled=auto_exit,
    )

    threading.Thread(target=_on_ready, args=(server,), daemon=True).start()

    try:
        server.run()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        lifecycle.mark_shutting_down()

    print("\nOnera Demo Generator stopped.", flush=True)
    return 0


def _prompt_text(prompt: str, default: str) -> str:
    raw = input(f"{prompt} [{default}]: ").strip()
    return raw if raw else default


def _prompt_yes_no(prompt: str, default: bool = True) -> bool:
    hint = "Y/n" if default else "y/N"
    while True:
        raw = input(f"{prompt} [{hint}]: ").strip().lower()
        if not raw:
            return default
        if raw in ("y", "yes"):
            return True
        if raw in ("n", "no"):
            return False
        print("  Please enter y or n.")


def _prompt_choice(prompt: str, choices: dict[str, tuple[str, object]], default_key: str) -> object:
    print(f"\n{prompt}")
    for key, (label, _) in choices.items():
        marker = " (default)" if key == default_key else ""
        print(f"  [{key}] {label}{marker}")
    while True:
        raw = input(f"Select option [{default_key}]: ").strip()
        chosen = raw if raw else default_key
        if chosen in choices:
            return choices[chosen][1]
        valid = ", ".join(choices.keys())
        print(f"  Invalid selection. Please enter one of: {valid}")


def _prompt_int(prompt: str, default: int, min_val: int, max_val: int) -> int:
    while True:
        raw = input(f"{prompt} [{default}]: ").strip()
        if not raw:
            return default
        try:
            val = int(raw)
        except ValueError:
            print("  Please enter a whole number.")
            continue
        if min_val <= val <= max_val:
            return val
        print(f"  Please enter a number between {min_val} and {max_val}.")


def run_interactive_wizard() -> argparse.Namespace:
    """Interactive, plain-ASCII console wizard for non-coding users."""
    print("============================================================")
    print("  Onera Synthetic Demo Data Generator")
    print("============================================================")
    print("Creates realistic 12-channel BrainVision (.vhdr/.eeg/.vmrk)")
    print("and scored .Markers files so you can test Onera immediately.")

    mode = _prompt_choice(
        "Choose a setup mode:",
        {
            "1": ("Quick preset (2 recordings: 60m flat + 30m BIDS, 200 Hz, 50 Hz noise, artifacts)", "quick"),
            "2": ("Custom setup (personalize count, duration, folder layout, noise, and artifacts)", "custom"),
        },
        default_key="1",
    )

    print("\nWhere should the demo recordings be saved?")
    print(f"  Default folder: {DEFAULT_DEMO_DIR}")
    print("  Tip: Press Enter to use the default folder, or paste any folder path.")
    raw_out = input("Output folder [Enter = default]: ").strip().strip('"').strip("'")
    out_path = Path(raw_out).expanduser() if raw_out else DEFAULT_DEMO_DIR
    out_resolved = out_path.resolve()

    if out_resolved.exists() and any(out_resolved.rglob("*.vhdr")):
        print(f"  Note: Existing .vhdr demo files were found in {out_resolved} (matching names will be updated).")

    if mode == "quick":
        recordings = 2
        duration_min = None
        layout = "mixed"
        sfreq = 200
        line_noise_hz = 50.0
        include_artifacts = True
        include_events = True
        prefix = "Demo"
        seed = 42
    else:
        recordings = _prompt_int("\nNumber of recordings to generate (1-3)", default=2, min_val=1, max_val=3)
        duration_min = int(
            _prompt_choice(
                "Recording duration:",
                {
                    "1": ("30 minutes (compact, fast test)", 30),
                    "2": ("60 minutes (standard night sample)", 60),
                    "3": ("90 minutes (extended full sleep cycle)", 90),
                },
                default_key="2",
            )  # type: ignore[arg-type]
        )
        layout = str(
            _prompt_choice(
                "Folder organization:",
                {
                    "1": ("Mixed (Recording 1 flat + Recording 2+ in BIDS sub-XX/ses-01)", "mixed"),
                    "2": ("Flat folder (all recordings directly in the output folder)", "flat"),
                    "3": ("BIDS subfolders (sub-01/ses-01, sub-02/ses-01, ...)", "bids"),
                },
                default_key="1",
            )
        )
        sfreq_choice = _prompt_choice(
            "Sampling rate:",
            {
                "1": ("200 Hz (compact, fast)", 200),
                "2": ("250 Hz (standard clinical)", 250),
                "3": ("500 Hz (high resolution)", 500),
                "4": ("Custom sampling rate (100-1000 Hz)", "custom"),
            },
            default_key="1",
        )
        if sfreq_choice == "custom":
            sfreq = _prompt_int("Enter custom sampling rate in Hz (100-1000)", default=200, min_val=100, max_val=1000)
        else:
            sfreq = int(sfreq_choice)  # type: ignore[arg-type]

        line_noise_hz = float(
            _prompt_choice(
                "Powerline noise:",
                {
                    "1": ("50 Hz (Europe / Asia)", 50.0),
                    "2": ("60 Hz (North America)", 60.0),
                    "3": ("None (0 Hz, clean signal)", 0.0),
                },
                default_key="1",
            )  # type: ignore[arg-type]
        )
        print()
        include_artifacts = _prompt_yes_no("Include transient artifacts (movement, step, EMG bursts)?", default=True)
        include_events = _prompt_yes_no("Include experimental events (DreamReport, Music) & +MA tags?", default=True)
        if layout in ("mixed", "flat"):
            prefix = _sanitize_prefix(_prompt_text("Recording name prefix (for flat files)", default="Demo"))
        else:
            prefix = "Demo"
        seed = _prompt_int("Random seed (for reproducible waveforms)", default=42, min_val=0, max_val=999999)

    durations = [60 if i == 1 else 30 for i in range(1, recordings + 1)] if duration_min is None else [duration_min] * recordings
    est_mb = _estimate_size_mb(durations, sfreq)

    print("\n------------------------------------------------------------")
    print("  Summary")
    print("------------------------------------------------------------")
    print(f"  Output folder   : {out_resolved}")
    print(f"  Recordings      : {recordings} ({', '.join(f'{d} min' for d in durations)})")
    print(f"  Folder layout   : {layout}")
    print(f"  Sampling rate   : {sfreq} Hz")
    print(f"  Line noise      : {'Disabled' if line_noise_hz == 0 else f'{int(line_noise_hz)} Hz'}")
    print(f"  Artifacts       : {'Included' if include_artifacts else 'Disabled'}")
    print(f"  Events & +MA    : {'Included' if include_events else 'Minimal'}")
    print(f"  Estimated size  : ~{est_mb:.1f} MB")
    print("------------------------------------------------------------")

    if not _prompt_yes_no("Generate demo dataset now?", default=True):
        print("Cancelled. No files were written.")
        raise SystemExit(0)

    return argparse.Namespace(
        out=str(out_resolved),
        sfreq=sfreq,
        recordings=recordings,
        seed=seed,
        duration=duration_min,
        layout=layout,
        line_noise=line_noise_hz,
        no_artifacts=not include_artifacts,
        no_events=not include_events,
        prefix=prefix,
        interactive=True,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Launch the interactive Onera Demo Data Generator web app or generate via CLI."
    )
    parser.add_argument(
        "--web",
        action="store_true",
        help="Launch the interactive HTML5 web app in your browser (default when no CLI flags are given)",
    )
    parser.add_argument(
        "--cli",
        action="store_true",
        help="Run non-interactively in the terminal instead of opening the web app",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Web server host interface (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=0, help="Web server TCP port (default: 0 = automatic free port)")
    parser.add_argument("--no-browser", action="store_true", help="Do not open the system browser automatically")
    parser.add_argument(
        "--no-auto-exit",
        action="store_true",
        help="Disable automatic shutdown when the browser tab closes",
    )
    parser.add_argument(
        "--out",
        default=str(DEFAULT_DEMO_DIR),
        help=f"Output folder path for CLI mode (default: {DEFAULT_DEMO_DIR})",
    )
    parser.add_argument(
        "--sfreq",
        type=int,
        default=200,
        help="Sampling frequency in Hz (default: 200, must be >= 100)",
    )
    parser.add_argument(
        "--recordings",
        type=int,
        choices=[1, 2, 3],
        default=2,
        help="Number of demo recordings to generate: 1, 2, or 3 (default: 2)",
    )
    parser.add_argument(
        "--duration",
        type=int,
        choices=[30, 60, 90],
        default=None,
        help="Duration in minutes for each recording (default: 60m for Rec 1, 30m for Rec 2+)",
    )
    parser.add_argument(
        "--layout",
        choices=["mixed", "flat", "bids"],
        default="mixed",
        help="Folder structure: mixed (default), flat, or bids",
    )
    parser.add_argument(
        "--line-noise",
        type=float,
        choices=[0.0, 50.0, 60.0],
        default=50.0,
        help="Powerline noise frequency in Hz (0 disables, default: 50)",
    )
    parser.add_argument(
        "--no-artifacts",
        action="store_true",
        help="Disable synthetic movement, step, and EMG burst artifacts",
    )
    parser.add_argument(
        "--no-events",
        action="store_true",
        help="Disable experimental DreamReport/Music markers and +MA tags",
    )
    parser.add_argument(
        "--prefix",
        default="Demo",
        help="Filename prefix for flat recordings (default: Demo)",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=42,
        help="Random seed for reproducible synthetic waveforms (default: 42)",
    )
    parser.add_argument(
        "--interactive",
        action="store_true",
        help="Run the interactive terminal wizard instead of the HTML5 web app",
    )
    return parser


_CLI_GEN_FLAGS = {
    "--cli",
    "--out",
    "--sfreq",
    "--recordings",
    "--duration",
    "--layout",
    "--line-noise",
    "--no-artifacts",
    "--no-events",
    "--prefix",
    "--seed",
}


def main(argv: list[str] | None = None) -> None:
    raw_argv = sys.argv[1:] if argv is None else argv
    parser = build_parser()
    args = parser.parse_args(raw_argv)

    has_cli_gen_flag = any(
        tok.split("=", 1)[0] in _CLI_GEN_FLAGS for tok in raw_argv
    )

    if args.web or (not has_cli_gen_flag and not args.interactive):
        launch_web_app(
            host=args.host,
            port=args.port,
            open_browser=not args.no_browser,
            auto_exit=not args.no_auto_exit,
        )
        return

    if args.interactive:
        try:
            args = run_interactive_wizard()
        except (EOFError, KeyboardInterrupt):
            print("\nCancelled. No files were written.")
            return

    out_path = Path(args.out).expanduser().resolve()
    print(f"\nGenerating demo dataset in: {out_path} ...", flush=True)
    sessions = generate_demo_dataset(
        out_dir=out_path,
        sfreq=args.sfreq,
        recordings=args.recordings,
        seed=args.seed,
        duration_min=args.duration,
        layout=args.layout,
        line_noise_hz=args.line_noise,
        include_artifacts=not args.no_artifacts,
        include_events=not args.no_events,
        name_prefix=args.prefix,
    )

    total_bytes = sum(p.stat().st_size for s in sessions for p in s.values())
    print(f"\nDone! Generated {len(sessions)} demo recording(s) in: {out_path}")
    for i, s in enumerate(sessions, start=1):
        mb = s["eeg"].stat().st_size / (1024 * 1024)
        print(f"  [{i}] {s['vhdr']} ({mb:.1f} MB) | markers: {s['markers'].name}")
    print(f"Total disk size: {total_bytes / (1024 * 1024):.1f} MB")
    print("\nHow to open in Onera:")
    print(f"  - Onera SleepScorer   : set Raw EEG/PSG Data Path to: {out_path}")
    print(f"  - Onera PreAwakening  : set both Raw Data and Markers paths to: {out_path}")


if __name__ == "__main__":
    main()
