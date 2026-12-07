"""Unified native desktop launcher for Onera (pywebview + FastAPI)."""

from __future__ import annotations

import argparse
import asyncio
import atexit
import ctypes
import inspect
import os
import signal
import socket
import sys
import threading
import time
import webbrowser
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))


def _ensure_stdio() -> None:
    """Redirect missing stdio streams when launched via pythonw.exe on Windows."""
    if sys.stdout is not None and sys.stderr is not None:
        return
    log_dir = _REPO_ROOT / ".onera_sessions"
    target_path: str
    try:
        log_dir.mkdir(parents=True, exist_ok=True)
        target_path = str(log_dir / "hub.log")
    except Exception:
        target_path = os.devnull
    try:
        fh = open(target_path, "a", encoding="utf-8", buffering=1)
    except Exception:
        fh = open(os.devnull, "w", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = fh
    if sys.stderr is None:
        sys.stderr = fh


_ensure_stdio()

if os.name == "nt":
    try:
        # Pin Windows taskbar grouping and icon to Onera rather than pythonw.exe.
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("Onera.SleepEEGSuite")
    except Exception:
        pass

import uvicorn  # noqa: E402

from onera_hub.backend import app, hub_manager, lifecycle  # noqa: E402
from onera_hub.manager import ICON_PATH, apply_window_icon  # noqa: E402


def _pick_free_port(host: str) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


class _HubServer(uvicorn.Server):
    """Uvicorn server subclass with clean shutdown hooks."""

    def handle_exit(self, sig: int, frame: object) -> None:
        lifecycle.mark_shutting_down()
        hub_manager.shutdown_all()
        super().handle_exit(sig, frame)

    def install_signal_handlers(self) -> None:
        try:
            super().install_signal_handlers()
        except (OSError, ValueError):
            pass
        for sig_name in ("SIGHUP", "SIGBREAK"):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                try:
                    signal.signal(sig, self.handle_exit)
                except (OSError, ValueError):
                    pass


def _start_server_thread(host: str, port: int) -> tuple[_HubServer, threading.Thread]:
    config = uvicorn.Config(
        app,
        host=host,
        port=port,
        log_level="warning",
        timeout_graceful_shutdown=2,
    )
    server = _HubServer(config)

    def _run_srv() -> None:
        try:
            server.run()
        except (KeyboardInterrupt, asyncio.CancelledError):
            pass
        finally:
            lifecycle.mark_shutting_down()

    t = threading.Thread(target=_run_srv, daemon=True)
    t.start()

    for _ in range(300):
        if getattr(server, "started", False):
            break
        if not t.is_alive():
            break
        time.sleep(0.05)

    return server, t


def _run_browser_fallback(
    url: str,
    server: _HubServer,
    server_thread: threading.Thread,
    open_browser: bool,
) -> int:
    hub_manager.set_native_mode(False)
    lifecycle.configure(
        shutdown_callback=lambda: setattr(server, "should_exit", True),
        grace_seconds=5.0,
        enabled=True,
    )
    if open_browser:
        webbrowser.open(url)
        print(f"Onera Hub opened in browser at {url}", flush=True)
    else:
        print(f"Onera Hub running at {url}", flush=True)

    try:
        while server_thread.is_alive() and not getattr(server, "should_exit", False):
            server_thread.join(timeout=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        hub_manager.shutdown_all()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Launch the unified Onera Hub desktop application.")
    parser.add_argument("--host", default="127.0.0.1", help="Host interface to bind (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=0, help="TCP port to bind (default: 0 = automatic free port)")
    parser.add_argument("--browser", action="store_true", help="Open Onera Hub in the default web browser instead of a native window")
    parser.add_argument("--no-browser", action="store_true", help="Run Hub server without opening a window or browser")
    args = parser.parse_args(argv)

    port = int(args.port) if int(args.port) > 0 else _pick_free_port(args.host)
    url = f"http://{args.host}:{port}/"

    hub_manager.set_launch_browser_flag(bool(args.browser))
    server, server_thread = _start_server_thread(args.host, port)
    hub_manager.set_hub_shutdown_callback(lambda: setattr(server, "should_exit", True))
    atexit.register(hub_manager.shutdown_all)

    hub_manager.trigger_update_check_async()
    hub_manager.trigger_releases_fetch_async()

    if args.browser or args.no_browser:
        return _run_browser_fallback(url, server, server_thread, open_browser=not args.no_browser)

    try:
        import webview
    except Exception:
        return _run_browser_fallback(url, server, server_thread, open_browser=True)

    webview.settings["ALLOW_DOWNLOADS"] = True
    webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True

    try:
        hub_win = webview.create_window(
            title="Onera — Sleep EEG Suite",
            url=url,
            width=840,
            height=560,
            min_size=(680, 520),
            resizable=True,
        )
        hub_manager.set_hub_window(hub_win)
        # WinForms ignores webview.start(icon=...), so apply the .ico once the HWND exists.
        hub_win.events.shown += lambda: apply_window_icon(hub_win, ICON_PATH)
        hub_win.events.loaded += lambda: apply_window_icon(hub_win, ICON_PATH)
        hub_win.events.closed += lambda: hub_manager.shutdown_all()

        # Persist WebView2/WebKit localStorage (theme choice) across restarts.
        storage_dir = _REPO_ROOT / ".onera_sessions" / "webview_cache"
        storage_dir.mkdir(parents=True, exist_ok=True)

        start_kwargs: dict[str, object] = {}
        sig_params = inspect.signature(webview.start).parameters
        if "private_mode" in sig_params:
            start_kwargs["private_mode"] = False
        if "storage_path" in sig_params:
            start_kwargs["storage_path"] = str(storage_dir)
        if "icon" in sig_params and os.name != "nt" and ICON_PATH.is_file():
            start_kwargs["icon"] = str(ICON_PATH)

        webview.start(**start_kwargs)
    except Exception:
        return _run_browser_fallback(url, server, server_thread, open_browser=True)
    finally:
        hub_manager.shutdown_all()
        server.should_exit = True
        server_thread.join(timeout=3.0)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
