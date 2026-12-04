"""Clean launcher wrapper for Onera PreAwakening (Marimo dashboard mode).

Suppresses developer Ctrl+C hints, prints a clear non-technical status message
once the local Marimo server is live, and handles SIGINT/SIGTERM/SIGHUP/SIGBREAK
without Python tracebacks or orphan child processes.
"""

from __future__ import annotations

import os
import signal
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
APP_PATH = REPO_ROOT / "apps" / "Onera_PreAwakening.py"


def _terminate_child(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError:
        return
    try:
        proc.wait(timeout=3.0)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
            proc.wait(timeout=2.0)
        except OSError:
            pass


def main(argv: list[str] | None = None) -> int:
    cli_args = sys.argv[1:] if argv is None else argv
    cmd = [sys.executable, "-m", "marimo", "run", str(APP_PATH), *cli_args]

    if "-h" in cli_args or "--help" in cli_args:
        return subprocess.run(cmd, cwd=str(REPO_ROOT), check=False).returncode

    env = os.environ.copy()
    env.setdefault("MNE_USE_NUMBA", "false")
    env["PYTHONUNBUFFERED"] = "1"

    proc = subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )

    stop_requested = False

    def _on_signal(_sig: int, _frame: object) -> None:
        nonlocal stop_requested
        stop_requested = True
        _terminate_child(proc)

    for sig_name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _on_signal)
            except (OSError, ValueError):
                pass

    announced_ready = False
    try:
        if proc.stdout is not None:
            for line in proc.stdout:
                lower = line.lower()
                if "ctrl+c" in lower or "ctrl-c" in lower:
                    continue
                if not announced_ready and ("http://" in lower or "https://" in lower):
                    announced_ready = True
                    print("\nOnera PreAwakening is running.", flush=True)
                    print(
                        "When you are finished, close the browser tab and click the X button to close this window.",
                        flush=True,
                    )
                elif not announced_ready:
                    # Show genuine errors/warnings before startup, ignore marimo banner noise
                    stripped = line.strip()
                    if stripped and ("error" in lower or "traceback" in lower):
                        print(stripped, flush=True)
    except KeyboardInterrupt:
        stop_requested = True
        _terminate_child(proc)
    finally:
        if stop_requested:
            _terminate_child(proc)

    rc = proc.wait()
    if stop_requested or rc in (0, -signal.SIGINT, -signal.SIGTERM, 130):
        print("\nOnera PreAwakening stopped.", flush=True)
        return 0
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
