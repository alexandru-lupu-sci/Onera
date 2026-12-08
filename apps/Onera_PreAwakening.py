"""Standalone launcher for Onera PreAwakening (FastAPI + Uvicorn + vanilla HTML5/JS)."""

from __future__ import annotations

import os
import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

# Must precede MNE/Matplotlib imports to avoid Numba JIT overhead and GUI backend conflicts.
os.environ.setdefault("MNE_USE_NUMBA", "false")
os.environ.setdefault("MPLBACKEND", "Agg")

from onera_common.server import run_standalone_app  # noqa: E402
from onera_preawakening.backend import app, lifecycle  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    """Forward CLI arguments to ``run_standalone_app`` for Onera PreAwakening.

    Args:
        argv: Optional CLI argument list (defaults to ``sys.argv[1:]``).

    Returns:
        Integer process exit code returned by ``run_standalone_app``.
    """
    return run_standalone_app("Onera PreAwakening", app, lifecycle, argv=argv)


if __name__ == "__main__":
    raise SystemExit(main())
