/**
 * @fileoverview Multi-recording Batch Study controller: directory catalog,
 * global pipeline settings & QC thresholds, sequential SSE batch execution,
 * Group Figures Studio (6 figure types), combined study export, and single-recording drill-down.
 */
(function (global) {
  "use strict";

  var PA = global.OneraPreAwakening;
  var C = PA.C;
  var $ = PA.$;
  var escHtml = PA.escHtml;
  var apiJson = PA.apiJson;
  var state = PA.state;
  var charts = PA.charts;
  var widgets = PA.widgets;

  /** Show or hide the drill-down banner and lock directory/combobox navigation during drill-down. */
  function updateDrilldownBanner() {
    var banner = $("drilldown_banner");
    if (!banner) return;
    var inDrilldown = Boolean(state.appMode === "single" && state.drilldownRecKey);
    if (inDrilldown) {
      var label = state.drilldownRecLabel || state.drilldownRecKey;
      var awNum = (state.activeSegmentIdx || 0) + 1;
      $("drilldown_banner_label").innerHTML =
        "<strong>Batch Export Drill-Down:</strong> " + escHtml(label) +
        " (Awakening #" + awNum + ") &mdash; Changes here apply only to this recording in the final Batch Export";
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
    var recTrig = $("rec_combobox") && $("rec_combobox").querySelector(".onera-combobox-trigger");
    if (recTrig) recTrig.disabled = inDrilldown || !(state.recordingsList && state.recordingsList.length);
    if ($("data_dir_input")) $("data_dir_input").disabled = inDrilldown;
    if ($("markers_dir_input")) $("markers_dir_input").disabled = inDrilldown;
    if ($("scan_dirs_btn")) $("scan_dirs_btn").disabled = inDrilldown;
    PA.syncParticipantNavButtons();
    syncDrilldownActionButtons();
    if (PA.syncArtifactResetButton) PA.syncArtifactResetButton();
  }

  /** Snapshot Zone A reference, channel exclusion/interpolation, and filter inputs for API submission. */
  function buildPreprocessUiPayload() {
    var lRaw = Number($("l_freq_input") && $("l_freq_input").value);
    var hRaw = Number($("h_freq_input") && $("h_freq_input").value);
    var nRaw = Number($("notch_freq_input") && $("notch_freq_input").value);
    return {
      ref_channels: widgets.refChannelsMs ? widgets.refChannelsMs.getSelected() : [],
      bad_channels: widgets.badChannelsMs ? widgets.badChannelsMs.getSelected() : [],
      interp_channels: widgets.interpChannelsMs ? widgets.interpChannelsMs.getSelected() : [],
      l_freq: (Number.isFinite(lRaw) && lRaw > 0) ? lRaw : 0.0,
      h_freq: (Number.isFinite(hRaw) && hRaw > 0) ? hRaw : 45.0,
      notch_freq: (Number.isFinite(nRaw) && nRaw > 0) ? nRaw : 0.0
    };
  }

  /** Read normalized Zone A targeting and preprocessing inputs for drill-down diffing. */
  function readDrilldownZoneASettings() {
    var prep = buildPreprocessUiPayload();
    var winRaw = Number($("window_size_input") && $("window_size_input").value);
    var fsRaw = Number($("fs_input") && $("fs_input").value);
    var tolRaw = Number($("snap_wake_tol_input") && $("snap_wake_tol_input").value);
    return {
      awake_marker: String(($("awake_marker_select") && $("awake_marker_select").value) || ""),
      window_min: (Number.isFinite(winRaw) && winRaw > 0) ? Math.max(0.5, winRaw) : 10.0,
      event_markers: widgets.eventMarkersMs ? widgets.eventMarkersMs.getSelected() : [],
      snap_to_wake: Boolean($("snap_to_wake_chk") && $("snap_to_wake_chk").checked),
      snap_wake_tol_sec: Number.isFinite(tolRaw) ? Math.max(5.0, Math.min(600.0, tolRaw)) : 60.0,
      fs: (Number.isFinite(fsRaw) && fsRaw >= 1) ? fsRaw : 500.0,
      ref_channels: prep.ref_channels,
      bad_channels: prep.bad_channels,
      interp_channels: prep.interp_channels,
      l_freq: prep.l_freq,
      h_freq: prep.h_freq,
      notch_freq: prep.notch_freq
    };
  }

  /** Read normalized post-preprocessing drill-down inputs (artifacts, REM, physiology). */
  function readDrilldownPostPrepSettings() {
    var out = {};
    if ($("epoch_len_slider")) out.epoch_len = Math.max(1.0, Number($("epoch_len_slider").value));
    if ($("flat_slider")) out.flat_uv = Number($("flat_slider").value);
    if ($("ptp_slider")) out.ptp_uv = Number($("ptp_slider").value);
    if ($("step_slider")) out.step_uv_ms = Number($("step_slider").value);
    if ($("emg_slider")) out.emg_uv = Number($("emg_slider").value);
    if ($("flat_enabled_chk")) out.flat_enabled = Boolean($("flat_enabled_chk").checked);
    if ($("ptp_enabled_chk")) out.ptp_enabled = Boolean($("ptp_enabled_chk").checked);
    if ($("step_enabled_chk")) out.step_enabled = Boolean($("step_enabled_chk").checked);
    if ($("emg_enabled_chk")) out.emg_enabled = Boolean($("emg_enabled_chk").checked);
    if ($("rem_ch1_select") && $("rem_ch1_select").value) out.rem_eog_ch1 = $("rem_ch1_select").value;
    if ($("rem_ch2_select") && $("rem_ch2_select").value) out.rem_eog_ch2 = $("rem_ch2_select").value;
    if ($("rem_min_amp_input")) out.rem_min_amp_uv = Number($("rem_min_amp_input").value);
    if ($("rem_dur_min_input")) out.rem_dur_min = Number($("rem_dur_min_input").value);
    if ($("rem_dur_max_input")) out.rem_dur_max = Number($("rem_dur_max_input").value);
    if ($("rem_scope_seg")) out.rem_only = PA.getSegmentedValue($("rem_scope_seg"), "rem") !== "full";
    if ($("phys_ecg_select") && $("phys_ecg_select").value) out.phys_ecg_ch = $("phys_ecg_select").value;
    if ($("phys_emg_select") && $("phys_emg_select").value) out.phys_emg_ch = $("phys_emg_select").value;
    if ($("phys_resp_select") && $("phys_resp_select").value) out.phys_resp_ch = $("phys_resp_select").value;
    return out;
  }

  /** Record hydrated post-preprocess baseline once per drill-down entry (unless Reset was clicked). */
  function onDrilldownPreprocessReady() {
    if (!state.drilldownRecKey || state.drilldownPrepReady) return;
    if (!state.drilldownWasReset && state.drilldownBaseline) {
      Object.assign(state.drilldownBaseline, readDrilldownPostPrepSettings());
    }
    state.drilldownPrepReady = true;
    syncDrilldownActionButtons();
  }

  /** Compare two normalized drill-down settings values with tolerance on numbers. */
  function drilldownValEqual(a, b) {
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }
    if (typeof a === "boolean" || typeof b === "boolean") {
      return Boolean(a) === Boolean(b);
    }
    if (typeof a === "number" || typeof b === "number") {
      return Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.abs(Number(a) - Number(b)) <= 1e-6;
    }
    return a === b;
  }

  /** Update drill-down primary CTA & banner return button labels based on whether overrides exist. */
  function syncDrilldownActionButtons() {
    if (!state.drilldownRecKey) return;
    var dirty = Boolean(state.targetTimer) || hasDrilldownChanges();
    var backBtn = $("drilldown_back_btn");
    if (backBtn) {
      backBtn.className = dirty ? "btn btn-sm btn-sage" : "btn btn-sm";
      backBtn.textContent = dirty ? "✓ Apply & Return to Batch" : "← Back to Batch";
      backBtn.title = dirty
        ? "Save overrides, return immediately to Batch Export, and recalculate in the background"
        : "No changes — return immediately to Batch Export";
    }
    var artBtn = $("confirm_artifacts_btn");
    if (artBtn) {
      artBtn.className = dirty ? "btn btn-sage btn-primary-cta" : "btn btn-primary-cta";
      artBtn.textContent = dirty ? "✓ Apply & Return to Batch" : "← Back to Batch";
    }
    var pill = $("art_confirm_status_pill");
    if (pill) {
      pill.textContent = dirty ? "Overrides Pending" : "Batch Drill-Down";
      pill.classList.toggle("is-sky", dirty);
      pill.classList.toggle("is-sage", !dirty);
    }
    var hint = $("art_confirm_hint");
    if (hint) {
      hint.textContent = dirty
        ? "Overrides ready — click Apply & Return to Batch to save and recalculate in the background."
        : "No changes yet — return instantly to Batch Export, or adjust criteria above.";
    }
  }

  /** Return true if any setting was modified (or unverified after reset) during drill-down. */
  function hasDrilldownChanges() {
    if (!state.drilldownBaseline) return true;
    if (state.drilldownWasReset && !state.drilldownPrepReady) return true;
    var cur = readDrilldownZoneASettings();
    if (state.drilldownPrepReady) {
      Object.assign(cur, readDrilldownPostPrepSettings());
    }
    var keys = Object.keys(cur);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (!drilldownValEqual(cur[k], state.drilldownBaseline[k])) return true;
    }
    return false;
  }

  /** Build `/api/study/drilldown/commit` payload, omitting unhydrated post-prep fields when prep is incomplete. */
  function buildDrilldownCommitPayload(fastExit) {
    var payload = buildPreprocessUiPayload();
    if (state.drilldownPrepReady) {
      Object.assign(payload, readDrilldownPostPrepSettings());
    }
    payload.fast_exit = Boolean(fastExit);
    return payload;
  }

  /** Switch between `"single"` and `"batch"` views, auto-committing active drill-down overrides. */
  function switchAppMode(mode, skipFetch) {
    var targetMode = mode === "batch" ? "batch" : "single";
    if (targetMode === "batch" && state.drilldownRecKey && !skipFetch) {
      commitStudyDrilldown();
      return;
    }
    var prevMode = state.appMode;
    if (!skipFetch && PA.syncFolderInputsFrom) {
      PA.syncFolderInputsFrom(prevMode);
    }
    state.appMode = targetMode;
    PA.setSegmentedValue($("app_mode_seg"), targetMode);
    if ($("mode_desc_bar")) {
      $("mode_desc_bar").innerHTML = targetMode === "batch"
        ? "<strong>Batch Export:</strong> Process multiple participants and nights at once and export one combined study workbook."
        : "<strong>Single Recording:</strong> Inspect, clean, and analyze one participant's night in detail.";
    }
    if ($("single_recording_view")) $("single_recording_view").classList.toggle("hidden", targetMode !== "single");
    if ($("batch_study_view")) $("batch_study_view").classList.toggle("hidden", targetMode !== "batch");
    updateDrilldownBanner();

    if (skipFetch) return;

    var curData = (($("data_dir_input") && $("data_dir_input").value) || "").trim();
    var curMark = (($("markers_dir_input") && $("markers_dir_input").value) || "").trim();
    var curKey = PA.buildScanDirsKey ? PA.buildScanDirsKey(curData, curMark) : "";
    var pathsChanged = Boolean(curData && state.scannedDirsKey && curKey && curKey !== state.scannedDirsKey);

    if (targetMode === "batch") {
      var syncTasks = [];
      if (prevMode === "single" && state.overview && !state.drilldownRecKey) {
        if (state.targetTimer) {
          clearTimeout(state.targetTimer);
          state.targetTimer = null;
          var z = readDrilldownZoneASettings();
          syncTasks.push(apiJson("/api/target/update", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              awake_marker: z.awake_marker,
              window_min: z.window_min,
              event_markers: z.event_markers,
              fs: z.fs,
              hypno_markers: widgets.hypnoMarkersMs ? widgets.hypnoMarkersMs.getSelected() : null,
              snap_to_wake: z.snap_to_wake,
              snap_wake_tol_sec: z.snap_wake_tol_sec
            })
          }).catch(function () {}));
        }
        if (state.artEvalTimer && state.preprocessed && PA.readArtifactControlsPayload) {
          clearTimeout(state.artEvalTimer);
          state.artEvalTimer = null;
          syncTasks.push(apiJson("/api/artifacts/evaluate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(PA.readArtifactControlsPayload())
          }).catch(function () {}));
        }
        syncTasks.push(apiJson("/api/preprocess/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildPreprocessUiPayload())
        }).catch(function () {}));
      }
      Promise.all(syncTasks).finally(function () {
        if (state.activeScanES || state.activeScanAbort) return;
        if (pathsChanged && isNonRootFolderPath(curData)) {
          scanStudyDirectories({ force: true });
        } else {
          loadStudyCatalog();
        }
      });
    } else if (targetMode === "single") {
      if (state.activeScanES || state.activeScanAbort) return;
      if (pathsChanged && isNonRootFolderPath(curData)) {
        PA.scanDirectories({ source: "single", force: true });
      } else if (state.needsSingleRefreshFromGlobal) {
        state.needsSingleRefreshFromGlobal = false;
        (state.drilldownExitPromise || Promise.resolve()).then(function () {
          return apiJson("/api/state");
        }).then(function (initSt) {
          if (initSt.scanned) PA.renderOverview(initSt);
          if (initSt.artifact_config && PA.applyArtifactConfigToUI) {
            PA.applyArtifactConfigToUI(initSt.artifact_config);
          }
          if ($("epoch_len_slider") && initSt.epoch_len != null) {
            $("epoch_len_slider").value = initSt.epoch_len;
            $("epoch_len_val").textContent = initSt.epoch_len + " s";
            PA.syncSliderTrack($("epoch_len_slider"));
          }
          if (PA.syncArtifactResetButton) PA.syncArtifactResetButton();
        }).catch(function () {});
      }
    }
  }

  /** Return true if any background per-recording drill-down recalculation is active. */
  function hasActiveStudyReprocess() {
    var map = state.reprocessingRecKeys || {};
    return Object.keys(map).length > 0;
  }

  /** Return true when Master Export & Stats Export actions should wait on active batch/recalculation/export jobs. */
  function isStudyBusyForExport() {
    return Boolean(state.activeStudyES) || Boolean(state.startingStudyBatch) || hasActiveStudyReprocess() || Boolean(state.activeStudyExportES) || Boolean(state.startingStudyExport) || Boolean(state.checkingStudyExport);
  }

  /** Summarize completed Batch QC recordings and per-participant overrides for discard guards. */
  function getBatchWorkSummary() {
    var completedKeys = {};
    var overrideKeys = {};
    var rows = (state.studyResult && Array.isArray(state.studyResult.rows)) ? state.studyResult.rows : [];
    rows.forEach(function (row) {
      if (!row || !row.recording_key) return;
      if (row.status === "ok" || row.status === "flagged" || row.status === "error") {
        completedKeys[row.recording_key] = true;
      }
      if (row.has_overrides) {
        overrideKeys[row.recording_key] = true;
      }
    });
    var recs = (state.studyCatalog && Array.isArray(state.studyCatalog.recordings)) ? state.studyCatalog.recordings : [];
    recs.forEach(function (r) {
      if (r && r.recording_key && r.has_overrides) {
        overrideKeys[r.recording_key] = true;
      }
    });
    var nCompleted = Object.keys(completedKeys).length;
    var nOverrides = Object.keys(overrideKeys).length;
    return {
      hasWork: nCompleted > 0 || nOverrides > 0,
      nCompleted: nCompleted,
      nOverrides: nOverrides
    };
  }

  /** Prompt to confirm resetting completed Batch QC results / per-participant overrides. */
  function confirmResetBatchWork(title, actionDesc, confirmText) {
    var summary = getBatchWorkSummary();
    if (!summary.hasWork) return Promise.resolve(true);
    var parts = [];
    if (summary.nCompleted > 0) parts.push(summary.nCompleted + " completed recording(s)");
    if (summary.nOverrides > 0) parts.push(summary.nOverrides + " participant override(s)");
    var detail = parts.length ? ("Current batch has " + parts.join(" and ") + ". ") : "";
    return C.confirmAction({
      title: title || "Discard Batch QC Progress?",
      message: detail + (actionDesc || "Continuing will reset your current Batch QC progress."),
      severity: "warn",
      confirmText: confirmText || "Continue",
      cancelText: "Cancel"
    });
  }

  /** Disable/enable Master Export buttons and display a status notice while background jobs run. */
  function syncStudyExportGuardUI() {
    var exportActive = Boolean(state.activeStudyExportES || state.startingStudyExport);
    var recalcActive = hasActiveStudyReprocess();
    var batchActive = Boolean(state.activeStudyES || state.startingStudyBatch);
    var busy = batchActive || recalcActive || exportActive;
    var guardTitle = exportActive
      ? "Computing selected analyses for export..."
      : (busy ? "Waiting for background participant recalculation to finish..." : "");

    var saveBtn = $("study_export_save_btn");
    if (saveBtn && !saveBtn.dataset.origText) {
      saveBtn.disabled = busy;
      saveBtn.title = guardTitle;
    }
    ["study_export_download_btn", "download_gf_stats_csv_btn", "download_gf_stats_xlsx_btn"].forEach(function (id) {
      var b = $(id);
      if (b) {
        b.disabled = busy;
        b.title = guardTitle;
      }
    });
    document.querySelectorAll(".study-sheet-chk").forEach(function (c) {
      c.disabled = exportActive;
    });
    ["study_exp_all_btn", "study_exp_core_btn", "study_export_format_select", "study_export_dir_input", "study_export_filename_input"].forEach(function (id) {
      var el = $(id);
      if (el) el.disabled = exportActive;
    });
    var callout = $("study_export_recalc_callout");
    if (callout) {
      if ((recalcActive || batchActive) && !exportActive) {
        callout.textContent = "⏳ Recalculating updated participant in the background — Master Export buttons will unlock automatically as soon as it finishes.";
        callout.classList.remove("hidden");
      } else {
        callout.classList.add("hidden");
      }
    }
    syncStudySelectedPill();
  }

  /** Compute whether the current selection has resumable partial results under matching global settings. */
  function getStudyResumeState() {
    var recs = (state.studyCatalog && state.studyCatalog.recordings) || [];
    var chosenKeys = recs
      .filter(function (r) { return Boolean(state.studyCheckedMap[r.recording_key]); })
      .map(function (r) { return r.recording_key; });

    var rowsByKey = {};
    var rows = (state.studyResult && Array.isArray(state.studyResult.rows)) ? state.studyResult.rows : [];
    rows.forEach(function (row) {
      if (row && row.recording_key) rowsByKey[row.recording_key] = row;
    });

    var completedInChosen = 0;
    var pendingInChosen = 0;
    chosenKeys.forEach(function (rk) {
      var row = rowsByKey[rk];
      if (row && (row.status === "ok" || row.status === "flagged" || row.status === "error")) {
        completedInChosen += 1;
      } else {
        pendingInChosen += 1;
      }
    });

    var curData = (($("study_data_dir_input") && $("study_data_dir_input").value) || "").trim();
    var curMark = (($("study_markers_dir_input") && $("study_markers_dir_input").value) || "").trim();
    var curKey = PA.buildScanDirsKey ? PA.buildScanDirsKey(curData, curMark) : "";
    var pathsChanged = Boolean(curData && state.scannedDirsKey && curKey && curKey !== state.scannedDirsKey);
    var globalChanged = Boolean(
      (state.studyCatalog && state.studyCatalog.global_settings_changed) ||
      (state.studyResult && state.studyResult.global_settings_changed)
    );
    var qcCfg = (state.studyResult && state.studyResult.qc_config) || (state.studyCatalog && state.studyCatalog.qc_config) || null;
    var minPctRaw = Number($("study_qc_pct_input") && $("study_qc_pct_input").value);
    var minEpRaw = Number($("study_qc_ep_input") && $("study_qc_ep_input").value);
    var qcThreshChanged = Boolean(
      qcCfg &&
      ((Number.isFinite(minPctRaw) && Math.abs(minPctRaw - Number(qcCfg.min_clean_pct)) > 1e-6) ||
       (Number.isFinite(minEpRaw) && Math.round(minEpRaw) !== Number(qcCfg.min_clean_epochs)))
    );

    var canResume = !pathsChanged && !globalChanged && !qcThreshChanged && completedInChosen > 0 && pendingInChosen > 0;
    return {
      nSel: chosenKeys.length,
      nTotal: recs.length,
      completedInChosen: completedInChosen,
      pendingInChosen: pendingInChosen,
      pathsChanged: pathsChanged,
      globalChanged: globalChanged,
      qcThreshChanged: qcThreshChanged,
      canResume: canResume
    };
  }

  /** Refresh selected recording count badge, Run/Resume button state, and Restart visibility. */
  function syncStudySelectedPill() {
    if (!$("study_selected_pill")) return;
    var rs = getStudyResumeState();
    $("study_selected_pill").textContent = rs.nSel + " / " + rs.nTotal + " selected";
    var busy = Boolean(state.activeStudyES) || Boolean(state.startingStudyBatch) || hasActiveStudyReprocess() || Boolean(state.activeStudyExportES) || Boolean(state.startingStudyExport);

    var runBtn = $("study_run_btn");
    if (runBtn) {
      runBtn.disabled = rs.nSel === 0 || busy;
      if (rs.canResume) {
        runBtn.textContent = "▶ Resume Preprocessing & Artifact Rejection (" + rs.pendingInChosen + " remaining)";
        runBtn.dataset.mode = "resume";
        runBtn.title = "Continue processing only the remaining unfinished recordings without overwriting completed results";
      } else {
        runBtn.textContent = "▶ Run Preprocessing & Artifact Rejection";
        runBtn.dataset.mode = "run";
        runBtn.title = "";
      }
    }

    var restartBtn = $("study_restart_btn");
    if (restartBtn) {
      restartBtn.classList.toggle("hidden", !(rs.canResume && !busy));
      restartBtn.disabled = rs.nSel === 0 || busy;
    }

    var callout = $("study_run_callout");
    if (callout && !busy) {
      if (rs.globalChanged && rs.completedInChosen > 0 && rs.pendingInChosen > 0) {
        callout.className = "onera-callout is-info";
        callout.textContent = "Global pipeline settings changed — clicking Run Preprocessing & Artifact Rejection will start fresh so all recordings share identical settings.";
        callout.dataset.autoGlobalWarn = "1";
        callout.classList.remove("hidden");
      } else if (callout.dataset.autoGlobalWarn === "1") {
        callout.classList.add("hidden");
        delete callout.dataset.autoGlobalWarn;
      }
    }
  }

  /** Render global targeting, reference, filter, and artifact summary pills in Batch view. */
  function renderStudyGlobalSummary(gs) {
    var wrap = $("study_global_summary_pills");
    if (!wrap || !gs) return;
    var refTxt = (gs.ref_channels && gs.ref_channels.length) ? gs.ref_channels.join("-") : "None";
    var exclTxt = (gs.bad_channels && gs.bad_channels.length) ? gs.bad_channels.join(", ") : "None";
    var interpTxt = (gs.interp_channels && gs.interp_channels.length) ? gs.interp_channels.join(", ") : "None";
    var ac = gs.artifact_config || {};
    var flatTxt = ac.flat_enabled === false ? "Flat Off" : ("Flat " + (ac.flat_uv != null ? ac.flat_uv : 0.5) + "µV");
    var ptpTxt = ac.ptp_enabled === false ? "PTP Off" : ("PTP " + (ac.ptp_uv != null ? ac.ptp_uv : 400) + "µV");
    var stepTxt = ac.step_enabled === false ? "Step Off" : ("Step " + (ac.step_uv_ms != null ? ac.step_uv_ms : 50));
    var emgTxt = ac.emg_enabled === false ? "EMG Off" : ("EMG " + (ac.emg_uv != null ? ac.emg_uv : 100) + "µV");
    wrap.innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Marker:</span> <strong>" + escHtml(gs.awake_marker || "Start_DreamReport") + "</strong> (" + (gs.window_min || 10) + " min" + (gs.snap_to_wake ? ", Align Wake" : "") + ")</span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Ref:</span> <strong>" + escHtml(refTxt) + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Filter:</span> <strong>" + (gs.l_freq || 0.3) + "&ndash;" + (gs.h_freq || 45) + " Hz</strong> (Notch " + (gs.notch_freq ? (gs.notch_freq + " Hz") : "Off") + ")</span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Bad Ch:</span> Excl <code>" + escHtml(exclTxt) + "</code> · Interp <code>" + escHtml(interpTxt) + "</code></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Artifacts (" + (gs.epoch_len || 4) + "s):</span> " + flatTxt + " · " + ptpTxt + " · " + stepTxt + " · " + emgTxt + "</span>";
  }

  /** Render the filterable Batch recording checklist table with participant, night, and override badges. */
  function renderStudyChecklist() {
    var cat = state.studyCatalog;
    var wrap = $("study_checklist_wrap");
    var emptyEl = $("study_checklist_empty");
    if (!wrap || !emptyEl) return;

    var recs = (cat && cat.recordings) || [];
    if (!recs.length) {
      wrap.innerHTML = "";
      emptyEl.classList.remove("hidden");
      syncStudySelectedPill();
      return;
    }
    emptyEl.classList.add("hidden");

    var q = ($("study_search_input") && $("study_search_input").value || "").trim().toLowerCase();
    var filtered = recs.filter(function (r) {
      if (!q) return true;
      var hay = [r.label, r.recording_key, r.participant, r.night, r.raw_name || ""].join(" ").toLowerCase();
      return hay.indexOf(q) >= 0;
    });

    var wrapOuter = document.createElement("div");
    wrapOuter.className = "data-table-wrap";
    var table = document.createElement("table");
    table.className = "onera-table";
    table.innerHTML =
      "<thead><tr>" +
      "<th class='col-use'>Use</th>" +
      "<th>Recording / File</th>" +
      "<th>Participant</th>" +
      "<th>Night / Condition</th>" +
      "<th>Paired Raw EEG</th>" +
      "<th>Awakenings</th>" +
      "<th>Overrides</th>" +
      "</tr></thead><tbody></tbody>";

    var tbody = table.querySelector("tbody");
    filtered.forEach(function (r) {
      var tr = document.createElement("tr");
      var tdChk = document.createElement("td");
      var chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = Boolean(state.studyCheckedMap[r.recording_key]);
      chk.onchange = function () {
        state.studyCheckedMap[r.recording_key] = chk.checked;
        syncStudySelectedPill();
      };
      tdChk.appendChild(chk);

      var tdRec = document.createElement("td");
      tdRec.innerHTML = "<strong>" + escHtml(r.label) + "</strong>" +
        (r.raw_name ? ("<div class='hint-line is-flush'>" + escHtml(r.raw_name) + "</div>") : "");

      var tdPart = document.createElement("td");
      tdPart.innerHTML = (r.participant && r.participant !== "—")
        ? ("<span class='study-tag-pill'>" + escHtml(r.participant) + "</span>")
        : PA.mutedDashHtml();

      var tdNight = document.createElement("td");
      tdNight.innerHTML = (r.night && r.night !== "—")
        ? ("<span class='study-tag-pill'>" + escHtml(r.night) + "</span>")
        : PA.mutedDashHtml();

      var tdRaw = document.createElement("td");
      tdRaw.innerHTML = r.has_raw
        ? "<span class='study-status-pill is-ok'>Matched</span>"
        : "<span class='study-status-pill is-error'>Missing Raw</span>";

      var tdAw = document.createElement("td");
      tdAw.textContent = String(r.n_awakenings != null ? r.n_awakenings : 0);

      var tdOv = document.createElement("td");
      tdOv.innerHTML = r.has_overrides
        ? ("<span class='meta-pill is-sky'>" + escHtml(r.overrides_applied) + "</span>")
        : PA.mutedDashHtml();

      tr.appendChild(tdChk);
      tr.appendChild(tdRec);
      tr.appendChild(tdPart);
      tr.appendChild(tdNight);
      tr.appendChild(tdRaw);
      tr.appendChild(tdAw);
      tr.appendChild(tdOv);
      tbody.appendChild(tr);
    });

    wrapOuter.appendChild(table);
    wrap.innerHTML = "";
    wrap.appendChild(wrapOuter);
    syncStudySelectedPill();
  }

  /** Reject bare filesystem roots (`C:\\`, `/`, `~`, `.`) to avoid expensive unintended auto-scans. */
  function isNonRootFolderPath(p) {
    var s = String(p || "").trim();
    if (!s) return false;
    return ["C:\\", "C:/", "/", "~", "."].indexOf(s) < 0;
  }

  /** Fetch `/api/study/catalog`, preserve checked boxes, and reuse cached or in-flight scans. */
  function loadStudyCatalog(opts) {
    opts = opts || {};
    return apiJson("/api/study/catalog").then(function (cat) {
      state.studyCatalog = cat;
      var catKey = PA.buildScanDirsKey ? PA.buildScanDirsKey(cat.data_dir, cat.markers_dir) : "";
      var inpData = $("study_data_dir_input") ? $("study_data_dir_input").value.trim() : "";
      var inpMark = $("study_markers_dir_input") ? $("study_markers_dir_input").value.trim() : "";
      var inpKey = PA.buildScanDirsKey ? PA.buildScanDirsKey(inpData, inpMark) : "";
      var allowInputSync = Boolean(opts.syncInputs) || !inpData || !catKey || inpKey === catKey;
      if (allowInputSync) {
        if (cat.data_dir && $("study_data_dir_input")) $("study_data_dir_input").value = cat.data_dir;
        if (cat.markers_dir && $("study_markers_dir_input")) $("study_markers_dir_input").value = cat.markers_dir;
      }
      if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
      if (cat.scanned && cat.data_dir && catKey) {
        state.scannedDirsKey = catKey;
      }
      if (cat.qc_config) {
        if ($("study_qc_pct_input") && cat.qc_config.min_clean_pct != null) $("study_qc_pct_input").value = cat.qc_config.min_clean_pct;
        if ($("study_qc_ep_input") && cat.qc_config.min_clean_epochs != null) $("study_qc_ep_input").value = cat.qc_config.min_clean_epochs;
      }
      var prevMap = state.studyCheckedMap || {};
      var nextMap = {};
      (cat.recordings || []).forEach(function (r) {
        nextMap[r.recording_key] = Object.prototype.hasOwnProperty.call(prevMap, r.recording_key)
          ? prevMap[r.recording_key]
          : Boolean(r.checked !== false);
      });
      state.studyCheckedMap = nextMap;
      renderStudyGlobalSummary(cat.global_summary);
      renderStudyChecklist();
      if (cat.active_scan_job_id && !state.activeScanES && PA.subscribeScanProgress) {
        PA.subscribeScanProgress(cat.active_scan_job_id, { source: "batch", autoBoot: false });
        return;
      }
      if (cat.active_study_job_id && !state.activeStudyES) {
        subscribeStudyProgress(cat.active_study_job_id);
      }
      if (cat.has_results && !opts.skipResultFetch) {
        fetchStudyResult();
      } else if (!cat.has_results && !cat.scanned && !cat.scan_in_progress && !state.activeScanES && !state.autoScannedStudyOnce) {
        var candDir = ($("study_data_dir_input") && $("study_data_dir_input").value) || ($("data_dir_input") && $("data_dir_input").value) || "";
        if (isNonRootFolderPath(candDir)) {
          state.autoScannedStudyOnce = true;
          if ($("study_data_dir_input") && !$("study_data_dir_input").value.trim()) {
            $("study_data_dir_input").value = candDir.trim();
          }
          scanStudyDirectories({ force: false });
        }
      }
    }).catch(function () {});
  }

  /** Scan Batch raw/marker folders via shared live-progress scan pipeline. */
  function scanStudyDirectories(opts) {
    var cleanOpts = (opts && typeof opts === "object" && !(opts instanceof Event)) ? opts : {};
    PA.scanDirectories({
      source: "batch",
      force: cleanOpts.force !== false
    });
  }

  /** Fetch `/api/study/result` and refresh QC Matrix (or full Group Figures & Export preview tabs). */
  function fetchStudyResult(opts) {
    opts = opts || {};
    var matrixOnly = Boolean(opts.matrixOnly);
    var seq = ++state.studyResultReqSeq;
    var url = matrixOnly ? "/api/study/result?include_sheets=0" : "/api/study/result";
    return apiJson(url).then(function (res) {
      if (seq !== state.studyResultReqSeq) return res;
      if (matrixOnly && state.studyResult && state.studyResult.sheets && res && res.sheets == null) {
        res.sheets = state.studyResult.sheets;
      }
      state.studyResult = res;
      if (res && Array.isArray(res.active_reprocess_jobs)) {
        res.active_reprocess_jobs.forEach(function (item) {
          if (item && item.recording_key && item.job_id) {
            var curEntry = state.reprocessingRecKeys[item.recording_key];
            if (!curEntry || curEntry.jobId !== item.job_id) {
              subscribeStudyReprocessProgress(item.recording_key, item.job_id);
            }
          }
        });
      }
      if (res && res.active_study_job_id && !state.activeStudyES) {
        subscribeStudyProgress(res.active_study_job_id);
      }
      renderStudyMatrix(res);
      syncStudyExportGuardUI();
      if (matrixOnly) {
        if ($("study_results_subtabs") && res && res.rows && res.rows.length) {
          $("study_results_subtabs").classList.remove("hidden");
        }
        return res;
      }
      renderStudyExport(res);
      syncStudySubTabs();
      if (state.appMode === "batch" && state.studySubtab === "figures" && res && res.rows && res.rows.length) {
        scheduleGroupFigures(20);
      }
      return res;
    }).catch(function () {});
  }

  /** Restore saved QC Matrix table scroll position (and optional window scroll after drill-down). */
  function restoreStudyMatrixScroll(includeWindow) {
    var ret = includeWindow ? state.studyMatrixReturnScroll : null;
    if (includeWindow) state.studyMatrixReturnScroll = null;
    var apply = function () {
      var wrap = $("study_matrix_wrap");
      var scrollBox = wrap ? wrap.querySelector(".data-table-wrap") : null;
      if (scrollBox && scrollBox.offsetParent !== null) {
        scrollBox.scrollTop = ret ? ret.top : (state.studyMatrixScrollTop || 0);
        scrollBox.scrollLeft = ret ? ret.left : (state.studyMatrixScrollLeft || 0);
      }
      if (ret && typeof ret.winY === "number") {
        window.scrollTo({ top: ret.winY, behavior: "auto" });
      }
    };
    apply();
    if (typeof global.requestAnimationFrame === "function") {
      global.requestAnimationFrame(apply);
    }
  }

  /** Toggle visibility across Batch sub-tabs (`qc`, `figures`, `export`) and refresh charts. */
  function syncStudySubTabs() {
    var hasRes = Boolean(state.studyResult && state.studyResult.rows && state.studyResult.rows.length);
    if ($("study_results_subtabs")) $("study_results_subtabs").classList.toggle("hidden", !hasRes);
    if (!hasRes) {
      if ($("study_matrix_card")) $("study_matrix_card").classList.add("hidden");
      if ($("study_group_figures_card")) $("study_group_figures_card").classList.add("hidden");
      if ($("study_export_card")) $("study_export_card").classList.add("hidden");
      return;
    }
    var tab = state.studySubtab || "qc";
    PA.setSegmentedValue($("study_subtab_seg"), tab);
    if ($("study_matrix_card")) $("study_matrix_card").classList.toggle("hidden", tab !== "qc");
    if ($("study_group_figures_card")) $("study_group_figures_card").classList.toggle("hidden", tab !== "figures");
    if ($("study_export_card")) $("study_export_card").classList.toggle("hidden", tab !== "export");
    if (tab === "qc") {
      restoreStudyMatrixScroll(false);
    } else if (tab === "figures") {
      scheduleGroupFigures(15);
    }
  }

  /** Toggle the Group Figures Studio loading spinner and status caption. */
  function setGroupFigureLoading(isLoading, msg) {
    var c = $("gf_results_content"), ov = $("gf_loading_overlay"), tx = $("gf_loading_text");
    if (c) c.classList.toggle("is-loading", Boolean(isLoading));
    if (ov) ov.classList.toggle("hidden", !isLoading);
    if (msg && tx) tx.textContent = msg;
  }

  /** Assemble `/api/study/group-figures/compute` payload from current Group Figures controls. */
  function buildGroupFigureRequest() {
    var params = {};
    if (state.gfFigure === "psd") {
      params.roi = state.gfPsdRoi || "All EEG";
      if (params.roi === "Custom" && widgets.gfChanMs) params.channels = widgets.gfChanMs.getSelected();
    } else if (state.gfFigure === "topomap") {
      params.show_diff = Boolean(state.gfTopoDiff);
    } else if (state.gfFigure === "trajectory") {
      params.metric = state.gfTrajMetric || "SWA";
    } else if (state.gfFigure === "spectrogram") {
      params.cmap = state.gfSpecCmap || "RdBu_r";
      params.show_diff = Boolean(state.gfSpecDiff);
    } else if (state.gfFigure === "biomarker") {
      params.biomarker = state.gfBiomarker || "rem_density_per_min";
    } else if (state.gfFigure === "wpli") {
      params.band = state.gfWpliBand || "Alpha";
      params.show_diff = Boolean(state.gfWpliDiff);
    }
    return {
      figure: state.gfFigure || "psd",
      group_by: state.gfGroupBy || "event",
      stage_filter: state.gfStageFilter || "all",
      exclude_flagged: Boolean(state.gfExcludeFlagged),
      error_bar: state.gfErrMode || "sem",
      cond_a: state.gfCondA || null,
      cond_b: state.gfCondB || null,
      params: params
    };
  }

  /** Activate selected Group Figure pill and show only figure-specific sub-controls. */
  function syncGroupFigureSubcontrols() {
    var fig = state.gfFigure || "psd";
    document.querySelectorAll("#gf_figure_pills .gf-pill-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.dataset.fig === fig);
    });
    ["psd", "topomap", "trajectory", "spectrogram", "biomarker", "wpli"].forEach(function (k) {
      var el = $("gf_ctrl_" + k);
      if (el) el.classList.toggle("hidden", k !== fig);
    });
    if ($("gf_psd_custom_wrap")) {
      $("gf_psd_custom_wrap").classList.toggle("hidden", state.gfPsdRoi !== "Custom");
    }
  }

  /** Debounce sequence-guarded grand-average figure requests against the Batch cache. */
  function scheduleGroupFigures(delayMs) {
    clearTimeout(state.gfTimer);
    syncGroupFigureSubcontrols();
    state.gfTimer = setTimeout(function () {
      if (!state.studyResult || !state.studyResult.rows || !state.studyResult.rows.length) return;
      var seq = ++state.gfReqSeq;
      setGroupFigureLoading(true, "Computing Grand-Average Figures...");
      apiJson("/api/study/group-figures/compute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildGroupFigureRequest())
      }).then(function (res) {
        if (seq !== state.gfReqSeq) return;
        setGroupFigureLoading(false);
        renderGroupFigurePayload(res);
      }).catch(function (err) {
        if (seq !== state.gfReqSeq) return;
        setGroupFigureLoading(false);
        $("gf_empty_callout").textContent = "⚠️ " + (err.message || "Failed to compute group figures.");
        $("gf_empty_callout").classList.remove("hidden");
        $("gf_results_content").classList.add("hidden");
      });
    }, delayMs || 0);
  }

  /** Populate contrast selectors, render active Group Figure canvas, and update stats table. */
  function renderGroupFigurePayload(res) {
    state.gfLastPayload = res || null;
    if (!res || res.status !== "ok") {
      $("gf_empty_callout").textContent = (res && res.message) || "No group data matched the current filters.";
      $("gf_empty_callout").classList.remove("hidden");
      $("gf_results_content").classList.add("hidden");
      return;
    }
    $("gf_empty_callout").classList.add("hidden");
    $("gf_results_content").classList.remove("hidden");

    // Populate Condition A / B contrast selectors
    var conds = res.conditions || [];
    var cWrap = $("gf_contrast_wrap");
    if (cWrap) {
      if (conds.length >= 2) {
        cWrap.classList.remove("hidden");
        var selA = $("gf_cond_a_select"), selB = $("gf_cond_b_select");
        if (selA && selB) {
          selA.innerHTML = ""; selB.innerHTML = "";
          conds.forEach(function (c) {
            var o1 = document.createElement("option"); o1.value = c; o1.textContent = c; selA.appendChild(o1);
            var o2 = document.createElement("option"); o2.value = c; o2.textContent = c; selB.appendChild(o2);
          });
          state.gfCondA = conds.indexOf(state.gfCondA) >= 0 ? state.gfCondA : conds[0];
          state.gfCondB = (conds.indexOf(state.gfCondB) >= 0 && state.gfCondB !== state.gfCondA) ? state.gfCondB : (conds[1] !== state.gfCondA ? conds[1] : conds[0]);
          selA.value = state.gfCondA;
          selB.value = state.gfCondB;
        }
      } else {
        cWrap.classList.add("hidden");
      }
    }

    if (res.available_channels && widgets.gfChanMs) {
      var prevSel = widgets.gfChanMs.getSelected();
      widgets.gfChanMs.setOptions(res.available_channels, prevSel.length ? prevSel : res.available_channels.slice(0, 4));
    }

    var fig = res.figure || state.gfFigure || "psd";
    var canvases = {
      psd: "gf_psd_canvas",
      topomap: "gf_topo_canvas",
      trajectory: "gf_traj_canvas",
      spectrogram: "gf_spec_canvas",
      biomarker: "gf_bio_canvas",
      wpli: "gf_wpli_canvas"
    };
    Object.keys(canvases).forEach(function (k) {
      var el = $(canvases[k]);
      if (el) el.classList.toggle("hidden", k !== fig);
    });

    var wrap = $("gf_canvas_wrap");
    if (wrap) {
      wrap.className = "canvas-wrap";
      wrap.style.height = "";
      if (fig === "psd") wrap.classList.add("h-gf-tall");
      else if (fig === "topomap") {
        var nR = (res.plot_data && res.plot_data.rows) ? res.plot_data.rows.length : 1;
        wrap.style.height = Math.max(250, nR * 175 + 40) + "px";
      } else if (fig === "spectrogram") {
        var nP = (res.plot_data && res.plot_data.panels) ? res.plot_data.panels.length : 1;
        wrap.style.height = Math.max(300, nP * 210 + 20) + "px";
      } else if (fig === "wpli") {
        wrap.classList.add("h-gf-wpli");
      } else {
        wrap.classList.add("h-gf-tall");
      }
    }

    var apGrid = $("gf_ap_summary_grid");
    if (apGrid) {
      if (fig === "psd" && res.aperiodic_summary && res.aperiodic_summary.length) {
        apGrid.classList.remove("hidden");
        PA.renderKpiCards(apGrid, res.aperiodic_summary.map(function (a) {
          return {
            lbl: "1/f — " + a.condition,
            val: (a.exponent_mean != null ? a.exponent_mean : "—") + (a.exponent_err != null ? (" ± " + a.exponent_err) : ""),
            sub: "Offset: " + (a.offset_mean != null ? a.offset_mean : "—") + " · n=" + a.n_participants + " subj (" + a.n_awakenings + " aw)"
          };
        }));
      } else {
        apGrid.classList.add("hidden");
        apGrid.innerHTML = "";
      }
    }

    var pill = $("gf_sample_pill");
    if (pill && res.stats_table && res.stats_table.rows) {
      pill.textContent = conds.length + " condition(s) · " + (state.gfErrMode === "ci95" ? "±95% CI" : "±SEM");
      pill.classList.remove("hidden");
    }

    if (fig === "trajectory" && res.metric) {
      state.gfTrajMetric = res.metric;
      var gfSel = $("gf_traj_metric_select");
      if (gfSel && Array.prototype.some.call(gfSel.options, function (o) { return o.value === res.metric; })) {
        gfSel.value = res.metric;
      }
    }
    var titles = {
      psd: "Grand-Average PSD & 1/f (" + (res.roi || "All EEG") + ")",
      topomap: "Group Scalp Topographies" + (res.contrast ? (" + " + res.contrast[0] + " − " + res.contrast[1]) : ""),
      trajectory: "Group Pre-Awakening Trajectory — " + (res.metric || state.gfTrajMetric),
      spectrogram: "Group Time-Frequency Spectrogram" + (res.contrast ? (" + " + res.contrast[0] + " − " + res.contrast[1]) : ""),
      biomarker: "Biomarker Comparison — " + ((res.plot_data && res.plot_data.biomarker_label) || state.gfBiomarker),
      wpli: "Group dwPLI² Connectivity — " + (res.band || state.gfWpliBand)
    };
    if ($("gf_plot_title")) $("gf_plot_title").textContent = titles[fig] || "Group Figure";

    if (fig === "psd" && charts.gfPsd) {
      charts.gfPsd.setShowBands(Boolean(state.gfPsdShowBands));
      charts.gfPsd.setMultiData(res.curves || [], res.bands || [], { err_label: res.err_label || "±SEM" });
    } else if (fig === "topomap" && charts.gfTopo) {
      charts.gfTopo.setData(res.plot_data);
    } else if (fig === "trajectory" && charts.gfTraj) {
      charts.gfTraj.setData(res.plot_data, null);
    } else if (fig === "spectrogram" && charts.gfSpec) {
      charts.gfSpec.setData(res.plot_data);
    } else if (fig === "biomarker" && charts.gfBio) {
      charts.gfBio.setData(res.plot_data, Boolean(state.gfPairedLines));
    } else if (fig === "wpli" && charts.gfWpli) {
      charts.gfWpli.setMultiData((res.plot_data && res.plot_data.panels) || []);
    }

    PA.renderDataTable($("gf_stats_table_wrap"), res.stats_table || { columns: [], rows: [] }, { paginate: false });
  }

  /** Download participant-level Group Figure statistics in `csv` or `xlsx` format. */
  function downloadGroupFigureStats(fmt) {
    var body = buildGroupFigureRequest();
    body.fmt = fmt || "csv";
    C.downloadPostFile(
      "/api/study/group-figures/export-stats",
      body,
      "onera_group_stats." + (fmt || "csv"),
      "Stats export failed"
    ).catch(function (err) {
      alert(err.message);
    });
  }

  /** Format live remaining duration for Batch QC and Export progress headers. */
  function formatEtaRemaining(etaSec, etaMode) {
    if (etaMode === "estimating") return "Estimating…";
    if (etaSec == null || !Number.isFinite(Number(etaSec)) || Number(etaSec) <= 0) return "";
    var s = Math.max(1, Math.round(Number(etaSec)));
    if (s < 60) return "~" + s + "s remaining";
    var m = Math.floor(s / 60);
    var remS = s % 60;
    if (m < 60) return remS > 0 ? ("~" + m + "m " + remS + "s remaining") : ("~" + m + "m remaining");
    var h = Math.floor(m / 60);
    var remM = m % 60;
    return remM > 0 ? ("~" + h + "h " + remM + "m remaining") : ("~" + h + "h remaining");
  }

  /** Update or hide an ETA badge element cleanly. */
  function setProgressEta(elId, etaSec, etaMode) {
    var el = $(elId);
    if (!el) return;
    var txt = formatEtaRemaining(etaSec, etaMode);
    if (txt) {
      el.textContent = txt;
      el.classList.remove("hidden");
    } else {
      el.textContent = "";
      el.classList.add("hidden");
    }
  }

  /** Build the concise active status pill label for a processing or opening QC Matrix row. */
  function formatStudyStatusLabel(stage, compAw, totalAw, isOpeningRow, openingSegIdx) {
    if (isOpeningRow) {
      return openingSegIdx != null ? ("Opening A#" + (Number(openingSegIdx) + 1) + "…") : "Opening…";
    }
    if (stage === "recalculating" && compAw === 0) return "Recalculating…";
    if (stage === "loading") return "Loading…";
    if (stage === "preprocessing") return "Preprocessing…";
    if (totalAw > 0) return "Processing (" + compAw + "/" + totalAw + ")";
    return "Loading…";
  }

  /** Apply left-to-right GPU-accelerated `scaleX` fill, stage reset, and I/O shimmer on one status pill. */
  function applyStatusPillProgress(pill, stage, stepProgress, statusLabel, opts) {
    if (!pill) return;
    opts = opts || {};
    var isOpening = Boolean(opts.isOpening);
    var fill = pill.querySelector(".qc-status-fill");
    var sp = pill.querySelector(".qc-inline-spinner");
    var txtNode = pill.querySelector(".qc-status-text");
    if (!fill || !sp || !txtNode) {
      pill.innerHTML = "";
      fill = document.createElement("span");
      fill.className = "qc-status-fill";
      fill.setAttribute("aria-hidden", "true");
      sp = document.createElement("span");
      sp.className = "qc-inline-spinner";
      sp.setAttribute("aria-hidden", "true");
      txtNode = document.createElement("span");
      txtNode.className = "qc-status-text";
      pill.appendChild(fill);
      pill.appendChild(sp);
      pill.appendChild(txtNode);
    }

    var stageKey = isOpening ? "opening" : String(stage || "loading");
    var prevStage = pill.dataset.stage || "";
    var clamped = isOpening ? 0.0 : Math.max(0.0, Math.min(1.0, Number(stepProgress) || 0.0));
    if (prevStage && prevStage !== stageKey) {
      fill.classList.add("is-resetting");
      fill.style.transform = "scaleX(0)";
      void fill.offsetWidth;
      fill.classList.remove("is-resetting");
    }
    pill.dataset.stage = stageKey;

    var ioWait = !isOpening && (
      stageKey === "loading" ||
      stageKey === "recalculating" ||
      (stageKey === "preprocessing" && clamped < 0.35)
    );
    pill.classList.toggle("is-io-wait", ioWait);
    fill.style.transform = "scaleX(" + clamped.toFixed(4) + ")";
    txtNode.textContent = statusLabel;
  }

  /** Update only the active recording row's status pill directly without re-rendering the matrix or scrolling. */
  function updateStudyRowStatusPillProgress(recKey, stage, stepProgress, compAw, nAw) {
    if (!recKey) return;
    if (state.studyResult && Array.isArray(state.studyResult.rows)) {
      state.studyResult.rows.forEach(function (row) {
        if (row && row.recording_key === recKey && row.status === "processing") {
          row.processing_stage = stage || row.processing_stage;
          row.step_progress = Number(stepProgress) || 0;
        }
      });
    }
    var wrap = $("study_matrix_wrap");
    if (!wrap) return;
    var rows = wrap.querySelectorAll("tbody tr");
    for (var i = 0; i < rows.length; i++) {
      var tr = rows[i];
      if (tr.dataset.recKey === recKey) {
        var pill = tr.querySelector(".study-status-pill.is-processing");
        if (pill) {
          var lbl = formatStudyStatusLabel(stage, Number(compAw || 0), Number(nAw || 0), false, null);
          applyStatusPillProgress(pill, stage, stepProgress, lbl, { isOpening: false });
        }
        break;
      }
    }
  }

  /** Throttle fallback `/api/study/job/{jobId}` checks when WebView2 EventSource fires `onerror`. */
  function pollStudyJobOnError(jobId, es, pollState, onTerminal) {
    var now = Date.now();
    if (pollState.inFlight || (now - pollState.lastAt) < 1200) return;
    pollState.inFlight = true;
    pollState.lastAt = now;
    apiJson("/api/study/job/" + encodeURIComponent(jobId)).then(function (job) {
      if (!job) return;
      if (job.status === "done" || job.status === "cancelled" || job.status === "error" || job.status === "unknown") {
        onTerminal(job);
      } else if (es && es.readyState === EventSource.CLOSED) {
        onTerminal(job);
      }
    }).catch(function () {
      if (es && es.readyState === EventSource.CLOSED) {
        onTerminal({ status: "error", error: "Progress stream disconnected." });
      }
    }).finally(function () {
      pollState.inFlight = false;
    });
  }

  /** Reset Batch QC progress bar, ETA, Stop button, and action button guard state cleanly. */
  function cleanupStudyBatchProgressUI() {
    if (state.activeStudyES) {
      try { state.activeStudyES.close(); } catch (e) {}
      state.activeStudyES = null;
    }
    state.startingStudyBatch = false;
    state.studyStopRequested = false;
    if ($("study_progress_card")) $("study_progress_card").classList.add("hidden");
    setProgressEta("study_progress_eta", null, "");
    if ($("study_cancel_btn")) {
      $("study_cancel_btn").classList.add("hidden");
      $("study_cancel_btn").disabled = false;
      $("study_cancel_btn").textContent = "Stop analysis here";
    }
    syncStudyExportGuardUI();
  }

  /** Render the Batch QC terminal status banner (`done`, `cancelled`, or `error`). */
  function showStudyBatchTerminalCallout(job) {
    var c = $("study_run_callout");
    if (!c) return;
    delete c.dataset.autoGlobalWarn;
    if (job.status === "error") {
      c.className = "onera-callout is-danger";
      c.textContent = "❌ Batch Export failed: " + (job.error || "Unknown error");
      c.classList.remove("hidden");
    } else if (job.status === "cancelled") {
      c.className = "onera-callout is-warn";
      c.textContent = "⏹ Analysis stopped cleanly. Completed recordings and overrides are preserved — click Resume Preprocessing & Artifact Rejection to continue.";
      c.classList.remove("hidden");
    } else {
      c.classList.add("hidden");
    }
  }

  /** Validate selection and launch (or resume) sequential `/api/study/run` batch processing. */
  function startStudyBatch(opts) {
    opts = opts || {};
    var recs = (state.studyCatalog && state.studyCatalog.recordings) || [];
    var chosen = recs
      .filter(function (r) { return Boolean(state.studyCheckedMap[r.recording_key]); })
      .map(function (r) { return r.recording_key; });
    if (!chosen.length) {
      $("study_run_callout").className = "onera-callout is-warn";
      $("study_run_callout").textContent = "Select at least one recording before running batch analysis.";
      $("study_run_callout").classList.remove("hidden");
      return;
    }

    var rs = getStudyResumeState();
    var isResume = typeof opts.resume === "boolean"
      ? opts.resume
      : Boolean($("study_run_btn") && $("study_run_btn").dataset.mode === "resume" && rs.canResume);

    if (!isResume && !(opts && opts.skipConfirm) && getBatchWorkSummary().hasWork) {
      confirmResetBatchWork(
        "Restart Batch QC From Scratch?",
        "Restarting Batch QC from scratch will clear completed results and recompute all selected recordings.",
        "Restart From Scratch"
      ).then(function (ok) {
        if (ok) startStudyBatch(Object.assign({}, opts, { resume: false, skipConfirm: true }));
      });
      return;
    }

    if (state.activeStudyES) {
      try { state.activeStudyES.close(); } catch (e) {}
      state.activeStudyES = null;
    }
    state.lastStudyCompletedCount = -1;
    state.lastStudyMatrixRev = -1;
    state.startingStudyBatch = true;
    state.studyStopRequested = false;

    var minPct = Number($("study_qc_pct_input") && $("study_qc_pct_input").value);
    var minEp = Number($("study_qc_ep_input") && $("study_qc_ep_input").value);
    if (!Number.isFinite(minPct)) minPct = 20;
    if (!Number.isFinite(minEp)) minEp = 3;

    if ($("study_run_callout")) {
      $("study_run_callout").classList.add("hidden");
      delete $("study_run_callout").dataset.autoGlobalWarn;
    }
    $("study_progress_card").classList.remove("hidden");
    $("study_progress_title").textContent = isResume ? "Resuming Batch Export..." : "Running Batch Export...";
    var initPct = isResume
      ? Math.max(3, Math.round(100 * rs.completedInChosen / Math.max(1, chosen.length)))
      : 3;
    $("study_progress_fill").style.width = initPct + "%";
    $("study_progress_pct").textContent = initPct + "%";
    setProgressEta("study_progress_eta", null, "estimating");
    $("study_progress_subtitle").textContent = isResume
      ? ("Resuming remaining " + rs.pendingInChosen + " of " + chosen.length + " recording(s)...")
      : ("Initializing sequential batch queue (" + chosen.length + " recordings)...");
    $("study_cancel_btn").classList.remove("hidden");
    $("study_cancel_btn").disabled = false;
    $("study_cancel_btn").textContent = "Stop analysis here";
    syncStudyExportGuardUI();

    (state.drilldownExitPromise || Promise.resolve()).then(function () {
      return apiJson("/api/study/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recording_keys: chosen,
          min_clean_pct: minPct,
          min_clean_epochs: Math.round(minEp),
          resume: Boolean(isResume)
        })
      });
    }).then(function (res) {
      state.startingStudyBatch = false;
      if (state.studyStopRequested) {
        apiJson("/api/study/cancel", { method: "POST" }).catch(function () {});
      }
      subscribeStudyProgress(res.job_id);
    }).catch(function (err) {
      cleanupStudyBatchProgressUI();
      $("study_run_callout").className = "onera-callout is-danger";
      $("study_run_callout").textContent = "❌ Could not start Batch Export: " + err.message;
      $("study_run_callout").classList.remove("hidden");
    });
  }

  /** Stream `/api/study/progress/{jobId}` SSE updates and live-refresh QC matrix progressively. */
  function subscribeStudyProgress(jobId) {
    if (state.activeStudyES) {
      try { state.activeStudyES.close(); } catch (e) {}
      state.activeStudyES = null;
    }
    var es = new EventSource("/api/study/progress/" + encodeURIComponent(jobId));
    state.activeStudyES = es;
    state.startingStudyBatch = false;
    var pollState = { inFlight: false, lastAt: 0 };
    var finished = false;
    $("study_progress_card").classList.remove("hidden");
    $("study_cancel_btn").classList.remove("hidden");
    if (!state.studyStopRequested) {
      $("study_cancel_btn").disabled = false;
      $("study_cancel_btn").textContent = "Stop analysis here";
    }
    syncStudyExportGuardUI();

    function finalize(job) {
      if (finished) return;
      finished = true;
      if (typeof job.completed_count === "number") state.lastStudyCompletedCount = job.completed_count;
      if (typeof job.matrix_rev === "number") state.lastStudyMatrixRev = job.matrix_rev;
      cleanupStudyBatchProgressUI();
      fetchStudyResult();
      loadStudyCatalog({ skipResultFetch: true });
      showStudyBatchTerminalCallout(job);
    }

    es.onmessage = function (ev) {
      var job = JSON.parse(ev.data || "{}");
      $("study_progress_pct").textContent = (job.pct || 0) + "%";
      $("study_progress_fill").style.width = (job.pct || 0) + "%";
      if (state.studyStopRequested) {
        var subTxt = job.subtitle || "";
        $("study_progress_subtitle").textContent = subTxt.indexOf("Waiting for last participant QC") === 0
          ? subTxt
          : "Waiting for last participant QC...";
        setProgressEta("study_progress_eta", null, "");
      } else {
        if (job.subtitle) $("study_progress_subtitle").textContent = job.subtitle;
        setProgressEta("study_progress_eta", job.eta_sec, job.eta_mode);
      }

      if (job.status === "done" || job.status === "cancelled" || job.status === "error") {
        finalize(job);
        return;
      }

      if (job.active_rec_key) {
        updateStudyRowStatusPillProgress(
          job.active_rec_key,
          job.active_stage,
          job.active_step_progress,
          job.active_completed_aw,
          job.active_n_aw
        );
      }

      var compChanged = typeof job.completed_count === "number" && job.completed_count !== state.lastStudyCompletedCount;
      var revChanged = typeof job.matrix_rev === "number" && job.matrix_rev !== state.lastStudyMatrixRev;
      if (compChanged) {
        state.lastStudyCompletedCount = job.completed_count;
        if (typeof job.matrix_rev === "number") state.lastStudyMatrixRev = job.matrix_rev;
        fetchStudyResult();
      } else if (revChanged) {
        state.lastStudyMatrixRev = job.matrix_rev;
        fetchStudyResult({ matrixOnly: true });
      }
    };
    es.onerror = function () {
      if (finished) return;
      pollStudyJobOnError(jobId, es, pollState, finalize);
    };
  }

  /** Request graceful stop after the currently active participant finishes all awakenings. */
  function cancelStudyBatch() {
    state.studyStopRequested = true;
    $("study_cancel_btn").disabled = true;
    $("study_cancel_btn").textContent = "Waiting for last participant QC...";
    setProgressEta("study_progress_eta", null, "");
    if ($("study_progress_subtitle")) {
      $("study_progress_subtitle").textContent = "Waiting for last participant QC...";
    }
    apiJson("/api/study/cancel", { method: "POST" }).catch(function () {});
  }

  /** Stream `/api/study/progress/{jobId}` for one background drill-down recalculation and update its QC row live. */
  function subscribeStudyReprocessProgress(recKey, jobId) {
    if (!recKey || !jobId) return;
    var prev = state.reprocessingRecKeys[recKey];
    if (prev && prev.es) {
      try { prev.es.close(); } catch (e) {}
    }
    var lastRev = -1;
    var pollState = { inFlight: false, lastAt: 0 };
    var finished = false;
    var es = new EventSource("/api/study/progress/" + encodeURIComponent(jobId));
    state.reprocessingRecKeys[recKey] = { jobId: jobId, es: es };
    syncStudyExportGuardUI();

    function cleanup() {
      try { es.close(); } catch (e) {}
      var cur = state.reprocessingRecKeys[recKey];
      if (cur && cur.es === es) {
        delete state.reprocessingRecKeys[recKey];
      }
      syncStudyExportGuardUI();
    }

    function finalize(job) {
      if (finished) return;
      finished = true;
      cleanup();
      fetchStudyResult();
      loadStudyCatalog({ skipResultFetch: true });
      if (job && job.status === "error" && $("study_run_callout")) {
        $("study_run_callout").className = "onera-callout is-danger";
        $("study_run_callout").textContent = "❌ Failed to recalculate participant: " + (job.error || "Unknown error");
        $("study_run_callout").classList.remove("hidden");
      }
    }

    es.onmessage = function (ev) {
      var job = JSON.parse(ev.data || "{}");
      if (job.status === "done" || job.status === "error" || job.status === "cancelled") {
        finalize(job);
        return;
      }
      if (job.active_rec_key) {
        updateStudyRowStatusPillProgress(
          job.active_rec_key,
          job.active_stage,
          job.active_step_progress,
          job.active_completed_aw,
          job.active_n_aw
        );
      }
      if (typeof job.matrix_rev === "number" && job.matrix_rev !== lastRev) {
        lastRev = job.matrix_rev;
        fetchStudyResult({ matrixOnly: true });
      }
    };
    es.onerror = function () {
      if (finished) return;
      pollStudyJobOnError(jobId, es, pollState, finalize);
    };
  }

  /** Build a deterministic signature for one QC Matrix row so untouched rows skip DOM churn. */
  function buildStudyMatrixRowSig(r) {
    var awSig = (r.awakenings_qc || []).map(function (aw) {
      return [aw.awakening_num, aw.flagged ? 1 : 0, aw.n_clean, aw.n_total, aw.clean_pct, aw.flag_reason || ""].join(":");
    }).join(",");
    var op = state.openingDrilldown;
    var openingSig = op
      ? (op.recKey === r.recording_key ? ("open:" + (op.segIdx != null ? op.segIdx : "row")) : "busy")
      : "";
    return [
      r.status || "",
      r.processing_stage || "",
      r.tst_min != null ? r.tst_min : "",
      r.se_pct != null ? r.se_pct : "",
      r.overall_clean_pct != null ? r.overall_clean_pct : "",
      r.n_awakenings || 0,
      r.completed_awakenings || 0,
      r.n_flagged || 0,
      r.has_overrides ? 1 : 0,
      r.overrides_applied || "",
      r.error_msg || "",
      awSig,
      openingSig
    ].join("|");
  }

  /** Update one existing QC Matrix `<tr>` in place, keeping processing spinners smooth. */
  function patchStudyMatrixRow(tr, r) {
    var isProcessing = r.status === "processing";
    var isPending = r.status === "pending";
    var op = state.openingDrilldown;
    var isOpeningRow = Boolean(op && op.recKey === r.recording_key);
    var openingSegIdx = isOpeningRow ? op.segIdx : null;
    var canDrilldown = !isProcessing && !isPending && !op;

    tr.className = canDrilldown ? "is-clickable" : "";
    if (r.status === "error") tr.classList.add("qc-row-error");
    else if (r.status === "flagged") tr.classList.add("qc-row-flagged");
    else if (isProcessing || isOpeningRow) tr.classList.add("qc-row-processing");
    if (isOpeningRow) tr.setAttribute("aria-busy", "true");
    else tr.removeAttribute("aria-busy");
    tr.onclick = canDrilldown ? function () { enterStudyDrilldown(r.recording_key, null); } : null;

    var tdRec = tr.children[0];
    var tdPn = tr.children[1];
    var tdWn = tr.children[2];
    var tdClean = tr.children[3];
    var tdChips = tr.children[4];
    var tdOv = tr.children[5];
    var tdStatus = tr.children[6];

    if (isOpeningRow && openingSegIdx == null) {
      tdRec.innerHTML = "<span class='qc-rec-loading-wrap'><span class='qc-inline-spinner' aria-hidden='true'></span><strong>" + escHtml(r.label || r.recording_key) + "</strong></span>";
    } else {
      tdRec.innerHTML = "<strong>" + escHtml(r.label || r.recording_key) + "</strong>";
    }
    tdPn.textContent = (r.participant || "—") + " · " + (r.night || "—");

    var tst = r.tst_min != null ? (Number(r.tst_min).toFixed(1) + " min") : "—";
    var se = r.se_pct != null ? (Number(r.se_pct).toFixed(1) + "%") : "—";
    tdWn.textContent = tst + " · " + se;

    tdClean.innerHTML = r.overall_clean_pct != null
      ? ("<strong>" + Number(r.overall_clean_pct).toFixed(1) + "%</strong>")
      : "—";

    var chipsWrap = tdChips.firstElementChild;
    if (!chipsWrap || !chipsWrap.classList.contains("qc-chips-wrap")) {
      chipsWrap = document.createElement("div");
      chipsWrap.className = "qc-chips-wrap";
      tdChips.innerHTML = "";
      tdChips.appendChild(chipsWrap);
    }
    var awList = r.awakenings_qc || [];
    var totalAw = Number(r.n_awakenings || 0);
    var procStage = String(r.processing_stage || "");
    var isPreAwakening = isProcessing && awList.length === 0 && (
      procStage === "" ||
      procStage === "loading" ||
      procStage === "preprocessing" ||
      procStage === "recalculating" ||
      totalAw === 0
    );

    if (isPreAwakening) {
      var spinnerLabel = procStage === "preprocessing"
        ? "Preprocessing"
        : (procStage === "recalculating" ? "Recalculating" : "Loading");
      var existingSpinner = (
        chipsWrap.children.length === 1 &&
        chipsWrap.firstElementChild.classList.contains("qc-chips-spinner")
      ) ? chipsWrap.firstElementChild : null;
      if (existingSpinner) {
        existingSpinner.setAttribute("aria-label", spinnerLabel);
      } else {
        chipsWrap.innerHTML = "";
        var bareWrap = document.createElement("span");
        bareWrap.className = "qc-chips-spinner";
        bareWrap.setAttribute("role", "status");
        bareWrap.setAttribute("aria-label", spinnerLabel);
        var bareSp = document.createElement("span");
        bareSp.className = "qc-inline-spinner";
        bareSp.setAttribute("aria-hidden", "true");
        bareWrap.appendChild(bareSp);
        chipsWrap.appendChild(bareWrap);
      }
    } else {
      chipsWrap.innerHTML = "";
      awList.forEach(function (aw) {
        var btn = document.createElement("button");
        btn.type = "button";
        var isOpeningChip = Boolean(isOpeningRow && openingSegIdx != null && Number(aw.index) === Number(openingSegIdx));
        if (isOpeningChip) {
          btn.className = "qc-chip is-loading";
          btn.disabled = true;
          btn.setAttribute("aria-busy", "true");
          btn.title = "Opening A#" + aw.awakening_num + " in Single Recording…";
          var spEl = document.createElement("span");
          spEl.className = "qc-inline-spinner";
          spEl.setAttribute("aria-hidden", "true");
          var txtEl = document.createElement("span");
          txtEl.textContent = "A#" + aw.awakening_num;
          btn.appendChild(spEl);
          btn.appendChild(txtEl);
        } else {
          btn.className = "qc-chip " + (aw.flagged ? "is-flagged" : "is-ok");
          btn.textContent = "A#" + aw.awakening_num;
          btn.title = "A#" + aw.awakening_num + ": " + aw.clean_pct + "% clean (" +
            aw.n_clean + "/" + aw.n_total + " epochs)" +
            (aw.flagged && aw.flag_reason ? (" — " + aw.flag_reason) : "") +
            (canDrilldown ? " — Click to inspect" : (op ? " — Loading Single Recording..." : " — Processing..."));
          if (canDrilldown) {
            btn.onclick = function (ev) {
              ev.stopPropagation();
              enterStudyDrilldown(r.recording_key, aw.index);
            };
          } else {
            btn.disabled = true;
          }
        }
        chipsWrap.appendChild(btn);
      });

      if (isProcessing) {
        var loadChip = document.createElement("span");
        loadChip.className = "qc-chip is-loading";
        var chipSp = document.createElement("span");
        chipSp.className = "qc-inline-spinner";
        chipSp.setAttribute("aria-hidden", "true");
        var chipTxt = document.createElement("span");
        if (totalAw > 0 && awList.length < totalAw) {
          chipTxt.textContent = "A#" + (awList.length + 1);
        } else {
          chipTxt.textContent = "Finalizing…";
        }
        loadChip.appendChild(chipSp);
        loadChip.appendChild(chipTxt);
        chipsWrap.appendChild(loadChip);
      } else if (!awList.length) {
        chipsWrap.innerHTML = PA.mutedDashHtml();
      }
    }

    tdOv.innerHTML = r.has_overrides
      ? ("<span class='meta-pill is-sky'>" + escHtml(r.overrides_applied) + "</span>")
      : PA.mutedDashHtml();

    if (isProcessing || isOpeningRow) {
      var totalAwStatus = Number(r.n_awakenings || 0);
      var statusLabel = formatStudyStatusLabel(r.processing_stage, awList.length, totalAwStatus, isOpeningRow, openingSegIdx);
      var existingPill = tdStatus.firstElementChild;
      if (!existingPill || !existingPill.classList.contains("study-status-pill") || !existingPill.classList.contains("is-processing")) {
        existingPill = document.createElement("span");
        existingPill.className = "study-status-pill is-processing";
        tdStatus.innerHTML = "";
        tdStatus.appendChild(existingPill);
      }
      applyStatusPillProgress(
        existingPill,
        r.processing_stage,
        r.step_progress,
        statusLabel,
        { isOpening: isOpeningRow }
      );
    } else {
      var stClass = r.status === "ok" ? "is-ok" : (r.status === "error" ? "is-error" : (r.status === "flagged" ? "is-flagged" : "is-pending"));
      var stLabel = r.status === "ok"
        ? "Clean"
        : (r.status === "error"
          ? ("Error: " + (r.error_msg || "Failed"))
          : (r.status === "flagged"
            ? (r.n_flagged + " Flagged")
            : "Pending"));
      var pill = document.createElement("span");
      pill.className = "study-status-pill " + stClass;
      pill.textContent = stLabel;
      if (r.error_msg) pill.title = r.error_msg;
      tdStatus.innerHTML = "";
      tdStatus.appendChild(pill);
    }
  }

  /** Render the per-recording QC Matrix table progressively while preserving scroll position. */
  function renderStudyMatrix(res) {
    var card = $("study_matrix_card");
    if (!card || !res || !res.rows || !res.rows.length) {
      if (card) card.classList.add("hidden");
      return;
    }
    card.classList.toggle("hidden", (state.studySubtab || "qc") !== "qc");

    var sc = res.summary_counts || {};
    $("study_matrix_summary_pills").innerHTML =
      "<span class='meta-pill'><strong>Total:</strong> " + (sc.total || 0) + "</span>" +
      "<span class='meta-pill is-sage'><strong>Clean:</strong> " + (sc.ok || 0) + "</span>" +
      "<span class='meta-pill " + ((sc.flagged || 0) > 0 ? "is-coral" : "") + "'><strong>Flagged QC:</strong> " + (sc.flagged || 0) + "</span>" +
      "<span class='meta-pill " + ((sc.error || 0) > 0 ? "is-coral" : "") + "'><strong>Errors:</strong> " + (sc.error || 0) + "</span>" +
      "<span class='meta-pill is-sky'><strong>Overrides:</strong> " + (sc.with_overrides || 0) + "</span>";

    var filter = state.studyMatrixFilter || "all";
    var rows = res.rows.filter(function (row) {
      if (filter === "flagged") {
        return row.status === "flagged" || row.status === "error" || row.status === "processing";
      }
      return true;
    });

    var wrap = $("study_matrix_wrap");
    if (!wrap) return;
    var scrollBox = wrap.querySelector(".data-table-wrap");
    var tbody = scrollBox ? scrollBox.querySelector("tbody") : null;
    if (!scrollBox || !tbody) {
      wrap.innerHTML = "";
      scrollBox = document.createElement("div");
      scrollBox.className = "data-table-wrap";
      scrollBox.addEventListener("scroll", function () {
        if (scrollBox.offsetParent !== null) {
          state.studyMatrixScrollTop = scrollBox.scrollTop;
          state.studyMatrixScrollLeft = scrollBox.scrollLeft;
        }
      }, { passive: true });
      var table = document.createElement("table");
      table.className = "onera-table";
      table.innerHTML =
        "<thead><tr>" +
        "<th>Recording</th>" +
        "<th>Participant / Night</th>" +
        "<th>Whole-Night (TST · SE%)</th>" +
        "<th>Overall Clean %</th>" +
        "<th>Awakenings QC</th>" +
        "<th>Overrides</th>" +
        "<th>Status</th>" +
        "</tr></thead><tbody></tbody>";
      tbody = table.querySelector("tbody");
      scrollBox.appendChild(table);
      wrap.appendChild(scrollBox);
    }

    var isVisible = scrollBox.offsetParent !== null;
    var savedTop = isVisible ? scrollBox.scrollTop : (state.studyMatrixScrollTop || 0);
    var savedLeft = isVisible ? scrollBox.scrollLeft : (state.studyMatrixScrollLeft || 0);

    var existingByKey = {};
    var wantedKeys = {};
    rows.forEach(function (r) { wantedKeys[r.recording_key] = true; });
    Array.prototype.slice.call(tbody.children).forEach(function (tr) {
      var rk = tr.dataset.recKey;
      if (rk && wantedKeys[rk]) {
        existingByKey[rk] = tr;
      } else {
        tbody.removeChild(tr);
      }
    });

    rows.forEach(function (r, idx) {
      var tr = existingByKey[r.recording_key];
      if (!tr) {
        tr = document.createElement("tr");
        tr.dataset.recKey = r.recording_key;
        for (var c = 0; c < 7; c++) tr.appendChild(document.createElement("td"));
      }
      var rowSig = buildStudyMatrixRowSig(r);
      if (tr.dataset.rowSig !== rowSig) {
        patchStudyMatrixRow(tr, r);
        tr.dataset.rowSig = rowSig;
      } else if (r.status === "processing") {
        var procPill = tr.querySelector(".study-status-pill.is-processing");
        if (procPill) {
          var stLbl = formatStudyStatusLabel(r.processing_stage, (r.awakenings_qc || []).length, Number(r.n_awakenings || 0), false, null);
          applyStatusPillProgress(procPill, r.processing_stage, r.step_progress, stLbl, { isOpening: false });
        }
      }
      if (tbody.children[idx] !== tr) {
        tbody.insertBefore(tr, tbody.children[idx] || null);
      }
    });

    if (isVisible) {
      scrollBox.scrollTop = savedTop;
      scrollBox.scrollLeft = savedLeft;
      state.studyMatrixScrollTop = savedTop;
      state.studyMatrixScrollLeft = savedLeft;
    }
  }

  /** Collect checked combined study sheet keys from the export selector checkboxes. */
  function getSelectedStudySheets() {
    var out = [];
    document.querySelectorAll(".study-sheet-chk").forEach(function (c) {
      if (c.checked) out.push(c.value);
    });
    return out;
  }

  /** Keep study export filename suffix (`_Master` vs `_Wide`) and extension synced to format. */
  function syncStudyExportFilenameExtension() {
    var fmtEl = $("study_export_format_select");
    var fnEl = $("study_export_filename_input");
    if ($("study_export_wide_scope_wrap") && fmtEl) {
      $("study_export_wide_scope_wrap").classList.toggle("hidden", fmtEl.value !== "xlsx_wide");
    }
    if (!fmtEl || !fnEl) return;
    var val = (fnEl.value || "onera_study_master").trim();
    var dot = val.lastIndexOf(".");
    var stem = dot > 0 ? val.slice(0, dot) : val;
    if (fmtEl.value === "xlsx_wide") {
      stem = stem.replace(/_Master$/i, "_Wide");
    } else {
      stem = stem.replace(/_Wide$/i, "_Master");
    }
    var targetExt = "xlsx";
    if (fmtEl.value === "csv") {
      targetExt = getSelectedStudySheets().length > 1 ? "zip" : "csv";
    }
    fnEl.value = stem + "." + targetExt;
  }

  /** Render Batch Export sheet preview tabs and paginated table preview. */
  function renderStudyExport(res) {
    var card = $("study_export_card");
    if (!card || !res || !res.rows || !res.rows.length) {
      if (card) card.classList.add("hidden");
      return;
    }
    card.classList.toggle("hidden", (state.studySubtab || "qc") !== "export");

    if (res.default_dir && $("study_export_dir_input") && !$("study_export_dir_input").value.trim()) {
      $("study_export_dir_input").value = res.default_dir;
    }
    if (res.default_filename && $("study_export_filename_input") && !$("study_export_filename_input").value.trim()) {
      $("study_export_filename_input").value = res.default_filename;
    }
    if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();

    var sheets = res.sheets || [];
    var tabsEl = $("study_sheet_tabs");
    var wrapEl = $("study_sheet_preview_wrap");
    if (!sheets.length) {
      tabsEl.classList.add("hidden");
      wrapEl.innerHTML = "<p class='hint-line'>Run batch analysis to populate preview sheets.</p>";
      return;
    }

    if (!state.studyActiveSheetKey || !sheets.some(function (s) { return s.key === state.studyActiveSheetKey; })) {
      state.studyActiveSheetKey = sheets[0].key;
    }

    tabsEl.classList.remove("hidden");
    tabsEl.innerHTML = "";
    sheets.forEach(function (sh) {
      var isUncomputed = sh.computed === false;
      var b = document.createElement("button");
      b.type = "button";
      b.className = "sheet-tab-btn" + (sh.key === state.studyActiveSheetKey ? " is-active" : "") + (isUncomputed ? " is-uncomputed" : "");
      b.textContent = isUncomputed ? (sh.label + " (on export)") : (sh.label + " (" + sh.n_rows + ")");
      b.onclick = function () {
        state.studyActiveSheetKey = sh.key;
        renderStudyExport(state.studyResult);
      };
      tabsEl.appendChild(b);
    });

    var activeSh = sheets.find(function (s) { return s.key === state.studyActiveSheetKey; }) || sheets[0];
    if (activeSh.computed === false) {
      wrapEl.innerHTML = "<p class='hint-line'>This analysis is computed on demand when checked and exported, then cached for instant reuse.</p>";
    } else {
      PA.renderDataTable(wrapEl, activeSh.table, { paginate: true, pageSize: 25 });
    }
  }

  /** Clean up export progress UI and SSE connection after export completion, error, or cancellation. */
  function finishStudyExportProgressUI() {
    if (state.activeStudyExportES) {
      try { state.activeStudyExportES.close(); } catch (e) {}
      state.activeStudyExportES = null;
    }
    state.startingStudyExport = false;
    state.studyExportStopRequested = false;
    if ($("study_export_progress_card")) $("study_export_progress_card").classList.add("hidden");
    setProgressEta("study_export_progress_eta", null, "");
    if ($("study_export_cancel_btn")) {
      $("study_export_cancel_btn").disabled = false;
      $("study_export_cancel_btn").textContent = "Stop";
    }
    syncStudyExportGuardUI();
  }

  /** Stream `/api/study/export/progress/{jobId}` SSE updates and finalize save or download. */
  function subscribeStudyExportProgress(jobId, mode, fallbackName) {
    var es = new EventSource("/api/study/export/progress/" + encodeURIComponent(jobId));
    state.activeStudyExportES = es;
    state.startingStudyExport = false;
    var pollState = { inFlight: false, lastAt: 0 };
    var finished = false;
    syncStudyExportGuardUI();

    function handleExportTerminal(job) {
      if (finished) return;
      finished = true;
      finishStudyExportProgressUI();
      fetchStudyResult();
      var st = $("study_export_save_callout");
      if (job.status === "cancelled") {
        if (st) {
          st.className = "onera-callout is-warn";
          st.textContent = "⏹ Export stopped cleanly. No file was written.";
          st.classList.remove("hidden");
        }
        return;
      }
      if (job.status === "error" || job.status === "unknown") {
        if (st) {
          st.className = "onera-callout is-danger";
          st.textContent = "❌ Export failed: " + (job.error || "Unknown error");
          st.classList.remove("hidden");
        }
        return;
      }
      var res = job.export_result || {};
      if (mode === "save") {
        if (st) {
          st.className = "onera-callout is-success";
          st.textContent = "✅ Saved " + (res.n_rows || 0) + " total rows across selected sheets to: " + (res.target_path || res.filename || "");
          st.classList.remove("hidden");
        }
      } else {
        fetch("/api/study/export/artifact/" + encodeURIComponent(jobId))
          .then(function (resp) {
            if (!resp.ok) {
              return resp.json().catch(function () { return {}; }).then(function (d) {
                throw new Error((d && d.detail) || ("Download failed (" + resp.status + ")"));
              });
            }
            var cd = resp.headers.get("Content-Disposition") || "";
            var m = cd.match(/filename="([^"]+)"/);
            var fname = m ? m[1] : (res.filename || fallbackName || "onera_study_export");
            return resp.blob().then(function (blob) {
              C.downloadBlob(blob, fname);
              if (st) {
                st.className = "onera-callout is-success";
                st.textContent = "✅ Downloaded " + (res.n_rows || 0) + " total rows across selected sheets (" + fname + ").";
                st.classList.remove("hidden");
              }
            });
          })
          .catch(function (err) {
            if (st) {
              st.className = "onera-callout is-danger";
              st.textContent = "❌ Export download failed: " + err.message;
              st.classList.remove("hidden");
            }
          });
      }
    }

    es.onmessage = function (ev) {
      var job = JSON.parse(ev.data || "{}");
      if ($("study_export_progress_pct")) $("study_export_progress_pct").textContent = (job.pct || 0) + "%";
      if ($("study_export_progress_fill")) $("study_export_progress_fill").style.width = (job.pct || 0) + "%";
      if (state.studyExportStopRequested) {
        if ($("study_export_progress_subtitle")) {
          $("study_export_progress_subtitle").textContent = job.subtitle || "Stopping export cleanly...";
        }
        setProgressEta("study_export_progress_eta", null, "");
      } else {
        if (job.subtitle && $("study_export_progress_subtitle")) {
          $("study_export_progress_subtitle").textContent = job.subtitle;
        }
        setProgressEta("study_export_progress_eta", job.eta_sec, job.eta_mode);
      }

      if (job.status === "done" || job.status === "cancelled" || job.status === "error") {
        handleExportTerminal(job);
      }
    };

    es.onerror = function () {
      if (finished) return;
      pollStudyJobOnError(jobId, es, pollState, handleExportTerminal);
    };
  }

  /** Start Phase 2 on-demand export job for selected sheets (`"save"` or `"download"`). */
  function startStudyExport(mode) {
    if (isStudyBusyForExport()) return;
    var sheets = getSelectedStudySheets();
    var st = $("study_export_save_callout");
    if (!sheets.length) {
      if (st) {
        st.className = "onera-callout is-warn";
        st.textContent = "Select at least one sheet to export.";
        st.classList.remove("hidden");
      }
      return;
    }
    var fmt = ($("study_export_format_select") && $("study_export_format_select").value) || "xlsx";
    var fname = ($("study_export_filename_input") && $("study_export_filename_input").value) || "onera_study_master.xlsx";
    var payload = {
      mode: mode === "download" ? "download" : "save",
      fmt: fmt,
      save_dir: ($("study_export_dir_input") && $("study_export_dir_input").value) || ".",
      filename: fname,
      sheets: sheets,
      wide_scope: state.studyExportWideScope || "summary"
    };

    var launchStudyExportJob = function () {
      if (state.activeStudyExportES) {
        try { state.activeStudyExportES.close(); } catch (e) {}
        state.activeStudyExportES = null;
      }
      state.startingStudyExport = true;
      state.studyExportStopRequested = false;
      syncStudyExportGuardUI();
      if (st) st.classList.add("hidden");
      if ($("study_export_progress_card")) $("study_export_progress_card").classList.remove("hidden");
      if ($("study_export_progress_title")) {
        $("study_export_progress_title").textContent = payload.mode === "download"
          ? "Computing & Preparing Download..."
          : "Computing & Saving Export...";
      }
      if ($("study_export_progress_pct")) $("study_export_progress_pct").textContent = "2%";
      if ($("study_export_progress_fill")) $("study_export_progress_fill").style.width = "2%";
      setProgressEta("study_export_progress_eta", null, "estimating");
      if ($("study_export_progress_subtitle")) {
        $("study_export_progress_subtitle").textContent = "Starting on-demand computation for selected sheets...";
      }
      if ($("study_export_cancel_btn")) {
        $("study_export_cancel_btn").disabled = false;
        $("study_export_cancel_btn").textContent = "Stop";
      }

      apiJson("/api/study/export/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (res) {
        subscribeStudyExportProgress(res.job_id, payload.mode, fname);
      }).catch(function (err) {
        finishStudyExportProgressUI();
        if (st) {
          st.className = "onera-callout is-danger";
          st.textContent = "❌ Could not start export: " + err.message;
          st.classList.remove("hidden");
        }
      });
    };

    if (payload.mode === "save") {
      var saveBtn = $("study_export_save_btn");
      state.checkingStudyExport = true;
      if (st) st.classList.add("hidden");
      PA.setButtonBusy(saveBtn, true, "Checking…");
      syncStudyExportGuardUI();
      apiJson("/api/study/export/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fmt: payload.fmt,
          save_dir: payload.save_dir,
          filename: payload.filename,
          sheets: payload.sheets,
          wide_scope: payload.wide_scope
        })
      }).then(function (checkRes) {
        state.checkingStudyExport = false;
        PA.setButtonBusy(saveBtn, false);
        syncStudyExportGuardUI();
        if (!checkRes.writable) {
          if (st) {
            st.className = "onera-callout is-danger";
            st.textContent = "❌ Cannot save: " + (checkRes.write_error || "Output folder is not writable.");
            st.classList.remove("hidden");
          }
          return null;
        }
        if (checkRes.needs_confirmation) {
          return C.confirmExportSafety(checkRes).then(function (choice) {
            if (choice === "cancel") return null;
            if (choice === "subfolder" && checkRes.safe_subfolder) {
              payload.save_dir = checkRes.safe_subfolder;
              if ($("study_export_dir_input")) $("study_export_dir_input").value = checkRes.safe_subfolder;
              if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
            }
            return true;
          });
        }
        return true;
      }).then(function (proceed) {
        if (proceed) launchStudyExportJob();
      }).catch(function (err) {
        state.checkingStudyExport = false;
        PA.setButtonBusy(saveBtn, false);
        syncStudyExportGuardUI();
        if (st) {
          st.className = "onera-callout is-danger";
          st.textContent = "❌ Pre-flight export check failed: " + err.message;
          st.classList.remove("hidden");
        }
      });
      return;
    }

    launchStudyExportJob();
  }

  /** Request cooperative cancellation for an active Batch Study export job. */
  function cancelStudyExport() {
    state.studyExportStopRequested = true;
    setProgressEta("study_export_progress_eta", null, "");
    if ($("study_export_cancel_btn")) {
      $("study_export_cancel_btn").disabled = true;
      $("study_export_cancel_btn").textContent = "Stopping...";
    }
    if ($("study_export_progress_subtitle")) {
      $("study_export_progress_subtitle").textContent = "Stopping export cleanly...";
    }
    apiJson("/api/study/export/cancel", { method: "POST" }).catch(function () {});
  }

  /** Download the combined study workbook (`xlsx`, `xlsx_wide`, or `csv`/`zip`). */
  function downloadStudyFile() {
    startStudyExport("download");
  }

  /** Save the combined study workbook directly to the configured destination directory on disk. */
  function saveStudyFile() {
    startStudyExport("save");
  }

  /** Switch temporarily to Single-Recording view on `recKey` to tune per-recording overrides. */
  function enterStudyDrilldown(recKey, segIdx) {
    if (state.enteringDrilldown || state.openingDrilldown || state.activeStudyExportES) return;
    state.enteringDrilldown = true;
    state.openingDrilldown = {
      recKey: recKey,
      segIdx: segIdx != null ? Number(segIdx) : null
    };
    if (document.body) document.body.style.cursor = "progress";
    var matrixWrap = $("study_matrix_wrap");
    if (matrixWrap) matrixWrap.classList.add("is-drilldown-loading");
    if (state.studyResult) renderStudyMatrix(state.studyResult);

    var scrollBox = matrixWrap ? matrixWrap.querySelector(".data-table-wrap") : null;
    state.studyMatrixReturnScroll = {
      top: scrollBox ? scrollBox.scrollTop : (state.studyMatrixScrollTop || 0),
      left: scrollBox ? scrollBox.scrollLeft : (state.studyMatrixScrollLeft || 0),
      winY: window.scrollY || window.pageYOffset || 0
    };
    state.drilldownOpenArtifacts = segIdx != null;
    state.drilldownPrepReady = false;
    state.drilldownWasReset = false;
    state.drilldownBaseline = null;

    (state.drilldownExitPromise || Promise.resolve()).then(function () {
      return apiJson("/api/study/drilldown/enter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recording_key: recKey,
          segment_idx: segIdx != null ? Number(segIdx) : null
        })
      });
    }).then(function (res) {
      // Clear any previously opened/pinned Zone B modules so drill-down lands directly on Step 3 without hidden DSP fetches.
      state.activeModule = null;
      state.pinnedModules.clear();
      state.viewScope = "single";
      if ($("nav_scope_seg")) PA.setSegmentedValue($("nav_scope_seg"), "single");

      state.drilldownRecKey = res.recording_key;
      state.drilldownRecLabel = res.recording_label || res.recording_key;
      state.drilldownGlobalArtifacts = res.global_artifact_config || null;
      state.activeSegmentIdx = res.target_segment_idx || 0;
      switchAppMode("single", true);
      PA.setPipelineCollapsed(false);
      if (res.overview) PA.renderOverview(res.overview);
      state.drilldownBaseline = Object.assign({}, res.drilldown_baseline || {}, readDrilldownZoneASettings());
      updateDrilldownBanner();

      if (res.preprocess_result) {
        PA.renderPreprocessResult(res.preprocess_result, true);
      } else if (res.job_id) {
        PA.subscribePreprocessProgress(res.job_id);
      } else {
        PA.hidePostPreprocessSections();
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    }).catch(function (err) {
      var c = $("study_run_callout");
      c.className = "onera-callout is-danger";
      c.textContent = "❌ Could not open recording drill-down: " + err.message;
      c.classList.remove("hidden");
    }).finally(function () {
      state.enteringDrilldown = false;
      state.openingDrilldown = null;
      if (document.body) document.body.style.cursor = "";
      if (matrixWrap) matrixWrap.classList.remove("is-drilldown-loading");
      if (state.studyResult) renderStudyMatrix(state.studyResult);
    });
  }

  /** Persist drill-down UI overrides, return immediately to Batch, and recalculate in background. */
  function commitStudyDrilldown() {
    if (state.committingDrilldown || !state.drilldownRecKey) return;

    clearTimeout(state.artEvalTimer);
    clearTimeout(state.remTimer);
    clearTimeout(state.physTimer);
    var hadPendingTarget = Boolean(state.targetTimer);
    clearTimeout(state.targetTimer);
    state.targetTimer = null;

    var changed = hadPendingTarget || hasDrilldownChanges();
    var hasCachedStudy = Boolean(state.studyResult && state.studyResult.rows && state.studyResult.rows.length);

    if (state.activePreprocessES) {
      try { state.activePreprocessES.close(); } catch (e) {}
      state.activePreprocessES = null;
    }
    if ($("prep_progress_card")) $("prep_progress_card").classList.add("hidden");
    if ($("run_preprocess_btn")) $("run_preprocess_btn").disabled = false;

    if (!changed && hasCachedStudy) {
      var fastPayload = buildDrilldownCommitPayload(true);
      state.drilldownRecKey = null;
      state.drilldownRecLabel = "";
      state.drilldownOpenArtifacts = false;
      state.drilldownBaseline = null;
      state.drilldownGlobalArtifacts = null;
      state.drilldownPrepReady = false;
      state.drilldownWasReset = false;
      state.needsSingleRefreshFromGlobal = true;
      switchAppMode("batch", true);
      restoreStudyMatrixScroll(true);

      var exitReq = apiJson("/api/study/drilldown/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fastPayload)
      }).then(function (res) {
        if (res && !res.unchanged && res.rows) {
          state.studyResult = res;
          renderStudyMatrix(res);
          renderStudyExport(res);
          syncStudySubTabs();
        }
      }).catch(function () {}).finally(function () {
        if (state.drilldownExitPromise === exitReq) state.drilldownExitPromise = null;
      });
      state.drilldownExitPromise = exitReq;
      return;
    }

    var recKey = state.drilldownRecKey;
    var uiState = buildDrilldownCommitPayload(false);
    uiState.background = true;

    var targetPayload = hadPendingTarget ? (function () {
      var z = readDrilldownZoneASettings();
      return {
        awake_marker: z.awake_marker,
        window_min: z.window_min,
        event_markers: z.event_markers,
        fs: z.fs,
        hypno_markers: widgets.hypnoMarkersMs ? widgets.hypnoMarkersMs.getSelected() : null,
        snap_to_wake: z.snap_to_wake,
        snap_wake_tol_sec: z.snap_wake_tol_sec
      };
    })() : null;

    // Optimistically mark the participant row as processing before returning to Batch Export.
    state.reprocessingRecKeys[recKey] = { jobId: null, es: null };
    if (state.studyResult && Array.isArray(state.studyResult.rows)) {
      state.studyResult.rows.forEach(function (row) {
        if (row.recording_key === recKey) {
          row.status = "processing";
          row.processing_stage = "recalculating";
          row.awakenings_qc = [];
          row.completed_awakenings = 0;
          row.overall_clean_pct = null;
          row.n_flagged = 0;
        }
      });
    }

    state.drilldownRecKey = null;
    state.drilldownRecLabel = "";
    state.drilldownOpenArtifacts = false;
    state.drilldownBaseline = null;
    state.drilldownGlobalArtifacts = null;
    state.drilldownPrepReady = false;
    state.drilldownWasReset = false;
    state.needsSingleRefreshFromGlobal = true;

    switchAppMode("batch", true);
    if (state.studyResult) renderStudyMatrix(state.studyResult);
    syncStudySubTabs();
    restoreStudyMatrixScroll(true);
    syncStudyExportGuardUI();

    var flushTargetPromise = targetPayload
      ? apiJson("/api/target/update", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(targetPayload)
        }).catch(function () {})
      : Promise.resolve();

    var bgCommitReq = flushTargetPromise.then(function () {
      return apiJson("/api/study/drilldown/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(uiState)
      });
    }).then(function (res) {
      if (!res || res.unchanged) {
        var curE = state.reprocessingRecKeys[recKey];
        if (curE && !curE.jobId) delete state.reprocessingRecKeys[recKey];
        syncStudyExportGuardUI();
        fetchStudyResult();
        return;
      }
      if (res.rows) {
        if (state.studyResult && state.studyResult.sheets && res.sheets == null) {
          res.sheets = state.studyResult.sheets;
        }
        state.studyResult = res;
        renderStudyMatrix(res);
        syncStudySubTabs();
      }
      if (res.background && res.reprocess_job_id) {
        subscribeStudyReprocessProgress(recKey, res.reprocess_job_id);
      } else {
        var curE2 = state.reprocessingRecKeys[recKey];
        if (curE2 && !curE2.jobId) delete state.reprocessingRecKeys[recKey];
        syncStudyExportGuardUI();
        if (res.rows) renderStudyExport(res);
      }
      loadStudyCatalog({ skipResultFetch: true });
    }).catch(function (err) {
      var curErr = state.reprocessingRecKeys[recKey];
      if (curErr && !curErr.jobId) delete state.reprocessingRecKeys[recKey];
      syncStudyExportGuardUI();
      fetchStudyResult();
      if ($("study_run_callout")) {
        $("study_run_callout").className = "onera-callout is-danger";
        $("study_run_callout").textContent = "❌ Failed to commit overrides back to Batch Export: " + err.message;
        $("study_run_callout").classList.remove("hidden");
      }
    }).finally(function () {
      if (state.drilldownExitPromise === bgCommitReq) state.drilldownExitPromise = null;
    });
    state.drilldownExitPromise = bgCommitReq;
  }

  /** Discard per-recording overrides and restore global Batch pipeline settings in drill-down. */
  function resetStudyDrilldown() {
    if (!state.drilldownRecKey) return;
    state.drilldownWasReset = true;
    state.drilldownPrepReady = false;
    apiJson("/api/study/drilldown/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recording_key: state.drilldownRecKey })
    }).then(function (res) {
      state.drilldownOpenArtifacts = true;
      state.drilldownGlobalArtifacts = res.global_artifact_config || state.drilldownGlobalArtifacts || null;
      state.activeSegmentIdx = res.target_segment_idx || 0;
      PA.setPipelineCollapsed(false);
      if (res.overview) PA.renderOverview(res.overview);
      updateDrilldownBanner();
      if (res.preprocess_result) {
        PA.renderPreprocessResult(res.preprocess_result, true);
      } else if (res.job_id) {
        PA.subscribePreprocessProgress(res.job_id);
      } else {
        PA.hidePostPreprocessSections();
      }
    }).catch(function (err) {
      alert("Failed to reset recording to Global settings: " + err.message);
    });
  }

  /** Wire all Batch Study, QC Matrix, Group Figures Studio, Export, and Drill-Down DOM controls. */
  function bindStudyControls() {
    // Batch Export & Drill-Down
    PA.wireSegmentedControl($("app_mode_seg"), function (val) {
      switchAppMode(val, false);
    });
    if ($("drilldown_reset_btn")) $("drilldown_reset_btn").onclick = resetStudyDrilldown;
    if ($("drilldown_back_btn")) $("drilldown_back_btn").onclick = commitStudyDrilldown;
    if ($("single_recording_view")) {
      $("single_recording_view").addEventListener("input", function () {
        if (state.drilldownRecKey) syncDrilldownActionButtons();
      });
      $("single_recording_view").addEventListener("change", function () {
        if (state.drilldownRecKey) syncDrilldownActionButtons();
      });
    }
    if ($("study_scan_dirs_btn")) {
      $("study_scan_dirs_btn").onclick = function () { scanStudyDirectories({ force: true }); };
    }
    if ($("study_stop_scan_btn")) {
      $("study_stop_scan_btn").onclick = function () { PA.cancelActiveScan(); };
    }
    ["study_data_dir_input", "study_markers_dir_input"].forEach(function (id) {
      if ($(id)) {
        $(id).addEventListener("input", function () {
          if (PA.syncFolderInputsFrom) PA.syncFolderInputsFrom("batch");
          if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
          syncStudySelectedPill();
        });
        $(id).addEventListener("change", function () {
          if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
        });
        $(id).addEventListener("keydown", function (e) {
          if (e.key === "Enter") scanStudyDirectories({ force: true });
        });
      }
    });
    ["study_qc_pct_input", "study_qc_ep_input"].forEach(function (id) {
      if ($(id)) {
        $(id).addEventListener("input", syncStudySelectedPill);
        $(id).addEventListener("change", syncStudySelectedPill);
      }
    });
    if ($("study_search_input")) $("study_search_input").oninput = renderStudyChecklist;
    if ($("study_select_all_btn")) {
      $("study_select_all_btn").onclick = function () {
        var q = ($("study_search_input") && $("study_search_input").value || "").trim().toLowerCase();
        var recs = (state.studyCatalog && state.studyCatalog.recordings) || [];
        recs.forEach(function (r) {
          var hay = [r.label, r.recording_key, r.participant, r.night, r.raw_name || ""].join(" ").toLowerCase();
          if (!q || hay.indexOf(q) >= 0) state.studyCheckedMap[r.recording_key] = true;
        });
        renderStudyChecklist();
      };
    }
    if ($("study_deselect_all_btn")) {
      $("study_deselect_all_btn").onclick = function () {
        var q = ($("study_search_input") && $("study_search_input").value || "").trim().toLowerCase();
        var recs = (state.studyCatalog && state.studyCatalog.recordings) || [];
        recs.forEach(function (r) {
          var hay = [r.label, r.recording_key, r.participant, r.night, r.raw_name || ""].join(" ").toLowerCase();
          if (!q || hay.indexOf(q) >= 0) state.studyCheckedMap[r.recording_key] = false;
        });
        renderStudyChecklist();
      };
    }
    if ($("study_edit_global_btn")) {
      $("study_edit_global_btn").onclick = function () {
        switchAppMode("single", false);
        PA.setPipelineCollapsed(false);
        window.scrollTo({ top: 0, behavior: "smooth" });
      };
    }
    if ($("study_run_btn")) $("study_run_btn").onclick = function () { startStudyBatch(); };
    if ($("study_restart_btn")) $("study_restart_btn").onclick = function () { startStudyBatch({ resume: false }); };
    if ($("study_cancel_btn")) $("study_cancel_btn").onclick = cancelStudyBatch;
    PA.wireSegmentedControl($("study_matrix_filter_seg"), function (val) {
      state.studyMatrixFilter = val || "all";
      if (state.studyResult) renderStudyMatrix(state.studyResult);
    });
    if ($("study_exp_all_btn")) {
      $("study_exp_all_btn").onclick = function () {
        document.querySelectorAll(".study-sheet-chk").forEach(function (c) { c.checked = true; });
        syncStudyExportFilenameExtension();
      };
    }
    if ($("study_exp_core_btn")) {
      $("study_exp_core_btn").onclick = function () {
        var core = { qc: true, macro: true, stages: true, bandpower: true };
        document.querySelectorAll(".study-sheet-chk").forEach(function (c) { c.checked = Boolean(core[c.value]); });
        syncStudyExportFilenameExtension();
      };
    }
    document.querySelectorAll(".study-sheet-chk").forEach(function (c) {
      c.onchange = syncStudyExportFilenameExtension;
    });
    if ($("study_export_format_select")) $("study_export_format_select").onchange = syncStudyExportFilenameExtension;
    if ($("study_export_dir_input")) {
      $("study_export_dir_input").addEventListener("input", function () {
        if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
      });
      $("study_export_dir_input").addEventListener("change", function () {
        if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
      });
    }
    if ($("study_export_download_btn")) $("study_export_download_btn").onclick = downloadStudyFile;
    if ($("study_export_save_btn")) $("study_export_save_btn").onclick = saveStudyFile;
    if ($("study_export_cancel_btn")) $("study_export_cancel_btn").onclick = cancelStudyExport;

    // Batch Study Sub-Tabs & Group Figures Studio
    if ($("study_subtab_seg")) {
      PA.wireSegmentedControl($("study_subtab_seg"), function (val) {
        state.studySubtab = val || "qc";
        syncStudySubTabs();
      });
    }
    if ($("gf_groupby_select")) {
      $("gf_groupby_select").onchange = function () {
        state.gfGroupBy = $("gf_groupby_select").value || "event";
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_stage_filter_select")) {
      $("gf_stage_filter_select").onchange = function () {
        state.gfStageFilter = $("gf_stage_filter_select").value || "all";
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_err_seg")) {
      PA.wireSegmentedControl($("gf_err_seg"), function (val) {
        state.gfErrMode = val === "ci95" ? "ci95" : "sem";
        scheduleGroupFigures(10);
      });
    }
    if ($("gf_exclude_flagged_chk")) {
      $("gf_exclude_flagged_chk").onchange = function () {
        state.gfExcludeFlagged = Boolean($("gf_exclude_flagged_chk").checked);
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_cond_a_select")) {
      $("gf_cond_a_select").onchange = function () {
        state.gfCondA = $("gf_cond_a_select").value;
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_cond_b_select")) {
      $("gf_cond_b_select").onchange = function () {
        state.gfCondB = $("gf_cond_b_select").value;
        scheduleGroupFigures(10);
      };
    }
    document.querySelectorAll("#gf_figure_pills .gf-pill-btn").forEach(function (btn) {
      btn.onclick = function () {
        state.gfFigure = btn.dataset.fig || "psd";
        scheduleGroupFigures(10);
      };
    });
    if ($("gf_psd_roi_select")) {
      $("gf_psd_roi_select").onchange = function () {
        state.gfPsdRoi = $("gf_psd_roi_select").value || "All EEG";
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_psd_bands_chk")) {
      $("gf_psd_bands_chk").onchange = function () {
        state.gfPsdShowBands = Boolean($("gf_psd_bands_chk").checked);
        if (charts.gfPsd) charts.gfPsd.setShowBands(state.gfPsdShowBands);
      };
    }
    if ($("gf_topo_diff_chk")) {
      $("gf_topo_diff_chk").onchange = function () {
        state.gfTopoDiff = Boolean($("gf_topo_diff_chk").checked);
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_traj_metric_select")) {
      $("gf_traj_metric_select").onchange = function () {
        state.gfTrajMetric = $("gf_traj_metric_select").value || "SWA";
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_spec_cmap_select")) {
      $("gf_spec_cmap_select").onchange = function () {
        state.gfSpecCmap = $("gf_spec_cmap_select").value || "RdBu_r";
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_spec_diff_chk")) {
      $("gf_spec_diff_chk").onchange = function () {
        state.gfSpecDiff = Boolean($("gf_spec_diff_chk").checked);
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_biomarker_select")) {
      $("gf_biomarker_select").onchange = function () {
        state.gfBiomarker = $("gf_biomarker_select").value || "rem_density_per_min";
        scheduleGroupFigures(10);
      };
    }
    if ($("gf_paired_lines_chk")) {
      $("gf_paired_lines_chk").onchange = function () {
        state.gfPairedLines = Boolean($("gf_paired_lines_chk").checked);
        if (charts.gfBio) charts.gfBio.setShowPaired(state.gfPairedLines);
      };
    }
    if ($("gf_wpli_band_seg")) {
      PA.wireSegmentedControl($("gf_wpli_band_seg"), function (val) {
        state.gfWpliBand = val || "Alpha";
        scheduleGroupFigures(10);
      });
    }
    if ($("gf_wpli_diff_chk")) {
      $("gf_wpli_diff_chk").onchange = function () {
        state.gfWpliDiff = Boolean($("gf_wpli_diff_chk").checked);
        scheduleGroupFigures(10);
      };
    }
    if ($("download_gf_stats_csv_btn")) {
      $("download_gf_stats_csv_btn").onclick = function () { downloadGroupFigureStats("csv"); };
    }
    if ($("download_gf_stats_xlsx_btn")) {
      $("download_gf_stats_xlsx_btn").onclick = function () { downloadGroupFigureStats("xlsx"); };
    }
  }

  PA.updateDrilldownBanner = updateDrilldownBanner;
  PA.syncDrilldownActionButtons = syncDrilldownActionButtons;
  PA.hasActiveStudyReprocess = hasActiveStudyReprocess;
  PA.getBatchWorkSummary = getBatchWorkSummary;
  PA.confirmResetBatchWork = confirmResetBatchWork;
  PA.syncStudyExportGuardUI = syncStudyExportGuardUI;
  PA.buildPreprocessUiPayload = buildPreprocessUiPayload;
  PA.switchAppMode = switchAppMode;
  PA.syncStudySelectedPill = syncStudySelectedPill;
  PA.renderStudyGlobalSummary = renderStudyGlobalSummary;
  PA.renderStudyChecklist = renderStudyChecklist;
  PA.isNonRootFolderPath = isNonRootFolderPath;
  PA.loadStudyCatalog = loadStudyCatalog;
  PA.scanStudyDirectories = scanStudyDirectories;
  PA.fetchStudyResult = fetchStudyResult;
  PA.syncStudySubTabs = syncStudySubTabs;
  PA.setGroupFigureLoading = setGroupFigureLoading;
  PA.buildGroupFigureRequest = buildGroupFigureRequest;
  PA.syncGroupFigureSubcontrols = syncGroupFigureSubcontrols;
  PA.scheduleGroupFigures = scheduleGroupFigures;
  PA.renderGroupFigurePayload = renderGroupFigurePayload;
  PA.downloadGroupFigureStats = downloadGroupFigureStats;
  PA.startStudyBatch = startStudyBatch;
  PA.subscribeStudyProgress = subscribeStudyProgress;
  PA.cancelStudyBatch = cancelStudyBatch;
  PA.renderStudyMatrix = renderStudyMatrix;
  PA.getSelectedStudySheets = getSelectedStudySheets;
  PA.syncStudyExportFilenameExtension = syncStudyExportFilenameExtension;
  PA.renderStudyExport = renderStudyExport;
  PA.downloadStudyFile = downloadStudyFile;
  PA.saveStudyFile = saveStudyFile;
  PA.cancelStudyExport = cancelStudyExport;
  PA.enterStudyDrilldown = enterStudyDrilldown;
  PA.commitStudyDrilldown = commitStudyDrilldown;
  PA.resetStudyDrilldown = resetStudyDrilldown;
  PA.onDrilldownPreprocessReady = onDrilldownPreprocessReady;
  PA.bindStudyControls = bindStudyControls;
})(window);
