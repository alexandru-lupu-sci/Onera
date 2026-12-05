"""Thread-safe session state, caching, background preprocessing/batch jobs, and CSV export manager."""

from __future__ import annotations

import datetime
import re
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import mne
import numpy as np
import pandas as pd
import yasa

from onera_prefs import get_pref, set_prefs
from onera_scorer.eeg_io import read_raw_eeg

from .analysis import (
    DEFAULT_REF_CANDIDATES,
    analyze_sleep_stages,
    apply_fir_oaconvolve_mt,
    build_topo_precomp,
    build_xlsx_bytes,
    classify_sleep_channels,
    compute_bandpower_table,
    compute_dynamic_topomap_data,
    compute_psd_curve_summary,
    compute_stft_spectrogram,
    compute_welch_psd_mt,
    compute_whole_night_hypnogram_payload,
    compute_whole_window_topomap_data,
    design_composite_fir_kernel,
    detect_marker_fs,
    detect_raw_fs,
    detect_vhdr_fs,
    df_to_records,
    evaluate_artifact_masks,
    extract_epoch_metrics,
    get_raw_marker_offset_sec,
    resolve_selected_bands,
    sanitize_json_value,
    scan_marker_file_fast,
    scan_sessions,
)

REPO_ROOT = Path(__file__).resolve().parent.parent


def _default_start_dir() -> str:
    """Return universal default directory across Windows ('C:\\') and macOS/Linux ('~')."""
    if sys.platform == "win32":
        return "C:\\"
    return "~"


def _normalize_user_path(raw_str: str | None, fallback: str = ".") -> Path:
    """Strip quotes, expand '~', and resolve relative paths against CWD or REPO_ROOT."""
    cleaned = str(raw_str or "").strip()
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ('"', "'"):
        cleaned = cleaned[1:-1].strip()
    if not cleaned:
        cleaned = fallback
    p = Path(cleaned).expanduser()
    if not p.is_absolute():
        cwd_p = Path.cwd() / p
        if cwd_p.exists():
            return cwd_p.resolve()
        repo_p = REPO_ROOT / p
        if repo_p.exists():
            return repo_p.resolve()
    return p


class PreAwakeningManager:
    """Thread-safe manager for PreAwakening discovery, preprocessing, spectral/topo/TFR state, and exports."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._jobs_lock = threading.Lock()
        default_dir = _default_start_dir()
        # Restore last-used folders from .onera_prefs.json; defer auto-scan until all attributes are initialized.
        saved_data_dir = get_pref("preawakening", "data_dir")
        saved_markers_dir = get_pref("preawakening", "markers_dir")
        self.data_dir: str = saved_data_dir or default_dir
        self.markers_dir: str = saved_markers_dir or saved_data_dir or default_dir
        self.scanned: bool = False
        self.recording_catalog: dict[str, dict[str, Any]] = {}
        self.all_unique_labels: list[str] = []

        self.current_recording_id: str | None = None
        self.current_session: dict[str, Any] | None = None
        self.current_meas_date: datetime.datetime | None = None
        self.detected_session_fs: int | None = None
        self.fs: float = 500.0

        self.available_channels: list[str] = []

        self.target_config: dict[str, Any] = {
            "awake_marker": "Start_DreamReport",
            "window_min": 10.0,
            "event_markers": [],
            "hypno_markers": [],
            "snap_to_wake": False,
            "snap_wake_tol_sec": 60.0,
        }
        self.wake_snap_summary: dict[str, Any] = {
            "enabled": False,
            "n_total": 0,
            "n_snapped": 0,
            "max_snap_sec": 60.0,
            "median_abs_shift_sec": 0.0,
        }

        self.df_markers: pd.DataFrame = pd.DataFrame()
        self.df_stages: pd.DataFrame = pd.DataFrame()
        self.awakenings: pd.DataFrame = pd.DataFrame()
        self.summary_df: pd.DataFrame = pd.DataFrame()
        self.stats_df: pd.DataFrame = pd.DataFrame()
        self.hypno_payload: dict[str, Any] | None = None
        self.current_night_labels: list[str] = []

        self.preprocess_config: dict[str, Any] = {
            "ref_channels": [],
            "bad_channels": [],
            "l_freq": 0.3,
            "h_freq": 45.0,
            "notch_freq": 50.0,
        }
        self.raw_segment_cache: dict[tuple[Any, ...], list[np.ndarray]] = {}
        self.preprocessed_segments: list[mne.io.BaseRaw] = []
        self.preprocessed_stale: bool = False
        self.preprocess_meta: dict[str, Any] | None = None
        self.filter_val_psd: dict[str, Any] | None = None

        self.active_segment_idx: int | None = None
        self.epoch_len: float = 4.0
        self.epoch_cache_bundle: dict[str, Any] | None = None
        self.clean_psd_bundle: dict[str, Any] | None = None
        self.rejected_intervals: list[tuple[float, float]] = []

        self.artifact_config: dict[str, float] = {
            "flat_uv": 0.5,
            "ptp_uv": 400.0,
            "step_uv_ms": 50.0,
            "emg_uv": 100.0,
        }
        self.last_artifact_payload: dict[str, Any] | None = None

        self.spectral_config: dict[str, str] = {
            "band_preset": "Clinical Sleep (SWA, Theta, Alpha, Spindles, Beta)",
            "power_norm": "Absolute (µV²)",
            "psd_agg": "Mean across epochs",
        }
        self.bp_df: pd.DataFrame = pd.DataFrame()
        self.selected_bands: list[tuple[float, float, str]] = resolve_selected_bands(
            self.spectral_config["band_preset"], self.preprocess_config["h_freq"]
        )
        self.last_spectral_payload: dict[str, Any] | None = None

        self.topo_config: dict[str, Any] = {
            "sub_win_sec": 30.0,
            "scale_mode": "Fixed Scale",
            "compare_stim": False,
            "slider_min": -5.0,
        }
        self.topo_precomp: dict[str, Any] | None = None
        self.topo_precomp_key: tuple[Any, ...] | None = None
        self.whole_topo_interp: dict[str, Any] | None = None
        self.whole_topo_interp_key: tuple[str, ...] | None = None

        self.tfr_config: dict[str, Any] = {
            "channels": [],
            "win_sec": 4,
            "fmax": 25,
            "cmap": "RdBu_r",
        }

        self.master_export_df: pd.DataFrame = pd.DataFrame()
        self.jobs: dict[str, dict[str, Any]] = {}

        if saved_data_dir:
            try:
                raw_p = _normalize_user_path(saved_data_dir, fallback=".")
                m_p = _normalize_user_path(self.markers_dir, fallback=str(raw_p)) if self.markers_dir else raw_p
                if raw_p.is_dir() and m_p.is_dir():
                    self.scan_directories(self.data_dir, self.markers_dir, persist=False)
            except Exception:
                pass

    def _create_job(self, kind: str, title: str) -> str:
        job_id = uuid.uuid4().hex[:12]
        with self._jobs_lock:
            self.jobs[job_id] = {
                "job_id": job_id,
                "kind": kind,
                "status": "running",
                "pct": 0,
                "title": title,
                "subtitle": "Initializing...",
                "error": None,
                "created_at": time.time(),
            }
        return job_id

    def _update_job(
        self,
        job_id: str,
        *,
        pct: int | None = None,
        subtitle: str | None = None,
        status: str | None = None,
        error: str | None = None,
    ) -> None:
        with self._jobs_lock:
            job = self.jobs.get(job_id)
            if job is None:
                return
            if pct is not None:
                job["pct"] = max(0, min(100, int(pct)))
            if subtitle is not None:
                job["subtitle"] = subtitle
            if status is not None:
                job["status"] = status
            if error is not None:
                job["error"] = error

    def get_job_status(self, job_id: str) -> dict[str, Any] | None:
        with self._jobs_lock:
            job = self.jobs.get(job_id)
            return dict(job) if job is not None else None

    def has_active_jobs(self) -> bool:
        with self._jobs_lock:
            return any(j.get("status") == "running" for j in self.jobs.values())

    def _clear_downstream_analysis_locked(self) -> None:
        self.preprocessed_segments = []
        self.preprocessed_stale = False
        self.preprocess_meta = None
        self.filter_val_psd = None
        self.active_segment_idx = None
        self.epoch_cache_bundle = None
        self.clean_psd_bundle = None
        self.rejected_intervals = []
        self.last_artifact_payload = None
        self.bp_df = pd.DataFrame()
        self.last_spectral_payload = None
        self.topo_precomp = None
        self.topo_precomp_key = None
        self.whole_topo_interp = None
        self.whole_topo_interp_key = None
        self.master_export_df = pd.DataFrame()

    def _invalidate_topo_precomp_locked(self) -> None:
        self.topo_precomp = None
        self.topo_precomp_key = None

    def _recompute_stages_and_hypno_locked(self, raw_hdr: Any = None) -> None:
        if self.current_session is None:
            self.df_markers = pd.DataFrame()
            self.df_stages = pd.DataFrame()
            self.awakenings = pd.DataFrame()
            self.summary_df = pd.DataFrame()
            self.stats_df = pd.DataFrame()
            self.hypno_payload = None
            self.current_night_labels = []
            return

        marker_path = self.current_session.get("marker_path")
        raw_path = self.current_session.get("raw_path") or self.current_session.get("vhdr_path")
        rec_label = self.current_session["label"]
        snap_on = bool(self.target_config.get("snap_to_wake", False))
        snap_tol = float(self.target_config.get("snap_wake_tol_sec", 60.0))
        self.df_markers, self.df_stages, self.awakenings, self.summary_df = analyze_sleep_stages(
            marker_path=marker_path,
            rec_label=rec_label,
            fs=self.fs,
            awake_marker=self.target_config["awake_marker"],
            window_min=self.target_config["window_min"],
            event_markers=self.target_config["event_markers"],
            snap_to_wake=snap_on,
            snap_wake_tol_sec=snap_tol,
            raw_path=raw_path,
            raw_hdr=raw_hdr,
        )
        if snap_on and not self.awakenings.empty and "Wake_Snapped" in self.awakenings.columns:
            sn_mask = self.awakenings["Wake_Snapped"].astype(bool)
            n_sn = int(sn_mask.sum())
            abs_shifts = [abs(float(v)) for v in self.awakenings.loc[sn_mask, "Wake_Snap_Sec"].tolist()]
            self.wake_snap_summary = {
                "enabled": True,
                "n_total": int(len(self.awakenings)),
                "n_snapped": n_sn,
                "max_snap_sec": snap_tol,
                "median_abs_shift_sec": round(float(np.median(abs_shifts)), 1) if abs_shifts else 0.0,
            }
        else:
            self.wake_snap_summary = {
                "enabled": snap_on,
                "n_total": int(len(self.awakenings)),
                "n_snapped": 0,
                "max_snap_sec": snap_tol,
                "median_abs_shift_sec": 0.0,
            }

        if self.df_markers.empty or "Type" not in self.df_markers.columns:
            self.current_night_labels = []
        else:
            non_stage = self.df_markers[~self.df_markers["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)]
            self.current_night_labels = [
                str(m).strip()
                for m in non_stage["Description"].dropna().unique().tolist()
                if str(m).strip() != ""
            ]

        valid_night_set = set(self.current_night_labels)
        cur_hypno = [m for m in self.target_config.get("hypno_markers", []) if m in valid_night_set]
        if not cur_hypno:
            awake_val = self.target_config["awake_marker"]
            events_set = set(self.target_config.get("event_markers", []))
            cur_hypno = [m for m in self.current_night_labels if m == awake_val or m in events_set]
        self.target_config["hypno_markers"] = cur_hypno

        self.hypno_payload, self.stats_df = compute_whole_night_hypnogram_payload(
            df_markers=self.df_markers,
            df_stages=self.df_stages,
            current_recording_label=rec_label,
            fs=self.fs,
            window_min=self.target_config["window_min"],
            awake_marker=self.target_config["awake_marker"],
            selected_hypno_markers=cur_hypno,
            raw_vmrk_path=self.current_session.get("vmrk_path"),
            marker_path=marker_path,
            awakenings=self.awakenings,
            snap_to_wake=snap_on,
            meas_date=self.current_meas_date,
        )

    def _load_recording_metadata_locked(self, recording_key: str) -> None:
        sess = self.recording_catalog.get(recording_key)
        if sess is None:
            raise FileNotFoundError(f"Recording not found: {recording_key}")
        self.current_recording_id = recording_key
        self.current_session = sess
        self.current_meas_date = None

        raw_path = sess.get("raw_path") or sess.get("vhdr_path")
        raw_hdr = None
        ch_names: list[str] = []
        if raw_path is not None and Path(raw_path).is_file():
            try:
                raw_hdr = read_raw_eeg(raw_path, preload=False)
                ch_names = list(raw_hdr.ch_names)
                m_dt = raw_hdr.info.get("meas_date")
                if isinstance(m_dt, datetime.datetime):
                    self.current_meas_date = m_dt
            except Exception:
                ch_names = ["M1", "M2"]
        else:
            ch_names = ["M1", "M2"]

        det_fs = detect_marker_fs(sess.get("marker_path"))
        if det_fs is None:
            det_fs = detect_raw_fs(raw_path, raw_hdr=raw_hdr)
        self.detected_session_fs = det_fs
        self.fs = float(det_fs if det_fs is not None else 500)

        self.available_channels = ch_names
        default_refs = [ch for ch in DEFAULT_REF_CANDIDATES if ch in ch_names][:2]
        self.preprocess_config["ref_channels"] = list(default_refs)
        self.preprocess_config["bad_channels"] = [
            ch for ch in self.preprocess_config.get("bad_channels", []) if ch in ch_names
        ]

        # Reset hypno markers to auto-sync with the new recording's markers
        self.target_config["hypno_markers"] = []
        self._clear_downstream_analysis_locked()
        self._recompute_stages_and_hypno_locked(raw_hdr=raw_hdr)

    def _serialize_session_overview_locked(self) -> dict[str, Any]:
        sess = self.current_session
        n_paired = sum(
            1 for s in self.recording_catalog.values() if (s.get("raw_path") or s.get("vhdr_path")) is not None
        )
        raw_path = (sess.get("raw_path") or sess.get("vhdr_path")) if sess else None
        has_raw = bool(raw_path is not None and Path(raw_path).is_file())
        raw_name = Path(raw_path).name if raw_path is not None else None
        return sanitize_json_value({
            "scanned": self.scanned,
            "data_dir": self.data_dir,
            "markers_dir": self.markers_dir,
            "n_recordings": len(self.recording_catalog),
            "n_paired": n_paired,
            "recordings": list(self.recording_catalog.keys()),
            "all_unique_labels": self.all_unique_labels,
            "current_recording_id": self.current_recording_id,
            "current_recording_label": sess["label"] if sess else None,
            "raw_name": raw_name,
            "has_raw": has_raw,
            "vhdr_name": raw_name,
            "has_vhdr": has_raw,
            "detected_session_fs": self.detected_session_fs,
            "fs": self.fs,
            "target_config": dict(self.target_config),
            "wake_snap_summary": dict(self.wake_snap_summary),
            "current_night_labels": self.current_night_labels,
            "n_awakenings": int(len(self.awakenings)),
            "summary_table": df_to_records(self.summary_df),
            "stats_table": df_to_records(self.stats_df),
            "hypnogram": self.hypno_payload,
            "available_channels": self.available_channels,
            "preprocess_config": dict(self.preprocess_config),
            "preprocessed_stale": self.preprocessed_stale,
            "has_preprocessed": len(self.preprocessed_segments) > 0,
        })

    def _compute_epoch_bundle_locked(self, segment_idx: int, epoch_len: float) -> None:
        if not self.preprocessed_segments:
            self.active_segment_idx = None
            self.epoch_cache_bundle = None
            return
        idx = max(0, min(int(segment_idx), len(self.preprocessed_segments) - 1))
        self.active_segment_idx = idx
        self.epoch_len = float(epoch_len)

        seg = self.preprocessed_segments[idx]
        eeg_ep, eeg_ptp, eeg_step, emg_ptp, eeg_picks, emg_picks, ep_samps = extract_epoch_metrics(
            seg, self.epoch_len
        )
        sfreq = float(seg.info["sfreq"])
        eeg_names = [seg.ch_names[p] for p in eeg_picks]
        emg_names = [seg.ch_names[p] for p in emg_picks]
        n_ep = int(eeg_ptp.shape[0])
        eeg_info = mne.pick_info(seg.info, eeg_picks) if len(eeg_picks) > 0 else None

        # Precompute per-epoch Welch PSD once (V^2/Hz -> uV^2/Hz) so artifact sliders and bandpower updates avoid re-running FFTs.
        freqs = np.empty(0, dtype=np.float64)
        all_ep_psd_uv = None
        if n_ep > 0 and len(eeg_picks) > 0:
            h_val = float(self.preprocess_config.get("h_freq") or 45.0)
            max_f = min(45.0, h_val)
            welch_samps = min(int(round(4.0 * sfreq)), ep_samps)
            overlap_samps = int(welch_samps * 0.50) if welch_samps < ep_samps else 0
            freqs, psd_v2 = compute_welch_psd_mt(
                eeg_ep, sfreq, nperseg=welch_samps, noverlap=overlap_samps, fmin=0.5, fmax=max_f
            )
            all_ep_psd_uv = psd_v2 * 1e12

        self.epoch_cache_bundle = {
            "eeg_ptp": eeg_ptp,
            "eeg_step": eeg_step,
            "emg_ptp": emg_ptp,
            "all_ep_psd_uv": all_ep_psd_uv,
            "freqs": freqs,
            "eeg_names": eeg_names,
            "emg_names": emg_names,
            "eeg_info": eeg_info,
            "sfreq": sfreq,
            "ep_dur": self.epoch_len,
            "n_ep": n_ep,
            "total_dur_min": float(seg.times[-1]) / 60.0 if len(seg.times) > 0 else 0.0,
        }

        valid_tfr = [ch for ch in self.tfr_config.get("channels", []) if ch in eeg_names]
        if not valid_tfr and eeg_names:
            valid_tfr = [ch for ch in ["F3", "F4", "C3", "C4"] if ch in eeg_names][:2] or eeg_names[:1]
        self.tfr_config["channels"] = valid_tfr

        # Snap default slider position to the last (most recent) experimental event in window, else midpoint.
        win_min = round(self.epoch_cache_bundle["total_dur_min"], 2) or float(self.target_config["window_min"])
        default_slider = round(-win_min / 2.0, 1)
        win_markers_summary: list[dict[str, Any]] = []
        if not self.awakenings.empty and not self.df_markers.empty:
            awake_pos = float(self.awakenings.iloc[idx]["Position"])
            prev_awake_pos = float(self.awakenings.iloc[idx - 1]["Position"]) if idx > 0 else 0.0
            cand = self.df_markers[
                (~self.df_markers["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)) &
                (self.df_markers["Position"] > prev_awake_pos) &
                (self.df_markers["Position"] < awake_pos)
            ]
            exp_set = set(self.target_config.get("event_markers", []))
            awake_lbl = str(self.target_config.get("awake_marker", ""))
            for _, m_row in cand.iterrows():
                desc = str(m_row["Description"]).strip()
                if awake_lbl and desc == awake_lbl and desc not in exp_set:
                    continue
                rel_m = (float(m_row["Position"]) - awake_pos) / self.fs / 60.0
                if -win_min <= rel_m <= 0.0 and desc:
                    win_markers_summary.append({"name": desc, "time_min": round(rel_m, 2)})
                    if desc in exp_set:
                        default_slider = round(float(np.clip(rel_m, -win_min, 0.0)), 1)
        self.topo_config["slider_min"] = default_slider
        self.topo_config["win_markers"] = win_markers_summary
        self._invalidate_topo_precomp_locked()

    def _evaluate_artifacts_locked(self) -> dict[str, Any]:
        bundle = self.epoch_cache_bundle
        if bundle is None:
            self.clean_psd_bundle = None
            self.rejected_intervals = []
            self.last_artifact_payload = {"status": "empty", "message": "No awakenings available."}
            return self.last_artifact_payload

        eeg_ptp = bundle["eeg_ptp"]
        eeg_step = bundle["eeg_step"]
        emg_ptp = bundle["emg_ptp"]
        all_psd_uv = bundle["all_ep_psd_uv"]
        freqs = bundle["freqs"]
        eeg_names = bundle["eeg_names"]
        emg_names = bundle["emg_names"]
        sfreq = bundle["sfreq"]
        ep_dur = bundle["ep_dur"]
        n_ep = bundle["n_ep"]
        total_dur_min = bundle["total_dur_min"]

        valid_idx, rej_mask, drop_counts, chan_fail_counts, emg_fail_counts, criterion_chan_counts = evaluate_artifact_masks(
            eeg_ptp,
            eeg_step,
            emg_ptp,
            sfreq,
            self.artifact_config["flat_uv"],
            self.artifact_config["ptp_uv"],
            self.artifact_config["step_uv_ms"],
            self.artifact_config["emg_uv"],
        )

        # Store rejected intervals in negative minutes relative to awakening to align with topomap/spectrogram axes.
        rejected_intervals: list[tuple[float, float]] = []
        for ri in np.flatnonzero(rej_mask):
            t0_min = ((int(ri) * ep_dur) / 60.0) - total_dur_min
            t1_min = (((int(ri) + 1) * ep_dur) / 60.0) - total_dur_min
            rejected_intervals.append((t0_min, t1_min))
        self.rejected_intervals = rejected_intervals

        clean_psd_uv = all_psd_uv[valid_idx] if all_psd_uv is not None else None
        n_clean = int(len(valid_idx))
        self.clean_psd_bundle = {
            "psd_uv": clean_psd_uv,
            "freqs": freqs,
            "ch_names": eeg_names,
            "eeg_info": bundle["eeg_info"],
            "ep_start_sec": valid_idx.astype(np.float64) * ep_dur,
            "ep_dur": ep_dur,
            "n_clean": n_clean,
        }

        all_diag_names = eeg_names + emg_names
        all_diag_counts = (
            np.concatenate([chan_fail_counts, emg_fail_counts])
            if (eeg_names or emg_names)
            else np.array([], dtype=int)
        )
        top_bad: list[dict[str, Any]] = []
        if len(all_diag_names) > 0 and np.any(all_diag_counts > 0):
            sorted_idx = np.argsort(all_diag_counts)[::-1][:5]
            for idx_ch in sorted_idx:
                if all_diag_counts[idx_ch] > 0:
                    top_bad.append({
                        "channel": all_diag_names[int(idx_ch)],
                        "pct": round(100.0 * float(all_diag_counts[idx_ch]) / max(1, n_ep), 1),
                        "count": int(all_diag_counts[idx_ch]),
                    })

        psd_before = compute_psd_curve_summary(all_psd_uv, freqs, use_median=False)
        psd_after = compute_psd_curve_summary(clean_psd_uv, freqs, use_median=False)

        def _top_criterion_channels(ch_list: list[str], counts_arr: np.ndarray | None) -> list[dict[str, Any]]:
            if not ch_list or counts_arr is None or len(counts_arr) == 0:
                return []
            order = np.argsort(counts_arr)[::-1]
            items: list[dict[str, Any]] = []
            for ci in order:
                cnt = int(counts_arr[int(ci)])
                if cnt > 0:
                    items.append({
                        "channel": ch_list[int(ci)],
                        "count": cnt,
                        "pct": round(100.0 * cnt / max(1, n_ep), 1),
                    })
            return items

        flat_v = float(self.artifact_config["flat_uv"])
        ptp_v = float(self.artifact_config["ptp_uv"])
        step_v = float(self.artifact_config["step_uv_ms"])
        emg_v = float(self.artifact_config["emg_uv"])
        artifact_breakdown: dict[str, dict[str, Any]] = {
            "Retained (Clean)": {
                "count": int(drop_counts.get("Retained (Clean)", 0)),
                "pct": round(100.0 * int(drop_counts.get("Retained (Clean)", 0)) / max(1, n_ep), 1),
                "reason": "Passed all 4 artifact checks across all EEG & EMG channels.",
                "channels": [],
            },
            "Min Amplitude (Flatline)": {
                "count": int(drop_counts.get("Min Amplitude (Flatline)", 0)),
                "pct": round(100.0 * int(drop_counts.get("Min Amplitude (Flatline)", 0)) / max(1, n_ep), 1),
                "reason": f"EEG peak-to-peak < {flat_v:g} µV (flat or detached electrode).",
                "channels": _top_criterion_channels(eeg_names, criterion_chan_counts.get("Min Amplitude (Flatline)")),
            },
            "Max Amplitude (PTP)": {
                "count": int(drop_counts.get("Max Amplitude (PTP)", 0)),
                "pct": round(100.0 * int(drop_counts.get("Max Amplitude (PTP)", 0)) / max(1, n_ep), 1),
                "reason": f"EEG peak-to-peak > {ptp_v:g} µV (gross movement / pop artifact).",
                "channels": _top_criterion_channels(eeg_names, criterion_chan_counts.get("Max Amplitude (PTP)")),
            },
            "Voltage Step": {
                "count": int(drop_counts.get("Voltage Step", 0)),
                "pct": round(100.0 * int(drop_counts.get("Voltage Step", 0)) / max(1, n_ep), 1),
                "reason": f"EEG sample-to-sample jump > {step_v:g} µV/ms (sharp transient).",
                "channels": _top_criterion_channels(eeg_names, criterion_chan_counts.get("Voltage Step")),
            },
            "EMG Activity": {
                "count": int(drop_counts.get("EMG Activity", 0)),
                "pct": round(100.0 * int(drop_counts.get("EMG Activity", 0)) / max(1, n_ep), 1),
                "reason": (
                    f"High-frequency EMG peak-to-peak > {emg_v:g} µV (muscle activity / arousal)."
                    if emg_names else "No EMG channels detected in recording."
                ),
                "channels": _top_criterion_channels(emg_names, criterion_chan_counts.get("EMG Activity")),
            },
        }

        self._invalidate_topo_precomp_locked()
        self.last_artifact_payload = sanitize_json_value({
            "status": "ok",
            "n_total": n_ep,
            "n_clean": n_clean,
            "retention_pct": round(100.0 * n_clean / max(1, n_ep), 1),
            "drop_counts": drop_counts,
            "artifact_breakdown": artifact_breakdown,
            "top_bad_channels": top_bad,
            "rejected_intervals": [[round(a, 5), round(b, 5)] for a, b in rejected_intervals],
            "psd_before": psd_before,
            "psd_after": psd_after,
            "total_dur_min": round(total_dur_min, 4),
            "eeg_channels": eeg_names,
        })
        return self.last_artifact_payload

    def _compute_spectral_locked(self) -> dict[str, Any]:
        h_val = float(self.preprocess_config.get("h_freq") or 45.0)
        self.selected_bands = resolve_selected_bands(self.spectral_config["band_preset"], h_val)
        is_rel = "Relative" in self.spectral_config["power_norm"]
        use_med = "Median" in self.spectral_config["psd_agg"]
        rec_label = self.current_session["label"] if self.current_session else ""

        self.bp_df = compute_bandpower_table(
            clean_psd_bundle=self.clean_psd_bundle,
            selected_bands=self.selected_bands,
            is_relative=is_rel,
            use_median=use_med,
            rec_label=rec_label,
            segment_idx=self.active_segment_idx,
            power_norm_label=self.spectral_config["power_norm"],
        )

        psd_curve = None
        if self.clean_psd_bundle is not None and self.clean_psd_bundle.get("n_clean", 0) > 0:
            psd_curve = compute_psd_curve_summary(
                self.clean_psd_bundle["psd_uv"],
                self.clean_psd_bundle["freqs"],
                use_median=use_med,
            )

        self._invalidate_topo_precomp_locked()
        awake_num = (self.active_segment_idx + 1) if self.active_segment_idx is not None else 1
        n_clean = self.clean_psd_bundle["n_clean"] if self.clean_psd_bundle else 0

        self.last_spectral_payload = sanitize_json_value({
            "status": "ok" if not self.bp_df.empty else "empty",
            "message": "" if not self.bp_df.empty else "No clean epochs available. Adjust artifact rejection criteria.",
            "band_preset": self.spectral_config["band_preset"],
            "power_norm": self.spectral_config["power_norm"],
            "psd_agg": self.spectral_config["psd_agg"],
            "selected_bands": [[float(lo), float(hi), name] for lo, hi, name in self.selected_bands],
            "table": df_to_records(self.bp_df),
            "psd_curve": psd_curve,
            "awakening_num": awake_num,
            "recording_label": rec_label,
            "n_clean": int(n_clean),
        })
        return self.last_spectral_payload

    def get_initial_state(self) -> dict[str, Any]:
        with self._lock:
            state = self._serialize_session_overview_locked()
            state["artifact_config"] = dict(self.artifact_config)
            state["spectral_config"] = dict(self.spectral_config)
            state["topo_config"] = dict(self.topo_config)
            state["tfr_config"] = dict(self.tfr_config)
            state["epoch_len"] = self.epoch_len
            state["active_segment_idx"] = self.active_segment_idx
            state["has_batch"] = not self.master_export_df.empty
            return state

    def scan_directories(self, data_dir: str, markers_dir: str, persist: bool = True) -> dict[str, Any]:
        raw_path = _normalize_user_path(data_dir, fallback=".")
        m_str = str(markers_dir or "").strip()
        marker_path = _normalize_user_path(m_str, fallback=str(raw_path)) if m_str else raw_path

        catalog = scan_sessions(raw_path, marker_path)
        # Persist only existing raw folders so typos or unmounted paths do not overwrite prefs.
        if persist and raw_path.is_dir():
            set_prefs(
                "preawakening",
                {"data_dir": str(raw_path), "markers_dir": str(marker_path)},
            )
        unique_labels: set[str] = set()
        for sess in catalog.values():
            _, lbls = scan_marker_file_fast(
                sess.get("marker_path"),
                raw_path=sess.get("raw_path") or sess.get("vhdr_path"),
                vmrk_path=sess.get("vmrk_path"),
            )
            unique_labels.update(lbls)
        unique_labels.discard("")
        sorted_labels = sorted(unique_labels)

        with self._lock:
            self.data_dir = str(raw_path)
            self.markers_dir = str(marker_path)
            self.scanned = True
            self.recording_catalog = catalog
            self.all_unique_labels = sorted_labels
            self.raw_segment_cache.clear()
            self._clear_downstream_analysis_locked()

            if sorted_labels:
                self.target_config["awake_marker"] = (
                    "Start_DreamReport" if "Start_DreamReport" in sorted_labels else sorted_labels[0]
                )
                self.target_config["event_markers"] = [
                    m for m in ("Start_Music_Happy", "Stop_Music_Sad") if m in sorted_labels
                ]
            else:
                self.target_config["awake_marker"] = "Start_DreamReport"
                self.target_config["event_markers"] = []

            keys = list(catalog.keys())
            if keys:
                self._load_recording_metadata_locked(keys[0])
            else:
                self.current_recording_id = None
                self.current_session = None
                self.current_meas_date = None
                self.detected_session_fs = None
                self.available_channels = []
                self._recompute_stages_and_hypno_locked()

            return self._serialize_session_overview_locked()

    def select_recording(self, recording_key: str) -> dict[str, Any]:
        with self._lock:
            self._load_recording_metadata_locked(recording_key)
            return self._serialize_session_overview_locked()

    def update_target_params(
        self,
        awake_marker: str,
        window_min: float,
        event_markers: list[str],
        fs: float,
        hypno_markers: list[str] | None = None,
        snap_to_wake: bool = False,
        snap_wake_tol_sec: float = 60.0,
    ) -> dict[str, Any]:
        with self._lock:
            prev_awake = self.target_config.get("awake_marker")
            prev_win = float(self.target_config.get("window_min", 10.0))
            prev_fs = float(self.fs)
            prev_snap = bool(self.target_config.get("snap_to_wake", False))
            prev_tol = float(self.target_config.get("snap_wake_tol_sec", 60.0))

            new_win = max(0.5, float(window_min))
            new_fs = max(1.0, float(fs))
            new_snap = bool(snap_to_wake)
            new_tol = max(5.0, min(600.0, float(snap_wake_tol_sec)))

            self.target_config["awake_marker"] = str(awake_marker)
            self.target_config["window_min"] = new_win
            self.target_config["event_markers"] = list(event_markers or [])
            self.target_config["snap_to_wake"] = new_snap
            self.target_config["snap_wake_tol_sec"] = new_tol
            if hypno_markers is not None:
                self.target_config["hypno_markers"] = list(hypno_markers)
            else:
                # Re-sync hypno defaults when targeting changes
                self.target_config["hypno_markers"] = []
            self.fs = new_fs

            if self.preprocessed_segments and (
                prev_awake != self.target_config["awake_marker"]
                or abs(prev_win - new_win) > 1e-6
                or abs(prev_fs - new_fs) > 1e-6
                or prev_snap != new_snap
                or (new_snap and abs(prev_tol - new_tol) > 1e-6)
            ):
                self.preprocessed_stale = True

            self._recompute_stages_and_hypno_locked()
            self._invalidate_topo_precomp_locked()
            return self._serialize_session_overview_locked()

    def update_hypno_markers(self, hypno_markers: list[str]) -> dict[str, Any]:
        with self._lock:
            valid = set(self.current_night_labels)
            self.target_config["hypno_markers"] = [m for m in hypno_markers if m in valid]
            if self.current_session is not None:
                self.hypno_payload, self.stats_df = compute_whole_night_hypnogram_payload(
                    df_markers=self.df_markers,
                    df_stages=self.df_stages,
                    current_recording_label=self.current_session["label"],
                    fs=self.fs,
                    window_min=self.target_config["window_min"],
                    awake_marker=self.target_config["awake_marker"],
                    selected_hypno_markers=self.target_config["hypno_markers"],
                    raw_vmrk_path=self.current_session.get("vmrk_path"),
                    marker_path=self.current_session.get("marker_path"),
                    awakenings=self.awakenings,
                    snap_to_wake=bool(self.target_config.get("snap_to_wake", False)),
                    meas_date=self.current_meas_date,
                )
            return sanitize_json_value({
                "hypnogram": self.hypno_payload,
                "hypno_markers": self.target_config["hypno_markers"],
            })

    def start_preprocess_job(self, cfg: dict[str, Any]) -> str:
        with self._lock:
            if self.current_session is None:
                raise ValueError("No recording selected.")
            raw_path = self.current_session.get("raw_path") or self.current_session.get("vhdr_path")
            if raw_path is None or not Path(raw_path).is_file():
                raise ValueError("No paired raw EEG recording found for this session.")
            if self.awakenings.empty:
                raise ValueError("No awakenings detected for the selected awakening marker.")

            ref_channels = list(cfg.get("ref_channels", self.preprocess_config["ref_channels"]))
            bad_channels = list(cfg.get("bad_channels", self.preprocess_config["bad_channels"]))
            l_freq = cfg.get("l_freq", self.preprocess_config["l_freq"])
            h_freq = cfg.get("h_freq", self.preprocess_config["h_freq"])
            notch_freq = cfg.get("notch_freq", self.preprocess_config["notch_freq"])

            self.preprocess_config = {
                "ref_channels": ref_channels,
                "bad_channels": bad_channels,
                "l_freq": float(l_freq) if l_freq is not None and float(l_freq) > 0 else 0.0,
                "h_freq": float(h_freq) if h_freq is not None and float(h_freq) > 0 else 45.0,
                "notch_freq": float(notch_freq) if notch_freq is not None and float(notch_freq) > 0 else 0.0,
            }

            # Snapshot mutable config/DataFrames under lock so worker DSP runs lock-free.
            snap_raw = Path(raw_path)
            snap_raw_vmrk = self.current_session.get("vmrk_path")
            snap_marker_path = self.current_session.get("marker_path")
            snap_rec_label = self.current_session["label"]
            snap_awakenings = self.awakenings.copy()
            snap_df_markers = self.df_markers.copy()
            snap_fs = float(self.fs)
            snap_win_min = float(self.target_config["window_min"])
            snap_cfg = dict(self.preprocess_config)

        job_id = self._create_job("preprocess", "Signal Pre-Processing")

        def _worker() -> None:
            try:
                self._update_job(job_id, pct=5, subtitle="Reading EEG header & aligning timeline...")
                raw = read_raw_eeg(snap_raw, preload=False)
                raw_sfreq = float(raw.info["sfreq"])
                raw_max_time = float(raw.times[-1])
                analysis_win_sec = snap_win_min * 60.0

                raw_offset_sec = get_raw_marker_offset_sec(
                    snap_df_markers, snap_raw_vmrk, snap_fs, raw_fs=raw_sfreq, marker_path=snap_marker_path
                )
                last_aw_sec = ((float(snap_awakenings["Position"].max()) - 1.0) / snap_fs) + raw_offset_sec
                # Reset offset if a spurious anchor match would push awakenings past the file end.
                if last_aw_sec > raw_max_time + 1.0:
                    raw_offset_sec = 0.0

                # Extend windows by +-20s to absorb FIR filter edge ringing before cropping; cache float32 buffers in RAM (1.5 GB cap).
                pad_sec = 20.0
                bounds: list[tuple[int, int, int, int]] = []
                for _, row in snap_awakenings.iterrows():
                    t_end = max(0.0, min(((float(row["Position"]) - 1.0) / snap_fs) + raw_offset_sec, raw_max_time))
                    t_start = max(0.0, t_end - analysis_win_sec)
                    t_start_pad = max(0.0, t_start - pad_sec)
                    t_end_pad = min(t_end + pad_sec, raw_max_time)
                    idx_t = raw.time_as_index([t_start_pad, t_end_pad, t_start, t_end])
                    s0_pad = max(0, int(idx_t[0]))
                    s1_pad = min(int(idx_t[1]) + 1, int(raw.n_times))
                    if s1_pad <= s0_pad:
                        s1_pad = min(s0_pad + 1, int(raw.n_times))
                    rel_s0 = max(0, min(int(idx_t[2]) - s0_pad, s1_pad - s0_pad - 1))
                    rel_s1 = min(max(rel_s0 + 1, int(idx_t[3]) + 1 - s0_pad), s1_pad - s0_pad)
                    bounds.append((s0_pad, s1_pad, rel_s0, rel_s1))

                st = snap_raw.stat()
                cache_key = (str(snap_raw.resolve()), st.st_mtime_ns, st.st_size, tuple(bounds))
                est_bytes = sum((b[1] - b[0]) for b in bounds) * len(raw.ch_names) * 4
                use_ram_cache = est_bytes <= int(1.5 * (1024 ** 3))

                with self._lock:
                    cache_hit = use_ram_cache and (cache_key in self.raw_segment_cache)
                    cached_bufs = self.raw_segment_cache.get(cache_key) if cache_hit else None

                if use_ram_cache and not cache_hit:
                    self._update_job(job_id, pct=15, subtitle="Caching buffered awakening windows into RAM...")
                    loaded_bufs = [
                        raw.get_data(start=s0, stop=s1).astype(np.float32)
                        for s0, s1, _, _ in bounds
                    ]
                    with self._lock:
                        self.raw_segment_cache.clear()
                        self.raw_segment_cache[cache_key] = loaded_bufs
                    cached_bufs = loaded_bufs

                bads_set = set(snap_cfg["bad_channels"])
                bads_to_drop = [ch for ch in raw.ch_names if ch in bads_set]
                keep_idx = [i for i, ch in enumerate(raw.ch_names) if ch not in bads_set]
                keep_names = [raw.ch_names[i] for i in keep_idx]
                ref_channels = [ch for ch in snap_cfg["ref_channels"] if ch in keep_names]
                final_types = classify_sleep_channels(keep_names, ref_chs=ref_channels)

                info_clean = mne.create_info(
                    keep_names,
                    raw_sfreq,
                    ch_types=[final_types[c] for c in keep_names],
                )
                info_clean.set_montage("standard_1020", match_case=False, on_missing="ignore", verbose="ERROR")

                ref_set = set(ref_channels)
                ref_pos = [j for j, c in enumerate(keep_names) if c in ref_set]
                eeg_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "eeg"]
                eog_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "eog"]
                emg_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "emg"]
                eeg_eog_pos = eeg_pos + eog_pos

                self._update_job(job_id, pct=28, subtitle="Designing composite zero-phase FIR kernels...")
                notch_val = float(snap_cfg["notch_freq"]) if snap_cfg["notch_freq"] else 0.0
                l_val = snap_cfg["l_freq"] if snap_cfg["l_freq"] > 0 else None
                h_val = snap_cfg["h_freq"] if snap_cfg["h_freq"] > 0 else None
                h_eeg = design_composite_fir_kernel(raw_sfreq, l_val, h_val, notch_val) if eeg_eog_pos else None

                # Bandpass EMG at [10, min(90, nyq-1)] Hz to preserve muscle tone bursts for artifact screening.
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
                    pct_now = 32 + int(56.0 * (idx / total_segs))
                    self._update_job(
                        job_id,
                        pct=pct_now,
                        subtitle=f"Filtering Awakening {idx + 1} of {len(bounds)}...",
                    )
                    if cached_bufs is not None:
                        seg_all = cached_bufs[idx][keep_idx].astype(np.float64, copy=True)
                    else:
                        seg_all = raw.get_data(picks=keep_idx, start=s0_pad, stop=s1_pad).astype(np.float64, copy=True)

                    # Re-reference EEG directly in NumPy (leaving EOG/EMG/ECG untouched) before copying Awakening #1 for validation PSD.
                    if ref_pos:
                        ref_mean = np.mean(seg_all[ref_pos], axis=0, keepdims=True)
                        if eeg_pos:
                            seg_all[eeg_pos] -= ref_mean
                        seg_all[ref_pos] -= ref_mean

                    if idx == 0 and eeg_pos:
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
                    segments.append(mne.io.RawArray(cropped, info_clean.copy(), verbose="ERROR"))

                self._update_job(job_id, pct=92, subtitle="Computing filter validation & Awakening #1 PSD...")
                val_psd = None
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

                with self._lock:
                    self.preprocessed_segments = segments
                    self.preprocessed_stale = False
                    self.filter_val_psd = val_psd
                    self.preprocess_meta = {
                        "n_segments": len(segments),
                        "window_min": snap_win_min,
                        "raw_sfreq": raw_sfreq,
                        "raw_offset_sec": round(float(raw_offset_sec), 2),
                        "excluded_channels": bads_to_drop,
                        "ref_channels": ref_channels,
                        "cache_hit": cache_hit,
                        "recording_label": snap_rec_label,
                    }
                    self.master_export_df = pd.DataFrame()
                    self._compute_epoch_bundle_locked(0, self.epoch_len)
                    self._evaluate_artifacts_locked()
                    self._compute_spectral_locked()

                self._update_job(job_id, pct=100, status="done", subtitle="Preprocessing complete.")
            except Exception as exc:
                self._update_job(job_id, status="error", error=str(exc), subtitle=f"Failed: {exc}")

        threading.Thread(target=_worker, daemon=True).start()
        return job_id

    def get_preprocess_result(self) -> dict[str, Any]:
        with self._lock:
            if not self.preprocessed_segments:
                raise ValueError("No preprocessed segments available.")
            awakening_options = [
                {"index": i, "label": f"Awakening #{i + 1}"}
                for i in range(len(self.preprocessed_segments))
            ]
            return sanitize_json_value({
                "preprocess_meta": self.preprocess_meta,
                "filter_validation": self.filter_val_psd,
                "awakenings": awakening_options,
                "active_segment_idx": self.active_segment_idx,
                "epoch_len": self.epoch_len,
                "artifact_config": dict(self.artifact_config),
                "artifacts": self.last_artifact_payload,
                "spectral_config": dict(self.spectral_config),
                "spectral": self.last_spectral_payload,
                "topo_config": dict(self.topo_config),
                "tfr_config": dict(self.tfr_config),
            })

    def select_awakening(self, segment_idx: int, epoch_len: float) -> dict[str, Any]:
        with self._lock:
            if not self.preprocessed_segments:
                raise ValueError("Run Signal Pre-Processing first.")
            self._compute_epoch_bundle_locked(segment_idx, epoch_len)
            art = self._evaluate_artifacts_locked()
            spec = self._compute_spectral_locked()
            return sanitize_json_value({
                "active_segment_idx": self.active_segment_idx,
                "epoch_len": self.epoch_len,
                "artifacts": art,
                "spectral": spec,
                "topo_config": dict(self.topo_config),
                "tfr_config": dict(self.tfr_config),
            })

    def evaluate_artifacts(self, flat_uv: float, ptp_uv: float, step_uv_ms: float, emg_uv: float) -> dict[str, Any]:
        with self._lock:
            self.artifact_config = {
                "flat_uv": float(flat_uv),
                "ptp_uv": float(ptp_uv),
                "step_uv_ms": float(step_uv_ms),
                "emg_uv": float(emg_uv),
            }
            art = self._evaluate_artifacts_locked()
            spec = self._compute_spectral_locked()
            return sanitize_json_value({
                "artifact_config": dict(self.artifact_config),
                "artifacts": art,
                "spectral": spec,
            })

    def compute_spectral(self, band_preset: str, power_norm: str, psd_agg: str) -> dict[str, Any]:
        with self._lock:
            self.spectral_config = {
                "band_preset": str(band_preset),
                "power_norm": str(power_norm),
                "psd_agg": str(psd_agg),
            }
            return self._compute_spectral_locked()

    def get_whole_topomap(self) -> dict[str, Any]:
        with self._lock:
            rec_label = self.current_session["label"] if self.current_session else ""
            # Spatial interpolation geometry depends solely on channel layout, not power values.
            ch_key = tuple(self.clean_psd_bundle["ch_names"]) if (self.clean_psd_bundle and self.clean_psd_bundle.get("ch_names")) else ()
            cached_interp = self.whole_topo_interp if (self.whole_topo_interp_key == ch_key) else None
            res = compute_whole_window_topomap_data(
                bp_df=self.bp_df,
                clean_psd_bundle=self.clean_psd_bundle,
                selected_bands=self.selected_bands,
                power_norm_label=self.spectral_config["power_norm"],
                segment_idx=self.active_segment_idx,
                window_min=float(self.target_config["window_min"]),
                recording_label=rec_label,
                cached_interp=cached_interp,
            )
            interp_obj = res.pop("_interp", None)
            if interp_obj is not None and ch_key:
                self.whole_topo_interp = interp_obj
                self.whole_topo_interp_key = ch_key
            return res

    def get_dynamic_topomap(
        self,
        sub_win_sec: float,
        scale_mode: str,
        compare_stim: bool,
        slider_min: float,
        pre_win_sec: float | None = None,
        post_win_sec: float | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            self.topo_config["sub_win_sec"] = float(sub_win_sec)
            self.topo_config["scale_mode"] = str(scale_mode)
            self.topo_config["compare_stim"] = bool(compare_stim)
            self.topo_config["slider_min"] = float(slider_min)

            is_rel = "Relative" in self.spectral_config["power_norm"]
            use_med = "Median" in self.spectral_config["psd_agg"]
            use_fixed = "Fixed" in str(scale_mode)
            # Omit slider_min/compare_stim/pre-post widths so scrubbing reuses precomputed Fixed Scale limits and interpolator.
            precomp_key = (
                self.active_segment_idx,
                self.epoch_len,
                self.artifact_config["flat_uv"],
                self.artifact_config["ptp_uv"],
                self.artifact_config["step_uv_ms"],
                self.artifact_config["emg_uv"],
                tuple(self.selected_bands),
                is_rel,
                use_med,
                use_fixed,
                float(sub_win_sec),
                tuple(self.target_config.get("event_markers", [])),
                str(self.target_config.get("awake_marker", "")),
                bool(self.target_config.get("snap_to_wake", False)),
            )
            if self.topo_precomp is None or self.topo_precomp_key != precomp_key:
                seg = (
                    self.preprocessed_segments[self.active_segment_idx]
                    if (self.active_segment_idx is not None and self.preprocessed_segments)
                    else None
                )
                self.topo_precomp = build_topo_precomp(
                    clean_psd_bundle=self.clean_psd_bundle,
                    selected_segment=seg,
                    awakenings=self.awakenings,
                    segment_idx=self.active_segment_idx,
                    df_markers=self.df_markers,
                    df_stages=self.df_stages,
                    event_markers=self.target_config.get("event_markers", []),
                    fs=self.fs,
                    selected_bands=self.selected_bands,
                    is_relative=is_rel,
                    use_median=use_med,
                    use_fixed_scale=use_fixed,
                    sub_win_sec=float(sub_win_sec),
                    awake_marker=str(self.target_config.get("awake_marker", "")),
                )
                self.topo_precomp_key = precomp_key

            rec_label = self.current_session["label"] if self.current_session else ""
            return compute_dynamic_topomap_data(
                topo_precomp=self.topo_precomp,
                selected_bands=self.selected_bands,
                compare_stim=bool(compare_stim),
                slider_min=float(slider_min),
                rejected_intervals=self.rejected_intervals,
                recording_label=rec_label,
                segment_idx=self.active_segment_idx,
                pre_win_sec=pre_win_sec,
                post_win_sec=post_win_sec,
            )

    def compute_spectrogram(self, channels: list[str], win_sec: float, fmax: float) -> dict[str, Any]:
        with self._lock:
            self.tfr_config["channels"] = list(channels or [])
            self.tfr_config["win_sec"] = float(win_sec)
            self.tfr_config["fmax"] = float(fmax)
            seg = (
                self.preprocessed_segments[self.active_segment_idx]
                if (self.active_segment_idx is not None and self.preprocessed_segments)
                else None
            )
            rec_label = self.current_session["label"] if self.current_session else ""
            return compute_stft_spectrogram(
                selected_segment=seg,
                selected_chans=self.tfr_config["channels"],
                win_sec=float(win_sec),
                fmax=float(fmax),
                awakenings=self.awakenings,
                segment_idx=self.active_segment_idx,
                df_markers=self.df_markers,
                event_markers=self.target_config.get("event_markers", []),
                fs=self.fs,
                recording_label=rec_label,
            )

    def start_batch_job(self) -> str:
        with self._lock:
            if not self.preprocessed_segments:
                raise ValueError("Run Signal Pre-Processing before generating the session summary.")
            if self.summary_df.empty:
                raise ValueError("No pre-awakening stage metadata available.")

            # Snapshot mutable config/segments under lock so batch PSD computation runs lock-free.
            snap_segments = list(self.preprocessed_segments)
            snap_summary = self.summary_df.copy()
            snap_ep_dur = float(self.epoch_len)
            snap_art = dict(self.artifact_config)
            snap_max_f = float(self.preprocess_config.get("h_freq") or 45.0)
            snap_bands = list(self.selected_bands)
            snap_power_norm = self.spectral_config["power_norm"]
            snap_is_rel = "Relative" in snap_power_norm
            snap_use_med = "Median" in self.spectral_config["psd_agg"]

        job_id = self._create_job("batch", "Session Summary Batch Computation")

        def _worker() -> None:
            try:
                batch_rows: list[pd.DataFrame] = []
                total = max(1, len(snap_segments))
                for aw_i, seg in enumerate(snap_segments):
                    self._update_job(
                        job_id,
                        pct=int(5 + 88.0 * (aw_i / total)),
                        subtitle=f"Computing clean Welch PSD for Awakening {aw_i + 1} of {len(snap_segments)}...",
                    )
                    eeg_ep_b, eeg_ptp_b, eeg_step_b, emg_ptp_b, eeg_p, _emg_p, ep_samps = extract_epoch_metrics(
                        seg, snap_ep_dur
                    )
                    sf = float(seg.info["sfreq"])
                    n_total = int(eeg_ptp_b.shape[0])
                    if n_total == 0 or len(eeg_p) == 0:
                        continue

                    valid_b, _, _, _, _, _ = evaluate_artifact_masks(
                        eeg_ptp_b,
                        eeg_step_b,
                        emg_ptp_b,
                        sf,
                        snap_art["flat_uv"],
                        snap_art["ptp_uv"],
                        snap_art["step_uv_ms"],
                        snap_art["emg_uv"],
                    )
                    n_clean = int(len(valid_b))
                    if n_clean == 0:
                        continue

                    w_samps = min(int(round(4.0 * sf)), ep_samps)
                    ov_samps = int(w_samps * 0.50) if w_samps < ep_samps else 0
                    freqs_b, psd_v2_b = compute_welch_psd_mt(
                        eeg_ep_b[valid_b],
                        sf,
                        nperseg=w_samps,
                        noverlap=ov_samps,
                        fmin=0.5,
                        fmax=min(45.0, snap_max_f),
                    )
                    psd_uv_b = psd_v2_b * 1e12
                    psd_agg_b = np.median(psd_uv_b, axis=0) if snap_use_med else psd_uv_b.mean(axis=0)

                    eeg_names_b = [seg.ch_names[p] for p in eeg_p]
                    bp_b = yasa.bandpower_from_psd(
                        psd_agg_b,
                        freqs_b,
                        ch_names=eeg_names_b,
                        bands=snap_bands,
                        relative=snap_is_rel,
                    )
                    if snap_is_rel:
                        b_cols = [b[2] for b in snap_bands]
                        bp_b[b_cols] = bp_b[b_cols] * 100.0

                    if "Chan" in bp_b.columns:
                        df_aw = bp_b.rename(columns={"Chan": "Channel"}).round(4)
                    else:
                        bp_b.index.name = "Channel"
                        df_aw = bp_b.reset_index().round(4)

                    ret_pct = round(100.0 * n_clean / max(1, n_total), 1)
                    df_aw.insert(0, "Aggregation", "Median" if snap_use_med else "Mean")
                    df_aw.insert(0, "Metric", snap_power_norm)
                    df_aw.insert(0, "Retention_Pct", ret_pct)
                    df_aw.insert(0, "Total_Epochs", n_total)
                    df_aw.insert(0, "Clean_Epochs", n_clean)
                    df_aw.insert(0, "Epoch_Length_s", snap_ep_dur)
                    df_aw.insert(0, "Awakening", aw_i + 1)
                    batch_rows.append(df_aw)

                if batch_rows:
                    all_bp_df = pd.concat(batch_rows, ignore_index=True)
                    meta_cols = [
                        "Recording",
                        "Awakening",
                        "Time (HH:MM:SS)",
                        "Last Stage at Awakening",
                        "Dominant Stage",
                        "Stage Sequence",
                        "Event Type",
                        "Event Latency (MM:SS)",
                    ]
                    master_df = pd.merge(snap_summary[meta_cols], all_bp_df, on="Awakening", how="inner")
                else:
                    master_df = pd.DataFrame()

                with self._lock:
                    self.master_export_df = master_df

                self._update_job(job_id, pct=100, status="done", subtitle="Session summary table ready.")
            except Exception as exc:
                self._update_job(job_id, status="error", error=str(exc), subtitle=f"Failed: {exc}")

        threading.Thread(target=_worker, daemon=True).start()
        return job_id

    def get_batch_result(self) -> dict[str, Any]:
        with self._lock:
            rec_label = self.current_session["label"] if self.current_session else "Recording"
            safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", Path(rec_label).stem) or "Recording"
            default_fname = f"{safe_stem}_PreAwakening_Summary.csv"
            default_dir = _default_start_dir()
            if self.master_export_df.empty:
                return sanitize_json_value({
                    "status": "empty",
                    "message": "No clean epochs retained across awakenings for batch export.",
                    "n_awakenings": 0,
                    "n_rows": 0,
                    "table": {"columns": [], "rows": []},
                    "default_dir": default_dir,
                    "default_filename": default_fname,
                })
            return sanitize_json_value({
                "status": "ok",
                "n_awakenings": int(self.master_export_df["Awakening"].nunique()),
                "n_rows": int(len(self.master_export_df)),
                "table": df_to_records(self.master_export_df),
                "default_dir": default_dir,
                "default_filename": default_fname,
            })

    def _get_export_df_locked(self, table_name: str) -> tuple[pd.DataFrame, str]:
        rec_label = self.current_session["label"] if self.current_session else "Recording"
        safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", Path(rec_label).stem) or "Recording"
        key = str(table_name or "master").strip().lower()
        if key == "stages":
            return self.summary_df, f"{safe_stem}_PreAwakening_Stages.csv"
        if key == "stats":
            return self.stats_df, f"{safe_stem}_Sleep_Statistics.csv"
        if key == "bandpower":
            aw_num = (self.active_segment_idx + 1) if self.active_segment_idx is not None else 1
            return self.bp_df, f"{safe_stem}_Awakening{aw_num}_Bandpower.csv"
        if key == "master":
            return self.master_export_df, f"{safe_stem}_PreAwakening_Summary.csv"
        raise ValueError(f"Unknown export table: {table_name}")

    def export_table(
        self,
        table_name: str,
        fmt: str = "csv",
        save_dir: str | None = None,
        filename: str | None = None,
    ) -> tuple[bytes, str, str] | dict[str, Any]:
        fmt_norm = "xlsx" if str(fmt or "csv").strip().lower() == "xlsx" else "csv"
        ext = f".{fmt_norm}"
        media_type = (
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            if fmt_norm == "xlsx"
            else "text/csv; charset=utf-8"
        )
        with self._lock:
            df, default_fname = self._get_export_df_locked(table_name)
            if df is None or df.empty:
                raise ValueError(f"No rows available to export for '{table_name}'.")
            if fmt_norm == "xlsx":
                raw_bytes = build_xlsx_bytes(df, sheet_name=str(table_name or "Onera"))
            else:
                raw_bytes = df.to_csv(index=False).encode("utf-8-sig")

            base_default = str(Path(default_fname).with_suffix(ext))
            clean_name = Path(str(filename or base_default).strip() or base_default).name
            stem = Path(clean_name).stem or Path(base_default).stem
            clean_name = f"{stem}{ext}"
            n_rows = int(len(df))

        if save_dir is not None:
            out_dir = _normalize_user_path(save_dir, fallback=".")
            out_dir.mkdir(parents=True, exist_ok=True)
            target_path = out_dir / clean_name
            target_path.write_bytes(raw_bytes)
            return {
                "target_path": str(target_path),
                "filename": clean_name,
                "n_rows": n_rows,
            }
        return raw_bytes, clean_name, media_type
