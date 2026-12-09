/* SleepScorer Export Formats, Conflict/Notation Warnings & Hypnogram Image Export Menu.
 * Extends window.OneraScorer and serializes export requests behind state.editQueue. */
(function (global) {
  "use strict";

  var S = global.OneraScorer;
  var C = S.C;
  var $ = S.$;
  var apiJson = S.apiJson;
  var downloadBlob = S.downloadBlob;
  var state = S.state;

  /**
   * Show or hide `#export_conflict_callout` when unresolved Consensus disagreements remain.
   * @param {number} [nUnresOverride] Optional unresolved count from server preview/save response.
   * @param {string} [s1LabelOverride] Optional Scorer 1 label fallback.
   */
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

  /**
   * Show `#export_notation_note` when AASM notation is selected and `S4` or `MT` epochs will be collapsed.
   */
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


  /**
   * Sync default output filename, label text, and Include Events checkbox visibility for `#export_format_select`.
   */
  function syncExportFormatFields() {
    if (!state.session) return;
    var fmt = $("export_format_select").value;
    var stem = state.session.stem || "scored";
    // Strip BIDS modality suffix so BIDS exports follow *_events.tsv rather than *_eeg_events.tsv.
    var bidsBase = stem.replace(/_(eeg|ieeg|meg|psg)$/i, "");
    var nameMap = {
      txt: [stem + ".txt", "Output Filename (.txt):", false],
      bids_tsv: [bidsBase + "_events.tsv", "Output Filename (*_events.tsv):", true],
      mne_csv: [stem + "_annotations.csv", "Output Filename (*_annotations.csv):", true],
      rich_csv: [stem + "_hypnogram.csv", "Output Filename (*_hypnogram.csv):", false],
      vmrk: [stem + ".vmrk", "Output Filename (.vmrk):", true],
      markers: [stem + ".Markers", "Output Filename (.Markers):", true]
    };
    var spec = nameMap[fmt] || nameMap.markers;
    $("export_filename_input").value = spec[0];
    $("export_filename_lbl").textContent = spec[1];
    $("include_events_wrap").classList.toggle("hidden", !spec[2]);
  }

  /**
   * Build JSON request payload `{fmt_key, output_dir, filename, use_rk, include_events}` from Export controls.
   * @returns {Object}
   */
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

  /**
   * Show or hide `#export_unscored_callout` when `nUns > 0` epochs remain `UNS` (adding a `.Markers` tip for `.txt`).
   * @param {number} nUns Number of unscored epochs.
   * @param {string} fmtKey Canonical export format key.
   */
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

  var _hypnoImgMenuState = { el: null, activeBtn: null, docBound: false };

  /**
   * Map theme key ("light" | "night" | "dark") to human-readable label for the image export menu.
   * @param {string} theme Theme identifier.
   * @returns {string}
   */
  function themeDisplayName(theme) {
    if (theme === "night") return "Night (Twilight Blue)";
    if (theme === "dark") return "Dark OLED (#000000)";
    return "Light";
  }

  /**
   * Hide `#hypno_img_export_menu` and reset `aria-expanded` on its trigger button.
   */
  function closeHypnoImgExportMenu() {
    if (_hypnoImgMenuState.el) _hypnoImgMenuState.el.classList.add("hidden");
    if (_hypnoImgMenuState.activeBtn) {
      _hypnoImgMenuState.activeBtn.setAttribute("aria-expanded", "false");
    }
    _hypnoImgMenuState.activeBtn = null;
  }

  /**
   * Position the fixed hypnogram image popover aligned to `btnEl`'s right edge (clamped 8 px inside viewport).
   * @param {HTMLElement} menu Popover menu element.
   * @param {HTMLElement} btnEl Trigger button element.
   */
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

  /**
   * Update the selected/total marker counter label inside `#hypno_img_export_menu`.
   * @param {HTMLElement} menu Popover menu element.
   */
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

  /**
   * Show/hide `#hyp_img_marker_picker` and build per-marker checkboxes synced to `state.hypnoImgSelectedMarkers`.
   * @param {HTMLElement} menu Popover menu element.
   */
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

  /**
   * Refresh theme subtitle, event/marker toggles, `+MA` count label, Highlight REM, and APA title state.
   * @param {HTMLElement} menu Popover menu element.
   */
  function syncHypnoImgMenuState(menu) {
    var subEl = menu.querySelector("#hyp_img_theme_sub");
    if (subEl) {
      subEl.textContent = "High-res PNG in active " + themeDisplayName(S.currentTheme) + " palette";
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

  /**
   * Lazily create, cache, and wire `#hypno_img_export_menu` on `document.body`.
   * @returns {HTMLDivElement}
   */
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
      // Prevent clicks inside the marker picker from bubbling to the document outside-click closer.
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
          : (stem + "_hypnogram_" + S.currentTheme + ".png");

        var prevTxt = btn ? btn.textContent : "";
        if (btn) {
          btn.disabled = true;
          btn.textContent = "Exporting…";
        }

        // Drain in-flight optimistic edits before rendering the server hypnogram image.
        state.editQueue.then(function () {
          return fetch("/api/export/hypnogram_image", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              style: isApa ? "apa" : "theme",
              theme: S.currentTheme,
              fmt: fmt,
              show_events: Boolean(state.hypnoImgShowEvents),
              selected_markers: state.hypnoImgShowEvents
                ? Array.from(state.hypnoImgSelectedMarkers || [])
                : null,
              show_ma: Boolean(state.hypnoImgShowMa),
              highlight_rem: Boolean(state.hypnoImgHighlightRem),
              // Titles apply only to APA exports; theme PNGs omit titles by design.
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
          // Prefer server-sanitized Content-Disposition filename over client fallback.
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
        // Allow scrolling the inner marker list without dismissing the popover.
        if (_hypnoImgMenuState.el && ev && ev.target && _hypnoImgMenuState.el.contains(ev.target)) return;
        closeHypnoImgExportMenu();
      }, true);
    }

    _hypnoImgMenuState.el = menu;
    return menu;
  }

  /**
   * Return whether the hypnogram image export popover is currently visible.
   * @returns {boolean}
   */
  function isHypnoImgMenuOpen() {
    return Boolean(_hypnoImgMenuState.el && !_hypnoImgMenuState.el.classList.contains("hidden"));
  }

  /**
   * Wire Export section controls (format, notation, Preview, Save, Download, and Hypnogram Image menu),
   * serializing all export API calls behind `state.editQueue`.
   */
  function bindExportControls() {
    $("export_format_select").onchange = syncExportFormatFields;
    if ($("export_dir_input")) {
      $("export_dir_input").addEventListener("input", function () {
        if (S.syncDirCollisionWarnings) S.syncDirCollisionWarnings();
      });
      $("export_dir_input").addEventListener("change", function () {
        if (S.syncDirCollisionWarnings) S.syncDirCollisionWarnings();
      });
    }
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
      }).catch(function (err) {
        var st = $("export_status_callout");
        st.className = "onera-callout is-danger";
        st.textContent = "❌ Preview failed: " + err.message;
        st.classList.remove("hidden");
      });
    };

    $("export_save_btn").onclick = function () {
      var btn = $("export_save_btn");
      if (state.savingExport || (btn && btn.disabled)) return;
      var payload = getExportPayload();
      state.savingExport = true;
      var origTxt = btn ? btn.textContent : "";
      if (btn) {
        btn.disabled = true;
        btn.textContent = "Checking…";
      }
      state.editQueue.then(function () {
        return apiJson("/api/export/check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
      }).then(function (checkRes) {
        if (!checkRes.writable) {
          var stErr = $("export_status_callout");
          stErr.className = "onera-callout is-danger";
          stErr.textContent = "❌ Cannot save: " + (checkRes.write_error || "Output folder is not writable.");
          stErr.classList.remove("hidden");
          return null;
        }
        if (checkRes.needs_confirmation) {
          return C.confirmExportSafety(checkRes).then(function (choice) {
            if (choice === "cancel") return null;
            if (choice === "subfolder" && checkRes.safe_subfolder) {
              payload.output_dir = checkRes.safe_subfolder;
              if ($("export_dir_input")) $("export_dir_input").value = checkRes.safe_subfolder;
              if (S.syncDirCollisionWarnings) S.syncDirCollisionWarnings();
            }
            return true;
          });
        }
        return true;
      }).then(function (proceed) {
        if (!proceed) return null;
        if (btn) btn.textContent = "Saving…";
        return apiJson("/api/export/save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
      }).then(function (res) {
        if (!res) return;
        state.unsavedChanges = false;
        state.unsavedDiscardedForRecKey = null;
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
      }).catch(function (err) {
        var st = $("export_status_callout");
        st.className = "onera-callout is-danger";
        st.textContent = "❌ Failed to save: " + err.message;
        st.classList.remove("hidden");
      }).finally(function () {
        state.savingExport = false;
        if (btn) {
          btn.disabled = false;
          btn.textContent = origTxt || "Save to Folder";
        }
      });
    };

    $("export_download_btn").onclick = function () {
      var payload = getExportPayload();
      state.editQueue.then(function () {
        return C.downloadPostFile("/api/export/download", payload, payload.filename || "hypnogram.txt", "Download failed");
      }).then(function () {
        state.unsavedChanges = false;
        state.unsavedDiscardedForRecKey = null;
      }).catch(function (err) {
        alert(err.message);
      });
    };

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
  }

  S.updateExportConflictCallout = updateExportConflictCallout;
  S.updateExportNotationNote = updateExportNotationNote;
  S.syncExportFormatFields = syncExportFormatFields;
  S.getExportPayload = getExportPayload;
  S.showExportUnscored = showExportUnscored;
  S.closeHypnoImgExportMenu = closeHypnoImgExportMenu;
  S.isHypnoImgMenuOpen = isHypnoImgMenuOpen;
  S.bindExportControls = bindExportControls;
})(window);
