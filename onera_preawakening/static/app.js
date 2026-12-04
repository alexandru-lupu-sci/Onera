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

  /* ---- Theme Management (Default Light -> Night -> Dark OLED) ---- */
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

  var state = {
    overview: null,
    preprocessed: false,
    activeSegmentIdx: 0,
    nAwakenings: 0,
    rejectedIntervals: [],
    eegChannels: [],
    lastArtPayload: null,
    lastSpectralPayload: null,
    lastWholeTopoData: null,
    lastDynTopoData: null,
    lastTfrPayload: null,
    lastDynTopoReqSeq: 0,
    lastWholeTopoReqSeq: 0,
    lastArtReqSeq: 0,
    lastTfrReqSeq: 0,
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
    prepAutoCollapseTimer: null,
    activePreprocessES: null,
    activeBatchES: null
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

  /* ---- Slider Track Fill Sync ---- */
  function syncSliderTrack(sl) {
    if (!sl || !sl.style) return;
    var min = sl.min !== "" ? Number(sl.min) : 0;
    var max = sl.max !== "" ? Number(sl.max) : 100;
    var val = sl.value !== "" ? Number(sl.value) : 0;
    var pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    sl.style.setProperty("--slider-pct", Math.max(0, Math.min(100, pct)).toFixed(1) + "%");
  }

  /* ---- Collapsible Section Helpers ---- */
  function setSectionCollapsed(secEl, collapsed) {
    if (!secEl) return;
    secEl.classList.toggle("is-collapsed", collapsed);
    var btn = secEl.querySelector(".section-collapse-btn");
    if (btn) btn.textContent = collapsed ? "▸ Expand" : "▾ Collapse";
    if (!collapsed && secEl.id === "topomap_section" && state.preprocessed) {
      if (!state.lastWholeTopoData) scheduleWholeTopomap(10);
      if (!state.lastDynTopoData) scheduleDynamicTopomap(10);
    }
  }

  function clearPrepAutoCollapseTimer() {
    if (state.prepAutoCollapseTimer) {
      clearTimeout(state.prepAutoCollapseTimer);
      state.prepAutoCollapseTimer = null;
    }
  }

  function schedulePrepAutoCollapse(meta) {
    clearPrepAutoCollapseTimer();
    if ($("prep_collapsed_status") && meta) {
      $("prep_collapsed_status").textContent = "✓ " + meta.n_segments + " awakening(s) ready";
      $("prep_collapsed_status").classList.remove("hidden");
    }
    state.prepAutoCollapseTimer = setTimeout(function () {
      state.prepAutoCollapseTimer = null;
      setSectionCollapsed($("preprocess_section"), true);
    }, 40000);
  }

  /* ---- Searchable Combobox ---- */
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
      },
      getValue: function () { return value; }
    };
  }

  /* ---- Chip Multi-Select ---- */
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

  /* ---- Sortable / Searchable / Continuous or Paginated Data Table ---- */
  function formatCellHtml(col, val) {
    if (val == null || val === "") return "<span style='color:var(--onera-muted);'>—</span>";
    var s = String(val);
    if (col === "Last Stage at Awakening" || col === "Dominant Stage") {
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

  /* ---- Segmented Control Helper ---- */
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

  /* ---- Contextual "How It Works" Content ---- */
  var HOW_CONTENT = {
    import: {
      title: "1. Recursive Discovery, Pairing & Targeting",
      items: [
        ["Automatic 4-Tier Pairing", "Recursively scans Raw Data (<code>.vhdr</code>) and Markers (<code>.Markers</code> / <code>.vmrk</code>) folders across flat, per-participant, or BIDS layouts, pairing each marker file to its raw EEG header automatically."],
        ["Per-Recording Sampling Rate", "Auto-detects sampling rate from the active marker or <code>.vhdr</code> header and warns if the numeric input overrides the header rate."],
        ["Targeting & Event Markers", "Defines the awakening trigger marker, pre-awakening lookback window (minutes), and optional experimental stimulation markers for latency tracking and topomap comparison."]
      ],
      tip: "Leave Markers Path blank if your scored <code>.Markers</code> files live in the same folder hierarchy as your raw <code>.vhdr</code> recordings."
    },
    stages: {
      title: "2. Pre-Awakening Sleep Stages",
      items: [
        ["15-Second Midpoint Rule", "A 30-second scored sleep epoch is included if its 15-second midpoint falls inside <code>[t_awakening - window, t_awakening]</code>."],
        ["Boundary Contamination Guard", "If the final 30s epoch straddles the awakening trigger and is scored <code>W</code>, <code>ART</code>, or <code>UNS</code>, it is excluded so Last Stage reflects pre-awakening physiology rather than dream-report wakefulness."],
        ["Stimulus Latency", "Measures elapsed <code>MM:SS</code> from the most recent selected experimental event marker preceding the awakening."]
      ],
      tip: "After running Signal Pre-Processing, click any row in the Pre-Awakening Sleep Stages table to jump straight to that awakening below."
    },
    hypno: {
      title: "3. Whole-Night Hypnogram & YASA Macro-Architecture",
      items: [
        ["Timeline & Clock Alignment", "Automatically aligns cropped <code>.Markers</code> timelines (starting at LightsOff) to the raw <code>.vmrk</code> New Segment timestamp so the secondary X-axis displays accurate 24-hour clock time."],
        ["Visual Marker Editing", "Hover any marker tag above the hypnogram to rename (<code>✎</code>) or visually hide (<code>×</code>) individual occurrences without modifying your source files. Exporting PNG captures your current visual edits and legend."]
      ],
      tip: "Use the mouse wheel on the hypnogram to zoom into any sleep cycle, drag horizontally to pan, and double-click or click <strong>Full Night</strong> to reset."
    },
    preprocess: {
      title: "4. Buffer-Padded Composite FIR Pre-Processing",
      items: [
        ["±20 s Buffer Padding & RAM Cache", "Extracts each pre-awakening window with <code>±20 s</code> raw buffers before filtering and caches raw windows in <code>float32</code> RAM (up to 1.5 GB) so adjusting filter cutoffs skips disk I/O."],
        ["Channel Typing & Re-Referencing", "Automatically classifies cortical EEG, EOG, EMG, ECG, and Misc leads, drops excluded bad channels, and re-references active EEG to selected reference electrodes (e.g., <code>M1</code>, <code>M2</code>)."],
        ["Composite Zero-Phase FIR", "Convolves the linear-phase bandpass (default <code>0.3–45 Hz</code> EEG/EOG; <code>10–90 Hz</code> EMG) and harmonic powerline notch (<code>50 Hz</code>) into a single FIR kernel applied via multi-threaded overlap-add FFT."]
      ],
      tip: "Compare the BEFORE vs. AFTER Cortical EEG PSD plots to verify line-noise notch attenuation and filter roll-off. This section automatically collapses 40 seconds after completion."
    },
    artifacts: {
      title: "5. Decoupled Automated Artifact Rejection",
      items: [
        ["Zero-FFT Instant Sliders", "Per-epoch peak-to-peak, voltage step, chin EMG, and 4s Hamming Welch PSDs are precomputed once per awakening/epoch-length so moving any threshold slider updates retention counts and PSDs instantaneously."],
        ["Global Epoch Masking", "If any active EEG channel (or EMG channel) violates a threshold during an epoch, that epoch is rejected across all channels to preserve spatial covariance for topomaps."]
      ],
      tip: "Check <strong>Top Artifact-Triggering Channels</strong> above the bar chart—if a single detached electrode rejects most epochs, exclude it in Section 4 and re-run Pre-Processing."
    },
    spectral: {
      title: "6. Welch Spectral Power (PSD) Analysis",
      items: [
        ["4 s Hamming Welch PSD", "Integrates clean-epoch PSDs (<code>0.25 Hz</code> resolution, 50% sub-window overlap when epoch length &gt; 4 s) across Clinical Sleep or Standard EEG bands via Simpson's rule (<code>YASA</code>)."],
        ["Clean PSD Toggle & Exports", "Use <strong>Clean PSD</strong> to hide colored frequency band shading for publication-ready figures, and export channel bandpower tables as <code>.csv</code> or <code>.xlsx</code>."]
      ],
      tip: "Switch between <strong>Mean</strong> and <strong>Median</strong> aggregation to test robustness against residual brief outliers."
    },
    topomap: {
      title: "7. Whole-Window & Time-Resolved Scalp Topographies",
      items: [
        ["Interactive Timeline Scrubbing", "Click or drag directly inside the synchronized timeline canvas to move the integration window immediately across the pre-awakening period."],
        ["Split-Screen Pre vs. Post Stimulus", "Locks onto the most recent experimental trigger to compare Baseline vs. Stimulation side-by-side (excluding straddling epochs). Drag either edge on the timeline to adapt widths to the second—hold <code>Shift</code>/<code>Alt</code> or uncheck <strong>Lock equal widths</strong> to resize one side independently."]
      ],
      tip: "Hover any scalp topomap to inspect exact electrode values, and click <strong>Save PNG</strong> to export with full title and subtitle."
    },
    spectrogram: {
      title: "8. Power-Domain STFT Spectrogram",
      items: [
        ["Power-Domain Channel Averaging", "Computes STFT density (<code>87.5%</code> overlap, Hamming window) per channel independently and averages in the linear power domain (<code>µV²/Hz</code>) before log-dB conversion."],
        ["Visual Marker Removal", "Hover any event badge above the spectrogram to visually hide (<code>×</code>) that marker before saving your PNG, and click <strong>↺ Reset Markers</strong> to restore."]
      ],
      tip: "Use <strong>Frontal-Central</strong> or <strong>All EEG</strong> presets in the header to quickly inspect spindle/SWA dynamics across leads."
    },
    export: {
      title: "9. Session Summary & Master Export",
      items: [
        ["Whole-Recording Batch Export", "Applies your current Epoch Length, Artifact Rejection thresholds, Band Preset, Metric, and Aggregation across every awakening in the recording in parallel."],
        ["CSV & Excel (.xlsx) Support", "Preview all channel-rows continuously in one table and export to either <code>.csv</code> or formatted <code>.xlsx</code>."]
      ],
      tip: "Use <strong>Save to Folder</strong> to write directly to disk, or <strong>Browser Download</strong> to save via your browser."
    }
  };

  function openHowModal(key) {
    var info = HOW_CONTENT[key] || HOW_CONTENT.import;
    $("how_modal_title").textContent = info.title;
    var html = "";
    info.items.forEach(function (pair) {
      html += "<div class='how-item'><div class='how-item-title'>" + pair[0] + "</div><p>" + pair[1] + "</p></div>";
    });
    if (info.tip) {
      html += "<div class='how-tip'><strong>Tip:</strong> " + info.tip + "</div>";
    }
    $("how_modal_body").innerHTML = html;
    $("how_modal").classList.remove("hidden");
  }

  function closeHowModal() {
    $("how_modal").classList.add("hidden");
  }

  /* ---- Helper for Export PNG Metadata ---- */
  function getRecLabel() {
    return (state.overview && state.overview.current_recording_label) || "Recording";
  }

  function getAwakeSubtitle(extra) {
    var base = "Recording: " + getRecLabel() + " | Awakening #" + (state.activeSegmentIdx + 1);
    return extra ? (base + " | " + extra) : base;
  }

  /* ---- UI Hydration & Renderers ---- */
  var recCombo = null;
  var eventMarkersMs = null;
  var hypnoMarkersMs = null;
  var refChannelsMs = null;
  var badChannelsMs = null;
  var tfrChanMs = null;

  function renderOverview(ov) {
    state.overview = ov;
    if (!ov || !ov.scanned) return;

    $("sticky_nav").classList.remove("hidden");
    if (ov.data_dir) $("data_dir_input").value = ov.data_dir;
    if (ov.markers_dir) $("markers_dir_input").value = ov.markers_dir;

    if (!ov.n_recordings) {
      $("scan_callout").className = "onera-callout is-warn";
      $("scan_callout").innerHTML = "⚠️ <strong>Directory not found or empty.</strong> Verify the Raw Data and Markers paths above.";
      $("recording_selector_row").classList.add("hidden");
      $("recording_meta_card").classList.add("hidden");
      $("targeting_panel").classList.add("hidden");
      $("stages_section").classList.add("hidden");
      $("hypno_section").classList.add("hidden");
      $("preprocess_section").classList.add("hidden");
      return;
    }

    $("scan_callout").className = "onera-callout is-info";
    $("scan_callout").innerHTML =
      "Found <strong>" + ov.n_recordings + "</strong> recording(s) (<strong>" + ov.n_paired + "</strong> paired with <code>.vhdr</code>).";

    $("recording_selector_row").classList.remove("hidden");
    $("recording_meta_card").classList.remove("hidden");
    $("targeting_panel").classList.remove("hidden");
    $("stages_section").classList.remove("hidden");
    $("hypno_section").classList.remove("hidden");
    $("preprocess_section").classList.remove("hidden");

    recCombo.setOptions(ov.recordings || [], ov.current_recording_id);
    $("fs_input").value = ov.fs || 500;

    var metaHtml =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(ov.current_recording_label || "—") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Raw Header:</span> <strong>" + escHtml(ov.vhdr_name || "Unpaired") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Header FS:</span> <strong>" + (ov.detected_session_fs ? (ov.detected_session_fs + " Hz") : "Auto (500 Hz)") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakenings:</span> <strong>" + (ov.n_awakenings || 0) + "</strong></span>";
    $("recording_meta_pills").innerHTML = metaHtml;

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

    if (!ov.has_vhdr) {
      $("vhdr_missing_callout").innerHTML =
        "⚠️ <strong>No matching <code>.vhdr</code> file found</strong> for <code>" + escHtml(ov.current_recording_id) +
        "</code>. Whole-night staging &amp; hypnogram work, but signal preprocessing requires a paired <code>.vhdr</code>.";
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
      snapPill.classList.remove("hidden", "is-sage", "is-amber");
      if ((ws.n_snapped || 0) > 0) {
        snapPill.classList.add("is-sage");
        snapPill.textContent = "✓ Aligned " + ws.n_snapped + " / " + (ws.n_total || 0) + " to W onset (median shift " + (ws.median_abs_shift_sec || 0) + "s)";
      } else {
        snapPill.classList.add("is-amber");
        snapPill.textContent = "⚠ 0 / " + (ws.n_total || 0) + " had a W onset within ±" + ($("snap_wake_tol_input").value || 60) + "s";
      }
    } else {
      snapPill.classList.add("hidden");
    }

    $("stages_summary_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(ov.current_recording_label || "") + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Window:</span> <strong>" + (tc.window_min || 10) + " min</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakenings Detected:</span> <strong>" + (ov.n_awakenings || 0) + "</strong></span>" +
      (snapOn ? "<span class='meta-pill is-sage'><span class='meta-pill-lbl'>Boundary:</span> <strong>Aligned to W onset</strong></span>" : "");

    var stTable = ov.summary_table;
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
            $("artifacts_section").scrollIntoView({ behavior: "smooth" });
          }
        }
      });
    }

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
    $("l_freq_input").value = pCfg.l_freq != null ? pCfg.l_freq : 0.3;
    $("h_freq_input").value = pCfg.h_freq != null ? pCfg.h_freq : 45;
    $("notch_freq_input").value = pCfg.notch_freq != null ? pCfg.notch_freq : 50;
    $("prep_stale_badge").classList.toggle("hidden", !ov.preprocessed_stale);

    if (!ov.has_preprocessed) {
      hidePostPreprocessSections();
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
    renderDataTable($("yasa_stats_table_wrap"), statsTable, { pageSize: 5, searchable: false });
  }

  function hidePostPreprocessSections() {
    clearPrepAutoCollapseTimer();
    state.preprocessed = false;
    state.lastWholeTopoData = null;
    state.lastDynTopoData = null;
    if ($("prep_collapsed_status")) $("prep_collapsed_status").classList.add("hidden");
    ["artifacts_section", "spectral_section", "topomap_section", "spectrogram_section", "export_section"].forEach(function (id) {
      $(id).classList.add("hidden");
    });
    $("nav_awake_wrap").classList.add("hidden");
    document.querySelectorAll("[data-requires-prep='1']").forEach(function (el) {
      el.classList.add("is-disabled");
    });
    $("prep_summary_callout").classList.add("hidden");
    $("filter_val_grid").classList.add("hidden");
  }

  function showPostPreprocessSections() {
    state.preprocessed = true;
    ["artifacts_section", "spectral_section", "topomap_section", "spectrogram_section", "export_section"].forEach(function (id) {
      $(id).classList.remove("hidden");
    });
    $("nav_awake_wrap").classList.remove("hidden");
    document.querySelectorAll("[data-requires-prep='1']").forEach(function (el) {
      el.classList.remove("is-disabled");
    });
  }

  function renderPreprocessResult(res, fromLiveJob) {
    showPostPreprocessSections();

    var meta = res.preprocess_meta || {};
    var excl = (meta.excluded_channels && meta.excluded_channels.length) ? meta.excluded_channels.join(", ") : "None";
    var cacheNote = meta.cache_hit ? " | Raw Source: <strong>RAM Cache</strong>" : "";
    $("prep_summary_callout").innerHTML =
      "✅ <strong>Successfully preprocessed " + meta.n_segments + " awakening(s)</strong> " +
      "(Window: " + meta.window_min + " min | Raw Sampling Rate: <code>" + meta.raw_sfreq + " Hz</code> | " +
      "Raw LightsOff Offset: <code>+" + meta.raw_offset_sec + " s</code> | Excluded: <code>" + escHtml(excl) + "</code>" + cacheNote + ")";
    $("prep_summary_callout").classList.remove("hidden");
    $("prep_stale_badge").classList.add("hidden");

    if (fromLiveJob) {
      schedulePrepAutoCollapse(meta);
    }

    var fVal = res.filter_validation;
    if (fVal && fVal.before && fVal.after) {
      $("filter_val_grid").classList.remove("hidden");
      var b1 = charts.psdRaw.computeYBounds(fVal.before);
      var b2 = charts.psdFilt.computeYBounds(fVal.after);
      var sharedY = [Math.min(b1[0], b2[0]), Math.max(b1[1], b2[1])];
      charts.psdRaw.setData(fVal.before, [], sharedY);
      charts.psdFilt.setData(fVal.after, [], sharedY);
    } else {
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

    renderArtifactsPayload(res.artifacts);
    renderSpectralPayload(res.spectral);
    syncTopoControlsFromState(res.topo_config, res.artifacts);
    syncTfrControlsFromState(res.tfr_config, res.artifacts);

    if (state.overview && state.overview.summary_table) {
      renderDataTable($("stages_table_wrap"), state.overview.summary_table, {
        pageSize: 20,
        activeAwakening: state.activeSegmentIdx + 1,
        onRowClick: function (row) {
          if (state.preprocessed && typeof row.Awakening === "number") {
            selectAwakening(row.Awakening - 1);
            $("artifacts_section").scrollIntoView({ behavior: "smooth" });
          }
        }
      });
    }

    // Only compute topomaps immediately if Section 7 is expanded; otherwise compute lazily on expand
    if (!$("topomap_section").classList.contains("is-collapsed")) {
      scheduleWholeTopomap(10);
      scheduleDynamicTopomap(10);
    } else {
      state.lastWholeTopoData = null;
      state.lastDynTopoData = null;
    }
    scheduleSpectrogram(10);
  }

  function syncAwakeningNavButtons() {
    $("nav_prev_awake_btn").disabled = state.activeSegmentIdx <= 0;
    $("nav_next_awake_btn").disabled = state.activeSegmentIdx >= state.nAwakenings - 1;
  }

  function renderArtifactsPayload(art) {
    state.lastArtPayload = art || null;
    if (!art || art.status !== "ok") {
      $("artifact_diag_pills").innerHTML = "<span class='meta-pill is-amber'>No epochs available</span>";
      state.rejectedIntervals = [];
      return;
    }
    state.rejectedIntervals = art.rejected_intervals || [];

    var retClass = art.retention_pct >= 70 ? "is-sage" : (art.retention_pct >= 40 ? "is-amber" : "is-coral");
    var topBad = (art.top_bad_channels && art.top_bad_channels.length)
      ? art.top_bad_channels.map(function (b) { return "<code>" + escHtml(b.channel) + "</code> (" + b.pct + "%)"; }).join(", ")
      : "None";

    $("artifact_diag_pills").innerHTML =
      "<span class='meta-pill " + retClass + "'><strong>Clean Epochs Retained:</strong> " + art.n_clean + " / " + art.n_total + " (" + art.retention_pct + "%)</span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Top Artifact-Triggering Channels:</span> " + topBad + "</span>";

    $("art_bar_title").textContent = "Rejection Summary (" + art.n_total + " ep)";
    charts.artBar.setData(art.drop_counts, art.n_total, art.artifact_breakdown || {});

    var sb = art.psd_before ? charts.artBefore.computeYBounds(art.psd_before) : [-40, 40];
    var sa = art.psd_after ? charts.artAfter.computeYBounds(art.psd_after) : sb;
    var sharedY = [Math.min(sb[0], sa[0]), Math.max(sb[1], sa[1])];
    charts.artBefore.setData(art.psd_before, [], sharedY);
    charts.artAfter.setData(art.psd_after, [], sharedY);

    charts.tfr.setRejectedIntervals(state.rejectedIntervals);
  }

  function renderSpectralPayload(spec) {
    state.lastSpectralPayload = spec || null;
    if (!spec || spec.status !== "ok") {
      $("spectral_empty_callout").classList.remove("hidden");
      $("spectral_meta_pills").innerHTML = "";
      $("spectral_table_wrap").innerHTML = "";
      $("spectral_psd_card").classList.add("hidden");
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

    // Strip redundant constant metadata columns from the on-screen table so all band values fit without horizontal scroll
    var omitCols = { Recording: true, Awakening: true, Metric: true, FreqRes: true, Relative: true };
    var dispCols = (spec.table.columns || []).filter(function (c) { return !omitCols[c]; });
    var compactTable = { columns: dispCols, rows: spec.table.rows || [] };
    renderDataTable($("spectral_table_wrap"), compactTable, { pageSize: 25, paginate: false });

    $("spectral_psd_title").textContent =
      "Average Power Spectral Density — " + spec.psd_agg + " (Awakening #" + spec.awakening_num + " · Clean Epochs: " + spec.n_clean + ")";
    charts.spectralPsd.setData(spec.psd_curve, spec.selected_bands || [], null);
  }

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

  /* ---- API Workflows ---- */
  function scanDirectories() {
    clearPrepAutoCollapseTimer();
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
    clearPrepAutoCollapseTimer();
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

  function startPreprocessing() {
    clearPrepAutoCollapseTimer();
    setSectionCollapsed($("preprocess_section"), false);
    if ($("prep_collapsed_status")) $("prep_collapsed_status").classList.add("hidden");

    if (state.activePreprocessES) {
      try { state.activePreprocessES.close(); } catch (e) {}
      state.activePreprocessES = null;
    }
    $("prep_error_callout").classList.add("hidden");
    $("prep_progress_card").classList.remove("hidden");
    $("prep_progress_title").textContent = "Running Signal Pre-Processing";
    $("prep_progress_pct").textContent = "0%";
    $("prep_progress_fill").style.width = "0%";
    $("prep_progress_subtitle").textContent = "Initializing...";
    $("run_preprocess_btn").disabled = true;

    var cfg = {
      ref_channels: refChannelsMs.getSelected(),
      bad_channels: badChannelsMs.getSelected(),
      l_freq: Number($("l_freq_input").value),
      h_freq: Number($("h_freq_input").value),
      notch_freq: Number($("notch_freq_input").value)
    };

    apiJson("/api/preprocess/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cfg)
    }).then(function (res) {
      var es = new EventSource("/api/preprocess/progress/" + encodeURIComponent(res.job_id));
      state.activePreprocessES = es;
      es.onmessage = function (ev) {
        var job = JSON.parse(ev.data || "{}");
        $("prep_progress_pct").textContent = (job.pct || 0) + "%";
        $("prep_progress_fill").style.width = (job.pct || 0) + "%";
        if (job.subtitle) $("prep_progress_subtitle").textContent = job.subtitle;
        if (job.status === "done") {
          es.close();
          state.activePreprocessES = null;
          $("prep_progress_card").classList.add("hidden");
          $("run_preprocess_btn").disabled = false;
          apiJson("/api/preprocess/result").then(function (prepRes) {
            renderPreprocessResult(prepRes, true);
          }).catch(function (err) {
            $("prep_error_callout").textContent = "❌ " + err.message;
            $("prep_error_callout").classList.remove("hidden");
          });
        } else if (job.status === "error") {
          es.close();
          state.activePreprocessES = null;
          $("prep_progress_card").classList.add("hidden");
          $("run_preprocess_btn").disabled = false;
          $("prep_error_callout").textContent = "❌ Preprocessing failed: " + (job.error || "Unknown error");
          $("prep_error_callout").classList.remove("hidden");
        }
      };
      es.onerror = function () {
        if (es.readyState === EventSource.CLOSED) {
          $("run_preprocess_btn").disabled = false;
        }
      };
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
    $("awake_select").value = String(clamped);
    $("nav_awake_select").value = String(clamped);
    syncAwakeningNavButtons();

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
        renderDataTable($("stages_table_wrap"), state.overview.summary_table, {
          pageSize: 20,
          activeAwakening: clamped + 1,
          onRowClick: function (row) {
            if (state.preprocessed && typeof row.Awakening === "number") {
              selectAwakening(row.Awakening - 1);
              $("artifacts_section").scrollIntoView({ behavior: "smooth" });
            }
          }
        });
      }
      if (!$("topomap_section").classList.contains("is-collapsed")) {
        scheduleWholeTopomap(10);
        scheduleDynamicTopomap(10);
      } else {
        state.lastWholeTopoData = null;
        state.lastDynTopoData = null;
      }
      scheduleSpectrogram(10);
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
        if (!$("topomap_section").classList.contains("is-collapsed")) {
          scheduleWholeTopomap(20);
          scheduleDynamicTopomap(20);
        } else {
          state.lastWholeTopoData = null;
          state.lastDynTopoData = null;
        }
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
      if (!$("topomap_section").classList.contains("is-collapsed")) {
        scheduleWholeTopomap(10);
        scheduleDynamicTopomap(10);
      } else {
        state.lastWholeTopoData = null;
        state.lastDynTopoData = null;
      }
    }).catch(function () {});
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
        theme: currentTheme,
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

  function startBatchExport() {
    if (state.activeBatchES) {
      try { state.activeBatchES.close(); } catch (e) {}
      state.activeBatchES = null;
    }
    $("batch_progress_card").classList.remove("hidden");
    $("batch_progress_pct").textContent = "0%";
    $("batch_progress_fill").style.width = "0%";
    $("batch_progress_subtitle").textContent = "Starting batch computation...";
    $("run_batch_btn").disabled = true;

    apiJson("/api/batch/start", { method: "POST" }).then(function (res) {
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
    var fmt = ($("export_format_select") && $("export_format_select").value) || "csv";
    var inp = $("export_filename_input");
    if (!inp) return;
    var cur = inp.value.trim();
    if (!cur) return;
    var stem = cur.replace(/\.(csv|xlsx)$/i, "");
    inp.value = stem + "." + fmt;
  }

  function renderBatchResult(res) {
    if (!res || res.status !== "ok") {
      $("batch_status_callout").className = "onera-callout is-warn";
      $("batch_status_callout").textContent = "⚠️ " + ((res && res.message) || "No clean epochs retained across awakenings.");
      $("batch_export_controls").classList.add("hidden");
      return;
    }
    $("batch_status_callout").className = "onera-callout is-success";
    $("batch_status_callout").innerHTML =
      "✅ <strong>Batch Summary Ready:</strong> <code>" + res.n_awakenings + "</code> awakening(s) exported (<code>" +
      res.n_rows + "</code> channel-rows).";
    $("batch_export_controls").classList.remove("hidden");
    if (res.default_dir) $("export_dir_input").value = res.default_dir;
    if (res.default_filename) $("export_filename_input").value = res.default_filename;
    syncExportFilenameExtension();
    $("export_save_callout").classList.add("hidden");
    // Render all ~64 rows continuously without pagination
    renderDataTable($("batch_table_wrap"), res.table, { paginate: false, searchable: true });
  }

  function downloadTableFile(tableName, fmt) {
    var chosenFmt = fmt || "csv";
    fetch("/api/export/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        table: tableName,
        fmt: chosenFmt,
        filename: tableName === "master" ? ($("export_filename_input").value || "") : ""
      })
    }).then(function (res) {
      if (!res.ok) throw new Error("Export failed (" + res.status + ")");
      var cd = res.headers.get("Content-Disposition") || "";
      var m = cd.match(/filename="([^"]+)"/);
      var fname = m ? m[1] : ("onera_" + tableName + "." + chosenFmt);
      return res.blob().then(function (blob) { downloadBlob(blob, fname); });
    }).catch(function (err) {
      alert(err.message);
    });
  }

  /* ---- Boot & Event Wiring ---- */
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
      }
    );

    applyTheme(currentTheme, false);

    // Collapsible sections & Sticky Nav expand integration
    document.querySelectorAll(".section-collapse-btn").forEach(function (btn) {
      btn.onclick = function () {
        var sec = btn.closest(".section-card");
        if (!sec) return;
        if (sec.id === "preprocess_section") clearPrepAutoCollapseTimer();
        setSectionCollapsed(sec, !sec.classList.contains("is-collapsed"));
      };
    });
    document.querySelectorAll(".nav-pill-link").forEach(function (link) {
      link.addEventListener("click", function () {
        var href = link.getAttribute("href") || "";
        if (href.charAt(0) === "#") {
          var targetSec = $(href.slice(1));
          if (targetSec && targetSec.classList.contains("is-collapsed")) {
            setSectionCollapsed(targetSec, false);
          }
        }
      });
    });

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
    badChannelsMs = createMultiSelect($("bad_channels_ms"), null, "Filter channels...");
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
        if (!$("hypno_rename_popover").classList.contains("hidden")) $("hypno_rename_popover").classList.add("hidden");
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
        theme: currentTheme
      });
    };
    $("download_stages_csv_btn").onclick = function () { downloadTableFile("stages", "csv"); };
    $("download_stages_xlsx_btn").onclick = function () { downloadTableFile("stages", "xlsx"); };
    $("download_stats_csv_btn").onclick = function () { downloadTableFile("stats", "csv"); };
    $("download_stats_xlsx_btn").onclick = function () { downloadTableFile("stats", "xlsx"); };
    $("download_bp_csv_btn").onclick = function () { downloadTableFile("bandpower", "csv"); };
    $("download_bp_xlsx_btn").onclick = function () { downloadTableFile("bandpower", "xlsx"); };

    // Pre-Processing
    $("run_preprocess_btn").onclick = startPreprocessing;
    $("save_psd_raw_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("psd_raw_canvas"), getRecLabel() + "_psd_before_filters.png", {
        title: "Cortical EEG PSD — BEFORE Filters (Re-referenced Raw)",
        subtitle: "Recording: " + getRecLabel() + " | Awakening #1",
        theme: currentTheme
      });
    };
    $("save_psd_filt_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("psd_filt_canvas"), getRecLabel() + "_psd_after_filters.png", {
        title: "Cortical EEG PSD — AFTER Filters",
        subtitle: "Recording: " + getRecLabel() + " | Awakening #1",
        theme: currentTheme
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

    $("save_art_bar_png_btn").onclick = function () {
      var art = state.lastArtPayload || {};
      window.OneraPlots.exportPng($("art_bar_canvas"), getRecLabel() + "_artifact_summary.png", {
        title: "Artifact Rejection Summary",
        subtitle: getAwakeSubtitle("Retained " + (art.n_clean || 0) + " / " + (art.n_total || 0) + " epochs"),
        theme: currentTheme
      });
    };
    $("save_art_before_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("art_before_canvas"), getRecLabel() + "_psd_before_rejection.png", {
        title: "PSD BEFORE Artifact Rejection",
        subtitle: getAwakeSubtitle(),
        theme: currentTheme
      });
    };
    $("save_art_after_png_btn").onclick = function () {
      window.OneraPlots.exportPng($("art_after_canvas"), getRecLabel() + "_psd_after_rejection.png", {
        title: "PSD AFTER Artifact Rejection",
        subtitle: getAwakeSubtitle(),
        theme: currentTheme
      });
    };

    // Spectral PSD & Clean PSD Toggle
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
      $("toggle_psd_bands_btn").classList.toggle("btn-sky", !state.psdShowBands);
    };
    $("save_spectral_psd_png_btn").onclick = function () {
      var sp = state.lastSpectralPayload || {};
      window.OneraPlots.exportPng($("spectral_psd_canvas"), getRecLabel() + "_clean_average_psd.png", {
        title: "Average Power Spectral Density — " + (sp.psd_agg || state.psdAgg),
        subtitle: getAwakeSubtitle("Clean Epochs: " + (sp.n_clean || 0)),
        theme: currentTheme
      });
    };

    // Topomaps
    $("save_whole_topo_png_btn").onclick = function () {
      var wt = state.lastWholeTopoData || {};
      window.OneraPlots.exportPng($("whole_topo_canvas"), getRecLabel() + "_whole_window_topomap.png", {
        title: wt.title || "Whole-Window Scalp Topography",
        subtitle: wt.subtitle || getAwakeSubtitle(),
        theme: currentTheme
      });
    };
    $("save_dyn_topo_png_btn").onclick = function () {
      var dt = state.lastDynTopoData || {};
      window.OneraPlots.exportPng($("dyn_topo_canvas"), getRecLabel() + "_time_resolved_topomap.png", {
        title: dt.title || "Time-Resolved Scalp Topography",
        subtitle: dt.subtitle || getAwakeSubtitle(),
        theme: currentTheme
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
        theme: currentTheme
      });
    };

    // Batch Export
    $("run_batch_btn").onclick = startBatchExport;
    $("export_format_select").onchange = syncExportFilenameExtension;
    $("export_download_btn").onclick = function () {
      var fmt = ($("export_format_select") && $("export_format_select").value) || "csv";
      downloadTableFile("master", fmt);
    };
    $("export_save_btn").onclick = function () {
      var fmt = ($("export_format_select") && $("export_format_select").value) || "csv";
      apiJson("/api/export/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          table: "master",
          fmt: fmt,
          save_dir: $("export_dir_input").value,
          filename: $("export_filename_input").value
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

    // Hydrate initial server state on load/refresh
    apiJson("/api/state").then(function (initSt) {
      if (initSt.version && $("about_version_pill")) {
        $("about_version_pill").textContent = "v" + initSt.version;
        $("about_version_pill").classList.remove("hidden");
      }
      if (initSt.data_dir) $("data_dir_input").value = initSt.data_dir;
      if (initSt.markers_dir) $("markers_dir_input").value = initSt.markers_dir;
      if (initSt.scanned) {
        renderOverview(initSt);
      }
      if (initSt.has_preprocessed) {
        apiJson("/api/preprocess/result").then(function (prepRes) {
          renderPreprocessResult(prepRes, false);
        }).catch(function () {});
      }
      if (initSt.has_batch) {
        apiJson("/api/batch/result").then(renderBatchResult).catch(function () {});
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
