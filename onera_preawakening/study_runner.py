"""Stateless, lock-free multi-subject Batch Study orchestration and result serialization.

Invariants & units:
- Per-recording failures in :func:`process_single_study_recording` are isolated into an
  ``"error"`` dict with a synthetic ``Awakening=0``, ``QC_Flag="Error"`` row so remaining
  study recordings still complete.
- Per-recording ``rec_override`` values supersede ``global_cfg``; effective sampling rate
  precedence is ``ov["fs"] -> detect_marker_fs -> detect_raw_fs -> global_cfg["fs"] -> 500.0`` Hz.
- Produces all 13 ``STUDY_SHEET_LABELS`` DataFrames tagged with ``Participant``,
  ``Night_Condition``, ``QC_Flag``, and ``Overrides_Applied``.
- Units: Hz (``l_freq``, ``h_freq``, ``notch_freq``, ``fs``), s (``epoch_len``,
  ``snap_wake_tol_sec``, ``rem_dur_min``/``max``), min (``window_min``, ``tst_min``),
  uV (``flat_uv``, ``ptp_uv``, ``emg_uv``, ``rem_min_amp_uv``), uV/ms (``step_uv_ms``),
  and % (``se_pct``, ``overall_clean_pct``, ``min_clean_pct``).
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
import copy
import datetime
from pathlib import Path
import re
from typing import Any

import mne
import numpy as np
import pandas as pd

from onera_common.eeg_shared import read_raw_eeg
from onera_common.paths import default_start_dir

from .awakening_pipeline import process_awakening_segment
from .core import (
    DEFAULT_REF_CANDIDATES,
    df_to_records,
    parse_participant_and_night,
    resolve_selected_bands,
    sanitize_json_value,
)
from .dsp_core import (
    ARTIFACT_CRITERIA_SPECS,
    build_file_fingerprint,
    build_preprocess_cache_key,
    get_disabled_artifact_criteria,
    normalize_artifact_config,
    preprocess_awakening_segments,
    resolve_effective_marker_fs,
    resolve_study_preprocess_config,
)
from .export_manager import STUDY_SHEET_LABELS
from .extended_analysis import compute_whole_night_rem_density, resolve_eog_channels
from .io_markers import (
    analyze_sleep_stages,
    compute_whole_night_hypnogram_payload,
    detect_marker_fs,
    detect_raw_fs,
    scan_marker_label_counts_fast,
)


def build_override_audit_str(global_cfg: dict[str, Any], rec_ov: dict[str, Any] | None) -> str:
    """Format ``" · "``-joined audit summary comparing ``rec_ov`` against ``global_cfg``.

    Compares numeric settings (Hz, s, min, uV, uV/ms) with ``1e-6`` tolerance; returns
    ``""`` when no overrides are present.
    """
    if not rec_ov:
        return ""
    parts: list[str] = []
    g_prep = global_cfg.get("preprocess_config", {})
    g_art = global_cfg.get("artifact_config", {})
    g_tgt = global_cfg.get("target_config", {})
    g_ep = float(global_cfg.get("epoch_len", 4.0))

    if "bad_channels" in rec_ov and list(rec_ov["bad_channels"]) != list(g_prep.get("bad_channels", [])):
        b = rec_ov["bad_channels"]
        parts.append(f"Excluded: {', '.join(b) if b else 'None'}")
    if "interp_channels" in rec_ov and list(rec_ov["interp_channels"]) != list(g_prep.get("interp_channels", [])):
        ic = rec_ov["interp_channels"]
        parts.append(f"Interpolated: {', '.join(ic) if ic else 'None'}")
    if "ref_channels" in rec_ov and list(rec_ov["ref_channels"]) != list(g_prep.get("ref_channels", [])):
        rc = rec_ov["ref_channels"]
        parts.append(f"Ref: {', '.join(rc) if rc else 'Native'}")
    if (
        ("l_freq" in rec_ov and abs(float(rec_ov["l_freq"]) - float(g_prep.get("l_freq", 0.3))) > 1e-6)
        or ("h_freq" in rec_ov and abs(float(rec_ov["h_freq"]) - float(g_prep.get("h_freq", 45.0))) > 1e-6)
    ):
        lf = rec_ov.get("l_freq", g_prep.get("l_freq", 0.3))
        hf = rec_ov.get("h_freq", g_prep.get("h_freq", 45.0))
        parts.append(f"Filters: {lf:g}–{hf:g} Hz")
    if "notch_freq" in rec_ov and abs(float(rec_ov["notch_freq"]) - float(g_prep.get("notch_freq", 50.0))) > 1e-6:
        parts.append(f"Notch: {float(rec_ov['notch_freq']):g} Hz")
    if "epoch_len" in rec_ov and abs(float(rec_ov["epoch_len"]) - g_ep) > 1e-6:
        parts.append(f"Epoch: {float(rec_ov['epoch_len']):g} s")
    for _, en_k, val_k, val_lbl, dis_lbl, default_v in ARTIFACT_CRITERIA_SPECS:
        g_en = bool(g_art.get(en_k, True))
        r_en = bool(rec_ov[en_k]) if en_k in rec_ov else g_en
        g_v = float(g_art.get(val_k, default_v))
        r_v = float(rec_ov[val_k]) if val_k in rec_ov else g_v
        if r_en != g_en:
            parts.append(f"{dis_lbl}: Disabled" if not r_en else f"{dis_lbl}: Enabled ({r_v:g})")
        elif r_en and val_k in rec_ov and abs(r_v - g_v) > 1e-6:
            parts.append(f"{val_lbl}: {r_v:g}")
    if "window_min" in rec_ov and abs(float(rec_ov["window_min"]) - float(g_tgt.get("window_min", 10.0))) > 1e-6:
        parts.append(f"Win: {float(rec_ov['window_min']):g} min")
    if "awake_marker" in rec_ov and str(rec_ov["awake_marker"]) != str(g_tgt.get("awake_marker", "")):
        parts.append(f"Marker: {rec_ov['awake_marker']}")
    if "event_markers" in rec_ov and list(rec_ov["event_markers"] or []) != list(g_tgt.get("event_markers") or []):
        em = list(rec_ov["event_markers"] or [])
        parts.append(f"Events: {', '.join(em) if em else 'None'}")
    if "snap_to_wake" in rec_ov and bool(rec_ov["snap_to_wake"]) != bool(g_tgt.get("snap_to_wake", False)):
        parts.append("Wake Snap: On" if rec_ov["snap_to_wake"] else "Wake Snap: Off")
    if (
        "snap_wake_tol_sec" in rec_ov
        and abs(float(rec_ov["snap_wake_tol_sec"]) - float(g_tgt.get("snap_wake_tol_sec", 60.0))) > 1e-6
    ):
        parts.append(f"Snap Tol: {float(rec_ov['snap_wake_tol_sec']):g} s")
    # Always emit fs and rem_min_amp_uv when present in rec_ov: fs is diffed against per-file
    # detected_session_fs at commit time, and rem_min_amp_uv is stored only when diverging from global.
    if "fs" in rec_ov:
        parts.append(f"FS: {float(rec_ov['fs']):g} Hz")
    g_rem = global_cfg.get("rem_config") or {}
    if "rem_eog_ch1" in rec_ov or "rem_eog_ch2" in rec_ov:
        c1 = rec_ov.get("rem_eog_ch1", g_rem.get("eog_ch1", "AUTO"))
        c2 = rec_ov.get("rem_eog_ch2", g_rem.get("eog_ch2", "AUTO"))
        parts.append(f"EOG: {c1}/{c2}" if c2 else f"EOG: {c1}")
    if "rem_min_amp_uv" in rec_ov:
        parts.append(f"REM ≥ {float(rec_ov['rem_min_amp_uv']):g} µV")
    if (
        ("rem_dur_min" in rec_ov and abs(float(rec_ov["rem_dur_min"]) - float(g_rem.get("dur_min", 0.3))) > 1e-6)
        or ("rem_dur_max" in rec_ov and abs(float(rec_ov["rem_dur_max"]) - float(g_rem.get("dur_max", 1.2))) > 1e-6)
    ):
        dmin = float(rec_ov.get("rem_dur_min", g_rem.get("dur_min", 0.3)))
        dmax = float(rec_ov.get("rem_dur_max", g_rem.get("dur_max", 1.2)))
        parts.append(f"REM Dur: {dmin:g}–{dmax:g} s")
    if "rem_only" in rec_ov and bool(rec_ov["rem_only"]) != bool(g_rem.get("rem_only", True)):
        parts.append("REM-only" if rec_ov["rem_only"] else "All stages")
    g_phys = global_cfg.get("physiology_config") or {}
    for k, lbl in (("phys_ecg_ch", "ECG"), ("phys_emg_ch", "EMG"), ("phys_resp_ch", "Resp")):
        if k in rec_ov and rec_ov[k] != g_phys.get(k.replace("phys_", ""), "AUTO"):
            parts.append(f"{lbl}: {rec_ov[k]}")
    return " · ".join(parts)


def build_export_audit_str(
    global_cfg: dict[str, Any],
    rec_ov: dict[str, Any] | None,
    eff_art_cfg: dict[str, Any] | None = None,
) -> str:
    """Format export ``Overrides_Applied`` string including globally disabled artifact criteria."""
    rec_audit = build_override_audit_str(global_cfg, rec_ov)
    g_art = global_cfg.get("artifact_config") or {}
    eff_art = normalize_artifact_config(eff_art_cfg if eff_art_cfg is not None else g_art)
    extra: list[str] = []
    for _, en_k, _, _, dis_lbl, _ in ARTIFACT_CRITERIA_SPECS:
        g_en = bool(g_art.get(en_k, True))
        if (not g_en) and (not eff_art[en_k]):
            extra.append(f"{dis_lbl}: Disabled (Global)")
    parts = ([rec_audit] if rec_audit else []) + extra
    return " · ".join(parts)


def build_study_catalog_entries(
    recording_catalog: dict[str, dict[str, Any]],
    study_results: dict[str, dict[str, Any]],
    study_overrides: dict[str, dict[str, Any]],
    global_cfg: dict[str, Any],
    selected_keys: list[str] | set[str] | None = None,
) -> list[dict[str, Any]]:
    """Build Batch Study checklist rows from cached scan metadata, with lazy I/O fallback.

    Uses cached ``study_results[rec_key]["n_awakenings"]`` first, then cached
    ``sess["label_counts"]`` populated during directory scanning so switching between
    Single Recording and Batch Export performs zero disk I/O. Falls back to lazy header
    and fast marker I/O only when ``label_counts`` is absent. When ``selected_keys`` is
    ``None`` or empty, ``checked`` defaults to ``has_raw``.
    """
    entries: list[dict[str, Any]] = []
    sel_set = set(selected_keys) if selected_keys else None
    global_awake = str((global_cfg.get("target_config") or {}).get("awake_marker") or "Start_DreamReport")
    for rec_key, sess in recording_catalog.items():
        label = str(sess.get("label") or rec_key)
        participant, night = parse_participant_and_night(rec_key, label)
        raw_path = sess.get("raw_path") or sess.get("vhdr_path")
        marker_path = sess.get("marker_path")
        ov = study_overrides.get(rec_key)
        audit = build_override_audit_str(global_cfg, ov)
        prev_res = study_results.get(rec_key)
        eff_awake = str((ov or {}).get("awake_marker") or global_awake)
        cached_counts = sess.get("label_counts")

        if isinstance(cached_counts, dict):
            has_raw = bool(sess.get("has_raw")) if "has_raw" in sess else bool(raw_path is not None)
            det_fs = sess.get("detected_fs")
            n_ch = int(sess.get("n_channels") or 0)
            n_markers = int(sess.get("n_markers", len(cached_counts)))
            if prev_res and prev_res.get("n_awakenings") is not None:
                n_aw = int(prev_res["n_awakenings"])
            else:
                n_aw = int(cached_counts.get(eff_awake, 0))
        else:
            has_raw = bool(raw_path is not None and Path(raw_path).is_file())
            det_fs = detect_marker_fs(marker_path)
            n_ch = 0
            if has_raw and raw_path is not None:
                try:
                    hdr = read_raw_eeg(raw_path, preload=False)
                    n_ch = len(hdr.ch_names)
                    if det_fs is None:
                        det_fs = detect_raw_fs(raw_path, raw_hdr=hdr)
                except Exception:
                    n_ch = 0
            fs_scan, counts = scan_marker_label_counts_fast(
                marker_path,
                raw_path=raw_path,
                vmrk_path=sess.get("vmrk_path"),
            )
            if det_fs is None:
                det_fs = fs_scan
            n_markers = len(counts)
            if prev_res and prev_res.get("n_awakenings") is not None:
                n_aw = int(prev_res["n_awakenings"])
            else:
                n_aw = int(counts.get(eff_awake, 0))

        checked = (rec_key in sel_set) if sel_set is not None else has_raw
        entries.append({
            "recording_key": rec_key,
            "label": label,
            "participant": participant,
            "night": night,
            "has_raw": has_raw,
            "checked": bool(checked),
            "raw_name": Path(raw_path).name if raw_path is not None else None,
            "marker_format": sess.get("marker_format", "markers"),
            "n_channels": n_ch,
            "detected_fs": det_fs,
            "n_markers": n_markers,
            "n_awakenings": n_aw,
            "has_overrides": bool(audit),
            "overrides_applied": audit,
            "last_status": prev_res.get("status") if prev_res else None,
            "last_clean_pct": prev_res.get("overall_clean_pct") if prev_res else None,
            "last_n_awakenings": prev_res.get("n_awakenings") if prev_res else None,
            "last_n_flagged": prev_res.get("n_flagged") if prev_res else None,
        })
    return entries


def compute_default_hypno_markers(
    df_markers: pd.DataFrame,
    awake_marker: str,
    event_markers: Sequence[str] | None = None,
) -> tuple[list[str], list[str]]:
    """Extract sorted non-stage labels and default overlay markers for the hypnogram."""
    if df_markers.empty or "Type" not in df_markers.columns:
        return [], []
    non_stage = df_markers[
        ~df_markers["Type"].str.contains("Sleep Stage|New Segment", case=False, na=False)
    ]
    night_labels = [
        str(m).strip()
        for m in non_stage["Description"].dropna().unique().tolist()
        if str(m).strip() != ""
    ]
    events_set = set(event_markers or ())
    default_hyp = [m for m in night_labels if m == awake_marker or m in events_set]
    return night_labels, default_hyp


def build_wake_snap_summary(
    awakenings: pd.DataFrame,
    *,
    snap_to_wake: bool,
    snap_tol_sec: float,
) -> dict[str, Any]:
    """Summarize how many awakenings snapped to a nearby Sleep Stage W onset."""
    n_total = int(len(awakenings)) if awakenings is not None else 0
    if snap_to_wake and awakenings is not None and not awakenings.empty and "Wake_Snapped" in awakenings.columns:
        sn_mask = awakenings["Wake_Snapped"].astype(bool)
        n_sn = int(sn_mask.sum())
        abs_shifts = [abs(float(v)) for v in awakenings.loc[sn_mask, "Wake_Snap_Sec"].tolist()]
        return {
            "enabled": True,
            "n_total": n_total,
            "n_snapped": n_sn,
            "max_snap_sec": float(snap_tol_sec),
            "median_abs_shift_sec": round(float(np.median(abs_shifts)), 1) if abs_shifts else 0.0,
        }
    return {
        "enabled": bool(snap_to_wake),
        "n_total": n_total,
        "n_snapped": 0,
        "max_snap_sec": float(snap_tol_sec),
        "median_abs_shift_sec": 0.0,
    }


def build_recording_staging_key(
    *,
    raw_path: Path | str | None,
    marker_path: Path | str | None,
    raw_vmrk_path: Path | str | None,
    rec_label: str,
    fs: float,
    awake_marker: str,
    window_min: float,
    event_markers: Sequence[str] | None,
    snap_to_wake: bool,
    snap_wake_tol_sec: float,
    hypno_markers: Sequence[str] | None = None,
) -> tuple[Any, ...] | None:
    """Build strict fingerprint key for cached marker parsing, staging, and hypnogram payloads."""
    try:
        raw_fp = build_file_fingerprint(raw_path, include_companion=True) if raw_path is not None else None
        marker_fp = build_file_fingerprint(marker_path) if marker_path is not None else None
        vmrk_fp = build_file_fingerprint(raw_vmrk_path) if raw_vmrk_path is not None else None
    except OSError:
        return None
    snap_on = bool(snap_to_wake)
    return (
        raw_fp,
        marker_fp,
        vmrk_fp,
        str(rec_label or ""),
        round(float(fs), 6),
        str(awake_marker or ""),
        round(float(window_min), 6),
        tuple(str(e) for e in (event_markers or ())),
        snap_on,
        round(float(snap_wake_tol_sec), 6) if snap_on else 0.0,
        tuple(str(m) for m in hypno_markers) if hypno_markers is not None else None,
    )


def _tag_study_df(df_in: pd.DataFrame | None, participant: str, night: str) -> pd.DataFrame:
    """Return copy of ``df_in`` with ``Participant`` and ``Night_Condition`` prepended (empty if ``None``/empty)."""
    if df_in is None or df_in.empty:
        return pd.DataFrame()
    out = df_in.copy()
    # Insert Night_Condition before Participant at column 0 so Participant ends up at column 0.
    if "Night_Condition" not in out.columns:
        out.insert(0, "Night_Condition", night)
    if "Participant" not in out.columns:
        out.insert(0, "Participant", participant)
    return out


def process_single_study_recording(
    *,
    rec_key: str,
    sess: dict[str, Any],
    global_cfg: dict[str, Any],
    rec_override: dict[str, Any] | None,
    qc_cfg: dict[str, Any],
    preloaded_segments: list[mne.io.BaseRaw] | None = None,
    preloaded_prep_res: dict[str, Any] | None = None,
    prep_cache_get: Callable[[tuple[Any, ...]], dict[str, Any] | None] | None = None,
    prep_cache_put: Callable[..., None] | None = None,
    staging_cache_get: Callable[[tuple[Any, ...]], dict[str, Any] | None] | None = None,
    staging_cache_put: Callable[[tuple[Any, ...], dict[str, Any]], None] | None = None,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Run preprocessing and all 13 Batch Study sheets for one recording without raising.

    Reuses ``preloaded_segments`` (from drill-down) only when its length matches
    ``awakenings``. Evaluates per-awakening QC against ``min_clean_pct`` (%) and
    ``min_clean_epochs``. Returns ``status: "ok" | "flagged" | "error"``; success
    results include ``group_cache`` for group figures, whereas errors emit a synthetic
    ``Awakening=0`` row in ``dfs["qc"]`` without ``group_cache``.
    """
    label = str(sess.get("label") or rec_key)
    participant, night = parse_participant_and_night(rec_key, label)
    ov = rec_override or {}
    g_art = normalize_artifact_config(global_cfg.get("artifact_config"))
    ep_dur = float(ov.get("epoch_len", global_cfg.get("epoch_len", 4.0)))
    eff_art_cfg: dict[str, Any] = {
        "flat_uv": float(ov.get("flat_uv", g_art["flat_uv"])),
        "ptp_uv": float(ov.get("ptp_uv", g_art["ptp_uv"])),
        "step_uv_ms": float(ov.get("step_uv_ms", g_art["step_uv_ms"])),
        "emg_uv": float(ov.get("emg_uv", g_art["emg_uv"])),
        "flat_enabled": bool(ov["flat_enabled"]) if "flat_enabled" in ov else g_art["flat_enabled"],
        "ptp_enabled": bool(ov["ptp_enabled"]) if "ptp_enabled" in ov else g_art["ptp_enabled"],
        "step_enabled": bool(ov["step_enabled"]) if "step_enabled" in ov else g_art["step_enabled"],
        "emg_enabled": bool(ov["emg_enabled"]) if "emg_enabled" in ov else g_art["emg_enabled"],
    }
    audit_str = build_override_audit_str(global_cfg, ov)
    export_audit_str = build_export_audit_str(global_cfg, ov, eff_art_cfg)
    min_clean_pct = float(qc_cfg.get("min_clean_pct", 20.0))
    min_clean_epochs = int(qc_cfg.get("min_clean_epochs", 3))

    def _error_result(err_msg: str) -> dict[str, Any]:
        # Emit a synthetic Awakening=0 row so failed recordings remain visible in the QC table/export.
        qc_df = pd.DataFrame([{
            "Participant": participant,
            "Night_Condition": night,
            "Recording": label,
            "Awakening": 0,
            "Last_Stage": "—",
            "Clean_Epochs": 0,
            "Total_Epochs": 0,
            "Clean_Pct": 0.0,
            "QC_Flag": "Error",
            "Reason": err_msg,
            "Overrides_Applied": export_audit_str or "None",
        }])
        return {
            "recording_key": rec_key,
            "label": label,
            "participant": participant,
            "night": night,
            "status": "error",
            "error_msg": err_msg,
            "tst_min": None,
            "se_pct": None,
            "overall_clean_pct": 0.0,
            "n_awakenings": 0,
            "n_flagged": 1,
            "awakenings_qc": [],
            "has_overrides": bool(audit_str),
            "overrides_applied": audit_str,
            "dfs": {"qc": qc_df},
        }

    try:
        raw_path = sess.get("raw_path") or sess.get("vhdr_path")
        if raw_path is None or not Path(raw_path).is_file():
            return _error_result("Missing paired raw EEG file.")

        marker_path = sess.get("marker_path")
        raw_vmrk_path = sess.get("vmrk_path")
        ov_fs = ov.get("fs")
        det_fs_hdr = float(ov_fs) if (ov_fs is not None and float(ov_fs) > 0) else detect_marker_fs(marker_path)
        raw_hdr = None
        if det_fs_hdr is None:
            raw_hdr = read_raw_eeg(raw_path, preload=False)
            det_fs = detect_raw_fs(raw_path, raw_hdr=raw_hdr)
        else:
            det_fs = det_fs_hdr
        eff_fs = resolve_effective_marker_fs(det_fs, ov, global_cfg)

        g_tgt = global_cfg["target_config"]
        awake_marker = str(ov.get("awake_marker", g_tgt["awake_marker"]))
        window_min = float(ov.get("window_min", g_tgt["window_min"]))
        event_markers = list(ov.get("event_markers", g_tgt.get("event_markers", [])))
        snap_to_wake = bool(ov.get("snap_to_wake", g_tgt.get("snap_to_wake", False)))
        snap_tol = float(ov.get("snap_wake_tol_sec", g_tgt.get("snap_wake_tol_sec", 60.0)))

        staging_key = (
            build_recording_staging_key(
                raw_path=Path(raw_path),
                marker_path=marker_path,
                raw_vmrk_path=raw_vmrk_path,
                rec_label=label,
                fs=eff_fs,
                awake_marker=awake_marker,
                window_min=window_min,
                event_markers=event_markers,
                snap_to_wake=snap_to_wake,
                snap_wake_tol_sec=snap_tol,
                hypno_markers=None,
            )
            if staging_cache_get is not None
            else None
        )
        cached_stage = staging_cache_get(staging_key) if (staging_cache_get is not None and staging_key is not None) else None
        if cached_stage is not None:
            ch_names = list(cached_stage["available_channels"])
            df_markers = cached_stage["df_markers"].copy()
            df_stages = cached_stage["df_stages"].copy()
            awakenings = cached_stage["awakenings"].copy()
            summary_df = cached_stage["summary_df"].copy()
            stats_df = cached_stage["stats_df"].copy()
        else:
            if raw_hdr is None:
                raw_hdr = read_raw_eeg(raw_path, preload=False)
                if ov_fs is None and det_fs_hdr is None:
                    det_fs = detect_raw_fs(raw_path, raw_hdr=raw_hdr)
                    eff_fs = resolve_effective_marker_fs(det_fs, ov, global_cfg)
            ch_names = list(raw_hdr.ch_names)
            raw_sfreq = float(raw_hdr.info["sfreq"]) if raw_hdr.info.get("sfreq") else None
            m_dt = raw_hdr.info.get("meas_date")
            meas_dt = m_dt if isinstance(m_dt, datetime.datetime) else None

            df_markers, df_stages, awakenings, summary_df = analyze_sleep_stages(
                marker_path=marker_path,
                rec_label=label,
                fs=eff_fs,
                awake_marker=awake_marker,
                window_min=window_min,
                event_markers=event_markers,
                snap_to_wake=snap_to_wake,
                snap_wake_tol_sec=snap_tol,
                raw_path=raw_path,
                raw_hdr=raw_hdr,
            )
            night_labels, default_hypno_markers = compute_default_hypno_markers(
                df_markers, awake_marker, event_markers
            )
            hypno_payload, stats_df = compute_whole_night_hypnogram_payload(
                df_markers=df_markers,
                df_stages=df_stages,
                current_recording_label=label,
                fs=eff_fs,
                window_min=window_min,
                awake_marker=awake_marker,
                selected_hypno_markers=default_hypno_markers,
                raw_vmrk_path=raw_vmrk_path,
                marker_path=marker_path,
                awakenings=awakenings,
                snap_to_wake=snap_to_wake,
                meas_date=meas_dt,
                raw_fs=raw_sfreq,
            )
            if staging_cache_put is not None:
                store_key = build_recording_staging_key(
                    raw_path=Path(raw_path),
                    marker_path=marker_path,
                    raw_vmrk_path=raw_vmrk_path,
                    rec_label=label,
                    fs=eff_fs,
                    awake_marker=awake_marker,
                    window_min=window_min,
                    event_markers=event_markers,
                    snap_to_wake=snap_to_wake,
                    snap_wake_tol_sec=snap_tol,
                    hypno_markers=None,
                )
                if store_key is not None:
                    staging_cache_put(store_key, {
                        "raw_path": Path(raw_path),
                        "marker_path": marker_path,
                        "available_channels": list(ch_names),
                        "raw_sfreq": raw_sfreq,
                        "meas_date": meas_dt,
                        "detected_fs": detect_marker_fs(marker_path) or detect_raw_fs(raw_path, raw_hdr=raw_hdr),
                        "df_markers": df_markers.copy(),
                        "df_stages": df_stages.copy(),
                        "awakenings": awakenings.copy(),
                        "summary_df": summary_df.copy(),
                        "stats_df": stats_df.copy(),
                        "hypno_payload": copy.deepcopy(hypno_payload),
                        "current_night_labels": list(night_labels),
                        "hypno_markers": list(default_hypno_markers),
                        "wake_snap_summary": build_wake_snap_summary(
                            awakenings, snap_to_wake=snap_to_wake, snap_tol_sec=snap_tol
                        ),
                    })

        tst_min = None
        se_pct = None
        if not stats_df.empty:
            if "TST" in stats_df.columns and pd.notna(stats_df.iloc[0]["TST"]):
                tst_min = round(float(stats_df.iloc[0]["TST"]), 1)
            if "SE" in stats_df.columns and pd.notna(stats_df.iloc[0]["SE"]):
                se_pct = round(float(stats_df.iloc[0]["SE"]), 1)

        if awakenings.empty:
            return _error_result(f"No '{awake_marker}' awakenings found.")

        if on_progress is not None:
            on_progress({
                "stage": "preprocessing",
                "tst_min": tst_min,
                "se_pct": se_pct,
                "overall_clean_pct": None,
                "n_awakenings": int(len(awakenings)),
                "completed_awakenings": 0,
                "n_flagged": 0,
                "awakenings_qc": [],
            })

        eff_prep = resolve_study_preprocess_config(ch_names, global_cfg.get("preprocess_config"), ov)
        l_freq = eff_prep["l_freq"]
        h_freq = eff_prep["h_freq"]
        notch_freq = eff_prep["notch_freq"]
        bad_chs = eff_prep["bad_channels"]
        interp_chs = eff_prep["interp_channels"]
        ref_chs = eff_prep["ref_channels"]

        prep_key = build_preprocess_cache_key(
            raw_path=Path(raw_path),
            marker_path=marker_path,
            raw_vmrk_path=raw_vmrk_path,
            ch_names=ch_names,
            awake_marker=awake_marker,
            window_min=window_min,
            marker_fs=eff_fs,
            snap_to_wake=snap_to_wake,
            snap_wake_tol_sec=snap_tol,
            awakenings=awakenings,
            bad_channels=bad_chs,
            interp_channels=interp_chs,
            ref_channels=ref_chs,
            fallback_default_refs=False,
            l_freq=l_freq,
            h_freq=h_freq,
            notch_freq=notch_freq,
            disabled_artifact_criteria=get_disabled_artifact_criteria(eff_art_cfg),
        )
        prep_res: dict[str, Any] | None = None

        # Reuse drill-down segments only when marker/wake-snap overrides kept the same awakening count.
        if preloaded_segments is not None and len(preloaded_segments) == len(awakenings):
            segments = list(preloaded_segments)
            prep_res = preloaded_prep_res
        else:
            cached_prep = (
                prep_cache_get(prep_key)
                if (prep_cache_get is not None and prep_key is not None)
                else None
            )
            if cached_prep is not None and len(cached_prep.get("segments") or ()) == len(awakenings):
                prep_res = cached_prep
                segments = list(cached_prep["segments"])
            else:
                if raw_hdr is None:
                    raw_hdr = read_raw_eeg(raw_path, preload=False)
                prep_res = preprocess_awakening_segments(
                    raw_path=Path(raw_path),
                    raw_hdr=raw_hdr,
                    df_markers=df_markers,
                    awakenings=awakenings,
                    raw_vmrk_path=raw_vmrk_path,
                    marker_path=marker_path,
                    marker_fs=eff_fs,
                    window_min=window_min,
                    bad_channels=bad_chs,
                    interp_channels=interp_chs,
                    ref_channels=ref_chs,
                    l_freq=l_freq,
                    h_freq=h_freq,
                    notch_freq=notch_freq,
                    fallback_default_refs=False,
                    require_eeg=True,
                    strict_interp_errors=False,
                    compute_validation_psd=True,
                )
                segments = prep_res["segments"]

        sp_cfg = global_cfg["spectral_config"]
        sel_bands = resolve_selected_bands(sp_cfg["band_preset"], h_freq if h_freq > 0 else 45.0)
        power_norm = sp_cfg["power_norm"]
        is_rel = "Relative" in power_norm
        use_med = "Median" in sp_cfg["psd_agg"]
        ap_cfg = dict(global_cfg["aperiodic_config"])
        traj_cfg = dict(global_cfg["trajectory_config"])
        micro_cfg = dict(global_cfg["micro_config"])
        rem_cfg = dict(global_cfg.get("rem_config") or {})
        eff_rem_cfg = {
            "eog_ch1": str(ov.get("rem_eog_ch1", rem_cfg.get("eog_ch1", "AUTO"))),
            "eog_ch2": str(ov.get("rem_eog_ch2", rem_cfg.get("eog_ch2", "AUTO"))),
            "min_amp_uv": float(ov.get("rem_min_amp_uv", rem_cfg.get("min_amp_uv", 50.0))),
            "dur_min": float(ov.get("rem_dur_min", rem_cfg.get("dur_min", 0.3))),
            "dur_max": float(ov.get("rem_dur_max", rem_cfg.get("dur_max", 1.2))),
            "rem_only": bool(ov.get("rem_only", rem_cfg.get("rem_only", True))),
        }
        comp_cfg = dict(global_cfg.get("complexity_config") or {})
        phys_cfg = dict(global_cfg.get("physiology_config") or {})
        eff_phys_cfg = {
            "ecg_ch": str(ov.get("phys_ecg_ch", phys_cfg.get("ecg_ch", "AUTO"))),
            "emg_ch": str(ov.get("phys_emg_ch", phys_cfg.get("emg_ch", "AUTO"))),
            "resp_ch": str(ov.get("phys_resp_ch", phys_cfg.get("resp_ch", "AUTO"))),
        }

        wn_rem_density = None
        if segments:
            try:
                eff_c1, eff_c2, _ = resolve_eog_channels(
                    list(segments[0].ch_names), eff_rem_cfg["eog_ch1"], eff_rem_cfg["eog_ch2"]
                )
                wn_rem_density = compute_whole_night_rem_density(
                    raw_path=Path(raw_path) if raw_path else None,
                    df_stages=df_stages,
                    df_markers=df_markers,
                    raw_vmrk_path=Path(sess.get("vmrk_path")) if sess.get("vmrk_path") else None,
                    marker_path=Path(marker_path) if marker_path else None,
                    marker_fs=eff_fs,
                    eog_ch1=eff_c1,
                    eog_ch2=eff_c2,
                    min_amp_uv=eff_rem_cfg["min_amp_uv"],
                    dur_min=eff_rem_cfg["dur_min"],
                    dur_max=eff_rem_cfg["dur_max"],
                )
            except Exception:
                wn_rem_density = None

        tfr_cfg = dict(global_cfg.get("tfr_config") or {})
        tfr_fmax = float(tfr_cfg.get("fmax", 25.0))
        tfr_win_sec = float(tfr_cfg.get("win_sec", 4.0))
        all_study_groups = {
            "bandpower", "aperiodic", "trajectory", "micro", "coupling",
            "rem", "complexity", "asymmetry", "connectivity", "physiology",
        }

        qc_rows: list[dict[str, Any]] = []
        awakenings_qc: list[dict[str, Any]] = []
        collected: dict[str, list[pd.DataFrame]] = {g: [] for g in all_study_groups}
        group_cache: list[dict[str, Any]] = []
        tot_clean_all = 0
        tot_ep_all = 0
        n_flagged = 0
        ep_metrics_list: list[tuple[np.ndarray, np.ndarray, np.ndarray, float]] = []

        for aw_i, seg in enumerate(segments):
            aw_res = process_awakening_segment(
                aw_i=aw_i,
                seg=seg,
                awakenings=awakenings,
                df_stages=df_stages,
                df_markers=df_markers,
                summary_df=summary_df,
                fs=eff_fs,
                awake_marker=awake_marker,
                event_markers=event_markers,
                ep_dur=ep_dur,
                artifact_config=eff_art_cfg,
                h_freq=h_freq,
                notch_freq=notch_freq,
                selected_bands=sel_bands,
                power_norm=power_norm,
                is_relative=is_rel,
                use_median=use_med,
                aperiodic_config=ap_cfg,
                trajectory_config=traj_cfg,
                micro_config=micro_cfg,
                rem_config=eff_rem_cfg,
                complexity_config=comp_cfg,
                physiology_config=eff_phys_cfg,
                rec_label=label,
                groups=all_study_groups,
                participant=participant,
                night=night,
                recording_key=rec_key,
                audit_str=export_audit_str,
                min_clean_pct=min_clean_pct,
                min_clean_epochs=min_clean_epochs,
                wn_rem_density=wn_rem_density,
                include_regional_bandpower=True,
                include_study_qc_cols=True,
                traj_channels=None,
                build_group_entry=True,
                compute_stft=True,
                tfr_fmax=tfr_fmax,
                tfr_win_sec=tfr_win_sec,
                tolerant=True,
            )
            tot_clean_all += aw_res["n_clean"]
            tot_ep_all += aw_res["n_total"]
            if aw_res.get("epoch_metrics") is not None:
                ep_metrics_list.append(aw_res["epoch_metrics"])
            if aw_res["is_flagged"]:
                n_flagged += 1
            if aw_res["qc_row"] is not None:
                qc_rows.append(aw_res["qc_row"])
            if aw_res["aw_qc"] is not None:
                awakenings_qc.append(aw_res["aw_qc"])
            if on_progress is not None:
                running_clean = round(100.0 * tot_clean_all / max(1, tot_ep_all), 1) if tot_ep_all > 0 else 0.0
                on_progress({
                    "stage": "awakenings",
                    "tst_min": tst_min,
                    "se_pct": se_pct,
                    "overall_clean_pct": running_clean,
                    "n_awakenings": len(segments),
                    "completed_awakenings": aw_i + 1,
                    "n_flagged": n_flagged,
                    "awakenings_qc": list(awakenings_qc),
                })
            for g_name, df_part in aw_res["tables"].items():
                if df_part is not None and not df_part.empty:
                    collected[g_name].append(df_part)
            if aw_res["group_entry"] is not None:
                group_cache.append(aw_res["group_entry"])

        qc_by_aw = {int(r["Awakening"]): str(r["QC_Flag"]) for r in qc_rows if "Awakening" in r and "QC_Flag" in r}
        rec_qc_flag = f"Flagged ({n_flagged}/{len(segments)})" if n_flagged > 0 else "Pass"

        macro_df = _tag_study_df(stats_df, participant, night)
        if not macro_df.empty:
            if "QC_Flag" not in macro_df.columns:
                macro_df["QC_Flag"] = rec_qc_flag
            if "Overrides_Applied" not in macro_df.columns:
                macro_df["Overrides_Applied"] = export_audit_str or "None"

        stages_df = _tag_study_df(summary_df, participant, night)
        if not stages_df.empty:
            if "QC_Flag" not in stages_df.columns:
                if "Awakening" in stages_df.columns:
                    stages_df["QC_Flag"] = stages_df["Awakening"].map(lambda aw: qc_by_aw.get(int(aw), rec_qc_flag) if pd.notna(aw) else rec_qc_flag)
                else:
                    stages_df["QC_Flag"] = rec_qc_flag
            if "Overrides_Applied" not in stages_df.columns:
                stages_df["Overrides_Applied"] = export_audit_str or "None"
        if collected["bandpower"]:
            all_bp = pd.concat(collected["bandpower"], ignore_index=True)
            meta_cols = [
                "Recording", "Awakening", "Time (HH:MM:SS)",
                "Last Stage at Awakening", "Dominant Stage", "Stage Sequence",
                "Event Type", "Event Latency (MM:SS)",
            ]
            # Attach per-awakening stage/event context before tagging Participant & Night_Condition.
            bp_merged = pd.merge(summary_df[meta_cols], all_bp, on="Awakening", how="inner")
            bp_final = _tag_study_df(bp_merged, participant, night)
        else:
            bp_final = pd.DataFrame()

        dfs_out = {
            "qc": pd.DataFrame(qc_rows),
            "macro": macro_df,
            "stages": stages_df,
            "bandpower": bp_final,
            "aperiodic": _tag_study_df(pd.concat(collected["aperiodic"], ignore_index=True), participant, night) if collected["aperiodic"] else pd.DataFrame(),
            "trajectory": _tag_study_df(pd.concat(collected["trajectory"], ignore_index=True), participant, night) if collected["trajectory"] else pd.DataFrame(),
            "micro": _tag_study_df(pd.concat(collected["micro"], ignore_index=True), participant, night) if collected["micro"] else pd.DataFrame(),
            "coupling": _tag_study_df(pd.concat(collected["coupling"], ignore_index=True), participant, night) if collected["coupling"] else pd.DataFrame(),
            "rem": _tag_study_df(pd.concat(collected["rem"], ignore_index=True), participant, night) if collected["rem"] else pd.DataFrame(),
            "complexity": _tag_study_df(pd.concat(collected["complexity"], ignore_index=True), participant, night) if collected["complexity"] else pd.DataFrame(),
            "asymmetry": _tag_study_df(pd.concat(collected["asymmetry"], ignore_index=True), participant, night) if collected["asymmetry"] else pd.DataFrame(),
            "connectivity": _tag_study_df(pd.concat(collected["connectivity"], ignore_index=True), participant, night) if collected["connectivity"] else pd.DataFrame(),
            "physiology": _tag_study_df(pd.concat(collected["physiology"], ignore_index=True), participant, night) if collected["physiology"] else pd.DataFrame(),
        }

        overall_clean_pct = round(100.0 * tot_clean_all / max(1, tot_ep_all), 1) if tot_ep_all > 0 else 0.0
        rec_status = "flagged" if n_flagged > 0 else "ok"
        if prep_cache_put is not None and prep_key is not None:
            ep_key = round(float(ep_dur), 3)
            if prep_res is not None:
                if len(ep_metrics_list) == len(segments):
                    prep_res.setdefault("epoch_metrics_by_len", {})[ep_key] = ep_metrics_list
                prep_cache_put(prep_key, prep_res, rec_status, bool(audit_str))
            elif (rec_status == "flagged" or bool(audit_str)) and prep_cache_get is not None:
                existing_prep = prep_cache_get(prep_key)
                if existing_prep is not None:
                    if len(ep_metrics_list) == len(segments):
                        existing_prep.setdefault("epoch_metrics_by_len", {})[ep_key] = ep_metrics_list
                    prep_cache_put(prep_key, existing_prep, rec_status, bool(audit_str))
        return {
            "recording_key": rec_key,
            "label": label,
            "participant": participant,
            "night": night,
            "status": rec_status,
            "error_msg": "",
            "tst_min": tst_min,
            "se_pct": se_pct,
            "overall_clean_pct": overall_clean_pct,
            "n_awakenings": len(segments),
            "n_flagged": n_flagged,
            "awakenings_qc": awakenings_qc,
            "has_overrides": bool(audit_str),
            "overrides_applied": audit_str,
            "dfs": dfs_out,
            "group_cache": group_cache,
        }
    except Exception as exc:
        return _error_result(str(exc))


def build_study_result_payload(
    *,
    keys: list[str],
    study_results: dict[str, dict[str, Any]],
    study_qc_config: dict[str, Any],
    drilldown_recording_key: str | None,
    data_dir: str,
    include_sheets: bool = True,
) -> dict[str, Any]:
    """Assemble JSON-safe Batch Study overview, status counts, and 200-row sheet previews.

    Truncates each preview ``table`` to ``head(200)`` rows for responsive UI rendering
    while preserving full counts in ``n_rows`` and full tables in workbook exports.
    """
    rows_out: list[dict[str, Any]] = []
    n_ok = 0
    n_flagged = 0
    n_error = 0
    n_pending = 0
    n_overrides = 0
    sheet_dfs: dict[str, list[pd.DataFrame]] = {k: [] for k in STUDY_SHEET_LABELS}

    for rk in keys:
        r = study_results.get(rk)
        if not r:
            continue
        st = r.get("status", "pending")
        if st == "ok":
            n_ok += 1
        elif st == "flagged":
            n_flagged += 1
        elif st == "error":
            n_error += 1
        else:
            n_pending += 1
        if r.get("has_overrides"):
            n_overrides += 1

        rows_out.append({
            "recording_key": r["recording_key"],
            "label": r["label"],
            "participant": r["participant"],
            "night": r["night"],
            "status": st,
            "error_msg": r.get("error_msg", ""),
            "tst_min": r.get("tst_min"),
            "se_pct": r.get("se_pct"),
            "overall_clean_pct": r.get("overall_clean_pct"),
            "n_awakenings": r.get("n_awakenings", 0),
            "completed_awakenings": int(r.get("completed_awakenings", len(r.get("awakenings_qc") or []))),
            "processing_stage": str(r.get("processing_stage") or ""),
            "n_flagged": r.get("n_flagged", 0),
            "awakenings_qc": r.get("awakenings_qc", []),
            "has_overrides": r.get("has_overrides", False),
            "overrides_applied": r.get("overrides_applied", ""),
        })
        if include_sheets:
            for sk, df_part in (r.get("dfs") or {}).items():
                if sk in sheet_dfs and df_part is not None and not df_part.empty:
                    sheet_dfs[sk].append(df_part)

    sheets_summary: list[dict[str, Any]] | None = None
    if include_sheets:
        sheets_summary = []
        for sk, s_lbl in STUDY_SHEET_LABELS.items():
            parts = sheet_dfs.get(sk, [])
            merged = pd.concat(parts, ignore_index=True) if parts else pd.DataFrame()
            sheets_summary.append({
                "key": sk,
                "label": s_lbl,
                "n_rows": int(len(merged)),
                # Cap browser table preview at 200 rows while n_rows and file exports keep the full dataset.
                "table": df_to_records(merged.head(200)) if not merged.empty else {"columns": [], "rows": []},
            })

    folder_name = Path(data_dir).name if data_dir else "Study"
    safe_stem = re.sub(r"[^A-Za-z0-9._\-]+", "_", folder_name) or "Onera_Study"
    return sanitize_json_value({
        "status": "ok" if rows_out else "empty",
        "rows": rows_out,
        "summary_counts": {
            "total": len(rows_out),
            "ok": n_ok,
            "flagged": n_flagged,
            "error": n_error,
            "pending": n_pending,
            "with_overrides": n_overrides,
        },
        "qc_config": dict(study_qc_config),
        "drilldown_recording_key": drilldown_recording_key,
        "sheets": sheets_summary,
        "default_dir": default_start_dir(),
        "default_filename": f"{safe_stem}_BatchStudy_Master.xlsx",
    })
