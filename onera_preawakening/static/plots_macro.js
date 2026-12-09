/**
 * @fileoverview Macro-architecture and summary Canvas 2D charts:
 * zoomable/pannable whole-night hypnogram, single/multi-condition PSD
 * with 1/f aperiodic fit and peak annotations, epoch artifact screening
 * breakdown bars, and condition biomarker bars with participant dots.
 */
(function (global) {
  "use strict";

  var C = global.OneraPlotsCore;
  var STAGE_Y = C.STAGE_Y;
  var Y_LABELS = C.Y_LABELS;
  var getThemePalette = C.getThemePalette;
  var snapHalf = C.snapHalf;
  var fmtClockHm = C.fmtClockHm;
  var fmtClockHms = C.fmtClockHms;
  var formatBandTitle = C.formatBandTitle;
  var hexToRgba = C.hexToRgba;
  var hideTip = C.hideTip;
  var showTip = C.showTip;
  var escHtml = C.escHtml;
  var setupCanvasSize = C.setupCanvasSize;
  var niceStep = C.niceStep;
  var roundRectPath = C.roundRectPath;

  /**
   * Create a zoomable, pannable whole-night hypnogram (stages N3..W vs elapsed hours
   * and optional 24h clock ticks) with continuous ART/UNS fallback transitions,
   * pre-awakening window shading, and renameable/hideable event marker badges.
   */
  function createHypnogramPlot(canvas, tooltipEl, legendEl, actionsEl, popoverEl, onVisualChange) {
    var rt = C.createChartRuntime(canvas, draw, { getExportLegend: getExportLegend });
    var scheduleDraw = rt.scheduleDraw;
    var HYP_PAD = { L: 48, R: 16 };
    var data = null;
    var view = { x0: 0, x1: 8 };
    var dragging = false;
    var dragStartX = 0;
    var dragStartX0 = 0;
    var dragStartX1 = 0;
    var hoverX = null;

    var hiddenIds = new Set();
    var renames = {}; // uid -> newLabel
    var tagBoxes = [];
    var overActions = false;
    var hideActionsTimer = null;

    function markerUid(m) {
      return (m.label || "") + "|" + (m.occurrence || 0) + "|" + Number(m.time_hr || 0).toFixed(6);
    }

    function getDisplayMarkers() {
      if (!data || !data.markers) return [];
      var th = getThemePalette(rt.getTheme());
      var labelColorIdx = {};
      var nextColorIdx = 0;
      var visible = [];

      for (var i = 0; i < data.markers.length; i++) {
        var m = data.markers[i];
        var uid = markerUid(m);
        if (hiddenIds.has(uid)) continue;
        var isRenamed = Boolean(renames[uid]);
        var dispLabel = isRenamed ? renames[uid] : m.label;
        var shortText = m.short_text;
        var abbrev = m.abbrev;
        if (isRenamed) {
          // Keep edited marker text verbatim in the hypnogram and bypass abbreviation generation.
          shortText = dispLabel;
          abbrev = dispLabel;
        }
        var themedColor;
        if (m.is_awake) {
          themedColor = th.awakeColor;
        } else {
          var lowLbl = String(m.label || "").toLowerCase();
          if (labelColorIdx[m.label] === undefined) {
            if (lowLbl.indexOf("start") === 0 || lowLbl.indexOf("stim") >= 0) {
              labelColorIdx[m.label] = 0;
            } else if (lowLbl.indexOf("stop") === 0 || lowLbl.indexOf("end") === 0) {
              labelColorIdx[m.label] = 1;
            } else {
              labelColorIdx[m.label] = nextColorIdx++;
            }
          }
          themedColor = th.eventPalette[labelColorIdx[m.label] % th.eventPalette.length];
        }
        visible.push({
          uid: uid,
          origLabel: m.label,
          dispLabel: dispLabel,
          short_text: shortText,
          abbrev: abbrev,
          isRenamed: isRenamed,
          color: themedColor,
          is_awake: m.is_awake,
          row: m.row,
          occurrence: m.occurrence,
          time_hr: m.time_hr,
          snapped: Boolean(m.snapped),
          snap_sec: m.snap_sec
        });
      }
      return visible;
    }

    function getExportLegend() {
      var vis = getDisplayMarkers();
      var seen = {};
      var out = [];
      for (var i = 0; i < vis.length; i++) {
        var vm = vis[i];
        var key = vm.dispLabel + "|" + (vm.is_awake ? "1" : "0");
        if (seen[key]) continue;
        seen[key] = true;
        var lbl = vm.isRenamed
          ? vm.dispLabel
          : (vm.is_awake
              ? ("[" + vm.abbrev + "] " + vm.dispLabel + " (Awakening)")
              : ("[" + vm.abbrev + "] " + vm.dispLabel));
        out.push({ label: lbl, color: vm.color });
      }
      return out;
    }

    function renderLegend() {
      if (!legendEl) return;
      legendEl.innerHTML = "";
      var items = getExportLegend();
      items.forEach(function (item) {
        var sp = document.createElement("span");
        sp.className = "plot-legend-item";
        var sw = document.createElement("span");
        sw.className = "plot-legend-swatch";
        sw.style.background = item.color;
        var tx = document.createElement("span");
        tx.textContent = item.label;
        sp.appendChild(sw);
        sp.appendChild(tx);
        legendEl.appendChild(sp);
      });
    }

    function getFullSpan() {
      return data ? Math.max(0.1, Number(data.duration_hr) || 1) : 1;
    }

    function clampView(a, b) {
      var full = getFullSpan();
      var minSpan = Math.min(full, 0.25);
      var span = b - a;
      if (!isFinite(span) || span <= 0) span = full;
      if (span < minSpan) span = minSpan;
      if (span > full) span = full;
      if (a < 0) { a = 0; b = span; }
      if (b > full) { b = full; a = full - span; }
      return [Math.max(0, a), Math.min(full, b)];
    }

    // Hold ART/UNS on the nearest adjacent scored stage level to preserve staircase continuity.
    function resolveArtY(stages, idx) {
      for (var i = idx - 1; i >= 0; i--) {
        if (stages[i] in STAGE_Y) return STAGE_Y[stages[i]];
      }
      for (var j = idx + 1; j < stages.length; j++) {
        if (stages[j] in STAGE_Y) return STAGE_Y[stages[j]];
      }
      return 4;
    }

    function hideMarkerActionsSoon() {
      clearTimeout(hideActionsTimer);
      hideActionsTimer = setTimeout(function () {
        if (!overActions && actionsEl) {
          actionsEl.classList.add("hidden");
        }
      }, 150);
    }

    function showRenamePopover(tag) {
      C.openMarkerRenamePopover({
        canvas: canvas,
        popoverEl: popoverEl,
        actionsEl: actionsEl,
        box: tag,
        idPrefix: "_hyp_ren",
        onCommit: function (newVal, applyAll) {
          if (applyAll && data && data.markers) {
            data.markers.forEach(function (mk) {
              if (mk.label === tag.origLabel) renames[markerUid(mk)] = newVal;
            });
          } else {
            renames[tag.uid] = newVal;
          }
          renderLegend();
          if (onVisualChange) onVisualChange();
          scheduleDraw();
        }
      });
    }

    function showMarkerActions(tag) {
      if (!actionsEl || !tag) return;
      clearTimeout(hideActionsTimer);
      actionsEl.style.left = Math.round(tag.cx) + "px";
      actionsEl.style.top = Math.max(24, Math.round(tag.y0 - 2)) + "px";
      actionsEl.innerHTML =
        "<button type='button' class='marker-hover-btn' title='Rename \"" + tag.dispLabel.replace(/"/g, "&quot;") + "\"'>✎</button>" +
        "<button type='button' class='marker-hover-btn is-remove' title='Hide this marker'>×</button>";
      actionsEl.classList.remove("hidden");

      var btns = actionsEl.querySelectorAll("button");
      btns[0].onclick = function (e) {
        e.stopPropagation();
        showRenamePopover(tag);
      };
      btns[1].onclick = function (e) {
        e.stopPropagation();
        hiddenIds.add(tag.uid);
        actionsEl.classList.add("hidden");
        renderLegend();
        if (onVisualChange) onVisualChange();
        scheduleDraw();
      };
    }

    if (actionsEl) {
      actionsEl.addEventListener("mouseenter", function () {
        overActions = true;
        clearTimeout(hideActionsTimer);
      });
      actionsEl.addEventListener("mouseleave", function () {
        overActions = false;
        hideMarkerActionsSoon();
      });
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

      tagBoxes = [];
      if (!data || !data.stages || !data.stages.length) return;

      var visMarkers = getDisplayMarkers();
      // Keep pre-awakening red window spans hidden when their corresponding awakening marker is hidden
      var hiddenAwakeOccurrences = new Set();
      if (data.markers) {
        data.markers.forEach(function (m) {
          if (m.is_awake && hiddenIds.has(markerUid(m))) {
            hiddenAwakeOccurrences.add(m.occurrence);
          }
        });
      }

      var hasClock = typeof data.start_time_sec === "number" && isFinite(data.start_time_sec);
      var nRows = Math.min(4, Math.max(1, Number(data.n_marker_rows) || 1));
      var padL = HYP_PAD.L;
      var padR = HYP_PAD.R;
      var padT = 26 + nRows * 14;
      var padB = hasClock ? 54 : 34;
      var plotW = Math.max(60, W - padL - padR);
      var plotH = Math.max(60, H - padT - padB);
      var yMin = -0.4, yMax = 4.4;
      var xSpan = Math.max(1e-6, view.x1 - view.x0);
      var toX = function (hr) { return padL + ((hr - view.x0) / xSpan) * plotW; };
      var toY = function (yv) { return padT + plotH - ((yv - yMin) / (yMax - yMin)) * plotH; };

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      // Pre-awakening shaded windows (skip hidden awakenings)
      var wins = data.windows || [];
      if (wins.length) {
        ctx.fillStyle = th.awakeShade;
        for (var wi = 0; wi < wins.length; wi++) {
          if (hiddenAwakeOccurrences.has(wins[wi].awakening)) continue;
          var wx0 = wins[wi].t0_hr, wx1 = wins[wi].t1_hr;
          if (wx1 < view.x0 || wx0 > view.x1) continue;
          var px0 = toX(wx0), px1 = toX(wx1);
          ctx.fillRect(px0, padT, Math.max(1.5, px1 - px0), plotH);
        }
      }

      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (var yi = 0; yi < Y_LABELS.length; yi++) {
        var gy = snapHalf(toY(Y_LABELS[yi].y));
        ctx.moveTo(padL, gy);
        ctx.lineTo(padL + plotW, gy);
      }
      ctx.stroke();

      // Stage staircase
      var stages = data.stages;
      var epHr = (Number(data.epoch_sec) || 30) / 3600.0;
      var iStart = Math.max(0, Math.floor(view.x0 / epHr) - 1);
      var iEnd = Math.min(stages.length - 1, Math.ceil(view.x1 / epHr) + 1);

      ctx.strokeStyle = th.stageLine;
      ctx.lineWidth = 1.85;
      ctx.beginPath();
      var prevY = null;
      for (var idx = iStart; idx <= iEnd; idx++) {
        var st = stages[idx];
        var yVal = (st in STAGE_Y) ? STAGE_Y[st] : resolveArtY(stages, idx);
        var x0 = toX(idx * epHr);
        var x1 = toX((idx + 1) * epHr);
        var py = toY(yVal);
        if (prevY === null) {
          ctx.moveTo(x0, py);
        } else {
          ctx.lineTo(x0, prevY);
          ctx.lineTo(x0, py);
        }
        ctx.lineTo(x1, py);
        prevY = py;
      }
      ctx.stroke();

      ctx.lineWidth = 2.4;
      for (var idx2 = iStart; idx2 <= iEnd; idx2++) {
        if (stages[idx2] !== "ART") continue;
        var y2 = resolveArtY(stages, idx2);
        var sx0 = toX(idx2 * epHr);
        var sx1 = toX((idx2 + 1) * epHr);
        ctx.strokeStyle = th.art;
        ctx.beginPath();
        ctx.moveTo(sx0, toY(y2));
        ctx.lineTo(Math.max(sx0 + 2, sx1), toY(y2));
        ctx.stroke();
      }

      // Visible marker guides
      for (var mi = 0; mi < visMarkers.length; mi++) {
        var mk = visMarkers[mi];
        if (mk.time_hr < view.x0 || mk.time_hr > view.x1) continue;
        var mx = toX(mk.time_hr);
        ctx.save();
        ctx.strokeStyle = mk.color;
        ctx.globalAlpha = mk.is_awake ? 0.52 : 0.48;
        ctx.lineWidth = mk.is_awake ? 1.5 : 1.25;
        ctx.setLineDash(mk.is_awake ? [5, 4] : [6, 3, 2, 3]);
        ctx.beginPath();
        ctx.moveTo(mx, padT);
        ctx.lineTo(mx, padT + plotH);
        ctx.stroke();
        ctx.restore();
      }

      ctx.restore();

      // Staggered marker tags above plot area with collision-avoidance bump so close tags never collide
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      var placedByRow = {};
      for (var mj = 0; mj < visMarkers.length; mj++) {
        var mk2 = visMarkers[mj];
        if (mk2.time_hr < view.x0 || mk2.time_hr > view.x1) continue;
        var tx = toX(mk2.time_hr);
        var rowKey = mk2.row % 4;
        var ty = padT - 4 - rowKey * 14;
        var txt = mk2.short_text || mk2.abbrev || "";
        var tw = ctx.measureText(txt).width + 6;

        // Bump vertically if overlapping an earlier tag on the same row
        var prevBoxes = placedByRow[rowKey] || [];
        var bump = 0;
        for (var pb = 0; pb < prevBoxes.length; pb++) {
          var box = prevBoxes[pb];
          if (Math.abs(tx - box.cx) < (tw + box.w) * 0.52 && Math.abs((ty - bump) - box.y1) < 13) {
            bump += 13;
          }
        }
        ty = Math.max(13, ty - bump);
        prevBoxes.push({ cx: tx, w: tw, y1: ty });
        placedByRow[rowKey] = prevBoxes;

        var boxX0 = tx - tw / 2;
        var boxY0 = ty - 13;
        ctx.fillStyle = th.badgeBg;
        ctx.fillRect(boxX0, boxY0, tw, 13);
        ctx.fillStyle = mk2.color;
        ctx.fillText(txt, tx, ty);

        tagBoxes.push({
          uid: mk2.uid,
          origLabel: mk2.origLabel,
          dispLabel: mk2.dispLabel,
          cx: tx,
          x0: boxX0 - 2,
          x1: boxX0 + tw + 2,
          y0: boxY0 - 2,
          y1: ty + 2
        });
      }

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      ctx.fillStyle = th.fg;
      ctx.font = "700 11px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var yk = 0; yk < Y_LABELS.length; yk++) {
        ctx.fillText(Y_LABELS[yk].label, padL - 7, toY(Y_LABELS[yk].y));
      }

      // Primary X-axis (Elapsed Hours)
      var stepHr = niceStep(xSpan, Math.max(4, Math.floor(plotW / 95)));
      var firstTick = Math.ceil(view.x0 / stepHr) * stepHr;
      ctx.font = "500 11px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var tk = firstTick; tk <= view.x1 + 1e-6; tk += stepHr) {
        var px = snapHalf(toX(tk));
        ctx.strokeStyle = th.frame;
        ctx.beginPath();
        ctx.moveTo(px, padT + plotH);
        ctx.lineTo(px, padT + plotH + 4);
        ctx.stroke();

        ctx.fillStyle = th.muted;
        var lbl = stepHr < 1 ? tk.toFixed(2).replace(/\.?0+$/, "") + "h" : tk.toFixed(1).replace(/\.0$/, "") + "h";
        ctx.fillText(lbl, px, padT + plotH + 6);

        if (hasClock) {
          var clockSec = data.start_time_sec + tk * 3600.0;
          ctx.fillStyle = th.fg;
          ctx.fillText(fmtClockHm(clockSec), px, padT + plotH + 22);
        }
      }

      ctx.fillStyle = th.muted;
      ctx.font = "600 11px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        hasClock ? "Elapsed Time (Hours)  /  Clock Time (24h)" : "Time from Recording Start (Hours)",
        padL + plotW / 2,
        H - 14
      );

      if (hoverX !== null && hoverX >= padL && hoverX <= padL + plotW) {
        ctx.save();
        ctx.strokeStyle = th.muted;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(snapHalf(hoverX), padT);
        ctx.lineTo(snapHalf(hoverX), padT + plotH);
        ctx.stroke();
        ctx.restore();
      }
    }

    canvas.addEventListener("wheel", function (e) {
      if (!data) return;
      e.preventDefault();
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var padL = HYP_PAD.L, padR = HYP_PAD.R;
      var plotW = Math.max(60, rect.width - padL - padR);
      var frac = Math.max(0, Math.min(1, (cx - padL) / plotW));
      var xAt = view.x0 + frac * (view.x1 - view.x0);
      var dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16;
      var zoomFactor = dy > 0 ? 1.18 : 0.84;
      var newSpan = (view.x1 - view.x0) * zoomFactor;
      var next = clampView(xAt - frac * newSpan, xAt + (1 - frac) * newSpan);
      view.x0 = next[0];
      view.x1 = next[1];
      if (actionsEl) actionsEl.classList.add("hidden");
      scheduleDraw();
    }, { passive: false });

    canvas.addEventListener("mousedown", function (e) {
      if (!data) return;
      dragging = true;
      dragStartX = e.clientX;
      dragStartX0 = view.x0;
      dragStartX1 = view.x1;
      canvas.style.cursor = "grabbing";
      if (actionsEl) actionsEl.classList.add("hidden");
    });

    window.addEventListener("mousemove", function (e) {
      if (!dragging || !data) return;
      var rect = canvas.getBoundingClientRect();
      var plotW = Math.max(60, rect.width - HYP_PAD.L - HYP_PAD.R);
      var dxHr = ((e.clientX - dragStartX) / plotW) * (dragStartX1 - dragStartX0);
      var next = clampView(dragStartX0 - dxHr, dragStartX1 - dxHr);
      view.x0 = next[0];
      view.x1 = next[1];
      scheduleDraw();
    });

    window.addEventListener("mouseup", function () {
      if (dragging) {
        dragging = false;
        canvas.style.cursor = "grab";
      }
    });

    canvas.addEventListener("dblclick", function () {
      if (!data) return;
      view = { x0: 0, x1: getFullSpan() };
      scheduleDraw();
    });

    canvas.addEventListener("mousemove", function (e) {
      if (!data || dragging) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;

      // Check marker tag boxes first
      var hitTag = null;
      for (var ti = tagBoxes.length - 1; ti >= 0; ti--) {
        var b = tagBoxes[ti];
        if (cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1) {
          hitTag = b;
          break;
        }
      }
      if (hitTag) {
        canvas.style.cursor = "pointer";
        showMarkerActions(hitTag);
        hideTip(tooltipEl);
        return;
      } else {
        canvas.style.cursor = "grab";
        hideMarkerActionsSoon();
      }

      var padL = HYP_PAD.L, padR = HYP_PAD.R;
      var plotW = Math.max(60, rect.width - padL - padR);
      if (cx < padL || cx > padL + plotW) {
        hoverX = null;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      hoverX = cx;
      var hr = view.x0 + ((cx - padL) / plotW) * (view.x1 - view.x0);
      var epHr = (Number(data.epoch_sec) || 30) / 3600.0;
      var epIdx = Math.max(0, Math.min(data.stages.length - 1, Math.floor(hr / epHr)));
      var st = data.stages[epIdx] || "UNS";
      var html = "<strong>Epoch #" + (epIdx + 1) + "</strong> · Stage <strong>" + escHtml(st) + "</strong><br/>" +
                 "Elapsed: " + hr.toFixed(2) + " h";
      if (typeof data.start_time_sec === "number" && isFinite(data.start_time_sec)) {
        html += "<br/>Clock: " + fmtClockHms(data.start_time_sec + hr * 3600.0);
      }
      var vis = getDisplayMarkers();
      var nearMk = vis.find(function (m) {
        return Math.abs(m.time_hr - hr) * plotW / Math.max(1e-6, view.x1 - view.x0) < 8;
      });
      if (nearMk) {
        var mkTipTxt = (nearMk.short_text && nearMk.short_text !== nearMk.dispLabel)
          ? (nearMk.short_text + ": " + nearMk.dispLabel)
          : nearMk.dispLabel;
        html += "<br/><span style='color:" + nearMk.color + ";font-weight:700;'>" +
                escHtml(mkTipTxt) + "</span>";
        if (nearMk.snapped) {
          var shTxt = (nearMk.snap_sec >= 0 ? "+" : "") + Number(nearMk.snap_sec).toFixed(1) + "s";
          html += "<br/>Aligned to W onset (" + escHtml(shTxt) + ")";
        }
      }
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverX = null;
      hideTip(tooltipEl);
      hideMarkerActionsSoon();
      scheduleDraw();
    });

    canvas.style.cursor = "grab";

    return {
      setData: function (newData) {
        var prevRec = data && data.recording;
        var nextRec = newData && newData.recording;
        if (prevRec !== nextRec) {
          hiddenIds.clear();
          renames = {};
          if (popoverEl) popoverEl.classList.add("hidden");
        }
        data = newData;
        view = { x0: 0, x1: getFullSpan() };
        renderLegend();
        if (onVisualChange) onVisualChange();
        scheduleDraw();
      },
      resetZoom: function () {
        view = { x0: 0, x1: getFullSpan() };
        scheduleDraw();
      },
      resetVisuals: function () {
        hiddenIds.clear();
        renames = {};
        if (popoverEl) popoverEl.classList.add("hidden");
        if (actionsEl) actionsEl.classList.add("hidden");
        renderLegend();
        if (onVisualChange) onVisualChange();
        scheduleDraw();
      },
      hasVisualEdits: function () {
        return hiddenIds.size > 0 || Object.keys(renames).length > 0;
      },
      getExportLegend: getExportLegend,
      getDisplayMarkers: getDisplayMarkers,
      setTheme: function (t) {
        rt.setTheme(t);
        renderLegend();
      }
    };
  }

  /**
   * Create a Power Spectral Density chart (dB re 1 µV²/Hz vs Hz) supporting both
   * single-recording mean/median ± 1 SD curves (with optional 1/f aperiodic fit
   * and collision-resolved periodic peaks) and multi-condition curves.
   */
  function createPsdChart(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var PSD_PAD = { L: 58, R: 16 };
    var curve = null;
    var multiCurves = null;
    var multiOpts = {};
    var bands = [];
    var showBands = true;
    var yBoundsOverride = null;
    var aggLabel = "Mean";
    var aperiodicOverlay = null;
    var showAperiodic = true;
    var hoverIdx = -1;

    var MULTI_PAL = {
      light: ["#0072B2", "#D55E00", "#009E73", "#334155", "#CC79A7", "#E69F00"],
      night: ["#6ea4de", "#f08c4b", "#68b08c", "#a3b0c2", "#d88cb6", "#f5b841"],
      dark: ["#6a8eb3", "#d47942", "#558f6e", "#848b96", "#b8769b", "#d9a038"]
    };

    var BAND_FILLS = [
      "rgba(74, 111, 148, 0.09)",
      "rgba(90, 154, 116, 0.09)",
      "rgba(13, 148, 136, 0.08)",
      "rgba(100, 116, 139, 0.09)",
      "rgba(196, 107, 112, 0.09)",
      "rgba(43, 120, 197, 0.08)"
    ];

    function computeYBounds(c) {
      if (!c || !c.mean_db || !c.mean_db.length) return [-40, 40];
      var yMin = Infinity, yMax = -Infinity;
      for (var i = 0; i < c.mean_db.length; i++) {
        var m = c.mean_db[i];
        var s = c.std_db ? (c.std_db[i] || 0) : (c.err_db ? (c.err_db[i] || 0) : 0);
        if (m == null || !isFinite(m)) continue;
        if (m - s < yMin) yMin = m - s;
        if (m + s > yMax) yMax = m + s;
      }
      if (!isFinite(yMin) || !isFinite(yMax)) return [-40, 40];
      var pad = Math.max(2, (yMax - yMin) * 0.10);
      return [yMin - pad * 0.8, yMax + pad * 1.8];
    }

    function computeMultiYBounds(list) {
      var yMin = Infinity, yMax = -Infinity;
      (list || []).forEach(function (c) {
        var ms = c.mean_db || [];
        var es = c.err_db || c.std_db || [];
        for (var i = 0; i < ms.length; i++) {
          var m = ms[i];
          var e = es[i] || 0;
          if (m == null || !isFinite(m)) continue;
          if (m - e < yMin) yMin = m - e;
          if (m + e > yMax) yMax = m + e;
        }
      });
      if (!isFinite(yMin) || !isFinite(yMax)) return [-40, 40];
      var dr = Math.max(4, yMax - yMin);
      return [yMin - 0.08 * dr, yMax + 0.24 * dr];
    }

    function drawBandLabels(ctx, th, fMin, fMax, padL, padT, plotW, plotH, toX) {
      if (!showBands || !bands || !bands.length) return;
      ctx.font = "600 9.8px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      var tierBoxes = [[], [], []];
      for (var bi = 0; bi < bands.length; bi++) {
        var bLo = Math.max(fMin, bands[bi][0]);
        var bHi = Math.min(fMax, bands[bi][1]);
        if (bHi <= bLo) continue;
        var bx0 = toX(bLo), bx1 = toX(bHi);
        ctx.fillStyle = BAND_FILLS[bi % BAND_FILLS.length];
        ctx.fillRect(bx0, padT, bx1 - bx0, plotH);

        var lbl = formatBandTitle(bands[bi][2]);
        if ((bHi - bLo) <= 3.0 || lbl.toLowerCase().indexOf("spindle") >= 0) {
          var low = lbl.toLowerCase();
          if (low.indexOf("slow") >= 0 && low.indexOf("spindle") >= 0) lbl = "S-Sp";
          else if (low.indexOf("fast") >= 0 && low.indexOf("spindle") >= 0) lbl = "F-Sp";
          else if (low.indexOf("spindle") >= 0) lbl = "Sp";
        }
        var cxB = (bx0 + bx1) * 0.5;
        var tw = ctx.measureText(lbl).width + 6;
        var x0B = cxB - tw * 0.5, x1B = cxB + tw * 0.5;
        var chosenTier = -1;
        for (var t = 0; t < tierBoxes.length; t++) {
          var hit = tierBoxes[t].some(function (r) { return !(x1B + 2 < r[0] || x0B - 2 > r[1]); });
          if (!hit) { chosenTier = t; break; }
        }
        if (chosenTier >= 0) {
          tierBoxes[chosenTier].push([x0B, x1B]);
          var ty = padT + 4 + chosenTier * 13;
          ctx.fillStyle = th.badgeBg;
          ctx.fillRect(x0B, ty, tw, 12);
          ctx.fillStyle = th.muted;
          ctx.fillText(lbl, cxB, ty + 1);
        }
      }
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

      var isMulti = Boolean(multiCurves && multiCurves.length);
      if (!isMulti && (!curve || !curve.freqs || !curve.freqs.length)) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 13px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No PSD data available", W / 2, H / 2);
        return;
      }

      var padL = PSD_PAD.L, padR = PSD_PAD.R, padB = 38;
      var plotW = Math.max(50, W - padL - padR);
      var pal = MULTI_PAL[rt.getTheme()] || MULTI_PAL.light;

      // Top legend layout for multi-curve mode
      var legEntries = [];
      var legRows = 0;
      if (isMulti) {
        ctx.font = "700 10.5px sans-serif";
        var lxCur = padL;
        for (var ci0 = 0; ci0 < multiCurves.length; ci0++) {
          var lbl0 = String(multiCurves[ci0].label || ("Condition " + (ci0 + 1)));
          var iw = 24 + ctx.measureText(lbl0).width;
          if (legEntries.length > 0 && lxCur + iw > padL + plotW) {
            legRows += 1;
            lxCur = padL;
          }
          legEntries.push({ lbl: lbl0, col: pal[ci0 % pal.length], x: lxCur, row: legRows });
          lxCur += iw;
        }
      }
      var padT = isMulti ? (22 + legRows * 14) : 18;
      var plotH = Math.max(50, H - padT - padB);
      var freqs = isMulti ? multiCurves[0].freqs : curve.freqs;
      var fMin = freqs[0], fMax = freqs[freqs.length - 1];
      if (fMax <= fMin) fMax = fMin + 1;

      var yb = yBoundsOverride || (isMulti ? computeMultiYBounds(multiCurves) : computeYBounds(curve));
      var yMin = yb[0], yMax = yb[1];
      if (yMax <= yMin) yMax = yMin + 1;

      var toX = function (f) { return padL + ((f - fMin) / (fMax - fMin)) * plotW; };
      var toY = function (v) { return padT + plotH - ((v - yMin) / (yMax - yMin)) * plotH; };

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      drawBandLabels(ctx, th, fMin, fMax, padL, padT, plotW, plotH, toX);

      var xStep = niceStep(fMax - fMin, 7);
      var yStep = niceStep(yMax - yMin, 6);
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (var fx = Math.ceil(fMin / xStep) * xStep; fx <= fMax + 1e-6; fx += xStep) {
        var gx = snapHalf(toX(fx));
        ctx.moveTo(gx, padT);
        ctx.lineTo(gx, padT + plotH);
      }
      for (var fy = Math.ceil(yMin / yStep) * yStep; fy <= yMax + 1e-6; fy += yStep) {
        var gy = snapHalf(toY(fy));
        ctx.moveTo(padL, gy);
        ctx.lineTo(padL + plotW, gy);
      }
      ctx.stroke();

      if (isMulti) {
        for (var mci = 0; mci < multiCurves.length; mci++) {
          var mc = multiCurves[mci];
          var mFr = mc.freqs || freqs;
          var mMn = mc.mean_db || [];
          var mEr = mc.err_db || mc.std_db || [];
          var mCol = pal[mci % pal.length];

          if (mEr.length === mFr.length) {
            ctx.fillStyle = hexToRgba(mCol, 0.16);
            var mr0 = 0;
            while (mr0 < mFr.length) {
              if (mMn[mr0] == null || !isFinite(mMn[mr0])) { mr0++; continue; }
              var mr1 = mr0;
              while (mr1 + 1 < mFr.length && mMn[mr1 + 1] != null && isFinite(mMn[mr1 + 1])) mr1++;
              if (mr1 > mr0) {
                ctx.beginPath();
                for (var r1 = mr0; r1 <= mr1; r1++) {
                  var meUp = (mEr[r1] != null && isFinite(mEr[r1])) ? mEr[r1] : 0;
                  var rx1 = toX(mFr[r1]), ry1 = toY(mMn[r1] + meUp);
                  if (r1 === mr0) ctx.moveTo(rx1, ry1); else ctx.lineTo(rx1, ry1);
                }
                for (var r2 = mr1; r2 >= mr0; r2--) {
                  var meDn = (mEr[r2] != null && isFinite(mEr[r2])) ? mEr[r2] : 0;
                  ctx.lineTo(toX(mFr[r2]), toY(mMn[r2] - meDn));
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
          for (var mi2 = 0; mi2 < mFr.length; mi2++) {
            if (mMn[mi2] == null || !isFinite(mMn[mi2])) { penM = false; continue; }
            var mx2 = toX(mFr[mi2]), my2 = toY(mMn[mi2]);
            if (!penM) { ctx.moveTo(mx2, my2); penM = true; }
            else ctx.lineTo(mx2, my2);
          }
          ctx.stroke();
        }
      } else {
        // ±1 SD dispersion band (split at null gaps)
        var meanDb = curve.mean_db;
        var stdDb = curve.std_db || [];
        if (stdDb.length === freqs.length) {
          ctx.fillStyle = th.psdFill;
          var s0 = 0;
          while (s0 < freqs.length) {
            if (meanDb[s0] == null || !isFinite(meanDb[s0])) { s0++; continue; }
            var s1 = s0;
            while (s1 + 1 < freqs.length && meanDb[s1 + 1] != null && isFinite(meanDb[s1 + 1])) s1++;
            if (s1 > s0) {
              ctx.beginPath();
              for (var i = s0; i <= s1; i++) {
                var eS1 = (stdDb[i] != null && isFinite(stdDb[i])) ? stdDb[i] : 0;
                var px = toX(freqs[i]);
                var py = toY(meanDb[i] + eS1);
                if (i === s0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
              }
              for (var j = s1; j >= s0; j--) {
                var eS2 = (stdDb[j] != null && isFinite(stdDb[j])) ? stdDb[j] : 0;
                ctx.lineTo(toX(freqs[j]), toY(meanDb[j] - eS2));
              }
              ctx.closePath();
              ctx.fill();
            }
            s0 = s1 + 1;
          }
        }

        // Mean / Median PSD curve
        ctx.strokeStyle = th.psdLine;
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        var penS = false;
        for (var k = 0; k < freqs.length; k++) {
          if (meanDb[k] == null || !isFinite(meanDb[k])) { penS = false; continue; }
          var lx = toX(freqs[k]);
          var ly = toY(meanDb[k]);
          if (!penS) { ctx.moveTo(lx, ly); penS = true; }
          else ctx.lineTo(lx, ly);
        }
        ctx.stroke();
      }

      // Optional Aperiodic (1/f) fit & periodic peaks overlay
      if (!isMulti && showAperiodic && aperiodicOverlay && aperiodicOverlay.freqs && aperiodicOverlay.freqs.length) {
        var apF = aperiodicOverlay.freqs;
        var apDb = aperiodicOverlay.aperiodic_db || [];
        var fullDb = aperiodicOverlay.full_fit_db || [];

        if (fullDb.length === apF.length) {
          ctx.save();
          ctx.strokeStyle = th.sage;
          ctx.globalAlpha = 0.72;
          ctx.lineWidth = 1.45;
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          for (var fi = 0; fi < apF.length; fi++) {
            var fxFull = toX(apF[fi]), fyFull = toY(fullDb[fi]);
            if (fi === 0) ctx.moveTo(fxFull, fyFull);
            else ctx.lineTo(fxFull, fyFull);
          }
          ctx.stroke();
          ctx.restore();
        }

        if (apDb.length === apF.length) {
          ctx.save();
          ctx.strokeStyle = th.steel;
          ctx.lineWidth = 1.85;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          for (var ai = 0; ai < apF.length; ai++) {
            var fxAp = toX(apF[ai]), fyAp = toY(apDb[ai]);
            if (ai === 0) ctx.moveTo(fxAp, fyAp);
            else ctx.lineTo(fxAp, fyAp);
          }
          ctx.stroke();
          ctx.restore();
        }

        // Compact legend badge in top-right of plot; seed placedPeakBoxes first so peak tags avoid it
        var legTxt = "1/f slope: " + Number(aperiodicOverlay.exponent).toFixed(2) + " · R²=" + Number(aperiodicOverlay.r_squared).toFixed(2);
        ctx.font = "700 10px sans-serif";
        var lTw = ctx.measureText(legTxt).width + 14;
        var lBx = padL + plotW - lTw - 8;
        var lBy = padT + 8;

        var placedPeakBoxes = [{ x0: lBx - 4, y0: lBy - 2, x1: lBx + lTw + 4, y1: lBy + 22 }];
        var peakPts = [];
        var pks = aperiodicOverlay.peaks || [];
        for (var pi = 0; pi < pks.length; pi++) {
          var pk = pks[pi];
          var bestPi = 0, bestPd = Infinity;
          for (var qi = 0; qi < freqs.length; qi++) {
            var dP = Math.abs(freqs[qi] - pk.cf_hz);
            if (dP < bestPd) { bestPd = dP; bestPi = qi; }
          }
          var pxPk = toX(pk.cf_hz);
          var pyPk = toY(meanDb[bestPi]);
          ctx.fillStyle = th.sage;
          ctx.beginPath();
          ctx.arc(pxPk, pyPk, 3.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = th.bg;
          ctx.lineWidth = 1.2;
          ctx.stroke();
          peakPts.push({ pk: pk, px: pxPk, py: pyPk });
        }

        // Sort peaks left-to-right and resolve label collisions cleanly
        peakPts.sort(function (a, b) { return a.px - b.px; });
        var pkOffsets = [
          [0, -8], [0, -22], [18, -11], [-18, -11],
          [0, -36], [0, 17], [24, -24], [-24, -24],
          [34, -8], [-34, -8], [0, 29], [28, 15], [-28, 15]
        ];
        ctx.font = "700 9.8px sans-serif";
        for (var pki = 0; pki < peakPts.length; pki++) {
          var item = peakPts[pki];
          var pkLbl = item.pk.cf_hz.toFixed(1) + "Hz";
          var pkTw = ctx.measureText(pkLbl).width + 6;
          var pkTh = 13;
          var chosenBox = null;
          for (var oi = 0; oi < pkOffsets.length; oi++) {
            var off = pkOffsets[oi];
            var candCx = Math.max(padL + pkTw / 2 + 2, Math.min(padL + plotW - pkTw / 2 - 2, item.px + off[0]));
            var candBotY = Math.max(padT + pkTh + 2, Math.min(padT + plotH - 3, item.py + off[1]));
            var candRect = {
              x0: candCx - pkTw / 2,
              y0: candBotY - pkTh,
              x1: candCx + pkTw / 2,
              y1: candBotY
            };
            var overlaps = false;
            for (var bi2 = 0; bi2 < placedPeakBoxes.length; bi2++) {
              var pb = placedPeakBoxes[bi2];
              if (!(candRect.x1 + 3 < pb.x0 || candRect.x0 - 3 > pb.x1 || candRect.y1 + 2 < pb.y0 || candRect.y0 - 2 > pb.y1)) {
                overlaps = true;
                break;
              }
            }
            if (!overlaps) {
              chosenBox = { cx: candCx, botY: candBotY, rect: candRect };
              break;
            }
          }
          if (!chosenBox) {
            var fbCx = Math.max(padL + pkTw / 2 + 2, Math.min(padL + plotW - pkTw / 2 - 2, item.px));
            var fbY = Math.max(padT + pkTh + 2, item.py - 8 - (pki % 3) * 14);
            chosenBox = { cx: fbCx, botY: fbY, rect: { x0: fbCx - pkTw / 2, y0: fbY - pkTh, x1: fbCx + pkTw / 2, y1: fbY } };
          }
          placedPeakBoxes.push(chosenBox.rect);

          var midBoxY = chosenBox.botY - pkTh * 0.5;
          if (Math.hypot(chosenBox.cx - item.px, midBoxY - item.py) > 13) {
            ctx.save();
            ctx.strokeStyle = th.sage;
            ctx.globalAlpha = 0.55;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(item.px, item.py);
            ctx.lineTo(chosenBox.cx, chosenBox.botY > item.py ? chosenBox.rect.y0 : chosenBox.botY);
            ctx.stroke();
            ctx.restore();
          }

          ctx.fillStyle = th.badgeBg;
          ctx.fillRect(chosenBox.rect.x0, chosenBox.rect.y0, pkTw, pkTh);
          ctx.fillStyle = th.sage;
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          ctx.fillText(pkLbl, chosenBox.cx, chosenBox.botY - 1);
        }

        ctx.fillStyle = th.badgeBg;
        ctx.strokeStyle = th.steel;
        ctx.lineWidth = 1;
        ctx.fillRect(lBx, lBy, lTw, 20);
        ctx.strokeRect(lBx, lBy, lTw, 20);
        ctx.fillStyle = th.steel;
        ctx.font = "700 10px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(legTxt, lBx + lTw / 2, lBy + 10);
      }

      if (hoverIdx >= 0 && hoverIdx < freqs.length) {
        var hx = toX(freqs[hoverIdx]);
        ctx.strokeStyle = th.muted;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(snapHalf(hx), padT);
        ctx.lineTo(snapHalf(hx), padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        if (isMulti) {
          for (var hci = 0; hci < multiCurves.length; hci++) {
            var hv = (multiCurves[hci].mean_db || [])[hoverIdx];
            if (hv != null && isFinite(hv)) {
              ctx.fillStyle = pal[hci % pal.length];
              ctx.beginPath();
              ctx.arc(hx, toY(hv), 4, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        } else {
          var hy = toY(curve.mean_db[hoverIdx]);
          ctx.fillStyle = th.psdLine;
          ctx.beginPath();
          ctx.arc(hx, hy, 4, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      ctx.restore();

      if (isMulti && legEntries.length) {
        ctx.font = "700 10.5px sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (var lgi = 0; lgi < legEntries.length; lgi++) {
          var le = legEntries[lgi];
          var lgy = 10 + le.row * 14;
          ctx.fillStyle = le.col;
          ctx.fillRect(le.x, lgy - 1.5, 12, 3);
          ctx.fillStyle = th.fg;
          ctx.fillText(le.lbl, le.x + 16, lgy);
        }
      }

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      ctx.fillStyle = th.muted;
      ctx.font = "500 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var fx2 = Math.ceil(fMin / xStep) * xStep; fx2 <= fMax + 1e-6; fx2 += xStep) {
        ctx.fillText(Number(fx2.toFixed(2)).toString(), toX(fx2), padT + plotH + 6);
      }

      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var fy2 = Math.ceil(yMin / yStep) * yStep; fy2 <= yMax + 1e-6; fy2 += yStep) {
        ctx.fillText(Number(fy2.toFixed(1)).toString(), padL - 7, toY(fy2));
      }

      ctx.fillStyle = th.fg;
      ctx.font = "600 11px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Frequency (Hz)", padL + plotW / 2, H - 12);

      ctx.save();
      ctx.translate(14, padT + plotH / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText("PSD (dB re 1 µV²/Hz)", 0, 0);
      ctx.restore();
    }

    canvas.addEventListener("mousemove", function (e) {
      var isMulti = Boolean(multiCurves && multiCurves.length);
      var freqs = isMulti ? (multiCurves[0].freqs || []) : ((curve && curve.freqs) || []);
      if (!freqs.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var padL = PSD_PAD.L, padR = PSD_PAD.R;
      var plotW = Math.max(50, rect.width - padL - padR);
      if (cx < padL || cx > padL + plotW) {
        hoverIdx = -1;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var fMin = freqs[0], fMax = freqs[freqs.length - 1];
      var fTarget = fMin + ((cx - padL) / plotW) * (fMax - fMin);
      var bestIdx = 0, bestDist = Infinity;
      for (var i = 0; i < freqs.length; i++) {
        var d = Math.abs(freqs[i] - fTarget);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      hoverIdx = bestIdx;
      var fVal = freqs[bestIdx];
      var matchedBands = (bands || []).filter(function (b) { return fVal >= b[0] && fVal <= b[1]; }).map(function (b) { return formatBandTitle(b[2]); });
      var html = "<strong>" + fVal.toFixed(2) + " Hz</strong>";
      if (isMulti) {
        var errLbl = multiOpts.err_label || "±SEM";
        multiCurves.forEach(function (mc) {
          var mv = (mc.mean_db || [])[bestIdx];
          var ev = (mc.err_db || mc.std_db || [])[bestIdx];
          html += "<br/>" + escHtml(mc.label || "Condition") + ": <strong>" + (mv != null && isFinite(mv) ? Number(mv).toFixed(2) + " dB" : "—") + "</strong>" +
            (ev != null && isFinite(ev) ? (" (" + escHtml(errLbl.replace("±", "± ")) + Number(ev).toFixed(2) + ")") : "");
        });
      } else {
        var mVal = curve.mean_db[bestIdx];
        var sVal = curve.std_db ? (curve.std_db[bestIdx] || 0) : 0;
        html += "<br/>" + escHtml(aggLabel || "Mean") + ": " + (mVal != null && isFinite(mVal) ? (mVal.toFixed(2) + " dB (±" + Number(sVal).toFixed(2) + ")") : "—");
        if (mVal != null && isFinite(mVal) && showAperiodic && aperiodicOverlay && aperiodicOverlay.freqs && aperiodicOverlay.freqs.length) {
          var apF = aperiodicOverlay.freqs;
          if (fVal >= apF[0] && fVal <= apF[apF.length - 1]) {
            var apIdx = 0, apDist = Infinity;
            for (var ai = 0; ai < apF.length; ai++) {
              var dA = Math.abs(apF[ai] - fVal);
              if (dA < apDist) { apDist = dA; apIdx = ai; }
            }
            var apVal = aperiodicOverlay.aperiodic_db[apIdx];
            var perVal = aperiodicOverlay.periodic_db ? aperiodicOverlay.periodic_db[apIdx] : (mVal - apVal);
            html += "<br/>1/f Baseline: " + apVal.toFixed(2) + " dB (Periodic: " + (perVal >= 0 ? "+" : "") + perVal.toFixed(2) + " dB)";
          }
        }
      }
      if (matchedBands.length) html += "<br/>Band: " + escHtml(matchedBands.join(", "));
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverIdx = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    return {
      setData: function (newCurve, optBands, optYBounds, optAggLabel) {
        multiCurves = null;
        multiOpts = {};
        curve = newCurve || null;
        bands = optBands || [];
        yBoundsOverride = optYBounds || null;
        aggLabel = optAggLabel || "Mean";
        hoverIdx = -1;
        scheduleDraw();
      },
      setMultiData: function (newCurves, optBands, opts) {
        curve = null;
        multiCurves = (newCurves && newCurves.length) ? newCurves : null;
        bands = optBands || [];
        multiOpts = opts || {};
        yBoundsOverride = null;
        hoverIdx = -1;
        scheduleDraw();
      },
      setShowBands: function (flag) {
        showBands = Boolean(flag);
        scheduleDraw();
      },
      setAperiodicOverlay: function (overlay, showFlag) {
        aperiodicOverlay = overlay || null;
        if (showFlag !== undefined) showAperiodic = Boolean(showFlag);
        scheduleDraw();
      },
      computeYBounds: function (c) { return computeYBounds(c); },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create a horizontal artifact-screening summary bar list displaying clean
   * epoch retention and per-criterion drop counts with triggering-electrode tooltips.
   */
  function createBarChart(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var items = [];
    var breakdown = {};
    var totalCount = 0;
    var hoverBar = -1;
    var rowBoxes = [];

    if (tooltipEl) {
      tooltipEl.classList.add("art-bar-tooltip");
      if (document.body && tooltipEl.parentElement !== document.body) {
        document.body.appendChild(tooltipEl);
      }
    }

    var BAR_COLORS = [
      { solid: "#5a9a74", fill: "rgba(90, 154, 116, 0.22)", border: "rgba(90, 154, 116, 0.54)" },
      { solid: "#c46b70", fill: "rgba(196, 107, 112, 0.22)", border: "rgba(196, 107, 112, 0.54)" },
      { solid: "#0d9488", fill: "rgba(13, 148, 136, 0.16)", border: "rgba(13, 148, 136, 0.45)" },
      { solid: "#4a6f94", fill: "rgba(74, 111, 148, 0.22)", border: "rgba(74, 111, 148, 0.54)" },
      { solid: "#7e8794", fill: "rgba(126, 135, 148, 0.22)", border: "rgba(126, 135, 148, 0.54)" }
    ];

    var SHORT_LABELS = {
      "Retained (Clean)": "Retained",
      "Min Amplitude (Flatline)": "Flatline",
      "Max Amplitude (PTP)": "Max PTP",
      "Voltage Step": "Voltage Step",
      "EMG Activity": "EMG Activity"
    };

    function escapeTip(str) {
      return String(str == null ? "" : str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    }

    /** Anchor the floating summary tooltip to the left of the hovered bar (or above/below on narrow viewports). */
    function positionBarTip(barBox, canvasRect, html) {
      if (!tooltipEl || !barBox || !canvasRect) return;
      tooltipEl.innerHTML = html;
      tooltipEl.style.display = "block";
      tooltipEl.style.left = "0px";
      tooltipEl.style.top = "0px";

      var tipRect = tooltipEl.getBoundingClientRect();
      var tw = Math.ceil(tipRect.width || tooltipEl.offsetWidth || 220);
      var th = Math.ceil(tipRect.height || tooltipEl.offsetHeight || 64);

      var barLeft = canvasRect.left + barBox.x0;
      var barRight = canvasRect.left + barBox.x1;
      var barTop = canvasRect.top + barBox.y0;
      var barBottom = canvasRect.top + barBox.y1;
      var barCenterX = (barLeft + barRight) / 2;
      var barCenterY = (barTop + barBottom) / 2;

      var gap = 12;
      var margin = 10;
      var vw = window.innerWidth || document.documentElement.clientWidth || 1200;
      var vh = window.innerHeight || document.documentElement.clientHeight || 800;

      var left;
      var top;
      if (barLeft - gap - tw >= margin) {
        left = barLeft - gap - tw;
        top = Math.max(margin, Math.min(Math.max(margin, vh - th - margin), barCenterY - th / 2));
      } else {
        var spaceAbove = barTop - gap - margin;
        var spaceBelow = vh - barBottom - gap - margin;
        if (spaceAbove >= th) {
          top = barTop - gap - th;
        } else if (spaceBelow >= th) {
          top = barBottom + gap;
        } else if (spaceAbove >= spaceBelow) {
          top = Math.max(margin, barTop - gap - th);
        } else {
          top = Math.min(Math.max(margin, vh - th - margin), barBottom + gap);
        }
        left = Math.max(margin, Math.min(Math.max(margin, vw - tw - margin), barCenterX - tw / 2));
      }

      tooltipEl.style.left = Math.round(left) + "px";
      tooltipEl.style.top = Math.round(top) + "px";
    }

    function clearHoverTip() {
      if (hoverBar >= 0) {
        hoverBar = -1;
        scheduleDraw();
      }
      hideTip(tooltipEl);
    }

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

      if (!items.length) return;
      var padX = 10, padTop = 8, padBottom = 8;
      var headH = 26;
      var nRows = items.length;
      var availH = Math.max(80, H - padTop - headH - padBottom);
      var gap = Math.max(5, Math.min(9, Math.floor(availH * 0.04)));
      var rowH = Math.max(24, Math.floor((availH - gap * (nRows - 1)) / nRows));
      var boxW = Math.max(80, W - padX * 2);

      var retCount = items[0] ? items[0].value : 0;
      var retPct = totalCount > 0 ? (100.0 * retCount / totalCount).toFixed(1) : "0.0";
      ctx.fillStyle = th.fg;
      ctx.font = "700 12px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(retCount + " / " + totalCount + " clean (" + retPct + "%)", padX + 2, padTop + 10);

      ctx.fillStyle = th.muted;
      ctx.font = "500 10.5px sans-serif";
      ctx.textAlign = "right";
      ctx.fillText("Hover bar for details", W - padX - 2, padTop + 10);

      var yCursor = padTop + headH;
      for (var i = 0; i < nRows; i++) {
        var it = items[i];
        var rowInfo = (breakdown && breakdown[it.label]) || {};
        var isRowDisabled = rowInfo.enabled === false;
        var col = BAR_COLORS[i % BAR_COLORS.length];
        var frac = (!isRowDisabled && totalCount > 0) ? Math.max(0, Math.min(1, it.value / totalCount)) : 0;
        var isHover = (hoverBar === i);
        var ry = yCursor;
        yCursor += rowH + gap;
        rowBoxes.push({ idx: i, x0: padX, y0: ry, x1: padX + boxW, y1: ry + rowH });

        ctx.save();
        roundRectPath(ctx, snapHalf(padX), snapHalf(ry), boxW, rowH, 7);
        ctx.fillStyle = (rt.getTheme() === "light") ? "#f4f5f7" : th.bg;
        ctx.fill();
        ctx.clip();

        if (frac > 0) {
          var fillW = Math.max(4, boxW * frac);
          ctx.fillStyle = col.fill;
          ctx.fillRect(padX, ry, fillW, rowH);
        }

        if (!isRowDisabled && it.value > 0) {
          ctx.fillStyle = col.solid;
          ctx.fillRect(padX, ry, 3.5, rowH);
        }
        ctx.restore();

        ctx.save();
        if (isRowDisabled) ctx.setLineDash([4, 3]);
        roundRectPath(ctx, snapHalf(padX), snapHalf(ry), boxW, rowH, 7);
        ctx.lineWidth = isHover ? 1.8 : 1;
        ctx.strokeStyle = isRowDisabled ? th.grid : (isHover ? col.solid : (it.value > 0 ? col.border : th.grid));
        ctx.stroke();
        ctx.restore();

        var shortLbl = SHORT_LABELS[it.label] || it.label;
        var pctStr = totalCount > 0 ? (100.0 * it.value / totalCount).toFixed(1) + "%" : "0.0%";
        ctx.fillStyle = isRowDisabled ? th.muted : ((it.value > 0 || isHover) ? th.fg : th.muted);
        ctx.font = (!isRowDisabled && (it.value > 0 || isHover)) ? "700 12px sans-serif" : "600 11.5px sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(shortLbl, padX + 11, ry + rowH / 2);

        ctx.textAlign = "right";
        ctx.font = (!isRowDisabled && it.value > 0) ? "700 12px sans-serif" : "600 11.5px sans-serif";
        ctx.fillStyle = (!isRowDisabled && it.value > 0) ? th.fg : th.muted;
        ctx.fillText(isRowDisabled ? "Disabled" : (it.value + " (" + pctStr + ")"), padX + boxW - 10, ry + rowH / 2);
      }
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!items.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var hit = -1;
      var hitBox = null;
      for (var i = 0; i < rowBoxes.length; i++) {
        var b = rowBoxes[i];
        if (cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1) {
          hit = b.idx;
          hitBox = b;
          break;
        }
      }
      if (hit < 0) {
        hoverBar = -1;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      hoverBar = hit;
      var it = items[hit];
      var info = (breakdown && breakdown[it.label]) || {};
      var isRowDisabled = info.enabled === false;
      var pct = totalCount > 0 ? (100.0 * it.value / totalCount).toFixed(1) : "0.0";
      var html = "<strong>" + escapeTip(it.label) + "</strong><br/>" +
                 (isRowDisabled ? "Disabled (0 epochs screened)" : (it.value + " / " + totalCount + " epochs (" + pct + "%)"));
      if (info.reason) {
        html += "<div class='tip-detail'>" + escapeTip(info.reason) + "</div>";
      }
      if (!isRowDisabled) {
        if (info.channels && info.channels.length) {
          var topList = info.channels.slice(0, 5).map(function (c) {
            return "<code>" + escapeTip(c.channel) + "</code> (" + c.count + " ep · " + c.pct + "%)";
          }).join(", ");
          if (info.channels.length > 5) topList += ", …";
          html += "<div class='tip-divider'>" +
                  "<strong>Triggering electrodes:</strong> " + topList + "</div>";
        } else if (hit > 0) {
          html += "<div class='tip-muted'>No electrodes exceeded this threshold.</div>";
        }
      }
      positionBarTip(hitBox, rect, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", clearHoverTip);
    window.addEventListener("scroll", clearHoverTip, true);
    window.addEventListener("resize", clearHoverTip);

    return {
      setData: function (dropCounts, total, breakdownData) {
        items = Object.keys(dropCounts || {}).map(function (k) {
          return { label: k, value: Number(dropCounts[k]) || 0 };
        });
        breakdown = breakdownData || {};
        totalCount = Number(total) || 0;
        hoverBar = -1;
        hideTip(tooltipEl);
        scheduleDraw();
      },
      setTheme: rt.setTheme
    };
  }

  /**
   * Create a multi-condition biomarker bar chart with ±SEM / ±95% CI whiskers,
   * deterministic jittered participant dots, and optional within-subject paired links.
   */
  function createBiomarkerComparisonChart(canvas, tooltipEl) {
    var rt = C.createChartRuntime(canvas, draw);
    var scheduleDraw = rt.scheduleDraw;
    var data = null;
    var showPaired = true;
    var dotHits = [];
    var barHits = [];

    var PAL = {
      light: ["#0072B2", "#D55E00", "#009E73", "#334155", "#CC79A7", "#E69F00"],
      night: ["#6ea4de", "#f08c4b", "#68b08c", "#a3b0c2", "#d88cb6", "#f5b841"],
      dark: ["#6a8eb3", "#d47942", "#558f6e", "#848b96", "#b8769b", "#d9a038"]
    };

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(rt.getTheme());
      dotHits = [];
      barHits = [];

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      var conds = (data && data.conditions) || [];
      if (!conds.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 12.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No biomarker group data available", W / 2, H / 2);
        return;
      }

      var padL = 64, padR = 20, padT = 22, padB = 46;
      var plotW = Math.max(80, W - padL - padR);
      var plotH = Math.max(60, H - padT - padB);
      var pal = PAL[rt.getTheme()] || PAL.light;

      var yMin = Infinity, yMax = -Infinity;
      conds.forEach(function (c) {
        if (c.mean != null && isFinite(Number(c.mean))) {
          var m = Number(c.mean);
          var er = (c.err != null && isFinite(Number(c.err))) ? Number(c.err) : 0;
          if (m - er < yMin) yMin = m - er;
          if (m + er > yMax) yMax = m + er;
        }
        (c.points || []).forEach(function (pt) {
          if (pt.value != null && isFinite(Number(pt.value))) {
            var v = Number(pt.value);
            if (v < yMin) yMin = v;
            if (v > yMax) yMax = v;
          }
        });
      });
      if (!data.zero_line && yMin > 0) yMin = 0;
      if (!isFinite(yMin) || !isFinite(yMax)) { yMin = 0; yMax = 1; }
      if (yMax <= yMin) yMax = yMin + 1;
      var pad = (yMax - yMin) * 0.12;
      if (data.zero_line || yMin < 0) yMin -= pad;
      else yMin = Math.max(0, yMin - pad * 0.25);
      yMax += pad;

      var toY = function (v) { return padT + plotH - ((v - yMin) / Math.max(1e-9, yMax - yMin)) * plotH; };
      var yStep = niceStep(yMax - yMin, 5);
      ctx.strokeStyle = th.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (var yv = Math.ceil(yMin / yStep) * yStep; yv <= yMax + 1e-6; yv += yStep) {
        var gy = snapHalf(toY(yv));
        ctx.moveTo(padL, gy);
        ctx.lineTo(padL + plotW, gy);
      }
      ctx.stroke();

      if (data.zero_line && yMin < 0 && yMax > 0) {
        var zy = snapHalf(toY(0));
        ctx.strokeStyle = th.muted;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(padL, zy);
        ctx.lineTo(padL + plotW, zy);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      var nC = conds.length;
      var slotW = plotW / nC;
      var barW = Math.min(76, slotW * 0.48);
      var baseLineY = toY(Math.max(yMin, Math.min(yMax, 0)));

      // Compute dot positions per participant
      var dotCoords = {};
      for (var ci = 0; ci < nC; ci++) {
        var c = conds[ci];
        var cxCenter = padL + (ci + 0.5) * slotW;
        var pts = c.points || [];
        for (var pi = 0; pi < pts.length; pi++) {
          var pt = pts[pi];
          if (pt.value == null || !isFinite(Number(pt.value))) continue;
          // Deterministic symmetric index fan keeps dots and paired_links aligned across redraws
          var j = pts.length > 1 ? (((pi - (pts.length - 1) / 2.0) / pts.length) * barW * 0.48) : 0;
          var px = cxCenter + j;
          var py = toY(Number(pt.value));
          var key = String(pt.participant || pi);
          if (!dotCoords[key]) dotCoords[key] = [];
          dotCoords[key].push({ ci: ci, x: px, y: py, pt: pt, cond: c.label });
        }
      }

      // Draw condition bars & error bars
      for (var ci2 = 0; ci2 < nC; ci2++) {
        var c2 = conds[ci2];
        var cx2 = padL + (ci2 + 0.5) * slotW;
        var col = pal[ci2 % pal.length];
        if (c2.mean == null || !isFinite(Number(c2.mean))) continue;
        var my = toY(Number(c2.mean));
        var topY = Math.min(my, baseLineY);
        var botY = Math.max(my, baseLineY);
        ctx.fillStyle = hexToRgba(col, 0.24);
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.6;
        ctx.fillRect(cx2 - barW * 0.5, topY, barW, Math.max(2, botY - topY));
        ctx.strokeRect(snapHalf(cx2 - barW * 0.5), snapHalf(topY), Math.round(barW), Math.max(2, Math.round(botY - topY)));

        barHits.push({ x0: cx2 - barW * 0.5, x1: cx2 + barW * 0.5, y0: padT, y1: padT + plotH, cond: c2 });

        var err = (c2.err != null && isFinite(Number(c2.err))) ? Number(c2.err) : 0;
        if (err > 0) {
          var ey1 = toY(Number(c2.mean) + err);
          var ey2 = toY(Number(c2.mean) - err);
          ctx.strokeStyle = th.fg;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(cx2, ey1);
          ctx.lineTo(cx2, ey2);
          ctx.moveTo(cx2 - 6, ey1);
          ctx.lineTo(cx2 + 6, ey1);
          ctx.moveTo(cx2 - 6, ey2);
          ctx.lineTo(cx2 + 6, ey2);
          ctx.stroke();
        }
      }

      // Subtle paired connecting lines
      if (showPaired && data.paired_links && data.paired_links.length) {
        ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
        ctx.lineWidth = 1.1;
        data.paired_links.forEach(function (lk) {
          var list = dotCoords[String(lk.participant)] || [];
          if (list.length >= 2) {
            ctx.beginPath();
            for (var k = 0; k < list.length; k++) {
              if (k === 0) ctx.moveTo(list[k].x, list[k].y);
              else ctx.lineTo(list[k].x, list[k].y);
            }
            ctx.stroke();
          }
        });
      }

      // Individual participant dots
      for (var ci3 = 0; ci3 < nC; ci3++) {
        var col3 = pal[ci3 % pal.length];
        var pts3 = conds[ci3].points || [];
        var cx3 = padL + (ci3 + 0.5) * slotW;
        for (var pi3 = 0; pi3 < pts3.length; pi3++) {
          var pt3 = pts3[pi3];
          if (pt3.value == null || !isFinite(Number(pt3.value))) continue;
          var j3 = pts3.length > 1 ? (((pi3 - (pts3.length - 1) / 2.0) / pts3.length) * barW * 0.48) : 0;
          var dx = cx3 + j3, dy = toY(Number(pt3.value));
          ctx.fillStyle = col3;
          ctx.beginPath();
          ctx.arc(dx, dy, 4.0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = th.bg;
          ctx.lineWidth = 1.1;
          ctx.stroke();
          dotHits.push({ x: dx, y: dy, pt: pt3, cond: conds[ci3] });
        }
      }

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      // Y ticks & label
      ctx.fillStyle = th.muted;
      ctx.font = "500 10px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      var dec = yStep < 0.05 ? 3 : (yStep < 0.5 ? 2 : 1);
      for (var yv2 = Math.ceil(yMin / yStep) * yStep; yv2 <= yMax + 1e-6; yv2 += yStep) {
        ctx.fillText(Number(yv2.toFixed(dec)).toString(), padL - 6, toY(yv2));
      }
      ctx.save();
      ctx.fillStyle = th.fg;
      ctx.font = "600 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.translate(14, padT + plotH * 0.5);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(data.y_label || "", 0, 0);
      ctx.restore();

      // X labels
      ctx.fillStyle = th.fg;
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var xi = 0; xi < nC; xi++) {
        var c4 = conds[xi];
        var xc = padL + (xi + 0.5) * slotW;
        ctx.fillText(c4.label, xc, padT + plotH + 6);
        ctx.fillStyle = th.muted;
        ctx.font = "500 9.5px sans-serif";
        var nTxt = data.within_subject ? ("n=" + c4.n_awakenings + " aw") : ("n=" + c4.n_participants + " subj, " + c4.n_awakenings + " aw");
        ctx.fillText(nTxt, xc, padT + plotH + 21);
        ctx.fillStyle = th.fg;
        ctx.font = "700 10.5px sans-serif";
      }
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!data) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      for (var i = 0; i < dotHits.length; i++) {
        var d = dotHits[i];
        if (Math.hypot(cx - d.x, cy - d.y) <= 7) {
          showTip(tooltipEl, rect.width, rect.height, cx, cy,
            "<strong>" + escHtml(d.pt.participant) + "</strong> (" + escHtml(d.cond.label) + ")<br/>" +
            escHtml(data.biomarker_label || "Value") + ": <strong>" + Number(d.pt.value).toFixed(3) + "</strong>" +
            (!data.within_subject ? ("<br/>Awakenings averaged: " + d.pt.n_awakenings) : ""));
          return;
        }
      }
      for (var j = 0; j < barHits.length; j++) {
        var b = barHits[j];
        if (cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1) {
          showTip(tooltipEl, rect.width, rect.height, cx, cy,
            "<strong>" + escHtml(b.cond.label) + "</strong><br/>Mean: <strong>" + Number(b.cond.mean).toFixed(3) + "</strong> (" +
            escHtml(data.err_label || "±SEM") + " " + Number(b.cond.err || 0).toFixed(3) + ")<br/>" +
            (data.within_subject ? (b.cond.n_awakenings + " awakenings") : (b.cond.n_participants + " participants · " + b.cond.n_awakenings + " awakenings")));
          return;
        }
      }
      hideTip(tooltipEl);
    });

    canvas.addEventListener("mouseleave", function () { hideTip(tooltipEl); });

    return {
      setData: function (newData, pairedFlag) {
        data = newData || null;
        if (pairedFlag !== undefined) showPaired = Boolean(pairedFlag);
        scheduleDraw();
      },
      setShowPaired: function (flag) { showPaired = Boolean(flag); scheduleDraw(); },
      setTheme: rt.setTheme
    };
  }

  global.OneraPlots = global.OneraPlots || {};
  global.OneraPlots.createHypnogramPlot = createHypnogramPlot;
  global.OneraPlots.createPsdChart = createPsdChart;
  global.OneraPlots.createBarChart = createBarChart;
  global.OneraPlots.createBiomarkerComparisonChart = createBiomarkerComparisonChart;
})(window);
