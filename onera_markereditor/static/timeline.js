/* HiDPI HTML5 Canvas X-Axis Marker Timeline Controller for Onera MarkerEditor.
 * Renders a compact waveform-free horizontal timeline with elapsed time on the primary X-axis
 * and a secondary 24h real-time clock row underneath when a start timestamp is available,
 * an overlaid background hypnogram across the marker lane when sleep stages exist, crisp marker stems
 * on top, overview scrollbar, cursor-anchored wheel zoom, drag-to-pan, hover tooltip, and two-level selection.
 * Exposes window.OneraMarkerTimeline = { create, getLabelColor, getStageColor, parseStageCode, isRecognizableStageCode }. */
(function (global) {
  "use strict";

  var THEME_PALETTES = {
    light: {
      bg: "#ffffff",
      axis: "#94a3b8",
      grid: "#eef1f5",
      text: "#334155",
      subtext: "#64748b",
      stageMuted: "#94a3b8",
      hypnoRiser: "#526278",
      selRing: "#0f172a",
      selHalo: "rgba(37, 99, 235, 0.28)",
      pinBorder: "#ffffff",
      colors: [
        "#2b78c5", "#1f8a5b", "#c96a2b", "#b9384a", "#0f766e",
        "#5b5bd6", "#9a348e", "#8f6d1b", "#3a6b8c", "#4d7c0f"
      ]
    },
    night: {
      bg: "#0a0f17",
      axis: "#334766",
      grid: "#151f2e",
      text: "#cbd5e1",
      subtext: "#7f91ab",
      stageMuted: "#556882",
      hypnoRiser: "#90a7c7",
      selRing: "#f1f5f9",
      selHalo: "rgba(110, 164, 222, 0.34)",
      pinBorder: "#0a0f17",
      colors: [
        "#6ea4de", "#68b08c", "#e59856", "#e06c7a", "#38b2a6",
        "#8c8cf2", "#d17ec7", "#d9b44a", "#67b7dc", "#84cc16"
      ]
    },
    dark: {
      bg: "#000000",
      axis: "#343b46",
      grid: "#161920",
      text: "#d4d8de",
      subtext: "#848b96",
      stageMuted: "#4b525e",
      hypnoRiser: "#98a1ae",
      selRing: "#f8fafc",
      selHalo: "rgba(106, 142, 179, 0.36)",
      pinBorder: "#000000",
      colors: [
        "#6a8eb3", "#5c9e79", "#cf874d", "#c7616b", "#38b2a6",
        "#7d7dd4", "#b86aaf", "#bfa04b", "#5c9ec2", "#74b027"
      ]
    }
  };

  var STAGE_DEFS = {
    W:   { name: "Wake (W)",         color: "#3b82f6" },
    N1:  { name: "Stage N1",         color: "#2dd4bf" },
    N2:  { name: "Stage N2",         color: "#10b981" },
    N3:  { name: "Stage N3 (SWS)",   color: "#6366f1" },
    REM: { name: "REM Sleep",        color: "#f59e0b" },
    ART: { name: "Artifact / Movt",  color: "#ef4444" },
    UNS: { name: "Unscored Stage",   color: "#94a3b8" }
  };

  function normTheme(t) {
    return (t === "night" || t === "dark" || t === "light") ? t : "light";
  }

  function hashLabel(label) {
    var s = String(label || "");
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function parseStageCode(label) {
    var raw = String(label || "").trim().toLowerCase();
    if (!raw) return "UNS";
    var compact = raw
      .replace(/^sleep\s*stage\s*[:\s]*/i, "")
      .replace(/^stage\s*[:\s]*/i, "")
      .replace(/\s*\+\s*ma\s*$/i, "")
      .trim();
    if (compact === "w" || compact === "wake" || compact === "wakefulness" || compact === "0" || compact === "s0") {
      return "W";
    }
    if (compact === "n1" || compact === "s1" || compact === "nrem1" || compact === "nrem 1" || compact === "1") {
      return "N1";
    }
    if (compact === "n2" || compact === "s2" || compact === "nrem2" || compact === "nrem 2" || compact === "2") {
      return "N2";
    }
    if (compact === "n3" || compact === "s3" || compact === "s4" || compact === "n4" ||
        compact === "nrem3" || compact === "nrem 3" || compact === "sws" || compact === "3" || compact === "4") {
      return "N3";
    }
    if (compact === "r" || compact === "rem" || compact === "5") {
      return "REM";
    }
    if (compact.indexOf("art") !== -1 || compact === "mt" || compact.indexOf("movement") !== -1 || compact === "noise") {
      return "ART";
    }
    if (/\brem\b/.test(compact)) return "REM";
    if (/\bwake\b/.test(compact)) return "W";
    if (/\b(n1|s1)\b/.test(compact)) return "N1";
    if (/\b(n2|s2)\b/.test(compact)) return "N2";
    if (/\b(n3|s3|s4|sws)\b/.test(compact)) return "N3";
    return "UNS";
  }

  function isRecognizableStageCode(code) {
    return code === "W" || code === "N1" || code === "N2" || code === "N3" || code === "REM";
  }

  function getStageColor(labelOrCode, theme) {
    var def = STAGE_DEFS[labelOrCode];
    if (def) return def.color;
    var code = parseStageCode(labelOrCode);
    var stageDef = STAGE_DEFS[code];
    return stageDef ? stageDef.color : THEME_PALETTES[normTheme(theme)].stageMuted;
  }

  function getLabelColor(label, theme, isSleepStage) {
    if (isSleepStage) return getStageColor(label, theme);
    var pal = THEME_PALETTES[normTheme(theme)];
    var idx = hashLabel(label) % pal.colors.length;
    return pal.colors[idx];
  }

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function chooseTimeStep(spanSec, plotW) {
    var maxTicks = Math.max(4, Math.min(10, Math.floor((plotW || 600) / 78)));
    var candidates = [
      1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400
    ];
    for (var i = 0; i < candidates.length; i++) {
      if (spanSec / candidates[i] <= maxTicks) return candidates[i];
    }
    return 14400;
  }

  function chooseSampleStep(spanSamples) {
    var candidates = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000, 250000, 500000];
    for (var i = 0; i < candidates.length; i++) {
      if (spanSamples / candidates[i] <= 8.5) return candidates[i];
    }
    return Math.max(1, Math.round(spanSamples / 7));
  }

  function formatElapsedTick(sec, spanSec, stepSec) {
    var s = Math.max(0, sec);
    if (spanSec >= 3600 && stepSec >= 1800) {
      var hr = s / 3600;
      if (Math.abs(hr) < 1e-6) return "0h";
      if (Math.abs(hr - Math.round(hr)) < 1e-4) return Math.round(hr) + "h";
      return hr.toFixed(1).replace(/\.0$/, "") + "h";
    }
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var rSec = Math.round(s % 60);
    if (rSec === 60) { m += 1; rSec = 0; }
    if (m === 60) { h += 1; m = 0; }
    var mm = (m < 10 ? "0" : "") + m;
    var ss = (rSec < 10 ? "0" : "") + rSec;
    if (stepSec >= 60) {
      return h > 0 ? (h + ":" + mm) : (mm + ":00");
    }
    return h > 0 ? (h + ":" + mm + ":" + ss) : (mm + ":" + ss);
  }

  function formatWindowEndpoint(sec, spanSec) {
    var s = Math.max(0, Math.round(sec));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var rSec = s % 60;
    var mm = (m < 10 ? "0" : "") + m;
    var ss = (rSec < 10 ? "0" : "") + rSec;
    if (spanSec >= 1800 && h > 0 && rSec === 0) {
      return (h < 10 ? "0" : "") + h + ":" + mm;
    }
    return h > 0 ? ((h < 10 ? "0" : "") + h + ":" + mm + ":" + ss) : (mm + ":" + ss);
  }

  function formatElapsedFull(sec) {
    if (sec == null || !isFinite(sec)) return "—";
    var s = Math.max(0, sec);
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var r = s % 60;
    var whole = Math.floor(r);
    var frac = Math.round((r - whole) * 100);
    if (frac === 100) { whole += 1; frac = 0; }
    var mm = (m < 10 ? "0" : "") + m;
    var ss = (whole < 10 ? "0" : "") + whole + (frac > 0 ? ("." + (frac < 10 ? "0" : "") + frac).replace(/0+$/, "") : "");
    return (h > 0 ? (h + ":" + mm + ":" + ss) : (mm + ":" + ss)) + " (" + s.toFixed(2).replace(/\.?0+$/, "") + "s)";
  }

  function formatClockAbsolute(absSec, includeSeconds) {
    if (absSec == null || !isFinite(absSec)) return "";
    var total = ((Math.round(absSec) % 86400) + 86400) % 86400;
    var hh = Math.floor(total / 3600);
    var mm = Math.floor((total % 3600) / 60);
    var ss = total % 60;
    var hm = (hh < 10 ? "0" : "") + hh + ":" + (mm < 10 ? "0" : "") + mm;
    if (!includeSeconds) return hm;
    return hm + ":" + (ss < 10 ? "0" : "") + ss;
  }

  function formatElapsedClockStyle(elapsedSec, includeSeconds) {
    var s = Math.max(0, Math.round(elapsedSec));
    var hh = Math.floor(s / 3600);
    var mm = Math.floor((s % 3600) / 60);
    var ss = s % 60;
    var hm = (hh < 10 ? "0" : "") + hh + ":" + (mm < 10 ? "0" : "") + mm;
    if (!includeSeconds) return hm;
    return hm + ":" + (ss < 10 ? "0" : "") + ss;
  }

  function formatClockTime(startTimeSec, elapsedSec, includeSeconds) {
    if (startTimeSec == null || !isFinite(startTimeSec)) return "";
    return formatClockAbsolute(startTimeSec + elapsedSec, includeSeconds);
  }

  function createTimelineController(opts) {
    var cfg = opts || {};
    var canvas = cfg.canvas;
    var wrap = cfg.wrap;
    var tip = cfg.tip;
    var zoomBadge = cfg.zoomBadge;
    var resetBtn = cfg.resetBtn;
    var emptyEl = cfg.emptyEl;
    var footerEl = cfg.footerEl;
    var overviewTrack = cfg.overviewTrack;
    var overviewThumb = cfg.overviewThumb;
    var windowReadout = cfg.windowReadout;
    var ctx = canvas ? canvas.getContext("2d") : null;

    var themeMode = normTheme(cfg.theme);
    var showSleepStages = true;
    var hasRecognizableStages = false;
    var hasHypnogram = false;
    var selectedGroupLabel = null;
    var selectedMarkerId = null;

    var fileMeta = null;
    var items = []; // [{ orig, xVal, durVal, effectiveDesc, colorKey, isRenamed, isRemoved, isInstanceEdited, isStage, stageCode }]
    var isSampleAxis = false;
    var fullMin = 0;
    var fullMax = 60;
    var viewStart = 0;
    var viewEnd = 60;
    var startTimeSec = null;

    var padL = 26;
    var padR = 26;
    var padT = 8;
    var padB = 26;
    var lastAxisY = 78;

    var hoverItem = null;
    var isDragging = false;
    var dragStartX = 0;
    var dragStartV0 = 0;
    var dragStartV1 = 0;
    var dragMoved = false;

    var isOverviewDragging = false;
    var ovDragStartX = 0;
    var ovDragStartV0 = 0;
    var ovDragSpan = 60;

    var drawRaf = null;
    var renderedPoints = []; // [{ item, x, pinY, isStage }]

    function getFullSpan() {
      return Math.max(1e-3, fullMax - fullMin);
    }

    function clampView(a, b) {
      var fullSpan = getFullSpan();
      var minSpan = isSampleAxis
        ? Math.min(fullSpan, 20)
        : Math.min(fullSpan, Math.max(5.0, fullSpan / 500));
      var span = b - a;
      if (!isFinite(span) || span <= 0) span = fullSpan;
      if (span < minSpan) span = minSpan;
      if (span > fullSpan) span = fullSpan;
      if (a < fullMin) { a = fullMin; b = fullMin + span; }
      if (b > fullMax) { b = fullMax; a = fullMax - span; }
      return [Math.max(fullMin, a), Math.min(fullMax, b)];
    }

    function updateZoomUi() {
      var fullSpan = getFullSpan();
      var viewSpan = Math.max(1e-6, viewEnd - viewStart);
      var zoom = fullSpan / viewSpan;
      if (zoomBadge) {
        zoomBadge.textContent = (zoom >= 10 ? zoom.toFixed(0) : zoom.toFixed(1)) + "×";
      }
      if (resetBtn) {
        resetBtn.disabled = !fileMeta || zoom <= 1.01;
      }
      if (footerEl) {
        footerEl.classList.toggle("hidden", !fileMeta);
      }
      if (overviewThumb && fileMeta) {
        var leftPct = Math.max(0, Math.min(100, ((viewStart - fullMin) / fullSpan) * 100));
        var widthPct = Math.max(3, Math.min(100 - leftPct, (viewSpan / fullSpan) * 100));
        overviewThumb.style.left = leftPct.toFixed(3) + "%";
        overviewThumb.style.width = widthPct.toFixed(3) + "%";
      }
      if (windowReadout) {
        if (!fileMeta) {
          windowReadout.textContent = "";
        } else if (isSampleAxis) {
          windowReadout.textContent = "#" + Math.round(viewStart) + " – #" + Math.round(viewEnd);
        } else if (startTimeSec != null && isFinite(startTimeSec)) {
          var e0c = formatElapsedClockStyle(viewStart, viewSpan < 180);
          var e1c = formatElapsedClockStyle(viewEnd, viewSpan < 180);
          var c0 = formatClockTime(startTimeSec, viewStart, viewSpan < 180);
          var c1 = formatClockTime(startTimeSec, viewEnd, viewSpan < 180);
          windowReadout.textContent = e0c + " – " + e1c + " (" + c0 + " – " + c1 + ")";
        } else {
          var e0 = formatElapsedClockStyle(viewStart, viewSpan < 180);
          var e1 = formatElapsedClockStyle(viewEnd, viewSpan < 180);
          windowReadout.textContent = e0 + " – " + e1 + " (elapsed)";
        }
      }
    }

    function scheduleDraw() {
      if (drawRaf !== null) return;
      drawRaf = requestAnimationFrame(function () {
        drawRaf = null;
        drawNow();
      });
    }

    function hideTip() {
      if (tip) tip.classList.add("hidden");
    }

    function showTip(item, px, py, W, H) {
      if (!tip || !item) return;
      var orig = item.orig;
      var pal = THEME_PALETTES[themeMode];
      var swatchCol = item.isRemoved ? pal.stageMuted : getLabelColor(item.colorKey, themeMode, item.isStage);
      var stageInfo = item.isStage ? STAGE_DEFS[item.stageCode || parseStageCode(item.effectiveDesc)] : null;
      var titleText = stageInfo ? (stageInfo.name + " · " + item.effectiveDesc) : item.effectiveDesc;
      var labelHtml = escHtml(titleText);

      if (item.isRenamed) {
        labelHtml = "<span style='opacity:0.65;text-decoration:line-through'>" + escHtml(orig.description) + "</span> &rarr; " + escHtml(item.effectiveDesc);
      }
      if (item.isRemoved) {
        labelHtml = "<span style='text-decoration:line-through;opacity:0.7'>" + escHtml(orig.description) + "</span> <span style='color:var(--onera-coral-fg)'>(Removed)</span>";
      }

      var hasClock = !isSampleAxis && startTimeSec != null && isFinite(startTimeSec);
      var timeLine = isSampleAxis
        ? ("Sample: #" + Math.round(item.xVal))
        : (hasClock
          ? ("Elapsed: " + formatElapsedFull(item.xVal) + "<br>Clock (24h): " + formatClockTime(startTimeSec, item.xVal, true))
          : ("Elapsed: " + formatElapsedFull(item.xVal)));
      var durLine = "";
      if (!isSampleAxis && orig.duration_sec != null && orig.duration_sec > 0) {
        durLine = "<br>Duration: " + orig.duration_sec.toFixed(2).replace(/\.?0+$/, "") + "s";
      }

      tip.innerHTML =
        "<div class='tip-title'><span class='tip-swatch' style='background:" + swatchCol + "'></span><span>" + labelHtml + "</span></div>" +
        "<div class='tip-meta'>Type: " + escHtml(orig.type || "Event") + "<br>" + timeLine + durLine + "</div>" +
        "<div class='tip-hint'>Click marker to isolate &amp; edit</div>";

      tip.classList.remove("hidden");
      var tw = tip.offsetWidth || 180;
      var th = tip.offsetHeight || 72;
      var left = Math.min(Math.max(8, px + 12), Math.max(8, W - tw - 8));
      var top = py - th - 10;
      if (top < 6) top = Math.min(H - th - 6, py + 12);
      tip.style.left = left + "px";
      tip.style.top = Math.max(6, top) + "px";
    }

    function isItemHighlighted(item) {
      if (selectedMarkerId) {
        return item.orig.id === selectedMarkerId;
      }
      if (selectedGroupLabel) {
        return item.orig.description === selectedGroupLabel || item.effectiveDesc === selectedGroupLabel;
      }
      return false;
    }

    function drawSingleEventMarker(item, px, pinY, stemBaseY, W, pal, hasSelection) {
      var col = item.isRemoved ? pal.stageMuted : getLabelColor(item.colorKey, themeMode, false);
      var isHovered = hoverItem && hoverItem.orig.id === item.orig.id;
      var isMatched = isItemHighlighted(item);
      var isSingleSelected = Boolean(selectedMarkerId && selectedMarkerId === item.orig.id);

      var alpha = item.isRemoved ? 0.30 : 0.92;
      if (hasSelection) {
        alpha = (isMatched || isHovered) ? 1.0 : 0.22;
      }

      ctx.save();
      ctx.globalAlpha = alpha;

      // Translucent duration span when duration > 0
      if (item.durVal > 0) {
        var span = Math.max(1e-6, viewEnd - viewStart);
        var plotW = Math.max(40, W - padL - padR);
        var endPx = Math.min(W - padR, padL + ((item.xVal + item.durVal - viewStart) / span) * plotW);
        if (endPx - px >= 2) {
          ctx.save();
          ctx.globalAlpha = item.isRemoved ? 0.05 : (isMatched ? 0.22 : (hasSelection ? 0.04 : 0.12));
          ctx.fillStyle = col;
          ctx.fillRect(px, pinY, endPx - px, stemBaseY - pinY);
          ctx.restore();
        }
      }

      // Uniform vertical stem
      ctx.strokeStyle = col;
      ctx.lineWidth = (isMatched || isHovered) ? 2.3 : 1.5;
      if (item.isRemoved) ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(px, stemBaseY);
      ctx.lineTo(px, pinY);
      ctx.stroke();
      ctx.setLineDash([]);

      // Selection halo or hover ring
      if (isMatched || isHovered) {
        ctx.beginPath();
        ctx.arc(px, pinY, isSingleSelected ? 8.2 : 7.0, 0, Math.PI * 2);
        ctx.fillStyle = pal.selHalo;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(px, pinY, isSingleSelected ? 7.2 : 6.0, 0, Math.PI * 2);
        ctx.strokeStyle = pal.selRing;
        ctx.lineWidth = isSingleSelected ? 1.8 : 1.4;
        ctx.stroke();
      }

      // Pin head
      if (item.isRemoved) {
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(px - 3.2, pinY - 3.2);
        ctx.lineTo(px + 3.2, pinY + 3.2);
        ctx.moveTo(px + 3.2, pinY - 3.2);
        ctx.lineTo(px - 3.2, pinY + 3.2);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(px, pinY, (isMatched || isHovered) ? 4.6 : 3.8, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
        ctx.lineWidth = (item.isRenamed || item.isInstanceEdited || isMatched) ? 1.9 : 1.15;
        ctx.strokeStyle = (item.isRenamed || item.isInstanceEdited || isMatched) ? pal.selRing : pal.pinBorder;
        ctx.stroke();
      }

      ctx.restore();
    }

    function syncTimelineLayout() {
      hasHypnogram = Boolean(showSleepStages && hasRecognizableStages);
      var hasClockAxis = Boolean(fileMeta && !isSampleAxis && startTimeSec != null && isFinite(startTimeSec));
      padL = isSampleAxis ? 58 : (hasClockAxis ? 66 : 56);
      padR = 22;
      padT = 8;
      padB = hasClockAxis ? 38 : 26;
      if (wrap) {
        wrap.classList.toggle("has-dual-axis", hasClockAxis);
      }
    }

    function computeNominalEpochDuration(stageItems) {
      var gaps = [];
      for (var i = 1; i < stageItems.length; i++) {
        var g = stageItems[i].xVal - stageItems[i - 1].xVal;
        if (g > 0 && isFinite(g)) gaps.push(g);
      }
      if (!gaps.length) return isSampleAxis ? 15000 : 30;
      gaps.sort(function (a, b) { return a - b; });
      var med = gaps[Math.floor(gaps.length * 0.5)];
      return isSampleAxis ? Math.max(10, med) : Math.max(5, Math.min(120, med));
    }

    function drawHypnogramOverlay(W, pal, xToPx, hasSelection, hypnoTop, hypnoBot) {
      var plotW = Math.max(40, W - padL - padR);
      var levelMap = { W: 0, REM: 1, N1: 2, N2: 3, N3: 4 };
      var gutterLevels = [
        { label: "W", lvl: 0 },
        { label: "R", lvl: 1 },
        { label: "N1", lvl: 2 },
        { label: "N2", lvl: 3 },
        { label: "N3", lvl: 4 }
      ];
      var yTop = hypnoTop;
      var yBot = Math.max(yTop + 24, hypnoBot);
      var ySpan = Math.max(24, yBot - yTop);
      function levelToY(lvl) {
        return yTop + (lvl / 4) * ySpan;
      }

      // Faint horizontal stage guides & minimal left-gutter micro-labels
      ctx.save();
      ctx.font = "600 7.8px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var gi = 0; gi < gutterLevels.length; gi++) {
        var gy = Math.floor(levelToY(gutterLevels[gi].lvl)) + 0.5;
        ctx.strokeStyle = pal.grid;
        ctx.globalAlpha = 0.36;
        ctx.lineWidth = 0.75;
        ctx.beginPath();
        ctx.moveTo(padL, gy);
        ctx.lineTo(W - padR, gy);
        ctx.stroke();

        ctx.fillStyle = pal.subtext;
        ctx.globalAlpha = 0.74;
        ctx.fillText(gutterLevels[gi].label, padL - 8, gy);
      }
      ctx.restore();

      // Build ordered stage segments (excluding removed/unscored)
      var stageItems = [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it.isStage || it.isRemoved) continue;
        var code = it.stageCode || parseStageCode(it.effectiveDesc);
        if (isRecognizableStageCode(code) || code === "ART") {
          stageItems.push({ item: it, code: code, xVal: it.xVal, durVal: it.durVal });
        }
      }
      if (!stageItems.length) return;
      stageItems.sort(function (a, b) { return a.xVal - b.xVal; });

      var nominalEpoch = computeNominalEpochDuration(stageItems);
      var prevLevel = 0;
      var segs = [];
      for (var si = 0; si < stageItems.length; si++) {
        var cur = stageItems[si];
        var nextX = (si + 1 < stageItems.length) ? stageItems[si + 1].xVal : null;
        var endVal = cur.durVal > 0
          ? (cur.xVal + cur.durVal)
          : (nextX != null && (nextX - cur.xVal) <= nominalEpoch * 1.5
            ? nextX
            : Math.min(fullMax, cur.xVal + nominalEpoch));
        if (nextX != null && endVal > nextX) endVal = nextX;
        if (endVal <= cur.xVal) endVal = cur.xVal + (isSampleAxis ? 10 : 1);

        var lvl = Object.prototype.hasOwnProperty.call(levelMap, cur.code) ? levelMap[cur.code] : prevLevel;
        if (cur.code !== "ART") prevLevel = lvl;
        segs.push({
          item: cur.item,
          code: cur.code,
          x0: cur.xVal,
          x1: endVal,
          lvl: lvl
        });
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, yTop - 4, plotW, ySpan + 8);
      ctx.clip();

      // Vertical transition risers between contiguous stage steps
      ctx.strokeStyle = pal.hypnoRiser;
      ctx.lineWidth = 1.15;
      ctx.lineCap = "butt";
      ctx.globalAlpha = hasSelection ? 0.24 : 0.56;
      ctx.beginPath();
      for (var ti = 1; ti < segs.length; ti++) {
        var prevSeg = segs[ti - 1];
        var curSeg = segs[ti];
        if (curSeg.x0 - prevSeg.x1 <= nominalEpoch * 0.25 && curSeg.lvl !== prevSeg.lvl) {
          var tx = xToPx(curSeg.x0);
          if (tx >= padL - 2 && tx <= W - padR + 2) {
            ctx.moveTo(tx, levelToY(prevSeg.lvl));
            ctx.lineTo(tx, levelToY(curSeg.lvl));
          }
        }
      }
      ctx.stroke();

      // Low-opacity background colored horizontal step segments across marker lane
      for (var pi = 0; pi < segs.length; pi++) {
        var seg = segs[pi];
        if (seg.x1 < viewStart || seg.x0 > viewEnd) continue;
        var sx0 = Math.max(padL, xToPx(seg.x0));
        var sx1 = Math.min(W - padR, xToPx(seg.x1));
        if (sx1 - sx0 < 1.5) sx1 = sx0 + 1.5;
        var sy = levelToY(seg.lvl);
        var scol = getStageColor(seg.code, themeMode);
        var stMatched = isItemHighlighted(seg.item);
        var stHovered = hoverItem && hoverItem.orig.id === seg.item.orig.id;

        ctx.save();
        ctx.strokeStyle = scol;
        ctx.lineCap = "butt";
        ctx.lineWidth = (stMatched || stHovered) ? 2.4 : (seg.code === "ART" ? 1.3 : 1.65);
        ctx.globalAlpha = hasSelection
          ? ((stMatched || stHovered) ? 0.92 : 0.14)
          : (seg.code === "ART" ? 0.28 : 0.38);
        ctx.beginPath();
        ctx.moveTo(sx0, sy);
        ctx.lineTo(sx1, sy);
        ctx.stroke();

        if (stMatched || stHovered) {
          ctx.strokeStyle = pal.selRing;
          ctx.lineWidth = 1.0;
          ctx.globalAlpha = 0.68;
          ctx.strokeRect(sx0, sy - 2.5, Math.max(3, sx1 - sx0), 5);
        }
        ctx.restore();

        renderedPoints.push({
          item: seg.item,
          x: (sx0 + sx1) * 0.5,
          x0: sx0,
          x1: Math.max(sx0 + 2, sx1),
          pinY: sy,
          isStage: true
        });
      }
      ctx.restore();
    }

    function drawNow() {
      if (!canvas || !ctx || !wrap) return;
      var W = wrap.clientWidth || 720;
      var H = wrap.clientHeight || (padB > 30 ? 116 : 104);
      var dpr = Math.min(global.devicePixelRatio || 1, 3);
      var targetW = Math.max(1, Math.round(W * dpr));
      var targetH = Math.max(1, Math.round(H * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      var pal = THEME_PALETTES[themeMode];
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, W, H);

      renderedPoints = [];
      if (!fileMeta) return;

      var plotW = Math.max(40, W - padL - padR);
      var axisY = H - padB;
      lastAxisY = axisY;
      var stemBaseY = axisY;
      var pinY = 20;
      var hypnoTop = pinY;
      var hypnoBot = Math.max(hypnoTop + 24, axisY - 6);
      var span = Math.max(1e-6, viewEnd - viewStart);

      function xToPx(xVal) {
        return padL + ((xVal - viewStart) / span) * plotW;
      }

      // Draw vertical gridlines & primary elapsed X-axis ticks (with 24h clock row underneath when available)
      ctx.textAlign = "center";
      ctx.textBaseline = "top";

      var hasClock = !isSampleAxis && startTimeSec != null && isFinite(startTimeSec);
      var step = isSampleAxis ? chooseSampleStep(span) : chooseTimeStep(span, plotW);
      var lastLabelRight = -1e9;
      var primaryFont = "600 10.3px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      var secondaryFont = "500 9.4px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";

      function drawXTick(tv, primaryText, secondaryText) {
        var tx = xToPx(tv);
        if (tx < padL - 2 || tx > W - padR + 2) return;
        var sx = Math.floor(tx) + 0.5;

        ctx.strokeStyle = pal.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(sx, padT);
        ctx.lineTo(sx, axisY);
        ctx.stroke();

        ctx.strokeStyle = pal.axis;
        ctx.beginPath();
        ctx.moveTo(sx, axisY);
        ctx.lineTo(sx, axisY + 4);
        ctx.stroke();

        ctx.font = primaryFont;
        var w1 = ctx.measureText(primaryText).width;
        var w2 = 0;
        if (secondaryText) {
          ctx.font = secondaryFont;
          w2 = ctx.measureText(secondaryText).width;
        }
        var maxTextW = Math.max(w1, w2);
        var halfW = maxTextW * 0.5;
        var align = "center";
        var labelX = tx;
        var boxLeft = tx - halfW;
        var boxRight = tx + halfW;
        if (boxLeft < padL) {
          align = "left";
          labelX = padL;
          boxLeft = padL;
          boxRight = padL + maxTextW;
        } else if (boxRight > W - padR) {
          align = "right";
          labelX = W - padR;
          boxLeft = labelX - maxTextW;
          boxRight = labelX;
        }
        if (boxLeft >= lastLabelRight + 10) {
          ctx.textAlign = align;
          ctx.font = primaryFont;
          ctx.fillStyle = pal.text;
          ctx.fillText(primaryText, labelX, axisY + 6);
          if (secondaryText) {
            ctx.font = secondaryFont;
            ctx.fillStyle = pal.subtext;
            ctx.fillText(secondaryText, labelX, axisY + 19);
          }
          lastLabelRight = boxRight;
        }
      }

      if (isSampleAxis) {
        var firstSampleTick = Math.ceil(viewStart / step) * step;
        for (var sv = firstSampleTick; sv <= viewEnd + step * 1e-4; sv += step) {
          drawXTick(sv, "#" + Math.round(sv), "");
        }
      } else {
        var k0e = Math.ceil((Math.max(0, viewStart) - 1e-6) / step);
        for (var ke = k0e; ; ke++) {
          var tve = ke * step;
          if (tve > viewEnd + step * 1e-4) break;
          var elapsedLbl = formatElapsedClockStyle(tve, step < 60);
          var clockLbl = hasClock ? formatClockAbsolute(startTimeSec + tve, step < 60) : "";
          drawXTick(tve, elapsedLbl, clockLbl);
        }
      }

      // Compact axis-row labels aligned in the left gutter next to the X-axis tick rows
      ctx.save();
      ctx.textAlign = "right";
      ctx.textBaseline = "top";
      ctx.fillStyle = pal.subtext;
      var axisLabelX = padL - 8;
      if (isSampleAxis) {
        ctx.font = "600 9.0px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        ctx.globalAlpha = 0.78;
        ctx.fillText("Samples", axisLabelX, axisY + 7);
      } else {
        ctx.font = "600 9.0px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        ctx.globalAlpha = 0.78;
        ctx.fillText("Elapsed", axisLabelX, axisY + 7);
        if (hasClock) {
          ctx.font = "500 8.8px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
          ctx.globalAlpha = 0.72;
          ctx.fillText("24h clock", axisLabelX, axisY + 19.5);
        }
      }
      ctx.restore();

      // Horizontal X-axis baseline
      var axisPy = Math.floor(axisY) + 0.5;
      ctx.strokeStyle = pal.axis;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(padL, axisPy);
      ctx.lineTo(W - padR, axisPy);
      ctx.stroke();

      var hasSelection = Boolean(selectedMarkerId || selectedGroupLabel);

      // Background hypnogram layer across the same vertical span as marker stems
      if (hasHypnogram) {
        drawHypnogramOverlay(W, pal, xToPx, hasSelection, hypnoTop, hypnoBot);
      }

      // Partition visible experimental events: draw unselected first, highlighted/hovered crisp on top
      var normalEvents = [];
      var focusEvents = [];
      for (var ei = 0; ei < items.length; ei++) {
        var em = items[ei];
        if (em.isStage) continue;
        if (em.xVal + em.durVal < viewStart || em.xVal > viewEnd) continue;
        var px = xToPx(em.xVal);
        if (px < padL - 2 || px > W - padR + 2) continue;
        var hovered = hoverItem && hoverItem.orig.id === em.orig.id;
        var matched = isItemHighlighted(em);
        if (matched || hovered) {
          focusEvents.push({ item: em, px: px });
        } else {
          normalEvents.push({ item: em, px: px });
        }
      }

      for (var ni = 0; ni < normalEvents.length; ni++) {
        var ne = normalEvents[ni];
        drawSingleEventMarker(ne.item, ne.px, pinY, stemBaseY, W, pal, hasSelection);
        renderedPoints.push({ item: ne.item, x: ne.px, pinY: pinY, isStage: false });
      }
      for (var fi = 0; fi < focusEvents.length; fi++) {
        var fe = focusEvents[fi];
        drawSingleEventMarker(fe.item, fe.px, pinY, stemBaseY, W, pal, hasSelection);
        renderedPoints.push({ item: fe.item, x: fe.px, pinY: pinY, isStage: false });
      }
    }

    function hitTest(px, py) {
      var best = null;
      var bestDist = 11;
      for (var i = renderedPoints.length - 1; i >= 0; i--) {
        var pt = renderedPoints[i];
        if (pt.isStage) continue;
        var dx = Math.abs(pt.x - px);
        if (dx <= 10 && py >= pt.pinY - 10 && py <= lastAxisY + 2 && dx < bestDist) {
          bestDist = dx;
          best = pt;
        }
      }
      if (best) return best;

      if (hasHypnogram && py >= 12 && py <= lastAxisY) {
        var bestStage = null;
        var bestStageDy = 8;
        for (var si = renderedPoints.length - 1; si >= 0; si--) {
          var spt = renderedPoints[si];
          if (!spt.isStage || spt.x0 == null || spt.x1 == null) continue;
          if (px >= spt.x0 - 1 && px <= spt.x1 + 1) {
            var dySt = Math.abs(spt.pinY - py);
            if (dySt <= bestStageDy) {
              bestStageDy = dySt;
              bestStage = spt;
            }
          }
        }
        if (bestStage) return bestStage;
      }
      return null;
    }

    function bindEvents() {
      if (!canvas) return;

      canvas.addEventListener("wheel", function (ev) {
        if (!fileMeta) return;
        ev.preventDefault();
        var rect = canvas.getBoundingClientRect();
        var plotW = Math.max(40, rect.width - padL - padR);
        var relX = Math.max(0, Math.min(1, (ev.clientX - rect.left - padL) / plotW));
        var anchor = viewStart + relX * (viewEnd - viewStart);
        var stepScale = ev.deltaMode === 1 ? 1.14 : (Math.abs(ev.deltaY) < 40 ? 1.07 : 1.14);
        var factor = ev.deltaY < 0 ? (1 / stepScale) : stepScale;
        var nextSpan = (viewEnd - viewStart) * factor;
        var clamped = clampView(anchor - relX * nextSpan, anchor + (1 - relX) * nextSpan);
        viewStart = clamped[0];
        viewEnd = clamped[1];
        updateZoomUi();
        drawNow();
      }, { passive: false });

      canvas.addEventListener("mousedown", function (ev) {
        if (!fileMeta || ev.button !== 0) return;
        isDragging = true;
        dragMoved = false;
        dragStartX = ev.clientX;
        dragStartV0 = viewStart;
        dragStartV1 = viewEnd;
        canvas.classList.add("is-dragging");
      });

      if (overviewTrack) {
        overviewTrack.addEventListener("mousedown", function (ev) {
          if (!fileMeta || ev.button !== 0) return;
          ev.preventDefault();
          var rect = overviewTrack.getBoundingClientRect();
          if (rect.width <= 1) return;
          var onThumb = overviewThumb && (ev.target === overviewThumb || overviewThumb.contains(ev.target));
          if (!onThumb) {
            var rel = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
            var span = viewEnd - viewStart;
            var center = fullMin + rel * getFullSpan();
            var clamped = clampView(center - span * 0.5, center + span * 0.5);
            viewStart = clamped[0];
            viewEnd = clamped[1];
            updateZoomUi();
            drawNow();
          }
          isOverviewDragging = true;
          ovDragStartX = ev.clientX;
          ovDragStartV0 = viewStart;
          ovDragSpan = viewEnd - viewStart;
          overviewTrack.classList.add("is-dragging");
        });
      }

      global.addEventListener("mousemove", function (ev) {
        if (isOverviewDragging && overviewTrack && fileMeta) {
          var ovRect = overviewTrack.getBoundingClientRect();
          if (ovRect.width > 1) {
            var dxOv = ev.clientX - ovDragStartX;
            var deltaOv = (dxOv / ovRect.width) * getFullSpan();
            var clampedOv = clampView(ovDragStartV0 + deltaOv, ovDragStartV0 + deltaOv + ovDragSpan);
            viewStart = clampedOv[0];
            viewEnd = clampedOv[1];
            updateZoomUi();
            drawNow();
          }
          return;
        }
        if (!isDragging || !fileMeta || !canvas) return;
        var dx = ev.clientX - dragStartX;
        if (Math.abs(dx) >= 4) dragMoved = true;
        if (!dragMoved) return;
        var rect = canvas.getBoundingClientRect();
        var plotW = Math.max(40, rect.width - padL - padR);
        var deltaVal = -(dx / plotW) * (dragStartV1 - dragStartV0);
        var clamped = clampView(dragStartV0 + deltaVal, dragStartV1 + deltaVal);
        viewStart = clamped[0];
        viewEnd = clamped[1];
        hideTip();
        updateZoomUi();
        drawNow();
      });

      global.addEventListener("mouseup", function (ev) {
        if (isOverviewDragging) {
          isOverviewDragging = false;
          if (overviewTrack) overviewTrack.classList.remove("is-dragging");
        }
        if (!isDragging) return;
        isDragging = false;
        if (canvas) canvas.classList.remove("is-dragging");
        if (!dragMoved && fileMeta && canvas) {
          var rect = canvas.getBoundingClientRect();
          var px = ev.clientX - rect.left;
          var py = ev.clientY - rect.top;
          if (px >= 0 && px <= rect.width && py >= 0 && py <= rect.height) {
            var hit = hitTest(px, py);
            if (hit && typeof cfg.onMarkerClick === "function") {
              cfg.onMarkerClick(hit.item, { x: hit.x, y: hit.pinY });
            } else if (!hit && typeof cfg.onEmptyClick === "function") {
              cfg.onEmptyClick();
            }
          }
        }
      });

      canvas.addEventListener("mousemove", function (ev) {
        if (isDragging || isOverviewDragging || !fileMeta) return;
        var rect = canvas.getBoundingClientRect();
        var px = ev.clientX - rect.left;
        var py = ev.clientY - rect.top;
        var hit = hitTest(px, py);
        var prevId = hoverItem ? hoverItem.orig.id : null;
        var nextId = hit ? hit.item.orig.id : null;
        hoverItem = hit ? hit.item : null;
        canvas.classList.toggle("is-hovering", Boolean(hit));
        if (hit) {
          showTip(hit.item, px, py, rect.width, rect.height);
        } else {
          hideTip();
        }
        if (prevId !== nextId) scheduleDraw();
      });

      canvas.addEventListener("mouseleave", function () {
        hoverItem = null;
        if (canvas) canvas.classList.remove("is-hovering");
        hideTip();
        scheduleDraw();
      });

      canvas.addEventListener("dblclick", function () {
        if (!fileMeta) return;
        resetZoom();
      });

      if (typeof ResizeObserver !== "undefined" && wrap) {
        var ro = new ResizeObserver(function () {
          drawNow();
        });
        ro.observe(wrap);
      }
    }

    function setData(meta, editedMarkers, preserveZoom) {
      var prevFileId = fileMeta ? fileMeta.file_id : null;
      fileMeta = meta || null;
      items = [];
      hoverItem = null;
      hideTip();

      if (!fileMeta) {
        hasRecognizableStages = false;
        isSampleAxis = false;
        startTimeSec = null;
        syncTimelineLayout();
        if (emptyEl) {
          emptyEl.textContent = "Scan a folder and select a file to inspect its marker timeline.";
          emptyEl.classList.remove("hidden");
        }
        updateZoomUi();
        drawNow();
        return;
      }

      var rawList = editedMarkers || [];
      var hasTimed = false;
      var maxTimed = 0;
      var maxSample = 1;
      for (var i = 0; i < rawList.length; i++) {
        var it = rawList[i];
        var m = it.orig;
        if (m.is_segment && !m.description) continue;
        if (m.onset_sec != null && isFinite(m.onset_sec)) {
          hasTimed = true;
          maxTimed = Math.max(maxTimed, Number(m.onset_sec) + Number(m.duration_sec || 0));
        }
        if (m.position_samples != null && isFinite(m.position_samples)) {
          maxSample = Math.max(maxSample, Number(m.position_samples) + Number(m.length_samples || 1));
        }
      }

      isSampleAxis = !hasTimed;
      startTimeSec = (!isSampleAxis && fileMeta.start_time_sec != null && isFinite(fileMeta.start_time_sec))
        ? Number(fileMeta.start_time_sec)
        : null;

      if (isSampleAxis) {
        fullMin = 1;
        fullMax = Math.max(100, maxSample * 1.05);
      } else {
        var dur = (fileMeta.duration_sec != null && isFinite(fileMeta.duration_sec))
          ? Number(fileMeta.duration_sec)
          : maxTimed;
        fullMin = 0;
        fullMax = Math.max(10, dur, maxTimed);
      }

      hasRecognizableStages = false;
      for (var j = 0; j < rawList.length; j++) {
        var entry = rawList[j];
        var orig = entry.orig;
        if (orig.is_segment && !orig.description) continue;
        var xVal = isSampleAxis
          ? (orig.position_samples != null ? Number(orig.position_samples) : 1)
          : (orig.onset_sec != null ? Number(orig.onset_sec) : 0);
        var durVal = isSampleAxis
          ? (orig.length_samples != null ? Number(orig.length_samples) : 0)
          : (orig.duration_sec != null ? Number(orig.duration_sec) : 0);
        var isSt = Boolean(entry.isSleepStage);
        var stCode = isSt ? parseStageCode(entry.effectiveDesc || orig.description) : "";
        if (isSt && !entry.isRemoved && isRecognizableStageCode(stCode)) {
          hasRecognizableStages = true;
        }
        items.push({
          orig: orig,
          xVal: xVal,
          durVal: Math.max(0, durVal),
          effectiveDesc: entry.effectiveDesc,
          colorKey: entry.colorKey || orig.description,
          isRenamed: Boolean(entry.isRenamed),
          isRemoved: Boolean(entry.isRemoved),
          isInstanceEdited: Boolean(entry.isInstanceEdited),
          isStage: isSt,
          stageCode: stCode
        });
      }
      syncTimelineLayout();

      if (!preserveZoom || prevFileId !== fileMeta.file_id) {
        viewStart = fullMin;
        viewEnd = fullMax;
      } else {
        var clamped = clampView(viewStart, viewEnd);
        viewStart = clamped[0];
        viewEnd = clamped[1];
      }

      if (emptyEl) {
        if (items.length === 0) {
          emptyEl.textContent = fileMeta.error
            ? ("Error reading file: " + fileMeta.error)
            : "No markers present in this file.";
          emptyEl.classList.remove("hidden");
        } else {
          emptyEl.classList.add("hidden");
        }
      }

      updateZoomUi();
      drawNow();
    }

    function resetZoom() {
      viewStart = fullMin;
      viewEnd = fullMax;
      updateZoomUi();
      drawNow();
    }

    function setShowSleepStages(flag) {
      showSleepStages = Boolean(flag);
      syncTimelineLayout();
      drawNow();
    }

    function setSelection(sel) {
      var s = sel || {};
      selectedGroupLabel = s.groupLabel || null;
      selectedMarkerId = s.markerId || null;
      drawNow();
    }

    function setSelectedMarkerId(mid) {
      selectedMarkerId = mid || null;
      drawNow();
    }

    function setTheme(theme) {
      themeMode = normTheme(theme);
      drawNow();
    }

    bindEvents();
    updateZoomUi();
    drawNow();

    return {
      setData: setData,
      resetZoom: resetZoom,
      setShowSleepStages: setShowSleepStages,
      setSelection: setSelection,
      setSelectedMarkerId: setSelectedMarkerId,
      setTheme: setTheme,
      redraw: drawNow
    };
  }

  global.OneraMarkerTimeline = {
    create: createTimelineController,
    getLabelColor: getLabelColor,
    getStageColor: getStageColor,
    parseStageCode: parseStageCode,
    isRecognizableStageCode: isRecognizableStageCode
  };
})(window);
