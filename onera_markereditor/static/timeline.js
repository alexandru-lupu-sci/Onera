/* HiDPI HTML5 Canvas X-Axis Marker Timeline Controller for Onera MarkerEditor.
 * Renders a compact waveform-free horizontal timeline with dual Elapsed + 24h Clock X-axis ticks,
 * uniform experimental marker stem heights, sleep stage bottom ribbon, overview scrollbar,
 * gentle cursor-anchored wheel zoom, drag-to-pan, hover tooltip, and two-level selection.
 * Exposes window.OneraMarkerTimeline = { create, getLabelColor, getStageColor, parseStageCode }. */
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
    var compact = raw.replace(/^sleep\s*stage\s*/i, "").replace(/^stage\s*/i, "").trim();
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
    if (/\brem\b/.test(raw)) return "REM";
    if (/\bwake\b/.test(raw)) return "W";
    if (/\b(n1|s1)\b/.test(raw)) return "N1";
    if (/\b(n2|s2)\b/.test(raw)) return "N2";
    if (/\b(n3|s3|s4|sws)\b/.test(raw)) return "N3";
    return "UNS";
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

  function chooseTimeStep(spanSec) {
    var candidates = [
      1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400
    ];
    for (var i = 0; i < candidates.length; i++) {
      if (spanSec / candidates[i] <= 9.0) return candidates[i];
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

  function formatClockTime(startTimeSec, elapsedSec, includeSeconds) {
    if (startTimeSec == null || !isFinite(startTimeSec)) return "";
    var total = Math.round(startTimeSec + elapsedSec) % 86400;
    if (total < 0) total += 86400;
    var hh = Math.floor(total / 3600);
    var mm = Math.floor((total % 3600) / 60);
    var ss = total % 60;
    var hm = (hh < 10 ? "0" : "") + hh + ":" + (mm < 10 ? "0" : "") + mm;
    if (!includeSeconds) return hm;
    return hm + ":" + (ss < 10 ? "0" : "") + ss;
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
    var showSleepStages = false;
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

    var padL = 22;
    var padR = 22;
    var padT = 8;
    var padB = 38;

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
        } else {
          var s0 = formatWindowEndpoint(viewStart, viewSpan);
          var s1 = formatWindowEndpoint(viewEnd, viewSpan);
          if (startTimeSec != null && isFinite(startTimeSec)) {
            var c0 = formatClockTime(startTimeSec, viewStart, viewSpan < 180);
            var c1 = formatClockTime(startTimeSec, viewEnd, viewSpan < 180);
            windowReadout.textContent = s0 + " – " + s1 + " (" + c0 + " – " + c1 + ")";
          } else {
            windowReadout.textContent = s0 + " – " + s1;
          }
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

      var timeLine = isSampleAxis
        ? ("Sample: #" + Math.round(item.xVal))
        : ("Elapsed: " + formatElapsedFull(item.xVal));
      var clockStr = (!isSampleAxis && startTimeSec != null) ? formatClockTime(startTimeSec, item.xVal, true) : "";
      var clockLine = clockStr ? ("<br>Clock (24h): " + escHtml(clockStr)) : "";
      var durLine = "";
      if (!isSampleAxis && orig.duration_sec != null && orig.duration_sec > 0) {
        durLine = "<br>Duration: " + orig.duration_sec.toFixed(2).replace(/\.?0+$/, "") + "s";
      }

      tip.innerHTML =
        "<div class='tip-title'><span class='tip-swatch' style='background:" + swatchCol + "'></span><span>" + labelHtml + "</span></div>" +
        "<div class='tip-meta'>Type: " + escHtml(orig.type || "Event") + "<br>" + escHtml(timeLine) + clockLine + durLine + "</div>" +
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
      ctx.lineWidth = (isMatched || isHovered) ? 2.2 : 1.35;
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
        ctx.arc(px, pinY, (isMatched || isHovered) ? 4.4 : 3.5, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
        ctx.lineWidth = (item.isRenamed || item.isInstanceEdited || isMatched) ? 1.8 : 1.0;
        ctx.strokeStyle = (item.isRenamed || item.isInstanceEdited || isMatched) ? pal.selRing : pal.pinBorder;
        ctx.stroke();
      }

      ctx.restore();
    }

    function drawNow() {
      if (!canvas || !ctx || !wrap) return;
      var W = wrap.clientWidth || 720;
      var H = wrap.clientHeight || 118;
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
      var axisY = H - padB;            // 80 at 118px height
      var stageRibbonY = axisY - 12;   // 68..77 bottom stage ribbon
      var stemBaseY = axisY - 14;      // 66 uniform base above ribbon zone
      var pinY = 22;                   // Fixed uniform pin center height
      var span = Math.max(1e-6, viewEnd - viewStart);

      function xToPx(xVal) {
        return padL + ((xVal - viewStart) / span) * plotW;
      }

      // Draw vertical gridlines & dual X-axis ticks
      ctx.font = "600 10.3px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";

      var hasClock = !isSampleAxis && startTimeSec != null && isFinite(startTimeSec);
      var step = isSampleAxis ? chooseSampleStep(span) : chooseTimeStep(span);
      var firstTick = Math.ceil(viewStart / step) * step;
      var lastLabelRight = -1e9;

      for (var tv = firstTick; tv <= viewEnd + step * 1e-4; tv += step) {
        var tx = xToPx(tv);
        if (tx < padL - 2 || tx > W - padR + 2) continue;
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

        var lbl1 = isSampleAxis ? ("#" + Math.round(tv)) : formatElapsedTick(tv, span, step);
        var lblW = Math.max(36, ctx.measureText(lbl1).width + 12);
        if (tx - lblW * 0.5 > lastLabelRight) {
          ctx.fillStyle = pal.text;
          ctx.fillText(lbl1, tx, axisY + 5);
          if (hasClock) {
            ctx.fillStyle = pal.subtext;
            ctx.fillText(formatClockTime(startTimeSec, tv, step < 60), tx, axisY + 18);
          }
          lastLabelRight = tx + lblW * 0.5;
        }
      }

      if (isSampleAxis) {
        ctx.fillStyle = pal.subtext;
        ctx.textAlign = "right";
        ctx.fillText("Sample index (sfreq unknown)", W - padR, axisY + 20);
      }

      // Horizontal X-axis baseline
      var axisPy = Math.floor(axisY) + 0.5;
      ctx.strokeStyle = pal.axis;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(padL, axisPy);
      ctx.lineTo(W - padR, axisPy);
      ctx.stroke();

      var hasSelection = Boolean(selectedMarkerId || selectedGroupLabel);

      // Sleep stage bottom ribbon (fixed zone between stemBaseY and axisY — never shifts stems)
      if (showSleepStages) {
        for (var si = 0; si < items.length; si++) {
          var sm = items[si];
          if (!sm.isStage) continue;
          var effDur = sm.durVal > 0 ? sm.durVal : (isSampleAxis ? 500 : 30);
          if (sm.xVal + effDur < viewStart || sm.xVal > viewEnd) continue;
          var sx0 = Math.max(padL, xToPx(sm.xVal));
          var sx1 = Math.min(W - padR, xToPx(sm.xVal + effDur));
          var sw = Math.max(2, sx1 - sx0);
          var scol = sm.isRemoved ? pal.stageMuted : getStageColor(sm.stageCode || sm.effectiveDesc, themeMode);
          var stMatched = isItemHighlighted(sm);
          var stHovered = hoverItem && hoverItem.orig.id === sm.orig.id;
          ctx.save();
          ctx.globalAlpha = sm.isRemoved ? 0.2 : (hasSelection && !stMatched && !stHovered ? 0.25 : 0.78);
          ctx.fillStyle = scol;
          ctx.fillRect(sx0, stageRibbonY, sw, 9);
          if (stMatched || stHovered) {
            ctx.strokeStyle = pal.selRing;
            ctx.lineWidth = 1.4;
            ctx.strokeRect(sx0, stageRibbonY, sw, 9);
          }
          ctx.restore();
          renderedPoints.push({ item: sm, x: (sx0 + sx1) * 0.5, x0: sx0, x1: sx0 + sw, pinY: stageRibbonY + 4.5, isStage: true });
        }
      }

      // Partition visible experimental events: draw unselected first, highlighted/hovered on top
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
      for (var pass = 0; pass < 2; pass++) {
        var checkStage = pass === 1;
        for (var i = renderedPoints.length - 1; i >= 0; i--) {
          var pt = renderedPoints[i];
          if (pt.isStage !== checkStage) continue;
          if (checkStage && pt.x0 != null && pt.x1 != null) {
            if (px >= pt.x0 - 2 && px <= pt.x1 + 2 && Math.abs(pt.pinY - py) <= 9) {
              return pt;
            }
            continue;
          }
          var dx = Math.abs(pt.x - px);
          var dy = Math.abs(pt.pinY - py);
          if (dx <= 10 && dy <= 48 && dx < bestDist) {
            bestDist = dx;
            best = pt;
          }
        }
        if (best) return best;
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
          stageCode: isSt ? parseStageCode(entry.effectiveDesc || orig.description) : ""
        });
      }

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
    parseStageCode: parseStageCode
  };
})(window);
