"""Shared repository paths, user-path normalization, and theme preferences for Onera."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from urllib.parse import quote

from onera_prefs import get_bool_pref, get_pref, set_prefs

REPO_ROOT = Path(__file__).resolve().parent.parent
ICON_PATH = REPO_ROOT / "assets" / "onera_icon.ico"
VALID_THEMES = ("light", "night", "dark")
THEME_BACKGROUND_COLORS: dict[str, str] = {
    "light": "#f6f7f9",
    "night": "#0e141f",
    "dark": "#000000",
}
LEGACY_HUB_PREFS_PATH = REPO_ROOT / ".onera_sessions" / "hub_prefs.json"


def default_start_dir() -> str:
    """Return universal default directory across Windows ('C:\\') and macOS/Linux ('~')."""
    if sys.platform == "win32":
        return "C:\\"
    return "~"


def normalize_user_path(
    raw_str: str | None,
    fallback: str = ".",
    *,
    resolve_relative: bool = False,
) -> Path:
    """Normalize a user-supplied filesystem path across platforms.

    Strips matching single/double quotes (from OS "Copy as path" actions) and
    expands leading ``~``.

    Args:
        raw_str: Raw path string entered by the user, or ``None``.
        fallback: Default path string used when ``raw_str`` is empty after stripping.
        resolve_relative: When ``True`` and the path is relative, resolve against
            the current working directory first, then ``REPO_ROOT`` if present.

    Returns:
        Normalized ``Path`` object.
    """
    cleaned = str(raw_str or "").strip()
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ('"', "'"):
        cleaned = cleaned[1:-1].strip()
    if not cleaned:
        cleaned = fallback
    p = Path(cleaned).expanduser()
    if resolve_relative and not p.is_absolute():
        cwd_p = Path.cwd() / p
        if cwd_p.exists():
            return cwd_p.resolve()
        repo_p = REPO_ROOT / p
        if repo_p.exists():
            return repo_p.resolve()
    return p


def sanitize_filename_stem(raw: str | None, default: str = "Onera") -> str:
    """Sanitize a filename stem into safe ASCII characters (``[A-Za-z0-9._-]``).

    Args:
        raw: Candidate filename stem.
        default: Fallback stem if ``raw`` yields an empty string after sanitization.

    Returns:
        Safe ASCII stem string with leading/trailing underscores trimmed.
    """
    cleaned = re.sub(r"[^A-Za-z0-9._\-]+", "_", str(raw or "").strip()).strip("_")
    return cleaned or default


def content_disposition_attachment(filename: str) -> str:
    """Build an RFC 6266 / RFC 5987 Content-Disposition header safe for non-ASCII filenames.

    Strips CR/LF characters, synthesizes a safe ASCII ``filename=`` fallback
    (replacing dot-only stems such as ``.csv`` with ``onera_export<ext>``), and
    appends percent-encoded ``filename*=UTF-8''...``.

    Args:
        filename: Desired attachment filename.

    Returns:
        Formatted ``Content-Disposition`` header value.
    """
    raw = str(filename or "download").replace("\r", "").replace("\n", "")
    ascii_fb = raw.encode("ascii", "ignore").decode("ascii").replace('"', "").replace("\\", "").strip()
    if not ascii_fb or ascii_fb.startswith("."):
        ext = Path(raw).suffix.encode("ascii", "ignore").decode("ascii").replace('"', "")
        ascii_fb = f"onera_export{ext}"
    utf8_q = quote(raw, safe="")
    return f'attachment; filename="{ascii_fb}"; filename*=UTF-8\'\'{utf8_q}'


def load_saved_theme() -> str:
    """Load the persisted Hub theme from ``.onera_prefs.json``.

    Performs a one-time migration from legacy ``.onera_sessions/hub_prefs.json``
    when present and valid.

    Returns:
        One of ``"light"``, ``"night"``, or ``"dark"`` (defaults to ``"light"``).
    """
    theme = get_pref("hub", "theme", "").strip().lower()
    if theme in VALID_THEMES:
        return theme
    try:
        if LEGACY_HUB_PREFS_PATH.is_file():
            data = json.loads(LEGACY_HUB_PREFS_PATH.read_text(encoding="utf-8"))
            legacy_theme = str(data.get("theme") or "").strip().lower()
            if legacy_theme in VALID_THEMES:
                set_prefs("hub", {"theme": legacy_theme})
                return legacy_theme
    except Exception:
        pass
    return "light"


def save_theme(theme: str) -> None:
    """Persist Hub theme into shared ``.onera_prefs.json``.

    Args:
        theme: Theme identifier; values outside ``("light", "night", "dark")``
            fall back to ``"light"``.
    """
    cleaned = (theme or "").strip().lower()
    if cleaned not in VALID_THEMES:
        cleaned = "light"
    set_prefs("hub", {"theme": cleaned})


def load_saved_moon_lit() -> bool:
    """Load the persisted Hub moon Easter egg state from ``.onera_prefs.json``."""
    return get_bool_pref("hub", "moon_lit", False)


def save_moon_lit(lit: bool) -> None:
    """Persist the Hub moon Easter egg state into shared ``.onera_prefs.json``."""
    set_prefs("hub", {"moon_lit": bool(lit)})


def theme_background_color(theme: str | None = None) -> str:
    """Return the exact 6-digit hex page background matching *theme* (or the saved theme)."""
    resolved = load_saved_theme() if theme is None else str(theme).strip().lower()
    return THEME_BACKGROUND_COLORS.get(resolved, THEME_BACKGROUND_COLORS["light"])
