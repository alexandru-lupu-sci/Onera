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
import time
from typing import Any

from onera_common.path_safety import normalize_comparable_path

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

_UNAMBIGUOUS_STAGE_TOKENS = frozenset({"WAKE", "N1", "N2", "N3", "REM"})
_PAIR_SUFFIX_RE = re.compile(
    r"(?:(?:_|-)(?:events|annotations|hypnogram|annot|stages|scored|scoring|markers))$",
    re.IGNORECASE,
)
_BIDS_MODALITY_RE = re.compile(r"_(?:eeg|ieeg|meg|psg)$", re.IGNORECASE)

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
_RE_CODEPAGE = re.compile(r"(?im)^[ \t]*Codepage[ \t]*=[ \t]*([^\r\n]+)")
_RE_MK_PREFIX = re.compile(r"^Mk\d+=", re.IGNORECASE)

SUPPORTED_EEG_EXTS = (".vhdr", ".edf", ".bdf", ".fif", ".set", ".gdf")
_BV_BINARY_SAMPLE_BYTES: dict[str, int] = {
    "INT_16": 2,
    "INT_32": 4,
    "IEEE_FLOAT_32": 4,
}
_BV_VALID_ORIENTATIONS = frozenset({"MULTIPLEXED", "VECTORIZED"})
_STAGE_ALIASES = {
    "W": "W",
    "WAKE": "W",
    "0": "W",
    "N1": "N1",
    "S1": "N1",
    "1": "N1",
    "N2": "N2",
    "S2": "N2",
    "2": "N2",
    "N3": "N3",
    "S3": "N3",
    "3": "N3",
    "S4": "S4",
    "4": "S4",
    "REM": "REM",
    "R": "REM",
    "5": "REM",
    "ART": "ART",
    "MT": "ART",
    "MOVEMENT": "ART",
    "MOVEMENT TIME": "ART",
    "8": "ART",
    "?": "UNS",
    "UNS": "UNS",
    "UNSCORED": "UNS",
    "-1": "UNS",
    "NAN": "UNS",
}

_mne_import_lock = threading.Lock()
_mne_mod: Any = None
_read_raw_eeg_fn: Callable[..., Any] | None = None


def _get_mne() -> Any:
    """Lazily import ``mne`` on first non-fast-path EEG read or annotation fallback."""
    global _mne_mod
    if _mne_mod is not None:
        return _mne_mod
    with _mne_import_lock:
        if _mne_mod is None:
            os.environ.setdefault("MNE_USE_NUMBA", "false")
            import mne  # noqa: WPS433

            mne.set_log_level("ERROR")
            _mne_mod = mne
    return _mne_mod


def _get_read_raw_eeg() -> Callable[..., Any]:
    """Lazily import ``onera_common.eeg_shared.read_raw_eeg`` when needed."""
    global _read_raw_eeg_fn
    if _read_raw_eeg_fn is not None:
        return _read_raw_eeg_fn
    with _mne_import_lock:
        if _read_raw_eeg_fn is None:
            os.environ.setdefault("MNE_USE_NUMBA", "false")
            from onera_common.eeg_shared import read_raw_eeg  # noqa: WPS433

            _read_raw_eeg_fn = read_raw_eeg
    return _read_raw_eeg_fn


def get_recording_stem(filepath: str | Path) -> str:
    """Return filename stem, stripping compound ``.fif.gz`` extension when present."""
    name = Path(filepath).name
    if name.lower().endswith(".fif.gz"):
        return name[:-7]
    return Path(filepath).stem


def natural_sort_key(text: object) -> tuple:
    """Sort strings naturally with numeric segments ordered numerically."""
    return tuple(
        (0, int(tok), "") if tok.isdigit() else (1, 0, tok.lower())
        for tok in re.split(r"(\d+)", str(text))
        if tok
    )


def parse_stage_and_ma(token: object) -> tuple[str | None, bool]:
    """Parse a stage label with optional ``Sleep stage`` prefix and ``+MA`` suffix."""
    s = str(token or "").strip()
    s = re.sub(r"^Sleep\s*stage\s*[:\s]+", "", s, flags=re.IGNORECASE).strip()
    has_ma = bool(re.search(r"\s*\+\s*MA\s*$", s, re.IGNORECASE))
    if has_ma:
        s = re.sub(r"\s*\+\s*MA\s*$", "", s, flags=re.IGNORECASE).strip()
    canon = _STAGE_ALIASES.get(s.upper())
    return canon, has_ma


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
    """Parse BrainVision ``New Segment`` date string ``YYYYMMDDHHMMSS[uuuuuu]`` into a UTC ``datetime``."""
    cleaned = re.sub(r"\D", "", str(raw_date or "").strip())
    if len(cleaned) < 14 or set(cleaned) == {"0"}:
        return None
    try:
        base = datetime.datetime.strptime(cleaned[:14], "%Y%m%d%H%M%S")
        if len(cleaned) > 14:
            us = int(cleaned[14:20].ljust(6, "0"))
            base = base.replace(microsecond=us)
        return base.replace(tzinfo=datetime.timezone.utc)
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

    has_ma = bool(re.search(r"\s*\+\s*MA\s*$", d_str, re.IGNORECASE))
    base = re.sub(r"\s*\+\s*MA\s*$", "", d_str, flags=re.IGNORECASE).strip().upper()
    if base in _SYMBOLIC_STAGE_TOKENS:
        if (
            base in _UNAMBIGUOUS_STAGE_TOKENS
            or has_ma
            or duration_sec is None
            or duration_sec >= 15.0
        ):
            return parse_stage_and_ma(d_str)[0] is not None
    return False


def _decode_bv_bytes(raw: bytes) -> str:
    """Decode BrainVision header/marker bytes honoring ``Codepage=`` with UTF-8/Latin-1 fallback."""
    ascii_head = raw.decode("ascii", "ignore")
    m_cp = _RE_CODEPAGE.search(ascii_head)
    codepage = m_cp.group(1).strip() if m_cp else "utf-8"
    if codepage.upper() == "ANSI":
        codepage = "cp1252"
    for enc in (codepage, "utf-8", "latin-1"):
        try:
            return raw.decode(enc).lstrip("\ufeff")
        except (UnicodeDecodeError, LookupError):
            continue
    return raw.decode("utf-8", errors="ignore").lstrip("\ufeff")


def parse_vhdr_header(vhdr_path: Path) -> dict[str, Any]:
    """Parse BrainVision ``.vhdr`` metadata in a single pure-Python pass."""
    meta: dict[str, Any] = {
        "sfreq": None,
        "sampling_interval_us": None,
        "marker_file": None,
        "marker_file_raw": None,
        "data_file": None,
        "data_file_raw": None,
        "data_format": None,
        "data_orientation": None,
        "binary_format": None,
        "sample_bytes": None,
        "n_channels": None,
        "data_points": None,
        "fast_path_ok": False,
    }
    try:
        text = _decode_bv_bytes(vhdr_path.read_bytes())
    except Exception:
        return meta

    section = ""
    for raw_line in text.splitlines():
        ls = raw_line.strip()
        if not ls or ls.startswith(";"):
            continue
        if ls.startswith("[") and ls.endswith("]"):
            section = ls[1:-1].strip().lower()
            if section == "comment":
                break
            continue
        if "=" not in ls:
            continue
        key, val = ls.split("=", 1)
        k_low = key.strip().lower()
        v_str = val.strip()

        if section == "common infos":
            if k_low == "datafile" and v_str:
                meta["data_file_raw"] = v_str
                meta["data_file"] = re.split(r"[/\\]", v_str)[-1].strip()
            elif k_low == "markerfile" and v_str:
                meta["marker_file_raw"] = v_str
                meta["marker_file"] = re.split(r"[/\\]", v_str)[-1].strip()
            elif k_low == "dataformat" and v_str:
                meta["data_format"] = v_str.upper()
            elif k_low == "dataorientation" and v_str:
                meta["data_orientation"] = v_str.upper()
            elif k_low == "numberofchannels" and v_str:
                try:
                    nch = int(v_str)
                    if nch > 0:
                        meta["n_channels"] = nch
                except Exception:
                    pass
            elif k_low == "samplinginterval" and v_str:
                try:
                    us = float(v_str)
                    if math.isfinite(us) and us > 0:
                        meta["sampling_interval_us"] = us
                        meta["sfreq"] = _clean_sfreq(1_000_000.0 / us)
                except Exception:
                    pass
            elif k_low == "datapoints" and v_str:
                try:
                    dp = int(float(v_str))
                    if dp > 0:
                        meta["data_points"] = dp
                except Exception:
                    pass
        elif section == "binary infos":
            if k_low == "binaryformat" and v_str:
                bf = v_str.upper()
                meta["binary_format"] = bf
                meta["sample_bytes"] = _BV_BINARY_SAMPLE_BYTES.get(bf)

    meta["fast_path_ok"] = bool(
        meta["data_format"] == "BINARY"
        and meta["data_orientation"] in _BV_VALID_ORIENTATIONS
        and meta["sample_bytes"] is not None
        and meta["n_channels"] is not None
        and int(meta["n_channels"]) > 0
        and meta["sfreq"] is not None
    )
    return meta


def _resolve_vhdr_companions(
    vhdr_path: Path,
    dir_files_lower: dict[str, str] | None = None,
) -> tuple[Path | None, Path | None, dict[str, Any]]:
    """Resolve companion ``.vmrk`` and binary data file (``.eeg``) for a ``.vhdr`` file."""
    meta = parse_vhdr_header(vhdr_path)
    parent = vhdr_path.parent

    def _find_candidate(raw_ref: str | None, base_ref: str | None, fallback_names: tuple[str, ...]) -> Path | None:
        if dir_files_lower is not None:
            for ref in (raw_ref, base_ref):
                if not ref:
                    continue
                if "/" not in ref and "\\" not in ref:
                    hit = dir_files_lower.get(ref.lower())
                    if hit is not None:
                        return parent / hit
                else:
                    cand = parent / ref
                    if cand.is_file():
                        return cand
            for fname in fallback_names:
                hit = dir_files_lower.get(fname.lower())
                if hit is not None:
                    return parent / hit
            return None

        cands: list[Path] = []
        if raw_ref:
            cands.append(parent / raw_ref)
        if base_ref and base_ref != raw_ref:
            cands.append(parent / base_ref)
        for fname in fallback_names:
            cands.append(parent / fname)
        for cand in cands:
            if cand.is_file():
                return cand
        return None

    stem = vhdr_path.stem
    vmrk_path = _find_candidate(
        meta.get("marker_file_raw"),
        meta.get("marker_file"),
        (f"{stem}.vmrk",),
    )
    if vmrk_path is None and dir_files_lower is None and parent.is_dir():
        stem_low = stem.lower()
        for f in sorted(parent.iterdir()):
            if f.is_file() and f.suffix.lower() == ".vmrk" and f.stem.lower() == stem_low:
                vmrk_path = f
                break

    eeg_path = _find_candidate(
        meta.get("data_file_raw"),
        meta.get("data_file"),
        (f"{stem}.eeg", f"{stem}.dat", f"{stem}.seg"),
    )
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
    discover_cb: Callable[[int, str], None] | None = None,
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
    dir_files_index: dict[str, dict[str, str]] = {}
    discovered_count = 0
    last_cb_time = time.monotonic()
    last_cb_count = 0

    def _emit_discover(count: int, label: str, *, force: bool = False) -> None:
        nonlocal last_cb_time, last_cb_count
        if discover_cb is None:
            return
        now = time.monotonic()
        if force or (count - last_cb_count >= 25) or (now - last_cb_time >= 0.08):
            last_cb_time = now
            last_cb_count = count
            discover_cb(count, label)

    for dirpath, dirnames, filenames in os.walk(root):
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("Scan cancelled.")
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        dir_key = os.path.normcase(os.path.abspath(dirpath))
        visible_filenames = [fn for fn in sorted(filenames) if not fn.startswith(".")]
        lower_map: dict[str, str] = {}
        for fn in visible_filenames:
            lower_map.setdefault(fn.lower(), fn)
        dir_files_index[dir_key] = lower_map
        for fn in visible_filenames:
            fp = Path(dirpath) / fn
            low = fn.lower()
            sfx = ".fif" if low.endswith(".fif.gz") else fp.suffix.lower()
            if sfx in SUPPORTED_EEG_EXTS:
                eeg_candidates.append(fp)
                discovered_count += 1
                _emit_discover(discovered_count, fn)
            elif sfx in (".vmrk", ".markers", ".tsv", ".csv"):
                other_candidates.append(fp)
                if not (sfx == ".vmrk" and f"{fp.stem.lower()}.vhdr" in lower_map):
                    discovered_count += 1
                    _emit_discover(discovered_count, fn)

    descriptors: list[dict[str, Any]] = []
    paired_vmrk_norms: set[str] = set()
    dir_norm_cache: dict[str, str] = {}

    def _norm_file_path(file_path: Path) -> str:
        parent_abs = os.path.normcase(os.path.abspath(str(file_path.parent)))
        norm_parent = dir_norm_cache.get(parent_abs)
        if norm_parent is None:
            norm_parent = normalize_comparable_path(file_path.parent)
            dir_norm_cache[parent_abs] = norm_parent
        return os.path.join(norm_parent, os.path.normcase(file_path.name))

    for idx, rp in enumerate(eeg_candidates):
        if cancel_event is not None and cancel_event.is_set():
            raise ScanCancelledError("Scan cancelled.")
        low = rp.name.lower()
        fmt = "fif" if low.endswith(".fif.gz") else rp.suffix.lower().lstrip(".")
        paired_vmrk: Path | None = None
        paired_eeg: Path | None = None
        vhdr_meta: dict[str, Any] = {}
        if fmt == "vhdr":
            dir_key = os.path.normcase(os.path.abspath(str(rp.parent)))
            paired_vmrk, paired_eeg, vhdr_meta = _resolve_vhdr_companions(
                rp,
                dir_files_lower=dir_files_index.get(dir_key),
            )
            if paired_vmrk is not None:
                paired_vmrk_norms.add(_norm_file_path(paired_vmrk))
            _emit_discover(discovered_count, rp.name)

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
            if _norm_file_path(mp) in paired_vmrk_norms:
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
    _emit_discover(len(descriptors), descriptors[0]["path"].name if descriptors else "", force=True)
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
    """Read a ``.vmrk`` or ``.Markers`` file in a single pure-Python pass."""
    text = _decode_bv_bytes(marker_path.read_bytes())

    hdr_sfreq: float | int | None = None
    data_file = ""
    section: str | None = None
    raw_rows: list[tuple[float, str, str, float, str, str]] = []

    for line_no, raw_line in enumerate(text.splitlines()):
        ls = raw_line.strip()
        if not ls:
            continue

        if line_no < 40:
            if hdr_sfreq is None:
                m_hz = _RE_MARKER_HZ.search(ls)
                if m_hz:
                    hdr_sfreq = _clean_sfreq(float(m_hz.group(1)))
            if hdr_sfreq is None:
                m_ms = _RE_MARKER_MS.search(ls)
                if m_ms and float(m_ms.group(1)) > 0:
                    hdr_sfreq = _clean_sfreq(1000.0 / float(m_ms.group(1)))
            if hdr_sfreq is None and ls.lower().startswith("samplinginterval="):
                try:
                    us = float(ls.split("=", 1)[1].strip())
                    if us > 0:
                        hdr_sfreq = _clean_sfreq(1_000_000.0 / us)
                except Exception:
                    pass
            if not data_file and ls.lower().startswith("datafile="):
                df_val = ls.split("=", 1)[1].strip()
                if df_val:
                    data_file = re.split(r"[/\\]", df_val)[-1].strip()

        if ls.startswith(";"):
            continue
        if ls.startswith("[") and ls.endswith("]"):
            section = ls[1:-1].strip().lower()
            if section == "comment":
                break
            continue

        if _RE_MK_PREFIX.match(ls):
            payload = ls.split("=", 1)[1]
        elif section in (None, "marker infos"):
            if ls.startswith(("Sampling rate", "Brain Vision", "DataFile", "MarkerFile", "Codepage", "Type")):
                continue
            payload = ls
        else:
            continue

        parts = [p.strip() for p in payload.split(",")]
        if len(parts) < 5:
            continue
        try:
            pos_val = float(parts[2])
        except Exception:
            continue
        if not math.isfinite(pos_val):
            continue
        try:
            len_val = float(parts[3]) if parts[3] else 1.0
            if not math.isfinite(len_val):
                len_val = 1.0
        except Exception:
            len_val = 1.0
        date_field = parts[5] if len(parts) >= 6 else ""
        raw_rows.append((pos_val, parts[0], parts[1], len_val, parts[4], date_field))

    eff_sfreq = _clean_sfreq(sfreq_override) or hdr_sfreq
    markers: list[dict[str, Any]] = []
    seg_dt: datetime.datetime | None = None
    if not raw_rows:
        return markers, eff_sfreq, data_file, seg_dt

    raw_rows.sort(key=lambda r: r[0])
    sf = float(eff_sfreq) if (eff_sfreq is not None and float(eff_sfreq) > 0) else None

    for idx, (pos_val, vt, vd, len_val, vc, vdt) in enumerate(raw_rows):
        mtype = _unescape_bv(vt)
        desc = _unescape_bv(vd)
        pos = max(1, int(round(pos_val)))
        length = max(1, int(round(len_val)))
        chan = _unescape_bv(vc) or "All"
        date_s = str(vdt or "").strip()
        if seg_dt is None and "new segment" in mtype.lower() and date_s:
            seg_dt = _parse_bv_segment_date(date_s)

        if sf is not None:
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


def _read_bids_tsv_markers(
    filepath: Path, sfreq: float | None = None
) -> tuple[list[dict[str, Any]], list[str]]:
    """Read a BIDS ``*_events.tsv`` file preserving extra columns."""
    eff_sf = float(sfreq) if (sfreq is not None and float(sfreq) > 0) else None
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
        len_samples: int | None = None
        if eff_sf is not None:
            len_samples = 1 if (dur_sec is None or dur_sec <= 0.0) else max(1, int(round(dur_sec * eff_sf)))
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
                length_samples=len_samples,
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

    min_ts = min(ts_vals) if ts_vals else None
    is_unix_epoch_orig = (
        min_ts is not None
        and min_ts.year == 1970
        and min_ts.month == 1
        and min_ts.day <= 2
    )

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
    n_channels: int | None = None
    file_size_bytes: int | None = None
    eeg_size_bytes: int | None = None

    try:
        file_size_bytes = int(os.path.getsize(path))
    except OSError:
        file_size_bytes = None

    try:
        if kind == "eeg":
            if fmt == "vhdr":
                if not vhdr_meta:
                    vhdr_meta = parse_vhdr_header(path)
                if vhdr_meta.get("fast_path_ok"):
                    sfreq = _clean_sfreq(vhdr_meta.get("sfreq"))
                    n_channels = int(vhdr_meta["n_channels"])
                    sample_bytes = int(vhdr_meta["sample_bytes"])
                    if paired_eeg is not None:
                        try:
                            eeg_size_bytes = int(os.path.getsize(paired_eeg))
                            n_samples = eeg_size_bytes // (sample_bytes * n_channels)
                            if sfreq and n_samples > 0:
                                duration_sec = round(float(n_samples) / float(sfreq), 6)
                        except OSError:
                            pass
                    if duration_sec is None:
                        dp = vhdr_meta.get("data_points")
                        if sfreq and dp:
                            duration_sec = round(float(dp) / float(sfreq), 6)
                else:
                    # Fallback to MNE only for unusual / ASCII / unrecognized .vhdr layouts.
                    raw_hdr = None
                    try:
                        mne = _get_mne()
                        raw_hdr = mne.io.read_raw_brainvision(path, preload=False, verbose="ERROR")
                        sfreq = _clean_sfreq(float(raw_hdr.info["sfreq"]))
                        n_channels = int(raw_hdr.info["nchan"])
                        if sfreq and getattr(raw_hdr, "n_times", 0) > 0:
                            duration_sec = round(float(raw_hdr.n_times) / float(sfreq), 6)
                        start_dt = _effective_meas_date(raw_hdr)
                    except Exception:
                        sfreq = _clean_sfreq(vhdr_meta.get("sfreq"))
                        if vhdr_meta.get("n_channels") is not None:
                            n_channels = int(vhdr_meta["n_channels"])
                        dp = vhdr_meta.get("data_points")
                        if sfreq and dp:
                            duration_sec = round(float(dp) / float(sfreq), 6)
                    finally:
                        if raw_hdr is not None and hasattr(raw_hdr, "close"):
                            try:
                                raw_hdr.close()
                            except Exception:
                                pass
                    if paired_eeg is not None and eeg_size_bytes is None:
                        try:
                            eeg_size_bytes = int(os.path.getsize(paired_eeg))
                        except OSError:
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
                    mne = _get_mne()
                    raw_hdr = mne.io.read_raw_eeglab(path, preload=False, verbose="ERROR")
                    sfreq = _clean_sfreq(float(raw_hdr.info["sfreq"]))
                    n_channels = int(raw_hdr.info["nchan"])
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
                    read_raw_eeg_fn = _get_read_raw_eeg()
                    raw_hdr = read_raw_eeg_fn(path, preload=False)
                    sfreq = _clean_sfreq(float(raw_hdr.info["sfreq"]))
                    n_channels = int(raw_hdr.info["nchan"])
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
                            mne = _get_mne()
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
        "n_channels": n_channels,
        "file_size_bytes": file_size_bytes,
        "eeg_size_bytes": eeg_size_bytes,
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


def _normalize_pair_stem(filename: str) -> str:
    """Strip common marker/BIDS modality suffixes to match companion files in a folder."""
    stem = get_recording_stem(filename).lower()
    while True:
        prev = stem
        stem = _PAIR_SUFFIX_RE.sub("", stem)
        stem = _BIDS_MODALITY_RE.sub("", stem)
        if stem == prev:
            break
    return stem


def _inherit_paired_start_times(
    entries_by_id: dict[str, dict[str, Any]],
    ordered_ids: list[str],
) -> None:
    """Inherit ``start_time_*`` for standalone marker files from paired EEG/BV files in the same folder."""
    by_folder: dict[str, list[dict[str, Any]]] = {}
    for fid in ordered_ids:
        entry = entries_by_id.get(fid)
        if entry is None or entry.get("start_time_sec") is None:
            continue
        folder_key = os.path.normcase(str(Path(entry["path"]).parent))
        by_folder.setdefault(folder_key, []).append(entry)

    for folder_entries in by_folder.values():
        folder_entries.sort(key=lambda e: 0 if e.get("kind") == "eeg" else 1)

    for fid in ordered_ids:
        entry = entries_by_id.get(fid)
        if entry is None or entry.get("start_time_sec") is not None:
            continue
        folder_key = os.path.normcase(str(Path(entry["path"]).parent))
        cands = by_folder.get(folder_key)
        if not cands:
            continue

        matched: dict[str, Any] | None = None

        # 1. Explicit DataFile= match (e.g., standalone .vmrk/.Markers referencing <recording>.eeg)
        data_file = str(entry.get("vmrk_data_file") or "").strip()
        if data_file:
            df_low = data_file.lower()
            df_stem = get_recording_stem(data_file).lower()
            for cand in cands:
                pe_name = str(cand.get("paired_eeg_name") or "").lower()
                if (pe_name and pe_name == df_low) or get_recording_stem(cand["filename"]).lower() == df_stem:
                    matched = cand
                    break

        # 2. Exact recording stem match
        if matched is None:
            raw_stem = get_recording_stem(entry["filename"]).lower()
            for cand in cands:
                if get_recording_stem(cand["filename"]).lower() == raw_stem:
                    matched = cand
                    break

        # 3. Normalized pair stem match (strips _events, _annotations, _eeg, _psg, etc.)
        entry_norm = _normalize_pair_stem(entry["filename"])
        if matched is None and entry_norm:
            for cand in cands:
                if _normalize_pair_stem(cand["filename"]) == entry_norm:
                    matched = cand
                    break

        # 4. Unambiguous prefix match (e.g., sub01_scoring.vmrk -> sub01.edf)
        if matched is None and entry_norm:
            prefix_hits: list[tuple[int, dict[str, Any]]] = []
            for cand in cands:
                cand_norm = _normalize_pair_stem(cand["filename"])
                if not cand_norm:
                    continue
                if any(entry_norm.startswith(cand_norm + sep) for sep in ("_", "-", ".")):
                    prefix_hits.append((len(cand_norm), cand))
            if prefix_hits:
                max_len = max(plen for plen, _ in prefix_hits)
                top = [cand for plen, cand in prefix_hits if plen == max_len]
                unique_secs = {cand.get("start_time_sec") for cand in top}
                if len(unique_secs) == 1:
                    matched = top[0]

        if matched is not None:
            entry["start_time_iso"] = matched.get("start_time_iso")
            entry["start_time_clock"] = matched.get("start_time_clock")
            entry["start_time_sec"] = matched.get("start_time_sec")


def scan_directory(
    root_dir: str | Path,
    *,
    progress_cb: Callable[[int, int, str], None] | None = None,
    discover_cb: Callable[[int, str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[dict[str, dict[str, Any]], list[str], dict[str, int], list[dict[str, str]]]:
    """Scan *root_dir* header-only with progress callbacks and cooperative cancellation.

    Returns:
        Tuple ``(entries_by_id, ordered_ids, label_counts, errors)``.
    """
    descriptors = discover_files(
        root_dir,
        cancel_event=cancel_event,
        discover_cb=discover_cb,
    )
    total = len(descriptors)
    entries_by_id: dict[str, dict[str, Any]] = {}
    ordered_ids: list[str] = []
    global_label_counts: dict[str, int] = {}
    errors: list[dict[str, str]] = []

    if progress_cb is not None and total > 0:
        progress_cb(0, total, Path(descriptors[0]["path"]).name)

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
            next_name = Path(descriptors[idx + 1]["path"]).name if (idx + 1) < total else entry["filename"]
            progress_cb(idx + 1, total, next_name)

    _inherit_paired_start_times(entries_by_id, ordered_ids)
    return entries_by_id, ordered_ids, global_label_counts, errors
