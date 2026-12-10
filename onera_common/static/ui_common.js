/* Shared Onera Frontend Primitives, Theme Engine, Widgets & Lifecycle.
 * Exports window.OneraCommon used across Onera Hub, SleepScorer, and PreAwakening. */
(function (global) {
  "use strict";

  var THEME_ORDER = ["light", "night", "dark"];
  var THEME_STORAGE_KEY = "onera-theme-v2";
  var THEME_TRANSITION_MS = 480;
  var THEME_TRANSITION_CLASS = "onera-theme-transition";
  var CANVAS_GHOST_CLASS = "onera-theme-canvas-ghost";

  var themeTransitionTimer = null;
  var themeTransitionRaf = 0;
  var themeTransitionSeq = 0;
  var activeCanvasGhosts = [];

  var bridgeThemeInFlight = false;
  var bridgeThemeSent = null;
  var bridgeThemeQueued = null;

  /**
   * Shorthand for document.getElementById(id).
   * @param {string} id DOM element ID.
   * @returns {HTMLElement|null}
   */
  function $(id) {
    return document.getElementById(id);
  }

  /**
   * Escape HTML special characters for safe innerHTML interpolation.
   * @param {*} s Input value (null/undefined coerces to "").
   * @returns {string}
   */
  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  /**
   * Fetch JSON from a backend endpoint, throwing Error(detail) on non-OK HTTP status.
   * @param {string} url Request URL.
   * @param {RequestInit} [opts] Optional fetch options.
   * @returns {Promise<*>}
   */
  function apiJson(url, opts) {
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          throw new Error((data && data.detail) || ("Request failed (" + res.status + ")"));
        }
        return data;
      });
    });
  }

  /**
   * Trigger a browser file download from an in-memory Blob.
   * @param {Blob} blob File content blob.
   * @param {string} filename Suggested download filename.
   */
  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Defer revocation so the browser/WebView finishes reading the object URL.
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /**
   * POST JSON to an export endpoint and download the returned binary attachment.
   * @param {string} url Export endpoint URL.
   * @param {Object} [payload] JSON request body.
   * @param {string} [fallbackName] Filename fallback if Content-Disposition lacks filename="...".
   * @param {string} [failLabel] Error message prefix on non-OK responses.
   * @returns {Promise<string>} Resolved download filename.
   */
  function downloadPostFile(url, payload, fallbackName, failLabel) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {})
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (d) {
          throw new Error((d && d.detail) || ((failLabel || "Download failed") + " (" + res.status + ")"));
        });
      }
      var cd = res.headers.get("Content-Disposition") || "";
      var fname = fallbackName || "download";
      var mStar = cd.match(/filename\*\s*=\s*utf-8''([^;\r\n]+)/i);
      if (mStar && mStar[1]) {
        var rawStar = mStar[1].trim().replace(/^"|"$/g, "");
        try {
          fname = decodeURIComponent(rawStar);
        } catch (err) {
          fname = rawStar;
        }
      } else {
        var mPlain = cd.match(/filename\s*=\s*"([^"]+)"/i) || cd.match(/filename\s*=\s*([^;\s]+)/i);
        if (mPlain && mPlain[1]) fname = mPlain[1];
      }
      return res.blob().then(function (blob) {
        downloadBlob(blob, fname);
        return fname;
      });
    });
  }

  /**
   * Validate a theme identifier against THEME_ORDER, defaulting to "light".
   * @param {string} theme Candidate theme name.
   * @returns {"light"|"night"|"dark"}
   */
  function normalizeTheme(theme) {
    return THEME_ORDER.indexOf(theme) >= 0 ? theme : "light";
  }

  /**
   * Resolve startup theme from URL `?theme=` override, then localStorage, else "light".
   * @returns {"light"|"night"|"dark"}
   */
  function detectInitialTheme() {
    try {
      var params = new URLSearchParams(window.location.search || "");
      var qTheme = params.get("theme");
      if (THEME_ORDER.indexOf(qTheme) >= 0) {
        try { localStorage.setItem(THEME_STORAGE_KEY, qTheme); } catch (e) {}
        return qTheme;
      }
      var saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (THEME_ORDER.indexOf(saved) >= 0) return saved;
    } catch (e) {}
    return "light";
  }

  /**
   * Return the next theme in THEME_ORDER ("light" -> "night" -> "dark" -> "light").
   * @param {string} current Current theme identifier.
   * @returns {"light"|"night"|"dark"}
   */
  function nextTheme(current) {
    var idx = THEME_ORDER.indexOf(normalizeTheme(current));
    return THEME_ORDER[(idx + 1) % THEME_ORDER.length];
  }

  /**
   * Cancel any in-flight canvas ghost animations and remove ghost elements from DOM.
   */
  function cleanupCanvasGhosts() {
    for (var i = 0; i < activeCanvasGhosts.length; i++) {
      var rec = activeCanvasGhosts[i];
      if (rec.anim) {
        try { rec.anim.cancel(); } catch (e) {}
        rec.anim = null;
      }
      if (rec.ghost && rec.ghost.parentNode) {
        try { rec.ghost.parentNode.removeChild(rec.ghost); } catch (e) {}
      }
    }
    activeCanvasGhosts = [];
  }

  /**
   * Snapshot currently visible canvases into overlay ghost canvases before theme flip/redraw.
   * Composites any mid-fade active ghost on top so rapid spam-clicks crossfade seamlessly.
   * @returns {Array<{source: HTMLCanvasElement, ghost: HTMLCanvasElement, anim: Animation|null}>}
   */
  function snapshotVisibleCanvases() {
    var prevGhostByCanvas = typeof WeakMap !== "undefined" ? new WeakMap() : null;
    for (var g = 0; g < activeCanvasGhosts.length; g++) {
      var prevRec = activeCanvasGhosts[g];
      if (prevGhostByCanvas && prevRec.ghost && prevRec.source) {
        var op = 0;
        try {
          op = parseFloat(global.getComputedStyle(prevRec.ghost).opacity);
        } catch (e) {
          op = 0;
        }
        if (isFinite(op) && op > 0.01) {
          prevGhostByCanvas.set(prevRec.source, { ghost: prevRec.ghost, opacity: op });
        }
      }
      if (prevRec.anim) {
        try { prevRec.anim.cancel(); } catch (e) {}
        prevRec.anim = null;
      }
      if (prevRec.ghost && prevRec.ghost.parentNode) {
        try { prevRec.ghost.parentNode.removeChild(prevRec.ghost); } catch (e) {}
      }
    }
    activeCanvasGhosts = [];

    var canvases = document.querySelectorAll("canvas:not(." + CANVAS_GHOST_CLASS + ")");
    var vh = global.innerHeight || document.documentElement.clientHeight || 1200;
    for (var i = 0; i < canvases.length; i++) {
      var c = canvases[i];
      if (!c || c.width <= 0 || c.height <= 0 || c.offsetWidth <= 0 || c.offsetHeight <= 0) continue;
      var parent = c.parentElement;
      if (!parent) continue;
      var parentPos = "";
      try {
        parentPos = global.getComputedStyle(parent).position;
      } catch (e) {
        parentPos = "";
      }
      if (!parentPos || parentPos === "static") continue;

      var rect = c.getBoundingClientRect();
      if (rect.bottom < -100 || rect.top > vh + 100) continue;

      var ghost = document.createElement("canvas");
      ghost.className = CANVAS_GHOST_CLASS;
      ghost.setAttribute("aria-hidden", "true");
      ghost.width = c.width;
      ghost.height = c.height;
      ghost.style.left = c.offsetLeft + "px";
      ghost.style.top = c.offsetTop + "px";
      ghost.style.width = c.offsetWidth + "px";
      ghost.style.height = c.offsetHeight + "px";
      ghost.style.opacity = "1";

      try {
        var gctx = ghost.getContext("2d");
        if (!gctx) continue;
        gctx.drawImage(c, 0, 0);
        if (prevGhostByCanvas && prevGhostByCanvas.has(c)) {
          var prevInfo = prevGhostByCanvas.get(c);
          gctx.save();
          gctx.globalAlpha = Math.max(0, Math.min(1, prevInfo.opacity));
          gctx.drawImage(prevInfo.ghost, 0, 0, ghost.width, ghost.height);
          gctx.restore();
        }
      } catch (e) {
        continue;
      }

      parent.appendChild(ghost);
      activeCanvasGhosts.push({ source: c, ghost: ghost, anim: null });
    }
    return activeCanvasGhosts;
  }

  /**
   * Clean up transition class and canvas ghosts once the active transition sequence finishes.
   * @param {number} seq Monotonic transition sequence ID.
   */
  function finishThemeTransition(seq) {
    if (seq !== themeTransitionSeq) return;
    if (themeTransitionTimer) {
      clearTimeout(themeTransitionTimer);
      themeTransitionTimer = null;
    }
    if (themeTransitionRaf) {
      cancelAnimationFrame(themeTransitionRaf);
      themeTransitionRaf = 0;
    }
    document.documentElement.classList.remove(THEME_TRANSITION_CLASS);
    cleanupCanvasGhosts();
  }

  /**
   * Flush a serialized pywebview notify_theme RPC, coalescing intermediate rapid clicks.
   * @param {"light"|"night"|"dark"} theme Target theme identifier.
   */
  function flushBridgeTheme(theme) {
    if (!global.pywebview || !global.pywebview.api || typeof global.pywebview.api.notify_theme !== "function") {
      bridgeThemeInFlight = false;
      bridgeThemeQueued = null;
      return;
    }
    if (theme === bridgeThemeSent) {
      bridgeThemeInFlight = false;
      return;
    }
    bridgeThemeInFlight = true;
    bridgeThemeSent = theme;
    var p;
    try {
      p = Promise.resolve(global.pywebview.api.notify_theme(theme));
    } catch (e) {
      bridgeThemeSent = null;
      bridgeThemeInFlight = false;
      return;
    }
    p.catch(function () {
      bridgeThemeSent = null;
    }).then(function () {
      bridgeThemeInFlight = false;
      if (bridgeThemeQueued !== null) {
        var next = bridgeThemeQueued;
        bridgeThemeQueued = null;
        if (next !== bridgeThemeSent) {
          flushBridgeTheme(next);
        }
      }
    });
  }

  /**
   * Notify Hub pywebview bridge of a local theme change without queuing redundant RPCs.
   * @param {"light"|"night"|"dark"} theme Target theme identifier.
   */
  function notifyBridgeTheme(theme) {
    if (!global.pywebview || !global.pywebview.api || typeof global.pywebview.api.notify_theme !== "function") {
      return;
    }
    if (bridgeThemeInFlight) {
      bridgeThemeQueued = theme;
      return;
    }
    flushBridgeTheme(theme);
  }

  /**
   * Apply a theme to `<html>` (`data-theme` and `.dark`/`.night` classes) and optionally persist/animate it.
   * @param {string} theme Target theme identifier.
   * @param {boolean} [persist] Save to localStorage and notify Hub pywebview bridge.
   * @param {boolean} [fromHub] True when pushed from Hub to prevent pywebview echo loops.
   * @param {{animate?: boolean, onThemeApplied?: function(string): void}} [opts] Transition & callback options.
   * @returns {"light"|"night"|"dark"} Normalized applied theme.
   */
  function applyThemeDom(theme, persist, fromHub, opts) {
    var cfg = opts || {};
    var norm = normalizeTheme(theme);
    var root = document.documentElement;
    var changed = root.dataset.theme !== norm;

    if (Boolean(cfg.animate) && changed) {
      themeTransitionSeq += 1;
      var seq = themeTransitionSeq;
      if (themeTransitionTimer) {
        clearTimeout(themeTransitionTimer);
        themeTransitionTimer = null;
      }
      if (themeTransitionRaf) {
        cancelAnimationFrame(themeTransitionRaf);
        themeTransitionRaf = 0;
      }

      var ghosts = snapshotVisibleCanvases();

      // Force synchronous style resolution before flipping theme so CSS transitions have a committed start state.
      // Keep the class in place if already mid-transition so CSS retargets smoothly from live interpolated values.
      if (!root.classList.contains(THEME_TRANSITION_CLASS)) {
        root.classList.add(THEME_TRANSITION_CLASS);
        void root.offsetWidth;
      }

      root.dataset.theme = norm;
      root.classList.toggle("dark", norm === "dark");
      root.classList.toggle("night", norm === "night");

      if (typeof cfg.onThemeApplied === "function") {
        cfg.onThemeApplied(norm);
      }

      // Register ghost fade rAF after onThemeApplied so canvas redraw rAFs execute first on frame 1.
      if (ghosts.length) {
        themeTransitionRaf = requestAnimationFrame(function () {
          themeTransitionRaf = 0;
          if (seq !== themeTransitionSeq) return;
          for (var i = 0; i < ghosts.length; i++) {
            var rec = ghosts[i];
            if (!rec.ghost || !rec.ghost.parentNode) continue;
            if (typeof rec.ghost.animate === "function") {
              try {
                rec.anim = rec.ghost.animate(
                  [{ opacity: 1 }, { opacity: 0 }],
                  { duration: THEME_TRANSITION_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
                );
              } catch (e) {
                rec.ghost.style.opacity = "0";
              }
            } else {
              rec.ghost.style.transition = "opacity " + THEME_TRANSITION_MS + "ms cubic-bezier(0.22, 1, 0.36, 1)";
              void rec.ghost.offsetWidth;
              rec.ghost.style.opacity = "0";
            }
          }
        });
      }

      themeTransitionTimer = setTimeout(function () {
        finishThemeTransition(seq);
      }, THEME_TRANSITION_MS + 60);
    } else {
      if (changed) {
        themeTransitionSeq += 1;
        if (themeTransitionTimer) {
          clearTimeout(themeTransitionTimer);
          themeTransitionTimer = null;
        }
        if (themeTransitionRaf) {
          cancelAnimationFrame(themeTransitionRaf);
          themeTransitionRaf = 0;
        }
        root.classList.remove(THEME_TRANSITION_CLASS);
        cleanupCanvasGhosts();
      }
      root.dataset.theme = norm;
      root.classList.toggle("dark", norm === "dark");
      root.classList.toggle("night", norm === "night");

      if (typeof cfg.onThemeApplied === "function") {
        cfg.onThemeApplied(norm);
      }
    }

    if (persist) {
      try { localStorage.setItem(THEME_STORAGE_KEY, norm); } catch (e) {}
      // Skip notify_theme when pushed from Hub/pywebview to avoid circular sync loops.
      if (!fromHub) {
        notifyBridgeTheme(norm);
      }
    }
    return norm;
  }

  /**
   * Check whether running inside a pywebview window exposing native fullscreen control.
   * @returns {boolean}
   */
  function hasNativeFs() {
    return Boolean(window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_fullscreen === "function");
  }

  /**
   * Maintain a client-presence SSE stream for standalone browser auto-exit.
   * Reconnects after 1500 ms on unexpected socket closure and closes cleanly on page unload.
   * @param {string} [url] SSE endpoint (defaults to "/api/lifecycle").
   * @returns {{close: function(): void}}
   */
  function bindLifecycle(url) {
    var lifecycleUrl = url || "/api/lifecycle";
    var lifecycleSource = null;
    var lifecycleUnloading = false;
    var lifecycleRetryTimer = null;

    function closeLifecycle() {
      lifecycleUnloading = true;
      if (lifecycleRetryTimer) {
        clearTimeout(lifecycleRetryTimer);
        lifecycleRetryTimer = null;
      }
      if (lifecycleSource) {
        try { lifecycleSource.close(); } catch (e) {}
        lifecycleSource = null;
      }
    }

    function connectLifecycle() {
      if (lifecycleUnloading || typeof EventSource === "undefined") return;
      if (lifecycleSource) {
        try { lifecycleSource.close(); } catch (e) {}
      }
      try {
        lifecycleSource = new EventSource(lifecycleUrl);
        lifecycleSource.onerror = function () {
          if (lifecycleUnloading) return;
          if (lifecycleSource && lifecycleSource.readyState === EventSource.CLOSED && !lifecycleRetryTimer) {
            lifecycleRetryTimer = setTimeout(function () {
              lifecycleRetryTimer = null;
              connectLifecycle();
            }, 1500);
          }
        };
      } catch (e) {}
    }

    connectLifecycle();
    window.addEventListener("pagehide", closeLifecycle);
    window.addEventListener("beforeunload", closeLifecycle);
    return { close: closeLifecycle };
  }

  /**
   * Mount a searchable single-select dropdown widget inside `containerEl`.
   * @param {HTMLElement} containerEl Host container element (contents replaced).
   * @param {function(string): void} [onSelect] Invoked when the user selects an option.
   * @param {Object} [opts] Optional labels (`arrowClass`, `searchPlaceholder`, `emptyText`, `emptyTriggerText`).
   * @returns {{setOptions: function(string[], string=): void, getValue: function(): string}}
   */
  function createComboBox(containerEl, onSelect, opts) {
    var cfg = opts || {};
    var options = [];
    var value = "";
    var open = false;

    var trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "onera-combobox-trigger";
    var triggerText = document.createElement("span");
    triggerText.style.overflow = "hidden";
    triggerText.style.textOverflow = "ellipsis";
    triggerText.style.whiteSpace = "nowrap";
    var arrow = document.createElement("span");
    if (cfg.arrowClass) arrow.className = cfg.arrowClass;
    arrow.textContent = "▾";
    trigger.appendChild(triggerText);
    trigger.appendChild(arrow);

    var menu = document.createElement("div");
    menu.className = "onera-combobox-menu hidden";
    var searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "text-input";
    searchInput.placeholder = cfg.searchPlaceholder || "Search recordings...";
    var listEl = document.createElement("div");
    listEl.className = "onera-combobox-list";
    menu.appendChild(searchInput);
    menu.appendChild(listEl);

    containerEl.innerHTML = "";
    containerEl.appendChild(trigger);
    containerEl.appendChild(menu);

    function renderList() {
      var q = searchInput.value.trim().toLowerCase();
      listEl.innerHTML = "";
      var matched = options.filter(function (opt) { return !q || opt.toLowerCase().indexOf(q) >= 0; });
      if (!matched.length) {
        var empty = document.createElement("div");
        empty.style.padding = "6px 8px";
        empty.style.fontSize = "12px";
        empty.style.color = "var(--onera-muted)";
        empty.textContent = cfg.emptyText || "No matching recordings";
        listEl.appendChild(empty);
        return;
      }
      matched.forEach(function (opt) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "onera-combobox-item" + (opt === value ? " is-selected" : "");
        btn.textContent = opt;
        btn.onclick = function () {
          value = opt;
          triggerText.textContent = opt;
          closeMenu();
          if (onSelect) onSelect(opt);
        };
        listEl.appendChild(btn);
      });
    }

    function openMenu() {
      if (!options.length) return;
      open = true;
      searchInput.value = "";
      renderList();
      menu.classList.remove("hidden");
      searchInput.focus();
    }

    function closeMenu() {
      open = false;
      menu.classList.add("hidden");
    }

    trigger.onclick = function (e) {
      e.stopPropagation();
      if (open) closeMenu();
      else openMenu();
    };
    searchInput.oninput = renderList;
    searchInput.onclick = function (e) { e.stopPropagation(); };
    document.addEventListener("click", function (e) {
      if (open && !containerEl.contains(e.target)) closeMenu();
    });

    return {
      setOptions: function (optsList, selectedVal) {
        options = (optsList || []).slice();
        value = selectedVal && options.indexOf(selectedVal) >= 0 ? selectedVal : (options[0] || "");
        triggerText.textContent = value || (cfg.emptyTriggerText || "(None)");
        trigger.disabled = options.length === 0;
        closeMenu();
      },
      setValue: function (val) {
        if (val && options.indexOf(val) >= 0) {
          value = val;
          triggerText.textContent = value;
        }
        closeMenu();
      },
      getValue: function () { return value; }
    };
  }

  /**
   * Mount a chip-based searchable multi-select widget inside `containerEl`.
   * @param {HTMLElement} containerEl Host container element (contents replaced).
   * @param {function(string[]): void} [onChange] Invoked with selected values on add/remove.
   * @param {Object|string} [optsOrPlaceholder] Config object or search placeholder string.
   * @returns {{setOptions: function(string[], string[]=): void, setSelected: function(string[]): void, getSelected: function(): string[], getValues: function(): string[]}}
   */
  function createMultiSelect(containerEl, onChange, optsOrPlaceholder) {
    var cfg = typeof optsOrPlaceholder === "string"
      ? { searchPlaceholder: optsOrPlaceholder }
      : (optsOrPlaceholder || {});
    var allOptions = [];
    var selected = [];
    var menuOpen = false;

    var box = document.createElement("div");
    box.className = "onera-ms-box";

    var menu = document.createElement("div");
    menu.className = "onera-combobox-menu hidden";
    var search = document.createElement("input");
    search.type = "text";
    search.className = "text-input";
    search.placeholder = cfg.searchPlaceholder || "Filter items...";
    var listEl = document.createElement("div");
    listEl.className = "onera-combobox-list";
    menu.appendChild(search);
    menu.appendChild(listEl);

    containerEl.innerHTML = "";
    containerEl.appendChild(box);
    containerEl.appendChild(menu);

    function renderBox() {
      box.innerHTML = "";
      selected.forEach(function (val) {
        var chip = document.createElement("span");
        chip.className = "onera-ms-chip";
        var lbl = document.createElement("span");
        lbl.textContent = val;
        var rm = document.createElement("button");
        rm.type = "button";
        rm.textContent = "×";
        rm.title = "Remove " + val;
        rm.onclick = function (e) {
          e.stopPropagation();
          selected = selected.filter(function (v) { return v !== val; });
          renderBox();
          if (menuOpen) renderMenu();
          if (onChange) onChange(selected.slice());
        };
        chip.appendChild(lbl);
        chip.appendChild(rm);
        box.appendChild(chip);
      });
      var addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "onera-ms-add";
      addBtn.textContent = "+ Add";
      addBtn.onclick = function (e) {
        e.stopPropagation();
        if (menuOpen) closeMenu();
        else openMenu();
      };
      box.appendChild(addBtn);
    }

    function renderMenu() {
      var q = search.value.trim().toLowerCase();
      listEl.innerHTML = "";
      var remaining = allOptions.filter(function (o) {
        return selected.indexOf(o) < 0 && (!q || o.toLowerCase().indexOf(q) >= 0);
      });
      if (!remaining.length) {
        var empty = document.createElement("div");
        empty.style.padding = "5px 8px";
        empty.style.fontSize = cfg.emptyFontSize || "11.5px";
        empty.style.color = "var(--onera-muted)";
        empty.textContent = allOptions.length
          ? (cfg.emptyRemainingText || "No remaining items")
          : (cfg.emptyAllText || "No items");
        listEl.appendChild(empty);
        return;
      }
      remaining.forEach(function (opt) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "onera-combobox-item";
        btn.textContent = opt;
        btn.onclick = function (e) {
          e.stopPropagation();
          if (selected.indexOf(opt) < 0) selected.push(opt);
          renderBox();
          renderMenu();
          if (onChange) onChange(selected.slice());
        };
        listEl.appendChild(btn);
      });
    }

    function openMenu() {
      menuOpen = true;
      search.value = "";
      renderMenu();
      menu.classList.remove("hidden");
      search.focus();
    }

    function closeMenu() {
      menuOpen = false;
      menu.classList.add("hidden");
    }

    search.oninput = renderMenu;
    search.onclick = function (e) { e.stopPropagation(); };
    document.addEventListener("click", function (e) {
      if (menuOpen && !containerEl.contains(e.target)) closeMenu();
    });

    return {
      setOptions: function (optsList, selList) {
        allOptions = (optsList || []).slice();
        selected = (selList || []).filter(function (v) { return allOptions.indexOf(v) >= 0; });
        renderBox();
        if (cfg.closeOnSetOptions) closeMenu();
        else if (menuOpen) renderMenu();
      },
      setSelected: function (selList) {
        selected = (selList || []).filter(function (v) { return allOptions.indexOf(v) >= 0; });
        renderBox();
        if (menuOpen) renderMenu();
      },
      getSelected: function () { return selected.slice(); },
      getValues: function () { return selected.slice(); }
    };
  }

  /**
   * Suppress WebView2's automatic initial focus ring on window startup/activation
   * until the user explicitly navigates via keyboard Tab, preserving :focus-visible.
   */
  function installInitialFocusGuard() {
    var root = document.documentElement;
    if (!root || root.dataset.oneraFocusGuardInstalled === "1") return;
    root.dataset.oneraFocusGuardInstalled = "1";

    var SUPPRESS_CLASS = "onera-suppress-initial-focus";
    var hasKeyboardNav = false;
    var hasPointerInteraction = false;

    root.classList.add(SUPPRESS_CLASS);

    function blurInitialAutoFocus(target) {
      if (hasKeyboardNav || hasPointerInteraction) return;
      var el = (target && target !== global && target !== document) ? target : document.activeElement;
      if (el && el !== document.body && el !== root && typeof el.blur === "function") {
        try {
          el.blur();
        } catch (e) {}
      }
    }

    document.addEventListener("keydown", function (ev) {
      if (ev && ev.key === "Tab") {
        hasKeyboardNav = true;
        root.classList.remove(SUPPRESS_CLASS);
      }
    }, true);

    function markPointerInteraction() {
      hasPointerInteraction = true;
    }

    document.addEventListener("pointerdown", markPointerInteraction, true);
    document.addEventListener("mousedown", markPointerInteraction, true);

    document.addEventListener("focusin", function (ev) {
      if (!hasKeyboardNav && !hasPointerInteraction) {
        blurInitialAutoFocus(ev.target);
      }
    }, true);

    global.addEventListener("focus", function () {
      if (!hasKeyboardNav && !hasPointerInteraction) {
        blurInitialAutoFocus();
        if (typeof global.requestAnimationFrame === "function") {
          global.requestAnimationFrame(function () {
            if (!hasKeyboardNav && !hasPointerInteraction) {
              blurInitialAutoFocus();
            }
          });
        }
      }
    });

    blurInitialAutoFocus();
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () {
        blurInitialAutoFocus();
      });
    }
    global.addEventListener("load", function () {
      blurInitialAutoFocus();
    });
    global.addEventListener("pywebviewready", function () {
      blurInitialAutoFocus();
    });
  }

  var _safetyModalEl = null;
  var _safetyResolve = null;
  var _confirmModalEl = null;
  var _confirmResolve = null;

  /**
   * Return true while a shared safety or confirmation modal is open.
   * @returns {boolean}
   */
  function isSafetyModalOpen() {
    var sOpen = Boolean(_safetyModalEl && !_safetyModalEl.classList.contains("hidden"));
    var cOpen = Boolean(_confirmModalEl && !_confirmModalEl.classList.contains("hidden"));
    return sOpen || cOpen;
  }

  function closeSafetyModal(choice) {
    if (_safetyModalEl) _safetyModalEl.classList.add("hidden");
    var res = _safetyResolve;
    _safetyResolve = null;
    if (res) res(choice);
  }

  function ensureSafetyModal() {
    if (_safetyModalEl) return _safetyModalEl;
    var backdrop = document.createElement("div");
    backdrop.id = "onera_safety_modal";
    backdrop.className = "onera-modal-backdrop is-safety-modal hidden";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-labelledby", "onera_safety_title");
    backdrop.innerHTML =
      "<div class='onera-card onera-modal-card'>" +
        "<div class='onera-modal-head'>" +
          "<h3 id='onera_safety_title'>Export Safety Warning</h3>" +
          "<button type='button' id='onera_safety_close_btn' class='btn onera-modal-close' title='Cancel (Esc)'>✕</button>" +
        "</div>" +
        "<div id='onera_safety_body' class='onera-modal-body'></div>" +
        "<div class='onera-modal-footer'>" +
          "<button type='button' id='onera_safety_cancel_btn' class='btn'>Cancel</button>" +
          "<button type='button' id='onera_safety_subfolder_btn' class='btn btn-sage'>Save to \"onera_exports\" Subfolder</button>" +
          "<button type='button' id='onera_safety_overwrite_btn' class='btn btn-coral'>Overwrite Anyway</button>" +
        "</div>" +
      "</div>";
    document.body.appendChild(backdrop);

    backdrop.querySelector("#onera_safety_close_btn").onclick = function () { closeSafetyModal("cancel"); };
    backdrop.querySelector("#onera_safety_cancel_btn").onclick = function () { closeSafetyModal("cancel"); };
    backdrop.querySelector("#onera_safety_subfolder_btn").onclick = function () { closeSafetyModal("subfolder"); };
    backdrop.querySelector("#onera_safety_overwrite_btn").onclick = function () { closeSafetyModal("overwrite"); };
    backdrop.addEventListener("click", function (e) {
      if (e.target === backdrop) closeSafetyModal("cancel");
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && _safetyModalEl && !_safetyModalEl.classList.contains("hidden")) {
        e.preventDefault();
        e.stopPropagation();
        closeSafetyModal("cancel");
      }
    }, true);

    _safetyModalEl = backdrop;
    return backdrop;
  }

  /**
   * Prompt user when export target matches input/markers folders or existing files.
   * @param {Object} checkRes Result from `/api/export/check` or `/api/study/export/check`.
   * @returns {Promise<"cancel"|"subfolder"|"overwrite">}
   */
  function confirmExportSafety(checkRes) {
    var modal = ensureSafetyModal();
    if (_safetyResolve) closeSafetyModal("cancel");

    var res = checkRes || {};
    var srcList = res.source_file_collisions || [];
    var existingList = res.existing_files || [];
    var matchedDirs = res.matched_input_dirs || [];
    var sameAsInput = Boolean(res.same_as_input);
    var isDanger = srcList.length > 0 || sameAsInput || res.severity === "danger";

    var titleEl = modal.querySelector("#onera_safety_title");
    var bodyEl = modal.querySelector("#onera_safety_body");
    var owBtn = modal.querySelector("#onera_safety_overwrite_btn");
    var subBtn = modal.querySelector("#onera_safety_subfolder_btn");

    if (titleEl) {
      titleEl.textContent = srcList.length
        ? "Original Source File Collision"
        : (sameAsInput ? "Output Folder Matches Input Folder" : "Existing Export File(s) Will Be Overwritten");
    }

    var srcSet = {};
    for (var si = 0; si < srcList.length; si++) {
      srcSet[srcList[si]] = true;
    }

    var msgs = [];
    if (srcList.length) {
      msgs.push("<strong>Danger:</strong> The export filename matches an original loaded input/marker file. Overwriting it could permanently alter your experimental data.");
    }
    if (sameAsInput) {
      var dirLbls = matchedDirs.length ? matchedDirs.join(" / ") : "the loaded input folder";
      msgs.push(
        "<strong>Input Folder Match:</strong> The selected output folder is the same folder as <strong>" +
        escHtml(dirLbls) +
        "</strong> — saving here risks overwriting your original experimental data whenever exported filenames match existing files (such as <code>.vmrk</code>, <code>.Markers</code>, or existing exports)."
      );
    }
    if (existingList.length && !srcList.length) {
      msgs.push("<strong>Overwrite Warning:</strong> " + existingList.length + " file(s) with the same name already exist in the destination folder and will be replaced.");
    } else if (existingList.length > srcList.length) {
      msgs.push("Additional existing file(s) in this folder will also be overwritten.");
    }

    var filesHtml = "";
    if (existingList.length) {
      filesHtml =
        "<div><strong>Colliding file(s):</strong></div>" +
        "<div class='onera-safety-filelist'>" +
        existingList.map(function (fn) {
          var isSrc = Boolean(srcSet[fn]);
          var badgeCls = isSrc ? "is-danger" : "is-warn";
          var badgeTxt = isSrc ? "ORIGINAL SOURCE FILE" : "EXISTING FILE";
          return "<div class='onera-safety-file-item'>" +
            "<span class='onera-safety-file-name'>" + escHtml(fn) + "</span>" +
            "<span class='onera-safety-badge " + badgeCls + "'>" + badgeTxt + "</span>" +
          "</div>";
        }).join("") +
        "</div>";
    }

    var safeSub = res.safe_subfolder || "";
    var safeHtml = safeSub
      ? ("<div><strong>Safe redirect path:</strong><code class='onera-safety-path'>" + escHtml(safeSub) + "</code></div>")
      : "";

    bodyEl.innerHTML =
      "<div class='onera-safety-banner " + (isDanger ? "is-danger" : "is-warn") + "'>" +
        msgs.join("<br />") +
      "</div>" +
      "<div><strong>Selected output folder:</strong><code class='onera-safety-path'>" + escHtml(res.output_dir || ".") + "</code></div>" +
      filesHtml +
      safeHtml;

    if (owBtn) {
      owBtn.textContent = existingList.length ? "Overwrite Anyway" : "Save Here Anyway";
    }
    if (subBtn) {
      subBtn.classList.toggle("hidden", !safeSub);
    }

    modal.classList.remove("hidden");
    return new Promise(function (resolve) {
      _safetyResolve = resolve;
      if (subBtn && !subBtn.classList.contains("hidden")) {
        try { subBtn.focus(); } catch (e) {}
      }
    });
  }

  function closeConfirmModal(confirmed) {
    if (_confirmModalEl) _confirmModalEl.classList.add("hidden");
    var res = _confirmResolve;
    _confirmResolve = null;
    if (res) res(Boolean(confirmed));
  }

  function ensureConfirmModal() {
    if (_confirmModalEl) return _confirmModalEl;
    var backdrop = document.createElement("div");
    backdrop.id = "onera_confirm_modal";
    backdrop.className = "onera-modal-backdrop is-safety-modal hidden";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.setAttribute("aria-labelledby", "onera_confirm_title");
    backdrop.innerHTML =
      "<div class='onera-card onera-modal-card is-compact'>" +
        "<div class='onera-modal-head'>" +
          "<h3 id='onera_confirm_title'>Confirm Action</h3>" +
          "<button type='button' id='onera_confirm_close_btn' class='btn onera-modal-close' title='Cancel (Esc)'>✕</button>" +
        "</div>" +
        "<div id='onera_confirm_body' class='onera-modal-body'></div>" +
        "<div class='onera-modal-footer'>" +
          "<button type='button' id='onera_confirm_cancel_btn' class='btn'>Cancel</button>" +
          "<button type='button' id='onera_confirm_ok_btn' class='btn btn-coral'>Continue</button>" +
        "</div>" +
      "</div>";
    document.body.appendChild(backdrop);

    backdrop.querySelector("#onera_confirm_close_btn").onclick = function () { closeConfirmModal(false); };
    backdrop.querySelector("#onera_confirm_cancel_btn").onclick = function () { closeConfirmModal(false); };
    backdrop.querySelector("#onera_confirm_ok_btn").onclick = function () { closeConfirmModal(true); };
    backdrop.addEventListener("click", function (e) {
      if (e.target === backdrop) closeConfirmModal(false);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && _confirmModalEl && !_confirmModalEl.classList.contains("hidden")) {
        e.preventDefault();
        e.stopPropagation();
        closeConfirmModal(false);
      }
    }, true);

    _confirmModalEl = backdrop;
    return backdrop;
  }

  /**
   * Show a clean confirmation modal for destructive/unsaved-work actions.
   * @param {{title?: string, message: string, severity?: "warn"|"danger", confirmText?: string, cancelText?: string}} opts
   * @returns {Promise<boolean>}
   */
  function confirmAction(opts) {
    var cfg = opts || {};
    var modal = ensureConfirmModal();
    if (_confirmResolve) closeConfirmModal(false);

    var titleEl = modal.querySelector("#onera_confirm_title");
    var bodyEl = modal.querySelector("#onera_confirm_body");
    var cancelBtn = modal.querySelector("#onera_confirm_cancel_btn");
    var okBtn = modal.querySelector("#onera_confirm_ok_btn");
    var sev = cfg.severity === "danger" ? "is-danger" : "is-warn";

    if (titleEl) titleEl.textContent = cfg.title || "Unsaved Changes";
    if (bodyEl) {
      bodyEl.innerHTML = "<div class='onera-safety-banner " + sev + "'>" + escHtml(cfg.message || "") + "</div>";
    }
    if (cancelBtn) cancelBtn.textContent = cfg.cancelText || "Cancel";
    if (okBtn) okBtn.textContent = cfg.confirmText || "Continue";

    modal.classList.remove("hidden");
    return new Promise(function (resolve) {
      _confirmResolve = resolve;
      if (cancelBtn) {
        try { cancelBtn.focus(); } catch (e) {}
      }
    });
  }

  /**
   * Normalize a user-typed folder path for client-side equality checks across slashes, trailing slashes, and Windows case.
   * @param {string} rawPath Raw directory string.
   * @returns {string}
   */
  function normalizeComparablePath(rawPath) {
    var raw = String(rawPath == null ? "" : rawPath).trim();
    if (raw.length >= 2 && raw.charAt(0) === raw.charAt(raw.length - 1) && (raw.charAt(0) === '"' || raw.charAt(0) === "'")) {
      raw = raw.slice(1, -1).trim();
    }
    if (!raw) return "";
    var isWin = raw.indexOf("\\") >= 0 ||
      /^[A-Za-z]:/.test(raw) ||
      (typeof navigator !== "undefined" && /win/i.test(String(navigator.platform || "") + " " + String(navigator.userAgent || "")));
    var p = raw.replace(/\\/g, "/");
    var isUnc = p.indexOf("//") === 0;
    p = isUnc ? ("//" + p.slice(2).replace(/\/+/g, "/")) : p.replace(/\/+/g, "/");
    while (p.length > 1 && p.charAt(p.length - 1) === "/") {
      if (/^[A-Za-z]:\/$/.test(p)) break;
      if (isUnc && p.slice(2).indexOf("/") < 0) break;
      p = p.slice(0, -1);
    }
    return isWin ? p.toLowerCase() : p;
  }

  /**
   * Append a subfolder name (default "onera_exports") to a directory path using platform-appropriate separators.
   * @param {string} rawPath Existing directory path.
   * @param {string} [subfolderName] Subfolder name to append.
   * @returns {string}
   */
  function appendSubfolderPath(rawPath, subfolderName) {
    var sub = subfolderName || "onera_exports";
    var raw = String(rawPath == null ? "" : rawPath).trim();
    if (raw.length >= 2 && raw.charAt(0) === raw.charAt(raw.length - 1) && (raw.charAt(0) === '"' || raw.charAt(0) === "'")) {
      raw = raw.slice(1, -1).trim();
    }
    if (!raw) return sub;
    var useBackslash = raw.indexOf("\\") >= 0 ||
      /^[A-Za-z]:/.test(raw) ||
      (typeof navigator !== "undefined" && /win/i.test(String(navigator.platform || "") + " " + String(navigator.userAgent || "")));
    var sep = useBackslash ? "\\" : "/";
    var cleaned = raw.replace(/[\\/]+$/, "");
    if (!cleaned) return sep + sub;
    return cleaned + sep + sub;
  }

  /**
   * Show or hide a non-blocking amber warning banner when an Output Directory input matches an input/markers directory.
   * @param {HTMLElement|null} bannerEl Target warning banner element.
   * @param {{outputInputEl: HTMLInputElement|null, inputSources: Array<{label: string, getValue: function(): string}>, examplesText?: string, onRedirect?: function(string): void}} opts
   * @returns {boolean} True when a directory collision warning is active.
   */
  function updateDirCollisionBanner(bannerEl, opts) {
    if (!bannerEl || !opts || !opts.outputInputEl) return false;
    var outRaw = opts.outputInputEl.value || "";
    var outNorm = normalizeComparablePath(outRaw);
    if (!outNorm) {
      bannerEl.classList.add("hidden");
      bannerEl.innerHTML = "";
      return false;
    }

    var matchedLabels = [];
    var seen = {};
    var sources = opts.inputSources || [];
    for (var i = 0; i < sources.length; i++) {
      var src = sources[i];
      if (!src || typeof src.getValue !== "function") continue;
      var srcNorm = normalizeComparablePath(src.getValue());
      if (srcNorm && srcNorm === outNorm && !seen[src.label]) {
        seen[src.label] = true;
        matchedLabels.push(src.label);
      }
    }

    if (!matchedLabels.length) {
      bannerEl.classList.add("hidden");
      bannerEl.innerHTML = "";
      return false;
    }

    var folderPhrase = matchedLabels.length === 1
      ? ("your " + matchedLabels[0])
      : ("your " + matchedLabels.join(" and "));
    var examplesPart = opts.examplesText ? (" (such as " + opts.examplesText + ")") : "";

    bannerEl.innerHTML = "";
    var textEl = document.createElement("span");
    textEl.className = "onera-dir-warn-text";
    textEl.innerHTML =
      "⚠️ <strong>Output folder matches " + escHtml(folderPhrase) + "</strong> — " +
      "if exported files share the same name as existing files" + examplesPart +
      ", they could overwrite your original experimental data.";

    var fixBtn = document.createElement("button");
    fixBtn.type = "button";
    fixBtn.className = "btn btn-sm onera-dir-warn-btn";
    fixBtn.textContent = 'Use "onera_exports" subfolder';
    fixBtn.onclick = function () {
      var nextDir = appendSubfolderPath(opts.outputInputEl.value, "onera_exports");
      opts.outputInputEl.value = nextDir;
      updateDirCollisionBanner(bannerEl, opts);
      if (typeof opts.onRedirect === "function") {
        opts.onRedirect(nextDir);
      }
    };

    bannerEl.appendChild(textEl);
    bannerEl.appendChild(fixBtn);
    bannerEl.classList.remove("hidden");
    return true;
  }

  var _browseInFlight = false;

  /**
   * Open a crisp native folder selection dialog (pywebview JS API in App mode, HTTP fallback in Browser mode).
   * @param {string} [initialDir] Starting folder path.
   * @param {{title?: string}} [opts] Optional dialog title.
   * @returns {Promise<string|null>} Selected folder path, or null if cancelled/unavailable.
   */
  function browseFolder(initialDir, opts) {
    var cfg = opts || {};
    var title = cfg.title || "Select Folder";
    var initVal = String(initialDir == null ? "" : initialDir).trim();
    if (global.pywebview && global.pywebview.api && typeof global.pywebview.api.browse_folder === "function") {
      try {
        return Promise.resolve(global.pywebview.api.browse_folder(initVal, title))
          .then(function (res) {
            return (res && !res.cancelled && res.path) ? String(res.path) : null;
          })
          .catch(function () { return null; });
      } catch (e) {
        return Promise.resolve(null);
      }
    }
    return apiJson("/api/browse/folder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initial_dir: initVal, title: title })
    }).then(function (res) {
      return (res && !res.cancelled && res.path) ? String(res.path) : null;
    }).catch(function () {
      return null;
    });
  }

  /**
   * Open a crisp native file selection dialog (pywebview JS API in App mode, HTTP fallback in Browser mode).
   * @param {string} [initialDir] Starting folder path.
   * @param {{title?: string, filters?: string[]}} [opts] Optional dialog title and filters.
   * @returns {Promise<string|null>} Selected file path, or null if cancelled/unavailable.
   */
  function browseFile(initialDir, opts) {
    var cfg = opts || {};
    var title = cfg.title || "Select File";
    var filters = Array.isArray(cfg.filters) ? cfg.filters : [];
    var initVal = String(initialDir == null ? "" : initialDir).trim();
    if (global.pywebview && global.pywebview.api && typeof global.pywebview.api.browse_file === "function") {
      try {
        return Promise.resolve(global.pywebview.api.browse_file(initVal, title, filters))
          .then(function (res) {
            return (res && !res.cancelled && res.path) ? String(res.path) : null;
          })
          .catch(function () { return null; });
      } catch (e) {
        return Promise.resolve(null);
      }
    }
    return apiJson("/api/browse/file", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initial_dir: initVal, title: title, filters: filters })
    }).then(function (res) {
      return (res && !res.cancelled && res.path) ? String(res.path) : null;
    }).catch(function () {
      return null;
    });
  }

  /**
   * Wire all `[data-browse-target]` buttons under `rootEl` to native folder/file pickers,
   * mirroring target input `disabled` state and dispatching `input` + `change` on selection.
   * @param {ParentNode} [rootEl] Optional root container (defaults to `document`).
   */
  function bindPathBrowseButtons(rootEl) {
    var scope = rootEl || document;
    var buttons = scope.querySelectorAll ? scope.querySelectorAll("[data-browse-target]") : [];
    for (var i = 0; i < buttons.length; i++) {
      (function (btn) {
        if (!btn || btn.dataset.oneraBrowseBound === "1") return;
        var targetId = btn.getAttribute("data-browse-target");
        var inputEl = targetId ? $(targetId) : null;
        if (!inputEl) return;

        btn.dataset.oneraBrowseBound = "1";
        var syncDisabled = function () {
          btn.disabled = Boolean(inputEl.disabled || inputEl.readOnly);
        };
        syncDisabled();

        if (typeof MutationObserver !== "undefined") {
          var obs = new MutationObserver(syncDisabled);
          obs.observe(inputEl, { attributes: true, attributeFilter: ["disabled", "readonly"] });
        }

        btn.addEventListener("click", function () {
          if (_browseInFlight || btn.disabled || inputEl.disabled || inputEl.readOnly) return;
          var startDir = (inputEl.value || "").trim();
          if (!startDir) {
            var fbId = btn.getAttribute("data-browse-fallback-target");
            var fbEl = fbId ? $(fbId) : null;
            if (fbEl && fbEl.value) startDir = fbEl.value.trim();
          }
          var mode = (btn.getAttribute("data-browse-mode") || "folder").toLowerCase();
          var title = btn.getAttribute("data-browse-title") || (mode === "file" ? "Select File" : "Select Folder");
          var rawFilters = btn.getAttribute("data-browse-filters") || "";
          var filters = rawFilters ? rawFilters.split("|").map(function (s) { return s.trim(); }).filter(Boolean) : [];

          _browseInFlight = true;
          btn.disabled = true;
          var pickerPromise = mode === "file"
            ? browseFile(startDir, { title: title, filters: filters })
            : browseFolder(startDir, { title: title });

          pickerPromise.then(function (chosen) {
            if (!chosen) return;
            inputEl.value = chosen;
            inputEl.dispatchEvent(new Event("input", { bubbles: true }));
            inputEl.dispatchEvent(new Event("change", { bubbles: true }));
          }).finally(function () {
            _browseInFlight = false;
            syncDisabled();
          });
        });
      })(buttons[i]);
    }
  }

  installInitialFocusGuard();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      bindPathBrowseButtons(document);
    });
  } else {
    bindPathBrowseButtons(document);
  }

  global.OneraCommon = {
    THEME_ORDER: THEME_ORDER,
    THEME_STORAGE_KEY: THEME_STORAGE_KEY,
    $: $,
    escHtml: escHtml,
    apiJson: apiJson,
    downloadBlob: downloadBlob,
    downloadPostFile: downloadPostFile,
    normalizeTheme: normalizeTheme,
    detectInitialTheme: detectInitialTheme,
    nextTheme: nextTheme,
    applyThemeDom: applyThemeDom,
    hasNativeFs: hasNativeFs,
    bindLifecycle: bindLifecycle,
    createComboBox: createComboBox,
    createMultiSelect: createMultiSelect,
    isSafetyModalOpen: isSafetyModalOpen,
    confirmExportSafety: confirmExportSafety,
    confirmAction: confirmAction,
    normalizeComparablePath: normalizeComparablePath,
    appendSubfolderPath: appendSubfolderPath,
    updateDirCollisionBanner: updateDirCollisionBanner,
    browseFolder: browseFolder,
    browseFile: browseFile,
    bindPathBrowseButtons: bindPathBrowseButtons
  };
})(window);
