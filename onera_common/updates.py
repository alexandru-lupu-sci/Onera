"""Shared version lookup and cached GitHub Release update check for Onera apps."""

from __future__ import annotations

import threading
from collections.abc import Callable
from typing import Any

from scripts.update_onera import RELEASES_URL, check_for_update, read_local_version

from .paths import REPO_ROOT


def get_local_version() -> str:
    """Return the installed Onera version from `pyproject.toml`."""
    return read_local_version(REPO_ROOT)


def make_cached_update_checker(app_version: str | None = None) -> Callable[[], dict[str, Any]]:
    """Return a thread-safe process-lifetime cached GitHub release checker.

    Performs the 3.0 s network check outside ``lock`` so concurrent callers do not
    serialize on I/O, and returns a defensive shallow copy of the lightweight
    UI payload ``{available, current_version, latest_version, release_url, release_name}``.
    """
    lock = threading.Lock()
    cache: dict[str, Any] | None = None
    ver = app_version or get_local_version()

    def _get_cached_update_check() -> dict[str, Any]:
        nonlocal cache
        with lock:
            if cache is not None:
                return dict(cache)
        raw = check_for_update(REPO_ROOT, timeout=3.0)
        result = {
            "available": bool(raw.get("available", False)),
            "current_version": str(raw.get("current_version") or ver),
            "latest_version": raw.get("latest_version"),
            "release_url": str(raw.get("release_url") or RELEASES_URL),
            "release_name": raw.get("release_name"),
        }
        with lock:
            if cache is None:
                cache = result
            return dict(cache)

    return _get_cached_update_check
