/* Onera PreAwakening Frontend Application Controller */
(function () {
  "use strict";

  function $(id) { return document.getElementById(id); }

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function apiJson(url, opts) {
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          throw new Error((data && data.detail) || ("Request failed (" + res.status + ")"));
        }
        return data;
      });
    });
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  var THEME_ORDER = ["light", "night", "dark"];
  function detectInitialTheme() {
    try {
      var params = new URLSearchParams(window.location.search || "");
      var qTheme = params.get("theme");
      if (THEME_ORDER.indexOf(qTheme) >= 0) {
        try { localStorage.setItem("onera-theme-v2", qTheme); } catch (e) {}
        return qTheme;
      }
      var saved = localStorage.getItem("onera-theme-v2");
      if (THEME_ORDER.indexOf(saved) >= 0) return saved;
    } catch (e) {}
    return "light";
  }

  var currentTheme = detectInitialTheme();
  var charts = {};
  var isWindowFS = false;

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
    lastStudyCompletedCount: -1,
    // Single-Recording View Scope (Single Awakening | Mean (All) | By Condition)
    viewScope: "single",
    viewGroupBy: "event",
    scopeCondA: "",
    scopeCondB: "",
    wsPayloads: {},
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

  function applyTheme(theme, persist, fromHub) {
    currentTheme = THEME_ORDER.indexOf(theme) >= 0 ? theme : "light";
    document.documentElement.dataset.theme = currentTheme;
    document.documentElement.classList.toggle("dark", currentTheme === "dark");
    document.documentElement.classList.toggle("night", currentTheme === "night");
    if (persist) {
      try { localStorage.setItem("onera-theme-v2", currentTheme); } catch (e) {}
      if (!fromHub && window.pywebview && window.pywebview.api && typeof window.pywebview.api.notify_theme === "function") {
        try { window.pywebview.api.notify_theme(currentTheme); } catch (e) {}
      }
    }
    var tBtn = $("theme_toggle_btn");
    if (tBtn) {
      if (currentTheme === "light") {
        tBtn.textContent = "🌑 Night";
        tBtn.title = "Theme: Light · Click for Night";
      } else if (currentTheme === "night") {
        tBtn.textContent = "🌙 Dark";
        tBtn.title = "Theme: Night · Click for Dark (OLED)";
      } else {
        tBtn.textContent = "☀️ Light";
        tBtn.title = "Theme: Dark (OLED) · Click for Light";
      }
    }
    Object.keys(charts).forEach(function (k) {
      if (charts[k] && charts[k].setTheme) charts[k].setTheme(currentTheme);
    });
  }

  window.__oneraApplyTheme = function (theme) {
    applyTheme(theme, true, true);
  };

  function hasNativeFs() {
    return Boolean(window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_fullscreen === "function");
  }

  function getDocFsEl() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function syncFsBtn() {
    var fsBtn = $("fs_toggle_btn");
    if (fsBtn) {
      fsBtn.textContent = isWindowFS ? "✕" : "⛶";
      fsBtn.title = isWindowFS ? "Exit Full Screen (Esc)" : "Toggle Full Screen";
      fsBtn.classList.toggle("is-active", isWindowFS);
    }
  }

  function toggleWindowFS() {
    isWindowFS = !isWindowFS;
    syncFsBtn();
    if (hasNativeFs()) {
      try { window.pywebview.api.set_fullscreen(isWindowFS); } catch (e) {}
      return;
    }
    var docEl = document.documentElement;
    if (isWindowFS) {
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

  function cycleTheme() {
    var nextIdx = (THEME_ORDER.indexOf(currentTheme) + 1) % THEME_ORDER.length;
    applyTheme(THEME_ORDER[nextIdx], true);
  }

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

  function setPipelineCollapsed(collapsed) {
    state.pipelineCollapsed = Boolean(collapsed && state.preprocessed && state.artifactsConfirmed);
    $("pipeline_setup_panel").classList.toggle("hidden", state.pipelineCollapsed);
    $("pipeline_ribbon").classList.toggle("hidden", !state.pipelineCollapsed);
    if (state.pipelineCollapsed) {
      updatePipelineRibbon();
    } else {
      // Redraw visible Zone A canvases after expanding
      setTimeout(function () {
        if (charts.psdRaw) charts.psdRaw.setTheme(currentTheme);
        if (charts.psdFilt) charts.psdFilt.setTheme(currentTheme);
        if (charts.artBefore) charts.artBefore.setTheme(currentTheme);
        if (charts.artAfter) charts.artAfter.setTheme(currentTheme);
        if (charts.artBar) charts.artBar.setTheme(currentTheme);
      }, 30);
    }
  }

  /* ====================================================================== */
  /* ZONE B: MODULE BAR, SINGLE-VIEW & MULTI-VIEW PINNING                   */
  /* ====================================================================== */
  function isModuleUnlocked(mod) {
    return POST_PREP_MODULES.indexOf(mod) < 0 || (state.preprocessed && state.artifactsConfirmed);
  }

  function isModuleVisible(mod) {
    if (!isModuleUnlocked(mod)) return false;
    if (state.pinnedModules.size > 0) return state.pinnedModules.has(mod);
    return state.activeModule === mod;
  }

  function markAllPostPrepDirty() {
    POST_PREP_MODULES.forEach(function (m) {
      state.dirtyModules[m] = true;
    });
    state.dirtyModules.wpli = true;
  }

  function markModuleAndRefreshIfVisible(mod) {
    state.dirtyModules[mod] = true;
    if (isModuleVisible(mod)) {
      ensureModuleFresh(mod);
    }
  }

  function ensureModuleFresh(mod) {
    if (!state.preprocessed) {
      if (mod === "hypno" && charts.hypno && state.overview && state.overview.hypnogram) {
        charts.hypno.setData(state.overview.hypnogram);
      }
      return;
    }

    if (mod === "hypno") {
      if (charts.hypno) charts.hypno.setTheme(currentTheme);
      return;
    }
    if (mod === "spectral") {
      if (charts.spectralPsd) charts.spectralPsd.setTheme(currentTheme);
      if (state.viewScope !== "single") {
        state.dirtyModules.spectral = false;
        computeWithinSubjectSpectral();
      } else if (state.dirtyModules.spectral || !state.lastAperiodicPayload) {
        state.dirtyModules.spectral = false;
        if (state.lastSpectralPayload) renderSpectralPayload(state.lastSpectralPayload);
        scheduleAperiodicCompute(10);
      } else if (state.lastSpectralPayload) {
        renderSpectralPayload(state.lastSpectralPayload);
      }
      return;
    }
    if (mod === "trajectory") {
      if (state.dirtyModules.trajectory || !state.lastTrajPayload) {
        state.dirtyModules.trajectory = false;
        scheduleTrajectoryCompute(10);
      } else {
        if (charts.trajBands) charts.trajBands.setTheme(currentTheme);
        if (charts.trajRatios) charts.trajRatios.setTheme(currentTheme);
      }
      return;
    }
    if (mod === "micro") {
      if (state.dirtyModules.micro || !state.lastMicroPayload) {
        state.dirtyModules.micro = false;
        computeMicroNow();
      } else {
        if (charts.microTimeline) charts.microTimeline.setTheme(currentTheme);
        if (charts.couplingPolar) charts.couplingPolar.setTheme(currentTheme);
      }
      return;
    }
    if (mod === "rem") {
      if (state.dirtyModules.rem || !state.lastRemPayload) {
        state.dirtyModules.rem = false;
        computeRemNow();
      } else if (charts.remTrace) {
        charts.remTrace.setTheme(currentTheme);
      }
      return;
    }
    if (mod === "complexity") {
      if (state.dirtyModules.complexity || !state.lastCompPayload) {
        state.dirtyModules.complexity = false;
        computeComplexityNow();
      } else {
        if (charts.compBar) charts.compBar.setTheme(currentTheme);
        if (charts.compTraj) charts.compTraj.setTheme(currentTheme);
      }
      return;
    }
    if (mod === "asymmetry") {
      if (state.regionsSubtab === "wpli") {
        if (state.dirtyModules.wpli || !state.lastWpliPayload) {
          state.dirtyModules.wpli = false;
          computeWpliNow();
        } else if (charts.wpliMatrix) {
          charts.wpliMatrix.setTheme(currentTheme);
        }
      } else {
        if (state.dirtyModules.asymmetry || !state.lastAsymPayload) {
          state.dirtyModules.asymmetry = false;
          computeAsymmetryNow();
        } else {
          if (charts.asymPairs) charts.asymPairs.setTheme(currentTheme);
          if (charts.asymAp) charts.asymAp.setTheme(currentTheme);
        }
      }
      return;
    }
    if (mod === "physiology") {
      if (state.dirtyModules.physiology || !state.lastPhysPayload) {
        state.dirtyModules.physiology = false;
        computePhysiologyNow();
      } else {
        if (charts.physEcg) charts.physEcg.setTheme(currentTheme);
        if (charts.physEmg) charts.physEmg.setTheme(currentTheme);
        if (charts.physResp) charts.physResp.setTheme(currentTheme);
      }
      return;
    }
    if (mod === "topomap") {
      if (state.dirtyModules.topomap || !state.lastWholeTopoData || !state.lastDynTopoData) {
        state.dirtyModules.topomap = false;
        scheduleWholeTopomap(10);
        scheduleDynamicTopomap(10);
      } else {
        if (charts.wholeTopo) charts.wholeTopo.setTheme(currentTheme);
        if (charts.dynTopo) charts.dynTopo.setTheme(currentTheme);
        if (charts.topoTimeline) charts.topoTimeline.setTheme(currentTheme);
      }
      return;
    }
    if (mod === "spectrogram") {
      if (state.dirtyModules.spectrogram || !state.lastTfrPayload) {
        state.dirtyModules.spectrogram = false;
        scheduleSpectrogram(10);
      } else if (charts.tfr) {
        charts.tfr.setTheme(currentTheme);
      }
    }
  }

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

  /* ====================================================================== */
  /* SHARED UI WIDGETS: COMBOBOX, MULTISELECT, TABLE, SEGMENTED            */
  /* ====================================================================== */
  function createComboBox(containerEl, onSelect) {
    var options = [];
    var value = "";
    var open = false;

    var trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "onera-combobox-trigger";
    var triggerText = document.createElement("span");
    triggerText.style.overflow = "hidden";
    triggerText.style.textOverflow = "ellipsis";
    triggerText.style.whiteSpace = "nowrap";
    var arrow = document.createElement("span");
    arrow.className = "onera-combobox-arrow";
    arrow.textContent = "▾";
    trigger.appendChild(triggerText);
    trigger.appendChild(arrow);

    var menu = document.createElement("div");
    menu.className = "onera-combobox-menu hidden";
    var searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "text-input";
    searchInput.placeholder = "Search recordings...";
    var listEl = document.createElement("div");
    listEl.className = "onera-combobox-list";
    menu.appendChild(searchInput);
    menu.appendChild(listEl);

    containerEl.innerHTML = "";
    containerEl.appendChild(trigger);
    containerEl.appendChild(menu);

    function renderList() {
      var q = searchInput.value.trim().toLowerCase();
      listEl.innerHTML = "";
      var matched = options.filter(function (opt) { return !q || opt.toLowerCase().indexOf(q) >= 0; });
      if (!matched.length) {
        var empty = document.createElement("div");
        empty.style.padding = "6px 8px";
        empty.style.fontSize = "12px";
        empty.style.color = "var(--onera-muted)";
        empty.textContent = "No matching recordings";
        listEl.appendChild(empty);
        return;
      }
      matched.forEach(function (opt) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "onera-combobox-item" + (opt === value ? " is-selected" : "");
        btn.textContent = opt;
        btn.onclick = function () {
          value = opt;
          triggerText.textContent = opt;
          closeMenu();
          if (onSelect) onSelect(opt);
        };
        listEl.appendChild(btn);
      });
    }

    function openMenu() {
      if (!options.length) return;
      open = true;
      searchInput.value = "";
      renderList();
      menu.classList.remove("hidden");
      searchInput.focus();
    }

    function closeMenu() {
      open = false;
      menu.classList.add("hidden");
    }

    trigger.onclick = function (e) {
      e.stopPropagation();
      if (open) closeMenu();
      else openMenu();
    };
    searchInput.oninput = renderList;
    searchInput.onclick = function (e) { e.stopPropagation(); };
    document.addEventListener("click", function (e) {
      if (open && !containerEl.contains(e.target)) closeMenu();
    });

    return {
      setOptions: function (optsList, selectedVal) {
        options = (optsList || []).slice();
        value = selectedVal && options.indexOf(selectedVal) >= 0 ? selectedVal : (options[0] || "");
        triggerText.textContent = value || "(None)";
        trigger.disabled = options.length === 0;
        closeMenu();
      }
    };
  }

  function createMultiSelect(containerEl, onChange, placeholderText) {
    var allOptions = [];
    var selected = [];
    var menuOpen = false;

    var box = document.createElement("div");
    box.className = "onera-ms-box";

    var menu = document.createElement("div");
    menu.className = "onera-combobox-menu hidden";
    var search = document.createElement("input");
    search.type = "text";
    search.className = "text-input";
    search.placeholder = placeholderText || "Filter items...";
    var listEl = document.createElement("div");
    listEl.className = "onera-combobox-list";
    menu.appendChild(search);
    menu.appendChild(listEl);

    containerEl.innerHTML = "";
    containerEl.appendChild(box);
    containerEl.appendChild(menu);

    function renderBox() {
      box.innerHTML = "";
      selected.forEach(function (val) {
        var chip = document.createElement("span");
        chip.className = "onera-ms-chip";
        var lbl = document.createElement("span");
        lbl.textContent = val;
        var rm = document.createElement("button");
        rm.type = "button";
        rm.textContent = "×";
        rm.title = "Remove " + val;
        rm.onclick = function (e) {
          e.stopPropagation();
          selected = selected.filter(function (v) { return v !== val; });
          renderBox();
          if (menuOpen) renderMenu();
          if (onChange) onChange(selected.slice());
        };
        chip.appendChild(lbl);
        chip.appendChild(rm);
        box.appendChild(chip);
      });
      var addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "onera-ms-add";
      addBtn.textContent = "+ Add";
      addBtn.onclick = function (e) {
        e.stopPropagation();
        if (menuOpen) closeMenu();
        else openMenu();
      };
      box.appendChild(addBtn);
    }

    function renderMenu() {
      var q = search.value.trim().toLowerCase();
      listEl.innerHTML = "";
      var remaining = allOptions.filter(function (o) {
        return selected.indexOf(o) < 0 && (!q || o.toLowerCase().indexOf(q) >= 0);
      });
      if (!remaining.length) {
        var empty = document.createElement("div");
        empty.style.padding = "5px 8px";
        empty.style.fontSize = "11.5px";
        empty.style.color = "var(--onera-muted)";
        empty.textContent = allOptions.length ? "No remaining items" : "No items";
        listEl.appendChild(empty);
        return;
      }
      remaining.forEach(function (opt) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "onera-combobox-item";
        btn.textContent = opt;
        btn.onclick = function (e) {
          e.stopPropagation();
          if (selected.indexOf(opt) < 0) selected.push(opt);
          renderBox();
          renderMenu();
          if (onChange) onChange(selected.slice());
        };
        listEl.appendChild(btn);
      });
    }

    function openMenu() {
      menuOpen = true;
      search.value = "";
      renderMenu();
      menu.classList.remove("hidden");
      search.focus();
    }

    function closeMenu() {
      menuOpen = false;
      menu.classList.add("hidden");
    }

    search.oninput = renderMenu;
    search.onclick = function (e) { e.stopPropagation(); };
    document.addEventListener("click", function (e) {
      if (menuOpen && !containerEl.contains(e.target)) closeMenu();
    });

    return {
      setOptions: function (optsList, selList) {
        allOptions = (optsList || []).slice();
        selected = (selList || []).filter(function (v) { return allOptions.indexOf(v) >= 0; });
        renderBox();
        if (menuOpen) renderMenu();
      },
      setSelected: function (selList) {
        selected = (selList || []).filter(function (v) { return allOptions.indexOf(v) >= 0; });
        renderBox();
        if (menuOpen) renderMenu();
      },
      getSelected: function () { return selected.slice(); }
    };
  }

  function formatCellHtml(col, val) {
    if (val == null || val === "") return "<span style='color:var(--onera-muted);'>—</span>";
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

  function setSegmentedValue(containerEl, val) {
    if (!containerEl) return;
    containerEl.querySelectorAll(".segmented-btn").forEach(function (b) {
      b.classList.toggle("is-active", b.dataset.val === val);
    });
  }

  function getSegmentedValue(containerEl, fallback) {
    if (!containerEl) return fallback || "";
    var active = containerEl.querySelector(".segmented-btn.is-active");
    return active ? (active.dataset.val || fallback || "") : (fallback || "");
  }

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

  function updateAutoOptionLabel(selEl, resolvedCh, defaultLabel) {
    if (!selEl || !selEl.options || !selEl.options.length) return;
    var opt = selEl.options[0];
    if (opt && opt.value === "AUTO") {
      opt.textContent = resolvedCh ? ("Auto (" + resolvedCh + ")") : (defaultLabel || "Auto-detect");
    }
  }

  /* ====================================================================== */
  /* PLAIN-ENGLISH "HOW IT WORKS" MODALS                                    */
  /* ====================================================================== */
  var HOW_CONTENT = {
    import: {
      title: "1. Import & Targeting",
      sections: [
        {
          title: "What this step does & what you can compare",
          body: "Pairs your raw EEG recordings with their sleep scoring and event marker files, then extracts a fixed time window right before each awakening (for example, the last 10 minutes before waking up).",
          diff: "By choosing which awakening marker, window length (e.g., 2 min vs. 10 min), or experimental events to track, you can compare brain activity across dream recall vs. no recall, stimulation vs. baseline, or early vs. late-night awakenings.",
          note: "<strong>What does \"Align awakening marker to nearest Wake (W) onset\" do?</strong> If someone pressed an awakening button slightly late (or early), the end of your window could catch noisy awake movement or miss the real wake-up moment. Turning this on automatically snaps each marker to the closest scored Wake (<code>W</code>) onset within your chosen search window (default ±60 s)."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Paths &amp; Scan &amp; Load:</strong> Enter your <strong>Raw Data Path</strong> (leave <strong>Markers / Scoring Path</strong> blank if your scoring files live inside the same folder tree), then click <strong>Scan &amp; Load</strong>.",
            "<strong>Recording &amp; Sampling Rate:</strong> Pick a recording in <strong>Select Recording</strong> and verify <strong>Marker Sampling Rate (Hz)</strong> matches your file (Onera checks the file header and warns you if it differs).",
            "<strong>Awakening Marker &amp; Window:</strong> Choose the marker that marks each awakening and set <strong>Pre-Awakening Window (min)</strong> (default <code>10</code> min).",
            "<strong>Event / Stimulation Markers (Optional):</strong> Select any stimulus or trial markers so later plots can highlight them and measure how long before waking they occurred."
          ]
        }
      ]
    },
    preprocess: {
      title: "2. Signal Pre-Processing",
      sections: [
        {
          title: "What this step does & what you can verify",
          body: "Cleans every pre-awakening EEG segment before any brainwave measurements run—by optionally re-referencing, removing or repairing faulty electrodes, and filtering out slow drift and wall-outlet electrical hum.",
          diff: "Comparing the <strong>Before</strong> and <strong>After</strong> frequency curves lets you verify right away that slow sweat/movement drift (below High-Pass, default <code>0.3 Hz</code>), fast muscle noise (above Low-Pass, default <code>45 Hz</code>), and <code>50/60 Hz</code> powerline spikes (Notch) were removed while real sleep rhythms stayed intact.",
          note: "<strong>Exclude vs. Interpolate — which should I pick?</strong> Put detached or unusable sensors in <strong>Exclude Bad Channels</strong> to drop them completely. Put a noisy scalp EEG channel (with standard 10–20 naming) in <strong>Interpolate Bad Channels</strong> instead—Onera rebuilds it smoothly from clean neighboring electrodes so your scalp maps and left/right pairs stay complete."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>EEG Reference Channels:</strong> Pick reference electrodes (usually behind-the-ear mastoids like <code>M1</code>, <code>M2</code> or <code>A1</code>, <code>A2</code>) to subtract shared background noise from EEG channels only, or leave blank to keep the recording's native reference.",
            "<strong>Exclude or Interpolate Bad Channels:</strong> Drop dead channels or repair noisy scalp channels (selecting a channel in one box automatically removes it from the other).",
            "<strong>Filters &amp; Run:</strong> Review <strong>High-Pass</strong> (<code>0.3 Hz</code>), <strong>Low-Pass</strong> (<code>45 Hz</code>), and <strong>Notch</strong> (<code>50 Hz</code> in Europe / <code>60 Hz</code> in North America, or <code>0</code> for off), then click <strong>Run Signal Pre-Processing</strong>.",
            "<strong>Check Filter PSDs:</strong> Expand <strong>▸ Check Filter PSDs</strong> after running to confirm drift and powerline noise were cleanly removed."
          ]
        }
      ]
    },
    artifacts: {
      title: "3. Artifact Rejection",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Screens every awakening in short fixed blocks (default <code>4 s</code> epochs) and flags noisy segments caused by flatlines, large pops, sudden voltage jumps, or strong muscle activity so artifacts never distort your downstream spectral, spindle, or scalp-map results.",
          diff: "The <strong>Awakenings Retention</strong> chips show retained vs. rejected epoch counts for every awakening at once, while the three charts below show how cleaning reshapes the PSD curve and which criteria or channels drove the rejections.",
          note: "<strong>What do the 4 threshold sliders catch?</strong> <strong>Min Flatline</strong> catches unplugged/dead sensors (<code>&lt; 0.5 µV</code>); <strong>Max EEG PTP</strong> catches huge blinks or pops (<code>&gt; 400 µV</code>); <strong>Max Step</strong> catches sharp sudden jumps (<code>&gt; 50 µV/ms</code>); and <strong>Max EMG PTP</strong> catches chin/jaw muscle bursts (<code>&gt; 100 µV</code>)."
        },
        {
          title: "Controls & unlocking analysis",
          listTag: "ul",
          list: [
            "<strong>Threshold Sliders:</strong> Adjust <strong>Epoch Length</strong> or any of the four threshold sliders—retention counts across every awakening and the three summary charts update immediately without re-running Step 2.",
            "<strong>Awakenings Retention Chips:</strong> Click any awakening chip (<code>A#1</code>, <code>A#2</code>, ...) to inspect its before/after PSD curves and rejection breakdown.",
            "<strong>Confirm &amp; Unlock:</strong> Click <strong>✓ Confirm Artifact Rejection &amp; Unlock Analysis</strong> once you are happy with the thresholds to unlock all analysis modules below (and collapse Setup Pipeline if <strong>Auto-collapse after confirm</strong> is checked)."
          ]
        }
      ]
    },
    stages: {
      title: "Pre-Awakening Sleep Stages",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Summarizes the scored 30-second sleep stages leading up to every awakening in the recording, along with the most recent selected experimental event and how long before waking it occurred.",
          diff: "Gives a fast night-at-a-glance comparison across awakenings—showing whether a participant woke from deep <strong>N3</strong>, light <strong>N2</strong>, or <strong>REM</strong>, whether they shifted stages right before waking (<strong>Stage Sequence</strong>), and how closely a cue or stimulus preceded the awakening.",
          note: "<strong>Post-awakening guard:</strong> If the final 30-second epoch straddles the awakening marker and is scored <code>W</code>, <code>ART</code>, or unscored, Onera drops it automatically so wake movement during the report does not mask the sleep stage the participant woke from."
        },
        {
          title: "Using the table",
          listTag: "ul",
          list: [
            "<strong>Switch Active Awakening:</strong> Once Step 2 pre-processing finishes, click any row in the table to jump all analysis modules straight to that awakening.",
            "<strong>Columns:</strong> Check <strong>Last Stage at Awakening</strong>, <strong>Dominant Stage</strong>, compressed <strong>Stage Sequence</strong>, and <strong>Event Latency (MM:SS)</strong> (plus <strong>Wake Alignment (s)</strong> when Wake-onset alignment is enabled).",
            "<strong>Export Table:</strong> Use the <strong>⬇ CSV</strong> or <strong>⬇ XLSX</strong> buttons directly above the table to save this summary."
          ]
        }
      ]
    },
    hypno: {
      title: "Whole-Night Architecture (Hypnogram & YASA Statistics)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Plots the full-night sleep stage timeline aligned to clock time (when available), shades your pre-awakening windows (<code>A#1</code>, <code>A#2</code>, ...), and computes standard clinical whole-night sleep metrics via YASA.",
          diff: "Lets you see the big picture across the night—normal ~90-minute NREM–REM cycles, how much time was spent in each stage, whether awakenings clustered in early NREM vs. late REM, and overall sleep quality metrics like <strong>Sleep Efficiency (SE)</strong>, <strong>Wake After Sleep Onset (WASO)</strong>, and <strong>Sleep Fragmentation Index (SFI)</strong>."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Zoom &amp; Pan:</strong> Scroll your mouse wheel over the hypnogram to zoom into a sleep cycle, drag left/right to pan, or click <strong>Full Night</strong> to reset.",
            "<strong>Markers &amp; Clean Figures:</strong> Choose overlay markers in <strong>Markers Displayed on Hypnogram</strong>. Hover any marker tag along the top of the plot to visually <strong>rename</strong> or <strong>hide</strong> it before clicking <strong>Save PNG</strong> (<strong>↺ Reset Visuals</strong> restores them).",
            "<strong>Definitions &amp; Stats Export:</strong> Above the stats cards, click <strong>▸ Clinical Metric Definitions</strong> for plain explanations of <code>TIB</code>, <code>SPT</code>, <code>TST</code>, <code>SE</code>, <code>WASO</code>, <code>SFI</code>, and <code>SOL</code>, or download the numbers via <strong>⬇ Stats CSV / XLSX</strong>."
          ]
        }
      ]
    },
    spectral: {
      title: "Spectral Power (PSD) & Aperiodic 1/f",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Measures how much brainwave energy sits in each sleep frequency band across clean epochs (from the averaged power spectrum), then separates the smooth broadband background slope (<strong>1/f slope</strong>) from true rhythmic bumps standing out above it (<strong>periodic peaks</strong>, such as alpha or sleep spindles).",
          diff: "Reveals both classic band differences (stronger <strong>SWA</strong> in deep NREM, <strong>Spindles</strong> at <code>11–15 Hz</code>, or <strong>Alpha/Beta</strong> closer to wake) and changes in the <strong>1/f Exponent (slope)</strong>—where a steeper slope usually reflects deeper cortical synchronization (e.g., <strong>N3</strong> vs. <strong>REM</strong> or <strong>Wake</strong>).",
          note: "<strong>Why separate 1/f from periodic peaks?</strong> Raw bandpower mixes overall background tilt and genuine brain rhythms together. Fitting the 1/f line tells you whether a difference between two awakenings came from a true oscillation peak (like stronger <code>~10 Hz</code> alpha or <code>~13 Hz</code> spindles) or a broad shift across all frequencies."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Bands &amp; Power Units:</strong> Pick <strong>Clinical Sleep</strong> (<code>SWA</code>, <code>Theta</code>, <code>Alpha</code>, <code>Slow/Fast spindles</code>, <code>Beta</code>) or <strong>Standard EEG</strong>, switch between <strong>Absolute (µV²)</strong> and <strong>Relative (%)</strong> power, and choose <strong>Mean</strong> or <strong>Median</strong> aggregation (Median reduces outlier sensitivity). Note: in <em>Clinical Sleep</em>, Alpha (<code>8–12 Hz</code>) and Slow spindles (<code>11–13 Hz</code>) share <code>11–12 Hz</code>, so Relative (%) rows can total slightly above 100%.",
            "<strong>PSD &amp; 1/f Overlay:</strong> Hover the PSD curve for exact dB values, click <strong>Clean PSD (Hide Bands)</strong> to toggle band shading, or toggle <strong>Overlay Aperiodic 1/f Fit &amp; Peaks</strong> and adjust <strong>1/f Min / Max (Hz)</strong> (default <code>1–40 Hz</code>).",
            "<strong>Export Results:</strong> Save the chart with <strong>Save PNG</strong>, or download per-channel tables using the <strong>⬇ CSV / XLSX</strong> buttons right above each table."
          ]
        }
      ]
    },
    trajectory: {
      title: "Pre-Awakening Time-Course Trajectory",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Tracks how EEG frequency bands and two key sleep/arousal ratios evolve minute-by-minute approaching the awakening (<code>-T → 0 min</code>), instead of collapsing the whole window into one average.",
          diff: "Reveals dynamic changes right before waking—such as <strong>SWA/Beta</strong> (sleep depth) falling while <strong>Alpha/Theta</strong> (drowsiness/micro-arousal) or <strong>Beta</strong> climbs in the final minutes, or sudden band shifts following an experimental stimulus against the shaded 30-second sleep-stage background."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Time Bin Width &amp; Channels:</strong> Pick <strong>30 s</strong> (fine detail), <strong>60 s</strong> (balanced default), or <strong>120 s</strong> (smoother curve), and select which electrodes are averaged in <strong>EEG Channels (Mean)</strong>.",
            "<strong>Filter Curves:</strong> Click band pills under <strong>Visible Frequency Bands</strong> to show or hide individual rhythms (such as isolating <strong>SWA</strong> and <strong>Fast spindles</strong>).",
            "<strong>Markers &amp; Export:</strong> Hover markers at the top of either chart to rename or hide them (<strong>↺ Reset Markers</strong> restores them), click <strong>Save PNG</strong>, or download bin-by-bin numbers using <strong>⬇ CSV / XLSX</strong> directly above the table."
          ]
        }
      ]
    },
    micro: {
      title: "Spindles, Slow Oscillations & Coupling (YASA)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Uses YASA to automatically detect individual, discrete <strong>Sleep Spindles</strong> (brief waxing-and-waning bursts around <code>11–16 Hz</code>) and <strong>Slow Oscillations</strong> (large <code>0.3–1.5 Hz</code> slow waves) strictly inside your clean, artifact-free EEG segments, and quantifies how tightly spindles lock onto slow-wave up-states alongside scored micro-arousals (<code>+MA</code>).",
          diff: "Unlike averaged spectral power, event detection measures real burst counts per minute (<strong>Density /min</strong>), duration, amplitude, slow-wave steepness (<strong>Slope µV/s</strong>), <strong>Coupling Strength (MVL)</strong>, and preferred circular SO phase."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Spindle Frequency Band:</strong> Switch between <strong>12–15 Hz (Standard)</strong> and <strong>11–16 Hz (Broad)</strong> to include slower frontal spindles (<code>11–12 Hz</code>) and faster centroparietal spindles (<code>15–16 Hz</code>).",
            "<strong>Summary Cards &amp; Timeline:</strong> Review total counts, densities, amplitudes, and slopes above, and hover individual ticks on the timeline to inspect timing, frequency, and amplitude per channel (coral blocks mark skipped artifact epochs).",
            "<strong>SO–Spindle Coupling &amp; +MA Density:</strong> Below the main table, inspect the circular SO phase polar histogram, Mean Vector Length (<code>MVL</code>), preferred phase angle, and scored micro-arousal density (<code>/min</code>).",
            "<strong>Markers &amp; Export:</strong> Hover timeline event markers to rename or hide them, export either figure with <strong>Save PNG</strong>, or save per-channel tables using <strong>⬇ CSV / XLSX</strong>."
          ]
        }
      ]
    },
    rem: {
      title: "REM Density — Eye Movements & Phasic/Tonic REM",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Measures how active rapid eye movements are before awakening, separating bursts of movement (<strong>Phasic REM</strong>) from quiet intervals (<strong>Tonic REM</strong>), and compares the active window against your whole-night REM baseline.",
          diff: "Automatically adapts between binocular <code>LOC</code>/<code>ROC</code> anti-correlated detection (YASA) and single/bipolar <code>EOG_H</code>/<code>EOG_V</code> bandpass peak detection so different sleep lab montages work seamlessly."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Verify EOG Channels:</strong> Leave <strong>Auto-detect</strong> active or manually pick <strong>EOG Channel 1</strong> and optional <strong>EOG Channel 2 / ROC</strong>.",
            "<strong>Tune Amplitude &amp; Duration:</strong> Adjust <strong>Min Amp (µV)</strong> (default <code>50 µV</code>) and eye-movement duration bounds (<code>0.3–1.2 s</code>) if a participant has unusually large or small EOG deflection.",
            "<strong>Choose Detection Scope:</strong> Keep <strong>REM Epochs Only</strong> for standard REM sleep metrics (shows a calm notice on NREM awakenings), or switch to <strong>Full Window</strong> to inspect eye movements across the whole pre-awakening trace.",
            "<strong>Inspect Trace &amp; Export:</strong> View detected ticks, shaded phasic-REM spans, pre/post stimulus density deltas, and save the figure (<strong>Save PNG</strong>) or event table (<strong>⬇ CSV / XLSX</strong>)."
          ]
        }
      ]
    },
    complexity: {
      title: "Signal Complexity & Entropy (Dream Recall Biomarkers)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Quantifies how rich, unpredictable, and information-dense the clean pre-awakening EEG waveform is using <strong>Lempel-Ziv Complexity (LZC)</strong>, <strong>Permutation Entropy</strong>, <strong>Spectral Entropy</strong>, and time-domain <strong>Hjorth Parameters</strong>.",
          diff: "Higher cortical complexity during sleep—especially approaching awakening—tracks conscious experience and dream recall even when classical stage labels stay constant."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Inspect KPI Cards:</strong> Compare scalp-averaged LZC, Permutation Entropy, Spectral Entropy, and Hjorth Mobility/Complexity.",
            "<strong>Compare Electrodes:</strong> Use the left bar chart to see which scalp regions show the highest LZC and Spectral Entropy.",
            "<strong>Track Time-Course Approaching Awakening:</strong> Pick a <strong>Time-Course Bin Size</strong> (<code>30 s</code>, <code>60 s</code>, or <code>120 s</code>) and click metric pills to show or hide curves leading up to <code>0 min</code>.",
            "<strong>Export:</strong> Save either chart with <strong>Save PNG</strong> or download per-channel complexity metrics via <strong>⬇ CSV / XLSX</strong>."
          ]
        }
      ]
    },
    asymmetry: {
      title: "Regions, Hot Zone & Functional Connectivity (wPLI)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Pairs left/right electrodes (<code>ln(Right) − ln(Left)</code>), tracks front-to-back gradients, computes the parieto-occipital <strong>Posterior Hot-Zone Index</strong> (<code>ln(Post HF 20–45 Hz) − ln(Post SWA 1–4 Hz)</code>), and maps volume-conduction-free <strong>wPLI</strong> functional connectivity across electrodes.",
          diff: "Combines regional dreaming markers (posterior hot-zone activation vs. local slow waves) with long-range phase synchronization across sleep rhythms in one clean workspace."
        },
        {
          title: "Controls & reading the view",
          listTag: "ul",
          list: [
            "<strong>Switch Sub-Tabs:</strong> Use <strong>Asymmetry &amp; Hot Zone</strong> in the top-right header for hemispheric bars and Posterior Hot Zone KPIs, or switch to <strong>Connectivity (wPLI)</strong> for the electrode-pair heatmap.",
            "<strong>Frequency Band:</strong> Choose <code>SWA</code>, <code>Theta</code>, <code>Alpha</code>, <code>Slow spindles</code>, <code>Fast spindles</code>, or <code>Beta</code>.",
            "<strong>Export:</strong> Save any chart via <strong>Save PNG</strong> or download pair/gradient and connectivity tables using <strong>⬇ CSV / XLSX</strong>."
          ]
        }
      ]
    },
    physiology: {
      title: "Autonomic Physiology (ECG/HRV, Chin EMG & Respiration)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Automatically scans non-EEG polygraphy channels in your recording for <strong>Cardiac ECG</strong> (heart rate & HRV), <strong>Chin EMG</strong> (RMS tone, REM atonia, phasic twitches), and <strong>Respiration</strong> (breathing rate & variability), while calmly marking any absent channel without errors.",
          diff: "Reveals body arousal, dream-enacted twitches, and immediate pre- vs. post-stimulus autonomic shifts synced directly to your awakening timeline."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Verify Channel Assignments:</strong> Leave selectors on <strong>Auto-detect</strong> or override any modality manually—or set <strong>(None)</strong> to hide a channel.",
            "<strong>Review Modality Cards:</strong> Inspect per-modality KPIs and minute-by-minute time-courses aligned to the awakening at <code>0 min</code>.",
            "<strong>Check Stimulus Delta Badge:</strong> When an experimental marker falls inside the window, compare <strong>Pre → Post</strong> autonomic changes above the cards.",
            "<strong>Export:</strong> Save individual modality traces with <strong>Save PNG</strong> or export all physiological summary metrics via <strong>⬇ CSV / XLSX</strong>."
          ]
        }
      ]
    },
    topomap: {
      title: "Scalp Topographies",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Maps brainwave power across a 2D top-down view of the head (requiring at least 3 EEG channels with standard 10–20 coordinates) for the whole window, for a sliding time window, or side-by-side before and after a stimulus.",
          diff: "Shows <em>where</em> on the scalp each rhythm is concentrated—such as frontal slow waves (<code>SWA</code>), central spindles, or occipital alpha—and reveals how that spatial pattern shifts across time or immediately after an experimental stimulus.",
          note: "<strong>Fixed Scale vs. Dynamic Scale:</strong> <strong>Fixed Scale</strong> locks each band's color range across the whole pre-awakening window so color changes reflect real increases or drops over time. <strong>Dynamic Scale</strong> stretches colors to the current slice for maximum contrast—and in <strong>Split-Screen</strong> mode it pair-locks Baseline and Stimulation maps to the same range so side-by-side comparison stays valid."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Whole-Window &amp; Time-Resolved Scrubbing:</strong> Check the overall maps at the top, then pick an <strong>Integration Sub-Window Width</strong> (<code>15 s</code> to <code>240 s</code>) and click or drag along the timeline bar below to move through the pre-awakening period.",
            "<strong>Split-Screen: Pre- vs. Post-Stimulus:</strong> Enable this checkbox (when an Event/Stimulation marker exists in Step 1) to compare clean baseline vs. post-stimulus epochs side-by-side without stimulus-straddling leakage; drag the timeline edges to resize windows or toggle <strong>Lock equal widths</strong>.",
            "<strong>Inspect &amp; Save:</strong> Hover sensor dots for exact per-channel values and export maps via <strong>Save PNG</strong> or <strong>Save Topomap PNG</strong>."
          ]
        }
      ]
    },
    spectrogram: {
      title: "Time-Frequency Spectrogram",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Draws a continuous time-by-frequency heat map (<code>-T → 0 min</code> left to right, frequency in <code>Hz</code> bottom to top) across your chosen EEG channels, showing moment-by-moment power shifts (warm/red = stronger power, cool/blue = weaker power).",
          diff: "Makes short-lived sleep dynamics stand out immediately in context—such as <code>12–15 Hz</code> spindle bursts turning on and off, <code>0.5–4 Hz</code> slow-wave power fading during an arousal, <code>8–12 Hz</code> alpha emerging just before waking, or broadband vertical streaks during movement."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>EEG Channels &amp; Presets:</strong> Select specific electrodes or click <strong>Frontal-Central</strong> / <strong>All EEG</strong> (channels are averaged in linear power so opposite phases never cancel out).",
            "<strong>Time vs. Frequency Detail:</strong> Adjust <strong>STFT Window (sec)</strong> (shorter like <code>2 s</code> sharpens timing; longer like <code>6–8 s</code> sharpens frequency bands), set <strong>Max Frequency (Hz)</strong>, and choose a <strong>Colormap</strong>.",
            "<strong>Artifacts, Markers &amp; Export:</strong> Coral strips along the top edge mark rejected artifact epochs, and vertical lines mark selected events (hover to rename or hide; <strong>↺ Reset Markers</strong> restores them; <strong>Save PNG</strong> exports the figure)."
          ]
        }
      ]
    },
    export: {
      title: "Session Summary & Modular Master Export",
      sections: [
        {
          title: "What this step does & what you get",
          body: "Runs your current pre-processing, artifact thresholds, and spectral/micro-EEG settings across <strong>every awakening</strong> in the active recording and packages the selected metric tables into one unified workbook.",
          diff: "Instead of exporting one awakening or one module at a time, you get clean side-by-side rows across all awakenings (<code>A#1</code>, <code>A#2</code>, ...) plus whole-night metrics—ready for statistical analysis in R, Python, JASP, or Excel."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Choose Metric Groups:</strong> Check which sheets to include (or use <strong>Select All</strong> / <strong>Core Only</strong>).",
            "<strong>Generate / Refresh Master Export:</strong> Click <strong>🔄 Generate / Refresh Master Export (All Awakenings)</strong> to compute all awakenings with your latest settings.",
            "<strong>Preview &amp; Save:</strong> Inspect each sheet using the tabs below, choose <strong>Excel Multi-Sheet (<code>.xlsx</code>)</strong> or <strong>CSV / ZIP Bundle</strong>, and click <strong>Save to Folder</strong> or <strong>⬇ Browser Download</strong>."
          ]
        }
      ]
    },
    batch_study: {
      title: "How Batch Export Works",
      sections: [
        {
          title: "What Batch Export is for",
          body: "Batch Export is built to process and export <strong>multiple participants and nights at once</strong> into a single combined study workbook. Instead of opening and exporting each recording one by one in Single Recording mode, you apply one shared pipeline across your entire study folder while still being able to catch and fix noisy exceptions.",
          diff: "Every checked recording runs with the same targeting, reference, filter, and artifact rules, and results are merged by participant, night, and awakening—with automatic quality flags so questionable recordings stand out immediately."
        },
        {
          title: "What each part of this page does",
          listTag: "ul",
          list: [
            "<strong>1. Recordings Checklist:</strong> Scans your raw EEG and markers/scoring folders, pairs matching files automatically, tags detected participants, nights/conditions, and awakening counts, and lets you search or select/deselect specific recordings to include.",
            "<strong>2. Global Pipeline Settings &amp; QC Thresholds:</strong> Shows the shared targeting, reference, filter, and artifact rules taken from Single Recording mode (click <strong>Edit Global Settings</strong> to change them), plus the <strong>QC Flag Threshold</strong> (<code>Clean %</code> or <code>Clean Epochs</code>) that automatically flags low-quality awakenings.",
            "<strong>3. Quality Control (QC) Matrix &amp; Per-Recording Drill-Down:</strong> Updates live as recordings finish, highlighting flagged awakenings or file errors in rose. Clicking any awakening chip (e.g., <code>A#3</code>) or row opens <strong>only that recording</strong> in Single Recording mode so you can inspect its PSDs, drop or interpolate a bad channel, or tune artifact thresholds without changing your global settings—every recording-specific change is logged in an <code>Overrides_Applied</code> column.",
            "<strong>4. Combined Batch Export (<code>.xlsx</code> &amp; <code>.csv</code>):</strong> Combines all selected participants and metric sheets (QC summary, whole-night stats, stages, bandpower, 1/f, trajectory, spindles/SO, coupling, REM density, complexity, asymmetry/hot zone, wPLI connectivity, and physiology) into one study workbook; Excel export shades any still-flagged QC rows in muted rose."
          ]
        },
        {
          title: "Step-by-step workflow",
          listTag: "ol",
          list: [
            "<strong>Scan &amp; select recordings:</strong> Enter your <strong>Raw Data Directory</strong> (leave <strong>Markers / Scoring Directory</strong> blank if both live in the same folder tree), click <strong>Scan Study Folders</strong>, and keep the recordings you want checked in the table.",
            "<strong>Verify Global Settings &amp; QC Thresholds:</strong> Check the summary pills in Section 2 (click <strong>Edit Global Settings</strong> if you need to adjust channels, filters, or awakening markers in Single Recording mode) and set your <strong>Clean %</strong> / <strong>Clean Epochs</strong> limits.",
            "<strong>Run Batch Analysis:</strong> Click <strong>▶ Run Batch Analysis</strong> and watch the live progress bar and QC Matrix fill in recording by recording.",
            "<strong>Inspect &amp; fix exceptions (optional):</strong> Switch the QC Matrix filter to <strong>Flagged / Errors Only</strong>, click any flagged chip (e.g., <code>A#3</code>) to fix just that recording, and click <strong>← Back to Batch Export</strong> to recalculate it cleanly.",
            "<strong>Export the combined study workbook:</strong> Choose which study sheets and format (<code>.xlsx</code> or <code>.csv / .zip</code>) to include in Section 4, preview the tabs, and click <strong>Save to Folder</strong> or <strong>⬇ Browser Download</strong>."
          ]
        }
      ]
    },
    group_figures: {
      title: "How Group Figures Works",
      sections: [
        {
          title: "Participant-First Grand Averaging (Anti-Pseudoreplication)",
          body: "Different participants often contribute different numbers of awakenings (for example, 1 vs. 6 awakenings). Simply pooling all awakenings together would let one noisy or prolific sleeper dominate the group curve.",
          diff: "Group Figures strictly averages awakenings <strong>within each participant per condition first</strong>, and then computes the grand mean and <strong>±SEM / ±95% CI</strong> across participants. Every legend displays both counts (e.g., <code>n = 12 participants, 31 awakenings</code>)."
        },
        {
          title: "QC Filtering, Stage Subsets & Difference Maps",
          listTag: "ul",
          list: [
            "<strong>Exclude QC-Flagged Awakenings (ON by default):</strong> Automatically drops any awakening flagged in the QC Matrix and reflects every manual drill-down override or channel fix you made.",
            "<strong>Group By &amp; Stage Filter:</strong> Group by experimental event marker, sleep stage (N2/N3/REM), night/condition tag, or overall grand mean—and optionally restrict to NREM Only, REM Only, N2, or N3.",
            "<strong>Difference Maps:</strong> When two or more conditions exist, Topomaps, Spectrograms, and wPLI Connectivity automatically compute a zero-centered <code>Condition A − Condition B</code> contrast panel.",
            "<strong>Biomarker Comparison &amp; Paired Dots:</strong> Plots condition means with individual participant dots and subtle connecting lines whenever the same participant appears in multiple conditions.",
            "<strong>APA 7th Export &amp; Stats Tables:</strong> Click <strong>Save Figure ▾</strong> for publication-ready 300 DPI PNG or Vector SVG, or download the participant-level summary statistics table in <code>.csv</code> or <code>.xlsx</code>."
          ]
        }
      ]
    }
  };

  function openHowModal(key) {
    var info = HOW_CONTENT[key] || HOW_CONTENT.import;
    $("how_modal_title").textContent = info.title;
    var html = (info.sections || []).map(function (sec) {
      var inner = "";
      if (sec.body) inner += "<p>" + sec.body + "</p>";
      if (sec.diff) inner += "<p><strong>What you can see:</strong> " + sec.diff + "</p>";
      if (sec.note) inner += "<div class='how-subnote'>" + sec.note + "</div>";
      if (sec.list && sec.list.length) {
        var tag = sec.listTag === "ol" ? "ol" : "ul";
        var itemsHtml = sec.list.map(function (item) { return "<li>" + item + "</li>"; }).join("");
        inner += "<" + tag + " class='how-modes-list'>" + itemsHtml + "</" + tag + ">";
      }
      return "<div class='how-item'><div class='how-item-title'>" + sec.title + "</div>" + inner + "</div>";
    }).join("");
    $("how_modal_body").innerHTML = html;
    $("how_modal").classList.remove("hidden");
  }

  function closeHowModal() {
    $("how_modal").classList.add("hidden");
  }

  function getRecLabel() {
    return (state.overview && state.overview.current_recording_label) || "Recording";
  }

  function getAwakeSubtitle(extra) {
    var base = "Recording: " + getRecLabel() + " | Awakening #" + (state.activeSegmentIdx + 1);
    return extra ? (base + " | " + extra) : base;
  }

  var recCombo = null;
  var eventMarkersMs = null;
  var hypnoMarkersMs = null;
  var refChannelsMs = null;
  var badChannelsMs = null;
  var interpChannelsMs = null;
  var tfrChanMs = null;
  var trajChanMs = null;
  var gfChanMs = null;

  /* ====================================================================== */
  /* OVERVIEW & PREPROCESSING RENDERING                                     */
  /* ====================================================================== */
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
    recCombo.setOptions(state.recordingsList, ov.current_recording_id);
    syncParticipantBarSelector(state.recordingsList, ov.current_recording_id);
    $("fs_input").value = ov.fs || 500;

    $("recording_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(ov.current_recording_label || "—") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Raw EEG:</span> <strong>" + escHtml(ov.raw_name || ov.vhdr_name || "Unpaired") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Header FS:</span> <strong>" + (ov.detected_session_fs ? (ov.detected_session_fs + " Hz") : "Auto (500 Hz)") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakenings:</span> <strong>" + (ov.n_awakenings || 0) + "</strong></span>";

    var lbls = ov.all_unique_labels || [];
    $("recording_marker_pills").innerHTML = lbls.length
      ? ("<span class='field-label' style='margin-right:4px;'>Detected Markers:</span>" +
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
    eventMarkersMs.setOptions(lbls, tc.event_markers || []);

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

    hypnoMarkersMs.setOptions(ov.current_night_labels || [], tc.hypno_markers || []);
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
    refChannelsMs.setOptions(chs, pCfg.ref_channels || []);
    badChannelsMs.setOptions(chs, pCfg.bad_channels || []);
    interpChannelsMs.setOptions(chs, pCfg.interp_channels || []);
    $("l_freq_input").value = pCfg.l_freq != null ? pCfg.l_freq : 0.3;
    $("h_freq_input").value = pCfg.h_freq != null ? pCfg.h_freq : 45;
    $("notch_freq_input").value = pCfg.notch_freq != null ? pCfg.notch_freq : 50;
    $("prep_stale_badge").classList.toggle("hidden", !ov.preprocessed_stale);
    if (state.pipelineCollapsed) updatePipelineRibbon();

    if (!ov.has_preprocessed) {
      hidePostPreprocessSections(Boolean(opts.preserveWorkspace));
    } else {
      syncWorkspaceModules();
    }
  }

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

  function renderStagesTable(stTable) {
    if (!stTable || !stTable.rows || !stTable.rows.length) {
      $("stages_empty_callout").classList.remove("hidden");
      $("stages_table_wrap").innerHTML = "";
    } else {
      $("stages_empty_callout").classList.add("hidden");
      renderDataTable($("stages_table_wrap"), stTable, {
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
        "<span class='kpi-val'>" + escHtml(row[k[0]]) + " <span style='font-size:11.5px;font-weight:600;color:var(--onera-muted);'>" + k[2] + "</span></span>" +
        "<span class='kpi-sub'>" + escHtml(k[1]) + "</span>";
      kpiGrid.appendChild(card);
    });
    renderDataTable($("yasa_stats_table_wrap"), statsTable, { pageSize: 5 });
  }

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

  function confirmArtifactRejection() {
    if (!state.preprocessed) return;
    if (!state.artifactsConfirmed) {
      state.artifactsConfirmed = true;
      syncArtifactConfirmUI();
      syncWorkspaceModules();
      updatePipelineRibbon();
      if ($("auto_collapse_pipeline_chk") && $("auto_collapse_pipeline_chk").checked && !state.drilldownRecKey) {
        setPipelineCollapsed(true);
      }
    } else {
      setPipelineCollapsed(true);
    }
  }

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
      setPipelineCollapsed(false);
      setMicroLoading(false);
    }
    $("artifacts_section").classList.add("hidden");
    $("prep_summary_callout").classList.add("hidden");
    $("prep_interp_notice").classList.add("hidden");
    $("toggle_filter_psds_btn").classList.add("hidden");
    $("filter_val_grid").classList.add("hidden");
    if ($("prep_collapsed_status")) $("prep_collapsed_status").classList.add("hidden");
    syncArtifactConfirmUI();
    syncWorkspaceModules();
  }

  function showPostPreprocessSections() {
    state.preprocessed = true;
    $("artifacts_section").classList.remove("hidden");
    syncArtifactConfirmUI();
  }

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
      syncSliderTrack($(id));
    });

    var spCfg = res.spectral_config || {};
    if (spCfg.band_preset) $("band_preset_select").value = spCfg.band_preset;
    state.powerNorm = spCfg.power_norm || "Absolute (µV²)";
    state.psdAgg = spCfg.psd_agg || "Mean across epochs";
    setSegmentedValue($("power_norm_seg"), state.powerNorm);
    setSegmentedValue($("psd_agg_seg"), state.psdAgg);

    var apCfg = res.aperiodic_config || {};
    if (apCfg.fmin != null) $("ap_fmin_input").value = apCfg.fmin;
    if (apCfg.fmax != null) $("ap_fmax_input").value = apCfg.fmax;

    var trCfg = res.trajectory_config || {};
    if (trCfg.bin_sec != null) {
      state.trajBinSec = Number(trCfg.bin_sec) || 60;
      setSegmentedValue($("traj_bin_seg"), String(state.trajBinSec));
    }

    var miCfg = res.micro_config || {};
    if (miCfg.sp_fmin != null && miCfg.sp_fmax != null) {
      state.microSpBand = miCfg.sp_fmin + "-" + miCfg.sp_fmax;
      setSegmentedValue($("micro_sp_band_seg"), state.microSpBand);
    }

    if (res.all_channels && res.all_channels.length) {
      state.allChannels = res.all_channels;
    } else if (res.artifacts && res.artifacts.eeg_channels) {
      state.allChannels = res.artifacts.eeg_channels;
    }
    var allCh = state.allChannels || [];

    var remCfg = res.rem_config || {};
    populateOptionalChannelSelect($("rem_ch1_select"), allCh, remCfg.eog_ch1 || "AUTO", false, "Auto-detect");
    populateOptionalChannelSelect($("rem_ch2_select"), allCh, remCfg.eog_ch2 || "AUTO", true, "Auto-detect");
    if ($("rem_min_amp_input")) $("rem_min_amp_input").value = remCfg.min_amp_uv != null ? remCfg.min_amp_uv : 50;
    if ($("rem_dur_min_input")) $("rem_dur_min_input").value = remCfg.dur_min != null ? remCfg.dur_min : 0.3;
    if ($("rem_dur_max_input")) $("rem_dur_max_input").value = remCfg.dur_max != null ? remCfg.dur_max : 1.2;
    setSegmentedValue($("rem_scope_seg"), remCfg.rem_only === false ? "full" : "rem");

    var compCfg = res.complexity_config || {};
    if (compCfg.bin_sec != null) {
      state.compBinSec = Number(compCfg.bin_sec) || 60;
      setSegmentedValue($("comp_bin_seg"), String(state.compBinSec));
    }

    var wCfg = res.wpli_config || {};
    if (wCfg.band) {
      state.wpliBand = wCfg.band;
      setSegmentedValue($("wpli_band_seg"), state.wpliBand);
    }

    var pCfg = res.physiology_config || {};
    populateOptionalChannelSelect($("phys_ecg_select"), allCh, pCfg.ecg_ch || "AUTO", true, "Auto-detect");
    populateOptionalChannelSelect($("phys_emg_select"), allCh, pCfg.emg_ch || "AUTO", true, "Auto-detect");
    populateOptionalChannelSelect($("phys_resp_select"), allCh, pCfg.resp_ch || "AUTO", true, "Auto-detect");

    renderArtifactsPayload(res.artifacts);
    renderSpectralPayload(res.spectral);
    syncTopoControlsFromState(res.topo_config, res.artifacts);
    syncTfrControlsFromState(res.tfr_config, res.artifacts);
    if (trajChanMs && res.artifacts && res.artifacts.eeg_channels) {
      trajChanMs.setOptions(res.artifacts.eeg_channels, trCfg.channels || res.artifacts.eeg_channels);
    }

    if (state.overview && state.overview.summary_table) {
      renderStagesTable(state.overview.summary_table);
    }

    markAllPostPrepDirty();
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
      setPipelineCollapsed(false);
    }
    syncArtifactConfirmUI();
    syncWorkspaceModules();
    updatePipelineRibbon();
    updateDrilldownBanner();

    if (keepSel && state.pipelineCollapsed) {
      setPipelineCollapsed(true);
    } else {
      setTimeout(function () {
        if (charts.artBefore) charts.artBefore.setTheme(currentTheme);
        if (charts.artAfter) charts.artAfter.setTheme(currentTheme);
        if (charts.artBar) charts.artBar.setTheme(currentTheme);
      }, 40);
      if (fromLiveJob || fromDrill) {
        var artEl = $("artifacts_section");
        if (artEl) {
          setTimeout(function () { artEl.scrollIntoView({ behavior: "smooth", block: "start" }); }, 120);
        }
      }
    }
  }

  function syncAwakeningNavButtons() {
    var isSingle = state.viewScope === "single";
    if ($("nav_prev_awake_btn")) $("nav_prev_awake_btn").disabled = !isSingle || state.activeSegmentIdx <= 0;
    if ($("nav_next_awake_btn")) $("nav_next_awake_btn").disabled = !isSingle || state.activeSegmentIdx >= state.nAwakenings - 1;
    if ($("nav_awake_select")) $("nav_awake_select").disabled = !isSingle;
  }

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
        "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(getRecLabel()) + "</strong></span>" +
        "<span class='meta-pill is-sky'><span class='meta-pill-lbl'>Scope:</span> <strong>" + (state.viewScope === "mean" ? "Mean (All)" : "By Condition") + "</strong></span>";
      $("spectral_psd_title").textContent = "Within-Subject Average PSD (" + (state.viewScope === "mean" ? "All Clean Awakenings" : "By Condition") + ")";
      charts.spectralPsd.setMultiData(res.curves || [], res.bands || [], { err_label: res.err_label || "±SEM" });

      var apSum = res.aperiodic_summary || [];
      if (apSum.length) {
        $("aperiodic_panel").classList.remove("hidden");
        renderKpiCards($("aperiodic_kpi_grid"), apSum.map(function (a) {
          return {
            lbl: "1/f Exponent — " + a.condition,
            val: (a.exponent_mean != null ? a.exponent_mean : "—") + (a.exponent_err != null ? (" ± " + a.exponent_err) : ""),
            sub: "Offset: " + (a.offset_mean != null ? a.offset_mean : "—") + " · " + a.n_awakenings + " aw"
          };
        }));
        var tbl = res.stats_table || {};
        renderDataTable($("spectral_table_wrap"), tbl, { paginate: false });
        renderDataTable($("aperiodic_table_wrap"), tbl, { paginate: false });
      }
    }).catch(function () {});
  }

  /* ====================================================================== */
  /* ARTIFACT REJECTION & ALL-AWAKENINGS SUMMARY                            */
  /* ====================================================================== */
  function renderArtifactsPayload(art) {
    state.lastArtPayload = art || null;
    updateDrilldownBanner();
    var bar = $("artifact_awakenings_bar");
    var diagLine = $("artifact_diag_line");

    if (!art || art.status !== "ok") {
      if (bar) bar.innerHTML = "";
      if (diagLine) diagLine.innerHTML = "<span>No epochs available</span>";
      state.rejectedIntervals = [];
      updatePipelineRibbon();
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
    updatePipelineRibbon();
  }

  /* ====================================================================== */
  /* SPECTRAL & 1/f APERIODIC                                               */
  /* ====================================================================== */
  function renderSpectralPayload(spec) {
    state.lastSpectralPayload = spec || null;
    if (!spec || spec.status !== "ok") {
      $("spectral_empty_callout").classList.remove("hidden");
      $("spectral_meta_pills").innerHTML = "";
      $("spectral_table_wrap").innerHTML = "";
      $("spectral_psd_card").classList.add("hidden");
      $("aperiodic_panel").classList.add("hidden");
      return;
    }
    $("spectral_empty_callout").classList.add("hidden");
    $("spectral_psd_card").classList.remove("hidden");

    var firstRow = (spec.table && spec.table.rows && spec.table.rows[0]) || {};
    var freqResTxt = firstRow.FreqRes != null ? (firstRow.FreqRes + " Hz") : "";
    $("spectral_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(firstRow.Recording || getRecLabel()) + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakening:</span> <strong>#" + escHtml(spec.awakening_num) + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Metric:</span> <strong>" + escHtml(spec.power_norm || "") + "</strong></span>" +
      (freqResTxt ? "<span class='meta-pill'><span class='meta-pill-lbl'>FreqRes:</span> <strong>" + escHtml(freqResTxt) + "</strong></span>" : "");

    var omitCols = { Recording: true, Awakening: true, Metric: true, FreqRes: true, Relative: true };
    var dispCols = (spec.table.columns || []).filter(function (c) { return !omitCols[c]; });
    renderDataTable($("spectral_table_wrap"), { columns: dispCols, rows: spec.table.rows || [] }, { pageSize: 25, paginate: false });

    $("spectral_psd_title").textContent =
      "Average Power Spectral Density — " + spec.psd_agg + " (Awakening #" + spec.awakening_num + " · Clean Epochs: " + spec.n_clean + ")";
    charts.spectralPsd.setData(spec.psd_curve, spec.selected_bands || [], null);
  }

  function scheduleAperiodicCompute(delayMs) {
    clearTimeout(state.aperiodicTimer);
    state.aperiodicTimer = setTimeout(function () {
      if (!state.preprocessed) return;
      var seq = ++state.lastAperiodicReqSeq;
      var fmin = Number($("ap_fmin_input").value) || 1.0;
      var fmax = Number($("ap_fmax_input").value) || 40.0;
      apiJson("/api/spectral/aperiodic", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fmin: fmin, fmax: fmax })
      }).then(function (res) {
        if (seq !== state.lastAperiodicReqSeq) return;
        renderAperiodicPayload(res);
      }).catch(function () {});
    }, delayMs || 0);
  }

  function renderAperiodicPayload(ap) {
    state.lastAperiodicPayload = ap || null;
    var showOverlay = $("aperiodic_overlay_chk").checked;
    if (!ap || ap.status !== "ok") {
      $("aperiodic_panel").classList.add("hidden");
      charts.spectralPsd.setAperiodicOverlay(null, false);
      return;
    }
    $("aperiodic_panel").classList.remove("hidden");
    charts.spectralPsd.setAperiodicOverlay(ap.overlay, showOverlay);

    var sum = ap.summary || {};
    var p0 = sum.primary_peak;
    var peakStr = p0 ? (p0.cf_hz + " Hz (" + (p0.power_db >= 0 ? "+" : "") + p0.power_db + " dB)") : "None";
    var kpis = [
      { lbl: "1/f Exponent (Slope)", val: sum.mean_exponent, sub: "Channel mean: " + sum.ch_mean_exponent },
      { lbl: "1/f Offset", val: sum.mean_offset, sub: "Log10 power @ 1 Hz" },
      { lbl: "Model Fit (R²)", val: sum.mean_r2, sub: "Range " + sum.fmin + "–" + sum.fmax + " Hz" },
      { lbl: "Primary Periodic Peak", val: peakStr, sub: sum.n_peaks_mean + " peak(s) detected" }
    ];
    var grid = $("aperiodic_kpi_grid");
    grid.innerHTML = "";
    kpis.forEach(function (k) {
      var card = document.createElement("div");
      card.className = "kpi-card";
      card.innerHTML =
        "<span class='kpi-lbl'>" + escHtml(k.lbl) + "</span>" +
        "<span class='kpi-val' style='font-size:15.5px;'>" + escHtml(k.val != null ? k.val : "—") + "</span>" +
        "<span class='kpi-sub'>" + escHtml(k.sub) + "</span>";
      grid.appendChild(card);
    });

    var omit = { Recording: true, Awakening: true, Fit_Range_Hz: true };
    var cols = (ap.table.columns || []).filter(function (c) { return !omit[c]; });
    renderDataTable($("aperiodic_table_wrap"), { columns: cols, rows: ap.table.rows || [] }, { paginate: false });
  }

  /* ====================================================================== */
  /* TRAJECTORY, MICRO-ARCHITECTURE & ASYMMETRY                             */
  /* ====================================================================== */
  function scheduleTrajectoryCompute(delayMs) {
    clearTimeout(state.trajTimer);
    state.trajTimer = setTimeout(function () {
      if (!state.preprocessed) return;
      if (state.viewScope !== "single") {
        fetchWithinSubjectModule("trajectory", { metric: state.wsTrajMetric || "SWA" }).then(function (res) {
          if (!res) return;
          if (res.status !== "ok") {
            $("traj_empty_callout").textContent = res.message || "No clean trajectory data.";
            $("traj_empty_callout").classList.remove("hidden");
            $("traj_plots_grid").classList.add("hidden");
            $("traj_table_wrap").innerHTML = "";
            return;
          }
          $("traj_empty_callout").classList.add("hidden");
          $("traj_plots_grid").classList.remove("hidden");
          if (res.mode === "mean") {
            var bNames = res.band_names || [];
            if (!state.trajVisibleBands) state.trajVisibleBands = bNames.slice(0, 4);
            var tWrap = $("traj_band_toggles");
            tWrap.innerHTML = "";
            bNames.forEach(function (bn) {
              var active = state.trajVisibleBands.indexOf(bn) >= 0;
              var btn = document.createElement("button");
              btn.type = "button";
              btn.className = "btn btn-sm" + (active ? " btn-sky" : "");
              btn.textContent = bn;
              btn.onclick = function () {
                var idx = state.trajVisibleBands.indexOf(bn);
                if (idx >= 0) { if (state.trajVisibleBands.length > 1) state.trajVisibleBands.splice(idx, 1); }
                else state.trajVisibleBands.push(bn);
                charts.trajBands.setData(res, state.trajVisibleBands);
                btn.classList.toggle("btn-sky", state.trajVisibleBands.indexOf(bn) >= 0);
              };
              tWrap.appendChild(btn);
            });
            $("traj_bands_title").textContent = "Mean Bandpower Evolution (±SEM, " + (res.meta ? res.meta.n_awakenings_clean : "") + " awakenings)";
            charts.trajBands.setData(res, state.trajVisibleBands);
            charts.trajRatios.setData(res);
            renderDataTable($("traj_table_wrap"), res.table || { columns: [], rows: [] }, { pageSize: 15 });
          } else {
            var metrics = ["SWA", "Theta", "Alpha", "Slow spindles", "Fast spindles", "Beta", "SWA/Beta", "Alpha/Theta"];
            var tWrap2 = $("traj_band_toggles");
            tWrap2.innerHTML = "";
            metrics.forEach(function (m) {
              var btn2 = document.createElement("button");
              btn2.type = "button";
              btn2.className = "btn btn-sm" + (state.wsTrajMetric === m ? " btn-sky" : "");
              btn2.textContent = m;
              btn2.onclick = function () {
                state.wsTrajMetric = m;
                scheduleTrajectoryCompute(10);
              };
              tWrap2.appendChild(btn2);
            });
            $("traj_bands_title").textContent = state.wsTrajMetric + " Evolution by Condition (±SEM)";
            charts.trajBands.setData(res.plot_data, null);
            renderDataTable($("traj_table_wrap"), res.stats_table || { columns: [], rows: [] }, { pageSize: 15 });
          }
        }).catch(function () {});
        return;
      }
      var seq = ++state.lastTrajReqSeq;
      apiJson("/api/trajectory/compute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bin_sec: state.trajBinSec,
          channels: trajChanMs ? trajChanMs.getSelected() : []
        })
      }).then(function (res) {
        if (seq !== state.lastTrajReqSeq) return;
        renderTrajectoryPayload(res);
      }).catch(function () {});
    }, delayMs || 0);
  }

  function renderTrajectoryPayload(res) {
    state.lastTrajPayload = res || null;
    if (!res || res.status !== "ok") {
      $("traj_empty_callout").classList.remove("hidden");
      $("traj_plots_grid").classList.add("hidden");
      $("traj_table_wrap").innerHTML = "";
      return;
    }
    $("traj_empty_callout").classList.add("hidden");
    $("traj_plots_grid").classList.remove("hidden");

    var bNames = res.band_names || [];
    if (!state.trajVisibleBands) {
      state.trajVisibleBands = bNames.slice(0, 4);
    } else {
      state.trajVisibleBands = state.trajVisibleBands.filter(function (b) { return bNames.indexOf(b) >= 0; });
      if (!state.trajVisibleBands.length) state.trajVisibleBands = bNames.slice(0, 4);
    }

    var tWrap = $("traj_band_toggles");
    tWrap.innerHTML = "";
    bNames.forEach(function (bn) {
      var active = state.trajVisibleBands.indexOf(bn) >= 0;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-sm" + (active ? " btn-sky" : "");
      btn.textContent = bn;
      btn.onclick = function () {
        var idx = state.trajVisibleBands.indexOf(bn);
        if (idx >= 0) {
          if (state.trajVisibleBands.length > 1) state.trajVisibleBands.splice(idx, 1);
        } else {
          state.trajVisibleBands.push(bn);
        }
        renderTrajectoryPayload(state.lastTrajPayload);
      };
      tWrap.appendChild(btn);
    });

    $("traj_bands_title").textContent =
      "Bandpower Evolution (" + res.bin_sec + "s bins, " + res.unit + " · Awakening #" + res.awakening_num + ")";
    charts.trajBands.setData(res, state.trajVisibleBands);
    charts.trajRatios.setData(res);

    var omit = { Recording: true, Awakening: true };
    var cols = (res.table.columns || []).filter(function (c) { return !omit[c]; });
    renderDataTable($("traj_table_wrap"), { columns: cols, rows: res.table.rows || [] }, { pageSize: 15 });
  }

  function setMicroLoading(isLoading, msg) {
    var content = $("micro_results_content");
    var overlay = $("micro_loading_overlay");
    var txt = $("micro_loading_text");
    if (content) content.classList.toggle("is-loading", Boolean(isLoading));
    if (overlay) overlay.classList.toggle("hidden", !isLoading);
    if (msg && txt) txt.textContent = msg;
  }

  function computeMicroNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      setMicroLoading(true, "Aggregating Spindles & Slow Oscillations...");
      fetchWithinSubjectModule("micro", { biomarker: state.wsMicroBiomarker || "spindle_density" }).then(function (res) {
        setMicroLoading(false);
        if (!res) return;
        if (res.status !== "ok") {
          $("micro_empty_callout").textContent = res.message || "No clean awakenings available.";
          $("micro_empty_callout").classList.remove("hidden");
          $("micro_timeline_card").classList.add("hidden");
          return;
        }
        $("micro_empty_callout").classList.add("hidden");
        $("micro_timeline_card").classList.remove("hidden");
        if ($("micro_timeline_canvas")) $("micro_timeline_canvas").classList.add("hidden");
        if ($("micro_ws_canvas")) $("micro_ws_canvas").classList.remove("hidden");
        if ($("micro_timeline_leg")) $("micro_timeline_leg").classList.add("hidden");
        if ($("micro_ws_metric_select")) $("micro_ws_metric_select").classList.remove("hidden");
        if ($("micro_timeline_title")) $("micro_timeline_title").textContent = "Within-Subject Spindles & SO Comparison";
        if (charts.microWs) charts.microWs.setData(res.plot_data, false);
        var tbl = res.summary_table || res.stats_table || {};
        renderDataTable($("micro_table_wrap"), tbl, { paginate: false });
        var cPanels = res.coupling_panels || [];
        if (cPanels.length && charts.couplingPolar) {
          if ($("micro_coupling_panel")) $("micro_coupling_panel").classList.remove("hidden");
          charts.couplingPolar.setData(cPanels[0]);
        }
      }).catch(function () { setMicroLoading(false); });
      return;
    }
    if ($("micro_timeline_canvas")) $("micro_timeline_canvas").classList.remove("hidden");
    if ($("micro_ws_canvas")) $("micro_ws_canvas").classList.add("hidden");
    if ($("micro_timeline_leg")) $("micro_timeline_leg").classList.remove("hidden");
    if ($("micro_ws_metric_select")) $("micro_ws_metric_select").classList.add("hidden");
    if ($("micro_timeline_title")) $("micro_timeline_title").textContent = "Detected Spindles & Slow Oscillations Timeline (Clean Epochs Only)";
    var seq = ++state.lastMicroReqSeq;
    var parts = state.microSpBand.split("-");
    var spLo = Number(parts[0]) || 12;
    var spHi = Number(parts[1]) || 15;
    setMicroLoading(true, "Detecting Spindles & Slow Oscillations...");
    apiJson("/api/micro/compute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sp_fmin: spLo, sp_fmax: spHi })
    }).then(function (res) {
      if (seq !== state.lastMicroReqSeq) return;
      renderMicroPayload(res);
    }).catch(function () {
      if (seq === state.lastMicroReqSeq) setMicroLoading(false);
    });
  }

  function renderMicroPayload(res) {
    setMicroLoading(false);
    state.lastMicroPayload = res || null;
    if (!res || res.status !== "ok") {
      $("micro_empty_callout").textContent = (res && res.message) || "No clean epochs available for spindle & slow-wave detection.";
      $("micro_empty_callout").classList.remove("hidden");
      $("micro_kpi_grid").innerHTML = "";
      $("micro_timeline_card").classList.add("hidden");
      $("micro_table_wrap").innerHTML = "";
      if ($("micro_coupling_panel")) $("micro_coupling_panel").classList.add("hidden");
      return;
    }
    $("micro_empty_callout").classList.add("hidden");
    $("micro_timeline_card").classList.remove("hidden");
    if ($("micro_coupling_panel")) $("micro_coupling_panel").classList.remove("hidden");

    var s = res.summary || {};
    $("micro_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakening:</span> <strong>#" + res.awakening_num + "</strong></span>" +
      "<span class='meta-pill is-sage'><span class='meta-pill-lbl'>Clean EEG:</span> <strong>" + s.clean_dur_min + " min</strong></span>";

    var kpis = [
      { lbl: "Spindles (Total)", val: s.total_spindles, sub: s.sp_range },
      { lbl: "Spindle Density", val: (s.mean_sp_density != null ? s.mean_sp_density + " /min" : "—"), sub: "Mean across channels" },
      { lbl: "Spindle Amplitude", val: (s.mean_sp_amp != null ? s.mean_sp_amp + " µV" : "—"), sub: "Mean peak-to-peak" },
      { lbl: "Spindle Frequency", val: (s.mean_sp_freq != null ? s.mean_sp_freq + " Hz" : "—"), sub: "Mean center freq" },
      { lbl: "Slow Waves (Total)", val: s.total_sw, sub: "0.3–1.5 Hz" },
      { lbl: "SW Density", val: (s.mean_sw_density != null ? s.mean_sw_density + " /min" : "—"), sub: "Mean across channels" },
      { lbl: "SW PTP Amplitude", val: (s.mean_sw_ptp != null ? s.mean_sw_ptp + " µV" : "—"), sub: "Mean peak-to-peak" },
      { lbl: "SW Slope", val: (s.mean_sw_slope != null ? s.mean_sw_slope + " µV/s" : "—"), sub: "Mean downward slope" }
    ];
    var grid = $("micro_kpi_grid");
    grid.innerHTML = "";
    kpis.forEach(function (k) {
      var card = document.createElement("div");
      card.className = "kpi-card";
      card.innerHTML =
        "<span class='kpi-lbl'>" + escHtml(k.lbl) + "</span>" +
        "<span class='kpi-val' style='font-size:15.5px;'>" + escHtml(k.val) + "</span>" +
        "<span class='kpi-sub'>" + escHtml(k.sub) + "</span>";
      grid.appendChild(card);
    });

    charts.microTimeline.setData(res);

    var omit = { Recording: true, Awakening: true, Clean_Dur_min: true };
    var cols = (res.table.columns || []).filter(function (c) { return !omit[c]; });
    renderDataTable($("micro_table_wrap"), { columns: cols, rows: res.table.rows || [] }, { paginate: false });
    renderMicroCouplingPanel(res.coupling || null);
  }

  function renderKpiCards(gridEl, items) {
    if (!gridEl) return;
    gridEl.innerHTML = "";
    (items || []).forEach(function (k) {
      var card = document.createElement("div");
      card.className = "kpi-card";
      card.innerHTML =
        "<span class='kpi-lbl'>" + escHtml(k.lbl) + "</span>" +
        "<span class='kpi-val' style='font-size:15.5px;'>" + escHtml(k.val) + "</span>" +
        "<span class='kpi-sub'>" + escHtml(k.sub) + "</span>";
      gridEl.appendChild(card);
    });
  }

  function renderMicroCouplingPanel(coupling) {
    var panel = $("micro_coupling_panel");
    if (!panel) return;
    if (!coupling || !coupling.summary) {
      panel.classList.add("hidden");
      return;
    }
    panel.classList.remove("hidden");
    var s = coupling.summary;
    renderKpiCards($("coupling_kpi_grid"), [
      {
        lbl: "Coupled Spindles",
        val: (s.coupled_spindles != null ? (s.coupled_spindles + " (" + (s.coupled_pct != null ? s.coupled_pct : 0) + "%)") : "—"),
        sub: "of " + (s.total_spindles != null ? s.total_spindles : 0) + " spindles"
      },
      {
        lbl: "Coupling Strength (MVL)",
        val: (s.mvl != null ? Number(s.mvl).toFixed(3) : "—"),
        sub: "Mean Vector Length"
      },
      {
        lbl: "Preferred SO Phase",
        val: (s.preferred_phase_deg != null ? (s.preferred_phase_deg + "°") : "—"),
        sub: s.preferred_phase_zone || "SO cycle phase"
      },
      {
        lbl: "Micro-Arousals (+MA)",
        val: (s.recording_has_ma ? (s.ma_count + " (" + (s.ma_density_per_min != null ? s.ma_density_per_min : 0) + " /min)") : "N/A"),
        sub: s.recording_has_ma ? "Scored +MA events" : "No +MA tags in scoring"
      }
    ]);
    if (charts.couplingPolar) {
      charts.couplingPolar.setData(coupling.histogram || null);
    }
    var tbl = coupling.table || {};
    var omit = { Recording: true, Awakening: true };
    var cols = (tbl.columns || []).filter(function (c) { return !omit[c]; });
    renderDataTable($("coupling_table_wrap"), { columns: cols, rows: tbl.rows || [] }, { paginate: false });
  }

  /* ====================================================================== */
  /* REM DENSITY, COMPLEXITY, HOT ZONE, wPLI & AUTONOMIC PHYSIOLOGY         */
  /* ====================================================================== */
  function scheduleRemCompute(delayMs) {
    clearTimeout(state.remTimer);
    state.remTimer = setTimeout(computeRemNow, delayMs == null ? 120 : delayMs);
  }

  function computeRemNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      fetchWithinSubjectModule("rem", { biomarker: state.wsRemBiomarker || "rem_density_per_min" }).then(function (res) {
        if (!res) return;
        if (res.status !== "ok") {
          $("rem_notice_callout").textContent = res.message || "No REM density data.";
          $("rem_notice_callout").classList.remove("hidden");
          $("rem_results_content").classList.add("hidden");
          return;
        }
        $("rem_notice_callout").classList.add("hidden");
        $("rem_results_content").classList.remove("hidden");
        if ($("rem_trace_canvas")) $("rem_trace_canvas").classList.add("hidden");
        if ($("rem_ws_canvas")) $("rem_ws_canvas").classList.remove("hidden");
        if ($("rem_trace_leg")) $("rem_trace_leg").classList.add("hidden");
        if ($("rem_ws_metric_select")) $("rem_ws_metric_select").classList.remove("hidden");
        if ($("rem_plot_title")) $("rem_plot_title").textContent = "Within-Subject REM Density Comparison";
        if (charts.remWs) charts.remWs.setData(res.plot_data, false);
        var tbl = res.summary_table || res.stats_table || {};
        renderDataTable($("rem_table_wrap"), tbl, { paginate: false });
      }).catch(function () {});
      return;
    }
    if ($("rem_trace_canvas")) $("rem_trace_canvas").classList.remove("hidden");
    if ($("rem_ws_canvas")) $("rem_ws_canvas").classList.add("hidden");
    if ($("rem_trace_leg")) $("rem_trace_leg").classList.remove("hidden");
    if ($("rem_ws_metric_select")) $("rem_ws_metric_select").classList.add("hidden");
    if ($("rem_plot_title")) $("rem_plot_title").textContent = "Cleaned EOG Trace & Detected REM Raster (0.5–5 Hz)";
    var seq = ++state.lastRemReqSeq;
    var body = {
      eog_ch1: ($("rem_ch1_select") && $("rem_ch1_select").value) || "AUTO",
      eog_ch2: ($("rem_ch2_select") && $("rem_ch2_select").value) || "AUTO",
      min_amp_uv: Number(($("rem_min_amp_input") && $("rem_min_amp_input").value) || 50),
      dur_min: Number(($("rem_dur_min_input") && $("rem_dur_min_input").value) || 0.3),
      dur_max: Number(($("rem_dur_max_input") && $("rem_dur_max_input").value) || 1.2),
      rem_only: getSegmentedValue($("rem_scope_seg"), "rem") !== "full"
    };
    apiJson("/api/rem/compute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (seq !== state.lastRemReqSeq) return;
      renderRemPayload(res);
    }).catch(function () {});
  }

  function renderRemPayload(res) {
    state.lastRemPayload = res || null;
    if (!res) return;
    updateAutoOptionLabel($("rem_ch1_select"), res.eog_ch1, "Auto-detect");
    updateAutoOptionLabel($("rem_ch2_select"), res.eog_ch2, "Auto-detect");

    var montageLabel = (res.montage || "None") + (res.eog_ch1 ? (" — " + res.eog_ch1 + (res.eog_ch2 ? " / " + res.eog_ch2 : "")) : "");
    $("rem_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakening:</span> <strong>#" + (res.awakening_num || 1) + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Montage:</span> <strong>" + escHtml(montageLabel) + "</strong></span>" +
      "<span class='meta-pill is-sage'><span class='meta-pill-lbl'>Scope:</span> <strong>" + (res.rem_only === false ? "Full Window" : "REM Epochs Only") + "</strong></span>";

    if (res.status !== "ok") {
      var msg = res.message || "No rapid eye movements analyzed.";
      if (res.whole_night_rem_density != null) {
        msg += " Whole-Night REM Density baseline: " + Number(res.whole_night_rem_density).toFixed(2) + " /min.";
      }
      $("rem_notice_callout").textContent = msg;
      $("rem_notice_callout").classList.remove("hidden");
      $("rem_results_content").classList.add("hidden");
      return;
    }

    $("rem_notice_callout").classList.add("hidden");
    $("rem_results_content").classList.remove("hidden");

    var s = res.summary || {};
    var phasic = s.phasic_rem_pct != null ? s.phasic_rem_pct : "—";
    var tonic = s.tonic_rem_pct != null ? s.tonic_rem_pct : "—";
    renderKpiCards($("rem_kpi_grid"), [
      { lbl: "REMs Count", val: s.rems_count != null ? s.rems_count : 0, sub: "In " + (s.analyzed_dur_min != null ? s.analyzed_dur_min + " min" : "window") },
      { lbl: "REM Density", val: (s.rem_density_per_min != null ? s.rem_density_per_min + " /min" : "—"), sub: "Events per min" },
      { lbl: "3s Mini-Epoch Density", val: (s.mini_epoch_3s_pct != null ? s.mini_epoch_3s_pct + "%" : "—"), sub: "Bins >=1 REM" },
      { lbl: "Phasic vs. Tonic REM", val: phasic + "% / " + tonic + "%", sub: "Burst vs. quiescent" },
      { lbl: "Mean Amplitude", val: (s.mean_amp_uv != null ? s.mean_amp_uv + " µV" : "—"), sub: "Mean peak amp" },
      { lbl: "Mean Duration", val: (s.mean_dur_s != null ? s.mean_dur_s + " s" : "—"), sub: "Slope " + (s.mean_slope_uv_s != null ? s.mean_slope_uv_s + " µV/s" : "—") },
      { lbl: "Whole-Night REM", val: (s.whole_night_rem_density != null ? s.whole_night_rem_density + " /min" : "—"), sub: "Recording baseline" }
    ]);

    var stimEl = $("rem_stim_badge");
    if (res.stim_contrast) {
      var sc = res.stim_contrast;
      var sign = sc.delta_density >= 0 ? "+" : "";
      stimEl.innerHTML =
        "<span class='stim-badge-item'>Stimulus Contrast (<strong>" + escHtml(sc.marker_name) + "</strong> at " + Number(sc.marker_time_min).toFixed(2) + " min)</span>" +
        "<span class='stim-badge-item'>Pre: <strong>" + sc.pre_density + " /min</strong> (" + sc.pre_count + ")</span>" +
        "<span class='stim-badge-item'>Post: <strong>" + sc.post_density + " /min</strong> (" + sc.post_count + ")</span>" +
        "<span class='stim-badge-item'>Delta: <strong>" + sign + sc.delta_density + " /min</strong></span>";
      stimEl.classList.remove("hidden");
    } else {
      stimEl.innerHTML = "";
      stimEl.classList.add("hidden");
    }

    if (charts.remTrace) {
      charts.remTrace.setData(res);
      if ($("rem_reset_markers_btn")) {
        $("rem_reset_markers_btn").classList.toggle("hidden", !charts.remTrace.hasMarkerEdits());
      }
    }

    var tbl = res.table || {};
    renderDataTable($("rem_table_wrap"), { columns: tbl.columns || [], rows: tbl.rows || [] }, { paginate: true, pageSize: 25 });
  }

  function computeComplexityNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      fetchWithinSubjectModule("complexity", {}).then(function (res) {
        if (!res) return;
        if (res.status !== "ok") {
          $("comp_empty_callout").textContent = res.message || "No clean complexity data.";
          $("comp_empty_callout").classList.remove("hidden");
          $("comp_results_content").classList.add("hidden");
          return;
        }
        $("comp_empty_callout").classList.add("hidden");
        $("comp_results_content").classList.remove("hidden");
        if (charts.compBar) {
          if (state.viewScope === "mean" && res.per_channel && res.per_channel.length) {
            charts.compBar.setData(res.per_channel);
          } else {
            var grpItems = (res.groups || []).map(function (g) {
              return { channel: g.label, lzc: g.lzc || 0, spectral_entropy: g.spectral_entropy || 0 };
            });
            charts.compBar.setData(grpItems);
          }
        }
        if (charts.compTraj && res.time_course) {
          charts.compTraj.setData(Object.assign({ status: "ok" }, res.time_course), null);
        }
        renderDataTable($("comp_table_wrap"), res.table || { columns: [], rows: [] }, { paginate: false });
      }).catch(function () {});
      return;
    }
    var seq = ++state.lastCompReqSeq;
    apiJson("/api/complexity/compute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bin_sec: state.compBinSec || 60 })
    }).then(function (res) {
      if (seq !== state.lastCompReqSeq) return;
      renderComplexityPayload(res);
    }).catch(function () {});
  }

  var COMP_METRIC_LABELS = {
    LZC: "LZC",
    Perm_Entropy: "Perm Entropy",
    Spectral_Entropy: "Spectral Entropy",
    Hjorth_Mobility: "Hjorth Mobility",
    Hjorth_Complexity: "Hjorth Complexity"
  };

  function buildCompTrajDisplayPayload(res) {
    var tc = (res && res.time_course) || {};
    var rawSeries = tc.series || {};
    var canonicalOrder = ["LZC", "Perm_Entropy", "Spectral_Entropy", "Hjorth_Mobility", "Hjorth_Complexity"];
    var activeKeys = canonicalOrder.filter(function (k) {
      return state.compVisibleMetrics.has(k) && rawSeries[k];
    });
    if (!activeKeys.length) {
      activeKeys = Object.keys(rawSeries).filter(function (k) { return state.compVisibleMetrics.has(k); });
    }
    var isZ = state.compScaleMode === "zscore";
    var seriesOut = {};
    if (isZ) {
      activeKeys.forEach(function (k) {
        var arr = rawSeries[k] || [];
        var vals = arr.filter(function (v) { return v != null && isFinite(v); });
        if (!vals.length) {
          seriesOut[k] = arr.slice();
          return;
        }
        var sum = 0;
        for (var i = 0; i < vals.length; i++) sum += vals[i];
        var mean = sum / vals.length;
        var sq = 0;
        for (var j = 0; j < vals.length; j++) {
          var d = vals[j] - mean;
          sq += d * d;
        }
        var sd = Math.sqrt(sq / Math.max(1, vals.length));
        seriesOut[k] = arr.map(function (v) {
          if (v == null || !isFinite(v)) return null;
          return sd < 1e-12 ? 0.0 : (v - mean) / sd;
        });
      });
    } else {
      activeKeys.forEach(function (k) { seriesOut[k] = (rawSeries[k] || []).slice(); });
    }

    var hasHjorthComp = activeKeys.indexOf("Hjorth_Complexity") >= 0;
    var hasNormMetric = activeKeys.some(function (k) { return k !== "Hjorth_Complexity"; });
    var yLabel = "Normalized Index (0–1)";
    var y2Label = "";
    var secKeys = [];
    if (isZ) {
      yLabel = "Z-Score (SD)";
    } else if (hasHjorthComp && hasNormMetric) {
      yLabel = "Normalized Index (0–1)";
      y2Label = "Hjorth Complexity";
      secKeys = ["Hjorth_Complexity"];
    } else if (hasHjorthComp) {
      yLabel = "Hjorth Complexity";
    }

    return {
      status: "ok",
      total_dur_min: tc.total_dur_min || (res && res.total_dur_min) || 10,
      bin_centers_min: tc.bin_centers_min || [],
      band_series: seriesOut,
      series_labels: COMP_METRIC_LABELS,
      stages: tc.stages || [],
      markers: tc.markers || [],
      unit: isZ ? "SD" : "",
      tooltip_unit: isZ ? "SD" : "",
      y_label: yLabel,
      y2_label: y2Label,
      secondary_keys: secKeys,
      allow_negative: isZ,
      zero_line: isZ,
      scale_mode: isZ ? "zscore" : "raw",
      active_keys: activeKeys,
      recording_label: (res && res.recording_label) || "",
      awakening_num: (res && res.awakening_num) || 1
    };
  }

  function renderCompTraj() {
    var res = state.lastCompPayload;
    if (!res || res.status !== "ok" || !charts.compTraj) return;
    var trajPayload = buildCompTrajDisplayPayload(res);
    charts.compTraj.setData(trajPayload, trajPayload.active_keys);
    if ($("comp_reset_markers_btn")) {
      $("comp_reset_markers_btn").classList.toggle("hidden", !charts.compTraj.hasMarkerEdits());
    }
  }

  function renderComplexityPayload(res) {
    state.lastCompPayload = res || null;
    if (!res || res.status !== "ok") {
      $("comp_empty_callout").textContent = (res && res.message) || "No clean epochs available for signal complexity analysis.";
      $("comp_empty_callout").classList.remove("hidden");
      $("comp_results_content").classList.add("hidden");
      return;
    }
    $("comp_empty_callout").classList.add("hidden");
    $("comp_results_content").classList.remove("hidden");

    var s = res.summary || {};
    $("comp_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakening:</span> <strong>#" + res.awakening_num + "</strong></span>" +
      "<span class='meta-pill is-sage'><span class='meta-pill-lbl'>Clean Epochs:</span> <strong>" + (s.n_clean || 0) + " (" + (s.n_channels || 0) + " ch)</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Bin:</span> <strong>" + (res.bin_sec || 60) + " s</strong></span>";

    renderKpiCards($("comp_kpi_grid"), [
      { lbl: "Mean LZC (Norm)", val: s.mean_lzc != null ? Number(s.mean_lzc).toFixed(3) : "—", sub: "Lempel-Ziv complexity" },
      { lbl: "Permutation Entropy", val: s.mean_perm_entropy != null ? Number(s.mean_perm_entropy).toFixed(3) : "—", sub: "Order 3 (0–1)" },
      { lbl: "Spectral Entropy", val: s.mean_spectral_entropy != null ? Number(s.mean_spectral_entropy).toFixed(3) : "—", sub: "0.5–45 Hz normalized" },
      { lbl: "Hjorth Mobility", val: s.mean_hjorth_mobility != null ? Number(s.mean_hjorth_mobility).toFixed(3) : "—", sub: "Mean slope/amp ratio" },
      { lbl: "Hjorth Complexity", val: s.mean_hjorth_complexity != null ? Number(s.mean_hjorth_complexity).toFixed(3) : "—", sub: "Bandwidth spread" }
    ]);

    if (charts.compBar) {
      charts.compBar.setData(res.per_channel || []);
    }

    var pillsEl = $("comp_metric_pills");
    if (pillsEl) {
      pillsEl.innerHTML = "";
      var allMetrics = [
        { key: "LZC", label: "LZC" },
        { key: "Perm_Entropy", label: "Perm Entropy" },
        { key: "Spectral_Entropy", label: "Spectral Entropy" },
        { key: "Hjorth_Mobility", label: "Hjorth Mobility" },
        { key: "Hjorth_Complexity", label: "Hjorth Complexity" }
      ];
      allMetrics.forEach(function (m) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-sm" + (state.compVisibleMetrics.has(m.key) ? " btn-sky" : "");
        btn.textContent = m.label;
        btn.onclick = function () {
          if (state.compVisibleMetrics.has(m.key)) {
            if (state.compVisibleMetrics.size <= 1) return;
            state.compVisibleMetrics.delete(m.key);
          } else {
            state.compVisibleMetrics.add(m.key);
          }
          btn.classList.toggle("btn-sky", state.compVisibleMetrics.has(m.key));
          renderCompTraj();
        };
        pillsEl.appendChild(btn);
      });
    }
    setSegmentedValue($("comp_scale_seg"), state.compScaleMode);
    renderCompTraj();

    var tbl = res.table || {};
    var omit = { Recording: true, Awakening: true };
    var cols = (tbl.columns || []).filter(function (c) { return !omit[c]; });
    renderDataTable($("comp_table_wrap"), { columns: cols, rows: tbl.rows || [] }, { paginate: false });
  }

  function renderHotZonePanel(hz) {
    var notice = $("hotzone_notice");
    var grid = $("hotzone_kpi_grid");
    if (!notice || !grid) return;
    if (!hz || hz.status !== "ok") {
      notice.textContent = (hz && hz.message) || "No parietal/occipital channels detected for Posterior Hot-Zone computation.";
      notice.classList.remove("hidden");
      grid.innerHTML = "";
      return;
    }
    notice.classList.add("hidden");
    var chSub = (hz.channels || []).join(", ");
    renderKpiCards(grid, [
      { lbl: "Posterior SWA (1–4 Hz)", val: (hz.post_swa_uv2 != null ? Number(hz.post_swa_uv2).toFixed(2) + " µV²" : "—"), sub: chSub },
      { lbl: "Posterior HF (20–45 Hz)", val: (hz.post_hf_uv2 != null ? Number(hz.post_hf_uv2).toFixed(3) + " µV²" : "—"), sub: hz.hf_range || "20–45 Hz" },
      { lbl: "Posterior Hot-Zone Index", val: (hz.hot_zone_index != null ? Number(hz.hot_zone_index).toFixed(3) : "—"), sub: "ln(Post_HF) − ln(Post_SWA)" },
      { lbl: "Frontal / Posterior SWA", val: (hz.frontal_post_swa_ratio != null ? Number(hz.frontal_post_swa_ratio).toFixed(2) + "×" : "—"), sub: "Regional slow-wave ratio" }
    ]);
  }

  function setRegionsSubtab(tab) {
    state.regionsSubtab = tab === "wpli" ? "wpli" : "hotzone";
    setSegmentedValue($("regions_subtab_seg"), state.regionsSubtab);
    if ($("asym_tab_hotzone")) $("asym_tab_hotzone").classList.toggle("hidden", state.regionsSubtab === "wpli");
    if ($("asym_tab_wpli")) $("asym_tab_wpli").classList.toggle("hidden", state.regionsSubtab !== "wpli");
    ensureModuleFresh("asymmetry");
  }

  function computeWpliNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      fetchWithinSubjectModule("connectivity", { band: state.wpliBand || "Alpha" }).then(function (res) {
        if (!res) return;
        if (res.status !== "ok") {
          $("wpli_empty_callout").textContent = res.message || "No wPLI connectivity data.";
          $("wpli_empty_callout").classList.remove("hidden");
          $("wpli_results_content").classList.add("hidden");
          return;
        }
        $("wpli_empty_callout").classList.add("hidden");
        $("wpli_results_content").classList.remove("hidden");
        var pd = res.plot_data || {};
        if ($("wpli_matrix_title")) $("wpli_matrix_title").textContent = "Within-Subject wPLI — " + (res.band || state.wpliBand);
        if (charts.wpliMatrix) charts.wpliMatrix.setMultiData(pd.panels || []);
        renderDataTable($("wpli_table_wrap"), res.stats_table || { columns: [], rows: [] }, { paginate: false });
      }).catch(function () {});
      return;
    }
    var seq = ++state.lastWpliReqSeq;
    apiJson("/api/connectivity/compute").then(function (res) {
      if (seq !== state.lastWpliReqSeq) return;
      renderWpliPayload(res);
    }).catch(function () {});
  }

  function renderWpliPayload(res) {
    state.lastWpliPayload = res || null;
    if (!res || res.status !== "ok") {
      $("wpli_empty_callout").textContent = (res && res.message) || "At least 2 clean EEG channels are required to compute functional connectivity (wPLI).";
      $("wpli_empty_callout").classList.remove("hidden");
      $("wpli_results_content").classList.add("hidden");
      return;
    }
    $("wpli_empty_callout").classList.add("hidden");
    $("wpli_results_content").classList.remove("hidden");

    var band = state.wpliBand || "Alpha";
    if (res.matrices && !res.matrices[band] && res.bands && res.bands.length) {
      band = res.bands[0];
      state.wpliBand = band;
      setSegmentedValue($("wpli_band_seg"), band);
    }

    $("wpli_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakening:</span> <strong>#" + (res.awakening_num || 1) + "</strong></span>" +
      "<span class='meta-pill is-sage'><span class='meta-pill-lbl'>Electrodes:</span> <strong>" + (res.channels ? res.channels.length : 0) + " ch</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Segments:</span> <strong>" + (res.n_segments || 0) + "</strong></span>";

    var sum = (res.summaries && res.summaries[band]) || {};
    renderKpiCards($("wpli_kpi_grid"), [
      { lbl: "Global Mean wPLI", val: (sum.global_mean != null ? Number(sum.global_mean).toFixed(3) : "—"), sub: band + " network mean" },
      { lbl: "Frontal–Parietal wPLI", val: (sum.frontal_parietal != null ? Number(sum.frontal_parietal).toFixed(3) : "—"), sub: "Long-range AP pairs" },
      { lbl: "Inter-Hemispheric wPLI", val: (sum.inter_hemispheric != null ? Number(sum.inter_hemispheric).toFixed(3) : "—"), sub: "Homologous L/R pairs" },
      { lbl: "Strongest Pair", val: (sum.strongest_pair || "—"), sub: (sum.strongest_val != null ? ("wPLI = " + Number(sum.strongest_val).toFixed(3)) : "No pairs") }
    ]);

    if ($("wpli_matrix_title")) {
      $("wpli_matrix_title").textContent = "Weighted Phase Lag Index (wPLI) — " + band;
    }
    if (charts.wpliMatrix) {
      charts.wpliMatrix.setData(res.channels || [], (res.matrices && res.matrices[band]) || [], band);
    }

    var tbl = res.table || {};
    var omit = { Recording: true, Awakening: true };
    var cols = (tbl.columns || []).filter(function (c) { return !omit[c]; });
    renderDataTable($("wpli_table_wrap"), { columns: cols, rows: tbl.rows || [] }, { paginate: true, pageSize: 25 });
  }

  function schedulePhysiologyCompute(delayMs) {
    clearTimeout(state.physTimer);
    state.physTimer = setTimeout(computePhysiologyNow, delayMs == null ? 80 : delayMs);
  }

  function computePhysiologyNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      fetchWithinSubjectModule("physiology", {}).then(function (res) {
        if (!res) return;
        if (res.status !== "ok") {
          $("phys_empty_callout").textContent = res.message || "No physiological data.";
          $("phys_empty_callout").classList.remove("hidden");
          $("phys_results_content").classList.add("hidden");
          return;
        }
        $("phys_empty_callout").classList.add("hidden");
        $("phys_results_content").classList.remove("hidden");
        [["ecg", charts.physEcg, "BPM"], ["emg", charts.physEmg, "µV"], ["resp", charts.physResp, "br/min"]].forEach(function (pair) {
          var mk = pair[0], ch = pair[1], unit = pair[2];
          var md = res[mk] || {};
          var absEl = $("phys_" + mk + "_absent"), wrapEl = $("phys_" + mk + "_plot_wrap");
          if (!md.detected || !md.series || !md.series.length) {
            if (absEl) absEl.classList.remove("hidden");
            if (wrapEl) wrapEl.classList.add("hidden");
          } else {
            if (absEl) absEl.classList.add("hidden");
            if (wrapEl) wrapEl.classList.remove("hidden");
            if (ch && ch.setMultiData) ch.setMultiData(md.series, { unit: unit, total_dur_min: res.total_dur_min || 10 });
          }
        });
        renderDataTable($("phys_table_wrap"), res.table || { columns: [], rows: [] }, { paginate: false });
      }).catch(function () {});
      return;
    }
    var seq = ++state.lastPhysReqSeq;
    var body = {
      ecg_ch: ($("phys_ecg_select") && $("phys_ecg_select").value) || "AUTO",
      emg_ch: ($("phys_emg_select") && $("phys_emg_select").value) || "AUTO",
      resp_ch: ($("phys_resp_select") && $("phys_resp_select").value) || "AUTO"
    };
    apiJson("/api/physiology/compute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (seq !== state.lastPhysReqSeq) return;
      renderPhysiologyPayload(res);
    }).catch(function () {});
  }

  function renderPhysModality(modKey, modRes, chartObj, unitSuffix, kpiItems, totalDur, stages, markers, ctxKey, label) {
    var statusEl = $("phys_" + modKey + "_status");
    var kpiEl = $("phys_" + modKey + "_kpis");
    var absEl = $("phys_" + modKey + "_absent");
    var wrapEl = $("phys_" + modKey + "_plot_wrap");
    if (!modRes || !modRes.detected) {
      if (statusEl) statusEl.textContent = "Not detected";
      if (kpiEl) kpiEl.innerHTML = "";
      if (absEl) {
        absEl.textContent = (modRes && modRes.message) || ("No " + label + " channel detected");
        absEl.classList.remove("hidden");
      }
      if (wrapEl) wrapEl.classList.add("hidden");
      return;
    }
    if (statusEl) statusEl.textContent = "Channel: " + (modRes.channel || "—");
    if (absEl) absEl.classList.add("hidden");
    if (wrapEl) wrapEl.classList.remove("hidden");
    renderKpiCards(kpiEl, kpiItems);
    if (chartObj) {
      chartObj.setData({
        times_min: modRes.times_min || [],
        values: modRes.values || [],
        unit: unitSuffix,
        label: label + " (" + (modRes.channel || "") + ")",
        total_dur_min: totalDur,
        stages: stages || [],
        markers: markers || [],
        ctxKey: ctxKey
      });
    }
  }

  function renderPhysiologyPayload(res) {
    state.lastPhysPayload = res || null;
    if (!res) return;
    var ecg = res.ecg || {};
    var emg = res.emg || {};
    var resp = res.resp || {};
    updateAutoOptionLabel($("phys_ecg_select"), ecg.detected ? ecg.channel : null, "Auto-detect");
    updateAutoOptionLabel($("phys_emg_select"), emg.detected ? emg.channel : null, "Auto-detect");
    updateAutoOptionLabel($("phys_resp_select"), resp.detected ? resp.channel : null, "Auto-detect");

    $("phys_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakening:</span> <strong>#" + (res.awakening_num || 1) + "</strong></span>" +
      "<span class='meta-pill is-sage'><span class='meta-pill-lbl'>Window:</span> <strong>" + (res.total_dur_min || 10) + " min</strong></span>";

    if (res.status !== "ok") {
      $("phys_empty_callout").textContent = res.message || "No physiological window data available.";
      $("phys_empty_callout").classList.remove("hidden");
      $("phys_results_content").classList.add("hidden");
      return;
    }
    $("phys_empty_callout").classList.add("hidden");
    $("phys_results_content").classList.remove("hidden");

    var stimEl = $("phys_stim_bar");
    var badges = [];
    if (res.stim_marker) {
      [
        { name: "HR", d: ecg.stim_delta, unit: "BPM" },
        { name: "EMG RMS", d: emg.stim_delta, unit: "µV" },
        { name: "Resp", d: resp.stim_delta, unit: "br/min" }
      ].forEach(function (it) {
        if (it.d) {
          var sign = it.d.delta >= 0 ? "+" : "";
          badges.push("<span class='stim-badge-item'>" + it.name + ": " + it.d.pre + " → " + it.d.post + " " + it.unit + " (<strong>" + sign + it.d.delta + "</strong>)</span>");
        }
      });
    }
    if (badges.length) {
      stimEl.innerHTML = "<span class='stim-badge-item'>Marker <strong>" + escHtml(res.stim_marker.name) + "</strong> (" + Number(res.stim_marker.time_min).toFixed(2) + " min):</span>" + badges.join("");
      stimEl.classList.remove("hidden");
    } else {
      stimEl.innerHTML = "";
      stimEl.classList.add("hidden");
    }

    var ctxKey = (res.recording_label || "rec") + "_A" + (res.awakening_num || 1);
    renderPhysModality("ecg", ecg, charts.physEcg, "BPM", [
      { lbl: "Mean Heart Rate", val: (ecg.mean_hr_bpm != null ? ecg.mean_hr_bpm + " BPM" : "—"), sub: (ecg.n_beats || 0) + " R-peaks" },
      { lbl: "HRV RMSSD", val: (ecg.hrv_rmssd_ms != null ? ecg.hrv_rmssd_ms + " ms" : "—"), sub: "Parasympathetic tone" },
      { lbl: "HRV SDNN", val: (ecg.hrv_sdnn_ms != null ? ecg.hrv_sdnn_ms + " ms" : "—"), sub: "Overall RR variability" }
    ], res.total_dur_min, res.stages, res.markers, ctxKey, "Heart Rate");

    renderPhysModality("emg", emg, charts.physEmg, "µV", [
      { lbl: "Mean EMG RMS", val: (emg.mean_rms_uv != null ? emg.mean_rms_uv + " µV" : "—"), sub: "10–100 Hz" },
      { lbl: "REM Atonia Index", val: (emg.atonia_index != null ? Number(emg.atonia_index).toFixed(3) : "—"), sub: "1 = deep atonia" },
      { lbl: "Phasic Twitches", val: (emg.twitch_count != null ? (emg.twitch_count + " (" + (emg.twitch_density_per_min != null ? emg.twitch_density_per_min : 0) + "/m)") : "—"), sub: "Transient bursts" }
    ], res.total_dur_min, res.stages, res.markers, ctxKey, "Chin EMG");

    renderPhysModality("resp", resp, charts.physResp, "br/min", [
      { lbl: "Mean Breathing Rate", val: (resp.mean_br_bpm != null ? resp.mean_br_bpm + " /min" : "—"), sub: (resp.n_breaths || 0) + " breaths" },
      { lbl: "Breath Variability", val: (resp.br_variability_sd_s != null ? resp.br_variability_sd_s + " s" : "—"), sub: "Cycle SD" }
    ], res.total_dur_min, res.stages, res.markers, ctxKey, "Breathing Rate");

    ["ecg", "emg", "resp"].forEach(function (mk) {
      var chObj = mk === "ecg" ? charts.physEcg : (mk === "emg" ? charts.physEmg : charts.physResp);
      var btn = $("phys_" + mk + "_reset_markers_btn");
      if (btn && chObj && chObj.hasMarkerEdits) {
        btn.classList.toggle("hidden", !chObj.hasMarkerEdits());
      }
    });

    var tbl = res.table || {};
    var omit = { Recording: true, Awakening: true };
    var cols = (tbl.columns || []).filter(function (c) { return !omit[c]; });
    renderDataTable($("phys_table_wrap"), { columns: cols, rows: tbl.rows || [] }, { paginate: false });
  }

  function computeAsymmetryNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      fetchWithinSubjectModule("asymmetry", { band: state.asymBand || "Alpha" }).then(function (res) {
        if (!res) return;
        if (res.status !== "ok") {
          $("asym_empty_callout").textContent = res.message || "No asymmetry data.";
          $("asym_empty_callout").classList.remove("hidden");
          $("asym_plots_grid").classList.add("hidden");
          return;
        }
        $("asym_empty_callout").classList.add("hidden");
        $("asym_plots_grid").classList.remove("hidden");
        var b = res.band || state.asymBand || "Alpha";
        charts.asymPairs.setData(res.pair_items || [], b + " Asymmetry Index (Left ← 0 → Right)");
        charts.asymAp.setData(res.ap_items || [], b + " AP Gradient (Post ← 0 → Ant)");
        renderDataTable($("asym_table_wrap"), res.table || { columns: [], rows: [] }, { paginate: false });
      }).catch(function () {});
      return;
    }
    var seq = ++state.lastAsymReqSeq;
    apiJson("/api/asymmetry/compute").then(function (res) {
      if (seq !== state.lastAsymReqSeq) return;
      renderAsymmetryPayload(res);
    }).catch(function () {});
  }

  function renderAsymmetryPayload(res) {
    state.lastAsymPayload = res || null;
    if (!res || res.status !== "ok") {
      $("asym_empty_callout").textContent = (res && res.message) || "No homologous pairs or anterior/posterior channels found.";
      $("asym_empty_callout").classList.remove("hidden");
      $("asym_plots_grid").classList.add("hidden");
      $("asym_ratio_pills").innerHTML = "";
      $("asym_table_wrap").innerHTML = "";
      return;
    }
    $("asym_empty_callout").classList.add("hidden");
    $("asym_plots_grid").classList.remove("hidden");

    var band = state.asymBand || "Alpha";
    var pairItems = (res.pairs || []).map(function (p) {
      return {
        label: p.pair,
        value: p.values ? p.values[band] : null,
        sub: "Right " + p.right_ch + " vs Left " + p.left_ch
      };
    });
    var apItems = (res.ap_gradients || []).map(function (g) {
      return {
        label: g.label,
        value: g.log_values ? g.log_values[band] : null,
        sub: "Ratio: " + (g.ratios && g.ratios[band] != null ? g.ratios[band] + "×" : "—")
      };
    });

    $("asym_pairs_title").textContent = band + " Hemispheric Asymmetry ln(Right) − ln(Left)";
    $("asym_ap_title").textContent = band + " Anterior–Posterior Gradient ln(Ant) − ln(Post)";
    charts.asymPairs.setData(pairItems, band + " Asymmetry Index (Left ← 0 → Right)");
    charts.asymAp.setData(apItems, band + " AP Gradient (Post ← 0 → Ant)");

    var ratioPills = [];
    (res.ap_gradients || []).forEach(function (g) {
      if (g.ratios && g.ratios[band] != null) {
        ratioPills.push(
          "<span class='meta-pill'><span class='meta-pill-lbl'>" + escHtml(g.label) + " (" + escHtml(band) + " Ratio):</span> <strong>" + g.ratios[band] + "×</strong></span>"
        );
      }
    });
    $("asym_ratio_pills").innerHTML = ratioPills.join("");

    var omit = { Recording: true, Awakening: true };
    var cols = (res.table.columns || []).filter(function (c) { return !omit[c]; });
    renderDataTable($("asym_table_wrap"), { columns: cols, rows: res.table.rows || [] }, { paginate: false });
    renderHotZonePanel(res.hot_zone || null);
  }

  /* ====================================================================== */
  /* TOPOMAPS & SPECTROGRAM                                                 */
  /* ====================================================================== */
  function syncTopoControlsFromState(topoCfg, art) {
    topoCfg = topoCfg || {};
    var dur = (art && art.total_dur_min) ? Number(art.total_dur_min) : Number($("window_size_input").value || 10);
    state.topoTotalDurMin = dur;
    if (topoCfg.sub_win_sec != null) {
      $("topo_win_select").value = String(topoCfg.sub_win_sec);
      state.splitPreSec = Number(topoCfg.sub_win_sec) || 30;
      state.splitPostSec = Number(topoCfg.sub_win_sec) || 30;
    }
    state.topoScaleMode = topoCfg.scale_mode || "Fixed Scale";
    setSegmentedValue($("topo_scale_seg"), state.topoScaleMode);
    $("compare_stim_chk").checked = Boolean(topoCfg.compare_stim);
    state.topoSliderMin = topoCfg.slider_min != null ? Number(topoCfg.slider_min) : -dur / 2;

    updateSplitBadgeUI();

    var wMarks = topoCfg.win_markers || [];
    $("topo_win_markers_pills").innerHTML = wMarks.length
      ? ("<span class='field-label'>Markers in Awakening #" + (state.activeSegmentIdx + 1) + " Window:</span>" +
         wMarks.map(function (m) {
           return "<span class='marker-pill is-readonly'>" + escHtml(m.name) + " @ " + m.time_min.toFixed(2) + "m</span>";
         }).join(""))
      : "<span class='field-label'>No experimental markers detected in this pre-awakening window.</span>";
  }

  function updateSplitBadgeUI() {
    var splitOn = $("compare_stim_chk").checked;
    $("split_width_controls").classList.toggle("hidden", !splitOn);
    $("split_width_badge").textContent = "Baseline: " + state.splitPreSec + "s · Stim: " + state.splitPostSec + "s";
  }

  function syncTfrControlsFromState(tfrCfg, art) {
    tfrCfg = tfrCfg || {};
    var eegChs = (art && art.eeg_channels) ? art.eeg_channels : [];
    state.eegChannels = eegChs.slice();
    tfrChanMs.setOptions(eegChs, tfrCfg.channels || []);
    if (tfrCfg.win_sec != null) {
      $("tfr_win_slider").value = String(tfrCfg.win_sec);
      $("tfr_win_val").textContent = tfrCfg.win_sec + " s";
      syncSliderTrack($("tfr_win_slider"));
    }
    if (tfrCfg.fmax != null) {
      $("tfr_fmax_slider").value = String(tfrCfg.fmax);
      $("tfr_fmax_val").textContent = tfrCfg.fmax + " Hz";
      syncSliderTrack($("tfr_fmax_slider"));
    }
    if (tfrCfg.cmap) {
      $("tfr_cmap_select").value = tfrCfg.cmap;
      charts.tfr.setColormap(tfrCfg.cmap);
    }
  }

  function scheduleWholeTopomap(delayMs) {
    clearTimeout(state.wholeTopoTimer);
    state.wholeTopoTimer = setTimeout(function () {
      if (!state.preprocessed) return;
      if (state.viewScope !== "single") {
        fetchWithinSubjectModule("topomap", {}).then(function (res) {
          if (!res) return;
          var pd = res.plot_data || {};
          if (res.status === "ok" && pd.rows && pd.rows.length) {
            $("whole_topo_callout").classList.add("hidden");
            var wrap = $("whole_topo_canvas_wrap");
            wrap.classList.remove("hidden");
            wrap.classList.toggle("h-topo-split", pd.rows.length >= 2);
            wrap.classList.toggle("h-topo-single", pd.rows.length < 2);
            $("whole_topo_title").textContent = "Within-Subject Scalp Topography (" + (state.viewScope === "mean" ? "Mean" : "By Condition + Difference") + ")";
            charts.wholeTopo.setData(pd);
          } else {
            $("whole_topo_canvas_wrap").classList.add("hidden");
            $("whole_topo_callout").textContent = "ℹ️ " + (res.message || "Topomap unavailable.");
            $("whole_topo_callout").classList.remove("hidden");
          }
        }).catch(function () {});
        return;
      }
      var seq = ++state.lastWholeTopoReqSeq;
      apiJson("/api/topomap/whole?theme=" + encodeURIComponent(currentTheme)).then(function (res) {
        if (seq !== state.lastWholeTopoReqSeq) return;
        state.lastWholeTopoData = res;
        if (res.status === "ok" && res.bands && res.bands.length) {
          $("whole_topo_callout").classList.add("hidden");
          var wrapW = $("whole_topo_canvas_wrap");
          wrapW.classList.remove("hidden", "h-topo-split");
          wrapW.classList.add("h-topo-single");
          $("whole_topo_title").textContent = res.title || "Whole-Window Scalp Topography";
          charts.wholeTopo.setData({
            status: "ok",
            cmap: res.cmap,
            unit: res.unit,
            geometry: res.geometry,
            rows: [{ label: "", raw_label: "", bands: res.bands }]
          });
        } else {
          $("whole_topo_canvas_wrap").classList.add("hidden");
          $("whole_topo_callout").textContent = "ℹ️ " + (res.message || "Topomap unavailable.");
          $("whole_topo_callout").classList.remove("hidden");
        }
      }).catch(function () {});
    }, delayMs || 0);
  }

  function scheduleDynamicTopomap(delayMs) {
    clearTimeout(state.dynTopoTimer);
    state.dynTopoTimer = setTimeout(function () {
      if (!state.preprocessed) return;
      var seq = ++state.lastDynTopoReqSeq;
      var splitOn = $("compare_stim_chk").checked;
      var payload = {
        sub_win_sec: Number($("topo_win_select").value) || 30,
        scale_mode: state.topoScaleMode,
        compare_stim: splitOn,
        slider_min: state.topoSliderMin,
        theme: "light",
        pre_win_sec: splitOn ? state.splitPreSec : null,
        post_win_sec: splitOn ? state.splitPostSec : null
      };
      apiJson("/api/topomap/dynamic", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (seq !== state.lastDynTopoReqSeq) return;
        state.lastDynTopoData = res;

        if (res.fallback_notice) {
          $("dyn_topo_fallback_callout").textContent = "ℹ️ " + res.fallback_notice;
          $("dyn_topo_fallback_callout").classList.remove("hidden");
        } else {
          $("dyn_topo_fallback_callout").classList.add("hidden");
        }

        if (res.status === "ok" && res.rows && res.rows.length) {
          $("dyn_topo_skip_callout").classList.add("hidden");
          var wrap = $("dyn_topo_canvas_wrap");
          wrap.classList.remove("hidden");
          var isTwoRow = res.rows.length === 2;
          wrap.classList.toggle("h-topo-split", isTwoRow);
          wrap.classList.toggle("h-topo-single", !isTwoRow);
          $("dyn_topo_title").textContent = res.title || "Time-Resolved Scalp Topography";
          $("dyn_topo_badges").innerHTML =
            "<span class='meta-pill'><span class='meta-pill-lbl'>Stage:</span> <strong>" + escHtml(res.active_stage || "—") + "</strong></span>" +
            "<span class='meta-pill'><span class='meta-pill-lbl'>Clean Epochs:</span> <strong>" + (res.n_clean || 0) + "</strong></span>";
          charts.dynTopo.setData(res);
          if (res.timeline) charts.topoTimeline.setData(res.timeline);
        } else {
          $("dyn_topo_canvas_wrap").classList.add("hidden");
          $("dyn_topo_skip_callout").textContent = "ℹ️ " + (res.message || "Time-resolved topomap skipped.");
          $("dyn_topo_skip_callout").classList.remove("hidden");
        }
      }).catch(function () {});
    }, delayMs || 0);
  }

  function scheduleSpectrogram(delayMs) {
    clearTimeout(state.tfrTimer);
    state.tfrTimer = setTimeout(function () {
      if (!state.preprocessed) return;
      var chans = tfrChanMs.getSelected();
      if (!chans.length) {
        $("tfr_empty_callout").classList.remove("hidden");
        $("tfr_plot_card").classList.add("hidden");
        return;
      }
      if (state.viewScope !== "single") {
        fetchWithinSubjectModule("spectrogram", {
          channels: chans,
          win_sec: Number($("tfr_win_slider").value) || 4,
          fmax: Number($("tfr_fmax_slider").value) || 25,
          cmap: ($("tfr_cmap_select") && $("tfr_cmap_select").value) || "RdBu_r"
        }).then(function (res) {
          if (!res) return;
          if (res.status !== "ok") {
            $("tfr_empty_callout").textContent = "⚠️ " + (res.message || "Unable to render spectrogram.");
            $("tfr_empty_callout").classList.remove("hidden");
            $("tfr_plot_card").classList.add("hidden");
            return;
          }
          $("tfr_empty_callout").classList.add("hidden");
          $("tfr_plot_card").classList.remove("hidden");
          if ($("tfr_canvas")) $("tfr_canvas").classList.add("hidden");
          if ($("tfr_multi_canvas")) $("tfr_multi_canvas").classList.remove("hidden");
          if ($("tfr_canvas_wrap")) {
            var nP = (res.plot_data && res.plot_data.panels) ? res.plot_data.panels.length : 1;
            $("tfr_canvas_wrap").style.height = Math.max(320, nP * 220) + "px";
          }
          $("tfr_title").textContent = "Within-Subject Spectrogram (" + (state.viewScope === "mean" ? "Mean" : "By Condition + Difference") + ")";
          $("tfr_subtitle").textContent = getRecLabel();
          if (charts.tfrMulti) charts.tfrMulti.setData(res.plot_data);
        }).catch(function () {});
        return;
      }
      if ($("tfr_canvas")) $("tfr_canvas").classList.remove("hidden");
      if ($("tfr_multi_canvas")) $("tfr_multi_canvas").classList.add("hidden");
      if ($("tfr_canvas_wrap")) $("tfr_canvas_wrap").style.height = "";
      var seq = ++state.lastTfrReqSeq;
      apiJson("/api/spectrogram/compute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channels: chans,
          win_sec: Number($("tfr_win_slider").value) || 4,
          fmax: Number($("tfr_fmax_slider").value) || 25
        })
      }).then(function (res) {
        if (seq !== state.lastTfrReqSeq) return;
        state.lastTfrPayload = res;
        if (res.status !== "ok") {
          $("tfr_empty_callout").textContent = "⚠️ " + (res.message || "Unable to render spectrogram.");
          $("tfr_empty_callout").classList.remove("hidden");
          $("tfr_plot_card").classList.add("hidden");
          return;
        }
        $("tfr_empty_callout").classList.add("hidden");
        $("tfr_plot_card").classList.remove("hidden");
        $("tfr_title").textContent = res.title || "Pre-Awakening Spectrogram";
        $("tfr_subtitle").textContent = res.subtitle || "";
        charts.tfr.setData(res, state.rejectedIntervals);
      }).catch(function () {});
    }, delayMs || 0);
  }

  /* ====================================================================== */
  /* PIPELINE ACTIONS                                                       */
  /* ====================================================================== */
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

  function scheduleTargetUpdate(keepHypnoMarkers) {
    clearTimeout(state.targetTimer);
    state.targetTimer = setTimeout(function () {
      var payload = {
        awake_marker: $("awake_marker_select").value,
        window_min: Number($("window_size_input").value) || 10,
        event_markers: eventMarkersMs.getSelected(),
        fs: Number($("fs_input").value) || 500,
        hypno_markers: keepHypnoMarkers ? hypnoMarkersMs.getSelected() : null,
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

  function switchParticipantFromBar(recKey) {
    if (!recKey || state.switchingParticipant) return;
    if (state.activePreprocessES) {
      try { state.activePreprocessES.close(); } catch (e) {}
      state.activePreprocessES = null;
    }

    var prevRef = refChannelsMs ? refChannelsMs.getSelected() : [];
    var prevBad = badChannelsMs ? badChannelsMs.getSelected() : [];
    var prevInterp = interpChannelsMs ? interpChannelsMs.getSelected() : [];
    var prevLFreq = Number($("l_freq_input").value);
    var prevHFreq = Number($("h_freq_input").value);
    var prevNotch = Number($("notch_freq_input").value);
    var wasCollapsed = Boolean(state.pipelineCollapsed);

    state.switchingParticipant = true;
    syncParticipantNavButtons();
    if (state.lastMicroPayload || isModuleVisible("micro")) {
      setMicroLoading(true, "Loading participant & detecting Spindles & Slow Oscillations...");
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
      if (refChannelsMs) refChannelsMs.setSelected(effRef);
      if (badChannelsMs) badChannelsMs.setSelected(effBad);
      if (interpChannelsMs) interpChannelsMs.setSelected(effInterp);
      $("l_freq_input").value = isFinite(prevLFreq) ? prevLFreq : 0.3;
      $("h_freq_input").value = isFinite(prevHFreq) ? prevHFreq : 45;
      $("notch_freq_input").value = isFinite(prevNotch) ? prevNotch : 50;
      if (wasCollapsed) {
        state.pipelineCollapsed = true;
        updatePipelineRibbon();
      }

      if (!(ov.has_raw || ov.has_vhdr) || !(ov.n_awakenings > 0)) {
        state.switchingParticipant = false;
        setMicroLoading(false);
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
            setMicroLoading(false);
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
      setMicroLoading(false);
      syncParticipantNavButtons();
      if ($("nav_rec_progress_card")) $("nav_rec_progress_card").classList.add("hidden");
      if ($("nav_rec_status_callout")) {
        $("nav_rec_status_callout").textContent = "❌ Failed to switch participant: " + err.message;
        $("nav_rec_status_callout").classList.remove("hidden");
      }
    });
  }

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

  function startPreprocessing() {
    setPipelineCollapsed(false);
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
      ref_channels: refChannelsMs.getSelected(),
      bad_channels: badChannelsMs.getSelected(),
      interp_channels: interpChannelsMs.getSelected(),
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

  function selectAwakening(segIdx) {
    if (!state.preprocessed) return;
    var clamped = Math.max(0, Math.min(state.nAwakenings - 1, Number(segIdx) || 0));
    state.activeSegmentIdx = clamped;
    if ($("nav_awake_select")) $("nav_awake_select").value = String(clamped);
    document.querySelectorAll("#artifact_awakenings_bar .aw-summary-chip").forEach(function (chip) {
      chip.classList.toggle("is-active", Number(chip.dataset.segIdx) === clamped);
    });
    syncAwakeningNavButtons();
    updateDrilldownBanner();

    var epLen = Number($("epoch_len_slider").value) || 4;
    apiJson("/api/awakening/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ segment_idx: clamped, epoch_len: epLen })
    }).then(function (res) {
      renderArtifactsPayload(res.artifacts);
      renderSpectralPayload(res.spectral);
      syncTopoControlsFromState(res.topo_config, res.artifacts);
      syncTfrControlsFromState(res.tfr_config, res.artifacts);
      if (state.overview && state.overview.summary_table) {
        renderStagesTable(state.overview.summary_table);
      }
      markAllPostPrepDirty();
      syncWorkspaceModules();
    }).catch(function () {});
  }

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
        renderSpectralPayload(res.spectral);
        markAllPostPrepDirty();
        syncWorkspaceModules();
      }).catch(function () {});
    }, 45);
  }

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
      renderSpectralPayload(spec);
      markModuleAndRefreshIfVisible("spectral");
      markModuleAndRefreshIfVisible("trajectory");
      markModuleAndRefreshIfVisible("asymmetry");
      markModuleAndRefreshIfVisible("topomap");
    }).catch(function () {});
  }

  /* ====================================================================== */
  /* MODULAR MASTER EXPORT                                                  */
  /* ====================================================================== */
  function getSelectedExportGroups() {
    var out = [];
    document.querySelectorAll(".export-group-chk").forEach(function (chk) {
      if (chk.checked) out.push(chk.value);
    });
    return out;
  }

  function startBatchExport() {
    var groups = getSelectedExportGroups();
    if (!groups.length) {
      $("batch_status_callout").className = "onera-callout is-warn";
      $("batch_status_callout").textContent = "⚠️ Select at least one metric group to generate an export.";
      return;
    }
    if (state.activeBatchES) {
      try { state.activeBatchES.close(); } catch (e) {}
      state.activeBatchES = null;
    }
    $("batch_progress_card").classList.remove("hidden");
    $("batch_progress_pct").textContent = "0%";
    $("batch_progress_fill").style.width = "0%";
    $("batch_progress_subtitle").textContent = "Starting batch computation...";
    $("run_batch_btn").disabled = true;

    apiJson("/api/batch/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groups: groups })
    }).then(function (res) {
      var es = new EventSource("/api/batch/progress/" + encodeURIComponent(res.job_id));
      state.activeBatchES = es;
      es.onmessage = function (ev) {
        var job = JSON.parse(ev.data || "{}");
        $("batch_progress_pct").textContent = (job.pct || 0) + "%";
        $("batch_progress_fill").style.width = (job.pct || 0) + "%";
        if (job.subtitle) $("batch_progress_subtitle").textContent = job.subtitle;
        if (job.status === "done") {
          es.close();
          state.activeBatchES = null;
          $("batch_progress_card").classList.add("hidden");
          $("run_batch_btn").disabled = false;
          apiJson("/api/batch/result").then(renderBatchResult).catch(function () {});
        } else if (job.status === "error") {
          es.close();
          state.activeBatchES = null;
          $("batch_progress_card").classList.add("hidden");
          $("run_batch_btn").disabled = false;
          $("batch_status_callout").className = "onera-callout is-danger";
          $("batch_status_callout").textContent = "❌ Batch summary failed: " + (job.error || "Unknown error");
        }
      };
    }).catch(function (err) {
      $("batch_progress_card").classList.add("hidden");
      $("run_batch_btn").disabled = false;
      $("batch_status_callout").className = "onera-callout is-danger";
      $("batch_status_callout").textContent = "❌ " + err.message;
    });
  }

  function syncExportFilenameExtension() {
    var fmt = ($("export_format_select") && $("export_format_select").value) || "xlsx";
    if ($("export_wide_scope_wrap")) {
      $("export_wide_scope_wrap").classList.toggle("hidden", fmt !== "xlsx_wide");
    }
    var inp = $("export_filename_input");
    if (!inp) return;
    var cur = inp.value.trim();
    if (!cur) return;
    var stem = cur.replace(/\.(csv|xlsx|zip)$/i, "");
    if (fmt === "xlsx_wide") {
      stem = stem.replace(/_Summary$/i, "_Wide");
    } else {
      stem = stem.replace(/_Wide$/i, "_Summary");
    }
    var nSheets = (state.lastBatchRes && state.lastBatchRes.sheets) ? state.lastBatchRes.sheets.length : 1;
    var ext = fmt === "csv" ? (nSheets > 1 ? "zip" : "csv") : "xlsx";
    inp.value = stem + "." + ext;
  }

  function renderBatchResult(res) {
    state.lastBatchRes = res || null;
    if (!res || res.status !== "ok") {
      $("batch_status_callout").className = "onera-callout is-warn";
      $("batch_status_callout").textContent = "⚠️ " + ((res && res.message) || "No clean epochs retained across awakenings.");
      $("batch_export_controls").classList.add("hidden");
      return;
    }
    var sheets = res.sheets || [];
    $("batch_status_callout").className = "onera-callout is-success";
    $("batch_status_callout").innerHTML =
      "✅ <strong>Master Export Ready:</strong> <code>" + sheets.length + "</code> sheet(s), <code>" +
      res.n_awakenings + "</code> awakening(s), <code>" + res.n_rows + "</code> total rows.";
    $("batch_export_controls").classList.remove("hidden");
    if (res.default_dir) $("export_dir_input").value = res.default_dir;
    if (res.default_filename) $("export_filename_input").value = res.default_filename;
    syncExportFilenameExtension();
    $("export_save_callout").classList.add("hidden");

    var tabsEl = $("batch_sheet_tabs");
    tabsEl.innerHTML = "";
    if (sheets.length) {
      if (!state.activeSheetKey || !sheets.some(function (s) { return s.key === state.activeSheetKey; })) {
        state.activeSheetKey = sheets[0].key;
      }
      sheets.forEach(function (sh) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "sheet-tab-btn" + (sh.key === state.activeSheetKey ? " is-active" : "");
        b.textContent = sh.label + " (" + sh.n_rows + ")";
        b.onclick = function () {
          state.activeSheetKey = sh.key;
          renderBatchResult(state.lastBatchRes);
        };
        tabsEl.appendChild(b);
      });
      var activeSh = sheets.find(function (s) { return s.key === state.activeSheetKey; }) || sheets[0];
      renderDataTable($("batch_table_wrap"), activeSh.table, { paginate: true, pageSize: 25 });
    } else {
      renderDataTable($("batch_table_wrap"), res.table, { paginate: false });
    }
  }

  var _figMenuState = { el: null, activeBtn: null, getSpec: null, docBound: false };

  function closeFigureExportMenu() {
    if (_figMenuState.el) _figMenuState.el.classList.add("hidden");
    _figMenuState.activeBtn = null;
    _figMenuState.getSpec = null;
  }

  function ensureFigureExportMenu() {
    if (_figMenuState.el) return _figMenuState.el;
    var menu = document.createElement("div");
    menu.id = "fig_export_menu";
    menu.className = "fig-export-menu hidden";
    menu.setAttribute("role", "menu");
    menu.innerHTML =
      "<button type='button' class='fig-export-item' data-mode='as_shown'>" +
        "<span>As Shown (Current Theme PNG)</span>" +
        "<span class='fig-export-sub'>Exports exact on-screen canvas in active theme</span>" +
      "</button>" +
      "<button type='button' class='fig-export-item' data-mode='apa_png'>" +
        "<span>APA 7th — Publication PNG (300 DPI)</span>" +
        "<span class='fig-export-sub'>Pure white, open axes, colorblind-safe</span>" +
      "</button>" +
      "<button type='button' class='fig-export-item' data-mode='apa_svg'>" +
        "<span>APA 7th — Vector SVG</span>" +
        "<span class='fig-export-sub'>Editable vector graphics for manuscripts</span>" +
      "</button>" +
      "<div class='fig-export-divider'></div>" +
      "<label class='fig-export-toggle'>" +
        "<input type='checkbox' id='fig_apa_title_chk' />" +
        "<span>Include title in APA export</span>" +
      "</label>";
    document.body.appendChild(menu);

    var chk = menu.querySelector("#fig_apa_title_chk");
    chk.checked = Boolean(state.apaIncludeTitle);
    chk.onchange = function () {
      state.apaIncludeTitle = Boolean(chk.checked);
      try { localStorage.setItem("onera_apa_include_title", state.apaIncludeTitle ? "1" : "0"); } catch (e) {}
    };
    menu.querySelector(".fig-export-toggle").onclick = function (ev) {
      ev.stopPropagation();
    };

    menu.querySelectorAll(".fig-export-item").forEach(function (itemBtn) {
      itemBtn.onclick = function (ev) {
        ev.stopPropagation();
        var mode = itemBtn.dataset.mode;
        var btn = _figMenuState.activeBtn;
        var getSpec = _figMenuState.getSpec;
        closeFigureExportMenu();
        if (!getSpec) return;
        var spec = getSpec() || {};
        if (mode === "as_shown") {
          window.OneraPlots.exportPng(spec.canvas, (spec.baseName || "onera_figure") + ".png", {
            title: spec.title || "",
            subtitle: spec.subtitle || "",
            legendItems: spec.legendItems || [],
            theme: state.theme || "light"
          });
          return;
        }
        var fmt = mode === "apa_svg" ? "svg" : "png";
        var prevTxt = btn ? btn.textContent : "";
        if (btn) {
          btn.disabled = true;
          btn.textContent = "Exporting…";
        }
        fetch("/api/figure/export", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: spec.kind,
            fmt: fmt,
            include_title: Boolean(state.apaIncludeTitle),
            title: spec.apaTitle || spec.title || "",
            filename: (spec.baseName || "onera_figure") + "_APA7." + fmt,
            data: spec.data || {}
          })
        }).then(function (res) {
          if (!res.ok) {
            return res.json().catch(function () { return {}; }).then(function (d) {
              throw new Error((d && d.detail) || ("Figure export failed (" + res.status + ")"));
            });
          }
          var cd = res.headers.get("Content-Disposition") || "";
          var m = cd.match(/filename="([^"]+)"/);
          var fname = m ? m[1] : ((spec.baseName || "onera_figure") + "_APA7." + fmt);
          return res.blob().then(function (blob) { downloadBlob(blob, fname); });
        }).catch(function (err) {
          alert(err.message);
        }).finally(function () {
          if (btn) {
            btn.disabled = false;
            btn.textContent = prevTxt || "Save Figure ▾";
          }
        });
      };
    });

    if (!_figMenuState.docBound) {
      _figMenuState.docBound = true;
      document.addEventListener("click", function (ev) {
        if (!_figMenuState.el || _figMenuState.el.classList.contains("hidden")) return;
        if (_figMenuState.el.contains(ev.target)) return;
        if (_figMenuState.activeBtn && _figMenuState.activeBtn.contains(ev.target)) return;
        closeFigureExportMenu();
      });
      document.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") closeFigureExportMenu();
      });
      window.addEventListener("resize", closeFigureExportMenu);
      window.addEventListener("scroll", closeFigureExportMenu, true);
    }

    _figMenuState.el = menu;
    return menu;
  }

  function bindFigureExportDropdown(btnEl, getSpec) {
    if (!btnEl) return;
    btnEl.onclick = function (ev) {
      ev.stopPropagation();
      var menu = ensureFigureExportMenu();
      var isSameOpen = _figMenuState.activeBtn === btnEl && !menu.classList.contains("hidden");
      if (isSameOpen) {
        closeFigureExportMenu();
        return;
      }
      _figMenuState.activeBtn = btnEl;
      _figMenuState.getSpec = getSpec;
      var chk = menu.querySelector("#fig_apa_title_chk");
      if (chk) chk.checked = Boolean(state.apaIncludeTitle);

      menu.classList.remove("hidden");
      var rect = btnEl.getBoundingClientRect();
      var mw = menu.offsetWidth || 252;
      var mh = menu.offsetHeight || 168;
      var left = Math.max(8, Math.min(window.innerWidth - mw - 8, rect.right - mw));
      var top = rect.bottom + 6;
      if (top + mh > window.innerHeight - 8 && rect.top - mh - 6 > 8) {
        top = rect.top - mh - 6;
      }
      menu.style.left = left + "px";
      menu.style.top = top + "px";
    };
  }

  function downloadTableFile(tableName, fmt) {
    var chosenFmt = fmt || "csv";
    var payload = {
      table: tableName,
      fmt: chosenFmt,
      filename: tableName === "master" ? ($("export_filename_input").value || "") : ""
    };
    if (tableName === "master") {
      payload.groups = getSelectedExportGroups();
      payload.wide_scope = state.exportWideScope || "summary";
    }
    fetch("/api/export/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          throw new Error((d && d.detail) || ("Export failed (" + res.status + ")"));
        });
      }
      var cd = res.headers.get("Content-Disposition") || "";
      var m = cd.match(/filename="([^"]+)"/);
      var fname = m ? m[1] : ("onera_" + tableName + "." + chosenFmt);
      return res.blob().then(function (blob) { downloadBlob(blob, fname); });
    }).catch(function (err) {
      alert(err.message);
    });
  }

  /* ====================================================================== */
  /* BATCH EXPORT & DRILL-DOWN                                              */
  /* ====================================================================== */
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
    syncParticipantNavButtons();
  }

  function buildPreprocessUiPayload() {
    return {
      ref_channels: refChannelsMs ? refChannelsMs.getSelected() : [],
      bad_channels: badChannelsMs ? badChannelsMs.getSelected() : [],
      interp_channels: interpChannelsMs ? interpChannelsMs.getSelected() : [],
      l_freq: Number($("l_freq_input") && $("l_freq_input").value),
      h_freq: Number($("h_freq_input") && $("h_freq_input").value),
      notch_freq: Number($("notch_freq_input") && $("notch_freq_input").value)
    };
  }

  function switchAppMode(mode, skipFetch) {
    var targetMode = mode === "batch" ? "batch" : "single";
    if (targetMode === "batch" && state.drilldownRecKey && !skipFetch) {
      commitStudyDrilldown();
      return;
    }
    var prevMode = state.appMode;
    state.appMode = targetMode;
    setSegmentedValue($("app_mode_seg"), targetMode);
    if ($("mode_desc_bar")) {
      $("mode_desc_bar").innerHTML = targetMode === "batch"
        ? "<strong>Batch Export:</strong> Process multiple participants and nights at once and export one combined study workbook."
        : "<strong>Single Recording:</strong> Inspect, clean, and analyze one participant's night in detail.";
    }
    if ($("single_recording_view")) $("single_recording_view").classList.toggle("hidden", targetMode !== "single");
    if ($("batch_study_view")) $("batch_study_view").classList.toggle("hidden", targetMode !== "batch");
    updateDrilldownBanner();

    if (targetMode === "batch" && !skipFetch) {
      if (prevMode === "single" && state.overview && !state.drilldownRecKey) {
        apiJson("/api/preprocess/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildPreprocessUiPayload())
        }).catch(function () {}).finally(function () {
          loadStudyCatalog();
        });
      } else {
        loadStudyCatalog();
      }
    } else if (targetMode === "single" && !skipFetch && state.needsSingleRefreshFromGlobal) {
      state.needsSingleRefreshFromGlobal = false;
      apiJson("/api/state").then(function (initSt) {
        if (initSt.scanned) renderOverview(initSt);
        if (initSt.artifact_config) {
          var ac = initSt.artifact_config;
          if ($("flat_slider") && ac.flat_uv != null) { $("flat_slider").value = ac.flat_uv; $("flat_val").textContent = ac.flat_uv + " µV"; }
          if ($("ptp_slider") && ac.ptp_uv != null) { $("ptp_slider").value = ac.ptp_uv; $("ptp_val").textContent = ac.ptp_uv + " µV"; }
          if ($("step_slider") && ac.step_uv_ms != null) { $("step_slider").value = ac.step_uv_ms; $("step_val").textContent = ac.step_uv_ms + " µV/ms"; }
          if ($("emg_slider") && ac.emg_uv != null) { $("emg_slider").value = ac.emg_uv; $("emg_val").textContent = ac.emg_uv + " µV"; }
        }
        if ($("epoch_len_slider") && initSt.epoch_len != null) {
          $("epoch_len_slider").value = initSt.epoch_len;
          $("epoch_len_val").textContent = initSt.epoch_len + " s";
        }
      }).catch(function () {});
    }
  }

  function syncStudySelectedPill() {
    if (!$("study_selected_pill")) return;
    var recs = (state.studyCatalog && state.studyCatalog.recordings) || [];
    var nSel = recs.filter(function (r) { return Boolean(state.studyCheckedMap[r.recording_key]); }).length;
    $("study_selected_pill").textContent = nSel + " / " + recs.length + " selected";
    if ($("study_run_btn")) {
      $("study_run_btn").disabled = nSel === 0 || Boolean(state.activeStudyES);
    }
  }

  function renderStudyGlobalSummary(gs) {
    var wrap = $("study_global_summary_pills");
    if (!wrap || !gs) return;
    var refTxt = (gs.ref_channels && gs.ref_channels.length) ? gs.ref_channels.join("-") : "None";
    var exclTxt = (gs.bad_channels && gs.bad_channels.length) ? gs.bad_channels.join(", ") : "None";
    var interpTxt = (gs.interp_channels && gs.interp_channels.length) ? gs.interp_channels.join(", ") : "None";
    var ac = gs.artifact_config || {};
    wrap.innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Marker:</span> <strong>" + escHtml(gs.awake_marker || "Start_DreamReport") + "</strong> (" + (gs.window_min || 10) + " min" + (gs.snap_to_wake ? ", Align Wake" : "") + ")</span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Ref:</span> <strong>" + escHtml(refTxt) + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Filter:</span> <strong>" + (gs.l_freq || 0.3) + "&ndash;" + (gs.h_freq || 45) + " Hz</strong> (Notch " + (gs.notch_freq ? (gs.notch_freq + " Hz") : "Off") + ")</span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Bad Ch:</span> Excl <code>" + escHtml(exclTxt) + "</code> · Interp <code>" + escHtml(interpTxt) + "</code></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Artifacts (" + (gs.epoch_len || 4) + "s):</span> EMG " + (ac.emg_uv != null ? ac.emg_uv : 100) + "µV · Step " + (ac.step_uv_ms != null ? ac.step_uv_ms : 50) + " · PTP " + (ac.ptp_uv != null ? ac.ptp_uv : 400) + "µV · Flat " + (ac.flat_uv != null ? ac.flat_uv : 0.5) + "µV</span>";
  }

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
      "<th style='width:42px;'>Use</th>" +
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
        (r.raw_name ? ("<div class='hint-line' style='margin:0;'>" + escHtml(r.raw_name) + "</div>") : "");

      var tdPart = document.createElement("td");
      tdPart.innerHTML = (r.participant && r.participant !== "—")
        ? ("<span class='study-tag-pill'>" + escHtml(r.participant) + "</span>")
        : "<span style='color:var(--onera-muted);'>—</span>";

      var tdNight = document.createElement("td");
      tdNight.innerHTML = (r.night && r.night !== "—")
        ? ("<span class='study-tag-pill'>" + escHtml(r.night) + "</span>")
        : "<span style='color:var(--onera-muted);'>—</span>";

      var tdRaw = document.createElement("td");
      tdRaw.innerHTML = r.has_raw
        ? "<span class='study-status-pill is-ok'>Matched</span>"
        : "<span class='study-status-pill is-error'>Missing Raw</span>";

      var tdAw = document.createElement("td");
      tdAw.textContent = String(r.n_awakenings != null ? r.n_awakenings : 0);

      var tdOv = document.createElement("td");
      tdOv.innerHTML = r.has_overrides
        ? ("<span class='meta-pill is-sky'>" + escHtml(r.overrides_applied) + "</span>")
        : "<span style='color:var(--onera-muted);'>—</span>";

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

  function isNonRootFolderPath(p) {
    var s = String(p || "").trim();
    if (!s) return false;
    return ["C:\\", "C:/", "/", "~", "."].indexOf(s) < 0;
  }

  function loadStudyCatalog() {
    return apiJson("/api/study/catalog").then(function (cat) {
      state.studyCatalog = cat;
      if (cat.data_dir && $("study_data_dir_input")) $("study_data_dir_input").value = cat.data_dir;
      if (cat.markers_dir && $("study_markers_dir_input")) $("study_markers_dir_input").value = cat.markers_dir;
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
      if (cat.has_results) {
        fetchStudyResult();
      } else if (!cat.scanned && !state.autoScannedStudyOnce) {
        var candDir = ($("study_data_dir_input") && $("study_data_dir_input").value) || ($("data_dir_input") && $("data_dir_input").value) || "";
        if (isNonRootFolderPath(candDir)) {
          state.autoScannedStudyOnce = true;
          if ($("study_data_dir_input") && !$("study_data_dir_input").value.trim()) {
            $("study_data_dir_input").value = candDir.trim();
          }
          scanStudyDirectories();
        }
      }
    }).catch(function () {});
  }

  function scanStudyDirectories() {
    var dataDir = ($("study_data_dir_input") && $("study_data_dir_input").value.trim()) || "";
    var markersDir = ($("study_markers_dir_input") && $("study_markers_dir_input").value.trim()) || "";
    $("study_scan_dirs_btn").disabled = true;
    apiJson("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data_dir: dataDir, markers_dir: markersDir })
    }).then(function (ov) {
      renderOverview(ov);
      state.studyCheckedMap = {};
      return loadStudyCatalog();
    }).catch(function (err) {
      $("study_run_callout").className = "onera-callout is-danger";
      $("study_run_callout").textContent = "❌ Directory scan failed: " + err.message;
      $("study_run_callout").classList.remove("hidden");
    }).finally(function () {
      $("study_scan_dirs_btn").disabled = false;
    });
  }

  function fetchStudyResult() {
    return apiJson("/api/study/result").then(function (res) {
      state.studyResult = res;
      renderStudyMatrix(res);
      renderStudyExport(res);
      syncStudySubTabs();
      if (state.studySubtab === "figures" && res && res.rows && res.rows.length) {
        scheduleGroupFigures(20);
      }
      return res;
    }).catch(function () {});
  }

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
    setSegmentedValue($("study_subtab_seg"), tab);
    if ($("study_matrix_card")) $("study_matrix_card").classList.toggle("hidden", tab !== "qc");
    if ($("study_group_figures_card")) $("study_group_figures_card").classList.toggle("hidden", tab !== "figures");
    if ($("study_export_card")) $("study_export_card").classList.toggle("hidden", tab !== "export");
    if (tab === "figures") {
      scheduleGroupFigures(15);
    }
  }

  function setGroupFigureLoading(isLoading, msg) {
    var c = $("gf_results_content"), ov = $("gf_loading_overlay"), tx = $("gf_loading_text");
    if (c) c.classList.toggle("is-loading", Boolean(isLoading));
    if (ov) ov.classList.toggle("hidden", !isLoading);
    if (msg && tx) tx.textContent = msg;
  }

  function buildGroupFigureRequest() {
    var params = {};
    if (state.gfFigure === "psd") {
      params.roi = state.gfPsdRoi || "All EEG";
      if (params.roi === "Custom" && gfChanMs) params.channels = gfChanMs.getSelected();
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

    if (res.available_channels && gfChanMs) {
      var prevSel = gfChanMs.getSelected();
      gfChanMs.setOptions(res.available_channels, prevSel.length ? prevSel : res.available_channels.slice(0, 4));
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
        renderKpiCards(apGrid, res.aperiodic_summary.map(function (a) {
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

    var titles = {
      psd: "Grand-Average PSD & 1/f (" + (res.roi || "All EEG") + ")",
      topomap: "Group Scalp Topographies" + (res.contrast ? (" + " + res.contrast[0] + " − " + res.contrast[1]) : ""),
      trajectory: "Group Pre-Awakening Trajectory — " + (res.metric || state.gfTrajMetric),
      spectrogram: "Group Time-Frequency Spectrogram" + (res.contrast ? (" + " + res.contrast[0] + " − " + res.contrast[1]) : ""),
      biomarker: "Biomarker Comparison — " + ((res.plot_data && res.plot_data.biomarker_label) || state.gfBiomarker),
      wpli: "Group wPLI Connectivity — " + (res.band || state.gfWpliBand)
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

    renderDataTable($("gf_stats_table_wrap"), res.stats_table || { columns: [], rows: [] }, { paginate: false });
  }

  function downloadGroupFigureStats(fmt) {
    var body = buildGroupFigureRequest();
    body.fmt = fmt || "csv";
    fetch("/api/study/group-figures/export-stats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          throw new Error((d && d.detail) || ("Stats export failed (" + res.status + ")"));
        });
      }
      var cd = res.headers.get("Content-Disposition") || "";
      var m = cd.match(/filename="([^"]+)"/);
      var fname = m ? m[1] : ("onera_group_stats." + (fmt || "csv"));
      return res.blob().then(function (blob) { downloadBlob(blob, fname); });
    }).catch(function (err) {
      alert(err.message);
    });
  }

  function startStudyBatch() {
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

    if (state.activeStudyES) {
      try { state.activeStudyES.close(); } catch (e) {}
      state.activeStudyES = null;
    }
    state.lastStudyCompletedCount = -1;

    var minPct = Number($("study_qc_pct_input") && $("study_qc_pct_input").value);
    var minEp = Number($("study_qc_ep_input") && $("study_qc_ep_input").value);
    if (!Number.isFinite(minPct)) minPct = 20;
    if (!Number.isFinite(minEp)) minEp = 3;

    $("study_run_callout").classList.add("hidden");
    $("study_progress_card").classList.remove("hidden");
    $("study_progress_title").textContent = "Running Batch Export...";
    $("study_progress_fill").style.width = "3%";
    $("study_progress_pct").textContent = "3%";
    $("study_progress_subtitle").textContent = "Initializing sequential batch queue (" + chosen.length + " recordings)...";
    $("study_run_btn").disabled = true;
    $("study_cancel_btn").classList.remove("hidden");
    $("study_cancel_btn").disabled = false;

    apiJson("/api/study/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recording_keys: chosen,
        min_clean_pct: minPct,
        min_clean_epochs: Math.round(minEp)
      })
    }).then(function (res) {
      subscribeStudyProgress(res.job_id);
    }).catch(function (err) {
      $("study_progress_card").classList.add("hidden");
      $("study_cancel_btn").classList.add("hidden");
      $("study_run_btn").disabled = false;
      $("study_run_callout").className = "onera-callout is-danger";
      $("study_run_callout").textContent = "❌ Could not start Batch Export: " + err.message;
      $("study_run_callout").classList.remove("hidden");
    });
  }

  function subscribeStudyProgress(jobId) {
    var es = new EventSource("/api/study/progress/" + encodeURIComponent(jobId));
    state.activeStudyES = es;
    es.onmessage = function (ev) {
      var job = JSON.parse(ev.data || "{}");
      $("study_progress_pct").textContent = (job.pct || 0) + "%";
      $("study_progress_fill").style.width = (job.pct || 0) + "%";
      if (job.subtitle) $("study_progress_subtitle").textContent = job.subtitle;

      if (typeof job.completed_count === "number" && job.completed_count !== state.lastStudyCompletedCount) {
        state.lastStudyCompletedCount = job.completed_count;
        fetchStudyResult();
      }

      if (job.status === "done" || job.status === "cancelled" || job.status === "error") {
        es.close();
        state.activeStudyES = null;
        $("study_progress_card").classList.add("hidden");
        $("study_cancel_btn").classList.add("hidden");
        syncStudySelectedPill();
        fetchStudyResult();

        var c = $("study_run_callout");
        if (job.status === "error") {
          c.className = "onera-callout is-danger";
          c.textContent = "❌ Batch Export failed: " + (job.error || "Unknown error");
          c.classList.remove("hidden");
        } else if (job.status === "cancelled") {
          c.className = "onera-callout is-warn";
          c.textContent = "⏹ Batch Export cancelled safely. Partial completed recordings remain inspectable below.";
          c.classList.remove("hidden");
        } else {
          c.classList.add("hidden");
        }
      }
    };
    es.onerror = function () {
      if (es.readyState === EventSource.CLOSED) {
        state.activeStudyES = null;
        $("study_cancel_btn").classList.add("hidden");
        syncStudySelectedPill();
      }
    };
  }

  function cancelStudyBatch() {
    $("study_cancel_btn").disabled = true;
    apiJson("/api/study/cancel", { method: "POST" }).catch(function () {});
  }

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
      "<span class='meta-pill is-sage'><strong>Clean OK:</strong> " + (sc.ok || 0) + "</span>" +
      "<span class='meta-pill " + ((sc.flagged || 0) > 0 ? "is-coral" : "") + "'><strong>Flagged QC:</strong> " + (sc.flagged || 0) + "</span>" +
      "<span class='meta-pill " + ((sc.error || 0) > 0 ? "is-coral" : "") + "'><strong>Errors:</strong> " + (sc.error || 0) + "</span>" +
      "<span class='meta-pill is-sky'><strong>Overrides:</strong> " + (sc.with_overrides || 0) + "</span>";

    var filter = state.studyMatrixFilter || "all";
    var rows = res.rows.filter(function (row) {
      if (filter === "flagged") return row.status === "flagged" || row.status === "error";
      if (filter === "overrides") return Boolean(row.has_overrides);
      return true;
    });

    var wrapOuter = document.createElement("div");
    wrapOuter.className = "data-table-wrap";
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

    var tbody = table.querySelector("tbody");
    rows.forEach(function (r) {
      var tr = document.createElement("tr");
      tr.className = "is-clickable";
      if (r.status === "error") tr.classList.add("qc-row-error");
      else if (r.status === "flagged") tr.classList.add("qc-row-flagged");
      tr.onclick = function () { enterStudyDrilldown(r.recording_key, null); };

      var tdRec = document.createElement("td");
      tdRec.innerHTML = "<strong>" + escHtml(r.label || r.recording_key) + "</strong>";

      var tdPn = document.createElement("td");
      tdPn.textContent = (r.participant || "—") + " · " + (r.night || "—");

      var tdWn = document.createElement("td");
      var tst = r.tst_min != null ? (Number(r.tst_min).toFixed(1) + " min") : "—";
      var se = r.se_pct != null ? (Number(r.se_pct).toFixed(1) + "%") : "—";
      tdWn.textContent = tst + " · " + se;

      var tdClean = document.createElement("td");
      tdClean.innerHTML = r.overall_clean_pct != null
        ? ("<strong>" + Number(r.overall_clean_pct).toFixed(1) + "%</strong>")
        : "—";

      var tdChips = document.createElement("td");
      var chipsWrap = document.createElement("div");
      chipsWrap.className = "qc-chips-wrap";
      (r.awakenings_qc || []).forEach(function (aw) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "qc-chip " + (aw.flagged ? "is-flagged" : "is-ok");
        btn.textContent = "A#" + aw.awakening_num;
        btn.title = "A#" + aw.awakening_num + ": " + aw.clean_pct + "% clean (" +
          aw.n_clean + "/" + aw.n_total + " epochs)" +
          (aw.flagged && aw.flag_reason ? (" — " + aw.flag_reason) : "") +
          " — Click to inspect";
        btn.onclick = function (ev) {
          ev.stopPropagation();
          enterStudyDrilldown(r.recording_key, aw.index);
        };
        chipsWrap.appendChild(btn);
      });
      if (!r.awakenings_qc || !r.awakenings_qc.length) {
        chipsWrap.innerHTML = "<span style='color:var(--onera-muted);'>—</span>";
      }
      tdChips.appendChild(chipsWrap);

      var tdOv = document.createElement("td");
      tdOv.innerHTML = r.has_overrides
        ? ("<span class='meta-pill is-sky'>" + escHtml(r.overrides_applied) + "</span>")
        : "<span style='color:var(--onera-muted);'>—</span>";

      var tdStatus = document.createElement("td");
      var stClass = r.status === "ok" ? "is-ok" : (r.status === "error" ? "is-error" : (r.status === "flagged" ? "is-flagged" : "is-pending"));
      var stLabel = r.status === "ok"
        ? "Clean OK"
        : (r.status === "error"
          ? ("Error: " + (r.error_msg || "Failed"))
          : (r.status === "flagged"
            ? (r.n_flagged + " Flagged")
            : "Pending"));
      var pill = document.createElement("span");
      pill.className = "study-status-pill " + stClass;
      pill.textContent = stLabel;
      if (r.error_msg) pill.title = r.error_msg;
      tdStatus.appendChild(pill);

      tr.appendChild(tdRec);
      tr.appendChild(tdPn);
      tr.appendChild(tdWn);
      tr.appendChild(tdClean);
      tr.appendChild(tdChips);
      tr.appendChild(tdOv);
      tr.appendChild(tdStatus);
      tbody.appendChild(tr);
    });

    wrapOuter.appendChild(table);
    var wrap = $("study_matrix_wrap");
    wrap.innerHTML = "";
    wrap.appendChild(wrapOuter);
  }

  function getSelectedStudySheets() {
    var out = [];
    document.querySelectorAll(".study-sheet-chk").forEach(function (c) {
      if (c.checked) out.push(c.value);
    });
    return out;
  }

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
      var b = document.createElement("button");
      b.type = "button";
      b.className = "sheet-tab-btn" + (sh.key === state.studyActiveSheetKey ? " is-active" : "");
      b.textContent = sh.label + " (" + sh.n_rows + ")";
      b.onclick = function () {
        state.studyActiveSheetKey = sh.key;
        renderStudyExport(state.studyResult);
      };
      tabsEl.appendChild(b);
    });

    var activeSh = sheets.find(function (s) { return s.key === state.studyActiveSheetKey; }) || sheets[0];
    renderDataTable(wrapEl, activeSh.table, { paginate: true, pageSize: 25 });
  }

  function downloadStudyFile() {
    var fmt = ($("study_export_format_select") && $("study_export_format_select").value) || "xlsx";
    var payload = {
      fmt: fmt,
      filename: ($("study_export_filename_input") && $("study_export_filename_input").value) || "onera_study_master.xlsx",
      sheets: getSelectedStudySheets(),
      wide_scope: state.studyExportWideScope || "summary"
    };
    fetch("/api/study/export/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          throw new Error((d && d.detail) || ("Study export failed (" + res.status + ")"));
        });
      }
      var cd = res.headers.get("Content-Disposition") || "";
      var m = cd.match(/filename="([^"]+)"/);
      var fname = m ? m[1] : ("onera_study_master." + fmt);
      return res.blob().then(function (blob) { downloadBlob(blob, fname); });
    }).catch(function (err) {
      alert(err.message);
    });
  }

  function saveStudyFile() {
    var fmt = ($("study_export_format_select") && $("study_export_format_select").value) || "xlsx";
    apiJson("/api/study/export/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fmt: fmt,
        save_dir: ($("study_export_dir_input") && $("study_export_dir_input").value) || "",
        filename: ($("study_export_filename_input") && $("study_export_filename_input").value) || "onera_study_master.xlsx",
        sheets: getSelectedStudySheets(),
        wide_scope: state.studyExportWideScope || "summary"
      })
    }).then(function (res) {
      var st = $("study_export_save_callout");
      st.className = "onera-callout is-success";
      st.textContent = "✅ Saved " + res.n_rows + " total rows across selected sheets to: " + res.target_path;
      st.classList.remove("hidden");
    }).catch(function (err) {
      var st = $("study_export_save_callout");
      st.className = "onera-callout is-danger";
      st.textContent = "❌ Failed to save study workbook: " + err.message;
      st.classList.remove("hidden");
    });
  }

  function enterStudyDrilldown(recKey, segIdx) {
    state.drilldownOpenArtifacts = segIdx != null;
    apiJson("/api/study/drilldown/enter", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recording_key: recKey,
        segment_idx: segIdx != null ? Number(segIdx) : null
      })
    }).then(function (res) {
      state.drilldownRecKey = res.recording_key;
      state.drilldownRecLabel = res.recording_label || res.recording_key;
      state.activeSegmentIdx = res.target_segment_idx || 0;
      switchAppMode("single", true);
      setPipelineCollapsed(false);
      if (res.overview) renderOverview(res.overview);
      updateDrilldownBanner();

      if (res.job_id) {
        subscribePreprocessProgress(res.job_id);
      } else {
        hidePostPreprocessSections();
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    }).catch(function (err) {
      var c = $("study_run_callout");
      c.className = "onera-callout is-danger";
      c.textContent = "❌ Could not open recording drill-down: " + err.message;
      c.classList.remove("hidden");
    });
  }

  function commitStudyDrilldown() {
    if (state.committingDrilldown) return;
    state.committingDrilldown = true;
    var backBtn = $("drilldown_back_btn");
    var resetBtn = $("drilldown_reset_btn");
    var prevBackText = backBtn ? backBtn.textContent : "← Back to Batch Matrix";
    if (backBtn) {
      backBtn.disabled = true;
      backBtn.textContent = "Saving & Recalculating...";
    }
    if (resetBtn) resetBtn.disabled = true;

    var uiState = buildPreprocessUiPayload();
    if ($("epoch_len_slider")) uiState.epoch_len = Number($("epoch_len_slider").value);
    if ($("flat_slider")) uiState.flat_uv = Number($("flat_slider").value);
    if ($("ptp_slider")) uiState.ptp_uv = Number($("ptp_slider").value);
    if ($("step_slider")) uiState.step_uv_ms = Number($("step_slider").value);
    if ($("emg_slider")) uiState.emg_uv = Number($("emg_slider").value);
    if ($("rem_ch1_select") && $("rem_ch1_select").value) uiState.rem_eog_ch1 = $("rem_ch1_select").value;
    if ($("rem_ch2_select") && $("rem_ch2_select").value) uiState.rem_eog_ch2 = $("rem_ch2_select").value;
    if ($("rem_min_amp_input")) uiState.rem_min_amp_uv = Number($("rem_min_amp_input").value);
    if ($("rem_dur_min_input")) uiState.rem_dur_min = Number($("rem_dur_min_input").value);
    if ($("rem_dur_max_input")) uiState.rem_dur_max = Number($("rem_dur_max_input").value);
    if ($("rem_scope_seg")) uiState.rem_only = getSegmentedValue($("rem_scope_seg"), "rem") !== "full";
    if ($("phys_ecg_select") && $("phys_ecg_select").value) uiState.phys_ecg_ch = $("phys_ecg_select").value;
    if ($("phys_emg_select") && $("phys_emg_select").value) uiState.phys_emg_ch = $("phys_emg_select").value;
    if ($("phys_resp_select") && $("phys_resp_select").value) uiState.phys_resp_ch = $("phys_resp_select").value;

    apiJson("/api/study/drilldown/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(uiState)
    }).then(function (res) {
      state.drilldownRecKey = null;
      state.drilldownRecLabel = "";
      state.drilldownOpenArtifacts = false;
      state.needsSingleRefreshFromGlobal = true;
      state.studyResult = res;
      switchAppMode("batch", true);
      loadStudyCatalog().then(function () {
        renderStudyMatrix(res);
        renderStudyExport(res);
        syncStudySubTabs();
      });
    }).catch(function (err) {
      alert("Failed to commit overrides back to Batch Export: " + err.message);
    }).finally(function () {
      state.committingDrilldown = false;
      if (backBtn) {
        backBtn.disabled = false;
        backBtn.textContent = prevBackText;
      }
      if (resetBtn) resetBtn.disabled = false;
    });
  }

  function resetStudyDrilldown() {
    if (!state.drilldownRecKey) return;
    apiJson("/api/study/drilldown/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recording_key: state.drilldownRecKey })
    }).then(function (res) {
      state.drilldownOpenArtifacts = true;
      state.activeSegmentIdx = res.target_segment_idx || 0;
      setPipelineCollapsed(false);
      if (res.overview) renderOverview(res.overview);
      updateDrilldownBanner();
      if (res.job_id) {
        subscribePreprocessProgress(res.job_id);
      } else {
        hidePostPreprocessSections();
      }
    }).catch(function (err) {
      alert("Failed to reset recording to Global settings: " + err.message);
    });
  }

  /* ====================================================================== */
  /* INITIALIZATION                                                         */
  /* ====================================================================== */
  function init() {
    var lifecycleSource = null;
    var lifecycleUnloading = false;
    var lifecycleRetryTimer = null;

    function closeLifecycle() {
      lifecycleUnloading = true;
      if (lifecycleRetryTimer) {
        clearTimeout(lifecycleRetryTimer);
        lifecycleRetryTimer = null;
      }
      if (lifecycleSource) {
        try { lifecycleSource.close(); } catch (e) {}
        lifecycleSource = null;
      }
    }

    function connectLifecycle() {
      if (lifecycleUnloading || typeof EventSource === "undefined") return;
      if (lifecycleSource) {
        try { lifecycleSource.close(); } catch (e) {}
      }
      try {
        lifecycleSource = new EventSource("/api/lifecycle");
        lifecycleSource.onerror = function () {
          if (lifecycleUnloading) return;
          if (lifecycleSource && lifecycleSource.readyState === EventSource.CLOSED && !lifecycleRetryTimer) {
            lifecycleRetryTimer = setTimeout(function () {
              lifecycleRetryTimer = null;
              connectLifecycle();
            }, 1500);
          }
        };
      } catch (e) {}
    }

    connectLifecycle();
    window.addEventListener("pagehide", closeLifecycle);
    window.addEventListener("beforeunload", closeLifecycle);

    charts.hypno = window.OneraPlots.createHypnogramPlot(
      $("hypno_canvas"),
      $("hypno_tooltip"),
      $("hypno_legend"),
      $("hypno_marker_actions"),
      $("hypno_rename_popover"),
      function () {
        $("hypno_reset_visuals_btn").classList.toggle("hidden", !charts.hypno.hasVisualEdits());
      }
    );
    charts.psdRaw = window.OneraPlots.createPsdChart($("psd_raw_canvas"), $("psd_raw_tooltip"));
    charts.psdFilt = window.OneraPlots.createPsdChart($("psd_filt_canvas"), $("psd_filt_tooltip"));
    charts.artBar = window.OneraPlots.createBarChart($("art_bar_canvas"), $("art_bar_tooltip"));
    charts.artBefore = window.OneraPlots.createPsdChart($("art_before_canvas"), $("art_before_tooltip"));
    charts.artAfter = window.OneraPlots.createPsdChart($("art_after_canvas"), $("art_after_tooltip"));
    charts.spectralPsd = window.OneraPlots.createPsdChart($("spectral_psd_canvas"), $("spectral_psd_tooltip"));
    var trajMarkerState = { hiddenIds: new Set(), renames: {}, lastCtxKey: null };
    function syncTrajMarkers() {
      var hasEdits = charts.trajBands && charts.trajBands.hasMarkerEdits();
      if ($("traj_reset_markers_btn")) $("traj_reset_markers_btn").classList.toggle("hidden", !hasEdits);
      if (charts.trajBands) charts.trajBands.redraw();
      if (charts.trajRatios) charts.trajRatios.redraw();
    }
    charts.trajBands = window.OneraPlots.createTrajectoryChart($("traj_bands_canvas"), $("traj_bands_tooltip"), {
      dualAxis: false,
      actionsEl: $("traj_bands_marker_actions"),
      popoverEl: $("traj_bands_rename_popover"),
      markerState: trajMarkerState,
      onMarkerChange: syncTrajMarkers
    });
    charts.trajRatios = window.OneraPlots.createTrajectoryChart($("traj_ratios_canvas"), $("traj_ratios_tooltip"), {
      dualAxis: true,
      actionsEl: $("traj_ratios_marker_actions"),
      popoverEl: $("traj_ratios_rename_popover"),
      markerState: trajMarkerState,
      onMarkerChange: syncTrajMarkers
    });
    charts.microTimeline = window.OneraPlots.createMicroTimelineChart($("micro_timeline_canvas"), $("micro_timeline_tooltip"), {
      actionsEl: $("micro_marker_actions"),
      popoverEl: $("micro_rename_popover"),
      onMarkerChange: function () {
        if ($("micro_reset_markers_btn")) {
          $("micro_reset_markers_btn").classList.toggle("hidden", !charts.microTimeline.hasMarkerEdits());
        }
      }
    });
    charts.couplingPolar = window.OneraPlots.createPolarPhaseChart($("coupling_polar_canvas"), $("coupling_polar_tooltip"));
    charts.remTrace = window.OneraPlots.createRemRasterChart($("rem_trace_canvas"), $("rem_trace_tooltip"), {
      actionsEl: $("rem_marker_actions"),
      popoverEl: $("rem_rename_popover"),
      onMarkerChange: function () {
        if ($("rem_reset_markers_btn")) {
          $("rem_reset_markers_btn").classList.toggle("hidden", !charts.remTrace.hasMarkerEdits());
        }
      }
    });
    charts.compBar = window.OneraPlots.createGroupedBarChart($("comp_bar_canvas"), $("comp_bar_tooltip"));
    charts.compTraj = window.OneraPlots.createTrajectoryChart($("comp_traj_canvas"), $("comp_traj_tooltip"), {
      dualAxis: false,
      actionsEl: $("comp_marker_actions"),
      popoverEl: $("comp_rename_popover"),
      onMarkerChange: function () {
        if ($("comp_reset_markers_btn")) {
          $("comp_reset_markers_btn").classList.toggle("hidden", !charts.compTraj.hasMarkerEdits());
        }
      }
    });
    charts.asymPairs = window.OneraPlots.createDivergingBarChart($("asym_pairs_canvas"), $("asym_pairs_tooltip"));
    charts.asymAp = window.OneraPlots.createDivergingBarChart($("asym_ap_canvas"), $("asym_ap_tooltip"));
    charts.wpliMatrix = window.OneraPlots.createWpliMatrixChart($("wpli_matrix_canvas"), $("wpli_matrix_tooltip"));

    var physMarkerState = { hiddenIds: new Set(), renames: {}, lastCtxKey: null };
    function syncPhysMarkers() {
      [["physEcg", "phys_ecg_reset_markers_btn"], ["physEmg", "phys_emg_reset_markers_btn"], ["physResp", "phys_resp_reset_markers_btn"]].forEach(function (pair) {
        var chObj = charts[pair[0]];
        var btnEl = $(pair[1]);
        if (chObj && chObj.redraw) chObj.redraw();
        if (btnEl && chObj && chObj.hasMarkerEdits) btnEl.classList.toggle("hidden", !chObj.hasMarkerEdits());
      });
    }
    charts.physEcg = window.OneraPlots.createPhysTraceChart($("phys_ecg_canvas"), $("phys_ecg_tooltip"), {
      colorKey: "art",
      actionsEl: $("phys_ecg_marker_actions"),
      popoverEl: $("phys_ecg_rename_popover"),
      markerState: physMarkerState,
      onMarkerChange: syncPhysMarkers
    });
    charts.physEmg = window.OneraPlots.createPhysTraceChart($("phys_emg_canvas"), $("phys_emg_tooltip"), {
      colorKey: "steel",
      actionsEl: $("phys_emg_marker_actions"),
      popoverEl: $("phys_emg_rename_popover"),
      markerState: physMarkerState,
      onMarkerChange: syncPhysMarkers
    });
    charts.physResp = window.OneraPlots.createPhysTraceChart($("phys_resp_canvas"), $("phys_resp_tooltip"), {
      colorKey: "sage",
      actionsEl: $("phys_resp_marker_actions"),
      popoverEl: $("phys_resp_rename_popover"),
      markerState: physMarkerState,
      onMarkerChange: syncPhysMarkers
    });
    charts.wholeTopo = window.OneraPlots.createTopomapStrip($("whole_topo_canvas"), $("whole_topo_tooltip"));
    charts.dynTopo = window.OneraPlots.createTopomapStrip($("dyn_topo_canvas"), $("dyn_topo_tooltip"));
    charts.topoTimeline = window.OneraPlots.createTopoTimeline($("topo_timeline_canvas"), $("topo_timeline_tooltip"), {
      onScrub: function (startMin, isFinal) {
        if ($("compare_stim_chk").checked) return;
        var subWinMin = (Number($("topo_win_select").value) || 30) / 60.0;
        var minStart = -state.topoTotalDurMin;
        var maxStart = Math.min(0, -subWinMin);
        var clamped = Math.max(minStart, Math.min(maxStart, startMin));
        state.topoSliderMin = clamped;
        charts.topoTimeline.setPreviewWindow(clamped, Math.min(0, clamped + subWinMin));
        scheduleDynamicTopomap(isFinal ? 10 : 35);
      },
      onSplitResize: function (preSec, postSec, isFinal) {
        state.splitPreSec = preSec;
        state.splitPostSec = postSec;
        updateSplitBadgeUI();
        scheduleDynamicTopomap(isFinal ? 10 : 40);
      },
      isSplitLocked: function () {
        return $("split_lock_widths_chk").checked;
      }
    });
    charts.tfr = window.OneraPlots.createSpectrogramChart(
      $("tfr_canvas"),
      $("tfr_tooltip"),
      $("tfr_marker_actions"),
      function () {
        $("tfr_reset_markers_btn").classList.toggle("hidden", !charts.tfr.hasHiddenMarkers());
      },
      $("tfr_rename_popover")
    );
    if ($("tfr_multi_canvas")) {
      charts.tfrMulti = window.OneraPlots.createMultiSpectrogramChart($("tfr_multi_canvas"), $("tfr_tooltip"));
    }
    if ($("rem_ws_canvas")) {
      charts.remWs = window.OneraPlots.createBiomarkerComparisonChart($("rem_ws_canvas"), $("rem_trace_tooltip"));
    }
    if ($("micro_ws_canvas")) {
      charts.microWs = window.OneraPlots.createBiomarkerComparisonChart($("micro_ws_canvas"), $("micro_timeline_tooltip"));
    }
    if ($("gf_psd_canvas")) {
      charts.gfPsd = window.OneraPlots.createPsdChart($("gf_psd_canvas"), $("gf_tooltip"));
      charts.gfTopo = window.OneraPlots.createTopomapStrip($("gf_topo_canvas"), $("gf_tooltip"));
      charts.gfTraj = window.OneraPlots.createTrajectoryChart($("gf_traj_canvas"), $("gf_tooltip"), { dualAxis: false });
      charts.gfSpec = window.OneraPlots.createMultiSpectrogramChart($("gf_spec_canvas"), $("gf_tooltip"));
      charts.gfBio = window.OneraPlots.createBiomarkerComparisonChart($("gf_bio_canvas"), $("gf_tooltip"));
      charts.gfWpli = window.OneraPlots.createWpliMatrixChart($("gf_wpli_canvas"), $("gf_tooltip"));
    }

    applyTheme(currentTheme, false);

    // Zone A Pipeline Ribbon & Collapsible Sub-Panels
    try {
      var savedAutoCol = localStorage.getItem("onera-auto-collapse-pipeline");
      if (savedAutoCol !== null) $("auto_collapse_pipeline_chk").checked = savedAutoCol === "1";
    } catch (e) {}
    $("auto_collapse_pipeline_chk").onchange = function () {
      try { localStorage.setItem("onera-auto-collapse-pipeline", $("auto_collapse_pipeline_chk").checked ? "1" : "0"); } catch (e) {}
    };
    $("edit_pipeline_btn").onclick = function () { setPipelineCollapsed(false); };
    $("collapse_pipeline_btn").onclick = function () { setPipelineCollapsed(true); };

    $("toggle_filter_psds_btn").onclick = function () {
      var hidden = $("filter_val_grid").classList.toggle("hidden");
      $("toggle_filter_psds_btn").textContent = hidden ? "▸ Check Filter PSDs" : "▾ Hide Filter PSDs";
      if (!hidden) {
        setTimeout(function () {
          charts.psdRaw.setTheme(currentTheme);
          charts.psdFilt.setTheme(currentTheme);
        }, 20);
      }
    };

    // Zone B Module Bar & Multi-View Pinning
    document.querySelectorAll("#module_bar .mod-tile").forEach(function (tile) {
      var mod = tile.dataset.mod;
      tile.querySelector(".mod-main-btn").onclick = function () { switchToModule(mod); };
      tile.querySelector(".mod-pin-btn").onclick = function (e) {
        e.stopPropagation();
        togglePinModule(mod);
      };
    });
    $("pin_mode_btn").onclick = function () {
      if (state.pinnedModules.size > 0) {
        var firstPinned = Array.from(state.pinnedModules)[0] || null;
        state.pinnedModules.clear();
        state.activeModule = firstPinned;
      } else {
        ALL_MODULES.forEach(function (m) {
          if (isModuleUnlocked(m)) state.pinnedModules.add(m);
        });
      }
      syncWorkspaceModules();
    };
    if ($("nav_rec_select")) {
      $("nav_rec_select").onchange = function () {
        switchParticipantFromBar($("nav_rec_select").value);
      };
    }
    if ($("nav_prev_rec_btn")) {
      $("nav_prev_rec_btn").onclick = function () {
        var recs = state.recordingsList || [];
        var idx = recs.indexOf($("nav_rec_select").value);
        if (idx > 0) switchParticipantFromBar(recs[idx - 1]);
      };
    }
    if ($("nav_next_rec_btn")) {
      $("nav_next_rec_btn").onclick = function () {
        var recs = state.recordingsList || [];
        var idx = recs.indexOf($("nav_rec_select").value);
        if (idx >= 0 && idx < recs.length - 1) switchParticipantFromBar(recs[idx + 1]);
      };
    }

    recCombo = createComboBox($("rec_combobox"), selectRecording);
    eventMarkersMs = createMultiSelect($("event_markers_ms"), function () {
      scheduleTargetUpdate(false);
    }, "Filter markers...");
    hypnoMarkersMs = createMultiSelect($("hypno_markers_ms"), function (sel) {
      apiJson("/api/hypno/markers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hypno_markers: sel })
      }).then(function (res) {
        if (res.hypnogram) charts.hypno.setData(res.hypnogram);
      }).catch(function () {});
    }, "Filter markers...");
    refChannelsMs = createMultiSelect($("ref_channels_ms"), null, "Filter channels...");
    badChannelsMs = createMultiSelect($("bad_channels_ms"), function (sel) {
      if (interpChannelsMs) {
        var curInterp = interpChannelsMs.getSelected().filter(function (c) { return sel.indexOf(c) < 0; });
        interpChannelsMs.setSelected(curInterp);
      }
    }, "Filter channels...");
    interpChannelsMs = createMultiSelect($("interp_channels_ms"), function (sel) {
      if (badChannelsMs) {
        var curBad = badChannelsMs.getSelected().filter(function (c) { return sel.indexOf(c) < 0; });
        badChannelsMs.setSelected(curBad);
      }
    }, "Filter EEG channels...");
    trajChanMs = createMultiSelect($("traj_chan_ms"), function () {
      scheduleTrajectoryCompute(60);
    }, "Filter EEG channels...");
    tfrChanMs = createMultiSelect($("tfr_chan_ms"), function () {
      scheduleSpectrogram(60);
    }, "Filter EEG channels...");
    if ($("gf_psd_chan_ms")) {
      gfChanMs = createMultiSelect($("gf_psd_chan_ms"), function () {
        scheduleGroupFigures(60);
      }, "Filter EEG channels...");
    }

    // Single Recording View Scope (Single Awakening | Mean (All) | By Condition)
    if ($("nav_scope_seg")) {
      wireSegmentedControl($("nav_scope_seg"), function (val) {
        state.viewScope = val || "single";
        state.wsPayloads = {};
        state.wsLastMeta = null;
        syncScopeUI();
        markAllPostPrepDirty();
        syncWorkspaceModules();
      });
    }
    if ($("nav_scope_groupby_select")) {
      $("nav_scope_groupby_select").onchange = function () {
        state.viewGroupBy = $("nav_scope_groupby_select").value || "event";
        state.wsPayloads = {};
        state.wsLastMeta = null;
        syncScopeUI();
        markAllPostPrepDirty();
        syncWorkspaceModules();
      };
    }
    if ($("scope_cond_a_select")) {
      $("scope_cond_a_select").onchange = function () {
        state.scopeCondA = $("scope_cond_a_select").value;
        markAllPostPrepDirty();
        syncWorkspaceModules();
      };
    }
    if ($("scope_cond_b_select")) {
      $("scope_cond_b_select").onchange = function () {
        state.scopeCondB = $("scope_cond_b_select").value;
        markAllPostPrepDirty();
        syncWorkspaceModules();
      };
    }
    if ($("micro_ws_metric_select")) {
      $("micro_ws_metric_select").onchange = function () {
        state.wsMicroBiomarker = $("micro_ws_metric_select").value || "spindle_density";
        computeMicroNow();
      };
    }
    if ($("rem_ws_metric_select")) {
      $("rem_ws_metric_select").onchange = function () {
        state.wsRemBiomarker = $("rem_ws_metric_select").value || "rem_density_per_min";
        computeRemNow();
      };
    }

    // Header & Modals
    $("theme_toggle_btn").onclick = cycleTheme;
    if ($("fs_toggle_btn")) $("fs_toggle_btn").onclick = toggleWindowFS;
    var onDocFsChange = function () {
      if (!hasNativeFs()) {
        isWindowFS = Boolean(getDocFsEl());
        syncFsBtn();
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
      btn.onclick = function () { openHowModal(btn.dataset.how); };
    });
    $("how_modal_close_btn").onclick = closeHowModal;
    $("how_modal").addEventListener("click", function (e) {
      if (e.target === $("how_modal")) closeHowModal();
    });

    if ($("update_available_pill")) {
      $("update_available_pill").onclick = function () { $("update_modal").classList.remove("hidden"); };
    }
    $("update_modal_close_btn").onclick = function () { $("update_modal").classList.add("hidden"); };
    $("update_modal").addEventListener("click", function (e) {
      if (e.target === $("update_modal")) $("update_modal").classList.add("hidden");
    });

    window.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        if (!$("how_modal").classList.contains("hidden")) closeHowModal();
        if (!$("update_modal").classList.contains("hidden")) $("update_modal").classList.add("hidden");
        ["hypno_rename_popover", "traj_bands_rename_popover", "traj_ratios_rename_popover", "micro_rename_popover", "rem_rename_popover", "comp_rename_popover", "phys_ecg_rename_popover", "phys_emg_rename_popover", "phys_resp_rename_popover", "tfr_rename_popover"].forEach(function (pid) {
          if ($(pid) && !$(pid).classList.contains("hidden")) $(pid).classList.add("hidden");
        });
        if (isWindowFS && hasNativeFs()) {
          isWindowFS = false;
          syncFsBtn();
          try { window.pywebview.api.set_fullscreen(false); } catch (err) {}
        }
      }
    });

    // Import & Targeting
    $("scan_dirs_btn").onclick = scanDirectories;
    ["data_dir_input", "markers_dir_input"].forEach(function (id) {
      $(id).addEventListener("keydown", function (e) {
        if (e.key === "Enter") scanDirectories();
      });
    });
    $("awake_marker_select").onchange = function () { scheduleTargetUpdate(false); };
    $("window_size_input").oninput = function () { scheduleTargetUpdate(true); };
    $("fs_input").oninput = function () { scheduleTargetUpdate(true); };
    $("snap_to_wake_chk").onchange = function () {
      $("snap_wake_tol_wrap").classList.toggle("hidden", !$("snap_to_wake_chk").checked);
      scheduleTargetUpdate(true);
    };
    $("snap_wake_tol_input").onchange = function () { scheduleTargetUpdate(true); };

    // Hypnogram & Tables PNG/CSV/XLSX
    $("hypno_reset_visuals_btn").onclick = function () { charts.hypno.resetVisuals(); };
    $("hypno_reset_btn").onclick = function () { charts.hypno.resetZoom(); };
    bindFigureExportDropdown($("hypno_save_png_btn"), function () {
      var tc = (state.overview && state.overview.target_config) || {};
      var hyp = (state.overview && state.overview.hypnogram) || {};
      var dispMarkers = (charts.hypno && charts.hypno.getDisplayMarkers) ? charts.hypno.getDisplayMarkers() : (hyp.markers || []);
      return {
        kind: "hypno",
        canvas: $("hypno_canvas"),
        baseName: getRecLabel() + "_hypnogram",
        title: "Whole-Night Hypnogram — " + getRecLabel(),
        apaTitle: "Whole-Night Hypnogram",
        subtitle: "Awakening Marker: " + (tc.awake_marker || "—") + " | Window: " + (tc.window_min || 10) + " min",
        legendItems: charts.hypno ? charts.hypno.getExportLegend() : [],
        data: {
          stages: hyp.stages || [],
          epoch_sec: hyp.epoch_sec || 30.0,
          duration_hr: hyp.duration_hr || 0,
          windows: hyp.windows || [],
          markers: hyp.markers || [],
          display_markers: dispMarkers
        }
      };
    });
    $("download_stages_csv_btn").onclick = function () { downloadTableFile("stages", "csv"); };
    $("download_stages_xlsx_btn").onclick = function () { downloadTableFile("stages", "xlsx"); };
    $("download_stats_csv_btn").onclick = function () { downloadTableFile("stats", "csv"); };
    $("download_stats_xlsx_btn").onclick = function () { downloadTableFile("stats", "xlsx"); };
    $("download_bp_csv_btn").onclick = function () { downloadTableFile("bandpower", "csv"); };
    $("download_bp_xlsx_btn").onclick = function () { downloadTableFile("bandpower", "xlsx"); };
    $("download_ap_csv_btn").onclick = function () { downloadTableFile("aperiodic", "csv"); };
    $("download_ap_xlsx_btn").onclick = function () { downloadTableFile("aperiodic", "xlsx"); };
    $("download_traj_csv_btn").onclick = function () { downloadTableFile("trajectory", "csv"); };
    $("download_traj_xlsx_btn").onclick = function () { downloadTableFile("trajectory", "xlsx"); };
    $("download_micro_csv_btn").onclick = function () { downloadTableFile("micro", "csv"); };
    $("download_micro_xlsx_btn").onclick = function () { downloadTableFile("micro", "xlsx"); };
    $("download_coupling_csv_btn").onclick = function () { downloadTableFile("coupling", "csv"); };
    $("download_coupling_xlsx_btn").onclick = function () { downloadTableFile("coupling", "xlsx"); };
    $("download_rem_csv_btn").onclick = function () { downloadTableFile("rem", "csv"); };
    $("download_rem_xlsx_btn").onclick = function () { downloadTableFile("rem", "xlsx"); };
    $("download_comp_csv_btn").onclick = function () { downloadTableFile("complexity", "csv"); };
    $("download_comp_xlsx_btn").onclick = function () { downloadTableFile("complexity", "xlsx"); };
    $("download_asym_csv_btn").onclick = function () { downloadTableFile("asymmetry", "csv"); };
    $("download_asym_xlsx_btn").onclick = function () { downloadTableFile("asymmetry", "xlsx"); };
    $("download_wpli_csv_btn").onclick = function () { downloadTableFile("wpli", "csv"); };
    $("download_wpli_xlsx_btn").onclick = function () { downloadTableFile("wpli", "xlsx"); };
    $("download_phys_csv_btn").onclick = function () { downloadTableFile("physiology", "csv"); };
    $("download_phys_xlsx_btn").onclick = function () { downloadTableFile("physiology", "xlsx"); };

    // Pre-Processing
    $("run_preprocess_btn").onclick = startPreprocessing;
    $("save_psd_raw_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("psd_raw_canvas"), getRecLabel() + "_psd_before_filters.png", {
        title: "Cortical EEG PSD — BEFORE Filters (Re-referenced Raw)",
        subtitle: "Recording: " + getRecLabel() + " | Awakening #1",
        theme: "light"
      });
    };
    $("save_psd_filt_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("psd_filt_canvas"), getRecLabel() + "_psd_after_filters.png", {
        title: "Cortical EEG PSD — AFTER Filters",
        subtitle: "Recording: " + getRecLabel() + " | Awakening #1",
        theme: "light"
      });
    };

    // Awakening Switchers, Artifact Sliders & Confirm Gate
    $("nav_awake_select").onchange = function () { selectAwakening($("nav_awake_select").value); };
    $("nav_prev_awake_btn").onclick = function () { selectAwakening(state.activeSegmentIdx - 1); };
    $("nav_next_awake_btn").onclick = function () { selectAwakening(state.activeSegmentIdx + 1); };
    if ($("confirm_artifacts_btn")) $("confirm_artifacts_btn").onclick = confirmArtifactRejection;

    $("epoch_len_slider").oninput = function () {
      $("epoch_len_val").textContent = $("epoch_len_slider").value + " s";
      syncSliderTrack($("epoch_len_slider"));
    };
    $("epoch_len_slider").onchange = function () {
      selectAwakening(state.activeSegmentIdx);
    };

    [
      ["emg_slider", "emg_val", " µV"],
      ["step_slider", "step_val", " µV/ms"],
      ["ptp_slider", "ptp_val", " µV"],
      ["flat_slider", "flat_val", " µV"]
    ].forEach(function (cfg) {
      var sl = $(cfg[0]), lbl = $(cfg[1]), unit = cfg[2];
      sl.oninput = function () {
        lbl.textContent = sl.value + unit;
        syncSliderTrack(sl);
        scheduleArtifactEvaluate();
      };
    });

    $("save_art_bar_png_btn").onclick = function () {
      var art = state.lastArtPayload || {};
      window.OneraPlots.exportPng($("art_bar_canvas"), getRecLabel() + "_artifact_summary.png", {
        title: "Artifact Rejection Summary",
        subtitle: getAwakeSubtitle("Retained " + (art.n_clean || 0) + " / " + (art.n_total || 0) + " epochs"),
        theme: "light"
      });
    };
    $("save_art_before_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("art_before_canvas"), getRecLabel() + "_psd_before_rejection.png", {
        title: "PSD BEFORE Artifact Rejection",
        subtitle: getAwakeSubtitle(),
        theme: "light"
      });
    };
    $("save_art_after_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("art_after_canvas"), getRecLabel() + "_psd_after_rejection.png", {
        title: "PSD AFTER Artifact Rejection",
        subtitle: getAwakeSubtitle(),
        theme: "light"
      });
    };

    // Spectral PSD & 1/f Aperiodic
    $("band_preset_select").onchange = computeSpectralNow;
    wireSegmentedControl($("power_norm_seg"), function (val) {
      state.powerNorm = val;
      computeSpectralNow();
    });
    wireSegmentedControl($("psd_agg_seg"), function (val) {
      state.psdAgg = val;
      computeSpectralNow();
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
    $("ap_fmin_input").onchange = function () { scheduleAperiodicCompute(40); };
    $("ap_fmax_input").onchange = function () { scheduleAperiodicCompute(40); };
    bindFigureExportDropdown($("save_spectral_psd_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.spectral && state.wsPayloads.spectral.apa_data) {
        var wsSp = state.wsPayloads.spectral;
        var wsApa = Object.assign({}, wsSp.apa_data, { show_bands: Boolean(state.psdShowBands) });
        return {
          kind: "group_psd",
          canvas: $("spectral_psd_canvas"),
          baseName: getRecLabel() + "_within_subject_psd",
          title: "Within-Subject Power Spectral Density",
          apaTitle: "Within-Subject Power Spectral Density",
          subtitle: getRecLabel(),
          data: wsApa
        };
      }
      var sp = state.lastSpectralPayload || {};
      var ap = state.lastAperiodicPayload || {};
      return {
        kind: "spectral_psd",
        canvas: $("spectral_psd_canvas"),
        baseName: getRecLabel() + "_clean_average_psd",
        title: "Average Power Spectral Density — " + (sp.psd_agg || state.psdAgg),
        apaTitle: "Pre-Awakening Power Spectral Density",
        subtitle: getAwakeSubtitle("Clean Epochs: " + (sp.n_clean || 0)),
        data: {
          curve: sp.psd_curve || {},
          bands: sp.selected_bands || [],
          show_bands: Boolean(state.psdShowBands),
          aperiodic: (ap && ap.status === "ok") ? ap.overlay : null,
          show_aperiodic: Boolean($("aperiodic_overlay_chk") && $("aperiodic_overlay_chk").checked)
        }
      };
    });

    // Trajectory
    if ($("traj_reset_markers_btn")) {
      $("traj_reset_markers_btn").onclick = function () { charts.trajBands.resetMarkers(); };
    }
    wireSegmentedControl($("traj_bin_seg"), function (val) {
      state.trajBinSec = Number(val) || 60;
      scheduleTrajectoryCompute(15);
    });
    bindFigureExportDropdown($("save_traj_bands_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.trajectory) {
        var wsTr = state.wsPayloads.trajectory;
        var wsTrData = wsTr.mode === "mean" ? Object.assign({}, wsTr, { visible_series: state.trajVisibleBands || [] }) : (wsTr.apa_data || {});
        return {
          kind: "group_trajectory",
          canvas: $("traj_bands_canvas"),
          baseName: getRecLabel() + "_within_subject_trajectory",
          title: "Within-Subject Bandpower Trajectory",
          apaTitle: "Within-Subject Pre-Awakening Bandpower Evolution",
          subtitle: getRecLabel(),
          data: wsTrData
        };
      }
      var tr = state.lastTrajPayload || {};
      var mk = (charts.trajBands && charts.trajBands.getFilteredMarkers) ? charts.trajBands.getFilteredMarkers(tr.markers) : (tr.markers || []);
      return {
        kind: "traj_bands",
        canvas: $("traj_bands_canvas"),
        baseName: getRecLabel() + "_trajectory_bands",
        title: "Pre-Awakening Bandpower Trajectory",
        apaTitle: "Pre-Awakening Bandpower Evolution",
        subtitle: getAwakeSubtitle("Bin: " + state.trajBinSec + " s"),
        data: {
          bin_centers_min: tr.bin_centers_min || [],
          band_series: tr.band_series || {},
          visible_series: state.trajVisibleBands || [],
          total_dur_min: tr.total_dur_min || 10,
          unit: tr.unit || "µV²",
          markers: mk
        }
      };
    });
    bindFigureExportDropdown($("save_traj_ratios_png_btn"), function () {
      var tr = state.lastTrajPayload || {};
      var mk = (charts.trajRatios && charts.trajRatios.getFilteredMarkers) ? charts.trajRatios.getFilteredMarkers(tr.markers) : (tr.markers || []);
      return {
        kind: "traj_ratios",
        canvas: $("traj_ratios_canvas"),
        baseName: getRecLabel() + "_trajectory_ratios",
        title: "Pre-Awakening Arousal & Depth Ratios",
        apaTitle: "Pre-Awakening Arousal and Depth Ratios",
        subtitle: getAwakeSubtitle("Bin: " + state.trajBinSec + " s"),
        data: {
          bin_centers_min: tr.bin_centers_min || [],
          ratio_series: tr.ratio_series || {},
          total_dur_min: tr.total_dur_min || 10,
          markers: mk
        }
      };
    });

    // Micro-Architecture
    if ($("micro_reset_markers_btn")) {
      $("micro_reset_markers_btn").onclick = function () { charts.microTimeline.resetMarkers(); };
    }
    wireSegmentedControl($("micro_sp_band_seg"), function (val) {
      state.microSpBand = val;
      computeMicroNow();
    });
    bindFigureExportDropdown($("save_micro_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.micro && state.wsPayloads.micro.apa_data) {
        return {
          kind: "group_biomarker",
          canvas: $("micro_ws_canvas"),
          baseName: getRecLabel() + "_within_subject_" + (state.wsMicroBiomarker || "spindles"),
          title: "Within-Subject Spindles & SO Comparison",
          apaTitle: "Within-Subject Spindles and Slow Oscillations",
          subtitle: getRecLabel(),
          data: state.wsPayloads.micro.apa_data
        };
      }
      var mi = state.lastMicroPayload || {};
      var mk = (charts.microTimeline && charts.microTimeline.getFilteredMarkers) ? charts.microTimeline.getFilteredMarkers(mi.markers) : (mi.markers || []);
      return {
        kind: "micro_timeline",
        canvas: $("micro_timeline_canvas"),
        baseName: getRecLabel() + "_spindles_so_timeline",
        title: "Spindles & Slow Oscillations Timeline",
        apaTitle: "Pre-Awakening Spindles and Slow Oscillations",
        subtitle: getAwakeSubtitle("Spindle Band: " + state.microSpBand + " Hz"),
        data: {
          channels: mi.channels || [],
          total_dur_min: mi.total_dur_min || 10,
          spindle_events: mi.spindle_events || [],
          sw_events: mi.sw_events || [],
          rejected_intervals: mi.rejected_intervals || [],
          markers: mk
        }
      };
    });
    bindFigureExportDropdown($("save_coupling_png_btn"), function () {
      var mi = state.lastMicroPayload || {};
      var hist = (mi.coupling && mi.coupling.histogram) || {};
      return {
        kind: "coupling_polar",
        canvas: $("coupling_polar_canvas"),
        baseName: getRecLabel() + "_so_spindle_coupling",
        title: "SO–Spindle Phase Coupling Polar Histogram",
        apaTitle: "Slow-Oscillation–Spindle Phase Coupling",
        subtitle: getAwakeSubtitle("Spindle Band: " + state.microSpBand + " Hz"),
        data: hist
      };
    });

    // REM Density
    $("rem_reset_markers_btn").onclick = function () { if (charts.remTrace) charts.remTrace.resetMarkers(); };
    ["rem_ch1_select", "rem_ch2_select"].forEach(function (id) {
      if ($(id)) $(id).onchange = function () { scheduleRemCompute(20); };
    });
    ["rem_min_amp_input", "rem_dur_min_input", "rem_dur_max_input"].forEach(function (id) {
      if ($(id)) $(id).oninput = function () { scheduleRemCompute(180); };
    });
    wireSegmentedControl($("rem_scope_seg"), function () { scheduleRemCompute(20); });
    bindFigureExportDropdown($("save_rem_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.rem && state.wsPayloads.rem.apa_data) {
        return {
          kind: "group_biomarker",
          canvas: $("rem_ws_canvas"),
          baseName: getRecLabel() + "_within_subject_" + (state.wsRemBiomarker || "rem_density"),
          title: "Within-Subject REM Density Comparison",
          apaTitle: "Within-Subject REM Density Comparison",
          subtitle: getRecLabel(),
          data: state.wsPayloads.rem.apa_data
        };
      }
      var rm = state.lastRemPayload || {};
      var mk = (charts.remTrace && charts.remTrace.getFilteredMarkers) ? charts.remTrace.getFilteredMarkers(rm.markers) : (rm.markers || []);
      return {
        kind: "rem_raster",
        canvas: $("rem_trace_canvas"),
        baseName: getRecLabel() + "_rem_density_trace",
        title: "Cleaned EOG Trace & Detected REM Raster",
        apaTitle: "Pre-Awakening EOG Trace and Rapid Eye Movements",
        subtitle: getAwakeSubtitle(),
        data: {
          trace: rm.trace || {},
          events: rm.events || [],
          phasic_spans_min: rm.phasic_spans_min || [],
          rejected_intervals: rm.rejected_intervals || [],
          total_dur_min: rm.total_dur_min || 10,
          markers: mk
        }
      };
    });

    // Complexity
    if ($("comp_reset_markers_btn")) {
      $("comp_reset_markers_btn").onclick = function () { if (charts.compTraj) charts.compTraj.resetMarkers(); };
    }
    wireSegmentedControl($("comp_bin_seg"), function (val) {
      state.compBinSec = Number(val) || 60;
      computeComplexityNow();
    });
    if ($("comp_scale_seg")) {
      wireSegmentedControl($("comp_scale_seg"), function (val) {
        state.compScaleMode = val === "zscore" ? "zscore" : "raw";
        renderCompTraj();
      });
    }
    bindFigureExportDropdown($("save_comp_bar_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.complexity) {
        var wsCp = state.wsPayloads.complexity;
        var dataComp = (state.viewScope === "mean" && wsCp.per_channel && wsCp.per_channel.length)
          ? { per_channel: wsCp.per_channel }
          : { groups: wsCp.groups || [] };
        return {
          kind: "comp_bar",
          canvas: $("comp_bar_canvas"),
          baseName: getRecLabel() + "_within_subject_complexity",
          title: "Within-Subject Complexity & Entropy",
          apaTitle: "Within-Subject Lempel-Ziv Complexity and Spectral Entropy",
          subtitle: getRecLabel(),
          data: dataComp
        };
      }
      var cp = state.lastCompPayload || {};
      return {
        kind: "comp_bar",
        canvas: $("comp_bar_canvas"),
        baseName: getRecLabel() + "_complexity_channels",
        title: "Per-Channel LZC & Spectral Entropy",
        apaTitle: "Per-Channel Lempel-Ziv Complexity and Spectral Entropy",
        subtitle: getAwakeSubtitle(),
        data: { per_channel: cp.per_channel || [] }
      };
    });
    bindFigureExportDropdown($("save_comp_traj_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.complexity && state.wsPayloads.complexity.time_course) {
        return {
          kind: "comp_traj",
          canvas: $("comp_traj_canvas"),
          baseName: getRecLabel() + "_within_subject_complexity_traj",
          title: "Within-Subject Complexity Time-Course",
          apaTitle: "Within-Subject Complexity Time-Course",
          subtitle: getRecLabel(),
          data: state.wsPayloads.complexity.time_course
        };
      }
      var cp = state.lastCompPayload || {};
      var disp = (cp && cp.status === "ok") ? buildCompTrajDisplayPayload(cp) : {};
      var mk = (charts.compTraj && charts.compTraj.getFilteredMarkers) ? charts.compTraj.getFilteredMarkers(disp.markers) : (disp.markers || []);
      disp.markers = mk;
      disp.visible_series = disp.active_keys || [];
      return {
        kind: "comp_traj",
        canvas: $("comp_traj_canvas"),
        baseName: getRecLabel() + "_complexity_trajectory",
        title: "Complexity Time-Course Approaching Awakening",
        apaTitle: "Complexity Time-Course Approaching Awakening",
        subtitle: getAwakeSubtitle("Bin: " + state.compBinSec + " s"),
        data: disp
      };
    });

    // Regions, Hot Zone & Connectivity (wPLI)
    wireSegmentedControl($("regions_subtab_seg"), setRegionsSubtab);
    wireSegmentedControl($("wpli_band_seg"), function (val) {
      state.wpliBand = val;
      if (state.viewScope !== "single") computeWpliNow();
      else if (state.lastWpliPayload) renderWpliPayload(state.lastWpliPayload);
    });
    bindFigureExportDropdown($("save_wpli_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.connectivity && state.wsPayloads.connectivity.apa_data) {
        return {
          kind: "group_wpli",
          canvas: $("wpli_matrix_canvas"),
          baseName: getRecLabel() + "_within_subject_wpli",
          title: "Within-Subject Functional Connectivity (wPLI)",
          apaTitle: "Within-Subject Functional Connectivity (wPLI)",
          subtitle: getRecLabel(),
          data: state.wsPayloads.connectivity.apa_data
        };
      }
      var wp = state.lastWpliPayload || {};
      var band = state.wpliBand || "Alpha";
      return {
        kind: "wpli_matrix",
        canvas: $("wpli_matrix_canvas"),
        baseName: getRecLabel() + "_wpli_" + band.toLowerCase().replace(/\s+/g, "_"),
        title: "Functional Connectivity (wPLI) — " + band,
        apaTitle: "Functional Connectivity (wPLI) — " + band,
        subtitle: getAwakeSubtitle(),
        data: {
          channels: wp.channels || [],
          matrix: (wp.matrices && wp.matrices[band]) || [],
          band: band
        }
      };
    });
    wireSegmentedControl($("asym_band_seg"), function (val) {
      state.asymBand = val;
      if (state.viewScope !== "single") computeAsymmetryNow();
      else if (state.lastAsymPayload) renderAsymmetryPayload(state.lastAsymPayload);
    });
    bindFigureExportDropdown($("save_asym_pairs_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.asymmetry) {
        var bandWs = state.asymBand || "Alpha";
        return {
          kind: "asym_pairs",
          canvas: $("asym_pairs_canvas"),
          baseName: getRecLabel() + "_within_subject_asym_pairs",
          title: bandWs + " Hemispheric Asymmetry",
          apaTitle: bandWs + " Hemispheric Asymmetry Index",
          subtitle: getRecLabel(),
          data: { items: state.wsPayloads.asymmetry.pair_items || [], x_label: bandWs + " Log Asymmetry Index (ln[Right] − ln[Left])", y_label: "Homologous Electrode Pair" }
        };
      }
      var as = state.lastAsymPayload || {};
      var band = state.asymBand || "Alpha";
      var pairItems = (as.pairs || []).map(function (p) {
        return { label: p.pair, value: p.values ? p.values[band] : null };
      });
      return {
        kind: "asym_pairs",
        canvas: $("asym_pairs_canvas"),
        baseName: getRecLabel() + "_hemispheric_asymmetry",
        title: band + " Hemispheric Asymmetry ln(Right) − ln(Left)",
        apaTitle: band + " Hemispheric Asymmetry Index",
        subtitle: getAwakeSubtitle(),
        data: {
          items: pairItems,
          x_label: band + " Log Asymmetry Index (ln[Right] − ln[Left])",
          y_label: "Homologous Electrode Pair"
        }
      };
    });
    bindFigureExportDropdown($("save_asym_ap_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.asymmetry) {
        var bandWs2 = state.asymBand || "Alpha";
        return {
          kind: "asym_ap",
          canvas: $("asym_ap_canvas"),
          baseName: getRecLabel() + "_within_subject_asym_ap",
          title: bandWs2 + " Anterior–Posterior Gradients",
          apaTitle: bandWs2 + " Anterior–Posterior Spectral Gradients",
          subtitle: getRecLabel(),
          data: { items: state.wsPayloads.asymmetry.ap_items || [], x_label: bandWs2 + " Anterior–Posterior Gradient (ln[Anterior] − ln[Posterior])", y_label: "Regional Contrast" }
        };
      }
      var as = state.lastAsymPayload || {};
      var band = state.asymBand || "Alpha";
      var apItems = (as.ap_gradients || []).map(function (g) {
        return { label: g.label, value: g.log_values ? g.log_values[band] : null };
      });
      return {
        kind: "asym_ap",
        canvas: $("asym_ap_canvas"),
        baseName: getRecLabel() + "_anterior_posterior_gradients",
        title: band + " Anterior–Posterior Gradients",
        apaTitle: band + " Anterior–Posterior Spectral Gradients",
        subtitle: getAwakeSubtitle(),
        data: {
          items: apItems,
          x_label: band + " Anterior–Posterior Gradient (ln[Anterior] − ln[Posterior])",
          y_label: "Regional Contrast"
        }
      };
    });

    // Autonomic Physiology
    ["phys_ecg_select", "phys_emg_select", "phys_resp_select"].forEach(function (id) {
      if ($(id)) $(id).onchange = function () { schedulePhysiologyCompute(20); };
    });
    $("phys_ecg_reset_markers_btn").onclick = function () { if (charts.physEcg) charts.physEcg.resetMarkers(); };
    $("phys_emg_reset_markers_btn").onclick = function () { if (charts.physEmg) charts.physEmg.resetMarkers(); };
    $("phys_resp_reset_markers_btn").onclick = function () { if (charts.physResp) charts.physResp.resetMarkers(); };
    bindFigureExportDropdown($("save_phys_ecg_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.physiology && state.wsPayloads.physiology.ecg) {
        return {
          kind: "phys_ecg",
          canvas: $("phys_ecg_canvas"),
          baseName: getRecLabel() + "_within_subject_hr",
          title: "Within-Subject Heart Rate",
          apaTitle: "Within-Subject Pre-Awakening Heart Rate",
          subtitle: getRecLabel(),
          data: state.wsPayloads.physiology.ecg
        };
      }
      var ph = state.lastPhysPayload || {};
      var ecg = ph.ecg || {};
      var mk = (charts.physEcg && charts.physEcg.getFilteredMarkers) ? charts.physEcg.getFilteredMarkers(ph.markers) : (ph.markers || []);
      return {
        kind: "phys_ecg",
        canvas: $("phys_ecg_canvas"),
        baseName: getRecLabel() + "_ecg_heart_rate",
        title: "Pre-Awakening Instantaneous Heart Rate (BPM)",
        apaTitle: "Pre-Awakening Instantaneous Heart Rate",
        subtitle: getAwakeSubtitle(),
        data: {
          times_min: ecg.times_min || [],
          values: ecg.values || [],
          label: "Heart Rate (" + (ecg.channel || "ECG") + ")",
          y_label: "Heart Rate (BPM)",
          total_dur_min: ph.total_dur_min || 10,
          markers: mk
        }
      };
    });
    bindFigureExportDropdown($("save_phys_emg_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.physiology && state.wsPayloads.physiology.emg) {
        return {
          kind: "phys_emg",
          canvas: $("phys_emg_canvas"),
          baseName: getRecLabel() + "_within_subject_emg",
          title: "Within-Subject Chin EMG Tone",
          apaTitle: "Within-Subject Pre-Awakening Submental EMG Tone",
          subtitle: getRecLabel(),
          data: state.wsPayloads.physiology.emg
        };
      }
      var ph = state.lastPhysPayload || {};
      var emg = ph.emg || {};
      var mk = (charts.physEmg && charts.physEmg.getFilteredMarkers) ? charts.physEmg.getFilteredMarkers(ph.markers) : (ph.markers || []);
      return {
        kind: "phys_emg",
        canvas: $("phys_emg_canvas"),
        baseName: getRecLabel() + "_chin_emg_rms",
        title: "Pre-Awakening Chin EMG RMS (µV)",
        apaTitle: "Pre-Awakening Submental EMG Tone",
        subtitle: getAwakeSubtitle(),
        data: {
          times_min: emg.times_min || [],
          values: emg.values || [],
          label: "Chin EMG (" + (emg.channel || "EMG") + ")",
          y_label: "Chin EMG RMS (µV)",
          total_dur_min: ph.total_dur_min || 10,
          markers: mk
        }
      };
    });
    bindFigureExportDropdown($("save_phys_resp_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.physiology && state.wsPayloads.physiology.resp) {
        return {
          kind: "phys_resp",
          canvas: $("phys_resp_canvas"),
          baseName: getRecLabel() + "_within_subject_resp",
          title: "Within-Subject Respiration Rate",
          apaTitle: "Within-Subject Pre-Awakening Respiration Rate",
          subtitle: getRecLabel(),
          data: state.wsPayloads.physiology.resp
        };
      }
      var ph = state.lastPhysPayload || {};
      var resp = ph.resp || {};
      var mk = (charts.physResp && charts.physResp.getFilteredMarkers) ? charts.physResp.getFilteredMarkers(ph.markers) : (ph.markers || []);
      return {
        kind: "phys_resp",
        canvas: $("phys_resp_canvas"),
        baseName: getRecLabel() + "_respiration_rate",
        title: "Pre-Awakening Breathing Rate (breaths/min)",
        apaTitle: "Pre-Awakening Respiration Rate",
        subtitle: getAwakeSubtitle(),
        data: {
          times_min: resp.times_min || [],
          values: resp.values || [],
          label: "Breathing Rate (" + (resp.channel || "Resp") + ")",
          y_label: "Breathing Rate (breaths/min)",
          total_dur_min: ph.total_dur_min || 10,
          markers: mk
        }
      };
    });

    // Topomaps
    bindFigureExportDropdown($("save_whole_topo_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.topomap && state.wsPayloads.topomap.apa_data) {
        return {
          kind: "group_topomap",
          canvas: $("whole_topo_canvas"),
          baseName: getRecLabel() + "_within_subject_topomap",
          title: "Within-Subject Scalp Topography",
          apaTitle: "Within-Subject Scalp Topography",
          subtitle: getRecLabel(),
          data: state.wsPayloads.topomap.apa_data
        };
      }
      var wt = state.lastWholeTopoData || {};
      return {
        kind: "whole_topo",
        canvas: $("whole_topo_canvas"),
        baseName: getRecLabel() + "_whole_window_topomap",
        title: wt.title || "Whole-Window Scalp Topography",
        apaTitle: "Whole-Window Scalp Topography",
        subtitle: wt.subtitle || getAwakeSubtitle(),
        data: {
          cmap: wt.cmap || "viridis",
          unit: wt.unit || "",
          geometry: wt.geometry || null,
          rows: wt.bands ? [{ label: "", raw_label: "", bands: wt.bands }] : []
        }
      };
    });
    bindFigureExportDropdown($("save_dyn_topo_png_btn"), function () {
      var dt = state.lastDynTopoData || {};
      return {
        kind: "dyn_topo",
        canvas: $("dyn_topo_canvas"),
        baseName: getRecLabel() + "_time_resolved_topomap",
        title: dt.title || "Time-Resolved Scalp Topography",
        apaTitle: "Time-Resolved Scalp Topography",
        subtitle: dt.subtitle || getAwakeSubtitle(),
        data: {
          cmap: dt.cmap || "viridis",
          unit: dt.unit || "",
          geometry: dt.geometry || null,
          rows: dt.rows || []
        }
      };
    });
    $("topo_win_select").onchange = function () {
      var wSec = Number($("topo_win_select").value) || 30;
      state.splitPreSec = wSec;
      state.splitPostSec = wSec;
      updateSplitBadgeUI();
      scheduleDynamicTopomap(15);
    };
    wireSegmentedControl($("topo_scale_seg"), function (val) {
      state.topoScaleMode = val;
      scheduleDynamicTopomap(15);
    });
    $("compare_stim_chk").onchange = function () {
      updateSplitBadgeUI();
      scheduleDynamicTopomap(15);
    };

    // Spectrogram
    $("tfr_reset_markers_btn").onclick = function () { charts.tfr.resetMarkers(); };
    $("tfr_win_slider").oninput = function () {
      $("tfr_win_val").textContent = $("tfr_win_slider").value + " s";
      syncSliderTrack($("tfr_win_slider"));
      scheduleSpectrogram(140);
    };
    $("tfr_fmax_slider").oninput = function () {
      $("tfr_fmax_val").textContent = $("tfr_fmax_slider").value + " Hz";
      syncSliderTrack($("tfr_fmax_slider"));
      scheduleSpectrogram(140);
    };
    $("tfr_cmap_select").onchange = function () {
      charts.tfr.setColormap($("tfr_cmap_select").value);
    };
    $("tfr_preset_fc_btn").onclick = function () {
      var eegChs = state.eegChannels || (state.overview && state.overview.available_channels) || [];
      var fc = ["F3", "F4", "C3", "C4"].filter(function (c) { return eegChs.indexOf(c) >= 0; });
      if (!fc.length) fc = eegChs.slice(0, 2);
      tfrChanMs.setSelected(fc);
      scheduleSpectrogram(20);
    };
    $("tfr_preset_all_btn").onclick = function () {
      var chs = state.eegChannels || (state.overview && state.overview.available_channels) || [];
      tfrChanMs.setSelected(chs);
      scheduleSpectrogram(20);
    };
    bindFigureExportDropdown($("save_tfr_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.spectrogram && state.wsPayloads.spectrogram.apa_data) {
        return {
          kind: "group_spectrogram",
          canvas: $("tfr_multi_canvas"),
          baseName: getRecLabel() + "_within_subject_spectrogram",
          title: "Within-Subject Spectrogram",
          apaTitle: "Within-Subject Pre-Awakening Spectrogram",
          subtitle: getRecLabel(),
          data: state.wsPayloads.spectrogram.apa_data
        };
      }
      var tfr = state.lastTfrPayload || {};
      var cmapSel = ($("tfr_cmap_select") && $("tfr_cmap_select").value) || tfr.cmap || "RdBu_r";
      var mk = (charts.tfr && charts.tfr.getFilteredMarkers) ? charts.tfr.getFilteredMarkers(tfr.events) : (tfr.events || []);
      return {
        kind: "spectrogram",
        canvas: $("tfr_canvas"),
        baseName: getRecLabel() + "_spectrogram",
        title: tfr.title || "Pre-Awakening Spectrogram",
        apaTitle: "Pre-Awakening Time-Frequency Spectrogram",
        subtitle: tfr.subtitle || getAwakeSubtitle(),
        data: {
          n_freq: tfr.n_freq || 0,
          n_time: tfr.n_time || 0,
          matrix_u8_b64: tfr.matrix_u8_b64 || "",
          vmin: tfr.vmin,
          vmax: tfr.vmax,
          t_min: tfr.t_min,
          t_max: tfr.t_max,
          f_min: tfr.f_min,
          f_max: tfr.f_max,
          cmap: cmapSel,
          rejected_intervals: state.rejectedIntervals || [],
          events: mk
        }
      };
    });

    // Modular Batch Export
    $("export_select_all_btn").onclick = function () {
      document.querySelectorAll(".export-group-chk").forEach(function (c) { c.checked = true; });
    };
    $("export_select_core_btn").onclick = function () {
      var core = { macro: true, stages: true, bandpower: true };
      document.querySelectorAll(".export-group-chk").forEach(function (c) { c.checked = Boolean(core[c.value]); });
    };
    $("run_batch_btn").onclick = startBatchExport;
    $("export_format_select").onchange = syncExportFilenameExtension;
    if ($("export_wide_scope_seg")) {
      wireSegmentedControl($("export_wide_scope_seg"), function (val) {
        state.exportWideScope = val === "all_channels" ? "all_channels" : "summary";
      });
    }
    if ($("study_export_wide_scope_seg")) {
      wireSegmentedControl($("study_export_wide_scope_seg"), function (val) {
        state.studyExportWideScope = val === "all_channels" ? "all_channels" : "summary";
      });
    }
    $("export_download_btn").onclick = function () {
      var fmt = ($("export_format_select") && $("export_format_select").value) || "xlsx";
      downloadTableFile("master", fmt);
    };
    $("export_save_btn").onclick = function () {
      var fmt = ($("export_format_select") && $("export_format_select").value) || "xlsx";
      apiJson("/api/export/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          table: "master",
          fmt: fmt,
          save_dir: $("export_dir_input").value,
          filename: $("export_filename_input").value,
          groups: getSelectedExportGroups(),
          wide_scope: state.exportWideScope || "summary"
        })
      }).then(function (res) {
        var st = $("export_save_callout");
        st.className = "onera-callout is-success";
        st.textContent = "✅ Saved " + res.n_rows + " rows to: " + res.target_path;
        st.classList.remove("hidden");
      }).catch(function (err) {
        var st = $("export_save_callout");
        st.className = "onera-callout is-danger";
        st.textContent = "❌ Failed to save: " + err.message;
        st.classList.remove("hidden");
      });
    };

    // Batch Export & Drill-Down
    wireSegmentedControl($("app_mode_seg"), function (val) {
      switchAppMode(val, false);
    });
    if ($("drilldown_reset_btn")) $("drilldown_reset_btn").onclick = resetStudyDrilldown;
    if ($("drilldown_back_btn")) $("drilldown_back_btn").onclick = commitStudyDrilldown;
    if ($("study_scan_dirs_btn")) $("study_scan_dirs_btn").onclick = scanStudyDirectories;
    ["study_data_dir_input", "study_markers_dir_input"].forEach(function (id) {
      if ($(id)) {
        $(id).addEventListener("keydown", function (e) {
          if (e.key === "Enter") scanStudyDirectories();
        });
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
        setPipelineCollapsed(false);
        window.scrollTo({ top: 0, behavior: "smooth" });
      };
    }
    if ($("study_run_btn")) $("study_run_btn").onclick = startStudyBatch;
    if ($("study_cancel_btn")) $("study_cancel_btn").onclick = cancelStudyBatch;
    wireSegmentedControl($("study_matrix_filter_seg"), function (val) {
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
    if ($("study_export_download_btn")) $("study_export_download_btn").onclick = downloadStudyFile;
    if ($("study_export_save_btn")) $("study_export_save_btn").onclick = saveStudyFile;

    // Batch Study Sub-Tabs & Group Figures Studio
    if ($("study_subtab_seg")) {
      wireSegmentedControl($("study_subtab_seg"), function (val) {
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
      wireSegmentedControl($("gf_err_seg"), function (val) {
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
      wireSegmentedControl($("gf_wpli_band_seg"), function (val) {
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
    if ($("save_gf_png_btn")) {
      bindFigureExportDropdown($("save_gf_png_btn"), function () {
        var res = state.gfLastPayload || {};
        var fig = res.figure || state.gfFigure || "psd";
        var canvasMap = {
          psd: $("gf_psd_canvas"),
          topomap: $("gf_topo_canvas"),
          trajectory: $("gf_traj_canvas"),
          spectrogram: $("gf_spec_canvas"),
          biomarker: $("gf_bio_canvas"),
          wpli: $("gf_wpli_canvas")
        };
        var apaData = Object.assign({}, res.apa_data || {});
        if (fig === "psd") {
          apaData.show_bands = Boolean(state.gfPsdShowBands);
        }
        var titleTxt = ($("gf_plot_title") && $("gf_plot_title").textContent) || "Group Figure";
        return {
          kind: "group_" + fig,
          canvas: canvasMap[fig] || $("gf_psd_canvas"),
          baseName: "onera_group_" + fig,
          title: titleTxt,
          apaTitle: titleTxt,
          subtitle: "",
          data: apaData
        };
      });
    }

    // Hydrate initial server state on load/refresh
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
      if (initSt.drilldown_recording_key) {
        state.drilldownRecKey = initSt.drilldown_recording_key;
        state.drilldownRecLabel = initSt.current_recording_label || initSt.drilldown_recording_key;
      }
      if (initSt.scanned) {
        renderOverview(initSt);
      }
      updateDrilldownBanner();
      if (initSt.has_preprocessed) {
        apiJson("/api/preprocess/result").then(function (prepRes) {
          renderPreprocessResult(prepRes, false);
        }).catch(function () {});
      }
      if (initSt.has_batch) {
        apiJson("/api/batch/result").then(renderBatchResult).catch(function () {});
      }
      if (initSt.has_study_results) {
        fetchStudyResult();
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

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
