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
import urllib.request
import zipfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

try:
    import tomllib
except ImportError:  # pragma: no cover - fallback for system Python <3.11 outside .venv
    tomllib = None  # type: ignore[assignment]

REPO = "alexandru-lupu-sci/Onera"
API_LATEST_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
RELEASES_URL = f"https://github.com/{REPO}/releases"
BRANCH_ZIP_URL = f"https://github.com/{REPO}/archive/refs/heads/{{branch}}.zip"
APP_DIR = Path(__file__).resolve().parent.parent

# Stored lowercase for case-insensitive matching across Windows, macOS, and Linux.
PRESERVED_NAMES = frozenset(
    {
        ".venv",
        ".git",
        ".github",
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
    force: bool = False,
    progress_cb: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    """Download the latest release (or branch) ZIP and apply it in place.

    Strictly preserves `.venv`, `.git`, `.onera_sessions`, `demo_data`, and
    user folders. Returns metadata including `deps_changed` so a caller like
    Onera Hub can run `uv sync` outside the active `.venv` process if needed.
    """
    def _report(pct: float, msg: str) -> None:
        if progress_cb is not None:
            progress_cb(pct, msg)

    old_version = read_local_version(project_dir)
    release_url = RELEASES_URL
    target_label = ""
    download_url = ""
    asset_label = ""

    _report(0.15, "Checking GitHub for the latest Onera release...")
    if branch.strip():
        clean_branch = branch.strip()
        target_label = f"branch '{clean_branch}'"
        download_url = BRANCH_ZIP_URL.format(branch=clean_branch)
        asset_label = f"{clean_branch}.zip"
    else:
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

        _report(0.35, f"Downloading {target_label} ({asset_label})...")
        download_archive(download_url, archive_path, old_version, timeout=60.0)

        _report(0.62, "Extracting archive...")
        source_root = safe_extract_zip(archive_path, extract_dir)

        _report(0.80, "Updating Onera files (preserving .venv, sessions & data)...")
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
    }


def prompt_yes_no(question: str) -> bool:
    """Prompt the user for a [y/N] decision, defaulting to False."""
    try:
        answer = input(f"{question} [y/N]: ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        print()
        return False
    return answer in ("y", "yes")


def run_updater(args: argparse.Namespace) -> int:
    local_version = read_local_version(APP_DIR)
    print(f"Onera Updater — installed version: v{local_version}", flush=True)

    running = detect_running_onera()
    if running and not args.check_only:
        running_list = ", ".join(running)
        raise UpdaterError(
            f"Onera appears to be currently running ({running_list}).\n"
            "Please close Onera, or use the Update Now button inside the Onera Hub."
        )

    target_label: str
    download_url: str
    asset_label: str
    release_url: str = RELEASES_URL

    if args.branch:
        branch = args.branch.strip()
        target_label = f"branch '{branch}'"
        download_url = BRANCH_ZIP_URL.format(branch=branch)
        asset_label = f"{branch}.zip"
        print(f"Fetching latest snapshot from GitHub branch '{branch}'...", flush=True)
    else:
        print("Checking GitHub for the latest Onera release...", flush=True)
        release = fetch_latest_release(local_version)
        if release is None:
            print(
                "No published GitHub Release found yet; falling back to the 'main' branch snapshot.",
                flush=True,
            )
            target_label = "branch 'main'"
            download_url = BRANCH_ZIP_URL.format(branch="main")
            asset_label = "main.zip"
        else:
            latest_version = normalize_version(str(release.get("tag_name") or ""))
            if not latest_version:
                raise UpdaterError("Latest GitHub Release is missing a valid version tag.")
            release_url = str(release.get("html_url") or release_url)
            download_url, asset_label = select_release_zip_url(release)
            target_label = f"v{latest_version}"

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

    with tempfile.TemporaryDirectory(prefix="onera_update_") as tmp_str:
        tmp_dir = Path(tmp_str)
        archive_path = tmp_dir / "onera_release.zip"
        extract_dir = tmp_dir / "extracted"
        extract_dir.mkdir(parents=True, exist_ok=True)

        print(f"\nDownloading {target_label} ({asset_label})...", flush=True)
        download_archive(download_url, archive_path, local_version)

        print("Extracting archive...", flush=True)
        source_root = safe_extract_zip(archive_path, extract_dir)

        print("Updating Onera files (preserving .venv, sessions, demo_data, and user folders)...", flush=True)
        count = apply_update_from_dir(source_root, APP_DIR)

    new_version = read_local_version(APP_DIR)
    print(f"Replaced {count} application file(s).", flush=True)

    run_uv_sync(APP_DIR)

    print(f"\nOnera is now at v{new_version}.", flush=True)
    print("Your virtual environment, saved sessions, and data folders were preserved.", flush=True)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Update Onera in place from the latest GitHub Release without Git."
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
