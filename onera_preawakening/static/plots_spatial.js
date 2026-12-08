/**
 * @fileoverview Spatial and time-frequency Canvas 2D visualizations:
 * interpolated scalp topography grids with isolines, scrubbable/split-window
 * timelines, and uint8 colormap-LUT spectrogram viewers.
 */
(function (global) {
  "use strict";

  var C = global.OneraPlotsCore;
  var STAGE_COLORS = C.STAGE_COLORS;
  var getThemePalette = C.getThemePalette;
  var snapHalf = C.snapHalf;
  var formatBandTitle = C.formatBandTitle;
  var hideTip = C.hideTip;
  var showTip = C.showTip;
  var escHtml = C.escHtml;
  var setupCanvasSize = C.setupCanvasSize;
  var niceStep = C.niceStep;
  var getColormapLut = C.getColormapLut;
  var decodeBase64Bytes = C.decodeBase64Bytes;
  var createTopMarkerManager = C.createTopMarkerManager;

  /**
   * Create an interactive condition-by-band scalp topography grid rendered from
   * quantized uint8 grids, clipped to the head polygon, with marching-squares
   * isolines, sensor dots, per-cell colorbars, and nearest-electrode tooltips.
   */
  function createTopomapStrip(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var data = null;
    var cellBoxes = [];
    var offCanvas = document.createElement("canvas");

    function strokePolyline(ctx, pts, ox, oy, size) {
      if (!pts || pts.length < 2) return;
      ctx.beginPath();
      for (var i = 0; i < pts.length; i++) {
        var px = ox + pts[i][0] * size;
        var py = oy + pts[i][1] * size;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }

    function drawIsolines(ctx, u8, res, ox, oy, size, levels) {
      // Lightweight marching-squares contour segments inside scalp head
      var cellW = size / (res - 1);
      var cellH = size / (res - 1);
      ctx.beginPath();
      for (var li = 0; li < levels.length; li++) {
        var lvl = levels[li];
        for (var r = 0; r < res - 1; r++) {
          for (var c = 0; c < res - 1; c++) {
            var v00 = u8[r * res + c];
            var v10 = u8[r * res + c + 1];
            var v11 = u8[(r + 1) * res + c + 1];
            var v01 = u8[(r + 1) * res + c];
            // 4-bit corner bitmask (v00=8, v10=4, v11=2, v01=1) selects marching-squares edge intersections.
            var idx = (v00 >= lvl ? 8 : 0) | (v10 >= lvl ? 4 : 0) | (v11 >= lvl ? 2 : 0) | (v01 >= lvl ? 1 : 0);
            if (idx === 0 || idx === 15) continue;

            var interp = function (va, vb) {
              var d = vb - va;
              return Math.abs(d) < 1e-6 ? 0.5 : (lvl - va) / d;
            };
            var topPt = [ox + (c + interp(v00, v10)) * cellW, oy + r * cellH];
            var rightPt = [ox + (c + 1) * cellW, oy + (r + interp(v10, v11)) * cellH];
            var botPt = [ox + (c + interp(v01, v11)) * cellW, oy + (r + 1) * cellH];
            var leftPt = [ox + c * cellW, oy + (r + interp(v00, v01)) * cellH];

            var segs = [];
            if (idx === 1 || idx === 14) segs.push([leftPt, botPt]);
            else if (idx === 2 || idx === 13) segs.push([botPt, rightPt]);
            else if (idx === 3 || idx === 12) segs.push([leftPt, rightPt]);
            else if (idx === 4 || idx === 11) segs.push([topPt, rightPt]);
            // Saddle masks (5, 10) emit two disconnected diagonal contour segments across the cell
            else if (idx === 5) segs.push([leftPt, topPt], [botPt, rightPt]);
            else if (idx === 6 || idx === 9) segs.push([topPt, botPt]);
            else if (idx === 7 || idx === 8) segs.push([leftPt, topPt]);
            else if (idx === 10) segs.push([topPt, rightPt], [leftPt, botPt]);

            for (var s = 0; s < segs.length; s++) {
              ctx.moveTo(segs[s][0][0], segs[s][0][1]);
              ctx.lineTo(segs[s][1][0], segs[s][1][1]);
            }
          }
        }
      }
      ctx.stroke();
    }

    function fmtTick(v) {
      if (!isFinite(v)) return "0";
      var av = Math.abs(v);
      if (av >= 100) return String(Math.round(v));
      if (av >= 10) return v.toFixed(1);
      return v.toFixed(2);
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);
      cellBoxes = [];

      if (!data || data.status !== "ok" || !data.rows || !data.rows.length || !data.geometry) return;

      var rows = data.rows;
      var nRows = rows.length;
      var firstValidRow = rows.find(function (r) { return r.bands && r.bands.length; });
      var nCols = firstValidRow ? firstValidRow.bands.length : 1;
      var hasRowLabels = rows.some(function (r) { return r.raw_label; });

      var padL = hasRowLabels ? 116 : 12;
      var padR = 12;
      var padT = 26;
      var padB = 10;
      var colW = Math.max(80, (W - padL - padR) / nCols);
      var rowH = Math.max(100, (H - padT - padB) / nRows);
      var geom = data.geometry;
      var res = geom.res || 64;
      var defaultLut = getColormapLut(data.cmap || "viridis");

      offCanvas.width = res;
      offCanvas.height = res;
      var octx = offCanvas.getContext("2d");

      for (var ri = 0; ri < nRows; ri++) {
        var row = rows[ri];
        var ry = padT + ri * rowH;
        var rowLut = row.cmap ? getColormapLut(row.cmap) : defaultLut;
        var rowUnit = row.unit !== undefined ? row.unit : (data.unit || "");

        if (hasRowLabels && row.label) {
          ctx.save();
          ctx.fillStyle = th.fg;
          ctx.font = "700 10.5px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          var parts = row.label.split(" (");
          var l1 = parts[0];
          var l2 = parts[1] ? ("(" + parts[1]) : "";
          ctx.fillText(l1, padL * 0.5, ry + rowH * 0.5 - (l2 ? 7 : 0));
          if (l2) {
            ctx.fillStyle = th.muted;
            ctx.font = "600 9.8px sans-serif";
            ctx.fillText(l2, padL * 0.5, ry + rowH * 0.5 + 8);
          }
          ctx.restore();
        }

        if (!row.bands || !row.bands.length) {
          ctx.fillStyle = th.art;
          ctx.font = "700 11.5px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(row.empty_msg || "No clean epochs in this window.", padL + (W - padL - padR) / 2, ry + rowH / 2);
          continue;
        }

        for (var ci = 0; ci < row.bands.length; ci++) {
          var band = row.bands[ci];
          var cx0 = padL + ci * colW;
          var headSize = Math.max(64, Math.min(colW - 52, rowH - 22));
          var headX = cx0 + Math.max(4, (colW - headSize - 40) * 0.5);
          var headY = ry + Math.max(4, (rowH - headSize) * 0.5);

          if (ri === 0) {
            ctx.fillStyle = th.fg;
            ctx.font = "700 11.5px sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "bottom";
            ctx.fillText(formatBandTitle(band.name), headX + headSize * 0.5, padT - 4);
          }

          var lut = band.cmap ? getColormapLut(band.cmap) : rowLut;
          var u8 = decodeBase64Bytes(band.grid_u8_b64);
          var img = octx.createImageData(res, res);
          var pxData = img.data;
          for (var p = 0; p < u8.length; p++) {
            var li = u8[p] * 3;
            var op = p * 4;
            pxData[op] = lut[li];
            pxData[op + 1] = lut[li + 1];
            pxData[op + 2] = lut[li + 2];
            pxData[op + 3] = 255;
          }
          octx.putImageData(img, 0, 0);

          // Clip to MNE head outline so bilinear offscreen scaling blends smoothly without edge bleed,
          // then overlay marching-squares isolines at 20/40/60/80% intensity.
          ctx.save();
          if (geom.head && geom.head.length >= 3) {
            ctx.beginPath();
            for (var hi = 0; hi < geom.head.length; hi++) {
              var hx = headX + geom.head[hi][0] * headSize;
              var hy = headY + geom.head[hi][1] * headSize;
              if (hi === 0) ctx.moveTo(hx, hy);
              else ctx.lineTo(hx, hy);
            }
            ctx.closePath();
            ctx.clip();
          }
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(offCanvas, headX, headY, headSize, headSize);

          ctx.strokeStyle = "rgba(15, 23, 42, 0.34)";
          ctx.lineWidth = 0.85;
          drawIsolines(ctx, u8, res, headX, headY, headSize, [51, 102, 153, 204]);
          ctx.restore();

          ctx.strokeStyle = th.fg;
          ctx.lineWidth = 1.35;
          strokePolyline(ctx, geom.nose, headX, headY, headSize);
          strokePolyline(ctx, geom.ear_left, headX, headY, headSize);
          strokePolyline(ctx, geom.ear_right, headX, headY, headSize);
          strokePolyline(ctx, geom.head, headX, headY, headSize);

          ctx.fillStyle = th.fg;
          var sensors = geom.sensors || [];
          for (var si = 0; si < sensors.length; si++) {
            ctx.beginPath();
            ctx.arc(headX + sensors[si].x * headSize, headY + sensors[si].y * headSize, 2.0, 0, Math.PI * 2);
            ctx.fill();
          }

          var cbX = headX + headSize + 10;
          var cbY = headY + headSize * 0.1;
          var cbW = 8;
          var cbH = headSize * 0.8;
          for (var py = 0; py < cbH; py++) {
            var frac = 1.0 - py / Math.max(1, cbH - 1);
            var cIdx = Math.max(0, Math.min(255, Math.round(frac * 255))) * 3;
            ctx.fillStyle = "rgb(" + lut[cIdx] + "," + lut[cIdx + 1] + "," + lut[cIdx + 2] + ")";
            ctx.fillRect(cbX, cbY + py, cbW, 1.5);
          }
          ctx.strokeStyle = th.frame;
          ctx.lineWidth = 0.8;
          ctx.strokeRect(snapHalf(cbX), snapHalf(cbY), cbW, Math.round(cbH));

          ctx.fillStyle = th.muted;
          ctx.font = "500 9.5px sans-serif";
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(fmtTick(band.vmax), cbX + cbW + 3, cbY + 3);
          ctx.fillText(fmtTick((band.vmin + band.vmax) * 0.5), cbX + cbW + 3, cbY + cbH * 0.5);
          ctx.fillText(fmtTick(band.vmin), cbX + cbW + 3, cbY + cbH - 3);

          cellBoxes.push({
            bandName: formatBandTitle(band.name),
            rowLabel: row.raw_label || "",
            rowUnit: rowUnit,
            headX: headX,
            headY: headY,
            headSize: headSize,
            chValues: band.ch_values || []
          });
        }
      }
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!data || !data.geometry || !cellBoxes.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var sensors = data.geometry.sensors || [];
      var hitCell = null;
      for (var i = 0; i < cellBoxes.length; i++) {
        var cb = cellBoxes[i];
        if (cx >= cb.headX && cx <= cb.headX + cb.headSize && cy >= cb.headY && cy <= cb.headY + cb.headSize) {
          hitCell = cb;
          break;
        }
      }
      if (!hitCell || !sensors.length) {
        hideTip(tooltipEl);
        return;
      }
      var nx = (cx - hitCell.headX) / hitCell.headSize;
      var ny = (cy - hitCell.headY) / hitCell.headSize;
      var bestIdx = 0, bestDist = Infinity;
      for (var s = 0; s < sensors.length; s++) {
        var dx = sensors[s].x - nx;
        var dy = sensors[s].y - ny;
        var d2 = dx * dx + dy * dy;
        if (d2 < bestDist) { bestDist = d2; bestIdx = s; }
      }
      var val = hitCell.chValues[bestIdx];
      var valStr = (val != null) ? (Number(val).toFixed(2) + " " + (hitCell.rowUnit || data.unit || "")) : "—";
      var hdr = (hitCell.rowLabel ? (hitCell.rowLabel + " · ") : "") + hitCell.bandName;
      showTip(tooltipEl, rect.width, rect.height, cx, cy,
        "<strong>" + escHtml(hdr) + "</strong><br/>" + escHtml(sensors[bestIdx].name) + ": <strong>" + escHtml(valStr) + "</strong>");
    });

    canvas.addEventListener("mouseleave", function () {
      hideTip(tooltipEl);
    });

    return {
      setData: function (newData) {
        data = newData || null;
        scheduleDraw();
      },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create a 3-track pre-awakening timeline scrubber (Stage, Events, Artifacts)
   * supporting sub-window scrubbing as well as symmetric or Shift/Alt asymmetric
   * Baseline vs Stimulation split-window resizing around a target stimulus marker.
   */
  function createTopoTimeline(canvas, tooltipEl, callbacks) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var TL_PAD = { L: 68, R: 14 };
    callbacks = callbacks || {};
    var tl = null;
    var activeWindows = [];
    var dragging = false;
    var dragMode = "scrub"; // "scrub" | "split"
    var dragSide = "pre";

    function isSplitActive() {
      return Boolean(tl && tl.target_stim_min != null && activeWindows.length === 2);
    }

    function pxToMin(cx, width) {
      var padL = TL_PAD.L, padR = TL_PAD.R;
      var plotW = Math.max(60, width - padL - padR);
      var dur = (tl && tl.total_dur_min) ? Number(tl.total_dur_min) : 10;
      var frac = Math.max(0, Math.min(1, (cx - padL) / plotW));
      return -dur + frac * dur;
    }

    function fmtWindowRange(t0, t1, durSec) {
      return "<strong>" + t0.toFixed(2) + " → " + t1.toFixed(2) + " min</strong> (" + Math.round(durSec) + "s)";
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      if (!tl) return;
      var padL = TL_PAD.L, padR = TL_PAD.R, padT = 10, padB = 34;
      var plotW = Math.max(60, W - padL - padR);
      var plotH = Math.max(40, H - padT - padB);
      var dur = Math.max(0.1, Number(tl.total_dur_min) || 10);
      // X maps relative minutes [-dur, 0] (0 = awakening); Y stacks tracks bottom-to-top [0..1].
      var toX = function (m) { return padL + ((m + dur) / dur) * plotW; };
      var toY = function (frac) { return padT + plotH * (1.0 - frac); };

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      // Bottom track (frac 0..0.32): Scored 30s sleep stages
      var stages = tl.stages || [];
      for (var si = 0; si < stages.length; si++) {
        var st = stages[si];
        var sx0 = toX(st.c_t0), sx1 = toX(st.c_t1);
        var syTop = toY(0.32), syBot = toY(0.0);
        ctx.fillStyle = STAGE_COLORS[st.stage] || STAGE_COLORS.UNS;
        ctx.globalAlpha = 0.86;
        ctx.fillRect(sx0, syTop, Math.max(1, sx1 - sx0), syBot - syTop);
        ctx.globalAlpha = 1.0;
        if (sx1 - sx0 >= 24) {
          ctx.fillStyle = "#ffffff";
          ctx.font = "700 10px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(st.stage, (sx0 + sx1) / 2, (syTop + syBot) / 2);
        }
      }

      // Middle track (frac 0.32..0.78): Experimental markers & spans
      var markers = tl.markers || [];
      for (var mi = 0; mi < markers.length; mi++) {
        var mk = markers[mi];
        var mCol = mk.is_exp ? "#16a085" : th.muted;
        var mx = toX(mk.time_min);
        if (mk.is_exp) {
          ctx.fillStyle = "rgba(26, 188, 156, 0.18)";
          ctx.fillRect(mx, toY(0.78), toX(0) - mx, toY(0.32) - toY(0.78));
        }
        ctx.save();
        ctx.strokeStyle = mCol;
        ctx.lineWidth = 1.8;
        ctx.setLineDash([5, 3]);
        ctx.beginPath();
        ctx.moveTo(mx, padT);
        ctx.lineTo(mx, padT + plotH);
        ctx.stroke();
        ctx.restore();

        var lbl = mk.desc + " (" + mk.time_min.toFixed(1) + "m)";
        ctx.font = "700 9.5px sans-serif";
        var tw = ctx.measureText(lbl).width + 8;
        var lx = Math.min(padL + plotW - tw - 2, mx + 3);
        ctx.fillStyle = th.badgeBg;
        ctx.strokeStyle = mCol;
        ctx.lineWidth = 1;
        ctx.fillRect(lx, toY(0.74), tw, 15);
        ctx.strokeRect(lx, toY(0.74), tw, 15);
        ctx.fillStyle = mCol;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(lbl, lx + 4, toY(0.74) + 7.5);
      }

      // Top track (frac 0.78..1.0): Rejected artifact intervals
      var arts = tl.rejected_intervals || [];
      ctx.fillStyle = "rgba(231, 76, 60, 0.82)";
      var ayTop = toY(1.0), ayBot = toY(0.78);
      for (var ai = 0; ai < arts.length; ai++) {
        var ax0 = toX(arts[ai][0]), ax1 = toX(arts[ai][1]);
        ctx.fillRect(ax0, ayTop, Math.max(1.5, ax1 - ax0), ayBot - ayTop);
      }

      for (var wi = 0; wi < activeWindows.length; wi++) {
        var wItem = activeWindows[wi];
        var wx0 = toX(wItem.t_low), wx1 = toX(wItem.t_high);
        var isStimBox = Boolean(wItem.label && wItem.label.indexOf("STIM") >= 0);
        var boxCol = isStimBox ? th.sageFill : th.steelFill;
        var strokeCol = isStimBox ? th.sage : th.steel;
        ctx.fillStyle = boxCol;
        ctx.fillRect(wx0, padT, Math.max(2, wx1 - wx0), plotH);
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(wx0, padT);
        ctx.lineTo(wx0, padT + plotH);
        ctx.moveTo(wx1, padT);
        ctx.lineTo(wx1, padT + plotH);
        ctx.stroke();

        if (isSplitActive()) {
          var handleX = (wi === 0) ? wx0 : wx1;
          ctx.fillStyle = strokeCol;
          ctx.fillRect(handleX - 2.5, padT + plotH * 0.35, 5, plotH * 0.30);
        }
      }

      ctx.restore();

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      ctx.fillStyle = th.fg;
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText("Stage", padL - 7, toY(0.16));
      ctx.fillText("Events", padL - 7, toY(0.55));
      ctx.fillText("Artifacts", padL - 7, toY(0.89));

      var stepM = dur <= 15 ? 1 : (dur <= 30 ? 2 : niceStep(dur, 10));
      ctx.fillStyle = th.muted;
      ctx.font = "500 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var tm = -Math.floor(dur / stepM) * stepM; tm <= 0.001; tm += stepM) {
        if (tm < -dur - 1e-6) continue;
        var px = snapHalf(toX(tm));
        ctx.strokeStyle = th.frame;
        ctx.beginPath();
        ctx.moveTo(px, padT + plotH);
        ctx.lineTo(px, padT + plotH + 4);
        ctx.stroke();
        ctx.fillText(Number(tm.toFixed(1)).toString(), px, padT + plotH + 6);
      }

      ctx.fillStyle = th.fg;
      ctx.font = "600 10.5px sans-serif";
      ctx.fillText("Time Relative to Awakening (Minutes)", padL + plotW / 2, H - 13);
    }

    function handleSplitInteraction(clientX, shiftOrAlt, isFinal) {
      if (!isSplitActive() || !callbacks.onSplitResize) return;
      var rect = canvas.getBoundingClientRect();
      var m = pxToMin(clientX - rect.left, rect.width);
      var stimMin = Number(tl.target_stim_min);
      var dur = Math.max(0.1, Number(tl.total_dur_min) || 10);
      var maxPreSec = Math.max(4, Math.floor((stimMin - (-dur)) * 60));
      var maxPostSec = Math.max(4, Math.floor((0.0 - stimMin) * 60));

      var curPreSec = Math.max(4, Math.round((activeWindows[0].t_high - activeWindows[0].t_low) * 60));
      var curPostSec = Math.max(4, Math.round((activeWindows[1].t_high - activeWindows[1].t_low) * 60));

      var rawSec = Math.round(Math.abs(m - stimMin) * 60);
      var clampedSec = Math.max(4, rawSec);
      var locked = callbacks.isSplitLocked ? callbacks.isSplitLocked() : true;

      // Clamp split-screen intervals to >= 4s (one Welch/spectral epoch) and keep symmetric unless unlocked via Shift/Alt.
      if (locked && !shiftOrAlt) {
        var sym = Math.min(clampedSec, maxPreSec, maxPostSec);
        curPreSec = sym;
        curPostSec = sym;
      } else if (dragSide === "pre") {
        curPreSec = Math.min(clampedSec, maxPreSec);
      } else {
        curPostSec = Math.min(clampedSec, maxPostSec);
      }

      activeWindows = [
        { label: "BASELINE", t_low: Math.max(-dur, stimMin - curPreSec / 60.0), t_high: stimMin },
        { label: "STIMULATION", t_low: stimMin, t_high: Math.min(0.0, stimMin + curPostSec / 60.0) }
      ];
      scheduleDraw();
      callbacks.onSplitResize(curPreSec, curPostSec, isFinal);
    }

    canvas.addEventListener("mousedown", function (e) {
      if (!tl) return;
      dragging = true;
      if (isSplitActive()) {
        dragMode = "split";
        var rect = canvas.getBoundingClientRect();
        var m = pxToMin(e.clientX - rect.left, rect.width);
        dragSide = (m <= Number(tl.target_stim_min)) ? "pre" : "post";
        handleSplitInteraction(e.clientX, e.shiftKey || e.altKey, false);
      } else {
        dragMode = "scrub";
        if (callbacks.onScrub) {
          var rect2 = canvas.getBoundingClientRect();
          callbacks.onScrub(pxToMin(e.clientX - rect2.left, rect2.width), false);
        }
      }
    });

    window.addEventListener("mousemove", function (e) {
      if (!dragging || !tl) return;
      if (dragMode === "split") {
        handleSplitInteraction(e.clientX, e.shiftKey || e.altKey, false);
      } else if (callbacks.onScrub) {
        var rect = canvas.getBoundingClientRect();
        callbacks.onScrub(pxToMin(e.clientX - rect.left, rect.width), false);
      }
    });

    window.addEventListener("mouseup", function (e) {
      if (!dragging) return;
      dragging = false;
      if (dragMode === "split") {
        handleSplitInteraction(e.clientX, e.shiftKey || e.altKey, true);
      } else if (callbacks.onScrub) {
        var rect = canvas.getBoundingClientRect();
        callbacks.onScrub(pxToMin(e.clientX - rect.left, rect.width), true);
      }
    });

    canvas.addEventListener("mousemove", function (e) {
      if (!tl) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var padL = TL_PAD.L, padR = TL_PAD.R;
      if (cx < padL || cx > rect.width - padR) {
        hideTip(tooltipEl);
        return;
      }
      var mVal = pxToMin(cx, rect.width);
      var dur = Math.max(0.1, Number(tl.total_dur_min) || 10);
      var stFound = (tl.stages || []).find(function (s) { return mVal >= s.st_t0 && mVal <= s.st_t1; });
      var isArt = (tl.rejected_intervals || []).some(function (a) { return mVal >= a[0] && mVal <= a[1]; });

      var html = "";
      if (isSplitActive()) {
        var w0 = activeWindows[0], w1 = activeWindows[1];
        var d0 = Math.round((w0.t_high - w0.t_low) * 60);
        var d1 = Math.round((w1.t_high - w1.t_low) * 60);
        html =
          "Baseline: " + fmtWindowRange(w0.t_low, w0.t_high, d0) +
          "<br/>Stim: " + fmtWindowRange(w1.t_low, w1.t_high, d1) +
          "<br/><span class='tip-hint'>Drag left/right to resize (Shift/Alt = one side)</span>";
      } else {
        var subMin = Number(tl.sub_win_min) || 0.5;
        var wStart = Math.max(-dur, Math.min(Math.min(0, -subMin), mVal));
        var wEnd = Math.min(0, wStart + subMin);
        html = fmtWindowRange(wStart, wEnd, (wEnd - wStart) * 60);
      }
      if (stFound) html += "<br/>Stage: <strong>" + escHtml(stFound.stage) + "</strong>";
      if (isArt) html += "<br/><span class='tip-danger'>Rejected Artifact Epoch</span>";

      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
    });

    canvas.addEventListener("mouseleave", function () {
      hideTip(tooltipEl);
    });

    canvas.style.cursor = "ew-resize";

    return {
      setData: function (timelineData) {
        tl = timelineData || null;
        activeWindows = (tl && tl.windows) ? tl.windows.slice() : [];
        scheduleDraw();
      },
      setPreviewWindow: function (tLow, tHigh) {
        activeWindows = [{ label: "", t_low: tLow, t_high: tHigh }];
        scheduleDraw();
      },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create a single-awakening time-frequency spectrogram canvas decoded from a
   * quantized uint8 dB matrix with artifact indicators, white-on-black dashed event
   * markers, colormap switching, and interactive marker rename/hide badges.
   */
  function createSpectrogramChart(canvas, tooltipEl, actionsEl, onMarkerChange, popoverEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var SPEC_PAD = { L: 56, R: 86, B: 40 };
    var spec = null;
    var specBytes = null;
    var rejectedIntervals = [];
    var cmapName = "RdBu_r";
    var offCanvas = document.createElement("canvas");
    var offDirty = true;
    var lastPadT = 22;

    var markerMgr = createTopMarkerManager({
      canvas: canvas,
      actionsEl: actionsEl,
      popoverEl: popoverEl,
      showTimeInBadge: true,
      onRedraw: scheduleDraw,
      onChange: function () { if (onMarkerChange) onMarkerChange(); }
    });

    function rebuildOffscreen() {
      offDirty = false;
      if (!spec || !specBytes) return;
      var nF = spec.n_freq, nT = spec.n_time;
      if (nF <= 0 || nT <= 0) return;
      offCanvas.width = nT;
      offCanvas.height = nF;
      var octx = offCanvas.getContext("2d");
      var img = octx.createImageData(nT, nF);
      var out = img.data;
      var lut = getColormapLut(cmapName);

      // Flip frequency rows because the spectrogram matrix stores f_min at row 0 while canvas Y grows downward.
      for (var dstR = 0; dstR < nF; dstR++) {
        var srcR = nF - 1 - dstR;
        var srcRowOff = srcR * nT;
        var dstRowOff = dstR * nT * 4;
        for (var c = 0; c < nT; c++) {
          var v = specBytes[srcRowOff + c] * 3;
          var p = dstRowOff + c * 4;
          out[p] = lut[v];
          out[p + 1] = lut[v + 1];
          out[p + 2] = lut[v + 2];
          out[p + 3] = 255;
        }
      }
      octx.putImageData(img, 0, 0);
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      if (!spec || !specBytes) return;
      if (offDirty) rebuildOffscreen();

      var tMin = Number(spec.t_min);
      var tMax = Number(spec.t_max);
      var fMin = Number(spec.f_min);
      var fMax = Number(spec.f_max);
      var plotW = Math.max(80, W - SPEC_PAD.L - SPEC_PAD.R);
      var toX0 = function (t) { return SPEC_PAD.L + ((t - tMin) / Math.max(1e-6, tMax - tMin)) * plotW; };
      var evLayout = markerMgr.layoutBadges(ctx, spec.events || [], SPEC_PAD.L, plotW, tMin, tMax, toX0);
      var padL = SPEC_PAD.L, padR = SPEC_PAD.R;
      var padT = evLayout.nRows > 0 ? (10 + evLayout.nRows * 17 + 12) : 22;
      lastPadT = padT;
      var padB = SPEC_PAD.B;
      var plotH = Math.max(80, H - padT - padB);

      var toX = toX0;
      var toY = function (f) { return padT + plotH - ((f - fMin) / Math.max(1e-6, fMax - fMin)) * plotH; };

      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(offCanvas, padL, padT, plotW, plotH);
      ctx.restore();

      // Rejected artifact intervals along top border
      if (rejectedIntervals && rejectedIntervals.length) {
        ctx.fillStyle = "rgba(231, 76, 60, 0.92)";
        for (var ai = 0; ai < rejectedIntervals.length; ai++) {
          var a0 = Math.max(tMin, rejectedIntervals[ai][0]);
          var a1 = Math.min(tMax, rejectedIntervals[ai][1]);
          if (a1 <= a0) continue;
          var ax0 = toX(a0), ax1 = toX(a1);
          ctx.fillRect(ax0, padT - 9, Math.max(1.5, ax1 - ax0), 6);
        }
      }

      // Black-outlined white event lines remain legible over any colormap.
      for (var ei = 0; ei < evLayout.badges.length; ei++) {
        var ev = evLayout.badges[ei].mk;
        var ex = toX(ev.time_min);
        ctx.save();
        ctx.strokeStyle = "#000000";
        ctx.lineWidth = 2.4;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(ex, padT);
        ctx.lineTo(ex, padT + plotH);
        ctx.stroke();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.restore();
      }
      markerMgr.drawBadges(ctx, th, evLayout.badges, padT, 8, true, spec.events || []);

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      var tStep = niceStep(tMax - tMin, 8);
      ctx.fillStyle = th.muted;
      ctx.font = "500 11px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var tv = Math.ceil(tMin / tStep) * tStep; tv <= 0.001; tv += tStep) {
        var tx2 = snapHalf(toX(tv));
        ctx.strokeStyle = th.frame;
        ctx.beginPath();
        ctx.moveTo(tx2, padT + plotH);
        ctx.lineTo(tx2, padT + plotH + 4);
        ctx.stroke();
        ctx.fillText(Number(tv.toFixed(1)).toString(), tx2, padT + plotH + 6);
      }

      var fStep = niceStep(fMax - fMin, 6);
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var fv = Math.ceil(fMin / fStep) * fStep; fv <= fMax + 1e-6; fv += fStep) {
        var fy2 = snapHalf(toY(fv));
        ctx.strokeStyle = th.frame;
        ctx.beginPath();
        ctx.moveTo(padL - 4, fy2);
        ctx.lineTo(padL, fy2);
        ctx.stroke();
        ctx.fillText(Number(fv.toFixed(1)).toString(), padL - 7, fy2);
      }

      ctx.fillStyle = th.fg;
      ctx.font = "600 11.5px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Time Relative to Awakening (Minutes)", padL + plotW / 2, H - 13);

      ctx.save();
      ctx.translate(15, padT + plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText("Frequency (Hz)", 0, 0);
      ctx.restore();

      var cbX = padL + plotW + 14;
      var cbW = 14;
      var lut = getColormapLut(cmapName);
      for (var py = 0; py < plotH; py++) {
        var frac = 1.0 - py / Math.max(1, plotH - 1);
        var li = Math.max(0, Math.min(255, Math.round(frac * 255))) * 3;
        ctx.fillStyle = "rgb(" + lut[li] + "," + lut[li + 1] + "," + lut[li + 2] + ")";
        ctx.fillRect(cbX, padT + py, cbW, 1.5);
      }
      ctx.strokeStyle = th.frame;
      ctx.strokeRect(snapHalf(cbX), snapHalf(padT), cbW, Math.round(plotH));

      var vMin = Number(spec.vmin), vMax = Number(spec.vmax);
      var cStep = niceStep(vMax - vMin, 5);
      ctx.fillStyle = th.muted;
      ctx.font = "500 10.5px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      for (var cv = Math.ceil(vMin / cStep) * cStep; cv <= vMax + 1e-6; cv += cStep) {
        var cy = padT + plotH - ((cv - vMin) / Math.max(1e-6, vMax - vMin)) * plotH;
        ctx.fillText(Number(cv.toFixed(1)).toString(), cbX + cbW + 5, cy);
      }

      ctx.save();
      ctx.fillStyle = th.fg;
      ctx.font = "600 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.translate(W - 12, padT + plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText("PSD (dB re 1 µV²/Hz)", 0, 0);
      ctx.restore();
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!spec || !specBytes) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;

      if (markerMgr.handleMouseMove(cx, cy)) {
        hideTip(tooltipEl);
        return;
      }
      canvas.style.cursor = "default";

      var padL = SPEC_PAD.L, padR = SPEC_PAD.R, padT = lastPadT, padB = SPEC_PAD.B;
      var plotW = Math.max(80, rect.width - padL - padR);
      var plotH = Math.max(80, rect.height - padT - padB);
      if (cx < padL || cx > padL + plotW || cy < padT || cy > padT + plotH) {
        hideTip(tooltipEl);
        return;
      }
      var xFrac = (cx - padL) / plotW;
      var yFrac = 1.0 - (cy - padT) / plotH;
      var tVal = spec.t_min + xFrac * (spec.t_max - spec.t_min);
      var fVal = spec.f_min + yFrac * (spec.f_max - spec.f_min);
      // Look up unflipped specBytes directly because row 0 stores f_min while offCanvas flipped Y for drawing
      var cIdx = Math.max(0, Math.min(spec.n_time - 1, Math.round(xFrac * (spec.n_time - 1))));
      var rIdx = Math.max(0, Math.min(spec.n_freq - 1, Math.round(yFrac * (spec.n_freq - 1))));
      var u8v = specBytes[rIdx * spec.n_time + cIdx];
      var dbVal = spec.vmin + (u8v / 255.0) * (spec.vmax - spec.vmin);
      showTip(tooltipEl, rect.width, rect.height, cx, cy,
        "<strong>" + tVal.toFixed(2) + " min</strong> · " + fVal.toFixed(2) + " Hz<br/>PSD: <strong>" + dbVal.toFixed(2) + " dB</strong>");
    });

    canvas.addEventListener("mouseleave", function () {
      hideTip(tooltipEl);
      markerMgr.handleMouseLeave();
    });

    return {
      setData: function (newSpec, newRejected) {
        var nextSub = newSpec && newSpec.subtitle;
        markerMgr.syncContext(nextSub || "");
        spec = (newSpec && newSpec.status === "ok") ? newSpec : null;
        specBytes = spec ? decodeBase64Bytes(spec.matrix_u8_b64) : null;
        rejectedIntervals = newRejected || [];
        offDirty = true;
        scheduleDraw();
      },
      setRejectedIntervals: function (newRejected) {
        rejectedIntervals = newRejected || [];
        scheduleDraw();
      },
      resetMarkers: function () {
        markerMgr.reset();
      },
      hasHiddenMarkers: function () {
        return markerMgr.hasEdits();
      },
      getFilteredMarkers: function (rawMarkers) {
        return markerMgr.getFilteredMarkers(rawMarkers || (spec && spec.events) || []);
      },
      setColormap: function (cm) {
        cmapName = cm || "RdBu_r";
        offDirty = true;
        scheduleDraw();
      },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create a vertically stacked multi-panel STFT spectrogram comparison chart
   * supporting per-panel condition labels, shared scaling, and diverging diff panels.
   */
  function createMultiSpectrogramChart(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var data = null;
    var panelBoxes = [];
    var offCanvas = document.createElement("canvas");

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());
      panelBoxes = [];

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      var panels = (data && data.panels) || [];
      if (!panels.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No spectrogram data available", W / 2, H / 2);
        return;
      }

      var nP = panels.length;
      var rowH = H / nP;
      var padL = 56, padR = 78;

      for (var pi = 0; pi < nP; pi++) {
        var p = panels[pi];
        var nF = Number(p.n_freq || 0), nT = Number(p.n_time || 0);
        if (nF <= 0 || nT <= 0 || !p.matrix_u8_b64) continue;
        var bytes = decodeBase64Bytes(p.matrix_u8_b64);
        var lut = getColormapLut(p.cmap || "RdBu_r");
        offCanvas.width = nT;
        offCanvas.height = nF;
        var octx = offCanvas.getContext("2d");
        var img = octx.createImageData(nT, nF);
        var out = img.data;
        for (var dstR = 0; dstR < nF; dstR++) {
          var srcR = nF - 1 - dstR;
          var sOff = srcR * nT, dOff = dstR * nT * 4;
          for (var c = 0; c < nT; c++) {
            var v = bytes[sOff + c] * 3, px = dOff + c * 4;
            out[px] = lut[v]; out[px + 1] = lut[v + 1]; out[px + 2] = lut[v + 2]; out[px + 3] = 255;
          }
        }
        octx.putImageData(img, 0, 0);

        var yTop = pi * rowH;
        var padT = 24, padB = (pi === nP - 1) ? 34 : 18;
        var plotW = Math.max(60, W - padL - padR);
        var plotH = Math.max(46, rowH - padT - padB);
        var pY = yTop + padT;

        ctx.fillStyle = th.fg;
        ctx.font = "700 11px sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText(p.label || ("Condition " + (pi + 1)), padL, yTop + 5);

        ctx.save();
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(offCanvas, padL, pY, plotW, plotH);
        ctx.restore();

        ctx.strokeStyle = th.frame;
        ctx.lineWidth = 1;
        ctx.strokeRect(snapHalf(padL), snapHalf(pY), Math.round(plotW), Math.round(plotH));

        var fMin = Number(p.f_min != null ? p.f_min : 0.5);
        var fMax = Number(p.f_max != null ? p.f_max : 25);
        var tMin = Number(p.t_min != null ? p.t_min : -10);
        var tMax = Number(p.t_max != null ? p.t_max : 0);

        // Y ticks
        ctx.fillStyle = th.muted;
        ctx.font = "500 9.8px sans-serif";
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        var fStep = niceStep(fMax - fMin, 4);
        for (var fv = Math.ceil(fMin / fStep) * fStep; fv <= fMax + 1e-6; fv += fStep) {
          var fy = pY + plotH - ((fv - fMin) / Math.max(1e-6, fMax - fMin)) * plotH;
          ctx.fillText(Number(fv.toFixed(1)).toString(), padL - 6, fy);
        }

        // X ticks on bottom panel
        if (pi === nP - 1) {
          var xLeft = (tMin < 0 && Math.abs(tMin - Math.round(tMin)) < 0.18) ? Math.round(tMin) : tMin;
          var tStep = niceStep(tMax - xLeft, 5);
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          for (var tv = xLeft; tv <= tMax + 1e-6; tv += tStep) {
            var tx = padL + ((tv - tMin) / Math.max(1e-6, tMax - tMin)) * plotW;
            if (tx >= padL - 6 && tx <= padL + plotW + 6) {
              ctx.fillText(Number(tv.toFixed(1)).toString(), tx, pY + plotH + 4);
            }
          }
          ctx.fillStyle = th.fg;
          ctx.font = "600 10.5px sans-serif";
          ctx.fillText("Time Relative to Awakening (min)", padL + plotW * 0.5, yTop + rowH - 13);
        }

        // Colorbar
        var cbX = padL + plotW + 14, cbW = 10;
        for (var py = 0; py < plotH; py++) {
          var frac = 1.0 - py / Math.max(1, plotH - 1);
          var ci = Math.max(0, Math.min(255, Math.round(frac * 255))) * 3;
          ctx.fillStyle = "rgb(" + lut[ci] + "," + lut[ci + 1] + "," + lut[ci + 2] + ")";
          ctx.fillRect(cbX, pY + py, cbW, 1.5);
        }
        ctx.strokeStyle = th.frame;
        ctx.strokeRect(snapHalf(cbX), snapHalf(pY), cbW, Math.round(plotH));
        ctx.fillStyle = th.muted;
        ctx.font = "500 9.5px sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        var vmin = (p.vmin != null && isFinite(Number(p.vmin))) ? Number(p.vmin) : 0;
        var vmax = (p.vmax != null && isFinite(Number(p.vmax))) ? Number(p.vmax) : 1;
        ctx.fillText((p.is_diff && vmax > 0 ? "+" : "") + vmax.toFixed(1), cbX + cbW + 4, pY + 4);
        ctx.fillText(((vmin + vmax) * 0.5).toFixed(1), cbX + cbW + 4, pY + plotH * 0.5);
        ctx.fillText(vmin.toFixed(1), cbX + cbW + 4, pY + plotH - 4);

        panelBoxes.push({
          panel: p, bytes: bytes, nF: nF, nT: nT,
          x0: padL, y0: pY, w: plotW, h: plotH,
          tMin: tMin, tMax: tMax, fMin: fMin, fMax: fMax, vmin: vmin, vmax: vmax
        });
      }
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!panelBoxes.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      var hit = null;
      for (var i = 0; i < panelBoxes.length; i++) {
        var b = panelBoxes[i];
        if (cx >= b.x0 && cx <= b.x0 + b.w && cy >= b.y0 && cy <= b.y0 + b.h) { hit = b; break; }
      }
      if (!hit) { hideTip(tooltipEl); return; }
      var tx = Math.max(0, Math.min(hit.nT - 1, Math.floor(((cx - hit.x0) / hit.w) * hit.nT)));
      var fy = Math.max(0, Math.min(hit.nF - 1, Math.floor((1.0 - (cy - hit.y0) / hit.h) * hit.nF)));
      var u8v = hit.bytes[fy * hit.nT + tx];
      var dbv = hit.vmin + (u8v / 255.0) * (hit.vmax - hit.vmin);
      var tVal = hit.tMin + ((cx - hit.x0) / hit.w) * (hit.tMax - hit.tMin);
      var fVal = hit.fMin + (1.0 - (cy - hit.y0) / hit.h) * (hit.fMax - hit.fMin);
      showTip(tooltipEl, rect.width, rect.height, cx, cy,
        "<strong>" + escHtml(hit.panel.label || "Spectrogram") + "</strong><br/>" +
        tVal.toFixed(2) + " min · " + fVal.toFixed(1) + " Hz: <strong>" +
        (hit.panel.is_diff && dbv > 0 ? "+" : "") + dbv.toFixed(2) + " dB</strong>");
    });

    canvas.addEventListener("mouseleave", function () { hideTip(tooltipEl); });

    return {
      setData: function (newData) { data = newData || null; scheduleDraw(); },
      setTheme: rt.setTheme
    };
  }

  global.OneraPlots = global.OneraPlots || {};
  global.OneraPlots.createTopomapStrip = createTopomapStrip;
  global.OneraPlots.createTopoTimeline = createTopoTimeline;
  global.OneraPlots.createSpectrogramChart = createSpectrogramChart;
  global.OneraPlots.createMultiSpectrogramChart = createMultiSpectrogramChart;
})(window);
