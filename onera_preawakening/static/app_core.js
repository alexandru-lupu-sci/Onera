/**
 * @fileoverview Core namespace (`window.OneraPreAwakening`), shared UI/pipeline state,
 * monotonic request sequence counters, theme/fullscreen synchronization, Zone B module
 * gating/pinning, sortable paginated data tables, and segmented control helpers.
 */
(function (global) {
  "use strict";

  var C = global.OneraCommon;
  var $ = C.$;
  var escHtml = C.escHtml;
  var apiJson = C.apiJson;
  var downloadBlob = C.downloadBlob;
  var hasNativeFs = C.hasNativeFs;

  var charts = {};
  var widgets = {
    recCombo: null,
    eventMarkersMs: null,
    hypnoMarkersMs: null,
    refChannelsMs: null,
    badChannelsMs: null,
    interpChannelsMs: null,
    tfrChanMs: null,
    trajChanMs: null,
    gfChanMs: null
  };

  var PA = global.OneraPreAwakening = {
    C: C,
    $: $,
    escHtml: escHtml,
    apiJson: apiJson,
    downloadBlob: downloadBlob,
    hasNativeFs: hasNativeFs,
    currentTheme: C.detectInitialTheme(),
    isWindowFS: false,
    charts: charts,
    widgets: widgets
  };


  var ALL_MODULES = [
    "stages", "hypno", "spectral", "trajectory",
    "micro", "rem", "complexity", "asymmetry", "topomap", "spectrogram", "physiology", "export"
  ];
  var POST_PREP_MODULES = [
    "spectral", "trajectory", "micro", "rem", "complexity", "asymmetry", "topomap", "spectrogram", "physiology", "export"
  ];

  var state = {
    overview: null,
    preprocessed: false,
    artifactsConfirmed: false,
    pipelineCollapsed: false,
    activeModule: null,
    pinnedModules: new Set(),
    dirtyModules: {},
    recordingsList: [],
    switchingParticipant: false,
    keepModuleSelectionOnPreprocess: false,
    activeSegmentIdx: 0,
    nAwakenings: 0,
    rejectedIntervals: [],
    eegChannels: [],
    allChannels: [],
    lastPrepMeta: null,
    lastArtPayload: null,
    lastSpectralPayload: null,
    lastAperiodicPayload: null,
    lastTrajPayload: null,
    lastMicroPayload: null,
    lastRemPayload: null,
    lastCompPayload: null,
    lastAsymPayload: null,
    lastWpliPayload: null,
    lastPhysPayload: null,
    lastWholeTopoData: null,
    lastDynTopoData: null,
    lastTfrPayload: null,
    lastBatchRes: null,
    activeSheetKey: null,
    trajVisibleBands: null,
    trajBinSec: 60,
    microSpBand: "12-15",
    asymBand: "Alpha",
    regionsSubtab: "hotzone",
    wpliBand: "Alpha",
    compBinSec: 60,
    compScaleMode: "raw",
    exportWideScope: "summary",
    studyExportWideScope: "summary",
    apaIncludeTitle: (function () { try { return localStorage.getItem("onera_apa_include_title") === "1"; } catch (e) { return false; } })(),
    compVisibleMetrics: new Set(["LZC", "Perm_Entropy", "Spectral_Entropy"]),
    // Monotonic sequence IDs discard stale HTTP responses arriving out of order.
    lastDynTopoReqSeq: 0,
    lastWholeTopoReqSeq: 0,
    lastArtReqSeq: 0,
    lastTfrReqSeq: 0,
    lastAperiodicReqSeq: 0,
    lastTrajReqSeq: 0,
    lastMicroReqSeq: 0,
    lastRemReqSeq: 0,
    lastCompReqSeq: 0,
    lastAsymReqSeq: 0,
    lastWpliReqSeq: 0,
    lastPhysReqSeq: 0,
    powerNorm: "Absolute (µV²)",
    psdAgg: "Mean across epochs",
    psdShowBands: true,
    topoScaleMode: "Fixed Scale",
    topoSliderMin: -5.0,
    topoTotalDurMin: 10.0,
    splitPreSec: 30,
    splitPostSec: 30,
    wholeTopoTimer: null,
    dynTopoTimer: null,
    artEvalTimer: null,
    tfrTimer: null,
    targetTimer: null,
    aperiodicTimer: null,
    trajTimer: null,
    remTimer: null,
    physTimer: null,
    activePreprocessES: null,
    activeBatchES: null,
    activeScanES: null,
    activeScanJobId: null,
    activeScanAbort: null,
    scanReqSeq: 0,
    cancelledScanJobIds: {},
    scannedDirsKey: null,
    // Batch Export & Drill-Down state
    appMode: "single",
    studyCatalog: null,
    studyCheckedMap: {},
    studyResult: null,
    studyMatrixFilter: "all",
    studyActiveSheetKey: "qc",
    studySubtab: "qc",
    drilldownRecKey: null,
    drilldownRecLabel: "",
    drilldownOpenArtifacts: false,
    committingDrilldown: false,
    needsSingleRefreshFromGlobal: false,
    autoScannedStudyOnce: false,
    activeStudyES: null,
    startingStudyBatch: false,
    studyStopRequested: false,
    activeStudyExportES: null,
    startingStudyExport: false,
    studyExportStopRequested: false,
    reprocessingRecKeys: {},
    lastStudyCompletedCount: -1,
    lastStudyMatrixRev: -1,
    studyResultReqSeq: 0,
    studyMatrixScrollTop: 0,
    studyMatrixScrollLeft: 0,
    studyMatrixReturnScroll: null,
    enteringDrilldown: false,
    openingDrilldown: null,
    pendingHypnoOverview: null,
    hypnoRendered: false,
    pendingFilterValPsd: null,
    filterValPsdRendered: false,
    drilldownBaseline: null,
    drilldownGlobalArtifacts: null,
    drilldownPrepReady: false,
    drilldownWasReset: false,
    drilldownExitPromise: null,
    // Single-Recording View Scope (Single Awakening | Mean (All) | By Condition)
    viewScope: "single",
    viewGroupBy: "event",
    scopeCondA: "",
    scopeCondB: "",
    wsPayloads: {},
    wsLastMeta: null,
    wsReqSeq: {},
    wsTrajMetric: "SWA",
    wsRemBiomarker: "rem_density_per_min",
    wsMicroBiomarker: "spindle_density",
    // Batch Study Group Figures Studio
    gfFigure: "psd",
    gfGroupBy: "event",
    gfStageFilter: "all",
    gfErrMode: "sem",
    gfExcludeFlagged: true,
    gfCondA: "",
    gfCondB: "",
    gfPsdRoi: "All EEG",
    gfPsdShowBands: true,
    gfTopoDiff: true,
    gfTrajMetric: "SWA",
    gfSpecCmap: "RdBu_r",
    gfSpecDiff: true,
    gfBiomarker: "rem_density_per_min",
    gfPairedLines: true,
    gfWpliBand: "Alpha",
    gfWpliDiff: true,
    gfLastPayload: null,
    gfReqSeq: 0,
    gfTimer: null
  };

  /** Apply `"light"`, `"night"`, or `"dark"` theme to DOM and all registered charts. */
  function applyTheme(theme, persist, fromHub) {
    PA.currentTheme = C.applyThemeDom(theme, persist, fromHub, {
      onThemeApplied: function (applied) {
        PA.currentTheme = applied;
        var tBtn = $("theme_toggle_btn");
        if (tBtn) {
          if (applied === "light") {
            tBtn.textContent = "🌑 Night";
            tBtn.title = "Theme: Light · Click for Night";
          } else if (applied === "night") {
            tBtn.textContent = "🌙 Dark";
            tBtn.title = "Theme: Night · Click for Dark (OLED)";
          } else {
            tBtn.textContent = "☀️ Light";
            tBtn.title = "Theme: Dark (OLED) · Click for Light";
          }
        }
      },
      onCanvasThemeChange: function (applied) {
        Object.keys(charts).forEach(function (k) {
          if (charts[k] && charts[k].setTheme) charts[k].setTheme(applied);
        });
      }
    });
  }

  /** Hub-invocable theme bridge used by the parent pywebview shell. */
  global.__oneraApplyTheme = function (theme) {
    applyTheme(theme, true, true);
  };


  function getDocFsEl() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function syncFsBtn() {
    var fsBtn = $("fs_toggle_btn");
    if (fsBtn) {
      fsBtn.textContent = PA.isWindowFS ? "✕" : "⛶";
      fsBtn.title = PA.isWindowFS ? "Exit Full Screen (Esc)" : "Toggle Full Screen";
      fsBtn.classList.toggle("is-active", PA.isWindowFS);
    }
  }

  /** Toggle fullscreen via native pywebview bridge or Browser Fullscreen API. */
  function toggleWindowFS() {
    PA.isWindowFS = !PA.isWindowFS;
    syncFsBtn();
    if (hasNativeFs()) {
      try { window.pywebview.api.set_fullscreen(PA.isWindowFS); } catch (e) {}
      return;
    }
    var docEl = document.documentElement;
    if (PA.isWindowFS) {
      var reqFn = docEl && (docEl.requestFullscreen || docEl.webkitRequestFullscreen);
      if (!getDocFsEl() && reqFn) {
        try {
          var p = reqFn.call(docEl);
          if (p && typeof p.catch === "function") p.catch(function () {});
        } catch (e) {}
      }
    } else {
      var exitFn = document.exitFullscreen || document.webkitExitFullscreen;
      if (getDocFsEl() && exitFn) {
        try {
          var pe = exitFn.call(document);
          if (pe && typeof pe.catch === "function") pe.catch(function () {});
        } catch (e) {}
      }
    }
  }

  /** Advance and persist to the next theme in the Hub rotation. */
  function cycleTheme() {
    applyTheme(C.nextTheme(PA.currentTheme), true, false);
  }


  /** Update `--slider-pct` CSS variable so range tracks fill accurately up to the thumb. */
  function syncSliderTrack(sl) {
    if (!sl || !sl.style) return;
    var min = sl.min !== "" ? Number(sl.min) : 0;
    var max = sl.max !== "" ? Number(sl.max) : 100;
    var val = sl.value !== "" ? Number(sl.value) : 0;
    var pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    sl.style.setProperty("--slider-pct", Math.max(0, Math.min(100, pct)).toFixed(1) + "%");
  }

  /* ====================================================================== */
  /* ZONE A: PIPELINE SUMMARY RIBBON & COLLAPSE                             */
  /* ====================================================================== */
  /** Format the collapsed Zone A summary ribbon from preprocessing and artifact state. */
  function updatePipelineRibbon() {
    var rec = getRecLabel();
    var meta = state.lastPrepMeta || {};
    var hp = meta.l_freq != null ? meta.l_freq : Number($("l_freq_input").value || 0.3);
    var lp = meta.h_freq != null ? meta.h_freq : Number($("h_freq_input").value || 45);
    var refs = (meta.ref_channels && meta.ref_channels.length) ? meta.ref_channels.join("-") : "Native";
    var nInterp = (meta.interpolated_channels && meta.interpolated_channels.length) ? meta.interpolated_channels.length : 0;
    var nExcl = (meta.excluded_channels && meta.excluded_channels.length) ? meta.excluded_channels.length : 0;
    var art = state.lastArtPayload;
    var cleanTxt = (art && art.status === "ok")
      ? (art.n_clean + "/" + art.n_total + " epochs (" + art.retention_pct + "%)")
      : "—";

    var text = rec + " · " + hp + "–" + lp + " Hz · Ref: " + refs +
               " · Bad Ch: " + nInterp + " interp / " + nExcl + " excl" +
               " · Clean: " + cleanTxt;
    if ($("pipeline_ribbon_text")) $("pipeline_ribbon_text").textContent = text;
    var isStale = Boolean(state.overview && state.overview.preprocessed_stale);
    if ($("ribbon_stale_badge")) $("ribbon_stale_badge").classList.toggle("hidden", !isStale);
  }

  /** Collapse or expand Zone A setup controls; deferred redraw recovers zero-width hidden canvases. */
  function setPipelineCollapsed(collapsed) {
    state.pipelineCollapsed = Boolean(collapsed && state.preprocessed && state.artifactsConfirmed);
    $("pipeline_setup_panel").classList.toggle("hidden", state.pipelineCollapsed);
    $("pipeline_ribbon").classList.toggle("hidden", !state.pipelineCollapsed);
    if (state.pipelineCollapsed) {
      updatePipelineRibbon();
    } else {
      // Re-apply theme after un-hiding so Zero-width Zone A canvases re-measure and redraw
      setTimeout(function () {
        if (charts.psdRaw) charts.psdRaw.setTheme(PA.currentTheme);
        if (charts.psdFilt) charts.psdFilt.setTheme(PA.currentTheme);
        if (charts.artBefore) charts.artBefore.setTheme(PA.currentTheme);
        if (charts.artAfter) charts.artAfter.setTheme(PA.currentTheme);
        if (charts.artBar) charts.artBar.setTheme(PA.currentTheme);
      }, 30);
    }
  }

  /* ====================================================================== */
  /* ZONE B: MODULE BAR, SINGLE-VIEW & MULTI-VIEW PINNING                   */
  /* ====================================================================== */
  /** Return true when `mod` is accessible (post-prep modules require confirmed artifacts). */
  function isModuleUnlocked(mod) {
    return POST_PREP_MODULES.indexOf(mod) < 0 || (state.preprocessed && state.artifactsConfirmed);
  }

  /** Return true if `mod` is unlocked and currently visible (active or pinned). */
  function isModuleVisible(mod) {
    if (!isModuleUnlocked(mod)) return false;
    if (state.pinnedModules.size > 0) return state.pinnedModules.has(mod);
    return state.activeModule === mod;
  }

  /** Flag every post-preprocessing module as needing recomputation on next view. */
  function markAllPostPrepDirty() {
    POST_PREP_MODULES.forEach(function (m) {
      state.dirtyModules[m] = true;
    });
    state.dirtyModules.wpli = true;
  }

  /** Mark `mod` dirty and immediately refresh it if currently visible on screen. */
  function markModuleAndRefreshIfVisible(mod) {
    state.dirtyModules[mod] = true;
    if (isModuleVisible(mod)) {
      ensureModuleFresh(mod);
    }
  }

  /** Fetch or redraw module payloads when `mod` enters view or has pending dirty state. */
  function ensureModuleFresh(mod) {
    if (mod === "hypno") {
      if (PA.flushPendingHypnoOverview) PA.flushPendingHypnoOverview();
      if (charts.hypno) charts.hypno.setTheme(PA.currentTheme);
      return;
    }
    if (!state.preprocessed) return;
    if (mod === "spectral") {
      if (charts.spectralPsd) charts.spectralPsd.setTheme(PA.currentTheme);
      if (state.viewScope !== "single") {
        state.dirtyModules.spectral = false;
        PA.computeWithinSubjectSpectral();
      } else if (state.dirtyModules.spectral || !state.lastAperiodicPayload) {
        state.dirtyModules.spectral = false;
        if (state.lastSpectralPayload) PA.renderSpectralPayload(state.lastSpectralPayload);
        PA.scheduleAperiodicCompute(10);
      } else if (state.lastSpectralPayload) {
        PA.renderSpectralPayload(state.lastSpectralPayload);
      }
      return;
    }
    if (mod === "trajectory") {
      if (state.dirtyModules.trajectory || !state.lastTrajPayload) {
        state.dirtyModules.trajectory = false;
        PA.scheduleTrajectoryCompute(10);
      } else {
        if (charts.trajBands) charts.trajBands.setTheme(PA.currentTheme);
        if (charts.trajRatios) charts.trajRatios.setTheme(PA.currentTheme);
      }
      return;
    }
    if (mod === "micro") {
      if (state.dirtyModules.micro || !state.lastMicroPayload) {
        state.dirtyModules.micro = false;
        PA.computeMicroNow();
      } else {
        if (charts.microTimeline) charts.microTimeline.setTheme(PA.currentTheme);
        if (charts.couplingPolar) charts.couplingPolar.setTheme(PA.currentTheme);
      }
      return;
    }
    if (mod === "rem") {
      if (state.dirtyModules.rem || !state.lastRemPayload) {
        state.dirtyModules.rem = false;
        PA.computeRemNow();
      } else if (charts.remTrace) {
        charts.remTrace.setTheme(PA.currentTheme);
      }
      return;
    }
    if (mod === "complexity") {
      if (state.dirtyModules.complexity || !state.lastCompPayload) {
        state.dirtyModules.complexity = false;
        PA.computeComplexityNow();
      } else {
        if (charts.compBar) charts.compBar.setTheme(PA.currentTheme);
        if (charts.compTraj) charts.compTraj.setTheme(PA.currentTheme);
      }
      return;
    }
    if (mod === "asymmetry") {
      if (state.regionsSubtab === "wpli") {
        if (state.dirtyModules.wpli || !state.lastWpliPayload) {
          state.dirtyModules.wpli = false;
          PA.computeWpliNow();
        } else if (charts.wpliMatrix) {
          charts.wpliMatrix.setTheme(PA.currentTheme);
        }
      } else {
        if (state.dirtyModules.asymmetry || !state.lastAsymPayload) {
          state.dirtyModules.asymmetry = false;
          PA.computeAsymmetryNow();
        } else {
          if (charts.asymPairs) charts.asymPairs.setTheme(PA.currentTheme);
          if (charts.asymAp) charts.asymAp.setTheme(PA.currentTheme);
        }
      }
      return;
    }
    if (mod === "physiology") {
      if (state.dirtyModules.physiology || !state.lastPhysPayload) {
        state.dirtyModules.physiology = false;
        PA.computePhysiologyNow();
      } else {
        if (charts.physEcg) charts.physEcg.setTheme(PA.currentTheme);
        if (charts.physEmg) charts.physEmg.setTheme(PA.currentTheme);
        if (charts.physResp) charts.physResp.setTheme(PA.currentTheme);
      }
      return;
    }
    if (mod === "topomap") {
      if (state.dirtyModules.topomap || !state.lastWholeTopoData || !state.lastDynTopoData) {
        state.dirtyModules.topomap = false;
        PA.scheduleWholeTopomap(10);
        PA.scheduleDynamicTopomap(10);
      } else {
        if (charts.wholeTopo) charts.wholeTopo.setTheme(PA.currentTheme);
        if (charts.dynTopo) charts.dynTopo.setTheme(PA.currentTheme);
        if (charts.topoTimeline) charts.topoTimeline.setTheme(PA.currentTheme);
      }
      return;
    }
    if (mod === "spectrogram") {
      if (state.dirtyModules.spectrogram || !state.lastTfrPayload) {
        state.dirtyModules.spectrogram = false;
        PA.scheduleSpectrogram(10);
      } else if (charts.tfr) {
        charts.tfr.setTheme(PA.currentTheme);
      }
    }
  }

  /** Sync module tile badges, pin-mode toggle state, and section visibility. */
  function syncWorkspaceModules() {
    var isPinMode = state.pinnedModules.size > 0;
    document.querySelectorAll("#module_bar .mod-tile").forEach(function (tile) {
      var mod = tile.dataset.mod;
      var unlocked = isModuleUnlocked(mod);
      var pinned = isPinMode && state.pinnedModules.has(mod) && unlocked;
      tile.classList.toggle("is-disabled", !unlocked);
      tile.classList.toggle("is-active", !isPinMode && state.activeModule === mod);
      tile.classList.toggle("is-pinned", pinned);
      var pinBtn = tile.querySelector(".mod-pin-btn");
      if (pinBtn) {
        pinBtn.title = pinned ? "Unpin module" : "Pin module to keep it visible alongside others";
      }
    });

    var pinBtn = $("pin_mode_btn");
    if (pinBtn) {
      pinBtn.textContent = isPinMode ? "Single View" : "Pin All";
      pinBtn.classList.toggle("btn-sky", isPinMode);
    }

    ALL_MODULES.forEach(function (mod) {
      var sec = document.querySelector("#workspace_modules [data-mod='" + mod + "']");
      if (!sec) return;
      var vis = isModuleVisible(mod);
      sec.classList.toggle("hidden", !vis);
      if (vis) ensureModuleFresh(mod);
    });
  }

  /** Activate a module in single-view mode, or smooth-scroll to it when multi-pinned. */
  function switchToModule(mod) {
    if (!isModuleUnlocked(mod)) return;
    if (state.pinnedModules.size > 0 && state.pinnedModules.has(mod)) {
      if (state.pinnedModules.size === 1) {
        state.pinnedModules.clear();
        state.activeModule = null;
        syncWorkspaceModules();
        return;
      }
      var targetSec = document.querySelector("#workspace_modules [data-mod='" + mod + "']");
      if (targetSec) targetSec.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    state.pinnedModules.clear();
    state.activeModule = (state.activeModule === mod) ? null : mod;
    syncWorkspaceModules();
  }

  /** Pin or unpin `mod`, collapsing back to single-view automatically if <=1 pin remains. */
  function togglePinModule(mod) {
    if (!isModuleUnlocked(mod)) return;
    if (state.pinnedModules.size === 0) {
      if (state.activeModule && state.activeModule !== mod && isModuleUnlocked(state.activeModule)) {
        state.pinnedModules.add(state.activeModule);
      }
      state.pinnedModules.add(mod);
    } else if (state.pinnedModules.has(mod)) {
      state.pinnedModules.delete(mod);
      if (state.pinnedModules.size === 1) {
        var remaining = Array.from(state.pinnedModules)[0];
        state.pinnedModules.clear();
        state.activeModule = remaining;
      } else if (state.pinnedModules.size === 0) {
        state.pinnedModules.clear();
        state.activeModule = null;
      }
    } else {
      state.pinnedModules.add(mod);
    }
    syncWorkspaceModules();
  }


  function createComboBox(containerEl, onSelect) {
    return C.createComboBox(containerEl, onSelect, { arrowClass: "onera-combobox-arrow" });
  }

  function createMultiSelect(containerEl, onChange, placeholderText) {
    return C.createMultiSelect(containerEl, onChange, placeholderText);
  }

  function mutedDashHtml() {
    return "<span class='text-muted'>—</span>";
  }

  /** Format table cell values, rendering sleep stages as color-coded pill spans. */
  function formatCellHtml(col, val) {
    if (val == null || val === "") return mutedDashHtml();
    var s = String(val);
    if (col === "Last Stage at Awakening" || col === "Dominant Stage" || col === "Stage") {
      var stKey = s.split("/")[0].trim().toLowerCase();
      if (stKey === "w" || stKey === "n1" || stKey === "n2" || stKey === "n3" || stKey === "rem" || stKey === "art") {
        return "<span class='stage-pill is-" + stKey + "'>" + escHtml(s) + "</span>";
      }
    }
    if (typeof val === "number") {
      return Number.isInteger(val) ? String(val) : Number(val.toFixed(4)).toString();
    }
    return escHtml(s);
  }

  /** Build a sortable, optionally paginated, row-clickable HTML table inside `containerEl`. */
  function renderDataTable(containerEl, tableData, opts) {
    opts = opts || {};
    var paginate = opts.paginate !== false;
    var pageSize = opts.pageSize || 20;
    var activeAwakening = opts.activeAwakening || null;
    var onRowClick = opts.onRowClick || null;

    containerEl.innerHTML = "";
    if (!tableData || !tableData.columns || !tableData.columns.length || !tableData.rows || !tableData.rows.length) {
      return;
    }

    var cols = tableData.columns;
    var rawRows = tableData.rows.slice();
    var sortCol = null;
    var sortAsc = true;
    var page = 0;

    var wrap = document.createElement("div");
    wrap.style.display = "flex";
    wrap.style.flexDirection = "column";
    wrap.style.gap = "8px";

    var scrollWrap = document.createElement("div");
    scrollWrap.className = "data-table-wrap";
    var table = document.createElement("table");
    table.className = "onera-table";
    var thead = document.createElement("thead");
    var tbody = document.createElement("tbody");
    table.appendChild(thead);
    table.appendChild(tbody);
    scrollWrap.appendChild(table);

    var pager = document.createElement("div");
    pager.className = "table-pagination hidden";
    scrollWrap.appendChild(pager);
    wrap.appendChild(scrollWrap);
    containerEl.appendChild(wrap);

    function getSortedRows() {
      var list = rawRows.slice();
      if (sortCol !== null) {
        list.sort(function (a, b) {
          var va = a[sortCol], vb = b[sortCol];
          if (va == null && vb == null) return 0;
          if (va == null) return 1;
          if (vb == null) return -1;
          var cmp = (typeof va === "number" && typeof vb === "number")
            ? (va - vb)
            : String(va).localeCompare(String(vb), undefined, { numeric: true });
          return sortAsc ? cmp : -cmp;
        });
      }
      return list;
    }

    function drawTable() {
      var sortedRows = getSortedRows();
      var totalPages = paginate ? Math.max(1, Math.ceil(sortedRows.length / pageSize)) : 1;
      if (page >= totalPages) page = totalPages - 1;

      thead.innerHTML = "";
      var trH = document.createElement("tr");
      cols.forEach(function (c) {
        var th = document.createElement("th");
        var ind = (sortCol === c) ? (sortAsc ? " ▲" : " ▼") : "";
        th.textContent = c + ind;
        th.onclick = function () {
          if (sortCol === c) sortAsc = !sortAsc;
          else { sortCol = c; sortAsc = true; }
          drawTable();
        };
        trH.appendChild(th);
      });
      thead.appendChild(trH);

      tbody.innerHTML = "";
      var slice = paginate ? sortedRows.slice(page * pageSize, (page + 1) * pageSize) : sortedRows;
      slice.forEach(function (row) {
        var tr = document.createElement("tr");
        if (onRowClick) {
          tr.classList.add("is-clickable");
          tr.onclick = function () { onRowClick(row); };
        }
        if (activeAwakening !== null && row.Awakening === activeAwakening) {
          tr.classList.add("is-active-row");
        }
        cols.forEach(function (c) {
          var td = document.createElement("td");
          td.innerHTML = formatCellHtml(c, row[c]);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });

      if (paginate && sortedRows.length > pageSize) {
        pager.classList.remove("hidden");
        pager.innerHTML = "";
        var info = document.createElement("span");
        info.textContent = "Page " + (page + 1) + " of " + totalPages + " (" + sortedRows.length + " rows)";
        var btns = document.createElement("div");
        btns.style.display = "inline-flex";
        btns.style.gap = "6px";
        var prevBtn = document.createElement("button");
        prevBtn.type = "button";
        prevBtn.className = "btn btn-sm";
        prevBtn.textContent = "◀ Prev";
        prevBtn.disabled = page === 0;
        prevBtn.onclick = function () { page = Math.max(0, page - 1); drawTable(); };
        var nextBtn = document.createElement("button");
        nextBtn.type = "button";
        nextBtn.className = "btn btn-sm";
        nextBtn.textContent = "Next ▶";
        nextBtn.disabled = page >= totalPages - 1;
        nextBtn.onclick = function () { page = Math.min(totalPages - 1, page + 1); drawTable(); };
        btns.appendChild(prevBtn);
        btns.appendChild(nextBtn);
        pager.appendChild(info);
        pager.appendChild(btns);
      } else {
        pager.classList.add("hidden");
      }
    }

    drawTable();
  }

  /** Wire click selection across `.segmented-btn` children and emit `onChange(val)`. */
  function wireSegmentedControl(containerEl, onChange) {
    if (!containerEl) return;
    var btns = containerEl.querySelectorAll(".segmented-btn");
    btns.forEach(function (btn) {
      btn.onclick = function () {
        btns.forEach(function (b) { b.classList.remove("is-active"); });
        btn.classList.add("is-active");
        if (onChange) onChange(btn.dataset.val);
      };
    });
  }

  /** Programmatically highlight `.segmented-btn[data-val=val]` inside `containerEl`. */
  function setSegmentedValue(containerEl, val) {
    if (!containerEl) return;
    containerEl.querySelectorAll(".segmented-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.dataset.val === val);
    });
  }

  /** Return the `data-val` of the active `.segmented-btn` or `fallback`. */
  function getSegmentedValue(containerEl, fallback) {
    if (!containerEl) return fallback || "";
    var active = containerEl.querySelector(".segmented-btn.is-active");
    return active ? (active.dataset.val || fallback || "") : (fallback || "");
  }

  /** Populate a modality channel `<select>` with `AUTO`, optional `NONE`, and channel list. */
  function populateOptionalChannelSelect(selEl, channels, selectedVal, allowNone, autoLabel) {
    if (!selEl) return;
    var chList = Array.isArray(channels) ? channels : [];
    var targetVal = selectedVal || "AUTO";
    selEl.innerHTML = "";
    var autoOpt = document.createElement("option");
    autoOpt.value = "AUTO";
    autoOpt.textContent = autoLabel || "Auto-detect";
    selEl.appendChild(autoOpt);
    if (allowNone) {
      var noneOpt = document.createElement("option");
      noneOpt.value = "NONE";
      noneOpt.textContent = "(None)";
      selEl.appendChild(noneOpt);
    }
    chList.forEach(function (c) {
      var o = document.createElement("option");
      o.value = c;
      o.textContent = c;
      selEl.appendChild(o);
    });
    if (targetVal !== "AUTO" && targetVal !== "NONE" && chList.indexOf(targetVal) < 0) {
      var customOpt = document.createElement("option");
      customOpt.value = targetVal;
      customOpt.textContent = targetVal;
      selEl.appendChild(customOpt);
    }
    selEl.value = targetVal;
  }

  /** Update the `AUTO` option text to reflect the server-resolved channel name. */
  function updateAutoOptionLabel(selEl, resolvedCh, defaultLabel) {
    if (!selEl || !selEl.options || !selEl.options.length) return;
    var opt = selEl.options[0];
    if (opt && opt.value === "AUTO") {
      opt.textContent = resolvedCh ? ("Auto (" + resolvedCh + ")") : (defaultLabel || "Auto-detect");
    }
  }


  /** Return the active recording label or `"Recording"` fallback. */
  function getRecLabel() {
    return (state.overview && state.overview.current_recording_label) || "Recording";
  }

  /** Build a standardized `"Recording: X | Awakening #N"` export subtitle. */
  function getAwakeSubtitle(extra) {
    var base = "Recording: " + getRecLabel() + " | Awakening #" + (state.activeSegmentIdx + 1);
    return extra ? (base + " | " + extra) : base;
  }

  /** Populate `gridEl` with KPI summary cards `{ lbl, val, sub }`. */
  function renderKpiCards(gridEl, items) {
    if (!gridEl) return;
    gridEl.innerHTML = "";
    (items || []).forEach(function (k) {
      var card = document.createElement("div");
      card.className = "kpi-card";
      card.innerHTML =
        "<span class='kpi-lbl'>" + escHtml(k.lbl) + "</span>" +
        "<span class='kpi-val is-md'>" + escHtml(k.val != null ? k.val : "—") + "</span>" +
        "<span class='kpi-sub'>" + escHtml(k.sub) + "</span>";
      gridEl.appendChild(card);
    });
  }

  /** Toggle a disabled loading spinner state on an action button and restore cleanly. */
  function setButtonBusy(btn, isBusy, busyLabel) {
    if (!btn) return;
    if (isBusy) {
      if (btn.dataset.origHtml === undefined) {
        btn.dataset.origHtml = btn.innerHTML;
      }
      var w = btn.offsetWidth;
      if (w > 0) btn.style.minWidth = w + "px";
      btn.disabled = true;
      btn.classList.add("is-busy");
      btn.setAttribute("aria-busy", "true");
      btn.innerHTML =
        "<span class='btn-spinner' aria-hidden='true'></span>" +
        "<span>" + escHtml(busyLabel || "Saving…") + "</span>";
    } else {
      if (btn.dataset.origHtml !== undefined) {
        btn.innerHTML = btn.dataset.origHtml;
        delete btn.dataset.origHtml;
      }
      btn.style.minWidth = "";
      btn.disabled = false;
      btn.classList.remove("is-busy");
      btn.removeAttribute("aria-busy");
    }
  }

  PA.ALL_MODULES = ALL_MODULES;
  PA.POST_PREP_MODULES = POST_PREP_MODULES;
  PA.state = state;
  PA.applyTheme = applyTheme;
  PA.getDocFsEl = getDocFsEl;
  PA.syncFsBtn = syncFsBtn;
  PA.toggleWindowFS = toggleWindowFS;
  PA.cycleTheme = cycleTheme;
  PA.syncSliderTrack = syncSliderTrack;
  PA.updatePipelineRibbon = updatePipelineRibbon;
  PA.setPipelineCollapsed = setPipelineCollapsed;
  PA.isModuleUnlocked = isModuleUnlocked;
  PA.isModuleVisible = isModuleVisible;
  PA.markAllPostPrepDirty = markAllPostPrepDirty;
  PA.markModuleAndRefreshIfVisible = markModuleAndRefreshIfVisible;
  PA.ensureModuleFresh = ensureModuleFresh;
  PA.syncWorkspaceModules = syncWorkspaceModules;
  PA.switchToModule = switchToModule;
  PA.togglePinModule = togglePinModule;
  PA.createComboBox = createComboBox;
  PA.createMultiSelect = createMultiSelect;
  PA.mutedDashHtml = mutedDashHtml;
  PA.formatCellHtml = formatCellHtml;
  PA.renderDataTable = renderDataTable;
  PA.wireSegmentedControl = wireSegmentedControl;
  PA.setSegmentedValue = setSegmentedValue;
  PA.getSegmentedValue = getSegmentedValue;
  PA.populateOptionalChannelSelect = populateOptionalChannelSelect;
  PA.updateAutoOptionLabel = updateAutoOptionLabel;
  PA.getRecLabel = getRecLabel;
  PA.getAwakeSubtitle = getAwakeSubtitle;
  PA.renderKpiCards = renderKpiCards;
  PA.setButtonBusy = setButtonBusy;
})(window);
