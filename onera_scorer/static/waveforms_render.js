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
        zero: "#16181d", delta: "rgba(224, 165, 76, 0.42)",
        grid5s: "#16181d", epBound: "rgba(204,214,228,0.58)",
        epBoundHalo: "rgba(0,0,0,0.70)",
        epBoundOverlay: "rgba(204,214,228,0.58)",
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
        loupeBg: "rgba(6, 8, 12, 0.96)",
        loupeStripBg: "rgba(14, 18, 26, 0.97)",
        loupeBorder: "#33506e",
        loupeSep: "rgba(148, 163, 184, 0.18)",
        loupeZero: "rgba(148, 163, 184, 0.24)",
        loupeGrid: "rgba(148, 163, 184, 0.09)",
        loupeCrosshair: "rgba(212, 216, 222, 0.62)",
        loupeAnchor: "#89b4de",
        traces: { eeg: "#79a0c8", eog: "#64b0a4", emg: "#c47d85", ecg: "#789eb8", resp: "#63ab8c", misc: "#8c94a0" }
      };
    } else if (m === "night") {
      th = {
        _mode: "night",
        bg: "#0a0f17", text: "#a3b0c2", label: "#e8edf5", axis: "#758398",
        border: "#222e42", dragBorder: "#6ea4de",
        zero: "rgba(148, 168, 196, 0.16)", delta: "rgba(224, 165, 76, 0.42)",
        grid5s: "rgba(136, 172, 218, 0.10)", epBound: "rgba(206, 218, 234, 0.58)",
        epBoundHalo: "rgba(10, 15, 23, 0.70)",
        epBoundOverlay: "rgba(206, 218, 234, 0.58)",
        hlBg: "rgba(148, 168, 196, 0.025)", dragBg: "rgba(110, 164, 222, 0.16)",
        epHi: "#6ea4de", epMuted: "rgba(117, 131, 152, 0.85)",
        rmBg: "rgba(148, 168, 196, 0.12)", rmBgHot: "rgba(224, 99, 112, 0.22)",
        rmStroke: "#a3b0c2", rmStrokeHot: "#e06370",
        grip: "#758398", gripHot: "#e8edf5", dropBar: "#6ea4de",
        evLights: "rgba(104, 176, 140, 0.92)", evLightsBg: "rgba(19, 38, 31, 0.90)",
        evOther: "rgba(110, 164, 222, 0.92)", evOtherBg: "rgba(21, 36, 55, 0.90)",
        rulerFill: "rgba(110, 164, 222, 0.16)",
        rulerLine: "rgba(125, 179, 235, 0.92)",
        rulerVLine: "rgba(125, 179, 235, 0.66)",
        rulerBadgeBg: "rgba(14, 20, 31, 0.95)",
        rulerBadgeBorder: "#2f4f73",
        rulerBadgeFg: "#e8edf5",
        rulerBadgeSub: "#9ec7f0",
        rulerBadgeShadow: "rgba(0, 0, 0, 0.50)",
        loupeBg: "rgba(10, 15, 23, 0.96)",
        loupeStripBg: "rgba(18, 27, 42, 0.97)",
        loupeBorder: "#385a82",
        loupeSep: "rgba(148, 168, 196, 0.22)",
        loupeZero: "rgba(148, 168, 196, 0.26)",
        loupeGrid: "rgba(136, 172, 218, 0.11)",
        loupeCrosshair: "rgba(232, 237, 245, 0.64)",
        loupeAnchor: "#9ec7f0",
        traces: { eeg: "#93b4db", eog: "#78c2ad", emg: "#d9828c", ecg: "#94a3b8", resp: "#78c2ad", misc: "#94a3b8" }
      };
    } else {
      th = {
        _mode: "light",
        bg: "#ffffff", text: "#2c3440", label: "#1e242c", axis: "#5e6775",
        border: "#c5ccd6", dragBorder: "#4a6f94",
        zero: "rgba(140,148,160,0.40)", delta: "rgba(180, 118, 28, 0.44)",
        grid5s: "rgba(140,148,160,0.30)", epBound: "rgba(30,41,59,0.62)",
        epBoundHalo: "rgba(255,255,255,0.68)",
        epBoundOverlay: "rgba(30,41,59,0.64)",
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
        loupeBg: "rgba(255, 255, 255, 0.96)",
        loupeStripBg: "rgba(244, 247, 251, 0.97)",
        loupeBorder: "#7aa7d6",
        loupeSep: "rgba(148, 163, 184, 0.32)",
        loupeZero: "rgba(140, 148, 160, 0.44)",
        loupeGrid: "rgba(140, 148, 160, 0.18)",
        loupeCrosshair: "rgba(30, 41, 59, 0.54)",
        loupeAnchor: "#2364a8",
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

  var DEFAULT_AMP_SCALE_UV = 50;
  var EOG_MIN_AMP_UV = 100;

  /** Return true when `ch` represents an EOG channel (by classified type or standard EOG name). */
  function isEogChannel(ch) {
    if (!ch) return false;
    var ct = String(ch.type || "").toLowerCase();
    if (ct === "eog") return true;
    if (ct && ct !== "eeg") return false;
    var up = String(ch.name || "").toUpperCase().trim();
    if (!up) return false;
    if (up.indexOf("EOG") >= 0 || up.indexOf("LOC") >= 0 || up.indexOf("ROC") >= 0) return true;
    return /(?:^|[\s_\-])E[12](?:$|[\s_\-])/.test(up);
  }

  /**
   * Resolve effective half-scale amplitude (uV or native units) for channel `ch`.
   * EEG uses fixed `ampScale` (defaulting to ±50 uV); EOG uses `ampScale` with a fixed ±100 uV minimum floor;
   * EMG/ECG/resp/misc stay on their channel auto ylim.
   */
  function resolveEffectiveYlim(ch, ampScale, dataYlim) {
    var autoYl = (isFinite(dataYlim) && dataYlim > 0)
      ? Number(dataYlim)
      : ((ch && isFinite(ch.ylim) && ch.ylim > 0) ? Number(ch.ylim) : 100);
    if (!ch) return autoYl;
    var fixedAmp = (isFinite(ampScale) && ampScale > 0) ? Number(ampScale) : DEFAULT_AMP_SCALE_UV;
    if (isEogChannel(ch)) {
      return Math.max(fixedAmp, EOG_MIN_AMP_UV);
    }
    if (ch.type === "eeg") {
      return fixedAmp;
    }
    return autoYl;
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

  /** Format a signed cursor amplitude for the loupe readout strip. */
  function fmtSignedRulerAmp(val, isMicroVolt) {
    if (isMicroVolt && Math.abs(val) < 0.05) return "0.0 \u00b5V";
    if (!isMicroVolt && val === 0) return "0";
    return (val > 0 ? "+" : "\u2212") + fmtRulerAmp(val, isMicroVolt);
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
    if (opts.show75Guide && opts.chType === "eeg" && !opts.isEog && opts.yl > 37.5) {
      var dy37 = (37.5 / opts.yl) * (chH * 0.5);
      var yD1 = snapHalf(yMid - dy37), yD2 = snapHalf(yMid + dy37);
      targetCtx.strokeStyle = wt.delta;
      targetCtx.lineWidth = 1.0;
      targetCtx.setLineDash([5, 5]);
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
   * @param {number} ampScale - Fixed EEG/EOG half-scale (`uV`, defaulting to `50` uV; EOG floored at `100` uV).
   */
  function bakeChannelIntoTile(tctx, item, layout, winKey, tileW, targetW_dev, wt, ampScale) {
    var chIdx = item.idx;
    var c = item.ch;
    var entData = item.data;
    var rowIdx = layout.cols === 2 ? Math.floor(chIdx / 2) : chIdx;
    var yTop = layout.padT + rowIdx * (layout.chH + layout.gapY);
    var yMid = yTop + layout.chH / 2;
    var yl = resolveEffectiveYlim(c, ampScale, entData.ylim);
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

  /**
   * Sample a channel's decoded Int16 epoch buffer at exact time `tSec` (s) using linear interpolation.
   * For min/max EMG envelopes, interpolates both bounds and homes to the side closest to `refVal`.
   * @param {Function} getEpochEntry - Lookup returning `{ i16, isMinMax, encodeMax, ylim }` for 0-based epoch index.
   * @param {Object} chObj - Channel metadata object.
   * @param {number} totalSec - Recording total duration in seconds.
   * @param {number} nEp - Total number of 30 s epochs.
   * @param {number} tSec - Target time in seconds.
   * @param {number} [refVal] - Reference amplitude for choosing upper vs lower EMG envelope side.
   * @returns {{valid: boolean, t: number, v: number, lo?: number, hi?: number, isMinMax?: boolean}}
   */
  function sampleWaveformAtTime(getEpochEntry, chObj, totalSec, nEp, tSec, refVal) {
    var tot = (isFinite(totalSec) && totalSec > 0) ? totalSec : 30;
    var nEpSafe = Math.max(1, nEp || 1);
    var t = Math.max(0, Math.min(tot, Number(tSec) || 0));
    var ep = Math.max(0, Math.min(nEpSafe - 1, Math.floor(t / 30.0)));
    if (t >= (ep + 1) * 30.0 && ep < nEpSafe - 1) ep++;
    var locSec = Math.max(0, Math.min(30.0, t - ep * 30.0));
    var ent = getEpochEntry ? getEpochEntry(ep) : null;
    if (!ent || !ent.i16 || ent.i16.length < 2) {
      return { valid: false, t: t, v: 0 };
    }
    var arr = ent.i16;
    var scale = Number(ent.encodeMax || (chObj && (chObj.encodeMax || chObj.ylim)) || 100) / 32767.0;
    if (!ent.isMinMax) {
      var denom = Math.max(1, arr.length - 1);
      var fIdx = (locSec / 30.0) * denom;
      var i0 = Math.max(0, Math.min(arr.length - 1, Math.floor(fIdx)));
      var i1 = Math.min(arr.length - 1, i0 + 1);
      var frac = Math.max(0, Math.min(1, fIdx - i0));
      var val = (arr[i0] + (arr[i1] - arr[i0]) * frac) * scale;
      return { valid: true, t: t, v: val, isMinMax: false };
    }
    var nPairs = Math.floor(arr.length / 2);
    if (nPairs <= 0) return { valid: false, t: t, v: 0 };
    var fBin = (locSec / 30.0) * nPairs - 0.5;
    var p0 = Math.max(0, Math.min(nPairs - 1, Math.floor(fBin)));
    var p1 = Math.max(0, Math.min(nPairs - 1, p0 + 1));
    var bFrac = Math.max(0, Math.min(1, fBin - p0));
    var lo = (arr[p0 * 2] + (arr[p1 * 2] - arr[p0 * 2]) * bFrac) * scale;
    var hi = (arr[p0 * 2 + 1] + (arr[p1 * 2 + 1] - arr[p0 * 2 + 1]) * bFrac) * scale;
    var sideVal = (isFinite(refVal) && refVal >= 0.5 * (lo + hi)) ? hi : lo;
    return { valid: true, t: t, v: sideVal, lo: lo, hi: hi, isMinMax: true };
  }

  /** Compute closest point `(x, y)` and squared Euclidean distance from `(px, py)` to segment `(x0, y0)-(x1, y1)`. */
  function closestPointOnSegment(px, py, x0, y0, x1, y1) {
    var dx = x1 - x0;
    var dy = y1 - y0;
    var lenSq = dx * dx + dy * dy;
    var u = lenSq > 1e-12 ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / lenSq)) : 0;
    var qx = x0 + u * dx;
    var qy = y0 + u * dy;
    var ex = px - qx;
    var ey = py - qy;
    return { u: u, x: qx, y: qy, distSq: ex * ex + ey * ey };
  }

  /** Scan polyline segments in `pts` within `±searchPx` horizontally for the closest 2D point to `(effPx, effPy)`. */
  function findClosestSegmentPoint(pts, getVal, effPx, effPy, searchPx, yTop, yBot, timeToX, valToYRaw, best) {
    if (pts.length < 2) return best;
    var xMin = effPx - searchPx - 1;
    var xMax = effPx + searchPx + 1;
    var xPrev = timeToX(pts[0].t);
    var vPrev = getVal(pts[0]);
    var yPrev = valToYRaw(vPrev);
    for (var i = 1; i < pts.length; i++) {
      var xCur = timeToX(pts[i].t);
      var vCur = getVal(pts[i]);
      var yCur = valToYRaw(vCur);
      if (Math.max(xPrev, xCur) >= xMin && Math.min(xPrev, xCur) <= xMax) {
        var seg = closestPointOnSegment(effPx, effPy, xPrev, yPrev, xCur, yCur);
        if (seg.y >= yTop - 1 && seg.y <= yBot + 1 && (!best || seg.distSq < best.distSq)) {
          best = {
            distSq: seg.distSq,
            t: pts[i - 1].t + seg.u * (pts[i].t - pts[i - 1].t),
            v: vPrev + seg.u * (vCur - vPrev),
            x: seg.x,
            y: seg.y
          };
        }
      }
      xPrev = xCur;
      vPrev = vCur;
      yPrev = yCur;
    }
    return best;
  }

  /** Scan `pts` in `[tWin0, tWin1]` for a prominent local peak or trough right under `(effPx, effPy)` within `activeRadius`. */
  function findBestExtremum(pts, getVal, kind, tWin0, tWin1, shoulderSec, minProm, effPx, effPy, peakPrefPx, activeRadius, yTop, yBot, timeToX, valToYRaw, bestExt) {
    var n = pts.length;
    if (n < 3) return bestExt;
    var dtSpan = Math.max(1e-6, pts[n - 1].t - pts[0].t);
    var dtStep = dtSpan / Math.max(1, n - 1);
    var shoulderN = Math.max(1, Math.round(shoulderSec / Math.max(1e-6, dtStep)));
    var isPeak = (kind === "peak");

    for (var i = 1; i < n - 1; i++) {
      var val = getVal(pts[i]);
      var r = i;
      while (r + 1 < n - 1 && getVal(pts[r + 1]) === val) r++;
      var leftNeighbor = getVal(pts[i - 1]);
      var rightNeighbor = getVal(pts[r + 1]);
      var isExt = isPeak
        ? (val > leftNeighbor && val > rightNeighbor)
        : (val < leftNeighbor && val < rightNeighbor);
      if (isExt) {
        var midIdx = (i + r) >> 1;
        var candT = pts[midIdx].t;
        if (candT >= tWin0 && candT <= tWin1) {
          var lStart = Math.max(0, i - shoulderN);
          var rEnd = Math.min(n - 1, r + shoulderN);
          var leftExt = leftNeighbor;
          for (var li = i - 2; li >= lStart; li--) {
            var lv = getVal(pts[li]);
            if (isPeak ? (lv < leftExt) : (lv > leftExt)) leftExt = lv;
          }
          var rightExt = rightNeighbor;
          for (var ri = r + 2; ri <= rEnd; ri++) {
            var rv = getVal(pts[ri]);
            if (isPeak ? (rv < rightExt) : (rv > rightExt)) rightExt = rv;
          }
          var prom = isPeak ? Math.min(val - leftExt, val - rightExt) : Math.min(leftExt - val, rightExt - val);
          if (prom >= minProm) {
            var extX = timeToX(candT);
            var extY = valToYRaw(val);
            if (extY >= yTop - 0.5 && extY <= yBot + 0.5 &&
                Math.abs(extX - effPx) <= peakPrefPx) {
              var distToExt = Math.hypot(extX - effPx, extY - effPy);
              if (distToExt <= activeRadius && (!bestExt || distToExt < bestExt.score)) {
                bestExt = { t: candT, v: val, x: extX, y: extY, kind: kind, score: distToExt };
              }
            }
          }
        }
      }
      i = r;
    }
    return bestExt;
  }

  /**
   * Resolve free 2D Ruler coordinates `(x, y)` and `(t, v)` with tight 2D proximity homing to nearby waveform segments.
   * Outside the proximity radius (or when bypassed via Alt), returns the exact free `(effPx, effPy)` point.
   * @param {Object} opts - `{ getEpochEntry, chObj, tb, vs, ws, totalSec, nEp, yl, effPx, effPy, bypassSnap, wasSnapped, searchPx, snapInPx, snapOutPx, peakPrefPx }`.
   * @returns {{valid: boolean, snapped: boolean, snappedKind: (string|null), t: number, v: number, x: number, y: number, distPx: number}}
   */
  function resolveWaveformSnap(opts) {
    var tb = opts.tb;
    var chObj = opts.chObj;
    var vs = opts.vs;
    var ws = Math.max(1e-6, opts.ws);
    var tot = (isFinite(opts.totalSec) && opts.totalSec > 0) ? opts.totalSec : 30;
    var nEpSafe = Math.max(1, opts.nEp || 1);
    var yl = Math.max(1e-12, opts.yl || 100);
    var searchPx = (opts.searchPx > 0) ? opts.searchPx : 5.0;
    var snapInPx = (opts.snapInPx > 0) ? opts.snapInPx : 3.5;
    var snapOutPx = (opts.snapOutPx > 0) ? opts.snapOutPx : Math.max(snapInPx + 1.0, 5.0);
    var peakPrefPx = (opts.peakPrefPx > 0) ? opts.peakPrefPx : 2.0;

    var clampX = function (x) {
      return Math.max(tb.plot.x, Math.min(tb.plot.x + tb.plot.w, x));
    };
    var effPx = clampX(opts.effPx);
    var rawYIn = isFinite(opts.effPy) ? opts.effPy : opts.rawPy;
    var effPy = Math.max(tb.yTop, Math.min(tb.yBot, isFinite(rawYIn) ? rawYIn : (tb.yTop + tb.chH * 0.5)));
    var tFree = Math.max(0, Math.min(tot, vs + ((effPx - tb.plot.x) / Math.max(1, tb.plot.w)) * ws));
    var yMid = tb.yTop + tb.chH * 0.5;
    var halfH = Math.max(1, tb.chH * 0.5);
    var vFree = ((yMid - effPy) / halfH) * yl;

    var freeResult = function (distPx) {
      return { valid: true, snapped: false, snappedKind: null, t: tFree, v: vFree, x: effPx, y: effPy, distPx: distPx };
    };

    if (opts.bypassSnap || opts.bypassExtrema) {
      return freeResult(Infinity);
    }

    var activeRadius = opts.wasSnapped ? snapOutPx : snapInPx;
    var activeRadiusSq = activeRadius * activeRadius;
    var timeToX = function (t) {
      return tb.plot.x + ((t - vs) / ws) * tb.plot.w;
    };
    var valToYRaw = function (v) {
      return yMid - (v / yl) * halfH;
    };
    var valToYClamped = function (v) {
      return Math.max(tb.yTop, Math.min(tb.yBot, valToYRaw(v)));
    };

    var dtSearch = (searchPx / Math.max(1, tb.plot.w)) * ws;
    var tWin0 = Math.max(0, Math.max(vs, tFree - dtSearch));
    var tWin1 = Math.min(tot, Math.min(vs + ws, tFree + dtSearch));
    var shoulderSec = Math.max(0.22, Math.min(0.45, dtSearch * 1.5));
    var minProm = (1.5 / halfH) * yl;
    var tScan0 = Math.max(0, tWin0 - shoulderSec);
    var tScan1 = Math.min(tot, tWin1 + shoulderSec);
    var ep0 = Math.max(0, Math.floor(tScan0 / 30.0));
    var ep1 = Math.min(nEpSafe - 1, Math.floor(Math.max(tScan0, tScan1 - 1e-6) / 30.0));

    var smoothPts = [];
    var mmPts = [];
    var prevSmoothEp = -999;
    for (var ep = ep0; ep <= ep1; ep++) {
      var ent = opts.getEpochEntry ? opts.getEpochEntry(ep) : null;
      if (!ent || !ent.i16 || ent.i16.length < 2) continue;
      var arr = ent.i16;
      var epStart = ep * 30.0;
      var loc0 = Math.max(0.0, tScan0 - epStart);
      var loc1 = Math.min(30.0, tScan1 - epStart);
      if (loc1 < loc0) continue;
      var scale = Number(ent.encodeMax || (chObj && (chObj.encodeMax || chObj.ylim)) || yl) / 32767.0;

      if (ent.isMinMax) {
        var nPairs = Math.floor(arr.length / 2);
        if (nPairs <= 0) continue;
        var p0 = Math.max(0, Math.floor((loc0 / 30.0) * nPairs) - 1);
        var p1 = Math.min(nPairs - 1, Math.ceil((loc1 / 30.0) * nPairs) + 1);
        for (var pIdx = p0; pIdx <= p1; pIdx++) {
          mmPts.push({
            t: epStart + ((pIdx + 0.5) / nPairs) * 30.0,
            lo: arr[pIdx * 2] * scale,
            hi: arr[pIdx * 2 + 1] * scale
          });
        }
      } else {
        var denom = Math.max(1, arr.length - 1);
        var i0 = Math.max(0, Math.floor((loc0 / 30.0) * denom) - 1);
        var i1 = Math.min(arr.length - 1, Math.ceil((loc1 / 30.0) * denom) + 1);
        var isCont = (ep === prevSmoothEp + 1 && i0 === 0 && smoothPts.length > 0);
        var kStart = isCont ? 1 : i0;
        for (var k = kStart; k <= i1; k++) {
          smoothPts.push({
            t: epStart + (k / denom) * 30.0,
            v: arr[k] * scale
          });
        }
        prevSmoothEp = ep;
      }
    }

    var best = null;
    if (smoothPts.length >= 2) {
      best = findClosestSegmentPoint(smoothPts, function (pt) { return pt.v; }, effPx, effPy, searchPx, tb.yTop, tb.yBot, timeToX, valToYRaw, best);
    }
    if (mmPts.length >= 2) {
      best = findClosestSegmentPoint(mmPts, function (pt) { return pt.hi; }, effPx, effPy, searchPx, tb.yTop, tb.yBot, timeToX, valToYRaw, best);
      best = findClosestSegmentPoint(mmPts, function (pt) { return pt.lo; }, effPx, effPy, searchPx, tb.yTop, tb.yBot, timeToX, valToYRaw, best);
    }

    if (!best || best.distSq > activeRadiusSq) {
      return freeResult(best ? Math.sqrt(best.distSq) : Infinity);
    }

    var bestExt = null;
    if (best.distSq <= snapInPx * snapInPx) {
      if (smoothPts.length >= 3) {
        var getSmoothV = function (pt) { return pt.v; };
        bestExt = findBestExtremum(smoothPts, getSmoothV, "peak", tWin0, tWin1, shoulderSec, minProm, effPx, effPy, peakPrefPx, snapInPx, tb.yTop, tb.yBot, timeToX, valToYRaw, bestExt);
        bestExt = findBestExtremum(smoothPts, getSmoothV, "trough", tWin0, tWin1, shoulderSec, minProm, effPx, effPy, peakPrefPx, snapInPx, tb.yTop, tb.yBot, timeToX, valToYRaw, bestExt);
      }
      if (mmPts.length >= 3) {
        bestExt = findBestExtremum(mmPts, function (pt) { return pt.hi; }, "peak", tWin0, tWin1, shoulderSec, minProm, effPx, effPy, peakPrefPx, snapInPx, tb.yTop, tb.yBot, timeToX, valToYRaw, bestExt);
        bestExt = findBestExtremum(mmPts, function (pt) { return pt.lo; }, "trough", tWin0, tWin1, shoulderSec, minProm, effPx, effPy, peakPrefPx, snapInPx, tb.yTop, tb.yBot, timeToX, valToYRaw, bestExt);
      }
    }

    if (bestExt) {
      return {
        valid: true,
        snapped: true,
        snappedKind: bestExt.kind,
        t: Math.max(0, Math.min(tot, bestExt.t)),
        v: bestExt.v,
        x: clampX(bestExt.x),
        y: valToYClamped(bestExt.v),
        distPx: Math.hypot(bestExt.x - effPx, bestExt.y - effPy)
      };
    }

    return {
      valid: true,
      snapped: true,
      snappedKind: "trace",
      t: Math.max(0, Math.min(tot, best.t)),
      v: best.v,
      x: clampX(best.x),
      y: valToYClamped(best.v),
      distPx: Math.sqrt(best.distSq)
    };
  }

  /**
   * Choose a crisp non-overlapping canvas rectangle `{x, y, w, h}` for the 3x loupe around cursor `(cx, cy)`,
   * avoiding `avoidRect` (such as the main measurement readout pill) whenever possible.
   */
  function computeLoupeRect(cx, cy, loupeW, loupeH, W, H, avoidRect) {
    var margin = 6;
    var offX = 20;
    var offY = 18;
    var pad = 6;
    var maxX = Math.max(margin, W - loupeW - margin);
    var maxY = Math.max(margin, H - loupeH - margin);
    var clampRect = function (x, y) {
      return {
        x: Math.round(Math.max(margin, Math.min(maxX, x))),
        y: Math.round(Math.max(margin, Math.min(maxY, y)))
      };
    };

    var cands = [
      clampRect(cx + offX, cy - offY - loupeH),
      clampRect(cx + offX, cy + offY),
      clampRect(cx - offX - loupeW, cy - offY - loupeH),
      clampRect(cx - offX - loupeW, cy + offY)
    ];
    if (avoidRect) {
      cands.push(
        clampRect(cx + offX, avoidRect.y + avoidRect.h + pad),
        clampRect(cx - offX - loupeW, avoidRect.y + avoidRect.h + pad),
        clampRect(cx + offX, avoidRect.y - loupeH - pad),
        clampRect(cx - offX - loupeW, avoidRect.y - loupeH - pad),
        clampRect(avoidRect.x + avoidRect.w + pad, cy - loupeH * 0.5),
        clampRect(avoidRect.x - loupeW - pad, cy - loupeH * 0.5),
        clampRect(avoidRect.x + avoidRect.w + pad, avoidRect.y),
        clampRect(avoidRect.x - loupeW - pad, avoidRect.y)
      );
    }

    var best = cands[0];
    var bestScore = Infinity;
    for (var i = 0; i < cands.length; i++) {
      var c = cands[i];
      var score = i * 2 + 0.04 * Math.hypot(c.x + loupeW * 0.5 - cx, c.y + loupeH * 0.5 - cy);
      if (avoidRect) {
        var ax0 = avoidRect.x - 4;
        var ay0 = avoidRect.y - 4;
        var ax1 = avoidRect.x + avoidRect.w + 4;
        var ay1 = avoidRect.y + avoidRect.h + 4;
        var ox = Math.max(0, Math.min(c.x + loupeW, ax1) - Math.max(c.x, ax0));
        var oy = Math.max(0, Math.min(c.y + loupeH, ay1) - Math.max(c.y, ay0));
        if (ox > 0 && oy > 0) {
          score += 10000 + ox * oy;
        }
      }
      if (cx >= c.x - 8 && cx <= c.x + loupeW + 8 && cy >= c.y - 8 && cy <= c.y + loupeH + 8) {
        score += 2000;
      }
      if (score < bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return { x: best.x, y: best.y, w: loupeW, h: loupeH };
  }

  /**
   * Render a crisp 3x vector loupe magnifier near the cursor in Ruler mode, re-drawing raw Int16 samples
   * and mirroring any active or completed Ruler selection on the hovered lane.
   * @param {CanvasRenderingContext2D} ctx
   * @param {Object} opts - `{ wt, W, H, cx, cy, tb, ch, yl, ws, tCur, vCur, totalSec, nEp, show75Guide, entries, dragRuler, rulerSelection, avoidRect, zoom, precisionActive, snapped, snappedKind, bypassSnap, bypassExtrema }`.
   */
  function drawRulerLoupe(ctx, opts) {
    var wt = opts.wt;
    var W = opts.W;
    var H = opts.H;
    var cx = opts.cx;
    var cy = opts.cy;
    var tb = opts.tb;
    var ch = opts.ch;
    var yl = opts.yl;
    var ws = opts.ws;
    var tCur = opts.tCur;
    var vCur = opts.vCur;
    if (!wt || !tb || !ch || W <= 0 || H <= 0) return;

    var loupeW = Math.min(198, Math.max(132, W - 12));
    var stripH = 22;
    var loupeH = Math.min(114, Math.max(82, H - 12));
    var vpH = Math.max(48, loupeH - stripH);
    var radius = 7;
    var zoom = opts.zoom || 3.0;

    var lRect = computeLoupeRect(cx, cy, loupeW, loupeH, W, H, opts.avoidRect || null);
    var lx = lRect.x;
    var ly = lRect.y;

    var pxPerSec = (tb.plot.w / Math.max(1e-6, ws)) * zoom;
    var pxPerUnit = ((tb.chH * 0.5) / Math.max(1e-12, yl)) * zoom;
    var lCx = lx + loupeW * 0.5;
    var lCy = ly + vpH * 0.5;
    var toLX = function (t) { return lCx + (t - tCur) * pxPerSec; };
    var toLY = function (v) { return lCy - (v - vCur) * pxPerUnit; };
    var halfSpanSec = (loupeW * 0.5) / Math.max(1e-6, pxPerSec);
    var tStart = tCur - halfSpanSec;
    var tEnd = tCur + halfSpanSec;

    ctx.save();

    // 1. Rounded drop shadow + near-opaque theme background
    ctx.save();
    ctx.shadowColor = wt.rulerBadgeShadow;
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 3;
    fillRoundRect(ctx, lx, ly, loupeW, loupeH, radius);
    ctx.fillStyle = wt.loupeBg;
    ctx.fill();
    ctx.restore();

    // 2. Clip everything inside outer rounded box
    ctx.save();
    fillRoundRect(ctx, lx, ly, loupeW, loupeH, radius);
    ctx.clip();

    // 3. Viewport sub-clip
    ctx.save();
    ctx.beginPath();
    ctx.rect(lx, ly, loupeW, vpH);
    ctx.clip();

    // Faint vertical sub-grid + 30 s epoch boundaries
    var gridStep = pxPerSec >= 70 ? 0.5 : (pxPerSec >= 26 ? 1.0 : 5.0);
    var g0 = Math.ceil(tStart / gridStep) * gridStep;
    ctx.strokeStyle = wt.loupeGrid;
    ctx.lineWidth = 0.75;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    for (var gs = g0; gs <= tEnd + 1e-6; gs += gridStep) {
      if (gs < 0) continue;
      if (Math.abs(gs % 30.0) < 0.02 || Math.abs((gs % 30.0) - 30.0) < 0.02) continue;
      var gx = snapHalf(toLX(gs));
      if (gx < lx - 1 || gx > lx + loupeW + 1) continue;
      ctx.moveTo(gx, ly);
      ctx.lineTo(gx, ly + vpH);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    var epBnd0 = Math.ceil(Math.max(0, tStart) / 30.0) * 30.0;
    ctx.strokeStyle = wt.epBound;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (var eb = epBnd0; eb <= tEnd + 1e-6; eb += 30.0) {
      var ebx = snapHalf(toLX(eb));
      if (ebx >= lx - 1 && ebx <= lx + loupeW + 1) {
        ctx.moveTo(ebx, ly);
        ctx.lineTo(ebx, ly + vpH);
      }
    }
    ctx.stroke();

    // Zero baseline
    var yZero = toLY(0);
    if (yZero >= ly - 1 && yZero <= ly + vpH + 1) {
      var yZeroSnap = snapHalf(yZero);
      ctx.strokeStyle = wt.loupeZero;
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.moveTo(lx, yZeroSnap);
      ctx.lineTo(lx + loupeW, yZeroSnap);
      ctx.stroke();
    }

    // 75 uV Guide lines (±37.5 uV) on EEG lanes when enabled
    if (opts.show75Guide && ch.type === "eeg" && !isEogChannel(ch)) {
      var yP37 = toLY(37.5);
      var yM37 = toLY(-37.5);
      var hasP37 = (yP37 >= ly - 1 && yP37 <= ly + vpH + 1);
      var hasM37 = (yM37 >= ly - 1 && yM37 <= ly + vpH + 1);
      if (hasP37 || hasM37) {
        ctx.strokeStyle = wt.delta;
        ctx.lineWidth = 1.0;
        ctx.setLineDash([5, 5]);
        ctx.beginPath();
        if (hasP37) {
          var syP = snapHalf(yP37);
          ctx.moveTo(lx, syP);
          ctx.lineTo(lx + loupeW, syP);
        }
        if (hasM37) {
          var syM = snapHalf(yM37);
          ctx.moveTo(lx, syM);
          ctx.lineTo(lx + loupeW, syM);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // Mirror active or completed Ruler selection band, boundaries, and amplitude guides if on this lane
    var dragRuler = opts.dragRuler || null;
    var sel = opts.rulerSelection || dragRuler;
    var ax = 0, ay = 0, bx = 0, by = 0;
    if (sel) {
      ax = toLX(sel.t0);
      ay = toLY(sel.v0);
      bx = toLX(sel.t1);
      by = toLY(sel.v1);
      var minSelX = Math.min(ax, bx);
      var maxSelX = Math.max(ax, bx);
      var bandX0 = Math.max(lx, minSelX);
      var bandX1 = Math.min(lx + loupeW, maxSelX);
      if (bandX1 > bandX0 + 0.5) {
        ctx.fillStyle = wt.rulerFill;
        ctx.fillRect(bandX0, ly, bandX1 - bandX0, vpH);
      }
      if (ax >= lx - 2 && ax <= lx + loupeW + 2) {
        var sax = snapHalf(ax);
        ctx.strokeStyle = wt.rulerLine;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(sax, ly);
        ctx.lineTo(sax, ly + vpH);
        ctx.stroke();
      }
      if (Math.abs(bx - ax) >= 1.5 && bx >= lx - 2 && bx <= lx + loupeW + 2) {
        var sbx = snapHalf(bx);
        ctx.strokeStyle = wt.rulerLine;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        if (dragRuler) {
          ctx.moveTo(sbx, ly);
          ctx.lineTo(sbx, Math.max(ly, lCy - 3.5));
          ctx.moveTo(sbx, Math.min(ly + vpH, lCy + 3.5));
          ctx.lineTo(sbx, ly + vpH);
        } else {
          ctx.moveTo(sbx, ly);
          ctx.lineTo(sbx, ly + vpH);
        }
        ctx.stroke();
      }
      if (Math.abs(by - ay) >= 2.5) {
        var hLeft, hRight;
        if (maxSelX - minSelX >= 24) {
          hLeft = Math.max(lx, minSelX);
          hRight = Math.min(lx + loupeW, maxSelX);
        } else {
          var hCxL = (ax + bx) * 0.5;
          hLeft = Math.max(lx, Math.min(lx + loupeW - 36, hCxL - 18));
          hRight = Math.min(lx + loupeW, hLeft + 36);
        }
        if (hRight > hLeft + 1) {
          ctx.save();
          ctx.strokeStyle = wt.rulerVLine;
          ctx.lineWidth = 1.0;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          if (ay >= ly - 2 && ay <= ly + vpH + 2) {
            var say = snapHalf(ay);
            ctx.moveTo(hLeft, say);
            ctx.lineTo(hRight, say);
          }
          if (by >= ly - 2 && by <= ly + vpH + 2) {
            var sby = snapHalf(by);
            ctx.moveTo(hLeft, sby);
            ctx.lineTo(hRight, sby);
          }
          if (Math.abs(sel.t1 - sel.t0) < 0.01 && ax >= lx - 2 && ax <= lx + loupeW + 2) {
            var vConX = snapHalf(ax);
            ctx.moveTo(vConX, Math.max(ly, Math.min(ay, by)));
            ctx.lineTo(vConX, Math.min(ly + vpH, Math.max(ay, by)));
          }
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      }
      if (dragRuler && Math.hypot(ax - bx, ay - by) >= 4) {
        ctx.save();
        ctx.strokeStyle = wt.rulerVLine;
        ctx.lineWidth = 1.0;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }
    }

    // Re-draw vector-sharp waveform samples from cached epoch Int16 arrays
    var entries = opts.entries || [];
    var traceCol = wt.traces[ch.type] || ch.color || wt.traces.misc;
    if (entries.length) {
      var prevEp = -999;
      var hasOpenSmooth = false;
      for (var ei = 0; ei < entries.length; ei++) {
        var entWrap = entries[ei];
        var ep = entWrap.ep;
        var ent = entWrap.data;
        if (!ent || !ent.i16 || ent.i16.length < 2) continue;
        var arr = ent.i16;
        var epStart = ep * 30.0;
        var loc0 = Math.max(0.0, tStart - epStart);
        var loc1 = Math.min(30.0, tEnd - epStart);
        if (loc1 < loc0) continue;
        var scale = Number(ent.encodeMax || ch.encodeMax || yl) / 32767.0;

        if (ent.isMinMax) {
          if (hasOpenSmooth) {
            ctx.stroke();
            hasOpenSmooth = false;
          }
          var nPairs = Math.floor(arr.length / 2);
          if (nPairs <= 0) continue;
          var p0 = Math.max(0, Math.floor((loc0 / 30.0) * nPairs) - 1);
          var p1 = Math.min(nPairs - 1, Math.ceil((loc1 / 30.0) * nPairs) + 1);
          ctx.strokeStyle = traceCol;
          ctx.lineWidth = 1.0;
          ctx.lineJoin = "bevel";
          ctx.lineCap = "butt";
          ctx.beginPath();
          for (var pIdx = p0; pIdx <= p1; pIdx++) {
            var tp = epStart + ((pIdx + 0.5) / nPairs) * 30.0;
            var pxM = toLX(tp);
            var yLo = toLY(arr[pIdx * 2] * scale);
            var yHi = toLY(arr[pIdx * 2 + 1] * scale);
            if (pIdx === p0) ctx.moveTo(pxM, yLo);
            else ctx.lineTo(pxM, yLo);
            if (yHi !== yLo) ctx.lineTo(pxM, yHi);
          }
          ctx.stroke();
          prevEp = -999;
        } else {
          var denom = Math.max(1, arr.length - 1);
          var i0 = Math.max(0, Math.floor((loc0 / 30.0) * denom) - 1);
          var i1 = Math.min(arr.length - 1, Math.ceil((loc1 / 30.0) * denom) + 1);
          if (i1 < i0) continue;
          var isCont = hasOpenSmooth && ep === prevEp + 1 && i0 === 0;
          if (!isCont) {
            if (hasOpenSmooth) ctx.stroke();
            ctx.strokeStyle = traceCol;
            ctx.lineWidth = 1.25;
            ctx.lineJoin = "round";
            ctx.lineCap = "round";
            ctx.beginPath();
            hasOpenSmooth = true;
          }
          var kStart = isCont ? 1 : i0;
          if (isCont && i1 < 1) {
            prevEp = ep;
            continue;
          }
          for (var k = kStart; k <= i1; k++) {
            var tk = epStart + (k / denom) * 30.0;
            var sx = toLX(tk);
            var sy = toLY(arr[k] * scale);
            if (!isCont && k === i0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          }
          prevEp = ep;
        }
      }
      if (hasOpenSmooth) ctx.stroke();
    }

    // Anchor dots/snap rings for mirrored Point A (and Point B when hovering a completed measurement)
    if (sel) {
      var drawMirroredAnchor = function (px, py, isAncSnapped, ancSnapKind) {
        if (px < lx - 8 || px > lx + loupeW + 8 || py < ly - 8 || py > ly + vpH + 8) return;
        if (isAncSnapped || ancSnapKind === "peak" || ancSnapKind === "trough" || ancSnapKind === "trace") {
          ctx.save();
          ctx.globalAlpha = (ancSnapKind === "peak" || ancSnapKind === "trough") ? 0.92 : 0.74;
          ctx.strokeStyle = wt.loupeAnchor;
          ctx.lineWidth = 1.15;
          ctx.beginPath();
          ctx.arc(px, py, 5.0, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();

          ctx.fillStyle = wt.loupeAnchor;
          ctx.strokeStyle = wt.loupeBg;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(px, py, 2.4, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillStyle = wt.loupeAnchor;
          ctx.strokeStyle = wt.loupeBg;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(px, py, 2.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      };
      drawMirroredAnchor(ax, ay, Boolean(sel.snapped0), sel.snapKind0);
      if (!dragRuler && (Math.abs(bx - ax) >= 1.5 || Math.abs(by - ay) >= 1.5)) {
        drawMirroredAnchor(bx, by, Boolean(sel.snapped1), sel.snapKind1);
      }
    }

    var isSnapped = Boolean(opts.snapped || opts.snappedKind === "peak" || opts.snappedKind === "trough" || opts.snappedKind === "trace");
    var isBypassed = Boolean(opts.bypassSnap || opts.bypassExtrema);
    var scx = snapHalf(lCx);
    var scy = snapHalf(lCy);
    var gap = 3.5;
    ctx.lineWidth = 0.9;
    ctx.strokeStyle = wt.loupeCrosshair;
    ctx.beginPath();
    ctx.moveTo(lx, scy);
    ctx.lineTo(scx - gap, scy);
    ctx.moveTo(scx + gap, scy);
    ctx.lineTo(lx + loupeW, scy);
    ctx.moveTo(scx, ly);
    ctx.lineTo(scx, scy - gap);
    ctx.moveTo(scx, scy + gap);
    ctx.lineTo(scx, ly + vpH);
    ctx.stroke();

    if (isSnapped) {
      var snapCol = dragRuler ? wt.rulerLine : wt.loupeAnchor;
      ctx.save();
      ctx.globalAlpha = 0.88;
      ctx.strokeStyle = snapCol;
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.arc(lCx, lCy, 4.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = snapCol;
      ctx.strokeStyle = wt.loupeBg;
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.arc(lCx, lCy, 2.0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillStyle = wt.loupeCrosshair;
      ctx.beginPath();
      ctx.arc(lCx, lCy, 1.1, 0, Math.PI * 2);
      ctx.fill();
    }

    // Subtle precision badge / hint in top-left of viewport
    if (opts.precisionActive) {
      ctx.font = "700 8px sans-serif";
      var pTxt = "Precision";
      var pW = Math.ceil(ctx.measureText(pTxt).width) + 10;
      var pH = 13;
      var pX = lx + 5;
      var pY = ly + 4;
      fillRoundRect(ctx, pX, pY, pW, pH, 3);
      ctx.fillStyle = wt.loupeStripBg;
      ctx.fill();
      ctx.strokeStyle = wt.rulerBadgeBorder;
      ctx.lineWidth = 0.9;
      ctx.stroke();
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = (wt._mode === "light") ? wt.rulerBadgeFg : wt.rulerBadgeSub;
      ctx.fillText(pTxt, pX + 5, pY + pH * 0.5 + 0.5);
    } else {
      ctx.font = "600 8px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillStyle = wt.axis;
      ctx.fillText("Shift: precision", lx + 5, ly + 4);
    }

    // Subtle zoom badge (with Alt free-aim indicator when active)
    ctx.font = "700 8.5px sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    ctx.fillStyle = wt.axis;
    ctx.fillText((isBypassed ? "Free \u00b7 " : "") + zoom + "\u00d7", lx + loupeW - 5, ly + 4);

    ctx.restore(); // end viewport sub-clip

    // 4. Bottom compact readout strip
    var stripY = ly + vpH;
    ctx.fillStyle = wt.loupeStripBg;
    ctx.fillRect(lx, stripY, loupeW, stripH);
    ctx.strokeStyle = wt.loupeSep;
    ctx.lineWidth = 1.0;
    var sepY = snapHalf(stripY);
    ctx.beginPath();
    ctx.moveTo(lx, sepY);
    ctx.lineTo(lx + loupeW, sepY);
    ctx.stroke();

    var isMicroVolt = (ch.type === "eeg" || ch.type === "eog" || ch.type === "emg" || ch.type === "ecg");
    var leftTxt, rightTxt;
    if (dragRuler) {
      leftTxt = "\u0394t " + Math.abs(dragRuler.t1 - dragRuler.t0).toFixed(2) + " s";
      rightTxt = "\u0394V " + fmtRulerAmp(Math.abs(dragRuler.v1 - dragRuler.v0), isMicroVolt);
    } else {
      var nEpMax = Math.max(0, (opts.nEp || 1) - 1);
      var epForT = Math.max(0, Math.min(nEpMax, Math.floor(Math.max(0, tCur) / 30.0)));
      var secInEp = Math.max(0, Math.min(30.0, tCur - epForT * 30.0));
      leftTxt = fmtSignedRulerAmp(vCur, isMicroVolt);
      rightTxt = secInEp.toFixed(2) + " s";
    }
    var sepTxt = " \u00b7 ";
    ctx.font = "700 9.5px sans-serif";
    var lw = ctx.measureText(leftTxt).width;
    var sw = ctx.measureText(sepTxt).width;
    var rw = ctx.measureText(rightTxt).width;
    var totW = lw + sw + rw;
    var tx = lx + (loupeW - totW) * 0.5;
    var ty = stripY + stripH * 0.5 + 0.5;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = wt.rulerBadgeFg;
    ctx.fillText(leftTxt, tx, ty);
    ctx.fillStyle = wt.rulerBadgeSub;
    ctx.fillText(sepTxt, tx + lw, ty);
    ctx.fillStyle = wt.rulerBadgeFg;
    ctx.fillText(rightTxt, tx + lw + sw, ty);

    ctx.restore(); // end outer rounded clip

    // 5. Crisp 1.0 px outer border
    fillRoundRect(ctx, lx + 0.5, ly + 0.5, loupeW - 1, loupeH - 1, radius);
    ctx.strokeStyle = wt.loupeBorder;
    ctx.lineWidth = 1.0;
    ctx.stroke();

    ctx.restore();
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
    DEFAULT_AMP_SCALE_UV: DEFAULT_AMP_SCALE_UV,
    EOG_MIN_AMP_UV: EOG_MIN_AMP_UV,
    isEogChannel: isEogChannel,
    resolveEffectiveYlim: resolveEffectiveYlim,
    fmtRulerAmp: fmtRulerAmp,
    fmtSignedRulerAmp: fmtSignedRulerAmp,
    fillRoundRect: fillRoundRect,
    computeTrackLayout: computeTrackLayout,
    computeTargetCanvasHeight: computeTargetCanvasHeight,
    collectEpochBoundaries: collectEpochBoundaries,
    drawTrackBackdrop: drawTrackBackdrop,
    decodeBinaryFrame: decodeBinaryFrame,
    bakeChannelIntoTile: bakeChannelIntoTile,
    sampleWaveformAtTime: sampleWaveformAtTime,
    resolveWaveformSnap: resolveWaveformSnap,
    computeLoupeRect: computeLoupeRect,
    drawRulerLoupe: drawRulerLoupe
  };
})(window);
