/* Onera Hub Frontend Controller.
 * Depends on window.OneraCommon (/shared/ui_common.js). Renders unidirectional state
 * from GET /api/state and SSE /api/events, and delegates external links via the backend. */
(function () {
  "use strict";

  var C = window.OneraCommon;
  var $ = C.$;
  var apiJson = C.apiJson;
  var currentTheme = "light";
  var eventSource = null;
  var reconnectTimer = null;
  var latestState = null;
  var themeSyncInFlight = false;
  var themeSyncSent = null;
  var themeSyncQueued = null;
  var MOON_STORAGE_KEY = "onera-hub-moon-v1";
  var currentMoonLit = false;
  var moonResetTimer = null;
  var moonInstantRaf1 = 0;
  var moonInstantRaf2 = 0;
  var moonSyncInFlight = false;
  var moonSyncSent = null;
  var moonSyncQueued = null;

  var THEME_ICONS = {
    light: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/></svg>',
    night: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3v18M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none"/></svg>',
    dark: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>'
  };

  /**
   * Apply the active theme and update `#theme_toggle_btn` to display the next theme option.
   * @param {"light"|"night"|"dark"} theme Target theme identifier.
   * @param {boolean} persist Whether to persist the selection to localStorage.
   */
  function applyTheme(theme, persist) {
    // Pass fromHub=true so Hub does not echo its own theme change back through pywebview.
    currentTheme = C.applyThemeDom(theme, persist, true, {
      onThemeApplied: function (applied) {
        currentTheme = applied;
        var btn = $("theme_toggle_btn");
        if (btn) {
          // Toggle button previews the *next* theme in the cycle rather than the active one.
          if (applied === "light") {
            btn.innerHTML = THEME_ICONS.light + "<span>Night</span>";
            btn.title = "Theme: Light · Click for Night";
          } else if (applied === "night") {
            btn.innerHTML = THEME_ICONS.night + "<span>Dark</span>";
            btn.title = "Theme: Night · Click for Dark (OLED)";
          } else {
            btn.innerHTML = THEME_ICONS.dark + "<span>Light</span>";
            btn.title = "Theme: Dark (OLED) · Click for Light";
          }
        }
      }
    });
  }

  /**
   * Flush a serialized `POST /api/theme` update, coalescing rapid intermediate clicks.
   * @param {"light"|"night"|"dark"} target Target theme identifier.
   */
  function flushHubTheme(target) {
    if (target === themeSyncSent) {
      themeSyncInFlight = false;
      return;
    }
    themeSyncInFlight = true;
    themeSyncSent = target;
    apiJson("/api/theme", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: target })
    }).catch(function () {
      themeSyncSent = null;
    }).finally(function () {
      themeSyncInFlight = false;
      if (themeSyncQueued !== null) {
        var next = themeSyncQueued;
        themeSyncQueued = null;
        if (next !== themeSyncSent) {
          flushHubTheme(next);
        }
      }
    });
  }

  /**
   * Queue a theme update for `POST /api/theme` without racing or reverting on stale SSE echoes.
   * @param {"light"|"night"|"dark"} target Target theme identifier.
   */
  function syncHubTheme(target) {
    if (themeSyncInFlight) {
      themeSyncQueued = target;
      return;
    }
    flushHubTheme(target);
  }

  /**
   * Render status pills, error callouts, and launch/stop button states for each app card.
   * @param {Object} state Hub state payload from `/api/state` or `/api/events`.
   */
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
        btnBrowser.textContent = "Open in Browser";
        btnBrowser.title = "Open in Browser";
      }

      if (btnStop) {
        btnStop.classList.toggle("hidden", !canStop);
        btnStop.disabled = updating;
      }
    });
  }

  /**
   * Render the Hub version badge, update-check status pill, release notes link, and progress bar.
   * @param {Object} state Hub state payload.
   */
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
    var switchBtn = $("switch_version_btn");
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
    if (switchBtn) switchBtn.disabled = isBusy;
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

  /**
   * Format an ISO-8601 release timestamp into a short localized date (fallback `YYYY-MM-DD`).
   * @param {string} isoStr ISO-8601 date string.
   * @returns {string}
   */
  function formatReleaseDate(isoStr) {
    if (!isoStr) return "";
    var dt = new Date(isoStr);
    if (isNaN(dt.getTime())) return "";
    try {
      return dt.toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric"
      });
    } catch (e) {
      return isoStr.slice(0, 10);
    }
  }

  /**
   * Sync the offline revert banner title, saved timestamp, and button state to the selected backup.
   * @param {Array<Object>} backups Ordered list of local backup metadata objects (newest first).
   * @param {boolean} isBusy True while an update/restore job is running or restarting.
   */
  function updateRevertBannerText(backups, isBusy) {
    var titleEl = $("revert_banner_title");
    var metaEl = $("revert_banner_meta");
    var selectEl = $("revert_backup_select");
    var revertBtn = $("revert_now_btn");
    if (!backups || !backups.length) return;

    var selectedName = selectEl ? selectEl.value : "";
    var chosen = backups.find(function (b) { return b.filename === selectedName; }) || backups[0];

    if (titleEl) {
      titleEl.textContent = "Previous version available offline: v" + (chosen.version || "0.0.0");
    }
    if (metaEl) {
      var savedLabel = chosen.created_label || "";
      metaEl.textContent = (savedLabel ? "Saved " + savedLabel + " · " : "") + "No internet needed";
    }
    if (revertBtn) {
      revertBtn.disabled = isBusy;
    }
  }

  /**
   * Populate the Switch Version modal's offline backup selector and GitHub release list.
   * @param {Object} state Hub state payload.
   */
  function renderVersionsModal(state) {
    if (!state) return;
    var ver = state.version || "1.0.0";
    var job = state.update_job || {};
    var isBusy = job.status === "running" || job.status === "restarting";
    var backups = Array.isArray(state.backups) ? state.backups : [];
    var relState = state.releases_state || {};
    var releases = Array.isArray(relState.releases) ? relState.releases : [];

    var installedBadge = $("versions_installed_badge");
    if (installedBadge) installedBadge.textContent = "v" + ver;

    var refreshBtn = $("versions_refresh_btn");
    if (refreshBtn) refreshBtn.disabled = isBusy || relState.status === "loading";

    var repairBtn = $("repair_btn");
    if (repairBtn) repairBtn.disabled = isBusy;

    var revertBanner = $("versions_revert_banner");
    var selectEl = $("revert_backup_select");
    if (revertBanner) {
      if (backups.length === 0) {
        revertBanner.classList.add("hidden");
        if (selectEl) {
          selectEl.innerHTML = "";
          selectEl.classList.add("hidden");
        }
      } else {
        revertBanner.classList.remove("hidden");
        if (selectEl) {
          // Preserve the user's selected backup across background SSE state pushes.
          var prevVal = selectEl.value;
          selectEl.innerHTML = "";
          backups.forEach(function (b) {
            var opt = document.createElement("option");
            opt.value = b.filename;
            opt.textContent = "v" + (b.version || "0.0.0") + " (" + (b.created_label || b.filename) + ")";
            selectEl.appendChild(opt);
          });
          if (backups.some(function (b) { return b.filename === prevVal; })) {
            selectEl.value = prevVal;
          } else {
            selectEl.value = backups[0].filename;
          }
          selectEl.classList.toggle("hidden", backups.length <= 1);
          selectEl.disabled = isBusy;
        }
        updateRevertBannerText(backups, isBusy);
      }
    }

    var statusNote = $("versions_status_note");
    var emptyEl = $("versions_empty_state");
    var listEl = $("versions_list");
    if (!emptyEl || !listEl) return;

    listEl.innerHTML = "";

    if (relState.status === "loading" || relState.status === "idle") {
      if (statusNote) statusNote.textContent = "Loading...";
      emptyEl.textContent = "Loading releases from GitHub...";
      emptyEl.classList.remove("hidden");
      return;
    }

    if (relState.status === "offline") {
      if (statusNote) statusNote.textContent = "Offline";
      emptyEl.textContent = "Offline — could not load GitHub releases. Connect to the internet and click Refresh.";
      emptyEl.classList.remove("hidden");
      return;
    }

    if (relState.status === "no_releases" || releases.length === 0) {
      if (statusNote) statusNote.textContent = "0 releases";
      emptyEl.textContent = "No GitHub releases have been published yet.";
      emptyEl.classList.remove("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    if (statusNote) {
      statusNote.textContent = releases.length + (releases.length === 1 ? " release" : " releases");
    }

    releases.forEach(function (rel) {
      var row = document.createElement("div");
      row.className = "release-row" + (rel.is_current ? " is-current" : "");

      var main = document.createElement("div");
      main.className = "release-row-main";

      var titleRow = document.createElement("div");
      titleRow.className = "release-title-row";

      var tagEl = document.createElement("span");
      tagEl.className = "release-tag";
      tagEl.textContent = rel.tag_name || ("v" + (rel.version || ""));
      titleRow.appendChild(tagEl);

      if (rel.is_current) {
        var curPill = document.createElement("span");
        curPill.className = "release-pill is-current";
        curPill.textContent = "Current";
        titleRow.appendChild(curPill);
      }

      if (rel.is_latest) {
        var latPill = document.createElement("span");
        latPill.className = "release-pill is-latest";
        latPill.textContent = "Latest";
        titleRow.appendChild(latPill);
      }

      if (rel.prerelease) {
        var prePill = document.createElement("span");
        prePill.className = "release-pill is-prerelease";
        prePill.textContent = "Pre-release";
        titleRow.appendChild(prePill);
      }

      var subRow = document.createElement("div");
      subRow.className = "release-sub-row";

      var dateText = formatReleaseDate(rel.published_at);
      if (dateText) {
        var dateEl = document.createElement("span");
        dateEl.textContent = dateText;
        subRow.appendChild(dateEl);
      }

      // Defense-in-depth scheme/origin check before binding a GitHub release link.
      if (rel.html_url && rel.html_url.indexOf("https://github.com/") === 0) {
        var notesA = document.createElement("a");
        notesA.className = "release-notes-link";
        notesA.href = rel.html_url;
        notesA.target = "_blank";
        notesA.rel = "noopener";
        notesA.setAttribute("data-external", "1");
        notesA.textContent = "Release Notes \u2197";
        subRow.appendChild(notesA);
      }

      main.appendChild(titleRow);
      main.appendChild(subRow);

      var installBtn = document.createElement("button");
      installBtn.type = "button";
      installBtn.className = "btn btn-sm" + (rel.is_current ? "" : " btn-sage");
      installBtn.textContent = "Install";
      installBtn.disabled = isBusy || Boolean(rel.is_current);
      installBtn.title = rel.is_current ? "Currently installed" : ("Install " + (rel.tag_name || ""));
      installBtn.addEventListener("click", function () {
        closeVersionsModal();
        startUpdate({ version: rel.tag_name || "" });
      });

      row.appendChild(main);
      row.appendChild(installBtn);
      listEl.appendChild(row);
    });
  }

  /**
   * Cache `state`, adopt child-initiated theme changes, and re-render all Hub panels.
   * @param {Object} state Hub state snapshot.
   */
  function renderState(state) {
    if (!state) return;
    latestState = state;
    // Adopt theme changes initiated inside open child app windows (skip stale echoes while Hub sync is in flight).
    if (!themeSyncInFlight && !themeSyncQueued && state.theme && state.theme !== currentTheme) {
      applyTheme(state.theme, true);
    }
    if (!moonSyncInFlight && moonSyncQueued === null && typeof state.moon_lit === "boolean" && state.moon_lit !== currentMoonLit) {
      moonSyncSent = state.moon_lit;
      applyMoonLit(state.moon_lit, { persistLocal: true, animate: false });
    }
    renderApps(state);
    renderUpdatePanel(state);
    renderVersionsModal(state);
  }

  /**
   * Open the `/api/events` SSE stream and schedule 1.5 s reconnects on transient drops.
   */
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

  /**
   * Fetch a fresh Hub state snapshot via `GET /api/state` and render it (errors swallowed).
   * @returns {Promise<void>}
   */
  function fetchState() {
    return apiJson("/api/state").then(renderState).catch(function () {});
  }

  /**
   * Request child app launch or focus via `POST /api/apps/{appId}/launch`.
   * @param {string} appId Target app identifier (`"scorer"` or `"preawakening"`).
   * @param {"app"|"browser"} mode Launch mode.
   */
  function launchApp(appId, mode) {
    apiJson("/api/apps/" + encodeURIComponent(appId) + "/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: mode })
    }).then(function (res) {
      if (res && res.state) renderState(res.state);
    }).catch(function () {});
  }

  /**
   * Request child app termination via `POST /api/apps/{appId}/stop`.
   * @param {string} appId Target app identifier.
   */
  function stopApp(appId) {
    apiJson("/api/apps/" + encodeURIComponent(appId) + "/stop", {
      method: "POST"
    }).then(function (res) {
      if (res && res.state) renderState(res.state);
    }).catch(function () {});
  }

  /**
   * Start an update, repair/reinstall, or version switch via `POST /api/update/start`.
   * @param {Object|boolean} opts Options `{force?, branch?, version?}` or boolean shorthand for `force`.
   */
  function startUpdate(opts) {
    var payload = opts && typeof opts === "object"
      ? {
          force: Boolean(opts.force),
          branch: opts.branch || "",
          version: opts.version || ""
        }
      : { force: Boolean(opts), branch: "", version: "" };

    apiJson("/api/update/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function () {
      fetchState();
    }).catch(function () {});
  }

  /**
   * Close the Switch Version modal and start an offline backup restore via `POST /api/update/restore`.
   * @param {string} [filename] Backup ZIP filename in `.onera_backups/`, or `""` for newest.
   */
  function startRestoreBackup(filename) {
    closeVersionsModal();
    apiJson("/api/update/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: filename || "" })
    }).then(function () {
      fetchState();
    }).catch(function () {});
  }

  /**
   * Refresh the published GitHub releases list via `POST /api/releases/refresh`.
   */
  function refreshReleases() {
    apiJson("/api/releases/refresh", { method: "POST" })
      .then(function () { fetchState(); })
      .catch(function () { fetchState(); });
  }

  /**
   * Open `#versions_modal` and trigger a release refresh if not yet loaded or offline.
   */
  function openVersionsModal() {
    var modal = $("versions_modal");
    if (!modal) return;
    if (latestState) renderVersionsModal(latestState);
    modal.classList.remove("hidden");

    var relState = (latestState && latestState.releases_state) || {};
    if (!relState.status || relState.status === "idle" || relState.status === "offline") {
      refreshReleases();
    }
  }

  /**
   * Hide `#versions_modal`.
   */
  function closeVersionsModal() {
    var modal = $("versions_modal");
    if (modal) modal.classList.add("hidden");
  }

  /**
   * Open `#guide_modal`.
   */
  function openGuideModal() {
    var modal = $("guide_modal");
    if (modal) modal.classList.remove("hidden");
  }

  /**
   * Hide `#guide_modal`.
   */
  function closeGuideModal() {
    var modal = $("guide_modal");
    if (modal) modal.classList.add("hidden");
  }

  /**
   * Resolve initial moon lit state from `?moon=` URL param, `localStorage`, or `<html data-moon-lit>`.
   * @returns {boolean}
   */
  function detectInitialMoonLit() {
    try {
      var qm = new URLSearchParams(window.location.search || "").get("moon");
      if (qm === "1" || qm === "true") {
        try { localStorage.setItem(MOON_STORAGE_KEY, "1"); } catch (e) {}
        return true;
      }
      if (qm === "0" || qm === "false") {
        try { localStorage.setItem(MOON_STORAGE_KEY, "0"); } catch (e) {}
        return false;
      }
      var saved = localStorage.getItem(MOON_STORAGE_KEY);
      if (saved === "1" || saved === "true") return true;
      if (saved === "0" || saved === "false") return false;
    } catch (e) {}
    return document.documentElement.dataset.moonLit === "1";
  }

  /**
   * Cancel any pending double-rAF cleanup for `.is-moon-instant` and remove it from `moonBtn`.
   * @param {HTMLElement} moonBtn Crescent moon button element.
   */
  function cancelMoonInstantCleanup(moonBtn) {
    if (moonInstantRaf1 && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(moonInstantRaf1);
    }
    moonInstantRaf1 = 0;
    if (moonInstantRaf2 && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(moonInstantRaf2);
    }
    moonInstantRaf2 = 0;
    if (moonBtn) moonBtn.classList.remove("is-moon-instant");
  }

  /**
   * Apply the crescent-moon lit state to `<html data-moon-lit>` and `#brand_moon_btn`.
   * @param {boolean} lit Target lit state.
   * @param {{persistLocal?: boolean, animate?: boolean}} [opts] Options.
   */
  function applyMoonLit(lit, opts) {
    var cfg = opts || {};
    var next = Boolean(lit);
    var animate = cfg.animate !== false;
    var persistLocal = Boolean(cfg.persistLocal);

    if (moonResetTimer) {
      clearTimeout(moonResetTimer);
      moonResetTimer = null;
    }

    currentMoonLit = next;
    document.documentElement.dataset.moonLit = next ? "1" : "0";

    var moonBtn = $("brand_moon_btn");
    if (moonBtn) {
      var wasInstant = moonBtn.classList.contains("is-moon-instant");
      cancelMoonInstantCleanup(moonBtn);
      if (!animate) {
        moonBtn.classList.add("is-moon-instant");
      } else if (wasInstant) {
        // Flush styles before re-enabling transitions so user clicks animate smoothly.
        void moonBtn.getBoundingClientRect();
      }

      moonBtn.setAttribute("aria-pressed", next ? "true" : "false");

      if (next) {
        moonBtn.classList.remove("is-moon-resetting");
        moonBtn.classList.add("is-moon-lit");
      } else {
        moonBtn.classList.remove("is-moon-lit");
        if (animate) {
          moonBtn.classList.add("is-moon-resetting");
          moonResetTimer = setTimeout(function () {
            moonResetTimer = null;
            moonBtn.classList.remove("is-moon-resetting");
          }, 400);
        } else {
          moonBtn.classList.remove("is-moon-resetting");
        }
      }

      if (!animate) {
        if (typeof window.requestAnimationFrame === "function") {
          moonInstantRaf1 = window.requestAnimationFrame(function () {
            moonInstantRaf1 = 0;
            moonInstantRaf2 = window.requestAnimationFrame(function () {
              moonInstantRaf2 = 0;
              moonBtn.classList.remove("is-moon-instant");
            });
          });
        } else {
          moonBtn.classList.remove("is-moon-instant");
        }
      }
    }

    if (persistLocal) {
      try { localStorage.setItem(MOON_STORAGE_KEY, next ? "1" : "0"); } catch (e) {}
      try {
        if (window.history && typeof window.history.replaceState === "function") {
          var url = new URL(window.location.href);
          if (url.searchParams.has("moon")) {
            url.searchParams.set("moon", next ? "1" : "0");
            window.history.replaceState(null, "", url.toString());
          }
        }
      } catch (e) {}
    }
  }

  /**
   * Flush a serialized `POST /api/hub/moon` update, coalescing rapid intermediate clicks.
   * @param {boolean} target Target moon lit state.
   */
  function flushHubMoon(target) {
    if (target === moonSyncSent) {
      moonSyncInFlight = false;
      return;
    }
    moonSyncInFlight = true;
    moonSyncSent = target;
    apiJson("/api/hub/moon", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ moon_lit: Boolean(target) })
    }).catch(function () {
      moonSyncSent = null;
    }).finally(function () {
      moonSyncInFlight = false;
      if (moonSyncQueued !== null) {
        var next = moonSyncQueued;
        moonSyncQueued = null;
        if (next !== moonSyncSent) {
          flushHubMoon(next);
        }
      }
    });
  }

  /**
   * Queue a moon state update for `POST /api/hub/moon` without racing on rapid clicks.
   * @param {boolean} target Target moon lit state.
   */
  function syncHubMoon(target) {
    if (moonSyncInFlight) {
      moonSyncQueued = Boolean(target);
      return;
    }
    flushHubMoon(Boolean(target));
  }

  /**
   * Bind the minimalist moon easter egg toggle on `#brand_moon_btn`.
   */
  function bindBrandMoonEasterEgg() {
    var moonBtn = $("brand_moon_btn");
    if (!moonBtn) return;

    applyMoonLit(detectInitialMoonLit(), { persistLocal: false, animate: false });

    moonBtn.addEventListener("click", function () {
      var next = !currentMoonLit;
      applyMoonLit(next, { persistLocal: true, animate: true });
      syncHubMoon(next);
    });
  }

  /**
   * Initialize theme, bind all DOM/keyboard/external-link listeners, hydrate state, and start SSE.
   */
  function init() {
    applyTheme(C.detectInitialTheme(), false);

    $("theme_toggle_btn").addEventListener("click", function () {
      var next = C.nextTheme(currentTheme);
      applyTheme(next, true);
      syncHubTheme(next);
    });

    bindBrandMoonEasterEgg();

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
      startUpdate({ force: false });
    });

    $("switch_version_btn").addEventListener("click", openVersionsModal);
    $("versions_close_btn").addEventListener("click", closeVersionsModal);
    $("versions_refresh_btn").addEventListener("click", refreshReleases);
    $("versions_modal").addEventListener("click", function (ev) {
      if (ev.target === $("versions_modal")) closeVersionsModal();
    });

    $("revert_backup_select").addEventListener("change", function () {
      if (latestState) {
        var job = latestState.update_job || {};
        var isBusy = job.status === "running" || job.status === "restarting";
        updateRevertBannerText(latestState.backups || [], isBusy);
      }
    });

    $("revert_now_btn").addEventListener("click", function () {
      var selectEl = $("revert_backup_select");
      var chosen = selectEl && selectEl.value ? selectEl.value : "";
      startRestoreBackup(chosen);
    });

    $("repair_btn").addEventListener("click", function () {
      closeVersionsModal();
      startUpdate({ force: true });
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
      if (ev.key !== "Escape") return;
      // Dismiss only the topmost open modal per Escape keypress.
      if ($("versions_modal") && !$("versions_modal").classList.contains("hidden")) {
        ev.preventDefault();
        closeVersionsModal();
        return;
      }
      if (!$("guide_modal").classList.contains("hidden")) {
        ev.preventDefault();
        closeGuideModal();
      }
    });

    // Delegate external links through the backend so pywebview opens them in the system browser.
    document.addEventListener("click", function (ev) {
      var link = ev.target && ev.target.closest ? ev.target.closest('a[data-external="1"]') : null;
      if (!link) return;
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

    fetchState();
    connectEvents();
  }

  init();
})();
