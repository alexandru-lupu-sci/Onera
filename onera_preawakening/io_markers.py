"""Recording/marker discovery, multi-format event parsing, sleep staging, and hypnogram builder.

Conventions & units:
- Unified marker DataFrames have 6 columns: ``["Type", "Description", "Position",
  "Length", "Channel", "Date"]`` where ``Position`` is a **1-based** sample index at
  ``fs`` Hz and ``Length`` is sample duration (``>= 1``).
- Sleep epochs are 30 s (`>= 45.0 s` run-length spans expand into contiguous 30 s rows);
  ``rich_csv`` uses 1-based epochs whereas ``.txt``/``.onera.json`` use 0-based indices.
- BrainVision ``SamplingInterval=`` values are in microseconds (``fs = 1_000_000 / us``).
- Pre-awakening windows returned by :func:`extract_window_stages_and_markers` use
  relative minutes ``[-total_dur_min, 0.0]`` (``0.0`` = awakening) and 0-based
  ``segment_idx``, whereas awakening reports use 1-based numbering.
"""

from __future__ import annotations

from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import datetime
import io
import json
import math
import os
from pathlib import Path
import re
import time
from typing import Any

import numpy as np
import pandas as pd
import yasa

from onera_common.eeg_shared import (
    SUPPORTED_EEG_EXTS,
    _parse_stage_and_ma,
    extract_recording_events,
    get_recording_stem,
    natural_sort_key,
    parse_onera_session_json,
    read_brainvision_markers,
    read_raw_eeg,
)

from .core import MARKER_PALETTE, STAGE_MAP, sanitize_json_value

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
_SCORING_STATUS_TOKENS = {
    "auto",
    "manual",
    "wake override",
    "flagged",
    "imported",
    "unscored",
    "agreed",
    "disagreement",
    "yasa tie-break",
    "yasa tie-break (+ma diff)",
    "+ma diff",
}
_STRIP_SCORING_SUFFIX_RE = re.compile(r"(?:_events|_annotations|_hypnogram|_scored|_scoring|_stages)$", re.IGNORECASE)
_STRIP_BIDS_MODALITY_RE = re.compile(r"_(?:eeg|ieeg|meg|psg)$", re.IGNORECASE)


def _norm_fs_path(path_obj: Path | str) -> str:
    """Return resolved, OS-normalized path string (falling back to unresolved on error)."""
    try:
        return os.path.normcase(str(Path(path_obj).resolve()))
    except Exception:
        return os.path.normcase(str(path_obj))


def _get_marker_stem(path: Path) -> str:
    """Return marker filename stem, stripping compound ``.onera.json`` suffix when present."""
    name = path.name
    if name.lower().endswith(".onera.json"):
        return name[:-11]
    return path.stem


def _norm_pair_stem(stem: str) -> str:
    """Lowercase and strip scoring (``_events``, ``_scored``, ...) and BIDS modality suffixes."""
    s = stem.lower()
    s = _STRIP_SCORING_SUFFIX_RE.sub("", s)
    s = _STRIP_BIDS_MODALITY_RE.sub("", s)
    return s


def _classify_stage_token(desc: str, status: str = "", allow_numeric: bool = False) -> tuple[str | None, bool]:
    """Classify a marker/stage token into ``(canonical_stage, has_ma)`` or ``(None, False)``.

    Rows with ``status == "event"`` always return ``(None, False)``. Numeric stage codes
    are only parsed when ``allow_numeric=True``, a ``"Sleep stage"`` prefix is present,
    or ``status`` matches a known scoring status token/prefix.
    """
    s = str(desc or "").strip()
    if not s:
        return None, False
    st_low = str(status or "").strip().lower()
    if st_low == "event":
        return None, False
    # Gate numeric codes behind explicit scoring context so stimulus triggers (e.g. "1", "2")
    # in BIDS/MNE event files are never misclassified as N1/N2 sleep stages.
    has_sleep_prefix = bool(re.match(r"^Sleep\s*stage\s*[:\s]+", s, flags=re.IGNORECASE))
    if (
        allow_numeric
        or has_sleep_prefix
        or st_low in _SCORING_STATUS_TOKENS
        or st_low.startswith(("manual:", "auto:", "override:", "resolved:"))
    ):
        return _parse_stage_and_ma(s)
    base = re.sub(r"\s*\+\s*MA\s*$", "", s, flags=re.IGNORECASE).strip().upper()
    if base in _SYMBOLIC_STAGE_TOKENS:
        return _parse_stage_and_ma(s)
    return None, False


def _classify_marker_file(filepath: Path) -> str | None:
    """Identify supported scoring/marker format tag from extension and first 30 lines.

    Returns ``"markers"``, ``"vmrk"``, ``"onera_json"``, ``"bids_tsv"``, ``"rich_csv"``,
    ``"mne_csv"``, ``"txt"`` (ignoring README/docs and requiring <= 3 stage tokens/row),
    or ``None``.
    """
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


def detect_marker_fs(filepath: Path | None) -> float | int | None:
    """Read sampling rate (Hz) from a ``.Markers``/``.vmrk`` header or ``.onera.json`` sidecar.

    Converts BrainVision ``SamplingInterval=`` (microseconds) via ``1_000_000 / us``,
    returning ``int`` when within ``1e-6`` Hz of an integer, else ``float``, or ``None``.
    """
    if filepath is None or not Path(filepath).is_file():
        return None
    p = Path(filepath)
    if p.name.lower().endswith(".onera.json") or p.suffix.lower() == ".json":
        try:
            data = json.loads(p.read_text(encoding="utf-8", errors="ignore").lstrip("\ufeff"))
            fs_val = data.get("fs") if isinstance(data, dict) else None
            if fs_val and float(fs_val) > 0:
                fv = float(fs_val)
                return int(round(fv)) if abs(fv - round(fv)) < 1e-6 else fv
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
                    fv = float(match.group(1))
                    if fv > 0:
                        return int(round(fv)) if abs(fv - round(fv)) < 1e-6 else fv
                ls = line.strip()
                if ls.lower().startswith("samplinginterval="):
                    val_us = float(ls.split("=", 1)[1].strip())
                    if val_us > 0:
                        fv = 1_000_000.0 / val_us
                        return int(round(fv)) if abs(fv - round(fv)) < 1e-6 else fv
    except Exception:
        pass
    return None


def detect_vhdr_fs(vhdr_path: Path | None) -> float | int | None:
    """Read ``SamplingInterval=`` (microseconds) from a BrainVision ``.vhdr`` and return Hz."""
    if vhdr_path is None or not Path(vhdr_path).is_file():
        return None
    try:
        with open(vhdr_path, "r", encoding="utf-8", errors="ignore") as fv:
            for line in fv:
                if line.strip().lower().startswith("samplinginterval="):
                    interval = float(line.split("=", 1)[1].strip())
                    if interval > 0:
                        fv_hz = 1_000_000.0 / interval
                        return int(round(fv_hz)) if abs(fv_hz - round(fv_hz)) < 1e-6 else fv_hz
    except Exception:
        pass
    return None


def detect_raw_fs(raw_path: Path | None, raw_hdr: Any = None) -> float | int | None:
    """Detect sampling rate (Hz) from an MNE header, ``.vhdr`` interval, or raw file."""
    if raw_hdr is not None:
        try:
            sf = float(raw_hdr.info["sfreq"])
            if sf > 0:
                return int(round(sf)) if abs(sf - round(sf)) < 1e-6 else sf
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
            return int(round(sf)) if abs(sf - round(sf)) < 1e-6 else sf
    except Exception:
        pass
    return None


def resolve_raw_vmrk(vhdr_path: Path | None) -> Path | None:
    """Resolve companion ``.vmrk`` for ``vhdr_path`` via ``MarkerFile=``, exact suffix, or stem match."""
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
    """Resolve companion ``.vmrk`` (``.vhdr``) or BIDS ``*_events.tsv`` (other formats)."""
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


def _scan_tsv_or_csv_label_counts(filepath: Path, delimiter: str) -> dict[str, int]:
    """Count unique non-stage event descriptions in a BIDS ``.tsv`` or MNE ``.csv`` file."""
    counts: dict[str, int] = {}
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as fh:
            text = fh.read().lstrip("\ufeff")
        reader = csv.DictReader(io.StringIO(text), delimiter=delimiter)
        fmap = {str(f).strip().lower(): f for f in (reader.fieldnames or [])}
        desc_col = fmap.get("trial_type") or fmap.get("description") or fmap.get("value")
        status_col = fmap.get("status")
        if not desc_col:
            return counts
        for row in reader:
            dval = str(row.get(desc_col, "")).strip()
            if not dval or dval.lower() == "n/a":
                continue
            sval = str(row.get(status_col, "")).strip() if status_col else ""
            canon, _ = _classify_stage_token(dval, status=sval, allow_numeric=False)
            if canon is None:
                counts[dval] = counts.get(dval, 0) + 1
    except Exception:
        pass
    return counts


def _scan_tsv_or_csv_labels(filepath: Path, delimiter: str) -> set[str]:
    """Collect unique non-stage event descriptions from a BIDS ``.tsv`` or MNE ``.csv`` file."""
    return set(_scan_tsv_or_csv_label_counts(filepath, delimiter).keys())


def _scan_bv_label_counts(filepath: Path) -> tuple[float | int | None, dict[str, int]]:
    """Fast scan of ``.Markers``/``.vmrk`` returning ``(fs_hz, non_stage_label_counts)``."""
    fs_val: float | int | None = None
    counts: dict[str, int] = {}
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as fh:
            for lno, line in enumerate(fh):
                if fs_val is None and lno < 30:
                    m_fs = _RE_MARKER_FS.search(line)
                    if m_fs:
                        fv = float(m_fs.group(1))
                        if fv > 0:
                            fs_val = int(round(fv)) if abs(fv - round(fv)) < 1e-6 else fv
                ls = line.strip()
                if fs_val is None and lno < 30 and ls.lower().startswith("samplinginterval="):
                    try:
                        val_us = float(ls.split("=", 1)[1].strip())
                        if val_us > 0:
                            fv = 1_000_000.0 / val_us
                            fs_val = int(round(fv)) if abs(fv - round(fv)) < 1e-6 else fv
                    except Exception:
                        pass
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
                        counts[desc] = counts.get(desc, 0) + 1
    except Exception:
        pass
    return fs_val, counts


def _scan_bv_labels(filepath: Path) -> tuple[float | int | None, set[str]]:
    """Fast scan of ``.Markers``/``.vmrk`` returning ``(fs_hz, unique_non_stage_labels)``."""
    fs_val, counts = _scan_bv_label_counts(filepath)
    return fs_val, set(counts.keys())


def _scan_marker_label_counts_fast(
    filepath: Path | None,
    raw_path: Path | None = None,
    vmrk_path: Path | None = None,
) -> tuple[float | int | None, dict[str, int]]:
    """Scan non-stage label counts with 3-tier fallback (primary -> companion ``.vmrk`` -> raw annotations)."""
    fs_val: float | int | None = None
    counts: dict[str, int] = {}

    if filepath is not None and Path(filepath).is_file():
        fp = Path(filepath)
        fmt = _classify_marker_file(fp)
        if fmt in ("markers", "vmrk"):
            bv_fs, bv_counts = _scan_bv_label_counts(fp)
            if fs_val is None:
                fs_val = bv_fs
            counts.update(bv_counts)
        elif fmt == "onera_json":
            fs_val = detect_marker_fs(fp)
        elif fmt == "bids_tsv":
            counts.update(_scan_tsv_or_csv_label_counts(fp, "\t"))
        elif fmt == "mne_csv":
            counts.update(_scan_tsv_or_csv_label_counts(fp, ","))

    # Stage-only files (.txt, rich_csv, .onera.json) or marker-less raw files fall back to companion/embedded events.
    need_fallback = not counts
    if need_fallback and vmrk_path is not None and Path(vmrk_path).is_file():
        vp = Path(vmrk_path)
        if filepath is None or os.path.normcase(os.path.abspath(str(vp))) != os.path.normcase(os.path.abspath(str(filepath))):
            if vp.suffix.lower() == ".tsv":
                counts.update(_scan_tsv_or_csv_label_counts(vp, "\t"))
            else:
                bv_fs, bv_counts = _scan_bv_label_counts(vp)
                if fs_val is None:
                    fs_val = bv_fs
                counts.update(bv_counts)

    need_fallback = not counts
    if need_fallback and raw_path is not None and Path(raw_path).is_file():
        rp = Path(raw_path)
        if rp.suffix.lower() != ".vhdr":
            try:
                raw_hdr = read_raw_eeg(rp, preload=False)
                if fs_val is None:
                    sf = float(raw_hdr.info["sfreq"])
                    if sf > 0:
                        fs_val = int(round(sf)) if abs(sf - round(sf)) < 1e-6 else sf
                for ann in (getattr(raw_hdr, "annotations", None) or []):
                    desc = str(ann.get("description", "")).strip()
                    if not desc:
                        continue
                    canon, _ = _classify_stage_token(desc, allow_numeric=False)
                    if canon is None:
                        counts[desc] = counts.get(desc, 0) + 1
            except Exception:
                pass

    return fs_val, counts


def count_marker_occurrences_fast(
    filepath: Path | None,
    target_label: str,
    raw_path: Path | None = None,
    vmrk_path: Path | None = None,
) -> int:
    """Count occurrences of ``target_label`` using primary/companion/embedded event fallback."""
    tgt = str(target_label or "").strip()
    if not tgt:
        return 0
    _, counts = _scan_marker_label_counts_fast(filepath, raw_path=raw_path, vmrk_path=vmrk_path)
    return int(counts.get(tgt, 0))


def scan_marker_file_fast(
    filepath: Path | None,
    raw_path: Path | None = None,
    vmrk_path: Path | None = None,
) -> tuple[float | int | None, set[str]]:
    """Return ``(fs_hz, unique_non_stage_labels)`` across marker/companion/embedded sources."""
    fs_val, counts = _scan_marker_label_counts_fast(filepath, raw_path=raw_path, vmrk_path=vmrk_path)
    return fs_val, set(counts.keys())


def scan_marker_label_counts_fast(
    filepath: Path | None,
    raw_path: Path | None = None,
    vmrk_path: Path | None = None,
) -> tuple[float | int | None, dict[str, int]]:
    """Return ``(fs_hz, non_stage_label_counts)`` across marker/companion/embedded sources."""
    return _scan_marker_label_counts_fast(filepath, raw_path=raw_path, vmrk_path=vmrk_path)


def _extract_raw_non_stage_events(
    raw_path: Path | None,
    raw_hdr: Any,
    fs: float,
) -> pd.DataFrame:
    """Extract 6-column non-stage event DataFrame from ``raw_path`` at sample rate ``fs`` (Hz)."""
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

    raw_sf = float(hdr.info["sfreq"]) if (hdr is not None and hdr.info.get("sfreq")) else float(fs)
    if rp.suffix.lower() == ".vhdr" and raw_sf <= 0:
        vh_sf = detect_vhdr_fs(rp)
        if vh_sf:
            raw_sf = float(vh_sf)
    # .vhdr companion .vmrk positions use raw .vhdr sfreq; non-.vhdr MNE annotations already scale to fs.
    need_rescale = rp.suffix.lower() == ".vhdr" and raw_sf > 0 and float(fs) > 0 and abs(raw_sf - float(fs)) > 1e-3

    keep_rows: list[dict[str, Any]] = []
    for _, r in ev_df.iterrows():
        rtype = str(r.get("Type", "")).strip()
        desc = str(r.get("Description", "")).strip()
        if not desc or "sleep stage" in rtype.lower() or "new segment" in rtype.lower():
            continue
        canon, _ = _classify_stage_token(desc, allow_numeric=False)
        if canon is not None:
            continue
        row_d = dict(r)
        if need_rescale:
            try:
                p_raw = float(row_d["Position"])
                l_raw = float(row_d.get("Length", 1) or 1)
                row_d["Position"] = max(1, int(round(((p_raw - 1.0) / raw_sf) * float(fs))) + 1)
                row_d["Length"] = max(1, int(round((l_raw / raw_sf) * float(fs))))
            except Exception:
                pass
        keep_rows.append(row_d)
    if not keep_rows:
        return empty
    return pd.DataFrame(keep_rows, columns=["Type", "Description", "Position", "Length", "Channel", "Date"])


def _expand_stage_rows(
    ons_sec: float,
    dur_sec: float,
    lbl: str,
    fs_f: float,
) -> list[list[Any]]:
    """Convert ``(ons_sec, dur_sec, lbl)`` into 1-based ``"Sleep Stage"`` rows at ``fs_f`` Hz.

    Spans ``>= 45.0 s`` are split into contiguous 30 s epochs; ``dur_sec <= 0`` defaults to 30 s.
    """
    eff_dur = float(dur_sec) if float(dur_sec) > 0 else 30.0
    # Split run-length-encoded multi-epoch spans (e.g., EDF+ hypnograms) while leaving jittered 30 s epochs intact.
    if eff_dur >= 45.0:
        n_ep = max(1, int(round(eff_dur / 30.0)))
        ep_len = max(1, int(round(30.0 * fs_f)))
        return [
            ["Sleep Stage", lbl, max(1, int(round((ons_sec + k * 30.0) * fs_f)) + 1), ep_len, "All", ""]
            for k in range(n_ep)
        ]
    pos = max(1, int(round(ons_sec * fs_f)) + 1)
    length = max(1, int(round(eff_dur * fs_f)))
    return [["Sleep Stage", lbl, pos, length, "All", ""]]


def _stage_rows_from_list(
    stages: list[str],
    ma_indices: set[int],
    fs: float,
) -> list[list[Any]]:
    """Build contiguous 30 s ``"Sleep Stage"`` rows from 0-based ``stages`` and ``ma_indices`` at ``fs`` Hz."""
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
    """Parse any supported scoring/marker file into a ``Position``-sorted 6-column DataFrame.

    Supports BrainVision ``.Markers``/``.vmrk``, BIDS ``_events.tsv``, MNE ``.csv``
    (numeric seconds or ISO timestamps), Scorer ``rich_csv`` (1-based epochs), 1/2-col
    ``.txt`` (0-based epochs with ``.onera_sessions`` ``UNS``/``ART`` restoration),
    ``.onera.json`` sessions, and raw embedded events. ``Position`` is 1-based at
    ``fs`` Hz (default 500.0 Hz); merges non-stage events from ``raw_path`` when needed.
    """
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
                        ons_cand = float(str(row.get(on_c, "")).strip())
                        if math.isfinite(ons_cand):
                            ons = ons_cand
                        else:
                            continue
                    except Exception:
                        ons = None
                try:
                    dur_cand = float(str(row.get(dur_c, "0")).strip()) if dur_c else 30.0
                except Exception:
                    dur_cand = 30.0
                canon, has_ma0 = _classify_stage_token(dval, status=sval, allow_numeric=False)
                if canon is not None:
                    durs = dur_cand if math.isfinite(dur_cand) else 30.0
                    if ons is None:
                        ons = ep_fallback * 30.0
                    ep_fallback += 1
                    has_ma1 = bool(ma_c and str(row.get(ma_c, "")).strip().upper() in ("1", "TRUE", "YES", "MA", "+MA"))
                    lbl = f"{canon}+MA" if (has_ma0 or has_ma1) else canon
                    rows.extend(_expand_stage_rows(ons, durs, lbl, fs_f))
                else:
                    if ons is None:
                        continue
                    durs = dur_cand if math.isfinite(dur_cand) else 0.0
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
                    f_on = float(raw_on)
                    parsed_onsets.append(("float", f_on) if math.isfinite(f_on) else ("none", 0.0))
                except Exception:
                    try:
                        parsed_onsets.append(("ts", datetime.datetime.fromisoformat(raw_on.replace("Z", "+00:00"))))
                    except Exception:
                        parsed_onsets.append(("none", 0.0))
            ts_vals = [v for k, v in parsed_onsets if k == "ts"]
            min_ts = min(ts_vals) if ts_vals else None
            # MNE Annotations.save() uses 1970-01-01 when orig_time is None vs wall-clock time when meas_date is set.
            is_unix_epoch_orig = (
                min_ts is not None
                and min_ts.year == 1970
                and min_ts.month == 1
                and min_ts.day <= 2
            )
            eff_hdr = raw_hdr
            if ts_vals and not is_unix_epoch_orig and eff_hdr is None and raw_path is not None and Path(raw_path).is_file():
                try:
                    eff_hdr = read_raw_eeg(Path(raw_path), preload=False)
                except Exception:
                    eff_hdr = None
            meas_dt = eff_hdr.info.get("meas_date") if eff_hdr is not None else None
            if isinstance(meas_dt, datetime.datetime):
                ft = float(getattr(eff_hdr, "first_time", 0.0) or 0.0)
                if math.isfinite(ft) and ft != 0.0:
                    meas_dt = meas_dt + datetime.timedelta(seconds=ft)
            has_tz = any(getattr(v, "tzinfo", None) is not None for v in ts_vals) or (
                not is_unix_epoch_orig
                and isinstance(meas_dt, datetime.datetime)
                and getattr(meas_dt, "tzinfo", None) is not None
            )
            if has_tz:
                ts_vals = [
                    v.replace(tzinfo=datetime.timezone.utc) if getattr(v, "tzinfo", None) is None else v
                    for v in ts_vals
                ]
                parsed_onsets = [
                    (
                        okind,
                        (
                            oval.replace(tzinfo=datetime.timezone.utc)
                            if okind == "ts" and getattr(oval, "tzinfo", None) is None
                            else oval
                        ),
                    )
                    for okind, oval in parsed_onsets
                ]
            t0 = None
            if is_unix_epoch_orig:
                t0 = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc if has_tz else None)
            elif isinstance(meas_dt, datetime.datetime) and ts_vals:
                t0 = (
                    meas_dt.replace(tzinfo=datetime.timezone.utc)
                    if (has_tz and getattr(meas_dt, "tzinfo", None) is None)
                    else meas_dt
                )
            elif ts_vals:
                t0 = min(ts_vals)
            has_event_rows = False
            for row, (okind, oval) in zip(rows_list, parsed_onsets):
                if okind == "none" or not desc_c:
                    continue
                dval = str(row.get(desc_c, "")).strip()
                if not dval:
                    continue
                sec = float(oval) if okind == "float" else (oval - t0).total_seconds()
                if not math.isfinite(sec):
                    continue
                try:
                    dur_cand = float(str(row.get(dur_c, "0")).strip()) if dur_c else 30.0
                except Exception:
                    dur_cand = 30.0
                canon, has_ma = _classify_stage_token(dval, allow_numeric=False)
                if canon is not None:
                    durs = dur_cand if math.isfinite(dur_cand) else 30.0
                    lbl = f"{canon}+MA" if has_ma else canon
                    rows.extend(_expand_stage_rows(sec, durs, lbl, fs_f))
                else:
                    durs = dur_cand if math.isfinite(dur_cand) else 0.0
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
                                if stages_list[si] == "W" and sc_finals[si] in ("UNS", "ART"):
                                    stages_list[si] = sc_finals[si]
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
                    lbl_s = f"{canon}+MA" if has_ma else canon
                    pos_f = float(row_d.get("Position", 1) or 1)
                    len_f = float(row_d.get("Length", 0) or 0)
                    ons_s = max(0.0, (pos_f - 1.0) / fs_f)
                    dur_s = len_f / fs_f if len_f > 0 else 30.0
                    if dur_s >= 45.0:
                        for er in _expand_stage_rows(ons_s, dur_s, lbl_s, fs_f):
                            out_rows.append(dict(zip(cols, er)))
                        continue
                    row_d["Type"] = "Sleep Stage"
                    row_d["Description"] = lbl_s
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
    """Compute non-negative shift (s) mapping cropped ``.Markers`` onto uncropped raw ``.vmrk``.

    Uses unique shared non-stage anchor median first, falling back to 50 ms bucketed
    consensus alignment (``+/-0.25 s`` match window, capped at 50 occurrences per label).
    """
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
    # Match shared non-stage anchors (preferring unique labels, else consensus alignment across repeated markers).
    v_norms = v_non_stage["Description"].str.lower().str.replace(r"[\s_\-]+", "", regex=True)
    v_times_by_lbl: dict[str, list[float]] = {}
    for vn, vp in zip(v_norms, v_non_stage["Position"]):
        if vn:
            v_times_by_lbl.setdefault(vn, []).append((float(vp) - 1.0) / r_fs)

    m_norms = m_non_stage["Description"].str.lower().str.replace(r"[\s_\-]+", "", regex=True)
    m_times_by_lbl: dict[str, list[float]] = {}
    for mn, mp_pos in zip(m_norms, m_non_stage["Position"]):
        if mn:
            m_times_by_lbl.setdefault(mn, []).append((float(mp_pos) - 1.0) / m_fs)

    unique_shifts: list[float] = []
    for lbl, m_list in m_times_by_lbl.items():
        v_list = v_times_by_lbl.get(lbl)
        if v_list and len(m_list) == 1 and len(v_list) == 1:
            d = v_list[0] - m_list[0]
            # Allow 50 ms rounding jitter while rejecting negative shifts (cropped .Markers start at/after raw .vmrk).
            if d >= -0.05:
                unique_shifts.append(d)
    if unique_shifts:
        return max(0.0, float(np.median(unique_shifts)))

    cand_shifts: dict[int, float] = {}
    for lbl, m_list in m_times_by_lbl.items():
        v_list = v_times_by_lbl.get(lbl)
        if not v_list:
            continue
        for tm in m_list[:50]:
            for tv in v_list[:50]:
                d = tv - tm
                if d >= -0.05:
                    # Quantize candidates to 50 ms buckets so duplicate delays are scored once.
                    bucket = int(round(d * 20.0))
                    cand_shifts.setdefault(bucket, d)

    if not cand_shifts:
        return 0.0

    best_cnt = 0
    best_shift = 0.0
    best_deltas: list[float] = []
    for d in cand_shifts.values():
        matched_d: list[float] = []
        for lbl, m_list in m_times_by_lbl.items():
            v_arr = v_times_by_lbl.get(lbl)
            if not v_arr:
                continue
            v_np = np.asarray(v_arr, dtype=np.float64)
            for tm in m_list:
                idx_near = int(np.argmin(np.abs(v_np - (tm + d))))
                if abs(float(v_np[idx_near]) - (tm + d)) <= 0.25:
                    matched_d.append(float(v_np[idx_near]) - tm)
        cnt = len(matched_d)
        if cnt > best_cnt or (cnt == best_cnt and d < best_shift):
            best_cnt = cnt
            best_shift = d
            best_deltas = matched_d
    if best_cnt > 0 and best_deltas:
        return max(0.0, float(np.median(best_deltas)))
    return 0.0


def scan_sessions(
    raw_root: Path,
    marker_root: Path,
    progress_cb: Callable[[dict[str, Any]], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
) -> dict[str, dict[str, Any]]:
    """Discover, deduplicate, and pair raw EEG recordings with scoring/marker files.

    Applies format-priority deduplication, suppresses ``.onera_sessions`` sidecars when
    a primary scoring file coexists, pairs raw files via a 6-tier path/stem cascade,
    suppresses companion ``.vmrk``/``*_events.tsv`` already claimed by another primary
    scoring file, and falls back to embedded raw recordings when roots match or no
    external markers exist. Keys include ``id``, ``label``, ``marker_path``,
    ``marker_format``, ``raw_path``, ``vhdr_path`` (compat alias), and ``vmrk_path``.
    """
    def _is_cancelled() -> bool:
        return bool(cancel_check is not None and cancel_check())

    if _is_cancelled():
        return {}

    raw_root = Path(raw_root)
    marker_root = Path(marker_root)
    raw_root_norm = _norm_fs_path(raw_root)
    marker_root_norm = _norm_fs_path(marker_root)
    raw_root_abs = os.path.normcase(os.path.abspath(str(raw_root)))
    marker_root_abs = os.path.normcase(os.path.abspath(str(marker_root)))

    def _fast_key(p: Path) -> str:
        ap = os.path.normcase(os.path.abspath(str(p)))
        if raw_root_abs != raw_root_norm and (ap == raw_root_abs or ap.startswith(raw_root_abs + os.sep)):
            return raw_root_norm + ap[len(raw_root_abs):]
        if marker_root_abs != marker_root_norm and (ap == marker_root_abs or ap.startswith(marker_root_abs + os.sep)):
            return marker_root_norm + ap[len(marker_root_abs):]
        return ap

    raw_candidates: list[tuple[int, str, Path]] = []
    raw_dir_files: dict[str, dict[str, Path]] = {}
    if raw_root.exists():
        raw_dirs_walked = 0
        last_raw_emit = 0.0
        for dp, dnames, fnames in os.walk(raw_root):
            if _is_cancelled():
                return {}
            dnames[:] = sorted(d for d in dnames if not d.startswith("."))
            dp_path = Path(dp)
            dir_map: dict[str, Path] = {}
            for fn in sorted(fnames):
                if _is_cancelled():
                    return {}
                if fn.startswith("."):
                    continue
                vp = dp_path / fn
                low = fn.lower()
                dir_map[low] = vp
                if low.endswith(_SKIP_ANNOT_SUFFIXES):
                    continue
                ext = ".fif" if low.endswith(".fif.gz") else vp.suffix.lower()
                if low.endswith(".fif.gz") or ext in SUPPORTED_EEG_EXTS:
                    prio = _RAW_EXT_PRIORITY.get(ext, 9)
                    raw_candidates.append((prio, low, vp))
            raw_dir_files[os.path.normcase(dp)] = dir_map
            raw_dirs_walked += 1
            if progress_cb is not None:
                now = time.monotonic()
                if raw_dirs_walked == 1 or (now - last_raw_emit) >= 0.10:
                    last_raw_emit = now
                    progress_cb({"phase": "walk_raw", "dirs": raw_dirs_walked, "files": len(raw_candidates)})
        if progress_cb is not None and raw_dirs_walked > 0:
            progress_cb({"phase": "walk_raw", "dirs": raw_dirs_walked, "files": len(raw_candidates)})

    if _is_cancelled():
        return {}

    raw_dedup: dict[tuple[str, str], Path] = {}
    for _prio, _fl, vp in sorted(raw_candidates, key=lambda x: (x[0], x[1])):
        dk = (os.path.normcase(str(vp.parent)), get_recording_stem(vp).lower())
        raw_dedup.setdefault(dk, vp)

    raw_entries: list[tuple[str, str, str, Path, Path | None, str]] = []
    raw_by_rel_stem: dict[tuple[str, str], tuple[str, str, str, Path, Path | None, str]] = {}
    raw_by_rel_norm: dict[tuple[str, str], list[tuple[str, str, str, Path, Path | None, str]]] = {}
    raw_by_stem: dict[str, list[tuple[str, str, str, Path, Path | None, str]]] = {}
    raw_by_norm: dict[str, list[tuple[str, str, str, Path, Path | None, str]]] = {}

    for vp in sorted(raw_dedup.values(), key=lambda p: natural_sort_key(p.as_posix())):
        if _is_cancelled():
            return {}
        rel_dir_path = vp.parent.relative_to(raw_root)
        rel_dir_key = "" if rel_dir_path == Path(".") else rel_dir_path.as_posix().lower()
        stem_low = get_recording_stem(vp).lower()
        norm_s = _norm_pair_stem(stem_low)
        rel_posix = vp.relative_to(raw_root).as_posix()
        siblings = raw_dir_files.get(os.path.normcase(str(vp.parent)), {})
        if vp.suffix.lower() == ".vhdr":
            comp_p = siblings.get(f"{vp.stem.lower()}.vmrk")
            if comp_p is None:
                comp_p = resolve_raw_vmrk(vp)
        else:
            bids_base = _STRIP_BIDS_MODALITY_RE.sub("", stem_low)
            comp_p = siblings.get(f"{bids_base}_events.tsv") or siblings.get(f"{stem_low}_events.tsv")
        ent = (rel_dir_key, stem_low, norm_s, vp, comp_p, rel_posix)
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
    text_cands: list[tuple[Path, bool]] = []

    if marker_root.exists():
        marker_dirs_walked = 0
        last_marker_emit = 0.0
        for dp, dnames, fnames in os.walk(marker_root):
            if _is_cancelled():
                return {}
            dnames[:] = sorted(d for d in dnames if not d.startswith(".") or d == ".onera_sessions")
            is_sidecar_dir = Path(dp).name == ".onera_sessions"
            dp_path = Path(dp)
            for fn in fnames:
                if _is_cancelled():
                    return {}
                if fn.startswith("."):
                    continue
                mp = dp_path / fn
                name_low = fn.lower()
                sfx = mp.suffix.lower()
                if sfx == ".markers":
                    fmt = "markers"
                elif sfx == ".vmrk":
                    fmt = "vmrk"
                elif name_low.endswith(".onera.json"):
                    fmt = "onera_json"
                elif sfx in (".tsv", ".csv", ".txt"):
                    text_cands.append((mp, is_sidecar_dir))
                    continue
                else:
                    continue
                if fmt != "onera_json" and not is_sidecar_dir:
                    primary_stems.add((os.path.normcase(dp), _get_marker_stem(mp).lower()))
                marker_raw.append((fmt_priority.get(fmt, 9), name_low, mp, fmt))
            marker_dirs_walked += 1
            if progress_cb is not None:
                now = time.monotonic()
                if marker_dirs_walked == 1 or (now - last_marker_emit) >= 0.10:
                    last_marker_emit = now
                    progress_cb({
                        "phase": "walk_markers",
                        "dirs": marker_dirs_walked,
                        "files": len(marker_raw) + len(text_cands),
                    })
        if progress_cb is not None and marker_dirs_walked > 0:
            progress_cb({
                "phase": "walk_markers",
                "dirs": marker_dirs_walked,
                "files": len(marker_raw) + len(text_cands),
            })

    if _is_cancelled():
        return {}

    if text_cands:
        total_text = len(text_cands)
        fmts: list[str | None] = [None] * total_text
        if total_text >= 4:
            done_cnt = 0
            last_cls_emit = 0.0
            cancelled_cls = False

            def _classify_one(p: Path) -> str | None:
                if _is_cancelled():
                    return None
                return _classify_marker_file(p)

            ex = ThreadPoolExecutor(max_workers=min(8, total_text))
            try:
                fut_to_idx = {ex.submit(_classify_one, item[0]): idx for idx, item in enumerate(text_cands)}
                for fut in as_completed(fut_to_idx):
                    if _is_cancelled():
                        cancelled_cls = True
                        return {}
                    idx = fut_to_idx[fut]
                    fmts[idx] = fut.result()
                    done_cnt += 1
                    if progress_cb is not None:
                        now = time.monotonic()
                        if done_cnt == total_text or (now - last_cls_emit) >= 0.08:
                            last_cls_emit = now
                            progress_cb({
                                "phase": "classify_markers",
                                "done": done_cnt,
                                "total": total_text,
                                "name": text_cands[idx][0].name,
                            })
            finally:
                ex.shutdown(wait=not cancelled_cls, cancel_futures=cancelled_cls)
        else:
            for idx, item in enumerate(text_cands):
                if _is_cancelled():
                    return {}
                fmts[idx] = _classify_marker_file(item[0])
                if progress_cb is not None:
                    progress_cb({
                        "phase": "classify_markers",
                        "done": idx + 1,
                        "total": total_text,
                        "name": item[0].name,
                    })
        for (mp, is_sidecar_dir), fmt in zip(text_cands, fmts):
            if fmt is None:
                continue
            if fmt != "onera_json" and not is_sidecar_dir:
                primary_stems.add((os.path.normcase(str(mp.parent)), _get_marker_stem(mp).lower()))
            marker_raw.append((fmt_priority.get(fmt, 9), mp.name.lower(), mp, fmt))

    marker_dedup: dict[tuple[str, str], tuple[Path, str]] = {}
    for _prio, _fl, mp, fmt in sorted(marker_raw, key=lambda x: (x[0], x[1])):
        # Suppress .onera_sessions sidecar when a primary scoring file exists for the same stem.
        if fmt == "onera_json" and mp.parent.name == ".onera_sessions":
            if (os.path.normcase(str(mp.parent.parent)), _get_marker_stem(mp).lower()) in primary_stems:
                continue
        dk = (os.path.normcase(str(mp.parent)), _get_marker_stem(mp).lower())
        marker_dedup.setdefault(dk, (mp, fmt))

    seps = ("_", "-", ".", " ")

    def _pair_raw(m_path: Path):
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

    paired_list: list[tuple[Path, str, tuple[str, str, str, Path, Path | None, str] | None]] = []
    claimed_companions: set[str] = set()
    claimed_raw_paths: set[str] = set()
    for mp, fmt in marker_dedup.values():
        if _is_cancelled():
            return {}
        mv = _pair_raw(mp)
        paired_list.append((mp, fmt, mv))
        if mv is not None:
            claimed_raw_paths.add(_fast_key(mv[3]))
            if mv[4] is not None and _fast_key(mp) != _fast_key(mv[4]):
                claimed_companions.add(_fast_key(mv[4]))

    catalog_items: list[tuple[str, dict[str, Any]]] = []
    for mp, fmt, mv in paired_list:
        if _is_cancelled():
            return {}
        # Skip raw companion .vmrk/_events.tsv already claimed by a paired primary scoring file.
        if fmt in ("vmrk", "bids_tsv") and _fast_key(mp) in claimed_companions:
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

    same_root = raw_root_norm == marker_root_norm
    no_external_markers = len(paired_list) == 0
    for ent in raw_entries:
        if _is_cancelled():
            return {}
        raw_p = ent[3]
        if _fast_key(raw_p) in claimed_raw_paths:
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

    if progress_cb is not None:
        progress_cb({"phase": "pairing", "total": len(catalog_items)})
    catalog_items.sort(key=lambda kv: (natural_sort_key(kv[0]), kv[0]))
    return dict(catalog_items)


def make_marker_abbrev(name: str, used: set[str]) -> str:
    """Create a unique short marker tag (e.g. ``'Stop_DreamReport'`` -> ``'SpDR'``), mutating ``used`` in place."""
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
    """Read BrainVision ``New Segment`` or MNE ``meas_date`` shifted to hypnogram t=0.

    Returns ``(iso_string, seconds_since_midnight)`` or ``(None, None)``.
    """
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
                                # Shift uncropped recording start by cropped-marker offset + first-stage offset so wall clock aligns with t=0.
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
    """Snap each manual awakening ``Position`` (samples at ``fs`` Hz) to nearest Wake onset.

    Searches within ``+/-max_snap_sec`` seconds (ties favor the earlier pre-marker onset)
    and returns ``(copied_awakenings_with_snap_metadata, audit_summary)``.
    """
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
        best_i = min(
            within.tolist(),
            # Tie-break toward <= 0 diff (earlier Wake onset before delayed button press).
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
    """Extract pre-awakening 30 s sleep stages and event latencies for a recording.

    Assigns 30 s epochs using majority-overlap midpoints (dropping trailing partial
    ``W``/``ART``/``UNS`` epochs straddling ``pos_awake``). Returns
    ``(df_markers, stages, awakenings, report_df)`` with 1-based awakening rows; raises
    ``FileNotFoundError`` if an explicit ``marker_path`` does not exist.
    """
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
    raw_st_list: list[str] = []
    yasa_st_list: list[str] = []
    for raw_desc in stages["Description"].tolist():
        canon, _ = _parse_stage_and_ma(raw_desc)
        if canon is not None:
            raw_st_list.append(canon)
            yasa_st_list.append(STAGE_MAP.get(canon, canon))
        else:
            tok = str(raw_desc or "").split("+")[0].strip().upper()
            raw_st_list.append(tok)
            yasa_st_list.append(STAGE_MAP.get(tok, "UNS"))
    stages["Raw_Stage"] = raw_st_list
    stages["Stage_YASA"] = yasa_st_list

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

        # Note: preserves historical direct Position / fs_f elapsed-time conversion.
        total_seconds = int(round(pos_awake / fs_f))
        time_str = f"{total_seconds // 3600:02d}:{(total_seconds % 3600) // 60:02d}:{total_seconds % 60:02d}"

        # Select 30 s epochs whose midpoint falls inside (pos_start, pos_awake].
        epochs_window = stages[
            (stages["Position"] + half_epoch_pts > pos_start) &
            (stages["Position"] + half_epoch_pts <= pos_awake)
        ].copy()
        if epochs_window.empty:
            epochs_window = stages[(stages["Position"] >= pos_start) & (stages["Position"] < pos_awake)].copy()

        # Drop a trailing partial W/ART/UNS epoch straddling pos_awake so awakening movement
        # does not mask the true pre-awakening sleep stage.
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
    raw_fs: float | None = None,
) -> tuple[dict[str, Any] | None, pd.DataFrame]:
    """Build JSON hypnogram payload (relative hours + wall clock) and YASA statistics table.

    Fills scoring gaps onto a uniform 30 s ``"UNS"`` grid before ``yasa.Hypnogram``
    computation, aligns cropped ``.Markers`` clock time via :func:`get_raw_marker_offset_sec`,
    and returns ``(payload_or_None, yasa_stats_df)``. Note marker ``time_hr`` preserves
    direct ``Position / fs_f`` conversion matching awakening reports.
    """
    if df_stages.empty:
        return None, pd.DataFrame()

    fs_f = float(fs) if fs and float(fs) > 0 else 500.0
    first_stage_pos = float(df_stages["Position"].iloc[0])
    last_stage_pos = float(df_stages["Position"].iloc[-1])
    ep_samps = max(1.0, 30.0 * fs_f)
    n_grid = int(round((last_stage_pos - first_stage_pos) / ep_samps)) + 1
    raw_stages = df_stages["Stage_YASA"].tolist()
    # Reconstruct unscored gaps as "UNS" while bounding n_grid against outlier corrupt positions.
    if 1 <= n_grid <= max(len(raw_stages) * 4, 5000) and n_grid > len(raw_stages):
        stages_list = ["UNS"] * n_grid
        for pos_v, st_v in zip(df_stages["Position"].tolist(), raw_stages):
            gi = max(0, min(n_grid - 1, int(round((float(pos_v) - first_stage_pos) / ep_samps))))
            stages_list[gi] = str(st_v)
    else:
        stages_list = [str(s) for s in raw_stages]

    hypno = yasa.Hypnogram(stages_list)
    stats_dict = hypno.sleep_statistics()
    stats_df = pd.DataFrame([stats_dict]).round(2)
    stats_df.insert(0, "Recording", current_recording_label or "")

    offset_hours = max(0.0, (first_stage_pos - 1.0) / fs_f / 3600.0)
    win_hours = (float(window_min) * 60.0) / 3600.0

    sel_markers = list(selected_hypno_markers or [])
    # Place awake_marker last so awakening indicators sit on the bottom row and draw on top.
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
        df_markers, raw_vmrk_path, fs_f, raw_fs=raw_fs, marker_path=marker_path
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


def extract_window_stages_and_markers(
    awakenings: pd.DataFrame,
    df_stages: pd.DataFrame,
    df_markers: pd.DataFrame,
    segment_idx: int | None,
    total_dur_min: float,
    fs: float,
    awake_marker: str = "",
    event_markers: list[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Extract stage spans and non-stage markers within ``[-total_dur_min, 0.0]`` min.

    Args:
        segment_idx: 0-based awakening index into ``awakenings``.
        total_dur_min: Pre-awakening window duration in minutes.
        fs: Marker sample rate in Hz.

    Returns:
        ``(win_stages, win_markers)`` where stage dicts contain ``c_t0``, ``c_t1``,
        ``st_t0``, ``st_t1``, ``stage``, ``has_ma`` and marker dicts contain
        ``time_min``, ``desc``, ``is_exp`` (all times in relative minutes ``<= 0.0``).
    """
    win_stages: list[dict[str, Any]] = []
    win_markers: list[dict[str, Any]] = []
    if awakenings.empty or segment_idx is None or segment_idx < 0 or segment_idx >= len(awakenings):
        return win_stages, win_markers

    fs_f = float(fs)
    awake_pos = float(awakenings.iloc[segment_idx]["Position"])
    prev_awake_pos = float(awakenings.iloc[segment_idx - 1]["Position"]) if segment_idx > 0 else 0.0
    event_set = set(event_markers or [])
    awake_lbl = str(awake_marker or "")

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
                    "has_ma": bool(re.search(r"\+\s*ma\b", str(st_row.get("Description", "")), re.IGNORECASE)),
                })

    if not df_markers.empty:
        # Clamp lookback at prev_awake_pos so markers from an earlier awakening cannot bleed in.
        min_m_pos = max(prev_awake_pos, awake_pos - (total_dur_min * 60.0 * fs_f) - 1.0)
        win_m = df_markers[
            (~df_markers["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)) &
            (df_markers["Position"] > min_m_pos) &
            (df_markers["Position"] < awake_pos)
        ]
        for _, mr in win_m.iterrows():
            m_desc = str(mr["Description"]).strip()
            if awake_lbl and m_desc == awake_lbl and m_desc not in event_set:
                continue
            m_min = (float(mr["Position"]) - awake_pos) / fs_f / 60.0
            if -total_dur_min <= m_min <= 0.0 and m_desc:
                win_markers.append({
                    "time_min": round(m_min, 5),
                    "desc": m_desc,
                    "is_exp": m_desc in event_set,
                })

    return win_stages, win_markers
