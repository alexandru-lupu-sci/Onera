"""Thread-safe session state, caching, background preprocessing/batch jobs, and CSV export manager."""

from __future__ import annotations

import copy
import datetime
import io
import re
import sys
import threading
import time
import uuid
import zipfile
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
    build_multisheet_xlsx_bytes,
    build_topo_precomp,
    build_xlsx_bytes,
    classify_eeg_region,
    classify_sleep_channels,
    compute_aperiodic_decomposition,
    compute_asymmetry_gradients,
    compute_bandpower_table,
    compute_dynamic_topomap_data,
    compute_epoch_details,
    compute_micro_architecture,
    compute_psd_curve_summary,
    compute_stft_spectrogram,
    compute_trajectory_data,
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
    parse_participant_and_night,
    read_session_markers,
    resolve_selected_bands,
    sanitize_json_value,
    scan_marker_file_fast,
    scan_sessions,
)
from .wide_export import build_single_sheet_wide_xlsx_bytes, build_wide_awakening_table
from .extended_analysis import (
    auto_detect_eog_channels,
    compute_complexity_analysis,
    compute_physiology_analysis,
    compute_posterior_hot_zone,
    compute_rem_density,
    compute_whole_night_rem_density,
    compute_wpli_connectivity,
    extract_window_ma_summary,
)
from .group_analysis import (
    build_awakening_group_entry,
    compute_compact_stft_linear,
    compute_study_group_figure as _compute_study_group_figure_impl,
    compute_within_subject_module as _compute_within_subject_module_impl,
    extract_primary_event,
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
            "interp_channels": [],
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
        self.epoch_overrides: dict[int, dict[int, str]] = {}
        self.all_awakenings_metric_cache: dict[tuple[int, float], tuple[np.ndarray, np.ndarray, np.ndarray, float]] = {}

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

        self.aperiodic_config: dict[str, float] = {"fmin": 1.0, "fmax": 40.0}
        self.aperiodic_df: pd.DataFrame = pd.DataFrame()
        self.trajectory_config: dict[str, Any] = {"bin_sec": 60.0, "channels": []}
        self.trajectory_df: pd.DataFrame = pd.DataFrame()
        self.micro_config: dict[str, float] = {"sp_fmin": 12.0, "sp_fmax": 15.0}
        self.micro_df: pd.DataFrame = pd.DataFrame()
        self.coupling_df: pd.DataFrame = pd.DataFrame()
        self.asymmetry_df: pd.DataFrame = pd.DataFrame()
        self.rem_config: dict[str, Any] = {
            "eog_ch1": "AUTO",
            "eog_ch2": "AUTO",
            "min_amp_uv": 50.0,
            "dur_min": 0.3,
            "dur_max": 1.2,
            "rem_only": True,
        }
        self.rem_events_df: pd.DataFrame = pd.DataFrame()
        self.rem_summary_df: pd.DataFrame = pd.DataFrame()
        self.whole_night_rem_cache: dict[tuple[Any, ...], float | None] = {}
        self.complexity_config: dict[str, float] = {"bin_sec": 60.0}
        self.complexity_df: pd.DataFrame = pd.DataFrame()
        self.wpli_config: dict[str, str] = {"band": "Alpha"}
        self.wpli_pairs_df: pd.DataFrame = pd.DataFrame()
        self.wpli_summary_df: pd.DataFrame = pd.DataFrame()
        self.physiology_config: dict[str, str] = {"ecg_ch": "AUTO", "emg_ch": "AUTO", "resp_ch": "AUTO"}
        self.physiology_df: pd.DataFrame = pd.DataFrame()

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
        self.batch_sheets: dict[str, pd.DataFrame] = {}
        self.batch_groups: list[str] = [
            "macro", "stages", "bandpower", "aperiodic", "trajectory",
            "micro", "coupling", "rem", "complexity", "asymmetry", "connectivity", "physiology",
        ]
        self.study_qc_config: dict[str, Any] = {"min_clean_pct": 20.0, "min_clean_epochs": 3}
        self.study_global_snapshot: dict[str, Any] | None = None
        self.study_overrides: dict[str, dict[str, Any]] = {}
        self.study_results: dict[str, dict[str, Any]] = {}
        self.study_selected_keys: list[str] = []
        self.study_cancel_event = threading.Event()
        self.within_subject_cache: list[dict[str, Any]] | None = None
        self.within_subject_cache_key: tuple[Any, ...] | None = None
        self.drilldown_recording_key: str | None = None
        self.pending_drilldown_state: dict[str, Any] | None = None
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
                "completed_count": 0,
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
        completed_count: int | None = None,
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
            if completed_count is not None:
                job["completed_count"] = int(completed_count)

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
        self.epoch_overrides = {}
        self.all_awakenings_metric_cache.clear()
        self.last_artifact_payload = None
        self.bp_df = pd.DataFrame()
        self.last_spectral_payload = None
        self.aperiodic_df = pd.DataFrame()
        self.trajectory_df = pd.DataFrame()
        self.micro_df = pd.DataFrame()
        self.coupling_df = pd.DataFrame()
        self.asymmetry_df = pd.DataFrame()
        self.rem_events_df = pd.DataFrame()
        self.rem_summary_df = pd.DataFrame()
        self.whole_night_rem_cache.clear()
        self.complexity_df = pd.DataFrame()
        self.wpli_pairs_df = pd.DataFrame()
        self.wpli_summary_df = pd.DataFrame()
        self.physiology_df = pd.DataFrame()
        self.topo_precomp = None
        self.topo_precomp_key = None
        self.whole_topo_interp = None
        self.whole_topo_interp_key = None
        self.within_subject_cache = None
        self.within_subject_cache_key = None
        self.master_export_df = pd.DataFrame()
        self.batch_sheets = {}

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
        self.preprocess_config["interp_channels"] = [
            ch for ch in self.preprocess_config.get("interp_channels", [])
            if ch in ch_names and ch not in self.preprocess_config["bad_channels"]
        ]

        # Reset hypno markers and auto-detected channel selections for the newly loaded recording
        self.target_config["hypno_markers"] = []
        self.rem_config["eog_ch1"] = "AUTO"
        self.rem_config["eog_ch2"] = "AUTO"
        self.physiology_config = {"ecg_ch": "AUTO", "emg_ch": "AUTO", "resp_ch": "AUTO"}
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

    def _get_window_stages_and_markers_locked(
        self,
        segment_idx: int | None,
        total_dur_min: float,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        win_stages: list[dict[str, Any]] = []
        win_markers: list[dict[str, Any]] = []
        if self.awakenings.empty or segment_idx is None or segment_idx < 0 or segment_idx >= len(self.awakenings):
            return win_stages, win_markers

        fs_f = float(self.fs)
        awake_pos = float(self.awakenings.iloc[segment_idx]["Position"])
        prev_awake_pos = float(self.awakenings.iloc[segment_idx - 1]["Position"]) if segment_idx > 0 else 0.0
        event_set = set(self.target_config.get("event_markers", []))
        awake_lbl = str(self.target_config.get("awake_marker", ""))

        if not self.df_stages.empty:
            min_st_pos = awake_pos - ((total_dur_min + 0.5) * 60.0 * fs_f)
            sub_st = self.df_stages[
                (self.df_stages["Position"] > min_st_pos) & (self.df_stages["Position"] < awake_pos)
            ]
            for _, st_row in sub_st.iterrows():
                st_t0 = (float(st_row["Position"]) - awake_pos) / fs_f / 60.0
                st_t1 = st_t0 + 0.5
                if st_t1 > -total_dur_min and st_t0 < 0.0:
                    win_stages.append({
                        "c_t0": round(max(-total_dur_min, st_t0), 5),
                        "c_t1": round(min(0.0, st_t1), 5),
                        "st_t0": round(st_t0, 5),
                        "st_t1": round(st_t1, 5),
                        "stage": str(st_row["Stage_YASA"]),
                        "has_ma": bool("+ma" in str(st_row.get("Description", "")).lower()),
                    })

        if not self.df_markers.empty:
            min_m_pos = max(prev_awake_pos, awake_pos - (total_dur_min * 60.0 * fs_f) - 1.0)
            win_m = self.df_markers[
                (~self.df_markers["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)) &
                (self.df_markers["Position"] > min_m_pos) &
                (self.df_markers["Position"] < awake_pos)
            ]
            for _, mr in win_m.iterrows():
                m_desc = str(mr["Description"]).strip()
                if awake_lbl and m_desc == awake_lbl and m_desc not in event_set:
                    continue
                m_min = (float(mr["Position"]) - awake_pos) / fs_f / 60.0
                if -total_dur_min <= m_min <= 0.0 and m_desc:
                    win_markers.append({
                        "time_min": round(m_min, 5),
                        "desc": m_desc,
                        "is_exp": m_desc in event_set,
                    })
        return win_stages, win_markers

    def _compute_epoch_bundle_locked(self, segment_idx: int, epoch_len: float) -> None:
        if not self.preprocessed_segments:
            self.active_segment_idx = None
            self.epoch_cache_bundle = None
            return
        idx = max(0, min(int(segment_idx), len(self.preprocessed_segments) - 1))
        prev_ep_len = float(self.epoch_len)
        self.active_segment_idx = idx
        self.epoch_len = float(epoch_len)
        if abs(prev_ep_len - self.epoch_len) > 1e-6:
            self.epoch_overrides.clear()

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
            "eeg_picks": eeg_picks,
            "emg_picks": emg_picks,
            "ep_samps": ep_samps,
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

        valid_traj = [ch for ch in self.trajectory_config.get("channels", []) if ch in eeg_names]
        if not valid_traj and eeg_names:
            valid_traj = list(eeg_names)
        self.trajectory_config["channels"] = valid_traj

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

    def _compute_all_awakenings_summary_locked(self) -> list[dict[str, Any]]:
        """Compute clean/rejected epoch counts for every preprocessed awakening using current thresholds."""
        if not self.preprocessed_segments:
            return []
        ep_len = float(self.epoch_len)
        ep_key = round(ep_len, 3)
        flat_uv = float(self.artifact_config["flat_uv"])
        ptp_uv = float(self.artifact_config["ptp_uv"])
        step_uv_ms = float(self.artifact_config["step_uv_ms"])
        emg_uv = float(self.artifact_config["emg_uv"])

        items: list[dict[str, Any]] = []
        for idx, seg in enumerate(self.preprocessed_segments):
            ck = (idx, ep_key)
            cached = self.all_awakenings_metric_cache.get(ck)
            if cached is None:
                _, eeg_ptp, eeg_step, emg_ptp, _, _, _ = extract_epoch_metrics(seg, ep_len)
                sf = float(seg.info["sfreq"])
                cached = (eeg_ptp, eeg_step, emg_ptp, sf)
                self.all_awakenings_metric_cache[ck] = cached
            eeg_ptp, eeg_step, emg_ptp, sf = cached
            valid_idx, rej_mask, _, _, _, _ = evaluate_artifact_masks(
                eeg_ptp, eeg_step, emg_ptp, sf, flat_uv, ptp_uv, step_uv_ms, emg_uv
            )
            n_ep = int(rej_mask.shape[0])
            n_clean = int(len(valid_idx))
            n_rej = int(n_ep - n_clean)
            clean_pct = round(100.0 * n_clean / max(1, n_ep), 1) if n_ep > 0 else 0.0
            items.append({
                "index": idx,
                "awakening_num": idx + 1,
                "n_clean": n_clean,
                "n_total": n_ep,
                "n_rejected": n_rej,
                "clean_pct": clean_pct,
            })
        return items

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

        overrides = self.epoch_overrides.get(self.active_segment_idx or 0, {})
        ep_res = compute_epoch_details(
            eeg_ptp=eeg_ptp,
            eeg_step=eeg_step,
            emg_ptp=emg_ptp,
            eeg_names=eeg_names,
            emg_names=emg_names,
            sfreq=sfreq,
            flat_uv=self.artifact_config["flat_uv"],
            ptp_uv=self.artifact_config["ptp_uv"],
            step_uv_ms=self.artifact_config["step_uv_ms"],
            emg_uv=self.artifact_config["emg_uv"],
            ep_dur=ep_dur,
            total_dur_min=total_dur_min,
            overrides=overrides,
        )
        valid_idx = ep_res["valid_idx"]
        rej_mask = ep_res["rej_mask"]
        drop_counts = ep_res["drop_counts"]
        chan_fail_counts = ep_res["chan_fail_counts"]
        emg_fail_counts = ep_res["emg_fail_counts"]
        criterion_chan_counts = ep_res["criterion_chan_counts"]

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
            "clean_ep_mask": ~rej_mask,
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

        _, win_markers = self._get_window_stages_and_markers_locked(
            self.active_segment_idx, total_dur_min
        )

        self._invalidate_topo_precomp_locked()
        self.aperiodic_df = pd.DataFrame()
        self.trajectory_df = pd.DataFrame()
        self.micro_df = pd.DataFrame()
        self.coupling_df = pd.DataFrame()
        self.asymmetry_df = pd.DataFrame()
        self.rem_events_df = pd.DataFrame()
        self.rem_summary_df = pd.DataFrame()
        self.complexity_df = pd.DataFrame()
        self.wpli_pairs_df = pd.DataFrame()
        self.wpli_summary_df = pd.DataFrame()
        self.physiology_df = pd.DataFrame()
        all_aw = self._compute_all_awakenings_summary_locked()
        self.last_artifact_payload = sanitize_json_value({
            "status": "ok",
            "n_total": n_ep,
            "n_clean": n_clean,
            "retention_pct": round(100.0 * n_clean / max(1, n_ep), 1),
            "all_awakenings": all_aw,
            "drop_counts": drop_counts,
            "artifact_breakdown": artifact_breakdown,
            "top_bad_channels": top_bad,
            "rejected_intervals": [[round(a, 5), round(b, 5)] for a, b in rejected_intervals],
            "epochs": ep_res["epoch_items"],
            "override_summary": ep_res["override_summary"],
            "psd_before": psd_before,
            "psd_after": psd_after,
            "total_dur_min": round(total_dur_min, 4),
            "eeg_channels": eeg_names,
            "markers": win_markers,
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
            state["aperiodic_config"] = dict(self.aperiodic_config)
            state["trajectory_config"] = dict(self.trajectory_config)
            state["micro_config"] = dict(self.micro_config)
            state["rem_config"] = dict(self.rem_config)
            state["complexity_config"] = dict(self.complexity_config)
            state["wpli_config"] = dict(self.wpli_config)
            state["physiology_config"] = dict(self.physiology_config)
            state["topo_config"] = dict(self.topo_config)
            state["tfr_config"] = dict(self.tfr_config)
            state["epoch_len"] = self.epoch_len
            state["active_segment_idx"] = self.active_segment_idx
            state["has_batch"] = bool(self.batch_sheets) or (not self.master_export_df.empty)
            state["batch_groups"] = list(self.batch_groups)
            state["drilldown_recording_key"] = self.drilldown_recording_key
            state["has_study_results"] = bool(self.study_results)
            state["study_qc_config"] = dict(self.study_qc_config)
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
            self.study_results = {}
            self.study_selected_keys = []
            self.study_overrides = {}
            self.study_global_snapshot = None
            self.drilldown_recording_key = None
            self.pending_drilldown_state = None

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

    def sync_preprocess_config(self, cfg: dict[str, Any]) -> dict[str, Any]:
        """Update active Step 2 preprocess config from UI edits without running DSP yet."""
        with self._lock:
            ref_channels = list(cfg.get("ref_channels", self.preprocess_config.get("ref_channels", [])))
            bad_channels = list(cfg.get("bad_channels", self.preprocess_config.get("bad_channels", [])))
            raw_interp = list(cfg.get("interp_channels", self.preprocess_config.get("interp_channels", [])))
            interp_channels = [ch for ch in raw_interp if ch not in set(bad_channels)]
            l_freq = cfg.get("l_freq", self.preprocess_config.get("l_freq", 0.3))
            h_freq = cfg.get("h_freq", self.preprocess_config.get("h_freq", 45.0))
            notch_freq = cfg.get("notch_freq", self.preprocess_config.get("notch_freq", 50.0))

            new_cfg = {
                "ref_channels": ref_channels,
                "bad_channels": bad_channels,
                "interp_channels": interp_channels,
                "l_freq": float(l_freq) if l_freq is not None and float(l_freq) > 0 else 0.0,
                "h_freq": float(h_freq) if h_freq is not None and float(h_freq) > 0 else 45.0,
                "notch_freq": float(notch_freq) if notch_freq is not None and float(notch_freq) > 0 else 0.0,
            }
            if new_cfg != self.preprocess_config:
                self.preprocess_config = new_cfg
                if self.preprocessed_segments:
                    self.preprocessed_stale = True
            return sanitize_json_value({
                "preprocess_config": dict(self.preprocess_config),
                "preprocessed_stale": self.preprocessed_stale,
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
            raw_interp = list(cfg.get("interp_channels", self.preprocess_config.get("interp_channels", [])))
            interp_channels = [ch for ch in raw_interp if ch not in set(bad_channels)]
            l_freq = cfg.get("l_freq", self.preprocess_config["l_freq"])
            h_freq = cfg.get("h_freq", self.preprocess_config["h_freq"])
            notch_freq = cfg.get("notch_freq", self.preprocess_config["notch_freq"])

            self.preprocess_config = {
                "ref_channels": ref_channels,
                "bad_channels": bad_channels,
                "interp_channels": interp_channels,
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
                interp_requested = [ch for ch in snap_cfg.get("interp_channels", []) if ch in keep_names]
                interp_req_set = set(interp_requested)
                ref_channels = [
                    ch for ch in snap_cfg["ref_channels"]
                    if ch in keep_names and ch not in interp_req_set
                ]
                final_types = classify_sleep_channels(keep_names, ref_chs=ref_channels)

                info_clean = mne.create_info(
                    keep_names,
                    raw_sfreq,
                    ch_types=[final_types[c] for c in keep_names],
                )
                info_clean.set_montage("standard_1020", match_case=False, on_missing="ignore", verbose="ERROR")

                valid_interp_chs: list[str] = []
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
                            interp_notices.append(
                                f"Skipped spherical interpolation for '{ch_nm}' (not classified as an EEG channel)."
                            )
                        elif not ch_has_pos.get(ch_nm, False):
                            interp_notices.append(
                                f"Skipped spherical interpolation for '{ch_nm}' (no standard 10–20 coordinates found)."
                            )
                        elif good_eeg_with_pos < 3:
                            interp_notices.append(
                                f"Skipped spherical interpolation for '{ch_nm}' (need at least 3 good EEG channels with 10–20 coordinates)."
                            )
                        else:
                            valid_interp_chs.append(ch_nm)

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
                    seg_raw = mne.io.RawArray(cropped, info_clean.copy(), verbose="ERROR")
                    if valid_interp_chs:
                        try:
                            seg_raw.info["bads"] = list(valid_interp_chs)
                            seg_raw.interpolate_bads(reset_bads=True, mode="accurate", verbose="ERROR")
                        except Exception as interp_exc:
                            if idx == 0:
                                interp_notices.append(f"Spherical interpolation fallback: {interp_exc}")
                            seg_raw.info["bads"] = []
                    segments.append(seg_raw)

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
                    self.all_awakenings_metric_cache.clear()
                    self.preprocessed_stale = False
                    self.filter_val_psd = val_psd
                    pend = self.pending_drilldown_state
                    self.pending_drilldown_state = None
                    if pend and isinstance(pend.get("epoch_overrides"), dict):
                        self.epoch_overrides = {
                            int(k): {int(ek): str(ev) for ek, ev in v.items()}
                            for k, v in pend["epoch_overrides"].items()
                        }
                    else:
                        self.epoch_overrides = {}
                    target_seg = 0
                    if pend and pend.get("segment_idx") is not None and segments:
                        target_seg = max(0, min(int(pend["segment_idx"]), len(segments) - 1))
                    self.preprocess_meta = {
                        "n_segments": len(segments),
                        "window_min": snap_win_min,
                        "raw_sfreq": raw_sfreq,
                        "raw_offset_sec": round(float(raw_offset_sec), 2),
                        "excluded_channels": bads_to_drop,
                        "interpolated_channels": valid_interp_chs,
                        "interp_notices": interp_notices,
                        "ref_channels": ref_channels,
                        "l_freq": snap_cfg["l_freq"],
                        "h_freq": snap_cfg["h_freq"],
                        "notch_freq": snap_cfg["notch_freq"],
                        "cache_hit": cache_hit,
                        "recording_label": snap_rec_label,
                    }
                    self.master_export_df = pd.DataFrame()
                    self.batch_sheets = {}
                    self._compute_epoch_bundle_locked(target_seg, self.epoch_len)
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
            seg0 = self.preprocessed_segments[self.active_segment_idx or 0]
            return sanitize_json_value({
                "preprocess_meta": self.preprocess_meta,
                "filter_validation": self.filter_val_psd,
                "awakenings": awakening_options,
                "active_segment_idx": self.active_segment_idx,
                "epoch_len": self.epoch_len,
                "all_channels": list(seg0.ch_names),
                "artifact_config": dict(self.artifact_config),
                "artifacts": self.last_artifact_payload,
                "spectral_config": dict(self.spectral_config),
                "spectral": self.last_spectral_payload,
                "aperiodic_config": dict(self.aperiodic_config),
                "trajectory_config": dict(self.trajectory_config),
                "micro_config": dict(self.micro_config),
                "rem_config": dict(self.rem_config),
                "complexity_config": dict(self.complexity_config),
                "wpli_config": dict(self.wpli_config),
                "physiology_config": dict(self.physiology_config),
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
            self.within_subject_cache = None
            self.within_subject_cache_key = None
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
            self.within_subject_cache = None
            self.within_subject_cache_key = None
            return self._compute_spectral_locked()

    def get_epoch_waveform(self, ep_idx: int) -> dict[str, Any]:
        with self._lock:
            if not self.preprocessed_segments or self.active_segment_idx is None or self.epoch_cache_bundle is None:
                raise ValueError("Run Signal Pre-Processing first.")
            bundle = self.epoch_cache_bundle
            n_ep = int(bundle["n_ep"])
            ei = int(ep_idx)
            if ei < 0 or ei >= n_ep:
                raise ValueError(f"Epoch index {ei} out of range (0..{n_ep - 1}).")

            seg = self.preprocessed_segments[self.active_segment_idx]
            sf = float(bundle["sfreq"])
            ep_samps = int(bundle["ep_samps"])
            s0 = ei * ep_samps
            s1 = min(int(seg.n_times), (ei + 1) * ep_samps)
            eeg_picks = list(bundle["eeg_picks"])
            emg_picks = list(bundle["emg_picks"])
            picks = eeg_picks + emg_picks
            if not picks:
                raise ValueError("No EEG or EMG channels available to inspect.")

            raw_ep_uv = seg.get_data(picks=picks, start=s0, stop=s1) * 1e6
            n_pts = raw_ep_uv.shape[1]
            if n_pts > 400:
                idx_ds = np.linspace(0, n_pts - 1, 400, dtype=int)
                traces_ds = raw_ep_uv[:, idx_ds]
            else:
                traces_ds = raw_ep_uv

            times_sec = np.linspace(0.0, float(bundle["ep_dur"]), traces_ds.shape[1])
            flat_uv = float(self.artifact_config["flat_uv"])
            ptp_uv = float(self.artifact_config["ptp_uv"])
            step_uv_ms = float(self.artifact_config["step_uv_ms"])
            emg_uv = float(self.artifact_config["emg_uv"])
            step_scale = 1000.0 / max(1.0, sf)

            eeg_ptp = bundle["eeg_ptp"]
            eeg_step = bundle["eeg_step"]
            emg_ptp = bundle["emg_ptp"]
            n_eeg = len(eeg_picks)

            channels_out: list[dict[str, Any]] = []
            for p_i, pick in enumerate(picks):
                ch_name = seg.ch_names[pick]
                is_emg = p_i >= n_eeg
                if not is_emg:
                    ptp_val = float(eeg_ptp[ei, p_i]) * 1e6
                    step_val = float(eeg_step[ei, p_i]) * 1e6 / step_scale
                    reasons: list[str] = []
                    if ptp_val < flat_uv:
                        reasons.append("Flatline")
                    if ptp_val > ptp_uv:
                        reasons.append("Max PTP")
                    if step_val > step_uv_ms:
                        reasons.append("Voltage Step")
                    channels_out.append({
                        "name": ch_name,
                        "type": "emg" if is_emg else "eeg",
                        "ptp_uv": round(ptp_val, 1),
                        "step_uv_ms": round(step_val, 1),
                        "flagged": bool(reasons),
                        "flag_reason": ", ".join(reasons),
                        "values_uv": np.round(traces_ds[p_i], 2).tolist(),
                    })
                else:
                    emg_i = p_i - n_eeg
                    ptp_val = float(emg_ptp[ei, emg_i]) * 1e6
                    flagged = ptp_val > emg_uv
                    channels_out.append({
                        "name": ch_name,
                        "type": "emg",
                        "ptp_uv": round(ptp_val, 1),
                        "step_uv_ms": None,
                        "flagged": bool(flagged),
                        "flag_reason": "EMG Activity" if flagged else "",
                        "values_uv": np.round(traces_ds[p_i], 2).tolist(),
                    })

            ep_meta = None
            if self.last_artifact_payload and self.last_artifact_payload.get("epochs"):
                ep_meta = self.last_artifact_payload["epochs"][ei]

            return sanitize_json_value({
                "status": "ok",
                "ep_idx": ei,
                "n_total": n_ep,
                "ep_dur": float(bundle["ep_dur"]),
                "times_sec": np.round(times_sec, 4).tolist(),
                "meta": ep_meta,
                "channels": channels_out,
            })

    def set_epoch_override(self, ep_idx: int | None, action: str) -> dict[str, Any]:
        with self._lock:
            if not self.preprocessed_segments or self.active_segment_idx is None or self.epoch_cache_bundle is None:
                raise ValueError("Run Signal Pre-Processing first.")
            seg_i = int(self.active_segment_idx)
            n_ep = int(self.epoch_cache_bundle["n_ep"])
            act = str(action or "auto").strip().lower()
            cur_map = self.epoch_overrides.setdefault(seg_i, {})

            if act == "reset_all":
                cur_map.clear()
            else:
                if ep_idx is None or int(ep_idx) < 0 or int(ep_idx) >= n_ep:
                    raise ValueError("Invalid epoch index.")
                ei = int(ep_idx)
                if act in ("keep", "reject"):
                    cur_map[ei] = act
                elif act == "auto":
                    cur_map.pop(ei, None)
                else:
                    raise ValueError(f"Unsupported override action: {action}")

            art = self._evaluate_artifacts_locked()
            spec = self._compute_spectral_locked()
            self.within_subject_cache = None
            self.within_subject_cache_key = None
            return sanitize_json_value({
                "artifacts": art,
                "spectral": spec,
            })

    def compute_aperiodic(self, fmin: float = 1.0, fmax: float = 40.0) -> dict[str, Any]:
        with self._lock:
            lo = max(0.5, float(fmin))
            hi = max(lo + 4.0, float(fmax))
            self.aperiodic_config = {"fmin": lo, "fmax": hi}
            use_med = "Median" in self.spectral_config["psd_agg"]
            rec_label = self.current_session["label"] if self.current_session else ""
            payload, df = compute_aperiodic_decomposition(
                clean_psd_bundle=self.clean_psd_bundle,
                use_median=use_med,
                fmin=lo,
                fmax=hi,
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
            )
            self.aperiodic_df = df
            return payload

    def compute_trajectory(self, bin_sec: float = 60.0, channels: list[str] | None = None) -> dict[str, Any]:
        with self._lock:
            self.trajectory_config["bin_sec"] = float(bin_sec)
            if channels is not None:
                self.trajectory_config["channels"] = list(channels)
            is_rel = "Relative" in self.spectral_config["power_norm"]
            use_med = "Median" in self.spectral_config["psd_agg"]
            rec_label = self.current_session["label"] if self.current_session else ""
            total_dur_min = (
                float(self.epoch_cache_bundle["total_dur_min"])
                if self.epoch_cache_bundle
                else float(self.target_config["window_min"])
            )
            win_stages, win_markers = self._get_window_stages_and_markers_locked(
                self.active_segment_idx, total_dur_min
            )
            payload, df = compute_trajectory_data(
                clean_psd_bundle=self.clean_psd_bundle,
                selected_bands=self.selected_bands,
                is_relative=is_rel,
                use_median=use_med,
                bin_sec=float(bin_sec),
                total_dur_min=total_dur_min,
                win_stages=win_stages,
                win_markers=win_markers,
                channels=self.trajectory_config.get("channels", []),
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
            )
            self.trajectory_df = df
            return payload

    def compute_micro(self, sp_fmin: float = 12.0, sp_fmax: float = 15.0) -> dict[str, Any]:
        with self._lock:
            self.micro_config = {"sp_fmin": float(sp_fmin), "sp_fmax": float(sp_fmax)}
            seg = (
                self.preprocessed_segments[self.active_segment_idx]
                if (self.active_segment_idx is not None and self.preprocessed_segments)
                else None
            )
            clean_mask = (
                self.clean_psd_bundle.get("clean_ep_mask")
                if self.clean_psd_bundle is not None
                else None
            )
            total_dur_min = (
                float(seg.times[-1]) / 60.0
                if seg is not None and len(seg.times) > 0
                else float(self.target_config["window_min"])
            )
            win_stages, win_markers = self._get_window_stages_and_markers_locked(
                self.active_segment_idx, total_dur_min
            )
            rec_label = self.current_session["label"] if self.current_session else ""
            ma_summary = extract_window_ma_summary(win_stages, win_markers, total_dur_min, df_stages=self.df_stages)
            payload, df, coupling_df = compute_micro_architecture(
                selected_segment=seg,
                clean_ep_mask=clean_mask,
                ep_dur=float(self.epoch_len),
                win_stages=win_stages,
                win_markers=win_markers,
                rejected_intervals=self.rejected_intervals,
                sp_fmin=float(sp_fmin),
                sp_fmax=float(sp_fmax),
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
                ma_summary=ma_summary,
            )
            self.micro_df = df
            self.coupling_df = coupling_df
            return payload

    def compute_rem(
        self,
        eog_ch1: str = "AUTO",
        eog_ch2: str = "AUTO",
        min_amp_uv: float = 50.0,
        dur_min: float = 0.3,
        dur_max: float = 1.2,
        rem_only: bool = True,
    ) -> dict[str, Any]:
        with self._lock:
            self.rem_config = {
                "eog_ch1": str(eog_ch1 or "AUTO"),
                "eog_ch2": str(eog_ch2 if eog_ch2 is not None else "AUTO"),
                "min_amp_uv": max(10.0, float(min_amp_uv)),
                "dur_min": max(0.05, float(dur_min)),
                "dur_max": max(float(dur_min) + 0.1, float(dur_max)),
                "rem_only": bool(rem_only),
            }
            seg = (
                self.preprocessed_segments[self.active_segment_idx]
                if (self.active_segment_idx is not None and self.preprocessed_segments)
                else None
            )
            if seg is None:
                return {"status": "empty", "message": "Run Signal Pre-Processing first."}

            clean_mask = (
                self.clean_psd_bundle.get("clean_ep_mask")
                if self.clean_psd_bundle is not None
                else None
            )
            total_dur_sec = float(seg.times[-1]) if len(seg.times) > 0 else float(self.target_config["window_min"]) * 60.0
            total_dur_min = total_dur_sec / 60.0
            win_stages, win_markers = self._get_window_stages_and_markers_locked(
                self.active_segment_idx, total_dur_min
            )
            rec_label = self.current_session["label"] if self.current_session else ""

            # Resolve channels for whole-night REM density lookup
            auto_det = auto_detect_eog_channels(list(seg.ch_names))
            eff_ch1 = auto_det["eog_ch1"] if self.rem_config["eog_ch1"] == "AUTO" else self.rem_config["eog_ch1"]
            if self.rem_config["eog_ch2"] == "AUTO":
                eff_ch2 = auto_det["eog_ch2"] if self.rem_config["eog_ch1"] == "AUTO" else ""
            else:
                eff_ch2 = self.rem_config["eog_ch2"]

            raw_path = (self.current_session.get("raw_path") or self.current_session.get("vhdr_path")) if self.current_session else None
            raw_vmrk = self.current_session.get("vmrk_path") if self.current_session else None
            marker_p = self.current_session.get("marker_path") if self.current_session else None
            wn_key = (
                str(raw_path) if raw_path else "",
                eff_ch1,
                eff_ch2,
                round(self.rem_config["min_amp_uv"], 1),
                round(self.rem_config["dur_min"], 2),
                round(self.rem_config["dur_max"], 2),
                round(float(self.fs), 2),
                len(self.df_stages),
            )
            if wn_key not in self.whole_night_rem_cache:
                self.whole_night_rem_cache[wn_key] = compute_whole_night_rem_density(
                    raw_path=Path(raw_path) if raw_path else None,
                    df_stages=self.df_stages,
                    df_markers=self.df_markers,
                    raw_vmrk_path=Path(raw_vmrk) if raw_vmrk else None,
                    marker_path=Path(marker_p) if marker_p else None,
                    marker_fs=float(self.fs),
                    eog_ch1=eff_ch1,
                    eog_ch2=eff_ch2,
                    min_amp_uv=self.rem_config["min_amp_uv"],
                    dur_min=self.rem_config["dur_min"],
                    dur_max=self.rem_config["dur_max"],
                )
            wn_density = self.whole_night_rem_cache[wn_key]

            awake_start_sec = None
            if not self.awakenings.empty and self.active_segment_idx is not None and self.active_segment_idx < len(self.awakenings):
                awake_end_sec = (float(self.awakenings.iloc[self.active_segment_idx]["Position"]) - 1.0) / float(self.fs)
                awake_start_sec = max(0.0, awake_end_sec - total_dur_sec)

            payload, ev_df, sum_df = compute_rem_density(
                selected_segment=seg,
                clean_ep_mask=clean_mask,
                ep_dur=float(self.epoch_len),
                win_stages=win_stages,
                win_markers=win_markers,
                rejected_intervals=self.rejected_intervals,
                eog_ch1=self.rem_config["eog_ch1"],
                eog_ch2=self.rem_config["eog_ch2"],
                min_amp_uv=self.rem_config["min_amp_uv"],
                dur_min=self.rem_config["dur_min"],
                dur_max=self.rem_config["dur_max"],
                rem_only=self.rem_config["rem_only"],
                whole_night_density=wn_density,
                awake_start_sec=awake_start_sec,
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
            )
            self.rem_events_df = ev_df
            self.rem_summary_df = sum_df
            return payload

    def compute_complexity(self, bin_sec: float = 60.0) -> dict[str, Any]:
        with self._lock:
            self.complexity_config["bin_sec"] = float(bin_sec)
            seg = (
                self.preprocessed_segments[self.active_segment_idx]
                if (self.active_segment_idx is not None and self.preprocessed_segments)
                else None
            )
            clean_mask = (
                self.clean_psd_bundle.get("clean_ep_mask")
                if self.clean_psd_bundle is not None
                else None
            )
            total_dur_min = (
                float(seg.times[-1]) / 60.0
                if seg is not None and len(seg.times) > 0
                else float(self.target_config["window_min"])
            )
            win_stages, win_markers = self._get_window_stages_and_markers_locked(
                self.active_segment_idx, total_dur_min
            )
            rec_label = self.current_session["label"] if self.current_session else ""
            payload, df = compute_complexity_analysis(
                selected_segment=seg,
                clean_psd_bundle=self.clean_psd_bundle,
                clean_ep_mask=clean_mask,
                ep_dur=float(self.epoch_len),
                bin_sec=float(bin_sec),
                win_stages=win_stages,
                win_markers=win_markers,
                h_freq=float(self.preprocess_config.get("h_freq") or 45.0),
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
            )
            self.complexity_df = df
            return payload

    def compute_connectivity(self) -> dict[str, Any]:
        with self._lock:
            seg = (
                self.preprocessed_segments[self.active_segment_idx]
                if (self.active_segment_idx is not None and self.preprocessed_segments)
                else None
            )
            clean_mask = (
                self.clean_psd_bundle.get("clean_ep_mask")
                if self.clean_psd_bundle is not None
                else None
            )
            use_med = "Median" in self.spectral_config["psd_agg"]
            hot_zone = compute_posterior_hot_zone(self.clean_psd_bundle, use_median=use_med)
            rec_label = self.current_session["label"] if self.current_session else ""
            payload, pairs_df, summary_df = compute_wpli_connectivity(
                selected_segment=seg,
                clean_ep_mask=clean_mask,
                ep_dur=float(self.epoch_len),
                h_freq=float(self.preprocess_config.get("h_freq") or 45.0),
                hot_zone=hot_zone,
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
            )
            self.wpli_pairs_df = pairs_df
            self.wpli_summary_df = summary_df
            return payload

    def compute_physiology(
        self,
        ecg_ch: str = "AUTO",
        emg_ch: str = "AUTO",
        resp_ch: str = "AUTO",
    ) -> dict[str, Any]:
        with self._lock:
            self.physiology_config = {
                "ecg_ch": str(ecg_ch if ecg_ch is not None else "AUTO"),
                "emg_ch": str(emg_ch if emg_ch is not None else "AUTO"),
                "resp_ch": str(resp_ch if resp_ch is not None else "AUTO"),
            }
            seg = (
                self.preprocessed_segments[self.active_segment_idx]
                if (self.active_segment_idx is not None and self.preprocessed_segments)
                else None
            )
            total_dur_min = (
                float(seg.times[-1]) / 60.0
                if seg is not None and len(seg.times) > 0
                else float(self.target_config["window_min"])
            )
            win_stages, win_markers = self._get_window_stages_and_markers_locked(
                self.active_segment_idx, total_dur_min
            )
            rec_label = self.current_session["label"] if self.current_session else ""
            payload, phys_df = compute_physiology_analysis(
                selected_segment=seg,
                win_stages=win_stages,
                win_markers=win_markers,
                rejected_intervals=self.rejected_intervals,
                ecg_ch=self.physiology_config["ecg_ch"],
                emg_ch=self.physiology_config["emg_ch"],
                resp_ch=self.physiology_config["resp_ch"],
                notch_freq=float(self.preprocess_config.get("notch_freq") or 50.0),
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
            )
            self.physiology_df = phys_df
            return payload

    def compute_asymmetry(self) -> dict[str, Any]:
        with self._lock:
            use_med = "Median" in self.spectral_config["psd_agg"]
            rec_label = self.current_session["label"] if self.current_session else ""
            payload, df = compute_asymmetry_gradients(
                clean_psd_bundle=self.clean_psd_bundle,
                use_median=use_med,
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
            )
            self.asymmetry_df = df
            return payload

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
            ov_key = tuple(sorted(self.epoch_overrides.get(self.active_segment_idx or 0, {}).items()))
            # Omit slider_min/compare_stim/pre-post widths so scrubbing reuses precomputed Fixed Scale limits and interpolator.
            precomp_key = (
                self.active_segment_idx,
                self.epoch_len,
                self.artifact_config["flat_uv"],
                self.artifact_config["ptp_uv"],
                self.artifact_config["step_uv_ms"],
                self.artifact_config["emg_uv"],
                ov_key,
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

    BATCH_GROUP_LABELS: dict[str, str] = {
        "macro": "Whole-Night Macro",
        "stages": "Pre-Awakening Stages",
        "bandpower": "Spectral Bandpower",
        "aperiodic": "Aperiodic 1-f",
        "trajectory": "Time Trajectory",
        "micro": "Spindles & SO",
        "coupling": "SO-Spindle Coupling & +MA",
        "rem": "REM Density & Phasic-Tonic",
        "complexity": "Signal Complexity & Entropy",
        "asymmetry": "Asymmetry & Hot Zone",
        "connectivity": "Hot Zone & Connectivity (wPLI)",
        "physiology": "Autonomic Physiology",
    }

    def start_batch_job(self, groups: list[str] | None = None) -> str:
        with self._lock:
            if not self.preprocessed_segments:
                raise ValueError("Run Signal Pre-Processing before generating the session summary.")
            if self.summary_df.empty:
                raise ValueError("No pre-awakening stage metadata available.")

            valid_groups = list(self.BATCH_GROUP_LABELS.keys())
            if groups:
                sel_groups = [g for g in valid_groups if g in set(groups)]
            else:
                sel_groups = list(valid_groups)
            if not sel_groups:
                raise ValueError("Select at least one metric group to export.")
            self.batch_groups = sel_groups

            # Snapshot mutable config/segments under lock so batch DSP runs lock-free.
            snap_segments = list(self.preprocessed_segments)
            snap_summary = self.summary_df.copy()
            snap_stats = self.stats_df.copy()
            snap_stages_df = self.df_stages.copy()
            snap_markers_df = self.df_markers.copy()
            snap_awakenings = self.awakenings.copy()
            snap_fs = float(self.fs)
            snap_sess = dict(self.current_session) if self.current_session else {}
            snap_rec_label = snap_sess.get("label", "")
            snap_ep_dur = float(self.epoch_len)
            snap_art = dict(self.artifact_config)
            snap_overrides = {int(k): dict(v) for k, v in self.epoch_overrides.items()}
            snap_max_f = float(self.preprocess_config.get("h_freq") or 45.0)
            snap_notch_f = float(self.preprocess_config.get("notch_freq") or 50.0)
            snap_bands = list(self.selected_bands)
            snap_power_norm = self.spectral_config["power_norm"]
            snap_is_rel = "Relative" in snap_power_norm
            snap_use_med = "Median" in self.spectral_config["psd_agg"]
            snap_ap_cfg = dict(self.aperiodic_config)
            snap_traj_cfg = dict(self.trajectory_config)
            snap_micro_cfg = dict(self.micro_config)
            snap_rem_cfg = dict(self.rem_config)
            snap_comp_cfg = dict(self.complexity_config)
            snap_phys_cfg = dict(self.physiology_config)
            snap_aw_stage_markers = [
                self._get_window_stages_and_markers_locked(
                    aw_i,
                    float(seg.times[-1]) / 60.0 if len(seg.times) > 0 else float(self.target_config["window_min"]),
                )
                for aw_i, seg in enumerate(snap_segments)
            ]

        job_id = self._create_job("batch", "Session Summary Batch Computation")

        def _worker() -> None:
            try:
                sel_set = set(sel_groups)
                bp_rows: list[pd.DataFrame] = []
                ap_rows: list[pd.DataFrame] = []
                traj_rows: list[pd.DataFrame] = []
                micro_rows: list[pd.DataFrame] = []
                coupling_rows: list[pd.DataFrame] = []
                rem_rows: list[pd.DataFrame] = []
                comp_rows: list[pd.DataFrame] = []
                asym_rows: list[pd.DataFrame] = []
                conn_rows: list[pd.DataFrame] = []
                phys_rows: list[pd.DataFrame] = []

                need_psd = bool(sel_set & {"bandpower", "aperiodic", "trajectory", "asymmetry", "complexity", "connectivity"})
                need_micro = bool(sel_set & {"micro", "coupling"})
                need_rem = "rem" in sel_set
                need_phys = "physiology" in sel_set
                total = max(1, len(snap_segments))

                wn_rem_density: float | None = None
                if need_rem and snap_segments:
                    auto_eog = auto_detect_eog_channels(list(snap_segments[0].ch_names))
                    eff_c1 = auto_eog["eog_ch1"] if snap_rem_cfg.get("eog_ch1", "AUTO") == "AUTO" else snap_rem_cfg["eog_ch1"]
                    if snap_rem_cfg.get("eog_ch2", "AUTO") == "AUTO":
                        eff_c2 = auto_eog["eog_ch2"] if snap_rem_cfg.get("eog_ch1", "AUTO") == "AUTO" else ""
                    else:
                        eff_c2 = snap_rem_cfg["eog_ch2"]
                    rp = snap_sess.get("raw_path") or snap_sess.get("vhdr_path")
                    vp = snap_sess.get("vmrk_path")
                    mp = snap_sess.get("marker_path")
                    wn_rem_density = compute_whole_night_rem_density(
                        raw_path=Path(rp) if rp else None,
                        df_stages=snap_stages_df,
                        df_markers=snap_markers_df,
                        raw_vmrk_path=Path(vp) if vp else None,
                        marker_path=Path(mp) if mp else None,
                        marker_fs=snap_fs,
                        eog_ch1=eff_c1,
                        eog_ch2=eff_c2,
                        min_amp_uv=float(snap_rem_cfg.get("min_amp_uv", 50.0)),
                        dur_min=float(snap_rem_cfg.get("dur_min", 0.3)),
                        dur_max=float(snap_rem_cfg.get("dur_max", 1.2)),
                    )

                for aw_i, seg in enumerate(snap_segments):
                    self._update_job(
                        job_id,
                        pct=int(5 + 88.0 * (aw_i / total)),
                        subtitle=f"Computing clean metrics for Awakening {aw_i + 1} of {len(snap_segments)}...",
                    )
                    eeg_ep_b, eeg_ptp_b, eeg_step_b, emg_ptp_b, eeg_p, emg_p, ep_samps = extract_epoch_metrics(
                        seg, snap_ep_dur
                    )
                    sf = float(seg.info["sfreq"])
                    n_total = int(eeg_ptp_b.shape[0])
                    eeg_names_b = [seg.ch_names[p] for p in eeg_p]
                    emg_names_b = [seg.ch_names[p] for p in emg_p]
                    total_dur_sec_b = float(seg.times[-1]) if len(seg.times) > 0 else 0.0
                    total_dur_min_b = total_dur_sec_b / 60.0

                    ep_res_b = compute_epoch_details(
                        eeg_ptp=eeg_ptp_b,
                        eeg_step=eeg_step_b,
                        emg_ptp=emg_ptp_b,
                        eeg_names=eeg_names_b,
                        emg_names=emg_names_b,
                        sfreq=sf,
                        flat_uv=snap_art["flat_uv"],
                        ptp_uv=snap_art["ptp_uv"],
                        step_uv_ms=snap_art["step_uv_ms"],
                        emg_uv=snap_art["emg_uv"],
                        ep_dur=snap_ep_dur,
                        total_dur_min=total_dur_min_b,
                        overrides=snap_overrides.get(aw_i, {}),
                    )
                    valid_b = ep_res_b["valid_idx"]
                    rej_mask_b = ep_res_b["rej_mask"]
                    n_clean = int(len(valid_b))
                    win_st_b, win_mk_b = snap_aw_stage_markers[aw_i]
                    rej_iv_b = [
                        (((int(ri) * snap_ep_dur) / 60.0) - total_dur_min_b, (((int(ri) + 1) * snap_ep_dur) / 60.0) - total_dur_min_b)
                        for ri in np.flatnonzero(rej_mask_b)
                    ]

                    if need_rem:
                        aw_start_s = None
                        if not snap_awakenings.empty and aw_i < len(snap_awakenings):
                            aw_end_s = (float(snap_awakenings.iloc[aw_i]["Position"]) - 1.0) / snap_fs
                            aw_start_s = max(0.0, aw_end_s - total_dur_sec_b)
                        _, _, rem_sum_b = compute_rem_density(
                            selected_segment=seg,
                            clean_ep_mask=~rej_mask_b if len(rej_mask_b) else None,
                            ep_dur=snap_ep_dur,
                            win_stages=win_st_b,
                            win_markers=win_mk_b,
                            rejected_intervals=rej_iv_b,
                            eog_ch1=str(snap_rem_cfg.get("eog_ch1", "AUTO")),
                            eog_ch2=str(snap_rem_cfg.get("eog_ch2", "AUTO")),
                            min_amp_uv=float(snap_rem_cfg.get("min_amp_uv", 50.0)),
                            dur_min=float(snap_rem_cfg.get("dur_min", 0.3)),
                            dur_max=float(snap_rem_cfg.get("dur_max", 1.2)),
                            rem_only=bool(snap_rem_cfg.get("rem_only", True)),
                            whole_night_density=wn_rem_density,
                            awake_start_sec=aw_start_s,
                            rec_label=snap_rec_label,
                            segment_idx=aw_i,
                        )
                        if not rem_sum_b.empty:
                            rem_rows.append(rem_sum_b)

                    if need_phys:
                        _, phys_df_b = compute_physiology_analysis(
                            selected_segment=seg,
                            win_stages=win_st_b,
                            win_markers=win_mk_b,
                            rejected_intervals=rej_iv_b,
                            ecg_ch=str(snap_phys_cfg.get("ecg_ch", "AUTO")),
                            emg_ch=str(snap_phys_cfg.get("emg_ch", "AUTO")),
                            resp_ch=str(snap_phys_cfg.get("resp_ch", "AUTO")),
                            notch_freq=snap_notch_f,
                            rec_label=snap_rec_label,
                            segment_idx=aw_i,
                        )
                        if not phys_df_b.empty:
                            phys_rows.append(phys_df_b)

                    if n_total == 0 or len(eeg_p) == 0 or n_clean == 0:
                        continue

                    if need_psd:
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
                        psd_bundle_b = {
                            "psd_uv": psd_uv_b,
                            "freqs": freqs_b,
                            "ch_names": eeg_names_b,
                            "ep_start_sec": valid_b.astype(np.float64) * snap_ep_dur,
                            "ep_dur": snap_ep_dur,
                            "n_clean": n_clean,
                        }

                        if "bandpower" in sel_set:
                            psd_agg_b = np.median(psd_uv_b, axis=0) if snap_use_med else psd_uv_b.mean(axis=0)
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
                            bp_rows.append(df_aw)

                        if "aperiodic" in sel_set:
                            _, ap_df_b = compute_aperiodic_decomposition(
                                clean_psd_bundle=psd_bundle_b,
                                use_median=snap_use_med,
                                fmin=snap_ap_cfg["fmin"],
                                fmax=snap_ap_cfg["fmax"],
                                rec_label=snap_rec_label,
                                segment_idx=aw_i,
                            )
                            if not ap_df_b.empty:
                                ap_rows.append(ap_df_b)

                        if "trajectory" in sel_set:
                            _, traj_df_b = compute_trajectory_data(
                                clean_psd_bundle=psd_bundle_b,
                                selected_bands=snap_bands,
                                is_relative=snap_is_rel,
                                use_median=snap_use_med,
                                bin_sec=float(snap_traj_cfg.get("bin_sec", 60.0)),
                                total_dur_min=total_dur_min_b,
                                win_stages=win_st_b,
                                win_markers=win_mk_b,
                                channels=snap_traj_cfg.get("channels", []),
                                rec_label=snap_rec_label,
                                segment_idx=aw_i,
                            )
                            if not traj_df_b.empty:
                                traj_rows.append(traj_df_b)

                        if "asymmetry" in sel_set:
                            _, asym_df_b = compute_asymmetry_gradients(
                                clean_psd_bundle=psd_bundle_b,
                                use_median=snap_use_med,
                                rec_label=snap_rec_label,
                                segment_idx=aw_i,
                            )
                            if not asym_df_b.empty:
                                asym_rows.append(asym_df_b)

                        if "complexity" in sel_set:
                            _, comp_df_b = compute_complexity_analysis(
                                selected_segment=seg,
                                clean_psd_bundle=psd_bundle_b,
                                clean_ep_mask=~rej_mask_b,
                                ep_dur=snap_ep_dur,
                                bin_sec=float(snap_comp_cfg.get("bin_sec", 60.0)),
                                win_stages=win_st_b,
                                win_markers=win_mk_b,
                                h_freq=snap_max_f,
                                rec_label=snap_rec_label,
                                segment_idx=aw_i,
                            )
                            if not comp_df_b.empty:
                                comp_rows.append(comp_df_b)

                        if "connectivity" in sel_set:
                            hz_b = compute_posterior_hot_zone(psd_bundle_b, use_median=snap_use_med)
                            _, _, conn_sum_b = compute_wpli_connectivity(
                                selected_segment=seg,
                                clean_ep_mask=~rej_mask_b,
                                ep_dur=snap_ep_dur,
                                h_freq=snap_max_f,
                                hot_zone=hz_b,
                                rec_label=snap_rec_label,
                                segment_idx=aw_i,
                            )
                            if not conn_sum_b.empty:
                                conn_rows.append(conn_sum_b)

                    if need_micro:
                        ma_sum_b = extract_window_ma_summary(win_st_b, win_mk_b, total_dur_min_b, df_stages=snap_stages_df)
                        _, micro_df_b, coup_df_b = compute_micro_architecture(
                            selected_segment=seg,
                            clean_ep_mask=~rej_mask_b,
                            ep_dur=snap_ep_dur,
                            win_stages=win_st_b,
                            win_markers=win_mk_b,
                            rejected_intervals=rej_iv_b,
                            sp_fmin=float(snap_micro_cfg.get("sp_fmin", 12.0)),
                            sp_fmax=float(snap_micro_cfg.get("sp_fmax", 15.0)),
                            rec_label=snap_rec_label,
                            segment_idx=aw_i,
                            ma_summary=ma_sum_b,
                        )
                        if "micro" in sel_set and not micro_df_b.empty:
                            micro_rows.append(micro_df_b)
                        if "coupling" in sel_set and not coup_df_b.empty:
                            coupling_rows.append(coup_df_b)

                sheets_out: dict[str, pd.DataFrame] = {}
                if "macro" in sel_set and not snap_stats.empty:
                    sheets_out["macro"] = snap_stats
                if "stages" in sel_set and not snap_summary.empty:
                    sheets_out["stages"] = snap_summary
                if "bandpower" in sel_set and bp_rows:
                    all_bp_df = pd.concat(bp_rows, ignore_index=True)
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
                    sheets_out["bandpower"] = pd.merge(snap_summary[meta_cols], all_bp_df, on="Awakening", how="inner")
                if "aperiodic" in sel_set and ap_rows:
                    sheets_out["aperiodic"] = pd.concat(ap_rows, ignore_index=True)
                if "trajectory" in sel_set and traj_rows:
                    sheets_out["trajectory"] = pd.concat(traj_rows, ignore_index=True)
                if "micro" in sel_set and micro_rows:
                    sheets_out["micro"] = pd.concat(micro_rows, ignore_index=True)
                if "coupling" in sel_set and coupling_rows:
                    sheets_out["coupling"] = pd.concat(coupling_rows, ignore_index=True)
                if "rem" in sel_set and rem_rows:
                    sheets_out["rem"] = pd.concat(rem_rows, ignore_index=True)
                if "complexity" in sel_set and comp_rows:
                    sheets_out["complexity"] = pd.concat(comp_rows, ignore_index=True)
                if "asymmetry" in sel_set and asym_rows:
                    sheets_out["asymmetry"] = pd.concat(asym_rows, ignore_index=True)
                if "connectivity" in sel_set and conn_rows:
                    sheets_out["connectivity"] = pd.concat(conn_rows, ignore_index=True)
                if "physiology" in sel_set and phys_rows:
                    sheets_out["physiology"] = pd.concat(phys_rows, ignore_index=True)

                primary_df = sheets_out.get("bandpower")
                if primary_df is None:
                    primary_df = next((df for df in sheets_out.values() if not df.empty), pd.DataFrame())

                with self._lock:
                    self.batch_sheets = sheets_out
                    self.master_export_df = primary_df

                self._update_job(job_id, pct=100, status="done", subtitle="Modular export tables ready.")
            except Exception as exc:
                self._update_job(job_id, status="error", error=str(exc), subtitle=f"Failed: {exc}")

        threading.Thread(target=_worker, daemon=True).start()
        return job_id

    def get_batch_result(self) -> dict[str, Any]:
        with self._lock:
            rec_label = self.current_session["label"] if self.current_session else "Recording"
            safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", Path(rec_label).stem) or "Recording"
            default_dir = _default_start_dir()
            non_empty = [(k, df) for k, df in self.batch_sheets.items() if df is not None and not df.empty]
            if not non_empty and not self.master_export_df.empty:
                non_empty = [("bandpower", self.master_export_df)]

            default_ext = "xlsx" if len(non_empty) > 1 else "csv"
            default_fname = f"{safe_stem}_PreAwakening_Summary.{default_ext}"

            if not non_empty:
                return sanitize_json_value({
                    "status": "empty",
                    "message": "No clean epochs or rows retained for the selected export groups.",
                    "n_awakenings": 0,
                    "n_rows": 0,
                    "sheets": [],
                    "table": {"columns": [], "rows": []},
                    "default_dir": default_dir,
                    "default_filename": default_fname,
                })

            sheets_meta = [
                {
                    "key": k,
                    "label": self.BATCH_GROUP_LABELS.get(k, k),
                    "n_rows": int(len(df)),
                    "table": df_to_records(df),
                }
                for k, df in non_empty
            ]
            primary_df = non_empty[0][1]
            for k, df in non_empty:
                if k == "bandpower":
                    primary_df = df
                    break
            n_aw = (
                int(primary_df["Awakening"].nunique())
                if "Awakening" in primary_df.columns
                else int(len(self.awakenings))
            )
            total_rows = sum(int(len(df)) for _, df in non_empty)
            return sanitize_json_value({
                "status": "ok",
                "n_awakenings": n_aw,
                "n_rows": int(total_rows),
                "sheets": sheets_meta,
                "table": df_to_records(primary_df),
                "default_dir": default_dir,
                "default_filename": default_fname,
            })

    def _get_export_df_locked(self, table_name: str) -> tuple[pd.DataFrame, str]:
        rec_label = self.current_session["label"] if self.current_session else "Recording"
        safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", Path(rec_label).stem) or "Recording"
        aw_num = (self.active_segment_idx + 1) if self.active_segment_idx is not None else 1
        key = str(table_name or "master").strip().lower()
        if key == "stages":
            return self.summary_df, f"{safe_stem}_PreAwakening_Stages.csv"
        if key == "stats":
            return self.stats_df, f"{safe_stem}_Sleep_Statistics.csv"
        if key == "bandpower":
            return self.bp_df, f"{safe_stem}_Awakening{aw_num}_Bandpower.csv"
        if key == "aperiodic":
            if self.aperiodic_df.empty and self.clean_psd_bundle is not None:
                self.compute_aperiodic(self.aperiodic_config["fmin"], self.aperiodic_config["fmax"])
            return self.aperiodic_df, f"{safe_stem}_Awakening{aw_num}_Aperiodic_1f.csv"
        if key == "trajectory":
            if self.trajectory_df.empty and self.clean_psd_bundle is not None:
                self.compute_trajectory(self.trajectory_config["bin_sec"], self.trajectory_config.get("channels"))
            return self.trajectory_df, f"{safe_stem}_Awakening{aw_num}_Trajectory.csv"
        if key == "micro":
            if self.micro_df.empty and self.clean_psd_bundle is not None:
                self.compute_micro(self.micro_config["sp_fmin"], self.micro_config["sp_fmax"])
            return self.micro_df, f"{safe_stem}_Awakening{aw_num}_Spindles_SO.csv"
        if key == "coupling":
            if self.coupling_df.empty and self.clean_psd_bundle is not None:
                self.compute_micro(self.micro_config["sp_fmin"], self.micro_config["sp_fmax"])
            return self.coupling_df, f"{safe_stem}_Awakening{aw_num}_SO_Spindle_Coupling.csv"
        if key == "rem":
            if self.rem_events_df.empty and self.rem_summary_df.empty and self.preprocessed_segments:
                self.compute_rem(**self.rem_config)
            df_rem = self.rem_events_df if not self.rem_events_df.empty else self.rem_summary_df
            return df_rem, f"{safe_stem}_Awakening{aw_num}_REM_Density.csv"
        if key == "complexity":
            if self.complexity_df.empty and self.clean_psd_bundle is not None:
                self.compute_complexity(self.complexity_config["bin_sec"])
            return self.complexity_df, f"{safe_stem}_Awakening{aw_num}_Complexity.csv"
        if key == "asymmetry":
            if self.asymmetry_df.empty and self.clean_psd_bundle is not None:
                self.compute_asymmetry()
            return self.asymmetry_df, f"{safe_stem}_Awakening{aw_num}_Asymmetry_HotZone.csv"
        if key == "wpli":
            if self.wpli_pairs_df.empty and self.clean_psd_bundle is not None:
                self.compute_connectivity()
            return self.wpli_pairs_df, f"{safe_stem}_Awakening{aw_num}_Connectivity_wPLI.csv"
        if key == "physiology":
            if self.physiology_df.empty and self.preprocessed_segments:
                self.compute_physiology(**self.physiology_config)
            return self.physiology_df, f"{safe_stem}_Awakening{aw_num}_Physiology.csv"
        if key == "master":
            return self.master_export_df, f"{safe_stem}_PreAwakening_Summary.csv"
        raise ValueError(f"Unknown export table: {table_name}")

    def export_table(
        self,
        table_name: str,
        fmt: str = "csv",
        save_dir: str | None = None,
        filename: str | None = None,
        groups: list[str] | None = None,
        wide_scope: str = "summary",
    ) -> tuple[bytes, str, str] | dict[str, Any]:
        fmt_raw = str(fmt or "csv").strip().lower()
        fmt_norm = fmt_raw if fmt_raw in ("xlsx", "xlsx_wide") else "csv"
        ext = ".xlsx" if fmt_norm in ("xlsx", "xlsx_wide") else ".csv"
        media_type = (
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            if fmt_norm in ("xlsx", "xlsx_wide")
            else "text/csv; charset=utf-8"
        )
        key = str(table_name or "master").strip().lower()
        with self._lock:
            rec_label = self.current_session["label"] if self.current_session else "Recording"
            safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", Path(rec_label).stem) or "Recording"

            if key == "master":
                sel_set = set(groups) if groups else None
                sheets_items = [
                    (k, self.BATCH_GROUP_LABELS.get(k, k), df)
                    for k, df in self.batch_sheets.items()
                    if df is not None and not df.empty and (sel_set is None or k in sel_set)
                ]
                if not sheets_items and not self.master_export_df.empty:
                    sheets_items = [("bandpower", "Spectral Bandpower", self.master_export_df)]
                if not sheets_items:
                    raise ValueError("No rows available to export for the selected metric groups.")

                base_default = f"{safe_stem}_PreAwakening_Summary{ext}"
                if fmt_norm == "xlsx_wide":
                    sheets_map = {k: df for k, _, df in sheets_items}
                    wide_df, sections, flagged_rows = build_wide_awakening_table(
                        sheets_map=sheets_map,
                        selected_groups=[k for k, _, _ in sheets_items],
                        wide_scope=wide_scope,
                        is_study=False,
                    )
                    if wide_df.empty:
                        raise ValueError("No awakening rows available for single-sheet wide export.")
                    raw_bytes = build_single_sheet_wide_xlsx_bytes(
                        wide_df,
                        sections=sections,
                        flagged_rows=flagged_rows,
                        sheet_name="PreAwakening_Wide",
                    )
                    base_default = f"{safe_stem}_PreAwakening_Wide.xlsx"
                    n_rows = int(len(wide_df))
                elif fmt_norm == "xlsx":
                    raw_bytes = build_multisheet_xlsx_bytes([(lbl, df) for _, lbl, df in sheets_items])
                    n_rows = sum(int(len(df)) for _, _, df in sheets_items)
                elif len(sheets_items) == 1:
                    raw_bytes = sheets_items[0][2].to_csv(index=False).encode("utf-8-sig")
                    n_rows = sum(int(len(df)) for _, _, df in sheets_items)
                else:
                    ext = ".zip"
                    media_type = "application/zip"
                    base_default = f"{safe_stem}_PreAwakening_Summary.zip"
                    zbuf = io.BytesIO()
                    with zipfile.ZipFile(zbuf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                        for _, lbl, df in sheets_items:
                            safe_lbl = re.sub(r"[^A-Za-z0-9._\-]+", "_", lbl)
                            zf.writestr(
                                f"{safe_stem}_{safe_lbl}.csv",
                                df.to_csv(index=False).encode("utf-8-sig"),
                            )
                    raw_bytes = zbuf.getvalue()
                    n_rows = sum(int(len(df)) for _, _, df in sheets_items)
            else:
                df, default_fname = self._get_export_df_locked(table_name)
                if df is None or df.empty:
                    raise ValueError(f"No rows available to export for '{table_name}'.")
                if fmt_norm in ("xlsx", "xlsx_wide"):
                    raw_bytes = build_xlsx_bytes(df, sheet_name=str(table_name or "Onera"))
                else:
                    raw_bytes = df.to_csv(index=False).encode("utf-8-sig")
                base_default = str(Path(default_fname).with_suffix(ext))
                n_rows = int(len(df))

            clean_name = Path(str(filename or base_default).strip() or base_default).name
            stem = Path(clean_name).stem or Path(base_default).stem
            clean_name = f"{stem}{ext}"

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

    # ================================================================== #
    # MULTI-SUBJECT BATCH STUDY MODE & DRILL-DOWN OVERRIDES              #
    # ================================================================== #
    STUDY_SHEET_LABELS: dict[str, str] = {
        "qc": "QC & Overrides Summary",
        "macro": "Whole-Night Macro",
        "stages": "Pre-Awakening Stages",
        "bandpower": "Spectral Bandpower",
        "aperiodic": "Aperiodic 1-f",
        "trajectory": "Time Trajectory",
        "micro": "Spindles & SO",
        "coupling": "SO-Spindle Coupling & +MA",
        "rem": "REM Density & Phasic-Tonic",
        "complexity": "Signal Complexity & Entropy",
        "asymmetry": "Asymmetry & Hot Zone",
        "connectivity": "Hot Zone & Connectivity (wPLI)",
        "physiology": "Autonomic Physiology",
    }

    def _snapshot_current_global_locked(self) -> dict[str, Any]:
        return copy.deepcopy({
            "target_config": dict(self.target_config),
            "preprocess_config": dict(self.preprocess_config),
            "artifact_config": dict(self.artifact_config),
            "epoch_len": float(self.epoch_len),
            "spectral_config": dict(self.spectral_config),
            "aperiodic_config": dict(self.aperiodic_config),
            "trajectory_config": dict(self.trajectory_config),
            "micro_config": dict(self.micro_config),
            "rem_config": dict(self.rem_config),
            "complexity_config": dict(self.complexity_config),
            "physiology_config": dict(self.physiology_config),
            "fs": float(self.fs),
        })

    def _restore_global_snapshot_locked(self, snap: dict[str, Any] | None) -> None:
        if not snap:
            return
        self.target_config = copy.deepcopy(snap["target_config"])
        self.preprocess_config = copy.deepcopy(snap["preprocess_config"])
        self.artifact_config = copy.deepcopy(snap["artifact_config"])
        self.epoch_len = float(snap["epoch_len"])
        self.spectral_config = copy.deepcopy(snap["spectral_config"])
        self.aperiodic_config = copy.deepcopy(snap["aperiodic_config"])
        self.trajectory_config = copy.deepcopy(snap["trajectory_config"])
        self.micro_config = copy.deepcopy(snap["micro_config"])
        if "rem_config" in snap:
            self.rem_config = copy.deepcopy(snap["rem_config"])
        if "complexity_config" in snap:
            self.complexity_config = copy.deepcopy(snap["complexity_config"])
        if "physiology_config" in snap:
            self.physiology_config = copy.deepcopy(snap["physiology_config"])
        self.fs = float(snap["fs"])

    @staticmethod
    def _build_override_audit_str(global_cfg: dict[str, Any], rec_ov: dict[str, Any] | None) -> str:
        if not rec_ov:
            return ""
        parts: list[str] = []
        g_prep = global_cfg.get("preprocess_config", {})
        g_art = global_cfg.get("artifact_config", {})
        g_tgt = global_cfg.get("target_config", {})
        g_ep = float(global_cfg.get("epoch_len", 4.0))

        if "bad_channels" in rec_ov and list(rec_ov["bad_channels"]) != list(g_prep.get("bad_channels", [])):
            b = rec_ov["bad_channels"]
            parts.append(f"Excluded: {', '.join(b) if b else 'None'}")
        if "interp_channels" in rec_ov and list(rec_ov["interp_channels"]) != list(g_prep.get("interp_channels", [])):
            ic = rec_ov["interp_channels"]
            parts.append(f"Interpolated: {', '.join(ic) if ic else 'None'}")
        if "ref_channels" in rec_ov and list(rec_ov["ref_channels"]) != list(g_prep.get("ref_channels", [])):
            rc = rec_ov["ref_channels"]
            parts.append(f"Ref: {', '.join(rc) if rc else 'Native'}")
        if (
            ("l_freq" in rec_ov and abs(float(rec_ov["l_freq"]) - float(g_prep.get("l_freq", 0.3))) > 1e-6)
            or ("h_freq" in rec_ov and abs(float(rec_ov["h_freq"]) - float(g_prep.get("h_freq", 45.0))) > 1e-6)
        ):
            lf = rec_ov.get("l_freq", g_prep.get("l_freq", 0.3))
            hf = rec_ov.get("h_freq", g_prep.get("h_freq", 45.0))
            parts.append(f"Filters: {lf:g}–{hf:g} Hz")
        if "notch_freq" in rec_ov and abs(float(rec_ov["notch_freq"]) - float(g_prep.get("notch_freq", 50.0))) > 1e-6:
            nf = float(rec_ov["notch_freq"])
            parts.append(f"Notch: {nf:g} Hz" if nf > 0 else "Notch: Off")

        if "snap_to_wake" in rec_ov and bool(rec_ov["snap_to_wake"]) != bool(g_tgt.get("snap_to_wake", False)):
            if rec_ov["snap_to_wake"]:
                tol = rec_ov.get("snap_wake_tol_sec", g_tgt.get("snap_wake_tol_sec", 60.0))
                parts.append(f"Wake-aligned (±{tol:g}s)")
            else:
                parts.append("Wake-align: Off")
        if "window_min" in rec_ov and abs(float(rec_ov["window_min"]) - float(g_tgt.get("window_min", 10.0))) > 1e-6:
            parts.append(f"Window: {float(rec_ov['window_min']):g}m")
        if "awake_marker" in rec_ov and rec_ov["awake_marker"] != g_tgt.get("awake_marker"):
            parts.append(f"Marker: {rec_ov['awake_marker']}")

        if "epoch_len" in rec_ov and abs(float(rec_ov["epoch_len"]) - g_ep) > 1e-6:
            parts.append(f"Epoch: {float(rec_ov['epoch_len']):g}s")
        if "emg_uv" in rec_ov and abs(float(rec_ov["emg_uv"]) - float(g_art.get("emg_uv", 100.0))) > 1e-6:
            parts.append(f"EMG PTP: {float(rec_ov['emg_uv']):g} µV")
        if "ptp_uv" in rec_ov and abs(float(rec_ov["ptp_uv"]) - float(g_art.get("ptp_uv", 400.0))) > 1e-6:
            parts.append(f"Max PTP: {float(rec_ov['ptp_uv']):g} µV")
        if "step_uv_ms" in rec_ov and abs(float(rec_ov["step_uv_ms"]) - float(g_art.get("step_uv_ms", 50.0))) > 1e-6:
            parts.append(f"Max Step: {float(rec_ov['step_uv_ms']):g} µV/ms")
        if "flat_uv" in rec_ov and abs(float(rec_ov["flat_uv"]) - float(g_art.get("flat_uv", 0.5))) > 1e-6:
            parts.append(f"Flatline: {float(rec_ov['flat_uv']):g} µV")

        ep_ov = rec_ov.get("epoch_overrides") or {}
        if ep_ov:
            n_k = sum(1 for aw_map in ep_ov.values() for act in aw_map.values() if act == "keep")
            n_r = sum(1 for aw_map in ep_ov.values() for act in aw_map.values() if act == "reject")
            if n_k or n_r:
                parts.append(f"Manual epochs: +{n_k}/-{n_r}")

        g_rem = global_cfg.get("rem_config", {})
        if "rem_eog_ch1" in rec_ov or "rem_eog_ch2" in rec_ov:
            c1 = rec_ov.get("rem_eog_ch1", g_rem.get("eog_ch1", "AUTO"))
            c2 = rec_ov.get("rem_eog_ch2", g_rem.get("eog_ch2", "AUTO"))
            parts.append(f"EOG: {c1}" + (f"/{c2}" if c2 and c2 != "AUTO" else ""))
        if "rem_min_amp_uv" in rec_ov:
            parts.append(f"REM Amp: {float(rec_ov['rem_min_amp_uv']):g} µV")
        if "rem_only" in rec_ov:
            parts.append("REM Scope: " + ("REM Only" if rec_ov["rem_only"] else "Full Window"))

        if any(k in rec_ov for k in ("phys_ecg_ch", "phys_emg_ch", "phys_resp_ch")):
            p_tags = []
            if "phys_ecg_ch" in rec_ov:
                p_tags.append(f"ECG={rec_ov['phys_ecg_ch'] or 'Off'}")
            if "phys_emg_ch" in rec_ov:
                p_tags.append(f"EMG={rec_ov['phys_emg_ch'] or 'Off'}")
            if "phys_resp_ch" in rec_ov:
                p_tags.append(f"Resp={rec_ov['phys_resp_ch'] or 'Off'}")
            parts.append("Phys: " + ", ".join(p_tags))

        return "; ".join(parts)

    def get_study_catalog(self) -> dict[str, Any]:
        with self._lock:
            snap = (
                self.study_global_snapshot
                if (self.drilldown_recording_key is not None and self.study_global_snapshot is not None)
                else self._snapshot_current_global_locked()
            )
            awake_marker = str(snap["target_config"].get("awake_marker") or "Start_DreamReport")
            catalog_items = list(self.recording_catalog.items())
            overrides_copy = copy.deepcopy(self.study_overrides)
            selected_set = set(self.study_selected_keys) if self.study_selected_keys else None
            scanned = self.scanned
            data_dir = self.data_dir
            markers_dir = self.markers_dir
            qc_cfg = dict(self.study_qc_config)
            has_results = bool(self.study_results)

        rows: list[dict[str, Any]] = []
        for rec_key, sess in catalog_items:
            label = str(sess.get("label") or rec_key)
            participant, night = parse_participant_and_night(rec_key, label)
            raw_path = sess.get("raw_path") or sess.get("vhdr_path")
            has_raw = bool(raw_path is not None and Path(raw_path).is_file())
            raw_name = Path(raw_path).name if raw_path is not None else None
            ov = overrides_copy.get(rec_key) or {}
            eff_marker = str(ov.get("awake_marker") or awake_marker)
            n_aw = 0
            try:
                mp = sess.get("marker_path")
                det_fs = detect_marker_fs(mp) or detect_raw_fs(raw_path) or float(snap.get("fs", 500.0))
                df_m = read_session_markers(
                    Path(mp) if mp is not None else None,
                    raw_path=Path(raw_path) if raw_path is not None else None,
                    fs=float(det_fs),
                )
                if not df_m.empty and "Description" in df_m.columns:
                    n_aw = int((df_m["Description"] == eff_marker).sum())
            except Exception:
                n_aw = 0

            audit = self._build_override_audit_str(snap, ov)
            rows.append({
                "recording_key": rec_key,
                "label": label,
                "participant": participant,
                "night": night,
                "has_raw": has_raw,
                "raw_name": raw_name,
                "n_awakenings": n_aw,
                "checked": True if selected_set is None else (rec_key in selected_set),
                "has_overrides": bool(audit),
                "overrides_applied": audit,
            })

        t_cfg = snap["target_config"]
        p_cfg = snap["preprocess_config"]
        a_cfg = snap["artifact_config"]
        global_summary = {
            "awake_marker": t_cfg.get("awake_marker", "Start_DreamReport"),
            "window_min": t_cfg.get("window_min", 10.0),
            "snap_to_wake": bool(t_cfg.get("snap_to_wake", False)),
            "ref_channels": list(p_cfg.get("ref_channels", [])),
            "bad_channels": list(p_cfg.get("bad_channels", [])),
            "interp_channels": list(p_cfg.get("interp_channels", [])),
            "l_freq": p_cfg.get("l_freq", 0.3),
            "h_freq": p_cfg.get("h_freq", 45.0),
            "notch_freq": p_cfg.get("notch_freq", 50.0),
            "epoch_len": snap.get("epoch_len", 4.0),
            "artifact_config": dict(a_cfg),
            "band_preset": snap["spectral_config"].get("band_preset"),
            "power_norm": snap["spectral_config"].get("power_norm"),
            "psd_agg": snap["spectral_config"].get("psd_agg"),
        }

        return sanitize_json_value({
            "scanned": scanned,
            "data_dir": data_dir,
            "markers_dir": markers_dir,
            "n_recordings": len(rows),
            "recordings": rows,
            "global_summary": global_summary,
            "qc_config": qc_cfg,
            "has_results": has_results,
        })

    def _process_single_study_recording(
        self,
        rec_key: str,
        sess: dict[str, Any],
        global_cfg: dict[str, Any],
        rec_override: dict[str, Any] | None,
        qc_cfg: dict[str, Any],
        preloaded_segments: list[mne.io.BaseRaw] | None = None,
    ) -> dict[str, Any]:
        """Run full pipeline + all 8 sheet tables for one recording with explicit error & QC handling."""
        label = str(sess.get("label") or rec_key)
        participant, night = parse_participant_and_night(rec_key, label)
        ov = rec_override or {}
        audit_str = self._build_override_audit_str(global_cfg, ov)
        min_clean_pct = float(qc_cfg.get("min_clean_pct", 20.0))
        min_clean_epochs = int(qc_cfg.get("min_clean_epochs", 3))

        def _error_result(err_msg: str) -> dict[str, Any]:
            qc_df = pd.DataFrame([{
                "Participant": participant,
                "Night_Condition": night,
                "Recording": label,
                "Awakening": 0,
                "Last_Stage": "—",
                "Clean_Epochs": 0,
                "Total_Epochs": 0,
                "Clean_Pct": 0.0,
                "QC_Flag": "Error",
                "Reason": err_msg,
                "Overrides_Applied": audit_str or "None",
            }])
            return {
                "recording_key": rec_key,
                "label": label,
                "participant": participant,
                "night": night,
                "status": "error",
                "error_msg": err_msg,
                "tst_min": None,
                "se_pct": None,
                "overall_clean_pct": 0.0,
                "n_awakenings": 0,
                "n_flagged": 1,
                "awakenings_qc": [],
                "has_overrides": bool(audit_str),
                "overrides_applied": audit_str,
                "dfs": {"qc": qc_df},
            }

        try:
            raw_path = sess.get("raw_path") or sess.get("vhdr_path")
            if raw_path is None or not Path(raw_path).is_file():
                return _error_result("Missing paired raw EEG file.")

            marker_path = sess.get("marker_path")
            raw_hdr = read_raw_eeg(raw_path, preload=False)
            raw_sfreq = float(raw_hdr.info["sfreq"])
            raw_max_time = float(raw_hdr.times[-1])
            det_fs = detect_marker_fs(marker_path) or detect_raw_fs(raw_path, raw_hdr=raw_hdr)
            eff_fs = float(ov.get("fs") or det_fs or global_cfg.get("fs", 500.0))

            g_tgt = global_cfg["target_config"]
            awake_marker = str(ov.get("awake_marker", g_tgt["awake_marker"]))
            window_min = float(ov.get("window_min", g_tgt["window_min"]))
            event_markers = list(ov.get("event_markers", g_tgt.get("event_markers", [])))
            snap_to_wake = bool(ov.get("snap_to_wake", g_tgt.get("snap_to_wake", False)))
            snap_tol = float(ov.get("snap_wake_tol_sec", g_tgt.get("snap_wake_tol_sec", 60.0)))

            df_markers, df_stages, awakenings, summary_df = analyze_sleep_stages(
                marker_path=marker_path,
                rec_label=label,
                fs=eff_fs,
                awake_marker=awake_marker,
                window_min=window_min,
                event_markers=event_markers,
                snap_to_wake=snap_to_wake,
                snap_wake_tol_sec=snap_tol,
                raw_path=raw_path,
                raw_hdr=raw_hdr,
            )

            m_dt = raw_hdr.info.get("meas_date")
            meas_dt = m_dt if isinstance(m_dt, datetime.datetime) else None
            _, stats_df = compute_whole_night_hypnogram_payload(
                df_markers=df_markers,
                df_stages=df_stages,
                current_recording_label=label,
                fs=eff_fs,
                window_min=window_min,
                awake_marker=awake_marker,
                selected_hypno_markers=[],
                raw_vmrk_path=sess.get("vmrk_path"),
                marker_path=marker_path,
                awakenings=awakenings,
                snap_to_wake=snap_to_wake,
                meas_date=meas_dt,
            )

            tst_min = None
            se_pct = None
            if not stats_df.empty:
                if "TST" in stats_df.columns and pd.notna(stats_df.iloc[0]["TST"]):
                    tst_min = round(float(stats_df.iloc[0]["TST"]), 1)
                if "SE" in stats_df.columns and pd.notna(stats_df.iloc[0]["SE"]):
                    se_pct = round(float(stats_df.iloc[0]["SE"]), 1)

            if awakenings.empty:
                return _error_result(f"No '{awake_marker}' awakenings found.")

            g_prep = global_cfg["preprocess_config"]
            l_freq = float(ov.get("l_freq", g_prep.get("l_freq", 0.3)))
            h_freq = float(ov.get("h_freq", g_prep.get("h_freq", 45.0)))
            notch_freq = float(ov.get("notch_freq", g_prep.get("notch_freq", 50.0)))

            if preloaded_segments is not None and len(preloaded_segments) == len(awakenings):
                segments = list(preloaded_segments)
            else:
                bad_chs = set(ov.get("bad_channels", g_prep.get("bad_channels", [])))
                keep_idx = [i for i, ch in enumerate(raw_hdr.ch_names) if ch not in bad_chs]
                keep_names = [raw_hdr.ch_names[i] for i in keep_idx]
                if not keep_names:
                    return _error_result("All channels were excluded.")

                interp_req = [
                    ch for ch in ov.get("interp_channels", g_prep.get("interp_channels", []))
                    if ch in keep_names
                ]
                interp_set = set(interp_req)
                raw_refs = list(ov.get("ref_channels", g_prep.get("ref_channels", [])))
                ref_channels = [ch for ch in raw_refs if ch in keep_names and ch not in interp_set]
                if raw_refs and not ref_channels:
                    ref_channels = [
                        ch for ch in DEFAULT_REF_CANDIDATES
                        if ch in keep_names and ch not in interp_set
                    ][:2]
                final_types = classify_sleep_channels(keep_names, ref_chs=ref_channels)
                info_clean = mne.create_info(
                    keep_names,
                    raw_sfreq,
                    ch_types=[final_types[c] for c in keep_names],
                )
                info_clean.set_montage("standard_1020", match_case=False, on_missing="ignore", verbose="ERROR")

                valid_interp: list[str] = []
                if interp_req:
                    good_pos_cnt = 0
                    ch_pos_ok: dict[str, bool] = {}
                    for ci_idx, ch_nm in enumerate(keep_names):
                        loc = info_clean["chs"][ci_idx]["loc"]
                        ok = loc is not None and np.all(np.isfinite(loc[:3])) and bool(np.any(loc[:3] != 0))
                        ch_pos_ok[ch_nm] = ok
                        if final_types[ch_nm] == "eeg" and ok and ch_nm not in interp_set:
                            good_pos_cnt += 1
                    for ch_nm in interp_req:
                        if final_types.get(ch_nm) == "eeg" and ch_pos_ok.get(ch_nm, False) and good_pos_cnt >= 3:
                            valid_interp.append(ch_nm)

                ref_set = set(ref_channels)
                ref_pos = [j for j, c in enumerate(keep_names) if c in ref_set]
                eeg_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "eeg"]
                eog_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "eog"]
                emg_pos = [j for j, c in enumerate(keep_names) if final_types[c] == "emg"]
                eeg_eog_pos = eeg_pos + eog_pos
                if not eeg_pos:
                    return _error_result("No EEG channels remaining after channel selection.")

                notch_val = notch_freq if notch_freq > 0 else 0.0
                l_val = l_freq if l_freq > 0 else None
                h_val = h_freq if h_freq > 0 else None
                h_eeg = design_composite_fir_kernel(raw_sfreq, l_val, h_val, notch_val) if eeg_eog_pos else None
                emg_hf = min(90.0, (raw_sfreq / 2.0) - 1.0)
                emg_lo = 10.0 if emg_hf > 15.0 else None
                emg_hi = emg_hf if emg_hf > 15.0 else None
                h_emg = (
                    design_composite_fir_kernel(raw_sfreq, emg_lo, emg_hi, notch_val)
                    if (emg_pos and (emg_hi is not None or notch_val > 0))
                    else None
                )

                raw_offset_sec = get_raw_marker_offset_sec(
                    df_markers, sess.get("vmrk_path"), eff_fs, raw_fs=raw_sfreq, marker_path=marker_path
                )
                last_aw_sec = ((float(awakenings["Position"].max()) - 1.0) / eff_fs) + raw_offset_sec
                if last_aw_sec > raw_max_time + 1.0:
                    raw_offset_sec = 0.0

                pad_sec = 20.0
                analysis_win_sec = window_min * 60.0
                segments = []
                for _, row in awakenings.iterrows():
                    t_end = max(0.0, min(((float(row["Position"]) - 1.0) / eff_fs) + raw_offset_sec, raw_max_time))
                    t_start = max(0.0, t_end - analysis_win_sec)
                    t_s_pad = max(0.0, t_start - pad_sec)
                    t_e_pad = min(t_end + pad_sec, raw_max_time)
                    idx_t = raw_hdr.time_as_index([t_s_pad, t_e_pad, t_start, t_end])
                    s0_pad = max(0, int(idx_t[0]))
                    s1_pad = min(int(idx_t[1]) + 1, int(raw_hdr.n_times))
                    if s1_pad <= s0_pad:
                        s1_pad = min(s0_pad + 1, int(raw_hdr.n_times))
                    rel_s0 = max(0, min(int(idx_t[2]) - s0_pad, s1_pad - s0_pad - 1))
                    rel_s1 = min(max(rel_s0 + 1, int(idx_t[3]) + 1 - s0_pad), s1_pad - s0_pad)
                    seg_all = raw_hdr.get_data(picks=keep_idx, start=s0_pad, stop=s1_pad).astype(np.float64, copy=True)
                    if ref_pos:
                        ref_mean = np.mean(seg_all[ref_pos], axis=0, keepdims=True)
                        if eeg_pos:
                            seg_all[eeg_pos] -= ref_mean
                        seg_all[ref_pos] -= ref_mean
                    if eeg_eog_pos and (h_eeg is not None or l_val is not None or h_val is not None or notch_val > 0):
                        seg_all[eeg_eog_pos] = apply_fir_oaconvolve_mt(
                            seg_all[eeg_eog_pos], h_eeg, raw_sfreq, l_freq=l_val, h_freq=h_val, notch_freq=notch_val
                        )
                    if emg_pos and (h_emg is not None or emg_hi is not None or notch_val > 0):
                        seg_all[emg_pos] = apply_fir_oaconvolve_mt(
                            seg_all[emg_pos], h_emg, raw_sfreq, l_freq=emg_lo, h_freq=emg_hi, notch_freq=notch_val
                        )
                    cropped = np.ascontiguousarray(seg_all[:, rel_s0:rel_s1])
                    seg_raw = mne.io.RawArray(cropped, info_clean.copy(), verbose="ERROR")
                    if valid_interp:
                        try:
                            seg_raw.info["bads"] = list(valid_interp)
                            seg_raw.interpolate_bads(reset_bads=True, mode="accurate", verbose="ERROR")
                        except Exception:
                            seg_raw.info["bads"] = []
                    segments.append(seg_raw)

            g_art = global_cfg["artifact_config"]
            ep_dur = float(ov.get("epoch_len", global_cfg.get("epoch_len", 4.0)))
            flat_uv = float(ov.get("flat_uv", g_art.get("flat_uv", 0.5)))
            ptp_uv = float(ov.get("ptp_uv", g_art.get("ptp_uv", 400.0)))
            step_uv_ms = float(ov.get("step_uv_ms", g_art.get("step_uv_ms", 50.0)))
            emg_uv = float(ov.get("emg_uv", g_art.get("emg_uv", 100.0)))
            ep_ov_map = ov.get("epoch_overrides") or {}

            sp_cfg = global_cfg["spectral_config"]
            sel_bands = resolve_selected_bands(sp_cfg["band_preset"], h_freq if h_freq > 0 else 45.0)
            power_norm = sp_cfg["power_norm"]
            is_rel = "Relative" in power_norm
            use_med = "Median" in sp_cfg["psd_agg"]
            ap_cfg = global_cfg["aperiodic_config"]
            traj_cfg = global_cfg["trajectory_config"]
            micro_cfg = global_cfg["micro_config"]
            rem_cfg = dict(global_cfg.get("rem_config") or {})
            rem_ch1 = str(ov.get("rem_eog_ch1", rem_cfg.get("eog_ch1", "AUTO")))
            rem_ch2 = str(ov.get("rem_eog_ch2", rem_cfg.get("eog_ch2", "AUTO")))
            rem_amp = float(ov.get("rem_min_amp_uv", rem_cfg.get("min_amp_uv", 50.0)))
            rem_dmin = float(ov.get("rem_dur_min", rem_cfg.get("dur_min", 0.3)))
            rem_dmax = float(ov.get("rem_dur_max", rem_cfg.get("dur_max", 1.2)))
            rem_only = bool(ov.get("rem_only", rem_cfg.get("rem_only", True)))
            comp_cfg = dict(global_cfg.get("complexity_config") or {})
            phys_cfg = dict(global_cfg.get("physiology_config") or {})
            phys_ecg = str(ov.get("phys_ecg_ch", phys_cfg.get("ecg_ch", "AUTO")))
            phys_emg = str(ov.get("phys_emg_ch", phys_cfg.get("emg_ch", "AUTO")))
            phys_resp = str(ov.get("phys_resp_ch", phys_cfg.get("resp_ch", "AUTO")))

            wn_rem_density = None
            if segments:
                try:
                    auto_eog_b = auto_detect_eog_channels(list(segments[0].ch_names))
                    eff_c1 = auto_eog_b["eog_ch1"] if rem_ch1 == "AUTO" else rem_ch1
                    if rem_ch2 == "AUTO":
                        eff_c2 = auto_eog_b["eog_ch2"] if rem_ch1 == "AUTO" else ""
                    else:
                        eff_c2 = rem_ch2
                    wn_rem_density = compute_whole_night_rem_density(
                        raw_path=Path(raw_path) if raw_path else None,
                        df_stages=df_stages,
                        df_markers=df_markers,
                        raw_vmrk_path=Path(sess.get("vmrk_path")) if sess.get("vmrk_path") else None,
                        marker_path=Path(marker_path) if marker_path else None,
                        marker_fs=eff_fs,
                        eog_ch1=eff_c1,
                        eog_ch2=eff_c2,
                        min_amp_uv=rem_amp,
                        dur_min=rem_dmin,
                        dur_max=rem_dmax,
                    )
                except Exception:
                    wn_rem_density = None

            event_set = set(event_markers)
            qc_rows: list[dict[str, Any]] = []
            awakenings_qc: list[dict[str, Any]] = []
            bp_rows: list[pd.DataFrame] = []
            ap_rows: list[pd.DataFrame] = []
            traj_rows: list[pd.DataFrame] = []
            micro_rows: list[pd.DataFrame] = []
            coupling_rows: list[pd.DataFrame] = []
            rem_rows: list[pd.DataFrame] = []
            comp_rows: list[pd.DataFrame] = []
            asym_rows: list[pd.DataFrame] = []
            conn_rows: list[pd.DataFrame] = []
            phys_rows: list[pd.DataFrame] = []
            group_cache: list[dict[str, Any]] = []
            tfr_cfg = dict(global_cfg.get("tfr_config") or {})
            tfr_fmax = float(tfr_cfg.get("fmax", 25.0))
            tfr_win_sec = float(tfr_cfg.get("win_sec", 4.0))
            tot_clean_all = 0
            tot_ep_all = 0
            n_flagged = 0

            for aw_i, seg in enumerate(segments):
                eeg_ep_b, eeg_ptp_b, eeg_step_b, emg_ptp_b, eeg_p, emg_p, ep_samps = extract_epoch_metrics(seg, ep_dur)
                sf = float(seg.info["sfreq"])
                n_total = int(eeg_ptp_b.shape[0])
                eeg_names_b = [seg.ch_names[p] for p in eeg_p]
                emg_names_b = [seg.ch_names[p] for p in emg_p]
                total_dur_min_b = float(seg.times[-1]) / 60.0 if len(seg.times) > 0 else 0.0

                aw_ep_ov = ep_ov_map.get(aw_i) or ep_ov_map.get(str(aw_i)) or {}
                aw_ep_ov_int = {int(k): str(v) for k, v in aw_ep_ov.items()}

                ep_res_b = compute_epoch_details(
                    eeg_ptp=eeg_ptp_b,
                    eeg_step=eeg_step_b,
                    emg_ptp=emg_ptp_b,
                    eeg_names=eeg_names_b,
                    emg_names=emg_names_b,
                    sfreq=sf,
                    flat_uv=flat_uv,
                    ptp_uv=ptp_uv,
                    step_uv_ms=step_uv_ms,
                    emg_uv=emg_uv,
                    ep_dur=ep_dur,
                    total_dur_min=total_dur_min_b,
                    overrides=aw_ep_ov_int,
                )
                valid_b = ep_res_b["valid_idx"]
                rej_mask_b = ep_res_b["rej_mask"]
                n_clean = int(len(valid_b))
                clean_pct = round(100.0 * n_clean / max(1, n_total), 1) if n_total > 0 else 0.0
                tot_clean_all += n_clean
                tot_ep_all += n_total

                last_stage = "—"
                if not summary_df.empty and aw_i < len(summary_df):
                    last_stage = str(summary_df.iloc[aw_i].get("Last Stage at Awakening", "—"))

                reasons: list[str] = []
                if n_total == 0:
                    reasons.append("0 epochs extracted")
                elif n_clean == 0:
                    reasons.append("0 clean epochs retained")
                else:
                    if clean_pct < min_clean_pct:
                        reasons.append(f"Clean {clean_pct}% < {min_clean_pct:g}%")
                    if n_clean < min_clean_epochs:
                        reasons.append(f"Clean {n_clean} < {min_clean_epochs} epochs")

                is_flagged = len(reasons) > 0
                if is_flagged:
                    n_flagged += 1
                qc_flag_str = f"Flagged: {'; '.join(reasons)}" if is_flagged else "Pass"

                awakenings_qc.append({
                    "index": aw_i,
                    "awakening_num": aw_i + 1,
                    "n_clean": n_clean,
                    "n_total": n_total,
                    "clean_pct": clean_pct,
                    "flagged": is_flagged,
                    "flag_reason": "; ".join(reasons) if reasons else "Pass",
                    "last_stage": last_stage,
                })
                qc_rows.append({
                    "Participant": participant,
                    "Night_Condition": night,
                    "Recording": label,
                    "Awakening": aw_i + 1,
                    "Last_Stage": last_stage,
                    "Clean_Epochs": n_clean,
                    "Total_Epochs": n_total,
                    "Clean_Pct": clean_pct,
                    "QC_Flag": qc_flag_str,
                    "Reason": "; ".join(reasons) if reasons else "OK",
                    "Overrides_Applied": audit_str or "None",
                })

                # Build window stage & marker context (also used by REM Density & Physiology even if n_clean == 0)
                total_dur_sec_b = float(seg.times[-1]) if len(seg.times) > 0 else 0.0
                awake_pos = float(awakenings.iloc[aw_i]["Position"])
                prev_awake_pos = float(awakenings.iloc[aw_i - 1]["Position"]) if aw_i > 0 else 0.0
                win_st_b: list[dict[str, Any]] = []
                if not df_stages.empty:
                    min_st_pos = awake_pos - ((total_dur_min_b + 0.5) * 60.0 * eff_fs)
                    sub_st = df_stages[(df_stages["Position"] > min_st_pos) & (df_stages["Position"] < awake_pos)]
                    for _, st_row in sub_st.iterrows():
                        st_t0 = (float(st_row["Position"]) - awake_pos) / eff_fs / 60.0
                        st_t1 = st_t0 + 0.5
                        if st_t1 > -total_dur_min_b and st_t0 < 0.0:
                            win_st_b.append({
                                "c_t0": round(max(-total_dur_min_b, st_t0), 5),
                                "c_t1": round(min(0.0, st_t1), 5),
                                "st_t0": round(st_t0, 5),
                                "st_t1": round(st_t1, 5),
                                "stage": str(st_row["Stage_YASA"]),
                                "has_ma": bool("+ma" in str(st_row.get("Description", "")).lower()),
                            })
                win_mk_b: list[dict[str, Any]] = []
                if not df_markers.empty:
                    min_m_pos = max(prev_awake_pos, awake_pos - (total_dur_min_b * 60.0 * eff_fs) - 1.0)
                    win_m = df_markers[
                        (~df_markers["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)) &
                        (df_markers["Position"] > min_m_pos) &
                        (df_markers["Position"] < awake_pos)
                    ]
                    for _, mr in win_m.iterrows():
                        m_desc = str(mr["Description"]).strip()
                        if awake_marker and m_desc == awake_marker and m_desc not in event_set:
                            continue
                        m_min = (float(mr["Position"]) - awake_pos) / eff_fs / 60.0
                        if -total_dur_min_b <= m_min <= 0.0 and m_desc:
                            win_mk_b.append({"time_min": round(m_min, 5), "desc": m_desc, "is_exp": m_desc in event_set})

                rej_iv_b = [
                    (((int(ri) * ep_dur) / 60.0) - total_dur_min_b, (((int(ri) + 1) * ep_dur) / 60.0) - total_dur_min_b)
                    for ri in np.flatnonzero(rej_mask_b)
                ]

                dom_stage = "—"
                sum_ev_type = ""
                if not summary_df.empty and aw_i < len(summary_df):
                    dom_stage = str(summary_df.iloc[aw_i].get("Dominant Stage", last_stage))
                    sum_ev_type = str(summary_df.iloc[aw_i].get("Event Type", ""))
                prim_ev = extract_primary_event(win_mk_b, event_markers, summary_event_type=sum_ev_type)

                rem_pl_b: dict[str, Any] | None = None
                try:
                    aw_start_s = max(0.0, ((awake_pos - 1.0) / eff_fs) - total_dur_sec_b)
                    rem_pl_b, _, rem_sum_b = compute_rem_density(
                        selected_segment=seg,
                        clean_ep_mask=~rej_mask_b if len(rej_mask_b) else None,
                        ep_dur=ep_dur,
                        win_stages=win_st_b,
                        win_markers=win_mk_b,
                        rejected_intervals=rej_iv_b,
                        eog_ch1=rem_ch1,
                        eog_ch2=rem_ch2,
                        min_amp_uv=rem_amp,
                        dur_min=rem_dmin,
                        dur_max=rem_dmax,
                        rem_only=rem_only,
                        whole_night_density=wn_rem_density,
                        awake_start_sec=aw_start_s,
                        rec_label=label,
                        segment_idx=aw_i,
                    )
                    if not rem_sum_b.empty:
                        rem_sum_b["QC_Flag"] = qc_flag_str
                        rem_sum_b["Overrides_Applied"] = audit_str or "None"
                        rem_rows.append(rem_sum_b)
                except Exception:
                    pass

                phys_pl_b: dict[str, Any] | None = None
                try:
                    phys_pl_b, phys_df_b = compute_physiology_analysis(
                        selected_segment=seg,
                        win_stages=win_st_b,
                        win_markers=win_mk_b,
                        rejected_intervals=rej_iv_b,
                        ecg_ch=phys_ecg,
                        emg_ch=phys_emg,
                        resp_ch=phys_resp,
                        notch_freq=notch_freq,
                        rec_label=label,
                        segment_idx=aw_i,
                    )
                    if not phys_df_b.empty:
                        phys_df_b["QC_Flag"] = qc_flag_str
                        phys_df_b["Overrides_Applied"] = audit_str or "None"
                        phys_rows.append(phys_df_b)
                except Exception:
                    pass

                stft_compact_b = None
                try:
                    stft_compact_b = compute_compact_stft_linear(
                        seg, fmax=tfr_fmax, win_sec=tfr_win_sec
                    )
                except Exception:
                    stft_compact_b = None

                if n_clean == 0 or len(eeg_names_b) == 0:
                    group_cache.append(build_awakening_group_entry(
                        participant=participant,
                        night=night,
                        recording_key=rec_key,
                        label=label,
                        awakening_idx=aw_i,
                        n_clean=0,
                        flagged=is_flagged,
                        dominant_stage=dom_stage,
                        last_stage=last_stage,
                        primary_event=prim_ev,
                        total_dur_min=total_dur_min_b,
                        selected_bands=sel_bands,
                        power_norm=power_norm,
                        is_relative=is_rel,
                        rem_payload=rem_pl_b,
                        phys_payload=phys_pl_b,
                        stft_compact=stft_compact_b,
                    ))
                    continue

                w_samps = min(int(round(4.0 * sf)), ep_samps)
                ov_samps = int(w_samps * 0.50) if w_samps < ep_samps else 0
                freqs_b, psd_v2_b = compute_welch_psd_mt(
                    eeg_ep_b[valid_b],
                    sf,
                    nperseg=w_samps,
                    noverlap=ov_samps,
                    fmin=0.5,
                    fmax=min(45.0, h_freq if h_freq > 0 else 45.0),
                )
                psd_uv_b = psd_v2_b * 1e12
                psd_bundle_b = {
                    "psd_uv": psd_uv_b,
                    "freqs": freqs_b,
                    "ch_names": eeg_names_b,
                    "ep_start_sec": valid_b.astype(np.float64) * ep_dur,
                    "ep_dur": ep_dur,
                    "n_clean": n_clean,
                }

                # Bandpower
                psd_agg_b = np.median(psd_uv_b, axis=0) if use_med else psd_uv_b.mean(axis=0)
                bp_b = yasa.bandpower_from_psd(
                    psd_agg_b, freqs_b, ch_names=eeg_names_b, bands=sel_bands, relative=is_rel
                )
                if is_rel:
                    b_cols = [b[2] for b in sel_bands]
                    bp_b[b_cols] = bp_b[b_cols] * 100.0
                if "Chan" in bp_b.columns:
                    df_aw = bp_b.rename(columns={"Chan": "Channel"}).round(4)
                else:
                    bp_b.index.name = "Channel"
                    df_aw = bp_b.reset_index().round(4)

                ch_regions = [classify_eeg_region(c) for c in df_aw["Channel"]]
                df_aw.insert(0, "Row_Type", "Channel")
                df_aw.insert(1, "Region", ch_regions)

                avg_cols = [b[2] for b in sel_bands if b[2] in df_aw.columns]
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

                df_aw.insert(0, "Overrides_Applied", audit_str or "None")
                df_aw.insert(0, "QC_Flag", qc_flag_str)
                df_aw.insert(0, "Aggregation", "Median" if use_med else "Mean")
                df_aw.insert(0, "Metric", power_norm)
                df_aw.insert(0, "Retention_Pct", clean_pct)
                df_aw.insert(0, "Total_Epochs", n_total)
                df_aw.insert(0, "Clean_Epochs", n_clean)
                df_aw.insert(0, "Epoch_Length_s", ep_dur)
                df_aw.insert(0, "Awakening", aw_i + 1)
                bp_rows.append(df_aw)

                ap_pl_b, ap_df_b = compute_aperiodic_decomposition(
                    clean_psd_bundle=psd_bundle_b,
                    use_median=use_med,
                    fmin=float(ap_cfg.get("fmin", 1.0)),
                    fmax=float(ap_cfg.get("fmax", 40.0)),
                    rec_label=label,
                    segment_idx=aw_i,
                )
                if not ap_df_b.empty:
                    ap_rows.append(ap_df_b)

                traj_pl_b, traj_df_b = compute_trajectory_data(
                    clean_psd_bundle=psd_bundle_b,
                    selected_bands=sel_bands,
                    is_relative=is_rel,
                    use_median=use_med,
                    bin_sec=float(traj_cfg.get("bin_sec", 60.0)),
                    total_dur_min=total_dur_min_b,
                    win_stages=win_st_b,
                    win_markers=win_mk_b,
                    channels=None,
                    rec_label=label,
                    segment_idx=aw_i,
                )
                if not traj_df_b.empty:
                    traj_rows.append(traj_df_b)

                asym_pl_b, asym_df_b = compute_asymmetry_gradients(
                    clean_psd_bundle=psd_bundle_b,
                    use_median=use_med,
                    rec_label=label,
                    segment_idx=aw_i,
                )
                if not asym_df_b.empty:
                    asym_rows.append(asym_df_b)

                comp_pl_b: dict[str, Any] | None = None
                try:
                    comp_pl_b, comp_df_b = compute_complexity_analysis(
                        selected_segment=seg,
                        clean_psd_bundle=psd_bundle_b,
                        clean_ep_mask=~rej_mask_b,
                        ep_dur=ep_dur,
                        bin_sec=float(comp_cfg.get("bin_sec", 60.0)),
                        win_stages=win_st_b,
                        win_markers=win_mk_b,
                        h_freq=h_freq if h_freq > 0 else 45.0,
                        rec_label=label,
                        segment_idx=aw_i,
                    )
                    if not comp_df_b.empty:
                        comp_df_b["QC_Flag"] = qc_flag_str
                        comp_df_b["Overrides_Applied"] = audit_str or "None"
                        comp_rows.append(comp_df_b)
                except Exception:
                    pass

                hz_b: dict[str, Any] | None = None
                conn_pl_b: dict[str, Any] | None = None
                try:
                    hz_b = compute_posterior_hot_zone(psd_bundle_b, use_median=use_med)
                    conn_pl_b, _, conn_sum_b = compute_wpli_connectivity(
                        selected_segment=seg,
                        clean_ep_mask=~rej_mask_b,
                        ep_dur=ep_dur,
                        h_freq=h_freq if h_freq > 0 else 45.0,
                        hot_zone=hz_b,
                        rec_label=label,
                        segment_idx=aw_i,
                    )
                    if not conn_sum_b.empty:
                        conn_sum_b["QC_Flag"] = qc_flag_str
                        conn_sum_b["Overrides_Applied"] = audit_str or "None"
                        conn_rows.append(conn_sum_b)
                except Exception:
                    pass

                ma_sum_b = extract_window_ma_summary(win_st_b, win_mk_b, total_dur_min_b, df_stages=df_stages)
                micro_pl_b, micro_df_b, coup_df_b = compute_micro_architecture(
                    selected_segment=seg,
                    clean_ep_mask=~rej_mask_b,
                    ep_dur=ep_dur,
                    win_stages=win_st_b,
                    win_markers=win_mk_b,
                    rejected_intervals=rej_iv_b,
                    sp_fmin=float(micro_cfg.get("sp_fmin", 12.0)),
                    sp_fmax=float(micro_cfg.get("sp_fmax", 15.0)),
                    rec_label=label,
                    segment_idx=aw_i,
                    ma_summary=ma_sum_b,
                )
                if not micro_df_b.empty:
                    micro_rows.append(micro_df_b)
                if not coup_df_b.empty:
                    coup_df_b["QC_Flag"] = qc_flag_str
                    coup_df_b["Overrides_Applied"] = audit_str or "None"
                    coupling_rows.append(coup_df_b)

                group_cache.append(build_awakening_group_entry(
                    participant=participant,
                    night=night,
                    recording_key=rec_key,
                    label=label,
                    awakening_idx=aw_i,
                    n_clean=n_clean,
                    flagged=is_flagged,
                    dominant_stage=dom_stage,
                    last_stage=last_stage,
                    primary_event=prim_ev,
                    total_dur_min=total_dur_min_b,
                    selected_bands=sel_bands,
                    power_norm=power_norm,
                    is_relative=is_rel,
                    psd_freqs=freqs_b,
                    psd_ch_names=eeg_names_b,
                    psd_agg_uv=psd_agg_b,
                    bp_df=df_aw[df_aw["Row_Type"] == "Channel"] if "Row_Type" in df_aw.columns else df_aw,
                    ap_df=ap_df_b,
                    ap_payload=ap_pl_b,
                    traj_payload=traj_pl_b,
                    comp_payload=comp_pl_b,
                    micro_payload=micro_pl_b,
                    rem_payload=rem_pl_b,
                    asym_payload=asym_pl_b,
                    hz_payload=hz_b,
                    wpli_payload=conn_pl_b,
                    phys_payload=phys_pl_b,
                    stft_compact=stft_compact_b,
                ))

            def _tag_study_df(df_in: pd.DataFrame) -> pd.DataFrame:
                if df_in is None or df_in.empty:
                    return pd.DataFrame()
                out = df_in.copy()
                if "Night_Condition" not in out.columns:
                    out.insert(0, "Night_Condition", night)
                if "Participant" not in out.columns:
                    out.insert(0, "Participant", participant)
                return out

            macro_df = _tag_study_df(stats_df)
            if not macro_df.empty and "Overrides_Applied" not in macro_df.columns:
                macro_df["Overrides_Applied"] = audit_str or "None"

            stages_df = _tag_study_df(summary_df)
            if bp_rows:
                all_bp = pd.concat(bp_rows, ignore_index=True)
                meta_cols = [
                    "Recording", "Awakening", "Time (HH:MM:SS)",
                    "Last Stage at Awakening", "Dominant Stage", "Stage Sequence",
                    "Event Type", "Event Latency (MM:SS)",
                ]
                bp_merged = pd.merge(summary_df[meta_cols], all_bp, on="Awakening", how="inner")
                bp_final = _tag_study_df(bp_merged)
            else:
                bp_final = pd.DataFrame()

            dfs_out = {
                "qc": pd.DataFrame(qc_rows),
                "macro": macro_df,
                "stages": stages_df,
                "bandpower": bp_final,
                "aperiodic": _tag_study_df(pd.concat(ap_rows, ignore_index=True)) if ap_rows else pd.DataFrame(),
                "trajectory": _tag_study_df(pd.concat(traj_rows, ignore_index=True)) if traj_rows else pd.DataFrame(),
                "micro": _tag_study_df(pd.concat(micro_rows, ignore_index=True)) if micro_rows else pd.DataFrame(),
                "coupling": _tag_study_df(pd.concat(coupling_rows, ignore_index=True)) if coupling_rows else pd.DataFrame(),
                "rem": _tag_study_df(pd.concat(rem_rows, ignore_index=True)) if rem_rows else pd.DataFrame(),
                "complexity": _tag_study_df(pd.concat(comp_rows, ignore_index=True)) if comp_rows else pd.DataFrame(),
                "asymmetry": _tag_study_df(pd.concat(asym_rows, ignore_index=True)) if asym_rows else pd.DataFrame(),
                "connectivity": _tag_study_df(pd.concat(conn_rows, ignore_index=True)) if conn_rows else pd.DataFrame(),
                "physiology": _tag_study_df(pd.concat(phys_rows, ignore_index=True)) if phys_rows else pd.DataFrame(),
            }

            overall_clean_pct = round(100.0 * tot_clean_all / max(1, tot_ep_all), 1) if tot_ep_all > 0 else 0.0
            rec_status = "flagged" if n_flagged > 0 else "ok"
            return {
                "recording_key": rec_key,
                "label": label,
                "participant": participant,
                "night": night,
                "status": rec_status,
                "error_msg": "",
                "tst_min": tst_min,
                "se_pct": se_pct,
                "overall_clean_pct": overall_clean_pct,
                "n_awakenings": len(segments),
                "n_flagged": n_flagged,
                "awakenings_qc": awakenings_qc,
                "has_overrides": bool(audit_str),
                "overrides_applied": audit_str,
                "dfs": dfs_out,
                "group_cache": group_cache,
            }
        except Exception as exc:
            return _error_result(str(exc))

    def start_study_batch_job(
        self,
        recording_keys: list[str],
        min_clean_pct: float = 20.0,
        min_clean_epochs: int = 3,
    ) -> str:
        with self._lock:
            if not self.recording_catalog:
                raise ValueError("Scan a directory with EEG recordings first.")
            valid_keys = [k for k in (recording_keys or []) if k in self.recording_catalog]
            if not valid_keys:
                raise ValueError("Select at least one recording to run Batch Study analysis.")

            self.study_qc_config = {
                "min_clean_pct": max(0.0, min(100.0, float(min_clean_pct))),
                "min_clean_epochs": max(1, int(min_clean_epochs)),
            }
            if self.drilldown_recording_key is None:
                self.study_global_snapshot = self._snapshot_current_global_locked()
            snap_global = copy.deepcopy(self.study_global_snapshot or self._snapshot_current_global_locked())
            snap_qc = dict(self.study_qc_config)
            snap_overrides = copy.deepcopy(self.study_overrides)
            snap_catalog = {k: self.recording_catalog[k] for k in valid_keys}

            self.study_selected_keys = list(valid_keys)
            self.study_results = {}
            for k in valid_keys:
                lbl = str(snap_catalog[k].get("label") or k)
                pt, nt = parse_participant_and_night(k, lbl)
                ov = snap_overrides.get(k)
                audit = self._build_override_audit_str(snap_global, ov)
                self.study_results[k] = {
                    "recording_key": k,
                    "label": lbl,
                    "participant": pt,
                    "night": nt,
                    "status": "pending",
                    "error_msg": "",
                    "tst_min": None,
                    "se_pct": None,
                    "overall_clean_pct": None,
                    "n_awakenings": 0,
                    "n_flagged": 0,
                    "awakenings_qc": [],
                    "has_overrides": bool(audit),
                    "overrides_applied": audit,
                    "dfs": {},
                }
            self.study_cancel_event.clear()

        job_id = self._create_job("study_batch", "Multi-Subject Batch Study")

        def _worker() -> None:
            try:
                total = len(valid_keys)
                for idx, rk in enumerate(valid_keys):
                    if self.study_cancel_event.is_set():
                        self._update_job(
                            job_id,
                            pct=int(round(100.0 * idx / max(1, total))),
                            status="cancelled",
                            subtitle=f"Cancelled after {idx} of {total} recording(s).",
                            completed_count=idx,
                        )
                        return

                    sess = snap_catalog[rk]
                    lbl = str(sess.get("label") or rk)
                    self._update_job(
                        job_id,
                        pct=int(round(100.0 * idx / max(1, total))),
                        subtitle=f"Processing {idx + 1} of {total}: {lbl}...",
                        completed_count=idx,
                    )
                    res_rec = self._process_single_study_recording(
                        rec_key=rk,
                        sess=sess,
                        global_cfg=snap_global,
                        rec_override=snap_overrides.get(rk),
                        qc_cfg=snap_qc,
                    )
                    with self._lock:
                        self.study_results[rk] = res_rec
                    self._update_job(
                        job_id,
                        pct=int(round(100.0 * (idx + 1) / max(1, total))),
                        subtitle=f"Completed {idx + 1} of {total}: {lbl}",
                        completed_count=idx + 1,
                    )

                self._update_job(
                    job_id,
                    pct=100,
                    status="done",
                    subtitle=f"Batch study complete ({total} recording(s) processed).",
                    completed_count=total,
                )
            except Exception as exc:
                self._update_job(job_id, status="error", error=str(exc), subtitle=f"Batch failed: {exc}")

        threading.Thread(target=_worker, daemon=True).start()
        return job_id

    def cancel_study_batch_job(self) -> dict[str, Any]:
        self.study_cancel_event.set()
        return {"cancelling": True}

    def get_study_result(self) -> dict[str, Any]:
        with self._lock:
            keys = list(self.study_selected_keys or self.study_results.keys())
            rows_out: list[dict[str, Any]] = []
            n_ok = 0
            n_flagged = 0
            n_error = 0
            n_pending = 0
            n_overrides = 0

            sheet_dfs: dict[str, list[pd.DataFrame]] = {k: [] for k in self.STUDY_SHEET_LABELS}

            for rk in keys:
                r = self.study_results.get(rk)
                if not r:
                    continue
                st = r.get("status", "pending")
                if st == "ok":
                    n_ok += 1
                elif st == "flagged":
                    n_flagged += 1
                elif st == "error":
                    n_error += 1
                else:
                    n_pending += 1
                if r.get("has_overrides"):
                    n_overrides += 1

                rows_out.append({
                    "recording_key": r["recording_key"],
                    "label": r["label"],
                    "participant": r["participant"],
                    "night": r["night"],
                    "status": st,
                    "error_msg": r.get("error_msg", ""),
                    "tst_min": r.get("tst_min"),
                    "se_pct": r.get("se_pct"),
                    "overall_clean_pct": r.get("overall_clean_pct"),
                    "n_awakenings": r.get("n_awakenings", 0),
                    "n_flagged": r.get("n_flagged", 0),
                    "awakenings_qc": r.get("awakenings_qc", []),
                    "has_overrides": r.get("has_overrides", False),
                    "overrides_applied": r.get("overrides_applied", ""),
                })
                for sk, df_part in (r.get("dfs") or {}).items():
                    if sk in sheet_dfs and df_part is not None and not df_part.empty:
                        sheet_dfs[sk].append(df_part)

            sheets_summary: list[dict[str, Any]] = []
            for sk, s_lbl in self.STUDY_SHEET_LABELS.items():
                parts = sheet_dfs.get(sk, [])
                merged = pd.concat(parts, ignore_index=True) if parts else pd.DataFrame()
                sheets_summary.append({
                    "key": sk,
                    "label": s_lbl,
                    "n_rows": int(len(merged)),
                    "table": df_to_records(merged.head(200)) if not merged.empty else {"columns": [], "rows": []},
                })

            folder_name = Path(self.data_dir).name if self.data_dir else "Study"
            safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", folder_name) or "Onera_Study"
            return sanitize_json_value({
                "status": "ok" if rows_out else "empty",
                "rows": rows_out,
                "summary_counts": {
                    "total": len(rows_out),
                    "ok": n_ok,
                    "flagged": n_flagged,
                    "error": n_error,
                    "pending": n_pending,
                    "with_overrides": n_overrides,
                },
                "qc_config": dict(self.study_qc_config),
                "drilldown_recording_key": self.drilldown_recording_key,
                "sheets": sheets_summary,
                "default_dir": _default_start_dir(),
                "default_filename": f"{safe_stem}_BatchStudy_Master.xlsx",
            })

    def enter_study_drilldown(self, recording_key: str, segment_idx: int | None = None) -> dict[str, Any]:
        with self._lock:
            if recording_key not in self.recording_catalog:
                raise FileNotFoundError(f"Recording not found: {recording_key}")
            if self.study_global_snapshot is None:
                self.study_global_snapshot = self._snapshot_current_global_locked()

            self.drilldown_recording_key = recording_key
            self._load_recording_metadata_locked(recording_key)

            g_cfg = self.study_global_snapshot
            rec_ov = copy.deepcopy(self.study_overrides.get(recording_key, {}))

            # Merge global + per-recording override onto active workspace, preserving recording's native channels/FS when appropriate
            g_tgt = copy.deepcopy(g_cfg["target_config"])
            for k in ("awake_marker", "window_min", "event_markers", "snap_to_wake", "snap_wake_tol_sec"):
                if k in rec_ov:
                    g_tgt[k] = copy.deepcopy(rec_ov[k])
            self.target_config.update(g_tgt)
            if "fs" in rec_ov:
                self.fs = float(rec_ov["fs"])

            g_prep = copy.deepcopy(g_cfg["preprocess_config"])
            avail = set(self.available_channels)
            bad_chs = [c for c in rec_ov.get("bad_channels", g_prep.get("bad_channels", [])) if c in avail]
            interp_chs = [
                c for c in rec_ov.get("interp_channels", g_prep.get("interp_channels", []))
                if c in avail and c not in set(bad_chs)
            ]
            raw_refs = list(rec_ov.get("ref_channels", g_prep.get("ref_channels", [])))
            ref_chs = [c for c in raw_refs if c in avail and c not in set(interp_chs) and c not in set(bad_chs)]
            if raw_refs and not ref_chs:
                ref_chs = [
                    c for c in DEFAULT_REF_CANDIDATES
                    if c in avail and c not in set(interp_chs) and c not in set(bad_chs)
                ][:2]

            self.preprocess_config = {
                "ref_channels": ref_chs,
                "bad_channels": bad_chs,
                "interp_channels": interp_chs,
                "l_freq": float(rec_ov.get("l_freq", g_prep.get("l_freq", 0.3))),
                "h_freq": float(rec_ov.get("h_freq", g_prep.get("h_freq", 45.0))),
                "notch_freq": float(rec_ov.get("notch_freq", g_prep.get("notch_freq", 50.0))),
            }

            g_art = copy.deepcopy(g_cfg["artifact_config"])
            for k in ("flat_uv", "ptp_uv", "step_uv_ms", "emg_uv"):
                if k in rec_ov:
                    g_art[k] = float(rec_ov[k])
            self.artifact_config = g_art
            self.epoch_len = float(rec_ov.get("epoch_len", g_cfg.get("epoch_len", 4.0)))
            self.spectral_config = copy.deepcopy(g_cfg["spectral_config"])
            self.aperiodic_config = copy.deepcopy(g_cfg["aperiodic_config"])
            self.trajectory_config = copy.deepcopy(g_cfg["trajectory_config"])
            self.micro_config = copy.deepcopy(g_cfg["micro_config"])
            g_rem = copy.deepcopy(g_cfg.get("rem_config") or self.rem_config)
            self.rem_config = {
                "eog_ch1": str(rec_ov.get("rem_eog_ch1", g_rem.get("eog_ch1", "AUTO"))),
                "eog_ch2": str(rec_ov.get("rem_eog_ch2", g_rem.get("eog_ch2", "AUTO"))),
                "min_amp_uv": float(rec_ov.get("rem_min_amp_uv", g_rem.get("min_amp_uv", 50.0))),
                "dur_min": float(rec_ov.get("rem_dur_min", g_rem.get("dur_min", 0.3))),
                "dur_max": float(rec_ov.get("rem_dur_max", g_rem.get("dur_max", 1.2))),
                "rem_only": bool(rec_ov.get("rem_only", g_rem.get("rem_only", True))),
            }
            if "complexity_config" in g_cfg:
                self.complexity_config = copy.deepcopy(g_cfg["complexity_config"])
            g_phys = copy.deepcopy(g_cfg.get("physiology_config") or self.physiology_config)
            self.physiology_config = {
                "ecg_ch": str(rec_ov.get("phys_ecg_ch", g_phys.get("ecg_ch", "AUTO"))),
                "emg_ch": str(rec_ov.get("phys_emg_ch", g_phys.get("emg_ch", "AUTO"))),
                "resp_ch": str(rec_ov.get("phys_resp_ch", g_phys.get("resp_ch", "AUTO"))),
            }

            self._recompute_stages_and_hypno_locked()
            ov_payload = self._serialize_session_overview_locked()
            raw_path = self.current_session.get("raw_path") or self.current_session.get("vhdr_path")
            can_prep = bool(raw_path is not None and Path(raw_path).is_file() and not self.awakenings.empty)
            audit = self._build_override_audit_str(g_cfg, rec_ov)

            job_id = None
            if can_prep:
                self.pending_drilldown_state = {
                    "epoch_overrides": copy.deepcopy(rec_ov.get("epoch_overrides", {})),
                    "segment_idx": segment_idx,
                }
                job_id = self.start_preprocess_job(self.preprocess_config)
            else:
                self.pending_drilldown_state = None

            return sanitize_json_value({
                "overview": ov_payload,
                "job_id": job_id,
                "recording_key": recording_key,
                "recording_label": self.current_session["label"] if self.current_session else recording_key,
                "target_segment_idx": segment_idx,
                "has_overrides": bool(audit),
                "overrides_applied": audit,
            })

    def commit_study_drilldown(self, ui_state: dict[str, Any] | None = None) -> dict[str, Any]:
        with self._lock:
            rec_key = self.drilldown_recording_key
            if not rec_key or rec_key not in self.recording_catalog:
                self.drilldown_recording_key = None
                return self.get_study_result()

            if ui_state:
                avail = set(self.available_channels)
                new_bad = [
                    c for c in ui_state.get("bad_channels", self.preprocess_config.get("bad_channels", []))
                    if not avail or c in avail
                ]
                new_interp = [
                    c for c in ui_state.get("interp_channels", self.preprocess_config.get("interp_channels", []))
                    if (not avail or c in avail) and c not in set(new_bad)
                ]
                new_ref = [
                    c for c in ui_state.get("ref_channels", self.preprocess_config.get("ref_channels", []))
                    if (not avail or c in avail) and c not in set(new_bad) and c not in set(new_interp)
                ]
                l_raw = ui_state.get("l_freq", self.preprocess_config.get("l_freq", 0.3))
                h_raw = ui_state.get("h_freq", self.preprocess_config.get("h_freq", 45.0))
                n_raw = ui_state.get("notch_freq", self.preprocess_config.get("notch_freq", 50.0))
                new_prep = {
                    "ref_channels": new_ref,
                    "bad_channels": new_bad,
                    "interp_channels": new_interp,
                    "l_freq": float(l_raw) if l_raw is not None and float(l_raw) > 0 else 0.0,
                    "h_freq": float(h_raw) if h_raw is not None and float(h_raw) > 0 else 45.0,
                    "notch_freq": float(n_raw) if n_raw is not None and float(n_raw) > 0 else 0.0,
                }
                if new_prep != self.preprocess_config:
                    self.preprocess_config = new_prep
                    self.preprocessed_stale = True
                for k in ("flat_uv", "ptp_uv", "step_uv_ms", "emg_uv"):
                    if k in ui_state and ui_state[k] is not None:
                        self.artifact_config[k] = float(ui_state[k])
                if "epoch_len" in ui_state and ui_state["epoch_len"] is not None:
                    self.epoch_len = max(1.0, float(ui_state["epoch_len"]))
                for ui_k, cfg_k in (
                    ("rem_eog_ch1", "eog_ch1"),
                    ("rem_eog_ch2", "eog_ch2"),
                ):
                    if ui_k in ui_state and ui_state[ui_k] is not None:
                        self.rem_config[cfg_k] = str(ui_state[ui_k])
                for ui_k, cfg_k in (
                    ("rem_min_amp_uv", "min_amp_uv"),
                    ("rem_dur_min", "dur_min"),
                    ("rem_dur_max", "dur_max"),
                ):
                    if ui_k in ui_state and ui_state[ui_k] is not None:
                        self.rem_config[cfg_k] = float(ui_state[ui_k])
                if "rem_only" in ui_state and ui_state["rem_only"] is not None:
                    self.rem_config["rem_only"] = bool(ui_state["rem_only"])
                for ui_k, cfg_k in (
                    ("phys_ecg_ch", "ecg_ch"),
                    ("phys_emg_ch", "emg_ch"),
                    ("phys_resp_ch", "resp_ch"),
                ):
                    if ui_k in ui_state and ui_state[ui_k] is not None:
                        self.physiology_config[cfg_k] = str(ui_state[ui_k])

            if self.study_global_snapshot is None:
                self.study_global_snapshot = self._snapshot_current_global_locked()
            g_cfg = copy.deepcopy(self.study_global_snapshot)
            sess = self.recording_catalog[rec_key]

            # Build diff override dict against global snapshot
            rec_ov: dict[str, Any] = {}
            g_tgt = g_cfg["target_config"]
            for k in ("awake_marker", "window_min", "snap_to_wake"):
                if self.target_config.get(k) != g_tgt.get(k):
                    rec_ov[k] = copy.deepcopy(self.target_config.get(k))
            if (
                (bool(self.target_config.get("snap_to_wake", False)) or bool(g_tgt.get("snap_to_wake", False)))
                and abs(float(self.target_config.get("snap_wake_tol_sec", 60.0)) - float(g_tgt.get("snap_wake_tol_sec", 60.0))) > 1e-6
            ):
                rec_ov["snap_wake_tol_sec"] = float(self.target_config.get("snap_wake_tol_sec", 60.0))
            if self.detected_session_fs is not None and abs(float(self.fs) - float(self.detected_session_fs)) > 1e-6:
                rec_ov["fs"] = float(self.fs)

            g_prep = g_cfg["preprocess_config"]
            avail = set(self.available_channels)
            expected_bads = [c for c in g_prep.get("bad_channels", []) if c in avail]
            if list(self.preprocess_config.get("bad_channels", [])) != expected_bads:
                rec_ov["bad_channels"] = list(self.preprocess_config.get("bad_channels", []))
            expected_interps = [
                c for c in g_prep.get("interp_channels", [])
                if c in avail and c not in set(expected_bads)
            ]
            if list(self.preprocess_config.get("interp_channels", [])) != expected_interps:
                rec_ov["interp_channels"] = list(self.preprocess_config.get("interp_channels", []))
            if list(self.preprocess_config.get("ref_channels", [])) != list(g_prep.get("ref_channels", [])):
                # Only record ref override if different from recording's native fallback default
                expected_refs = [
                    c for c in g_prep.get("ref_channels", [])
                    if c in avail
                    and c not in set(self.preprocess_config.get("interp_channels", []))
                    and c not in set(self.preprocess_config.get("bad_channels", []))
                ]
                if not expected_refs and g_prep.get("ref_channels"):
                    expected_refs = [
                        c for c in DEFAULT_REF_CANDIDATES
                        if c in avail
                        and c not in set(self.preprocess_config.get("interp_channels", []))
                        and c not in set(self.preprocess_config.get("bad_channels", []))
                    ][:2]
                if list(self.preprocess_config.get("ref_channels", [])) != expected_refs:
                    rec_ov["ref_channels"] = list(self.preprocess_config.get("ref_channels", []))
            for k in ("l_freq", "h_freq", "notch_freq"):
                if abs(float(self.preprocess_config.get(k, 0.0)) - float(g_prep.get(k, 0.0))) > 1e-6:
                    rec_ov[k] = float(self.preprocess_config.get(k, 0.0))

            g_art = g_cfg["artifact_config"]
            for k in ("flat_uv", "ptp_uv", "step_uv_ms", "emg_uv"):
                if abs(float(self.artifact_config.get(k, 0.0)) - float(g_art.get(k, 0.0))) > 1e-6:
                    rec_ov[k] = float(self.artifact_config.get(k, 0.0))
            if abs(float(self.epoch_len) - float(g_cfg.get("epoch_len", 4.0))) > 1e-6:
                rec_ov["epoch_len"] = float(self.epoch_len)

            non_empty_ep = {
                int(aw_i): {int(ei): str(act) for ei, act in m.items() if act in ("keep", "reject")}
                for aw_i, m in self.epoch_overrides.items()
                if m
            }
            non_empty_ep = {k: v for k, v in non_empty_ep.items() if v}
            if non_empty_ep:
                rec_ov["epoch_overrides"] = non_empty_ep

            g_rem = g_cfg.get("rem_config") or {}
            if self.rem_config.get("eog_ch1", "AUTO") != g_rem.get("eog_ch1", "AUTO"):
                rec_ov["rem_eog_ch1"] = self.rem_config["eog_ch1"]
            if self.rem_config.get("eog_ch2", "AUTO") != g_rem.get("eog_ch2", "AUTO"):
                rec_ov["rem_eog_ch2"] = self.rem_config["eog_ch2"]
            if abs(float(self.rem_config.get("min_amp_uv", 50.0)) - float(g_rem.get("min_amp_uv", 50.0))) > 1e-6:
                rec_ov["rem_min_amp_uv"] = float(self.rem_config["min_amp_uv"])
            if abs(float(self.rem_config.get("dur_min", 0.3)) - float(g_rem.get("dur_min", 0.3))) > 1e-6:
                rec_ov["rem_dur_min"] = float(self.rem_config["dur_min"])
            if abs(float(self.rem_config.get("dur_max", 1.2)) - float(g_rem.get("dur_max", 1.2))) > 1e-6:
                rec_ov["rem_dur_max"] = float(self.rem_config["dur_max"])
            if bool(self.rem_config.get("rem_only", True)) != bool(g_rem.get("rem_only", True)):
                rec_ov["rem_only"] = bool(self.rem_config["rem_only"])

            g_phys = g_cfg.get("physiology_config") or {}
            if self.physiology_config.get("ecg_ch", "AUTO") != g_phys.get("ecg_ch", "AUTO"):
                rec_ov["phys_ecg_ch"] = self.physiology_config["ecg_ch"]
            if self.physiology_config.get("emg_ch", "AUTO") != g_phys.get("emg_ch", "AUTO"):
                rec_ov["phys_emg_ch"] = self.physiology_config["emg_ch"]
            if self.physiology_config.get("resp_ch", "AUTO") != g_phys.get("resp_ch", "AUTO"):
                rec_ov["phys_resp_ch"] = self.physiology_config["resp_ch"]

            if rec_ov:
                self.study_overrides[rec_key] = rec_ov
            else:
                self.study_overrides.pop(rec_key, None)

            preloaded = (
                list(self.preprocessed_segments)
                if (self.current_recording_id == rec_key and self.preprocessed_segments and not self.preprocessed_stale)
                else None
            )
            snap_qc = dict(self.study_qc_config)

        # Recompute outside lock (or quickly with preloaded segments)
        res_rec = self._process_single_study_recording(
            rec_key=rec_key,
            sess=sess,
            global_cfg=g_cfg,
            rec_override=rec_ov,
            qc_cfg=snap_qc,
            preloaded_segments=preloaded,
        )

        with self._lock:
            self.study_results[rec_key] = res_rec
            if rec_key not in self.study_selected_keys:
                self.study_selected_keys.append(rec_key)
            self._restore_global_snapshot_locked(self.study_global_snapshot)
            self.study_global_snapshot = None
            self.preprocessed_stale = True
            self.drilldown_recording_key = None
            self.pending_drilldown_state = None
            return self.get_study_result()

    def reset_study_drilldown(self, recording_key: str | None = None) -> dict[str, Any]:
        with self._lock:
            rk = recording_key or self.drilldown_recording_key
            if not rk or rk not in self.recording_catalog:
                raise ValueError("No active drill-down recording to reset.")
            self.study_overrides.pop(rk, None)
        res = self.enter_study_drilldown(rk, segment_idx=self.active_segment_idx)
        return res

    def export_study_master(
        self,
        fmt: str = "xlsx",
        sheets: list[str] | None = None,
        save_dir: str | None = None,
        filename: str | None = None,
        wide_scope: str = "summary",
    ) -> tuple[bytes, str, str] | dict[str, Any]:
        fmt_raw = str(fmt or "xlsx").strip().lower()
        fmt_norm = fmt_raw if fmt_raw in ("xlsx", "xlsx_wide") else "csv"
        ext = ".xlsx" if fmt_norm in ("xlsx", "xlsx_wide") else ".csv"
        media_type = (
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            if fmt_norm in ("xlsx", "xlsx_wide")
            else "text/csv; charset=utf-8"
        )
        with self._lock:
            if not self.study_results:
                raise ValueError("Run Batch Study Analysis before exporting.")
            keys = list(self.study_selected_keys or self.study_results.keys())
            sel_sheets = list(self.STUDY_SHEET_LABELS.keys())
            if sheets:
                sel_set = set(sheets)
                sel_sheets = [sk for sk in sel_sheets if sk in sel_set]
            if not sel_sheets:
                raise ValueError("Select at least one sheet to export.")

            merged_sheets: list[tuple[str, str, pd.DataFrame]] = []
            for sk in sel_sheets:
                parts = []
                for rk in keys:
                    rec_res = self.study_results.get(rk)
                    if not rec_res:
                        continue
                    df_p = (rec_res.get("dfs") or {}).get(sk)
                    if df_p is not None and not df_p.empty:
                        parts.append(df_p)
                if parts:
                    merged_sheets.append((sk, self.STUDY_SHEET_LABELS[sk], pd.concat(parts, ignore_index=True)))

            if not merged_sheets:
                raise ValueError("No rows available to export for the selected sheets.")

            folder_name = Path(self.data_dir).name if self.data_dir else "Study"
            safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", folder_name) or "Onera_Study"
            base_default = f"{safe_stem}_BatchStudy_Master{ext}"

            if fmt_norm == "xlsx_wide":
                # Include qc in sheets_map even if unchecked so QC flags/clean counts remain available
                all_study_map = {sk: df for sk, _, df in merged_sheets}
                if "qc" not in all_study_map:
                    qc_parts = [
                        (self.study_results[rk].get("dfs") or {}).get("qc")
                        for rk in keys
                        if self.study_results.get(rk)
                    ]
                    qc_parts = [p for p in qc_parts if p is not None and not p.empty]
                    if qc_parts:
                        all_study_map["qc"] = pd.concat(qc_parts, ignore_index=True)
                wide_df, sections, flagged_rows = build_wide_awakening_table(
                    sheets_map=all_study_map,
                    selected_groups=sel_sheets,
                    wide_scope=wide_scope,
                    is_study=True,
                )
                if wide_df.empty:
                    raise ValueError("No awakening rows available for single-sheet wide export.")
                raw_bytes = build_single_sheet_wide_xlsx_bytes(
                    wide_df,
                    sections=sections,
                    flagged_rows=flagged_rows,
                    sheet_name="BatchStudy_Wide",
                )
                base_default = f"{safe_stem}_BatchStudy_Wide.xlsx"
                n_rows = int(len(wide_df))
            elif fmt_norm == "xlsx":
                raw_bytes = build_multisheet_xlsx_bytes(
                    [(lbl, df) for _, lbl, df in merged_sheets],
                    highlight_flagged=True,
                )
                n_rows = sum(int(len(df)) for _, _, df in merged_sheets)
            elif len(merged_sheets) == 1:
                raw_bytes = merged_sheets[0][2].to_csv(index=False).encode("utf-8-sig")
                n_rows = sum(int(len(df)) for _, _, df in merged_sheets)
            else:
                ext = ".zip"
                media_type = "application/zip"
                base_default = f"{safe_stem}_BatchStudy_Master.zip"
                zbuf = io.BytesIO()
                with zipfile.ZipFile(zbuf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                    for _, lbl, df in merged_sheets:
                        safe_lbl = re.sub(r"[^A-Za-z0-9._\-]+", "_", lbl)
                        zf.writestr(
                            f"{safe_stem}_{safe_lbl}.csv",
                            df.to_csv(index=False).encode("utf-8-sig"),
                        )
                raw_bytes = zbuf.getvalue()
                n_rows = sum(int(len(df)) for _, _, df in merged_sheets)

            clean_name = Path(str(filename or base_default).strip() or base_default).name
            stem = Path(clean_name).stem or Path(base_default).stem
            clean_name = f"{stem}{ext}"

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

    def _collect_study_group_cache_locked(self) -> list[dict[str, Any]]:
        keys = list(self.study_selected_keys or self.study_results.keys())
        items: list[dict[str, Any]] = []
        for rk in keys:
            r = self.study_results.get(rk)
            if not r or r.get("status") in ("pending", "error"):
                continue
            for entry in r.get("group_cache") or []:
                items.append(entry)
        return items

    def compute_study_group_figure(
        self,
        figure: str = "psd",
        group_by: str = "event",
        stage_filter: str = "all",
        exclude_flagged: bool = True,
        error_bar: str = "sem",
        cond_a: str | None = None,
        cond_b: str | None = None,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            if not self.study_results:
                return {"status": "empty", "message": "Run Batch Study Analysis first."}
            items = self._collect_study_group_cache_locked()
            if not items:
                return {"status": "empty", "message": "No processed awakenings available for Group Figures."}
        return _compute_study_group_figure_impl(
            items,
            figure=figure,
            group_by=group_by,
            stage_filter=stage_filter,
            exclude_flagged=exclude_flagged,
            error_bar=error_bar,
            cond_a=cond_a,
            cond_b=cond_b,
            params=params,
        )

    def export_study_group_stats(
        self,
        figure: str = "psd",
        group_by: str = "event",
        stage_filter: str = "all",
        exclude_flagged: bool = True,
        error_bar: str = "sem",
        cond_a: str | None = None,
        cond_b: str | None = None,
        params: dict[str, Any] | None = None,
        fmt: str = "csv",
    ) -> tuple[bytes, str, str]:
        res = self.compute_study_group_figure(
            figure=figure,
            group_by=group_by,
            stage_filter=stage_filter,
            exclude_flagged=exclude_flagged,
            error_bar=error_bar,
            cond_a=cond_a,
            cond_b=cond_b,
            params=params,
        )
        if res.get("status") != "ok":
            raise ValueError(res.get("message") or "No summary stats available to export.")
        tbl = res.get("stats_table") or {}
        df = pd.DataFrame(tbl.get("rows") or [], columns=tbl.get("columns") or None)
        if df.empty:
            raise ValueError("No summary stats rows available.")
        folder_name = Path(self.data_dir).name if self.data_dir else "Study"
        safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", folder_name) or "Onera_Study"
        safe_fig = re.sub(r"[^A-Za-z0-9._\-]+", "_", str(figure or "group"))
        fmt_norm = "xlsx" if str(fmt or "csv").strip().lower() == "xlsx" else "csv"
        if fmt_norm == "xlsx":
            raw_bytes = build_xlsx_bytes(df, sheet_name=f"Group_{safe_fig[:24]}")
            return (
                raw_bytes,
                f"{safe_stem}_Group_{safe_fig}_Stats.xlsx",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        return (
            df.to_csv(index=False).encode("utf-8-sig"),
            f"{safe_stem}_Group_{safe_fig}_Stats.csv",
            "text/csv; charset=utf-8",
        )

    def _ensure_within_subject_cache_locked(self, module_needed: str) -> list[dict[str, Any]]:
        if not self.preprocessed_segments:
            raise ValueError("Run Signal Pre-Processing first.")

        ov_key = tuple(
            (int(k), tuple(sorted((int(ek), str(ev)) for ek, ev in v.items())))
            for k, v in sorted(self.epoch_overrides.items())
        )
        cache_key = (
            self.current_recording_id or "",
            len(self.preprocessed_segments),
            float(self.epoch_len),
            tuple(sorted(self.artifact_config.items())),
            ov_key,
            tuple(sorted(self.spectral_config.items())),
            tuple(self.target_config.get("event_markers") or []),
        )

        if self.within_subject_cache is None or self.within_subject_cache_key != cache_key:
            entries: list[dict[str, Any]] = []
            rec_label = self.current_session["label"] if self.current_session else ""
            participant, night = parse_participant_and_night(self.current_recording_id or rec_label, rec_label)
            ep_dur = float(self.epoch_len)
            flat_uv = float(self.artifact_config["flat_uv"])
            ptp_uv = float(self.artifact_config["ptp_uv"])
            step_uv_ms = float(self.artifact_config["step_uv_ms"])
            emg_uv = float(self.artifact_config["emg_uv"])
            h_freq = float(self.preprocess_config.get("h_freq") or 45.0)
            is_rel = "Relative" in self.spectral_config["power_norm"]
            use_med = "Median" in self.spectral_config["psd_agg"]
            sel_bands = list(self.selected_bands)
            event_markers = list(self.target_config.get("event_markers") or [])

            for aw_i, seg in enumerate(self.preprocessed_segments):
                eeg_ep_b, eeg_ptp_b, eeg_step_b, emg_ptp_b, eeg_p, emg_p, ep_samps = extract_epoch_metrics(seg, ep_dur)
                sf = float(seg.info["sfreq"])
                eeg_names_b = [seg.ch_names[p] for p in eeg_p]
                emg_names_b = [seg.ch_names[p] for p in emg_p]
                total_dur_min_b = float(seg.times[-1]) / 60.0 if len(seg.times) > 0 else 0.0
                aw_ov = {int(k): str(v) for k, v in (self.epoch_overrides.get(aw_i) or {}).items()}
                ep_res_b = compute_epoch_details(
                    eeg_ptp=eeg_ptp_b,
                    eeg_step=eeg_step_b,
                    emg_ptp=emg_ptp_b,
                    eeg_names=eeg_names_b,
                    emg_names=emg_names_b,
                    sfreq=sf,
                    flat_uv=flat_uv,
                    ptp_uv=ptp_uv,
                    step_uv_ms=step_uv_ms,
                    emg_uv=emg_uv,
                    ep_dur=ep_dur,
                    total_dur_min=total_dur_min_b,
                    overrides=aw_ov,
                )
                valid_b = ep_res_b["valid_idx"]
                rej_mask_b = ep_res_b["rej_mask"]
                n_clean = int(len(valid_b))
                rej_iv_b = [
                    (((int(ri) * ep_dur) / 60.0) - total_dur_min_b, (((int(ri) + 1) * ep_dur) / 60.0) - total_dur_min_b)
                    for ri in np.flatnonzero(rej_mask_b)
                ]
                win_st_b, win_mk_b = self._get_window_stages_and_markers_locked(aw_i, total_dur_min_b)
                dom_stage = "—"
                last_stage = "—"
                sum_ev_type = ""
                if not self.summary_df.empty and aw_i < len(self.summary_df):
                    dom_stage = str(self.summary_df.iloc[aw_i].get("Dominant Stage", "—"))
                    last_stage = str(self.summary_df.iloc[aw_i].get("Last Stage at Awakening", "—"))
                    sum_ev_type = str(self.summary_df.iloc[aw_i].get("Event Type", ""))
                prim_ev = extract_primary_event(win_mk_b, event_markers, summary_event_type=sum_ev_type)

                freqs_b = None
                psd_agg_b = None
                psd_bundle_b = None
                bp_df_b = pd.DataFrame()
                ap_pl_b, ap_df_b = None, pd.DataFrame()
                traj_pl_b = None
                asym_pl_b, hz_b = None, None
                if n_clean > 0 and eeg_names_b:
                    w_samps = min(int(round(4.0 * sf)), ep_samps)
                    ov_samps = int(w_samps * 0.50) if w_samps < ep_samps else 0
                    freqs_b, psd_v2_b = compute_welch_psd_mt(
                        eeg_ep_b[valid_b],
                        sf,
                        nperseg=w_samps,
                        noverlap=ov_samps,
                        fmin=0.5,
                        fmax=min(45.0, h_freq if h_freq > 0 else 45.0),
                    )
                    psd_uv_b = psd_v2_b * 1e12
                    psd_bundle_b = {
                        "psd_uv": psd_uv_b,
                        "freqs": freqs_b,
                        "ch_names": eeg_names_b,
                        "ep_start_sec": valid_b.astype(np.float64) * ep_dur,
                        "ep_dur": ep_dur,
                        "n_clean": n_clean,
                    }
                    psd_agg_b = np.median(psd_uv_b, axis=0) if use_med else psd_uv_b.mean(axis=0)
                    bp_df_b = compute_bandpower_table(
                        clean_psd_bundle=psd_bundle_b,
                        selected_bands=sel_bands,
                        is_relative=is_rel,
                        use_median=use_med,
                        rec_label=rec_label,
                        segment_idx=aw_i,
                        power_norm_label=self.spectral_config["power_norm"],
                    )
                    ap_pl_b, ap_df_b = compute_aperiodic_decomposition(
                        clean_psd_bundle=psd_bundle_b,
                        use_median=use_med,
                        fmin=float(self.aperiodic_config.get("fmin", 1.0)),
                        fmax=float(self.aperiodic_config.get("fmax", 40.0)),
                        rec_label=rec_label,
                        segment_idx=aw_i,
                    )
                    traj_pl_b, _ = compute_trajectory_data(
                        clean_psd_bundle=psd_bundle_b,
                        selected_bands=sel_bands,
                        is_relative=is_rel,
                        use_median=use_med,
                        bin_sec=float(self.trajectory_config.get("bin_sec", 60.0)),
                        total_dur_min=total_dur_min_b,
                        win_stages=win_st_b,
                        win_markers=win_mk_b,
                        channels=self.trajectory_config.get("channels") or None,
                        rec_label=rec_label,
                        segment_idx=aw_i,
                    )
                    asym_pl_b, _ = compute_asymmetry_gradients(
                        clean_psd_bundle=psd_bundle_b,
                        use_median=use_med,
                        rec_label=rec_label,
                        segment_idx=aw_i,
                    )
                    hz_b = compute_posterior_hot_zone(psd_bundle_b, use_median=use_med)

                entry = build_awakening_group_entry(
                    participant=participant,
                    night=night,
                    recording_key=self.current_recording_id or rec_label,
                    label=rec_label,
                    awakening_idx=aw_i,
                    n_clean=n_clean,
                    flagged=False,
                    dominant_stage=dom_stage,
                    last_stage=last_stage,
                    primary_event=prim_ev,
                    total_dur_min=total_dur_min_b,
                    selected_bands=sel_bands,
                    power_norm=self.spectral_config["power_norm"],
                    is_relative=is_rel,
                    psd_freqs=freqs_b,
                    psd_ch_names=eeg_names_b,
                    psd_agg_uv=psd_agg_b,
                    bp_df=bp_df_b,
                    ap_df=ap_df_b,
                    ap_payload=ap_pl_b,
                    traj_payload=traj_pl_b,
                    asym_payload=asym_pl_b,
                    hz_payload=hz_b,
                )
                entry["_ctx"] = {
                    "seg": seg,
                    "psd_bundle": psd_bundle_b,
                    "rej_mask": rej_mask_b,
                    "rej_iv": rej_iv_b,
                    "win_st": win_st_b,
                    "win_mk": win_mk_b,
                    "hz": hz_b,
                    "total_dur_min": total_dur_min_b,
                }
                entry["_populated"] = set()
                entries.append(entry)

            self.within_subject_cache = entries
            self.within_subject_cache_key = cache_key

        # Lazily populate heavier module payloads when requested
        mod = str(module_needed or "").strip().lower()
        rec_label = self.current_session["label"] if self.current_session else ""
        ep_dur = float(self.epoch_len)
        h_freq = float(self.preprocess_config.get("h_freq") or 45.0)
        notch_freq = float(self.preprocess_config.get("notch_freq") or 50.0)

        for entry in self.within_subject_cache:
            pop = entry["_populated"]
            ctx = entry["_ctx"]
            seg = ctx["seg"]
            aw_i = entry["awakening_idx"]

            if mod == "complexity" and "complexity" not in pop:
                pop.add("complexity")
                if ctx["psd_bundle"] is not None:
                    try:
                        cpl, _ = compute_complexity_analysis(
                            selected_segment=seg,
                            clean_psd_bundle=ctx["psd_bundle"],
                            clean_ep_mask=~ctx["rej_mask"],
                            ep_dur=ep_dur,
                            bin_sec=float(self.complexity_config.get("bin_sec", 60.0)),
                            win_stages=ctx["win_st"],
                            win_markers=ctx["win_mk"],
                            h_freq=h_freq if h_freq > 0 else 45.0,
                            rec_label=rec_label,
                            segment_idx=aw_i,
                        )
                        if cpl.get("status") == "ok":
                            entry["complexity"] = {
                                "summary": cpl.get("summary") or {},
                                "per_channel": cpl.get("per_channel") or [],
                                "time_course": cpl.get("time_course") or {},
                            }
                    except Exception:
                        pass

            elif mod == "connectivity" and "connectivity" not in pop:
                pop.add("connectivity")
                if ctx["psd_bundle"] is not None:
                    try:
                        wpl, _, _ = compute_wpli_connectivity(
                            selected_segment=seg,
                            clean_ep_mask=~ctx["rej_mask"],
                            ep_dur=ep_dur,
                            h_freq=h_freq if h_freq > 0 else 45.0,
                            hot_zone=ctx["hz"],
                            rec_label=rec_label,
                            segment_idx=aw_i,
                        )
                        if wpl.get("status") == "ok":
                            entry["wpli"] = {
                                "channels": wpl.get("channels") or [],
                                "bands": wpl.get("bands") or [],
                                "matrices": wpl.get("matrices") or {},
                            }
                    except Exception:
                        pass

            elif mod == "micro" and "micro" not in pop:
                pop.add("micro")
                if entry["n_clean"] > 0:
                    try:
                        ma_sum = extract_window_ma_summary(
                            ctx["win_st"], ctx["win_mk"], ctx["total_dur_min"], df_stages=self.df_stages
                        )
                        mpl, _, _ = compute_micro_architecture(
                            selected_segment=seg,
                            clean_ep_mask=~ctx["rej_mask"],
                            ep_dur=ep_dur,
                            win_stages=ctx["win_st"],
                            win_markers=ctx["win_mk"],
                            rejected_intervals=ctx["rej_iv"],
                            sp_fmin=float(self.micro_config.get("sp_fmin", 12.0)),
                            sp_fmax=float(self.micro_config.get("sp_fmax", 15.0)),
                            rec_label=rec_label,
                            segment_idx=aw_i,
                            ma_summary=ma_sum,
                        )
                        if mpl.get("status") == "ok":
                            entry["micro"] = {
                                "summary": mpl.get("summary") or {},
                                "coupling": mpl.get("coupling") or {},
                            }
                    except Exception:
                        pass

            elif mod == "rem" and "rem" not in pop:
                pop.add("rem")
                try:
                    total_dur_sec_b = float(seg.times[-1]) if len(seg.times) > 0 else 0.0
                    awake_pos = float(self.awakenings.iloc[aw_i]["Position"]) if (not self.awakenings.empty and aw_i < len(self.awakenings)) else 0.0
                    aw_start_s = max(0.0, ((awake_pos - 1.0) / float(self.fs)) - total_dur_sec_b) if awake_pos > 0 else None
                    rpl, _, _ = compute_rem_density(
                        selected_segment=seg,
                        clean_ep_mask=~ctx["rej_mask"] if len(ctx["rej_mask"]) else None,
                        ep_dur=ep_dur,
                        win_stages=ctx["win_st"],
                        win_markers=ctx["win_mk"],
                        rejected_intervals=ctx["rej_iv"],
                        eog_ch1=self.rem_config["eog_ch1"],
                        eog_ch2=self.rem_config["eog_ch2"],
                        min_amp_uv=float(self.rem_config["min_amp_uv"]),
                        dur_min=float(self.rem_config["dur_min"]),
                        dur_max=float(self.rem_config["dur_max"]),
                        rem_only=bool(self.rem_config["rem_only"]),
                        awake_start_sec=aw_start_s,
                        rec_label=rec_label,
                        segment_idx=aw_i,
                    )
                    if rpl.get("status") == "ok":
                        entry["rem"] = {"summary": rpl.get("summary") or {}}
                except Exception:
                    pass

            elif mod == "physiology" and "physiology" not in pop:
                pop.add("physiology")
                try:
                    ppl, _ = compute_physiology_analysis(
                        selected_segment=seg,
                        win_stages=ctx["win_st"],
                        win_markers=ctx["win_mk"],
                        rejected_intervals=ctx["rej_iv"],
                        ecg_ch=self.physiology_config["ecg_ch"],
                        emg_ch=self.physiology_config["emg_ch"],
                        resp_ch=self.physiology_config["resp_ch"],
                        notch_freq=notch_freq,
                        rec_label=rec_label,
                        segment_idx=aw_i,
                    )
                    if ppl.get("status") == "ok":
                        entry["physiology"] = {
                            "ecg": ppl.get("ecg") or {},
                            "emg": ppl.get("emg") or {},
                            "resp": ppl.get("resp") or {},
                        }
                except Exception:
                    pass

            elif mod == "spectrogram":
                tfr_chans = tuple(self.tfr_config.get("channels") or [])
                tfr_fmax = float(self.tfr_config.get("fmax", 25.0))
                tfr_win = float(self.tfr_config.get("win_sec", 4.0))
                stft_sig = (tfr_chans, tfr_fmax, tfr_win)
                if entry.get("_stft_sig") != stft_sig:
                    entry["_stft_sig"] = stft_sig
                    try:
                        entry["stft"] = compute_compact_stft_linear(
                            seg,
                            fmax=tfr_fmax,
                            win_sec=tfr_win,
                            selected_chans=list(tfr_chans) if tfr_chans else None,
                        )
                    except Exception:
                        entry["stft"] = None

        return self.within_subject_cache

    def compute_within_subject_module(
        self,
        module: str,
        scope: str = "mean",
        group_by: str = "event",
        cond_a: str | None = None,
        cond_b: str | None = None,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            p = dict(params or {})
            if module == "spectrogram":
                if "channels" in p:
                    self.tfr_config["channels"] = list(p["channels"] or [])
                if "win_sec" in p and p["win_sec"] is not None:
                    self.tfr_config["win_sec"] = float(p["win_sec"])
                if "fmax" in p and p["fmax"] is not None:
                    self.tfr_config["fmax"] = float(p["fmax"])
            items = self._ensure_within_subject_cache_locked(module)
        return _compute_within_subject_module_impl(
            items,
            module=module,
            scope=scope,
            group_by=group_by,
            cond_a=cond_a,
            cond_b=cond_b,
            params=p,
        )
