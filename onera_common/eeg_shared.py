"""Shared EEG/PSG reading, BrainVision/BIDS event parsing, channel typing, and stage helpers."""

from __future__ import annotations

import json
import math
import os
import re
from pathlib import Path
from typing import Any

# Must precede `import mne` to avoid Numba JIT startup overhead and packaging issues.
os.environ.setdefault("MNE_USE_NUMBA", "false")

import mne
import numpy as np
import pandas as pd

mne.set_log_level("ERROR")

SUPPORTED_EEG_EXTS = (".vhdr", ".edf", ".bdf", ".fif", ".set", ".gdf")
STAGE_ORDER = ["W", "N1", "N2", "N3", "REM"]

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


def get_recording_stem(filepath: str | Path) -> str:
    """Return filename stem, stripping compound ``.fif.gz`` extension when present."""
    name = Path(filepath).name
    if name.lower().endswith(".fif.gz"):
        return name[:-7]
    return Path(filepath).stem


def read_raw_eeg(filepath: str | Path, preload: bool = False):
    """Unified MNE raw reader across BrainVision, EDF/EDF+, BioSemi BDF, FIF, EEGLAB, and GDF.

    Notes:
        Uses ``infer_types=False`` on EDF/BDF so ``classify_sleep_channels``
        remains authoritative, ``allow_maxshield="yes"`` for Elekta/MEGIN FIF,
        and falls back to ``preload=True`` if lazy EEGLAB ``.set`` reading fails.
    """
    p = Path(filepath)
    low = p.name.lower()
    if low.endswith(".vhdr"):
        return mne.io.read_raw_brainvision(p, preload=preload, verbose="ERROR")
    if low.endswith(".edf"):
        return mne.io.read_raw_edf(p, infer_types=False, preload=preload, verbose="ERROR")
    if low.endswith(".bdf"):
        return mne.io.read_raw_bdf(p, infer_types=False, preload=preload, verbose="ERROR")
    if low.endswith((".fif", ".fif.gz")):
        return mne.io.read_raw_fif(p, allow_maxshield="yes", preload=preload, verbose="ERROR")
    if low.endswith(".set"):
        try:
            return mne.io.read_raw_eeglab(p, preload=preload, verbose="ERROR")
        except Exception:
            if not preload:
                return mne.io.read_raw_eeglab(p, preload=True, verbose="ERROR")
            raise
    if low.endswith(".gdf"):
        return mne.io.read_raw_gdf(p, preload=preload, verbose="ERROR")
    return mne.io.read_raw(p, preload=preload, verbose="ERROR")


def get_mixed_edf_record_len(raw: Any, picks: Any = None) -> int | None:
    """Return EDF/BDF/GDF record length (samples at max sfreq) for mixed-rate lazy reads.

    MNE resamples lower-rate EDF/BDF/GDF channels per ``get_data()`` call, so
    reading short unaligned slices can introduce boundary ringing. Returns ``None``
    when ``raw`` is already preloaded or all selected channels share ``max_samp``.
    """
    if getattr(raw, "preload", False):
        return None
    extras = getattr(raw, "_raw_extras", None)
    if not isinstance(extras, (list, tuple)) or not extras or not isinstance(extras[0], dict):
        return None
    ex = extras[0]
    if "n_samps" not in ex or "sel" not in ex:
        return None
    n_samps = np.asarray(ex["n_samps"], dtype=np.int64)
    orig_sel = np.asarray(ex["sel"], dtype=np.int64)
    if orig_sel.size == 0:
        return None
    max_samp = int(ex.get("max_samp") or int(np.max(n_samps[orig_sel])))
    if max_samp <= 0:
        return None

    n_chs = int(orig_sel.size)
    if picks is None:
        pick_idx = np.arange(n_chs, dtype=np.int64)
    elif isinstance(picks, str):
        ch_names = list(getattr(raw, "ch_names", []) or [])
        pick_idx = np.array([ch_names.index(picks)], dtype=np.int64) if picks in ch_names else np.empty(0, dtype=np.int64)
    else:
        ch_names = list(getattr(raw, "ch_names", []) or [])
        ch_to_idx = {c: i for i, c in enumerate(ch_names)}
        resolved: list[int] = []
        for p in picks:
            if isinstance(p, str):
                if p in ch_to_idx:
                    resolved.append(ch_to_idx[p])
            else:
                pi = int(p)
                if pi < 0:
                    pi += n_chs
                if 0 <= pi < n_chs:
                    resolved.append(pi)
        pick_idx = np.asarray(resolved, dtype=np.int64)

    if pick_idx.size == 0:
        return None
    sel_samps = n_samps[orig_sel[pick_idx]]
    return max_samp if bool(np.any(sel_samps != max_samp)) else None


def safe_get_raw_data(
    raw: Any,
    picks: Any = None,
    start: int = 0,
    stop: int | None = None,
    pad_sec: float = 10.0,
) -> np.ndarray:
    """Safely read a sample slice ``[start, stop)`` from an MNE ``Raw`` object.

    For mixed-rate lazy EDF/BDF/GDF files, pads outward by at least 2 data
    records (or ``pad_sec`` seconds, aligned to record boundaries) before slicing
    to eliminate per-chunk resampling edge artifacts.

    Args:
        raw: MNE ``Raw`` instance.
        picks: Channel selection accepted by ``raw.get_data``.
        start: 0-based inclusive start sample index.
        stop: 0-based exclusive stop sample index (defaults to ``raw.n_times``).
        pad_sec: Minimum padding duration (s) for mixed-rate EDF/BDF/GDF reads.

    Returns:
        Contiguous ``ndarray`` of shape ``(n_picked, max(0, stop - start))`` in
        MNE native units (Volts for EEG/EOG/EMG/ECG).
    """
    n_times = int(getattr(raw, "n_times", 0))
    s0 = max(0, int(start))
    s1 = n_times if stop is None else min(n_times, int(stop))
    if s0 >= s1:
        return raw.get_data(picks=picks, start=s0, stop=s0)

    buf_len = get_mixed_edf_record_len(raw, picks=picks)
    if buf_len is None:
        return raw.get_data(picks=picks, start=s0, stop=s1)

    sf = float(raw.info["sfreq"])
    pad_recs = max(2, int(math.ceil(max(1.0, float(pad_sec)) * sf / float(buf_len))))
    pad_samps = pad_recs * buf_len
    a0 = (max(0, s0 - pad_samps) // buf_len) * buf_len
    a1 = min(n_times, int(math.ceil(min(n_times, s1 + pad_samps) / float(buf_len))) * buf_len)
    blk = raw.get_data(picks=picks, start=a0, stop=a1)
    return np.ascontiguousarray(blk[:, (s0 - a0):(s1 - a0)])


def natural_sort_key(text: object) -> tuple:
    """Sort strings naturally with numeric segments ordered numerically."""
    return tuple(
        (0, int(tok), "") if tok.isdigit() else (1, 0, tok.lower())
        for tok in re.split(r"(\d+)", str(text))
        if tok
    )


def detect_vhdr_metadata(vhdr_path: str | Path) -> dict[str, object]:
    """Read ``SamplingInterval`` (µs -> Hz), ``MarkerFile``, and ``DataFile`` from a ``.vhdr`` file.

    Directory prefixes on ``DataFile`` are stripped to the basename; returns
    ``{"sfreq": None, "marker_file": None, "data_file": None}`` defaults on miss.
    """
    meta: dict[str, object] = {"sfreq": None, "marker_file": None, "data_file": None}
    try:
        with open(vhdr_path, "r", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                ls = line.strip()
                low = ls.lower()
                if low.startswith("samplinginterval="):
                    val = float(ls.split("=", 1)[1].strip())
                    if val > 0:
                        sf_val = 1_000_000.0 / val
                        meta["sfreq"] = int(round(sf_val)) if abs(sf_val - round(sf_val)) < 1e-6 else float(sf_val)
                elif low.startswith("markerfile="):
                    meta["marker_file"] = ls.split("=", 1)[1].strip()
                elif low.startswith("datafile="):
                    df_val = ls.split("=", 1)[1].strip()
                    if df_val:
                        meta["data_file"] = re.split(r"[/\\]", df_val)[-1].strip()
    except Exception:
        pass
    return meta


def read_brainvision_markers(filepath: str | Path) -> pd.DataFrame:
    """Parse a BrainVision ``.vmrk`` or ``.Markers`` file into a sorted DataFrame.

    Returns:
        DataFrame with columns ``["Type", "Description", "Position", "Length", "Channel", "Date"]``
        where ``Position`` (1-indexed sample) and ``Length`` (samples, default 1)
        are numeric and rows are stably sorted by ``Position``.
    """
    rows: list[list[str]] = []
    with open(filepath, "r", encoding="utf-8", errors="ignore") as fh:
        for line in fh:
            line_s = line.strip()
            if not line_s or line_s.startswith(";") or line_s.startswith("["):
                continue
            if line_s.startswith(("Sampling rate", "Brain Vision", "DataFile", "MarkerFile", "Codepage", "Type")):
                continue
            date_field = ""
            if re.match(r"^Mk\d+=", line_s):
                line_s = line_s.split("=", 1)[1]
            parts = [p.strip() for p in line_s.split(",")]
            if len(parts) >= 5:
                parts[0] = parts[0].replace(r"\1", ",")
                parts[1] = parts[1].replace(r"\1", ",")
                if len(parts) >= 6:
                    date_field = parts[5]
                rows.append(parts[:5] + [date_field])

    cols = ["Type", "Description", "Position", "Length", "Channel", "Date"]
    df = pd.DataFrame(rows, columns=cols)
    if df.empty:
        return df
    df["Position"] = pd.to_numeric(df["Position"], errors="coerce")
    df["Length"] = pd.to_numeric(df["Length"], errors="coerce").fillna(1)
    df["Type"] = df["Type"].astype(str).str.strip()
    df["Description"] = df["Description"].astype(str).str.strip()
    df["Channel"] = df["Channel"].astype(str).str.strip()
    return df.dropna(subset=["Position"]).sort_values("Position", kind="stable").reset_index(drop=True)


def extract_recording_events(eeg_path: str | Path, raw_hdr, sfreq: float) -> tuple[pd.DataFrame, Path | None]:
    """Extract recording events into a unified BrainVision-style DataFrame.

    For ``.vhdr`` recordings, resolves and parses the companion ``.vmrk`` file.
    For other formats, merges embedded MNE annotations (shifted relative to
    ``raw_hdr.first_time``) with an adjacent BIDS ``*_events.tsv`` file if
    present, converting ``onset``/``duration`` (s) to 1-indexed samples using
    ``sfreq`` (Hz) and deduplicating by ``(Position, Description)``.

    Returns:
        Tuple ``(events_df, source_path_or_None)``.
    """
    p = Path(eeg_path)
    sf = float(sfreq) if sfreq and float(sfreq) > 0 else float(raw_hdr.info["sfreq"])
    if p.suffix.lower() == ".vhdr":
        vhdr_meta = detect_vhdr_metadata(p)
        vmrk_path = None
        vmrk_cands: list[Path] = []
        if vhdr_meta.get("marker_file"):
            mf = str(vhdr_meta["marker_file"])
            vmrk_cands.append(p.parent / mf)
            vmrk_cands.append(p.parent / Path(re.split(r"[/\\]", mf)[-1]))
        vmrk_cands.append(p.with_suffix(".vmrk"))
        for vc in vmrk_cands:
            if vc.exists() and vc.is_file():
                vmrk_path = vc
                break
        if vmrk_path is None and p.parent.exists():
            stem_low = p.stem.lower()
            for f in sorted(p.parent.iterdir()):
                if f.is_file() and f.suffix.lower() == ".vmrk" and f.stem.lower() == stem_low:
                    vmrk_path = f
                    break
        if vmrk_path is not None and vmrk_path.exists():
            return read_brainvision_markers(vmrk_path), vmrk_path
        return pd.DataFrame(columns=["Type", "Description", "Position", "Length", "Channel", "Date"]), None

    rows: list[list[object]] = []
    seen: set[tuple[int, str]] = set()

    def _add_row(rtype: str, desc: str, pos: float, length: float, chan: str = "All") -> None:
        d = str(desc or "").strip()
        if not d:
            return
        ip = max(1, int(round(pos)))
        il = max(1, int(round(length)))
        k = (ip, d)
        if k in seen:
            return
        seen.add(k)
        rows.append([str(rtype), d, ip, il, str(chan or "All"), ""])

    first_time = float(getattr(raw_hdr, "first_time", 0.0) or 0.0)
    for ann in (getattr(raw_hdr, "annotations", None) or []):
        desc = str(ann.get("description", "")).strip()
        if not desc:
            continue
        raw_onset = float(ann.get("onset", 0.0) or 0.0)
        dur = float(ann.get("duration", 0.0) or 0.0)
        onset = raw_onset - first_time
        if onset < 0.0:
            if onset + dur <= 0.0:
                continue
            dur = onset + dur
            onset = 0.0
        pos = max(1, int(round(onset * sf)) + 1)
        length = max(1, int(round(dur * sf)))
        rtype = "Sleep Stage" if desc.lower().startswith("sleep stage") else "Annotation"
        chs = ann.get("ch_names") or ()
        ch_str = ";".join(str(c) for c in chs) if chs else "All"
        _add_row(rtype, desc, pos, length, ch_str)

    events_source = None
    rec_stem = get_recording_stem(p)
    bids_base = re.sub(r"_(eeg|ieeg|meg|psg)$", "", rec_stem, flags=re.IGNORECASE)
    tsv_cands: list[Path] = []
    for cand_name in (f"{bids_base}_events.tsv", f"{rec_stem}_events.tsv"):
        cp = p.parent / cand_name
        if cp not in tsv_cands:
            tsv_cands.append(cp)
    for tp in tsv_cands:
        if tp.is_file():
            events_source = tp
            try:
                tdf = pd.read_csv(tp, sep="\t", dtype=str, keep_default_na=False)
                tcols = {str(c).strip().lower(): c for c in tdf.columns}
                on_c = tcols.get("onset")
                dur_c = tcols.get("duration")
                desc_c = tcols.get("trial_type") or tcols.get("description") or tcols.get("value")
                stat_c = tcols.get("status")
                if on_c and desc_c:
                    for _, tr in tdf.iterrows():
                        dval = str(tr.get(desc_c, "")).strip()
                        if not dval or dval.lower() == "n/a":
                            continue
                        try:
                            ons = float(str(tr.get(on_c, "0")).strip())
                        except Exception:
                            continue
                        try:
                            durs = float(str(tr.get(dur_c, "0")).strip()) if dur_c else 0.0
                        except Exception:
                            durs = 0.0
                        st_val = str(tr.get(stat_c, "")).strip().lower() if stat_c else ""
                        is_stage_row = (
                            dval.lower().startswith("sleep stage")
                            or st_val in (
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
                            )
                            or st_val.startswith(("manual:", "auto:", "override:", "resolved:"))
                            or (bool(stat_c) and st_val not in ("", "n/a", "event") and parse_stage_and_ma(dval)[0] is not None)
                        )
                        rtype = "Sleep Stage" if is_stage_row else "Event"
                        pos = max(1, int(round(ons * sf)) + 1)
                        length = max(1, int(round(durs * sf)))
                        _add_row(rtype, dval, pos, length, "All")
            except Exception:
                pass
            break

    cols = ["Type", "Description", "Position", "Length", "Channel", "Date"]
    out_df = pd.DataFrame(rows, columns=cols)
    if out_df.empty:
        return out_df, events_source
    out_df["Position"] = pd.to_numeric(out_df["Position"], errors="coerce")
    out_df["Length"] = pd.to_numeric(out_df["Length"], errors="coerce").fillna(1)
    return out_df.dropna(subset=["Position"]).sort_values("Position", kind="stable").reset_index(drop=True), events_source


def classify_sleep_channels(ch_names: list[str], ref_chs: list[str] | None = None) -> dict[str, str]:
    """Classify PSG channel names into MNE types (``eeg``, ``eog``, ``emg``, ``ecg``, ``resp``, ``misc``).

    Strips leading ``EEG `` prefixes when detecting mastoid references
    (``M1/M2/A1/A2/TP9/TP10``) and checks patterns in priority order
    ``ref/mastoid -> emg -> eog -> ecg -> resp -> misc -> eeg``.
    """
    ref_set = set(ref_chs or [])
    ch_types: dict[str, str] = {}
    for ch in ch_names:
        up = ch.upper().strip()
        up_bare = re.sub(r"^EEG\s+", "", up).strip()
        if ch in ref_set or up_bare in {"M1", "M2", "A1", "A2", "TP9", "TP10"}:
            ch_types[ch] = "misc"
        elif any(k in up for k in ("EMG", "CHIN", "SUBMENT", "MENTALIS", "TIB", "LEG")):
            # Check EMG before EOG so names like 'EMG_eye' stay typed as EMG rather than EOG
            ch_types[ch] = "emg"
        elif any(k in up for k in ("EOG", "LOC", "ROC", "HEOG", "VEOG")) or bool(
            re.search(r"(?:^|[\s_\-])E[12](?:$|[\s_\-])", up)
        ):
            ch_types[ch] = "eog"
        elif any(k in up for k in ("ECG", "EKG", "HEART", "PULSE")):
            ch_types[ch] = "ecg"
        elif any(
            k in up
            for k in (
                "RESP",
                "FLOW",
                "AIRFLOW",
                "NASAL",
                "ORAL",
                "THERM",
                "THOR",
                "ABDO",
                "BELT",
                "EFFORT",
                "CHEST",
                "PNEUMO",
            )
        ):
            ch_types[ch] = "resp"
        elif any(
            k in up
            for k in (
                "SNORE",
                "MIC",
                "SOUND",
                "SPO2",
                "SAO2",
                "OXIM",
                "PLETH",
                "POS",
                "BODY",
                "TEMP",
                "RECTAL",
                "EVENT",
                "MARKER",
                "STATUS",
                "STIM",
                "TRIG",
                "SCR",
                "EDA",
                "GSR",
                "PPG",
                "LIGHT",
                "BATT",
                "ACC",
                "GYRO",
                "CPAP",
                "PRESS",
            )
        ):
            ch_types[ch] = "misc"
        else:
            ch_types[ch] = "eeg"
    return ch_types


def format_hms(total_seconds: float) -> str:
    """Format elapsed ``total_seconds`` (s, clamped ``>= 0`` and rounded) into ``HH:MM:SS``."""
    sec = max(0, int(round(float(total_seconds))))
    return f"{sec // 3600:02d}:{(sec % 3600) // 60:02d}:{sec % 60:02d}"


def normalize_stage(label: object) -> str:
    """Normalize raw stage labels (mapping ``WAKE->W`` and ``R->REM``) to uppercase codes."""
    s = str(label).strip().upper()
    if s in ("WAKE", "W"):
        return "W"
    if s in ("R", "REM"):
        return "REM"
    return s


def parse_stage_and_ma(token: object) -> tuple[str | None, bool]:
    """Parse a stage label with optional ``Sleep stage`` prefix and ``+MA`` suffix.

    Returns:
        Tuple ``(canonical_stage_or_None, has_ma)`` mapped via ``_STAGE_ALIASES``.
    """
    s = str(token or "").strip()
    s = re.sub(r"^Sleep\s*stage\s*[:\s]+", "", s, flags=re.IGNORECASE).strip()
    has_ma = bool(re.search(r"\s*\+\s*MA\s*$", s, re.IGNORECASE))
    if has_ma:
        s = re.sub(r"\s*\+\s*MA\s*$", "", s, flags=re.IGNORECASE).strip()
    canon = _STAGE_ALIASES.get(s.upper())
    return canon, has_ma


# Backwards-compatibility alias imported by onera_scorer and onera_preawakening.
_parse_stage_and_ma = parse_stage_and_ma


def parse_onera_session_json(raw_bytes: bytes, n_epochs: int) -> dict[str, object]:
    """Parse an Onera ``.onera.json`` companion session file (UTF-8 BOM tolerant).

    Normalizes ``manual_edits``, ``ma_flags``, and ``final_stages`` against
    0-based ``[0, n_epochs)`` bounds, ignoring out-of-range indices with a
    warning and padding/truncating ``final_stages`` to ``n_epochs`` with ``"UNS"``.

    Returns:
        Dict with keys ``manual_edits``, ``ma_flags``, ``final_stages``,
        ``yasa_config``, ``scoring_mode``, ``stem``, ``n_epochs``, ``warning``.

    Raises:
        ValueError: If JSON decoding fails or required session keys are absent.
    """
    text = bytes(raw_bytes).decode("utf-8", errors="ignore").lstrip("\ufeff")
    try:
        data = json.loads(text)
    except Exception as exc:
        raise ValueError(f"Invalid .onera.json session file: {exc}")
    if not isinstance(data, dict) or ("manual_edits" not in data and "final_stages" not in data):
        raise ValueError("Invalid .onera.json session file.")

    n_ep = int(n_epochs)
    out_of_range = 0
    manual_edits: dict[int, str] = {}
    for k, v in dict(data.get("manual_edits") or {}).items():
        try:
            idx = int(k)
        except Exception:
            continue
        canon = _STAGE_ALIASES.get(str(v or "").strip().upper())
        if canon is None:
            continue
        if 0 <= idx < n_ep:
            manual_edits[idx] = canon
        else:
            out_of_range += 1

    ma_flags: set[int] = set()
    for mi in list(data.get("ma_flags") or []):
        try:
            idx = int(mi)
        except Exception:
            continue
        if 0 <= idx < n_ep:
            ma_flags.add(idx)
        else:
            out_of_range += 1

    raw_finals = data.get("final_stages")
    final_stages: list[str] | None = None
    if isinstance(raw_finals, list):
        norm_finals = [
            _STAGE_ALIASES.get(str(s or "").strip().upper(), "UNS")
            for s in raw_finals[:n_ep]
        ]
        if len(norm_finals) < n_ep:
            norm_finals.extend(["UNS"] * (n_ep - len(norm_finals)))
        final_stages = norm_finals

    saved_n_raw = data.get("n_epochs")
    saved_n = int(saved_n_raw) if isinstance(saved_n_raw, (int, float)) else n_ep
    warns: list[str] = []
    if out_of_range > 0 or saved_n > n_ep:
        warns.append(f"Saved session had {saved_n} epochs vs {n_ep} in recording; extra indices ignored")

    return {
        "manual_edits": manual_edits,
        "ma_flags": ma_flags,
        "final_stages": final_stages,
        "yasa_config": dict(data.get("yasa_config") or {}),
        "scoring_mode": str(data.get("scoring_mode") or "auto"),
        "stem": str(data.get("stem") or ""),
        "n_epochs": saved_n,
        "warning": "; ".join(warns),
    }
