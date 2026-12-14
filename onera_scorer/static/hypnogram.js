/* Persistent HTML5 Canvas Hypnogram Controller for Onera SleepScorer.
 * Exposes window.OneraHypnogram = { create }.
 * Coordinates: 1-based epoch X where epoch i spans [i + 1, i + 2] (marker at i + 1),
 * stage Y in [-0.65 (UNS), 0 (N3), 1 (N2), 2 (N1), 3 (REM), 4 (W)], confidence scaled to [0, 4],
 * and per-recording/mode zoom state persisted in viewStates. */
(function () {
  "use strict";

  /**
   * Create an interactive HTML5 canvas hypnogram controller.
   * @param {Object} opts - DOM elements, initial `theme`, and `onSelectEpochs` / `onRangeAction` callbacks.
   * @returns {Object} Public API: setSession, updateState, setSelection, previewEpoch, setTheme, resizeAndDraw.
   */
  function createHypnogramController(opts) {
    var canvas = document.getElementById("onera_hypno_canvas");
    var wrap = document.getElementById("onera_hypno_wrap");
    var tip = document.getElementById("onera_hypno_tip");
    var pBtnEl = document.getElementById("onera_hyp_mode_pan");
    var bBtnEl = document.getElementById("onera_hyp_mode_box");
    var rBtnEl = document.getElementById("onera_hyp_reset");
    var cBtnEl = document.getElementById("onera_hyp_tog_conf");
    var eBtnEl = document.getElementById("onera_hyp_tog_ev");
    var lBtnEl = document.getElementById("onera_hyp_tog_lbl");

    var ctx = canvas ? canvas.getContext("2d") : null;
    var viewStates = {};
    var st = null;
    var payload = null;
    var isArt = new Uint8Array(0);
    var kindByEp = {};
    var radByEp = {};

    var padL = 58, padR = 10, padT = 8, padB = 20, maRailH = 9;
    var yMin = -0.45, yMax = 4.50;
    var hoverKind = null, hoverIdx = -1;
    var boxRect = null;
    var isDragging = false, dragKind = null, dragStartPx = null, dragStartX0 = 0, dragStartX1 = 0, dragMoved = false;
    var drawRaf = null, panAnimId = null, panAnimTarget = null;
    var cachedW = 0, cachedH = 0;
    var labelSpriteCache = new Map();
    var labelSpriteMeta = "";
    /** Normalize a theme identifier to "dark", "night", or "light". */
    function normTheme(t) {
      if (t === "night" || t === "dark" || t === "light") return t;
      return t ? "dark" : "light";
    }
    var themeMode = normTheme(opts && opts.theme);
    var cachedTheme = null;
    var wakeHatchCache = {};

    /**
     * Build and cache a seamless 8x8 CSS px diagonal hatch CanvasPattern for wake blocks.
     * @param {CanvasRenderingContext2D} targetCtx
     * @param {string} mode - Theme mode cache key ("dark" | "night" | "light").
     * @param {string} stripeColor - Stroke CSS color for hatch lines.
     * @returns {CanvasPattern|null}
     */
    function getWakeHatchPattern(targetCtx, mode, stripeColor) {
      if (wakeHatchCache[mode]) return wakeHatchCache[mode];
      try {
        var patCanvas = document.createElement("canvas");
        patCanvas.width = 8;
        patCanvas.height = 8;
        var pctx = patCanvas.getContext("2d");
        if (!pctx) return null;
        pctx.strokeStyle = stripeColor;
        pctx.lineWidth = 1;
        // Include corner wrap-around diagonals so adjacent 8x8 tiles join without seams.
        pctx.beginPath();
        pctx.moveTo(0, 8);
        pctx.lineTo(8, 0);
        pctx.moveTo(-4, 4);
        pctx.lineTo(4, -4);
        pctx.moveTo(4, 12);
        pctx.lineTo(12, 4);
        pctx.stroke();
        var pat = targetCtx.createPattern(patCanvas, "repeat");
        wakeHatchCache[mode] = pat;
        return pat;
      } catch (e) {
        return null;
      }
    }
    var lastCursor = "";
    var tipVisible = false, lastTipHtml = "", tipW = 180, tipH = 60, lastTipLeft = null, lastTipTop = null;

    /** Return the full 1-based X-axis domain `{ fullMin, fullMax, fullSpan }` (0.5-epoch padded). */
    function getFullBounds() {
      var fullMin = payload ? payload.fullMin : 0.5;
      var fullMax = payload ? payload.fullMax : 1.5;
      return { fullMin: fullMin, fullMax: fullMax, fullSpan: Math.max(1, fullMax - fullMin) };
    }

    /** Clamp `[a, b]` to valid epoch bounds while enforcing a minimum 10-epoch zoom span. */
    function clampRange(a, b) {
      var fb = getFullBounds();
      var minSpan = Math.min(fb.fullSpan, 10);
      var span = b - a;
      if (!isFinite(span) || span <= 0) span = fb.fullSpan;
      if (span < minSpan) span = minSpan;
      if (span > fb.fullSpan) span = fb.fullSpan;
      if (a < fb.fullMin) { a = fb.fullMin; b = fb.fullMin + span; }
      if (b > fb.fullMax) { b = fb.fullMax; a = fb.fullMax - span; }
      return [Math.max(fb.fullMin, a), Math.min(fb.fullMax, b)];
    }

    /** Cancel any active rAF pan animation and clear its target state. */
    function stopPanAnim() {
      panAnimTarget = null;
      if (panAnimId !== null) {
        cancelAnimationFrame(panAnimId);
        panAnimId = null;
      }
    }

    /** Snap 1 CSS px strokes to half-pixel centers so gridlines and frame borders stay crisp. */
    function snapHalf(v) { return Math.floor(v) + 0.5; }

    /** Re-read cached container width/height in CSS pixels from layout bounds. */
    function refreshMetrics() {
      var w = (wrap && wrap.clientWidth) || (canvas && canvas.clientWidth) || 0;
      var h = (wrap && wrap.clientHeight) || (canvas && canvas.clientHeight) || 0;
      if (w > 0) cachedW = w;
      if (h > 0) cachedH = h;
    }

    /** Compute plot box metrics (`W`, `H`, `plotW`, `plotH`, `stageTop`, `stageH`) in CSS px. */
    function getMetrics() {
      if (cachedW <= 0 || cachedH <= 0) refreshMetrics();
      var W = cachedW || 800;
      var H = cachedH || 280;
      var plotH = Math.max(40, H - padT - padB);
      return {
        W: W,
        H: H,
        plotW: Math.max(40, W - padL - padR),
        plotH: plotH,
        stageTop: padT + maRailH,
        stageH: Math.max(30, plotH - maRailH)
      };
    }

    /** Binary-search the first index in sorted array `arr` with `arr[i] >= target`. */
    function lowerBound(arr, target) {
      var lo = 0, hi = arr.length;
      while (lo < hi) {
        var mid = (lo + hi) >>> 1;
        if (arr[mid] < target) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }

    /** Return an already-cached haloed epoch label sprite without allocating during active pan/drag. */
    function peekLabelSprite(txt, fillCol, dpr, mode) {
      var metaKey = mode + "|" + dpr.toFixed(3);
      if (labelSpriteMeta !== metaKey) return null;
      return labelSpriteCache.get(txt + "|" + fillCol) || null;
    }

    /** Return or render a cached DPR-scaled offscreen canvas sprite for a decluttered epoch label. */
    function getLabelSprite(txt, fillCol, haloCol, dpr, mode) {
      var metaKey = mode + "|" + dpr.toFixed(3);
      if (labelSpriteMeta !== metaKey || labelSpriteCache.size > 400) {
        labelSpriteCache.clear();
        labelSpriteMeta = metaKey;
      }
      var key = txt + "|" + fillCol;
      var existing = labelSpriteCache.get(key);
      if (existing) return existing;
      var spW = Math.ceil(txt.length * 6.4) + 10;
      var spH = 17;
      var scv = document.createElement("canvas");
      scv.width = Math.max(1, Math.round(spW * dpr));
      scv.height = Math.max(1, Math.round(spH * dpr));
      var sctx = scv.getContext("2d");
      if (!sctx) return null;
      sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      sctx.font = "600 9.5px sans-serif";
      sctx.textAlign = "center";
      sctx.textBaseline = "top";
      sctx.lineWidth = 2.6;
      sctx.lineJoin = "round";
      sctx.strokeStyle = haloCol;
      sctx.strokeText(txt, spW * 0.5, 2);
      sctx.fillStyle = fillCol;
      sctx.fillText(txt, spW * 0.5, 2);
      var entry = { cv: scv, w: spW, h: spH };
      labelSpriteCache.set(key, entry);
      return entry;
    }

    /** Convert between 1-based epoch X coordinates, stage Y values, and CSS pixels inside `m`. */
    function xToPx(x, m) { return padL + ((x - st.x0) / (st.x1 - st.x0)) * m.plotW; }
    function pxToX(px, m) { return st.x0 + ((px - padL) / m.plotW) * (st.x1 - st.x0); }
    function yToPx(y, m) { return m.stageTop + m.stageH - ((y - yMin) / (yMax - yMin)) * m.stageH; }
    function pxToY(py, m) { return yMin + ((m.stageTop + m.stageH - py) / m.stageH) * (yMax - yMin); }

    /** Zero-pad integers below 10 and format wall-clock or non-negative elapsed seconds (`HH:MM[:SS]`). */
    function pad2(n) { return n < 10 ? "0" + n : String(n); }
    function fmtClock(totalSec, withSec) {
      var s = Math.round(totalSec);
      var sec = ((s % 86400) + 86400) % 86400;
      var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), sc = sec % 60;
      return withSec ? (pad2(h) + ":" + pad2(m) + ":" + pad2(sc)) : (pad2(h) + ":" + pad2(m));
    }
    function fmtElapsed(totalSec, withSec) {
      var sec = Math.max(0, Math.round(totalSec));
      var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), sc = sec % 60;
      return withSec ? (pad2(h) + ":" + pad2(m) + ":" + pad2(sc)) : (pad2(h) + ":" + pad2(m));
    }

    /** Convert a CSS hex or rgb(a) color string into an rgba() string with `alpha` in [0, 1]. */
    function colorWithAlpha(cssColor, alpha) {
      var s = String(cssColor || "").trim();
      var m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
      if (m) {
        var hex = m[1];
        if (hex.length === 3) {
          hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
        }
        var r = parseInt(hex.slice(0, 2), 16);
        var g = parseInt(hex.slice(2, 4), 16);
        var b = parseInt(hex.slice(4, 6), 16);
        return "rgba(" + r + ", " + g + ", " + b + ", " + alpha + ")";
      }
      var rgbM = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
      if (rgbM) {
        return "rgba(" + rgbM[1] + ", " + rgbM[2] + ", " + rgbM[3] + ", " + alpha + ")";
      }
      return "rgba(0, 0, 0, " + alpha + ")";
    }

    /** Return the cached color palette object for the active `themeMode`. */
    function getHypTheme() {
      var mode = themeMode;
      if (cachedTheme && cachedTheme._mode === mode) return cachedTheme;
      if (mode === "dark") {
        cachedTheme = {
          _mode: "dark",
          bg: "#000000", grid: "#16181d", frame: "#1f2228",
          text: "#9da4b0", tickStroke: "#2b303a",
          stageLine: "#6a8eb3", s2Ghost: "rgba(132,139,150,0.65)", art: "#ad6168", artStroke: "#000000", ma: "#38b2a6",
          conf: "rgba(156,164,176,0.28)",
          wake: "rgba(148, 163, 184, 0.06)", wakeStripe: "rgba(148, 163, 184, 0.09)", wakeEdge: "rgba(148, 163, 184, 0.18)",
          evOtherLine: "rgba(106,142,179,0.26)", evLightsLine: "rgba(85,143,110,0.30)",
          evOther: "#6a8eb3", evLights: "#558f6e",
          selDot: "#d8dee9", selRing: "#d8dee9", selSep: "#000000", selHalo: "rgba(216, 222, 233, 0.16)", hoverHalo: "rgba(216, 222, 233, 0.36)",
          boxFill: "rgba(106,142,179,0.16)", boxStroke: "#6a8eb3",
          lblHalo: "rgba(0,0,0,0.92)", lblArt: "#ad6168", lblEdit: "#6a8eb3", lblFlag: "#ad6168",
          dots: { art: "#ad6168", sel: "#d8dee9", edit: "#6a8eb3", flag: "#ad6168", imp: "#6a8eb3", wake: "#94a3b8", uns: "#5a606b", norm: "#6a8eb3" }
        };
      } else if (mode === "night") {
        cachedTheme = {
          _mode: "night",
          bg: "#0a0f17", grid: "rgba(136, 172, 218, 0.10)", frame: "#222e42",
          text: "#a3b0c2", tickStroke: "rgba(148, 168, 196, 0.30)",
          stageLine: "#9db9d9", s2Ghost: "rgba(163, 176, 194, 0.72)", art: "#e06370", artStroke: "#0a0f17", ma: "#38b2a6",
          conf: "rgba(163, 176, 194, 0.30)",
          wake: "rgba(148, 168, 196, 0.07)", wakeStripe: "rgba(148, 168, 196, 0.11)", wakeEdge: "rgba(148, 168, 196, 0.22)",
          evOtherLine: "rgba(110, 164, 222, 0.32)", evLightsLine: "rgba(104, 176, 140, 0.36)",
          evOther: "#6ea4de", evLights: "#68b08c",
          selDot: "#e2e8f0", selRing: "#e2e8f0", selSep: "#0a0f17", selHalo: "rgba(226, 232, 240, 0.16)", hoverHalo: "rgba(226, 232, 240, 0.42)",
          boxFill: "rgba(110, 164, 222, 0.16)", boxStroke: "#6ea4de",
          lblHalo: "rgba(10, 15, 23, 0.92)", lblArt: "#e06370", lblEdit: "#6ea4de", lblFlag: "#e06370",
          dots: { art: "#e06370", sel: "#e2e8f0", edit: "#6ea4de", flag: "#e06370", imp: "#6ea4de", wake: "#94a3b8", uns: "#758398", norm: "#9db9d9" }
        };
      } else {
        cachedTheme = {
          _mode: "light",
          bg: "#ffffff", grid: "rgba(94,103,117,0.16)", frame: "rgba(94,103,117,0.32)",
          text: "#2c3440", tickStroke: "rgba(94,103,117,0.38)",
          stageLine: "#36516d", s2Ghost: "rgba(94,103,117,0.65)", art: "#dc3c48", artStroke: "#ffffff", ma: "#0f766e",
          conf: "rgba(94,103,117,0.34)",
          wake: "rgba(100, 116, 139, 0.08)", wakeStripe: "rgba(100, 116, 139, 0.11)", wakeEdge: "rgba(100, 116, 139, 0.22)",
          evOtherLine: "rgba(43, 120, 197, 0.28)", evLightsLine: "rgba(61, 153, 100, 0.34)",
          evOther: "#2b78c5", evLights: "#3d9964",
          selDot: "#1e293b", selRing: "#1e293b", selSep: "#ffffff", selHalo: "rgba(30, 41, 59, 0.14)", hoverHalo: "rgba(30, 41, 59, 0.24)",
          boxFill: "rgba(43, 120, 197, 0.14)", boxStroke: "#2b78c5",
          lblHalo: "rgba(255,255,255,0.92)", lblArt: "#dc3c48", lblEdit: "#2b78c5", lblFlag: "#dc3c48",
          dots: { art: "#dc3c48", sel: "#1e293b", edit: "#2b78c5", flag: "#dc3c48", imp: "#2b78c5", wake: "#64748b", uns: "#9aa0aa", norm: "#36516d" }
        };
      }
      cachedTheme.edgeFade0 = colorWithAlpha(cachedTheme.bg, 0.92);
      cachedTheme.edgeFadeMid = colorWithAlpha(cachedTheme.bg, 0.42);
      cachedTheme.edgeFade1 = colorWithAlpha(cachedTheme.bg, 0);
      return cachedTheme;
    }

    /** Update canvas CSS cursor only when it changes to avoid redundant style writes. */
    function setCanvasCursor(c) {
      if (canvas && c !== lastCursor) { lastCursor = c; canvas.style.cursor = c; }
    }

    /** Derive and apply the canvas cursor from drag, hover, tool mode, and `shiftHeld`. */
    function syncCanvasCursor(shiftHeld) {
      if (!st) return;
      if (isDragging) {
        setCanvasCursor(dragKind === "box" ? "crosshair" : "grabbing");
      } else if (hoverKind === "epoch" || hoverKind === "event") {
        setCanvasCursor("pointer");
      } else {
        setCanvasCursor((st.dragMode === "select" || shiftHeld) ? "crosshair" : "grab");
      }
    }

    /** Sync toolbar toggle button states and canvas cursor with `st`. */
    function updateButtonsUI() {
      if (!st) return;
      if (pBtnEl) pBtnEl.classList.toggle("is-active", st.dragMode === "pan");
      if (bBtnEl) bBtnEl.classList.toggle("is-active", st.dragMode === "select");
      if (cBtnEl) cBtnEl.classList.toggle("is-active", !!st.showConf);
      if (eBtnEl) eBtnEl.classList.toggle("is-active", !!st.showEvents);
      if (lBtnEl) lBtnEl.classList.toggle("is-active", !!st.showLabels);
      syncCanvasCursor(false);
    }

    /** Hide the floating hover tooltip when visible. */
    function hideTip() {
      if (tip && tipVisible) { tip.style.display = "none"; tipVisible = false; }
    }

    /** Clear stale epoch hover halo/tooltip if the hovered epoch is no longer visible or selected. */
    function clearStaleEpochHover() {
      if (hoverKind === "epoch" && kindByEp[hoverIdx] === undefined && (!st || !st.selSet || !st.selSet.has(hoverIdx))) {
        hoverKind = null;
        hoverIdx = -1;
        hideTip();
      }
    }

    /** Measure and position the floating HTML tooltip at `(cx, cy)` inside plot bounds `m`. */
    function showTip(htmlStr, cx, cy, m) {
      if (!tip) return;
      // Measure off-screen at (0,0) while hidden so container-edge text wrapping does not skew box dimensions.
      var needMeasure = !tipVisible || htmlStr !== lastTipHtml;
      if (needMeasure) {
        tip.style.visibility = "hidden";
        if (tip.style.left !== "0px") { tip.style.left = "0px"; lastTipLeft = 0; }
        if (tip.style.top !== "0px") { tip.style.top = "0px"; lastTipTop = 0; }
        if (htmlStr !== lastTipHtml) { tip.innerHTML = htmlStr; lastTipHtml = htmlStr; }
        if (!tipVisible) { tip.style.display = "block"; tipVisible = true; }
        tipW = tip.offsetWidth || 180;
        tipH = tip.offsetHeight || 60;
      }
      var pad = 6;
      var left = cx + 12, top = cy + 12;
      if (left + tipW > m.W - pad) left = cx - tipW - 12;
      if (top + (tipH || 60) > m.H - pad) top = cy - (tipH || 60) - 10;
      left = Math.round(Math.max(pad, Math.min(Math.max(pad, m.W - tipW - pad), left)));
      top = Math.round(Math.max(pad, Math.min(Math.max(pad, m.H - (tipH || 60) - pad), top)));
      if (left !== lastTipLeft) { tip.style.left = left + "px"; lastTipLeft = left; }
      if (top !== lastTipTop) { tip.style.top = top + "px"; lastTipTop = top; }
      if (needMeasure) tip.style.visibility = "visible";
    }

    /** Render grid, wake blocks, events, stage traces, ART/MA overlays, selection rings, labels, and axis ticks. */
    function draw() {
      if (!canvas || !ctx || !payload || !st) return false;
      var m = getMetrics();
      if (m.W <= 0 || m.H <= 0) return false;
      var th = getHypTheme();
      // Cap backing-store scale at 4x DPR to bound GPU memory on zoomed displays.
      var dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 4));
      var bw = Math.round(m.W * dpr), bh = Math.round(m.H * dpr);
      if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, m.W, m.H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, m.W, m.H);

      var plotW = m.plotW, plotH = m.plotH, stageTop = m.stageTop, stageH = m.stageH;
      var xSpan = st.x1 - st.x0;
      var xScale = plotW / xSpan;
      var yScale = stageH / (yMax - yMin);
      var toX = function (xv) { return padL + (xv - st.x0) * xScale; };
      var toY = function (yv) { return stageTop + stageH - (yv - yMin) * yScale; };

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      // Wake override shaded intervals (cool neutral slate + 45 deg diagonal hatching)
      var wake = payload.wake || [];
      if (wake.length) {
        var hatchPat = getWakeHatchPattern(ctx, th._mode, th.wakeStripe);
        for (var wi = 0; wi < wake.length; wi++) {
          var wx0 = wake[wi][0], wx1 = wake[wi][1];
          if (wx1 < st.x0 || wx0 > st.x1) continue;
          var px0 = toX(wx0), px1 = toX(wx1), pw = Math.max(1, px1 - px0);
          ctx.fillStyle = th.wake;
          ctx.fillRect(px0, stageTop, pw, stageH);
          if (hatchPat) {
            ctx.fillStyle = hatchPat;
            ctx.fillRect(px0, stageTop, pw, stageH);
          }
          if (th.wakeEdge && pw >= 3) {
            ctx.strokeStyle = th.wakeEdge;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(snapHalf(px0), stageTop);
            ctx.lineTo(snapHalf(px0), stageTop + stageH);
            ctx.moveTo(snapHalf(px0 + pw), stageTop);
            ctx.lineTo(snapHalf(px0 + pw), stageTop + stageH);
            ctx.stroke();
          }
        }
      }

      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      for (var yi = 0; yi < payload.yTicks.length; yi++) {
        var gridY = snapHalf(toY(payload.yTicks[yi]));
        ctx.moveTo(padL, gridY);
        ctx.lineTo(padL + plotW, gridY);
      }
      ctx.stroke();

      // Dedicated top +MA tick rail so full-night arousal clustering is visible at a glance
      var maIdx = payload.maIdx || [];
      if (maIdx.length) {
        ctx.strokeStyle = th.ma;
        ctx.lineWidth = 1.6;
        ctx.lineCap = "butt";
        ctx.beginPath();
        var maStart = lowerBound(maIdx, Math.floor(st.x0) - 2);
        for (var mai = maStart; mai < maIdx.length; mai++) {
          var maOrig = maIdx[mai], maEp1 = maOrig + 1;
          if (maEp1 > st.x1 + 1) break;
          if (maEp1 < st.x0 - 1) continue;
          var mtx = snapHalf(toX(maEp1));
          ctx.moveTo(mtx, padT + 1);
          ctx.lineTo(mtx, padT + 8);
        }
        ctx.stroke();
      }

      if (st.showEvents && payload.lEv.length) {
        ctx.lineWidth = 1.0;
        ctx.beginPath();
        var hasOther = false;
        for (var li = 0; li < payload.lEv.length; li++) {
          var evL = payload.lEv[li], ex = evL[0];
          if (ex < st.x0 || ex > st.x1 || evL[1]) continue;
          var epx = toX(ex);
          ctx.moveTo(epx, stageTop);
          ctx.lineTo(epx, stageTop + stageH);
          hasOther = true;
        }
        if (hasOther) { ctx.strokeStyle = th.evOtherLine; ctx.stroke(); }
        ctx.beginPath();
        var hasLights = false;
        for (var lj = 0; lj < payload.lEv.length; lj++) {
          var evL2 = payload.lEv[lj], ex2 = evL2[0];
          if (ex2 < st.x0 || ex2 > st.x1 || !evL2[1]) continue;
          var epx2 = toX(ex2);
          ctx.moveTo(epx2, stageTop);
          ctx.lineTo(epx2, stageTop + stageH);
          hasLights = true;
        }
        if (hasLights) { ctx.strokeStyle = th.evLightsLine; ctx.stroke(); }
      }

      // Optional Confidence (%) curve when YASA probabilities are available (Auto / Consensus+YASA)
      if (!payload.isManual && st.showConf && payload.conf.length) {
        var c0 = Math.max(0, Math.floor(st.x0) - 2);
        var c1 = Math.min(payload.nEp - 1, Math.ceil(st.x1) + 1);
        if (c1 >= c0) {
          ctx.strokeStyle = th.conf;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(toX(c0 + 1), toY(payload.conf[c0]));
          for (var ci = c0 + 1; ci <= c1; ci++) {
            ctx.lineTo(toX(ci + 1), toY(payload.conf[ci]));
          }
          ctx.stroke();
        }
      }

      // Step hypnogram polyline: Manual UNS (< -0.5) breaks the run; ART lifts the primary stroke and bridges in coral.
      var sY = payload.stageY;
      var sStart = Math.max(0, Math.floor(st.x0) - 2);
      var sEnd = Math.min(payload.nEp - 1, Math.ceil(st.x1) + 1);
      if (sEnd >= sStart) {
        ctx.strokeStyle = th.stageLine;
        ctx.lineWidth = 2.2;
        ctx.lineCap = "butt";
        ctx.lineJoin = "miter";
        ctx.beginPath();
        var inRun = false, needMove = true, prevYVal = 0;
        for (var si = sStart; si <= sEnd; si++) {
          var sv = sY[si];
          if (sv < -0.5) {
            inRun = false; needMove = true;
          } else if (isArt[si]) {
            prevYVal = sv; inRun = true; needMove = true;
          } else {
            var xL = toX(si + 1), xR = toX(si + 2), sy = toY(sv);
            if (!inRun) {
              ctx.moveTo(xL, sy);
              inRun = true; needMove = false;
            } else {
              if (needMove) { ctx.moveTo(xL, toY(prevYVal)); needMove = false; }
              if (sv !== prevYVal) ctx.lineTo(xL, sy);
            }
            ctx.lineTo(xR, sy);
            prevYVal = sv;
          }
        }
        ctx.stroke();

        ctx.strokeStyle = th.art;
        ctx.lineWidth = 3.0;
        ctx.lineCap = "butt";
        ctx.beginPath();
        var hasArtSeg = false, siA = sStart;
        while (siA <= sEnd) {
          if (!isArt[siA]) { siA++; continue; }
          var rStart = siA, ay = toY(sY[siA]);
          while (siA + 1 <= sEnd && isArt[siA + 1] && sY[siA + 1] === sY[rStart]) siA++;
          var ax0 = toX(rStart + 1), ax1 = toX(siA + 2);
          // Ensure single-epoch ART spans stay visible even at full-night zoom.
          if ((ax1 - ax0) < 2.5) { var amid = 0.5 * (ax0 + ax1); ax0 = amid - 1.25; ax1 = amid + 1.25; }
          ctx.moveTo(ax0, ay);
          ctx.lineTo(ax1, ay);
          hasArtSeg = true;
          siA++;
        }
        if (hasArtSeg) ctx.stroke();

        // Subtle dashed ghost line for Scorer 2 differing segments in Two-Scorer Consensus Mode
        if (payload.s2StageY && payload.s2DiffMask) {
          var s2Y = payload.s2StageY;
          var s2Mask = payload.s2DiffMask;
          ctx.save();
          ctx.strokeStyle = th.s2Ghost;
          ctx.lineWidth = 1.65;
          ctx.lineCap = "butt";
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          var hasGhost = false;
          // Scorer 2 dashed ghost drops vertically from/back to the primary trace at disagreement edges.
          for (var gi = sStart; gi <= sEnd; gi++) {
            if (!s2Mask[gi] || s2Y[gi] < -0.2) continue;
            var gxL = toX(gi + 1), gxR = toX(gi + 2), gy = toY(s2Y[gi]);
            if (gi > 0 && s2Mask[gi - 1] && s2Y[gi - 1] >= -0.2) {
              if (s2Y[gi] !== s2Y[gi - 1]) ctx.lineTo(gxL, gy);
            } else {
              var gPrevY = toY(sY[gi]);
              ctx.moveTo(gxL, gPrevY);
              ctx.lineTo(gxL, gy);
            }
            ctx.lineTo(gxR, gy);
            if (gi + 1 >= payload.nEp || !s2Mask[gi + 1] || s2Y[gi + 1] < -0.2) {
              ctx.lineTo(gxR, toY(sY[gi]));
            }
            hasGhost = true;
          }
          if (hasGhost) ctx.stroke();
          ctx.restore();
        }
      }

      // Interactive epoch dots batched by theme-aware pastel color (ART as coral squares; moveTo before arc avoids chords)
      var visIdx = payload.visIdx, visKind = payload.visKind || [], visR = payload.visR;
      var colGroups = {}, artDots = [];
      var visStart = lowerBound(visIdx, Math.floor(st.x0) - 2);
      for (var vi = visStart; vi < visIdx.length; vi++) {
        var ep1 = visIdx[vi] + 1;
        if (ep1 > st.x1 + 1) break;
        if (ep1 < st.x0 - 1) continue;
        var origIdx = visIdx[vi];
        if (isArt[origIdx]) {
          artDots.push(toX(ep1), toY(sY[origIdx]), st.selSet.has(origIdx) ? 4.8 : 4.0);
          continue;
        }
        if (st.selSet.has(origIdx)) continue;
        var vk = visKind[vi] || "norm";
        // ma_only markers are drawn exclusively as "+MA" carets/rail ticks, not stage dots.
        if (vk === "ma_only") continue;
        var col = th.dots[vk] || th.dots.norm;
        var rad = visR[vi];
        var grp = colGroups[col];
        if (!grp) { grp = []; colGroups[col] = grp; }
        grp.push(toX(ep1), toY(sY[origIdx]), rad);
      }
      var colKeys = Object.keys(colGroups);
      for (var cki = 0; cki < colKeys.length; cki++) {
        var ck = colKeys[cki], arr = colGroups[ck];
        ctx.fillStyle = ck;
        ctx.beginPath();
        for (var ai = 0; ai < arr.length; ai += 3) {
          var dx = arr[ai], dy = arr[ai + 1], dr = arr[ai + 2];
          ctx.moveTo(dx + dr, dy);
          ctx.arc(dx, dy, dr, 0, Math.PI * 2);
        }
        ctx.fill();
      }
      if (artDots.length) {
        ctx.fillStyle = th.art;
        ctx.strokeStyle = th.artStroke;
        ctx.lineWidth = 1.1;
        for (var adi = 0; adi < artDots.length; adi += 3) {
          var ax = artDots[adi], ay2 = artDots[adi + 1], hs = artDots[adi + 2];
          ctx.fillRect(ax - hs, ay2 - hs, hs * 2, hs * 2);
          ctx.strokeRect(ax - hs, ay2 - hs, hs * 2, hs * 2);
        }
      }

      if (hoverKind === "epoch" && hoverIdx >= 0 && hoverIdx < payload.nEp && (kindByEp[hoverIdx] !== undefined || st.selSet.has(hoverIdx))) {
        var hOrig = hoverIdx;
        var hx = toX(hOrig + 1), hy = toY(sY[hOrig]);
        var hRad = st.selSet.has(hOrig) ? 5.0 : (radByEp[hOrig] || 3.5);
        ctx.strokeStyle = th.hoverHalo;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(hx, hy, hRad + 2.5, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Selected epoch highlight dots and 4-layer focus rings (inner dot, outer halo r=9.5, separator r=5.8, ring r=7.2)
      if (st.selSet.size > 0) {
        var selGroups = {};
        st.selSet.forEach(function (selI) {
          if (isArt[selI]) return;
          var sx1 = selI + 1;
          if (sx1 < st.x0 - 2 || sx1 > st.x1 + 2) return;
          var sk = kindByEp[selI];
          var sCol = (sk === "flag") ? th.dots.flag : ((sk === "edit") ? th.dots.edit : th.selDot);
          var sg = selGroups[sCol];
          if (!sg) { sg = []; selGroups[sCol] = sg; }
          sg.push(toX(sx1), toY(sY[selI]));
        });
        var sgKeys = Object.keys(selGroups);
        for (var sgi = 0; sgi < sgKeys.length; sgi++) {
          var sgk = sgKeys[sgi], sArr = selGroups[sgk];
          ctx.fillStyle = sgk;
          ctx.beginPath();
          for (var sri = 0; sri < sArr.length; sri += 2) {
            var srx = sArr[sri], sry = sArr[sri + 1];
            ctx.moveTo(srx + 4.8, sry);
            ctx.arc(srx, sry, 4.8, 0, Math.PI * 2);
          }
          ctx.fill();
        }
        if (th.selHalo) {
          ctx.fillStyle = th.selHalo;
          ctx.beginPath();
          st.selSet.forEach(function (selI) {
            var sx1 = selI + 1;
            if (sx1 < st.x0 - 2 || sx1 > st.x1 + 2) return;
            var rx = toX(sx1), ry = toY(sY[selI]);
            ctx.moveTo(rx + 9.5, ry);
            ctx.arc(rx, ry, 9.5, 0, Math.PI * 2);
          });
          ctx.fill();
        }
        if (th.selSep) {
          ctx.strokeStyle = th.selSep;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          st.selSet.forEach(function (selI) {
            var sx1 = selI + 1;
            if (sx1 < st.x0 - 2 || sx1 > st.x1 + 2) return;
            var rx = toX(sx1), ry = toY(sY[selI]);
            ctx.moveTo(rx + 5.8, ry);
            ctx.arc(rx, ry, 5.8, 0, Math.PI * 2);
          });
          ctx.stroke();
        }
        ctx.strokeStyle = th.selRing;
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        st.selSet.forEach(function (selI) {
          var sx1 = selI + 1;
          if (sx1 < st.x0 - 2 || sx1 > st.x1 + 2) return;
          var rx = toX(sx1), ry = toY(sY[selI]);
          ctx.moveTo(rx + 7.2, ry);
          ctx.arc(rx, ry, 7.2, 0, Math.PI * 2);
        });
        ctx.stroke();
      }

      // Stage-line +MA carets (upward triangles offset cleanly above dots & selection ring)
      if (maIdx.length) {
        var maCaretStart = lowerBound(maIdx, Math.floor(st.x0) - 2);
        ctx.strokeStyle = th.artStroke;
        ctx.fillStyle = th.ma;
        ctx.lineWidth = 1.8;
        ctx.lineJoin = "round";
        for (var mci = maCaretStart; mci < maIdx.length; mci++) {
          var mcOrig = maIdx[mci], mcEp1 = mcOrig + 1;
          if (mcEp1 > st.x1 + 1) break;
          if (mcEp1 < st.x0 - 1) continue;
          var mx = toX(mcEp1), my = toY(sY[mcOrig]);
          var isSelMa = st.selSet.has(mcOrig);
          var baseY = my - (isSelMa ? 10.2 : 7.5);
          if (baseY < stageTop + 5.5) baseY = stageTop + 5.5;
          ctx.beginPath();
          ctx.moveTo(mx, baseY - 5.0);
          ctx.lineTo(mx + 3.5, baseY);
          ctx.lineTo(mx - 3.5, baseY);
          ctx.closePath();
          ctx.stroke();
          ctx.fill();
        }
      }

      // Dynamically decluttered Epoch # labels in Auto & Consensus modes (cached haloed sprites)
      if (!payload.isManual && st.showLabels && payload.lblIdx.length) {
        var lIdx = payload.lblIdx, lEd = payload.lblEd;
        // Track last drawn X per quantized stage row so stacked stages do not suppress neighboring rows.
        var lastXByRow = {};
        var isMoving = (panAnimId !== null || isDragging);
        var directCtxReady = false;
        var lblStart = lowerBound(lIdx, Math.floor(st.x0) - 2);
        for (var bi = lblStart; bi < lIdx.length; bi++) {
          var lOrig = lIdx[bi], epN = lOrig + 1;
          if (epN > st.x1 + 1) break;
          if (epN < st.x0 - 1) continue;
          var lx = toX(epN), lyVal = sY[lOrig], ly = toY(lyVal) + 7.5;
          var rowKey = lyVal.toFixed(2);
          var prevPx = (rowKey in lastXByRow) ? lastXByRow[rowKey] : -1e9;
          var txt = String(epN);
          var tw = txt.length * 5.8;
          var minGap = Math.max(28, tw + 10);
          if ((lx - prevPx) < minGap) continue;
          lastXByRow[rowKey] = lx;
          var lblCol = (lEd[bi] === 2) ? th.lblArt : (lEd[bi] ? th.lblEdit : th.lblFlag);
          // Avoid offscreen sprite allocation during pan/drag; fall back to direct strokeText+fillText on cache miss.
          var sp = isMoving ? peekLabelSprite(txt, lblCol, dpr, th._mode) : getLabelSprite(txt, lblCol, th.lblHalo, dpr, th._mode);
          if (sp) {
            ctx.drawImage(sp.cv, lx - sp.w * 0.5, ly - 2, sp.w, sp.h);
          } else if (isMoving) {
            if (!directCtxReady) {
              ctx.font = "600 9.5px sans-serif";
              ctx.textAlign = "center";
              ctx.textBaseline = "top";
              ctx.lineWidth = 2.6;
              ctx.lineJoin = "round";
              ctx.strokeStyle = th.lblHalo;
              directCtxReady = true;
            }
            ctx.strokeText(txt, lx, ly);
            ctx.fillStyle = lblCol;
            ctx.fillText(txt, lx, ly);
          }
        }
      }

      // Top-border Event Marker diamonds
      if (st.showEvents && payload.mEv.length) {
        var evTopY = Math.max(stageTop + 4, toY(4.35));
        for (var mi = 0; mi < payload.mEv.length; mi++) {
          var mev = payload.mEv[mi], mxv = mev[0];
          if (mxv < st.x0 - 1 || mxv > st.x1 + 1) continue;
          var mpx = toX(mxv);
          var dRad = (hoverKind === "event" && hoverIdx === mi) ? 5.8 : 4.2;
          ctx.beginPath();
          ctx.moveTo(mpx, evTopY - dRad);
          ctx.lineTo(mpx + dRad, evTopY);
          ctx.lineTo(mpx, evTopY + dRad);
          ctx.lineTo(mpx - dRad, evTopY);
          ctx.closePath();
          ctx.fillStyle = mev[1] ? th.evLights : th.evOther;
          ctx.fill();
          ctx.strokeStyle = th.artStroke;
          ctx.lineWidth = 0.9;
          ctx.stroke();
        }
      }

      // Zoomed continuation edge fades along inner left/right plot edges when unseen epochs extend off-screen
      var fbFade = getFullBounds();
      var isZoomed = xSpan < fbFade.fullSpan - 1e-3;
      var hasLeftMore = isZoomed && st.x0 > 1.0 + 1e-3;
      var hasRightMore = isZoomed && st.x1 < (payload.nEp + 1.0) - 1e-3;
      if (hasLeftMore || hasRightMore) {
        var fadeW = Math.min(34, plotW * 0.14);
        if (fadeW > 1) {
          if (hasLeftMore) {
            var lgL = ctx.createLinearGradient(padL, 0, padL + fadeW, 0);
            lgL.addColorStop(0, th.edgeFade0);
            lgL.addColorStop(0.45, th.edgeFadeMid);
            lgL.addColorStop(1, th.edgeFade1);
            ctx.fillStyle = lgL;
            ctx.fillRect(padL, padT, fadeW, plotH);
          }
          if (hasRightMore) {
            var rxEdge = padL + plotW;
            var lgR = ctx.createLinearGradient(rxEdge, 0, rxEdge - fadeW, 0);
            lgR.addColorStop(0, th.edgeFade0);
            lgR.addColorStop(0.45, th.edgeFadeMid);
            lgR.addColorStop(1, th.edgeFade1);
            ctx.fillStyle = lgR;
            ctx.fillRect(rxEdge - fadeW, padT, fadeW, plotH);
          }
        }
      }

      if (boxRect) {
        var bx = Math.min(boxRect.x0, boxRect.x1), by = Math.min(boxRect.y0, boxRect.y1);
        var bw2 = Math.abs(boxRect.x1 - boxRect.x0), bh2 = Math.abs(boxRect.y1 - boxRect.y0);
        ctx.fillStyle = th.boxFill;
        ctx.fillRect(bx, by, bw2, bh2);
        ctx.save();
        ctx.strokeStyle = th.boxStroke;
        ctx.lineWidth = 1.4;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(bx, by, bw2, bh2);
        ctx.restore();
      }

      ctx.restore();

      var fX0 = snapHalf(padL), fY0 = snapHalf(padT), fX1 = snapHalf(padL + plotW), fY1 = snapHalf(padT + plotH);
      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.moveTo(fX0, fY0);
      ctx.lineTo(fX0, fY1);
      ctx.lineTo(fX1, fY1);
      ctx.stroke();

      ctx.fillStyle = th.text;
      ctx.font = "600 10.5px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var yi2 = 0; yi2 < payload.yTicks.length; yi2++) {
        ctx.fillText(payload.yLabels[yi2], padL - 6, toY(payload.yTicks[yi2]));
      }

      // Dynamic zoom-adaptive clock/elapsed X-axis ticks
      var stepCands = [30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400];
      var visSec = xSpan * 30.0;
      var maxTicks = Math.max(4, Math.floor(plotW / 76));
      var stepSec = stepCands[stepCands.length - 1];
      for (var sci = 0; sci < stepCands.length; sci++) {
        if ((visSec / stepCands[sci]) <= maxTicks) { stepSec = stepCands[sci]; break; }
      }
      var withSec = stepSec < 60;
      var hasClock = (payload.measStartSec !== null && payload.measStartSec !== undefined);
      var tStartSec = (st.x0 - 1.0) * 30.0;
      var lastTickRight = -1e9;
      ctx.font = "10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = th.text;
      ctx.strokeStyle = th.tickStroke;
      ctx.lineWidth = 1.0;

      var drawTick = function (xVal, lblStr) {
        if (xVal < st.x0 - 1e-6 || xVal > st.x1 + 1e-6) return;
        var tx = snapHalf(toX(xVal));
        if (tx < padL - 2 || tx > padL + plotW + 2) return;
        ctx.beginPath();
        ctx.moveTo(tx, padT + plotH);
        ctx.lineTo(tx, padT + plotH + 3);
        ctx.stroke();
        var lw = lblStr.length * 6.2;
        if ((tx - lw * 0.5) < (lastTickRight + 10)) return;
        if ((tx - lw * 0.5) < 4 || (tx + lw * 0.5) > (m.W - 4)) return;
        lastTickRight = tx + lw * 0.5;
        ctx.fillText(lblStr, tx, padT + plotH + 5);
      };

      if (hasClock) {
        var absStart = payload.measStartSec + tStartSec;
        var k0 = Math.ceil((absStart - 1e-6) / stepSec);
        for (var k = k0; k < k0 + maxTicks + 4; k++) {
          var absS = k * stepSec;
          var xV = 1.0 + (absS - payload.measStartSec) / 30.0;
          if (xV > st.x1 + 1e-6) break;
          drawTick(xV, fmtClock(absS, withSec));
        }
      } else {
        var relStart = Math.max(0, tStartSec);
        var k0e = Math.ceil((relStart - 1e-6) / stepSec);
        for (var ke = k0e; ke < k0e + maxTicks + 4; ke++) {
          var relS = ke * stepSec;
          var xVe = 1.0 + relS / 30.0;
          if (xVe > st.x1 + 1e-6) break;
          drawTick(xVe, fmtElapsed(relS, withSec));
        }
      }
      return true;
    }

    /** Coalesce redraws onto the next rAF unless a pan animation is already driving frames. */
    function scheduleDraw() {
      if (drawRaf !== null || panAnimId !== null || !payload) return;
      drawRaf = requestAnimationFrame(function () {
        drawRaf = null;
        draw();
      });
    }

    /** Hit-test plot pointer coordinates `(cx, cy)` against events (12 px) then visible/selected epochs (14 px). */
    function hitTest(cx, cy, m) {
      if (!payload || !st) return { kind: null, idx: -1, visPos: -1 };
      if (cx < padL - 8 || cx > padL + m.plotW + 8 || cy < padT - 8 || cy > padT + m.plotH + 8) {
        return { kind: null, idx: -1, visPos: -1 };
      }
      if (st.showEvents && payload.mEv.length) {
        var evTopY = Math.max(m.stageTop + 4, yToPx(4.35, m));
        if (Math.abs(cy - evTopY) <= 12) {
          var bestEv = -1, bestEvD = 12;
          for (var mi = 0; mi < payload.mEv.length; mi++) {
            var mxv = payload.mEv[mi][0];
            if (mxv < st.x0 - 1 || mxv > st.x1 + 1) continue;
            var d = Math.hypot(cx - xToPx(mxv, m), cy - evTopY);
            if (d < bestEvD) { bestEvD = d; bestEv = mi; }
          }
          if (bestEv >= 0) return { kind: "event", idx: bestEv, visPos: -1 };
        }
      }
      var bestOrig = -1, bestVisPos = -1, bestEpD = 14;
      var visIdx = payload.visIdx, sY = payload.stageY;
      var hitStart = lowerBound(visIdx, Math.floor(st.x0) - 2);
      for (var vi = hitStart; vi < visIdx.length; vi++) {
        var origIdx = visIdx[vi], ep1 = origIdx + 1;
        if (ep1 > st.x1 + 1) break;
        if (ep1 < st.x0 - 1) continue;
        var d2 = Math.hypot(cx - xToPx(ep1, m), cy - yToPx(sY[origIdx], m));
        if (d2 < bestEpD) { bestEpD = d2; bestOrig = origIdx; bestVisPos = vi; }
      }
      st.selSet.forEach(function (selI) {
        if (selI < 0 || selI >= payload.nEp) return;
        var ep1s = selI + 1;
        if (ep1s < st.x0 - 1 || ep1s > st.x1 + 1) return;
        var ds = Math.hypot(cx - xToPx(ep1s, m), cy - yToPx(sY[selI], m));
        if (ds < bestEpD) { bestEpD = ds; bestOrig = selI; bestVisPos = -1; }
      });
      if (bestOrig >= 0) return { kind: "epoch", idx: bestOrig, visPos: bestVisPos };
      return { kind: null, idx: -1, visPos: -1 };
    }

    /** Convert a pointer event's client coordinates to canvas-local CSS pixels. */
    function localXY(e) {
      var rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    /**
     * Smoothly pan the zoomed hypnogram viewport to center 0-based `activeEp` if outside an 8% margin.
     * @returns {boolean} True when a pan animation is active/started.
     */
    function animateEnsureVisible(activeEp) {
      if (!payload || !st) return false;
      var fb = getFullBounds();
      var curSpan = st.x1 - st.x0;
      if (curSpan >= fb.fullSpan - 1e-6) return false;
      var pad = curSpan * 0.08;
      var tx = activeEp + 1;
      if (panAnimId !== null && panAnimTarget && tx >= (panAnimTarget.x0 + pad) && tx <= (panAnimTarget.x1 - pad)) {
        return true;
      }
      if (tx >= (st.x0 + pad) && tx <= (st.x1 - pad)) return false;
      var tgt = clampRange(tx - curSpan * 0.5, tx + curSpan * 0.5);
      var sX0 = st.x0, sX1 = st.x1, eX0 = tgt[0], eX1 = tgt[1];
      if (Math.abs(eX0 - sX0) <= 1e-3 && Math.abs(eX1 - sX1) <= 1e-3) return false;
      if (drawRaf !== null) {
        cancelAnimationFrame(drawRaf);
        drawRaf = null;
      }
      var dist = Math.abs(eX0 - sX0);
      var screens = dist / Math.max(1, curSpan);
      var isDistant = screens > 0.6;
      // Scale duration logarithmically with jump distance so short nudges stay snappy and far jumps stay readable.
      var dur = Math.round(160 + Math.min(1, Math.log1p(screens) / Math.log(8)) * 140);
      stopPanAnim();
      panAnimTarget = { x0: eX0, x1: eX1 };
      var prevTs = performance.now();
      var elapsed = 0;
      function step(ts) {
        var rawDt = ts - prevTs;
        prevTs = ts;
        // Clamp frame delta to 32 ms so background-tab stalls do not skip straight to the end.
        var dt = (rawDt > 0 && rawDt < 1000) ? Math.min(32, rawDt) : 16;
        elapsed += dt;
        var p = Math.min(1, elapsed / dur);
        var ease = isDistant
          ? (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2)
          : (1 - Math.pow(1 - p, 3));
        st.x0 = sX0 + (eX0 - sX0) * ease;
        st.x1 = sX1 + (eX1 - sX1) * ease;
        if (p < 1) {
          draw();
          panAnimId = requestAnimationFrame(step);
        } else {
          st.x0 = eX0;
          st.x1 = eX1;
          panAnimId = null;
          panAnimTarget = null;
          draw();
        }
      }
      panAnimId = requestAnimationFrame(step);
      return true;
    }

    if (canvas) {
      // Suppress the browser context menu during Ctrl/Meta additive epoch selection (macOS Ctrl+click).
      canvas.addEventListener("contextmenu", function (e) {
        if (e.ctrlKey || e.metaKey) e.preventDefault();
      });

      canvas.addEventListener("wheel", function (e) {
        if (!payload || !st) return;
        var m = getMetrics();
        var pt = localXY(e);
        if (pt.x < padL || pt.x > padL + m.plotW || pt.y < padT || pt.y > padT + m.plotH) return;
        e.preventDefault();
        stopPanAnim();
        hideTip();
        var fb = getFullBounds();
        var dx = e.deltaX || 0;
        var dy = e.deltaY || 0;
        // Normalize wheel deltaMode (1=lines, 2=pages), pan on trackpad horizontal scroll, and boost gain on ctrl+pinch zoom.
        if (e.deltaMode === 1) { dx *= 16; dy *= 16; }
        else if (e.deltaMode === 2) { dx *= Math.max(100, m.W || 600); dy *= Math.max(100, m.H || 300); }

        var curSpan = st.x1 - st.x0;
        if (!e.ctrlKey && Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0.5) {
          var shiftEp = (dx / Math.max(80, m.plotW)) * curSpan;
          var pr = clampRange(st.x0 + shiftEp, st.x1 + shiftEp);
          st.x0 = pr[0]; st.x1 = pr[1];
          scheduleDraw();
          return;
        }

        // Exponential zoom anchored at cursor fraction so the epoch under the pointer stays stationary.
        var gain = e.ctrlKey ? 0.006 : 0.0014;
        var factor = (dy === 0) ? 1 : Math.exp((dy > 0 ? 1 : -1) * Math.min(0.28, Math.abs(dy) * gain));
        var minSpan = Math.min(fb.fullSpan, 10);
        var newSpan = Math.max(minSpan, Math.min(fb.fullSpan, curSpan * factor));
        var frac = (pt.x - padL) / m.plotW;
        var anchorX = st.x0 + frac * curSpan;
        var nr = clampRange(anchorX - frac * newSpan, anchorX + (1 - frac) * newSpan);
        st.x0 = nr[0]; st.x1 = nr[1];
        scheduleDraw();
      }, { passive: false });

      canvas.addEventListener("pointerdown", function (e) {
        if (!payload || !st || e.button !== 0) return;
        stopPanAnim();
        var m = getMetrics();
        var pt = localXY(e);
        if (pt.x < padL - 4 || pt.x > padL + m.plotW + 4 || pt.y < padT - 4 || pt.y > padT + m.plotH + 4) return;
        isDragging = true;
        dragMoved = false;
        dragStartPx = pt;
        dragStartX0 = st.x0;
        dragStartX1 = st.x1;
        dragKind = (st.dragMode === "select" || e.shiftKey) ? "box" : "pan";
        syncCanvasCursor(e.shiftKey);
        try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
        hideTip();
      });

      canvas.addEventListener("pointermove", function (e) {
        if (!payload || !st) return;
        var m = getMetrics();
        var pt = localXY(e);
        if (isDragging && dragStartPx) {
          var dx = pt.x - dragStartPx.x, dy = pt.y - dragStartPx.y;
          // Ignore tiny sub-4 px pointer jitter so normal clicks are not misclassified as drags.
          if (!dragMoved && Math.hypot(dx, dy) > 4) dragMoved = true;
          if (dragMoved) {
            if (dragKind === "pan") {
              var span = dragStartX1 - dragStartX0;
              var shift = (dx / m.plotW) * span;
              var nr = clampRange(dragStartX0 - shift, dragStartX1 - shift);
              st.x0 = nr[0]; st.x1 = nr[1];
              scheduleDraw();
            } else {
              boxRect = {
                x0: Math.max(padL, Math.min(padL + m.plotW, dragStartPx.x)),
                y0: Math.max(padT, Math.min(padT + m.plotH, dragStartPx.y)),
                x1: Math.max(padL, Math.min(padL + m.plotW, pt.x)),
                y1: Math.max(padT, Math.min(padT + m.plotH, pt.y))
              };
              scheduleDraw();
            }
          }
          return;
        }
        var hit = hitTest(pt.x, pt.y, m);
        if (hit.kind !== hoverKind || hit.idx !== hoverIdx) {
          hoverKind = hit.kind; hoverIdx = hit.idx;
          scheduleDraw();
        }
        syncCanvasCursor(e.shiftKey);
        if (hit.kind === "event") {
          showTip(payload.mEv[hit.idx][2], pt.x, pt.y, m);
        } else if (hit.kind === "epoch") {
          var tipHtml = (payload.allHover && payload.allHover[hit.idx]) || (hit.visPos >= 0 ? payload.visHover[hit.visPos] : "");
          if (tipHtml) showTip(tipHtml, pt.x, pt.y, m);
          else hideTip();
        } else {
          hideTip();
        }
      });

      /** Finalize pan/box-select drags or commit single/additive epoch clicks on pointer release. */
      var finishDrag = function (e) {
        if (!isDragging || !payload || !st) return;
        var m = getMetrics();
        var pt = localXY(e);
        try { canvas.releasePointerCapture(e.pointerId); } catch (err) {}
        var wasMoved = dragMoved, wasKind = dragKind;
        isDragging = false; dragKind = null; dragStartPx = null; dragMoved = false;
        var curBox = boxRect;
        boxRect = null;
        var hit = hitTest(pt.x, pt.y, m);
        hoverKind = hit.kind; hoverIdx = hit.idx;
        syncCanvasCursor(e.shiftKey);

        if (!wasMoved) {
          if (hit.kind === "epoch") {
            var clickedOrig = hit.idx;
            var isAdditive = Boolean(e.ctrlKey || e.metaKey);
            if (isAdditive) {
              if (st.selSet.has(clickedOrig)) st.selSet.delete(clickedOrig);
              else st.selSet.add(clickedOrig);
            } else {
              st.selSet = new Set([clickedOrig]);
            }
            draw();
            if (opts && opts.onSelectEpochs) {
              opts.onSelectEpochs({ type: "click", epochs: [clickedOrig], additive: isAdditive });
            }
          } else {
            scheduleDraw();
          }
          return;
        }

        if (wasKind === "box" && curBox) {
          var xMin = Math.min(pxToX(curBox.x0, m), pxToX(curBox.x1, m));
          var xMax = Math.max(pxToX(curBox.x0, m), pxToX(curBox.x1, m));
          var yLow = Math.min(pxToY(curBox.y0, m), pxToY(curBox.y1, m));
          var yHigh = Math.max(pxToY(curBox.y0, m), pxToY(curBox.y1, m));
          var matched = [], visIdx = payload.visIdx, sY = payload.stageY;
          for (var vi = 0; vi < visIdx.length; vi++) {
            var oIdx = visIdx[vi], epN = oIdx + 1, yv = sY[oIdx];
            if (epN >= xMin && epN <= xMax && yv >= yLow && yv <= yHigh) {
              matched.push(oIdx);
              st.selSet.add(oIdx);
            }
          }
          draw();
          if (matched.length && opts && opts.onSelectEpochs) {
            opts.onSelectEpochs({ type: "box", epochs: matched, additive: true });
          }
        } else if (wasKind === "pan") {
          draw();
        }
      };

      canvas.addEventListener("pointerup", finishDrag);
      canvas.addEventListener("pointercancel", finishDrag);
      canvas.addEventListener("pointerleave", function () {
        if (!isDragging) {
          hoverKind = null; hoverIdx = -1;
          syncCanvasCursor(false);
          hideTip();
          scheduleDraw();
        }
      });
      canvas.addEventListener("dblclick", function () {
        if (!payload || !st) return;
        stopPanAnim();
        hideTip();
        var fb = getFullBounds();
        st.x0 = fb.fullMin; st.x1 = fb.fullMax;
        draw();
      });
    }

    if (pBtnEl) pBtnEl.onclick = function () { if (st) { st.dragMode = "pan"; updateButtonsUI(); } };
    if (bBtnEl) bBtnEl.onclick = function () { if (st) { st.dragMode = "select"; updateButtonsUI(); } };
    if (rBtnEl) rBtnEl.onclick = function () {
      if (!payload || !st) return;
      stopPanAnim(); hideTip();
      var fb = getFullBounds();
      st.x0 = fb.fullMin; st.x1 = fb.fullMax;
      draw();
    };
    if (cBtnEl) cBtnEl.onclick = function () { if (st) { st.showConf = !st.showConf; updateButtonsUI(); draw(); } };
    if (eBtnEl) eBtnEl.onclick = function () { if (st) { st.showEvents = !st.showEvents; updateButtonsUI(); draw(); } };
    if (lBtnEl) lBtnEl.onclick = function () { if (st) { st.showLabels = !st.showLabels; updateButtonsUI(); draw(); } };

    if (typeof ResizeObserver !== "undefined" && wrap) {
      new ResizeObserver(function () { refreshMetrics(); scheduleDraw(); }).observe(wrap);
    }
    window.addEventListener("resize", function () { refreshMetrics(); scheduleDraw(); });

    /** Apply derived scorer arrays and update Y-axis ticks/left padding for Manual/UNS/S4 visibility. */
    function applyDerived(derived) {
      payload.stageY = derived.stageY;
      payload.s2StageY = derived.s2StageY || null;
      payload.s2DiffMask = derived.s2DiffMask || null;
      payload.artIdx = derived.artIdx;
      payload.maIdx = derived.maIdx || [];
      payload.visIdx = derived.visIdx;
      payload.visKind = derived.visKind;
      payload.visR = derived.visR;
      payload.visHover = derived.visHover;
      payload.allHover = derived.allHover || null;
      payload.lblIdx = derived.lblIdx;
      payload.lblEd = derived.lblEd;
      isArt = new Uint8Array(payload.nEp);
      for (var i = 0; i < payload.artIdx.length; i++) {
        var idx = payload.artIdx[i];
        if (idx >= 0 && idx < payload.nEp) isArt[idx] = 1;
      }
      kindByEp = {};
      radByEp = {};
      for (var ki = 0; ki < payload.visIdx.length; ki++) {
        kindByEp[payload.visIdx[ki]] = payload.visKind[ki];
        radByEp[payload.visIdx[ki]] = payload.visR[ki];
      }
      if (payload.isManual || derived.hasUns) {
        padL = 60;
        payload.yTicks = [-0.65, 0, 1, 2, 3, 4];
        payload.yLabels = ["Unscored", derived.hasS4 ? "N3/S4" : "N3", "N2", "N1", "REM", payload.hasYasa ? "W (100%)" : "W"];
        yMin = -0.95; yMax = 4.50;
      } else {
        padL = 58;
        payload.yTicks = [0, 1, 2, 3, 4];
        payload.yLabels = [derived.hasS4 ? "N3/S4" : "N3", "N2", "N1", "REM", payload.hasYasa ? "W (100%)" : "W"];
        yMin = -0.45; yMax = 4.50;
      }
    }

    return {
      /** Bind a new session payload and derived arrays, restoring or initializing the ~240-epoch window. */
      setSession: function (sessionData, derived, activeEp, selEps) {
        stopPanAnim();
        hideTip();
        hoverKind = null; hoverIdx = -1; boxRect = null;
        var nEp = sessionData.n_ep;
        var isManual = Boolean(sessionData.is_manual_mode);
        var hasYasa = sessionData.has_yasa !== undefined ? Boolean(sessionData.has_yasa) : !isManual;
        padL = (isManual || derived.hasUns) ? 60 : 58;
        var curRev = sessionData.recording_id + "__" + sessionData.scoring_mode + "__" + sessionData.thresh;

        // Map 0-100% confidence linearly onto [0, 4] stage Y-axis (matches "W (100%)" label).
        var confScaled = [];
        if (hasYasa && sessionData.epochs && sessionData.epochs.confidence_pct) {
          var cp = sessionData.epochs.confidence_pct;
          for (var i = 0; i < cp.length; i++) {
            confScaled.push(cp[i] === null ? 0 : Math.round((cp[i] / 25.0) * 100) / 100);
          }
        }
        // 1-based epoch coordinates: epoch i spans [i+1, i+2], dot at i+1, x=1 maps to t=0s, with 0.5-epoch padding.
        payload = {
          isManual: isManual,
          hasYasa: hasYasa,
          nEp: nEp,
          fullMin: 0.5,
          fullMax: nEp + 1.5,
          measStartSec: sessionData.meas_start_sec,
          wake: sessionData.wake_overrides || [],
          mEv: (sessionData.hypno_events && sessionData.hypno_events.mEv) || [],
          lEv: (sessionData.hypno_events && sessionData.hypno_events.lEv) || [],
          conf: confScaled,
          yTicks: [],
          yLabels: []
        };
        applyDerived(derived);

        var prevSt = viewStates[curRev];
        var fb = getFullBounds();
        // Open on a 240-epoch (~2h) window so long nights stay readable, centering if activeEp > 180.
        if (!prevSt || !prevSt.initialized) {
          var initSpan = 240.0;
          var initEpX = Math.max(1, Math.min(nEp, (activeEp || 0) + 1));
          var ix0, ix1;
          if (fb.fullSpan <= initSpan || initEpX <= 180.0) {
            ix0 = fb.fullMin;
            ix1 = Math.min(fb.fullMax, fb.fullMin + initSpan);
          } else {
            ix0 = initEpX - initSpan * 0.5;
            ix1 = initEpX + initSpan * 0.5;
            if (ix0 < fb.fullMin) { ix0 = fb.fullMin; ix1 = Math.min(fb.fullMax, fb.fullMin + initSpan); }
            else if (ix1 > fb.fullMax) { ix1 = fb.fullMax; ix0 = Math.max(fb.fullMin, fb.fullMax - initSpan); }
          }
          st = {
            initialized: true,
            x0: ix0,
            x1: ix1,
            dragMode: "pan",
            showConf: false,
            showEvents: payload.mEv.length > 0,
            showLabels: !isManual,
            selSet: new Set(selEps || [])
          };
          viewStates[curRev] = st;
        } else {
          st = prevSt;
          var cr = clampRange(st.x0, st.x1);
          st.x0 = cr[0]; st.x1 = cr[1];
          st.selSet = new Set(selEps || []);
          if (payload.mEv.length === 0) st.showEvents = false;
        }

        if (cBtnEl) cBtnEl.classList.toggle("hidden", !hasYasa);
        if (lBtnEl) lBtnEl.classList.toggle("hidden", isManual);
        if (eBtnEl) {
          eBtnEl.classList.toggle("hidden", payload.mEv.length === 0);
          eBtnEl.textContent = "Events (" + payload.mEv.length + ")";
        }

        updateButtonsUI();
        refreshMetrics();
        draw();
      },

      /** Refresh derived stage/overlay arrays and selection, optionally panning to `activeEp`. */
      updateState: function (derived, activeEp, selEps, ensureVisible) {
        if (!payload || !st) return;
        applyDerived(derived);
        st.selSet = new Set(selEps || []);
        clearStaleEpochHover();
        var startedAnim = ensureVisible ? animateEnsureVisible(activeEp) : false;
        if (!startedAnim) scheduleDraw();
      },

      /** Update selected epochs (`selEps`) and optionally pan `activeEp` into view. */
      setSelection: function (activeEp, selEps, ensureVisible) {
        if (!payload || !st) return;
        st.selSet = new Set(selEps || []);
        clearStaleEpochHover();
        var startedAnim = ensureVisible ? animateEnsureVisible(activeEp) : false;
        if (!startedAnim) scheduleDraw();
      },

      /** Immediately highlight 0-based `epIdx` and snap it into view without pan animation during drag scrubbing. */
      previewEpoch: function (epIdx) {
        if (!payload || !st) return;
        var mx = Math.max(0, (payload.nEp || 1) - 1);
        var ep = Math.max(0, Math.min(mx, Math.round(Number(epIdx) || 0)));
        stopPanAnim();
        st.selSet = new Set([ep]);
        clearStaleEpochHover();
        var span = st.x1 - st.x0;
        var sx1 = ep + 1;
        var padX = Math.min(Math.max(1.0, span * 0.08), span * 0.4);
        if (sx1 < st.x0 + padX || sx1 > st.x1 - padX) {
          var fb = getFullBounds();
          if (span < fb.fullSpan - 1e-6) {
            var nx0 = sx1 - 0.5 * span, nx1 = nx0 + span;
            if (nx0 < fb.fullMin) { nx0 = fb.fullMin; nx1 = nx0 + span; }
            if (nx1 > fb.fullMax) { nx1 = fb.fullMax; nx0 = nx1 - span; }
            st.x0 = nx0; st.x1 = nx1;
          }
        }
        scheduleDraw();
      },

      /** Switch canvas theme palette, clear cached label sprites, and redraw. */
      setTheme: function (theme) {
        themeMode = normTheme(theme);
        cachedTheme = null;
        labelSpriteCache.clear();
        labelSpriteMeta = "";
        updateButtonsUI();
        scheduleDraw();
      },

      /** Re-measure container dimensions after layout/resize changes and schedule a redraw. */
      resizeAndDraw: function () {
        refreshMetrics();
        scheduleDraw();
      }
    };
  }

  window.OneraHypnogram = { create: createHypnogramController };
})();
