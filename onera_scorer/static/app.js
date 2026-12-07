/* Onera SleepScorer Frontend Application Controller */
(function () {
  "use strict";

  var STAGE_ORDER = ["W", "N1", "N2", "N3", "REM"];
  var PROB_DISPLAY_INDICES = [0, 4, 1, 2, 3]; // Hypnogram order: W, REM, N1, N2, N3
  var STAGE_Y_MAP = { N3: 0.0, S4: 0.0, N2: 1.0, N1: 2.0, REM: 3.0, W: 4.0 };

  function $(id) { return document.getElementById(id); }

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatHms(totalSec) {
    var sec = Math.max(0, Math.round(Number(totalSec) || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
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
  var hypnoView = null;
  var waveView = null;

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
    if (hypnoView) hypnoView.setTheme(currentTheme);
    if (waveView) waveView.setTheme(currentTheme);
  }

  window.__oneraApplyTheme = function (theme) {
    applyTheme(theme, true, true);
  };

  function cycleTheme() {
    var nextIdx = (THEME_ORDER.indexOf(currentTheme) + 1) % THEME_ORDER.length;
    applyTheme(THEME_ORDER[nextIdx], true);
  }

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

  function createMultiSelect(containerEl, onChange) {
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
    search.placeholder = "Filter channels...";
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
      var avail = allOptions.filter(function (o) {
        return selected.indexOf(o) < 0 && (!q || o.toLowerCase().indexOf(q) >= 0);
      });
      if (!avail.length) {
        var em = document.createElement("div");
        em.style.padding = "5px 8px";
        em.style.fontSize = "12px";
        em.style.color = "var(--onera-muted)";
        em.textContent = "No more channels";
        listEl.appendChild(em);
        return;
      }
      avail.forEach(function (opt) {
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
      setOptions: function (opts, selVals) {
        allOptions = (opts || []).slice();
        selected = (selVals || []).filter(function (v) { return allOptions.indexOf(v) >= 0; });
        renderBox();
        closeMenu();
      },
      getValues: function () { return selected.slice(); }
    };
  }

  var state = {
    recMeta: null,
    ignorePairs: [["", ""]],
    savedScorings: [],
    resumeFile: null,
    selectedSavedId: "",
    consFileMeta: { s1: null, s2: null },
    consReadSeq: { s1: 0, s2: 0 },
    session: null,
    activeEp: 0,
    selectedEps: [],
    showAll: false,
    autoAdvance: true,
    isFS: false,
    showKeys: false,
    progressES: null,
    sessionGen: 0,
    editQueue: Promise.resolve(),
    editSeq: 0,
    pendingEdits: 0,
    epochEditSeq: {},
    localUndoStack: [],
    serverHadPreexistingUndo: false,
    maReviewedSet: new Set(),
    sessionStats: { meanConf: 0, meanAgr: 0 },
    domCache: { row1: "", row2: "", votes: "", consIrr: "", fsSum: "" },
    probBarNodes: null,
    hypnoImgShowEvents: false,
    hypnoImgSelectedMarkers: null,
    hypnoImgMarkersRecId: null,
    hypnoImgShowMa: false,
    hypnoImgHighlightRem: (function () {
      try { return localStorage.getItem("onera-scorer-hypimg-rem") !== "0"; } catch (e) { return true; }
    })(),
    hypnoImgIncludeTitle: false
  };

  var recCombo = null;
  var refMs = null;
  var visualMs = null;
  var customEegMs = null;
  var customEegTouched = false;

  function syncConfidenceSliderTrack() {
    var sl = $("confidence_slider");
    if (!sl) return;
    var min = Number(sl.min || 0), max = Number(sl.max || 100), val = Number(sl.value || 60);
    var pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    sl.style.setProperty("--slider-pct", pct.toFixed(1) + "%");
  }

  function syncConsensusUI() {
    var enabled = Boolean($("multi_electrode_chk") && $("multi_electrode_chk").checked);
    var presetSel = $("preset_select");
    var presetVal = presetSel ? presetSel.value : "";
    var isCustom = presetVal === "Custom EEG Channels";

    if ($("consensus_controls_wrap")) $("consensus_controls_wrap").classList.toggle("is-disabled", !enabled);
    if (presetSel) presetSel.disabled = !enabled;
    if ($("custom_eeg_wrap")) {
      $("custom_eeg_wrap").classList.toggle("hidden", !isCustom);
      $("custom_eeg_wrap").classList.toggle("is-disabled", !enabled);
    }
    if (isCustom && !customEegTouched && customEegMs && !customEegMs.getValues().length && state.recMeta && state.recMeta.defaults) {
      var defs = state.recMeta.defaults;
      customEegMs.setOptions(defs.eeg_candidates || (state.recMeta.ch_names || []), defs.custom_eegs || []);
    }
  }

  function fillSelect(selEl, opts, selectedVal, noneLabel) {
    selEl.innerHTML = "";
    if (noneLabel !== null && noneLabel !== undefined) {
      var opt0 = document.createElement("option");
      opt0.value = "";
      opt0.textContent = noneLabel;
      selEl.appendChild(opt0);
    }
    (opts || []).forEach(function (v) {
      var o = document.createElement("option");
      o.value = v;
      o.textContent = v;
      selEl.appendChild(o);
    });
    selEl.value = (selectedVal && (opts || []).indexOf(selectedVal) >= 0) ? selectedVal : (noneLabel !== undefined && noneLabel !== null ? "" : (opts[0] || ""));
  }

  function renderIgnorePairs() {
    var wrap = $("ignore_pairs_wrap");
    wrap.innerHTML = "";
    var markers = (state.recMeta && state.recMeta.marker_labels) || [];
    state.ignorePairs.forEach(function (pair, idx) {
      var row = document.createElement("div");
      row.className = "ignore-pair-row";

      var f1 = document.createElement("div");
      f1.className = "field";
      var l1 = document.createElement("label");
      l1.className = "field-label";
      l1.textContent = "Ignore Pair #" + (idx + 1) + " Start:";
      var s1 = document.createElement("select");
      s1.className = "select-input";
      fillSelect(s1, markers, pair[0], "(None)");
      s1.onchange = function () { state.ignorePairs[idx][0] = s1.value; updateRecordingMarkerPills(); };
      f1.appendChild(l1);
      f1.appendChild(s1);

      var f2 = document.createElement("div");
      f2.className = "field";
      var l2 = document.createElement("label");
      l2.className = "field-label";
      l2.textContent = "Ignore Pair #" + (idx + 1) + " Stop:";
      var s2 = document.createElement("select");
      s2.className = "select-input";
      fillSelect(s2, markers, pair[1], "(None)");
      s2.onchange = function () { state.ignorePairs[idx][1] = s2.value; updateRecordingMarkerPills(); };
      f2.appendChild(l2);
      f2.appendChild(s2);

      row.appendChild(f1);
      row.appendChild(f2);
      wrap.appendChild(row);
    });
    $("remove_ignore_pair_btn").disabled = state.ignorePairs.length <= 1;
    updateRecordingMarkerPills();
  }

  function updateRecordingMarkerPills() {
    var wrap = $("recording_marker_pills");
    if (!wrap) return;
    var markers = (state.recMeta && state.recMeta.marker_labels) || [];
    if (!markers.length) {
      wrap.innerHTML =
        "<span style='font-size:12px;color:var(--onera-muted);font-weight:600;'>Markers:</span>" +
        "<span style='font-size:12px;color:var(--onera-muted);'>None</span>";
      return;
    }
    var lightsSel = $("lightsoff_select");
    var activeLights = lightsSel ? String(lightsSel.value || "") : "";
    var ignoreSet = {};
    (state.ignorePairs || []).forEach(function (pair) {
      if (pair[0]) ignoreSet[pair[0]] = true;
      if (pair[1]) ignoreSet[pair[1]] = true;
    });
    wrap.innerHTML =
      "<span style='font-size:12px;color:var(--onera-muted);font-weight:600;'>Markers:</span>" +
      markers.map(function (m) {
        var cls = (activeLights && m === activeLights)
          ? "is-lights"
          : (ignoreSet[m] ? "is-ignore" : "");
        return "<span class='marker-pill" + (cls ? (" " + cls) : "") + "'>" + escHtml(m) + "</span>";
      }).join("");
  }

  function renderRecordingMeta(rec) {
    state.recMeta = rec;
    $("fs_input").value = rec.sfreq_detected || 500;
    $("session_err_callout").classList.add("hidden");
    $("recording_meta_card").classList.remove("hidden");
    $("config_section").classList.remove("hidden");

    function metaPill(lbl, val) {
      return "<span class='meta-pill'><span class='meta-pill-lbl'>" + escHtml(lbl) + "</span><strong>" + escHtml(val) + "</strong></span>";
    }
    $("recording_meta_pills").innerHTML =
      metaPill("Recording:", rec.recording_id || rec.filename) +
      metaPill("Duration:", rec.duration_hms) +
      metaPill("Epochs:", rec.n_epochs_est + " (30s)") +
      metaPill("Channels:", String(rec.n_channels));

    var markers = rec.marker_labels || [];
    var defs = rec.defaults || {};
    fillSelect($("lightsoff_select"), markers, defs.lightsoff || "", "(None — Start from Sample 1)");
    state.ignorePairs = [[defs.ignore_start_1 || "", defs.ignore_stop_1 || ""]];
    renderIgnorePairs();

    var allChs = rec.ch_names || [];
    var eegCands = defs.eeg_candidates || allChs;
    var nonRef = defs.non_ref_chs || allChs;

    refMs.setOptions(allChs, defs.refs || []);
    fillSelect($("primary_eeg_select"), eegCands, defs.primary_eeg || "", null);
    fillSelect($("eog_select"), allChs, defs.eog || "", "(None)");
    fillSelect($("emg_select"), allChs, defs.emg || "", "(None)");
    visualMs.setOptions(nonRef, defs.visual_chs || []);
    customEegTouched = false;
    customEegMs.setOptions(eegCands, defs.custom_eegs || []);
    syncConsensusUI();
    renderSavedScorings(rec.saved_scorings || []);
    updateConsensusFilesUI();
  }

  var RESUME_DROP_HINT = "Or drop .Markers / .vmrk / .tsv / .csv / .txt / .json";

  function applyYasaConfigFromSidecar(ycfg) {
    if (!ycfg || !state.recMeta) return false;
    var allChs = state.recMeta.ch_names || [];
    var defs = state.recMeta.defaults || {};
    var eegCands = defs.eeg_candidates || allChs;
    var changed = false;

    if (Array.isArray(ycfg.refs)) {
      var validRefs = ycfg.refs.filter(function (c) { return allChs.indexOf(c) >= 0; });
      refMs.setOptions(allChs, validRefs);
      changed = true;
    }

    var activeEegs = Array.isArray(ycfg.active_eegs)
      ? ycfg.active_eegs.filter(function (c) { return allChs.indexOf(c) >= 0; })
      : [];
    if (activeEegs.length > 1) {
      $("multi_electrode_chk").checked = true;
      var sortedActive = activeEegs.slice().sort().join("|");
      var presetDefs = [
        ["Frontal-Central Quad [F3, F4, C3, C4] (Recommended)", ["C3", "C4", "F3", "F4"]],
        ["Central Pair [C3, C4] (Fast, YASA-Native)", ["C3", "C4"]],
        ["Full AASM 6-Channel [F3, F4, C3, C4, O1, O2]", ["C3", "C4", "F3", "F4", "O1", "O2"]]
      ];
      var matchedPreset = "Custom EEG Channels";
      for (var pi = 0; pi < presetDefs.length; pi++) {
        if (presetDefs[pi][1].join("|") === sortedActive) {
          matchedPreset = presetDefs[pi][0];
          break;
        }
      }
      $("preset_select").value = matchedPreset;
      customEegTouched = true;
      customEegMs.setOptions(eegCands, activeEegs);
      if (eegCands.indexOf(activeEegs[0]) >= 0) $("primary_eeg_select").value = activeEegs[0];
      changed = true;
    } else if (activeEegs.length === 1) {
      $("multi_electrode_chk").checked = false;
      if (eegCands.indexOf(activeEegs[0]) >= 0) $("primary_eeg_select").value = activeEegs[0];
      changed = true;
    }
    syncConsensusUI();

    if (Object.prototype.hasOwnProperty.call(ycfg, "eog")) {
      $("eog_select").value = (ycfg.eog && allChs.indexOf(ycfg.eog) >= 0) ? ycfg.eog : "";
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(ycfg, "emg")) {
      $("emg_select").value = (ycfg.emg && allChs.indexOf(ycfg.emg) >= 0) ? ycfg.emg : "";
      changed = true;
    }
    if (typeof ycfg.thresh === "number" && !isNaN(ycfg.thresh)) {
      var thr = Math.max(30, Math.min(99, Math.round(ycfg.thresh)));
      $("confidence_slider").value = String(thr);
      $("confidence_val").textContent = thr + "%";
      syncConfidenceSliderTrack();
      changed = true;
    }
    return changed;
  }

  function syncResumeSelectedUI(applyChannels) {
    var sel = $("resume_saved_select");
    var metaEl = $("resume_saved_meta");
    var restoreBtn = $("resume_restore_cfg_btn");
    var selId = sel ? String(sel.value || "") : "";
    state.selectedSavedId = selId;

    var item = null;
    for (var i = 0; i < state.savedScorings.length; i++) {
      if (state.savedScorings[i].id === selId) {
        item = state.savedScorings[i];
        break;
      }
    }

    if (!item) {
      if (metaEl) metaEl.textContent = state.savedScorings.length ? "Using external file below." : "";
      if (restoreBtn) restoreBtn.classList.add("hidden");
      return;
    }

    var isAutoMode = item.scoring_mode === "auto";
    if ($("resume_mode_yasa")) $("resume_mode_yasa").checked = isAutoMode;
    if ($("resume_mode_manual")) $("resume_mode_manual").checked = !isAutoMode;

    var parts = [];
    if (item.location) parts.push(item.location);
    if (item.scoring_mode) parts.push("mode: " + item.scoring_mode);
    if (typeof item.n_scored === "number" && typeof item.n_epochs === "number" && item.n_epochs > 0) {
      parts.push(item.n_scored + "/" + item.n_epochs + " scored");
    }
    if (typeof item.n_edits === "number" && item.n_edits > 0) {
      parts.push(item.n_edits + " edits");
    }

    var hasYasaCfg = Boolean(item.yasa_config && Array.isArray(item.yasa_config.active_eegs) && item.yasa_config.active_eegs.length);
    if (hasYasaCfg && applyChannels) {
      if (applyYasaConfigFromSidecar(item.yasa_config)) {
        parts.push("YASA channels restored");
      }
      if (restoreBtn) restoreBtn.classList.add("hidden");
    } else if (hasYasaCfg && restoreBtn) {
      restoreBtn.classList.remove("hidden");
    } else if (restoreBtn) {
      restoreBtn.classList.add("hidden");
    }

    if (metaEl) metaEl.textContent = parts.join(" · ");
  }

  function renderSavedScorings(list) {
    state.savedScorings = Array.isArray(list) ? list.slice() : [];
    state.resumeFile = null;
    if ($("resume_file_input")) $("resume_file_input").value = "";
    if ($("resume_file_name")) {
      $("resume_file_name").textContent = RESUME_DROP_HINT;
      $("resume_file_name").title = "";
    }

    var wrap = $("resume_detected_wrap");
    var sel = $("resume_saved_select");
    if (!wrap || !sel) return;

    if (!state.savedScorings.length) {
      wrap.classList.add("hidden");
      sel.innerHTML = "";
      state.selectedSavedId = "";
      if ($("resume_saved_meta")) $("resume_saved_meta").textContent = "";
      if ($("resume_restore_cfg_btn")) $("resume_restore_cfg_btn").classList.add("hidden");
      if ($("resume_mode_manual")) $("resume_mode_manual").checked = true;
      return;
    }

    wrap.classList.remove("hidden");
    sel.innerHTML = "";
    var optNone = document.createElement("option");
    optNone.value = "";
    optNone.textContent = "(None — browse or drop external file)";
    sel.appendChild(optNone);

    state.savedScorings.forEach(function (item) {
      var opt = document.createElement("option");
      opt.value = item.id;
      var bits = [item.filename];
      if (item.scoring_mode) bits.push(item.scoring_mode);
      if (item.mtime_label) bits.push(item.mtime_label);
      opt.textContent = bits.join(" · ");
      sel.appendChild(opt);
    });

    sel.value = state.savedScorings[0].id;
    syncResumeSelectedUI(false);
  }

  function setExternalResumeFile(file) {
    state.resumeFile = file || null;
    var nameEl = $("resume_file_name");
    if (nameEl) {
      nameEl.textContent = file ? file.name : RESUME_DROP_HINT;
      nameEl.title = file ? file.name : "";
    }
    if (!file) return;

    if ($("resume_saved_select")) $("resume_saved_select").value = "";
    state.selectedSavedId = "";
    if ($("resume_restore_cfg_btn")) $("resume_restore_cfg_btn").classList.add("hidden");
    if ($("resume_saved_meta")) {
      $("resume_saved_meta").textContent = state.savedScorings.length ? "Using external file below." : "";
    }

    if (/\.json$/i.test(file.name) && typeof FileReader !== "undefined") {
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var parsed = JSON.parse(String(reader.result || "{}"));
          if (parsed && typeof parsed === "object") {
            var isAuto = parsed.scoring_mode === "auto";
            if ($("resume_mode_yasa")) $("resume_mode_yasa").checked = isAuto;
            if ($("resume_mode_manual")) $("resume_mode_manual").checked = !isAuto;
            if (parsed.yasa_config) applyYasaConfigFromSidecar(parsed.yasa_config);
          }
        } catch (e) {}
      };
      reader.readAsText(file);
    } else {
      if ($("resume_mode_manual")) $("resume_mode_manual").checked = true;
    }
  }

  function selectRecording(recKey) {
    if (!recKey) return;
    apiJson("/api/recording/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recording_key: recKey })
    })
      .then(renderRecordingMeta)
      .catch(function (err) {
        $("recording_meta_card").classList.add("hidden");
        $("session_err_callout").textContent = "⚠️ Session Error: " + err.message;
        $("session_err_callout").classList.remove("hidden");
      });
  }

  function scanDirectories() {
    var dataDir = $("data_dir_input").value.trim();
    var outputDir = $("output_dir_input").value.trim();
    var callout = $("scan_callout");
    callout.className = "onera-callout is-info";
    callout.textContent = "Scanning directory...";
    apiJson("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data_dir: dataDir, output_dir: outputDir })
    })
      .then(function (res) {
        var recs = res.recordings || [];
        if (res.warning) {
          callout.className = "onera-callout is-warn";
          callout.textContent = "⚠️ " + res.warning;
          $("recording_selector_row").classList.add("hidden");
          $("recording_meta_card").classList.add("hidden");
          $("config_section").classList.add("hidden");
          return;
        }
        callout.className = "onera-callout is-info";
        callout.innerHTML = "Found <strong>" + res.count + "</strong> recording(s).";
        $("recording_selector_row").classList.remove("hidden");
        recCombo.setOptions(recs, recs[0] || "");
        if (recs.length) selectRecording(recs[0]);
      })
      .catch(function (err) {
        callout.className = "onera-callout is-danger";
        callout.textContent = "❌ " + err.message;
      });
  }

  function stripScoringExt(name) {
    var s = String(name || "").trim();
    if (/\.onera\.json$/i.test(s)) return s.slice(0, -11);
    return s.replace(/\.[^.]+$/, "");
  }

  function inferScorerLabels(name1, name2) {
    var s1 = stripScoringExt(name1);
    var s2 = stripScoringExt(name2);
    if (!s1 || !s2 || s1 === s2) return ["Scorer 1", "Scorer 2"];

    // Trim shared prefix/suffix only along delimiter boundaries so words like RaterA/RaterB stay intact.
    var maxP = Math.min(s1.length, s2.length);
    var pLen = 0;
    while (pLen < maxP && s1[pLen] === s2[pLen]) pLen++;
    if (pLen > 0 && pLen < maxP && !/[_\-.\s]/.test(s1[pLen - 1])) {
      var sepPre = Math.max(s1.lastIndexOf("_", pLen - 1), s1.lastIndexOf("-", pLen - 1), s1.lastIndexOf(".", pLen - 1), s1.lastIndexOf(" ", pLen - 1));
      pLen = sepPre >= 0 ? (sepPre + 1) : 0;
    }

    var r1 = s1.slice(pLen);
    var r2 = s2.slice(pLen);
    var maxS = Math.min(r1.length, r2.length);
    var sLen = 0;
    while (sLen < maxS && r1[r1.length - 1 - sLen] === r2[r2.length - 1 - sLen]) sLen++;
    if (sLen > 0 && sLen < maxS && !/[_\-.\s]/.test(r1[r1.length - sLen])) {
      var tail1 = r1.slice(r1.length - sLen);
      var sepSuf = tail1.search(/[_\-.\s]/);
      sLen = sepSuf >= 0 ? (tail1.length - sepSuf) : 0;
    }

    var lbl1 = (sLen > 0 ? r1.slice(0, -sLen) : r1).replace(/^[_\-.\s]+|[_\-.\s]+$/g, "").slice(0, 24);
    var lbl2 = (sLen > 0 ? r2.slice(0, -sLen) : r2).replace(/^[_\-.\s]+|[_\-.\s]+$/g, "").slice(0, 24);
    return [lbl1 || "Scorer 1", lbl2 || "Scorer 2"];
  }

  function hasSelectedConsensusFiles() {
    var s1 = $("cons_s1_file_input");
    var s2 = $("cons_s2_file_input");
    var f1 = s1 && s1.files && s1.files.length > 0;
    var f2 = s2 && s2.files && s2.files.length > 0;
    return Boolean(f1 || f2);
  }

  function setConsensusExpanded(expanded) {
    var card = $("consensus_mode_card");
    var btn = $("consensus_toggle_btn");
    var body = $("consensus_card_body");
    if (!card || !btn || !body) return;
    var open = Boolean(expanded);
    card.classList.toggle("is-collapsed", !open);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    body.setAttribute("aria-hidden", open ? "false" : "true");
    if (open) {
      body.removeAttribute("inert");
    } else {
      body.setAttribute("inert", "");
    }
  }

  function syncConsensusLabelsFromFiles() {
    var f1 = $("cons_s1_file_input").files && $("cons_s1_file_input").files[0];
    var f2 = $("cons_s2_file_input").files && $("cons_s2_file_input").files[0];
    var inferred = (f1 && f2) ? inferScorerLabels(f1.name, f2.name) : ["Scorer 1", "Scorer 2"];
    var in1 = $("cons_s1_label_input");
    var in2 = $("cons_s2_label_input");
    if (in1 && in1.dataset.userEdited !== "1") in1.value = (f1 && f2 && inferred[0] !== "Scorer 1") ? inferred[0] : "";
    if (in2 && in2.dataset.userEdited !== "1") in2.value = (f1 && f2 && inferred[1] !== "Scorer 2") ? inferred[1] : "";
  }

  var _CLIENT_STAGE_ALIASES = {
    W: "W", WAKE: "W", "0": "W",
    N1: "N1", S1: "N1", "1": "N1",
    N2: "N2", S2: "N2", "2": "N2",
    N3: "N3", S3: "N3", "3": "N3",
    S4: "S4", "4": "S4",
    REM: "REM", R: "REM", "5": "REM",
    ART: "ART", MT: "ART", MOVEMENT: "ART", "MOVEMENT TIME": "ART", "8": "ART",
    "?": "UNS", UNS: "UNS", UNSCORED: "UNS", "-1": "UNS"
  };

  function _parseClientStageToken(rawTok) {
    var s = String(rawTok == null ? "" : rawTok).trim();
    s = s.replace(/^Sleep\s*stage\s*[:\s]+/i, "").trim();
    s = s.replace(/\s*\+\s*MA\s*$/i, "").trim();
    if (!s) return null;
    return _CLIENT_STAGE_ALIASES[s.toUpperCase()] || null;
  }

  function truncateFilenameMiddle(name, maxLen) {
    var s = String(name || "");
    var limit = maxLen || 24;
    if (s.length <= limit) return s;
    var dotIdx = s.lastIndexOf(".");
    var extLen = dotIdx > 0 ? (s.length - dotIdx) : 0;
    var tailLen = Math.min(10, Math.max(6, extLen + 2));
    var headLen = Math.max(5, limit - tailLen - 3);
    if (headLen + tailLen + 3 >= s.length) return s;
    return s.slice(0, headLen) + "..." + s.slice(s.length - tailLen);
  }

  function countScoringFileEpochs(filename, rawText) {
    var text = String(rawText || "").replace(/^\ufeff/, "");
    var fnLow = String(filename || "").toLowerCase();
    if (/\.json$/i.test(fnLow)) {
      var parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.n_epochs === "number") return parsed.n_epochs;
        if (Array.isArray(parsed.final_stages)) return parsed.final_stages.length;
      }
      return 0;
    }

    var lines = text.split(/\r?\n/);
    var firstNonEmpty = "";
    for (var fi = 0; fi < lines.length; fi++) {
      var tr = lines[fi].trim();
      if (tr) { firstNonEmpty = tr; break; }
    }
    var firstLow = firstNonEmpty.toLowerCase();
    var textLow = text.toLowerCase();

    var isBidsTsv = /\.tsv$/i.test(fnLow) || (firstNonEmpty.indexOf("\t") >= 0 && firstLow.indexOf("onset") >= 0 && (firstLow.indexOf("trial_type") >= 0 || firstLow.indexOf("description") >= 0));
    var isCsv = !isBidsTsv && (/\.csv$/i.test(fnLow) || (firstNonEmpty.indexOf(",") >= 0 && ((firstLow.indexOf("epoch") >= 0 && firstLow.indexOf("stage") >= 0) || (firstLow.indexOf("onset") >= 0 && firstLow.indexOf("description") >= 0))));
    var isMarkers = !isBidsTsv && !isCsv && (/\.(markers|vmrk)$/i.test(fnLow) || textLow.indexOf("sleep stage") >= 0 || textLow.indexOf("[marker infos]") >= 0 || textLow.indexOf("type, description") >= 0);

    var count = 0;
    if (isBidsTsv) {
      var hdrT = firstNonEmpty.split("\t").map(function (c) { return c.trim().toLowerCase(); });
      var stIdxT = hdrT.indexOf("trial_type");
      if (stIdxT < 0) stIdxT = hdrT.indexOf("description");
      if (stIdxT < 0) stIdxT = hdrT.indexOf("stage");
      var statIdxT = hdrT.indexOf("status");
      if (stIdxT < 0) return 0;
      var startedT = false;
      for (var ti = 0; ti < lines.length; ti++) {
        var lnT = lines[ti];
        if (!lnT.trim()) continue;
        if (!startedT) { startedT = true; continue; }
        var colsT = lnT.split("\t");
        if (statIdxT >= 0 && String(colsT[statIdxT] || "").trim().toLowerCase() === "event") continue;
        if (_parseClientStageToken(colsT[stIdxT])) count++;
      }
      return count;
    }

    if (isCsv) {
      var parseCsvLine = function (line) {
        var res = [], cur = "", inQ = false;
        for (var ci = 0; ci < line.length; ci++) {
          var ch = line[ci];
          if (ch === '"') { inQ = !inQ; }
          else if (ch === "," && !inQ) { res.push(cur); cur = ""; }
          else { cur += ch; }
        }
        res.push(cur);
        return res;
      };
      var hdrC = parseCsvLine(firstNonEmpty).map(function (c) { return c.trim().toLowerCase(); });
      var stIdxC = hdrC.indexOf("stage");
      if (stIdxC < 0) stIdxC = hdrC.indexOf("stage_int");
      if (stIdxC < 0) stIdxC = hdrC.indexOf("description");
      if (stIdxC < 0) stIdxC = hdrC.indexOf("trial_type");
      if (stIdxC < 0) return 0;
      var startedC = false;
      for (var ci2 = 0; ci2 < lines.length; ci2++) {
        var lnC = lines[ci2];
        if (!lnC.trim()) continue;
        if (!startedC) { startedC = true; continue; }
        var colsC = parseCsvLine(lnC);
        if (_parseClientStageToken(colsC[stIdxC])) count++;
      }
      return count;
    }

    if (isMarkers) {
      for (var mi = 0; mi < lines.length; mi++) {
        var lsM = lines[mi].trim();
        if (!lsM || lsM.charAt(0) === ";" || lsM.charAt(0) === "[") continue;
        if (/^(Sampling rate|Brain Vision|DataFile|MarkerFile|Codepage|Type)/i.test(lsM)) continue;
        lsM = lsM.replace(/^Mk\d+=/i, "");
        var partsM = lsM.split(",");
        if (partsM.length >= 4 && /sleep stage/i.test(partsM[0])) count++;
      }
      return count;
    }

    for (var xi = 0; xi < lines.length; xi++) {
      var lsX = lines[xi].trim();
      if (!lsX || lsX.charAt(0) === "#" || lsX.charAt(0) === ";" || lsX.indexOf("//") === 0) continue;
      var toksX = lsX.split(/[\t,\s]+/);
      if (toksX.length && _parseClientStageToken(toksX[0])) count++;
    }
    return count;
  }

  function renderConsensusFileSlot(slotNum, file, meta) {
    var prefix = slotNum === 1 ? "cons_s1_" : "cons_s2_";
    var btnEl = $(prefix + "file_btn");
    var btnChk = $(prefix + "btn_check");
    var pillEl = $(prefix + "file_pill");
    var iconEl = $(prefix + "file_icon");
    var nameEl = $(prefix + "file_name");
    var epEl = $(prefix + "file_ep");
    if (!pillEl || !nameEl) return;

    if (!file) {
      if (btnEl) btnEl.classList.remove("is-loaded");
      if (btnChk) btnChk.classList.add("hidden");
      pillEl.classList.remove("is-loaded");
      pillEl.title = "No file selected";
      if (iconEl) iconEl.classList.add("hidden");
      nameEl.textContent = "No file selected";
      if (epEl) {
        epEl.textContent = "";
        epEl.classList.add("hidden");
      }
      return;
    }

    var hasEp = Boolean(meta && typeof meta.epochs === "number" && !meta.error);
    if (btnEl) btnEl.classList.add("is-loaded");
    if (btnChk) btnChk.classList.remove("hidden");
    pillEl.classList.add("is-loaded");
    if (iconEl) iconEl.classList.remove("hidden");
    nameEl.textContent = truncateFilenameMiddle(file.name, 22);
    if (epEl) {
      if (hasEp) {
        epEl.textContent = "\u00b7 " + meta.epochs.toLocaleString() + " ep";
        epEl.classList.remove("hidden");
      } else {
        epEl.textContent = "";
        epEl.classList.add("hidden");
      }
    }
    pillEl.title = file.name + (hasEp ? (" (" + meta.epochs.toLocaleString() + " epochs)") : "");
  }

  function updateConsensusFilesUI() {
    var s1In = $("cons_s1_file_input");
    var s2In = $("cons_s2_file_input");
    var f1 = s1In && s1In.files && s1In.files[0];
    var f2 = s2In && s2In.files && s2In.files[0];
    var m1 = f1 ? state.consFileMeta.s1 : null;
    var m2 = f2 ? state.consFileMeta.s2 : null;

    renderConsensusFileSlot(1, f1 || null, m1);
    renderConsensusFileSlot(2, f2 || null, m2);

    var runBtn = $("run_consensus_btn");
    if (runBtn) {
      runBtn.classList.toggle("btn-sage", Boolean(f1 && f2));
    }

    var noteEl = $("cons_validation_note");
    if (!noteEl) return;
    var msgs = [];
    var isErr = false;

    if (f1 && m1 && (m1.error || m1.epochs === 0)) {
      isErr = true;
      msgs.push("Scorer 1 file (\u201c" + f1.name + "\u201d) has no readable sleep stage epochs.");
    }
    if (f2 && m2 && (m2.error || m2.epochs === 0)) {
      isErr = true;
      msgs.push("Scorer 2 file (\u201c" + f2.name + "\u201d) has no readable sleep stage epochs.");
    }
    if (!isErr && f1 && f2 && m1 && m2 && typeof m1.epochs === "number" && typeof m2.epochs === "number" && m1.epochs !== m2.epochs) {
      var recHint = (state.recMeta && typeof state.recMeta.n_epochs_est === "number")
        ? (" \u00b7 Recording has " + state.recMeta.n_epochs_est.toLocaleString() + " epochs.")
        : "";
      msgs.push(
        "Epoch count mismatch: Scorer 1 has " + m1.epochs.toLocaleString() +
        " epochs vs Scorer 2 has " + m2.epochs.toLocaleString() + " epochs" + recHint
      );
    }

    if (msgs.length) {
      noteEl.textContent = msgs.join(" ");
      noteEl.className = "cons-validation-note " + (isErr ? "is-danger" : "is-warn");
    } else {
      noteEl.textContent = "";
      noteEl.className = "cons-validation-note hidden";
    }
  }

  function handleConsensusFileChange(slotNum) {
    var key = slotNum === 1 ? "s1" : "s2";
    var inputEl = $(slotNum === 1 ? "cons_s1_file_input" : "cons_s2_file_input");
    var file = inputEl && inputEl.files && inputEl.files[0];
    var seq = ++state.consReadSeq[key];

    if (!file) {
      state.consFileMeta[key] = null;
      syncConsensusLabelsFromFiles();
      updateConsensusFilesUI();
      return;
    }

    state.consFileMeta[key] = { name: file.name, epochs: null, error: false };
    syncConsensusLabelsFromFiles();
    updateConsensusFilesUI();
    if (hasSelectedConsensusFiles()) setConsensusExpanded(true);

    if (typeof FileReader !== "undefined") {
      var reader = new FileReader();
      reader.onload = function () {
        if (state.consReadSeq[key] !== seq) return;
        try {
          var nEp = countScoringFileEpochs(file.name, String(reader.result || ""));
          state.consFileMeta[key] = { name: file.name, epochs: nEp, error: false };
        } catch (err) {
          state.consFileMeta[key] = { name: file.name, epochs: null, error: true };
        }
        updateConsensusFilesUI();
      };
      reader.onerror = function () {
        if (state.consReadSeq[key] !== seq) return;
        state.consFileMeta[key] = { name: file.name, epochs: null, error: true };
        updateConsensusFilesUI();
      };
      reader.readAsText(file);
    }
  }

  function scrollToProgressBar() {
    requestAnimationFrame(function () {
      var el = $("progress_section");
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }

  function startScoring(mode) {
    if (!state.recMeta) return;
    if (state.progressES) {
      try { state.progressES.close(); } catch (e) {}
      state.progressES = null;
    }

    if (mode === "resume") {
      var hasExtResume = Boolean(state.resumeFile);
      var hasDiscResume = Boolean(state.selectedSavedId);
      if (!hasExtResume && !hasDiscResume) {
        $("progress_section").classList.remove("hidden");
        $("progress_card").classList.add("hidden");
        $("scoring_error_callout").textContent = "❌ Please select a detected session or browse/drop a scoring file before starting Resume / Edit Scoring.";
        $("scoring_error_callout").classList.remove("hidden");
        scrollToProgressBar();
        return;
      }
    } else if (mode === "consensus") {
      setConsensusExpanded(true);
      var c1 = $("cons_s1_file_input").files && $("cons_s1_file_input").files[0];
      var c2 = $("cons_s2_file_input").files && $("cons_s2_file_input").files[0];
      if (!c1 || !c2) {
        $("progress_section").classList.remove("hidden");
        $("progress_card").classList.add("hidden");
        $("scoring_error_callout").textContent = "❌ Please select both Scorer 1 and Scorer 2 scoring files before starting Consensus Mode.";
        $("scoring_error_callout").classList.remove("hidden");
        scrollToProgressBar();
        return;
      }
    }

    var withYasa = $("cons_with_yasa_chk").checked;
    var cfg = {
      mode: mode,
      fs: Number($("fs_input").value) || state.recMeta.sfreq_detected || 500,
      lightsoff: $("lightsoff_select").value,
      ignore_pairs: state.ignorePairs.slice(),
      refs: refMs.getValues(),
      primary_eeg: $("primary_eeg_select").value,
      eog: $("eog_select").value,
      emg: $("emg_select").value,
      visual_chs: visualMs.getValues(),
      multi_electrode: $("multi_electrode_chk").checked,
      electrode_preset: $("preset_select").value,
      custom_eegs: customEegMs.getValues(),
      confidence_thresh: Number($("confidence_slider").value) || 60,
      exclude_forced_wake: $("exclude_forced_wake_chk").checked,
      manual_chs: visualMs.getValues(),
      resume_with_yasa: Boolean($("resume_mode_yasa") && $("resume_mode_yasa").checked),
      resume_session_id: (mode === "resume" && !state.resumeFile && state.selectedSavedId) ? state.selectedSavedId : "",
      scorer1_label: ($("cons_s1_label_input").value || "").trim() || "Scorer 1",
      scorer2_label: ($("cons_s2_label_input").value || "").trim() || "Scorer 2",
      flag_ma_diffs: $("cons_flag_ma_chk").checked,
      consensus_with_yasa: withYasa,
      auto_resolve_yasa: withYasa && $("cons_auto_resolve_chk").checked
    };

    var fd = new FormData();
    fd.append("config", JSON.stringify(cfg));
    if (mode === "resume") {
      if (state.resumeFile) fd.append("resume_file", state.resumeFile);
    } else if (mode === "consensus") {
      var s1Files = $("cons_s1_file_input").files;
      var s2Files = $("cons_s2_file_input").files;
      if (s1Files && s1Files[0]) fd.append("scorer1_file", s1Files[0]);
      if (s2Files && s2Files[0]) fd.append("scorer2_file", s2Files[0]);
    }

    $("workspace_section").classList.add("hidden");
    $("export_section").classList.add("hidden");
    $("progress_section").classList.remove("hidden");
    $("progress_card").classList.remove("hidden");
    $("scoring_error_callout").classList.add("hidden");
    $("progress_title").textContent = "Starting...";
    $("progress_pct").textContent = "0%";
    $("progress_fill").style.width = "0%";
    $("progress_subtitle").textContent = "Submitting request...";
    scrollToProgressBar();

    fetch("/api/score/start", { method: "POST", body: fd })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          if (!res.ok) throw new Error(d.detail || ("Error " + res.status));
          return d;
        });
      })
      .then(function (data) {
        var jobId = data.job_id;
        var es = new EventSource("/api/score/progress/" + encodeURIComponent(jobId));
        state.progressES = es;

        function handleJobUpdate(job) {
          if (!job) return;
          if (job.title) $("progress_title").textContent = job.title;
          if (typeof job.pct === "number") {
            $("progress_pct").textContent = job.pct + "%";
            $("progress_fill").style.width = job.pct + "%";
          }
          if (job.subtitle) $("progress_subtitle").textContent = job.subtitle;
          if (job.status === "done") {
            es.close();
            state.progressES = null;
            apiJson("/api/session").then(function (sess) {
              $("progress_card").classList.add("hidden");
              $("progress_section").classList.add("hidden");
              applySession(sess);
            });
          } else if (job.status === "error") {
            es.close();
            state.progressES = null;
            $("progress_card").classList.add("hidden");
            $("scoring_error_callout").textContent = "❌ Scoring Error: " + (job.error || "Unknown error");
            $("scoring_error_callout").classList.remove("hidden");
          }
        }

        es.onmessage = function (ev) {
          try { handleJobUpdate(JSON.parse(ev.data)); } catch (e) {}
        };
        es.onerror = function () {
          es.close();
          state.progressES = null;
          apiJson("/api/score/status/" + encodeURIComponent(jobId))
            .then(handleJobUpdate)
            .catch(function (err) {
              $("progress_card").classList.add("hidden");
              $("scoring_error_callout").textContent = "❌ Scoring Error: " + err.message;
              $("scoring_error_callout").classList.remove("hidden");
            });
        };
      })
      .catch(function (err) {
        $("progress_card").classList.add("hidden");
        $("scoring_error_callout").textContent = "❌ Scoring Error: " + err.message;
        $("scoring_error_callout").classList.remove("hidden");
      });
  }

  function computeHypnoDerived() {
    var sess = state.session;
    var nEp = sess.n_ep;
    var isManual = sess.is_manual_mode;
    var ep = sess.epochs;
    var finals = ep.final_stage;
    var flagged = ep.is_flagged;
    var edited = ep.is_manual_edit;
    var hasMa = ep.has_ma || [];
    var hovers = ep.hover_text;
    var ovSrcs = ep.override_source;
    var baseStats = ep.base_status;

    var firstScoredY = 4.0;
    for (var fi = 0; fi < nEp; fi++) {
      if (finals[fi] in STAGE_Y_MAP) { firstScoredY = STAGE_Y_MAP[finals[fi]]; break; }
    }
    var lastScoredY = null;
    var stageY = new Array(nEp);
    var artIdx = [];
    var maIdx = [];
    var isArtArr = new Uint8Array(nEp);

    for (var i = 0; i < nEp; i++) {
      if (hasMa[i]) maIdx.push(i);
      var st = finals[i];
      var yv;
      if (st in STAGE_Y_MAP) {
        yv = STAGE_Y_MAP[st];
        lastScoredY = yv;
      } else if (st === "ART") {
        // Inherit neighboring sleep stage Y so ART spans keep the trace continuous while drawing in coral.
        yv = lastScoredY !== null ? lastScoredY : firstScoredY;
        artIdx.push(i);
        isArtArr[i] = 1;
      } else if (st === "UNS") {
        // Place Manual unscored epochs on a dedicated row below N3 (-0.65).
        yv = isManual ? -0.65 : 4.0;
      } else {
        yv = 4.0;
      }
      stageY[i] = yv;
    }

    var isCons = Boolean(sess.is_consensus_mode && sess.consensus);
    var s2StageY = null;
    var s2DiffMask = null;
    var resolvedSet = null;
    if (isCons) {
      var s2Arr = sess.consensus.scorer2_stage || [];
      var resolvedArr = (sess.consensus.counts && sess.consensus.counts.resolved_indices) || [];
      resolvedSet = new Set(resolvedArr);
      s2StageY = new Array(nEp);
      s2DiffMask = new Uint8Array(nEp);
      for (var si2 = 0; si2 < nEp; si2++) {
        var s2St = s2Arr[si2];
        if (s2St && s2St !== finals[si2] && (s2St in STAGE_Y_MAP)) {
          s2StageY[si2] = STAGE_Y_MAP[s2St];
          s2DiffMask[si2] = 1;
        } else {
          s2StageY[si2] = -1;
        }
      }
    }

    var selSet = new Set(state.selectedEps);
    var visIdx = [];
    var visKind = [];
    var visR = [];
    var visHover = [];
    var lblIdx = [];
    var lblEd = [];

    for (var j = 0; j < nEp; j++) {
      var isMa = Boolean(hasMa[j]);
      var visible = isManual || state.showAll || flagged[j] || edited[j] || isArtArr[j] || isMa;
      if (!visible) continue;
      visIdx.push(j);
      visHover.push(hovers[j]);
      var isSel = selSet.has(j);
      var isEd = Boolean(edited[j]);
      var isFl = Boolean(flagged[j]);
      var isA = Boolean(isArtArr[j]);
      var isRes = isCons ? Boolean(isEd || (resolvedSet && resolvedSet.has(j))) : isEd;

      if (isManual) {
        if (isA) {
          visKind.push("art"); visR.push(isSel ? 5.0 : 4.2);
        } else if (isEd) {
          visKind.push("edit"); visR.push(isSel ? 5.0 : 4.0);
        } else if (isSel) {
          visKind.push("sel"); visR.push(5.0);
        } else if (baseStats[j] === "Imported") {
          visKind.push("imp"); visR.push(3.8);
        } else if (ovSrcs[j]) {
          visKind.push("wake"); visR.push(3.8);
        } else {
          visKind.push("uns"); visR.push(3.0);
        }
      } else {
        if (isA) {
          visKind.push("art"); visR.push(isSel ? 5.0 : 4.2);
        } else {
          if (isCons ? (isEd || (isFl && isRes)) : isEd) visKind.push("edit");
          else if (isFl) visKind.push("flag");
          else if (isSel) visKind.push("sel");
          else if (!state.showAll && isMa) visKind.push("ma_only");
          else visKind.push("norm");
          visR.push(isSel ? 5.0 : ((isFl || isEd) ? 4.0 : (isMa && !state.showAll ? 3.5 : 3.2)));
        }
        // lblEd encoding: 0=flagged, 1=edited/resolved, 2=ART
        if (isEd || isFl || isA) {
          lblIdx.push(j);
          lblEd.push(isA ? 2 : ((isCons ? isRes : isEd) ? 1 : 0));
        }
      }
    }

    return {
      stageY: stageY,
      s2StageY: s2StageY,
      s2DiffMask: s2DiffMask,
      artIdx: artIdx,
      maIdx: maIdx,
      visIdx: visIdx,
      visKind: visKind,
      visR: visR,
      visHover: visHover,
      lblIdx: lblIdx,
      lblEd: lblEd,
      hasS4: Boolean(sess.has_s4)
    };
  }

  function pillHtml(label, value, bg, border, fg, bold, extraCls) {
    var fw = bold ? "700" : "600";
    var cls = ("onera-sum-pill " + (extraCls || "")).trim();
    return (
      "<span class='" + cls + "' style='background:" + (bg || "var(--onera-surface)") +
      ";color:" + (fg || "var(--onera-fg)") + ";border-color:" + (border || "var(--onera-border)") + ";'>" +
      "<span class='onera-sum-pill-lbl'>" + escHtml(label) + "</span>" +
      "<strong style='font-weight:" + fw + ";'>" + escHtml(value) + "</strong></span>"
    );
  }

  function buildSummaryRowsHtml() {
    var sess = state.session;
    var ep = sess.epochs;
    var idx = state.activeEp;
    var nEp = sess.n_ep;
    var isManual = sess.is_manual_mode;
    var epNum = idx + 1;

    var inspectPill = pillHtml(
      "Inspecting:",
      "Ep #" + epNum + " (" + ep.time_start[idx] + "–" + ep.time_end[idx] + ")",
      "var(--onera-surface)", "var(--onera-border)", "var(--onera-fg)", true
    );
    var multiSelPill = "";
    if (state.selectedEps.length > 1) {
      var sSorted = state.selectedEps.slice().sort(function (a, b) { return a - b; });
      multiSelPill = pillHtml(
        "Selected:",
        sSorted.length + " Epochs (Ep #" + (sSorted[0] + 1) + "–#" + (sSorted[sSorted.length - 1] + 1) + ") — Click a stage button above to apply to all",
        "var(--onera-sky-bg)", "var(--onera-sky-border)", "var(--onera-sky-fg)", true
      );
    }

    var rf = sess.resumed_from;
    var resumePills = "";
    if (rf) {
      var resLbl = (rf.sidecar_used && rf.format !== ".onera.json") ? (rf.filename + " (+ session state)") : rf.filename;
      resumePills += pillHtml("Resumed:", resLbl, "var(--onera-sky-bg)", "var(--onera-sky-border)", "var(--onera-sky-fg)", false);
      if (rf.warning) {
        resumePills += pillHtml("Import Note:", rf.warning, "var(--onera-surface)", "var(--onera-border)", "var(--onera-fg)", false);
      }
    }

    var maSuffix = ep.has_ma[idx] ? " +MA" : "";
    var row1 = "", row2 = "";

    if (isManual) {
      var nUns = 0;
      for (var i = 0; i < nEp; i++) { if (ep.final_stage[i] === "UNS") nUns++; }
      var nScored = nEp - nUns;
      var pctSc = nEp > 0 ? (100.0 * nScored / nEp) : 0.0;
      var visChs = waveView ? waveView.getVisibleChannelNames() : sess.display_chs;
      row1 =
        pillHtml("Recording:", sess.recording_label, null, null, null, false, "onera-fs-hide-pill") +
        pillHtml("Mode:", "Manual", null, null, null, false) +
        pillHtml("Scored:", nScored + " / " + nEp + " (" + pctSc.toFixed(1) + "%)", nUns === 0 ? "var(--onera-sage-bg)" : null, nUns === 0 ? "var(--onera-sage-border)" : null, nUns === 0 ? "var(--onera-sage-fg)" : null, false) +
        pillHtml("Remaining Unscored:", String(nUns), nUns === 0 ? "var(--onera-sage-bg)" : null, nUns === 0 ? "var(--onera-sage-border)" : null, nUns === 0 ? "var(--onera-sage-fg)" : null, false) +
        pillHtml("Channels:", visChs.join(", "), null, null, null, false, "onera-fs-hide-pill") +
        resumePills;

      var stagePill = "";
      var isArtM = ep.final_stage[idx] === "ART";
      if (isArtM) {
        stagePill = pillHtml("Stage:", "ART" + maSuffix + (ep.is_manual_edit[idx] ? " (Edited)" : ""), "var(--onera-coral-bg)", "var(--onera-coral-border)", "var(--onera-coral-fg)", false);
      } else if (ep.is_manual_edit[idx]) {
        var stVal = (ep.auto_stage[idx] !== "UNS" && ep.auto_stage[idx] !== ep.final_stage[idx])
          ? ("Override: " + ep.auto_stage[idx] + " → Manual: " + ep.final_stage[idx] + maSuffix)
          : (ep.final_stage[idx] + maSuffix + " (Edited)");
        stagePill = pillHtml("Stage:", stVal, "var(--onera-sky-bg)", "var(--onera-sky-border)", "var(--onera-sky-fg)", false);
      } else if (ep.final_stage[idx] !== "UNS" && ep.base_status[idx] === "Imported") {
        stagePill = pillHtml("Stage:", ep.final_stage[idx] + maSuffix + " (Imported)");
      } else if (ep.override_source[idx]) {
        stagePill = pillHtml("Stage:", ep.final_stage[idx] + maSuffix + " (Wake Override)");
      } else {
        stagePill = pillHtml("Stage:", "Unscored (UNS)" + maSuffix);
      }

      var epEvs = (sess.epoch_events && sess.epoch_events[String(idx)]) || [];
      var markersPill = epEvs.length
        ? pillHtml("Markers in Epoch:", epEvs.map(function (ev) { return ev[1] + " (" + Number(ev[0]).toFixed(1) + "s)"; }).join(", "))
        : "";
      row2 = inspectPill + multiSelPill + stagePill + markersPill;
    } else if (sess.is_consensus_mode && sess.consensus) {
      var cons = sess.consensus;
      var irr = cons.irr || {};
      var counts = cons.counts || {};
      var s1Lbl = cons.scorer1_label || "Scorer 1";
      var s2Lbl = cons.scorer2_label || "Scorer 2";
      var agrTxt = (irr.agree_pct !== null && irr.agree_pct !== undefined) ? (Number(irr.agree_pct).toFixed(1) + "%") : "n/a";
      var kapTxt = (irr.kappa !== null && irr.kappa !== undefined) ? Number(irr.kappa).toFixed(3) : "n/a";
      var nRes = Number(counts.n_resolved || 0);
      var nUnres = Number(counts.n_unresolved || 0);
      var nTotC = Number(counts.total_flagged || 0);
      var nTie = Number(cons.n_yasa_resolved || 0);
      var tiePill = cons.auto_resolve_yasa
        ? pillHtml("YASA Tie-Breaks:", String(nTie), nTie > 0 ? "var(--onera-sky-bg)" : null, nTie > 0 ? "var(--onera-sky-border)" : null, nTie > 0 ? "var(--onera-sky-fg)" : null, false)
        : "";

      row1 =
        pillHtml("Recording:", sess.recording_label, null, null, null, false, "onera-fs-hide-pill") +
        pillHtml("Mode:", sess.has_yasa ? "Consensus + YASA" : "Consensus") +
        pillHtml("Epochs:", nEp + " (" + formatHms(nEp * 30) + ")") +
        pillHtml("Agreement:", agrTxt) +
        pillHtml("Cohen's κ:", kapTxt) +
        pillHtml("Resolved:", nRes + " / " + nTotC, nRes > 0 ? "var(--onera-sky-bg)" : null, nRes > 0 ? "var(--onera-sky-border)" : null, nRes > 0 ? "var(--onera-sky-fg)" : null, false) +
        pillHtml("Unresolved:", String(nUnres), nUnres > 0 ? "var(--onera-coral-bg)" : "var(--onera-sage-bg)", nUnres > 0 ? "var(--onera-coral-border)" : "var(--onera-sage-border)", nUnres > 0 ? "var(--onera-coral-fg)" : "var(--onera-sage-fg)", true) +
        tiePill;

      var s1Disp = cons.scorer1_stage[idx] + (cons.scorer1_ma[idx] ? "+MA" : "");
      var s2Disp = cons.scorer2_stage[idx] + (cons.scorer2_ma[idx] ? "+MA" : "");
      var stDiff = Boolean(cons.stage_diff[idx]);
      var resolvedHere = (counts.resolved_indices || []).indexOf(idx) >= 0;
      var stTextC = ep.final_stage[idx] + maSuffix + (ep.is_manual_edit[idx] ? " (Resolved)" : (stDiff && !cons.yasa_resolved[idx] ? " (" + s1Lbl + " default)" : " (" + ep.status[idx] + ")"));
      var stStyle = ep.final_stage[idx] === "ART" || (stDiff && !cons.yasa_resolved[idx] && !ep.is_manual_edit[idx])
        ? ["var(--onera-coral-bg)", "var(--onera-coral-border)", "var(--onera-coral-fg)"]
        : (ep.is_manual_edit[idx] || resolvedHere
            ? ["var(--onera-sky-bg)", "var(--onera-sky-border)", "var(--onera-sky-fg)"]
            : [null, null, null]);

      var yasaPillC = "";
      if (sess.has_yasa && ep.raw_yasa_stage && ep.confidence_pct[idx] !== null) {
        yasaPillC = pillHtml("YASA:", ep.raw_yasa_stage[idx] + " (" + Number(ep.confidence_pct[idx]).toFixed(1) + "%)");
      }

      row2 =
        inspectPill + multiSelPill +
        pillHtml("Final Stage:", stTextC, stStyle[0], stStyle[1], stStyle[2], true) +
        pillHtml(s1Lbl + " vs " + s2Lbl + ":", s1Disp + " / " + s2Disp) +
        yasaPillC +
        pillHtml("Note:", ep.flag_reason[idx]);
    } else {
      var nFlagged = (sess.flagged_indices || []).length;
      var nEdited = 0;
      for (var k = 0; k < nEp; k++) {
        if (ep.is_manual_edit[k]) nEdited++;
      }
      var meanConf = state.sessionStats ? state.sessionStats.meanConf : 0;
      var meanAgr = state.sessionStats ? state.sessionStats.meanAgr : 0;
      var isMultiEeg = (sess.active_eegs || []).length > 1;
      row1 =
        pillHtml("Recording:", sess.recording_label, null, null, null, false, "onera-fs-hide-pill") +
        pillHtml("Epochs:", nEp + " (" + formatHms(nEp * 30) + ")") +
        pillHtml("EEG:", (sess.active_eegs || []).join(", "), null, null, null, false, "onera-fs-hide-pill") +
        pillHtml("Mean Conf:", meanConf.toFixed(1) + "%") +
        (isMultiEeg ? pillHtml("Agreement:", meanAgr.toFixed(1) + "%") : "") +
        pillHtml("Flagged (<" + Math.round(sess.thresh) + "%):", String(nFlagged), nFlagged > 0 ? "var(--onera-coral-bg)" : "var(--onera-sage-bg)", nFlagged > 0 ? "var(--onera-coral-border)" : "var(--onera-sage-border)", nFlagged > 0 ? "var(--onera-coral-fg)" : "var(--onera-sage-fg)") +
        pillHtml("Manual Edits:", String(nEdited), nEdited > 0 ? "var(--onera-sky-bg)" : null, nEdited > 0 ? "var(--onera-sky-border)" : null, nEdited > 0 ? "var(--onera-sky-fg)" : null) +
        resumePills;

      var epConf = Number(ep.confidence_pct[idx] || 0);
      var confLow = epConf < Number(sess.thresh);
      var stagePillA = "";
      if (ep.final_stage[idx] === "ART") {
        stagePillA = pillHtml("Stage:", "ART" + maSuffix + (ep.is_manual_edit[idx] ? " (Edited)" : ""), "var(--onera-coral-bg)", "var(--onera-coral-border)", "var(--onera-coral-fg)", false);
      } else if (ep.is_manual_edit[idx]) {
        var stText = ep.auto_stage[idx] !== ep.final_stage[idx]
          ? ("Auto: " + ep.auto_stage[idx] + " → Manual: " + ep.final_stage[idx] + maSuffix + " (Edited)")
          : (ep.final_stage[idx] + maSuffix + " (Edited)");
        stagePillA = pillHtml("Stage:", stText, "var(--onera-sky-bg)", "var(--onera-sky-border)", "var(--onera-sky-fg)", false);
      } else if (ep.override_source[idx]) {
        stagePillA = pillHtml("Stage:", ep.final_stage[idx] + maSuffix + " (Wake Override)");
      } else {
        stagePillA = pillHtml("Stage:", ep.final_stage[idx] + maSuffix + " (Auto)");
      }

      row2 =
        inspectPill + multiSelPill + stagePillA +
        pillHtml("Confidence:", epConf.toFixed(1) + "%", confLow ? "var(--onera-coral-bg)" : "var(--onera-sage-bg)", confLow ? "var(--onera-coral-border)" : "var(--onera-sage-border)", confLow ? "var(--onera-coral-fg)" : "var(--onera-sage-fg)") +
        pillHtml("Diagnostic:", ep.flag_reason[idx]);
    }
    return { row1: row1, row2: row2 };
  }

  function ensureProbBarNodes() {
    var container = $("prob_bars");
    if (!container) return null;
    if (state.probBarNodes && state.probBarNodes.length === PROB_DISPLAY_INDICES.length && container.children.length === PROB_DISPLAY_INDICES.length) {
      return state.probBarNodes;
    }
    container.innerHTML = "";
    var nodes = [];
    for (var di = 0; di < PROB_DISPLAY_INDICES.length; di++) {
      var si = PROB_DISPLAY_INDICES[di];
      var sname = STAGE_ORDER[si];
      var bar = document.createElement("div");
      bar.className = "onera-prob-bar";
      var fill = document.createElement("span");
      fill.className = "onera-prob-fill";
      var thrEl = document.createElement("span");
      thrEl.className = "onera-prob-thresh";
      var lbl = document.createElement("span");
      lbl.className = "onera-prob-lbl";
      lbl.textContent = sname;
      var val = document.createElement("span");
      val.className = "onera-prob-val";
      bar.appendChild(fill);
      bar.appendChild(thrEl);
      bar.appendChild(lbl);
      bar.appendChild(val);
      container.appendChild(bar);
      nodes.push({ si: si, sname: sname, bar: bar, fill: fill, thr: thrEl, val: val });
    }
    state.probBarNodes = nodes;
    return nodes;
  }

  function updateSummaryAndSidebar() {
    if (!state.session) return;
    var isManual = Boolean(state.session.is_manual_mode);
    var rows = buildSummaryRowsHtml();
    if (!(state.isFS && !isManual)) {
      if (state.domCache.row1 !== rows.row1) {
        $("summary_row_global").innerHTML = rows.row1;
        state.domCache.row1 = rows.row1;
      }
      if (state.domCache.row2 !== rows.row2) {
        $("summary_row_epoch").innerHTML = rows.row2;
        state.domCache.row2 = rows.row2;
      }
    }

    if (!isManual) {
      var sess = state.session;
      var idx = state.activeEp;
      var ep = sess.epochs;
      var thresh = Number(sess.thresh);
      var isConsMode = Boolean(sess.is_consensus_mode && sess.consensus);
      var hasYasa = Boolean(sess.has_yasa);

      $("prob_ep_num").textContent = "Ep #" + (idx + 1);
      if ($("prob_stage_val")) $("prob_stage_val").textContent = ep.final_stage[idx] || "—";
      if ($("prob_ma_tag")) $("prob_ma_tag").classList.toggle("hidden", !Boolean(ep.has_ma[idx]));
      var badge = $("prob_cue_badge");

      if (isConsMode) {
        var cons = sess.consensus;
        var counts = cons.counts || {};
        var irr = cons.irr || {};
        var s1Lbl = cons.scorer1_label || "Scorer 1";
        var s2Lbl = cons.scorer2_label || "Scorer 2";
        var s1St = cons.scorer1_stage[idx];
        var s2St = cons.scorer2_stage[idx];
        var s1Disp = s1St + (cons.scorer1_ma[idx] ? " +MA" : "");
        var s2Disp = s2St + (cons.scorer2_ma[idx] ? " +MA" : "");
        var curFinal = ep.final_stage[idx];
        var curIsResolved = (counts.resolved_indices || []).indexOf(idx) >= 0;
        var stDiff = Boolean(cons.stage_diff[idx]);
        var maDiff = Boolean(cons.ma_diff[idx]);

        if (ep.is_manual_edit[idx] || curIsResolved) {
          badge.textContent = "Resolved";
          badge.style.background = "var(--onera-sage-bg)";
          badge.style.color = "var(--onera-sage-fg)";
          badge.style.borderColor = "var(--onera-sage-border)";
        } else if (cons.yasa_resolved[idx]) {
          badge.textContent = "YASA Tie";
          badge.style.background = "var(--onera-sky-bg)";
          badge.style.color = "var(--onera-sky-fg)";
          badge.style.borderColor = "var(--onera-sky-border)";
        } else if (stDiff) {
          badge.textContent = "Conflict";
          badge.style.background = "var(--onera-coral-bg)";
          badge.style.color = "var(--onera-coral-fg)";
          badge.style.borderColor = "var(--onera-coral-border)";
        } else if (cons.flag_ma_diffs && maDiff) {
          badge.textContent = "+MA Diff";
          badge.style.background = "var(--onera-sky-bg)";
          badge.style.color = "var(--onera-sky-fg)";
          badge.style.borderColor = "var(--onera-sky-border)";
        } else {
          badge.textContent = "Agreed";
          badge.style.background = "var(--onera-sage-bg)";
          badge.style.color = "var(--onera-sage-fg)";
          badge.style.borderColor = "var(--onera-sage-border)";
        }

        $("cons_s1_btn_lbl").textContent = "Accept " + s1Lbl;
        $("cons_s1_btn_stage").textContent = s1Disp;
        $("cons_s2_btn_lbl").textContent = "Accept " + s2Lbl;
        $("cons_s2_btn_stage").textContent = s2Disp;
        var b1 = $("cons_accept_s1_btn");
        var b2 = $("cons_accept_s2_btn");
        var s1Match = curFinal === s1St && (!cons.flag_ma_diffs || Boolean(ep.has_ma[idx]) === Boolean(cons.scorer1_ma[idx]));
        var s2Match = curFinal === s2St && (!cons.flag_ma_diffs || Boolean(ep.has_ma[idx]) === Boolean(cons.scorer2_ma[idx]));
        b1.classList.toggle("is-chosen", s1Match && (ep.is_manual_edit[idx] || !stDiff));
        b2.classList.toggle("is-chosen", s2Match && (ep.is_manual_edit[idx] || !stDiff));

        var agrStr = (irr.agree_pct !== null && irr.agree_pct !== undefined) ? (Number(irr.agree_pct).toFixed(1) + "%") : "n/a";
        var kapStr = (irr.kappa !== null && irr.kappa !== undefined) ? Number(irr.kappa).toFixed(3) : "n/a";
        var tieNote = cons.auto_resolve_yasa ? ("<div>YASA Ties Broken: <strong>" + Number(cons.n_yasa_resolved || 0) + "</strong></div>") : "";
        var irrHtml =
          "<div>Agree: <strong>" + escHtml(agrStr) + "</strong> · κ = <strong>" + escHtml(kapStr) + "</strong></div>" +
          "<div>Resolved: <strong>" + Number(counts.n_resolved || 0) + "</strong> / " + Number(counts.total_flagged || 0) +
          " (<strong>" + Number(counts.n_unresolved || 0) + "</strong> left)</div>" +
          tieNote;
        if (state.domCache.consIrr !== irrHtml) {
          $("cons_irr_box").innerHTML = irrHtml;
          state.domCache.consIrr = irrHtml;
        }
      } else {
        var epConf = Number(ep.confidence_pct[idx] || 0);
        var lowConf = epConf < thresh;
        badge.textContent = lowConf ? ("Low <" + Math.round(thresh) + "%") : ("≥" + Math.round(thresh) + "%");
        badge.style.background = lowConf ? "var(--onera-coral-bg)" : "var(--onera-sage-bg)";
        badge.style.color = lowConf ? "var(--onera-coral-fg)" : "var(--onera-sage-fg)";
        badge.style.borderColor = lowConf ? "var(--onera-coral-border)" : "var(--onera-sage-border)";
      }

      if (hasYasa) {
        var winStage = isConsMode && ep.raw_yasa_stage ? ep.raw_yasa_stage[idx] : ep.auto_stage[idx];
        var thLeft = Math.min(99.0, Math.max(1.0, thresh));
        var probs = (ep.probs && ep.probs[idx]) || [0, 0, 0, 0, 0];
        var votesStr = isConsMode && ep.raw_yasa_stage
          ? ("YASA (" + winStage + "): " + (ep.pass_votes[idx] || "—"))
          : ep.pass_votes[idx];
        var votesHtml = "Votes: <strong style='color:var(--onera-fg);'>" + escHtml(votesStr) + "</strong>";
        if (state.domCache.votes !== votesHtml) {
          $("prob_votes").innerHTML = votesHtml;
          state.domCache.votes = votesHtml;
        }
        var showThreshLine = !isConsMode || Boolean(sess.consensus && sess.consensus.auto_resolve_yasa);
        if ($("prob_thresh_foot")) $("prob_thresh_foot").classList.toggle("hidden", !showThreshLine);
        $("prob_thresh_lbl").textContent = isConsMode ? ("Tie-break ≥" + Math.round(thresh) + "%") : ("Thresh " + Math.round(thresh) + "%");

        var barNodes = ensureProbBarNodes();
        if (barNodes) {
          var thStr = thLeft.toFixed(1) + "%";
          for (var di = 0; di < barNodes.length; di++) {
            var bn = barNodes[di];
            var pv = Number(probs[bn.si] || 0);
            var isW = bn.sname === winStage;
            var pvW = Math.min(100.0, Math.max(0.0, pv));
            bn.bar.classList.toggle("is-winner", isW);
            bn.bar.style.borderColor = isW ? "var(--onera-sky-border)" : "";
            bn.bar.title = showThreshLine
              ? (bn.sname + ": " + pv.toFixed(1) + "% (" + (isConsMode ? "tie-break ≥" : "threshold ") + Math.round(thresh) + "%)")
              : (bn.sname + ": " + pv.toFixed(1) + "%");
            bn.fill.style.width = pvW.toFixed(1) + "%";
            bn.fill.style.background = isW ? "var(--onera-prob-win-bg)" : "var(--onera-prob-sec-bg)";
            bn.thr.style.display = showThreshLine ? "" : "none";
            bn.thr.style.left = thStr;
            bn.val.textContent = pv.toFixed(1) + "%";
          }
        }
      }

      if (state.isFS) {
        var fsHtml =
          "<div class='onera-prob-sum-grp'>" + rows.row2 + "</div>" +
          "<div class='onera-prob-sum-grp'>" + rows.row1 + "</div>";
        if (state.domCache.fsSum !== fsHtml) {
          $("prob_summary_fs").innerHTML = fsHtml;
          state.domCache.fsSum = fsHtml;
        }
      }
    }
  }

  function updateAddChannelSelect() {
    if (!state.session || !waveView) return;
    var vis = waveView.getVisibleChannelNames();
    var avail = (state.session.all_recording_chs || []).filter(function (c) { return vis.indexOf(c) < 0; });
    var sel = $("onera_add_ch_select");
    sel.innerHTML = "<option value=''>+ Channel</option>";
    avail.forEach(function (c) {
      var o = document.createElement("option");
      o.value = c;
      o.textContent = c;
      sel.appendChild(o);
    });
    sel.style.visibility = avail.length ? "visible" : "hidden";
  }

  function updateExportConflictCallout(nUnresOverride, s1LabelOverride) {
    var el = $("export_conflict_callout");
    if (!el) return;
    var nUnres = 0;
    var s1Lbl = s1LabelOverride || "Scorer 1";
    if (typeof nUnresOverride === "number") {
      nUnres = nUnresOverride;
      if (state.session && state.session.consensus && state.session.consensus.scorer1_label) {
        s1Lbl = state.session.consensus.scorer1_label;
      }
    } else if (state.session && state.session.is_consensus_mode && state.session.consensus) {
      var counts = state.session.consensus.counts || {};
      nUnres = Number(counts.n_unresolved || 0);
      s1Lbl = state.session.consensus.scorer1_label || "Scorer 1";
    }
    if (nUnres > 0) {
      el.textContent = "⚠️ " + nUnres + " disagreement(s) remain unresolved in Consensus Mode. Unresolved stage conflicts automatically default to " + s1Lbl + " upon export.";
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  }

  function updateExportNotationNote() {
    var el = $("export_notation_note");
    if (!el) return;
    if (!state.session || !state.session.epochs || !Array.isArray(state.session.epochs.final_stage)) {
      el.classList.add("hidden");
      return;
    }
    var rad = document.querySelector('input[name="notation_radio"]:checked');
    var useRk = Boolean(rad && rad.value === "RK");
    if (useRk) {
      el.classList.add("hidden");
      return;
    }
    var finals = state.session.epochs.final_stage;
    var nS4 = 0;
    var nMt = 0;
    for (var i = 0; i < finals.length; i++) {
      var st = String(finals[i] || "").trim().toUpperCase();
      if (st === "S4") nS4++;
      else if (st === "MT") nMt++;
    }
    if (nS4 === 0 && nMt === 0) {
      el.classList.add("hidden");
      return;
    }
    var msg;
    if (nS4 > 0 && nMt > 0) {
      msg = "Note: " + nS4 + " S4 epoch(s) will be merged into N3, and " + nMt + " MT epoch(s) will map to ART under AASM notation.";
    } else if (nS4 > 0) {
      msg = "Note: " + nS4 + " S4 epoch(s) will be merged into N3 under AASM notation.";
    } else {
      msg = "Note: " + nMt + " MT epoch(s) will map to ART under AASM notation.";
    }
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function updateToolbarState() {
    if (!state.session) return;
    var isManual = state.session.is_manual_mode;
    var jumpList = state.session.jump_indices || [];
    $("btn_prev_flag").textContent = isManual ? "◀ Prev Unscored" : "◀ Prev Flag";
    $("btn_next_flag").textContent = isManual ? "▶ Next Unscored" : "▶ Next Flag";
    $("btn_prev_flag").disabled = !isManual && jumpList.length === 0;
    $("btn_next_flag").disabled = !isManual && jumpList.length === 0;
    $("btn_revert").disabled = !state.session.can_undo;
    var hasSel = state.selectedEps.length > 0;
    ["btn_stage_w", "btn_stage_n1", "btn_stage_n2", "btn_stage_n3", "btn_stage_s4", "btn_stage_rem", "btn_stage_art", "btn_toggle_ma"].forEach(function (id) {
      $(id).disabled = !hasSel;
    });
    var allHaveMa = hasSel && state.selectedEps.every(function (i) { return Boolean(state.session.epochs.has_ma[i]); });
    $("btn_toggle_ma").classList.toggle("is-ma-active", allHaveMa);
    if ($("cons_accept_s1_btn")) $("cons_accept_s1_btn").disabled = !hasSel;
    if ($("cons_accept_s2_btn")) $("cons_accept_s2_btn").disabled = !hasSel;
  }

  function formatEpochOverlayLocal(idx) {
    var sess = state.session;
    var ep = sess.epochs;
    var isManual = Boolean(sess.is_manual_mode);
    var isCons = Boolean(sess.is_consensus_mode && sess.consensus);
    var hasYasa = Boolean(sess.has_yasa);
    var showAgr = (sess.active_eegs || []).length > 1;
    var finalSt = ep.final_stage[idx];
    var autoSt = ep.auto_stage[idx];
    var isEd = Boolean(ep.is_manual_edit[idx]);
    var hasMa = Boolean(ep.has_ma[idx]);
    var tStart = ep.time_start[idx];
    var tEnd = ep.time_end[idx];
    var confRaw = ep.confidence_pct ? ep.confidence_pct[idx] : null;
    var confFinite = confRaw !== null && confRaw !== undefined && isFinite(Number(confRaw));
    var agrRaw = ep.agreement_pct ? ep.agreement_pct[idx] : null;
    var agrFinite = agrRaw !== null && agrRaw !== undefined && isFinite(Number(agrRaw));
    var flagReason = ep.flag_reason[idx] || "";
    var stStr, hover;

    if (isCons) {
      var cons = sess.consensus;
      var s1St = cons.scorer1_stage[idx];
      var s2St = cons.scorer2_stage[idx];
      stStr = isEd
        ? (s1St !== s2St ? ("Resolved: " + finalSt) : ("Override: " + autoSt + " → " + finalSt))
        : ep.base_status[idx];
      var s1Disp = s1St + (cons.scorer1_ma[idx] ? "+MA" : "");
      var s2Disp = s2St + (cons.scorer2_ma[idx] ? "+MA" : "");
      var yasaSt = (ep.raw_yasa_stage && ep.raw_yasa_stage[idx]) || "";
      var yasaLine = (hasYasa && yasaSt && confFinite)
        ? ("YASA: <b>" + escHtml(yasaSt) + "</b> (" + Number(confRaw).toFixed(1) + "%)<br>")
        : "";
      hover =
        "<b>Ep #" + (idx + 1) + "</b> (" + tStart + "–" + tEnd + ")<br>" +
        "Stage: <b>" + finalSt + "</b> (" + escHtml(stStr) + ")<br>" +
        escHtml(cons.scorer1_label || "Scorer 1") + ": <b>" + escHtml(s1Disp) + "</b> | " +
        escHtml(cons.scorer2_label || "Scorer 2") + ": <b>" + escHtml(s2Disp) + "</b><br>" +
        yasaLine +
        "Note: " + escHtml(flagReason);
    } else if (isEd) {
      if (isManual) {
        stStr = (autoSt === "UNS" || finalSt === autoSt)
          ? ("Manual: " + finalSt)
          : ("Override: " + autoSt + " → Manual: " + finalSt);
        hover =
          "<b>Ep #" + (idx + 1) + "</b> (" + tStart + "–" + tEnd + ")<br>" +
          "Stage: <b>" + finalSt + "</b> (" + escHtml(stStr) + ")<br>" +
          "Note: " + escHtml(flagReason);
      } else {
        stStr = finalSt !== autoSt
          ? ("Auto: " + autoSt + " → Manual: " + finalSt)
          : ("Manual: " + finalSt);
        var agrPart = (showAgr && agrFinite) ? (" | Agree: " + Number(agrRaw).toFixed(0) + "%") : "";
        var confLine = confFinite ? ("Confidence: <b>" + Number(confRaw).toFixed(1) + "%</b>" + agrPart + "<br>") : "";
        hover =
          "<b>Ep #" + (idx + 1) + "</b> (" + tStart + "–" + tEnd + ")<br>" +
          "Stage: <b>" + finalSt + "</b> (" + escHtml(stStr) + ")<br>" +
          confLine +
          "Note: " + escHtml(flagReason);
      }
    } else {
      stStr = ep.base_status[idx];
      hover = String(ep.hover_text[idx] || "").replace("Stage: <b>" + finalSt + " +MA</b>", "Stage: <b>" + finalSt + "</b>");
    }

    if (hasMa) {
      hover = hover.replace("Stage: <b>" + finalSt + "</b>", "Stage: <b>" + finalSt + " +MA</b>");
    }
    return { status: stStr, hover_text: hover };
  }

  function recomputeConsensusCountsLocal() {
    var sess = state.session;
    if (!sess || !sess.is_consensus_mode || !sess.consensus) return;
    var cons = sess.consensus;
    var flagged = sess.flagged_indices || [];
    var stageDiff = cons.stage_diff || [];
    var maDiff = cons.ma_diff || [];
    var yasaRes = cons.yasa_resolved || [];
    var flagMaDiffs = Boolean(cons.flag_ma_diffs);
    var isEd = sess.epochs.is_manual_edit;
    var unresolved = [];
    var nUnresStage = 0;
    for (var i = 0; i < flagged.length; i++) {
      var idx = flagged[i];
      var stUnres = Boolean(stageDiff[idx]) && !Boolean(yasaRes[idx]) && !isEd[idx];
      var maUnres = Boolean(flagMaDiffs && maDiff[idx]) && !state.maReviewedSet.has(idx) && !isEd[idx];
      if (stUnres || maUnres) {
        unresolved.push(idx);
        if (stUnres) nUnresStage++;
      }
    }
    var unresSet = new Set(unresolved);
    var resolved = flagged.filter(function (idx) { return !unresSet.has(idx); });
    cons.counts = {
      total_flagged: flagged.length,
      n_resolved: resolved.length,
      n_unresolved: unresolved.length,
      n_unresolved_stage: nUnresStage,
      unresolved_indices: unresolved,
      resolved_indices: resolved
    };
  }

  function recomputeSessionDerivedMetaLocal() {
    var sess = state.session;
    if (!sess) return;
    var finals = sess.epochs.final_stage;
    sess.has_s4 = finals.indexOf("S4") >= 0;
    if (sess.is_manual_mode) {
      var jumps = [];
      for (var i = 0; i < finals.length; i++) {
        if (finals[i] === "UNS") jumps.push(i);
      }
      sess.jump_indices = jumps;
    }
    recomputeConsensusCountsLocal();
  }

  function computeUpcomingJumpTargets() {
    var sess = state.session;
    if (!sess) return [];
    var cur = state.activeEp;
    var out = [];
    var seen = new Set();
    var pushTarget = function (ep) {
      if (ep === undefined || ep === null || seen.has(ep)) return;
      seen.add(ep);
      out.push(ep);
    };

    var isManual = Boolean(sess.is_manual_mode);
    var isCons = Boolean(sess.is_consensus_mode && sess.consensus);
    var list = [];
    var prevSource = [];
    if (isManual) {
      list = sess.jump_indices || [];
      prevSource = list;
    } else if (isCons) {
      list = (sess.consensus.counts && sess.consensus.counts.unresolved_indices) || [];
      prevSource = sess.flagged_indices || [];
    } else {
      var flAll = sess.flagged_indices || [];
      var editedArr = sess.epochs.is_manual_edit;
      list = flAll.filter(function (i) { return !editedArr[i]; });
      prevSource = flAll;
    }

    var after = [];
    var before = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] > cur) after.push(list[i]);
      else if (list[i] < cur) before.push(list[i]);
    }
    var orderedFwd = after.concat(before);
    for (var fi = 0; fi < orderedFwd.length && out.length < 12; fi++) {
      pushTarget(orderedFwd[fi]);
    }
    for (var pi = prevSource.length - 1, pCnt = 0; pi >= 0 && pCnt < 3; pi--) {
      if (prevSource[pi] < cur) {
        pushTarget(prevSource[pi]);
        pCnt++;
      }
    }
    if (state.localUndoStack.length > 0) {
      var topSnap = state.localUndoStack[state.localUndoStack.length - 1];
      if (topSnap && topSnap.length) pushTarget(topSnap[0].idx);
    }
    return out;
  }

  function syncWavePrefetchTargets() {
    if (!waveView || !state.session) return;
    waveView.setPrefetchTargets(computeUpcomingJumpTargets());
  }

  function applyPatchResponse(res, seq, applyAll) {
    if (!state.session || !res) return;
    var ep = state.session.epochs;
    (res.patches || []).forEach(function (p) {
      var i = p.idx;
      if (!applyAll && seq !== undefined && state.epochEditSeq[i] !== seq) return;
      ep.final_stage[i] = p.final_stage;
      ep.is_manual_edit[i] = p.is_manual_edit;
      ep.has_ma[i] = p.has_ma;
      ep.status[i] = p.status;
      ep.hover_text[i] = p.hover_text;
    });
    if (applyAll || state.pendingEdits === 0) {
      state.session.can_undo = Boolean(res.can_undo);
      state.session.has_s4 = Boolean(res.has_s4);
      state.session.jump_indices = res.jump_indices || [];
      if (state.session.consensus && res.consensus_counts) {
        state.session.consensus.counts = res.consensus_counts;
      }
      updateExportConflictCallout();
      updateExportNotationNote();
    }
  }

  function enqueueMutation(url, payloadObj, seq, touchedEpochs, opts) {
    var myGen = state.sessionGen;
    state.pendingEdits++;
    for (var ti = 0; ti < touchedEpochs.length; ti++) {
      state.epochEditSeq[touchedEpochs[ti]] = seq;
    }
    var reqOpts = { method: "POST" };
    if (payloadObj !== null && payloadObj !== undefined) {
      reqOpts.headers = { "Content-Type": "application/json" };
      reqOpts.body = JSON.stringify(payloadObj);
    }
    state.editQueue = state.editQueue.then(function () {
      if (myGen !== state.sessionGen) return;
      return apiJson(url, reqOpts).then(function (res) {
        if (myGen !== state.sessionGen) return;
        state.pendingEdits = Math.max(0, state.pendingEdits - 1);
        var drained = state.pendingEdits === 0;
        var applyAll = Boolean(drained && opts && opts.applyAllOnDrain);
        applyPatchResponse(res, seq, applyAll);
        if (drained) {
          if (opts && typeof opts.onDrained === "function") opts.onDrained(res);
          hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, false);
          updateSummaryAndSidebar();
          updateToolbarState();
          syncWavePrefetchTargets();
        }
      }).catch(function (err) {
        if (myGen !== state.sessionGen) return;
        state.pendingEdits = 0;
        state.epochEditSeq = {};
        state.localUndoStack = [];
        apiJson("/api/session").then(function (sess) {
          if (myGen === state.sessionGen) applySession(sess);
        }).catch(function () {});
        alert(((opts && opts.errPrefix) || "Edit failed: ") + err.message);
      });
    });
  }

  function applySession(sess) {
    state.sessionGen++;
    state.editQueue = Promise.resolve();
    state.editSeq = 0;
    state.pendingEdits = 0;
    state.epochEditSeq = {};
    state.localUndoStack = [];
    state.serverHadPreexistingUndo = Boolean(sess.can_undo);
    state.maReviewedSet = new Set();
    state.domCache = { row1: "", row2: "", votes: "", consIrr: "", fsSum: "" };

    state.session = sess;
    state.activeEp = sess.init_active_ep || 0;
    state.selectedEps = (sess.init_selected_eps || [state.activeEp]).slice();
    state.showAll = false;
    $("chk_show_all").checked = false;

    var nEp = sess.n_ep || 0;
    var sumConf = 0, sumAgr = 0;
    if (!sess.is_manual_mode && sess.epochs) {
      var cArr = sess.epochs.confidence_pct || [];
      var aArr = sess.epochs.agreement_pct || [];
      for (var si = 0; si < nEp; si++) {
        sumConf += Number(cArr[si] || 0);
        sumAgr += Number(aArr[si] || 0);
      }
    }
    state.sessionStats = {
      meanConf: nEp > 0 ? sumConf / nEp : 0,
      meanAgr: nEp > 0 ? sumAgr / nEp : 0
    };

    var isManual = Boolean(sess.is_manual_mode);
    var isCons = Boolean(sess.is_consensus_mode);
    if (isCons && sess.consensus && sess.consensus.counts) {
      var resArr = sess.consensus.counts.resolved_indices || [];
      var edArr = sess.epochs.is_manual_edit || [];
      var maDiffArr = sess.consensus.ma_diff || [];
      if (sess.consensus.flag_ma_diffs) {
        for (var ri = 0; ri < resArr.length; ri++) {
          var rIdx = resArr[ri];
          if (maDiffArr[rIdx] && !edArr[rIdx]) state.maReviewedSet.add(rIdx);
        }
      }
    }
    if (isCons) setConsensusExpanded(true);
    var hasYasa = Boolean(sess.has_yasa);
    var modeAttr = isCons ? "consensus" : (isManual ? "manual" : "auto");
    $("inspector_card").setAttribute("data-onera-mode", modeAttr);
    $("summary_bar").setAttribute("data-onera-mode", modeAttr);
    $("lbl_show_all_wrap").classList.toggle("hidden", isManual);
    if ($("sep_show_all_auto")) $("sep_show_all_auto").classList.toggle("hidden", isManual);
    $("prob_panel").classList.toggle("hidden", isManual);
    $("consensus_sidebar_block").classList.toggle("hidden", !isCons);
    $("yasa_sidebar_block").classList.toggle("hidden", !hasYasa);

    $("hypno_title").textContent = (isCons ? "Interactive Consensus Hypnogram — " : (isManual ? "Interactive Manual Hypnogram — " : "Interactive Hypnogram — ")) + sess.recording_label;
    var s2Name = (sess.consensus && sess.consensus.scorer2_label) ? sess.consensus.scorer2_label : "Scorer 2";
    var maLegendItem = "<span style='display:inline-block;color:var(--onera-ma-accent);font-size:9.5px;line-height:1;vertical-align:middle;margin-right:3px;'>▲</span>+MA";
    var legendItems = isManual ? [
      "<span style='display:inline-block;width:12px;height:2px;background:var(--onera-sky-solid);vertical-align:middle;margin-right:3px;'></span>Stage",
      "<span style='display:inline-block;width:10px;height:2.5px;background:var(--onera-coral-dot);vertical-align:middle;margin-right:2px;'></span><span style='display:inline-block;width:7px;height:7px;background:var(--onera-coral-dot);border:1px solid var(--onera-surface);vertical-align:middle;margin-right:3px;'></span>ART",
      maLegendItem,
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-sage-dot);vertical-align:middle;margin-right:3px;'></span>Edited",
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-sky-solid);vertical-align:middle;margin-right:3px;'></span>Imported",
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-muted);vertical-align:middle;margin-right:3px;'></span>Wake Ov.",
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-muted);vertical-align:middle;margin-right:3px;'></span>Unscored",
      "<span style='display:inline-block;width:8px;height:8px;border-radius:50%;background:transparent;border:2px solid var(--onera-sel-ring);vertical-align:middle;margin-right:3px;'></span>Selected"
    ] : (isCons ? [
      "<span style='display:inline-block;width:12px;height:2px;background:var(--onera-sky-solid);vertical-align:middle;margin-right:3px;'></span>Consensus",
      "<span style='display:inline-block;width:14px;height:0;border-top:2px dashed var(--onera-muted);vertical-align:middle;margin-right:3px;'></span>" + escHtml(s2Name) + " Diff",
      "<span style='display:inline-block;width:10px;height:2.5px;background:var(--onera-coral-dot);vertical-align:middle;margin-right:2px;'></span><span style='display:inline-block;width:7px;height:7px;background:var(--onera-coral-dot);border:1px solid var(--onera-surface);vertical-align:middle;margin-right:3px;'></span>ART",
      maLegendItem,
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-coral-dot);vertical-align:middle;margin-right:3px;'></span>Unresolved",
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-sage-dot);vertical-align:middle;margin-right:3px;'></span>Resolved",
      "<span style='display:inline-block;width:8px;height:8px;border-radius:50%;background:transparent;border:2px solid var(--onera-sel-ring);vertical-align:middle;margin-right:3px;'></span>Selected"
    ] : [
      "<span style='display:inline-block;width:12px;height:2px;background:var(--onera-sky-solid);vertical-align:middle;margin-right:3px;'></span>Stage",
      "<span style='display:inline-block;width:10px;height:2.5px;background:var(--onera-coral-dot);vertical-align:middle;margin-right:2px;'></span><span style='display:inline-block;width:7px;height:7px;background:var(--onera-coral-dot);border:1px solid var(--onera-surface);vertical-align:middle;margin-right:3px;'></span>ART",
      maLegendItem,
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-coral-dot);vertical-align:middle;margin-right:3px;'></span>Flagged",
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-sage-dot);vertical-align:middle;margin-right:3px;'></span>Edited",
      "<span style='display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--onera-sky-solid);vertical-align:middle;margin-right:3px;'></span>Normal",
      "<span style='display:inline-block;width:8px;height:8px;border-radius:50%;background:transparent;border:2px solid var(--onera-sel-ring);vertical-align:middle;margin-right:3px;'></span>Selected"
    ]);
    $("hypno_legend").innerHTML = legendItems.map(function (it) { return "<span style='white-space:nowrap;'>" + it + "</span>"; }).join("");

    var evMarkers = sess.event_markers || [];
    var availMarkerSet = new Set(evMarkers.map(function (m) { return m.label; }));
    if (state.hypnoImgMarkersRecId !== sess.recording_id || !(state.hypnoImgSelectedMarkers instanceof Set)) {
      state.hypnoImgMarkersRecId = sess.recording_id;
      state.hypnoImgSelectedMarkers = new Set(availMarkerSet);
    } else {
      var filteredMarkers = new Set();
      state.hypnoImgSelectedMarkers.forEach(function (lbl) {
        if (availMarkerSet.has(lbl)) filteredMarkers.add(lbl);
      });
      state.hypnoImgSelectedMarkers = filteredMarkers;
    }

    $("workspace_section").classList.remove("hidden");
    $("export_section").classList.remove("hidden");

    hypnoView.setSession(sess, computeHypnoDerived(), state.activeEp, state.selectedEps);
    waveView.setSession(sess, state.activeEp);
    syncWavePrefetchTargets();
    updateAddChannelSelect();
    updateSummaryAndSidebar();
    updateToolbarState();

    $("export_dir_input").value = sess.default_output_dir || $("output_dir_input").value || ".";
    syncExportFormatFields();
    updateExportConflictCallout();
    updateExportNotationNote();
    $("export_unscored_callout").classList.add("hidden");
    $("export_status_callout").classList.add("hidden");
    $("export_preview_pre").classList.add("hidden");
    $("export_download_btn").classList.add("hidden");
  }

  function jumpSingle(newIdx, jumpOpts) {
    if (!state.session) return;
    var mx = Math.max(0, state.session.n_ep - 1);
    var clamped = Math.max(0, Math.min(mx, Math.round(Number(newIdx) || 0)));
    state.activeEp = clamped;
    state.selectedEps = [clamped];
    var anim = Boolean(jumpOpts && (jumpOpts.animate !== undefined ? jumpOpts.animate : jumpOpts.animateAdjacent));
    hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, true);
    waveView.jumpToEpoch(clamped, { animate: anim });
    syncWavePrefetchTargets();
    updateSummaryAndSidebar();
    updateToolbarState();
  }

  function advanceAfterMutation(targets) {
    var isManual = state.session.is_manual_mode;
    var isCons = Boolean(state.session.is_consensus_mode && state.session.consensus);
    var mx = Math.max(0, state.session.n_ep - 1);
    var ensureVis = false;
    if (state.autoAdvance && targets.length === 1) {
      var curEp = targets[0];
      if (isManual) {
        var nextEp = Math.min(curEp + 1, mx);
        state.activeEp = nextEp;
        state.selectedEps = [nextEp];
        ensureVis = true;
        waveView.jumpToEpoch(nextEp, { animate: true });
      } else if (isCons) {
        var unres = (state.session.consensus.counts && state.session.consensus.counts.unresolved_indices) || [];
        var nxtC = unres.find(function (i) { return i > curEp; });
        if (nxtC === undefined && unres.length) nxtC = unres[0];
        if (nxtC !== undefined) {
          state.activeEp = nxtC;
          state.selectedEps = [nxtC];
          ensureVis = true;
          waveView.jumpToEpoch(nxtC, { animate: true });
        } else {
          state.selectedEps = [];
        }
      } else {
        var flAll = state.session.flagged_indices || [];
        var editedArr = state.session.epochs.is_manual_edit;
        var uneditedFl = flAll.filter(function (i) { return !editedArr[i]; });
        var nxt = uneditedFl.find(function (i) { return i > curEp; });
        if (nxt === undefined && uneditedFl.length) nxt = uneditedFl[0];
        if (nxt !== undefined) {
          state.activeEp = nxt;
          state.selectedEps = [nxt];
          ensureVis = true;
          waveView.jumpToEpoch(nxt, { animate: true });
        } else {
          state.selectedEps = [];
        }
      }
    } else {
      state.selectedEps = [];
    }
    hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, ensureVis);
    syncWavePrefetchTargets();
    updateSummaryAndSidebar();
    updateToolbarState();
    updateExportConflictCallout();
    updateExportNotationNote();
  }

  function snapshotEpochsForUndo(targets) {
    var ep = state.session.epochs;
    return targets.map(function (idx) {
      return {
        idx: idx,
        final_stage: ep.final_stage[idx],
        is_manual_edit: Boolean(ep.is_manual_edit[idx]),
        has_ma: Boolean(ep.has_ma[idx]),
        status: ep.status[idx],
        hover_text: ep.hover_text[idx],
        ma_reviewed: state.maReviewedSet.has(idx)
      };
    });
  }

  function applyStage(newStage) {
    if (!state.session || !state.selectedEps.length) return;
    var targets = state.selectedEps.slice().sort(function (a, b) { return a - b; });
    var snap = snapshotEpochsForUndo(targets);
    state.localUndoStack.push(snap);
    var ep = state.session.epochs;
    for (var i = 0; i < targets.length; i++) {
      var idx = targets[i];
      ep.final_stage[idx] = newStage;
      ep.is_manual_edit[idx] = true;
      var ov = formatEpochOverlayLocal(idx);
      ep.status[idx] = ov.status;
      ep.hover_text[idx] = ov.hover_text;
    }
    state.session.can_undo = true;
    recomputeSessionDerivedMetaLocal();
    advanceAfterMutation(targets);

    var seq = ++state.editSeq;
    enqueueMutation("/api/edits/stage", { epochs: targets, stage: newStage }, seq, targets, { errPrefix: "Edit failed: " });
  }

  function acceptConsensusScorer(scorerNum) {
    if (!state.session || !state.selectedEps.length) return;
    var sess = state.session;
    if (!sess.is_consensus_mode || !sess.consensus) return;
    var targets = state.selectedEps.slice().sort(function (a, b) { return a - b; });
    var snap = snapshotEpochsForUndo(targets);
    state.localUndoStack.push(snap);
    var cons = sess.consensus;
    var flagMaDiffs = Boolean(cons.flag_ma_diffs);
    var sVals = scorerNum === 1 ? cons.scorer1_stage : cons.scorer2_stage;
    var maVals = scorerNum === 1 ? cons.scorer1_ma : cons.scorer2_ma;
    var ep = sess.epochs;
    for (var i = 0; i < targets.length; i++) {
      var idx = targets[i];
      ep.final_stage[idx] = String(sVals[idx]);
      ep.is_manual_edit[idx] = true;
      if (flagMaDiffs) ep.has_ma[idx] = Boolean(maVals[idx]);
      state.maReviewedSet.add(idx);
      var ov = formatEpochOverlayLocal(idx);
      ep.status[idx] = ov.status;
      ep.hover_text[idx] = ov.hover_text;
    }
    sess.can_undo = true;
    recomputeSessionDerivedMetaLocal();
    advanceAfterMutation(targets);

    var seq = ++state.editSeq;
    enqueueMutation("/api/edits/consensus_accept", { epochs: targets, scorer: scorerNum }, seq, targets, { errPrefix: "Consensus accept failed: " });
  }

  function toggleMa() {
    if (!state.session || !state.selectedEps.length) return;
    var targets = state.selectedEps.slice().sort(function (a, b) { return a - b; });
    var snap = snapshotEpochsForUndo(targets);
    state.localUndoStack.push(snap);
    var ep = state.session.epochs;
    var isCons = Boolean(state.session.is_consensus_mode && state.session.consensus);
    var allHaveMa = targets.every(function (idx) { return Boolean(ep.has_ma[idx]); });
    var nextMa = !allHaveMa;
    for (var i = 0; i < targets.length; i++) {
      var idx = targets[i];
      ep.has_ma[idx] = nextMa;
      if (isCons) state.maReviewedSet.add(idx);
      var ov = formatEpochOverlayLocal(idx);
      ep.status[idx] = ov.status;
      ep.hover_text[idx] = ov.hover_text;
    }
    state.session.can_undo = true;
    recomputeSessionDerivedMetaLocal();
    hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, false);
    updateSummaryAndSidebar();
    updateToolbarState();
    updateExportConflictCallout();

    var seq = ++state.editSeq;
    enqueueMutation("/api/edits/ma", { epochs: targets }, seq, targets, { errPrefix: "+MA toggle failed: " });
  }

  function revertLast() {
    if (!state.session) return;
    if (state.localUndoStack.length > 0) {
      var snap = state.localUndoStack.pop();
      var ep = state.session.epochs;
      var restored = [];
      for (var i = 0; i < snap.length; i++) {
        var item = snap[i];
        var idx = item.idx;
        restored.push(idx);
        ep.final_stage[idx] = item.final_stage;
        ep.is_manual_edit[idx] = item.is_manual_edit;
        ep.has_ma[idx] = item.has_ma;
        ep.status[idx] = item.status;
        ep.hover_text[idx] = item.hover_text;
        if (item.ma_reviewed) state.maReviewedSet.add(idx);
        else state.maReviewedSet.delete(idx);
      }
      state.session.can_undo = (state.localUndoStack.length > 0) || state.serverHadPreexistingUndo;
      recomputeSessionDerivedMetaLocal();
      if (restored.length) {
        state.activeEp = restored[0];
        state.selectedEps = restored.slice();
        waveView.jumpToEpoch(state.activeEp, { animate: true });
        hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, true);
      }
      syncWavePrefetchTargets();
      updateSummaryAndSidebar();
      updateToolbarState();
      updateExportConflictCallout();
      updateExportNotationNote();

      var seq = ++state.editSeq;
      enqueueMutation("/api/edits/undo", null, seq, restored, { errPrefix: "Undo failed: " });
      return;
    }
    if (!state.session.can_undo) return;
    var seqSrv = ++state.editSeq;
    enqueueMutation("/api/edits/undo", null, seqSrv, [], {
      errPrefix: "Undo failed: ",
      applyAllOnDrain: true,
      onDrained: function (res) {
        state.serverHadPreexistingUndo = Boolean(res && res.can_undo);
        var restored = (res && res.restored_epochs) || [];
        if (restored.length) {
          state.activeEp = restored[0];
          state.selectedEps = restored.slice();
          waveView.jumpToEpoch(state.activeEp, { animate: true });
          hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, true);
        }
      }
    });
  }

  function clearAllEdits() {
    if (!state.session) return;
    state.localUndoStack = [];
    state.serverHadPreexistingUndo = false;
    state.maReviewedSet.clear();
    var seq = ++state.editSeq;
    enqueueMutation("/api/edits/clear", null, seq, [], {
      errPrefix: "Clear failed: ",
      applyAllOnDrain: true,
      onDrained: function () {
        state.selectedEps = [];
      }
    });
  }

  function unselectEpochs() {
    if (!state.session) return;
    state.selectedEps = [];
    hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, false);
    updateSummaryAndSidebar();
    updateToolbarState();
  }

  function getFsEl() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  function syncFSUI() {
    document.documentElement.classList.toggle("onera-fs-active", state.isFS);
    var fsBtn = $("onera_fs_btn");
    if (fsBtn) {
      fsBtn.textContent = state.isFS ? "✕ Exit Full Screen" : "⛶ Full Screen";
      fsBtn.classList.toggle("is-active", state.isFS);
    }
    var kBtn = $("onera_keys_btn");
    if (kBtn) kBtn.classList.toggle("is-active", state.showKeys);
    $("workspace_toolbar").classList.toggle("onera-fs-show-keys", state.showKeys);
    updateSummaryAndSidebar();
    requestAnimationFrame(function () {
      if (hypnoView) hypnoView.resizeAndDraw();
      if (waveView) waveView.resizeAndDraw();
    });
  }

  function hasNativeFs() {
    return Boolean(window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_fullscreen === "function");
  }

  // Uses pywebview native fullscreen inside Hub, falling back to browser Fullscreen API standalone.
  function toggleFS() {
    state.isFS = !state.isFS;
    if (hasNativeFs()) {
      syncFSUI();
      try { window.pywebview.api.set_fullscreen(state.isFS); } catch (e) {}
      return;
    }
    var docEl = document.documentElement;
    if (state.isFS) {
      syncFSUI();
      var reqFn = docEl && (docEl.requestFullscreen || docEl.webkitRequestFullscreen);
      if (!getFsEl() && reqFn) {
        try {
          var p = reqFn.call(docEl);
          if (p && typeof p.catch === "function") p.catch(function () {});
        } catch (e) {}
      }
    } else {
      var exitFn = document.exitFullscreen || document.webkitExitFullscreen;
      if (getFsEl() && exitFn) {
        try {
          var pe = exitFn.call(document);
          if (pe && typeof pe.catch === "function") pe.catch(function () {});
        } catch (e) {}
      }
      syncFSUI();
    }
  }

  function syncExportFormatFields() {
    if (!state.session) return;
    var fmt = $("export_format_select").value;
    var stem = state.session.stem || "scored";
    var bidsBase = stem.replace(/_(eeg|ieeg|meg|psg)$/i, "");
    var nameMap = {
      txt: [stem + ".txt", " Output Filename (.txt):", false],
      bids_tsv: [bidsBase + "_events.tsv", " Output Filename (*_events.tsv):", true],
      mne_csv: [stem + "_annotations.csv", " Output Filename (*_annotations.csv):", true],
      rich_csv: [stem + "_hypnogram.csv", " Output Filename (*_hypnogram.csv):", false],
      vmrk: [stem + ".vmrk", " Output Filename (.vmrk):", true],
      markers: [stem + ".Markers", " Output Filename (.Markers):", true]
    };
    var spec = nameMap[fmt] || nameMap.markers;
    $("export_filename_input").value = spec[0];
    $("export_filename_lbl").textContent = spec[1];
    $("include_events_wrap").classList.toggle("hidden", !spec[2]);
  }

  function getExportPayload() {
    var rad = document.querySelector('input[name="notation_radio"]:checked');
    return {
      fmt_key: $("export_format_select").value,
      output_dir: $("export_dir_input").value.trim() || ".",
      filename: $("export_filename_input").value.trim(),
      use_rk: Boolean(rad && rad.value === "RK"),
      include_events: $("include_events_chk").checked
    };
  }

  function showExportUnscored(nUns, fmtKey) {
    var el = $("export_unscored_callout");
    if (nUns > 0) {
      var tip = fmtKey === "txt"
        ? " Tip: Export as .Markers if you plan to resume mid-night scoring later so unscored epochs stay distinct from Wake (0)."
        : "";
      el.textContent = "⚠️ " + nUns + " epoch(s) are still unscored (UNS). They export as ? in text/marker formats and 0 in numeric codes." + tip;
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  }

  function init() {
    // Hold an open SSE stream so backend LifecycleManager detects tab closure for auto-exit.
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

    applyTheme(currentTheme);

    hypnoView = window.OneraHypnogram.create({
      theme: currentTheme,
      onSelectEpochs: function (evt) {
        if (!state.session) return;
        var mx = Math.max(0, state.session.n_ep - 1);
        var validSet = state.session.is_manual_mode || state.showAll
          ? null
          : new Set(state.session.epochs.final_stage.reduce(function (acc, st, idx) {
              if (state.session.epochs.is_flagged[idx] || state.session.epochs.is_manual_edit[idx] || st === "ART") acc.push(idx);
              return acc;
            }, []));
        var idxs = (evt.epochs || []).filter(function (i) {
          return i >= 0 && i <= mx && (!validSet || validSet.has(i));
        });
        if (!idxs.length) return;
        var curSet = new Set(state.selectedEps);
        if (evt.type === "click" && idxs.length === 1) {
          var ep = idxs[0];
          if (evt.additive) {
            if (curSet.has(ep)) {
              curSet.delete(ep);
              state.selectedEps = Array.from(curSet).sort(function (a, b) { return a - b; });
              if (state.selectedEps.length && state.activeEp === ep) {
                state.activeEp = state.selectedEps[state.selectedEps.length - 1];
              }
            } else {
              curSet.add(ep);
              state.selectedEps = Array.from(curSet).sort(function (a, b) { return a - b; });
              state.activeEp = ep;
            }
          } else {
            state.selectedEps = [ep];
            state.activeEp = ep;
          }
        } else {
          idxs.forEach(function (i) { curSet.add(i); });
          state.selectedEps = Array.from(curSet).sort(function (a, b) { return a - b; });
          state.activeEp = idxs[0];
        }
        waveView.jumpToEpoch(state.activeEp);
        hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, false);
        syncWavePrefetchTargets();
        updateSummaryAndSidebar();
        updateToolbarState();
      }
    });

    waveView = window.OneraWaveforms.create({
      theme: currentTheme,
      onPreviewEpoch: function (epIdx) {
        if (!state.session) return;
        if (state.activeEp === epIdx && state.selectedEps.length === 1 && state.selectedEps[0] === epIdx) {
          return;
        }
        state.activeEp = epIdx;
        state.selectedEps = [epIdx];
        hypnoView.previewEpoch(epIdx);
        updateSummaryAndSidebar();
      },
      onPanCommit: function (epIdx) {
        if (!state.session) return;
        state.activeEp = epIdx;
        state.selectedEps = [epIdx];
        hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, true);
        syncWavePrefetchTargets();
        updateSummaryAndSidebar();
        updateToolbarState();
      },
      onChannelsChanged: function () {
        updateAddChannelSelect();
        updateSummaryAndSidebar();
      },
      onAddChannel: function (chName) {
        apiJson("/api/channels/ensure", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ channel: chName })
        }).then(function (chMeta) {
          waveView.addChannel(chMeta);
          updateAddChannelSelect();
          updateSummaryAndSidebar();
        }).catch(function (err) {
          alert("Could not load channel " + chName + ": " + err.message);
        });
      }
    });

    recCombo = createComboBox($("rec_combobox"), selectRecording);
    refMs = createMultiSelect($("ref_channels_ms"), syncConsensusUI);
    visualMs = createMultiSelect($("visual_channels_ms"));
    customEegMs = createMultiSelect($("custom_eeg_ms"), function () {
      customEegTouched = true;
      syncConsensusUI();
    });

    $("multi_electrode_chk").onchange = syncConsensusUI;
    $("preset_select").onchange = syncConsensusUI;
    $("primary_eeg_select").onchange = syncConsensusUI;
    syncConsensusUI();

    function closeHowItWorks() {
      if ($("how_it_works_modal")) $("how_it_works_modal").classList.add("hidden");
    }
    if ($("how_it_works_btn")) {
      $("how_it_works_btn").onclick = function () {
        if ($("how_it_works_modal")) $("how_it_works_modal").classList.remove("hidden");
      };
    }
    if ($("how_it_works_close_btn")) $("how_it_works_close_btn").onclick = closeHowItWorks;
    if ($("how_it_works_modal")) {
      $("how_it_works_modal").addEventListener("click", function (e) {
        if (e.target === $("how_it_works_modal")) closeHowItWorks();
      });
    }

    function renderScoringHowModal() {
      var titleEl = $("scoring_how_title");
      var bodyEl = $("scoring_how_body");
      if (!titleEl || !bodyEl) return;
      var sess = state.session;
      var maHowLine = "<p>Micro-arousals (<code>+MA</code>) are not scored automatically by YASA; if needed, tag brief 3–14 s arousals manually using the <strong>+ MA</strong> button or the <code>G</code> key.</p>";
      var waveHowLine = "<li><strong>Waveform Controls:</strong> Drag horizontally to pan across epochs, hold <code>Alt</code> + Drag (or toggle <strong>Ruler</strong>; press <code>Esc</code> to clear) to measure duration &amp; amplitude, toggle <strong>75 µV Guide</strong> for <code>±37.5 µV</code> slow-wave reference lines on EEG rows, and drag a channel's left grip to reorder.</li>";
      if (sess && sess.is_manual_mode) {
        var resumeNameStr = sess.resumed_from ? (sess.resumed_from.filename || sess.resumed_from) : "";
        var resumeNote = resumeNameStr ? (" Loaded from <code>" + escHtml(resumeNameStr) + "</code>.") : "";
        titleEl.textContent = "How Manual Sleep Scoring Works";
        bodyEl.innerHTML =
          "<div class='how-item'>" +
            "<div class='how-item-title'>What this step does</div>" +
            "<p>The night is sectionned into 30-second epochs. You can now score the entire night manually." + resumeNote + "</p>" +
            maHowLine +
          "</div>" +
          "<div class='how-item'>" +
            "<div class='how-item-title'>How to use it</div>" +
            "<ol class='how-modes-list'>" +
              "<li>Click any epoch on the hypnogram or use <strong>Prev Ep</strong> / <strong>Next Ep</strong> (<code>←</code> / <code>→</code>) to step through the night.</li>" +
              "<li>Inspect the EEG, EOG, and EMG traces (use <code>↑</code> / <code>↓</code> to adjust amplitude if needed).</li>" +
              waveHowLine +
              "<li>Assign a stage with the buttons or keys (<code>0</code>=W, <code>1</code>=N1, <code>2</code>=N2, <code>3</code>=N3, <code>5</code>=REM, <code>F</code>=ART, <code>G</code>=+MA).</li>" +
              "<li>Use <strong>Export</strong> at the bottom when finished.</li>" +
            "</ol>" +
          "</div>" +
          "<div class='how-tip'><strong>Quick tip:</strong> Hold <code>Ctrl</code> (<code>Cmd</code> on macOS) + Click or <code>Shift</code> + Drag on the hypnogram to score several epochs at once.</div>";
      } else if (sess && sess.is_consensus_mode) {
        var cons = sess.consensus || {};
        var s1Lbl = escHtml(cons.scorer1_label || "Scorer 1");
        var s2Lbl = escHtml(cons.scorer2_label || "Scorer 2");
        titleEl.textContent = "How Two-Scorer Consensus Works";
        bodyEl.innerHTML =
          "<div class='how-item'>" +
            "<div class='how-item-title'>What this step does</div>" +
            "<p>Compares <strong>" + s1Lbl + "</strong> and <strong>" + s2Lbl + "</strong> epoch-by-epoch so you can review disagreements and create one final hypnogram. Only epochs where the two scorers disagree" + (cons.flag_ma_diffs ? " (or differ on <code>+MA</code>)" : "") + " are flagged; YASA 3rd opinion is informational only and never flags epochs where both scorers agree.</p>" +
            maHowLine +
          "</div>" +
          "<div class='how-item'>" +
            "<div class='how-item-title'>How to use it</div>" +
            "<ol class='how-modes-list'>" +
              "<li>Click <strong>Prev Flag</strong> / <strong>Next Flag</strong> to jump straight to each disagreement.</li>" +
              "<li>Inspect the waveforms and both scorers' labels in the right panel" + (sess.has_yasa ? " (along with YASA's probabilities)." : ".") + "</li>" +
              waveHowLine +
              "<li>Click <strong>Accept " + s1Lbl + "</strong> or <strong>Accept " + s2Lbl + "</strong>, or press a stage key (<code>0</code>–<code>3</code>, <code>5</code>, <code>F</code>, <code>G</code>) to set the final stage.</li>" +
              "<li>Use <strong>Export</strong> at the bottom when finished.</li>" +
            "</ol>" +
          "</div>" +
          "<div class='how-tip'><strong>Quick tip:</strong> Any unresolved epochs default to <strong>" + s1Lbl + "</strong> on export, and you can undo anytime with <code>Backspace</code>.</div>";
      } else {
        var resumedAutoName = (sess && sess.resumed_from) ? (sess.resumed_from.filename || sess.resumed_from) : "";
        var resumedAuto = resumedAutoName ? (" Loaded annotations from <code>" + escHtml(resumedAutoName) + "</code> are shown alongside YASA's predictions.") : "";
        titleEl.textContent = "How Automated Sleep Scoring Works";
        bodyEl.innerHTML =
          "<div class='how-item'>" +
            "<div class='how-item-title'>What this step does</div>" +
            "<p>The YASA model has scored the entire night. Now you can manually review and edit the flagged (red) epochs that fall under the selected confidence threshold." + resumedAuto + "</p>" +
            maHowLine +
          "</div>" +
          "<div class='how-item'>" +
            "<div class='how-item-title'>How to use it</div>" +
            "<ol class='how-modes-list'>" +
              "<li>Click <strong>Prev Flag</strong> / <strong>Next Flag</strong> to jump to uncertain epochs (or check <strong>Show All Epochs</strong> to browse the whole night).</li>" +
              "<li>Inspect the EEG, EOG, and EMG traces alongside the stage probabilities on the right.</li>" +
              waveHowLine +
              "<li>Assign a stage using the buttons or keys (<code>0</code>=W, <code>1</code>=N1, <code>2</code>=N2, <code>3</code>=N3, <code>5</code>=REM, <code>F</code>=ART, <code>G</code>=+MA).</li>" +
              "<li>Use <strong>Export</strong> at the bottom when finished.</li>" +
            "</ol>" +
          "</div>" +
          "<div class='how-tip'><strong>Quick tip:</strong> Use the <strong>Full Screen</strong> mode for a better viewing experience. Score with the <strong>keyboard shortcuts</strong>! You can also <strong>Show All Epochs</strong> and edit what YASA scored, and select multiple epochs by holding <strong>Shift</strong>.</div>";
      }
    }

    function openScoringHowModal() {
      renderScoringHowModal();
      if ($("scoring_how_modal")) $("scoring_how_modal").classList.remove("hidden");
    }

    function closeScoringHowModal() {
      if ($("scoring_how_modal")) $("scoring_how_modal").classList.add("hidden");
    }

    if ($("scoring_how_btn")) $("scoring_how_btn").onclick = openScoringHowModal;
    if ($("onera_fs_how_btn")) $("onera_fs_how_btn").onclick = openScoringHowModal;
    if ($("scoring_how_close_btn")) $("scoring_how_close_btn").onclick = closeScoringHowModal;
    if ($("scoring_how_modal")) {
      $("scoring_how_modal").addEventListener("click", function (e) {
        if (e.target === $("scoring_how_modal")) closeScoringHowModal();
      });
    }

    function closeUpdateModal() {
      if ($("update_modal")) $("update_modal").classList.add("hidden");
    }
    if ($("update_available_pill")) {
      $("update_available_pill").onclick = function () {
        if ($("update_modal")) $("update_modal").classList.remove("hidden");
      };
    }
    if ($("update_modal_close_btn")) $("update_modal_close_btn").onclick = closeUpdateModal;
    if ($("update_modal")) {
      $("update_modal").addEventListener("click", function (e) {
        if (e.target === $("update_modal")) closeUpdateModal();
      });
    }

    $("theme_toggle_btn").onclick = cycleTheme;
    $("toggle_about_btn").onclick = function () {
      $("header_features").classList.toggle("hidden");
    };
    $("toggle_config_btn").onclick = function () {
      var body = $("config_body");
      var hide = !body.classList.contains("hidden");
      body.classList.toggle("hidden", hide);
      $("toggle_config_btn").textContent = hide ? "▸ Expand" : "▾ Collapse";
    };
    if ($("consensus_toggle_btn")) {
      $("consensus_toggle_btn").onclick = function () {
        var card = $("consensus_mode_card");
        var isCollapsed = card ? card.classList.contains("is-collapsed") : true;
        setConsensusExpanded(isCollapsed);
      };
      setConsensusExpanded(hasSelectedConsensusFiles() || Boolean(state.session && state.session.is_consensus_mode));
    }

    $("scan_dirs_btn").onclick = scanDirectories;
    if ($("lightsoff_select")) {
      $("lightsoff_select").onchange = updateRecordingMarkerPills;
    }
    $("add_ignore_pair_btn").onclick = function () {
      state.ignorePairs.push(["", ""]);
      renderIgnorePairs();
    };
    $("remove_ignore_pair_btn").onclick = function () {
      if (state.ignorePairs.length > 1) {
        state.ignorePairs.pop();
        renderIgnorePairs();
      }
    };
    $("confidence_slider").oninput = function () {
      $("confidence_val").textContent = $("confidence_slider").value + "%";
      syncConfidenceSliderTrack();
    };
    syncConfidenceSliderTrack();
    if ($("resume_saved_select")) {
      $("resume_saved_select").onchange = function () {
        state.resumeFile = null;
        if ($("resume_file_input")) $("resume_file_input").value = "";
        if ($("resume_file_name")) {
          $("resume_file_name").textContent = RESUME_DROP_HINT;
          $("resume_file_name").title = "";
        }
        syncResumeSelectedUI(true);
      };
    }
    if ($("resume_restore_cfg_btn")) {
      $("resume_restore_cfg_btn").onclick = function () {
        syncResumeSelectedUI(true);
      };
    }
    $("resume_file_input").onchange = function () {
      var f = $("resume_file_input").files && $("resume_file_input").files[0];
      setExternalResumeFile(f || null);
    };
    var resumeDrop = $("resume_dropzone");
    if (resumeDrop) {
      ["dragenter", "dragover"].forEach(function (evName) {
        resumeDrop.addEventListener(evName, function (e) {
          e.preventDefault();
          e.stopPropagation();
          resumeDrop.classList.add("is-dragover");
        });
      });
      ["dragleave", "drop"].forEach(function (evName) {
        resumeDrop.addEventListener(evName, function (e) {
          e.preventDefault();
          e.stopPropagation();
          resumeDrop.classList.remove("is-dragover");
        });
      });
      resumeDrop.addEventListener("drop", function (e) {
        var files = e.dataTransfer && e.dataTransfer.files;
        if (files && files[0]) setExternalResumeFile(files[0]);
      });
    }

    $("cons_s1_file_input").onchange = function () {
      handleConsensusFileChange(1);
    };
    $("cons_s2_file_input").onchange = function () {
      handleConsensusFileChange(2);
    };
    updateConsensusFilesUI();
    ["cons_s1_label_input", "cons_s2_label_input"].forEach(function (id) {
      $(id).addEventListener("input", function () {
        $(id).dataset.userEdited = $(id).value.trim() ? "1" : "";
      });
    });
    $("cons_with_yasa_chk").onchange = function () {
      var on = $("cons_with_yasa_chk").checked;
      $("cons_auto_resolve_chk").disabled = !on;
      if (!on) $("cons_auto_resolve_chk").checked = false;
    };

    $("run_auto_btn").onclick = function () { startScoring("auto"); };
    $("start_manual_btn").onclick = function () { startScoring("manual"); };
    $("resume_btn").onclick = function () { startScoring("resume"); };
    $("run_consensus_btn").onclick = function () { startScoring("consensus"); };
    $("cons_accept_s1_btn").onclick = function () { acceptConsensusScorer(1); };
    $("cons_accept_s2_btn").onclick = function () { acceptConsensusScorer(2); };

    $("btn_prev_flag").onclick = function () {
      if (!state.session) return;
      var fl = state.session.jump_indices || [];
      if (!fl.length) return;
      var cur = state.activeEp;
      var tgt = fl[fl.length - 1];
      for (var i = fl.length - 1; i >= 0; i--) { if (fl[i] < cur) { tgt = fl[i]; break; } }
      jumpSingle(tgt, { animate: true });
    };
    $("btn_next_flag").onclick = function () {
      if (!state.session) return;
      var fl = state.session.jump_indices || [];
      if (!fl.length) return;
      var cur = state.activeEp;
      var tgt = fl[0];
      for (var i = 0; i < fl.length; i++) { if (fl[i] > cur) { tgt = fl[i]; break; } }
      jumpSingle(tgt, { animate: true });
    };
    $("btn_prev_ep").onclick = function () { jumpSingle(state.activeEp - 1, { animate: true }); };
    $("btn_next_ep").onclick = function () { jumpSingle(state.activeEp + 1, { animate: true }); };
    $("btn_unselect").onclick = unselectEpochs;

    $("btn_stage_w").onclick = function () { applyStage("W"); };
    $("btn_stage_n1").onclick = function () { applyStage("N1"); };
    $("btn_stage_n2").onclick = function () { applyStage("N2"); };
    $("btn_stage_n3").onclick = function () { applyStage("N3"); };
    $("btn_stage_s4").onclick = function () { applyStage("S4"); };
    $("btn_stage_rem").onclick = function () { applyStage("REM"); };
    $("btn_stage_art").onclick = function () { applyStage("ART"); };
    $("btn_toggle_ma").onclick = toggleMa;
    $("btn_revert").onclick = revertLast;
    $("btn_clear_all").onclick = clearAllEdits;

    $("chk_auto_advance").onchange = function () {
      state.autoAdvance = $("chk_auto_advance").checked;
      syncWavePrefetchTargets();
    };
    $("chk_show_all").onchange = function () {
      if (!state.session) return;
      state.showAll = $("chk_show_all").checked;
      if (!state.showAll) {
        var ep = state.session.epochs;
        state.selectedEps = state.selectedEps.filter(function (i) {
          return ep.is_flagged[i] || ep.final_stage[i] === "ART" || ep.has_ma[i];
        });
      }
      hypnoView.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, false);
      updateSummaryAndSidebar();
      updateToolbarState();
    };

    $("onera_fs_btn").onclick = toggleFS;
    $("onera_keys_btn").onclick = function () {
      state.showKeys = !state.showKeys;
      syncFSUI();
    };

    var onFsChange = function () {
      if (!getFsEl() && state.isFS) {
        state.isFS = false;
        syncFSUI();
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);

    // Capture phase intercepts scoring shortcuts before focused buttons or sliders consume them.
    window.addEventListener("keydown", function (e) {
      var modalEl = $("how_it_works_modal");
      if (e.key === "Escape" && modalEl && !modalEl.classList.contains("hidden")) {
        e.preventDefault();
        closeHowItWorks();
        return;
      }
      var scoringModalEl = $("scoring_how_modal");
      if (e.key === "Escape" && scoringModalEl && !scoringModalEl.classList.contains("hidden")) {
        e.preventDefault();
        closeScoringHowModal();
        return;
      }
      var updateModalEl = $("update_modal");
      if (e.key === "Escape" && updateModalEl && !updateModalEl.classList.contains("hidden")) {
        e.preventDefault();
        closeUpdateModal();
        return;
      }
      if (e.key === "Escape" && _hypnoImgMenuState.el && !_hypnoImgMenuState.el.classList.contains("hidden")) {
        e.preventDefault();
        closeHypnoImgExportMenu();
        return;
      }
      if (e.key === "Escape" && waveView && waveView.hasRuler && waveView.hasRuler()) {
        e.preventDefault();
        waveView.clearRuler();
        return;
      }
      if (e.key === "Escape" && state.isFS && !getFsEl()) {
        state.isFS = false;
        if (hasNativeFs()) {
          try { window.pywebview.api.set_fullscreen(false); } catch (err) {}
        }
        syncFSUI();
        return;
      }
      if (!state.session) return;
      var tg = (e.target && e.target.tagName || "").toUpperCase();
      if (tg === "TEXTAREA" || tg === "SELECT") return;
      if (tg === "INPUT") {
        var tp = (e.target.type || "text").toLowerCase();
        if (tp !== "checkbox" && tp !== "radio" && tp !== "button" && tp !== "range" && tp !== "submit" && tp !== "reset") return;
      }
      if (e.target && e.target.isContentEditable) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
        e.preventDefault();
        revertLast();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Check both e.code and e.key so numpad and non-US layouts (e.g. AZERTY) work reliably.
      var c = e.code || "", k = e.key || "";
      var act = null;
      if (c === "Digit0" || c === "Numpad0" || k === "0") act = "W";
      else if (c === "Digit1" || c === "Numpad1" || k === "1") act = "N1";
      else if (c === "Digit2" || c === "Numpad2" || k === "2") act = "N2";
      else if (c === "Digit3" || c === "Numpad3" || k === "3") act = "N3";
      else if (c === "Digit5" || c === "Numpad5" || k === "5") act = "REM";
      else if (c === "KeyF" || k === "f" || k === "F") act = "ART";
      else if (c === "KeyG" || k === "g" || k === "G") act = "MA";
      else if (c === "KeyX" || k === "x" || k === "X") act = "UNSELECT";
      else if (c === "Backspace" || k === "Backspace") act = "REVERT";
      else if (c === "ArrowLeft" || k === "ArrowLeft") act = "PREV";
      else if (c === "ArrowRight" || k === "ArrowRight") act = "NEXT";
      else if (c === "ArrowUp" || k === "ArrowUp") act = "AMP_UP";
      else if (c === "ArrowDown" || k === "ArrowDown") act = "AMP_DOWN";
      if (!act) return;
      if (e.repeat && act !== "PREV" && act !== "NEXT" && act !== "AMP_UP" && act !== "AMP_DOWN") return;

      e.preventDefault();
      if (act === "PREV") jumpSingle(state.activeEp - 1, { animate: true });
      else if (act === "NEXT") jumpSingle(state.activeEp + 1, { animate: true });
      // Smaller full-scale uV zooms traces taller, so AMP_UP steps -1 and AMP_DOWN steps +1.
      else if (act === "AMP_UP") { if (waveView) waveView.stepAmpScale(-1); }
      else if (act === "AMP_DOWN") { if (waveView) waveView.stepAmpScale(1); }
      else if (act === "REVERT") { if (state.session.can_undo) revertLast(); }
      else if (act === "UNSELECT") unselectEpochs();
      else if (act === "MA") toggleMa();
      else applyStage(act);
    }, true);

    $("export_format_select").onchange = syncExportFormatFields;
    document.querySelectorAll('input[name="notation_radio"]').forEach(function (radEl) {
      radEl.addEventListener("change", updateExportNotationNote);
    });
    $("export_preview_btn").onclick = function () {
      var payload = getExportPayload();
      state.editQueue.then(function () {
        return apiJson("/api/export/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
      }).then(function (res) {
        showExportUnscored(res.n_unscored, res.fmt_key);
        if (typeof res.n_unresolved_conflicts === "number") {
          updateExportConflictCallout(res.n_unresolved_conflicts, res.s1_label);
        }
        var st = $("export_status_callout");
        st.className = "onera-callout is-info";
        st.textContent = "Target: " + res.target_path + " (" + res.n_rows + " rows)";
        st.classList.remove("hidden");
        $("export_download_btn").classList.remove("hidden");
        $("export_preview_pre").textContent = res.preview;
        $("export_preview_pre").classList.remove("hidden");
        if (Array.isArray(res.saved_scorings) && state.recMeta) {
          state.recMeta.saved_scorings = res.saved_scorings;
          renderSavedScorings(res.saved_scorings);
        }
      }).catch(function (err) {
        var st = $("export_status_callout");
        st.className = "onera-callout is-danger";
        st.textContent = "❌ Preview failed: " + err.message;
        st.classList.remove("hidden");
      });
    };

    $("export_save_btn").onclick = function () {
      var payload = getExportPayload();
      state.editQueue.then(function () {
        return apiJson("/api/export/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
      }).then(function (res) {
        showExportUnscored(res.n_unscored, payload.fmt_key);
        if (typeof res.n_unresolved_conflicts === "number") {
          updateExportConflictCallout(res.n_unresolved_conflicts, res.s1_label);
        }
        var st = $("export_status_callout");
        st.className = "onera-callout is-success";
        var sideNote = res.sidecar_relpath ? (" (session state saved to " + res.sidecar_relpath + ")") : "";
        st.textContent = "✅ Saved " + res.n_rows + " rows to: " + res.target_path + sideNote;
        st.classList.remove("hidden");
        $("export_preview_pre").textContent = res.preview;
        $("export_preview_pre").classList.remove("hidden");
        if (Array.isArray(res.saved_scorings) && state.recMeta) {
          state.recMeta.saved_scorings = res.saved_scorings;
          renderSavedScorings(res.saved_scorings);
        }
      }).catch(function (err) {
        var st = $("export_status_callout");
        st.className = "onera-callout is-danger";
        st.textContent = "❌ Failed to save: " + err.message;
        st.classList.remove("hidden");
      });
    };

    $("export_download_btn").onclick = function () {
      var payload = getExportPayload();
      state.editQueue.then(function () {
        return fetch("/api/export/download", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
      }).then(function (res) {
        if (!res.ok) throw new Error("Download failed (" + res.status + ")");
        var cd = res.headers.get("Content-Disposition") || "";
        var m = cd.match(/filename="([^"]+)"/);
        var fname = m ? m[1] : (payload.filename || "hypnogram.txt");
        return res.blob().then(function (blob) { return { blob: blob, fname: fname }; });
      }).then(function (obj) {
        downloadBlob(obj.blob, obj.fname);
      }).catch(function (err) {
        alert(err.message);
      });
    };

    var _hypnoImgMenuState = { el: null, activeBtn: null, docBound: false };

    function themeDisplayName(theme) {
      if (theme === "night") return "Night (Twilight Blue)";
      if (theme === "dark") return "Dark OLED (#000000)";
      return "Light";
    }

    function closeHypnoImgExportMenu() {
      if (_hypnoImgMenuState.el) _hypnoImgMenuState.el.classList.add("hidden");
      if (_hypnoImgMenuState.activeBtn) {
        _hypnoImgMenuState.activeBtn.setAttribute("aria-expanded", "false");
      }
      _hypnoImgMenuState.activeBtn = null;
    }

    function positionHypnoImgExportMenu(menu, btnEl) {
      if (!menu || menu.classList.contains("hidden") || !btnEl) return;
      var rect = btnEl.getBoundingClientRect();
      var mw = menu.offsetWidth || 266;
      var mh = menu.offsetHeight || 228;
      var left = Math.max(8, Math.min(window.innerWidth - mw - 8, rect.right - mw));
      var top = rect.bottom + 6;
      if (top + mh > window.innerHeight - 8 && rect.top - mh - 6 > 8) {
        top = rect.top - mh - 6;
      }
      menu.style.left = left + "px";
      menu.style.top = top + "px";
    }

    function updateHypnoImgMarkerCountLbl(menu) {
      var lblEl = menu.querySelector("#hyp_img_marker_picker_lbl");
      if (!lblEl) return;
      var markers = (state.session && state.session.event_markers) || [];
      if (!markers.length) {
        lblEl.textContent = "Markers to display:";
        return;
      }
      var selCount = 0;
      if (state.hypnoImgSelectedMarkers instanceof Set) {
        markers.forEach(function (m) {
          if (state.hypnoImgSelectedMarkers.has(m.label)) selCount++;
        });
      }
      lblEl.textContent = "Markers to display (" + selCount + "/" + markers.length + "):";
    }

    function renderHypnoImgMarkerPicker(menu) {
      var picker = menu.querySelector("#hyp_img_marker_picker");
      var listEl = menu.querySelector("#hyp_img_marker_list");
      if (!picker || !listEl) return;
      var show = Boolean(state.hypnoImgShowEvents);
      picker.classList.toggle("hidden", !show);
      if (!show) return;

      var markers = (state.session && state.session.event_markers) || [];
      if (!(state.hypnoImgSelectedMarkers instanceof Set)) {
        state.hypnoImgSelectedMarkers = new Set(markers.map(function (m) { return m.label; }));
      }
      updateHypnoImgMarkerCountLbl(menu);
      listEl.innerHTML = "";
      if (!markers.length) {
        var emptyEl = document.createElement("div");
        emptyEl.className = "fig-marker-empty";
        emptyEl.textContent = "No event markers in this recording.";
        listEl.appendChild(emptyEl);
        return;
      }
      markers.forEach(function (m) {
        var row = document.createElement("label");
        row.className = "fig-marker-row";
        row.title = m.label + " (" + m.count + ")";

        var cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = state.hypnoImgSelectedMarkers.has(m.label);
        cb.onchange = function () {
          if (cb.checked) state.hypnoImgSelectedMarkers.add(m.label);
          else state.hypnoImgSelectedMarkers.delete(m.label);
          updateHypnoImgMarkerCountLbl(menu);
        };

        var nameSpan = document.createElement("span");
        nameSpan.className = "fig-marker-name";
        nameSpan.textContent = m.label;

        var cntSpan = document.createElement("span");
        cntSpan.className = "fig-marker-cnt";
        cntSpan.textContent = "(" + m.count + ")";

        row.appendChild(cb);
        row.appendChild(nameSpan);
        row.appendChild(cntSpan);
        listEl.appendChild(row);
      });
    }

    function syncHypnoImgMenuState(menu) {
      var subEl = menu.querySelector("#hyp_img_theme_sub");
      if (subEl) {
        subEl.textContent = "High-res PNG in active " + themeDisplayName(currentTheme) + " palette";
      }
      var evChk = menu.querySelector("#hyp_img_events_chk");
      if (evChk) evChk.checked = Boolean(state.hypnoImgShowEvents);
      renderHypnoImgMarkerPicker(menu);
      var maChk = menu.querySelector("#hyp_img_ma_chk");
      if (maChk) maChk.checked = Boolean(state.hypnoImgShowMa);
      var maLbl = menu.querySelector("#hyp_img_ma_lbl");
      if (maLbl) {
        var nMa = 0;
        var hasMaArr = (state.session && state.session.epochs && state.session.epochs.has_ma) || [];
        for (var mai = 0; mai < hasMaArr.length; mai++) {
          if (hasMaArr[mai]) nMa++;
        }
        maLbl.textContent = nMa > 0 ? ("Show +MA ticks (" + nMa + ")") : "Show +MA ticks";
      }
      var remChk = menu.querySelector("#hyp_img_rem_chk");
      if (remChk) remChk.checked = Boolean(state.hypnoImgHighlightRem);
      var titleChk = menu.querySelector("#hyp_img_apa_title_chk");
      if (titleChk) titleChk.checked = Boolean(state.hypnoImgIncludeTitle);
    }

    function ensureHypnoImgExportMenu() {
      if (_hypnoImgMenuState.el) return _hypnoImgMenuState.el;
      var menu = document.createElement("div");
      menu.id = "hypno_img_export_menu";
      menu.className = "fig-export-menu hidden";
      menu.setAttribute("role", "menu");
      menu.innerHTML =
        "<button type='button' class='fig-export-item' data-mode='theme_png' role='menuitem'>" +
          "<span>Current Theme PNG</span>" +
          "<span id='hyp_img_theme_sub' class='fig-export-sub'>High-res PNG in active Light palette</span>" +
        "</button>" +
        "<button type='button' class='fig-export-item' data-mode='apa_png' role='menuitem'>" +
          "<span>APA 7th — Publication PNG (300 DPI)</span>" +
          "<span class='fig-export-sub'>Pure white, open axes, publication-ready</span>" +
        "</button>" +
        "<button type='button' class='fig-export-item' data-mode='apa_svg' role='menuitem'>" +
          "<span>APA 7th — Vector SVG</span>" +
          "<span class='fig-export-sub'>Editable vector graphics for manuscripts</span>" +
        "</button>" +
        "<div class='fig-export-divider'></div>" +
        "<label class='fig-export-toggle'>" +
          "<input type='checkbox' id='hyp_img_events_chk' />" +
          "<span>Show event markers</span>" +
        "</label>" +
        "<div id='hyp_img_marker_picker' class='fig-marker-picker hidden'>" +
          "<div class='fig-marker-picker-head'>" +
            "<span id='hyp_img_marker_picker_lbl' class='fig-marker-picker-lbl'>Markers to display:</span>" +
            "<span class='fig-marker-picker-actions'>" +
              "<button type='button' id='hyp_img_markers_all' class='fig-marker-link'>All</button>" +
              "<span class='fig-marker-sep'>/</span>" +
              "<button type='button' id='hyp_img_markers_none' class='fig-marker-link'>None</button>" +
            "</span>" +
          "</div>" +
          "<div id='hyp_img_marker_list' class='fig-marker-list'></div>" +
        "</div>" +
        "<label class='fig-export-toggle'>" +
          "<input type='checkbox' id='hyp_img_ma_chk' />" +
          "<span id='hyp_img_ma_lbl'>Show +MA ticks</span>" +
        "</label>" +
        "<label class='fig-export-toggle'>" +
          "<input type='checkbox' id='hyp_img_rem_chk' />" +
          "<span>Highlight REM</span>" +
        "</label>" +
        "<label class='fig-export-toggle'>" +
          "<input type='checkbox' id='hyp_img_apa_title_chk' />" +
          "<span>Include title in APA export</span>" +
        "</label>";
      document.body.appendChild(menu);

      var evChk = menu.querySelector("#hyp_img_events_chk");
      var pickerEl = menu.querySelector("#hyp_img_marker_picker");
      var allBtn = menu.querySelector("#hyp_img_markers_all");
      var noneBtn = menu.querySelector("#hyp_img_markers_none");
      var maChk = menu.querySelector("#hyp_img_ma_chk");
      var remChk = menu.querySelector("#hyp_img_rem_chk");
      var titleChk = menu.querySelector("#hyp_img_apa_title_chk");
      syncHypnoImgMenuState(menu);

      evChk.onchange = function () {
        state.hypnoImgShowEvents = Boolean(evChk.checked);
        renderHypnoImgMarkerPicker(menu);
        positionHypnoImgExportMenu(menu, _hypnoImgMenuState.activeBtn || $("export_hypno_img_btn"));
      };
      if (pickerEl) {
        pickerEl.onclick = function (ev) { ev.stopPropagation(); };
      }
      if (allBtn) {
        allBtn.onclick = function (ev) {
          ev.stopPropagation();
          var markers = (state.session && state.session.event_markers) || [];
          state.hypnoImgSelectedMarkers = new Set(markers.map(function (m) { return m.label; }));
          renderHypnoImgMarkerPicker(menu);
        };
      }
      if (noneBtn) {
        noneBtn.onclick = function (ev) {
          ev.stopPropagation();
          state.hypnoImgSelectedMarkers = new Set();
          renderHypnoImgMarkerPicker(menu);
        };
      }
      maChk.onchange = function () {
        state.hypnoImgShowMa = Boolean(maChk.checked);
      };
      remChk.onchange = function () {
        state.hypnoImgHighlightRem = Boolean(remChk.checked);
        try { localStorage.setItem("onera-scorer-hypimg-rem", state.hypnoImgHighlightRem ? "1" : "0"); } catch (e) {}
      };
      titleChk.onchange = function () {
        state.hypnoImgIncludeTitle = Boolean(titleChk.checked);
      };

      menu.querySelectorAll(".fig-export-toggle").forEach(function (lbl) {
        lbl.onclick = function (ev) { ev.stopPropagation(); };
      });

      menu.querySelectorAll(".fig-export-item").forEach(function (itemBtn) {
        itemBtn.onclick = function (ev) {
          ev.stopPropagation();
          var mode = itemBtn.dataset.mode || "theme_png";
          var btn = _hypnoImgMenuState.activeBtn || $("export_hypno_img_btn");
          closeHypnoImgExportMenu();
          if (!state.session) return;

          var isApa = mode === "apa_png" || mode === "apa_svg";
          var fmt = mode === "apa_svg" ? "svg" : "png";
          var rad = document.querySelector('input[name="notation_radio"]:checked');
          var useRk = Boolean(rad && rad.value === "RK");
          var stem = state.session.stem || "recording";
          var fallbackName = isApa
            ? (stem + "_hypnogram_APA7." + fmt)
            : (stem + "_hypnogram_" + currentTheme + ".png");

          var prevTxt = btn ? btn.textContent : "";
          if (btn) {
            btn.disabled = true;
            btn.textContent = "Exporting…";
          }

          state.editQueue.then(function () {
            return fetch("/api/export/hypnogram_image", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                style: isApa ? "apa" : "theme",
                theme: currentTheme,
                fmt: fmt,
                show_events: Boolean(state.hypnoImgShowEvents),
                selected_markers: state.hypnoImgShowEvents
                  ? Array.from(state.hypnoImgSelectedMarkers || [])
                  : null,
                show_ma: Boolean(state.hypnoImgShowMa),
                highlight_rem: Boolean(state.hypnoImgHighlightRem),
                include_title: isApa ? Boolean(state.hypnoImgIncludeTitle) : false,
                use_rk: useRk,
                title: state.session.recording_label ? ("Hypnogram — " + state.session.recording_label) : ""
              })
            });
          }).then(function (res) {
            if (!res.ok) {
              return res.json().catch(function () { return {}; }).then(function (d) {
                throw new Error((d && d.detail) || ("Hypnogram image export failed (" + res.status + ")"));
              });
            }
            var cd = res.headers.get("Content-Disposition") || "";
            var m = cd.match(/filename="([^"]+)"/);
            var fname = m ? m[1] : fallbackName;
            return res.blob().then(function (blob) { return { blob: blob, fname: fname }; });
          }).then(function (obj) {
            downloadBlob(obj.blob, obj.fname);
            var stEl = $("export_status_callout");
            if (stEl) {
              stEl.className = "onera-callout is-success";
              stEl.textContent = "✅ Exported clean hypnogram image: " + obj.fname;
              stEl.classList.remove("hidden");
            }
          }).catch(function (err) {
            var stEl = $("export_status_callout");
            if (stEl) {
              stEl.className = "onera-callout is-danger";
              stEl.textContent = "❌ Hypnogram image export failed: " + err.message;
              stEl.classList.remove("hidden");
            }
          }).finally(function () {
            if (btn) {
              btn.disabled = false;
              btn.textContent = prevTxt || "Save Hypnogram Image ▾";
            }
          });
        };
      });

      if (!_hypnoImgMenuState.docBound) {
        _hypnoImgMenuState.docBound = true;
        document.addEventListener("click", function (ev) {
          if (!_hypnoImgMenuState.el || _hypnoImgMenuState.el.classList.contains("hidden")) return;
          if (_hypnoImgMenuState.el.contains(ev.target)) return;
          if (_hypnoImgMenuState.activeBtn && _hypnoImgMenuState.activeBtn.contains(ev.target)) return;
          closeHypnoImgExportMenu();
        });
        window.addEventListener("resize", closeHypnoImgExportMenu);
        window.addEventListener("scroll", function (ev) {
          if (_hypnoImgMenuState.el && ev && ev.target && _hypnoImgMenuState.el.contains(ev.target)) return;
          closeHypnoImgExportMenu();
        }, true);
      }

      _hypnoImgMenuState.el = menu;
      return menu;
    }

    if ($("export_hypno_img_btn")) {
      $("export_hypno_img_btn").onclick = function (ev) {
        ev.stopPropagation();
        var btnEl = $("export_hypno_img_btn");
        var menu = ensureHypnoImgExportMenu();
        var isSameOpen = _hypnoImgMenuState.activeBtn === btnEl && !menu.classList.contains("hidden");
        if (isSameOpen) {
          closeHypnoImgExportMenu();
          return;
        }
        _hypnoImgMenuState.activeBtn = btnEl;
        btnEl.setAttribute("aria-expanded", "true");
        syncHypnoImgMenuState(menu);

        menu.classList.remove("hidden");
        positionHypnoImgExportMenu(menu, btnEl);
      };
    }

    apiJson("/api/state").then(function (initSt) {
      if (initSt.version && $("about_version_pill")) {
        $("about_version_pill").textContent = "v" + initSt.version;
        $("about_version_pill").classList.remove("hidden");
      }
      if (initSt.data_dir) $("data_dir_input").value = initSt.data_dir;
      if (initSt.output_dir) $("output_dir_input").value = initSt.output_dir;
      if (initSt.scanned && initSt.recordings && initSt.recordings.length) {
        $("recording_selector_row").classList.remove("hidden");
        $("scan_callout").className = "onera-callout is-info";
        $("scan_callout").innerHTML = "Found <strong>" + initSt.recordings.length + "</strong> recording(s).";
        var selKey = initSt.selected_recording ? initSt.selected_recording.recording_key : initSt.recordings[0];
        recCombo.setOptions(initSt.recordings, selKey);
        if (initSt.selected_recording) renderRecordingMeta(initSt.selected_recording);
        else if (selKey) selectRecording(selKey);
      } else if (initSt.saved_path_missing) {
        $("scan_callout").className = "onera-callout";
        $("scan_callout").textContent = "Saved folder was not found on disk. Update the paths above and click Scan & Load Directories.";
      }
      if (initSt.has_session) {
        apiJson("/api/session").then(applySession).catch(function () {});
      }
    }).catch(function () {});

    apiJson("/api/update-check").then(function (info) {
      if (!info || !info.available || !info.latest_version) return;
      if ($("update_pill_label")) {
        $("update_pill_label").textContent = "Update v" + info.latest_version + " available";
      }
      if ($("update_cur_ver")) {
        $("update_cur_ver").textContent = "v" + (info.current_version || "0.0.0");
      }
      if ($("update_lat_ver")) {
        $("update_lat_ver").textContent = "v" + info.latest_version;
      }
      if ($("update_release_link") && info.release_url) {
        $("update_release_link").href = info.release_url;
      }
      if ($("update_available_pill")) {
        $("update_available_pill").classList.remove("hidden");
      }
    }).catch(function () {});
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
