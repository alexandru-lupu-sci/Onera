/* SleepScorer Session State, Summary Sidebar, Optimistic Edits & Epoch Navigation.
 * Extends window.OneraScorer (app_setup.js) and invokes app_export.js callout/format helpers on session/edit updates. */
(function (global) {
  "use strict";

  var S = global.OneraScorer;
  var $ = S.$;
  var escHtml = S.escHtml;
  var apiJson = S.apiJson;
  var state = S.state;
  var views = S.views;
  var STAGE_ORDER = S.STAGE_ORDER;
  var PROB_DISPLAY_INDICES = S.PROB_DISPLAY_INDICES;
  var STAGE_Y_MAP = S.STAGE_Y_MAP;
  var navUiSyncRaf = null;
  var prefetchSyncTimer = null;

  /**
   * Derive canvas-ready hypnogram arrays and decluttered dot/label indices from `state.session`.
   * @returns {Object} Derived `{stageY, s2StageY, s2DiffMask, artIdx, maIdx, visIdx, visKind, visR, visHover, allHover, lblIdx, lblEd, hasS4, hasUns}`.
   */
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
    var hasUns = false;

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
        // Place unscored epochs on a dedicated row below N3 (-0.65) in all modes (Manual & Consensus).
        yv = -0.65;
        hasUns = true;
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
      var isEd = Boolean(edited[j]);
      var isFl = Boolean(flagged[j]);
      var isA = Boolean(isArtArr[j]);
      var isRes = isCons ? Boolean(isEd || (resolvedSet && resolvedSet.has(j))) : isEd;

      if (isManual) {
        if (isA) {
          visKind.push("art"); visR.push(4.2);
        } else if (isEd) {
          visKind.push("edit"); visR.push(4.0);
        } else if (baseStats[j] === "Imported") {
          visKind.push("imp"); visR.push(3.8);
        } else if (ovSrcs[j]) {
          visKind.push("wake"); visR.push(3.8);
        } else {
          visKind.push("uns"); visR.push(3.0);
        }
      } else {
        if (isA) {
          visKind.push("art"); visR.push(4.2);
        } else {
          if (isCons ? (isEd || (isFl && isRes)) : isEd) visKind.push("edit");
          else if (isFl) visKind.push("flag");
          // Keep +MA epochs clickable/hoverable when !showAll without drawing a normal stage dot (hypnogram.js skips "ma_only").
          else if (!state.showAll && isMa) visKind.push("ma_only");
          else visKind.push("norm");
          visR.push((isFl || isEd) ? 4.0 : (isMa && !state.showAll ? 3.5 : 3.2));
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
      allHover: hovers,
      lblIdx: lblIdx,
      lblEd: lblEd,
      hasS4: Boolean(sess.has_s4),
      hasUns: hasUns
    };
  }

  /**
   * Render an HTML-escaped summary pill `<span>` with optional inline CSS token colors.
   * @param {string} label Pill label prefix.
   * @param {string} value Pill value text.
   * @param {string|null} [bg] CSS background color.
   * @param {string|null} [border] CSS border color.
   * @param {string|null} [fg] CSS text color.
   * @param {boolean} [bold] Bold value weight when true.
   * @param {string} [extraCls] Extra CSS class names.
   * @returns {string}
   */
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

  /**
   * Build HTML strings `{row1, row2}` for global session stats and active-epoch inspection pills.
   * @returns {{row1: string, row2: string}}
   */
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
      var nUns = (state.sessionStats && typeof state.sessionStats.nUns === "number") ? state.sessionStats.nUns : 0;
      var nScored = nEp - nUns;
      var pctSc = nEp > 0 ? (100.0 * nScored / nEp) : 0.0;
      var visChs = views.wave ? views.wave.getVisibleChannelNames() : sess.display_chs;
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
        pillHtml("Epochs:", nEp + " (" + S.formatHms(nEp * 30) + ")") +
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
      var nEdited = (state.sessionStats && typeof state.sessionStats.nEdited === "number") ? state.sessionStats.nEdited : 0;
      var meanConf = state.sessionStats ? state.sessionStats.meanConf : 0;
      var meanAgr = state.sessionStats ? state.sessionStats.meanAgr : 0;
      var isMultiEeg = (sess.active_eegs || []).length > 1;
      row1 =
        pillHtml("Recording:", sess.recording_label, null, null, null, false, "onera-fs-hide-pill") +
        pillHtml("Epochs:", nEp + " (" + S.formatHms(nEp * 30) + ")") +
        pillHtml("EEG:", (sess.active_eegs || []).join(", "), null, null, null, false, "onera-fs-hide-pill") +
        pillHtml("Mean Conf:", meanConf.toFixed(1) + "%") +
        (isMultiEeg ? pillHtml("Agreement:", meanAgr.toFixed(1) + "%") : "") +
        pillHtml("Flagged (<" + Math.round(sess.thresh) + "%):", String(nFlagged), nFlagged > 0 ? "var(--onera-coral-bg)" : "var(--onera-sage-bg)", nFlagged > 0 ? "var(--onera-coral-border)" : "var(--onera-sage-border)", nFlagged > 0 ? "var(--onera-coral-fg)" : "var(--onera-sage-fg)") +
        pillHtml("Manual Edits:", String(nEdited), nEdited > 0 ? "var(--onera-sky-bg)" : null, nEdited > 0 ? "var(--onera-sky-border)" : null, nEdited > 0 ? "var(--onera-sky-fg)" : null) +
        resumePills;

      var epConf = Number(ep.confidence_pct[idx] || 0);
      var isOv = Boolean(ep.override_source[idx]);
      var confLow = !isOv && (epConf < Number(sess.thresh));
      var stagePillA = "";
      if (ep.final_stage[idx] === "ART") {
        stagePillA = pillHtml("Stage:", "ART" + maSuffix + (ep.is_manual_edit[idx] ? " (Edited)" : ""), "var(--onera-coral-bg)", "var(--onera-coral-border)", "var(--onera-coral-fg)", false);
      } else if (ep.is_manual_edit[idx]) {
        var stText = ep.auto_stage[idx] !== ep.final_stage[idx]
          ? ("Auto: " + ep.auto_stage[idx] + " → Manual: " + ep.final_stage[idx] + maSuffix + " (Edited)")
          : (ep.final_stage[idx] + maSuffix + " (Edited)");
        stagePillA = pillHtml("Stage:", stText, "var(--onera-sky-bg)", "var(--onera-sky-border)", "var(--onera-sky-fg)", false);
      } else if (isOv) {
        stagePillA = pillHtml("Stage:", ep.final_stage[idx] + maSuffix + " (Wake Override)");
      } else {
        stagePillA = pillHtml("Stage:", ep.final_stage[idx] + maSuffix + " (Auto)");
      }

      var rawYSt = (ep.raw_yasa_stage && ep.raw_yasa_stage[idx]) || "";
      var confPillA = isOv
        ? pillHtml("YASA Raw:", (rawYSt ? (rawYSt + " (" + epConf.toFixed(1) + "%)") : (epConf.toFixed(1) + "%")))
        : pillHtml("Confidence:", epConf.toFixed(1) + "%", confLow ? "var(--onera-coral-bg)" : "var(--onera-sage-bg)", confLow ? "var(--onera-coral-border)" : "var(--onera-sage-border)", confLow ? "var(--onera-coral-fg)" : "var(--onera-sage-fg)");

      row2 =
        inspectPill + multiSelPill + stagePillA +
        confPillA +
        pillHtml("Diagnostic:", ep.flag_reason[idx]);
    }
    return { row1: row1, row2: row2 };
  }

  /**
   * Lazily create and cache the 5 YASA probability bar DOM nodes in `PROB_DISPLAY_INDICES` order.
   * @returns {Array<Object>|null}
   */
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

  /**
   * Sync summary rows, right sidebar (stage, +MA, consensus IRR/buttons, YASA probability bars), and FS summary.
   * Skips DOM writes when cached HTML matches.
   */
  function updateSummaryAndSidebar() {
    if (navUiSyncRaf !== null) {
      cancelAnimationFrame(navUiSyncRaf);
      navUiSyncRaf = null;
    }
    if (!state.session) return;
    var isManual = Boolean(state.session.is_manual_mode);
    var rows = buildSummaryRowsHtml();
    // In Auto/Consensus fullscreen, CSS hides #summary_bar and displays summary pills inside #prob_summary_fs instead.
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

        var maDiffUnres = Boolean(cons.flag_ma_diffs && maDiff) && !state.maReviewedSet.has(idx) && !ep.is_manual_edit[idx];
        if (ep.is_manual_edit[idx] || curIsResolved) {
          badge.textContent = "Resolved";
          badge.style.background = "var(--onera-sage-bg)";
          badge.style.color = "var(--onera-sage-fg)";
          badge.style.borderColor = "var(--onera-sage-border)";
        } else if (cons.yasa_resolved[idx]) {
          badge.textContent = maDiffUnres ? "YASA Tie · +MA Diff" : "YASA Tie";
          badge.style.background = maDiffUnres ? "var(--onera-coral-bg)" : "var(--onera-sky-bg)";
          badge.style.color = maDiffUnres ? "var(--onera-coral-fg)" : "var(--onera-sky-fg)";
          badge.style.borderColor = maDiffUnres ? "var(--onera-coral-border)" : "var(--onera-sky-border)";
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
        // Only highlight .is-chosen when edited or agreed so unresolved conflicts (which default to S1) do not look settled.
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
        var isOvS = Boolean(ep.override_source[idx]);
        if (isOvS) {
          badge.textContent = "Wake Ov.";
          badge.style.background = "var(--onera-surface)";
          badge.style.color = "var(--onera-fg)";
          badge.style.borderColor = "var(--onera-border)";
        } else {
          var lowConf = epConf < thresh;
          badge.textContent = lowConf ? ("Low <" + Math.round(thresh) + "%") : ("≥" + Math.round(thresh) + "%");
          badge.style.background = lowConf ? "var(--onera-coral-bg)" : "var(--onera-sage-bg)";
          badge.style.color = lowConf ? "var(--onera-coral-fg)" : "var(--onera-sage-fg)";
          badge.style.borderColor = lowConf ? "var(--onera-coral-border)" : "var(--onera-sage-border)";
        }
      }

      if (hasYasa) {
        var winStage = (ep.raw_yasa_stage && ep.raw_yasa_stage[idx]) ? ep.raw_yasa_stage[idx] : ep.auto_stage[idx];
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

  /**
   * Repopulate `#onera_add_ch_select` with recording channels not currently visible in `views.wave`.
   */
  function updateAddChannelSelect() {
    if (!state.session || !views.wave) return;
    var vis = views.wave.getVisibleChannelNames();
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


  /**
   * Sync toolbar navigation labels, disabled states, `+MA` active highlight, and consensus accept buttons.
   */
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

  /**
   * Optimistically format `{status, hover_text}` for 0-based epoch `idx` matching backend tooltips.
   * @param {number} idx 0-based 30 s epoch index.
   * @returns {{status: string, hover_text: string}}
   */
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
        "<b>Ep #" + (idx + 1) + "</b> (" + escHtml(tStart) + "–" + escHtml(tEnd) + ")<br>" +
        "Stage: <b>" + escHtml(finalSt) + "</b> (" + escHtml(stStr) + ")<br>" +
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
          "<b>Ep #" + (idx + 1) + "</b> (" + escHtml(tStart) + "–" + escHtml(tEnd) + ")<br>" +
          "Stage: <b>" + escHtml(finalSt) + "</b> (" + escHtml(stStr) + ")<br>" +
          "Note: " + escHtml(flagReason);
      } else {
        stStr = finalSt !== autoSt
          ? ("Auto: " + autoSt + " → Manual: " + finalSt)
          : ("Manual: " + finalSt);
        var agrPart = (showAgr && agrFinite) ? (" | Agree: " + Number(agrRaw).toFixed(0) + "%") : "";
        var yasaRawL = (ep.raw_yasa_stage && ep.raw_yasa_stage[idx]) || "";
        var confLine = confFinite
          ? (ep.base_status[idx] === "Wake Override" && yasaRawL
              ? ("YASA Raw: <b>" + escHtml(yasaRawL) + "</b> (" + Number(confRaw).toFixed(1) + "%)" + agrPart + "<br>")
              : ("Confidence: <b>" + Number(confRaw).toFixed(1) + "%</b>" + agrPart + "<br>"))
          : "";
        hover =
          "<b>Ep #" + (idx + 1) + "</b> (" + escHtml(tStart) + "–" + escHtml(tEnd) + ")<br>" +
          "Stage: <b>" + escHtml(finalSt) + "</b> (" + escHtml(stStr) + ")<br>" +
          confLine +
          "Note: " + escHtml(flagReason);
      }
    } else {
      stStr = ep.base_status[idx];
      // Strip any existing " +MA" first so repeated +MA toggles over unedited tooltips remain idempotent.
      hover = String(ep.hover_text[idx] || "").replace("Stage: <b>" + finalSt + " +MA</b>", "Stage: <b>" + finalSt + "</b>");
    }

    if (hasMa) {
      hover = hover.replace("Stage: <b>" + finalSt + "</b>", "Stage: <b>" + finalSt + " +MA</b>");
    }
    return { status: stStr, hover_text: hover };
  }

  /**
   * Recompute `session.consensus.counts` locally after optimistic stage, consensus, `+MA`, or undo changes.
   */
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

  /**
   * Count unscored (`UNS`) and manually edited epochs into `state.sessionStats`.
   */
  function recomputeSessionCounts() {
    var sess = state.session;
    if (!sess || !sess.epochs) return;
    var nEp = sess.n_ep || 0;
    var finals = sess.epochs.final_stage || [];
    var edited = sess.epochs.is_manual_edit || [];
    var nUns = 0, nEdited = 0;
    for (var i = 0; i < nEp; i++) {
      if (finals[i] === "UNS") nUns++;
      if (edited[i]) nEdited++;
    }
    if (!state.sessionStats) state.sessionStats = { meanConf: 0, meanAgr: 0 };
    state.sessionStats.nUns = nUns;
    state.sessionStats.nEdited = nEdited;
  }

  /**
   * Recompute derived session flags (`has_s4`, manual `jump_indices`, night counts, and consensus counts) locally.
   */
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
    recomputeSessionCounts();
    recomputeConsensusCountsLocal();
  }

  /**
   * Build a prioritized list of up to 12 likely next 0-based epoch jump/undo targets for waveform prefetching.
   * @returns {number[]}
   */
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

    var prevBefore = [];
    var prevAfter = [];
    for (var pi = 0; pi < prevSource.length; pi++) {
      if (prevSource[pi] < cur) prevBefore.push(prevSource[pi]);
      else if (prevSource[pi] > cur) prevAfter.push(prevSource[pi]);
    }
    prevBefore.reverse();
    prevAfter.reverse();
    var orderedPrev = prevBefore.concat(prevAfter);

    if (orderedFwd.length > 0) pushTarget(orderedFwd[0]);
    if (orderedPrev.length > 0) pushTarget(orderedPrev[0]);
    for (var fi = 1; fi < orderedFwd.length && fi < 4 && out.length < 12; fi++) {
      pushTarget(orderedFwd[fi]);
    }
    for (var pIdx = 1; pIdx < orderedPrev.length && pIdx < 3 && out.length < 12; pIdx++) {
      pushTarget(orderedPrev[pIdx]);
    }
    if (state.localUndoStack.length > 0) {
      var topSnap = state.localUndoStack[state.localUndoStack.length - 1];
      if (topSnap && topSnap.length) pushTarget(topSnap[0].idx);
    }
    for (var fi2 = 4; fi2 < orderedFwd.length && out.length < 12; fi2++) {
      pushTarget(orderedFwd[fi2]);
    }
    return out;
  }

  /**
   * Push upcoming jump targets to `views.wave` for background epoch prefetching.
   */
  function syncWavePrefetchTargets() {
    if (!views.wave || !state.session) return;
    views.wave.setPrefetchTargets(computeUpcomingJumpTargets());
  }

  /**
   * Apply server patch deltas onto `state.session`, ignoring epochs superseded by newer optimistic edits.
   * @param {Object} res Backend mutation response payload.
   * @param {number} seq Mutation sequence token.
   * @param {boolean} applyAll True on full-state drain (server undo/clear) to apply all patches unconditionally.
   */
  function applyPatchResponse(res, seq, applyAll) {
    if (!state.session || !res) return;
    var ep = state.session.epochs;
    (res.patches || []).forEach(function (p) {
      var i = p.idx;
      // Drop stale server patches when a newer local edit has already touched epoch i.
      if (!applyAll && seq !== undefined && state.epochEditSeq[i] !== seq) return;
      ep.final_stage[i] = p.final_stage;
      ep.is_manual_edit[i] = p.is_manual_edit;
      ep.has_ma[i] = p.has_ma;
      ep.status[i] = p.status;
      ep.hover_text[i] = p.hover_text;
    });
    // Only reconcile global flags/warnings once the optimistic queue drains cleanly.
    if (applyAll || state.pendingEdits === 0) {
      state.session.can_undo = Boolean(res.can_undo);
      state.session.has_s4 = Boolean(res.has_s4);
      state.session.jump_indices = res.jump_indices || [];
      if (state.session.consensus && res.consensus_counts) {
        state.session.consensus.counts = res.consensus_counts;
      }
      recomputeSessionCounts();
      S.updateExportConflictCallout();
      S.updateExportNotationNote();
    }
  }

  /**
   * Serialize a `POST` edit mutation onto `state.editQueue`, guarding against session changes via `sessionGen`.
   * Re-syncs `/api/session` and alerts if any queued mutation fails.
   * @param {string} url Endpoint URL.
   * @param {Object|null} payloadObj JSON body or null.
   * @param {number} seq Optimistic edit sequence number.
   * @param {number[]} touchedEpochs 0-based epoch indices tagged with `seq`.
   * @param {Object} [opts] `{applyAllOnDrain?, onDrained?, errPrefix?}`.
   */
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
    // Chain onto editQueue so server undo-stack order matches optimistic UI actions; discard responses from older sessions.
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
          views.hypno.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, false);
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

  /**
   * Hydrate the scoring workspace from a `/api/session` payload, resetting queues, caches, views, and export UI.
   * @param {Object} sess Serialized session object from `GET /api/session`.
   */
  function applySession(sess) {
    if (navUiSyncRaf !== null) {
      cancelAnimationFrame(navUiSyncRaf);
      navUiSyncRaf = null;
    }
    if (prefetchSyncTimer !== null) {
      clearTimeout(prefetchSyncTimer);
      prefetchSyncTimer = null;
    }
    state.sessionGen++;
    state.editQueue = Promise.resolve();
    state.editSeq = 0;
    state.pendingEdits = 0;
    state.epochEditSeq = {};
    state.localUndoStack = [];
    state.serverHadPreexistingUndo = Boolean(sess.can_undo);
    state.maReviewedSet = new Set();
    state.unsavedChanges = false;
    state.unsavedDiscardedForRecKey = null;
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
    recomputeSessionCounts();

    var isManual = Boolean(sess.is_manual_mode);
    var isCons = Boolean(sess.is_consensus_mode);
    if (isCons && sess.consensus && sess.consensus.counts) {
      var resArr = sess.consensus.counts.resolved_indices || [];
      var edArr = sess.epochs.is_manual_edit || [];
      var maDiffArr = sess.consensus.ma_diff || [];
      if (sess.consensus.flag_ma_diffs) {
        for (var ri = 0; ri < resArr.length; ri++) {
          var rIdx = resArr[ri];
          // Server-resolved +MA-only diffs do not set is_manual_edit, so reconstruct maReviewedSet from resolved_indices.
          if (maDiffArr[rIdx] && !edArr[rIdx]) state.maReviewedSet.add(rIdx);
        }
      }
    }
    if (isCons) S.setConsensusExpanded(true);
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
    // Preserve custom hypnogram-image marker selection across re-runs on the same recording; reset on recording change.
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

    views.hypno.setSession(sess, computeHypnoDerived(), state.activeEp, state.selectedEps);
    views.wave.setSession(sess, state.activeEp);
    syncWavePrefetchTargets();
    updateAddChannelSelect();
    updateSummaryAndSidebar();
    updateToolbarState();

    $("export_dir_input").value = sess.default_output_dir || $("output_dir_input").value || ".";
    if (S.syncDirCollisionWarnings) S.syncDirCollisionWarnings();
    S.syncExportFormatFields();
    S.updateExportConflictCallout();
    S.updateExportNotationNote();
    $("export_unscored_callout").classList.add("hidden");
    $("export_status_callout").classList.add("hidden");
    $("export_preview_pre").classList.add("hidden");
    $("export_download_btn").classList.add("hidden");
  }

  /**
   * Coalesce sidebar and toolbar UI updates onto a single animation frame during rapid epoch stepping.
   */
  function scheduleNavUiSync() {
    if (navUiSyncRaf !== null) return;
    navUiSyncRaf = requestAnimationFrame(function () {
      navUiSyncRaf = null;
      if (!state.session) return;
      updateSummaryAndSidebar();
      updateToolbarState();
    });
  }

  /**
   * Jump selection to a single clamped 0-based epoch `newIdx` and sync hypnogram, waveforms, and prefetching.
   * @param {number} newIdx Target 0-based epoch index.
   * @param {Object} [jumpOpts] `{animate?: boolean}`.
   */
  function jumpSingle(newIdx, jumpOpts) {
    if (!state.session) return;
    var mx = Math.max(0, state.session.n_ep - 1);
    var clamped = Math.max(0, Math.min(mx, Math.round(Number(newIdx) || 0)));
    if (clamped === state.activeEp && state.selectedEps.length === 1 && state.selectedEps[0] === clamped) {
      return;
    }
    var prevEp = state.activeEp;
    state.activeEp = clamped;
    state.selectedEps = [clamped];
    var anim = Boolean(jumpOpts && jumpOpts.animate);
    views.hypno.setSelection(state.activeEp, state.selectedEps, true);
    views.wave.jumpToEpoch(clamped, { animate: anim });
    // Debounce prefetch on 1-2 epoch steps so held arrow keys do not fire wasted prefetch requests on intermediate epochs.
    if (Math.abs(clamped - prevEp) <= 2) {
      if (prefetchSyncTimer !== null) clearTimeout(prefetchSyncTimer);
      prefetchSyncTimer = setTimeout(function () {
        prefetchSyncTimer = null;
        syncWavePrefetchTargets();
      }, 120);
    } else {
      if (prefetchSyncTimer !== null) {
        clearTimeout(prefetchSyncTimer);
        prefetchSyncTimer = null;
      }
      syncWavePrefetchTargets();
    }
    scheduleNavUiSync();
  }

  /**
   * Advance active focus after a single-epoch edit when `state.autoAdvance` is enabled, then refresh views/export warnings.
   * @param {number[]} targets Sorted 0-based epoch indices modified by the edit.
   */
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
        views.wave.jumpToEpoch(nextEp, { animate: true });
      } else if (isCons) {
        var unres = (state.session.consensus.counts && state.session.consensus.counts.unresolved_indices) || [];
        var nxtC = unres.find(function (i) { return i > curEp; });
        if (nxtC === undefined && unres.length) nxtC = unres[0];
        if (nxtC !== undefined) {
          state.activeEp = nxtC;
          state.selectedEps = [nxtC];
          ensureVis = true;
          views.wave.jumpToEpoch(nxtC, { animate: true });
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
          views.wave.jumpToEpoch(nxt, { animate: true });
        } else {
          state.selectedEps = [];
        }
      }
    } else {
      state.selectedEps = [];
    }
    views.hypno.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, ensureVis);
    syncWavePrefetchTargets();
    updateSummaryAndSidebar();
    updateToolbarState();
    S.updateExportConflictCallout();
    S.updateExportNotationNote();
  }

  /**
   * Capture pre-edit per-epoch fields and `ma_reviewed` status for `state.localUndoStack`.
   * @param {number[]} targets 0-based epoch indices about to be mutated.
   * @returns {Array<Object>}
   */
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

  function markUnsavedChanges() {
    state.unsavedChanges = true;
    state.unsavedDiscardedForRecKey = null;
  }

  /**
   * Optimistically assign `newStage` (`W/N1/N2/N3/S4/REM/ART`) to `state.selectedEps` and enqueue server persistence.
   * @param {string} newStage Canonical stage code.
   */
  function applyStage(newStage) {
    if (!state.session || !state.selectedEps.length) return;
    markUnsavedChanges();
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

  /**
   * Optimistically accept Scorer `1` or `2` (stage, plus `+MA` if `flag_ma_diffs`) for `state.selectedEps`.
   * @param {1|2} scorerNum Target scorer index.
   */
  function acceptConsensusScorer(scorerNum) {
    if (!state.session || !state.selectedEps.length) return;
    var sess = state.session;
    if (!sess.is_consensus_mode || !sess.consensus) return;
    markUnsavedChanges();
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

  /**
   * Optimistically toggle `+MA` across `state.selectedEps` (clears iff all selected epochs have `+MA`, else sets all).
   */
  function toggleMa() {
    if (!state.session || !state.selectedEps.length) return;
    markUnsavedChanges();
    var targets = state.selectedEps.slice().sort(function (a, b) { return a - b; });
    var snap = snapshotEpochsForUndo(targets);
    state.localUndoStack.push(snap);
    var ep = state.session.epochs;
    var isCons = Boolean(state.session.is_consensus_mode && state.session.consensus);
    // Match backend /api/edits/ma: clear only when every selected epoch already carries +MA.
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
    views.hypno.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, false);
    updateSummaryAndSidebar();
    updateToolbarState();
    S.updateExportConflictCallout();

    var seq = ++state.editSeq;
    enqueueMutation("/api/edits/ma", { epochs: targets }, seq, targets, { errPrefix: "+MA toggle failed: " });
  }

  /**
   * Revert the most recent action: restores instantly from `localUndoStack` when present,
   * or falls back to server-driven undo for preexisting history loaded with a resumed session.
   */
  function revertLast() {
    if (!state.session) return;
    if (state.localUndoStack.length > 0) {
      markUnsavedChanges();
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
        views.wave.jumpToEpoch(state.activeEp, { animate: true });
        views.hypno.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, true);
      }
      syncWavePrefetchTargets();
      updateSummaryAndSidebar();
      updateToolbarState();
      S.updateExportConflictCallout();
      S.updateExportNotationNote();

      var seq = ++state.editSeq;
      enqueueMutation("/api/edits/undo", null, seq, restored, { errPrefix: "Undo failed: " });
      return;
    }
    if (!state.session.can_undo) return;
    markUnsavedChanges();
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
          views.wave.jumpToEpoch(state.activeEp, { animate: true });
          views.hypno.updateState(computeHypnoDerived(), state.activeEp, state.selectedEps, true);
        }
      }
    });
  }

  /**
   * Clear local undo/review state and enqueue `POST /api/edits/clear` (reconciling all epochs on drain).
   */
  function clearAllEdits() {
    if (!state.session) return;
    markUnsavedChanges();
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

  /**
   * Clear `state.selectedEps` while keeping `state.activeEp` focused so waveforms remain steady.
   */
  function unselectEpochs() {
    if (!state.session) return;
    state.selectedEps = [];
    views.hypno.setSelection(state.activeEp, state.selectedEps, false);
    updateSummaryAndSidebar();
    updateToolbarState();
  }


  S.computeHypnoDerived = computeHypnoDerived;
  S.pillHtml = pillHtml;
  S.buildSummaryRowsHtml = buildSummaryRowsHtml;
  S.ensureProbBarNodes = ensureProbBarNodes;
  S.updateSummaryAndSidebar = updateSummaryAndSidebar;
  S.updateAddChannelSelect = updateAddChannelSelect;
  S.updateToolbarState = updateToolbarState;
  S.formatEpochOverlayLocal = formatEpochOverlayLocal;
  S.recomputeConsensusCountsLocal = recomputeConsensusCountsLocal;
  S.recomputeSessionDerivedMetaLocal = recomputeSessionDerivedMetaLocal;
  S.computeUpcomingJumpTargets = computeUpcomingJumpTargets;
  S.syncWavePrefetchTargets = syncWavePrefetchTargets;
  S.applyPatchResponse = applyPatchResponse;
  S.enqueueMutation = enqueueMutation;
  S.applySession = applySession;
  S.jumpSingle = jumpSingle;
  S.advanceAfterMutation = advanceAfterMutation;
  S.snapshotEpochsForUndo = snapshotEpochsForUndo;
  S.applyStage = applyStage;
  S.acceptConsensusScorer = acceptConsensusScorer;
  S.toggleMa = toggleMa;
  S.revertLast = revertLast;
  S.clearAllEdits = clearAllEdits;
  S.unselectEpochs = unselectEpochs;
})(window);
