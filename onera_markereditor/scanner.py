"""Fast, header-only directory scanner and marker/event reader for Onera MarkerEditor."""

from __future__ import annotations

from collections.abc import Callable
import csv
import datetime
import io
import math
import os
from pathlib import Path
import re
import threading
from typing import Any

# Must precede `import mne` to avoid Numba JIT startup overhead.
os.environ.setdefault("MNE_USE_NUMBA", "false")

import mne  # noqa: E402

mne.set_log_level("ERROR")

from onera_common.eeg_shared import (  # noqa: E402
    SUPPORTED_EEG_EXTS,
    detect_vhdr_metadata,
    get_recording_stem,
    natural_sort_key,
    parse_stage_and_ma,
    read_brainvision_markers,
    read_raw_eeg,
)
from onera_common.path_safety import normalize_comparable_path  # noqa: E402

SUPPORTED_INPUT_FORMATS = (
    "vhdr",
    "edf",
    "bdf",
    "fif",
    "set",
    "gdf",
    "vmrk",
    "markers",
    "bids_tsv",
    "mne_csv",
)

FORMAT_LABELS: dict[str, str] = {
    "vhdr": "BrainVision (.vhdr)",
    "edf": "EDF (.edf)",
    "bdf": "BDF (.bdf)",
    "fif": "FIF (.fif)",
    "set": "EEGLAB (.set)",
    "gdf": "GDF (.gdf)",
    "vmrk": "BrainVision Marker (.vmrk)",
    "markers": "BrainVision Analyzer (.Markers)",
    "bids_tsv": "BIDS Events (.tsv)",
    "mne_csv": "MNE Annotations (.csv)",
}

_SYMBOLIC_STAGE_TOKENS = frozenset({
    "W", "WAKE", "N1", "S1", "N2", "S2", "N3", "S3", "S4",
    "REM", "R", "ART", "MT", "MOVEMENT", "MOVEMENT TIME",
    "UNS", "UNSCORED", "?",
})

_SCORING_STATUS_TOKENS = frozenset({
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
})

_RE_MARKER_HZ = re.compile(r"Sampling\s*rate\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*Hz", re.IGNORECASE)
_RE_MARKER_MS = re.compile(r"SamplingInterval\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*ms", re.IGNORECASE)


class ScanCancelledError(Exception):
    """Raised when a directory scan is cancelled cooperatively."""


def _clean_sfreq(val: float | None) -> float | int | None:
    """Return ``int`` when ``val`` is within 1e-6 Hz of an integer, else ``float``, or ``None``."""
    if val is None:
        return None
    try:
        fv = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(fv) or fv <= 0:
        return None
    return int(round(fv)) if abs(fv - round(fv)) < 1e-6 else round(fv, 6)


def format_start_time(dt: datetime.datetime | None) -> tuple[str | None, str | None, float | None]:
    """Convert a ``datetime`` into ``(start_time_iso, start_time_clock, start_time_sec)``."""
    if not isinstance(dt, datetime.datetime):
        return None, None, None
    iso_str = dt.isoformat()
    clock_str = dt.strftime("%H:%M:%S")
    sec_midnight = float(dt.hour * 3600 + dt.minute * 60 + dt.second + dt.microsecond / 1_000_000.0)
    return iso_str, clock_str, round(sec_midnight, 6)


def _parse_bv_segment_date(raw_date: str) -> datetime.datetime | None:
    """Parse BrainVision ``New Segment`` date string ``YYYYMMDDHHMMSS[uuuuuu]`` into a ``datetime``."""
    cleaned = re.sub(r"\D", "", str(raw_date or "").strip())
    if len(cleaned) < 14:
        return None
    try:
        base = datetime.datetime.strptime(cleaned[:14], "%Y%m%d%H%M%S")
        if len(cleaned) >= 20:
            us = int(cleaned[14:20])
            base = base.replace(microsecond=us)
        return base
    except Exception:
        return None


def _effective_meas_date(raw_hdr: Any) -> datetime.datetime | None:
    """Return ``raw_hdr.info['meas_date']`` shifted by ``raw_hdr.first_time`` when finite."""
    if raw_hdr is None:
        return None
    info = getattr(raw_hdr, "info", None)
    mdate = info.get("meas_date") if info is not None else None
    if not isinstance(mdate, datetime.datetime):
        return None
    first_t = float(getattr(raw_hdr, "first_time", 0.0) or 0.0)
    if math.isfinite(first_t) and abs(first_t) > 1e-6:
        try:
            return mdate + datetime.timedelta(seconds=first_t)
        except Exception:
            return mdate
    return mdate


def is_sleep_stage_marker(
    mtype: str,
    desc: str,
    duration_sec: float | None = None,
    status: str = "",
) -> bool:
    """Return ``True`` when a marker represents a sleep stage rather than an experimental event."""
    t_low = str(mtype or "").strip().lower()
    d_str = str(desc or "").strip()
    d_low = d_str.lower()
    st_low = str(status or "").strip().lower()

    if "new segment" in t_low or st_low == "event":
        return False
    if "sleep stage" in t_low or d_low.startswith("sleep stage"):
        return True
    if (
        st_low in _SCORING_STATUS_TOKENS
        or st_low.startswith(("manual:", "auto:", "override:", "resolved:"))
    ):
        canon, _ = parse_stage_and_ma(d_str)
        if canon is not None:
            return True

    base = re.sub(r"\s*\+\s*MA\s*$", "", d_str, flags=re.IGNORECASE).strip().upper()
    if base in _SYMBOLIC_STAGE_TOKENS:
        if duration_sec is None or duration_sec >= 15.0:
            return parse_stage_and_ma(d_str)[0] is not None
    return False


def _resolve_vhdr_companions(vhdr_path: Path) -> tuple[Path | None, Path | None, dict[str, Any]]:
    """Resolve companion ``.vmrk`` and binary data file (``.eeg``) for a ``.vhdr`` file."""
    meta = detect_vhdr_metadata(vhdr_path)
    parent = vhdr_path.parent
    vmrk_path: Path | None = None
    vmrk_cands: list[Path] = []
    if meta.get("marker_file"):
        mf = str(meta["marker_file"])
        vmrk_cands.append(parent / mf)
        vmrk_cands.append(parent / Path(re.split(r"[/\\]", mf)[-1]))
    vmrk_cands.append(vhdr_path.with_suffix(".vmrk"))
    for vc in vmrk_cands:
        if vc.is_file():
            vmrk_path = vc
            break
    if vmrk_path is None and parent.is_dir():
        stem_low = vhdr_path.stem.lower()
        for f in sorted(parent.iterdir()):
            if f.is_file() and f.suffix.lower() == ".vmrk" and f.stem.lower() == stem_low:
                vmrk_path = f
                break

    eeg_path: Path | None = None
    eeg_cands: list[Path] = []
    if meta.get("data_file"):
        df_name = str(meta["data_file"])
        eeg_cands.append(parent / df_name)
    for ext in (".eeg", ".dat", ".seg"):
        eeg_cands.append(vhdr_path.with_suffix(ext))
    for ec in eeg_cands:
        if ec.is_file():
            eeg_path = ec
            break

    # Also read DataPoints= if available for missing-.eeg duration fallback.
    data_points: int | None = None
    try:
        with open(vhdr_path, "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                ls = line.strip()
                if ls.lower().startswith("datapoints="):
                    val = int(float(ls.split("=", 1)[1].strip()))
                    if val > 0:
                        data_points = val
                    break
    except Exception:
        pass
    meta["data_points"] = data_points
    return vmrk_path, eeg_path, meta


def _classify_tabular_marker_file(filepath: Path) -> str | None:
    """Return ``'bids_tsv'`` or ``'mne_csv'`` when *filepath* matches a supported event table."""
    name_low = filepath.name.lower()
    sfx = filepath.suffix.lower()
    if sfx not in (".tsv", ".csv"):
        return None
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as fh:
            first_line = ""
            for _ in range(20):
                raw = fh.readline()
                if not raw:
                    break
                cleaned = raw.lstrip("\ufeff").strip()
                if cleaned:
                    first_line = cleaned
                    break
    except Exception:
        return None
    if not first_line:
        return None
    first_low = first_line.lower()

    if sfx == ".tsv":
        if "\t" not in first_line:
            return None
        cols = {c.strip().lower() for c in first_line.split("\t")}
        if name_low.endswith("_events.tsv") or (
            "onset" in cols and bool(cols & {"trial_type", "description", "value", "stage"})
        ):
            return "bids_tsv"
        return None

    if "," not in first_line:
        return None
    cols = {c.strip().lower() for c in first_line.split(",")}
    if "epoch" in cols and ("stage" in cols or "stage_int" in cols):
        return None
    if name_low.endswith("_annotations.csv") or (
        "onset" in cols and bool(cols & {"description", "trial_type"})
    ):
        return "mne_csv"
    return None


def _rel_posix(path: Path, root: Path) -> str:
    """Return forward-slash path relative to *root*, falling back to basename."""
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return path.name


def discover_files(
    root_dir: str | Path,
    cancel_event: threading.Event | None = None,
) -> list[dict[str, Any]]:
    """Walk *root_dir* and return sorted descriptors for EEG recordings and standalone marker files.

    Avoids double-listing ``.vmrk`` files already paired to a ``.vhdr`` in the same folder
    while preserving standalone ``.vmrk`` files with no ``.vhdr``.
    """
    root = Path(root_dir)
    if not root.is_dir():
        return []

    eeg_candidates: list[Path] = []
    other_candidates: list[Path] = []

    for dirpath, dirnames, filenames in os.walk(root):
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("Scan cancelled.")
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        for fn in sorted(filenames):
            if fn.startswith("."):
                continue
            fp = Path(dirpath) / fn
            low = fn.lower()
            sfx = ".fif" if low.endswith(".fif.gz") else fp.suffix.lower()
            if sfx in SUPPORTED_EEG_EXTS:
                eeg_candidates.append(fp)
            elif sfx in (".vmrk", ".markers", ".tsv", ".csv"):
                other_candidates.append(fp)

    descriptors: list[dict[str, Any]] = []
    paired_vmrk_norms: set[str] = set()

    for rp in eeg_candidates:
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("Scan cancelled.")
        low = rp.name.lower()
        fmt = "fif" if low.endswith(".fif.gz") else rp.suffix.lower().lstrip(".")
        paired_vmrk: Path | None = None
        paired_eeg: Path | None = None
        vhdr_meta: dict[str, Any] = {}
        if fmt == "vhdr":
            paired_vmrk, paired_eeg, vhdr_meta = _resolve_vhdr_companions(rp)
            if paired_vmrk is not None:
                paired_vmrk_norms.add(normalize_comparable_path(paired_vmrk))

        rel = _rel_posix(rp, root)
        descriptors.append({
            "file_id": rel,
            "rel_path": rel,
            "path": rp,
            "kind": "eeg",
            "format": fmt,
            "paired_vmrk_path": paired_vmrk,
            "paired_eeg_path": paired_eeg,
            "vhdr_meta": vhdr_meta,
        })

    for mp in other_candidates:
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("Scan cancelled.")
        sfx = mp.suffix.lower()
        if sfx == ".vmrk":
            if normalize_comparable_path(mp) in paired_vmrk_norms:
                continue
            fmt = "vmrk"
        elif sfx == ".markers":
            fmt = "markers"
        else:
            fmt_tab = _classify_tabular_marker_file(mp)
            if fmt_tab is None:
                continue
            fmt = fmt_tab

        rel = _rel_posix(mp, root)
        descriptors.append({
            "file_id": rel,
            "rel_path": rel,
            "path": mp,
            "kind": "marker",
            "format": fmt,
            "paired_vmrk_path": None,
            "paired_eeg_path": None,
            "vhdr_meta": {},
        })

    descriptors.sort(key=lambda d: (natural_sort_key(d["rel_path"]), d["rel_path"]))
    return descriptors


def _make_marker_record(
    idx: int,
    *,
    mtype: str,
    description: str,
    onset_sec: float | None,
    duration_sec: float | None,
    position_samples: int | None,
    length_samples: int | None,
    channel: str = "All",
    date: str = "",
    status: str = "",
    extra: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Build a normalized marker dictionary for UI/editor/serializer consumption."""
    t_clean = str(mtype or "Event").strip() or "Event"
    d_clean = str(description or "").strip()
    is_seg = "new segment" in t_clean.lower()
    is_stage = is_sleep_stage_marker(t_clean, d_clean, duration_sec, status=status)
    return {
        "id": f"m{idx}",
        "index": idx,
        "type": t_clean,
        "description": d_clean,
        "onset_sec": round(float(onset_sec), 6) if onset_sec is not None else None,
        "duration_sec": round(float(duration_sec), 6) if duration_sec is not None else None,
        "position_samples": int(position_samples) if position_samples is not None else None,
        "length_samples": int(length_samples) if length_samples is not None else None,
        "channel": str(channel or "All").strip() or "All",
        "date": str(date or "").strip(),
        "is_sleep_stage": is_stage,
        "is_segment": is_seg,
        "extra": dict(extra or {}),
    }


def _parse_bv_header_info(filepath: Path) -> tuple[float | int | None, str]:
    """Read sampling rate (Hz) and ``DataFile=`` from a ``.vmrk`` or ``.Markers`` header."""
    sfreq: float | int | None = None
    data_file = ""
    try:
        with open(filepath, "r", encoding="utf-8", errors="ignore") as fh:
            for _ in range(40):
                line = fh.readline()
                if not line:
                    break
                ls = line.strip()
                if sfreq is None:
                    m_hz = _RE_MARKER_HZ.search(ls)
                    if m_hz:
                        sfreq = _clean_sfreq(float(m_hz.group(1)))
                if sfreq is None:
                    m_ms = _RE_MARKER_MS.search(ls)
                    if m_ms and float(m_ms.group(1)) > 0:
                        sfreq = _clean_sfreq(1000.0 / float(m_ms.group(1)))
                if sfreq is None and ls.lower().startswith("samplinginterval="):
                    try:
                        us = float(ls.split("=", 1)[1].strip())
                        if us > 0:
                            sfreq = _clean_sfreq(1_000_000.0 / us)
                    except Exception:
                        pass
                if not data_file and ls.lower().startswith("datafile="):
                    df_val = ls.split("=", 1)[1].strip()
                    if df_val:
                        data_file = re.split(r"[/\\]", df_val)[-1].strip()
    except Exception:
        pass
    return sfreq, data_file


def _unescape_bv(text: object) -> str:
    """Decode BrainVision ``\\1`` escaped commas into literal commas."""
    return str(text or "").strip().replace(r"\1", ",")


def _read_bv_markers_list(
    marker_path: Path,
    sfreq_override: float | int | None = None,
) -> tuple[list[dict[str, Any]], float | int | None, str, datetime.datetime | None]:
    """Read a ``.vmrk`` or ``.Markers`` file into normalized marker records."""
    hdr_sfreq, data_file = _parse_bv_header_info(marker_path)
    eff_sfreq = _clean_sfreq(sfreq_override) or hdr_sfreq
    df = read_brainvision_markers(marker_path)

    markers: list[dict[str, Any]] = []
    seg_dt: datetime.datetime | None = None
    if df.empty:
        return markers, eff_sfreq, data_file, seg_dt

    date_col = df["Date"].tolist() if "Date" in df.columns else [""] * len(df)
    for idx, (vt, vd, vp, vl, vc, vdt) in enumerate(
        zip(
            df["Type"].tolist(),
            df["Description"].tolist(),
            df["Position"].tolist(),
            df["Length"].tolist(),
            df["Channel"].tolist(),
            date_col,
        )
    ):
        mtype = _unescape_bv(vt)
        desc = _unescape_bv(vd)
        pos = max(1, int(round(float(vp))))
        length = max(1, int(round(float(vl)))) if str(vl).strip() else 1
        chan = _unescape_bv(vc) or "All"
        date_s = str(vdt or "").strip()
        if seg_dt is None and "new segment" in mtype.lower() and date_s:
            seg_dt = _parse_bv_segment_date(date_s)

        if eff_sfreq is not None and float(eff_sfreq) > 0:
            sf = float(eff_sfreq)
            onset_sec: float | None = max(0.0, (pos - 1.0) / sf)
            dur_sec: float | None = 0.0 if length <= 1 else float(length) / sf
        else:
            onset_sec = None
            dur_sec = None

        markers.append(
            _make_marker_record(
                idx,
                mtype=mtype,
                description=desc,
                onset_sec=onset_sec,
                duration_sec=dur_sec,
                position_samples=pos,
                length_samples=length,
                channel=chan,
                date=date_s,
            )
        )
    return markers, eff_sfreq, data_file, seg_dt


def _markers_from_mne_annotations(
    annotations: Any,
    *,
    first_time: float = 0.0,
    sfreq: float | int | None = None,
) -> list[dict[str, Any]]:
    """Convert an MNE ``Annotations`` object into normalized marker records."""
    markers: list[dict[str, Any]] = []
    if not annotations:
        return markers
    sf = float(sfreq) if (sfreq is not None and float(sfreq) > 0) else None
    for idx, ann in enumerate(annotations):
        desc = str(ann.get("description", "")).strip()
        if not desc:
            continue
        raw_onset = float(ann.get("onset", 0.0) or 0.0)
        dur = float(ann.get("duration", 0.0) or 0.0)
        onset = raw_onset - float(first_time or 0.0)
        if onset < 0.0:
            if onset + dur <= 0.0:
                continue
            dur = onset + dur
            onset = 0.0
        dur = max(0.0, dur)
        chs = ann.get("ch_names") or ()
        ch_str = ";".join(str(c) for c in chs) if chs else "All"
        if sf is not None:
            pos: int | None = max(1, int(round(onset * sf)) + 1)
            length: int | None = 1 if dur <= 0.0 else max(1, int(round(dur * sf)))
        else:
            pos = None
            length = None
        mtype = "Sleep Stage" if desc.lower().startswith("sleep stage") else "Annotation"
        markers.append(
            _make_marker_record(
                idx,
                mtype=mtype,
                description=desc,
                onset_sec=onset,
                duration_sec=dur,
                position_samples=pos,
                length_samples=length,
                channel=ch_str,
            )
        )
    return markers


def _read_bids_tsv_markers(filepath: Path) -> tuple[list[dict[str, Any]], list[str]]:
    """Read a BIDS ``*_events.tsv`` file preserving extra columns."""
    text = filepath.read_bytes().decode("utf-8", errors="ignore").lstrip("\ufeff")
    reader = csv.DictReader(io.StringIO(text), delimiter="\t")
    fieldnames = [str(f) for f in (reader.fieldnames or [])]
    fmap = {f.strip().lower(): f for f in fieldnames}
    on_c = fmap.get("onset")
    dur_c = fmap.get("duration")
    desc_c = fmap.get("trial_type") or fmap.get("description") or fmap.get("value") or fmap.get("stage")
    stat_c = fmap.get("status")
    samp_c = fmap.get("sample")
    ch_c = fmap.get("channel") or fmap.get("channels")

    std_cols = {c for c in (on_c, dur_c, desc_c, samp_c, ch_c) if c}
    extra_columns = [f for f in fieldnames if f not in std_cols]

    markers: list[dict[str, Any]] = []
    for row in reader:
        desc = str(row.get(desc_c, "")).strip() if desc_c else ""
        if not desc or desc.lower() == "n/a":
            continue
        onset_sec: float | None = None
        if on_c:
            try:
                cand = float(str(row.get(on_c, "")).strip())
                if math.isfinite(cand):
                    onset_sec = max(0.0, cand)
            except Exception:
                onset_sec = None
        dur_sec: float | None = 0.0
        if dur_c:
            try:
                dcand = float(str(row.get(dur_c, "0")).strip())
                dur_sec = max(0.0, dcand) if math.isfinite(dcand) else 0.0
            except Exception:
                dur_sec = 0.0
        pos_samples: int | None = None
        if samp_c:
            try:
                pos_samples = max(1, int(round(float(str(row.get(samp_c, "")).strip()))))
            except Exception:
                pos_samples = None
        chan = str(row.get(ch_c, "")).strip() if ch_c else "All"
        if not chan or chan.lower() == "n/a":
            chan = "All"
        status_val = str(row.get(stat_c, "")).strip() if stat_c else ""
        extra = {col: str(row.get(col, "")).strip() for col in extra_columns}
        is_stage = is_sleep_stage_marker("Event", desc, dur_sec, status=status_val)
        mtype = "Sleep Stage" if is_stage else "Event"
        markers.append(
            _make_marker_record(
                len(markers),
                mtype=mtype,
                description=desc,
                onset_sec=onset_sec,
                duration_sec=dur_sec,
                position_samples=pos_samples,
                length_samples=None,
                channel=chan,
                status=status_val,
                extra=extra,
            )
        )
    return markers, extra_columns


def _read_mne_csv_markers(filepath: Path) -> tuple[list[dict[str, Any]], datetime.datetime | None]:
    """Read an MNE ``*_annotations.csv`` file supporting float seconds and ISO-8601 timestamps."""
    text = filepath.read_bytes().decode("utf-8", errors="ignore").lstrip("\ufeff")
    reader = csv.DictReader(io.StringIO(text))
    fmap = {str(f).strip().lower(): f for f in (reader.fieldnames or [])}
    on_c = fmap.get("onset")
    dur_c = fmap.get("duration")
    desc_c = fmap.get("description") or fmap.get("trial_type")
    ch_c = fmap.get("ch_names") or fmap.get("channel")
    rows_list = list(reader)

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
    is_unix_epoch_orig = (
        min_ts is not None
        and min_ts.year == 1970
        and min_ts.month == 1
        and min_ts.day <= 2
    )
    has_tz = any(getattr(v, "tzinfo", None) is not None for v in ts_vals)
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

    t0: datetime.datetime | None = None
    inferred_start_dt: datetime.datetime | None = None
    if is_unix_epoch_orig:
        t0 = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc if has_tz else None)
    elif ts_vals:
        t0 = min(ts_vals)
        inferred_start_dt = t0

    markers: list[dict[str, Any]] = []
    for row, (okind, oval) in zip(rows_list, parsed_onsets):
        if okind == "none" or not desc_c:
            continue
        desc = str(row.get(desc_c, "")).strip()
        if not desc:
            continue
        sec = float(oval) if okind == "float" else (oval - t0).total_seconds()  # type: ignore[operator]
        if not math.isfinite(sec):
            continue
        onset_sec = max(0.0, sec)
        dur_sec = 0.0
        if dur_c:
            try:
                dcand = float(str(row.get(dur_c, "0")).strip())
                dur_sec = max(0.0, dcand) if math.isfinite(dcand) else 0.0
            except Exception:
                dur_sec = 0.0
        chan = str(row.get(ch_c, "")).strip() if ch_c else "All"
        if not chan or chan.lower() == "n/a":
            chan = "All"
        mtype = "Sleep Stage" if desc.lower().startswith("sleep stage") else "Annotation"
        markers.append(
            _make_marker_record(
                len(markers),
                mtype=mtype,
                description=desc,
                onset_sec=onset_sec,
                duration_sec=dur_sec,
                position_samples=None,
                length_samples=None,
                channel=chan,
            )
        )
    return markers, inferred_start_dt


def _tally_markers(markers: list[dict[str, Any]]) -> tuple[int, int, int, list[str], dict[str, int]]:
    """Compute marker counts and per-label frequency map preserving first-seen label order."""
    stage_count = 0
    event_count = 0
    label_counts: dict[str, int] = {}
    for m in markers:
        if m.get("is_segment") and not m.get("description"):
            continue
        if m.get("is_sleep_stage"):
            stage_count += 1
        else:
            event_count += 1
        lbl = str(m.get("description") or "").strip()
        if lbl:
            label_counts[lbl] = label_counts.get(lbl, 0) + 1
    total_count = stage_count + event_count
    return total_count, stage_count, event_count, list(label_counts.keys()), label_counts


def read_file_entry(desc: dict[str, Any], root_dir: str | Path) -> dict[str, Any]:
    """Read header-only metadata and markers for a single discovered file descriptor."""
    path = Path(desc["path"])
    fmt = str(desc["format"])
    kind = str(desc["kind"])
    paired_vmrk: Path | None = desc.get("paired_vmrk_path")
    paired_eeg: Path | None = desc.get("paired_eeg_path")
    vhdr_meta: dict[str, Any] = dict(desc.get("vhdr_meta") or {})

    sfreq: float | int | None = None
    duration_sec: float | None = None
    duration_inferred = False
    start_dt: datetime.datetime | None = None
    markers: list[dict[str, Any]] = []
    vmrk_data_file = ""
    extra_columns: list[str] = []
    err_msg: str | None = None

    try:
        if kind == "eeg":
            if fmt == "vhdr":
                raw_hdr = None
                try:
                    raw_hdr = mne.io.read_raw_brainvision(path, preload=False, verbose="ERROR")
                    sfreq = _clean_sfreq(float(raw_hdr.info["sfreq"]))
                    if sfreq and getattr(raw_hdr, "n_times", 0) > 0:
                        duration_sec = round(float(raw_hdr.n_times) / float(sfreq), 6)
                    start_dt = _effective_meas_date(raw_hdr)
                except Exception:
                    sfreq = _clean_sfreq(vhdr_meta.get("sfreq"))
                    dp = vhdr_meta.get("data_points")
                    if sfreq and dp:
                        duration_sec = round(float(dp) / float(sfreq), 6)
                finally:
                    if raw_hdr is not None and hasattr(raw_hdr, "close"):
                        try:
                            raw_hdr.close()
                        except Exception:
                            pass

                if paired_vmrk is not None and paired_vmrk.is_file():
                    markers, vmrk_sf, vmrk_data_file, seg_dt = _read_bv_markers_list(paired_vmrk, sfreq_override=sfreq)
                    if sfreq is None:
                        sfreq = vmrk_sf
                    if start_dt is None:
                        start_dt = seg_dt
                else:
                    vmrk_data_file = str(vhdr_meta.get("data_file") or f"{path.stem}.eeg")

            elif fmt == "set":
                raw_hdr = None
                try:
                    raw_hdr = mne.io.read_raw_eeglab(path, preload=False, verbose="ERROR")
                    sfreq = _clean_sfreq(float(raw_hdr.info["sfreq"]))
                    if sfreq and getattr(raw_hdr, "n_times", 0) > 0:
                        duration_sec = round(float(raw_hdr.n_times) / float(sfreq), 6)
                    start_dt = _effective_meas_date(raw_hdr)
                    markers = _markers_from_mne_annotations(
                        getattr(raw_hdr, "annotations", None),
                        first_time=float(getattr(raw_hdr, "first_time", 0.0) or 0.0),
                        sfreq=sfreq,
                    )
                finally:
                    if raw_hdr is not None and hasattr(raw_hdr, "close"):
                        try:
                            raw_hdr.close()
                        except Exception:
                            pass
            else:
                raw_hdr = None
                try:
                    raw_hdr = read_raw_eeg(path, preload=False)
                    sfreq = _clean_sfreq(float(raw_hdr.info["sfreq"]))
                    if sfreq and getattr(raw_hdr, "n_times", 0) > 0:
                        duration_sec = round(float(raw_hdr.n_times) / float(sfreq), 6)
                    start_dt = _effective_meas_date(raw_hdr)
                    markers = _markers_from_mne_annotations(
                        getattr(raw_hdr, "annotations", None),
                        first_time=float(getattr(raw_hdr, "first_time", 0.0) or 0.0),
                        sfreq=sfreq,
                    )
                except Exception as exc:
                    if fmt in ("edf", "fif"):
                        try:
                            ann = mne.read_annotations(path)
                            markers = _markers_from_mne_annotations(ann, first_time=0.0, sfreq=None)
                            if isinstance(getattr(ann, "orig_time", None), datetime.datetime):
                                start_dt = ann.orig_time
                        except Exception:
                            err_msg = str(exc)
                    else:
                        err_msg = str(exc)
                finally:
                    if raw_hdr is not None and hasattr(raw_hdr, "close"):
                        try:
                            raw_hdr.close()
                        except Exception:
                            pass

        elif fmt in ("vmrk", "markers"):
            markers, sfreq, vmrk_data_file, start_dt = _read_bv_markers_list(path)
        elif fmt == "bids_tsv":
            markers, extra_columns = _read_bids_tsv_markers(path)
        elif fmt == "mne_csv":
            markers, start_dt = _read_mne_csv_markers(path)

    except Exception as exc:
        err_msg = str(exc)

    if duration_sec is None and markers:
        max_end = 0.0
        has_timed = False
        for m in markers:
            ons = m.get("onset_sec")
            if ons is not None:
                has_timed = True
                dur = float(m.get("duration_sec") or 0.0)
                max_end = max(max_end, float(ons) + dur)
        if has_timed:
            duration_sec = round(max_end, 6)
            duration_inferred = True

    start_iso, start_clock, start_sec = format_start_time(start_dt)
    total_cnt, stage_cnt, event_cnt, unique_labels, label_counts = _tally_markers(markers)

    return {
        "file_id": desc["file_id"],
        "filename": path.name,
        "rel_path": desc["rel_path"],
        "path": str(path),
        "paired_vmrk_path": str(paired_vmrk) if paired_vmrk is not None else None,
        "paired_vmrk_name": paired_vmrk.name if paired_vmrk is not None else None,
        "paired_eeg_path": str(paired_eeg) if paired_eeg is not None else None,
        "paired_eeg_name": paired_eeg.name if paired_eeg is not None else None,
        "kind": kind,
        "format": fmt,
        "format_label": FORMAT_LABELS.get(fmt, fmt.upper()),
        "duration_sec": duration_sec,
        "duration_inferred": duration_inferred,
        "sfreq": sfreq,
        "start_time_iso": start_iso,
        "start_time_clock": start_clock,
        "start_time_sec": start_sec,
        "marker_count": total_cnt,
        "stage_marker_count": stage_cnt,
        "event_marker_count": event_cnt,
        "unique_labels": unique_labels,
        "label_counts": label_counts,
        "markers": markers,
        "vmrk_data_file": vmrk_data_file,
        "extra_columns": extra_columns,
        "error": err_msg,
    }


def summarize_file_entry(entry: dict[str, Any]) -> dict[str, Any]:
    """Return a lightweight copy of *entry* without the full ``markers`` list."""
    return {k: v for k, v in entry.items() if k != "markers"}


def scan_directory(
    root_dir: str | Path,
    *,
    progress_cb: Callable[[int, int, str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[dict[str, dict[str, Any]], list[str], dict[str, int], list[dict[str, str]]]:
    """Scan *root_dir* header-only with progress callbacks and cooperative cancellation.

    Returns:
        Tuple ``(entries_by_id, ordered_ids, label_counts, errors)``.
    """
    descriptors = discover_files(root_dir, cancel_event=cancel_event)
    total = len(descriptors)
    entries_by_id: dict[str, dict[str, Any]] = {}
    ordered_ids: list[str] = []
    global_label_counts: dict[str, int] = {}
    errors: list[dict[str, str]] = []

    for idx, desc in enumerate(descriptors):
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("Scan cancelled.")
        entry = read_file_entry(desc, root_dir)
        fid = entry["file_id"]
        entries_by_id[fid] = entry
        ordered_ids.append(fid)

        for lbl, cnt in (entry.get("label_counts") or {}).items():
            global_label_counts[lbl] = global_label_counts.get(lbl, 0) + int(cnt)
        if entry.get("error"):
            errors.append({"file_id": fid, "filename": entry["filename"], "error": str(entry["error"])})

        if progress_cb is not None:
            progress_cb(idx + 1, total, entry["filename"])

    return entries_by_id, ordered_ids, global_label_counts, errors
