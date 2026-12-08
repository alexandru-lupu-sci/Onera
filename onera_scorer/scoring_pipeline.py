"""Channel planning, YASA consensus scoring, base DataFrame builders, resume reconciliation, and Int16 encoding."""

from __future__ import annotations

import html as html_lib
from collections import Counter
from pathlib import Path
from typing import Callable

import mne
import numpy as np
import pandas as pd

from onera_common.eeg_shared import safe_get_raw_data

from .eeg_io import (
    EMG_BINS_PER_EP,
    SMOOTH_RESAMPLE_PTS,
    STAGE_ORDER,
    WAVE_PALETTE,
    align_proba_df,
    classify_sleep_channels,
    compute_inter_rater_metrics,
    fast_resample_to_100,
    format_epoch_overlay,
    normalize_stage,
    parse_scoring_upload,
    read_raw_eeg,
    resolve_preset_channels,
)

CH_ORDER_RANK: dict[str, int] = {
    "eog": 0,
    "eeg": 1,
    "emg": 2,
    "ecg": 3,
    "resp": 4,
    "misc": 5,
}


def build_channel_meta_entry(
    ch_name: str,
    ctype: str,
    ylim: float,
    *,
    include_display_fields: bool = True,
    wave: np.ndarray | None = None,
    all_finite: bool | None = None,
) -> dict[str, object]:
    """Construct a channel metadata dict for UI state or binary Int16 packing.

    ``ylim`` and ``encodeMax`` are in µV for bioelectric types
    (``eeg``/``eog``/``emg``/``ecg``) and native units for ``resp``/``misc``.
    Returns ``{name, type, ylim, encodeMax, [unit, color], [wave], [all_finite]}``.
    """
    ct = str(ctype).lower()
    yl = float(ylim)
    # Reserve at least +-300 uV Int16 range for EEG/EOG so UI amplitude zoom never clips.
    enc = max(yl, 300.0) if ct in ("eeg", "eog") else max(yl, 1e-12)
    entry: dict[str, object] = {
        "name": ch_name,
        "type": ct,
        "ylim": yl,
        "encodeMax": float(enc),
    }
    if include_display_fields:
        entry["unit"] = "(µV)" if ct in ("eeg", "eog", "emg", "ecg") else "(raw)"
        entry["color"] = WAVE_PALETTE.get(ct, "#5c6b7a")
    if wave is not None:
        entry["wave"] = wave
    if all_finite is not None:
        entry["all_finite"] = bool(all_finite)
    return entry


def parse_scoring_mode(config: dict[str, object]) -> dict[str, object]:
    """Resolve normalized scoring mode flags from job config.

    Maps ``mode`` in ``{auto, manual, resume, consensus}`` plus
    ``consensus_with_yasa``/``resume_with_yasa`` onto canonical ``scoring_mode``
    values (``"auto"``, ``"manual"``, ``"consensus"``) and boolean flags.
    """
    mode = str(config.get("mode") or "auto").lower()
    is_consensus_run = mode == "consensus"
    consensus_with_yasa = is_consensus_run and bool(config.get("consensus_with_yasa", False))
    is_resume_run = mode == "resume"
    resume_with_yasa = is_resume_run and bool(config.get("resume_with_yasa", False))
    is_yasa_run = (mode == "auto") or resume_with_yasa or consensus_with_yasa
    is_manual_run = (mode == "manual") or (is_resume_run and not resume_with_yasa)
    scoring_mode = "consensus" if is_consensus_run else ("manual" if is_manual_run else "auto")
    return {
        "mode": mode,
        "is_consensus_run": is_consensus_run,
        "consensus_with_yasa": consensus_with_yasa,
        "is_resume_run": is_resume_run,
        "resume_with_yasa": resume_with_yasa,
        "is_yasa_run": is_yasa_run,
        "is_manual_run": is_manual_run,
        "scoring_mode": scoring_mode,
    }


def resolve_channel_plan(
    config: dict[str, object],
    all_ch_names: list[str],
    is_yasa_run: bool,
) -> dict[str, object]:
    """Validate and resolve reference, YASA, display, and raw pick channel sets.

    Non-YASA runs fall back to the first 4 non-reference channels ordered by
    ``CH_ORDER_RANK`` if no display channels are requested. YASA runs place
    ``yasa_chs`` first in ``needed_chs`` (required by ``run_yasa_consensus_passes``).

    Raises:
        ValueError: If no display/EEG channels remain or EOG/EMG collide with
            active EEG, reference, or each other.
    """
    ref_chs = [c for c in (config.get("refs") or []) if c in all_ch_names]  # type: ignore[union-attr]
    ref_key = tuple(sorted(ref_chs))
    requested_vis = list(
        dict.fromkeys(
            c
            for c in (config.get("visual_chs") or config.get("manual_chs") or [])  # type: ignore[union-attr]
            if c in all_ch_names and c not in ref_chs
        )
    )

    if not is_yasa_run:
        display_chs = list(requested_vis)
        if not display_chs:
            non_ref_fallback = [c for c in all_ch_names if c not in ref_chs][:4] or list(all_ch_names[:4])
            man_types_preview = classify_sleep_channels(non_ref_fallback, ref_chs=ref_chs)
            display_chs = sorted(
                list(dict.fromkeys(non_ref_fallback)),
                key=lambda c: CH_ORDER_RANK.get(man_types_preview.get(c, "eeg"), 5),
            )
        if not display_chs:
            raise ValueError("No valid display channels selected.")
        pick_chs = list(dict.fromkeys(display_chs + ref_chs))
        return {
            "ref_chs": ref_chs,
            "ref_key": ref_key,
            "eog_ch": None,
            "emg_ch": None,
            "active_eegs": [],
            "yasa_chs": [],
            "needed_chs": list(display_chs),
            "display_chs": display_chs,
            "disp_picks": list(range(len(display_chs))),
            "pick_chs": pick_chs,
            "auto_type_overrides": {},
            "needed_types_preview": [],
            "wave_cache_key": ("manual", tuple(display_chs), ref_key),
        }

    primary_eeg = str(config.get("primary_eeg") or "")
    raw_eog = config.get("eog")
    raw_emg = config.get("emg")
    eog_ch = None if raw_eog in (None, "", "(None)") else str(raw_eog)
    emg_ch = None if raw_emg in (None, "", "(None)") else str(raw_emg)
    if eog_ch not in all_ch_names:
        eog_ch = None
    if emg_ch not in all_ch_names:
        emg_ch = None

    if bool(config.get("multi_electrode", False)):
        active_eegs = resolve_preset_channels(
            str(config.get("electrode_preset") or ""),
            all_ch_names,
            primary_eeg,
            custom_eegs=list(config.get("custom_eegs") or []),  # type: ignore[arg-type]
        )
    else:
        active_eegs = [primary_eeg]

    active_eegs = [c for c in active_eegs if c not in ref_chs and c in all_ch_names]
    if not active_eegs:
        raise ValueError("No valid EEG channels available after excluding references.")
    if eog_ch and (eog_ch in active_eegs or eog_ch in ref_chs):
        raise ValueError(
            f"Channel '{eog_ch}' cannot be used as both EOG and an EEG/reference channel."
        )
    if emg_ch and (emg_ch in active_eegs or emg_ch in ref_chs):
        raise ValueError(
            f"Channel '{emg_ch}' cannot be used as both EMG and an EEG/reference channel."
        )
    if eog_ch and emg_ch and eog_ch == emg_ch:
        raise ValueError(f"Channel '{eog_ch}' cannot be selected as both EOG and EMG.")

    yasa_chs = list(
        dict.fromkeys(c for c in active_eegs + [eog_ch, emg_ch] if c and c in all_ch_names)
    )
    # Invariant: yasa_chs must lead needed_chs because run_yasa_consensus_passes slices [:len(yasa_chs)].
    needed_chs = list(dict.fromkeys(yasa_chs + requested_vis))
    pick_chs = list(dict.fromkeys(needed_chs + ref_chs))

    auto_type_overrides: dict[str, str] = {c: "eeg" for c in active_eegs}
    if eog_ch:
        auto_type_overrides[eog_ch] = "eog"
    if emg_ch:
        auto_type_overrides[emg_ch] = "emg"

    needed_types_map = classify_sleep_channels(needed_chs, ref_chs=ref_chs)
    needed_types_map.update(auto_type_overrides)
    needed_types_preview = [needed_types_map.get(c, "eeg") for c in needed_chs]

    if requested_vis:
        disp_picks = [needed_chs.index(c) for c in requested_vis if c in needed_chs]
    else:
        disp_picks = sorted(
            range(len(needed_chs)),
            key=lambda i: CH_ORDER_RANK.get(needed_types_preview[i], 5),
        )
    if not disp_picks:
        disp_picks = list(range(min(3, len(needed_chs))))
    display_chs = [needed_chs[i] for i in disp_picks]
    disp_types_preview = tuple(needed_types_preview[i] for i in disp_picks)
    return {
        "ref_chs": ref_chs,
        "ref_key": ref_key,
        "eog_ch": eog_ch,
        "emg_ch": emg_ch,
        "active_eegs": active_eegs,
        "yasa_chs": yasa_chs,
        "needed_chs": needed_chs,
        "display_chs": display_chs,
        "disp_picks": disp_picks,
        "pick_chs": pick_chs,
        "auto_type_overrides": auto_type_overrides,
        "needed_types_preview": needed_types_preview,
        "wave_cache_key": ("auto", tuple(display_chs), disp_types_preview, ref_key),
    }


def stream_missing_raw_channels(
    eeg_path: Path,
    raw_channels: dict[str, np.ndarray],
    need_chs: list[str],
    n_times: int,
    raw_sf: float,
    *,
    on_chunk: Callable[[int, int, int, int], None] | None = None,
) -> list[str]:
    """Stream uncached channels from disk in 600 s ``float32`` chunks (Volts) into ``raw_channels``.

    Args:
        eeg_path: Recording path.
        raw_channels: Shared channel cache dict mutated in-place.
        need_chs: Channel names required.
        n_times: Total sample count of the recording.
        raw_sf: Native sampling rate in Hz.
        on_chunk: Optional callback ``(end_idx, n_times, n_missing, chunk_samps)``.

    Returns:
        List of newly loaded channel names.
    """
    missing = [c for c in need_chs if c not in raw_channels]
    if not missing or n_times <= 0:
        return []
    raw = read_raw_eeg(eeg_path, preload=False)
    buf = np.empty((len(missing), n_times), dtype=np.float32)
    chunk_samps = max(1, int(round(600.0 * raw_sf)))
    for s in range(0, n_times, chunk_samps):
        e = min(s + chunk_samps, n_times)
        buf[:, s:e] = safe_get_raw_data(raw, picks=missing, start=s, stop=e).astype(np.float32, copy=False)
        if on_chunk is not None:
            on_chunk(e, n_times, len(missing), chunk_samps)
    for mi, mch in enumerate(missing):
        raw_channels[mch] = buf[mi]
    return missing


def assemble_referenced_channels(
    raw_channels: dict[str, np.ndarray],
    ch_list: list[str],
    ref_chs: list[str],
    n_times: int,
    type_overrides: dict[str, str] | None = None,
) -> tuple[np.ndarray, list[str]]:
    """Build a ``float32`` signal matrix (Volts) for ``ch_list``, re-referencing EEG leads only.

    Subtracts the NaN-safe ``float64`` mean of ``ref_chs`` from channels typed as
    ``"eeg"``; non-EEG channels are copied unreferenced.

    Returns:
        Tuple ``(matrix_v, ch_types_out)`` with shape ``(len(ch_list), n_times)``.
    """
    types_map = classify_sleep_channels(ch_list, ref_chs=ref_chs)
    if type_overrides:
        types_map.update(type_overrides)
    ch_types_out = [types_map.get(c, "eeg") for c in ch_list]
    loaded_refs = [rc for rc in ref_chs if rc in raw_channels]
    ref_sig: np.ndarray | None = None
    if loaded_refs:
        # Accumulate finite reference mean in float64 to avoid precision loss and NaN propagation.
        ref_acc = np.zeros(n_times, dtype=np.float64)
        ref_cnt = np.zeros(n_times, dtype=np.int32)
        for rc in loaded_refs:
            rc_arr = np.asarray(raw_channels[rc], dtype=np.float64)
            fin = np.isfinite(rc_arr)
            ref_acc += np.where(fin, rc_arr, 0.0)
            ref_cnt += fin
        # Clamp denominator with np.maximum(1, ...) to prevent eager NumPy divide-by-zero warnings inside np.where.
        ref_sig = np.where(ref_cnt > 0, ref_acc / np.maximum(1, ref_cnt), 0.0).astype(np.float32)
    out = np.empty((len(ch_list), n_times), dtype=np.float32)
    for ci, (ch, ct) in enumerate(zip(ch_list, ch_types_out)):
        src = raw_channels[ch]
        if ref_sig is not None and ct == "eeg":
            np.subtract(src, ref_sig, out=out[ci])
        else:
            out[ci] = src
    return out, ch_types_out


def run_yasa_consensus_passes(
    *,
    raw_channels: dict[str, np.ndarray],
    needed_chs: list[str],
    yasa_chs: list[str],
    active_eegs: list[str],
    eog_ch: str | None,
    emg_ch: str | None,
    ref_chs: list[str],
    ref_key: tuple[str, ...],
    auto_type_overrides: dict[str, str],
    needed_types_preview: list[str],
    disp_picks: list[int],
    wave_cache_hit: bool,
    n_times: int,
    raw_sf: float,
    raw_meas_date: object,
    yasa_passes: dict[tuple[object, ...], tuple[np.ndarray, list[str]]],
    progress_cb: Callable[[int, str], None],
    get_pct: Callable[[], int],
) -> dict[str, object]:
    """Prepare 100 Hz ``RawArray`` if needed, run cached YASA passes, and soft-vote probabilities.

    Requires ``raw_sf > 80.0`` Hz (raises ``ValueError`` otherwise) and assumes
    ``yasa_chs`` forms the leading prefix of ``needed_chs``. Caches each
    ``(eeg_ch, eog_ch, emg_ch, ref_key)`` pass in ``yasa_passes``, reports
    progress from 58% to 90%, and returns soft-voted ``0–100%`` metrics.
    """
    import time as _time

    t_res0 = _time.perf_counter()
    missing_yasa_eegs = [e for e in active_eegs if (e, eog_ch, emg_ch, ref_key) not in yasa_passes]
    disp_data_v: np.ndarray | None = None
    needed_types = list(needed_types_preview)
    raw_100 = None

    if not wave_cache_hit or missing_yasa_eegs:
        needed_data_v, needed_types = assemble_referenced_channels(
            raw_channels, needed_chs, ref_chs, n_times, type_overrides=auto_type_overrides
        )
        if not wave_cache_hit:
            disp_data_v = needed_data_v[disp_picks]
        if missing_yasa_eegs:
            if float(raw_sf) <= 80.0:
                raise ValueError(
                    f"Automated YASA scoring requires a native sampling rate > 80 Hz (recording is {float(raw_sf):g} Hz)."
                )
            progress_cb(58, "Preparing 100 Hz copy for YASA...")
            n_yasa = len(yasa_chs)
            # YASA requires 100 Hz float64 RawArray inputs while display waveforms stay at native rate;
            # yasa_chs leads needed_chs per resolve_channel_plan().
            data_100, _ = fast_resample_to_100(needed_data_v[:n_yasa], raw_sf)
            info_100 = mne.create_info(ch_names=yasa_chs, sfreq=100.0, ch_types=needed_types[:n_yasa])
            if raw_meas_date is not None:
                info_100.set_meas_date(raw_meas_date)  # type: ignore[arg-type]
            raw_100 = mne.io.RawArray(data_100.astype(np.float64, copy=False), info_100, verbose="ERROR")
            del data_100
        del needed_data_v
    progress_cb(
        65,
        "Prepared 100 Hz copy for YASA (native display rate)"
        if (not wave_cache_hit or missing_yasa_eegs)
        else "Reusing cached YASA & waveforms",
    )
    t_resample = _time.perf_counter() - t_res0

    t_yasa0 = _time.perf_counter()
    pass_probas: list[np.ndarray] = []
    pass_preds: list[list[str]] = []
    n_passes_tot = len(active_eegs)
    if missing_yasa_eegs:
        # Lazy import keeps Manual/Consensus startup fast when YASA is not needed.
        import yasa
    for pi, eeg_ch in enumerate(active_eegs):
        # Cache each single-derivation pass so threshold/preset tweaks reuse predictions.
        y_key = (eeg_ch, eog_ch, emg_ch, ref_key)
        cached_pass = yasa_passes.get(y_key)
        if cached_pass is not None:
            p_arr, p_list = cached_pass
            progress_cb(
                65 + int(round(25.0 * (pi + 1) / n_passes_tot)),
                f"YASA pass {pi + 1}/{n_passes_tot} ({eeg_ch}) [cached]",
            )
        else:
            progress_cb(get_pct(), f"YASA scoring {pi + 1}/{n_passes_tot}: {eeg_ch}...")
            sls = yasa.SleepStaging(raw_100, eeg_name=eeg_ch, eog_name=eog_ch, emg_name=emg_ch)
            hyp = sls.predict()
            p_arr = align_proba_df(hyp.proba)
            p_list = [normalize_stage(s) for s in hyp.hypno.tolist()]
            yasa_passes[y_key] = (p_arr, p_list)
            progress_cb(
                65 + int(round(25.0 * (pi + 1) / n_passes_tot)),
                f"Scored YASA pass {pi + 1}/{n_passes_tot}: {eeg_ch}",
            )
        pass_probas.append(p_arr)
        pass_preds.append(p_list)
    if raw_100 is not None:
        del raw_100
    t_yasa = _time.perf_counter() - t_yasa0

    # Soft-vote consensus averages class probabilities across active EEG passes;
    # min() guards against minor epoch-count mismatches, and top2_idx handles ties safely.
    n_epochs = min(p.shape[0] for p in pass_probas)
    proba_stack = np.stack([p[:n_epochs] for p in pass_probas], axis=0)
    avg_proba = np.mean(proba_stack, axis=0)
    n_passes = proba_stack.shape[0]

    raw_yasa_stages: list[str] = []
    agreement_pcts: list[float] = []
    confidence_pcts: list[float] = []
    runner_ups: list[str] = []
    margin_pcts: list[float] = []
    vote_summaries: list[str] = []
    for ep in range(n_epochs):
        ep_probs = avg_proba[ep]
        votes = [pass_preds[m][ep] for m in range(n_passes)]
        chosen = STAGE_ORDER[int(np.argmax(ep_probs))]
        chosen_idx = STAGE_ORDER.index(chosen)
        agree = 100.0 * (votes.count(chosen) / float(n_passes))
        conf = 100.0 * float(ep_probs[chosen_idx])
        sorted_idxs = np.argsort(ep_probs)[::-1]
        top2_idx = sorted_idxs[1] if sorted_idxs[0] == chosen_idx else sorted_idxs[0]
        runner = STAGE_ORDER[int(top2_idx)]
        margin = 100.0 * float(ep_probs[chosen_idx] - ep_probs[top2_idx])
        vote_counts = Counter(votes).most_common()
        vote_str = " | ".join(f"{k}:{v}" for k, v in vote_counts)

        raw_yasa_stages.append(chosen)
        agreement_pcts.append(round(agree, 1))
        confidence_pcts.append(round(conf, 1))
        runner_ups.append(runner)
        margin_pcts.append(round(margin, 1))
        vote_summaries.append(vote_str)

    return {
        "n_epochs": n_epochs,
        "disp_data_v": disp_data_v,
        "needed_types": needed_types,
        "t_resample": t_resample,
        "t_yasa": t_yasa,
        "raw_yasa_stages": raw_yasa_stages,
        "agreement_pcts": agreement_pcts,
        "confidence_pcts": confidence_pcts,
        "runner_ups": runner_ups,
        "margin_pcts": margin_pcts,
        "vote_summaries": vote_summaries,
        "avg_proba": avg_proba,
    }


def _shared_base_columns(
    n_epochs: int,
    time_starts: list[str],
    time_ends: list[str],
    pos_starts: list[int],
    epoch_len_samples: list[int],
    override_sources: list[str],
) -> dict[str, object]:
    """Return common columns across modes: 0-based ``Epoch``, 1-based ``Epoch_Num``, times, 1-indexed positions, and overrides."""
    return {
        "Epoch": np.arange(n_epochs, dtype=int),
        "Epoch_Num": np.arange(1, n_epochs + 1, dtype=int),
        "Time_Start": time_starts,
        "Time_End": time_ends,
        "Position_Sample": pos_starts,
        "Length_Samples": epoch_len_samples,
        "Override_Source": override_sources,
    }


def build_consensus_base_df(
    *,
    config: dict[str, object],
    n_epochs: int,
    fs_marker: float,
    output_dir: Path,
    eeg_path: Path,
    scorer1_filename: str | None,
    scorer1_bytes: bytes | None,
    scorer2_filename: str | None,
    scorer2_bytes: bytes | None,
    time_starts: list[str],
    time_ends: list[str],
    pos_starts: list[int],
    epoch_len_samples: list[int],
    override_sources: list[str],
    consensus_with_yasa: bool,
    raw_yasa_stages: list[str],
    confidence_pcts: list[float],
    agreement_pcts: list[float],
    runner_ups: list[str],
    margin_pcts: list[float],
    vote_summaries: list[str],
    avg_proba: np.ndarray | None,
    thresh: float,
    meas_date: object = None,
) -> tuple[pd.DataFrame, dict[str, object], list[int], list[bool], int, list[int]]:
    """Build consensus-mode base DataFrame, IRR metadata, and initial flagged state.

    Parses Scorer 1 and 2 uploads (``lookup_sidecar=False``, ``fs_marker`` in Hz),
    initializes ``+MA`` as the union ``s1_ma | s2_ma``, defaults conflicts to Scorer 1
    unless YASA auto-resolves (``y_conf >= thresh`` [0–100%] matching Scorer 1 or 2),
    and returns ``(base_df, consensus_meta, resume_base_ma, is_flagged, init_active, [init_active])``.
    """
    s1_stages, s1_ma, s1_meta, _, _ = parse_scoring_upload(
        str(scorer1_filename),
        scorer1_bytes or b"",
        n_epochs,
        fs_marker,
        output_dir,
        eeg_path,
        lookup_sidecar=False,
        meas_date=meas_date,  # type: ignore[arg-type]
    )
    s2_stages, s2_ma, s2_meta, _, _ = parse_scoring_upload(
        str(scorer2_filename),
        scorer2_bytes or b"",
        n_epochs,
        fs_marker,
        output_dir,
        eeg_path,
        lookup_sidecar=False,
        meas_date=meas_date,  # type: ignore[arg-type]
    )
    s1_label = str(config.get("scorer1_label") or "").strip()[:32] or "Scorer 1"
    s2_label = str(config.get("scorer2_label") or "").strip()[:32] or "Scorer 2"
    flag_ma_diffs = bool(config.get("flag_ma_diffs", False))
    auto_resolve_yasa = bool(config.get("auto_resolve_yasa", False)) and consensus_with_yasa
    irr = compute_inter_rater_metrics(s1_stages, s2_stages, s1_ma, s2_ma)

    # Initialize consensus +MA as the union of both scorers; stage conflicts default to Scorer 1 unless resolved.
    resume_base_ma = sorted(s1_ma | s2_ma)
    auto_stages: list[str] = []
    is_flagged: list[bool] = []
    flag_reasons: list[str] = []
    base_status: list[str] = []
    base_hover: list[str] = []
    stage_diff_list: list[bool] = []
    ma_diff_list: list[bool] = []
    yasa_resolved_list: list[bool] = []
    s1_ma_list: list[bool] = []
    s2_ma_list: list[bool] = []

    for i in range(n_epochs):
        s1_st = s1_stages[i]
        s2_st = s2_stages[i]
        s1_has_ma = i in s1_ma
        s2_has_ma = i in s2_ma
        st_diff = s1_st != s2_st
        ma_diff = s1_has_ma != s2_has_ma
        s1_ma_list.append(s1_has_ma)
        s2_ma_list.append(s2_has_ma)
        stage_diff_list.append(st_diff)
        ma_diff_list.append(ma_diff)

        y_st = raw_yasa_stages[i] if consensus_with_yasa else ""
        y_conf = float(confidence_pcts[i]) if consensus_with_yasa else float("nan")
        y_tie_break = False

        # YASA auto tie-break only settles a disagreement when confident AND matching Scorer 1 or 2.
        if not st_diff:
            init_st = s1_st
        elif (
            auto_resolve_yasa
            and np.isfinite(y_conf)
            and y_conf >= thresh
            and y_st in (s1_st, s2_st)
            and y_st != "UNS"
        ):
            init_st = y_st
            y_tie_break = True
        else:
            init_st = s1_st

        yasa_resolved_list.append(y_tie_break)
        flagged_i = (st_diff and not y_tie_break) or (flag_ma_diffs and ma_diff)
        reasons_c: list[str] = []
        if st_diff and y_tie_break:
            win_lbl = s1_label if init_st == s1_st else s2_label
            st_lbl = "YASA Tie-Break (+MA Diff)" if (flag_ma_diffs and ma_diff) else "YASA Tie-Break"
            reasons_c.append(f"YASA Tie-Break → {win_lbl} ({y_conf:.1f}%)")
            if flag_ma_diffs and ma_diff:
                reasons_c.append("+MA diff")
        elif st_diff:
            st_lbl = "Disagreement"
            reasons_c.append(f"{s1_label}: {s1_st} vs {s2_label}: {s2_st}")
            if consensus_with_yasa and np.isfinite(y_conf):
                if auto_resolve_yasa and y_conf < thresh:
                    reasons_c.append(f"YASA: {y_st} ({y_conf:.1f}% < {thresh:.0f}%)")
                elif auto_resolve_yasa and y_st not in (s1_st, s2_st):
                    reasons_c.append(f"YASA disagrees: {y_st} ({y_conf:.1f}%)")
                else:
                    reasons_c.append(f"YASA: {y_st} ({y_conf:.1f}%)")
            if ma_diff:
                reasons_c.append("+MA diff")
        elif flag_ma_diffs and ma_diff:
            st_lbl = "+MA Diff"
            ma_holder = s1_label if s1_has_ma else s2_label
            reasons_c.append(f"Stage Agreed ({s1_st}); +MA by {ma_holder}")
        else:
            st_lbl = "Agreed"
            reasons_c.append(f"Agreed ({s1_st})")
            if ma_diff:
                ma_holder = s1_label if s1_has_ma else s2_label
                reasons_c.append(f"+MA kept ({ma_holder})")

        if override_sources[i]:
            reasons_c.append(override_sources[i])
        reason_str = "; ".join(reasons_c)
        _, hv_html = format_epoch_overlay(
            idx=i,
            auto_stage=init_st,
            final_stage=init_st,
            is_manual_edit=False,
            # Keep Base_Hover free of +MA so dynamic patches/build_scored_epochs_df can toggle +MA cleanly.
            has_ma=False,
            base_status=st_lbl,
            base_hover="",
            time_start=time_starts[i],
            time_end=time_ends[i],
            conf_pct=y_conf,
            agr_pct=float(agreement_pcts[i]) if consensus_with_yasa else float("nan"),
            flag_reason=reason_str,
            is_manual_mode=False,
            is_consensus_mode=True,
            s1_label=s1_label,
            s2_label=s2_label,
            s1_stage=s1_st,
            s2_stage=s2_st,
            s1_ma=s1_has_ma,
            s2_ma=s2_has_ma,
            has_yasa=consensus_with_yasa,
            yasa_stage=y_st,
        )
        auto_stages.append(init_st)
        is_flagged.append(flagged_i)
        flag_reasons.append(reason_str)
        base_status.append(st_lbl)
        base_hover.append(hv_html)

    nan_col = np.full(n_epochs, np.nan, dtype=float)
    cols = _shared_base_columns(n_epochs, time_starts, time_ends, pos_starts, epoch_len_samples, override_sources)
    cols.update({
        "Raw_YASA_Stage": raw_yasa_stages if consensus_with_yasa else [""] * n_epochs,
        "Auto_Stage": auto_stages,
        "Confidence_Pct": confidence_pcts if consensus_with_yasa else nan_col,
        "Agreement_Pct": agreement_pcts if consensus_with_yasa else nan_col.copy(),
        "RunnerUp_Stage": runner_ups if consensus_with_yasa else [""] * n_epochs,
        "Margin_Pct": margin_pcts if consensus_with_yasa else nan_col.copy(),
        "Prob_W": np.round(avg_proba[:, 0] * 100.0, 1) if avg_proba is not None else nan_col.copy(),
        "Prob_N1": np.round(avg_proba[:, 1] * 100.0, 1) if avg_proba is not None else nan_col.copy(),
        "Prob_N2": np.round(avg_proba[:, 2] * 100.0, 1) if avg_proba is not None else nan_col.copy(),
        "Prob_N3": np.round(avg_proba[:, 3] * 100.0, 1) if avg_proba is not None else nan_col.copy(),
        "Prob_REM": np.round(avg_proba[:, 4] * 100.0, 1) if avg_proba is not None else nan_col.copy(),
        "Pass_Votes": vote_summaries if consensus_with_yasa else [""] * n_epochs,
        "Scorer1_Stage": s1_stages,
        "Scorer2_Stage": s2_stages,
        "Scorer1_MA": s1_ma_list,
        "Scorer2_MA": s2_ma_list,
        "Stage_Diff": stage_diff_list,
        "MA_Diff": ma_diff_list,
        "YASA_Resolved": yasa_resolved_list,
        "Is_Flagged": is_flagged,
        "Flag_Reason": flag_reasons,
        "Base_Status": base_status,
        "Base_Hover": base_hover,
    })
    base_df = pd.DataFrame(cols)
    consensus_meta = {
        "scorer1_label": s1_label,
        "scorer2_label": s2_label,
        "scorer1_file": s1_meta,
        "scorer2_file": s2_meta,
        "flag_ma_diffs": flag_ma_diffs,
        "has_yasa": consensus_with_yasa,
        "auto_resolve_yasa": auto_resolve_yasa,
        "n_yasa_resolved": sum(1 for yr in yasa_resolved_list if yr),
        "irr": irr,
        "stage_diff_indices": [i for i, d in enumerate(stage_diff_list) if d],
        "ma_diff_indices": [i for i, d in enumerate(ma_diff_list) if d],
        "yasa_resolved_indices": [i for i, r in enumerate(yasa_resolved_list) if r],
    }
    init_active = next((i for i, f in enumerate(is_flagged) if f), 0)
    return base_df, consensus_meta, resume_base_ma, is_flagged, init_active, [init_active]


def build_manual_base_df(
    *,
    is_resume_run: bool,
    resume_filename: str | None,
    resume_bytes: bytes | None,
    n_epochs: int,
    fs_marker: float,
    output_dir: Path,
    eeg_path: Path,
    time_starts: list[str],
    time_ends: list[str],
    pos_starts: list[int],
    epoch_len_samples: list[int],
    override_sources: list[str],
    meas_date: object = None,
) -> tuple[pd.DataFrame, dict[str, object] | None, list[int], dict[int, str] | None, list[bool], int, list[int]]:
    """Build manual-mode (or resume without YASA) base DataFrame and initial selection.

    Fresh manual sets ``"W"`` on wake overrides and ``"UNS"`` elsewhere; resume
    imports uploaded stages as the frozen baseline. Returns the 7-tuple
    ``(base_df, resume_meta, resume_base_ma, resume_init_edits, is_flagged, init_active, [init_active])``.
    """
    resume_meta: dict[str, object] | None = None
    resume_base_ma: list[int] = []
    resume_init_edits: dict[int, str] | None = None

    if is_resume_run:
        imp_stages, imp_ma, resume_meta, _, _ = parse_scoring_upload(
            str(resume_filename), resume_bytes or b"", n_epochs, fs_marker, output_dir, eeg_path, meas_date=meas_date  # type: ignore[arg-type]
        )
        auto_stages = list(imp_stages)
        resume_base_ma = sorted(imp_ma)
        resume_init_edits = {}
    else:
        auto_stages = ["W" if override_sources[i] else "UNS" for i in range(n_epochs)]

    is_flagged = [False] * n_epochs
    flag_reasons: list[str] = []
    base_status: list[str] = []
    base_hover: list[str] = []
    for i in range(n_epochs):
        ov_src = override_sources[i]
        if is_resume_run:
            if auto_stages[i] != "UNS":
                st_lbl = "Imported"
                reason_str = f"Imported ({ov_src})" if ov_src else "Imported"
            else:
                st_lbl = "Unscored"
                reason_str = f"Unscored ({ov_src})" if ov_src else "Unscored"
        else:
            is_forced = bool(ov_src)
            st_lbl = "Wake Override" if is_forced else "Unscored"
            reason_str = f"Forced Wake ({ov_src})" if is_forced else "Unscored"
        flag_reasons.append(reason_str)
        base_status.append(st_lbl)
        base_hover.append(
            f"<b>Ep #{i + 1}</b> ({html_lib.escape(str(time_starts[i]))}–{html_lib.escape(str(time_ends[i]))})<br>"
            f"Stage: <b>{html_lib.escape(str(auto_stages[i]))}</b> ({html_lib.escape(str(st_lbl))})<br>"
            f"Note: {html_lib.escape(str(reason_str))}"
        )

    nan_col = np.full(n_epochs, np.nan, dtype=float)
    cols = _shared_base_columns(n_epochs, time_starts, time_ends, pos_starts, epoch_len_samples, override_sources)
    cols.update({
        "Raw_YASA_Stage": auto_stages,
        "Auto_Stage": auto_stages,
        "Confidence_Pct": nan_col,
        "Agreement_Pct": nan_col.copy(),
        "RunnerUp_Stage": [""] * n_epochs,
        "Margin_Pct": nan_col.copy(),
        "Prob_W": nan_col.copy(),
        "Prob_N1": nan_col.copy(),
        "Prob_N2": nan_col.copy(),
        "Prob_N3": nan_col.copy(),
        "Prob_REM": nan_col.copy(),
        "Pass_Votes": [""] * n_epochs,
        "Is_Flagged": is_flagged,
        "Flag_Reason": flag_reasons,
        "Base_Status": base_status,
        "Base_Hover": base_hover,
    })
    base_df = pd.DataFrame(cols)
    init_active = next((i for i, st in enumerate(auto_stages) if st == "UNS"), 0)
    return base_df, resume_meta, resume_base_ma, resume_init_edits, is_flagged, init_active, [init_active]


def build_auto_base_df(
    *,
    n_epochs: int,
    time_starts: list[str],
    time_ends: list[str],
    pos_starts: list[int],
    epoch_len_samples: list[int],
    override_sources: list[str],
    raw_yasa_stages: list[str],
    confidence_pcts: list[float],
    agreement_pcts: list[float],
    runner_ups: list[str],
    margin_pcts: list[float],
    vote_summaries: list[str],
    avg_proba: np.ndarray,
    active_eegs: list[str],
    thresh: float,
    excl_wake: bool,
) -> tuple[pd.DataFrame, list[str], list[bool]]:
    """Build auto YASA base DataFrame with confidence/transition/margin flag annotations.

    Forces ``"W"`` on wake overrides, flags ``confidence < thresh`` (0–100%)
    unless ``excl_wake`` excludes forced wake, scales ``Prob_*`` to ``0–100%``,
    and returns ``(base_df, auto_stages, is_flagged)``.
    """
    auto_stages = ["W" if override_sources[ep] else raw_yasa_stages[ep] for ep in range(n_epochs)]
    flag_reasons: list[str] = []
    is_flagged: list[bool] = []
    base_status: list[str] = []
    base_hover: list[str] = []

    for i in range(n_epochs):
        ov_src = override_sources[i]
        is_forced = bool(ov_src)
        conf_i = confidence_pcts[i]
        agr_i = agreement_pcts[i]
        auto_i = auto_stages[i]
        run_i = runner_ups[i]
        mar_i = margin_pcts[i]
        low_conf = conf_i < thresh
        reasons: list[str] = []

        if is_forced:
            reasons.append(f"Forced Wake ({ov_src})")
        else:
            if agr_i < 80.0:
                reasons.append(f"Low Agreement ({agr_i:.0f}%)")
            prev_st = auto_stages[i - 1] if i > 0 else auto_i
            next_st = auto_stages[i + 1] if i < n_epochs - 1 else auto_i
            if prev_st != auto_i or next_st != auto_i:
                reasons.append(f"Transition ({prev_st}→{auto_i}→{next_st})")
            if mar_i < 15.0:
                reasons.append(f"Narrow Margin ({auto_i} vs {run_i}: Δ{mar_i:.1f}%)")
            if (auto_i == "N1" or run_i == "N1") and low_conf:
                reasons.append("N1 Uncertainty")
            if low_conf and not reasons:
                reasons.append(f"Low Prob ({conf_i:.1f}%)")

        flagged = low_conf and not (excl_wake and is_forced)
        reason_str = "; ".join(reasons) if reasons else "High Confidence"
        st_lbl = "Wake Override" if is_forced else ("Flagged" if flagged else "Auto")
        is_flagged.append(flagged)
        flag_reasons.append(reason_str)
        base_status.append(st_lbl)
        agr_hover = f" | Agree: {agr_i:.0f}%" if len(active_eegs) > 1 else ""
        if is_forced:
            conf_hover = f"YASA Raw: <b>{html_lib.escape(str(raw_yasa_stages[i]))}</b> ({conf_i:.1f}%){agr_hover}<br>"
        else:
            conf_hover = f"Confidence: <b>{conf_i:.1f}%</b>{agr_hover}<br>"
        base_hover.append(
            f"<b>Ep #{i + 1}</b> ({html_lib.escape(str(time_starts[i]))}–{html_lib.escape(str(time_ends[i]))})<br>"
            f"Stage: <b>{html_lib.escape(str(auto_i))}</b> ({html_lib.escape(str(st_lbl))})<br>"
            f"{conf_hover}"
            f"Note: {html_lib.escape(str(reason_str))}"
        )

    cols = _shared_base_columns(n_epochs, time_starts, time_ends, pos_starts, epoch_len_samples, override_sources)
    cols.update({
        "Raw_YASA_Stage": raw_yasa_stages,
        "Auto_Stage": auto_stages,
        "Confidence_Pct": confidence_pcts,
        "Agreement_Pct": agreement_pcts,
        "RunnerUp_Stage": runner_ups,
        "Margin_Pct": margin_pcts,
        "Prob_W": np.round(avg_proba[:, 0] * 100.0, 1),
        "Prob_N1": np.round(avg_proba[:, 1] * 100.0, 1),
        "Prob_N2": np.round(avg_proba[:, 2] * 100.0, 1),
        "Prob_N3": np.round(avg_proba[:, 3] * 100.0, 1),
        "Prob_REM": np.round(avg_proba[:, 4] * 100.0, 1),
        "Pass_Votes": vote_summaries,
        "Is_Flagged": is_flagged,
        "Flag_Reason": flag_reasons,
        "Base_Status": base_status,
        "Base_Hover": base_hover,
    })
    return pd.DataFrame(cols), auto_stages, is_flagged


def _extract_sidecar_edits(sidecar: dict[str, object]) -> dict[int, str]:
    """Extract 0-based manual overrides from an ``.onera.json`` sidecar.

    For manual-mode sidecars, promotes all non-``"UNS"`` ``final_stages`` into
    edits first so human-scored epochs are not overwritten when resuming with YASA.
    """
    if sidecar.get("scoring_mode") == "manual" and sidecar.get("final_stages") is not None:
        edits = {
            i: str(s)
            for i, s in enumerate(sidecar["final_stages"])  # type: ignore[arg-type]
            if s != "UNS"
        }
        edits.update(dict(sidecar["manual_edits"]))  # type: ignore[arg-type]
        return edits
    return dict(sidecar["manual_edits"])  # type: ignore[arg-type]


def reconcile_auto_resume_edits(
    *,
    resume_filename: str | None,
    resume_bytes: bytes | None,
    n_epochs: int,
    fs_marker: float,
    output_dir: Path,
    eeg_path: Path,
    auto_stages: list[str],
    is_flagged: list[bool],
    active_eegs: list[str],
    eog_ch: str | None,
    emg_ch: str | None,
    ref_chs: list[str],
    meas_date: object = None,
) -> tuple[dict[str, object], list[int], dict[int, str], int, list[int]]:
    """Reconcile an uploaded prior scoring (and optional sidecar) against auto YASA predictions.

    Warns if EEG/EOG/EMG/reference channels differ from a saved YASA sidecar (or
    if no sidecar exists and only stage diffs can be detected). Focuses the first
    unedited flagged epoch and returns ``(resume_meta, resume_base_ma, resume_init_edits, init_active, [init_active])``.
    """
    imp_stages, imp_ma, resume_meta, sidecar, is_direct_json = parse_scoring_upload(
        str(resume_filename), resume_bytes or b"", n_epochs, fs_marker, output_dir, eeg_path, meas_date=meas_date  # type: ignore[arg-type]
    )
    warn_parts = [str(resume_meta["warning"])] if resume_meta.get("warning") else []
    if sidecar is not None:
        resume_init_edits = _extract_sidecar_edits(sidecar)
        for i, imp_st in enumerate(imp_stages):
            if imp_st == "UNS":
                continue
            if i in resume_init_edits and imp_st != resume_init_edits[i]:
                resume_init_edits[i] = imp_st
            elif i not in resume_init_edits and imp_st != auto_stages[i]:
                resume_init_edits[i] = imp_st
    else:
        resume_init_edits = {
            i: imp_st
            for i, imp_st in enumerate(imp_stages)
            if imp_st != "UNS" and imp_st != auto_stages[i]
        }
        txt_clause = (
            ", and .txt unscored 0 rows are treated as W"
            if resume_meta.get("format") == ".txt"
            else ""
        )
        warn_parts.append(
            "No .onera.json sidecar found: only stages differing from YASA were marked edited "
            f"(previously confirmed same-stage flagged epochs remain flagged{txt_clause})"
        )

    resume_base_ma = sorted(imp_ma)
    if sidecar is not None and sidecar.get("scoring_mode", "auto") != "manual":
        saved_cfg = dict(sidecar.get("yasa_config") or {})  # type: ignore[arg-type]
        cfg_diffs: list[str] = []
        if sorted(saved_cfg.get("active_eegs") or []) != sorted(active_eegs):
            cfg_diffs.append("EEG")
        if saved_cfg.get("eog") != eog_ch:
            cfg_diffs.append("EOG")
        if saved_cfg.get("emg") != emg_ch:
            cfg_diffs.append("EMG")
        if sorted(saved_cfg.get("refs") or []) != sorted(ref_chs):
            cfg_diffs.append("Refs")
        if cfg_diffs:
            warn_parts.append(f"YASA channels/refs differ from saved session ({', '.join(cfg_diffs)})")

    resume_meta["n_overrides"] = len(resume_init_edits)
    resume_meta["warning"] = "; ".join(warn_parts)
    init_active_found = next(
        (i for i, f in enumerate(is_flagged) if f and i not in resume_init_edits),
        None,
    )
    if init_active_found is None:
        init_active = next((i for i, f in enumerate(is_flagged) if f), 0)
    else:
        init_active = init_active_found
    return resume_meta, resume_base_ma, resume_init_edits, init_active, [init_active]


def encode_channel_waveforms_int16(
    ch_list: list[str],
    resolved_chs: dict[str, dict[str, object]],
    dedup_eps: list[int],
    ep_samps: int,
    need_resample: bool,
    rs_idx0: np.ndarray | None,
    rs_idx1: np.ndarray | None,
    rs_frac: np.ndarray | None,
    emg_edges: np.ndarray | None,
) -> tuple[list[dict[str, object]], list[bytes]]:
    """Quantize requested 0-based epoch slices into 4-byte-aligned ``<i2`` Int16 blocks.

    Scales each channel linearly by ``32767.0 / max(1e-12, encodeMax)`` clamped to
    ``[-32767, 32767]``. EMG channels pack ``EMG_BINS_PER_EP * 2`` interleaved
    ``[min, max]`` envelope bins; smooth leads pack ``SMOOTH_RESAMPLE_PTS + 1``
    (or ``ep_samps + 1``) samples with trailing-sample hold on partial end epochs.

    Returns:
        Tuple ``(ch_meta_list, ch_bytes_list)``.
    """
    n_batch = len(dedup_eps)
    ch_meta_list: list[dict[str, object]] = []
    ch_bytes_list: list[bytes] = []
    byte_offset = 0
    ds_buf = np.empty(EMG_BINS_PER_EP * 2, dtype=np.float32) if emg_edges is not None else None

    for ch_name in ch_list:
        loaded = resolved_chs.get(ch_name)
        if loaded is None:
            continue
        w1d: np.ndarray = loaded["wave"]  # type: ignore[assignment]
        ylim = float(loaded["ylim"])  # type: ignore[arg-type]
        ctype = str(loaded["type"])
        encode_max = float(loaded["encodeMax"])  # type: ignore[arg-type]
        all_finite = bool(loaded.get("all_finite", False))
        w_len = int(w1d.shape[0])
        # Clip symmetrically to [-32767, 32767] (omitting -32768) for exact symmetric scaling and safe negation.
        scale_q = np.float32(32767.0 / max(1e-12, encode_max))

        # Pack EMG as interleaved [min, max] bins to preserve high-frequency tone; smooth leads include +1 overlap sample.
        is_emg_minmax = ctype == "emg" and emg_edges is not None
        if is_emg_minmax:
            assert emg_edges is not None and ds_buf is not None
            pts_per_ep = EMG_BINS_PER_EP * 2
            out_q = np.empty((n_batch, pts_per_ep), dtype="<i2")
            for bi, ep in enumerate(dedup_eps):
                s0 = ep * ep_samps
                s1 = s0 + ep_samps
                if w_len == 0 or s0 >= w_len:
                    seg = np.zeros(ep_samps, dtype=np.float32)
                elif s1 <= w_len:
                    seg = w1d[s0:s1]
                else:
                    seg = np.zeros(ep_samps, dtype=np.float32)
                    avail = max(0, w_len - s0)
                    seg[:avail] = w1d[s0 : s0 + avail]
                if not all_finite and not np.all(np.isfinite(seg)):
                    seg = np.nan_to_num(seg, nan=0.0, posinf=0.0, neginf=0.0)
                # emg_edges holds EMG_BINS_PER_EP + 1 endpoints, so slice [:-1] for reduceat bin starts.
                ds_buf[0::2] = np.minimum.reduceat(seg, emg_edges[:-1])
                ds_buf[1::2] = np.maximum.reduceat(seg, emg_edges[:-1])
                out_q[bi] = np.clip(np.rint(ds_buf * scale_q), -32767.0, 32767.0).astype("<i2")
        else:
            pts_per_ep = (SMOOTH_RESAMPLE_PTS + 1) if need_resample else (ep_samps + 1)
            out_q = np.empty((n_batch, pts_per_ep), dtype="<i2")
            need_len = ep_samps + 1
            for bi, ep in enumerate(dedup_eps):
                s0 = ep * ep_samps
                s1 = s0 + need_len
                if w_len == 0 or s0 >= w_len:
                    seg = np.zeros(need_len, dtype=np.float32)
                elif s1 <= w_len:
                    seg = w1d[s0:s1]
                else:
                    seg = np.zeros(need_len, dtype=np.float32)
                    avail = max(0, w_len - s0)
                    seg[:avail] = w1d[s0 : s0 + avail]
                    if avail > 0 and avail < need_len:
                        # Hold the final sample across partial trailing epochs instead of dropping to 0 uV.
                        seg[avail:] = seg[avail - 1]
                if not all_finite and not np.all(np.isfinite(seg)):
                    seg = np.nan_to_num(seg, nan=0.0, posinf=0.0, neginf=0.0)
                if need_resample:
                    assert rs_idx0 is not None and rs_idx1 is not None and rs_frac is not None
                    v0 = seg[rs_idx0]
                    vals = v0 + (seg[rs_idx1] - v0) * rs_frac
                else:
                    vals = seg
                out_q[bi] = np.clip(np.rint(vals * scale_q), -32767.0, 32767.0).astype("<i2")

        raw_bytes = out_q.tobytes()
        ch_meta_list.append({
            "name": ch_name,
            "type": ctype,
            "ylim": ylim,
            "encodeMax": encode_max,
            "isMinMax": is_emg_minmax,
            "ptsPerEp": pts_per_ep,
            "byteOffset": byte_offset,
        })
        ch_bytes_list.append(raw_bytes)
        byte_offset += len(raw_bytes)
        # Pad each channel block to a 4-byte boundary to stay 32-bit aligned with the 4-byte padded JSON header.
        rem = len(raw_bytes) % 4
        if rem != 0:
            pad_n = 4 - rem
            ch_bytes_list.append(b"\x00" * pad_n)
            byte_offset += pad_n

    return ch_meta_list, ch_bytes_list
