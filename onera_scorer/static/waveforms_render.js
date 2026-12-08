/* Pure Waveform Layout, Theme, Binary Frame Decoding & Tile-Baking Helpers.
 * Exposes window.OneraWaveformsRender; must load before waveforms.js.
 * Waveform tiles render in positive-up Cartesian coordinates (yMid - val * yScale). */
(function (global) {
  "use strict";

  var WAVE_THEME_CACHE = {};

  /**
   * Create a bounded Map-backed LRU cache that fires `onEvict(key, val)` on eviction or clear.
   * @param {number} maxSize - Maximum retained entries.
   * @param {Function} [onEvict] - Optional callback invoked on oldest-entry eviction or `clear()`.
   * @returns {{get: Function, has: Function, set: Function, clear: Function}}
   */
  function createLRU(maxSize, onEvict) {
    var map = new Map();
    return {
      get: function (key) {
        if (!map.has(key)) return undefined;
        var val = map.get(key);
        // Delete and re-insert to move the entry to Map's MRU tail in O(1).
        map.delete(key);
        map.set(key, val);
        return val;
      },
      has: function (key) {
        return map.has(key);
      },
      set: function (key, val) {
        if (map.has(key)) map.delete(key);
        map.set(key, val);
        while (map.size > maxSize) {
          var oldestKey = map.keys().next().value;
          var oldestVal = map.get(oldestKey);
          map.delete(oldestKey);
          if (onEvict) onEvict(oldestKey, oldestVal);
        }
      },
      clear: function () {
        if (onEvict) {
          map.forEach(function (val, key) { onEvict(key, val); });
        }
        map.clear();
      }
    };
  }

  /** Normalize a theme identifier to "dark", "night", or "light". */
  function normTheme(t) {
    if (t === "night" || t === "dark" || t === "light") return t;
    return t ? "dark" : "light";
  }

  /** Return and cache the waveform canvas color palette for `mode` ("dark" | "night" | "light"). */
  function getWaveTheme(mode) {
    var m = normTheme(mode);
    if (WAVE_THEME_CACHE[m]) return WAVE_THEME_CACHE[m];
    var th;
    if (m === "dark") {
      th = {
        _mode: "dark",
        bg: "#000000", text: "#9da4b0", label: "#d4d8de", axis: "#686f7a",
        border: "#1f2228", dragBorder: "#6a8eb3",
        zero: "#16181d", delta: "rgba(56, 178, 166, 0.44)",
        grid5s: "#16181d", epBound: "rgba(180,192,208,0.42)",
        // OLED black dark mode draws epoch boundaries over the trace as well so faint transitions remain visible.
        epBoundOverlay: "rgba(180,192,208,0.26)",
        hlBg: "rgba(106,142,179,0.04)", dragBg: "rgba(106,142,179,0.14)",
        epHi: "#7ea4cc", epMuted: "rgba(132,139,150,0.78)",
        rmBg: "rgba(132,139,150,0.14)", rmBgHot: "rgba(173,97,104,0.22)",
        rmStroke: "#848b96", rmStrokeHot: "#ad6168",
        grip: "#5c626d", gripHot: "#d4d8de", dropBar: "#6a8eb3",
        evLights: "rgba(85,143,110,0.88)", evLightsBg: "#000000",
        evOther: "rgba(106,142,179,0.90)", evOtherBg: "#000000",
        rulerFill: "rgba(106, 142, 179, 0.16)",
        rulerLine: "rgba(130, 168, 206, 0.90)",
        rulerVLine: "rgba(130, 168, 206, 0.65)",
        rulerBadgeBg: "rgba(0, 0, 0, 0.96)",
        rulerBadgeBorder: "#2b4259",
        rulerBadgeFg: "#d4d8de",
        rulerBadgeSub: "#89b4de",
        rulerBadgeShadow: "rgba(0, 0, 0, 0.65)",
        traces: { eeg: "#79a0c8", eog: "#64b0a4", emg: "#c47d85", ecg: "#789eb8", resp: "#63ab8c", misc: "#8c94a0" }
      };
    } else if (m === "night") {
      th = {
        _mode: "night",
        bg: "#0f1520", text: "#a3b0c2", label: "#e8edf5", axis: "#758398",
        border: "#2e3c54", dragBorder: "#6ea4de",
        zero: "rgba(148, 168, 196, 0.16)", delta: "rgba(56, 178, 166, 0.48)",
        grid5s: "rgba(140, 174, 218, 0.11)", epBound: "rgba(163, 176, 194, 0.36)",
        epBoundOverlay: null,
        hlBg: "rgba(110, 164, 222, 0.06)", dragBg: "rgba(110, 164, 222, 0.16)",
        epHi: "#6ea4de", epMuted: "rgba(117, 131, 152, 0.85)",
        rmBg: "rgba(148, 168, 196, 0.12)", rmBgHot: "rgba(224, 99, 112, 0.22)",
        rmStroke: "#a3b0c2", rmStrokeHot: "#e06370",
        grip: "#758398", gripHot: "#e8edf5", dropBar: "#6ea4de",
        evLights: "rgba(104, 176, 140, 0.92)", evLightsBg: "rgba(27, 51, 41, 0.88)",
        evOther: "rgba(110, 164, 222, 0.92)", evOtherBg: "rgba(30, 49, 72, 0.88)",
        rulerFill: "rgba(110, 164, 222, 0.16)",
        rulerLine: "rgba(125, 179, 235, 0.92)",
        rulerVLine: "rgba(125, 179, 235, 0.66)",
        rulerBadgeBg: "rgba(21, 28, 41, 0.95)",
        rulerBadgeBorder: "#3c628d",
        rulerBadgeFg: "#e8edf5",
        rulerBadgeSub: "#9ec7f0",
        rulerBadgeShadow: "rgba(0, 0, 0, 0.42)",
        traces: { eeg: "#93b4db", eog: "#78c2ad", emg: "#d9828c", ecg: "#94a3b8", resp: "#78c2ad", misc: "#94a3b8" }
      };
    } else {
      th = {
        _mode: "light",
        bg: "#ffffff", text: "#2c3440", label: "#1e242c", axis: "#5e6775",
        border: "#c5ccd6", dragBorder: "#4a6f94",
        zero: "rgba(140,148,160,0.40)", delta: "rgba(15, 118, 110, 0.50)",
        grid5s: "rgba(140,148,160,0.30)", epBound: "rgba(44,52,64,0.38)",
        epBoundOverlay: null,
        hlBg: "rgba(74,111,148,0.045)", dragBg: "rgba(74,111,148,0.10)",
        epHi: "#4a6f94", epMuted: "rgba(94,103,117,0.85)",
        rmBg: "rgba(140,148,160,0.14)", rmBgHot: "rgba(196,107,112,0.18)",
        rmStroke: "#5e6775", rmStrokeHot: "#c46b70",
        grip: "#9aa0aa", gripHot: "#2c3440", dropBar: "#4a6f94",
        evLights: "rgba(61, 153, 100, 0.90)", evLightsBg: "rgba(220, 240, 228, 0.92)",
        evOther: "rgba(43, 120, 197, 0.90)", evOtherBg: "rgba(220, 235, 250, 0.92)",
        rulerFill: "rgba(43, 120, 197, 0.13)",
        rulerLine: "rgba(35, 100, 168, 0.88)",
        rulerVLine: "rgba(35, 100, 168, 0.62)",
        rulerBadgeBg: "rgba(255, 255, 255, 0.96)",
        rulerBadgeBorder: "#8db7e3",
        rulerBadgeFg: "#1b4673",
        rulerBadgeSub: "#475569",
        rulerBadgeShadow: "rgba(15, 23, 42, 0.14)",
        traces: { eeg: "#335075", eog: "#2b7a62", emg: "#a8424b", ecg: "#4b5563", resp: "#2b7a62", misc: "#4b5563" }
      };
    }
    WAVE_THEME_CACHE[m] = th;
    return th;
  }

  /** Cubic ease-in-out curve for normalized progress `p` in [0, 1]. */
  function easeInOutCubic(p) {
    return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
  }

  /** Snap a coordinate to a half-pixel boundary for sharp 1 px strokes. */
  function snapHalf(v) { return Math.floor(v) + 0.5; }
  /** Zero-pad integers below 10 for clock formatting. */
  function pad2(n) { return n < 10 ? "0" + n : String(n); }

  /** Wrap `totalSec` into `[0, 86400)` and format wall-clock time as `HH:MM:SS`. */
  function fmtClk(totalSec) {
    var s = ((Math.round(totalSec) % 86400) + 86400) % 86400;
    return pad2(Math.floor(s / 3600)) + ":" + pad2(Math.floor((s % 3600) / 60)) + ":" + pad2(s % 60);
  }

  /** Format elapsed axis seconds as `H:MM:SS` when `totalSessionSec >= 3600`, else `MM:SS`. */
  function fmtAxisSec(totalSec, totalSessionSec) {
    var s = Math.max(0, Math.round(totalSec));
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sc = s % 60;
    return (totalSessionSec >= 3600) ? (h + ":" + pad2(m) + ":" + pad2(sc)) : (pad2(m) + ":" + pad2(sc));
  }

  /** Choose a crisp half-scale amplitude tick label from half-range `yl` and channel `ctype`. */
  function fmtScaleTick(yl, ctype) {
    if (ctype !== "eeg" && ctype !== "eog" && ctype !== "emg" && ctype !== "ecg") {
      var v = yl * 0.65;
      if (v >= 1000) return (Math.round(v / 100) / 10) + "k";
      if (v >= 100) return String(Math.round(v));
      if (v >= 10) return String(Math.round(v * 10) / 10);
      if (v >= 1) return v.toFixed(1);
      return v.toPrecision(2);
    }
    var ticks = [10, 15, 20, 25, 30, 40, 50, 75, 100, 125, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000];
    var b = Math.round(yl * 0.5);
    for (var ti = 0; ti < ticks.length; ti++) { if (ticks[ti] <= yl * 0.85) b = ticks[ti]; }
    b = b || Math.round(yl * 0.5) || 10;
    if (b >= 1000) return (b % 1000 === 0 ? (b / 1000) + "k" : (b / 1000).toFixed(1) + "k");
    return String(b);
  }

  /** Format a caliper delta amplitude (`|val|`), appending `uV` when `isMicroVolt` is true. */
  function fmtRulerAmp(val, isMicroVolt) {
    var a = Math.abs(val);
    if (isMicroVolt) {
      return (a >= 100 ? a.toFixed(0) : a.toFixed(1)) + " \u00b5V";
    }
    if (a >= 100) return a.toFixed(0);
    if (a >= 10) return a.toFixed(1);
    if (a >= 1) return a.toFixed(2);
    if (a === 0) return "0";
    return a.toPrecision(2);
  }

  /** Trace a closed rounded-rectangle subpath on `c`; caller invokes `fill()` or `stroke()`. */
  function fillRoundRect(c, x, y, w, h, r) {
    var rad = Math.min(r, w * 0.5, h * 0.5);
    c.beginPath();
    c.moveTo(x + rad, y);
    c.lineTo(x + w - rad, y);
    c.quadraticCurveTo(x + w, y, x + w, y + rad);
    c.lineTo(x + w, y + h - rad);
    c.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    c.lineTo(x + rad, y + h);
    c.quadraticCurveTo(x, y + h, x, y + h - rad);
    c.lineTo(x, y + rad);
    c.quadraticCurveTo(x, y, x + rad, y);
    c.closePath();
  }

  /**
   * Compute 1- or 2-column track boxes in CSS px for `nCh` channels inside `(W, H)`.
   * @returns {{cols: number, nRows: number, padL: number, padR: number, colW: number, colOrigins: number[], plotW: number, chH: number, boxes: Array}}
   */
  function computeTrackLayout(nCh, colsIn, W, H, isFS, padT, padB, gapY) {
    var cols = (nCh > 1 && colsIn === 2) ? 2 : 1;
    var nRows = cols === 2 ? Math.ceil(nCh / 2) : Math.max(1, nCh);
    var padL = 58, padR = 6, colGap = 8;
    var colW = cols === 2 ? Math.max(150, (W - colGap) / 2) : Math.max(150, W - 2);
    var colOrigins = cols === 2 ? [0, colW + colGap] : [0];
    var plotW = Math.max(70, colW - padL - padR);
    var chH = Math.max(isFS ? 18 : 36, (H - padT - padB - gapY * (nRows - 1)) / nRows);
    var boxes = [];
    for (var i = 0; i < nCh; i++) {
      var colIdx = cols === 2 ? (i % 2) : 0;
      var rowIdx = cols === 2 ? Math.floor(i / 2) : i;
      var xBase = colOrigins[colIdx];
      var yTop = padT + rowIdx * (chH + gapY);
      boxes.push({ colIdx: colIdx, rowIdx: rowIdx, xBase: xBase, xPlot: xBase + padL, yTop: yTop, colW: colW, plotW: plotW, chH: chH });
    }
    return { cols: cols, nRows: nRows, padL: padL, padR: padR, colW: colW, colOrigins: colOrigins, plotW: plotW, chH: chH, boxes: boxes };
  }

  /** Compute default inline-view canvas height (min 220 CSS px) from channel count and column count. */
  function computeTargetCanvasHeight(nCh, cols, padT, padB, gapY) {
    if (nCh <= 0) return 220;
    var nRows = cols === 2 ? Math.ceil(nCh / 2) : Math.max(1, nCh);
    var trackH = cols === 2
      ? (nRows <= 4 ? 92 : Math.max(68, Math.floor(420 / nRows)))
      : (nRows <= 6 ? 70 : Math.max(56, Math.floor(420 / nRows)));
    return Math.max(220, nRows * trackH + Math.max(0, nRows - 1) * gapY + padT + padB);
  }

  /** Return all 30 s epoch boundary offsets (seconds) intersecting `[vs, ve]`. */
  function collectEpochBoundaries(vs, ve) {
    var bnds = [];
    var b0 = Math.ceil(vs / 30.0) * 30.0;
    for (var bs = b0; bs <= ve + 1e-6; bs += 30.0) {
      if (bs >= vs - 1e-6 && bs <= ve + 1e-6) bnds.push(bs);
    }
    return bnds;
  }

  /**
   * Draw per-track highlight tint, adaptive 5s/10s dashed grid, 30s boundaries, zero baseline, and optional ±37.5 uV lines.
   * @param {CanvasRenderingContext2D} targetCtx
   * @param {Object} opts - `{wt, vs, ws, xPlot, yTop, chH, plotW, hlStart, hlEnd, epLineBnds, show75Guide, chType, yl}` (times in s, geometry in CSS px).
   */
  function drawTrackBackdrop(targetCtx, opts) {
    var wt = opts.wt;
    var vs = opts.vs;
    var ws = opts.ws;
    var ve = vs + ws;
    var xPlot = opts.xPlot;
    var yTop = opts.yTop;
    var chH = opts.chH;
    var plotW = opts.plotW;
    var yBot = yTop + chH;
    var yMid = yTop + chH * 0.5;
    var epLineBnds = opts.epLineBnds || [];

    var ov0 = Math.max(vs, opts.hlStart), ov1 = Math.min(ve, opts.hlEnd);
    if (ov1 > ov0) {
      var hx0 = xPlot + ((ov0 - vs) / ws) * plotW;
      var hx1 = xPlot + ((ov1 - vs) / ws) * plotW;
      targetCtx.fillStyle = wt.hlBg;
      targetCtx.fillRect(hx0, yTop, hx1 - hx0, chH);
    }

    targetCtx.strokeStyle = wt.grid5s;
    targetCtx.lineWidth = 0.8;
    targetCtx.setLineDash([2, 3]);
    // Coarsen grid spacing to 10s when 5s ticks fall under 10 px, and skip 30s multiples drawn solid below.
    var gridStep = ((5.0 / ws) * plotW < 10) ? 10.0 : 5.0;
    var g0 = Math.ceil(vs / gridStep) * gridStep;
    for (var s = g0; s <= ve + 1e-6; s += gridStep) {
      if (s <= vs + 0.1 || s >= ve - 0.1) continue;
      if (Math.abs(s % 30.0) < 0.05 || Math.abs((s % 30.0) - 30.0) < 0.05) continue;
      var gx = snapHalf(xPlot + ((s - vs) / ws) * plotW);
      targetCtx.beginPath();
      targetCtx.moveTo(gx, yTop);
      targetCtx.lineTo(gx, yBot);
      targetCtx.stroke();
    }
    targetCtx.setLineDash([]);

    if (epLineBnds.length) {
      targetCtx.strokeStyle = wt.epBound;
      targetCtx.lineWidth = 1.2;
      for (var ebi = 0; ebi < epLineBnds.length; ebi++) {
        var ebx = snapHalf(xPlot + ((epLineBnds[ebi] - vs) / ws) * plotW);
        if (ebx <= xPlot + 0.8 || ebx >= xPlot + plotW - 0.8) continue;
        targetCtx.beginPath();
        targetCtx.moveTo(ebx, yTop);
        targetCtx.lineTo(ebx, yBot);
        targetCtx.stroke();
      }
    }

    var yMidSnap = snapHalf(yMid);
    targetCtx.strokeStyle = wt.zero;
    targetCtx.lineWidth = 0.8;
    targetCtx.beginPath();
    targetCtx.moveTo(xPlot, yMidSnap);
    targetCtx.lineTo(xPlot + plotW, yMidSnap);
    targetCtx.stroke();

    // AASM 75 uV peak-to-peak slow-wave threshold corresponds to ±37.5 uV around 0.
    if (opts.show75Guide && opts.chType === "eeg" && opts.yl > 37.5) {
      var dy37 = (37.5 / opts.yl) * (chH * 0.5);
      var yD1 = snapHalf(yMid - dy37), yD2 = snapHalf(yMid + dy37);
      targetCtx.strokeStyle = wt.delta;
      targetCtx.lineWidth = 0.95;
      targetCtx.setLineDash([4, 4]);
      targetCtx.beginPath();
      targetCtx.moveTo(xPlot, yD1);
      targetCtx.lineTo(xPlot + plotW, yD1);
      targetCtx.moveTo(xPlot, yD2);
      targetCtx.lineTo(xPlot + plotW, yD2);
      targetCtx.stroke();
      targetCtx.setLineDash([]);
    }
  }

  /**
   * Decode `[uint32 LE hdrLen][4B-padded UTF-8 JSON][4B-aligned Int16 LE payloads]` matching
   * `session.py` (packet framing) and `scoring_pipeline.py` (Int16 blocks), populating `epochCache`.
   * @param {ArrayBuffer} buf
   * @param {Object} epochCache - LRU cache keyed by `<channel>\0<epochIdx>`.
   * @returns {number[]} Decoded 0-based epoch indices from channel 0.
   */
  function decodeBinaryFrame(buf, epochCache) {
    var decodedEps = [];
    if (!buf || buf.byteLength < 8) return decodedEps;
    var view = new DataView(buf);
    var hdrLen = view.getUint32(0, true);
    if (4 + hdrLen > buf.byteLength) return decodedEps;
    var hdrText = new TextDecoder("utf-8").decode(new Uint8Array(buf, 4, hdrLen));
    var hdr = JSON.parse(hdrText);
    var payloadBase = 4 + hdrLen;
    var epList = Array.isArray(hdr.epochs) ? hdr.epochs : null;
    var nEps = epList ? epList.length : (hdr.endEp - hdr.startEp);
    var chs = hdr.channels || [];
    for (var ci = 0; ci < chs.length; ci++) {
      var cm = chs[ci];
      var pts = cm.ptsPerEp;
      for (var bi = 0; bi < nEps; bi++) {
        var ep = epList ? epList[bi] : (hdr.startEp + bi);
        var byteStart = payloadBase + cm.byteOffset + bi * pts * 2;
        if (byteStart + pts * 2 > buf.byteLength) continue;
        // Copy each epoch out of the batch buffer so LRU eviction can GC individual batch allocations.
        var copied = new Int16Array(buf, byteStart, pts).slice();
        epochCache.set(cm.name + "\u0000" + ep, {
          i16: copied,
          isMinMax: Boolean(cm.isMinMax),
          encodeMax: Number(cm.encodeMax),
          ylim: Number(cm.ylim),
          type: cm.type
        });
        if (ci === 0) decodedEps.push(ep);
      }
    }
    return decodedEps;
  }

  /**
   * Render one channel's decoded epoch Int16 waveform (or min/max envelope) into a multi-channel tile canvas.
   * Uses positive-up Cartesian coordinates (`yMid - val * yScale`) and extrema-preserving decimation.
   * @param {CanvasRenderingContext2D} tctx
   * @param {{idx: number, ch: Object, data: Object}} item - Channel descriptor and decoded Int16 epoch block.
   * @param {Object} layout - `{cols, chH, padT, gapY, dpr}`.
   * @param {number} winKey - Window duration in seconds (30/60/90/120) affecting trace line weight.
   * @param {number} tileW - Tile width in CSS px.
   * @param {number} targetW_dev - Tile width in physical device pixels.
   * @param {Object} wt - Waveform theme palette from `getWaveTheme`.
   * @param {number} ampScale - Override EEG/EOG half-scale (`uV`), or `<= 0` to use channel auto ylim.
   */
  function bakeChannelIntoTile(tctx, item, layout, winKey, tileW, targetW_dev, wt, ampScale) {
    var chIdx = item.idx;
    var c = item.ch;
    var entData = item.data;
    var rowIdx = layout.cols === 2 ? Math.floor(chIdx / 2) : chIdx;
    var yTop = layout.padT + rowIdx * (layout.chH + layout.gapY);
    var yMid = yTop + layout.chH / 2;
    var isAmpScaled = (c.type === "eeg" || c.type === "eog");
    var yl = (isAmpScaled && ampScale > 0) ? ampScale : (entData.ylim || c.ylim || 100);
    var encMax = Number(entData.encodeMax || c.encodeMax || yl);
    // De-quantize Int16 samples (encMax / 32767.0) and map +-yl positive-up (yMid - val * yScale).
    var yScale = ((layout.chH / 2) / Math.max(1e-12, yl)) * (encMax / 32767.0);
    var cCol = wt.traces[c.type] || c.color || wt.traces.misc;
    var arr = entData.i16;

    tctx.save();
    tctx.beginPath();
    tctx.rect(0, yTop + 0.5, tileW, Math.max(1, layout.chH - 1));
    tctx.clip();

    if (arr && arr.length > 1) {
      // Compute stroke thickness in device pixels and divide by dpr so high-DPI tiles keep crisp hairlines.
      var devLwTrace = Math.max(0.85, Math.min(1.22, layout.dpr * (winKey >= 90 ? 0.48 : (winKey >= 60 ? 0.52 : 0.58))));
      var devLwEmg = Math.max(0.65, Math.min(0.95, layout.dpr * 0.42));
      tctx.strokeStyle = cCol;
      tctx.lineJoin = "bevel";
      tctx.lineCap = "butt";
      tctx.beginPath();
      if (entData.isMinMax) {
        // Fold interleaved [min, max] EMG pairs per device pixel column to preserve muscle burst envelopes.
        tctx.lineWidth = devLwEmg / layout.dpr;
        var nPairs = Math.floor(arr.length / 2);
        var nCols = Math.max(1, targetW_dev);
        var pPerCol = nPairs / nCols;
        if (pPerCol > 1.0) {
          var startedM = false;
          for (var cm = 0; cm < nCols; cm++) {
            var bA = Math.floor(cm * pPerCol);
            var bB = (cm === nCols - 1) ? nPairs : Math.floor((cm + 1) * pPerCol);
            if (bB <= bA) continue;
            var mnM = arr[bA * 2], mxM = arr[bA * 2 + 1];
            for (var b = bA + 1; b < bB; b++) {
              var loM = arr[b * 2], hiM = arr[b * 2 + 1];
              if (loM < mnM) mnM = loM;
              if (hiM > mxM) mxM = hiM;
            }
            var pxM = (cm + 0.5) / layout.dpr;
            var y0M = yMid - mnM * yScale, y1M = yMid - mxM * yScale;
            if (!startedM) { tctx.moveTo(pxM, y0M); startedM = true; }
            else tctx.lineTo(pxM, y0M);
            if (mxM !== mnM) tctx.lineTo(pxM, y1M);
          }
          if (startedM) tctx.stroke();
        } else {
          var denomP = Math.max(1, nPairs - 1);
          for (var b2 = 0; b2 < nPairs; b2++) {
            var px = (b2 / denomP) * tileW;
            var y0 = yMid - arr[b2 * 2] * yScale, y1 = yMid - arr[b2 * 2 + 1] * yScale;
            if (b2 === 0) tctx.moveTo(px, y0);
            else tctx.lineTo(px, y0);
            if (y1 !== y0) tctx.lineTo(px, y1);
          }
          tctx.stroke();
        }
      } else {
        tctx.lineWidth = ((c.type === "emg") ? devLwEmg : devLwTrace) / layout.dpr;
        var ns = arr.length;
        var denomS = Math.max(1, ns - 1);
        var nColsS = Math.max(1, targetW_dev);
        if (ns > nColsS * 1.25) {
          // Preserve spikes above 0.30/0.65 px overshoot in chronological order while avoiding clutter on flat spans.
          var ptsPerCol = ns / nColsS;
          var pxFactor = yScale * layout.dpr;
          tctx.moveTo(0, yMid - arr[0] * yScale);
          for (var cmS = 0; cmS < nColsS; cmS++) {
            var sA = Math.floor(cmS * ptsPerCol);
            var sB = (cmS === nColsS - 1) ? ns : Math.floor((cmS + 1) * ptsPerCol);
            if (sB <= sA) continue;
            var mnS = arr[sA], mxS = mnS, mnIdx = sA, mxIdx = sA;
            for (var sk = sA + 1; sk < sB; sk++) {
              var sv = arr[sk];
              if (sv < mnS) { mnS = sv; mnIdx = sk; }
              if (sv > mxS) { mxS = sv; mxIdx = sk; }
            }
            var vStart = arr[sA];
            var vEnd = arr[Math.min(ns - 1, sB)];
            var hiOver = (mxS - Math.max(vStart, vEnd)) * pxFactor;
            var loOver = (Math.min(vStart, vEnd) - mnS) * pxFactor;
            if (hiOver > 0.65 && loOver > 0.65) {
              var firstIdx = mnIdx <= mxIdx ? mnIdx : mxIdx;
              var secondIdx = mnIdx <= mxIdx ? mxIdx : mnIdx;
              var firstVal = mnIdx <= mxIdx ? mnS : mxS;
              var secondVal = mnIdx <= mxIdx ? mxS : mnS;
              tctx.lineTo((firstIdx / denomS) * tileW, yMid - firstVal * yScale);
              if (secondIdx !== firstIdx) {
                tctx.lineTo((secondIdx / denomS) * tileW, yMid - secondVal * yScale);
              }
            } else if (hiOver > 0.30 || loOver > 0.30) {
              var extIdx = hiOver >= loOver ? mxIdx : mnIdx;
              var extVal = hiOver >= loOver ? mxS : mnS;
              tctx.lineTo((extIdx / denomS) * tileW, yMid - extVal * yScale);
            } else {
              var midIdx = (sA + sB) >> 1;
              tctx.lineTo((midIdx / denomS) * tileW, yMid - arr[midIdx] * yScale);
            }
          }
          tctx.lineTo(tileW, yMid - arr[ns - 1] * yScale);
          tctx.stroke();
        } else {
          tctx.moveTo(0, yMid - arr[0] * yScale);
          for (var k = 1; k < ns; k++) {
            tctx.lineTo((k / denomS) * tileW, yMid - arr[k] * yScale);
          }
          tctx.stroke();
        }
      }
    }
    tctx.restore();
  }

  global.OneraWaveformsRender = {
    createLRU: createLRU,
    normTheme: normTheme,
    getWaveTheme: getWaveTheme,
    easeInOutCubic: easeInOutCubic,
    snapHalf: snapHalf,
    pad2: pad2,
    fmtClk: fmtClk,
    fmtAxisSec: fmtAxisSec,
    fmtScaleTick: fmtScaleTick,
    fmtRulerAmp: fmtRulerAmp,
    fillRoundRect: fillRoundRect,
    computeTrackLayout: computeTrackLayout,
    computeTargetCanvasHeight: computeTargetCanvasHeight,
    collectEpochBoundaries: collectEpochBoundaries,
    drawTrackBackdrop: drawTrackBackdrop,
    decodeBinaryFrame: decodeBinaryFrame,
    bakeChannelIntoTile: bakeChannelIntoTile
  };
})(window);
