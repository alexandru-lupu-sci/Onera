/* Onera Demo Data Generator Frontend Controller */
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
  var hypnoPainter = null;
  var wavePreview = null;
  var isWindowFS = false;

  var BAND_GAIN_DEFS = [
    { key: "delta", label: "Delta (0.5–4 Hz)" },
    { key: "theta", label: "Theta (4–8 Hz)" },
    { key: "alpha", label: "Alpha (8–12 Hz)" },
    { key: "sigma", label: "Sigma / Spindles" },
    { key: "beta", label: "Beta (16–28 Hz)" },
    { key: "eog", label: "EOG (Blinks / REMs)" },
    { key: "emg", label: "EMG Tone" }
  ];

  var state = {
    defaultOutDir: "",
    outDir: "",
    driveHint: "C:\\",
    allChannels: [],
    presets: [],
    presetId: "quick_demo",
    isModified: false,
    recordings: 2,
    durationMin: 60,
    layout: "mixed",
    namePrefix: "Demo",
    sfreq: 200,
    seed: 42,
    lineNoiseHz: 50,
    lineNoiseUv: 12.0,
    driftUv: 20.0,
    pinkNoiseUv: 1.6,
    channels: [],
    bandGains: { delta: 1.0, theta: 1.0, alpha: 1.0, sigma: 1.0, beta: 1.0, eog: 1.0, emg: 1.0 },
    artifactTypes: ["movement", "step", "emg_burst"],
    artifactDensity: "low",
    includeEvents: true,
    includeLightsoff: true,
    includeDreamReports: true,
    includeMusic: true,
    stagePlan: [],
    maEpochs: [],
    customEvents: [],
    undoStack: [],
    previewEpochIdx: 0,
    windowSec: 30,
    referenceMastoid: false,
    lastPreviewPayload: null,
    previewTimer: null,
    validateTimer: null,
    previewSeq: 0,
    activeES: null
  };

  function applyTheme(theme, persist, fromHub) {
    currentTheme = THEME_ORDER.indexOf(theme) >= 0 ? theme : "light";
    document.documentElement.dataset.theme = currentTheme;
    document.documentElement.classList.toggle("dark", currentTheme === "dark");
    document.documentElement.classList.toggle("night", currentTheme === "night");
    if (persist) {
      try { localStorage.setItem("onera-theme-v2", currentTheme); } catch (e) {}
      // Skip echoing back to Hub when the change originated from window.__oneraApplyTheme.
      if (!fromHub && window.pywebview && window.pywebview.api && typeof window.pywebview.api.notify_theme === "function") {
        try { window.pywebview.api.notify_theme(currentTheme); } catch (e) {}
      }
    }
    var btn = $("theme_toggle_btn");
    if (btn) {
      if (currentTheme === "light") {
        btn.textContent = "🌑 Night";
        btn.title = "Theme: Light · Click for Night";
      } else if (currentTheme === "night") {
        btn.textContent = "🌙 Dark";
        btn.title = "Theme: Night · Click for Dark (OLED)";
      } else {
        btn.textContent = "☀️ Light";
        btn.title = "Theme: Dark (OLED) · Click for Light";
      }
    }
    if (hypnoPainter) hypnoPainter.setTheme(currentTheme);
    if (wavePreview) wavePreview.setTheme(currentTheme);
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

  // Uses pywebview native fullscreen inside Hub, falling back to browser Fullscreen API standalone.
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

  function syncSliderTrack(sl) {
    if (!sl || !sl.style) return;
    var min = sl.min !== "" ? Number(sl.min) : 0;
    var max = sl.max !== "" ? Number(sl.max) : 100;
    var val = Number(sl.value);
    var pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
    sl.style.setProperty("--slider-pct", Math.max(0, Math.min(100, pct)) + "%");
  }

  function setModified(flag) {
    state.isModified = !!flag;
    var pill = $("preset_modified_pill");
    var rstBtn = $("reset_preset_btn");
    if (pill) pill.classList.toggle("hidden", !state.isModified);
    if (rstBtn) rstBtn.classList.toggle("hidden", !state.isModified);
  }

  function pushUndoSnapshot() {
    state.undoStack.push({
      stagePlan: state.stagePlan.slice(),
      maEpochs: state.maEpochs.slice(),
      durationMin: state.durationMin
    });
    if (state.undoStack.length > 25) state.undoStack.shift();
    var btn = $("plan_undo_btn");
    if (btn) btn.disabled = state.undoStack.length === 0;
  }

  function popUndoSnapshot() {
    if (!state.undoStack.length) return;
    var snap = state.undoStack.pop();
    state.stagePlan = snap.stagePlan;
    state.maEpochs = snap.maEpochs;
    state.durationMin = snap.durationMin;
    $("plan_undo_btn").disabled = state.undoStack.length === 0;
    syncControlsFromState();
    schedulePreview();
    schedulePathValidation();
  }

  function setSegmentedActive(containerId, attr, val) {
    var el = $(containerId);
    if (!el) return;
    var btns = el.querySelectorAll(".segmented-btn");
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle("is-active", btns[i].getAttribute(attr) === String(val));
    }
  }

  function updateStageStatsPills() {
    var counts = { W: 0, N1: 0, N2: 0, N3: 0, REM: 0 };
    state.stagePlan.forEach(function (st) {
      if (counts[st] !== undefined) counts[st]++;
    });
    var total = Math.max(1, state.stagePlan.length);
    var order = ["W", "N1", "N2", "N3", "REM"];
    var html = order.map(function (st) {
      var pct = Math.round((counts[st] / total) * 100);
      return '<span class="meta-pill"><strong>' + st + '</strong> ' + pct + '%</span>';
    }).join("");
    html += '<span class="meta-pill is-coral"><strong>+MA</strong> ' + state.maEpochs.length + '</span>';
    $("stage_stats_pills").innerHTML = html;

    var recLabel = state.durationMin + " min · " + state.stagePlan.length + " epochs";
    $("arch_summary_badge").textContent = recLabel;
  }

  function renderPresets() {
    var grid = $("preset_grid");
    if (!grid) return;
    grid.innerHTML = state.presets.map(function (p) {
      var active = p.id === state.presetId ? " is-active" : "";
      return (
        '<button type="button" class="preset-card' + active + '" data-preset="' + escHtml(p.id) + '">' +
          '<div class="preset-card-head">' +
            '<span class="preset-card-title">' + escHtml(p.title) + '</span>' +
            '<span class="preset-card-badge">' + escHtml(p.badge) + '</span>' +
          '</div>' +
          '<div class="preset-card-desc">' + escHtml(p.summary) + '</div>' +
        '</button>'
      );
    }).join("");

    var cards = grid.querySelectorAll(".preset-card");
    for (var i = 0; i < cards.length; i++) {
      cards[i].addEventListener("click", function () {
        applyPreset(this.getAttribute("data-preset"));
      });
    }
  }

  function renderChannelsChips() {
    var row = $("channels_chip_row");
    if (!row) return;
    row.innerHTML = state.allChannels.map(function (ch) {
      var on = state.channels.indexOf(ch) >= 0 ? " is-on" : "";
      return '<button type="button" class="toggle-chip' + on + '" data-ch="' + escHtml(ch) + '">' + escHtml(ch) + '</button>';
    }).join("");

    var btns = row.querySelectorAll(".toggle-chip");
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener("click", function () {
        var ch = this.getAttribute("data-ch");
        var idx = state.channels.indexOf(ch);
        if (idx >= 0) {
          if (state.channels.length <= 1) return; // keep at least 1 channel
          state.channels.splice(idx, 1);
        } else {
          state.channels.push(ch);
          state.channels.sort(function (a, b) {
            return state.allChannels.indexOf(a) - state.allChannels.indexOf(b);
          });
        }
        setModified(true);
        renderChannelsChips();
        schedulePreview();
        schedulePathValidation();
      });
    }
  }

  function renderBandGains() {
    var grid = $("band_gains_grid");
    if (!grid) return;
    grid.innerHTML = BAND_GAIN_DEFS.map(function (d) {
      var val = state.bandGains[d.key] !== undefined ? Number(state.bandGains[d.key]) : 1.0;
      return (
        '<div class="slider-card">' +
          '<div class="slider-head">' +
            '<span class="field-label">' + escHtml(d.label) + '</span>' +
            '<span class="slider-val" id="gain_val_' + d.key + '">' + val.toFixed(1) + '×</span>' +
          '</div>' +
          '<div class="slider-wrap">' +
            '<input type="range" min="0" max="2.5" step="0.1" value="' + val + '" data-gain-key="' + d.key + '" />' +
          '</div>' +
        '</div>'
      );
    }).join("");

    var inputs = grid.querySelectorAll('input[type="range"]');
    for (var i = 0; i < inputs.length; i++) {
      syncSliderTrack(inputs[i]);
      inputs[i].addEventListener("input", function () {
        var k = this.getAttribute("data-gain-key");
        var v = Number(this.value);
        state.bandGains[k] = v;
        var lbl = $("gain_val_" + k);
        if (lbl) lbl.textContent = v.toFixed(1) + "×";
        syncSliderTrack(this);
        setModified(true);
        schedulePreview();
      });
    }
  }

  function renderCustomEvents() {
    var list = $("custom_events_list");
    if (!list) return;
    if (!state.customEvents.length) {
      list.innerHTML = "";
      return;
    }
    list.innerHTML = state.customEvents.map(function (ev, idx) {
      var minStr = (ev.t_sec / 60).toFixed(1).replace(/\.0$/, "");
      return (
        '<span class="event-chip">' +
          '<span>' + escHtml(ev.name) + ' @ ' + minStr + 'm</span>' +
          '<button type="button" data-rm-ev="' + idx + '" title="Remove event">×</button>' +
        '</span>'
      );
    }).join("");

    var btns = list.querySelectorAll("button[data-rm-ev]");
    for (var i = 0; i < btns.length; i++) {
      btns[i].addEventListener("click", function () {
        var idx = Number(this.getAttribute("data-rm-ev"));
        state.customEvents.splice(idx, 1);
        setModified(true);
        renderCustomEvents();
        schedulePreview();
      });
    }
  }

  function syncControlsFromState() {
    $("out_dir_input").value = state.outDir;
    $("export_dest_path").textContent = state.outDir || state.defaultOutDir;
    $("prefix_input").value = state.namePrefix;
    setSegmentedActive("layout_seg", "data-layout", state.layout);

    $("duration_slider").value = state.durationMin;
    $("duration_input").value = state.durationMin;
    syncSliderTrack($("duration_slider"));
    var durPills = $("quick_dur_pills").querySelectorAll(".mini-pill-btn");
    for (var i = 0; i < durPills.length; i++) {
      durPills[i].classList.toggle("is-active", Number(durPills[i].getAttribute("data-dur")) === state.durationMin);
    }

    setSegmentedActive("recordings_seg", "data-rec", state.recordings);
    setSegmentedActive("sfreq_seg", "data-sfreq", state.sfreq);
    $("sfreq_input").value = state.sfreq;

    setSegmentedActive("line_noise_seg", "data-hz", state.lineNoiseHz);
    $("line_uv_slider").value = state.lineNoiseUv;
    $("line_uv_val").textContent = state.lineNoiseUv + " µV";
    syncSliderTrack($("line_uv_slider"));

    $("drift_uv_slider").value = state.driftUv;
    $("drift_uv_val").textContent = state.driftUv + " µV";
    syncSliderTrack($("drift_uv_slider"));

    $("pink_uv_slider").value = state.pinkNoiseUv;
    $("pink_uv_val").textContent = Number(state.pinkNoiseUv).toFixed(1) + " µV";
    syncSliderTrack($("pink_uv_slider"));

    $("seed_input").value = state.seed;

    var artChips = $("artifact_chips").querySelectorAll(".toggle-chip");
    for (var j = 0; j < artChips.length; j++) {
      var ak = artChips[j].getAttribute("data-art");
      artChips[j].classList.toggle("is-on", state.artifactTypes.indexOf(ak) >= 0);
    }
    setSegmentedActive("art_density_seg", "data-density", state.artifactDensity);

    $("chk_include_events").checked = state.includeEvents;
    $("chk_lightsoff").checked = state.includeLightsoff;
    $("chk_dream_reports").checked = state.includeDreamReports;
    $("chk_music").checked = state.includeMusic;

    renderPresets();
    renderChannelsChips();
    renderBandGains();
    renderCustomEvents();
    updateStageStatsPills();

    if (state.previewEpochIdx >= state.stagePlan.length) {
      state.previewEpochIdx = Math.max(0, state.stagePlan.length - 1);
    }
    if (hypnoPainter) {
      hypnoPainter.setData({
        stagePlan: state.stagePlan,
        maEpochs: state.maEpochs,
        previewIdx: state.previewEpochIdx
      });
    }
  }

  function applyPreset(presetId) {
    var found = null;
    for (var i = 0; i < state.presets.length; i++) {
      if (state.presets[i].id === presetId) { found = state.presets[i]; break; }
    }
    if (!found) return;
    var c = found.config;
    state.presetId = found.id;
    state.recordings = c.recordings;
    state.durationMin = c.duration_min;
    state.layout = c.layout;
    state.namePrefix = c.name_prefix;
    state.sfreq = c.sfreq;
    state.seed = c.seed;
    state.lineNoiseHz = c.line_noise_hz;
    state.lineNoiseUv = c.line_noise_uv;
    state.driftUv = c.drift_uv;
    state.pinkNoiseUv = c.pink_noise_uv;
    state.channels = (c.channels || state.allChannels).slice();
    state.bandGains = Object.assign({ delta: 1.0, theta: 1.0, alpha: 1.0, sigma: 1.0, beta: 1.0, eog: 1.0, emg: 1.0 }, c.band_gains || {});
    state.artifactTypes = (c.artifact_types || []).slice();
    state.artifactDensity = c.artifact_density || "low";
    state.includeEvents = !!c.include_events;
    state.includeLightsoff = !!c.include_lightsoff;
    state.includeDreamReports = !!c.include_dream_reports;
    state.includeMusic = !!c.include_music;
    state.stagePlan = (c.stage_plan || []).slice();
    state.maEpochs = (c.ma_epochs || []).slice();
    state.customEvents = (c.custom_events || []).slice();
    state.undoStack = [];
    $("plan_undo_btn").disabled = true;

    // Start preview on the first N2 epoch (spindles/K-complexes) when available.
    var n2Idx = state.stagePlan.indexOf("N2");
    state.previewEpochIdx = n2Idx >= 0 ? n2Idx : 0;

    setModified(false);
    syncControlsFromState();
    schedulePreview(0);
    schedulePathValidation(0);
  }

  function rescaleStagePlan(newDurationMin) {
    var targetEpochs = Math.max(2, Math.min(480, Math.round(newDurationMin * 2)));
    var oldPlan = state.stagePlan;
    if (!oldPlan.length) {
      state.stagePlan = new Array(targetEpochs).fill("W");
      return;
    }
    var newPlan = [];
    for (var i = 0; i < targetEpochs; i++) {
      var srcIdx = Math.min(oldPlan.length - 1, Math.floor((i / targetEpochs) * oldPlan.length));
      newPlan.push(oldPlan[srcIdx]);
    }
    var oldMaSet = new Set(state.maEpochs);
    var newMa = [];
    for (var j = 0; j < targetEpochs; j++) {
      var mSrc = Math.min(oldPlan.length - 1, Math.floor((j / targetEpochs) * oldPlan.length));
      // Only copy +MA on the first target epoch mapped from mSrc so upsampling does not duplicate tags.
      if (oldMaSet.has(mSrc) && (j === 0 || Math.floor(((j - 1) / targetEpochs) * oldPlan.length) !== mSrc)) {
        newMa.push(j);
      }
    }
    state.stagePlan = newPlan;
    state.maEpochs = newMa;
    state.durationMin = Math.round(targetEpochs / 2);
  }

  function buildConfigPayload() {
    return {
      out_dir: state.outDir,
      preset_id: state.presetId,
      is_modified: state.isModified,
      recordings: state.recordings,
      duration_min: state.durationMin,
      layout: state.layout,
      name_prefix: state.namePrefix,
      sfreq: state.sfreq,
      seed: state.seed,
      channels: state.channels,
      line_noise_hz: state.lineNoiseHz,
      line_noise_uv: state.lineNoiseUv,
      drift_uv: state.driftUv,
      pink_noise_uv: state.pinkNoiseUv,
      band_gains: state.bandGains,
      artifact_types: state.artifactTypes,
      artifact_density: state.artifactDensity,
      include_events: state.includeEvents,
      include_lightsoff: state.includeLightsoff,
      include_dream_reports: state.includeDreamReports,
      include_music: state.includeMusic,
      stage_plan: state.stagePlan,
      ma_epochs: state.maEpochs,
      custom_events: state.customEvents
    };
  }

  function schedulePathValidation(delayMs) {
    if (state.validateTimer) clearTimeout(state.validateTimer);
    state.validateTimer = setTimeout(runPathValidation, delayMs === undefined ? 200 : delayMs);
  }

  function runPathValidation() {
    var payload = {
      out_dir: state.outDir,
      recordings: state.recordings,
      duration_min: state.durationMin,
      sfreq: state.sfreq,
      layout: state.layout,
      name_prefix: state.namePrefix,
      channels: state.channels,
      preset_id: state.presetId,
      is_modified: state.isModified
    };
    apiJson("/api/validate-path", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      $("export_dest_path").textContent = res.resolved_path;
      var recCount = res.planned_files.length;
      $("export_est_summary").textContent = recCount + " recording" + (recCount > 1 ? "s" : "") + " · ~" + res.est_mb.toFixed(1) + " MB (" + res.file_count + " files)";

      var pills = [];
      pills.push('<span class="meta-pill">Est. ~' + res.est_mb.toFixed(1) + ' MB · ' + res.file_count + ' files</span>');
      pills.push('<span class="meta-pill">' + escHtml(res.planned_files.join(", ")) + '</span>');
      $("path_status_pills").innerHTML = pills.join("");

      var warn = $("path_warn_callout");
      if (!res.parent_ok) {
        warn.textContent = "Drive or root folder not found. Check the C:\\ path above before exporting.";
        warn.classList.remove("hidden");
      } else if (res.existing_vhdr > 0) {
        warn.textContent = "Note: " + res.existing_vhdr + " existing .vhdr file(s) found in this folder (matching filenames will be overwritten).";
        warn.classList.remove("hidden");
      } else {
        warn.classList.add("hidden");
      }
    }).catch(function (err) {
      var warn = $("path_warn_callout");
      warn.textContent = err.message || "Invalid export path.";
      warn.classList.remove("hidden");
    });
  }

  function schedulePreview(delayMs) {
    if (state.previewTimer) clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(runPreview, delayMs === undefined ? 110 : delayMs);
  }

  function runPreview() {
    // Monotonic sequence ID drops out-of-order responses while sliders/epochs scrub rapidly.
    var seq = ++state.previewSeq;
    var reqBody = Object.assign(buildConfigPayload(), {
      epoch_idx: state.previewEpochIdx,
      window_sec: state.windowSec,
      reference_mastoid: state.referenceMastoid
    });

    apiJson("/api/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody)
    }).then(function (data) {
      if (seq !== state.previewSeq) return;
      state.lastPreviewPayload = data;
      if (wavePreview) wavePreview.setPayload(data);
      window.OneraDemoPreview.renderPsdBar($("psd_bar_row"), data);

      var maTag = data.has_ma ? " · +MA" : "";
      $("preview_status_pill").textContent = "Epoch " + (data.epoch_idx + 1) + " / " + data.total_epochs + " · " + data.stage + maTag;
      $("wave_plot_title").textContent = "Live Synthesized PSG Preview (" + data.window_sec + " s · " + data.sfreq + " Hz)";

      var badges = [];
      (data.events_in_window || []).forEach(function (ev) {
        badges.push('<span class="meta-pill is-sky">' + escHtml(ev.name) + '</span>');
      });
      (data.artifacts_in_window || []).forEach(function (art) {
        badges.push('<span class="meta-pill is-coral">⚠ ' + escHtml(art.kind) + '</span>');
      });
      $("wave_event_badges").innerHTML = badges.join("");

      if (hypnoPainter) {
        var allArts = [];
        Object.keys(data.all_artifacts || {}).forEach(function (k) {
          (data.all_artifacts[k] || []).forEach(function (t) { allArts.push(t); });
        });
        hypnoPainter.setData({
          stagePlan: state.stagePlan,
          maEpochs: state.maEpochs,
          events: data.all_events || [],
          artifactTimes: allArts,
          previewIdx: data.epoch_idx
        });
      }
    }).catch(function () {});
  }

  function jumpToTarget(target) {
    if (!state.stagePlan.length) return;
    if (target === "ARTIFACT") {
      var arts = (state.lastPreviewPayload && state.lastPreviewPayload.all_artifacts) || {};
      var times = [];
      Object.keys(arts).forEach(function (k) {
        (arts[k] || []).forEach(function (t) { times.push(t); });
      });
      times.sort(function (a, b) { return a - b; });
      if (times.length) {
        var epList = times.map(function (t) { return Math.max(0, Math.min(state.stagePlan.length - 1, Math.floor(t / 30))); });
        var next = epList.find(function (e) { return e > state.previewEpochIdx; });
        state.previewEpochIdx = next !== undefined ? next : epList[0];
        schedulePreview(0);
      }
      return;
    }
    var start = state.previewEpochIdx + 1;
    var found = -1;
    for (var i = 0; i < state.stagePlan.length; i++) {
      var idx = (start + i) % state.stagePlan.length;
      if (state.stagePlan[idx] === target) { found = idx; break; }
    }
    if (found >= 0) {
      state.previewEpochIdx = found;
      schedulePreview(0);
    }
  }

  function startExport() {
    var genBtn = $("generate_btn");
    var progCard = $("export_progress_card");
    var errBox = $("export_error_callout");
    var okBox = $("export_success_callout");

    errBox.classList.add("hidden");
    okBox.classList.add("hidden");
    progCard.classList.remove("hidden");
    $("export_progress_fill").style.width = "4%";
    $("export_progress_pct").textContent = "4%";
    $("export_progress_msg").textContent = "Starting export...";
    genBtn.disabled = true;

    if (state.activeES) {
      try { state.activeES.close(); } catch (e) {}
      state.activeES = null;
    }

    apiJson("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildConfigPayload())
    }).then(function (res) {
      var es = new EventSource("/api/generate/progress/" + encodeURIComponent(res.job_id));
      state.activeES = es;

      es.addEventListener("progress", function (ev) {
        var d = JSON.parse(ev.data || "{}");
        var pct = Math.round((Number(d.progress) || 0) * 100);
        $("export_progress_fill").style.width = pct + "%";
        $("export_progress_pct").textContent = pct + "%";
        $("export_progress_msg").textContent = d.message || "Synthesizing...";
      });

      es.addEventListener("done", function (ev) {
        es.close();
        state.activeES = null;
        genBtn.disabled = false;
        $("export_progress_fill").style.width = "100%";
        $("export_progress_pct").textContent = "100%";
        setTimeout(function () { progCard.classList.add("hidden"); }, 450);

        var d = JSON.parse(ev.data || "{}");
        var r = d.result || {};
        var listHtml = (r.recordings || []).map(function (rec) {
          return "<li>" + escHtml(rec.rel_vhdr) + " (" + rec.size_mb.toFixed(1) + " MB) · markers: " + escHtml(rec.markers_name) + "</li>";
        }).join("");

        okBox.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">' +
            '<strong>Done! Exported ' + r.count + ' recording(s) (' + r.total_mb.toFixed(1) + ' MB total) to: <code>' + escHtml(r.out_dir) + '</code></strong>' +
            '<button type="button" id="copy_out_path_btn" class="btn btn-sm">Copy Path</button>' +
          '</div>' +
          '<ul class="export-file-list">' + listHtml + '</ul>' +
          '<div style="margin-top:6px;font-size:12px;">Open in <strong>Onera SleepScorer</strong> (Raw Path) or <strong>Onera PreAwakening</strong> (Raw &amp; Markers Paths) using this folder.</div>';
        okBox.classList.remove("hidden");

        var copyBtn = $("copy_out_path_btn");
        if (copyBtn && navigator.clipboard) {
          copyBtn.addEventListener("click", function () {
            navigator.clipboard.writeText(r.out_dir).then(function () {
              copyBtn.textContent = "Copied!";
              setTimeout(function () { copyBtn.textContent = "Copy Path"; }, 1600);
            });
          });
        }
        schedulePathValidation(0);
      });

      es.addEventListener("job_error", function (ev) {
        es.close();
        state.activeES = null;
        genBtn.disabled = false;
        progCard.classList.add("hidden");
        var d = JSON.parse(ev.data || "{}");
        errBox.textContent = d.error || "Export failed.";
        errBox.classList.remove("hidden");
      });

      es.onerror = function () {
        if (es.readyState === EventSource.CLOSED) {
          state.activeES = null;
          genBtn.disabled = false;
        }
      };
    }).catch(function (err) {
      genBtn.disabled = false;
      progCard.classList.add("hidden");
      errBox.textContent = err.message || "Could not start export.";
      errBox.classList.remove("hidden");
    });
  }

  function bindEvents() {
    $("theme_toggle_btn").addEventListener("click", function () {
      var nextIdx = (THEME_ORDER.indexOf(currentTheme) + 1) % THEME_ORDER.length;
      applyTheme(THEME_ORDER[nextIdx], true);
    });

    if ($("fs_toggle_btn")) {
      $("fs_toggle_btn").addEventListener("click", toggleWindowFS);
    }
    var onDocFsChange = function () {
      if (!hasNativeFs()) {
        isWindowFS = Boolean(getDocFsEl());
        syncFsBtn();
      }
    };
    document.addEventListener("fullscreenchange", onDocFsChange);
    document.addEventListener("webkitfullscreenchange", onDocFsChange);
    // Native pywebview does not fire fullscreenchange on Escape, so exit manually here.
    window.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && isWindowFS && hasNativeFs()) {
        isWindowFS = false;
        syncFsBtn();
        try { window.pywebview.api.set_fullscreen(false); } catch (err) {}
      }
    });

    $("toggle_about_btn").addEventListener("click", function () {
      $("header_features").classList.toggle("hidden");
    });

    $("toggle_advanced_btn").addEventListener("click", function () {
      var drawer = $("advanced_drawer");
      var hidden = drawer.classList.toggle("hidden");
      this.textContent = (hidden ? "▸" : "▾") + " Advanced: Channels & Band Gains";
    });

    // Export path controls
    $("out_dir_input").addEventListener("input", function () {
      state.outDir = this.value;
      $("export_dest_path").textContent = state.outDir || state.defaultOutDir;
      schedulePathValidation();
    });

    $("default_dir_btn").addEventListener("click", function () {
      state.outDir = state.defaultOutDir;
      $("out_dir_input").value = state.outDir;
      schedulePathValidation(0);
    });

    $("browse_dir_btn").addEventListener("click", function () {
      var btn = this;
      btn.disabled = true;
      apiJson("/api/browse-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initial_dir: state.outDir || state.defaultOutDir })
      }).then(function (res) {
        if (res.path) {
          state.outDir = res.path;
          $("out_dir_input").value = res.path;
          schedulePathValidation(0);
        }
      }).finally(function () {
        btn.disabled = false;
      });
    });

    $("reset_preset_btn").addEventListener("click", function () {
      applyPreset(state.presetId);
    });

    $("layout_seg").addEventListener("click", function (e) {
      var btn = e.target.closest(".segmented-btn");
      if (!btn) return;
      state.layout = btn.getAttribute("data-layout");
      setModified(true);
      setSegmentedActive("layout_seg", "data-layout", state.layout);
      schedulePathValidation(0);
    });

    $("prefix_input").addEventListener("input", function () {
      state.namePrefix = this.value;
      setModified(true);
      schedulePathValidation();
    });

    // Length / Duration controls
    function applyDurationChange(val) {
      var clamped = Math.max(1, Math.min(240, Math.round(Number(val) || 1)));
      if (clamped === state.durationMin) return;
      pushUndoSnapshot();
      rescaleStagePlan(clamped);
      setModified(true);
      syncControlsFromState();
      schedulePreview();
      schedulePathValidation();
    }

    $("duration_slider").addEventListener("input", function () {
      $("duration_input").value = this.value;
      syncSliderTrack(this);
      applyDurationChange(this.value);
    });

    $("duration_input").addEventListener("change", function () {
      applyDurationChange(this.value);
    });

    $("quick_dur_pills").addEventListener("click", function (e) {
      var btn = e.target.closest(".mini-pill-btn");
      if (!btn) return;
      applyDurationChange(Number(btn.getAttribute("data-dur")));
    });

    $("recordings_seg").addEventListener("click", function (e) {
      var btn = e.target.closest(".segmented-btn");
      if (!btn) return;
      state.recordings = Number(btn.getAttribute("data-rec"));
      setModified(true);
      setSegmentedActive("recordings_seg", "data-rec", state.recordings);
      schedulePathValidation(0);
    });

    $("sfreq_seg").addEventListener("click", function (e) {
      var btn = e.target.closest(".segmented-btn");
      if (!btn) return;
      state.sfreq = Number(btn.getAttribute("data-sfreq"));
      $("sfreq_input").value = state.sfreq;
      setModified(true);
      setSegmentedActive("sfreq_seg", "data-sfreq", state.sfreq);
      schedulePreview();
      schedulePathValidation(0);
    });

    $("sfreq_input").addEventListener("change", function () {
      var v = Math.max(100, Math.min(1000, Math.round(Number(this.value) || 200)));
      state.sfreq = v;
      this.value = v;
      setModified(true);
      setSegmentedActive("sfreq_seg", "data-sfreq", v);
      schedulePreview();
      schedulePathValidation(0);
    });

    // Hypnogram painter brushes & quick plan actions
    $("brush_group").addEventListener("click", function (e) {
      var btn = e.target.closest(".brush-btn");
      if (!btn) return;
      var brush = btn.getAttribute("data-brush");
      var all = $("brush_group").querySelectorAll(".brush-btn");
      for (var i = 0; i < all.length; i++) all[i].classList.toggle("is-active", all[i] === btn);
      if (hypnoPainter) hypnoPainter.setBrush(brush);
    });

    function fetchPlan(mode, fillStage) {
      pushUndoSnapshot();
      apiJson("/api/plan/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          duration_min: state.durationMin,
          mode: mode,
          fill_stage: fillStage || "W",
          seed: state.seed + (mode === "random" ? Math.floor(Math.random() * 9999) : 0)
        })
      }).then(function (res) {
        state.stagePlan = res.stage_plan;
        state.maEpochs = mode === "fill" ? [] : (res.ma_epochs || []);
        setModified(true);
        syncControlsFromState();
        schedulePreview(0);
      });
    }

    $("plan_natural_btn").addEventListener("click", function () { fetchPlan("natural"); });
    $("plan_random_btn").addEventListener("click", function () { fetchPlan("random"); });
    $("plan_fill_select").addEventListener("change", function () {
      if (!this.value) return;
      var st = this.value;
      this.value = "";
      fetchPlan("fill", st);
    });
    $("plan_undo_btn").addEventListener("click", popUndoSnapshot);

    // Signal & noise
    $("line_noise_seg").addEventListener("click", function (e) {
      var btn = e.target.closest(".segmented-btn");
      if (!btn) return;
      state.lineNoiseHz = Number(btn.getAttribute("data-hz"));
      setModified(true);
      setSegmentedActive("line_noise_seg", "data-hz", state.lineNoiseHz);
      schedulePreview();
    });

    $("line_uv_slider").addEventListener("input", function () {
      state.lineNoiseUv = Number(this.value);
      $("line_uv_val").textContent = state.lineNoiseUv + " µV";
      syncSliderTrack(this);
      setModified(true);
      schedulePreview();
    });

    $("drift_uv_slider").addEventListener("input", function () {
      state.driftUv = Number(this.value);
      $("drift_uv_val").textContent = state.driftUv + " µV";
      syncSliderTrack(this);
      setModified(true);
      schedulePreview();
    });

    $("pink_uv_slider").addEventListener("input", function () {
      state.pinkNoiseUv = Number(this.value);
      $("pink_uv_val").textContent = state.pinkNoiseUv.toFixed(1) + " µV";
      syncSliderTrack(this);
      setModified(true);
      schedulePreview();
    });

    $("seed_input").addEventListener("change", function () {
      state.seed = Math.max(0, Math.min(999999, Math.round(Number(this.value) || 0)));
      this.value = state.seed;
      setModified(true);
      schedulePreview();
    });

    $("rand_seed_btn").addEventListener("click", function () {
      state.seed = Math.floor(Math.random() * 90000) + 1000;
      $("seed_input").value = state.seed;
      setModified(true);
      schedulePreview(0);
    });

    // Artifacts & markers
    $("artifact_chips").addEventListener("click", function (e) {
      var chip = e.target.closest(".toggle-chip");
      if (!chip) return;
      var k = chip.getAttribute("data-art");
      var idx = state.artifactTypes.indexOf(k);
      if (idx >= 0) state.artifactTypes.splice(idx, 1);
      else state.artifactTypes.push(k);
      chip.classList.toggle("is-on", idx < 0);
      setModified(true);
      schedulePreview();
    });

    $("art_density_seg").addEventListener("click", function (e) {
      var btn = e.target.closest(".segmented-btn");
      if (!btn) return;
      state.artifactDensity = btn.getAttribute("data-density");
      setModified(true);
      setSegmentedActive("art_density_seg", "data-density", state.artifactDensity);
      schedulePreview();
    });

    $("chk_include_events").addEventListener("change", function () {
      state.includeEvents = this.checked;
      setModified(true);
      schedulePreview();
    });
    $("chk_lightsoff").addEventListener("change", function () {
      state.includeLightsoff = this.checked;
      setModified(true);
      schedulePreview();
    });
    $("chk_dream_reports").addEventListener("change", function () {
      state.includeDreamReports = this.checked;
      setModified(true);
      schedulePreview();
    });
    $("chk_music").addEventListener("change", function () {
      state.includeMusic = this.checked;
      setModified(true);
      schedulePreview();
    });

    $("add_custom_ev_btn").addEventListener("click", function () {
      var name = ($("custom_ev_name").value || "").trim() || "Custom_Event";
      var tMin = Math.max(0, Number($("custom_ev_min").value) || 0);
      state.customEvents.push({ name: name, t_sec: Math.round(tMin * 60) });
      $("custom_ev_name").value = "";
      setModified(true);
      renderCustomEvents();
      schedulePreview(0);
    });

    // Advanced channel shortcuts & gains reset
    $("ch_all_btn").addEventListener("click", function () {
      state.channels = state.allChannels.slice();
      setModified(true);
      renderChannelsChips();
      schedulePreview();
      schedulePathValidation();
    });
    $("ch_eeg_btn").addEventListener("click", function () {
      state.channels = state.allChannels.filter(function (c) {
        return c !== "EOG1" && c !== "EMG1" && c !== "M1" && c !== "M2";
      });
      setModified(true);
      renderChannelsChips();
      schedulePreview();
      schedulePathValidation();
    });
    $("reset_gains_btn").addEventListener("click", function () {
      state.bandGains = { delta: 1.0, theta: 1.0, alpha: 1.0, sigma: 1.0, beta: 1.0, eog: 1.0, emg: 1.0 };
      setModified(true);
      renderBandGains();
      schedulePreview(0);
    });

    // Preview toolbar
    $("prev_epoch_btn").addEventListener("click", function () {
      state.previewEpochIdx = Math.max(0, state.previewEpochIdx - 1);
      schedulePreview(0);
    });
    $("next_epoch_btn").addEventListener("click", function () {
      state.previewEpochIdx = Math.min(state.stagePlan.length - 1, state.previewEpochIdx + 1);
      schedulePreview(0);
    });
    document.querySelectorAll(".jump-stage-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        jumpToTarget(this.getAttribute("data-jump"));
      });
    });

    $("win_sec_seg").addEventListener("click", function (e) {
      var btn = e.target.closest(".segmented-btn");
      if (!btn) return;
      state.windowSec = Number(btn.getAttribute("data-win"));
      setSegmentedActive("win_sec_seg", "data-win", state.windowSec);
      schedulePreview(0);
    });

    $("ref_mastoid_btn").addEventListener("click", function () {
      state.referenceMastoid = !state.referenceMastoid;
      this.classList.toggle("is-active", state.referenceMastoid);
      schedulePreview(0);
    });

    $("wave_scale_select").addEventListener("change", function () {
      if (wavePreview) wavePreview.setScaleUv(Number(this.value));
    });

    $("wave_ch_filter").addEventListener("change", function () {
      if (wavePreview) wavePreview.setViewFilter(this.value);
    });

    $("generate_btn").addEventListener("click", startExport);
  }

  // Hold an open SSE stream so backend LifecycleManager detects tab closure for auto-exit.
  function initLifecycle() {
    var source = null;
    var unloading = false;
    var retryTimer = null;

    function close() {
      unloading = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (source) { try { source.close(); } catch (e) {} source = null; }
    }
    function connect() {
      if (unloading || typeof EventSource === "undefined") return;
      if (source) { try { source.close(); } catch (e) {} }
      source = new EventSource("/api/lifecycle");
      source.onerror = function () {
        if (unloading) return;
        if (source && source.readyState === EventSource.CLOSED && !retryTimer) {
          retryTimer = setTimeout(function () { retryTimer = null; connect(); }, 1500);
        }
      };
    }
    connect();
    window.addEventListener("pagehide", close);
    window.addEventListener("beforeunload", close);
  }

  function init() {
    applyTheme(currentTheme, false);

    hypnoPainter = window.OneraDemoPreview.createHypnogramPainter({
      canvas: $("hypno_painter_canvas"),
      tooltip: $("hypno_painter_tip"),
      theme: currentTheme,
      onStrokeStart: function () {
        pushUndoSnapshot();
      },
      onPaintEpoch: function (epIdx, brush) {
        if (epIdx < 0 || epIdx >= state.stagePlan.length) return;
        if (brush === "MA") {
          var pos = state.maEpochs.indexOf(epIdx);
          if (pos >= 0) state.maEpochs.splice(pos, 1);
          else state.maEpochs.push(epIdx);
        } else {
          state.stagePlan[epIdx] = brush;
        }
        state.previewEpochIdx = epIdx;
        setModified(true);
        updateStageStatsPills();
        hypnoPainter.setData({
          stagePlan: state.stagePlan,
          maEpochs: state.maEpochs,
          previewIdx: state.previewEpochIdx
        });
      },
      onStrokeEnd: function () {
        schedulePreview(40);
      },
      onSelectEpoch: function (epIdx) {
        state.previewEpochIdx = epIdx;
        hypnoPainter.setPreviewIdx(epIdx);
        schedulePreview(0);
      }
    });

    wavePreview = window.OneraDemoPreview.createWaveformPreview({
      canvas: $("wave_preview_canvas"),
      wrap: $("wave_preview_wrap"),
      theme: currentTheme
    });

    bindEvents();
    initLifecycle();

    apiJson("/api/defaults").then(function (defaults) {
      state.defaultOutDir = defaults.default_out_dir || "";
      state.outDir = defaults.saved_out_dir || state.defaultOutDir;
      state.driveHint = defaults.drive_hint || "C:\\";
      state.allChannels = defaults.channels || [];
      state.presets = defaults.presets || [];

      $("drive_badge").textContent = state.driveHint;
      if (defaults.version) {
        var vp = $("about_version_pill");
        vp.textContent = "Onera v" + defaults.version;
        vp.classList.remove("hidden");
      }
      applyPreset("quick_demo");
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
