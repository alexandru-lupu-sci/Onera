/**
 * @fileoverview Shared Canvas 2D plotting primitives, theme palettes,
 * 256-entry colormap LUTs, interactive top-badge marker manager, and
 * composite PNG exporter for all Onera Pre-Awakening visualizations.
 */
(function (global) {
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

  /** Return color tokens for `"light"`, `"night"`, or `"dark"` canvas themes. */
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
        bg: "#0a0f17",
        fg: "#e8edf5",
        muted: "#a3b0c2",
        grid: "rgba(136, 172, 218, 0.10)",
        frame: "#222e42",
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
        badgeBg: "rgba(10, 15, 23, 0.92)"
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

  /** Format seconds since midnight as zero-padded `HH:MM`. */
  function fmtClockHm(secSinceMidnight) {
    var s = ((Math.round(secSinceMidnight) % 86400) + 86400) % 86400;
    return pad2(Math.floor(s / 3600)) + ":" + pad2(Math.floor((s % 3600) / 60));
  }

  /** Normalize known EEG spindle band casing for plot labels. */
  function formatBandTitle(name) {
    var s = String(name || "").trim();
    if (!s) return "";
    if (s.toLowerCase() === "slow spindles") return "Slow Spindles";
    if (s.toLowerCase() === "fast spindles") return "Fast Spindles";
    return s;
  }

  /** Convert a 3- or 6-digit hex color string into an `rgba(...)` CSS color. */
  function hexToRgba(hex, alpha) {
    var h = String(hex || "#2b78c5").replace("#", "");
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var r = parseInt(h.slice(0, 2), 16) || 0;
    var g = parseInt(h.slice(2, 4), 16) || 0;
    var b = parseInt(h.slice(4, 6), 16) || 0;
    return "rgba(" + r + "," + g + "," + b + "," + alpha + ")";
  }

  /** Format seconds since midnight as zero-padded `HH:MM:SS`. */
  function fmtClockHms(secSinceMidnight) {
    var s = ((Math.round(secSinceMidnight) % 86400) + 86400) % 86400;
    return pad2(Math.floor(s / 3600)) + ":" + pad2(Math.floor((s % 3600) / 60)) + ":" + pad2(s % 60);
  }

  /** Escape HTML special characters (delegating to OneraCommon when available). */
  function escHtml(str) {
    if (global.OneraCommon && typeof global.OneraCommon.escHtml === "function") {
      return global.OneraCommon.escHtml(str);
    }
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /** Hide a floating plot tooltip element. */
  function hideTip(tip) {
    if (tip) tip.style.display = "none";
  }

  /** Show and position a floating HTML tooltip clamped inside `[6px, wrap - box - 6px]`. */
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

  /** Sync backing pixel dimensions to `devicePixelRatio` (capped at 3) and return `{ ctx, W, H }` in CSS px. */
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

  /** Observe container resizes (via ResizeObserver and window resize) to trigger redraws. */
  function bindResize(canvas, scheduleDraw) {
    if (typeof ResizeObserver !== "undefined" && canvas.parentElement) {
      var ro = new ResizeObserver(scheduleDraw);
      ro.observe(canvas.parentElement);
    }
    window.addEventListener("resize", scheduleDraw);
  }

  /** Choose a human-readable 1/2/5 * 10^k axis tick spacing for `span`. */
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

  /** Trace a rounded-corner rectangle path on `ctx` without stroking or filling. */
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
    ],
    cividis: [
      [0.00, [0, 32, 76]],
      [0.25, [65, 77, 107]],
      [0.50, [124, 123, 120]],
      [0.75, [188, 175, 111]],
      [1.00, [253, 234, 69]]
    ]
  };

  var LUT_CACHE = {};
  /** Build and cache a 256-entry RGB `Uint8Array` LUT (768 bytes) for `name`. */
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

  /** Decode a base64 ASCII payload into a raw `Uint8Array`. */
  function decodeBase64Bytes(b64) {
    var bin = atob(b64);
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  var exportHooksMap = typeof WeakMap !== "undefined" ? new WeakMap() : null;
  /** Attach `{ getTheme, setThemeRaw, draw, getExportLegend }` export hooks to `canvas`. */
  function registerExportHooks(canvas, hooks) {
    if (!canvas || !hooks) return;
    if (exportHooksMap) exportHooksMap.set(canvas, hooks);
    else canvas.__oneraExportHooks = hooks;
  }
  /** Retrieve export hooks previously registered for `canvas`. */
  function getExportHooks(canvas) {
    if (!canvas) return null;
    return exportHooksMap ? exportHooksMap.get(canvas) : canvas.__oneraExportHooks;
  }

  /** Own chart theme state, rAF redraw scheduling, resize observer, and export hooks. */
  function createChartRuntime(canvas, drawFn, extraHooks) {
    var theme = "light";
    var rafId = null;

    function scheduleDraw() {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        drawFn();
      });
    }

    function getTheme() { return theme; }
    function setThemeRaw(t) { theme = t; }
    function setTheme(t) {
      theme = t;
      scheduleDraw();
    }

    bindResize(canvas, scheduleDraw);

    var hooks = {
      getTheme: getTheme,
      setThemeRaw: setThemeRaw,
      draw: drawFn
    };
    if (extraHooks) {
      Object.keys(extraHooks).forEach(function (k) { hooks[k] = extraHooks[k]; });
    }
    registerExportHooks(canvas, hooks);

    return {
      getTheme: getTheme,
      setTheme: setTheme,
      scheduleDraw: scheduleDraw
    };
  }

  /** Render and wire the shared marker-rename popover for both hypnogram and timeline badges. */
  function openMarkerRenamePopover(opts) {
    var canvas = opts.canvas;
    var popoverEl = opts.popoverEl;
    var actionsEl = opts.actionsEl;
    var box = opts.box;
    if (!popoverEl || !canvas || !box) return;
    if (actionsEl) actionsEl.classList.add("hidden");
    var wrapRect = canvas.parentElement.getBoundingClientRect();
    var left = Math.max(8, Math.min(wrapRect.width - 270, box.cx - 130));
    var top = Math.max(8, box.y1 + 6);
    var pfx = opts.idPrefix || "_mk_ren";
    var inpId = pfx + "_inp";
    var allId = pfx + "_all";
    var cancelId = pfx + "_cancel";
    var saveId = pfx + "_save";

    popoverEl.style.left = Math.round(left) + "px";
    popoverEl.style.top = Math.round(top) + "px";
    popoverEl.innerHTML =
      "<div class='marker-rename-popover-title'>Rename Visual Marker</div>" +
      "<input type='text' class='text-input' id='" + inpId + "' value='' />" +
      "<label class='check-label is-popover'>" +
        "<input type='checkbox' id='" + allId + "' />" +
        "Apply to all \"" + String(box.origLabel || "").replace(/</g, "&lt;") + "\"" +
      "</label>" +
      "<div class='popover-actions'>" +
        "<button type='button' class='btn btn-sm' id='" + cancelId + "'>Cancel</button>" +
        "<button type='button' class='btn btn-sage btn-sm' id='" + saveId + "'>Save</button>" +
      "</div>";
    popoverEl.classList.remove("hidden");

    var inp = popoverEl.querySelector("#" + inpId);
    var allChk = popoverEl.querySelector("#" + allId);
    inp.value = box.dispLabel;
    inp.focus();
    inp.select();

    function commit() {
      var newVal = inp.value.trim();
      if (newVal && opts.onCommit) {
        opts.onCommit(newVal, Boolean(allChk && allChk.checked));
      }
      popoverEl.classList.add("hidden");
    }

    popoverEl.querySelector("#" + saveId).onclick = commit;
    popoverEl.querySelector("#" + cancelId).onclick = function () {
      popoverEl.classList.add("hidden");
    };
    inp.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); commit(); }
      else if (e.key === "Escape") { e.preventDefault(); popoverEl.classList.add("hidden"); }
    });
  }

  /** Manage interactive marker badge layout, hover actions, renames, hides, and export filtering. */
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
      openMarkerRenamePopover({
        canvas: canvas,
        popoverEl: popoverEl,
        actionsEl: actionsEl,
        box: box,
        idPrefix: "_tm_ren",
        onCommit: function (newVal, applyAll) {
          if (applyAll && allMarkers) {
            allMarkers.forEach(function (mk) {
              if (markerLabel(mk) === box.origLabel) st.renames[markerUid(mk)] = newVal;
            });
          } else {
            st.renames[box.uid] = newVal;
          }
          onChange();
          onRedraw();
        }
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
        // Clear per-recording hide/rename overrides whenever switching to another awakening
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
          // Push overlapping marker pills downward into collision-free stacked header rows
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

  /**
   * Export `canvas` to a PNG download, optionally re-rendering in another theme
   * (`"light"` default, `"night"`, `"dark"`, or `"current"`) and prepending
   * a composite header with title, subtitle, and wrapped legend items.
   */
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
        var fname = filename || "onera_plot.png";
        if (global.OneraCommon && typeof global.OneraCommon.downloadBlob === "function") {
          global.OneraCommon.downloadBlob(blob, fname);
          return;
        }
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = fname;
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
        octx.font = "600 15px 'Instrument Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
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

  global.OneraPlotsCore = {
    STAGE_Y: STAGE_Y,
    Y_LABELS: Y_LABELS,
    STAGE_COLORS: STAGE_COLORS,
    getThemePalette: getThemePalette,
    snapHalf: snapHalf,
    pad2: pad2,
    fmtClockHm: fmtClockHm,
    fmtClockHms: fmtClockHms,
    formatBandTitle: formatBandTitle,
    hexToRgba: hexToRgba,
    hideTip: hideTip,
    showTip: showTip,
    escHtml: escHtml,
    setupCanvasSize: setupCanvasSize,
    bindResize: bindResize,
    niceStep: niceStep,
    roundRectPath: roundRectPath,
    getColormapLut: getColormapLut,
    decodeBase64Bytes: decodeBase64Bytes,
    registerExportHooks: registerExportHooks,
    getExportHooks: getExportHooks,
    createChartRuntime: createChartRuntime,
    openMarkerRenamePopover: openMarkerRenamePopover,
    createTopMarkerManager: createTopMarkerManager,
    exportPng: exportPng
  };

  global.OneraPlots = global.OneraPlots || {};
  global.OneraPlots.exportPng = exportPng;
})(window);
