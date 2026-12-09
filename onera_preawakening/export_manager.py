"""Unified CSV, ZIP, multi-sheet ``.xlsx``, and wide single-sheet ``.xlsx`` export packaging.

Conventions & invariants:
- ``package_multi_table_export`` normalizes ``fmt`` to ``"xlsx"``, ``"xlsx_wide"``, or
  ``"csv"``; multi-sheet ``"csv"`` (``len(sheets_items) > 1``) automatically packages
  UTF-8-SIG CSVs into a ``ZIP_DEFLATED`` ``.zip`` archive.
- ``package_single_table_export`` treats ``"xlsx_wide"`` as an alias for single-sheet ``"xlsx"``.
- CSV outputs use UTF-8 with BOM (``utf-8-sig``) so Excel renders Unicode symbols cleanly.
- :func:`finalize_export_output` switches return type based on ``save_dir``: ``dict`` when
  writing to disk vs ``(raw_bytes, clean_name, media_type)`` when ``save_dir is None``.
"""

from __future__ import annotations

import io
from pathlib import Path
import re
from typing import Any
import zipfile

import numpy as np
import pandas as pd

from onera_common.path_safety import atomic_write_bytes, check_dir_writable
from .core import normalize_user_path
from .wide_export import build_single_sheet_wide_xlsx_bytes, build_wide_awakening_table
from .xlsx_writer import build_multisheet_xlsx_bytes, build_xlsx_bytes


def sanitize_df_for_csv(df: pd.DataFrame) -> pd.DataFrame:
    """Return a copy replacing non-finite ``+/-inf`` floats with ``NaN`` (passthrough if ``None``/empty)."""
    if df is None or df.empty:
        return df
    out = df.copy()
    num_cols = out.select_dtypes(include=[np.number]).columns
    if len(num_cols) > 0:
        out[num_cols] = out[num_cols].replace([np.inf, -np.inf], np.nan)
    # Scan object columns separately because mixed-type columns can hold raw float inf missed above.
    obj_cols = out.select_dtypes(include=["object"]).columns
    for col in obj_cols:
        out[col] = out[col].map(
            lambda v: np.nan if (isinstance(v, (float, np.floating)) and not np.isfinite(float(v))) else v
        )
    return out

# Canonical ordered key -> Excel tab / UI label mapping (12 single-session groups; 13 study sheets).
BATCH_GROUP_LABELS: dict[str, str] = {
    "macro": "Whole-Night Macro",
    "stages": "Pre-Awakening Stages",
    "bandpower": "Spectral Bandpower",
    "aperiodic": "Aperiodic 1-f",
    "trajectory": "Time Trajectory",
    "micro": "Spindles & SO",
    "coupling": "SO-Spindle Coupling & +MA",
    "rem": "REM Density & Phasic-Tonic",
    "complexity": "Signal Complexity & Entropy",
    "asymmetry": "Asymmetry & Hot Zone",
    "connectivity": "Hot Zone & dwPLI² Connectivity",
    "physiology": "Autonomic Physiology",
}

STUDY_SHEET_LABELS: dict[str, str] = {
    "qc": "QC & Overrides Summary",
    **BATCH_GROUP_LABELS,
}


def resolve_multi_table_export_filename(
    fmt: str,
    n_sheets: int,
    safe_stem: str,
    summary_suffix: str,
    wide_suffix: str,
    filename: str | None = None,
) -> tuple[str, str]:
    """Resolve final sanitized filename and normalized format for a multi-table export."""
    fmt_raw = str(fmt or "csv").strip().lower()
    fmt_norm = fmt_raw if fmt_raw in ("xlsx", "xlsx_wide") else "csv"
    if fmt_norm == "xlsx_wide":
        ext = ".xlsx"
        base_default = f"{safe_stem}_{wide_suffix}.xlsx"
    elif fmt_norm == "xlsx":
        ext = ".xlsx"
        base_default = f"{safe_stem}_{summary_suffix}.xlsx"
    elif int(n_sheets) == 1:
        ext = ".csv"
        base_default = f"{safe_stem}_{summary_suffix}.csv"
    else:
        ext = ".zip"
        base_default = f"{safe_stem}_{summary_suffix}.zip"
    clean_name = Path(str(filename or base_default).strip() or base_default).name
    stem = Path(clean_name).stem or Path(base_default).stem
    return f"{stem}{ext}", fmt_norm


def resolve_single_table_export_filename(
    fmt: str,
    default_fname: str,
    filename: str | None = None,
) -> tuple[str, str]:
    """Resolve final sanitized filename and normalized format for a single-table export."""
    fmt_raw = str(fmt or "csv").strip().lower()
    fmt_norm = fmt_raw if fmt_raw in ("xlsx", "xlsx_wide") else "csv"
    ext = ".xlsx" if fmt_norm in ("xlsx", "xlsx_wide") else ".csv"
    base_default = str(Path(default_fname).with_suffix(ext))
    clean_name = Path(str(filename or base_default).strip() or base_default).name
    stem = Path(clean_name).stem or Path(base_default).stem
    return f"{stem}{ext}", fmt_norm


def package_multi_table_export(
    sheets_items: list[tuple[str, str, pd.DataFrame]],
    *,
    fmt: str,
    safe_stem: str,
    summary_suffix: str,
    wide_suffix: str,
    wide_sheet_name: str,
    is_study: bool = False,
    highlight_flagged: bool = False,
    wide_scope: str = "summary",
    wide_sheets_map: dict[str, pd.DataFrame] | None = None,
    selected_groups: list[str] | None = None,
    filename: str | None = None,
) -> tuple[bytes, str, str, int]:
    """Serialize multi-table batch or study outputs into CSV, ZIP-of-CSVs, XLSX, or wide XLSX.

    Args:
        sheets_items: Ordered list of ``(key, sheet_label, df)`` triples.
        fmt: ``"csv"``, ``"xlsx"``, or ``"xlsx_wide"`` (unrecognized formats fall back to CSV).
        wide_scope: ``"summary"`` or ``"all_channels"`` for ``xlsx_wide``.
        wide_sheets_map: Optional override mapping (e.g., to inject ``"qc"`` for row-flagging
            without exporting it as a group); defaults to ``sheets_items``.
        selected_groups: Group keys included in ``xlsx_wide`` columns.
        filename: Optional filename override (directory stripped, extension forced).

    Raises:
        ValueError: When ``fmt == "xlsx_wide"`` produces zero awakening rows.

    Returns:
        4-tuple ``(raw_bytes, clean_filename, media_type, n_rows)``.
    """
    clean_name, fmt_norm = resolve_multi_table_export_filename(
        fmt,
        len(sheets_items),
        safe_stem,
        summary_suffix,
        wide_suffix,
        filename=filename,
    )
    media_type = (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        if fmt_norm in ("xlsx", "xlsx_wide")
        else "text/csv; charset=utf-8"
    )

    if fmt_norm == "xlsx_wide":
        # Allow callers to supply wide_sheets_map independently (e.g., passing "qc" only for flagging).
        s_map = wide_sheets_map if wide_sheets_map is not None else {k: df for k, _, df in sheets_items}
        grp_list = selected_groups if selected_groups is not None else [k for k, _, _ in sheets_items]
        wide_df, sections, flagged_rows = build_wide_awakening_table(
            sheets_map=s_map,
            selected_groups=grp_list,
            wide_scope=wide_scope,
            is_study=is_study,
        )
        if wide_df.empty:
            raise ValueError("No awakening rows available for single-sheet wide export.")
        raw_bytes = build_single_sheet_wide_xlsx_bytes(
            wide_df,
            sections=sections,
            flagged_rows=flagged_rows,
            sheet_name=wide_sheet_name,
        )
        n_rows = int(len(wide_df))
    elif fmt_norm == "xlsx":
        raw_bytes = build_multisheet_xlsx_bytes(
            [(lbl, df) for _, lbl, df in sheets_items],
            highlight_flagged=highlight_flagged,
        )
        n_rows = sum(int(len(df)) for _, _, df in sheets_items)
    elif len(sheets_items) == 1:
        # Encode with UTF-8-SIG BOM so Excel renders Unicode symbols (uV^2, dwPLI^2) cleanly.
        raw_bytes = sanitize_df_for_csv(sheets_items[0][2]).to_csv(index=False).encode("utf-8-sig")
        n_rows = sum(int(len(df)) for _, _, df in sheets_items)
    else:
        media_type = "application/zip"
        zbuf = io.BytesIO()
        with zipfile.ZipFile(zbuf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for _, lbl, df in sheets_items:
                safe_lbl = re.sub(r"[^A-Za-z0-9._\-]+", "_", lbl)
                zf.writestr(
                    f"{safe_stem}_{safe_lbl}.csv",
                    sanitize_df_for_csv(df).to_csv(index=False).encode("utf-8-sig"),
                )
        raw_bytes = zbuf.getvalue()
        n_rows = sum(int(len(df)) for _, _, df in sheets_items)

    return raw_bytes, clean_name, media_type, n_rows


def package_single_table_export(
    df: pd.DataFrame,
    table_name: str,
    default_fname: str,
    *,
    fmt: str,
    filename: str | None = None,
) -> tuple[bytes, str, str, int]:
    """Serialize a single DataFrame into UTF-8-SIG CSV or single-sheet ``.xlsx`` bytes.

    Treats ``"xlsx_wide"`` as an alias for single-sheet ``"xlsx"``. Returns 4-tuple
    ``(raw_bytes, clean_filename, media_type, n_rows)``.
    """
    clean_name, fmt_norm = resolve_single_table_export_filename(fmt, default_fname, filename=filename)
    media_type = (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        if fmt_norm in ("xlsx", "xlsx_wide")
        else "text/csv; charset=utf-8"
    )
    if fmt_norm in ("xlsx", "xlsx_wide"):
        raw_bytes = build_xlsx_bytes(df, sheet_name=str(table_name or "Onera"))
    else:
        raw_bytes = sanitize_df_for_csv(df).to_csv(index=False).encode("utf-8-sig")
    return raw_bytes, clean_name, media_type, int(len(df))


def finalize_export_output(
    raw_bytes: bytes,
    clean_name: str,
    media_type: str,
    n_rows: int,
    save_dir: str | None = None,
) -> tuple[bytes, str, str] | dict[str, Any]:
    """Write ``raw_bytes`` to disk when ``save_dir`` is provided, else return download 3-tuple."""
    if save_dir is not None:
        out_dir = normalize_user_path(save_dir, fallback=".")
        writable, write_err = check_dir_writable(out_dir, create=True)
        if not writable:
            raise PermissionError(write_err or f"Output folder is not writable: {out_dir}")
        target_path = out_dir / clean_name
        atomic_write_bytes(target_path, raw_bytes)
        return {
            "target_path": str(target_path),
            "filename": clean_name,
            "n_rows": n_rows,
        }
    return raw_bytes, clean_name, media_type
