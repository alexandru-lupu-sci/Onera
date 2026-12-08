/**
 * @fileoverview Pre-awakening time-course Canvas 2D charts on relative
 * `[-total_dur_min, 0]` minute axes: band/ratio trajectories, micro-architecture
 * timelines, REM rasters with EOG waveforms, and autonomic traces.
 */
(function (global) {
  "use strict";

  var C = global.OneraPlotsCore;
  var STAGE_COLORS = C.STAGE_COLORS;
  var getThemePalette = C.getThemePalette;
  var snapHalf = C.snapHalf;
  var hexToRgba = C.hexToRgba;
  var hideTip = C.hideTip;
  var showTip = C.showTip;
  var escHtml = C.escHtml;
  var setupCanvasSize = C.setupCanvasSize;
  var niceStep = C.niceStep;
  var createTopMarkerManager = C.createTopMarkerManager;

  /**
   * Create a pre-awakening band or ratio trajectory chart with optional dual Y-axis,
   * sleep-stage top strip, error ribbons (±SEM / ±95% CI), and editable event markers.
   */
  function createTrajectoryChart(canvas, tooltipEl, opts) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    opts = opts || {};
    var dualAxis = Boolean(opts.dualAxis);
    var PAD = { L: 64, R: dualAxis ? 64 : 18, T: 28, B: 38 };
    var data = null;
    var visibleSeries = null;
    var hoverBin = -1;

    var LINE_PALETTES = {
      light: ["#2b78c5", "#3d9964", "#0d9488", "#5e6775", "#c44d56", "#1b4f72"],
      night: ["#6ea4de", "#68b08c", "#4fd1c5", "#a3b0c2", "#e06370", "#93c5fd"],
      dark: ["#6a8eb3", "#558f6e", "#4b948e", "#848b96", "#ad6168", "#8fb3d9"]
    };

    var trajMarkerMgr = createTopMarkerManager({
      canvas: canvas,
      actionsEl: opts.actionsEl || null,
      popoverEl: opts.popoverEl || null,
      sharedState: opts.markerState || null,
      showTimeInBadge: false,
      onRedraw: scheduleDraw,
      onChange: function () { if (opts.onMarkerChange) opts.onMarkerChange(); }
    });

    function getActiveKeys() {
      if (!data) return [];
      var dict = dualAxis ? (data.ratio_series || {}) : (data.band_series || {});
      var keys = Object.keys(dict);
      if (visibleSeries && visibleSeries.length && !dualAxis) {
        keys = keys.filter(function (k) { return visibleSeries.indexOf(k) >= 0; });
      }
      return keys;
    }

    function getSeriesDisplayLabel(k, isRight) {
      var lbl = (data && data.series_labels && data.series_labels[k]) || k;
      return isRight ? (lbl + " (R)") : lbl;
    }

    function getLayoutInfo() {
      var keys = getActiveKeys();
      var secKeys = dualAxis
        ? (keys.length >= 2 ? [keys[1]] : [])
        : ((data && data.secondary_keys) ? data.secondary_keys.filter(function (k) { return keys.indexOf(k) >= 0; }) : []);
      var hasRight = secKeys.length > 0 && keys.some(function (k) { return secKeys.indexOf(k) < 0; });
      return {
        keys: keys,
        secKeys: secKeys,
        hasRight: hasRight,
        padR: hasRight ? 58 : PAD.R
      };
    }

    function computeBounds(arr, allowNeg) {
      var mn = Infinity, mx = -Infinity;
      for (var i = 0; i < arr.length; i++) {
        var v = arr[i];
        if (v != null && isFinite(v)) {
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      }
      if (!isFinite(mn) || !isFinite(mx)) return [0, 1];
      if (mx <= mn) {
        return allowNeg ? [mn - 0.5, mx + 0.5] : [Math.max(0, mn - 0.5), mx + 0.5];
      }
      var pad = (mx - mn) * 0.10;
      return allowNeg ? [mn - pad, mx + pad] : [Math.max(0, mn - pad), mx + pad];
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

      if (!data || data.status !== "ok" || !data.bin_centers_min || !data.bin_centers_min.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No trajectory data available", W / 2, H / 2);
        return;
      }

      var layout = getLayoutInfo();
      var keys = layout.keys;
      var secKeys = layout.secKeys;
      var hasRight = layout.hasRight;
      var padL = PAD.L, padR = layout.padR, padB = PAD.B;
      var plotW = Math.max(60, W - padL - padR);
      var dur = Math.max(0.25, Number(data.total_dur_min) || 10);
      var xs = data.bin_centers_min;
      var toX = function (m) { return padL + ((m + dur) / dur) * plotW; };

      var seriesMap = dualAxis ? (data.ratio_series || {}) : (data.band_series || {});
      var pal = LINE_PALETTES[rt.getTheme()] || LINE_PALETTES.light;
      var allowNeg = Boolean(data.allow_negative);

      // Compute legend rows so multi-series labels never clip horizontally
      ctx.font = "700 10.5px sans-serif";
      var legEntries = [];
      var legRowCount = 0;
      var lxCur = padL;
      var rightAxisColor = th.sage;
      for (var li0 = 0; li0 < keys.length; li0++) {
        var k0 = keys[li0];
        var isRight0 = hasRight && secKeys.indexOf(k0) >= 0;
        var col0 = dualAxis ? (li0 === 0 ? th.steel : th.sage) : pal[li0 % pal.length];
        if (isRight0 && !dualAxis) rightAxisColor = col0;
        var lbl0 = getSeriesDisplayLabel(k0, !dualAxis && isRight0);
        var itemW = 24 + ctx.measureText(lbl0).width;
        // Wrap onto another top legend row rather than clipping labels past the plot border
        if (legEntries.length > 0 && lxCur + itemW > padL + plotW) {
          legRowCount += 1;
          lxCur = padL;
        }
        legEntries.push({ lbl: lbl0, col: col0, x: lxCur, row: legRowCount });
        lxCur += itemW;
      }
      var legHeight = legEntries.length ? (18 + legRowCount * 14) : 14;

      // Pre-place marker name badges on top of the graph with collision staggering
      var markers = data.markers || [];
      var mLayout = trajMarkerMgr.layoutBadges(ctx, markers, padL, plotW, -dur, 0, toX);
      var markerBadges = mLayout.badges;
      var badgeBaseY = Math.max(24, legHeight + 4);
      var padT = mLayout.nRows > 0 ? (badgeBaseY + mLayout.nRows * 17 + 4) : Math.max(PAD.T, legHeight + 4);
      var plotH = Math.max(60, H - padT - padB);

      var yB1, yB2;
      var errMap = data.err_series || {};
      function withErrBounds(keyList) {
        var comb = [];
        keyList.forEach(function (k) {
          var arr = seriesMap[k] || [];
          var earr = errMap[k] || [];
          for (var ii = 0; ii < arr.length; ii++) {
            var v = arr[ii];
            if (v != null && isFinite(v)) {
              var ev = (earr[ii] != null && isFinite(earr[ii])) ? earr[ii] : 0;
              comb.push(v - ev, v + ev);
            }
          }
        });
        return computeBounds(comb, allowNeg);
      }
      if (dualAxis && keys.length >= 2) {
        yB1 = withErrBounds([keys[0]]);
        yB2 = withErrBounds([keys[1]]);
      } else if (hasRight) {
        var pKeys = keys.filter(function (k) { return secKeys.indexOf(k) < 0; });
        var sKeys = keys.filter(function (k) { return secKeys.indexOf(k) >= 0; });
        yB1 = withErrBounds(pKeys);
        yB2 = withErrBounds(sKeys);
      } else {
        yB1 = withErrBounds(keys);
        yB2 = yB1;
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      // Subtle sleep stage background shading + thin stage strip at top
      var stages = data.stages || [];
      for (var si = 0; si < stages.length; si++) {
        var st = stages[si];
        var sx0 = toX(st.c_t0), sx1 = toX(st.c_t1);
        ctx.fillStyle = STAGE_COLORS[st.stage] || STAGE_COLORS.UNS;
        ctx.globalAlpha = 0.08;
        ctx.fillRect(sx0, padT, Math.max(1, sx1 - sx0), plotH);
        ctx.globalAlpha = 0.72;
        ctx.fillRect(sx0, padT, Math.max(1, sx1 - sx0), 6);
        ctx.globalAlpha = 1.0;
      }

      // Grid lines
      var yStep = niceStep(yB1[1] - yB1[0], 5);
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (var yv = Math.ceil(yB1[0] / yStep) * yStep; yv <= yB1[1] + 1e-6; yv += yStep) {
        var gy = snapHalf(padT + plotH - ((yv - yB1[0]) / Math.max(1e-9, yB1[1] - yB1[0])) * plotH);
        ctx.moveTo(padL, gy);
        ctx.lineTo(padL + plotW, gy);
      }
      ctx.stroke();

      // Optional zero reference line (e.g., Z-Score mode)
      if (data.zero_line && yB1[0] < 0 && yB1[1] > 0) {
        var zy = snapHalf(padT + plotH - ((0 - yB1[0]) / Math.max(1e-9, yB1[1] - yB1[0])) * plotH);
        ctx.save();
        ctx.strokeStyle = th.muted;
        ctx.lineWidth = 1.1;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(padL, zy);
        ctx.lineTo(padL + plotW, zy);
        ctx.stroke();
        ctx.restore();
      }

      // Event marker vertical dashed lines (visible markers only)
      for (var mi = 0; mi < markerBadges.length; mi++) {
        var mk = markerBadges[mi].mk;
        var mx = toX(mk.time_min);
        ctx.save();
        ctx.strokeStyle = mk.is_exp ? th.sage : th.muted;
        ctx.lineWidth = 1.4;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(mx, padT + 6);
        ctx.lineTo(mx, padT + plotH);
        ctx.stroke();
        ctx.restore();
      }

      // Lines (+ optional ±SEM / ±95% CI ribbons)
      for (var ki = 0; ki < keys.length; ki++) {
        var kName = keys[ki];
        var arr = seriesMap[kName] || [];
        var earr = errMap[kName] || [];
        var useRight = hasRight && secKeys.indexOf(kName) >= 0;
        var yb = useRight ? yB2 : yB1;
        var col = dualAxis ? (ki === 0 ? th.steel : th.sage) : pal[ki % pal.length];

        if (earr.length === xs.length) {
          ctx.fillStyle = hexToRgba(col, 0.16);
          var rStart = 0;
          while (rStart < xs.length) {
            if (arr[rStart] == null || !isFinite(arr[rStart])) { rStart++; continue; }
            var rEnd = rStart;
            while (rEnd + 1 < xs.length && arr[rEnd + 1] != null && isFinite(arr[rEnd + 1])) rEnd++;
            if (rEnd > rStart) {
              ctx.beginPath();
              for (var rbi = rStart; rbi <= rEnd; rbi++) {
                var eUp = (earr[rbi] != null && isFinite(earr[rbi])) ? earr[rbi] : 0;
                var rpx = toX(xs[rbi]);
                var rpy = padT + plotH - (((arr[rbi] + eUp) - yb[0]) / Math.max(1e-9, yb[1] - yb[0])) * plotH;
                if (rbi === rStart) ctx.moveTo(rpx, rpy);
                else ctx.lineTo(rpx, rpy);
              }
              for (var rbi2 = rEnd; rbi2 >= rStart; rbi2--) {
                var eDn = (earr[rbi2] != null && isFinite(earr[rbi2])) ? earr[rbi2] : 0;
                var rpx2 = toX(xs[rbi2]);
                var rpy2 = padT + plotH - (((arr[rbi2] - eDn) - yb[0]) / Math.max(1e-9, yb[1] - yb[0])) * plotH;
                ctx.lineTo(rpx2, rpy2);
              }
              ctx.closePath();
              ctx.fill();
            }
            rStart = rEnd + 1;
          }
        }

        ctx.strokeStyle = col;
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        var penDown = false;
        for (var bi = 0; bi < xs.length; bi++) {
          var val = arr[bi];
          // Break polyline across rejected/missing NaN bins rather than interpolating gaps
          if (val == null || !isFinite(val)) {
            penDown = false;
            continue;
          }
          var px = toX(xs[bi]);
          var py = padT + plotH - ((val - yb[0]) / Math.max(1e-9, yb[1] - yb[0])) * plotH;
          if (!penDown) {
            ctx.moveTo(px, py);
            penDown = true;
          } else {
            ctx.lineTo(px, py);
          }
        }
        ctx.stroke();

        ctx.fillStyle = col;
        for (var bi2 = 0; bi2 < xs.length; bi2++) {
          var v2 = arr[bi2];
          if (v2 == null || !isFinite(v2)) continue;
          var px2 = toX(xs[bi2]);
          var py2 = padT + plotH - ((v2 - yb[0]) / Math.max(1e-9, yb[1] - yb[0])) * plotH;
          ctx.beginPath();
          ctx.arc(px2, py2, hoverBin === bi2 ? 4.2 : 2.6, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (hoverBin >= 0 && hoverBin < xs.length) {
        var hx = snapHalf(toX(xs[hoverBin]));
        ctx.strokeStyle = th.muted;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(hx, padT);
        ctx.lineTo(hx, padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.restore();

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      // Legend along top (with wrapping)
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      for (var li = 0; li < legEntries.length; li++) {
        var le = legEntries[li];
        var ly = 11 + le.row * 14;
        ctx.fillStyle = le.col;
        ctx.fillRect(le.x, ly - 1.5, 12, 3);
        ctx.fillStyle = th.fg;
        ctx.fillText(le.lbl, le.x + 16, ly);
      }

      // Marker name badges on top of each dashed line
      trajMarkerMgr.drawBadges(ctx, th, markerBadges, padT, badgeBaseY, false, markers);

      // Y ticks (left)
      var decLeft = yStep < 0.05 ? 3 : (yStep < 0.5 ? 2 : 1);
      ctx.fillStyle = dualAxis ? th.steel : th.muted;
      ctx.font = "500 10px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var yv2 = Math.ceil(yB1[0] / yStep) * yStep; yv2 <= yB1[1] + 1e-6; yv2 += yStep) {
        var gy2 = padT + plotH - ((yv2 - yB1[0]) / Math.max(1e-9, yB1[1] - yB1[0])) * plotH;
        var yTxt = Math.abs(yv2) < 1e-9 ? "0" : Number(yv2.toFixed(decLeft)).toString();
        ctx.fillText(yTxt, padL - 6, gy2);
      }

      // Left Y-axis metric label
      var leftYMetric = data.y_label || (dualAxis
        ? ((keys[0] || "SWA/Beta") + " Ratio")
        : (data.unit === "%" ? "Relative Power (%)" : ("Absolute Power (" + (data.unit || "µV²") + ")")));
      ctx.save();
      ctx.fillStyle = dualAxis ? th.steel : th.fg;
      ctx.font = "600 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.translate(14, padT + plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(leftYMetric, 0, 0);
      ctx.restore();

      // Y ticks & metric label (right if dualAxis or dynamic secondary_keys)
      if (hasRight) {
        var yStep2 = niceStep(yB2[1] - yB2[0], 5);
        var decRight = yStep2 < 0.05 ? 3 : 2;
        ctx.fillStyle = rightAxisColor;
        ctx.font = "500 10px sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (var yv3 = Math.ceil(yB2[0] / yStep2) * yStep2; yv3 <= yB2[1] + 1e-6; yv3 += yStep2) {
          var gy3 = padT + plotH - ((yv3 - yB2[0]) / Math.max(1e-9, yB2[1] - yB2[0])) * plotH;
          var yTxt2 = Math.abs(yv3) < 1e-9 ? "0" : Number(yv3.toFixed(decRight)).toString();
          ctx.fillText(yTxt2, padL + plotW + 6, gy3);
        }
        var rightYMetric = data.y2_label || (dualAxis ? ((keys[1] || "Alpha/Theta") + " Ratio") : getSeriesDisplayLabel(secKeys[0], false));
        ctx.save();
        ctx.fillStyle = rightAxisColor;
        ctx.font = "600 10.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.translate(W - 12, padT + plotH / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText(rightYMetric, 0, 0);
        ctx.restore();
      }

      // X ticks
      var stepM = dur <= 15 ? 2 : niceStep(dur, 6);
      ctx.fillStyle = th.muted;
      ctx.font = "500 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var tm = -Math.floor(dur / stepM) * stepM; tm <= 0.001; tm += stepM) {
        var pxT = toX(tm);
        ctx.fillText(Number(tm.toFixed(1)).toString(), pxT, padT + plotH + 5);
      }
      ctx.fillStyle = th.fg;
      ctx.font = "600 11px sans-serif";
      ctx.fillText("Time Relative to Awakening (Minutes)", padL + plotW / 2, H - 13);
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!data || data.status !== "ok" || !data.bin_centers_min || !data.bin_centers_min.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      if (trajMarkerMgr.handleMouseMove(cx, cy)) {
        hoverBin = -1;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      canvas.style.cursor = "default";
      var layout = getLayoutInfo();
      var plotW = Math.max(60, rect.width - PAD.L - layout.padR);
      if (cx < PAD.L || cx > PAD.L + plotW) {
        hoverBin = -1;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var dur = Math.max(0.25, Number(data.total_dur_min) || 10);
      var mTarget = -dur + ((cx - PAD.L) / plotW) * dur;
      var xs = data.bin_centers_min;
      var best = 0, bestD = Infinity;
      for (var i = 0; i < xs.length; i++) {
        var d = Math.abs(xs[i] - mTarget);
        if (d < bestD) { bestD = d; best = i; }
      }
      hoverBin = best;
      var keys = layout.keys;
      var seriesMap = dualAxis ? (data.ratio_series || {}) : (data.band_series || {});
      var tUnit = data.tooltip_unit !== undefined
        ? (data.tooltip_unit ? (" " + data.tooltip_unit) : "")
        : (dualAxis ? "" : (" " + (data.unit || "")));
      var html = "<strong>Center: " + xs[best].toFixed(2) + " min</strong>";
      var errMapT = data.err_series || {};
      var errLblT = data.err_label ? (" " + data.err_label.replace("±", "± ")) : " ± ";
      keys.forEach(function (k) {
        var val = (seriesMap[k] || [])[best];
        var ev = (errMapT[k] || [])[best];
        var lbl = getSeriesDisplayLabel(k, false);
        var eStr = (ev != null && isFinite(ev) && ev > 0) ? (errLblT + Number(ev).toFixed(3)) : "";
        html += "<br/>" + escHtml(lbl) + ": <strong>" + (val != null ? Number(val).toFixed(3) : "—") + escHtml(eStr + tUnit) + "</strong>";
      });
      showTip(tooltipEl, rect.width, rect.height, cx, e.clientY - rect.top, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverBin = -1;
      hideTip(tooltipEl);
      trajMarkerMgr.handleMouseLeave();
      scheduleDraw();
    });

    return {
      setData: function (newData, visList) {
        if (newData && newData.status === "ok") {
          trajMarkerMgr.syncContext((newData.recording_label || "") + "|" + (newData.awakening_num || 0) + "|" + (newData.total_dur_min || 0));
        }
        data = newData || null;
        if (visList !== undefined) visibleSeries = visList;
        hoverBin = -1;
        scheduleDraw();
      },
      redraw: scheduleDraw,
      resetMarkers: function () { trajMarkerMgr.reset(); },
      hasMarkerEdits: function () { return trajMarkerMgr.hasEdits(); },
      getFilteredMarkers: function (rawMarkers) {
        return trajMarkerMgr.getFilteredMarkers(rawMarkers || (data && data.markers) || []);
      },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create a per-channel event timeline rendering sleep spindles (upper half-lane)
   * and slow oscillations (lower half-lane) alongside rejected intervals and markers.
   */
  function createMicroTimelineChart(canvas, tooltipEl, opts) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    opts = opts || {};
    var PAD = { L: 56, R: 14, T: 14, B: 30 };
    var data = null;
    var hitBoxes = [];

    var microMarkerMgr = createTopMarkerManager({
      canvas: canvas,
      actionsEl: opts.actionsEl || null,
      popoverEl: opts.popoverEl || null,
      showTimeInBadge: false,
      onRedraw: scheduleDraw,
      onChange: function () { if (opts.onMarkerChange) opts.onMarkerChange(); }
    });

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());
      hitBoxes = [];

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      if (!data || data.status !== "ok" || !data.channels || !data.channels.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No micro-architecture events available", W / 2, H / 2);
        return;
      }

      var chs = data.channels;
      var padL = PAD.L, padR = PAD.R, padB = PAD.B;
      var plotW = Math.max(60, W - padL - padR);
      var dur = Math.max(0.25, Number(data.total_dur_min) || 10);
      var toX = function (m) { return padL + ((m + dur) / dur) * plotW; };
      var markers = data.markers || [];
      var mLayout = microMarkerMgr.layoutBadges(ctx, markers, padL, plotW, -dur, 0, toX);
      var markerBadges = mLayout.badges;
      var padT = mLayout.nRows > 0 ? (10 + mLayout.nRows * 17 + 4) : PAD.T;
      var plotH = Math.max(60, H - padT - padB);
      var rowH = plotH / chs.length;

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      // Rejected intervals shading
      var arts = data.rejected_intervals || [];
      ctx.fillStyle = th.art;
      ctx.globalAlpha = 0.14;
      for (var ai = 0; ai < arts.length; ai++) {
        var ax0 = toX(arts[ai][0]), ax1 = toX(arts[ai][1]);
        ctx.fillRect(ax0, padT, Math.max(1.5, ax1 - ax0), plotH);
      }
      ctx.globalAlpha = 1.0;

      // Channel lane dividers
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      for (var ci = 0; ci < chs.length; ci++) {
        var yTop = padT + ci * rowH;
        if (ci > 0) {
          ctx.beginPath();
          ctx.moveTo(padL, snapHalf(yTop));
          ctx.lineTo(padL + plotW, snapHalf(yTop));
          ctx.stroke();
        }
      }

      // Draw Slow Oscillations (bottom half of each channel lane, sage)
      var swEvents = data.sw_events || [];
      ctx.fillStyle = th.sage;
      for (var wi = 0; wi < swEvents.length; wi++) {
        var sw = swEvents[wi];
        var chI = chs.indexOf(sw.channel);
        if (chI < 0) continue;
        var sx0 = toX(sw.t0_min), sx1 = toX(sw.t1_min);
        var swW = Math.max(3, sx1 - sx0);
        var sy0 = padT + chI * rowH + rowH * 0.52;
        var syH = Math.max(4, rowH * 0.36);
        ctx.fillRect(sx0, sy0, swW, syH);
        hitBoxes.push({ kind: "Slow Oscillation", ev: sw, x0: sx0 - 2, x1: sx0 + swW + 2, y0: sy0 - 2, y1: sy0 + syH + 2 });
      }

      // Draw Spindles (top half of each channel lane, steel-blue)
      var spEvents = data.spindle_events || [];
      ctx.fillStyle = th.steel;
      for (var pi = 0; pi < spEvents.length; pi++) {
        var sp = spEvents[pi];
        var chI2 = chs.indexOf(sp.channel);
        if (chI2 < 0) continue;
        var px0 = toX(sp.t0_min), px1 = toX(sp.t1_min);
        var spW = Math.max(3, px1 - px0);
        var py0 = padT + chI2 * rowH + rowH * 0.12;
        var pyH = Math.max(4, rowH * 0.36);
        ctx.fillRect(px0, py0, spW, pyH);
        hitBoxes.push({ kind: "Spindle", ev: sp, x0: px0 - 2, x1: px0 + spW + 2, y0: py0 - 2, y1: py0 + pyH + 2 });
      }

      // Markers (visible markers only)
      for (var mi = 0; mi < markerBadges.length; mi++) {
        var mk = markerBadges[mi].mk;
        var mx = toX(mk.time_min);
        ctx.save();
        ctx.strokeStyle = mk.is_exp ? th.sage : th.muted;
        ctx.lineWidth = 1.3;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(mx, padT);
        ctx.lineTo(mx, padT + plotH);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      microMarkerMgr.drawBadges(ctx, th, markerBadges, padT, 8, false, markers);

      ctx.fillStyle = th.fg;
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var li = 0; li < chs.length; li++) {
        ctx.fillText(chs[li], padL - 7, padT + (li + 0.5) * rowH);
      }

      var stepM = dur <= 15 ? 2 : niceStep(dur, 6);
      ctx.fillStyle = th.muted;
      ctx.font = "500 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var tm = -Math.floor(dur / stepM) * stepM; tm <= 0.001; tm += stepM) {
        ctx.fillText(Number(tm.toFixed(1)).toString(), toX(tm), padT + plotH + 5);
      }
      ctx.fillStyle = th.fg;
      ctx.font = "600 11px sans-serif";
      ctx.fillText("Time Relative to Awakening (Minutes)", padL + plotW / 2, H - 12);
    }

    canvas.addEventListener("mousemove", function (e) {
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      if (microMarkerMgr.handleMouseMove(cx, cy)) {
        hideTip(tooltipEl);
        return;
      }
      canvas.style.cursor = "default";
      if (!hitBoxes.length) return;
      var hit = null;
      for (var i = hitBoxes.length - 1; i >= 0; i--) {
        var b = hitBoxes[i];
        if (cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1) {
          hit = b;
          break;
        }
      }
      if (!hit) {
        hideTip(tooltipEl);
        return;
      }
      var ev = hit.ev;
      var html = "<strong>" + escHtml(hit.kind) + " (" + escHtml(ev.channel) + ")</strong><br/>" +
                 ev.t0_min.toFixed(2) + " → " + ev.t1_min.toFixed(2) + " min<br/>";
      if (hit.kind === "Spindle") {
        html += "Freq: " + ev.freq_hz + " Hz · Amp: " + ev.amp_uv + " µV · Dur: " + ev.dur_s + " s";
      } else {
        html += "PTP: " + ev.ptp_uv + " µV · Freq: " + ev.freq_hz + " Hz · Slope: " + ev.slope + " µV/s";
      }
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
    });

    canvas.addEventListener("mouseleave", function () {
      hideTip(tooltipEl);
      microMarkerMgr.handleMouseLeave();
    });

    return {
      setData: function (newData) {
        if (newData && newData.status === "ok") {
          microMarkerMgr.syncContext((newData.recording_label || "") + "|" + (newData.awakening_num || 0) + "|" + (newData.total_dur_min || 0));
        }
        data = newData || null;
        scheduleDraw();
      },
      resetMarkers: function () { microMarkerMgr.reset(); },
      hasMarkerEdits: function () { return microMarkerMgr.hasEdits(); },
      getFilteredMarkers: function (rawMarkers) {
        return microMarkerMgr.getFilteredMarkers(rawMarkers || (data && data.markers) || []);
      },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create a dual-lane REM chart stacking eye-movement raster ticks over the cleaned
   * EOG waveform (µV) with phasic REM spans, amplitude thresholds, and event markers.
   */
  function createRemRasterChart(canvas, tooltipEl, opts) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    opts = opts || {};
    var PAD = { L: 58, R: 16, T: 26, B: 36 };
    var data = null;
    var hitTicks = [];
    var hoverTick = -1;

    var remMarkerMgr = createTopMarkerManager({
      canvas: canvas,
      actionsEl: opts.actionsEl || null,
      popoverEl: opts.popoverEl || null,
      showTimeInBadge: false,
      onRedraw: scheduleDraw,
      onChange: function () { if (opts.onMarkerChange) opts.onMarkerChange(); }
    });

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());
      hitTicks = [];

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      if (!data || data.status !== "ok" || !data.trace || !data.trace.times_min || !data.trace.times_min.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText((data && data.message) || "No EOG trace available", W / 2, H / 2);
        return;
      }

      var padL = PAD.L, padR = PAD.R, padB = PAD.B;
      var plotW = Math.max(60, W - padL - padR);
      var dur = Math.max(0.25, Number(data.total_dur_min) || 10);
      var toX = function (m) { return padL + ((m + dur) / dur) * plotW; };
      var markers = data.markers || [];
      var mLayout = remMarkerMgr.layoutBadges(ctx, markers, padL, plotW, -dur, 0, toX);
      var markerBadges = mLayout.badges;
      var padT = mLayout.nRows > 0 ? (22 + mLayout.nRows * 17 + 4) : PAD.T;
      var plotH = Math.max(70, H - padT - padB);

      var rasterH = 22;
      var waveTop = padT + rasterH + 4;
      var waveH = Math.max(40, plotH - rasterH - 4);

      var vals = data.trace.values_uv || [];
      var ts = data.trace.times_min || [];
      var maxAbs = Math.max(Number(data.min_amp_uv) || 50, 40);
      for (var vi = 0; vi < vals.length; vi++) {
        var av = Math.abs(vals[vi] || 0);
        if (av > maxAbs) maxAbs = av;
      }
      // Cap Y-scale at 450 µV so isolated high-amplitude deflection spikes do not flatten saccades
      maxAbs = Math.min(450, maxAbs * 1.12);
      var toY = function (v) { return waveTop + waveH * 0.5 - (v / maxAbs) * (waveH * 0.45); };

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      // Stage strip at top of raster
      var stages = data.stages || [];
      for (var si = 0; si < stages.length; si++) {
        var st = stages[si];
        var sx0 = toX(st.c_t0), sx1 = toX(st.c_t1);
        ctx.fillStyle = STAGE_COLORS[st.stage] || STAGE_COLORS.UNS;
        ctx.globalAlpha = 0.72;
        ctx.fillRect(sx0, padT, Math.max(1, sx1 - sx0), 5);
        ctx.globalAlpha = 0.06;
        ctx.fillRect(sx0, waveTop, Math.max(1, sx1 - sx0), waveH);
        ctx.globalAlpha = 1.0;
      }

      // Phasic REM shaded spans
      var phasic = data.phasic_spans_min || [];
      ctx.fillStyle = th.sageFill;
      for (var pi = 0; pi < phasic.length; pi++) {
        var px0 = toX(phasic[pi][0]), px1 = toX(phasic[pi][1]);
        ctx.fillRect(px0, waveTop, Math.max(2, px1 - px0), waveH);
      }

      // Rejected artifact epoch overlays
      var arts = data.rejected_intervals || [];
      ctx.fillStyle = th.art;
      ctx.globalAlpha = 0.14;
      for (var ai = 0; ai < arts.length; ai++) {
        var ax0 = toX(arts[ai][0]), ax1 = toX(arts[ai][1]);
        ctx.fillRect(ax0, padT, Math.max(1.5, ax1 - ax0), plotH);
      }
      ctx.globalAlpha = 1.0;

      // Zero & +-min_amp threshold guides
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, snapHalf(toY(0)));
      ctx.lineTo(padL + plotW, snapHalf(toY(0)));
      ctx.stroke();

      var minAmp = Number(data.min_amp_uv) || 50;
      if (minAmp < maxAbs) {
        ctx.save();
        ctx.strokeStyle = th.muted;
        ctx.globalAlpha = 0.45;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(padL, snapHalf(toY(minAmp)));
        ctx.lineTo(padL + plotW, snapHalf(toY(minAmp)));
        ctx.moveTo(padL, snapHalf(toY(-minAmp)));
        ctx.lineTo(padL + plotW, snapHalf(toY(-minAmp)));
        ctx.stroke();
        ctx.restore();
      }

      // Cleaned EOG waveform
      ctx.strokeStyle = th.steel;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      for (var i = 0; i < ts.length; i++) {
        var wx = toX(ts[i]);
        var wy = toY(Math.max(-maxAbs, Math.min(maxAbs, vals[i])));
        if (i === 0) ctx.moveTo(wx, wy);
        else ctx.lineTo(wx, wy);
      }
      ctx.stroke();

      // Raster ticks at top lane
      var evs = data.events || [];
      for (var ei = 0; ei < evs.length; ei++) {
        var ev = evs[ei];
        var ex = toX(ev.time_min);
        var isHov = (hoverTick === ei);
        ctx.strokeStyle = th.sage;
        ctx.lineWidth = isHov ? 2.8 : 1.9;
        ctx.beginPath();
        ctx.moveTo(ex, padT + 6);
        ctx.lineTo(ex, padT + rasterH);
        ctx.stroke();
        hitTicks.push({ idx: ei, ev: ev, x: ex, y0: padT, y1: padT + rasterH + 4 });
      }

      // Event marker vertical dashed lines
      for (var mi = 0; mi < markerBadges.length; mi++) {
        var mk = markerBadges[mi].mk;
        var mx = toX(mk.time_min);
        ctx.save();
        ctx.strokeStyle = mk.is_exp ? th.sage : th.muted;
        ctx.lineWidth = 1.4;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(mx, padT + 5);
        ctx.lineTo(mx, padT + plotH);
        ctx.stroke();
        ctx.restore();
      }

      ctx.restore();

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));
      ctx.beginPath();
      ctx.moveTo(padL, snapHalf(waveTop));
      ctx.lineTo(padL + plotW, snapHalf(waveTop));
      ctx.stroke();

      remMarkerMgr.drawBadges(ctx, th, markerBadges, padT, 6, false, markers);

      // Y ticks
      ctx.fillStyle = th.muted;
      ctx.font = "500 10px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      var ampTick = Math.round(maxAbs * 0.75);
      ctx.fillText("REMs", padL - 6, padT + rasterH * 0.55);
      ctx.fillText("+" + ampTick, padL - 6, toY(ampTick));
      ctx.fillText("0 µV", padL - 6, toY(0));
      ctx.fillText("-" + ampTick, padL - 6, toY(-ampTick));

      // X ticks
      var stepM = dur <= 15 ? 2 : niceStep(dur, 6);
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var tm = -Math.floor(dur / stepM) * stepM; tm <= 0.001; tm += stepM) {
        ctx.fillText(Number(tm.toFixed(1)).toString(), toX(tm), padT + plotH + 5);
      }
      ctx.fillStyle = th.fg;
      ctx.font = "600 11px sans-serif";
      ctx.fillText("Time Relative to Awakening (Minutes)", padL + plotW / 2, H - 13);
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!data || data.status !== "ok") return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      if (remMarkerMgr.handleMouseMove(cx, cy)) {
        hoverTick = -1;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      canvas.style.cursor = "default";
      var best = -1, bestD = 9;
      for (var i = 0; i < hitTicks.length; i++) {
        var ht = hitTicks[i];
        var d = Math.abs(cx - ht.x);
        if (d < bestD) { bestD = d; best = i; }
      }
      hoverTick = best;
      if (best >= 0) {
        var ev = hitTicks[best].ev;
        showTip(tooltipEl, rect.width, rect.height, cx, cy,
          "<strong>REM #" + ev.idx + "</strong> (" + escHtml(ev.stage) + ")<br/>" +
          "Time: " + ev.time_min.toFixed(2) + " min<br/>" +
          "Amp: <strong>" + ev.amp_uv + " µV</strong> · Dur: " + ev.dur_s + " s · Slope: " + ev.slope_uv_s + " µV/s");
      } else {
        hideTip(tooltipEl);
      }
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverTick = -1;
      hideTip(tooltipEl);
      remMarkerMgr.handleMouseLeave();
      scheduleDraw();
    });

    return {
      setData: function (newData) {
        if (newData && newData.status === "ok") {
          remMarkerMgr.syncContext((newData.recording_label || "") + "|" + (newData.awakening_num || 0) + "|" + (newData.total_dur_min || 0));
        }
        data = newData || null;
        hoverTick = -1;
        scheduleDraw();
      },
      resetMarkers: function () { remMarkerMgr.reset(); },
      hasMarkerEdits: function () { return remMarkerMgr.hasEdits(); },
      getFilteredMarkers: function (rawMarkers) {
        return remMarkerMgr.getFilteredMarkers(rawMarkers || (data && data.markers) || []);
      },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create an autonomic physiology trace chart (ECG HR, chin EMG RMS, or respiration)
   * supporting both single-awakening area fills and multi-condition error ribbons.
   */
  function createPhysTraceChart(canvas, tooltipEl, opts) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    opts = opts || {};
    var colorKey = opts.colorKey || "steel";
    var PAD = { L: 54, R: 16, T: 26, B: 34 };
    var trace = null;
    var multiSeries = null;
    var multiUnit = "";
    var multiDur = 10;
    var hoverIdx = -1;

    var PHYS_PAL = {
      light: ["#0072B2", "#D55E00", "#009E73", "#334155", "#CC79A7"],
      night: ["#6ea4de", "#f08c4b", "#68b08c", "#a3b0c2", "#d88cb6"],
      dark: ["#6a8eb3", "#d47942", "#558f6e", "#848b96", "#b8769b"]
    };

    var physMarkerMgr = createTopMarkerManager({
      canvas: canvas,
      actionsEl: opts.actionsEl || null,
      popoverEl: opts.popoverEl || null,
      sharedState: opts.markerState || null,
      showTimeInBadge: false,
      onRedraw: scheduleDraw,
      onChange: function () { if (opts.onMarkerChange) opts.onMarkerChange(); }
    });

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      var isMulti = Boolean(multiSeries && multiSeries.length);
      if (!isMulti && (!trace || !trace.times_min || !trace.times_min.length)) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No trace data", W / 2, H / 2);
        return;
      }

      var padL = PAD.L, padR = PAD.R, padB = PAD.B;
      var plotW = Math.max(60, W - padL - padR);
      var dur = isMulti ? Math.max(0.25, Number(multiDur) || 10) : Math.max(0.25, Number(trace.total_dur_min) || 10);
      var toX = function (m) { return padL + ((m + dur) / dur) * plotW; };
      var markers = isMulti ? [] : (trace.markers || []);
      var mLayout = physMarkerMgr.layoutBadges(ctx, markers, padL, plotW, -dur, 0, toX);
      var markerBadges = mLayout.badges;

      var physPal = PHYS_PAL[rt.getTheme()] || PHYS_PAL.light;
      var legEntries = [];
      var legRows = 0;
      if (isMulti) {
        ctx.font = "700 10px sans-serif";
        var lx0 = padL;
        for (var si0 = 0; si0 < multiSeries.length; si0++) {
          var l0 = String(multiSeries[si0].label || ("Condition " + (si0 + 1)));
          var iw0 = 22 + ctx.measureText(l0).width;
          if (legEntries.length > 0 && lx0 + iw0 > padL + plotW) { legRows += 1; lx0 = padL; }
          legEntries.push({ lbl: l0, col: physPal[si0 % physPal.length], x: lx0, row: legRows });
          lx0 += iw0;
        }
      }
      var padT = isMulti ? (20 + legRows * 13) : (mLayout.nRows > 0 ? (22 + mLayout.nRows * 17 + 4) : PAD.T);
      var plotH = Math.max(50, H - padT - padB);

      var mn = Infinity, mx = -Infinity;
      if (isMulti) {
        multiSeries.forEach(function (s) {
          var vs = s.values || [], es = s.err || [];
          for (var ii = 0; ii < vs.length; ii++) {
            if (vs[ii] != null && isFinite(vs[ii])) {
              var ev = es[ii] || 0;
              if (vs[ii] - ev < mn) mn = vs[ii] - ev;
              if (vs[ii] + ev > mx) mx = vs[ii] + ev;
            }
          }
        });
      } else {
        var ys0 = trace.values || [];
        for (var i = 0; i < ys0.length; i++) {
          if (ys0[i] != null && isFinite(ys0[i])) {
            if (ys0[i] < mn) mn = ys0[i];
            if (ys0[i] > mx) mx = ys0[i];
          }
        }
      }
      if (!isFinite(mn) || !isFinite(mx)) { mn = 0; mx = 1; }
      if (mx <= mn) { mn = Math.max(0, mn - 1); mx = mx + 1; }
      var yPad = (mx - mn) * 0.14;
      var yMin = Math.max(0, mn - yPad);
      var yMax = mx + yPad;
      var toY = function (v) { return padT + plotH - ((v - yMin) / Math.max(1e-9, yMax - yMin)) * plotH; };

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      if (!isMulti) {
        var stages = trace.stages || [];
        for (var si = 0; si < stages.length; si++) {
          var st = stages[si];
          var sx0 = toX(st.c_t0), sx1 = toX(st.c_t1);
          ctx.fillStyle = STAGE_COLORS[st.stage] || STAGE_COLORS.UNS;
          ctx.globalAlpha = 0.72;
          ctx.fillRect(sx0, padT, Math.max(1, sx1 - sx0), 5);
          ctx.globalAlpha = 0.06;
          ctx.fillRect(sx0, padT, Math.max(1, sx1 - sx0), plotH);
          ctx.globalAlpha = 1.0;
        }
      }

      var yStep = niceStep(yMax - yMin, 4);
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (var yv = Math.ceil(yMin / yStep) * yStep; yv <= yMax + 1e-6; yv += yStep) {
        var gy = snapHalf(toY(yv));
        ctx.moveTo(padL, gy);
        ctx.lineTo(padL + plotW, gy);
      }
      ctx.stroke();

      var lineCol = th[colorKey] || th.steel;
      if (isMulti) {
        for (var msi = 0; msi < multiSeries.length; msi++) {
          var ms = multiSeries[msi];
          var mXs = ms.times_min || [], mYs = ms.values || [], mEs = ms.err || [];
          var mCol = physPal[msi % physPal.length];
          if (mEs.length === mXs.length) {
            ctx.fillStyle = hexToRgba(mCol, 0.16);
            var mr0 = 0;
            while (mr0 < mXs.length) {
              if (mYs[mr0] == null || !isFinite(mYs[mr0])) { mr0++; continue; }
              var mr1 = mr0;
              while (mr1 + 1 < mXs.length && mYs[mr1 + 1] != null && isFinite(mYs[mr1 + 1])) mr1++;
              if (mr1 > mr0) {
                ctx.beginPath();
                for (var r1 = mr0; r1 <= mr1; r1++) {
                  var meUp = (mEs[r1] != null && isFinite(mEs[r1])) ? mEs[r1] : 0;
                  var pxr = toX(mXs[r1]), pyr = toY(mYs[r1] + meUp);
                  if (r1 === mr0) ctx.moveTo(pxr, pyr); else ctx.lineTo(pxr, pyr);
                }
                for (var r2 = mr1; r2 >= mr0; r2--) {
                  var meDn = (mEs[r2] != null && isFinite(mEs[r2])) ? mEs[r2] : 0;
                  ctx.lineTo(toX(mXs[r2]), toY(mYs[r2] - meDn));
                }
                ctx.closePath();
                ctx.fill();
              }
              mr0 = mr1 + 1;
            }
          }
          ctx.strokeStyle = mCol;
          ctx.lineWidth = 2.0;
          ctx.beginPath();
          var penM = false;
          for (var p2 = 0; p2 < mXs.length; p2++) {
            if (mYs[p2] == null || !isFinite(mYs[p2])) { penM = false; continue; }
            var pxm = toX(mXs[p2]), pym = toY(mYs[p2]);
            if (!penM) { ctx.moveTo(pxm, pym); penM = true; } else ctx.lineTo(pxm, pym);
          }
          ctx.stroke();
        }
      } else {
        for (var mi = 0; mi < markerBadges.length; mi++) {
          var mk = markerBadges[mi].mk;
          var mxPos = toX(mk.time_min);
          ctx.save();
          ctx.strokeStyle = mk.is_exp ? th.sage : th.muted;
          ctx.lineWidth = 1.4;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(mxPos, padT + 5);
          ctx.lineTo(mxPos, padT + plotH);
          ctx.stroke();
          ctx.restore();
        }

        var xs = trace.times_min, ys = trace.values || [];
        var fillCol = (colorKey === "sage") ? th.sageFill : ((colorKey === "art") ? th.awakeShade : th.steelFill);
        ctx.fillStyle = fillCol;
        var sStart = 0;
        while (sStart < xs.length) {
          if (ys[sStart] == null || !isFinite(ys[sStart])) { sStart++; continue; }
          var sEnd = sStart;
          while (sEnd + 1 < xs.length && ys[sEnd + 1] != null && isFinite(ys[sEnd + 1])) sEnd++;
          if (sEnd > sStart) {
            ctx.beginPath();
            ctx.moveTo(toX(xs[sStart]), padT + plotH);
            for (var k = sStart; k <= sEnd; k++) {
              ctx.lineTo(toX(xs[k]), toY(ys[k]));
            }
            ctx.lineTo(toX(xs[sEnd]), padT + plotH);
            ctx.closePath();
            ctx.fill();
          }
          sStart = sEnd + 1;
        }

        ctx.strokeStyle = lineCol;
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        var pen = false;
        for (var k2 = 0; k2 < xs.length; k2++) {
          if (ys[k2] == null || !isFinite(ys[k2])) { pen = false; continue; }
          var px2 = toX(xs[k2]), py2 = toY(ys[k2]);
          if (!pen) { ctx.moveTo(px2, py2); pen = true; }
          else ctx.lineTo(px2, py2);
        }
        ctx.stroke();

        if (hoverIdx >= 0 && hoverIdx < xs.length && ys[hoverIdx] != null) {
          var hx = toX(xs[hoverIdx]), hy = toY(ys[hoverIdx]);
          ctx.fillStyle = lineCol;
          ctx.beginPath();
          ctx.arc(hx, hy, 4, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      ctx.restore();

      if (isMulti && legEntries.length) {
        ctx.font = "700 10px sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (var lgi = 0; lgi < legEntries.length; lgi++) {
          var le = legEntries[lgi];
          var lgy = 9 + le.row * 13;
          ctx.fillStyle = le.col;
          ctx.fillRect(le.x, lgy - 1.5, 10, 3);
          ctx.fillStyle = th.fg;
          ctx.fillText(le.lbl, le.x + 14, lgy);
        }
      }

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));
      if (!isMulti) physMarkerMgr.drawBadges(ctx, th, markerBadges, padT, 6, false, markers);

      ctx.fillStyle = th.muted;
      ctx.font = "500 10px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var yv2 = Math.ceil(yMin / yStep) * yStep; yv2 <= yMax + 1e-6; yv2 += yStep) {
        ctx.fillText(Number(yv2.toFixed(1)).toString(), padL - 6, toY(yv2));
      }

      var stepM = dur <= 15 ? 2 : niceStep(dur, 6);
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var tm = -Math.floor(dur / stepM) * stepM; tm <= 0.001; tm += stepM) {
        ctx.fillText(Number(tm.toFixed(1)).toString(), toX(tm), padT + plotH + 5);
      }

      ctx.save();
      ctx.fillStyle = isMulti ? th.fg : lineCol;
      ctx.font = "600 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.translate(13, padT + plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(isMulti ? multiUnit : (trace.unit || ""), 0, 0);
      ctx.restore();
    }

    canvas.addEventListener("mousemove", function (e) {
      var isMulti = Boolean(multiSeries && multiSeries.length);
      var xs = isMulti ? (multiSeries[0].times_min || []) : ((trace && trace.times_min) || []);
      if (!xs.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      if (!isMulti && physMarkerMgr.handleMouseMove(cx, cy)) {
        hoverIdx = -1;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var plotW = Math.max(60, rect.width - PAD.L - PAD.R);
      if (cx < PAD.L || cx > PAD.L + plotW) {
        hoverIdx = -1;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var dur = isMulti ? Math.max(0.25, Number(multiDur) || 10) : Math.max(0.25, Number(trace.total_dur_min) || 10);
      var mTarget = -dur + ((cx - PAD.L) / plotW) * dur;
      var best = 0, bestD = Infinity;
      for (var i = 0; i < xs.length; i++) {
        var d = Math.abs(xs[i] - mTarget);
        if (d < bestD) { bestD = d; best = i; }
      }
      hoverIdx = best;
      var html = "<strong>" + xs[best].toFixed(2) + " min</strong>";
      if (isMulti) {
        multiSeries.forEach(function (ms) {
          var v = ms.values ? ms.values[best] : null;
          var ev = ms.err ? ms.err[best] : null;
          html += "<br/>" + escHtml(ms.label || "Cond") + ": <strong>" + (v != null ? Number(v).toFixed(2) : "—") +
            (ev != null && isFinite(ev) ? (" ± " + Number(ev).toFixed(2)) : "") + " " + escHtml(multiUnit) + "</strong>";
        });
      } else {
        var val = trace.values ? trace.values[best] : null;
        html += "<br/>" + escHtml(trace.label || "Value") + ": <strong>" + (val != null ? Number(val).toFixed(2) + " " + escHtml(trace.unit || "") : "—") + "</strong>";
      }
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverIdx = -1;
      hideTip(tooltipEl);
      physMarkerMgr.handleMouseLeave();
      scheduleDraw();
    });

    return {
      setData: function (newTrace) {
        multiSeries = null;
        if (newTrace && newTrace.ctxKey) {
          physMarkerMgr.syncContext(newTrace.ctxKey);
        }
        trace = newTrace || null;
        hoverIdx = -1;
        scheduleDraw();
      },
      setMultiData: function (seriesList, optsMulti) {
        trace = null;
        multiSeries = (seriesList && seriesList.length) ? seriesList : null;
        multiUnit = (optsMulti && optsMulti.unit) || "";
        multiDur = (optsMulti && optsMulti.total_dur_min) || 10;
        hoverIdx = -1;
        scheduleDraw();
      },
      redraw: scheduleDraw,
      resetMarkers: function () { physMarkerMgr.reset(); },
      hasMarkerEdits: function () { return physMarkerMgr.hasEdits(); },
      getFilteredMarkers: function (rawMarkers) {
        return physMarkerMgr.getFilteredMarkers(rawMarkers || (trace && trace.markers) || []);
      },
      setTheme: rt.setTheme
    };
  }

  global.OneraPlots = global.OneraPlots || {};
  global.OneraPlots.createTrajectoryChart = createTrajectoryChart;
  global.OneraPlots.createMicroTimelineChart = createMicroTimelineChart;
  global.OneraPlots.createRemRasterChart = createRemRasterChart;
  global.OneraPlots.createPhysTraceChart = createPhysTraceChart;
})(window);
