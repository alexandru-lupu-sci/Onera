"""FastAPI application routes for the unified Onera Hub."""

from __future__ import annotations

import asyncio
import json
import queue
import webbrowser
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .manager import HubManager, ICON_PATH, REPO_ROOT, VALID_THEMES
from .shortcuts import create_desktop_shortcut

STATIC_DIR = Path(__file__).resolve().parent / "static"


class LifecycleManager:
    """Track connected clients in browser fallback mode for clean auto-exit."""

    def __init__(self) -> None:
        self.auto_exit_enabled: bool = False
        self.active_clients: int = 0
        self.ever_connected: bool = False
        self.grace_seconds: float = 5.0
        self.is_shutting_down: bool = False
        self._shutdown_callback: Callable[[], None] | None = None
        self._shutdown_task: asyncio.Task[None] | None = None
        self._shutdown_triggered: bool = False

    def configure(
        self,
        shutdown_callback: Callable[[], None] | None,
        grace_seconds: float = 5.0,
        enabled: bool = True,
    ) -> None:
        self._shutdown_callback = shutdown_callback
        self.grace_seconds = float(grace_seconds)
        self.auto_exit_enabled = bool(enabled)
        self.is_shutting_down = False
        self._shutdown_triggered = False

    def mark_shutting_down(self) -> None:
        self.is_shutting_down = True
        if self._shutdown_task is not None and not self._shutdown_task.done():
            try:
                self._shutdown_task.cancel()
            except Exception:
                pass
        self._shutdown_task = None

    def on_connect(self) -> None:
        self.active_clients += 1
        self.ever_connected = True
        if self._shutdown_task is not None and not self._shutdown_task.done():
            self._shutdown_task.cancel()
        self._shutdown_task = None

    def on_disconnect(self) -> None:
        self.active_clients = max(0, self.active_clients - 1)
        if (
            self.auto_exit_enabled
            and self.ever_connected
            and self.active_clients == 0
            and not self._shutdown_triggered
            and not self.is_shutting_down
        ):
            if self._shutdown_task is not None and not self._shutdown_task.done():
                self._shutdown_task.cancel()
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
            if loop is not None:
                self._shutdown_task = loop.create_task(self._grace_shutdown_loop())

    async def _grace_shutdown_loop(self) -> None:
        try:
            await asyncio.sleep(self.grace_seconds)
            if (
                self.active_clients == 0
                and self.auto_exit_enabled
                and not self._shutdown_triggered
                and not self.is_shutting_down
            ):
                self._shutdown_triggered = True
                self.is_shutting_down = True
                if self._shutdown_callback is not None:
                    self._shutdown_callback()
        except asyncio.CancelledError:
            return


class LaunchRequest(BaseModel):
    mode: str = "app"


class ThemeRequest(BaseModel):
    theme: str = "light"


class UpdateStartRequest(BaseModel):
    force: bool = False
    branch: str = ""
    version: str = ""


class RestoreBackupRequest(BaseModel):
    filename: str = ""


class ExternalUrlRequest(BaseModel):
    url: str = ""


hub_manager = HubManager(REPO_ROOT)
lifecycle = LifecycleManager()

class NoCacheStaticFiles(StaticFiles):
    """Serve static assets with strict no-cache headers for WebView2 reliability."""

    async def get_response(self, path: str, scope: Any) -> Response:
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        return response


app = FastAPI(title="Onera — Sleep EEG Suite")
app.mount("/static", NoCacheStaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "index.html",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


@app.get("/favicon.ico")
def favicon() -> FileResponse:
    if not ICON_PATH.is_file():
        raise HTTPException(status_code=404, detail="Favicon not found")
    return FileResponse(
        ICON_PATH,
        media_type="image/x-icon",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.get("/api/state")
def get_state() -> dict[str, Any]:
    return hub_manager.get_state()


@app.get("/api/events")
async def stream_events(request: Request) -> StreamingResponse:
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
    if req.mode not in ("app", "browser"):
        raise HTTPException(status_code=400, detail="Invalid launch mode")
    try:
        return await asyncio.to_thread(hub_manager.launch_app, app_id, req.mode)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/apps/{app_id}/stop")
async def stop_app(app_id: str) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(hub_manager.stop_app, app_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/theme")
def set_theme(req: ThemeRequest) -> dict[str, Any]:
    cleaned = (req.theme or "").strip().lower()
    if cleaned not in VALID_THEMES:
        raise HTTPException(status_code=400, detail="Theme must be light, night, or dark")
    return hub_manager.set_theme(cleaned)


@app.post("/api/update/check")
async def check_updates() -> dict[str, Any]:
    return await asyncio.to_thread(hub_manager.check_updates_now)


@app.post("/api/update/start")
def start_update(req: UpdateStartRequest) -> dict[str, Any]:
    return hub_manager.start_update(force=req.force, branch=req.branch, version=req.version)


@app.post("/api/update/restore")
def restore_backup(req: RestoreBackupRequest) -> dict[str, Any]:
    return hub_manager.start_restore_backup(filename=req.filename)


@app.post("/api/releases/refresh")
async def refresh_releases() -> dict[str, Any]:
    return await asyncio.to_thread(hub_manager.fetch_releases_now)


@app.post("/api/shortcut")
async def create_shortcut() -> dict[str, Any]:
    return await asyncio.to_thread(create_desktop_shortcut, REPO_ROOT)


@app.post("/api/open-external")
def open_external(req: ExternalUrlRequest) -> dict[str, bool]:
    cleaned = (req.url or "").strip()
    if not cleaned.startswith(("https://", "http://")):
        raise HTTPException(status_code=400, detail="Only http/https URLs are permitted")
    webbrowser.open(cleaned)
    return {"ok": True}
