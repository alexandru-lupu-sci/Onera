/* Pure Vanilla HTML5 Canvas Plotting Controllers for Onera PreAwakening */
(function () {
  "use strict";

  var STAGE_Y = { N3: 0, N2: 1, N1: 2, REM: 3, W: 4 };
  var Y_LABELS = [
    { y: 0, label: "N3" },
    { y: 1, label: "N2" },
    { y: 2, label: "N1" },
    { y: 3, label: "REM" },
    { y: 4, label: "W" }
  ];
  var STAGE_COLORS = {
    W: "#64748b",
    N1: "#85c1e9",
    N2: "#2e86c1",
    N3: "#1b4f72",
    REM: "#5a9a74",
    ART: "#dc3c48",
    UNS: "#bdc3c7"
  };

  function getThemePalette(theme) {
    var t = (theme === "light" || theme === "night" || theme === "dark") ? theme : "light";
    if (t === "dark") {
      return {
        bg: "#000000",
        fg: "#d4d8de",
        muted: "#848b96",
        grid: "#16181d",
        frame: "#1f2228",
        stageLine: "#d4d8de",
        art: "#ad6168",
        steel: "#6a8eb3",
        steelFill: "rgba(106, 142, 179, 0.28)",
        sage: "#558f6e",
        sageFill: "rgba(85, 143, 110, 0.28)",
        psdLine: "#d4d8de",
        psdFill: "rgba(132,139,150,0.20)",
        awakeShade: "rgba(201, 106, 114, 0.08)",
        awakeColor: "#c96a72",
        eventPalette: ["#78a88d", "#7a9cc2", "#6aa6a3", "#8d96a6"],
        badgeBg: "rgba(0,0,0,0.92)"
      };
    }
    if (t === "night") {
      return {
        bg: "#0f1520",
        fg: "#e8edf5",
        muted: "#a3b0c2",
        grid: "rgba(140, 174, 218, 0.11)",
        frame: "#2e3c54",
        stageLine: "#9db9d9",
        art: "#d4747e",
        steel: "#6ea4de",
        steelFill: "rgba(110, 164, 222, 0.28)",
        sage: "#68b08c",
        sageFill: "rgba(104, 176, 140, 0.28)",
        psdLine: "#e8edf5",
        psdFill: "rgba(147, 180, 219, 0.18)",
        awakeShade: "rgba(212, 116, 126, 0.09)",
        awakeColor: "#d4747e",
        eventPalette: ["#7eb899", "#7ea8d4", "#78c2ad", "#94a3b8"],
        badgeBg: "rgba(15, 21, 32, 0.92)"
      };
    }
    return {
      bg: "#ffffff",
      fg: "#1e242c",
      muted: "#5e6775",
      grid: "rgba(94,103,117,0.16)",
      frame: "rgba(94,103,117,0.34)",
      stageLine: "#1e242c",
      art: "#c44d56",
      steel: "#2b78c5",
      steelFill: "rgba(43, 120, 197, 0.25)",
      sage: "#3d9964",
      sageFill: "rgba(61, 153, 100, 0.25)",
      psdLine: "#1e242c",
      psdFill: "rgba(94,103,117,0.22)",
      awakeShade: "rgba(196, 77, 86, 0.08)",
      awakeColor: "#c44d56",
      eventPalette: ["#3f7d5c", "#4a739e", "#387c78", "#5a6778"],
      badgeBg: "rgba(255,255,255,0.92)"
    };
  }

  // Offset strokes to .5 px so 1 px lines stay crisp on device pixels.
  function snapHalf(v) { return Math.floor(v) + 0.5; }
  function pad2(n) { return n < 10 ? "0" + n : String(n); }

  function fmtClockHm(secSinceMidnight) {
    var s = ((Math.round(secSinceMidnight) % 86400) + 86400) % 86400;
    return pad2(Math.floor(s / 3600)) + ":" + pad2(Math.floor((s % 3600) / 60));
  }

  function formatBandTitle(name) {
    var s = String(name || "").trim();
    if (!s) return "";
    if (s.toLowerCase() === "slow spindles") return "Slow Spindles";
    if (s.toLowerCase() === "fast spindles") return "Fast Spindles";
    return s;
  }

  function hexToRgba(hex, alpha) {
    var h = String(hex || "#2b78c5").replace("#", "");
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var r = parseInt(h.slice(0, 2), 16) || 0;
    var g = parseInt(h.slice(2, 4), 16) || 0;
    var b = parseInt(h.slice(4, 6), 16) || 0;
    return "rgba(" + r + "," + g + "," + b + "," + alpha + ")";
  }

  function fmtClockHms(secSinceMidnight) {
    var s = ((Math.round(secSinceMidnight) % 86400) + 86400) % 86400;
    return pad2(Math.floor(s / 3600)) + ":" + pad2(Math.floor((s % 3600) / 60)) + ":" + pad2(s % 60);
  }

  function hideTip(tip) {
    if (tip) tip.style.display = "none";
  }

  function showTip(tip, wrapW, wrapH, cx, cy, html) {
    if (!tip) return;
    tip.innerHTML = html;
    tip.style.display = "block";
    var tw = tip.offsetWidth || 160;
    var th = tip.offsetHeight || 48;
    var left = cx + 12;
    var top = cy + 12;
    if (left + tw > wrapW - 6) left = cx - tw - 12;
    if (top + th > wrapH - 6) top = cy - th - 10;
    left = Math.max(6, Math.min(Math.max(6, wrapW - tw - 6), left));
    top = Math.max(6, Math.min(Math.max(6, wrapH - th - 6), top));
    tip.style.left = Math.round(left) + "px";
    tip.style.top = Math.round(top) + "px";
  }

  function setupCanvasSize(canvas) {
    var wrap = canvas.parentElement;
    var w = (wrap && wrap.clientWidth) || canvas.clientWidth || 0;
    var h = (wrap && wrap.clientHeight) || canvas.clientHeight || 0;
    if (w <= 10 || h <= 10) return null;
    var dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
    var bw = Math.round(w * dpr);
    var bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx: ctx, W: w, H: h };
  }

  function bindResize(canvas, scheduleDraw) {
    if (typeof ResizeObserver !== "undefined" && canvas.parentElement) {
      var ro = new ResizeObserver(scheduleDraw);
      ro.observe(canvas.parentElement);
    }
    window.addEventListener("resize", scheduleDraw);
  }

  function niceStep(span, targetTicks) {
    if (!isFinite(span) || span <= 0) return 1;
    var raw = span / Math.max(2, targetTicks || 7);
    var mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var norm = raw / mag;
    if (norm <= 1.5) return 1 * mag;
    if (norm <= 3) return 2 * mag;
    if (norm <= 7) return 5 * mag;
    return 10 * mag;
  }

  function makeAbbrevJS(name, usedSet) {
    var words = String(name || "").replace(/_/g, " ").replace(/-/g, " ").trim().split(/\s+/).filter(Boolean);
    var base = "M";
    if (words.length === 1) {
      var w = words[0];
      var caps = w.match(/[A-Z]/g);
      base = (caps && caps.length >= 2) ? caps.join("") : w.slice(0, 3).toUpperCase();
    } else if (words.length > 1) {
      base = words.map(function (w) {
        var wl = w.toLowerCase();
        if (wl === "start") return "St";
        if (wl === "stop") return "Sp";
        var caps = w.match(/[A-Z]/g);
        return (caps && caps.length >= 2) ? caps.join("") : w.charAt(0).toUpperCase();
      }).join("");
    }
    var cand = base;
    var n = 2;
    while (usedSet && usedSet.has(cand)) {
      cand = base + n;
      n += 1;
    }
    if (usedSet) usedSet.add(cand);
    return cand;
  }

  var exportHooksMap = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  function registerExportHooks(canvas, hooks) {
    if (!canvas || !hooks) return;
    if (exportHooksMap) exportHooksMap.set(canvas, hooks);
    else canvas.__oneraExportHooks = hooks;
  }
  function getExportHooks(canvas) {
    if (!canvas) return null;
    return exportHooksMap ? exportHooksMap.get(canvas) : canvas.__oneraExportHooks;
  }

  function createTopMarkerManager(opts) {
    opts = opts || {};
    var canvas = opts.canvas;
    var actionsEl = opts.actionsEl || null;
    var popoverEl = opts.popoverEl || null;
    var st = opts.sharedState || { hiddenIds: new Set(), renames: {}, lastCtxKey: null };
    var showTime = Boolean(opts.showTimeInBadge);
    var onRedraw = opts.onRedraw || function () {};
    var onChange = opts.onChange || function () {};
    var badgeBoxes = [];
    var overActions = false;
    var hideTimer = null;

    function markerLabel(m) {
      return String((m && (m.desc != null ? m.desc : m.label)) || "").trim();
    }

    function markerUid(m) {
      return markerLabel(m) + "|" + Number((m && m.time_min) || 0).toFixed(4);
    }

    function hideActionsSoon() {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(function () {
        if (!overActions && actionsEl) actionsEl.classList.add("hidden");
      }, 150);
    }

    if (actionsEl) {
      actionsEl.addEventListener("mouseenter", function () {
        overActions = true;
        clearTimeout(hideTimer);
      });
      actionsEl.addEventListener("mouseleave", function () {
        overActions = false;
        hideActionsSoon();
      });
    }

    function openRenamePopover(box, allMarkers) {
      if (!popoverEl || !canvas || !box) return;
      if (actionsEl) actionsEl.classList.add("hidden");
      var wrapRect = canvas.parentElement.getBoundingClientRect();
      var left = Math.max(8, Math.min(wrapRect.width - 270, box.cx - 130));
      var top = Math.max(8, box.y1 + 6);

      popoverEl.style.left = Math.round(left) + "px";
      popoverEl.style.top = Math.round(top) + "px";
      popoverEl.innerHTML =
        "<div class='marker-rename-popover-title'>Rename Visual Marker</div>" +
        "<input type='text' class='text-input' id='_tm_ren_inp' value='' />" +
        "<label class='check-label' style='min-height:auto;font-size:11.6px;'>" +
          "<input type='checkbox' id='_tm_ren_all' />" +
          "Apply to all \"" + box.origLabel.replace(/</g, "&lt;") + "\"" +
        "</label>" +
        "<div style='display:flex;justify-content:flex-end;gap:6px;'>" +
          "<button type='button' class='btn btn-sm' id='_tm_ren_cancel'>Cancel</button>" +
          "<button type='button' class='btn btn-sage btn-sm' id='_tm_ren_save'>Save</button>" +
        "</div>";
      popoverEl.classList.remove("hidden");

      var inp = popoverEl.querySelector("#_tm_ren_inp");
      var allChk = popoverEl.querySelector("#_tm_ren_all");
      inp.value = box.dispLabel;
      inp.focus();
      inp.select();

      function commit() {
        var newVal = inp.value.trim();
        if (newVal) {
          if (allChk.checked && allMarkers) {
            allMarkers.forEach(function (mk) {
              if (markerLabel(mk) === box.origLabel) st.renames[markerUid(mk)] = newVal;
            });
          } else {
            st.renames[box.uid] = newVal;
          }
          onChange();
          onRedraw();
        }
        popoverEl.classList.add("hidden");
      }

      popoverEl.querySelector("#_tm_ren_save").onclick = commit;
      popoverEl.querySelector("#_tm_ren_cancel").onclick = function () {
        popoverEl.classList.add("hidden");
      };
      inp.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); commit(); }
        else if (e.key === "Escape") { e.preventDefault(); popoverEl.classList.add("hidden"); }
      });
    }

    function showActions(box, allMarkers) {
      if (!actionsEl || !box) return;
      clearTimeout(hideTimer);
      actionsEl.style.left = Math.round(box.cx) + "px";
      actionsEl.style.top = Math.max(20, Math.round(box.y0 - 2)) + "px";
      var escDisp = box.dispLabel.replace(/"/g, "&quot;");
      actionsEl.innerHTML =
        (popoverEl ? "<button type='button' class='marker-hover-btn' title='Rename \"" + escDisp + "\"'>✎</button>" : "") +
        "<button type='button' class='marker-hover-btn is-remove' title='Hide \"" + escDisp + "\"'>×</button>";
      actionsEl.classList.remove("hidden");
      var btns = actionsEl.querySelectorAll("button");
      var idx = 0;
      if (popoverEl && btns[idx]) {
        btns[idx].onclick = function (e) {
          e.stopPropagation();
          openRenamePopover(box, allMarkers);
        };
        idx++;
      }
      if (btns[idx]) {
        btns[idx].onclick = function (e) {
          e.stopPropagation();
          st.hiddenIds.add(box.uid);
          actionsEl.classList.add("hidden");
          onChange();
          onRedraw();
        };
      }
    }

    return {
      syncContext: function (ctxKey) {
        if (st.lastCtxKey !== ctxKey) {
          st.lastCtxKey = ctxKey;
          st.hiddenIds.clear();
          st.renames = {};
          if (popoverEl) popoverEl.classList.add("hidden");
          if (actionsEl) actionsEl.classList.add("hidden");
          onChange();
        }
      },
      layoutBadges: function (ctx, rawMarkers, padL, plotW, tMin, tMax, toX) {
        badgeBoxes = [];
        var badges = [];
        var rowRights = [];
        ctx.font = "700 10px sans-serif";
        var list = rawMarkers || [];
        for (var i = 0; i < list.length; i++) {
          var mk = list[i];
          if (mk.time_min < tMin - 1e-4 || mk.time_min > tMax + 1e-4) continue;
          var uid = markerUid(mk);
          if (st.hiddenIds.has(uid)) continue;
          var origLabel = markerLabel(mk);
          if (!origLabel) continue;
          var isRenamed = Boolean(st.renames[uid]);
          var dispLabel = isRenamed ? st.renames[uid] : origLabel;
          var badgeText = (showTime && !isRenamed)
            ? (dispLabel + " (" + Number(mk.time_min).toFixed(1) + "m)")
            : dispLabel;
          var mx = toX(mk.time_min);
          var tw = Math.min(plotW, ctx.measureText(badgeText).width + 8);
          var bx = Math.max(padL, Math.min(padL + plotW - tw, mx - tw / 2));
          var rIdx = 0;
          while (rIdx < rowRights.length && bx < rowRights[rIdx] + 4) {
            rIdx++;
          }
          rowRights[rIdx] = bx + tw;
          badges.push({
            mk: mk,
            uid: uid,
            origLabel: origLabel,
            dispLabel: dispLabel,
            badgeText: badgeText,
            mx: mx,
            bx: bx,
            tw: tw,
            row: rIdx
          });
        }
        return { badges: badges, nRows: rowRights.length };
      },
      drawBadges: function (ctx, th, badges, padT, baseTopY, darkBadge, rawMarkers) {
        badgeBoxes = [];
        if (!badges || !badges.length) return;
        ctx.font = "700 10px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (var i = 0; i < badges.length; i++) {
          var bd = badges[i];
          var mkCol = bd.mk.is_exp ? th.sage : th.muted;
          var by = baseTopY + bd.row * 17;
          ctx.strokeStyle = darkBadge ? "#2c3e50" : mkCol;
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.moveTo(snapHalf(bd.mx), by + 14);
          ctx.lineTo(snapHalf(bd.mx), padT);
          ctx.stroke();

          ctx.fillStyle = darkBadge ? "#2c3e50" : th.badgeBg;
          ctx.fillRect(bd.bx, by, bd.tw, 14);
          if (!darkBadge) {
            ctx.strokeStyle = mkCol;
            ctx.strokeRect(snapHalf(bd.bx), snapHalf(by), Math.round(bd.tw), 14);
          }
          ctx.fillStyle = darkBadge ? "#ffffff" : mkCol;
          ctx.fillText(bd.badgeText, bd.bx + bd.tw / 2, by + 7);

          badgeBoxes.push({
            uid: bd.uid,
            origLabel: bd.origLabel,
            dispLabel: bd.dispLabel,
            allMarkers: rawMarkers,
            cx: bd.bx + bd.tw / 2,
            x0: bd.bx - 2,
            x1: bd.bx + bd.tw + 2,
            y0: by - 2,
            y1: by + 16
          });
        }
      },
      handleMouseMove: function (cx, cy) {
        var hit = null;
        for (var i = badgeBoxes.length - 1; i >= 0; i--) {
          var bb = badgeBoxes[i];
          if (cx >= bb.x0 && cx <= bb.x1 && cy >= bb.y0 && cy <= bb.y1) {
            hit = bb;
            break;
          }
        }
        if (hit) {
          if (canvas) canvas.style.cursor = "pointer";
          showActions(hit, hit.allMarkers);
          return true;
        }
        hideActionsSoon();
        return false;
      },
      handleMouseLeave: function () {
        hideActionsSoon();
      },
      reset: function () {
        st.hiddenIds.clear();
        st.renames = {};
        if (popoverEl) popoverEl.classList.add("hidden");
        if (actionsEl) actionsEl.classList.add("hidden");
        onChange();
        onRedraw();
      },
      hasEdits: function () {
        return st.hiddenIds.size > 0 || Object.keys(st.renames).length > 0;
      },
      getFilteredMarkers: function (rawMarkers) {
        var out = [];
        var list = rawMarkers || [];
        for (var i = 0; i < list.length; i++) {
          var mk = list[i];
          var uid = markerUid(mk);
          if (st.hiddenIds.has(uid)) continue;
          var orig = markerLabel(mk);
          if (!orig) continue;
          var disp = st.renames[uid] ? st.renames[uid] : orig;
          out.push({
            time_min: mk.time_min,
            desc: disp,
            label: disp,
            is_exp: Boolean(mk.is_exp)
          });
        }
        return out;
      }
    };
  }

  function exportPng(canvas, filename, meta) {
    if (!canvas) return;
    meta = meta || {};
    var title = meta.title || "";
    var subtitle = meta.subtitle || "";
    var legendItems = meta.legendItems || [];
    var hooks = getExportHooks(canvas);
    var prevTheme = hooks ? hooks.getTheme() : null;
    var reqTheme = meta.theme || "light";
    var targetTheme = reqTheme === "current" ? (prevTheme || "light") : reqTheme;
    if (targetTheme !== "light" && targetTheme !== "night" && targetTheme !== "dark") {
      targetTheme = "light";
    }
    var th = getThemePalette(targetTheme);

    function saveCanvasPng(targetCanvas) {
      targetCanvas.toBlob(function (blob) {
        if (!blob) return;
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = filename || "onera_plot.png";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      }, "image/png");
    }

    if (hooks && prevTheme !== targetTheme) {
      hooks.setThemeRaw(targetTheme);
      hooks.draw();
      if (hooks.getExportLegend && meta.legendItems) {
        legendItems = hooks.getExportLegend();
      }
    }

    try {
      if (!title && !subtitle && !legendItems.length) {
        if (prevTheme !== null && prevTheme !== targetTheme) {
          var plainOut = document.createElement("canvas");
          plainOut.width = canvas.width;
          plainOut.height = canvas.height;
          var pctx = plainOut.getContext("2d");
          pctx.fillStyle = th.bg;
          pctx.fillRect(0, 0, plainOut.width, plainOut.height);
          pctx.drawImage(canvas, 0, 0);
          saveCanvasPng(plainOut);
        } else {
          saveCanvasPng(canvas);
        }
        return;
      }

      var dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
      var srcW = canvas.width;
      var srcH = canvas.height;
      var cssW = Math.max(480, Math.round(srcW / dpr));
      var padX = 18;
      var topY = 16;

      var tmp = document.createElement("canvas");
      var tctx = tmp.getContext("2d");

      // Pre-calculate legend wrapping height
      var legRows = [];
      if (legendItems.length) {
        tctx.font = "600 11.5px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
        var curRow = [];
        var curX = padX;
        legendItems.forEach(function (item) {
          var iw = 20 + tctx.measureText(item.label).width + 14;
          if (curRow.length && curX + iw > cssW - padX) {
            legRows.push(curRow);
            curRow = [item];
            curX = padX + iw;
          } else {
            curRow.push(item);
            curX += iw;
          }
        });
        if (curRow.length) legRows.push(curRow);
      }

      var headerH = topY + (title ? 22 : 0) + (subtitle ? 18 : 0) + (legRows.length ? (6 + legRows.length * 18) : 0) + 10;
      var outW = srcW;
      var outH = Math.round(headerH * dpr) + srcH + Math.round(10 * dpr);

      var out = document.createElement("canvas");
      out.width = outW;
      out.height = outH;
      var octx = out.getContext("2d");
      octx.fillStyle = th.bg;
      octx.fillRect(0, 0, outW, outH);

      octx.save();
      octx.scale(dpr, dpr);
      var y = topY;
      if (title) {
        octx.fillStyle = th.fg;
        octx.font = "800 15px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
        octx.textAlign = "left";
        octx.textBaseline = "top";
        octx.fillText(title, padX, y);
        y += 22;
      }
      if (subtitle) {
        octx.fillStyle = th.muted;
        octx.font = "600 11.8px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
        octx.textAlign = "left";
        octx.textBaseline = "top";
        octx.fillText(subtitle, padX, y);
        y += 18;
      }
      if (legRows.length) {
        y += 4;
        octx.font = "600 11.5px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
        octx.textBaseline = "middle";
        legRows.forEach(function (row) {
          var rx = padX;
          row.forEach(function (it) {
            octx.fillStyle = it.color || th.fg;
            octx.fillRect(rx, y + 7, 13, 3);
            octx.fillStyle = th.fg;
            octx.fillText(it.label, rx + 18, y + 8);
            rx += 20 + octx.measureText(it.label).width + 14;
          });
          y += 18;
        });
      }
      octx.restore();

      octx.drawImage(canvas, 0, Math.round(headerH * dpr));
      saveCanvasPng(out);
    } finally {
      if (hooks && prevTheme !== null && prevTheme !== targetTheme) {
        hooks.setThemeRaw(prevTheme);
        hooks.draw();
      }
    }
  }

  function createHypnogramPlot(canvas, tooltipEl, legendEl, actionsEl, popoverEl, onVisualChange) {
    var HYP_PAD = { L: 48, R: 16 };
    var theme = "light";
    var data = null;
    var view = { x0: 0, x1: 8 };
    var rafId = null;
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
      var th = getThemePalette(theme);
      var usedAbbrevs = new Set(["A#"]);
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
        } else if (abbrev) {
          usedAbbrevs.add(abbrev);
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
          time_hr: m.time_hr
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

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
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
      if (!popoverEl || !canvas) return;
      if (actionsEl) actionsEl.classList.add("hidden");
      var wrapRect = canvas.parentElement.getBoundingClientRect();
      var left = Math.max(8, Math.min(wrapRect.width - 270, tag.cx - 130));
      var top = Math.max(8, tag.y1 + 6);

      popoverEl.style.left = Math.round(left) + "px";
      popoverEl.style.top = Math.round(top) + "px";
      popoverEl.innerHTML =
        "<div class='marker-rename-popover-title'>Rename Visual Marker</div>" +
        "<input type='text' class='text-input' id='_hyp_ren_inp' value='' />" +
        "<label class='check-label' style='min-height:auto;font-size:11.6px;'>" +
          "<input type='checkbox' id='_hyp_ren_all' />" +
          "Apply to all \"" + tag.origLabel.replace(/</g, "&lt;") + "\"" +
        "</label>" +
        "<div style='display:flex;justify-content:flex-end;gap:6px;'>" +
          "<button type='button' class='btn btn-sm' id='_hyp_ren_cancel'>Cancel</button>" +
          "<button type='button' class='btn btn-sage btn-sm' id='_hyp_ren_save'>Save</button>" +
        "</div>";
      popoverEl.classList.remove("hidden");

      var inp = popoverEl.querySelector("#_hyp_ren_inp");
      var allChk = popoverEl.querySelector("#_hyp_ren_all");
      inp.value = tag.dispLabel;
      inp.focus();
      inp.select();

      function commitRename() {
        var newVal = inp.value.trim();
        if (newVal) {
          if (allChk.checked && data && data.markers) {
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
        popoverEl.classList.add("hidden");
      }

      popoverEl.querySelector("#_hyp_ren_save").onclick = commitRename;
      popoverEl.querySelector("#_hyp_ren_cancel").onclick = function () {
        popoverEl.classList.add("hidden");
      };
      inp.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); commitRename(); }
        else if (e.key === "Escape") { e.preventDefault(); popoverEl.classList.add("hidden"); }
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
      var th = getThemePalette(theme);

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      tagBoxes = [];
      if (!data || !data.stages || !data.stages.length) return;

      var visMarkers = getDisplayMarkers();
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

        // Avoid visual collision with previously placed tag on the same row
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
      var html = "<strong>Epoch #" + (epIdx + 1) + "</strong> · Stage <strong>" + st + "</strong><br/>" +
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
                mkTipTxt + "</span>";
        if (nearMk.snapped) {
          var shTxt = (nearMk.snap_sec >= 0 ? "+" : "") + Number(nearMk.snap_sec).toFixed(1) + "s";
          html += "<br/>Aligned to W onset (" + shTxt + ")";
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
    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw,
      getExportLegend: getExportLegend
    });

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
        theme = t;
        renderLegend();
        scheduleDraw();
      }
    };
  }

  function createPsdChart(canvas, tooltipEl) {
    var PSD_PAD = { L: 58, R: 16 };
    var theme = "light";
    var curve = null;
    var multiCurves = null;
    var multiOpts = {};
    var bands = [];
    var showBands = true;
    var yBoundsOverride = null;
    var aperiodicOverlay = null;
    var showAperiodic = true;
    var hoverIdx = -1;
    var rafId = null;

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

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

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
      var th = getThemePalette(theme);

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
      var pal = MULTI_PAL[theme] || MULTI_PAL.light;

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
            ctx.beginPath();
            var startedR = false;
            for (var r1 = 0; r1 < mFr.length; r1++) {
              if (mMn[r1] == null || !isFinite(mMn[r1])) continue;
              var rx1 = toX(mFr[r1]), ry1 = toY(mMn[r1] + (mEr[r1] || 0));
              if (!startedR) { ctx.moveTo(rx1, ry1); startedR = true; }
              else ctx.lineTo(rx1, ry1);
            }
            for (var r2 = mFr.length - 1; r2 >= 0; r2--) {
              if (mMn[r2] == null || !isFinite(mMn[r2])) continue;
              ctx.lineTo(toX(mFr[r2]), toY(mMn[r2] - (mEr[r2] || 0)));
            }
            if (startedR) {
              ctx.closePath();
              ctx.fill();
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
        // ±1 SD confidence band
        var meanDb = curve.mean_db;
        var stdDb = curve.std_db || [];
        if (stdDb.length === freqs.length) {
          ctx.fillStyle = th.psdFill;
          ctx.beginPath();
          for (var i = 0; i < freqs.length; i++) {
            var px = toX(freqs[i]);
            var py = toY(meanDb[i] + (stdDb[i] || 0));
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          for (var j = freqs.length - 1; j >= 0; j--) {
            ctx.lineTo(toX(freqs[j]), toY(meanDb[j] - (stdDb[j] || 0)));
          }
          ctx.closePath();
          ctx.fill();
        }

        // Mean PSD curve
        ctx.strokeStyle = th.psdLine;
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        for (var k = 0; k < freqs.length; k++) {
          var lx = toX(freqs[k]);
          var ly = toY(meanDb[k]);
          if (k === 0) ctx.moveTo(lx, ly);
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

        // Compact legend badge in top-right of plot (placed before peak labels so peak collision checks avoid it)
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
          html += "<br/>" + (mc.label || "Condition") + ": <strong>" + (mv != null ? Number(mv).toFixed(2) + " dB" : "—") + "</strong>" +
            (ev != null && isFinite(ev) ? (" (" + errLbl.replace("±", "± ") + Number(ev).toFixed(2) + ")") : "");
        });
      } else {
        var mVal = curve.mean_db[bestIdx];
        var sVal = curve.std_db ? (curve.std_db[bestIdx] || 0) : 0;
        html += "<br/>Mean: " + mVal.toFixed(2) + " dB (±" + sVal.toFixed(2) + ")";
        if (showAperiodic && aperiodicOverlay && aperiodicOverlay.freqs && aperiodicOverlay.freqs.length) {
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
      if (matchedBands.length) html += "<br/>Band: " + matchedBands.join(", ");
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverIdx = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (newCurve, optBands, optYBounds) {
        multiCurves = null;
        multiOpts = {};
        curve = newCurve || null;
        bands = optBands || [];
        yBoundsOverride = optYBounds || null;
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
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    var rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
  }

  function createBarChart(canvas, tooltipEl) {
    var theme = "light";
    var items = [];
    var breakdown = {};
    var totalCount = 0;
    var hoverBar = -1;
    var rowBoxes = [];
    var rafId = null;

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

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(theme);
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
        var col = BAR_COLORS[i % BAR_COLORS.length];
        var frac = totalCount > 0 ? Math.max(0, Math.min(1, it.value / totalCount)) : 0;
        var isHover = (hoverBar === i);
        var ry = yCursor;
        yCursor += rowH + gap;
        rowBoxes.push({ idx: i, x0: padX, y0: ry, x1: padX + boxW, y1: ry + rowH });

        ctx.save();
        roundRectPath(ctx, snapHalf(padX), snapHalf(ry), boxW, rowH, 7);
        ctx.fillStyle = (theme === "light") ? "#f4f5f7" : th.bg;
        ctx.fill();
        ctx.clip();

        if (frac > 0) {
          var fillW = Math.max(4, boxW * frac);
          ctx.fillStyle = col.fill;
          ctx.fillRect(padX, ry, fillW, rowH);
        }

        if (it.value > 0) {
          ctx.fillStyle = col.solid;
          ctx.fillRect(padX, ry, 3.5, rowH);
        }
        ctx.restore();

        roundRectPath(ctx, snapHalf(padX), snapHalf(ry), boxW, rowH, 7);
        ctx.lineWidth = isHover ? 1.8 : 1;
        ctx.strokeStyle = isHover ? col.solid : (it.value > 0 ? col.border : th.grid);
        ctx.stroke();

        var shortLbl = SHORT_LABELS[it.label] || it.label;
        var pctStr = totalCount > 0 ? (100.0 * it.value / totalCount).toFixed(1) + "%" : "0.0%";
        ctx.fillStyle = (it.value > 0 || isHover) ? th.fg : th.muted;
        ctx.font = (it.value > 0 || isHover) ? "700 12px sans-serif" : "600 11.5px sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(shortLbl, padX + 11, ry + rowH / 2);

        ctx.textAlign = "right";
        ctx.font = (it.value > 0) ? "700 12px sans-serif" : "600 11.5px sans-serif";
        ctx.fillStyle = (it.value > 0) ? th.fg : th.muted;
        ctx.fillText(it.value + " (" + pctStr + ")", padX + boxW - 10, ry + rowH / 2);
      }
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!items.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var hit = -1;
      for (var i = 0; i < rowBoxes.length; i++) {
        var b = rowBoxes[i];
        if (cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1) {
          hit = b.idx;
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
      var pct = totalCount > 0 ? (100.0 * it.value / totalCount).toFixed(1) : "0.0";
      var html = "<strong>" + escapeTip(it.label) + "</strong><br/>" +
                 it.value + " / " + totalCount + " epochs (" + pct + "%)";
      if (info.reason) {
        html += "<div style='margin-top:4px;opacity:0.92;'>" + escapeTip(info.reason) + "</div>";
      }
      if (info.channels && info.channels.length) {
        var topList = info.channels.slice(0, 5).map(function (c) {
          return "<code>" + escapeTip(c.channel) + "</code> (" + c.count + " ep · " + c.pct + "%)";
        }).join(", ");
        if (info.channels.length > 5) topList += ", …";
        html += "<div style='margin-top:5px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.18);'>" +
                "<strong>Triggering electrodes:</strong> " + topList + "</div>";
      } else if (hit > 0) {
        html += "<div style='margin-top:4px;opacity:0.78;'>No electrodes exceeded this threshold.</div>";
      }
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverBar = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (dropCounts, total, breakdownData) {
        items = Object.keys(dropCounts || {}).map(function (k) {
          return { label: k, value: Number(dropCounts[k]) || 0 };
        });
        breakdown = breakdownData || {};
        totalCount = Number(total) || 0;
        hoverBar = -1;
        scheduleDraw();
      },
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  var CMAP_STOPS = {
    RdBu_r: [
      [0.00, [5, 48, 97]],
      [0.15, [33, 102, 172]],
      [0.35, [146, 197, 222]],
      [0.50, [247, 247, 247]],
      [0.65, [244, 165, 130]],
      [0.85, [178, 24, 43]],
      [1.00, [103, 0, 31]]
    ],
    viridis: [
      [0.00, [68, 1, 84]],
      [0.25, [59, 82, 139]],
      [0.50, [33, 145, 140]],
      [0.75, [94, 201, 98]],
      [1.00, [253, 231, 37]]
    ],
    inferno: [
      [0.00, [0, 0, 4]],
      [0.25, [87, 16, 110]],
      [0.50, [188, 55, 84]],
      [0.75, [249, 142, 9]],
      [1.00, [252, 255, 164]]
    ],
    magma: [
      [0.00, [0, 0, 4]],
      [0.25, [81, 18, 124]],
      [0.50, [183, 55, 121]],
      [0.75, [252, 137, 97]],
      [1.00, [252, 253, 191]]
    ],
    Spectral_r: [
      [0.00, [94, 79, 162]],
      [0.25, [50, 136, 189]],
      [0.50, [255, 255, 191]],
      [0.75, [244, 109, 67]],
      [1.00, [158, 1, 66]]
    ],
    jet: [
      [0.00, [0, 0, 128]],
      [0.20, [0, 0, 255]],
      [0.40, [0, 255, 255]],
      [0.60, [255, 255, 0]],
      [0.80, [255, 0, 0]],
      [1.00, [128, 0, 0]]
    ]
  };

  var LUT_CACHE = {};
  function getColormapLut(name) {
    if (LUT_CACHE[name]) return LUT_CACHE[name];
    var stops = CMAP_STOPS[name] || CMAP_STOPS.RdBu_r;
    var lut = new Uint8Array(256 * 3);
    for (var i = 0; i < 256; i++) {
      var t = i / 255.0;
      var s0 = stops[0], s1 = stops[stops.length - 1];
      for (var k = 0; k < stops.length - 1; k++) {
        if (t >= stops[k][0] && t <= stops[k + 1][0]) {
          s0 = stops[k];
          s1 = stops[k + 1];
          break;
        }
      }
      var f = (s1[0] === s0[0]) ? 0 : (t - s0[0]) / (s1[0] - s0[0]);
      lut[i * 3] = Math.round(s0[1][0] + f * (s1[1][0] - s0[1][0]));
      lut[i * 3 + 1] = Math.round(s0[1][1] + f * (s1[1][1] - s0[1][1]));
      lut[i * 3 + 2] = Math.round(s0[1][2] + f * (s1[1][2] - s0[1][2]));
    }
    LUT_CACHE[name] = lut;
    return lut;
  }

  function decodeBase64Bytes(b64) {
    var bin = atob(b64);
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function createTopomapStrip(canvas, tooltipEl) {
    var theme = "light";
    var data = null;
    var cellBoxes = [];
    var rafId = null;
    var offCanvas = document.createElement("canvas");

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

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
      var th = getThemePalette(theme);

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
        "<strong>" + hdr + "</strong><br/>" + sensors[bestIdx].name + ": <strong>" + valStr + "</strong>");
    });

    canvas.addEventListener("mouseleave", function () {
      hideTip(tooltipEl);
    });

    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (newData) {
        data = newData || null;
        scheduleDraw();
      },
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function createTopoTimeline(canvas, tooltipEl, callbacks) {
    var TL_PAD = { L: 68, R: 14 };
    callbacks = callbacks || {};
    var theme = "light";
    var tl = null;
    var activeWindows = [];
    var dragging = false;
    var dragMode = "scrub"; // "scrub" | "split"
    var dragSide = "pre";
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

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
      var th = getThemePalette(theme);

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

      // Row 1 (0..0.32): Scored 30s sleep stages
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

      // Row 2 (0.32..0.78): Experimental markers & spans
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

      // Row 3 (0.78..1.0): Rejected artifact intervals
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
          "<br/><span style='opacity:0.78;'>Drag left/right to resize (Shift/Alt = one side)</span>";
      } else {
        var subMin = Number(tl.sub_win_min) || 0.5;
        var wStart = Math.max(-dur, Math.min(Math.min(0, -subMin), mVal));
        var wEnd = Math.min(0, wStart + subMin);
        html = fmtWindowRange(wStart, wEnd, (wEnd - wStart) * 60);
      }
      if (stFound) html += "<br/>Stage: <strong>" + stFound.stage + "</strong>";
      if (isArt) html += "<br/><span style='color:#eb848e;'>Rejected Artifact Epoch</span>";

      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
    });

    canvas.addEventListener("mouseleave", function () {
      hideTip(tooltipEl);
    });

    canvas.style.cursor = "ew-resize";
    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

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
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function createSpectrogramChart(canvas, tooltipEl, actionsEl, onMarkerChange, popoverEl) {
    var SPEC_PAD = { L: 56, R: 86, B: 40 };
    var theme = "light";
    var spec = null;
    var specBytes = null;
    var rejectedIntervals = [];
    var cmapName = "RdBu_r";
    var offCanvas = document.createElement("canvas");
    var offDirty = true;
    var rafId = null;
    var lastPadT = 22;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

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
      var th = getThemePalette(theme);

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

    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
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
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function createEpochStripChart(canvas, tooltipEl, onSelectEpoch) {
    var PAD = { L: 12, R: 12, T: 8, B: 22 };
    var theme = "light";
    var epochs = [];
    var totalDurMin = 10.0;
    var markers = [];
    var selectedIdx = null;
    var hoverIdx = -1;
    var rafId = null;

    var epMarkerMgr = createTopMarkerManager({ canvas: canvas });

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(theme);

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      if (!epochs.length) {
        ctx.fillStyle = th.muted;
        ctx.font = "600 11.5px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("No sub-epochs available", W / 2, H / 2);
        return;
      }

      var padL = PAD.L, padR = PAD.R, padB = PAD.B;
      var plotW = Math.max(60, W - padL - padR);
      var dur = Math.max(0.1, Number(totalDurMin) || 10);
      var toX = function (m) { return padL + ((m + dur) / dur) * plotW; };
      var mLayout = epMarkerMgr.layoutBadges(ctx, markers, padL, plotW, -dur, 0, toX);
      var padT = mLayout.nRows > 0 ? (4 + mLayout.nRows * 16 + 3) : PAD.T;
      var barH = Math.max(18, H - padT - padB);
      var n = epochs.length;
      var cellW = plotW / n;

      for (var i = 0; i < n; i++) {
        var ep = epochs[i];
        var x0 = padL + i * cellW;
        var w = Math.max(1, cellW - (cellW > 4 ? 1 : 0));
        var isOverride = ep.override === "keep" || ep.override === "reject";
        var fill;
        if (isOverride) {
          fill = th.steel;
        } else if (ep.final_status === "rejected") {
          fill = th.art;
        } else {
          fill = th.sage;
        }
        ctx.globalAlpha = isOverride ? 0.88 : (ep.final_status === "rejected" ? 0.85 : 0.68);
        ctx.fillStyle = fill;
        ctx.fillRect(x0, padT, w, barH);
        ctx.globalAlpha = 1.0;

        if (isOverride && w >= 4) {
          ctx.fillStyle = (ep.override === "keep") ? th.sage : th.art;
          ctx.fillRect(x0, padT + barH - 4, w, 4);
        }
      }

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(barH));

      // Event marker vertical dashed lines & top badges
      for (var mi = 0; mi < mLayout.badges.length; mi++) {
        var mk = mLayout.badges[mi].mk;
        var mx = toX(mk.time_min);
        ctx.save();
        ctx.strokeStyle = mk.is_exp ? th.sage : th.muted;
        ctx.lineWidth = 1.3;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(mx, padT);
        ctx.lineTo(mx, padT + barH);
        ctx.stroke();
        ctx.restore();
      }
      epMarkerMgr.drawBadges(ctx, th, mLayout.badges, padT, 3, false, markers);

      if (hoverIdx >= 0 && hoverIdx < n) {
        var hx0 = padL + hoverIdx * cellW;
        ctx.strokeStyle = th.fg;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(hx0, padT, Math.max(2, cellW), barH);
      }

      if (selectedIdx != null && selectedIdx >= 0 && selectedIdx < n) {
        var sx0 = padL + selectedIdx * cellW;
        ctx.strokeStyle = th.fg;
        ctx.lineWidth = 2.2;
        ctx.strokeRect(sx0 - 0.5, padT - 1, Math.max(3, cellW + 1), barH + 2);
      }

      var dur = Math.max(0.1, Number(totalDurMin) || 10);
      var stepM = dur <= 12 ? 2 : niceStep(dur, 6);
      ctx.fillStyle = th.muted;
      ctx.font = "500 10px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (var tm = -Math.floor(dur / stepM) * stepM; tm <= 0.001; tm += stepM) {
        var px = padL + ((tm + dur) / dur) * plotW;
        ctx.fillText(Number(tm.toFixed(1)) + "m", Math.max(padL + 14, Math.min(padL + plotW - 14, px)), padT + barH + 4);
      }
    }

    function idxFromClientX(clientX) {
      var rect = canvas.getBoundingClientRect();
      var cx = clientX - rect.left;
      var plotW = Math.max(60, rect.width - PAD.L - PAD.R);
      if (cx < PAD.L || cx > PAD.L + plotW || !epochs.length) return -1;
      var frac = Math.max(0, Math.min(0.999999, (cx - PAD.L) / plotW));
      return Math.floor(frac * epochs.length);
    }

    canvas.addEventListener("mousemove", function (e) {
      var idx = idxFromClientX(e.clientX);
      hoverIdx = idx;
      if (idx < 0) {
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      var rect = canvas.getBoundingClientRect();
      var ep = epochs[idx];
      var stLabel = ep.final_status === "clean" ? "Retained (Clean)" : "Rejected";
      var ovLabel = ep.override ? (" · Manual Override: " + ep.override.toUpperCase()) : "";
      var html = "<strong>Epoch #" + (ep.idx + 1) + "</strong> [" + ep.t0_min.toFixed(2) + " → " + ep.t1_min.toFixed(2) + " min]<br/>" +
                 "Status: <strong>" + stLabel + "</strong>" + ovLabel + "<br/>" +
                 "Auto Check: " + ep.auto_reason;
      if (ep.trigger_ch) {
        html += " (<code>" + ep.trigger_ch + "</code>" + (ep.trigger_val != null ? (": " + ep.trigger_val) : "") + ")";
      }
      showTip(tooltipEl, rect.width, rect.height, e.clientX - rect.left, e.clientY - rect.top, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverIdx = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    canvas.addEventListener("click", function (e) {
      var idx = idxFromClientX(e.clientX);
      if (idx >= 0 && onSelectEpoch) onSelectEpoch(idx);
    });

    canvas.style.cursor = "pointer";
    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (epList, durMin, selIdx, optMarkers) {
        epochs = epList || [];
        totalDurMin = Number(durMin) || 10.0;
        if (optMarkers !== undefined) markers = optMarkers || [];
        if (selIdx !== undefined) selectedIdx = selIdx;
        scheduleDraw();
      },
      setSelected: function (selIdx) {
        selectedIdx = selIdx;
        scheduleDraw();
      },
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function createEpochWaveformChart(canvas, tooltipEl) {
    var PAD = { L: 62, R: 16, T: 14, B: 28 };
    var theme = "light";
    var waveData = null;
    var hoverX = null;
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(theme);

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = th.bg;
      ctx.fillRect(0, 0, W, H);

      if (!waveData || !waveData.channels || !waveData.channels.length) return;

      var chs = waveData.channels;
      var times = waveData.times_sec || [];
      var nCh = chs.length;
      var padL = PAD.L, padR = PAD.R, padT = PAD.T, padB = PAD.B;
      var plotW = Math.max(60, W - padL - padR);
      var plotH = Math.max(60, H - padT - padB);
      var dur = Math.max(0.1, Number(waveData.ep_dur) || 4.0);
      var rowH = plotH / nCh;

      // Robust amplitude scale from median channel PTP so one outlier spike doesn't flatten normal channels
      var ptps = chs.map(function (c) { return Number(c.ptp_uv) || 0; }).sort(function (a, b) { return a - b; });
      var refPtp = ptps[Math.floor(ptps.length * 0.7)] || ptps[ptps.length - 1] || 80;
      var halfScaleUv = Math.max(40, Math.min(250, refPtp * 0.65));

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      for (var ci = 0; ci < nCh; ci++) {
        var ch = chs[ci];
        var cy = padT + (ci + 0.5) * rowH;

        ctx.strokeStyle = th.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, snapHalf(cy));
        ctx.lineTo(padL + plotW, snapHalf(cy));
        ctx.stroke();

        var vals = ch.values_uv || [];
        if (vals.length < 2) continue;
        var strokeCol = ch.flagged ? th.art : (ch.type === "emg" ? th.steel : th.fg);
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = ch.flagged ? 1.5 : 1.1;
        ctx.beginPath();
        for (var k = 0; k < vals.length; k++) {
          var tFrac = times.length === vals.length ? (times[k] / dur) : (k / (vals.length - 1));
          var px = padL + tFrac * plotW;
          var normY = Math.max(-0.48, Math.min(0.48, (vals[k] / (2 * halfScaleUv))));
          var py = cy - normY * rowH;
          if (k === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }

      if (hoverX !== null && hoverX >= padL && hoverX <= padL + plotW) {
        ctx.strokeStyle = th.muted;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(snapHalf(hoverX), padT);
        ctx.lineTo(snapHalf(hoverX), padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();

      ctx.strokeStyle = th.frame;
      ctx.lineWidth = 1;
      ctx.strokeRect(snapHalf(padL), snapHalf(padT), Math.round(plotW), Math.round(plotH));

      // Channel labels
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (var li = 0; li < nCh; li++) {
        var chL = chs[li];
        ctx.fillStyle = chL.flagged ? th.art : (chL.type === "emg" ? th.steel : th.fg);
        ctx.fillText(chL.name + (chL.flagged ? " !" : ""), padL - 7, padT + (li + 0.5) * rowH);
      }

      // Time axis
      ctx.fillStyle = th.muted;
      ctx.font = "500 10px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      var nTicks = Math.min(8, Math.max(4, Math.round(dur)));
      for (var ti = 0; ti <= nTicks; ti++) {
        var tv = (ti / nTicks) * dur;
        var tx = padL + (ti / nTicks) * plotW;
        ctx.fillText(tv.toFixed(1) + "s", tx, padT + plotH + 5);
      }
    }

    canvas.addEventListener("mousemove", function (e) {
      if (!waveData || !waveData.channels || !waveData.channels.length) return;
      var rect = canvas.getBoundingClientRect();
      var cx = e.clientX - rect.left;
      var cy = e.clientY - rect.top;
      var plotW = Math.max(60, rect.width - PAD.L - PAD.R);
      var plotH = Math.max(60, rect.height - PAD.T - PAD.B);
      if (cx < PAD.L || cx > PAD.L + plotW || cy < PAD.T || cy > PAD.T + plotH) {
        hoverX = null;
        hideTip(tooltipEl);
        scheduleDraw();
        return;
      }
      hoverX = cx;
      var chIdx = Math.max(0, Math.min(waveData.channels.length - 1, Math.floor(((cy - PAD.T) / plotH) * waveData.channels.length)));
      var ch = waveData.channels[chIdx];
      var tFrac = (cx - PAD.L) / plotW;
      var sIdx = Math.max(0, Math.min(ch.values_uv.length - 1, Math.round(tFrac * (ch.values_uv.length - 1))));
      var tSec = (tFrac * Number(waveData.ep_dur || 4)).toFixed(2);
      var valUv = ch.values_uv[sIdx];
      var html = "<strong>" + ch.name + "</strong> @ " + tSec + " s<br/>" +
                 "Amp: <strong>" + Number(valUv).toFixed(1) + " µV</strong> · PTP: " + ch.ptp_uv + " µV";
      if (ch.step_uv_ms != null) html += " · Max Step: " + ch.step_uv_ms + " µV/ms";
      if (ch.flagged) html += "<br/><span style='color:#eb848e;'>Flagged: " + ch.flag_reason + "</span>";
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverX = null;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (newWave) {
        waveData = newWave || null;
        hoverX = null;
        scheduleDraw();
      },
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function createTrajectoryChart(canvas, tooltipEl, opts) {
    opts = opts || {};
    var dualAxis = Boolean(opts.dualAxis);
    var PAD = { L: 64, R: dualAxis ? 64 : 18, T: 28, B: 38 };
    var theme = "light";
    var data = null;
    var visibleSeries = null;
    var hoverBin = -1;
    var rafId = null;

    var LINE_PALETTES = {
      light: ["#2b78c5", "#3d9964", "#0d9488", "#5e6775", "#c44d56", "#1b4f72"],
      night: ["#6ea4de", "#68b08c", "#4fd1c5", "#a3b0c2", "#e06370", "#93c5fd"],
      dark: ["#6a8eb3", "#558f6e", "#4b948e", "#848b96", "#ad6168", "#8fb3d9"]
    };

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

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
      var th = getThemePalette(theme);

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
      var pal = LINE_PALETTES[theme] || LINE_PALETTES.light;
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
          ctx.beginPath();
          var rStarted = false;
          for (var rbi = 0; rbi < xs.length; rbi++) {
            if (arr[rbi] == null || !isFinite(arr[rbi])) continue;
            var eUp = (earr[rbi] != null && isFinite(earr[rbi])) ? earr[rbi] : 0;
            var rpx = toX(xs[rbi]);
            var rpy = padT + plotH - (((arr[rbi] + eUp) - yb[0]) / Math.max(1e-9, yb[1] - yb[0])) * plotH;
            if (!rStarted) { ctx.moveTo(rpx, rpy); rStarted = true; }
            else ctx.lineTo(rpx, rpy);
          }
          for (var rbi2 = xs.length - 1; rbi2 >= 0; rbi2--) {
            if (arr[rbi2] == null || !isFinite(arr[rbi2])) continue;
            var eDn = (earr[rbi2] != null && isFinite(earr[rbi2])) ? earr[rbi2] : 0;
            var rpx2 = toX(xs[rbi2]);
            var rpy2 = padT + plotH - (((arr[rbi2] - eDn) - yb[0]) / Math.max(1e-9, yb[1] - yb[0])) * plotH;
            ctx.lineTo(rpx2, rpy2);
          }
          if (rStarted) {
            ctx.closePath();
            ctx.fill();
          }
        }

        ctx.strokeStyle = col;
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        var penDown = false;
        for (var bi = 0; bi < xs.length; bi++) {
          var val = arr[bi];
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
        html += "<br/>" + lbl + ": <strong>" + (val != null ? Number(val).toFixed(3) : "—") + eStr + tUnit + "</strong>";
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

    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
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
      setVisibleSeries: function (visList) {
        visibleSeries = visList;
        scheduleDraw();
      },
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function createMicroTimelineChart(canvas, tooltipEl, opts) {
    opts = opts || {};
    var PAD = { L: 56, R: 14, T: 14, B: 30 };
    var theme = "light";
    var data = null;
    var hitBoxes = [];
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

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
      var th = getThemePalette(theme);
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
      var html = "<strong>" + hit.kind + " (" + ev.channel + ")</strong><br/>" +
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
    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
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
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function createDivergingBarChart(canvas, tooltipEl) {
    var PAD = { L: 138, R: 46, T: 16, B: 28 };
    var theme = "light";
    var items = [];
    var axisLabel = "Log Index";
    var hoverIdx = -1;
    var rowBoxes = [];
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(theme);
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
      var html = "<strong>" + it.label + "</strong><br/>" +
                 axisLabel + ": <strong>" + (it.value != null ? ((it.value >= 0 ? "+" : "") + it.value.toFixed(4)) : "—") + "</strong>";
      if (it.sub) html += "<br/>" + it.sub;
      showTip(tooltipEl, rect.width, rect.height, cx, cy, html);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverIdx = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    bindResize(canvas, scheduleDraw);

    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (newItems, labelTxt) {
        items = newItems || [];
        if (labelTxt) axisLabel = labelTxt;
        hoverIdx = -1;
        scheduleDraw();
      },
      setTheme: function (t) {
        theme = t;
        scheduleDraw();
      }
    };
  }

  function createRemRasterChart(canvas, tooltipEl, opts) {
    opts = opts || {};
    var PAD = { L: 58, R: 16, T: 26, B: 36 };
    var theme = "light";
    var data = null;
    var hitTicks = [];
    var hoverTick = -1;
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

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
      var th = getThemePalette(theme);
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

      // Rejected epoch rose bands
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
          "<strong>REM #" + ev.idx + "</strong> (" + ev.stage + ")<br/>" +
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

    bindResize(canvas, scheduleDraw);
    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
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
      setTheme: function (t) { theme = t; scheduleDraw(); }
    };
  }

  function createPolarPhaseChart(canvas, tooltipEl) {
    var theme = "light";
    var hist = null;
    var hoverBin = -1;
    var wedges = [];
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(theme);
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

      // Resultant MVL vector arrow
      if (hist.preferred_phase_deg != null && hist.mvl != null) {
        var prefRad = (Number(hist.preferred_phase_deg) - 90) * Math.PI / 180;
        var vecLen = Math.max(R * 0.16, Math.min(R, Number(hist.mvl) * R));
        var vx = cx + Math.cos(prefRad) * vecLen;
        var vy = cy + Math.sin(prefRad) * vecLen;
        ctx.strokeStyle = th.sage;
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(vx, vy);
        ctx.stroke();
        var headLen = 8;
        ctx.fillStyle = th.sage;
        ctx.beginPath();
        ctx.moveTo(vx, vy);
        ctx.lineTo(vx - headLen * Math.cos(prefRad - 0.45), vy - headLen * Math.sin(prefRad - 0.45));
        ctx.lineTo(vx - headLen * Math.cos(prefRad + 0.45), vy - headLen * Math.sin(prefRad + 0.45));
        ctx.closePath();
        ctx.fill();
      }

      // Cardinal phase labels
      ctx.fillStyle = th.fg;
      ctx.font = "700 10.5px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillText("0° Up-state", cx, cy - R - 7);
      ctx.textBaseline = "top";
      ctx.fillText("±180° Down-state", cx, cy + R + 7);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText("+90°", cx + R + 7, cy);
      ctx.textAlign = "right";
      ctx.fillText("-90°", cx - R - 7, cy);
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

    bindResize(canvas, scheduleDraw);
    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (newHist) { hist = newHist || null; hoverBin = -1; scheduleDraw(); },
      setTheme: function (t) { theme = t; scheduleDraw(); }
    };
  }

  function createGroupedBarChart(canvas, tooltipEl) {
    var PAD = { L: 46, R: 16, T: 28, B: 38 };
    var theme = "light";
    var items = [];
    var hoverIdx = -1;
    var barBoxes = [];
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(theme);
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
        yMax = Math.max(yMax, (items[k].lzc || 0) * 1.12, (items[k].spectral_entropy || 0) * 1.12);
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
        var y1 = toY(it.lzc || 0);
        var y2 = toY(it.spectral_entropy || 0);

        ctx.fillStyle = th.steelFill;
        ctx.strokeStyle = th.steel;
        ctx.lineWidth = (hoverIdx === i) ? 2 : 1.1;
        ctx.fillRect(gx - bw - 1, y1, bw, padT + plotH - y1);
        ctx.strokeRect(gx - bw - 1, y1, bw, padT + plotH - y1);

        ctx.fillStyle = th.sageFill;
        ctx.strokeStyle = th.sage;
        ctx.fillRect(gx + 1, y2, bw, padT + plotH - y2);
        ctx.strokeRect(gx + 1, y2, bw, padT + plotH - y2);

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
      showTip(tooltipEl, rect.width, rect.height, cx, cy,
        "<strong>" + it.channel + "</strong><br/>" +
        "LZC: <strong>" + it.lzc + "</strong> · PermEn: <strong>" + it.perm_entropy + "</strong><br/>" +
        "SpecEn: <strong>" + it.spectral_entropy + "</strong><br/>" +
        "Hjorth Mob: " + it.hjorth_mobility + " · Comp: " + it.hjorth_complexity);
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverIdx = -1;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    bindResize(canvas, scheduleDraw);
    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (newItems) { items = newItems || []; hoverIdx = -1; scheduleDraw(); },
      setTheme: function (t) { theme = t; scheduleDraw(); }
    };
  }

  function createWpliMatrixChart(canvas, tooltipEl) {
    var theme = "light";
    var channels = [];
    var matrix = [];
    var bandName = "Alpha";
    var multiPanels = null;
    var hoverCell = null;
    var gridGeoms = [];
    var rafId = null;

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

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function drawSinglePanel(ctx, th, p, boxX, boxY, boxW, boxH, panelIdx) {
      var chs = p.channels || [];
      var mat = p.matrix || [];
      var n = chs.length;
      if (!n || !mat.length) return;
      var isDiff = Boolean(p.diverging);
      var stops = isDiff ? DIV_STOPS : (WPLI_STOPS[theme] || WPLI_STOPS.light);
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
      var th = getThemePalette(theme);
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
        ctx.fillText("No wPLI matrix available", W / 2, H / 2);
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
      var prefix = hit.label ? (hit.label + "<br/>") : "";
      var metricLbl = hit.isDiff ? ("Δ " + formatBandTitle(hit.band) + " wPLI") : (formatBandTitle(hit.band) + " wPLI");
      showTip(tooltipEl, rect.width, rect.height, cx, cy,
        prefix + "<strong>" + hit.channels[row] + " ↔ " + hit.channels[col] + "</strong><br/>" +
        metricLbl + ": <strong>" + (row === col ? "—" : ((hit.isDiff && val > 0 ? "+" : "") + val.toFixed(4))) + "</strong>");
      scheduleDraw();
    });

    canvas.addEventListener("mouseleave", function () {
      hoverCell = null;
      hideTip(tooltipEl);
      scheduleDraw();
    });

    bindResize(canvas, scheduleDraw);
    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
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
      setTheme: function (t) { theme = t; scheduleDraw(); }
    };
  }

  function createPhysTraceChart(canvas, tooltipEl, opts) {
    opts = opts || {};
    var colorKey = opts.colorKey || "steel";
    var PAD = { L: 54, R: 16, T: 26, B: 34 };
    var theme = "light";
    var trace = null;
    var multiSeries = null;
    var multiUnit = "";
    var multiDur = 10;
    var hoverIdx = -1;
    var rafId = null;

    var PHYS_PAL = ["#0072B2", "#D55E00", "#009E73", "#334155", "#CC79A7"];

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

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
      var th = getThemePalette(theme);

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

      var legEntries = [];
      var legRows = 0;
      if (isMulti) {
        ctx.font = "700 10px sans-serif";
        var lx0 = padL;
        for (var si0 = 0; si0 < multiSeries.length; si0++) {
          var l0 = String(multiSeries[si0].label || ("Condition " + (si0 + 1)));
          var iw0 = 22 + ctx.measureText(l0).width;
          if (legEntries.length > 0 && lx0 + iw0 > padL + plotW) { legRows += 1; lx0 = padL; }
          legEntries.push({ lbl: l0, col: PHYS_PAL[si0 % PHYS_PAL.length], x: lx0, row: legRows });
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
          var mCol = PHYS_PAL[msi % PHYS_PAL.length];
          if (mEs.length === mXs.length) {
            ctx.fillStyle = hexToRgba(mCol, 0.16);
            ctx.beginPath();
            var rSt = false;
            for (var r1 = 0; r1 < mXs.length; r1++) {
              if (mYs[r1] == null || !isFinite(mYs[r1])) continue;
              var pxr = toX(mXs[r1]), pyr = toY(mYs[r1] + (mEs[r1] || 0));
              if (!rSt) { ctx.moveTo(pxr, pyr); rSt = true; } else ctx.lineTo(pxr, pyr);
            }
            for (var r2 = mXs.length - 1; r2 >= 0; r2--) {
              if (mYs[r2] == null || !isFinite(mYs[r2])) continue;
              ctx.lineTo(toX(mXs[r2]), toY(mYs[r2] - (mEs[r2] || 0)));
            }
            if (rSt) { ctx.closePath(); ctx.fill(); }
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
        ctx.beginPath();
        var segStarted = false;
        var lastX = null;
        for (var k = 0; k < xs.length; k++) {
          if (ys[k] == null || !isFinite(ys[k])) continue;
          var px = toX(xs[k]), py = toY(ys[k]);
          if (!segStarted) {
            ctx.moveTo(px, padT + plotH);
            ctx.lineTo(px, py);
            segStarted = true;
          } else {
            ctx.lineTo(px, py);
          }
          lastX = px;
        }
        if (segStarted && lastX !== null) {
          ctx.lineTo(lastX, padT + plotH);
          ctx.closePath();
          ctx.fill();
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
          html += "<br/>" + (ms.label || "Cond") + ": <strong>" + (v != null ? Number(v).toFixed(2) : "—") +
            (ev != null && isFinite(ev) ? (" ± " + Number(ev).toFixed(2)) : "") + " " + multiUnit + "</strong>";
        });
      } else {
        var val = trace.values ? trace.values[best] : null;
        html += "<br/>" + (trace.label || "Value") + ": <strong>" + (val != null ? Number(val).toFixed(2) + " " + (trace.unit || "") : "—") + "</strong>";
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

    bindResize(canvas, scheduleDraw);
    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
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
      setTheme: function (t) { theme = t; scheduleDraw(); }
    };
  }

  function createMultiSpectrogramChart(canvas, tooltipEl) {
    var theme = "light";
    var data = null;
    var panelBoxes = [];
    var offCanvas = document.createElement("canvas");
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(theme);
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
        var vmin = Number(p.vmin || 0), vmax = Number(p.vmax || 1);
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
        "<strong>" + (hit.panel.label || "Spectrogram") + "</strong><br/>" +
        tVal.toFixed(2) + " min · " + fVal.toFixed(1) + " Hz: <strong>" +
        (hit.panel.is_diff && dbv > 0 ? "+" : "") + dbv.toFixed(2) + " dB</strong>");
    });

    canvas.addEventListener("mouseleave", function () { hideTip(tooltipEl); });
    bindResize(canvas, scheduleDraw);
    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (newData) { data = newData || null; scheduleDraw(); },
      setTheme: function (t) { theme = t; scheduleDraw(); }
    };
  }

  function createBiomarkerComparisonChart(canvas, tooltipEl) {
    var theme = "light";
    var data = null;
    var showPaired = true;
    var dotHits = [];
    var barHits = [];
    var rafId = null;

    var PAL = {
      light: ["#0072B2", "#D55E00", "#009E73", "#334155", "#CC79A7", "#E69F00"],
      night: ["#6ea4de", "#f08c4b", "#68b08c", "#a3b0c2", "#d88cb6", "#f5b841"],
      dark: ["#6a8eb3", "#d47942", "#558f6e", "#848b96", "#b8769b", "#d9a038"]
    };

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        draw();
      });
    }

    function draw() {
      if (!canvas) return;
      var sz = setupCanvasSize(canvas);
      if (!sz) return;
      var ctx = sz.ctx, W = sz.W, H = sz.H;
      var th = getThemePalette(theme);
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
      var pal = PAL[theme] || PAL.light;

      var yMin = Infinity, yMax = -Infinity;
      conds.forEach(function (c) {
        var m = Number(c.mean), er = Number(c.err || 0);
        if (isFinite(m)) {
          if (m - er < yMin) yMin = m - er;
          if (m + er > yMax) yMax = m + er;
        }
        (c.points || []).forEach(function (pt) {
          var v = Number(pt.value);
          if (isFinite(v)) {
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
        var my = toY(Number(c2.mean));
        var topY = Math.min(my, baseLineY);
        var botY = Math.max(my, baseLineY);
        ctx.fillStyle = hexToRgba(col, 0.24);
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.6;
        ctx.fillRect(cx2 - barW * 0.5, topY, barW, Math.max(2, botY - topY));
        ctx.strokeRect(snapHalf(cx2 - barW * 0.5), snapHalf(topY), Math.round(barW), Math.max(2, Math.round(botY - topY)));

        barHits.push({ x0: cx2 - barW * 0.5, x1: cx2 + barW * 0.5, y0: padT, y1: padT + plotH, cond: c2 });

        var err = Number(c2.err || 0);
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
            "<strong>" + d.pt.participant + "</strong> (" + d.cond.label + ")<br/>" +
            (data.biomarker_label || "Value") + ": <strong>" + Number(d.pt.value).toFixed(3) + "</strong>" +
            (!data.within_subject ? ("<br/>Awakenings averaged: " + d.pt.n_awakenings) : ""));
          return;
        }
      }
      for (var j = 0; j < barHits.length; j++) {
        var b = barHits[j];
        if (cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1) {
          showTip(tooltipEl, rect.width, rect.height, cx, cy,
            "<strong>" + b.cond.label + "</strong><br/>Mean: <strong>" + Number(b.cond.mean).toFixed(3) + "</strong> (" +
            (data.err_label || "±SEM") + " " + Number(b.cond.err || 0).toFixed(3) + ")<br/>" +
            (data.within_subject ? (b.cond.n_awakenings + " awakenings") : (b.cond.n_participants + " participants · " + b.cond.n_awakenings + " awakenings")));
          return;
        }
      }
      hideTip(tooltipEl);
    });

    canvas.addEventListener("mouseleave", function () { hideTip(tooltipEl); });
    bindResize(canvas, scheduleDraw);
    registerExportHooks(canvas, {
      getTheme: function () { return theme; },
      setThemeRaw: function (t) { theme = t; },
      draw: draw
    });

    return {
      setData: function (newData, pairedFlag) {
        data = newData || null;
        if (pairedFlag !== undefined) showPaired = Boolean(pairedFlag);
        scheduleDraw();
      },
      setShowPaired: function (flag) { showPaired = Boolean(flag); scheduleDraw(); },
      setTheme: function (t) { theme = t; scheduleDraw(); }
    };
  }

  window.OneraPlots = {
    createHypnogramPlot: createHypnogramPlot,
    createPsdChart: createPsdChart,
    createBarChart: createBarChart,
    createTopomapStrip: createTopomapStrip,
    createTopoTimeline: createTopoTimeline,
    createSpectrogramChart: createSpectrogramChart,
    createMultiSpectrogramChart: createMultiSpectrogramChart,
    createEpochStripChart: createEpochStripChart,
    createEpochWaveformChart: createEpochWaveformChart,
    createTrajectoryChart: createTrajectoryChart,
    createMicroTimelineChart: createMicroTimelineChart,
    createDivergingBarChart: createDivergingBarChart,
    createRemRasterChart: createRemRasterChart,
    createPolarPhaseChart: createPolarPhaseChart,
    createGroupedBarChart: createGroupedBarChart,
    createWpliMatrixChart: createWpliMatrixChart,
    createPhysTraceChart: createPhysTraceChart,
    createBiomarkerComparisonChart: createBiomarkerComparisonChart,
    exportPng: exportPng
  };
})();
