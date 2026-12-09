"""Unified native desktop launcher for Onera (pywebview + FastAPI)."""

from __future__ import annotations

import argparse
import asyncio
import atexit
import ctypes
import inspect
import os
import secrets
import sys
import threading
import time
import webbrowser
from collections.abc import Callable
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))


def _ensure_stdio() -> None:
    """Redirect missing stdio streams when launched via pythonw.exe on Windows.

    Falls back from ``.onera_sessions/hub.log`` (line-buffered append) to
    ``os.devnull`` if the log directory or file cannot be opened.
    """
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

from onera_common.paths import theme_background_color  # noqa: E402
from onera_common.server import OneraServer, pick_free_port  # noqa: E402
from onera_hub.backend import app, hub_manager, lifecycle  # noqa: E402
from onera_hub.instance import remove_instance_info, try_reopen_existing_hub, write_instance_info  # noqa: E402
from onera_hub.manager import ICON_PATH, apply_window_icon, reveal_window_when_ready  # noqa: E402


def _start_server_thread(host: str, port: int) -> tuple[OneraServer, threading.Thread]:
    """Start the Hub FastAPI/Uvicorn server on a daemon thread.

    Args:
        host: Host interface to bind (e.g., ``"127.0.0.1"``).
        port: TCP port to listen on.

    Returns:
        Tuple ``(server, thread)`` once ``server.started`` becomes true, the
        thread exits, or the 15 s (300 x 0.05 s) startup poll expires.
    """
    config = uvicorn.Config(
        app,
        host=host,
        port=port,
        log_level="warning",
        timeout_graceful_shutdown=2,
    )
    server = OneraServer(config, lifecycle=lifecycle, on_exit_cb=hub_manager.shutdown_all)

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
    server: OneraServer,
    server_thread: threading.Thread,
    open_browser: bool,
    publish_fn: object | None = None,
    cleanup_fn: object | None = None,
) -> int:
    """Run Onera Hub in headless/browser mode when native pywebview is unused.

    Configures a 5.0 s browser auto-exit grace period via ``lifecycle``, optionally
    opens ``url`` in the default browser, and blocks until server exit or Ctrl-C.

    Args:
        url: Base HTTP URL of the running Hub server.
        server: Running ``OneraServer`` instance.
        server_thread: Daemon thread running ``server.run()``.
        open_browser: Whether to open ``url`` automatically in the system browser.
        publish_fn: Optional callback publishing instance metadata for reopen IPC.
        cleanup_fn: Optional callback cleaning up instance metadata on shutdown.

    Returns:
        Process exit code ``0``.
    """
    hub_manager.set_hub_window(None)
    hub_manager.set_native_mode(False)
    lifecycle.configure(
        shutdown_callback=lambda: setattr(server, "should_exit", True),
        grace_seconds=5.0,
        enabled=True,
    )
    if callable(publish_fn):
        publish_fn()
    if open_browser:
        browser_url = url if "?" in url else f"{url}?theme={hub_manager.theme}"
        webbrowser.open(browser_url)
        print(f"Onera Hub opened in browser at {url}", flush=True)
    else:
        print(f"Onera Hub running at {url}", flush=True)

    try:
        while server_thread.is_alive() and not getattr(server, "should_exit", False):
            server_thread.join(timeout=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        if callable(cleanup_fn):
            cleanup_fn()
        hub_manager.shutdown_all()
    return 0


def _get_primary_work_area(webview_mod: object | None = None) -> tuple[int, int] | None:
    """Return the primary monitor usable work area ``(width, height)`` in logical pixels, or ``None``."""
    try:
        if os.name == "nt":
            import ctypes.wintypes as wintypes

            user32 = ctypes.windll.user32
            rect = wintypes.RECT()
            if user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(rect), 0):
                w = int(rect.right - rect.left)
                h = int(rect.bottom - rect.top)
                get_dpi = getattr(user32, "GetDpiForSystem", None)
                dpi = int(get_dpi()) if callable(get_dpi) else 96
                scale = (dpi / 96.0) if dpi > 0 else 1.0
                lw, lh = int(round(w / scale)), int(round(h / scale))
                if lw > 0 and lh > 0:
                    return (lw, lh)
        elif sys.platform == "darwin":
            import AppKit  # type: ignore[import-not-found]

            screen = AppKit.NSScreen.mainScreen()
            if screen is not None:
                vf = screen.visibleFrame()
                lw, lh = int(vf.size.width), int(vf.size.height)
                if lw > 0 and lh > 0:
                    return (lw, lh)
        if webview_mod is not None:
            screens = getattr(webview_mod, "screens", None)
            if screens:
                s = screens[0]
                frame = getattr(s, "frame", None)
                if frame is not None and hasattr(frame, "Width") and hasattr(frame, "Height"):
                    lw, lh = int(frame.Width), int(frame.Height)
                    if lw > 0 and lh > 0:
                        return (lw, lh)
                lw = int(getattr(s, "width", 0) or 0)
                lh = max(0, int(getattr(s, "height", 0) or 0) - 64)
                if lw > 0 and lh > 0:
                    return (lw, lh)
    except Exception:
        pass
    return None


def _resolve_hub_window_geometry(
    work_area: tuple[int, int] | None,
    *,
    default_width: int = 1100,
    default_height: int = 660,
    min_width: int = 680,
    min_height: int = 560,
    margin: int = 24,
) -> tuple[int, int, tuple[int, int]]:
    """Compute ``(width, height, min_size)`` clamped safely to ``work_area``."""
    if work_area is None or work_area[0] <= 0 or work_area[1] <= 0:
        return (
            default_width,
            default_height,
            (min(min_width, default_width), min(min_height, default_height)),
        )
    avail_w = max(320, int(work_area[0]) - margin)
    avail_h = max(320, int(work_area[1]) - margin)
    width = min(default_width, avail_w)
    height = min(default_height, avail_h)
    return (width, height, (min(min_width, width), min(min_height, height)))


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint for launching the unified Onera Hub desktop application.

    Parses ``--host``, ``--port``, ``--browser``, and ``--no-browser``, starts the
    background Hub server, kicks off async update/release checks, and opens a
    native pywebview window (falling back to browser mode if unavailable).

    Args:
        argv: Optional CLI argument list (defaults to ``sys.argv[1:]``).

    Returns:
        Integer process exit code (``0`` on normal shutdown).
    """
    parser = argparse.ArgumentParser(description="Launch the unified Onera Hub desktop application.")
    parser.add_argument("--host", default="127.0.0.1", help="Host interface to bind (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=0, help="TCP port to bind (default: 0 = automatic free port)")
    parser.add_argument("--browser", action="store_true", help="Open Onera Hub in the default web browser instead of a native window")
    parser.add_argument("--no-browser", action="store_true", help="Run Hub server without opening a window or browser")
    args = parser.parse_args(argv)

    if not args.no_browser and int(args.port) == 0:
        if try_reopen_existing_hub(_REPO_ROOT, prefer_browser=bool(args.browser)):
            print("Onera Hub is already running; brought it to the front.", flush=True)
            return 0

    port = int(args.port) if int(args.port) > 0 else pick_free_port(args.host)
    url = f"http://{args.host}:{port}/"
    instance_token = secrets.token_hex(24)
    publish_instance = (not args.no_browser) and (args.host in ("127.0.0.1", "localhost"))

    def _publish_instance() -> None:
        if publish_instance:
            try:
                write_instance_info(
                    _REPO_ROOT,
                    host=args.host,
                    port=port,
                    token=instance_token,
                )
            except Exception:
                pass

    def _cleanup_instance() -> None:
        if publish_instance:
            remove_instance_info(_REPO_ROOT, pid=os.getpid(), token=instance_token)

    hub_manager.set_launch_browser_flag(bool(args.browser))
    hub_manager.set_hub_url(url)
    hub_manager.set_instance_token(instance_token)
    server, server_thread = _start_server_thread(args.host, port)
    hub_manager.set_hub_shutdown_callback(lambda: setattr(server, "should_exit", True))
    atexit.register(_cleanup_instance)
    atexit.register(hub_manager.shutdown_all)

    hub_manager.trigger_update_check_async()
    hub_manager.trigger_releases_fetch_async()

    if args.browser or args.no_browser:
        return _run_browser_fallback(
            url,
            server,
            server_thread,
            open_browser=not args.no_browser,
            publish_fn=_publish_instance,
            cleanup_fn=_cleanup_instance,
        )

    try:
        import webview
    except Exception:
        return _run_browser_fallback(
            url,
            server,
            server_thread,
            open_browser=True,
            publish_fn=_publish_instance,
            cleanup_fn=_cleanup_instance,
        )

    webview.settings["ALLOW_DOWNLOADS"] = True
    webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True

    initial_theme = hub_manager.theme
    bg_color = theme_background_color(initial_theme)
    hub_window_url = f"{url}?theme={initial_theme}"
    reveal_cancel: Callable[[], None] | None = None

    try:
        hub_width, hub_height, hub_min_size = _resolve_hub_window_geometry(
            _get_primary_work_area(webview),
        )
        hub_win = webview.create_window(
            title="Onera Hub",
            url=hub_window_url,
            width=hub_width,
            height=hub_height,
            min_size=hub_min_size,
            resizable=True,
            hidden=True,
            background_color=bg_color,
        )
        hub_manager.set_hub_window(hub_win)
        # WinForms ignores webview.start(icon=...), so apply the .ico once the HWND exists.
        hub_win.events.shown += lambda: apply_window_icon(hub_win, ICON_PATH)
        hub_win.events.closing += hub_manager.handle_hub_window_closing
        hub_win.events.closed += lambda: hub_manager.shutdown_all()
        reveal_cancel = reveal_window_when_ready(
            hub_win,
            icon_path=ICON_PATH,
            should_show=lambda: not hub_manager.is_hub_hidden_or_shutting_down(),
        )
        _publish_instance()

        # Persist WebView2/WebKit localStorage (theme choice) across restarts.
        storage_dir = _REPO_ROOT / ".onera_sessions" / "webview_cache"
        storage_dir.mkdir(parents=True, exist_ok=True)

        # Probe start() signature for pywebview 5.x/6.x compatibility; skip icon= on
        # Windows because WinForms ignores it (handled via shown/loaded HWND hooks above).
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
        if reveal_cancel is not None:
            reveal_cancel()
        return _run_browser_fallback(
            url,
            server,
            server_thread,
            open_browser=True,
            publish_fn=_publish_instance,
            cleanup_fn=_cleanup_instance,
        )
    finally:
        if reveal_cancel is not None:
            reveal_cancel()
        _cleanup_instance()
        hub_manager.shutdown_all()
        server.should_exit = True
        server_thread.join(timeout=3.0)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
