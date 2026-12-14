"""EEG/PSG I/O, marker/scoring parsing, signal processing, and multi-format export helpers.

Re-exports shared EEG primitives from ``onera_common.eeg_shared``, disables
Numba for MNE at import time, and provides SleepScorer-specific scoring upload
parsers, display bandpass/auto-scale preparation, and staging export writers.
"""

from __future__ import annotations

import csv
import datetime
from fractions import Fraction
import html as html_lib
import io
import json
import math
import os
from pathlib import Path
import re
import warnings

# Must precede `import mne` to avoid Numba JIT startup overhead and packaging issues.
os.environ.setdefault("MNE_USE_NUMBA", "false")

import mne
import numpy as np
import pandas as pd
from scipy import signal as scipy_signal
from sklearn.exceptions import InconsistentVersionWarning

mne.set_log_level("ERROR")
# Suppress benign scikit-learn version mismatch warnings when YASA unpickles its classifiers.
warnings.filterwarnings("ignore", category=InconsistentVersionWarning)

from onera_common.eeg_shared import (  # noqa: E402
    STAGE_ORDER,
    SUPPORTED_EEG_EXTS,
    _STAGE_ALIASES,
    _parse_stage_and_ma,
    classify_sleep_channels,
    detect_vhdr_metadata,
    extract_recording_events,
    format_hms,
    get_recording_stem,
    natural_sort_key,
    normalize_stage,
    parse_onera_session_json,
    parse_stage_and_ma,
    read_brainvision_markers,
    read_raw_eeg,
)

SCORING_FILE_EXTS = (".markers", ".vmrk", ".tsv", ".csv", ".txt")
AASM_STAGE_MAP = {
    "W": "W",
    "N1": "N1",
    "N2": "N2",
    "N3": "N3",
    "S4": "N3",
    "REM": "REM",
    "ART": "ART",
    "UNS": "?",
}
RK_STAGE_MAP = {
    "W": "W",
    "N1": "S1",
    "N2": "S2",
    "N3": "S3",
    "S4": "S4",
    "REM": "REM",
    "ART": "MT",
    "UNS": "?",
}
WAVE_PALETTE = {
    "eeg": "#2f63ab",
    "eog": "#268074",
    "emg": "#b54854",
    "ecg": "#6c52a8",
    "resp": "#2d8a68",
    "misc": "#475569",
}
MULTI_ELECTRODE_PRESETS = {
    "Central [C3, C4]": ["C3", "C4"],
    "Frontal-Central Pair [F3, C4]": ["F3", "C4"],
    "Frontal-Central Quad [F3, F4, C3, C4]": ["F3", "F4", "C3", "C4"],
}
_LEGACY_MULTI_ELECTRODE_PRESETS = {
    "Frontal-Central Quad [F3, F4, C3, C4] (Recommended)": ["F3", "F4", "C3", "C4"],
    "Central Pair [C3, C4] (Fast, YASA-Native)": ["C3", "C4"],
    "Full AASM 6-Channel [F3, F4, C3, C4, O1, O2]": ["F3", "F4", "C3", "C4", "O1", "O2"],
}
MAX_SMOOTH_PTS_PER_EP = 7680
SMOOTH_RESAMPLE_PTS = 6000
EMG_BINS_PER_EP = 1800


def map_stage_for_export(raw_stage: object, use_rk: bool) -> str:
    """Normalize ``raw_stage`` (stripping ``+MA``) and map into AASM or R&K export notation.

    AASM (``use_rk=False``) collapses ``S4 -> N3`` and keeps ``ART``; R&K
    (``use_rk=True``) maps ``N1..N3 -> S1..S3``, ``S4 -> S4``, ``ART -> MT``.
    Unknown or ``UNS`` stages map to ``"?"``.
    """
    s = re.sub(r"\s*\+\s*MA\s*$", "", str(raw_stage or "").strip(), flags=re.IGNORECASE).strip()
    canon = _STAGE_ALIASES.get(s.upper(), "UNS")
    if use_rk:
        return RK_STAGE_MAP.get(canon, "?")
    return AASM_STAGE_MAP.get(canon, "?")


def map_stage_to_int(raw_stage: object, use_rk: bool) -> int:
    """Map ``raw_stage`` to an integer code under AASM or R&K notation.

    Mapping: ``W=0, N1=1, N2=2, N3=3, S4=4 (R&K) | 3 (AASM), REM=5, ART=8``;
    ``UNS`` and unknown labels map to ``0`` (sharing ``0`` with ``W``).
    """
    s = re.sub(r"\s*\+\s*MA\s*$", "", str(raw_stage or "").strip(), flags=re.IGNORECASE).strip()
    canon = _STAGE_ALIASES.get(s.upper(), "UNS")
    if canon == "W":
        return 0
    if canon == "N1":
        return 1
    if canon == "N2":
        return 2
    if canon == "N3":
        return 3
    if canon == "S4":
        return 4 if use_rk else 3
    if canon == "REM":
        return 5
    if canon == "ART":
        return 8
    # UNS shares integer code 0 with W in 2-col .txt; .onera.json sidecars restore UNS/ART on reload.
    return 0


_RK_STATUS_STAGE_RE = re.compile(r"\b(N1|N2|N3|ART)\b")
_RK_STATUS_STAGE_MAP = {"N1": "S1", "N2": "S2", "N3": "S3", "ART": "MT"}
_AASM_STATUS_STAGE_RE = re.compile(r"\b(S1|S2|S3|S4|MT)\b")
_AASM_STATUS_STAGE_MAP = {"S1": "N1", "S2": "N2", "S3": "N3", "S4": "N3", "MT": "ART"}


def _sanitize_export_status(status: object, use_rk: bool) -> str:
    """Flatten whitespace for single-line table cells and format stage labels for AASM or R&K."""
    cleaned = str(status or "").replace("\t", " ").replace("\r", " ").replace("\n", " ").strip()
    if not cleaned:
        return cleaned
    if use_rk:
        return _RK_STATUS_STAGE_RE.sub(lambda m: _RK_STATUS_STAGE_MAP[m.group(1)], cleaned)
    return _AASM_STATUS_STAGE_RE.sub(lambda m: _AASM_STATUS_STAGE_MAP[m.group(1)], cleaned)


def scan_recordings(root_dir: str | Path) -> dict[str, Path]:
    """Recursively scan ``root_dir`` for EEG/PSG files, deduplicate, and sort naturally.

    Ignores hidden files/directories and annotation sidecars (``*-hypnogram.edf``,
    ``*-annot.fif[.gz]``). Deduplicates by ``(parent, stem)`` using precedence
    ``.vhdr > .edf > .bdf > .fif/.fif.gz > .set > .gdf``.

    Returns:
        Naturally sorted ``{relative_posix_or_filename: Path}`` mapping (``{}`` if missing).
    """
    ext_priority = {".vhdr": 0, ".edf": 1, ".bdf": 2, ".fif": 3, ".set": 4, ".gdf": 5}
    skip_annot_suffixes = (
        "-hypnogram.edf",
        "_hypnogram.edf",
        "-annot.fif",
        "_annot.fif",
        "-annot.fif.gz",
        "_annot.fif.gz",
    )
    root = Path(root_dir)
    if not root.exists():
        return {}

    def _rec_sort_key(p: Path) -> tuple[int, str]:
        low = p.name.lower()
        ext = ".fif" if low.endswith(".fif.gz") else p.suffix.lower()
        return (ext_priority.get(ext, 9), low)

    raw_candidates: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        for fn in filenames:
            if fn.startswith("."):
                continue
            low = fn.lower()
            if low.endswith(skip_annot_suffixes):
                continue
            fp = Path(dirpath) / fn
            if low.endswith(".fif.gz") or fp.suffix.lower() in SUPPORTED_EEG_EXTS:
                raw_candidates.append(fp)

    dedup: dict[tuple[str, str], Path] = {}
    for rf in sorted(raw_candidates, key=_rec_sort_key):
        dkey = (os.path.normcase(str(rf.parent)), get_recording_stem(rf).lower())
        dedup.setdefault(dkey, rf)

    catalog_items: list[tuple[str, Path]] = []
    for rp in dedup.values():
        try:
            rel = rp.relative_to(root)
            label = rp.name if rel.parent == Path(".") else rel.as_posix()
        except ValueError:
            label = rp.name
        catalog_items.append((label, rp))

    catalog_items.sort(key=lambda kv: (natural_sort_key(kv[0]), kv[0]))
    return dict(catalog_items)


def _assign_parsed_epoch(
    stages: list[str],
    ma_indices: set[int],
    ep_idx: int,
    st_canon: str | None,
    has_ma: bool,
    n_epochs: int,
) -> int:
    """Write ``st_canon`` and ``has_ma`` at 0-based ``ep_idx`` if in ``[0, n_epochs)``; return ``1`` if OOB else ``0``."""
    if not (0 <= ep_idx < n_epochs):
        return 1
    if st_canon is not None:
        stages[ep_idx] = st_canon
    if has_ma:
        ma_indices.add(ep_idx)
    else:
        ma_indices.discard(ep_idx)
    return 0


def _has_ma_flag(raw_val: object) -> bool:
    """Return ``True`` for case-insensitive truthy micro-arousal tokens (``1/TRUE/YES/MA/+MA``)."""
    return str(raw_val or "").strip().upper() in ("1", "TRUE", "YES", "MA", "+MA")


def _parse_tsv_scoring(
    text: str, stages: list[str], ma_indices: set[int], n_epochs: int
) -> tuple[int, int]:
    """Parse BIDS ``*_events.tsv`` stage rows into 0-based ``stages`` and ``ma_indices``.

    Skips ``status=="event"``, ``"n/a"``, short unprefixed events (``<15 s``), and
    bare numeric codes without ``status`` or 25–35 s duration. Rounds ``onset / 30.0``
    to 0-based epoch (sequential fallback) and returns ``(n_rows, n_oob)``.
    Raises ``ValueError`` if no valid stage rows exist.
    """
    n_rows = 0
    n_oob = 0
    reader = csv.DictReader(io.StringIO(text), delimiter="\t")
    field_map = {str(f).strip().lower(): f for f in (reader.fieldnames or [])}
    onset_col = field_map.get("onset")
    dur_col = field_map.get("duration")
    stage_col = field_map.get("trial_type") or field_map.get("description") or field_map.get("stage")
    ma_col = field_map.get("micro_arousal") or field_map.get("has_ma") or field_map.get("ma")
    status_col = field_map.get("status")
    assigned_explicit: set[int] = set()
    for row in reader:
        if status_col and str(row.get(status_col, "")).strip().lower() == "event":
            continue
        if not stage_col:
            continue
        raw_desc = str(row.get(stage_col, "") or "").strip()
        if not raw_desc or raw_desc.lower() == "n/a":
            continue
        st_canon, has_ma0 = _parse_stage_and_ma(raw_desc)
        if st_canon is None:
            continue
        dur_val: float | None = None
        if dur_col is not None:
            try:
                dur_cand = float(str(row.get(dur_col, "")).strip())
                if math.isfinite(dur_cand):
                    dur_val = dur_cand
            except Exception:
                dur_val = None
        # Guard against short stimulus/trigger events (e.g., "1"/"2" < 15s) masquerading as stage rows,
        # and prevent unprefixed non-30s events from overwriting explicit sleep-stage rows.
        has_prefix = raw_desc.lower().startswith("sleep stage")
        is_epoch_dur = dur_val is not None and 25.0 <= dur_val <= 35.0
        if not has_prefix and dur_val is not None and dur_val < 15.0:
            continue
        if not has_prefix and raw_desc.isdigit() and not status_col and not is_epoch_dur:
            continue
        ep_idx = n_rows
        if onset_col:
            try:
                ons_f = float(str(row.get(onset_col, "")).strip())
                if math.isfinite(ons_f):
                    ep_idx = int(round(ons_f / 30.0))
                else:
                    continue
            except Exception:
                pass
        if not has_prefix and not is_epoch_dur and ep_idx in assigned_explicit:
            continue
        if has_prefix or is_epoch_dur:
            assigned_explicit.add(ep_idx)
        n_rows += 1
        has_ma = bool(has_ma0 or (ma_col and _has_ma_flag(row.get(ma_col, ""))))
        n_oob += _assign_parsed_epoch(stages, ma_indices, ep_idx, st_canon, has_ma, n_epochs)
    if n_rows == 0:
        raise ValueError("No valid sleep stage rows found in the uploaded .tsv file.")
    return n_rows, n_oob


def _parse_csv_scoring(
    text: str,
    stages: list[str],
    ma_indices: set[int],
    n_epochs: int,
    meas_date: datetime.datetime | None = None,
) -> tuple[int, int]:
    """Parse Rich ``*_hypnogram.csv`` (1-based ``epoch``) or MNE ``*_annotations.csv`` (``onset`` [s/ISO]).

    Infers ``t0`` for ISO-8601 MNE timestamps (1970-01-01/02 when ``orig_time=None``,
    else ``meas_date``, else earliest timestamp) with UTC tz normalization.
    Returns ``(n_rows, n_oob)``; raises ``ValueError`` if no stage rows match.
    """
    n_rows = 0
    n_oob = 0
    reader = csv.DictReader(io.StringIO(text))
    field_map = {str(f).strip().lower(): f for f in (reader.fieldnames or [])}
    rows_list = list(reader)

    if "epoch" in field_map and ("stage" in field_map or "stage_int" in field_map):
        ep_col = field_map["epoch"]
        st_col = field_map.get("stage") or field_map.get("stage_int")
        ma_col = field_map.get("has_ma") or field_map.get("micro_arousal") or field_map.get("ma")
        for ri, row in enumerate(rows_list):
            st_canon, has_ma0 = _parse_stage_and_ma(row.get(st_col, ""))
            if st_canon is None:
                continue
            try:
                ep_idx = int(float(str(row.get(ep_col, ri + 1)).strip())) - 1
            except Exception:
                ep_idx = ri
            n_rows += 1
            has_ma = bool(has_ma0 or (ma_col and _has_ma_flag(row.get(ma_col, ""))))
            n_oob += _assign_parsed_epoch(stages, ma_indices, ep_idx, st_canon, has_ma, n_epochs)
    elif "onset" in field_map and ("description" in field_map or "trial_type" in field_map):
        on_col = field_map["onset"]
        dur_col = field_map.get("duration")
        desc_col = field_map.get("description") or field_map.get("trial_type")
        parsed_onsets: list[tuple[str, object]] = []
        for row in rows_list:
            raw_on = str(row.get(on_col, "")).strip()
            try:
                f_on = float(raw_on)
                parsed_onsets.append(("float", f_on) if math.isfinite(f_on) else ("none", 0.0))
            except Exception:
                try:
                    parsed_onsets.append(("ts", datetime.datetime.fromisoformat(raw_on.replace("Z", "+00:00"))))
                except Exception:
                    parsed_onsets.append(("none", 0.0))
        ts_vals = [v for k, v in parsed_onsets if k == "ts"]
        ts_has_tz = any(getattr(v, "tzinfo", None) is not None for v in ts_vals)
        if ts_has_tz:
            ts_vals = [
                v.replace(tzinfo=datetime.timezone.utc) if getattr(v, "tzinfo", None) is None else v  # type: ignore[union-attr]
                for v in ts_vals
            ]
            parsed_onsets = [
                (
                    okind,
                    (
                        oval.replace(tzinfo=datetime.timezone.utc)  # type: ignore[union-attr]
                        if okind == "ts" and getattr(oval, "tzinfo", None) is None
                        else oval
                    ),
                )
                for okind, oval in parsed_onsets
            ]
        min_ts = min(ts_vals) if ts_vals else None  # type: ignore[type-var]
        # MNE writes orig_time=None annotations relative to 1970-01-01 (rolling to Jan 2 overnight);
        # normalize naive vs aware datetimes to UTC to avoid subtraction TypeError.
        is_unix_epoch_orig = (
            min_ts is not None
            and min_ts.year == 1970  # type: ignore[union-attr]
            and min_ts.month == 1  # type: ignore[union-attr]
            and min_ts.day <= 2  # type: ignore[union-attr]
        )
        has_tz = ts_has_tz or (
            not is_unix_epoch_orig
            and meas_date is not None
            and getattr(meas_date, "tzinfo", None) is not None
        )
        if has_tz and not ts_has_tz:
            ts_vals = [
                v.replace(tzinfo=datetime.timezone.utc) if getattr(v, "tzinfo", None) is None else v  # type: ignore[union-attr]
                for v in ts_vals
            ]
            parsed_onsets = [
                (
                    okind,
                    (
                        oval.replace(tzinfo=datetime.timezone.utc)  # type: ignore[union-attr]
                        if okind == "ts" and getattr(oval, "tzinfo", None) is None
                        else oval
                    ),
                )
                for okind, oval in parsed_onsets
            ]
        t0 = None
        if is_unix_epoch_orig:
            t0 = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc if has_tz else None)
        elif meas_date is not None and ts_vals:
            t0 = (
                meas_date.replace(tzinfo=datetime.timezone.utc)
                if (has_tz and getattr(meas_date, "tzinfo", None) is None)
                else meas_date
            )
        elif ts_vals:
            t0 = min(ts_vals)  # type: ignore[type-var]

        assigned_explicit: set[int] = set()
        for row, (okind, oval) in zip(rows_list, parsed_onsets):
            raw_desc = str(row.get(desc_col, "") or "").strip()
            st_canon, has_ma = _parse_stage_and_ma(raw_desc)
            if st_canon is None or okind == "none":
                continue
            dur_val: float | None = None
            if dur_col is not None:
                try:
                    dur_val = float(str(row.get(dur_col, "")).strip())
                except Exception:
                    dur_val = None
            # Skip non-epoch (<15 s) unprefixed events and protect explicit stage rows from overwrite.
            has_prefix = raw_desc.lower().startswith("sleep stage")
            is_epoch_dur = dur_val is not None and 25.0 <= dur_val <= 35.0
            if not has_prefix and dur_val is not None and dur_val < 15.0:
                continue
            sec = float(oval) if okind == "float" else (oval - t0).total_seconds()  # type: ignore[operator]
            ep_idx = int(round(sec / 30.0))
            if not has_prefix and not is_epoch_dur and ep_idx in assigned_explicit:
                continue
            if has_prefix or is_epoch_dur:
                assigned_explicit.add(ep_idx)
            n_rows += 1
            n_oob += _assign_parsed_epoch(stages, ma_indices, ep_idx, st_canon, has_ma, n_epochs)
    if n_rows == 0:
        raise ValueError("No valid sleep stage rows found in the uploaded .csv file.")
    return n_rows, n_oob


def _detect_markers_fs(lines: list[str], default_fs: float) -> float:
    """Detect sampling rate (Hz) from ``.Markers`` (Hz / ms) or ``.vmrk`` (INI ``SamplingInterval=`` µs); fallback ``default_fs``."""
    for hl in lines[:30]:
        hls = hl.strip()
        m_hz = re.search(r"Sampling\s*rate\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*Hz", hls, re.IGNORECASE)
        if m_hz and float(m_hz.group(1)) > 0:
            return float(m_hz.group(1))
        m_ms = re.search(r"SamplingInterval\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*ms", hls, re.IGNORECASE)
        if m_ms and float(m_ms.group(1)) > 0:
            return 1000.0 / float(m_ms.group(1))
        # BrainVision INI SamplingInterval= is in microseconds, unlike .Markers comment SamplingInterval: (ms).
        if hls.startswith("SamplingInterval="):
            try:
                val_us = float(hls.split("=", 1)[1].strip())
                if val_us > 0:
                    return 1_000_000.0 / val_us
            except Exception:
                pass
    return float(default_fs)


def _parse_markers_scoring(
    lines: list[str], stages: list[str], ma_indices: set[int], n_epochs: int, default_fs: float
) -> tuple[int, int]:
    """Parse BrainVision ``.Markers`` or ``.vmrk`` ``Sleep Stage`` rows (``default_fs`` in Hz).

    Unescapes ``\\1`` commas, maps 1-indexed sample ``Position`` via
    ``round((pos - 1) / (30 * markers_fs))``, and returns ``(n_rows, n_oob)``.
    """
    n_rows = 0
    n_oob = 0
    markers_fs = _detect_markers_fs(lines, default_fs)
    for line in lines:
        ls = line.strip()
        if not ls or ls.startswith((";", "[")):
            continue
        if ls.startswith(("Sampling rate", "Brain Vision", "DataFile", "MarkerFile", "Codepage", "Type")):
            continue
        if re.match(r"^Mk\d+=", ls):
            ls = ls.split("=", 1)[1]
        # BrainVision encodes literal commas inside marker fields as \1.
        parts = [p.strip().replace(r"\1", ",") for p in ls.split(",")]
        if len(parts) < 4 or "sleep stage" not in parts[0].lower():
            continue
        try:
            pos = float(parts[2])
        except Exception:
            continue
        st_canon, has_ma = _parse_stage_and_ma(parts[1])
        if st_canon is None:
            continue
        n_rows += 1
        # BrainVision sample positions are 1-indexed.
        ep_idx = int(round((pos - 1.0) / (30.0 * markers_fs)))
        n_oob += _assign_parsed_epoch(stages, ma_indices, ep_idx, st_canon, has_ma, n_epochs)
    if n_rows == 0:
        raise ValueError("No 'Sleep Stage' entries found in the uploaded .Markers/.vmrk file.")
    return n_rows, n_oob


def _parse_txt_scoring(
    lines: list[str], stages: list[str], ma_indices: set[int], n_epochs: int
) -> tuple[int, int]:
    """Parse 1- or 2-column plain-text stages sequentially from epoch 0; returns ``(n_rows, n_oob)``."""
    n_rows = 0
    n_oob = 0
    row_idx = 0
    for line in lines:
        ls = line.strip()
        if not ls or ls.startswith(("#", ";", "//")):
            continue
        toks = [t for t in re.split(r"[\t,\s]+", ls) if t]
        if not toks:
            continue
        st_canon, has_ma0 = _parse_stage_and_ma(toks[0])
        if st_canon is None:
            continue
        has_ma = bool(has_ma0 or (len(toks) >= 2 and _has_ma_flag(toks[1])))
        n_rows += 1
        n_oob += _assign_parsed_epoch(stages, ma_indices, row_idx, st_canon, has_ma, n_epochs)
        row_idx += 1
    if n_rows == 0:
        raise ValueError("No valid sleep stage rows found in the uploaded .txt file.")
    return n_rows, n_oob


def parse_saved_scoring_file(
    filename: str,
    raw_bytes: bytes,
    n_epochs: int,
    default_fs: float,
    meas_date: datetime.datetime | None = None,
) -> tuple[list[str], set[int], dict[str, object]]:
    """Parse saved ``.Markers``/``.vmrk``, 1- or 2-column ``.txt``, BIDS ``*_events.tsv``, MNE ``*_annotations.csv``, or Rich ``*_hypnogram.csv``.

    Args:
        filename: Source filename used for format detection and metadata.
        raw_bytes: Raw UTF-8 (optional BOM) file bytes.
        n_epochs: Expected 30 s epoch count (unscored slots default to ``"UNS"``).
        default_fs: Fallback sampling rate (Hz) for marker files lacking rate headers.
        meas_date: Optional recording start timestamp for MNE ISO-8601 CSV onsets.

    Returns:
        Tuple ``(stages, ma_indices, meta)`` with 0-based ``stages``, ``ma_indices``,
        and summary ``meta`` (``filename``, ``format``, ``n_rows_found``, ``n_scored``,
        ``n_unscored``, ``n_ma``, ``warning``).
    """
    text = bytes(raw_bytes).decode("utf-8", errors="ignore").lstrip("\ufeff")
    fn = str(filename or "uploaded_file")
    fn_low = fn.lower()

    stages = ["UNS"] * int(n_epochs)
    ma_indices: set[int] = set()
    lines = text.splitlines()
    first_nonempty = next((ln.strip() for ln in lines if ln.strip()), "")
    first_low = first_nonempty.lower()
    text_low = text.lower()

    is_bids_tsv = fn_low.endswith(".tsv") or (
        "\t" in first_nonempty and "onset" in first_low and ("trial_type" in first_low or "description" in first_low)
    )
    is_csv_table = (not is_bids_tsv) and (
        fn_low.endswith(".csv")
        or (
            "," in first_nonempty
            and (
                ("epoch" in first_low and "stage" in first_low)
                or ("onset" in first_low and "description" in first_low)
            )
        )
    )
    is_markers = (not is_bids_tsv) and (not is_csv_table) and (
        fn_low.endswith((".markers", ".vmrk"))
        or "sleep stage" in text_low
        or "[marker infos]" in text_low
        or "type, description" in text_low
    )

    if is_bids_tsv:
        fmt = ".tsv"
        n_rows_found, n_out_of_range = _parse_tsv_scoring(text, stages, ma_indices, n_epochs)
    elif is_csv_table:
        fmt = ".csv"
        n_rows_found, n_out_of_range = _parse_csv_scoring(text, stages, ma_indices, n_epochs, meas_date=meas_date)
    elif is_markers:
        fmt = ".vmrk" if fn_low.endswith(".vmrk") else ".Markers"
        n_rows_found, n_out_of_range = _parse_markers_scoring(lines, stages, ma_indices, n_epochs, default_fs)
    else:
        fmt = ".txt"
        n_rows_found, n_out_of_range = _parse_txt_scoring(lines, stages, ma_indices, n_epochs)

    warns: list[str] = []
    if n_out_of_range > 0:
        warns.append(f"{n_out_of_range} epoch(s) exceeded the {n_epochs}-epoch recording length and were ignored")
    if fmt in (".txt", ".tsv", ".csv") and n_rows_found < n_epochs:
        warns.append(f"File had {n_rows_found}/{n_epochs} rows (remaining marked UNS)")

    n_scored = sum(1 for s in stages if s != "UNS")
    meta = {
        "filename": fn,
        "format": fmt,
        "n_rows_found": n_rows_found,
        "n_scored": n_scored,
        "n_unscored": int(n_epochs) - n_scored,
        "n_ma": len(ma_indices),
        "warning": "; ".join(warns),
    }
    return stages, ma_indices, meta


def parse_scoring_upload(
    filename: str,
    raw_bytes: bytes,
    n_epochs: int,
    fs_marker: float,
    output_dir: Path | None = None,
    eeg_path: Path | None = None,
    lookup_sidecar: bool = True,
    meas_date: datetime.datetime | None = None,
) -> tuple[list[str], set[int], dict[str, object], dict[str, object] | None, bool]:
    """Parse any supported scoring upload plus optional companion ``.onera.json`` sidecar.

    Handles direct ``.onera.json`` uploads (replaying ``manual_edits`` over
    ``final_stages``) and external staging formats (searching ``output_dir/.onera_sessions``
    then ``eeg_path.parent/.onera_sessions`` when ``lookup_sidecar=True``).
    ``fs_marker`` is in Hz.

    Returns:
        5-tuple ``(stages, ma_set, meta, sidecar_dict_or_None, is_direct_json)``.
    """
    up_name = str(filename or "uploaded_scoring")
    if up_name.lower().endswith(".json"):
        sidecar = parse_onera_session_json(raw_bytes or b"", n_epochs)
        if sidecar.get("final_stages") is not None:
            stages = list(sidecar["final_stages"])  # type: ignore[arg-type]
        else:
            stages = ["UNS"] * n_epochs
        for ek, ev in dict(sidecar.get("manual_edits") or {}).items():  # type: ignore[arg-type]
            if 0 <= int(ek) < n_epochs:
                stages[int(ek)] = str(ev)
        ma_set = set(int(i) for i in (sidecar.get("ma_flags") or set()))  # type: ignore[arg-type]
        n_sc = sum(1 for s in stages if s != "UNS")
        meta: dict[str, object] = {
            "filename": up_name,
            "format": ".onera.json",
            "sidecar_used": True,
            "n_rows_found": n_epochs,
            "n_scored": n_sc,
            "n_unscored": n_epochs - n_sc,
            "n_ma": len(ma_set),
            "warning": str(sidecar.get("warning") or ""),
        }
        return stages, ma_set, meta, sidecar, True

    imp_stages, imp_ma, meta = parse_saved_scoring_file(
        up_name, raw_bytes or b"", n_epochs, fs_marker, meas_date=meas_date
    )
    sidecar = None
    if lookup_sidecar:
        up_stem = Path(up_name).stem
        cand_dirs: list[Path] = []
        if output_dir is not None:
            cand_dirs.append(output_dir / ".onera_sessions")
        if eeg_path is not None:
            cand_dirs.append(eeg_path.parent / ".onera_sessions")
        seen_dirs: set[str] = set()
        for sdir in cand_dirs:
            skey = str(sdir)
            if skey in seen_dirs:
                continue
            seen_dirs.add(skey)
            cand_path = sdir / f"{up_stem}.onera.json"
            if cand_path.is_file():
                try:
                    sidecar = parse_onera_session_json(cand_path.read_bytes(), n_epochs)
                    break
                except Exception:
                    pass

    warn_m = [str(meta["warning"])] if meta.get("warning") else []
    if sidecar is not None:
        meta["sidecar_used"] = True
        # 2-column .txt files encode W, UNS, and ART as 0; restore UNS/ART from the companion sidecar.
        if meta.get("format") == ".txt" and sidecar.get("final_stages") is not None:
            sc_finals: list[str] = sidecar["final_stages"]  # type: ignore[assignment]
            for si in range(min(n_epochs, len(sc_finals))):
                if imp_stages[si] == "W" and sc_finals[si] in ("UNS", "ART"):
                    imp_stages[si] = sc_finals[si]
            n_sc = sum(1 for s in imp_stages if s != "UNS")
            meta["n_scored"] = n_sc
            meta["n_unscored"] = n_epochs - n_sc
        if sidecar.get("warning"):
            warn_m.append(str(sidecar["warning"]))
    else:
        meta["sidecar_used"] = False
    meta["warning"] = "; ".join(warn_m)
    return imp_stages, set(imp_ma), meta, sidecar, False


def _read_sidecar_summary(sidecar_path: Path) -> dict[str, object] | None:
    """Read lightweight metadata summary from ``.onera.json``, returning ``None`` on read/schema error."""
    try:
        data = json.loads(sidecar_path.read_text(encoding="utf-8", errors="ignore").lstrip("\ufeff"))
    except Exception:
        return None
    if not isinstance(data, dict) or ("manual_edits" not in data and "final_stages" not in data):
        return None

    raw_finals = data.get("final_stages")
    n_scored = 0
    n_ep_finals = 0
    if isinstance(raw_finals, list):
        n_ep_finals = len(raw_finals)
        for s in raw_finals:
            if _STAGE_ALIASES.get(str(s or "").strip().upper(), "UNS") != "UNS":
                n_scored += 1

    raw_n = data.get("n_epochs")
    n_epochs = int(raw_n) if isinstance(raw_n, (int, float)) else n_ep_finals
    raw_edits = data.get("manual_edits")
    raw_ma = data.get("ma_flags")
    raw_ycfg = data.get("yasa_config")

    return {
        "stem": str(data.get("stem") or ""),
        "recording_id": str(data.get("recording_id") or ""),
        "scoring_mode": str(data.get("scoring_mode") or ""),
        "n_epochs": n_epochs,
        "n_scored": n_scored,
        "n_edits": len(raw_edits) if isinstance(raw_edits, dict) else 0,
        "n_ma": len(raw_ma) if isinstance(raw_ma, list) else 0,
        "yasa_config": dict(raw_ycfg) if isinstance(raw_ycfg, dict) else {},
    }


def discover_saved_scorings(
    eeg_path: Path,
    recording_id: str,
    output_dir: Path | None,
) -> list[dict[str, object]]:
    """Auto-discover saved Onera sessions and compatible scoring files for a recording.

    Searches deduplicated ``output_dir`` and ``eeg_path.parent`` (plus their
    ``.onera_sessions/`` folders), pairs matching ``.onera.json`` sidecars, skips
    raw recording ``.vmrk`` files lacking ``"sleep stage"``, sorts newest-first
    (capped at 25), and attaches ``id="disc_<idx>"`` and internal ``_path``.
    """
    stem = get_recording_stem(eeg_path)
    stem_low = stem.lower()

    def _stem_matches(candidate_stem: str) -> bool:
        cand = str(candidate_stem or "").strip().lower()
        if not cand or not stem_low:
            return False
        return cand == stem_low or cand.startswith((f"{stem_low}_", f"{stem_low}-", f"{stem_low}."))

    search_locs: list[tuple[Path, Path, str]] = []
    seen_dirs: set[Path] = set()
    rec_dir_resolved: Path | None = None
    try:
        if eeg_path.parent.is_dir():
            rec_dir_resolved = eeg_path.parent.resolve()
    except Exception:
        rec_dir_resolved = None

    candidates: list[tuple[Path | None, str]] = [
        (output_dir, "Output folder"),
        (eeg_path.parent, "Recording folder"),
    ]
    for raw_dir, loc_label in candidates:
        if raw_dir is None:
            continue
        try:
            if not raw_dir.is_dir():
                continue
            resolved = raw_dir.resolve()
        except Exception:
            continue
        if resolved in seen_dirs:
            continue
        seen_dirs.add(resolved)
        search_locs.append((raw_dir, resolved, loc_label))

    sidecars_by_stem: dict[str, tuple[Path, dict[str, object], float]] = {}
    matching_sidecars: list[tuple[str, Path, dict[str, object], float]] = []

    for loc_path, _, _ in search_locs:
        sdir = loc_path / ".onera_sessions"
        if not sdir.is_dir():
            continue
        try:
            entries = sorted(sdir.iterdir(), key=lambda p: p.name.lower())
        except Exception:
            continue
        for p in entries:
            if not p.is_file() or not p.name.lower().endswith(".onera.json"):
                continue
            summary = _read_sidecar_summary(p)
            if summary is None:
                continue
            try:
                mtime = float(p.stat().st_mtime)
            except Exception:
                mtime = 0.0
            # Strip the 11-character ".onera.json" compound suffix (Path.stem would retain ".onera").
            base_stem = p.name[:-11]
            key = base_stem.lower()
            if key not in sidecars_by_stem or mtime > sidecars_by_stem[key][2]:
                sidecars_by_stem[key] = (p, summary, mtime)
            if (
                summary["recording_id"] == recording_id
                or _stem_matches(str(summary["stem"]))
                or _stem_matches(base_stem)
            ):
                matching_sidecars.append((key, p, summary, mtime))

    items: list[dict[str, object]] = []
    paired_sidecar_keys: set[str] = set()

    for loc_path, loc_resolved, loc_label in search_locs:
        try:
            entries = list(loc_path.iterdir())
        except Exception:
            continue
        for p in entries:
            if not p.is_file():
                continue
            ext_low = p.suffix.lower()
            if ext_low not in SCORING_FILE_EXTS or not _stem_matches(p.stem):
                continue
            # Skip raw BrainVision acquisition .vmrk files that contain no sleep-stage markers.
            if ext_low == ".vmrk" and rec_dir_resolved is not None and loc_resolved == rec_dir_resolved:
                try:
                    if "sleep stage" not in p.read_text(encoding="utf-8", errors="ignore").lower():
                        continue
                except Exception:
                    continue
            try:
                mtime = float(p.stat().st_mtime)
            except Exception:
                mtime = 0.0

            sc_entry = sidecars_by_stem.get(p.stem.lower())
            if sc_entry is not None:
                paired_sidecar_keys.add(p.stem.lower())
                _, sc_sum, _ = sc_entry
                has_sidecar = True
                scoring_mode = str(sc_sum["scoring_mode"])
                n_scored: int | None = int(sc_sum["n_scored"])  # type: ignore[arg-type]
                n_epochs: int | None = int(sc_sum["n_epochs"])  # type: ignore[arg-type]
                n_edits: int | None = int(sc_sum["n_edits"])  # type: ignore[arg-type]
                yasa_config: dict[str, object] = dict(sc_sum["yasa_config"])  # type: ignore[arg-type]
            else:
                has_sidecar = False
                scoring_mode = ""
                n_scored = None
                n_epochs = None
                n_edits = None
                yasa_config = {}

            items.append({
                "_path": p,
                "filename": p.name,
                "location": loc_label,
                "format": p.suffix,
                "mtime": mtime,
                "mtime_label": datetime.datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M"),
                "has_sidecar": has_sidecar,
                "scoring_mode": scoring_mode,
                "n_scored": n_scored,
                "n_epochs": n_epochs,
                "n_edits": n_edits,
                "yasa_config": yasa_config,
            })

    seen_standalone: set[Path] = set()
    for key, sc_path, sc_sum, mtime in matching_sidecars:
        if key in paired_sidecar_keys:
            continue
        try:
            sc_resolved = sc_path.resolve()
        except Exception:
            sc_resolved = sc_path
        if sc_resolved in seen_standalone:
            continue
        seen_standalone.add(sc_resolved)
        items.append({
            "_path": sc_path,
            "filename": sc_path.name,
            "location": ".onera_sessions",
            "format": ".onera.json",
            "mtime": mtime,
            "mtime_label": datetime.datetime.fromtimestamp(mtime).strftime("%Y-%m-%d %H:%M"),
            "has_sidecar": True,
            "scoring_mode": str(sc_sum["scoring_mode"]),
            "n_scored": int(sc_sum["n_scored"]),  # type: ignore[arg-type]
            "n_epochs": int(sc_sum["n_epochs"]),  # type: ignore[arg-type]
            "n_edits": int(sc_sum["n_edits"]),  # type: ignore[arg-type]
            "yasa_config": dict(sc_sum["yasa_config"]),  # type: ignore[arg-type]
        })

    items.sort(key=lambda d: float(d["mtime"]), reverse=True)  # type: ignore[arg-type]
    items = items[:25]
    for idx, item in enumerate(items):
        item["id"] = f"disc_{idx}"
    return items


def compute_inter_rater_metrics(
    stages1: list[str],
    stages2: list[str],
    ma1: set[int],
    ma2: set[int],
) -> dict[str, object]:
    """Compute agreement % and Cohen's kappa across two raters' 0-based epoch stage lists.

    Excludes ``UNS`` epochs from ``agree_pct`` (``0–100%``) and ``kappa`` (``[-1, 1]``)
    while counting one-sided ``UNS`` in ``n_stage_disagree``.

    Returns:
        Dict with ``n_epochs``, ``n_both_scored``, ``n_agree_both``,
        ``n_stage_disagree``, ``n_ma_diff``, ``n_unscored_either``,
        ``agree_pct`` (or ``None``), and ``kappa`` (or ``None``).
    """
    n_ep = min(len(stages1), len(stages2))
    pairs: list[tuple[str, str]] = []
    n_disagree = 0
    n_ma_diff = 0
    n_unscored_either = 0
    for i in range(n_ep):
        s1 = stages1[i]
        s2 = stages2[i]
        if (i in ma1) != (i in ma2):
            n_ma_diff += 1
        if s1 == "UNS" or s2 == "UNS":
            n_unscored_either += 1
            if s1 != s2:
                n_disagree += 1
            continue
        pairs.append((s1, s2))
        if s1 != s2:
            n_disagree += 1

    n_both = len(pairs)
    n_agree_both = sum(1 for a, b in pairs if a == b)
    if n_both <= 0:
        return {
            "n_epochs": n_ep,
            "n_both_scored": 0,
            "n_agree_both": 0,
            "n_stage_disagree": n_disagree,
            "n_ma_diff": n_ma_diff,
            "n_unscored_either": n_unscored_either,
            "agree_pct": None,
            "kappa": None,
        }

    po = n_agree_both / float(n_both)
    labels = sorted({a for a, _ in pairs} | {b for _, b in pairs})
    pe = 0.0
    for lbl in labels:
        p1 = sum(1 for a, _ in pairs if a == lbl) / float(n_both)
        p2 = sum(1 for _, b in pairs if b == lbl) / float(n_both)
        pe += p1 * p2
    # Guard 0/0 when both raters assign the same constant stage across all epochs.
    if pe >= 1.0 - 1e-12:
        kappa = 1.0 if po >= 1.0 - 1e-12 else 0.0
    else:
        kappa = (po - pe) / (1.0 - pe)

    return {
        "n_epochs": n_ep,
        "n_both_scored": n_both,
        "n_agree_both": n_agree_both,
        "n_stage_disagree": n_disagree,
        "n_ma_diff": n_ma_diff,
        "n_unscored_either": n_unscored_either,
        "agree_pct": round(po * 100.0, 1),
        "kappa": round(float(kappa), 3),
    }


def _norm_ch_token(ch_name: str) -> tuple[str, str]:
    """Return ``(modality_stripped_upper, unreferenced_base)`` by removing ``EEG/EOG/EMG`` and ``-M1/-A1/-REF/...``."""
    u = re.sub(r"^(?:EEG|EOG|EMG)\s+", "", str(ch_name).upper().strip()).strip()
    base = re.sub(r"-(?:M[12]|A[12]|REF|AVG|LE|AR)$", "", u).strip()
    return u, base


def _pick_preferred(candidates: list[str], prefs: tuple[str, ...]) -> str | None:
    """Pick first matching channel from ``candidates`` by exact -> normalized/base -> substring priority."""
    exact = {c.upper().strip(): c for c in candidates}
    norm_exact: dict[str, str] = {}
    norm_base: dict[str, str] = {}
    for c in candidates:
        u, base = _norm_ch_token(c)
        norm_exact.setdefault(u, c)
        norm_base.setdefault(base, c)
    for p in prefs:
        pu = p.upper().strip()
        if pu in exact:
            return exact[pu]
    for p in prefs:
        pu, pb = _norm_ch_token(p)
        if pu in norm_exact:
            return norm_exact[pu]
        if pb in norm_base:
            return norm_base[pb]
    for p in prefs:
        pu = p.upper().strip()
        for c in candidates:
            if pu in c.upper():
                return c
    return candidates[0] if candidates else None


def _emg_priority(ch_name: str) -> tuple[int, str]:
    """Sort key ``(rank, upper_name)`` favoring chin/submental (0) over generic EMG (1) and eye/jaw/leg (3)."""
    u = ch_name.upper()
    if "CHIN" in u or "SUBMENT" in u or "MENTALIS" in u:
        return (0, u)
    if u in ("EMG", "EMG1", "EMG2") or u.startswith("EMG_CH"):
        return (1, u)
    if "EYE" not in u and "JAW" not in u and "ORBIC" not in u and "ZYGO" not in u and "LEG" not in u and "TIB" not in u:
        return (2, u)
    return (3, u)


def _resp_priority(ch_name: str) -> tuple[int, str]:
    """Sort key ``(rank, upper_name)`` favoring airflow/nasal/thermistor (0) over effort belts (1)."""
    u = ch_name.upper()
    if any(k in u for k in ("AIRFLOW", "FLOW", "NASAL", "ORAL", "THERM", "RESP")):
        return (0, u)
    if any(k in u for k in ("THOR", "CHEST")):
        return (1, u)
    return (2, u)


def _match_sites_in_order(candidates: list[str], sites: tuple[str, ...]) -> list[str]:
    """Match ordered canonical site names via ``_norm_ch_token``, returning at most one unique channel per site."""
    matched: list[str] = []
    for site in sites:
        site_u = site.upper().strip()
        for c in candidates:
            u, base = _norm_ch_token(c)
            if (u == site_u or base == site_u) and c not in matched:
                matched.append(c)
                break
    return matched


def compute_channel_defaults(ch_names: list[str], marker_labels: list[str]) -> dict[str, object]:
    """Compute default Wake Overrides, references, YASA derivations, and AASM display montage.

    Skips mastoid references when all EEG leads are pre-referenced bipolar pairs
    and orders ``visual_chs`` (mirrored to ``manual_chs``) in clinical PSG order
    (2 EOG -> F3/F4/C3/C4/O1/O2 -> chin EMG -> ECG -> 2 Resp). Returns all 13
    configuration keys expected by the Setup UI.
    """
    default_lo = ""
    for cand in marker_labels:
        if cand.lower().replace("_", "").replace(" ", "").replace("-", "") in ("lightsoff", "lightoff"):
            default_lo = cand
            break

    def_start_1 = "Start_DreamReport" if "Start_DreamReport" in marker_labels else ""
    def_stop_1 = "Stop_DreamReport" if "Stop_DreamReport" in marker_labels else ""

    ch_list = list(ch_names)
    ch_types = classify_sleep_channels(ch_list, ref_chs=[])
    eeg_candidates = [ch for ch in ch_list if ch_types.get(ch) == "eeg"] or ch_list
    eog_candidates = [ch for ch in ch_list if ch_types.get(ch) == "eog"]
    emg_candidates = [ch for ch in ch_list if ch_types.get(ch) == "emg"]
    ecg_candidates = [ch for ch in ch_list if ch_types.get(ch) == "ecg"]
    resp_candidates = [ch for ch in ch_list if ch_types.get(ch) == "resp"]

    standalone_mastoids = {"M1", "M2", "A1", "A2"}
    # Pre-referenced bipolar EEG derivations (e.g. C4-M1, Fpz-Cz) must not be double-referenced against mastoids.
    all_bipolar_eeg = bool(eeg_candidates) and all("-" in c for c in eeg_candidates)
    default_refs = (
        []
        if all_bipolar_eeg
        else [ch for ch in ch_list if ch.strip().upper() in standalone_mastoids][:2]
    )

    eeg_prefs = ("C4", "C4-M1", "C4-A1", "C3", "C3-M2", "C3-A2", "Fpz-Cz", "F4", "F4-M1", "F3", "F3-M2", "Pz-Oz", "Cz", "Fz")
    eog_prefs = ("EOG_H", "EOG_V", "E1-M2", "E2-M1", "E1", "E2", "EOG1", "EOG2", "EOGli", "EOGre", "LOC", "ROC", "HEOG", "VEOG", "EOG", "EOG horizontal")

    default_eeg = _pick_preferred(eeg_candidates, eeg_prefs)
    primary_cand = default_eeg or (eeg_candidates[0] if eeg_candidates else "")
    eog_pool = [c for c in eog_candidates if c != primary_cand and c not in default_refs]
    default_eog = _pick_preferred(eog_pool, eog_prefs) or ""
    emg_sorted = [
        c for c in sorted(emg_candidates, key=_emg_priority)
        if c != primary_cand and c != default_eog and c not in default_refs
    ]
    default_emg = emg_sorted[0] if emg_sorted else ""
    non_ref_chs = [c for c in ch_list if c not in default_refs]

    # Standard clinical AASM PSG vertical order (top-to-bottom):
    # EOG -> Frontal EEG -> Central EEG -> Occipital EEG -> Chin EMG -> ECG -> Respiration
    default_visual_chs: list[str] = []

    # EOG: up to 2 channels at top
    vis_non_ref_eog = [ec for ec in eog_candidates if ec not in default_refs]
    eog_pref_order: list[str] = []
    for p in eog_prefs:
        pu = p.upper().strip()
        for ec in vis_non_ref_eog:
            if ec not in eog_pref_order and (ec.upper().strip() == pu or _norm_ch_token(ec)[1] == _norm_ch_token(pu)[1]):
                eog_pref_order.append(ec)
    for ec in vis_non_ref_eog:
        if ec not in eog_pref_order:
            eog_pref_order.append(ec)
    for ec in eog_pref_order[:2]:
        if ec not in default_visual_chs:
            default_visual_chs.append(ec)

    # EEG: Frontal (F3, F4) -> Central (C3, C4) -> Occipital (O1, O2) or bipolar/EEG fallbacks
    vis_non_ref_eegs = [c for c in eeg_candidates if c not in default_refs]
    std_aasm_sites = ("F3", "F4", "C3", "C4", "O1", "O2")
    aasm_eegs = _match_sites_in_order(vis_non_ref_eegs, std_aasm_sites)
    if aasm_eegs:
        default_visual_chs.extend(c for c in aasm_eegs if c not in default_visual_chs)
    else:
        bipolar_eegs = _match_sites_in_order(vis_non_ref_eegs, ("Fpz-Cz", "Pz-Oz", "Cz", "Fz"))
        for c in (bipolar_eegs if bipolar_eegs else vis_non_ref_eegs[:4]):
            if c not in default_visual_chs:
                default_visual_chs.append(c)

    # EMG: 1 primary chin/generic EMG (secondary/lab EMGs like EMG_eye or Leg remain unselected by default)
    primary_emgs = [mc for mc in emg_sorted if mc not in default_refs and _emg_priority(mc)[0] <= 2]
    for mc in primary_emgs[:1]:
        if mc not in default_visual_chs:
            default_visual_chs.append(mc)

    # Cardiorespiratory context: 1 ECG + up to 2 Respiration channels when present
    for cc in [c for c in ecg_candidates if c not in default_refs][:1]:
        if cc not in default_visual_chs:
            default_visual_chs.append(cc)
    for rc in [c for c in sorted(resp_candidates, key=_resp_priority) if c not in default_refs][:2]:
        if rc not in default_visual_chs:
            default_visual_chs.append(rc)

    if not default_visual_chs:
        default_visual_chs = non_ref_chs[:4] or ch_list[:4]

    # Custom consensus default: all detected standard sleep EEG leads present in the file
    default_custom = _match_sites_in_order(vis_non_ref_eegs, std_aasm_sites) or vis_non_ref_eegs[:6] or eeg_candidates[:4]
    primary_final = default_eeg or (eeg_candidates[0] if eeg_candidates else "")
    preset_resolved = {
        k: resolve_preset_channels(k, non_ref_chs, primary_final)
        for k in MULTI_ELECTRODE_PRESETS
    }

    return {
        "lightsoff": default_lo,
        "ignore_start_1": def_start_1,
        "ignore_stop_1": def_stop_1,
        "refs": default_refs,
        "primary_eeg": primary_final,
        "eog": default_eog,
        "emg": default_emg,
        "visual_chs": default_visual_chs,
        "manual_chs": list(default_visual_chs),
        "custom_eegs": default_custom,
        "preset_resolved": preset_resolved,
        "eeg_candidates": eeg_candidates,
        "non_ref_chs": non_ref_chs or ch_list,
    }


def resolve_preset_channels(
    preset_label: str,
    raw_ch_names: list[str],
    fallback_eeg: str | None,
    custom_eegs: list[str] | None = None,
) -> list[str]:
    """Resolve preset or custom EEG selection onto recording channel names (fallback ``[fallback_eeg]``)."""
    if preset_label == "Custom EEG Channels":
        targets = list(custom_eegs or [])
    elif preset_label in MULTI_ELECTRODE_PRESETS:
        targets = MULTI_ELECTRODE_PRESETS[preset_label]
    # Legacy labels/prefixes kept for backwards compatibility with older saved sessions.
    elif preset_label in _LEGACY_MULTI_ELECTRODE_PRESETS:
        targets = _LEGACY_MULTI_ELECTRODE_PRESETS[preset_label]
    elif str(preset_label).startswith("Preset 1:"):
        targets = ["F3", "F4", "C3", "C4"]
    elif str(preset_label).startswith("Preset 2:"):
        targets = ["F4", "C3"]
    else:
        targets = []
    upper_lookup = {c.upper().strip(): c for c in raw_ch_names}
    norm_lookup: dict[str, str] = {}
    for c in raw_ch_names:
        _, nb = _norm_ch_token(c)
        norm_lookup.setdefault(nb, c)
    resolved: list[str] = []
    for t in targets:
        tu = str(t).upper().strip()
        match = upper_lookup.get(tu) or norm_lookup.get(tu)
        if match and match not in resolved:
            resolved.append(match)
    if not resolved and fallback_eeg and fallback_eeg in raw_ch_names:
        resolved = [fallback_eeg]
    return resolved


def is_calibration_marker(desc: str) -> bool:
    """Identify pre-sleep biocalibration markers (eyes, teeth, blinks) to omit from plots."""
    return bool(re.search(r"eyes?|teeth|blink|calib|biocal", str(desc), re.IGNORECASE))


def align_proba_df(proba_df: pd.DataFrame) -> np.ndarray:
    """Align YASA probability DataFrame columns to ``STAGE_ORDER``, returning ``(n_epochs, 5)`` ``float64``."""
    renamed = proba_df.rename(columns=normalize_stage)
    return renamed.reindex(columns=STAGE_ORDER, fill_value=0.0).to_numpy(dtype=float)


def match_marker_intervals(df_vmrk: pd.DataFrame, start_label: str, stop_label: str) -> list[tuple[float, float]]:
    """Greedily pair non-nested ``(start_pos, stop_pos)`` 1-indexed sample intervals (ignoring blank/``(None)``)."""
    if df_vmrk.empty or not start_label or not stop_label or start_label == "(None)" or stop_label == "(None)":
        return []
    events = df_vmrk[df_vmrk["Description"].isin([start_label, stop_label])].sort_values("Position", kind="stable")
    intervals: list[tuple[float, float]] = []
    pending_start: float | None = None
    for _, er in events.iterrows():
        desc = er["Description"]
        pos = float(er["Position"])
        if desc == start_label and pending_start is None:
            pending_start = pos
        elif desc == stop_label and pending_start is not None:
            if pos > pending_start:
                intervals.append((pending_start, pos))
            pending_start = None
    return intervals


def compute_wake_overrides(
    df_vmrk: pd.DataFrame,
    n_epochs: int,
    fs_marker: float,
    lightsoff_label: str | None,
    ignore_pairs: list[tuple[str, str]],
) -> tuple[int, np.ndarray, list[str], pd.DataFrame]:
    """Compute per-epoch forced Wake override sources and shaded interval records.

    Uses ``fs_marker`` (Hz), 30 s epochs, 1-indexed sample positions, and each
    epoch's +15 s midpoint (``>= 50%`` overlap). Recognizes the sentinel
    ``"(None — Start from Sample 1)"`` for ``lightsoff_label``.

    Returns:
        Tuple ``(ep_len_samps [samples], p_starts [1-indexed int64], ov_sources, ov_records [t0_sec, t1_sec])``.
    """
    # BrainVision positions are 1-indexed; test each epoch's 15s midpoint so overrides trigger at >=50% overlap.
    ep_len_samps = int(round(30.0 * fs_marker))
    p_starts = np.array([1 + ep * ep_len_samps for ep in range(n_epochs)], dtype=np.int64)
    p_mids = p_starts + (ep_len_samps / 2.0)
    ov_sources = [""] * n_epochs
    ov_records: list[dict[str, float]] = []

    if lightsoff_label and lightsoff_label != "(None — Start from Sample 1)" and not df_vmrk.empty:
        lo_matches = df_vmrk[df_vmrk["Description"] == lightsoff_label]
        if not lo_matches.empty:
            lo_pos = float(lo_matches.iloc[0]["Position"])
            for ep in range(n_epochs):
                if p_mids[ep] < lo_pos:
                    ov_sources[ep] = f"LightsOff (< {lightsoff_label})"
            ov_records.append({"t0_sec": 0.0, "t1_sec": max(0.0, (lo_pos - 1.0) / fs_marker)})

    for p_i, (st_lbl, sp_lbl) in enumerate(ignore_pairs, 1):
        for s_pos, e_pos in match_marker_intervals(df_vmrk, st_lbl, sp_lbl):
            for ep in range(n_epochs):
                if s_pos < p_mids[ep] < e_pos:
                    tag = f"Ignore Pair #{p_i} ({st_lbl} → {sp_lbl})"
                    ov_sources[ep] = tag if not ov_sources[ep] else f"{ov_sources[ep]}; {tag}"
            ov_records.append({
                "t0_sec": max(0.0, (s_pos - 1.0) / fs_marker),
                "t1_sec": max(0.0, (e_pos - 1.0) / fs_marker),
            })

    return ep_len_samps, p_starts, ov_sources, pd.DataFrame(ov_records)


def extract_vmrk_events(
    df_vmrk: pd.DataFrame,
    n_epochs: int,
    fs_marker: float,
    meas_date: datetime.datetime | None,
) -> tuple[dict[int, list[tuple[float, str]]], list[dict[str, object]]]:
    """Extract per-epoch and hypnogram recording events (excluding Sleep Stage, New Segment, and calibration).

    Converts 1-indexed sample ``Position`` via ``(pos - 1) / fs_marker`` (Hz)
    into elapsed seconds and 1-based continuous ``x_ep``.

    Returns:
        Tuple ``(ep_events [0-based ep -> [(sec_in_ep, desc)]], pl_events)``.
    """
    ep_events: dict[int, list[tuple[float, str]]] = {}
    pl_events: list[dict[str, object]] = []
    if df_vmrk.empty or n_epochs <= 0:
        return ep_events, pl_events
    max_sec = float(n_epochs) * 30.0
    for _, vr in df_vmrk.iterrows():
        vtype = str(vr["Type"]).strip()
        vtype_low = vtype.lower()
        if "sleep stage" in vtype_low or "new segment" in vtype_low:
            continue
        vdesc = str(vr["Description"]).strip()
        if not vdesc or is_calibration_marker(vdesc):
            continue
        t_sec = max(0.0, (float(vr["Position"]) - 1.0) / fs_marker)
        ep_idx = int(t_sec // 30.0)
        sec_in_ep = min(30.0, round(t_sec - (ep_idx * 30.0), 2))
        if 0 <= ep_idx < n_epochs:
            ep_events.setdefault(ep_idx, []).append((sec_in_ep, vdesc))
        if 0.0 <= t_sec <= max_sec:
            ts_str = (
                (meas_date + datetime.timedelta(seconds=t_sec)).strftime("%H:%M:%S")
                if meas_date is not None
                else format_hms(t_sec)
            )
            pl_events.append({
                # Convert elapsed seconds to the frontend hypnogram's 1-based continuous epoch axis.
                "x_ep": (t_sec / 30.0) + 1.0,
                "ep_num": min(n_epochs, max(1, ep_idx + 1)),
                "t_sec": t_sec,
                "sec_in_ep": sec_in_ep,
                "desc": vdesc,
                "ts_str": ts_str,
                "is_lights": ("lights" in vdesc.lower()),
            })
    return ep_events, pl_events


def _sanitize_nonfinite_1d(arr64: np.ndarray) -> np.ndarray:
    """Replace any NaN/Inf samples with finite channel median (or 0.0) before IIR filtering."""
    if np.all(np.isfinite(arr64)):
        return arr64
    fin = np.isfinite(arr64)
    med = float(np.median(arr64[fin])) if np.any(fin) else 0.0
    return np.where(fin, arr64, med)


def fast_resample_to_100(data_v: np.ndarray, orig_sf: float) -> tuple[np.ndarray, float]:
    """Resample ``(n_ch, n_samps)`` signal array from ``orig_sf`` (Hz) to 100 Hz.

    Sanitizes non-finite values, passes through ``|sf - 100| <= 1e-5``, uses
    polyphase ``resample_poly`` for integers or close rationals (``rel_err < 1e-8``),
    and falls back to phase-aligned reflect-padded FFT resampling for arbitrary
    non-integer rates. Returns ``(resampled, effective_sf_hz)``.
    """
    sf = float(orig_sf)
    work = data_v
    if not np.all(np.isfinite(work)):
        work = np.array(work, dtype=np.float64, copy=True)
        for ci in range(work.shape[0]):
            work[ci] = _sanitize_nonfinite_1d(work[ci])
    if abs(sf - 100.0) <= 1e-5:
        return work, sf
    n_in = int(work.shape[-1])
    if n_in == 0:
        return work, 100.0
    ratio = 100.0 / sf
    expected_len = int(math.floor(n_in * ratio + 1e-9))
    if abs(sf - round(sf)) < 1e-5:
        frac = Fraction(100, int(round(sf)))
        resampled = scipy_signal.resample_poly(work, frac.numerator, frac.denominator, axis=-1)
    else:
        frac = Fraction(ratio).limit_denominator(20000)
        rel_err = abs((frac.numerator / frac.denominator) - ratio) / ratio
        # Require rel_err < 1e-8 so multi-hour recordings do not accumulate sample drift under rational approximations.
        if rel_err < 1e-8 and max(frac.numerator, frac.denominator) <= 20000:
            resampled = scipy_signal.resample_poly(work, frac.numerator, frac.denominator, axis=-1)
        elif n_in <= 4:
            resampled = scipy_signal.resample(work, max(1, expected_len), axis=-1)
        else:
            # Reflect-pad and choose left/right pad lengths yielding integer output samples so FFT resample
            # has zero phase offset at sample 0 and minimal boundary ringing.
            k_hi_lim = max(1, int(math.floor((n_in - 1) * ratio)))
            k_base = min(k_hi_lim, 200)
            best_k, best_k_err = k_base, 1.0
            for k_try in range(k_base, min(k_hi_lim, k_base + 250) + 1):
                p_f = k_try / ratio
                e_k = abs(p_f - round(p_f))
                if e_k < best_k_err:
                    best_k, best_k_err = k_try, e_k
                    if e_k < 1e-4:
                        break
            pad_l = min(n_in - 1, int(round(best_k / ratio)))
            best_r, best_r_err = pad_l, 1.0
            for r_try in range(pad_l, min(n_in - 1, pad_l + 5000) + 1):
                lo_f = (n_in + pad_l + r_try) * ratio
                e_r = abs(lo_f - round(lo_f))
                if e_r < best_r_err:
                    best_r, best_r_err = r_try, e_r
                    if e_r < 1e-5:
                        break
            pad_r = best_r
            li = n_in + pad_l + pad_r
            lo = int(round(li * ratio))
            pad_spec = ((0, 0),) * (work.ndim - 1) + ((pad_l, pad_r),)
            xp = np.pad(work, pad_spec, mode="reflect")
            yp = scipy_signal.resample(xp, lo, axis=-1)
            start_out = int(round(pad_l * ratio))
            out_n = max(1, expected_len) if expected_len > 0 else yp.shape[-1] - start_out
            resampled = yp[..., start_out:start_out + out_n]
    # Trim polyphase ceiling overshoot to exact floor(n_in * 100 / orig_sf) length.
    if expected_len > 0 and resampled.shape[-1] > expected_len:
        resampled = resampled[..., :expected_len]
    return resampled, 100.0


def prepare_display_waveforms(
    data_v: np.ndarray,
    sfreq: float,
    ch_types: list[str],
    ch_names: list[str] | None = None,
    on_channel_done=None,
) -> tuple[np.ndarray, float, int, list[str], list[float]]:
    """Zero-phase SOS display filtering and scale metadata preparation at ``sfreq`` (Hz).

    Scales bioelectric leads (``eeg``/``eog``/``emg``/``ecg``) from Volts by ``1e6``
    to ``float32`` µV while keeping ``resp``/``misc`` in median-centered native units.
    Applies ``sosfiltfilt`` when ``n_s > 30``: 4th-order Butterworth for EEG/EOG
    (``0.3–min(35, nyq-1)`` Hz), ECG (``0.5–min(35, nyq-1)`` Hz or 0.5 Hz HPF),
    and EMG (``10–min(70, nyq-1)`` Hz); 2nd-order for Resp (``0.1–min(2, 0.45*nyq)`` Hz).
    EEG and EOG receive fixed display defaults (``50.0`` and ``100.0`` µV; encoded
    with ``>= 300`` µV headroom downstream), while auxiliary modalities
    (``emg``/``ecg``/``resp``/``misc``) use strided percentile auto-scaling.

    Returns:
        Tuple ``(w_uv [float32], sfreq [Hz], ep_samps [samples/30s], types_list, ylims [µV or raw])``.
    """
    sf = float(sfreq)
    nyq = sf / 2.0
    types_list = [str(t).lower() for t in ch_types]
    n_ch = len(types_list)
    n_s = int(data_v.shape[1]) if n_ch > 0 else 0
    w_uv = np.empty((n_ch, n_s), dtype=np.float32)

    sos_eeg = None
    sos_emg = None
    sos_ecg = None
    sos_resp = None
    # Butterworth SOS + sosfiltfilt keeps high-rate filtering numerically stable with zero phase lag:
    # 4th-order EEG/EOG (0.3-35 Hz), ECG (0.5-35 Hz), EMG (10-70 Hz); 2nd-order Resp (0.1-2 Hz).
    # Require n_s > 30 to exceed sosfiltfilt default padlen (27 for 4th-order bandpass) and clamp below Nyquist.
    if n_s > 30:
        if nyq > 1.5:
            hi = min(35.0, nyq - 1.0)
            if hi > 0.3:
                sos_eeg = scipy_signal.butter(4, [0.3 / nyq, hi / nyq], btype="bandpass", output="sos")
            if hi > 0.5:
                sos_ecg = scipy_signal.butter(4, [0.5 / nyq, hi / nyq], btype="bandpass", output="sos")
        elif nyq > 0.6:
            sos_ecg = scipy_signal.butter(4, 0.5 / nyq, btype="highpass", output="sos")
        if nyq > 2.2:
            hi_resp = min(2.0, nyq * 0.45)
            if hi_resp > 0.15:
                sos_resp = scipy_signal.butter(2, [0.1 / nyq, hi_resp / nyq], btype="bandpass", output="sos")
        if nyq > 12.0:
            hi_emg = min(70.0, nyq - 1.0)
            if hi_emg > 10.0:
                sos_emg = scipy_signal.butter(4, [10.0 / nyq, hi_emg / nyq], btype="bandpass", output="sos")

    ep_samps_out = int(round(30.0 * sf))
    stride = 10 if n_s >= 100 else 1
    ylims: list[float] = []
    for ci, ctype in enumerate(types_list):
        raw64 = np.asarray(data_v[ci], dtype=np.float64)
        # Convert bioelectric leads from V to uV; sanitize non-finite samples before IIR filtering.
        if ctype in ("eeg", "eog"):
            ch64 = _sanitize_nonfinite_1d(raw64 * 1e6)
            if sos_eeg is not None:
                ch64 = scipy_signal.sosfiltfilt(sos_eeg, ch64)
        elif ctype == "emg":
            ch64 = _sanitize_nonfinite_1d(raw64 * 1e6)
            if sos_emg is not None:
                ch64 = scipy_signal.sosfiltfilt(sos_emg, ch64)
        elif ctype == "ecg":
            ch64 = _sanitize_nonfinite_1d(raw64 * 1e6)
            if sos_ecg is not None:
                ch64 = scipy_signal.sosfiltfilt(sos_ecg, ch64)
        elif ctype == "resp":
            fin = np.isfinite(raw64)
            med = float(np.median(raw64[fin])) if np.any(fin) else 0.0
            ch64 = np.where(fin, raw64 - med, 0.0)
            if sos_resp is not None and ch64.size > 30:
                ch64 = scipy_signal.sosfiltfilt(sos_resp, ch64)
        else:
            fin = np.isfinite(raw64)
            med = float(np.median(raw64[fin])) if np.any(fin) else 0.0
            ch64 = np.where(fin, raw64 - med, 0.0)
        w_uv[ci] = ch64.astype(np.float32, copy=False)
        del raw64, ch64

        if ctype == "eeg":
            ylims.append(50.0)
        elif ctype == "eog":
            ylims.append(100.0)
        else:
            if n_s > 0:
                abs_s = np.abs(w_uv[ci, ::stride])
                fin_abs = abs_s[np.isfinite(abs_s)]
            else:
                fin_abs = np.empty(0, dtype=np.float32)

            # Strided percentile auto-scaling keeps transient electrode-pop artifacts from flattening auxiliary traces.
            if ctype == "emg":
                p88 = float(np.percentile(fin_abs, 88)) if fin_abs.size > 0 else 15.0
                ylims.append(max(15.0, min(40.0, p88 * 1.3)))
            elif ctype == "ecg":
                p99 = float(np.percentile(fin_abs, 99)) if fin_abs.size > 0 else 200.0
                ylims.append(max(100.0, min(5000.0, p99 * 1.3)))
            elif ctype == "resp":
                p98 = float(np.percentile(fin_abs, 98)) if fin_abs.size > 0 else 0.0
                ylims.append(max(1e-9, p98 * 1.35) if p98 > 0.0 else 1.0)
            else:
                p99 = float(np.percentile(fin_abs, 99)) if fin_abs.size > 0 else 0.0
                ylims.append(max(1e-9, p99 * 1.3) if p99 > 0.0 else 1.0)

        if on_channel_done is not None:
            cname = ch_names[ci] if ch_names and ci < len(ch_names) else f"Ch {ci + 1}"
            on_channel_done(ci, n_ch, cname)

    return w_uv, sf, ep_samps_out, types_list, ylims


def format_epoch_overlay(
    idx: int,
    auto_stage: str,
    final_stage: str,
    is_manual_edit: bool,
    has_ma: bool,
    base_status: str,
    base_hover: str,
    time_start: str,
    time_end: str,
    conf_pct: float,
    agr_pct: float,
    flag_reason: str,
    is_manual_mode: bool,
    is_consensus_mode: bool = False,
    s1_label: str = "Scorer 1",
    s2_label: str = "Scorer 2",
    s1_stage: str = "",
    s2_stage: str = "",
    s1_ma: bool = False,
    s2_ma: bool = False,
    has_yasa: bool = True,
    yasa_stage: str = "",
    show_agreement: bool = True,
) -> tuple[str, str]:
    """Compute HTML-escaped ``(status_str, hover_html)`` for 0-based epoch ``idx`` (rendered as ``Ep #{idx+1}``).

    ``conf_pct`` and ``agr_pct`` are ``0–100%`` (or NaN). Injects ``+MA`` into the
    stage line when ``has_ma=True``.
    """
    conf_finite = conf_pct is not None and pd.notna(conf_pct) and np.isfinite(float(conf_pct))
    agr_finite = agr_pct is not None and pd.notna(agr_pct) and np.isfinite(float(agr_pct))

    if is_consensus_mode:
        if is_manual_edit:
            st_str = (
                f"Resolved: {final_stage}"
                if s1_stage != s2_stage
                else f"Override: {auto_stage} → {final_stage}"
            )
        else:
            st_str = base_status
        s1_disp = f"{s1_stage}{'+MA' if s1_ma else ''}"
        s2_disp = f"{s2_stage}{'+MA' if s2_ma else ''}"
        yasa_line = (
            f"YASA: <b>{html_lib.escape(str(yasa_stage))}</b> ({float(conf_pct):.1f}%)<br>"
            if has_yasa and yasa_stage and conf_finite
            else ""
        )
        hover = (
            f"<b>Ep #{idx + 1}</b> ({html_lib.escape(str(time_start))}–{html_lib.escape(str(time_end))})<br>"
            f"Stage: <b>{html_lib.escape(str(final_stage))}</b> ({html_lib.escape(str(st_str))})<br>"
            f"{html_lib.escape(s1_label)}: <b>{html_lib.escape(s1_disp)}</b> | "
            f"{html_lib.escape(s2_label)}: <b>{html_lib.escape(s2_disp)}</b><br>"
            f"{yasa_line}"
            f"Note: {html_lib.escape(str(flag_reason))}"
        )
    elif is_manual_edit:
        if is_manual_mode:
            st_str = (
                f"Manual: {final_stage}"
                if (auto_stage == "UNS" or final_stage == auto_stage)
                else f"Override: {auto_stage} → Manual: {final_stage}"
            )
            hover = (
                f"<b>Ep #{idx + 1}</b> ({html_lib.escape(str(time_start))}–{html_lib.escape(str(time_end))})<br>"
                f"Stage: <b>{html_lib.escape(str(final_stage))}</b> ({html_lib.escape(str(st_str))})<br>"
                f"Note: {html_lib.escape(str(flag_reason))}"
            )
        else:
            st_str = f"Auto: {auto_stage} → Manual: {final_stage}" if final_stage != auto_stage else f"Manual: {final_stage}"
            agr_part = f" | Agree: {float(agr_pct):.0f}%" if show_agreement and agr_finite else ""
            if conf_finite:
                if base_status == "Wake Override" and yasa_stage:
                    conf_line = f"YASA Raw: <b>{html_lib.escape(str(yasa_stage))}</b> ({float(conf_pct):.1f}%){agr_part}<br>"
                else:
                    conf_line = f"Confidence: <b>{float(conf_pct):.1f}%</b>{agr_part}<br>"
            else:
                conf_line = ""
            hover = (
                f"<b>Ep #{idx + 1}</b> ({html_lib.escape(str(time_start))}–{html_lib.escape(str(time_end))})<br>"
                f"Stage: <b>{html_lib.escape(str(final_stage))}</b> ({html_lib.escape(str(st_str))})<br>"
                f"{conf_line}"
                f"Note: {html_lib.escape(str(flag_reason))}"
            )
    else:
        st_str = base_status
        hover = base_hover

    if has_ma:
        hover = hover.replace(f"Stage: <b>{final_stage}</b>", f"Stage: <b>{final_stage} +MA</b>", 1)
    return st_str, hover


def build_scored_epochs_df(
    bundle: dict[str, object],
    manual_edits: dict[int, str],
    ma_flags: set[int],
) -> pd.DataFrame:
    """Materialize active scored epochs DataFrame from ``bundle`` + 0-based ``manual_edits`` + ``ma_flags``.

    Recomputes overlays only for edited or ``+MA`` epochs and appends
    ``Final_Stage``, ``Final_Stage_AASM``, ``Final_Stage_RK``, ``Is_Manual_Edit``,
    ``Has_MA``, ``Status``, and ``Hover_Text`` (empty DataFrame if base is empty).
    """
    base_df: pd.DataFrame = bundle["base_epochs_df"]  # type: ignore[assignment]
    if base_df.empty:
        return pd.DataFrame()
    scoring_mode = str(bundle.get("scoring_mode", "auto"))
    is_manual_mode = scoring_mode == "manual"
    is_consensus_mode = scoring_mode == "consensus"
    cons_meta: dict[str, object] = dict(bundle.get("consensus_meta") or {}) if is_consensus_mode else {}  # type: ignore[arg-type]
    s1_lbl = str(cons_meta.get("scorer1_label") or "Scorer 1")
    s2_lbl = str(cons_meta.get("scorer2_label") or "Scorer 2")
    has_yasa = bool(cons_meta.get("has_yasa", not is_manual_mode))
    show_agr = len(bundle.get("active_eegs_used") or []) > 1  # type: ignore[arg-type]

    df = base_df.copy()
    n_ep = len(df)
    session_ma = {int(i) for i in (ma_flags or set()) if 0 <= int(i) < n_ep}
    auto_stages = df["Auto_Stage"].tolist()
    raw_yasa_stages = df["Raw_YASA_Stage"].tolist() if "Raw_YASA_Stage" in df.columns else [""] * n_ep
    s1_stages = df["Scorer1_Stage"].tolist() if "Scorer1_Stage" in df.columns else [""] * n_ep
    s2_stages = df["Scorer2_Stage"].tolist() if "Scorer2_Stage" in df.columns else [""] * n_ep
    s1_mas = df["Scorer1_MA"].tolist() if "Scorer1_MA" in df.columns else [False] * n_ep
    s2_mas = df["Scorer2_MA"].tolist() if "Scorer2_MA" in df.columns else [False] * n_ep
    final_stages = list(auto_stages)
    is_manual = [False] * n_ep
    base_statuses = df["Base_Status"].tolist()
    base_hovers = df["Base_Hover"].tolist()
    status_labels = list(base_statuses)
    hover_texts = list(base_hovers)

    t_starts = df["Time_Start"].tolist()
    t_ends = df["Time_End"].tolist()
    confs = df["Confidence_Pct"].tolist()
    agrs = df["Agreement_Pct"].tolist()
    reasons_col = df["Flag_Reason"].tolist()

    for ep_i, ov in (manual_edits or {}).items():
        idx = int(ep_i)
        if 0 <= idx < n_ep:
            final_stages[idx] = str(ov)
            is_manual[idx] = True

    for idx in range(n_ep):
        if is_manual[idx] or idx in session_ma:
            st_str, hv = format_epoch_overlay(
                idx=idx,
                auto_stage=auto_stages[idx],
                final_stage=final_stages[idx],
                is_manual_edit=is_manual[idx],
                has_ma=(idx in session_ma),
                base_status=base_statuses[idx],
                base_hover=base_hovers[idx],
                time_start=t_starts[idx],
                time_end=t_ends[idx],
                conf_pct=confs[idx],
                agr_pct=agrs[idx],
                flag_reason=reasons_col[idx],
                is_manual_mode=is_manual_mode,
                is_consensus_mode=is_consensus_mode,
                s1_label=s1_lbl,
                s2_label=s2_lbl,
                s1_stage=str(s1_stages[idx]),
                s2_stage=str(s2_stages[idx]),
                s1_ma=bool(s1_mas[idx]),
                s2_ma=bool(s2_mas[idx]),
                has_yasa=has_yasa,
                yasa_stage=str(raw_yasa_stages[idx]),
                show_agreement=show_agr,
            )
            status_labels[idx] = st_str
            hover_texts[idx] = hv

    df["Final_Stage"] = final_stages
    df["Final_Stage_AASM"] = [map_stage_for_export(s, use_rk=False) for s in final_stages]
    df["Final_Stage_RK"] = [map_stage_for_export(s, use_rk=True) for s in final_stages]
    df["Is_Manual_Edit"] = is_manual
    df["Has_MA"] = [(i in session_ma) for i in range(n_ep)]
    df["Status"] = status_labels
    df["Hover_Text"] = hover_texts
    return df


def build_hypnogram_events(
    plot_events: list[dict[str, object]],
    n_epochs: int,
) -> tuple[list[list[object]], list[list[object]]]:
    """Prepare bounded/binned 1-based ``x_ep`` event lists for hypnogram canvas rendering.

    Returns ``(m_ev_out, l_ev_out)`` where ``m_ev_out`` rows are
    ``[x_ep, is_lights_01, hover_html]`` and ``l_ev_out`` rows are
    ``[x_ep, is_lights_01]``.
    """
    # Recordings with >250 events are bucketed (~200 bins) and thinned to <=120 lines while preserving rare landmarks.
    marker_events: list[dict[str, object]] = []
    line_events: list[dict[str, object]] = []
    if not plot_events:
        return [], []

    if len(plot_events) <= 250:
        for ev in plot_events:
            ed_esc = html_lib.escape(str(ev["desc"]))
            marker_events.append({
                "x_ep": float(ev["x_ep"]),  # type: ignore[arg-type]
                "is_lights": bool(ev.get("is_lights")),
                "is_landmark": bool(ev.get("is_lights")),
                "hover": f"<b>{ed_esc}</b><br>Epoch #{ev['ep_num']} (+{ev['sec_in_ep']:.1f}s)<br>Time: {html_lib.escape(str(ev['ts_str']))}",
            })
    else:
        desc_counts: dict[str, int] = {}
        for ev in plot_events:
            d = str(ev.get("desc", ""))
            desc_counts[d] = desc_counts.get(d, 0) + 1
        ev_bin_w = max(1.0, float(n_epochs) / 200.0)
        binned: dict[tuple[str, int], list[object]] = {}
        for ev in plot_events:
            d = str(ev.get("desc", ""))
            cnt_d = desc_counts.get(d, 0)
            is_l = bool(ev.get("is_lights"))
            if is_l or cnt_d <= 25:
                ed_esc = html_lib.escape(d)
                marker_events.append({
                    "x_ep": float(ev["x_ep"]),  # type: ignore[arg-type]
                    "is_lights": is_l,
                    "is_landmark": bool(is_l or cnt_d <= 10),
                    "hover": f"<b>{ed_esc}</b><br>Epoch #{ev['ep_num']} (+{ev['sec_in_ep']:.1f}s)<br>Time: {html_lib.escape(str(ev['ts_str']))}",
                })
            else:
                bk = (d, int(float(ev["x_ep"]) // ev_bin_w))  # type: ignore[arg-type]
                entry = binned.get(bk)
                if entry is None:
                    binned[bk] = [dict(ev), 1]
                else:
                    entry[1] = int(entry[1]) + 1
        for ev0, cnt in binned.values():  # type: ignore[misc]
            d_esc = html_lib.escape(str(ev0.get("desc", "")))
            ts_esc = html_lib.escape(str(ev0["ts_str"]))
            hv = (
                f"<b>{d_esc}</b> (×{cnt} near Ep #{ev0['ep_num']})<br>First: {ts_esc}"
                if cnt > 1
                else f"<b>{d_esc}</b><br>Epoch #{ev0['ep_num']} (+{ev0['sec_in_ep']:.1f}s)<br>Time: {ts_esc}"
            )
            marker_events.append({
                "x_ep": float(ev0["x_ep"]),
                "is_lights": bool(ev0.get("is_lights")),
                "is_landmark": False,
                "hover": hv,
            })
        marker_events.sort(key=lambda e: float(e["x_ep"]))

    if len(marker_events) <= 120:
        line_events = marker_events
    else:
        line_gap = max(1.0, float(n_epochs) / 120.0)
        last_lx = -1e9
        for mev in marker_events:
            if mev["is_landmark"] or (float(mev["x_ep"]) - last_lx) >= line_gap:
                line_events.append(mev)
                if not mev["is_landmark"]:
                    last_lx = float(mev["x_ep"])

    m_ev_out = [[round(float(e["x_ep"]), 3), (1 if e["is_lights"] else 0), e["hover"]] for e in marker_events]
    l_ev_out = [[round(float(e["x_ep"]), 3), (1 if e["is_lights"] else 0)] for e in line_events]
    return m_ev_out, l_ev_out


def normalize_export_fmt_key(fmt_choice: str) -> str:
    """Map UI export format label or key to ``markers|txt|bids_tsv|mne_csv|rich_csv|vmrk`` (default ``markers``)."""
    s = str(fmt_choice or "").strip()
    low = s.lower()
    if low in ("markers", "txt", "bids_tsv", "mne_csv", "rich_csv", "vmrk"):
        return low
    if "2-column" in low:
        return "txt"
    if "bids" in low:
        return "bids_tsv"
    if "mne annotations" in low:
        return "mne_csv"
    if "rich hypnogram" in low:
        return "rich_csv"
    if ".vmrk" in low:
        return "vmrk"
    return "markers"


def resolve_export_filename(fmt_key: str, raw_name: str, stem: str) -> str:
    """Ensure output filename (defaulting blank ``raw_name`` to ``stem``) has the extension for ``fmt_key``."""
    fname = (raw_name or "").strip() or stem
    fl = fname.lower()
    if fmt_key == "txt" and not fl.endswith(".txt"):
        return f"{fname}.txt"
    if fmt_key == "bids_tsv" and not fl.endswith(".tsv"):
        return f"{fname}_events.tsv"
    if fmt_key == "mne_csv" and not fl.endswith(".csv"):
        return f"{fname}_annotations.csv"
    if fmt_key == "rich_csv" and not fl.endswith(".csv"):
        return f"{fname}_hypnogram.csv"
    if fmt_key == "vmrk" and not fl.endswith(".vmrk"):
        return f"{fname}.vmrk"
    if fmt_key == "markers" and not fl.endswith(".markers"):
        return f"{fname}.Markers"
    return fname


def _iter_orig_vmrk_events(vmrk_df: pd.DataFrame, include_events: bool) -> list[tuple[str, str, int, int, str]]:
    """Return a list of non-stage, non-``New Segment`` event tuples ``(type, desc, pos, length, chan)``."""
    if not include_events or vmrk_df.empty:
        return []
    out: list[tuple[str, str, int, int, str]] = []
    for vt, vd, vp, vl, vc in zip(
        vmrk_df["Type"].tolist(),
        vmrk_df["Description"].tolist(),
        vmrk_df["Position"].tolist(),
        vmrk_df["Length"].tolist(),
        vmrk_df["Channel"].tolist(),
    ):
        vtype = str(vt).strip()
        if "sleep stage" in vtype.lower() or "new segment" in vtype.lower():
            continue
        vdesc = str(vd).strip()
        if not vdesc:
            continue
        vpos = max(1, int(round(float(vp))))
        vlen = max(1, int(round(float(vl)))) if str(vl).strip() else 1
        vchan = str(vc).strip() or "All"
        out.append((vtype, vdesc, vpos, vlen, vchan))
    return out


def _export_bids_tsv(
    fs_out: float,
    vmrk_df: pd.DataFrame,
    include_events: bool,
    scored_df: pd.DataFrame,
    export_stages: list[str],
    has_ma_list: list[bool],
    use_rk: bool,
) -> tuple[str, list[str], int]:
    """Serialize staging and optional events into BIDS ``*_events.tsv`` (``(text, lines, n_rows)``)."""
    bids_rows: list[tuple[float, int, str]] = []
    for _, vdesc, vpos, vlen, _ in _iter_orig_vmrk_events(vmrk_df, include_events):
        ons = max(0.0, (float(vpos) - 1.0) / fs_out)
        # BrainVision encodes point events with length=1 sample, whereas BIDS uses 0.0 s duration.
        dur = 0.0 if vlen <= 1 else max(0.0, float(vlen) / fs_out)
        clean_d = vdesc.replace("\t", " ").replace("\r", " ").replace("\n", " ")
        bids_rows.append((ons, 0, f"{ons:.3f}\t{dur:.3f}\t{clean_d}\tn/a\tn/a\tEvent"))
    confs = scored_df["Confidence_Pct"].tolist()
    stats = scored_df["Status"].tolist()
    for s_pos, s_len, s_lbl, s_ma, cf, st_lbl in zip(
        scored_df["Position_Sample"].tolist(),
        scored_df["Length_Samples"].tolist(),
        export_stages,
        has_ma_list,
        confs,
        stats,
    ):
        ons = max(0.0, (float(s_pos) - 1.0) / fs_out)
        dur = float(s_len) / fs_out
        cf_str = f"{float(cf):.1f}" if pd.notna(cf) and np.isfinite(float(cf)) else "n/a"
        st_clean = _sanitize_export_status(st_lbl, use_rk)
        ma_int = 1 if bool(s_ma) else 0
        bids_rows.append((ons, 1, f"{ons:.3f}\t{dur:.3f}\t{s_lbl}\t{ma_int}\t{cf_str}\t{st_clean}"))
    bids_rows.sort(key=lambda x: (x[0], x[1]))
    all_lines = ["onset\tduration\ttrial_type\tmicro_arousal\tconfidence\tstatus"] + [r[2] for r in bids_rows]
    return "\n".join(all_lines) + "\n", all_lines, len(bids_rows)


def _export_mne_csv(
    fs_out: float,
    vmrk_df: pd.DataFrame,
    include_events: bool,
    scored_bundle: dict[str, object],
    scored_df: pd.DataFrame,
    export_stages: list[str],
    has_ma_list: list[bool],
) -> tuple[str, list[str], int]:
    """Serialize via ``mne.Annotations.to_data_frame().to_csv()``; returns ``(text, lines, n_rows)``."""
    ann_tuples: list[tuple[float, int, float, str]] = []
    for _, vdesc, vpos, vlen, _ in _iter_orig_vmrk_events(vmrk_df, include_events):
        ons = max(0.0, (float(vpos) - 1.0) / fs_out)
        dur = max(0.0, float(vlen) / fs_out)
        ann_tuples.append((ons, 0, dur, vdesc))
    for s_pos, s_len, s_lbl, s_ma in zip(
        scored_df["Position_Sample"].tolist(),
        scored_df["Length_Samples"].tolist(),
        export_stages,
        has_ma_list,
    ):
        ons = max(0.0, (float(s_pos) - 1.0) / fs_out)
        dur = float(s_len) / fs_out
        lbl_out = f"Sleep stage {s_lbl}+MA" if bool(s_ma) else f"Sleep stage {s_lbl}"
        ann_tuples.append((ons, 1, dur, lbl_out))
    ann_tuples.sort(key=lambda x: (x[0], x[1]))
    orig_time = scored_bundle.get("committed_meas_date")
    # MNE >= 1.x requires timezone-aware orig_time in mne.Annotations.
    if orig_time is not None and getattr(orig_time, "tzinfo", None) is None:
        orig_time = orig_time.replace(tzinfo=datetime.timezone.utc)  # type: ignore[union-attr]
    ann_obj = mne.Annotations(
        onset=[t[0] for t in ann_tuples],
        duration=[t[2] for t in ann_tuples],
        description=[t[3] for t in ann_tuples],
        orig_time=orig_time,  # type: ignore[arg-type]
    )
    export_text = ann_obj.to_data_frame().to_csv(index=False, lineterminator="\n")
    return export_text, export_text.splitlines(), len(ann_tuples)


def _export_vmrk(
    fs_out: float,
    interval_ms: float,
    vmrk_df: pd.DataFrame,
    include_events: bool,
    scored_bundle: dict[str, object],
    scored_df: pd.DataFrame,
    export_stages: list[str],
    has_ma_list: list[bool],
) -> tuple[str, list[str], int]:
    """Serialize BrainVision v1.0 ``.vmrk`` with ``\\1`` comma escaping and ``New Segment``; returns ``(text, lines, n_markers)``."""
    records: list[tuple[int, int, str]] = []
    seg_date = ""
    meas_date = scored_bundle.get("committed_meas_date")
    if meas_date is not None:
        try:
            seg_date = meas_date.strftime("%Y%m%d%H%M%S000000")  # type: ignore[union-attr]
        except Exception:
            seg_date = ""
    has_seg = False
    if include_events and not vmrk_df.empty:
        date_col = vmrk_df["Date"].tolist() if "Date" in vmrk_df.columns else [""] * len(vmrk_df)
        for vt, vd, vp, vl, vc, vdt in zip(
            vmrk_df["Type"].tolist(),
            vmrk_df["Description"].tolist(),
            vmrk_df["Position"].tolist(),
            vmrk_df["Length"].tolist(),
            vmrk_df["Channel"].tolist(),
            date_col,
        ):
            vt_s = str(vt).strip().replace(",", r"\1")
            if "sleep stage" in vt_s.lower():
                continue
            vd_s = str(vd).strip().replace(",", r"\1")
            vp_i = max(1, int(round(float(vp))))
            vl_i = max(1, int(round(float(vl)))) if str(vl).strip() else 1
            vc_s = str(vc).strip()
            ch_num = vc_s if vc_s.isdigit() else "0"
            prio = 0 if "new segment" in vt_s.lower() else 1
            if prio == 0:
                has_seg = True
            dt_suffix = f",{str(vdt).strip()}" if str(vdt).strip() else ""
            records.append((vp_i, prio, f"{vt_s},{vd_s},{vp_i},{vl_i},{ch_num}{dt_suffix}"))
    if not has_seg:
        dt_suffix = f",{seg_date}" if seg_date else ""
        records.append((1, 0, f"New Segment,,1,1,0{dt_suffix}"))
    for s_pos, s_len, s_lbl, s_ma in zip(
        scored_df["Position_Sample"].tolist(),
        scored_df["Length_Samples"].tolist(),
        export_stages,
        has_ma_list,
    ):
        ip = int(s_pos)
        lbl_out = (f"{s_lbl}+MA" if bool(s_ma) else s_lbl).replace(",", r"\1")
        records.append((ip, 2, f"Sleep Stage,{lbl_out},{ip},{int(s_len)},0"))
    records.sort(key=lambda x: (x[0], x[1]))
    fs_disp = int(round(fs_out)) if abs(fs_out - round(fs_out)) < 1e-6 else fs_out
    data_ref = str(scored_bundle.get("committed_data_file") or f"{scored_bundle['committed_stem']}.eeg")
    # BrainVision .vmrk DataFile= must reference the binary .eeg data file rather than .vhdr.
    if data_ref.lower().endswith(".vhdr"):
        data_ref = f"{data_ref[:-5]}.eeg"
    header_lines = [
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
    mk_lines = [f"Mk{mi}={r[2]}" for mi, r in enumerate(records, 1)]
    all_lines = header_lines + mk_lines
    return "\n".join(all_lines) + "\n", all_lines, len(records)


def _export_markers(
    fs_out: float,
    interval_ms: float,
    vmrk_df: pd.DataFrame,
    include_events: bool,
    scored_df: pd.DataFrame,
    export_stages: list[str],
    has_ma_list: list[bool],
) -> tuple[str, list[str], int]:
    """Serialize BrainVision Analyzer ``.Markers`` (``SamplingInterval`` in ms); returns ``(text, lines, n_records)``."""
    records: list[tuple[int, int, str]] = []
    if include_events and not vmrk_df.empty:
        for vt, vd, vp, vl, vc in zip(
            vmrk_df["Type"].tolist(),
            vmrk_df["Description"].tolist(),
            vmrk_df["Position"].tolist(),
            vmrk_df["Length"].tolist(),
            vmrk_df["Channel"].tolist(),
        ):
            vtype = str(vt).strip().replace(",", ";")
            if "sleep stage" in vtype.lower():
                continue
            vdesc = str(vd).strip().replace(",", ";")
            vpos = int(round(float(vp)))
            vlen = int(round(float(vl))) if str(vl).strip() else 1
            vchan = str(vc).strip().replace(",", ";") or "All"
            priority = 0 if "new segment" in vtype.lower() else 1
            records.append((vpos, priority, f"{vtype}, {vdesc}, {vpos}, {vlen}, {vchan}"))
    else:
        records.append((1, 0, "New Segment, , 1, 1, All"))

    for s_pos, s_len, s_lbl, s_ma in zip(
        scored_df["Position_Sample"].tolist(),
        scored_df["Length_Samples"].tolist(),
        export_stages,
        has_ma_list,
    ):
        ip = int(s_pos)
        lbl_out = f"Sleep stage {s_lbl}+MA" if bool(s_ma) else f"Sleep stage {s_lbl}"
        records.append((ip, 2, f"Sleep Stage, {lbl_out}, {ip}, {int(s_len)}, All"))

    records.sort(key=lambda x: (x[0], x[1]))
    fs_disp = int(round(fs_out)) if abs(fs_out - round(fs_out)) < 1e-6 else fs_out
    header_lines = [
        f"Sampling rate: {fs_disp} Hz, SamplingInterval: {interval_ms:g} ms",
        "Type, Description, Position, Length, Channel",
    ]
    all_lines = header_lines + [r[2] for r in records]
    return "\n".join(all_lines) + "\n", all_lines, len(records)


def build_export_content(
    fmt_key: str,
    use_rk: bool,
    include_events: bool,
    scored_bundle: dict[str, object],
    scored_df: pd.DataFrame,
) -> tuple[str, int, list[str], int, str]:
    """Serialize staging results for ``fmt_key`` and return ``(export_text, n_rows, all_lines, n_unscored, preview_str)``."""
    fs_out = float(scored_bundle["committed_fs"])  # type: ignore[arg-type]
    vmrk_df: pd.DataFrame = scored_bundle["committed_vmrk"]  # type: ignore[assignment]
    interval_ms = 1000.0 / fs_out
    has_ma_list = scored_df["Has_MA"].tolist() if "Has_MA" in scored_df.columns else [False] * len(scored_df)
    raw_finals = scored_df["Final_Stage"].tolist()
    export_stages = [map_stage_for_export(s, use_rk) for s in raw_finals]
    export_ints = [map_stage_to_int(s, use_rk) for s in raw_finals]

    if fmt_key == "txt":
        all_lines = [f"{st_int}\t{1 if bool(ma) else 0}" for st_int, ma in zip(export_ints, has_ma_list)]
        export_text = "\n".join(all_lines) + "\n"
        n_rows = len(all_lines)
    elif fmt_key == "bids_tsv":
        export_text, all_lines, n_rows = _export_bids_tsv(
            fs_out, vmrk_df, include_events, scored_df, export_stages, has_ma_list, use_rk
        )
    elif fmt_key == "mne_csv":
        export_text, all_lines, n_rows = _export_mne_csv(
            fs_out, vmrk_df, include_events, scored_bundle, scored_df, export_stages, has_ma_list
        )
    elif fmt_key == "rich_csv":
        rich_df = pd.DataFrame({
            "Epoch": scored_df["Epoch_Num"].tolist(),
            "Time_Start": scored_df["Time_Start"].tolist(),
            "Time_End": scored_df["Time_End"].tolist(),
            "Stage": export_stages,
            "Stage_Int": export_ints,
            "Has_MA": [bool(m) for m in has_ma_list],
            "Confidence_Pct": scored_df["Confidence_Pct"].tolist(),
            "Agreement_Pct": scored_df["Agreement_Pct"].tolist(),
            "Status": [_sanitize_export_status(s, use_rk) for s in scored_df["Status"].tolist()],
        })
        export_text = rich_df.to_csv(index=False, lineterminator="\n")
        all_lines = export_text.splitlines()
        n_rows = len(rich_df)
    elif fmt_key == "vmrk":
        export_text, all_lines, n_rows = _export_vmrk(
            fs_out, interval_ms, vmrk_df, include_events, scored_bundle, scored_df, export_stages, has_ma_list
        )
    else:
        export_text, all_lines, n_rows = _export_markers(
            fs_out, interval_ms, vmrk_df, include_events, scored_df, export_stages, has_ma_list
        )

    n_unscored = int((scored_df["Final_Stage"] == "UNS").sum())
    preview_head = "\n".join(all_lines[:15])
    preview_tail = "\n".join(all_lines[-5:]) if len(all_lines) > 20 else ""
    preview_str = preview_head + (f"\n...\n{preview_tail}" if preview_tail else "")
    return export_text, n_rows, all_lines, n_unscored, preview_str


def build_sidecar_payload(
    scored_bundle: dict[str, object],
    scored_df: pd.DataFrame,
    manual_edits: dict[int, str],
    ma_flags: set[int],
    target_stem: str,
) -> dict[str, object]:
    """Build JSON-serializable ``.onera.json`` sidecar dict (``fs`` in Hz, sorted 0-based edits/``+MA``, and config)."""
    exp_mode = str(scored_bundle.get("scoring_mode", "auto"))
    fs_out = float(scored_bundle["committed_fs"])  # type: ignore[arg-type]
    payload: dict[str, object] = {
        "stem": target_stem,
        "recording_id": str(scored_bundle["committed_recording_id"]),
        "scoring_mode": exp_mode,
        "n_epochs": int(len(scored_df)),
        "fs": fs_out,
        "manual_edits": {
            str(int(k)): str(v)
            for k, v in sorted((manual_edits or {}).items(), key=lambda kv: int(kv[0]))
        },
        "ma_flags": sorted(int(i) for i in (ma_flags or set())),
        "final_stages": [str(s) for s in scored_df["Final_Stage"].tolist()],
        "yasa_config": {
            "active_eegs": list(scored_bundle.get("active_eegs_used") or []),  # type: ignore[arg-type]
            "eog": scored_bundle.get("committed_eog"),
            "emg": scored_bundle.get("committed_emg"),
            "refs": list(scored_bundle.get("committed_refs") or []),  # type: ignore[arg-type]
            "thresh": float(scored_bundle.get("committed_thresh", 60.0)),  # type: ignore[arg-type]
        },
    }
    if exp_mode == "consensus":
        payload["consensus_config"] = dict(scored_bundle.get("consensus_meta") or {})  # type: ignore[arg-type]
    return payload
