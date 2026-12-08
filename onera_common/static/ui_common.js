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
      var m = cd.match(/filename="([^"]+)"/);
      var fname = m ? m[1] : (fallbackName || "download");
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

  installInitialFocusGuard();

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
    createMultiSelect: createMultiSelect
  };
})(window);
