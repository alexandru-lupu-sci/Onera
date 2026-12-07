"""Signal-processing, discovery, staging, spectral, topomap, and spectrogram engine for Onera PreAwakening."""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import csv
import datetime
import io
import json
import logging
import math
import os
from pathlib import Path
import re
from typing import Any
from xml.sax.saxutils import escape as xml_escape
import zipfile

# Must be set before importing mne to avoid Numba JIT startup overhead and packaging issues.
os.environ.setdefault("MNE_USE_NUMBA", "false")

import mne
from mne.viz.topomap import _GridData, _get_pos_outlines
import numpy as np
import pandas as pd
from scipy import optimize as scipy_optimize
from scipy import signal as scipy_signal
import yasa

from onera_scorer.eeg_io import (
    SUPPORTED_EEG_EXTS,
    _parse_stage_and_ma,
    extract_recording_events,
    get_recording_stem,
    parse_onera_session_json,
    read_raw_eeg,
)

_RE_MK_PREFIX = re.compile(r"^Mk\d+=")
_RE_MARKER_FS = re.compile(r"Sampling rate:\s*([\d.]+)\s*Hz", re.IGNORECASE)
_SKIP_ANNOT_SUFFIXES = (
    "-hypnogram.edf",
    "_hypnogram.edf",
    "-annot.fif",
    "_annot.fif",
    "-annot.fif.gz",
    "_annot.fif.gz",
)
_RAW_EXT_PRIORITY = {".vhdr": 0, ".edf": 1, ".bdf": 2, ".fif": 3, ".set": 4, ".gdf": 5}
_SYMBOLIC_STAGE_TOKENS = {
    "W", "WAKE", "N1", "S1", "N2", "S2", "N3", "S3", "S4", "REM", "R",
    "ART", "MT", "MOVEMENT", "MOVEMENT TIME", "UNS", "UNSCORED", "?",
}
_SCORING_STATUS_TOKENS = {"auto", "manual", "wake override", "flagged", "imported", "unscored"}
_STRIP_SCORING_SUFFIX_RE = re.compile(r"(?:_events|_annotations|_hypnogram|_scored|_scoring|_stages)$", re.IGNORECASE)
_STRIP_BIDS_MODALITY_RE = re.compile(r"_(?:eeg|ieeg|meg|psg)$", re.IGNORECASE)

STAGE_MAP: dict[str, str] = {
    "W": "W", "WAKE": "W",
    "S1": "N1", "N1": "N1",
    "S2": "N2", "N2": "N2",
    "S3": "N3", "S4": "N3", "N3": "N3",
    "REM": "REM", "R": "REM",
    "MT": "ART", "MOVEMENT": "ART", "ART": "ART",
    "?": "UNS", "UNS": "UNS", "UNSCORED": "UNS",
}

CLINICAL_BANDS: list[tuple[float, float, str]] = [
    (0.5, 4.0, "SWA"),
    (4.0, 8.0, "Theta"),
    (8.0, 12.0, "Alpha"),
    (11.0, 13.0, "Slow spindles"),
    (13.0, 15.0, "Fast spindles"),
    (15.0, 25.0, "Beta"),
]

STANDARD_BANDS: list[tuple[float, float, str]] = [
    (1.0, 4.0, "Delta"),
    (4.0, 8.0, "Theta"),
    (8.0, 12.0, "Alpha"),
    (12.0, 30.0, "Beta"),
    (30.0, 45.0, "Gamma"),
]

DEFAULT_REF_CANDIDATES: tuple[str, ...] = ("M1", "M2", "A1", "A2", "TP9", "TP10")

MARKER_PALETTE: list[str] = [
    "#4a739e", "#3f7d5c", "#387c78", "#5a6778",
    "#5c7ea0", "#4d8a6a", "#4e8b87", "#6b7788",
]


def sanitize_json_value(val: Any) -> Any:
    """Recursively convert NaN/Inf/NumPy scalars into strict-JSON-safe Python primitives."""
    if val is None:
        return None
    if isinstance(val, (bool, np.bool_)):
        return bool(val)
    if isinstance(val, (int, np.integer)):
        return int(val)
    if isinstance(val, (float, np.floating)):
        f = float(val)
        return f if math.isfinite(f) else None
    if isinstance(val, str):
        return val
    if isinstance(val, dict):
        return {str(k): sanitize_json_value(v) for k, v in val.items()}
    if isinstance(val, (list, tuple)):
        return [sanitize_json_value(v) for v in val]
    if isinstance(val, np.ndarray):
        return [sanitize_json_value(v) for v in val.tolist()]
    if pd.isna(val):
        return None
    return str(val)


def df_to_records(df: pd.DataFrame) -> dict[str, Any]:
    """Serialize a DataFrame into {columns, rows} with strict-JSON-safe cell values."""
    if df is None or df.empty:
        cols = list(df.columns) if df is not None else []
        return {"columns": [str(c) for c in cols], "rows": []}
    cols = [str(c) for c in df.columns]
    rows: list[dict[str, Any]] = []
    for rec in df.to_dict(orient="records"):
        rows.append({str(k): sanitize_json_value(v) for k, v in rec.items()})
    return {"columns": cols, "rows": rows}


def natural_sort_key(text: Any) -> tuple[tuple[int, int, str], ...]:
    """Sort strings naturally with numeric segments ordered numerically (e.g., DS2 before DS10)."""
    return tuple(
        (0, int(tok), "") if tok.isdigit() else (1, 0, tok.lower())
        for tok in re.split(r"(\d+)", str(text))
        if tok
    )


def _norm_fs_path(path_obj: Path | str) -> str:
    """Resolve and normalize path casing for case-insensitive matching across OSes."""
    try:
        return os.path.normcase(str(Path(path_obj).resolve()))
    except Exception:
        return os.path.normcase(str(path_obj))


def _get_marker_stem(path: Path) -> str:
    """Return marker filename stem, stripping compound .onera.json when present."""
    name = path.name
    if name.lower().endswith(".onera.json"):
        return name[:-11]
    return path.stem


def _norm_pair_stem(stem: str) -> str:
    """Normalize scoring/BIDS modality suffixes so scoring and raw stems pair cleanly."""
    s = stem.lower()
    s = _STRIP_SCORING_SUFFIX_RE.sub("", s)
    s = _STRIP_BIDS_MODALITY_RE.sub("", s)
    return s


def _classify_stage_token(desc: str, status: str = "", allow_numeric: bool = False) -> tuple[str | None, bool]:
    """Return (canonical_stage, has_ma) if token represents a sleep stage, else (None, False)."""
    s = str(desc or "").strip()
    if not s:
        return None, False
    st_low = str(status or "").strip().lower()
    if st_low == "event":
        return None, False
    has_sleep_prefix = bool(re.match(r"^Sleep\s*stage\s*[:\s]+", s, flags=re.IGNORECASE))
    if allow_numeric or has_sleep_prefix or st_low in _SCORING_STATUS_TOKENS:
        return _parse_stage_and_ma(s)
    base = re.sub(r"\s*\+\s*MA\s*$", "", s, flags=re.IGNORECASE).strip().upper()
    if base in _SYMBOLIC_STAGE_TOKENS:
        return _parse_stage_and_ma(s)
    return None, False


def _classify_marker_file(filepath: Path) -> str | None:
    """Inspect extension and header to identify supported scoring/marker files."""
    name_low = filepath.name.lower()
    sfx = filepath.suffix.lower()
    if sfx == ".markers":
        return "markers"
    if sfx == ".vmrk":
        return "vmrk"
    if name_low.endswith(".onera.json"):
        return "onera_json"
    if sfx not in (".tsv", ".csv", ".txt"):
        return None
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as fh:
            sample_lines: list[str] = []
            for _ in range(30):
                line = fh.readline()
                if not line:
                    break
                ls = line.lstrip("\ufeff").strip()
                if ls:
                    sample_lines.append(ls)
                    if sfx in (".tsv", ".csv"):
                        break
                    if len(sample_lines) >= 10:
                        break
    except Exception:
        return None

    if not sample_lines:
        return None
    first_low = sample_lines[0].lower()

    if sfx == ".tsv":
        if "\t" in sample_lines[0] and "onset" in first_low and any(
            k in first_low for k in ("trial_type", "description", "stage", "value")
        ):
            return "bids_tsv"
        return None

    if sfx == ".csv":
        if "," not in sample_lines[0]:
            return None
        if "epoch" in first_low and ("stage" in first_low or "stage_int" in first_low):
            return "rich_csv"
        if "onset" in first_low and ("description" in first_low or "trial_type" in first_low):
            return "mne_csv"
        return None

    # .txt: skip documentation/meta files and verify numeric/symbolic stage rows
    if filepath.stem.lower() in ("readme", "license", "requirements", "changelog", "notes"):
        return None
    checked = 0
    for ls in sample_lines:
        if ls.startswith(("#", ";", "//")):
            continue
        toks = [t for t in re.split(r"[\t,\s]+", ls) if t]
        if not toks or len(toks) > 3:
            return None
        canon, _ = _parse_stage_and_ma(toks[0])
        if canon is None:
            return None
        if len(toks) >= 2 and toks[1].strip().upper() not in ("0", "1", "TRUE", "FALSE", "YES", "NO", "MA", "+MA"):
            return None
        checked += 1
    return "txt" if checked > 0 else None


def detect_marker_fs(filepath: Path | None) -> int | None:
    """Read sampling rate from a .Markers/.vmrk header or .onera.json sidecar."""
    if filepath is None or not Path(filepath).is_file():
        return None
    p = Path(filepath)
    if p.name.lower().endswith(".onera.json") or p.suffix.lower() == ".json":
        try:
            data = json.loads(p.read_text(encoding="utf-8", errors="ignore").lstrip("\ufeff"))
            fs_val = data.get("fs") if isinstance(data, dict) else None
            if fs_val and float(fs_val) > 0:
                return int(round(float(fs_val)))
        except Exception:
            pass
        return None
    if p.suffix.lower() not in (".markers", ".vmrk"):
        return None
    try:
        with open(p, "r", encoding="utf-8", errors="ignore") as fh:
            for _ in range(30):
                line = fh.readline()
                if not line:
                    break
                match = _RE_MARKER_FS.search(line)
                if match:
                    return int(round(float(match.group(1))))
                ls = line.strip()
                if ls.lower().startswith("samplinginterval="):
                    val_us = float(ls.split("=", 1)[1].strip())
                    if val_us > 0:
                        return int(round(1_000_000.0 / val_us))
    except Exception:
        pass
    return None


def detect_vhdr_fs(vhdr_path: Path | None) -> int | None:
    """Read 'SamplingInterval=' (microseconds) from a BrainVision .vhdr file."""
    if vhdr_path is None or not Path(vhdr_path).is_file():
        return None
    try:
        with open(vhdr_path, "r", encoding="utf-8", errors="ignore") as fv:
            for line in fv:
                if line.strip().lower().startswith("samplinginterval="):
                    interval = float(line.split("=", 1)[1].strip())
                    if interval > 0:
                        return int(round(1_000_000.0 / interval))
    except Exception:
        pass
    return None


def detect_raw_fs(raw_path: Path | None, raw_hdr: Any = None) -> int | None:
    """Detect sampling rate from an open MNE Raw header or any supported EEG recording file."""
    if raw_hdr is not None:
        try:
            sf = float(raw_hdr.info["sfreq"])
            if sf > 0:
                return int(round(sf))
        except Exception:
            pass
    if raw_path is None or not Path(raw_path).is_file():
        return None
    rp = Path(raw_path)
    if rp.suffix.lower() == ".vhdr":
        vh_fs = detect_vhdr_fs(rp)
        if vh_fs is not None:
            return vh_fs
    try:
        hdr = read_raw_eeg(rp, preload=False)
        sf = float(hdr.info["sfreq"])
        if sf > 0:
            return int(round(sf))
    except Exception:
        pass
    return None


def resolve_raw_vmrk(vhdr_path: Path | None) -> Path | None:
    """Resolve the companion .vmrk marker file for a given .vhdr header."""
    if vhdr_path is None:
        return None
    vp = Path(vhdr_path)
    parent = vp.parent
    try:
        if vp.is_file():
            with open(vp, "r", encoding="utf-8", errors="ignore") as fv:
                for line in fv:
                    ls = line.strip()
                    if ls.lower().startswith("markerfile="):
                        mval = ls.split("=", 1)[1].strip()
                        if mval:
                            for cand in (parent / mval, parent / Path(mval).name):
                                if cand.is_file():
                                    return cand
    except Exception:
        pass
    exact = vp.with_suffix(".vmrk")
    if exact.is_file():
        return exact
    try:
        stem_low = vp.stem.lower()
        for f in sorted(parent.iterdir()):
            if f.is_file() and f.suffix.lower() == ".vmrk" and f.stem.lower() == stem_low:
                return f
    except Exception:
        pass
    return None


def resolve_raw_events_companion(raw_path: Path | None) -> Path | None:
    """Resolve companion .vmrk (for .vhdr) or BIDS *_events.tsv (for other EEG formats)."""
    if raw_path is None:
        return None
    rp = Path(raw_path)
    if rp.suffix.lower() == ".vhdr":
        return resolve_raw_vmrk(rp)
    rec_stem = get_recording_stem(rp)
    bids_base = _STRIP_BIDS_MODALITY_RE.sub("", rec_stem)
    for cand_name in (f"{bids_base}_events.tsv", f"{rec_stem}_events.tsv"):
        cp = rp.parent / cand_name
        if cp.is_file():
            return cp
    return None


def _scan_tsv_or_csv_labels(filepath: Path, delimiter: str) -> set[str]:
    """Collect unique non-stage event descriptions from a BIDS .tsv or MNE .csv file."""
    labels: set[str] = set()
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as fh:
            text = fh.read().lstrip("\ufeff")
        reader = csv.DictReader(io.StringIO(text), delimiter=delimiter)
        fmap = {str(f).strip().lower(): f for f in (reader.fieldnames or [])}
        desc_col = fmap.get("trial_type") or fmap.get("description") or fmap.get("value")
        status_col = fmap.get("status")
        if not desc_col:
            return labels
        for row in reader:
            dval = str(row.get(desc_col, "")).strip()
            if not dval or dval.lower() == "n/a":
                continue
            sval = str(row.get(status_col, "")).strip() if status_col else ""
            canon, _ = _classify_stage_token(dval, status=sval, allow_numeric=False)
            if canon is None:
                labels.add(dval)
    except Exception:
        pass
    return labels


def _scan_bv_labels(filepath: Path) -> tuple[int | None, set[str]]:
    """Fast line scan of a .Markers or .vmrk file for sampling rate and non-stage descriptions."""
    fs_val: int | None = None
    labels: set[str] = set()
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as fh:
            for lno, line in enumerate(fh):
                if fs_val is None and lno < 15:
                    m_fs = _RE_MARKER_FS.search(line)
                    if m_fs:
                        fs_val = int(round(float(m_fs.group(1))))
                ls = line.strip()
                if not ls or ls[0] in (";", "["):
                    continue
                if ls.startswith(("Sampling rate", "Brain Vision", "DataFile", "MarkerFile", "Codepage", "Type")):
                    continue
                if ls.startswith("Mk"):
                    ls = _RE_MK_PREFIX.sub("", ls, count=1)
                parts = ls.split(",", 2)
                if len(parts) >= 2:
                    t_low = parts[0].lower()
                    if "sleep stage" in t_low or "new segment" in t_low:
                        continue
                    desc = parts[1].strip()
                    if desc:
                        labels.add(desc)
    except Exception:
        pass
    return fs_val, labels


def scan_marker_file_fast(
    filepath: Path | None,
    raw_path: Path | None = None,
    vmrk_path: Path | None = None,
) -> tuple[int | None, set[str]]:
    """Extract sampling rate and unique non-stage marker descriptions across all supported formats."""
    fs_val: int | None = detect_marker_fs(filepath) if filepath is not None else None
    labels: set[str] = set()

    if filepath is not None and Path(filepath).is_file():
        fp = Path(filepath)
        fmt = _classify_marker_file(fp)
        if fmt in ("markers", "vmrk"):
            bv_fs, bv_lbls = _scan_bv_labels(fp)
            if fs_val is None:
                fs_val = bv_fs
            labels.update(bv_lbls)
        elif fmt == "bids_tsv":
            labels.update(_scan_tsv_or_csv_labels(fp, "\t"))
        elif fmt == "mne_csv":
            labels.update(_scan_tsv_or_csv_labels(fp, ","))

    # Stage-only files (.txt, rich_csv, .onera.json) or marker-less raw files fall back to companion/embedded events.
    if not labels and vmrk_path is not None and Path(vmrk_path).is_file():
        vp = Path(vmrk_path)
        if filepath is None or _norm_fs_path(vp) != _norm_fs_path(filepath):
            if vp.suffix.lower() == ".tsv":
                labels.update(_scan_tsv_or_csv_labels(vp, "\t"))
            else:
                bv_fs, bv_lbls = _scan_bv_labels(vp)
                if fs_val is None:
                    fs_val = bv_fs
                labels.update(bv_lbls)

    if not labels and raw_path is not None and Path(raw_path).is_file():
        rp = Path(raw_path)
        if rp.suffix.lower() != ".vhdr":
            try:
                raw_hdr = read_raw_eeg(rp, preload=False)
                if fs_val is None:
                    sf = float(raw_hdr.info["sfreq"])
                    if sf > 0:
                        fs_val = int(round(sf))
                for ann in (getattr(raw_hdr, "annotations", None) or []):
                    desc = str(ann.get("description", "")).strip()
                    if not desc:
                        continue
                    canon, _ = _classify_stage_token(desc, allow_numeric=False)
                    if canon is None:
                        labels.add(desc)
            except Exception:
                pass

    return fs_val, labels


def read_brainvision_markers(filepath: Path) -> pd.DataFrame:
    """Parse BrainVision marker files (.Markers or .vmrk) into a sorted DataFrame."""
    rows: list[list[str]] = []
    with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            line_s = line.strip()
            if not line_s or line_s[0] in (";", "["):
                continue
            if line_s.startswith(("Sampling rate", "Brain Vision", "DataFile", "MarkerFile", "Codepage", "Type")):
                continue
            if line_s.startswith("Mk"):
                line_s = _RE_MK_PREFIX.sub("", line_s, count=1)
            parts = [p.strip() for p in line_s.split(",")]
            if len(parts) >= 5:
                rows.append(parts[:5])

    df = pd.DataFrame(rows, columns=["Type", "Description", "Position", "Length", "Channel"])
    df["Position"] = pd.to_numeric(df["Position"], errors="coerce")
    df["Length"] = pd.to_numeric(df["Length"], errors="coerce")
    df["Description"] = df["Description"].astype(str).str.strip()
    df["Type"] = df["Type"].astype(str).str.strip()
    return df.dropna(subset=["Position"]).sort_values("Position").reset_index(drop=True)


def _extract_raw_non_stage_events(
    raw_path: Path | None,
    raw_hdr: Any,
    fs: float,
) -> pd.DataFrame:
    """Extract non-stage experimental/event rows from a raw recording (embedded annotations, .vmrk, or *_events.tsv)."""
    empty = pd.DataFrame(columns=["Type", "Description", "Position", "Length", "Channel", "Date"])
    if raw_path is None or not Path(raw_path).is_file():
        return empty
    rp = Path(raw_path)
    hdr = raw_hdr
    if hdr is None:
        try:
            hdr = read_raw_eeg(rp, preload=False)
        except Exception:
            return empty
    try:
        ev_df, _ = extract_recording_events(rp, hdr, float(fs))
    except Exception:
        return empty
    if ev_df.empty:
        return empty

    keep_rows: list[dict[str, Any]] = []
    for _, r in ev_df.iterrows():
        rtype = str(r.get("Type", "")).strip()
        desc = str(r.get("Description", "")).strip()
        if not desc or "sleep stage" in rtype.lower() or "new segment" in rtype.lower():
            continue
        canon, _ = _classify_stage_token(desc, allow_numeric=False)
        if canon is not None:
            continue
        keep_rows.append(dict(r))
    if not keep_rows:
        return empty
    return pd.DataFrame(keep_rows, columns=["Type", "Description", "Position", "Length", "Channel", "Date"])


def _stage_rows_from_list(
    stages: list[str],
    ma_indices: set[int],
    fs: float,
) -> list[list[Any]]:
    """Build 30 s Sleep Stage marker rows from an epoch list."""
    fs_f = float(fs) if fs > 0 else 500.0
    ep_len = max(1, int(round(30.0 * fs_f)))
    rows: list[list[Any]] = []
    for ep_idx, st in enumerate(stages):
        lbl = f"{st}+MA" if ep_idx in ma_indices else st
        pos = max(1, int(round(ep_idx * 30.0 * fs_f)) + 1)
        rows.append(["Sleep Stage", lbl, pos, ep_len, "All", ""])
    return rows


def read_session_markers(
    marker_path: Path | None,
    raw_path: Path | None = None,
    fs: float = 500.0,
    raw_hdr: Any = None,
) -> pd.DataFrame:
    """Parse any supported scoring/marker file and merge raw recording events when needed."""
    cols = ["Type", "Description", "Position", "Length", "Channel", "Date"]
    fs_f = float(fs) if fs and float(fs) > 0 else 500.0

    if marker_path is not None and Path(marker_path).is_file():
        mp = Path(marker_path)
        fmt = _classify_marker_file(mp)

        if fmt in ("markers", "vmrk"):
            df = read_brainvision_markers(mp)
            if "Date" not in df.columns:
                df["Date"] = ""
            has_non_stage = not df.empty and (
                ~df["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)
            ).any()
            if not has_non_stage and raw_path is not None:
                raw_ev = _extract_raw_non_stage_events(raw_path, raw_hdr, fs_f)
                if not raw_ev.empty:
                    df = pd.concat([df, raw_ev], ignore_index=True)
            return (
                df.dropna(subset=["Position"])
                .sort_values("Position", kind="stable")
                .reset_index(drop=True)
            )

        rows: list[list[Any]] = []
        need_raw_events = False

        if fmt == "bids_tsv":
            text = mp.read_bytes().decode("utf-8", errors="ignore").lstrip("\ufeff")
            reader = csv.DictReader(io.StringIO(text), delimiter="\t")
            fmap = {str(f).strip().lower(): f for f in (reader.fieldnames or [])}
            on_c = fmap.get("onset")
            dur_c = fmap.get("duration")
            desc_c = fmap.get("trial_type") or fmap.get("description") or fmap.get("stage") or fmap.get("value")
            ma_c = fmap.get("micro_arousal") or fmap.get("has_ma") or fmap.get("ma")
            stat_c = fmap.get("status")
            has_event_rows = False
            ep_fallback = 0
            for row in reader:
                dval = str(row.get(desc_c, "")).strip() if desc_c else ""
                if not dval or dval.lower() == "n/a":
                    continue
                sval = str(row.get(stat_c, "")).strip() if stat_c else ""
                ons = None
                if on_c:
                    try:
                        ons = float(str(row.get(on_c, "")).strip())
                    except Exception:
                        ons = None
                try:
                    durs = float(str(row.get(dur_c, "0")).strip()) if dur_c else 30.0
                except Exception:
                    durs = 30.0
                canon, has_ma0 = _classify_stage_token(dval, status=sval, allow_numeric=False)
                if canon is not None:
                    if ons is None:
                        ons = ep_fallback * 30.0
                    ep_fallback += 1
                    has_ma1 = bool(ma_c and str(row.get(ma_c, "")).strip().upper() in ("1", "TRUE", "YES", "MA", "+MA"))
                    lbl = f"{canon}+MA" if (has_ma0 or has_ma1) else canon
                    pos = max(1, int(round(ons * fs_f)) + 1)
                    length = max(1, int(round((durs if durs > 0 else 30.0) * fs_f)))
                    rows.append(["Sleep Stage", lbl, pos, length, "All", ""])
                else:
                    if ons is None:
                        continue
                    has_event_rows = True
                    pos = max(1, int(round(ons * fs_f)) + 1)
                    length = max(1, int(round(max(0.0, durs) * fs_f)))
                    rows.append(["Event", dval, pos, length, "All", ""])
            need_raw_events = not has_event_rows

        elif fmt == "mne_csv":
            text = mp.read_bytes().decode("utf-8", errors="ignore").lstrip("\ufeff")
            reader = csv.DictReader(io.StringIO(text))
            fmap = {str(f).strip().lower(): f for f in (reader.fieldnames or [])}
            rows_list = list(reader)
            on_c = fmap.get("onset")
            dur_c = fmap.get("duration")
            desc_c = fmap.get("description") or fmap.get("trial_type")
            parsed_onsets: list[tuple[str, Any]] = []
            for row in rows_list:
                raw_on = str(row.get(on_c, "")).strip() if on_c else ""
                try:
                    parsed_onsets.append(("float", float(raw_on)))
                except Exception:
                    try:
                        parsed_onsets.append(("ts", datetime.datetime.fromisoformat(raw_on.replace("Z", "+00:00"))))
                    except Exception:
                        parsed_onsets.append(("none", 0.0))
            ts_vals = [v for k, v in parsed_onsets if k == "ts"]
            t0 = min(ts_vals) if ts_vals else None
            has_event_rows = False
            for row, (okind, oval) in zip(rows_list, parsed_onsets):
                if okind == "none" or not desc_c:
                    continue
                dval = str(row.get(desc_c, "")).strip()
                if not dval:
                    continue
                sec = float(oval) if okind == "float" else (oval - t0).total_seconds()
                try:
                    durs = float(str(row.get(dur_c, "0")).strip()) if dur_c else 30.0
                except Exception:
                    durs = 30.0
                canon, has_ma = _classify_stage_token(dval, allow_numeric=False)
                if canon is not None:
                    lbl = f"{canon}+MA" if has_ma else canon
                    pos = max(1, int(round(sec * fs_f)) + 1)
                    length = max(1, int(round((durs if durs > 0 else 30.0) * fs_f)))
                    rows.append(["Sleep Stage", lbl, pos, length, "All", ""])
                else:
                    has_event_rows = True
                    pos = max(1, int(round(sec * fs_f)) + 1)
                    length = max(1, int(round(max(0.0, durs) * fs_f)))
                    rows.append(["Event", dval, pos, length, "All", ""])
            need_raw_events = not has_event_rows

        elif fmt == "rich_csv":
            text = mp.read_bytes().decode("utf-8", errors="ignore").lstrip("\ufeff")
            reader = csv.DictReader(io.StringIO(text))
            fmap = {str(f).strip().lower(): f for f in (reader.fieldnames or [])}
            ep_c = fmap.get("epoch")
            st_c = fmap.get("stage") or fmap.get("stage_int")
            ma_c = fmap.get("has_ma") or fmap.get("micro_arousal") or fmap.get("ma")
            ep_len = max(1, int(round(30.0 * fs_f)))
            for ri, row in enumerate(reader):
                if not st_c:
                    continue
                canon, has_ma0 = _classify_stage_token(str(row.get(st_c, "")), allow_numeric=True)
                if canon is None:
                    continue
                try:
                    ep_idx = int(float(str(row.get(ep_c, ri + 1)).strip())) - 1 if ep_c else ri
                except Exception:
                    ep_idx = ri
                if ep_idx < 0:
                    continue
                has_ma1 = bool(ma_c and str(row.get(ma_c, "")).strip().upper() in ("1", "TRUE", "YES", "MA", "+MA"))
                lbl = f"{canon}+MA" if (has_ma0 or has_ma1) else canon
                pos = max(1, int(round(ep_idx * 30.0 * fs_f)) + 1)
                rows.append(["Sleep Stage", lbl, pos, ep_len, "All", ""])
            need_raw_events = True

        elif fmt == "txt":
            text = mp.read_bytes().decode("utf-8", errors="ignore").lstrip("\ufeff")
            stages_list: list[str] = []
            ma_set: set[int] = set()
            for line in text.splitlines():
                ls = line.strip()
                if not ls or ls.startswith(("#", ";", "//")):
                    continue
                toks = [t for t in re.split(r"[\t,\s]+", ls) if t]
                if not toks:
                    continue
                canon, has_ma0 = _parse_stage_and_ma(toks[0])
                if canon is None:
                    continue
                has_ma1 = len(toks) >= 2 and toks[1].strip().upper() in ("1", "TRUE", "YES", "MA", "+MA")
                idx_ep = len(stages_list)
                stages_list.append(canon)
                if has_ma0 or has_ma1:
                    ma_set.add(idx_ep)

            # Restore UNS vs W from companion .onera.json sidecar when available.
            sidecar_cands = [mp.parent / ".onera_sessions" / f"{mp.stem}.onera.json"]
            if raw_path is not None:
                sidecar_cands.append(Path(raw_path).parent / ".onera_sessions" / f"{mp.stem}.onera.json")
            for sc_path in sidecar_cands:
                if sc_path.is_file():
                    try:
                        sc = parse_onera_session_json(sc_path.read_bytes(), len(stages_list))
                        sc_finals = sc.get("final_stages")
                        if isinstance(sc_finals, list):
                            for si in range(min(len(stages_list), len(sc_finals))):
                                if stages_list[si] == "W" and sc_finals[si] == "UNS":
                                    stages_list[si] = "UNS"
                        break
                    except Exception:
                        pass
            rows.extend(_stage_rows_from_list(stages_list, ma_set, fs_f))
            need_raw_events = True

        elif fmt == "onera_json":
            raw_bytes = mp.read_bytes()
            data_peek = json.loads(raw_bytes.decode("utf-8", errors="ignore").lstrip("\ufeff"))
            n_est = max(
                len(data_peek.get("final_stages") or []),
                int(data_peek.get("n_epochs") or 0),
                max((int(k) + 1 for k in (data_peek.get("manual_edits") or {}).keys() if str(k).isdigit()), default=0),
            )
            sc = parse_onera_session_json(raw_bytes, max(1, n_est))
            sc_finals = sc.get("final_stages")
            stages_list = list(sc_finals) if isinstance(sc_finals, list) else ["UNS"] * max(1, n_est)
            for ek, ev in dict(sc.get("manual_edits") or {}).items():
                if 0 <= int(ek) < len(stages_list):
                    stages_list[int(ek)] = str(ev)
            ma_set = set(int(i) for i in (sc.get("ma_flags") or set()))
            rows.extend(_stage_rows_from_list(stages_list, ma_set, fs_f))
            need_raw_events = True

        df = pd.DataFrame(rows, columns=cols)
        if need_raw_events and raw_path is not None:
            raw_ev = _extract_raw_non_stage_events(raw_path, raw_hdr, fs_f)
            if not raw_ev.empty:
                df = pd.concat([df, raw_ev], ignore_index=True)
        if df.empty:
            return pd.DataFrame(columns=cols)
        df["Position"] = pd.to_numeric(df["Position"], errors="coerce")
        df["Length"] = pd.to_numeric(df["Length"], errors="coerce").fillna(1)
        df["Type"] = df["Type"].astype(str).str.strip()
        df["Description"] = df["Description"].astype(str).str.strip()
        return df.dropna(subset=["Position"]).sort_values("Position", kind="stable").reset_index(drop=True)

    # Raw-only recording: extract embedded MNE annotations and companion events directly.
    if raw_path is not None and Path(raw_path).is_file():
        hdr = raw_hdr if raw_hdr is not None else read_raw_eeg(raw_path, preload=False)
        ev_df, _ = extract_recording_events(raw_path, hdr, fs_f)
        if ev_df.empty:
            return pd.DataFrame(columns=cols)
        out_rows: list[dict[str, Any]] = []
        for _, r in ev_df.iterrows():
            row_d = dict(r)
            desc = str(row_d.get("Description", "")).strip()
            rtype = str(row_d.get("Type", "")).strip()
            canon, has_ma = _classify_stage_token(desc, allow_numeric=False)
            if canon is not None or "sleep stage" in rtype.lower():
                if canon is None:
                    canon, has_ma = _parse_stage_and_ma(desc)
                if canon is not None:
                    row_d["Type"] = "Sleep Stage"
                    row_d["Description"] = f"{canon}+MA" if has_ma else canon
            out_rows.append(row_d)
        df = pd.DataFrame(out_rows, columns=cols)
        df["Position"] = pd.to_numeric(df["Position"], errors="coerce")
        df["Length"] = pd.to_numeric(df["Length"], errors="coerce").fillna(1)
        return df.dropna(subset=["Position"]).sort_values("Position", kind="stable").reset_index(drop=True)

    return pd.DataFrame(columns=cols)


def get_raw_marker_offset_sec(
    df_markers: pd.DataFrame,
    raw_vmrk_path: Path | None,
    marker_fs: float,
    raw_fs: float | None = None,
    marker_path: Path | None = None,
) -> float:
    """Compute time offset (s) between a cropped .Markers file and the uncropped raw .vmrk/.eeg recording."""
    if df_markers.empty or raw_vmrk_path is None:
        return 0.0
    if marker_path is None or Path(marker_path).suffix.lower() != ".markers":
        return 0.0
    vmrk_p = Path(raw_vmrk_path)
    if not vmrk_p.is_file() or vmrk_p.suffix.lower() != ".vmrk":
        return 0.0
    if _norm_fs_path(marker_path) == _norm_fs_path(vmrk_p):
        return 0.0
    try:
        df_vmrk = read_brainvision_markers(vmrk_p)
        if df_vmrk.empty:
            return 0.0
    except Exception:
        return 0.0

    r_fs = float(raw_fs) if raw_fs is not None else float(marker_fs)
    m_fs = float(marker_fs)
    m_non_stage = df_markers[~df_markers["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)]
    v_non_stage = df_vmrk[~df_vmrk["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)]
    if m_non_stage.empty or v_non_stage.empty:
        return 0.0

    # BrainVision Analyzer exports often crop .Markers at LightsOff while raw .vmrk remains uncropped.
    # Match the first shared normalized non-stage anchor (1-based positions) in O(N + M) to recover the shift.
    v_norms = v_non_stage["Description"].str.lower().str.replace(r"[\s_\-]+", "", regex=True)
    first_vmrk_pos: dict[str, float] = {}
    for vn, vp in zip(v_norms, v_non_stage["Position"]):
        if vn and vn not in first_vmrk_pos:
            first_vmrk_pos[vn] = float(vp)

    m_norms = m_non_stage["Description"].str.lower().str.replace(r"[\s_\-]+", "", regex=True)
    for mn, mp_pos in zip(m_norms, m_non_stage["Position"]):
        if not mn:
            continue
        if mn in first_vmrk_pos:
            t_m = (float(mp_pos) - 1.0) / m_fs
            t_v = (first_vmrk_pos[mn] - 1.0) / r_fs
            return max(0.0, float(t_v - t_m))  # Guard against mismatched anchors producing negative shifts.
    return 0.0


def scan_sessions(raw_root: Path, marker_root: Path) -> dict[str, dict[str, Any]]:
    """Recursively scan supported raw EEG and scoring/marker folders, pair them automatically, and sort naturally."""
    raw_root = Path(raw_root)
    marker_root = Path(marker_root)

    raw_candidates: list[tuple[int, str, Path]] = []
    if raw_root.exists():
        for dp, dnames, fnames in os.walk(raw_root):
            dnames[:] = sorted(d for d in dnames if not d.startswith("."))
            for fn in sorted(fnames):
                if fn.startswith("."):
                    continue
                low = fn.lower()
                if low.endswith(_SKIP_ANNOT_SUFFIXES):
                    continue
                vp = Path(dp) / fn
                ext = ".fif" if low.endswith(".fif.gz") else vp.suffix.lower()
                if low.endswith(".fif.gz") or ext in SUPPORTED_EEG_EXTS:
                    prio = _RAW_EXT_PRIORITY.get(ext, 9)
                    raw_candidates.append((prio, low, vp))

    raw_dedup: dict[tuple[str, str], Path] = {}
    for _prio, _fl, vp in sorted(raw_candidates, key=lambda x: (x[0], x[1])):
        dk = (os.path.normcase(str(vp.parent)), get_recording_stem(vp).lower())
        raw_dedup.setdefault(dk, vp)

    # Entry tuple: (rel_dir_key, stem_low, norm_stem, raw_path, companion_events_path, rel_posix)
    raw_entries: list[tuple[str, str, str, Path, Path | None, str]] = []
    raw_by_rel_stem: dict[tuple[str, str], tuple[str, str, str, Path, Path | None, str]] = {}
    raw_by_rel_norm: dict[tuple[str, str], list[tuple[str, str, str, Path, Path | None, str]]] = {}
    raw_by_stem: dict[str, list[tuple[str, str, str, Path, Path | None, str]]] = {}
    raw_by_norm: dict[str, list[tuple[str, str, str, Path, Path | None, str]]] = {}

    for vp in sorted(raw_dedup.values(), key=lambda p: natural_sort_key(p.as_posix())):
        rel_dir_path = vp.parent.relative_to(raw_root)
        rel_dir_key = "" if rel_dir_path == Path(".") else rel_dir_path.as_posix().lower()
        stem_low = get_recording_stem(vp).lower()
        norm_s = _norm_pair_stem(stem_low)
        rel_posix = vp.relative_to(raw_root).as_posix()
        ent = (rel_dir_key, stem_low, norm_s, vp, resolve_raw_events_companion(vp), rel_posix)
        raw_entries.append(ent)
        raw_by_rel_stem[(rel_dir_key, stem_low)] = ent
        raw_by_rel_norm.setdefault((rel_dir_key, norm_s), []).append(ent)
        raw_by_stem.setdefault(stem_low, []).append(ent)
        raw_by_norm.setdefault(norm_s, []).append(ent)

    fmt_priority = {
        "markers": 0,
        "bids_tsv": 1,
        "mne_csv": 2,
        "rich_csv": 3,
        "txt": 4,
        "vmrk": 5,
        "onera_json": 6,
    }
    marker_raw: list[tuple[int, str, Path, str]] = []
    primary_stems: set[tuple[str, str]] = set()

    if marker_root.exists():
        for dp, dnames, fnames in os.walk(marker_root):
            dnames[:] = sorted(d for d in dnames if not d.startswith(".") or d == ".onera_sessions")
            is_sidecar_dir = Path(dp).name == ".onera_sessions"
            for fn in fnames:
                if fn.startswith("."):
                    continue
                mp = Path(dp) / fn
                fmt = _classify_marker_file(mp)
                if fmt is None:
                    continue
                if fmt != "onera_json" and not is_sidecar_dir:
                    primary_stems.add((os.path.normcase(str(mp.parent)), _get_marker_stem(mp).lower()))
                marker_raw.append((fmt_priority.get(fmt, 9), fn.lower(), mp, fmt))

    marker_dedup: dict[tuple[str, str], tuple[Path, str]] = {}
    for _prio, _fl, mp, fmt in sorted(marker_raw, key=lambda x: (x[0], x[1])):
        # Skip .onera_sessions/<stem>.onera.json when a primary scoring file exists in the parent directory.
        if fmt == "onera_json" and mp.parent.name == ".onera_sessions":
            if (os.path.normcase(str(mp.parent.parent)), _get_marker_stem(mp).lower()) in primary_stems:
                continue
        dk = (os.path.normcase(str(mp.parent)), _get_marker_stem(mp).lower())
        marker_dedup.setdefault(dk, (mp, fmt))

    seps = ("_", "-", ".", " ")

    def _pair_raw(m_path: Path):
        """Pair a marker/scoring file to its raw EEG across rel+stem, rel+norm, stem/norm, prefix, and 2-token tiers."""
        if not raw_entries:
            return None
        m_rel = m_path.relative_to(marker_root)
        m_rel_dir = "" if m_rel.parent == Path(".") else m_rel.parent.as_posix().lower()
        if m_path.parent.name == ".onera_sessions" and m_rel.parent != Path("."):
            parent_rel = m_rel.parent.parent
            m_rel_dir = "" if parent_rel == Path(".") else parent_rel.as_posix().lower()
        m_stem = _get_marker_stem(m_path).lower()
        m_norm = _norm_pair_stem(m_stem)
        m_parent = (m_path.parent.parent if m_path.parent.name == ".onera_sessions" else m_path.parent).name.lower()

        if (m_rel_dir, m_stem) in raw_by_rel_stem:
            return raw_by_rel_stem[(m_rel_dir, m_stem)]

        if (m_rel_dir, m_norm) in raw_by_rel_norm:
            cands = raw_by_rel_norm[(m_rel_dir, m_norm)]
            return min(cands, key=lambda v: (natural_sort_key(v[5]), v[5]))

        if m_stem in raw_by_stem:
            cands = raw_by_stem[m_stem]
            return min(
                cands,
                key=lambda v: (0 if v[3].parent.name.lower() == m_parent else 1, natural_sort_key(v[5]), v[5]),
            )

        if m_norm in raw_by_norm:
            cands = raw_by_norm[m_norm]
            return min(
                cands,
                key=lambda v: (
                    0 if v[0] == m_rel_dir else 1,
                    0 if v[3].parent.name.lower() == m_parent else 1,
                    natural_sort_key(v[5]),
                    v[5],
                ),
            )

        t2 = [
            v for v in raw_entries
            if any(m_stem.startswith(v[1] + s) for s in seps)
            or any(v[1].startswith(m_stem + s) for s in seps)
            or any(m_norm.startswith(v[2] + s) for s in seps)
            or any(v[2].startswith(m_norm + s) for s in seps)
        ]
        if t2:
            return min(
                t2,
                key=lambda v: (
                    0 if v[0] == m_rel_dir else 1,
                    -min(len(m_norm), len(v[2])),
                    0 if v[3].parent.name.lower() == m_parent else 1,
                    natural_sort_key(v[5]),
                    v[5],
                ),
            )

        m_p = m_norm.split("_", 2)
        if len(m_p) >= 2 and m_p[0] and m_p[1]:
            t3 = [
                v for v in raw_entries
                if len(v[2].split("_", 2)) >= 2 and v[2].split("_", 2)[:2] == m_p[:2]
            ]
            if t3:
                return min(
                    t3,
                    key=lambda v: (
                        0 if v[0] == m_rel_dir else 1,
                        0 if v[3].parent.name.lower() == m_parent else 1,
                        natural_sort_key(v[5]),
                        v[5],
                    ),
                )
        return None

    # Suppress companion raw .vmrk / *_events.tsv once another primary scoring file claims the same raw recording.
    paired_list: list[tuple[Path, str, tuple[str, str, str, Path, Path | None, str] | None]] = []
    claimed_companions: set[str] = set()
    claimed_raw_paths: set[str] = set()
    for mp, fmt in marker_dedup.values():
        mv = _pair_raw(mp)
        paired_list.append((mp, fmt, mv))
        if mv is not None:
            claimed_raw_paths.add(_norm_fs_path(mv[3]))
            if mv[4] is not None and _norm_fs_path(mp) != _norm_fs_path(mv[4]):
                claimed_companions.add(_norm_fs_path(mv[4]))

    catalog_items: list[tuple[str, dict[str, Any]]] = []
    for mp, fmt, mv in paired_list:
        if fmt in ("vmrk", "bids_tsv") and _norm_fs_path(mp) in claimed_companions:
            continue
        rel = mp.relative_to(marker_root)
        rec_id = mp.name if rel.parent == Path(".") else rel.as_posix()
        disp = _get_marker_stem(mp) if rel.parent == Path(".") else rel.with_suffix("").as_posix()
        if disp.lower().endswith(".onera"):
            disp = disp[:-6]
        raw_p = mv[3] if mv is not None else None
        comp_p = mv[4] if mv is not None else None
        catalog_items.append((
            rec_id,
            {
                "id": rec_id,
                "label": disp,
                "marker_path": mp,
                "marker_format": fmt,
                "raw_path": raw_p,
                "vhdr_path": raw_p,  # backward-compatible alias
                "vmrk_path": comp_p,
            },
        ))

    # Expose unclaimed raw recordings (e.g., EDF/FIF/BDF/SET/GDF with embedded annotations) as direct sessions.
    same_root = _norm_fs_path(raw_root) == _norm_fs_path(marker_root)
    no_external_markers = len(paired_list) == 0
    for ent in raw_entries:
        raw_p = ent[3]
        if _norm_fs_path(raw_p) in claimed_raw_paths:
            continue
        if not (same_root or no_external_markers):
            continue
        rec_id = ent[5]
        disp = get_recording_stem(raw_p)
        if raw_p.parent != raw_root:
            rel_p = raw_p.parent.relative_to(raw_root).as_posix()
            disp = f"{rel_p}/{disp}"
        catalog_items.append((
            rec_id,
            {
                "id": rec_id,
                "label": disp,
                "marker_path": None,
                "marker_format": "embedded",
                "raw_path": raw_p,
                "vhdr_path": raw_p,
                "vmrk_path": ent[4],
            },
        ))

    catalog_items.sort(key=lambda kv: (natural_sort_key(kv[0]), kv[0]))
    return dict(catalog_items)


def make_marker_abbrev(name: str, used: set[str]) -> str:
    """Create a short, unique abbreviation (e.g., 'Stop_DreamReport' -> 'SpDR')."""
    words = name.replace("_", " ").replace("-", " ").split()
    if not words:
        base = "M"
    elif len(words) == 1:
        w = words[0]
        caps = [c for c in w if c.isupper()]
        base = "".join(caps) if len(caps) >= 2 else w[:3].upper()
    else:
        parts = []
        for w in words:
            w_low = w.lower()
            if w_low == "start":
                parts.append("St")
            elif w_low == "stop":
                parts.append("Sp")
            else:
                caps = [c for c in w if c.isupper()]
                parts.append("".join(caps) if len(caps) >= 2 else w[0].upper())
        base = "".join(parts)

    candidate = base
    counter = 2
    while candidate in used:
        candidate = f"{base}{counter}"
        counter += 1
    used.add(candidate)
    return candidate


def parse_recording_start_time(
    raw_vmrk_path: Path | None,
    marker_path: Path | None,
    offset_hours: float,
    raw_offset_sec: float,
    meas_date: datetime.datetime | None = None,
) -> tuple[str | None, float | None]:
    """Read 'New Segment' timestamp or MNE meas_date and return (ISO string, seconds since midnight)."""
    vmrk_file = raw_vmrk_path or marker_path
    if vmrk_file is not None and Path(vmrk_file).is_file() and Path(vmrk_file).suffix.lower() in (".vmrk", ".markers"):
        try:
            with open(vmrk_file, "r", encoding="utf-8", errors="ignore") as f_vmrk:
                for line in f_vmrk:
                    if "New Segment" in line:
                        parts = line.split(",")
                        if len(parts) >= 6:
                            time_str = parts[5].strip()
                            if len(time_str) >= 14:
                                dt = datetime.datetime.strptime(time_str[:14], "%Y%m%d%H%M%S")
                                dt += datetime.timedelta(hours=offset_hours + (raw_offset_sec / 3600.0))
                                sec_midnight = dt.hour * 3600.0 + dt.minute * 60.0 + dt.second + dt.microsecond / 1e6
                                return dt.isoformat(), float(sec_midnight)
                        break
        except Exception:
            pass
    if isinstance(meas_date, datetime.datetime):
        try:
            dt = meas_date + datetime.timedelta(hours=offset_hours + (raw_offset_sec / 3600.0))
            sec_midnight = dt.hour * 3600.0 + dt.minute * 60.0 + dt.second + dt.microsecond / 1e6
            return dt.isoformat(), float(sec_midnight)
        except Exception:
            pass
    return None, None


def snap_awakenings_to_wake_onset(
    awakenings: pd.DataFrame,
    stages: pd.DataFrame,
    fs: float,
    max_snap_sec: float = 60.0,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Snap each manual awakening marker to the nearest Wake ('W') onset within max_snap_sec."""
    aw = awakenings.copy()
    if aw.empty:
        return aw, {
            "enabled": True,
            "n_total": 0,
            "n_snapped": 0,
            "max_snap_sec": float(max_snap_sec),
            "median_abs_shift_sec": 0.0,
            "shifts_sec": [],
        }

    aw["Original_Position"] = aw["Position"].astype(float)
    aw["Wake_Snap_Sec"] = 0.0
    aw["Wake_Snapped"] = False

    fs_f = max(1e-6, float(fs))
    max_pts = float(max_snap_sec) * fs_f
    if stages.empty or max_pts <= 0:
        return aw, {
            "enabled": True,
            "n_total": int(len(aw)),
            "n_snapped": 0,
            "max_snap_sec": float(max_snap_sec),
            "median_abs_shift_sec": 0.0,
            "shifts_sec": [0.0] * len(aw),
        }

    st_sorted = stages.sort_values("Position").reset_index(drop=True)
    st_pos = st_sorted["Position"].to_numpy(dtype=float)
    st_lbl = st_sorted["Stage_YASA"].astype(str).to_numpy()
    wake_onsets: list[float] = []
    for i, lbl in enumerate(st_lbl):
        if lbl == "W" and (i == 0 or st_lbl[i - 1] != "W"):
            wake_onsets.append(float(st_pos[i]))

    if not wake_onsets:
        return aw, {
            "enabled": True,
            "n_total": int(len(aw)),
            "n_snapped": 0,
            "max_snap_sec": float(max_snap_sec),
            "median_abs_shift_sec": 0.0,
            "shifts_sec": [0.0] * len(aw),
        }

    wake_arr = np.asarray(wake_onsets, dtype=float)
    shifts: list[float] = []
    n_snapped = 0
    for idx_row in aw.index:
        orig_pos = float(aw.at[idx_row, "Original_Position"])
        diffs = wake_arr - orig_pos
        abs_diffs = np.abs(diffs)
        within = np.flatnonzero(abs_diffs <= max_pts + 1e-6)
        if within.size == 0:
            shifts.append(0.0)
            continue
        # Pick smallest distance; tie-break toward earlier/at-marker W onset to avoid post-wake contamination
        best_i = min(
            within.tolist(),
            key=lambda wi: (round(float(abs_diffs[wi]), 4), 0 if diffs[wi] <= 0 else 1),
        )
        new_pos = float(wake_arr[best_i])
        shift_sec = round((new_pos - orig_pos) / fs_f, 1)
        aw.at[idx_row, "Position"] = new_pos
        aw.at[idx_row, "Wake_Snap_Sec"] = shift_sec
        aw.at[idx_row, "Wake_Snapped"] = True
        n_snapped += 1
        shifts.append(shift_sec)

    abs_nonzero = [abs(s) for i_s, s in enumerate(shifts) if bool(aw.iloc[i_s]["Wake_Snapped"])]
    med_abs = round(float(np.median(abs_nonzero)), 1) if abs_nonzero else 0.0
    return aw, {
        "enabled": True,
        "n_total": int(len(aw)),
        "n_snapped": int(n_snapped),
        "max_snap_sec": float(max_snap_sec),
        "median_abs_shift_sec": med_abs,
        "shifts_sec": shifts,
    }


def analyze_sleep_stages(
    marker_path: Path | None,
    rec_label: str,
    fs: float,
    awake_marker: str,
    window_min: float,
    event_markers: list[str],
    snap_to_wake: bool = False,
    snap_wake_tol_sec: float = 60.0,
    raw_path: Path | None = None,
    raw_hdr: Any = None,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Extract pre-awakening sleep stages and event latencies for a given recording."""
    if marker_path is None and raw_path is None:
        return pd.DataFrame(), pd.DataFrame(), pd.DataFrame(), pd.DataFrame()
    if marker_path is not None and not Path(marker_path).exists():
        raise FileNotFoundError(f"Marker file not found: {marker_path}")

    fs_f = float(fs)
    df_markers = read_session_markers(
        Path(marker_path) if marker_path is not None else None,
        raw_path=Path(raw_path) if raw_path is not None else None,
        fs=fs_f,
        raw_hdr=raw_hdr,
    )

    awakenings = df_markers[df_markers["Description"] == awake_marker].copy()
    active_events = df_markers[df_markers["Description"].isin(event_markers or [])].copy()

    stages = df_markers[df_markers["Type"].str.contains("Sleep Stage", case=False, na=False)].copy()
    stages["Raw_Stage"] = stages["Description"].str.split("+").str[0].str.strip().str.upper()
    stages["Stage_YASA"] = stages["Raw_Stage"].map(STAGE_MAP).fillna("UNS")

    if snap_to_wake and not awakenings.empty:
        awakenings, _ = snap_awakenings_to_wake_onset(
            awakenings, stages, fs_f, max_snap_sec=float(snap_wake_tol_sec)
        )
    else:
        awakenings["Original_Position"] = awakenings["Position"].astype(float) if not awakenings.empty else pd.Series(dtype=float)
        awakenings["Wake_Snap_Sec"] = 0.0
        awakenings["Wake_Snapped"] = False

    analysis_window_points = float(window_min) * 60.0 * fs_f
    full_epoch_pts = 30.0 * fs_f
    half_epoch_pts = 15.0 * fs_f
    max_event_lookback_pts = max(analysis_window_points, 15.0 * 60.0 * fs_f)

    report_rows: list[dict[str, Any]] = []
    prev_awake_pos = 0.0

    for idx, (_, row) in enumerate(awakenings.iterrows(), 1):
        pos_awake = float(row["Position"])
        pos_start = max(0.0, pos_awake - analysis_window_points)

        event_search_start = max(prev_awake_pos, pos_awake - max_event_lookback_pts)
        prior_events = active_events[
            (active_events["Position"] > event_search_start) &
            (active_events["Position"] <= pos_awake)
        ]
        event_type = "None"
        event_duration_str = "N/A"
        if not prior_events.empty:
            last_event = prior_events.iloc[-1]
            duration_sec = int(round((pos_awake - float(last_event["Position"])) / fs_f))
            if duration_sec >= 0:
                event_duration_str = f"{duration_sec // 60:02d}:{duration_sec % 60:02d}"
                event_type = str(last_event["Description"])

        total_seconds = int(round(pos_awake / fs_f))
        time_str = f"{total_seconds // 3600:02d}:{(total_seconds % 3600) // 60:02d}:{total_seconds % 60:02d}"

        # Include 30s epochs whose 15s midpoint falls inside (pos_start, pos_awake] to skip partial edges.
        epochs_window = stages[
            (stages["Position"] + half_epoch_pts > pos_start) &
            (stages["Position"] + half_epoch_pts <= pos_awake)
        ].copy()
        if epochs_window.empty:
            epochs_window = stages[(stages["Position"] >= pos_start) & (stages["Position"] < pos_awake)].copy()

        # Drop a final epoch straddling the awakening trigger if scored W/ART/UNS (reflects report/movement,
        # not pre-awakening sleep), keeping at least one epoch when len == 1.
        if len(epochs_window) > 1:
            last_ep_pos = float(epochs_window.iloc[-1]["Position"])
            last_ep_stage = str(epochs_window.iloc[-1]["Stage_YASA"])
            if (last_ep_pos < pos_awake < (last_ep_pos + full_epoch_pts)) and (last_ep_stage in ("W", "ART", "UNS")):
                epochs_window = epochs_window.iloc[:-1]

        counts = epochs_window["Stage_YASA"].value_counts().to_dict()
        raw_sequence = epochs_window["Stage_YASA"].tolist()
        compressed_sequence: list[str] = []
        for s in raw_sequence:
            if not compressed_sequence or compressed_sequence[-1] != s:
                compressed_sequence.append(s)

        max_stages = 4
        display_sequence = (
            ["..."] + compressed_sequence[-max_stages:]
            if len(compressed_sequence) > max_stages
            else compressed_sequence
        )

        stage_counts = {
            "W": int(counts.get("W", 0)),
            "N1": int(counts.get("N1", 0)),
            "N2": int(counts.get("N2", 0)),
            "N3": int(counts.get("N3", 0)),
            "REM": int(counts.get("REM", 0)),
        }
        max_val = max(stage_counts.values())
        if max_val > 0:
            top_stages = [k for k, v in stage_counts.items() if v == max_val]
            dominant_stage = " / ".join(top_stages)
        else:
            dominant_stage = "None"

        last_stage = raw_sequence[-1] if raw_sequence else "None"
        prev_awake_pos = pos_awake

        row_dict: dict[str, Any] = {
            "Recording": rec_label,
            "Awakening": idx,
            "Time (HH:MM:SS)": time_str,
        }
        if snap_to_wake:
            is_sn = bool(row.get("Wake_Snapped", False))
            sh_s = float(row.get("Wake_Snap_Sec", 0.0))
            row_dict["Wake Alignment (s)"] = f"{sh_s:+.1f} s" if is_sn else "Unchanged"
        row_dict.update({
            "Last Stage at Awakening": last_stage,
            "Dominant Stage": dominant_stage,
            "Stage Sequence": " → ".join(display_sequence),
            "Event Type": event_type,
            "Event Latency (MM:SS)": event_duration_str,
            "W (Wake)": stage_counts["W"],
            "N1": stage_counts["N1"],
            "N2": stage_counts["N2"],
            "N3": stage_counts["N3"],
            "REM": stage_counts["REM"],
            "Total Epochs": int(len(epochs_window)),
        })
        report_rows.append(row_dict)

    return df_markers, stages, awakenings, pd.DataFrame(report_rows)


def compute_whole_night_hypnogram_payload(
    df_markers: pd.DataFrame,
    df_stages: pd.DataFrame,
    current_recording_label: str,
    fs: float,
    window_min: float,
    awake_marker: str,
    selected_hypno_markers: list[str],
    raw_vmrk_path: Path | None,
    marker_path: Path | None,
    awakenings: pd.DataFrame | None = None,
    snap_to_wake: bool = False,
    meas_date: datetime.datetime | None = None,
) -> tuple[dict[str, Any] | None, pd.DataFrame]:
    """Build JSON payload for the HTML5 whole-night hypnogram and YASA sleep_statistics DataFrame."""
    if df_stages.empty:
        return None, pd.DataFrame()

    stages_list = df_stages["Stage_YASA"].tolist()
    hypno = yasa.Hypnogram(stages_list)
    stats_dict = hypno.sleep_statistics()
    stats_df = pd.DataFrame([stats_dict]).round(2)
    stats_df.insert(0, "Recording", current_recording_label or "")

    fs_f = float(fs)
    first_stage_pos = float(df_stages["Position"].iloc[0])
    offset_hours = max(0.0, (first_stage_pos - 1.0) / fs_f / 3600.0)
    win_hours = (float(window_min) * 60.0) / 3600.0

    # Place awakening marker last so it draws on top of other markers
    sel_markers = list(selected_hypno_markers or [])
    if awake_marker in sel_markers:
        sel_markers.remove(awake_marker)
        sel_markers.append(awake_marker)

    used_abbrevs: set[str] = {"A#"}
    markers_out: list[dict[str, Any]] = []
    legend_items: list[dict[str, Any]] = []
    windows_out: list[dict[str, Any]] = []

    for i, marker_name in enumerate(sel_markers):
        is_awake = (marker_name == awake_marker)
        m_color = "#c44d56" if is_awake else MARKER_PALETTE[i % len(MARKER_PALETTE)]
        abbrev = "A#" if is_awake else make_marker_abbrev(marker_name, used_abbrevs)
        legend_label = f"[{abbrev}] {marker_name} (Awakening)" if is_awake else f"[{abbrev}] {marker_name}"
        legend_items.append({
            "name": marker_name,
            "abbrev": abbrev,
            "label": legend_label,
            "color": m_color,
            "is_awake": is_awake,
            "row": i,
        })

        specific = (
            awakenings
            if (is_awake and awakenings is not None and not awakenings.empty)
            else df_markers[df_markers["Description"] == marker_name]
        )
        for idx, (_, row) in enumerate(specific.iterrows(), 1):
            t_hr = (float(row["Position"]) / fs_f / 3600.0) - offset_hours
            short_text = f"A#{idx}" if is_awake else abbrev
            is_snapped = bool(is_awake and snap_to_wake and row.get("Wake_Snapped", False))
            snap_sec = float(row.get("Wake_Snap_Sec", 0.0)) if is_snapped else 0.0
            markers_out.append({
                "time_hr": round(t_hr, 6),
                "label": marker_name,
                "short_text": short_text,
                "abbrev": abbrev,
                "color": m_color,
                "is_awake": is_awake,
                "row": i,
                "occurrence": idx,
                "snapped": is_snapped,
                "snap_sec": round(snap_sec, 1),
            })
            if is_awake:
                windows_out.append({
                    "t0_hr": round(max(0.0, t_hr - win_hours), 6),
                    "t1_hr": round(t_hr, 6),
                    "awakening": idx,
                })

    raw_offset_sec = get_raw_marker_offset_sec(
        df_markers, raw_vmrk_path, fs_f, marker_path=marker_path
    )
    start_iso, start_sec_midnight = parse_recording_start_time(
        raw_vmrk_path, marker_path, offset_hours, raw_offset_sec, meas_date=meas_date
    )

    duration_hr = len(stages_list) * 30.0 / 3600.0
    payload = sanitize_json_value({
        "recording": current_recording_label or "",
        "stages": stages_list,
        "epoch_sec": 30.0,
        "duration_hr": round(duration_hr, 6),
        "window_min": float(window_min),
        "markers": markers_out,
        "windows": windows_out,
        "legend": legend_items,
        "n_marker_rows": len(sel_markers),
        "start_time_iso": start_iso,
        "start_time_sec": start_sec_midnight,
    })
    return payload, stats_df


def classify_sleep_channels(ch_names: list[str], ref_chs: list[str] | None = None) -> dict[str, str]:
    """Map common sleep lab channel names to MNE channel types ('eeg', 'eog', 'emg', 'ecg', 'misc')."""
    ref_set = set(ref_chs or [])
    ch_types: dict[str, str] = {}
    for ch in ch_names:
        ch_up = ch.upper()
        if ch in ref_set or ch_up in {"M1", "M2", "A1", "A2"}:
            ch_types[ch] = "misc"
        elif any(k in ch_up for k in ("EMG", "CHIN", "SUBMENT", "MENTALIS")):
            ch_types[ch] = "emg"
        elif any(k in ch_up for k in ("EOG", "LOC", "ROC", "HEOG", "VEOG")) or re.match(r"^E[12](?:$|[-_\s])", ch_up):
            ch_types[ch] = "eog"
        elif any(k in ch_up for k in ("ECG", "EKG", "HEART", "PULSE")):
            ch_types[ch] = "ecg"
        elif any(k in ch_up for k in ("RESP", "FLOW", "THOR", "ABDO", "SNORE", "SPO2", "PLETH", "POS", "SCR", "EDA", "GSR")):
            ch_types[ch] = "misc"
        else:
            ch_types[ch] = "eeg"
    return ch_types


def get_worker_count() -> int:
    """Cap worker threads at 8 to avoid SciPy/FFT oversubscription."""
    return min(os.cpu_count() or 4, 8)


def design_composite_fir_kernel(
    sfreq: float,
    l_freq: float | None,
    h_freq: float | None,
    notch_freq: float | None,
) -> np.ndarray | None:
    """Precompute single combined odd-length linear-phase FIR kernel (bandpass * harmonic notch)."""
    sf = float(sfreq)
    nyq = sf / 2.0
    lf = float(l_freq) if (l_freq is not None and float(l_freq) > 0) else None
    hf = float(h_freq) if (h_freq is not None and float(h_freq) > 0 and float(h_freq) < nyq) else None
    h = None
    if lf is not None or hf is not None:
        h = mne.filter.create_filter(None, sf, lf, hf, fir_design="firwin", verbose="ERROR")

    nf = float(notch_freq) if (notch_freq is not None and float(notch_freq) > 0) else 0.0
    if nf > 0:
        notches = np.arange(nf, nyq, nf)
        if len(notches) > 0:
            # Match MNE's default notch_filter stopband geometry so convolving bandpass + notch
            # yields a single equivalent odd-length linear-phase FIR kernel.
            nw = notches / 200.0
            tb = 1.0
            lf_n = notches + nw / 2.0 + tb / 2.0
            hf_n = notches - nw / 2.0 - tb / 2.0
            valid = (lf_n + tb / 2.0 < nyq) & (hf_n - tb / 2.0 > 0)
            if np.any(valid):
                h_notch = mne.filter.create_filter(
                    None,
                    sf,
                    l_freq=lf_n[valid],
                    h_freq=hf_n[valid],
                    l_trans_bandwidth=tb / 2.0,
                    h_trans_bandwidth=tb / 2.0,
                    fir_design="firwin",
                    verbose="ERROR",
                )
                h = h_notch if h is None else scipy_signal.oaconvolve(h, h_notch)
    return h


def apply_fir_oaconvolve_mt(
    data_2d: np.ndarray,
    kernel: np.ndarray | None,
    sfreq: float,
    l_freq: float | None = None,
    h_freq: float | None = None,
    notch_freq: float = 0.0,
) -> np.ndarray:
    """Zero-phase reflect-padded overlap-add FFT filtering (MT across channels, MNE fallback for short arrays)."""
    if data_2d.shape[0] == 0:
        return data_2d.copy()
    sf = float(sfreq)
    if kernel is not None and data_2d.shape[1] >= len(kernel):
        pad = len(kernel) - 1
        half = pad // 2
        n_t = data_2d.shape[1]

        def _run_chunk(xc: np.ndarray) -> np.ndarray:
            # Reflect padding cancels edge ringing; slicing at (pad - half) removes linear group delay.
            xp = np.pad(xc, ((0, 0), (pad, pad)), mode="reflect")
            y = scipy_signal.oaconvolve(xp, kernel[None, :], mode="valid", axes=-1)
            start = pad - half
            return y[:, start:start + n_t]

        nw = min(get_worker_count(), data_2d.shape[0])
        if nw > 1 and data_2d.shape[0] >= 4:
            chunks = np.array_split(data_2d, nw, axis=0)
            with ThreadPoolExecutor(max_workers=nw) as ex:
                return np.vstack(list(ex.map(_run_chunk, chunks)))
        return _run_chunk(data_2d)

    # Arrays shorter than the FIR kernel fall back to MNE (reflect padding cannot exceed signal length).
    out = np.array(data_2d, dtype=np.float64, copy=True)
    nyq = sf / 2.0
    lf = float(l_freq) if (l_freq is not None and float(l_freq) > 0) else None
    hf = float(h_freq) if (h_freq is not None and float(h_freq) > 0 and float(h_freq) < nyq) else None
    if lf is not None or hf is not None:
        out = mne.filter.filter_data(out, sf, lf, hf, fir_design="firwin", verbose="ERROR")
    nf = float(notch_freq) if (notch_freq is not None and float(notch_freq) > 0) else 0.0
    if nf > 0:
        notches = np.arange(nf, nyq, nf)
        notches = notches[notches + (notches / 400.0) + 1.0 < nyq]
        if len(notches) > 0:
            out = mne.filter.notch_filter(out, sf, notches, verbose="ERROR")
    return out


def compute_welch_psd_mt(
    data: np.ndarray,
    sfreq: float,
    nperseg: int,
    noverlap: int,
    fmin: float = 0.0,
    fmax: float | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Multi-threaded Welch PSD matching MNE Hamming window density, supporting 2D (C, T) or 3D (E, C, T)."""
    nperseg_i = max(2, min(int(nperseg), int(data.shape[-1])))
    noverlap_i = min(int(noverlap), nperseg_i - 1)
    n_items = data.shape[0]
    nw = min(get_worker_count(), n_items)
    if nw > 1 and n_items >= 4:
        chunks = np.array_split(data, nw, axis=0)

        def _run_w(chunk: np.ndarray):
            return scipy_signal.welch(
                chunk, fs=sfreq, window="hamming", nperseg=nperseg_i, noverlap=noverlap_i, axis=-1
            )

        with ThreadPoolExecutor(max_workers=nw) as ex:
            res = list(ex.map(_run_w, chunks))
        freqs = res[0][0]
        psd = np.concatenate([r[1] for r in res], axis=0)
    else:
        freqs, psd = scipy_signal.welch(
            data, fs=sfreq, window="hamming", nperseg=nperseg_i, noverlap=noverlap_i, axis=-1
        )
    mask = freqs >= float(fmin)
    if fmax is not None:
        mask = mask & (freqs <= float(fmax))
    return freqs[mask], psd[..., mask]


def extract_epoch_metrics(seg_raw: mne.io.BaseRaw, ep_dur_sec: float):
    """Zero-copy non-overlapping epoch slicing and L2-cache-friendly PTP/step feature extraction."""
    sf = float(seg_raw.info["sfreq"])
    eeg_picks = mne.pick_types(seg_raw.info, eeg=True)
    emg_picks = mne.pick_types(seg_raw.info, emg=True)
    ep_samps = int(round(float(ep_dur_sec) * sf))
    n_times = int(seg_raw.n_times)
    n_ep = (n_times // ep_samps) if ep_samps >= 2 else 0
    n_used = n_ep * ep_samps

    if n_ep == 0:
        return (
            np.empty((0, len(eeg_picks), 0), dtype=np.float64),
            np.empty((0, len(eeg_picks)), dtype=np.float64),
            np.empty((0, len(eeg_picks)), dtype=np.float64),
            np.empty((0, len(emg_picks)), dtype=np.float64),
            eeg_picks,
            emg_picks,
            ep_samps,
        )

    raw_data = seg_raw.get_data()
    if len(eeg_picks) > 0:
        # Pack into contiguous (n_ep, n_eeg, ep_samps) so each epoch fits L2 cache and feeds Welch PSD directly.
        eeg_ep = np.ascontiguousarray(
            raw_data[eeg_picks, :n_used].reshape(len(eeg_picks), n_ep, ep_samps).transpose(1, 0, 2)
        )
        eeg_ptp = np.empty((n_ep, len(eeg_picks)), dtype=np.float64)
        eeg_step = np.empty((n_ep, len(eeg_picks)), dtype=np.float64)
        for ei in range(n_ep):
            sl = eeg_ep[ei]
            eeg_ptp[ei] = np.ptp(sl, axis=1)
            eeg_step[ei] = np.max(np.abs(np.diff(sl, axis=1)), axis=1)
    else:
        eeg_ep = np.empty((n_ep, 0, ep_samps), dtype=np.float64)
        eeg_ptp = np.empty((n_ep, 0), dtype=np.float64)
        eeg_step = np.empty((n_ep, 0), dtype=np.float64)

    if len(emg_picks) > 0:
        emg_ep = raw_data[emg_picks, :n_used].reshape(len(emg_picks), n_ep, ep_samps).transpose(1, 0, 2)
        emg_ptp = np.ptp(emg_ep, axis=2)
    else:
        emg_ptp = np.empty((n_ep, 0), dtype=np.float64)

    return eeg_ep, eeg_ptp, eeg_step, emg_ptp, eeg_picks, emg_picks, ep_samps


def evaluate_artifact_masks(
    eeg_ptp: np.ndarray,
    eeg_step: np.ndarray,
    emg_ptp: np.ndarray,
    sfreq: float,
    flat_uv: float,
    ptp_uv: float,
    step_uv_ms: float,
    emg_uv: float,
):
    """Vectorized artifact thresholding preserving exact priority order and per-channel failure counts."""
    n_ep = eeg_ptp.shape[0] if eeg_ptp.ndim == 2 else (emg_ptp.shape[0] if emg_ptp.ndim == 2 else 0)
    n_eeg = eeg_ptp.shape[1] if eeg_ptp.ndim == 2 else 0
    n_emg = emg_ptp.shape[1] if emg_ptp.ndim == 2 else 0
    empty_counts = {
        "Retained (Clean)": 0,
        "Min Amplitude (Flatline)": 0,
        "Max Amplitude (PTP)": 0,
        "Voltage Step": 0,
        "EMG Activity": 0,
    }
    empty_chan_breakdown = {
        "Min Amplitude (Flatline)": np.zeros(n_eeg, dtype=int),
        "Max Amplitude (PTP)": np.zeros(n_eeg, dtype=int),
        "Voltage Step": np.zeros(n_eeg, dtype=int),
        "EMG Activity": np.zeros(n_emg, dtype=int),
    }
    if n_ep == 0:
        return (
            np.empty(0, dtype=int),
            np.empty(0, dtype=bool),
            empty_counts,
            np.zeros(n_eeg, dtype=int),
            np.zeros(n_emg, dtype=int),
            empty_chan_breakdown,
        )

    flat_lim = float(flat_uv) * 1e-6
    ptp_lim = float(ptp_uv) * 1e-6
    # Convert uV/ms slope threshold to V/sample.
    step_lim = float(step_uv_ms) * (1000.0 / float(sfreq)) * 1e-6
    emg_lim = float(emg_uv) * 1e-6

    if n_eeg > 0:
        flat_m = eeg_ptp < flat_lim
        ptp_m = eeg_ptp > ptp_lim
        step_m = eeg_step > step_lim
        chan_fail_counts = np.sum(flat_m | ptp_m | step_m, axis=0, dtype=int)
        ep_flat = np.any(flat_m, axis=1)
        ep_ptp = np.any(ptp_m, axis=1)
        ep_step = np.any(step_m, axis=1)
    else:
        chan_fail_counts = np.zeros(0, dtype=int)
        ep_flat = np.zeros(n_ep, dtype=bool)
        ep_ptp = np.zeros(n_ep, dtype=bool)
        ep_step = np.zeros(n_ep, dtype=bool)

    if n_emg > 0:
        emg_m = emg_ptp > emg_lim
        emg_fail_counts = np.sum(emg_m, axis=0, dtype=int)
        ep_emg = np.any(emg_m, axis=1)
    else:
        emg_fail_counts = np.zeros(0, dtype=int)
        ep_emg = np.zeros(n_ep, dtype=bool)

    # Assign each rejected epoch one primary criterion in fixed priority order for summary counts.
    r_flat = ep_flat
    r_ptp = (~r_flat) & ep_ptp
    r_step = (~r_flat) & (~r_ptp) & ep_step
    r_emg = (~r_flat) & (~r_ptp) & (~r_step) & ep_emg
    rej_mask = r_flat | r_ptp | r_step | r_emg
    valid_idx = np.flatnonzero(~rej_mask)
    drop_counts = {
        "Retained (Clean)": int(len(valid_idx)),
        "Min Amplitude (Flatline)": int(np.sum(r_flat)),
        "Max Amplitude (PTP)": int(np.sum(r_ptp)),
        "Voltage Step": int(np.sum(r_step)),
        "EMG Activity": int(np.sum(r_emg)),
    }
    criterion_chan_counts = {
        "Min Amplitude (Flatline)": np.sum(flat_m[r_flat], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_flat)) else np.zeros(n_eeg, dtype=int),
        "Max Amplitude (PTP)": np.sum(ptp_m[r_ptp], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_ptp)) else np.zeros(n_eeg, dtype=int),
        "Voltage Step": np.sum(step_m[r_step], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_step)) else np.zeros(n_eeg, dtype=int),
        "EMG Activity": np.sum(emg_m[r_emg], axis=0, dtype=int) if (n_emg > 0 and np.any(r_emg)) else np.zeros(n_emg, dtype=int),
    }
    return valid_idx, rej_mask, drop_counts, chan_fail_counts, emg_fail_counts, criterion_chan_counts


def resolve_selected_bands(band_preset: str, h_freq: float | None) -> list[tuple[float, float, str]]:
    """Resolve active band preset clipped to the configured low-pass cutoff frequency."""
    max_allowed = float(h_freq) if h_freq else 45.0
    raw_bands = CLINICAL_BANDS if "Clinical" in str(band_preset) else STANDARD_BANDS
    return [
        (f_lo, min(f_hi, max_allowed), name)
        for f_lo, f_hi, name in raw_bands
        if f_lo < max_allowed
    ]


def compute_bandpower_table(
    clean_psd_bundle: dict[str, Any] | None,
    selected_bands: list[tuple[float, float, str]],
    is_relative: bool,
    use_median: bool,
    rec_label: str,
    segment_idx: int | None,
    power_norm_label: str,
) -> pd.DataFrame:
    """Compute per-channel Welch bandpower DataFrame from precomputed clean epoch PSDs."""
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
        or not selected_bands
    ):
        return pd.DataFrame()

    psd_data_uv = clean_psd_bundle["psd_uv"]
    freqs = clean_psd_bundle["freqs"]
    eeg_ch_names = clean_psd_bundle["ch_names"]
    psd_agg = np.median(psd_data_uv, axis=0) if use_median else psd_data_uv.mean(axis=0)

    bp = yasa.bandpower_from_psd(
        psd_agg,
        freqs,
        ch_names=eeg_ch_names,
        bands=selected_bands,
        relative=is_relative,
    )
    if is_relative:
        band_cols = [b[2] for b in selected_bands]
        bp[band_cols] = bp[band_cols] * 100.0

    if "Chan" in bp.columns:
        bp_df = bp.rename(columns={"Chan": "Channel"}).round(4)
    else:
        bp.index.name = "Channel"
        bp_df = bp.reset_index().round(4)

    bp_df.insert(0, "Recording", rec_label or "")
    awake_id = segment_idx + 1 if segment_idx is not None else "Unknown"
    bp_df.insert(1, "Awakening", awake_id)
    bp_df.insert(2, "Metric", power_norm_label)
    return bp_df


def compute_psd_curve_summary(
    psd_ep_uv: np.ndarray | None,
    freqs: np.ndarray | None,
    use_median: bool = False,
) -> dict[str, Any] | None:
    """Compute mean ± SD dB PSD curve across channels from 3D (E, C, F) or 2D (C, F) PSD in µV²/Hz."""
    if psd_ep_uv is None or freqs is None or len(freqs) == 0 or psd_ep_uv.shape[0] == 0:
        return None
    if psd_ep_uv.ndim == 3:
        agg = np.median(psd_ep_uv, axis=0) if use_median else np.mean(psd_ep_uv, axis=0)
    else:
        agg = psd_ep_uv
    ch_db = 10.0 * np.log10(np.maximum(agg, 1e-12))
    m_db = np.mean(ch_db, axis=0)
    s_db = np.std(ch_db, axis=0) if ch_db.shape[0] > 1 else np.zeros_like(m_db)
    return sanitize_json_value({
        "freqs": np.round(freqs, 4).tolist(),
        "mean_db": np.round(m_db, 4).tolist(),
        "std_db": np.round(s_db, 4).tolist(),
        "n_channels": int(ch_db.shape[0]),
    })


def compute_stft_spectrogram(
    selected_segment: mne.io.BaseRaw | None,
    selected_chans: list[str],
    win_sec: float,
    fmax: float,
    awakenings: pd.DataFrame,
    segment_idx: int | None,
    df_markers: pd.DataFrame,
    event_markers: list[str],
    fs: float,
    recording_label: str,
) -> dict[str, Any]:
    """Compute parallel power-domain averaged STFT spectrogram and return uint8 quantized matrix + metadata."""
    if not selected_chans or selected_segment is None:
        return {"status": "empty", "message": "Please select at least one EEG channel."}

    valid_picks = [ch for ch in selected_chans if ch in selected_segment.ch_names]
    if not valid_picks:
        return {"status": "empty", "message": "Selected channels not found in recording."}

    data_nd_uv = selected_segment.get_data(picks=valid_picks) * 1e6
    actual_sfreq = float(selected_segment.info["sfreq"])
    nperseg = max(2, min(int(round(float(win_sec) * actual_sfreq)), int(data_nd_uv.shape[1])))
    noverlap = min(int(round(nperseg * 0.875)), max(0, nperseg - 1))

    # Average STFT power densities across channels in linear units (uV^2/Hz) before dB conversion
    # to avoid phase cancellation and geometric-mean bias, then clip at 5th-95th pct to preserve contrast.
    if data_nd_uv.shape[0] > 1:
        def _run_spec(row: np.ndarray):
            return scipy_signal.spectrogram(
                row,
                fs=actual_sfreq,
                window="hamming",
                nperseg=nperseg,
                noverlap=noverlap,
                scaling="density",
            )

        with ThreadPoolExecutor(max_workers=min(data_nd_uv.shape[0], 8)) as ex:
            spec_res = list(ex.map(_run_spec, data_nd_uv))
        freqs, times, _ = spec_res[0]
        sxx_mean = np.mean(np.stack([r[2] for r in spec_res]), axis=0)
    else:
        freqs, times, sxx_mean = scipy_signal.spectrogram(
            data_nd_uv[0],
            fs=actual_sfreq,
            window="hamming",
            nperseg=nperseg,
            noverlap=noverlap,
            scaling="density",
        )

    freq_mask = (freqs >= 0.5) & (freqs <= float(fmax))
    freqs_plot = freqs[freq_mask]
    sxx_plot = sxx_mean[freq_mask, :]
    if sxx_plot.size == 0 or len(times) == 0:
        return {"status": "empty", "message": "Insufficient samples for STFT spectrogram."}

    sxx_db = 10.0 * np.log10(np.maximum(sxx_plot, 1e-12))
    vmin, vmax = np.percentile(sxx_db, [5, 95])
    if not np.isfinite(vmin) or not np.isfinite(vmax) or vmax <= vmin:
        vmin = float(np.nanmin(sxx_db)) if np.isfinite(np.nanmin(sxx_db)) else 0.0
        vmax = vmin + 1.0
    sxx_clipped = np.clip(sxx_db, vmin, vmax)

    total_dur_min = float(selected_segment.times[-1]) / 60.0
    times_rel_mins = (times / 60.0) - total_dur_min

    # Cap time resolution cleanly for fast canvas blitting while preserving visual detail
    if sxx_clipped.shape[1] > 1800:
        step_idx = np.linspace(0, sxx_clipped.shape[1] - 1, 1600, dtype=int)
        sxx_clipped = sxx_clipped[:, step_idx]
        times_rel_mins = times_rel_mins[step_idx]

    norm = (sxx_clipped - vmin) / max(1e-9, float(vmax - vmin))
    u8 = np.clip(np.round(norm * 255.0), 0, 255).astype(np.uint8)
    matrix_b64 = base64.b64encode(np.ascontiguousarray(u8).tobytes()).decode("ascii")

    events_out: list[dict[str, Any]] = []
    if not awakenings.empty and segment_idx is not None and not df_markers.empty and event_markers:
        fs_tfr = float(fs)
        awake_pos = float(awakenings.iloc[segment_idx]["Position"])
        min_ev_pos = awake_pos - (total_dur_min * 60.0 * fs_tfr)
        active_ev = df_markers[
            (df_markers["Description"].isin(event_markers)) &
            (df_markers["Position"] >= min_ev_pos) &
            (df_markers["Position"] <= awake_pos)
        ]
        for _, ev_row in active_ev.iterrows():
            ev_rel_min = (float(ev_row["Position"]) - awake_pos) / fs_tfr / 60.0
            if -total_dur_min <= ev_rel_min <= 0.0:
                events_out.append({
                    "time_min": round(ev_rel_min, 4),
                    "label": str(ev_row["Description"]),
                })

    chan_label = "+".join(valid_picks) if len(valid_picks) <= 4 else f"Mean of {len(valid_picks)} EEG channels"
    awake_num = (segment_idx + 1) if segment_idx is not None else 0

    return sanitize_json_value({
        "status": "ok",
        "title": f"Pre-Awakening Spectrogram ({chan_label})",
        "subtitle": f"Recording: {recording_label or ''} | Awakening #{awake_num}",
        "n_freq": int(u8.shape[0]),
        "n_time": int(u8.shape[1]),
        "freqs": np.round(freqs_plot, 4).tolist(),
        "times_min": np.round(times_rel_mins, 5).tolist(),
        "t_min": float(times_rel_mins[0]),
        "t_max": 0.0,
        "f_min": 0.5,
        "f_max": float(fmax),
        "vmin": round(float(vmin), 3),
        "vmax": round(float(vmax), 3),
        "matrix_u8_b64": matrix_b64,
        "events": events_out,
    })


def classify_eeg_region(ch_name: str) -> str:
    """Map standard 10-20 EEG channel names to broad scalp regions."""
    c = str(ch_name or "").strip().upper()
    if re.match(r"^(FP|AF|F)\d*Z?$", c):
        return "Frontal"
    if re.match(r"^(FC|C|CP)\d*Z?$", c):
        return "Central"
    if re.match(r"^(FT|T|TP)\d*$", c):
        return "Temporal"
    if re.match(r"^(P|PO)\d*Z?$", c):
        return "Parietal"
    if re.match(r"^O\d*Z?$", c):
        return "Occipital"
    return "Other"


def parse_participant_and_night(recording_key: str, label: str = "") -> tuple[str, str]:
    """Derive (Participant, Night / Condition) cleanly from BIDS paths or filename tokens."""
    combined = f"{recording_key}/{label}".replace("\\", "/")
    sub_m = re.search(r"(?:^|[/\\_\-\s])sub-([A-Za-z0-9]+)", combined, flags=re.IGNORECASE)
    ses_m = re.search(r"(?:^|[/\\_\-\s])ses-([A-Za-z0-9]+)", combined, flags=re.IGNORECASE)
    task_m = re.search(r"(?:^|[/\\_\-\s])task-([A-Za-z0-9]+)", combined, flags=re.IGNORECASE)
    if sub_m:
        participant = f"sub-{sub_m.group(1)}"
        parts: list[str] = []
        if ses_m:
            parts.append(f"ses-{ses_m.group(1)}")
        if task_m:
            parts.append(f"task-{task_m.group(1)}")
        night = " · ".join(parts) if parts else "Session 1"
        return participant, night

    stem = Path(str(label or recording_key or "Recording").replace("\\", "/")).stem
    if stem.lower().endswith(".onera"):
        stem = stem[:-6]
    tokens = [t for t in re.split(r"[_\-\s]+", stem) if t]
    drop_tail = {"scored", "scoring", "events", "annotations", "hypnogram", "eeg", "psg", "markers"}
    while len(tokens) > 1 and tokens[-1].lower() in drop_tail:
        tokens.pop()
    if len(tokens) >= 2:
        return tokens[0], " ".join(tokens[1:])
    return (stem or str(recording_key) or "Recording"), "—"


def _xl_col_name(idx: int) -> str:
    """Convert zero-based column index to Excel column letters (0 -> A, 26 -> AA)."""
    name = ""
    n = idx
    while n >= 0:
        name = chr(65 + (n % 26)) + name
        n = (n // 26) - 1
    return name


def _build_worksheet_xml(
    df: pd.DataFrame,
    highlight_flagged: bool = False,
    tab_selected: bool = True,
) -> str:
    """Serialize a DataFrame into an OOXML worksheet XML string."""
    cols = [str(c) for c in df.columns]
    n_rows = len(df)
    n_cols = len(cols)

    flag_col_idx: int | None = None
    if highlight_flagged:
        for cand_col in ("QC_Flag", "Status"):
            if cand_col in cols:
                flag_col_idx = cols.index(cand_col)
                break

    col_widths = [max(10, min(42, len(c) + 4)) for c in cols]
    row_xml_parts: list[str] = []

    hdr_cells = []
    for ci, col_name in enumerate(cols):
        ref = f"{_xl_col_name(ci)}1"
        hdr_cells.append(f'<c r="{ref}" s="1" t="inlineStr"><is><t>{xml_escape(col_name)}</t></is></c>')
    row_xml_parts.append(f'<row r="1">{"".join(hdr_cells)}</row>')

    for ri, row_vals in enumerate(df.itertuples(index=False, name=None), start=2):
        row_flagged = False
        if flag_col_idx is not None and flag_col_idx < len(row_vals):
            fval = str(row_vals[flag_col_idx] or "").strip().lower()
            if fval.startswith(("flagged", "error", "fail")):
                row_flagged = True
        s_attr = ' s="2"' if row_flagged else ""

        cells_xml: list[str] = []
        for ci, val in enumerate(row_vals):
            ref = f"{_xl_col_name(ci)}{ri}"
            if val is None:
                if row_flagged:
                    cells_xml.append(f'<c r="{ref}"{s_attr}/>')
                continue
            if isinstance(val, (bool, np.bool_)):
                cells_xml.append(f'<c r="{ref}"{s_attr} t="b"><v>{1 if val else 0}</v></c>')
            elif isinstance(val, (int, np.integer)):
                s_val = str(int(val))
                col_widths[ci] = max(col_widths[ci], min(42, len(s_val) + 3))
                cells_xml.append(f'<c r="{ref}"{s_attr}><v>{s_val}</v></c>')
            elif isinstance(val, (float, np.floating)):
                f_val = float(val)
                if not math.isfinite(f_val):
                    if row_flagged:
                        cells_xml.append(f'<c r="{ref}"{s_attr}/>')
                    continue
                s_val = repr(round(f_val, 8))
                col_widths[ci] = max(col_widths[ci], min(42, len(s_val) + 3))
                cells_xml.append(f'<c r="{ref}"{s_attr}><v>{s_val}</v></c>')
            else:
                if pd.isna(val):
                    if row_flagged:
                        cells_xml.append(f'<c r="{ref}"{s_attr}/>')
                    continue
                s_val = str(val)
                col_widths[ci] = max(col_widths[ci], min(42, len(s_val) + 3))
                cells_xml.append(f'<c r="{ref}"{s_attr} t="inlineStr"><is><t>{xml_escape(s_val)}</t></is></c>')
        row_xml_parts.append(f'<row r="{ri}">{"".join(cells_xml)}</row>')

    cols_xml = "".join(
        f'<col min="{i + 1}" max="{i + 1}" width="{w}" customWidth="1"/>'
        for i, w in enumerate(col_widths)
    )
    dim_ref = f"A1:{_xl_col_name(max(0, n_cols - 1))}{max(1, n_rows + 1)}"
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<dimension ref="{dim_ref}"/>'
        '<sheetViews><sheetView '
        f'{"tabSelected=\"1\" " if tab_selected else ""}workbookViewId="0">'
        '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
        '</sheetView></sheetViews>'
        '<sheetFormatPr defaultRowHeight="15"/>'
        f'<cols>{cols_xml}</cols>'
        f'<sheetData>{"".join(row_xml_parts)}</sheetData>'
        '</worksheet>'
    )


def build_multisheet_xlsx_bytes(
    sheets: list[tuple[str, pd.DataFrame]],
    highlight_flagged: bool = False,
) -> bytes:
    """Build a multi-sheet OOXML .xlsx workbook in memory without external Excel dependencies."""
    clean_sheets: list[tuple[str, pd.DataFrame]] = []
    used_names: set[str] = set()
    for raw_name, df in sheets:
        if df is None:
            continue
        base = re.sub(r"[\[\]:*?/\\]+", "_", str(raw_name or "Onera")).strip() or "Onera"
        cand = base[:31]
        idx = 2
        while cand.lower() in used_names:
            sfx = f"_{idx}"
            cand = f"{base[:31 - len(sfx)]}{sfx}"
            idx += 1
        used_names.add(cand.lower())
        clean_sheets.append((cand, df))

    if not clean_sheets:
        clean_sheets = [("Onera", pd.DataFrame())]

    override_parts = [
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    ]
    wb_sheets_xml: list[str] = []
    wb_rels_xml: list[str] = []
    sheet_xml_files: list[tuple[str, str]] = []

    for idx, (s_name, s_df) in enumerate(clean_sheets, start=1):
        part_rel = f"worksheets/sheet{idx}.xml"
        override_parts.append(
            f'<Override PartName="/xl/{part_rel}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        )
        wb_sheets_xml.append(
            f'<sheet name="{xml_escape(s_name)}" sheetId="{idx}" r:id="rId{idx}"/>'
        )
        wb_rels_xml.append(
            f'<Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="{part_rel}"/>'
        )
        sheet_xml_files.append((
            f"xl/{part_rel}",
            _build_worksheet_xml(s_df, highlight_flagged=highlight_flagged, tab_selected=(idx == 1)),
        ))

    styles_rid = len(clean_sheets) + 1
    wb_rels_xml.append(
        f'<Relationship Id="rId{styles_rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    )

    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        f'{"".join(override_parts)}'
        '</Types>'
    )
    root_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        '</Relationships>'
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f'<sheets>{"".join(wb_sheets_xml)}</sheets>'
        '</workbook>'
    )
    workbook_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f'{"".join(wb_rels_xml)}'
        '</Relationships>'
    )
    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<fonts count="3">'
        '<font><sz val="11"/><name val="Calibri"/></font>'
        '<font><b/><sz val="11"/><color rgb="FF1E293B"/><name val="Calibri"/></font>'
        '<font><sz val="11"/><color rgb="FF8B1E28"/><name val="Calibri"/></font>'
        '</fonts>'
        '<fills count="4">'
        '<fill><patternFill patternType="none"/></fill>'
        '<fill><patternFill patternType="gray125"/></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FFEEF2F7"/></patternFill></fill>'
        '<fill><patternFill patternType="solid"><fgColor rgb="FFFDE8EA"/></patternFill></fill>'
        '</fills>'
        '<borders count="3">'
        '<border><left/><right/><top/><bottom/><diagonal/></border>'
        '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>'
        '<border><left/><right/><top/><bottom style="thin"><color rgb="FFE8B4B8"/></bottom><diagonal/></border>'
        '</borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        '<cellXfs count="3">'
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
        '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>'
        '<xf numFmtId="0" fontId="2" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>'
        '</cellXfs>'
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
        '</styleSheet>'
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", root_rels)
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", workbook_rels)
        zf.writestr("xl/styles.xml", styles_xml)
        for part_path, xml_body in sheet_xml_files:
            zf.writestr(part_path, xml_body)
    return buf.getvalue()


def build_xlsx_bytes(df: pd.DataFrame, sheet_name: str = "Onera") -> bytes:
    """Build a standards-compliant OOXML .xlsx workbook in memory without external Excel dependencies."""
    return build_multisheet_xlsx_bytes([(sheet_name, df)])


def build_topomap_interpolator(info_sub: mne.Info, res: int = 64) -> dict[str, Any]:
    """Build reusable MNE cubic Clough-Tocher interpolator and normalized 2D head/sensor geometry."""
    pos, outlines = _get_pos_outlines(info_sub, None, sphere=None)
    cx, cy = float(outlines["clip_origin"][0]), float(outlines["clip_origin"][1])
    rx, ry = float(outlines["clip_radius"][0]), float(outlines["clip_radius"][1])
    xs = np.linspace(cx - rx, cx + rx, res)
    ys = np.linspace(cy - ry, cy + ry, res)
    xi, yi = np.meshgrid(xs, ys)
    interp = _GridData(pos, image_interp="cubic", extrapolate="head", origin=(cx, cy), radii=(rx, ry), border="mean")
    head_mask = (((xi - cx) / max(rx, 1e-9)) ** 2 + ((yi - cy) / max(ry, 1e-9)) ** 2) <= 1.005

    def _norm_xy(x_arr: Any, y_arr: Any) -> list[list[float]]:
        pts: list[list[float]] = []
        for xv, yv in zip(x_arr, y_arr):
            nx = (float(xv) - (cx - rx)) / (2.0 * rx)
            ny = 1.0 - ((float(yv) - (cy - ry)) / (2.0 * ry))
            pts.append([round(nx, 5), round(ny, 5)])
        return pts

    sensors = []
    for idx, ch_name in enumerate(info_sub.ch_names):
        nx = (float(pos[idx, 0]) - (cx - rx)) / (2.0 * rx)
        ny = 1.0 - ((float(pos[idx, 1]) - (cy - ry)) / (2.0 * ry))
        sensors.append({"name": ch_name, "x": round(nx, 5), "y": round(ny, 5)})

    geometry = {
        "res": int(res),
        "head": _norm_xy(*outlines["head"]) if "head" in outlines else [],
        "nose": _norm_xy(*outlines["nose"]) if "nose" in outlines else [],
        "ear_left": _norm_xy(*outlines["ear_left"]) if "ear_left" in outlines else [],
        "ear_right": _norm_xy(*outlines["ear_right"]) if "ear_right" in outlines else [],
        "sensors": sensors,
    }
    return {
        "interp": interp,
        "xi": xi,
        "yi": yi,
        "head_mask": head_mask,
        "geometry": geometry,
    }


def _interpolate_band_grid(
    topo_interp: dict[str, Any],
    vals: np.ndarray,
    vlim: tuple[float | None, float | None] | None = None,
) -> dict[str, Any]:
    """Interpolate channel values onto a 64x64 top-down uint8 grid using MNE's cubic interpolator."""
    grid = topo_interp["interp"].set_values(vals)(topo_interp["xi"], topo_interp["yi"])
    head_mask = topo_interp["head_mask"]
    mean_v = float(np.nanmean(vals)) if np.any(np.isfinite(vals)) else 0.0
    grid = np.where(np.isfinite(grid), grid, mean_v)
    masked_vals = grid[head_mask]

    if vlim is not None and vlim[0] is not None and vlim[1] is not None:
        vmin, vmax = float(vlim[0]), float(vlim[1])
    else:
        vmin = float(np.nanmin(masked_vals)) if masked_vals.size else 0.0
        vmax = float(np.nanmax(masked_vals)) if masked_vals.size else 1.0
    if not math.isfinite(vmin):
        vmin = 0.0
    if not math.isfinite(vmax) or vmax <= vmin:
        vmax = vmin + 1e-6

    # Flip Y so row 0 corresponds to top of scalp (anterior / nose)
    grid_top = grid[::-1, :]
    norm = np.clip((grid_top - vmin) / (vmax - vmin), 0.0, 1.0)
    u8 = np.round(norm * 255.0).astype(np.uint8)
    grid_b64 = base64.b64encode(np.ascontiguousarray(u8).tobytes()).decode("ascii")
    return {
        "vmin": round(vmin, 4),
        "vmax": round(vmax, 4),
        "grid_u8_b64": grid_b64,
        "ch_values": [round(float(v), 4) if math.isfinite(float(v)) else None for v in vals],
    }


def compute_whole_window_topomap_data(
    bp_df: pd.DataFrame,
    clean_psd_bundle: dict[str, Any] | None,
    selected_bands: list[tuple[float, float, str]],
    power_norm_label: str,
    segment_idx: int | None,
    window_min: float,
    recording_label: str = "",
    cached_interp: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute MNE 2D cubic-interpolated topomap grids for whole-window canvas rendering."""
    if (
        bp_df is None
        or bp_df.empty
        or clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("eeg_info") is None
        or not selected_bands
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for scalp topography.",
        }

    eeg_info = clean_psd_bundle["eeg_info"]
    bp_indexed = bp_df.set_index("Channel")
    valid_chs = [
        i for i, ch in enumerate(eeg_info["chs"])
        if ch["loc"] is not None
        and not np.all(np.isnan(ch["loc"][:3]))
        and np.any(ch["loc"][:3] != 0)
        and eeg_info["ch_names"][i] in bp_indexed.index
    ]

    if len(valid_chs) < 3:
        return {
            "status": "skipped",
            "message": "Topomap skipped: fewer than 3 EEG channels matched standard 10–20 coordinates.",
        }

    info_sub = mne.pick_info(eeg_info, valid_chs)
    ch_order = info_sub.ch_names
    topo_interp = cached_interp if cached_interp is not None else build_topomap_interpolator(info_sub, res=64)

    is_rel = "Relative" in power_norm_label
    cmap = "RdBu_r" if is_rel else "viridis"
    unit = "%" if is_rel else "µV²"
    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    title = f"Whole-Window Scalp Topography ({window_min:g} min Average) — {power_norm_label}"
    subtitle = f"Recording: {recording_label} | Awakening #{awake_num} | Clean Epochs: {clean_psd_bundle['n_clean']}"

    bands_out = []
    for _, _, b_name in selected_bands:
        vals = bp_indexed.loc[ch_order, b_name].to_numpy(dtype=float)
        grid_data = _interpolate_band_grid(topo_interp, vals)
        grid_data["name"] = b_name
        bands_out.append(grid_data)

    payload = sanitize_json_value({
        "status": "ok",
        "title": title,
        "subtitle": subtitle,
        "message": "",
        "cmap": cmap,
        "unit": unit,
        "geometry": topo_interp["geometry"],
        "bands": bands_out,
    })
    payload["_interp"] = topo_interp
    return payload


def build_topo_precomp(
    clean_psd_bundle: dict[str, Any] | None,
    selected_segment: mne.io.BaseRaw | None,
    awakenings: pd.DataFrame,
    segment_idx: int | None,
    df_markers: pd.DataFrame,
    df_stages: pd.DataFrame,
    event_markers: list[str],
    fs: float,
    selected_bands: list[tuple[float, float, str]],
    is_relative: bool,
    use_median: bool,
    use_fixed_scale: bool,
    sub_win_sec: float,
    awake_marker: str = "",
) -> dict[str, Any] | None:
    """Precompute valid 10-20 channels, MNE cubic interpolator, Fixed Scale limits, and window stages/markers."""
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
        or clean_psd_bundle.get("eeg_info") is None
        or selected_segment is None
        or not selected_bands
    ):
        return None

    eeg_info = clean_psd_bundle["eeg_info"]
    psd_ch_names = clean_psd_bundle["ch_names"]
    valid_chs = [
        i for i, ch in enumerate(eeg_info["chs"])
        if ch["loc"] is not None
        and not np.all(np.isnan(ch["loc"][:3]))
        and np.any(ch["loc"][:3] != 0)
        and eeg_info["ch_names"][i] in psd_ch_names
    ]
    if len(valid_chs) < 3:
        return None

    info_sub = mne.pick_info(eeg_info, valid_chs)
    topo_interp = build_topomap_interpolator(info_sub, res=64)
    ch_order = info_sub.ch_names
    ch_indices = [psd_ch_names.index(ch) for ch in ch_order]
    psd_all_uv = clean_psd_bundle["psd_uv"][:, ch_indices, :]
    freqs = clean_psd_bundle["freqs"]
    ep_dur = float(clean_psd_bundle["ep_dur"])
    total_dur_min = float(selected_segment.times[-1]) / 60.0

    ep_start_sec = clean_psd_bundle["ep_start_sec"]
    ep_t0_min = (ep_start_sec / 60.0) - total_dur_min
    ep_t1_min = ((ep_start_sec + ep_dur) / 60.0) - total_dur_min
    ep_center_min = 0.5 * (ep_t0_min + ep_t1_min)
    sub_win_min = float(sub_win_sec) / 60.0

    # Sample 15 evenly spaced sub-windows and lock Fixed Scale colorbars to 2nd-98th percentiles
    # so color intensity stays comparable while scrubbing across the pre-awakening period.
    vlim_map: dict[str, tuple[float, float]] = {}
    if use_fixed_scale:
        step_grid = np.linspace(-total_dur_min, max(-total_dur_min + 0.01, -sub_win_min), 15)
        win_psd_list: list[np.ndarray] = []
        for ws in step_grid:
            we = ws + sub_win_min
            m = (ep_center_min >= ws) & (ep_center_min <= we)
            if not np.any(m):
                m = (ep_t0_min < we) & (ep_t1_min > ws)
            if np.any(m):
                agg = np.median(psd_all_uv[m], axis=0) if use_median else np.mean(psd_all_uv[m], axis=0)
                win_psd_list.append(agg)
        if win_psd_list:
            stacked_psd = np.vstack(win_psd_list)
            bp_all_wins = yasa.bandpower_from_psd(
                stacked_psd, freqs, bands=selected_bands, relative=is_relative
            )
            for _, _, b_name in selected_bands:
                b_vals = bp_all_wins[b_name].to_numpy(dtype=float) * (100.0 if is_relative else 1.0)
                vlim_map[b_name] = (
                    float(np.nanpercentile(b_vals, 2)),
                    float(np.nanpercentile(b_vals, 98)),
                )

    win_stages: list[dict[str, Any]] = []
    win_markers: list[dict[str, Any]] = []
    target_stim_min: float | None = None
    target_stim_name: str | None = None
    fs_f = float(fs)
    event_set = set(event_markers or [])

    if not awakenings.empty and segment_idx is not None:
        awake_pos = float(awakenings.iloc[segment_idx]["Position"])
        prev_awake_pos = float(awakenings.iloc[segment_idx - 1]["Position"]) if segment_idx > 0 else 0.0

        if not df_stages.empty:
            min_st_pos = awake_pos - ((total_dur_min + 0.5) * 60.0 * fs_f)
            sub_st = df_stages[
                (df_stages["Position"] > min_st_pos) & (df_stages["Position"] < awake_pos)
            ]
            for _, st_row in sub_st.iterrows():
                st_t0 = (float(st_row["Position"]) - awake_pos) / fs_f / 60.0
                st_t1 = st_t0 + 0.5
                if st_t1 > -total_dur_min and st_t0 < 0.0:
                    win_stages.append({
                        "c_t0": round(max(-total_dur_min, st_t0), 5),
                        "c_t1": round(min(0.0, st_t1), 5),
                        "st_t0": round(st_t0, 5),
                        "st_t1": round(st_t1, 5),
                        "stage": str(st_row["Stage_YASA"]),
                    })

        if not df_markers.empty:
            min_m_pos = max(prev_awake_pos, awake_pos - (total_dur_min * 60.0 * fs_f) - 1.0)
            win_m = df_markers[
                (~df_markers["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)) &
                (df_markers["Position"] > min_m_pos) &
                (df_markers["Position"] < awake_pos)
            ]
            for _, mr in win_m.iterrows():
                m_desc = str(mr["Description"]).strip()
                if awake_marker and m_desc == awake_marker and m_desc not in event_set:
                    continue
                m_min = (float(mr["Position"]) - awake_pos) / fs_f / 60.0
                if -total_dur_min <= m_min <= 0.0:
                    is_exp = m_desc in event_set
                    win_markers.append({
                        "time_min": round(m_min, 5),
                        "desc": m_desc,
                        "is_exp": is_exp,
                    })
                    if is_exp:
                        target_stim_min = m_min
                        target_stim_name = m_desc

    return {
        "topo_interp": topo_interp,
        "ch_order": ch_order,
        "psd_all_uv": psd_all_uv,
        "freqs": freqs,
        "ep_t0_min": ep_t0_min,
        "ep_t1_min": ep_t1_min,
        "ep_center_min": ep_center_min,
        "total_dur_min": total_dur_min,
        "sub_win_min": sub_win_min,
        "is_relative": is_relative,
        "use_median": use_median,
        "use_fixed_scale": use_fixed_scale,
        "vlim_map": vlim_map,
        "win_stages": win_stages,
        "win_markers": win_markers,
        "target_stim_min": target_stim_min,
        "target_stim_name": target_stim_name,
    }


def compute_dynamic_topomap_data(
    topo_precomp: dict[str, Any] | None,
    selected_bands: list[tuple[float, float, str]],
    compare_stim: bool,
    slider_min: float,
    rejected_intervals: list[tuple[float, float]],
    recording_label: str = "",
    segment_idx: int | None = None,
    pre_win_sec: float | None = None,
    post_win_sec: float | None = None,
) -> dict[str, Any]:
    """Compute time-resolved or split-screen topomap grids and timeline metadata in milliseconds."""
    if topo_precomp is None or not selected_bands:
        return {
            "status": "skipped",
            "message": "Topomap skipped: need at least 3 EEG channels with 10–20 coordinates and >= 1 clean epoch.",
            "timeline": None,
        }

    topo_interp = topo_precomp["topo_interp"]
    ch_order = topo_precomp["ch_order"]
    psd_all_uv = topo_precomp["psd_all_uv"]
    freqs = topo_precomp["freqs"]
    ep_t0_min = topo_precomp["ep_t0_min"]
    ep_t1_min = topo_precomp["ep_t1_min"]
    ep_center_min = topo_precomp["ep_center_min"]
    total_dur_min = topo_precomp["total_dur_min"]
    sub_win_min = topo_precomp["sub_win_min"]
    is_relative = topo_precomp["is_relative"]
    use_median = topo_precomp["use_median"]
    use_fixed_scale = topo_precomp["use_fixed_scale"]
    vlim_map = dict(topo_precomp["vlim_map"])
    win_stages = topo_precomp["win_stages"]
    win_markers = topo_precomp["win_markers"]
    target_stim_min = topo_precomp["target_stim_min"]
    target_stim_name = topo_precomp["target_stim_name"]

    fallback_notice = ""
    if compare_stim and target_stim_min is None:
        fallback_notice = (
            "No experimental stimulus marker found in this pre-awakening window. "
            "Displaying standard single-window view instead."
        )

    if compare_stim and target_stim_min is not None:
        pre_min = (float(pre_win_sec) / 60.0) if (pre_win_sec is not None and float(pre_win_sec) > 0) else sub_win_min
        post_min = (float(post_win_sec) / 60.0) if (post_win_sec is not None and float(post_win_sec) > 0) else sub_win_min
        t_low_pre = max(-total_dur_min, target_stim_min - pre_min)
        t_high_pre = target_stim_min
        t_low_post = target_stim_min
        t_high_post = min(0.0, target_stim_min + post_min)

        # Strictly exclude stimulus-straddling epochs so pre/post windows do not leak across onset.
        mask_pre = (ep_center_min >= t_low_pre) & (ep_t1_min <= t_high_pre)
        if not np.any(mask_pre):
            mask_pre = (ep_t0_min < t_high_pre) & (ep_t1_min <= t_high_pre)

        mask_post = (ep_t0_min >= t_low_post) & (ep_center_min <= t_high_post)
        if not np.any(mask_post):
            mask_post = (ep_t0_min >= t_low_post) & (ep_t0_min < t_high_post)

        windows_to_plot = [
            {"label": "BASELINE", "mask": mask_pre, "t_low": t_low_pre, "t_high": t_high_pre},
            {"label": "STIMULATION", "mask": mask_post, "t_low": t_low_post, "t_high": t_high_post},
        ]
    else:
        t_low = float(slider_min)
        t_high = t_low + sub_win_min
        if t_high > 0.0:
            t_high = 0.0
            t_low = max(-total_dur_min, t_high - sub_win_min)
        if t_low < -total_dur_min:
            t_low = -total_dur_min
            t_high = min(0.0, t_low + sub_win_min)

        in_win_mask = (ep_center_min >= t_low) & (ep_center_min <= t_high)
        if not np.any(in_win_mask):
            in_win_mask = (ep_t0_min < t_high) & (ep_t1_min > t_low)

        windows_to_plot = [
            {"label": "", "mask": in_win_mask, "t_low": t_low, "t_high": t_high},
        ]

    for w_item in windows_to_plot:
        m_cur = w_item["mask"]
        w_item["n_clean"] = int(np.sum(m_cur))
        w_item["dur_sec"] = int(round((w_item["t_high"] - w_item["t_low"]) * 60.0))
        if w_item["n_clean"] > 0:
            psd_slice_agg = (
                np.median(psd_all_uv[m_cur], axis=0)
                if use_median else np.mean(psd_all_uv[m_cur], axis=0)
            )
            bp_slice = yasa.bandpower_from_psd(
                psd_slice_agg, freqs, ch_names=ch_order, bands=selected_bands, relative=is_relative
            )
            if is_relative:
                for _, _, b_name in selected_bands:
                    bp_slice[b_name] = bp_slice[b_name] * 100.0
            if "Chan" in bp_slice.columns:
                bp_slice = bp_slice.set_index("Chan")
            w_item["bp_df"] = bp_slice
        else:
            w_item["bp_df"] = None

    # Pair-lock Baseline and Stimulation colorbars in Dynamic Scale so side-by-side maps share one scale.
    if not use_fixed_scale and len(windows_to_plot) == 2:
        for _, _, b_name in selected_bands:
            pair_vals = [
                w_item["bp_df"].loc[ch_order, b_name].to_numpy(dtype=float)
                for w_item in windows_to_plot if w_item["bp_df"] is not None
            ]
            if pair_vals:
                concat_vals = np.concatenate(pair_vals)
                vlim_map[b_name] = (float(np.nanmin(concat_vals)), float(np.nanmax(concat_vals)))

    stage_check_time = (
        target_stim_min
        if (compare_stim and target_stim_min is not None)
        else 0.5 * (windows_to_plot[0]["t_low"] + windows_to_plot[0]["t_high"])
    )
    current_stage_label = "Unknown"
    for st_item in win_stages:
        if st_item["st_t0"] <= stage_check_time <= st_item["st_t1"]:
            current_stage_label = st_item["stage"]

    active_stim_label = "None (Baseline)"
    if not (compare_stim and target_stim_min is not None):
        t_low_s = windows_to_plot[0]["t_low"]
        t_high_s = windows_to_plot[0]["t_high"]
        for wm in win_markers:
            if wm["is_exp"]:
                if t_low_s >= wm["time_min"]:
                    active_stim_label = wm["desc"]
                elif t_high_s > wm["time_min"]:
                    active_stim_label = f"{wm['desc']} (Partial Overlap)"

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    if compare_stim and target_stim_min is not None:
        scale_note = "Global Window Scale" if use_fixed_scale else "Pair-Locked Pre/Post Scale"
        d_pre = windows_to_plot[0]["dur_sec"]
        d_post = windows_to_plot[1]["dur_sec"]
        title = f"Split-Screen: Pre- vs. Post-Stimulus ({target_stim_name})"
        subtitle = (
            f"{recording_label} | Awakening #{awake_num} | Stage at Onset: {current_stage_label} | "
            f"Baseline {d_pre}s vs. Stim {d_post}s | {scale_note}"
        )
    else:
        title = (
            f"Time-Resolved Topography: [{windows_to_plot[0]['t_low']:.2f} to {windows_to_plot[0]['t_high']:.2f} min]"
        )
        subtitle = (
            f"{recording_label} | Awakening #{awake_num} | Stage: {current_stage_label} | "
            f"Stimulus: {active_stim_label} | Clean Epochs: {windows_to_plot[0]['n_clean']}"
        )

    cmap = "RdBu_r" if is_relative else "viridis"
    unit = "%" if is_relative else "µV²"

    rows_out: list[dict[str, Any]] = []
    for win_data in windows_to_plot:
        bp_slice = win_data["bp_df"]
        n_clean = win_data["n_clean"]
        row_label = (
            f"{win_data['label']} ({win_data['dur_sec']}s, n={n_clean})"
            if win_data["label"]
            else f"n={n_clean} epochs"
        )
        bands_row = []
        empty_msg = ""
        if bp_slice is not None and n_clean > 0:
            for _, _, b_name in selected_bands:
                vals = bp_slice.loc[ch_order, b_name].to_numpy(dtype=float)
                vlim = vlim_map.get(b_name, (None, None))
                g = _interpolate_band_grid(topo_interp, vals, vlim=vlim)
                g["name"] = b_name
                bands_row.append(g)
        else:
            empty_msg = (
                f"All epochs in {win_data['label'] or 'window'} "
                f"[{win_data['t_low']:.2f}, {win_data['t_high']:.2f}] min were rejected as artifacts."
            )
        rows_out.append({
            "label": row_label,
            "raw_label": win_data["label"],
            "t_low": round(float(win_data["t_low"]), 4),
            "t_high": round(float(win_data["t_high"]), 4),
            "dur_sec": int(win_data["dur_sec"]),
            "n_clean": int(n_clean),
            "empty_msg": empty_msg,
            "bands": bands_row,
        })

    windows_meta = [
        {
            "label": w["label"],
            "t_low": round(float(w["t_low"]), 4),
            "t_high": round(float(w["t_high"]), 4),
            "dur_sec": int(w["dur_sec"]),
            "n_clean": int(w["n_clean"]),
        }
        for w in windows_to_plot
    ]

    return sanitize_json_value({
        "status": "ok",
        "message": "",
        "fallback_notice": fallback_notice,
        "title": title,
        "subtitle": subtitle,
        "cmap": cmap,
        "unit": unit,
        "geometry": topo_interp["geometry"],
        "rows": rows_out,
        "windows": windows_meta,
        "active_stage": current_stage_label,
        "active_stim": active_stim_label,
        "n_clean": windows_meta[0]["n_clean"],
        "timeline": {
            "total_dur_min": round(float(total_dur_min), 4),
            "sub_win_min": round(float(sub_win_min), 4),
            "stages": win_stages,
            "markers": win_markers,
            "rejected_intervals": [[round(float(a), 5), round(float(b), 5)] for a, b in rejected_intervals],
            "target_stim_min": target_stim_min,
            "target_stim_name": target_stim_name,
            "windows": windows_meta,
        },
    })


def compute_epoch_details(
    eeg_ptp: np.ndarray,
    eeg_step: np.ndarray,
    emg_ptp: np.ndarray,
    eeg_names: list[str],
    emg_names: list[str],
    sfreq: float,
    flat_uv: float,
    ptp_uv: float,
    step_uv_ms: float,
    emg_uv: float,
    ep_dur: float,
    total_dur_min: float,
    overrides: dict[int, str] | None = None,
) -> dict[str, Any]:
    """Evaluate per-epoch artifact criteria, diagnose offending channels, and apply manual overrides."""
    valid_auto, auto_rej_mask, _, _, _, _ = evaluate_artifact_masks(
        eeg_ptp, eeg_step, emg_ptp, sfreq, flat_uv, ptp_uv, step_uv_ms, emg_uv
    )
    n_ep = int(auto_rej_mask.shape[0])
    n_eeg = int(eeg_ptp.shape[1]) if eeg_ptp.ndim == 2 else 0
    n_emg = int(emg_ptp.shape[1]) if emg_ptp.ndim == 2 else 0

    flat_lim = float(flat_uv) * 1e-6
    ptp_lim = float(ptp_uv) * 1e-6
    step_scale = 1000.0 / max(1.0, float(sfreq))  # V/sample -> µV/ms via * 1e6 / (1000 / sf)
    step_lim = float(step_uv_ms) * step_scale * 1e-6
    emg_lim = float(emg_uv) * 1e-6

    flat_m = (eeg_ptp < flat_lim) if (n_ep > 0 and n_eeg > 0) else np.zeros((n_ep, 0), dtype=bool)
    ptp_m = (eeg_ptp > ptp_lim) if (n_ep > 0 and n_eeg > 0) else np.zeros((n_ep, 0), dtype=bool)
    step_m = (eeg_step > step_lim) if (n_ep > 0 and n_eeg > 0) else np.zeros((n_ep, 0), dtype=bool)
    emg_m = (emg_ptp > emg_lim) if (n_ep > 0 and n_emg > 0) else np.zeros((n_ep, 0), dtype=bool)

    overrides_clean: dict[int, str] = {}
    if overrides:
        for k, v in overrides.items():
            ki = int(k)
            if 0 <= ki < n_ep and v in ("keep", "reject"):
                overrides_clean[ki] = v

    final_rej_mask = auto_rej_mask.copy()
    r_flat = np.any(flat_m, axis=1) if n_eeg > 0 else np.zeros(n_ep, dtype=bool)
    r_ptp = (~r_flat) & (np.any(ptp_m, axis=1) if n_eeg > 0 else np.zeros(n_ep, dtype=bool))
    r_step = (~r_flat) & (~r_ptp) & (np.any(step_m, axis=1) if n_eeg > 0 else np.zeros(n_ep, dtype=bool))
    r_emg = (~r_flat) & (~r_ptp) & (~r_step) & (np.any(emg_m, axis=1) if n_emg > 0 else np.zeros(n_ep, dtype=bool))

    epoch_items: list[dict[str, Any]] = []
    n_manual_keep = 0
    n_manual_reject = 0

    for ei in range(n_ep):
        t0_min = ((ei * ep_dur) / 60.0) - total_dur_min
        t1_min = (((ei + 1) * ep_dur) / 60.0) - total_dur_min
        auto_rej = bool(auto_rej_mask[ei])
        auto_reason = "Clean"
        trigger_ch = ""
        trigger_val = None

        if r_flat[ei]:
            auto_reason = "Flatline"
            bad_cols = np.flatnonzero(flat_m[ei])
            if bad_cols.size > 0:
                ci = int(bad_cols[int(np.argmin(eeg_ptp[ei, bad_cols]))])
                trigger_ch = eeg_names[ci]
                trigger_val = round(float(eeg_ptp[ei, ci]) * 1e6, 2)
        elif r_ptp[ei]:
            auto_reason = "Max PTP"
            bad_cols = np.flatnonzero(ptp_m[ei])
            if bad_cols.size > 0:
                ci = int(bad_cols[int(np.argmax(eeg_ptp[ei, bad_cols]))])
                trigger_ch = eeg_names[ci]
                trigger_val = round(float(eeg_ptp[ei, ci]) * 1e6, 1)
        elif r_step[ei]:
            auto_reason = "Voltage Step"
            bad_cols = np.flatnonzero(step_m[ei])
            if bad_cols.size > 0:
                ci = int(bad_cols[int(np.argmax(eeg_step[ei, bad_cols]))])
                trigger_ch = eeg_names[ci]
                trigger_val = round(float(eeg_step[ei, ci]) * 1e6 / step_scale, 1)
        elif r_emg[ei]:
            auto_reason = "EMG Activity"
            bad_cols = np.flatnonzero(emg_m[ei])
            if bad_cols.size > 0:
                ci = int(bad_cols[int(np.argmax(emg_ptp[ei, bad_cols]))])
                trigger_ch = emg_names[ci]
                trigger_val = round(float(emg_ptp[ei, ci]) * 1e6, 1)

        ov = overrides_clean.get(ei)
        if ov == "keep":
            final_rej_mask[ei] = False
            if auto_rej:
                n_manual_keep += 1
        elif ov == "reject":
            final_rej_mask[ei] = True
            if not auto_rej:
                n_manual_reject += 1

        final_status = "rejected" if final_rej_mask[ei] else "clean"
        epoch_items.append({
            "idx": ei,
            "t0_min": round(float(t0_min), 4),
            "t1_min": round(float(t1_min), 4),
            "auto_status": "rejected" if auto_rej else "clean",
            "auto_reason": auto_reason,
            "trigger_ch": trigger_ch,
            "trigger_val": trigger_val,
            "override": ov,
            "final_status": final_status,
        })

    valid_idx = np.flatnonzero(~final_rej_mask)
    keep_mask = ~final_rej_mask
    # Recompute drop counts respecting manual overrides
    r_flat_f = final_rej_mask & r_flat
    r_ptp_f = final_rej_mask & r_ptp
    r_step_f = final_rej_mask & r_step
    r_emg_f = final_rej_mask & r_emg
    r_manual_f = final_rej_mask & (~auto_rej_mask)

    drop_counts = {
        "Retained (Clean)": int(np.sum(keep_mask)),
        "Min Amplitude (Flatline)": int(np.sum(r_flat_f)),
        "Max Amplitude (PTP)": int(np.sum(r_ptp_f)),
        "Voltage Step": int(np.sum(r_step_f)),
        "EMG Activity": int(np.sum(r_emg_f)),
    }
    if int(np.sum(r_manual_f)) > 0:
        drop_counts["Manual Reject"] = int(np.sum(r_manual_f))

    chan_fail_counts = (
        np.sum((flat_m | ptp_m | step_m) & final_rej_mask[:, None], axis=0, dtype=int)
        if (n_ep > 0 and n_eeg > 0)
        else np.zeros(n_eeg, dtype=int)
    )
    emg_fail_counts = (
        np.sum(emg_m & final_rej_mask[:, None], axis=0, dtype=int)
        if (n_ep > 0 and n_emg > 0)
        else np.zeros(n_emg, dtype=int)
    )
    criterion_chan_counts = {
        "Min Amplitude (Flatline)": np.sum(flat_m[r_flat_f], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_flat_f)) else np.zeros(n_eeg, dtype=int),
        "Max Amplitude (PTP)": np.sum(ptp_m[r_ptp_f], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_ptp_f)) else np.zeros(n_eeg, dtype=int),
        "Voltage Step": np.sum(step_m[r_step_f], axis=0, dtype=int) if (n_eeg > 0 and np.any(r_step_f)) else np.zeros(n_eeg, dtype=int),
        "EMG Activity": np.sum(emg_m[r_emg_f], axis=0, dtype=int) if (n_emg > 0 and np.any(r_emg_f)) else np.zeros(n_emg, dtype=int),
    }

    return {
        "valid_idx": valid_idx,
        "rej_mask": final_rej_mask,
        "drop_counts": drop_counts,
        "chan_fail_counts": chan_fail_counts,
        "emg_fail_counts": emg_fail_counts,
        "criterion_chan_counts": criterion_chan_counts,
        "epoch_items": epoch_items,
        "override_summary": {
            "n_overrides": len(overrides_clean),
            "n_manual_keep": int(n_manual_keep),
            "n_manual_reject": int(n_manual_reject),
        },
    }


def _fit_single_spectrum_1f(
    freqs: np.ndarray,
    psd_uv: np.ndarray,
    fmin: float = 1.0,
    fmax: float = 40.0,
    max_n_peaks: int = 6,
    min_peak_height: float = 0.12,
    bw_limits: tuple[float, float] = (0.5, 6.0),
) -> dict[str, Any] | None:
    """Fit FOOOF-style log-log aperiodic (1/f) baseline plus Gaussian oscillatory peaks."""
    f_arr = np.asarray(freqs, dtype=np.float64)
    p_arr = np.asarray(psd_uv, dtype=np.float64)
    lo = max(float(fmin), float(f_arr[0]) if f_arr.size else 0.5, 0.5)
    hi = min(float(fmax), float(f_arr[-1]) if f_arr.size else 40.0)
    mask = (f_arr >= lo) & (f_arr <= hi) & np.isfinite(p_arr) & (p_arr > 0)
    if np.sum(mask) < 6:
        return None

    f_sub = f_arr[mask]
    log_f = np.log10(f_sub)
    y = np.log10(np.maximum(p_arr[mask], 1e-12))

    # Step 1: Robust initial aperiodic fit (offset - exponent * log10(f))
    slope0, intercept0 = np.polyfit(log_f, y, 1)
    init_ap = np.array([intercept0, max(0.0, -slope0)], dtype=np.float64)
    res_rob = scipy_optimize.least_squares(
        lambda params: (params[0] - params[1] * log_f) - y,
        init_ap,
        loss="soft_l1",
        f_scale=0.1,
    )
    ap_off0, ap_exp0 = float(res_rob.x[0]), float(res_rob.x[1])
    ap0_curve = ap_off0 - ap_exp0 * log_f

    # Step 2: Iterative peak finding on flattened residual spectrum
    flat_res = y - ap0_curve
    sigma_lo = max(0.15, float(bw_limits[0]) / 2.3548)
    sigma_hi = max(sigma_lo + 0.1, float(bw_limits[1]) / 2.3548)
    df_step = float(np.median(np.diff(f_sub))) if len(f_sub) > 1 else 0.25

    peaks_init: list[tuple[float, float, float]] = []
    work_res = flat_res.copy()
    for _ in range(max_n_peaks):
        mad = float(np.median(np.abs(work_res - np.median(work_res)))) * 1.4826
        thresh = max(float(min_peak_height), 1.5 * mad)
        pk_idx = int(np.argmax(work_res))
        pk_val = float(work_res[pk_idx])
        if pk_val < thresh:
            break
        # Skip edge spikes that aren't true local maxima
        if 0 < pk_idx < len(work_res) - 1 and (
            work_res[pk_idx] < work_res[pk_idx - 1] or work_res[pk_idx] < work_res[pk_idx + 1]
        ):
            work_res[pk_idx] = 0.0
            continue
        cf = float(f_sub[pk_idx])
        half_lvl = 0.5 * pk_val
        li = pk_idx
        while li > 0 and work_res[li] > half_lvl:
            li -= 1
        ri = pk_idx
        while ri < len(work_res) - 1 and work_res[ri] > half_lvl:
            ri += 1
        fwhm = max(df_step, float(f_sub[ri] - f_sub[li]))
        sig = float(np.clip(fwhm / 2.3548, sigma_lo, sigma_hi))
        peaks_init.append((cf, pk_val, sig))
        work_res = work_res - pk_val * np.exp(-0.5 * ((f_sub - cf) / sig) ** 2)

    # Step 3: Jointly refine Gaussian peaks if any were found
    peaks_final: list[dict[str, float]] = []
    g_total = np.zeros_like(y)
    if peaks_init:
        p0_list: list[float] = []
        lb_list: list[float] = []
        ub_list: list[float] = []
        for cf, amp, sig in peaks_init:
            p0_list.extend([cf, amp, sig])
            lb_list.extend([max(lo, cf - 2.0), 0.01, sigma_lo])
            ub_list.extend([min(hi, cf + 2.0), max(amp * 2.5, 1.5), sigma_hi])
        p0 = np.asarray(p0_list, dtype=np.float64)
        lb = np.asarray(lb_list, dtype=np.float64)
        ub = np.asarray(ub_list, dtype=np.float64)
        n_pk = len(peaks_init)

        def _gauss_sum(params: np.ndarray) -> np.ndarray:
            acc = np.zeros_like(f_sub)
            for k in range(n_pk):
                c_k, a_k, s_k = params[3 * k], params[3 * k + 1], params[3 * k + 2]
                acc += a_k * np.exp(-0.5 * ((f_sub - c_k) / s_k) ** 2)
            return acc

        try:
            opt = scipy_optimize.least_squares(
                lambda params: _gauss_sum(params) - flat_res,
                p0,
                bounds=(lb, ub),
                max_nfev=300,
            )
            best_p = opt.x
        except Exception:
            best_p = p0

        g_total = _gauss_sum(best_p)
        for k in range(n_pk):
            c_k = float(best_p[3 * k])
            a_k = float(best_p[3 * k + 1])
            s_k = float(best_p[3 * k + 2])
            if a_k >= float(min_peak_height) * 0.75:
                peaks_final.append({
                    "cf_hz": round(c_k, 2),
                    "power_log10": round(a_k, 4),
                    "power_db": round(a_k * 10.0, 2),
                    "bw_hz": round(s_k * 2.3548, 2),
                })
        peaks_final.sort(key=lambda pk: pk["power_db"], reverse=True)

    # Step 4: Final OLS aperiodic fit on peak-subtracted spectrum
    y_ap_target = y - g_total
    A = np.vstack([np.ones_like(log_f), -log_f]).T
    coef, _, _, _ = np.linalg.lstsq(A, y_ap_target, rcond=None)
    ap_offset = float(coef[0])
    ap_exponent = float(coef[1])
    ap_line = ap_offset - ap_exponent * log_f
    y_fit = ap_line + g_total

    ss_res = float(np.sum((y - y_fit) ** 2))
    ss_tot = float(np.sum((y - np.mean(y)) ** 2))
    r_squared = float(np.clip(1.0 - ss_res / max(ss_tot, 1e-12), 0.0, 1.0))
    mae = float(np.mean(np.abs(y - y_fit)))

    return {
        "freqs": np.round(f_sub, 4).tolist(),
        "exponent": round(ap_exponent, 4),
        "offset": round(ap_offset, 4),
        "r_squared": round(r_squared, 4),
        "mae": round(mae, 4),
        "peaks": peaks_final,
        "aperiodic_db": np.round(ap_line * 10.0, 4).tolist(),
        "full_fit_db": np.round(y_fit * 10.0, 4).tolist(),
        "periodic_db": np.round(g_total * 10.0, 4).tolist(),
    }


def compute_aperiodic_decomposition(
    clean_psd_bundle: dict[str, Any] | None,
    use_median: bool = False,
    fmin: float = 1.0,
    fmax: float = 40.0,
    rec_label: str = "",
    segment_idx: int | None = None,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Compute FOOOF-style aperiodic (1/f) slope/offset and periodic oscillatory peaks."""
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for aperiodic 1/f decomposition.",
        }, pd.DataFrame()

    psd_ep_uv = clean_psd_bundle["psd_uv"]
    freqs = np.asarray(clean_psd_bundle["freqs"], dtype=np.float64)
    ch_names = list(clean_psd_bundle["ch_names"])
    if freqs.size < 6 or not ch_names:
        return {"status": "empty", "message": "Insufficient frequency bins for 1/f fit."}, pd.DataFrame()

    lo = max(0.5, float(fmin))
    hi = min(float(freqs[-1]), max(lo + 4.0, float(fmax)))

    psd_ch = np.median(psd_ep_uv, axis=0) if use_median else np.mean(psd_ep_uv, axis=0)
    mean_psd = np.mean(psd_ch, axis=0)
    mean_fit = _fit_single_spectrum_1f(freqs, mean_psd, fmin=lo, fmax=hi)
    if mean_fit is None:
        return {"status": "empty", "message": "Fitting range contains too few frequency bins."}, pd.DataFrame()

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    fit_range_str = f"{lo:g}-{hi:g}"
    rows: list[dict[str, Any]] = []

    for ci, ch in enumerate(ch_names):
        fit_ch = _fit_single_spectrum_1f(freqs, psd_ch[ci], fmin=lo, fmax=hi)
        if fit_ch is None:
            continue
        pks = fit_ch["peaks"]
        p0 = pks[0] if pks else None
        all_pks_str = "; ".join(f"{pk['cf_hz']:.1f} Hz ({pk['power_db']:+.1f} dB)" for pk in pks) if pks else "None"
        rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Channel": ch,
            "Fit_Range_Hz": fit_range_str,
            "Exponent": fit_ch["exponent"],
            "Offset": fit_ch["offset"],
            "R2": fit_ch["r_squared"],
            "MAE": fit_ch["mae"],
            "N_Peaks": len(pks),
            "Primary_Peak_Hz": p0["cf_hz"] if p0 else None,
            "Primary_Peak_Power_dB": p0["power_db"] if p0 else None,
            "Primary_Peak_BW_Hz": p0["bw_hz"] if p0 else None,
            "All_Peaks": all_pks_str,
        })

    ap_df = pd.DataFrame(rows)
    summary = {
        "mean_exponent": mean_fit["exponent"],
        "mean_offset": mean_fit["offset"],
        "mean_r2": mean_fit["r_squared"],
        "ch_mean_exponent": round(float(ap_df["Exponent"].mean()), 4) if not ap_df.empty else mean_fit["exponent"],
        "ch_mean_r2": round(float(ap_df["R2"].mean()), 4) if not ap_df.empty else mean_fit["r_squared"],
        "n_peaks_mean": len(mean_fit["peaks"]),
        "primary_peak": mean_fit["peaks"][0] if mean_fit["peaks"] else None,
        "fmin": round(lo, 2),
        "fmax": round(hi, 2),
    }

    payload = sanitize_json_value({
        "status": "ok",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "summary": summary,
        "overlay": {
            "freqs": mean_fit["freqs"],
            "aperiodic_db": mean_fit["aperiodic_db"],
            "full_fit_db": mean_fit["full_fit_db"],
            "periodic_db": mean_fit["periodic_db"],
            "peaks": mean_fit["peaks"],
            "exponent": mean_fit["exponent"],
            "offset": mean_fit["offset"],
            "r_squared": mean_fit["r_squared"],
        },
        "table": df_to_records(ap_df),
    })
    return payload, ap_df


def compute_trajectory_data(
    clean_psd_bundle: dict[str, Any] | None,
    selected_bands: list[tuple[float, float, str]],
    is_relative: bool,
    use_median: bool,
    bin_sec: float,
    total_dur_min: float,
    win_stages: list[dict[str, Any]],
    win_markers: list[dict[str, Any]],
    channels: list[str] | None = None,
    rec_label: str = "",
    segment_idx: int | None = None,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Compute binned bandpower and arousal ratio trajectories across the pre-awakening window."""
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
        or not selected_bands
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for trajectory analysis.",
        }, pd.DataFrame()

    all_chs = list(clean_psd_bundle["ch_names"])
    valid_chs = [c for c in (channels or []) if c in all_chs] or all_chs
    ch_idx = [all_chs.index(c) for c in valid_chs]
    psd_uv = clean_psd_bundle["psd_uv"][:, ch_idx, :]
    freqs = np.asarray(clean_psd_bundle["freqs"], dtype=np.float64)
    ep_start_sec = np.asarray(clean_psd_bundle["ep_start_sec"], dtype=np.float64)
    ep_dur = float(clean_psd_bundle["ep_dur"])
    dur_min = max(0.25, float(total_dur_min))

    ep_t0_min = (ep_start_sec / 60.0) - dur_min
    ep_t1_min = ((ep_start_sec + ep_dur) / 60.0) - dur_min
    ep_center_min = 0.5 * (ep_t0_min + ep_t1_min)

    bin_w_sec = max(15.0, min(300.0, float(bin_sec)))
    bin_w_min = bin_w_sec / 60.0
    n_bins = max(1, int(math.ceil(dur_min / bin_w_min - 1e-9)))
    bin_edges = [max(-dur_min, -i * bin_w_min) for i in range(n_bins, -1, -1)]
    # Ensure exact left and right bounds
    bin_edges[0] = -dur_min
    bin_edges[-1] = 0.0

    # Canonical bands for arousal ratios (clipped to available spectrum)
    f_hi_max = float(freqs[-1]) if freqs.size else 45.0
    ratio_bands = [
        (0.5, min(4.0, f_hi_max), "_SWA"),
        (4.0, min(8.0, f_hi_max), "_Theta"),
        (8.0, min(12.0, f_hi_max), "_Alpha"),
        (15.0, min(25.0, f_hi_max), "_Beta"),
    ]
    ratio_bands_ok = [b for b in ratio_bands if b[0] < b[1]]

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    band_names = [b[2] for b in selected_bands]
    series_bands: dict[str, list[float | None]] = {bn: [] for bn in band_names}
    series_ratios: dict[str, list[float | None]] = {"SWA/Beta": [], "Alpha/Theta": []}
    bin_centers: list[float] = []
    rows: list[dict[str, Any]] = []

    for bi in range(len(bin_edges) - 1):
        t0 = float(bin_edges[bi])
        t1 = float(bin_edges[bi + 1])
        if t1 - t0 < 1e-5:
            continue
        tc = 0.5 * (t0 + t1)
        bin_centers.append(round(tc, 4))

        m = (ep_center_min >= t0) & (ep_center_min <= t1)
        if not np.any(m):
            m = (ep_t0_min < t1) & (ep_t1_min > t0)
        n_bin_ep = int(np.sum(m))

        bin_stage = "UNS"
        for st_item in win_stages:
            if st_item["st_t0"] <= tc <= st_item["st_t1"]:
                bin_stage = st_item["stage"]

        row_d: dict[str, Any] = {
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Bin_Start_min": round(t0, 2),
            "Bin_End_min": round(t1, 2),
            "Bin_Center_min": round(tc, 2),
            "Stage": bin_stage,
            "Clean_Epochs": n_bin_ep,
        }

        if n_bin_ep > 0:
            ep_slice = psd_uv[m]
            agg_ch = np.median(ep_slice, axis=0) if use_median else np.mean(ep_slice, axis=0)
            bp_sel = yasa.bandpower_from_psd(
                agg_ch, freqs, ch_names=valid_chs, bands=selected_bands, relative=is_relative
            )
            for bn in band_names:
                val = float(bp_sel[bn].mean()) * (100.0 if is_relative else 1.0)
                val_r = round(val, 4) if math.isfinite(val) else None
                series_bands[bn].append(val_r)
                row_d[bn] = val_r

            bp_abs = yasa.bandpower_from_psd(
                agg_ch, freqs, ch_names=valid_chs, bands=ratio_bands_ok, relative=False
            )
            swa_v = float(bp_abs["_SWA"].mean()) if "_SWA" in bp_abs.columns else np.nan
            th_v = float(bp_abs["_Theta"].mean()) if "_Theta" in bp_abs.columns else np.nan
            al_v = float(bp_abs["_Alpha"].mean()) if "_Alpha" in bp_abs.columns else np.nan
            be_v = float(bp_abs["_Beta"].mean()) if "_Beta" in bp_abs.columns else np.nan

            sb_ratio = round(swa_v / be_v, 3) if (math.isfinite(swa_v) and math.isfinite(be_v) and be_v > 1e-12) else None
            at_ratio = round(al_v / th_v, 3) if (math.isfinite(al_v) and math.isfinite(th_v) and th_v > 1e-12) else None
            series_ratios["SWA/Beta"].append(sb_ratio)
            series_ratios["Alpha/Theta"].append(at_ratio)
            row_d["SWA_Beta_Ratio"] = sb_ratio
            row_d["Alpha_Theta_Ratio"] = at_ratio
        else:
            for bn in band_names:
                series_bands[bn].append(None)
                row_d[bn] = None
            series_ratios["SWA/Beta"].append(None)
            series_ratios["Alpha/Theta"].append(None)
            row_d["SWA_Beta_Ratio"] = None
            row_d["Alpha_Theta_Ratio"] = None

        rows.append(row_d)

    traj_df = pd.DataFrame(rows)
    unit = "%" if is_relative else "µV²"
    payload = sanitize_json_value({
        "status": "ok" if rows else "empty",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "bin_sec": int(round(bin_w_sec)),
        "total_dur_min": round(dur_min, 4),
        "unit": unit,
        "channels": valid_chs,
        "all_channels": all_chs,
        "bin_centers_min": bin_centers,
        "band_names": band_names,
        "band_series": series_bands,
        "ratio_series": series_ratios,
        "stages": win_stages,
        "markers": win_markers,
        "table": df_to_records(traj_df),
    })
    return payload, traj_df


def compute_micro_architecture(
    selected_segment: mne.io.BaseRaw | None,
    clean_ep_mask: np.ndarray | None,
    ep_dur: float,
    win_stages: list[dict[str, Any]],
    win_markers: list[dict[str, Any]],
    rejected_intervals: list[tuple[float, float]],
    sp_fmin: float = 12.0,
    sp_fmax: float = 15.0,
    rec_label: str = "",
    segment_idx: int | None = None,
    ma_summary: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], pd.DataFrame, pd.DataFrame]:
    """Detect spindles, slow oscillations, SO-spindle phase coupling, and +MA density inside clean epochs."""
    if selected_segment is None or clean_ep_mask is None or len(clean_ep_mask) == 0:
        return {
            "status": "empty",
            "message": "No clean epochs available for spindle & slow-oscillation detection.",
        }, pd.DataFrame(), pd.DataFrame()

    eeg_picks = mne.pick_types(selected_segment.info, eeg=True)
    if len(eeg_picks) == 0:
        return {"status": "empty", "message": "No EEG channels available."}, pd.DataFrame(), pd.DataFrame()

    sf = float(selected_segment.info["sfreq"])
    n_times = int(selected_segment.n_times)
    total_dur_min = float(selected_segment.times[-1]) / 60.0
    ep_samps = int(round(float(ep_dur) * sf))

    clean_hypno = np.zeros(n_times, dtype=np.int32)
    for ei, is_clean in enumerate(clean_ep_mask):
        if is_clean:
            s0 = ei * ep_samps
            s1 = min(n_times, (ei + 1) * ep_samps)
            if s1 > s0:
                clean_hypno[s0:s1] = 1

    clean_samps = int(np.sum(clean_hypno == 1))
    clean_dur_min = clean_samps / sf / 60.0
    if clean_dur_min <= 0.05:
        return {
            "status": "empty",
            "message": "Clean EEG duration is too short (< 3 s) for spindle/SO detection.",
        }, pd.DataFrame(), pd.DataFrame()

    eeg_names = [selected_segment.ch_names[p] for p in eeg_picks]
    data_uv = selected_segment.get_data(picks=eeg_picks) * 1e6

    yasa_logger = logging.getLogger("yasa")
    prev_lvl = yasa_logger.level
    sp_df = pd.DataFrame()
    sw_df = pd.DataFrame()
    try:
        yasa_logger.setLevel(logging.ERROR)
        try:
            sp_res = yasa.spindles_detect(
                data_uv,
                sf=sf,
                ch_names=eeg_names,
                hypno=clean_hypno,
                include=(1,),
                freq_sp=(float(sp_fmin), float(sp_fmax)),
                verbose=False,
            )
            if sp_res is not None:
                sp_df = sp_res.summary()
        except Exception:
            sp_df = pd.DataFrame()

        try:
            sw_res = yasa.sw_detect(
                data_uv,
                sf=sf,
                ch_names=eeg_names,
                hypno=clean_hypno,
                include=(1,),
                freq_sw=(0.3, 1.5),
                verbose=False,
            )
            if sw_res is not None:
                sw_df = sw_res.summary()
        except Exception:
            sw_df = pd.DataFrame()
    finally:
        yasa_logger.setLevel(prev_lvl)

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    rows: list[dict[str, Any]] = []
    spindle_events: list[dict[str, Any]] = []
    sw_events: list[dict[str, Any]] = []

    for ch in eeg_names:
        ch_sp = sp_df[sp_df["Channel"] == ch] if (not sp_df.empty and "Channel" in sp_df.columns) else pd.DataFrame()
        ch_sw = sw_df[sw_df["Channel"] == ch] if (not sw_df.empty and "Channel" in sw_df.columns) else pd.DataFrame()

        sp_cnt = int(len(ch_sp))
        sw_cnt = int(len(ch_sw))
        rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Channel": ch,
            "Clean_Dur_min": round(clean_dur_min, 2),
            "Spindle_Count": sp_cnt,
            "Spindle_Density_per_min": round(sp_cnt / clean_dur_min, 2),
            "Spindle_Mean_Dur_s": round(float(ch_sp["Duration"].mean()), 3) if sp_cnt > 0 else None,
            "Spindle_Mean_Amp_uV": round(float(ch_sp["Amplitude"].mean()), 2) if sp_cnt > 0 else None,
            "Spindle_Mean_Freq_Hz": round(float(ch_sp["Frequency"].mean()), 2) if sp_cnt > 0 else None,
            "SW_Count": sw_cnt,
            "SW_Density_per_min": round(sw_cnt / clean_dur_min, 2),
            "SW_Mean_PTP_uV": round(float(ch_sw["PTP"].mean()), 2) if sw_cnt > 0 else None,
            "SW_Mean_Freq_Hz": round(float(ch_sw["Frequency"].mean()), 2) if sw_cnt > 0 else None,
            "SW_Mean_Slope_uV_s": round(float(ch_sw["Slope"].mean()), 1) if sw_cnt > 0 else None,
        })

    if not sp_df.empty:
        for _, r in sp_df.iterrows():
            spindle_events.append({
                "channel": str(r["Channel"]),
                "t0_min": round((float(r["Start"]) / 60.0) - total_dur_min, 4),
                "t1_min": round((float(r["End"]) / 60.0) - total_dur_min, 4),
                "freq_hz": round(float(r["Frequency"]), 2),
                "amp_uv": round(float(r["Amplitude"]), 1),
                "dur_s": round(float(r["Duration"]), 2),
            })

    if not sw_df.empty:
        for _, r in sw_df.iterrows():
            sw_events.append({
                "channel": str(r["Channel"]),
                "t0_min": round((float(r["Start"]) / 60.0) - total_dur_min, 4),
                "t1_min": round((float(r["End"]) / 60.0) - total_dur_min, 4),
                "ptp_uv": round(float(r["PTP"]), 1),
                "freq_hz": round(float(r["Frequency"]), 2),
                "slope": round(float(r["Slope"]), 1),
            })

    micro_df = pd.DataFrame(rows)
    from .extended_analysis import compute_so_spindle_coupling, extract_window_ma_summary

    eff_ma = ma_summary if ma_summary is not None else extract_window_ma_summary(win_stages, win_markers, total_dur_min)
    coupling_payload, coupling_df = compute_so_spindle_coupling(
        data_uv=data_uv,
        sf=sf,
        ch_names=eeg_names,
        sp_df=sp_df,
        sw_df=sw_df,
        ma_summary=eff_ma,
        rec_label=rec_label,
        segment_idx=segment_idx,
    )

    def _safe_mean(series_name: str, ndigits: int = 2) -> float | None:
        if micro_df.empty or series_name not in micro_df.columns:
            return None
        s = pd.to_numeric(micro_df[series_name], errors="coerce").dropna()
        return round(float(s.mean()), ndigits) if not s.empty else None

    summary = {
        "clean_dur_min": round(clean_dur_min, 2),
        "sp_range": f"{sp_fmin:g}-{sp_fmax:g} Hz",
        "total_spindles": int(len(spindle_events)),
        "mean_sp_density": _safe_mean("Spindle_Density_per_min", 2) or 0.0,
        "mean_sp_amp": _safe_mean("Spindle_Mean_Amp_uV", 1),
        "mean_sp_freq": _safe_mean("Spindle_Mean_Freq_Hz", 2),
        "total_sw": int(len(sw_events)),
        "mean_sw_density": _safe_mean("SW_Density_per_min", 2) or 0.0,
        "mean_sw_ptp": _safe_mean("SW_Mean_PTP_uV", 1),
        "mean_sw_slope": _safe_mean("SW_Mean_Slope_uV_s", 1),
    }

    payload = sanitize_json_value({
        "status": "ok",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "channels": eeg_names,
        "total_dur_min": round(total_dur_min, 4),
        "summary": summary,
        "spindle_events": spindle_events,
        "sw_events": sw_events,
        "coupling": coupling_payload,
        "stages": win_stages,
        "markers": win_markers,
        "rejected_intervals": [[round(float(a), 5), round(float(b), 5)] for a, b in rejected_intervals],
        "table": df_to_records(micro_df),
    })
    return payload, micro_df, coupling_df


_CANONICAL_LR_PAIRS: list[tuple[str, str]] = [
    ("Fp2", "Fp1"),
    ("AF4", "AF3"),
    ("AF8", "AF7"),
    ("F4", "F3"),
    ("F6", "F5"),
    ("F8", "F7"),
    ("FC4", "FC3"),
    ("FC6", "FC5"),
    ("FT8", "FT7"),
    ("C4", "C3"),
    ("C6", "C5"),
    ("T4", "T3"),
    ("T8", "T7"),
    ("CP4", "CP3"),
    ("CP6", "CP5"),
    ("TP8", "TP7"),
    ("P4", "P3"),
    ("P6", "P5"),
    ("P8", "P7"),
    ("T6", "T5"),
    ("PO4", "PO3"),
    ("PO8", "PO7"),
    ("O2", "O1"),
]
_PAIR_REGEX = re.compile(r"^([A-Za-z]+)(\d+)$")


def _detect_lr_pairs(ch_names: list[str]) -> list[tuple[str, str, str]]:
    """Detect homologous (pair_label, right_ch, left_ch) electrode pairs present in ch_names."""
    by_low = {c.lower(): c for c in ch_names}
    found: list[tuple[str, str, str]] = []
    used_chs: set[str] = set()

    for r_canon, l_canon in _CANONICAL_LR_PAIRS:
        rk = r_canon.lower()
        lk = l_canon.lower()
        if rk in by_low and lk in by_low:
            r_real, l_real = by_low[rk], by_low[lk]
            found.append((f"{r_real}/{l_real}", r_real, l_real))
            used_chs.add(r_real)
            used_chs.add(l_real)

    # Fallback regex detection for any remaining homologous numeric pairs (odd=Left, even=Right)
    for ch in ch_names:
        if ch in used_chs:
            continue
        m = _PAIR_REGEX.match(ch)
        if not m:
            continue
        prefix, num_s = m.group(1), m.group(2)
        num = int(num_s)
        if num % 2 == 1:
            r_cand_key = f"{prefix}{num + 1}".lower()
            if r_cand_key in by_low and by_low[r_cand_key] not in used_chs:
                r_real = by_low[r_cand_key]
                found.append((f"{r_real}/{ch}", r_real, ch))
                used_chs.add(r_real)
                used_chs.add(ch)
    return found


def compute_asymmetry_gradients(
    clean_psd_bundle: dict[str, Any] | None,
    use_median: bool = False,
    rec_label: str = "",
    segment_idx: int | None = None,
) -> tuple[dict[str, Any], pd.DataFrame]:
    """Compute log hemispheric asymmetry ln(R) - ln(L) and Anterior-Posterior regional gradients."""
    if (
        clean_psd_bundle is None
        or clean_psd_bundle.get("n_clean", 0) <= 0
        or clean_psd_bundle.get("psd_uv") is None
    ):
        return {
            "status": "empty",
            "message": "No clean epochs available for asymmetry & gradient analysis.",
        }, pd.DataFrame()

    psd_ep_uv = clean_psd_bundle["psd_uv"]
    freqs = np.asarray(clean_psd_bundle["freqs"], dtype=np.float64)
    ch_names = list(clean_psd_bundle["ch_names"])
    f_hi_max = float(freqs[-1]) if freqs.size else 45.0

    asym_bands = [
        (0.5, min(4.0, f_hi_max), "SWA"),
        (4.0, min(8.0, f_hi_max), "Theta"),
        (8.0, min(12.0, f_hi_max), "Alpha"),
        (15.0, min(25.0, f_hi_max), "Beta"),
    ]
    asym_bands = [b for b in asym_bands if b[0] < b[1]]
    band_labels = [b[2] for b in asym_bands]
    if not asym_bands or not ch_names:
        return {"status": "empty", "message": "Insufficient frequency bins or EEG channels."}, pd.DataFrame()

    psd_ch = np.median(psd_ep_uv, axis=0) if use_median else np.mean(psd_ep_uv, axis=0)
    bp = yasa.bandpower_from_psd(psd_ch, freqs, ch_names=ch_names, bands=asym_bands, relative=False)
    if "Chan" in bp.columns:
        bp = bp.set_index("Chan")

    awake_num = (segment_idx + 1) if segment_idx is not None else 1
    pairs = _detect_lr_pairs(ch_names)
    pair_items: list[dict[str, Any]] = []
    rows: list[dict[str, Any]] = []

    for pair_lbl, r_ch, l_ch in pairs:
        p_dict: dict[str, Any] = {"pair": pair_lbl, "right_ch": r_ch, "left_ch": l_ch, "values": {}}
        row_d: dict[str, Any] = {
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Category": "Hemispheric Pair",
            "Region_or_Pair": pair_lbl,
            "Channels": f"R:{r_ch} vs L:{l_ch}",
        }
        for bn in band_labels:
            rv = float(bp.loc[r_ch, bn])
            lv = float(bp.loc[l_ch, bn])
            asym = round(math.log(max(rv, 1e-12)) - math.log(max(lv, 1e-12)), 4) if (rv > 0 and lv > 0) else None
            p_dict["values"][bn] = asym
            row_d[f"{bn}_Index"] = asym
        pair_items.append(p_dict)
        rows.append(row_d)

    # Anterior-Posterior Regional Gradients
    frontal_chs = [c for c in ch_names if re.match(r"^(Fp|AF|F)\d*z?$", c, flags=re.IGNORECASE)]
    occipital_chs = [c for c in ch_names if re.match(r"^(O|PO)\d*z?$", c, flags=re.IGNORECASE)]
    parietal_chs = [c for c in ch_names if re.match(r"^P\d*z?$", c, flags=re.IGNORECASE)]
    posterior_chs = occipital_chs + [c for c in parietal_chs if c not in occipital_chs]

    ap_defs: list[tuple[str, list[str], list[str]]] = []
    if frontal_chs and occipital_chs:
        ap_defs.append(("Frontal vs Occipital", frontal_chs, occipital_chs))
    if frontal_chs and parietal_chs:
        ap_defs.append(("Frontal vs Parietal", frontal_chs, parietal_chs))
    if frontal_chs and posterior_chs and (occipital_chs and parietal_chs):
        ap_defs.append(("Frontal vs Posterior", frontal_chs, posterior_chs))

    ap_items: list[dict[str, Any]] = []
    for ap_lbl, ant_chs, post_chs in ap_defs:
        ap_dict: dict[str, Any] = {
            "label": ap_lbl,
            "ant_chs": ant_chs,
            "post_chs": post_chs,
            "log_values": {},
            "ratios": {},
        }
        row_ap: dict[str, Any] = {
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Category": "Anterior-Posterior",
            "Region_or_Pair": ap_lbl,
            "Channels": f"{'+'.join(ant_chs)} / {'+'.join(post_chs)}",
        }
        for bn in band_labels:
            ant_m = float(bp.loc[ant_chs, bn].mean())
            post_m = float(bp.loc[post_chs, bn].mean())
            log_g = round(math.log(max(ant_m, 1e-12)) - math.log(max(post_m, 1e-12)), 4) if (ant_m > 0 and post_m > 0) else None
            ratio_v = round(ant_m / max(post_m, 1e-12), 3) if post_m > 1e-12 else None
            ap_dict["log_values"][bn] = log_g
            ap_dict["ratios"][bn] = ratio_v
            row_ap[f"{bn}_Index"] = log_g
            row_ap[f"{bn}_Ratio"] = ratio_v
        ap_items.append(ap_dict)
        rows.append(row_ap)

    from .extended_analysis import compute_posterior_hot_zone

    hot_zone = compute_posterior_hot_zone(clean_psd_bundle, use_median=use_median)
    if hot_zone.get("status") == "ok":
        rows.append({
            "Recording": rec_label or "",
            "Awakening": awake_num,
            "Category": "Posterior Hot Zone",
            "Region_or_Pair": "Posterior Hot Zone (1–4 vs 20–45 Hz)",
            "Channels": "+".join(hot_zone.get("channels") or []),
            "Posterior_SWA_1_4_uV2": hot_zone.get("post_swa_uv2"),
            "Posterior_HF_20_45_uV2": hot_zone.get("post_hf_uv2"),
            "Posterior_HotZone_Index": hot_zone.get("hot_zone_index"),
        })

    asym_df = pd.DataFrame(rows)
    if not asym_df.empty:
        for bn in band_labels:
            if f"{bn}_Ratio" not in asym_df.columns:
                asym_df[f"{bn}_Ratio"] = None

    has_ok = bool(pair_items or ap_items or hot_zone.get("status") == "ok")
    payload = sanitize_json_value({
        "status": "ok" if has_ok else "empty",
        "message": "" if has_ok else "No homologous left/right pairs or frontal/posterior channels found.",
        "awakening_num": awake_num,
        "recording_label": rec_label or "",
        "bands": band_labels,
        "pairs": pair_items,
        "ap_gradients": ap_items,
        "hot_zone": hot_zone,
        "table": df_to_records(asym_df),
    })
    return payload, asym_df
