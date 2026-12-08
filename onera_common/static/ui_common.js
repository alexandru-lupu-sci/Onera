/* Shared Onera Frontend Primitives, Theme Engine, Widgets & Lifecycle.
 * Exports window.OneraCommon used across Onera Hub, SleepScorer, and PreAwakening. */
(function (global) {
  "use strict";

  var THEME_ORDER = ["light", "night", "dark"];
  var THEME_STORAGE_KEY = "onera-theme-v2";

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
   * Apply a theme to `<html>` (`data-theme` and `.dark`/`.night` classes) and optionally persist it.
   * @param {string} theme Target theme identifier.
   * @param {boolean} [persist] Save to localStorage and notify Hub pywebview bridge.
   * @param {boolean} [fromHub] True when pushed from Hub to prevent pywebview echo loops.
   * @returns {"light"|"night"|"dark"} Normalized applied theme.
   */
  function applyThemeDom(theme, persist, fromHub) {
    var norm = normalizeTheme(theme);
    document.documentElement.dataset.theme = norm;
    document.documentElement.classList.toggle("dark", norm === "dark");
    document.documentElement.classList.toggle("night", norm === "night");
    if (persist) {
      try { localStorage.setItem(THEME_STORAGE_KEY, norm); } catch (e) {}
      // Skip notify_theme when pushed from Hub/pywebview to avoid circular sync loops.
      if (!fromHub && window.pywebview && window.pywebview.api && typeof window.pywebview.api.notify_theme === "function") {
        try { window.pywebview.api.notify_theme(norm); } catch (e) {}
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
