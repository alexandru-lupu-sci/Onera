/* Onera Hub Frontend Controller */
(function () {
  "use strict";

  var THEME_ORDER = ["light", "night", "dark"];
  var currentTheme = "light";
  var eventSource = null;
  var reconnectTimer = null;

  function $(id) { return document.getElementById(id); }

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

  var THEME_ICONS = {
    light: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/></svg>',
    night: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3v18M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none"/></svg>',
    dark: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>'
  };

  function applyTheme(theme, persist) {
    currentTheme = THEME_ORDER.indexOf(theme) >= 0 ? theme : "light";
    document.documentElement.dataset.theme = currentTheme;
    document.documentElement.classList.toggle("dark", currentTheme === "dark");
    document.documentElement.classList.toggle("night", currentTheme === "night");
    if (persist) {
      try { localStorage.setItem("onera-theme-v2", currentTheme); } catch (e) {}
    }
    var btn = $("theme_toggle_btn");
    if (btn) {
      if (currentTheme === "light") {
        btn.innerHTML = THEME_ICONS.light + "<span>Night</span>";
        btn.title = "Theme: Light · Click for Night";
      } else if (currentTheme === "night") {
        btn.innerHTML = THEME_ICONS.night + "<span>Dark</span>";
        btn.title = "Theme: Night · Click for Dark (OLED)";
      } else {
        btn.innerHTML = THEME_ICONS.dark + "<span>Light</span>";
        btn.title = "Theme: Dark (OLED) · Click for Light";
      }
    }
  }

  function renderApps(state) {
    var apps = (state && state.apps) || [];
    var nativeMode = Boolean(state && state.native_mode);
    var updating = Boolean(state && state.update_job && (state.update_job.status === "running" || state.update_job.status === "restarting"));

    apps.forEach(function (app) {
      var card = document.querySelector('.app-card[data-app-id="' + app.id + '"]');
      var pill = document.querySelector('[data-status-pill="' + app.id + '"]');
      var text = document.querySelector('[data-status-text="' + app.id + '"]');
      var errBox = document.querySelector('[data-error-box="' + app.id + '"]');
      var btnApp = document.querySelector('[data-launch-app="' + app.id + '"]');
      var btnBrowser = document.querySelector('[data-launch-browser="' + app.id + '"]');
      var btnStop = document.querySelector('[data-stop-app="' + app.id + '"]');

      if (!card || !pill || !text) return;

      card.classList.toggle("is-running", app.status === "running");
      pill.classList.remove("is-stopped", "is-starting", "is-running", "is-error", "hidden");

      if (app.status === "starting") {
        pill.classList.add("is-starting");
        text.textContent = "Starting...";
      } else if (app.status === "running") {
        pill.classList.add("is-running");
        text.textContent = "Running";
      } else if (app.status === "error") {
        pill.classList.add("is-error");
        text.textContent = "Error";
      } else {
        pill.classList.add("hidden");
        text.textContent = "";
      }

      if (errBox) {
        if (app.error) {
          errBox.textContent = app.error;
          errBox.classList.remove("hidden");
        } else {
          errBox.textContent = "";
          errBox.classList.add("hidden");
        }
      }

      var canStop = app.status === "running" || app.status === "starting";

      if (btnApp) {
        btnApp.classList.toggle("hidden", !nativeMode);
        btnApp.disabled = updating || app.status === "starting";
        if (app.status === "running" && app.has_window) {
          btnApp.textContent = "Focus App";
        } else {
          btnApp.textContent = "Open in App";
        }
      }

      if (btnBrowser) {
        btnBrowser.disabled = updating || app.status === "starting";
        btnBrowser.textContent = (canStop && nativeMode) ? "Browser" : "Open in Browser";
        btnBrowser.title = "Open in Browser";
      }

      if (btnStop) {
        btnStop.classList.toggle("hidden", !canStop);
        btnStop.disabled = updating;
      }
    });
  }

  function renderUpdatePanel(state) {
    var ver = (state && state.version) || "1.0.0";
    var chk = (state && state.update_check) || {};
    var job = (state && state.update_job) || {};

    if ($("hub_version_pill")) $("hub_version_pill").textContent = "v" + ver;
    if ($("update_installed_text")) $("update_installed_text").textContent = "Installed: v" + ver;

    var badge = $("update_status_badge");
    var badgeText = $("update_status_text");
    var notesLink = $("update_notes_link");
    var checkBtn = $("check_updates_btn");
    var repairBtn = $("repair_btn");
    var updateBtn = $("update_now_btn");
    var progPanel = $("update_progress_panel");
    var progMsg = $("update_progress_msg");
    var progPct = $("update_progress_pct");
    var progFill = $("update_progress_fill");
    var errCallout = $("update_error_callout");

    var isBusy = job.status === "running" || job.status === "restarting";

    if (badge && badgeText) {
      badge.classList.remove("is-checking", "is-up_to_date", "is-update_available", "is-error", "is-stopped");
      if (chk.status === "checking") {
        badge.classList.add("is-checking");
        badgeText.textContent = "Checking for updates...";
      } else if (chk.status === "update_available" && chk.latest_version) {
        badge.classList.add("is-update_available");
        badgeText.textContent = "Update available: v" + chk.latest_version;
      } else if (chk.status === "up_to_date") {
        badge.classList.add("is-up_to_date");
        badgeText.textContent = "Up to date";
      } else if (chk.status === "no_release") {
        badge.classList.add("is-stopped");
        badgeText.textContent = "No release published yet";
      } else {
        badge.classList.add("is-stopped");
        badgeText.textContent = "Offline · Could not check";
      }
    }

    if (notesLink) {
      if (chk.status === "update_available" && chk.release_url) {
        notesLink.href = chk.release_url;
        notesLink.classList.remove("hidden");
      } else {
        notesLink.classList.add("hidden");
      }
    }

    if (checkBtn) checkBtn.disabled = isBusy || chk.status === "checking";
    if (repairBtn) repairBtn.disabled = isBusy;
    if (updateBtn) {
      updateBtn.disabled = isBusy || !chk.available;
    }

    if (progPanel && progMsg && progPct && progFill) {
      if (isBusy) {
        progPanel.classList.remove("hidden");
        var pct = Math.max(0, Math.min(100, Number(job.progress || 0)));
        progMsg.textContent = job.message || "Updating Onera...";
        progPct.textContent = pct + "%";
        progFill.style.width = pct + "%";
      } else {
        progPanel.classList.add("hidden");
      }
    }

    if (errCallout) {
      if (job.status === "error" && job.error) {
        errCallout.textContent = job.error;
        errCallout.classList.remove("hidden");
      } else {
        errCallout.textContent = "";
        errCallout.classList.add("hidden");
      }
    }
  }

  function renderState(state) {
    if (!state) return;
    if (state.theme && state.theme !== currentTheme) {
      applyTheme(state.theme, true);
    }
    renderApps(state);
    renderUpdatePanel(state);
  }

  function connectEvents() {
    if (eventSource) {
      try { eventSource.close(); } catch (e) {}
      eventSource = null;
    }
    eventSource = new EventSource("/api/events");
    eventSource.addEventListener("state", function (ev) {
      try {
        renderState(JSON.parse(ev.data));
      } catch (e) {}
    });
    eventSource.onerror = function () {
      if (eventSource) {
        try { eventSource.close(); } catch (e) {}
        eventSource = null;
      }
      // Retry SSE after 1.5s if the Hub restarts or a transient socket drop occurs.
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(function () {
          reconnectTimer = null;
          fetchState();
          connectEvents();
        }, 1500);
      }
    };
  }

  function fetchState() {
    return apiJson("/api/state").then(renderState).catch(function () {});
  }

  function launchApp(appId, mode) {
    apiJson("/api/apps/" + encodeURIComponent(appId) + "/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: mode })
    }).then(function (res) {
      if (res && res.state) renderState(res.state);
    }).catch(function () {});
  }

  function stopApp(appId) {
    apiJson("/api/apps/" + encodeURIComponent(appId) + "/stop", {
      method: "POST"
    }).then(function (res) {
      if (res && res.state) renderState(res.state);
    }).catch(function () {});
  }

  function startUpdate(force) {
    apiJson("/api/update/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: Boolean(force), branch: "" })
    }).then(function () {
      fetchState();
    }).catch(function () {});
  }

  function openGuideModal() {
    var modal = $("guide_modal");
    if (modal) modal.classList.remove("hidden");
  }

  function closeGuideModal() {
    var modal = $("guide_modal");
    if (modal) modal.classList.add("hidden");
  }

  function init() {
    try {
      var saved = localStorage.getItem("onera-theme-v2");
      if (THEME_ORDER.indexOf(saved) >= 0) applyTheme(saved, false);
      else applyTheme("light", false);
    } catch (e) {
      applyTheme("light", false);
    }

    $("theme_toggle_btn").addEventListener("click", function () {
      var next = THEME_ORDER[(THEME_ORDER.indexOf(currentTheme) + 1) % THEME_ORDER.length];
      applyTheme(next, true);
      apiJson("/api/theme", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: next })
      }).catch(function () {});
    });

    document.querySelectorAll("[data-launch-app]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        launchApp(btn.getAttribute("data-launch-app"), "app");
      });
    });

    document.querySelectorAll("[data-launch-browser]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        launchApp(btn.getAttribute("data-launch-browser"), "browser");
      });
    });

    document.querySelectorAll("[data-stop-app]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        stopApp(btn.getAttribute("data-stop-app"));
      });
    });

    $("check_updates_btn").addEventListener("click", function () {
      $("check_updates_btn").disabled = true;
      apiJson("/api/update/check", { method: "POST" })
        .then(function () { fetchState(); })
        .catch(function () { fetchState(); });
    });

    $("update_now_btn").addEventListener("click", function () {
      startUpdate(false);
    });

    $("repair_btn").addEventListener("click", function () {
      startUpdate(true);
    });

    $("create_shortcut_btn").addEventListener("click", function () {
      var btn = $("create_shortcut_btn");
      var statusEl = $("shortcut_status");
      btn.disabled = true;
      apiJson("/api/shortcut", { method: "POST" }).then(function (res) {
        if (statusEl) {
          statusEl.textContent = (res && res.message) || "Done.";
          statusEl.classList.remove("hidden", "is-ok", "is-warn");
          statusEl.classList.add(res && res.ok ? "is-ok" : "is-warn");
        }
      }).catch(function (err) {
        if (statusEl) {
          statusEl.textContent = err.message || "Could not create shortcut.";
          statusEl.classList.remove("hidden", "is-ok", "is-warn");
          statusEl.classList.add("is-warn");
        }
      }).finally(function () {
        btn.disabled = false;
      });
    });

    $("guide_btn").addEventListener("click", openGuideModal);
    $("guide_close_btn").addEventListener("click", closeGuideModal);
    $("guide_modal").addEventListener("click", function (ev) {
      if (ev.target === $("guide_modal")) closeGuideModal();
    });

    window.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && !$("guide_modal").classList.contains("hidden")) {
        ev.preventDefault();
        closeGuideModal();
      }
    });

    // Route external links through the backend so pywebview opens them in the system browser.
    document.querySelectorAll('a[data-external="1"]').forEach(function (link) {
      link.addEventListener("click", function (ev) {
        var href = link.getAttribute("href");
        if (!href) return;
        ev.preventDefault();
        apiJson("/api/open-external", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: href })
        }).catch(function () {
          window.open(href, "_blank", "noopener");
        });
      });
    });

    fetchState();
    connectEvents();
  }

  init();
})();
