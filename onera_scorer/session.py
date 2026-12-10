"""Thread-safe session state, single-session RAM cache, background job runner, binary packet framing, and exports.

Channel-level Int16 waveform quantization lives in ``scoring_pipeline.py``; this
module owns edit/undo history, lazy channel caching, packet assembly, and export
orchestration for SleepScorer.
"""

from __future__ import annotations

import datetime
import json
import math
import struct
import threading
import time
import uuid
from fractions import Fraction
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import signal as scipy_signal

from onera_common.path_safety import atomic_write_text, check_dir_writable, check_export_safety
from onera_common.paths import default_start_dir as _default_start_dir
from onera_common.paths import normalize_user_path as _normalize_user_path
from onera_prefs import get_pref, set_prefs

from .hypnogram_export import build_hypnogram_image_filename, render_hypnogram_image
# Import eeg_io before scoring_pipeline (which imports mne) so MNE_USE_NUMBA=false is applied first.
from .eeg_io import (
    EMG_BINS_PER_EP,
    MAX_SMOOTH_PTS_PER_EP,
    SMOOTH_RESAMPLE_PTS,
    build_export_content,
    build_hypnogram_events,
    build_scored_epochs_df,
    build_sidecar_payload,
    classify_sleep_channels,
    compute_channel_defaults,
    compute_wake_overrides,
    detect_vhdr_metadata,
    discover_saved_scorings,
    extract_recording_events,
    extract_vmrk_events,
    format_epoch_overlay,
    format_hms,
    get_recording_stem,
    normalize_export_fmt_key,
    normalize_stage,
    prepare_display_waveforms,
    read_raw_eeg,
    resolve_export_filename,
    scan_recordings,
)
from .scoring_pipeline import (
    assemble_referenced_channels,
    build_auto_base_df,
    build_channel_meta_entry,
    build_consensus_base_df,
    build_manual_base_df,
    encode_channel_waveforms_int16,
    parse_scoring_mode,
    reconcile_auto_resume_edits,
    resolve_channel_plan,
    run_yasa_consensus_passes,
    stream_missing_raw_channels,
)


def _effective_meas_date(raw_hdr) -> datetime.datetime | None:
    """Shift ``meas_date`` by ``raw_hdr.first_time`` so sample 0 matches cropped ``.fif`` clock time (fallback unshifted)."""
    mdate = raw_hdr.info.get("meas_date")
    first_t = float(getattr(raw_hdr, "first_time", 0.0) or 0.0)
    if mdate is not None and abs(first_t) > 1e-6:
        try:
            return mdate + datetime.timedelta(seconds=first_t)
        except Exception:
            return mdate
    return mdate


class SessionManager:
    """Manages active recording metadata, RAM caches, scoring jobs, edits/undo, and exports.

    Concurrency & isolation:
        ``_lock`` (``RLock``) protects recording metadata, ``data_cache``,
        ``scored_bundle``, and edit/undo stores; ``_jobs_lock`` (``Lock``)
        protects ``jobs`` so status/SSE polling never blocks behind scoring.
        ``data_cache`` caches one recording keyed by ``file_key``; per-session
        edits isolate via ``session_key = "{recording_id}__{scoring_mode}"``.
    """

    def __init__(self) -> None:
        """Initialize locks, caches, and saved folder prefs; auto-scan & select first recording if present."""
        # Keep _jobs_lock separate from _lock so /api/score/status and SSE progress polls never block on scoring.
        self._lock = threading.RLock()
        self._jobs_lock = threading.Lock()
        default_dir = _default_start_dir()
        saved_data_dir = get_pref("scorer", "data_dir")
        saved_output_dir = get_pref("scorer", "output_dir")
        self.data_dir: str = saved_data_dir or default_dir
        self.output_dir: str = saved_output_dir or saved_data_dir or default_dir
        self.saved_path_missing: bool = False
        self.scanned: bool = False
        self.recording_catalog: dict[str, Path] = {}
        self.selected_recording: dict[str, object] | None = None
        self.discovered_scorings: dict[str, Path] = {}

        self.data_cache: dict[str, object] = {
            "file_key": None,
            "sfreq": None,
            "n_times": 0,
            "meas_date": None,
            "all_ch_names": [],
            "channels": {},
            "yasa_passes": {},
            "wave_cache_key": None,
            "wave_cache": None,
            "disp_channels": {},
            "disp_finite": {},
        }
        self._wave_grid_cache: dict[
            int,
            tuple[bool, np.ndarray | None, np.ndarray | None, np.ndarray | None, np.ndarray | None],
        ] = {}

        self.scored_bundle: dict[str, object] | None = None
        self.manual_edits: dict[str, dict[int, str]] = {}
        self.ma_flags: dict[str, set[int]] = {}
        self.ma_reviewed: dict[str, set[int]] = {}
        self.undo_history: dict[str, list[tuple[str, dict]]] = {}
        self.jobs: dict[str, dict[str, object]] = {}

        # Restore last-used folders from .onera_prefs.json; flag missing drives without failing boot.
        if saved_data_dir:
            try:
                saved_path = _normalize_user_path(saved_data_dir, ".")
                if saved_path.is_dir():
                    res = self.scan_directories(self.data_dir, self.output_dir, persist=False)
                    recs = res.get("recordings") if isinstance(res, dict) else None
                    if isinstance(recs, list) and recs:
                        self.select_recording(str(recs[0]))
                else:
                    self.saved_path_missing = True
            except Exception:
                pass

    def _clear_data_cache_locked(self) -> None:
        """Clear cached raw/YASA/display arrays (caller must hold ``self._lock`` and refresh ``file_key``)."""
        self.data_cache["channels"].clear()  # type: ignore[union-attr]
        self.data_cache["yasa_passes"].clear()  # type: ignore[union-attr]
        self.data_cache["disp_channels"].clear()  # type: ignore[union-attr]
        self.data_cache["disp_finite"].clear()  # type: ignore[union-attr]
        self.data_cache["wave_cache_key"] = None
        self.data_cache["wave_cache"] = None

    def get_initial_state(self) -> dict[str, object]:
        """Return thread-safe UI bootstrap snapshot (dirs, recording catalog, selection, active session flag)."""
        with self._lock:
            has_bundle = self.scored_bundle is not None and not self.scored_bundle["base_epochs_df"].empty  # type: ignore[union-attr]
            return {
                "data_dir": self.data_dir,
                "output_dir": self.output_dir,
                "saved_path_missing": self.saved_path_missing,
                "scanned": self.scanned,
                "recordings": list(self.recording_catalog.keys()),
                "selected_recording": self._serialize_selected_recording(self.selected_recording) if self.selected_recording else None,
                "has_session": has_bundle,
            }

    def scan_directories(self, data_dir_str: str, output_dir_str: str, persist: bool = True) -> dict[str, object]:
        """Normalize ``data_dir``/``output_dir``, scan recordings, update catalog, and optionally persist prefs."""
        data_dir = _normalize_user_path(data_dir_str, ".")
        output_dir = _normalize_user_path(output_dir_str, str(data_dir)) if str(output_dir_str or "").strip() else data_dir

        exists = data_dir.exists()
        catalog = scan_recordings(data_dir) if exists else {}

        warning = None
        if not exists:
            warning = f"Directory not found: {data_dir}"
        elif not catalog:
            warning = (
                "No supported EEG/PSG recordings (.vhdr, .edf, .bdf, .fif, .set, .gdf) "
                f"found in {data_dir}"
            )

        with self._lock:
            self.data_dir = str(data_dir)
            self.output_dir = str(output_dir)
            self.saved_path_missing = False
            self.scanned = True
            self.recording_catalog = catalog
            if not catalog:
                self.selected_recording = None

        # Persist only existing raw directories so typos or unmounted drives do not overwrite prefs.
        if persist and exists:
            set_prefs("scorer", {"data_dir": str(data_dir), "output_dir": str(output_dir)})

        return {
            "data_dir": str(data_dir),
            "output_dir": str(output_dir),
            "recordings": list(catalog.keys()),
            "count": len(catalog),
            "warning": warning,
        }

    def _refresh_discovered_scorings(self, rec: dict[str, object]) -> list[dict[str, object]]:
        """Discover saved scorings for ``rec``, cache ``{disc_id: Path}``, and return public metadata without ``_path``."""
        with self._lock:
            output_dir = _normalize_user_path(self.output_dir, ".")
        items = discover_saved_scorings(
            Path(str(rec["eeg_path"])),
            str(rec["recording_id"]),
            output_dir,
        )
        path_map: dict[str, Path] = {}
        public_items: list[dict[str, object]] = []
        for item in items:
            item_id = str(item["id"])
            path_map[item_id] = Path(item["_path"])  # type: ignore[arg-type]
            public_items.append({k: v for k, v in item.items() if k != "_path"})
        with self._lock:
            self.discovered_scorings = path_map
        return public_items

    def _serialize_selected_recording(self, rec: dict[str, object]) -> dict[str, object]:
        """Serialize internal recording info (``duration_sec`` [s], ``n_epochs_est`` [30 s], ``sfreq_detected`` [Hz])."""
        return {
            "recording_key": rec["recording_key"],
            "recording_id": rec["recording_id"],
            "recording_label": rec["recording_label"],
            "filename": Path(str(rec["eeg_path"])).name,
            "duration_sec": rec["duration_sec"],
            "duration_hms": format_hms(float(rec["duration_sec"])),  # type: ignore[arg-type]
            "n_epochs_est": int(float(rec["duration_sec"]) // 30.0),  # type: ignore[arg-type]
            "n_channels": len(rec["ch_names"]),  # type: ignore[arg-type]
            "sfreq_detected": rec["sfreq_detected"],
            "ch_names": rec["ch_names"],
            "marker_labels": rec["marker_labels"],
            "defaults": rec["defaults"],
            "saved_scorings": rec.get("saved_scorings", []),
        }

    def select_recording(self, rec_key: str) -> dict[str, object]:
        """Read recording header (``preload=False``), resolve ``sfreq`` (Hz) and ``meas_date``, and extract events/defaults."""
        with self._lock:
            eeg_path = self.recording_catalog.get(rec_key)
            data_dir = Path(self.data_dir)
        if eeg_path is None:
            raise ValueError(f"Recording not found in catalog: {rec_key}")
        if not eeg_path.exists():
            raise FileNotFoundError(f"Recording not found: {eeg_path}")

        try:
            rel_rec = eeg_path.relative_to(data_dir)
            rec_id = rel_rec.as_posix()
            stem_rec = get_recording_stem(eeg_path)
            rec_label = stem_rec if rel_rec.parent == Path(".") else f"{rel_rec.parent.as_posix()}/{stem_rec}"
        except ValueError:
            rec_id = eeg_path.name
            rec_label = get_recording_stem(eeg_path)

        raw_hdr = read_raw_eeg(eeg_path, preload=False)
        ch_names = list(raw_hdr.ch_names)
        mne_sf = float(raw_hdr.info["sfreq"])
        duration_sec = float(raw_hdr.n_times / mne_sf) if mne_sf > 0 else 0.0
        if eeg_path.suffix.lower() == ".vhdr":
            vhdr_meta = detect_vhdr_metadata(eeg_path)
            raw_sf_meta = vhdr_meta.get("sfreq")
            sf_meta = float(raw_sf_meta) if isinstance(raw_sf_meta, (int, float)) else 0.0
            sf_cand = sf_meta if sf_meta > 0 else (mne_sf if mne_sf > 0 else 500.0)
        else:
            # Guard against corrupted or zero header sampling rates with a 500 Hz fallback.
            sf_cand = mne_sf if mne_sf > 0 else 500.0
        detected_fs: int | float = int(round(sf_cand)) if abs(sf_cand - round(sf_cand)) < 1e-6 else round(sf_cand, 4)
        meas_date = _effective_meas_date(raw_hdr)

        df_vmrk, _ = extract_recording_events(eeg_path, raw_hdr, mne_sf if mne_sf > 0 else float(detected_fs))
        marker_labels: list[str] = []
        if not df_vmrk.empty:
            non_stage = df_vmrk[
                ~df_vmrk["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)
            ]
            marker_labels = sorted(
                str(m).strip()
                for m in non_stage["Description"].dropna().unique()
                if str(m).strip() != ""
            )
            if meas_date is None:
                # Fall back to BrainVision New Segment Date (YYYYMMDDHHMMSS prefix) when MNE omits meas_date.
                new_segs = df_vmrk[df_vmrk["Type"].str.contains("New Segment", case=False, na=False)]
                if not new_segs.empty:
                    d_str = str(new_segs.iloc[0].get("Date", "")).strip()
                    if len(d_str) >= 14 and d_str[:14].isdigit():
                        try:
                            meas_date = datetime.datetime.strptime(d_str[:14], "%Y%m%d%H%M%S")
                        except Exception:
                            pass

        defaults = compute_channel_defaults(ch_names, marker_labels)
        rec_info: dict[str, object] = {
            "recording_key": rec_key,
            "eeg_path": eeg_path,
            "recording_id": rec_id,
            "recording_label": rec_label,
            "ch_names": ch_names,
            "duration_sec": duration_sec,
            "sfreq_detected": detected_fs,
            "meas_date": meas_date,
            "df_vmrk": df_vmrk,
            "marker_labels": marker_labels,
            "defaults": defaults,
        }
        rec_info["saved_scorings"] = self._refresh_discovered_scorings(rec_info)
        with self._lock:
            self.selected_recording = rec_info
        return self._serialize_selected_recording(rec_info)

    def ensure_display_channel(self, ch_name: str) -> dict[str, object] | None:
        """Lazily load, re-reference, filter, and cache a display channel at the session display sampling rate."""
        if not ch_name:
            return None
        with self._lock:
            bundle = self.scored_bundle
            if not bundle:
                return None
            refs = list(bundle.get("committed_refs") or [])  # type: ignore[arg-type]
            ref_key = tuple(sorted(refs))
            disp_sf = float(bundle.get("disp_sfreq") or 200.0)  # type: ignore[arg-type]
            overrides = bundle.get("committed_type_overrides") or {}
            ctype = str(
                overrides.get(ch_name)  # type: ignore[union-attr]
                or classify_sleep_channels([ch_name], ref_chs=refs).get(ch_name, "eeg")
            ).lower()
            fk = bundle.get("committed_file_key")
            ck = (ch_name, ctype, round(disp_sf, 3), ref_key)
            disp_cache: dict = self.data_cache.setdefault("disp_channels", {})  # type: ignore[assignment]
            disp_finite: dict = self.data_cache.setdefault("disp_finite", {})  # type: ignore[assignment]
            if self.data_cache.get("file_key") == fk and ck in disp_cache:
                w1, y1 = disp_cache[ck]
                if ck not in disp_finite:
                    disp_finite[ck] = bool(np.isfinite(w1).all())
                return build_channel_meta_entry(
                    ch_name, ctype, float(y1), wave=w1, all_finite=bool(disp_finite[ck])
                )

            base_chs = list(bundle.get("display_chs") or [])  # type: ignore[arg-type]
            if ch_name in base_chs:
                bi = base_chs.index(ch_name)
                w_uv_arr = bundle.get("wave_uv")
                ylims_arr = bundle.get("ch_ylims") or []
                types_arr = bundle.get("display_types") or []
                if w_uv_arr is not None and bi < len(w_uv_arr):  # type: ignore[arg-type]
                    b_type = str(types_arr[bi]).lower() if bi < len(types_arr) else ctype  # type: ignore[index]
                    b_ylim = float(ylims_arr[bi]) if bi < len(ylims_arr) else 100.0  # type: ignore[index]
                    w1 = w_uv_arr[bi]  # type: ignore[index]
                    b_ck = (ch_name, b_type, round(disp_sf, 3), ref_key)
                    is_fin = bool(np.isfinite(w1).all())
                    if fk is not None and self.data_cache.get("file_key") == fk:
                        disp_cache[b_ck] = (w1, b_ylim)
                        disp_finite[b_ck] = is_fin
                    return build_channel_meta_entry(ch_name, b_type, b_ylim, wave=w1, all_finite=is_fin)

            eeg_path_str = bundle.get("committed_eeg_path")
            if not eeg_path_str:
                return None
            eeg_path = Path(str(eeg_path_str))
            if not eeg_path.exists():
                return None

            if self.data_cache.get("file_key") != fk or int(self.data_cache.get("n_times") or 0) <= 0:  # type: ignore[arg-type]
                self._clear_data_cache_locked()
                hdr = read_raw_eeg(eeg_path, preload=False)
                self.data_cache["file_key"] = fk
                self.data_cache["sfreq"] = float(hdr.info["sfreq"])
                self.data_cache["n_times"] = int(hdr.n_times)
                self.data_cache["meas_date"] = _effective_meas_date(hdr)
                self.data_cache["all_ch_names"] = list(hdr.ch_names)

            raw_sf = float(bundle.get("committed_raw_sfreq") or self.data_cache.get("sfreq") or disp_sf)  # type: ignore[arg-type]
            n_times = int(self.data_cache.get("n_times") or 0)  # type: ignore[arg-type]
            all_names = list(self.data_cache.get("all_ch_names") or [])  # type: ignore[arg-type]
            raw_channels: dict = self.data_cache["channels"]  # type: ignore[assignment]
            if n_times <= 0 or (ch_name not in all_names and ch_name not in raw_channels):
                return None

            need_raw = [ch_name] + (refs if ctype == "eeg" else [])
            need_raw = list(dict.fromkeys(c for c in need_raw if not all_names or c in all_names))
            # Stream 10-min float32 chunks directly to avoid MNE preload float64 RAM spikes.
            stream_missing_raw_channels(eeg_path, raw_channels, need_raw, n_times, raw_sf)

            if ch_name not in raw_channels:
                return None

            data_1, _ = assemble_referenced_channels(
                raw_channels, [ch_name], refs, n_times, type_overrides={ch_name: ctype}
            )

            # Polyphase-resample lazy channels to disp_sfreq so all visible traces stay sample-aligned.
            if abs(disp_sf - raw_sf) > 0.05 and raw_sf > 0.0:
                if abs(disp_sf - round(disp_sf)) < 1e-3 and abs(raw_sf - round(raw_sf)) < 1e-3:
                    frac = Fraction(int(round(disp_sf)), int(round(raw_sf)))
                else:
                    frac = Fraction(disp_sf / raw_sf).limit_denominator(1000)
                data_1 = scipy_signal.resample_poly(data_1, frac.numerator, frac.denominator, axis=-1).astype(
                    np.float32, copy=False
                )

            w_arr, _, _, _, y_arr = prepare_display_waveforms(data_1, disp_sf, [ctype], ch_names=[ch_name])
            w1 = w_arr[0]
            y1 = float(y_arr[0])
            is_fin = bool(np.isfinite(w1).all())
            disp_cache[ck] = (w1, y1)
            disp_finite[ck] = is_fin
            return build_channel_meta_entry(ch_name, ctype, y1, wave=w1, all_finite=is_fin)

    def start_scoring_job(
        self,
        config: dict[str, object],
        resume_bytes: bytes | None = None,
        resume_filename: str | None = None,
        scorer1_bytes: bytes | None = None,
        scorer1_filename: str | None = None,
        scorer2_bytes: bytes | None = None,
        scorer2_filename: str | None = None,
    ) -> str:
        """Validate config/uploads, register a background scoring job, and return its 12-char hex ``job_id``."""
        with self._lock:
            rec = dict(self.selected_recording) if self.selected_recording else None
            output_dir = _normalize_user_path(self.output_dir, ".")

        mode = str(config.get("mode") or "auto").lower()
        is_consensus_run = mode == "consensus"
        consensus_with_yasa = is_consensus_run and bool(config.get("consensus_with_yasa", False))
        is_resume_run = mode == "resume"
        resume_with_yasa = is_resume_run and bool(config.get("resume_with_yasa", False))
        is_yasa_run = (mode == "auto") or resume_with_yasa or consensus_with_yasa
        is_manual_channels = (
            (mode == "manual")
            or (is_resume_run and not resume_with_yasa)
            or (is_consensus_run and not consensus_with_yasa)
        )

        if rec is None:
            raise ValueError("No EEG/PSG recording selected.")
        if is_consensus_run and (
            not scorer1_bytes or not scorer1_filename or not scorer2_bytes or not scorer2_filename
        ):
            raise ValueError(
                "Please select both Scorer 1 and Scorer 2 scoring files before starting Consensus Mode."
            )
        resume_source_path: str | None = None
        if is_resume_run and (not resume_bytes or not resume_filename) and config.get("resume_session_id"):
            disc_id = str(config.get("resume_session_id"))
            with self._lock:
                disc_path = self.discovered_scorings.get(disc_id)
            if disc_path is None or not disc_path.is_file():
                raise ValueError(
                    "Selected saved session file is no longer available on disk. "
                    "Please re-scan or browse for the file."
                )
            resume_bytes = disc_path.read_bytes()
            resume_filename = disc_path.name
            resume_source_path = str(disc_path)
        if is_resume_run and (not resume_bytes or not resume_filename):
            raise ValueError(
                "Please select a detected session or browse for a scoring file "
                "(.Markers, .txt, .tsv, .csv, .vmrk, or .onera.json) before clicking Resume / Edit Scoring."
            )
        if is_yasa_run and not config.get("primary_eeg"):
            raise ValueError("No primary EEG channel selected.")

        if is_consensus_run:
            bar_title = (
                "Comparing Two Scorers + YASA 3rd Opinion"
                if consensus_with_yasa
                else "Comparing Two Scorers (Consensus Mode)"
            )
        elif is_resume_run:
            bar_title = "Resuming Saved Scoring with YASA" if resume_with_yasa else "Resuming Saved Sleep Scoring"
        else:
            bar_title = "Preparing Manual Sleep Scoring" if is_manual_channels else "Running Automated Sleep Scoring"

        job_id = uuid.uuid4().hex[:12]
        with self._jobs_lock:
            # Prune older completed jobs once >= 16 entries accumulate while keeping recent jobs pollable.
            if len(self.jobs) >= 16:
                stale = [
                    jid
                    for jid, jinfo in self.jobs.items()
                    if jinfo.get("status") in ("done", "error")
                ]
                for jid in stale[:-8]:
                    self.jobs.pop(jid, None)
            self.jobs[job_id] = {
                "job_id": job_id,
                "status": "running",
                "pct": 0,
                "title": bar_title,
                "subtitle": "Checking recording & cache...",
                "error": None,
            }

        thread = threading.Thread(
            target=self._run_scoring_job,
            args=(
                job_id,
                config,
                rec,
                output_dir,
                resume_bytes,
                resume_filename,
                scorer1_bytes,
                scorer1_filename,
                scorer2_bytes,
                scorer2_filename,
                resume_source_path,
            ),
            daemon=True,
        )
        thread.start()
        return job_id

    def get_job_status(self, job_id: str) -> dict[str, object] | None:
        """Return a shallow copy of the job status dict for ``job_id`` under ``_jobs_lock``, or ``None``."""
        with self._jobs_lock:
            job = self.jobs.get(job_id)
            return dict(job) if job is not None else None

    def has_active_jobs(self) -> bool:
        """Return ``True`` if any scoring job is not yet ``"done"`` or ``"error"``."""
        with self._jobs_lock:
            return any(
                job.get("status") not in ("done", "error")
                for job in self.jobs.values()
            )

    def _update_job(self, job_id: str, **fields: object) -> None:
        """Thread-safely update fields on ``self.jobs[job_id]`` under ``_jobs_lock``."""
        with self._jobs_lock:
            job = self.jobs.get(job_id)
            if job is not None:
                job.update(fields)

    def _run_scoring_job(
        self,
        job_id: str,
        config: dict[str, object],
        rec: dict[str, object],
        output_dir: Path,
        resume_bytes: bytes | None,
        resume_filename: str | None,
        scorer1_bytes: bytes | None = None,
        scorer1_filename: str | None = None,
        scorer2_bytes: bytes | None = None,
        scorer2_filename: str | None = None,
        resume_source_path: str | None = None,
    ) -> None:
        """Execute end-to-end scoring under ``_lock``: stream raw data, run YASA/SOS filters, build bundle."""
        t_init_start = time.perf_counter()
        prog = [0]

        def _advance_bar(target_pct: int, subtitle: str) -> None:
            tgt = max(prog[0], min(100, int(target_pct)))
            prog[0] = tgt
            self._update_job(job_id, pct=tgt, subtitle=subtitle)

        try:
            mode_info = parse_scoring_mode(config)
            is_consensus_run = bool(mode_info["is_consensus_run"])
            consensus_with_yasa = bool(mode_info["consensus_with_yasa"])
            is_resume_run = bool(mode_info["is_resume_run"])
            is_yasa_run = bool(mode_info["is_yasa_run"])
            is_manual_run = bool(mode_info["is_manual_run"])
            scoring_mode = str(mode_info["scoring_mode"])

            eeg_path: Path = rec["eeg_path"]  # type: ignore[assignment]
            recording_id = str(rec["recording_id"])
            recording_label = str(rec["recording_label"])
            df_vmrk: pd.DataFrame = rec["df_vmrk"]  # type: ignore[assignment]
            meas_date = rec.get("meas_date")

            with self._lock:
                # Single-session header & 10-minute chunked disk streaming (0% -> 50%)
                t0 = time.perf_counter()
                rec_stat = eeg_path.stat()
                # Key RAM cache by (path, mtime_ns, size) so edited/replaced files invalidate automatically.
                file_key = f"{eeg_path}|{rec_stat.st_mtime_ns}|{rec_stat.st_size}"
                if self.data_cache["file_key"] != file_key:
                    self._clear_data_cache_locked()
                    raw_hdr = read_raw_eeg(eeg_path, preload=False)
                    self.data_cache["file_key"] = file_key
                    self.data_cache["sfreq"] = float(raw_hdr.info["sfreq"])
                    self.data_cache["n_times"] = int(raw_hdr.n_times)
                    self.data_cache["meas_date"] = _effective_meas_date(raw_hdr)
                    self.data_cache["all_ch_names"] = list(raw_hdr.ch_names)

                raw_sf = float(self.data_cache["sfreq"])  # type: ignore[arg-type]
                n_times = int(self.data_cache["n_times"])  # type: ignore[arg-type]
                raw_meas_date = self.data_cache["meas_date"]
                all_ch_names = list(self.data_cache["all_ch_names"])  # type: ignore[arg-type]
                fs_val = config.get("fs")
                fs_marker = float(fs_val) if fs_val else raw_sf  # type: ignore[arg-type]

                plan = resolve_channel_plan(config, all_ch_names, is_yasa_run)
                ref_chs: list[str] = plan["ref_chs"]  # type: ignore[assignment]
                ref_key: tuple[str, ...] = plan["ref_key"]  # type: ignore[assignment]
                eog_ch: str | None = plan["eog_ch"]  # type: ignore[assignment]
                emg_ch: str | None = plan["emg_ch"]  # type: ignore[assignment]
                active_eegs: list[str] = plan["active_eegs"]  # type: ignore[assignment]
                yasa_chs: list[str] = plan["yasa_chs"]  # type: ignore[assignment]
                needed_chs: list[str] = plan["needed_chs"]  # type: ignore[assignment]
                display_chs: list[str] = plan["display_chs"]  # type: ignore[assignment]
                disp_picks: list[int] = plan["disp_picks"]  # type: ignore[assignment]
                pick_chs: list[str] = plan["pick_chs"]  # type: ignore[assignment]
                auto_type_overrides: dict[str, str] = plan["auto_type_overrides"]  # type: ignore[assignment]
                needed_types_preview: list[str] = plan["needed_types_preview"]  # type: ignore[assignment]
                wave_cache_key = plan["wave_cache_key"]

                raw_channels: dict = self.data_cache["channels"]  # type: ignore[assignment]
                total_mins = max(1, int(round(n_times / (raw_sf * 60.0))))

                def _on_stream_chunk(end_idx: int, tot_samps: int, n_miss: int, _chunk_samps: int) -> None:
                    pct = int(round(50.0 * end_idx / max(1, tot_samps)))
                    if pct - prog[0] >= 5 or end_idx >= tot_samps:
                        cur_min = int(round(end_idx / (raw_sf * 60.0)))
                        _advance_bar(pct, f"Reading {n_miss} ch ({cur_min}/{total_mins} min)...")

                loaded_missing = stream_missing_raw_channels(
                    eeg_path, raw_channels, pick_chs, n_times, raw_sf, on_chunk=_on_stream_chunk
                )
                if not loaded_missing:
                    _advance_bar(50, "Loaded raw channels from cache")
                t_load = time.perf_counter() - t0

                def _on_filt_ch(ci: int, n_tot: int, cname: str) -> None:
                    _advance_bar(
                        90 + int(round(10.0 * (ci + 1) / max(1, n_tot))),
                        f"Filtering {cname} ({ci + 1}/{n_tot})...",
                    )

                thresh = float(config.get("confidence_thresh") or 60.0)
                excl_wake = bool(config.get("exclude_forced_wake", True))
                lightsoff_label = str(config.get("lightsoff") or "")
                ignore_pairs_raw = config.get("ignore_pairs") or []
                ignore_pairs: list[tuple[str, str]] = [
                    (str(p[0]), str(p[1])) for p in ignore_pairs_raw if isinstance(p, (list, tuple)) and len(p) >= 2  # type: ignore[union-attr]
                ]

                resume_meta: dict[str, object] | None = None
                resume_base_ma: list[int] = []
                resume_init_edits: dict[int, str] | None = None
                consensus_meta: dict[str, object] | None = None

                raw_yasa_stages: list[str] = []
                agreement_pcts: list[float] = []
                confidence_pcts: list[float] = []
                runner_ups: list[str] = []
                margin_pcts: list[float] = []
                vote_summaries: list[str] = []
                avg_proba: np.ndarray | None = None

                wave_cache_hit = (
                    self.data_cache["wave_cache_key"] == wave_cache_key
                    and self.data_cache["wave_cache"] is not None
                )

                if not is_yasa_run:
                    t_res0 = time.perf_counter()
                    # Add +1e-9 s tolerance so IEEE-754 undershoot does not drop an exact final 30 s epoch.
                    n_epochs = int(math.floor((n_times / raw_sf) / 30.0 + 1e-9))
                    if n_epochs <= 0:
                        raise ValueError("Recording is shorter than one 30-second epoch.")

                    disp_data_v = None
                    disp_types_in = None
                    if not wave_cache_hit:
                        disp_data_v, disp_types_in = assemble_referenced_channels(
                            raw_channels, display_chs, ref_chs, n_times
                        )
                    _advance_bar(
                        65, "Re-referenced channels" if not wave_cache_hit else "Reusing cached waveforms"
                    )
                    t_resample = time.perf_counter() - t_res0
                    _advance_bar(
                        90,
                        "Comparing scorer files..." if is_consensus_run else "Skipping YASA (Manual mode)",
                    )
                    t_yasa = 0.0

                    t_flt0 = time.perf_counter()
                    if wave_cache_hit:
                        wave_uv, disp_sfreq, ep_samps, disp_types, ch_ylims = self.data_cache["wave_cache"]  # type: ignore[misc]
                        _advance_bar(100, "Display waveforms ready (cached)")
                    else:
                        wave_uv, disp_sfreq, ep_samps, disp_types, ch_ylims = prepare_display_waveforms(
                            disp_data_v, raw_sf, disp_types_in, ch_names=display_chs, on_channel_done=_on_filt_ch  # type: ignore[arg-type]
                        )
                        self.data_cache["wave_cache_key"] = wave_cache_key
                        self.data_cache["wave_cache"] = (wave_uv, disp_sfreq, ep_samps, disp_types, ch_ylims)
                    t_filter = time.perf_counter() - t_flt0
                    active_eegs = [c for c, t in zip(display_chs, disp_types) if t == "eeg"] or list(display_chs)
                else:
                    yasa_passes: dict = self.data_cache["yasa_passes"]  # type: ignore[assignment]
                    yasa_res = run_yasa_consensus_passes(
                        raw_channels=raw_channels,
                        needed_chs=needed_chs,
                        yasa_chs=yasa_chs,
                        active_eegs=active_eegs,
                        eog_ch=eog_ch,
                        emg_ch=emg_ch,
                        ref_chs=ref_chs,
                        ref_key=ref_key,
                        auto_type_overrides=auto_type_overrides,
                        needed_types_preview=needed_types_preview,
                        disp_picks=disp_picks,
                        wave_cache_hit=wave_cache_hit,
                        n_times=n_times,
                        raw_sf=raw_sf,
                        raw_meas_date=raw_meas_date,
                        yasa_passes=yasa_passes,
                        progress_cb=_advance_bar,
                        get_pct=lambda: prog[0],
                    )
                    n_epochs = int(yasa_res["n_epochs"])  # type: ignore[arg-type]
                    disp_data_v = yasa_res["disp_data_v"]  # type: ignore[assignment]
                    needed_types: list[str] = yasa_res["needed_types"]  # type: ignore[assignment]
                    t_resample = float(yasa_res["t_resample"])  # type: ignore[arg-type]
                    t_yasa = float(yasa_res["t_yasa"])  # type: ignore[arg-type]
                    raw_yasa_stages = yasa_res["raw_yasa_stages"]  # type: ignore[assignment]
                    agreement_pcts = yasa_res["agreement_pcts"]  # type: ignore[assignment]
                    confidence_pcts = yasa_res["confidence_pcts"]  # type: ignore[assignment]
                    runner_ups = yasa_res["runner_ups"]  # type: ignore[assignment]
                    margin_pcts = yasa_res["margin_pcts"]  # type: ignore[assignment]
                    vote_summaries = yasa_res["vote_summaries"]  # type: ignore[assignment]
                    avg_proba = yasa_res["avg_proba"]  # type: ignore[assignment]

                    t_flt0 = time.perf_counter()
                    if wave_cache_hit:
                        wave_uv, disp_sfreq, ep_samps, disp_types, ch_ylims = self.data_cache["wave_cache"]  # type: ignore[misc]
                        _advance_bar(100, "Display waveforms ready (cached)")
                    else:
                        disp_types_in = [needed_types[i] for i in disp_picks]
                        wave_uv, disp_sfreq, ep_samps, disp_types, ch_ylims = prepare_display_waveforms(
                            disp_data_v, raw_sf, disp_types_in, ch_names=display_chs, on_channel_done=_on_filt_ch  # type: ignore[arg-type]
                        )
                        del disp_data_v
                        self.data_cache["wave_cache_key"] = wave_cache_key
                        self.data_cache["wave_cache"] = (wave_uv, disp_sfreq, ep_samps, disp_types, ch_ylims)
                    t_filter = time.perf_counter() - t_flt0

                df_vmrk_eff = df_vmrk
                # Non-.vhdr annotations are extracted on raw_sf; rescale 1-indexed positions if user overrides fs_marker.
                if (
                    eeg_path.suffix.lower() != ".vhdr"
                    and raw_sf > 0
                    and abs(fs_marker - raw_sf) > 1e-6
                    and not df_vmrk.empty
                ):
                    df_vmrk_eff = df_vmrk.copy()
                    scale = fs_marker / raw_sf
                    df_vmrk_eff["Position"] = (
                        ((df_vmrk_eff["Position"].astype(float) - 1.0) * scale)
                        .round()
                        .astype(int)
                        .clip(lower=0)
                        + 1
                    )
                    if "Length" in df_vmrk_eff.columns:
                        df_vmrk_eff["Length"] = (
                            (df_vmrk_eff["Length"].astype(float) * scale)
                            .round()
                            .astype(int)
                            .clip(lower=1)
                        )

                epoch_len_samples, pos_starts, override_sources, wake_override_df = compute_wake_overrides(
                    df_vmrk_eff, n_epochs, fs_marker, lightsoff_label, ignore_pairs
                )
                epoch_events, plot_events = extract_vmrk_events(df_vmrk_eff, n_epochs, fs_marker, meas_date)  # type: ignore[arg-type]
                eff_meas_date = meas_date if meas_date is not None else raw_meas_date
                time_starts = [format_hms(ep * 30) for ep in range(n_epochs)]
                time_ends = [format_hms((ep + 1) * 30) for ep in range(n_epochs)]

                if is_consensus_run:
                    (
                        base_df,
                        consensus_meta,
                        resume_base_ma,
                        is_flagged,
                        init_active,
                        init_selected,
                    ) = build_consensus_base_df(
                        config=config,
                        n_epochs=n_epochs,
                        fs_marker=fs_marker,
                        output_dir=output_dir,
                        eeg_path=eeg_path,
                        scorer1_filename=scorer1_filename,
                        scorer1_bytes=scorer1_bytes,
                        scorer2_filename=scorer2_filename,
                        scorer2_bytes=scorer2_bytes,
                        time_starts=time_starts,
                        time_ends=time_ends,
                        pos_starts=pos_starts,
                        epoch_len_samples=epoch_len_samples,
                        override_sources=override_sources,
                        consensus_with_yasa=consensus_with_yasa,
                        raw_yasa_stages=raw_yasa_stages,
                        confidence_pcts=confidence_pcts,
                        agreement_pcts=agreement_pcts,
                        runner_ups=runner_ups,
                        margin_pcts=margin_pcts,
                        vote_summaries=vote_summaries,
                        avg_proba=avg_proba,
                        thresh=thresh,
                        meas_date=eff_meas_date,
                    )
                elif is_manual_run:
                    (
                        base_df,
                        resume_meta,
                        resume_base_ma,
                        resume_init_edits,
                        is_flagged,
                        init_active,
                        init_selected,
                    ) = build_manual_base_df(
                        is_resume_run=is_resume_run,
                        resume_filename=resume_filename,
                        resume_bytes=resume_bytes,
                        n_epochs=n_epochs,
                        fs_marker=fs_marker,
                        output_dir=output_dir,
                        eeg_path=eeg_path,
                        time_starts=time_starts,
                        time_ends=time_ends,
                        pos_starts=pos_starts,
                        epoch_len_samples=epoch_len_samples,
                        override_sources=override_sources,
                        meas_date=eff_meas_date,
                    )
                else:
                    assert avg_proba is not None
                    base_df, auto_stages, is_flagged = build_auto_base_df(
                        n_epochs=n_epochs,
                        time_starts=time_starts,
                        time_ends=time_ends,
                        pos_starts=pos_starts,
                        epoch_len_samples=epoch_len_samples,
                        override_sources=override_sources,
                        raw_yasa_stages=raw_yasa_stages,
                        confidence_pcts=confidence_pcts,
                        agreement_pcts=agreement_pcts,
                        runner_ups=runner_ups,
                        margin_pcts=margin_pcts,
                        vote_summaries=vote_summaries,
                        avg_proba=avg_proba,
                        active_eegs=active_eegs,
                        thresh=thresh,
                        excl_wake=excl_wake,
                    )
                    if is_resume_run:
                        (
                            resume_meta,
                            resume_base_ma,
                            resume_init_edits,
                            init_active,
                            init_selected,
                        ) = reconcile_auto_resume_edits(
                            resume_filename=resume_filename,
                            resume_bytes=resume_bytes,
                            n_epochs=n_epochs,
                            fs_marker=fs_marker,
                            output_dir=output_dir,
                            eeg_path=eeg_path,
                            auto_stages=auto_stages,
                            is_flagged=is_flagged,
                            active_eegs=active_eegs,
                            eog_ch=eog_ch,
                            emg_ch=emg_ch,
                            ref_chs=ref_chs,
                            meas_date=eff_meas_date,
                        )
                    else:
                        init_active = next((i for i, f in enumerate(is_flagged) if f), 0)
                        init_selected = [init_active]

                t_total = time.perf_counter() - t_init_start
                init_timings = {
                    "load_s": round(t_load, 2),
                    "resample_s": round(t_resample, 2),
                    "yasa_s": round(t_yasa, 2),
                    "filter_s": round(t_filter, 2),
                    "total_s": round(t_total, 2),
                }

                committed_stem = get_recording_stem(eeg_path)
                if eeg_path.suffix.lower() == ".vhdr":
                    vhdr_df = detect_vhdr_metadata(eeg_path).get("data_file")
                    committed_data_file = str(vhdr_df) if vhdr_df else f"{committed_stem}.eeg"
                else:
                    committed_data_file = eeg_path.name

                disp_ch_cache: dict = self.data_cache.setdefault("disp_channels", {})  # type: ignore[assignment]
                disp_fin_cache: dict = self.data_cache.setdefault("disp_finite", {})  # type: ignore[assignment]
                for di, (dch, dt) in enumerate(zip(display_chs, disp_types)):
                    dck = (dch, str(dt).lower(), round(float(disp_sfreq), 3), ref_key)
                    disp_ch_cache[dck] = (
                        wave_uv[di],
                        float(ch_ylims[di]),
                    )
                    disp_fin_cache[dck] = bool(np.isfinite(wave_uv[di]).all())

                # Isolate edit/MA/undo state per (recording_id, scoring_mode) so switching modes stays clean.
                session_key = f"{recording_id}__{scoring_mode}"
                if is_consensus_run:
                    self.undo_history.pop(session_key, None)
                    self.manual_edits.pop(session_key, None)
                    self.ma_reviewed.pop(session_key, None)
                    if resume_base_ma:
                        self.ma_flags[session_key] = set(int(i) for i in resume_base_ma)
                    else:
                        self.ma_flags.pop(session_key, None)
                elif is_resume_run:
                    self.undo_history.pop(session_key, None)
                    self.ma_reviewed.pop(session_key, None)
                    if resume_init_edits:
                        self.manual_edits[session_key] = {int(k): str(v) for k, v in resume_init_edits.items()}
                    else:
                        self.manual_edits.pop(session_key, None)
                    if resume_base_ma:
                        self.ma_flags[session_key] = set(int(i) for i in resume_base_ma)
                    else:
                        self.ma_flags.pop(session_key, None)
                else:
                    # Fresh Manual or Auto run must not inherit prior edits/+MA/undo from the same recording.
                    self.undo_history.pop(session_key, None)
                    self.manual_edits.pop(session_key, None)
                    self.ma_reviewed.pop(session_key, None)
                    self.ma_flags.pop(session_key, None)

                self.scored_bundle = {
                    "session_key": session_key,
                    "scoring_mode": scoring_mode,
                    "resumed_from": resume_meta,
                    "consensus_meta": consensus_meta,
                    "base_ma_indices": resume_base_ma,
                    "init_timings": init_timings,
                    "epoch_events": epoch_events,
                    "plot_events": plot_events,
                    "base_epochs_df": base_df,
                    "wake_override_intervals_df": wake_override_df,
                    "wave_uv": wave_uv,
                    "disp_sfreq": float(disp_sfreq),
                    "ep_samps": int(ep_samps),
                    "display_chs": display_chs,
                    "display_types": disp_types,
                    "ch_ylims": ch_ylims,
                    "all_recording_chs": list(all_ch_names),
                    "committed_eeg_path": str(eeg_path),
                    "committed_raw_sfreq": float(raw_sf),
                    "committed_file_key": str(file_key),
                    "committed_type_overrides": dict(auto_type_overrides),
                    "active_eegs_used": active_eegs,
                    "committed_eog": eog_ch,
                    "committed_emg": emg_ch,
                    "committed_refs": list(ref_chs),
                    "flagged_indices": [i for i, f in enumerate(is_flagged) if f],
                    "committed_thresh": thresh,
                    "committed_excl_wake": excl_wake,
                    "committed_recording_id": recording_id,
                    "committed_recording_label": recording_label or committed_stem,
                    "committed_fs": float(fs_marker),
                    "committed_vmrk": df_vmrk_eff.copy(),
                    "committed_meas_date": meas_date,
                    "committed_stem": committed_stem,
                    "committed_data_file": committed_data_file,
                    "committed_resume_path": resume_source_path,
                    "init_active_ep": int(init_active),
                    "init_selected_eps": list(init_selected),
                    "default_output_dir": str(output_dir),
                }

            self._update_job(job_id, status="done", pct=100, subtitle="Ready")
        except Exception as exc:
            self._update_job(job_id, status="error", error=str(exc), subtitle=f"Error: {exc}")

    def _active_context_locked(self) -> tuple[dict[str, object], str, dict[int, str], set[int]]:
        """Return ``(bundle, session_key, edits, ma_flags)`` or raise ``ValueError`` (requires ``_lock``)."""
        bundle = self.scored_bundle
        if bundle is None or bundle["base_epochs_df"].empty:  # type: ignore[union-attr]
            raise ValueError("No active scoring session.")
        sk = str(bundle["session_key"])
        edits = self.manual_edits.get(sk, {})
        mas = self.ma_flags.get(sk, set())
        return bundle, sk, edits, mas

    def _get_base_df_cols_locked(self, bundle: dict[str, object]) -> dict[str, list[object]]:
        """Lazily cache list views of ``base_epochs_df`` columns keyed by ``id(base_df)`` (requires ``_lock``)."""
        base_df: pd.DataFrame = bundle["base_epochs_df"]  # type: ignore[assignment]
        cached = bundle.get("_base_cols_cache")
        if isinstance(cached, dict) and cached.get("_df_id") == id(base_df):
            return cached["cols"]  # type: ignore[return-value]
        n_ep = len(base_df)
        is_consensus_mode = str(bundle.get("scoring_mode", "auto")) == "consensus"
        cols: dict[str, list[object]] = {
            "Auto_Stage": base_df["Auto_Stage"].tolist(),
            "Base_Status": base_df["Base_Status"].tolist(),
            "Base_Hover": base_df["Base_Hover"].tolist(),
            "Time_Start": base_df["Time_Start"].tolist(),
            "Time_End": base_df["Time_End"].tolist(),
            "Confidence_Pct": base_df["Confidence_Pct"].tolist(),
            "Agreement_Pct": base_df["Agreement_Pct"].tolist(),
            "Flag_Reason": base_df["Flag_Reason"].tolist(),
            "Raw_YASA_Stage": (
                base_df["Raw_YASA_Stage"].tolist() if "Raw_YASA_Stage" in base_df.columns else [""] * n_ep
            ),
        }
        if is_consensus_mode:
            cols["Scorer1_Stage"] = base_df["Scorer1_Stage"].tolist()
            cols["Scorer2_Stage"] = base_df["Scorer2_Stage"].tolist()
            cols["Scorer1_MA"] = base_df["Scorer1_MA"].tolist()
            cols["Scorer2_MA"] = base_df["Scorer2_MA"].tolist()
            cols["Stage_Diff"] = (
                base_df["Stage_Diff"].tolist() if "Stage_Diff" in base_df.columns else [False] * n_ep
            )
            cols["MA_Diff"] = (
                base_df["MA_Diff"].tolist() if "MA_Diff" in base_df.columns else [False] * n_ep
            )
            cols["YASA_Resolved"] = (
                base_df["YASA_Resolved"].tolist() if "YASA_Resolved" in base_df.columns else [False] * n_ep
            )
        bundle["_base_cols_cache"] = {"_df_id": id(base_df), "cols": cols}
        return cols

    def _compute_consensus_counts_locked(
        self,
        bundle: dict[str, object],
        edits: dict[int, str],
        ma_rev: set[int] | None = None,
    ) -> dict[str, object] | None:
        """Count resolved vs unresolved stage and ``+MA`` conflicts over ``flagged_indices`` (requires ``_lock``)."""
        if bundle.get("scoring_mode") != "consensus":
            return None
        cols = self._get_base_df_cols_locked(bundle)
        cmeta: dict[str, object] = dict(bundle.get("consensus_meta") or {})  # type: ignore[arg-type]
        flagged = list(bundle.get("flagged_indices") or [])  # type: ignore[arg-type]
        stage_diffs = cols["Stage_Diff"]
        ma_diffs = cols["MA_Diff"]
        yasa_resolved = cols["YASA_Resolved"]
        flag_ma_diffs = bool(cmeta.get("flag_ma_diffs", False))
        rev_set = ma_rev or set()

        unresolved_indices: list[int] = []
        n_unresolved_stage = 0
        for idx in flagged:
            st_unres = bool(stage_diffs[idx]) and not bool(yasa_resolved[idx]) and (idx not in edits)
            # Manual stage edit settles both stage and +MA review; +MA toggle alone sets ma_rev only.
            ma_unres = bool(flag_ma_diffs and ma_diffs[idx]) and (idx not in rev_set) and (idx not in edits)
            if st_unres or ma_unres:
                unresolved_indices.append(idx)
                if st_unres:
                    n_unresolved_stage += 1
        unres_set = set(unresolved_indices)
        resolved_indices = [idx for idx in flagged if idx not in unres_set]
        return {
            "total_flagged": len(flagged),
            "n_resolved": len(resolved_indices),
            "n_unresolved": len(unresolved_indices),
            "n_unresolved_stage": n_unresolved_stage,
            "unresolved_indices": unresolved_indices,
            "resolved_indices": resolved_indices,
        }

    def get_serialized_session(self) -> dict[str, object]:
        """Serialize active scoring session for the frontend (``total_sec`` [s], rates [Hz], 0-based epochs, 1-based events)."""
        with self._lock:
            bundle, sk, edits, mas = self._active_context_locked()
            scored_df = build_scored_epochs_df(bundle, edits, mas)
            n_ep = len(scored_df)
            scoring_mode = str(bundle.get("scoring_mode", "auto"))
            is_manual_mode = scoring_mode == "manual"
            is_consensus_mode = scoring_mode == "consensus"
            cons_meta = dict(bundle.get("consensus_meta") or {}) if is_consensus_mode else None  # type: ignore[arg-type]
            has_yasa = (not is_manual_mode) and (not is_consensus_mode or bool((cons_meta or {}).get("has_yasa", False)))
            display_chs = list(bundle["display_chs"])  # type: ignore[arg-type]
            display_types = list(bundle["display_types"])  # type: ignore[arg-type]
            ch_ylims = list(bundle["ch_ylims"])  # type: ignore[arg-type]

            channel_meta: dict[str, dict[str, object]] = {
                cname: build_channel_meta_entry(cname, str(ctype), float(cyl))
                for cname, ctype, cyl in zip(display_chs, display_types, ch_ylims)
            }

            wake_ov_df: pd.DataFrame = bundle["wake_override_intervals_df"]  # type: ignore[assignment]
            wake_overrides: list[list[float]] = []
            if not wake_ov_df.empty:
                for _, wr in wake_ov_df.iterrows():
                    # Convert seconds to the frontend hypnogram's 1-based continuous epoch X-axis.
                    wx0 = (float(wr["t0_sec"]) / 30.0) + 1.0
                    wx1 = (float(wr["t1_sec"]) / 30.0) + 1.0
                    if wx1 > wx0:
                        wake_overrides.append([round(wx0, 3), round(wx1, 3)])

            plot_events: list[dict[str, object]] = bundle.get("plot_events", [])  # type: ignore[assignment]
            m_ev, l_ev = build_hypnogram_events(plot_events, n_ep)
            marker_counts_map: dict[str, int] = {}
            marker_is_lights: dict[str, bool] = {}
            for ev in plot_events:
                lbl = str(ev.get("desc") or "").strip()
                if not lbl:
                    continue
                marker_counts_map[lbl] = marker_counts_map.get(lbl, 0) + 1
                if ev.get("is_lights"):
                    marker_is_lights[lbl] = True
            event_markers = [
                {"label": lbl, "count": cnt, "is_lights": bool(marker_is_lights.get(lbl, False))}
                for lbl, cnt in marker_counts_map.items()
            ]
            ep_events_raw: dict[int, list[tuple[float, str]]] = bundle.get("epoch_events", {})  # type: ignore[assignment]
            epoch_events = {str(k): [[float(s), str(d)] for s, d in v] for k, v in ep_events_raw.items()}

            meas_date = bundle.get("committed_meas_date")
            meas_start_sec = (
                float(meas_date.hour * 3600 + meas_date.minute * 60 + meas_date.second)  # type: ignore[union-attr]
                + float(meas_date.microsecond) * 1e-6  # type: ignore[union-attr]
                if meas_date is not None
                else None
            )
            ep0_clock_sec = 0
            try:
                ts0 = str(scored_df.iloc[0]["Time_Start"]).strip().split(":")
                if len(ts0) >= 3:
                    ep0_clock_sec = int(ts0[0]) * 3600 + int(ts0[1]) * 60 + int(float(ts0[2]))
            except Exception:
                ep0_clock_sec = 0

            def _clean_float_list(col_name: str) -> list[float | None]:
                vals = scored_df[col_name].tolist()
                return [None if (v is None or pd.isna(v) or not np.isfinite(float(v))) else float(v) for v in vals]

            probs_list: list[list[float]] = []
            if has_yasa:
                pw = scored_df["Prob_W"].tolist()
                pn1 = scored_df["Prob_N1"].tolist()
                pn2 = scored_df["Prob_N2"].tolist()
                pn3 = scored_df["Prob_N3"].tolist()
                pr = scored_df["Prob_REM"].tolist()
                for i in range(n_ep):
                    probs_list.append([
                        0.0 if pd.isna(pw[i]) else float(pw[i]),
                        0.0 if pd.isna(pn1[i]) else float(pn1[i]),
                        0.0 if pd.isna(pn2[i]) else float(pn2[i]),
                        0.0 if pd.isna(pn3[i]) else float(pn3[i]),
                        0.0 if pd.isna(pr[i]) else float(pr[i]),
                    ])

            final_stages = scored_df["Final_Stage"].tolist()
            flagged_indices = list(bundle["flagged_indices"])  # type: ignore[arg-type]
            jump_indices = [i for i, st in enumerate(final_stages) if st == "UNS"] if is_manual_mode else flagged_indices
            can_undo = bool(self.undo_history.get(sk))

            consensus_payload: dict[str, object] | None = None
            if is_consensus_mode and cons_meta is not None:
                ma_rev = self.ma_reviewed.get(sk, set())
                counts = self._compute_consensus_counts_locked(bundle, edits, ma_rev)
                consensus_payload = {
                    **cons_meta,
                    "counts": counts,
                    "scorer1_stage": scored_df["Scorer1_Stage"].tolist(),
                    "scorer2_stage": scored_df["Scorer2_Stage"].tolist(),
                    "scorer1_ma": [bool(x) for x in scored_df["Scorer1_MA"].tolist()],
                    "scorer2_ma": [bool(x) for x in scored_df["Scorer2_MA"].tolist()],
                    "stage_diff": [bool(x) for x in scored_df["Stage_Diff"].tolist()],
                    "ma_diff": [bool(x) for x in scored_df["MA_Diff"].tolist()],
                    "yasa_resolved": [bool(x) for x in scored_df["YASA_Resolved"].tolist()],
                }

            return {
                "session_key": sk,
                "recording_id": bundle["committed_recording_id"],
                "recording_label": bundle["committed_recording_label"],
                "stem": bundle["committed_stem"],
                "scoring_mode": scoring_mode,
                "is_manual_mode": is_manual_mode,
                "is_consensus_mode": is_consensus_mode,
                "has_yasa": has_yasa,
                "consensus": consensus_payload,
                "n_ep": n_ep,
                "disp_sfreq": bundle["disp_sfreq"],
                "ep_samps": bundle["ep_samps"],
                "total_sec": float(n_ep) * 30.0,
                "fs_marker": bundle["committed_fs"],
                "thresh": bundle["committed_thresh"],
                "excl_wake": bundle["committed_excl_wake"],
                "active_eegs": bundle["active_eegs_used"],
                "display_chs": display_chs,
                "all_recording_chs": bundle["all_recording_chs"],
                "channel_meta": channel_meta,
                "init_timings": bundle["init_timings"],
                "resumed_from": bundle["resumed_from"],
                "init_active_ep": bundle["init_active_ep"],
                "init_selected_eps": bundle["init_selected_eps"],
                "can_undo": can_undo,
                "default_output_dir": bundle.get("default_output_dir") or self.output_dir,
                "ep0_clock_sec": ep0_clock_sec,
                "meas_start_sec": meas_start_sec,
                "flagged_indices": flagged_indices,
                "jump_indices": jump_indices,
                "wake_overrides": wake_overrides,
                "hypno_events": {"mEv": m_ev, "lEv": l_ev},
                "event_markers": event_markers,
                "epoch_events": epoch_events,
                "has_s4": "S4" in final_stages,
                "epochs": {
                    "time_start": scored_df["Time_Start"].tolist(),
                    "time_end": scored_df["Time_End"].tolist(),
                    "raw_yasa_stage": scored_df["Raw_YASA_Stage"].tolist(),
                    "auto_stage": scored_df["Auto_Stage"].tolist(),
                    "final_stage": final_stages,
                    "override_source": scored_df["Override_Source"].tolist(),
                    "confidence_pct": _clean_float_list("Confidence_Pct"),
                    "agreement_pct": _clean_float_list("Agreement_Pct"),
                    "runner_up": scored_df["RunnerUp_Stage"].tolist(),
                    "margin_pct": _clean_float_list("Margin_Pct"),
                    "pass_votes": scored_df["Pass_Votes"].tolist(),
                    "is_flagged": [bool(x) for x in scored_df["Is_Flagged"].tolist()],
                    "flag_reason": scored_df["Flag_Reason"].tolist(),
                    "base_status": scored_df["Base_Status"].tolist(),
                    "is_manual_edit": [bool(x) for x in scored_df["Is_Manual_Edit"].tolist()],
                    "has_ma": [bool(x) for x in scored_df["Has_MA"].tolist()],
                    "status": scored_df["Status"].tolist(),
                    "hover_text": scored_df["Hover_Text"].tolist(),
                    "probs": probs_list,
                },
            }

    def _build_patch_rows_locked(
        self,
        bundle: dict[str, object],
        edits: dict[int, str],
        mas: set[int],
        indices: list[int],
    ) -> dict[str, object]:
        """Build incremental patch dicts for 0-based ``indices`` plus updated session counts (requires ``_lock``)."""
        base_df: pd.DataFrame = bundle["base_epochs_df"]  # type: ignore[assignment]
        n_ep = len(base_df)
        scoring_mode = str(bundle.get("scoring_mode", "auto"))
        is_manual_mode = scoring_mode == "manual"
        is_consensus_mode = scoring_mode == "consensus"
        cmeta: dict[str, object] = dict(bundle.get("consensus_meta") or {}) if is_consensus_mode else {}  # type: ignore[arg-type]
        s1_lbl = str(cmeta.get("scorer1_label") or "Scorer 1")
        s2_lbl = str(cmeta.get("scorer2_label") or "Scorer 2")
        has_yasa = bool(cmeta.get("has_yasa", not is_manual_mode))
        show_agr = len(bundle.get("active_eegs_used") or []) > 1  # type: ignore[arg-type]

        patches: list[dict[str, object]] = []
        cols = self._get_base_df_cols_locked(bundle)
        auto_all = cols["Auto_Stage"]
        base_status_col = cols["Base_Status"]
        base_hover_col = cols["Base_Hover"]
        t_starts_col = cols["Time_Start"]
        t_ends_col = cols["Time_End"]
        confs_col = cols["Confidence_Pct"]
        agrs_col = cols["Agreement_Pct"]
        reasons_col = cols["Flag_Reason"]
        raw_yasa_col = cols["Raw_YASA_Stage"]
        s1_st_col = cols["Scorer1_Stage"] if is_consensus_mode else []
        s2_st_col = cols["Scorer2_Stage"] if is_consensus_mode else []
        s1_ma_col = cols["Scorer1_MA"] if is_consensus_mode else []
        s2_ma_col = cols["Scorer2_MA"] if is_consensus_mode else []

        for idx in sorted(set(indices)):
            if not (0 <= idx < n_ep):
                continue
            auto_st = str(auto_all[idx])
            is_ed = idx in edits
            final_st = str(edits[idx]) if is_ed else auto_st
            has_ma = idx in mas
            st_str, hover = format_epoch_overlay(
                idx=idx,
                auto_stage=auto_st,
                final_stage=final_st,
                is_manual_edit=is_ed,
                has_ma=has_ma,
                base_status=str(base_status_col[idx]),
                base_hover=str(base_hover_col[idx]),
                time_start=str(t_starts_col[idx]),
                time_end=str(t_ends_col[idx]),
                conf_pct=float(confs_col[idx]),
                agr_pct=float(agrs_col[idx]),
                flag_reason=str(reasons_col[idx]),
                is_manual_mode=is_manual_mode,
                is_consensus_mode=is_consensus_mode,
                s1_label=s1_lbl,
                s2_label=s2_lbl,
                s1_stage=str(s1_st_col[idx]) if is_consensus_mode else "",
                s2_stage=str(s2_st_col[idx]) if is_consensus_mode else "",
                s1_ma=bool(s1_ma_col[idx]) if is_consensus_mode else False,
                s2_ma=bool(s2_ma_col[idx]) if is_consensus_mode else False,
                has_yasa=has_yasa,
                yasa_stage=str(raw_yasa_col[idx]),
                show_agreement=show_agr,
            )
            patches.append({
                "idx": idx,
                "final_stage": final_st,
                "is_manual_edit": is_ed,
                "has_ma": has_ma,
                "status": st_str,
                "hover_text": hover,
            })

        final_all = [edits.get(i, auto_all[i]) for i in range(n_ep)]
        has_s4 = "S4" in final_all
        jump_indices = (
            [i for i, st in enumerate(final_all) if st == "UNS"]
            if is_manual_mode
            else list(bundle["flagged_indices"])  # type: ignore[arg-type]
        )
        sk = str(bundle["session_key"])
        ma_rev = self.ma_reviewed.get(sk, set())
        cons_counts = self._compute_consensus_counts_locked(bundle, edits, ma_rev)
        return {
            "patches": patches,
            "can_undo": bool(self.undo_history.get(sk)),
            "has_s4": has_s4,
            "n_edited": len(edits),
            "n_ma": len(mas),
            "n_unscored": sum(1 for st in final_all if st == "UNS"),
            "jump_indices": jump_indices,
            "consensus_counts": cons_counts,
        }

    def apply_stage_edit(self, epochs: list[int], stage: str) -> dict[str, object]:
        """Validate ``stage``, record ``"stage"`` undo snapshot, update 0-based ``epochs``, and return patches."""
        canon = normalize_stage(stage)
        if canon not in ("W", "N1", "N2", "N3", "S4", "REM", "ART"):
            raise ValueError(f"Unsupported stage: {stage}")
        with self._lock:
            bundle, sk, _, _ = self._active_context_locked()
            n_ep = len(bundle["base_epochs_df"])  # type: ignore[arg-type]
            targets = sorted({int(ep) for ep in epochs if 0 <= int(ep) < n_ep})
            if not targets:
                raise ValueError("No valid epoch indices selected.")
            cur_edits = self.manual_edits.setdefault(sk, {})
            undo_snap = ("stage", {ep: cur_edits.get(ep, None) for ep in targets})
            self.undo_history.setdefault(sk, []).append(undo_snap)
            for ep in targets:
                cur_edits[ep] = canon
            mas = self.ma_flags.get(sk, set())
            return self._build_patch_rows_locked(bundle, cur_edits, mas, targets)

    def accept_consensus_scorer(self, epochs: list[int], scorer_num: int) -> dict[str, object]:
        """Consensus-only: adopt Scorer 1 or 2 stage (and ``+MA`` if ``flag_ma_diffs``), mark reviewed, return patches."""
        if scorer_num not in (1, 2):
            raise ValueError(f"Scorer must be 1 or 2, got: {scorer_num}")
        with self._lock:
            bundle, sk, _, _ = self._active_context_locked()
            if bundle.get("scoring_mode") != "consensus":
                raise ValueError("Accept Scorer action is only valid in Two-Scorer Consensus Mode.")
            base_df: pd.DataFrame = bundle["base_epochs_df"]  # type: ignore[assignment]
            n_ep = len(base_df)
            targets = sorted({int(ep) for ep in epochs if 0 <= int(ep) < n_ep})
            if not targets:
                raise ValueError("No valid epoch indices selected.")

            cmeta: dict[str, object] = dict(bundle.get("consensus_meta") or {})  # type: ignore[arg-type]
            flag_ma_diffs = bool(cmeta.get("flag_ma_diffs", False))
            s_col = "Scorer1_Stage" if scorer_num == 1 else "Scorer2_Stage"
            ma_col = "Scorer1_MA" if scorer_num == 1 else "Scorer2_MA"
            s_vals = base_df[s_col].tolist()
            ma_vals = base_df[ma_col].tolist()

            cur_edits = self.manual_edits.setdefault(sk, {})
            cur_ma = self.ma_flags.setdefault(sk, set())
            cur_rev = self.ma_reviewed.setdefault(sk, set())

            undo_snap = (
                "consensus",
                {ep: (cur_edits.get(ep, None), (ep in cur_ma), (ep in cur_rev)) for ep in targets},
            )
            self.undo_history.setdefault(sk, []).append(undo_snap)

            for ep in targets:
                cur_edits[ep] = str(s_vals[ep])
                if flag_ma_diffs:
                    if bool(ma_vals[ep]):
                        cur_ma.add(ep)
                    else:
                        cur_ma.discard(ep)
                cur_rev.add(ep)

            if not cur_ma:
                self.ma_flags.pop(sk, None)
            return self._build_patch_rows_locked(bundle, cur_edits, cur_ma, targets)

    def toggle_ma(self, epochs: list[int]) -> dict[str, object]:
        """Clear ``+MA`` if all target 0-based epochs have it else set all; snapshot undo and return patches."""
        with self._lock:
            bundle, sk, edits, _ = self._active_context_locked()
            n_ep = len(bundle["base_epochs_df"])  # type: ignore[arg-type]
            targets = sorted({int(ep) for ep in epochs if 0 <= int(ep) < n_ep})
            if not targets:
                raise ValueError("No valid epoch indices selected.")
            is_cons = bundle.get("scoring_mode") == "consensus"
            cur_ma = self.ma_flags.setdefault(sk, set())
            all_have_ma = all(ep in cur_ma for ep in targets)
            if is_cons:
                cur_rev = self.ma_reviewed.setdefault(sk, set())
                undo_snap = ("ma_cons", {ep: ((ep in cur_ma), (ep in cur_rev)) for ep in targets})
            else:
                undo_snap = ("ma", {ep: (ep in cur_ma) for ep in targets})
            self.undo_history.setdefault(sk, []).append(undo_snap)
            if all_have_ma:
                for ep in targets:
                    cur_ma.discard(ep)
            else:
                for ep in targets:
                    cur_ma.add(ep)
            if is_cons:
                cur_rev = self.ma_reviewed.setdefault(sk, set())
                for ep in targets:
                    cur_rev.add(ep)
            if not cur_ma:
                self.ma_flags.pop(sk, None)
            res = self._build_patch_rows_locked(bundle, edits, cur_ma, targets)
            return res

    def undo_last_edit(self) -> dict[str, object]:
        """Pop most recent undo snapshot (``consensus``/``ma_cons``/``ma``/``stage``) and return patches + ``restored_epochs``."""
        with self._lock:
            bundle, sk, _, _ = self._active_context_locked()
            stack = self.undo_history.get(sk)
            if not stack:
                return {"restored_epochs": [], "patches": [], "can_undo": False}
            kind, snap = stack.pop()
            if kind == "consensus":
                cur_edits = self.manual_edits.setdefault(sk, {})
                cur_ma = self.ma_flags.setdefault(sk, set())
                cur_rev = self.ma_reviewed.setdefault(sk, set())
                for ep, (prev_ed, prev_ma, prev_rev) in snap.items():
                    idx = int(ep)
                    if prev_ed is None:
                        cur_edits.pop(idx, None)
                    else:
                        cur_edits[idx] = str(prev_ed)
                    if prev_ma:
                        cur_ma.add(idx)
                    else:
                        cur_ma.discard(idx)
                    if prev_rev:
                        cur_rev.add(idx)
                    else:
                        cur_rev.discard(idx)
                if not cur_edits:
                    self.manual_edits.pop(sk, None)
                if not cur_ma:
                    self.ma_flags.pop(sk, None)
                if not cur_rev:
                    self.ma_reviewed.pop(sk, None)
            elif kind == "ma_cons":
                cur_ma = self.ma_flags.setdefault(sk, set())
                cur_rev = self.ma_reviewed.setdefault(sk, set())
                for ep, (prev_ma, prev_rev) in snap.items():
                    idx = int(ep)
                    if prev_ma:
                        cur_ma.add(idx)
                    else:
                        cur_ma.discard(idx)
                    if prev_rev:
                        cur_rev.add(idx)
                    else:
                        cur_rev.discard(idx)
                if not cur_ma:
                    self.ma_flags.pop(sk, None)
                if not cur_rev:
                    self.ma_reviewed.pop(sk, None)
            elif kind == "ma":
                cur_ma = self.ma_flags.setdefault(sk, set())
                for ep, prev_flag in snap.items():
                    if prev_flag:
                        cur_ma.add(int(ep))
                    else:
                        cur_ma.discard(int(ep))
                if not cur_ma:
                    self.ma_flags.pop(sk, None)
            else:
                cur_edits = self.manual_edits.setdefault(sk, {})
                for ep, prev_val in snap.items():
                    if prev_val is None:
                        cur_edits.pop(int(ep), None)
                    else:
                        cur_edits[int(ep)] = str(prev_val)
                if not cur_edits:
                    self.manual_edits.pop(sk, None)
            restored = sorted(int(ep) for ep in snap.keys())
            edits = self.manual_edits.get(sk, {})
            mas = self.ma_flags.get(sk, set())
            res = self._build_patch_rows_locked(bundle, edits, mas, restored)
            res["restored_epochs"] = restored
            return res

    def clear_all_edits(self) -> dict[str, object]:
        """Clear edits, undo history, and review flags, restoring baseline ``+MA`` only for consensus/resumed manual."""
        with self._lock:
            bundle, sk, _, _ = self._active_context_locked()
            scoring_mode = str(bundle.get("scoring_mode", "auto"))
            is_manual_mode = scoring_mode == "manual"
            base_ma = tuple(bundle.get("base_ma_indices") or ())  # type: ignore[arg-type]
            is_res = bundle.get("resumed_from") is not None
            self.undo_history.pop(sk, None)
            self.manual_edits.pop(sk, None)
            self.ma_reviewed.pop(sk, None)
            # Restore baseline +MA only when imported from external scorer/resumed manual files.
            if (scoring_mode == "consensus" or (is_manual_mode and is_res)) and base_ma:
                self.ma_flags[sk] = set(int(i) for i in base_ma)
            else:
                self.ma_flags.pop(sk, None)
            n_ep = len(bundle["base_epochs_df"])  # type: ignore[arg-type]
            edits = self.manual_edits.get(sk, {})
            mas = self.ma_flags.get(sk, set())
            return self._build_patch_rows_locked(bundle, edits, mas, list(range(n_ep)))

    def _get_wave_grid(
        self, ep_samps: int
    ) -> tuple[bool, np.ndarray | None, np.ndarray | None, np.ndarray | None, np.ndarray | None]:
        """Compute and cache interpolation grids (``ep_samps > MAX_SMOOTH_PTS_PER_EP``) and EMG min/max bin edges."""
        with self._lock:
            cached = self._wave_grid_cache.get(ep_samps)
            if cached is not None:
                return cached
        need_resample = ep_samps > MAX_SMOOTH_PTS_PER_EP
        rs_idx0: np.ndarray | None = None
        rs_idx1: np.ndarray | None = None
        rs_frac: np.ndarray | None = None
        if need_resample:
            x_new = np.linspace(0.0, float(ep_samps), SMOOTH_RESAMPLE_PTS + 1, dtype=np.float64)
            rs_idx0 = np.floor(x_new).astype(np.intp)
            # Clamp rs_idx1 so x_new[-1] == ep_samps does not read past the (ep_samps + 1)-length segment.
            rs_idx1 = np.minimum(rs_idx0 + 1, ep_samps)
            rs_frac = (x_new - rs_idx0).astype(np.float32)
        emg_edges = (
            np.linspace(0, ep_samps, EMG_BINS_PER_EP + 1, dtype=int)
            if ep_samps >= EMG_BINS_PER_EP * 2
            else None
        )
        grid = (need_resample, rs_idx0, rs_idx1, rs_frac, emg_edges)
        with self._lock:
            self._wave_grid_cache[ep_samps] = grid
        return grid

    def _build_waveforms_binary_for_epochs(
        self,
        epoch_indices: list[int],
        channels: list[str],
        start_ep: int | None = None,
        end_ep: int | None = None,
    ) -> bytes:
        """Encode 0-based ``epoch_indices`` (capped at 32) into ``[uint32 hdr_len][4B JSON][4B Int16 blocks]``."""
        ch_list = [str(c) for c in channels if str(c)]
        if not ch_list:
            raise ValueError("No channels requested.")

        resolved_chs: dict[str, dict[str, object]] = {}
        missing_chs: list[str] = []

        with self._lock:
            bundle = self.scored_bundle
            if bundle is None or bundle["base_epochs_df"].empty:  # type: ignore[union-attr]
                raise ValueError("No active scoring session.")
            n_ep = int(len(bundle["base_epochs_df"]))  # type: ignore[arg-type]
            ep_samps = int(bundle["ep_samps"])  # type: ignore[arg-type]
            fk = bundle.get("committed_file_key")
            refs = list(bundle.get("committed_refs") or [])  # type: ignore[arg-type]
            ref_key = tuple(sorted(refs))
            disp_sf = float(bundle.get("disp_sfreq") or 200.0)  # type: ignore[arg-type]
            overrides = bundle.get("committed_type_overrides") or {}
            disp_cache: dict = self.data_cache.setdefault("disp_channels", {})  # type: ignore[assignment]
            disp_finite: dict = self.data_cache.setdefault("disp_finite", {})  # type: ignore[assignment]
            cache_valid = self.data_cache.get("file_key") == fk

            for ch_name in ch_list:
                if cache_valid:
                    ctype = str(
                        overrides.get(ch_name)  # type: ignore[union-attr]
                        or classify_sleep_channels([ch_name], ref_chs=refs).get(ch_name, "eeg")
                    ).lower()
                    ck = (ch_name, ctype, round(disp_sf, 3), ref_key)
                    if ck in disp_cache:
                        w1, y1 = disp_cache[ck]
                        if ck not in disp_finite:
                            disp_finite[ck] = bool(np.isfinite(w1).all())
                        resolved_chs[ch_name] = build_channel_meta_entry(
                            ch_name,
                            ctype,
                            float(y1),
                            include_display_fields=False,
                            wave=w1,
                            all_finite=bool(disp_finite[ck]),
                        )
                        continue
                missing_chs.append(ch_name)

        for ch_name in missing_chs:
            loaded = self.ensure_display_channel(ch_name)
            if loaded is not None:
                resolved_chs[ch_name] = loaded

        dedup_eps = list(dict.fromkeys(int(ep) for ep in epoch_indices if 0 <= int(ep) < n_ep))
        if not dedup_eps:
            raise ValueError("Empty or invalid epoch range.")
        # Cap per-request batches at 32 epochs to bound server RAM and HTTP payload size.
        if len(dedup_eps) > 32:
            dedup_eps = dedup_eps[:32]

        need_resample, rs_idx0, rs_idx1, rs_frac, emg_edges = self._get_wave_grid(ep_samps)
        ch_meta_list, ch_bytes_list = encode_channel_waveforms_int16(
            ch_list, resolved_chs, dedup_eps, ep_samps, need_resample, rs_idx0, rs_idx1, rs_frac, emg_edges
        )

        hdr_start = dedup_eps[0] if start_ep is None else start_ep
        hdr_end = (dedup_eps[-1] + 1) if end_ep is None else end_ep
        header_json = json.dumps(
            {
                "startEp": hdr_start,
                "endEp": hdr_end,
                "epochs": dedup_eps,
                "channels": ch_meta_list,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        # Pad JSON header with trailing spaces (valid JSON) so Int16 blocks start on a 4-byte boundary.
        pad_hdr = (-len(header_json)) % 4
        if pad_hdr:
            header_json += b" " * pad_hdr

        return struct.pack("<I", len(header_json)) + header_json + b"".join(ch_bytes_list)

    def build_waveforms_binary(self, start_ep: int, end_ep: int, channels: list[str]) -> bytes:
        """Encode contiguous 0-based ``[start_ep, end_ep)`` (capped at 32 epochs) into binary Int16 packet."""
        with self._lock:
            bundle = self.scored_bundle
            if bundle is None or bundle["base_epochs_df"].empty:  # type: ignore[union-attr]
                raise ValueError("No active scoring session.")
            n_ep = int(len(bundle["base_epochs_df"]))  # type: ignore[arg-type]

        s_ep = max(0, int(start_ep))
        e_ep = min(n_ep, int(end_ep))
        if e_ep <= s_ep:
            raise ValueError(f"Empty or invalid epoch range [{start_ep}, {end_ep}).")
        if (e_ep - s_ep) > 32:
            e_ep = s_ep + 32
        return self._build_waveforms_binary_for_epochs(
            list(range(s_ep, e_ep)), channels, start_ep=s_ep, end_ep=e_ep
        )

    def build_waveforms_binary_epochs(self, epochs: list[int], channels: list[str]) -> bytes:
        """Encode deduplicated 0-based ``epochs`` (capped at 32) into binary Int16 packet."""
        return self._build_waveforms_binary_for_epochs(epochs, channels)

    def _prepare_export(
        self, req: dict[str, object]
    ) -> tuple[str, int, int, str, Path, Path, str, dict[str, object], pd.DataFrame, dict[int, str], set[int], dict[str, object] | None]:
        """Snapshot active session/dataframe under ``_lock``, resolve filename/dir, and build export content (12-tuple)."""
        with self._lock:
            bundle, sk, edits, mas = self._active_context_locked()
            scored_df = build_scored_epochs_df(bundle, edits, mas)
            edits_copy = dict(edits)
            mas_copy = set(mas)
            ma_rev_copy = set(self.ma_reviewed.get(sk, set()))
            cons_counts = self._compute_consensus_counts_locked(bundle, edits_copy, ma_rev_copy)

        fmt_key = normalize_export_fmt_key(str(req.get("fmt_key") or req.get("format") or "markers"))
        use_rk = bool(req.get("use_rk", False))
        include_events = bool(req.get("include_events", True))
        stem = str(bundle["committed_stem"])
        fname = resolve_export_filename(fmt_key, str(req.get("filename") or ""), stem)
        target_dir = _normalize_user_path(str(req.get("output_dir") or ""), ".")
        target_path = target_dir / fname

        export_text, n_rows, _, n_unscored, preview_str = build_export_content(
            fmt_key=fmt_key,
            use_rk=use_rk,
            include_events=include_events,
            scored_bundle=bundle,
            scored_df=scored_df,
        )
        return (
            export_text,
            n_rows,
            n_unscored,
            preview_str,
            target_dir,
            target_path,
            fname,
            bundle,
            scored_df,
            edits_copy,
            mas_copy,
            cons_counts,
        )

    def _collect_export_safety_refs_locked(
        self, bundle: dict[str, object]
    ) -> tuple[list[tuple[str, str | Path | None]], list[str | Path | None]]:
        """Collect input folders and original source/marker files for export collision checks (requires ``_lock``)."""
        input_dirs: list[tuple[str, str | Path | None]] = [("Input EEG folder", self.data_dir)]
        source_files: list[str | Path | None] = []
        eeg_path_str = bundle.get("committed_eeg_path")
        stem_low = str(bundle.get("committed_stem") or "").strip().lower()
        if eeg_path_str:
            eeg_path = Path(str(eeg_path_str))
            input_dirs.append(("Recording folder", eeg_path.parent))
            source_files.append(eeg_path)
            if eeg_path.suffix.lower() == ".vhdr":
                try:
                    vhdr_meta = detect_vhdr_metadata(eeg_path)
                except Exception:
                    vhdr_meta = {}
                marker_file = vhdr_meta.get("marker_file") if isinstance(vhdr_meta, dict) else None
                if marker_file:
                    cand_mf = eeg_path.parent / str(marker_file)
                    if cand_mf.is_file():
                        source_files.append(cand_mf)
                vmrk_sib = eeg_path.with_suffix(".vmrk")
                if vmrk_sib.is_file():
                    source_files.append(vmrk_sib)
            if stem_low and eeg_path.parent.is_dir():
                target_names = {f"{stem_low}.vmrk", f"{stem_low}.markers"}
                try:
                    for entry in eeg_path.parent.iterdir():
                        if entry.is_file() and entry.name.lower() in target_names:
                            source_files.append(entry)
                except OSError:
                    pass
        resume_path_str = bundle.get("committed_resume_path")
        if resume_path_str:
            rp = Path(str(resume_path_str))
            if rp.is_file() and not rp.name.lower().endswith(".onera.json"):
                source_files.append(rp)
        return input_dirs, source_files

    def check_export_safety(self, req: dict[str, object]) -> dict[str, object]:
        """Check whether export destination overlaps input folders or existing/source files."""
        with self._lock:
            bundle, _, _, _ = self._active_context_locked()
            fmt_key = normalize_export_fmt_key(str(req.get("fmt_key") or req.get("format") or "markers"))
            stem = str(bundle["committed_stem"])
            fname = resolve_export_filename(fmt_key, str(req.get("filename") or ""), stem)
            target_dir = _normalize_user_path(str(req.get("output_dir") or ""), ".")
            input_dirs, source_files = self._collect_export_safety_refs_locked(bundle)
        return check_export_safety(
            target_dir,
            [fname],
            input_dirs=input_dirs,
            source_files=source_files,
        )

    def preview_export(self, req: dict[str, object]) -> dict[str, object]:
        """Return export stats, unresolved conflict counts, and truncated text preview without disk writes."""
        _, n_rows, n_unscored, preview_str, _, target_path, fname, bundle, _, _, _, cons_counts = self._prepare_export(req)
        fmt_key = normalize_export_fmt_key(str(req.get("fmt_key") or req.get("format") or "markers"))
        cmeta = dict(bundle.get("consensus_meta") or {})  # type: ignore[arg-type]
        return {
            "fmt_key": fmt_key,
            "filename": fname,
            "target_path": str(target_path),
            "n_rows": n_rows,
            "n_unscored": n_unscored,
            "n_unresolved_conflicts": int(cons_counts["n_unresolved"]) if cons_counts else 0,
            "n_unresolved_stage_conflicts": int(cons_counts["n_unresolved_stage"]) if cons_counts else 0,
            "s1_label": str(cmeta.get("scorer1_label") or "Scorer 1") if cmeta else "Scorer 1",
            "preview": preview_str,
        }

    def save_export(self, req: dict[str, object]) -> dict[str, object]:
        """Write export file (LF), persist ``output_dir`` pref, best-effort save sidecar, and refresh discovered scorings."""
        (
            export_text,
            n_rows,
            n_unscored,
            preview_str,
            target_dir,
            target_path,
            fname,
            bundle,
            scored_df,
            edits_copy,
            mas_copy,
            cons_counts,
        ) = self._prepare_export(req)
        writable, write_err = check_dir_writable(target_dir, create=True)
        if not writable:
            raise PermissionError(write_err or f"Output folder is not writable: {target_dir}")
        # Force newline="" so Windows text mode never converts LF exports into CRLF.
        atomic_write_text(target_path, export_text, encoding="utf-8", newline="")
        set_prefs("scorer", {"output_dir": str(target_dir)})

        # Best-effort sidecar write: never fail an already-written primary export on sidecar I/O errors.
        sidecar_path_str = ""
        try:
            sidecar_payload = build_sidecar_payload(
                scored_bundle=bundle,
                scored_df=scored_df,
                manual_edits=edits_copy,
                ma_flags=mas_copy,
                target_stem=target_path.stem,
            )
            sidecar_dir = target_dir / ".onera_sessions"
            sidecar_dir.mkdir(parents=True, exist_ok=True)
            sidecar_path = sidecar_dir / f"{target_path.stem}.onera.json"
            atomic_write_text(sidecar_path, json.dumps(sidecar_payload, indent=2), encoding="utf-8", newline="")
            sidecar_path_str = f".onera_sessions/{sidecar_path.name}"
        except Exception:
            pass

        saved_scorings: list[dict[str, object]] | None = None
        with self._lock:
            self.output_dir = str(target_dir)
            sel_rec = dict(self.selected_recording) if self.selected_recording else None
        if sel_rec is not None:
            saved_scorings = self._refresh_discovered_scorings(sel_rec)
            with self._lock:
                if self.selected_recording is not None:
                    self.selected_recording["saved_scorings"] = saved_scorings

        cmeta = dict(bundle.get("consensus_meta") or {})  # type: ignore[arg-type]
        resp: dict[str, object] = {
            "filename": fname,
            "target_path": str(target_path),
            "n_rows": n_rows,
            "n_unscored": n_unscored,
            "n_unresolved_conflicts": int(cons_counts["n_unresolved"]) if cons_counts else 0,
            "n_unresolved_stage_conflicts": int(cons_counts["n_unresolved_stage"]) if cons_counts else 0,
            "s1_label": str(cmeta.get("scorer1_label") or "Scorer 1") if cmeta else "Scorer 1",
            "preview": preview_str,
            "sidecar_relpath": sidecar_path_str,
        }
        if saved_scorings is not None:
            resp["saved_scorings"] = saved_scorings
        return resp

    def download_export(self, req: dict[str, object]) -> tuple[bytes, str]:
        """Return ``(utf8_bytes, resolved_filename)`` for browser export download."""
        export_text, _, _, _, _, _, fname, _, _, _, _, _ = self._prepare_export(req)
        return export_text.encode("utf-8"), fname

    def export_hypnogram_image(self, req: dict[str, object]) -> tuple[bytes, str, str]:
        """Render the finalized full-night hypnogram (30 s epochs) and return ``(bytes, media_type, filename)``.

        SVG output is honored only when ``style == "apa"`` (theme mode always emits PNG).
        """
        with self._lock:
            bundle, _, edits, mas = self._active_context_locked()
            scored_df = build_scored_epochs_df(bundle, edits, mas)
            stages = [str(s) for s in scored_df["Final_Stage"].tolist()]
            ma_flags = [bool(v) for v in scored_df["Has_MA"].tolist()] if "Has_MA" in scored_df.columns else []
            stem = str(bundle.get("committed_stem") or "recording")
            recording_label = str(bundle.get("committed_recording_label") or stem)
            meas_date = bundle.get("committed_meas_date")
            plot_events = list(bundle.get("plot_events") or [])  # type: ignore[arg-type]

        start_time_sec = (
            float(meas_date.hour * 3600 + meas_date.minute * 60 + meas_date.second)  # type: ignore[union-attr]
            + float(meas_date.microsecond) * 1e-6  # type: ignore[union-attr]
            if meas_date is not None
            else None
        )
        style = "apa" if str(req.get("style") or "theme").strip().lower() == "apa" else "theme"
        theme = str(req.get("theme") or "light").strip().lower()
        fmt = "svg" if (style == "apa" and str(req.get("fmt") or "png").strip().lower() == "svg") else "png"
        show_events = bool(req.get("show_events", False))
        raw_selected_markers = req.get("selected_markers")
        selected_markers = (
            [str(m) for m in raw_selected_markers]
            if isinstance(raw_selected_markers, list)
            else None
        )
        show_ma = bool(req.get("show_ma", False))
        highlight_rem = bool(req.get("highlight_rem", True))
        include_title = bool(req.get("include_title", False))
        use_rk = bool(req.get("use_rk", False))
        title = str(req.get("title") or "").strip() or f"Hypnogram — {recording_label}"

        raw_bytes, media_type = render_hypnogram_image(
            stages,
            style=style,
            theme=theme,
            fmt=fmt,
            epoch_sec=30.0,
            start_time_sec=start_time_sec,
            events=plot_events,
            show_events=show_events,
            selected_markers=selected_markers,
            ma_flags=ma_flags,
            show_ma=show_ma,
            highlight_rem=highlight_rem,
            include_title=include_title,
            use_rk=use_rk,
            title=title,
        )
        fname = build_hypnogram_image_filename(stem, style=style, theme=theme, fmt=fmt)
        return raw_bytes, media_type, fname
