"""Standalone launcher for Onera PreAwakening (FastAPI + Uvicorn + vanilla HTML5/JS)."""

from __future__ import annotations

import argparse
import asyncio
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

# Must precede MNE/Matplotlib imports to avoid Numba JIT overhead and GUI backend conflicts.
os.environ.setdefault("MNE_USE_NUMBA", "false")
os.environ.setdefault("MPLBACKEND", "Agg")

import uvicorn

from onera_preawakening.backend import app, lifecycle


def _pick_free_port(host: str) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


class _OneraServer(uvicorn.Server):
    """Uvicorn server subclass with clean SSE teardown and terminal-close signal hooks."""

    def handle_exit(self, sig: int, frame: object) -> None:
        lifecycle.mark_shutting_down()
        super().handle_exit(sig, frame)

    def install_signal_handlers(self) -> None:
        super().install_signal_handlers()
        # Hook terminal close (SIGHUP) and Windows console/Hub stop (SIGBREAK) for clean SSE exit.
        for sig_name in ("SIGHUP", "SIGBREAK"):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                try:
                    signal.signal(sig, self.handle_exit)
                except (OSError, ValueError):
                    pass


def _on_server_ready(
    host: str,
    port: int,
    server: uvicorn.Server,
    open_browser: bool,
    auto_exit: bool,
) -> None:
    url = f"http://{host}:{port}"
    for _ in range(300):
        if getattr(server, "should_exit", False):
            return
        if getattr(server, "started", False):
            if open_browser:
                webbrowser.open(url)
            print(f"\nOnera PreAwakening is running at {url}", flush=True)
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


def main() -> int:
    parser = argparse.ArgumentParser(description="Launch Onera PreAwakening local web app.")
    parser.add_argument("--host", default="127.0.0.1", help="Host interface to bind (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=0, help="TCP port to bind (default: 0 = automatic free port)")
    parser.add_argument("--no-browser", action="store_true", help="Do not open the system browser automatically")
    parser.add_argument(
        "--no-auto-exit",
        action="store_true",
        help="Disable automatic shutdown when the last browser tab closes",
    )
    args = parser.parse_args()

    port = int(args.port) if int(args.port) > 0 else _pick_free_port(args.host)
    auto_exit = not args.no_auto_exit

    config = uvicorn.Config(
        app,
        host=args.host,
        port=port,
        log_level="warning",
        timeout_graceful_shutdown=2,
    )
    server = _OneraServer(config)

    lifecycle.configure(
        shutdown_callback=lambda: setattr(server, "should_exit", True),
        grace_seconds=5.0,
        enabled=auto_exit,
    )

    threading.Thread(
        target=_on_server_ready,
        args=(args.host, port, server, not args.no_browser, auto_exit),
        daemon=True,
    ).start()

    try:
        server.run()
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        lifecycle.mark_shutting_down()

    print("\nOnera PreAwakening stopped.", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
