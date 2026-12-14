"""FastAPI application routes and live SSE state streaming for the unified Onera Hub."""

from __future__ import annotations

import asyncio
import json
import queue
import webbrowser
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel

from onera_common.server import (
    LifecycleManager,
    NoCacheStaticFiles,
    favicon_response,
    mount_shared_static,
    no_cache_index_response,
)

from onera_common.updates import get_local_version

from .manager import HubManager, ICON_PATH, REPO_ROOT, VALID_THEMES
from .shortcuts import create_desktop_shortcut

STATIC_DIR = Path(__file__).resolve().parent / "static"
APP_VERSION = get_local_version()


class LaunchRequest(BaseModel):
    """Request payload for ``POST /api/apps/{app_id}/launch`` (``mode``: ``"app"`` or ``"browser"``)."""

    mode: str = "app"


class ThemeRequest(BaseModel):
    """Request payload for ``POST /api/theme`` (``theme``: ``"light"``, ``"night"``, or ``"dark"``)."""

    theme: str = "light"


class MoonRequest(BaseModel):
    """Request payload for ``POST /api/hub/moon`` (``moon_lit`` boolean state)."""

    moon_lit: bool = False


class UpdateStartRequest(BaseModel):
    """Request payload for ``POST /api/update/start`` (reinstall/sync, optional ``branch`` or ``version`` tag)."""

    force: bool = False
    branch: str = ""
    version: str = ""


class RestoreBackupRequest(BaseModel):
    """Request payload for ``POST /api/update/restore`` (backup ZIP filename, or ``""`` for newest)."""

    filename: str = ""


class ExternalUrlRequest(BaseModel):
    """Request payload for ``POST /api/open-external`` (validated ``http://`` or ``https://`` URL)."""

    url: str = ""


class ReopenHubRequest(BaseModel):
    """Request payload for ``POST /api/hub/reopen``."""

    prefer_browser: bool = False


hub_manager = HubManager(REPO_ROOT)
lifecycle = LifecycleManager(has_active_jobs_cb=hub_manager.should_keep_alive)

app = FastAPI(title="Onera Hub", version=APP_VERSION)
mount_shared_static(app)
app.mount("/static", NoCacheStaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def index() -> FileResponse:
    """``GET /``: serve the Hub ``index.html`` with ``no-store`` cache headers."""
    return no_cache_index_response(STATIC_DIR)


@app.get("/favicon.ico")
def favicon() -> FileResponse:
    """``GET /favicon.ico``: serve the shared Onera icon from ``ICON_PATH``."""
    return favicon_response(ICON_PATH)


@app.get("/api/state")
def get_state() -> dict[str, Any]:
    """``GET /api/state``: return the full Hub state snapshot from ``hub_manager``."""
    return hub_manager.get_state()


@app.get("/api/events")
async def stream_events(request: Request) -> StreamingResponse:
    """``GET /api/events``: stream live ``event: state`` updates and ~5 s keepalives via SSE."""
    # Track SSE connections so browser-fallback mode shuts down after the last Hub tab closes.
    lifecycle.on_connect()
    sub_queue = hub_manager.subscribe()

    async def _event_stream():
        tick = 0
        try:
            initial = json.dumps(hub_manager.get_state())
            yield f"event: state\ndata: {initial}\n\n"
            while not lifecycle.is_shutting_down:
                if await request.is_disconnected():
                    break
                try:
                    msg = sub_queue.get_nowait()
                    yield f"event: state\ndata: {msg}\n\n"
                    continue
                except queue.Empty:
                    pass
                # Poll at 0.15s for prompt disconnect detection; ping every ~5s to keep SSE alive.
                await asyncio.sleep(0.15)
                tick += 1
                if tick % 33 == 0:
                    yield ": ping\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            hub_manager.unsubscribe(sub_queue)
            lifecycle.on_disconnect()

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/apps/{app_id}/launch")
async def launch_app(app_id: str, req: LaunchRequest) -> dict[str, Any]:
    """``POST /api/apps/{app_id}/launch``: start or focus a child app in ``app`` or ``browser`` mode.

    Returns ``{"action", "state"}``; raises HTTP 400 on invalid mode and HTTP 404 on unknown ``app_id``.
    """
    if req.mode not in ("app", "browser"):
        raise HTTPException(status_code=400, detail="Invalid launch mode")
    try:
        # Offload blocking process spawn/window focus so the event loop and SSE keepalives stay responsive.
        return await asyncio.to_thread(hub_manager.launch_app, app_id, req.mode)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/apps/{app_id}/stop")
async def stop_app(app_id: str) -> dict[str, Any]:
    """``POST /api/apps/{app_id}/stop``: terminate a child app and close its native window.

    Returns ``{"action": "stopped", "state"}``; raises HTTP 404 on unknown ``app_id``.
    """
    try:
        return await asyncio.to_thread(hub_manager.stop_app, app_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/theme")
def set_theme(req: ThemeRequest) -> dict[str, Any]:
    """``POST /api/theme``: validate, persist, and propagate theme changes; raises HTTP 400 if invalid."""
    cleaned = (req.theme or "").strip().lower()
    if cleaned not in VALID_THEMES:
        raise HTTPException(status_code=400, detail="Theme must be light, night, or dark")
    return hub_manager.set_theme(cleaned)


@app.post("/api/hub/moon")
def set_moon_lit(req: MoonRequest) -> dict[str, bool]:
    """``POST /api/hub/moon``: persist and broadcast the Hub crescent-moon Easter egg state."""
    return hub_manager.set_moon_lit(req.moon_lit)


@app.post("/api/update/check")
async def check_updates() -> dict[str, Any]:
    """``POST /api/update/check``: check GitHub for the latest release off the event loop."""
    return await asyncio.to_thread(hub_manager.check_updates_now)


@app.post("/api/update/start")
def start_update(req: UpdateStartRequest) -> dict[str, Any]:
    """``POST /api/update/start``: launch a background update or version-switch maintenance job."""
    return hub_manager.start_update(force=req.force, branch=req.branch, version=req.version)


@app.post("/api/update/restore")
def restore_backup(req: RestoreBackupRequest) -> dict[str, Any]:
    """``POST /api/update/restore``: launch an offline rollback job from a local backup ZIP."""
    return hub_manager.start_restore_backup(filename=req.filename)


@app.post("/api/releases/refresh")
async def refresh_releases() -> dict[str, Any]:
    """``POST /api/releases/refresh``: fetch published GitHub releases and local backups off the event loop."""
    return await asyncio.to_thread(hub_manager.fetch_releases_now)


@app.post("/api/shortcut")
async def create_shortcut() -> dict[str, Any]:
    """``POST /api/shortcut``: create an OS-appropriate Desktop shortcut for Onera Hub."""
    return await asyncio.to_thread(create_desktop_shortcut, REPO_ROOT)


@app.post("/api/open-external")
def open_external(req: ExternalUrlRequest) -> dict[str, bool]:
    """``POST /api/open-external``: open a validated ``http://``/``https://`` URL in the system browser.

    Used because pywebview intercepts ``target="_blank"`` links; raises HTTP 400 on disallowed schemes.
    """
    cleaned = (req.url or "").strip()
    # Reject file://, javascript:, and custom protocol schemes before delegating to webbrowser.
    if not cleaned.startswith(("https://", "http://")):
        raise HTTPException(status_code=400, detail="Only http/https URLs are permitted")
    webbrowser.open(cleaned)
    return {"ok": True}


@app.post("/api/hub/reopen")
def reopen_hub(request: Request, req: ReopenHubRequest) -> dict[str, Any]:
    """``POST /api/hub/reopen``: authenticate and surface a running Hub window or browser tab."""
    token = request.headers.get("X-Onera-Token", "")
    if not hub_manager.verify_instance_token(token):
        raise HTTPException(status_code=403, detail="Invalid Hub instance token")
    result = hub_manager.reopen_hub(prefer_browser=req.prefer_browser)
    if result.get("shutting_down"):
        raise HTTPException(status_code=409, detail="Hub is shutting down")
    return result
