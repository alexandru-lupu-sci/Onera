/**
 * @fileoverview Frontend application bootstrapper for Onera Pre-Awakening:
 * initializes all Canvas 2D charts, combo/multi-select widgets, DOM event
 * listeners, server state hydration, and background update checks.
 * Assumes `OneraCommon`, `OneraPlots`, and `OneraPreAwakening` modules are loaded first.
 */
(function (global) {
  "use strict";

  var PA = global.OneraPreAwakening;
  var C = PA.C;
  var $ = PA.$;
  var apiJson = PA.apiJson;
  var state = PA.state;
  var charts = PA.charts;
  var widgets = PA.widgets;

  /** Create shared marker hide/rename state synchronized across sibling charts (e.g., bands & ratios). */
  function createSharedMarkerState() {
    return { hiddenIds: new Set(), renames: {}, lastCtxKey: null };
  }

  /** Build a callback that toggles marker-reset buttons and optionally redraws linked peer charts. */
  function bindMarkerResetSync(pairs, redrawAll) {
    return function () {
      pairs.forEach(function (pair) {
        var chObj = charts[pair[0]];
        var btnEl = $(pair[1]);
        if (redrawAll && chObj && chObj.redraw) chObj.redraw();
        if (btnEl && chObj && chObj.hasMarkerEdits) {
          btnEl.classList.toggle("hidden", !chObj.hasMarkerEdits());
        }
      });
    };
  }

  /** Instantiate and wire all Zone A, Zone B, and Study Group Canvas 2D charts. */
  function initCharts() {
    var Plots = global.OneraPlots;
    charts.hypno = Plots.createHypnogramPlot(
      $("hypno_canvas"),
      $("hypno_tooltip"),
      $("hypno_legend"),
      $("hypno_marker_actions"),
      $("hypno_rename_popover"),
      function () {
        $("hypno_reset_visuals_btn").classList.toggle("hidden", !charts.hypno.hasVisualEdits());
      }
    );
    charts.psdRaw = Plots.createPsdChart($("psd_raw_canvas"), $("psd_raw_tooltip"));
    charts.psdFilt = Plots.createPsdChart($("psd_filt_canvas"), $("psd_filt_tooltip"));
    charts.artBar = Plots.createBarChart($("art_bar_canvas"), $("art_bar_tooltip"));
    charts.artBefore = Plots.createPsdChart($("art_before_canvas"), $("art_before_tooltip"));
    charts.artAfter = Plots.createPsdChart($("art_after_canvas"), $("art_after_tooltip"));
    charts.spectralPsd = Plots.createPsdChart($("spectral_psd_canvas"), $("spectral_psd_tooltip"));

    var trajMarkerState = createSharedMarkerState();
    var syncTrajMarkers = bindMarkerResetSync([["trajBands", "traj_reset_markers_btn"], ["trajRatios", null]], true);
    charts.trajBands = Plots.createTrajectoryChart($("traj_bands_canvas"), $("traj_bands_tooltip"), {
      dualAxis: false,
      actionsEl: $("traj_bands_marker_actions"),
      popoverEl: $("traj_bands_rename_popover"),
      markerState: trajMarkerState,
      onMarkerChange: syncTrajMarkers
    });
    charts.trajRatios = Plots.createTrajectoryChart($("traj_ratios_canvas"), $("traj_ratios_tooltip"), {
      dualAxis: true,
      actionsEl: $("traj_ratios_marker_actions"),
      popoverEl: $("traj_ratios_rename_popover"),
      markerState: trajMarkerState,
      onMarkerChange: syncTrajMarkers
    });

    charts.microTimeline = Plots.createMicroTimelineChart($("micro_timeline_canvas"), $("micro_timeline_tooltip"), {
      actionsEl: $("micro_marker_actions"),
      popoverEl: $("micro_rename_popover"),
      onMarkerChange: bindMarkerResetSync([["microTimeline", "micro_reset_markers_btn"]], false)
    });
    charts.couplingPolar = Plots.createPolarPhaseChart($("coupling_polar_canvas"), $("coupling_polar_tooltip"));
    charts.remTrace = Plots.createRemRasterChart($("rem_trace_canvas"), $("rem_trace_tooltip"), {
      actionsEl: $("rem_marker_actions"),
      popoverEl: $("rem_rename_popover"),
      onMarkerChange: bindMarkerResetSync([["remTrace", "rem_reset_markers_btn"]], false)
    });
    charts.compBar = Plots.createGroupedBarChart($("comp_bar_canvas"), $("comp_bar_tooltip"));
    charts.compTraj = Plots.createTrajectoryChart($("comp_traj_canvas"), $("comp_traj_tooltip"), {
      dualAxis: false,
      actionsEl: $("comp_marker_actions"),
      popoverEl: $("comp_rename_popover"),
      onMarkerChange: bindMarkerResetSync([["compTraj", "comp_reset_markers_btn"]], false)
    });
    charts.asymPairs = Plots.createDivergingBarChart($("asym_pairs_canvas"), $("asym_pairs_tooltip"));
    charts.asymAp = Plots.createDivergingBarChart($("asym_ap_canvas"), $("asym_ap_tooltip"));
    charts.wpliMatrix = Plots.createWpliMatrixChart($("wpli_matrix_canvas"), $("wpli_matrix_tooltip"));

    var physMarkerState = createSharedMarkerState();
    var syncPhysMarkers = bindMarkerResetSync([
      ["physEcg", "phys_ecg_reset_markers_btn"],
      ["physEmg", "phys_emg_reset_markers_btn"],
      ["physResp", "phys_resp_reset_markers_btn"]
    ], true);
    charts.physEcg = Plots.createPhysTraceChart($("phys_ecg_canvas"), $("phys_ecg_tooltip"), {
      colorKey: "art",
      actionsEl: $("phys_ecg_marker_actions"),
      popoverEl: $("phys_ecg_rename_popover"),
      markerState: physMarkerState,
      onMarkerChange: syncPhysMarkers
    });
    charts.physEmg = Plots.createPhysTraceChart($("phys_emg_canvas"), $("phys_emg_tooltip"), {
      colorKey: "steel",
      actionsEl: $("phys_emg_marker_actions"),
      popoverEl: $("phys_emg_rename_popover"),
      markerState: physMarkerState,
      onMarkerChange: syncPhysMarkers
    });
    charts.physResp = Plots.createPhysTraceChart($("phys_resp_canvas"), $("phys_resp_tooltip"), {
      colorKey: "sage",
      actionsEl: $("phys_resp_marker_actions"),
      popoverEl: $("phys_resp_rename_popover"),
      markerState: physMarkerState,
      onMarkerChange: syncPhysMarkers
    });

    charts.wholeTopo = Plots.createTopomapStrip($("whole_topo_canvas"), $("whole_topo_tooltip"));
    charts.dynTopo = Plots.createTopomapStrip($("dyn_topo_canvas"), $("dyn_topo_tooltip"));
    charts.topoTimeline = Plots.createTopoTimeline($("topo_timeline_canvas"), $("topo_timeline_tooltip"), {
      onScrub: function (startMin, isFinal) {
        if ($("compare_stim_chk").checked) return;
        var subWinMin = (Number($("topo_win_select").value) || 30) / 60.0;
        var minStart = -state.topoTotalDurMin;
        var maxStart = Math.min(0, -subWinMin);
        var clamped = Math.max(minStart, Math.min(maxStart, startMin));
        state.topoSliderMin = clamped;
        charts.topoTimeline.setPreviewWindow(clamped, Math.min(0, clamped + subWinMin));
        PA.scheduleDynamicTopomap(isFinal ? 10 : 35);
      },
      onSplitResize: function (preSec, postSec, isFinal) {
        state.splitPreSec = preSec;
        state.splitPostSec = postSec;
        PA.updateSplitBadgeUI();
        PA.scheduleDynamicTopomap(isFinal ? 10 : 40);
      },
      isSplitLocked: function () {
        return $("split_lock_widths_chk").checked;
      }
    });
    charts.tfr = Plots.createSpectrogramChart(
      $("tfr_canvas"),
      $("tfr_tooltip"),
      $("tfr_marker_actions"),
      function () {
        $("tfr_reset_markers_btn").classList.toggle("hidden", !charts.tfr.hasHiddenMarkers());
      },
      $("tfr_rename_popover")
    );
    if ($("tfr_multi_canvas")) {
      charts.tfrMulti = Plots.createMultiSpectrogramChart($("tfr_multi_canvas"), $("tfr_tooltip"));
    }
    if ($("rem_ws_canvas")) {
      charts.remWs = Plots.createBiomarkerComparisonChart($("rem_ws_canvas"), $("rem_trace_tooltip"));
    }
    if ($("micro_ws_canvas")) {
      charts.microWs = Plots.createBiomarkerComparisonChart($("micro_ws_canvas"), $("micro_timeline_tooltip"));
    }
    if ($("gf_psd_canvas")) {
      charts.gfPsd = Plots.createPsdChart($("gf_psd_canvas"), $("gf_tooltip"));
      charts.gfTopo = Plots.createTopomapStrip($("gf_topo_canvas"), $("gf_tooltip"));
      charts.gfTraj = Plots.createTrajectoryChart($("gf_traj_canvas"), $("gf_tooltip"), { dualAxis: false });
      charts.gfSpec = Plots.createMultiSpectrogramChart($("gf_spec_canvas"), $("gf_tooltip"));
      charts.gfBio = Plots.createBiomarkerComparisonChart($("gf_bio_canvas"), $("gf_tooltip"));
      charts.gfWpli = Plots.createWpliMatrixChart($("gf_wpli_canvas"), $("gf_tooltip"));
    }
  }

  /** Initialize searchable recording combobox and marker/channel multi-select widgets. */
  function initWidgets() {
    widgets.recCombo = PA.createComboBox($("rec_combobox"), PA.selectRecording);
    widgets.eventMarkersMs = PA.createMultiSelect($("event_markers_ms"), function () {
      PA.scheduleTargetUpdate(false);
      if (PA.syncDrilldownActionButtons) PA.syncDrilldownActionButtons();
    }, "Filter markers...");
    widgets.hypnoMarkersMs = PA.createMultiSelect($("hypno_markers_ms"), function (sel) {
      apiJson("/api/hypno/markers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hypno_markers: sel })
      }).then(function (res) {
        if (res.hypnogram) {
          if (state.pendingHypnoOverview) {
            state.pendingHypnoOverview.hypnogram = res.hypnogram;
            state.hypnoRendered = true;
          }
          charts.hypno.setData(res.hypnogram);
        }
      }).catch(function () {});
    }, "Filter markers...");
    widgets.refChannelsMs = PA.createMultiSelect($("ref_channels_ms"), function () {
      if (PA.syncDrilldownActionButtons) PA.syncDrilldownActionButtons();
    }, "Filter channels...");
    widgets.badChannelsMs = PA.createMultiSelect($("bad_channels_ms"), function (sel) {
      if (widgets.interpChannelsMs) {
        var curInterp = widgets.interpChannelsMs.getSelected().filter(function (c) { return sel.indexOf(c) < 0; });
        widgets.interpChannelsMs.setSelected(curInterp);
      }
      if (PA.syncDrilldownActionButtons) PA.syncDrilldownActionButtons();
    }, "Filter channels...");
    widgets.interpChannelsMs = PA.createMultiSelect($("interp_channels_ms"), function (sel) {
      if (widgets.badChannelsMs) {
        var curBad = widgets.badChannelsMs.getSelected().filter(function (c) { return sel.indexOf(c) < 0; });
        widgets.badChannelsMs.setSelected(curBad);
      }
      if (PA.syncDrilldownActionButtons) PA.syncDrilldownActionButtons();
    }, "Filter EEG channels...");
    widgets.trajChanMs = PA.createMultiSelect($("traj_chan_ms"), function () {
      PA.scheduleTrajectoryCompute(60);
    }, "Filter EEG channels...");
    widgets.tfrChanMs = PA.createMultiSelect($("tfr_chan_ms"), function () {
      PA.scheduleSpectrogram(60);
    }, "Filter EEG channels...");
    if ($("gf_psd_chan_ms")) {
      widgets.gfChanMs = PA.createMultiSelect($("gf_psd_chan_ms"), function () {
        PA.scheduleGroupFigures(60);
      }, "Filter EEG channels...");
    }
  }

  /** Bind top-bar theme/fullscreen controls, help modals, update modal, and Escape key handling. */
  function bindHeaderAndGlobalEvents() {
    $("theme_toggle_btn").onclick = PA.cycleTheme;
    if ($("fs_toggle_btn")) $("fs_toggle_btn").onclick = PA.toggleWindowFS;
    var onDocFsChange = function () {
      if (!PA.hasNativeFs()) {
        PA.isWindowFS = Boolean(PA.getDocFsEl());
        PA.syncFsBtn();
      }
    };
    document.addEventListener("fullscreenchange", onDocFsChange);
    document.addEventListener("webkitfullscreenchange", onDocFsChange);
    $("toggle_about_btn").onclick = function () {
      $("header_features").classList.toggle("hidden");
    };
    $("toggle_defs_btn").onclick = function () {
      var panel = $("yasa_defs_panel");
      var hidden = panel.classList.toggle("hidden");
      $("toggle_defs_btn").textContent = hidden ? "▸ Clinical Metric Definitions" : "▾ Clinical Metric Definitions";
    };

    document.querySelectorAll(".how-trigger-btn").forEach(function (btn) {
      btn.onclick = function () { PA.openHowModal(btn.dataset.how); };
    });
    $("how_modal_close_btn").onclick = PA.closeHowModal;
    $("how_modal").addEventListener("click", function (e) {
      if (e.target === $("how_modal")) PA.closeHowModal();
    });

    if ($("update_available_pill")) {
      $("update_available_pill").onclick = function () { $("update_modal").classList.remove("hidden"); };
    }
    $("update_modal_close_btn").onclick = function () { $("update_modal").classList.add("hidden"); };
    $("update_modal").addEventListener("click", function (e) {
      if (e.target === $("update_modal")) $("update_modal").classList.add("hidden");
    });

    global.addEventListener("keydown", function (e) {
      if (C.isSafetyModalOpen && C.isSafetyModalOpen()) return;
      if (e.key === "Escape") {
        if (!$("how_modal").classList.contains("hidden")) PA.closeHowModal();
        if (!$("update_modal").classList.contains("hidden")) $("update_modal").classList.add("hidden");
        document.querySelectorAll(".marker-rename-popover:not(.hidden)").forEach(function (pop) {
          pop.classList.add("hidden");
        });
        if (PA.isWindowFS && PA.hasNativeFs()) {
          PA.isWindowFS = false;
          PA.syncFsBtn();
          try { global.pywebview.api.set_fullscreen(false); } catch (err) {}
        }
      }
    });
  }

  /** Bind Zone A pipeline inputs, Zone B module controls, scope switchers, and export buttons. */
  function bindWorkspaceAndPipelineEvents() {
    // Zone A Pipeline Ribbon & Collapsible Sub-Panels
    try {
      var savedAutoCol = localStorage.getItem("onera-auto-collapse-pipeline");
      if (savedAutoCol !== null) $("auto_collapse_pipeline_chk").checked = savedAutoCol === "1";
    } catch (e) {}
    $("auto_collapse_pipeline_chk").onchange = function () {
      try { localStorage.setItem("onera-auto-collapse-pipeline", $("auto_collapse_pipeline_chk").checked ? "1" : "0"); } catch (e) {}
    };
    $("edit_pipeline_btn").onclick = function () { PA.setPipelineCollapsed(false); };
    $("collapse_pipeline_btn").onclick = function () { PA.setPipelineCollapsed(true); };

    $("toggle_filter_psds_btn").onclick = function () {
      var hidden = $("filter_val_grid").classList.toggle("hidden");
      $("toggle_filter_psds_btn").textContent = hidden ? "▸ Check Filter PSDs" : "▾ Hide Filter PSDs";
      if (!hidden) {
        if (PA.flushPendingFilterValPsd) PA.flushPendingFilterValPsd();
        setTimeout(function () {
          charts.psdRaw.setTheme(PA.currentTheme);
          charts.psdFilt.setTheme(PA.currentTheme);
        }, 20);
      }
    };

    // Zone B Module Bar & Multi-View Pinning
    document.querySelectorAll("#module_bar .mod-tile").forEach(function (tile) {
      var mod = tile.dataset.mod;
      tile.querySelector(".mod-main-btn").onclick = function () { PA.switchToModule(mod); };
      tile.querySelector(".mod-pin-btn").onclick = function (e) {
        e.stopPropagation();
        PA.togglePinModule(mod);
      };
    });
    $("pin_mode_btn").onclick = function () {
      if (state.pinnedModules.size > 0) {
        var firstPinned = Array.from(state.pinnedModules)[0] || null;
        state.pinnedModules.clear();
        state.activeModule = firstPinned;
      } else {
        PA.ALL_MODULES.forEach(function (m) {
          if (PA.isModuleUnlocked(m)) state.pinnedModules.add(m);
        });
      }
      PA.syncWorkspaceModules();
    };
    if ($("nav_rec_select")) {
      $("nav_rec_select").onchange = function () {
        PA.switchParticipantFromBar($("nav_rec_select").value);
      };
    }
    if ($("nav_prev_rec_btn")) {
      $("nav_prev_rec_btn").onclick = function () {
        var recs = state.recordingsList || [];
        var idx = recs.indexOf($("nav_rec_select").value);
        if (idx > 0) PA.switchParticipantFromBar(recs[idx - 1]);
      };
    }
    if ($("nav_next_rec_btn")) {
      $("nav_next_rec_btn").onclick = function () {
        var recs = state.recordingsList || [];
        var idx = recs.indexOf($("nav_rec_select").value);
        if (idx >= 0 && idx < recs.length - 1) PA.switchParticipantFromBar(recs[idx + 1]);
      };
    }

    // Single Recording View Scope (Single Awakening | Mean (All) | By Condition)
    if ($("nav_scope_seg")) {
      PA.wireSegmentedControl($("nav_scope_seg"), function (val) {
        state.viewScope = val || "single";
        state.wsPayloads = {};
        state.wsLastMeta = null;
        PA.syncScopeUI();
        PA.markAllPostPrepDirty();
        PA.syncWorkspaceModules();
      });
    }
    if ($("nav_scope_groupby_select")) {
      $("nav_scope_groupby_select").onchange = function () {
        state.viewGroupBy = $("nav_scope_groupby_select").value || "event";
        state.wsPayloads = {};
        state.wsLastMeta = null;
        PA.syncScopeUI();
        PA.markAllPostPrepDirty();
        PA.syncWorkspaceModules();
      };
    }
    if ($("scope_cond_a_select")) {
      $("scope_cond_a_select").onchange = function () {
        state.scopeCondA = $("scope_cond_a_select").value;
        PA.markAllPostPrepDirty();
        PA.syncWorkspaceModules();
      };
    }
    if ($("scope_cond_b_select")) {
      $("scope_cond_b_select").onchange = function () {
        state.scopeCondB = $("scope_cond_b_select").value;
        PA.markAllPostPrepDirty();
        PA.syncWorkspaceModules();
      };
    }
    if ($("micro_ws_metric_select")) {
      $("micro_ws_metric_select").onchange = function () {
        state.wsMicroBiomarker = $("micro_ws_metric_select").value || "spindle_density";
        PA.computeMicroNow();
      };
    }
    if ($("rem_ws_metric_select")) {
      $("rem_ws_metric_select").onchange = function () {
        state.wsRemBiomarker = $("rem_ws_metric_select").value || "rem_density_per_min";
        PA.computeRemNow();
      };
    }

    // Import & Targeting
    $("scan_dirs_btn").onclick = function () { PA.scanDirectories({ source: "single", force: true }); };
    if ($("stop_scan_btn")) $("stop_scan_btn").onclick = function () { PA.cancelActiveScan(); };
    ["data_dir_input", "markers_dir_input"].forEach(function (id) {
      $(id).addEventListener("input", function () {
        if (PA.syncFolderInputsFrom) PA.syncFolderInputsFrom("single");
        if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
      });
      $(id).addEventListener("change", function () {
        if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
      });
      $(id).addEventListener("keydown", function (e) {
        if (e.key === "Enter") PA.scanDirectories({ source: "single", force: true });
      });
    });
    $("awake_marker_select").onchange = function () { PA.scheduleTargetUpdate(false); };
    $("window_size_input").oninput = function () { PA.scheduleTargetUpdate(true); };
    $("fs_input").oninput = function () { PA.scheduleTargetUpdate(true); };
    $("snap_to_wake_chk").onchange = function () {
      $("snap_wake_tol_wrap").classList.toggle("hidden", !$("snap_to_wake_chk").checked);
      PA.scheduleTargetUpdate(true);
    };
    $("snap_wake_tol_input").onchange = function () { PA.scheduleTargetUpdate(true); };

    // Hypnogram & Pre-Processing
    $("hypno_reset_visuals_btn").onclick = function () { charts.hypno.resetVisuals(); };
    $("hypno_reset_btn").onclick = function () { charts.hypno.resetZoom(); };
    $("run_preprocess_btn").onclick = PA.startPreprocessing;

    // Awakening Switchers, Artifact Sliders & Confirm Gate
    $("nav_awake_select").onchange = function () { PA.selectAwakening($("nav_awake_select").value); };
    $("nav_prev_awake_btn").onclick = function () { PA.selectAwakening(state.activeSegmentIdx - 1); };
    $("nav_next_awake_btn").onclick = function () { PA.selectAwakening(state.activeSegmentIdx + 1); };
    if ($("confirm_artifacts_btn")) $("confirm_artifacts_btn").onclick = PA.confirmArtifactRejection;
    if ($("reset_artifacts_btn")) $("reset_artifacts_btn").onclick = PA.resetArtifactRejectionControls;

    $("epoch_len_slider").oninput = function () {
      $("epoch_len_val").textContent = $("epoch_len_slider").value + " s";
      PA.syncSliderTrack($("epoch_len_slider"));
      if (PA.syncArtifactResetButton) PA.syncArtifactResetButton();
    };
    $("epoch_len_slider").onchange = function () {
      if (PA.syncArtifactResetButton) PA.syncArtifactResetButton();
      PA.selectAwakening(state.activeSegmentIdx);
    };

    [
      ["flat", "flat_enabled_chk", "flat_slider"],
      ["ptp", "ptp_enabled_chk", "ptp_slider"],
      ["step", "step_enabled_chk", "step_slider"],
      ["emg", "emg_enabled_chk", "emg_slider"]
    ].forEach(function (cfg) {
      var key = cfg[0], chk = $(cfg[1]), sl = $(cfg[2]);
      if (sl) {
        sl.oninput = function () {
          PA.syncArtifactCriterionUI(key);
          PA.scheduleArtifactEvaluate();
          if (PA.syncDrilldownActionButtons) PA.syncDrilldownActionButtons();
        };
      }
      if (chk) {
        chk.onchange = function () {
          PA.syncArtifactCriterionUI(key);
          PA.scheduleArtifactEvaluate();
          if (PA.syncDrilldownActionButtons) PA.syncDrilldownActionButtons();
        };
      }
    });

    // Spectral PSD & 1/f Aperiodic
    $("band_preset_select").onchange = PA.computeSpectralNow;
    PA.wireSegmentedControl($("power_norm_seg"), function (val) {
      state.powerNorm = val;
      PA.computeSpectralNow();
    });
    PA.wireSegmentedControl($("psd_agg_seg"), function (val) {
      state.psdAgg = val;
      PA.computeSpectralNow();
    });
    $("toggle_psd_bands_btn").onclick = function () {
      state.psdShowBands = !state.psdShowBands;
      charts.spectralPsd.setShowBands(state.psdShowBands);
      $("toggle_psd_bands_btn").textContent = state.psdShowBands ? "Clean PSD (Hide Bands)" : "Show Frequency Bands";
    };
    $("aperiodic_overlay_chk").onchange = function () {
      var ap = state.lastAperiodicPayload;
      charts.spectralPsd.setAperiodicOverlay(ap ? ap.overlay : null, $("aperiodic_overlay_chk").checked);
    };
    $("ap_fmin_input").onchange = function () { PA.scheduleAperiodicCompute(40); };
    $("ap_fmax_input").onchange = function () { PA.scheduleAperiodicCompute(40); };

    // Trajectory
    if ($("traj_reset_markers_btn")) {
      $("traj_reset_markers_btn").onclick = function () { charts.trajBands.resetMarkers(); };
    }
    PA.wireSegmentedControl($("traj_bin_seg"), function (val) {
      state.trajBinSec = Number(val) || 60;
      PA.scheduleTrajectoryCompute(15);
    });

    // Micro-Architecture
    if ($("micro_reset_markers_btn")) {
      $("micro_reset_markers_btn").onclick = function () { charts.microTimeline.resetMarkers(); };
    }
    PA.wireSegmentedControl($("micro_sp_band_seg"), function (val) {
      state.microSpBand = val;
      PA.computeMicroNow();
    });

    // REM Density
    $("rem_reset_markers_btn").onclick = function () { if (charts.remTrace) charts.remTrace.resetMarkers(); };
    ["rem_ch1_select", "rem_ch2_select"].forEach(function (id) {
      if ($(id)) $(id).onchange = function () { PA.scheduleRemCompute(20); };
    });
    ["rem_min_amp_input", "rem_dur_min_input", "rem_dur_max_input"].forEach(function (id) {
      if ($(id)) $(id).oninput = function () { PA.scheduleRemCompute(180); };
    });
    PA.wireSegmentedControl($("rem_scope_seg"), function () { PA.scheduleRemCompute(20); });

    // Complexity
    if ($("comp_reset_markers_btn")) {
      $("comp_reset_markers_btn").onclick = function () { if (charts.compTraj) charts.compTraj.resetMarkers(); };
    }
    PA.wireSegmentedControl($("comp_bin_seg"), function (val) {
      state.compBinSec = Number(val) || 60;
      PA.computeComplexityNow();
    });
    if ($("comp_scale_seg")) {
      PA.wireSegmentedControl($("comp_scale_seg"), function (val) {
        state.compScaleMode = val === "zscore" ? "zscore" : "raw";
        if (state.viewScope === "single") PA.renderCompTraj();
      });
    }

    // Regions, Hot Zone & Connectivity (dwPLI²)
    PA.wireSegmentedControl($("regions_subtab_seg"), PA.setRegionsSubtab);
    PA.wireSegmentedControl($("wpli_band_seg"), function (val) {
      state.wpliBand = val;
      if (state.viewScope !== "single") PA.computeWpliNow();
      else if (state.lastWpliPayload) PA.renderWpliPayload(state.lastWpliPayload);
    });
    PA.wireSegmentedControl($("asym_band_seg"), function (val) {
      state.asymBand = val;
      if (state.viewScope !== "single") PA.computeAsymmetryNow();
      else if (state.lastAsymPayload) PA.renderAsymmetryPayload(state.lastAsymPayload);
    });

    // Autonomic Physiology
    ["phys_ecg_select", "phys_emg_select", "phys_resp_select"].forEach(function (id) {
      if ($(id)) $(id).onchange = function () { PA.schedulePhysiologyCompute(20); };
    });
    $("phys_ecg_reset_markers_btn").onclick = function () { if (charts.physEcg) charts.physEcg.resetMarkers(); };
    $("phys_emg_reset_markers_btn").onclick = function () { if (charts.physEmg) charts.physEmg.resetMarkers(); };
    $("phys_resp_reset_markers_btn").onclick = function () { if (charts.physResp) charts.physResp.resetMarkers(); };

    // Topomaps
    $("topo_win_select").onchange = function () {
      var wSec = Number($("topo_win_select").value) || 30;
      state.splitPreSec = wSec;
      state.splitPostSec = wSec;
      PA.updateSplitBadgeUI();
      PA.scheduleDynamicTopomap(15);
    };
    PA.wireSegmentedControl($("topo_scale_seg"), function (val) {
      state.topoScaleMode = val;
      PA.scheduleDynamicTopomap(15);
    });
    $("compare_stim_chk").onchange = function () {
      PA.updateSplitBadgeUI();
      PA.scheduleDynamicTopomap(15);
    };

    // Spectrogram
    $("tfr_reset_markers_btn").onclick = function () { charts.tfr.resetMarkers(); };
    $("tfr_win_slider").oninput = function () {
      $("tfr_win_val").textContent = $("tfr_win_slider").value + " s";
      PA.syncSliderTrack($("tfr_win_slider"));
      PA.scheduleSpectrogram(140);
    };
    $("tfr_fmax_slider").oninput = function () {
      $("tfr_fmax_val").textContent = $("tfr_fmax_slider").value + " Hz";
      PA.syncSliderTrack($("tfr_fmax_slider"));
      PA.scheduleSpectrogram(140);
    };
    $("tfr_cmap_select").onchange = function () {
      charts.tfr.setColormap($("tfr_cmap_select").value);
      if (state.viewScope !== "single") PA.scheduleSpectrogram(15);
    };
    $("tfr_preset_fc_btn").onclick = function () {
      var eegChs = state.eegChannels || (state.overview && state.overview.available_channels) || [];
      var fc = ["F3", "F4", "C3", "C4"].filter(function (c) { return eegChs.indexOf(c) >= 0; });
      if (!fc.length) fc = eegChs.slice(0, 2);
      widgets.tfrChanMs.setSelected(fc);
      PA.scheduleSpectrogram(20);
    };
    $("tfr_preset_all_btn").onclick = function () {
      var chs = state.eegChannels || (state.overview && state.overview.available_channels) || [];
      widgets.tfrChanMs.setSelected(chs);
      PA.scheduleSpectrogram(20);
    };

    // Modular Batch Export
    $("export_select_all_btn").onclick = function () {
      document.querySelectorAll(".export-group-chk").forEach(function (c) { c.checked = true; });
    };
    $("export_select_core_btn").onclick = function () {
      var core = { macro: true, stages: true, bandpower: true };
      document.querySelectorAll(".export-group-chk").forEach(function (c) { c.checked = Boolean(core[c.value]); });
    };
    $("run_batch_btn").onclick = PA.startBatchExport;
    $("export_format_select").onchange = PA.syncExportFilenameExtension;
    if ($("export_dir_input")) {
      $("export_dir_input").addEventListener("input", function () {
        if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
      });
      $("export_dir_input").addEventListener("change", function () {
        if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
      });
    }
    if ($("export_wide_scope_seg")) {
      PA.wireSegmentedControl($("export_wide_scope_seg"), function (val) {
        state.exportWideScope = val === "all_channels" ? "all_channels" : "summary";
      });
    }
    if ($("study_export_wide_scope_seg")) {
      PA.wireSegmentedControl($("study_export_wide_scope_seg"), function (val) {
        state.studyExportWideScope = val === "all_channels" ? "all_channels" : "summary";
      });
    }
    $("export_download_btn").onclick = function () {
      var fmt = ($("export_format_select") && $("export_format_select").value) || "xlsx";
      PA.downloadTableFile("master", fmt);
    };
    $("export_save_btn").onclick = function () {
      var btn = $("export_save_btn");
      if (state.savingSingleExport || (btn && btn.disabled)) return;
      var fmt = ($("export_format_select") && $("export_format_select").value) || "xlsx";
      var payload = {
        table: "master",
        fmt: fmt,
        save_dir: $("export_dir_input").value,
        filename: $("export_filename_input").value,
        groups: PA.getSelectedExportGroups(),
        wide_scope: state.exportWideScope || "summary"
      };
      state.savingSingleExport = true;
      PA.setButtonBusy(btn, true, "Checking…");
      apiJson("/api/export/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (checkRes) {
        if (!checkRes.writable) {
          var stErr = $("export_save_callout");
          stErr.className = "onera-callout is-danger";
          stErr.textContent = "❌ Cannot save: " + (checkRes.write_error || "Output folder is not writable.");
          stErr.classList.remove("hidden");
          return null;
        }
        if (checkRes.needs_confirmation) {
          PA.setButtonBusy(btn, false);
          return C.confirmExportSafety(checkRes).then(function (choice) {
            if (choice === "cancel") return null;
            if (choice === "subfolder" && checkRes.safe_subfolder) {
              payload.save_dir = checkRes.safe_subfolder;
              if ($("export_dir_input")) $("export_dir_input").value = checkRes.safe_subfolder;
              if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
            }
            return true;
          });
        }
        return true;
      }).then(function (proceed) {
        if (!proceed) return null;
        PA.setButtonBusy(btn, true, "Saving…");
        return apiJson("/api/export/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
      }).then(function (res) {
        if (!res) return;
        var st = $("export_save_callout");
        st.className = "onera-callout is-success";
        st.textContent = "✅ Saved " + res.n_rows + " rows to: " + res.target_path;
        st.classList.remove("hidden");
      }).catch(function (err) {
        var st = $("export_save_callout");
        st.className = "onera-callout is-danger";
        st.textContent = "❌ Failed to save: " + err.message;
        st.classList.remove("hidden");
      }).finally(function () {
        state.savingSingleExport = false;
        PA.setButtonBusy(btn, false);
      });
    };

    PA.bindTableDownloadPairs();
    PA.bindAllFigureExports();
    PA.bindStudyControls();
  }

  /** Fetch initial `/api/state` session snapshot, resume restored results, and check GitHub releases. */
  function hydrateInitialState() {
    apiJson("/api/state").then(function (initSt) {
      if (initSt.version && $("about_version_pill")) {
        $("about_version_pill").textContent = "v" + initSt.version;
        $("about_version_pill").classList.remove("hidden");
      }
      if (initSt.data_dir) {
        $("data_dir_input").value = initSt.data_dir;
        if ($("study_data_dir_input")) $("study_data_dir_input").value = initSt.data_dir;
      }
      if (initSt.markers_dir) {
        $("markers_dir_input").value = initSt.markers_dir;
        if ($("study_markers_dir_input")) $("study_markers_dir_input").value = initSt.markers_dir;
      }
      if (PA.syncExportDirCollisionWarnings) PA.syncExportDirCollisionWarnings();
      if (initSt.drilldown_recording_key) {
        state.drilldownRecKey = initSt.drilldown_recording_key;
        state.drilldownRecLabel = initSt.current_recording_label || initSt.drilldown_recording_key;
        state.drilldownGlobalArtifacts = initSt.drilldown_global_artifact_config || null;
      } else {
        state.drilldownGlobalArtifacts = null;
      }
      if (initSt.active_scan_job_id) {
        PA.subscribeScanProgress(initSt.active_scan_job_id, { source: state.appMode, autoBoot: false });
      } else if (initSt.scanned) {
        PA.renderOverview(initSt);
      } else if (initSt.auto_scan_saved && initSt.data_dir) {
        PA.scanDirectories({ source: "single", autoBoot: true, force: false });
      }
      if ($("epoch_len_slider") && initSt.epoch_len != null) {
        $("epoch_len_slider").value = initSt.epoch_len;
        if ($("epoch_len_val")) $("epoch_len_val").textContent = initSt.epoch_len + " s";
        PA.syncSliderTrack($("epoch_len_slider"));
      }
      if (initSt.artifact_config && PA.applyArtifactConfigToUI) {
        PA.applyArtifactConfigToUI(initSt.artifact_config);
      } else if (PA.syncArtifactResetButton) {
        PA.syncArtifactResetButton();
      }
      PA.updateDrilldownBanner();
      if (initSt.has_preprocessed) {
        apiJson("/api/preprocess/result").then(function (prepRes) {
          PA.renderPreprocessResult(prepRes, false);
        }).catch(function () {});
      }
      if (initSt.has_batch) {
        apiJson("/api/batch/result").then(PA.renderBatchResult).catch(function () {});
      }
      if (initSt.has_study_results) {
        PA.fetchStudyResult();
      }
    }).catch(function () {});

    // Non-blocking background check for a newer GitHub Release
    apiJson("/api/update-check").then(function (info) {
      if (!info || !info.available || !info.latest_version) return;
      if ($("update_pill_label")) $("update_pill_label").textContent = "Update v" + info.latest_version + " available";
      if ($("update_cur_ver")) $("update_cur_ver").textContent = "v" + (info.current_version || "0.0.0");
      if ($("update_lat_ver")) $("update_lat_ver").textContent = "v" + info.latest_version;
      if ($("update_release_link") && info.release_url) $("update_release_link").href = info.release_url;
      if ($("update_available_pill")) $("update_available_pill").classList.remove("hidden");
    }).catch(function () {});
  }

  /** Application startup sequence executed once the DOM is ready. */
  function init() {
    C.bindLifecycle("/api/lifecycle");
    initCharts();
    PA.applyTheme(PA.currentTheme, false);
    initWidgets();
    bindHeaderAndGlobalEvents();
    bindWorkspaceAndPipelineEvents();
    hydrateInitialState();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})(window);
