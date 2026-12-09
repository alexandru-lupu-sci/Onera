"""Shared FastAPI static serving, lifecycle auto-exit, and standalone Uvicorn runner."""

from __future__ import annotations

import argparse
import asyncio
import mimetypes
import signal
import socket
import threading
import time
import webbrowser
from collections.abc import Callable
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .dialog_picker import pick_file_native, pick_folder_native
from .paths import ICON_PATH, load_saved_theme

SHARED_STATIC_DIR = Path(__file__).resolve().parent / "static"
mimetypes.add_type("font/woff2", ".woff2")


def pick_free_port(host: str = "127.0.0.1") -> int:
    """Bind an ephemeral TCP port on *host* and return its port number."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


class NoCacheStaticFiles(StaticFiles):
    """Serve static assets with strict no-cache headers for browser & WebView2 reliability."""

    async def get_response(self, path: str, scope: Any) -> Response:
        """Serve the static file with strict ``no-store`` cache headers."""
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        return response


class LifecycleManager:
    """Track connected browser clients and trigger clean auto-exit after a grace period."""

    def __init__(self, has_active_jobs_cb: Callable[[], bool] | None = None) -> None:
        """Initialize client lifecycle tracking.

        Args:
            has_active_jobs_cb: Optional predicate returning ``True`` while
                background work should defer automatic idle shutdown.
        """
        self.auto_exit_enabled: bool = False
        self.active_clients: int = 0
        self.ever_connected: bool = False
        self.grace_seconds: float = 5.0
        self.is_shutting_down: bool = False
        self._has_active_jobs_cb = has_active_jobs_cb
        self._shutdown_callback: Callable[[], None] | None = None
        self._shutdown_task: asyncio.Task[None] | None = None
        self._shutdown_triggered: bool = False

    def configure(
        self,
        shutdown_callback: Callable[[], None] | None,
        grace_seconds: float = 5.0,
        enabled: bool = True,
    ) -> None:
        """Configure auto-exit behavior for standalone browser mode.

        Args:
            shutdown_callback: Callable invoked when the last client stays disconnected.
            grace_seconds: Idle grace period (s) allowing browser page reloads.
            enabled: Whether automatic idle shutdown is active.
        """
        self._shutdown_callback = shutdown_callback
        self.grace_seconds = float(grace_seconds)
        self.auto_exit_enabled = bool(enabled)
        self.is_shutting_down = False
        self._shutdown_triggered = False

    def mark_shutting_down(self) -> None:
        """Mark server shutdown in progress and cancel any pending grace timer."""
        self.is_shutting_down = True
        if self._shutdown_task is not None and not self._shutdown_task.done():
            try:
                self._shutdown_task.cancel()
            except Exception:
                pass
        self._shutdown_task = None

    def on_connect(self) -> None:
        """Increment connected client count and cancel any scheduled grace shutdown."""
        self.active_clients += 1
        self.ever_connected = True
        if self._shutdown_task is not None and not self._shutdown_task.done():
            self._shutdown_task.cancel()
        self._shutdown_task = None

    def on_disconnect(self) -> None:
        """Decrement connected client count and schedule grace shutdown if none remain."""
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
        """Wait ``grace_seconds`` (s) and defer while ``_has_active_jobs_cb()`` is true before exiting."""
        try:
            await asyncio.sleep(self.grace_seconds)
            if self.active_clients > 0 or not self.auto_exit_enabled or self.is_shutting_down:
                return
            while self._has_active_jobs_cb is not None and self._has_active_jobs_cb():
                await asyncio.sleep(1.0)
                if self.active_clients > 0 or not self.auto_exit_enabled or self.is_shutting_down:
                    return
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


def mount_shared_static(app: FastAPI) -> None:
    """Mount shared Onera CSS/JS assets under `/shared` with no-cache headers."""
    app.mount("/shared", NoCacheStaticFiles(directory=str(SHARED_STATIC_DIR)), name="shared")


class BrowseFolderRequest(BaseModel):
    """Request payload for ``POST /api/browse/folder``."""

    initial_dir: str = ""
    title: str = "Select Folder"


class BrowseFileRequest(BaseModel):
    """Request payload for ``POST /api/browse/file``."""

    initial_dir: str = ""
    title: str = "Select File"
    filters: list[str] = []


def register_dialog_routes(app: FastAPI) -> None:
    """Register shared native folder/file picker endpoints for browser-mode fallback."""

    @app.post("/api/browse/folder")
    async def browse_folder(req: BrowseFolderRequest) -> dict[str, Any]:
        """``POST /api/browse/folder``: open native OS folder picker off the event loop."""
        try:
            return await asyncio.to_thread(
                pick_folder_native,
                initial_dir=req.initial_dir,
                title=req.title,
            )
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/api/browse/file")
    async def browse_file(req: BrowseFileRequest) -> dict[str, Any]:
        """``POST /api/browse/file``: open native OS file picker off the event loop."""
        try:
            return await asyncio.to_thread(
                pick_file_native,
                initial_dir=req.initial_dir,
                title=req.title,
                filters=req.filters,
            )
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc


def no_cache_index_response(static_dir: Path) -> FileResponse:
    """Serve an app's index.html with strict no-cache headers."""
    return FileResponse(
        static_dir / "index.html",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


def favicon_response(icon_path: Path = ICON_PATH) -> FileResponse:
    """Serve the shared Onera favicon."""
    if not icon_path.is_file():
        raise HTTPException(status_code=404, detail="Favicon not found")
    return FileResponse(
        icon_path,
        media_type="image/x-icon",
        headers={"Cache-Control": "public, max-age=86400"},
    )


def stream_lifecycle_response(request: Request, lifecycle: LifecycleManager) -> StreamingResponse:
    """Stream a client-presence SSE heartbeat used for browser auto-exit.

    Polls ``request.is_disconnected()`` every 0.25 s and emits ``: ping``
    keepalives every 20 ticks (5.0 s) until disconnected or server shutdown.
    """
    lifecycle.on_connect()

    async def _event_stream():
        tick = 0
        try:
            yield "event: connected\ndata: ok\n\n"
            while not lifecycle.is_shutting_down:
                if await request.is_disconnected():
                    break
                await asyncio.sleep(0.25)
                tick += 1
                if tick % 20 == 0:
                    yield ": ping\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            lifecycle.on_disconnect()

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


class OneraServer(uvicorn.Server):
    """Uvicorn server subclass with clean SSE teardown and terminal-close signal hooks."""

    def __init__(
        self,
        config: uvicorn.Config,
        lifecycle: LifecycleManager | None = None,
        on_exit_cb: Callable[[], None] | None = None,
    ) -> None:
        """Initialize ``OneraServer`` with optional lifecycle and exit hooks."""
        super().__init__(config)
        self._lifecycle = lifecycle
        self._on_exit_cb = on_exit_cb

    def handle_exit(self, sig: int, frame: object) -> None:
        """Mark lifecycle shutdown and invoke ``_on_exit_cb`` before Uvicorn exits."""
        if self._lifecycle is not None:
            self._lifecycle.mark_shutting_down()
        if self._on_exit_cb is not None:
            self._on_exit_cb()
        super().handle_exit(sig, frame)

    def install_signal_handlers(self) -> None:
        """Install Uvicorn plus terminal/console exit signal handlers (best-effort)."""
        try:
            super().install_signal_handlers()
        except (OSError, ValueError):
            # Signal registration fails when running on a non-main thread (e.g., Hub/pywebview).
            pass
        # Hook terminal close (SIGHUP) and Windows console/Hub stop (SIGBREAK) for clean SSE exit.
        for sig_name in ("SIGHUP", "SIGBREAK"):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                try:
                    signal.signal(sig, self.handle_exit)
                except (OSError, ValueError):
                    pass


def _on_server_ready(
    app_name: str,
    host: str,
    port: int,
    server: uvicorn.Server,
    open_browser: bool,
    auto_exit: bool,
) -> None:
    """Poll up to 15 s (300 x 0.05 s) for ``server.started``, then open browser/print banner."""
    url = f"http://{host}:{port}"
    for _ in range(300):
        if getattr(server, "should_exit", False):
            return
        if getattr(server, "started", False):
            if open_browser:
                webbrowser.open(f"{url}/?theme={load_saved_theme()}")
            print(f"\n{app_name} is running at {url}", flush=True)
            if auto_exit:
                print(
                    "Simply close your browser tab when you are finished (this window will close automatically).",
                    flush=True,
                )
            else:
                print(
                    "When you are finished, close the browser tab and click the X button to close this window.",
                    flush=True,
                )
            return
        time.sleep(0.05)


def run_standalone_app(
    app_name: str,
    app: FastAPI,
    lifecycle: LifecycleManager,
    argv: list[str] | None = None,
) -> int:
    """Parse standard Onera standalone CLI flags and serve ``app`` with Uvicorn.

    Supports ``--host``, ``--port`` (``0`` selects an ephemeral free port),
    ``--no-browser``, and ``--no-auto-exit``. Returns exit code ``0``.
    """
    parser = argparse.ArgumentParser(description=f"Launch {app_name} local web app.")
    parser.add_argument("--host", default="127.0.0.1", help="Host interface to bind (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=0, help="TCP port to bind (default: 0 = automatic free port)")
    parser.add_argument("--no-browser", action="store_true", help="Do not open the system browser automatically")
    parser.add_argument(
        "--no-auto-exit",
        action="store_true",
        help="Disable automatic shutdown when the last browser tab closes",
    )
    args = parser.parse_args(argv)

    port = int(args.port) if int(args.port) > 0 else pick_free_port(args.host)
    auto_exit = not args.no_auto_exit

    config = uvicorn.Config(
        app,
        host=args.host,
        port=port,
        log_level="warning",
        timeout_graceful_shutdown=2,
    )
    server = OneraServer(config, lifecycle=lifecycle)

    lifecycle.configure(
        shutdown_callback=lambda: setattr(server, "should_exit", True),
        grace_seconds=5.0,
        enabled=auto_exit,
    )

    threading.Thread(
        target=_on_server_ready,
        args=(app_name, args.host, port, server, not args.no_browser, auto_exit),
        daemon=True,
    ).start()

    try:
        server.run()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        lifecycle.mark_shutting_down()

    print(f"\n{app_name} stopped.", flush=True)
    return 0
