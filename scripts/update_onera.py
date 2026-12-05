"""Standalone Git-free updater for Onera (Python standard library only).

Downloads the latest published GitHub Release (preferring the clean release ZIP
asset, falling back to zipball_url or the main branch snapshot when no release
exists yet), replaces application files in place while strictly preserving
.venv, .git, .onera_sessions, .onera_prefs.json, demo_data, __pycache__, and
all user folders, restores executable bits on macOS .command launchers, and
finishes with `uv sync`.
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
APP_DIR = Path(__file__).resolve().parent.parent

BACKUP_DIR_NAME = ".onera_backups"
MAX_BACKUPS = 3
BACKUP_APP_DIRS = frozenset(
    {
        "apps",
        "assets",
        "docs",
        "macos",
        "onera_demo",
        "onera_hub",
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
        "demo_data",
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
    "generate_demo_data.py",
)
EXECUTABLE_SUFFIXES = (".command", ".sh")


class UpdaterError(RuntimeError):
    """User-facing error raised when an update cannot proceed cleanly."""


def normalize_version(raw: str) -> str:
    """Strip whitespace and leading 'v'/'V' prefix from a version string."""
    cleaned = (raw or "").strip()
    if cleaned.lower().startswith("v"):
        cleaned = cleaned[1:]
    return cleaned


def parse_version_key(raw: str) -> tuple[tuple[int, ...], int, tuple[tuple[int, int | str], ...]]:
    """Parse a semantic version string into a comparable sort key.

    Final releases sort strictly higher than pre-releases with the same core
    version (e.g. ``1.1.0`` > ``1.1.0-rc.1`` > ``1.0.0``).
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
    """Read `[project].version` from `pyproject.toml`."""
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
    ps_cmd = (
        "Get-CimInstance Win32_Process | "
        "Where-Object { $_.CommandLine -and ($_.CommandLine -match "
        "'Onera_Hub\\.py|Onera_SleepScorer\\.py|Onera_PreAwakening\\.py|generate_demo_data\\.py') } | "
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
    """Detect whether any Onera Hub, analysis, or demo process appears to be running."""
    # Exclude this process and its parent shell so the updater does not match itself.
    exclude_pids = {os.getpid()}
    if hasattr(os, "getppid"):
        exclude_pids.add(os.getppid())
    if os.name == "nt":
        return _detect_running_onera_windows(exclude_pids)
    return _detect_running_onera_posix(exclude_pids)


def _github_headers(local_version: str) -> dict[str, str]:
    return {
        "Accept": "application/vnd.github+json",
        "User-Agent": f"Onera-Updater/{local_version}",
    }


def select_release_zip_url(release_payload: dict[str, Any]) -> tuple[str, str]:
    """Pick the best ZIP download URL from a GitHub Release API payload.

    Prefers an attached clean `Onera-*.zip` asset, then any `.zip` asset, and
    finally falls back to `zipball_url`.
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
            return asset["browser_download_url"], asset["name"]
    if zip_assets:
        return zip_assets[0]["browser_download_url"], zip_assets[0]["name"]

    zipball = release_payload.get("zipball_url")
    if isinstance(zipball, str) and zipball:
        return zipball, "GitHub source archive"
    raise UpdaterError("The latest GitHub Release does not provide a downloadable ZIP archive.")


def fetch_latest_release(local_version: str, timeout: float = 15.0) -> dict[str, Any] | None:
    """Query GitHub's latest release API.

    Returns the parsed JSON dict, or ``None`` if no release exists yet (HTTP 404).
    """
    req = urllib.request.Request(API_LATEST_URL, headers=_github_headers(local_version))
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
        raise UpdaterError(
            f"GitHub returned HTTP {exc.code} while checking for updates."
        ) from exc
    except urllib.error.URLError as exc:
        raise UpdaterError(
            f"Could not connect to GitHub ({exc.reason}). Please check your internet connection."
        ) from exc
    except (TimeoutError, json.JSONDecodeError) as exc:
        raise UpdaterError(f"Could not read release information from GitHub: {exc}") from exc


def fetch_releases_list(local_version: str, timeout: float = 10.0) -> list[dict[str, Any]]:
    """Query GitHub for all published releases (non-draft)."""
    req = urllib.request.Request(API_RELEASES_URL, headers=_github_headers(local_version))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return []
        if exc.code == 403:
            raise UpdaterError(
                "GitHub API rate limit reached. Please wait a few minutes and try again."
            ) from exc
        raise UpdaterError(
            f"GitHub returned HTTP {exc.code} while loading releases."
        ) from exc
    except urllib.error.URLError as exc:
        raise UpdaterError(
            f"Could not connect to GitHub ({exc.reason}). Please check your internet connection."
        ) from exc
    except (TimeoutError, json.JSONDecodeError) as exc:
        raise UpdaterError(f"Could not read release list from GitHub: {exc}") from exc

    if not isinstance(payload, list):
        return []
    return [
        item
        for item in payload
        if isinstance(item, dict) and not bool(item.get("draft", False))
    ]


def list_published_releases(project_dir: Path = APP_DIR, timeout: float = 6.0) -> dict[str, Any]:
    """Return normalized GitHub releases for the Hub UI without raising on network errors."""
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
        html_url = str(item.get("html_url") or "")
        if not html_url.startswith("https://github.com/"):
            html_url = RELEASES_URL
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
    """Query GitHub for a specific release tag, trying `v`-prefixed and bare forms."""
    for cand in _candidate_tags(tag):
        url = API_RELEASE_TAG_URL.format(tag=urllib.parse.quote(cand, safe=""))
        req = urllib.request.Request(url, headers=_github_headers(local_version))
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                continue
            if exc.code == 403:
                raise UpdaterError(
                    "GitHub API rate limit reached. Please wait a few minutes and try again."
                ) from exc
            raise UpdaterError(
                f"GitHub returned HTTP {exc.code} while looking up release {cand}."
            ) from exc
        except urllib.error.URLError as exc:
            raise UpdaterError(
                f"Could not connect to GitHub ({exc.reason}). Please check your internet connection."
            ) from exc
        except (TimeoutError, json.JSONDecodeError) as exc:
            raise UpdaterError(f"Could not read release information from GitHub: {exc}") from exc
    return None


def _download_tag_source_archive(
    raw_tag: str,
    dest_path: Path,
    local_version: str,
    timeout: float = 60.0,
) -> tuple[str, str]:
    """Fallback download of a tag source ZIP when no GitHub Release entry exists."""
    for cand in _candidate_tags(raw_tag):
        url = TAG_ZIP_URL.format(tag=urllib.parse.quote(cand, safe=""))
        try:
            download_archive(url, dest_path, local_version, timeout=timeout)
            return f"v{normalize_version(cand)}", f"{cand}.zip"
        except UpdaterError as exc:
            if "(HTTP 404)" in str(exc):
                continue
            raise
    raise UpdaterError(f"Release or tag '{raw_tag}' was not found on GitHub.")


def download_archive(url: str, dest_path: Path, local_version: str, timeout: float = 60.0) -> None:
    """Stream a ZIP archive from *url* to *dest_path*."""
    req = urllib.request.Request(url, headers={"User-Agent": f"Onera-Updater/{local_version}"})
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
    """Safely extract *zip_path* into *extract_dir* and return the Onera root folder."""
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
    return name.lower() in PRESERVED_NAMES


def _copy_file_with_perms(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    # zipfile.extractall() strips Unix mode bits, so restore +x on macOS/Linux launchers.
    if os.name != "nt" and dst.suffix.lower() in EXECUTABLE_SUFFIXES:
        mode = dst.stat().st_mode
        dst.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _sync_app_directory(src_dir: Path, dst_dir: Path) -> int:
    """Replace files inside an application subdirectory (e.g. `onera_scorer/`).

    Removes stale files that no longer exist in *src_dir* while preserving
    every entry in `PRESERVED_NAMES` (such as `__pycache__`, `.onera_sessions`,
    and `.onera_prefs.json`).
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

    # Prune stale application files inside the managed package directory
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
                    pass

    return updated_count


def apply_update_from_dir(source_root: Path, target_root: Path = APP_DIR) -> int:
    """Copy application files and directories from *source_root* into *target_root*.

    Top-level user-created files and folders not present in *source_root* are
    untouched; managed subdirectories prune removed app files while preserving
    `PRESERVED_NAMES` (`.venv`, `.git`, `.onera_sessions`, `.onera_prefs.json`,
    `demo_data`, `__pycache__`).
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
            "Please close Onera (including any open SleepScorer, PreAwakening, or EEG Data Generator windows) "
            "and try updating again."
        ) from exc
    except OSError as exc:
        # Win32: 5=ERROR_ACCESS_DENIED, 32=ERROR_SHARING_VIOLATION, 33=ERROR_LOCK_VIOLATION
        if getattr(exc, "winerror", None) in (5, 32, 33):
            raise UpdaterError(
                f"A file is currently in use ({exc.filename or exc}).\n"
                "Please close Onera (including any open SleepScorer, PreAwakening, or EEG Data Generator windows) "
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
    """Sync project dependencies using `uv sync`."""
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
    lower = name.lower()
    if _is_preserved(name):
        return False
    return lower in BACKUP_APP_DIRS or lower.startswith("onera_")


def _is_backup_app_file(name: str) -> bool:
    lower = name.lower()
    if _is_preserved(name):
        return False
    return lower in BACKUP_APP_FILES or lower.endswith(".py")


def _should_exclude_backup_entry(name: str) -> bool:
    lower = name.lower()
    if _is_preserved(name) or lower in BACKUP_EXCLUDED_FILENAMES:
        return True
    if lower.endswith(".egg-info"):
        return True
    return Path(lower).suffix in BACKUP_EXCLUDED_SUFFIXES


def _parse_backup_entry(zip_path: Path) -> tuple[tuple[str, str, int, int, str], dict[str, Any]] | None:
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
    """Parse metadata from a backup ZIP filename if valid and non-empty."""
    parsed = _parse_backup_entry(zip_path)
    return parsed[1] if parsed is not None else None


def list_local_backups(project_dir: Path = APP_DIR) -> list[dict[str, Any]]:
    """Return available local backup ZIPs sorted newest-first."""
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
    """Keep at most *max_keep* newest backups and remove older ones."""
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


def create_local_backup(project_dir: Path = APP_DIR, max_keep: int = MAX_BACKUPS) -> dict[str, Any]:
    """Create a lightweight ZIP backup of the current app files and prune old backups."""
    current_version = read_local_version(project_dir)
    safe_ver = re.sub(r"[^A-Za-z0-9._-]", "_", current_version or "0.0.0")
    now = datetime.now()
    stamp = now.strftime("%Y%m%d-%H%M%S")

    backup_dir = get_backup_dir(project_dir)
    backup_dir.mkdir(parents=True, exist_ok=True)

    final_name = f"backup-v{safe_ver}-{stamp}.zip"
    final_path = backup_dir / final_name
    seq = 1
    while final_path.exists():
        final_name = f"backup-v{safe_ver}-{stamp}-{seq}.zip"
        final_path = backup_dir / final_name
        seq += 1

    tmp_path = backup_dir / f".tmp-{final_name}"
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            for entry in sorted(project_dir.iterdir(), key=lambda p: p.name.lower()):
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
    """Check GitHub for the latest Onera release without raising on network errors."""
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

    html_url = str(release.get("html_url") or "")
    if not html_url.startswith("https://github.com/"):
        html_url = RELEASES_URL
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


def download_and_apply_update(
    project_dir: Path = APP_DIR,
    branch: str = "",
    version: str = "",
    force: bool = False,
    progress_cb: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    """Download a GitHub release (latest or specific tag) or branch ZIP and apply it.

    Automatically creates a lightweight local backup before modifying files,
    strictly preserves `.venv`, `.git`, `.onera_sessions`, `.onera_prefs.json`,
    `demo_data`, `.onera_backups`, and user folders, and returns metadata
    including `deps_changed` so Onera Hub can run `uv sync` outside `.venv`.
    """
    if branch.strip() and version.strip():
        raise UpdaterError("Cannot specify both a branch and a version tag at the same time.")

    def _report(pct: float, msg: str) -> None:
        if progress_cb is not None:
            progress_cb(pct, msg)

    old_version = read_local_version(project_dir)
    release_url = RELEASES_URL
    target_label = ""
    download_url = ""
    asset_label = ""
    fallback_tag = ""

    if version.strip():
        clean_ver = version.strip()
        _report(0.15, f"Looking up Onera {clean_ver} on GitHub...")
        release = fetch_release_by_tag(clean_ver, old_version, timeout=15.0)
        if release is not None:
            tag_ver = normalize_version(str(release.get("tag_name") or clean_ver))
            html_url = str(release.get("html_url") or "")
            if html_url.startswith("https://github.com/"):
                release_url = html_url
            download_url, asset_label = select_release_zip_url(release)
            target_label = f"v{tag_ver}" if tag_ver else clean_ver
        else:
            fallback_tag = clean_ver
            norm = normalize_version(clean_ver)
            target_label = f"v{norm}" if norm else clean_ver
            asset_label = f"{clean_ver}.zip"
    elif branch.strip():
        _report(0.15, "Checking GitHub branch snapshot...")
        clean_branch = branch.strip()
        target_label = f"branch '{clean_branch}'"
        download_url = BRANCH_ZIP_URL.format(branch=clean_branch)
        asset_label = f"{clean_branch}.zip"
    else:
        _report(0.15, "Checking GitHub for the latest Onera release...")
        release = fetch_latest_release(old_version, timeout=15.0)
        if release is None:
            target_label = "branch 'main'"
            download_url = BRANCH_ZIP_URL.format(branch="main")
            asset_label = "main.zip"
        else:
            latest_version = normalize_version(str(release.get("tag_name") or ""))
            if not latest_version:
                raise UpdaterError("Latest GitHub Release is missing a valid version tag.")
            html_url = str(release.get("html_url") or "")
            if html_url.startswith("https://github.com/"):
                release_url = html_url
            download_url, asset_label = select_release_zip_url(release)
            target_label = f"v{latest_version}"
            if not force and not is_newer_version(latest_version, old_version):
                return {
                    "old_version": old_version,
                    "new_version": old_version,
                    "updated_files": 0,
                    "deps_changed": False,
                    "target_label": target_label,
                    "release_url": release_url,
                    "already_up_to_date": True,
                }

    # Compare manifest hashes before/after so Hub can run `uv sync` externally after exiting .venv.
    before_pyproject = _hash_file(project_dir / "pyproject.toml")
    before_uv_lock = _hash_file(project_dir / "uv.lock")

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
    after_pyproject = _hash_file(project_dir / "pyproject.toml")
    after_uv_lock = _hash_file(project_dir / "uv.lock")
    deps_changed = (before_pyproject != after_pyproject) or (before_uv_lock != after_uv_lock)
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
    """Restore Onera application files offline from a local backup ZIP."""
    resolved = Path(backup_path)
    if not resolved.is_file():
        raise UpdaterError(f"Backup archive was not found: {resolved}")

    def _report(pct: float, msg: str) -> None:
        if progress_cb is not None:
            progress_cb(pct, msg)

    old_version = read_local_version(project_dir)
    before_pyproject = _hash_file(project_dir / "pyproject.toml")
    before_uv_lock = _hash_file(project_dir / "uv.lock")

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
    after_pyproject = _hash_file(project_dir / "pyproject.toml")
    after_uv_lock = _hash_file(project_dir / "uv.lock")
    deps_changed = (before_pyproject != after_pyproject) or (before_uv_lock != after_uv_lock)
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
    """Prompt the user for a [y/N] decision, defaulting to False."""
    try:
        answer = input(f"{question} [y/N]: ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        print()
        return False
    return answer in ("y", "yes")


def _resolve_backup_cli_path(raw_path: str, project_dir: Path = APP_DIR) -> Path:
    candidate = Path(raw_path)
    if candidate.is_file():
        return candidate
    in_backup_dir = get_backup_dir(project_dir) / raw_path
    if in_backup_dir.is_file():
        return in_backup_dir
    raise UpdaterError(f"Backup file not found: {raw_path}")


def run_updater(args: argparse.Namespace) -> int:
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
        if result.get("backup_filename"):
            print(f"Saved pre-restore backup: {result['backup_filename']}", flush=True)
        print(f"Restored {result['updated_files']} application file(s).", flush=True)
        if result["deps_changed"] or args.force:
            run_uv_sync(APP_DIR)
        else:
            print("Dependencies unchanged; skipping uv sync.", flush=True)
        print(f"\nOnera is now at v{result['new_version']}.", flush=True)
        print("Your virtual environment, saved sessions, and data folders were preserved.", flush=True)
        return 0

    if not branch and not version:
        print("Checking GitHub for the latest Onera release...", flush=True)
        release = fetch_latest_release(local_version)
        if release is None:
            print(
                "No published GitHub Release found yet; falling back to the 'main' branch snapshot.",
                flush=True,
            )
            if args.check_only:
                return 0
        else:
            latest_version = normalize_version(str(release.get("tag_name") or ""))
            if not latest_version:
                raise UpdaterError("Latest GitHub Release is missing a valid version tag.")
            release_url = str(release.get("html_url") or RELEASES_URL)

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
    force_apply = bool(args.force or (not branch and not version))
    result = download_and_apply_update(
        project_dir=APP_DIR,
        branch=branch,
        version=version,
        force=force_apply,
        progress_cb=_cli_progress,
    )
    if result.get("backup_filename"):
        print(f"Saved pre-update backup: {result['backup_filename']}", flush=True)
    print(f"Replaced {result['updated_files']} application file(s).", flush=True)

    if result["deps_changed"] or args.force:
        run_uv_sync(APP_DIR)
    else:
        print("Dependencies unchanged; skipping uv sync.", flush=True)

    print(f"\nOnera is now at v{result['new_version']}.", flush=True)
    print("Your virtual environment, saved sessions, and data folders were preserved.", flush=True)
    return 0


def build_parser() -> argparse.ArgumentParser:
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
