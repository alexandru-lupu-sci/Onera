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
    "micro", "asymmetry", "topomap", "spectrogram", "export"
  ];
  var POST_PREP_MODULES = [
    "spectral", "trajectory", "micro", "asymmetry", "topomap", "spectrogram", "export"
  ];

  var state = {
    overview: null,
    preprocessed: false,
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
    lastPrepMeta: null,
    lastArtPayload: null,
    lastSpectralPayload: null,
    lastAperiodicPayload: null,
    lastTrajPayload: null,
    lastMicroPayload: null,
    lastAsymPayload: null,
    lastWholeTopoData: null,
    lastDynTopoData: null,
    lastTfrPayload: null,
    lastBatchRes: null,
    activeSheetKey: null,
    inspectedEpochIdx: null,
    trajVisibleBands: null,
    trajBinSec: 60,
    microSpBand: "12-15",
    asymBand: "Alpha",
    // Monotonic sequence IDs discard stale HTTP responses arriving out of order.
    lastDynTopoReqSeq: 0,
    lastWholeTopoReqSeq: 0,
    lastArtReqSeq: 0,
    lastTfrReqSeq: 0,
    lastAperiodicReqSeq: 0,
    lastTrajReqSeq: 0,
    lastMicroReqSeq: 0,
    lastAsymReqSeq: 0,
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
    activePreprocessES: null,
    activeBatchES: null,
    // Multi-Subject Batch Study & Drill-Down state
    appMode: "single",
    studyCatalog: null,
    studyCheckedMap: {},
    studyResult: null,
    studyMatrixFilter: "all",
    studyActiveSheetKey: "qc",
    studyGlobalOpen: false,
    drilldownRecKey: null,
    drilldownRecLabel: "",
    drilldownOpenArtifacts: false,
    activeStudyES: null,
    lastStudyCompletedCount: -1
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
    state.pipelineCollapsed = Boolean(collapsed && state.preprocessed);
    $("pipeline_setup_panel").classList.toggle("hidden", state.pipelineCollapsed);
    $("pipeline_ribbon").classList.toggle("hidden", !state.pipelineCollapsed);
    if (state.pipelineCollapsed) {
      updatePipelineRibbon();
    } else {
      // Redraw visible Zone A canvases after expanding
      setTimeout(function () {
        if (charts.epochStrip) charts.epochStrip.setTheme(currentTheme);
        if (charts.epochWave) charts.epochWave.setTheme(currentTheme);
        if (charts.psdRaw) charts.psdRaw.setTheme(currentTheme);
        if (charts.psdFilt) charts.psdFilt.setTheme(currentTheme);
      }, 30);
    }
  }

  /* ====================================================================== */
  /* ZONE B: MODULE BAR, SINGLE-VIEW & MULTI-VIEW PINNING                   */
  /* ====================================================================== */
  function isModuleUnlocked(mod) {
    return POST_PREP_MODULES.indexOf(mod) < 0 || state.preprocessed;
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
      if (state.dirtyModules.spectral || !state.lastAperiodicPayload) {
        state.dirtyModules.spectral = false;
        scheduleAperiodicCompute(10);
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
      } else if (charts.microTimeline) {
        charts.microTimeline.setTheme(currentTheme);
      }
      return;
    }
    if (mod === "asymmetry") {
      if (state.dirtyModules.asymmetry || !state.lastAsymPayload) {
        state.dirtyModules.asymmetry = false;
        computeAsymmetryNow();
      } else {
        if (charts.asymPairs) charts.asymPairs.setTheme(currentTheme);
        if (charts.asymAp) charts.asymAp.setTheme(currentTheme);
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
      tile.classList.toggle("is-disabled", !unlocked);
      tile.classList.toggle("is-active", !isPinMode && state.activeModule === mod);
      tile.classList.toggle("is-pinned", isPinMode && state.pinnedModules.has(mod) && unlocked);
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

  /* ====================================================================== */
  /* PLAIN-ENGLISH "HOW IT WORKS" MODALS                                    */
  /* ====================================================================== */
  var HOW_CONTENT = {
    import: {
      title: "1. Import & Targeting",
      what: "Pairs your raw EEG recordings with their sleep scoring/event files and defines which awakening events and pre-awakening windows to analyze.",
      steps: [
        "Enter your Raw Data Path (and Markers Path if scorings live separately), then click <strong>Scan &amp; Load</strong>.",
        "Pick a recording and verify its sampling rate matches the file header.",
        "Select your awakening marker and how many minutes before each awakening to extract.",
        "Optionally select experimental markers and enable <strong>Align to Wake onset</strong> to avoid manual button-press lag."
      ],
      tip: "Leave Markers Path blank when your scoring files live in the same folder tree as your raw EEG."
    },
    preprocess: {
      title: "2. Signal Pre-Processing",
      what: "Cleans each pre-awakening EEG segment by re-referencing, dropping or spherically interpolating bad electrodes, and applying zero-phase filters.",
      steps: [
        "Choose reference electrodes (e.g., <code>M1</code>, <code>M2</code>) or leave blank to keep the recording's native reference.",
        "Put permanently detached electrodes in <strong>Exclude Bad Channels</strong>, or put noisy 10–20 channels in <strong>Interpolate Bad Channels</strong> to reconstruct them smoothly from neighbors.",
        "Verify High-Pass, Low-Pass, and Notch frequencies, then click <strong>Run Signal Pre-Processing</strong>.",
        "Toggle <strong>Check Filter PSDs</strong> to confirm drift and 50/60 Hz line noise were cleanly removed."
      ],
      tip: "A channel cannot be both excluded and interpolated—selecting one automatically clears it from the other."
    },
    artifacts: {
      title: "3. Artifact Rejection & Epoch Inspector",
      what: "Screens every sub-epoch for flatlines, large voltage pops, sharp jumps, or muscle bursts, and lets you inspect and override individual epochs.",
      steps: [
        "Pick an epoch length and adjust the four threshold sliders while watching the clean-epoch retention badge.",
        "Click any block on the <strong>Interactive Epoch Strip</strong> (or use <strong>Next Rejected</strong>) to view the multi-channel EEG waveform of that exact sub-epoch.",
        "Click <strong>Keep Epoch</strong> or <strong>Reject Epoch</strong> to manually override the automated rule—all downstream metrics update immediately."
      ],
      tip: "Steel-blue blocks on the epoch strip mark epochs you manually overrode."
    },
    stages: {
      title: "Pre-Awakening Sleep Stages",
      what: "Summarizes the sleep stages and event latencies leading up to every awakening in the recording.",
      steps: [
        "Check each row to see the last stage at awakening, dominant stage, and stage sequence.",
        "Click any awakening row after preprocessing to make it the active awakening across all modules.",
        "Export the table directly as <code>.csv</code> or <code>.xlsx</code>."
      ]
    },
    hypno: {
      title: "Whole-Night Hypnogram & Sleep Statistics",
      what: "Plots the full-night sleep architecture with clock times and computes standard YASA macro-architecture metrics (TST, SE, WASO, SOL, SFI).",
      steps: [
        "Select which event markers appear on the hypnogram above the plot.",
        "Scroll to zoom in on a sleep cycle, drag to pan, or click <strong>Full Night</strong> to reset.",
        "Hover marker tags at the top to rename or hide them visually before saving a PNG."
      ]
    },
    spectral: {
      title: "Spectral Power (PSD) & Aperiodic 1/f",
      what: "Measures clean EEG bandpower across sleep frequency bands and separates the broadband 1/f background slope from true periodic oscillatory peaks.",
      steps: [
        "Pick a band preset and switch between <strong>Absolute (µV²)</strong> and <strong>Relative (%)</strong> power or Mean/Median aggregation.",
        "Toggle <strong>Overlay Aperiodic 1/f Fit &amp; Peaks</strong> to show the fitted 1/f slope and detected oscillatory center frequencies directly on the PSD.",
        "Adjust the 1/f fitting range (default <code>1–40 Hz</code>) and export per-channel bandpower or 1/f tables."
      ],
      tip: "Steeper 1/f exponents typically reflect deeper cortical synchronization (e.g., N3 vs. REM/Wake)."
    },
    trajectory: {
      title: "Pre-Awakening Time-Course Trajectory",
      what: "Tracks how EEG frequency bands and key arousal ratios (<code>SWA/Beta</code> and <code>Alpha/Theta</code>) evolve across time approaching the awakening.",
      steps: [
        "Choose a time bin width (<strong>30 s</strong>, <strong>60 s</strong>, or <strong>120 s</strong>) and select which EEG channels to average.",
        "Toggle individual bands on or off to focus on specific rhythms (such as SWA or Fast Spindles).",
        "Compare the bandpower evolution against the <strong>SWA/Beta</strong> (sleep depth) and <strong>Alpha/Theta</strong> (arousal/micro-wake) curves."
      ],
      tip: "Background shading shows scored 30 s sleep stages so you can spot transitions preceding awakening."
    },
    micro: {
      title: "Spindles & Slow Oscillations (YASA)",
      what: "Detects discrete sleep spindles and slow oscillations (0.3–1.5 Hz) inside the clean pre-awakening EEG using YASA.",
      steps: [
        "Choose the spindle detection band (<strong>12–15 Hz</strong> standard or <strong>11–16 Hz</strong> broad).",
        "Review the summary cards for total counts, densities (/min), durations, amplitudes, and slow-wave slopes.",
        "Hover individual events on the timeline strip to inspect exact timing, frequency, and amplitude per channel."
      ],
      tip: "Rejected artifact epochs are automatically masked out before spindle and slow-wave detection."
    },
    asymmetry: {
      title: "Hemispheric Asymmetry & Regional Gradients",
      what: "Measures left-vs-right hemispheric balance at homologous electrode pairs and front-to-back (Anterior–Posterior) spectral gradients.",
      steps: [
        "Select a frequency band (Alpha, SWA, Theta, or Beta) to update the horizontal diverging bar charts.",
        "On the left chart, positive values (sage) mean greater <strong>right-hemisphere</strong> power and negative values (steel-blue) mean greater <strong>left-hemisphere</strong> power.",
        "On the right chart, inspect Frontal vs. Occipital/Parietal ratios and export the full table to CSV or Excel."
      ],
      tip: "Log asymmetry <code>ln(Right) − ln(Left)</code> is symmetric around zero and insensitive to global amplitude scaling."
    },
    topomap: {
      title: "Scalp Topographies",
      what: "Maps spatial power across the scalp over the whole pre-awakening window, a sliding time window, or pre- vs. post-stimulus split-screen.",
      steps: [
        "Inspect the whole-window scalp maps at the top for each frequency band.",
        "Click or drag along the timeline bar below to scrub a shorter sub-window across the pre-awakening period.",
        "Enable <strong>Split-Screen: Pre- vs. Post-Stimulus</strong> to compare baseline and stimulation side-by-side."
      ]
    },
    spectrogram: {
      title: "Time-Frequency Spectrogram",
      what: "Visualizes moment-by-moment spectral power changes across the pre-awakening window using short-time Fourier transforms.",
      steps: [
        "Choose a channel preset (Frontal-Central or All EEG) or pick specific channels.",
        "Adjust the STFT window length, max frequency, and colormap.",
        "Rejected artifact intervals are marked along the top edge in coral."
      ]
    },
    export: {
      title: "Session Summary & Modular Master Export",
      what: "Runs your current preprocessing, artifact, override, and spectral settings across every awakening and packages selected metric groups into one workbook.",
      steps: [
        "Check the metric groups you want to include (Macro-Architecture, Stages, Bandpower, Aperiodic 1/f, Trajectory, Spindles &amp; SO, Asymmetry).",
        "Click <strong>Generate / Refresh Master Export</strong> to compute all awakenings.",
        "Preview each sheet using the tabs, then save or download as a multi-sheet <code>.xlsx</code> workbook or <code>.csv</code>/<code>.zip</code> bundle."
      ]
    },
    batch_study: {
      title: "Multi-Subject Batch Study Mode & Click-to-Fix Drill-Down",
      what: "Runs your global preprocessing and artifact pipeline sequentially across all checked participants and nights, flags low-quality awakenings or failures in soft rose, and supports isolated per-recording fixes.",
      steps: [
        "Review or filter the <strong>Recordings Checklist</strong>, adjust the <strong>QC Flag Thresholds</strong> (default: &lt; 20% clean or &lt; 3 clean epochs), and click <strong>Run Batch Analysis</strong>.",
        "Click any red awakening chip (<code>A#3</code>) or row in the <strong>Study QC Matrix</strong> to inspect and fix that recording (interpolate/exclude channels, tune thresholds, or override 4s epochs) without altering global batch settings.",
        "Click <strong>&larr; Back to Batch Matrix</strong> to commit overrides into the reproducible <code>Overrides_Applied</code> audit log and export the multi-sheet study <code>.xlsx</code> or <code>.csv</code> bundle."
      ],
      tip: "Multi-sheet Excel export highlights flagged QC rows in soft muted rose automatically."
    }
  };

  function openHowModal(key) {
    var info = HOW_CONTENT[key] || HOW_CONTENT.import;
    $("how_modal_title").textContent = info.title;
    var stepsHtml = (info.steps || []).map(function (st) { return "<li>" + st + "</li>"; }).join("");
    var html =
      "<div class='how-item'><div class='how-item-title'>What this module does</div><p>" + info.what + "</p></div>" +
      "<div class='how-item'><div class='how-item-title'>How to use it</div><ol class='how-modes-list'>" + stepsHtml + "</ol></div>";
    if (info.tip) {
      html += "<div class='how-tip'><strong>Quick tip:</strong> " + info.tip + "</div>";
    }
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
    if (!recs.length) {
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

  function hidePostPreprocessSections(preserveWorkspace) {
    state.preprocessed = false;
    state.lastPrepMeta = null;
    state.lastWholeTopoData = null;
    state.lastDynTopoData = null;
    state.lastAperiodicPayload = null;
    state.lastTrajPayload = null;
    state.lastMicroPayload = null;
    state.lastAsymPayload = null;
    state.lastTfrPayload = null;
    state.inspectedEpochIdx = null;
    if (!preserveWorkspace) {
      state.pinnedModules.clear();
      state.activeModule = null;
      setPipelineCollapsed(false);
      $("collapse_pipeline_btn").classList.add("hidden");
    }
    $("artifacts_section").classList.add("hidden");
    $("nav_awake_wrap").classList.add("hidden");
    $("prep_summary_callout").classList.add("hidden");
    $("prep_interp_notice").classList.add("hidden");
    $("toggle_filter_psds_btn").classList.add("hidden");
    $("filter_val_grid").classList.add("hidden");
    $("epoch_wave_drawer").classList.add("hidden");
    if ($("prep_collapsed_status")) $("prep_collapsed_status").classList.add("hidden");
    syncWorkspaceModules();
  }

  function showPostPreprocessSections() {
    state.preprocessed = true;
    $("artifacts_section").classList.remove("hidden");
    $("collapse_pipeline_btn").classList.remove("hidden");
    $("nav_awake_wrap").classList.remove("hidden");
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
    ["awake_select", "nav_awake_select"].forEach(function (selId) {
      var sel = $(selId);
      sel.innerHTML = "";
      awOpts.forEach(function (a) {
        var o = document.createElement("option");
        o.value = String(a.index);
        o.textContent = a.label;
        sel.appendChild(o);
      });
      sel.value = String(state.activeSegmentIdx);
    });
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
    if (fromLiveJob && !keepSel && !state.drilldownOpenArtifacts) {
      state.activeModule = null;
      state.pinnedModules.clear();
    }
    syncWorkspaceModules();
    updatePipelineRibbon();
    updateDrilldownBanner();

    if (state.drilldownRecKey && state.drilldownOpenArtifacts) {
      state.drilldownOpenArtifacts = false;
      setPipelineCollapsed(false);
      var artEl = $("artifacts_section");
      if (artEl) {
        setTimeout(function () { artEl.scrollIntoView({ behavior: "smooth", block: "start" }); }, 120);
      }
    } else if (fromLiveJob && !keepSel && $("auto_collapse_pipeline_chk") && $("auto_collapse_pipeline_chk").checked && !state.drilldownRecKey) {
      setTimeout(function () {
        if (state.preprocessed) setPipelineCollapsed(true);
      }, 650);
    } else if (keepSel && state.pipelineCollapsed) {
      setPipelineCollapsed(true);
    }
  }

  function syncAwakeningNavButtons() {
    $("nav_prev_awake_btn").disabled = state.activeSegmentIdx <= 0;
    $("nav_next_awake_btn").disabled = state.activeSegmentIdx >= state.nAwakenings - 1;
  }

  /* ====================================================================== */
  /* ARTIFACTS & INTERACTIVE EPOCH INSPECTOR                                */
  /* ====================================================================== */
  function renderArtifactsPayload(art) {
    state.lastArtPayload = art || null;
    if (!art || art.status !== "ok") {
      $("artifact_diag_pills").innerHTML = "<span class='meta-pill is-sky'>No epochs available</span>";
      state.rejectedIntervals = [];
      charts.epochStrip.setData([], 10, null, []);
      $("epoch_wave_drawer").classList.add("hidden");
      updatePipelineRibbon();
      return;
    }
    state.rejectedIntervals = art.rejected_intervals || [];

    var retClass = art.retention_pct >= 70 ? "is-sage" : (art.retention_pct >= 40 ? "is-sky" : "is-coral");
    var topBad = (art.top_bad_channels && art.top_bad_channels.length)
      ? art.top_bad_channels.map(function (b) { return "<code>" + escHtml(b.channel) + "</code> (" + b.pct + "%)"; }).join(", ")
      : "None";
    var ov = art.override_summary || {};
    var ovHtml = (ov.n_overrides > 0)
      ? ("<span class='meta-pill is-sky'><strong>Manual Overrides:</strong> " + ov.n_overrides + " (" + ov.n_manual_keep + " kept, " + ov.n_manual_reject + " rejected)</span>")
      : "";

    $("artifact_diag_pills").innerHTML =
      "<span class='meta-pill " + retClass + "'><strong>Clean Epochs:</strong> " + art.n_clean + " / " + art.n_total + " (" + art.retention_pct + "%)</span>" +
      ovHtml +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Top Artifact Channels:</span> " + topBad + "</span>";

    $("ep_reset_overrides_btn").classList.toggle("hidden", !(ov.n_overrides > 0));

    charts.epochStrip.setData(art.epochs || [], art.total_dur_min || 10, state.inspectedEpochIdx, art.markers || []);

    if (state.inspectedEpochIdx != null && art.epochs && art.epochs[state.inspectedEpochIdx]) {
      syncEpochWaveMeta(art.epochs[state.inspectedEpochIdx]);
    }

    $("art_bar_title").textContent = "Rejection Summary (" + art.n_total + " ep)";
    charts.artBar.setData(art.drop_counts, art.n_total, art.artifact_breakdown || {});

    var sb = art.psd_before ? charts.artBefore.computeYBounds(art.psd_before) : [-40, 40];
    var sa = art.psd_after ? charts.artAfter.computeYBounds(art.psd_after) : sb;
    var sharedY = [Math.min(sb[0], sa[0]), Math.max(sb[1], sa[1])];
    charts.artBefore.setData(art.psd_before, [], sharedY);
    charts.artAfter.setData(art.psd_after, [], sharedY);

    charts.tfr.setRejectedIntervals(state.rejectedIntervals);
    updatePipelineRibbon();
  }

  function syncEpochWaveMeta(ep) {
    if (!ep) return;
    var stClass = ep.final_status === "clean" ? "is-sage" : "is-coral";
    var stText = ep.final_status === "clean" ? "Retained (Clean)" : "Rejected";
    var ovBadge = ep.override
      ? "<span class='meta-pill is-sky'><strong>Override:</strong> " + escHtml(ep.override.toUpperCase()) + "</span>"
      : "";
    var trig = ep.trigger_ch
      ? (" (<code>" + escHtml(ep.trigger_ch) + "</code>" + (ep.trigger_val != null ? (": " + ep.trigger_val) : "") + ")")
      : "";

    $("epoch_wave_meta").innerHTML =
      "<span class='meta-pill'><strong>Epoch #" + (ep.idx + 1) + "</strong> [" + ep.t0_min.toFixed(2) + " → " + ep.t1_min.toFixed(2) + " min]</span>" +
      "<span class='meta-pill " + stClass + "'><strong>" + stText + "</strong></span>" +
      ovBadge +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Auto Check:</span> " + escHtml(ep.auto_reason) + trig + "</span>";

    $("ep_prev_btn").disabled = ep.idx <= 0;
    var nTot = (state.lastArtPayload && state.lastArtPayload.n_total) || 1;
    $("ep_next_btn").disabled = ep.idx >= nTot - 1;
    $("ep_auto_btn").disabled = !ep.override;
  }

  function inspectEpoch(epIdx) {
    if (!state.preprocessed) return;
    state.inspectedEpochIdx = Number(epIdx);
    charts.epochStrip.setSelected(state.inspectedEpochIdx);
    $("epoch_wave_drawer").classList.remove("hidden");
    apiJson("/api/artifacts/epoch/" + encodeURIComponent(state.inspectedEpochIdx)).then(function (res) {
      if (res.status !== "ok") return;
      if (res.meta) syncEpochWaveMeta(res.meta);
      charts.epochWave.setData(res);
    }).catch(function () {});
  }

  function stepRejectedEpoch(dir) {
    var art = state.lastArtPayload;
    if (!art || !art.epochs || !art.epochs.length) return;
    var rejIdxs = art.epochs
      .filter(function (e) { return e.final_status === "rejected" || e.auto_status === "rejected"; })
      .map(function (e) { return e.idx; });
    if (!rejIdxs.length) return;
    var cur = state.inspectedEpochIdx;
    var target;
    if (cur == null) {
      target = dir > 0 ? rejIdxs[0] : rejIdxs[rejIdxs.length - 1];
    } else if (dir > 0) {
      target = rejIdxs.find(function (i) { return i > cur; });
      if (target == null) target = rejIdxs[0];
    } else {
      var rev = rejIdxs.slice().reverse();
      target = rev.find(function (i) { return i < cur; });
      if (target == null) target = rejIdxs[rejIdxs.length - 1];
    }
    inspectEpoch(target);
  }

  function applyEpochOverride(epIdx, action) {
    if (!state.preprocessed) return;
    apiJson("/api/artifacts/override", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ep_idx: epIdx, action: action })
    }).then(function (res) {
      renderArtifactsPayload(res.artifacts);
      renderSpectralPayload(res.spectral);
      markAllPostPrepDirty();
      syncWorkspaceModules();
      if (state.inspectedEpochIdx != null && action !== "reset_all") {
        inspectEpoch(state.inspectedEpochIdx);
      }
    }).catch(function () {});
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

  function computeMicroNow() {
    if (!state.preprocessed) return;
    var seq = ++state.lastMicroReqSeq;
    var parts = state.microSpBand.split("-");
    var spLo = Number(parts[0]) || 12;
    var spHi = Number(parts[1]) || 15;
    apiJson("/api/micro/compute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sp_fmin: spLo, sp_fmax: spHi })
    }).then(function (res) {
      if (seq !== state.lastMicroReqSeq) return;
      renderMicroPayload(res);
    }).catch(function () {});
  }

  function renderMicroPayload(res) {
    state.lastMicroPayload = res || null;
    if (!res || res.status !== "ok") {
      $("micro_empty_callout").textContent = (res && res.message) || "No clean epochs available for spindle & slow-wave detection.";
      $("micro_empty_callout").classList.remove("hidden");
      $("micro_kpi_grid").innerHTML = "";
      $("micro_timeline_card").classList.add("hidden");
      $("micro_table_wrap").innerHTML = "";
      return;
    }
    $("micro_empty_callout").classList.add("hidden");
    $("micro_timeline_card").classList.remove("hidden");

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
  }

  function computeAsymmetryNow() {
    if (!state.preprocessed) return;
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
      var seq = ++state.lastWholeTopoReqSeq;
      apiJson("/api/topomap/whole?theme=" + encodeURIComponent(currentTheme)).then(function (res) {
        if (seq !== state.lastWholeTopoReqSeq) return;
        state.lastWholeTopoData = res;
        if (res.status === "ok" && res.bands && res.bands.length) {
          $("whole_topo_callout").classList.add("hidden");
          $("whole_topo_canvas_wrap").classList.remove("hidden");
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
    state.inspectedEpochIdx = null;
    $("epoch_wave_drawer").classList.add("hidden");
    $("awake_select").value = String(clamped);
    $("nav_awake_select").value = String(clamped);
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
    var inp = $("export_filename_input");
    if (!inp) return;
    var cur = inp.value.trim();
    if (!cur) return;
    var stem = cur.replace(/\.(csv|xlsx|zip)$/i, "");
    var nSheets = (state.lastBatchRes && state.lastBatchRes.sheets) ? state.lastBatchRes.sheets.length : 1;
    var ext = (fmt === "csv" && nSheets > 1) ? "zip" : fmt;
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

  function downloadTableFile(tableName, fmt) {
    var chosenFmt = fmt || "csv";
    var payload = {
      table: tableName,
      fmt: chosenFmt,
      filename: tableName === "master" ? ($("export_filename_input").value || "") : ""
    };
    if (tableName === "master") {
      payload.groups = getSelectedExportGroups();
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
  /* MULTI-SUBJECT BATCH STUDY & DRILL-DOWN                                 */
  /* ====================================================================== */
  function updateDrilldownBanner() {
    var banner = $("drilldown_banner");
    if (!banner) return;
    if (state.appMode === "single" && state.drilldownRecKey) {
      var label = state.drilldownRecLabel || state.drilldownRecKey;
      var awNum = (state.activeSegmentIdx || 0) + 1;
      $("drilldown_banner_label").innerHTML =
        "<strong>Batch Drill-Down:</strong> " + escHtml(label) +
        " (Awakening #" + awNum + ") &mdash; Any edits here update only this recording in the final Batch table";
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
  }

  function switchAppMode(mode, skipFetch) {
    var targetMode = mode === "batch" ? "batch" : "single";
    if (targetMode === "batch" && state.drilldownRecKey && !skipFetch) {
      commitStudyDrilldown();
      return;
    }
    state.appMode = targetMode;
    setSegmentedValue($("app_mode_seg"), targetMode);
    if ($("single_recording_view")) $("single_recording_view").classList.toggle("hidden", targetMode !== "single");
    if ($("batch_study_view")) $("batch_study_view").classList.toggle("hidden", targetMode !== "batch");
    updateDrilldownBanner();

    if (targetMode === "batch" && !skipFetch) {
      loadStudyCatalog();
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

    var table = document.createElement("table");
    table.className = "data-table";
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
      tdPart.textContent = r.participant || "—";

      var tdNight = document.createElement("td");
      tdNight.textContent = r.night || "—";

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

    wrap.innerHTML = "";
    wrap.appendChild(table);
    syncStudySelectedPill();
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
      return res;
    }).catch(function () {});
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
    $("study_progress_title").textContent = "Running Batch Study...";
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
      $("study_run_callout").textContent = "❌ Could not start Batch Study: " + err.message;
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
          c.textContent = "❌ Batch Study failed: " + (job.error || "Unknown error");
          c.classList.remove("hidden");
        } else if (job.status === "cancelled") {
          c.className = "onera-callout is-warn";
          c.textContent = "⏹ Batch Study cancelled safely. Partial completed recordings remain inspectable below.";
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
    card.classList.remove("hidden");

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

    var table = document.createElement("table");
    table.className = "data-table";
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
          (aw.flag_reason ? (" — " + aw.flag_reason) : "") +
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

    var wrap = $("study_matrix_wrap");
    wrap.innerHTML = "";
    wrap.appendChild(table);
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
    if (!fmtEl || !fnEl) return;
    var val = (fnEl.value || "onera_study_master").trim();
    var dot = val.lastIndexOf(".");
    var stem = dot > 0 ? val.slice(0, dot) : val;
    fnEl.value = stem + "." + (fmtEl.value === "csv" ? "csv" : "xlsx");
  }

  function renderStudyExport(res) {
    var card = $("study_export_card");
    if (!card || !res || !res.rows || !res.rows.length) {
      if (card) card.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");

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
      sheets: getSelectedStudySheets()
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
        sheets: getSelectedStudySheets()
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
    apiJson("/api/study/drilldown/commit", {
      method: "POST"
    }).then(function (res) {
      state.drilldownRecKey = null;
      state.drilldownRecLabel = "";
      state.drilldownOpenArtifacts = false;
      state.studyResult = res;
      switchAppMode("batch", true);
      loadStudyCatalog().then(function () {
        renderStudyMatrix(res);
        renderStudyExport(res);
      });
    }).catch(function (err) {
      alert("Failed to commit overrides back to Batch Study: " + err.message);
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
    charts.epochStrip = window.OneraPlots.createEpochStripChart($("epoch_strip_canvas"), $("epoch_strip_tooltip"), inspectEpoch);
    charts.epochWave = window.OneraPlots.createEpochWaveformChart($("epoch_wave_canvas"), $("epoch_wave_tooltip"));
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
    charts.asymPairs = window.OneraPlots.createDivergingBarChart($("asym_pairs_canvas"), $("asym_pairs_tooltip"));
    charts.asymAp = window.OneraPlots.createDivergingBarChart($("asym_ap_canvas"), $("asym_ap_tooltip"));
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
    $("toggle_art_charts_btn").onclick = function () {
      var hidden = $("art_charts_grid").classList.toggle("hidden");
      $("toggle_art_charts_btn").textContent = hidden ? "▸ PSD & Rejection Summary" : "▾ Hide PSD & Summary";
      if (!hidden) {
        setTimeout(function () {
          charts.artBefore.setTheme(currentTheme);
          charts.artAfter.setTheme(currentTheme);
          charts.artBar.setTheme(currentTheme);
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
        ["hypno_rename_popover", "traj_bands_rename_popover", "traj_ratios_rename_popover", "micro_rename_popover", "tfr_rename_popover"].forEach(function (pid) {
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
    $("hypno_save_png_btn").onclick = function () {
      var tc = (state.overview && state.overview.target_config) || {};
      window.OneraPlots.exportPng($("hypno_canvas"), getRecLabel() + "_hypnogram.png", {
        title: "Whole-Night Hypnogram — " + getRecLabel(),
        subtitle: "Awakening Marker: " + (tc.awake_marker || "—") + " | Window: " + (tc.window_min || 10) + " min",
        legendItems: charts.hypno.getExportLegend(),
        theme: "light"
      });
    };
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
    $("download_asym_csv_btn").onclick = function () { downloadTableFile("asymmetry", "csv"); };
    $("download_asym_xlsx_btn").onclick = function () { downloadTableFile("asymmetry", "xlsx"); };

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

    // Awakening Switchers & Artifact Sliders
    $("awake_select").onchange = function () { selectAwakening($("awake_select").value); };
    $("nav_awake_select").onchange = function () { selectAwakening($("nav_awake_select").value); };
    $("nav_prev_awake_btn").onclick = function () { selectAwakening(state.activeSegmentIdx - 1); };
    $("nav_next_awake_btn").onclick = function () { selectAwakening(state.activeSegmentIdx + 1); };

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

    // Epoch Inspector Controls
    $("ep_prev_rej_btn").onclick = function () { stepRejectedEpoch(-1); };
    $("ep_next_rej_btn").onclick = function () { stepRejectedEpoch(1); };
    $("ep_prev_btn").onclick = function () {
      if (state.inspectedEpochIdx != null && state.inspectedEpochIdx > 0) inspectEpoch(state.inspectedEpochIdx - 1);
    };
    $("ep_next_btn").onclick = function () {
      var nTot = (state.lastArtPayload && state.lastArtPayload.n_total) || 0;
      if (state.inspectedEpochIdx != null && state.inspectedEpochIdx < nTot - 1) inspectEpoch(state.inspectedEpochIdx + 1);
    };
    $("ep_keep_btn").onclick = function () {
      if (state.inspectedEpochIdx != null) applyEpochOverride(state.inspectedEpochIdx, "keep");
    };
    $("ep_reject_btn").onclick = function () {
      if (state.inspectedEpochIdx != null) applyEpochOverride(state.inspectedEpochIdx, "reject");
    };
    $("ep_auto_btn").onclick = function () {
      if (state.inspectedEpochIdx != null) applyEpochOverride(state.inspectedEpochIdx, "auto");
    };
    $("ep_reset_overrides_btn").onclick = function () {
      applyEpochOverride(null, "reset_all");
    };
    $("ep_close_wave_btn").onclick = function () {
      state.inspectedEpochIdx = null;
      charts.epochStrip.setSelected(null);
      $("epoch_wave_drawer").classList.add("hidden");
    };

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
    $("save_spectral_psd_png_btn").onclick = function () {
      var sp = state.lastSpectralPayload || {};
      window.OneraPlots.exportPng($("spectral_psd_canvas"), getRecLabel() + "_clean_average_psd.png", {
        title: "Average Power Spectral Density — " + (sp.psd_agg || state.psdAgg),
        subtitle: getAwakeSubtitle("Clean Epochs: " + (sp.n_clean || 0)),
        theme: "light"
      });
    };

    // Trajectory
    if ($("traj_reset_markers_btn")) {
      $("traj_reset_markers_btn").onclick = function () { charts.trajBands.resetMarkers(); };
    }
    wireSegmentedControl($("traj_bin_seg"), function (val) {
      state.trajBinSec = Number(val) || 60;
      scheduleTrajectoryCompute(15);
    });
    $("save_traj_bands_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("traj_bands_canvas"), getRecLabel() + "_trajectory_bands.png", {
        title: "Pre-Awakening Bandpower Trajectory",
        subtitle: getAwakeSubtitle("Bin: " + state.trajBinSec + " s"),
        theme: "light"
      });
    };
    $("save_traj_ratios_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("traj_ratios_canvas"), getRecLabel() + "_trajectory_ratios.png", {
        title: "Pre-Awakening Arousal & Depth Ratios",
        subtitle: getAwakeSubtitle("Bin: " + state.trajBinSec + " s"),
        theme: "light"
      });
    };

    // Micro-Architecture
    if ($("micro_reset_markers_btn")) {
      $("micro_reset_markers_btn").onclick = function () { charts.microTimeline.resetMarkers(); };
    }
    wireSegmentedControl($("micro_sp_band_seg"), function (val) {
      state.microSpBand = val;
      computeMicroNow();
    });
    $("save_micro_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("micro_timeline_canvas"), getRecLabel() + "_spindles_so_timeline.png", {
        title: "Spindles & Slow Oscillations Timeline",
        subtitle: getAwakeSubtitle("Spindle Band: " + state.microSpBand + " Hz"),
        theme: "light"
      });
    };

    // Asymmetry
    wireSegmentedControl($("asym_band_seg"), function (val) {
      state.asymBand = val;
      if (state.lastAsymPayload) renderAsymmetryPayload(state.lastAsymPayload);
    });
    $("save_asym_pairs_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("asym_pairs_canvas"), getRecLabel() + "_hemispheric_asymmetry.png", {
        title: state.asymBand + " Hemispheric Asymmetry ln(Right) − ln(Left)",
        subtitle: getAwakeSubtitle(),
        theme: "light"
      });
    };
    $("save_asym_ap_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("asym_ap_canvas"), getRecLabel() + "_anterior_posterior_gradients.png", {
        title: state.asymBand + " Anterior–Posterior Gradients",
        subtitle: getAwakeSubtitle(),
        theme: "light"
      });
    };

    // Topomaps
    $("save_whole_topo_png_btn").onclick = function () {
      var wt = state.lastWholeTopoData || {};
      window.OneraPlots.exportPng($("whole_topo_canvas"), getRecLabel() + "_whole_window_topomap.png", {
        title: wt.title || "Whole-Window Scalp Topography",
        subtitle: wt.subtitle || getAwakeSubtitle(),
        theme: "light"
      });
    };
    $("save_dyn_topo_png_btn").onclick = function () {
      var dt = state.lastDynTopoData || {};
      window.OneraPlots.exportPng($("dyn_topo_canvas"), getRecLabel() + "_time_resolved_topomap.png", {
        title: dt.title || "Time-Resolved Scalp Topography",
        subtitle: dt.subtitle || getAwakeSubtitle(),
        theme: "light"
      });
    };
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
    $("save_tfr_png_btn").onclick = function () {
      var tfr = state.lastTfrPayload || {};
      window.OneraPlots.exportPng($("tfr_canvas"), getRecLabel() + "_spectrogram.png", {
        title: tfr.title || "Pre-Awakening Spectrogram",
        subtitle: tfr.subtitle || getAwakeSubtitle(),
        theme: "light"
      });
    };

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
          groups: getSelectedExportGroups()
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

    // Multi-Subject Batch Study & Drill-Down
    wireSegmentedControl($("app_mode_seg"), function (val) {
      switchAppMode(val, false);
    });
    if ($("drilldown_reset_btn")) $("drilldown_reset_btn").onclick = resetStudyDrilldown;
    if ($("drilldown_back_btn")) $("drilldown_back_btn").onclick = commitStudyDrilldown;
    if ($("study_refresh_btn")) $("study_refresh_btn").onclick = loadStudyCatalog;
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
    if ($("study_toggle_global_btn")) {
      $("study_toggle_global_btn").onclick = function () {
        state.studyGlobalOpen = !state.studyGlobalOpen;
        $("study_global_panel").classList.toggle("hidden", !state.studyGlobalOpen);
        $("study_toggle_global_btn").textContent = state.studyGlobalOpen ? "Hide Details" : "Show Details";
      };
    }
    if ($("study_edit_global_btn")) {
      $("study_edit_global_btn").onclick = function () {
        switchAppMode("single", true);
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
      };
    }
    if ($("study_exp_core_btn")) {
      $("study_exp_core_btn").onclick = function () {
        var core = { qc: true, macro: true, stages: true, bandpower: true };
        document.querySelectorAll(".study-sheet-chk").forEach(function (c) { c.checked = Boolean(core[c.value]); });
      };
    }
    if ($("study_export_format_select")) $("study_export_format_select").onchange = syncStudyExportFilenameExtension;
    if ($("study_export_download_btn")) $("study_export_download_btn").onclick = downloadStudyFile;
    if ($("study_export_save_btn")) $("study_export_save_btn").onclick = saveStudyFile;

    // Hydrate initial server state on load/refresh
    apiJson("/api/state").then(function (initSt) {
      if (initSt.version && $("about_version_pill")) {
        $("about_version_pill").textContent = "v" + initSt.version;
        $("about_version_pill").classList.remove("hidden");
      }
      if (initSt.data_dir) $("data_dir_input").value = initSt.data_dir;
      if (initSt.markers_dir) $("markers_dir_input").value = initSt.markers_dir;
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
