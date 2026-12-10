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
    lastScannedInputDir: null,
    lastClickedVisibleIdx: null,
    scope: "all",
    fileFilter: "",
    labelFilter: "",
    showSleepStages: true,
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
    scanGeneration: 0,
    scanClearedStale: false,
    scanLastPct: 0,
    scanMaxFound: 0,
    exportChecking: false,
    exportJobId: null,
    exportRunning: false,
    exportLastPct: 0,
    updateReleaseUrl: ""
  };

  var timeline = null;
  var scanSse = null;
  var exportSse = null;
  var outputSaveTimer = null;
  var lastCheckboxShiftKey = false;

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
    var busy = state.scanRunning || state.exportRunning || state.exportChecking;
    if (undoBtn) undoBtn.disabled = state.undoStack.length === 0 || busy;
    if (resetBtn) resetBtn.disabled = !hasAnyEdits() || busy;
  }

  function getCheckedFiles() {
    return state.files.filter(function (f) { return Boolean(state.selectedFileIds[f.file_id]); });
  }

  function getScopeFiles() {
    return getCheckedFiles();
  }

  function syncScopeFromCheckedFiles() {
    var checkedCount = getCheckedFiles().length;
    state.scope = (state.files.length > 0 && checkedCount === state.files.length) ? "all" : "selected";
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
  var _UNAMBIGUOUS_STAGE_SET = {
    "WAKE": 1, "N1": 1, "N2": 1, "N3": 1, "REM": 1
  };

  function isStageToken(desc, durationSec, mtype) {
    var s = String(desc || "").trim();
    if (!s) return false;
    if (/^sleep\s*stage/i.test(s) || /^stage\s*[0-5wrmn]/i.test(s)) return true;
    var hasMa = /\s*\+\s*MA\s*$/i.test(s);
    var base = s.replace(/\s*\+\s*MA\s*$/i, "").trim().toUpperCase();
    if (_UNAMBIGUOUS_STAGE_SET[base] || (hasMa && _STAGE_TOKEN_SET[base])) return true;
    if (Object.prototype.hasOwnProperty.call(_STAGE_TOKEN_SET, base)) {
      return durationSec == null || durationSec >= 15.0 || /sleep\s*stage/i.test(String(mtype || ""));
    }
    return false;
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
          isSleepStage: Boolean(m.is_sleep_stage)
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
          isSleepStage: changedInst ? isStageToken(newInstDesc, m.duration_sec, m.type) : Boolean(m.is_sleep_stage)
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
          isSleepStage: Boolean(m.is_sleep_stage)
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
          isSleepStage: isStageToken(bulkNew, m.duration_sec, m.type)
        };
      }
      return {
        orig: m,
        effectiveDesc: origDesc,
        colorKey: origDesc,
        isRenamed: false,
        isRemoved: false,
        isInstanceEdited: false,
        isSleepStage: Boolean(m.is_sleep_stage)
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
    exportBtn.disabled = state.exportRunning || state.exportChecking || state.scanRunning || sameDir || outEmpty || scopeFiles.length === 0;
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
      if (scopeFiles.length === 0) {
        scopeBadge.textContent = "0 files selected";
      } else if (state.scope === "single") {
        scopeBadge.textContent = "Active: " + scopeFiles[0].filename;
      } else if (state.scope === "all") {
        scopeBadge.textContent = "All (" + scopeFiles.length + ")";
      } else {
        scopeBadge.textContent = "Selected (" + scopeFiles.length + ")";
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
      listEl.innerHTML = "<div class='empty-state'>No files match your filter.</div>";
      updateScopeButtons();
      return;
    }

    var frag = document.createDocumentFragment();
    visible.forEach(function (f, visIdx) {
      var row = document.createElement("div");
      row.className = "file-row" + (f.file_id === state.activeFileId ? " is-active" : "");
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", f.file_id === state.activeFileId ? "true" : "false");
      row.setAttribute("data-file-id", f.file_id);

      var numEl = document.createElement("span");
      numEl.className = "file-row-num";
      numEl.textContent = String(visIdx + 1);

      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "file-row-cb";
      cb.checked = Boolean(state.selectedFileIds[f.file_id]);
      cb.setAttribute("data-file-id", f.file_id);
      cb.setAttribute("data-vis-idx", String(visIdx));
      cb.setAttribute("aria-label", "Select " + f.filename);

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
      var markerCount = Number(f.marker_count || 0);
      cntSpan.textContent = markerCount + (markerCount === 1 ? " marker" : " markers");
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
        dot.title = "Has single-marker edits";
        row.appendChild(dot);
      }

      frag.appendChild(row);
    });

    listEl.innerHTML = "";
    listEl.appendChild(frag);
    listEl.scrollTop = savedScroll;
    updateScopeButtons();
  }

  function countActiveRecognizableStages(editedMarkers) {
    var cnt = 0;
    (editedMarkers || []).forEach(function (item) {
      if (!item.isRemoved && item.isSleepStage && TL.isRecognizableStageCode(TL.parseStageCode(item.effectiveDesc))) {
        cnt += 1;
      }
    });
    return cnt;
  }

  function syncHypnogramToggleUi(stageCnt) {
    var toggleEl = $("toggle_sleep_stages");
    var wrapEl = $("sleep_stages_toggle_wrap");
    var lblEl = $("sleep_stages_label");
    var legend = $("sleep_stage_legend");
    var count = Number(stageCnt || 0);

    if (!state.activeFileId || count === 0) {
      if (toggleEl) { toggleEl.checked = Boolean(state.showSleepStages); toggleEl.disabled = true; }
      if (wrapEl) { wrapEl.classList.add("hidden"); wrapEl.classList.remove("is-disabled"); }
      if (lblEl) lblEl.textContent = "Hypnogram";
      if (legend) legend.classList.add("hidden");
      return;
    }

    if (wrapEl) {
      wrapEl.classList.remove("hidden", "is-disabled");
      wrapEl.title = "Toggle background sleep-stage hypnogram overlay";
    }
    if (toggleEl) {
      toggleEl.disabled = false;
      toggleEl.checked = Boolean(state.showSleepStages);
    }
    if (lblEl) lblEl.textContent = "Hypnogram (" + count + ")";
    if (legend) legend.classList.toggle("hidden", !state.showSleepStages);
  }

  /* ── Active File Timeline, Hypnogram Strip & Two-Level Selection ── */
  function updateStageLegendVisibility() {
    var detail = state.activeFileId ? state.fileDetailCache[state.activeFileId] : null;
    if (!detail) {
      syncHypnogramToggleUi(0);
      return;
    }
    var edited = computeEditedMarkers(detail.markers || [], detail.file_id);
    syncHypnogramToggleUi(countActiveRecognizableStages(edited));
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
    if (state.scope === "single" && state.filesById[fileId]) {
      state.selectedFileIds = {};
      state.selectedFileIds[fileId] = true;
    }
    renderFileList();
    if (state.scope === "single" || getScopeFiles().length > 1) {
      renderInventoryTable();
    }
    updateExportControls();

    var cached = state.fileDetailCache[fileId];
    if (cached) {
      applyActiveFileDetail(cached, false);
      return;
    }

    var reqGen = state.scanGeneration;
    apiJson("/api/file?file_id=" + encodeURIComponent(fileId))
      .then(function (detail) {
        if (state.scanRunning || reqGen !== state.scanGeneration) return;
        state.fileDetailCache[fileId] = detail;
        if (state.activeFileId === fileId) {
          applyActiveFileDetail(detail, false);
        }
      })
      .catch(function (err) {
        if (state.scanRunning || reqGen !== state.scanGeneration) return;
        setCallout($("scan_callout"), err.message || "Could not load file details.", "is-danger");
      });
  }

  function applyActiveFileDetail(detail, preserveZoom) {
    if (!detail) {
      if ($("active_file_title")) $("active_file_title").textContent = "No file selected";
      if ($("active_file_meta")) $("active_file_meta").innerHTML = "";
      syncHypnogramToggleUi(0);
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
    var eventCount = Number(detail.event_marker_count || 0);
    chips.push("<span class='meta-chip'>" + eventCount + (eventCount === 1 ? " event" : " events") + "</span>");
    if (detail.paired_vmrk_name) {
      chips.push("<span class='meta-chip'>Paired: " + escHtml(detail.paired_vmrk_name) + "</span>");
    }
    if ($("active_file_meta")) $("active_file_meta").innerHTML = chips.join("");

    if (timeline) timeline.setShowSleepStages(Boolean(state.showSleepStages));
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
      syncHypnogramToggleUi(0);
      timeline.setData(null, [], false);
      return;
    }
    var edited = computeEditedMarkers(detail.markers || [], detail.file_id);
    syncHypnogramToggleUi(countActiveRecognizableStages(edited));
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
        isStage: isStageToken(lbl, null, "")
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
        : TL.getLabelColor(colTarget, state.theme, isStageToken(colTarget, null, ""));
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
      if (allRows.length) {
        emptyEl.textContent = "No marker labels match your filter.";
      } else if (state.files.length > 0 && getScopeFiles().length === 0) {
        emptyEl.textContent = "No files selected. Check one or more files to view and edit markers.";
      } else if (state.files.length > 0) {
        emptyEl.textContent = "No markers found in the checked files.";
      } else {
        emptyEl.textContent = "Scan a folder to view marker labels.";
      }
      emptyEl.classList.remove("hidden");
      updateEditActionButtons();
      return;
    }
    emptyEl.classList.add("hidden");

    var isMulti = getScopeFiles().length > 1;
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
      if (isMulti) tdCount.title = "Active file: " + r.activeCount + " · Checked files: " + r.scopeCount;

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

  function resolveSameAsInputLabel(scopeFiles, sidecarOnly) {
    if (!scopeFiles || !scopeFiles.length) return "Same as Input";
    var firstExt = null;
    for (var i = 0; i < scopeFiles.length; i++) {
      var ext = resolveSingleExtension(scopeFiles[i], "same_as_input", sidecarOnly);
      if (!ext) continue;
      if (firstExt === null) {
        firstExt = ext;
      } else if (ext !== firstExt) {
        return "Same as Input (mixed)";
      }
    }
    return firstExt ? ("Same as Input (" + firstExt + ")") : "Same as Input";
  }

  function syncSameAsInputOptionLabel(scopeFiles, sidecarOnly) {
    var sel = $("export_format_select");
    if (!sel) return;
    var opt = sel.querySelector('option[value="same_as_input"]');
    if (!opt) return;
    opt.textContent = resolveSameAsInputLabel(scopeFiles, sidecarOnly);
  }

  function formatByteSize(numBytes) {
    var b = Math.max(0, Number(numBytes || 0));
    var KB = 1024;
    var MB = 1024 * 1024;
    var GB = 1024 * 1024 * 1024;
    if (b <= 0) return "0 KB";
    if (b < MB) {
      var kb = Math.max(1, Math.round(b / KB));
      return kb >= 1024 ? "1 MB" : (kb + " KB");
    }
    if (b < GB) {
      var mb = b / MB;
      if (mb < 100) {
        var rounded = Math.round(mb * 10) / 10;
        if (rounded >= 100) return "100 MB";
        return String(rounded).replace(/\.0$/, "") + " MB";
      }
      var mbInt = Math.round(mb);
      return mbInt >= 1024 ? "1.00 GB" : (mbInt + " MB");
    }
    return (b / GB).toFixed(2) + " GB";
  }

  function getEstimatedEditedMarkerCount(file) {
    if (!file) return 0;
    var detail = state.fileDetailCache[file.file_id];
    if (detail && Array.isArray(detail.markers)) {
      var edited = computeEditedMarkers(detail.markers, file.file_id);
      var cnt = 0;
      for (var i = 0; i < edited.length; i++) {
        var it = edited[i];
        var isEmptySeg = Boolean(it.orig && it.orig.is_segment) && !String((it.orig && it.orig.description) || "").trim();
        if (!it.isRemoved && !isEmptySeg) cnt += 1;
      }
      return cnt;
    }
    var base = Number(file.marker_count || 0);
    var lc = file.label_counts || {};
    var bulkRem = 0;
    Object.keys(state.removeLabels).forEach(function (lbl) {
      if (state.removeLabels[lbl] && lc[lbl]) bulkRem += Number(lc[lbl] || 0);
    });
    var pfe = state.perFileEdits[file.file_id];
    var instDel = (pfe && Array.isArray(pfe.deleted_ids)) ? pfe.deleted_ids.length : 0;
    return Math.max(0, base - bulkRem - instDel);
  }

  function estimateFileExportBytes(file, fmt, sidecarOnly) {
    if (!file) return 0;
    var inFmt = String(file.format || "").toLowerCase();
    var inKind = String(file.kind || "");
    var reqFmt = String(fmt || "same_as_input").toLowerCase();
    var target = (reqFmt === "same_as_input") ? inFmt : reqFmt;
    var eff;
    if (target === "vhdr" || target === "brainvision") {
      eff = (inFmt === "vhdr")
        ? (sidecarOnly ? "vmrk_only" : "brainvision_full_copy")
        : "brainvision_convert";
    } else {
      eff = target;
    }

    var mkCnt = getEstimatedEditedMarkerCount(file);
    var mkBytes = 350 + 40 * mkCnt;
    if (eff === "vmrk" || eff === "vmrk_only" || eff === "markers" || eff === "bids_tsv" || eff === "mne_csv" || eff === "txt") {
      return mkBytes;
    }
    if (inKind !== "eeg" || eff === "gdf") return 0;

    var ch = Number(file.n_channels || 0);
    var sf = Number(file.sfreq || 0);
    var dur = Number(file.duration_sec || 0);
    var samples = (dur > 0 && sf > 0) ? (dur * sf) : 0;
    var hasDims = ch > 0 && samples > 0;

    if (eff === "edf") {
      return hasDims ? (Math.round(ch * samples * 2) + 256 * (ch + 2)) : Number(file.eeg_size_bytes || file.file_size_bytes || 0);
    }
    if (eff === "bdf") {
      return hasDims ? (Math.round(ch * samples * 3) + 256 * (ch + 2)) : Number(file.eeg_size_bytes || file.file_size_bytes || 0);
    }
    if (eff === "fif") {
      return hasDims ? (Math.round(ch * samples * 4) + 4096 + 512 * ch) : Number(file.file_size_bytes || file.eeg_size_bytes || 0);
    }
    if (eff === "set") {
      return hasDims ? (Math.round(ch * samples * 4) + 4096) : Number(file.file_size_bytes || file.eeg_size_bytes || 0);
    }
    if (eff === "brainvision_full_copy") {
      var eegB = Number(file.eeg_size_bytes || 0);
      if (eegB <= 0 && hasDims) eegB = Math.round(ch * samples * 2);
      return eegB + Number(file.file_size_bytes || 2048) + mkBytes;
    }
    if (eff === "brainvision_convert") {
      var bvEeg = hasDims ? Math.round(ch * samples * 4) : Number(file.eeg_size_bytes || file.file_size_bytes || 0);
      return bvEeg + 2048 + mkBytes;
    }
    return 0;
  }

  function estimateTotalExportBytes(scopeFiles, fmt, sidecarOnly) {
    var total = 0;
    for (var i = 0; i < scopeFiles.length; i++) {
      total += estimateFileExportBytes(scopeFiles[i], fmt, sidecarOnly);
    }
    return total;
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
      inp.disabled = state.scanRunning || state.exportRunning || state.exportChecking;
      badge.textContent = ext;
      badge.classList.toggle("hidden", !ext);
    } else if (scopeFiles.length > 1) {
      if (state.lastNameModeKey !== "multi") {
        state.lastNameModeKey = "multi";
      }
      lbl.textContent = "Filename Suffix";
      inp.placeholder = "_edited";
      inp.value = state.filenameSuffix;
      inp.disabled = state.scanRunning || state.exportRunning || state.exportChecking;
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
    syncSameAsInputOptionLabel(scopeFiles, sidecarOnly);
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

    var parts = [];
    if (scopeFiles.length === 0) {
      parts.push("0 files selected");
    } else {
      parts.push(scopeFiles.length + (scopeFiles.length === 1 ? " file" : " files"));
      var estBytes = estimateTotalExportBytes(scopeFiles, fmt, sidecarOnly);
      if (estBytes > 0) {
        parts.push("~" + formatByteSize(estBytes) + " est.");
      }
      if (renames > 0) parts.push(renames + (renames === 1 ? " rename" : " renames"));
      if (removals > 0) parts.push(removals + (removals === 1 ? " removal" : " removals"));
      if (instEdits > 0) parts.push(instEdits + (instEdits === 1 ? " single-marker edit" : " single-marker edits"));
    }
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
      scope: "selected",
      file_id: fileIds.length === 1 ? fileIds[0] : state.activeFileId,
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
  function clearWorkspaceForLoading() {
    if ($("instance_action_bar")) $("instance_action_bar").classList.add("hidden");
    if ($("timeline_tip")) $("timeline_tip").classList.add("hidden");
    if ($("files_count_badge")) $("files_count_badge").textContent = "Scanning\u2026";
    if ($("scope_selected_btn")) $("scope_selected_btn").textContent = "Selected (0)";
    if ($("scope_all_btn")) $("scope_all_btn").textContent = "All (0)";
    if ($("file_list")) $("file_list").innerHTML = "<div class='empty-state'>Scanning folder&hellip;</div>";
    if ($("active_file_title")) $("active_file_title").textContent = "Scanning folder\u2026";
    if ($("active_file_meta")) $("active_file_meta").innerHTML = "";
    syncHypnogramToggleUi(0);
    if (timeline) timeline.setData(null, [], false);
    if ($("timeline_empty")) {
      $("timeline_empty").textContent = "Scanning folder\u2026";
      $("timeline_empty").classList.remove("hidden");
    }
    if ($("inventory_scope_badge")) $("inventory_scope_badge").textContent = "Loading\u2026";
    if ($("inventory_tbody")) $("inventory_tbody").innerHTML = "";
    if ($("inventory_empty")) {
      $("inventory_empty").textContent = "Scanning folder\u2026";
      $("inventory_empty").classList.remove("hidden");
    }
    if ($("pending_summary")) $("pending_summary").textContent = "Scanning folder\u2026";
    syncSameAsInputOptionLabel([], true);
    setCallout($("export_callout"), "", "is-info");
  }

  function restorePreviousWorkspaceView() {
    renderFileList();
    renderInventoryTable();
    if (state.activeFileId && state.filesById[state.activeFileId]) {
      var cached = state.fileDetailCache[state.activeFileId];
      if (cached) {
        applyActiveFileDetail(cached, false);
      } else {
        selectActiveFile(state.activeFileId);
      }
    } else {
      applyActiveFileDetail(null, false);
    }
    updateExportControls();
    updateEditActionButtons();
  }

  function setScanUiRunning(running, opts) {
    var options = opts || {};
    var isRunning = Boolean(running);
    state.scanRunning = isRunning;

    var workspaceGrid = $("workspace_grid");
    var filesPane = workspaceGrid ? workspaceGrid.querySelector(".files-pane") : null;
    var rightPane = workspaceGrid ? workspaceGrid.querySelector(".right-pane") : null;
    var exportCard = $("export_card");
    var loadingOverlay = $("workspace_loading_overlay");

    if (isRunning) {
      state.scanGeneration += 1;
      if ($("scan_btn")) $("scan_btn").disabled = true;
      if ($("input_dir_input")) $("input_dir_input").disabled = true;
      if ($("browse_input_dir_btn")) $("browse_input_dir_btn").disabled = true;
      if ($("scan_stop_btn")) $("scan_stop_btn").classList.remove("hidden");
      resetProgressFill($("scan_progress_fill"));
      if ($("scan_progress_panel")) $("scan_progress_panel").classList.remove("hidden");
      if ($("workspace_loading_text")) $("workspace_loading_text").textContent = "Scanning folder\u2026";

      if (workspaceGrid) {
        workspaceGrid.classList.add("is-workspace-loading");
        workspaceGrid.setAttribute("aria-busy", "true");
      }
      if (exportCard) {
        exportCard.classList.add("is-workspace-loading");
        exportCard.setAttribute("aria-busy", "true");
        exportCard.inert = true;
      }
      if (filesPane) filesPane.inert = true;
      if (rightPane) rightPane.inert = true;
      if (loadingOverlay) loadingOverlay.classList.remove("hidden");

      if (options.clearStale) {
        state.scanClearedStale = true;
        clearWorkspaceForLoading();
        updateEditActionButtons();
        updatePathGuard();
      } else {
        updateEditActionButtons();
        updateExportControls();
      }
      return;
    }

    if ($("scan_btn")) $("scan_btn").disabled = state.exportRunning || state.exportChecking;
    if ($("input_dir_input")) $("input_dir_input").disabled = false;
    if ($("browse_input_dir_btn")) $("browse_input_dir_btn").disabled = false;
    if ($("scan_stop_btn")) $("scan_stop_btn").classList.add("hidden");
    if ($("scan_progress_panel")) $("scan_progress_panel").classList.add("hidden");
    resetProgressFill($("scan_progress_fill"));
    state.scanLastPct = 0;
    state.scanMaxFound = 0;
    if (loadingOverlay) loadingOverlay.classList.add("hidden");

    if (workspaceGrid) {
      workspaceGrid.classList.remove("is-workspace-loading");
      workspaceGrid.removeAttribute("aria-busy");
    }
    if (exportCard) {
      exportCard.classList.remove("is-workspace-loading");
      exportCard.removeAttribute("aria-busy");
      exportCard.inert = false;
    }
    if (filesPane) filesPane.inert = false;
    if (rightPane) rightPane.inert = false;

    var shouldRestore = Boolean(options.restorePrevious && state.scanClearedStale);
    state.scanClearedStale = false;
    if (shouldRestore) {
      restorePreviousWorkspaceView();
    } else {
      updateEditActionButtons();
      updateExportControls();
    }
  }

  function applyScanOverview(overview) {
    state.scanGeneration += 1;
    var prevScannedDir = state.lastScannedInputDir;
    var inDirNorm = (overview && overview.input_dir)
      ? C.normalizeComparablePath(overview.input_dir)
      : "";
    var isSwitchingFolders = Boolean(prevScannedDir && inDirNorm && inDirNorm !== prevScannedDir);
    var isNewFolder = !prevScannedDir || isSwitchingFolders;
    if (inDirNorm) state.lastScannedInputDir = inDirNorm;

    if (isSwitchingFolders) {
      state.renameRules = {};
      state.renameDrafts = {};
      state.removeLabels = {};
      state.perFileEdits = {};
      state.undoStack = [];
      state.customFilename = "";
      state.lastSingleFileSeedId = null;
      state.lastNameModeKey = "";
      clearTimelineAndInventorySelection();
    } else if (isNewFolder) {
      clearTimelineAndInventorySelection();
    }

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

    var nextActive = (!isSwitchingFolders && state.activeFileId && state.filesById[state.activeFileId])
      ? state.activeFileId
      : (overview && overview.selected_file_id) || (state.files[0] ? state.files[0].file_id : null);
    state.activeFileId = nextActive;

    var nextSel = {};
    if (isNewFolder) {
      state.files.forEach(function (f) { nextSel[f.file_id] = true; });
      state.selectedFileIds = nextSel;
      state.scope = state.files.length > 0 ? "all" : "selected";
    } else if (state.scope === "single") {
      if (nextActive && state.filesById[nextActive]) nextSel[nextActive] = true;
      state.selectedFileIds = nextSel;
    } else {
      Object.keys(state.selectedFileIds).forEach(function (fid) {
        if (state.filesById[fid]) nextSel[fid] = true;
      });
      state.selectedFileIds = nextSel;
      syncScopeFromCheckedFiles();
    }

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
        "Scanned " + overview.total_files + (overview.total_files === 1 ? " file" : " files") + " with " + overview.errors.length + (overview.errors.length === 1 ? " read warning." : " read warnings."),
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
    if (!job) {
      setScanUiRunning(false, { restorePrevious: true });
      return;
    }
    if (job.status === "done" && job.overview) {
      setScanUiRunning(false, { restorePrevious: false });
      applyScanOverview(job.overview);
    } else if (job.status === "cancelled") {
      setScanUiRunning(false, { restorePrevious: true });
      setCallout($("scan_callout"), "Scan stopped.", "is-warn");
    } else if (job.status === "error") {
      setScanUiRunning(false, { restorePrevious: true });
      setCallout($("scan_callout"), job.error || "Folder scan failed.", "is-danger");
    } else {
      setScanUiRunning(false, { restorePrevious: true });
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
      setScanUiRunning(false, { restorePrevious: true });
    });
  }

  function resetProgressFill(fillEl) {
    if (!fillEl) return;
    fillEl.classList.remove("is-indexing");
    fillEl.style.transition = "none";
    fillEl.style.width = "0%";
    void fillEl.offsetWidth;
    fillEl.style.transition = "";
  }

  function setProgressFill(fillEl, pct, isIndexing) {
    if (!fillEl) return;
    var clamped = Math.max(0, Math.min(100, Number(pct || 0)));
    fillEl.classList.toggle("is-indexing", Boolean(isIndexing));
    fillEl.style.width = clamped.toFixed(2).replace(/\.?0+$/, "") + "%";
  }

  function renderScanProgress(job) {
    if (!job) return;
    var total = Number(job.total || 0);
    var completed = Number(job.completed || 0);
    var isDone = job.status === "done";
    var isPhase2 = total > 0 || job.phase === "parse";
    var isIndexing = job.status === "running" && !isPhase2;

    var leftLabel = "";
    var countsLabel = "";
    var rightBadge = "";
    var displayPct = 0;

    if (isDone) {
      displayPct = 100;
      leftLabel = job.subtitle || ("Loaded " + total + (total === 1 ? " file" : " files"));
      rightBadge = "100%";
    } else if (!isPhase2) {
      var foundCount = Math.max(state.scanMaxFound, Number(job.found || 0));
      state.scanMaxFound = foundCount;
      var discoverPct = Math.min(12, 2 + 10 * (1 - Math.exp(-foundCount / 60)));
      displayPct = Math.max(state.scanLastPct, discoverPct);
      leftLabel = job.current_file
        ? ("Scanning folder: " + job.current_file)
        : (job.subtitle || "Scanning folder\u2026");
      rightBadge = foundCount > 0
        ? ("Finding files\u2026 (" + foundCount + " so far)")
        : "Finding files\u2026";
    } else {
      var frac = total > 0 ? Math.max(0, Math.min(1, completed / total)) : 1;
      displayPct = Math.max(state.scanLastPct, Math.min(99, 12 + 88 * frac));
      leftLabel = job.current_file
        ? ("Loading markers (" + completed + " / " + total + "): " + job.current_file)
        : (job.subtitle || ("Loading markers (" + completed + " / " + total + ")\u2026"));
      countsLabel = (completed >= 2 && total > completed) ? formatEta(job.eta_sec) : "";
      rightBadge = Math.round(displayPct) + "%";
    }

    state.scanLastPct = displayPct;
    if ($("scan_progress_msg")) $("scan_progress_msg").textContent = leftLabel;
    if ($("workspace_loading_text")) {
      $("workspace_loading_text").textContent = isPhase2 ? "Loading markers\u2026" : "Scanning folder\u2026";
    }
    if ($("scan_progress_counts")) $("scan_progress_counts").textContent = countsLabel;
    if ($("scan_progress_pct")) $("scan_progress_pct").textContent = rightBadge;
    setProgressFill($("scan_progress_fill"), displayPct, isIndexing);
  }

  function startScan(persist) {
    if (state.scanRunning || state.exportRunning || state.exportChecking) return;
    var inputDir = String($("input_dir_input") ? $("input_dir_input").value : "").trim();
    var outputDir = String($("output_dir_input") ? $("output_dir_input").value : "").trim();
    if (!inputDir) {
      setCallout($("scan_callout"), "Enter an Input Folder path to scan.", "is-warn");
      return;
    }
    var nextDirNorm = C.normalizeComparablePath(inputDir);
    var hasPreviousData = state.files.length > 0 || Boolean(state.overview);
    var isPathChanged = Boolean(
      hasPreviousData && state.lastScannedInputDir && nextDirNorm && nextDirNorm !== state.lastScannedInputDir
    );

    setCallout($("scan_callout"), "", "is-info");
    state.scanLastPct = 0;
    state.scanMaxFound = 0;
    setScanUiRunning(true, { clearStale: isPathChanged });
    renderScanProgress({
      status: "running",
      phase: "discover",
      found: 0,
      pct: 2,
      completed: 0,
      total: 0,
      current_file: "",
      subtitle: "Scanning folder\u2026"
    });

    apiJson("/api/scan/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input_dir: inputDir, output_dir: outputDir, persist: persist !== false })
    }).then(function (res) {
      var jobId = res && res.job_id;
      if (!jobId) throw new Error("Could not start folder scan.");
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
      setScanUiRunning(false, { restorePrevious: true });
      setCallout($("scan_callout"), err.message || "Could not start folder scan.", "is-danger");
    });
  }

  /* ── Unvalidated Rename Warning Modal ── */
  var _unvalidatedModalResolve = null;

  function isUnvalidatedModalOpen() {
    var modal = $("unvalidated_rename_modal");
    return Boolean(modal && !modal.classList.contains("hidden"));
  }

  function closeUnvalidatedRenameModal(proceed) {
    var modal = $("unvalidated_rename_modal");
    if (modal) modal.classList.add("hidden");
    var res = _unvalidatedModalResolve;
    _unvalidatedModalResolve = null;
    if (res) res(Boolean(proceed));
  }

  function collectUnvalidatedRenames() {
    var drafts = [];
    buildInventoryRows().forEach(function (row) {
      var origLabel = row.label;
      if (!Object.prototype.hasOwnProperty.call(state.renameDrafts, origLabel)) return;
      var confirmedVal = String(state.renameRules[origLabel] || "").trim();
      var currentLabel = confirmedVal || origLabel;
      var draft = String(state.renameDrafts[origLabel] || "").trim();
      if (draft && draft !== currentLabel) {
        drafts.push({
          kind: "bulk",
          origLabel: origLabel,
          confirmedLabel: confirmedVal,
          draftText: draft
        });
      }
    });

    var instBar = $("instance_action_bar");
    var instInp = $("inst_rename_input");
    if (instBar && !instBar.classList.contains("hidden") && state.selectedMarkerId && instInp) {
      var instDraft = String(instInp.value || "").trim();
      var instBaseline = String(state.instBarBaselineDesc || "").trim();
      if (instDraft && instDraft !== instBaseline) {
        var instTime = $("inst_bar_time") ? String($("inst_bar_time").textContent || "").trim() : "";
        var origInstLabel = instBaseline || "(marker)";
        var detail = state.activeFileId ? state.fileDetailCache[state.activeFileId] : null;
        if (detail && Array.isArray(detail.markers)) {
          for (var i = 0; i < detail.markers.length; i++) {
            var m = detail.markers[i];
            if (String(m.id || "") === state.selectedMarkerId) {
              origInstLabel = String(m.description || "").trim() || origInstLabel;
              break;
            }
          }
        }
        drafts.push({
          kind: "instance",
          origLabel: origInstLabel,
          confirmedLabel: (instBaseline && instBaseline !== origInstLabel) ? instBaseline : "",
          draftText: instDraft,
          meta: instTime
        });
      }
    }
    return drafts;
  }

  function confirmUnvalidatedRenames(drafts) {
    var modal = $("unvalidated_rename_modal");
    var bodyEl = $("unvalidated_rename_body");
    var backBtn = $("unvalidated_rename_back_btn");
    if (!modal || !bodyEl) return Promise.resolve(true);
    if (_unvalidatedModalResolve) closeUnvalidatedRenameModal(false);

    var count = drafts.length;
    var itemsHtml = drafts.map(function (item) {
      var subParts = [];
      if (item.confirmedLabel && item.confirmedLabel !== item.origLabel) {
        subParts.push("Currently validated as \u201c" + item.confirmedLabel + "\u201d");
      }
      if (item.kind === "instance") {
        subParts.push(item.meta ? ("Single marker · " + item.meta) : "Single marker");
      }
      var subHtml = subParts.length
        ? ("<div class='unvalidated-draft-sub'>" + escHtml(subParts.join(" · ")) + "</div>")
        : "";
      return (
        "<div class='onera-safety-file-item unvalidated-draft-item'>" +
          "<div class='unvalidated-draft-expr'>" +
            "<div class='unvalidated-draft-line'>" +
              "<span class='unvalidated-draft-orig'>" + escHtml(item.origLabel) + "</span>" +
              "<span class='unvalidated-draft-arrow' aria-hidden='true'>&rarr;</span>" +
              "<span class='unvalidated-draft-val'>" + escHtml(item.draftText) + "</span>" +
            "</div>" +
            subHtml +
          "</div>" +
        "</div>"
      );
    }).join("");

    bodyEl.innerHTML =
      "<div class='onera-safety-banner is-warn'>" +
        "<strong>" + count + (count === 1 ? " rename draft has" : " rename drafts have") + " not been validated yet.</strong><br />" +
        "Go back and click <strong>Validate</strong> (or press Enter) to apply " + (count === 1 ? "this rename" : "these renames") + ". Choosing <strong>Proceed Anyway</strong> exports without " + (count === 1 ? "this unvalidated change" : "these unvalidated changes") + "." +
      "</div>" +
      "<div class='unvalidated-draft-heading'>Pending draft" + (count === 1 ? "" : "s") + " (Original &rarr; Typed draft):</div>" +
      "<div class='onera-safety-filelist'>" + itemsHtml + "</div>";

    modal.classList.remove("hidden");
    return new Promise(function (resolve) {
      _unvalidatedModalResolve = resolve;
      if (backBtn) {
        try { backBtn.focus(); } catch (e) {}
      }
    });
  }

  function scrollExportCardIntoView() {
    var card = $("export_card") || document.querySelector(".export-bar");
    if (!card) return;
    requestAnimationFrame(function () {
      try {
        card.scrollIntoView({ behavior: "smooth", block: "end", inline: "nearest" });
      } catch (e) {
        try {
          global.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
        } catch (err) {}
      }
    });
  }

  /* ── Export Job ── */
  function setExportCheckingUi(checking, fileCount) {
    state.exportChecking = Boolean(checking);
    var fillEl = $("export_progress_fill");
    var msgEl = $("export_progress_msg");
    var etaEl = $("export_progress_eta");
    var pctEl = $("export_progress_pct");
    var panelEl = $("export_progress_panel");
    var stopBtn = $("export_stop_btn");

    if (checking) {
      state.exportLastPct = 0;
      if ($("scan_btn")) $("scan_btn").disabled = true;
      if ($("export_name_input")) $("export_name_input").disabled = true;
      if (stopBtn) stopBtn.classList.add("hidden");
      resetProgressFill(fillEl);
      if (panelEl) panelEl.classList.remove("hidden");
      if (msgEl) {
        msgEl.textContent = (fileCount && fileCount > 1)
          ? ("Checking output paths (" + fileCount + " files)\u2026")
          : "Checking output paths\u2026";
      }
      if (etaEl) etaEl.textContent = "";
      if (pctEl) pctEl.textContent = "";
      state.exportLastPct = 3;
      setProgressFill(fillEl, 3, true);
    } else if (!state.exportRunning) {
      if (panelEl) panelEl.classList.add("hidden");
      resetProgressFill(fillEl);
      state.exportLastPct = 0;
      if ($("scan_btn")) $("scan_btn").disabled = state.scanRunning;
      if ($("export_name_input")) $("export_name_input").disabled = state.scanRunning || getScopeFiles().length === 0;
    }
    updateEditActionButtons();
    updatePathGuard();
  }

  function setExportUiRunning(running) {
    state.exportRunning = Boolean(running);
    if (running) state.exportChecking = false;
    var fillEl = $("export_progress_fill");
    if (running) {
      if (state.exportLastPct <= 0) {
        resetProgressFill(fillEl);
      }
    } else {
      resetProgressFill(fillEl);
      state.exportLastPct = 0;
    }
    if ($("scan_btn")) $("scan_btn").disabled = running || state.exportChecking || state.scanRunning;
    if ($("export_stop_btn")) $("export_stop_btn").classList.toggle("hidden", !running);
    if ($("export_progress_panel")) $("export_progress_panel").classList.toggle("hidden", !running);
    if ($("export_name_input")) $("export_name_input").disabled = running || state.exportChecking || state.scanRunning || getScopeFiles().length === 0;
    updateEditActionButtons();
    updatePathGuard();
  }

  function renderExportProgress(job) {
    if (!job) return;
    var fillEl = $("export_progress_fill");
    var rawPct = Math.max(0, Math.min(100, Number(job.pct || 0)));
    var completed = Number(job.completed || 0);
    var total = Number(job.total || 0);
    var isDone = job.status === "done";
    var displayPct = isDone
      ? 100
      : Math.max(state.exportLastPct, rawPct > 0 ? Math.min(99, rawPct) : 3);
    state.exportLastPct = displayPct;
    var isStarting = job.status === "running" && rawPct === 0;
    var msg = job.subtitle
      ? job.subtitle
      : (job.current_file
        ? ("Exporting " + completed + " / " + total + ": " + job.current_file)
        : "Exporting\u2026");
    if ($("export_progress_msg")) $("export_progress_msg").textContent = msg;
    if ($("export_progress_eta")) $("export_progress_eta").textContent = formatEta(job.eta_sec);
    if ($("export_progress_pct")) $("export_progress_pct").textContent = (isDone ? 100 : Math.round(rawPct)) + "%";
    setProgressFill(fillEl, displayPct, isStarting);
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
      var msg = "Exported " + nExp + (nExp === 1 ? " file" : " files") + " to " + (job.output_dir || "output folder") + ".";
      if (nSkip > 0) msg += " " + nSkip + " skipped (incompatible format).";
      if (nFail > 0) {
        var firstErr = job.failed[0] ? (job.failed[0].filename + ": " + job.failed[0].error) : "";
        msg += " " + nFail + " failed" + (firstErr ? (" (" + firstErr + ")") : "") + ".";
      }
      setCallout($("export_callout"), msg, nFail > 0 ? "is-warn" : "is-success");
      scrollExportCardIntoView();
    } else if (job.status === "cancelled") {
      setCallout($("export_callout"), job.subtitle || "Export cancelled.", "is-warn");
      scrollExportCardIntoView();
    } else if (job.status === "error") {
      setCallout($("export_callout"), job.error || "Export failed.", "is-danger");
      scrollExportCardIntoView();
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

  function executeExportCheck(payload) {
    setCallout($("export_callout"), "", "is-info");
    setExportCheckingUi(true, payload.file_ids.length);
    scrollExportCardIntoView();

    apiJson("/api/export/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (chk) {
      if (chk.blocked) {
        setExportCheckingUi(false);
        setCallout($("export_callout"), chk.block_reason || "Export blocked by read-only source protection.", "is-danger");
        scrollExportCardIntoView();
        return;
      }
      if (!chk.writable) {
        setExportCheckingUi(false);
        setCallout($("export_callout"), chk.write_error || "Output folder is not writable.", "is-danger");
        scrollExportCardIntoView();
        return;
      }
      if (chk.exportable_count === 0) {
        setExportCheckingUi(false);
        var r = (chk.incompatible_files && chk.incompatible_files[0] && chk.incompatible_files[0].reason) || "No compatible files for the chosen format.";
        setCallout($("export_callout"), r, "is-warn");
        scrollExportCardIntoView();
        return;
      }
      if (chk.needs_confirmation) {
        return C.confirmExportSafety(chk).then(function (choice) {
          if (choice === "cancel") {
            setExportCheckingUi(false);
            return;
          }
          if (choice === "subfolder" && chk.safe_subfolder) {
            $("output_dir_input").value = chk.safe_subfolder;
            updatePathGuard();
            return apiJson("/api/output-dir", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ output_dir: chk.safe_subfolder, persist: true })
            }).then(function () {
              executeExportCheck(buildEditPayload());
            });
          }
          if (choice === "overwrite") {
            launchExportJob(payload);
          }
        });
      }
      launchExportJob(payload);
    }).catch(function (err) {
      setExportCheckingUi(false);
      setCallout($("export_callout"), err.message || "Could not verify export paths.", "is-danger");
      scrollExportCardIntoView();
    });
  }

  function runExportFlow() {
    if (state.exportRunning || state.exportChecking || updatePathGuard()) return;
    var payload = buildEditPayload();
    if (!payload.file_ids.length) {
      setCallout($("export_callout"), "Select at least one file to export.", "is-warn");
      return;
    }
    var drafts = collectUnvalidatedRenames();
    if (drafts.length > 0) {
      confirmUnvalidatedRenames(drafts).then(function (proceed) {
        if (!proceed) return;
        executeExportCheck(buildEditPayload());
      });
      return;
    }
    executeExportCheck(payload);
  }

  function launchExportJob(payload) {
    setExportUiRunning(true);
    renderExportProgress({
      status: "running",
      pct: 0,
      completed: 0,
      total: payload.file_ids.length,
      subtitle: "Starting export\u2026"
    });
    scrollExportCardIntoView();

    apiJson("/api/export/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      var jobId = res && res.job_id;
      if (!jobId) throw new Error("Could not start export.");
      state.exportJobId = jobId;
      var jobTotal = (res && res.total) || payload.file_ids.length;
      var jobFile = (res && res.current_file) || "";
      renderExportProgress({
        status: "running",
        pct: 0,
        completed: 0,
        total: jobTotal,
        current_file: jobFile,
        subtitle: jobFile ? ("Exporting 1 / " + jobTotal + ": " + jobFile) : ("Exporting 1 / " + jobTotal + "\u2026")
      });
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
      scrollExportCardIntoView();
    });
  }

  /* ── Initialization & Event Binding ── */
  function bindEvents() {
    $("theme_toggle_btn").addEventListener("click", function () {
      applyTheme(C.nextTheme(state.theme), true, false, true);
    });

    $("toggle_about_btn").addEventListener("click", function () {
      var panel = $("about_panel");
      if (!panel) return;
      var isHidden = panel.classList.toggle("hidden");
      $("toggle_about_btn").setAttribute("aria-expanded", isHidden ? "false" : "true");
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
      var nextOut = C.appendSubfolderPath(inVal, "onera_exports");
      $("output_dir_input").value = nextOut;
      updatePathGuard();
      apiJson("/api/output-dir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ output_dir: nextOut, persist: true })
      }).catch(function () {});
    });

    $("file_list").addEventListener("click", function (ev) {
      var cb = ev.target && ev.target.closest ? ev.target.closest("input.file-row-cb") : null;
      if (cb) {
        lastCheckboxShiftKey = Boolean(ev.shiftKey);
        ev.stopPropagation();
        return;
      }
      var row = ev.target && ev.target.closest ? ev.target.closest(".file-row[data-file-id]") : null;
      if (row) {
        selectActiveFile(row.getAttribute("data-file-id"));
      }
    });

    $("file_list").addEventListener("change", function (ev) {
      var cb = ev.target && ev.target.closest ? ev.target.closest("input.file-row-cb") : null;
      if (!cb) return;
      var fid = cb.getAttribute("data-file-id");
      if (!fid || !state.filesById[fid]) return;
      var visIdx = parseInt(cb.getAttribute("data-vis-idx") || "-1", 10);
      var targetChecked = Boolean(cb.checked);
      var useShift = lastCheckboxShiftKey;
      lastCheckboxShiftKey = false;

      var visible = getVisibleFiles();
      if (useShift && visIdx >= 0 && state.lastClickedVisibleIdx !== null && state.lastClickedVisibleIdx < visible.length) {
        var a = Math.min(state.lastClickedVisibleIdx, visIdx);
        var b = Math.max(state.lastClickedVisibleIdx, visIdx);
        for (var idx = a; idx <= b; idx++) {
          var vf = visible[idx];
          if (targetChecked) state.selectedFileIds[vf.file_id] = true;
          else delete state.selectedFileIds[vf.file_id];
        }
        state.lastClickedVisibleIdx = visIdx;
        syncScopeFromCheckedFiles();
        renderFileList();
      } else {
        if (targetChecked) state.selectedFileIds[fid] = true;
        else delete state.selectedFileIds[fid];
        if (visIdx >= 0) state.lastClickedVisibleIdx = visIdx;
        syncScopeFromCheckedFiles();
        updateScopeButtons();
      }
      renderInventoryTable();
      updateExportControls();
    });

    document.querySelectorAll(".scope-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var nextScope = btn.getAttribute("data-scope") || "all";
        if (nextScope === "all") {
          state.files.forEach(function (f) { state.selectedFileIds[f.file_id] = true; });
          state.scope = state.files.length > 0 ? "all" : "selected";
        } else if (nextScope === "single") {
          state.selectedFileIds = {};
          if (state.activeFileId && state.filesById[state.activeFileId]) {
            state.selectedFileIds[state.activeFileId] = true;
          }
          state.scope = "single";
        } else {
          state.scope = "selected";
        }
        renderFileList();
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
      syncScopeFromCheckedFiles();
      renderFileList();
      renderInventoryTable();
      updateExportControls();
    });

    $("select_none_files_btn").addEventListener("click", function () {
      getVisibleFiles().forEach(function (f) { delete state.selectedFileIds[f.file_id]; });
      syncScopeFromCheckedFiles();
      renderFileList();
      renderInventoryTable();
      updateExportControls();
    });

    $("select_invert_files_btn").addEventListener("click", function () {
      getVisibleFiles().forEach(function (f) {
        if (state.selectedFileIds[f.file_id]) delete state.selectedFileIds[f.file_id];
        else state.selectedFileIds[f.file_id] = true;
      });
      syncScopeFromCheckedFiles();
      renderFileList();
      renderInventoryTable();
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

    if ($("unvalidated_rename_close_btn")) {
      $("unvalidated_rename_close_btn").addEventListener("click", function () { closeUnvalidatedRenameModal(false); });
    }
    if ($("unvalidated_rename_back_btn")) {
      $("unvalidated_rename_back_btn").addEventListener("click", function () { closeUnvalidatedRenameModal(false); });
    }
    if ($("unvalidated_rename_proceed_btn")) {
      $("unvalidated_rename_proceed_btn").addEventListener("click", function () { closeUnvalidatedRenameModal(true); });
    }
    if ($("unvalidated_rename_modal")) {
      $("unvalidated_rename_modal").addEventListener("click", function (ev) {
        if (ev.target === $("unvalidated_rename_modal")) closeUnvalidatedRenameModal(false);
      });
    }

    global.addEventListener("keydown", function (ev) {
      if (isUnvalidatedModalOpen()) {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          closeUnvalidatedRenameModal(false);
        }
        return;
      }
      if (C.isSafetyModalOpen()) return;
      if (ev.key === "Escape") {
        if (state.selectedMarkerId || state.selectedInventoryLabel) {
          clearTimelineAndInventorySelection();
          return;
        }
        if ($("about_panel") && !$("about_panel").classList.contains("hidden")) {
          $("about_panel").classList.add("hidden");
          if ($("toggle_about_btn")) $("toggle_about_btn").setAttribute("aria-expanded", "false");
        }
      } else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
        if (state.scanRunning || state.exportRunning || state.exportChecking) return;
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
      setCallout($("scan_callout"), err.message || "Could not connect to the MarkerEditor server.", "is-danger");
    });
  }

  init();
})(window);
