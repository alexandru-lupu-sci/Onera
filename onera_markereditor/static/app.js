/* Onera MarkerEditor Frontend Controller.
 * Depends on window.OneraCommon (/shared/ui_common.js) and window.OneraMarkerTimeline (/static/timeline.js). */
(function (global) {
  "use strict";

  var C = global.OneraCommon;
  var TL = global.OneraMarkerTimeline;
  var $ = C.$;
  var escHtml = C.escHtml;
  var apiJson = C.apiJson;

  var THEME_ICONS = {
    light: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/></svg>',
    night: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3v18M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none"/></svg>',
    dark: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>'
  };

  var state = {
    theme: C.detectInitialTheme(),
    overview: null,
    files: [],
    filesById: {},
    fileDetailCache: {},
    activeFileId: null,
    selectedFileIds: {},
    lastClickedVisibleIdx: null,
    scope: "all",
    fileFilter: "",
    labelFilter: "",
    showSleepStages: false,
    renameRules: {},      // Confirmed/validated batch renames: { origLabel: newLabel }
    renameDrafts: {},      // Unconfirmed inline input drafts: { origLabel: draftStr }
    removeLabels: {},      // Batch removals: { origLabel: true }
    perFileEdits: {},      // { file_id: { deleted_ids: [], renamed_ids: {} } }
    undoStack: [],
    selectedInventoryLabel: null,
    selectedMarkerId: null,
    instBarBaselineDesc: "",
    customFilename: "",
    filenameSuffix: "",
    lastSingleFileSeedId: null,
    lastNameModeKey: "",
    scanJobId: null,
    scanRunning: false,
    exportJobId: null,
    exportRunning: false,
    updateReleaseUrl: ""
  };

  var timeline = null;
  var scanSse = null;
  var exportSse = null;
  var outputSaveTimer = null;

  /* ── Theme & Header ── */
  function applyTheme(theme, persist, fromHub, animate) {
    state.theme = C.applyThemeDom(theme, persist, fromHub, {
      animate: Boolean(animate),
      onThemeApplied: function (applied) {
        state.theme = applied;
        var btn = $("theme_toggle_btn");
        if (btn) {
          if (applied === "light") {
            btn.innerHTML = THEME_ICONS.light + "<span>Night</span>";
            btn.title = "Theme: Light · Click for Night";
          } else if (applied === "night") {
            btn.innerHTML = THEME_ICONS.night + "<span>Dark</span>";
            btn.title = "Theme: Night · Click for Dark (OLED)";
          } else {
            btn.innerHTML = THEME_ICONS.dark + "<span>Light</span>";
            btn.title = "Theme: Dark (OLED) · Click for Light";
          }
        }
        if (timeline) timeline.setTheme(applied);
        refreshInventoryVisuals();
        refreshInstanceBarVisuals();
      }
    });
  }

  global.__oneraApplyTheme = function (theme) {
    applyTheme(theme, true, true, true);
  };

  function checkUpdates() {
    apiJson("/api/update-check").then(function (res) {
      var pill = $("update_available_pill");
      var lbl = $("update_pill_label");
      if (!pill || !lbl) return;
      if (res && res.available && res.latest_version) {
        state.updateReleaseUrl = res.release_url || "";
        lbl.textContent = "Update v" + res.latest_version;
        pill.classList.remove("hidden");
      } else {
        pill.classList.add("hidden");
      }
    }).catch(function () {});
  }

  /* ── Formatting Helpers ── */
  function formatDuration(sec) {
    if (sec == null || !isFinite(sec)) return "—";
    var total = Math.max(0, Math.round(sec));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) return h + "h " + (m < 10 ? "0" : "") + m + "m";
    if (m > 0) return m + "m " + (s < 10 ? "0" : "") + s + "s";
    return s + "s";
  }

  function formatEta(etaSec) {
    if (etaSec == null || !isFinite(etaSec) || etaSec <= 0) return "";
    if (etaSec < 60) return "ETA " + Math.ceil(etaSec) + "s";
    var mins = Math.floor(etaSec / 60);
    var secs = Math.round(etaSec % 60);
    return "ETA " + mins + "m " + (secs < 10 ? "0" : "") + secs + "s";
  }

  function setCallout(el, msg, kind) {
    if (!el) return;
    el.classList.remove("is-info", "is-warn", "is-danger", "is-success", "hidden");
    if (!msg) {
      el.textContent = "";
      el.classList.add("hidden");
      return;
    }
    el.textContent = msg;
    el.classList.add(kind || "is-info");
  }

  function cloneEditSnapshot() {
    var rr = {};
    Object.keys(state.renameRules).forEach(function (k) { rr[k] = state.renameRules[k]; });
    var rl = {};
    Object.keys(state.removeLabels).forEach(function (k) { rl[k] = state.removeLabels[k]; });
    var pfe = {};
    Object.keys(state.perFileEdits).forEach(function (fid) {
      var e = state.perFileEdits[fid];
      pfe[fid] = {
        deleted_ids: (e.deleted_ids || []).slice(),
        renamed_ids: Object.assign({}, e.renamed_ids || {})
      };
    });
    return { renameRules: rr, removeLabels: rl, perFileEdits: pfe };
  }

  function pushUndoSnapshot(snap) {
    state.undoStack.push(snap || cloneEditSnapshot());
    if (state.undoStack.length > 60) state.undoStack.shift();
    updateEditActionButtons();
  }

  function hasAnyEdits() {
    var rKeys = Object.keys(state.renameRules).filter(function (k) {
      var v = String(state.renameRules[k] || "").trim();
      return v && v !== k;
    });
    var dKeys = Object.keys(state.removeLabels).filter(function (k) { return Boolean(state.removeLabels[k]); });
    var pKeys = Object.keys(state.perFileEdits).filter(function (fid) {
      var e = state.perFileEdits[fid];
      return (e.deleted_ids && e.deleted_ids.length > 0) || (e.renamed_ids && Object.keys(e.renamed_ids).length > 0);
    });
    return rKeys.length > 0 || dKeys.length > 0 || pKeys.length > 0;
  }

  function updateEditActionButtons() {
    var undoBtn = $("undo_btn");
    var resetBtn = $("reset_edits_btn");
    if (undoBtn) undoBtn.disabled = state.undoStack.length === 0 || state.exportRunning;
    if (resetBtn) resetBtn.disabled = !hasAnyEdits() || state.exportRunning;
  }

  function getScopeFiles() {
    if (state.scope === "single") {
      var active = state.activeFileId ? state.filesById[state.activeFileId] : null;
      return active ? [active] : [];
    }
    if (state.scope === "selected") {
      return state.files.filter(function (f) { return Boolean(state.selectedFileIds[f.file_id]); });
    }
    return state.files.slice();
  }

  function getVisibleFiles() {
    var q = state.fileFilter.trim().toLowerCase();
    return state.files.filter(function (f) {
      return !q || f.rel_path.toLowerCase().indexOf(q) >= 0 || f.format.toLowerCase().indexOf(q) >= 0;
    });
  }

  var _STAGE_TOKEN_SET = {
    "W": 1, "WAKE": 1, "N1": 1, "S1": 1, "N2": 1, "S2": 1,
    "N3": 1, "S3": 1, "S4": 1, "REM": 1, "R": 1, "ART": 1,
    "MT": 1, "MOVEMENT": 1, "MOVEMENT TIME": 1, "UNS": 1, "UNSCORED": 1, "?": 1
  };

  function isStageToken(desc, origIsStage) {
    if (origIsStage) return true;
    var s = String(desc || "").trim();
    if (!s) return false;
    if (Object.prototype.hasOwnProperty.call(_STAGE_TOKEN_SET, s.toUpperCase())) return true;
    return /^sleep\s*stage/i.test(s) || /^stage\s*[0-5wrmn]/i.test(s);
  }

  function buildColorContext(fileId) {
    var origSet = {};
    getScopeFiles().forEach(function (f) {
      var lc = f.label_counts || {};
      Object.keys(lc).forEach(function (lbl) { origSet[lbl] = true; });
    });
    if (fileId && state.filesById[fileId]) {
      var flc = state.filesById[fileId].label_counts || {};
      Object.keys(flc).forEach(function (lbl) { origSet[lbl] = true; });
    }
    var targetCounts = {};
    Object.keys(state.renameRules).forEach(function (k) {
      var v = String(state.renameRules[k] || "").trim();
      if (v && v !== k) targetCounts[v] = (targetCounts[v] || 0) + 1;
    });
    if (fileId && state.perFileEdits[fileId] && state.perFileEdits[fileId].renamed_ids) {
      var rids = state.perFileEdits[fileId].renamed_ids;
      Object.keys(rids).forEach(function (mid) {
        var tv = String(rids[mid] || "").trim();
        if (tv) targetCounts[tv] = (targetCounts[tv] || 0) + 1;
      });
    }
    return { origSet: origSet, targetCounts: targetCounts };
  }

  function resolveStableColorKey(origLabel, confirmedTarget, colorCtx) {
    if (!confirmedTarget || confirmedTarget === origLabel) return origLabel;
    var ctxObj = colorCtx || buildColorContext(state.activeFileId);
    if (ctxObj.origSet[confirmedTarget] || (ctxObj.targetCounts[confirmedTarget] || 0) >= 2) {
      return confirmedTarget;
    }
    return origLabel;
  }

  function computeEditedMarkers(rawMarkers, fileId) {
    var pfe = state.perFileEdits[fileId] || {};
    var delSet = {};
    (pfe.deleted_ids || []).forEach(function (id) { delSet[id] = true; });
    var renMap = pfe.renamed_ids || {};
    var colorCtx = buildColorContext(fileId);

    return (rawMarkers || []).map(function (m) {
      var mid = String(m.id || "");
      var origDesc = String(m.description || "").trim();
      var isEmptySeg = Boolean(m.is_segment) && !origDesc;
      if (delSet[mid]) {
        return {
          orig: m,
          effectiveDesc: origDesc,
          colorKey: origDesc,
          isRenamed: false,
          isRemoved: true,
          isInstanceEdited: true,
          isSleepStage: isStageToken(origDesc, m.is_sleep_stage)
        };
      }
      if (Object.prototype.hasOwnProperty.call(renMap, mid)) {
        var newInstDesc = String(renMap[mid] || "").trim() || origDesc;
        var changedInst = newInstDesc !== origDesc;
        return {
          orig: m,
          effectiveDesc: newInstDesc,
          colorKey: changedInst ? resolveStableColorKey(origDesc, newInstDesc, colorCtx) : origDesc,
          isRenamed: changedInst,
          isRemoved: false,
          isInstanceEdited: true,
          isSleepStage: isStageToken(newInstDesc, m.is_sleep_stage)
        };
      }
      if (isEmptySeg) {
        return {
          orig: m,
          effectiveDesc: m.description,
          colorKey: m.description,
          isRenamed: false,
          isRemoved: false,
          isInstanceEdited: false,
          isSleepStage: false
        };
      }
      if (state.removeLabels[origDesc]) {
        return {
          orig: m,
          effectiveDesc: origDesc,
          colorKey: origDesc,
          isRenamed: false,
          isRemoved: true,
          isInstanceEdited: false,
          isSleepStage: isStageToken(origDesc, m.is_sleep_stage)
        };
      }
      var bulkNew = String(state.renameRules[origDesc] || "").trim();
      if (bulkNew && bulkNew !== origDesc) {
        return {
          orig: m,
          effectiveDesc: bulkNew,
          colorKey: resolveStableColorKey(origDesc, bulkNew, colorCtx),
          isRenamed: true,
          isRemoved: false,
          isInstanceEdited: false,
          isSleepStage: isStageToken(bulkNew, m.is_sleep_stage)
        };
      }
      return {
        orig: m,
        effectiveDesc: origDesc,
        colorKey: origDesc,
        isRenamed: false,
        isRemoved: false,
        isInstanceEdited: false,
        isSleepStage: isStageToken(origDesc, m.is_sleep_stage)
      };
    });
  }

  /* ── Read-Only Path Guard & Export Eligibility ── */
  function updatePathGuard() {
    var inEl = $("input_dir_input");
    var outEl = $("output_dir_input");
    var banner = $("dir_collision_banner");
    var exportBtn = $("export_btn");
    if (!inEl || !outEl || !banner || !exportBtn) return false;

    var inNorm = C.normalizeComparablePath(inEl.value);
    var outNorm = C.normalizeComparablePath(outEl.value);
    var sameDir = Boolean(inNorm && outNorm && inNorm === outNorm);

    banner.classList.toggle("hidden", !sameDir);
    var scopeFiles = getScopeFiles();
    var outEmpty = !String(outEl.value || "").trim();
    exportBtn.disabled = state.exportRunning || state.scanRunning || sameDir || outEmpty || scopeFiles.length === 0;
    return sameDir;
  }

  /* ── Scope & Cohort File List ── */
  function updateScopeButtons() {
    var totalCount = state.files.length;
    var selCount = state.files.filter(function (f) { return Boolean(state.selectedFileIds[f.file_id]); }).length;

    if ($("scope_selected_btn")) $("scope_selected_btn").textContent = "Selected (" + selCount + ")";
    if ($("scope_all_btn")) $("scope_all_btn").textContent = "All (" + totalCount + ")";
    if ($("files_count_badge")) $("files_count_badge").textContent = totalCount + (totalCount === 1 ? " file" : " files");

    document.querySelectorAll(".scope-btn").forEach(function (btn) {
      btn.classList.toggle("is-active", btn.getAttribute("data-scope") === state.scope);
    });

    var scopeFiles = getScopeFiles();
    var scopeBadge = $("inventory_scope_badge");
    if (scopeBadge) {
      if (state.scope === "single") {
        scopeBadge.textContent = scopeFiles.length ? ("Active: " + scopeFiles[0].filename) : "Active File";
      } else if (state.scope === "selected") {
        scopeBadge.textContent = "Selected (" + scopeFiles.length + ")";
      } else {
        scopeBadge.textContent = "All (" + scopeFiles.length + ")";
      }
    }
  }

  function fileHasInstanceEdits(fileId) {
    var e = state.perFileEdits[fileId];
    return Boolean(e && ((e.deleted_ids && e.deleted_ids.length) || (e.renamed_ids && Object.keys(e.renamed_ids).length)));
  }

  function renderFileList() {
    var listEl = $("file_list");
    if (!listEl) return;
    var savedScroll = listEl.scrollTop;
    var visible = getVisibleFiles();

    if (!state.files.length) {
      listEl.innerHTML = "<div class='empty-state'>Enter an Input Folder and click <strong>Scan Folder</strong>.</div>";
      updateScopeButtons();
      return;
    }
    if (!visible.length) {
      listEl.innerHTML = "<div class='empty-state'>No files match filter.</div>";
      updateScopeButtons();
      return;
    }

    var frag = document.createDocumentFragment();
    visible.forEach(function (f, visIdx) {
      var row = document.createElement("div");
      row.className = "file-row" + (f.file_id === state.activeFileId ? " is-active" : "");
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", f.file_id === state.activeFileId ? "true" : "false");

      var numEl = document.createElement("span");
      numEl.className = "file-row-num";
      numEl.textContent = String(visIdx + 1);

      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = Boolean(state.selectedFileIds[f.file_id]);
      cb.setAttribute("aria-label", "Select " + f.filename);
      cb.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var targetChecked = cb.checked;
        if (ev.shiftKey && state.lastClickedVisibleIdx !== null && state.lastClickedVisibleIdx < visible.length) {
          var a = Math.min(state.lastClickedVisibleIdx, visIdx);
          var b = Math.max(state.lastClickedVisibleIdx, visIdx);
          for (var idx = a; idx <= b; idx++) {
            var vf = visible[idx];
            if (targetChecked) state.selectedFileIds[vf.file_id] = true;
            else delete state.selectedFileIds[vf.file_id];
          }
          state.lastClickedVisibleIdx = visIdx;
          renderFileList();
        } else {
          if (targetChecked) state.selectedFileIds[f.file_id] = true;
          else delete state.selectedFileIds[f.file_id];
          state.lastClickedVisibleIdx = visIdx;
          updateScopeButtons();
        }
        if (state.scope === "selected") {
          renderInventoryTable();
        }
        updateExportControls();
      });

      var main = document.createElement("div");
      main.className = "file-row-main";

      var nameEl = document.createElement("div");
      nameEl.className = "file-row-name";
      nameEl.title = f.rel_path;
      nameEl.textContent = f.rel_path;

      var subEl = document.createElement("div");
      subEl.className = "file-row-sub";
      var fmtSpan = document.createElement("span");
      fmtSpan.className = "fmt-badge";
      fmtSpan.textContent = "." + f.format;
      subEl.appendChild(fmtSpan);

      var cntSpan = document.createElement("span");
      cntSpan.textContent = (f.marker_count || 0) + " markers";
      subEl.appendChild(cntSpan);

      if (f.error) {
        var errSpan = document.createElement("span");
        errSpan.className = "file-err-badge";
        errSpan.textContent = "Error";
        errSpan.title = f.error;
        subEl.appendChild(errSpan);
      }

      main.appendChild(nameEl);
      main.appendChild(subEl);
      row.appendChild(numEl);
      row.appendChild(cb);
      row.appendChild(main);

      if (fileHasInstanceEdits(f.file_id)) {
        var dot = document.createElement("span");
        dot.className = "file-edited-dot";
        dot.title = "Has per-file instance edits";
        row.appendChild(dot);
      }

      row.addEventListener("click", function () {
        selectActiveFile(f.file_id);
      });

      frag.appendChild(row);
    });

    listEl.innerHTML = "";
    listEl.appendChild(frag);
    listEl.scrollTop = savedScroll;
    updateScopeButtons();
  }

  /* ── Active File Timeline, Sleep Stage Ribbon & Two-Level Selection ── */
  function updateStageLegendVisibility() {
    var detail = state.activeFileId ? state.fileDetailCache[state.activeFileId] : null;
    var hasStages = Boolean(detail && (detail.stage_marker_count || 0) > 0);
    var legend = $("sleep_stage_legend");
    if (legend) {
      legend.classList.toggle("hidden", !(hasStages && state.showSleepStages));
    }
  }

  function syncTimelineSelection() {
    if (timeline && typeof timeline.setSelection === "function") {
      timeline.setSelection({
        groupLabel: state.selectedInventoryLabel,
        markerId: state.selectedMarkerId
      });
    }
    var tbody = $("inventory_tbody");
    if (tbody) {
      tbody.querySelectorAll("tr[data-label]").forEach(function (tr) {
        var lbl = tr.getAttribute("data-label");
        tr.classList.toggle("is-selected", Boolean(!state.selectedMarkerId && state.selectedInventoryLabel && lbl === state.selectedInventoryLabel));
      });
    }
  }

  function clearTimelineAndInventorySelection() {
    state.selectedInventoryLabel = null;
    state.selectedMarkerId = null;
    if ($("instance_action_bar")) $("instance_action_bar").classList.add("hidden");
    syncTimelineSelection();
  }

  function closeInstanceBar() {
    state.selectedMarkerId = null;
    if ($("instance_action_bar")) $("instance_action_bar").classList.add("hidden");
    syncTimelineSelection();
  }

  function refreshInstanceBarVisuals() {
    var bar = $("instance_action_bar");
    var mid = state.selectedMarkerId;
    var fid = state.activeFileId;
    if (!bar || !mid || !fid) return;

    var detail = state.fileDetailCache[fid];
    if (!detail) {
      closeInstanceBar();
      return;
    }
    var editedList = computeEditedMarkers(detail.markers || [], fid);
    var match = null;
    for (var i = 0; i < editedList.length; i++) {
      if (String(editedList[i].orig.id || "") === mid) {
        match = editedList[i];
        break;
      }
    }
    if (!match) {
      closeInstanceBar();
      return;
    }

    var pfe = state.perFileEdits[fid] || {};
    var isInstDeleted = (pfe.deleted_ids || []).indexOf(mid) >= 0;
    var hasInstRename = Boolean(pfe.renamed_ids && Object.prototype.hasOwnProperty.call(pfe.renamed_ids, mid));
    var col = match.isRemoved
      ? "var(--onera-muted)"
      : TL.getLabelColor(match.colorKey, state.theme, match.isSleepStage);

    if ($("inst_bar_swatch")) $("inst_bar_swatch").style.background = col;
    if ($("inst_bar_label")) {
      var lblTxt = match.effectiveDesc || match.orig.description || "(marker)";
      if (match.isRenamed) lblTxt = match.orig.description + " → " + match.effectiveDesc;
      if (match.isRemoved) lblTxt += " (Removed)";
      $("inst_bar_label").textContent = lblTxt;
    }

    var timeText = (match.orig.onset_sec != null
      ? (match.orig.onset_sec.toFixed(2).replace(/\.?0+$/, "") + "s")
      : ("#" + (match.orig.position_samples || ""))) +
      (match.orig.type ? (" · " + match.orig.type) : "");
    if ($("inst_bar_time")) $("inst_bar_time").textContent = timeText;

    var rmBtn = $("inst_remove_btn");
    if (rmBtn) {
      rmBtn.textContent = isInstDeleted ? "Restore" : "Remove";
      rmBtn.classList.toggle("is-restore", isInstDeleted);
    }
    if ($("inst_revert_btn")) {
      $("inst_revert_btn").classList.toggle("hidden", !(isInstDeleted || hasInstRename));
    }
    updateInstanceRenameButtonState();
  }

  function updateInstanceRenameButtonState() {
    var inp = $("inst_rename_input");
    var valBtn = $("inst_validate_btn");
    if (!inp || !valBtn) return;
    var draft = String(inp.value || "").trim();
    var baseline = String(state.instBarBaselineDesc || "").trim();
    var dirty = Boolean(draft && draft !== baseline);
    inp.classList.toggle("is-draft", dirty);
    valBtn.disabled = !dirty;
    valBtn.classList.toggle("btn-sky", dirty);
  }

  function openInstanceBar(item) {
    if (!item || !state.activeFileId) return;
    var mid = String(item.orig.id || "");
    state.selectedInventoryLabel = null;
    state.selectedMarkerId = mid;
    state.instBarBaselineDesc = String(item.effectiveDesc || item.orig.description || "");
    syncTimelineSelection();

    var inp = $("inst_rename_input");
    if (inp) inp.value = state.instBarBaselineDesc;
    if ($("instance_action_bar")) $("instance_action_bar").classList.remove("hidden");
    refreshInstanceBarVisuals();
  }

  function selectActiveFile(fileId) {
    if (!fileId) return;
    closeInstanceBar();
    state.activeFileId = fileId;
    renderFileList();

    var cached = state.fileDetailCache[fileId];
    if (cached) {
      applyActiveFileDetail(cached, false);
      return;
    }

    apiJson("/api/file?file_id=" + encodeURIComponent(fileId))
      .then(function (detail) {
        state.fileDetailCache[fileId] = detail;
        if (state.activeFileId === fileId) {
          applyActiveFileDetail(detail, false);
        }
      })
      .catch(function (err) {
        setCallout($("scan_callout"), err.message || "Could not load file details.", "is-danger");
      });
  }

  function applyActiveFileDetail(detail, preserveZoom) {
    var toggleEl = $("toggle_sleep_stages");
    var wrapEl = $("sleep_stages_toggle_wrap");
    var lblEl = $("sleep_stages_label");

    if (!detail) {
      if ($("active_file_title")) $("active_file_title").textContent = "No file selected";
      if ($("active_file_meta")) $("active_file_meta").innerHTML = "";
      if (toggleEl) { toggleEl.checked = false; toggleEl.disabled = true; }
      if (wrapEl) { wrapEl.classList.add("is-disabled"); wrapEl.title = "Select a file to inspect sleep stages"; }
      if (lblEl) lblEl.textContent = "Show Sleep Stages";
      if ($("sleep_stage_legend")) $("sleep_stage_legend").classList.add("hidden");
      if (timeline) timeline.setData(null, [], false);
      updateExportControls();
      return;
    }

    if ($("active_file_title")) $("active_file_title").textContent = detail.rel_path || detail.filename;
    var chips = [];
    chips.push("<span class='meta-chip'>" + escHtml(detail.format_label || ("." + detail.format)) + "</span>");
    if (detail.duration_sec != null) {
      chips.push("<span class='meta-chip'>" + escHtml(formatDuration(detail.duration_sec)) + (detail.duration_inferred ? " (est.)" : "") + "</span>");
    }
    if (detail.sfreq != null) {
      chips.push("<span class='meta-chip'>" + escHtml(detail.sfreq) + " Hz</span>");
    }
    if (detail.start_time_clock) {
      chips.push("<span class='meta-chip'>Start " + escHtml(detail.start_time_clock) + "</span>");
    }
    chips.push("<span class='meta-chip'>" + (detail.event_marker_count || 0) + " events</span>");
    if (detail.paired_vmrk_name) {
      chips.push("<span class='meta-chip'>Paired: " + escHtml(detail.paired_vmrk_name) + "</span>");
    }
    if ($("active_file_meta")) $("active_file_meta").innerHTML = chips.join("");

    var stageCnt = detail.stage_marker_count || 0;
    if (stageCnt === 0) {
      if (toggleEl) {
        toggleEl.checked = false;
        toggleEl.disabled = true;
      }
      if (wrapEl) {
        wrapEl.classList.add("is-disabled");
        wrapEl.title = "No sleep stages in file";
      }
      if (lblEl) lblEl.textContent = "No sleep stages in file";
      if (timeline) timeline.setShowSleepStages(false);
    } else {
      if (toggleEl) {
        toggleEl.disabled = false;
        toggleEl.checked = Boolean(state.showSleepStages);
      }
      if (wrapEl) {
        wrapEl.classList.remove("is-disabled");
        wrapEl.title = "Show sleep stage epochs along the X-axis";
      }
      if (lblEl) lblEl.textContent = "Show Sleep Stages (" + stageCnt + ")";
      if (timeline) timeline.setShowSleepStages(Boolean(state.showSleepStages));
    }

    updateStageLegendVisibility();
    refreshActiveTimeline(preserveZoom);
    if (state.scope === "single") {
      renderInventoryTable();
    }
    updateExportControls();
  }

  function refreshActiveTimeline(preserveZoom) {
    if (!timeline) return;
    var detail = state.activeFileId ? state.fileDetailCache[state.activeFileId] : null;
    if (!detail) {
      timeline.setData(null, [], false);
      return;
    }
    var edited = computeEditedMarkers(detail.markers || [], detail.file_id);
    timeline.setData(detail, edited, Boolean(preserveZoom));
    syncTimelineSelection();
    if (state.selectedMarkerId) refreshInstanceBarVisuals();
  }

  function ensurePerFileEntry(fileId) {
    if (!state.perFileEdits[fileId]) {
      state.perFileEdits[fileId] = { deleted_ids: [], renamed_ids: {} };
    }
    return state.perFileEdits[fileId];
  }

  function cleanupPerFileEntry(fileId) {
    var e = state.perFileEdits[fileId];
    if (!e) return;
    if ((!e.deleted_ids || !e.deleted_ids.length) && (!e.renamed_ids || !Object.keys(e.renamed_ids).length)) {
      delete state.perFileEdits[fileId];
    }
  }

  /* ── Unified Marker Inventory (Explicit Validate & Red Remove) ── */
  function buildInventoryRows() {
    var scopeFiles = getScopeFiles();
    var activeFile = state.activeFileId ? state.filesById[state.activeFileId] : null;
    var activeCounts = (activeFile && activeFile.label_counts) || {};
    var scopeTotals = {};
    var order = [];

    scopeFiles.forEach(function (f) {
      var lc = f.label_counts || {};
      Object.keys(lc).forEach(function (lbl) {
        if (!Object.prototype.hasOwnProperty.call(scopeTotals, lbl)) {
          scopeTotals[lbl] = 0;
          order.push(lbl);
        }
        scopeTotals[lbl] += Number(lc[lbl] || 0);
      });
    });

    order.sort(function (a, b) {
      var diff = (scopeTotals[b] || 0) - (scopeTotals[a] || 0);
      return diff !== 0 ? diff : a.localeCompare(b);
    });

    return order.map(function (lbl) {
      return {
        label: lbl,
        activeCount: Number(activeCounts[lbl] || 0),
        scopeCount: Number(scopeTotals[lbl] || 0),
        isStage: isStageToken(lbl, false)
      };
    });
  }

  function updateInventoryRowVisual(tr, origLabel) {
    if (!tr) return;
    var removed = Boolean(state.removeLabels[origLabel]);
    var confirmedVal = String(state.renameRules[origLabel] || "").trim();
    var isConfirmedRename = Boolean(confirmedVal && confirmedVal !== origLabel);

    var hasDraftKey = Object.prototype.hasOwnProperty.call(state.renameDrafts, origLabel);
    var rawDraft = hasDraftKey ? String(state.renameDrafts[origLabel] || "") : confirmedVal;
    var trimmedDraft = rawDraft.trim();
    var isDirty = hasDraftKey && (trimmedDraft !== confirmedVal);
    var isValidDirty = isDirty && (trimmedDraft !== origLabel || Boolean(confirmedVal));

    tr.classList.toggle("is-removed", removed);
    tr.classList.toggle("is-renamed", isConfirmedRename);
    tr.classList.toggle(
      "is-selected",
      Boolean(!state.selectedMarkerId && state.selectedInventoryLabel && origLabel === state.selectedInventoryLabel)
    );

    // Marker color stays locked strictly to original label unless explicitly validated/merged
    var swatch = tr.querySelector(".inv-swatch");
    if (swatch) {
      var colTarget = isConfirmedRename ? resolveStableColorKey(origLabel, confirmedVal) : origLabel;
      swatch.style.background = removed
        ? "var(--onera-muted)"
        : TL.getLabelColor(colTarget, state.theme, isStageToken(colTarget, false));
    }

    var renTag = tr.querySelector(".lbl-renamed-tag");
    if (renTag) {
      renTag.textContent = isConfirmedRename ? ("→ " + confirmedVal) : "";
      renTag.classList.toggle("hidden", !isConfirmedRename);
    }

    var inp = tr.querySelector(".rename-input");
    if (inp) {
      inp.classList.toggle("is-draft", isDirty);
    }

    var valBtn = tr.querySelector(".validate-btn");
    if (valBtn) {
      valBtn.disabled = !isValidDirty;
      valBtn.classList.toggle("btn-sky", isValidDirty);
      valBtn.classList.toggle("is-confirmed", !isDirty && isConfirmedRename);
      valBtn.textContent = (!isDirty && isConfirmedRename) ? "Validated" : "Validate";
    }

    var rmBtn = tr.querySelector(".remove-toggle-btn");
    if (rmBtn) {
      rmBtn.classList.toggle("is-restore", removed);
      rmBtn.textContent = removed ? "Restore" : "Remove";
    }
  }

  function refreshInventoryVisuals() {
    var tbody = $("inventory_tbody");
    if (!tbody) return;
    tbody.querySelectorAll("tr[data-label]").forEach(function (tr) {
      updateInventoryRowVisual(tr, tr.getAttribute("data-label"));
    });
  }

  function renderInventoryTable() {
    var tbody = $("inventory_tbody");
    var emptyEl = $("inventory_empty");
    if (!tbody || !emptyEl) return;

    var allRows = buildInventoryRows();
    var q = state.labelFilter.trim().toLowerCase();
    var rows = allRows.filter(function (r) {
      var ren = String(state.renameRules[r.label] || "").toLowerCase();
      var draft = String(state.renameDrafts[r.label] || "").toLowerCase();
      return !q || r.label.toLowerCase().indexOf(q) >= 0 || ren.indexOf(q) >= 0 || draft.indexOf(q) >= 0;
    });

    tbody.innerHTML = "";
    if (!rows.length) {
      emptyEl.textContent = allRows.length ? "No marker labels match filter." : "No markers in the current scope yet.";
      emptyEl.classList.remove("hidden");
      updateEditActionButtons();
      return;
    }
    emptyEl.classList.add("hidden");

    var isMulti = state.scope !== "single" && getScopeFiles().length > 1;
    var frag = document.createDocumentFragment();

    rows.forEach(function (r) {
      var tr = document.createElement("tr");
      tr.setAttribute("data-label", r.label);

      // 1. Swatch
      var tdSwatch = document.createElement("td");
      tdSwatch.className = "col-swatch";
      var sw = document.createElement("span");
      sw.className = "inv-swatch";
      tdSwatch.appendChild(sw);

      // 2. Label
      var tdLabel = document.createElement("td");
      tdLabel.className = "col-label";
      var wrap = document.createElement("div");
      wrap.className = "lbl-cell-wrap";
      var lblText = document.createElement("span");
      lblText.className = "lbl-text";
      lblText.textContent = r.label;
      wrap.appendChild(lblText);
      if (r.isStage) {
        var stTag = document.createElement("span");
        stTag.className = "lbl-stage-tag";
        stTag.textContent = "Stage";
        wrap.appendChild(stTag);
      }
      var renTag = document.createElement("span");
      renTag.className = "lbl-renamed-tag hidden";
      wrap.appendChild(renTag);
      tdLabel.appendChild(wrap);

      // 3. Count (This File / Scope)
      var tdCount = document.createElement("td");
      tdCount.className = "col-count";
      tdCount.textContent = isMulti ? (r.activeCount + " / " + r.scopeCount) : String(r.scopeCount);
      if (isMulti) tdCount.title = "Active file: " + r.activeCount + " · Scope total: " + r.scopeCount;

      // 4. Draft Rename Input (never auto-applies until Validate / Enter)
      var tdRename = document.createElement("td");
      tdRename.className = "col-rename";
      var inp = document.createElement("input");
      inp.type = "text";
      inp.className = "text-input text-input-sm rename-input";
      inp.placeholder = "Keep as " + r.label;
      inp.value = Object.prototype.hasOwnProperty.call(state.renameDrafts, r.label)
        ? state.renameDrafts[r.label]
        : (state.renameRules[r.label] || "");
      inp.setAttribute("aria-label", "Rename " + r.label + " to");

      function commitRowRename() {
        var confirmedVal = String(state.renameRules[r.label] || "").trim();
        var nextClean = String(inp.value || "").trim();
        if (nextClean === confirmedVal || (!confirmedVal && nextClean === r.label)) {
          delete state.renameDrafts[r.label];
          inp.value = confirmedVal;
          updateInventoryRowVisual(tr, r.label);
          return;
        }
        pushUndoSnapshot();
        if (nextClean && nextClean !== r.label) {
          state.renameRules[r.label] = nextClean;
          inp.value = nextClean;
        } else {
          delete state.renameRules[r.label];
          inp.value = "";
        }
        delete state.renameDrafts[r.label];
        refreshInventoryVisuals();
        refreshActiveTimeline(true);
        updateEditActionButtons();
        updateExportControls();
      }

      inp.addEventListener("click", function (ev) { ev.stopPropagation(); });
      inp.addEventListener("input", function () {
        state.renameDrafts[r.label] = inp.value;
        updateInventoryRowVisual(tr, r.label);
      });
      inp.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commitRowRename();
        }
      });
      tdRename.appendChild(inp);

      // 5. Actions: Validate + red Remove
      var tdActions = document.createElement("td");
      tdActions.className = "col-actions";
      var actGrp = document.createElement("div");
      actGrp.className = "row-actions-group";

      var valBtn = document.createElement("button");
      valBtn.type = "button";
      valBtn.className = "btn btn-sm validate-btn";
      valBtn.textContent = "Validate";
      valBtn.title = "Confirm rename and update timeline";
      valBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        commitRowRename();
      });

      var rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn btn-sm remove-toggle-btn";
      rmBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        pushUndoSnapshot();
        if (state.removeLabels[r.label]) {
          delete state.removeLabels[r.label];
        } else {
          state.removeLabels[r.label] = true;
        }
        updateInventoryRowVisual(tr, r.label);
        refreshActiveTimeline(true);
        updateEditActionButtons();
        updateExportControls();
      });

      actGrp.appendChild(valBtn);
      actGrp.appendChild(rmBtn);
      tdActions.appendChild(actGrp);

      tr.addEventListener("click", function () {
        if (state.selectedMarkerId) {
          state.selectedMarkerId = null;
          if ($("instance_action_bar")) $("instance_action_bar").classList.add("hidden");
          state.selectedInventoryLabel = r.label;
        } else {
          state.selectedInventoryLabel = (state.selectedInventoryLabel === r.label) ? null : r.label;
        }
        syncTimelineSelection();
      });

      tr.appendChild(tdSwatch);
      tr.appendChild(tdLabel);
      tr.appendChild(tdCount);
      tr.appendChild(tdRename);
      tr.appendChild(tdActions);
      updateInventoryRowVisual(tr, r.label);
      frag.appendChild(tr);
    });

    tbody.appendChild(frag);
    updateEditActionButtons();
  }

  /* ── Custom Export Filename / Suffix & Footer Controls ── */
  function cleanStemForFile(file) {
    if (!file || !file.filename) return "";
    var name = String(file.filename);
    name = name.replace(/(?:_events\.tsv|_annotations\.csv|\.fif\.gz)$/i, "");
    var dotIdx = name.lastIndexOf(".");
    if (dotIdx > 0) {
      var full = String(file.filename);
      if (full === name) name = name.slice(0, dotIdx);
    }
    return name || String(file.filename);
  }

  function resolveSingleExtension(file, fmt, sidecarOnly) {
    if (!file) return "";
    var inFmt = String(file.format || "").toLowerCase();
    var target = (!fmt || fmt === "same_as_input") ? inFmt : fmt;
    if (target === "vhdr" || target === "brainvision") {
      return (inFmt === "vhdr" && sidecarOnly) ? ".vmrk" : ".vhdr";
    }
    if (target === "vmrk") return ".vmrk";
    if (target === "markers") return ".Markers";
    if (target === "bids_tsv") return "_events.tsv";
    if (target === "mne_csv") return "_annotations.csv";
    if (target === "fif") {
      return (fmt === "same_as_input" && String(file.filename || "").toLowerCase().endsWith(".fif.gz")) ? ".fif.gz" : ".fif";
    }
    if (target === "edf") return ".edf";
    if (target === "bdf") return ".bdf";
    if (target === "set") return ".set";
    if (target === "gdf") return ".gdf";
    return inFmt ? ("." + inFmt) : "";
  }

  function syncExportNameControl(scopeFiles, fmt, sidecarOnly) {
    var lbl = $("export_name_label");
    var inp = $("export_name_input");
    var badge = $("export_ext_badge");
    if (!lbl || !inp || !badge) return;

    if (scopeFiles.length === 1) {
      var f = scopeFiles[0];
      var ext = resolveSingleExtension(f, fmt, sidecarOnly);
      var seed = cleanStemForFile(f);
      if (state.lastNameModeKey !== "single" || state.lastSingleFileSeedId !== f.file_id) {
        state.customFilename = seed;
        state.lastSingleFileSeedId = f.file_id;
        state.lastNameModeKey = "single";
      } else if (!state.customFilename) {
        state.customFilename = seed;
      }
      lbl.textContent = "Output Filename";
      inp.placeholder = seed;
      inp.value = state.customFilename;
      inp.disabled = state.exportRunning;
      badge.textContent = ext;
      badge.classList.toggle("hidden", !ext);
    } else if (scopeFiles.length > 1) {
      if (state.lastNameModeKey !== "multi") {
        state.lastNameModeKey = "multi";
      }
      lbl.textContent = "Filename Suffix";
      inp.placeholder = "_edited";
      inp.value = state.filenameSuffix;
      inp.disabled = state.exportRunning;
      badge.textContent = "";
      badge.classList.add("hidden");
    } else {
      lbl.textContent = "Output Filename";
      inp.placeholder = "";
      inp.value = "";
      inp.disabled = true;
      badge.textContent = "";
      badge.classList.add("hidden");
    }
  }

  function updateExportControls() {
    var scopeFiles = getScopeFiles();
    var fmt = $("export_format_select") ? $("export_format_select").value : "same_as_input";
    var hasVhdr = scopeFiles.some(function (f) { return f.format === "vhdr"; });
    var showBvOpt = hasVhdr && (fmt === "same_as_input" || fmt === "brainvision");
    if ($("bv_sidecar_wrap")) $("bv_sidecar_wrap").classList.toggle("hidden", !showBvOpt);

    var sidecarOnly = $("bv_sidecar_only") ? $("bv_sidecar_only").checked : true;
    syncExportNameControl(scopeFiles, fmt, sidecarOnly);

    var renames = 0;
    Object.keys(state.renameRules).forEach(function (k) {
      var v = String(state.renameRules[k] || "").trim();
      if (v && v !== k) renames += 1;
    });
    var removals = Object.keys(state.removeLabels).filter(function (k) { return Boolean(state.removeLabels[k]); }).length;

    var instEdits = 0;
    scopeFiles.forEach(function (f) {
      var e = state.perFileEdits[f.file_id];
      if (!e) return;
      instEdits += (e.deleted_ids ? e.deleted_ids.length : 0) + (e.renamed_ids ? Object.keys(e.renamed_ids).length : 0);
    });

    var parts = [scopeFiles.length + (scopeFiles.length === 1 ? " file" : " files")];
    if (renames > 0) parts.push(renames + (renames === 1 ? " rename" : " renames"));
    if (removals > 0) parts.push(removals + (removals === 1 ? " removal" : " removals"));
    if (instEdits > 0) parts.push(instEdits + (instEdits === 1 ? " instance edit" : " instance edits"));
    if ($("pending_summary")) $("pending_summary").textContent = parts.join(" · ");

    updatePathGuard();
  }

  function buildEditPayload() {
    var renameRulesList = [];
    Object.keys(state.renameRules).forEach(function (k) {
      var v = String(state.renameRules[k] || "").trim();
      if (v && v !== k) renameRulesList.push({ old: k, new: v });
    });
    var removeList = Object.keys(state.removeLabels).filter(function (k) { return Boolean(state.removeLabels[k]); });
    var scopeFiles = getScopeFiles();
    var fileIds = scopeFiles.map(function (f) { return f.file_id; });
    var fmt = $("export_format_select") ? $("export_format_select").value : "same_as_input";
    var sidecarOnly = $("bv_sidecar_only") ? $("bv_sidecar_only").checked : true;

    return {
      scope: state.scope,
      file_id: state.activeFileId,
      file_ids: fileIds,
      output_dir: String($("output_dir_input") ? $("output_dir_input").value : "").trim(),
      export_format: fmt,
      brainvision_mode: sidecarOnly ? "vmrk_only" : "full_copy",
      custom_filename: scopeFiles.length === 1 ? String(state.customFilename || "").trim() : "",
      filename_suffix: scopeFiles.length > 1 ? String(state.filenameSuffix || "").trim() : "",
      rename_rules: renameRulesList,
      remove_labels: removeList,
      remove_match_case: true,
      per_file_edits: state.perFileEdits
    };
  }

  /* ── Scan Job ── */
  function setScanUiRunning(running) {
    state.scanRunning = Boolean(running);
    if ($("scan_btn")) $("scan_btn").disabled = running || state.exportRunning;
    if ($("scan_stop_btn")) $("scan_stop_btn").classList.toggle("hidden", !running);
    if ($("scan_progress_panel")) $("scan_progress_panel").classList.toggle("hidden", !running);
    updatePathGuard();
  }

  function applyScanOverview(overview) {
    state.overview = overview || null;
    state.files = (overview && overview.files) || [];
    state.filesById = {};
    state.fileDetailCache = {};
    state.lastClickedVisibleIdx = null;
    state.files.forEach(function (f) { state.filesById[f.file_id] = f; });

    if (overview && overview.input_dir && $("input_dir_input")) {
      $("input_dir_input").value = overview.input_dir;
    }
    if (overview && overview.output_dir && $("output_dir_input") && !$("output_dir_input").value.trim()) {
      $("output_dir_input").value = overview.output_dir;
    }

    var nextSel = {};
    Object.keys(state.selectedFileIds).forEach(function (fid) {
      if (state.filesById[fid]) nextSel[fid] = true;
    });
    state.selectedFileIds = nextSel;

    var nextActive = (state.activeFileId && state.filesById[state.activeFileId])
      ? state.activeFileId
      : (overview && overview.selected_file_id) || (state.files[0] ? state.files[0].file_id : null);
    state.activeFileId = nextActive;

    renderFileList();
    renderInventoryTable();
    updateExportControls();

    if (nextActive) {
      selectActiveFile(nextActive);
    } else {
      applyActiveFileDetail(null, false);
    }

    if (overview && overview.errors && overview.errors.length) {
      setCallout(
        $("scan_callout"),
        "Scanned " + overview.total_files + " file(s) with " + overview.errors.length + " read warning(s).",
        "is-warn"
      );
    } else if (overview && overview.total_files === 0) {
      setCallout($("scan_callout"), "No supported EEG or marker files found in this folder.", "is-warn");
    } else {
      setCallout($("scan_callout"), "", "is-info");
    }
  }

  function finishScanJob(job) {
    if (scanSse) {
      try { scanSse.close(); } catch (e) {}
      scanSse = null;
    }
    setScanUiRunning(false);
    if (!job) return;
    if (job.status === "done" && job.overview) {
      applyScanOverview(job.overview);
    } else if (job.status === "cancelled") {
      setCallout($("scan_callout"), "Scan stopped by user.", "is-warn");
    } else if (job.status === "error") {
      setCallout($("scan_callout"), job.error || "Folder scan failed.", "is-danger");
    }
  }

  function pollScanFallback(jobId) {
    apiJson("/api/scan/status/" + encodeURIComponent(jobId)).then(function (job) {
      if (!state.scanRunning || state.scanJobId !== jobId) return;
      renderScanProgress(job);
      if (job.status === "running") {
        setTimeout(function () { pollScanFallback(jobId); }, 200);
      } else {
        finishScanJob(job);
      }
    }).catch(function () {
      setScanUiRunning(false);
    });
  }

  function renderScanProgress(job) {
    if (!job) return;
    var pct = Math.max(0, Math.min(100, Number(job.pct || 0)));
    if ($("scan_progress_msg")) $("scan_progress_msg").textContent = job.subtitle || "Scanning...";
    if ($("scan_progress_counts")) {
      $("scan_progress_counts").textContent = job.total > 0 ? (job.completed + " / " + job.total) : "";
    }
    if ($("scan_progress_pct")) $("scan_progress_pct").textContent = pct + "%";
    if ($("scan_progress_fill")) $("scan_progress_fill").style.width = pct + "%";
  }

  function startScan(persist) {
    var inputDir = String($("input_dir_input") ? $("input_dir_input").value : "").trim();
    var outputDir = String($("output_dir_input") ? $("output_dir_input").value : "").trim();
    if (!inputDir) {
      setCallout($("scan_callout"), "Enter an Input Folder path to scan.", "is-warn");
      return;
    }
    setCallout($("scan_callout"), "", "is-info");
    setScanUiRunning(true);
    renderScanProgress({ pct: 0, completed: 0, total: 0, subtitle: "Starting folder scan..." });

    apiJson("/api/scan/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input_dir: inputDir, output_dir: outputDir, persist: persist !== false })
    }).then(function (res) {
      var jobId = res && res.job_id;
      if (!jobId) throw new Error("Scan did not return a job ID.");
      state.scanJobId = jobId;
      if (scanSse) { try { scanSse.close(); } catch (e) {} }
      scanSse = new EventSource("/api/scan/progress/" + encodeURIComponent(jobId));
      scanSse.onmessage = function (ev) {
        try {
          var job = JSON.parse(ev.data);
          renderScanProgress(job);
          if (job.status !== "running") finishScanJob(job);
        } catch (e) {}
      };
      scanSse.onerror = function () {
        if (scanSse) { try { scanSse.close(); } catch (e) {} scanSse = null; }
        if (state.scanRunning && state.scanJobId === jobId) pollScanFallback(jobId);
      };
    }).catch(function (err) {
      setScanUiRunning(false);
      setCallout($("scan_callout"), err.message || "Could not start folder scan.", "is-danger");
    });
  }

  /* ── Export Job ── */
  function setExportUiRunning(running) {
    state.exportRunning = Boolean(running);
    if ($("scan_btn")) $("scan_btn").disabled = running || state.scanRunning;
    if ($("export_stop_btn")) $("export_stop_btn").classList.toggle("hidden", !running);
    if ($("export_progress_panel")) $("export_progress_panel").classList.toggle("hidden", !running);
    if ($("export_name_input")) $("export_name_input").disabled = running || getScopeFiles().length === 0;
    updateEditActionButtons();
    updatePathGuard();
  }

  function renderExportProgress(job) {
    if (!job) return;
    var pct = Math.max(0, Math.min(100, Number(job.pct || 0)));
    var msg = job.current_file
      ? ("Exporting " + job.completed + "/" + job.total + ": " + job.current_file)
      : (job.subtitle || "Exporting...");
    if ($("export_progress_msg")) $("export_progress_msg").textContent = msg;
    if ($("export_progress_eta")) $("export_progress_eta").textContent = formatEta(job.eta_sec);
    if ($("export_progress_pct")) $("export_progress_pct").textContent = pct + "%";
    if ($("export_progress_fill")) $("export_progress_fill").style.width = pct + "%";
  }

  function finishExportJob(job) {
    if (exportSse) {
      try { exportSse.close(); } catch (e) {}
      exportSse = null;
    }
    setExportUiRunning(false);
    if (!job) return;
    if (job.status === "done") {
      var nExp = (job.exported || []).length;
      var nSkip = (job.skipped || []).length;
      var nFail = (job.failed || []).length;
      var msg = "Exported " + nExp + " file(s) to " + (job.output_dir || "output folder") + ".";
      if (nSkip > 0) msg += " " + nSkip + " skipped (incompatible format).";
      if (nFail > 0) {
        var firstErr = job.failed[0] ? (job.failed[0].filename + ": " + job.failed[0].error) : "";
        msg += " " + nFail + " failed" + (firstErr ? (" (" + firstErr + ")") : "") + ".";
      }
      setCallout($("export_callout"), msg, nFail > 0 ? "is-warn" : "is-success");
    } else if (job.status === "cancelled") {
      setCallout($("export_callout"), job.subtitle || "Export cancelled.", "is-warn");
    } else if (job.status === "error") {
      setCallout($("export_callout"), job.error || "Export failed.", "is-danger");
    }
  }

  function pollExportFallback(jobId) {
    apiJson("/api/export/status/" + encodeURIComponent(jobId)).then(function (job) {
      if (!state.exportRunning || state.exportJobId !== jobId) return;
      renderExportProgress(job);
      if (job.status === "running") {
        setTimeout(function () { pollExportFallback(jobId); }, 200);
      } else {
        finishExportJob(job);
      }
    }).catch(function () {
      setExportUiRunning(false);
    });
  }

  function runExportFlow() {
    if (updatePathGuard()) return;
    var payload = buildEditPayload();
    if (!payload.file_ids.length) {
      setCallout($("export_callout"), "No files in the current export scope.", "is-warn");
      return;
    }
    setCallout($("export_callout"), "", "is-info");

    apiJson("/api/export/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (chk) {
      if (chk.blocked) {
        setCallout($("export_callout"), chk.block_reason || "Export blocked by read-only source protection.", "is-danger");
        return;
      }
      if (!chk.writable) {
        setCallout($("export_callout"), chk.write_error || "Output folder is not writable.", "is-danger");
        return;
      }
      if (chk.exportable_count === 0) {
        var r = (chk.incompatible_files && chk.incompatible_files[0] && chk.incompatible_files[0].reason) || "No compatible files for the chosen format.";
        setCallout($("export_callout"), r, "is-warn");
        return;
      }
      if (chk.needs_confirmation) {
        return C.confirmExportSafety(chk).then(function (choice) {
          if (choice === "cancel") return;
          if (choice === "subfolder" && chk.safe_subfolder) {
            $("output_dir_input").value = chk.safe_subfolder;
            updatePathGuard();
            return apiJson("/api/output-dir", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ output_dir: chk.safe_subfolder, persist: true })
            }).then(function () {
              runExportFlow();
            });
          }
          if (choice === "overwrite") {
            launchExportJob(payload);
          }
        });
      }
      launchExportJob(payload);
    }).catch(function (err) {
      setCallout($("export_callout"), err.message || "Pre-flight export check failed.", "is-danger");
    });
  }

  function launchExportJob(payload) {
    setExportUiRunning(true);
    renderExportProgress({ pct: 0, completed: 0, total: payload.file_ids.length, subtitle: "Starting export..." });

    apiJson("/api/export/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      var jobId = res && res.job_id;
      if (!jobId) throw new Error("Export did not return a job ID.");
      state.exportJobId = jobId;
      if (exportSse) { try { exportSse.close(); } catch (e) {} }
      exportSse = new EventSource("/api/export/progress/" + encodeURIComponent(jobId));
      exportSse.onmessage = function (ev) {
        try {
          var job = JSON.parse(ev.data);
          renderExportProgress(job);
          if (job.status !== "running") finishExportJob(job);
        } catch (e) {}
      };
      exportSse.onerror = function () {
        if (exportSse) { try { exportSse.close(); } catch (e) {} exportSse = null; }
        if (state.exportRunning && state.exportJobId === jobId) pollExportFallback(jobId);
      };
    }).catch(function (err) {
      setExportUiRunning(false);
      setCallout($("export_callout"), err.message || "Could not start export.", "is-danger");
    });
  }

  /* ── Initialization & Event Binding ── */
  function bindEvents() {
    $("theme_toggle_btn").addEventListener("click", function () {
      applyTheme(C.nextTheme(state.theme), true, false, true);
    });

    $("toggle_about_btn").addEventListener("click", function () {
      $("about_panel").classList.toggle("hidden");
    });

    $("update_available_pill").addEventListener("click", function () {
      if (!state.updateReleaseUrl) return;
      if (global.pywebview && global.pywebview.api && typeof global.pywebview.api.open_external === "function") {
        global.pywebview.api.open_external(state.updateReleaseUrl);
      } else {
        global.open(state.updateReleaseUrl, "_blank", "noopener");
      }
    });

    $("scan_btn").addEventListener("click", function () { startScan(true); });
    $("scan_stop_btn").addEventListener("click", function () {
      apiJson("/api/scan/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ job_id: state.scanJobId })
      }).catch(function () {});
    });

    $("input_dir_input").addEventListener("input", updatePathGuard);
    $("input_dir_input").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") startScan(true);
    });

    $("output_dir_input").addEventListener("input", function () {
      updatePathGuard();
      if (outputSaveTimer) clearTimeout(outputSaveTimer);
      var val = $("output_dir_input").value.trim();
      outputSaveTimer = setTimeout(function () {
        if (!val) return;
        apiJson("/api/output-dir", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ output_dir: val, persist: true })
        }).catch(function () {});
      }, 400);
    });

    $("use_edited_subfolder_btn").addEventListener("click", function () {
      var inVal = $("input_dir_input").value;
      var nextOut = C.appendSubfolderPath(inVal, "onera_edited");
      $("output_dir_input").value = nextOut;
      updatePathGuard();
      apiJson("/api/output-dir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ output_dir: nextOut, persist: true })
      }).catch(function () {});
    });

    document.querySelectorAll(".scope-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.scope = btn.getAttribute("data-scope") || "all";
        updateScopeButtons();
        renderInventoryTable();
        updateExportControls();
      });
    });

    $("file_filter_input").addEventListener("input", function () {
      state.fileFilter = $("file_filter_input").value || "";
      state.lastClickedVisibleIdx = null;
      renderFileList();
    });

    // Cohort selection buttons operate strictly on currently visible/filtered files
    $("select_all_files_btn").addEventListener("click", function () {
      getVisibleFiles().forEach(function (f) { state.selectedFileIds[f.file_id] = true; });
      renderFileList();
      if (state.scope === "selected") renderInventoryTable();
      updateExportControls();
    });

    $("select_none_files_btn").addEventListener("click", function () {
      getVisibleFiles().forEach(function (f) { delete state.selectedFileIds[f.file_id]; });
      renderFileList();
      if (state.scope === "selected") renderInventoryTable();
      updateExportControls();
    });

    $("select_invert_files_btn").addEventListener("click", function () {
      getVisibleFiles().forEach(function (f) {
        if (state.selectedFileIds[f.file_id]) delete state.selectedFileIds[f.file_id];
        else state.selectedFileIds[f.file_id] = true;
      });
      renderFileList();
      if (state.scope === "selected") renderInventoryTable();
      updateExportControls();
    });

    $("toggle_sleep_stages").addEventListener("change", function () {
      state.showSleepStages = Boolean($("toggle_sleep_stages").checked);
      if (timeline) timeline.setShowSleepStages(state.showSleepStages);
      updateStageLegendVisibility();
    });

    $("timeline_reset_btn").addEventListener("click", function () {
      if (timeline) timeline.resetZoom();
    });

    // Inline single-instance action bar
    $("inst_clear_btn").addEventListener("click", closeInstanceBar);
    $("inst_rename_input").addEventListener("input", updateInstanceRenameButtonState);
    $("inst_rename_input").addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && !$("inst_validate_btn").disabled) {
        ev.preventDefault();
        $("inst_validate_btn").click();
      }
    });
    $("inst_validate_btn").addEventListener("click", function () {
      var fid = state.activeFileId;
      var mid = state.selectedMarkerId;
      var newVal = String($("inst_rename_input").value || "").trim();
      if (!fid || !mid || !newVal) return;
      pushUndoSnapshot();
      var entry = ensurePerFileEntry(fid);
      entry.deleted_ids = (entry.deleted_ids || []).filter(function (id) { return id !== mid; });
      entry.renamed_ids[mid] = newVal;
      state.instBarBaselineDesc = newVal;
      renderFileList();
      refreshActiveTimeline(true);
      refreshInstanceBarVisuals();
      updateExportControls();
    });
    $("inst_remove_btn").addEventListener("click", function () {
      var fid = state.activeFileId;
      var mid = state.selectedMarkerId;
      if (!fid || !mid) return;
      pushUndoSnapshot();
      var entry = ensurePerFileEntry(fid);
      var idx = (entry.deleted_ids || []).indexOf(mid);
      if (idx >= 0) {
        entry.deleted_ids.splice(idx, 1);
      } else {
        entry.deleted_ids.push(mid);
      }
      cleanupPerFileEntry(fid);
      renderFileList();
      refreshActiveTimeline(true);
      refreshInstanceBarVisuals();
      updateExportControls();
    });
    $("inst_revert_btn").addEventListener("click", function () {
      var fid = state.activeFileId;
      var mid = state.selectedMarkerId;
      if (!fid || !mid) return;
      pushUndoSnapshot();
      var entry = ensurePerFileEntry(fid);
      entry.deleted_ids = (entry.deleted_ids || []).filter(function (id) { return id !== mid; });
      if (entry.renamed_ids) delete entry.renamed_ids[mid];
      cleanupPerFileEntry(fid);

      var detail = state.fileDetailCache[fid];
      if (detail) {
        var list = computeEditedMarkers(detail.markers || [], fid);
        for (var i = 0; i < list.length; i++) {
          if (String(list[i].orig.id || "") === mid) {
            state.instBarBaselineDesc = String(list[i].effectiveDesc || list[i].orig.description || "");
            if ($("inst_rename_input")) $("inst_rename_input").value = state.instBarBaselineDesc;
            break;
          }
        }
      }
      renderFileList();
      refreshActiveTimeline(true);
      refreshInstanceBarVisuals();
      updateExportControls();
    });

    $("label_filter_input").addEventListener("input", function () {
      state.labelFilter = $("label_filter_input").value || "";
      renderInventoryTable();
    });

    function performUndo() {
      if (!state.undoStack.length) return;
      var snap = state.undoStack.pop();
      state.renameRules = snap.renameRules || {};
      state.removeLabels = snap.removeLabels || {};
      state.perFileEdits = snap.perFileEdits || {};
      state.renameDrafts = {};
      closeInstanceBar();
      renderFileList();
      renderInventoryTable();
      refreshActiveTimeline(true);
      updateExportControls();
    }

    $("undo_btn").addEventListener("click", performUndo);

    $("reset_edits_btn").addEventListener("click", function () {
      if (!hasAnyEdits()) return;
      pushUndoSnapshot();
      state.renameRules = {};
      state.renameDrafts = {};
      state.removeLabels = {};
      state.perFileEdits = {};
      closeInstanceBar();
      renderFileList();
      renderInventoryTable();
      refreshActiveTimeline(true);
      updateExportControls();
    });

    $("export_format_select").addEventListener("change", updateExportControls);
    $("bv_sidecar_only").addEventListener("change", updateExportControls);
    $("export_name_input").addEventListener("input", function () {
      var val = $("export_name_input").value;
      if (getScopeFiles().length === 1) {
        state.customFilename = val;
      } else {
        state.filenameSuffix = val;
      }
    });

    $("export_btn").addEventListener("click", runExportFlow);
    $("export_stop_btn").addEventListener("click", function () {
      apiJson("/api/export/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ job_id: state.exportJobId })
      }).catch(function () {});
    });

    global.addEventListener("keydown", function (ev) {
      if (C.isSafetyModalOpen()) return;
      if (ev.key === "Escape") {
        if (state.selectedMarkerId || state.selectedInventoryLabel) {
          clearTimelineAndInventorySelection();
          return;
        }
        if ($("about_panel") && !$("about_panel").classList.contains("hidden")) {
          $("about_panel").classList.add("hidden");
        }
      } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
        var tag = (ev.target && ev.target.tagName) ? ev.target.tagName.toLowerCase() : "";
        if (tag !== "input" && tag !== "textarea") {
          ev.preventDefault();
          performUndo();
        }
      }
    });
  }

  function init() {
    C.bindLifecycle("/api/lifecycle");
    timeline = TL.create({
      canvas: $("timeline_canvas"),
      wrap: $("timeline_wrap"),
      tip: $("timeline_tip"),
      zoomBadge: $("timeline_zoom_badge"),
      resetBtn: $("timeline_reset_btn"),
      emptyEl: $("timeline_empty"),
      footerEl: $("timeline_footer"),
      overviewTrack: $("timeline_overview_track"),
      overviewThumb: $("timeline_overview_thumb"),
      windowReadout: $("timeline_window_readout"),
      theme: state.theme,
      onMarkerClick: openInstanceBar,
      onEmptyClick: clearTimelineAndInventorySelection
    });

    applyTheme(state.theme, false, true, false);
    bindEvents();
    checkUpdates();

    apiJson("/api/state").then(function (res) {
      if (res && res.version && $("app_version_pill")) {
        $("app_version_pill").textContent = "v" + res.version;
      }
      if (res && res.input_dir && $("input_dir_input")) {
        $("input_dir_input").value = res.input_dir;
      }
      if (res && res.output_dir && $("output_dir_input")) {
        $("output_dir_input").value = res.output_dir;
      }
      updatePathGuard();
      if (res && res.scanned && res.overview) {
        applyScanOverview(res.overview);
      } else if (res && res.auto_scan_saved && res.input_dir) {
        startScan(false);
      }
    }).catch(function (err) {
      setCallout($("scan_callout"), err.message || "Could not connect to backend.", "is-danger");
    });
  }

  init();
})(window);
