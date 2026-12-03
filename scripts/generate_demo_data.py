"""Generate synthetic 12-channel BrainVision polysomnography demo recordings for Onera.

Creates realistic multi-stage sleep EEG/EOG/EMG recordings (.vhdr, .eeg, .vmrk)
paired with scored .Markers files covering Wake, N1, N2, N3, and REM sleep,
optional 50/60 Hz line noise, common-mode mastoid drift, LightsOff /
dream-report / stimulus events, micro-arousal (+MA) annotations, and controlled
epoch artifacts so every workflow in Onera SleepScorer and Onera PreAwakening
can be tested locally.

Run interactively (no arguments):
    uv run python scripts/generate_demo_data.py

Or non-interactively via CLI flags:
    uv run python scripts/generate_demo_data.py --out demo_data --recordings 2 --sfreq 200
"""

from __future__ import annotations

import argparse
from pathlib import Path
import re
import sys

import numpy as np
from scipy import signal

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DEMO_DIR = REPO_ROOT / "demo_data"

CH_NAMES = ["F3", "F4", "C3", "C4", "P3", "P4", "O1", "O2", "EOG1", "EMG1", "M1", "M2"]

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
    scale = np.zeros_like(freqs)
    scale[1:] = 1.0 / (freqs[1:] ** (beta / 2.0))
    y = np.fft.irfft(spec * scale, n=n)
    return y / (np.std(y) + 1e-12)


def _band_noise(
    rng: np.random.Generator, n: int, sfreq: float, lo: float, hi: float
) -> np.ndarray:
    """Synthesize unit-variance band-limited noise via 4th-order zero-phase Butterworth filter."""
    nyq = sfreq / 2.0
    hi_eff = min(hi, nyq - 1.0)
    sos = signal.butter(4, [lo, hi_eff], btype="bandpass", fs=sfreq, output="sos")
    x = signal.sosfiltfilt(sos, rng.standard_normal(n))
    return x / (np.std(x) + 1e-12)


def synthesize_psg(
    stage_plan: list[str],
    stim_intervals_sec: list[tuple[float, float]],
    artifact_times_sec: dict[str, float],
    sfreq: float = 200.0,
    seed: int = 42,
    line_noise_hz: float = 50.0,
) -> np.ndarray:
    """Generate 12-channel PSG voltage data (in microvolts, shape 12 x n_times)."""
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
            eog[sl] = blinks + 8.0 * n_alpha[sl] + 6.0 * n_eog_slow[sl]
            emg[sl] = 28.0 * n_emg[sl] + 4.0 * n_pink_shared[sl]
        elif st == "N1":
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 7.0, 5.0, 10.0, 3.0, 1.5, 1.5, 4.0
            eog[sl] = 28.0 * n_eog_slow[sl] + 4.0 * n_theta[sl]
            emg[sl] = 7.5 * n_emg[sl] + 2.0 * n_pink_shared[sl]
        elif st == "N2":
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 14.0, 9.0, 9.0, 2.0, 5.0, 1.2, 5.0
            sp_env = np.zeros(ep_samps, dtype=np.float64)
            for st_s in np.arange(2.0, 28.0, 5.5):
                sp_env += np.exp(-0.5 * ((t_ep - st_s) / 0.40) ** 2)
            kc_center = 10.0 + (ei % 3) * 4.0
            kt = t_ep - kc_center
            kc = -65.0 * np.exp(-0.5 * (kt / 0.14) ** 2) + 35.0 * np.exp(-0.5 * ((kt - 0.38) / 0.18) ** 2)
            spindle_burst = 18.0 * sp_env * n_sigma[sl]
            eog[sl] = 6.0 * n_sdelta[sl] + 4.0 * n_eog_slow[sl]
            emg[sl] = 4.5 * n_emg[sl] + 1.2 * n_pink_shared[sl]
        elif st == "N3":
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 56.0, 18.0, 10.0, 2.0, 3.0, 1.0, 8.0
            eog[sl] = 20.0 * n_sdelta[sl] + 4.0 * n_eog_slow[sl]
            emg[sl] = 3.5 * n_emg[sl] + 1.0 * n_pink_shared[sl]
        else:  # REM
            a_sd, a_fd, a_th, a_al, a_sg, a_be, a_pk = 4.0, 5.0, 10.0, 2.5, 1.0, 1.5, 4.0
            rems = np.zeros(ep_samps, dtype=np.float64)
            for rt0 in np.arange(2.5, 27.5, 5.5):
                rt = t_ep - rt0
                sign = 1.0 if int(round(rt0 * 10 + ei)) % 2 == 0 else -1.0
                rems += sign * 45.0 * np.exp(-0.5 * (rt / 0.18) ** 2) * np.sin(2.0 * np.pi * 1.2 * rt)
            eog[sl] = rems + 14.0 * n_eog_rem[sl] + 4.0 * n_theta[sl]
            emg[sl] = 0.7 * n_emg[sl] + 0.3 * n_pink_shared[sl]

        for ci, ch in enumerate(CH_NAMES[:n_eeg]):
            w_del, w_th, w_al, w_sg, w_be = SPATIAL_WEIGHTS[ch]
            sig = (
                (w_del * a_sd) * n_sdelta[sl]
                + (w_del * a_fd) * n_fdelta[sl]
                + (w_th * a_th) * n_theta[sl]
                + (w_al * a_al) * n_alpha[sl]
                + (w_sg * a_sg) * n_sigma[sl]
                + (w_be * a_be) * n_beta[sl]
                + a_pk * n_pink_shared[sl]
            )
            if st == "N2":
                sig = sig + (w_sg * spindle_burst) + (0.9 * w_del * kc)
            eeg_base[ci, sl] = sig

    # Add subtle independent pink sensor noise per EEG electrode
    for ci in range(n_eeg):
        eeg_base[ci] += 1.6 * _pink_noise(rng, n_times, sfreq, beta=1.2)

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
                    eeg_base[ci, sl_stim] += env * 9.0 * n_theta[sl_stim]
                if ch.startswith(("P", "O")):
                    eeg_base[ci, sl_stim] += env * 7.5 * n_alpha[sl_stim]

    # Inject controlled transient artifacts inside pre-awakening windows
    if "movement" in artifact_times_sec:
        a_t = artifact_times_sec["movement"]
        c_idx = int(round(a_t * sfreq))
        half_w = int(round(1.2 * sfreq))
        i0, i1 = max(0, c_idx - half_w), min(n_times, c_idx + half_w)
        if i1 > i0:
            tt = np.linspace(-1.0, 1.0, i1 - i0)
            burst = 290.0 * np.exp(-2.5 * tt ** 2) * np.sin(2.0 * np.pi * 2.2 * tt)
            eeg_base[0, i0:i1] += burst
            eeg_base[1, i0:i1] += 0.85 * burst

    if "step" in artifact_times_sec:
        s_idx = min(n_times - 10, max(10, int(round(artifact_times_sec["step"] * sfreq))))
        pop = 260.0 * np.exp(-np.arange(int(round(0.4 * sfreq))) / max(1.0, 0.08 * sfreq))
        end_p = min(n_times, s_idx + len(pop))
        eeg_base[2, s_idx:end_p] += pop[: end_p - s_idx]

    if "emg_burst" in artifact_times_sec:
        e_idx = int(round(artifact_times_sec["emg_burst"] * sfreq))
        half_w = int(round(1.0 * sfreq))
        i0, i1 = max(0, e_idx - half_w), min(n_times, e_idx + half_w)
        if i1 > i0:
            env_e = np.hanning(i1 - i0)
            emg[i0:i1] += env_e * 95.0 * n_emg[i0:i1]

    # Add common-mode mastoid drift + optional line noise
    drift = 20.0 * np.sin(2.0 * np.pi * 0.35 * t) + 10.0 * np.sin(2.0 * np.pi * 0.12 * t)
    if line_noise_hz > 0 and line_noise_hz < (sfreq / 2.0):
        line_hum = 12.0 * np.sin(2.0 * np.pi * float(line_noise_hz) * t)
    else:
        line_hum = np.zeros(n_times, dtype=np.float64)

    m1 = drift + 1.0 * _pink_noise(rng, n_times, sfreq, beta=1.0)
    m2 = drift + 1.0 * _pink_noise(rng, n_times, sfreq, beta=1.0)

    out_uv = np.zeros((len(CH_NAMES), n_times), dtype=np.float64)
    out_uv[:n_eeg] = eeg_base + drift[None, :] + line_hum[None, :]
    out_uv[8] = eog + 0.5 * line_hum
    out_uv[9] = emg + 0.6 * line_hum
    out_uv[10] = m1
    out_uv[11] = m2
    return out_uv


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
) -> dict[str, Path]:
    """Write INT_16 BrainVision triplet (.vhdr/.eeg/.vmrk) and paired .Markers CSV."""
    out_dir.mkdir(parents=True, exist_ok=True)
    eeg_path = out_dir / f"{raw_stem}.eeg"
    vmrk_path = out_dir / f"{raw_stem}.vmrk"
    vhdr_path = out_dir / f"{raw_stem}.vhdr"
    markers_path = out_dir / f"{markers_stem}.Markers"

    resolution_uv = 0.1
    scaled = np.clip(np.round(data_uv / resolution_uv), -32767, 32767).astype("<i2")
    scaled.T.tofile(eeg_path)

    interval_us = int(round(1_000_000.0 / sfreq))
    ch_lines = "\n".join(
        f"Ch{i + 1}={ch},,{resolution_uv},µV" for i, ch in enumerate(CH_NAMES)
    )
    vhdr_txt = (
        "Brain Vision Data Exchange Header File Version 1.0\n"
        "[Common Infos]\n"
        "Codepage=UTF-8\n"
        f"DataFile={eeg_path.name}\n"
        f"MarkerFile={vmrk_path.name}\n"
        "DataFormat=BINARY\n"
        "DataOrientation=MULTIPLEXED\n"
        f"NumberOfChannels={len(CH_NAMES)}\n"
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
) -> dict[str, object]:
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
            stage_plan=spec["stage_plan"],  # type: ignore[arg-type]
            stim_intervals_sec=spec["stim_intervals"],  # type: ignore[arg-type]
            artifact_times_sec=spec["artifact_times"],  # type: ignore[arg-type]
            sfreq=float(sfreq),
            seed=rec_seed,
            line_noise_hz=float(line_noise_hz),
        )
        target_dir = root / spec["sub_rel"]  # type: ignore[operator]
        paths = write_brainvision_and_markers(
            target_dir,
            raw_stem=str(spec["raw_stem"]),
            markers_stem=str(spec["markers_stem"]),
            sfreq=float(sfreq),
            data_uv=data_uv,
            stage_plan=spec["stage_plan"],  # type: ignore[arg-type]
            ma_epochs=spec["ma_epochs"],  # type: ignore[arg-type]
            exp_events_sec=spec["exp_events"],  # type: ignore[arg-type]
            crop_offset_sec=float(spec["crop_offset_sec"]),  # type: ignore[arg-type]
            start_timestamp=str(spec["start_timestamp"]),
        )
        created.append(paths)

    return created


def _estimate_size_mb(durations: list[int], sfreq: int) -> float:
    total_samples = sum(d * 60 * sfreq for d in durations)
    # 12 channels * 2 bytes per sample (INT_16) plus small header/marker overhead
    return (total_samples * len(CH_NAMES) * 2) / (1024.0 * 1024.0)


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
        description="Generate synthetic BrainVision + .Markers sleep EEG demo data for Onera."
    )
    parser.add_argument(
        "--out",
        default=str(DEFAULT_DEMO_DIR),
        help=f"Output folder path (default: {DEFAULT_DEMO_DIR})",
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
        help="Run the interactive setup wizard even when flags are passed",
    )
    return parser


def main(argv: list[str] | None = None) -> None:
    raw_argv = sys.argv[1:] if argv is None else argv
    parser = build_parser()
    if not raw_argv:
        try:
            args = run_interactive_wizard()
        except (EOFError, KeyboardInterrupt):
            print("\nCancelled. No files were written.")
            return
    else:
        args = parser.parse_args(raw_argv)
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
