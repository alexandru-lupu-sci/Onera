/* Onera SleepScorer Frontend Application Entry Point.
 * Must load last (after ui_common.js, hypnogram.js, waveforms*.js, app_setup.js, app_session.js, app_export.js).
 * Instantiates persistent views/widgets, wires modals and capture-phase shortcuts, and hydrates startup state. */
(function (global) {
  "use strict";

  var S = global.OneraScorer;
  var C = S.C;
  var $ = S.$;
  var escHtml = S.escHtml;
  var apiJson = S.apiJson;
  var state = S.state;
  var views = S.views;
  var widgets = S.widgets;

  /**
   * Hide `#how_it_works_modal`.
   */
  function closeHowItWorks() {
    if ($("how_it_works_modal")) $("how_it_works_modal").classList.add("hidden");
  }

  /**
   * Hide `#scoring_how_modal`.
   */
  function closeScoringHowModal() {
    if ($("scoring_how_modal")) $("scoring_how_modal").classList.add("hidden");
  }

  /**
   * Hide `#update_modal`.
   */
  function closeUpdateModal() {
    if ($("update_modal")) $("update_modal").classList.add("hidden");
  }

  /**
   * Populate `#scoring_how_title` and `#scoring_how_body` with escaped mode-specific instructions
   * tailored to Manual, Consensus, or Automated YASA scoring.
   */
  function renderScoringHowModal() {
    var titleEl = $("scoring_how_title");
    var bodyEl = $("scoring_how_body");
    if (!titleEl || !bodyEl) return;
    var sess = state.session;
    var maHowLine = "<p>Micro-arousals (<code>+MA</code>) are not scored automatically by YASA; if needed, tag brief 3–14 s arousals manually using the <strong>+ MA</strong> button or the <code>G</code> key.</p>";
    var waveHowLine = "<li><strong>Waveform Controls:</strong> Drag horizontally to pan across epochs, hold <code>Alt</code> + Drag (or toggle <strong>Ruler</strong>; press <code>Esc</code> to clear) to measure duration &amp; amplitude, toggle <strong>75 µV Guide</strong> for <code>±37.5 µV</code> slow-wave reference lines on EEG rows, and drag a channel's left grip to reorder.</li>";
    if (sess && sess.is_manual_mode) {
      var resumeNameStr = sess.resumed_from ? (sess.resumed_from.filename || sess.resumed_from) : "";
      var resumeNote = resumeNameStr ? (" Loaded from <code>" + escHtml(resumeNameStr) + "</code>.") : "";
      titleEl.textContent = "How Manual Sleep Scoring Works";
      bodyEl.innerHTML =
        "<div class='how-item'>" +
          "<div class='how-item-title'>What this step does</div>" +
          "<p>The night is sectioned into 30-second epochs. You can now score the entire night manually." + resumeNote + "</p>" +
          maHowLine +
        "</div>" +
        "<div class='how-item'>" +
          "<div class='how-item-title'>How to use it</div>" +
          "<ol class='how-modes-list'>" +
            "<li>Click any epoch on the hypnogram or use <strong>Prev Ep</strong> / <strong>Next Ep</strong> (<code>←</code> / <code>→</code>) to step through the night.</li>" +
            "<li>Inspect the EEG, EOG, and EMG traces (use <code>↑</code> / <code>↓</code> to adjust amplitude if needed).</li>" +
            waveHowLine +
            "<li>Assign a stage with the buttons or keys (<code>0</code>=W, <code>1</code>=N1, <code>2</code>=N2, <code>3</code>=N3, <code>5</code>=REM, <code>F</code>=ART, <code>G</code>=+MA).</li>" +
            "<li>Use <strong>Export</strong> at the bottom when finished.</li>" +
          "</ol>" +
        "</div>" +
        "<div class='how-tip'><strong>Quick tip:</strong> Hold <code>Ctrl</code> (<code>Cmd</code> on macOS) + Click or <code>Shift</code> + Drag on the hypnogram to score several epochs at once.</div>";
    } else if (sess && sess.is_consensus_mode) {
      var cons = sess.consensus || {};
      var s1Lbl = escHtml(cons.scorer1_label || "Scorer 1");
      var s2Lbl = escHtml(cons.scorer2_label || "Scorer 2");
      var yasaConsensusNote = "";
      if (cons.auto_resolve_yasa) {
        yasaConsensusNote = " When <strong>Auto-resolve ties with YASA</strong> is enabled, YASA automatically settles stage disagreements where it matches one scorer at or above the Confidence Threshold (and never flags or overrides epochs where both scorers agree).";
      } else if (sess.has_yasa) {
        yasaConsensusNote = " YASA 3rd opinion is informational only and never flags epochs where both scorers agree.";
      }
      titleEl.textContent = "How Two-Scorer Consensus Works";
      bodyEl.innerHTML =
        "<div class='how-item'>" +
          "<div class='how-item-title'>What this step does</div>" +
          "<p>Compares <strong>" + s1Lbl + "</strong> and <strong>" + s2Lbl + "</strong> epoch-by-epoch so you can review disagreements and create one final hypnogram. Only epochs where the two scorers disagree" + (cons.flag_ma_diffs ? " (or differ on <code>+MA</code>)" : "") + " are flagged." + yasaConsensusNote + "</p>" +
          maHowLine +
        "</div>" +
        "<div class='how-item'>" +
          "<div class='how-item-title'>How to use it</div>" +
          "<ol class='how-modes-list'>" +
            "<li>Click <strong>Prev Flag</strong> / <strong>Next Flag</strong> to jump straight to each disagreement.</li>" +
            "<li>Inspect the waveforms and both scorers' labels in the right panel" + (sess.has_yasa ? " (along with YASA's probabilities)." : ".") + "</li>" +
            waveHowLine +
            "<li>Click <strong>Accept " + s1Lbl + "</strong> or <strong>Accept " + s2Lbl + "</strong>, or press a stage key (<code>0</code>–<code>3</code>, <code>5</code>, <code>F</code>, <code>G</code>) to set the final stage.</li>" +
            "<li>Use <strong>Export</strong> at the bottom when finished.</li>" +
          "</ol>" +
        "</div>" +
        "<div class='how-tip'><strong>Quick tip:</strong> Any unresolved epochs default to <strong>" + s1Lbl + "</strong> on export, and you can undo anytime with <code>Backspace</code>.</div>";
    } else {
      var resumedAutoName = (sess && sess.resumed_from) ? (sess.resumed_from.filename || sess.resumed_from) : "";
      var resumedAuto = resumedAutoName ? (" Loaded annotations from <code>" + escHtml(resumedAutoName) + "</code> are shown alongside YASA's predictions.") : "";
      titleEl.textContent = "How Automated Sleep Scoring Works";
      bodyEl.innerHTML =
        "<div class='how-item'>" +
          "<div class='how-item-title'>What this step does</div>" +
          "<p>The YASA model has scored the entire night. Now you can manually review and edit the flagged (red) epochs that fall under the selected confidence threshold." + resumedAuto + "</p>" +
          maHowLine +
        "</div>" +
        "<div class='how-item'>" +
          "<div class='how-item-title'>How to use it</div>" +
          "<ol class='how-modes-list'>" +
            "<li>Click <strong>Prev Flag</strong> / <strong>Next Flag</strong> to jump to uncertain epochs (or check <strong>Show All Epochs</strong> to browse the whole night).</li>" +
            "<li>Inspect the EEG, EOG, and EMG traces alongside the stage probabilities on the right.</li>" +
            waveHowLine +
            "<li>Assign a stage using the buttons or keys (<code>0</code>=W, <code>1</code>=N1, <code>2</code>=N2, <code>3</code>=N3, <code>5</code>=REM, <code>F</code>=ART, <code>G</code>=+MA).</li>" +
            "<li>Use <strong>Export</strong> at the bottom when finished.</li>" +
          "</ol>" +
        "</div>" +
        "<div class='how-tip'><strong>Quick tip:</strong> Use the <strong>Full Screen</strong> mode for a better viewing experience. Score with the <strong>keyboard shortcuts</strong>! You can also <strong>Show All Epochs</strong> and edit what YASA scored, and select multiple epochs by holding <strong>Shift</strong>.</div>";
    }
  }

  /**
   * Refresh mode-specific instructions via `renderScoringHowModal()` and reveal `#scoring_how_modal`.
   */
  function openScoringHowModal() {
    renderScoringHowModal();
    if ($("scoring_how_modal")) $("scoring_how_modal").classList.remove("hidden");
  }

  /**
   * Instantiate persistent hypnogram/waveform controllers (`views.hypno`, `views.wave`) and
   * setup combobox/multi-select widgets (`widgets.*`).
   */
  function initViewsAndWidgets() {
    views.hypno = global.OneraHypnogram.create({
      theme: S.currentTheme,
      onSelectEpochs: function (evt) {
        if (!state.session) return;
        var mx = Math.max(0, state.session.n_ep - 1);
        // Restrict clicks/box-selects to visible markers when Show All is off so hidden normal epochs aren't selected.
        var validSet = state.session.is_manual_mode || state.showAll
          ? null
          : new Set(state.session.epochs.final_stage.reduce(function (acc, st, idx) {
              if (state.session.epochs.is_flagged[idx] || state.session.epochs.is_manual_edit[idx] || state.session.epochs.has_ma[idx] || st === "ART") acc.push(idx);
              return acc;
            }, []));
        var idxs = (evt.epochs || []).filter(function (i) {
          return i >= 0 && i <= mx && (!validSet || validSet.has(i));
        });
        if (!idxs.length) return;
        var curSet = new Set(state.selectedEps);
        if (evt.type === "click" && idxs.length === 1) {
          var ep = idxs[0];
          if (evt.additive) {
            if (curSet.has(ep)) {
              curSet.delete(ep);
              state.selectedEps = Array.from(curSet).sort(function (a, b) { return a - b; });
              // Move focus to the last remaining selected epoch, or keep activeEp intact if empty so waveforms don't jump.
              if (state.selectedEps.length && state.activeEp === ep) {
                state.activeEp = state.selectedEps[state.selectedEps.length - 1];
              }
            } else {
              curSet.add(ep);
              state.selectedEps = Array.from(curSet).sort(function (a, b) { return a - b; });
              state.activeEp = ep;
            }
          } else {
            state.selectedEps = [ep];
            state.activeEp = ep;
          }
        } else {
          // Box-select unions into the existing selection so users can sweep multiple regions (X clears).
          idxs.forEach(function (i) { curSet.add(i); });
          state.selectedEps = Array.from(curSet).sort(function (a, b) { return a - b; });
          state.activeEp = idxs[0];
        }
        views.wave.jumpToEpoch(state.activeEp);
        views.hypno.setSelection(state.activeEp, state.selectedEps, false);
        S.syncWavePrefetchTargets();
        S.updateSummaryAndSidebar();
        S.updateToolbarState();
      }
    });

    views.wave = global.OneraWaveforms.create({
      theme: S.currentTheme,
      onPreviewEpoch: function (epIdx) {
        if (!state.session) return;
        if (state.activeEp === epIdx && state.selectedEps.length === 1 && state.selectedEps[0] === epIdx) {
          return;
        }
        state.activeEp = epIdx;
        state.selectedEps = [epIdx];
        views.hypno.previewEpoch(epIdx);
        S.updateSummaryAndSidebar();
      },
      onPanCommit: function (epIdx) {
        if (!state.session) return;
        state.activeEp = epIdx;
        state.selectedEps = [epIdx];
        views.hypno.setSelection(state.activeEp, state.selectedEps, true);
        S.syncWavePrefetchTargets();
        S.updateSummaryAndSidebar();
        S.updateToolbarState();
      },
      onChannelsChanged: function () {
        S.updateAddChannelSelect();
        S.updateSummaryAndSidebar();
      },
      onAddChannel: function (chName) {
        apiJson("/api/channels/ensure", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ channel: chName })
        }).then(function (chMeta) {
          views.wave.addChannel(chMeta);
          S.updateAddChannelSelect();
          S.updateSummaryAndSidebar();
        }).catch(function (err) {
          alert("Could not load channel " + chName + ": " + err.message);
        });
      }
    });

    widgets.recCombo = S.createComboBox($("rec_combobox"), S.selectRecording);
    widgets.refMs = S.createMultiSelect($("ref_channels_ms"), S.syncConsensusUI);
    widgets.visualMs = S.createMultiSelect($("visual_channels_ms"));
    widgets.customEegMs = S.createMultiSelect($("custom_eeg_ms"), function () {
      S.customEegTouched = true;
      S.syncConsensusUI();
    });

    $("multi_electrode_chk").onchange = S.syncConsensusUI;
    $("preset_select").onchange = S.syncConsensusUI;
    $("primary_eeg_select").onchange = S.syncConsensusUI;
    S.syncConsensusUI();
  }

  /**
   * Wire modal open/close/backdrop dismissal, theme toggle, and collapsible Setup/Consensus cards.
   */
  function bindModals() {
    if ($("how_it_works_btn")) {
      $("how_it_works_btn").onclick = function () {
        if ($("how_it_works_modal")) $("how_it_works_modal").classList.remove("hidden");
      };
    }
    if ($("how_it_works_close_btn")) $("how_it_works_close_btn").onclick = closeHowItWorks;
    if ($("how_it_works_modal")) {
      $("how_it_works_modal").addEventListener("click", function (e) {
        if (e.target === $("how_it_works_modal")) closeHowItWorks();
      });
    }

    if ($("scoring_how_btn")) $("scoring_how_btn").onclick = openScoringHowModal;
    if ($("onera_fs_how_btn")) $("onera_fs_how_btn").onclick = openScoringHowModal;
    if ($("scoring_how_close_btn")) $("scoring_how_close_btn").onclick = closeScoringHowModal;
    if ($("scoring_how_modal")) {
      $("scoring_how_modal").addEventListener("click", function (e) {
        if (e.target === $("scoring_how_modal")) closeScoringHowModal();
      });
    }

    if ($("update_available_pill")) {
      $("update_available_pill").onclick = function () {
        if ($("update_modal")) $("update_modal").classList.remove("hidden");
      };
    }
    if ($("update_modal_close_btn")) $("update_modal_close_btn").onclick = closeUpdateModal;
    if ($("update_modal")) {
      $("update_modal").addEventListener("click", function (e) {
        if (e.target === $("update_modal")) closeUpdateModal();
      });
    }

    $("theme_toggle_btn").onclick = S.cycleTheme;
    $("toggle_about_btn").onclick = function () {
      $("header_features").classList.toggle("hidden");
    };
    $("toggle_config_btn").onclick = function () {
      var body = $("config_body");
      var hide = !body.classList.contains("hidden");
      body.classList.toggle("hidden", hide);
      $("toggle_config_btn").textContent = hide ? "▸ Expand" : "▾ Collapse";
    };
    if ($("consensus_toggle_btn")) {
      $("consensus_toggle_btn").onclick = function () {
        var card = $("consensus_mode_card");
        var isCollapsed = card ? card.classList.contains("is-collapsed") : true;
        S.setConsensusExpanded(isCollapsed);
      };
      S.setConsensusExpanded(S.hasSelectedConsensusFiles() || Boolean(state.session && state.session.is_consensus_mode));
    }
  }

  /**
   * Wire Section 1–2 setup controls: directory scan, wake markers, confidence slider,
   * Resume dropzone/dropdown, Consensus uploads/labels, and the 4 mode launch buttons.
   */
  function bindSetupControls() {
    $("scan_dirs_btn").onclick = S.scanDirectories;
    ["data_dir_input", "output_dir_input"].forEach(function (id) {
      if ($(id)) {
        $(id).addEventListener("input", function () {
          if (S.syncDirCollisionWarnings) S.syncDirCollisionWarnings();
        });
        $(id).addEventListener("change", function () {
          if (S.syncDirCollisionWarnings) S.syncDirCollisionWarnings();
        });
      }
    });
    if ($("lightsoff_select")) {
      $("lightsoff_select").onchange = S.updateRecordingMarkerPills;
    }
    $("add_ignore_pair_btn").onclick = function () {
      state.ignorePairs.push(["", ""]);
      S.renderIgnorePairs();
    };
    $("remove_ignore_pair_btn").onclick = function () {
      if (state.ignorePairs.length > 1) {
        state.ignorePairs.pop();
        S.renderIgnorePairs();
      }
    };
    $("confidence_slider").oninput = function () {
      $("confidence_val").textContent = $("confidence_slider").value + "%";
      S.syncConfidenceSliderTrack();
    };
    S.syncConfidenceSliderTrack();

    if ($("resume_saved_select")) {
      $("resume_saved_select").onchange = function () {
        state.resumeFile = null;
        if ($("resume_file_input")) $("resume_file_input").value = "";
        if ($("resume_file_name")) {
          $("resume_file_name").textContent = S.RESUME_DROP_HINT;
          $("resume_file_name").title = "";
        }
        S.syncResumeSelectedUI(true);
      };
    }
    if ($("resume_restore_cfg_btn")) {
      $("resume_restore_cfg_btn").onclick = function () {
        S.syncResumeSelectedUI(true);
      };
    }
    $("resume_file_input").onchange = function () {
      var f = $("resume_file_input").files && $("resume_file_input").files[0];
      S.setExternalResumeFile(f || null);
    };
    var resumeDrop = $("resume_dropzone");
    if (resumeDrop) {
      ["dragenter", "dragover"].forEach(function (evName) {
        resumeDrop.addEventListener(evName, function (e) {
          e.preventDefault();
          e.stopPropagation();
          resumeDrop.classList.add("is-dragover");
        });
      });
      ["dragleave", "drop"].forEach(function (evName) {
        resumeDrop.addEventListener(evName, function (e) {
          e.preventDefault();
          e.stopPropagation();
          resumeDrop.classList.remove("is-dragover");
        });
      });
      resumeDrop.addEventListener("drop", function (e) {
        var files = e.dataTransfer && e.dataTransfer.files;
        if (files && files[0]) S.setExternalResumeFile(files[0]);
      });
    }

    $("cons_s1_file_input").onchange = function () {
      S.handleConsensusFileChange(1);
    };
    $("cons_s2_file_input").onchange = function () {
      S.handleConsensusFileChange(2);
    };
    S.updateConsensusFilesUI();
    ["cons_s1_label_input", "cons_s2_label_input"].forEach(function (id) {
      $(id).addEventListener("input", function () {
        // Prevent syncConsensusLabelsFromFiles() from overwriting custom labels unless cleared to empty.
        $(id).dataset.userEdited = $(id).value.trim() ? "1" : "";
      });
    });
    $("cons_with_yasa_chk").onchange = function () {
      var on = $("cons_with_yasa_chk").checked;
      $("cons_auto_resolve_chk").disabled = !on;
      if (!on) $("cons_auto_resolve_chk").checked = false;
    };

    $("run_auto_btn").onclick = function () { S.startScoring("auto"); };
    $("start_manual_btn").onclick = function () { S.startScoring("manual"); };
    $("resume_btn").onclick = function () { S.startScoring("resume"); };
    $("run_consensus_btn").onclick = function () { S.startScoring("consensus"); };
  }

  /**
   * Wire Section 3 scoring toolbar, fullscreen state listeners, and capture-phase keyboard shortcuts.
   */
  function bindScoringAndShortcutControls() {
    $("cons_accept_s1_btn").onclick = function () { S.acceptConsensusScorer(1); };
    $("cons_accept_s2_btn").onclick = function () { S.acceptConsensusScorer(2); };

    $("btn_prev_flag").onclick = function () {
      if (!state.session) return;
      var fl = state.session.jump_indices || [];
      if (!fl.length) return;
      var cur = state.activeEp;
      // Default to last flag for cyclic wraparound when cur <= fl[0].
      var tgt = fl[fl.length - 1];
      for (var i = fl.length - 1; i >= 0; i--) { if (fl[i] < cur) { tgt = fl[i]; break; } }
      S.jumpSingle(tgt, { animate: true });
    };
    $("btn_next_flag").onclick = function () {
      if (!state.session) return;
      var fl = state.session.jump_indices || [];
      if (!fl.length) return;
      var cur = state.activeEp;
      // Default to first flag for cyclic wraparound when cur >= fl[fl.length - 1].
      var tgt = fl[0];
      for (var i = 0; i < fl.length; i++) { if (fl[i] > cur) { tgt = fl[i]; break; } }
      S.jumpSingle(tgt, { animate: true });
    };
    $("btn_prev_ep").onclick = function () { S.jumpSingle(state.activeEp - 1, { animate: true }); };
    $("btn_next_ep").onclick = function () { S.jumpSingle(state.activeEp + 1, { animate: true }); };
    $("btn_unselect").onclick = S.unselectEpochs;

    $("btn_stage_w").onclick = function () { S.applyStage("W"); };
    $("btn_stage_n1").onclick = function () { S.applyStage("N1"); };
    $("btn_stage_n2").onclick = function () { S.applyStage("N2"); };
    $("btn_stage_n3").onclick = function () { S.applyStage("N3"); };
    $("btn_stage_s4").onclick = function () { S.applyStage("S4"); };
    $("btn_stage_rem").onclick = function () { S.applyStage("REM"); };
    $("btn_stage_art").onclick = function () { S.applyStage("ART"); };
    $("btn_toggle_ma").onclick = S.toggleMa;
    $("btn_revert").onclick = S.revertLast;
    $("btn_clear_all").onclick = S.clearAllEdits;

    $("chk_auto_advance").onchange = function () {
      state.autoAdvance = $("chk_auto_advance").checked;
      S.syncWavePrefetchTargets();
    };
    $("chk_show_all").onchange = function () {
      if (!state.session) return;
      state.showAll = $("chk_show_all").checked;
      if (!state.showAll) {
        // Prune hidden normal epochs from selection so shortcuts cannot silently edit them.
        var ep = state.session.epochs;
        state.selectedEps = state.selectedEps.filter(function (i) {
          return ep.is_flagged[i] || ep.is_manual_edit[i] || ep.final_stage[i] === "ART" || ep.has_ma[i];
        });
      }
      views.hypno.updateState(S.computeHypnoDerived(), state.activeEp, state.selectedEps, false);
      S.updateSummaryAndSidebar();
      S.updateToolbarState();
    };

    $("onera_fs_btn").onclick = S.toggleFS;
    $("onera_keys_btn").onclick = function () {
      state.showKeys = !state.showKeys;
      S.syncFSUI();
    };

    var onFsChange = function () {
      if (!S.getFsEl() && state.isFS) {
        state.isFS = false;
        S.syncFSUI();
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);

    // Capture phase intercepts scoring shortcuts before focused buttons or sliders consume them.
    global.addEventListener("keydown", function (e) {
      if (C.isSafetyModalOpen && C.isSafetyModalOpen()) return;
      // Escape dismissal priority: modals -> hypnogram image menu -> waveform ruler -> native/CSS fullscreen.
      var modalEl = $("how_it_works_modal");
      if (e.key === "Escape" && modalEl && !modalEl.classList.contains("hidden")) {
        e.preventDefault();
        closeHowItWorks();
        return;
      }
      var scoringModalEl = $("scoring_how_modal");
      if (e.key === "Escape" && scoringModalEl && !scoringModalEl.classList.contains("hidden")) {
        e.preventDefault();
        closeScoringHowModal();
        return;
      }
      var updateModalEl = $("update_modal");
      if (e.key === "Escape" && updateModalEl && !updateModalEl.classList.contains("hidden")) {
        e.preventDefault();
        closeUpdateModal();
        return;
      }
      if (e.key === "Escape" && S.isHypnoImgMenuOpen()) {
        e.preventDefault();
        S.closeHypnoImgExportMenu();
        return;
      }
      if (e.key === "Escape" && views.wave && views.wave.hasRuler && views.wave.hasRuler()) {
        e.preventDefault();
        views.wave.clearRuler();
        return;
      }
      if (e.key === "Escape" && state.isFS && !S.getFsEl()) {
        // Browser DOM fullscreen handles Escape natively via fullscreenchange; handle pywebview/CSS FS here.
        state.isFS = false;
        if (S.hasNativeFs()) {
          try { global.pywebview.api.set_fullscreen(false); } catch (err) {}
        }
        S.syncFSUI();
        return;
      }
      if (!state.session) return;
      // Block shortcuts inside text/number/select inputs, while allowing them when focus rests on toolbar toggles/sliders.
      var tg = (e.target && e.target.tagName || "").toUpperCase();
      if (tg === "TEXTAREA" || tg === "SELECT") return;
      if (tg === "INPUT") {
        var tp = (e.target.type || "text").toLowerCase();
        if (tp !== "checkbox" && tp !== "radio" && tp !== "button" && tp !== "range" && tp !== "submit" && tp !== "reset") return;
      }
      if (e.target && e.target.isContentEditable) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "z" || e.key === "Z")) {
        e.preventDefault();
        S.revertLast();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Check both e.code and e.key so numpad and non-US layouts (e.g. AZERTY) work reliably.
      var c = e.code || "", k = e.key || "";
      var act = null;
      if (c === "Digit0" || c === "Numpad0" || k === "0") act = "W";
      else if (c === "Digit1" || c === "Numpad1" || k === "1") act = "N1";
      else if (c === "Digit2" || c === "Numpad2" || k === "2") act = "N2";
      else if (c === "Digit3" || c === "Numpad3" || k === "3") act = "N3";
      else if (c === "Digit5" || c === "Numpad5" || k === "5") act = "REM";
      else if (c === "KeyF" || k === "f" || k === "F") act = "ART";
      else if (c === "KeyG" || k === "g" || k === "G") act = "MA";
      else if (c === "KeyX" || k === "x" || k === "X") act = "UNSELECT";
      else if (c === "Backspace" || k === "Backspace") act = "REVERT";
      else if (c === "ArrowLeft" || k === "ArrowLeft") act = "PREV";
      else if (c === "ArrowRight" || k === "ArrowRight") act = "NEXT";
      else if (c === "ArrowUp" || k === "ArrowUp") act = "AMP_UP";
      else if (c === "ArrowDown" || k === "ArrowDown") act = "AMP_DOWN";
      if (!act) return;
      // Ignore auto-repeat on stage/toggle/revert keys to avoid accidental multi-epoch overwrites with Auto-Advance.
      if (e.repeat && act !== "PREV" && act !== "NEXT" && act !== "AMP_UP" && act !== "AMP_DOWN") return;

      e.preventDefault();
      if (act === "PREV") S.jumpSingle(state.activeEp - 1, { animate: true });
      else if (act === "NEXT") S.jumpSingle(state.activeEp + 1, { animate: true });
      // Smaller full-scale uV zooms traces taller, so AMP_UP steps -1 and AMP_DOWN steps +1.
      else if (act === "AMP_UP") { if (views.wave) views.wave.stepAmpScale(-1); }
      else if (act === "AMP_DOWN") { if (views.wave) views.wave.stepAmpScale(1); }
      else if (act === "REVERT") { if (state.session.can_undo) S.revertLast(); }
      else if (act === "UNSELECT") S.unselectEpochs();
      else if (act === "MA") S.toggleMa();
      else S.applyStage(act);
    }, true);
  }

  /**
   * Hydrate startup workspace state (`GET /api/state`, optional active `/api/session`, and `/api/update-check`).
   */
  function hydrateInitialState() {
    apiJson("/api/state").then(function (initSt) {
      if (initSt.version && $("about_version_pill")) {
        $("about_version_pill").textContent = "v" + initSt.version;
        $("about_version_pill").classList.remove("hidden");
      }
      if (initSt.data_dir) $("data_dir_input").value = initSt.data_dir;
      if (initSt.output_dir) $("output_dir_input").value = initSt.output_dir;
      if (S.syncDirCollisionWarnings) S.syncDirCollisionWarnings();
      if (initSt.scanned && initSt.recordings && initSt.recordings.length) {
        $("recording_selector_row").classList.remove("hidden");
        $("scan_callout").className = "onera-callout is-info";
        $("scan_callout").innerHTML = "Found <strong>" + initSt.recordings.length + "</strong> recording(s).";
        var selKey = initSt.selected_recording ? initSt.selected_recording.recording_key : initSt.recordings[0];
        widgets.recCombo.setOptions(initSt.recordings, selKey);
        if (initSt.selected_recording) S.renderRecordingMeta(initSt.selected_recording);
        else if (selKey) S.selectRecording(selKey);
      } else if (initSt.saved_path_missing) {
        $("scan_callout").className = "onera-callout";
        $("scan_callout").textContent = "Saved folder was not found on disk. Update the paths above and click Scan & Load Directories.";
      }
      if (initSt.has_session) {
        apiJson("/api/session").then(S.applySession).catch(function () {});
      }
    }).catch(function () {});

    apiJson("/api/update-check").then(function (info) {
      if (!info || !info.available || !info.latest_version) return;
      if ($("update_pill_label")) {
        $("update_pill_label").textContent = "Update v" + info.latest_version + " available";
      }
      if ($("update_cur_ver")) {
        $("update_cur_ver").textContent = "v" + (info.current_version || "0.0.0");
      }
      if ($("update_lat_ver")) {
        $("update_lat_ver").textContent = "v" + info.latest_version;
      }
      if ($("update_release_link") && info.release_url) {
        $("update_release_link").href = info.release_url;
      }
      if ($("update_available_pill")) {
        $("update_available_pill").classList.remove("hidden");
      }
    }).catch(function () {});
  }

  /**
   * Application bootstrap: connect lifecycle SSE, apply initial theme, init views/widgets, bind controls, and hydrate.
   */
  function init() {
    // Hold an open SSE stream so backend LifecycleManager detects tab closure for auto-exit.
    C.bindLifecycle("/api/lifecycle");
    S.applyTheme(S.currentTheme);
    initViewsAndWidgets();
    bindModals();
    bindSetupControls();
    bindScoringAndShortcutControls();
    S.bindExportControls();
    hydrateInitialState();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})(window);
