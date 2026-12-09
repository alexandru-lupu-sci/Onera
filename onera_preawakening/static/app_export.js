/**
 * @fileoverview Single-recording batch master export (`.xlsx`, wide `.xlsx_wide`, `.csv`/`.zip`),
 * per-table CSV/XLSX download routing (including within-subject tables), and unified
 * figure export dropdown menu (On-screen PNG + server-side APA 7th PNG/SVG).
 */
(function (global) {
  "use strict";

  var PA = global.OneraPreAwakening;
  var C = PA.C;
  var $ = PA.$;
  var apiJson = PA.apiJson;
  var state = PA.state;
  var charts = PA.charts;

  /** Collect checked export sheet group keys from the master export checklist. */
  function getSelectedExportGroups() {
    var out = [];
    document.querySelectorAll(".export-group-chk").forEach(function (chk) {
      if (chk.checked) out.push(chk.value);
    });
    return out;
  }

  /** Launch background multi-awakening master workbook computation and subscribe via SSE. */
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

  /** Update live inline directory-collision warning banners for Single Recording and Batch Study exports. */
  function syncExportDirCollisionWarnings() {
    var singleSources = [
      {
        label: "raw data folder",
        getValue: function () { return $("data_dir_input") ? $("data_dir_input").value : ""; }
      },
      {
        label: "markers folder",
        getValue: function () { return $("markers_dir_input") ? $("markers_dir_input").value : ""; }
      }
    ];
    C.updateDirCollisionBanner($("export_dir_warn_banner"), {
      outputInputEl: $("export_dir_input"),
      inputSources: singleSources,
      examplesText: "existing <code>.xlsx</code>, <code>.csv</code>, or marker files",
      onRedirect: function () {
        syncExportDirCollisionWarnings();
      }
    });

    var studySources = [
      {
        label: "raw data folder",
        getValue: function () {
          var s = $("study_data_dir_input") ? $("study_data_dir_input").value : "";
          return s || ($("data_dir_input") ? $("data_dir_input").value : "");
        }
      },
      {
        label: "markers folder",
        getValue: function () {
          var s = $("study_markers_dir_input") ? $("study_markers_dir_input").value : "";
          return s || ($("markers_dir_input") ? $("markers_dir_input").value : "");
        }
      }
    ];
    C.updateDirCollisionBanner($("study_export_dir_warn_banner"), {
      outputInputEl: $("study_export_dir_input"),
      inputSources: studySources,
      examplesText: "existing <code>.xlsx</code>, <code>.csv</code>, or marker files",
      onRedirect: function () {
        syncExportDirCollisionWarnings();
      }
    });
  }

  /** Sync master export filename suffix (`_Summary` vs `_Wide`) and extension (`.xlsx`/`.csv`/`.zip`). */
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

  /** Render master export status summary, sheet preview tabs, and paginated preview table. */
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
    syncExportDirCollisionWarnings();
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
      PA.renderDataTable($("batch_table_wrap"), activeSh.table, { paginate: true, pageSize: 25 });
    } else {
      PA.renderDataTable($("batch_table_wrap"), res.table, { paginate: false });
    }
  }

  var _figMenuState = { el: null, activeBtn: null, getSpec: null, docBound: false };

  /** Hide the shared figure export menu and clear its active anchor state. */
  function closeFigureExportMenu() {
    if (_figMenuState.el) _figMenuState.el.classList.add("hidden");
    _figMenuState.activeBtn = null;
    _figMenuState.getSpec = null;
  }

  /** Lazily create and wire the floating figure export menu (As Shown PNG / APA 7th PNG & SVG). */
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
          global.OneraPlots.exportPng(spec.canvas, (spec.baseName || "onera_figure") + ".png", {
            title: spec.title || "",
            subtitle: spec.subtitle || "",
            legendItems: spec.legendItems || [],
            theme: PA.currentTheme
          });
          return;
        }
        var fmt = mode === "apa_svg" ? "svg" : "png";
        var prevTxt = btn ? btn.textContent : "";
        if (btn) {
          btn.disabled = true;
          btn.textContent = "Exporting…";
        }
        C.downloadPostFile("/api/figure/export", {
          kind: spec.kind,
          fmt: fmt,
          include_title: Boolean(state.apaIncludeTitle),
          title: spec.apaTitle || spec.title || "",
          filename: (spec.baseName || "onera_figure") + "_APA7." + fmt,
          data: spec.data || {}
        }, (spec.baseName || "onera_figure") + "_APA7." + fmt, "Figure export failed").catch(function (err) {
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

  /** Attach the shared floating figure-export menu to `btnEl` positioned within viewport bounds. */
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

  /** Download `tableName` as `csv`/`xlsx`/`xlsx_wide`, substituting within-subject tables when active. */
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
    } else if (state.viewScope && state.viewScope !== "single" && state.wsPayloads) {
      var wsModMap = {
        bandpower: "spectral",
        aperiodic: "spectral",
        trajectory: "trajectory",
        micro: "micro",
        coupling: "micro",
        rem: "rem",
        complexity: "complexity",
        asymmetry: "asymmetry",
        wpli: "connectivity",
        physiology: "physiology"
      };
      var modKey = wsModMap[tableName];
      var wsRes = modKey ? state.wsPayloads[modKey] : null;
      if (wsRes) {
        var wsTbl = null;
        if (tableName === "coupling" && wsRes.coupling_table && wsRes.coupling_table.columns && wsRes.coupling_table.columns.length) {
          wsTbl = wsRes.coupling_table;
        } else if (wsRes.summary_table && wsRes.summary_table.columns && wsRes.summary_table.columns.length) {
          wsTbl = wsRes.summary_table;
        } else if (wsRes.table && wsRes.table.columns && wsRes.table.columns.length) {
          wsTbl = wsRes.table;
        } else if (wsRes.stats_table && wsRes.stats_table.columns && wsRes.stats_table.columns.length) {
          wsTbl = wsRes.stats_table;
        }
        if (wsTbl && wsTbl.rows && wsTbl.rows.length) {
          payload.table_data = wsTbl;
          payload.filename = PA.getRecLabel() + "_within_subject_" + tableName + "." + chosenFmt;
        }
      }
    }
    C.downloadPostFile(
      "/api/export/download",
      payload,
      payload.filename || ("onera_" + tableName + "." + chosenFmt),
      "Export failed"
    ).catch(function (err) {
      alert(err.message);
    });
  }

  /** Bind direct light-theme PNG export for Zone A validation/artifact canvases. */
  function bindSimplePngExport(btnId, canvasId, getMeta) {
    var btn = $(btnId);
    if (!btn) return;
    btn.onclick = function () {
      var meta = getMeta();
      global.OneraPlots.exportPng($(canvasId), meta.filename, {
        title: meta.title,
        subtitle: meta.subtitle,
        theme: "light"
      });
    };
  }

  /** Wire CSV and XLSX download button pairs for all Zone B analysis tables. */
  function bindTableDownloadPairs() {
    var pairs = [
      ["stages", "stages"],
      ["stats", "stats"],
      ["bp", "bandpower"],
      ["ap", "aperiodic"],
      ["traj", "trajectory"],
      ["micro", "micro"],
      ["coupling", "coupling"],
      ["rem", "rem"],
      ["comp", "complexity"],
      ["asym", "asymmetry"],
      ["wpli", "wpli"],
      ["phys", "physiology"]
    ];
    pairs.forEach(function (pair) {
      var prefix = pair[0], tableName = pair[1];
      if ($("download_" + prefix + "_csv_btn")) {
        $("download_" + prefix + "_csv_btn").onclick = function () { downloadTableFile(tableName, "csv"); };
      }
      if ($("download_" + prefix + "_xlsx_btn")) {
        $("download_" + prefix + "_xlsx_btn").onclick = function () { downloadTableFile(tableName, "xlsx"); };
      }
    });
  }

  /** Attach figure export dropdowns for ECG, EMG, and Respiration canvases (single & within-subject). */
  function bindPhysFigureExports() {
    var mods = [
      {
        btnId: "save_phys_ecg_png_btn",
        canvasId: "phys_ecg_canvas",
        key: "ecg",
        chartKey: "physEcg",
        kind: "phys_ecg",
        wsSuffix: "_within_subject_hr",
        wsTitle: "Within-Subject Heart Rate",
        wsApaTitle: "Within-Subject Pre-Awakening Heart Rate",
        ssSuffix: "_ecg_heart_rate",
        ssTitle: "Pre-Awakening Instantaneous Heart Rate (BPM)",
        ssApaTitle: "Pre-Awakening Instantaneous Heart Rate",
        labelPrefix: "Heart Rate",
        fallbackCh: "ECG",
        yLabel: "Heart Rate (BPM)"
      },
      {
        btnId: "save_phys_emg_png_btn",
        canvasId: "phys_emg_canvas",
        key: "emg",
        chartKey: "physEmg",
        kind: "phys_emg",
        wsSuffix: "_within_subject_emg",
        wsTitle: "Within-Subject Chin EMG Tone",
        wsApaTitle: "Within-Subject Pre-Awakening Submental EMG Tone",
        ssSuffix: "_chin_emg_rms",
        ssTitle: "Pre-Awakening Chin EMG RMS (µV)",
        ssApaTitle: "Pre-Awakening Submental EMG Tone",
        labelPrefix: "Chin EMG",
        fallbackCh: "EMG",
        yLabel: "Chin EMG RMS (µV)"
      },
      {
        btnId: "save_phys_resp_png_btn",
        canvasId: "phys_resp_canvas",
        key: "resp",
        chartKey: "physResp",
        kind: "phys_resp",
        wsSuffix: "_within_subject_resp",
        wsTitle: "Within-Subject Respiration Rate",
        wsApaTitle: "Within-Subject Pre-Awakening Respiration Rate",
        ssSuffix: "_respiration_rate",
        ssTitle: "Pre-Awakening Breathing Rate (breaths/min)",
        ssApaTitle: "Pre-Awakening Respiration Rate",
        labelPrefix: "Breathing Rate",
        fallbackCh: "Resp",
        yLabel: "Breathing Rate (breaths/min)"
      }
    ];
    mods.forEach(function (cfg) {
      bindFigureExportDropdown($(cfg.btnId), function () {
        var rec = PA.getRecLabel();
        if (state.viewScope !== "single" && state.wsPayloads.physiology && state.wsPayloads.physiology[cfg.key]) {
          return {
            kind: cfg.kind,
            canvas: $(cfg.canvasId),
            baseName: rec + cfg.wsSuffix,
            title: cfg.wsTitle,
            apaTitle: cfg.wsApaTitle,
            subtitle: rec,
            data: state.wsPayloads.physiology[cfg.key]
          };
        }
        var ph = state.lastPhysPayload || {};
        var modData = ph[cfg.key] || {};
        var chObj = charts[cfg.chartKey];
        var mk = (chObj && chObj.getFilteredMarkers) ? chObj.getFilteredMarkers(ph.markers) : (ph.markers || []);
        return {
          kind: cfg.kind,
          canvas: $(cfg.canvasId),
          baseName: rec + cfg.ssSuffix,
          title: cfg.ssTitle,
          apaTitle: cfg.ssApaTitle,
          subtitle: PA.getAwakeSubtitle(),
          data: {
            times_min: modData.times_min || [],
            values: modData.values || [],
            label: cfg.labelPrefix + " (" + (modData.channel || cfg.fallbackCh) + ")",
            y_label: cfg.yLabel,
            total_dur_min: ph.total_dur_min || 10,
            markers: mk
          }
        };
      });
    });
  }

  /** Attach figure export dropdowns for hemispheric asymmetry and AP gradient charts. */
  function bindAsymFigureExports() {
    var specs = [
      {
        btnId: "save_asym_pairs_png_btn",
        canvasId: "asym_pairs_canvas",
        kind: "asym_pairs",
        wsKey: "pair_items",
        wsSuffix: "_within_subject_asym_pairs",
        ssSuffix: "_hemispheric_asymmetry",
        titleSuffix: " Hemispheric Asymmetry",
        ssTitleSuffix: " Hemispheric Asymmetry ln(Right) − ln(Left)",
        apaSuffix: " Hemispheric Asymmetry Index",
        yLabel: "Homologous Electrode Pair",
        xSuffix: " Log Asymmetry Index (ln[Right] − ln[Left])",
        mapItems: function (as, band) {
          return (as.pairs || []).map(function (p) {
            return { label: p.pair, value: p.values ? p.values[band] : null };
          });
        }
      },
      {
        btnId: "save_asym_ap_png_btn",
        canvasId: "asym_ap_canvas",
        kind: "asym_ap",
        wsKey: "ap_items",
        wsSuffix: "_within_subject_asym_ap",
        ssSuffix: "_anterior_posterior_gradients",
        titleSuffix: " Anterior–Posterior Gradients",
        ssTitleSuffix: " Anterior–Posterior Gradients",
        apaSuffix: " Anterior–Posterior Spectral Gradients",
        yLabel: "Regional Contrast",
        xSuffix: " Anterior–Posterior Gradient (ln[Anterior] − ln[Posterior])",
        mapItems: function (as, band) {
          return (as.ap_gradients || []).map(function (g) {
            return { label: g.label, value: g.log_values ? g.log_values[band] : null };
          });
        }
      }
    ];
    specs.forEach(function (cfg) {
      bindFigureExportDropdown($(cfg.btnId), function () {
        var rec = PA.getRecLabel();
        var band = state.asymBand || "Alpha";
        if (state.viewScope !== "single" && state.wsPayloads.asymmetry) {
          return {
            kind: cfg.kind,
            canvas: $(cfg.canvasId),
            baseName: rec + cfg.wsSuffix,
            title: band + cfg.titleSuffix,
            apaTitle: band + cfg.apaSuffix,
            subtitle: rec,
            data: {
              items: state.wsPayloads.asymmetry[cfg.wsKey] || [],
              x_label: band + cfg.xSuffix,
              y_label: cfg.yLabel
            }
          };
        }
        var as = state.lastAsymPayload || {};
        return {
          kind: cfg.kind,
          canvas: $(cfg.canvasId),
          baseName: rec + cfg.ssSuffix,
          title: band + cfg.ssTitleSuffix,
          apaTitle: band + cfg.apaSuffix,
          subtitle: PA.getAwakeSubtitle(),
          data: {
            items: cfg.mapItems(as, band),
            x_label: band + cfg.xSuffix,
            y_label: cfg.yLabel
          }
        };
      });
    });
  }

  /** Bind export menus to every hypnogram, module chart, and Group Figures Studio canvas. */
  function bindAllFigureExports() {
    bindFigureExportDropdown($("hypno_save_png_btn"), function () {
      var tc = (state.overview && state.overview.target_config) || {};
      var hyp = (state.overview && state.overview.hypnogram) || {};
      var dispMarkers = (charts.hypno && charts.hypno.getDisplayMarkers) ? charts.hypno.getDisplayMarkers() : (hyp.markers || []);
      return {
        kind: "hypno",
        canvas: $("hypno_canvas"),
        baseName: PA.getRecLabel() + "_hypnogram",
        title: "Whole-Night Hypnogram — " + PA.getRecLabel(),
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

    bindSimplePngExport("save_psd_raw_png_btn", "psd_raw_canvas", function () {
      return {
        filename: PA.getRecLabel() + "_psd_before_filters.png",
        title: "Cortical EEG PSD — BEFORE Filters (Re-referenced Raw)",
        subtitle: "Recording: " + PA.getRecLabel() + " | Awakening #1"
      };
    });
    bindSimplePngExport("save_psd_filt_png_btn", "psd_filt_canvas", function () {
      return {
        filename: PA.getRecLabel() + "_psd_after_filters.png",
        title: "Cortical EEG PSD — AFTER Filters",
        subtitle: "Recording: " + PA.getRecLabel() + " | Awakening #1"
      };
    });
    bindSimplePngExport("save_art_bar_png_btn", "art_bar_canvas", function () {
      var art = state.lastArtPayload || {};
      return {
        filename: PA.getRecLabel() + "_artifact_summary.png",
        title: "Artifact Rejection Summary",
        subtitle: PA.getAwakeSubtitle("Retained " + (art.n_clean || 0) + " / " + (art.n_total || 0) + " epochs")
      };
    });
    bindSimplePngExport("save_art_before_png_btn", "art_before_canvas", function () {
      return {
        filename: PA.getRecLabel() + "_psd_before_rejection.png",
        title: "PSD BEFORE Artifact Rejection",
        subtitle: PA.getAwakeSubtitle()
      };
    });
    bindSimplePngExport("save_art_after_png_btn", "art_after_canvas", function () {
      return {
        filename: PA.getRecLabel() + "_psd_after_rejection.png",
        title: "PSD AFTER Artifact Rejection",
        subtitle: PA.getAwakeSubtitle()
      };
    });

    bindFigureExportDropdown($("save_spectral_psd_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.spectral && state.wsPayloads.spectral.apa_data) {
        var wsSp = state.wsPayloads.spectral;
        var wsApa = Object.assign({}, wsSp.apa_data, { show_bands: Boolean(state.psdShowBands) });
        return {
          kind: "group_psd",
          canvas: $("spectral_psd_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_psd",
          title: "Within-Subject Power Spectral Density",
          apaTitle: "Within-Subject Power Spectral Density",
          subtitle: PA.getRecLabel(),
          data: wsApa
        };
      }
      var sp = state.lastSpectralPayload || {};
      var ap = state.lastAperiodicPayload || {};
      var psdAggVal = sp.psd_agg || state.psdAgg || "Mean";
      var isMedPsd = String(psdAggVal).indexOf("Median") >= 0;
      return {
        kind: "spectral_psd",
        canvas: $("spectral_psd_canvas"),
        baseName: PA.getRecLabel() + (isMedPsd ? "_clean_median_psd" : "_clean_mean_psd"),
        title: (isMedPsd ? "Median" : "Mean") + " Power Spectral Density — " + psdAggVal,
        apaTitle: "Pre-Awakening Power Spectral Density",
        subtitle: PA.getAwakeSubtitle("Clean Epochs: " + (sp.n_clean || 0)),
        data: {
          curve: sp.psd_curve || {},
          psd_agg: psdAggVal,
          bands: sp.selected_bands || [],
          show_bands: Boolean(state.psdShowBands),
          aperiodic: (ap && ap.status === "ok") ? ap.overlay : null,
          show_aperiodic: Boolean($("aperiodic_overlay_chk") && $("aperiodic_overlay_chk").checked)
        }
      };
    });

    bindFigureExportDropdown($("save_traj_bands_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.trajectory) {
        var wsTr = state.wsPayloads.trajectory;
        var wsTrData = wsTr.mode === "mean" ? Object.assign({}, wsTr, { visible_series: state.trajVisibleBands || [] }) : (wsTr.apa_data || {});
        return {
          kind: "group_trajectory",
          canvas: $("traj_bands_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_trajectory",
          title: "Within-Subject Bandpower Trajectory",
          apaTitle: "Within-Subject Pre-Awakening Bandpower Evolution",
          subtitle: PA.getRecLabel(),
          data: wsTrData
        };
      }
      var tr = state.lastTrajPayload || {};
      var mk = (charts.trajBands && charts.trajBands.getFilteredMarkers) ? charts.trajBands.getFilteredMarkers(tr.markers) : (tr.markers || []);
      return {
        kind: "traj_bands",
        canvas: $("traj_bands_canvas"),
        baseName: PA.getRecLabel() + "_trajectory_bands",
        title: "Pre-Awakening Bandpower Trajectory",
        apaTitle: "Pre-Awakening Bandpower Evolution",
        subtitle: PA.getAwakeSubtitle("Bin: " + state.trajBinSec + " s"),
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
      if (state.viewScope !== "single" && state.wsPayloads.trajectory && state.wsPayloads.trajectory.ratio_series) {
        var wsTrR = state.wsPayloads.trajectory;
        return {
          kind: "traj_ratios",
          canvas: $("traj_ratios_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_trajectory_ratios",
          title: "Within-Subject Arousal & Depth Ratios",
          apaTitle: "Within-Subject Arousal and Depth Ratios",
          subtitle: PA.getRecLabel(),
          data: {
            bin_centers_min: wsTrR.bin_centers_min || [],
            ratio_series: wsTrR.ratio_series || {},
            err_series: wsTrR.err_series || {},
            err_label: wsTrR.err_label || "±SEM",
            total_dur_min: wsTrR.total_dur_min || 10,
            markers: []
          }
        };
      }
      var tr = state.lastTrajPayload || {};
      var mk = (charts.trajRatios && charts.trajRatios.getFilteredMarkers) ? charts.trajRatios.getFilteredMarkers(tr.markers) : (tr.markers || []);
      return {
        kind: "traj_ratios",
        canvas: $("traj_ratios_canvas"),
        baseName: PA.getRecLabel() + "_trajectory_ratios",
        title: "Pre-Awakening Arousal & Depth Ratios",
        apaTitle: "Pre-Awakening Arousal and Depth Ratios",
        subtitle: PA.getAwakeSubtitle("Bin: " + state.trajBinSec + " s"),
        data: {
          bin_centers_min: tr.bin_centers_min || [],
          ratio_series: tr.ratio_series || {},
          total_dur_min: tr.total_dur_min || 10,
          markers: mk
        }
      };
    });

    bindFigureExportDropdown($("save_micro_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.micro && state.wsPayloads.micro.apa_data) {
        return {
          kind: "group_biomarker",
          canvas: $("micro_ws_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_" + (state.wsMicroBiomarker || "spindles"),
          title: "Within-Subject Spindles & SO Comparison",
          apaTitle: "Within-Subject Spindles and Slow Oscillations",
          subtitle: PA.getRecLabel(),
          data: state.wsPayloads.micro.apa_data
        };
      }
      var mi = state.lastMicroPayload || {};
      var mk = (charts.microTimeline && charts.microTimeline.getFilteredMarkers) ? charts.microTimeline.getFilteredMarkers(mi.markers) : (mi.markers || []);
      return {
        kind: "micro_timeline",
        canvas: $("micro_timeline_canvas"),
        baseName: PA.getRecLabel() + "_spindles_so_timeline",
        title: "Spindles & Slow Oscillations Timeline",
        apaTitle: "Pre-Awakening Spindles and Slow Oscillations",
        subtitle: PA.getAwakeSubtitle("Spindle Band: " + state.microSpBand + " Hz"),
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
      if (state.viewScope !== "single" && state.wsPayloads.micro && state.wsPayloads.micro.coupling_panels && state.wsPayloads.micro.coupling_panels.length) {
        var cp0 = state.wsPayloads.micro.coupling_panels[0];
        return {
          kind: "coupling_polar",
          canvas: $("coupling_polar_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_so_spindle_coupling",
          title: "Within-Subject SO–Spindle Phase Coupling Polar Histogram",
          apaTitle: "Within-Subject Slow-Oscillation–Spindle Phase Coupling",
          subtitle: PA.getRecLabel(),
          data: cp0
        };
      }
      var mi = state.lastMicroPayload || {};
      var hist = (mi.coupling && mi.coupling.histogram) || {};
      return {
        kind: "coupling_polar",
        canvas: $("coupling_polar_canvas"),
        baseName: PA.getRecLabel() + "_so_spindle_coupling",
        title: "SO–Spindle Phase Coupling Polar Histogram",
        apaTitle: "Slow-Oscillation–Spindle Phase Coupling",
        subtitle: PA.getAwakeSubtitle("Spindle Band: " + state.microSpBand + " Hz"),
        data: hist
      };
    });

    bindFigureExportDropdown($("save_rem_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.rem && state.wsPayloads.rem.apa_data) {
        return {
          kind: "group_biomarker",
          canvas: $("rem_ws_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_" + (state.wsRemBiomarker || "rem_density"),
          title: "Within-Subject REM Density Comparison",
          apaTitle: "Within-Subject REM Density Comparison",
          subtitle: PA.getRecLabel(),
          data: state.wsPayloads.rem.apa_data
        };
      }
      var rm = state.lastRemPayload || {};
      var mk = (charts.remTrace && charts.remTrace.getFilteredMarkers) ? charts.remTrace.getFilteredMarkers(rm.markers) : (rm.markers || []);
      return {
        kind: "rem_raster",
        canvas: $("rem_trace_canvas"),
        baseName: PA.getRecLabel() + "_rem_density_trace",
        title: "Cleaned EOG Trace & Detected REM Raster",
        apaTitle: "Pre-Awakening EOG Trace and Rapid Eye Movements",
        subtitle: PA.getAwakeSubtitle(),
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

    bindFigureExportDropdown($("save_comp_bar_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.complexity) {
        var wsCp = state.wsPayloads.complexity;
        var dataComp = (state.viewScope === "mean" && wsCp.per_channel && wsCp.per_channel.length)
          ? { per_channel: wsCp.per_channel }
          : { groups: wsCp.groups || [] };
        return {
          kind: "comp_bar",
          canvas: $("comp_bar_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_complexity",
          title: "Within-Subject Complexity & Entropy",
          apaTitle: "Within-Subject Lempel-Ziv Complexity and Spectral Entropy",
          subtitle: PA.getRecLabel(),
          data: dataComp
        };
      }
      var cp = state.lastCompPayload || {};
      return {
        kind: "comp_bar",
        canvas: $("comp_bar_canvas"),
        baseName: PA.getRecLabel() + "_complexity_channels",
        title: "Per-Channel LZC & Spectral Entropy",
        apaTitle: "Per-Channel Lempel-Ziv Complexity and Spectral Entropy",
        subtitle: PA.getAwakeSubtitle(),
        data: { per_channel: cp.per_channel || [] }
      };
    });

    bindFigureExportDropdown($("save_comp_traj_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.complexity && state.wsPayloads.complexity.time_course) {
        return {
          kind: "comp_traj",
          canvas: $("comp_traj_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_complexity_traj",
          title: "Within-Subject Complexity Time-Course",
          apaTitle: "Within-Subject Complexity Time-Course",
          subtitle: PA.getRecLabel(),
          data: state.wsPayloads.complexity.time_course
        };
      }
      var cp = state.lastCompPayload || {};
      var disp = (cp && cp.status === "ok") ? PA.buildCompTrajDisplayPayload(cp) : {};
      var mk = (charts.compTraj && charts.compTraj.getFilteredMarkers) ? charts.compTraj.getFilteredMarkers(disp.markers) : (disp.markers || []);
      disp.markers = mk;
      disp.visible_series = disp.active_keys || [];
      return {
        kind: "comp_traj",
        canvas: $("comp_traj_canvas"),
        baseName: PA.getRecLabel() + "_complexity_trajectory",
        title: "Complexity Time-Course Approaching Awakening",
        apaTitle: "Complexity Time-Course Approaching Awakening",
        subtitle: PA.getAwakeSubtitle("Bin: " + state.compBinSec + " s"),
        data: disp
      };
    });

    bindFigureExportDropdown($("save_wpli_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.connectivity && state.wsPayloads.connectivity.apa_data) {
        return {
          kind: "group_wpli",
          canvas: $("wpli_matrix_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_wpli",
          title: "Within-Subject Functional Connectivity (dwPLI²)",
          apaTitle: "Within-Subject Functional Connectivity (dwPLI²)",
          subtitle: PA.getRecLabel(),
          data: state.wsPayloads.connectivity.apa_data
        };
      }
      var wp = state.lastWpliPayload || {};
      var band = state.wpliBand || "Alpha";
      return {
        kind: "wpli_matrix",
        canvas: $("wpli_matrix_canvas"),
        baseName: PA.getRecLabel() + "_wpli_" + band.toLowerCase().replace(/\s+/g, "_"),
        title: "Functional Connectivity (dwPLI²) — " + band,
        apaTitle: "Functional Connectivity (dwPLI²) — " + band,
        subtitle: PA.getAwakeSubtitle(),
        data: {
          channels: wp.channels || [],
          matrix: (wp.matrices && wp.matrices[band]) || [],
          band: band
        }
      };
    });

    bindAsymFigureExports();
    bindPhysFigureExports();

    bindFigureExportDropdown($("save_whole_topo_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.topomap && state.wsPayloads.topomap.apa_data) {
        return {
          kind: "group_topomap",
          canvas: $("whole_topo_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_topomap",
          title: "Within-Subject Scalp Topography",
          apaTitle: "Within-Subject Scalp Topography",
          subtitle: PA.getRecLabel(),
          data: state.wsPayloads.topomap.apa_data
        };
      }
      var wt = state.lastWholeTopoData || {};
      return {
        kind: "whole_topo",
        canvas: $("whole_topo_canvas"),
        baseName: PA.getRecLabel() + "_whole_window_topomap",
        title: wt.title || "Whole-Window Scalp Topography",
        apaTitle: "Whole-Window Scalp Topography",
        subtitle: wt.subtitle || PA.getAwakeSubtitle(),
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
        baseName: PA.getRecLabel() + "_time_resolved_topomap",
        title: dt.title || "Time-Resolved Scalp Topography",
        apaTitle: "Time-Resolved Scalp Topography",
        subtitle: dt.subtitle || PA.getAwakeSubtitle(),
        data: {
          cmap: dt.cmap || "viridis",
          unit: dt.unit || "",
          geometry: dt.geometry || null,
          rows: dt.rows || []
        }
      };
    });

    bindFigureExportDropdown($("save_tfr_png_btn"), function () {
      if (state.viewScope !== "single" && state.wsPayloads.spectrogram && state.wsPayloads.spectrogram.apa_data) {
        return {
          kind: "group_spectrogram",
          canvas: $("tfr_multi_canvas"),
          baseName: PA.getRecLabel() + "_within_subject_spectrogram",
          title: "Within-Subject Spectrogram",
          apaTitle: "Within-Subject Pre-Awakening Spectrogram",
          subtitle: PA.getRecLabel(),
          data: state.wsPayloads.spectrogram.apa_data
        };
      }
      var tfr = state.lastTfrPayload || {};
      var cmapSel = ($("tfr_cmap_select") && $("tfr_cmap_select").value) || tfr.cmap || "RdBu_r";
      var mk = (charts.tfr && charts.tfr.getFilteredMarkers) ? charts.tfr.getFilteredMarkers(tfr.events) : (tfr.events || []);
      return {
        kind: "spectrogram",
        canvas: $("tfr_canvas"),
        baseName: PA.getRecLabel() + "_spectrogram",
        title: tfr.title || "Pre-Awakening Spectrogram",
        apaTitle: "Pre-Awakening Time-Frequency Spectrogram",
        subtitle: tfr.subtitle || PA.getAwakeSubtitle(),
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
        } else if (fig === "biomarker") {
          apaData.show_paired = Boolean(state.gfPairedLines);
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
  }

  PA.getSelectedExportGroups = getSelectedExportGroups;
  PA.startBatchExport = startBatchExport;
  PA.syncExportDirCollisionWarnings = syncExportDirCollisionWarnings;
  PA.syncExportFilenameExtension = syncExportFilenameExtension;
  PA.renderBatchResult = renderBatchResult;
  PA.closeFigureExportMenu = closeFigureExportMenu;
  PA.ensureFigureExportMenu = ensureFigureExportMenu;
  PA.bindFigureExportDropdown = bindFigureExportDropdown;
  PA.downloadTableFile = downloadTableFile;
  PA.bindTableDownloadPairs = bindTableDownloadPairs;
  PA.bindAllFigureExports = bindAllFigureExports;
})(window);
