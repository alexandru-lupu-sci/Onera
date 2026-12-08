/**
 * @fileoverview Zone B analysis compute & render controllers for both
 * single-awakening and within-subject (`mean` / `condition`) scopes across
 * spectral PSD & 1/f, trajectories, micro-architecture, REM density, complexity,
 * asymmetry & Hot Zone, dwPLI² connectivity, physiology, topomaps, and spectrograms.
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

  /** Render single-awakening PSD curve, metadata pills, and per-channel bandpower table. */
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
      "<span class='meta-pill'><span class='meta-pill-lbl'>Recording:</span> <strong>" + escHtml(firstRow.Recording || PA.getRecLabel()) + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakening:</span> <strong>#" + escHtml(spec.awakening_num) + "</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Metric:</span> <strong>" + escHtml(spec.power_norm || "") + "</strong></span>" +
      (freqResTxt ? "<span class='meta-pill'><span class='meta-pill-lbl'>FreqRes:</span> <strong>" + escHtml(freqResTxt) + "</strong></span>" : "");

    var omitCols = { Recording: true, Awakening: true, Metric: true, FreqRes: true, Relative: true };
    var dispCols = (spec.table.columns || []).filter(function (c) { return !omitCols[c]; });
    PA.renderDataTable($("spectral_table_wrap"), { columns: dispCols, rows: spec.table.rows || [] }, { pageSize: 25, paginate: false });

    var isMed = String(spec.psd_agg || "").indexOf("Median") >= 0;
    $("spectral_psd_title").textContent =
      (isMed ? "Median" : "Mean") + " Power Spectral Density — " + spec.psd_agg + " (Awakening #" + spec.awakening_num + " · Clean Epochs: " + spec.n_clean + ")";
    charts.spectralPsd.setData(spec.psd_curve, spec.selected_bands || [], null, isMed ? "Median" : "Mean");
  }

  /** Debounce sequence-guarded FOOOF 1/f aperiodic decomposition requests. */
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
        if (state.viewScope !== "single") {
          PA.computeWithinSubjectSpectral();
        } else {
          renderAperiodicPayload(res);
        }
      }).catch(function () {});
    }, delayMs || 0);
  }

  /** Update 1/f overlay on the PSD canvas, KPI summary cards, and parameter table. */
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
    PA.renderKpiCards($("aperiodic_kpi_grid"), kpis);

    var omit = { Recording: true, Awakening: true, Fit_Range_Hz: true };
    var cols = (ap.table.columns || []).filter(function (c) { return !omit[c]; });
    PA.renderDataTable($("aperiodic_table_wrap"), { columns: cols, rows: ap.table.rows || [] }, { paginate: false });
  }

  /* ====================================================================== */
  /* TRAJECTORY & MICRO-ARCHITECTURE                                        */
  /* ====================================================================== */
  /** Debounce trajectory computation for either single-awakening or within-subject views. */
  function scheduleTrajectoryCompute(delayMs) {
    clearTimeout(state.trajTimer);
    state.trajTimer = setTimeout(function () {
      if (!state.preprocessed) return;
      var ratiosCard = $("traj_ratios_canvas") ? $("traj_ratios_canvas").closest(".plot-card") : null;
      if (state.viewScope !== "single") {
        var trajChans = widgets.trajChanMs ? widgets.trajChanMs.getSelected() : [];
        PA.fetchWithinSubjectModule("trajectory", {
          metric: state.wsTrajMetric || "SWA",
          bin_sec: state.trajBinSec || 60,
          channels: trajChans
        }).then(function (res) {
          if (!res) return;
          if (res.metric) state.wsTrajMetric = res.metric;
          if (res.status !== "ok") {
            $("traj_empty_callout").textContent = res.message || "No clean trajectory data.";
            $("traj_empty_callout").classList.remove("hidden");
            $("traj_plots_grid").classList.add("hidden");
            $("traj_table_wrap").innerHTML = "";
            if (state.viewScope === "condition" && res.available_metrics && res.available_metrics.length) {
              var tWrapErr = $("traj_band_toggles");
              if (tWrapErr) {
                tWrapErr.innerHTML = "";
                res.available_metrics.forEach(function (m) {
                  var btnE = document.createElement("button");
                  btnE.type = "button";
                  btnE.className = "btn btn-sm" + (state.wsTrajMetric === m ? " btn-sky" : "");
                  btnE.textContent = m;
                  btnE.onclick = function () {
                    state.wsTrajMetric = m;
                    scheduleTrajectoryCompute(10);
                  };
                  tWrapErr.appendChild(btnE);
                });
              }
            }
            return;
          }
          $("traj_empty_callout").classList.add("hidden");
          $("traj_plots_grid").classList.remove("hidden");
          if (res.mode === "mean") {
            if (ratiosCard) ratiosCard.classList.remove("hidden");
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
            PA.renderDataTable($("traj_table_wrap"), res.table || { columns: [], rows: [] }, { pageSize: 15 });
          } else {
            if (ratiosCard) ratiosCard.classList.add("hidden");
            var presetStr = ($("band_preset_select") && $("band_preset_select").value) || "";
            var fallbackMetrics = String(presetStr).indexOf("Clinical") >= 0
              ? ["SWA", "Theta", "Alpha", "Slow spindles", "Fast spindles", "Beta", "SWA/Beta", "Alpha/Theta"]
              : ["Delta", "Theta", "Alpha", "Beta", "Gamma", "SWA/Beta", "Alpha/Theta"];
            var metrics = (res.available_metrics && res.available_metrics.length) ? res.available_metrics : fallbackMetrics;
            if (metrics.indexOf(state.wsTrajMetric) < 0 && metrics.length) {
              state.wsTrajMetric = metrics[0];
            }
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
            PA.renderDataTable($("traj_table_wrap"), res.stats_table || { columns: [], rows: [] }, { pageSize: 15 });
          }
        }).catch(function () {});
        return;
      }
      if (ratiosCard) ratiosCard.classList.remove("hidden");
      var seq = ++state.lastTrajReqSeq;
      apiJson("/api/trajectory/compute", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bin_sec: state.trajBinSec,
          channels: widgets.trajChanMs ? widgets.trajChanMs.getSelected() : []
        })
      }).then(function (res) {
        if (seq !== state.lastTrajReqSeq) return;
        renderTrajectoryPayload(res);
      }).catch(function () {});
    }, delayMs || 0);
  }

  /** Render single-awakening band/ratio trajectories, toggle pills, and bin table. */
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
    PA.renderDataTable($("traj_table_wrap"), { columns: cols, rows: res.table.rows || [] }, { pageSize: 15 });
  }

  /** Toggle the spindle/slow-oscillation card loading overlay and message. */
  function setMicroLoading(isLoading, msg) {
    var content = $("micro_results_content");
    var overlay = $("micro_loading_overlay");
    var txt = $("micro_loading_text");
    if (content) content.classList.toggle("is-loading", Boolean(isLoading));
    if (overlay) overlay.classList.toggle("hidden", !isLoading);
    if (msg && txt) txt.textContent = msg;
  }

  /** Fetch and render spindle, slow-wave, and coupling results for current scope. */
  function computeMicroNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      setMicroLoading(true, "Aggregating Spindles & Slow Oscillations...");
      var wsSpParts = String(state.microSpBand || "12-15").split("-");
      var wsSpLo = Number(wsSpParts[0]) || 12;
      var wsSpHi = Number(wsSpParts[1]) || 15;
      PA.fetchWithinSubjectModule("micro", {
        biomarker: state.wsMicroBiomarker || "spindle_density",
        sp_fmin: wsSpLo,
        sp_fmax: wsSpHi
      }).then(function (res) {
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
        PA.renderDataTable($("micro_table_wrap"), tbl, { paginate: false });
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

  /** Render micro-architecture KPIs, timeline raster, channel table, and coupling panel. */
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
      { lbl: "SW Slope", val: (s.mean_sw_slope != null ? s.mean_sw_slope + " µV/s" : "—"), sub: "Mean ascending slope (neg→pos)" }
    ];
    PA.renderKpiCards($("micro_kpi_grid"), kpis);

    charts.microTimeline.setData(res);

    var omit = { Recording: true, Awakening: true, Clean_Dur_min: true };
    var cols = (res.table.columns || []).filter(function (c) { return !omit[c]; });
    PA.renderDataTable($("micro_table_wrap"), { columns: cols, rows: res.table.rows || [] }, { paginate: false });
    renderMicroCouplingPanel(res.coupling || null);
  }


  /** Render SO–spindle coupling KPIs, polar histogram, and micro-arousal summary. */
  function renderMicroCouplingPanel(coupling) {
    var panel = $("micro_coupling_panel");
    if (!panel) return;
    if (!coupling || !coupling.summary) {
      panel.classList.add("hidden");
      return;
    }
    panel.classList.remove("hidden");
    var s = coupling.summary;
    PA.renderKpiCards($("coupling_kpi_grid"), [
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
    PA.renderDataTable($("coupling_table_wrap"), { columns: cols, rows: tbl.rows || [] }, { paginate: false });
  }

  /* ====================================================================== */
  /* REM DENSITY, COMPLEXITY, ASYMMETRY/HOT ZONE, dwPLI² & PHYSIOLOGY       */
  /* ====================================================================== */
  /** Debounce rapid eye movement detection requests after parameter edits. */
  function scheduleRemCompute(delayMs) {
    clearTimeout(state.remTimer);
    state.remTimer = setTimeout(computeRemNow, delayMs == null ? 120 : delayMs);
  }

  /** Compute EOG REM density metrics for single-awakening or within-subject scope. */
  function computeRemNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      PA.fetchWithinSubjectModule("rem", {
        biomarker: state.wsRemBiomarker || "rem_density_per_min",
        eog_ch1: ($("rem_ch1_select") && $("rem_ch1_select").value) || "AUTO",
        eog_ch2: ($("rem_ch2_select") && $("rem_ch2_select").value) || "AUTO",
        min_amp_uv: Number(($("rem_min_amp_input") && $("rem_min_amp_input").value) || 50),
        dur_min: Number(($("rem_dur_min_input") && $("rem_dur_min_input").value) || 0.3),
        dur_max: Number(($("rem_dur_max_input") && $("rem_dur_max_input").value) || 1.2),
        rem_only: PA.getSegmentedValue($("rem_scope_seg"), "rem") !== "full"
      }).then(function (res) {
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
        PA.renderDataTable($("rem_table_wrap"), tbl, { paginate: false });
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
      rem_only: PA.getSegmentedValue($("rem_scope_seg"), "rem") !== "full"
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

  /** Render REM summary KPIs, stimulus contrast badge, EOG raster, and events table. */
  function renderRemPayload(res) {
    state.lastRemPayload = res || null;
    if (!res) return;
    PA.updateAutoOptionLabel($("rem_ch1_select"), res.eog_ch1, "Auto-detect");
    PA.updateAutoOptionLabel($("rem_ch2_select"), res.eog_ch2, "Auto-detect");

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
    PA.renderKpiCards($("rem_kpi_grid"), [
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
    PA.renderDataTable($("rem_table_wrap"), { columns: tbl.columns || [], rows: tbl.rows || [] }, { paginate: true, pageSize: 25 });
  }

  /** Compute LZC, permutation/spectral entropy, and Hjorth complexity for active scope. */
  function computeComplexityNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      PA.fetchWithinSubjectModule("complexity", { bin_sec: state.compBinSec || 60 }).then(function (res) {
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
        PA.renderDataTable($("comp_table_wrap"), res.table || { columns: [], rows: [] }, { paginate: false });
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

  /**
   * Transform complexity time courses into chart payload: applies optional
   * z-score normalization and routes non-[0, 1] Hjorth metrics to the right axis.
   */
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

    var nonNormKeys = ["Hjorth_Complexity", "Hjorth_Mobility"];
    var hasHjorthComp = activeKeys.indexOf("Hjorth_Complexity") >= 0;
    var hasHjorthMob = activeKeys.indexOf("Hjorth_Mobility") >= 0;
    var hasNormMetric = activeKeys.some(function (k) { return nonNormKeys.indexOf(k) < 0; });
    var yLabel = "Normalized Index (0–1)";
    var y2Label = "";
    var secKeys = [];
    if (isZ) {
      yLabel = "Z-Score (SD)";
    } else if (hasNormMetric && (hasHjorthComp || hasHjorthMob)) {
      yLabel = "Normalized Index (0–1)";
      secKeys = activeKeys.filter(function (k) { return nonNormKeys.indexOf(k) >= 0; });
      y2Label = (hasHjorthComp && hasHjorthMob) ? "Hjorth Mobility (Hz) / Complexity" : (hasHjorthMob ? "Hjorth Mobility (Hz)" : "Hjorth Complexity");
    } else if (hasHjorthComp && hasHjorthMob) {
      yLabel = "Hjorth Mobility (Hz)";
      y2Label = "Hjorth Complexity";
      secKeys = ["Hjorth_Complexity"];
    } else if (hasHjorthMob) {
      yLabel = "Hjorth Mobility (Hz)";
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

  /** Re-render the complexity time-course canvas after scale or metric pill toggles. */
  function renderCompTraj() {
    var res = state.lastCompPayload;
    if (!res || res.status !== "ok" || !charts.compTraj) return;
    var trajPayload = buildCompTrajDisplayPayload(res);
    charts.compTraj.setData(trajPayload, trajPayload.active_keys);
    if ($("comp_reset_markers_btn")) {
      $("comp_reset_markers_btn").classList.toggle("hidden", !charts.compTraj.hasMarkerEdits());
    }
  }

  /** Render complexity KPI cards, channel bars, metric toggles, trajectory, and table. */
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

    PA.renderKpiCards($("comp_kpi_grid"), [
      { lbl: "Mean LZC (Norm)", val: s.mean_lzc != null ? Number(s.mean_lzc).toFixed(3) : "—", sub: "Lempel-Ziv complexity" },
      { lbl: "Permutation Entropy", val: s.mean_perm_entropy != null ? Number(s.mean_perm_entropy).toFixed(3) : "—", sub: "Order 3 (0–1)" },
      { lbl: "Spectral Entropy", val: s.mean_spectral_entropy != null ? Number(s.mean_spectral_entropy).toFixed(3) : "—", sub: "0.5–45 Hz normalized" },
      { lbl: "Hjorth Mobility", val: s.mean_hjorth_mobility != null ? Number(s.mean_hjorth_mobility).toFixed(3) : "—", sub: "Mean frequency (Hz)" },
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
    PA.setSegmentedValue($("comp_scale_seg"), state.compScaleMode);
    renderCompTraj();

    var tbl = res.table || {};
    var omit = { Recording: true, Awakening: true };
    var cols = (tbl.columns || []).filter(function (c) { return !omit[c]; });
    PA.renderDataTable($("comp_table_wrap"), { columns: cols, rows: tbl.rows || [] }, { paginate: false });
  }

  /** Render Posterior Hot-Zone KPI cards (`ln(Post HF) - ln(Post SWA)`) or fallback notice. */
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
    var hfRng = hz.hf_range || "20–45 Hz";
    if ($("hz_formula_label")) {
      $("hz_formula_label").textContent = "ln(Posterior HF " + hfRng + ") − ln(Posterior SWA 1–4 Hz)";
    }
    PA.renderKpiCards(grid, [
      { lbl: "Posterior SWA (1–4 Hz)", val: (hz.post_swa_uv2 != null ? Number(hz.post_swa_uv2).toFixed(2) + " µV²" : "—"), sub: chSub },
      { lbl: "Posterior HF (" + hfRng + ")", val: (hz.post_hf_uv2 != null ? Number(hz.post_hf_uv2).toFixed(3) + " µV²" : "—"), sub: hfRng },
      { lbl: "Posterior Hot-Zone Index", val: (hz.hot_zone_index != null ? Number(hz.hot_zone_index).toFixed(3) : "—"), sub: "ln(Post_HF) − ln(Post_SWA)" },
      { lbl: "Frontal / Posterior SWA", val: (hz.frontal_post_swa_ratio != null ? Number(hz.frontal_post_swa_ratio).toFixed(2) + "×" : "—"), sub: "Regional slow-wave ratio" }
    ]);
  }

  /** Toggle between Asymmetry/Hot Zone and dwPLI² Connectivity sub-tabs inside Regions. */
  function setRegionsSubtab(tab) {
    state.regionsSubtab = tab === "wpli" ? "wpli" : "hotzone";
    PA.setSegmentedValue($("regions_subtab_seg"), state.regionsSubtab);
    if ($("asym_tab_hotzone")) $("asym_tab_hotzone").classList.toggle("hidden", state.regionsSubtab === "wpli");
    if ($("asym_tab_wpli")) $("asym_tab_wpli").classList.toggle("hidden", state.regionsSubtab !== "wpli");
    PA.ensureModuleFresh("asymmetry");
  }

  /** Fetch debiased squared wPLI (`dwPLI²`) connectivity matrices for current scope. */
  function computeWpliNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      PA.fetchWithinSubjectModule("connectivity", { band: state.wpliBand || "Alpha" }).then(function (res) {
        if (!res) return;
        if (res.status !== "ok") {
          $("wpli_empty_callout").textContent = res.message || "No dwPLI² connectivity data.";
          $("wpli_empty_callout").classList.remove("hidden");
          $("wpli_results_content").classList.add("hidden");
          return;
        }
        $("wpli_empty_callout").classList.add("hidden");
        $("wpli_results_content").classList.remove("hidden");
        var pd = res.plot_data || {};
        if ($("wpli_matrix_title")) $("wpli_matrix_title").textContent = "Within-Subject dwPLI² — " + (res.band || state.wpliBand);
        if (charts.wpliMatrix) charts.wpliMatrix.setMultiData(pd.panels || []);
        PA.renderDataTable($("wpli_table_wrap"), res.stats_table || { columns: [], rows: [] }, { paginate: false });
      }).catch(function () {});
      return;
    }
    var seq = ++state.lastWpliReqSeq;
    apiJson("/api/connectivity/compute").then(function (res) {
      if (seq !== state.lastWpliReqSeq) return;
      renderWpliPayload(res);
    }).catch(function () {});
  }

  /** Render single-awakening `dwPLI²` network KPIs, matrix canvas, and pair table. */
  function renderWpliPayload(res) {
    state.lastWpliPayload = res || null;
    if (!res || res.status !== "ok") {
      $("wpli_empty_callout").textContent = (res && res.message) || "At least 2 clean EEG channels are required to compute functional connectivity (dwPLI²).";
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
      PA.setSegmentedValue($("wpli_band_seg"), band);
    }

    $("wpli_meta_pills").innerHTML =
      "<span class='meta-pill'><span class='meta-pill-lbl'>Awakening:</span> <strong>#" + (res.awakening_num || 1) + "</strong></span>" +
      "<span class='meta-pill is-sage'><span class='meta-pill-lbl'>Electrodes:</span> <strong>" + (res.channels ? res.channels.length : 0) + " ch</strong></span>" +
      "<span class='meta-pill'><span class='meta-pill-lbl'>Segments:</span> <strong>" + (res.n_segments || 0) + "</strong></span>";

    var sum = (res.summaries && res.summaries[band]) || {};
    PA.renderKpiCards($("wpli_kpi_grid"), [
      { lbl: "Global Mean dwPLI²", val: (sum.global_mean != null ? Number(sum.global_mean).toFixed(3) : "—"), sub: band + " network mean" },
      { lbl: "Frontal–Parietal dwPLI²", val: (sum.frontal_parietal != null ? Number(sum.frontal_parietal).toFixed(3) : "—"), sub: "Long-range AP pairs" },
      { lbl: "Inter-Hemispheric dwPLI²", val: (sum.inter_hemispheric != null ? Number(sum.inter_hemispheric).toFixed(3) : "—"), sub: "Homologous L/R pairs" },
      { lbl: "Strongest Pair", val: (sum.strongest_pair || "—"), sub: (sum.strongest_val != null ? ("dwPLI² = " + Number(sum.strongest_val).toFixed(3)) : "No pairs") }
    ]);

    if ($("wpli_matrix_title")) {
      $("wpli_matrix_title").textContent = "Debiased Squared wPLI (dwPLI²) — " + band;
    }
    if (charts.wpliMatrix) {
      charts.wpliMatrix.setData(res.channels || [], (res.matrices && res.matrices[band]) || [], band);
    }

    var tbl = res.table || {};
    var omit = { Recording: true, Awakening: true };
    var cols = (tbl.columns || []).filter(function (c) { return !omit[c]; });
    PA.renderDataTable($("wpli_table_wrap"), { columns: cols, rows: tbl.rows || [] }, { paginate: true, pageSize: 25 });
  }

  /** Debounce autonomic physiology computation after ECG/EMG/Resp channel changes. */
  function schedulePhysiologyCompute(delayMs) {
    clearTimeout(state.physTimer);
    state.physTimer = setTimeout(computePhysiologyNow, delayMs == null ? 80 : delayMs);
  }

  /** Compute ECG heart rate/HRV, chin EMG RMS/atonia, and respiration rate for active scope. */
  function computePhysiologyNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      PA.fetchWithinSubjectModule("physiology", {
        ecg_ch: ($("phys_ecg_select") && $("phys_ecg_select").value) || "AUTO",
        emg_ch: ($("phys_emg_select") && $("phys_emg_select").value) || "AUTO",
        resp_ch: ($("phys_resp_select") && $("phys_resp_select").value) || "AUTO"
      }).then(function (res) {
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
        PA.renderDataTable($("phys_table_wrap"), res.table || { columns: [], rows: [] }, { paginate: false });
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

  /** Render a single autonomic modality card (KPIs + trace canvas) or absent notice. */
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
    PA.renderKpiCards(kpiEl, kpiItems);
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

  /** Render all three autonomic modality panels, stimulus delta strip, and summary table. */
  function renderPhysiologyPayload(res) {
    state.lastPhysPayload = res || null;
    if (!res) return;
    var ecg = res.ecg || {};
    var emg = res.emg || {};
    var resp = res.resp || {};
    PA.updateAutoOptionLabel($("phys_ecg_select"), ecg.detected ? ecg.channel : null, "Auto-detect");
    PA.updateAutoOptionLabel($("phys_emg_select"), emg.detected ? emg.channel : null, "Auto-detect");
    PA.updateAutoOptionLabel($("phys_resp_select"), resp.detected ? resp.channel : null, "Auto-detect");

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
      { lbl: "Mean EMG RMS", val: (emg.mean_rms_uv != null ? emg.mean_rms_uv + " µV" : "—"), sub: emg.filter_range_hz || "10–90 Hz" },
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
    PA.renderDataTable($("phys_table_wrap"), { columns: cols, rows: tbl.rows || [] }, { paginate: false });
  }

  /** Fetch homologous hemispheric asymmetry and AP spectral gradients for active scope. */
  function computeAsymmetryNow() {
    if (!state.preprocessed) return;
    if (state.viewScope !== "single") {
      PA.fetchWithinSubjectModule("asymmetry", { band: state.asymBand || "Alpha" }).then(function (res) {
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
        PA.renderDataTable($("asym_table_wrap"), res.table || { columns: [], rows: [] }, { paginate: false });
      }).catch(function () {});
      return;
    }
    var seq = ++state.lastAsymReqSeq;
    apiJson("/api/asymmetry/compute").then(function (res) {
      if (seq !== state.lastAsymReqSeq) return;
      renderAsymmetryPayload(res);
    }).catch(function () {});
  }

  /** Render asymmetry and AP gradient diverging bars, ratio pills, and Hot Zone panel. */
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
    PA.renderDataTable($("asym_table_wrap"), { columns: cols, rows: res.table.rows || [] }, { paginate: false });
    renderHotZonePanel(res.hot_zone || null);
  }

  /* ====================================================================== */
  /* TOPOMAPS & SPECTROGRAM                                                 */
  /* ====================================================================== */
  /** Sync topomap window width, scale mode, split comparison, and marker pills from config. */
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
    PA.setSegmentedValue($("topo_scale_seg"), state.topoScaleMode);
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

  /** Show/hide split-screen width controls and refresh Baseline vs Stim duration badge. */
  function updateSplitBadgeUI() {
    var splitOn = $("compare_stim_chk").checked;
    $("split_width_controls").classList.toggle("hidden", !splitOn);
    $("split_width_badge").textContent = "Baseline: " + state.splitPreSec + "s · Stim: " + state.splitPostSec + "s";
  }

  /** Sync spectrogram channel chips, STFT window/fmax sliders, and colormap selector. */
  function syncTfrControlsFromState(tfrCfg, art) {
    tfrCfg = tfrCfg || {};
    var eegChs = (art && art.eeg_channels) ? art.eeg_channels : [];
    state.eegChannels = eegChs.slice();
    widgets.tfrChanMs.setOptions(eegChs, tfrCfg.channels || []);
    if (tfrCfg.win_sec != null) {
      $("tfr_win_slider").value = String(tfrCfg.win_sec);
      $("tfr_win_val").textContent = tfrCfg.win_sec + " s";
      PA.syncSliderTrack($("tfr_win_slider"));
    }
    if (tfrCfg.fmax != null) {
      $("tfr_fmax_slider").value = String(tfrCfg.fmax);
      $("tfr_fmax_val").textContent = tfrCfg.fmax + " Hz";
      PA.syncSliderTrack($("tfr_fmax_slider"));
    }
    if (tfrCfg.cmap) {
      $("tfr_cmap_select").value = tfrCfg.cmap;
      charts.tfr.setColormap(tfrCfg.cmap);
    }
  }

  /** Debounce whole-window scalp topography requests across single and within-subject modes. */
  function scheduleWholeTopomap(delayMs) {
    clearTimeout(state.wholeTopoTimer);
    state.wholeTopoTimer = setTimeout(function () {
      if (!state.preprocessed) return;
      if (state.viewScope !== "single") {
        PA.fetchWithinSubjectModule("topomap", {}).then(function (res) {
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
      apiJson("/api/topomap/whole?theme=" + encodeURIComponent(PA.currentTheme)).then(function (res) {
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

  /** Debounce sliding sub-window or Baseline-vs-Stimulus split scalp topography computation. */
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
        // Request light-themed palette hint; client Canvas applyTheme/LUT renders actual surface theme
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

  /** Debounce sequence-guarded STFT time-frequency spectrogram computation. */
  function scheduleSpectrogram(delayMs) {
    clearTimeout(state.tfrTimer);
    state.tfrTimer = setTimeout(function () {
      if (!state.preprocessed) return;
      var chans = widgets.tfrChanMs.getSelected();
      if (!chans.length) {
        $("tfr_empty_callout").classList.remove("hidden");
        $("tfr_plot_card").classList.add("hidden");
        return;
      }
      if (state.viewScope !== "single") {
        PA.fetchWithinSubjectModule("spectrogram", {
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
          $("tfr_subtitle").textContent = PA.getRecLabel();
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


  PA.renderSpectralPayload = renderSpectralPayload;
  PA.scheduleAperiodicCompute = scheduleAperiodicCompute;
  PA.renderAperiodicPayload = renderAperiodicPayload;
  PA.scheduleTrajectoryCompute = scheduleTrajectoryCompute;
  PA.renderTrajectoryPayload = renderTrajectoryPayload;
  PA.setMicroLoading = setMicroLoading;
  PA.computeMicroNow = computeMicroNow;
  PA.renderMicroPayload = renderMicroPayload;
  PA.renderMicroCouplingPanel = renderMicroCouplingPanel;
  PA.scheduleRemCompute = scheduleRemCompute;
  PA.computeRemNow = computeRemNow;
  PA.renderRemPayload = renderRemPayload;
  PA.computeComplexityNow = computeComplexityNow;
  PA.buildCompTrajDisplayPayload = buildCompTrajDisplayPayload;
  PA.renderCompTraj = renderCompTraj;
  PA.renderComplexityPayload = renderComplexityPayload;
  PA.renderHotZonePanel = renderHotZonePanel;
  PA.setRegionsSubtab = setRegionsSubtab;
  PA.computeWpliNow = computeWpliNow;
  PA.renderWpliPayload = renderWpliPayload;
  PA.schedulePhysiologyCompute = schedulePhysiologyCompute;
  PA.computePhysiologyNow = computePhysiologyNow;
  PA.renderPhysModality = renderPhysModality;
  PA.renderPhysiologyPayload = renderPhysiologyPayload;
  PA.computeAsymmetryNow = computeAsymmetryNow;
  PA.renderAsymmetryPayload = renderAsymmetryPayload;
  PA.syncTopoControlsFromState = syncTopoControlsFromState;
  PA.updateSplitBadgeUI = updateSplitBadgeUI;
  PA.syncTfrControlsFromState = syncTfrControlsFromState;
  PA.scheduleWholeTopomap = scheduleWholeTopomap;
  PA.scheduleDynamicTopomap = scheduleDynamicTopomap;
  PA.scheduleSpectrogram = scheduleSpectrogram;
})(window);
