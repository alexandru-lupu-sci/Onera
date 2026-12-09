"""Shared export path-safety, writability pre-flight, and atomic file-write helpers."""

from __future__ import annotations

import errno
import os
import uuid
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from onera_common.paths import normalize_user_path


def normalize_comparable_path(path: str | Path) -> str:
    """Normalize a path for reliable equality checks across symlinks, case, and slashes."""
    p = normalize_user_path(path, ".") if isinstance(path, str) else Path(path)
    norm = os.path.normcase(os.path.realpath(os.path.abspath(str(p))))
    drive, tail = os.path.splitdrive(norm)
    if tail and tail not in (os.sep, "/"):
        norm = norm.rstrip(os.sep + "/")
        if drive and len(norm) == len(drive):
            norm = drive + os.sep
    return norm


def format_write_error(exc: BaseException, target_path: str | Path) -> str:
    """Format a clear user-facing write error, naming locked or unwritable files."""
    p = Path(target_path)
    fname = p.name or str(p)
    winerr = getattr(exc, "winerror", None)
    err_no = getattr(exc, "errno", None)

    if winerr in (32, 33) or err_no == errno.EBUSY:
        return (
            f"Cannot overwrite {fname} because it is currently open in Excel or another program. "
            "Close it or pick a different folder."
        )
    if isinstance(exc, PermissionError) or winerr == 5 or err_no in (errno.EACCES, errno.EPERM):
        try:
            if p.exists() and not p.is_dir():
                return (
                    f"Cannot overwrite {fname} because it is currently open in Excel or another program. "
                    "Close it or pick a different folder."
                )
        except OSError:
            pass
        return f"Cannot write to '{p.parent}' (permission denied or read-only folder). Pick a different folder."
    if err_no == errno.EROFS:
        return f"Cannot write to '{p.parent}' because it is on a read-only drive or network share. Pick a different folder."
    return str(exc)


def _probe_dir_writable(dir_path: Path) -> tuple[bool, str | None]:
    """Verify write access to an existing directory via an ephemeral hidden probe file."""
    probe = dir_path / f".onera_write_probe_{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(probe, "xb"):
            pass
        return True, None
    except (PermissionError, OSError) as exc:
        detail = exc.strerror or str(exc)
        return False, f"Output folder '{dir_path}' is not writable ({detail}). Pick a different folder."
    finally:
        try:
            probe.unlink(missing_ok=True)
        except OSError:
            pass


def check_dir_writable(target_dir: str | Path, *, create: bool = False) -> tuple[bool, str | None]:
    """Check whether ``target_dir`` is writable (creating it only when ``create=True``)."""
    dir_path = normalize_user_path(target_dir, ".") if isinstance(target_dir, str) else Path(target_dir)
    if dir_path.exists():
        if not dir_path.is_dir():
            return False, f"Output path '{dir_path}' is a file, not a folder."
        return _probe_dir_writable(dir_path)

    if create:
        try:
            dir_path.mkdir(parents=True, exist_ok=True)
        except (PermissionError, OSError) as exc:
            detail = exc.strerror or str(exc)
            return False, f"Cannot create output folder '{dir_path}' ({detail}). Pick a different folder."
        return _probe_dir_writable(dir_path)

    ancestor: Path | None = None
    for cand in dir_path.parents:
        if cand.exists():
            ancestor = cand
            break
    if ancestor is None:
        return False, f"Output drive or parent folder does not exist: '{dir_path}'. Check the path or pick a different folder."
    if not ancestor.is_dir():
        return False, f"Cannot create '{dir_path}' because '{ancestor}' is a file."
    return _probe_dir_writable(ancestor)


def _raise_formatted_write_error(exc: OSError, target_path: Path) -> None:
    """Translate an OS/permission error into a user-friendly PermissionError or OSError."""
    msg = format_write_error(exc, target_path)
    winerr = getattr(exc, "winerror", None)
    err_no = getattr(exc, "errno", None)
    if isinstance(exc, PermissionError) or winerr in (5, 32, 33) or err_no in (errno.EACCES, errno.EPERM, errno.EBUSY, errno.EROFS):
        raise PermissionError(msg) from exc
    raise OSError(msg) from exc


def atomic_write_bytes(target_path: Path, data: bytes) -> None:
    """Atomically write ``data`` to ``target_path`` via a sibling temp file and ``os.replace``."""
    target = Path(target_path)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        _raise_formatted_write_error(exc, target)

    tmp_path = target.parent / f".{target.name}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        tmp_path.write_bytes(data)
        os.replace(tmp_path, target)
    except OSError as exc:
        tmp_path.unlink(missing_ok=True)
        _raise_formatted_write_error(exc, target)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def atomic_write_text(
    target_path: Path,
    text: str,
    *,
    encoding: str = "utf-8",
    newline: str = "",
) -> None:
    """Atomically write ``text`` to ``target_path`` preserving exact line endings."""
    target = Path(target_path)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        _raise_formatted_write_error(exc, target)

    tmp_path = target.parent / f".{target.name}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp_path, "w", encoding=encoding, newline=newline) as fh:
            fh.write(text)
        os.replace(tmp_path, target)
    except OSError as exc:
        tmp_path.unlink(missing_ok=True)
        _raise_formatted_write_error(exc, target)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def check_export_safety(
    output_dir: str | Path,
    target_filenames: Sequence[str],
    *,
    input_dirs: Sequence[tuple[str, str | Path | None]] = (),
    source_files: Sequence[str | Path | None] = (),
    subfolder_name: str = "onera_exports",
) -> dict[str, Any]:
    """Evaluate output folder collisions, input-folder overlap, and writability before export."""
    out_dir_path = normalize_user_path(output_dir, ".") if isinstance(output_dir, str) else Path(output_dir)
    norm_out = normalize_comparable_path(out_dir_path)

    matched_input_dirs: list[str] = []
    seen_labels: set[str] = set()
    for label, raw_dir in input_dirs:
        if not raw_dir or not str(raw_dir).strip():
            continue
        if normalize_comparable_path(raw_dir) == norm_out and label not in seen_labels:
            seen_labels.add(label)
            matched_input_dirs.append(label)
    same_as_input = bool(matched_input_dirs)

    norm_sources = {normalize_comparable_path(sf) for sf in source_files if sf and str(sf).strip()}

    target_files: list[str] = []
    existing_files: list[str] = []
    source_file_collisions: list[str] = []
    for fname in target_filenames:
        clean_name = Path(str(fname or "").strip()).name
        if not clean_name:
            continue
        target_files.append(clean_name)
        cand = out_dir_path / clean_name
        is_src = normalize_comparable_path(cand) in norm_sources
        if is_src:
            source_file_collisions.append(clean_name)
            existing_files.append(clean_name)
        elif cand.exists():
            existing_files.append(clean_name)

    writable, write_error = check_dir_writable(out_dir_path, create=False)
    safe_subfolder = str(out_dir_path / subfolder_name)
    needs_confirmation = bool(same_as_input or existing_files or source_file_collisions)
    severity = "danger" if (source_file_collisions or same_as_input) else ("warn" if existing_files else "ok")

    return {
        "output_dir": str(out_dir_path),
        "safe_subfolder": safe_subfolder,
        "writable": writable,
        "write_error": write_error,
        "same_as_input": same_as_input,
        "matched_input_dirs": matched_input_dirs,
        "existing_files": existing_files,
        "source_file_collisions": source_file_collisions,
        "target_files": target_files,
        "needs_confirmation": needs_confirmation,
        "severity": severity,
    }
