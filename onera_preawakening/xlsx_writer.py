"""Dependency-free OOXML ``.xlsx`` writer for multi-sheet and wide single-sheet workbooks.

Writes strings with ``t="inlineStr"`` (stripping illegal XML 1.0 control characters),
native numeric ``<v>`` cells (floats rounded to 8 decimals), and styled empty ``<c/>``
elements so shading and borders stay contiguous. Multi-sheet workbooks freeze ``A2``;
wide workbooks freeze ``C3`` with pastel Row-1 merged banners and Row-2 headers.
"""

from __future__ import annotations

import io
import math
import re
import zipfile
from typing import Any
from xml.sax.saxutils import escape as xml_escape

import numpy as np
import pandas as pd

_XML_ILLEGAL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def _xml_text_escape(val: object) -> str:
    """Strip illegal XML 1.0 control characters and escape text content."""
    s = _XML_ILLEGAL_RE.sub("", str(val))
    return xml_escape(s)


def _xml_attr_escape(val: object) -> str:
    """Strip illegal XML 1.0 control characters and escape XML attribute content (including quotes)."""
    s = _XML_ILLEGAL_RE.sub("", str(val))
    return xml_escape(s, {'"': "&quot;", "'": "&apos;"})


_PASTEL_SECTION_FILLS: list[str] = [
    "FFE8EEF5",  # Soft Slate Blue
    "FFE8F3EE",  # Soft Sage Mint
    "FFF4EFE6",  # Soft Warm Sand
    "FFEFEAF5",  # Soft Lavender
    "FFE6F2F2",  # Soft Teal Mist
    "FFF5ECEA",  # Soft Coral Mist
]


def xl_col_name(idx: int) -> str:
    """Convert zero-based ``idx >= 0`` into Excel column letters (``0 -> "A"``, ``26 -> "AA"``)."""
    name = ""
    n = idx
    while n >= 0:
        name = chr(65 + (n % 26)) + name
        n = (n // 26) - 1
    return name


# Backwards-compatible alias imported by analysis.py.
_xl_col_name = xl_col_name


def sanitize_sheet_name(
    raw_name: str,
    default: str = "Onera",
    used: set[str] | None = None,
) -> str:
    """Sanitize worksheet title (forbidden ``[]:*?/\\`` -> ``_``, <= 31 chars), mutating ``used`` (lowercased) for uniqueness."""
    base = re.sub(r"[\[\]:*?/\\]+", "_", str(raw_name or default)).strip() or default
    cand = base[:31]
    if used is None:
        return cand
    idx = 2
    while cand.lower() in used:
        sfx = f"_{idx}"
        cand = f"{base[:31 - len(sfx)]}{sfx}"
        idx += 1
    used.add(cand.lower())
    return cand


def _serialize_cell_xml(
    col_idx: int,
    row_num: int,
    val: Any,
    style_idx: int,
    col_widths: list[int],
    max_width: int,
) -> str:
    """Serialize cell at 0-based ``col_idx`` / 1-based ``row_num``, updating ``col_widths`` in place.

    Unstyled empty/non-finite cells are omitted; styled empty/NaN cells emit self-closing
    ``<c r="..." s="..."/>`` tags to preserve row fills and section borders. Floats round to
    8 decimals; booleans do not widen ``col_widths``.
    """
    ref = f"{xl_col_name(col_idx)}{row_num}"
    s_attr = f' s="{style_idx}"' if style_idx > 0 else ""

    if val is None:
        # Preserve styling on empty cells (e.g., flagged row fills or section left borders).
        return f'<c r="{ref}"{s_attr}/>' if s_attr else ""
    # Check bool before int because Python `bool` subclasses `int`.
    if isinstance(val, (bool, np.bool_)):
        return f'<c r="{ref}"{s_attr} t="b"><v>{1 if val else 0}</v></c>'
    if isinstance(val, (int, np.integer)):
        s_val = str(int(val))
        col_widths[col_idx] = max(col_widths[col_idx], min(max_width, len(s_val) + 3))
        return f'<c r="{ref}"{s_attr}><v>{s_val}</v></c>'
    if isinstance(val, (float, np.floating)):
        f_val = float(val)
        if not math.isfinite(f_val):
            return f'<c r="{ref}"{s_attr}/>' if s_attr else ""
        s_val = repr(round(f_val, 8))
        col_widths[col_idx] = max(col_widths[col_idx], min(max_width, len(s_val) + 3))
        return f'<c r="{ref}"{s_attr}><v>{s_val}</v></c>'
    if pd.isna(val):
        return f'<c r="{ref}"{s_attr}/>' if s_attr else ""

    s_val = str(val)
    col_widths[col_idx] = max(col_widths[col_idx], min(max_width, len(s_val) + 3))
    return f'<c r="{ref}"{s_attr} t="inlineStr"><is><t>{_xml_text_escape(s_val)}</t></is></c>'


def _format_cols_xml(col_widths: list[int]) -> str:
    """Build 1-based ``<cols>`` width XML with ``customWidth="1"``."""
    if not col_widths:
        return ""
    cols_inner = "".join(
        f'<col min="{i + 1}" max="{i + 1}" width="{w}" customWidth="1"/>'
        for i, w in enumerate(col_widths)
    )
    return f"<cols>{cols_inner}</cols>"


def _package_xlsx_zip(sheet_entries: list[tuple[str, str]], styles_xml: str) -> bytes:
    """Package ``[Content_Types].xml``, rels, ``workbook.xml``, ``styles.xml``, and ``sheet{i}.xml`` into ``.xlsx`` bytes."""
    override_parts = [
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    ]
    wb_sheets_xml: list[str] = []
    wb_rels_xml: list[str] = []
    sheet_xml_files: list[tuple[str, str]] = []

    for idx, (s_name, ws_xml) in enumerate(sheet_entries, start=1):
        part_rel = f"worksheets/sheet{idx}.xml"
        override_parts.append(
            f'<Override PartName="/xl/{part_rel}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        )
        wb_sheets_xml.append(
            f'<sheet name="{_xml_attr_escape(s_name)}" sheetId="{idx}" r:id="rId{idx}"/>'
        )
        wb_rels_xml.append(
            f'<Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="{part_rel}"/>'
        )
        sheet_xml_files.append((f"xl/{part_rel}", ws_xml))

    styles_rid = len(sheet_entries) + 1
    wb_rels_xml.append(
        f'<Relationship Id="rId{styles_rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    )

    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.relationships+xml"/>'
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


def _build_worksheet_xml(
    df: pd.DataFrame,
    highlight_flagged: bool = False,
    tab_selected: bool = True,
) -> str:
    """Serialize ``df`` into worksheet XML frozen at ``A2`` (styles: ``0`` normal, ``1`` header, ``2`` flagged)."""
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

    hdr_cells = [
        f'<c r="{xl_col_name(ci)}1" s="1" t="inlineStr"><is><t>{_xml_text_escape(col_name)}</t></is></c>'
        for ci, col_name in enumerate(cols)
    ]
    row_xml_parts.append(f'<row r="1">{"".join(hdr_cells)}</row>')

    for ri, row_vals in enumerate(df.itertuples(index=False, name=None), start=2):
        row_flagged = False
        if flag_col_idx is not None and flag_col_idx < len(row_vals):
            fval = str(row_vals[flag_col_idx] or "").strip().lower()
            if fval.startswith(("flagged", "error", "fail")):
                row_flagged = True
        style_idx = 2 if row_flagged else 0

        cells_xml: list[str] = []
        for ci, val in enumerate(row_vals):
            cell_xml = _serialize_cell_xml(ci, ri, val, style_idx, col_widths, max_width=42)
            if cell_xml:
                cells_xml.append(cell_xml)
        row_xml_parts.append(f'<row r="{ri}">{"".join(cells_xml)}</row>')

    dim_ref = f"A1:{xl_col_name(max(0, n_cols - 1))}{max(1, n_rows + 1)}"
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<dimension ref="{dim_ref}"/>'
        '<sheetViews><sheetView '
        f'{"tabSelected=\"1\" " if tab_selected else ""}workbookViewId="0">'
        '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
        '</sheetView></sheetViews>'
        '<sheetFormatPr defaultRowHeight="15"/>'
        f'{_format_cols_xml(col_widths)}'
        f'<sheetData>{"".join(row_xml_parts)}</sheetData>'
        '</worksheet>'
    )


def build_multisheet_xlsx_bytes(
    sheets: list[tuple[str, pd.DataFrame]],
    highlight_flagged: bool = False,
) -> bytes:
    """Build multi-sheet ``.xlsx`` bytes in memory (skips ``None`` DataFrames; selects tab 1; auto-fits 10–42 chars)."""
    clean_sheets: list[tuple[str, pd.DataFrame]] = []
    used_names: set[str] = set()
    for raw_name, df in sheets:
        if df is None:
            continue
        clean_sheets.append((sanitize_sheet_name(raw_name, default="Onera", used=used_names), df))

    if not clean_sheets:
        clean_sheets = [("Onera", pd.DataFrame())]

    sheet_entries = [
        (
            s_name,
            _build_worksheet_xml(s_df, highlight_flagged=highlight_flagged, tab_selected=(idx == 1)),
        )
        for idx, (s_name, s_df) in enumerate(clean_sheets, start=1)
    ]

    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<fonts count="3">'
        '<font><sz val="11"/><name val="Calibri"/></font>'
        '<font><b/><sz val="11"/><color rgb="FF1E293B"/><name val="Calibri"/></font>'
        '<font><sz val="11"/><color rgb="FF8B1E28"/><name val="Calibri"/></font>'
        '</fonts>'
        '<fills count="4">'
        # OOXML requires fills 0 ("none") and 1 ("gray125") before custom fills to keep indices aligned.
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
    return _package_xlsx_zip(sheet_entries, styles_xml)


def build_xlsx_bytes(df: pd.DataFrame, sheet_name: str = "Onera") -> bytes:
    """Build a single-sheet OOXML ``.xlsx`` workbook in memory with ``highlight_flagged=False``."""
    return build_multisheet_xlsx_bytes([(sheet_name, df)])


def build_single_sheet_wide_xlsx_bytes(
    df: pd.DataFrame,
    sections: list[tuple[str, list[str]]],
    flagged_rows: list[bool] | None = None,
    sheet_name: str = "Onera_Wide",
) -> bytes:
    """Build a wide single-sheet ``.xlsx`` with merged section banners, medium borders, and frozen ``C3``.

    Expects ``sections`` column counts to align with ``df.columns`` and ``flagged_rows``
    (if given) to match ``len(df)``. Falls back to a ``"Notice"`` sheet when empty.
    """
    if df is None or df.empty or not sections:
        df = pd.DataFrame({"Notice": ["No rows available"]})
        sections = [("Onera", ["Notice"])]
        flagged_rows = [False]

    cols = [str(c) for c in df.columns]
    n_cols = len(cols)
    n_rows = len(df)
    flags = flagged_rows if (flagged_rows is not None and len(flagged_rows) == n_rows) else [False] * n_rows
    safe_sheet = sanitize_sheet_name(sheet_name, default="Onera_Wide")

    col_sec_idx: list[int] = []
    col_starts_sec: list[bool] = []
    sec_spans: list[tuple[int, int, str, int]] = []
    cur_c = 0
    for si, (sec_title, sec_cols) in enumerate(sections):
        if not sec_cols:
            continue
        c0 = cur_c
        c1 = cur_c + len(sec_cols) - 1
        sec_spans.append((c0, c1, sec_title, si))
        for offset in range(len(sec_cols)):
            col_sec_idx.append(si)
            col_starts_sec.append(si > 0 and offset == 0)
        cur_c += len(sec_cols)

    while len(col_sec_idx) < n_cols:
        col_sec_idx.append(max(0, len(sec_spans) - 1))
        col_starts_sec.append(False)

    n_pal = len(_PASTEL_SECTION_FILLS)
    fill_xml_parts = [
        # Reserve OOXML indices 0-1 for built-in fills ("none", "gray125") so custom fills start at 2.
        '<fill><patternFill patternType="none"/></fill>',
        '<fill><patternFill patternType="gray125"/></fill>',
        '<fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>',
        '<fill><patternFill patternType="solid"><fgColor rgb="FFFDE8EA"/></patternFill></fill>',
    ] + [
        f'<fill><patternFill patternType="solid"><fgColor rgb="{rgb}"/></patternFill></fill>'
        for rgb in _PASTEL_SECTION_FILLS
    ]

    border_xml_parts = [
        '<border><left/><right/><top/><bottom/><diagonal/></border>',
        '<border><left style="medium"><color rgb="FF64748B"/></left><right/><top/><bottom/><diagonal/></border>',
        '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>',
        '<border><left style="medium"><color rgb="FF64748B"/></left><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>',
        '<border><left/><right/><top/><bottom style="thin"><color rgb="FFE8B4B8"/></bottom><diagonal/></border>',
        '<border><left style="medium"><color rgb="FF64748B"/></left><right/><top/><bottom style="thin"><color rgb="FFE8B4B8"/></bottom><diagonal/></border>',
    ]

    # cellXfs style indices: 0/1 = data (plain / left-border), 2/3 = flagged (plain / left-border),
    # 4/5 = Row-2 headers (plain / left-border), 6 + 2*p (+1 for left-border) = Row-1 pastel banners.
    xf_parts = [
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>',
        '<xf numFmtId="0" fontId="3" fillId="3" borderId="4" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
        '<xf numFmtId="0" fontId="3" fillId="3" borderId="5" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
        '<xf numFmtId="0" fontId="2" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
        '<xf numFmtId="0" fontId="2" fillId="2" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
    ]
    for p_idx in range(n_pal):
        fid = 4 + p_idx
        xf_parts.append(
            f'<xf numFmtId="0" fontId="1" fillId="{fid}" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
            '<alignment horizontal="center" vertical="center"/></xf>'
        )
        xf_parts.append(
            f'<xf numFmtId="0" fontId="1" fillId="{fid}" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">'
            '<alignment horizontal="center" vertical="center"/></xf>'
        )

    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<fonts count="4">'
        '<font><sz val="11"/><name val="Calibri"/></font>'
        '<font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>'
        '<font><b/><sz val="10.5"/><color rgb="FF1E293B"/><name val="Calibri"/></font>'
        '<font><sz val="11"/><color rgb="FF8B1E28"/><name val="Calibri"/></font>'
        '</fonts>'
        f'<fills count="{len(fill_xml_parts)}">{"".join(fill_xml_parts)}</fills>'
        f'<borders count="{len(border_xml_parts)}">{"".join(border_xml_parts)}</borders>'
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        f'<cellXfs count="{len(xf_parts)}">{"".join(xf_parts)}</cellXfs>'
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
        '</styleSheet>'
    )

    col_widths = [max(10, min(38, len(c) + 4)) for c in cols]
    for c0, c1, title, _ in sec_spans:
        span_len = max(1, c1 - c0 + 1)
        cur_span_w = sum(col_widths[c0 : c1 + 1])
        need_w = len(title) + 6
        # Expand spanned columns evenly when narrower than the merged Row-1 banner title.
        if cur_span_w < need_w:
            extra = math.ceil((need_w - cur_span_w) / span_len)
            for ci in range(c0, c1 + 1):
                col_widths[ci] = min(38, col_widths[ci] + extra)

    row_xml_parts: list[str] = []

    row1_cells: list[str] = []
    merge_refs: list[str] = []
    for c0, c1, title, si in sec_spans:
        p_idx = si % n_pal
        if c1 > c0:
            merge_refs.append(f'<mergeCell ref="{xl_col_name(c0)}1:{xl_col_name(c1)}1"/>')
        for ci in range(c0, c1 + 1):
            ref = f"{xl_col_name(ci)}1"
            s_idx = 6 + 2 * p_idx + (1 if col_starts_sec[ci] else 0)
            if ci == c0:
                row1_cells.append(f'<c r="{ref}" s="{s_idx}" t="inlineStr"><is><t>{_xml_text_escape(title)}</t></is></c>')
            else:
                # Emit styled placeholders across merged banner cells so fill and border span cleanly.
                row1_cells.append(f'<c r="{ref}" s="{s_idx}"/>')
    row_xml_parts.append(f'<row r="1" ht="22" customHeight="1">{"".join(row1_cells)}</row>')

    row2_cells = [
        f'<c r="{xl_col_name(ci)}2" s="{5 if col_starts_sec[ci] else 4}" t="inlineStr"><is><t>{_xml_text_escape(col_name)}</t></is></c>'
        for ci, col_name in enumerate(cols)
    ]
    row_xml_parts.append(f'<row r="2" ht="19" customHeight="1">{"".join(row2_cells)}</row>')

    for ri, row_vals in enumerate(df.itertuples(index=False, name=None), start=3):
        is_flagged = bool(flags[ri - 3])
        cells_xml: list[str] = []
        for ci, val in enumerate(row_vals):
            has_left = col_starts_sec[ci]
            s_idx = (3 if has_left else 2) if is_flagged else (1 if has_left else 0)
            cell_xml = _serialize_cell_xml(ci, ri, val, s_idx, col_widths, max_width=38)
            if cell_xml:
                cells_xml.append(cell_xml)
        row_xml_parts.append(f'<row r="{ri}">{"".join(cells_xml)}</row>')

    merge_xml = f'<mergeCells count="{len(merge_refs)}">{"".join(merge_refs)}</mergeCells>' if merge_refs else ""
    dim_ref = f"A1:{xl_col_name(max(0, n_cols - 1))}{max(2, n_rows + 2)}"
    ws_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<dimension ref="{dim_ref}"/>'
        '<sheetViews><sheetView tabSelected="1" workbookViewId="0">'
        '<pane xSplit="2" ySplit="2" topLeftCell="C3" activePane="bottomRight" state="frozen"/>'
        '</sheetView></sheetViews>'
        '<sheetFormatPr defaultRowHeight="15"/>'
        f'{_format_cols_xml(col_widths)}'
        f'<sheetData>{"".join(row_xml_parts)}</sheetData>'
        f'{merge_xml}'
        '</worksheet>'
    )
    return _package_xlsx_zip([(safe_sheet, ws_xml)], styles_xml)
