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
    """Read persisted preferences from disk.

    Args:
        prefs_path: Path to the JSON preferences file (defaults to ``PREFS_FILE``).

    Returns:
        Two-level ``{section: {key: value}}`` mapping, or ``{}`` if the file is
        missing, unreadable, or not a JSON object.
    """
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
    """Return a single non-empty string preference value safely.

    Args:
        section: Top-level section name (e.g., ``"hub"`` or ``"scorer"``).
        key: Preference key within ``section``.
        default: Fallback value returned when missing, non-string, or blank.
        prefs_path: Path to the JSON preferences file.

    Returns:
        The stored string value (untrimmed, verified non-blank), or ``default``.
    """
    data = load_prefs(prefs_path)
    sec = data.get(section)
    if not isinstance(sec, dict):
        return default
    val = sec.get(key)
    if isinstance(val, str) and val.strip():
        return val
    return default


def get_bool_pref(
    section: str,
    key: str,
    default: bool = False,
    *,
    prefs_path: Path = PREFS_FILE,
) -> bool:
    """Return a boolean preference value safely.

    Args:
        section: Top-level section name (e.g., ``"hub"``).
        key: Preference key within ``section``.
        default: Fallback value returned when missing or unparseable.
        prefs_path: Path to the JSON preferences file.

    Returns:
        Parsed boolean preference value, or ``default``.
    """
    data = load_prefs(prefs_path)
    sec = data.get(section)
    if not isinstance(sec, dict):
        return default
    val = sec.get(key)
    if isinstance(val, bool):
        return val
    if isinstance(val, str):
        cleaned = val.strip().lower()
        if cleaned in ("1", "true", "yes", "on"):
            return True
        if cleaned in ("0", "false", "no", "off"):
            return False
    return default


def set_prefs(
    section: str,
    updates: dict[str, Any],
    *,
    prefs_path: Path = PREFS_FILE,
) -> None:
    """Merge ``updates`` into ``section`` and atomically persist to disk.

    Args:
        section: Top-level section name in the preferences JSON.
        updates: Mapping of keys to update. ``None`` values and blank strings are
            skipped; non-empty string values are whitespace-trimmed.
        prefs_path: Destination JSON preferences file path.

    Notes:
        Writes through a sibling temporary file and ``os.replace`` under ``_LOCK``
        so concurrent Onera apps never corrupt the file; never raises on I/O errors.
    """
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
