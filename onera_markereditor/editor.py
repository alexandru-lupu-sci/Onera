"""Non-destructive marker editing, read-only source protection, and multi-format export engine."""

from __future__ import annotations

import csv
import datetime
import importlib.util
import io
import math
import os
from pathlib import Path
import re
import shutil
import threading
from typing import Any
import uuid

# Must precede `import mne` to avoid Numba JIT startup overhead.
os.environ.setdefault("MNE_USE_NUMBA", "false")

import mne  # noqa: E402

mne.set_log_level("ERROR")

from onera_common.eeg_shared import get_recording_stem, read_raw_eeg  # noqa: E402
from onera_common.path_safety import (  # noqa: E402
    atomic_write_text,
    check_dir_writable,
    format_write_error,
    normalize_comparable_path,
)
from onera_common.paths import normalize_user_path  # noqa: E402

from .scanner import is_sleep_stage_marker  # noqa: E402

SUPPORTED_EXPORT_FORMATS = (
    "same_as_input",
    "vmrk",
    "markers",
    "bids_tsv",
    "mne_csv",
    "edf",
    "fif",
    "brainvision",
)

_MARKER_EXPORT_FORMATS = frozenset({"vmrk", "markers", "bids_tsv", "mne_csv"})
_EEG_EXPORT_FORMATS = frozenset({"edf", "bdf", "fif", "brainvision", "vhdr", "set"})
_COPY_CHUNK_BYTES = 4 * 1024 * 1024


class ExportCancelledError(Exception):
    """Raised when a batch export job is cancelled cooperatively."""


def _has_eeglabio() -> bool:
    """Return ``True`` when optional ``eeglabio`` package is available for ``.set`` export."""
    return importlib.util.find_spec("eeglabio") is not None


def _normalize_export_format(fmt: str | None) -> str:
    """Normalize requested export format string."""
    cleaned = str(fmt or "same_as_input").strip().lower()
    if cleaned in ("same", "same_as_input", ""):
        return "same_as_input"
    if cleaned == "vhdr":
        return "brainvision"
    if cleaned in ("tsv", "bids", "bids_tsv"):
        return "bids_tsv"
    if cleaned in ("csv", "mne", "mne_csv"):
        return "mne_csv"
    return cleaned


def _parse_iso_datetime(raw_iso: str | None) -> datetime.datetime | None:
    """Parse an ISO-8601 timestamp string into a ``datetime``, or ``None``."""
    if not raw_iso:
        return None
    try:
        return datetime.datetime.fromisoformat(str(raw_iso).strip().replace("Z", "+00:00"))
    except Exception:
        return None


_KNOWN_OUT_EXT_RE = re.compile(
    r"(?:_events\.tsv|_annotations\.csv|\.fif\.gz|\.(?:vhdr|vmrk|eeg|edf|bdf|fif|set|gdf|markers|tsv|csv))$",
    re.IGNORECASE,
)
_UNSAFE_NAME_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')


def _clean_export_stem(entry: dict[str, Any]) -> str:
    """Derive a clean base stem without duplicating ``_events`` or ``_annotations`` suffixes."""
    stem = get_recording_stem(entry["filename"])
    fmt = str(entry.get("format") or "").lower()
    if fmt == "bids_tsv":
        stem = re.sub(r"_events$", "", stem, flags=re.IGNORECASE)
    elif fmt == "mne_csv":
        stem = re.sub(r"_annotations$", "", stem, flags=re.IGNORECASE)
    return stem or get_recording_stem(entry["filename"]) or "recording"


def _sanitize_custom_stem(raw: str | None) -> str:
    """Sanitize a user-supplied custom output filename stem (stripping dirs/known extensions)."""
    text = str(raw or "").strip()
    if not text:
        return ""
    leaf = text.replace("\\", "/").split("/")[-1].strip()
    leaf = _KNOWN_OUT_EXT_RE.sub("", leaf).strip()
    leaf = _UNSAFE_NAME_CHARS_RE.sub("_", leaf).strip(" .")
    if leaf in ("", ".", ".."):
        return ""
    return leaf


def _sanitize_suffix(raw: str | None) -> str:
    """Sanitize a user-supplied filename suffix appended before extension."""
    text = str(raw or "").strip()
    if not text:
        return ""
    cleaned = _UNSAFE_NAME_CHARS_RE.sub("_", text).rstrip(" .")
    return cleaned


def _resolve_export_stem(
    base_stem: str,
    *,
    custom_filename: str = "",
    filename_suffix: str = "",
) -> tuple[str, bool]:
    """Return ``(effective_stem, was_customized)`` from custom filename or suffix."""
    custom_stem = _sanitize_custom_stem(custom_filename)
    if custom_stem:
        return custom_stem, True
    suffix = _sanitize_suffix(filename_suffix)
    if suffix:
        return f"{base_stem}{suffix}", True
    return base_stem, False


def apply_marker_edits(
    markers: list[dict[str, Any]],
    *,
    rename_rules: list[dict[str, Any]] | tuple[Any, ...] = (),
    remove_labels: list[str] | tuple[str, ...] = (),
    remove_match_case: bool = True,
    per_file_edit: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Purely apply per-file instance edits and bulk rename/remove rules to *markers*.

    Precedence per marker:
    1. ``per_file_edit.deleted_ids`` deletes the instance.
    2. ``per_file_edit.renamed_ids`` renames the instance (bypassing bulk rules).
    3. Bulk ``remove_labels`` deletes matching non-segment markers.
    4. Bulk ``rename_rules`` applies single-pass ``old_label -> new_label``.
    """
    pfe = per_file_edit or {}
    deleted_ids = {str(mid) for mid in (pfe.get("deleted_ids") or [])}
    raw_renamed_ids = pfe.get("renamed_ids") or {}
    renamed_ids: dict[str, dict[str, str]] = {}
    if isinstance(raw_renamed_ids, dict):
        for mid, val in raw_renamed_ids.items():
            if isinstance(val, dict):
                new_d = str(val.get("description") or "").strip()
                new_t = str(val.get("type") or "").strip()
                if new_d:
                    renamed_ids[str(mid)] = {"description": new_d, "type": new_t}
            else:
                new_d = str(val or "").strip()
                if new_d:
                    renamed_ids[str(mid)] = {"description": new_d, "type": ""}

    rename_map: dict[str, str] = {}
    for rule in rename_rules or ():
        if isinstance(rule, dict):
            old_lbl = str(rule.get("old") or rule.get("old_label") or "").strip()
            new_lbl = str(rule.get("new") or rule.get("new_label") or "").strip()
        elif isinstance(rule, (tuple, list)) and len(rule) >= 2:
            old_lbl = str(rule[0] or "").strip()
            new_lbl = str(rule[1] or "").strip()
        else:
            continue
        if old_lbl and new_lbl:
            rename_map[old_lbl] = new_lbl

    clean_remove = [str(lbl).strip() for lbl in (remove_labels or ()) if str(lbl).strip()]
    remove_exact = set(clean_remove)
    remove_lower = {lbl.lower() for lbl in clean_remove}

    out: list[dict[str, Any]] = []
    original_count = 0
    renamed_count = 0
    removed_count = 0

    for m in markers:
        mid = str(m.get("id") or "")
        m_copy = dict(m)
        m_copy["extra"] = dict(m.get("extra") or {})
        is_empty_seg = bool(m_copy.get("is_segment")) and not str(m_copy.get("description") or "").strip()
        if not is_empty_seg:
            original_count += 1

        if mid in deleted_ids:
            if not is_empty_seg:
                removed_count += 1
            continue

        if mid in renamed_ids:
            spec = renamed_ids[mid]
            old_desc = str(m_copy.get("description") or "")
            old_type = str(m_copy.get("type") or "")
            new_desc = spec["description"]
            new_type = spec["type"] or old_type
            m_copy["description"] = new_desc
            m_copy["type"] = new_type
            m_copy["is_sleep_stage"] = is_sleep_stage_marker(
                new_type,
                new_desc,
                m_copy.get("duration_sec"),
            )
            if new_desc != old_desc or new_type != old_type:
                renamed_count += 1
            out.append(m_copy)
            continue

        if is_empty_seg:
            out.append(m_copy)
            continue

        desc = str(m_copy.get("description") or "").strip()
        should_remove = (desc in remove_exact) if remove_match_case else (desc.lower() in remove_lower)
        if should_remove:
            removed_count += 1
            continue

        if desc in rename_map and rename_map[desc] != desc:
            new_desc = rename_map[desc]
            m_copy["description"] = new_desc
            m_copy["is_sleep_stage"] = is_sleep_stage_marker(
                str(m_copy.get("type") or ""),
                new_desc,
                m_copy.get("duration_sec"),
            )
            renamed_count += 1

        out.append(m_copy)

    final_count = sum(
        1 for m in out if not (bool(m.get("is_segment")) and not str(m.get("description") or "").strip())
    )
    stats = {
        "original_count": original_count,
        "final_count": final_count,
        "renamed_count": renamed_count,
        "removed_count": removed_count,
    }
    return out, stats


def plan_file_export(
    entry: dict[str, Any],
    output_dir: str | Path,
    export_format: str = "same_as_input",
    brainvision_mode: str = "vmrk_only",
    *,
    custom_filename: str = "",
    filename_suffix: str = "",
) -> dict[str, Any]:
    """Compute target format, output path(s), and compatibility status for *entry*."""
    out_root = normalize_user_path(output_dir, ".") if isinstance(output_dir, str) else Path(output_dir)
    req_fmt = _normalize_export_format(export_format)
    in_fmt = str(entry.get("format") or "").lower()
    in_kind = str(entry.get("kind") or "")
    bv_mode = "full_copy" if str(brainvision_mode or "").strip().lower() == "full_copy" else "vmrk_only"

    target_fmt = in_fmt if req_fmt == "same_as_input" else req_fmt
    if target_fmt == "vhdr":
        target_fmt = "brainvision"

    rel_parent = Path(str(entry.get("rel_path") or entry["filename"])).parent
    out_subdir = out_root if rel_parent == Path(".") else (out_root / rel_parent)
    base_stem = _clean_export_stem(entry)
    eff_stem, has_custom_name = _resolve_export_stem(
        base_stem,
        custom_filename=custom_filename,
        filename_suffix=filename_suffix,
    )

    # Compatibility checks
    if target_fmt in _EEG_EXPORT_FORMATS and in_kind != "eeg":
        return {
            "compatible": False,
            "reason": f"Cannot convert standalone marker file '{entry['filename']}' to EEG format '{target_fmt}'.",
            "target_format": target_fmt,
            "brainvision_mode": bv_mode,
            "output_paths": [],
            "primary_output": None,
        }

    if target_fmt == "gdf":
        return {
            "compatible": False,
            "reason": "Writing .gdf waveforms is not supported by MNE; convert to .edf, .fif, BrainVision, or a marker format.",
            "target_format": target_fmt,
            "brainvision_mode": bv_mode,
            "output_paths": [],
            "primary_output": None,
        }

    if target_fmt == "set" and not _has_eeglabio():
        return {
            "compatible": False,
            "reason": "Writing EEGLAB .set files requires 'eeglabio'; convert to .fif, .edf, BrainVision, or a marker format.",
            "target_format": target_fmt,
            "brainvision_mode": bv_mode,
            "output_paths": [],
            "primary_output": None,
        }

    if target_fmt == "brainvision":
        if in_fmt == "vhdr" and bv_mode == "vmrk_only":
            vmrk_name = f"{eff_stem}.vmrk" if has_custom_name else (entry.get("paired_vmrk_name") or f"{eff_stem}.vmrk")
            vmrk_out = out_subdir / vmrk_name
            return {
                "compatible": True,
                "reason": None,
                "target_format": "vmrk_only",
                "brainvision_mode": "vmrk_only",
                "output_paths": [vmrk_out],
                "primary_output": vmrk_out,
                "out_subdir": out_subdir,
                "stem": eff_stem,
            }
        if in_fmt == "vhdr" and bv_mode == "full_copy":
            paired_eeg = entry.get("paired_eeg_path")
            if not paired_eeg or not Path(paired_eeg).is_file():
                return {
                    "compatible": False,
                    "reason": f"Missing paired .eeg binary data file for '{entry['filename']}'; use Marker file only (.vmrk).",
                    "target_format": "brainvision_full_copy",
                    "brainvision_mode": "full_copy",
                    "output_paths": [],
                    "primary_output": None,
                }
            if has_custom_name:
                vhdr_out = out_subdir / f"{eff_stem}.vhdr"
                vmrk_out = out_subdir / f"{eff_stem}.vmrk"
                eeg_ext = Path(paired_eeg).suffix or ".eeg"
                eeg_out = out_subdir / f"{eff_stem}{eeg_ext}"
            else:
                vhdr_out = out_subdir / entry["filename"]
                vmrk_name = entry.get("paired_vmrk_name") or f"{eff_stem}.vmrk"
                vmrk_out = out_subdir / vmrk_name
                eeg_name = Path(paired_eeg).name
                eeg_out = out_subdir / eeg_name
            return {
                "compatible": True,
                "reason": None,
                "target_format": "brainvision_full_copy",
                "brainvision_mode": "full_copy",
                "output_paths": [vhdr_out, vmrk_out, eeg_out],
                "primary_output": vhdr_out,
                "vhdr_out": vhdr_out,
                "vmrk_out": vmrk_out,
                "eeg_out": eeg_out,
                "out_subdir": out_subdir,
                "stem": eff_stem,
            }

        # Cross-format conversion to BrainVision (.vhdr + .vmrk + .eeg)
        vhdr_out = out_subdir / f"{eff_stem}.vhdr"
        vmrk_out = out_subdir / f"{eff_stem}.vmrk"
        eeg_out = out_subdir / f"{eff_stem}.eeg"
        return {
            "compatible": True,
            "reason": None,
            "target_format": "brainvision_convert",
            "brainvision_mode": bv_mode,
            "output_paths": [vhdr_out, vmrk_out, eeg_out],
            "primary_output": vhdr_out,
            "vhdr_out": vhdr_out,
            "vmrk_out": vmrk_out,
            "eeg_out": eeg_out,
            "out_subdir": out_subdir,
            "stem": eff_stem,
        }

    if target_fmt == "vmrk":
        out_path = out_subdir / (
            entry["filename"] if (req_fmt == "same_as_input" and in_fmt == "vmrk" and not has_custom_name) else f"{eff_stem}.vmrk"
        )
    elif target_fmt == "markers":
        out_path = out_subdir / (
            entry["filename"] if (req_fmt == "same_as_input" and in_fmt == "markers" and not has_custom_name) else f"{eff_stem}.Markers"
        )
    elif target_fmt == "bids_tsv":
        out_path = out_subdir / (
            entry["filename"] if (req_fmt == "same_as_input" and in_fmt == "bids_tsv" and not has_custom_name) else f"{eff_stem}_events.tsv"
        )
    elif target_fmt == "mne_csv":
        out_path = out_subdir / (
            entry["filename"] if (req_fmt == "same_as_input" and in_fmt == "mne_csv" and not has_custom_name) else f"{eff_stem}_annotations.csv"
        )
    elif target_fmt in ("edf", "bdf", "fif", "set"):
        ext = ".fif.gz" if (req_fmt == "same_as_input" and entry["filename"].lower().endswith(".fif.gz")) else f".{target_fmt}"
        out_path = out_subdir / f"{eff_stem}{ext}"
    else:
        return {
            "compatible": False,
            "reason": f"Unsupported export format: {target_fmt}",
            "target_format": target_fmt,
            "brainvision_mode": bv_mode,
            "output_paths": [],
            "primary_output": None,
        }

    return {
        "compatible": True,
        "reason": None,
        "target_format": target_fmt,
        "brainvision_mode": bv_mode,
        "output_paths": [out_path],
        "primary_output": out_path,
        "out_subdir": out_subdir,
        "stem": eff_stem,
    }


def validate_export_safety(
    input_dir: str | Path,
    output_dir: str | Path,
    target_entries: list[dict[str, Any]],
    all_source_entries: list[dict[str, Any]],
    *,
    export_format: str = "same_as_input",
    brainvision_mode: str = "vmrk_only",
    custom_filename: str = "",
    filename_suffix: str = "",
) -> dict[str, Any]:
    """Enforce read-only source protection and check writability & collisions in ``output_dir``."""
    in_dir_path = normalize_user_path(input_dir, ".") if isinstance(input_dir, str) else Path(input_dir)
    out_dir_path = normalize_user_path(output_dir, "") if isinstance(output_dir, str) else Path(output_dir)

    if not str(output_dir or "").strip():
        return {
            "output_dir": "",
            "safe_subfolder": str(in_dir_path / "onera_exports"),
            "blocked": True,
            "block_reason": "Select a separate output folder before exporting.",
            "writable": False,
            "write_error": "Output folder path is empty.",
            "same_as_input": False,
            "existing_files": [],
            "source_file_collisions": [],
            "incompatible_files": [],
            "exportable_count": 0,
            "target_files": [],
            "needs_confirmation": False,
            "severity": "danger",
        }

    norm_in = normalize_comparable_path(in_dir_path)
    norm_out = normalize_comparable_path(out_dir_path)
    same_as_input = bool(norm_in and norm_out == norm_in)
    safe_subfolder = str(in_dir_path / "onera_exports") if same_as_input else str(out_dir_path / "onera_exports")

    # Collect all canonical source file paths to prevent any accidental overwrite.
    source_norm_paths: set[str] = set()
    for src in all_source_entries:
        for key in ("path", "paired_vmrk_path", "paired_eeg_path"):
            val = src.get(key)
            if val:
                source_norm_paths.add(normalize_comparable_path(val))

    plans: list[tuple[dict[str, Any], dict[str, Any]]] = []
    incompatible_files: list[dict[str, str]] = []
    target_files: list[str] = []
    existing_files: list[str] = []
    source_file_collisions: list[str] = []
    same_parent_collision = False

    eff_custom = custom_filename if len(target_entries) == 1 else ""
    eff_suffix = "" if len(target_entries) == 1 else filename_suffix
    for entry in target_entries:
        plan = plan_file_export(
            entry,
            out_dir_path,
            export_format,
            brainvision_mode=brainvision_mode,
            custom_filename=eff_custom,
            filename_suffix=eff_suffix,
        )
        plans.append((entry, plan))
        if not plan["compatible"]:
            incompatible_files.append({
                "file_id": str(entry["file_id"]),
                "filename": str(entry["filename"]),
                "reason": str(plan["reason"] or "Incompatible export format"),
            })
            continue
        src_parent_norm = normalize_comparable_path(Path(entry["path"]).parent)
        for out_p in plan["output_paths"]:
            try:
                rel_out = out_p.relative_to(out_dir_path).as_posix()
            except ValueError:
                rel_out = out_p.name
            target_files.append(rel_out)
            out_norm = normalize_comparable_path(out_p)
            out_parent_norm = normalize_comparable_path(out_p.parent)
            if out_parent_norm == src_parent_norm:
                same_parent_collision = True
            if out_norm in source_norm_paths:
                source_file_collisions.append(rel_out)
                existing_files.append(rel_out)
            elif out_p.exists():
                existing_files.append(rel_out)

    blocked = bool(same_as_input or source_file_collisions or same_parent_collision)
    block_reason: str | None = None
    if same_as_input:
        block_reason = (
            "Read-only source protection: Output folder cannot be the same as the input folder. "
            "Choose a separate folder (e.g. an 'onera_exports' subfolder)."
        )
    elif source_file_collisions or same_parent_collision:
        block_reason = (
            "Read-only source protection: Export destination overlaps an input recording folder or source file. "
            "Choose a separate output folder."
        )

    writable, write_error = check_dir_writable(out_dir_path, create=False)
    exportable_count = sum(1 for _, p in plans if p["compatible"])
    needs_confirmation = bool((not blocked) and existing_files)
    severity = "danger" if blocked else ("warn" if existing_files else "ok")

    return {
        "output_dir": str(out_dir_path),
        "safe_subfolder": safe_subfolder,
        "blocked": blocked,
        "block_reason": block_reason,
        "writable": writable,
        "write_error": write_error,
        "same_as_input": same_as_input,
        "existing_files": existing_files,
        "source_file_collisions": source_file_collisions,
        "incompatible_files": incompatible_files,
        "exportable_count": exportable_count,
        "target_files": target_files,
        "needs_confirmation": needs_confirmation,
        "severity": severity,
    }


def _escape_bv_field(text: object) -> str:
    """Escape literal commas as ``\\1`` for BrainVision ``.vmrk`` fields."""
    return str(text or "").replace("\r", " ").replace("\n", " ").strip().replace(",", r"\1")


def _resolve_marker_samples(
    marker: dict[str, Any],
    eff_sfreq: float,
    *,
    force_sfreq: bool = False,
) -> tuple[int, int]:
    """Return 1-based ``(position_samples, length_samples)`` at *eff_sfreq*."""
    pos_raw = marker.get("position_samples")
    len_raw = marker.get("length_samples")
    if not force_sfreq and pos_raw is not None:
        pos = max(1, int(pos_raw))
        length = max(1, int(len_raw)) if len_raw is not None else 1
        return pos, length

    onset = float(marker.get("onset_sec") or 0.0)
    dur = float(marker.get("duration_sec") or 0.0)
    pos = max(1, int(round(onset * eff_sfreq)) + 1)
    length = 1 if dur <= 0.0 else max(1, int(round(dur * eff_sfreq)))
    return pos, length


def serialize_vmrk(
    markers: list[dict[str, Any]],
    *,
    sfreq: float | None,
    data_file: str,
    start_time_iso: str | None = None,
    default_sfreq: float = 500.0,
) -> str:
    """Serialize *markers* into BrainVision v1.0 ``.vmrk`` text."""
    eff_sf = float(sfreq) if (sfreq is not None and float(sfreq) > 0) else float(default_sfreq)
    fs_disp = int(round(eff_sf)) if abs(eff_sf - round(eff_sf)) < 1e-6 else eff_sf
    interval_ms = 1000.0 / eff_sf

    seg_date = ""
    dt = _parse_iso_datetime(start_time_iso)
    if dt is not None:
        seg_date = dt.strftime("%Y%m%d%H%M%S000000")

    records: list[tuple[int, int, str]] = []
    has_seg = False
    for m in markers:
        mtype = str(m.get("type") or "Event").strip() or "Event"
        desc = str(m.get("description") or "").strip()
        is_seg = "new segment" in mtype.lower()
        if is_seg:
            has_seg = True
        pos, length = _resolve_marker_samples(m, eff_sf)
        chan_raw = str(m.get("channel") or "0").strip()
        ch_num = chan_raw if chan_raw.isdigit() else "0"
        date_val = str(m.get("date") or "").strip()
        if is_seg and not date_val and seg_date:
            date_val = seg_date
        dt_suffix = f",{date_val}" if (is_seg and date_val) else ""
        prio = 0 if is_seg else 1
        line = f"{_escape_bv_field(mtype)},{_escape_bv_field(desc)},{pos},{length},{ch_num}{dt_suffix}"
        records.append((pos, prio, line))

    if not has_seg:
        dt_suffix = f",{seg_date}" if seg_date else ""
        records.append((1, 0, f"New Segment,,1,1,0{dt_suffix}"))

    records.sort(key=lambda r: (r[0], r[1]))
    data_ref = Path(str(data_file or "recording.eeg")).name
    if data_ref.lower().endswith(".vhdr"):
        data_ref = f"{data_ref[:-5]}.eeg"

    header = [
        "Brain Vision Data Exchange Marker File Version 1.0",
        f"; Sampling rate: {fs_disp} Hz, SamplingInterval: {interval_ms:g} ms",
        "",
        "[Common Infos]",
        "Codepage=UTF-8",
        f"DataFile={data_ref}",
        "",
        "[Marker Infos]",
        "; Each entry: Mk<Marker number>=<Type>,<Description>,<Position in data points>,",
        "; <Size in data points>, <Channel number (0 = marker is related to all channels)>",
    ]
    mk_lines = [f"Mk{idx}={rec[2]}" for idx, rec in enumerate(records, 1)]
    return "\n".join(header + mk_lines) + "\n"


def serialize_markers(
    markers: list[dict[str, Any]],
    *,
    sfreq: float | None,
    default_sfreq: float = 500.0,
) -> str:
    """Serialize *markers* into BrainVision Analyzer ``.Markers`` text."""
    eff_sf = float(sfreq) if (sfreq is not None and float(sfreq) > 0) else float(default_sfreq)
    fs_disp = int(round(eff_sf)) if abs(eff_sf - round(eff_sf)) < 1e-6 else eff_sf
    interval_ms = 1000.0 / eff_sf

    records: list[tuple[int, int, str]] = []
    for m in markers:
        mtype = str(m.get("type") or "Event").strip().replace(",", ";") or "Event"
        desc = str(m.get("description") or "").strip().replace(",", ";")
        pos, length = _resolve_marker_samples(m, eff_sf)
        chan = str(m.get("channel") or "All").strip().replace(",", ";") or "All"
        prio = 0 if "new segment" in mtype.lower() else 1
        records.append((pos, prio, f"{mtype}, {desc}, {pos}, {length}, {chan}"))

    if not any(r[1] == 0 for r in records):
        records.append((1, 0, "New Segment, , 1, 1, All"))

    records.sort(key=lambda r: (r[0], r[1]))
    header = [
        f"Sampling rate: {fs_disp} Hz, SamplingInterval: {interval_ms:g} ms",
        "Type, Description, Position, Length, Channel",
    ]
    return "\n".join(header + [r[2] for r in records]) + "\n"


def serialize_bids_tsv(
    markers: list[dict[str, Any]],
    *,
    sfreq: float | None = None,
    extra_columns: list[str] | tuple[str, ...] = (),
) -> str:
    """Serialize *markers* into BIDS ``*_events.tsv`` text."""
    eff_sf = float(sfreq) if (sfreq is not None and float(sfreq) > 0) else None
    seen_extra: list[str] = []
    seen_low = {"onset", "duration", "trial_type"}
    for col in extra_columns or ():
        c_clean = str(col).strip()
        if c_clean and c_clean.lower() not in seen_low:
            seen_low.add(c_clean.lower())
            seen_extra.append(c_clean)

    rows: list[tuple[float, list[str]]] = []
    for m in markers:
        if m.get("is_segment") and not str(m.get("description") or "").strip():
            continue
        desc = str(m.get("description") or "").strip()
        if not desc:
            continue
        onset = m.get("onset_sec")
        if onset is None:
            pos = m.get("position_samples")
            if pos is not None and eff_sf is not None:
                onset = max(0.0, (float(pos) - 1.0) / eff_sf)
            else:
                raise ValueError(
                    "Cannot convert sample-indexed markers to BIDS *_events.tsv without a known sampling rate (Hz)."
                )
        dur = m.get("duration_sec")
        if dur is None:
            length = m.get("length_samples")
            if length is not None and eff_sf is not None:
                dur = 0.0 if int(length) <= 1 else float(length) / eff_sf
            else:
                dur = 0.0
        extra_map = m.get("extra") or {}
        row_cells = [
            f"{float(onset):.6f}".rstrip("0").rstrip(".") if "." in f"{float(onset):.6f}" else f"{float(onset):.6f}",
            f"{float(dur):.6f}".rstrip("0").rstrip(".") if "." in f"{float(dur):.6f}" else f"{float(dur):.6f}",
            desc.replace("\t", " ").replace("\r", " ").replace("\n", " "),
        ]
        # Keep stable 3-decimal formatting when clean, or up to 6 decimals when sub-ms.
        row_cells[0] = f"{float(onset):.6f}".rstrip("0").rstrip(".") or "0"
        if "." not in row_cells[0]:
            row_cells[0] += ".0"
        row_cells[1] = f"{float(dur):.6f}".rstrip("0").rstrip(".") or "0"
        if "." not in row_cells[1]:
            row_cells[1] += ".0"
        for col in seen_extra:
            val = str(extra_map.get(col, "n/a") or "n/a").replace("\t", " ").replace("\r", " ").replace("\n", " ")
            row_cells.append(val)
        rows.append((float(onset), row_cells))

    rows.sort(key=lambda r: r[0])
    buf = io.StringIO()
    writer = csv.writer(buf, delimiter="\t", lineterminator="\n")
    writer.writerow(["onset", "duration", "trial_type", *seen_extra])
    for _, cells in rows:
        writer.writerow(cells)
    return buf.getvalue()


def _build_mne_annotations(
    markers: list[dict[str, Any]],
    *,
    sfreq: float | None = None,
    orig_time: datetime.datetime | None = None,
    first_time: float = 0.0,
) -> mne.Annotations:
    """Build an ``mne.Annotations`` instance from normalized marker dicts."""
    eff_sf = float(sfreq) if (sfreq is not None and float(sfreq) > 0) else None
    onsets: list[float] = []
    durations: list[float] = []
    descriptions: list[str] = []

    for m in markers:
        if m.get("is_segment") and not str(m.get("description") or "").strip():
            continue
        desc = str(m.get("description") or "").strip()
        if not desc:
            continue
        onset = m.get("onset_sec")
        if onset is None:
            pos = m.get("position_samples")
            if pos is not None and eff_sf is not None:
                onset = max(0.0, (float(pos) - 1.0) / eff_sf)
            else:
                raise ValueError("Cannot build MNE annotations from sample-only markers without a sampling rate.")
        dur = m.get("duration_sec")
        if dur is None:
            length = m.get("length_samples")
            if length is not None and eff_sf is not None:
                dur = 0.0 if int(length) <= 1 else float(length) / eff_sf
            else:
                dur = 0.0
        onsets.append(float(onset) + float(first_time or 0.0))
        durations.append(max(0.0, float(dur)))
        descriptions.append(desc)

    if orig_time is not None and getattr(orig_time, "tzinfo", None) is None:
        orig_time = orig_time.replace(tzinfo=datetime.timezone.utc)

    return mne.Annotations(
        onset=onsets,
        duration=durations,
        description=descriptions,
        orig_time=orig_time,
    )


def serialize_mne_csv(
    markers: list[dict[str, Any]],
    *,
    sfreq: float | None = None,
    start_time_iso: str | None = None,
) -> str:
    """Serialize *markers* into MNE ``*_annotations.csv`` text."""
    orig_dt = _parse_iso_datetime(start_time_iso)
    ann = _build_mne_annotations(markers, sfreq=sfreq, orig_time=orig_dt, first_time=0.0)
    if len(ann) == 0:
        return "onset,duration,description\n"
    return ann.to_data_frame().to_csv(index=False, lineterminator="\n")


def _rewrite_vhdr_text(vhdr_path: Path, data_filename: str, marker_filename: str) -> str:
    """Rewrite ``DataFile=`` and ``MarkerFile=`` in a ``.vhdr`` file to target basenames."""
    raw_text = vhdr_path.read_text(encoding="utf-8", errors="ignore")
    out_lines: list[str] = []
    saw_data = False
    saw_marker = False
    for line in raw_text.splitlines():
        stripped = line.strip()
        low = stripped.lower()
        if low.startswith("datafile="):
            out_lines.append(f"DataFile={data_filename}")
            saw_data = True
        elif low.startswith("markerfile="):
            out_lines.append(f"MarkerFile={marker_filename}")
            saw_marker = True
        else:
            out_lines.append(line)
    if not saw_data or not saw_marker:
        # Insert missing keys right after [Common Infos] if absent.
        patched: list[str] = []
        inserted = False
        for line in out_lines:
            patched.append(line)
            if not inserted and line.strip().lower() == "[common infos]":
                if not saw_data:
                    patched.append(f"DataFile={data_filename}")
                if not saw_marker:
                    patched.append(f"MarkerFile={marker_filename}")
                inserted = True
        out_lines = patched
    return "\n".join(out_lines) + "\n"


def _copy_file_atomic(
    src_path: Path,
    dst_path: Path,
    *,
    cancel_event: threading.Event | None = None,
) -> Path:
    """Copy *src_path* to a sibling temp file of *dst_path*, returning the temp path."""
    tmp_path = dst_path.parent / f".{dst_path.name}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(src_path, "rb") as src_fh, open(tmp_path, "wb") as dst_fh:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    raise ExportCancelledError("Export cancelled.")
                chunk = src_fh.read(_COPY_CHUNK_BYTES)
                if not chunk:
                    break
                dst_fh.write(chunk)
        return tmp_path
    except ExportCancelledError:
        tmp_path.unlink(missing_ok=True)
        raise
    except OSError as exc:
        tmp_path.unlink(missing_ok=True)
        raise PermissionError(format_write_error(exc, dst_path)) from exc
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def _check_cancel(cancel_event: threading.Event | None) -> None:
    """Raise ``ExportCancelledError`` when *cancel_event* is set."""
    if cancel_event is not None and cancel_event.is_set():
        raise ExportCancelledError("Export cancelled.")


def export_single_file(
    entry: dict[str, Any],
    edited_markers: list[dict[str, Any]],
    plan: dict[str, Any],
    *,
    fallback_sfreq: float = 500.0,
    cancel_event: threading.Event | None = None,
) -> list[str]:
    """Write edited markers (and waveforms when requested) atomically to planned output path(s).

    Returns list of written file path strings.
    """
    if not plan.get("compatible"):
        raise ValueError(str(plan.get("reason") or "Incompatible export format."))

    _check_cancel(cancel_event)
    target_fmt = str(plan["target_format"])
    out_subdir = Path(plan["out_subdir"])
    try:
        out_subdir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise PermissionError(format_write_error(exc, out_subdir)) from exc

    sfreq = entry.get("sfreq")
    start_iso = entry.get("start_time_iso")

    if target_fmt in ("vmrk", "vmrk_only"):
        dst = Path(plan["primary_output"])
        data_ref = (
            entry.get("paired_eeg_name")
            or entry.get("vmrk_data_file")
            or f"{plan['stem']}.eeg"
        )
        text = serialize_vmrk(
            edited_markers,
            sfreq=sfreq,
            data_file=str(data_ref),
            start_time_iso=start_iso,
            default_sfreq=fallback_sfreq,
        )
        _check_cancel(cancel_event)
        atomic_write_text(dst, text, encoding="utf-8", newline="")
        return [str(dst)]

    if target_fmt == "markers":
        dst = Path(plan["primary_output"])
        text = serialize_markers(edited_markers, sfreq=sfreq, default_sfreq=fallback_sfreq)
        _check_cancel(cancel_event)
        atomic_write_text(dst, text, encoding="utf-8", newline="")
        return [str(dst)]

    if target_fmt == "bids_tsv":
        dst = Path(plan["primary_output"])
        text = serialize_bids_tsv(
            edited_markers,
            sfreq=sfreq,
            extra_columns=entry.get("extra_columns") or (),
        )
        _check_cancel(cancel_event)
        atomic_write_text(dst, text, encoding="utf-8", newline="")
        return [str(dst)]

    if target_fmt == "mne_csv":
        dst = Path(plan["primary_output"])
        text = serialize_mne_csv(edited_markers, sfreq=sfreq, start_time_iso=start_iso)
        _check_cancel(cancel_event)
        atomic_write_text(dst, text, encoding="utf-8", newline="")
        return [str(dst)]

    if target_fmt == "brainvision_full_copy":
        src_vhdr = Path(entry["path"])
        src_eeg = Path(entry["paired_eeg_path"])
        vhdr_out = Path(plan["vhdr_out"])
        vmrk_out = Path(plan["vmrk_out"])
        eeg_out = Path(plan["eeg_out"])

        tmp_eeg: Path | None = None
        tmp_vhdr: Path | None = None
        tmp_vmrk: Path | None = None
        try:
            tmp_eeg = _copy_file_atomic(src_eeg, eeg_out, cancel_event=cancel_event)
            vhdr_text = _rewrite_vhdr_text(src_vhdr, eeg_out.name, vmrk_out.name)
            vmrk_text = serialize_vmrk(
                edited_markers,
                sfreq=sfreq,
                data_file=eeg_out.name,
                start_time_iso=start_iso,
                default_sfreq=fallback_sfreq,
            )
            _check_cancel(cancel_event)

            tmp_vhdr = vhdr_out.parent / f".{vhdr_out.name}.{uuid.uuid4().hex[:8]}.tmp"
            tmp_vmrk = vmrk_out.parent / f".{vmrk_out.name}.{uuid.uuid4().hex[:8]}.tmp"
            with open(tmp_vhdr, "w", encoding="utf-8", newline="") as fh:
                fh.write(vhdr_text)
            with open(tmp_vmrk, "w", encoding="utf-8", newline="") as fh:
                fh.write(vmrk_text)
            _check_cancel(cancel_event)

            os.replace(tmp_eeg, eeg_out)
            tmp_eeg = None
            os.replace(tmp_vhdr, vhdr_out)
            tmp_vhdr = None
            os.replace(tmp_vmrk, vmrk_out)
            tmp_vmrk = None
            return [str(vhdr_out), str(vmrk_out), str(eeg_out)]
        except ExportCancelledError:
            raise
        except OSError as exc:
            raise PermissionError(format_write_error(exc, vhdr_out)) from exc
        finally:
            for tp in (tmp_eeg, tmp_vhdr, tmp_vmrk):
                if tp is not None:
                    tp.unlink(missing_ok=True)

    # Full EEG recording export / conversion via MNE
    src_path = Path(entry["path"])
    raw = read_raw_eeg(src_path, preload=True)
    try:
        _check_cancel(cancel_event)
        raw_sf = float(raw.info["sfreq"])
        orig_time = raw.info.get("meas_date")
        first_t = float(getattr(raw, "first_time", 0.0) or 0.0)
        new_ann = _build_mne_annotations(
            edited_markers,
            sfreq=sfreq or raw_sf,
            orig_time=orig_time,
            first_time=first_t,
        )
        raw.set_annotations(new_ann)
        _check_cancel(cancel_event)

        if target_fmt in ("edf", "bdf", "set"):
            dst = Path(plan["primary_output"])
            ext = ".fif.gz" if dst.name.lower().endswith(".fif.gz") else dst.suffix
            tmp_path = dst.parent / f".onera_tmp_{uuid.uuid4().hex[:8]}{ext}"
            export_fmt = "eeglab" if target_fmt == "set" else target_fmt
            try:
                mne.export.export_raw(str(tmp_path), raw, fmt=export_fmt, overwrite=True, verbose="ERROR")
                _check_cancel(cancel_event)
                os.replace(tmp_path, dst)
                return [str(dst)]
            except ExportCancelledError:
                raise
            except OSError as exc:
                raise PermissionError(format_write_error(exc, dst)) from exc
            finally:
                tmp_path.unlink(missing_ok=True)

        if target_fmt == "fif":
            dst = Path(plan["primary_output"])
            ext = ".fif.gz" if dst.name.lower().endswith(".fif.gz") else ".fif"
            tmp_path = dst.parent / f".onera_tmp_{uuid.uuid4().hex[:8]}{ext}"
            try:
                raw.save(str(tmp_path), overwrite=True, verbose="ERROR")
                _check_cancel(cancel_event)
                os.replace(tmp_path, dst)
                return [str(dst)]
            except ExportCancelledError:
                raise
            except OSError as exc:
                raise PermissionError(format_write_error(exc, dst)) from exc
            finally:
                tmp_path.unlink(missing_ok=True)

        if target_fmt == "brainvision_convert":
            vhdr_out = Path(plan["vhdr_out"])
            vmrk_out = Path(plan["vmrk_out"])
            eeg_out = Path(plan["eeg_out"])
            tmp_dir = vhdr_out.parent / f".onera_bv_tmp_{uuid.uuid4().hex[:8]}"
            tmp_dir.mkdir(parents=True, exist_ok=True)
            try:
                tmp_vhdr = tmp_dir / vhdr_out.name
                tmp_vmrk = tmp_dir / vmrk_out.name
                tmp_eeg = tmp_dir / eeg_out.name
                mne.export.export_raw(str(tmp_vhdr), raw, fmt="brainvision", overwrite=True, verbose="ERROR")
                _check_cancel(cancel_event)
                vmrk_text = serialize_vmrk(
                    edited_markers,
                    sfreq=raw_sf,
                    data_file=eeg_out.name,
                    start_time_iso=start_iso,
                    default_sfreq=raw_sf,
                )
                with open(tmp_vmrk, "w", encoding="utf-8", newline="") as fh:
                    fh.write(vmrk_text)
                _check_cancel(cancel_event)
                os.replace(tmp_eeg, eeg_out)
                os.replace(tmp_vhdr, vhdr_out)
                os.replace(tmp_vmrk, vmrk_out)
                return [str(vhdr_out), str(vmrk_out), str(eeg_out)]
            except ExportCancelledError:
                raise
            except OSError as exc:
                raise PermissionError(format_write_error(exc, vhdr_out)) from exc
            finally:
                shutil.rmtree(tmp_dir, ignore_errors=True)

        raise ValueError(f"Unsupported export format: {target_fmt}")
    finally:
        if hasattr(raw, "close"):
            try:
                raw.close()
            except Exception:
                pass
