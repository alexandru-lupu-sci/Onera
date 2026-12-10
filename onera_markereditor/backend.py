"""FastAPI application routes and SSE progress streams for Onera MarkerEditor."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel

from onera_common.paths import ICON_PATH
from onera_common.server import (
    LifecycleManager,
    NoCacheStaticFiles,
    favicon_response,
    mount_shared_static,
    no_cache_index_response,
    register_dialog_routes,
    stream_lifecycle_response,
)
from onera_common.updates import get_local_version, make_cached_update_checker

from .session import MarkerEditorManager

STATIC_DIR = Path(__file__).resolve().parent / "static"
APP_VERSION = get_local_version()
_get_cached_update_check = make_cached_update_checker(APP_VERSION)

app = FastAPI(title="Onera MarkerEditor", version=APP_VERSION)
mount_shared_static(app)
register_dialog_routes(app)
app.mount("/static", NoCacheStaticFiles(directory=str(STATIC_DIR)), name="static")

manager = MarkerEditorManager()
lifecycle = LifecycleManager(has_active_jobs_cb=manager.has_active_jobs)


class ScanRequest(BaseModel):
    """Body for ``POST /api/scan`` and ``POST /api/scan/start``."""

    input_dir: str
    output_dir: str = ""
    persist: bool = True


class CancelJobRequest(BaseModel):
    """Optional body identifying a job to cancel."""

    job_id: str | None = None


class OutputDirRequest(BaseModel):
    """Body for ``POST /api/output-dir``."""

    output_dir: str = ""
    persist: bool = True


class SelectFileRequest(BaseModel):
    """Body for ``POST /api/file/select``."""

    file_id: str


class RenameRule(BaseModel):
    """Single bulk rename mapping ``old_label -> new_label``."""

    old_label: str = ""
    new_label: str = ""
    old: str = ""
    new: str = ""


class EditPreviewRequest(BaseModel):
    """Body for ``POST /api/edits/preview``."""

    scope: str = "all"
    file_id: str | None = None
    file_ids: list[str] = []
    rename_rules: list[dict[str, Any]] = []
    remove_labels: list[str] = []
    remove_match_case: bool = True
    per_file_edits: dict[str, dict[str, Any]] = {}
    include_markers_for: str | None = None


class ExportCheckRequest(BaseModel):
    """Body for ``POST /api/export/check``."""

    scope: str = "all"
    file_id: str | None = None
    file_ids: list[str] = []
    output_dir: str = ""
    export_format: str = "same_as_input"
    brainvision_mode: str = "vmrk_only"
    custom_filename: str = ""
    filename_suffix: str = ""


class ExportStartRequest(BaseModel):
    """Body for ``POST /api/export/start``."""

    scope: str = "all"
    file_id: str | None = None
    file_ids: list[str] = []
    output_dir: str = ""
    export_format: str = "same_as_input"
    brainvision_mode: str = "vmrk_only"
    custom_filename: str = ""
    filename_suffix: str = ""
    rename_rules: list[dict[str, Any]] = []
    remove_labels: list[str] = []
    remove_match_case: bool = True
    per_file_edits: dict[str, dict[str, Any]] = {}
    fallback_sfreq: float = 500.0


@app.get("/")
def index() -> FileResponse:
    """``GET /``: serve MarkerEditor ``index.html`` with ``no-store`` cache headers."""
    return no_cache_index_response(STATIC_DIR)


@app.get("/favicon.ico")
def favicon() -> FileResponse:
    """``GET /favicon.ico``: serve shared Onera icon from ``ICON_PATH``."""
    return favicon_response(ICON_PATH)


@app.get("/api/state")
def get_state() -> dict[str, Any]:
    """``GET /api/state``: return workspace directories, format lists, and ``APP_VERSION``."""
    state = manager.get_initial_state()
    state["version"] = APP_VERSION
    return state


@app.get("/api/update-check")
async def get_update_check() -> dict[str, Any]:
    """``GET /api/update-check``: run cached GitHub release check off the event loop."""
    return await asyncio.to_thread(_get_cached_update_check)


@app.get("/api/lifecycle")
async def stream_lifecycle(request: Request) -> StreamingResponse:
    """``GET /api/lifecycle``: SSE client-presence stream deferring auto-exit while jobs run."""
    return stream_lifecycle_response(request, lifecycle)


@app.post("/api/output-dir")
def set_output_dir(req: OutputDirRequest) -> dict[str, Any]:
    """``POST /api/output-dir``: update and persist preferred output directory."""
    try:
        return manager.set_output_dir(req.output_dir, persist=req.persist)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/scan")
def scan_directory_sync(req: ScanRequest) -> dict[str, Any]:
    """``POST /api/scan``: synchronously scan ``input_dir`` header-only."""
    try:
        return manager.scan_directory_sync(req.input_dir, req.output_dir, persist=req.persist)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/scan/start")
def start_scan(req: ScanRequest) -> dict[str, Any]:
    """``POST /api/scan/start``: start an async cancellable header-only folder scan."""
    try:
        return manager.start_scan_job(req.input_dir, req.output_dir, persist=req.persist)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/scan/cancel")
def cancel_scan(req: CancelJobRequest | None = Body(default=None)) -> dict[str, Any]:
    """``POST /api/scan/cancel``: cooperatively cancel the active folder scan job."""
    target_id = req.job_id if req is not None else None
    return manager.cancel_scan_job(job_id=target_id)


@app.get("/api/scan/status/{job_id}")
def get_scan_status(job_id: str) -> dict[str, Any]:
    """``GET /api/scan/status/{job_id}``: return current scan job status."""
    job = manager.get_job_status(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
    return job


def _stream_job_progress(job_id: str) -> StreamingResponse:
    """Stream 20 Hz deduplicated SSE progress updates until ``done``, ``cancelled``, or ``error``."""
    async def _event_stream():
        last_sig = None
        while True:
            job = manager.get_job_status(job_id)
            if job is None:
                payload = json.dumps({"status": "error", "error": f"Unknown job: {job_id}"})
                yield f"data: {payload}\n\n"
                return
            sig = (
                job.get("status"),
                job.get("pct"),
                job.get("completed"),
                job.get("total"),
                job.get("current_file"),
                job.get("eta_sec"),
                job.get("subtitle"),
                job.get("error"),
            )
            if sig != last_sig:
                last_sig = sig
                yield f"data: {json.dumps(job)}\n\n"
            if job.get("status") in ("done", "cancelled", "error"):
                return
            await asyncio.sleep(0.05)

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/scan/progress/{job_id}")
async def stream_scan_progress(job_id: str) -> StreamingResponse:
    """``GET /api/scan/progress/{job_id}``: SSE progress stream for a folder scan."""
    return _stream_job_progress(job_id)


@app.get("/api/scan/result")
def get_scan_result() -> dict[str, Any]:
    """``GET /api/scan/result``: return latest folder scan overview."""
    return manager.get_scan_overview()


@app.get("/api/files")
def list_files() -> dict[str, Any]:
    """``GET /api/files``: return discovered file summaries from latest scan."""
    overview = manager.get_scan_overview()
    return {"files": overview["files"], "total_files": overview["total_files"]}


@app.get("/api/file")
def get_file(file_id: str = Query(...)) -> dict[str, Any]:
    """``GET /api/file``: return full metadata and marker list for ``file_id``."""
    try:
        return manager.get_file_detail(file_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/file/select")
def select_file(req: SelectFileRequest) -> dict[str, Any]:
    """``POST /api/file/select``: select ``file_id`` and return its metadata and markers."""
    try:
        return manager.get_file_detail(req.file_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/preview")
def preview_edits(req: EditPreviewRequest) -> dict[str, Any]:
    """``POST /api/edits/preview``: dry-run edit rules across ``single|selected|all`` scope."""
    try:
        return manager.preview_edits(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/check")
def check_export(req: ExportCheckRequest) -> dict[str, Any]:
    """``POST /api/export/check``: pre-flight source protection, writability, and overwrite check."""
    try:
        return manager.check_export(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/start")
def start_export(req: ExportStartRequest) -> dict[str, Any]:
    """``POST /api/export/start``: validate source protection and launch async batch export."""
    try:
        return manager.start_export_job(req.model_dump())
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/cancel")
def cancel_export(req: CancelJobRequest | None = Body(default=None)) -> dict[str, Any]:
    """``POST /api/export/cancel``: cooperatively cancel the active batch export job."""
    target_id = req.job_id if req is not None else None
    return manager.cancel_export_job(job_id=target_id)


@app.get("/api/export/status/{job_id}")
def get_export_status(job_id: str) -> dict[str, Any]:
    """``GET /api/export/status/{job_id}``: return current batch export status and summary."""
    job = manager.get_job_status(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
    return job


@app.get("/api/export/progress/{job_id}")
async def stream_export_progress(job_id: str) -> StreamingResponse:
    """``GET /api/export/progress/{job_id}``: SSE progress stream for a batch export job."""
    return _stream_job_progress(job_id)
