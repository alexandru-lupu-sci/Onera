"""Unified per-awakening processing pipeline shared across single-batch, study, and within-subject modes.

Conventions: ``aw_i`` is 0-based (reports use 1-based ``aw_i + 1``); ``seg`` is a
preprocessed MNE ``BaseRaw`` in Volts; ``rej_mask`` uses ``True`` = rejected; and
``rej_iv`` intervals are relative minutes ``[-total_dur_min, 0.0]``.
"""

from __future__ import annotations

from typing import Any

import mne
import numpy as np
import pandas as pd

from .dsp_core import (
    aggregate_psd_uv,
    compute_clean_psd_bundle,
    evaluate_artifact_masks,
    extract_epoch_metrics,
    format_batch_bandpower_df,
)
from .extended_analysis import (
    compute_complexity_analysis,
    compute_physiology_analysis,
    compute_posterior_hot_zone,
    compute_rem_density,
    compute_wpli_connectivity,
    extract_window_ma_summary,
)
from .group_analysis import (
    build_awakening_group_entry,
    compute_compact_stft_linear,
    extract_primary_event,
)
from .io_markers import extract_window_stages_and_markers
from .spectral_features import (
    compute_aperiodic_decomposition,
    compute_asymmetry_gradients,
    compute_micro_architecture,
    compute_trajectory_data,
)


def _attach_study_qc(
    df: pd.DataFrame,
    qc_flag_str: str | None,
    audit_str: str,
    *,
    include_study_qc_cols: bool = True,
) -> pd.DataFrame:
    """Attach ``QC_Flag`` and/or ``Overrides_Applied`` onto non-empty ``df`` when active."""
    if df is None or df.empty:
        return df
    if include_study_qc_cols and qc_flag_str is not None:
        df["QC_Flag"] = qc_flag_str
        df["Overrides_Applied"] = audit_str or "None"
    elif audit_str:
        df["Overrides_Applied"] = audit_str
    return df


def process_awakening_segment(
    *,
    aw_i: int,
    seg: mne.io.BaseRaw,
    awakenings: pd.DataFrame,
    df_stages: pd.DataFrame,
    df_markers: pd.DataFrame,
    summary_df: pd.DataFrame,
    fs: float,
    awake_marker: str,
    event_markers: list[str],
    ep_dur: float,
    artifact_config: dict[str, Any],
    h_freq: float,
    notch_freq: float,
    selected_bands: list[tuple[float, float, str]],
    power_norm: str,
    is_relative: bool,
    use_median: bool,
    aperiodic_config: dict[str, Any],
    trajectory_config: dict[str, Any],
    micro_config: dict[str, Any],
    rem_config: dict[str, Any],
    complexity_config: dict[str, Any],
    physiology_config: dict[str, Any],
    rec_label: str,
    groups: set[str],
    participant: str = "",
    night: str = "",
    recording_key: str = "",
    audit_str: str = "",
    min_clean_pct: float | None = None,
    min_clean_epochs: int | None = None,
    wn_rem_density: float | None = None,
    include_regional_bandpower: bool = False,
    include_study_qc_cols: bool = False,
    traj_channels: list[str] | None = None,
    build_group_entry: bool = False,
    compute_stft: bool = False,
    tfr_fmax: float = 25.0,
    tfr_win_sec: float = 4.0,
    keep_ctx: bool = False,
    tolerant: bool = False,
    win_stage_markers: tuple[list[dict[str, Any]], list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Run epoching, 4-criterion artifact rejection, and selected DSP modules for one awakening.

    Args:
        aw_i: 0-based awakening index.
        seg: Preprocessed MNE ``BaseRaw`` segment in Volts.
        fs: Marker sample rate in Hz.
        ep_dur: Analysis epoch length in seconds.
        artifact_config: Dict with ``flat_uv``, ``ptp_uv``, ``emg_uv`` (uV) and ``step_uv_ms`` (uV/ms).
        h_freq: Low-pass cutoff (Hz); ``notch_freq`` (Hz); ``tfr_fmax`` (Hz); ``tfr_win_sec`` (s).
        groups: Subset of ``{"bandpower", "aperiodic", "trajectory", "asymmetry",
            "complexity", "connectivity", "micro", "coupling", "rem", "physiology"}``.
        min_clean_pct: Minimum clean retention (%) when QC gating is active (both thresholds required).
        wn_rem_density: Optional whole-night baseline REM density (REMs/min).
        include_study_qc_cols: Attach ``QC_Flag``/``Overrides_Applied`` (note ``overrides_applied``
            is passed to bandpower formatting even if ``min_clean_*`` leaves ``qc_flag=None``).
        tolerant: Catch failures in ``rem``/``physiology``/``complexity``/``connectivity``
            (``compute_stft`` always swallows errors; spectral/micro/coupling propagate).

    Returns:
        Dict with ``n_clean``, ``n_total``, ``is_flagged``, ``qc_row``, ``aw_qc``,
        ``tables``, and ``group_entry`` (including lazy ``_ctx`` when ``keep_ctx=True``).
    """
    eeg_ep, eeg_ptp, eeg_step, emg_ptp, eeg_p, _emg_p, ep_samps = extract_epoch_metrics(seg, ep_dur)
    sf = float(seg.info["sfreq"])
    n_total = int(eeg_ptp.shape[0])
    eeg_names = [seg.ch_names[p] for p in eeg_p]
    total_dur_sec = float(seg.times[-1]) if len(seg.times) > 0 else 0.0
    total_dur_min = total_dur_sec / 60.0

    valid_idx, rej_mask, _, _, _, _ = evaluate_artifact_masks(
        eeg_ptp=eeg_ptp,
        eeg_step=eeg_step,
        emg_ptp=emg_ptp,
        sfreq=sf,
        flat_uv=float(artifact_config["flat_uv"]),
        ptp_uv=float(artifact_config["ptp_uv"]),
        step_uv_ms=float(artifact_config["step_uv_ms"]),
        emg_uv=float(artifact_config["emg_uv"]),
        flat_enabled=bool(artifact_config.get("flat_enabled", True)),
        ptp_enabled=bool(artifact_config.get("ptp_enabled", True)),
        step_enabled=bool(artifact_config.get("step_enabled", True)),
        emg_enabled=bool(artifact_config.get("emg_enabled", True)),
    )
    n_clean = int(len(valid_idx))
    clean_pct = round(100.0 * n_clean / max(1, n_total), 1) if n_total > 0 else 0.0

    last_stage = "—"
    dom_stage = "—"
    sum_ev_type = ""
    if not summary_df.empty and aw_i < len(summary_df):
        row_sum = summary_df.iloc[aw_i]
        last_stage = str(row_sum.get("Last Stage at Awakening", "—"))
        dom_stage = str(row_sum.get("Dominant Stage", last_stage))
        sum_ev_type = str(row_sum.get("Event Type", ""))

    qc_flag_str: str | None = None
    is_flagged = False
    qc_row: dict[str, Any] | None = None
    aw_qc: dict[str, Any] | None = None
    if min_clean_pct is not None and min_clean_epochs is not None:
        reasons: list[str] = []
        if n_total == 0:
            reasons.append("0 epochs extracted")
        elif n_clean == 0:
            reasons.append("0 clean epochs retained")
        else:
            if clean_pct < float(min_clean_pct):
                reasons.append(f"Clean {clean_pct}% < {float(min_clean_pct):g}%")
            if n_clean < int(min_clean_epochs):
                reasons.append(f"Clean {n_clean} < {int(min_clean_epochs)} epochs")
        is_flagged = len(reasons) > 0
        qc_flag_str = f"Flagged: {'; '.join(reasons)}" if is_flagged else "Pass"
        aw_qc = {
            "index": aw_i,
            "awakening_num": aw_i + 1,
            "n_clean": n_clean,
            "n_total": n_total,
            "clean_pct": clean_pct,
            "flagged": is_flagged,
            "flag_reason": "; ".join(reasons) if reasons else "Pass",
            "last_stage": last_stage,
        }
        qc_row = {
            "Participant": participant,
            "Night_Condition": night,
            "Recording": rec_label,
            "Awakening": aw_i + 1,
            "Last_Stage": last_stage,
            "Clean_Epochs": n_clean,
            "Total_Epochs": n_total,
            "Clean_Pct": clean_pct,
            "QC_Flag": qc_flag_str,
            "Reason": "; ".join(reasons) if reasons else "OK",
            "Overrides_Applied": audit_str or "None",
        }

    if win_stage_markers is not None:
        win_st, win_mk = win_stage_markers
    elif bool(groups & {"trajectory", "micro", "coupling", "rem", "complexity", "physiology"}) or build_group_entry or keep_ctx:
        win_st, win_mk = extract_window_stages_and_markers(
            awakenings=awakenings,
            df_stages=df_stages,
            df_markers=df_markers,
            segment_idx=aw_i,
            total_dur_min=total_dur_min,
            fs=fs,
            awake_marker=awake_marker,
            event_markers=event_markers,
        )
    else:
        win_st, win_mk = [], []

    rej_iv = [
        (((int(ri) * ep_dur) / 60.0) - total_dur_min, (((int(ri) + 1) * ep_dur) / 60.0) - total_dur_min)
        for ri in np.flatnonzero(rej_mask)
    ]
    prim_ev = extract_primary_event(win_mk, event_markers, summary_event_type=sum_ev_type) if (build_group_entry or keep_ctx) else ""

    tables: dict[str, pd.DataFrame] = {}
    rem_pl: dict[str, Any] | None = None
    phys_pl: dict[str, Any] | None = None
    stft_compact: dict[str, Any] | None = None

    # Run non-EEG modules independently of scalp EEG epoch retention.
    if "rem" in groups:
        try:
            aw_start_s = None
            if not awakenings.empty and aw_i < len(awakenings):
                aw_end_s = (float(awakenings.iloc[aw_i]["Position"]) - 1.0) / float(fs)
                aw_start_s = max(0.0, aw_end_s - total_dur_sec)
            rem_pl, _, rem_sum_df = compute_rem_density(
                selected_segment=seg,
                clean_ep_mask=~rej_mask if len(rej_mask) else None,
                ep_dur=ep_dur,
                win_stages=win_st,
                win_markers=win_mk,
                rejected_intervals=rej_iv,
                eog_ch1=str(rem_config.get("eog_ch1", "AUTO")),
                eog_ch2=str(rem_config.get("eog_ch2", "AUTO")),
                min_amp_uv=float(rem_config.get("min_amp_uv", 50.0)),
                dur_min=float(rem_config.get("dur_min", 0.3)),
                dur_max=float(rem_config.get("dur_max", 1.2)),
                rem_only=bool(rem_config.get("rem_only", True)),
                whole_night_density=wn_rem_density,
                awake_start_sec=aw_start_s,
                rec_label=rec_label,
                segment_idx=aw_i,
            )
            if not rem_sum_df.empty:
                _attach_study_qc(rem_sum_df, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
                tables["rem"] = rem_sum_df
        except Exception:
            if not tolerant:
                raise

    if "physiology" in groups:
        try:
            phys_pl, phys_df = compute_physiology_analysis(
                selected_segment=seg,
                win_stages=win_st,
                win_markers=win_mk,
                rejected_intervals=rej_iv,
                ecg_ch=str(physiology_config.get("ecg_ch", "AUTO")),
                emg_ch=str(physiology_config.get("emg_ch", "AUTO")),
                resp_ch=str(physiology_config.get("resp_ch", "AUTO")),
                notch_freq=notch_freq,
                rec_label=rec_label,
                segment_idx=aw_i,
            )
            if not phys_df.empty:
                _attach_study_qc(phys_df, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
                tables["physiology"] = phys_df
        except Exception:
            if not tolerant:
                raise

    if compute_stft:
        try:
            stft_compact = compute_compact_stft_linear(
                seg, fmax=tfr_fmax, win_sec=tfr_win_sec, rej_mask=rej_mask, ep_dur=ep_dur
            )
        except Exception:
            stft_compact = None

    psd_bundle: dict[str, Any] | None = None
    freqs_b: np.ndarray | None = None
    psd_agg_b: np.ndarray | None = None
    bp_ch_df = pd.DataFrame()
    ap_pl_b: dict[str, Any] | None = None
    ap_df_b = pd.DataFrame()
    traj_pl_b: dict[str, Any] | None = None
    comp_pl_b: dict[str, Any] | None = None
    micro_pl_b: dict[str, Any] | None = None
    asym_pl_b: dict[str, Any] | None = None
    hz_b: dict[str, Any] | None = None
    conn_pl_b: dict[str, Any] | None = None

    # Micro-architecture and coupling use time-domain seg rather than Welch PSDs.
    need_psd = bool(groups & {"bandpower", "aperiodic", "trajectory", "asymmetry", "complexity", "connectivity"})
    has_clean_eeg = n_total > 0 and n_clean > 0 and len(eeg_names) > 0

    if has_clean_eeg and need_psd:
        psd_bundle = compute_clean_psd_bundle(
            eeg_ep, valid_idx, sf, ep_samps, eeg_names, ep_dur, h_freq, clean_ep_mask=~rej_mask
        )
        if psd_bundle is not None:
            freqs_b = psd_bundle["freqs"]
            psd_agg_b = aggregate_psd_uv(psd_bundle, use_median=use_median)

            if "bandpower" in groups:
                bp_df_full, bp_ch_df = format_batch_bandpower_df(
                    psd_bundle,
                    selected_bands,
                    is_relative=is_relative,
                    use_median=use_median,
                    power_norm_label=power_norm,
                    aw_num=aw_i + 1,
                    ep_dur=ep_dur,
                    n_clean=n_clean,
                    n_total=n_total,
                    include_regional_rows=include_regional_bandpower,
                    qc_flag=qc_flag_str if include_study_qc_cols else None,
                    overrides_applied=(audit_str or "None") if include_study_qc_cols else (audit_str or None),
                )
                tables["bandpower"] = bp_df_full

            if "aperiodic" in groups:
                ap_pl_b, ap_df_b = compute_aperiodic_decomposition(
                    clean_psd_bundle=psd_bundle,
                    use_median=use_median,
                    fmin=float(aperiodic_config.get("fmin", 1.0)),
                    fmax=float(aperiodic_config.get("fmax", 40.0)),
                    rec_label=rec_label,
                    segment_idx=aw_i,
                )
                if not ap_df_b.empty:
                    _attach_study_qc(ap_df_b, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
                    tables["aperiodic"] = ap_df_b

            if "trajectory" in groups:
                traj_pl_b, traj_df_b = compute_trajectory_data(
                    clean_psd_bundle=psd_bundle,
                    selected_bands=selected_bands,
                    is_relative=is_relative,
                    use_median=use_median,
                    bin_sec=float(trajectory_config.get("bin_sec", 60.0)),
                    total_dur_min=total_dur_min,
                    win_stages=win_st,
                    win_markers=win_mk,
                    channels=traj_channels,
                    rec_label=rec_label,
                    segment_idx=aw_i,
                )
                if not traj_df_b.empty:
                    _attach_study_qc(traj_df_b, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
                    tables["trajectory"] = traj_df_b

            # Compute Posterior Hot Zone at most ONCE per awakening and share across asymmetry, wPLI, and group cache.
            if ("asymmetry" in groups) or ("connectivity" in groups) or keep_ctx:
                hz_b = compute_posterior_hot_zone(psd_bundle, use_median=use_median)

            if "asymmetry" in groups:
                asym_pl_b, asym_df_b = compute_asymmetry_gradients(
                    clean_psd_bundle=psd_bundle,
                    use_median=use_median,
                    rec_label=rec_label,
                    segment_idx=aw_i,
                    hot_zone=hz_b,
                )
                if not asym_df_b.empty:
                    _attach_study_qc(asym_df_b, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
                    tables["asymmetry"] = asym_df_b

            if "complexity" in groups:
                try:
                    comp_pl_b, comp_df_b = compute_complexity_analysis(
                        selected_segment=seg,
                        clean_psd_bundle=psd_bundle,
                        clean_ep_mask=~rej_mask,
                        ep_dur=ep_dur,
                        bin_sec=float(complexity_config.get("bin_sec", 60.0)),
                        win_stages=win_st,
                        win_markers=win_mk,
                        h_freq=h_freq if h_freq > 0 else 45.0,
                        rec_label=rec_label,
                        segment_idx=aw_i,
                        eeg_ep=eeg_ep,
                        eeg_picks=eeg_p,
                    )
                    if not comp_df_b.empty:
                        _attach_study_qc(comp_df_b, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
                        tables["complexity"] = comp_df_b
                except Exception:
                    if not tolerant:
                        raise

            if "connectivity" in groups:
                try:
                    conn_pl_b, _, conn_sum_b = compute_wpli_connectivity(
                        selected_segment=seg,
                        clean_ep_mask=~rej_mask,
                        ep_dur=ep_dur,
                        h_freq=h_freq if h_freq > 0 else 45.0,
                        hot_zone=hz_b,
                        rec_label=rec_label,
                        segment_idx=aw_i,
                        eeg_ep=eeg_ep,
                        eeg_picks=eeg_p,
                    )
                    if not conn_sum_b.empty:
                        _attach_study_qc(conn_sum_b, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
                        tables["connectivity"] = conn_sum_b
                except Exception:
                    if not tolerant:
                        raise

    if has_clean_eeg and bool(groups & {"micro", "coupling"}):
        ma_sum_b = extract_window_ma_summary(win_st, win_mk, total_dur_min, df_stages=df_stages)
        micro_pl_b, micro_df_b, coup_df_b = compute_micro_architecture(
            selected_segment=seg,
            clean_ep_mask=~rej_mask,
            ep_dur=ep_dur,
            win_stages=win_st,
            win_markers=win_mk,
            rejected_intervals=rej_iv,
            sp_fmin=float(micro_config.get("sp_fmin", 12.0)),
            sp_fmax=float(micro_config.get("sp_fmax", 15.0)),
            rec_label=rec_label,
            segment_idx=aw_i,
            ma_summary=ma_sum_b,
        )
        if "micro" in groups and not micro_df_b.empty:
            _attach_study_qc(micro_df_b, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
            tables["micro"] = micro_df_b
        if "coupling" in groups and not coup_df_b.empty:
            _attach_study_qc(coup_df_b, qc_flag_str, audit_str, include_study_qc_cols=include_study_qc_cols)
            tables["coupling"] = coup_df_b

    group_entry: dict[str, Any] | None = None
    if build_group_entry:
        group_entry = build_awakening_group_entry(
            participant=participant,
            night=night,
            recording_key=recording_key,
            label=rec_label,
            awakening_idx=aw_i,
            n_clean=n_clean if has_clean_eeg else 0,
            flagged=is_flagged,
            dominant_stage=dom_stage,
            last_stage=last_stage,
            primary_event=prim_ev,
            total_dur_min=total_dur_min,
            selected_bands=selected_bands,
            power_norm=power_norm,
            is_relative=is_relative,
            psd_freqs=freqs_b,
            psd_ch_names=eeg_names if has_clean_eeg else None,
            psd_agg_uv=psd_agg_b,
            bp_df=bp_ch_df,
            ap_df=ap_df_b,
            ap_payload=ap_pl_b,
            traj_payload=traj_pl_b,
            comp_payload=comp_pl_b,
            micro_payload=micro_pl_b,
            rem_payload=rem_pl,
            asym_payload=asym_pl_b,
            hz_payload=hz_b,
            wpli_payload=conn_pl_b,
            phys_payload=phys_pl,
            stft_compact=stft_compact,
        )
        if keep_ctx:
            group_entry["_ctx"] = {
                "seg": seg,
                "psd_bundle": psd_bundle,
                "rej_mask": rej_mask,
                "rej_iv": rej_iv,
                "win_st": win_st,
                "win_mk": win_mk,
                "hz": hz_b,
                "total_dur_min": total_dur_min,
                "eeg_ep": eeg_ep,
                "eeg_picks": eeg_p,
            }
            group_entry["_populated"] = set()
            group_entry["_lazy_sigs"] = {}

    return {
        "n_clean": n_clean,
        "n_total": n_total,
        "is_flagged": is_flagged,
        "qc_row": qc_row,
        "aw_qc": aw_qc,
        "tables": tables,
        "group_entry": group_entry,
        "epoch_metrics": (eeg_ptp, eeg_step, emg_ptp, sf),
    }


def _lazy_mod_sig(cfg: dict[str, Any]) -> tuple[Any, ...]:
    """Recursively convert nested config dicts/lists into a sorted hashable signature."""
    items: list[tuple[str, Any]] = []
    for k, v in sorted(cfg.items()):
        if isinstance(v, list):
            items.append((str(k), tuple(v)))
        elif isinstance(v, dict):
            items.append((str(k), _lazy_mod_sig(v)))
        else:
            items.append((str(k), v))
    return tuple(items)


def populate_within_subject_lazy_module(
    entry: dict[str, Any],
    module_needed: str,
    *,
    ep_dur: float,
    h_freq: float,
    notch_freq: float,
    rec_label: str,
    fs: float,
    awakenings: pd.DataFrame,
    df_stages: pd.DataFrame,
    complexity_config: dict[str, Any],
    micro_config: dict[str, Any],
    rem_config: dict[str, Any],
    physiology_config: dict[str, Any],
    tfr_config: dict[str, Any],
) -> None:
    """Lazily compute and cache one deferred within-subject module onto ``entry``.

    Supports ``"complexity"``, ``"connectivity"`` (runs once; no mutable config),
    ``"micro"``, ``"rem"`` (requires full ``rem_config`` keys), ``"physiology"``
    (requires full ``physiology_config`` keys), and ``"spectrogram"``. Tracks
    completion via ``_populated`` and config signatures via ``_lazy_sigs`` / ``_stft_sig``;
    catches module exceptions silently.
    """
    mod = str(module_needed or "").strip().lower()
    pop = entry["_populated"]
    lazy_sigs: dict[str, Any] = entry.setdefault("_lazy_sigs", {})
    ctx = entry["_ctx"]
    seg = ctx["seg"]
    aw_i = entry["awakening_idx"]

    if mod == "complexity":
        c_sig = _lazy_mod_sig(complexity_config)
        if "complexity" in pop and lazy_sigs.get("complexity") == c_sig:
            return
        pop.add("complexity")
        lazy_sigs["complexity"] = c_sig
        # Clear any prior payload so failed recomputes after a config change never serve stale results.
        entry["complexity"] = None
        if ctx["psd_bundle"] is not None:
            try:
                cpl, _ = compute_complexity_analysis(
                    selected_segment=seg,
                    clean_psd_bundle=ctx["psd_bundle"],
                    clean_ep_mask=~ctx["rej_mask"],
                    ep_dur=ep_dur,
                    bin_sec=float(complexity_config.get("bin_sec", 60.0)),
                    win_stages=ctx["win_st"],
                    win_markers=ctx["win_mk"],
                    h_freq=h_freq if h_freq > 0 else 45.0,
                    rec_label=rec_label,
                    segment_idx=aw_i,
                    eeg_ep=ctx.get("eeg_ep"),
                    eeg_picks=ctx.get("eeg_picks"),
                )
                if cpl.get("status") == "ok":
                    entry["complexity"] = {
                        "summary": cpl.get("summary") or {},
                        "per_channel": cpl.get("per_channel") or [],
                        "time_course": cpl.get("time_course") or {},
                    }
            except Exception:
                pass

    # Connectivity has no mutable per-module parameters, so computing it once suffices.
    elif mod == "connectivity" and "connectivity" not in pop:
        pop.add("connectivity")
        if ctx["psd_bundle"] is not None:
            try:
                wpl, _, _ = compute_wpli_connectivity(
                    selected_segment=seg,
                    clean_ep_mask=~ctx["rej_mask"],
                    ep_dur=ep_dur,
                    h_freq=h_freq if h_freq > 0 else 45.0,
                    hot_zone=ctx["hz"],
                    rec_label=rec_label,
                    segment_idx=aw_i,
                    eeg_ep=ctx.get("eeg_ep"),
                    eeg_picks=ctx.get("eeg_picks"),
                )
                if wpl.get("status") == "ok":
                    entry["wpli"] = {
                        "channels": wpl.get("channels") or [],
                        "bands": wpl.get("bands") or [],
                        "matrices": wpl.get("matrices") or {},
                    }
            except Exception:
                pass

    elif mod == "micro":
        m_sig = _lazy_mod_sig(micro_config)
        if "micro" in pop and lazy_sigs.get("micro") == m_sig:
            return
        pop.add("micro")
        lazy_sigs["micro"] = m_sig
        # Reset prior payload so config changes cannot leave stale spindle/coupling data on failure.
        entry["micro"] = None
        if entry["n_clean"] > 0:
            try:
                ma_sum = extract_window_ma_summary(
                    ctx["win_st"], ctx["win_mk"], ctx["total_dur_min"], df_stages=df_stages
                )
                mpl, _, _ = compute_micro_architecture(
                    selected_segment=seg,
                    clean_ep_mask=~ctx["rej_mask"],
                    ep_dur=ep_dur,
                    win_stages=ctx["win_st"],
                    win_markers=ctx["win_mk"],
                    rejected_intervals=ctx["rej_iv"],
                    sp_fmin=float(micro_config.get("sp_fmin", 12.0)),
                    sp_fmax=float(micro_config.get("sp_fmax", 15.0)),
                    rec_label=rec_label,
                    segment_idx=aw_i,
                    ma_summary=ma_sum,
                )
                if mpl.get("status") == "ok":
                    entry["micro"] = {
                        "summary": mpl.get("summary") or {},
                        "coupling": mpl.get("coupling") or {},
                    }
            except Exception:
                pass

    elif mod == "rem":
        r_sig = _lazy_mod_sig(rem_config)
        if "rem" in pop and lazy_sigs.get("rem") == r_sig:
            return
        pop.add("rem")
        lazy_sigs["rem"] = r_sig
        # Reset prior payload on config change before recomputing REM events.
        entry["rem"] = None
        try:
            total_dur_sec_b = float(seg.times[-1]) if len(seg.times) > 0 else 0.0
            awake_pos = (
                float(awakenings.iloc[aw_i]["Position"])
                if (not awakenings.empty and aw_i < len(awakenings))
                else 0.0
            )
            aw_start_s = max(0.0, ((awake_pos - 1.0) / float(fs)) - total_dur_sec_b) if awake_pos > 0 else None
            rpl, _, _ = compute_rem_density(
                selected_segment=seg,
                clean_ep_mask=~ctx["rej_mask"] if len(ctx["rej_mask"]) else None,
                ep_dur=ep_dur,
                win_stages=ctx["win_st"],
                win_markers=ctx["win_mk"],
                rejected_intervals=ctx["rej_iv"],
                eog_ch1=rem_config["eog_ch1"],
                eog_ch2=rem_config["eog_ch2"],
                min_amp_uv=float(rem_config["min_amp_uv"]),
                dur_min=float(rem_config["dur_min"]),
                dur_max=float(rem_config["dur_max"]),
                rem_only=bool(rem_config["rem_only"]),
                awake_start_sec=aw_start_s,
                rec_label=rec_label,
                segment_idx=aw_i,
            )
            if rpl.get("status") == "ok":
                entry["rem"] = {"summary": rpl.get("summary") or {}}
        except Exception:
            pass

    elif mod == "physiology":
        p_sig = _lazy_mod_sig(physiology_config)
        if "physiology" in pop and lazy_sigs.get("physiology") == p_sig:
            return
        pop.add("physiology")
        lazy_sigs["physiology"] = p_sig
        # Reset prior payload on config change before recomputing autonomic metrics.
        entry["physiology"] = None
        try:
            ppl, _ = compute_physiology_analysis(
                selected_segment=seg,
                win_stages=ctx["win_st"],
                win_markers=ctx["win_mk"],
                rejected_intervals=ctx["rej_iv"],
                ecg_ch=physiology_config["ecg_ch"],
                emg_ch=physiology_config["emg_ch"],
                resp_ch=physiology_config["resp_ch"],
                notch_freq=notch_freq,
                rec_label=rec_label,
                segment_idx=aw_i,
            )
            if ppl.get("status") == "ok":
                entry["physiology"] = {
                    "ecg": ppl.get("ecg") or {},
                    "emg": ppl.get("emg") or {},
                    "resp": ppl.get("resp") or {},
                }
        except Exception:
            pass

    elif mod == "spectrogram":
        tfr_chans = tuple(tfr_config.get("channels") or [])
        tfr_fmax = float(tfr_config.get("fmax", 25.0))
        tfr_win = float(tfr_config.get("win_sec", 4.0))
        stft_sig = (tfr_chans, tfr_fmax, tfr_win)
        if entry.get("_stft_sig") != stft_sig:
            entry["_stft_sig"] = stft_sig
            try:
                entry["stft"] = compute_compact_stft_linear(
                    seg,
                    fmax=tfr_fmax,
                    win_sec=tfr_win,
                    selected_chans=list(tfr_chans) if tfr_chans else None,
                    rej_mask=ctx.get("rej_mask"),
                    ep_dur=ep_dur,
                )
            except Exception:
                entry["stft"] = None
