"""Stats-ready Single-Sheet Wide Table builder (1 row per awakening).

Normalizes variable names to ASCII snake_case (``uV2``, ``_pct``, ``_per_min``, ``1f``,
leading-digit ``v_`` prefix, case-insensitive deduplication), preserves recording order
with integer-sorted 1-based awakenings, supports ``summary`` vs ``all_channels`` scopes,
and preserves/falls back to ``*_br_min`` breathing-rate naming to disambiguate from cardiac BPM.
"""

from __future__ import annotations

import math
import re
from typing import Any

import numpy as np
import pandas as pd

from .core import classify_eeg_region
from .xlsx_writer import build_single_sheet_wide_xlsx_bytes

__all__ = [
    "build_wide_awakening_table",
    "build_single_sheet_wide_xlsx_bytes",
]


def _clean_var_name(raw: Any) -> str:
    """Normalize a column, channel, or band name into ASCII snake_case (prefixing digits with ``v_``)."""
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
    """Convert ``val`` to a finite ``float``, or ``None`` if invalid/non-finite."""
    if val is None:
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _safe_int(val: Any) -> int | None:
    """Convert ``val`` to a rounded ``int``, or ``None`` if non-finite."""
    f = _safe_float(val)
    if f is None:
        return None
    return int(round(f))


def _parse_wake_alignment_sec(val: Any) -> float | None:
    """Parse ``Wake Alignment (s)`` (``"unchanged" -> 0.0``, optional trailing ``"s"``) to seconds (3 dec) or ``None``."""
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
    """Build normalized composite awakening key (4-tuple in study mode, 2-tuple in single mode; missing ``aw`` defaults to 1)."""
    rec_s = str(rec or "").strip()
    aw_parsed = _safe_int(aw)
    aw_i = 1 if aw_parsed is None else aw_parsed
    if is_study:
        return (str(part or "").strip(), str(night or "").strip(), rec_s, aw_i)
    return (rec_s, aw_i)


def _extract_keys_from_df(df: pd.DataFrame, is_study: bool) -> list[tuple[Any, ...]]:
    """Extract insertion-ordered unique normalized awakening keys from ``df``."""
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
    """Partition ``df`` rows into sub-DataFrames keyed by :func:`_norm_aw_key` preserving row order."""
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
    """Index recording-level whole-night macro statistics for broadcast onto awakening rows."""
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
    """Return OLS linear slope (units/min, 5 dec) and second-minus-first-half mean delta (4 dec), or ``(None, None)`` if ``< 2`` pairs."""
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
    """Return the first non-empty stripped string found across ``candidates`` keys."""
    for col in candidates:
        if col in row_dict and row_dict[col] is not None and not pd.isna(row_dict[col]):
            s = str(row_dict[col]).strip()
            if s:
                return s
    return None


def _is_flagged_str(val: Any) -> bool:
    """Return True if QC/status string starts with ``flagged``, ``error``, or ``fail``."""
    s = str(val or "").strip().lower()
    return s.startswith(("flagged", "error", "fail"))


def _build_id_qc_section(
    key_order: list[tuple[Any, ...]],
    grouped: dict[str, dict[tuple[Any, ...], pd.DataFrame]],
    is_study: bool,
) -> tuple[list[str], list[dict[str, Any]], list[bool]]:
    """Assemble ``ID & QC`` columns, cascading ``qc -> bandpower -> complexity -> any`` and flagging failing rows."""
    id_cols = (
        ["participant", "night_condition", "recording", "awakening", "qc_flag", "Clean_EEG_Epochs", "Total_EEG_Epochs", "Retention_pct", "overrides_applied"]
        if is_study
        else ["recording", "awakening", "Clean_EEG_Epochs", "Total_EEG_Epochs", "Retention_pct", "overrides_applied"]
    )
    id_vals_all: list[dict[str, Any]] = []
    flagged_rows: list[bool] = [False for _ in key_order]
    qc_map = grouped.get("qc") or {}
    bp_map = grouped.get("bandpower") or {}
    comp_map = grouped.get("complexity") or {}

    for ri, k in enumerate(key_order):
        rec_s = k[2] if is_study else k[0]
        aw_i = k[-1]
        d: dict[str, Any] = {"recording": rec_s, "awakening": aw_i}
        if is_study:
            d["participant"] = k[0]
            d["night_condition"] = k[1]
            d["qc_flag"] = None
            d["overrides_applied"] = None

        qc_sub = qc_map.get(k)
        bp_sub = bp_map.get(k)
        comp_sub = comp_map.get(k)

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

        if qc_flag is None:
            for gmap in grouped.values():
                sub = gmap.get(k)
                if sub is not None and not sub.empty and "QC_Flag" in sub.columns:
                    qc_flag = _first_non_empty_str(sub.iloc[0].to_dict(), ("QC_Flag",))
                    if qc_flag:
                        break
        if ov_str is None:
            for gmap in grouped.values():
                sub = gmap.get(k)
                if sub is not None and not sub.empty and "Overrides_Applied" in sub.columns:
                    ov_str = _first_non_empty_str(sub.iloc[0].to_dict(), ("Overrides_Applied",))
                    if ov_str:
                        break

        d["Clean_EEG_Epochs"] = clean_ep
        d["Total_EEG_Epochs"] = tot_ep
        d["Retention_pct"] = round(ret_pct, 1) if ret_pct is not None else None
        if is_study:
            d["qc_flag"] = qc_flag or "OK"
            d["overrides_applied"] = ov_str or "None"
        elif ov_str and ov_str.lower() != "none":
            d["overrides_applied"] = ov_str
        else:
            d["overrides_applied"] = None
        if _is_flagged_str(qc_flag):
            flagged_rows[ri] = True
        id_vals_all.append(d)

    eff_id_cols = [
        c for c in id_cols
        if c in ("participant", "night_condition", "recording", "awakening", "qc_flag")
        or any(v.get(c) is not None for v in id_vals_all)
    ]
    return eff_id_cols, id_vals_all, flagged_rows


def _build_stages_section(
    key_order: list[tuple[Any, ...]],
    st_map: dict[tuple[Any, ...], pd.DataFrame],
) -> tuple[list[str], list[dict[str, Any]]]:
    """Extract pre-awakening stage counts (``Pre_*_ep``) and numeric ``Wake_Alignment_s`` (s)."""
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
                row_st[dst] = _parse_wake_alignment_sec(raw_val) if dst == "Wake_Alignment_s" else raw_val
            st_vals_all.append(row_st)
        else:
            st_vals_all.append({})
    return st_cols, st_vals_all


def _build_macro_section(
    key_order: list[tuple[Any, ...]],
    macro_by_rec: dict[tuple[Any, ...], dict[str, Any]],
    is_study: bool,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Broadcast recording-level macro sleep statistics (min / %) onto matching awakening rows."""
    skip_mac = {"Participant", "Night_Condition", "Recording", "QC_Flag", "Overrides_Applied"}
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
    return mac_cols, mac_vals_all


def _slice_channel_rows(sub: pd.DataFrame) -> pd.DataFrame:
    """Filter out ``Regional Mean`` / ``Region:`` aggregate rows so per-channel means never double-count."""
    if "Row_Type" in sub.columns:
        return sub[sub["Row_Type"] == "Channel"]
    if "Channel" in sub.columns:
        return sub[~sub["Channel"].astype(str).str.startswith("Region:")]
    return sub


def _build_bandpower_section(
    key_order: list[tuple[Any, ...]],
    bp_map: dict[tuple[Any, ...], pd.DataFrame],
    scope_all: bool,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Build ``Bandpower_*``, ``global_*``, regional averages (excluding ``TotalAbsPow``), and optional per-channel columns."""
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
        ch_sub = _slice_channel_rows(sub)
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
    bp_out_cols: list[str] = ["Bandpower_Metric", "Bandpower_Unit", "Bandpower_Aggregation"]
    bp_out_cols.extend(f"global_{bc}" for bc in band_cols)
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
            metric_val = ""
            if "Metric" in sub.columns:
                m_non = [str(v).strip() for v in sub["Metric"].dropna() if str(v).strip()]
                if m_non:
                    metric_val = m_non[0]
            # Infer normalization from legacy boolean `Relative` column when `Metric` is absent.
            if not metric_val and "Relative" in sub.columns:
                r_non = [v for v in sub["Relative"].dropna()]
                if r_non:
                    is_r = str(r_non[0]).strip().lower() in ("true", "1", "yes")
                    metric_val = "Relative Power (%)" if is_r else "Absolute Power (µV²)"
            if not metric_val:
                metric_val = "Absolute Power (µV²)"
            unit_val = "%" if ("relative" in metric_val.lower() or "%" in metric_val) else "µV²"

            agg_val = ""
            if "Aggregation" in sub.columns:
                a_non = [str(v).strip() for v in sub["Aggregation"].dropna() if str(v).strip()]
                if a_non:
                    agg_val = a_non[0]
            if not agg_val:
                agg_val = "Mean"

            d["Bandpower_Metric"] = metric_val
            d["Bandpower_Unit"] = unit_val
            d["Bandpower_Aggregation"] = agg_val

            ch_sub = _slice_channel_rows(sub)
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
    return bp_out_cols, bp_vals_all


def _build_trajectory_section(
    key_order: list[tuple[Any, ...]],
    tr_map: dict[tuple[Any, ...], pd.DataFrame],
) -> tuple[list[str], list[dict[str, Any]]]:
    """Sort bins by ``Bin_Center_min`` and compute ``*_Slope_per_min`` and ``*_Delta`` (stripping ``_Ratio``)."""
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
    return tr_out_cols, tr_vals_all


def _build_aperiodic_section(
    key_order: list[tuple[Any, ...]],
    ap_map: dict[tuple[Any, ...], pd.DataFrame],
    scope_all: bool,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Compute channel-mean ``1/f`` summary metrics and optional per-channel ``Exponent``/``Offset``/``R2``."""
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
    return ap_out_cols, ap_vals_all


def _build_spindles_coupling_section(
    key_order: list[tuple[Any, ...]],
    mi_map: dict[tuple[Any, ...], pd.DataFrame],
    co_map: dict[tuple[Any, ...], pd.DataFrame],
    has_micro: bool,
    has_coup: bool,
    scope_all: bool,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Aggregate spindle/SO stats, weighted complex-vector pooled MVL (``n >= 2``) & phase, ``MA_*``, and optional channel metrics."""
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
                    # Pool per-channel circular resultant vectors weighted by spindle counts: sum(n_k * r_k * e^{i*theta_k}).
                    z_pooled = 0.0 + 0.0j
                    n_pooled = 0.0
                    for _, crow in sub_c.iterrows():
                        c_cnt = _safe_float(crow.get("Coupled_Spindles"))
                        if c_cnt is None or c_cnt <= 0:
                            continue
                        # Upstream leaves MVL=None for single coupled events; true single-vector resultant magnitude is 1.0.
                        r_k = 1.0 if int(round(c_cnt)) == 1 else _safe_float(crow.get("SO_Spindle_MVL"))
                        if r_k is None or not math.isfinite(float(r_k)):
                            continue
                        ang_v = _safe_float(crow.get("Preferred_SO_Phase_deg"))
                        if ang_v is not None and math.isfinite(float(ang_v)):
                            z_pooled += c_cnt * r_k * np.exp(1j * np.radians(ang_v))
                            n_pooled += c_cnt
                        elif abs(float(r_k)) <= 1e-9:
                            # Antipodal channels can yield r_k == 0 with undefined angle while still contributing to denominator weight.
                            n_pooled += c_cnt
                    # Report MVL only when at least 2 pooled events exist (single-event MVL is trivially 1.0).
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
                            # Require >= 2 coupled events per channel since single-event MVL is trivially 1.0.
                            if c_cnt_ch is None or c_cnt_ch < 2:
                                continue
                        vm = _safe_float(crow.get("SO_Spindle_MVL"))
                        if vm is not None:
                            d[f"{ch_n}_SO_Spindle_MVL"] = round(vm, 3)
        sp_vals_all.append(d)
    return sp_out_cols, sp_vals_all


def _build_rem_section(
    key_order: list[tuple[Any, ...]],
    rem_map: dict[tuple[Any, ...], pd.DataFrame],
) -> tuple[list[str], list[dict[str, Any]]]:
    """Extract REM density/phasic metrics from summary sheets or aggregate event rows, dropping empty columns."""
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
    rem_vals_all: list[dict[str, Any]] = []
    for k in key_order:
        d: dict[str, Any] = {}
        sub = rem_map.get(k)
        if sub is not None and not sub.empty:
            # Summary DataFrames carry REMs_Count; event-level tables instead require aggregating per-event rows.
            if "REMs_Count" in sub.columns:
                r0 = sub.iloc[0].to_dict()
                for src, dst in rem_cols_map:
                    if src in r0:
                        d[dst] = r0[src]
            else:
                d["REM_Count"] = int(len(sub))
                if "Amplitude_uV" in sub.columns:
                    vals = pd.to_numeric(sub["Amplitude_uV"], errors="coerce").dropna()
                    d["REM_Mean_Amp_uV"] = round(float(vals.mean()), 1) if not vals.empty else None
                if "Duration_s" in sub.columns:
                    vals = pd.to_numeric(sub["Duration_s"], errors="coerce").dropna()
                    d["REM_Mean_Dur_s"] = round(float(vals.mean()), 3) if not vals.empty else None
                if "Slope_uV_s" in sub.columns:
                    vals = pd.to_numeric(sub["Slope_uV_s"], errors="coerce").dropna()
                    d["REM_Mean_Slope_uV_s"] = round(float(vals.mean()), 1) if not vals.empty else None
        rem_vals_all.append(d)
    eff_rem_cols = [dst for _, dst in rem_cols_map if any(v.get(dst) is not None for v in rem_vals_all)]
    return eff_rem_cols, rem_vals_all


def _build_complexity_section(
    key_order: list[tuple[Any, ...]],
    co_map: dict[tuple[Any, ...], pd.DataFrame],
    scope_all: bool,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Compute channel-mean entropy/LZC/Hjorth metrics and optional per-channel columns (excluding ``Hjorth_Activity_uV2``)."""
    comp_metrics = [
        ("LZC", "LZC_Mean", 4),
        ("Perm_Entropy", "Perm_Entropy_Mean", 4),
        ("Spectral_Entropy", "Spectral_Entropy_Mean", 4),
        ("Hjorth_Activity_uV2", "Hjorth_Activity_Mean_uV2", 2),
        ("Hjorth_Mobility_Hz", "Hjorth_Mobility_Mean_Hz", 4),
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
                f"{ch}_Hjorth_Mobility_Hz",
                f"{ch}_Hjorth_Complexity",
            ])

    co_vals_all: list[dict[str, Any]] = []
    for k in key_order:
        d: dict[str, Any] = {}
        sub = co_map.get(k)
        if sub is not None and not sub.empty:
            for src, dst, nd in comp_metrics:
                src_col = src if src in sub.columns else (
                    "Hjorth_Mobility" if src == "Hjorth_Mobility_Hz" and "Hjorth_Mobility" in sub.columns else None
                )
                if src_col:
                    vals = pd.to_numeric(sub[src_col], errors="coerce").dropna()
                    if not vals.empty:
                        d[dst] = round(float(vals.mean()), nd)
            if scope_all and "Channel" in sub.columns:
                for _, crow in sub.iterrows():
                    ch_n = str(crow["Channel"])
                    for src in ("LZC", "Perm_Entropy", "Spectral_Entropy", "Hjorth_Mobility_Hz", "Hjorth_Complexity"):
                        raw_v = crow.get(src)
                        if raw_v is None and src == "Hjorth_Mobility_Hz":
                            raw_v = crow.get("Hjorth_Mobility")
                        v = _safe_float(raw_v)
                        if v is not None:
                            d[f"{ch_n}_{src}"] = round(v, 4)
        co_vals_all.append(d)
    return co_out_cols, co_vals_all


def _build_asymmetry_connectivity_section(
    key_order: list[tuple[Any, ...]],
    as_map: dict[tuple[Any, ...], pd.DataFrame],
    cn_map: dict[tuple[Any, ...], pd.DataFrame],
    has_asym: bool,
    has_conn: bool,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Pivot Posterior Hot Zone, Hemispheric Pair, AP gradients (``SWA/Theta/Alpha/Beta``), and ``dwPLI^2`` connectivity."""
    hz_out_cols: list[str] = [
        "Posterior_SWA_1_4_uV2",
        "Posterior_HF_20_45_uV2",
        "Posterior_HotZone_Index",
    ]
    hz_vals_all: list[dict[str, Any]] = [{} for _ in key_order]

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
                if (c.endswith("_dwPLI2") or c.endswith("_wPLI")) and c not in wpli_cols:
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
                # Fall back to connectivity sheet's Hot Zone columns when asymmetry was omitted.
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
    return eff_hz_cols, hz_vals_all


def _build_physiology_section(
    key_order: list[tuple[Any, ...]],
    ph_map: dict[tuple[Any, ...], pd.DataFrame],
) -> tuple[list[str], list[dict[str, Any]]]:
    """Extract ECG/HRV, EMG atonia/twitch, and respiration columns (retaining ``*_br_min`` fallback for legacy tables)."""
    ph_skip = {"Participant", "Night_Condition", "Recording", "Awakening", "QC_Flag", "Overrides_Applied"}
    # Legacy fallback in case an older physiology table still carries *_bpm breathing columns.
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
    return ph_cols, ph_vals_all


def build_wide_awakening_table(
    sheets_map: dict[str, pd.DataFrame],
    selected_groups: list[str] | None = None,
    wide_scope: str = "summary",
    is_study: bool = False,
) -> tuple[pd.DataFrame, list[tuple[str, list[str]]], list[bool]]:
    """Build a 1-row-per-awakening wide DataFrame and section column metadata.

    ``selected_groups`` selects included module sections (``None`` or empty selects all
    available sheets; ``ID & QC`` is always included); ``wide_scope`` may be ``"summary"``
    or ``"all_channels"``. Sorts rows by first-seen recording order and integer awakening.

    Returns:
        ``(wide_df, sections, flagged_rows)`` where ``sections`` is an ordered list of
        ``(banner_title, [col_names...])`` with zero blank spacer columns.
    """
    scope_all = str(wide_scope or "summary").strip().lower() == "all_channels"
    sel = set(selected_groups) if selected_groups else set(sheets_map.keys())

    key_order: list[tuple[Any, ...]] = []
    seen_keys: set[tuple[Any, ...]] = set()
    priority_sheets = [
        "qc", "stages", "bandpower", "aperiodic", "trajectory",
        "micro", "coupling", "rem", "complexity", "asymmetry",
        "connectivity", "physiology",
    ]
    for sk in priority_sheets:
        for k in _extract_keys_from_df(sheets_map.get(sk), is_study):
            if k not in seen_keys:
                seen_keys.add(k)
                key_order.append(k)

    if not key_order:
        return pd.DataFrame(), [], []

    # Sort rows by first-seen recording order while numerically sorting awakenings within each recording.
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

    row_records: list[dict[str, Any]] = [{} for _ in key_order]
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

    eff_id_cols, id_vals_all, flagged_rows = _build_id_qc_section(key_order, grouped, is_study)
    _register_section("ID & QC", eff_id_cols, id_vals_all)

    if "stages" in sel and grouped.get("stages"):
        _register_section("Stages", *_build_stages_section(key_order, grouped["stages"]))

    if "macro" in sel and macro_by_rec:
        _register_section("Whole-Night Macro", *_build_macro_section(key_order, macro_by_rec, is_study))

    if "bandpower" in sel and grouped.get("bandpower"):
        _register_section("Spectral Bandpower", *_build_bandpower_section(key_order, grouped["bandpower"], scope_all))

    if "trajectory" in sel and grouped.get("trajectory"):
        _register_section("Time Trajectory", *_build_trajectory_section(key_order, grouped["trajectory"]))

    if "aperiodic" in sel and grouped.get("aperiodic"):
        _register_section("Aperiodic 1/f", *_build_aperiodic_section(key_order, grouped["aperiodic"], scope_all))

    has_micro = "micro" in sel and bool(grouped.get("micro"))
    has_coup = "coupling" in sel and bool(grouped.get("coupling"))
    if has_micro or has_coup:
        _register_section(
            "Spindles & SO",
            *_build_spindles_coupling_section(
                key_order,
                grouped.get("micro") or {},
                grouped.get("coupling") or {},
                has_micro,
                has_coup,
                scope_all,
            ),
        )

    if "rem" in sel and grouped.get("rem"):
        _register_section("REM Density", *_build_rem_section(key_order, grouped["rem"]))

    if "complexity" in sel and grouped.get("complexity"):
        _register_section("Complexity", *_build_complexity_section(key_order, grouped["complexity"], scope_all))

    has_asym = "asymmetry" in sel and bool(grouped.get("asymmetry"))
    has_conn = "connectivity" in sel and bool(grouped.get("connectivity"))
    if has_asym or has_conn:
        _register_section(
            "Asymmetry, Hot Zone & dwPLI²",
            *_build_asymmetry_connectivity_section(
                key_order,
                grouped.get("asymmetry") or {},
                grouped.get("connectivity") or {},
                has_asym,
                has_conn,
            ),
        )

    if "physiology" in sel and grouped.get("physiology"):
        _register_section("Physiology", *_build_physiology_section(key_order, grouped["physiology"]))

    ordered_cols = [c for _, cols in sections for c in cols]
    wide_df = pd.DataFrame(row_records, columns=ordered_cols)
    return wide_df, sections, flagged_rows
