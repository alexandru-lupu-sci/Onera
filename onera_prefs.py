"""Shared persistent preferences (last-used folder paths) for the Onera suite."""

from __future__ import annotations

import json
import os
import tempfile
import threading
from pathlib import Path
from typing import Any

PREFS_FILE = Path(__file__).resolve().parent / ".onera_prefs.json"
_LOCK = threading.Lock()


def load_prefs(prefs_path: Path = PREFS_FILE) -> dict[str, Any]:
    """Read persisted preferences from disk; return {} if missing or invalid."""
    try:
        if not prefs_path.is_file():
            return {}
        raw = json.loads(prefs_path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception:
        return {}


def get_pref(
    section: str,
    key: str,
    default: str = "",
    *,
    prefs_path: Path = PREFS_FILE,
) -> str:
    """Return a single string preference value safely."""
    data = load_prefs(prefs_path)
    sec = data.get(section)
    if not isinstance(sec, dict):
        return default
    val = sec.get(key)
    if isinstance(val, str) and val.strip():
        return val
    return default


def set_prefs(
    section: str,
    updates: dict[str, Any],
    *,
    prefs_path: Path = PREFS_FILE,
) -> None:
    """Merge updates into *section* and write atomically; never raises."""
    if not updates:
        return
    try:
        # Serialize writes and replace via a sibling temp file so concurrent
        # Onera apps never leave a truncated preferences file; ignore I/O errors
        # on read-only installs so UI workflows are never blocked.
        with _LOCK:
            data = load_prefs(prefs_path)
            sec = data.get(section)
            if not isinstance(sec, dict):
                sec = {}
            for k, v in updates.items():
                if v is None:
                    continue
                if isinstance(v, str):
                    cleaned = v.strip()
                    if not cleaned:
                        continue
                    sec[k] = cleaned
                else:
                    sec[k] = v
            data[section] = sec
            prefs_path.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = tempfile.mkstemp(
                prefix=".onera_prefs_",
                suffix=".tmp",
                dir=str(prefs_path.parent),
            )
            tmp_path = Path(tmp_name)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump(data, fh, indent=2)
                os.replace(tmp_path, prefs_path)
            except Exception:
                try:
                    tmp_path.unlink(missing_ok=True)
                except Exception:
                    pass
    except Exception:
        pass
