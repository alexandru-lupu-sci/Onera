"""FastAPI application routes, SSE streams, and binary waveform API for Onera SleepScorer.

Exposes the singleton ``SessionManager`` and ``LifecycleManager`` over REST,
SSE (client-presence lifecycle and 0.1 s job progress), binary Int16 waveform
frames, and text/image hypnogram exports.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

from onera_common.paths import ICON_PATH, content_disposition_attachment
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

from .session import SessionManager

STATIC_DIR = Path(__file__).resolve().parent / "static"
APP_VERSION = get_local_version()
_get_cached_update_check = make_cached_update_checker(APP_VERSION)

app = FastAPI(title="Onera SleepScorer", version=APP_VERSION)
mount_shared_static(app)
register_dialog_routes(app)
app.mount("/static", NoCacheStaticFiles(directory=str(STATIC_DIR)), name="static")

manager = SessionManager()
lifecycle = LifecycleManager(has_active_jobs_cb=manager.has_active_jobs)


class ScanRequest(BaseModel):
    """Body for ``POST /api/scan``: root EEG directory and optional export directory."""

    data_dir: str
    output_dir: str = ""


class SelectRecordingRequest(BaseModel):
    """Body for ``POST /api/recording/select``: catalog key returned by ``/api/scan``."""

    recording_key: str


class StageEditRequest(BaseModel):
    """Body for ``POST /api/edits/stage``: 0-based 30 s epoch indices and target stage label."""

    epochs: list[int]
    stage: str


class MaEditRequest(BaseModel):
    """Body for ``POST /api/edits/ma``: 0-based 30 s epoch indices to toggle ``+MA``."""

    epochs: list[int]


class ConsensusAcceptRequest(BaseModel):
    """Body for ``POST /api/edits/consensus_accept``: 0-based epoch indices and scorer (``1`` or ``2``)."""

    epochs: list[int]
    scorer: int


class EnsureChannelRequest(BaseModel):
    """Body for ``POST /api/channels/ensure``: exact recording channel name to load/cache."""

    channel: str


class ExportRequest(BaseModel):
    """Shared body for ``/api/export/{preview,save,download}`` (blank ``filename`` defaults to stem)."""

    fmt_key: str = "markers"
    output_dir: str = "."
    filename: str = ""
    use_rk: bool = False
    include_events: bool = True


class HypnogramImageExportRequest(BaseModel):
    """Body for ``POST /api/export/hypnogram_image`` (``fmt="svg"`` honored only when ``style="apa"``)."""

    style: str = "theme"
    theme: str = "light"
    fmt: str = "png"
    show_events: bool = False
    selected_markers: list[str] | None = None
    show_ma: bool = False
    highlight_rem: bool = True
    include_title: bool = False
    use_rk: bool = False
    title: str = ""


@app.get("/")
def index() -> FileResponse:
    """``GET /``: serve SleepScorer ``index.html`` with ``no-store`` cache headers."""
    return no_cache_index_response(STATIC_DIR)


@app.get("/favicon.ico")
def favicon() -> FileResponse:
    """``GET /favicon.ico``: serve shared Onera icon from ``ICON_PATH``."""
    return favicon_response(ICON_PATH)


@app.get("/api/state")
def get_state() -> dict[str, Any]:
    """``GET /api/state``: return initial workspace directories, catalog, and ``APP_VERSION``."""
    state = manager.get_initial_state()
    state["version"] = APP_VERSION
    return state


@app.get("/api/update-check")
async def get_update_check() -> dict[str, Any]:
    """``GET /api/update-check``: run cached GitHub release check off the async event loop."""
    # Offload synchronous HTTP lookup so the async event loop is never stalled.
    return await asyncio.to_thread(_get_cached_update_check)


@app.get("/api/lifecycle")
async def stream_lifecycle(request: Request) -> StreamingResponse:
    """``GET /api/lifecycle``: SSE client-presence stream deferring auto-exit while jobs run."""
    return stream_lifecycle_response(request, lifecycle)


@app.post("/api/scan")
def scan_dirs(req: ScanRequest) -> dict[str, Any]:
    """``POST /api/scan``: scan ``data_dir`` for EEG recordings and update ``output_dir``; 400 on error."""
    try:
        return manager.scan_directories(req.data_dir, req.output_dir)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/recording/select")
def select_recording(req: SelectRecordingRequest) -> dict[str, Any]:
    """``POST /api/recording/select``: load header, events, defaults, and saved scorings (404/400)."""
    try:
        return manager.select_recording(req.recording_key)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _read_upload(upload: UploadFile | None) -> tuple[bytes | None, str | None]:
    """Synchronously read an optional ``UploadFile`` into ``(bytes, filename)``, or ``(None, None)``."""
    if upload is not None and upload.filename:
        return upload.file.read(), upload.filename
    return None, None


@app.post("/api/score/start")
def start_score(
    config: str = Form(...),
    resume_file: UploadFile | None = File(None),
    scorer1_file: UploadFile | None = File(None),
    scorer2_file: UploadFile | None = File(None),
) -> dict[str, str]:
    """``POST /api/score/start``: parse JSON ``config`` + optional uploads and launch job (returns ``{"job_id"}``)."""
    try:
        cfg = json.loads(config)
        if not isinstance(cfg, dict):
            raise ValueError("Invalid scoring config payload.")
        resume_bytes, resume_name = _read_upload(resume_file)
        s1_bytes, s1_name = _read_upload(scorer1_file)
        s2_bytes, s2_name = _read_upload(scorer2_file)
        job_id = manager.start_scoring_job(
            cfg,
            resume_bytes=resume_bytes,
            resume_filename=resume_name,
            scorer1_bytes=s1_bytes,
            scorer1_filename=s1_name,
            scorer2_bytes=s2_bytes,
            scorer2_filename=s2_name,
        )
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/score/status/{job_id}")
def get_score_status(job_id: str) -> dict[str, Any]:
    """``GET /api/score/status/{job_id}``: return current scoring job status dict or HTTP 404."""
    job = manager.get_job_status(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
    return job


@app.get("/api/score/progress/{job_id}")
async def stream_score_progress(job_id: str) -> StreamingResponse:
    """``GET /api/score/progress/{job_id}``: SSE progress stream polling every 0.1 s until ``done``/``error``."""
    async def _event_stream():
        last_sig = None
        while True:
            job = manager.get_job_status(job_id)
            if job is None:
                payload = json.dumps({"status": "error", "error": f"Unknown job: {job_id}"})
                yield f"data: {payload}\n\n"
                return
            # Emit SSE frames only when visible progress fields change to avoid flooding the client.
            sig = (job.get("status"), job.get("pct"), job.get("subtitle"), job.get("error"))
            if sig != last_sig:
                last_sig = sig
                yield f"data: {json.dumps(job)}\n\n"
            if job.get("status") in ("done", "error"):
                return
            await asyncio.sleep(0.1)

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        # Disable proxy buffering so progress ticks flush immediately.
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.get("/api/session")
def get_session() -> dict[str, Any]:
    """``GET /api/session``: return full serialized active scoring session or HTTP 404."""
    try:
        return manager.get_serialized_session()
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/edits/stage")
def edit_stage(req: StageEditRequest) -> dict[str, Any]:
    """``POST /api/edits/stage``: apply stage override to 0-based epochs and return patch dict."""
    try:
        return manager.apply_stage_edit(req.epochs, req.stage)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/ma")
def edit_ma(req: MaEditRequest) -> dict[str, Any]:
    """``POST /api/edits/ma``: toggle ``+MA`` flag across 0-based epochs and return patch dict."""
    try:
        return manager.toggle_ma(req.epochs)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/consensus_accept")
def edit_consensus_accept(req: ConsensusAcceptRequest) -> dict[str, Any]:
    """``POST /api/edits/consensus_accept``: adopt Scorer 1 or 2 on 0-based epochs in consensus mode."""
    try:
        return manager.accept_consensus_scorer(req.epochs, req.scorer)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/undo")
def edit_undo() -> dict[str, Any]:
    """``POST /api/edits/undo``: revert the most recent stage, ``+MA``, or consensus action."""
    try:
        return manager.undo_last_edit()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/clear")
def edit_clear() -> dict[str, Any]:
    """``POST /api/edits/clear``: clear manual edits and undo history for the active session."""
    try:
        return manager.clear_all_edits()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/channels/ensure")
def ensure_channel(req: EnsureChannelRequest) -> dict[str, Any]:
    """``POST /api/channels/ensure``: lazily filter/cache ``req.channel`` and return UI metadata (404 if missing)."""
    res = manager.ensure_display_channel(req.channel)
    if res is None:
        raise HTTPException(status_code=404, detail=f"Channel unavailable: {req.channel}")
    return {
        "name": res["name"],
        "type": res["type"],
        "unit": res["unit"],
        "color": res["color"],
        "ylim": res["ylim"],
        "encodeMax": res["encodeMax"],
    }


@app.get("/api/waveforms")
def get_waveforms(
    start_ep: int | None = Query(None, ge=0),
    end_ep: int | None = Query(None, gt=0),
    epochs: str | None = Query(None),
    channels: list[str] = Query(...),
) -> Response:
    """``GET /api/waveforms``: return binary Int16 packet ``[uint32 hdr_len][4B JSON][4B Int16 blocks]``.

    Accepts either comma-separated 0-based ``epochs`` (takes precedence) or
    half-open ``[start_ep, end_ep)`` (capped at 32 epochs). Raises HTTP 400/500.
    """
    try:
        # Snapshot known channel names under _lock so a concurrent scoring run cannot swap scored_bundle mid-read.
        with manager._lock:
            known_chs = set(
                (manager.scored_bundle.get("all_recording_chs") or [])
                if manager.scored_bundle is not None
                else []
            )
        # Support both repeated (?channels=C3&channels=C4) and comma-joined params without splitting names containing commas.
        expanded: list[str] = []
        for item in channels:
            if item in known_chs or "," not in item:
                expanded.append(item)
            else:
                expanded.extend(part for part in item.split(",") if part)
        if epochs is not None and epochs.strip():
            tokens = [tok.strip() for tok in epochs.split(",") if tok.strip()]
            if not tokens:
                raise ValueError("Empty epochs parameter.")
            ep_list = [int(tok) for tok in tokens]
            raw_bytes = manager.build_waveforms_binary_epochs(ep_list, expanded)
        else:
            if start_ep is None or end_ep is None:
                raise ValueError("Provide either epochs or start_ep and end_ep.")
            raw_bytes = manager.build_waveforms_binary(start_ep, end_ep, expanded)
        return Response(content=raw_bytes, media_type="application/octet-stream")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/export/check")
def export_check(req: ExportRequest) -> dict[str, Any]:
    """``POST /api/export/check``: pre-flight writability, input-folder, and overwrite collision check."""
    try:
        return manager.check_export_safety(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/preview")
def export_preview(req: ExportRequest) -> dict[str, Any]:
    """``POST /api/export/preview``: render export counts and truncated text preview without disk I/O."""
    try:
        return manager.preview_export(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/save")
def export_save(req: ExportRequest) -> dict[str, Any]:
    """``POST /api/export/save``: write export file and ``.onera_sessions/<stem>.onera.json`` sidecar."""
    try:
        return manager.save_export(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/download")
def export_download(req: ExportRequest) -> Response:
    """``POST /api/export/download``: stream serialized UTF-8 staging export as an attachment."""
    try:
        raw_bytes, fname = manager.download_export(req.model_dump())
        return Response(
            content=raw_bytes,
            media_type="text/plain; charset=utf-8",
            headers={"Content-Disposition": content_disposition_attachment(str(fname))},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/hypnogram_image")
def export_hypnogram_image(req: HypnogramImageExportRequest) -> Response:
    """``POST /api/export/hypnogram_image``: render and return PNG/SVG hypnogram attachment."""
    try:
        raw_bytes, media_type, fname = manager.export_hypnogram_image(req.model_dump())
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={
                "Content-Disposition": content_disposition_attachment(str(fname)),
                # Prevent browsers from serving a stale cached image when re-exporting with the same filename.
                "Cache-Control": "no-store",
            },
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
