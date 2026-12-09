"""Standalone launcher for Onera MarkerEditor (FastAPI + Uvicorn + vanilla HTML5/JS)."""

from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

# Disable Numba before importing MNE to avoid JIT startup overhead.
os.environ.setdefault("MNE_USE_NUMBA", "false")

if os.name == "nt":
    try:
        # Pin Windows taskbar grouping and icon to the shared Onera suite AppUserModelID.
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("Onera.SleepEEGSuite")
    except Exception:
        pass

from onera_common.server import run_standalone_app  # noqa: E402
from onera_markereditor.backend import app, lifecycle  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    """Forward CLI arguments to ``run_standalone_app`` for Onera MarkerEditor.

    Args:
        argv: Optional CLI argument list (defaults to ``sys.argv[1:]``).

    Returns:
        Integer process exit code returned by ``run_standalone_app``.
    """
    return run_standalone_app("Onera MarkerEditor", app, lifecycle, argv=argv)


if __name__ == "__main__":
    raise SystemExit(main())
