/**
 * @fileoverview Zone A scanning/overview rendering, SSE signal preprocessing,
 * participant switching, 0-based awakening selection, within-subject scope
 * (`single` | `mean` | `condition`) dispatching, and live artifact evaluation.
 */
(function (global) {
  "use strict";

  var PA = global.OneraPreAwakening;
  var $ = PA.$;
  var escHtml = PA.escHtml;
  var apiJson = PA.apiJson;
  var state = PA.state;
  var charts = PA.charts;
  var widgets = PA.widgets;

  /** Render recording scan metadata, targeting controls, hypnogram, and YASA stats. */
  function renderOverview(ov, opts) {
    opts = opts || {};
    state.overview = ov;
    if (!ov || !ov.scanned) return;

    if (ov.data_dir) {
      $("data_dir_input").value = ov.data_dir;
      if ($("study_data_dir_input")) $("study_data_dir_input").value = ov.data_dir;
    }
    if (ov.markers_dir) {
      $("markers_dir_input").value = ov.markers_dir;
      if ($("study_markers_dir_input")) $("study_markers_dir_input").value = ov.markers_dir;
    }

    if (!ov.n_recordings) {
      state.recordingsList = [];
      if ($("nav_rec_wrap")) $("nav_rec_wrap").classList.add("hidden");
      if ($("nav_rec_progress_card")) $("nav_rec_progress_card").classList.add("hidden");
      if ($("nav_rec_status_callout")) $("nav_rec_status_callout").classList.add("hidden");
      $("scan_callout").className = "onera-callout is-warn";
      $("scan_callout").innerHTML = "⚠️ <strong>Directory not found or empty.</strong> Verify the Raw Data and Markers paths above.";
      $("recording_selector_row").classList.add("hidden");
      $("recording_meta_card").classList.add("hidden");
      $("targeting_panel").classList.add("hidden");
      $("preprocess_section").classList.add("hidden");
      $("analysis_workspace").classList.add("hidden");
      return;
    }

    $("scan_callout").className = "onera-callout is-info";
    $("scan_callout").innerHTML =
      "Found <strong>" + ov.n_recordings + "</strong> recording(s) (<strong>" + ov.n_paired + "</strong> paired with raw EEG).";

    $("recording_selector_row").classList.remove("hidden");
    $("recording_meta_card").classList.remove("hidden");
    $("targeting_panel").classList.remove("hidden");
    $("preprocess_section").classList.remove("hidden");
    $("analysis_workspace").classList.remove("hidden");

    state.recordingsList = ov.recordings || [];
    widgets.recCombo.setOptions(state.recordingsList, ov.current_recording_id);
    syncParticipantBarSelector(state.recordingsList, ov.current_recording_id);
    $("fs_input").value = ov.fs || 500;

    $("recording_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(ov.current_recording_label || "—") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Raw EEG:</span> <strong>" + escHtml(ov.raw_name || ov.vhdr_name || "Unpaired") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Header FS:</span> <strong>" + (ov.detected_session_fs ? (ov.detected_session_fs + " Hz") : "Auto (500 Hz)") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakenings:</span> <strong>" + (ov.n_awakenings || 0) + "</strong></span>";

    var lbls = ov.all_unique_labels || [];
    $("recording_marker_pills").innerHTML = lbls.length
      ? ("<span class='field-label mr-4'>Detected Markers:</span>" +
         lbls.map(function (l) { return "<span class='marker-pill is-readonly'>" + escHtml(l) + "</span>"; }).join(""))
      : "<span class='field-label'>No experimental markers detected.</span>";

    if (ov.detected_session_fs != null && Number(ov.detected_session_fs) !== Number(ov.fs)) {
      $("fs_mismatch_callout").innerHTML =
        "⚠️ <strong>Sampling Rate Mismatch:</strong> File header specifies <strong>" + ov.detected_session_fs +
        " Hz</strong>, while input is <strong>" + ov.fs + " Hz</strong>. Update Sampling Rate to <code>" +
        ov.detected_session_fs + "</code> so plots align accurately.";
      $("fs_mismatch_callout").classList.remove("hidden");
    } else {
      $("fs_mismatch_callout").classList.add("hidden");
    }

    if (!(ov.has_raw || ov.has_vhdr)) {
      $("vhdr_missing_callout").innerHTML =
        "⚠️ <strong>No matching raw EEG file found</strong> for <code>" + escHtml(ov.current_recording_id) +
        "</code>. Whole-night staging &amp; hypnogram work, but signal preprocessing requires a paired raw EEG recording.";
      $("vhdr_missing_callout").classList.remove("hidden");
      $("run_preprocess_btn").disabled = true;
    } else {
      $("vhdr_missing_callout").classList.add("hidden");
      $("run_preprocess_btn").disabled = false;
    }

    var tc = ov.target_config || {};
    var awakeOpts = lbls.length ? lbls : ["Start_DreamReport"];
    var awSel = $("awake_marker_select");
    awSel.innerHTML = "";
    awakeOpts.forEach(function (opt) {
      var o = document.createElement("option");
      o.value = opt;
      o.textContent = opt;
      awSel.appendChild(o);
    });
    awSel.value = awakeOpts.indexOf(tc.awake_marker) >= 0 ? tc.awake_marker : awakeOpts[0];
    $("window_size_input").value = tc.window_min != null ? tc.window_min : 10;
    widgets.eventMarkersMs.setOptions(lbls, tc.event_markers || []);

    var snapOn = Boolean(tc.snap_to_wake);
    $("snap_to_wake_chk").checked = snapOn;
    $("snap_wake_tol_input").value = tc.snap_wake_tol_sec != null ? tc.snap_wake_tol_sec : 60;
    $("snap_wake_tol_wrap").classList.toggle("hidden", !snapOn);
    var ws = ov.wake_snap_summary || {};
    var snapPill = $("snap_wake_status_pill");
    if (snapOn) {
      snapPill.classList.remove("hidden", "is-sage", "is-sky", "is-amber");
      if ((ws.n_snapped || 0) > 0) {
        snapPill.classList.add("is-sage");
        snapPill.textContent = "✓ Aligned " + ws.n_snapped + " / " + (ws.n_total || 0) + " to W onset (median shift " + (ws.median_abs_shift_sec || 0) + "s)";
      } else {
        snapPill.classList.add("is-sky");
        snapPill.textContent = "0 / " + (ws.n_total || 0) + " had a W onset within ±" + ($("snap_wake_tol_input").value || 60) + "s";
      }
    } else {
      snapPill.classList.add("hidden");
    }

    $("stages_summary_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(ov.current_recording_label || "") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Window:</span> <strong>" + (tc.window_min || 10) + " min</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakenings Detected:</span> <strong>" + (ov.n_awakenings || 0) + "</strong></span>" +
      (snapOn ? "<span class='meta-pill is-sage'><span class='meta-pill-lbl'>Boundary:</span> <strong>Aligned to W onset</strong></span>" : "");

    renderStagesTable(ov.summary_table);

    widgets.hypnoMarkersMs.setOptions(ov.current_night_labels || [], tc.hypno_markers || []);
    if (!ov.hypnogram) {
      $("hypno_empty_callout").classList.remove("hidden");
      $("hypno_plot_card").classList.add("hidden");
      $("yasa_stats_block").classList.add("hidden");
    } else {
      $("hypno_empty_callout").classList.add("hidden");
      $("hypno_plot_card").classList.remove("hidden");
      $("yasa_stats_block").classList.remove("hidden");
      $("hypno_plot_title").textContent = "Whole-Night Hypnogram — " + (ov.current_recording_label || "");
      charts.hypno.setData(ov.hypnogram);
      renderYasaStats(ov.stats_table);
    }

    var pCfg = ov.preprocess_config || {};
    var chs = ov.available_channels || [];
    state.allChannels = ov.all_channels || chs;
    widgets.refChannelsMs.setOptions(chs, pCfg.ref_channels || []);
    widgets.badChannelsMs.setOptions(chs, pCfg.bad_channels || []);
    widgets.interpChannelsMs.setOptions(chs, pCfg.interp_channels || []);
    $("l_freq_input").value = pCfg.l_freq != null ? pCfg.l_freq : 0.3;
    $("h_freq_input").value = pCfg.h_freq != null ? pCfg.h_freq : 45;
    $("notch_freq_input").value = pCfg.notch_freq != null ? pCfg.notch_freq : 50;
    $("prep_stale_badge").classList.toggle("hidden", !ov.preprocessed_stale);
    if (state.pipelineCollapsed) PA.updatePipelineRibbon();

    if (!ov.has_preprocessed) {
      hidePostPreprocessSections(Boolean(opts.preserveWorkspace));
    } else {
      PA.syncWorkspaceModules();
    }
  }

  /** Enable/disable participant switcher prev/next controls and hide in drill-down mode. */
  function syncParticipantNavButtons() {
    var wrap = $("nav_rec_wrap");
    var sel = $("nav_rec_select");
    var prevBtn = $("nav_prev_rec_btn");
    var nextBtn = $("nav_next_rec_btn");
    if (!wrap || !sel) return;
    var recs = state.recordingsList || [];
    if (!recs.length || state.drilldownRecKey) {
      wrap.classList.add("hidden");
      return;
    }
    wrap.classList.remove("hidden");
    var idx = recs.indexOf(sel.value);
    var busy = Boolean(state.switchingParticipant);
    sel.disabled = busy;
    if (prevBtn) prevBtn.disabled = busy || idx <= 0;
    if (nextBtn) nextBtn.disabled = busy || idx < 0 || idx >= recs.length - 1;
  }

  /** Populate the Zone B participant switcher dropdown and sync navigation buttons. */
  function syncParticipantBarSelector(recordings, activeId) {
    var sel = $("nav_rec_select");
    if (!sel) return;
    var recs = recordings || [];
    sel.innerHTML = "";
    recs.forEach(function (r) {
      var o = document.createElement("option");
      o.value = r;
      o.textContent = r;
      sel.appendChild(o);
    });
    if (activeId && recs.indexOf(activeId) >= 0) {
      sel.value = activeId;
    }
    syncParticipantNavButtons();
  }

  /** Render the pre-awakening 30s sleep stages summary table with click-to-jump rows. */
  function renderStagesTable(stTable) {
    if (!stTable || !stTable.rows || !stTable.rows.length) {
      $("stages_empty_callout").classList.remove("hidden");
      $("stages_table_wrap").innerHTML = "";
    } else {
      $("stages_empty_callout").classList.add("hidden");
      PA.renderDataTable($("stages_table_wrap"), stTable, {
        pageSize: 20,
        activeAwakening: state.preprocessed ? (state.activeSegmentIdx + 1) : null,
        onRowClick: function (row) {
          if (state.preprocessed && typeof row.Awakening === "number") {
            selectAwakening(row.Awakening - 1);
          }
        }
      });
    }
  }

  /** Populate whole-night clinical YASA sleep metric KPI cards (TST, TIB, SE, WASO, etc.). */
  function renderYasaStats(statsTable) {
    var kpiGrid = $("yasa_kpi_grid");
    kpiGrid.innerHTML = "";
    if (!statsTable || !statsTable.rows || !statsTable.rows.length) {
      $("yasa_stats_table_wrap").innerHTML = "";
      return;
    }
    var row = statsTable.rows[0];
    var kpis = [
      ["TST", "Total Sleep Time", "min"],
      ["TIB", "Time in Bed", "min"],
      ["SPT", "Sleep Period", "min"],
      ["SE", "Sleep Efficiency", "%"],
      ["SME", "Maint. Efficiency", "%"],
      ["WASO", "Wake After Onset", "min"],
      ["SOL", "Sleep Onset Lat.", "min"],
      ["SFI", "Fragmentation Idx", "/hr"]
    ];
    kpis.forEach(function (k) {
      if (row[k[0]] == null) return;
      var card = document.createElement("div");
      card.className = "kpi-card";
      card.innerHTML =
        "<span class='kpi-lbl'>" + escHtml(k[0]) + "</span>" +
        "<span class='kpi-val'>" + escHtml(row[k[0]]) + " <span class='kpi-unit'>" + k[2] + "</span></span>" +
        "<span class='kpi-sub'>" + escHtml(k[1]) + "</span>";
      kpiGrid.appendChild(card);
    });
    PA.renderDataTable($("yasa_stats_table_wrap"), statsTable, { pageSize: 5 });
  }

  /** Update artifact confirmation badges, nav controls, and setup collapse button state. */
  function syncArtifactConfirmUI() {
    var ready = Boolean(state.preprocessed && state.artifactsConfirmed);
    if ($("collapse_pipeline_btn")) $("collapse_pipeline_btn").classList.toggle("hidden", !ready);
    if ($("nav_awake_wrap")) $("nav_awake_wrap").classList.toggle("hidden", !ready);
    if ($("nav_scope_wrap")) $("nav_scope_wrap").classList.toggle("hidden", !ready);
    syncScopeUI();

    var pill = $("art_confirm_status_pill");
    if (pill) {
      pill.textContent = ready ? "✓ Confirmed" : "Review & Confirm";
      pill.classList.toggle("is-sage", ready);
      pill.classList.toggle("is-sky", !ready);
    }
    var btn = $("confirm_artifacts_btn");
    if (btn) {
      btn.textContent = ready ? "✓ Apply & Collapse Setup" : "✓ Confirm Artifact Rejection & Unlock Analysis";
    }
    var hint = $("art_confirm_hint");
    if (hint) {
      hint.textContent = ready
        ? "Analysis modules are unlocked below. Adjust thresholds anytime or collapse Setup Pipeline."
        : "Review retained/rejected epochs across awakenings above, then confirm to unlock all analysis modules.";
    }
  }

  /** Unlock Zone B analysis modules upon artifact confirmation (or collapse setup panel). */
  function confirmArtifactRejection() {
    if (!state.preprocessed) return;
    if (!state.artifactsConfirmed) {
      state.artifactsConfirmed = true;
      syncArtifactConfirmUI();
      PA.syncWorkspaceModules();
      PA.updatePipelineRibbon();
      if ($("auto_collapse_pipeline_chk") && $("auto_collapse_pipeline_chk").checked && !state.drilldownRecKey) {
        PA.setPipelineCollapsed(true);
      }
    } else {
      PA.setPipelineCollapsed(true);
    }
  }

  /** Clear cached Zone B payloads and lock analysis modules when preprocessing resets. */
  function hidePostPreprocessSections(preserveWorkspace) {
    state.preprocessed = false;
    state.artifactsConfirmed = false;
    state.lastPrepMeta = null;
    state.lastWholeTopoData = null;
    state.lastDynTopoData = null;
    state.lastAperiodicPayload = null;
    state.lastTrajPayload = null;
    state.lastMicroPayload = null;
    state.lastRemPayload = null;
    state.lastCompPayload = null;
    state.lastAsymPayload = null;
    state.lastWpliPayload = null;
    state.lastPhysPayload = null;
    state.lastTfrPayload = null;
    if (!preserveWorkspace) {
      state.pinnedModules.clear();
      state.activeModule = null;
      PA.setPipelineCollapsed(false);
      PA.setMicroLoading(false);
    }
    $("artifacts_section").classList.add("hidden");
    $("prep_summary_callout").classList.add("hidden");
    $("prep_interp_notice").classList.add("hidden");
    $("toggle_filter_psds_btn").classList.add("hidden");
    $("filter_val_grid").classList.add("hidden");
    if ($("prep_collapsed_status")) $("prep_collapsed_status").classList.add("hidden");
    syncArtifactConfirmUI();
    PA.syncWorkspaceModules();
  }

  /** Mark EEG segments as preprocessed and reveal Step 3 artifact review controls. */
  function showPostPreprocessSections() {
    state.preprocessed = true;
    $("artifacts_section").classList.remove("hidden");
    syncArtifactConfirmUI();
  }

  /**
   * Populate artifact sliders, spectral/micro/phys configs, filter validation PSDs,
   * and workspace unlock state from a completed preprocessing payload.
   */
  function renderPreprocessResult(res, fromLiveJob) {
    showPostPreprocessSections();

    var meta = res.preprocess_meta || {};
    state.lastPrepMeta = meta;
    var excl = (meta.excluded_channels && meta.excluded_channels.length) ? meta.excluded_channels.join(", ") : "None";
    var interp = (meta.interpolated_channels && meta.interpolated_channels.length) ? meta.interpolated_channels.join(", ") : "None";
    var cacheNote = meta.cache_hit ? " | RAM Cache" : "";
    $("prep_summary_callout").innerHTML =
      "✅ <strong>Preprocessed " + meta.n_segments + " awakening(s)</strong> " +
      "(Window: " + meta.window_min + " min | Raw FS: <code>" + meta.raw_sfreq + " Hz</code> | " +
      "Excluded: <code>" + escHtml(excl) + "</code> | Interpolated: <code>" + escHtml(interp) + "</code>" + cacheNote + ")";
    $("prep_summary_callout").classList.remove("hidden");
    $("prep_stale_badge").classList.add("hidden");
    if ($("prep_collapsed_status")) {
      $("prep_collapsed_status").textContent = "✓ " + meta.n_segments + " awakening(s) ready";
      $("prep_collapsed_status").classList.remove("hidden");
    }

    var notices = meta.interp_notices || [];
    if (notices.length) {
      $("prep_interp_notice").innerHTML = "ℹ️ " + notices.map(escHtml).join("<br/>");
      $("prep_interp_notice").classList.remove("hidden");
    } else {
      $("prep_interp_notice").classList.add("hidden");
    }

    var fVal = res.filter_validation;
    if (fVal && fVal.before && fVal.after) {
      $("toggle_filter_psds_btn").classList.remove("hidden");
      var b1 = charts.psdRaw.computeYBounds(fVal.before);
      var b2 = charts.psdFilt.computeYBounds(fVal.after);
      var sharedY = [Math.min(b1[0], b2[0]), Math.max(b1[1], b2[1])];
      charts.psdRaw.setData(fVal.before, [], sharedY);
      charts.psdFilt.setData(fVal.after, [], sharedY);
    } else {
      $("toggle_filter_psds_btn").classList.add("hidden");
      $("filter_val_grid").classList.add("hidden");
    }

    var awOpts = res.awakenings || [];
    state.nAwakenings = awOpts.length;
    state.activeSegmentIdx = res.active_segment_idx || 0;
    var navSel = $("nav_awake_select");
    if (navSel) {
      navSel.innerHTML = "";
      awOpts.forEach(function (a) {
        var o = document.createElement("option");
        o.value = String(a.index);
        o.textContent = a.label;
        navSel.appendChild(o);
      });
      navSel.value = String(state.activeSegmentIdx);
    }
    syncAwakeningNavButtons();

    var artCfg = res.artifact_config || {};
    $("epoch_len_slider").value = res.epoch_len || 4;
    $("epoch_len_val").textContent = $("epoch_len_slider").value + " s";
    $("emg_slider").value = artCfg.emg_uv != null ? artCfg.emg_uv : 100;
    $("emg_val").textContent = $("emg_slider").value + " µV";
    $("step_slider").value = artCfg.step_uv_ms != null ? artCfg.step_uv_ms : 50;
    $("step_val").textContent = $("step_slider").value + " µV/ms";
    $("ptp_slider").value = artCfg.ptp_uv != null ? artCfg.ptp_uv : 400;
    $("ptp_val").textContent = $("ptp_slider").value + " µV";
    $("flat_slider").value = artCfg.flat_uv != null ? artCfg.flat_uv : 0.5;
    $("flat_val").textContent = $("flat_slider").value + " µV";
    ["epoch_len_slider", "emg_slider", "step_slider", "ptp_slider", "flat_slider"].forEach(function (id) {
      PA.syncSliderTrack($(id));
    });

    var spCfg = res.spectral_config || {};
    if (spCfg.band_preset) $("band_preset_select").value = spCfg.band_preset;
    state.powerNorm = spCfg.power_norm || "Absolute (µV²)";
    state.psdAgg = spCfg.psd_agg || "Mean across epochs";
    PA.setSegmentedValue($("power_norm_seg"), state.powerNorm);
    PA.setSegmentedValue($("psd_agg_seg"), state.psdAgg);

    var apCfg = res.aperiodic_config || {};
    if (apCfg.fmin != null) $("ap_fmin_input").value = apCfg.fmin;
    if (apCfg.fmax != null) $("ap_fmax_input").value = apCfg.fmax;

    var trCfg = res.trajectory_config || {};
    if (trCfg.bin_sec != null) {
      state.trajBinSec = Number(trCfg.bin_sec) || 60;
      PA.setSegmentedValue($("traj_bin_seg"), String(state.trajBinSec));
    }

    var miCfg = res.micro_config || {};
    if (miCfg.sp_fmin != null && miCfg.sp_fmax != null) {
      state.microSpBand = miCfg.sp_fmin + "-" + miCfg.sp_fmax;
      PA.setSegmentedValue($("micro_sp_band_seg"), state.microSpBand);
    }

    if (res.all_channels && res.all_channels.length) {
      state.allChannels = res.all_channels;
    } else if (res.artifacts && res.artifacts.eeg_channels) {
      state.allChannels = res.artifacts.eeg_channels;
    }
    var allCh = state.allChannels || [];

    var remCfg = res.rem_config || {};
    PA.populateOptionalChannelSelect($("rem_ch1_select"), allCh, remCfg.eog_ch1 || "AUTO", false, "Auto-detect");
    PA.populateOptionalChannelSelect($("rem_ch2_select"), allCh, remCfg.eog_ch2 || "AUTO", true, "Auto-detect");
    if ($("rem_min_amp_input")) $("rem_min_amp_input").value = remCfg.min_amp_uv != null ? remCfg.min_amp_uv : 50;
    if ($("rem_dur_min_input")) $("rem_dur_min_input").value = remCfg.dur_min != null ? remCfg.dur_min : 0.3;
    if ($("rem_dur_max_input")) $("rem_dur_max_input").value = remCfg.dur_max != null ? remCfg.dur_max : 1.2;
    PA.setSegmentedValue($("rem_scope_seg"), remCfg.rem_only === false ? "full" : "rem");

    var compCfg = res.complexity_config || {};
    if (compCfg.bin_sec != null) {
      state.compBinSec = Number(compCfg.bin_sec) || 60;
      PA.setSegmentedValue($("comp_bin_seg"), String(state.compBinSec));
    }

    var wCfg = res.wpli_config || {};
    if (wCfg.band) {
      state.wpliBand = wCfg.band;
      PA.setSegmentedValue($("wpli_band_seg"), state.wpliBand);
    }

    var pCfg = res.physiology_config || {};
    PA.populateOptionalChannelSelect($("phys_ecg_select"), allCh, pCfg.ecg_ch || "AUTO", true, "Auto-detect");
    PA.populateOptionalChannelSelect($("phys_emg_select"), allCh, pCfg.emg_ch || "AUTO", true, "Auto-detect");
    PA.populateOptionalChannelSelect($("phys_resp_select"), allCh, pCfg.resp_ch || "AUTO", true, "Auto-detect");

    renderArtifactsPayload(res.artifacts);
    PA.renderSpectralPayload(res.spectral);
    PA.syncTopoControlsFromState(res.topo_config, res.artifacts);
    PA.syncTfrControlsFromState(res.tfr_config, res.artifacts);
    if (widgets.trajChanMs && res.artifacts && res.artifacts.eeg_channels) {
      widgets.trajChanMs.setOptions(res.artifacts.eeg_channels, trCfg.channels || res.artifacts.eeg_channels);
    }

    if (state.overview && state.overview.summary_table) {
      renderStagesTable(state.overview.summary_table);
    }

    PA.markAllPostPrepDirty();
    var keepSel = Boolean(state.keepModuleSelectionOnPreprocess);
    state.keepModuleSelectionOnPreprocess = false;
    var fromDrill = Boolean(state.drilldownRecKey && state.drilldownOpenArtifacts);
    if (fromDrill) state.drilldownOpenArtifacts = false;

    if (keepSel) {
      state.artifactsConfirmed = true;
    } else {
      state.artifactsConfirmed = false;
      if (fromLiveJob) {
        state.activeModule = null;
        state.pinnedModules.clear();
      }
      PA.setPipelineCollapsed(false);
    }
    syncArtifactConfirmUI();
    PA.syncWorkspaceModules();
    PA.updatePipelineRibbon();
    PA.updateDrilldownBanner();

    if (keepSel && state.pipelineCollapsed) {
      PA.setPipelineCollapsed(true);
    } else {
      setTimeout(function () {
        if (charts.artBefore) charts.artBefore.setTheme(PA.currentTheme);
        if (charts.artAfter) charts.artAfter.setTheme(PA.currentTheme);
        if (charts.artBar) charts.artBar.setTheme(PA.currentTheme);
      }, 40);
      if (fromLiveJob || fromDrill) {
        var artEl = $("artifacts_section");
        if (artEl) {
          setTimeout(function () { artEl.scrollIntoView({ behavior: "smooth", block: "start" }); }, 120);
        }
      }
    }
  }

  /** Disable single-awakening switcher buttons while viewing within-subject grand means. */
  function syncAwakeningNavButtons() {
    var isSingle = state.viewScope === "single";
    if ($("nav_prev_awake_btn")) $("nav_prev_awake_btn").disabled = !isSingle || state.activeSegmentIdx <= 0;
    if ($("nav_next_awake_btn")) $("nav_next_awake_btn").disabled = !isSingle || state.activeSegmentIdx >= state.nAwakenings - 1;
    if ($("nav_awake_select")) $("nav_awake_select").disabled = !isSingle;
  }

  /** Sync within-subject scope pills (`Mean` vs `By Condition`) and contrast dropdowns. */
  function syncScopeUI() {
    var isSingle = state.viewScope === "single";
    var ready = Boolean(state.preprocessed && state.artifactsConfirmed);
    if ($("nav_scope_groupby_select")) {
      $("nav_scope_groupby_select").classList.toggle("hidden", state.viewScope !== "condition");
    }
    syncAwakeningNavButtons();
    var bar = $("scope_status_bar");
    if (!bar) return;
    if (!ready || isSingle) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    var modeTxt = state.viewScope === "mean"
      ? "Mean (All Clean Awakenings)"
      : ("By Condition (" + (state.viewGroupBy === "stage" ? "Dominant Sleep Stage" : "Experimental Event Marker") + ")");
    var pillsEl = $("scope_status_pills");
    if (pillsEl) {
      var html = "<span class='meta-pill is-sky'><span class='meta-pill-lbl'>Scope:</span> <strong>" + escHtml(modeTxt) + "</strong></span>";
      var meta = state.wsLastMeta || {};
      var counts = meta.condition_counts || {};
      Object.keys(counts).forEach(function (ck) {
        html += "<span class='meta-pill'><strong>" + escHtml(ck) + ":</strong> " + counts[ck] + " aw</span>";
      });
      pillsEl.innerHTML = html;
    }
    var conds = (state.wsLastMeta && state.wsLastMeta.conditions) || [];
    var cWrap = $("scope_contrast_wrap");
    if (cWrap) {
      if (state.viewScope === "condition" && conds.length >= 2) {
        cWrap.classList.remove("hidden");
        var selA = $("scope_cond_a_select"), selB = $("scope_cond_b_select");
        if (selA && selB) {
          var prevA = state.scopeCondA, prevB = state.scopeCondB;
          selA.innerHTML = ""; selB.innerHTML = "";
          conds.forEach(function (c) {
            var o1 = document.createElement("option"); o1.value = c; o1.textContent = c; selA.appendChild(o1);
            var o2 = document.createElement("option"); o2.value = c; o2.textContent = c; selB.appendChild(o2);
          });
          state.scopeCondA = conds.indexOf(prevA) >= 0 ? prevA : conds[0];
          state.scopeCondB = (conds.indexOf(prevB) >= 0 && prevB !== state.scopeCondA) ? prevB : (conds[1] !== state.scopeCondA ? conds[1] : conds[0]);
          selA.value = state.scopeCondA;
          selB.value = state.scopeCondB;
        }
      } else {
        cWrap.classList.add("hidden");
      }
    }
  }

  /** Fetch a within-subject module payload while dropping stale out-of-order responses. */
  function fetchWithinSubjectModule(mod, params) {
    var seq = (state.wsReqSeq[mod] || 0) + 1;
    state.wsReqSeq[mod] = seq;
    return apiJson("/api/within-subject/module", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        module: mod,
        scope: state.viewScope,
        group_by: state.viewGroupBy,
        cond_a: state.scopeCondA || null,
        cond_b: state.scopeCondB || null,
        params: params || {}
      })
    }).then(function (res) {
      if (seq !== state.wsReqSeq[mod]) return null;
      if (res && res.meta) {
        state.wsLastMeta = res.meta;
        syncScopeUI();
      }
      state.wsPayloads[mod] = res;
      return res;
    });
  }

  /** Load and render within-subject condition-averaged PSD curves and 1/f summary KPIs. */
  function computeWithinSubjectSpectral() {
    fetchWithinSubjectModule("spectral", {}).then(function (res) {
      if (!res) return;
      if (res.status !== "ok") {
        $("spectral_empty_callout").textContent = res.message || "No clean awakenings available.";
        $("spectral_empty_callout").classList.remove("hidden");
        $("spectral_psd_card").classList.add("hidden");
        $("aperiodic_panel").classList.add("hidden");
        return;
      }
      $("spectral_empty_callout").classList.add("hidden");
      $("spectral_psd_card").classList.remove("hidden");
      $("spectral_meta_pills").innerHTML =
        "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(PA.getRecLabel()) + "</strong></span>" +
        "<span class='meta-pill is-sky'><span class='meta-pill-lbl'>Scope:</span> <strong>" + (state.viewScope === "mean" ? "Mean (All)" : "By Condition") + "</strong></span>";
      $("spectral_psd_title").textContent = "Within-Subject Average PSD (" + (state.viewScope === "mean" ? "All Clean Awakenings" : "By Condition") + ")";
      charts.spectralPsd.setMultiData(res.curves || [], res.bands || [], { err_label: res.err_label || "±SEM" });

      var apSum = res.aperiodic_summary || [];
      if (apSum.length) {
        $("aperiodic_panel").classList.remove("hidden");
        PA.renderKpiCards($("aperiodic_kpi_grid"), apSum.map(function (a) {
          return {
            lbl: "1/f Exponent — " + a.condition,
            val: (a.exponent_mean != null ? a.exponent_mean : "—") + (a.exponent_err != null ? (" ± " + a.exponent_err) : ""),
            sub: "Offset: " + (a.offset_mean != null ? a.offset_mean : "—") + " · " + a.n_awakenings + " aw"
          };
        }));
        var tbl = res.stats_table || {};
        PA.renderDataTable($("spectral_table_wrap"), tbl, { paginate: false });
        PA.renderDataTable($("aperiodic_table_wrap"), tbl, { paginate: false });
      }
    }).catch(function () {});
  }

  /* ====================================================================== */
  /* ARTIFACT REJECTION & ALL-AWAKENINGS SUMMARY                            */
  /* ====================================================================== */
  /** Render awakening retention chips, artifact bar breakdown, and before/after PSDs. */
  function renderArtifactsPayload(art) {
    state.lastArtPayload = art || null;
    PA.updateDrilldownBanner();
    var bar = $("artifact_awakenings_bar");
    var diagLine = $("artifact_diag_line");

    if (!art || art.status !== "ok") {
      if (bar) bar.innerHTML = "";
      if (diagLine) diagLine.innerHTML = "<span>No epochs available</span>";
      state.rejectedIntervals = [];
      PA.updatePipelineRibbon();
      return;
    }
    state.rejectedIntervals = art.rejected_intervals || [];

    if (bar) {
      bar.innerHTML = "";
      var allAw = art.all_awakenings || [];
      allAw.forEach(function (aw) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "aw-summary-chip" + (aw.index === state.activeSegmentIdx ? " is-active" : "");
        btn.dataset.segIdx = String(aw.index);
        btn.title = "Awakening #" + aw.awakening_num + ": " + aw.n_clean + "/" + aw.n_total + " retained (" + aw.clean_pct + "%), " + aw.n_rejected + " rejected — click to inspect";

        var dot = document.createElement("span");
        dot.className = "aw-chip-dot " + (aw.n_rejected > 0 ? "has-rej" : "is-clean");

        var lbl = document.createElement("span");
        lbl.textContent = "A#" + aw.awakening_num;

        var cnt = document.createElement("span");
        cnt.className = "aw-chip-counts";
        cnt.textContent = aw.n_clean + "/" + aw.n_total;

        var rej = document.createElement("span");
        rej.className = "aw-chip-rej" + (aw.n_rejected === 0 ? " is-zero" : "");
        rej.textContent = aw.n_rejected > 0 ? ("(" + aw.n_rejected + " rej)") : "(clean)";

        btn.appendChild(dot);
        btn.appendChild(lbl);
        btn.appendChild(cnt);
        btn.appendChild(rej);
        btn.onclick = function () { selectAwakening(aw.index); };
        bar.appendChild(btn);
      });
    }

    var topBad = (art.top_bad_channels && art.top_bad_channels.length)
      ? art.top_bad_channels.map(function (b) { return "<code>" + escHtml(b.channel) + "</code> (" + b.pct + "%)"; }).join(", ")
      : "None";
    if (diagLine) {
      diagLine.innerHTML =
        "<strong>Active A#" + (state.activeSegmentIdx + 1) + ":</strong> " +
        art.n_clean + " / " + art.n_total + " clean (" + art.retention_pct + "%)" +
        " · Top artifact channels: " + topBad;
    }

    $("art_bar_title").textContent = "Rejection Summary (A#" + (state.activeSegmentIdx + 1) + " · " + art.n_total + " ep)";
    charts.artBar.setData(art.drop_counts, art.n_total, art.artifact_breakdown || {});

    var sb = art.psd_before ? charts.artBefore.computeYBounds(art.psd_before) : [-40, 40];
    var sa = art.psd_after ? charts.artAfter.computeYBounds(art.psd_after) : sb;
    var sharedY = [Math.min(sb[0], sa[0]), Math.max(sb[1], sa[1])];
    charts.artBefore.setData(art.psd_before, [], sharedY);
    charts.artAfter.setData(art.psd_after, [], sharedY);

    charts.tfr.setRejectedIntervals(state.rejectedIntervals);
    PA.updatePipelineRibbon();
  }


  /** POST data/marker directory paths to `/api/scan` and populate the workspace overview. */
  function scanDirectories() {
    var dataDir = $("data_dir_input").value.trim();
    var markersDir = $("markers_dir_input").value.trim();
    $("scan_dirs_btn").disabled = true;
    $("scan_callout").className = "onera-callout is-info";
    $("scan_callout").textContent = "⏳ Scanning directories and pairing recordings...";
    apiJson("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data_dir: dataDir, markers_dir: markersDir })
    }).then(function (ov) {
      renderOverview(ov);
    }).catch(function (err) {
      $("scan_callout").className = "onera-callout is-danger";
      $("scan_callout").textContent = "❌ Scan failed: " + err.message;
    }).finally(function () {
      $("scan_dirs_btn").disabled = false;
    });
  }

  /** Switch the active Zone A recording via `/api/recording/select`. */
  function selectRecording(recKey) {
    apiJson("/api/recording/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recording_key: recKey })
    }).then(function (ov) {
      renderOverview(ov);
    }).catch(function (err) {
      $("scan_callout").className = "onera-callout is-danger";
      $("scan_callout").textContent = "❌ Failed to select recording: " + err.message;
    });
  }

  /** Debounce targeting edits (`awake_marker`, window min, FS, wake snap) before `/api/target/update`. */
  function scheduleTargetUpdate(keepHypnoMarkers) {
    clearTimeout(state.targetTimer);
    state.targetTimer = setTimeout(function () {
      var payload = {
        awake_marker: $("awake_marker_select").value,
        window_min: Number($("window_size_input").value) || 10,
        event_markers: widgets.eventMarkersMs.getSelected(),
        fs: Number($("fs_input").value) || 500,
        hypno_markers: keepHypnoMarkers ? widgets.hypnoMarkersMs.getSelected() : null,
        snap_to_wake: $("snap_to_wake_chk").checked,
        snap_wake_tol_sec: Number($("snap_wake_tol_input").value) || 60
      };
      apiJson("/api/target/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(renderOverview).catch(function () {});
    }, 180);
  }

  /**
   * Switch to another recording from the Zone B bar, carrying forward active filter/channel
   * settings intersected with available channels and auto-starting preprocessing.
   */
  function switchParticipantFromBar(recKey) {
    if (!recKey || state.switchingParticipant) return;
    if (state.activePreprocessES) {
      try { state.activePreprocessES.close(); } catch (e) {}
      state.activePreprocessES = null;
    }

    var prevRef = widgets.refChannelsMs ? widgets.refChannelsMs.getSelected() : [];
    var prevBad = widgets.badChannelsMs ? widgets.badChannelsMs.getSelected() : [];
    var prevInterp = widgets.interpChannelsMs ? widgets.interpChannelsMs.getSelected() : [];
    var prevLFreq = Number($("l_freq_input").value);
    var prevHFreq = Number($("h_freq_input").value);
    var prevNotch = Number($("notch_freq_input").value);
    var wasCollapsed = Boolean(state.pipelineCollapsed);

    state.switchingParticipant = true;
    syncParticipantNavButtons();
    if (state.lastMicroPayload || PA.isModuleVisible("micro")) {
      PA.setMicroLoading(true, "Loading participant & detecting Spindles & Slow Oscillations...");
    }
    if ($("nav_rec_status_callout")) $("nav_rec_status_callout").classList.add("hidden");
    if ($("nav_rec_progress_card")) {
      $("nav_rec_progress_card").classList.remove("hidden");
      $("nav_rec_progress_title").textContent = "Loading Participant — " + recKey;
      $("nav_rec_progress_pct").textContent = "5%";
      $("nav_rec_progress_fill").style.width = "5%";
      $("nav_rec_progress_subtitle").textContent = "Loading recording metadata & markers...";
    }

    apiJson("/api/recording/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recording_key: recKey })
    }).then(function (ov) {
      var avail = ov.available_channels || [];
      var effRef = prevRef.filter(function (c) { return avail.indexOf(c) >= 0; });
      if (prevRef.length && !effRef.length && ov.preprocess_config && ov.preprocess_config.ref_channels) {
        effRef = ov.preprocess_config.ref_channels.slice();
      }
      var effBad = prevBad.filter(function (c) { return avail.indexOf(c) >= 0; });
      var effInterp = prevInterp.filter(function (c) { return avail.indexOf(c) >= 0 && effBad.indexOf(c) < 0; });

      renderOverview(ov, { preserveWorkspace: true });
      if (widgets.refChannelsMs) widgets.refChannelsMs.setSelected(effRef);
      if (widgets.badChannelsMs) widgets.badChannelsMs.setSelected(effBad);
      if (widgets.interpChannelsMs) widgets.interpChannelsMs.setSelected(effInterp);
      $("l_freq_input").value = isFinite(prevLFreq) ? prevLFreq : 0.3;
      $("h_freq_input").value = isFinite(prevHFreq) ? prevHFreq : 45;
      $("notch_freq_input").value = isFinite(prevNotch) ? prevNotch : 50;
      if (wasCollapsed) {
        state.pipelineCollapsed = true;
        PA.updatePipelineRibbon();
      }

      if (!(ov.has_raw || ov.has_vhdr) || !(ov.n_awakenings > 0)) {
        state.switchingParticipant = false;
        PA.setMicroLoading(false);
        syncParticipantNavButtons();
        if ($("nav_rec_progress_card")) $("nav_rec_progress_card").classList.add("hidden");
        if ($("nav_rec_status_callout")) {
          $("nav_rec_status_callout").textContent = !(ov.has_raw || ov.has_vhdr)
            ? ("⚠️ No paired raw EEG found for " + (ov.current_recording_label || recKey) + ". Whole-Night & Stages remain available.")
            : ("⚠️ No awakenings detected for marker \"" + ((ov.target_config && ov.target_config.awake_marker) || "") + "\" in " + (ov.current_recording_label || recKey) + ".");
          $("nav_rec_status_callout").classList.remove("hidden");
        }
        return;
      }

      if ($("nav_rec_progress_pct")) $("nav_rec_progress_pct").textContent = "12%";
      if ($("nav_rec_progress_fill")) $("nav_rec_progress_fill").style.width = "12%";
      if ($("nav_rec_progress_subtitle")) $("nav_rec_progress_subtitle").textContent = "Applying pipeline settings & starting preprocessing...";

      state.keepModuleSelectionOnPreprocess = true;
      var cfg = {
        ref_channels: effRef,
        bad_channels: effBad,
        interp_channels: effInterp,
        l_freq: Number($("l_freq_input").value),
        h_freq: Number($("h_freq_input").value),
        notch_freq: Number($("notch_freq_input").value)
      };

      return apiJson("/api/preprocess/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfg)
      }).then(function (res) {
        subscribePreprocessProgress(res.job_id, {
          useBarProgress: true,
          onSuccess: function () {
            state.switchingParticipant = false;
            syncParticipantNavButtons();
          },
          onError: function (msg) {
            state.keepModuleSelectionOnPreprocess = false;
            state.switchingParticipant = false;
            PA.setMicroLoading(false);
            syncParticipantNavButtons();
            if ($("nav_rec_status_callout")) {
              $("nav_rec_status_callout").textContent = "❌ " + msg;
              $("nav_rec_status_callout").classList.remove("hidden");
            }
          }
        });
      });
    }).catch(function (err) {
      state.keepModuleSelectionOnPreprocess = false;
      state.switchingParticipant = false;
      PA.setMicroLoading(false);
      syncParticipantNavButtons();
      if ($("nav_rec_progress_card")) $("nav_rec_progress_card").classList.add("hidden");
      if ($("nav_rec_status_callout")) {
        $("nav_rec_status_callout").textContent = "❌ Failed to switch participant: " + err.message;
        $("nav_rec_status_callout").classList.remove("hidden");
      }
    });
  }

  /** Stream SSE `/api/preprocess/progress/{jobId}` updates and hydrate results on completion. */
  function subscribePreprocessProgress(jobId, optsOrCb) {
    var cbOpts = (typeof optsOrCb === "function") ? { onSuccess: optsOrCb } : (optsOrCb || {});
    var useBar = Boolean(cbOpts.useBarProgress);
    if (state.activePreprocessES) {
      try { state.activePreprocessES.close(); } catch (e) {}
      state.activePreprocessES = null;
    }
    $("prep_error_callout").classList.add("hidden");
    $("prep_interp_notice").classList.add("hidden");
    if (!useBar) {
      $("prep_progress_card").classList.remove("hidden");
      $("prep_progress_title").textContent = "Running Signal Pre-Processing";
      $("prep_progress_pct").textContent = "5%";
      $("prep_progress_fill").style.width = "5%";
      $("prep_progress_subtitle").textContent = "Loading raw EEG & applying montage/filters...";
    }
    $("run_preprocess_btn").disabled = true;

    var es = new EventSource("/api/preprocess/progress/" + encodeURIComponent(jobId));
    state.activePreprocessES = es;
    es.onmessage = function (ev) {
      var job = JSON.parse(ev.data || "{}");
      var pctVal = (job.pct || 0) + "%";
      $("prep_progress_pct").textContent = pctVal;
      $("prep_progress_fill").style.width = pctVal;
      if (job.subtitle) $("prep_progress_subtitle").textContent = job.subtitle;
      if (useBar && $("nav_rec_progress_card")) {
        $("nav_rec_progress_pct").textContent = pctVal;
        $("nav_rec_progress_fill").style.width = pctVal;
        if (job.subtitle) $("nav_rec_progress_subtitle").textContent = job.subtitle;
      }
      if (job.status === "done") {
        es.close();
        state.activePreprocessES = null;
        $("prep_progress_card").classList.add("hidden");
        if (useBar && $("nav_rec_progress_card")) $("nav_rec_progress_card").classList.add("hidden");
        $("run_preprocess_btn").disabled = false;
        apiJson("/api/preprocess/result").then(function (prepRes) {
          renderPreprocessResult(prepRes, true);
          if (typeof cbOpts.onSuccess === "function") cbOpts.onSuccess(prepRes);
        }).catch(function (err) {
          $("prep_error_callout").textContent = "❌ " + err.message;
          $("prep_error_callout").classList.remove("hidden");
          if (typeof cbOpts.onError === "function") cbOpts.onError(err.message);
        });
      } else if (job.status === "error") {
        es.close();
        state.activePreprocessES = null;
        $("prep_progress_card").classList.add("hidden");
        if (useBar && $("nav_rec_progress_card")) $("nav_rec_progress_card").classList.add("hidden");
        $("run_preprocess_btn").disabled = false;
        var errMsg = "Preprocessing failed: " + (job.error || "Unknown error");
        $("prep_error_callout").textContent = "❌ " + errMsg;
        $("prep_error_callout").classList.remove("hidden");
        if (typeof cbOpts.onError === "function") cbOpts.onError(errMsg);
      }
    };
    es.onerror = function () {
      if (es.readyState === EventSource.CLOSED) {
        $("run_preprocess_btn").disabled = false;
        if (useBar && $("nav_rec_progress_card")) $("nav_rec_progress_card").classList.add("hidden");
        if (typeof cbOpts.onError === "function" && state.switchingParticipant) {
          cbOpts.onError("Preprocessing connection closed.");
        }
      }
    };
  }

  /** Start background EEG preprocessing (`/api/preprocess/start`) with Zone A settings. */
  function startPreprocessing() {
    PA.setPipelineCollapsed(false);
    if ($("prep_collapsed_status")) $("prep_collapsed_status").classList.add("hidden");

    if (state.activePreprocessES) {
      try { state.activePreprocessES.close(); } catch (e) {}
      state.activePreprocessES = null;
    }
    $("prep_error_callout").classList.add("hidden");
    $("prep_interp_notice").classList.add("hidden");
    $("prep_progress_card").classList.remove("hidden");
    $("prep_progress_title").textContent = "Running Signal Pre-Processing";
    $("prep_progress_pct").textContent = "0%";
    $("prep_progress_fill").style.width = "0%";
    $("prep_progress_subtitle").textContent = "Initializing...";
    $("run_preprocess_btn").disabled = true;

    var cfg = {
      ref_channels: widgets.refChannelsMs.getSelected(),
      bad_channels: widgets.badChannelsMs.getSelected(),
      interp_channels: widgets.interpChannelsMs.getSelected(),
      l_freq: Number($("l_freq_input").value),
      h_freq: Number($("h_freq_input").value),
      notch_freq: Number($("notch_freq_input").value)
    };

    apiJson("/api/preprocess/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cfg)
    }).then(function (res) {
      subscribePreprocessProgress(res.job_id);
    }).catch(function (err) {
      $("prep_progress_card").classList.add("hidden");
      $("run_preprocess_btn").disabled = false;
      $("prep_error_callout").textContent = "❌ " + err.message;
      $("prep_error_callout").classList.remove("hidden");
    });
  }

  /** Select awakening by 0-based `segIdx`, update Zone A artifacts, and mark modules dirty. */
  function selectAwakening(segIdx) {
    if (!state.preprocessed) return;
    var clamped = Math.max(0, Math.min(state.nAwakenings - 1, Number(segIdx) || 0));
    state.activeSegmentIdx = clamped;
    if ($("nav_awake_select")) $("nav_awake_select").value = String(clamped);
    document.querySelectorAll("#artifact_awakenings_bar .aw-summary-chip").forEach(function (chip) {
      chip.classList.toggle("is-active", Number(chip.dataset.segIdx) === clamped);
    });
    syncAwakeningNavButtons();
    PA.updateDrilldownBanner();

    var epLen = Number($("epoch_len_slider").value) || 4;
    apiJson("/api/awakening/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ segment_idx: clamped, epoch_len: epLen })
    }).then(function (res) {
      renderArtifactsPayload(res.artifacts);
      PA.renderSpectralPayload(res.spectral);
      PA.syncTopoControlsFromState(res.topo_config, res.artifacts);
      PA.syncTfrControlsFromState(res.tfr_config, res.artifacts);
      if (state.overview && state.overview.summary_table) {
        renderStagesTable(state.overview.summary_table);
      }
      PA.markAllPostPrepDirty();
      PA.syncWorkspaceModules();
    }).catch(function () {});
  }

  /** Debounce artifact threshold slider updates with sequence-guarded `/api/artifacts/evaluate`. */
  function scheduleArtifactEvaluate() {
    clearTimeout(state.artEvalTimer);
    state.artEvalTimer = setTimeout(function () {
      var seq = ++state.lastArtReqSeq;
      var payload = {
        flat_uv: Number($("flat_slider").value),
        ptp_uv: Number($("ptp_slider").value),
        step_uv_ms: Number($("step_slider").value),
        emg_uv: Number($("emg_slider").value)
      };
      apiJson("/api/artifacts/evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (seq !== state.lastArtReqSeq) return;
        renderArtifactsPayload(res.artifacts);
        PA.renderSpectralPayload(res.spectral);
        PA.markAllPostPrepDirty();
        PA.syncWorkspaceModules();
      }).catch(function () {});
    }, 45);
  }

  /** Recompute spectral bandpower and PSD via `/api/spectral/compute` and cascade dependents. */
  function computeSpectralNow() {
    apiJson("/api/spectral/compute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        band_preset: $("band_preset_select").value,
        power_norm: state.powerNorm,
        psd_agg: state.psdAgg
      })
    }).then(function (spec) {
      state.lastSpectralPayload = spec || null;
      if (state.viewScope === "single") PA.renderSpectralPayload(spec);
      PA.markModuleAndRefreshIfVisible("spectral");
      PA.markModuleAndRefreshIfVisible("trajectory");
      PA.markModuleAndRefreshIfVisible("asymmetry");
      PA.markModuleAndRefreshIfVisible("topomap");
    }).catch(function () {});
  }

  PA.renderOverview = renderOverview;
  PA.syncParticipantNavButtons = syncParticipantNavButtons;
  PA.syncParticipantBarSelector = syncParticipantBarSelector;
  PA.renderStagesTable = renderStagesTable;
  PA.renderYasaStats = renderYasaStats;
  PA.syncArtifactConfirmUI = syncArtifactConfirmUI;
  PA.confirmArtifactRejection = confirmArtifactRejection;
  PA.hidePostPreprocessSections = hidePostPreprocessSections;
  PA.showPostPreprocessSections = showPostPreprocessSections;
  PA.renderPreprocessResult = renderPreprocessResult;
  PA.syncAwakeningNavButtons = syncAwakeningNavButtons;
  PA.syncScopeUI = syncScopeUI;
  PA.fetchWithinSubjectModule = fetchWithinSubjectModule;
  PA.computeWithinSubjectSpectral = computeWithinSubjectSpectral;
  PA.renderArtifactsPayload = renderArtifactsPayload;
  PA.scanDirectories = scanDirectories;
  PA.selectRecording = selectRecording;
  PA.scheduleTargetUpdate = scheduleTargetUpdate;
  PA.switchParticipantFromBar = switchParticipantFromBar;
  PA.subscribePreprocessProgress = subscribePreprocessProgress;
  PA.startPreprocessing = startPreprocessing;
  PA.selectAwakening = selectAwakening;
  PA.scheduleArtifactEvaluate = scheduleArtifactEvaluate;
  PA.computeSpectralNow = computeSpectralNow;
})(window);
