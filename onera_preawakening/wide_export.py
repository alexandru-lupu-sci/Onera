"""Stats-ready Single-Sheet Wide Table builder and OOXML .xlsx writer for Onera PreAwakening."""

from __future__ import annotations

import io
import math
import re
import zipfile
from typing import Any
from xml.sax.saxutils import escape as xml_escape

import numpy as np
import pandas as pd

from .analysis import _xl_col_name, classify_eeg_region


_PASTEL_SECTION_FILLS: list[str] = [
    "FFE8EEF5",  # Soft Slate Blue
    "FFE8F3EE",  # Soft Sage Mint
    "FFF4EFE6",  # Soft Warm Sand
    "FFEFEAF5",  # Soft Lavender
    "FFE6F2F2",  # Soft Teal Mist
    "FFF5ECEA",  # Soft Coral Mist
]


def _clean_var_name(raw: Any) -> str:
    """Normalize a column, channel, or band name into a clean SPSS/jamovi/JASP/R-safe snake_case identifier."""
    s = str(raw or "").strip()
    s = (
        s.replace("µV²", "uV2")
        .replace("μV²", "uV2")
        .replace("uV²", "uV2")
        .replace("µV", "uV")
        .replace("μV", "uV")
        .replace("%", "_pct")
        .replace("/min", "_per_min")
        .replace("1/f", "1f")
        .replace("–", "_")
        .replace("—", "_")
    )
    s = re.sub(r"[^A-Za-z0-9]+", "_", s)
    s = re.sub(r"_+", "_", s).strip("_")
    if not s:
        s = "var"
    if s[0].isdigit():
        s = f"v_{s}"
    return s


def _safe_float(val: Any) -> float | None:
    if val is None:
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _safe_int(val: Any) -> int | None:
    f = _safe_float(val)
    if f is None:
        return None
    return int(round(f))


def _parse_wake_alignment_sec(val: Any) -> float | None:
    """Parse Wake Alignment (s) into a pure numeric float in seconds (or None)."""
    if val is None or isinstance(val, (bool, np.bool_)):
        return None
    if isinstance(val, (int, float, np.integer, np.floating)):
        f = float(val)
        if not math.isfinite(f):
            return None
        return 0.0 if abs(f) < 1e-9 else round(f, 3)
    if pd.isna(val):
        return None
    s = str(val).strip()
    if not s or s in ("—", "-", "nan", "None"):
        return None
    if s.lower() == "unchanged":
        return 0.0
    s_num = re.sub(r"\s*s$", "", s, flags=re.IGNORECASE).strip()
    f = _safe_float(s_num)
    if f is None:
        return None
    return 0.0 if abs(f) < 1e-9 else round(f, 3)


def _norm_aw_key(rec: Any, aw: Any, part: Any = None, night: Any = None, is_study: bool = False) -> tuple[Any, ...]:
    rec_s = str(rec or "").strip()
    aw_i = _safe_int(aw) or 1
    if is_study:
        return (str(part or "").strip(), str(night or "").strip(), rec_s, aw_i)
    return (rec_s, aw_i)


def _extract_keys_from_df(df: pd.DataFrame, is_study: bool) -> list[tuple[Any, ...]]:
    if df is None or df.empty or "Awakening" not in df.columns:
        return []
    out: list[tuple[Any, ...]] = []
    seen: set[tuple[Any, ...]] = set()
    has_p = is_study and "Participant" in df.columns
    has_n = is_study and "Night_Condition" in df.columns
    has_r = "Recording" in df.columns
    for _, row in df.iterrows():
        k = _norm_aw_key(
            row["Recording"] if has_r else "",
            row["Awakening"],
            row["Participant"] if has_p else "",
            row["Night_Condition"] if has_n else "",
            is_study=is_study,
        )
        if k not in seen:
            seen.add(k)
            out.append(k)
    return out


def _group_rows_by_key(df: pd.DataFrame, is_study: bool) -> dict[tuple[Any, ...], pd.DataFrame]:
    if df is None or df.empty or "Awakening" not in df.columns:
        return {}
    has_p = is_study and "Participant" in df.columns
    has_n = is_study and "Night_Condition" in df.columns
    has_r = "Recording" in df.columns
    keys = [
        _norm_aw_key(
            row["Recording"] if has_r else "",
            row["Awakening"],
            row["Participant"] if has_p else "",
            row["Night_Condition"] if has_n else "",
            is_study=is_study,
        )
        for _, row in df.iterrows()
    ]
    df_tmp = df.copy()
    df_tmp["_aw_key"] = keys
    grouped: dict[tuple[Any, ...], pd.DataFrame] = {}
    for k, sub in df_tmp.groupby("_aw_key", sort=False):
        grouped[k] = sub.drop(columns=["_aw_key"])
    return grouped


def _group_macro_by_rec(df: pd.DataFrame, is_study: bool) -> dict[tuple[Any, ...], dict[str, Any]]:
    if df is None or df.empty:
        return {}
    out: dict[tuple[Any, ...], dict[str, Any]] = {}
    has_p = is_study and "Participant" in df.columns
    has_n = is_study and "Night_Condition" in df.columns
    has_r = "Recording" in df.columns
    for _, row in df.iterrows():
        rec_s = str(row["Recording"] if has_r else "").strip()
        rk = (str(row["Participant"] if has_p else "").strip(), str(row["Night_Condition"] if has_n else "").strip(), rec_s) if is_study else (rec_s,)
        out[rk] = row.to_dict()
    return out


def _compute_slope_and_delta(times: list[float], vals: list[float]) -> tuple[float | None, float | None]:
    pairs = [(t, v) for t, v in zip(times, vals) if t is not None and v is not None and math.isfinite(t) and math.isfinite(v)]
    if len(pairs) < 2:
        return None, None
    xs = np.array([p[0] for p in pairs], dtype=np.float64)
    ys = np.array([p[1] for p in pairs], dtype=np.float64)
    dx = xs - np.mean(xs)
    denom = float(np.dot(dx, dx))
    slope = round(float(np.dot(dx, ys - np.mean(ys)) / denom), 5) if denom > 1e-12 else 0.0
    mid = len(ys) // 2
    first_half = ys[:mid] if mid > 0 else ys[:1]
    second_half = ys[mid:] if mid < len(ys) else ys[-1:]
    delta = round(float(np.mean(second_half) - np.mean(first_half)), 4)
    return slope, delta


def _first_non_empty_str(row_dict: dict[str, Any], candidates: tuple[str, ...]) -> str | None:
    for col in candidates:
        if col in row_dict and row_dict[col] is not None and not pd.isna(row_dict[col]):
            s = str(row_dict[col]).strip()
            if s:
                return s
    return None


def _is_flagged_str(val: Any) -> bool:
    s = str(val or "").strip().lower()
    return s.startswith(("flagged", "error", "fail"))


def build_wide_awakening_table(
    sheets_map: dict[str, pd.DataFrame],
    selected_groups: list[str] | None = None,
    wide_scope: str = "summary",
    is_study: bool = False,
) -> tuple[pd.DataFrame, list[tuple[str, list[str]]], list[bool]]:
    """Build a 1-row-per-awakening wide DataFrame and section column metadata.

    Returns ``(wide_df, sections, flagged_rows)`` where ``sections`` is an ordered
    list of ``(banner_title, [col_names...])`` with zero blank spacer columns.
    """
    scope_all = str(wide_scope or "summary").strip().lower() == "all_channels"
    sel = set(selected_groups) if selected_groups else set(sheets_map.keys())

    # 1. Build canonical awakening key order across all available awakening-level sheets
    key_order: list[tuple[Any, ...]] = []
    seen_keys: set[tuple[Any, ...]] = set()
    priority_sheets = [
        "qc", "stages", "bandpower", "aperiodic", "trajectory",
        "micro", "coupling", "rem", "complexity", "asymmetry",
        "connectivity", "physiology",
    ]
    for sk in priority_sheets:
        df_s = sheets_map.get(sk)
        for k in _extract_keys_from_df(df_s, is_study):
            if k not in seen_keys:
                seen_keys.add(k)
                key_order.append(k)

    if not key_order:
        return pd.DataFrame(), [], []

    # Sort deterministically by recording order of appearance, then numeric Awakening
    rec_order: dict[tuple[Any, ...], int] = {}
    for k in key_order:
        rk = k[:3] if is_study else k[:1]
        if rk not in rec_order:
            rec_order[rk] = len(rec_order)
    key_order.sort(key=lambda k: (rec_order[k[:3] if is_study else k[:1]], int(k[-1])))

    grouped = {
        sk: _group_rows_by_key(df, is_study)
        for sk, df in sheets_map.items()
        if df is not None and not df.empty and sk != "macro"
    }
    macro_by_rec = _group_macro_by_rec(sheets_map.get("macro", pd.DataFrame()), is_study)

    # Row-wise accumulator keyed by awakening key
    row_records: list[dict[str, Any]] = [{} for _ in key_order]
    flagged_rows: list[bool] = [False for _ in key_order]
    sections: list[tuple[str, list[str]]] = []
    used_col_names: set[str] = set()

    def _register_section(title: str, col_list: list[str], col_values_per_row: list[dict[str, Any]]) -> None:
        if not col_list:
            return
        final_cols: list[str] = []
        rename_map: dict[str, str] = {}
        for raw_c in col_list:
            base = _clean_var_name(raw_c)
            cand = base
            idx = 2
            while cand.lower() in used_col_names:
                cand = f"{base}_{idx}"
                idx += 1
            used_col_names.add(cand.lower())
            rename_map[raw_c] = cand
            final_cols.append(cand)
        for ri, vals in enumerate(col_values_per_row):
            for raw_c, fin_c in rename_map.items():
                row_records[ri][fin_c] = vals.get(raw_c)
        sections.append((title, final_cols))

    # --- Section 1: ID & QC (always present, >= 2 columns so freeze_panes="C3" works cleanly) ---
    id_cols = (
        ["participant", "night_condition", "recording", "awakening", "qc_flag", "Clean_EEG_Epochs", "Total_EEG_Epochs", "Retention_pct", "overrides_applied"]
        if is_study
        else ["recording", "awakening", "Clean_EEG_Epochs", "Total_EEG_Epochs", "Retention_pct"]
    )
    id_vals_all: list[dict[str, Any]] = []
    for ri, k in enumerate(key_order):
        rec_s = k[2] if is_study else k[0]
        aw_i = k[-1]
        d: dict[str, Any] = {
            "recording": rec_s,
            "awakening": aw_i,
        }
        if is_study:
            d["participant"] = k[0]
            d["night_condition"] = k[1]
            d["qc_flag"] = None
            d["overrides_applied"] = None

        # Pull Clean_EEG_Epochs / Total_EEG_Epochs / Retention_pct / qc_flag from qc, bandpower, or complexity
        qc_sub = (grouped.get("qc") or {}).get(k)
        bp_sub = (grouped.get("bandpower") or {}).get(k)
        comp_sub = (grouped.get("complexity") or {}).get(k)

        clean_ep = None
        tot_ep = None
        ret_pct = None
        qc_flag = None
        ov_str = None

        if qc_sub is not None and not qc_sub.empty:
            r0 = qc_sub.iloc[0].to_dict()
            clean_ep = _safe_int(r0.get("Clean_Epochs"))
            tot_ep = _safe_int(r0.get("Total_Epochs"))
            ret_pct = _safe_float(r0.get("Clean_Pct") if "Clean_Pct" in r0 else r0.get("Retention_Pct"))
            qc_flag = _first_non_empty_str(r0, ("QC_Flag", "Status"))
            ov_str = _first_non_empty_str(r0, ("Overrides_Applied",))

        if bp_sub is not None and not bp_sub.empty:
            r0 = bp_sub.iloc[0].to_dict()
            if clean_ep is None:
                clean_ep = _safe_int(r0.get("Clean_Epochs"))
            if tot_ep is None:
                tot_ep = _safe_int(r0.get("Total_Epochs"))
            if ret_pct is None:
                ret_pct = _safe_float(r0.get("Retention_Pct"))
            if qc_flag is None:
                qc_flag = _first_non_empty_str(r0, ("QC_Flag", "Status"))
            if ov_str is None:
                ov_str = _first_non_empty_str(r0, ("Overrides_Applied",))

        if comp_sub is not None and not comp_sub.empty:
            r0 = comp_sub.iloc[0].to_dict()
            if clean_ep is None:
                clean_ep = _safe_int(r0.get("Clean_Epochs"))
            if qc_flag is None:
                qc_flag = _first_non_empty_str(r0, ("QC_Flag",))

        # Fallback QC check across any remaining grouped sheets for this key
        if qc_flag is None:
            for gmap in grouped.values():
                sub = gmap.get(k)
                if sub is not None and not sub.empty and "QC_Flag" in sub.columns:
                    qc_flag = _first_non_empty_str(sub.iloc[0].to_dict(), ("QC_Flag",))
                    if qc_flag:
                        break

        d["Clean_EEG_Epochs"] = clean_ep
        d["Total_EEG_Epochs"] = tot_ep
        d["Retention_pct"] = round(ret_pct, 1) if ret_pct is not None else None
        if is_study:
            d["qc_flag"] = qc_flag or "OK"
            d["overrides_applied"] = ov_str or "None"
        if _is_flagged_str(qc_flag):
            flagged_rows[ri] = True
        id_vals_all.append(d)

    # Drop optional QC columns in single mode if completely empty
    eff_id_cols = [c for c in id_cols if c in ("participant", "night_condition", "recording", "awakening", "qc_flag") or any(v.get(c) is not None for v in id_vals_all)]
    _register_section("ID & QC", eff_id_cols, id_vals_all)

    # --- Section 2: Stages ---
    if "stages" in sel and grouped.get("stages"):
        st_map = grouped["stages"]
        skip_st = {"Participant", "Night_Condition", "Recording", "Awakening", "QC_Flag", "Overrides_Applied"}
        stage_col_rename = {
            "W (Wake)": "Pre_W_ep",
            "W": "Pre_W_ep",
            "N1": "Pre_N1_ep",
            "N2": "Pre_N2_ep",
            "N3": "Pre_N3_ep",
            "REM": "Pre_REM_ep",
            "Total Epochs": "Pre_Total_30s_ep",
            "Total_Epochs": "Pre_Total_30s_ep",
            "Wake Alignment (s)": "Wake_Alignment_s",
        }
        st_raw_to_dst: list[tuple[str, str]] = []
        seen_st_dst: set[str] = set()
        for sub in st_map.values():
            for c in sub.columns:
                if c in skip_st:
                    continue
                dst = stage_col_rename.get(c, c)
                if dst not in seen_st_dst:
                    seen_st_dst.add(dst)
                    st_raw_to_dst.append((c, dst))
        st_cols = [dst for _, dst in st_raw_to_dst]
        st_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            sub = st_map.get(k)
            if sub is not None and not sub.empty:
                r0 = sub.iloc[0].to_dict()
                row_st: dict[str, Any] = {}
                for src, dst in st_raw_to_dst:
                    raw_val = r0.get(src)
                    if dst == "Wake_Alignment_s":
                        row_st[dst] = _parse_wake_alignment_sec(raw_val)
                    else:
                        row_st[dst] = raw_val
                st_vals_all.append(row_st)
            else:
                st_vals_all.append({})
        _register_section("Stages", st_cols, st_vals_all)

    # --- Section 3: Whole-Night Macro ---
    if "macro" in sel and macro_by_rec:
        skip_mac = {"Participant", "Night_Condition", "Recording", "Overrides_Applied"}
        macro_col_rename = {
            "WAKE": "Macro_WAKE_min",
            "N1": "Macro_N1_min",
            "N2": "Macro_N2_min",
            "N3": "Macro_N3_min",
            "REM": "Macro_REM_min",
            "%N1": "Macro_pctN1",
            "%N2": "Macro_pctN2",
            "%N3": "Macro_pctN3",
            "%REM": "Macro_pctREM",
        }
        mac_raw_to_dst: list[tuple[str, str]] = []
        seen_mac_dst: set[str] = set()
        for md in macro_by_rec.values():
            for c in md:
                if c in skip_mac:
                    continue
                dst = macro_col_rename.get(c, c)
                if dst not in seen_mac_dst:
                    seen_mac_dst.add(dst)
                    mac_raw_to_dst.append((c, dst))
        mac_cols = [dst for _, dst in mac_raw_to_dst]
        mac_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            rk = k[:3] if is_study else k[:1]
            md = macro_by_rec.get(rk, {})
            mac_vals_all.append({dst: md.get(src) for src, dst in mac_raw_to_dst} if md else {})
        _register_section("Whole-Night Macro", mac_cols, mac_vals_all)

    # --- Section 4: Spectral Bandpower (plus optional Trajectory scalars) ---
    if "bandpower" in sel and grouped.get("bandpower"):
        bp_map = grouped["bandpower"]
        bp_skip = {
            "Participant", "Night_Condition", "Recording", "Awakening",
            "Time (HH:MM:SS)", "Last Stage at Awakening", "Dominant Stage",
            "Stage Sequence", "Event Type", "Event Latency (MM:SS)",
            "Epoch_Length_s", "Clean_Epochs", "Total_Epochs", "Retention_Pct",
            "Metric", "Aggregation", "QC_Flag", "Overrides_Applied",
            "Row_Type", "Region", "Channel", "FreqRes", "Relative",
        }
        band_cols: list[str] = []
        ch_order_bp: list[str] = []
        regions_present: list[str] = []
        reg_order = ["Frontal", "Central", "Parietal", "Occipital", "Temporal", "Other"]

        for sub in bp_map.values():
            if sub.empty:
                continue
            if "Row_Type" in sub.columns:
                ch_sub = sub[sub["Row_Type"] == "Channel"]
            elif "Channel" in sub.columns:
                ch_sub = sub[~sub["Channel"].astype(str).str.startswith("Region:")]
            else:
                ch_sub = sub
            for c in ch_sub.columns:
                if c not in bp_skip and c not in band_cols and pd.api.types.is_numeric_dtype(ch_sub[c]):
                    band_cols.append(c)
            if "Channel" in ch_sub.columns:
                for ch_v in ch_sub["Channel"].astype(str):
                    if ch_v not in ch_order_bp:
                        ch_order_bp.append(ch_v)
                    reg_v = classify_eeg_region(ch_v)
                    if reg_v not in regions_present:
                        regions_present.append(reg_v)

        ordered_regs = [r for r in reg_order if r in regions_present]
        bp_out_cols: list[str] = []
        for bc in band_cols:
            bp_out_cols.append(f"global_{bc}")
        for reg in ordered_regs:
            for bc in band_cols:
                if bc != "TotalAbsPow":
                    bp_out_cols.append(f"{reg}_{bc}")
        if scope_all:
            for ch in ch_order_bp:
                for bc in band_cols:
                    bp_out_cols.append(f"{ch}_{bc}")

        bp_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            d: dict[str, Any] = {}
            sub = bp_map.get(k)
            if sub is not None and not sub.empty:
                if "Row_Type" in sub.columns:
                    ch_sub = sub[sub["Row_Type"] == "Channel"]
                elif "Channel" in sub.columns:
                    ch_sub = sub[~sub["Channel"].astype(str).str.startswith("Region:")]
                else:
                    ch_sub = sub
                if not ch_sub.empty:
                    for bc in band_cols:
                        if bc in ch_sub.columns:
                            vals = pd.to_numeric(ch_sub[bc], errors="coerce").dropna()
                            if not vals.empty:
                                d[f"global_{bc}"] = round(float(vals.mean()), 4)
                    if "Channel" in ch_sub.columns:
                        ch_regs = ch_sub["Channel"].astype(str).map(classify_eeg_region)
                        for reg in ordered_regs:
                            r_sub = ch_sub[ch_regs == reg]
                            if not r_sub.empty:
                                for bc in band_cols:
                                    if bc != "TotalAbsPow" and bc in r_sub.columns:
                                        vals = pd.to_numeric(r_sub[bc], errors="coerce").dropna()
                                        if not vals.empty:
                                            d[f"{reg}_{bc}"] = round(float(vals.mean()), 4)
                        if scope_all:
                            for _, crow in ch_sub.iterrows():
                                ch_n = str(crow["Channel"])
                                for bc in band_cols:
                                    v = _safe_float(crow.get(bc))
                                    if v is not None:
                                        d[f"{ch_n}_{bc}"] = round(v, 4)
            bp_vals_all.append(d)
        _register_section("Spectral Bandpower", bp_out_cols, bp_vals_all)

    # Trajectory scalar summaries (compact 1-row slopes & late-vs-early deltas)
    if "trajectory" in sel and grouped.get("trajectory"):
        tr_map = grouped["trajectory"]
        tr_skip = {
            "Participant", "Night_Condition", "Recording", "Awakening",
            "Bin_Start_min", "Bin_End_min", "Bin_Center_min", "Stage", "Clean_Epochs",
        }
        tr_metrics: list[str] = []
        for sub in tr_map.values():
            for c in sub.columns:
                if c not in tr_skip and c not in tr_metrics and pd.api.types.is_numeric_dtype(sub[c]):
                    tr_metrics.append(c)

        tr_out_cols: list[str] = []
        for mc in tr_metrics:
            base_m = re.sub(r"_Ratio$", "", mc)
            tr_out_cols.append(f"{base_m}_Slope_per_min")
            tr_out_cols.append(f"{base_m}_Delta")

        tr_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            d: dict[str, Any] = {}
            sub = tr_map.get(k)
            if sub is not None and not sub.empty and "Bin_Center_min" in sub.columns:
                sub_s = sub.sort_values("Bin_Center_min")
                times = [float(x) if pd.notna(x) else np.nan for x in sub_s["Bin_Center_min"]]
                for mc in tr_metrics:
                    if mc in sub_s.columns:
                        vals = [float(x) if pd.notna(x) else np.nan for x in pd.to_numeric(sub_s[mc], errors="coerce")]
                        sl, dl = _compute_slope_and_delta(times, vals)
                        base_m = re.sub(r"_Ratio$", "", mc)
                        d[f"{base_m}_Slope_per_min"] = sl
                        d[f"{base_m}_Delta"] = dl
            tr_vals_all.append(d)
        _register_section("Time Trajectory", tr_out_cols, tr_vals_all)

    # --- Section 5: Aperiodic 1/f ---
    if "aperiodic" in sel and grouped.get("aperiodic"):
        ap_map = grouped["aperiodic"]
        ap_scalars = [
            ("Exponent", "aperiodic_exponent_mean", 4),
            ("Offset", "aperiodic_offset_mean", 4),
            ("R2", "aperiodic_r2_mean", 4),
            ("MAE", "aperiodic_mae_mean", 4),
            ("N_Peaks", "aperiodic_n_peaks_mean", 2),
            ("Primary_Peak_Hz", "aperiodic_primary_peak_hz", 2),
            ("Primary_Peak_Power_dB", "aperiodic_primary_peak_power_db", 2),
        ]
        ch_order_ap: list[str] = []
        if scope_all:
            for sub in ap_map.values():
                if "Channel" in sub.columns:
                    for ch_v in sub["Channel"].astype(str):
                        if ch_v not in ch_order_ap:
                            ch_order_ap.append(ch_v)

        ap_out_cols = [dst for _, dst, _ in ap_scalars]
        if scope_all:
            for ch in ch_order_ap:
                ap_out_cols.extend([f"{ch}_Exponent", f"{ch}_Offset", f"{ch}_R2"])

        ap_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            d: dict[str, Any] = {}
            sub = ap_map.get(k)
            if sub is not None and not sub.empty:
                for src, dst, nd in ap_scalars:
                    if src in sub.columns:
                        vals = pd.to_numeric(sub[src], errors="coerce").dropna()
                        if not vals.empty:
                            d[dst] = round(float(vals.mean()), nd)
                if scope_all and "Channel" in sub.columns:
                    for _, crow in sub.iterrows():
                        ch_n = str(crow["Channel"])
                        for src, sfx in (("Exponent", "Exponent"), ("Offset", "Offset"), ("R2", "R2")):
                            v = _safe_float(crow.get(src))
                            if v is not None:
                                d[f"{ch_n}_{sfx}"] = round(v, 4)
            ap_vals_all.append(d)
        _register_section("Aperiodic 1/f", ap_out_cols, ap_vals_all)

    # --- Section 6: Spindles & SO (Micro + Coupling combined) ---
    has_micro = "micro" in sel and bool(grouped.get("micro"))
    has_coup = "coupling" in sel and bool(grouped.get("coupling"))
    if has_micro or has_coup:
        mi_map = grouped.get("micro") or {}
        co_map = grouped.get("coupling") or {}
        mi_cols_def: list[tuple[str, str, str, int]] = [
            ("Spindle_Count", "sum", "spindle_count_total", 0),
            ("Spindle_Density_per_min", "mean", "spindle_density_mean_per_min", 2),
            ("Spindle_Mean_Dur_s", "mean", "spindle_dur_mean_s", 3),
            ("Spindle_Mean_Amp_uV", "mean", "spindle_amp_mean_uV", 2),
            ("Spindle_Mean_Freq_Hz", "mean", "spindle_freq_mean_hz", 2),
            ("SW_Count", "sum", "sw_count_total", 0),
            ("SW_Density_per_min", "mean", "sw_density_mean_per_min", 2),
            ("SW_Mean_PTP_uV", "mean", "sw_ptp_mean_uV", 2),
            ("SW_Mean_Freq_Hz", "mean", "sw_freq_mean_hz", 2),
            ("SW_Mean_Slope_uV_s", "mean", "sw_slope_mean_uV_s", 1),
        ]
        co_out_cols = [
            "coupled_spindles_total",
            "coupled_spindles_pct",
            "so_spindle_mvl_mean",
            "preferred_so_phase_deg",
            "ma_count",
            "ma_density_per_min",
        ]
        sp_out_cols: list[str] = []
        if has_micro:
            sp_out_cols.extend([dst for _, _, dst, _ in mi_cols_def])
        if has_coup:
            sp_out_cols.extend(co_out_cols)

        ch_order_mi: list[str] = []
        if scope_all:
            for src_map in (mi_map, co_map):
                for sub in src_map.values():
                    if "Channel" in sub.columns:
                        for ch_v in sub["Channel"].astype(str):
                            if ch_v not in ch_order_mi:
                                ch_order_mi.append(ch_v)
            for ch in ch_order_mi:
                if has_micro:
                    sp_out_cols.extend([f"{ch}_Spindle_Density", f"{ch}_SW_Density"])
                if has_coup:
                    sp_out_cols.append(f"{ch}_SO_Spindle_MVL")

        sp_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            d: dict[str, Any] = {}
            if has_micro:
                sub_m = mi_map.get(k)
                if sub_m is not None and not sub_m.empty:
                    for src, agg, dst, nd in mi_cols_def:
                        if src in sub_m.columns:
                            vals = pd.to_numeric(sub_m[src], errors="coerce").dropna()
                            if not vals.empty:
                                v = float(vals.sum() if agg == "sum" else vals.mean())
                                d[dst] = int(round(v)) if nd == 0 else round(v, nd)
                    if scope_all and "Channel" in sub_m.columns:
                        for _, crow in sub_m.iterrows():
                            ch_n = str(crow["Channel"])
                            v1 = _safe_float(crow.get("Spindle_Density_per_min"))
                            v2 = _safe_float(crow.get("SW_Density_per_min"))
                            if v1 is not None:
                                d[f"{ch_n}_Spindle_Density"] = round(v1, 2)
                            if v2 is not None:
                                d[f"{ch_n}_SW_Density"] = round(v2, 2)
            if has_coup:
                sub_c = co_map.get(k)
                if sub_c is not None and not sub_c.empty:
                    if "Total_Spindles" in sub_c.columns:
                        sp_tot = pd.to_numeric(sub_c["Total_Spindles"], errors="coerce").sum(min_count=1)
                    elif "Spindles_Count" in sub_c.columns:
                        sp_tot = pd.to_numeric(sub_c["Spindles_Count"], errors="coerce").sum(min_count=1)
                    elif d.get("spindle_count_total") is not None:
                        sp_tot = float(d["spindle_count_total"])
                    else:
                        sp_tot = np.nan

                    cp_tot = (
                        pd.to_numeric(sub_c["Coupled_Spindles"], errors="coerce").sum(min_count=1)
                        if "Coupled_Spindles" in sub_c.columns
                        else np.nan
                    )
                    if pd.notna(cp_tot) and math.isfinite(float(cp_tot)):
                        d["coupled_spindles_total"] = int(round(float(cp_tot)))
                    if (
                        pd.notna(sp_tot)
                        and math.isfinite(float(sp_tot))
                        and float(sp_tot) > 0
                        and pd.notna(cp_tot)
                        and math.isfinite(float(cp_tot))
                    ):
                        d["coupled_spindles_pct"] = round(100.0 * float(cp_tot) / float(sp_tot), 2)

                    if "Coupled_Spindles" in sub_c.columns and "Preferred_SO_Phase_deg" in sub_c.columns:
                        z_pooled = 0.0 + 0.0j
                        n_pooled = 0.0
                        for _, crow in sub_c.iterrows():
                            c_cnt = _safe_float(crow.get("Coupled_Spindles"))
                            ang_v = _safe_float(crow.get("Preferred_SO_Phase_deg"))
                            if c_cnt is None or c_cnt <= 0 or ang_v is None:
                                continue
                            r_k = 1.0 if int(round(c_cnt)) == 1 else _safe_float(crow.get("SO_Spindle_MVL"))
                            if r_k is None:
                                continue
                            z_pooled += c_cnt * r_k * np.exp(1j * np.radians(ang_v))
                            n_pooled += c_cnt
                        if n_pooled >= 2:
                            d["so_spindle_mvl_mean"] = round(float(np.abs(z_pooled) / n_pooled), 3)
                            if abs(z_pooled) > 1e-12:
                                d["preferred_so_phase_deg"] = round(float(np.degrees(np.angle(z_pooled))), 1)
                        elif n_pooled >= 1:
                            d["so_spindle_mvl_mean"] = None
                            if abs(z_pooled) > 1e-12:
                                d["preferred_so_phase_deg"] = round(float(np.degrees(np.angle(z_pooled))), 1)
                    else:
                        if "SO_Spindle_MVL" in sub_c.columns:
                            mvls = pd.to_numeric(sub_c["SO_Spindle_MVL"], errors="coerce").dropna()
                            if len(mvls) >= 2:
                                d["so_spindle_mvl_mean"] = round(float(mvls.mean()), 3)
                        if "Preferred_SO_Phase_deg" in sub_c.columns:
                            angs = pd.to_numeric(sub_c["Preferred_SO_Phase_deg"], errors="coerce").dropna()
                            if not angs.empty:
                                rad = np.radians(angs.to_numpy(dtype=np.float64))
                                if "SO_Spindle_MVL" in sub_c.columns:
                                    w_arr = pd.to_numeric(sub_c.loc[angs.index, "SO_Spindle_MVL"], errors="coerce").fillna(1.0).to_numpy(dtype=np.float64)
                                else:
                                    w_arr = np.ones_like(rad)
                                z_m = np.sum(w_arr * np.exp(1j * rad))
                                d["preferred_so_phase_deg"] = round(float(np.degrees(np.angle(z_m))), 1)

                    if "MA_Count" in sub_c.columns:
                        d["ma_count"] = _safe_int(sub_c["MA_Count"].iloc[0])
                    if "MA_Density_per_min" in sub_c.columns:
                        v_mad = _safe_float(sub_c["MA_Density_per_min"].iloc[0])
                        d["ma_density_per_min"] = round(v_mad, 2) if v_mad is not None else None
                    if scope_all and "Channel" in sub_c.columns:
                        has_cp_col = "Coupled_Spindles" in sub_c.columns
                        for _, crow in sub_c.iterrows():
                            ch_n = str(crow["Channel"])
                            if has_cp_col:
                                c_cnt_ch = _safe_float(crow.get("Coupled_Spindles"))
                                if c_cnt_ch is None or c_cnt_ch < 2:
                                    continue
                            vm = _safe_float(crow.get("SO_Spindle_MVL"))
                            if vm is not None:
                                d[f"{ch_n}_SO_Spindle_MVL"] = round(vm, 3)
            sp_vals_all.append(d)
        _register_section("Spindles & SO", sp_out_cols, sp_vals_all)

    # --- Section 7: REM Density ---
    if "rem" in sel and grouped.get("rem"):
        rem_map = grouped["rem"]
        rem_cols_map = [
            ("REMs_Count", "REM_Count"),
            ("REM_Density_per_min", "REM_Density_per_min"),
            ("MiniEpoch_3s_Density_Pct", "MiniEpoch_3s_Density_pct"),
            ("Phasic_REM_Pct", "Phasic_REM_pct"),
            ("Tonic_REM_Pct", "Tonic_REM_pct"),
            ("Mean_Amp_uV", "REM_Mean_Amp_uV"),
            ("Mean_Dur_s", "REM_Mean_Dur_s"),
            ("Mean_Slope_uV_s", "REM_Mean_Slope_uV_s"),
            ("Whole_Night_REM_Density_per_min", "Whole_Night_REM_Density_per_min"),
            ("Stim_Pre_Density", "REM_Stim_Pre_Density"),
            ("Stim_Post_Density", "REM_Stim_Post_Density"),
        ]
        # Handle single-recording fallback if events_df was passed instead of summary_df
        rem_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            d: dict[str, Any] = {}
            sub = rem_map.get(k)
            if sub is not None and not sub.empty:
                if "REMs_Count" in sub.columns:
                    r0 = sub.iloc[0].to_dict()
                    for src, dst in rem_cols_map:
                        if src in r0:
                            d[dst] = r0[src]
                else:
                    # Event-level table fallback
                    d["REM_Count"] = int(len(sub))
                    if "Amp_uV" in sub.columns:
                        vals = pd.to_numeric(sub["Amp_uV"], errors="coerce").dropna()
                        d["REM_Mean_Amp_uV"] = round(float(vals.mean()), 1) if not vals.empty else None
                    if "Dur_s" in sub.columns:
                        vals = pd.to_numeric(sub["Dur_s"], errors="coerce").dropna()
                        d["REM_Mean_Dur_s"] = round(float(vals.mean()), 3) if not vals.empty else None
                    if "Slope_uV_s" in sub.columns:
                        vals = pd.to_numeric(sub["Slope_uV_s"], errors="coerce").dropna()
                        d["REM_Mean_Slope_uV_s"] = round(float(vals.mean()), 1) if not vals.empty else None
            rem_vals_all.append(d)
        eff_rem_cols = [dst for _, dst in rem_cols_map if any(v.get(dst) is not None for v in rem_vals_all)]
        _register_section("REM Density", eff_rem_cols, rem_vals_all)

    # --- Section 8: Complexity ---
    if "complexity" in sel and grouped.get("complexity"):
        co_map = grouped["complexity"]
        comp_metrics = [
            ("LZC", "LZC_Mean", 4),
            ("Perm_Entropy", "Perm_Entropy_Mean", 4),
            ("Spectral_Entropy", "Spectral_Entropy_Mean", 4),
            ("Hjorth_Activity_uV2", "Hjorth_Activity_Mean_uV2", 2),
            ("Hjorth_Mobility", "Hjorth_Mobility_Mean", 4),
            ("Hjorth_Complexity", "Hjorth_Complexity_Mean", 4),
        ]
        ch_order_co: list[str] = []
        if scope_all:
            for sub in co_map.values():
                if "Channel" in sub.columns:
                    for ch_v in sub["Channel"].astype(str):
                        if ch_v not in ch_order_co:
                            ch_order_co.append(ch_v)

        co_out_cols = [dst for _, dst, _ in comp_metrics]
        if scope_all:
            for ch in ch_order_co:
                co_out_cols.extend([
                    f"{ch}_LZC",
                    f"{ch}_Perm_Entropy",
                    f"{ch}_Spectral_Entropy",
                    f"{ch}_Hjorth_Mobility",
                    f"{ch}_Hjorth_Complexity",
                ])

        co_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            d: dict[str, Any] = {}
            sub = co_map.get(k)
            if sub is not None and not sub.empty:
                for src, dst, nd in comp_metrics:
                    if src in sub.columns:
                        vals = pd.to_numeric(sub[src], errors="coerce").dropna()
                        if not vals.empty:
                            d[dst] = round(float(vals.mean()), nd)
                if scope_all and "Channel" in sub.columns:
                    for _, crow in sub.iterrows():
                        ch_n = str(crow["Channel"])
                        for src in ("LZC", "Perm_Entropy", "Spectral_Entropy", "Hjorth_Mobility", "Hjorth_Complexity"):
                            v = _safe_float(crow.get(src))
                            if v is not None:
                                d[f"{ch_n}_{src}"] = round(v, 4)
            co_vals_all.append(d)
        _register_section("Complexity", co_out_cols, co_vals_all)

    # --- Section 9: Asymmetry, Hot Zone & wPLI (Asymmetry + Connectivity combined) ---
    has_asym = "asymmetry" in sel and bool(grouped.get("asymmetry"))
    has_conn = "connectivity" in sel and bool(grouped.get("connectivity"))
    if has_asym or has_conn:
        as_map = grouped.get("asymmetry") or {}
        cn_map = grouped.get("connectivity") or {}
        hz_out_cols: list[str] = []
        hz_vals_all: list[dict[str, Any]] = [{} for _ in key_order]

        if has_asym or has_conn:
            hz_base_cols = ["Posterior_SWA_1_4_uV2", "Posterior_HF_20_45_uV2", "Posterior_HotZone_Index"]
            for c in hz_base_cols:
                hz_out_cols.append(c)

        asym_pair_cols: list[str] = []
        asym_ap_cols: list[str] = []
        asym_bands = ("SWA", "Theta", "Alpha", "Beta")
        if has_asym:
            for sub in as_map.values():
                if sub.empty or "Category" not in sub.columns:
                    continue
                for _, crow in sub.iterrows():
                    cat = str(crow.get("Category", ""))
                    rp = str(crow.get("Region_or_Pair", ""))
                    if cat == "Hemispheric Pair" and rp:
                        for bn in asym_bands:
                            cname = f"Asym_{rp}_{bn}"
                            if cname not in asym_pair_cols and pd.notna(crow.get(f"{bn}_Index")):
                                asym_pair_cols.append(cname)
                    elif cat == "Anterior-Posterior" and rp:
                        for bn in asym_bands:
                            cname = f"AP_{rp}_{bn}"
                            if cname not in asym_ap_cols and pd.notna(crow.get(f"{bn}_Index")):
                                asym_ap_cols.append(cname)
            hz_out_cols.extend(asym_pair_cols)
            hz_out_cols.extend(asym_ap_cols)

        wpli_cols: list[str] = []
        if has_conn:
            for sub in cn_map.values():
                for c in sub.columns:
                    if c.endswith("_wPLI") and c not in wpli_cols:
                        wpli_cols.append(c)
            hz_out_cols.extend(wpli_cols)

        for ri, k in enumerate(key_order):
            d = hz_vals_all[ri]
            if has_asym:
                sub_a = as_map.get(k)
                if sub_a is not None and not sub_a.empty and "Category" in sub_a.columns:
                    for _, crow in sub_a.iterrows():
                        cat = str(crow.get("Category", ""))
                        rp = str(crow.get("Region_or_Pair", ""))
                        if cat == "Posterior Hot Zone":
                            for c in ("Posterior_SWA_1_4_uV2", "Posterior_HF_20_45_uV2", "Posterior_HotZone_Index"):
                                v = _safe_float(crow.get(c))
                                if v is not None:
                                    d[c] = round(v, 4)
                        elif cat == "Hemispheric Pair" and rp:
                            for bn in asym_bands:
                                v = _safe_float(crow.get(f"{bn}_Index"))
                                if v is not None:
                                    d[f"Asym_{rp}_{bn}"] = round(v, 4)
                        elif cat == "Anterior-Posterior" and rp:
                            for bn in asym_bands:
                                v = _safe_float(crow.get(f"{bn}_Index"))
                                if v is not None:
                                    d[f"AP_{rp}_{bn}"] = round(v, 4)
            if has_conn:
                sub_c = cn_map.get(k)
                if sub_c is not None and not sub_c.empty:
                    r0 = sub_c.iloc[0].to_dict()
                    for c in ("Posterior_SWA_1_4_uV2", "Posterior_HF_20_45_uV2", "Posterior_HotZone_Index"):
                        if d.get(c) is None and r0.get(c) is not None:
                            v = _safe_float(r0.get(c))
                            if v is not None:
                                d[c] = round(v, 4)
                    for wc in wpli_cols:
                        v = _safe_float(r0.get(wc))
                        if v is not None:
                            d[wc] = round(v, 4)

        eff_hz_cols = [c for c in hz_out_cols if any(v.get(c) is not None for v in hz_vals_all)]
        _register_section("Asymmetry, Hot Zone & wPLI", eff_hz_cols, hz_vals_all)

    # --- Section 10: Physiology ---
    if "physiology" in sel and grouped.get("physiology"):
        ph_map = grouped["physiology"]
        ph_skip = {"Participant", "Night_Condition", "Recording", "Awakening", "QC_Flag", "Overrides_Applied"}
        phys_col_rename = {
            "Mean_Breathing_Rate_bpm": "Mean_Breathing_Rate_br_min",
            "Resp_Delta_bpm": "Resp_Delta_br_min",
        }
        ph_raw_to_dst: list[tuple[str, str]] = []
        seen_ph_dst: set[str] = set()
        for sub in ph_map.values():
            for c in sub.columns:
                if c in ph_skip:
                    continue
                dst = phys_col_rename.get(c, c)
                if dst not in seen_ph_dst:
                    seen_ph_dst.add(dst)
                    ph_raw_to_dst.append((c, dst))
        ph_cols = [dst for _, dst in ph_raw_to_dst]
        ph_vals_all: list[dict[str, Any]] = []
        for k in key_order:
            sub = ph_map.get(k)
            if sub is not None and not sub.empty:
                r0 = sub.iloc[0].to_dict()
                ph_vals_all.append({dst: r0.get(src) for src, dst in ph_raw_to_dst})
            else:
                ph_vals_all.append({})
        _register_section("Physiology", ph_cols, ph_vals_all)

    ordered_cols = [c for _, cols in sections for c in cols]
    wide_df = pd.DataFrame(row_records, columns=ordered_cols)
    return wide_df, sections, flagged_rows


def build_single_sheet_wide_xlsx_bytes(
    df: pd.DataFrame,
    sections: list[tuple[str, list[str]]],
    flagged_rows: list[bool] | None = None,
    sheet_name: str = "Onera_Wide",
) -> bytes:
    """Build a polished single-sheet OOXML .xlsx workbook with merged section banners,
    thick vertical section boundary borders, frozen panes at C3, and rose QC-flagged rows."""
    if df is None or df.empty or not sections:
        df = pd.DataFrame({"Notice": ["No rows available"]})
        sections = [("Onera", ["Notice"])]
        flagged_rows = [False]

    cols = [str(c) for c in df.columns]
    n_cols = len(cols)
    n_rows = len(df)
    flags = flagged_rows if (flagged_rows is not None and len(flagged_rows) == n_rows) else [False] * n_rows

    safe_sheet = re.sub(r"[\[\]:*?/\\]+", "_", str(sheet_name or "Onera_Wide")).strip()[:31] or "Onera_Wide"

    # Map each column index -> section index and whether it starts a section (> 0)
    col_sec_idx: list[int] = []
    col_starts_sec: list[bool] = []
    sec_spans: list[tuple[int, int, str, int]] = []  # (c0, c1, title, sec_idx)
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

    # Fallback if mismatch
    while len(col_sec_idx) < n_cols:
        col_sec_idx.append(max(0, len(sec_spans) - 1))
        col_starts_sec.append(False)

    # Build styles dynamically for the palette fills + medium left borders:
    # Fonts: 0=body, 1=banner bold centered, 2=varheader bold, 3=flagged body
    # Fills: 0=none, 1=gray125, 2=varheader (#F8FAFC), 3=flagged rose (#FDE8EA), 4..9=pastel section fills
    # Borders: 0=none, 1=medLeft only, 2=thinBottom, 3=thinBottom+medLeft, 4=flaggedBottom, 5=flaggedBottom+medLeft
    n_pal = len(_PASTEL_SECTION_FILLS)
    fill_xml_parts = [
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

    # CellXfs mapping:
    # 0: normal body (no left border)
    # 1: normal body + medium left border
    # 2: flagged row body (no left border)
    # 3: flagged row body + medium left border
    # 4: variable header Row 2 (no left border)
    # 5: variable header Row 2 + medium left border
    # 6 + 2*p: banner Row 1 palette p (no left border)
    # 6 + 2*p + 1: banner Row 1 palette p + medium left border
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

    # Column widths (auto-fitted from variable names, banner spans, and cell contents)
    col_widths = [max(10, min(38, len(c) + 4)) for c in cols]
    for c0, c1, title, _ in sec_spans:
        span_len = max(1, c1 - c0 + 1)
        cur_span_w = sum(col_widths[c0 : c1 + 1])
        need_w = len(title) + 6
        if cur_span_w < need_w:
            extra = math.ceil((need_w - cur_span_w) / span_len)
            for ci in range(c0, c1 + 1):
                col_widths[ci] = min(38, col_widths[ci] + extra)

    row_xml_parts: list[str] = []

    # Row 1: Merged section banners (every cell in merge gets style so fills & borders render across span)
    row1_cells: list[str] = []
    merge_refs: list[str] = []
    for c0, c1, title, si in sec_spans:
        p_idx = si % n_pal
        if c1 > c0:
            merge_refs.append(f'<mergeCell ref="{_xl_col_name(c0)}1:{_xl_col_name(c1)}1"/>')
        for ci in range(c0, c1 + 1):
            ref = f"{_xl_col_name(ci)}1"
            s_idx = 6 + 2 * p_idx + (1 if col_starts_sec[ci] else 0)
            if ci == c0:
                row1_cells.append(f'<c r="{ref}" s="{s_idx}" t="inlineStr"><is><t>{xml_escape(title)}</t></is></c>')
            else:
                row1_cells.append(f'<c r="{ref}" s="{s_idx}"/>')
    row_xml_parts.append(f'<row r="1" ht="22" customHeight="1">{"".join(row1_cells)}</row>')

    # Row 2: Variable names
    row2_cells: list[str] = []
    for ci, col_name in enumerate(cols):
        ref = f"{_xl_col_name(ci)}2"
        s_idx = 5 if col_starts_sec[ci] else 4
        row2_cells.append(f'<c r="{ref}" s="{s_idx}" t="inlineStr"><is><t>{xml_escape(col_name)}</t></is></c>')
    row_xml_parts.append(f'<row r="2" ht="19" customHeight="1">{"".join(row2_cells)}</row>')

    # Rows 3+: Awakening rows
    for ri, row_vals in enumerate(df.itertuples(index=False, name=None), start=3):
        is_flagged = bool(flags[ri - 3])
        cells_xml: list[str] = []
        for ci, val in enumerate(row_vals):
            ref = f"{_xl_col_name(ci)}{ri}"
            has_left = col_starts_sec[ci]
            if is_flagged:
                s_idx = 3 if has_left else 2
            else:
                s_idx = 1 if has_left else 0
            s_attr = f' s="{s_idx}"' if s_idx > 0 else ""

            if val is None:
                if s_attr:
                    cells_xml.append(f'<c r="{ref}"{s_attr}/>')
                continue
            if isinstance(val, (bool, np.bool_)):
                cells_xml.append(f'<c r="{ref}"{s_attr} t="b"><v>{1 if val else 0}</v></c>')
            elif isinstance(val, (int, np.integer)):
                s_val = str(int(val))
                col_widths[ci] = max(col_widths[ci], min(38, len(s_val) + 3))
                cells_xml.append(f'<c r="{ref}"{s_attr}><v>{s_val}</v></c>')
            elif isinstance(val, (float, np.floating)):
                f_val = float(val)
                if not math.isfinite(f_val):
                    if s_attr:
                        cells_xml.append(f'<c r="{ref}"{s_attr}/>')
                    continue
                s_val = repr(round(f_val, 8))
                col_widths[ci] = max(col_widths[ci], min(38, len(s_val) + 3))
                cells_xml.append(f'<c r="{ref}"{s_attr}><v>{s_val}</v></c>')
            else:
                if pd.isna(val):
                    if s_attr:
                        cells_xml.append(f'<c r="{ref}"{s_attr}/>')
                    continue
                s_val = str(val)
                col_widths[ci] = max(col_widths[ci], min(38, len(s_val) + 3))
                cells_xml.append(f'<c r="{ref}"{s_attr} t="inlineStr"><is><t>{xml_escape(s_val)}</t></is></c>')
        row_xml_parts.append(f'<row r="{ri}">{"".join(cells_xml)}</row>')

    cols_xml = "".join(
        f'<col min="{i + 1}" max="{i + 1}" width="{w}" customWidth="1"/>'
        for i, w in enumerate(col_widths)
    )
    merge_xml = f'<mergeCells count="{len(merge_refs)}">{"".join(merge_refs)}</mergeCells>' if merge_refs else ""
    dim_ref = f"A1:{_xl_col_name(max(0, n_cols - 1))}{max(2, n_rows + 2)}"
    ws_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<dimension ref="{dim_ref}"/>'
        '<sheetViews><sheetView tabSelected="1" workbookViewId="0">'
        '<pane xSplit="2" ySplit="2" topLeftCell="C3" activePane="bottomRight" state="frozen"/>'
        '</sheetView></sheetViews>'
        '<sheetFormatPr defaultRowHeight="15"/>'
        f'<cols>{cols_xml}</cols>'
        f'<sheetData>{"".join(row_xml_parts)}</sheetData>'
        f'{merge_xml}'
        '</worksheet>'
    )

    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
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
        f'<sheets><sheet name="{xml_escape(safe_sheet)}" sheetId="1" r:id="rId1"/></sheets>'
        '</workbook>'
    )
    workbook_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
        '</Relationships>'
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", root_rels)
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", workbook_rels)
        zf.writestr("xl/styles.xml", styles_xml)
        zf.writestr("xl/worksheets/sheet1.xml", ws_xml)
    return buf.getvalue()
