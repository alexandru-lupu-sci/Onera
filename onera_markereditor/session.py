"""Thread-safe session state, async scan/export jobs, and non-destructive batch orchestration."""

from __future__ import annotations

from pathlib import Path
import threading
import time
from typing import Any
import uuid

from onera_common.path_safety import check_dir_writable
from onera_common.paths import default_start_dir, normalize_user_path
from onera_prefs import get_pref, set_prefs

from .editor import (
    SUPPORTED_EXPORT_FORMATS,
    ExportCancelledError,
    apply_marker_edits,
    export_single_file,
    plan_file_export,
    validate_export_safety,
)
from .scanner import (
    SUPPORTED_INPUT_FORMATS,
    ScanCancelledError,
    scan_directory,
    summarize_file_entry,
)


class MarkerEditorManager:
    """Thread-safe coordinator for folder scanning, marker inspection, and batch export.

    Locking hierarchy: ``_lock`` (``RLock``) protects catalog and workspace state;
    ``_jobs_lock`` (``Lock``) protects async scan/export job status snapshots and
    always stays strictly below ``_lock`` so SSE polling never stalls on I/O.
    """

    def __init__(self) -> None:
        """Initialize saved folder prefs, empty catalog, and job tracking."""
        self._lock = threading.RLock()
        self._jobs_lock = threading.Lock()

        saved_in = get_pref("markereditor", "input_dir")
        saved_out = get_pref("markereditor", "output_dir")
        self.input_dir: str = saved_in or default_start_dir()
        self.output_dir: str = saved_out or ""
        self.auto_scan_saved: bool = bool(saved_in)

        self.scanned: bool = False
        self.entries_by_id: dict[str, dict[str, Any]] = {}
        self.ordered_ids: list[str] = []
        self.label_counts: dict[str, int] = {}
        self.scan_errors: list[dict[str, str]] = []
        self.selected_file_id: str | None = None

        self.jobs: dict[str, dict[str, Any]] = {}
        self._active_scan_job_id: str | None = None
        self._scan_cancel_events: dict[str, threading.Event] = {}
        self._active_export_job_id: str | None = None
        self._export_cancel_events: dict[str, threading.Event] = {}

    def has_active_jobs(self) -> bool:
        """Return ``True`` while any scan or export job is running."""
        with self._jobs_lock:
            return any(job.get("status") == "running" for job in self.jobs.values())

    def _update_job(self, job_id: str, **fields: Any) -> None:
        """Thread-safely update fields on ``self.jobs[job_id]``."""
        with self._jobs_lock:
            job = self.jobs.get(job_id)
            if job is not None:
                job.update(fields)

    def get_job_status(self, job_id: str) -> dict[str, Any] | None:
        """Return a shallow defensive copy of ``self.jobs[job_id]``, or ``None``."""
        with self._jobs_lock:
            job = self.jobs.get(job_id)
            if job is None:
                return None
            out = dict(job)
            for list_key in ("exported", "skipped", "failed", "written_files"):
                if isinstance(job.get(list_key), list):
                    out[list_key] = list(job[list_key])
            return out

    def get_initial_state(self) -> dict[str, Any]:
        """Return initial workspace preferences, format lists, and latest scan overview if ready."""
        with self._lock:
            overview = self._build_overview_locked() if self.scanned else None
            return {
                "input_dir": self.input_dir,
                "output_dir": self.output_dir,
                "scanned": self.scanned,
                "auto_scan_saved": self.auto_scan_saved,
                "supported_input_formats": list(SUPPORTED_INPUT_FORMATS),
                "supported_export_formats": list(SUPPORTED_EXPORT_FORMATS),
                "selected_file_id": self.selected_file_id,
                "overview": overview,
            }

    def set_output_dir(self, output_dir: str, *, persist: bool = True) -> dict[str, Any]:
        """Normalize and store the preferred output folder path."""
        cleaned = str(output_dir or "").strip()
        norm_out = str(normalize_user_path(cleaned, "")) if cleaned else ""
        with self._lock:
            self.output_dir = norm_out
            if persist and norm_out:
                set_prefs("markereditor", {"output_dir": norm_out})
        return {"output_dir": norm_out}

    def _build_overview_locked(self) -> dict[str, Any]:
        """Build catalog overview payload (requires ``self._lock``)."""
        files = [summarize_file_entry(self.entries_by_id[fid]) for fid in self.ordered_ids if fid in self.entries_by_id]
        total_markers = sum(int(f.get("marker_count") or 0) for f in files)
        eeg_count = sum(1 for f in files if f.get("kind") == "eeg")
        marker_file_count = len(files) - eeg_count
        sorted_labels = sorted(
            self.label_counts.items(),
            key=lambda kv: (-int(kv[1]), kv[0].lower()),
        )
        return {
            "input_dir": self.input_dir,
            "output_dir": self.output_dir,
            "total_files": len(files),
            "eeg_files": eeg_count,
            "marker_files": marker_file_count,
            "total_markers": total_markers,
            "unique_labels": [lbl for lbl, _ in sorted_labels],
            "label_counts": dict(sorted_labels),
            "errors": list(self.scan_errors),
            "files": files,
            "selected_file_id": self.selected_file_id,
        }

    def get_scan_overview(self) -> dict[str, Any]:
        """Return the latest folder scan overview."""
        with self._lock:
            return self._build_overview_locked()

    def get_file_detail(self, file_id: str) -> dict[str, Any]:
        """Return full metadata and marker list for *file_id*."""
        fid = str(file_id or "").strip()
        with self._lock:
            entry = self.entries_by_id.get(fid)
            if entry is None:
                raise FileNotFoundError(f"File not found in current scan: {fid}")
            self.selected_file_id = fid
            out = dict(entry)
            out["markers"] = [dict(m) for m in (entry.get("markers") or [])]
            return out

    def _validate_input_dir(self, input_dir: str) -> Path:
        """Normalize and validate an existing input directory path."""
        in_path = normalize_user_path(input_dir, default_start_dir(), resolve_relative=True)
        if not in_path.exists():
            raise FileNotFoundError(f"Input folder does not exist: '{in_path}'")
        if not in_path.is_dir():
            raise ValueError(f"Input path is not a folder: '{in_path}'")
        return in_path

    def _commit_scan_results(
        self,
        in_path: Path,
        output_dir: str,
        persist: bool,
        entries_by_id: dict[str, dict[str, Any]],
        ordered_ids: list[str],
        label_counts: dict[str, int],
        errors: list[dict[str, str]],
    ) -> dict[str, Any]:
        """Commit completed scan results under ``_lock`` and return overview."""
        with self._lock:
            self.input_dir = str(in_path)
            if str(output_dir or "").strip():
                self.output_dir = str(normalize_user_path(output_dir, ""))
            self.entries_by_id = entries_by_id
            self.ordered_ids = ordered_ids
            self.label_counts = label_counts
            self.scan_errors = errors
            self.scanned = True
            if self.selected_file_id not in entries_by_id:
                self.selected_file_id = ordered_ids[0] if ordered_ids else None
            if persist:
                prefs_up: dict[str, Any] = {"input_dir": self.input_dir}
                if self.output_dir:
                    prefs_up["output_dir"] = self.output_dir
                set_prefs("markereditor", prefs_up)
            return self._build_overview_locked()

    def scan_directory_sync(
        self,
        input_dir: str,
        output_dir: str = "",
        *,
        persist: bool = True,
    ) -> dict[str, Any]:
        """Synchronously scan *input_dir* header-only and return the catalog overview."""
        in_path = self._validate_input_dir(input_dir)
        entries_by_id, ordered_ids, label_counts, errors = scan_directory(in_path)
        return self._commit_scan_results(
            in_path,
            output_dir,
            persist,
            entries_by_id,
            ordered_ids,
            label_counts,
            errors,
        )

    def start_scan_job(
        self,
        input_dir: str,
        output_dir: str = "",
        *,
        persist: bool = True,
    ) -> dict[str, Any]:
        """Launch a background header-only directory scan with cooperative cancellation."""
        in_path = self._validate_input_dir(input_dir)

        # Cancel any currently running scan before launching the new one.
        with self._jobs_lock:
            prev_id = self._active_scan_job_id
            if prev_id and prev_id in self._scan_cancel_events:
                self._scan_cancel_events[prev_id].set()

            job_id = uuid.uuid4().hex[:12]
            cancel_ev = threading.Event()
            self._active_scan_job_id = job_id
            self._scan_cancel_events[job_id] = cancel_ev
            self.jobs[job_id] = {
                "job_id": job_id,
                "kind": "scan",
                "status": "running",
                "pct": 0,
                "completed": 0,
                "total": 0,
                "current_file": "",
                "eta_sec": None,
                "subtitle": "Discovering EEG & marker files...",
                "error": None,
                "overview": None,
            }

        threading.Thread(
            target=self._run_scan_worker,
            args=(job_id, in_path, output_dir, persist, cancel_ev),
            daemon=True,
        ).start()
        return {"job_id": job_id}

    def _run_scan_worker(
        self,
        job_id: str,
        in_path: Path,
        output_dir: str,
        persist: bool,
        cancel_ev: threading.Event,
    ) -> None:
        """Background worker for ``start_scan_job``."""
        t0 = time.monotonic()

        def _on_progress(completed: int, total: int, filename: str) -> None:
            pct = int(round((completed / max(1, total)) * 100.0)) if total > 0 else 100
            elapsed = max(0.001, time.monotonic() - t0)
            eta = round((elapsed / completed) * (total - completed), 1) if (completed > 0 and total > completed) else 0.0
            self._update_job(
                job_id,
                completed=completed,
                total=total,
                pct=min(99, pct),
                current_file=filename,
                eta_sec=eta,
                subtitle=f"Scanning {completed}/{total}: {filename}",
            )

        try:
            entries_by_id, ordered_ids, label_counts, errors = scan_directory(
                in_path,
                progress_cb=_on_progress,
                cancel_event=cancel_ev,
            )
            if cancel_ev.is_set():
                raise ScanCancelledError("Scan cancelled.")
            overview = self._commit_scan_results(
                in_path,
                output_dir,
                persist,
                entries_by_id,
                ordered_ids,
                label_counts,
                errors,
            )
            self._update_job(
                job_id,
                status="done",
                pct=100,
                completed=len(ordered_ids),
                total=len(ordered_ids),
                current_file="",
                eta_sec=0.0,
                subtitle=f"Found {len(ordered_ids)} file(s)",
                overview=overview,
            )
        except ScanCancelledError:
            self._update_job(
                job_id,
                status="cancelled",
                subtitle="Scan cancelled",
                error=None,
            )
        except Exception as exc:
            self._update_job(
                job_id,
                status="error",
                error=str(exc),
                subtitle=f"Scan error: {exc}",
            )

    def cancel_scan_job(self, job_id: str | None = None) -> dict[str, Any]:
        """Signal cooperative cancellation for an active scan job."""
        with self._jobs_lock:
            target_id = job_id or self._active_scan_job_id
            if not target_id or target_id not in self._scan_cancel_events:
                return {"cancelled": False, "job_id": target_id}
            self._scan_cancel_events[target_id].set()
            job = self.jobs.get(target_id)
            if job and job.get("status") == "running":
                job["subtitle"] = "Stopping scan..."
            return {"cancelled": True, "job_id": target_id}

    def _resolve_scope_entries(
        self,
        scope: str,
        file_id: str | None = None,
        file_ids: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        """Resolve ``single | selected | all`` scope into catalog entry dicts."""
        sc = str(scope or "all").strip().lower()
        with self._lock:
            if not self.scanned or not self.ordered_ids:
                raise ValueError("No scanned files available. Scan a folder first.")
            if sc == "single":
                fid = str(file_id or (file_ids[0] if file_ids else "") or self.selected_file_id or "").strip()
                if not fid or fid not in self.entries_by_id:
                    raise ValueError(f"Selected file not found: {fid}")
                return [self.entries_by_id[fid]]
            if sc == "selected":
                seen: set[str] = set()
                out: list[dict[str, Any]] = []
                for fid in (file_ids or []):
                    clean_id = str(fid or "").strip()
                    if clean_id in self.entries_by_id and clean_id not in seen:
                        seen.add(clean_id)
                        out.append(self.entries_by_id[clean_id])
                if not out:
                    raise ValueError("No valid files selected for batch operation.")
                return out
            if sc == "all":
                return [self.entries_by_id[fid] for fid in self.ordered_ids if fid in self.entries_by_id]
            raise ValueError(f"Invalid scope '{scope}'. Expected 'single', 'selected', or 'all'.")

    def preview_edits(self, req: dict[str, Any]) -> dict[str, Any]:
        """Dry-run marker rename/remove rules across the target scope without touching disk."""
        scope = str(req.get("scope") or "all")
        entries = self._resolve_scope_entries(
            scope,
            file_id=req.get("file_id"),
            file_ids=req.get("file_ids"),
        )
        rename_rules = req.get("rename_rules") or []
        remove_labels = req.get("remove_labels") or []
        remove_match_case = bool(req.get("remove_match_case", True))
        per_file_edits = req.get("per_file_edits") or {}
        include_markers_for = str(req.get("include_markers_for") or "").strip()

        total_orig = 0
        total_final = 0
        total_renamed = 0
        total_removed = 0
        per_file: list[dict[str, Any]] = []
        preview_markers: list[dict[str, Any]] | None = None

        for entry in entries:
            fid = entry["file_id"]
            edited, stats = apply_marker_edits(
                entry.get("markers") or [],
                rename_rules=rename_rules,
                remove_labels=remove_labels,
                remove_match_case=remove_match_case,
                per_file_edit=per_file_edits.get(fid),
            )
            total_orig += stats["original_count"]
            total_final += stats["final_count"]
            total_renamed += stats["renamed_count"]
            total_removed += stats["removed_count"]
            per_file.append({
                "file_id": fid,
                "filename": entry["filename"],
                **stats,
            })
            if include_markers_for and fid == include_markers_for:
                preview_markers = edited

        return {
            "scope": scope,
            "target_count": len(entries),
            "total_original": total_orig,
            "total_final": total_final,
            "total_renamed": total_renamed,
            "total_removed": total_removed,
            "per_file": per_file,
            "preview_markers": preview_markers,
        }

    def check_export(self, req: dict[str, Any]) -> dict[str, Any]:
        """Run pre-flight read-only source protection, writability, and overwrite checks."""
        entries = self._resolve_scope_entries(
            str(req.get("scope") or "all"),
            file_id=req.get("file_id"),
            file_ids=req.get("file_ids"),
        )
        with self._lock:
            in_dir = self.input_dir
            all_entries = [self.entries_by_id[fid] for fid in self.ordered_ids if fid in self.entries_by_id]
        return validate_export_safety(
            in_dir,
            str(req.get("output_dir") or ""),
            entries,
            all_entries,
            export_format=str(req.get("export_format") or "same_as_input"),
            brainvision_mode=str(req.get("brainvision_mode") or "vmrk_only"),
            custom_filename=str(req.get("custom_filename") or ""),
            filename_suffix=str(req.get("filename_suffix") or ""),
        )

    def start_export_job(self, req: dict[str, Any]) -> dict[str, Any]:
        """Validate source protection & writability, then start an async cancellable batch export."""
        entries = self._resolve_scope_entries(
            str(req.get("scope") or "all"),
            file_id=req.get("file_id"),
            file_ids=req.get("file_ids"),
        )
        out_dir_str = str(req.get("output_dir") or "").strip()
        export_format = str(req.get("export_format") or "same_as_input")
        brainvision_mode = str(req.get("brainvision_mode") or "vmrk_only")
        raw_custom_filename = str(req.get("custom_filename") or "")
        raw_filename_suffix = str(req.get("filename_suffix") or "")
        eff_custom = raw_custom_filename if len(entries) == 1 else ""
        eff_suffix = "" if len(entries) == 1 else raw_filename_suffix

        with self._lock:
            in_dir = self.input_dir
            all_entries = [self.entries_by_id[fid] for fid in self.ordered_ids if fid in self.entries_by_id]

        safety = validate_export_safety(
            in_dir,
            out_dir_str,
            entries,
            all_entries,
            export_format=export_format,
            brainvision_mode=brainvision_mode,
            custom_filename=eff_custom,
            filename_suffix=eff_suffix,
        )
        if safety["blocked"]:
            raise ValueError(str(safety.get("block_reason") or "Read-only source protection blocked export."))

        out_path = normalize_user_path(out_dir_str, "")
        writable, write_err = check_dir_writable(out_path, create=True)
        if not writable:
            raise PermissionError(str(write_err or f"Output folder '{out_path}' is not writable."))

        # Snapshot entries and build export plans before spawning worker.
        work_items: list[tuple[dict[str, Any], dict[str, Any]]] = []
        pre_skipped: list[dict[str, str]] = []
        for entry in entries:
            plan = plan_file_export(
                entry,
                out_path,
                export_format,
                brainvision_mode=brainvision_mode,
                custom_filename=eff_custom,
                filename_suffix=eff_suffix,
            )
            if not plan["compatible"]:
                pre_skipped.append({
                    "file_id": str(entry["file_id"]),
                    "filename": str(entry["filename"]),
                    "reason": str(plan["reason"] or "Incompatible format"),
                })
                continue
            entry_snap = dict(entry)
            entry_snap["markers"] = [dict(m) for m in (entry.get("markers") or [])]
            work_items.append((entry_snap, plan))

        if not work_items:
            reasons = "; ".join(f"{s['filename']}: {s['reason']}" for s in pre_skipped[:3])
            raise ValueError(f"No compatible files to export. {reasons}".strip())

        self.set_output_dir(str(out_path), persist=True)

        with self._jobs_lock:
            job_id = uuid.uuid4().hex[:12]
            cancel_ev = threading.Event()
            self._active_export_job_id = job_id
            self._export_cancel_events[job_id] = cancel_ev
            self.jobs[job_id] = {
                "job_id": job_id,
                "kind": "export",
                "status": "running",
                "pct": 0,
                "completed": 0,
                "total": len(work_items),
                "current_file": work_items[0][0]["filename"],
                "eta_sec": None,
                "subtitle": f"Starting export of {len(work_items)} file(s)...",
                "output_dir": str(out_path),
                "exported": [],
                "skipped": pre_skipped,
                "failed": [],
                "written_files": [],
                "error": None,
            }

        edit_cfg = {
            "rename_rules": list(req.get("rename_rules") or []),
            "remove_labels": list(req.get("remove_labels") or []),
            "remove_match_case": bool(req.get("remove_match_case", True)),
            "per_file_edits": dict(req.get("per_file_edits") or {}),
            "fallback_sfreq": float(req.get("fallback_sfreq") or 500.0),
        }

        threading.Thread(
            target=self._run_export_worker,
            args=(job_id, work_items, pre_skipped, edit_cfg, cancel_ev),
            daemon=True,
        ).start()
        return {"job_id": job_id}

    def _run_export_worker(
        self,
        job_id: str,
        work_items: list[tuple[dict[str, Any], dict[str, Any]]],
        pre_skipped: list[dict[str, str]],
        edit_cfg: dict[str, Any],
        cancel_ev: threading.Event,
    ) -> None:
        """Background batch export worker supporting live progress and clean cancellation."""
        t0 = time.monotonic()
        total = len(work_items)
        exported: list[dict[str, Any]] = []
        failed: list[dict[str, str]] = []
        written_files: list[str] = []

        try:
            for idx, (entry, plan) in enumerate(work_items):
                if cancel_ev.is_set():
                    raise ExportCancelledError("Export cancelled.")

                fid = str(entry["file_id"])
                fname = str(entry["filename"])
                self._update_job(
                    job_id,
                    current_file=fname,
                    subtitle=f"Exporting {idx + 1}/{total}: {fname}",
                )

                try:
                    edited_markers, stats = apply_marker_edits(
                        entry.get("markers") or [],
                        rename_rules=edit_cfg["rename_rules"],
                        remove_labels=edit_cfg["remove_labels"],
                        remove_match_case=edit_cfg["remove_match_case"],
                        per_file_edit=edit_cfg["per_file_edits"].get(fid),
                    )
                    out_paths = export_single_file(
                        entry,
                        edited_markers,
                        plan,
                        fallback_sfreq=edit_cfg["fallback_sfreq"],
                        cancel_event=cancel_ev,
                    )
                    written_files.extend(out_paths)
                    exported.append({
                        "file_id": fid,
                        "filename": fname,
                        "outputs": out_paths,
                        **stats,
                    })
                except ExportCancelledError:
                    raise
                except Exception as exc:
                    failed.append({
                        "file_id": fid,
                        "filename": fname,
                        "error": str(exc),
                    })

                done_cnt = idx + 1
                elapsed = max(0.001, time.monotonic() - t0)
                eta = round((elapsed / done_cnt) * (total - done_cnt), 1) if done_cnt < total else 0.0
                pct = int(round((done_cnt / max(1, total)) * 100.0))
                self._update_job(
                    job_id,
                    completed=done_cnt,
                    pct=min(99 if done_cnt < total else 100, pct),
                    eta_sec=eta,
                    exported=list(exported),
                    failed=list(failed),
                    written_files=list(written_files),
                )

            summary = f"Exported {len(exported)}/{total} file(s)"
            if pre_skipped:
                summary += f" ({len(pre_skipped)} skipped)"
            if failed:
                summary += f" ({len(failed)} failed)"

            self._update_job(
                job_id,
                status="done",
                pct=100,
                completed=total,
                current_file="",
                eta_sec=0.0,
                subtitle=summary,
                exported=list(exported),
                failed=list(failed),
                written_files=list(written_files),
            )
        except ExportCancelledError:
            self._update_job(
                job_id,
                status="cancelled",
                current_file="",
                subtitle=f"Export cancelled ({len(exported)}/{total} completed)",
                exported=list(exported),
                failed=list(failed),
                written_files=list(written_files),
            )
        except Exception as exc:
            self._update_job(
                job_id,
                status="error",
                current_file="",
                error=str(exc),
                subtitle=f"Export failed: {exc}",
            )

    def cancel_export_job(self, job_id: str | None = None) -> dict[str, Any]:
        """Signal cooperative cancellation for an active batch export job."""
        with self._jobs_lock:
            target_id = job_id or self._active_export_job_id
            if not target_id or target_id not in self._export_cancel_events:
                return {"cancelled": False, "job_id": target_id}
            self._export_cancel_events[target_id].set()
            job = self.jobs.get(target_id)
            if job and job.get("status") == "running":
                job["subtitle"] = "Stopping export..."
            return {"cancelled": True, "job_id": target_id}
