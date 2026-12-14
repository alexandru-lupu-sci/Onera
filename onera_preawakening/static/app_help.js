/**
 * @fileoverview Workflow-oriented "How It Works" contextual help modal content
 * (`HOW_CONTENT`) and modal open/close DOM controller.
 */
(function (global) {
  "use strict";

  var PA = global.OneraPreAwakening;
  var $ = PA.$;

  var HOW_CONTENT = {
    import: {
      title: "1. Import & Targeting",
      sections: [
        {
          title: "1. What This Step Does",
          body: "Pairs each raw EEG/PSG recording with its sleep scoring and event marker file, then sets the pre-awakening time window to analyze before every awakening (default <code>10 min</code>)."
        },
        {
          title: "2. Step-by-Step",
          listTag: "ol",
          list: [
            "<strong>Choose your folders:</strong> Enter your <strong>Raw Data Path</strong> (<code>.vhdr</code>, <code>.edf</code>, <code>.bdf</code>, <code>.fif</code>, <code>.set</code>, <code>.gdf</code>) and your <strong>Markers / Scoring Path</strong> (<code>.Markers</code>, <code>.vmrk</code>, <code>.tsv</code>, <code>.csv</code>, <code>.txt</code>, <code>.onera.json</code>). Leave the Markers path blank if scoring files sit inside the same folder tree as the raw recordings.",
            "<strong>Click Scan &amp; Load:</strong> Onera scans your folders recursively and pairs each recording with its matching scoring file.",
            "<strong>Pick a recording and check the summary bar:</strong> Choose a file in <strong>Select Recording</strong> and verify the paired raw file, sampling rate, awakening count, and detected marker labels.",
            "<strong>Set your awakening target:</strong> Pick your <strong>Awakening Marker</strong> and set the <strong>Pre-Awakening Window (min)</strong> (how many minutes right before each awakening to analyze).",
            "<strong>Add experimental markers (optional):</strong> Select any stimulus or cue labels in <strong>Event / Stimulation Markers (Optional)</strong> to show them on plots, measure event-to-awakening timing, and compare pre- vs. post-stimulus windows later."
          ]
        },
        {
          title: "3. Common Questions &amp; Settings",
          listTag: "ul",
          list: [
            "<strong>Align awakening marker to nearest Wake (W) onset:</strong> Manual button presses often lag behind actual waking by several seconds, letting awake movement enter the end of the window. Turn this on to snap each awakening marker to the closest scored <code>W</code> onset within your search window (default <code>±60 s</code>; equidistant ties snap earlier).",
            "<strong>Marker Sampling Rate (Hz):</strong> Must match the sampling rate used to encode sample positions in your marker file. Double-check this if a <code>.Markers</code> file was exported after downsampling while the raw EEG stayed at its original rate (Onera warns when rates disagree).",
            "<strong>Working with multiple participants?</strong> Test your settings on one night here first, then switch to <strong>Batch Export</strong> (top right) to process the whole study at once."
          ]
        }
      ],
      tip: "<strong>Next step:</strong> Once a recording and awakening marker are selected, <strong>Stages</strong> and <strong>Whole-Night</strong> are already ready below. Continue to <strong>Step 2: Signal Pre-Processing</strong> to load and filter the EEG signals."
    },
    preprocess: {
      title: "2. Signal Pre-Processing",
      sections: [
        {
          title: "1. What This Step Does",
          body: "Extracts each pre-awakening segment from the raw recording, optionally re-references and repairs bad EEG channels, and filters out slow drift and power-line noise."
        },
        {
          title: "2. Step-by-Step",
          listTag: "ol",
          list: [
            "<strong>Check EEG Reference Channels:</strong> Mastoid leads (<code>M1</code>, <code>M2</code>, <code>A1</code>, <code>A2</code>) auto-fill when detected and are subtracted from <strong>EEG channels only</strong> (EOG, EMG, ECG, and respiration are not touched). Clear this box if your EEG is already referenced (such as bipolar channels or pre-referenced exports) to avoid double-referencing.",
            "<strong>Handle bad channels (if any):</strong> Put detached, broken, or non-scalp channels in <strong>Exclude Bad Channels (drop)</strong> to remove them. Put noisy scalp EEG leads in <strong>Interpolate Bad Channels (spherical spline)</strong> to rebuild them from nearby clean electrodes.",
            "<strong>Check filter settings:</strong> Default filters (<code>0.3–45 Hz</code> bandpass and <code>50 Hz</code> notch) suit most European sleep EEG recordings. Set <strong>Notch</strong> to <code>60</code> for North America, or <code>0</code> to disable it.",
            "<strong>Click ▶ Run Signal Pre-Processing:</strong> Loads and filters all awakening segments for this recording.",
            "<strong>Verify the filters:</strong> Click <strong>▸ Check Filter PSDs</strong> in the Step 2 header to compare <strong>BEFORE Filters</strong> vs. <strong>AFTER Filters</strong> and confirm that slow drift and <code>50/60 Hz</code> spikes are removed without flattening sleep rhythms."
          ]
        },
        {
          title: "3. Technical Details",
          listTag: "ul",
          list: [
            "<strong>Edge padding:</strong> Each pre-awakening segment is cut with <code>20 s</code> of extra signal on both sides before filtering, then trimmed back to prevent filter edge ringing.",
            "<strong>Filter design:</strong> Zero-phase FIR bandpass (default <code>0.3–45 Hz</code> for EEG/EOG, <code>10–90 Hz</code> for EMG) plus harmonic mains notch (<code>50/60 Hz</code>). Setting <strong>High-Pass</strong> to <code>0</code> disables high-pass filtering. ECG and respiration stay unfiltered here and are filtered later in Autonomic Physiology.",
            "<strong>Interpolation requirements:</strong> 3D spherical spline interpolation requires a standard 10–20 channel name and at least <code>3</code> clean scalp EEG channels with known 3D positions.",
            "<strong>Changing Step 1 later:</strong> Updating targeting settings in Step 1 marks Step 2 stale until you click <strong>▶ Run Signal Pre-Processing</strong> again."
          ]
        }
      ],
      tip: "<strong>Next step:</strong> Move to <strong>Step 3: Artifact Rejection</strong> to inspect clean epoch counts and unlock the analysis modules."
    },
    artifacts: {
      title: "3. Artifact Rejection",
      sections: [
        {
          title: "1. What This Step Does",
          body: "Splits each pre-awakening segment into short epochs (default <code>4 s</code>) and removes noisy segments caused by movement, loose electrodes, or muscle tension before spectral and connectivity metrics are calculated."
        },
        {
          title: "2. Step-by-Step",
          listTag: "ol",
          list: [
            "<strong>Inspect Awakenings Retention:</strong> Check how many clean epochs remain for each awakening (<code>clean/total</code>). Click any awakening chip to inspect its <strong>PSD BEFORE Rejection</strong>, <strong>PSD AFTER Rejection</strong>, and <strong>Rejection Summary</strong> charts.",
            "<strong>Adjust thresholds if needed:</strong> Drag any slider or uncheck a criterion box to turn that check off. Clean counts and charts update immediately without re-running Step 2 (click <strong>↺ Reset</strong> to restore defaults).",
            "<strong>Confirm to unlock analysis:</strong> When the cleaned spectra look good, click <strong>✓ Confirm Artifact Rejection &amp; Unlock Analysis</strong>. By default, Setup Pipeline collapses into a 1-line ribbon (click <strong>Edit Configuration</strong> anytime to reopen it, or uncheck <strong>Auto-collapse after confirm</strong> to keep it open)."
          ]
        },
        {
          title: "3. Troubleshooting",
          listTag: "ul",
          list: [
            "<strong>Zero or very few clean epochs (e.g. <code>0/150</code>):</strong> Check <strong>Top artifact channels</strong> right above the awakening chips. If one faulty electrode causes most rejections, go back to Step 2, move it to <strong>Exclude Bad Channels</strong> or <strong>Interpolate Bad Channels</strong>, and re-run Step 2.",
            "<strong>Chin muscle tension rejecting clean EEG:</strong> Raise the <strong>Max EMG PTP</strong> slider or uncheck its box to skip chin-EMG rejection for this recording (disabled checks are logged in exports)."
          ]
        },
        {
          title: "4. Technical Details",
          listTag: "ul",
          list: [
            "<strong>Four checks in priority order:</strong> Each non-overlapping epoch (<code>2–30 s</code>, default <code>4 s</code>) is screened in order: <strong>Min Flatline</strong> (<code>&lt; 0.5 µV</code>, disconnected leads), <strong>Max EEG PTP</strong> (<code>&gt; 400 µV</code>, large movement/blinks), <strong>Max Step</strong> (<code>&gt; 50 µV/ms</code>, sharp spikes/pops), and <strong>Max EMG PTP</strong> (<code>&gt; 100 µV</code>, chin muscle bursts).",
            "<strong>Automatic safeguards:</strong> Epochs with missing or non-finite (<code>NaN</code>/<code>Inf</code>) EEG or EMG samples are always rejected, even if all checkboxes are unchecked. Leg and tibial EMG channels (<code>TIB</code>, <code>LEG</code>) are ignored automatically so leg movements never discard clean scalp EEG."
          ]
        }
      ],
      tip: "<strong>Once unlocked:</strong> Use the top module bar to switch analyses, click a pin icon or <strong>Pin All</strong> to view modules together, and use <strong>Active</strong> or <strong>Single Awakening / Mean (All) / By Condition</strong> to switch what is displayed."
    },
    stages: {
      title: "Pre-Awakening Sleep Stages",
      sections: [
        {
          title: "1. What This Shows",
          body: "Summarizes the scored 30-second sleep stages inside each awakening's pre-awakening window, along with the latest selected experimental event and how long before awakening it occurred."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Available right after Step 1:</strong> Review this table before pre-processing to confirm your awakenings fall in the sleep stages you expect.",
            "<strong>Switch active awakening:</strong> Once Step 3 is confirmed, click any row to jump directly to that awakening across all unlocked analysis modules.",
            "<strong>Export:</strong> Click <strong>⬇ CSV</strong> or <strong>⬇ XLSX</strong> to download this table on its own."
          ]
        },
        {
          title: "3. Reading the Columns &amp; Technical Details",
          listTag: "ul",
          list: [
            "<strong>Stage columns (<code>W</code>, <code>N1</code>, <code>N2</code>, <code>N3</code>, <code>REM</code>):</strong> Report counts of 30-second epochs in the window (for example, <code>20</code> epochs = <code>10 min</code>).",
            "<strong>Last Stage at Awakening vs. Dominant Stage:</strong> <strong>Last Stage at Awakening</strong> is the final stage right before waking up. <strong>Dominant Stage</strong> is the most frequent stage across the whole window, so a window with long early wakefulness can show Dominant <code>W</code> even if the participant woke from <code>N2</code>.",
            "<strong>Stage Sequence:</strong> Compresses consecutive identical epochs into the final four stage transitions before awakening.",
            "<strong>Wake Alignment (s):</strong> Shown when Wake-onset alignment is enabled in Step 1. Negative values (<code>-</code>) shifted the awakening earlier; positive values (<code>+</code>) shifted it later.",
            "<strong>End-of-window guard:</strong> If the final 30-second epoch straddles the awakening marker and is scored <code>W</code>, <code>ART</code>, or <code>UNS</code>, Onera drops it automatically so waking movement does not overwrite the true pre-awakening stage."
          ]
        }
      ]
    },
    hypno: {
      title: "Whole-Night Architecture (Hypnogram & YASA Statistics)",
      sections: [
        {
          title: "1. What This Shows",
          body: "Plots the full-night 30-second hypnogram with awakening and event markers, alongside whole-night clinical sleep statistics computed by YASA."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Zoom and pan:</strong> Scroll over the hypnogram to zoom into a sleep cycle, drag horizontally to pan, or click <strong>Full Night</strong> to reset the view.",
            "<strong>Edit displayed markers:</strong> Pick visible labels in <strong>Markers Displayed on Hypnogram</strong>. Hover over any marker label along the top axis to rename or hide it before exporting (click <strong>↺ Reset Visuals</strong> to restore defaults).",
            "<strong>Metric formulas:</strong> Click <strong>▸ Clinical Metric Definitions</strong> above the summary cards for exact formulas and typical reference ranges.",
            "<strong>Export:</strong> Click <strong>Save Figure ▾</strong> for PNG/SVG figures, or <strong>⬇ Stats CSV</strong> / <strong>⬇ Stats XLSX</strong> for the whole-night table."
          ]
        },
        {
          title: "3. Technical Details",
          listTag: "ul",
          list: [
            "<strong>Timeline axes:</strong> Displays 30-second sleep stages against elapsed time and 24-hour clock time (when present in the recording header), with awakenings (<code>A#1</code>, <code>A#2</code>, ...) and selected events shown as vertical dashed lines.",
            "<strong>Whole-night scope:</strong> All YASA statistics (<code>TST</code>, <code>TIB</code>, <code>SPT</code>, <code>SE</code>, <code>SME</code>, <code>WASO</code>, <code>SOL</code>, <code>SFI</code>, stage durations in minutes, and <code>%TST</code>) are computed across the <strong>entire scored night</strong>. Changing the pre-awakening window length or Step 3 artifact thresholds does not alter these numbers."
          ]
        }
      ]
    },
    spectral: {
      title: "Spectral Power (PSD) & Aperiodic 1/f",
      sections: [
        {
          title: "1. What This Shows",
          body: "Measures how much EEG power sits in each sleep frequency band and separates the sloping broadband background (<code>1/f</code>) from rhythmic oscillatory peaks (such as alpha or spindles)."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Pick band preset and units:</strong> Switch <strong>Frequency Band Preset</strong> between <strong>Clinical Sleep</strong> and <strong>Standard EEG</strong>, and choose <strong>Absolute (µV²)</strong> or <strong>Relative (%)</strong>.",
            "<strong>Mean vs. Median across epochs:</strong> <strong>Mean</strong> averages all clean epochs; <strong>Median</strong> reduces the impact of occasional outlier epochs that slipped past Step 3.",
            "<strong>Adjust the 1/f overlay:</strong> Keep <strong>Overlay Aperiodic 1/f Fit &amp; Peaks</strong> checked to display the background fit and detected peaks. Adjust <strong>1/f Min (Hz)</strong> / <strong>1/f Max (Hz)</strong> if needed (default <code>1–40 Hz</code> stays below <code>50/60 Hz</code> notches). Click <strong>Clean PSD (Hide Bands)</strong> to hide colored band shading.",
            "<strong>Export:</strong> Click <strong>Save Figure ▾</strong> on the plot. Download channel bandpower with <strong>⬇ CSV</strong> / <strong>⬇ XLSX</strong> above the top table, and aperiodic parameters/peaks with <strong>⬇ 1/f CSV</strong> / <strong>⬇ 1/f XLSX</strong> below."
          ]
        },
        {
          title: "3. Reading the Results &amp; Technical Details",
          listTag: "ul",
          list: [
            "<strong>Welch PSD settings:</strong> Computed with a <code>4 s</code> Hamming window (<code>0.25 Hz</code> resolution, <code>0.5–45 Hz</code>) across Step 3 clean epochs and integrated per band.",
            "<strong>Reading 1/f metrics:</strong> A fixed-mode (no-knee) model fits the broadband slope over your chosen frequency span. <strong>1/f Exponent (Slope)</strong> is positive for normal spectral decay, steeper in deep NREM, and flatter (closer to <code>0</code>) in REM or Wake; negative values usually signal high-frequency muscle noise. <strong>1/f Offset</strong> gives <code>log10</code> power at <code>1 Hz</code>, and <strong>Model Fit (R²)</strong> scores goodness of fit.",
            "<strong>Why Relative (%) can total over 100%:</strong> In the <strong>Clinical Sleep</strong> preset, <code>Alpha</code> (<code>8–12 Hz</code>) and <code>Slow spindles</code> (<code>11–13 Hz</code>) overlap across <code>11–12 Hz</code>, so summing all six bands can slightly exceed <code>100%</code>."
          ]
        }
      ],
      tip: "<strong>Tip:</strong> Your selected <strong>Frequency Band Preset</strong> and <strong>Power Metric</strong> (<code>µV²</code> or <code>%</code>) are shared automatically with <strong>Topomaps</strong> and <strong>Export</strong>."
    },
    trajectory: {
      title: "Pre-Awakening Time-Course Trajectory",
      sections: [
        {
          title: "1. What This Shows",
          body: "Shows how frequency band power and sleep-depth ratios change minute by minute leading up to awakening (<code>-T</code> → <code>0 min</code>), plotted over the scored sleep-stage background."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Set time resolution:</strong> Switch <strong>Time Bin Width</strong> between <code>30 s</code> (finer detail), <code>60 s</code>, and <code>120 s</code> (smoother curves).",
            "<strong>Pick channels and bands:</strong> Choose which electrodes to average in <strong>EEG Channels (Mean)</strong>, and click pills under <strong>Visible Frequency Bands</strong> to show or hide curves (at least one band stays active).",
            "<strong>Markers &amp; export:</strong> Hover event markers along the top axis to rename or hide them (<strong>↺ Reset Markers</strong> restores all). Click <strong>Save Figure ▾</strong> on either plot, or <strong>⬇ CSV</strong> / <strong>⬇ XLSX</strong> for the time-bin table."
          ]
        },
        {
          title: "3. Reading the Results &amp; Technical Details",
          listTag: "ul",
          list: [
            "<strong>Backward-anchored bins:</strong> Time bins count backward from awakening (<code>0 min</code>), so the last bin always ends flush at awakening and any partial remainder sits at the earliest edge (<code>-T</code>). Bins with zero clean epochs remain empty gaps rather than connecting across missing data.",
            "<strong>Arousal &amp; Depth Ratios:</strong> <strong>SWA/Beta</strong> (<code>0.5–4 Hz</code> / <code>15–25 Hz</code>) drops as sleep lightens or arousal rises; <strong>Alpha/Theta</strong> (<code>8–12 Hz</code> / <code>4–8 Hz</code>) tracks alpha intrusion relative to theta. Both ratios are always computed from <strong>absolute power (µV²)</strong> on dual Y-axes, even when Bandpower is set to <code>Relative (%)</code>."
          ]
        }
      ]
    },
    micro: {
      title: "Spindles, Slow Oscillations & Coupling",
      sections: [
        {
          title: "1. What This Shows",
          body: "Detects individual sleep spindles and slow oscillations (SOs) across clean EEG epochs, measures how tightly spindles lock to the slow-wave cycle (phase-amplitude coupling), and reports scored micro-arousal (<code>+MA</code>) density."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Pick the spindle band:</strong> Keep <strong>12–15 Hz (Standard)</strong> for classic spindles, or switch to <strong>11–16 Hz (Broad)</strong> to include slower frontal (<code>11–12 Hz</code>) and faster centroparietal (<code>15–16 Hz</code>) spindles.",
            "<strong>Inspect the timeline:</strong> Hover raster ticks for exact timing, frequency, and amplitude. Coral blocks mark Step 3 rejected epochs. Hover top event markers to rename or hide them (<strong>↺ Reset Markers</strong> restores all).",
            "<strong>Read the coupling polar plot:</strong> The 18-bin circular histogram shows which phase of the slow oscillation spindles cluster around.",
            "<strong>Export:</strong> Click <strong>Save Figure ▾</strong> on either chart, and download the event and coupling tables separately with their <strong>⬇ CSV</strong> / <strong>⬇ XLSX</strong> buttons."
          ]
        },
        {
          title: "3. Reading the Results &amp; Technical Details",
          listTag: "ul",
          list: [
            "<strong>Totals vs. Densities:</strong> <strong>Spindles (Total)</strong> and <strong>Slow Waves (Total)</strong> sum detections across all EEG channels. <strong>Spindle Density</strong> and <strong>SW Density</strong> (<code>/min</code>) report the average per-channel rate per minute of clean EEG.",
            "<strong>SO–Spindle Coupling:</strong> Onera computes the Hilbert phase of the <code>0.3–1.5 Hz</code> slow oscillation (padded <code>±0.25 s</code>) at each spindle peak. <strong>Coupling Strength (MVL)</strong> ranges from <code>0</code> (uniform/no locking) to <code>1</code> (perfect locking), and <strong>Preferred SO Phase</strong> near <code>0°</code> indicates up-state locking.",
            "<strong>Why counts or coupling can be 0:</strong> Detection runs across <strong>all clean epochs regardless of sleep stage</strong>, so Wake- or REM-dominated windows naturally yield <code>0</code> slow oscillations and no coupling. Both <code>MVL</code> and Rayleigh <code>p</code> require at least <code>2</code> coupled spindles (a single coupled spindle reports preferred phase only)."
          ]
        }
      ]
    },
    rem: {
      title: "REM Density — Rapid Eye Movements & Phasic/Tonic REM",
      sections: [
        {
          title: "1. What This Shows",
          body: "Detects rapid eye movements from EOG signals during the pre-awakening window, separates active phasic REM bursts from quiet tonic REM, and compares the window to the participant's whole-night REM baseline."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Verify EOG channels:</strong> Leave <strong>EOG Channel 1</strong> and <strong>EOG Channel 2 / ROC</strong> on <strong>Auto-detect</strong> for standard montages, or choose leads manually (picking Channel 1 alone runs single-channel detection).",
            "<strong>Check Detection Scope:</strong> Default <strong>REM Epochs Only</strong> analyzes only scored 30-second <code>REM</code> epochs in the window. If this awakening came from NREM or Wake, Onera shows an info notice with the whole-night baseline; switch to <strong>Full Window</strong> to inspect eye movements regardless of stage.",
            "<strong>Tune thresholds (optional):</strong> Adjust <strong>Min Amp (µV)</strong> (default <code>50 µV</code>), <strong>Min Dur (s)</strong> (<code>0.3 s</code>), and <strong>Max Dur (s)</strong> (<code>1.2 s</code>) if EOG gain differs substantially across participants.",
            "<strong>Stimulus contrast &amp; export:</strong> When an experimental event marker falls inside the window, pre- vs. post-marker REM density shifts appear above the trace. Export the chart with <strong>Save Figure ▾</strong> and the event list with <strong>⬇ CSV</strong> / <strong>⬇ XLSX</strong>."
          ]
        },
        {
          title: "3. Reading the Results &amp; Technical Details",
          listTag: "ul",
          list: [
            "<strong>Detection method:</strong> Uses cleaned <code>0.5–5 Hz</code> EOG signals. Onera automatically runs YASA binocular antiphase detection when a left/right pair (such as <code>LOC</code>/<code>ROC</code>) is present, or bandpass peak detection for bipolar and single-channel EOG.",
            "<strong>Key metrics:</strong> <strong>REM Density (/min)</strong> counts eye movements per analyzed minute. <strong>3s Mini-Epoch Density (%)</strong> gives the percentage of 3-second slices containing at least <code>1</code> eye movement. <strong>Phasic vs. Tonic REM (%)</strong> pads each event by <code>±1 s</code> and merges gaps <code>≤ 3 s</code> to separate phasic bursts from quiet tonic REM. <strong>Whole-Night REM</strong> provides the full-night reference rate."
          ]
        }
      ]
    },
    complexity: {
      title: "Signal Complexity & Entropy",
      sections: [
        {
          title: "1. What This Shows",
          body: "Measures how irregular and varied the EEG waveform is across the pre-awakening window. These metrics are often used to track cortical activation and dreaming before awakening."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Inspect per-channel values:</strong> The left chart and table break down complexity per electrode so you can spot regional differences (such as higher posterior complexity).",
            "<strong>Track changes over time:</strong> Switch <strong>Time-Course Bin Size</strong> between <code>30 s</code>, <code>60 s</code>, and <code>120 s</code> and click metric pills to show or hide curves.",
            "<strong>Raw vs. Z-Score:</strong> <strong>Raw</strong> plots <code>0–1</code> indices on the left Y-axis and Hjorth metrics on the right Y-axis. Switch to <strong>Z-Score</strong> to standardize each curve in SD units so relative changes can be compared on one scale.",
            "<strong>Export:</strong> Hover top event markers to rename or hide them (<strong>↺ Reset Markers</strong> restores all), save charts with <strong>Save Figure ▾</strong>, or download per-channel metrics with <strong>⬇ CSV</strong> / <strong>⬇ XLSX</strong>."
          ]
        },
        {
          title: "3. Reading the Results &amp; Technical Details",
          listTag: "ul",
          list: [
            "<strong>Lempel-Ziv Complexity (LZC):</strong> Measures binary pattern incompressibility after median-thresholding (higher = less predictable, more desynchronized; can slightly exceed <code>1.0</code> on short noisy epochs).",
            "<strong>Permutation Entropy (order <code>3</code>, <code>0–1</code>):</strong> Measures variety of short local up/down waveform patterns.",
            "<strong>Spectral Entropy (<code>0–1</code>):</strong> Measures how flat the <code>0.5–45 Hz</code> spectrum is (<code>1</code> = flat broadband noise, <code>0</code> = pure sine wave).",
            "<strong>Hjorth Mobility (Hz) &amp; Complexity:</strong> Time-domain estimates of mean frequency (Mobility) and bandwidth spread (Complexity).",
            "<strong>Sampling-rate standardization:</strong> Signals sampled above <code>100 Hz</code> are automatically downsampled to <code>100 Hz</code> before computing <code>LZC</code> and <code>Permutation Entropy</code> so values stay comparable across different recording sampling rates."
          ]
        }
      ]
    },
    asymmetry: {
      title: "Regions, Hot Zone & Functional Connectivity (dwPLI²)",
      sections: [
        {
          title: "1. What This Shows",
          body: "Groups two spatial EEG analyses under one module (use the sub-tabs in the top right of the card to switch): <strong>Asymmetry &amp; Hot Zone</strong> for regional power contrasts, and <strong>Connectivity (dwPLI²)</strong> for electrode-pair phase synchronization."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Switch sub-tabs:</strong> Toggle between <strong>Asymmetry &amp; Hot Zone</strong> and <strong>Connectivity (dwPLI²)</strong> in the card header. Each sub-tab has its own <strong>Frequency Band</strong> selector and <strong>⬇ CSV</strong> / <strong>⬇ XLSX</strong> export buttons.",
            "<strong>Pick a frequency band:</strong> Asymmetry covers <code>Alpha</code>, <code>SWA</code>, <code>Theta</code>, and <code>Beta</code>; Connectivity covers all 6 Clinical Sleep bands (adding <code>Slow Spindles</code> and <code>Fast Spindles</code>).",
            "<strong>Export:</strong> Save figures via <strong>Save Figure ▾</strong>, or download pair/gradient and connectivity tables via <strong>⬇ CSV</strong> / <strong>⬇ XLSX</strong>."
          ]
        },
        {
          title: "3. Reading the Results &amp; Technical Details",
          listTag: "ul",
          list: [
            "<strong>Hemispheric Asymmetry (<code>ln(Right) − ln(Left)</code>):</strong> Positive values mean stronger right-hemisphere power; negative values mean stronger left-hemisphere power. Requires matching standard 10–20 pairs (e.g. <code>F4/F3</code>, <code>C4/C3</code>).",
            "<strong>Anterior–Posterior Gradient (<code>ln(Anterior) − ln(Posterior)</code>):</strong> Positive values mean stronger frontal power; negative values mean stronger posterior power.",
            "<strong>Posterior Hot Zone Index (<code>ln(Post HF 20–45 Hz) − ln(Post SWA 1–4 Hz)</code>):</strong> Higher values mean stronger high-frequency activity relative to slow waves over parietal and occipital leads (<code>P</code>, <code>PO</code>, <code>O</code>), a known correlate of dreaming.",
            "<strong>Connectivity (<code>dwPLI²</code>, <code>0–1</code>):</strong> Debiased squared Weighted Phase Lag Index isolates consistent non-zero-lag phase locking while resisting volume conduction. Requires at least <code>2</code> clean EEG leads and <code>4</code> clean 4-second sub-segments.",
            "<strong>EEG reference:</strong> Both sub-tabs use your <strong>Step 2 EEG reference</strong> as-is without automatic common-average re-referencing."
          ]
        }
      ]
    },
    topomap: {
      title: "Scalp Topographies",
      sections: [
        {
          title: "1. What This Shows",
          body: "Maps clean EEG bandpower across a 2D scalp contour. You can view the entire pre-awakening window, scrub through time with a sliding window, or compare before vs. after a stimulus side by side."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Whole-window map (top):</strong> Shows average bandpower across the full clean window. Hover over any electrode dot for its exact value.",
            "<strong>Scrub through time (bottom):</strong> Pick an <strong>Integration Sub-Window Width</strong> (<code>15 s</code> to <code>240 s</code>), then click or drag along the timeline bar below the map to inspect shifts over time.",
            "<strong>Fixed Scale vs. Dynamic Scale:</strong> Keep <strong>Fixed Scale</strong> while scrubbing so color changes reflect true power shifts across the window. Switch to <strong>Dynamic Scale</strong> to maximize contrast inside the single slice you are viewing.",
            "<strong>Split-Screen: Pre- vs. Post-Stimulus:</strong> Check this box (requires a Step 1 Event/Stimulation marker inside the window) to compare Baseline vs. Stimulation side by side on a shared colorbar. Drag the shaded window edges on the timeline to resize them, or keep <strong>Lock equal widths</strong> checked.",
            "<strong>Export:</strong> Click <strong>Save Figure ▾</strong> on the whole-window map or in the right panel for the interactive map."
          ]
        },
        {
          title: "3. Technical Details",
          listTag: "ul",
          list: [
            "<strong>Montage requirement:</strong> Needs at least <code>3</code> EEG channels matching standard 10–20 names with valid 3D coordinates (interpolated onto a <code>64 × 64</code> Clough–Tocher cubic grid).",
            "<strong>Inherited settings:</strong> Uses the <strong>Frequency Band Preset</strong> and units (<code>µV²</code> or <code>%</code>) from <strong>PSD &amp; 1/f</strong>, and keeps your <strong>Step 2 EEG reference</strong> (no automatic common-average reference).",
            "<strong>Scale math &amp; boundary guard:</strong> <strong>Fixed Scale</strong> locks each band's colorbar to the <code>2nd–98th</code> percentile across <code>15</code> evenly spaced slices of the window. In <strong>Split-Screen</strong> mode, epochs straddling the stimulus marker are excluded to prevent boundary leakage."
          ]
        }
      ]
    },
    spectrogram: {
      title: "Time-Frequency Spectrogram",
      sections: [
        {
          title: "1. What This Shows",
          body: "Displays a continuous heat map of EEG power across time (<code>-T</code> → <code>0 min</code>) and frequency so you can spot sleep transitions, spindle bursts, slow-wave buildup, or sudden arousals at a glance."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Pick channels:</strong> Choose electrodes in <strong>EEG Channels (Power-domain average)</strong> or click <strong>Frontal-Central</strong> / <strong>All EEG</strong>.",
            "<strong>Tune the display:</strong> Adjust <strong>STFT Window (sec)</strong>, <strong>Max Frequency (Hz)</strong> (default <code>25 Hz</code>), and <strong>Colormap</strong> (default <code>RdBu_r</code>).",
            "<strong>Read artifact markers:</strong> Unlike epoch-filtered tables, the spectrogram shows the <strong>continuous</strong> signal with no time jumps. Epochs rejected in Step 3 are marked with <strong>coral bars along the top edge</strong>. A bright vertical stripe under a coral bar is a flagged movement or muscle artifact, not clean brain activity.",
            "<strong>Markers &amp; export:</strong> Hover event markers along the top edge to rename or hide them (<strong>↺ Reset Markers</strong> restores all), and click <strong>Save Figure ▾</strong> to export."
          ]
        },
        {
          title: "3. Technical Details",
          listTag: "ul",
          list: [
            "<strong>STFT window trade-off:</strong> Shorter windows (<code>1–2 s</code>) sharpen timing for brief events; longer windows (<code>6–8 s</code>) sharpen frequency resolution (useful for separating slow and fast spindles). Computed with a Hamming window and <code>87.5%</code> overlap.",
            "<strong>Channel averaging &amp; contrast:</strong> Selected channels are averaged in linear power (<code>µV²/Hz</code>) before converting to decibels so phase differences never cancel signal power. Color contrast clips to the <code>5th–95th</code> percentiles."
          ]
        }
      ]
    },
    physiology: {
      title: "Autonomic Physiology (ECG/HRV, Chin EMG & Respiration)",
      sections: [
        {
          title: "1. What This Shows",
          body: "Analyzes three non-EEG body signals across the pre-awakening window: <strong>Cardiac (ECG / HRV)</strong>, <strong>Muscle Tone (Chin EMG)</strong>, and <strong>Respiration</strong>. Missing channels are skipped cleanly without blocking the ones you have."
        },
        {
          title: "2. How to Use It",
          listTag: "ul",
          list: [
            "<strong>Check channel overrides:</strong> Leave dropdowns on <strong>Auto-detect</strong>, select a specific channel manually, or choose <strong>(None)</strong> to hide a modality.",
            "<strong>Check stimulus shifts (optional):</strong> When an experimental marker falls inside the window, pre- vs. post-marker changes (<code>HR</code>, <code>EMG RMS</code>, <code>Resp</code>) appear in a summary bar above the cards.",
            "<strong>Export:</strong> Save individual traces with <strong>Save Figure ▾</strong>, or download the combined table via <strong>⬇ CSV</strong> / <strong>⬇ XLSX</strong>."
          ]
        },
        {
          title: "3. Reading the Results &amp; Technical Details",
          listTag: "ul",
          list: [
            "<strong>Cardiac (ECG / HRV):</strong> Bandpassed <code>5–25 Hz</code> for R-peak detection. Reports mean heart rate (<code>BPM</code>), <code>HRV RMSSD</code> (computed strictly from adjacent clean RR pairs), and <code>HRV SDNN</code>. Keep in mind that <code>SDNN</code> depends on window length, so only compare <code>SDNN</code> across matched window durations.",
            "<strong>Muscle Tone (Chin EMG):</strong> Bandpassed <code>10–90 Hz</code>. Reports mean RMS (<code>µV</code>), <strong>REM Atonia Index</strong> (<code>0–1</code>, where <code>1</code> = complete muscle atonia; requires at least <code>30 s</code> of scored REM), and phasic twitch count/density (<code>100 ms</code> RMS adaptive thresholds).",
            "<strong>Respiration:</strong> Bandpassed <code>0.08–0.8 Hz</code>. Reports breathing rate (<code>breaths/min</code>) and cycle variability (<code>SD</code> in seconds).",
            "<strong>Independent physiological QC:</strong> ECG, Chin EMG, and Respiration run across the <strong>full continuous pre-awakening window without removing Step 3 scalp-EEG artifacts</strong>, so blinks or scalp pops never break heartbeat or breath intervals. Physiological bounds filter outliers instead (<code>300–2000 ms</code> RR intervals within <code>±25%</code> of a 7-beat rolling median; <code>1.5–15 s</code> breath intervals)."
          ]
        }
      ]
    },
    export: {
      title: "Session Summary & Modular Master Export",
      sections: [
        {
          title: "1. What This Step Does",
          body: "Runs your selected analyses across <strong>all awakenings in the active recording</strong> using your current Step 1–3 and module settings, then packages up to <code>12</code> metric tables into one file."
        },
        {
          title: "2. Step-by-Step",
          listTag: "ol",
          list: [
            "<strong>Select metric groups:</strong> Check any subset of the <code>12</code> sheets (or click <strong>Select All</strong> / <strong>Core Only</strong>).",
            "<strong>Click 🔄 Generate / Refresh Master Export (All Awakenings):</strong> Computes every checked sheet across all awakenings in this recording. Click it again whenever you change filters, artifact thresholds, or module settings.",
            "<strong>Preview the tables:</strong> Click through the sheet tabs below to verify columns and values before saving.",
            "<strong>Pick a format and save:</strong> Select an <strong>Export Format</strong>, verify <strong>Output Directory</strong> and <strong>Output Filename</strong>, and click <strong>Save to Folder</strong> (or <strong>⬇ Browser Download</strong>)."
          ]
        },
        {
          title: "3. Choosing an Export Format",
          listTag: "ul",
          list: [
            "<strong>Multi-Sheet <code>.xlsx</code>:</strong> One Excel workbook with a separate sheet per metric group. Best when you want detailed per-channel tables.",
            "<strong>Single-Sheet <code>.xlsx</code> (Wide Table):</strong> Puts <strong>1 row per awakening</strong> into one flat table ready for R, Python, SPSS, or JASP. Pick <strong>Scalp / Regional Summary</strong> for concise summary columns, or <strong>All Channels Wide</strong> to include every electrode.",
            "<strong>CSV Bundle (<code>.csv</code> / <code>.zip</code>):</strong> Exports plain CSV files (bundled in a <code>.zip</code> when multiple sheets are checked).",
            "<strong>Folder safety:</strong> <strong>Save to Folder</strong> writes files safely and warns before saving directly into a raw EEG source folder (offering an <code>onera_exports</code> subfolder instead)."
          ]
        }
      ],
      tip: "<strong>Analyzing multiple participants?</strong> Switch to <strong>Batch Export</strong> (top right) to process an entire study together, create <strong>Group Figures</strong>, and export one combined cohort Wide <code>.xlsx</code> table."
    },
    batch_study: {
      title: "Batch Export (Multi-Participant Study)",
      sections: [
        {
          title: "1. What This Mode Does",
          body: "Applies one shared pre-processing and artifact-rejection pipeline across multiple participants and nights, flags low-quality awakenings in a <strong>QC Matrix</strong>, lets you fix individual nights without altering global settings, and exports the whole study together."
        },
        {
          title: "2. Step-by-Step Workflow",
          listTag: "ol",
          list: [
            "<strong>Scan and select recordings (Card 1):</strong> Enter your <strong>Raw Data Directory</strong> and <strong>Markers / Scoring Directory</strong> (leave blank to reuse the raw folder), click <strong>Scan Study Folders</strong>, and check the recordings to include.",
            "<strong>Verify global settings and QC flags (Card 2):</strong> Review the summary pills inherited from Single Recording mode. Click <strong>Edit Global Settings</strong> to update them, and set the <strong>QC Flag Threshold</strong> (<code>Clean % &lt;</code> or <code>Clean Epochs &lt;</code>) for flagging poor awakenings.",
            "<strong>Click ▶ Run Preprocessing &amp; Artifact Rejection:</strong> Runs fast QC retention and stage/whole-night summaries across all checked recordings to build the <strong>QC Matrix</strong>.",
            "<strong>Inspect and fix exceptions (Card 3 — QC Matrix):</strong> Switch the filter to <strong>Flagged / Errors Only</strong> to focus on problem nights. Click any awakening chip (e.g. <code>A#2</code>) or row to open just that recording in Single Recording mode, drop or interpolate a bad lead or tune artifact thresholds, then click <strong>✓ Apply &amp; Return to Batch</strong> (or <strong>← Back to Batch</strong> if unchanged) to recalculate it in the background.",
            "<strong>Build figures or export (Group Figures / Card 4):</strong> Switch to the <strong>Group Figures</strong> tab for cohort plots, or <strong>Master Export</strong> to export up to <code>13</code> sheets (adding <code>QC &amp; Overrides Summary</code>) as Multi-Sheet <code>.xlsx</code>, Single-Sheet Wide <code>.xlsx</code>, or a CSV Bundle."
          ]
        },
        {
          title: "3. Technical Details",
          listTag: "ul",
          list: [
            "<strong>Two-phase processing:</strong> Running Card 2 computes only pre-processing, artifact QC, and sleep-stage summaries so you can review quality quickly. Heavier modules (spectral, spindles, REM, complexity, connectivity, physiology) compute only when requested by <strong>Group Figures</strong> or <strong>Master Export</strong>, and results are cached across export formats.",
            "<strong>Override audit trail:</strong> Any per-recording changes made during drill-down are logged in <code>Overrides_Applied</code> (inside <code>QC &amp; Overrides Summary</code>), and QC-flagged awakenings are highlighted in Excel exports. Click <strong>↺ Reset to Global</strong> inside drill-down to discard overrides for that recording."
          ]
        }
      ]
    },
    group_figures: {
      title: "Group Figures Studio",
      sections: [
        {
          title: "1. What This Shows",
          body: "Builds cohort figures and participant-level summary tables directly from your completed Batch Export study across six domains: <strong>Grand-Average PSD &amp; 1/f</strong>, <strong>Group Scalp Topographies</strong>, <strong>Group Trajectory</strong>, <strong>Group Spectrogram</strong>, <strong>Biomarker Comparison</strong> (14 scalar metrics), and <strong>Group dwPLI² Connectivity</strong>."
        },
        {
          title: "2. Step-by-Step",
          listTag: "ol",
          list: [
            "<strong>Define your comparison:</strong> Choose <strong>Group By</strong> (Experimental Event / Condition, Sleep Stage, Night / Condition Tag, or Overall Grand Mean) and optionally filter with <strong>Filter by Sleep Stage</strong> (<code>NREM Only</code>, <code>REM Only</code>, <code>N2</code>, <code>N3</code>, <code>N1</code>).",
            "<strong>Set QC and error bars:</strong> Keep <strong>Exclude QC-Flagged Awakenings</strong> checked to drop flagged awakenings automatically (honoring all drill-down overrides), and pick <strong>±SEM</strong> or <strong>±95% CI</strong> for error ribbons and bars.",
            "<strong>Choose a figure and contrast:</strong> Click any of the 6 figure pills and adjust its controls below (ROI, metric, band, or <strong>Connect Paired Participants</strong>). With two or more conditions, select <strong>Condition A</strong> and <strong>Condition B</strong> to display a <code>Condition A − Condition B</code> difference panel.",
            "<strong>Export figures and stats:</strong> Click <strong>Save Figure ▾</strong> for APA 7th 300 DPI PNG or editable vector SVG, and click <strong>⬇ Stats CSV</strong> / <strong>⬇ Stats XLSX</strong> for participant-level summary tables."
          ]
        },
        {
          title: "3. How Group Averages Are Computed",
          listTag: "ul",
          list: [
            "<strong>Participant-first averaging:</strong> To prevent participants with more awakenings from dominating the mean (pseudoreplication), awakenings are averaged <strong>within each participant per condition first</strong>, then combined across participants for the grand mean and <code>±SEM</code> / <code>±95% CI</code>. Legends report both counts (e.g. <code>n = 12 participants, 31 awakenings</code>).",
            "<strong>Descriptive scope:</strong> Difference maps (<code>Condition A − Condition B</code>) and error ribbons are descriptive visualizations. For formal statistical testing (mixed models, ANOVA, or permutation tests), export the <strong>Master Export</strong> Wide <code>.xlsx</code> table or the <strong>⬇ Stats</strong> tables here."
          ]
        }
      ]
    }
  };

  /** Populate and display the "How It Works" modal for guide key `key` (defaults to `import`). */
  function openHowModal(key) {
    var info = HOW_CONTENT[key] || HOW_CONTENT.import;
    $("how_modal_title").textContent = info.title;
    var html = (info.sections || []).map(function (sec) {
      var inner = "";
      if (sec.body) inner += "<p>" + sec.body + "</p>";
      if (sec.list && sec.list.length) {
        var tag = sec.listTag === "ol" ? "ol" : "ul";
        var itemsHtml = sec.list.map(function (item) { return "<li>" + item + "</li>"; }).join("");
        inner += "<" + tag + " class='how-modes-list'>" + itemsHtml + "</" + tag + ">";
      }
      if (sec.note) inner += "<div class='how-subnote'>" + sec.note + "</div>";
      return "<div class='how-item'><div class='how-item-title'>" + sec.title + "</div>" + inner + "</div>";
    }).join("");
    if (info.tip) html += "<div class='how-tip'>" + info.tip + "</div>";
    $("how_modal_body").innerHTML = html;
    $("how_modal").classList.remove("hidden");
  }

  /** Hide the "How It Works" modal overlay. */
  function closeHowModal() {
    $("how_modal").classList.add("hidden");
  }

  PA.openHowModal = openHowModal;
  PA.closeHowModal = closeHowModal;
})(window);
