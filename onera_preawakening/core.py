"""Shared constants, JSON serialization, frequency-band filtering, scalp mapping, and path utilities.

Frequency-band bounds in ``CLINICAL_BANDS`` and ``STANDARD_BANDS`` are expressed in Hz
(note ``CLINICAL_BANDS`` intentionally overlaps Alpha 8–12 Hz and Slow spindles 11–13 Hz).
Right-first ordering ``(right_ch, left_ch)`` in ``_CANONICAL_LR_PAIRS`` and ``detect_lr_pairs``
matches the hemispheric asymmetry convention ``ln(R) - ln(L)``.
"""

from __future__ import annotations

import math
import os
import re
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from onera_common.paths import normalize_user_path as _common_normalize_user_path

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

# Right-first (Right, Left) order matches ln(R) - ln(L) asymmetry and covers both
# classical 10-20 (T4/T3, T6/T5) and modified combinatorial 10-10 (T8/T7, P8/P7) labels.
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


def normalize_user_path(raw_str: str | None, fallback: str = ".") -> Path:
    """Strip quotes, expand ``~``, and resolve relative paths against CWD or repo root.

    Args:
        raw_str: Raw path string entered by the user, or ``None``.
        fallback: Default path used when ``raw_str`` is ``None`` or blank.

    Returns:
        Resolved ``Path`` object delegated via ``onera_common.paths.normalize_user_path``.
    """
    return _common_normalize_user_path(raw_str, fallback=fallback, resolve_relative=True)


def sanitize_json_value(val: Any) -> Any:
    """Recursively convert values into strict RFC-8259 JSON primitives.

    Non-finite floats (``NaN``, ``+/-inf``) and ``pd.isna`` scalars become ``None``;
    NumPy scalars become Python ``bool``/``int``/``float``; tuples and ``ndarray``s
    become lists; dictionary keys are coerced with ``str``; unknown objects fall back
    to ``str(val)``.
    """
    if val is None:
        return None
    # Check bool before int because Python `bool` is a subclass of `int`.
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
    # Evaluate pd.isna after array/container checks because array-likes return a boolean array.
    if pd.isna(val):
        return None
    return str(val)


def df_to_records(df: pd.DataFrame) -> dict[str, Any]:
    """Serialize a DataFrame into ``{"columns": list[str], "rows": list[dict]}``.

    Tolerates ``None`` or empty DataFrames and sanitizes every cell for strict JSON.
    """
    if df is None or df.empty:
        cols = list(df.columns) if df is not None else []
        return {"columns": [str(c) for c in cols], "rows": []}
    cols = [str(c) for c in df.columns]
    rows: list[dict[str, Any]] = []
    for rec in df.to_dict(orient="records"):
        rows.append({str(k): sanitize_json_value(v) for k, v in rec.items()})
    return {"columns": cols, "rows": rows}


def get_worker_count() -> int:
    """Return thread-pool worker count, capped at 8 to avoid SciPy/FFT oversubscription."""
    return min(os.cpu_count() or 4, 8)


def filter_valid_bands(
    bands: list[tuple[float, float, str]],
    freqs: np.ndarray | Any,
) -> list[tuple[float, float, str]]:
    """Retain bands spanning at least 2 inclusive PSD frequency bins.

    Args:
        bands: Sequence of ``(f_lo, f_hi, name)`` intervals in Hz.
        freqs: 1D array of PSD bin center frequencies in Hz.

    Returns:
        Filtered ``(f_lo, f_hi, name)`` tuples valid for ``yasa.bandpower_from_psd``
        integration (empty if ``freqs`` is ``None`` or has fewer than 2 bins).
    """
    if not bands or freqs is None:
        return []
    f_arr = np.asarray(freqs, dtype=np.float64)
    if f_arr.size < 2:
        return []
    return [
        (float(f_lo), float(f_hi), name)
        for f_lo, f_hi, name in bands
        if int(np.sum((f_arr >= float(f_lo)) & (f_arr <= float(f_hi)))) >= 2
    ]


def resolve_selected_bands(band_preset: str, h_freq: float | None) -> list[tuple[float, float, str]]:
    """Select preset bands clipped to ``h_freq`` Hz (defaulting to 45.0 Hz when falsy).

    Does not verify PSD bin counts; pair with :func:`filter_valid_bands` once
    frequency bins are known.
    """
    max_allowed = float(h_freq) if h_freq else 45.0
    raw_bands = CLINICAL_BANDS if "Clinical" in str(band_preset) else STANDARD_BANDS
    return [
        (f_lo, min(f_hi, max_allowed), name)
        for f_lo, f_hi, name in raw_bands
        if f_lo < max_allowed
    ]


def classify_eeg_region(ch_name: str) -> str:
    """Map stripped, case-insensitive 10-20/10-10 EEG names to coarse scalp regions.

    Returns one of ``"Frontal"``, ``"Central"``, ``"Temporal"``, ``"Parietal"``,
    ``"Occipital"``, or ``"Other"``.
    """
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
    """Derive ``(participant, night_or_condition)`` from BIDS entities or path heuristics.

    Checks BIDS ``sub-``/``ses-``/``task-`` tokens first (defaulting night to
    ``"Session 1"`` when absent), then falls back to parent directory and cleaned
    filename tokens (defaulting night to ``"—"``).
    """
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

    raw_ref = str(label or recording_key or "Recording").replace("\\", "/").strip("/")
    parts = [p for p in raw_ref.split("/") if p and p != "."]
    last_part = parts[-1] if parts else "Recording"
    stem = re.sub(
        r"(?:\.fif\.gz|\.onera\.json|\.(?:vhdr|vmrk|markers|edf|bdf|fif|set|gdf|csv|tsv|txt|json))$",
        "",
        last_part,
        flags=re.IGNORECASE,
    )
    tokens = [t for t in re.split(r"[_\-\s]+", stem) if t]
    drop_tail = {"scored", "scoring", "events", "annotations", "hypnogram", "eeg", "psg", "markers"}
    while len(tokens) > 1 and tokens[-1].lower() in drop_tail:
        tokens.pop()

    if len(parts) >= 2:
        generic_dirs = {"eeg", "psg", "raw", "data", "markers", "scoring", "scored", "recordings", "sessions", "files"}
        parent_dir = ""
        for p_seg in reversed(parts[:-1]):
            if p_seg.lower() not in generic_dirs:
                parent_dir = p_seg
                break
        if parent_dir:
            is_subj_dir = bool(re.match(r"^(?:p|s|sub|subj|part|participant|id|vp|ds)\s*[-_]?\s*\d+$", parent_dir, flags=re.IGNORECASE))
            is_night_tok = bool(tokens) and bool(
                re.match(r"^(?:night|ses|session|day|visit|cond|condition|baseline|adapt|adaptation|exp|rec|nap|sleep)\b", tokens[0], flags=re.IGNORECASE)
            )
            same_as_parent = bool(tokens) and (tokens[0].lower() == parent_dir.lower())
            if len(tokens) <= 1 or same_as_parent or is_subj_dir or is_night_tok:
                rem_tokens = tokens[1:] if same_as_parent else tokens
                night_str = " ".join(rem_tokens) if rem_tokens else "—"
                return parent_dir, night_str

    if len(tokens) >= 2:
        return tokens[0], " ".join(tokens[1:])
    return (stem or str(recording_key) or "Recording"), "—"


def detect_lr_pairs(ch_names: list[str]) -> list[tuple[str, str, str]]:
    """Detect homologous ``(f"{right}/{left}", right_ch, left_ch)`` EEG pairs.

    Matches canonical 10-20/10-10 pairs first, then remaining unmatched odd(L)/even(R)
    numeric pairs, preserving original casing and using each channel at most once.
    """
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


# Backward-compatible private alias imported by extended_analysis and analysis.py.
_detect_lr_pairs = detect_lr_pairs


def build_backward_bin_edges(
    dur_min: float,
    bin_w_min: float,
    min_edge_min: float = 1.0 / 60.0,
) -> list[float]:
    """Build backward-anchored bin edges over ``[-dur_min, 0.0]`` min.

    Anchors bins backward from awakening (``0.0``) by ``bin_w_min`` and absorbs
    negligible leading residuals (width ``< min(min_edge_min, 0.5 * bin_w_min)``,
    default ``1.0 s``) into the first full bin so 1-sample / float remainders
    cannot create phantom zero-width boundary bins (e.g. ``[-10.0, -10.0]``).
    """
    n_bins = max(1, int(math.ceil(dur_min / bin_w_min - 1e-9)))
    bin_edges = [max(-dur_min, -i * bin_w_min) for i in range(n_bins, -1, -1)]
    bin_edges[0] = -dur_min
    bin_edges[-1] = 0.0
    edge_tol = min(float(min_edge_min), 0.5 * bin_w_min)
    if len(bin_edges) > 2 and (bin_edges[1] - bin_edges[0]) < edge_tol:
        bin_edges.pop(1)
    return bin_edges
