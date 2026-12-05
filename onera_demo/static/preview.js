/* Interactive HTML5 Canvas Controllers for Onera Demo Data Generator */
(function () {
  "use strict";

  var STAGE_Y = { W: 4, REM: 3, N1: 2, N2: 1, N3: 0 };
  var Y_LABELS = [
    { y: 4, label: "W" },
    { y: 3, label: "REM" },
    { y: 2, label: "N1" },
    { y: 1, label: "N2" },
    { y: 0, label: "N3" }
  ];

  function pad2(n) { return n < 10 ? "0" + n : String(n); }
  function fmtMmSs(totalSec) {
    var s = Math.max(0, Math.round(totalSec));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sc = s % 60;
    return h > 0 ? (h + ":" + pad2(m) + ":" + pad2(sc)) : (pad2(m) + ":" + pad2(sc));
  }

  var wakeHatchCache = {};

  function getWakeHatchPattern(ctx, mode, stripeColor) {
    if (wakeHatchCache[mode]) return wakeHatchCache[mode];
    try {
      var patCanvas = document.createElement("canvas");
      patCanvas.width = 8;
      patCanvas.height = 8;
      var pctx = patCanvas.getContext("2d");
      if (!pctx) return null;
      // Draw center and corner-wrapping diagonals so 8x8 tile edges join seamlessly.
      pctx.strokeStyle = stripeColor;
      pctx.lineWidth = 1;
      pctx.beginPath();
      pctx.moveTo(0, 8);
      pctx.lineTo(8, 0);
      pctx.moveTo(-4, 4);
      pctx.lineTo(4, -4);
      pctx.moveTo(4, 12);
      pctx.lineTo(12, 4);
      pctx.stroke();
      var pat = ctx.createPattern(patCanvas, "repeat");
      wakeHatchCache[mode] = pat;
      return pat;
    } catch (e) {
      return null;
    }
  }

  function getHypTheme(mode) {
    if (mode === "dark") {
      return {
        mode: "dark",
        bg: "#000000", grid: "#16181d", frame: "#1f2228",
        text: "#9da4b0", line: "#6a8eb3", remBar: "#558f6e",
        wakeFill: "rgba(148, 163, 184, 0.06)", wakeStripe: "rgba(148, 163, 184, 0.09)", wakeEdge: "rgba(148, 163, 184, 0.18)",
        previewBg: "rgba(216, 222, 233, 0.12)", previewBorder: "#d8dee9",
        maDot: "#ad6168", evLine: "rgba(106,142,179,0.55)", artLine: "rgba(173,97,104,0.65)"
      };
    }
    if (mode === "night") {
      return {
        mode: "night",
        bg: "#12151a", grid: "rgba(148, 168, 196, 0.10)", frame: "#303846",
        text: "#a3b0c2", line: "#9db9d9", remBar: "#68b08c",
        wakeFill: "rgba(148, 168, 196, 0.07)", wakeStripe: "rgba(148, 168, 196, 0.11)", wakeEdge: "rgba(148, 168, 196, 0.22)",
        previewBg: "rgba(110, 164, 222, 0.16)", previewBorder: "#6ea4de",
        maDot: "#e06370", evLine: "rgba(110, 164, 222, 0.58)", artLine: "rgba(224, 99, 112, 0.72)"
      };
    }
    return {
      mode: "light",
      bg: "#ffffff", grid: "rgba(94,103,117,0.16)", frame: "rgba(94,103,117,0.32)",
      text: "#2c3440", line: "#36516d", remBar: "#3d9964",
      wakeFill: "rgba(100, 116, 139, 0.08)", wakeStripe: "rgba(100, 116, 139, 0.11)", wakeEdge: "rgba(100, 116, 139, 0.22)",
      previewBg: "rgba(13, 148, 136, 0.14)", previewBorder: "#0d9488",
      maDot: "#dc3c48", evLine: "rgba(43, 120, 197, 0.55)", artLine: "rgba(220, 60, 72, 0.72)"
    };
  }

  function getWaveTheme(mode) {
    if (mode === "dark") {
      return {
        bg: "#000000", text: "#9da4b0", label: "#d4d8de", axis: "#686f7a",
        border: "#1f2228", zero: "#16181d", grid5s: "#16181d",
        evLine: "rgba(106,142,179,0.88)", artLine: "rgba(173,97,104,0.92)",
        traces: { eeg: "#79a0c8", eog: "#64b0a4", emg: "#c47d85", misc: "#8c94a0" }
      };
    }
    if (mode === "night") {
      return {
        bg: "#12151a", text: "#a3b0c2", label: "#e8edf5", axis: "#758398",
        border: "#303846", zero: "rgba(148, 168, 196, 0.16)", grid5s: "rgba(148, 168, 196, 0.10)",
        evLine: "rgba(110, 164, 222, 0.92)", artLine: "rgba(224, 99, 112, 0.92)",
        traces: { eeg: "#93b4db", eog: "#78c2ad", emg: "#d9828c", misc: "#94a3b8" }
      };
    }
    return {
      bg: "#ffffff", text: "#2c3440", label: "#1e242c", axis: "#5e6775",
      border: "#c5ccd6", zero: "rgba(140,148,160,0.40)", grid5s: "rgba(140,148,160,0.30)",
      evLine: "rgba(43, 120, 197, 0.90)", artLine: "rgba(220, 60, 72, 0.92)",
      traces: { eeg: "#335075", eog: "#2b7a62", emg: "#a8424b", misc: "#4b5563" }
    };
  }

  function createHypnogramPainter(opts) {
    var canvas = opts.canvas;
    var tip = opts.tooltip;
    var ctx = canvas ? canvas.getContext("2d") : null;
    var themeMode = opts.theme || "light";
    var stagePlan = [];
    var maSet = new Set();
    var eventsList = [];
    var artTimes = [];
    var previewIdx = 0;
    var activeBrush = "W";
    var isPainting = false;
    var lastPaintedEp = -1;
    var padL = 44, padR = 12, padT = 14, padB = 22;

    function getMetrics() {
      var wrap = canvas.parentElement;
      var W = (wrap && wrap.clientWidth) || canvas.clientWidth || 720;
      var H = (wrap && wrap.clientHeight) || canvas.clientHeight || 176;
      return { W: W, H: H, plotW: Math.max(40, W - padL - padR), plotH: Math.max(40, H - padT - padB) };
    }

    function epFromPx(px, m) {
      if (!stagePlan.length) return -1;
      var frac = (px - padL) / m.plotW;
      var idx = Math.floor(frac * stagePlan.length);
      return Math.max(0, Math.min(stagePlan.length - 1, idx));
    }

    function yToPx(y, m) {
      // Reserve 0.35-unit padding above W (4) and below N3 (0) so traces clear the frame border.
      return padT + m.plotH - ((y + 0.35) / 4.7) * m.plotH;
    }

    function draw() {
      if (!canvas || !ctx) return;
      var m = getMetrics();
      var dpr = window.devicePixelRatio || 1;
      var targetW = Math.round(m.W * dpr);
      var targetH = Math.round(m.H * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      var th = getHypTheme(themeMode);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, m.W, m.H);

      var n = Math.max(1, stagePlan.length);
      var epW = m.plotW / n;

      // Grid lines + Y-axis stage labels
      ctx.font = "600 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      Y_LABELS.forEach(function (item) {
        var py = Math.floor(yToPx(item.y, m)) + 0.5;
        ctx.strokeStyle = th.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, py);
        ctx.lineTo(padL + m.plotW, py);
        ctx.stroke();

        ctx.fillStyle = th.text;
        ctx.fillText(item.label, padL - 7, py);
      });

      // Wake background shading (cool slate + 45 deg diagonal hatching) + active preview highlight
      var hatchPat = getWakeHatchPattern(ctx, th.mode, th.wakeStripe);
      for (var i = 0; i < stagePlan.length; i++) {
        var x0 = padL + i * epW;
        if (stagePlan[i] === "W") {
          var wW = Math.max(1, epW);
          ctx.fillStyle = th.wakeFill;
          ctx.fillRect(x0, padT, wW, m.plotH);
          if (hatchPat) {
            ctx.fillStyle = hatchPat;
            ctx.fillRect(x0, padT, wW, m.plotH);
          }
          if (th.wakeEdge && wW >= 3) {
            ctx.strokeStyle = th.wakeEdge;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(Math.floor(x0) + 0.5, padT);
            ctx.lineTo(Math.floor(x0) + 0.5, padT + m.plotH);
            ctx.moveTo(Math.floor(x0 + wW) + 0.5, padT);
            ctx.lineTo(Math.floor(x0 + wW) + 0.5, padT + m.plotH);
            ctx.stroke();
          }
        }
        if (i === previewIdx) {
          ctx.fillStyle = th.previewBg;
          ctx.fillRect(x0, padT, Math.max(3, epW), m.plotH);
          ctx.strokeStyle = th.previewBorder;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x0 + 0.5, padT + 0.5, Math.max(3, epW) - 1, m.plotH - 1);
        }
      }

      // Event & Artifact vertical guide ticks
      var totalSec = n * 30;
      eventsList.forEach(function (ev) {
        var ex = padL + Math.max(0, Math.min(1, ev.t_sec / totalSec)) * m.plotW;
        ctx.strokeStyle = th.evLine;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(ex, padT);
        ctx.lineTo(ex, padT + m.plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      });
      artTimes.forEach(function (tSec) {
        var ax = padL + Math.max(0, Math.min(1, tSec / totalSec)) * m.plotW;
        ctx.strokeStyle = th.artLine;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(ax, padT);
        ctx.lineTo(ax, padT + 8);
        ctx.stroke();
      });

      // Step curve
      if (stagePlan.length) {
        ctx.strokeStyle = th.line;
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (var j = 0; j < stagePlan.length; j++) {
          var sx0 = padL + j * epW;
          var sx1 = padL + (j + 1) * epW;
          var sy = yToPx(STAGE_Y[stagePlan[j]] !== undefined ? STAGE_Y[stagePlan[j]] : 4, m);
          if (j === 0) ctx.moveTo(sx0, sy);
          else ctx.lineTo(sx0, sy);
          ctx.lineTo(sx1, sy);
        }
        ctx.stroke();

        // Highlight REM segments + +MA dots
        for (var k = 0; k < stagePlan.length; k++) {
          if (stagePlan[k] === "REM") {
            var rx0 = padL + k * epW;
            var ry = yToPx(STAGE_Y.REM, m);
            ctx.strokeStyle = th.remBar;
            ctx.lineWidth = 4;
            ctx.beginPath();
            ctx.moveTo(rx0, ry);
            ctx.lineTo(rx0 + epW, ry);
            ctx.stroke();
          }
          if (maSet.has(k)) {
            var mx = padL + (k + 0.5) * epW;
            ctx.fillStyle = th.maDot;
            ctx.beginPath();
            ctx.arc(mx, padT + 6, 3.2, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // Frame & X-axis time ticks
      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(padL + 0.5, padT + 0.5, m.plotW - 1, m.plotH - 1);

      var tickCount = Math.min(8, Math.max(2, Math.floor(m.plotW / 110)));
      ctx.fillStyle = th.text;
      ctx.font = "600 10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textBaseline = "top";
      for (var ti = 0; ti <= tickCount; ti++) {
        var frac = ti / tickCount;
        var tx = padL + frac * m.plotW;
        if (ti === 0) ctx.textAlign = "left";
        else if (ti === tickCount) ctx.textAlign = "right";
        else ctx.textAlign = "center";
        ctx.fillText(fmtMmSs(frac * totalSec), tx, padT + m.plotH + 5);
      }
    }

    function updateTooltip(clientX, clientY) {
      if (!tip || !canvas) return;
      var rect = canvas.getBoundingClientRect();
      var px = clientX - rect.left;
      var py = clientY - rect.top;
      var m = getMetrics();
      if (px < padL || px > padL + m.plotW || py < padT || py > padT + m.plotH) {
        tip.style.display = "none";
        return;
      }
      var ep = epFromPx(px, m);
      if (ep < 0 || ep >= stagePlan.length) {
        tip.style.display = "none";
        return;
      }
      var st = stagePlan[ep];
      var t0 = ep * 30;
      var maTxt = maSet.has(ep) ? " · +MA" : "";
      tip.textContent = "Ep " + (ep + 1) + "/" + stagePlan.length + " (" + fmtMmSs(t0) + ") · " + st + maTxt;
      tip.style.display = "block";
      var left = Math.min(m.W - 180, Math.max(8, px + 10));
      var top = Math.max(4, py - 28);
      tip.style.left = left + "px";
      tip.style.top = top + "px";
    }

    function handlePointerAction(e, isStart) {
      var rect = canvas.getBoundingClientRect();
      var px = e.clientX - rect.left;
      var m = getMetrics();
      var ep = epFromPx(px, m);
      if (ep < 0) return;

      if (activeBrush === "INSPECT" || e.shiftKey) {
        if (opts.onSelectEpoch) opts.onSelectEpoch(ep);
        return;
      }
      if (isStart) {
        if (opts.onStrokeStart) opts.onStrokeStart();
        lastPaintedEp = -1;
      }
      if (ep !== lastPaintedEp) {
        // Interpolate fast drags for stage brushes, but skip +MA so toggles don't flip unexpectedly.
        if (lastPaintedEp >= 0 && Math.abs(ep - lastPaintedEp) > 1 && activeBrush !== "MA") {
          var step = ep > lastPaintedEp ? 1 : -1;
          for (var k = lastPaintedEp + step; k !== ep + step; k += step) {
            if (opts.onPaintEpoch) opts.onPaintEpoch(k, activeBrush);
          }
        } else {
          if (opts.onPaintEpoch) opts.onPaintEpoch(ep, activeBrush);
        }
        lastPaintedEp = ep;
      }
    }

    if (canvas) {
      canvas.addEventListener("pointerdown", function (e) {
        if (e.button !== 0) return;
        isPainting = true;
        try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
        handlePointerAction(e, true);
      });
      canvas.addEventListener("pointermove", function (e) {
        updateTooltip(e.clientX, e.clientY);
        if (isPainting) handlePointerAction(e, false);
      });
      canvas.addEventListener("pointerup", function () {
        if (isPainting) {
          isPainting = false;
          lastPaintedEp = -1;
          if (opts.onStrokeEnd) opts.onStrokeEnd();
        }
      });
      canvas.addEventListener("pointercancel", function () {
        isPainting = false;
        lastPaintedEp = -1;
      });
      canvas.addEventListener("pointerleave", function () {
        if (tip) tip.style.display = "none";
      });

      if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(draw).observe(canvas.parentElement || canvas);
      }
    }

    return {
      setData: function (data) {
        stagePlan = Array.isArray(data.stagePlan) ? data.stagePlan : [];
        maSet = new Set(data.maEpochs || []);
        eventsList = Array.isArray(data.events) ? data.events : [];
        artTimes = Array.isArray(data.artifactTimes) ? data.artifactTimes : [];
        if (data.previewIdx !== undefined) previewIdx = data.previewIdx;
        draw();
      },
      setPreviewIdx: function (idx) {
        previewIdx = idx;
        draw();
      },
      setBrush: function (brush) {
        activeBrush = brush;
        if (canvas) {
          canvas.style.cursor = brush === "INSPECT" ? "pointer" : "crosshair";
        }
      },
      setTheme: function (t) {
        themeMode = t || "light";
        draw();
      },
      redraw: draw
    };
  }

  function createWaveformPreview(opts) {
    var canvas = opts.canvas;
    var wrap = opts.wrap;
    var ctx = canvas ? canvas.getContext("2d") : null;
    var themeMode = opts.theme || "light";
    var payload = null;
    var scaleUv = 100;
    var viewFilter = "key";

    function selectVisibleChannels(chs) {
      if (!chs || !chs.length) return [];
      if (viewFilter === "all") return chs;
      if (viewFilter === "eeg") {
        var eeg = chs.filter(function (c) { return c.kind === "eeg"; });
        return eeg.length ? eeg : chs;
      }
      if (viewFilter === "poly") {
        var poly = chs.filter(function (c) { return c.kind !== "eeg"; });
        return poly.length ? poly : chs;
      }
      // "key": representative 6 channels across cortex + EOG/EMG
      var pref = ["F3", "C3", "O1", "EOG1", "EMG1", "M1"];
      var picked = chs.filter(function (c) { return pref.indexOf(c.name) >= 0; });
      return picked.length ? picked : chs.slice(0, 6);
    }

    function draw() {
      if (!canvas || !ctx) return;
      var chs = payload ? selectVisibleChannels(payload.channels) : [];
      var nCh = Math.max(1, chs.length);
      // Scale container height to channel count so lanes stay readable when switching filters.
      var targetCssH = Math.max(250, Math.min(540, nCh * 48 + 38));
      if (wrap && wrap.style.height !== targetCssH + "px") {
        wrap.style.height = targetCssH + "px";
      }
      var W = (wrap && wrap.clientWidth) || canvas.clientWidth || 720;
      var H = (wrap && wrap.clientHeight) || targetCssH;
      var dpr = window.devicePixelRatio || 1;
      var targetW = Math.round(W * dpr);
      var targetH = Math.round(H * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      var th = getWaveTheme(themeMode);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      var padL = 62, padR = 14, padT = 18, padB = 22;
      var plotW = Math.max(60, W - padL - padR);
      var plotH = Math.max(60, H - padT - padB);

      if (!payload || !chs.length) {
        ctx.fillStyle = th.text;
        ctx.font = "600 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("Synthesizing preview...", W / 2, H / 2);
        return;
      }

      var winSec = payload.window_sec || 30;
      var startSec = payload.start_sec || 0;

      // Vertical time gridlines (2s steps in 10s zoom, 5s otherwise) + time axis
      ctx.font = "600 10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textBaseline = "top";
      var stepSec = winSec <= 10 ? 2 : 5;
      for (var t = 0; t <= winSec; t += stepSec) {
        var gx = Math.floor(padL + (t / winSec) * plotW) + 0.5;
        ctx.strokeStyle = th.grid5s;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(gx, padT);
        ctx.lineTo(gx, padT + plotH);
        ctx.stroke();

        ctx.fillStyle = th.axis;
        if (t === 0) ctx.textAlign = "left";
        else if (t === winSec) ctx.textAlign = "right";
        else ctx.textAlign = "center";
        ctx.fillText(fmtMmSs(startSec + t), gx, padT + plotH + 5);
      }

      // Draw each channel lane
      var rowH = plotH / chs.length;
      for (var ci = 0; ci < chs.length; ci++) {
        var ch = chs[ci];
        var cy = padT + (ci + 0.5) * rowH;

        // Zero baseline
        ctx.strokeStyle = th.zero;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(padL, Math.floor(cy) + 0.5);
        ctx.lineTo(padL + plotW, Math.floor(cy) + 0.5);
        ctx.stroke();
        ctx.setLineDash([]);

        // Left channel label + dot
        var traceColor = th.traces[ch.kind] || th.traces.eeg;
        ctx.fillStyle = traceColor;
        ctx.beginPath();
        ctx.arc(12, cy, 3.3, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = th.label;
        ctx.font = "700 11.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(ch.name, 20, cy);

        // Determine channel half-scale (uV)
        var samples = ch.samples || [];
        var halfUv = scaleUv;
        if (halfUv <= 0) {
          var maxAbs = 25;
          for (var si = 0; si < samples.length; si++) {
            var av = Math.abs(samples[si]);
            if (av > maxAbs) maxAbs = av;
          }
          halfUv = Math.min(600, maxAbs * 1.15);
        }

        // Clip each trace to its lane so high-amplitude artifacts cannot bleed into neighbors.
        if (samples.length > 1) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(padL, padT + ci * rowH, plotW, rowH);
          ctx.clip();

          ctx.strokeStyle = traceColor;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          var ampPx = rowH * 0.44;
          var denom = samples.length - 1;
          for (var p = 0; p < samples.length; p++) {
            var x = padL + (p / denom) * plotW;
            var norm = samples[p] / halfUv;
            var y = cy - norm * ampPx;
            if (p === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
          ctx.restore();
        }
      }

      // Scale legend at top-right
      var shownHalf = scaleUv > 0 ? ("±" + scaleUv + " µV") : "Auto µV";
      ctx.fillStyle = th.axis;
      ctx.font = "600 10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText(shownHalf, padL + plotW, padT - 3);

      // Events & artifacts overlay lines
      (payload.events_in_window || []).forEach(function (ev) {
        var ex = padL + Math.max(0, Math.min(1, ev.rel_sec / winSec)) * plotW;
        ctx.strokeStyle = th.evLine;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(ex, padT);
        ctx.lineTo(ex, padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = th.evLine;
        ctx.font = "700 10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        ctx.textAlign = ex > padL + plotW - 90 ? "right" : "left";
        ctx.textBaseline = "top";
        ctx.fillText(ev.name, ex + (ex > padL + plotW - 90 ? -4 : 4), padT + 2);
      });

      (payload.artifacts_in_window || []).forEach(function (art) {
        var ax = padL + Math.max(0, Math.min(1, art.rel_sec / winSec)) * plotW;
        ctx.strokeStyle = th.artLine;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(ax, padT);
        ctx.lineTo(ax, padT + plotH);
        ctx.stroke();

        ctx.fillStyle = th.artLine;
        ctx.font = "700 10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        ctx.textAlign = ax > padL + plotW - 90 ? "right" : "left";
        ctx.textBaseline = "bottom";
        ctx.fillText("⚠ " + art.kind, ax + (ax > padL + plotW - 90 ? -4 : 4), padT + plotH - 3);
      });

      ctx.strokeStyle = th.border;
      ctx.lineWidth = 1;
      ctx.strokeRect(padL + 0.5, padT + 0.5, plotW - 1, plotH - 1);
    }

    if (canvas && typeof ResizeObserver !== "undefined") {
      new ResizeObserver(draw).observe(wrap || canvas);
    }

    return {
      setPayload: function (p) {
        payload = p;
        draw();
      },
      setScaleUv: function (v) {
        scaleUv = Number(v) || 0;
        draw();
      },
      setViewFilter: function (f) {
        viewFilter = f || "key";
        draw();
      },
      setTheme: function (t) {
        themeMode = t || "light";
        draw();
      },
      redraw: draw
    };
  }

  function renderPsdBar(containerEl, payload) {
    if (!containerEl || !payload || !payload.psd_bands) return;
    var bands = [
      { key: "delta", label: "Delta (0.5–4 Hz)", color: "#4a6f94" },
      { key: "theta", label: "Theta (4–8 Hz)", color: "#6a8eb3" },
      { key: "alpha", label: "Alpha (8–12 Hz)", color: "#5a9a74" },
      { key: "sigma", label: "Sigma (12–15 Hz)", color: "#749c88" },
      { key: "beta", label: "Beta (15–30 Hz)", color: "#64748b" }
    ];
    var html = bands.map(function (b) {
      var info = payload.psd_bands[b.key] || { pct: 0, uv2: 0 };
      var pct = Math.max(0, Math.min(100, Number(info.pct) || 0));
      return (
        '<div class="psd-band-cell">' +
          '<div class="psd-band-top">' +
            '<span>' + b.label + '</span>' +
            '<span style="color:' + b.color + ';">' + pct.toFixed(1) + '%</span>' +
          '</div>' +
          '<div class="psd-band-track"><div class="psd-band-fill" style="width:' + pct + '%;background:' + b.color + ';"></div></div>' +
        '</div>'
      );
    }).join("");
    html += '<div class="meta-pill" title="PSD channel & powerline energy">' +
      '<span>PSD: <strong>' + (payload.psd_channel || "C3") + '</strong></span>' +
      (payload.line_uv2 > 0 ? (' · Line ' + payload.line_uv2.toFixed(0) + ' µV²') : '') +
      '</div>';
    containerEl.innerHTML = html;
  }

  window.OneraDemoPreview = {
    createHypnogramPainter: createHypnogramPainter,
    createWaveformPreview: createWaveformPreview,
    renderPsdBar: renderPsdBar
  };
})();
