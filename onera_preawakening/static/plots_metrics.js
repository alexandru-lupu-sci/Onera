/**
 * @fileoverview Regional, phase-coupling, complexity, and functional connectivity
 * Canvas 2D charts: diverging asymmetry bars, circular SO-spindle polar plots,
 * grouped complexity bars, and dwPLI² matrices.
 */
(function (global) {
  "use strict";

  var C = global.OneraPlotsCore;
  var getThemePalette = C.getThemePalette;
  var snapHalf = C.snapHalf;
  var formatBandTitle = C.formatBandTitle;
  var hideTip = C.hideTip;
  var showTip = C.showTip;
  var escHtml = C.escHtml;
  var setupCanvasSize = C.setupCanvasSize;

  /** Create a symmetric zero-centered horizontal bar chart for asymmetry or AP gradient indices. */
  function createDivergingBarChart(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var PAD = { L: 138, R: 46, T: 16, B: 28 };
    var items = [];
    var axisLabel = "Log Index";
    var hoverIdx = -1;
    var rowBoxes = [];

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());
      rowBoxes = [];

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      if (!items.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No matching channel pairs / regions", W / 2, H / 2);
        return;
      }

      var padL = PAD.L, padR = PAD.R, padT = PAD.T, padB = PAD.B;
      var plotW = Math.max(60, W - padL - padR);
      var plotH = Math.max(50, H - padT - padB);
      var maxAbs = 0.2;
      items.forEach(function (it) {
        if (it.value != null && isFinite(it.value)) {
          maxAbs = Math.max(maxAbs, Math.abs(it.value) * 1.18);
        }
      });
      var zeroX = padL + plotW * 0.5;
      var toX = function (v) { return zeroX + (v / maxAbs) * (plotW * 0.5); };

      // Zero center line
      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(snapHalf(zeroX), padT);
      ctx.lineTo(snapHalf(zeroX), padT + plotH);
      ctx.stroke();

      var n = items.length;
      var rowH = plotH / n;
      var barH = Math.max(12, Math.min(28, rowH * 0.62));

      for (var i = 0; i < n; i++) {
        var it = items[i];
        var cy = padT + (i + 0.5) * rowH;
        rowBoxes.push({ idx: i, y0: padT + i * rowH, y1: padT + (i + 1) * rowH });

        ctx.fillStyle = (hoverIdx === i) ? th.fg : th.muted;
        ctx.font = "700 11px sans-serif";
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(it.label, padL - 8, cy);

        if (it.value == null || !isFinite(it.value)) continue;
        var vx = toX(it.value);
        var bx = Math.min(zeroX, vx);
        var bw = Math.max(2, Math.abs(vx - zeroX));
        var isPos = it.value >= 0;
        ctx.fillStyle = isPos ? th.sageFill : th.steelFill;
        ctx.strokeStyle = isPos ? th.sage : th.steel;
        ctx.lineWidth = (hoverIdx === i) ? 2 : 1.2;
        ctx.fillRect(bx, cy - barH / 2, bw, barH);
        ctx.strokeRect(bx, cy - barH / 2, bw, barH);

        ctx.fillStyle = isPos ? th.sage : th.steel;
        ctx.font = "700 10.5px sans-serif";
        ctx.textAlign = isPos ? "left" : "right";
        ctx.fillText((it.value >= 0 ? "+" : "") + it.value.toFixed(3), isPos ? (vx + 5) : (vx - 5), cy);
      }

      ctx.fillStyle = th.muted;
      ctx.font = "600 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillText(axisLabel, padL + plotW / 2, padT + plotH + 6);
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!rowBoxes.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var hit = -1;
      for (var i = 0; i < rowBoxes.length; i++) {
        if (cy >= rowBoxes[i].y0 && cy <= rowBoxes[i].y1) { hit = i; break; }
      }
      hoverIdx = hit;
      if (hit < 0) {
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var it = items[hit];
      var html = "<strong>" + escHtml(it.label) + "</strong><br/>" +
                 escHtml(axisLabel) + ": <strong>" + (it.value != null ? ((it.value >= 0 ? "+" : "") + it.value.toFixed(4)) : "—") + "</strong>";
      if (it.sub) html += "<br/>" + escHtml(it.sub);
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverIdx = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    return {
      setData: function (newItems, labelTxt) {
        items = newItems || [];
        if (labelTxt) axisLabel = labelTxt;
        hoverIdx = -1;
        scheduleDraw();
      },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create an interactive circular phase histogram for SO–spindle coupling
   * (0° = Top SO Up-state Peak, clockwise, ±180° = Bottom Down-state Trough)
   * with a resultant vector arrow proportional to MVL in [0, 1].
   */
  function createPolarPhaseChart(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var hist = null;
    var hoverBin = -1;
    var wedges = [];

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());
      wedges = [];

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      var counts = (hist && hist.bin_counts) || [];
      var edges = (hist && hist.bin_edges_deg) || [];
      var maxC = 0;
      var totalC = 0;
      for (var i = 0; i < counts.length; i++) {
        totalC += counts[i];
        if (counts[i] > maxC) maxC = counts[i];
      }

      if (!counts.length || totalC === 0) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No coupled SO–spindle events detected", W / 2, H / 2);
        return;
      }

      var cx = W * 0.5;
      var cy = H * 0.52;
      var R = Math.max(40, Math.min(W, H) * 0.34);

      // Concentric rings
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      for (var rStep = 0.25; rStep <= 1.01; rStep += 0.25) {
        ctx.beginPath();
        ctx.arc(cx, cy, R * rStep, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
      ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
      ctx.stroke();

      // Polar wedges (0 deg = 12 o'clock Up-state, positive clockwise)
      for (var bi = 0; bi < counts.length; bi++) {
        var a0Deg = edges[bi];
        var a1Deg = edges[bi + 1];
        // Subtract 90° so 0° sits at 12 o'clock (SO Up-state) rather than Canvas 0 rad (3 o'clock)
        var rad0 = (a0Deg - 90) * Math.PI / 180;
        var rad1 = (a1Deg - 90) * Math.PI / 180;
        var radR = maxC > 0 ? (counts[bi] / maxC) * R : 0;
        if (radR > 0) {
          ctx.fillStyle = th.steelFill;
          ctx.strokeStyle = (hoverBin === bi) ? th.fg : th.steel;
          ctx.lineWidth = (hoverBin === bi) ? 2.0 : 1.1;
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.arc(cx, cy, radR, rad0, rad1);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }
        wedges.push({ idx: bi, a0: a0Deg, a1: a1Deg, rad0: rad0, rad1: rad1, count: counts[bi], total: totalC, cx: cx, cy: cy, R: R });
      }

      // Resultant MVL vector arrow (strictly proportional to MVL in [0, 1])
      if (hist.preferred_phase_deg != null && hist.mvl != null) {
        var prefRad = (Number(hist.preferred_phase_deg) - 90) * Math.PI / 180;
        var mvlRaw = Number(hist.mvl);
        var mvlClamped = Math.max(0, Math.min(1, isFinite(mvlRaw) ? mvlRaw : 0));
        var vecLen = mvlClamped * R;
        if (vecLen > 0) {
          var vx = cx + Math.cos(prefRad) * vecLen;
          var vy = cy + Math.sin(prefRad) * vecLen;
          ctx.strokeStyle = th.sage;
          ctx.lineWidth = 2.6;
          ctx.beginPath();
          ctx.moveTo(cx, cy);
          ctx.lineTo(vx, vy);
          ctx.stroke();
          var headLen = Math.min(8, Math.max(3, vecLen * 0.35));
          ctx.fillStyle = th.sage;
          ctx.beginPath();
          ctx.moveTo(vx, vy);
          ctx.lineTo(vx - headLen * Math.cos(prefRad - 0.45), vy - headLen * Math.sin(prefRad - 0.45));
          ctx.lineTo(vx - headLen * Math.cos(prefRad + 0.45), vy - headLen * Math.sin(prefRad + 0.45));
          ctx.closePath();
          ctx.fill();
        }
      }

      // Cardinal phase labels (0° = Top SO Peak / Up-state, ±180° = Bottom SO Trough / Down-state)
      ctx.fillStyle = th.fg;
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText("0° (SO Peak)", cx, cy - R - 7);
      ctx.textBaseline = "top";
      ctx.fillText("±180° (SO Trough)", cx, cy + R + 7);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText("+90°", cx + R + 7, cy);
      ctx.textAlign = "right";
      ctx.fillText("−90°", cx - R - 7, cy);
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!wedges.length) return;
      var rect = canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left;
      var my = e.clientY - rect.top;
      var w0 = wedges[0];
      var dx = mx - w0.cx, dy = my - w0.cy;
      var dist = Math.hypot(dx, dy);
      if (dist > w0.R + 6) {
        hoverBin = -1;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var deg = (Math.atan2(dy, dx) * 180 / Math.PI) + 90;
      while (deg > 180) deg -= 360;
      while (deg <= -180) deg += 360;
      var hit = -1;
      for (var i = 0; i < wedges.length; i++) {
        if (deg >= wedges[i].a0 && deg <= wedges[i].a1) { hit = i; break; }
      }
      hoverBin = hit;
      if (hit >= 0) {
        var wd = wedges[hit];
        var pct = wd.total > 0 ? ((100 * wd.count) / wd.total).toFixed(1) : "0.0";
        showTip(tooltipEl, rect.width, rect.height, mx, my,
          "<strong>SO Phase [" + wd.a0 + "°, " + wd.a1 + "°]</strong><br/>Coupled Spindles: <strong>" + wd.count + "</strong> (" + pct + "%)");
      } else {
        hideTip(tooltipEl);
      }
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverBin = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    return {
      setData: function (newHist) { hist = newHist || null; hoverBin = -1; scheduleDraw(); },
      setTheme: rt.setTheme
    };
  }

  /** Create a paired per-channel vertical bar chart for normalized LZC and Spectral Entropy. */
  function createGroupedBarChart(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var PAD = { L: 46, R: 16, T: 28, B: 38 };
    var items = [];
    var hoverIdx = -1;
    var barBoxes = [];

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());
      barBoxes = [];

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      if (!items.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No complexity data available", W / 2, H / 2);
        return;
      }

      var padL = PAD.L, padR = PAD.R, padT = PAD.T, padB = PAD.B;
      var plotW = Math.max(60, W - padL - padR);
      var plotH = Math.max(60, H - padT - padB);
      var yMax = 1.1;
      for (var k = 0; k < items.length; k++) {
        var lzcV = items[k].lzc;
        var seV = items[k].spectral_entropy;
        if (lzcV != null && isFinite(Number(lzcV))) yMax = Math.max(yMax, Number(lzcV) * 1.12);
        if (seV != null && isFinite(Number(seV))) yMax = Math.max(yMax, Number(seV) * 1.12);
      }
      var toY = function (v) { return padT + plotH - (v / yMax) * plotH; };

      // Grid lines
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (var yv = 0.2; yv <= yMax + 1e-6; yv += 0.2) {
        var gy = snapHalf(toY(yv));
        ctx.moveTo(padL, gy);
        ctx.lineTo(padL + plotW, gy);
      }
      ctx.stroke();

      var grpW = plotW / items.length;
      var bw = Math.max(4, Math.min(22, grpW * 0.34));
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var gx = padL + (i + 0.5) * grpW;
        if (it.lzc != null && isFinite(Number(it.lzc))) {
          var y1 = toY(Number(it.lzc));
          ctx.fillStyle = th.steelFill;
          ctx.strokeStyle = th.steel;
          ctx.lineWidth = (hoverIdx === i) ? 2 : 1.1;
          ctx.fillRect(gx - bw - 1, y1, bw, padT + plotH - y1);
          ctx.strokeRect(gx - bw - 1, y1, bw, padT + plotH - y1);
        }

        if (it.spectral_entropy != null && isFinite(Number(it.spectral_entropy))) {
          var y2 = toY(Number(it.spectral_entropy));
          ctx.fillStyle = th.sageFill;
          ctx.strokeStyle = th.sage;
          ctx.lineWidth = (hoverIdx === i) ? 2 : 1.1;
          ctx.fillRect(gx + 1, y2, bw, padT + plotH - y2);
          ctx.strokeRect(gx + 1, y2, bw, padT + plotH - y2);
        }

        barBoxes.push({ idx: i, x0: padL + i * grpW, x1: padL + (i + 1) * grpW });

        ctx.fillStyle = (hoverIdx === i) ? th.fg : th.muted;
        ctx.font = "700 10px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        if (items.length <= 14 || i % 2 === 0) {
          ctx.fillText(it.channel, gx, padT + plotH + 6);
        }
      }

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      // Y ticks
      ctx.fillStyle = th.muted;
      ctx.font = "500 10px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var yv2 = 0; yv2 <= yMax + 1e-6; yv2 += 0.2) {
        ctx.fillText(yv2.toFixed(1), padL - 6, toY(yv2));
      }

      // Top Legend
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = th.steel;
      ctx.fillRect(padL, 10, 12, 6);
      ctx.fillStyle = th.fg;
      ctx.fillText("LZC (norm)", padL + 16, 13);
      var lx2 = padL + 95;
      ctx.fillStyle = th.sage;
      ctx.fillRect(lx2, 10, 12, 6);
      ctx.fillStyle = th.fg;
      ctx.fillText("Spectral Entropy", lx2 + 16, 13);
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!barBoxes.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var hit = -1;
      for (var i = 0; i < barBoxes.length; i++) {
        if (cx >= barBoxes[i].x0 && cx <= barBoxes[i].x1) { hit = i; break; }
      }
      hoverIdx = hit;
      if (hit < 0) {
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var it = items[hit];
      var fmtComp = function (v, dec) {
        return (v != null && isFinite(Number(v))) ? Number(v).toFixed(dec) : "—";
      };
      var tipLines = [
        "<strong>" + escHtml(it.channel) + "</strong>",
        "LZC: <strong>" + fmtComp(it.lzc, 3) + "</strong> · SpecEn: <strong>" + fmtComp(it.spectral_entropy, 3) + "</strong>"
      ];
      var extraParts = [];
      if (it.perm_entropy != null && isFinite(Number(it.perm_entropy))) {
        extraParts.push("PermEn: <strong>" + fmtComp(it.perm_entropy, 3) + "</strong>");
      }
      if (it.hjorth_mobility != null && isFinite(Number(it.hjorth_mobility))) {
        extraParts.push("Hjorth Mob: <strong>" + fmtComp(it.hjorth_mobility, 2) + " Hz</strong>");
      }
      if (it.hjorth_complexity != null && isFinite(Number(it.hjorth_complexity))) {
        extraParts.push("Comp: <strong>" + fmtComp(it.hjorth_complexity, 2) + "</strong>");
      }
      if (extraParts.length) tipLines.push(extraParts.join(" · "));
      showTip(tooltipEl, rect.width, rect.height, cx, cy, tipLines.join("<br/>"));
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverIdx = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    return {
      setData: function (newItems) { items = newItems || []; hoverIdx = -1; scheduleDraw(); },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create a single- or multi-panel debiased squared wPLI (`dwPLI²` in [0, 1]) heatmap
   * chart with optional diverging `RdBu_r` difference panels and cell hover inspection.
   */
  function createWpliMatrixChart(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var channels = [];
    var matrix = [];
    var bandName = "Alpha";
    var multiPanels = null;
    var hoverCell = null;
    var gridGeoms = [];

    var WPLI_STOPS = {
      light: [
        [244, 247, 250],
        [200, 220, 233],
        [109, 157, 197],
        [44, 122, 123],
        [19, 78, 74]
      ],
      night: [
        [17, 25, 38],
        [27, 48, 72],
        [44, 88, 124],
        [56, 137, 140],
        [107, 212, 200]
      ],
      dark: [
        [5, 7, 10],
        [18, 32, 46],
        [34, 67, 89],
        [49, 110, 111],
        [94, 168, 158]
      ]
    };

    var DIV_STOPS = [
      [33, 102, 172],
      [146, 197, 222],
      [247, 247, 247],
      [244, 165, 130],
      [178, 24, 43]
    ];

    function interpColor(tNorm, stops) {
      var t = Math.max(0, Math.min(1, tNorm)) * (stops.length - 1);
      var i = Math.min(stops.length - 2, Math.floor(t));
      var f = t - i;
      var r = Math.round(stops[i][0] + (stops[i + 1][0] - stops[i][0]) * f);
      var g = Math.round(stops[i][1] + (stops[i + 1][1] - stops[i][1]) * f);
      var b = Math.round(stops[i][2] + (stops[i + 1][2] - stops[i][2]) * f);
      return [r, g, b];
    }

    function drawSinglePanel(ctx, th, p, boxX, boxY, boxW, boxH, panelIdx) {
      var chs = p.channels || [];
      var mat = p.matrix || [];
      var n = chs.length;
      if (!n || !mat.length) return;
      var isDiff = Boolean(p.diverging);
      var stops = isDiff ? DIV_STOPS : (WPLI_STOPS[rt.getTheme()] || WPLI_STOPS.light);
      var vmin = p.vmin != null ? Number(p.vmin) : 0.0;
      var vmax = p.vmax != null ? Number(p.vmax) : 0.1;
      if (!isDiff && p.vmax == null) {
        for (var r = 0; r < n; r++) {
          for (var c = 0; c < n; c++) {
            if (r !== c && mat[r] && mat[r][c] > vmax) vmax = mat[r][c];
          }
        }
        vmax = Math.min(1.0, Math.max(0.2, Math.ceil(vmax * 10) / 10));
      } else if (isDiff && p.vmax == null) {
        var mAbs = 0.05;
        for (var r2 = 0; r2 < n; r2++) {
          for (var c2 = 0; c2 < n; c2++) {
            if (r2 !== c2 && mat[r2] && Math.abs(mat[r2][c2]) > mAbs) mAbs = Math.abs(mat[r2][c2]);
          }
        }
        vmin = -mAbs;
        vmax = mAbs;
      }

      var hasTitle = Boolean(p.label);
      var padL = panelIdx === 0 ? 54 : 18;
      var padT = (hasTitle ? 26 : 10) + (n > 8 ? 38 : 24);
      var padR = 54;
      var padB = 14;
      var side = Math.max(60, Math.min(boxW - padL - padR, boxH - padT - padB));
      var x0 = Math.round(boxX + padL + (boxW - padL - padR - side) * 0.5);
      var y0 = Math.round(boxY + padT + (boxH - padT - padB - side) * 0.5);
      var cell = side / n;

      gridGeoms.push({
        panelIdx: panelIdx,
        x0: x0, y0: y0, side: side, cell: cell, n: n,
        channels: chs, matrix: mat, band: p.band || bandName, isDiff: isDiff, label: p.label || ""
      });

      if (hasTitle) {
        ctx.fillStyle = th.fg;
        ctx.font = "700 11px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillText(p.label, x0 + side * 0.5, boxY + 6);
      }

      var span = Math.max(1e-6, vmax - vmin);
      for (var ri = 0; ri < n; ri++) {
        for (var ci = 0; ci < n; ci++) {
          var cx = x0 + ci * cell;
          var cy = y0 + ri * cell;
          if (ri === ci) {
            ctx.fillStyle = th.grid;
            ctx.fillRect(cx, cy, cell, cell);
          } else {
            var val = Number((mat[ri] && mat[ri][ci]) || 0);
            var tNorm = (val - vmin) / span;
            var rgb = interpColor(tNorm, stops);
            ctx.fillStyle = "rgb(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + ")";
            ctx.fillRect(cx, cy, cell, cell);
            if (n <= 10 && cell >= 24) {
              // ITU-R BT.601 relative luminance selects readable dark vs light cell text
              var lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
              ctx.fillStyle = lum > 0.58 ? "#1e242c" : "#f8fafc";
              ctx.font = "600 9px sans-serif";
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.fillText(val.toFixed(2), cx + cell * 0.5, cy + cell * 0.5);
            }
          }
          ctx.strokeStyle = th.bg;
          ctx.lineWidth = 0.7;
          ctx.strokeRect(cx, cy, cell, cell);
        }
      }

      if (hoverCell && hoverCell.panelIdx === panelIdx) {
        ctx.strokeStyle = th.fg;
        ctx.lineWidth = 2;
        ctx.strokeRect(x0 + hoverCell.c * cell, y0 + hoverCell.r * cell, cell, cell);
      }

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(x0), snapHalf(y0), Math.round(side), Math.round(side));

      ctx.fillStyle = th.fg;
      ctx.font = "700 9.5px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      if (panelIdx === 0 || n <= 12) {
        for (var li = 0; li < n; li++) {
          ctx.fillText(chs[li], x0 - 5, y0 + (li + 0.5) * cell);
        }
      }

      for (var ti = 0; ti < n; ti++) {
        var lx = x0 + (ti + 0.5) * cell;
        ctx.save();
        ctx.translate(lx, y0 - 5);
        if (n > 8) {
          ctx.rotate(-Math.PI / 4);
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
        } else {
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
        }
        ctx.fillText(chs[ti], 0, 0);
        ctx.restore();
      }

      var cbX = x0 + side + 10;
      var cbW = 10;
      for (var py = 0; py < side; py++) {
        var frac = 1.0 - py / Math.max(1, side - 1);
        var cRgb = interpColor(frac, stops);
        ctx.fillStyle = "rgb(" + cRgb[0] + "," + cRgb[1] + "," + cRgb[2] + ")";
        ctx.fillRect(cbX, y0 + py, cbW, 1.5);
      }
      ctx.strokeStyle = th.frame;
      ctx.strokeRect(snapHalf(cbX), snapHalf(y0), cbW, Math.round(side));
      ctx.fillStyle = th.muted;
      ctx.font = "500 9.5px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText((isDiff && vmax > 0 ? "+" : "") + vmax.toFixed(2), cbX + cbW + 4, y0 + 4);
      ctx.fillText(((vmin + vmax) * 0.5).toFixed(2), cbX + cbW + 4, y0 + side * 0.5);
      ctx.fillText(vmin.toFixed(2), cbX + cbW + 4, y0 + side - 4);
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());
      gridGeoms = [];

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      var panels = (multiPanels && multiPanels.length)
        ? multiPanels
        : ((channels.length && matrix.length) ? [{ channels: channels, matrix: matrix, band: bandName, diverging: false }] : []);

      if (!panels.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No dwPLI² matrix available", W / 2, H / 2);
        return;
      }

      var nP = panels.length;
      var pW = W / nP;
      for (var pi = 0; pi < nP; pi++) {
        drawSinglePanel(ctx, th, panels[pi], pi * pW, 0, pW, H, pi);
      }
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!gridGeoms.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var hit = null;
      for (var i = 0; i < gridGeoms.length; i++) {
        var g = gridGeoms[i];
        if (cx >= g.x0 && cx <= g.x0 + g.side && cy >= g.y0 && cy <= g.y0 + g.side) {
          hit = g;
          break;
        }
      }
      if (!hit) {
        hoverCell = null;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var col = Math.min(hit.n - 1, Math.floor((cx - hit.x0) / hit.cell));
      var row = Math.min(hit.n - 1, Math.floor((cy - hit.y0) / hit.cell));
      hoverCell = { panelIdx: hit.panelIdx, r: row, c: col };
      var val = (row === col) ? 0.0 : Number((hit.matrix[row] && hit.matrix[row][col]) || 0);
      var prefix = hit.label ? (escHtml(hit.label) + "<br/>") : "";
      var metricLbl = hit.isDiff ? ("Δ " + formatBandTitle(hit.band) + " dwPLI²") : (formatBandTitle(hit.band) + " dwPLI²");
      showTip(tooltipEl, rect.width, rect.height, cx, cy,
        prefix + "<strong>" + escHtml(hit.channels[row]) + " ↔ " + escHtml(hit.channels[col]) + "</strong><br/>" +
        escHtml(metricLbl) + ": <strong>" + (row === col ? "—" : ((hit.isDiff && val > 0 ? "+" : "") + val.toFixed(4))) + "</strong>");
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverCell = null;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    return {
      setData: function (chs, mat, bName) {
        multiPanels = null;
        channels = chs || [];
        matrix = mat || [];
        bandName = bName || "Alpha";
        hoverCell = null;
        scheduleDraw();
      },
      setMultiData: function (panels) {
        channels = [];
        matrix = [];
        multiPanels = (panels && panels.length) ? panels : null;
        hoverCell = null;
        scheduleDraw();
      },
      setTheme: rt.setTheme
    };
  }

  global.OneraPlots = global.OneraPlots || {};
  global.OneraPlots.createDivergingBarChart = createDivergingBarChart;
  global.OneraPlots.createPolarPhaseChart = createPolarPhaseChart;
  global.OneraPlots.createGroupedBarChart = createGroupedBarChart;
  global.OneraPlots.createWpliMatrixChart = createWpliMatrixChart;
})(window);
