"""Thread-safe session state, cache hierarchy, background jobs, study drill-down, and exports.

Locking & threading invariants:
- ``_lock`` is a ``threading.RLock`` protecting session, cache, and study state;
  re-entrancy is required because locked methods call other locked methods (e.g.,
  ``_get_export_df_locked``, ``enter_study_drilldown``, ``commit_study_drilldown``).
- ``_jobs_lock`` is a separate ``threading.Lock`` isolating ``jobs`` so 10 Hz SSE polling
  never blocks on heavy DSP. Strict lock order: always ``_lock`` before ``_jobs_lock``.
- Background workers snapshot inputs under ``_lock``, compute unlocked, and re-acquire
  ``_lock`` only to commit results; ``*_locked`` helpers assume caller holds ``_lock``.

Units & indexing:
- ``segment_idx`` / ``active_segment_idx`` are 0-based (reports use 1-based ``idx + 1``);
  ``awakenings["Position"]`` is 1-based samples at ``fs`` Hz; timeline positions use
  negative minutes relative to awakening ``[-total_dur_min, 0.0]``.
- Frequencies in Hz (``l_freq == 0.0`` or ``notch_freq == 0.0`` disables filter; ``h_freq <= 0``
  defaults to 45.0 Hz); MNE segments in Volts; PSD bundles in ``uV**2/Hz``; artifact
  limits in uV / uV/ms.
"""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
import copy
import datetime
from pathlib import Path
import re
import threading
import time
from typing import Any
import uuid

import mne
import numpy as np
import pandas as pd

from onera_common.eeg_shared import read_raw_eeg
from onera_common.path_safety import check_dir_writable, check_export_safety
from onera_common.paths import default_start_dir as _default_start_dir
from onera_prefs import get_pref, set_prefs

from .awakening_pipeline import populate_within_subject_lazy_module, process_awakening_segment
from .core import (
    DEFAULT_REF_CANDIDATES,
    df_to_records,
    normalize_user_path as _normalize_user_path,
    parse_participant_and_night,
    resolve_selected_bands,
    sanitize_json_value,
)
from .dsp_core import (
    ARTIFACT_CRITERIA_SPECS,
    PreprocessLRUCache,
    build_file_fingerprint,
    build_preprocess_cache_key,
    compute_bandpower_table,
    compute_psd_curve_summary,
    compute_stft_spectrogram,
    compute_welch_psd_mt,
    evaluate_artifact_masks,
    extract_epoch_metrics,
    format_disabled_criteria_audit,
    get_disabled_artifact_criteria,
    normalize_artifact_config,
    normalize_filter_freqs,
    preprocess_awakening_segments,
    resolve_effective_marker_fs,
    resolve_study_preprocess_config,
    _is_leg_emg_channel,
)
from .export_manager import (
    BATCH_GROUP_LABELS,
    STUDY_SHEET_LABELS,
    finalize_export_output,
    package_multi_table_export,
    package_single_table_export,
    resolve_multi_table_export_filename,
    resolve_single_table_export_filename,
    sanitize_df_for_csv,
)
from .extended_analysis import (
    compute_complexity_analysis,
    compute_physiology_analysis,
    compute_posterior_hot_zone,
    compute_rem_density,
    compute_whole_night_rem_density,
    compute_wpli_connectivity,
    extract_window_ma_summary,
    resolve_eog_channels,
)
from .group_analysis import (
    compute_study_group_figure as _compute_study_group_figure_impl,
    compute_within_subject_module as _compute_within_subject_module_impl,
)
from .io_markers import (
    _norm_fs_path,
    analyze_sleep_stages,
    compute_whole_night_hypnogram_payload,
    detect_marker_fs,
    detect_raw_fs,
    extract_window_stages_and_markers,
    scan_marker_label_counts_fast,
    scan_sessions,
)
from .spectral_features import (
    compute_aperiodic_decomposition,
    compute_asymmetry_gradients,
    compute_micro_architecture,
    compute_trajectory_data,
)
from .study_runner import (
    STUDY_CACHEABLE_MODULES,
    STUDY_DOWNSTREAM_MODULES,
    STUDY_PHASE1_SHEETS,
    RecordingEtaTracker,
    build_override_audit_str,
    build_recording_staging_key,
    build_study_catalog_entries,
    build_study_module_cache_key,
    build_study_result_payload,
    build_wake_snap_summary,
    compute_default_hypno_markers,
    compute_study_recording_modules,
    merge_study_group_entries,
    process_single_study_recording,
)
from .topomap import (
    build_topo_precomp,
    compute_dynamic_topomap_data,
    compute_whole_window_topomap_data,
)
from .xlsx_writer import build_xlsx_bytes

_UNSET = object()


class PreAwakeningManager:
    """Thread-safe coordinator for PreAwakening discovery, DSP pipelines, within-subject cache, and Batch Study.

    Maintains a hierarchical cache: ``raw_segment_cache`` (1-entry RAM cache preserved across
    downstream resets) -> ``preprocessed_segments`` -> ``epoch_cache_bundle`` /
    ``all_awakenings_metric_cache`` -> ``clean_psd_bundle`` -> ``_hot_zone_cache`` /
    ``topo_precomp`` / feature DataFrames, alongside ``within_subject_cache``.
    """

    BATCH_GROUP_LABELS = BATCH_GROUP_LABELS
    STUDY_SHEET_LABELS = STUDY_SHEET_LABELS

    def __init__(self) -> None:
        """Initialize locks, prefs-backed folders, default DSP configs, and auto-scan saved dirs if valid."""
        # RLock allows locked methods to invoke compute_* / start_*_job re-entrantly;
        # keep _jobs_lock strictly below _lock in lock order so SSE polling never blocks on DSP.
        self._lock = threading.RLock()
        self._jobs_lock = threading.Lock()
        default_dir = _default_start_dir()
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
        self.detected_session_fs: float | int | None = None
        self.raw_sfreq: float | None = None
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
        self.preprocess_cache = PreprocessLRUCache(max_entries=8, max_bytes=1024 * 1024 * 1024)
        self.study_flagged_prep_cache = PreprocessLRUCache(max_entries=24, max_bytes=1536 * 1024 * 1024)
        self.recording_meta_cache: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
        self.recording_staging_cache: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
        self.preprocessed_segments: list[mne.io.BaseRaw] = []
        self.preprocessed_stale: bool = False
        self.preprocess_meta: dict[str, Any] | None = None
        self.filter_val_psd: dict[str, Any] | None = None

        self.active_segment_idx: int | None = None
        self.epoch_len: float = 4.0
        self.epoch_cache_bundle: dict[str, Any] | None = None
        self.clean_psd_bundle: dict[str, Any] | None = None
        self.rejected_intervals: list[tuple[float, float]] = []
        self.all_awakenings_metric_cache: dict[tuple[int, float], tuple[np.ndarray, np.ndarray, np.ndarray, float]] = {}

        self.artifact_config: dict[str, Any] = normalize_artifact_config(None)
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
        self._hot_zone_cache_key: tuple[Any, ...] | None = None
        self._hot_zone_cache: dict[str, Any] | None = None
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
        self.batch_groups: list[str] = list(BATCH_GROUP_LABELS.keys())
        self.study_qc_config: dict[str, Any] = {"min_clean_pct": 20.0, "min_clean_epochs": 3}
        self.study_global_snapshot: dict[str, Any] | None = None
        self.study_overrides: dict[str, dict[str, Any]] = {}
        self.study_results: dict[str, dict[str, Any]] = {}
        self.study_selected_keys: list[str] = []
        self.study_cancel_event = threading.Event()
        self._active_study_job_id: str | None = None
        self._study_reprocess_seq: dict[str, int] = {}
        self._active_reprocess_jobs: dict[str, str] = {}
        self.study_module_cache: dict[tuple[Any, ...], dict[str, Any]] = {}
        self.study_export_cancel_event = threading.Event()
        self._active_study_export_job_id: str | None = None
        self._study_export_epoch: int = 0
        self._study_export_artifacts: OrderedDict[str, tuple[bytes, str, str, int]] = OrderedDict()
        self.within_subject_cache: list[dict[str, Any]] | None = None
        self.within_subject_cache_key: tuple[Any, ...] | None = None
        self.drilldown_recording_key: str | None = None
        self.pending_drilldown_state: dict[str, Any] | None = None
        self.drilldown_entry_settings: dict[str, Any] | None = None
        self.drilldown_entry_overrides: dict[str, Any] | None = None
        self._preprocess_job_seq: int = 0
        self._scanned_paths_key: tuple[str, str] | None = None
        self._active_scan_job_id: str | None = None
        self._active_scan_paths_key: tuple[str, str] | None = None
        self._scan_job_seq: int = 0
        self._scan_job_results: dict[str, dict[str, Any]] = {}
        self._scan_cancel_events: dict[str, threading.Event] = {}
        self._cancelled_scan_ids: OrderedDict[str, None] = OrderedDict()
        self.jobs: dict[str, dict[str, Any]] = {}
        # Defer scanning saved network/disk folders until the frontend hydrates over HTTP
        # so Uvicorn binds its port immediately instead of blocking module import.
        self._auto_scan_saved: bool = bool(saved_data_dir)

    def _cfg_notch_freq(self) -> float:
        """Return configured notch frequency (Hz), defaulting to 50.0 only when ``None``."""
        v = self.preprocess_config.get("notch_freq")
        # Explicit None check preserves 0.0 (notch disabled) instead of treating falsy 0.0 as 50.0.
        return 50.0 if v is None else float(v)

    def _create_job(self, kind: str, title: str, job_id: str | None = None) -> str:
        """Register a running job (``kind``: ``preprocess`` | ``batch`` | ``study_batch``) under ``_jobs_lock``."""
        job_id = job_id or uuid.uuid4().hex[:12]
        with self._jobs_lock:
            self.jobs[job_id] = {
                "job_id": job_id,
                "kind": kind,
                "status": "running",
                "pct": 0,
                "title": title,
                "subtitle": "Initializing...",
                "completed_count": 0,
                "matrix_rev": 0,
                "eta_sec": None,
                "eta_mode": "",
                "active_rec_key": "",
                "active_stage": "",
                "active_step_progress": 0.0,
                "active_completed_aw": 0,
                "active_n_aw": 0,
                "error": None,
                "created_at": time.time(),
            }
        return job_id

    def _mark_job_cancelled_if_running(self, job_id: str, subtitle: str = "Scan cancelled.") -> bool:
        """Transition a running job to ``cancelled`` under ``_jobs_lock``."""
        with self._jobs_lock:
            job = self.jobs.get(job_id)
            if job is None or job.get("status") != "running":
                return False
            job["status"] = "cancelled"
            job["subtitle"] = subtitle
            job["eta_sec"] = None
            job["eta_mode"] = ""
            return True

    def _update_job(
        self,
        job_id: str,
        *,
        pct: int | None = None,
        subtitle: str | None = None,
        status: str | None = None,
        error: str | None = None,
        completed_count: int | None = None,
        bump_matrix_rev: bool = False,
        export_result: dict[str, Any] | None = None,
        eta_sec: Any = _UNSET,
        eta_mode: Any = _UNSET,
        active_rec_key: Any = _UNSET,
        active_stage: Any = _UNSET,
        active_step_progress: Any = _UNSET,
        active_completed_aw: Any = _UNSET,
        active_n_aw: Any = _UNSET,
    ) -> None:
        """Update job progress/status fields under ``_jobs_lock`` (clamps ``pct`` to 0–100; no-op if unknown)."""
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
            if bump_matrix_rev:
                job["matrix_rev"] = int(job.get("matrix_rev", 0)) + 1
            if export_result is not None:
                job["export_result"] = export_result
            if eta_sec is not _UNSET:
                job["eta_sec"] = eta_sec
            if eta_mode is not _UNSET:
                job["eta_mode"] = str(eta_mode or "")
            if active_rec_key is not _UNSET:
                job["active_rec_key"] = str(active_rec_key or "")
            if active_stage is not _UNSET:
                job["active_stage"] = str(active_stage or "")
            if active_step_progress is not _UNSET:
                sp = float(active_step_progress or 0.0)
                job["active_step_progress"] = round(max(0.0, min(1.0, sp)), 4)
            if active_completed_aw is not _UNSET:
                job["active_completed_aw"] = int(active_completed_aw or 0)
            if active_n_aw is not _UNSET:
                job["active_n_aw"] = int(active_n_aw or 0)

    def get_job_status(self, job_id: str) -> dict[str, Any] | None:
        """Return a shallow copy of ``jobs[job_id]`` (or ``None``) under ``_jobs_lock``."""
        with self._jobs_lock:
            job = self.jobs.get(job_id)
            return dict(job) if job is not None else None

    def has_active_jobs(self) -> bool:
        """Return whether any background job currently has ``status == "running"``."""
        with self._jobs_lock:
            return any(j.get("status") == "running" for j in self.jobs.values())

    def _clear_downstream_analysis_locked(self) -> None:
        """Reset preprocessed segments, caches, feature tables, and batch outputs (keeps ``raw_segment_cache`` & study state)."""
        self.preprocessed_segments = []
        self.preprocessed_stale = False
        self.preprocess_meta = None
        self.filter_val_psd = None
        self.active_segment_idx = None
        self.epoch_cache_bundle = None
        self.clean_psd_bundle = None
        self.rejected_intervals = []
        self.all_awakenings_metric_cache.clear()
        self.last_artifact_payload = None
        self.bp_df = pd.DataFrame()
        self.last_spectral_payload = None
        self.aperiodic_df = pd.DataFrame()
        self.trajectory_df = pd.DataFrame()
        self.micro_df = pd.DataFrame()
        self.coupling_df = pd.DataFrame()
        self.asymmetry_df = pd.DataFrame()
        self._hot_zone_cache_key = None
        self._hot_zone_cache = None
        self.rem_events_df = pd.DataFrame()
        self.rem_summary_df = pd.DataFrame()
        self.whole_night_rem_cache.clear()
        self.complexity_df = pd.DataFrame()
        self.wpli_pairs_df = pd.DataFrame()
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
        """Clear cached dynamic topomap precomputation and cache key (caller holds ``_lock``)."""
        self.topo_precomp = None
        self.topo_precomp_key = None

    def _get_cached_hot_zone_locked(self, use_med: bool) -> dict[str, Any]:
        """Return cached Posterior Hot Zone metrics for active ``clean_psd_bundle`` (caller holds ``_lock``)."""
        # id(clean_psd_bundle) is collision-free here because each artifact evaluation allocates a fresh dict
        # and _hot_zone_cache is cleared whenever clean_psd_bundle is cleared or replaced.
        key = (self.active_segment_idx, id(self.clean_psd_bundle), bool(use_med))
        if self._hot_zone_cache is not None and self._hot_zone_cache_key == key:
            return self._hot_zone_cache
        hz = compute_posterior_hot_zone(self.clean_psd_bundle, use_median=use_med)
        self._hot_zone_cache_key = key
        self._hot_zone_cache = hz
        return hz

    def _get_or_compute_whole_night_rem_locked(
        self,
        *,
        ch_names: list[str],
        rem_cfg: dict[str, Any],
        sess: dict[str, Any] | None,
        df_stages: pd.DataFrame,
        df_markers: pd.DataFrame,
        fs: float,
    ) -> float | None:
        """Resolve EOG leads and return cached whole-night REM density (REMs/min or ``None``; caller holds ``_lock``)."""
        eff_c1, eff_c2, _ = resolve_eog_channels(
            ch_names,
            str(rem_cfg.get("eog_ch1", "AUTO")),
            str(rem_cfg.get("eog_ch2", "AUTO")),
        )
        raw_path = (sess.get("raw_path") or sess.get("vhdr_path")) if sess else None
        raw_vmrk = sess.get("vmrk_path") if sess else None
        marker_p = sess.get("marker_path") if sess else None
        min_amp = float(rem_cfg.get("min_amp_uv", 50.0))
        dur_min = float(rem_cfg.get("dur_min", 0.3))
        dur_max = float(rem_cfg.get("dur_max", 1.2))
        wn_key = (
            str(raw_path) if raw_path else "",
            eff_c1,
            eff_c2,
            round(min_amp, 1),
            round(dur_min, 2),
            round(dur_max, 2),
            round(float(fs), 2),
            len(df_stages),
        )
        if wn_key not in self.whole_night_rem_cache:
            self.whole_night_rem_cache[wn_key] = compute_whole_night_rem_density(
                raw_path=Path(raw_path) if raw_path else None,
                df_stages=df_stages,
                df_markers=df_markers,
                raw_vmrk_path=Path(raw_vmrk) if raw_vmrk else None,
                marker_path=Path(marker_p) if marker_p else None,
                marker_fs=float(fs),
                eog_ch1=eff_c1,
                eog_ch2=eff_c2,
                min_amp_uv=min_amp,
                dur_min=dur_min,
                dur_max=dur_max,
            )
        return self.whole_night_rem_cache[wn_key]

    def _recompute_stages_and_hypno_locked(self, raw_hdr: Any = None) -> None:
        """Re-parse stages, awakenings, wake-snap summary, and hypnogram payload (caller holds ``_lock``)."""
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
        raw_vmrk_path = self.current_session.get("vmrk_path")
        rec_label = self.current_session["label"]
        snap_on = bool(self.target_config.get("snap_to_wake", False))
        snap_tol = float(self.target_config.get("snap_wake_tol_sec", 60.0))
        req_hypno = list(self.target_config.get("hypno_markers") or [])
        lookup_hypno = tuple(req_hypno) if req_hypno else None

        staging_key = build_recording_staging_key(
            raw_path=Path(raw_path) if raw_path is not None else None,
            marker_path=marker_path,
            raw_vmrk_path=raw_vmrk_path,
            rec_label=rec_label,
            fs=self.fs,
            awake_marker=self.target_config["awake_marker"],
            window_min=self.target_config["window_min"],
            event_markers=self.target_config.get("event_markers", []),
            snap_to_wake=snap_on,
            snap_wake_tol_sec=snap_tol,
            hypno_markers=lookup_hypno,
        )
        cached_stage = self.recording_staging_cache.get(staging_key) if staging_key is not None else None
        if cached_stage is not None:
            self.recording_staging_cache.move_to_end(staging_key)
            self.df_markers = cached_stage["df_markers"].copy()
            self.df_stages = cached_stage["df_stages"].copy()
            self.awakenings = cached_stage["awakenings"].copy()
            self.summary_df = cached_stage["summary_df"].copy()
            self.stats_df = cached_stage["stats_df"].copy()
            self.hypno_payload = copy.deepcopy(cached_stage["hypno_payload"])
            self.current_night_labels = list(cached_stage["current_night_labels"])
            self.target_config["hypno_markers"] = list(cached_stage["hypno_markers"])
            self.wake_snap_summary = copy.deepcopy(cached_stage["wake_snap_summary"])
            return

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
        self.wake_snap_summary = build_wake_snap_summary(
            self.awakenings, snap_to_wake=snap_on, snap_tol_sec=snap_tol
        )
        self.current_night_labels, default_hypno = compute_default_hypno_markers(
            self.df_markers,
            self.target_config["awake_marker"],
            self.target_config.get("event_markers", []),
        )
        valid_night_set = set(self.current_night_labels)
        cur_hypno = [m for m in req_hypno if m in valid_night_set]
        if not cur_hypno:
            cur_hypno = default_hypno
        self.target_config["hypno_markers"] = cur_hypno

        self.hypno_payload, self.stats_df = compute_whole_night_hypnogram_payload(
            df_markers=self.df_markers,
            df_stages=self.df_stages,
            current_recording_label=rec_label,
            fs=self.fs,
            window_min=self.target_config["window_min"],
            awake_marker=self.target_config["awake_marker"],
            selected_hypno_markers=cur_hypno,
            raw_vmrk_path=raw_vmrk_path,
            marker_path=marker_path,
            awakenings=self.awakenings,
            snap_to_wake=snap_on,
            meas_date=self.current_meas_date,
            raw_fs=self.raw_sfreq,
        )
        if staging_key is not None:
            self._put_staging_cache_locked(staging_key, {
                "df_markers": self.df_markers.copy(),
                "df_stages": self.df_stages.copy(),
                "awakenings": self.awakenings.copy(),
                "summary_df": self.summary_df.copy(),
                "stats_df": self.stats_df.copy(),
                "hypno_payload": copy.deepcopy(self.hypno_payload),
                "current_night_labels": list(self.current_night_labels),
                "hypno_markers": list(cur_hypno),
                "wake_snap_summary": copy.deepcopy(self.wake_snap_summary),
            })

    def _put_meta_cache_locked(self, meta_key: tuple[Any, ...], entry: dict[str, Any]) -> None:
        """Store fingerprinted channel/header metadata in bounded 128-entry LRU (caller holds ``_lock``)."""
        if meta_key in self.recording_meta_cache:
            self.recording_meta_cache.move_to_end(meta_key)
        self.recording_meta_cache[meta_key] = entry
        while len(self.recording_meta_cache) > 128:
            self.recording_meta_cache.popitem(last=False)

    def _put_staging_cache_locked(self, staging_key: tuple[Any, ...], entry: dict[str, Any]) -> None:
        """Store fingerprinted marker/staging/hypnogram bundle in bounded 128-entry LRU (caller holds ``_lock``)."""
        if staging_key in self.recording_staging_cache:
            self.recording_staging_cache.move_to_end(staging_key)
        self.recording_staging_cache[staging_key] = entry
        while len(self.recording_staging_cache) > 128:
            self.recording_staging_cache.popitem(last=False)

    def _load_recording_metadata_locked(self, recording_key: str, *, skip_recompute: bool = False) -> None:
        """Switch active recording, probe EEG header (fallback ``["M1", "M2"]``), clear downstream caches, and update staging."""
        sess = self.recording_catalog.get(recording_key)
        if sess is None:
            raise FileNotFoundError(f"Recording not found: {recording_key}")
        self.current_recording_id = recording_key
        self.current_session = sess
        self.current_meas_date = None
        self.raw_sfreq = None

        raw_path = sess.get("raw_path") or sess.get("vhdr_path")
        marker_path = sess.get("marker_path")
        meta_key: tuple[Any, ...] | None = None
        try:
            if raw_path is not None and Path(raw_path).is_file():
                meta_key = (
                    build_file_fingerprint(Path(raw_path), include_companion=True),
                    build_file_fingerprint(marker_path) if marker_path is not None else None,
                )
        except OSError:
            meta_key = None

        cached_meta = self.recording_meta_cache.get(meta_key) if meta_key is not None else None
        raw_hdr = None
        ch_names: list[str] = []
        if cached_meta is not None:
            self.recording_meta_cache.move_to_end(meta_key)
            ch_names = list(cached_meta["available_channels"])
            self.raw_sfreq = cached_meta["raw_sfreq"]
            self.current_meas_date = cached_meta["meas_date"]
            det_fs = cached_meta["detected_fs"]
        else:
            if raw_path is not None and Path(raw_path).is_file():
                try:
                    raw_hdr = read_raw_eeg(raw_path, preload=False)
                    ch_names = list(raw_hdr.ch_names)
                    self.raw_sfreq = float(raw_hdr.info["sfreq"]) if raw_hdr.info.get("sfreq") else None
                    m_dt = raw_hdr.info.get("meas_date")
                    if isinstance(m_dt, datetime.datetime):
                        self.current_meas_date = m_dt
                except Exception:
                    ch_names = ["M1", "M2"]
            else:
                ch_names = ["M1", "M2"]

            det_fs = detect_marker_fs(marker_path)
            if det_fs is None:
                det_fs = detect_raw_fs(raw_path, raw_hdr=raw_hdr)
            if meta_key is not None and raw_hdr is not None:
                self._put_meta_cache_locked(meta_key, {
                    "available_channels": list(ch_names),
                    "raw_sfreq": self.raw_sfreq,
                    "meas_date": self.current_meas_date,
                    "detected_fs": det_fs,
                })

        if raw_hdr is not None or cached_meta is not None:
            sess["n_channels"] = len(ch_names)
        if det_fs is not None:
            sess["detected_fs"] = det_fs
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

        self.target_config["hypno_markers"] = []
        self.rem_config["eog_ch1"] = "AUTO"
        self.rem_config["eog_ch2"] = "AUTO"
        self.physiology_config = {"ecg_ch": "AUTO", "emg_ch": "AUTO", "resp_ch": "AUTO"}
        self._clear_downstream_analysis_locked()
        if not skip_recompute:
            self._recompute_stages_and_hypno_locked(raw_hdr=raw_hdr)

    def _serialize_session_overview_locked(self) -> dict[str, Any]:
        """Build JSON-safe session overview dict (includes legacy ``vhdr_name``/``has_vhdr`` aliases; caller holds ``_lock``)."""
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
        """Extract stage blocks and markers for 0-based ``segment_idx`` over ``total_dur_min`` (min; caller holds ``_lock``)."""
        return extract_window_stages_and_markers(
            awakenings=self.awakenings,
            df_stages=self.df_stages,
            df_markers=self.df_markers,
            segment_idx=segment_idx,
            total_dur_min=total_dur_min,
            fs=self.fs,
            awake_marker=str(self.target_config.get("awake_marker", "")),
            event_markers=list(self.target_config.get("event_markers", [])),
        )

    def _compute_epoch_bundle_locked(self, segment_idx: int, epoch_len: float) -> None:
        """Slice 0-based ``segment_idx`` into ``epoch_len`` (s) epochs, compute ``uV**2/Hz`` Welch PSD, and reset downstream defaults."""
        if not self.preprocessed_segments:
            self.active_segment_idx = None
            self.epoch_cache_bundle = None
            return
        idx = max(0, min(int(segment_idx), len(self.preprocessed_segments) - 1))
        self.active_segment_idx = idx
        self.epoch_len = float(epoch_len)

        seg = self.preprocessed_segments[idx]
        sfreq = float(seg.info["sfreq"])
        ep_key = round(self.epoch_len, 3)
        ep_samps = int(round(self.epoch_len * sfreq))
        n_times = int(seg.n_times)
        n_ep_expected = (n_times // ep_samps) if ep_samps >= 2 else 0
        eeg_picks = mne.pick_types(seg.info, eeg=True)
        emg_picks = np.array(
            [
                p
                for p in mne.pick_types(seg.info, emg=True)
                if not _is_leg_emg_channel(seg.ch_names[p])
            ],
            dtype=int,
        )
        cached_m = self.all_awakenings_metric_cache.get((idx, ep_key))
        if (
            cached_m is not None
            and cached_m[0].shape == (n_ep_expected, len(eeg_picks))
            and cached_m[2].shape == (n_ep_expected, len(emg_picks))
        ):
            eeg_ptp, eeg_step, emg_ptp, _ = cached_m
            n_used = n_ep_expected * ep_samps
            if n_ep_expected > 0 and len(eeg_picks) > 0:
                raw_data = getattr(seg, "_data", None)
                if raw_data is None:
                    raw_data = seg.get_data()
                eeg_ep = np.ascontiguousarray(
                    raw_data[eeg_picks, :n_used].reshape(len(eeg_picks), n_ep_expected, ep_samps).transpose(1, 0, 2)
                )
            else:
                eeg_ep = np.empty((n_ep_expected, 0, ep_samps), dtype=np.float64)
        else:
            eeg_ep, eeg_ptp, eeg_step, emg_ptp, eeg_picks, emg_picks, ep_samps = extract_epoch_metrics(
                seg, self.epoch_len
            )
            self.all_awakenings_metric_cache[(idx, ep_key)] = (eeg_ptp, eeg_step, emg_ptp, sfreq)
        eeg_names = [seg.ch_names[p] for p in eeg_picks]
        emg_names = [seg.ch_names[p] for p in emg_picks]
        n_ep = int(eeg_ptp.shape[0])
        eeg_info = mne.pick_info(seg.info, eeg_picks) if len(eeg_picks) > 0 else None

        freqs = np.empty(0, dtype=np.float64)
        all_ep_psd_uv = None
        if n_ep > 0 and len(eeg_picks) > 0:
            h_val = float(self.preprocess_config.get("h_freq") or 45.0)
            max_f = min(45.0, h_val)
            welch_samps = min(int(round(4.0 * sfreq)), ep_samps)
            # Zero overlap when Welch segment spans the full epoch (single window); otherwise 50% overlap.
            overlap_samps = int(welch_samps * 0.50) if welch_samps < ep_samps else 0
            freqs, psd_v2 = compute_welch_psd_mt(
                eeg_ep, sfreq, nperseg=welch_samps, noverlap=overlap_samps, fmin=0.5, fmax=max_f
            )
            # Convert MNE V^2/Hz PSD density to uV^2/Hz.
            all_ep_psd_uv = psd_v2 * 1e12

        self.epoch_cache_bundle = {
            "eeg_ep": eeg_ep,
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

        win_min = round(self.epoch_cache_bundle["total_dur_min"], 2) or float(self.target_config["window_min"])
        default_slider = round(-win_min / 2.0, 1)
        _, win_mk = self._get_window_stages_and_markers_locked(idx, win_min)
        win_markers_summary: list[dict[str, Any]] = []
        for wm in win_mk:
            rel_m = float(wm["time_min"])
            win_markers_summary.append({"name": wm["desc"], "time_min": round(rel_m, 2)})
            if wm.get("is_exp"):
                default_slider = round(float(np.clip(rel_m, -win_min, 0.0)), 1)
        self.topo_config["slider_min"] = default_slider
        self.topo_config["win_markers"] = win_markers_summary
        self._invalidate_topo_precomp_locked()

    def _compute_all_awakenings_summary_locked(self) -> list[dict[str, Any]]:
        """Compute clean/rejected counts across all awakenings, cached by ``(idx, round(ep_len, 3))`` (caller holds ``_lock``)."""
        if not self.preprocessed_segments:
            return []
        ep_len = float(self.epoch_len)
        ep_key = round(ep_len, 3)
        art_cfg = normalize_artifact_config(self.artifact_config)
        flat_uv = art_cfg["flat_uv"]
        ptp_uv = art_cfg["ptp_uv"]
        step_uv_ms = art_cfg["step_uv_ms"]
        emg_uv = art_cfg["emg_uv"]

        items: list[dict[str, Any]] = []
        for idx, seg in enumerate(self.preprocessed_segments):
            ck = (idx, ep_key)
            cached = self.all_awakenings_metric_cache.get(ck)
            if cached is None:
                _, eeg_ptp, eeg_step, emg_ptp, _, _, _ = extract_epoch_metrics(
                    seg, ep_len, return_epochs=False
                )
                sf = float(seg.info["sfreq"])
                cached = (eeg_ptp, eeg_step, emg_ptp, sf)
                self.all_awakenings_metric_cache[ck] = cached
            eeg_ptp, eeg_step, emg_ptp, sf = cached
            valid_idx, rej_mask, _, _, _, _ = evaluate_artifact_masks(
                eeg_ptp,
                eeg_step,
                emg_ptp,
                sf,
                flat_uv,
                ptp_uv,
                step_uv_ms,
                emg_uv,
                flat_enabled=art_cfg["flat_enabled"],
                ptp_enabled=art_cfg["ptp_enabled"],
                step_enabled=art_cfg["step_enabled"],
                emg_enabled=art_cfg["emg_enabled"],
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
        """Run 4-criterion artifact rejection on active epochs, rebuild ``clean_psd_bundle``, and reset feature tables (caller holds ``_lock``)."""
        bundle = self.epoch_cache_bundle
        if bundle is None:
            self.clean_psd_bundle = None
            self.rejected_intervals = []
            self._hot_zone_cache_key = None
            self._hot_zone_cache = None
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

        art_cfg = normalize_artifact_config(self.artifact_config)
        valid_idx, rej_mask, drop_counts, chan_fail_counts, emg_fail_counts, criterion_chan_counts = evaluate_artifact_masks(
            eeg_ptp=eeg_ptp,
            eeg_step=eeg_step,
            emg_ptp=emg_ptp,
            sfreq=sfreq,
            flat_uv=art_cfg["flat_uv"],
            ptp_uv=art_cfg["ptp_uv"],
            step_uv_ms=art_cfg["step_uv_ms"],
            emg_uv=art_cfg["emg_uv"],
            flat_enabled=art_cfg["flat_enabled"],
            ptp_enabled=art_cfg["ptp_enabled"],
            step_enabled=art_cfg["step_enabled"],
            emg_enabled=art_cfg["emg_enabled"],
        )

        rejected_intervals: list[tuple[float, float]] = []
        # Map 0-based epoch indices onto negative minutes relative to awakening (0.0).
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

        flat_v = art_cfg["flat_uv"]
        ptp_v = art_cfg["ptp_uv"]
        step_v = art_cfg["step_uv_ms"]
        emg_v = art_cfg["emg_uv"]
        flat_on = art_cfg["flat_enabled"]
        ptp_on = art_cfg["ptp_enabled"]
        step_on = art_cfg["step_enabled"]
        emg_on = art_cfg["emg_enabled"]
        disabled_names = [
            dis_lbl
            for _, en_k, _, _, dis_lbl, _ in ARTIFACT_CRITERIA_SPECS
            if not art_cfg[en_k]
        ]
        n_enabled = 4 - len(disabled_names)
        if n_enabled == 4:
            retained_reason = "Passed all 4 artifact checks across all EEG & EMG channels."
        elif n_enabled == 0:
            retained_reason = "All artifact rejection criteria are disabled — all epochs retained."
        else:
            retained_reason = f"Passed {n_enabled} active artifact check(s) ({', '.join(disabled_names)} disabled)."
        artifact_breakdown: dict[str, dict[str, Any]] = {
            "Retained (Clean)": {
                "count": int(drop_counts.get("Retained (Clean)", 0)),
                "pct": round(100.0 * int(drop_counts.get("Retained (Clean)", 0)) / max(1, n_ep), 1),
                "reason": retained_reason,
                "channels": [],
                "enabled": True,
            },
            "Min Amplitude (Flatline)": {
                "count": int(drop_counts.get("Min Amplitude (Flatline)", 0)),
                "pct": round(100.0 * int(drop_counts.get("Min Amplitude (Flatline)", 0)) / max(1, n_ep), 1),
                "reason": (
                    f"EEG peak-to-peak < {flat_v:g} µV (flat or detached electrode)."
                    if flat_on else "Disabled for this recording (criterion skipped)."
                ),
                "channels": _top_criterion_channels(eeg_names, criterion_chan_counts.get("Min Amplitude (Flatline)")),
                "enabled": flat_on,
            },
            "Max Amplitude (PTP)": {
                "count": int(drop_counts.get("Max Amplitude (PTP)", 0)),
                "pct": round(100.0 * int(drop_counts.get("Max Amplitude (PTP)", 0)) / max(1, n_ep), 1),
                "reason": (
                    f"EEG peak-to-peak > {ptp_v:g} µV (gross movement / pop artifact)."
                    if ptp_on else "Disabled for this recording (criterion skipped)."
                ),
                "channels": _top_criterion_channels(eeg_names, criterion_chan_counts.get("Max Amplitude (PTP)")),
                "enabled": ptp_on,
            },
            "Voltage Step": {
                "count": int(drop_counts.get("Voltage Step", 0)),
                "pct": round(100.0 * int(drop_counts.get("Voltage Step", 0)) / max(1, n_ep), 1),
                "reason": (
                    f"EEG sample-to-sample jump > {step_v:g} µV/ms (sharp transient)."
                    if step_on else "Disabled for this recording (criterion skipped)."
                ),
                "channels": _top_criterion_channels(eeg_names, criterion_chan_counts.get("Voltage Step")),
                "enabled": step_on,
            },
            "EMG Activity": {
                "count": int(drop_counts.get("EMG Activity", 0)),
                "pct": round(100.0 * int(drop_counts.get("EMG Activity", 0)) / max(1, n_ep), 1),
                "reason": (
                    "Disabled for this recording (criterion skipped)."
                    if not emg_on else (
                        f"High-frequency EMG peak-to-peak > {emg_v:g} µV (muscle activity / arousal)."
                        if emg_names else "No EMG channels detected in recording."
                    )
                ),
                "channels": _top_criterion_channels(emg_names, criterion_chan_counts.get("EMG Activity")),
                "enabled": emg_on,
            },
        }

        self._invalidate_topo_precomp_locked()
        self._hot_zone_cache_key = None
        self._hot_zone_cache = None
        self.aperiodic_df = pd.DataFrame()
        self.trajectory_df = pd.DataFrame()
        self.micro_df = pd.DataFrame()
        self.coupling_df = pd.DataFrame()
        self.asymmetry_df = pd.DataFrame()
        self.rem_events_df = pd.DataFrame()
        self.rem_summary_df = pd.DataFrame()
        self.complexity_df = pd.DataFrame()
        self.wpli_pairs_df = pd.DataFrame()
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
            "psd_before": psd_before,
            "psd_after": psd_after,
            "total_dur_min": round(total_dur_min, 4),
            "eeg_channels": eeg_names,
            "artifact_config": art_cfg,
        })
        return self.last_artifact_payload

    def _compute_spectral_locked(self) -> dict[str, Any]:
        """Resolve bands against ``h_freq``, compute ``bp_df`` and clean PSD curve (caller holds ``_lock``)."""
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
        """Return full thread-safe UI bootstrap state (overview, configs, batch/study/drill-down flags)."""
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
            if self.drilldown_recording_key and self.study_global_snapshot is not None:
                g_art_snap = normalize_artifact_config(self.study_global_snapshot.get("artifact_config"))
                state["drilldown_global_artifact_config"] = {
                    **g_art_snap,
                    "epoch_len": float(self.study_global_snapshot.get("epoch_len", 4.0)),
                }
            else:
                state["drilldown_global_artifact_config"] = None
            state["has_study_results"] = bool(self.study_results)
            state["study_qc_config"] = dict(self.study_qc_config)
            state["auto_scan_saved"] = bool(self._auto_scan_saved and not self.scanned)
            state["active_scan_job_id"] = self._get_running_scan_job_id_locked()
            return state

    @staticmethod
    def _resolve_scan_paths(data_dir: str, markers_dir: str) -> tuple[Path, Path, tuple[str, str]]:
        """Normalize raw/marker directory strings and return ``(raw_path, marker_path, scan_key)``."""
        raw_path = _normalize_user_path(data_dir, fallback=".")
        m_str = str(markers_dir or "").strip()
        marker_path = _normalize_user_path(m_str, fallback=str(raw_path)) if m_str else raw_path
        scan_key = (_norm_fs_path(raw_path), _norm_fs_path(marker_path))
        return raw_path, marker_path, scan_key

    def _get_running_scan_job_id_locked(self) -> str | None:
        """Return active running scan ``job_id`` or clear stale state (caller holds ``_lock``)."""
        jid = self._active_scan_job_id
        if jid is None:
            return None
        with self._jobs_lock:
            is_running = (self.jobs.get(jid) or {}).get("status") == "running"
        if is_running:
            return jid
        self._active_scan_job_id = None
        self._active_scan_paths_key = None
        return None

    def _run_scan_core(
        self,
        raw_path: Path,
        marker_path: Path,
        scan_key: tuple[str, str],
        *,
        persist: bool = True,
        auto_boot: bool = False,
        progress_cb: Callable[[int, str], None] | None = None,
        my_seq: int | None = None,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any] | None:
        """Execute directory scan, marker indexing, and first-recording load unlocked; return overview or ``None`` if cancelled/superseded."""
        last_pct = 0

        def _is_cancelled() -> bool:
            return (cancel_event is not None and cancel_event.is_set()) or (
                my_seq is not None and self._scan_job_seq != my_seq
            )

        def _emit(pct: int, msg: str) -> None:
            nonlocal last_pct
            if progress_cb is None or _is_cancelled():
                return
            clamped = max(last_pct, min(99, int(pct)))
            last_pct = clamped
            progress_cb(clamped, msg)

        if _is_cancelled():
            return None

        if auto_boot and not (raw_path.is_dir() and marker_path.is_dir()):
            with self._lock:
                if _is_cancelled():
                    return None
                self._auto_scan_saved = False
                return self._serialize_session_overview_locked()

        _emit(3, "Scanning raw EEG folders...")

        def _on_walk_progress(ev: dict[str, Any]) -> None:
            if _is_cancelled():
                return
            phase = ev.get("phase")
            if phase == "walk_raw":
                dirs = int(ev.get("dirs") or 0)
                files = int(ev.get("files") or 0)
                pct = 4 + int(14 * (1.0 - 1.0 / (1.0 + dirs / 12.0)))
                _emit(pct, f"Scanning raw EEG folders ({dirs} folder(s), {files} EEG file(s))...")
            elif phase == "walk_markers":
                dirs = int(ev.get("dirs") or 0)
                files = int(ev.get("files") or 0)
                pct = 18 + int(12 * (1.0 - 1.0 / (1.0 + dirs / 12.0)))
                _emit(pct, f"Scanning marker folders ({dirs} folder(s), {files} marker file(s))...")
            elif phase == "classify_markers":
                done_c = int(ev.get("done") or 0)
                tot_c = max(1, int(ev.get("total") or 1))
                name = str(ev.get("name") or "")
                pct = 30 + int(round(8.0 * done_c / tot_c))
                _emit(pct, f"Inspecting marker files ({done_c}/{tot_c}): {name}...")
            elif phase == "pairing":
                tot_r = int(ev.get("total") or 0)
                _emit(39, f"Matched {tot_r} recording(s)...")

        catalog = scan_sessions(
            raw_path,
            marker_path,
            progress_cb=_on_walk_progress if progress_cb is not None else None,
            cancel_check=_is_cancelled,
        )
        if _is_cancelled():
            return None

        sess_vals = list(catalog.values())
        unique_labels: set[str] = set()
        total_recs = len(sess_vals)

        def _scan_one(sess: dict[str, Any]) -> tuple[dict[str, Any], float | int | None, dict[str, int], bool]:
            if _is_cancelled():
                return sess, None, {}, False
            rp = sess.get("raw_path") or sess.get("vhdr_path")
            has_raw = bool(rp is not None and Path(rp).is_file())
            if _is_cancelled():
                return sess, None, {}, False
            fs_val, counts = scan_marker_label_counts_fast(
                sess.get("marker_path"),
                raw_path=rp,
                vmrk_path=sess.get("vmrk_path"),
            )
            return sess, fs_val, counts, has_raw

        def _record_scanned(sess: dict[str, Any], fs_val: float | int | None, counts: dict[str, int], has_raw: bool) -> None:
            sess["detected_fs"] = fs_val
            sess["label_counts"] = dict(counts)
            sess["n_markers"] = len(counts)
            sess["has_raw"] = has_raw
            unique_labels.update(counts.keys())

        if total_recs >= 4:
            done_cnt = 0
            last_idx_emit = 0.0
            cancelled_exec = False
            ex = ThreadPoolExecutor(max_workers=min(8, total_recs))
            try:
                futs = [ex.submit(_scan_one, s) for s in sess_vals]
                for fut in as_completed(futs):
                    if _is_cancelled():
                        cancelled_exec = True
                        return None
                    s_obj, fs_val, counts, has_raw = fut.result()
                    if _is_cancelled():
                        cancelled_exec = True
                        return None
                    _record_scanned(s_obj, fs_val, counts, has_raw)
                    done_cnt += 1
                    if progress_cb is not None:
                        now = time.monotonic()
                        if done_cnt == 1 or done_cnt == total_recs or (now - last_idx_emit) >= 0.08:
                            last_idx_emit = now
                            pct = 40 + int(round(50.0 * done_cnt / max(1, total_recs)))
                            lbl = str(s_obj.get("label") or s_obj.get("id") or "")
                            _emit(pct, f"Indexing recordings ({done_cnt}/{total_recs}): {lbl}...")
            finally:
                ex.shutdown(wait=not cancelled_exec, cancel_futures=cancelled_exec)
        else:
            last_idx_emit = 0.0
            for i_s, sess in enumerate(sess_vals, 1):
                if _is_cancelled():
                    return None
                s_obj, fs_val, counts, has_raw = _scan_one(sess)
                if _is_cancelled():
                    return None
                _record_scanned(s_obj, fs_val, counts, has_raw)
                if progress_cb is not None:
                    now = time.monotonic()
                    if i_s == 1 or i_s == total_recs or (now - last_idx_emit) >= 0.08:
                        last_idx_emit = now
                        pct = 40 + int(round(50.0 * i_s / max(1, total_recs)))
                        lbl = str(s_obj.get("label") or s_obj.get("id") or "")
                        _emit(pct, f"Indexing recordings ({i_s}/{total_recs}): {lbl}...")

        if _is_cancelled():
            return None

        unique_labels.discard("")
        sorted_labels = sorted(unique_labels)

        if catalog:
            first_sess = next(iter(catalog.values()))
            first_lbl = str(first_sess.get("label") or first_sess.get("id") or "")
            _emit(92, f"Loading first recording: {first_lbl}...")
        else:
            _emit(92, "Finalizing scan...")

        with self._lock:
            if _is_cancelled():
                return None
            if persist and raw_path.is_dir():
                set_prefs(
                    "preawakening",
                    {"data_dir": str(raw_path), "markers_dir": str(marker_path)},
                )
            self.data_dir = str(raw_path)
            self.markers_dir = str(marker_path)
            self.scanned = True
            self._scanned_paths_key = scan_key
            self._auto_scan_saved = False
            self.recording_catalog = catalog
            self.all_unique_labels = sorted_labels
            self.raw_segment_cache.clear()
            self.preprocess_cache.clear()
            self.study_flagged_prep_cache.clear()
            self.recording_meta_cache.clear()
            self.recording_staging_cache.clear()
            self._clear_downstream_analysis_locked()
            self._clear_study_module_cache_locked()
            self.study_results = {}
            self.study_selected_keys = []
            self.study_overrides = {}
            self.study_global_snapshot = None
            self.drilldown_recording_key = None
            self.pending_drilldown_state = None
            self.drilldown_entry_settings = None
            self.drilldown_entry_overrides = None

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

    def scan_directories(
        self,
        data_dir: str,
        markers_dir: str,
        persist: bool = True,
        auto_boot: bool = False,
        force: bool = True,
    ) -> dict[str, Any]:
        """Normalize ``data_dir``/``markers_dir`` unlocked, reset session & study state, load first recording, and return overview."""
        raw_path, marker_path, scan_key = self._resolve_scan_paths(data_dir, markers_dir)
        with self._lock:
            if not force and self.scanned and self._scanned_paths_key == scan_key:
                return self._serialize_session_overview_locked()
            prev_id = self._active_scan_job_id
            if prev_id:
                prev_ev = self._scan_cancel_events.get(prev_id)
                if prev_ev is not None:
                    prev_ev.set()
                self._mark_job_cancelled_if_running(prev_id, "Scan superseded by a newer scan.")
                self._active_scan_job_id = None
                self._active_scan_paths_key = None
            self._scan_job_seq += 1
            my_seq = self._scan_job_seq

        ov = self._run_scan_core(
            raw_path,
            marker_path,
            scan_key,
            persist=persist,
            auto_boot=auto_boot,
            progress_cb=None,
            my_seq=my_seq,
        )
        if ov is not None:
            return ov
        with self._lock:
            return self._serialize_session_overview_locked()

    def start_scan_job(
        self,
        data_dir: str,
        markers_dir: str,
        persist: bool = True,
        auto_boot: bool = False,
        force: bool = True,
        scan_id: str | None = None,
    ) -> dict[str, Any]:
        """Reuse matching scanned folders when ``force=False``, join active scan, or launch background scan job."""
        raw_path, marker_path, scan_key = self._resolve_scan_paths(data_dir, markers_dir)
        clean_id = (str(scan_id).strip()[:64] if scan_id else "") or None
        with self._lock:
            if clean_id and clean_id in self._cancelled_scan_ids:
                return {
                    "reused": False,
                    "joined": False,
                    "cancelled": True,
                    "job_id": clean_id,
                    "overview": None,
                }
            if not force:
                if self.scanned and self._scanned_paths_key == scan_key:
                    return {
                        "reused": True,
                        "joined": False,
                        "job_id": None,
                        "overview": self._serialize_session_overview_locked(),
                    }
                running_id = self._get_running_scan_job_id_locked()
                if running_id is not None and self._active_scan_paths_key == scan_key:
                    return {
                        "reused": False,
                        "joined": True,
                        "job_id": running_id,
                        "overview": None,
                    }

            prev_id = self._active_scan_job_id
            if prev_id:
                prev_ev = self._scan_cancel_events.get(prev_id)
                if prev_ev is not None:
                    prev_ev.set()
                self._mark_job_cancelled_if_running(prev_id, "Scan superseded by a newer scan.")

            self._scan_job_seq += 1
            my_seq = self._scan_job_seq
            job_id = self._create_job("scan", "Scanning Study Folders", job_id=clean_id)
            cancel_ev = threading.Event()
            self._scan_cancel_events[job_id] = cancel_ev
            self._active_scan_job_id = job_id
            self._active_scan_paths_key = scan_key

        def _worker() -> None:
            try:
                ov = self._run_scan_core(
                    raw_path,
                    marker_path,
                    scan_key,
                    persist=persist,
                    auto_boot=auto_boot,
                    progress_cb=lambda pct, msg: self._update_job(job_id, pct=pct, subtitle=msg),
                    my_seq=my_seq,
                    cancel_event=cancel_ev,
                )
                if ov is None:
                    with self._lock:
                        if self._active_scan_job_id == job_id:
                            self._active_scan_job_id = None
                            self._active_scan_paths_key = None
                    cancel_msg = "Scan cancelled." if cancel_ev.is_set() else "Scan superseded by a newer scan."
                    self._mark_job_cancelled_if_running(job_id, cancel_msg)
                    return

                with self._lock:
                    if cancel_ev.is_set() or self._scan_job_seq != my_seq:
                        if self._active_scan_job_id == job_id:
                            self._active_scan_job_id = None
                            self._active_scan_paths_key = None
                        self._mark_job_cancelled_if_running(
                            job_id,
                            "Scan cancelled." if cancel_ev.is_set() else "Scan superseded by a newer scan.",
                        )
                        return
                    self._scan_job_results[job_id] = ov
                    while len(self._scan_job_results) > 5:
                        oldest_id = next(iter(self._scan_job_results))
                        self._scan_job_results.pop(oldest_id, None)
                    if self._active_scan_job_id == job_id:
                        self._active_scan_job_id = None
                        self._active_scan_paths_key = None

                done_sub = (
                    f"Found {ov.get('n_recordings', 0)} recording(s) ({ov.get('n_paired', 0)} paired with raw EEG)."
                    if ov.get("scanned")
                    else "Ready to scan."
                )
                self._update_job(job_id, pct=100, status="done", subtitle=done_sub)
            except Exception as exc:
                with self._lock:
                    if self._active_scan_job_id == job_id:
                        self._active_scan_job_id = None
                        self._active_scan_paths_key = None
                    cancelled = cancel_ev.is_set() or self._scan_job_seq != my_seq
                if cancelled:
                    cancel_msg = "Scan cancelled." if cancel_ev.is_set() else "Scan superseded by a newer scan."
                    self._mark_job_cancelled_if_running(job_id, cancel_msg)
                else:
                    self._update_job(job_id, status="error", error=str(exc), subtitle=f"Scan failed: {exc}")
            finally:
                with self._lock:
                    self._scan_cancel_events.pop(job_id, None)

        threading.Thread(target=_worker, daemon=True).start()
        return {
            "reused": False,
            "joined": False,
            "job_id": job_id,
            "overview": None,
        }

    def cancel_scan_job(self, job_id: str | None = None) -> dict[str, Any]:
        """Signal cooperative cancellation for an active or in-flight directory scan job."""
        with self._lock:
            target_id = (str(job_id).strip()[:64] if job_id else "") or self._active_scan_job_id
            if not target_id:
                return {"cancelled": False, "scan_id": None, "job_id": None}
            self._cancelled_scan_ids[target_id] = None
            while len(self._cancelled_scan_ids) > 64:
                self._cancelled_scan_ids.popitem(last=False)
            ev = self._scan_cancel_events.get(target_id)
            if ev is not None:
                ev.set()
            if self._active_scan_job_id == target_id:
                self._scan_job_seq += 1
                self._active_scan_job_id = None
                self._active_scan_paths_key = None
            self._scan_job_results.pop(target_id, None)
            self._mark_job_cancelled_if_running(target_id, "Scan cancelled.")
            return {"cancelled": True, "scan_id": target_id, "job_id": target_id}

    def get_scan_result(self, job_id: str | None = None) -> dict[str, Any]:
        """Return serialized scan overview for ``job_id`` or current session state under ``_lock``."""
        with self._lock:
            if job_id:
                if job_id in self._cancelled_scan_ids:
                    raise ValueError("Scan was cancelled.")
                job = self.get_job_status(job_id)
                if job is not None and job.get("status") == "cancelled":
                    raise ValueError("Scan was cancelled.")
                if job_id in self._scan_job_results:
                    return self._scan_job_results[job_id]
            return self._serialize_session_overview_locked()

    def select_recording(self, recording_key: str) -> dict[str, Any]:
        """Switch active recording by ``recording_key`` and return updated overview (raises ``FileNotFoundError`` if absent)."""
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
        """Update awakening marker, ``window_min`` (>= 0.5 min), ``fs`` (>= 1 Hz), events, and wake-snap; mark stale if window changed."""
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
        """Filter hypnogram overlay markers to current night labels and rebuild hypnogram payload."""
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
                    raw_fs=self.raw_sfreq,
                )
            return sanitize_json_value({
                "hypnogram": self.hypno_payload,
                "hypno_markers": self.target_config["hypno_markers"],
            })

    def sync_preprocess_config(self, cfg: dict[str, Any]) -> dict[str, Any]:
        """Sync UI preprocessing settings without running DSP, normalizing Hz cutoffs and setting ``preprocessed_stale`` on change."""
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

    def _lookup_preprocessed_cache_locked(self, prep_key: tuple[Any, ...] | None) -> dict[str, Any] | None:
        """Check recent LRU cache first, then flagged/overridden pool without duplicating entries (caller holds ``_lock``)."""
        if prep_key is None:
            return None
        hit = self.preprocess_cache.get(prep_key)
        if hit is not None:
            return hit
        return self.study_flagged_prep_cache.get(prep_key)

    def _study_prep_cache_get(self, prep_key: tuple[Any, ...]) -> dict[str, Any] | None:
        """Thread-safe lookup of preprocessed segments across bounded in-memory LRU pools."""
        with self._lock:
            return self._lookup_preprocessed_cache_locked(prep_key)

    def _study_prep_cache_put(
        self,
        prep_key: tuple[Any, ...],
        prep_res: dict[str, Any],
        rec_status: str,
        has_overrides: bool = False,
    ) -> None:
        """Store preprocessed segments in disjoint LRU pools, preserving flagged/overridden nights for drill-down."""
        with self._lock:
            if rec_status == "flagged" or has_overrides:
                self.study_flagged_prep_cache.put(prep_key, prep_res)
                self.preprocess_cache.pop(prep_key)
            elif prep_key not in self.study_flagged_prep_cache:
                self.preprocess_cache.put(prep_key, prep_res)

    def _study_staging_cache_get(self, staging_key: tuple[Any, ...]) -> dict[str, Any] | None:
        """Thread-safe lookup of fingerprinted marker/staging/hypnogram bundle."""
        with self._lock:
            entry = self.recording_staging_cache.get(staging_key)
            if entry is None:
                return None
            self.recording_staging_cache.move_to_end(staging_key)
            meta_k = entry.get("_meta_key")
            avail_chs = entry.get("_available_channels")
            if meta_k is None or avail_chs is None:
                return None
            return {
                "available_channels": list(avail_chs),
                "df_markers": entry["df_markers"].copy(),
                "df_stages": entry["df_stages"].copy(),
                "awakenings": entry["awakenings"].copy(),
                "summary_df": entry["summary_df"].copy(),
                "stats_df": entry["stats_df"].copy(),
            }

    def _study_staging_cache_put(self, staging_key: tuple[Any, ...], bundle: dict[str, Any]) -> None:
        """Thread-safe insertion into fingerprinted ``recording_meta_cache`` and ``recording_staging_cache``."""
        with self._lock:
            raw_p = bundle.get("raw_path")
            marker_p = bundle.get("marker_path")
            meta_k: tuple[Any, ...] | None = None
            try:
                if raw_p is not None:
                    meta_k = (
                        build_file_fingerprint(Path(raw_p), include_companion=True),
                        build_file_fingerprint(marker_p) if marker_p is not None else None,
                    )
            except OSError:
                meta_k = None
            if meta_k is not None:
                self._put_meta_cache_locked(meta_k, {
                    "available_channels": list(bundle["available_channels"]),
                    "raw_sfreq": bundle.get("raw_sfreq"),
                    "meas_date": bundle.get("meas_date"),
                    "detected_fs": bundle.get("detected_fs"),
                })
            self._put_staging_cache_locked(staging_key, {
                "_meta_key": meta_k,
                "_available_channels": list(bundle["available_channels"]),
                "df_markers": bundle["df_markers"].copy(),
                "df_stages": bundle["df_stages"].copy(),
                "awakenings": bundle["awakenings"].copy(),
                "summary_df": bundle["summary_df"].copy(),
                "stats_df": bundle["stats_df"].copy(),
                "hypno_payload": copy.deepcopy(bundle.get("hypno_payload")),
                "current_night_labels": list(bundle.get("current_night_labels") or ()),
                "hypno_markers": list(bundle.get("hypno_markers") or ()),
                "wake_snap_summary": copy.deepcopy(bundle.get("wake_snap_summary") or {}),
            })

    def _build_current_prep_cache_key_locked(self, snap_cfg: dict[str, Any] | None = None) -> tuple[Any, ...] | None:
        """Build strict preprocessing cache key for ``current_session`` and active settings (caller holds ``_lock``)."""
        if self.current_session is None:
            return None
        raw_path = self.current_session.get("raw_path") or self.current_session.get("vhdr_path")
        if raw_path is None:
            return None
        cfg = snap_cfg or self.preprocess_config
        return build_preprocess_cache_key(
            raw_path=Path(raw_path),
            marker_path=self.current_session.get("marker_path"),
            raw_vmrk_path=self.current_session.get("vmrk_path"),
            ch_names=self.available_channels,
            awake_marker=str(self.target_config.get("awake_marker") or ""),
            window_min=float(self.target_config.get("window_min", 10.0)),
            marker_fs=float(self.fs),
            snap_to_wake=bool(self.target_config.get("snap_to_wake", False)),
            snap_wake_tol_sec=float(self.target_config.get("snap_wake_tol_sec", 60.0)),
            awakenings=self.awakenings,
            bad_channels=list(cfg.get("bad_channels", [])),
            interp_channels=list(cfg.get("interp_channels", [])),
            ref_channels=list(cfg.get("ref_channels", [])),
            fallback_default_refs=False,
            l_freq=cfg.get("l_freq", 0.3),
            h_freq=cfg.get("h_freq", 45.0),
            notch_freq=cfg.get("notch_freq", 50.0),
            disabled_artifact_criteria=get_disabled_artifact_criteria(self.artifact_config),
        )

    def _apply_preprocessed_result_locked(
        self,
        prep_res: dict[str, Any],
        *,
        snap_win_min: float,
        snap_cfg: dict[str, Any],
        snap_rec_label: str,
        cache_hit: bool,
    ) -> None:
        """Commit preprocessed segments, reset downstream caches, and evaluate initial epoch/spectral state (caller holds ``_lock``)."""
        segments = list(prep_res["segments"])
        self.preprocessed_segments = segments
        self.all_awakenings_metric_cache.clear()
        for ep_k, metrics_list in (prep_res.get("epoch_metrics_by_len") or {}).items():
            if len(metrics_list) == len(segments):
                r_k = round(float(ep_k), 3)
                for aw_i, m_tup in enumerate(metrics_list):
                    self.all_awakenings_metric_cache[(aw_i, r_k)] = m_tup
        self.within_subject_cache = None
        self.within_subject_cache_key = None
        self.preprocessed_stale = False
        self.filter_val_psd = prep_res.get("val_psd")
        pend = self.pending_drilldown_state
        self.pending_drilldown_state = None
        target_seg = 0
        if pend and pend.get("segment_idx") is not None and segments:
            target_seg = max(0, min(int(pend["segment_idx"]), len(segments) - 1))
        self.preprocess_meta = {
            "n_segments": len(segments),
            "window_min": snap_win_min,
            "raw_sfreq": prep_res["raw_sfreq"],
            "raw_offset_sec": round(float(prep_res["raw_offset_sec"]), 2),
            "excluded_channels": list(prep_res.get("bads_dropped") or ()),
            "interpolated_channels": list(prep_res.get("valid_interp_chs") or ()),
            "interp_notices": list(prep_res.get("interp_notices") or ()),
            "ref_channels": list(prep_res.get("ref_channels") or ()),
            "l_freq": snap_cfg["l_freq"],
            "h_freq": snap_cfg["h_freq"],
            "notch_freq": snap_cfg["notch_freq"],
            "cache_hit": bool(cache_hit),
            "recording_label": snap_rec_label,
        }
        self.master_export_df = pd.DataFrame()
        self.batch_sheets = {}
        self._compute_epoch_bundle_locked(target_seg, self.epoch_len)
        self._evaluate_artifacts_locked()
        self._compute_spectral_locked()

    def start_preprocess_job(self, cfg: dict[str, Any]) -> str:
        """Reuse strictly keyed LRU preprocessed segments or spawn background preprocessing worker; returns ``job_id``."""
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
            l_freq, h_freq, notch_freq = normalize_filter_freqs(
                cfg.get("l_freq", self.preprocess_config["l_freq"]),
                cfg.get("h_freq", self.preprocess_config["h_freq"]),
                cfg.get("notch_freq", self.preprocess_config["notch_freq"]),
            )

            self.preprocess_config = {
                "ref_channels": ref_channels,
                "bad_channels": bad_channels,
                "interp_channels": interp_channels,
                "l_freq": l_freq,
                "h_freq": h_freq,
                "notch_freq": notch_freq,
            }

            snap_raw = Path(raw_path)
            snap_raw_vmrk = self.current_session.get("vmrk_path")
            snap_marker_path = self.current_session.get("marker_path")
            snap_rec_label = self.current_session["label"]
            snap_awakenings = self.awakenings.copy()
            snap_df_markers = self.df_markers.copy()
            snap_fs = float(self.fs)
            snap_win_min = float(self.target_config["window_min"])
            snap_cfg = dict(self.preprocess_config)
            self._preprocess_job_seq += 1
            my_seq = self._preprocess_job_seq

            prep_key = self._build_current_prep_cache_key_locked(snap_cfg)
            cached_prep = self._lookup_preprocessed_cache_locked(prep_key)
            if cached_prep is not None and len(cached_prep.get("segments") or ()) == len(snap_awakenings):
                self._apply_preprocessed_result_locked(
                    cached_prep,
                    snap_win_min=snap_win_min,
                    snap_cfg=snap_cfg,
                    snap_rec_label=snap_rec_label,
                    cache_hit=True,
                )
                job_id = self._create_job("preprocess", "Signal Pre-Processing")
                self._update_job(
                    job_id,
                    pct=100,
                    status="done",
                    subtitle="Loaded preprocessed segments from RAM cache.",
                )
                return job_id

        job_id = self._create_job("preprocess", "Signal Pre-Processing")

        def _ram_get(cache_key: tuple[Any, ...]) -> list[np.ndarray] | None:
            with self._lock:
                return self.raw_segment_cache.get(cache_key)

        def _ram_set(cache_key: tuple[Any, ...], bufs: list[np.ndarray]) -> None:
            with self._lock:
                # Clear prior recording before inserting to enforce a 1-entry RAM budget for large segments.
                self.raw_segment_cache.clear()
                self.raw_segment_cache[cache_key] = bufs

        def _worker() -> None:
            try:
                prep_res = preprocess_awakening_segments(
                    raw_path=snap_raw,
                    df_markers=snap_df_markers,
                    awakenings=snap_awakenings,
                    raw_vmrk_path=snap_raw_vmrk,
                    marker_path=snap_marker_path,
                    marker_fs=snap_fs,
                    window_min=snap_win_min,
                    bad_channels=snap_cfg["bad_channels"],
                    interp_channels=snap_cfg["interp_channels"],
                    ref_channels=snap_cfg["ref_channels"],
                    l_freq=snap_cfg["l_freq"],
                    h_freq=snap_cfg["h_freq"],
                    notch_freq=snap_cfg["notch_freq"],
                    fallback_default_refs=False,
                    require_eeg=False,
                    strict_interp_errors=True,
                    compute_validation_psd=True,
                    ram_cache_get=_ram_get,
                    ram_cache_set=_ram_set,
                    progress_cb=lambda pct, msg: self._update_job(job_id, pct=pct, subtitle=msg),
                )

                with self._lock:
                    if prep_key is not None:
                        self.preprocess_cache.put(prep_key, prep_res)
                    if self._preprocess_job_seq != my_seq:
                        return
                    self._apply_preprocessed_result_locked(
                        prep_res,
                        snap_win_min=snap_win_min,
                        snap_cfg=snap_cfg,
                        snap_rec_label=snap_rec_label,
                        cache_hit=bool(prep_res.get("cache_hit")),
                    )

                self._update_job(job_id, pct=100, status="done", subtitle="Preprocessing complete.")
            except Exception as exc:
                self._update_job(job_id, status="error", error=str(exc), subtitle=f"Failed: {exc}")

        threading.Thread(target=_worker, daemon=True).start()
        return job_id

    def get_preprocess_result(self) -> dict[str, Any]:
        """Return preprocessed metadata, filter validation PSD, active payloads, and all configs (raises ``ValueError`` if empty)."""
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
        """Switch active 0-based ``segment_idx`` and ``epoch_len`` (s), recomputing epochs, artifacts, and spectral tables."""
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

    def evaluate_artifacts(
        self,
        flat_uv: float,
        ptp_uv: float,
        step_uv_ms: float,
        emg_uv: float,
        flat_enabled: bool = True,
        ptp_enabled: bool = True,
        step_enabled: bool = True,
        emg_enabled: bool = True,
    ) -> dict[str, Any]:
        """Update thresholds (uV, uV/ms) and criterion toggles, recompute payloads, and invalidate ``within_subject_cache``."""
        with self._lock:
            self.artifact_config = normalize_artifact_config({
                "flat_uv": float(flat_uv),
                "ptp_uv": float(ptp_uv),
                "step_uv_ms": float(step_uv_ms),
                "emg_uv": float(emg_uv),
                "flat_enabled": bool(flat_enabled),
                "ptp_enabled": bool(ptp_enabled),
                "step_enabled": bool(step_enabled),
                "emg_enabled": bool(emg_enabled),
            })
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
        """Update ``spectral_config``, invalidate ``within_subject_cache``, and recompute bandpower/PSD."""
        with self._lock:
            self.spectral_config = {
                "band_preset": str(band_preset),
                "power_norm": str(power_norm),
                "psd_agg": str(psd_agg),
            }
            self.within_subject_cache = None
            self.within_subject_cache_key = None
            return self._compute_spectral_locked()

    def compute_aperiodic(self, fmin: float = 1.0, fmax: float = 40.0) -> dict[str, Any]:
        """Fit ``1/f`` baseline and Gaussian peaks on ``[fmin, fmax]`` Hz (clamped ``>= 0.5 Hz``, span ``>= 4 Hz``)."""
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
        """Compute binned bandpower trajectory over ``bin_sec`` (s) bins for selected EEG ``channels``."""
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
        """Detect spindles (``sp_fmin``–``sp_fmax`` Hz), slow oscillations, SO–spindle coupling, and +MA density."""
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
            ma_summary = extract_window_ma_summary(
                win_stages, win_markers, total_dur_min, df_stages=self.df_stages
            )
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
        """Detect EOG REMs (``min_amp_uv >= 10`` uV, ``dur_min``/``max`` in s) with cached whole-night baseline density."""
        with self._lock:
            dur_min_clamped = max(0.05, float(dur_min))
            self.rem_config = {
                "eog_ch1": str(eog_ch1 or "AUTO"),
                "eog_ch2": str(eog_ch2 if eog_ch2 is not None else "AUTO"),
                "min_amp_uv": max(10.0, float(min_amp_uv)),
                "dur_min": dur_min_clamped,
                "dur_max": max(dur_min_clamped + 0.1, float(dur_max)),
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
            wn_density = self._get_or_compute_whole_night_rem_locked(
                ch_names=list(seg.ch_names),
                rem_cfg=self.rem_config,
                sess=self.current_session,
                df_stages=self.df_stages,
                df_markers=self.df_markers,
                fs=self.fs,
            )

            awake_start_sec = None
            if not self.awakenings.empty and self.active_segment_idx is not None and self.active_segment_idx < len(self.awakenings):
                # Marker Position is 1-based samples; subtract 1 before converting to 0-based seconds.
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
        """Compute binned EEG entropy, LZC, and Hjorth complexity (``bin_sec`` s), reusing cached Volts epochs."""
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
            eb = self.epoch_cache_bundle or {}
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
                eeg_ep=eb.get("eeg_ep"),
                eeg_picks=eb.get("eeg_picks"),
            )
            self.complexity_df = df
            return payload

    def compute_connectivity(self) -> dict[str, Any]:
        """Compute pairwise ``dwPLI^2`` connectivity and cached Posterior Hot Zone metrics."""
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
            hot_zone = self._get_cached_hot_zone_locked(use_med)
            rec_label = self.current_session["label"] if self.current_session else ""
            eb = self.epoch_cache_bundle or {}
            payload, pairs_df, _summary_df = compute_wpli_connectivity(
                selected_segment=seg,
                clean_ep_mask=clean_mask,
                ep_dur=float(self.epoch_len),
                h_freq=float(self.preprocess_config.get("h_freq") or 45.0),
                hot_zone=hot_zone,
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
                eeg_ep=eb.get("eeg_ep"),
                eeg_picks=eb.get("eeg_picks"),
            )
            self.wpli_pairs_df = pairs_df
            return payload

    def compute_physiology(
        self,
        ecg_ch: str = "AUTO",
        emg_ch: str = "AUTO",
        resp_ch: str = "AUTO",
    ) -> dict[str, Any]:
        """Compute ECG/HRV, Chin EMG atonia/twitches, and respiration metrics using configured notch Hz."""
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
                notch_freq=self._cfg_notch_freq(),
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
            )
            self.physiology_df = phys_df
            return payload

    def compute_asymmetry(self) -> dict[str, Any]:
        """Compute hemispheric asymmetry, anterior–posterior gradients, and cached Posterior Hot Zone metrics."""
        with self._lock:
            use_med = "Median" in self.spectral_config["psd_agg"]
            rec_label = self.current_session["label"] if self.current_session else ""
            hot_zone = self._get_cached_hot_zone_locked(use_med)
            payload, df = compute_asymmetry_gradients(
                clean_psd_bundle=self.clean_psd_bundle,
                use_median=use_med,
                rec_label=rec_label,
                segment_idx=self.active_segment_idx,
                hot_zone=hot_zone,
            )
            self.asymmetry_df = df
            return payload

    def get_whole_topomap(self) -> dict[str, Any]:
        """Compute whole-window scalp topomap, caching spatial interpolator by channel tuple and stripping ``_interp``."""
        with self._lock:
            rec_label = self.current_session["label"] if self.current_session else ""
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
            # Remove non-JSON-serializable interpolator before returning payload while caching it for reuse.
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
        """Compute sliding-window or split-screen topomap at ``slider_min`` (negative min) using cached ``topo_precomp``."""
        with self._lock:
            self.topo_config["sub_win_sec"] = float(sub_win_sec)
            self.topo_config["scale_mode"] = str(scale_mode)
            self.topo_config["compare_stim"] = bool(compare_stim)
            self.topo_config["slider_min"] = float(slider_min)

            is_rel = "Relative" in self.spectral_config["power_norm"]
            use_med = "Median" in self.spectral_config["psd_agg"]
            use_fixed = "Fixed" in str(scale_mode)
            precomp_key = (
                self.active_segment_idx,
                self.epoch_len,
                self.artifact_config["flat_uv"],
                self.artifact_config["ptp_uv"],
                self.artifact_config["step_uv_ms"],
                self.artifact_config["emg_uv"],
                bool(self.artifact_config.get("flat_enabled", True)),
                bool(self.artifact_config.get("ptp_enabled", True)),
                bool(self.artifact_config.get("step_enabled", True)),
                bool(self.artifact_config.get("emg_enabled", True)),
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
        """Compute active awakening STFT spectrogram (`win_sec` s, `fmax` Hz) across selected ``channels``."""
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

    def start_batch_job(self, groups: list[str] | None = None) -> str:
        """Spawn background worker computing selected ``BATCH_GROUP_LABELS`` across all awakenings; returns ``job_id``."""
        with self._lock:
            if not self.preprocessed_segments:
                raise ValueError("Run Signal Pre-Processing before generating the session summary.")
            if self.summary_df.empty:
                raise ValueError("No pre-awakening stage metadata available.")

            valid_groups = list(self.BATCH_GROUP_LABELS.keys())
            sel_groups = [g for g in valid_groups if g in set(groups)] if groups else list(valid_groups)
            if not sel_groups:
                raise ValueError("Select at least one metric group to export.")
            self.batch_groups = sel_groups

            snap_segments = list(self.preprocessed_segments)
            snap_summary = self.summary_df.copy()
            snap_stats = self.stats_df.copy()
            snap_stages_df = self.df_stages.copy()
            snap_markers_df = self.df_markers.copy()
            snap_awakenings = self.awakenings.copy()
            snap_fs = float(self.fs)
            snap_sess = dict(self.current_session) if self.current_session else {}
            snap_rec_label = snap_sess.get("label", "")
            snap_awake_marker = str(self.target_config.get("awake_marker", ""))
            snap_event_markers = list(self.target_config.get("event_markers", []))
            snap_ep_dur = float(self.epoch_len)
            snap_art = dict(self.artifact_config)
            snap_max_f = float(self.preprocess_config.get("h_freq") or 45.0)
            snap_notch_f = self._cfg_notch_freq()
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

            wn_rem_density: float | None = None
            if "rem" in sel_groups and snap_segments:
                wn_rem_density = self._get_or_compute_whole_night_rem_locked(
                    ch_names=list(snap_segments[0].ch_names),
                    rem_cfg=snap_rem_cfg,
                    sess=snap_sess,
                    df_stages=snap_stages_df,
                    df_markers=snap_markers_df,
                    fs=snap_fs,
                )

        job_id = self._create_job("batch", "Session Summary Batch Computation")

        def _worker() -> None:
            try:
                sel_set = set(sel_groups)
                collected: dict[str, list[pd.DataFrame]] = {g: [] for g in sel_groups}
                single_audit = format_disabled_criteria_audit(snap_art)
                total = max(1, len(snap_segments))

                for aw_i, seg in enumerate(snap_segments):
                    self._update_job(
                        job_id,
                        pct=int(5 + 88.0 * (aw_i / total)),
                        subtitle=f"Computing clean metrics for Awakening {aw_i + 1} of {len(snap_segments)}...",
                    )
                    aw_res = process_awakening_segment(
                        aw_i=aw_i,
                        seg=seg,
                        awakenings=snap_awakenings,
                        df_stages=snap_stages_df,
                        df_markers=snap_markers_df,
                        summary_df=snap_summary,
                        fs=snap_fs,
                        awake_marker=snap_awake_marker,
                        event_markers=snap_event_markers,
                        ep_dur=snap_ep_dur,
                        artifact_config=snap_art,
                        h_freq=snap_max_f,
                        notch_freq=snap_notch_f,
                        selected_bands=snap_bands,
                        power_norm=snap_power_norm,
                        is_relative=snap_is_rel,
                        use_median=snap_use_med,
                        aperiodic_config=snap_ap_cfg,
                        trajectory_config=snap_traj_cfg,
                        micro_config=snap_micro_cfg,
                        rem_config=snap_rem_cfg,
                        complexity_config=snap_comp_cfg,
                        physiology_config=snap_phys_cfg,
                        rec_label=snap_rec_label,
                        groups=sel_set,
                        audit_str=single_audit,
                        wn_rem_density=wn_rem_density,
                        include_regional_bandpower=False,
                        include_study_qc_cols=False,
                        traj_channels=snap_traj_cfg.get("channels", []),
                        build_group_entry=False,
                        tolerant=False,
                        win_stage_markers=snap_aw_stage_markers[aw_i],
                    )
                    for g_name, df_part in aw_res["tables"].items():
                        if df_part is not None and not df_part.empty and g_name in collected:
                            collected[g_name].append(df_part)

                sheets_out: dict[str, pd.DataFrame] = {}
                if "macro" in sel_set and not snap_stats.empty:
                    macro_out = snap_stats.copy()
                    if single_audit:
                        macro_out["Overrides_Applied"] = single_audit
                    sheets_out["macro"] = macro_out
                if "stages" in sel_set and not snap_summary.empty:
                    stages_out = snap_summary.copy()
                    if single_audit:
                        stages_out["Overrides_Applied"] = single_audit
                    sheets_out["stages"] = stages_out
                if "bandpower" in sel_set and collected.get("bandpower"):
                    all_bp_df = pd.concat(collected["bandpower"], ignore_index=True)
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
                for g_name in (
                    "aperiodic", "trajectory", "micro", "coupling",
                    "rem", "complexity", "asymmetry", "connectivity", "physiology",
                ):
                    if g_name in sel_set and collected.get(g_name):
                        sheets_out[g_name] = pd.concat(collected[g_name], ignore_index=True)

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
        """Return serialized single-recording batch sheets, primary table preview, and default filename/dir."""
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
        """Resolve named table to ``(df, default_csv_name)``, lazily computing empty tables under ``RLock``."""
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
            # Re-entrant compute_* calls under _lock rely on threading.RLock.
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
            return self.wpli_pairs_df, f"{safe_stem}_Awakening{aw_num}_Connectivity_dwPLI2.csv"
        if key == "physiology":
            if self.physiology_df.empty and self.preprocessed_segments:
                self.compute_physiology(**self.physiology_config)
            return self.physiology_df, f"{safe_stem}_Awakening{aw_num}_Physiology.csv"
        if key == "master":
            return self.master_export_df, f"{safe_stem}_PreAwakening_Summary.csv"
        raise ValueError(f"Unknown export table: {table_name}")

    def _collect_input_safety_refs_locked(
        self, *, study_mode: bool = False
    ) -> tuple[list[tuple[str, str | Path | None]], list[str | Path | None]]:
        """Collect loaded EEG/marker folders and source files for export safety checks (requires ``_lock``)."""
        input_dirs: list[tuple[str, str | Path | None]] = [
            ("Raw EEG folder", self.data_dir),
            ("Markers folder", self.markers_dir),
        ]
        source_files: list[str | Path | None] = []

        def _add_session_paths(sess: dict[str, Any] | None) -> None:
            if not sess:
                return
            for p_key, lbl in (
                ("raw_path", "Raw EEG folder"),
                ("vhdr_path", "Raw EEG folder"),
                ("marker_path", "Markers folder"),
                ("vmrk_path", "Markers folder"),
            ):
                p_val = sess.get(p_key)
                if p_val:
                    p_obj = Path(p_val)
                    source_files.append(p_obj)
                    input_dirs.append((lbl, p_obj.parent))

        if study_mode:
            keys = list(self.study_selected_keys or self.study_results.keys() or self.recording_catalog.keys())
            for rk in keys:
                _add_session_paths(self.recording_catalog.get(rk))
        else:
            _add_session_paths(self.current_session)
        return input_dirs, source_files

    def check_table_export_safety(
        self,
        table_name: str,
        fmt: str = "xlsx",
        save_dir: str = ".",
        filename: str | None = None,
        groups: list[str] | None = None,
        wide_scope: str = "summary",
    ) -> dict[str, Any]:
        """Pre-flight writability, input-folder, and collision check for single-recording export."""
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
                clean_name, _ = resolve_multi_table_export_filename(
                    fmt,
                    len(sheets_items),
                    safe_stem,
                    "PreAwakening_Summary",
                    "PreAwakening_Wide",
                    filename=filename,
                )
            else:
                df, default_fname = self._get_export_df_locked(table_name)
                if df is None or df.empty:
                    raise ValueError(f"No rows available to export for '{table_name}'.")
                clean_name, _ = resolve_single_table_export_filename(fmt, default_fname, filename=filename)
            input_dirs, source_files = self._collect_input_safety_refs_locked(study_mode=False)
        return check_export_safety(
            save_dir or ".",
            [clean_name],
            input_dirs=input_dirs,
            source_files=source_files,
        )

    def export_table(
        self,
        table_name: str,
        fmt: str = "csv",
        save_dir: str | None = None,
        filename: str | None = None,
        groups: list[str] | None = None,
        wide_scope: str = "summary",
        table_data: dict[str, Any] | None = None,
    ) -> tuple[bytes, str, str] | dict[str, Any]:
        """Export inline ``table_data``, ``"master"`` batch sheets, or a single named table (download tuple or save dict)."""
        key = str(table_name or "master").strip().lower()
        with self._lock:
            rec_label = self.current_session["label"] if self.current_session else "Recording"
            safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", Path(rec_label).stem) or "Recording"

            if table_data is not None and isinstance(table_data, dict):
                cols = list(table_data.get("columns") or [])
                rows = list(table_data.get("rows") or [])
                if not cols or not rows:
                    raise ValueError(f"No rows available to export for '{table_name}'.")
                df_custom = pd.DataFrame(rows)
                df_custom = df_custom.reindex(columns=cols)
                default_fname = f"{safe_stem}_within_subject_{key}.csv"
                raw_bytes, clean_name, media_type, n_rows = package_single_table_export(
                    df_custom, f"ws_{key}", default_fname, fmt=fmt, filename=filename
                )
            elif key == "master":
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
                raw_bytes, clean_name, media_type, n_rows = package_multi_table_export(
                    sheets_items,
                    fmt=fmt,
                    safe_stem=safe_stem,
                    summary_suffix="PreAwakening_Summary",
                    wide_suffix="PreAwakening_Wide",
                    wide_sheet_name="PreAwakening_Wide",
                    is_study=False,
                    highlight_flagged=False,
                    wide_scope=wide_scope,
                    filename=filename,
                )
            else:
                df, default_fname = self._get_export_df_locked(table_name)
                if df is None or df.empty:
                    raise ValueError(f"No rows available to export for '{table_name}'.")
                raw_bytes, clean_name, media_type, n_rows = package_single_table_export(
                    df, table_name, default_fname, fmt=fmt, filename=filename
                )

        return finalize_export_output(raw_bytes, clean_name, media_type, n_rows, save_dir=save_dir)

    # ================================================================== #
    # MULTI-SUBJECT BATCH STUDY MODE & DRILL-DOWN OVERRIDES              #
    # ================================================================== #
    def _snapshot_current_global_locked(self) -> dict[str, Any]:
        """Deep-copy current pipeline configs as the Batch Study baseline (caller holds ``_lock``)."""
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
            "tfr_config": dict(self.tfr_config),
            "fs": float(self.fs),
        })

    def _snapshot_drilldown_settings_locked(self) -> dict[str, Any]:
        """Snapshot normalized settings tracked for drill-down change detection (caller holds ``_lock``)."""
        return {
            "awake_marker": str(self.target_config.get("awake_marker") or ""),
            "window_min": float(self.target_config.get("window_min", 10.0)),
            "event_markers": list(self.target_config.get("event_markers") or []),
            "snap_to_wake": bool(self.target_config.get("snap_to_wake", False)),
            "snap_wake_tol_sec": float(self.target_config.get("snap_wake_tol_sec", 60.0)),
            "fs": float(self.fs),
            "ref_channels": list(self.preprocess_config.get("ref_channels") or []),
            "bad_channels": list(self.preprocess_config.get("bad_channels") or []),
            "interp_channels": list(self.preprocess_config.get("interp_channels") or []),
            "l_freq": float(self.preprocess_config.get("l_freq", 0.0)),
            "h_freq": float(self.preprocess_config.get("h_freq", 45.0)),
            "notch_freq": float(self.preprocess_config.get("notch_freq", 0.0)),
            "epoch_len": float(self.epoch_len),
            "flat_uv": float(self.artifact_config.get("flat_uv", 0.5)),
            "ptp_uv": float(self.artifact_config.get("ptp_uv", 400.0)),
            "step_uv_ms": float(self.artifact_config.get("step_uv_ms", 50.0)),
            "emg_uv": float(self.artifact_config.get("emg_uv", 100.0)),
            "flat_enabled": bool(self.artifact_config.get("flat_enabled", True)),
            "ptp_enabled": bool(self.artifact_config.get("ptp_enabled", True)),
            "step_enabled": bool(self.artifact_config.get("step_enabled", True)),
            "emg_enabled": bool(self.artifact_config.get("emg_enabled", True)),
            "rem_eog_ch1": str(self.rem_config.get("eog_ch1", "AUTO")),
            "rem_eog_ch2": str(self.rem_config.get("eog_ch2", "AUTO")),
            "rem_min_amp_uv": float(self.rem_config.get("min_amp_uv", 50.0)),
            "rem_dur_min": float(self.rem_config.get("dur_min", 0.3)),
            "rem_dur_max": float(self.rem_config.get("dur_max", 1.2)),
            "rem_only": bool(self.rem_config.get("rem_only", True)),
            "phys_ecg_ch": str(self.physiology_config.get("ecg_ch", "AUTO")),
            "phys_emg_ch": str(self.physiology_config.get("emg_ch", "AUTO")),
            "phys_resp_ch": str(self.physiology_config.get("resp_ch", "AUTO")),
        }

    @staticmethod
    def _drilldown_settings_equal(a: dict[str, Any] | None, b: dict[str, Any] | None) -> bool:
        """Compare two drill-down setting snapshots with ``1e-6`` tolerance on floats."""
        if a is None or b is None or a.keys() != b.keys():
            return False
        for k, va in a.items():
            vb = b[k]
            if isinstance(va, bool) or isinstance(vb, bool):
                if bool(va) != bool(vb):
                    return False
            elif isinstance(va, (int, float)) and isinstance(vb, (int, float)):
                if abs(float(va) - float(vb)) > 1e-6:
                    return False
            elif va != vb:
                return False
        return True

    def _restore_global_snapshot_locked(self, snap: dict[str, Any] | None) -> bool:
        """Restore saved global study baseline onto manager state; return whether staging/preprocess changed."""
        if not snap:
            return False
        snap_tgt = snap["target_config"]
        staging_changed = (
            self.target_config.get("awake_marker") != snap_tgt.get("awake_marker")
            or abs(float(self.target_config.get("window_min", 10.0)) - float(snap_tgt.get("window_min", 10.0))) > 1e-6
            or list(self.target_config.get("event_markers") or []) != list(snap_tgt.get("event_markers") or [])
            or bool(self.target_config.get("snap_to_wake", False)) != bool(snap_tgt.get("snap_to_wake", False))
            or abs(float(self.target_config.get("snap_wake_tol_sec", 60.0)) - float(snap_tgt.get("snap_wake_tol_sec", 60.0))) > 1e-6
            or abs(float(self.fs) - float(snap["fs"])) > 1e-6
        )
        prep_changed = self.preprocess_config != snap["preprocess_config"]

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
        if "tfr_config" in snap:
            self.tfr_config = copy.deepcopy(snap["tfr_config"])
        self.fs = float(snap["fs"])
        h_val = float(self.preprocess_config.get("h_freq") or 45.0)
        self.selected_bands = resolve_selected_bands(self.spectral_config["band_preset"], h_val)
        if self.current_session is not None and staging_changed:
            self._recompute_stages_and_hypno_locked()
        return staging_changed or prep_changed

    @staticmethod
    def _build_override_audit_str(global_cfg: dict[str, Any], rec_ov: dict[str, Any] | None) -> str:
        """Backward-compatible wrapper delegating to :func:`study_runner.build_override_audit_str`."""
        return build_override_audit_str(global_cfg, rec_ov)

    @staticmethod
    def _batch_global_cfg_sig(cfg: dict[str, Any] | None) -> tuple[Any, ...] | None:
        """Build canonical signature of Phase 1 Batch QC global pipeline settings."""
        if not cfg:
            return None
        tgt = cfg.get("target_config") or {}
        prep = cfg.get("preprocess_config") or {}
        art = normalize_artifact_config(cfg.get("artifact_config"))
        l_val, h_val, n_val = normalize_filter_freqs(
            prep.get("l_freq", 0.3),
            prep.get("h_freq", 45.0),
            prep.get("notch_freq", 50.0),
        )
        snap_on = bool(tgt.get("snap_to_wake", False))
        return (
            str(tgt.get("awake_marker") or "Start_DreamReport"),
            round(float(tgt.get("window_min", 10.0)), 6),
            tuple(str(m) for m in (tgt.get("event_markers") or ())),
            snap_on,
            round(float(tgt.get("snap_wake_tol_sec", 60.0)), 6) if snap_on else 0.0,
            tuple(str(c) for c in (prep.get("ref_channels") or ())),
            tuple(str(c) for c in (prep.get("bad_channels") or ())),
            tuple(str(c) for c in (prep.get("interp_channels") or ())),
            round(l_val, 6),
            round(h_val, 6),
            round(n_val, 6),
            round(float(art["flat_uv"]), 6),
            round(float(art["ptp_uv"]), 6),
            round(float(art["step_uv_ms"]), 6),
            round(float(art["emg_uv"]), 6),
            bool(art["flat_enabled"]),
            bool(art["ptp_enabled"]),
            bool(art["step_enabled"]),
            bool(art["emg_enabled"]),
            round(float(cfg.get("epoch_len", 4.0)), 6),
        )

    def _is_study_global_dirty_locked(self) -> bool:
        """Return True if live global pipeline settings diverged from ``study_global_snapshot``."""
        if self.study_global_snapshot is None or self.drilldown_recording_key is not None:
            return False
        return (
            self._batch_global_cfg_sig(self._snapshot_current_global_locked())
            != self._batch_global_cfg_sig(self.study_global_snapshot)
        )

    def _get_running_study_job_id_locked(self, kind: str = "study_batch") -> str | None:
        """Return active running ``study_batch`` or ``study_export`` job ID, clearing stale refs."""
        attr = "_active_study_export_job_id" if kind == "study_export" else "_active_study_job_id"
        jid = getattr(self, attr, None)
        if jid is None:
            return None
        with self._jobs_lock:
            is_running = (self.jobs.get(jid) or {}).get("status") == "running"
        if is_running:
            return jid
        setattr(self, attr, None)
        return None

    def _summarize_study_resume_locked(self) -> dict[str, Any]:
        """Summarize partial Batch QC completion and whether resume is valid."""
        keys = list(self.study_selected_keys or self.study_results.keys())
        pending_count = 0
        completed_count = 0
        for rk in keys:
            st = (self.study_results.get(rk) or {}).get("status")
            if st in ("ok", "flagged", "error"):
                completed_count += 1
            elif st == "pending":
                pending_count += 1
        active_job_id = self._get_running_study_job_id_locked("study_batch")
        global_dirty = self._is_study_global_dirty_locked()
        can_resume = bool(
            active_job_id is None
            and not global_dirty
            and completed_count > 0
            and pending_count > 0
        )
        return {
            "active_study_job_id": active_job_id,
            "global_settings_changed": global_dirty,
            "pending_count": pending_count,
            "completed_count": completed_count,
            "can_resume": can_resume,
        }

    def get_study_catalog(self) -> dict[str, Any]:
        """Build Batch Study catalog entries unlocked after snapshotting manager state under ``_lock``."""
        with self._lock:
            snap_data_dir = str(self.data_dir or "")
            snap_markers_dir = str(self.markers_dir or "")
            snap_scanned = bool(self.scanned)
            snap_catalog = dict(self.recording_catalog)
            snap_results = dict(self.study_results)
            snap_overrides = copy.deepcopy(self.study_overrides)
            live_global = self._snapshot_current_global_locked()
            summary_global = copy.deepcopy(
                live_global
                if self.drilldown_recording_key is None
                else (self.study_global_snapshot or live_global)
            )
            resume_info = self._summarize_study_resume_locked()
            snap_global = copy.deepcopy(
                self.study_global_snapshot
                if (self.study_global_snapshot is not None and not resume_info["global_settings_changed"])
                else live_global
            )
            snap_qc = dict(self.study_qc_config)
            snap_selected = list(self.study_selected_keys)
            snap_drill = self.drilldown_recording_key
            snap_active_scan_id = self._get_running_scan_job_id_locked()

        entries = build_study_catalog_entries(
            snap_catalog,
            snap_results,
            snap_overrides,
            snap_global,
            selected_keys=snap_selected,
        )
        t_cfg = dict(summary_global.get("target_config") or {})
        p_cfg = dict(summary_global.get("preprocess_config") or {})
        a_cfg = dict(summary_global.get("artifact_config") or {})
        global_summary = {
            "awake_marker": t_cfg.get("awake_marker") or "Start_DreamReport",
            "window_min": t_cfg.get("window_min") or 10.0,
            "snap_to_wake": bool(t_cfg.get("snap_to_wake", True)),
            "ref_channels": list(p_cfg.get("ref_channels") or []),
            "bad_channels": list(p_cfg.get("bad_channels") or []),
            "interp_channels": list(p_cfg.get("interp_channels") or []),
            "l_freq": p_cfg.get("l_freq") if p_cfg.get("l_freq") is not None else 0.3,
            "h_freq": p_cfg.get("h_freq") if p_cfg.get("h_freq") is not None else 45.0,
            "notch_freq": p_cfg.get("notch_freq") if p_cfg.get("notch_freq") is not None else 0.0,
            "epoch_len": summary_global.get("epoch_len") or 4.0,
            "artifact_config": a_cfg,
        }
        return sanitize_json_value({
            "data_dir": snap_data_dir,
            "markers_dir": snap_markers_dir,
            "scanned": snap_scanned,
            "global_summary": global_summary,
            "recordings": entries,
            "selected_keys": snap_selected if snap_selected else [e["recording_key"] for e in entries],
            "qc_config": snap_qc,
            "has_results": bool(snap_results),
            "drilldown_recording_key": snap_drill,
            "scan_in_progress": bool(snap_active_scan_id),
            "active_scan_job_id": snap_active_scan_id,
            **resume_info,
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
        """Backward-compatible delegate to :func:`study_runner.process_single_study_recording`."""
        return process_single_study_recording(
            rec_key=rec_key,
            sess=sess,
            global_cfg=global_cfg,
            rec_override=rec_override,
            qc_cfg=qc_cfg,
            preloaded_segments=preloaded_segments,
        )

    def start_study_batch_job(
        self,
        recording_keys: list[str],
        min_clean_pct: float = 20.0,
        min_clean_epochs: int = 3,
        resume: bool = False,
    ) -> str:
        """Clamp QC thresholds, seed pending study rows (or resume remaining), and start worker; returns ``job_id``."""
        with self._lock:
            if not self.recording_catalog:
                raise ValueError("Scan a directory with EEG recordings first.")
            if self._get_running_study_job_id_locked("study_batch") is not None:
                raise ValueError("Batch Study analysis is already running.")
            valid_keys = [k for k in (recording_keys or []) if k in self.recording_catalog]
            if not valid_keys:
                raise ValueError("Select at least one recording to run Batch Study analysis.")

            req_pct = max(0.0, min(100.0, float(min_clean_pct)))
            req_ep = max(1, int(min_clean_epochs))
            qc_same = (
                abs(req_pct - float(self.study_qc_config.get("min_clean_pct", 20.0))) <= 1e-6
                and req_ep == int(self.study_qc_config.get("min_clean_epochs", 3))
            )
            do_resume = bool(
                resume
                and self.study_results
                and self.study_global_snapshot is not None
                and not self._is_study_global_dirty_locked()
                and qc_same
            )

            if do_resume:
                snap_global = copy.deepcopy(self.study_global_snapshot)
                snap_qc = dict(self.study_qc_config)
                snap_overrides = copy.deepcopy(self.study_overrides)
                self._study_export_artifacts.clear()
                self.study_selected_keys = list(valid_keys)

                pending_keys: list[str] = []
                next_results: dict[str, dict[str, Any]] = {}
                for k in valid_keys:
                    existing = self.study_results.get(k)
                    if existing is not None and existing.get("status") in ("ok", "flagged", "error"):
                        next_results[k] = existing
                    else:
                        lbl = str(self.recording_catalog[k].get("label") or k)
                        pt, nt = parse_participant_and_night(k, lbl)
                        ov = snap_overrides.get(k)
                        audit = build_override_audit_str(snap_global, ov)
                        next_results[k] = {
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
                            "completed_awakenings": 0,
                            "processing_stage": "",
                            "step_progress": 0.0,
                            "n_flagged": 0,
                            "awakenings_qc": [],
                            "has_overrides": bool(audit),
                            "overrides_applied": audit,
                            "dfs": {},
                        }
                        pending_keys.append(k)
                if not pending_keys:
                    raise ValueError("All selected recordings are already completed.")
                self.study_results = next_results
                already_done = len(valid_keys) - len(pending_keys)
            else:
                self.study_qc_config = {
                    "min_clean_pct": req_pct,
                    "min_clean_epochs": req_ep,
                }
                # Never overwrite the global study baseline while a per-recording drill-down is active.
                if self.drilldown_recording_key is None:
                    self.study_global_snapshot = self._snapshot_current_global_locked()
                snap_global = copy.deepcopy(self.study_global_snapshot or self._snapshot_current_global_locked())
                snap_qc = dict(self.study_qc_config)
                snap_overrides = copy.deepcopy(self.study_overrides)

                self.study_selected_keys = list(valid_keys)
                self._clear_study_module_cache_locked()
                for k in valid_keys:
                    self._study_reprocess_seq[k] = self._study_reprocess_seq.get(k, 0) + 1
                    self._active_reprocess_jobs.pop(k, None)
                self.study_results = {}
                for k in valid_keys:
                    lbl = str(self.recording_catalog[k].get("label") or k)
                    pt, nt = parse_participant_and_night(k, lbl)
                    ov = snap_overrides.get(k)
                    audit = build_override_audit_str(snap_global, ov)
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
                        "completed_awakenings": 0,
                        "processing_stage": "",
                        "step_progress": 0.0,
                        "n_flagged": 0,
                        "awakenings_qc": [],
                        "has_overrides": bool(audit),
                        "overrides_applied": audit,
                        "dfs": {},
                    }
                pending_keys = list(valid_keys)
                already_done = 0

            snap_catalog = {k: self.recording_catalog[k] for k in pending_keys}
            self.study_cancel_event.clear()

        job_id = self._create_job("study_batch", "Multi-Subject Batch Study")
        with self._lock:
            self._active_study_job_id = job_id

        def _worker() -> None:
            try:
                total_all = len(valid_keys)
                total_pending = len(pending_keys)
                eta_tracker = RecordingEtaTracker()

                for p_idx, rk in enumerate(pending_keys):
                    done_before = already_done + p_idx
                    if self.study_cancel_event.is_set():
                        rem_pending = total_all - done_before
                        self._update_job(
                            job_id,
                            pct=int(round(100.0 * done_before / max(1, total_all))),
                            status="cancelled",
                            subtitle=f"Stopped cleanly after {done_before} of {total_all} recording(s) ({rem_pending} pending).",
                            completed_count=done_before,
                            bump_matrix_rev=True,
                            eta_sec=None,
                            eta_mode="",
                            active_rec_key="",
                            active_stage="",
                            active_step_progress=0.0,
                            active_completed_aw=0,
                            active_n_aw=0,
                        )
                        return

                    sess = snap_catalog[rk]
                    lbl = str(sess.get("label") or rk)
                    rec_t0 = time.monotonic()
                    rem_after = total_pending - p_idx - 1
                    with self._lock:
                        cur_row = self.study_results.get(rk)
                        if cur_row is not None:
                            cur_row["status"] = "processing"
                            cur_row["processing_stage"] = "loading"
                            cur_row["step_progress"] = 0.08
                    stop_pending = self.study_cancel_event.is_set()
                    eta_sec, eta_mode = (None, "") if stop_pending else eta_tracker.estimate(rem_after, 0.0)
                    self._update_job(
                        job_id,
                        pct=int(round(100.0 * done_before / max(1, total_all))),
                        subtitle=(
                            f"Waiting for last participant QC... ({lbl})"
                            if stop_pending
                            else f"Processing {done_before + 1} of {total_all}: {lbl} (Loading)..."
                        ),
                        completed_count=done_before,
                        bump_matrix_rev=True,
                        eta_sec=eta_sec,
                        eta_mode=eta_mode,
                        active_rec_key=rk,
                        active_stage="loading",
                        active_step_progress=0.08,
                        active_completed_aw=0,
                        active_n_aw=0,
                    )

                    last_state: dict[str, Any] = {"stage": "loading", "meta": (None, None, 0)}

                    def _on_rec_progress(prog: dict[str, Any]) -> None:
                        stage = str(prog.get("stage") or "loading")
                        step_prog = round(max(0.0, min(1.0, float(prog.get("step_progress") or 0.0))), 3)
                        prog_n_aw = prog.get("n_awakenings")
                        comp_aw = int(prog.get("completed_awakenings") or 0)
                        with self._lock:
                            row = self.study_results.get(rk)
                            if row is not None and row.get("status") == "processing":
                                if prog.get("tst_min") is not None:
                                    row["tst_min"] = prog.get("tst_min")
                                if prog.get("se_pct") is not None:
                                    row["se_pct"] = prog.get("se_pct")
                                if prog.get("overall_clean_pct") is not None or stage == "awakenings":
                                    row["overall_clean_pct"] = prog.get("overall_clean_pct")
                                if prog_n_aw is not None:
                                    row["n_awakenings"] = int(prog_n_aw)
                                row["completed_awakenings"] = comp_aw
                                row["n_flagged"] = int(prog.get("n_flagged") or 0)
                                row["awakenings_qc"] = list(prog.get("awakenings_qc") or [])
                                row["processing_stage"] = stage
                                row["step_progress"] = step_prog
                                n_aw = int(row.get("n_awakenings") or 0)
                                cur_meta = (row.get("tst_min"), row.get("se_pct"), n_aw)
                            else:
                                n_aw = int(prog_n_aw or 0)
                                cur_meta = (None, None, n_aw)

                        if stage == "loading":
                            rec_frac = 0.08 * step_prog
                        elif stage == "preprocessing":
                            rec_frac = 0.08 + 0.42 * step_prog
                        else:
                            rec_frac = 0.50 + 0.48 * (comp_aw / max(1, n_aw))

                        should_bump = (
                            (stage != last_state["stage"])
                            or (stage == "awakenings")
                            or (cur_meta != last_state["meta"])
                        )
                        last_state["stage"] = stage
                        last_state["meta"] = cur_meta

                        stopping_now = self.study_cancel_event.is_set()
                        eta_s, eta_m = (None, "") if stopping_now else eta_tracker.estimate(rem_after, rec_frac)
                        if stage == "loading":
                            sub = (
                                f"Waiting for last participant QC... ({lbl} · Loading)"
                                if stopping_now
                                else f"Processing {done_before + 1} of {total_all}: {lbl} (Loading)..."
                            )
                        elif stage == "preprocessing":
                            sub = (
                                f"Waiting for last participant QC... ({lbl} · Preprocessing {n_aw} awakenings)"
                                if stopping_now
                                else f"Processing {done_before + 1} of {total_all}: {lbl} (Preprocessing {n_aw} awakenings)..."
                            )
                        else:
                            sub = (
                                f"Waiting for last participant QC... ({lbl} · Awakening {comp_aw}/{n_aw})"
                                if stopping_now
                                else f"Processing {done_before + 1} of {total_all}: {lbl} (Awakening {comp_aw}/{n_aw})..."
                            )
                        pct_val = int(round(100.0 * (done_before + rec_frac) / max(1, total_all)))
                        self._update_job(
                            job_id,
                            pct=pct_val,
                            subtitle=sub,
                            completed_count=done_before,
                            bump_matrix_rev=should_bump,
                            eta_sec=eta_s,
                            eta_mode=eta_m,
                            active_rec_key=rk,
                            active_stage=stage,
                            active_step_progress=step_prog,
                            active_completed_aw=comp_aw,
                            active_n_aw=n_aw,
                        )

                    res_rec = process_single_study_recording(
                        rec_key=rk,
                        sess=sess,
                        global_cfg=snap_global,
                        rec_override=snap_overrides.get(rk),
                        qc_cfg=snap_qc,
                        prep_cache_get=self._study_prep_cache_get,
                        prep_cache_put=self._study_prep_cache_put,
                        staging_cache_get=self._study_staging_cache_get,
                        staging_cache_put=self._study_staging_cache_put,
                        on_progress=_on_rec_progress,
                    )
                    eta_tracker.record_duration(time.monotonic() - rec_t0)
                    with self._lock:
                        self.study_results[rk] = res_rec
                    done_now = done_before + 1
                    rem_left = total_pending - p_idx - 1
                    stopping_after = self.study_cancel_event.is_set()
                    next_eta_s, next_eta_m = (
                        (None, "")
                        if (stopping_after or rem_left <= 0)
                        else eta_tracker.estimate(rem_left, 1.0)
                    )
                    self._update_job(
                        job_id,
                        pct=int(round(100.0 * done_now / max(1, total_all))),
                        subtitle=(
                            f"Stopping after completing {lbl}..."
                            if stopping_after
                            else f"Completed {done_now} of {total_all}: {lbl}"
                        ),
                        completed_count=done_now,
                        bump_matrix_rev=True,
                        eta_sec=next_eta_s,
                        eta_mode=next_eta_m,
                        active_rec_key="",
                        active_stage="",
                        active_step_progress=0.0,
                        active_completed_aw=0,
                        active_n_aw=0,
                    )

                self._update_job(
                    job_id,
                    pct=100,
                    status="done",
                    subtitle=f"Batch study complete ({total_all} recording(s) processed).",
                    completed_count=total_all,
                    eta_sec=None,
                    eta_mode="",
                    active_rec_key="",
                    active_stage="",
                    active_step_progress=0.0,
                    active_completed_aw=0,
                    active_n_aw=0,
                )
            except Exception as exc:
                with self._lock:
                    for r in self.study_results.values():
                        if r.get("status") == "processing":
                            r["status"] = "error"
                            r["error_msg"] = str(exc)
                            r["processing_stage"] = ""
                            r["step_progress"] = 0.0
                self._update_job(
                    job_id,
                    status="error",
                    error=str(exc),
                    subtitle=f"Batch failed: {exc}",
                    bump_matrix_rev=True,
                    eta_sec=None,
                    eta_mode="",
                    active_rec_key="",
                    active_stage="",
                    active_step_progress=0.0,
                    active_completed_aw=0,
                    active_n_aw=0,
                )
            finally:
                with self._lock:
                    if self._active_study_job_id == job_id:
                        self._active_study_job_id = None

        threading.Thread(target=_worker, daemon=True).start()
        return job_id

    def cancel_study_batch_job(self) -> dict[str, Any]:
        """Set cooperative stop flag and update active Batch Study job status to waiting."""
        self.study_cancel_event.set()
        with self._lock:
            active_id = self._active_study_job_id
        if active_id:
            self._update_job(
                active_id,
                subtitle="Waiting for last participant QC...",
                eta_sec=None,
                eta_mode="",
            )
        return {"cancelling": True, "stopping": True}

    def _get_active_reprocess_jobs_locked(self) -> list[dict[str, str]]:
        """Return running background participant reprocess jobs and prune completed ones (caller holds ``_lock``)."""
        active: list[dict[str, str]] = []
        stale_keys: list[str] = []
        with self._jobs_lock:
            for rk, jid in self._active_reprocess_jobs.items():
                if (self.jobs.get(jid) or {}).get("status") == "running":
                    active.append({"recording_key": rk, "job_id": jid})
                else:
                    stale_keys.append(rk)
        for rk in stale_keys:
            self._active_reprocess_jobs.pop(rk, None)
        return active

    def _invalidate_study_recording_modules_locked(self, rec_key: str) -> None:
        """Remove cached Phase 2 module outputs for ``rec_key`` (caller holds ``_lock``)."""
        stale_keys = [k for k in self.study_module_cache if k and k[0] == rec_key]
        for k in stale_keys:
            self.study_module_cache.pop(k, None)
        rec_res = self.study_results.get(rec_key)
        if isinstance(rec_res, dict):
            dfs = rec_res.get("dfs")
            if isinstance(dfs, dict):
                rec_res["dfs"] = {sk: df for sk, df in dfs.items() if sk in STUDY_PHASE1_SHEETS}
            rec_res["group_cache"] = []

    def _clear_study_module_cache_locked(self) -> None:
        """Clear all Phase 2 module caches/artifacts and cancel stale export jobs (caller holds ``_lock``)."""
        self.study_module_cache.clear()
        self._study_export_artifacts.clear()
        self._study_export_epoch += 1
        self.study_export_cancel_event.set()

    def _has_active_study_export_locked(self) -> bool:
        """Return True if a Batch Study export job is currently running."""
        with self._jobs_lock:
            return any(
                j.get("status") == "running" and j.get("kind") == "study_export"
                for j in self.jobs.values()
            )

    def _has_active_study_processing_locked(self) -> bool:
        """Return True if any Batch Study participant or background recalculation is running (caller holds ``_lock``)."""
        keys = list(self.study_selected_keys or self.study_results.keys())
        for rk in keys:
            if (self.study_results.get(rk) or {}).get("status") == "processing":
                return True
        with self._jobs_lock:
            return any(
                j.get("status") == "running" and j.get("kind") in ("study_batch", "study_reprocess")
                for j in self.jobs.values()
            )

    def get_study_result(self, include_sheets: bool = True) -> dict[str, Any]:
        """Serialize Batch Study overview and optional 200-row sheet previews under ``_lock``."""
        with self._lock:
            keys = list(self.study_selected_keys or self.study_results.keys())
            extra_sheet_dfs: dict[str, list[pd.DataFrame]] | None = None
            computed_sheets: set[str] | None = None
            if include_sheets:
                computed_sheets = set(STUDY_PHASE1_SHEETS)
                extra_sheet_dfs = {m: [] for m in STUDY_DOWNSTREAM_MODULES}
                snap_global = copy.deepcopy(self.study_global_snapshot or self._snapshot_current_global_locked())
                completed_rks = [
                    rk for rk in keys
                    if (self.study_results.get(rk) or {}).get("status") in ("ok", "flagged")
                    and (self.study_results.get(rk) or {}).get("base_config_sig") is not None
                ]
                if completed_rks:
                    for mod in STUDY_DOWNSTREAM_MODULES:
                        all_cached = True
                        mod_parts: list[pd.DataFrame] = []
                        for rk in completed_rks:
                            rec_res = self.study_results[rk]
                            ck = build_study_module_cache_key(
                                rk,
                                mod,
                                rec_res.get("base_config_sig"),
                                snap_global,
                                self.study_overrides.get(rk),
                            )
                            entry = self.study_module_cache.get(ck)
                            if entry is None:
                                all_cached = False
                                break
                            df_p = entry.get("df")
                            if df_p is not None and not df_p.empty:
                                mod_parts.append(df_p)
                        if all_cached:
                            computed_sheets.add(mod)
                            extra_sheet_dfs[mod] = mod_parts
            payload = build_study_result_payload(
                keys=keys,
                study_results=self.study_results,
                study_qc_config=self.study_qc_config,
                drilldown_recording_key=self.drilldown_recording_key,
                data_dir=self.data_dir,
                include_sheets=include_sheets,
                extra_sheet_dfs=extra_sheet_dfs,
                computed_sheets=computed_sheets,
            )
            payload["active_reprocess_jobs"] = self._get_active_reprocess_jobs_locked()
            payload["has_processing"] = self._has_active_study_processing_locked()
            payload["has_export_running"] = self._has_active_study_export_locked()
            payload["active_study_export_job_id"] = self._get_running_study_job_id_locked("study_export")
            payload.update(self._summarize_study_resume_locked())
            return payload

    def enter_study_drilldown(
        self,
        recording_key: str,
        segment_idx: int | None = None,
        *,
        _preserve_baseline: bool = False,
    ) -> dict[str, Any]:
        """Load ``recording_key`` with stored overrides onto global baseline and auto-start preprocessing."""
        with self._lock:
            if recording_key not in self.recording_catalog:
                raise FileNotFoundError(f"Recording not found: {recording_key}")
            if self.study_global_snapshot is None:
                self.study_global_snapshot = self._snapshot_current_global_locked()

            self.drilldown_recording_key = recording_key
            self._load_recording_metadata_locked(recording_key, skip_recompute=True)

            g_cfg = self.study_global_snapshot
            rec_ov = copy.deepcopy(self.study_overrides.get(recording_key, {}))

            g_tgt = copy.deepcopy(g_cfg["target_config"])
            for k in ("awake_marker", "window_min", "event_markers", "snap_to_wake", "snap_wake_tol_sec"):
                if k in rec_ov:
                    self.target_config[k] = copy.deepcopy(rec_ov[k])
                elif k in g_tgt:
                    self.target_config[k] = copy.deepcopy(g_tgt[k])
            self.target_config["hypno_markers"] = []
            self.fs = resolve_effective_marker_fs(self.detected_session_fs, rec_ov, g_cfg)

            g_prep = copy.deepcopy(g_cfg["preprocess_config"])
            self.preprocess_config = resolve_study_preprocess_config(
                self.available_channels, g_prep, rec_ov
            )

            g_art = normalize_artifact_config(g_cfg.get("artifact_config"))
            for _, en_k, val_k, _, _, _ in ARTIFACT_CRITERIA_SPECS:
                if val_k in rec_ov:
                    g_art[val_k] = float(rec_ov[val_k])
                if en_k in rec_ov:
                    g_art[en_k] = bool(rec_ov[en_k])
            self.artifact_config = g_art
            self.epoch_len = float(rec_ov.get("epoch_len", g_cfg.get("epoch_len", 4.0)))
            self.spectral_config = copy.deepcopy(g_cfg["spectral_config"])
            self.selected_bands = resolve_selected_bands(
                self.spectral_config["band_preset"],
                float(self.preprocess_config.get("h_freq") or 45.0),
            )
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
            if not _preserve_baseline:
                self.drilldown_entry_settings = self._snapshot_drilldown_settings_locked()
                self.drilldown_entry_overrides = copy.deepcopy(rec_ov)
            ov_payload = self._serialize_session_overview_locked()
            raw_path = self.current_session.get("raw_path") or self.current_session.get("vhdr_path")
            can_prep = bool(raw_path is not None and Path(raw_path).is_file() and not self.awakenings.empty)
            audit = build_override_audit_str(g_cfg, rec_ov)

            self._preprocess_job_seq += 1
            job_id = None
            prep_result_payload: dict[str, Any] | None = None
            if can_prep:
                self.pending_drilldown_state = {"segment_idx": segment_idx}
                prep_key = self._build_current_prep_cache_key_locked(self.preprocess_config)
                cached_prep = self._lookup_preprocessed_cache_locked(prep_key)
                if cached_prep is not None and len(cached_prep.get("segments") or ()) == len(self.awakenings):
                    self._apply_preprocessed_result_locked(
                        cached_prep,
                        snap_win_min=float(self.target_config["window_min"]),
                        snap_cfg=dict(self.preprocess_config),
                        snap_rec_label=self.current_session["label"],
                        cache_hit=True,
                    )
                    prep_result_payload = self.get_preprocess_result()
                else:
                    job_id = self.start_preprocess_job(self.preprocess_config)
            else:
                self.pending_drilldown_state = None

            return sanitize_json_value({
                "overview": ov_payload,
                "job_id": job_id,
                "preprocess_result": prep_result_payload,
                "recording_key": recording_key,
                "recording_label": self.current_session["label"] if self.current_session else recording_key,
                "target_segment_idx": segment_idx,
                "has_overrides": bool(audit),
                "overrides_applied": audit,
                "drilldown_baseline": copy.deepcopy(self.drilldown_entry_settings),
                "global_artifact_config": {
                    **normalize_artifact_config(g_cfg.get("artifact_config")),
                    "epoch_len": float(g_cfg.get("epoch_len", 4.0)),
                },
            })

    def commit_study_drilldown(
        self,
        ui_state: dict[str, Any] | None = None,
        *,
        fast_exit: bool = False,
        background: bool = False,
    ) -> dict[str, Any]:
        """Save sparse diffs vs ``study_global_snapshot``, recompute (inline or background), and restore global defaults."""
        with self._lock:
            rec_key = self.drilldown_recording_key
            if not rec_key or rec_key not in self.recording_catalog:
                self.drilldown_recording_key = None
                self.drilldown_entry_settings = None
                self.drilldown_entry_overrides = None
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
                for _, en_k, val_k, _, _, _ in ARTIFACT_CRITERIA_SPECS:
                    if val_k in ui_state and ui_state[val_k] is not None:
                        self.artifact_config[val_k] = float(ui_state[val_k])
                    if en_k in ui_state and ui_state[en_k] is not None:
                        self.artifact_config[en_k] = bool(ui_state[en_k])
                self.artifact_config = normalize_artifact_config(self.artifact_config)
                if "epoch_len" in ui_state and ui_state["epoch_len"] is not None:
                    self.epoch_len = max(1.0, float(ui_state["epoch_len"]))
                for ui_k, cfg_k in (("rem_eog_ch1", "eog_ch1"), ("rem_eog_ch2", "eog_ch2")):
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

            current_settings = self._snapshot_drilldown_settings_locked()
            existing_res = self.study_results.get(rec_key)
            unchanged = (
                self.drilldown_entry_settings is not None
                and self._drilldown_settings_equal(current_settings, self.drilldown_entry_settings)
                and existing_res is not None
                and existing_res.get("status") in ("ok", "flagged", "error")
            )
            if unchanged:
                if self.drilldown_entry_overrides:
                    self.study_overrides[rec_key] = copy.deepcopy(self.drilldown_entry_overrides)
                else:
                    self.study_overrides.pop(rec_key, None)
                if rec_key not in self.study_selected_keys:
                    self.study_selected_keys.append(rec_key)
                self._preprocess_job_seq += 1
                changed_on_restore = self._restore_global_snapshot_locked(self.study_global_snapshot)
                if changed_on_restore:
                    self.preprocessed_stale = True
                self.drilldown_recording_key = None
                self.pending_drilldown_state = None
                self.drilldown_entry_settings = None
                self.drilldown_entry_overrides = None
                if fast_exit:
                    return {
                        "status": "unchanged",
                        "unchanged": True,
                        "drilldown_recording_key": None,
                    }
                res = self.get_study_result(include_sheets=not background)
                res["unchanged"] = True
                return res

            rec_ov: dict[str, Any] = {}
            g_tgt = g_cfg["target_config"]
            for k in ("awake_marker", "window_min", "event_markers", "snap_to_wake"):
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
            expected_prep = resolve_study_preprocess_config(self.available_channels, g_prep, None)
            if list(self.preprocess_config.get("bad_channels", [])) != expected_prep["bad_channels"]:
                rec_ov["bad_channels"] = list(self.preprocess_config.get("bad_channels", []))
            if list(self.preprocess_config.get("interp_channels", [])) != expected_prep["interp_channels"]:
                rec_ov["interp_channels"] = list(self.preprocess_config.get("interp_channels", []))
            if list(self.preprocess_config.get("ref_channels", [])) != expected_prep["ref_channels"]:
                rec_ov["ref_channels"] = list(self.preprocess_config.get("ref_channels", []))
            for k in ("l_freq", "h_freq", "notch_freq"):
                if abs(float(self.preprocess_config.get(k, 0.0)) - float(expected_prep.get(k, 0.0))) > 1e-6:
                    rec_ov[k] = float(self.preprocess_config.get(k, 0.0))

            g_art = normalize_artifact_config(g_cfg.get("artifact_config"))
            cur_art = normalize_artifact_config(self.artifact_config)
            for _, en_k, val_k, _, _, _ in ARTIFACT_CRITERIA_SPECS:
                if abs(cur_art[val_k] - g_art[val_k]) > 1e-6:
                    rec_ov[val_k] = cur_art[val_k]
                if bool(cur_art[en_k]) != bool(g_art[en_k]):
                    rec_ov[en_k] = bool(cur_art[en_k])
            if abs(float(self.epoch_len) - float(g_cfg.get("epoch_len", 4.0))) > 1e-6:
                rec_ov["epoch_len"] = float(self.epoch_len)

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
            preloaded_prep_res: dict[str, Any] | None = None
            if preloaded is not None and self.preprocess_meta is not None:
                preloaded_prep_res = {
                    "segments": list(preloaded),
                    "raw_sfreq": self.preprocess_meta.get("raw_sfreq"),
                    "raw_offset_sec": self.preprocess_meta.get("raw_offset_sec", 0.0),
                    "bads_dropped": list(self.preprocess_meta.get("excluded_channels") or ()),
                    "valid_interp_chs": list(self.preprocess_meta.get("interpolated_channels") or ()),
                    "interp_notices": list(self.preprocess_meta.get("interp_notices") or ()),
                    "ref_channels": list(self.preprocess_meta.get("ref_channels") or ()),
                    "val_psd": self.filter_val_psd,
                }
            snap_qc = dict(self.study_qc_config)

            if background:
                self._invalidate_study_recording_modules_locked(rec_key)
                if rec_key not in self.study_selected_keys:
                    self.study_selected_keys.append(rec_key)
                gen = self._study_reprocess_seq.get(rec_key, 0) + 1
                self._study_reprocess_seq[rec_key] = gen

                lbl = str(sess.get("label") or rec_key)
                pt, nt = parse_participant_and_night(rec_key, lbl)
                audit_now = build_override_audit_str(g_cfg, rec_ov)
                prev_row = existing_res or {}
                self.study_results[rec_key] = {
                    "recording_key": rec_key,
                    "label": lbl,
                    "participant": pt,
                    "night": nt,
                    "status": "processing",
                    "error_msg": "",
                    "tst_min": prev_row.get("tst_min"),
                    "se_pct": prev_row.get("se_pct"),
                    "overall_clean_pct": None,
                    "n_awakenings": int(prev_row.get("n_awakenings") or (len(preloaded) if preloaded else 0)),
                    "completed_awakenings": 0,
                    "processing_stage": "recalculating",
                    "step_progress": 0.08,
                    "n_flagged": 0,
                    "awakenings_qc": [],
                    "has_overrides": bool(audit_now),
                    "overrides_applied": audit_now,
                    "dfs": {},
                }

                self._preprocess_job_seq += 1
                self._restore_global_snapshot_locked(self.study_global_snapshot)
                self.preprocessed_stale = True
                self.drilldown_recording_key = None
                self.pending_drilldown_state = None
                self.drilldown_entry_settings = None
                self.drilldown_entry_overrides = None

                job_id = self._create_job("study_reprocess", f"Recalculating {lbl}")
                self._active_reprocess_jobs[rec_key] = job_id

                def _reprocess_worker() -> None:
                    try:
                        last_reproc = {"stage": "recalculating", "meta": (None, None, 0)}

                        def _on_rec_progress(prog: dict[str, Any]) -> None:
                            stage = str(prog.get("stage") or "loading")
                            step_prog = round(max(0.0, min(1.0, float(prog.get("step_progress") or 0.0))), 3)
                            prog_n_aw = prog.get("n_awakenings")
                            comp_aw = int(prog.get("completed_awakenings") or 0)
                            with self._lock:
                                if self._study_reprocess_seq.get(rec_key) != gen:
                                    return
                                row = self.study_results.get(rec_key)
                                if row is not None and row.get("status") == "processing":
                                    if prog.get("tst_min") is not None:
                                        row["tst_min"] = prog.get("tst_min")
                                    if prog.get("se_pct") is not None:
                                        row["se_pct"] = prog.get("se_pct")
                                    if prog.get("overall_clean_pct") is not None or stage == "awakenings":
                                        row["overall_clean_pct"] = prog.get("overall_clean_pct")
                                    if prog_n_aw is not None:
                                        row["n_awakenings"] = int(prog_n_aw)
                                    row["completed_awakenings"] = comp_aw
                                    row["n_flagged"] = int(prog.get("n_flagged") or 0)
                                    row["awakenings_qc"] = list(prog.get("awakenings_qc") or [])
                                    row["processing_stage"] = stage
                                    row["step_progress"] = step_prog
                                    n_aw = int(row.get("n_awakenings") or 0)
                                    cur_meta = (row.get("tst_min"), row.get("se_pct"), n_aw)
                                else:
                                    n_aw = int(prog_n_aw or 0)
                                    cur_meta = (None, None, n_aw)

                            if stage == "loading":
                                pct_val = int(round(8.0 * step_prog))
                                sub = f"Recalculating {lbl} (Loading)..."
                            elif stage == "preprocessing":
                                pct_val = int(round(8.0 + 42.0 * step_prog))
                                sub = f"Recalculating {lbl} (Preprocessing {n_aw} awakenings)..."
                            else:
                                pct_val = int(round(50.0 + 48.0 * comp_aw / max(1, n_aw)))
                                sub = f"Recalculating {lbl} (Awakening {comp_aw}/{n_aw})..."

                            should_bump = (
                                (stage != last_reproc["stage"])
                                or (stage == "awakenings")
                                or (cur_meta != last_reproc["meta"])
                            )
                            last_reproc["stage"] = stage
                            last_reproc["meta"] = cur_meta
                            self._update_job(
                                job_id,
                                pct=pct_val,
                                subtitle=sub,
                                completed_count=comp_aw,
                                bump_matrix_rev=should_bump,
                                active_rec_key=rec_key,
                                active_stage=stage,
                                active_step_progress=step_prog,
                                active_completed_aw=comp_aw,
                                active_n_aw=n_aw,
                            )

                        res_rec_bg = process_single_study_recording(
                            rec_key=rec_key,
                            sess=sess,
                            global_cfg=g_cfg,
                            rec_override=rec_ov,
                            qc_cfg=snap_qc,
                            preloaded_segments=preloaded,
                            preloaded_prep_res=preloaded_prep_res,
                            prep_cache_get=self._study_prep_cache_get,
                            prep_cache_put=self._study_prep_cache_put,
                            staging_cache_get=self._study_staging_cache_get,
                            staging_cache_put=self._study_staging_cache_put,
                            on_progress=_on_rec_progress,
                        )
                        with self._lock:
                            if self._study_reprocess_seq.get(rec_key) == gen:
                                self.study_results[rec_key] = res_rec_bg
                            if self._active_reprocess_jobs.get(rec_key) == job_id:
                                self._active_reprocess_jobs.pop(rec_key, None)
                        self._update_job(
                            job_id,
                            pct=100,
                            status="done",
                            subtitle=f"Updated {lbl}",
                            bump_matrix_rev=True,
                            active_rec_key="",
                            active_stage="",
                            active_step_progress=0.0,
                            active_completed_aw=0,
                            active_n_aw=0,
                        )
                    except Exception as exc:
                        with self._lock:
                            if self._study_reprocess_seq.get(rec_key) == gen:
                                row = self.study_results.get(rec_key)
                                if row is not None and row.get("status") == "processing":
                                    row["status"] = "error"
                                    row["error_msg"] = str(exc)
                                    row["processing_stage"] = ""
                                    row["step_progress"] = 0.0
                            if self._active_reprocess_jobs.get(rec_key) == job_id:
                                self._active_reprocess_jobs.pop(rec_key, None)
                        self._update_job(
                            job_id,
                            status="error",
                            error=str(exc),
                            subtitle=f"Recalculation failed: {exc}",
                            bump_matrix_rev=True,
                            active_rec_key="",
                            active_stage="",
                            active_step_progress=0.0,
                            active_completed_aw=0,
                            active_n_aw=0,
                        )

                threading.Thread(target=_reprocess_worker, daemon=True).start()
                res = self.get_study_result(include_sheets=False)
                res["unchanged"] = False
                res["background"] = True
                res["reprocess_job_id"] = job_id
                res["reprocessing_recording_key"] = rec_key
                return res

            self._invalidate_study_recording_modules_locked(rec_key)
            self._study_reprocess_seq[rec_key] = self._study_reprocess_seq.get(rec_key, 0) + 1

        res_rec = process_single_study_recording(
            rec_key=rec_key,
            sess=sess,
            global_cfg=g_cfg,
            rec_override=rec_ov,
            qc_cfg=snap_qc,
            preloaded_segments=preloaded,
            preloaded_prep_res=preloaded_prep_res,
            prep_cache_get=self._study_prep_cache_get,
            prep_cache_put=self._study_prep_cache_put,
            staging_cache_get=self._study_staging_cache_get,
            staging_cache_put=self._study_staging_cache_put,
        )

        with self._lock:
            self.study_results[rec_key] = res_rec
            if rec_key not in self.study_selected_keys:
                self.study_selected_keys.append(rec_key)
            self._restore_global_snapshot_locked(self.study_global_snapshot)
            if not self.study_results:
                self.study_global_snapshot = None
            # Loaded segments in memory still reflect drill-down params rather than restored global defaults.
            self.preprocessed_stale = True
            self.drilldown_recording_key = None
            self.pending_drilldown_state = None
            self.drilldown_entry_settings = None
            self.drilldown_entry_overrides = None
            res = self.get_study_result()
            res["unchanged"] = False
            res["background"] = False
            return res

    def reset_study_drilldown(self, recording_key: str | None = None) -> dict[str, Any]:
        """Clear overrides for ``recording_key`` (or active drill-down) and re-enter at ``active_segment_idx``."""
        with self._lock:
            rk = recording_key or self.drilldown_recording_key
            if not rk or rk not in self.recording_catalog:
                raise ValueError("No active drill-down recording to reset.")
            self.study_overrides.pop(rk, None)
            self._invalidate_study_recording_modules_locked(rk)
        return self.enter_study_drilldown(rk, segment_idx=self.active_segment_idx, _preserve_baseline=True)

    @staticmethod
    def _modules_for_group_figure(figure: str, params: dict[str, Any] | None = None) -> list[str]:
        """Return minimal downstream module list required to render Group Figure ``figure``."""
        fig_k = str(figure or "psd").strip().lower()
        p = params or {}
        if fig_k == "psd":
            return ["bandpower", "aperiodic"]
        if fig_k == "topomap":
            return ["bandpower"]
        if fig_k == "trajectory":
            m = str(p.get("metric") or "SWA")
            if m in ("LZC", "Spectral_Entropy", "Hjorth_Complexity"):
                return ["complexity"]
            if m in ("Heart_Rate", "Chin_EMG_RMS"):
                return ["physiology"]
            return ["trajectory"]
        if fig_k == "spectrogram":
            return ["stft"]
        if fig_k == "biomarker":
            bio = str(p.get("biomarker") or "rem_density_per_min")
            if bio in ("rem_density_per_min", "rem_3s_density_pct", "phasic_rem_pct"):
                return ["rem"]
            if bio in ("spindle_density", "so_density", "so_spindle_mvl"):
                return ["micro"]
            if bio in ("lzc", "spectral_entropy"):
                return ["complexity"]
            if bio == "aperiodic_exponent":
                return ["aperiodic"]
            if bio in ("posterior_hot_zone", "frontal_alpha_asymmetry"):
                return ["asymmetry"]
            if bio in ("heart_rate_bpm", "hrv_rmssd_ms", "rem_atonia_index"):
                return ["physiology"]
            return ["rem"]
        if fig_k == "wpli":
            return ["connectivity"]
        return []

    def _ensure_study_modules_computed(
        self,
        keys: list[str],
        modules: Sequence[str],
        *,
        cancel_event: threading.Event | None = None,
        on_progress: Callable[[dict[str, Any]], None] | None = None,
    ) -> bool:
        """Compute and cache missing Phase 2 ``modules`` for completed study recordings unlocked.

        Returns ``True`` if all recordings finished without cancellation, ``False`` if cancelled.
        """
        req_mods = [m for m in dict.fromkeys(str(x).strip().lower() for x in modules) if m in STUDY_CACHEABLE_MODULES]
        if not req_mods:
            return True

        with self._lock:
            snap_epoch = self._study_export_epoch
            snap_global = copy.deepcopy(self.study_global_snapshot or self._snapshot_current_global_locked())
            snap_qc = dict(self.study_qc_config)
            snap_overrides = copy.deepcopy(self.study_overrides)
            snap_catalog = {k: self.recording_catalog[k] for k in keys if k in self.recording_catalog}
            completed_recs: list[tuple[str, str, str, tuple[Any, ...] | None, int]] = []
            for rk in keys:
                rec_res = self.study_results.get(rk)
                if not rec_res or rec_res.get("status") not in ("ok", "flagged"):
                    continue
                if rk not in snap_catalog:
                    continue
                completed_recs.append((
                    rk,
                    str(rec_res.get("label") or rk),
                    str(rec_res["status"]),
                    rec_res.get("base_config_sig"),
                    int(self._study_reprocess_seq.get(rk, 0)),
                ))

        total = len(completed_recs)
        if total == 0:
            return True

        with self._lock:
            uncached_total = 0
            for rk, _, _, base_sig, _ in completed_recs:
                if base_sig is None:
                    uncached_total += 1
                else:
                    rec_ov = snap_overrides.get(rk)
                    if any(
                        build_study_module_cache_key(rk, m, base_sig, snap_global, rec_ov) not in self.study_module_cache
                        for m in req_mods
                    ):
                        uncached_total += 1

        eta_tracker = RecordingEtaTracker()
        uncached_done = 0

        for idx, (rk, lbl, rec_status, base_sig, rec_seq) in enumerate(completed_recs):
            if cancel_event is not None and cancel_event.is_set():
                return False

            rec_ov = snap_overrides.get(rk)
            with self._lock:
                if base_sig is None:
                    missing = list(req_mods)
                else:
                    missing = [
                        m for m in req_mods
                        if build_study_module_cache_key(rk, m, base_sig, snap_global, rec_ov) not in self.study_module_cache
                    ]

            if not missing:
                if on_progress is not None:
                    rem_uncached = max(0, uncached_total - uncached_done)
                    if rem_uncached <= 0:
                        eta_s, eta_m = (None, "")
                    else:
                        eta_s, eta_m = eta_tracker.estimate(max(0, rem_uncached - 1), 0.0)
                    on_progress({
                        "rec_idx": idx,
                        "total": total,
                        "label": lbl,
                        "cached": True,
                        "rec_frac": 1.0,
                        "eta_sec": eta_s,
                        "eta_mode": eta_m,
                    })
                continue

            rec_t0 = time.monotonic()
            rem_after = max(0, uncached_total - uncached_done - 1)
            if on_progress is not None:
                eta_s, eta_m = eta_tracker.estimate(rem_after, 0.05)
                on_progress({
                    "rec_idx": idx,
                    "total": total,
                    "label": lbl,
                    "cached": False,
                    "rec_frac": 0.05,
                    "completed_awakenings": 0,
                    "n_awakenings": 0,
                    "eta_sec": eta_s,
                    "eta_mode": eta_m,
                })

            def _on_mod_prog(prog: dict[str, Any]) -> None:
                if on_progress is None:
                    return
                comp_aw = int(prog.get("completed_awakenings") or 0)
                n_aw = int(prog.get("n_awakenings") or 0)
                rec_frac = min(0.95, 0.05 + 0.90 * comp_aw / max(1, n_aw))
                eta_s, eta_m = eta_tracker.estimate(rem_after, rec_frac)
                on_progress({
                    "rec_idx": idx,
                    "total": total,
                    "label": lbl,
                    "cached": False,
                    "rec_frac": rec_frac,
                    "completed_awakenings": comp_aw,
                    "n_awakenings": n_aw,
                    "eta_sec": eta_s,
                    "eta_mode": eta_m,
                })

            res_mods = compute_study_recording_modules(
                rec_key=rk,
                sess=snap_catalog[rk],
                global_cfg=snap_global,
                rec_override=rec_ov,
                qc_cfg=snap_qc,
                modules=missing,
                rec_status=rec_status,
                prep_cache_get=self._study_prep_cache_get,
                prep_cache_put=self._study_prep_cache_put,
                staging_cache_get=self._study_staging_cache_get,
                staging_cache_put=self._study_staging_cache_put,
                cancel_check=(cancel_event.is_set if cancel_event is not None else None),
                on_progress=_on_mod_prog,
            )
            if res_mods.get("cancelled") or (cancel_event is not None and cancel_event.is_set()):
                return False

            eta_tracker.record_duration(time.monotonic() - rec_t0)
            uncached_done += 1

            with self._lock:
                if self._study_export_epoch != snap_epoch or self._study_reprocess_seq.get(rk, 0) != rec_seq:
                    return False
                base_sig_final = res_mods.get("base_config_sig") or base_sig
                if rk in self.study_results and self.study_results[rk].get("base_config_sig") is None:
                    self.study_results[rk]["base_config_sig"] = base_sig_final
                tables_map = res_mods.get("tables") or {}
                patches_map = res_mods.get("group_patches") or {}
                for m in missing:
                    ck = build_study_module_cache_key(rk, m, base_sig_final, snap_global, rec_ov)
                    self.study_module_cache[ck] = {
                        "df": tables_map.get(m, pd.DataFrame()),
                        "group_patch": patches_map.get(m, []),
                    }

            if on_progress is not None:
                rem_left = max(0, uncached_total - uncached_done)
                if rem_left <= 0:
                    eta_s, eta_m = (None, "")
                else:
                    eta_s, eta_m = eta_tracker.estimate(rem_left, 1.0)
                on_progress({
                    "rec_idx": idx,
                    "total": total,
                    "label": lbl,
                    "cached": False,
                    "rec_frac": 1.0,
                    "eta_sec": eta_s,
                    "eta_mode": eta_m,
                })

        return True

    def _package_study_export_locked(
        self,
        *,
        fmt: str = "xlsx",
        sheets: list[str] | None = None,
        filename: str | None = None,
        wide_scope: str = "summary",
    ) -> tuple[bytes, str, str, int]:
        """Assemble selected Phase 1 & cached Phase 2 sheets and serialize export bytes (caller holds ``_lock``)."""
        if not self.study_results:
            raise ValueError("Run Batch Study Analysis before exporting.")
        if self._has_active_study_processing_locked():
            raise ValueError("A participant recalculation is still in progress. Please wait a moment for it to finish before exporting.")
        keys = list(self.study_selected_keys or self.study_results.keys())
        sel_sheets = list(self.STUDY_SHEET_LABELS.keys())
        if sheets:
            sel_set = set(sheets)
            sel_sheets = [sk for sk in sel_sheets if sk in sel_set]
        if not sel_sheets:
            raise ValueError("Select at least one sheet to export.")

        snap_global = copy.deepcopy(self.study_global_snapshot or self._snapshot_current_global_locked())
        merged_sheets: list[tuple[str, str, pd.DataFrame]] = []
        for sk in sel_sheets:
            parts: list[pd.DataFrame] = []
            for rk in keys:
                rec_res = self.study_results.get(rk)
                if not rec_res:
                    continue
                if sk in STUDY_PHASE1_SHEETS:
                    df_p = (rec_res.get("dfs") or {}).get(sk)
                elif rec_res.get("status") in ("ok", "flagged"):
                    base_sig = rec_res.get("base_config_sig")
                    if base_sig is None:
                        df_p = None
                    else:
                        ck = build_study_module_cache_key(
                            rk, sk, base_sig, snap_global, self.study_overrides.get(rk)
                        )
                        entry = self.study_module_cache.get(ck)
                        df_p = entry.get("df") if entry is not None else None
                else:
                    df_p = None
                if df_p is not None and not df_p.empty:
                    parts.append(df_p)
            if parts:
                merged_sheets.append((sk, self.STUDY_SHEET_LABELS[sk], pd.concat(parts, ignore_index=True)))

        if not merged_sheets:
            raise ValueError("No rows available to export for the selected sheets.")

        folder_name = Path(self.data_dir).name if self.data_dir else "Study"
        safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", folder_name) or "Onera_Study"

        wide_sheets_map: dict[str, pd.DataFrame] | None = None
        if str(fmt or "xlsx").strip().lower() == "xlsx_wide":
            wide_sheets_map = {sk: df for sk, _, df in merged_sheets}
            # Always supply "qc" to build_wide_awakening_table so QC-flagged rows still highlight.
            if "qc" not in wide_sheets_map:
                qc_parts = [
                    (self.study_results[rk].get("dfs") or {}).get("qc")
                    for rk in keys
                    if self.study_results.get(rk)
                ]
                qc_parts = [p for p in qc_parts if p is not None and not p.empty]
                if qc_parts:
                    wide_sheets_map["qc"] = pd.concat(qc_parts, ignore_index=True)

        return package_multi_table_export(
            merged_sheets,
            fmt=fmt,
            safe_stem=safe_stem,
            summary_suffix="BatchStudy_Master",
            wide_suffix="BatchStudy_Wide",
            wide_sheet_name="BatchStudy_Wide",
            is_study=True,
            highlight_flagged=True,
            wide_scope=wide_scope,
            wide_sheets_map=wide_sheets_map,
            selected_groups=sel_sheets,
            filename=filename,
        )

    def check_study_export_safety(
        self,
        fmt: str = "xlsx",
        sheets: list[str] | None = None,
        save_dir: str = ".",
        filename: str | None = None,
        wide_scope: str = "summary",
    ) -> dict[str, Any]:
        """Pre-flight writability, input-folder, and collision check before Batch Study Phase 2 export."""
        with self._lock:
            if not self.study_results:
                raise ValueError("Run Batch Study Analysis before exporting.")
            sel_sheets = list(self.STUDY_SHEET_LABELS.keys())
            if sheets:
                sel_set = set(sheets)
                sel_sheets = [sk for sk in sel_sheets if sk in sel_set]
            if not sel_sheets:
                raise ValueError("Select at least one sheet to export.")
            folder_name = Path(self.data_dir).name if self.data_dir else "Study"
            safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", folder_name) or "Onera_Study"
            clean_name, fmt_norm = resolve_multi_table_export_filename(
                fmt,
                len(sel_sheets),
                safe_stem,
                "BatchStudy_Master",
                "BatchStudy_Wide",
                filename=filename,
            )
            if fmt_norm == "csv":
                keys = list(self.study_selected_keys or self.study_results.keys())
                snap_global = copy.deepcopy(
                    self.study_global_snapshot or self._snapshot_current_global_locked()
                )
                known_nonempty = 0
                pending_phase2 = 0
                for sk in sel_sheets:
                    has_rows = False
                    has_pending = False
                    for rk in keys:
                        rec_res = self.study_results.get(rk)
                        if not rec_res:
                            continue
                        if sk in STUDY_PHASE1_SHEETS:
                            df_p = (rec_res.get("dfs") or {}).get(sk)
                            if df_p is not None and not df_p.empty:
                                has_rows = True
                                break
                        elif rec_res.get("status") in ("ok", "flagged"):
                            base_sig = rec_res.get("base_config_sig")
                            if base_sig is None:
                                continue
                            ck = build_study_module_cache_key(
                                rk, sk, base_sig, snap_global, self.study_overrides.get(rk)
                            )
                            if ck in self.study_module_cache:
                                df_p = self.study_module_cache[ck].get("df")
                                if df_p is not None and not df_p.empty:
                                    has_rows = True
                                    break
                            else:
                                has_pending = True
                    if has_rows:
                        known_nonempty += 1
                    elif has_pending:
                        pending_phase2 += 1

                max_possible = known_nonempty + pending_phase2
                zip_name, _ = resolve_multi_table_export_filename(
                    "csv",
                    2,
                    safe_stem,
                    "BatchStudy_Master",
                    "BatchStudy_Wide",
                    filename=filename,
                )
                csv_name, _ = resolve_multi_table_export_filename(
                    "csv",
                    1,
                    safe_stem,
                    "BatchStudy_Master",
                    "BatchStudy_Wide",
                    filename=filename,
                )
                if known_nonempty >= 2:
                    target_filenames = [zip_name]
                elif max_possible == 1:
                    target_filenames = [csv_name]
                elif max_possible >= 2:
                    target_filenames = [zip_name] if zip_name == csv_name else [zip_name, csv_name]
                else:
                    target_filenames = [clean_name]
            else:
                target_filenames = [clean_name]
            input_dirs, source_files = self._collect_input_safety_refs_locked(study_mode=True)
        return check_export_safety(
            save_dir or ".",
            target_filenames,
            input_dirs=input_dirs,
            source_files=source_files,
        )

    def start_study_export_job(
        self,
        *,
        mode: str = "save",
        fmt: str = "xlsx",
        sheets: list[str] | None = None,
        save_dir: str | None = None,
        filename: str | None = None,
        wide_scope: str = "summary",
    ) -> str:
        """Start background Phase 2 computation for selected sheets and package/save export."""
        mode_norm = "download" if str(mode or "save").strip().lower() == "download" else "save"
        if mode_norm == "save":
            writable, write_err = check_dir_writable(save_dir or ".", create=True)
            if not writable:
                raise PermissionError(write_err or f"Output folder is not writable: {save_dir}")
        with self._lock:
            if not self.study_results:
                raise ValueError("Run Batch Study Analysis before exporting.")
            if self._has_active_study_processing_locked():
                raise ValueError("A participant recalculation is still in progress. Please wait a moment for it to finish before exporting.")
            if self._has_active_study_export_locked():
                raise ValueError("An export is already in progress.")
            keys = list(self.study_selected_keys or self.study_results.keys())
            sel_sheets = list(self.STUDY_SHEET_LABELS.keys())
            if sheets:
                sel_set = set(sheets)
                sel_sheets = [sk for sk in sel_sheets if sk in sel_set]
            if not sel_sheets:
                raise ValueError("Select at least one sheet to export.")
            downstream_mods = [sk for sk in sel_sheets if sk in STUDY_DOWNSTREAM_MODULES]
            self.study_export_cancel_event.clear()

        job_id = self._create_job("study_export", "Batch Study Export")
        with self._lock:
            self._active_study_export_job_id = job_id

        def _worker() -> None:
            try:
                if downstream_mods:
                    def _on_export_prog(prog: dict[str, Any]) -> None:
                        rec_idx = int(prog.get("rec_idx") or 0)
                        total = max(1, int(prog.get("total") or 1))
                        lbl = str(prog.get("label") or "")
                        rec_frac = float(prog.get("rec_frac") or 0.0)
                        pct_val = int(round(88.0 * (rec_idx + rec_frac) / total))
                        if self.study_export_cancel_event.is_set():
                            sub = f"Stopping export cleanly... ({lbl})"
                            eta_s, eta_m = (None, "")
                        elif prog.get("cached"):
                            sub = f"Reusing cached analyses {rec_idx + 1} of {total}: {lbl}"
                            eta_s = prog.get("eta_sec")
                            eta_m = prog.get("eta_mode") or ""
                        elif int(prog.get("n_awakenings") or 0) > 0:
                            sub = (
                                f"Computing selected analyses {rec_idx + 1} of {total}: {lbl} "
                                f"(Awakening {prog['completed_awakenings']}/{prog['n_awakenings']})..."
                            )
                            eta_s = prog.get("eta_sec")
                            eta_m = prog.get("eta_mode") or ""
                        else:
                            sub = f"Computing selected analyses {rec_idx + 1} of {total}: {lbl}..."
                            eta_s = prog.get("eta_sec")
                            eta_m = prog.get("eta_mode") or ""
                        self._update_job(
                            job_id,
                            pct=pct_val,
                            subtitle=sub,
                            completed_count=rec_idx,
                            eta_sec=eta_s,
                            eta_mode=eta_m,
                        )

                    ok = self._ensure_study_modules_computed(
                        keys,
                        downstream_mods,
                        cancel_event=self.study_export_cancel_event,
                        on_progress=_on_export_prog,
                    )
                    if not ok or self.study_export_cancel_event.is_set():
                        self._update_job(
                            job_id,
                            status="cancelled",
                            subtitle="Export stopped cleanly. No file was written.",
                            eta_sec=None,
                            eta_mode="",
                        )
                        return

                self._update_job(job_id, pct=92, subtitle="Packaging export file...", eta_sec=None, eta_mode="")
                with self._lock:
                    if self.study_export_cancel_event.is_set():
                        self._update_job(
                            job_id,
                            status="cancelled",
                            subtitle="Export stopped cleanly. No file was written.",
                            eta_sec=None,
                            eta_mode="",
                        )
                        return
                    raw_bytes, clean_name, media_type, n_rows = self._package_study_export_locked(
                        fmt=fmt,
                        sheets=sel_sheets,
                        filename=filename,
                        wide_scope=wide_scope,
                    )

                if self.study_export_cancel_event.is_set():
                    self._update_job(
                        job_id,
                        status="cancelled",
                        subtitle="Export stopped cleanly. No file was written.",
                        eta_sec=None,
                        eta_mode="",
                    )
                    return

                if mode_norm == "save":
                    self._update_job(job_id, pct=96, subtitle=f"Writing {clean_name}...", eta_sec=None, eta_mode="")
                    res_meta = finalize_export_output(
                        raw_bytes, clean_name, media_type, n_rows, save_dir=save_dir or "."
                    )
                    assert isinstance(res_meta, dict)
                    self._update_job(
                        job_id,
                        pct=100,
                        status="done",
                        subtitle=f"Saved {clean_name} ({n_rows} rows).",
                        export_result={**res_meta, "mode": "save"},
                        eta_sec=None,
                        eta_mode="",
                    )
                else:
                    with self._lock:
                        self._study_export_artifacts[job_id] = (raw_bytes, clean_name, media_type, n_rows)
                        while len(self._study_export_artifacts) > 2:
                            self._study_export_artifacts.popitem(last=False)
                    self._update_job(
                        job_id,
                        pct=100,
                        status="done",
                        subtitle=f"Prepared {clean_name} ({n_rows} rows).",
                        export_result={"filename": clean_name, "n_rows": n_rows, "mode": "download"},
                        eta_sec=None,
                        eta_mode="",
                    )
            except Exception as exc:
                self._update_job(
                    job_id,
                    status="error",
                    error=str(exc),
                    subtitle=f"Export failed: {exc}",
                    eta_sec=None,
                    eta_mode="",
                )
            finally:
                with self._lock:
                    if self._active_study_export_job_id == job_id:
                        self._active_study_export_job_id = None

        threading.Thread(target=_worker, daemon=True).start()
        return job_id

    def cancel_study_export_job(self) -> dict[str, Any]:
        """Signal cooperative cancellation for an active Batch Study export job."""
        self.study_export_cancel_event.set()
        with self._lock:
            active_id = self._active_study_export_job_id
        if active_id:
            self._update_job(active_id, subtitle="Stopping export cleanly...", eta_sec=None, eta_mode="")
        return {"cancelling": True, "stopping": True}

    def get_study_export_artifact(self, job_id: str) -> tuple[bytes, str, str]:
        """Pop and return ``(raw_bytes, clean_name, media_type)`` for a completed download export job."""
        with self._lock:
            art = self._study_export_artifacts.pop(job_id, None)
        if art is None:
            raise FileNotFoundError("Export file is no longer available. Please run export again.")
        raw_bytes, clean_name, media_type, _ = art
        return raw_bytes, clean_name, media_type

    def export_study_master(
        self,
        fmt: str = "xlsx",
        sheets: list[str] | None = None,
        save_dir: str | None = None,
        filename: str | None = None,
        wide_scope: str = "summary",
    ) -> tuple[bytes, str, str] | dict[str, Any]:
        """Compute missing selected sheets on demand and export (download tuple or save dict)."""
        with self._lock:
            if not self.study_results:
                raise ValueError("Run Batch Study Analysis before exporting.")
            if self._has_active_study_processing_locked():
                raise ValueError("A participant recalculation is still in progress. Please wait a moment for it to finish before exporting.")
            keys = list(self.study_selected_keys or self.study_results.keys())
            sel_sheets = list(self.STUDY_SHEET_LABELS.keys())
            if sheets:
                sel_set = set(sheets)
                sel_sheets = [sk for sk in sel_sheets if sk in sel_set]
            if not sel_sheets:
                raise ValueError("Select at least one sheet to export.")
            downstream_mods = [sk for sk in sel_sheets if sk in STUDY_DOWNSTREAM_MODULES]

        if downstream_mods:
            self._ensure_study_modules_computed(keys, downstream_mods)

        with self._lock:
            raw_bytes, clean_name, media_type, n_rows = self._package_study_export_locked(
                fmt=fmt,
                sheets=sel_sheets,
                filename=filename,
                wide_scope=wide_scope,
            )

        return finalize_export_output(raw_bytes, clean_name, media_type, n_rows, save_dir=save_dir)

    def _collect_study_group_cache_locked(self, modules: Sequence[str] | None = None) -> list[dict[str, Any]]:
        """Assemble Group Figures entries across completed recordings from Phase 2 module caches (caller holds ``_lock``)."""
        keys = list(self.study_selected_keys or self.study_results.keys())
        mods = list(modules or STUDY_CACHEABLE_MODULES)
        snap_global = copy.deepcopy(self.study_global_snapshot or self._snapshot_current_global_locked())
        items: list[dict[str, Any]] = []
        for rk in keys:
            r = self.study_results.get(rk)
            if not r or r.get("status") in ("pending", "processing", "error"):
                continue
            base_sig = r.get("base_config_sig")
            patch_lists: list[list[dict[str, Any]]] = []
            if base_sig is not None:
                rec_ov = self.study_overrides.get(rk)
                for m in mods:
                    ck = build_study_module_cache_key(rk, m, base_sig, snap_global, rec_ov)
                    entry = self.study_module_cache.get(ck)
                    if entry is not None and entry.get("group_patch"):
                        patch_lists.append(entry["group_patch"])
            if patch_lists:
                items.extend(merge_study_group_entries(patch_lists))
            elif r.get("group_cache"):
                items.extend(r["group_cache"])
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
        """Ensure required modules are cached, assemble group entries, and compute participant-first group figure."""
        needed_mods = self._modules_for_group_figure(figure, params)
        with self._lock:
            if not self.study_results:
                return {"status": "empty", "message": "Run Batch Study Analysis first."}
            if self._has_active_study_processing_locked():
                return {"status": "empty", "message": "Waiting for participant recalculation to finish..."}
            keys = list(self.study_selected_keys or self.study_results.keys())

        if needed_mods:
            self._ensure_study_modules_computed(keys, needed_mods)

        with self._lock:
            items = self._collect_study_group_cache_locked(needed_mods)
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
        """Compute group figure summary statistics and serialize to UTF-8-SIG CSV or single-sheet XLSX."""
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
            sanitize_df_for_csv(df).to_csv(index=False).encode("utf-8-sig"),
            f"{safe_stem}_Group_{safe_fig}_Stats.csv",
            "text/csv; charset=utf-8",
        )

    @staticmethod
    def _freeze_cfg(obj: Any) -> Any:
        """Recursively convert dicts and sequences into sorted hashable tuples for cache keys."""
        if isinstance(obj, dict):
            return tuple((str(k), PreAwakeningManager._freeze_cfg(v)) for k, v in sorted(obj.items()))
        if isinstance(obj, (list, tuple)):
            return tuple(PreAwakeningManager._freeze_cfg(v) for v in obj)
        return obj

    def _ensure_within_subject_cache_locked(self, module_needed: str) -> list[dict[str, Any]]:
        """Build/reuse ``within_subject_cache`` (eager spectral/asym) and lazily populate ``module_needed`` (caller holds ``_lock``)."""
        if not self.preprocessed_segments:
            raise ValueError("Run Signal Pre-Processing first.")

        # Lazy module configs (micro, rem, complexity, physiology, tfr) are tracked per-module inside
        # populate_within_subject_lazy_module so parameter tweaks avoid rebuilding the whole cache.
        cache_key = (
            self.current_recording_id or "",
            len(self.preprocessed_segments),
            float(self.epoch_len),
            float(self.fs),
            self._freeze_cfg(self.target_config),
            self._freeze_cfg(self.preprocess_config),
            self._freeze_cfg(self.artifact_config),
            self._freeze_cfg(self.spectral_config),
            self._freeze_cfg(self.aperiodic_config),
            self._freeze_cfg(self.trajectory_config),
        )

        if self.within_subject_cache is None or self.within_subject_cache_key != cache_key:
            entries: list[dict[str, Any]] = []
            rec_label = self.current_session["label"] if self.current_session else ""
            participant, night = parse_participant_and_night(self.current_recording_id or rec_label, rec_label)
            ep_dur = float(self.epoch_len)
            h_freq = float(self.preprocess_config.get("h_freq") or 45.0)
            notch_freq = self._cfg_notch_freq()
            is_rel = "Relative" in self.spectral_config["power_norm"]
            use_med = "Median" in self.spectral_config["psd_agg"]
            sel_bands = list(self.selected_bands)
            event_markers = list(self.target_config.get("event_markers") or [])
            awake_marker = str(self.target_config.get("awake_marker", ""))
            eager_groups = {"bandpower", "aperiodic", "trajectory", "asymmetry"}

            for aw_i, seg in enumerate(self.preprocessed_segments):
                aw_res = process_awakening_segment(
                    aw_i=aw_i,
                    seg=seg,
                    awakenings=self.awakenings,
                    df_stages=self.df_stages,
                    df_markers=self.df_markers,
                    summary_df=self.summary_df,
                    fs=self.fs,
                    awake_marker=awake_marker,
                    event_markers=event_markers,
                    ep_dur=ep_dur,
                    artifact_config=self.artifact_config,
                    h_freq=h_freq,
                    notch_freq=notch_freq,
                    selected_bands=sel_bands,
                    power_norm=self.spectral_config["power_norm"],
                    is_relative=is_rel,
                    use_median=use_med,
                    aperiodic_config=self.aperiodic_config,
                    trajectory_config=self.trajectory_config,
                    micro_config=self.micro_config,
                    rem_config=self.rem_config,
                    complexity_config=self.complexity_config,
                    physiology_config=self.physiology_config,
                    rec_label=rec_label,
                    groups=eager_groups,
                    participant=participant,
                    night=night,
                    recording_key=self.current_recording_id or rec_label,
                    include_regional_bandpower=False,
                    include_study_qc_cols=False,
                    traj_channels=self.trajectory_config.get("channels") or None,
                    build_group_entry=True,
                    keep_ctx=True,
                    tolerant=False,
                )
                if aw_res["group_entry"] is not None:
                    entries.append(aw_res["group_entry"])

            self.within_subject_cache = entries
            self.within_subject_cache_key = cache_key

        rec_label = self.current_session["label"] if self.current_session else ""
        ep_dur = float(self.epoch_len)
        h_freq = float(self.preprocess_config.get("h_freq") or 45.0)
        notch_freq = self._cfg_notch_freq()
        for entry in self.within_subject_cache:
            populate_within_subject_lazy_module(
                entry,
                module_needed,
                ep_dur=ep_dur,
                h_freq=h_freq,
                notch_freq=notch_freq,
                rec_label=rec_label,
                fs=self.fs,
                awakenings=self.awakenings,
                df_stages=self.df_stages,
                complexity_config=self.complexity_config,
                micro_config=self.micro_config,
                rem_config=self.rem_config,
                physiology_config=self.physiology_config,
                tfr_config=self.tfr_config,
            )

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
        """Sync module ``params`` under ``_lock``, ensure cache/lazy module, and aggregate unlocked."""
        with self._lock:
            p = dict(params or {})
            if module == "spectral":
                if p.get("ap_fmin") is not None or p.get("ap_fmax") is not None:
                    lo = max(0.5, float(p.get("ap_fmin") if p.get("ap_fmin") is not None else self.aperiodic_config.get("fmin", 1.0)))
                    hi = max(lo + 4.0, float(p.get("ap_fmax") if p.get("ap_fmax") is not None else self.aperiodic_config.get("fmax", 40.0)))
                    self.aperiodic_config = {"fmin": lo, "fmax": hi}
            elif module == "trajectory":
                if p.get("bin_sec") is not None:
                    self.trajectory_config["bin_sec"] = float(p["bin_sec"])
                if "channels" in p and p["channels"] is not None:
                    self.trajectory_config["channels"] = list(p["channels"] or [])
            elif module == "micro":
                if p.get("sp_fmin") is not None:
                    self.micro_config["sp_fmin"] = float(p["sp_fmin"])
                if p.get("sp_fmax") is not None:
                    self.micro_config["sp_fmax"] = float(p["sp_fmax"])
            elif module == "rem":
                for mk in ("eog_ch1", "eog_ch2"):
                    if p.get(mk) is not None:
                        self.rem_config[mk] = str(p[mk])
                for mk in ("min_amp_uv", "dur_min", "dur_max"):
                    if p.get(mk) is not None:
                        self.rem_config[mk] = float(p[mk])
                if "rem_only" in p and p["rem_only"] is not None:
                    self.rem_config["rem_only"] = bool(p["rem_only"])
            elif module == "complexity":
                if p.get("bin_sec") is not None:
                    self.complexity_config["bin_sec"] = float(p["bin_sec"])
            elif module == "physiology":
                for mk in ("ecg_ch", "emg_ch", "resp_ch"):
                    if p.get(mk) is not None:
                        self.physiology_config[mk] = str(p[mk])
            elif module == "spectrogram":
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
