/* Onera SleepScorer Setup, Recording Discovery, Saved Sessions & Consensus Configuration.
 * Must load after /shared/ui_common.js and before app_session.js, app_export.js, and app.js.
 * Initializes window.OneraScorer (`S`), shared state/views/widgets, stage constants, and window.__oneraApplyTheme. */
(function (global) {
  "use strict";

  var C = global.OneraCommon;
  var $ = C.$;
  var escHtml = C.escHtml;
  var downloadBlob = C.downloadBlob;
  var apiJson = C.apiJson;
  var hasNativeFs = C.hasNativeFs;

  var views = { hypno: null, wave: null };
  var widgets = { recCombo: null, refMs: null, visualMs: null, customEegMs: null };

  // Initialize shared SleepScorer module namespace populated across app_*.js files.
  var S = global.OneraScorer = {
    C: C,
    $: $,
    escHtml: escHtml,
    downloadBlob: downloadBlob,
    apiJson: apiJson,
    hasNativeFs: hasNativeFs,
    currentTheme: C.detectInitialTheme(),
    customEegTouched: false,
    views: views,
    widgets: widgets
  };

  // STAGE_ORDER matches YASA's 5-element probability vector; PROB_DISPLAY_INDICES reorders bars
  // top-to-bottom like the hypnogram (W, REM, N1, N2, N3); STAGE_Y_MAP merges N3 and R&K S4 onto 0.0.
  var STAGE_ORDER = ["W", "N1", "N2", "N3", "REM"];
  var PROB_DISPLAY_INDICES = [0, 4, 1, 2, 3]; // Hypnogram order: W, REM, N1, N2, N3
  var STAGE_Y_MAP = { N3: 0.0, S4: 0.0, N2: 1.0, N1: 2.0, REM: 3.0, W: 4.0 };

  /**
   * Format an elapsed duration in seconds (clamped >= 0, rounded) as "HH:MM:SS".
   * @param {number} totalSec Duration in seconds.
   * @returns {string}
   */
  function formatHms(totalSec) {
    var sec = Math.max(0, Math.round(Number(totalSec) || 0));
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }


  /**
   * Apply a theme ("light" | "night" | "dark"), update the toggle button to show the next theme,
   * and propagate the palette to persistent hypnogram and waveform views.
   * @param {string} theme Target theme identifier.
   * @param {boolean} [persist] Persist to localStorage and notify Hub pywebview.
   * @param {boolean} [fromHub] True when pushed from Hub to avoid pywebview echo loops.
   * @param {boolean} [animate] True to run the ~480ms cross-theme animation.
   */
  function applyTheme(theme, persist, fromHub, animate) {
    S.currentTheme = C.applyThemeDom(theme, persist, fromHub, {
      animate: Boolean(animate),
      onThemeApplied: function (applied) {
        S.currentTheme = applied;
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
        if (views.hypno) views.hypno.setTheme(applied);
        if (views.wave) views.wave.setTheme(applied);
      }
    });
  }

  /**
   * Global theme sync hook invoked by Onera Hub via pywebview.evaluate_js.
   * @param {string} theme Target theme identifier.
   */
  global.__oneraApplyTheme = function (theme) {
    applyTheme(theme, true, true, true);
  };

  /**
   * Advance to the next theme in cycle and persist the choice.
   */
  function cycleTheme() {
    applyTheme(C.nextTheme(S.currentTheme), true, false, true);
  }

  /**
   * Create a searchable single-select dropdown inside `containerEl`.
   * @param {HTMLElement} containerEl Host container element.
   * @param {function(string): void} [onSelect] Selection callback.
   * @returns {{setOptions: function(string[], string=): void, getValue: function(): string}}
   */
  function createComboBox(containerEl, onSelect) {
    return C.createComboBox(containerEl, onSelect);
  }

  /**
   * Create a chip-based channel multi-select inside `containerEl`.
   * @param {HTMLElement} containerEl Host container element.
   * @param {function(string[]): void} [onChange] Change callback.
   * @returns {{setOptions: function(string[], string[]=): void, setSelected: function(string[]): void, getSelected: function(): string[], getValues: function(): string[]}}
   */
  function createMultiSelect(containerEl, onChange) {
    return C.createMultiSelect(containerEl, onChange, {
      searchPlaceholder: "Filter channels...",
      emptyRemainingText: "No more channels",
      emptyAllText: "No more channels",
      emptyFontSize: "12px",
      closeOnSetOptions: true
    });
  }


  var state = {
    recMeta: null,
    ignorePairs: [["", ""]],
    savedScorings: [],
    resumeFile: null,
    selectedSavedId: "",
    consFileMeta: { s1: null, s2: null },
    // Monotonic tokens drop stale FileReader completions if a user swaps consensus files mid-read.
    consReadSeq: { s1: 0, s2: 0 },
    session: null,
    activeEp: 0,
    selectedEps: [],
    showAll: false,
    autoAdvance: true,
    isFS: false,
    showKeys: false,
    progressES: null,
    // Session & optimistic edit concurrency controls:
    // sessionGen cancels stale async responses; editQueue serializes server undo-stack mutations;
    // epochEditSeq/pendingEdits prevent stale server patches from overwriting newer local edits.
    sessionGen: 0,
    editQueue: Promise.resolve(),
    editSeq: 0,
    pendingEdits: 0,
    epochEditSeq: {},
    localUndoStack: [],
    serverHadPreexistingUndo: false,
    maReviewedSet: new Set(),
    unsavedChanges: false,
    unsavedDiscardedForRecKey: null,
    savingExport: false,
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


  /**
   * Update CSS `--slider-pct` (0.0%–100.0%) on `#confidence_slider` for filled track styling.
   */
  function syncConfidenceSliderTrack() {
    var sl = $("confidence_slider");
    if (!sl) return;
    var min = Number(sl.min || 0), max = Number(sl.max || 100), val = Number(sl.value || 60);
    var pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    sl.style.setProperty("--slider-pct", pct.toFixed(1) + "%");
  }

  /**
   * Enable/disable multi-electrode consensus controls and lazily seed custom EEG channels until user-edited.
   */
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
    if (isCustom && !S.customEegTouched && widgets.customEegMs && !widgets.customEegMs.getValues().length && state.recMeta && state.recMeta.defaults) {
      var defs = state.recMeta.defaults;
      widgets.customEegMs.setOptions(defs.eeg_candidates || (state.recMeta.ch_names || []), defs.custom_eegs || []);
    }
  }

  /**
   * Rebuild `<select>` options from `opts`, optionally prepending an empty-value `noneLabel`.
   * @param {HTMLSelectElement} selEl Target select element.
   * @param {string[]} opts Option values/labels.
   * @param {string} [selectedVal] Preferred selected value.
   * @param {string|null} [noneLabel] Optional empty-value placeholder label.
   */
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

  /**
   * Render Start/Stop marker `<select>` pairs for `state.ignorePairs` and refresh marker pills.
   */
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

  /**
   * Render `#recording_marker_pills`, tagging active LightsOff and Ignore Pair endpoints.
   */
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

  /**
   * Populate setup section controls, channel defaults, and saved scorings from recording metadata `rec`.
   * @param {Object} rec Serialized recording metadata from `POST /api/recording/select`.
   */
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

    widgets.refMs.setOptions(allChs, defs.refs || []);
    fillSelect($("primary_eeg_select"), eegCands, defs.primary_eeg || "", null);
    fillSelect($("eog_select"), allChs, defs.eog || "", "(None)");
    fillSelect($("emg_select"), allChs, defs.emg || "", "(None)");
    widgets.visualMs.setOptions(nonRef, defs.visual_chs || []);
    S.customEegTouched = false;
    widgets.customEegMs.setOptions(eegCands, defs.custom_eegs || []);
    syncConsensusUI();
    renderSavedScorings(rec.saved_scorings || []);
    updateConsensusFilesUI();
  }

  var RESUME_DROP_HINT = "Or drop .Markers / .vmrk / .tsv / .csv / .txt / .json";

  /**
   * Restore YASA channel/reference/threshold (`30–99%`) settings from a saved sidecar `yasa_config`.
   * @param {Object} ycfg Saved `{refs?, active_eegs?, eog?, emg?, thresh?}` config.
   * @returns {boolean} True if at least one setting was applied.
   */
  function applyYasaConfigFromSidecar(ycfg) {
    if (!ycfg || !state.recMeta) return false;
    var allChs = state.recMeta.ch_names || [];
    var defs = state.recMeta.defaults || {};
    var eegCands = defs.eeg_candidates || allChs;
    var changed = false;

    if (Array.isArray(ycfg.refs)) {
      var validRefs = ycfg.refs.filter(function (c) { return allChs.indexOf(c) >= 0; });
      widgets.refMs.setOptions(allChs, validRefs);
      changed = true;
    }

    var activeEegs = Array.isArray(ycfg.active_eegs)
      ? ycfg.active_eegs.filter(function (c) { return allChs.indexOf(c) >= 0; })
      : [];
    if (activeEegs.length > 1) {
      $("multi_electrode_chk").checked = true;
      var sortedActive = activeEegs.slice().sort().join("|");
      // List preset channel arrays in alphabetical order so they match sortedActive regardless of sidecar order.
      var presetDefs = [
        ["Central [C3, C4]", ["C3", "C4"]],
        ["Frontal-Central Pair [F3, C4]", ["C4", "F3"]],
        ["Frontal-Central Quad [F3, F4, C3, C4]", ["C3", "C4", "F3", "F4"]]
      ];
      var matchedPreset = "Custom EEG Channels";
      for (var pi = 0; pi < presetDefs.length; pi++) {
        if (presetDefs[pi][1].join("|") === sortedActive) {
          matchedPreset = presetDefs[pi][0];
          break;
        }
      }
      $("preset_select").value = matchedPreset;
      S.customEegTouched = true;
      widgets.customEegMs.setOptions(eegCands, activeEegs);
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

  /** Select the Resume mode radio (`true` = Automated YASA overlay, `false` = Manual direct edit). */
  function setResumeModeRadio(useYasa) {
    var yasa = Boolean(useYasa);
    if ($("resume_mode_yasa")) $("resume_mode_yasa").checked = yasa;
    if ($("resume_mode_manual")) $("resume_mode_manual").checked = !yasa;
  }

  /**
   * Sync Resume mode radios, metadata summary, and Restore YASA Channels button for the chosen saved scoring.
   * @param {boolean} applyChannels Whether to overwrite current channel selectors with the sidecar's YASA config.
   */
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
      setResumeModeRadio(true);
      return;
    }

    var isAutoMode = item.scoring_mode !== "manual";
    setResumeModeRadio(isAutoMode);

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

  /**
   * Populate `#resume_saved_select` from discovered saved scorings while keeping external file state clear.
   * @param {Array<Object>} list Discovered saved scoring summaries from recording metadata.
   */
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
      setResumeModeRadio(true);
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
    // Keep freshly detected channel defaults intact until the user clicks Restore or picks another session.
    syncResumeSelectedUI(false);
  }

  /**
   * Store a browsed/dropped external resume file and auto-configure Resume mode (parsing `.json` sidecars).
   * @param {File|null} file Selected scoring file or null to clear.
   */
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
            var isAuto = parsed.scoring_mode !== "manual";
            setResumeModeRadio(isAuto);
            if (parsed.yasa_config) applyYasaConfigFromSidecar(parsed.yasa_config);
          }
        } catch (e) {}
      };
      reader.readAsText(file);
    } else {
      setResumeModeRadio(true);
    }
  }

  /**
   * Update live inline directory-collision warning banners in Section 1 (Import) and Section 4 (Export).
   */
  function syncDirCollisionWarnings() {
    var dataEl = $("data_dir_input");
    var importSrcs = [{
      label: "raw data folder",
      getValue: function () { return dataEl ? dataEl.value : ""; }
    }];
    C.updateDirCollisionBanner($("import_dir_warn_banner"), {
      outputInputEl: $("output_dir_input"),
      inputSources: importSrcs,
      examplesText: "<code>.vmrk</code> or <code>.Markers</code>",
      onRedirect: function (newDir) {
        var expEl = $("export_dir_input");
        if (expEl && dataEl && C.normalizeComparablePath(expEl.value) === C.normalizeComparablePath(dataEl.value)) {
          expEl.value = newDir;
        }
        syncDirCollisionWarnings();
      }
    });
    C.updateDirCollisionBanner($("export_dir_warn_banner"), {
      outputInputEl: $("export_dir_input"),
      inputSources: importSrcs,
      examplesText: "<code>.vmrk</code> or <code>.Markers</code>",
      onRedirect: function () {
        syncDirCollisionWarnings();
      }
    });
  }

  /**
   * Prompt to confirm discarding unsaved scoring edits before destructive actions.
   * @param {string} actionDesc Description of the action about to discard edits.
   * @param {string} [confirmText] Confirm button label.
   * @returns {Promise<boolean>}
   */
  function confirmDiscardUnsavedChanges(actionDesc, confirmText) {
    if (!state.session || !state.unsavedChanges) return Promise.resolve(true);
    return C.confirmAction({
      title: "Unsaved Scoring Edits",
      message: actionDesc + " will discard your unsaved stage/+MA edits in the current session. Export first or continue to discard them.",
      severity: "warn",
      confirmText: confirmText || "Discard & Continue",
      cancelText: "Keep Editing"
    });
  }

  /**
   * Load recording metadata for `recKey` via `POST /api/recording/select`.
   * @param {string} recKey Catalog key returned by `/api/scan`.
   * @param {{skipUnsavedCheck?: boolean}} [opts] Optional flags.
   */
  function selectRecording(recKey, opts) {
    if (!recKey) return;
    var prevKey = state.recMeta ? state.recMeta.recording_key : "";
    var doLoad = function () {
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
    };
    if (!(opts && opts.skipUnsavedCheck) && state.session && state.unsavedChanges && prevKey && recKey !== prevKey) {
      confirmDiscardUnsavedChanges("Loading a different recording", "Discard & Load Recording").then(function (ok) {
        if (!ok) {
          if (widgets.recCombo && typeof widgets.recCombo.setValue === "function") {
            widgets.recCombo.setValue(prevKey);
          }
          return;
        }
        state.unsavedDiscardedForRecKey = recKey;
        doLoad();
      });
      return;
    }
    doLoad();
  }

  /**
   * Scan data/output directories via `POST /api/scan`, update recording combobox, and auto-select first entry.
   * @param {{skipUnsavedCheck?: boolean}} [opts] Optional flags.
   */
  function scanDirectories(opts) {
    var cleanOpts = (opts && typeof opts === "object" && !(opts instanceof Event)) ? opts : {};
    var doScan = function () {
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
          syncDirCollisionWarnings();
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
          widgets.recCombo.setOptions(recs, recs[0] || "");
          if (recs.length) {
            state.unsavedDiscardedForRecKey = recs[0];
            selectRecording(recs[0], { skipUnsavedCheck: true });
          }
        })
        .catch(function (err) {
          callout.className = "onera-callout is-danger";
          callout.textContent = "❌ " + err.message;
        });
    };
    if (!cleanOpts.skipUnsavedCheck && state.session && state.unsavedChanges) {
      confirmDiscardUnsavedChanges("Scanning a new directory", "Discard & Scan").then(function (ok) {
        if (ok) doScan();
      });
      return;
    }
    doScan();
  }

  /**
   * Strip `.onera.json` or a single trailing extension from a scoring filename.
   * @param {string} name Filename string.
   * @returns {string}
   */
  function stripScoringExt(name) {
    var s = String(name || "").trim();
    if (/\.onera\.json$/i.test(s)) return s.slice(0, -11);
    return s.replace(/\.[^.]+$/, "");
  }

  /**
   * Infer short distinguishing scorer labels (<=24 chars) from two filenames by trimming shared delimiter-aligned affixes.
   * @param {string} name1 Scorer 1 filename.
   * @param {string} name2 Scorer 2 filename.
   * @returns {string[]} 2-element label tuple (falls back to `["Scorer 1", "Scorer 2"]`).
   */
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

  /**
   * Check whether either consensus scorer file input currently has a file selected.
   * @returns {boolean}
   */
  function hasSelectedConsensusFiles() {
    var s1 = $("cons_s1_file_input");
    var s2 = $("cons_s2_file_input");
    var f1 = s1 && s1.files && s1.files.length > 0;
    var f2 = s2 && s2.files && s2.files.length > 0;
    return Boolean(f1 || f2);
  }

  /**
   * Expand or collapse `#consensus_mode_card` and sync ARIA/inert attributes.
   * @param {boolean} expanded True to expand.
   */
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

  /**
   * Auto-populate consensus scorer labels from filenames when both files are present and not user-edited.
   */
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

  /**
   * Parse a single scoring token (stripping "Sleep stage" / "+MA") into a canonical stage or null.
   * @param {*} rawTok Raw stage token.
   * @returns {string|null}
   */
  function _parseClientStageToken(rawTok) {
    var s = String(rawTok == null ? "" : rawTok).trim();
    s = s.replace(/^Sleep\s*stage\s*[:\s]+/i, "").trim();
    s = s.replace(/\s*\+\s*MA\s*$/i, "").trim();
    if (!s) return null;
    return _CLIENT_STAGE_ALIASES[s.toUpperCase()] || null;
  }

  /**
   * Middle-truncate `name` with "..." (default maxLen 24) while preserving the trailing extension.
   * @param {string} name Filename string.
   * @param {number} [maxLen=24] Maximum displayed length.
   * @returns {string}
   */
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

  /**
   * Fast heuristic client-side epoch counter for `.json`, `.tsv`, `.csv`, `.Markers`/`.vmrk`, and `.txt`.
   * Used for pre-run UI badges/mismatch hints; the backend performs authoritative parsing on submit.
   * @param {string} filename Source filename.
   * @param {string} rawText UTF-8 file text.
   * @returns {number} Estimated epoch count (throws on invalid JSON).
   */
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

  /**
   * Render status pill, middle-truncated filename, and epoch count badge for consensus slot `1` or `2`.
   * @param {1|2} slotNum Consensus scorer slot.
   * @param {File|null} file Selected file or null.
   * @param {Object|null} meta Parsed `{name, epochs, error}` summary.
   */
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

  /**
   * Refresh both consensus file slots, highlight `#run_consensus_btn` when ready, and show unreadable/mismatch warnings.
   */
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

  /**
   * Handle consensus file input change for slot `1` or `2` and asynchronously count epochs via FileReader.
   * @param {1|2} slotNum Consensus scorer slot.
   */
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

  /**
   * Smooth-scroll `#progress_section` into viewport center on the next animation frame.
   */
  function scrollToProgressBar() {
    requestAnimationFrame(function () {
      var el = $("progress_section");
      if (el && !el.classList.contains("hidden") && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }

  /**
   * Scroll to the top of `#workspace_section` with a small comfortable top margin.
   * @param {"smooth"|"instant"} [behavior="smooth"] Scroll behavior.
   * @param {number} [topMargin=14] Top breathing room in CSS pixels.
   */
  function scrollToWorkspace(behavior, topMargin) {
    var el = $("workspace_section");
    if (!el || el.classList.contains("hidden") || state.isFS) return;
    var margin = typeof topMargin === "number" ? topMargin : 14;
    var rect = el.getBoundingClientRect();
    var targetY = Math.max(0, Math.round((window.scrollY || window.pageYOffset || 0) + rect.top - margin));
    if (typeof window.scrollTo === "function") {
      try {
        window.scrollTo({ top: targetY, behavior: behavior || "smooth" });
      } catch (e) {
        window.scrollTo(0, targetY);
      }
    }
  }

  /**
   * Validate setup inputs, submit `POST /api/score/start`, stream progress via SSE (with status fallback),
   * and hydrate the workspace via `GET /api/session`.
   * @param {"auto"|"manual"|"resume"|"consensus"} mode Scoring run mode.
   * @param {{skipUnsavedCheck?: boolean}} [opts] Optional flags.
   */
  function startScoring(mode, opts) {
    if (!state.recMeta) return;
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

    var curRecKey = state.recMeta ? state.recMeta.recording_key : null;
    if (!(opts && opts.skipUnsavedCheck) && state.session && state.unsavedChanges && state.unsavedDiscardedForRecKey !== curRecKey) {
      var modeLabel = mode === "auto"
        ? "Re-running automated YASA scoring"
        : (mode === "manual"
          ? "Starting manual scoring"
          : (mode === "resume" ? "Resuming a saved scoring file" : "Starting Two-Scorer Consensus"));
      confirmDiscardUnsavedChanges(modeLabel, "Discard & Continue").then(function (ok) {
        if (ok) startScoring(mode, { skipUnsavedCheck: true });
      });
      return;
    }

    if (state.progressES) {
      try { state.progressES.close(); } catch (e) {}
      state.progressES = null;
    }

    var withYasa = $("cons_with_yasa_chk").checked;
    var cfg = {
      mode: mode,
      fs: Number($("fs_input").value) || state.recMeta.sfreq_detected || 500,
      lightsoff: $("lightsoff_select").value,
      ignore_pairs: state.ignorePairs.slice(),
      refs: widgets.refMs.getValues(),
      primary_eeg: $("primary_eeg_select").value,
      eog: $("eog_select").value,
      emg: $("emg_select").value,
      visual_chs: widgets.visualMs.getValues(),
      multi_electrode: $("multi_electrode_chk").checked,
      electrode_preset: $("preset_select").value,
      custom_eegs: widgets.customEegMs.getValues(),
      confidence_thresh: Number($("confidence_slider").value) || 60,
      exclude_forced_wake: $("exclude_forced_wake_chk").checked,
      // Mirror unified visual_chs into manual_chs for backend config schema compatibility.
      manual_chs: widgets.visualMs.getValues(),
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

        var jobSettled = false;
        function handleJobUpdate(job) {
          if (!job || jobSettled) return;
          if (job.title) $("progress_title").textContent = job.title;
          if (typeof job.pct === "number") {
            $("progress_pct").textContent = job.pct + "%";
            $("progress_fill").style.width = job.pct + "%";
          }
          if (job.subtitle) $("progress_subtitle").textContent = job.subtitle;
          if (job.status === "done") {
            jobSettled = true;
            es.close();
            state.progressES = null;
            apiJson("/api/session").then(function (sess) {
              $("progress_card").classList.add("hidden");
              $("progress_section").classList.add("hidden");
              S.applySession(sess);
              requestAnimationFrame(function () {
                requestAnimationFrame(function () {
                  scrollToWorkspace("smooth");
                });
              });
            });
          } else if (job.status === "error") {
            jobSettled = true;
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
          // Fast jobs can close the SSE stream right as they finish; poll /status once so "done" is not missed.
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


  /**
   * Return the active DOM fullscreen element (standard or WebKit-prefixed), or null.
   * @returns {Element|null}
   */
  function getFsEl() {
    return document.fullscreenElement || document.webkitFullscreenElement || null;
  }

  var fsExitSettleCleanup = null;
  var fsExitSettleRaf = null;
  var fsExitSettleTimer = null;

  function cleanupFsExitScrollSettle() {
    if (fsExitSettleRaf !== null) {
      cancelAnimationFrame(fsExitSettleRaf);
      fsExitSettleRaf = null;
    }
    if (fsExitSettleTimer !== null) {
      clearTimeout(fsExitSettleTimer);
      fsExitSettleTimer = null;
    }
    if (typeof fsExitSettleCleanup === "function") {
      var fn = fsExitSettleCleanup;
      fsExitSettleCleanup = null;
      fn();
    }
  }

  function scheduleFsExitScrollSettle() {
    cleanupFsExitScrollSettle();
    var onLayoutEvent = function () {
      if (state.isFS || getFsEl()) return;
      if (fsExitSettleRaf !== null) cancelAnimationFrame(fsExitSettleRaf);
      fsExitSettleRaf = requestAnimationFrame(function () {
        fsExitSettleRaf = null;
        if (state.isFS || getFsEl()) return;
        if (views.hypno) views.hypno.resizeAndDraw();
        if (views.wave) views.wave.resizeAndDraw();
        scrollToWorkspace("instant");
      });
    };
    var onUserScroll = function () {
      cleanupFsExitScrollSettle();
    };
    window.addEventListener("resize", onLayoutEvent);
    document.addEventListener("fullscreenchange", onLayoutEvent);
    document.addEventListener("webkitfullscreenchange", onLayoutEvent);
    window.addEventListener("wheel", onUserScroll, { passive: true });
    window.addEventListener("touchstart", onUserScroll, { passive: true });
    fsExitSettleCleanup = function () {
      window.removeEventListener("resize", onLayoutEvent);
      document.removeEventListener("fullscreenchange", onLayoutEvent);
      document.removeEventListener("webkitfullscreenchange", onLayoutEvent);
      window.removeEventListener("wheel", onUserScroll);
      window.removeEventListener("touchstart", onUserScroll);
    };
    fsExitSettleTimer = setTimeout(cleanupFsExitScrollSettle, 500);
  }

  /**
   * Sync `html.onera-fs-active`, button/keybar state, summary/sidebar, and canvas sizes.
   */
  function syncFSUI() {
    var wasFS = document.documentElement.classList.contains("onera-fs-active");
    var exitingFS = wasFS && !state.isFS;
    if (state.isFS) cleanupFsExitScrollSettle();
    document.documentElement.classList.toggle("onera-fs-active", state.isFS);
    var fsBtn = $("onera_fs_btn");
    if (fsBtn) {
      fsBtn.textContent = state.isFS ? "✕ Exit Full Screen" : "⛶ Full Screen";
      fsBtn.classList.toggle("is-active", state.isFS);
    }
    var kBtn = $("onera_keys_btn");
    if (kBtn) kBtn.classList.toggle("is-active", state.showKeys);
    $("workspace_toolbar").classList.toggle("onera-fs-show-keys", state.showKeys);
    S.updateSummaryAndSidebar();
    if (exitingFS) {
      scrollToWorkspace("instant");
      scheduleFsExitScrollSettle();
    }
    // Defer resizeAndDraw by one frame so CSS layout reflow for html.onera-fs-active finishes first.
    requestAnimationFrame(function () {
      if (views.hypno) views.hypno.resizeAndDraw();
      if (views.wave) views.wave.resizeAndDraw();
      if (exitingFS && !state.isFS) scrollToWorkspace("instant");
    });
  }


  /**
   * Toggle workspace fullscreen using pywebview native API inside Hub or browser Fullscreen API standalone.
   */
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


  S.STAGE_ORDER = STAGE_ORDER;
  S.PROB_DISPLAY_INDICES = PROB_DISPLAY_INDICES;
  S.STAGE_Y_MAP = STAGE_Y_MAP;
  S.RESUME_DROP_HINT = RESUME_DROP_HINT;
  S.state = state;
  S.formatHms = formatHms;
  S.applyTheme = applyTheme;
  S.cycleTheme = cycleTheme;
  S.createComboBox = createComboBox;
  S.createMultiSelect = createMultiSelect;
  S.syncConfidenceSliderTrack = syncConfidenceSliderTrack;
  S.syncConsensusUI = syncConsensusUI;
  S.fillSelect = fillSelect;
  S.renderIgnorePairs = renderIgnorePairs;
  S.updateRecordingMarkerPills = updateRecordingMarkerPills;
  S.renderRecordingMeta = renderRecordingMeta;
  S.applyYasaConfigFromSidecar = applyYasaConfigFromSidecar;
  S.syncResumeSelectedUI = syncResumeSelectedUI;
  S.renderSavedScorings = renderSavedScorings;
  S.setExternalResumeFile = setExternalResumeFile;
  S.syncDirCollisionWarnings = syncDirCollisionWarnings;
  S.confirmDiscardUnsavedChanges = confirmDiscardUnsavedChanges;
  S.selectRecording = selectRecording;
  S.scanDirectories = scanDirectories;
  S.stripScoringExt = stripScoringExt;
  S.inferScorerLabels = inferScorerLabels;
  S.hasSelectedConsensusFiles = hasSelectedConsensusFiles;
  S.setConsensusExpanded = setConsensusExpanded;
  S.syncConsensusLabelsFromFiles = syncConsensusLabelsFromFiles;
  S._parseClientStageToken = _parseClientStageToken;
  S.truncateFilenameMiddle = truncateFilenameMiddle;
  S.countScoringFileEpochs = countScoringFileEpochs;
  S.renderConsensusFileSlot = renderConsensusFileSlot;
  S.updateConsensusFilesUI = updateConsensusFilesUI;
  S.handleConsensusFileChange = handleConsensusFileChange;
  S.scrollToProgressBar = scrollToProgressBar;
  S.scrollToWorkspace = scrollToWorkspace;
  S.startScoring = startScoring;
  S.getFsEl = getFsEl;
  S.syncFSUI = syncFSUI;
  S.toggleFS = toggleFS;
})(window);
