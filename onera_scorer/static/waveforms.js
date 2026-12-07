/* High-FPS Offscreen Epoch Tile Caching + Async Binary Streaming Waveform Inspector */
(function () {
  "use strict";

  var EPOCH_LRU_MAX = 1800;
  var TILE_LRU_MAX = 64;

  function createLRU(maxSize, onEvict) {
    var map = new Map();
    return {
      get: function (key) {
        if (!map.has(key)) return undefined;
        var val = map.get(key);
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

  function createWaveformsController(opts) {
    var cv = document.getElementById("onera_wave_canvas");
    var wrapEl = document.getElementById("onera_wave_wrap");
    var b1 = document.getElementById("onera_cols_1");
    var b2 = document.getElementById("onera_cols_2");
    var guide75Btn = document.getElementById("onera_guide75_btn");
    var rulerBtn = document.getElementById("onera_ruler_btn");
    var w30 = document.getElementById("onera_win_30");
    var w60 = document.getElementById("onera_win_60");
    var w90 = document.getElementById("onera_win_90");
    var ampSel = document.getElementById("onera_amp_scale");
    var ampAutoOpt = ampSel ? ampSel.querySelector('option[value="0"]') : null;
    var addSel = document.getElementById("onera_add_ch_select");
    var titleEl = document.getElementById("onera_wave_title");

    var ctx = cv ? cv.getContext("2d") : null;
    function normTheme(t) {
      if (t === "night" || t === "dark" || t === "light") return t;
      return t ? "dark" : "light";
    }
    var themeMode = normTheme(opts && (opts.theme !== undefined ? opts.theme : opts.isDark));
    var cachedWaveTheme = null;

    var epochCache = createLRU(EPOCH_LRU_MAX);
    var canvasPool = [];
    var latestTileBySlot = new Map();
    function clearCanvasPool() {
      for (var pi = 0; pi < canvasPool.length; pi++) {
        var pc = canvasPool[pi];
        if (pc) { pc.width = 0; pc.height = 0; }
      }
      canvasPool.length = 0;
    }
    var tileCache = createLRU(TILE_LRU_MAX, function (k, tCv) {
      var parts = String(k).split("|");
      if (parts.length >= 4) {
        var sk = parts[0] + "|" + parts[1] + "|" + parts[3];
        var slotEnt = latestTileBySlot.get(sk);
        if (slotEnt && slotEnt.cv === tCv) latestTileBySlot.delete(sk);
      }
      if (!tCv) return;
      if (canvasPool.length < 8) {
        canvasPool.push(tCv);
      } else {
        tCv.width = 0;
        tCv.height = 0;
      }
    });
    var lastTileConfigKey = "";

    var sessionGen = 0;
    var inFlightEpochs = new Set();
    var activePrefetchCount = 0;
    var lastPanDir = 0;
    var prefetchTargets = [];

    var sessionMeta = null;
    var allEvents = [];
    var hasAnyEvents = false;
    var viewStates = {};

    var st = {
      chs: [],
      cols: 1,
      winSec: 30,
      ampScale: 0,
      viewStartSec: 0,
      hlEp: 0,
      hoverRemove: -1,
      hoverGrip: -1,
      dragMode: null,
      dragChIdx: -1,
      dropSlot: -1,
      panStartClientX: 0,
      panStartViewSec: 0,
      panPlotW: 600,
      panLastEp: 0,
      removeIdx: -1,
      show75Guide: false,
      rulerMode: false,
      ruler: null
    };

    var snapAnimId = null, drawRafId = null, wheelSnapTimer = null, trackBoxes = [];
    var lastLayout = null, prebakeHandle = null, prebakeIsIdle = false, idleBakeQueue = null;
    var winAnim = null, colAnim = null, colSnapCv = null, colTargetCv = null;
    var isGlideAnim = false, jumpAnim = null, jumpSnapCv = null;
    var activeBakeQueue = null;
    var ampPreviewActive = false, ampRebakeTimer = null;
    var cachedWrapW = 0, cachedWrapH = 0, cachedIsFS = false, cachedDpr = 1, lastStyleHeight = "";

    function refreshCanvasMetrics() {
      cachedIsFS = Boolean(document.documentElement && document.documentElement.classList.contains("onera-fs-active"));
      cachedDpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 4));
      var w = (wrapEl && wrapEl.clientWidth) || (cv && cv.clientWidth) || (cv && cv.parentElement && cv.parentElement.clientWidth) || 0;
      var h = (wrapEl && Math.floor(wrapEl.clientHeight)) || 0;
      if (w > 0) cachedWrapW = w;
      if (h > 0) cachedWrapH = h;
    }

    function easeInOutCubic(p) {
      return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
    }

    function cancelAmpRebake() {
      ampPreviewActive = false;
      if (ampRebakeTimer !== null) {
        clearTimeout(ampRebakeTimer);
        ampRebakeTimer = null;
      }
    }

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

    function triggerAmpScaleChange(nv) {
      st.ampScale = nv;
      saveSessionView();
      cancelPrebake();
      syncHeaderUI();
      ampPreviewActive = true;
      scheduleDraw();
      if (ampRebakeTimer !== null) clearTimeout(ampRebakeTimer);
      ampRebakeTimer = setTimeout(function () {
        ampRebakeTimer = null;
        ampPreviewActive = false;
        scheduleDraw();
      }, 75);
    }

    function cancelPrebake() {
      if (idleBakeQueue) {
        idleBakeQueue.abort();
        idleBakeQueue = null;
      }
      if (prebakeHandle !== null) {
        if (prebakeIsIdle && typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(prebakeHandle);
        } else {
          clearTimeout(prebakeHandle);
        }
        prebakeHandle = null;
        prebakeIsIdle = false;
      }
    }

    function windowSpanEpochs(epIdx) {
      if (!sessionMeta) return [];
      var nEp = sessionMeta.nEp || 1;
      var ep = Math.max(0, Math.min(nEp - 1, epIdx));
      var vs = alignedViewSec(ep, st.winSec);
      var ve = vs + st.winSec;
      var k0 = Math.max(0, Math.floor(vs / 30.0));
      var k1 = Math.min(nEp - 1, Math.floor(Math.max(vs, ve - 1e-4) / 30.0));
      var out = [];
      for (var k = k0; k <= k1; k++) out.push(k);
      return out;
    }

    function isEpochCachedAllCh(ep, chList) {
      for (var ci = 0; ci < chList.length; ci++) {
        if (!epochCache.has(epochCacheKey(chList[ci].name, ep))) return false;
      }
      return true;
    }

    function isEpochMissingAnyCh(ep, chList) {
      for (var ci = 0; ci < chList.length; ci++) {
        var ck = epochCacheKey(chList[ci].name, ep);
        if (!epochCache.has(ck) && !inFlightEpochs.has(ck)) return true;
      }
      return false;
    }

    function hasPendingVisibleEpochs(k0, k1, chList) {
      for (var ep = k0; ep <= k1; ep++) {
        if (!isEpochCachedAllCh(ep, chList)) return true;
      }
      return false;
    }

    function isAnyEpochVisible(epList) {
      if (!sessionMeta || !epList || !epList.length) return false;
      var vs = st.viewStartSec;
      var ve = vs + st.winSec;
      var k0 = Math.max(0, Math.floor(vs / 30.0));
      var k1 = Math.min((sessionMeta.nEp || 1) - 1, Math.floor(Math.max(vs, ve - 1e-4) / 30.0));
      for (var i = 0; i < epList.length; i++) {
        if (epList[i] >= k0 && epList[i] <= k1) return true;
      }
      return false;
    }

    function schedulePrebakeNeighbors() {
      if (!sessionMeta || !lastLayout || !st.chs.length || st.dragMode || snapAnimId || prebakeHandle !== null) {
        return;
      }
      var runSlice = function (deadline) {
        prebakeHandle = null;
        prebakeIsIdle = false;
        if (!sessionMeta || !lastLayout || !st.chs.length || st.dragMode || snapAnimId) return;
        ensureTileConfig(lastLayout);
        var nEp = sessionMeta.nEp || 1;
        var baseEp = Math.max(0, Math.min(nEp - 1, st.hlEp));

        if (!idleBakeQueue) {
          var specs = [];
          var seenSpecEp = new Set();
          var pushWinForEp = function (targetEp) {
            var spanEps = windowSpanEpochs(targetEp);
            for (var si = 0; si < spanEps.length; si++) {
              var ep = spanEps[si];
              if (seenSpecEp.has(ep)) continue;
              seenSpecEp.add(ep);
              if (!isEpochCachedAllCh(ep, st.chs)) continue;
              for (var colB = 0; colB < lastLayout.cols; colB++) {
                var tileKey = ep + "|" + colB + "|" + st.ampScale + "|" + st.winSec;
                if (!tileCache.has(tileKey)) specs.push({ ep: ep, col: colB });
              }
            }
          };

          // Priority 1: immediate +/-1 neighbors (pan-direction first)
          pushWinForEp(baseEp + (lastPanDir < 0 ? -1 : 1));
          pushWinForEp(baseEp + (lastPanDir < 0 ? 1 : -1));
          // Priority 2: top 4 upcoming jump targets (flagged/unresolved epochs)
          for (var ti = 0; ti < Math.min(4, prefetchTargets.length); ti++) {
            pushWinForEp(prefetchTargets[ti]);
          }
          // Priority 3: further adjacent neighbors
          var reach = st.winSec >= 90 ? 4 : (st.winSec >= 60 ? 3 : 2);
          for (var d = 2; d <= reach; d++) {
            pushWinForEp(baseEp + (lastPanDir < 0 ? -d : d));
            pushWinForEp(baseEp + (lastPanDir < 0 ? d : -d));
          }

          if (specs.length > 0) {
            idleBakeQueue = createIncrementalTileQueue(specs, lastLayout, st.winSec);
          }
        }

        if (idleBakeQueue) {
          var budget = (deadline && typeof deadline.timeRemaining === "function")
            ? Math.min(4.0, Math.max(1.5, deadline.timeRemaining() - 1.0))
            : 3.0;
          var done = idleBakeQueue.step(budget);
          if (!done) {
            schedulePrebakeNeighbors();
            return;
          }
          idleBakeQueue = null;
        }

        var altWins = [30, 60, 90];
        for (var ai = 0; ai < altWins.length; ai++) {
          var altWin = altWins[ai];
          if (altWin === st.winSec) continue;
          var altCands = altWin >= 60 ? [baseEp, baseEp + 1, baseEp - 1] : [baseEp];
          for (var aci = 0; aci < altCands.length; aci++) {
            var altEp = altCands[aci];
            if (altEp < 0 || altEp >= nEp) continue;
            for (var altCol = 0; altCol < lastLayout.cols; altCol++) {
              var altKey = altEp + "|" + altCol + "|" + st.ampScale + "|" + altWin;
              if (tileCache.has(altKey)) continue;
              var bakedAlt = getOrBakeTile(altEp, altCol, lastLayout, altWin);
              if (bakedAlt) {
                schedulePrebakeNeighbors();
                return;
              }
            }
          }
        }
      };
      if (typeof window.requestIdleCallback === "function") {
        prebakeIsIdle = true;
        prebakeHandle = window.requestIdleCallback(runSlice, { timeout: 120 });
      } else {
        prebakeIsIdle = false;
        prebakeHandle = setTimeout(function () { runSlice(null); }, 16);
      }
    }

    function stopSnapAnim() {
      winAnim = null;
      colAnim = null;
      isGlideAnim = false;
      jumpAnim = null;
      if (activeBakeQueue) {
        activeBakeQueue.abort();
        activeBakeQueue = null;
      }
      cancelPrebake();
      if (wheelSnapTimer !== null) {
        clearTimeout(wheelSnapTimer);
        wheelSnapTimer = null;
      }
      if (snapAnimId !== null) {
        cancelAnimationFrame(snapAnimId);
        snapAnimId = null;
        return true;
      }
      return false;
    }

    function snapHalf(v) { return Math.floor(v) + 0.5; }
    function pad2(n) { return n < 10 ? "0" + n : String(n); }
    function fmtClk(totalSec) {
      var s = ((Math.round(totalSec) % 86400) + 86400) % 86400;
      return pad2(Math.floor(s / 3600)) + ":" + pad2(Math.floor((s % 3600) / 60)) + ":" + pad2(s % 60);
    }
    function fmtAxisSec(totalSec) {
      var s = Math.max(0, Math.round(totalSec));
      var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sc = s % 60;
      return (sessionMeta && sessionMeta.totalSec >= 3600) ? (h + ":" + pad2(m) + ":" + pad2(sc)) : (pad2(m) + ":" + pad2(sc));
    }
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

    function getWaveTheme() {
      var mode = themeMode;
      if (cachedWaveTheme && cachedWaveTheme._mode === mode) return cachedWaveTheme;
      if (mode === "dark") {
        cachedWaveTheme = {
          _mode: "dark",
          bg: "#000000", text: "#9da4b0", label: "#d4d8de", axis: "#686f7a",
          border: "#1f2228", dragBorder: "#6a8eb3",
          zero: "#16181d", delta: "rgba(56, 178, 166, 0.44)",
          grid5s: "#16181d", epBound: "rgba(180,192,208,0.42)",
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
      } else if (mode === "night") {
        cachedWaveTheme = {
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
        cachedWaveTheme = {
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
      return cachedWaveTheme;
    }

    function clampViewSec(vs) {
      var tot = sessionMeta ? sessionMeta.totalSec : 30;
      var maxV = Math.max(0, tot - st.winSec);
      return Math.max(0, Math.min(maxV, vs));
    }

    function alignedViewSec(epIdx, winSec) {
      var tot = sessionMeta ? sessionMeta.totalSec : 30;
      var maxV = Math.max(0, tot - winSec);
      var off = (winSec - 30.0) * 0.5;
      var raw = epIdx * 30.0 - off;
      return Math.max(0, Math.min(maxV, raw));
    }

    function computeCenterEp(vs) {
      var nEp = sessionMeta ? sessionMeta.nEp : 1;
      var tot = sessionMeta ? sessionMeta.totalSec : 30;
      var mx = Math.max(0, nEp - 1);
      var maxTot = Math.max(0, tot - st.winSec);
      // 60s views clamp at the edges so their midpoint never enters epoch 0 or maxEp without 7.5s hysteresis.
      if (st.winSec === 60 && mx >= 1) {
        if (vs <= 7.5) return 0;
        if (vs >= maxTot - 7.5) return mx;
      }
      return Math.max(0, Math.min(mx, Math.floor((vs + 0.5 * st.winSec) / 30.0)));
    }

    function saveSessionView() {
      if (!sessionMeta) return;
      viewStates[sessionMeta.sessionKey] = {
        chs: st.chs.slice(),
        cols: st.cols,
        winSec: st.winSec,
        ampScale: st.ampScale,
        show75Guide: Boolean(st.show75Guide)
      };
    }

    function getChannelAutoYlim(chObj, activeEp, k0, k1) {
      if (!chObj) return 100;
      var ent = epochCache.get(epochCacheKey(chObj.name, activeEp));
      if (ent && isFinite(ent.ylim) && ent.ylim > 0) return Number(ent.ylim);
      for (var ep = k0; ep <= k1; ep++) {
        if (ep === activeEp) continue;
        ent = epochCache.get(epochCacheKey(chObj.name, ep));
        if (ent && isFinite(ent.ylim) && ent.ylim > 0) return Number(ent.ylim);
      }
      return (isFinite(chObj.ylim) && chObj.ylim > 0) ? Number(chObj.ylim) : 100;
    }

    function getActiveAutoEegYlim() {
      if (!sessionMeta || !st.chs || !st.chs.length) return null;
      var nEp = sessionMeta.nEp || 1;
      var activeEp = Math.max(0, Math.min(nEp - 1, st.hlEp));
      var vs = winAnim ? winAnim.curVs : st.viewStartSec;
      var ws = winAnim ? winAnim.curWin : st.winSec;
      var ve = vs + ws;
      var k0 = Math.max(0, Math.floor(vs / 30.0));
      var k1 = Math.min(nEp - 1, Math.floor(Math.max(vs, ve - 1e-4) / 30.0));
      var eegVals = [], eogVals = [];
      for (var i = 0; i < st.chs.length; i++) {
        var c = st.chs[i];
        if (!c) continue;
        if (c.type === "eeg") eegVals.push(getChannelAutoYlim(c, activeEp, k0, k1));
        else if (c.type === "eog") eogVals.push(getChannelAutoYlim(c, activeEp, k0, k1));
      }
      var vals = eegVals.length ? eegVals : eogVals;
      if (!vals.length) return null;
      vals.sort(function (a, b) { return a - b; });
      var mid = Math.floor(vals.length / 2);
      return (vals.length % 2 === 1) ? vals[mid] : 0.5 * (vals[mid - 1] + vals[mid]);
    }

    function formatAutoAmpLabel(yl) {
      if (yl === null || !isFinite(yl) || yl <= 0) return "Amp: Auto";
      return "Auto (\u00b1" + Math.max(1, Math.round(yl)) + " \u00b5V)";
    }

    function getFixedAmpPresets() {
      var vals = [];
      if (ampSel && ampSel.options && ampSel.options.length) {
        for (var i = 0; i < ampSel.options.length; i++) {
          var n = parseInt(ampSel.options[i].value, 10);
          if (!isNaN(n) && n > 0 && vals.indexOf(n) < 0) vals.push(n);
        }
      }
      if (!vals.length) return [35, 50, 75, 100, 150, 200];
      vals.sort(function (a, b) { return a - b; });
      return vals;
    }

    function resolveAmpStepTarget(curScale, delta, presets, autoRefYlim) {
      var dir = delta < 0 ? -1 : 1;
      var tol = 0.10;
      if (curScale > 0) {
        var curIdx = presets.indexOf(curScale);
        if (curIdx >= 0) {
          return presets[Math.max(0, Math.min(presets.length - 1, curIdx + dir))];
        }
      }
      var anchor = (curScale > 0)
        ? curScale
        : ((autoRefYlim !== null && isFinite(autoRefYlim) && autoRefYlim > 0) ? autoRefYlim : 100);
      if (dir > 0) {
        var thresholdUp = anchor * (1 + tol);
        for (var i = 0; i < presets.length; i++) {
          if (presets[i] > thresholdUp) return presets[i];
        }
        return presets[presets.length - 1];
      }
      var thresholdDown = anchor * (1 - tol);
      for (var j = presets.length - 1; j >= 0; j--) {
        if (presets[j] < thresholdDown) return presets[j];
      }
      return presets[0];
    }

    function syncHeaderUI() {
      if (!sessionMeta) return;
      if (titleEl) {
        var ep = Math.max(0, Math.min((sessionMeta.nEp || 1) - 1, st.hlEp));
        var c0 = (sessionMeta.ep0ClockSec || 0) + ep * 30;
        var nextTitle = st.winSec + "s Pre-Filtered Waveforms \u2014 Ep #" + (ep + 1) + " (" + fmtClk(c0) + "\u2013" + fmtClk(c0 + 30) + ")";
        if (titleEl.textContent !== nextTitle) titleEl.textContent = nextTitle;
      }
      if (b1) b1.classList.toggle("is-active", st.cols === 1);
      if (b2) b2.classList.toggle("is-active", st.cols === 2);
      if (guide75Btn) {
        guide75Btn.classList.toggle("is-active", Boolean(st.show75Guide));
        guide75Btn.setAttribute("aria-pressed", st.show75Guide ? "true" : "false");
      }
      if (rulerBtn) {
        rulerBtn.classList.toggle("is-active", Boolean(st.rulerMode));
        rulerBtn.setAttribute("aria-pressed", st.rulerMode ? "true" : "false");
      }
      if (w30) w30.classList.toggle("is-active", st.winSec === 30);
      if (w60) w60.classList.toggle("is-active", st.winSec === 60);
      if (w90) w90.classList.toggle("is-active", st.winSec === 90);
      if (ampSel) {
        if (ampAutoOpt) {
          var nextAutoLabel = formatAutoAmpLabel(getActiveAutoEegYlim());
          if (ampAutoOpt.textContent !== nextAutoLabel) ampAutoOpt.textContent = nextAutoLabel;
        }
        var ampVal = String(st.ampScale || 0);
        if (ampSel.value !== ampVal) ampSel.value = ampVal;
      }
    }

    function epochCacheKey(chName, epIdx) {
      return chName + "\u0000" + epIdx;
    }

    // Decode [uint32 LE hdrLen][4B-padded UTF-8 JSON][4B-aligned Int16 LE payloads] matching session.py.
    function decodeBinaryFrame(buf) {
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
          epochCache.set(epochCacheKey(cm.name, ep), {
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

    function fetchEpochBatch(startEp, endEp, chList, isPrefetch) {
      if (!sessionMeta || endEp <= startEp || !chList.length) return;
      var myGen = sessionGen;
      var keys = [];
      for (var ep = startEp; ep < endEp; ep++) {
        for (var ci = 0; ci < chList.length; ci++) {
          var fk = chList[ci].name + "\u0000" + ep;
          keys.push(fk);
          inFlightEpochs.add(fk);
        }
      }
      if (isPrefetch) activePrefetchCount++;
      var qs = new URLSearchParams();
      qs.set("start_ep", String(startEp));
      qs.set("end_ep", String(endEp));
      for (var j = 0; j < chList.length; j++) {
        qs.append("channels", chList[j].name);
      }
      fetch("/api/waveforms?" + qs.toString())
        .then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.arrayBuffer();
        })
        .then(function (buf) {
          if (myGen !== sessionGen) return;
          var decodedEps = decodeBinaryFrame(buf);
          if (isAnyEpochVisible(decodedEps)) scheduleDraw();
          if (!st.dragMode && !snapAnimId) schedulePrebakeNeighbors();
        })
        .catch(function () {
          // Non-fatal network/abort error; next view tick retries cleanly
        })
        .finally(function () {
          for (var k = 0; k < keys.length; k++) inFlightEpochs.delete(keys[k]);
          if (isPrefetch) activePrefetchCount = Math.max(0, activePrefetchCount - 1);
          if (myGen === sessionGen) requestWindowEpochs(st.viewStartSec, lastPanDir);
        });
    }

    function fetchEpochList(epIndices, chList, isPrefetch) {
      if (!sessionMeta || !epIndices.length || !chList.length) return;
      var uniq = [];
      var seen = new Set();
      for (var i = 0; i < epIndices.length && uniq.length < 16; i++) {
        var epVal = epIndices[i];
        if (epVal < 0 || epVal >= (sessionMeta.nEp || 1) || seen.has(epVal)) continue;
        if (!isEpochMissingAnyCh(epVal, chList)) continue;
        seen.add(epVal);
        uniq.push(epVal);
      }
      if (!uniq.length) return;
      var myGen = sessionGen;
      var keys = [];
      for (var ui = 0; ui < uniq.length; ui++) {
        var uEp = uniq[ui];
        for (var ci = 0; ci < chList.length; ci++) {
          var fk = chList[ci].name + "\u0000" + uEp;
          keys.push(fk);
          inFlightEpochs.add(fk);
        }
      }
      if (isPrefetch) activePrefetchCount++;
      var qs = new URLSearchParams();
      qs.set("epochs", uniq.join(","));
      for (var j = 0; j < chList.length; j++) {
        qs.append("channels", chList[j].name);
      }
      fetch("/api/waveforms?" + qs.toString())
        .then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.arrayBuffer();
        })
        .then(function (buf) {
          if (myGen !== sessionGen) return;
          var decodedEps = decodeBinaryFrame(buf);
          if (isAnyEpochVisible(decodedEps)) scheduleDraw();
          if (!st.dragMode && !snapAnimId) schedulePrebakeNeighbors();
        })
        .catch(function () {
          // Non-fatal network/abort error; next view tick retries cleanly
        })
        .finally(function () {
          for (var k = 0; k < keys.length; k++) inFlightEpochs.delete(keys[k]);
          if (isPrefetch) activePrefetchCount = Math.max(0, activePrefetchCount - 1);
          if (myGen === sessionGen) requestWindowEpochs(st.viewStartSec, lastPanDir);
        });
    }

    function findMissingRuns(ep0, ep1, chList) {
      var runs = [];
      var runStart = -1;
      for (var ep = ep0; ep <= ep1; ep++) {
        var need = isEpochMissingAnyCh(ep, chList);
        if (need) {
          if (runStart < 0) runStart = ep;
          if (ep - runStart + 1 >= 16) {
            runs.push([runStart, ep + 1]);
            runStart = -1;
          }
        } else if (runStart >= 0) {
          runs.push([runStart, ep]);
          runStart = -1;
        }
      }
      if (runStart >= 0) runs.push([runStart, ep1 + 1]);
      return runs;
    }

    function scheduleBackgroundPrefetch(k0Opt, k1Opt, panDirOpt) {
      if (!sessionMeta || !st.chs.length || activePrefetchCount >= 1) return;
      var nEp = sessionMeta.nEp || 1;
      var vs = st.viewStartSec;
      var k0 = (k0Opt !== undefined) ? k0Opt : Math.max(0, Math.floor(vs / 30.0));
      var k1 = (k1Opt !== undefined) ? k1Opt : Math.min(nEp - 1, Math.floor(Math.max(vs, vs + st.winSec - 1e-4) / 30.0));
      if (hasPendingVisibleEpochs(k0, k1, st.chs)) return;

      var dir = (panDirOpt !== undefined) ? panDirOpt : lastPanDir;
      var batch = [];
      var seen = new Set();
      var pushEp = function (ep) {
        if (batch.length >= 16) return;
        if (ep < 0 || ep >= nEp || seen.has(ep)) return;
        if (!isEpochMissingAnyCh(ep, st.chs)) return;
        seen.add(ep);
        batch.push(ep);
      };

      var back = dir < 0 ? 8 : 3;
      var fwd = dir > 0 ? 8 : 4;
      if (st.dragMode === "pan") {
        var d0 = Math.max(0, k0 - back);
        var d1 = Math.min(nEp - 1, k1 + fwd);
        if (dir < 0) {
          for (var de = k0 - 1; de >= d0 && batch.length < 16; de--) pushEp(de);
          for (var de2 = k1 + 1; de2 <= d1 && batch.length < 16; de2++) pushEp(de2);
        } else {
          for (var de3 = k1 + 1; de3 <= d1 && batch.length < 16; de3++) pushEp(de3);
          for (var de4 = k0 - 1; de4 >= d0 && batch.length < 16; de4--) pushEp(de4);
        }
      } else {
        // 1. Immediate +/-1 windows around active epoch
        var adj1 = windowSpanEpochs(st.hlEp + (dir < 0 ? -1 : 1));
        for (var a1 = 0; a1 < adj1.length && batch.length < 16; a1++) pushEp(adj1[a1]);
        var adj2 = windowSpanEpochs(st.hlEp + (dir < 0 ? 1 : -1));
        for (var a2 = 0; a2 < adj2.length && batch.length < 16; a2++) pushEp(adj2[a2]);
        // 2. Upcoming flagged/unresolved jump targets (sparse single batch)
        for (var ti = 0; ti < Math.min(12, prefetchTargets.length) && batch.length < 16; ti++) {
          var tSpan = windowSpanEpochs(prefetchTargets[ti]);
          for (var ts = 0; ts < tSpan.length && batch.length < 16; ts++) pushEp(tSpan[ts]);
        }
        // 3. Contiguous pan buffer around current window
        var pf0 = Math.max(0, k0 - back);
        var pf1 = Math.min(nEp - 1, k1 + fwd);
        for (var pf = pf0; pf <= pf1 && batch.length < 16; pf++) pushEp(pf);
      }

      if (batch.length > 0) {
        fetchEpochList(batch, st.chs, true);
      }
    }

    function requestWindowEpochs(vs, panDir) {
      if (!sessionMeta || !st.chs.length) return;
      var nEp = sessionMeta.nEp;
      var k0 = Math.max(0, Math.floor(vs / 30.0));
      var k1 = Math.min(nEp - 1, Math.floor(Math.max(vs, vs + st.winSec - 1e-4) / 30.0));

      var visRuns = findMissingRuns(k0, k1, st.chs);
      if (visRuns.length) {
        for (var ri = 0; ri < visRuns.length; ri++) {
          fetchEpochBatch(visRuns[ri][0], visRuns[ri][1], st.chs, false);
        }
        return;
      }
      if (hasPendingVisibleEpochs(k0, k1, st.chs)) return;
      scheduleBackgroundPrefetch(k0, k1, panDir);
    }

    function ensureTileConfig(layout) {
      var chOrder = st.chs.map(function (c) { return c.name; }).join("\u0001");
      var key = [
        sessionGen,
        layout.cols,
        themeMode,
        layout.dpr.toFixed(3),
        layout.plotW_dev,
        layout.H_dev,
        hasAnyEvents ? 1 : 0,
        chOrder
      ].join("|");
      if (key !== lastTileConfigKey) {
        if (idleBakeQueue) {
          idleBakeQueue.abort();
          idleBakeQueue = null;
        }
        tileCache.clear();
        latestTileBySlot.clear();
        clearCanvasPool();
        lastTileConfigKey = key;
      }
    }

    function gatherTileEntries(epIdx, colIdx, layout) {
      var nCh = st.chs.length;
      var colChIndices = [];
      for (var i = 0; i < nCh; i++) {
        var cIdx = layout.cols === 2 ? (i % 2) : 0;
        if (cIdx === colIdx) colChIndices.push(i);
      }
      if (!colChIndices.length) return null;

      // Only bake once every channel in this column has epoch data ready
      var entries = [];
      for (var ci = 0; ci < colChIndices.length; ci++) {
        var chObj = st.chs[colChIndices[ci]];
        var ent = epochCache.get(epochCacheKey(chObj.name, epIdx));
        if (!ent) return null;
        entries.push({ idx: colChIndices[ci], ch: chObj, data: ent });
      }
      return entries;
    }

    function acquireTileCanvas(targetW_dev, H_dev, dpr) {
      var tCanvas = null;
      for (var cpi = canvasPool.length - 1; cpi >= 0; cpi--) {
        var candCv = canvasPool[cpi];
        if (candCv && candCv.width === targetW_dev && candCv.height === H_dev) {
          canvasPool.splice(cpi, 1);
          tCanvas = candCv;
          break;
        }
      }
      if (!tCanvas) {
        tCanvas = document.createElement("canvas");
        tCanvas.width = targetW_dev;
        tCanvas.height = H_dev;
      }
      var tctx = tCanvas.getContext("2d");
      if (!tctx) return null;
      tctx.setTransform(1, 0, 0, 1, 0, 0);
      tctx.clearRect(0, 0, targetW_dev, H_dev);
      tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return { canvas: tCanvas, ctx: tctx };
    }

    function bakeChannelIntoTile(tctx, item, layout, winKey, tileW, targetW_dev, wt) {
      var chIdx = item.idx;
      var c = item.ch;
      var entData = item.data;
      var rowIdx = layout.cols === 2 ? Math.floor(chIdx / 2) : chIdx;
      var yTop = layout.padT + rowIdx * (layout.chH + layout.gapY);
      var yMid = yTop + layout.chH / 2;
      var isAmpScaled = (c.type === "eeg" || c.type === "eog");
      var yl = (isAmpScaled && st.ampScale > 0) ? st.ampScale : (entData.ylim || c.ylim || 100);
      var encMax = Number(entData.encodeMax || c.encodeMax || yl);
      // De-quantize Int16 samples back to uV and map +-yl to half-track height.
      var yScale = ((layout.chH / 2) / Math.max(1e-12, yl)) * (encMax / 32767.0);
      var cCol = wt.traces[c.type] || c.color || wt.traces.misc;
      var arr = entData.i16;

      tctx.save();
      tctx.beginPath();
      tctx.rect(0, yTop + 0.5, tileW, Math.max(1, layout.chH - 1));
      tctx.clip();

      if (arr && arr.length > 1) {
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

    function createIncrementalTileQueue(specs, layout, winKey) {
      var pending = specs.slice();
      var cur = null;

      function step(budgetMs) {
        var tStart = performance.now();
        while (true) {
          while (!cur) {
            if (!pending.length) return true;
            var spec = pending.shift();
            var tileKey = spec.ep + "|" + spec.col + "|" + st.ampScale + "|" + winKey;
            if (tileCache.has(tileKey)) continue;
            var entries = gatherTileEntries(spec.ep, spec.col, layout);
            if (!entries) continue;
            var targetW_dev = Math.max(1, Math.round((30.0 / winKey) * layout.plotW_dev));
            var acq = acquireTileCanvas(targetW_dev, layout.H_dev, layout.dpr);
            if (!acq) continue;
            cur = {
              ep: spec.ep,
              col: spec.col,
              tileKey: tileKey,
              targetW_dev: targetW_dev,
              tileW: targetW_dev / layout.dpr,
              tCanvas: acq.canvas,
              tctx: acq.ctx,
              entries: entries,
              nextChIdx: 0,
              wt: getWaveTheme()
            };
          }
          while (cur && cur.nextChIdx < cur.entries.length) {
            bakeChannelIntoTile(cur.tctx, cur.entries[cur.nextChIdx], layout, winKey, cur.tileW, cur.targetW_dev, cur.wt);
            cur.nextChIdx++;
            if (cur.nextChIdx >= cur.entries.length) {
              tileCache.set(cur.tileKey, cur.tCanvas);
              latestTileBySlot.set(cur.ep + "|" + cur.col + "|" + winKey, {
                cv: cur.tCanvas,
                ampScale: st.ampScale,
                tileW_dev: cur.targetW_dev,
                H_dev: layout.H_dev
              });
              cur = null;
            }
            if (performance.now() - tStart >= budgetMs) {
              return !cur && pending.length === 0;
            }
          }
        }
      }

      function abort() {
        if (cur && cur.tCanvas) {
          if (canvasPool.length < 16) {
            canvasPool.push(cur.tCanvas);
          } else {
            cur.tCanvas.width = 0;
            cur.tCanvas.height = 0;
          }
        }
        cur = null;
        pending.length = 0;
      }

      function isDone() {
        return !cur && pending.length === 0;
      }

      return { step: step, abort: abort, isDone: isDone };
    }

    function getOrBakeTile(epIdx, colIdx, layout, winOverride) {
      var winKey = winOverride || st.winSec;
      var tileKey = epIdx + "|" + colIdx + "|" + st.ampScale + "|" + winKey;
      var existing = tileCache.get(tileKey);
      if (existing) return existing;

      var entries = gatherTileEntries(epIdx, colIdx, layout);
      if (!entries) return null;

      var targetW_dev = Math.max(1, Math.round((30.0 / winKey) * layout.plotW_dev));
      var acq = acquireTileCanvas(targetW_dev, layout.H_dev, layout.dpr);
      if (!acq) return null;

      var tileW = targetW_dev / layout.dpr;
      var wt = getWaveTheme();
      for (var ei = 0; ei < entries.length; ei++) {
        bakeChannelIntoTile(acq.ctx, entries[ei], layout, winKey, tileW, targetW_dev, wt);
      }

      tileCache.set(tileKey, acq.canvas);
      latestTileBySlot.set(epIdx + "|" + colIdx + "|" + winKey, {
        cv: acq.canvas,
        ampScale: st.ampScale,
        tileW_dev: targetW_dev,
        H_dev: layout.H_dev
      });
      return acq.canvas;
    }

    function scheduleDraw() {
      if (drawRafId !== null || !sessionMeta) return;
      drawRafId = requestAnimationFrame(function () {
        drawRafId = null;
        drawCanvas();
      });
    }

    function drawTrackChrome(j, tb, chObj, nCh, wt) {
      var isAmp = (chObj.type === "eeg" || chObj.type === "eog");
      var yl2 = (isAmp && st.ampScale > 0) ? st.ampScale : (chObj.ylim || 100);
      var yMid2 = tb.yTop + tb.chH / 2;
      var bx0 = snapHalf(tb.plot.x), by0 = snapHalf(tb.yTop);
      var bwTrack = Math.max(1, Math.round(tb.plot.w)), bhTrack = Math.max(1, Math.round(tb.chH));

      ctx.save();
      ctx.strokeStyle = (st.dragMode === "reorder" && st.dragChIdx === j) ? wt.dragBorder : wt.border;
      ctx.lineWidth = (st.dragMode === "reorder" && st.dragChIdx === j) ? 1.8 : 1.0;
      ctx.strokeRect(bx0, by0, bwTrack, bhTrack);

      if (nCh > 1) {
        var isRmHot = (st.hoverRemove === j);
        ctx.fillStyle = isRmHot ? wt.rmBgHot : wt.rmBg;
        ctx.beginPath(); ctx.arc(tb.rm.x + 6, tb.rm.y + 6, 5.2, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = isRmHot ? wt.rmStrokeHot : wt.rmStroke; ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(tb.rm.x + 3.8, tb.rm.y + 3.8); ctx.lineTo(tb.rm.x + 8.2, tb.rm.y + 8.2);
        ctx.moveTo(tb.rm.x + 8.2, tb.rm.y + 3.8); ctx.lineTo(tb.rm.x + 3.8, tb.rm.y + 8.2);
        ctx.stroke();
      }

      var gHot = (st.hoverGrip === j || (st.dragMode === "reorder" && st.dragChIdx === j));
      ctx.fillStyle = gHot ? wt.gripHot : wt.grip;
      var gxCenter = tb.grip.x + 6, gyCenter = tb.grip.y + tb.grip.h / 2;
      for (var dgRow = -1; dgRow <= 1; dgRow++) {
        ctx.beginPath();
        ctx.arc(gxCenter - 1.9, gyCenter + dgRow * 3.8, 1.05, 0, Math.PI * 2);
        ctx.arc(gxCenter + 1.9, gyCenter + dgRow * 3.8, 1.05, 0, Math.PI * 2);
        ctx.fill();
      }

      var tkStr = fmtScaleTick(yl2, chObj.type);
      var tkNum = (tkStr.slice(-1) === "k" ? parseFloat(tkStr) * 1000 : parseFloat(tkStr)) || yl2 * 0.5;
      var dyTk = Math.min(tb.chH * 0.42, (tkNum / Math.max(1e-12, yl2)) * (tb.chH / 2));
      var yPts = tb.chH < 36
        ? [[yMid2 - dyTk, tkStr], [yMid2 + dyTk, "-" + tkStr]]
        : [[yMid2 - dyTk, tkStr], [yMid2, "0"], [yMid2 + dyTk, "-" + tkStr]];
      ctx.fillStyle = wt.text; ctx.font = "8.5px sans-serif"; ctx.textAlign = "right"; ctx.textBaseline = "middle";
      ctx.strokeStyle = wt.axis; ctx.lineWidth = 1.0;
      for (var ky = 0; ky < yPts.length; ky++) {
        var yp = snapHalf(yPts[ky][0]);
        ctx.beginPath(); ctx.moveTo(tb.plot.x - 3, yp); ctx.lineTo(tb.plot.x, yp); ctx.stroke();
        ctx.fillText(yPts[ky][1], tb.plot.x - 4, yp);
      }

      if (tb.chH >= 52) {
        ctx.save(); ctx.translate(tb.xBase + 21, yMid2); ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = wt.label; ctx.font = "700 9.5px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(chObj.name, 0, -4.5);
        ctx.fillStyle = wt.axis; ctx.font = "7.5px sans-serif";
        ctx.fillText(chObj.unit || "(\u00b5V)", 0, 5.5);
        ctx.restore();
      } else if (tb.chH >= 36) {
        ctx.save(); ctx.translate(tb.xBase + 21, yMid2); ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = wt.label; ctx.font = "700 9.5px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(chObj.name, 0, 0);
        ctx.restore();
      } else {
        ctx.fillStyle = wt.label; ctx.font = "700 8.5px sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
        ctx.fillText(chObj.name, tb.xBase + 14, yMid2, 24);
      }
      ctx.restore();
    }

    function getEffectiveYlim(chObj) {
      var isAmpScaled = (chObj.type === "eeg" || chObj.type === "eog");
      return (isAmpScaled && st.ampScale > 0) ? st.ampScale : (chObj.ylim || 100);
    }

    function computeRulerPtp(chObj, tMin, tMax) {
      if (!sessionMeta || !chObj || tMax <= tMin) return { valid: false, min: 0, max: 0, ptp: 0 };
      var nEp = sessionMeta.nEp || 1;
      var ep0 = Math.max(0, Math.floor(tMin / 30.0));
      var ep1 = Math.min(nEp - 1, Math.floor(Math.max(tMin, tMax - 1e-6) / 30.0));
      var mn = Infinity, mx = -Infinity, found = false;

      for (var ep = ep0; ep <= ep1; ep++) {
        var ent = epochCache.get(epochCacheKey(chObj.name, ep));
        if (!ent || !ent.i16 || ent.i16.length < 2) continue;
        var arr = ent.i16;
        var epStart = ep * 30.0;
        var loc0 = Math.max(0.0, tMin - epStart);
        var loc1 = Math.min(30.0, tMax - epStart);
        if (loc1 <= loc0) continue;
        var scale = Number(ent.encodeMax || chObj.encodeMax || chObj.ylim || 100) / 32767.0;

        if (ent.isMinMax) {
          var nPairs = Math.floor(arr.length / 2);
          if (nPairs <= 0) continue;
          var p0 = Math.max(0, Math.min(nPairs - 1, Math.floor((loc0 / 30.0) * nPairs)));
          var p1 = Math.max(p0, Math.min(nPairs - 1, Math.ceil((loc1 / 30.0) * nPairs) - 1));
          for (var pIdx = p0; pIdx <= p1; pIdx++) {
            var loV = arr[pIdx * 2] * scale;
            var hiV = arr[pIdx * 2 + 1] * scale;
            if (loV < mn) mn = loV;
            if (hiV > mx) mx = hiV;
            found = true;
          }
        } else {
          var denom = Math.max(1, arr.length - 1);
          var i0 = Math.max(0, Math.min(arr.length - 1, Math.floor((loc0 / 30.0) * denom)));
          var i1 = Math.max(i0, Math.min(arr.length - 1, Math.ceil((loc1 / 30.0) * denom)));
          for (var i = i0; i <= i1; i++) {
            var val = arr[i] * scale;
            if (val < mn) mn = val;
            if (val > mx) mx = val;
            found = true;
          }
        }
      }

      if (!found || !isFinite(mn) || !isFinite(mx)) return { valid: false, min: 0, max: 0, ptp: 0 };
      return { valid: true, min: mn, max: mx, ptp: Math.max(0, mx - mn) };
    }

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

    function drawRulerOverlay(wt, vs, ws, W, H, epLabelBoxesByCol) {
      var r = st.ruler;
      if (!r || winAnim || colAnim || jumpAnim || !trackBoxes.length) return;
      var chIdx = -1;
      for (var ci = 0; ci < st.chs.length; ci++) {
        if (st.chs[ci].name === r.chName) { chIdx = ci; break; }
      }
      if (chIdx < 0 || chIdx >= trackBoxes.length) return;
      var tb = trackBoxes[chIdx];
      var chObj = st.chs[chIdx];
      var ve = vs + ws;
      var tMin = Math.min(r.t0, r.t1);
      var tMax = Math.max(r.t0, r.t1);
      if (tMax < vs || tMin > ve) return;

      var visT0 = Math.max(vs, tMin);
      var visT1 = Math.min(ve, tMax);
      var x0 = tb.plot.x + ((visT0 - vs) / ws) * tb.plot.w;
      var x1 = tb.plot.x + ((visT1 - vs) / ws) * tb.plot.w;
      var spanW = Math.max(0, x1 - x0);

      var dt = Math.max(0, tMax - tMin);
      var hasVert = r.dragPxY >= 6;
      var yl = getEffectiveYlim(chObj);
      var yMid = tb.yTop + tb.chH * 0.5;
      var halfH = tb.chH * 0.5;
      var y0 = Math.max(tb.yTop + 1, Math.min(tb.yBot - 1, yMid - (r.v0 / Math.max(1e-12, yl)) * halfH));
      var y1 = Math.max(tb.yTop + 1, Math.min(tb.yBot - 1, yMid - (r.v1 / Math.max(1e-12, yl)) * halfH));

      ctx.save();

      if (spanW > 0.5) {
        ctx.fillStyle = wt.rulerFill;
        ctx.fillRect(x0, tb.yTop + 0.5, spanW, Math.max(1, tb.chH - 1));
      }

      ctx.strokeStyle = wt.rulerLine;
      ctx.lineWidth = 1.3;
      if (tMin >= vs - 1e-4 && tMin <= ve + 1e-4) {
        var hx0 = snapHalf(x0);
        ctx.beginPath(); ctx.moveTo(hx0, tb.yTop); ctx.lineTo(hx0, tb.yBot); ctx.stroke();
      }
      if (tMax >= vs - 1e-4 && tMax <= ve + 1e-4 && spanW >= 1.5) {
        var hx1 = snapHalf(x1);
        ctx.beginPath(); ctx.moveTo(hx1, tb.yTop); ctx.lineTo(hx1, tb.yBot); ctx.stroke();
      }

      if (hasVert) {
        var hSpanMin = Math.max(18, spanW);
        var hCx = (x0 + x1) * 0.5;
        var hLeft = Math.max(tb.plot.x + 1, Math.min(tb.plot.x + tb.plot.w - hSpanMin - 1, hCx - hSpanMin * 0.5));
        var hRight = hLeft + hSpanMin;
        if (spanW >= 18) {
          hLeft = x0;
          hRight = x1;
        }
        ctx.save();
        ctx.strokeStyle = wt.rulerVLine;
        ctx.lineWidth = 1.1;
        ctx.setLineDash([3, 3]);
        var sy0 = snapHalf(y0), sy1 = snapHalf(y1);
        ctx.beginPath();
        ctx.moveTo(hLeft, sy0); ctx.lineTo(hRight, sy0);
        ctx.moveTo(hLeft, sy1); ctx.lineTo(hRight, sy1);
        ctx.stroke();
        ctx.setLineDash([]);
        if (dt < 0.01) {
          var vx = snapHalf(hCx);
          ctx.beginPath(); ctx.moveTo(vx, sy0); ctx.lineTo(vx, sy1); ctx.stroke();
        }
        ctx.restore();
      }

      var isMicroVolt = (chObj.type === "eeg" || chObj.type === "eog" || chObj.type === "emg" || chObj.type === "ecg");
      var dtStr = dt.toFixed(2) + " s";
      if (dt > 0.005 && dt < 2.0) {
        var freq = 1.0 / dt;
        dtStr += " \u00b7 " + (freq >= 100 ? freq.toFixed(0) : freq.toFixed(1)) + " Hz";
      }
      var segs = [dtStr];
      if (dt >= 0.005) {
        var ptpRes = computeRulerPtp(chObj, tMin, tMax);
        if (ptpRes.valid) {
          segs.push("PTP " + fmtRulerAmp(ptpRes.ptp, isMicroVolt));
        }
      }
      if (hasVert) {
        segs.push("\u0394V " + fmtRulerAmp(Math.abs(r.v1 - r.v0), isMicroVolt));
      }

      ctx.font = "700 10px sans-serif";
      var sepTxt = " \u00b7 ";
      var sepW = ctx.measureText(sepTxt).width;
      var textW = 0;
      var segWidths = [];
      for (var si = 0; si < segs.length; si++) {
        var sw = ctx.measureText(segs[si]).width;
        segWidths.push(sw);
        textW += sw + (si > 0 ? sepW : 0);
      }
      var padX = 6;
      var badgeW = Math.ceil(textW + padX * 2);
      var badgeH = 16;

      var minBx = (badgeW <= tb.plot.w - 4) ? (tb.plot.x + 2) : 2;
      var maxBx = (badgeW <= tb.plot.w - 4) ? (tb.plot.x + tb.plot.w - badgeW - 2) : Math.max(2, W - badgeW - 2);
      var prefBx = (x0 + x1) * 0.5 - badgeW * 0.5;
      var bx = Math.max(minBx, Math.min(maxBx, prefBx));

      // Anchor badge outside the measured row above its top border (in the header strip for row 0).
      var by = tb.rowIdx === 0 ? Math.max(1, tb.yTop - badgeH - 2) : Math.max(1, tb.yTop - badgeH - 3);
      by = Math.max(1, Math.min(H - badgeH - 1, by));

      if (tb.rowIdx === 0 && epLabelBoxesByCol && epLabelBoxesByCol[tb.colIdx]) {
        var chips = epLabelBoxesByCol[tb.colIdx];
        for (var eci = 0; eci < chips.length; eci++) {
          var chip = chips[eci];
          if (bx < chip.x1 + 4 && bx + badgeW > chip.x0 - 4) {
            var rightCand = chip.x1 + 6;
            var leftCand = chip.x0 - badgeW - 6;
            if (rightCand <= maxBx) {
              bx = rightCand;
            } else if (leftCand >= minBx) {
              bx = leftCand;
            }
          }
        }
      }
      bx = Math.max(2, Math.min(Math.max(2, W - badgeW - 2), bx));

      ctx.save();
      ctx.shadowColor = wt.rulerBadgeShadow;
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 1;
      fillRoundRect(ctx, bx, by, badgeW, badgeH, 4);
      ctx.fillStyle = wt.rulerBadgeBg;
      ctx.fill();
      ctx.restore();

      fillRoundRect(ctx, bx, by, badgeW, badgeH, 4);
      ctx.strokeStyle = wt.rulerBadgeBorder;
      ctx.lineWidth = 1.0;
      ctx.stroke();

      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      var curX = bx + padX;
      var midY = by + badgeH * 0.5 + 0.5;
      for (var sj = 0; sj < segs.length; sj++) {
        if (sj > 0) {
          ctx.fillStyle = wt.rulerBadgeSub;
          ctx.fillText(sepTxt, curX, midY);
          curX += sepW;
        }
        ctx.fillStyle = wt.rulerBadgeFg;
        ctx.fillText(segs[sj], curX, midY);
        curX += segWidths[sj];
      }

      ctx.restore();
    }

    function drawCanvas() {
      if (!cv || !ctx || !sessionMeta) return false;
      var curChs = st.chs, nCh = curChs ? curChs.length : 0;
      if (!winAnim) syncHeaderUI();
      var wt = getWaveTheme();
      var cols = (nCh > 1 && st.cols === 2) ? 2 : 1;
      var nRows = cols === 2 ? Math.ceil(nCh / 2) : Math.max(1, nCh);
      var padT = hasAnyEvents ? 28 : 19, padB = 18;
      var isFS, gapY, W, H, dpr, tw, th;
      if (winAnim && winAnim.W > 0 && winAnim.H > 0) {
        isFS = Boolean(winAnim.isFS);
        gapY = isFS ? 2 : 3;
        W = winAnim.W;
        H = winAnim.H;
        dpr = winAnim.dpr;
        tw = Math.round(W * dpr);
        th = Math.round(H * dpr);
      } else {
        if (cachedWrapW <= 0 || (cachedIsFS && cachedWrapH <= 0)) refreshCanvasMetrics();
        isFS = cachedIsFS;
        gapY = isFS ? 2 : 3;
        var trackH = cols === 2 ? (nRows <= 4 ? 92 : Math.max(68, Math.floor(420 / nRows))) : (nRows <= 6 ? 70 : Math.max(56, Math.floor(420 / nRows)));
        var targetH = nCh > 0 ? Math.max(220, nRows * trackH + Math.max(0, nRows - 1) * gapY + padT + padB) : 220;
        var availFS = isFS ? cachedWrapH : 0;
        if (isFS && availFS > 60) {
          if (lastStyleHeight !== "") { cv.style.height = ""; lastStyleHeight = ""; }
        } else {
          var tgtStr = targetH + "px";
          if (lastStyleHeight !== tgtStr) { cv.style.height = tgtStr; lastStyleHeight = tgtStr; }
        }
        W = cachedWrapW;
        H = (isFS && availFS > 60) ? availFS : targetH;
        if (W <= 0 || H <= 0) return false;
        dpr = cachedDpr;
        tw = Math.round(W * dpr);
        th = Math.round(H * dpr);
      }
      if (cv.width !== tw || cv.height !== th) { cv.width = tw; cv.height = th; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = wt.bg;
      ctx.fillRect(0, 0, W, H);
      trackBoxes = [];

      if (!nCh) {
        ctx.fillStyle = wt.text; ctx.font = "600 13px sans-serif";
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText("Signal data unavailable.", W / 2, H / 2);
        return true;
      }

      var vs = winAnim ? winAnim.curVs : st.viewStartSec;
      var ws = winAnim ? winAnim.curWin : st.winSec;
      var ve = vs + ws;
      var geom = computeTrackLayout(nCh, cols, W, H, isFS, padT, padB, gapY);
      var padL = geom.padL, colW = geom.colW, colOrigins = geom.colOrigins, plotW = geom.plotW, chH = geom.chH;
      var tileW_dev = Math.max(1, Math.round((30.0 / ws) * plotW * dpr));
      var plotW_dev = Math.max(1, Math.round(plotW * dpr));

      var layout = {
        W: W,
        H: H,
        isFS: isFS,
        cols: cols,
        padT: padT,
        gapY: gapY,
        chH: chH,
        dpr: dpr,
        plotW_dev: plotW_dev,
        H_dev: th
      };
      ensureTileConfig(layout);
      lastLayout = layout;

      // Ensure visible + prefetch epochs are requested (skip during winAnim/ampPreview/glide/jump frames)
      if (!winAnim && !ampPreviewActive && !isGlideAnim && !jumpAnim) {
        requestWindowEpochs(vs, lastPanDir);
      }

      var hlStart = st.hlEp * 30.0, hlEnd = hlStart + 30.0;
      var epLineBnds = [];
      var b0 = Math.ceil(vs / 30.0) * 30.0;
      for (var bs = b0; bs <= ve + 1e-6; bs += 30.0) {
        if (bs >= vs - 1e-6 && bs <= ve + 1e-6) epLineBnds.push(bs);
      }

      // Draw track backgrounds, active-epoch highlight tint, gridlines, zero & delta lines
      for (var i = 0; i < nCh; i++) {
        var colIdx = cols === 2 ? (i % 2) : 0, rowIdx = cols === 2 ? Math.floor(i / 2) : i;
        var xBase = colOrigins[colIdx], xPlot = xBase + padL;
        var c = curChs[i], yTop = padT + rowIdx * (chH + gapY), yMid = yTop + chH / 2, yBot = yTop + chH;
        var isAmpScaled = (c.type === "eeg" || c.type === "eog");
        var yl = (isAmpScaled && st.ampScale > 0) ? st.ampScale : (c.ylim || 100);
        var rmRect = { x: xBase + 1, y: yTop + 1, w: 12, h: 12 };
        var gripRect = { x: xBase + 1, y: yTop + 14, w: 12, h: Math.max(12, chH - 15) };
        var plotRect = { x: xPlot, y: yTop, w: plotW, h: chH };
        trackBoxes.push({ idx: i, colIdx: colIdx, rowIdx: rowIdx, xBase: xBase, yTop: yTop, yBot: yBot, colW: colW, chH: chH, rm: rmRect, grip: gripRect, plot: plotRect });

        ctx.save();
        if (st.dragMode === "reorder" && st.dragChIdx === i) {
          ctx.fillStyle = wt.dragBg;
          ctx.fillRect(xBase + 1, yTop, colW - 2, chH);
        }

        var ov0 = Math.max(vs, hlStart), ov1 = Math.min(ve, hlEnd);
        if (ov1 > ov0) {
          var hx0 = xPlot + ((ov0 - vs) / ws) * plotW, hx1 = xPlot + ((ov1 - vs) / ws) * plotW;
          ctx.fillStyle = wt.hlBg;
          ctx.fillRect(hx0, yTop, hx1 - hx0, chH);
        }

        // Vertical sub-grid (5s normal, 10s when dense e.g. 90s + 2-Col)
        ctx.strokeStyle = wt.grid5s; ctx.lineWidth = 0.8; ctx.setLineDash([2, 3]);
        var gridStep = ((5.0 / ws) * plotW < 10) ? 10.0 : 5.0;
        var g0 = Math.ceil(vs / gridStep) * gridStep;
        for (var s = g0; s <= ve + 1e-6; s += gridStep) {
          if (s <= vs + 0.1 || s >= ve - 0.1) continue;
          if (Math.abs(s % 30.0) < 0.05 || Math.abs((s % 30.0) - 30.0) < 0.05) continue;
          var gx = snapHalf(xPlot + ((s - vs) / ws) * plotW);
          ctx.beginPath(); ctx.moveTo(gx, yTop); ctx.lineTo(gx, yBot); ctx.stroke();
        }
        ctx.setLineDash([]);

        if (epLineBnds.length) {
          ctx.strokeStyle = wt.epBound; ctx.lineWidth = 1.2;
          for (var ebi = 0; ebi < epLineBnds.length; ebi++) {
            var ebx = snapHalf(xPlot + ((epLineBnds[ebi] - vs) / ws) * plotW);
            if (ebx <= xPlot + 0.8 || ebx >= xPlot + plotW - 0.8) continue;
            ctx.beginPath(); ctx.moveTo(ebx, yTop); ctx.lineTo(ebx, yBot); ctx.stroke();
          }
        }

        // Zero baseline and +-37.5 uV guides (AASM 75 uV peak-to-peak slow-wave threshold)
        var yMidSnap = snapHalf(yMid);
        ctx.strokeStyle = wt.zero; ctx.lineWidth = 0.8;
        ctx.beginPath(); ctx.moveTo(xPlot, yMidSnap); ctx.lineTo(xPlot + plotW, yMidSnap); ctx.stroke();
        if (st.show75Guide && c.type === "eeg" && yl > 37.5) {
          var dy37 = (37.5 / yl) * (chH / 2);
          var yD1 = snapHalf(yMid - dy37), yD2 = snapHalf(yMid + dy37);
          ctx.strokeStyle = wt.delta; ctx.lineWidth = 0.95; ctx.setLineDash([4, 4]);
          ctx.beginPath(); ctx.moveTo(xPlot, yD1); ctx.lineTo(xPlot + plotW, yD1);
          ctx.moveTo(xPlot, yD2); ctx.lineTo(xPlot + plotW, yD2); ctx.stroke(); ctx.setLineDash([]);
        }
        ctx.restore();
      }

      // Blit 1-3 cached device-pixel epoch tiles per column (imageSmoothingEnabled=false prevents seams)
      var k0 = Math.max(0, Math.floor(vs / 30.0));
      var k1 = Math.min((sessionMeta.nEp || 1) - 1, Math.floor(Math.max(vs, ve - 1e-4) / 30.0));
      for (var colB = 0; colB < cols; colB++) {
        var rowsInC = cols === 2 ? (colB === 0 ? Math.ceil(nCh / 2) : Math.floor(nCh / 2)) : nRows;
        if (rowsInC <= 0) continue;
        var cPlotX = colOrigins[colB] + padL;
        var yBotC = padT + rowsInC * chH + (rowsInC - 1) * gapY;

        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.imageSmoothingEnabled = Boolean(winAnim);
        var clipX0 = Math.round((cPlotX + 0.5) * dpr);
        var clipW = Math.max(1, Math.round((plotW - 1) * dpr));
        var clipY0 = Math.round(padT * dpr);
        var clipH = Math.max(1, Math.round((yBotC - padT) * dpr));
        ctx.beginPath();
        ctx.rect(clipX0, clipY0, clipW, clipH);
        ctx.clip();

        if (winAnim) {
          var drawTileW_dev = (30.0 / ws) * plotW * dpr;
          var baseTileXDevW = (cPlotX + ((k0 * 30.0 - vs) / ws) * plotW) * dpr;
          if (!winAnim.tileFadeStart) winAnim.tileFadeStart = {};
          for (var ekW = k0; ekW <= k1; ekW++) {
            var toTileW = tileCache.get(ekW + "|" + colB + "|" + st.ampScale + "|" + winAnim.toWin);
            var srcTileW =
              tileCache.get(ekW + "|" + colB + "|" + st.ampScale + "|" + winAnim.srcWin) ||
              (latestTileBySlot.get(ekW + "|" + colB + "|" + winAnim.srcWin) || {}).cv;
            var dxW = baseTileXDevW + (ekW - k0) * drawTileW_dev;
            if (toTileW && srcTileW) {
              var tfKey = ekW + "|" + colB;
              if (winAnim.tileFadeStart[tfKey] === undefined) {
                winAnim.tileFadeStart[tfKey] = Math.max(0.18, winAnim.pFrac || 0);
              }
              var fStartW = winAnim.tileFadeStart[tfKey];
              var fSpanW = Math.max(0.16, 0.96 - fStartW);
              var fadeW = easeInOutCubic(Math.max(0, Math.min(1, ((winAnim.pFrac || 0) - fStartW) / fSpanW)));
              if (fadeW < 0.99) {
                ctx.globalAlpha = 1.0 - fadeW;
                ctx.drawImage(srcTileW, dxW, 0, drawTileW_dev, th);
              }
              if (fadeW > 0.01) {
                ctx.globalAlpha = fadeW;
                ctx.drawImage(toTileW, dxW, 0, drawTileW_dev, th);
              }
              ctx.globalAlpha = 1.0;
            } else {
              var onlyTileW = toTileW || srcTileW;
              if (onlyTileW) {
                ctx.globalAlpha = 1.0;
                ctx.drawImage(onlyTileW, dxW, 0, drawTileW_dev, th);
              }
            }
          }
        } else {
          var baseTileXDev = Math.round((cPlotX + ((k0 * 30.0 - vs) / ws) * plotW) * dpr);
          var easeJump = jumpAnim ? easeInOutCubic(jumpAnim.pFrac) : 1.0;
          if (jumpAnim && jumpSnapCv && jumpSnapCv.width === tw && jumpSnapCv.height === th) {
            ctx.save();
            ctx.globalAlpha = (1.0 - easeJump) * 0.65;
            ctx.imageSmoothingEnabled = true;
            var oldShiftDev = -jumpAnim.dir * 12.0 * easeJump * dpr;
            ctx.drawImage(jumpSnapCv, clipX0, clipY0, clipW, clipH, clipX0 + oldShiftDev, clipY0, clipW, clipH);
            ctx.restore();
          }
          var jumpNewShiftDev = jumpAnim ? (jumpAnim.dir * 14.0 * (1.0 - easeJump) * dpr) : 0;
          var jumpNewAlpha = jumpAnim ? (0.35 + 0.65 * easeJump) : 1.0;
          for (var ek = k0; ek <= k1; ek++) {
            var dstX = baseTileXDev + (ek - k0) * tileW_dev + jumpNewShiftDev;
            var exactTile = tileCache.get(ek + "|" + colB + "|" + st.ampScale + "|" + st.winSec);
            if (exactTile) {
              ctx.globalAlpha = jumpNewAlpha;
              ctx.imageSmoothingEnabled = !jumpAnim;
              ctx.drawImage(exactTile, dstX, 0);
              ctx.globalAlpha = 1.0;
              continue;
            }
            // During the 75ms amplitude debounce, GPU-stretch the previous tile vertically for instant feedback.
            if (ampPreviewActive) {
              var slotPrev = latestTileBySlot.get(ek + "|" + colB + "|" + st.winSec);
              if (slotPrev && slotPrev.cv && slotPrev.tileW_dev === tileW_dev && slotPrev.H_dev === th) {
                for (var pi = 0; pi < nCh; pi++) {
                  var tbP = trackBoxes[pi];
                  if (tbP.colIdx !== colB) continue;
                  var chP = curChs[pi];
                  var syDev = tbP.yTop * dpr;
                  var shDev = tbP.chH * dpr;
                  var isAmpCh = (chP.type === "eeg" || chP.type === "eog");
                  if (!isAmpCh) {
                    ctx.imageSmoothingEnabled = false;
                    ctx.drawImage(slotPrev.cv, 0, syDev, tileW_dev, shDev, dstX, syDev, tileW_dev, shDev);
                  } else {
                    var oldYl = (slotPrev.ampScale > 0) ? slotPrev.ampScale : (chP.ylim || 100);
                    var newYl = (st.ampScale > 0) ? st.ampScale : (chP.ylim || 100);
                    var scaleY = oldYl / Math.max(1e-6, newYl);
                    var yMidDev = syDev + shDev * 0.5;
                    var dstHDev = shDev * scaleY;
                    var dstYDev = yMidDev - dstHDev * 0.5;
                    ctx.save();
                    ctx.beginPath();
                    ctx.rect(clipX0, Math.round(syDev), clipW, Math.max(1, Math.round(shDev)));
                    ctx.clip();
                    ctx.imageSmoothingEnabled = true;
                    ctx.drawImage(slotPrev.cv, 0, syDev, tileW_dev, shDev, dstX, dstYDev, tileW_dev, dstHDev);
                    ctx.restore();
                  }
                }
                continue;
              }
            }
            var tileCv = getOrBakeTile(ek, colB, layout);
            if (tileCv) {
              ctx.globalAlpha = jumpNewAlpha;
              ctx.imageSmoothingEnabled = !jumpAnim;
              ctx.drawImage(tileCv, dstX, 0);
              ctx.globalAlpha = 1.0;
            } else {
              // Subtle baseline placeholder while cold-fetching epoch from backend
              ctx.save();
              ctx.globalAlpha = 0.25;
              ctx.fillStyle = wt.epMuted;
              var barPad = Math.max(6, Math.round(12 * dpr));
              var barW = Math.max(8, tileW_dev - barPad * 2);
              var barH = Math.max(2, Math.round(2 * dpr));
              for (var lbi = 0; lbi < nCh; lbi++) {
                var tbL = trackBoxes[lbi];
                if (tbL.colIdx !== colB) continue;
                var midYDev = Math.round((tbL.yTop + tbL.chH * 0.5) * dpr - barH * 0.5);
                ctx.fillRect(dstX + barPad, midYDev, barW, barH);
              }
              ctx.restore();
            }
          }
        }
        ctx.restore();
      }

      for (var j = 0; j < nCh; j++) {
        drawTrackChrome(j, trackBoxes[j], curChs[j], nCh, wt);
      }

      if (st.dragMode === "reorder" && st.dropSlot >= 0) {
        if (cols === 1) {
          var insY = (st.dropSlot >= nCh)
            ? (padT + nCh * chH + Math.max(0, nCh - 1) * gapY + 2)
            : (padT + st.dropSlot * (chH + gapY) - gapY / 2);
          ctx.strokeStyle = wt.dropBar; ctx.lineWidth = 2.5;
          ctx.beginPath(); ctx.moveTo(padL, insY); ctx.lineTo(colOrigins[0] + colW - padR, insY); ctx.stroke();
          ctx.fillStyle = wt.dropBar; ctx.beginPath(); ctx.arc(padL, insY, 4, 0, Math.PI * 2); ctx.fill();
        } else if (st.dropSlot < trackBoxes.length) {
          var tbT = trackBoxes[st.dropSlot];
          ctx.strokeStyle = wt.dropBar; ctx.lineWidth = 2.5;
          ctx.strokeRect(tbT.plot.x - 1, tbT.yTop - 1, tbT.plot.w + 2, tbT.chH + 2);
        }
      }

      // Events, Epoch # boundary chips, and bottom time axis per column
      var visEvs = [];
      for (var vei = 0; vei < allEvents.length; vei++) {
        var evA = allEvents[vei];
        if (evA.absSec >= vs && evA.absSec <= ve) visEvs.push(evA);
      }

      var epLabelBoxesByCol = [];
      for (var colI = 0; colI < cols; colI++) {
        epLabelBoxesByCol[colI] = [];
        var rowsInCol = cols === 2 ? (colI === 0 ? Math.ceil(nCh / 2) : Math.floor(nCh / 2)) : nRows;
        if (rowsInCol <= 0) continue;
        var yColBot = padT + rowsInCol * chH + (rowsInCol - 1) * gapY;
        var cPlot = colOrigins[colI] + padL;

        if (wt.epBoundOverlay) {
          ctx.save();
          ctx.strokeStyle = wt.epBoundOverlay;
          ctx.lineWidth = 1.0;
          ctx.setLineDash([4, 3]);
          var ebOv0 = Math.ceil(vs / 30.0) * 30.0;
          for (var ebOv = ebOv0; ebOv <= ve; ebOv += 30.0) {
            if (ebOv > vs + 0.05 && ebOv < ve - 0.05) {
              var ebxOv = snapHalf(cPlot + ((ebOv - vs) / ws) * plotW);
              ctx.beginPath();
              ctx.moveTo(ebxOv, padT);
              ctx.lineTo(ebxOv, yColBot);
              ctx.stroke();
            }
          }
          ctx.setLineDash([]);
          ctx.restore();
        }

        ctx.font = "700 9px sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "top";
        var epY = hasAnyEvents ? 15 : 4;
        var lastEpRx = -1e9;
        for (var ek2 = k0; ek2 <= k1; ek2++) {
          var exStart = Math.max(vs, ek2 * 30.0), exEnd = Math.min(ve, (ek2 + 1) * 30.0);
          var pxBadge = cPlot + ((exStart - vs) / ws) * plotW + 4;
          var pxEpEnd = cPlot + ((exEnd - vs) / ws) * plotW;
          var epStr = "Ep #" + (ek2 + 1);
          var twEp = ctx.measureText(epStr).width;
          if (pxBadge >= lastEpRx + 6 && pxBadge + twEp + 4 <= pxEpEnd && pxBadge + twEp + 4 < cPlot + plotW) {
            ctx.fillStyle = (ek2 === st.hlEp) ? wt.epHi : wt.epMuted;
            ctx.fillText(epStr, pxBadge, epY);
            epLabelBoxesByCol[colI].push({ x0: pxBadge, x1: pxBadge + twEp });
            lastEpRx = pxBadge + twEp;
          }
        }

        if (visEvs.length) {
          ctx.font = "700 9px sans-serif";
          var lastRx = -1e9;
          for (var ei2 = 0; ei2 < visEvs.length; ei2++) {
            var ev = visEvs[ei2];
            var ex = snapHalf(cPlot + ((ev.absSec - vs) / ws) * plotW);
            var ecol = ev.isLights ? wt.evLights : wt.evOther;
            var ebg = ev.isLights ? wt.evLightsBg : wt.evOtherBg;
            ctx.save(); ctx.strokeStyle = ecol; ctx.lineWidth = 1.4; ctx.setLineDash([4, 3]);
            ctx.beginPath(); ctx.moveTo(ex, padT); ctx.lineTo(ex, yColBot); ctx.stroke(); ctx.setLineDash([]);
            var lbl = String(ev.label || "") + " (" + Number(ev.secInEp || 0).toFixed(1) + "s)";
            var tw2 = Math.ceil(ctx.measureText(lbl).width) + 6;
            var lx = Math.max(cPlot, Math.min(cPlot + plotW - tw2, ex - tw2 / 2));
            if (lx >= lastRx + 3) {
              lastRx = lx + tw2;
              ctx.fillStyle = ebg; ctx.fillRect(lx, 1, tw2, 11);
              ctx.fillStyle = ecol; ctx.textAlign = "left"; ctx.textBaseline = "top";
              ctx.fillText(lbl, lx + 3, 2);
            }
            ctx.restore();
          }
        }

        var lblStep = 5;
        var candSteps = [5, 10, 15, 30];
        for (var si = 0; si < candSteps.length; si++) {
          if ((candSteps[si] / ws) * plotW >= 48) { lblStep = candSteps[si]; break; }
        }
        ctx.fillStyle = wt.text; ctx.strokeStyle = wt.axis; ctx.lineWidth = 1.0;
        ctx.font = "9.5px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "top";
        var tTick0 = Math.ceil(vs / 5.0) * 5.0;
        for (var sec = tTick0; sec <= ve + 1e-6; sec += 5.0) {
          var tx = snapHalf(cPlot + ((sec - vs) / ws) * plotW);
          ctx.beginPath(); ctx.moveTo(tx, yColBot); ctx.lineTo(tx, yColBot + 3); ctx.stroke();
          if (Math.abs(sec % lblStep) < 0.05 || Math.abs((sec % lblStep) - lblStep) < 0.05) {
            if (tx >= cPlot + 14 && tx <= cPlot + plotW - 14) ctx.fillText(fmtAxisSec(sec), tx, yColBot + 4);
          }
        }
      }
      drawRulerOverlay(wt, vs, ws, W, H, epLabelBoxesByCol);
      if (!st.dragMode && !snapAnimId) schedulePrebakeNeighbors();
      return true;
    }

    function getRelXY(e) {
      var r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    function hitTestPoint(px, py) {
      for (var i = 0; i < trackBoxes.length; i++) {
        var tb = trackBoxes[i];
        if (st.chs.length > 1 && px >= tb.rm.x - 2 && px <= tb.rm.x + tb.rm.w + 2 && py >= tb.rm.y - 2 && py <= tb.rm.y + tb.rm.h + 2) {
          return { zone: "remove", idx: i };
        }
        if (px >= tb.grip.x - 2 && px <= tb.grip.x + tb.grip.w + 4 && py >= tb.grip.y - 2 && py <= tb.grip.y + tb.grip.h + 2) {
          return { zone: "grip", idx: i };
        }
        if (px >= tb.plot.x && px <= tb.plot.x + tb.plot.w && py >= tb.plot.y && py <= tb.plot.y + tb.plot.h) {
          return { zone: "plot", idx: i, plotW: tb.plot.w };
        }
      }
      return { zone: null, idx: -1 };
    }

    function computeDropSlot(px, py) {
      var nCh = st.chs.length;
      var cols = (nCh > 1 && st.cols === 2) ? 2 : 1;
      if (!trackBoxes.length) return 0;
      if (cols === 1) {
        for (var i = 0; i < trackBoxes.length; i++) {
          if (py < trackBoxes[i].yTop + trackBoxes[i].chH * 0.5) return i;
        }
        return nCh;
      }
      var best = 0, bestD = 1e12;
      for (var j = 0; j < trackBoxes.length; j++) {
        var cx = trackBoxes[j].plot.x + trackBoxes[j].plot.w * 0.5, cy = trackBoxes[j].yTop + trackBoxes[j].chH * 0.5;
        var d = (px - cx) * (px - cx) + (py - cy) * (py - cy);
        if (d < bestD) { bestD = d; best = j; }
      }
      return best;
    }

    function updateHover(px, py, altKey) {
      var h = hitTestPoint(px, py);
      var nr = (h.zone === "remove") ? h.idx : -1, ng = (h.zone === "grip") ? h.idx : -1;
      if (cv) {
        var isRulerCur = (h.zone === "plot") && (st.rulerMode || Boolean(altKey));
        cv.style.cursor = (h.zone === "remove") ? "pointer" : ((h.zone === "grip") ? "grab" : (isRulerCur ? "crosshair" : ((h.zone === "plot") ? "ew-resize" : "default")));
      }
      if (nr !== st.hoverRemove || ng !== st.hoverGrip) {
        st.hoverRemove = nr; st.hoverGrip = ng;
        scheduleDraw();
      }
    }

    function commitPan(finalView) {
      st.ruler = null;
      var cep = computeCenterEp(finalView);
      st.viewStartSec = finalView;
      st.hlEp = cep;
      saveSessionView();
      drawCanvas();
      if (opts && opts.onPanCommit) opts.onPanCommit(cep, finalView);
    }

    function snapOrCommitPan(curVs) {
      if (!sessionMeta) return;
      var off = (st.winSec - 30.0) * 0.5;
      var kBase = (curVs + off) / 30.0;
      var cands = [Math.floor(kBase), Math.round(kBase), Math.ceil(kBase)];
      var bestAlign = curVs, bestDist = 1e9, mxEp = Math.max(0, (sessionMeta.nEp || 1) - 1);
      for (var ci = 0; ci < cands.length; ci++) {
        var k = Math.max(0, Math.min(mxEp, cands[ci]));
        var a = clampViewSec(k * 30.0 - off);
        var d = Math.abs(curVs - a);
        if (d < bestDist) { bestDist = d; bestAlign = a; }
      }
      var SNAP_THRESHOLD_SEC = 9.0;
      if (bestDist <= SNAP_THRESHOLD_SEC && bestDist > 0.01) {
        cancelPrebake();
        if (lastLayout) {
          ensureTileConfig(lastLayout);
          var sk0 = Math.max(0, Math.floor(bestAlign / 30.0));
          var sk1 = Math.min(mxEp, Math.floor(Math.max(bestAlign, bestAlign + st.winSec - 1e-4) / 30.0));
          for (var sek = sk0; sek <= sk1; sek++) {
            for (var scol = 0; scol < lastLayout.cols; scol++) {
              getOrBakeTile(sek, scol, lastLayout);
            }
          }
        }
        var s0 = curVs, t0 = null, lastSnapEp = st.hlEp;
        var dur = Math.round(115 + Math.min(SNAP_THRESHOLD_SEC, bestDist) * 7);
        function animSnap(now) {
          if (!sessionMeta) { snapAnimId = null; return; }
          if (t0 === null) t0 = now;
          var pFrac = Math.min(1, (now - t0) / dur), ease = 1 - Math.pow(1 - pFrac, 3);
          st.viewStartSec = s0 + (bestAlign - s0) * ease;
          var cep = computeCenterEp(st.viewStartSec);
          st.hlEp = cep;
          if (cep !== lastSnapEp) {
            lastSnapEp = cep;
            if (opts && opts.onPreviewEpoch) opts.onPreviewEpoch(cep);
          }
          drawCanvas();
          if (pFrac < 1) snapAnimId = requestAnimationFrame(animSnap);
          else { snapAnimId = null; commitPan(bestAlign); }
        }
        snapAnimId = requestAnimationFrame(animSnap);
      } else {
        commitPan(curVs);
      }
    }

    if (cv) {
      cv.addEventListener("wheel", function (e) {
        if (!sessionMeta || st.dragMode) return;
        var dx = e.deltaX || 0, dy = e.deltaY || 0;
        var isHoriz = Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0.5;
        var isShiftWheel = e.shiftKey && Math.abs(dy) > 0.5;
        if (!isHoriz && !isShiftWheel) return;
        e.preventDefault();
        stopSnapAnim();
        st.ruler = null;
        var plotW = (trackBoxes[0] && trackBoxes[0].plot.w) || Math.max(120, (cv.clientWidth || 600) - 64);
        var rawDelta = isHoriz ? dx : dy;
        if (e.deltaMode === 1) rawDelta *= 16;
        else if (e.deltaMode === 2) rawDelta *= plotW;
        var nvs = clampViewSec(st.viewStartSec + (rawDelta / plotW) * st.winSec);
        if (Math.abs(nvs - st.viewStartSec) > 1e-4) {
          lastPanDir = nvs > st.viewStartSec ? 1 : -1;
        }
        st.viewStartSec = nvs;
        var cep = computeCenterEp(nvs);
        st.hlEp = cep;
        if (opts && opts.onPreviewEpoch) opts.onPreviewEpoch(cep);
        scheduleDraw();
        wheelSnapTimer = setTimeout(function () {
          wheelSnapTimer = null;
          snapOrCommitPan(st.viewStartSec);
        }, 180);
      }, { passive: false });

      cv.addEventListener("pointerdown", function (e) {
        if (!sessionMeta || e.button !== 0) return;
        var wasSnapping = stopSnapAnim();
        var p = getRelXY(e), h = hitTestPoint(p.x, p.y);
        if (!h.zone) {
          if (st.ruler) { st.ruler = null; scheduleDraw(); }
          else if (wasSnapping) scheduleDraw();
          return;
        }
        e.preventDefault();
        cancelPrebake();
        try { cv.setPointerCapture(e.pointerId); } catch (err) {}
        if (h.zone === "remove") { st.ruler = null; st.dragMode = "remove"; st.removeIdx = h.idx; return; }
        if (h.zone === "grip") {
          st.ruler = null;
          st.dragMode = "reorder"; st.dragChIdx = h.idx; st.dropSlot = h.idx;
          cv.style.cursor = "grabbing"; scheduleDraw(); return;
        }
        if (h.zone === "plot") {
          if (st.rulerMode || e.altKey) {
            var tbR = trackBoxes[h.idx];
            var chR = st.chs[h.idx];
            if (tbR && chR) {
              var totSec = sessionMeta.totalSec || 30;
              var pxClamped = Math.max(tbR.plot.x, Math.min(tbR.plot.x + tbR.plot.w, p.x));
              var pyClamped = Math.max(tbR.yTop, Math.min(tbR.yBot, p.y));
              var tInit = Math.max(0, Math.min(totSec, st.viewStartSec + ((pxClamped - tbR.plot.x) / Math.max(1, tbR.plot.w)) * st.winSec));
              var ylInit = getEffectiveYlim(chR);
              var yMidInit = tbR.yTop + tbR.chH * 0.5;
              var vInit = ((yMidInit - pyClamped) / Math.max(1, tbR.chH * 0.5)) * ylInit;
              st.dragMode = "ruler";
              st.ruler = {
                chIdx: h.idx,
                chName: chR.name,
                t0: tInit,
                t1: tInit,
                v0: vInit,
                v1: vInit,
                startPxX: pxClamped,
                startPxY: pyClamped,
                dragPxX: 0,
                dragPxY: 0,
                active: true
              };
              cv.style.cursor = "crosshair";
              scheduleDraw();
              return;
            }
          }
          if (st.ruler) { st.ruler = null; scheduleDraw(); }
          st.dragMode = "pan"; st.panStartClientX = e.clientX; st.panStartViewSec = st.viewStartSec;
          st.panPlotW = Math.max(40, h.plotW || 600); st.panLastEp = st.hlEp;
          lastPanDir = 0;
          cv.style.cursor = "grabbing";
        }
      });

      cv.addEventListener("pointermove", function (e) {
        if (!sessionMeta) return;
        var p = getRelXY(e);
        if (!st.dragMode) { updateHover(p.x, p.y, e.altKey); return; }
        if (st.dragMode === "ruler" && st.ruler) {
          var tbR = trackBoxes[st.ruler.chIdx];
          var chR = st.chs[st.ruler.chIdx];
          if (tbR && chR) {
            var totSec = sessionMeta.totalSec || 30;
            var pxClamped = Math.max(tbR.plot.x, Math.min(tbR.plot.x + tbR.plot.w, p.x));
            var pyClamped = Math.max(tbR.yTop, Math.min(tbR.yBot, p.y));
            st.ruler.t1 = Math.max(0, Math.min(totSec, st.viewStartSec + ((pxClamped - tbR.plot.x) / Math.max(1, tbR.plot.w)) * st.winSec));
            var ylCur = getEffectiveYlim(chR);
            var yMidCur = tbR.yTop + tbR.chH * 0.5;
            st.ruler.v1 = ((yMidCur - pyClamped) / Math.max(1, tbR.chH * 0.5)) * ylCur;
            st.ruler.dragPxX = Math.max(st.ruler.dragPxX, Math.abs(pxClamped - st.ruler.startPxX));
            st.ruler.dragPxY = Math.max(st.ruler.dragPxY, Math.abs(pyClamped - st.ruler.startPxY));
            scheduleDraw();
          }
          return;
        }
        if (st.dragMode === "reorder") {
          var slot = computeDropSlot(p.x, p.y);
          if (slot !== st.dropSlot) { st.dropSlot = slot; scheduleDraw(); }
          return;
        }
        if (st.dragMode === "pan") {
          var dx = e.clientX - st.panStartClientX;
          var dt = -(dx / st.panPlotW) * st.winSec;
          var nvs = clampViewSec(st.panStartViewSec + dt);
          if (Math.abs(nvs - st.viewStartSec) > 1e-4) {
            lastPanDir = nvs > st.viewStartSec ? 1 : -1;
          }
          st.viewStartSec = nvs;
          var cep = computeCenterEp(nvs);
          if (cep !== st.panLastEp) {
            st.panLastEp = cep; st.hlEp = cep;
            if (opts && opts.onPreviewEpoch) opts.onPreviewEpoch(cep);
          }
          scheduleDraw();
        }
      });

      var onPointerUpOrCancel = function (e) {
        if (!st.dragMode || !sessionMeta) return;
        try { if (cv.hasPointerCapture && cv.hasPointerCapture(e.pointerId)) cv.releasePointerCapture(e.pointerId); } catch (err) {}
        var mode = st.dragMode; st.dragMode = null;
        var p = getRelXY(e);

        if (mode === "ruler") {
          if (st.ruler) {
            st.ruler.active = false;
            if (st.ruler.dragPxX < 3 && st.ruler.dragPxY < 3) {
              st.ruler = null;
            }
          }
          updateHover(p.x, p.y, e.altKey);
          scheduleDraw();
          return;
        }

        if (mode === "remove") {
          var h = hitTestPoint(p.x, p.y);
          if (h.zone === "remove" && h.idx === st.removeIdx && st.chs.length > 1) {
            st.chs.splice(st.removeIdx, 1);
            saveSessionView();
            scheduleDraw();
            if (opts && opts.onChannelsChanged) opts.onChannelsChanged(st.chs.map(function (x) { return x.name; }));
          }
          st.removeIdx = -1; updateHover(p.x, p.y, e.altKey); return;
        }

        if (mode === "reorder") {
          var from = st.dragChIdx, slot = st.dropSlot, cols = (st.chs.length > 1 && st.cols === 2) ? 2 : 1;
          st.dragChIdx = -1; st.dropSlot = -1;
          if (from >= 0 && from < st.chs.length && slot >= 0) {
            var targetIdx = cols === 1 ? (slot > from ? slot - 1 : slot) : slot;
            targetIdx = Math.max(0, Math.min(st.chs.length - 1, targetIdx));
            if (targetIdx !== from) {
              var item = st.chs.splice(from, 1)[0];
              st.chs.splice(targetIdx, 0, item);
              saveSessionView();
              scheduleDraw();
              if (opts && opts.onChannelsChanged) opts.onChannelsChanged(st.chs.map(function (x) { return x.name; }));
            } else { scheduleDraw(); }
          } else { scheduleDraw(); }
          updateHover(p.x, p.y, e.altKey); return;
        }

        if (mode === "pan") {
          var curVs = st.viewStartSec, moved = Math.abs(curVs - st.panStartViewSec);
          updateHover(p.x, p.y, e.altKey);
          if (moved <= 0.02) { scheduleDraw(); return; }
          snapOrCommitPan(curVs);
        }
      };

      cv.addEventListener("pointerup", onPointerUpOrCancel);
      cv.addEventListener("pointercancel", onPointerUpOrCancel);
      cv.addEventListener("pointerleave", function () {
        if (!st.dragMode && (st.hoverRemove !== -1 || st.hoverGrip !== -1)) {
          st.hoverRemove = -1; st.hoverGrip = -1; scheduleDraw();
        }
      });
      document.addEventListener("pointerdown", function (e) {
        if (!st.ruler || st.ruler.active) return;
        if (e.target === cv || (rulerBtn && rulerBtn.contains(e.target))) return;
        st.ruler = null;
        scheduleDraw();
      });
    }

    function switchCols(newCols) {
      if (!sessionMeta || st.cols === newCols) return;
      st.ruler = null;
      var curChs = st.chs, nCh = curChs ? curChs.length : 0;
      if (nCh <= 1 || !cv || !ctx || !trackBoxes.length || !lastLayout) {
        st.cols = newCols;
        saveSessionView();
        drawCanvas();
        return;
      }
      stopSnapAnim();
      cancelAmpRebake();

      var fromBoxes = trackBoxes.slice();
      var fromDpr = lastLayout.dpr;
      var fromW = cv.width / fromDpr;
      var fromH = cv.height / fromDpr;
      if (!colSnapCv) colSnapCv = document.createElement("canvas");
      colSnapCv.width = cv.width;
      colSnapCv.height = cv.height;
      var sctx = colSnapCv.getContext("2d");
      if (!sctx) {
        st.cols = newCols;
        saveSessionView();
        drawCanvas();
        return;
      }
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      sctx.clearRect(0, 0, colSnapCv.width, colSnapCv.height);
      sctx.drawImage(cv, 0, 0);

      st.cols = newCols;
      saveSessionView();
      syncHeaderUI();

      var isFS = Boolean(document.documentElement && document.documentElement.classList.contains("onera-fs-active"));
      var nRowsTo = newCols === 2 ? Math.ceil(nCh / 2) : Math.max(1, nCh);
      var trackHTo = newCols === 2 ? (nRowsTo <= 4 ? 92 : Math.max(68, Math.floor(420 / nRowsTo))) : (nRowsTo <= 6 ? 70 : Math.max(56, Math.floor(420 / nRowsTo)));
      var padT = hasAnyEvents ? 28 : 19, padB = 18, gapY = isFS ? 2 : 3;
      var targetHTo = Math.max(220, nRowsTo * trackHTo + Math.max(0, nRowsTo - 1) * gapY + padT + padB);
      var availFS = (isFS && wrapEl) ? Math.floor(wrapEl.clientHeight) : 0;
      var toH = (isFS && availFS > 60) ? availFS : targetHTo;
      var toGeom = computeTrackLayout(nCh, newCols, fromW, toH, isFS, padT, padB, gapY);
      var toBoxes = toGeom.boxes;

      var animH = Math.max(fromH, toH);
      if (!(isFS && availFS > 60)) {
        lastStyleHeight = animH + "px";
        cv.style.height = lastStyleHeight;
      }
      var animWDev = Math.round(fromW * fromDpr), animHDev = Math.round(animH * fromDpr);
      if (cv.width !== animWDev || cv.height !== animHDev) {
        cv.width = animWDev;
        cv.height = animHDev;
      }

      var toLayout = {
        W: fromW,
        H: toH,
        isFS: isFS,
        cols: toGeom.cols,
        nRows: toGeom.nRows,
        padT: padT,
        gapY: gapY,
        chH: toGeom.chH,
        dpr: fromDpr,
        plotW_dev: Math.max(1, Math.round(toGeom.plotW * fromDpr)),
        tileW_dev: Math.max(1, Math.round((30.0 / st.winSec) * toGeom.plotW * fromDpr)),
        H_dev: Math.round(toH * fromDpr)
      };
      ensureTileConfig(toLayout);
      lastLayout = toLayout;

      var vsNow = st.viewStartSec, wsNow = st.winSec, veNow = vsNow + wsNow;
      var tk0 = Math.max(0, Math.floor(vsNow / 30.0));
      var tk1 = Math.min((sessionMeta.nEp || 1) - 1, Math.floor(Math.max(vsNow, veNow - 1e-4) / 30.0));
      var colBakeQueue = [];
      for (var bek = tk0; bek <= tk1; bek++) {
        for (var bcol = 0; bcol < toLayout.cols; bcol++) {
          var bkey = bek + "|" + bcol + "|" + st.ampScale + "|" + wsNow;
          if (!tileCache.has(bkey)) colBakeQueue.push({ ep: bek, col: bcol });
        }
      }
      colBakeQueue.sort(function (a, b) {
        return Math.abs(a.ep - st.hlEp) - Math.abs(b.ep - st.hlEp);
      });
      activeBakeQueue = colBakeQueue.length ? createIncrementalTileQueue(colBakeQueue, toLayout, wsNow) : null;

      var wt = getWaveTheme();
      var padL = toGeom.padL, padR = toGeom.padR;
      var targetReady = false, fadeStartP = 0.0;

      function composeTargetSnap(curP) {
        if (!colTargetCv) colTargetCv = document.createElement("canvas");
        colTargetCv.width = Math.round(fromW * fromDpr);
        colTargetCv.height = toLayout.H_dev;
        var tctx = colTargetCv.getContext("2d");
        if (!tctx) return;
        tctx.setTransform(fromDpr, 0, 0, fromDpr, 0, 0);
        tctx.fillStyle = wt.bg;
        tctx.fillRect(0, 0, fromW, toH);

        var hlS = st.hlEp * 30.0, hlE = hlS + 30.0;
        var bndList = [];
        var bStart = Math.ceil(vsNow / 30.0) * 30.0;
        for (var bCur = bStart; bCur <= veNow + 1e-6; bCur += 30.0) {
          if (bCur >= vsNow - 1e-6 && bCur <= veNow + 1e-6) bndList.push(bCur);
        }

        for (var ti = 0; ti < nCh; ti++) {
          var tbD = toBoxes[ti], chD = curChs[ti];
          var isAmpD = (chD.type === "eeg" || chD.type === "eog");
          var ylD = (isAmpD && st.ampScale > 0) ? st.ampScale : (chD.ylim || 100);
          var xPlotD = tbD.xPlot, yTopD = tbD.yTop, yBotD = yTopD + tbD.chH, yMidD = yTopD + tbD.chH * 0.5;
          var plotWD = tbD.plotW;

          tctx.save();
          var ov0D = Math.max(vsNow, hlS), ov1D = Math.min(veNow, hlE);
          if (ov1D > ov0D) {
            var hx0D = xPlotD + ((ov0D - vsNow) / wsNow) * plotWD;
            var hx1D = xPlotD + ((ov1D - vsNow) / wsNow) * plotWD;
            tctx.fillStyle = wt.hlBg;
            tctx.fillRect(hx0D, yTopD, hx1D - hx0D, tbD.chH);
          }

          tctx.strokeStyle = wt.grid5s; tctx.lineWidth = 0.8; tctx.setLineDash([2, 3]);
          var gStepD = ((5.0 / wsNow) * plotWD < 10) ? 10.0 : 5.0;
          var g0D = Math.ceil(vsNow / gStepD) * gStepD;
          for (var sd = g0D; sd <= veNow + 1e-6; sd += gStepD) {
            if (sd <= vsNow + 0.1 || sd >= veNow - 0.1) continue;
            if (Math.abs(sd % 30.0) < 0.05 || Math.abs((sd % 30.0) - 30.0) < 0.05) continue;
            var gxD = snapHalf(xPlotD + ((sd - vsNow) / wsNow) * plotWD);
            tctx.beginPath(); tctx.moveTo(gxD, yTopD); tctx.lineTo(gxD, yBotD); tctx.stroke();
          }
          tctx.setLineDash([]);

          if (bndList.length) {
            tctx.strokeStyle = wt.epBound; tctx.lineWidth = 1.2;
            for (var ebiD = 0; ebiD < bndList.length; ebiD++) {
              var ebxD = snapHalf(xPlotD + ((bndList[ebiD] - vsNow) / wsNow) * plotWD);
              if (ebxD <= xPlotD + 0.8 || ebxD >= xPlotD + plotWD - 0.8) continue;
              tctx.beginPath(); tctx.moveTo(ebxD, yTopD); tctx.lineTo(ebxD, yBotD); tctx.stroke();
            }
          }

          var yMidSnapD = snapHalf(yMidD);
          tctx.strokeStyle = wt.zero; tctx.lineWidth = 0.8;
          tctx.beginPath(); tctx.moveTo(xPlotD, yMidSnapD); tctx.lineTo(xPlotD + plotWD, yMidSnapD); tctx.stroke();
          if (st.show75Guide && chD.type === "eeg" && ylD > 37.5) {
            var dy37D = (37.5 / ylD) * (tbD.chH / 2);
            var yD1 = snapHalf(yMidD - dy37D), yD2 = snapHalf(yMidD + dy37D);
            tctx.strokeStyle = wt.delta; tctx.lineWidth = 0.95; tctx.setLineDash([4, 4]);
            tctx.beginPath(); tctx.moveTo(xPlotD, yD1); tctx.lineTo(xPlotD + plotWD, yD1);
            tctx.moveTo(xPlotD, yD2); tctx.lineTo(xPlotD + plotWD, yD2); tctx.stroke(); tctx.setLineDash([]);
          }
          tctx.restore();
        }

        for (var colB = 0; colB < toLayout.cols; colB++) {
          var rowsInC = toLayout.cols === 2 ? (colB === 0 ? Math.ceil(nCh / 2) : Math.floor(nCh / 2)) : toLayout.nRows;
          if (rowsInC <= 0) continue;
          var cPlotX = toGeom.colOrigins[colB] + padL;
          var yBotC = padT + rowsInC * toGeom.chH + (rowsInC - 1) * gapY;

          tctx.save();
          tctx.setTransform(1, 0, 0, 1, 0, 0);
          tctx.imageSmoothingEnabled = false;
          var cX0 = Math.round((cPlotX + 0.5) * fromDpr);
          var cW = Math.max(1, Math.round((toGeom.plotW - 1) * fromDpr));
          var cY0 = Math.round(padT * fromDpr);
          var cH = Math.max(1, Math.round((yBotC - padT) * fromDpr));
          tctx.beginPath(); tctx.rect(cX0, cY0, cW, cH); tctx.clip();

          var baseXDev = Math.round((cPlotX + ((tk0 * 30.0 - vsNow) / wsNow) * toGeom.plotW) * fromDpr);
          for (var ekD = tk0; ekD <= tk1; ekD++) {
            var tileCvD = tileCache.get(ekD + "|" + colB + "|" + st.ampScale + "|" + wsNow);
            if (tileCvD) tctx.drawImage(tileCvD, baseXDev + (ekD - tk0) * toLayout.tileW_dev, 0);
          }
          tctx.restore();
        }
        targetReady = true;
        fadeStartP = curP;
      }

      colAnim = true;
      var t0 = null, dur = 220;
      function animColLayout(now) {
        if (!sessionMeta || !colAnim) { colAnim = null; snapAnimId = null; return; }
        if (t0 === null) t0 = now;
        var pFrac = Math.min(1, (now - t0) / dur);
        if (pFrac >= 1) {
          if (activeBakeQueue) { activeBakeQueue.abort(); activeBakeQueue = null; }
          colAnim = null;
          snapAnimId = null;
          drawCanvas();
          return;
        }
        if (!targetReady) {
          if (activeBakeQueue && !activeBakeQueue.isDone()) {
            activeBakeQueue.step(2.2);
          } else {
            composeTargetSnap(pFrac);
          }
        }

        var ease = easeInOutCubic(pFrac);
        var fade = 0;
        if (targetReady) {
          var fSpan = Math.max(0.18, 0.96 - fadeStartP);
          fade = easeInOutCubic(Math.max(0, Math.min(1, (pFrac - fadeStartP) / fSpan)));
        }

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.fillStyle = wt.bg;
        ctx.fillRect(0, 0, cv.width, cv.height);
        ctx.imageSmoothingEnabled = true;

        var interpTracks = [];
        for (var ci = 0; ci < nCh; ci++) {
          var fb = fromBoxes[ci], tb = toBoxes[ci];
          if (!fb || !tb) continue;
          var ix = fb.xBase + (tb.xBase - fb.xBase) * ease;
          var iy = fb.yTop + (tb.yTop - fb.yTop) * ease;
          var iw = fb.colW + (tb.colW - fb.colW) * ease;
          var ih = fb.chH + (tb.chH - fb.chH) * ease;
          var ixPlot = ix + padL;
          var iwPlot = Math.max(1, iw - padL - padR);
          var dxDev = (ixPlot + 1) * fromDpr;
          var dyDev = (iy + 1) * fromDpr;
          var dwDev = Math.max(1, (iwPlot - 2) * fromDpr);
          var dhDev = Math.max(1, (ih - 2) * fromDpr);

          if (!targetReady || fade < 0.99) {
            ctx.globalAlpha = targetReady ? (1.0 - fade) : 1.0;
            ctx.drawImage(
              colSnapCv,
              (fb.plot.x + 1) * fromDpr, (fb.yTop + 1) * fromDpr,
              Math.max(1, (fb.plot.w - 2) * fromDpr), Math.max(1, (fb.chH - 2) * fromDpr),
              dxDev, dyDev, dwDev, dhDev
            );
          }
          if (targetReady && fade > 0.01 && colTargetCv) {
            ctx.globalAlpha = fade;
            ctx.drawImage(
              colTargetCv,
              (tb.xPlot + 1) * fromDpr, (tb.yTop + 1) * fromDpr,
              Math.max(1, (tb.plotW - 2) * fromDpr), Math.max(1, (tb.chH - 2) * fromDpr),
              dxDev, dyDev, dwDev, dhDev
            );
          }
          ctx.globalAlpha = 1.0;
          interpTracks.push({
            idx: ci,
            tb: {
              xBase: ix,
              yTop: iy,
              chH: ih,
              plot: { x: ixPlot, y: iy, w: iwPlot, h: ih },
              rm: { x: ix + 1, y: iy + 1, w: 12, h: 12 },
              grip: { x: ix + 1, y: iy + 14, w: 12, h: Math.max(12, ih - 15) }
            }
          });
        }

        ctx.setTransform(fromDpr, 0, 0, fromDpr, 0, 0);
        for (var ki = 0; ki < interpTracks.length; ki++) {
          var it = interpTracks[ki];
          drawTrackChrome(it.idx, it.tb, curChs[it.idx], nCh, wt);
        }
        snapAnimId = requestAnimationFrame(animColLayout);
      }
      snapAnimId = requestAnimationFrame(animColLayout);
    }

    if (b1) b1.onclick = function () { switchCols(1); };
    if (b2) b2.onclick = function () { switchCols(2); };
    if (guide75Btn) {
      guide75Btn.onclick = function () {
        st.show75Guide = !st.show75Guide;
        saveSessionView();
        syncHeaderUI();
        scheduleDraw();
      };
    }
    if (rulerBtn) {
      rulerBtn.onclick = function () {
        st.rulerMode = !st.rulerMode;
        if (!st.rulerMode) st.ruler = null;
        syncHeaderUI();
        scheduleDraw();
      };
    }

    function switchWin(nw) {
      if (!sessionMeta || st.winSec === nw) return;
      st.ruler = null;
      stopSnapAnim();
      cancelAmpRebake();
      var oldWin = st.winSec, oldVs = st.viewStartSec, ep = st.hlEp;
      var oldAlign = alignedViewSec(ep, oldWin);
      var targetVs;
      if (Math.abs(oldVs - oldAlign) < 0.05) {
        targetVs = alignedViewSec(ep, nw);
      } else {
        var mid = oldVs + 0.5 * oldWin;
        st.winSec = nw;
        targetVs = clampViewSec(mid - 0.5 * nw);
      }
      st.winSec = nw;
      st.viewStartSec = targetVs;
      saveSessionView();
      syncHeaderUI();
      requestWindowEpochs(targetVs, 0);

      var tk0 = Math.max(0, Math.floor(targetVs / 30.0));
      var tk1 = Math.min((sessionMeta.nEp || 1) - 1, Math.floor(Math.max(targetVs, targetVs + nw - 1e-4) / 30.0));
      var colsNow = (st.chs.length > 1 && st.cols === 2) ? 2 : 1;
      var bakeQueue = [];
      for (var wk = tk0; wk <= tk1; wk++) {
        for (var wc = 0; wc < colsNow; wc++) {
          if (!tileCache.has(wk + "|" + wc + "|" + st.ampScale + "|" + nw)) {
            bakeQueue.push({ ep: wk, col: wc });
          }
        }
      }
      bakeQueue.sort(function (a, b) {
        return Math.abs(a.ep - ep) - Math.abs(b.ep - ep);
      });

      var animW = lastLayout ? lastLayout.W : (cv ? cv.clientWidth : 0);
      var animH = lastLayout ? lastLayout.H : (cv ? cv.clientHeight : 0);
      var animDpr = lastLayout ? lastLayout.dpr : Math.max(1, Math.min(window.devicePixelRatio || 1, 4));
      var animIsFS = lastLayout ? Boolean(lastLayout.isFS) : Boolean(document.documentElement && document.documentElement.classList.contains("onera-fs-active"));

      winAnim = {
        W: animW,
        H: animH,
        dpr: animDpr,
        isFS: animIsFS,
        toWin: nw,
        srcWin: oldWin,
        curWin: oldWin,
        curVs: oldVs,
        pFrac: 0,
        tileFadeStart: {}
      };
      // Bake replacement zoom tiles incrementally within a 2.2 ms/frame budget during the 210 ms transition.
      activeBakeQueue = (bakeQueue.length && lastLayout) ? createIncrementalTileQueue(bakeQueue, lastLayout, nw) : null;
      var t0 = null, dur = 210;
      function animWinZoom(now) {
        if (!sessionMeta || !winAnim) { winAnim = null; snapAnimId = null; return; }
        if (t0 === null) t0 = now;
        var pFrac = Math.min(1, (now - t0) / dur);
        if (pFrac >= 1) {
          if (activeBakeQueue) { activeBakeQueue.abort(); activeBakeQueue = null; }
          winAnim = null;
          snapAnimId = null;
          drawCanvas();
          return;
        }
        var ease = easeInOutCubic(pFrac);
        winAnim.pFrac = pFrac;
        winAnim.curWin = oldWin + (nw - oldWin) * ease;
        winAnim.curVs = oldVs + (targetVs - oldVs) * ease;
        if (activeBakeQueue && !activeBakeQueue.isDone()) {
          activeBakeQueue.step(2.2);
        }
        drawCanvas();
        snapAnimId = requestAnimationFrame(animWinZoom);
      }
      snapAnimId = requestAnimationFrame(animWinZoom);
    }

    if (w30) w30.onclick = function () { switchWin(30); };
    if (w60) w60.onclick = function () { switchWin(60); };
    if (w90) w90.onclick = function () { switchWin(90); };

    if (ampSel) {
      ampSel.onchange = function () {
        var nv = parseInt(ampSel.value, 10);
        if (isNaN(nv)) nv = 0;
        ampSel.blur();
        if (st.ampScale !== nv) {
          triggerAmpScaleChange(nv);
        }
      };
    }

    if (addSel) {
      addSel.onchange = function () {
        var v = addSel.value;
        addSel.value = "";
        addSel.blur();
        if (v && opts && opts.onAddChannel) opts.onAddChannel(v);
      };
    }

    if (typeof ResizeObserver !== "undefined") {
      var ro = new ResizeObserver(function () { refreshCanvasMetrics(); scheduleDraw(); });
      if (wrapEl) ro.observe(wrapEl);
      else if (cv) ro.observe(cv);
    }
    window.addEventListener("resize", function () { refreshCanvasMetrics(); scheduleDraw(); });

    return {
      setSession: function (sessionData, activeEp) {
        stopSnapAnim();
        cancelAmpRebake();
        lastLayout = null;
        lastStyleHeight = "";
        if (colSnapCv) { colSnapCv.width = 0; colSnapCv.height = 0; }
        if (colTargetCv) { colTargetCv.width = 0; colTargetCv.height = 0; }
        if (jumpSnapCv) { jumpSnapCv.width = 0; jumpSnapCv.height = 0; }
        sessionGen++;
        epochCache.clear();
        tileCache.clear();
        latestTileBySlot.clear();
        clearCanvasPool();
        inFlightEpochs.clear();
        activePrefetchCount = 0;
        lastTileConfigKey = "";
        lastPanDir = 0;
        prefetchTargets = [];

        sessionMeta = {
          sessionKey: sessionData.session_key,
          nEp: sessionData.n_ep,
          totalSec: sessionData.total_sec,
          ep0ClockSec: sessionData.ep0_clock_sec || 0
        };

        var eventsByEp = sessionData.epoch_events || {};
        allEvents = [];
        var epKeys = Object.keys(eventsByEp);
        for (var ki = 0; ki < epKeys.length; ki++) {
          var epIdx = parseInt(epKeys[ki], 10);
          var lst = eventsByEp[epKeys[ki]] || [];
          for (var li = 0; li < lst.length; li++) {
            allEvents.push({
              absSec: epIdx * 30.0 + Number(lst[li][0] || 0),
              secInEp: Number(lst[li][0] || 0),
              label: String(lst[li][1] || ""),
              isLights: String(lst[li][1] || "").toLowerCase().indexOf("lights") >= 0
            });
          }
        }
        allEvents.sort(function (a, b) { return a.absSec - b.absSec; });
        hasAnyEvents = allEvents.length > 0;

        var saved = viewStates[sessionMeta.sessionKey];
        if (saved && saved.chs && saved.chs.length) {
          st.chs = saved.chs.slice();
          st.cols = saved.cols === 2 ? 2 : 1;
          st.winSec = (saved.winSec === 60 || saved.winSec === 90) ? saved.winSec : 30;
          st.ampScale = Number(saved.ampScale || 0);
          if (saved.show75Guide !== undefined) st.show75Guide = Boolean(saved.show75Guide);
        } else {
          var chList = [];
          var dChs = sessionData.display_chs || [];
          var metaMap = sessionData.channel_meta || {};
          for (var ci = 0; ci < dChs.length; ci++) {
            if (metaMap[dChs[ci]]) chList.push(metaMap[dChs[ci]]);
          }
          st.chs = chList;
          st.cols = 1;
          st.winSec = 30;
          st.ampScale = 0;
        }
        st.hlEp = Math.max(0, Math.min(sessionMeta.nEp - 1, activeEp || 0));
        st.viewStartSec = alignedViewSec(st.hlEp, st.winSec);
        st.dragMode = null; st.hoverRemove = -1; st.hoverGrip = -1; st.ruler = null;
        saveSessionView();
        refreshCanvasMetrics();
        drawCanvas();
      },

      jumpToEpoch: function (epIdx, jumpOpts) {
        if (!sessionMeta) return;
        var ep = Math.max(0, Math.min(sessionMeta.nEp - 1, Math.round(Number(epIdx) || 0)));
        var prevEp = st.hlEp;
        var fromVs = st.viewStartSec;
        stopSnapAnim();
        lastPanDir = ep > prevEp ? 1 : (ep < prevEp ? -1 : 0);
        st.hlEp = ep;
        var targetVs = alignedViewSec(ep, st.winSec);
        var distSec = Math.abs(targetVs - fromVs);
        if (ep !== prevEp || distSec >= 0.05) {
          st.ruler = null;
        }
        var wantAnim = Boolean(jumpOpts && jumpOpts.animate);
        var tk0 = Math.max(0, Math.floor(targetVs / 30.0));
        var tk1 = Math.min((sessionMeta.nEp || 1) - 1, Math.floor(Math.max(targetVs, targetVs + st.winSec - 1e-4) / 30.0));

        if (wantAnim && distSec >= 0.05 && distSec <= st.winSec * 1.5) {
          cancelPrebake();
          requestWindowEpochs(targetVs, lastPanDir);
          if (lastLayout) {
            ensureTileConfig(lastLayout);
            for (var tek = tk0; tek <= tk1; tek++) {
              for (var tcol = 0; tcol < lastLayout.cols; tcol++) {
                getOrBakeTile(tek, tcol, lastLayout);
              }
            }
          }
          isGlideAnim = true;
          var t0 = null, dur = 130;
          function animGlide(now) {
            if (!sessionMeta || !isGlideAnim) { isGlideAnim = false; snapAnimId = null; return; }
            if (t0 === null) t0 = now;
            var pFrac = Math.min(1, (now - t0) / dur);
            var ease = 1 - Math.pow(1 - pFrac, 3);
            st.viewStartSec = fromVs + (targetVs - fromVs) * ease;
            drawCanvas();
            if (pFrac < 1) {
              snapAnimId = requestAnimationFrame(animGlide);
            } else {
              isGlideAnim = false;
              snapAnimId = null;
              st.viewStartSec = targetVs;
              saveSessionView();
              drawCanvas();
            }
          }
          snapAnimId = requestAnimationFrame(animGlide);
          return;
        }

        if (wantAnim && distSec > st.winSec * 1.5 && cv && cv.width > 0 && lastLayout) {
          var allCached = true;
          for (var cek = tk0; cek <= tk1; cek++) {
            if (!isEpochCachedAllCh(cek, st.chs)) { allCached = false; break; }
          }
          if (allCached) {
            if (!jumpSnapCv) jumpSnapCv = document.createElement("canvas");
            jumpSnapCv.width = cv.width;
            jumpSnapCv.height = cv.height;
            var jctx = jumpSnapCv.getContext("2d");
            if (jctx) {
              jctx.setTransform(1, 0, 0, 1, 0, 0);
              jctx.clearRect(0, 0, jumpSnapCv.width, jumpSnapCv.height);
              jctx.drawImage(cv, 0, 0);
              cancelPrebake();
              st.viewStartSec = targetVs;
              saveSessionView();
              ensureTileConfig(lastLayout);
              for (var jek = tk0; jek <= tk1; jek++) {
                for (var jcol = 0; jcol < lastLayout.cols; jcol++) {
                  getOrBakeTile(jek, jcol, lastLayout);
                }
              }
              jumpAnim = { dir: lastPanDir || 1, pFrac: 0 };
              var jt0 = null, jDur = 80;
              function animJump(now) {
                if (!sessionMeta || !jumpAnim) { jumpAnim = null; snapAnimId = null; return; }
                if (jt0 === null) jt0 = now;
                var pFracJ = Math.min(1, (now - jt0) / jDur);
                jumpAnim.pFrac = pFracJ;
                drawCanvas();
                if (pFracJ < 1) {
                  snapAnimId = requestAnimationFrame(animJump);
                } else {
                  jumpAnim = null;
                  snapAnimId = null;
                  drawCanvas();
                }
              }
              snapAnimId = requestAnimationFrame(animJump);
              return;
            }
          }
        }

        st.viewStartSec = targetVs;
        saveSessionView();
        drawCanvas();
      },

      setPrefetchTargets: function (epList) {
        var next = [];
        var seen = new Set();
        var nEp = sessionMeta ? (sessionMeta.nEp || 1) : 0;
        if (Array.isArray(epList)) {
          for (var i = 0; i < epList.length; i++) {
            var ep = Math.round(Number(epList[i]));
            if (!isFinite(ep) || ep < 0 || (nEp > 0 && ep >= nEp) || seen.has(ep)) continue;
            seen.add(ep);
            next.push(ep);
          }
        }
        prefetchTargets = next;
        if (idleBakeQueue) {
          idleBakeQueue.abort();
          idleBakeQueue = null;
        }
        if (sessionMeta && !st.dragMode && !snapAnimId) {
          scheduleBackgroundPrefetch();
          schedulePrebakeNeighbors();
        }
      },

      addChannel: function (chMeta) {
        if (!sessionMeta || !chMeta) return;
        for (var i = 0; i < st.chs.length; i++) {
          if (st.chs[i].name === chMeta.name) return;
        }
        st.chs.push(chMeta);
        saveSessionView();
        drawCanvas();
      },

      getVisibleChannelNames: function () {
        return st.chs.map(function (c) { return c.name; });
      },

      stepAmpScale: function (delta) {
        if (!sessionMeta || !delta) return;
        var presets = getFixedAmpPresets();
        var nv = resolveAmpStepTarget(Number(st.ampScale || 0), delta, presets, getActiveAutoEegYlim());
        if (nv !== st.ampScale) {
          triggerAmpScaleChange(nv);
        }
      },

      setTheme: function (theme) {
        themeMode = normTheme(theme);
        cachedWaveTheme = null;
        scheduleDraw();
      },

      resizeAndDraw: function () {
        refreshCanvasMetrics();
        scheduleDraw();
      },

      hasRuler: function () {
        return Boolean(st.ruler);
      },

      clearRuler: function () {
        if (st.ruler) {
          st.ruler = null;
          scheduleDraw();
        }
      }
    };
  }

  window.OneraWaveforms = { create: createWaveformsController };
})();
