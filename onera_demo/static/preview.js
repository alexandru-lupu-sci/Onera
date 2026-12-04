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

  function getHypTheme(mode) {
    if (mode === "dark") {
      return {
        bg: "#000000", grid: "rgba(122,136,156,0.14)", frame: "rgba(122,136,156,0.28)",
        text: "#a6b3c4", line: "#6fa3d4", remBar: "#9e85c9",
        wakeFill: "rgba(208,152,74,0.13)", previewBg: "rgba(95,143,214,0.18)", previewBorder: "#6fa3d4",
        maDot: "#cc727c", evLine: "rgba(158,133,201,0.55)", artLine: "rgba(204,114,124,0.65)"
      };
    }
    if (mode === "night") {
      return {
        bg: "#161f2e", grid: "rgba(148,163,184,0.16)", frame: "rgba(148,163,184,0.34)",
        text: "#cbd5e1", line: "#85b6e5", remBar: "#ba9fe0",
        wakeFill: "rgba(245,198,134,0.16)", previewBg: "rgba(121,179,232,0.18)", previewBorder: "#79b3e8",
        maDot: "#eb848e", evLine: "rgba(186,159,224,0.62)", artLine: "rgba(235,132,142,0.72)"
      };
    }
    return {
      bg: "#ffffff", grid: "rgba(100,116,139,0.18)", frame: "rgba(100,116,139,0.34)",
      text: "#334155", line: "#4778a8", remBar: "#8b72be",
      wakeFill: "rgba(242,185,116,0.22)", previewBg: "rgba(91,143,217,0.14)", previewBorder: "#5b8fd9",
      maDot: "#de6b76", evLine: "rgba(139,114,190,0.55)", artLine: "rgba(222,107,118,0.70)"
    };
  }

  function getWaveTheme(mode) {
    if (mode === "dark") {
      return {
        bg: "#000000", text: "#a6b3c4", label: "#c8d2df", axis: "#5a687c",
        border: "#263347", zero: "rgba(122,136,156,0.22)", grid5s: "rgba(122,136,156,0.14)",
        evLine: "rgba(158,133,201,0.88)", artLine: "rgba(204,114,124,0.92)",
        traces: { eeg: "#79ace0", eog: "#62bfb0", emg: "#d6858f", misc: "#8e9eb3" }
      };
    }
    if (mode === "night") {
      return {
        bg: "#161f2e", text: "#cbd5e1", label: "#e2e8f0", axis: "#64748b",
        border: "#475569", zero: "rgba(148,163,184,0.26)", grid5s: "rgba(148,163,184,0.18)",
        evLine: "rgba(182,158,235,0.92)", artLine: "rgba(235,132,142,0.94)",
        traces: { eeg: "#8ec0fa", eog: "#73d4c5", emg: "#f299a2", misc: "#aab8ca" }
      };
    }
    return {
      bg: "#ffffff", text: "#334155", label: "#1e293b", axis: "#475569",
      border: "#cbd5e1", zero: "rgba(148,163,184,0.42)", grid5s: "rgba(148,163,184,0.30)",
      evLine: "rgba(109,84,166,0.90)", artLine: "rgba(210,72,88,0.92)",
      traces: { eeg: "#2f63ab", eog: "#268074", emg: "#b54854", misc: "#475569" }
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
    var hoverEp = -1;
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

      // Wake background shading + active preview highlight
      for (var i = 0; i < stagePlan.length; i++) {
        var x0 = padL + i * epW;
        if (stagePlan[i] === "W") {
          ctx.fillStyle = th.wakeFill;
          ctx.fillRect(x0, padT, Math.max(1, epW), m.plotH);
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
      ctx.textAlign = "center";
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
        hoverEp = -1;
        return;
      }
      var ep = epFromPx(px, m);
      hoverEp = ep;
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

      // 5s vertical gridlines + time axis
      ctx.font = "600 10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textAlign = "center";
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

        // Plot trace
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

      // Outer border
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
      { key: "delta", label: "Delta (0.5–4 Hz)", color: "#4a73b8" },
      { key: "theta", label: "Theta (4–8 Hz)", color: "#5b8fd9" },
      { key: "alpha", label: "Alpha (8–12 Hz)", color: "#5fb388" },
      { key: "sigma", label: "Sigma (12–15 Hz)", color: "#8b72be" },
      { key: "beta", label: "Beta (15–30 Hz)", color: "#d98236" }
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
