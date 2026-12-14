"""Standalone Git-free updater, version switcher, and rollback tool (stdlib only).

Supports updating to the latest GitHub Release (preferring an attached clean
ZIP asset, falling back to ``zipball_url`` or the ``main`` branch snapshot),
installing a specific tag (``--version``), creating rolling local ZIP backups
in ``.onera_backups/`` (``MAX_BACKUPS = 3``), restoring offline via
``--restore-backup`` / ``restore_from_backup``, and providing non-throwing
``check_for_update`` and ``list_published_releases`` queries for Onera Hub.

Replaces managed app files while strictly preserving ``PRESERVED_NAMES``
(``.venv``, ``.git``, ``.github``, ``.onera_backups``, ``.onera_sessions``,
``.onera_prefs.json``, ``__pycache__``, ``GEMINI.md``, ``.DS_Store``,
``.vscode``, ``.pytest_cache``) and user folders, restores ``+x`` on POSIX
``.command``/``.sh`` launchers, and runs ``uv sync`` when ``pyproject.toml``
or ``uv.lock`` hashes change (or ``--force``).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

try:
    import tomllib
except ImportError:  # pragma: no cover - fallback for system Python <3.11 outside .venv
    tomllib = None  # type: ignore[assignment]

REPO = "alexandru-lupu-sci/Onera"
API_LATEST_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
API_RELEASES_URL = f"https://api.github.com/repos/{REPO}/releases?per_page=50"
API_RELEASE_TAG_URL = f"https://api.github.com/repos/{REPO}/releases/tags/{{tag}}"
RELEASES_URL = f"https://github.com/{REPO}/releases"
BRANCH_ZIP_URL = f"https://github.com/{REPO}/archive/refs/heads/{{branch}}.zip"
TAG_ZIP_URL = f"https://github.com/{REPO}/archive/refs/tags/{{tag}}.zip"
_ALLOWED_GITHUB_DOWNLOAD_HOSTS = frozenset(
    {
        "github.com",
        "api.github.com",
        "codeload.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    }
)
APP_DIR = Path(__file__).resolve().parent.parent

BACKUP_DIR_NAME = ".onera_backups"
MAX_BACKUPS = 3
BACKUP_APP_DIRS = frozenset(
    {
        "apps",
        "assets",
        "docs",
        "macos",
        "onera_common",
        "onera_hub",
        "onera_markereditor",
        "onera_preawakening",
        "onera_scorer",
        "scripts",
        "windows",
    }
)
BACKUP_APP_FILES = frozenset(
    {
        "pyproject.toml",
        "uv.lock",
        ".python-version",
        "onera_prefs.py",
        "readme.md",
        "license",
        "citation.cff",
    }
)
BACKUP_EXCLUDED_FILENAMES = frozenset({"thumbs.db", "desktop.ini", ".ds_store"})
BACKUP_EXCLUDED_SUFFIXES = frozenset(
    {
        ".pyc",
        ".pyo",
        ".log",
        ".vhdr",
        ".eeg",
        ".vmrk",
        ".edf",
        ".bdf",
        ".fif",
        ".gz",
        ".set",
        ".fdt",
        ".gdf",
        ".markers",
    }
)
BACKUP_FILENAME_RE = re.compile(
    r"^backup-v(?P<version>.+?)-(?P<date>\d{8})-(?P<time>\d{6})(?:-(?P<seq>\d+))?\.zip$"
)

# Stored lowercase for case-insensitive matching across Windows, macOS, and Linux.
PRESERVED_NAMES = frozenset(
    {
        ".venv",
        ".git",
        ".github",
        ".onera_backups",
        ".onera_sessions",
        ".onera_prefs.json",
        "__pycache__",
        "gemini.md",
        ".ds_store",
        ".vscode",
        ".pytest_cache",
    }
)
RUNNING_APP_MARKERS = (
    "Onera_Hub.py",
    "Onera_SleepScorer.py",
    "Onera_PreAwakening.py",
    "Onera_MarkerEditor.py",
)
EXECUTABLE_SUFFIXES = (".command", ".sh")


class UpdaterError(RuntimeError):
    """User-facing error raised when an update cannot proceed cleanly."""


def normalize_version(raw: str) -> str:
    """Strip whitespace and leading ``v``/``V`` prefix; return ``""`` if empty."""
    cleaned = (raw or "").strip()
    if cleaned.lower().startswith("v"):
        cleaned = cleaned[1:]
    return cleaned


def parse_version_key(raw: str) -> tuple[tuple[int, ...], int, tuple[tuple[int, int | str], ...]]:
    """Parse a SemVer-like string into a comparable 3-tuple sort key.

    Strips ``+build`` metadata and splits core numeric parts (zero-padded to at
    least 3 elements), ``is_final`` (``1`` for final releases, ``0`` for
    pre-releases), and tagged pre-release tokens ``(0, int) | (1, lower_str)``
    so numeric and lexical identifiers compare without ``TypeError``.
    """
    cleaned = normalize_version(raw)
    base, _, _build = cleaned.partition("+")
    core_str, has_pre, pre_str = base.partition("-")

    nums: list[int] = []
    for part in core_str.split("."):
        match = re.match(r"^(\d+)", part.strip())
        if match:
            nums.append(int(match.group(1)))
    while len(nums) < 3:
        nums.append(0)

    is_final = 0 if (has_pre and pre_str.strip()) else 1
    pre_parts: list[tuple[int, int | str]] = []
    if not is_final:
        for token in re.split(r"[.\-_]+", pre_str.strip().lower()):
            if not token:
                continue
            if token.isdigit():
                pre_parts.append((0, int(token)))
            else:
                pre_parts.append((1, token))

    return (tuple(nums), is_final, tuple(pre_parts))


def is_newer_version(candidate: str, current: str) -> bool:
    """Return True if *candidate* is strictly newer than *current*."""
    return parse_version_key(candidate) > parse_version_key(current)


def read_local_version(project_dir: Path = APP_DIR) -> str:
    """Read normalized ``[project].version`` from ``project_dir/pyproject.toml``.

    Uses ``tomllib`` (Python 3.11+) with a regex fallback for older system
    Pythons or malformed TOML, returning ``"0.0.0"`` if missing or unreadable.
    """
    pyproject = project_dir / "pyproject.toml"
    if not pyproject.is_file():
        return "0.0.0"

    raw_bytes = pyproject.read_bytes()
    if tomllib is not None:
        try:
            data = tomllib.loads(raw_bytes.decode("utf-8"))
            version = data.get("project", {}).get("version")
            if isinstance(version, str) and version.strip():
                return normalize_version(version)
        except Exception:
            pass

    # Regex fallback keeps the standalone updater working on system Python <3.11.
    text = raw_bytes.decode("utf-8", errors="replace")
    match = re.search(r'(?m)^\s*version\s*=\s*["\']([^"\']+)["\']', text)
    return normalize_version(match.group(1)) if match else "0.0.0"


def _detect_running_onera_windows(exclude_pids: set[int]) -> list[str]:
    """Query Windows processes via PowerShell CIM (5 s timeout) for running Onera scripts.

    Matches command lines case-insensitively against ``RUNNING_APP_MARKERS``,
    skipping ``exclude_pids``; returns deduplicated marker names or ``[]`` on error.
    """
    ps_cmd = (
        "Get-CimInstance Win32_Process | "
        "Where-Object { $_.CommandLine -and ($_.CommandLine -match "
        "'Onera_Hub\\.py|Onera_SleepScorer\\.py|Onera_PreAwakening\\.py|Onera_MarkerEditor\\.py') } | "
        "ForEach-Object { \"$($_.ProcessId)|$($_.CommandLine)\" }"
    )
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except Exception:
        return []
    if proc.returncode != 0:
        return []

    found: list[str] = []
    for line in proc.stdout.splitlines():
        pid_str, _, cmdline = line.partition("|")
        try:
            pid = int(pid_str.strip())
        except ValueError:
            continue
        if pid in exclude_pids:
            continue
        for marker in RUNNING_APP_MARKERS:
            if marker.lower() in cmdline.lower() and marker not in found:
                found.append(marker)
    return found


def _detect_running_onera_posix(exclude_pids: set[int]) -> list[str]:
    """Query POSIX processes via ``ps -eo pid=,command=`` (5 s timeout) for running Onera scripts.

    Matches command lines against ``RUNNING_APP_MARKERS``, skipping ``exclude_pids``;
    returns deduplicated marker names or ``[]`` on error.
    """
    try:
        proc = subprocess.run(
            ["ps", "-eo", "pid=,command="],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except Exception:
        return []
    if proc.returncode != 0:
        return []

    found: list[str] = []
    for line in proc.stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        parts = stripped.split(None, 1)
        if len(parts) < 2:
            continue
        try:
            pid = int(parts[0])
        except ValueError:
            continue
        if pid in exclude_pids:
            continue
        cmdline = parts[1]
        for marker in RUNNING_APP_MARKERS:
            if marker in cmdline and marker not in found:
                found.append(marker)
    return found


def detect_running_onera() -> list[str]:
    """Detect whether any Onera Hub or analysis process appears to be running.

    Automatically excludes the current PID and parent PID; returns deduplicated
    matched script names from ``RUNNING_APP_MARKERS`` (or ``[]`` on failure).
    """
    # Exclude this process and its parent shell so the updater does not match itself.
    exclude_pids = {os.getpid()}
    if hasattr(os, "getppid"):
        exclude_pids.add(os.getppid())
    if os.name == "nt":
        return _detect_running_onera_windows(exclude_pids)
    return _detect_running_onera_posix(exclude_pids)


def _github_headers(local_version: str) -> dict[str, str]:
    """Build GitHub REST API request headers with the required ``User-Agent``."""
    return {
        "Accept": "application/vnd.github+json",
        "User-Agent": f"Onera-Updater/{local_version}",
    }


def select_release_zip_url(release_payload: dict[str, Any]) -> tuple[str, str]:
    """Pick the best ZIP download URL from a GitHub Release API payload.

    Prefers an attached ``Onera-*.zip`` asset, then any ``.zip`` asset, then
    ``zipball_url``.

    Returns:
        Tuple ``(download_url, asset_label)`` where ``asset_label`` is the asset
        filename or ``"GitHub source archive"``.

    Raises:
        UpdaterError: If the release payload contains no downloadable ZIP source.
    """
    assets = release_payload.get("assets") or []
    zip_assets = [
        asset
        for asset in assets
        if isinstance(asset, dict)
        and isinstance(asset.get("name"), str)
        and asset["name"].lower().endswith(".zip")
        and isinstance(asset.get("browser_download_url"), str)
    ]
    for asset in zip_assets:
        if asset["name"].lower().startswith("onera-"):
            return (
                _safe_github_url(asset["browser_download_url"], allow_download_hosts=True, strict=True),
                asset["name"],
            )
    if zip_assets:
        return (
            _safe_github_url(zip_assets[0]["browser_download_url"], allow_download_hosts=True, strict=True),
            zip_assets[0]["name"],
        )

    zipball = release_payload.get("zipball_url")
    if isinstance(zipball, str) and zipball:
        return (
            _safe_github_url(zipball, allow_download_hosts=True, strict=True),
            "GitHub source archive",
        )
    raise UpdaterError("The latest GitHub Release does not provide a downloadable ZIP archive.")


def _safe_github_url(
    raw_url: object,
    *,
    allow_download_hosts: bool = False,
    strict: bool = False,
) -> str:
    """Validate an HTTPS GitHub URL (returning ``RELEASES_URL`` or raising ``UpdaterError`` if ``strict``)."""
    url = str(raw_url or "").strip()
    allowed_hosts = _ALLOWED_GITHUB_DOWNLOAD_HOSTS if allow_download_hosts else frozenset({"github.com"})
    try:
        parsed = urllib.parse.urlsplit(url)
    except Exception:
        parsed = None
    host = (parsed.hostname or "").lower() if parsed is not None else ""
    is_valid = bool(
        parsed is not None
        and parsed.scheme == "https"
        and host in allowed_hosts
        and not parsed.username
        and not parsed.password
        and parsed.path.startswith("/")
    )
    if is_valid:
        return url
    if strict:
        raise UpdaterError(f"Refusing to download update from untrusted URL: {url!r}")
    return RELEASES_URL


def _fetch_github_json(
    url: str,
    local_version: str,
    *,
    timeout: float,
    action: str,
) -> Any | None:
    """Perform a GitHub API GET and parse JSON, returning ``None`` on HTTP 404.

    Args:
        url: GitHub REST API endpoint URL.
        local_version: Installed Onera version string for ``User-Agent``.
        timeout: Network timeout in seconds.
        action: Human-readable action phrase interpolated into error messages.

    Raises:
        UpdaterError: On HTTP 403 rate limits, other HTTP/network errors,
            timeouts, or invalid JSON responses.
    """
    req = urllib.request.Request(url, headers=_github_headers(local_version))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        if exc.code == 403:
            raise UpdaterError(
                "GitHub API rate limit reached. Please wait a few minutes and try again."
            ) from exc
        raise UpdaterError(f"GitHub returned HTTP {exc.code} while {action}.") from exc
    except urllib.error.URLError as exc:
        raise UpdaterError(
            f"Could not connect to GitHub ({exc.reason}). Please check your internet connection."
        ) from exc
    except (TimeoutError, json.JSONDecodeError) as exc:
        # Distinguish list vs single-release fetch phrasing from the caller's action string.
        label = "release list" if "loading releases" in action else "release information"
        raise UpdaterError(f"Could not read {label} from GitHub: {exc}") from exc


def fetch_latest_release(local_version: str, timeout: float = 15.0) -> dict[str, Any] | None:
    """Query GitHub's latest release API (``timeout`` in s).

    Returns the parsed JSON dict, or ``None`` if no release exists yet (HTTP 404).
    Raises ``UpdaterError`` on rate limits, network failures, or invalid responses.
    """
    return _fetch_github_json(
        API_LATEST_URL,
        local_version,
        timeout=timeout,
        action="checking for updates",
    )


def fetch_releases_list(local_version: str, timeout: float = 10.0) -> list[dict[str, Any]]:
    """Query up to 50 published GitHub releases (excluding drafts, including pre-releases).

    Args:
        local_version: Installed version string for ``User-Agent``.
        timeout: Network timeout in seconds.

    Returns:
        List of release payload dicts, or ``[]`` on HTTP 404 / non-list payload.

    Raises:
        UpdaterError: On network, rate-limit, or API failures.
    """
    payload = _fetch_github_json(
        API_RELEASES_URL,
        local_version,
        timeout=timeout,
        action="loading releases",
    )
    if not isinstance(payload, list):
        return []
    return [
        item
        for item in payload
        if isinstance(item, dict) and not bool(item.get("draft", False))
    ]


def list_published_releases(project_dir: Path = APP_DIR, timeout: float = 6.0) -> dict[str, Any]:
    """Return sorted GitHub releases for the Hub UI without raising on network errors.

    Args:
        project_dir: Repository root containing ``pyproject.toml``.
        timeout: Network timeout in seconds.

    Returns:
        Dict with ``status`` (``"ok" | "no_releases" | "offline"``),
        ``current_version``, ``latest_version`` (preferring newest stable release),
        descending SemVer ``releases`` entries (``tag_name``, ``version``, ``name``,
        ``published_at``, ``html_url``, ``prerelease``, ``is_current``, ``is_latest``),
        and ``error``.
    """
    current_version = read_local_version(project_dir)
    try:
        raw_releases = fetch_releases_list(current_version, timeout=timeout)
    except Exception as exc:
        return {
            "status": "offline",
            "current_version": current_version,
            "latest_version": None,
            "releases": [],
            "error": str(exc),
        }

    releases: list[dict[str, Any]] = []
    for item in raw_releases:
        tag_name = str(item.get("tag_name") or "").strip()
        version = normalize_version(tag_name)
        if not tag_name or not version:
            continue
        html_url = _safe_github_url(item.get("html_url"))
        published_at = str(item.get("published_at") or item.get("created_at") or "")
        name = str(item.get("name") or "").strip() or tag_name
        prerelease = bool(item.get("prerelease", False))
        releases.append(
            {
                "tag_name": tag_name,
                "version": version,
                "name": name,
                "published_at": published_at,
                "html_url": html_url,
                "prerelease": prerelease,
            }
        )

    if not releases:
        return {
            "status": "no_releases",
            "current_version": current_version,
            "latest_version": None,
            "releases": [],
            "error": None,
        }

    releases.sort(key=lambda rel: parse_version_key(rel["version"]), reverse=True)
    stable = [rel for rel in releases if not rel["prerelease"]]
    latest_version = (stable[0] if stable else releases[0])["version"]

    current_key = parse_version_key(current_version)
    latest_key = parse_version_key(latest_version)
    for rel in releases:
        rel_key = parse_version_key(rel["version"])
        rel["is_current"] = rel_key == current_key
        rel["is_latest"] = rel_key == latest_key

    return {
        "status": "ok",
        "current_version": current_version,
        "latest_version": latest_version,
        "releases": releases,
        "error": None,
    }


def _candidate_tags(raw_tag: str) -> list[str]:
    """Return tag variants (`v1.0.0` / `1.0.0`) preserving order without duplicates."""
    cleaned = (raw_tag or "").strip()
    if not cleaned:
        return []
    candidates = [cleaned, cleaned[1:]] if cleaned.lower().startswith("v") else [cleaned, f"v{cleaned}"]
    unique: list[str] = []
    for cand in candidates:
        if cand and cand not in unique:
            unique.append(cand)
    return unique


def fetch_release_by_tag(tag: str, local_version: str, timeout: float = 15.0) -> dict[str, Any] | None:
    """Query GitHub for a specific release tag (``timeout`` in s per candidate attempt).

    Tries ``v``-prefixed and bare forms; returns the first matching payload dict or ``None`` on 404.
    """
    for cand in _candidate_tags(tag):
        url = API_RELEASE_TAG_URL.format(tag=urllib.parse.quote(cand, safe=""))
        payload = _fetch_github_json(
            url,
            local_version,
            timeout=timeout,
            action=f"looking up release {cand}",
        )
        if payload is not None:
            return payload
    return None


def _download_tag_source_archive(
    raw_tag: str,
    dest_path: Path,
    local_version: str,
    timeout: float = 60.0,
) -> tuple[str, str]:
    """Fallback download of a tag source ZIP (``timeout`` in s) when no Release entry exists.

    Retries candidate ``v``-prefixed/bare tags on HTTP 404 only; returns
    ``(target_label, asset_label)`` or raises ``UpdaterError`` if missing/failed.
    """
    for cand in _candidate_tags(raw_tag):
        url = TAG_ZIP_URL.format(tag=urllib.parse.quote(cand, safe=""))
        try:
            download_archive(url, dest_path, local_version, timeout=timeout)
            return f"v{normalize_version(cand)}", f"{cand}.zip"
        except UpdaterError as exc:
            # Only retry the alternate tag form on 404; surface network/TLS/IO errors immediately.
            if "(HTTP 404)" in str(exc):
                continue
            raise
    raise UpdaterError(f"Release or tag '{raw_tag}' was not found on GitHub.")


def download_archive(url: str, dest_path: Path, local_version: str, timeout: float = 60.0) -> None:
    """Stream a ZIP archive from ``url`` into ``dest_path`` (overwriting if present; ``timeout`` in s).

    Raises ``UpdaterError`` on untrusted URLs, HTTP, network, or filesystem errors.
    """
    safe_url = _safe_github_url(url, allow_download_hosts=True, strict=True)
    req = urllib.request.Request(safe_url, headers={"User-Agent": f"Onera-Updater/{local_version}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp, dest_path.open("wb") as out:
            shutil.copyfileobj(resp, out)
    except urllib.error.HTTPError as exc:
        raise UpdaterError(f"Download failed (HTTP {exc.code}) from {url}.") from exc
    except urllib.error.URLError as exc:
        raise UpdaterError(f"Download failed ({exc.reason}). Please check your connection.") from exc
    except OSError as exc:
        raise UpdaterError(f"Could not write downloaded archive: {exc}") from exc


def safe_extract_zip(zip_path: Path, extract_dir: Path) -> Path:
    """Validate and extract ``zip_path`` into ``extract_dir``, returning the Onera root ``Path``.

    Checks every archive member against ``extract_dir`` before extraction to
    prevent zip-slip traversal, unwraps a single top-level directory (ignoring
    ``__MACOSX``), and requires ``pyproject.toml`` at the resolved root.
    """
    extract_resolved = extract_dir.resolve()
    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            for member in zf.infolist():
                target_path = (extract_dir / member.filename).resolve()
                # Reject path-traversal entries ("zip-slip") before extracting anything.
                if not target_path.is_relative_to(extract_resolved):
                    raise UpdaterError(f"Refusing to extract unsafe archive path: {member.filename}")
            zf.extractall(extract_dir)
    except zipfile.BadZipFile as exc:
        raise UpdaterError("The downloaded file is not a valid ZIP archive.") from exc

    if (extract_dir / "pyproject.toml").is_file():
        return extract_dir

    # Unwrap single-root archives (e.g. GitHub source zipballs) while ignoring macOS metadata dirs.
    children = [p for p in extract_dir.iterdir() if p.name != "__MACOSX"]
    if len(children) == 1 and children[0].is_dir() and (children[0] / "pyproject.toml").is_file():
        return children[0]

    raise UpdaterError(
        "The downloaded archive does not look like a valid Onera package (missing pyproject.toml)."
    )


def _is_preserved(name: str) -> bool:
    """Return ``True`` if ``name`` matches ``PRESERVED_NAMES`` (case-insensitive)."""
    return name.lower() in PRESERVED_NAMES


def _copy_file_with_perms(src: Path, dst: Path) -> None:
    """Copy ``src`` to ``dst`` with metadata, normalize launcher line endings, and restore POSIX ``+x``."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    lower_name = dst.name.lower()
    suffix = dst.suffix.lower()
    if suffix in (".bat", ".cmd") or lower_name == "first_launch_windows.txt":
        raw = dst.read_bytes().replace(b"\r\n", b"\n").replace(b"\r", b"\n").replace(b"\n", b"\r\n")
        dst.write_bytes(raw)
    elif suffix in EXECUTABLE_SUFFIXES or lower_name == "first_launch_macos.txt":
        raw = dst.read_bytes().replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        dst.write_bytes(raw)
    # zipfile.extractall() strips Unix mode bits, so restore +x on macOS/Linux launchers.
    if os.name != "nt" and suffix in EXECUTABLE_SUFFIXES:
        mode = dst.stat().st_mode
        dst.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _sync_app_directory(src_dir: Path, dst_dir: Path) -> int:
    """Replace files inside a managed application subdirectory (e.g. ``onera_scorer/``).

    Removes stale files/empty subdirectories absent from ``src_dir`` while
    preserving every entry in ``PRESERVED_NAMES``. Returns count of copied files.
    """
    dst_dir.mkdir(parents=True, exist_ok=True)
    updated_count = 0

    expected_rel_files: set[Path] = set()
    expected_rel_dirs: set[Path] = set()

    for root, dirs, files in os.walk(src_dir):
        dirs[:] = [d for d in dirs if not _is_preserved(d)]
        rel_root = Path(root).relative_to(src_dir)
        if rel_root != Path("."):
            expected_rel_dirs.add(rel_root)
            (dst_dir / rel_root).mkdir(parents=True, exist_ok=True)
        for fname in files:
            if _is_preserved(fname):
                continue
            rel_file = rel_root / fname
            expected_rel_files.add(rel_file)
            _copy_file_with_perms(src_dir / rel_file, dst_dir / rel_file)
            updated_count += 1

    # Walk bottom-up so stale child files are removed before attempting rmdir on parent dirs.
    for root, dirs, files in os.walk(dst_dir, topdown=False):
        rel_root = Path(root).relative_to(dst_dir)
        if any(_is_preserved(part) for part in rel_root.parts):
            continue
        for fname in files:
            if _is_preserved(fname):
                continue
            rel_file = rel_root / fname
            if rel_file not in expected_rel_files:
                (dst_dir / rel_file).unlink()
        for dname in dirs:
            if _is_preserved(dname):
                continue
            rel_sub = rel_root / dname
            sub_path = dst_dir / rel_sub
            if rel_sub not in expected_rel_dirs and sub_path.is_dir():
                try:
                    sub_path.rmdir()
                except OSError:
                    # Directory intentionally remains if preserved entries (e.g., __pycache__) live inside.
                    pass

    return updated_count


def apply_update_from_dir(source_root: Path, target_root: Path = APP_DIR) -> int:
    """Copy application files and directories from ``source_root`` into ``target_root``.

    Top-level user-created files and folders absent from ``source_root`` remain
    untouched; managed subdirectories prune removed app files while preserving
    ``PRESERVED_NAMES``. Returns total updated file count; raises ``UpdaterError``
    on permission or Windows file-lock errors (Win32 5, 32, 33).
    """
    updated_files = 0
    try:
        for entry in sorted(source_root.iterdir(), key=lambda p: p.name.lower()):
            if _is_preserved(entry.name):
                continue
            dst = target_root / entry.name
            if entry.is_dir():
                updated_files += _sync_app_directory(entry, dst)
            elif entry.is_file():
                _copy_file_with_perms(entry, dst)
                updated_files += 1
    except PermissionError as exc:
        raise UpdaterError(
            f"Could not overwrite a locked file ({exc.filename or exc}).\n"
            "Please close Onera (including any open SleepScorer, Pre-Awakening, or MarkerEditor windows) "
            "and try updating again."
        ) from exc
    except OSError as exc:
        # Win32: 5=ERROR_ACCESS_DENIED, 32=ERROR_SHARING_VIOLATION, 33=ERROR_LOCK_VIOLATION
        if getattr(exc, "winerror", None) in (5, 32, 33):
            raise UpdaterError(
                f"A file is currently in use ({exc.filename or exc}).\n"
                "Please close Onera (including any open SleepScorer, Pre-Awakening, or MarkerEditor windows) "
                "and try updating again."
            ) from exc
        raise UpdaterError(f"Failed while updating files: {exc}") from exc

    return updated_files


def find_uv_executable() -> str | None:
    """Locate the `uv` executable on PATH or standard user-local locations."""
    found = shutil.which("uv")
    if found:
        return found

    home = Path.home()
    candidates = (
        [
            home / ".local" / "bin" / "uv.exe",
            home / ".cargo" / "bin" / "uv.exe",
        ]
        if os.name == "nt"
        else [
            home / ".local" / "bin" / "uv",
            home / ".cargo" / "bin" / "uv",
            Path("/opt/homebrew/bin/uv"),
            Path("/usr/local/bin/uv"),
        ]
    )
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def run_uv_sync(project_dir: Path = APP_DIR) -> None:
    """Run ``uv sync`` in ``project_dir`` (inheriting console stdio); raises ``UpdaterError`` on failure."""
    uv_bin = find_uv_executable()
    if not uv_bin:
        raise UpdaterError(
            "Could not find `uv` to sync dependencies. Please relaunch via "
            "Windows/Onera.bat (Windows) or macOS/Onera.command (macOS)."
        )

    print("\nSyncing Python environment with uv sync...", flush=True)
    proc = subprocess.run([uv_bin, "sync"], cwd=str(project_dir), check=False)
    if proc.returncode != 0:
        raise UpdaterError(
            "uv sync failed. If Onera is still open, close it completely and relaunch "
            "Windows/Onera.bat (Windows) or macOS/Onera.command (macOS)."
        )


def _hash_file(path: Path) -> str | None:
    """Return the SHA-256 hex digest of *path*, or None if missing."""
    if not path.is_file():
        return None
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def get_backup_dir(project_dir: Path = APP_DIR) -> Path:
    """Return the directory where local pre-update ZIP backups are stored."""
    return project_dir / BACKUP_DIR_NAME


def _is_backup_app_dir(name: str) -> bool:
    """Return ``True`` if top-level directory ``name`` belongs to Onera app code (excluding user data)."""
    lower = name.lower()
    if _is_preserved(name):
        return False
    return lower in BACKUP_APP_DIRS or lower.startswith("onera_")


def _is_backup_app_file(name: str) -> bool:
    """Return ``True`` if top-level file ``name`` is a tracked Onera manifest, doc, or Python script."""
    lower = name.lower()
    if _is_preserved(name):
        return False
    return lower in BACKUP_APP_FILES or lower.endswith(".py")


def _should_exclude_backup_entry(name: str) -> bool:
    """Return ``True`` if nested entry ``name`` is preserved, OS metadata, bytecode, log, or EEG data."""
    lower = name.lower()
    if _is_preserved(name) or lower in BACKUP_EXCLUDED_FILENAMES:
        return True
    if lower.endswith(".egg-info"):
        return True
    return Path(lower).suffix in BACKUP_EXCLUDED_SUFFIXES


def _parse_backup_entry(zip_path: Path) -> tuple[tuple[str, str, int, int, str], dict[str, Any]] | None:
    """Validate a non-empty backup ZIP against ``BACKUP_FILENAME_RE`` and return ``(sort_key, info_dict)``.

    Returns ``None`` if missing, empty, or malformed. ``info_dict`` contains
    ``filename``, ``path``, ``version``, ``created_at`` (ISO), ``created_label``,
    and ``size_bytes``.
    """
    if not zip_path.is_file():
        return None
    match = BACKUP_FILENAME_RE.match(zip_path.name)
    if not match:
        return None
    try:
        st = zip_path.stat()
    except OSError:
        return None
    if st.st_size <= 0:
        return None

    date_str = match.group("date")
    time_str = match.group("time")
    seq_val = int(match.group("seq") or 0)
    version = normalize_version(match.group("version")) or "0.0.0"
    created_at = (
        f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}"
        f"T{time_str[:2]}:{time_str[2:4]}:{time_str[4:6]}"
    )
    created_label = (
        f"{date_str[:4]}-{date_str[4:6]}-{date_str[6:8]}"
        f" {time_str[:2]}:{time_str[2:4]}"
    )
    # Order primarily by filename timestamp + same-second seq so copying files (resetting mtime) preserves chronology.
    sort_key = (date_str, time_str, seq_val, st.st_mtime_ns, zip_path.name)
    info = {
        "filename": zip_path.name,
        "path": str(zip_path),
        "version": version,
        "created_at": created_at,
        "created_label": created_label,
        "size_bytes": int(st.st_size),
    }
    return sort_key, info


def parse_backup_info(zip_path: Path) -> dict[str, Any] | None:
    """Return metadata dict (``filename``, ``path``, ``version``, ``created_at``, ``created_label``, ``size_bytes``) or ``None``."""
    parsed = _parse_backup_entry(zip_path)
    return parsed[1] if parsed is not None else None


def list_local_backups(project_dir: Path = APP_DIR) -> list[dict[str, Any]]:
    """Return valid non-empty local backup ZIP metadata dicts sorted newest-first (``[]`` if unreadable)."""
    backup_dir = get_backup_dir(project_dir)
    if not backup_dir.is_dir():
        return []
    entries: list[tuple[tuple[str, str, int, int, str], dict[str, Any]]] = []
    try:
        candidates = list(backup_dir.iterdir())
    except OSError:
        return []
    for path in candidates:
        if path.suffix.lower() != ".zip":
            continue
        parsed = _parse_backup_entry(path)
        if parsed is not None:
            entries.append(parsed)
    entries.sort(key=lambda item: item[0], reverse=True)
    return [item[1] for item in entries]


def prune_local_backups(project_dir: Path = APP_DIR, max_keep: int = MAX_BACKUPS) -> list[Path]:
    """Delete older local backups beyond ``max(0, max_keep)`` (default ``MAX_BACKUPS=3``), returning removed ``Path``s."""
    keep_count = max(0, int(max_keep))
    backups = list_local_backups(project_dir)
    removed: list[Path] = []
    for old in backups[keep_count:]:
        old_path = Path(old["path"])
        try:
            old_path.unlink()
            removed.append(old_path)
        except OSError:
            pass
    return removed


def _allocate_backup_path(backup_dir: Path, safe_ver: str, stamp: str) -> tuple[str, Path]:
    """Return a unique (filename, path) under backup_dir for a new backup archive."""
    final_name = f"backup-v{safe_ver}-{stamp}.zip"
    final_path = backup_dir / final_name
    seq = 1
    while final_path.exists():
        final_name = f"backup-v{safe_ver}-{stamp}-{seq}.zip"
        final_path = backup_dir / final_name
        seq += 1
    return final_name, final_path


def create_local_backup(project_dir: Path = APP_DIR, max_keep: int = MAX_BACKUPS) -> dict[str, Any]:
    """Atomically create a ZIP backup of allowlisted app files and prune old backups.

    Excludes symlinks, ``PRESERVED_NAMES``, bytecode, logs, and EEG data; writes
    via a ``.tmp-`` archive before ``os.replace``, prunes to ``max_keep``, and
    returns ``parse_backup_info`` metadata (raising ``UpdaterError`` on failure).
    """
    current_version = read_local_version(project_dir)
    safe_ver = re.sub(r"[^A-Za-z0-9._-]", "_", current_version or "0.0.0")
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")

    backup_dir = get_backup_dir(project_dir)
    backup_dir.mkdir(parents=True, exist_ok=True)
    final_name, final_path = _allocate_backup_path(backup_dir, safe_ver, stamp)

    tmp_path = backup_dir / f".tmp-{final_name}"
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            for entry in sorted(project_dir.iterdir(), key=lambda p: p.name.lower()):
                # Skip symlinks to prevent directory loops and avoid archiving linked EEG datasets.
                if entry.is_symlink() or _is_preserved(entry.name):
                    continue
                if entry.is_file():
                    if _is_backup_app_file(entry.name) and not _should_exclude_backup_entry(entry.name):
                        zf.write(entry, arcname=entry.name)
                elif entry.is_dir() and _is_backup_app_dir(entry.name):
                    for root, dirs, files in os.walk(entry):
                        root_path = Path(root)
                        dirs[:] = sorted(
                            d
                            for d in dirs
                            if not _should_exclude_backup_entry(d) and not (root_path / d).is_symlink()
                        )
                        for fname in sorted(files):
                            file_path = root_path / fname
                            if file_path.is_symlink() or _should_exclude_backup_entry(fname):
                                continue
                            rel = file_path.relative_to(project_dir)
                            zf.write(file_path, arcname=rel.as_posix())
        # Atomic swap prevents an interrupted backup from leaving a corrupt ZIP in .onera_backups/.
        os.replace(tmp_path, final_path)
    except Exception as exc:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise UpdaterError(f"Could not create local backup before updating: {exc}") from exc

    prune_local_backups(project_dir, max_keep=max_keep)
    info = parse_backup_info(final_path)
    if info is None:
        raise UpdaterError("Created local backup could not be verified.")
    return info


def check_for_update(project_dir: Path = APP_DIR, timeout: float = 3.0) -> dict[str, Any]:
    """Check GitHub for the latest Onera release without raising on network errors.

    Args:
        project_dir: Repository root containing ``pyproject.toml``.
        timeout: Network timeout in seconds.

    Returns:
        Dict with ``status`` (``"update_available" | "up_to_date" | "no_release" | "offline"``),
        ``available``, ``current_version``, ``latest_version``, ``release_url``,
        ``release_name``, ``download_url``, ``asset_label``, and ``error``
        (``status == "no_release"`` populates the ``main.zip`` fallback URL).
    """
    current_version = read_local_version(project_dir)
    base: dict[str, Any] = {
        "status": "offline",
        "available": False,
        "current_version": current_version,
        "latest_version": None,
        "release_url": RELEASES_URL,
        "release_name": None,
        "download_url": None,
        "asset_label": None,
        "error": None,
    }
    try:
        release = fetch_latest_release(current_version, timeout=timeout)
    except Exception as exc:
        base["error"] = str(exc)
        return base

    if release is None:
        base["status"] = "no_release"
        base["download_url"] = BRANCH_ZIP_URL.format(branch="main")
        base["asset_label"] = "main.zip"
        return base

    latest_version = normalize_version(str(release.get("tag_name") or ""))
    if not latest_version:
        base["error"] = "Latest GitHub Release is missing a valid version tag."
        return base

    html_url = _safe_github_url(release.get("html_url"))
    release_name = release.get("name")
    try:
        download_url, asset_label = select_release_zip_url(release)
    except UpdaterError as exc:
        base["error"] = str(exc)
        base["latest_version"] = latest_version
        base["release_url"] = html_url
        return base

    available = is_newer_version(latest_version, current_version)
    return {
        "status": "update_available" if available else "up_to_date",
        "available": available,
        "current_version": current_version,
        "latest_version": latest_version,
        "release_url": html_url,
        "release_name": str(release_name) if isinstance(release_name, str) and release_name.strip() else None,
        "download_url": download_url,
        "asset_label": asset_label,
        "error": None,
    }


def _snapshot_manifest_hashes(project_dir: Path) -> tuple[str, str]:
    """Return ``(pyproject_sha256_or_None, uv_lock_sha256_or_None)`` to detect dependency changes."""
    return (
        _hash_file(project_dir / "pyproject.toml"),
        _hash_file(project_dir / "uv.lock"),
    )


def _deps_changed_since(before_hashes: tuple[str, str], project_dir: Path) -> bool:
    """Return ``True`` if ``pyproject.toml`` or ``uv.lock`` SHA-256 differs from ``before_hashes``."""
    return _snapshot_manifest_hashes(project_dir) != before_hashes


def _resolve_update_target(
    old_version: str,
    branch: str,
    version: str,
    force: bool,
    report: Callable[[float, str], None],
    *,
    preloaded_release: dict[str, Any] | None = None,
    has_preloaded_release: bool = False,
) -> tuple[dict[str, str], dict[str, Any] | None]:
    """Resolve download target metadata or short-circuit with an up-to-date result.

    Precedence: explicit ``version`` tag > explicit ``branch`` > latest release
    (reusing ``preloaded_release`` when ``has_preloaded_release`` is True) > ``main``
    branch fallback. Reports progress via ``report(fraction_0_to_1, message)``;
    raises ``UpdaterError`` on invalid release payloads.
    """
    target = {
        "release_url": RELEASES_URL,
        "target_label": "",
        "download_url": "",
        "asset_label": "",
        "fallback_tag": "",
    }
    if version.strip():
        clean_ver = version.strip()
        report(0.15, f"Looking up Onera {clean_ver} on GitHub...")
        release = fetch_release_by_tag(clean_ver, old_version, timeout=15.0)
        if release is not None:
            tag_ver = normalize_version(str(release.get("tag_name") or clean_ver))
            target["release_url"] = _safe_github_url(release.get("html_url"))
            download_url, asset_label = select_release_zip_url(release)
            target["download_url"] = download_url
            target["asset_label"] = asset_label
            target["target_label"] = f"v{tag_ver}" if tag_ver else clean_ver
        else:
            norm = normalize_version(clean_ver)
            target["fallback_tag"] = clean_ver
            target["target_label"] = f"v{norm}" if norm else clean_ver
            target["asset_label"] = f"{clean_ver}.zip"
        return target, None

    if branch.strip():
        report(0.15, "Checking GitHub branch snapshot...")
        clean_branch = branch.strip()
        target["target_label"] = f"branch '{clean_branch}'"
        target["download_url"] = BRANCH_ZIP_URL.format(branch=clean_branch)
        target["asset_label"] = f"{clean_branch}.zip"
        return target, None

    if has_preloaded_release:
        release = preloaded_release
    else:
        report(0.15, "Checking GitHub for the latest Onera release...")
        release = fetch_latest_release(old_version, timeout=15.0)
    if release is None:
        target["target_label"] = "branch 'main'"
        target["download_url"] = BRANCH_ZIP_URL.format(branch="main")
        target["asset_label"] = "main.zip"
        return target, None

    latest_version = normalize_version(str(release.get("tag_name") or ""))
    if not latest_version:
        raise UpdaterError("Latest GitHub Release is missing a valid version tag.")
    release_url = _safe_github_url(release.get("html_url"))
    download_url, asset_label = select_release_zip_url(release)
    target_label = f"v{latest_version}"
    if not force and not is_newer_version(latest_version, old_version):
        return target, {
            "old_version": old_version,
            "new_version": old_version,
            "updated_files": 0,
            "deps_changed": False,
            "target_label": target_label,
            "release_url": release_url,
            "already_up_to_date": True,
        }
    target["release_url"] = release_url
    target["download_url"] = download_url
    target["asset_label"] = asset_label
    target["target_label"] = target_label
    return target, None


def download_and_apply_update(
    project_dir: Path = APP_DIR,
    branch: str = "",
    version: str = "",
    force: bool = False,
    progress_cb: Callable[[float, str], None] | None = None,
    *,
    preloaded_release: dict[str, Any] | None = None,
    has_preloaded_release: bool = False,
) -> dict[str, Any]:
    """Download a GitHub release (latest or specific tag) or branch ZIP and apply it.

    Stages and extracts the archive in a temporary directory before backing up
    or modifying ``project_dir``, preserving ``PRESERVED_NAMES`` and user folders.
    ``branch`` and ``version`` are mutually exclusive. ``progress_cb`` receives
    ``(fraction_0_to_1, message)``.

    Returns:
        Result dict with ``old_version``, ``new_version``, ``updated_files``,
        ``deps_changed``, ``target_label``, ``release_url``, ``already_up_to_date``,
        plus ``backup_filename`` and ``backup_path`` when files were applied.

    Raises:
        UpdaterError: On conflicting options, network/ZIP errors, or locked files.
    """
    if branch.strip() and version.strip():
        raise UpdaterError("Cannot specify both a branch and a version tag at the same time.")

    def _report(pct: float, msg: str) -> None:
        if progress_cb is not None:
            progress_cb(pct, msg)

    old_version = read_local_version(project_dir)
    target, early_result = _resolve_update_target(
        old_version,
        branch,
        version,
        force,
        _report,
        preloaded_release=preloaded_release,
        has_preloaded_release=has_preloaded_release,
    )
    if early_result is not None:
        return early_result

    release_url = target["release_url"]
    target_label = target["target_label"]
    download_url = target["download_url"]
    asset_label = target["asset_label"]
    fallback_tag = target["fallback_tag"]

    # Compare manifest hashes before/after so Hub can run `uv sync` externally after exiting .venv.
    before_hashes = _snapshot_manifest_hashes(project_dir)

    with tempfile.TemporaryDirectory(prefix="onera_update_") as tmp_str:
        tmp_dir = Path(tmp_str)
        archive_path = tmp_dir / "onera_release.zip"
        extract_dir = tmp_dir / "extracted"
        extract_dir.mkdir(parents=True, exist_ok=True)

        _report(0.32, f"Downloading {target_label} ({asset_label})...")
        if fallback_tag:
            target_label, asset_label = _download_tag_source_archive(
                fallback_tag, archive_path, old_version, timeout=60.0
            )
        else:
            download_archive(download_url, archive_path, old_version, timeout=60.0)

        _report(0.55, "Extracting archive...")
        source_root = safe_extract_zip(archive_path, extract_dir)

        _report(0.68, f"Backing up current version (v{old_version})...")
        backup_info = create_local_backup(project_dir)

        _report(0.80, f"Installing {target_label} (preserving .venv, sessions & data)...")
        updated_files = apply_update_from_dir(source_root, project_dir)

    _report(0.90, "Checking dependency manifest...")
    deps_changed = _deps_changed_since(before_hashes, project_dir)
    new_version = read_local_version(project_dir)

    return {
        "old_version": old_version,
        "new_version": new_version,
        "updated_files": updated_files,
        "deps_changed": deps_changed,
        "target_label": target_label,
        "release_url": release_url,
        "already_up_to_date": False,
        "backup_filename": backup_info["filename"],
        "backup_path": backup_info["path"],
    }


def restore_from_backup(
    backup_path: Path,
    project_dir: Path = APP_DIR,
    create_safety_backup: bool = True,
    progress_cb: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    """Restore Onera application files offline from a local backup ZIP.

    Extracts and validates ``backup_path`` before optionally creating/pruning a
    safety backup so restoring even the oldest kept archive succeeds.
    ``progress_cb`` receives ``(fraction_0_to_1, message)``.

    Returns:
        Dict with ``old_version``, ``new_version``, ``updated_files``,
        ``deps_changed``, ``target_label``, ``restored_from``, and ``backup_filename``.
    """
    resolved = Path(backup_path)
    if not resolved.is_file():
        raise UpdaterError(f"Backup archive was not found: {resolved}")

    def _report(pct: float, msg: str) -> None:
        if progress_cb is not None:
            progress_cb(pct, msg)

    old_version = read_local_version(project_dir)
    before_hashes = _snapshot_manifest_hashes(project_dir)

    safety_backup: dict[str, Any] | None = None
    with tempfile.TemporaryDirectory(prefix="onera_restore_") as tmp_str:
        extract_dir = Path(tmp_str) / "extracted"
        extract_dir.mkdir(parents=True, exist_ok=True)

        # Extract and validate before creating/pruning backups so restoring the oldest kept backup works.
        _report(0.25, "Verifying local backup archive...")
        source_root = safe_extract_zip(resolved, extract_dir)
        target_ver = read_local_version(source_root)

        if create_safety_backup:
            _report(0.50, f"Backing up current version (v{old_version})...")
            safety_backup = create_local_backup(project_dir)

        _report(0.75, f"Restoring v{target_ver} (preserving .venv, sessions & data)...")
        updated_files = apply_update_from_dir(source_root, project_dir)

    _report(0.90, "Checking dependency manifest...")
    deps_changed = _deps_changed_since(before_hashes, project_dir)
    new_version = read_local_version(project_dir)

    return {
        "old_version": old_version,
        "new_version": new_version,
        "updated_files": updated_files,
        "deps_changed": deps_changed,
        "target_label": f"v{new_version}",
        "restored_from": resolved.name,
        "backup_filename": safety_backup["filename"] if safety_backup else None,
    }


def prompt_yes_no(question: str) -> bool:
    """Prompt the user for a ``[y/N]`` decision, returning ``False`` on EOF or Ctrl-C."""
    try:
        answer = input(f"{question} [y/N]: ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        print()
        return False
    return answer in ("y", "yes")


def _resolve_backup_cli_path(raw_path: str, project_dir: Path = APP_DIR) -> Path:
    """Resolve ``--restore-backup`` as an explicit path or relative to ``.onera_backups/``."""
    candidate = Path(raw_path)
    if candidate.is_file():
        return candidate
    in_backup_dir = get_backup_dir(project_dir) / raw_path
    if in_backup_dir.is_file():
        return in_backup_dir
    raise UpdaterError(f"Backup file not found: {raw_path}")


def _finalize_cli_apply(
    result: dict[str, Any],
    *,
    action_word: str,
    backup_label: str,
    force_sync: bool,
) -> int:
    """Print backup/file summary, run ``uv sync`` if needed, and return exit code ``0``."""
    if result.get("backup_filename"):
        print(f"Saved {backup_label}: {result['backup_filename']}", flush=True)
    print(f"{action_word} {result['updated_files']} application file(s).", flush=True)
    if result["deps_changed"] or force_sync:
        run_uv_sync(APP_DIR)
    else:
        print("Dependencies unchanged; skipping uv sync.", flush=True)
    print(f"\nOnera is now at v{result['new_version']}.", flush=True)
    print("Your virtual environment, saved sessions, and data folders were preserved.", flush=True)
    return 0


def run_updater(args: argparse.Namespace) -> int:
    """Execute the standalone CLI update, check-only, or offline restore workflow.

    Validates flag conflicts, blocks if Onera processes are running (unless
    ``--check-only``), prompts before reinstalling the current version, syncs
    dependencies when manifests change or ``--force`` is set, and returns ``0``.
    """
    branch = (getattr(args, "branch", "") or "").strip()
    version = (getattr(args, "version", "") or "").strip()
    restore_backup = (getattr(args, "restore_backup", "") or "").strip()

    if restore_backup and (branch or version or args.check_only):
        raise UpdaterError("--restore-backup cannot be combined with --version, --branch, or --check-only.")
    if branch and version:
        raise UpdaterError("--version and --branch cannot be used together.")

    local_version = read_local_version(APP_DIR)
    print(f"Onera Updater — installed version: v{local_version}", flush=True)

    running = detect_running_onera()
    if running and not args.check_only:
        running_list = ", ".join(running)
        raise UpdaterError(
            f"Onera appears to be currently running ({running_list}).\n"
            "Please close Onera, or use Switch Version / Update Now inside the Onera Hub."
        )

    def _cli_progress(_pct: float, msg: str) -> None:
        print(msg, flush=True)

    if restore_backup:
        backup_path = _resolve_backup_cli_path(restore_backup, APP_DIR)
        print(f"Restoring offline from backup '{backup_path.name}'...", flush=True)
        result = restore_from_backup(backup_path, project_dir=APP_DIR, progress_cb=_cli_progress)
        return _finalize_cli_apply(
            result,
            action_word="Restored",
            backup_label="pre-restore backup",
            force_sync=bool(args.force),
        )

    # Track preloaded_release separately from a boolean so HTTP 404 (None) skips a duplicate API lookup.
    preloaded_release: dict[str, Any] | None = None
    has_preloaded_release = False
    if not branch and not version:
        print("Checking GitHub for the latest Onera release...", flush=True)
        preloaded_release = fetch_latest_release(local_version)
        has_preloaded_release = True
        if preloaded_release is None:
            print(
                "No published GitHub Release found yet; falling back to the 'main' branch snapshot.",
                flush=True,
            )
            if args.check_only:
                return 0
        else:
            latest_version = normalize_version(str(preloaded_release.get("tag_name") or ""))
            if not latest_version:
                raise UpdaterError("Latest GitHub Release is missing a valid version tag.")
            release_url = _safe_github_url(preloaded_release.get("html_url"))

            if is_newer_version(latest_version, local_version):
                print(
                    f"Update available: v{local_version} -> v{latest_version}",
                    flush=True,
                )
                print(f"Release notes: {release_url}", flush=True)
                if args.check_only:
                    return 0
            else:
                print(
                    f"Onera is already up to date (installed: v{local_version}, latest release: v{latest_version}).",
                    flush=True,
                )
                if args.check_only:
                    return 0
                if not args.force:
                    if not prompt_yes_no(f"Reinstall v{latest_version} anyway?"):
                        print("No changes made.", flush=True)
                        return 0

    if args.check_only:
        return 0

    # At this point either branch/version was explicitly requested, an update is available, or reinstall was confirmed.
    # For default latest-release runs, force_apply bypasses a redundant up-to-date abort after user confirmation.
    force_apply = bool(args.force or (not branch and not version))
    result = download_and_apply_update(
        project_dir=APP_DIR,
        branch=branch,
        version=version,
        force=force_apply,
        progress_cb=_cli_progress,
        preloaded_release=preloaded_release,
        has_preloaded_release=has_preloaded_release,
    )
    return _finalize_cli_apply(
        result,
        action_word="Replaced",
        backup_label="pre-update backup",
        force_sync=bool(args.force),
    )


def build_parser() -> argparse.ArgumentParser:
    """Build and return the CLI ``ArgumentParser`` for standalone updater invocations."""
    parser = argparse.ArgumentParser(
        description="Update Onera in place from GitHub Releases or local backups without Git."
    )
    parser.add_argument(
        "--version",
        default="",
        help="Install a specific published GitHub Release or tag (e.g. --version v1.0.0).",
    )
    parser.add_argument(
        "--restore-backup",
        default="",
        help="Restore offline from a local backup ZIP path or filename in .onera_backups/.",
    )
    parser.add_argument(
        "--branch",
        default="",
        help="Download directly from a GitHub branch snapshot instead of Releases (e.g. --branch main).",
    )
    parser.add_argument(
        "--force",
        "-f",
        action="store_true",
        help="Force reinstall even if the installed version is already up to date.",
    )
    parser.add_argument(
        "--check-only",
        action="store_true",
        help="Check for available updates without downloading or modifying files.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint parsing ``argv`` and mapping errors to exit codes ``1`` / ``130``."""
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return run_updater(args)
    except UpdaterError as exc:
        print(f"\n[ERROR] {exc}", file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        print("\nUpdate cancelled by user.", flush=True)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
