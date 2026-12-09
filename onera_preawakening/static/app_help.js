/**
 * @fileoverview Plain-English "How It Works" contextual help modal content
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
          title: "What this step does & what you can compare",
          body: "Pairs your raw EEG recordings with their sleep scoring and event marker files, then extracts a fixed time window right before each awakening (for example, the last 10 minutes before waking up).",
          diff: "By choosing which awakening marker, window length (e.g., 2 min vs. 10 min), or experimental events to track, you can compare brain activity across dream recall vs. no recall, stimulation vs. baseline, or early vs. late-night awakenings.",
          note: "<strong>What does \"Align awakening marker to nearest Wake (W) onset\" do?</strong> If someone pressed an awakening button slightly late (or early), the end of your window could catch noisy awake movement or miss the real wake-up moment. Turning this on automatically snaps each marker to the closest scored Wake (<code>W</code>) onset within your chosen search window (default ±60 s)."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Paths &amp; Scan &amp; Load:</strong> Enter your <strong>Raw Data Path</strong> (leave <strong>Markers / Scoring Path</strong> blank if your scoring files live inside the same folder tree), then click <strong>Scan &amp; Load</strong>.",
            "<strong>Recording &amp; Sampling Rate:</strong> Pick a recording in <strong>Select Recording</strong> and verify <strong>Marker Sampling Rate (Hz)</strong> matches your file (Onera checks the file header and warns you if it differs).",
            "<strong>Awakening Marker &amp; Window:</strong> Choose the marker that marks each awakening and set <strong>Pre-Awakening Window (min)</strong> (default <code>10</code> min).",
            "<strong>Event / Stimulation Markers (Optional):</strong> Select any stimulus or trial markers so later plots can highlight them and measure how long before waking they occurred."
          ]
        }
      ]
    },
    preprocess: {
      title: "2. Signal Pre-Processing",
      sections: [
        {
          title: "What this step does & what you can verify",
          body: "Cleans every pre-awakening EEG segment before any brainwave measurements run—by optionally re-referencing, removing or repairing faulty electrodes, and filtering out slow drift and wall-outlet electrical hum.",
          diff: "Comparing the <strong>Before</strong> and <strong>After</strong> frequency curves lets you verify right away that slow sweat/movement drift (below High-Pass, default <code>0.3 Hz</code>), fast muscle noise (above Low-Pass, default <code>45 Hz</code>), and <code>50/60 Hz</code> powerline spikes (Notch) were removed while real sleep rhythms stayed intact.",
          note: "<strong>Exclude vs. Interpolate — which should I pick?</strong> Put detached or unusable sensors in <strong>Exclude Bad Channels</strong> to drop them completely. Put a noisy scalp EEG channel (with standard 10–20 naming) in <strong>Interpolate Bad Channels</strong> instead—Onera rebuilds it smoothly from clean neighboring electrodes so your scalp maps and left/right pairs stay complete."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>EEG Reference Channels:</strong> Pick reference electrodes (usually behind-the-ear mastoids like <code>M1</code>, <code>M2</code> or <code>A1</code>, <code>A2</code>) to subtract shared background noise from EEG channels only, or leave blank to keep the recording's native reference.",
            "<strong>Exclude or Interpolate Bad Channels:</strong> Drop dead channels or repair noisy scalp channels (selecting a channel in one box automatically removes it from the other).",
            "<strong>Filters &amp; Run:</strong> Review <strong>High-Pass</strong> (<code>0.3 Hz</code>), <strong>Low-Pass</strong> (<code>45 Hz</code>), and <strong>Notch</strong> (<code>50 Hz</code> in Europe / <code>60 Hz</code> in North America, or <code>0</code> for off), then click <strong>Run Signal Pre-Processing</strong>.",
            "<strong>Check Filter PSDs:</strong> Expand <strong>▸ Check Filter PSDs</strong> after running to confirm drift and powerline noise were cleanly removed."
          ]
        }
      ]
    },
    artifacts: {
      title: "3. Artifact Rejection",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Screens every awakening in short fixed blocks (default <code>4 s</code> epochs) and flags noisy segments caused by flatlines, large pops, sudden voltage jumps, or strong muscle activity so artifacts never distort your downstream spectral, spindle, or scalp-map results.",
          diff: "The <strong>Awakenings Retention</strong> chips show retained vs. rejected epoch counts for every awakening at once, while the three charts below show how cleaning reshapes the PSD curve and which criteria or channels drove the rejections.",
          note: "<strong>What do the 4 threshold sliders catch?</strong> <strong>Min Flatline</strong> catches unplugged/dead sensors (<code>&lt; 0.5 µV</code>); <strong>Max EEG PTP</strong> catches huge blinks or pops (<code>&gt; 400 µV</code>); <strong>Max Step</strong> catches sharp sudden jumps (<code>&gt; 50 µV/ms</code>); and <strong>Max EMG PTP</strong> catches chin/jaw muscle bursts (<code>&gt; 100 µV</code>)."
        },
        {
          title: "Controls & unlocking analysis",
          listTag: "ul",
          list: [
            "<strong>Threshold Sliders &amp; Toggles:</strong> Adjust <strong>Epoch Length</strong> or any of the four threshold sliders, or uncheck a criterion's toggle to skip that check completely for this recording—retention counts across every awakening and the three summary charts update immediately without re-running Step 2.",
            "<strong>Awakenings Retention Chips:</strong> Click any awakening chip (<code>A#1</code>, <code>A#2</code>, ...) to inspect its before/after PSD curves and rejection breakdown.",
            "<strong>Confirm &amp; Unlock:</strong> Click <strong>✓ Confirm Artifact Rejection &amp; Unlock Analysis</strong> once you are happy with the thresholds to unlock all analysis modules below (and collapse Setup Pipeline if <strong>Auto-collapse after confirm</strong> is checked)."
          ]
        }
      ]
    },
    stages: {
      title: "Pre-Awakening Sleep Stages",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Summarizes the scored 30-second sleep stages leading up to every awakening in the recording, along with the most recent selected experimental event and how long before waking it occurred.",
          diff: "Gives a fast night-at-a-glance comparison across awakenings—showing whether a participant woke from deep <strong>N3</strong>, light <strong>N2</strong>, or <strong>REM</strong>, whether they shifted stages right before waking (<strong>Stage Sequence</strong>), and how closely a cue or stimulus preceded the awakening.",
          note: "<strong>Post-awakening guard:</strong> If the final 30-second epoch straddles the awakening marker and is scored <code>W</code>, <code>ART</code>, or unscored, Onera drops it automatically so wake movement during the report does not mask the sleep stage the participant woke from."
        },
        {
          title: "Using the table",
          listTag: "ul",
          list: [
            "<strong>Switch Active Awakening:</strong> Once Step 2 pre-processing finishes, click any row in the table to jump all analysis modules straight to that awakening.",
            "<strong>Columns:</strong> Check <strong>Last Stage at Awakening</strong>, <strong>Dominant Stage</strong>, compressed <strong>Stage Sequence</strong>, and <strong>Event Latency (MM:SS)</strong> (plus <strong>Wake Alignment (s)</strong> when Wake-onset alignment is enabled).",
            "<strong>Export Table:</strong> Use the <strong>⬇ CSV</strong> or <strong>⬇ XLSX</strong> buttons directly above the table to save this summary."
          ]
        }
      ]
    },
    hypno: {
      title: "Whole-Night Architecture (Hypnogram & YASA Statistics)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Plots the full-night sleep stage timeline aligned to clock time (when available), shades your pre-awakening windows (<code>A#1</code>, <code>A#2</code>, ...), and computes standard clinical whole-night sleep metrics via YASA.",
          diff: "Lets you see the big picture across the night—normal ~90-minute NREM–REM cycles, how much time was spent in each stage, whether awakenings clustered in early NREM vs. late REM, and overall sleep quality metrics like <strong>Sleep Efficiency (SE)</strong>, <strong>Wake After Sleep Onset (WASO)</strong>, and <strong>Sleep Fragmentation Index (SFI)</strong>."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Zoom &amp; Pan:</strong> Scroll your mouse wheel over the hypnogram to zoom into a sleep cycle, drag left/right to pan, or click <strong>Full Night</strong> to reset.",
            "<strong>Markers &amp; Clean Figures:</strong> Choose overlay markers in <strong>Markers Displayed on Hypnogram</strong>. Hover any marker tag along the top of the plot to visually <strong>rename</strong> or <strong>hide</strong> it before clicking <strong>Save Figure ▾</strong> (<strong>↺ Reset Visuals</strong> restores them).",
            "<strong>Definitions &amp; Stats Export:</strong> Above the stats cards, click <strong>▸ Clinical Metric Definitions</strong> for plain explanations of <code>TIB</code>, <code>SPT</code>, <code>TST</code>, <code>SE</code>, <code>WASO</code>, <code>SFI</code>, and <code>SOL</code>, or download the numbers via <strong>⬇ Stats CSV / XLSX</strong>."
          ]
        }
      ]
    },
    spectral: {
      title: "Spectral Power (PSD) & Aperiodic 1/f",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Measures how much brainwave energy sits in each sleep frequency band across clean epochs (from the averaged power spectrum), then separates the smooth broadband background slope (<strong>1/f slope</strong>) from true rhythmic bumps standing out above it (<strong>periodic peaks</strong>, such as alpha or sleep spindles).",
          diff: "Reveals both classic band differences (stronger <strong>SWA</strong> in deep NREM, <strong>Spindles</strong> at <code>11–15 Hz</code>, or <strong>Alpha/Beta</strong> closer to wake) and changes in the <strong>1/f Exponent (slope)</strong>—where a steeper slope usually reflects deeper cortical synchronization (e.g., <strong>N3</strong> vs. <strong>REM</strong> or <strong>Wake</strong>).",
          note: "<strong>Why separate 1/f from periodic peaks?</strong> Raw bandpower mixes overall background tilt and genuine brain rhythms together. Fitting the 1/f line tells you whether a difference between two awakenings came from a true oscillation peak (like stronger <code>~10 Hz</code> alpha or <code>~13 Hz</code> spindles) or a broad shift across all frequencies."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Bands &amp; Power Units:</strong> Pick <strong>Clinical Sleep</strong> (<code>SWA</code>, <code>Theta</code>, <code>Alpha</code>, <code>Slow/Fast spindles</code>, <code>Beta</code>) or <strong>Standard EEG</strong>, switch between <strong>Absolute (µV²)</strong> and <strong>Relative (%)</strong> power, and choose <strong>Mean</strong> or <strong>Median</strong> aggregation (Median reduces outlier sensitivity). Note: in <em>Clinical Sleep</em>, Alpha (<code>8–12 Hz</code>) and Slow spindles (<code>11–13 Hz</code>) share <code>11–12 Hz</code>, so Relative (%) rows can total slightly above 100%.",
            "<strong>PSD &amp; 1/f Overlay:</strong> Hover the PSD curve for exact dB values, click <strong>Clean PSD (Hide Bands)</strong> to toggle band shading, or toggle <strong>Overlay Aperiodic 1/f Fit &amp; Peaks</strong> and adjust <strong>1/f Min / Max (Hz)</strong> (default <code>1–40 Hz</code>).",
            "<strong>Export Results:</strong> Save the chart with <strong>Save Figure ▾</strong>, or download per-channel tables using the <strong>⬇ CSV / XLSX</strong> buttons right above each table."
          ]
        }
      ]
    },
    trajectory: {
      title: "Pre-Awakening Time-Course Trajectory",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Tracks how EEG frequency bands and two key sleep/arousal ratios evolve minute-by-minute approaching the awakening (<code>-T → 0 min</code>), instead of collapsing the whole window into one average.",
          diff: "Reveals dynamic changes right before waking—such as <strong>SWA/Beta</strong> (sleep depth) falling while <strong>Alpha/Theta</strong> (drowsiness/micro-arousal) or <strong>Beta</strong> climbs in the final minutes, or sudden band shifts following an experimental stimulus against the shaded 30-second sleep-stage background."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Time Bin Width &amp; Channels:</strong> Pick <strong>30 s</strong> (fine detail), <strong>60 s</strong> (balanced default), or <strong>120 s</strong> (smoother curve), and select which electrodes are averaged in <strong>EEG Channels (Mean)</strong>.",
            "<strong>Filter Curves:</strong> Click band pills under <strong>Visible Frequency Bands</strong> to show or hide individual rhythms (such as isolating <strong>SWA</strong> and <strong>Fast spindles</strong>).",
            "<strong>Markers &amp; Export:</strong> Hover markers at the top of either chart to rename or hide them (<strong>↺ Reset Markers</strong> restores them), click <strong>Save Figure ▾</strong>, or download bin-by-bin numbers using <strong>⬇ CSV / XLSX</strong> directly above the table."
          ]
        }
      ]
    },
    micro: {
      title: "Spindles, Slow Oscillations & Coupling (YASA)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Uses YASA to automatically detect individual, discrete <strong>Sleep Spindles</strong> (brief waxing-and-waning bursts around <code>11–16 Hz</code>) and <strong>Slow Oscillations</strong> (large <code>0.3–1.5 Hz</code> slow waves) strictly inside your clean, artifact-free EEG segments, and quantifies how tightly spindles lock onto slow-wave up-states alongside scored micro-arousals (<code>+MA</code>).",
          diff: "Unlike averaged spectral power, event detection measures real burst counts per minute (<strong>Density /min</strong>), duration, amplitude, slow-wave steepness (<strong>Slope µV/s</strong>), <strong>Coupling Strength (MVL)</strong>, and preferred circular SO phase."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Spindle Frequency Band:</strong> Switch between <strong>12–15 Hz (Standard)</strong> and <strong>11–16 Hz (Broad)</strong> to include slower frontal spindles (<code>11–12 Hz</code>) and faster centroparietal spindles (<code>15–16 Hz</code>).",
            "<strong>Summary Cards &amp; Timeline:</strong> Review total counts, densities, amplitudes, and slopes above, and hover individual ticks on the timeline to inspect timing, frequency, and amplitude per channel (coral blocks mark skipped artifact epochs).",
            "<strong>SO–Spindle Coupling &amp; +MA Density:</strong> Below the main table, inspect the circular SO phase polar histogram, Mean Vector Length (<code>MVL</code>), preferred phase angle, and scored micro-arousal density (<code>/min</code>).",
            "<strong>Markers &amp; Export:</strong> Hover timeline event markers to rename or hide them, export either figure with <strong>Save Figure ▾</strong>, or save per-channel tables using <strong>⬇ CSV / XLSX</strong>."
          ]
        }
      ]
    },
    rem: {
      title: "REM Density — Eye Movements & Phasic/Tonic REM",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Measures how active rapid eye movements are before awakening, separating bursts of movement (<strong>Phasic REM</strong>) from quiet intervals (<strong>Tonic REM</strong>), and compares the active window against your whole-night REM baseline.",
          diff: "Automatically adapts between binocular <code>LOC</code>/<code>ROC</code> anti-correlated detection (YASA) and single/bipolar <code>EOG_H</code>/<code>EOG_V</code> bandpass peak detection so different sleep lab montages work seamlessly."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Verify EOG Channels:</strong> Leave <strong>Auto-detect</strong> active or manually pick <strong>EOG Channel 1</strong> and optional <strong>EOG Channel 2 / ROC</strong>.",
            "<strong>Tune Amplitude &amp; Duration:</strong> Adjust <strong>Min Amp (µV)</strong> (default <code>50 µV</code>) and eye-movement duration bounds (<code>0.3–1.2 s</code>) if a participant has unusually large or small EOG deflection.",
            "<strong>Choose Detection Scope:</strong> Keep <strong>REM Epochs Only</strong> for standard REM sleep metrics (shows a calm notice on NREM awakenings), or switch to <strong>Full Window</strong> to inspect eye movements across the whole pre-awakening trace.",
            "<strong>Inspect Trace &amp; Export:</strong> View detected ticks, shaded phasic-REM spans, pre/post stimulus density deltas, and save the figure (<strong>Save Figure ▾</strong>) or event table (<strong>⬇ CSV / XLSX</strong>)."
          ]
        }
      ]
    },
    complexity: {
      title: "Signal Complexity & Entropy (Dream Recall Biomarkers)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Quantifies how rich, unpredictable, and information-dense the clean pre-awakening EEG waveform is using <strong>Lempel-Ziv Complexity (LZC)</strong>, <strong>Permutation Entropy</strong>, <strong>Spectral Entropy</strong>, and time-domain <strong>Hjorth Parameters</strong>.",
          diff: "Higher cortical complexity during sleep—especially approaching awakening—tracks conscious experience and dream recall even when classical stage labels stay constant."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Inspect KPI Cards:</strong> Compare scalp-averaged LZC, Permutation Entropy, Spectral Entropy, and Hjorth Mobility/Complexity.",
            "<strong>Compare Electrodes:</strong> Use the left bar chart to see which scalp regions show the highest LZC and Spectral Entropy.",
            "<strong>Track Time-Course Approaching Awakening:</strong> Pick a <strong>Time-Course Bin Size</strong> (<code>30 s</code>, <code>60 s</code>, or <code>120 s</code>) and click metric pills to show or hide curves leading up to <code>0 min</code>.",
            "<strong>Export:</strong> Save either chart with <strong>Save Figure ▾</strong> or download per-channel complexity metrics via <strong>⬇ CSV / XLSX</strong>."
          ]
        }
      ]
    },
    asymmetry: {
      title: "Regions, Hot Zone & Functional Connectivity (dwPLI²)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Pairs left/right electrodes (<code>ln(Right) − ln(Left)</code>), tracks front-to-back gradients, computes the parieto-occipital <strong>Posterior Hot-Zone Index</strong> (<code>ln(Post HF 20–45 Hz) − ln(Post SWA 1–4 Hz)</code>), and maps volume-conduction-free <strong>debiased squared wPLI (dwPLI²)</strong> (Vinck et al., 2011, Eq. 32) functional connectivity across electrodes.",
          diff: "Combines regional dreaming markers (posterior hot-zone activation vs. local slow waves) with long-range phase synchronization across sleep rhythms in one clean workspace."
        },
        {
          title: "Controls & reading the view",
          listTag: "ul",
          list: [
            "<strong>Switch Sub-Tabs:</strong> Use <strong>Asymmetry &amp; Hot Zone</strong> in the top-right header for hemispheric bars and Posterior Hot Zone KPIs, or switch to <strong>Connectivity (dwPLI²)</strong> for the electrode-pair heatmap.",
            "<strong>Frequency Band:</strong> Choose <code>SWA</code>, <code>Theta</code>, <code>Alpha</code>, <code>Slow spindles</code>, <code>Fast spindles</code>, or <code>Beta</code>.",
            "<strong>Export:</strong> Save any chart via <strong>Save Figure ▾</strong> or download pair/gradient and connectivity tables using <strong>⬇ CSV / XLSX</strong>."
          ]
        }
      ]
    },
    physiology: {
      title: "Autonomic Physiology (ECG/HRV, Chin EMG & Respiration)",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Automatically scans non-EEG polygraphy channels in your recording for <strong>Cardiac ECG</strong> (heart rate & HRV), <strong>Chin EMG</strong> (RMS tone, REM atonia, phasic twitches), and <strong>Respiration</strong> (breathing rate & variability), while calmly marking any absent channel without errors.",
          diff: "Reveals body arousal, dream-enacted twitches, and immediate pre- vs. post-stimulus autonomic shifts synced directly to your awakening timeline."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Verify Channel Assignments:</strong> Leave selectors on <strong>Auto-detect</strong> or override any modality manually—or set <strong>(None)</strong> to hide a channel.",
            "<strong>Review Modality Cards:</strong> Inspect per-modality KPIs and minute-by-minute time-courses aligned to the awakening at <code>0 min</code>.",
            "<strong>Check Stimulus Delta Badge:</strong> When an experimental marker falls inside the window, compare <strong>Pre → Post</strong> autonomic changes above the cards.",
            "<strong>Export:</strong> Save individual modality traces with <strong>Save Figure ▾</strong> or export all physiological summary metrics via <strong>⬇ CSV / XLSX</strong>."
          ]
        }
      ]
    },
    topomap: {
      title: "Scalp Topographies",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Maps brainwave power across a 2D top-down view of the head (requiring at least 3 EEG channels with standard 10–20 coordinates) for the whole window, for a sliding time window, or side-by-side before and after a stimulus.",
          diff: "Shows <em>where</em> on the scalp each rhythm is concentrated—such as frontal slow waves (<code>SWA</code>), central spindles, or occipital alpha—and reveals how that spatial pattern shifts across time or immediately after an experimental stimulus.",
          note: "<strong>Fixed Scale vs. Dynamic Scale:</strong> <strong>Fixed Scale</strong> locks each band's color range across the whole pre-awakening window so color changes reflect real increases or drops over time. <strong>Dynamic Scale</strong> stretches colors to the current slice for maximum contrast—and in <strong>Split-Screen</strong> mode it pair-locks Baseline and Stimulation maps to the same range so side-by-side comparison stays valid."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>Whole-Window &amp; Time-Resolved Scrubbing:</strong> Check the overall maps at the top, then pick an <strong>Integration Sub-Window Width</strong> (<code>15 s</code> to <code>240 s</code>) and click or drag along the timeline bar below to move through the pre-awakening period.",
            "<strong>Split-Screen: Pre- vs. Post-Stimulus:</strong> Enable this checkbox (when an Event/Stimulation marker exists in Step 1) to compare clean baseline vs. post-stimulus epochs side-by-side without stimulus-straddling leakage; drag the timeline edges to resize windows or toggle <strong>Lock equal widths</strong>.",
            "<strong>Inspect &amp; Save:</strong> Hover sensor dots for exact per-channel values and export maps via <strong>Save Figure ▾</strong>."
          ]
        }
      ]
    },
    spectrogram: {
      title: "Time-Frequency Spectrogram",
      sections: [
        {
          title: "What it does & what you can see",
          body: "Draws a continuous time-by-frequency heat map (<code>-T → 0 min</code> left to right, frequency in <code>Hz</code> bottom to top) across your chosen EEG channels, showing moment-by-moment power shifts (warm/red = stronger power, cool/blue = weaker power).",
          diff: "Makes short-lived sleep dynamics stand out immediately in context—such as <code>12–15 Hz</code> spindle bursts turning on and off, <code>0.5–4 Hz</code> slow-wave power fading during an arousal, <code>8–12 Hz</code> alpha emerging just before waking, or broadband vertical streaks during movement."
        },
        {
          title: "Controls & options",
          listTag: "ul",
          list: [
            "<strong>EEG Channels &amp; Presets:</strong> Select specific electrodes or click <strong>Frontal-Central</strong> / <strong>All EEG</strong> (channels are averaged in linear power so opposite phases never cancel out).",
            "<strong>Time vs. Frequency Detail:</strong> Adjust <strong>STFT Window (sec)</strong> (shorter like <code>2 s</code> sharpens timing; longer like <code>6–8 s</code> sharpens frequency bands), set <strong>Max Frequency (Hz)</strong>, and choose a <strong>Colormap</strong>.",
            "<strong>Artifacts, Markers &amp; Export:</strong> Coral strips along the top edge mark rejected artifact epochs, and vertical lines mark selected events (hover to rename or hide; <strong>↺ Reset Markers</strong> restores them; <strong>Save Figure ▾</strong> exports the figure)."
          ]
        }
      ]
    },
    export: {
      title: "Session Summary & Modular Master Export",
      sections: [
        {
          title: "What this step does & what you get",
          body: "Runs your current pre-processing, artifact thresholds, and spectral/micro-EEG settings across <strong>every awakening</strong> in the active recording and packages the selected metric tables into one unified workbook.",
          diff: "Instead of exporting one awakening or one module at a time, you get clean side-by-side rows across all awakenings (<code>A#1</code>, <code>A#2</code>, ...) plus whole-night metrics—ready for statistical analysis in R, Python, JASP, or Excel."
        },
        {
          title: "Step-by-step",
          listTag: "ol",
          list: [
            "<strong>Choose Metric Groups:</strong> Check which sheets to include (or use <strong>Select All</strong> / <strong>Core Only</strong>).",
            "<strong>Generate / Refresh Master Export:</strong> Click <strong>🔄 Generate / Refresh Master Export (All Awakenings)</strong> to compute all awakenings with your latest settings.",
            "<strong>Preview &amp; Save:</strong> Inspect each sheet using the tabs below, choose <strong>Excel Multi-Sheet (<code>.xlsx</code>)</strong> or <strong>CSV / ZIP Bundle</strong>, and click <strong>Save to Folder</strong> or <strong>⬇ Browser Download</strong>."
          ]
        }
      ]
    },
    batch_study: {
      title: "How Batch Export Works",
      sections: [
        {
          title: "What Batch Export is for",
          body: "Batch Export is built to process and export <strong>multiple participants and nights at once</strong> into a single combined study workbook. Instead of opening and exporting each recording one by one in Single Recording mode, you apply one shared pipeline across your entire study folder while still being able to catch and fix noisy exceptions.",
          diff: "Every checked recording runs with the same targeting, reference, filter, and artifact rules, and results are merged by participant, night, and awakening—with automatic quality flags so questionable recordings stand out immediately."
        },
        {
          title: "What each part of this page does",
          listTag: "ul",
          list: [
            "<strong>1. Recordings Checklist:</strong> Scans your raw EEG and markers/scoring folders, pairs matching files automatically, tags detected participants, nights/conditions, and awakening counts, and lets you search or select/deselect specific recordings to include.",
            "<strong>2. Global Pipeline Settings &amp; QC Thresholds:</strong> Shows the shared targeting, reference, filter, and artifact rules taken from Single Recording mode (click <strong>Edit Global Settings</strong> to change them), plus the <strong>QC Flag Threshold</strong> (<code>Clean %</code> or <code>Clean Epochs</code>) that automatically flags low-quality awakenings.",
            "<strong>3. Quality Control (QC) Matrix &amp; Per-Recording Drill-Down:</strong> Updates live as recordings finish, highlighting flagged awakenings or file errors in rose. Clicking any awakening chip (e.g., <code>A#3</code>) or row opens <strong>only that recording</strong> in Single Recording mode so you can inspect its PSDs, drop or interpolate a bad channel, or tune artifact thresholds without changing your global settings—every recording-specific change is logged in an <code>Overrides_Applied</code> column.",
            "<strong>4. Combined Batch Export (<code>.xlsx</code> &amp; <code>.csv</code>):</strong> Combines all selected participants and metric sheets (QC summary, whole-night stats, stages, bandpower, 1/f, trajectory, spindles/SO, coupling, REM density, complexity, asymmetry/hot zone, dwPLI² connectivity, and physiology) into one study workbook; Excel export shades any still-flagged QC rows in muted rose."
          ]
        },
        {
          title: "Step-by-step workflow",
          listTag: "ol",
          list: [
            "<strong>Scan &amp; select recordings:</strong> Enter your <strong>Raw Data Directory</strong> (leave <strong>Markers / Scoring Directory</strong> blank if both live in the same folder tree), click <strong>Scan Study Folders</strong>, and keep the recordings you want checked in the table.",
            "<strong>Verify Global Settings &amp; QC Thresholds:</strong> Check the summary pills in Section 2 (click <strong>Edit Global Settings</strong> if you need to adjust channels, filters, or awakening markers in Single Recording mode) and set your <strong>Clean %</strong> / <strong>Clean Epochs</strong> limits.",
            "<strong>Run Preprocessing &amp; Artifact Rejection:</strong> Click <strong>▶ Run Preprocessing &amp; Artifact Rejection</strong> and watch the live progress bar and QC Matrix fill in recording by recording.",
            "<strong>Inspect &amp; fix exceptions (optional):</strong> Switch the QC Matrix filter to <strong>Flagged / Errors Only</strong>, click any flagged chip (e.g., <code>A#3</code>) to fix just that recording, and click <strong>✓ Apply &amp; Return to Batch</strong> to recalculate it in the background.",
            "<strong>Export the combined study workbook:</strong> Choose which study sheets and format (<code>.xlsx</code> or <code>.csv / .zip</code>) to include in Section 4, preview the tabs, and click <strong>Save to Folder</strong> or <strong>⬇ Browser Download</strong>."
          ]
        }
      ]
    },
    group_figures: {
      title: "How Group Figures Works",
      sections: [
        {
          title: "Participant-First Grand Averaging (Anti-Pseudoreplication)",
          body: "Different participants often contribute different numbers of awakenings (for example, 1 vs. 6 awakenings). Simply pooling all awakenings together would let one noisy or prolific sleeper dominate the group curve.",
          diff: "Group Figures strictly averages awakenings <strong>within each participant per condition first</strong>, and then computes the grand mean and <strong>±SEM / ±95% CI</strong> across participants. Every legend displays both counts (e.g., <code>n = 12 participants, 31 awakenings</code>)."
        },
        {
          title: "QC Filtering, Stage Subsets & Difference Maps",
          listTag: "ul",
          list: [
            "<strong>Exclude QC-Flagged Awakenings (ON by default):</strong> Automatically drops any awakening flagged in the QC Matrix and reflects every manual drill-down override or channel fix you made.",
            "<strong>Group By &amp; Stage Filter:</strong> Group by experimental event marker, sleep stage (N2/N3/REM), night/condition tag, or overall grand mean—and optionally restrict to NREM Only, REM Only, N2, or N3.",
            "<strong>Difference Maps:</strong> When two or more conditions exist, Topomaps, Spectrograms, and dwPLI² Connectivity automatically compute a zero-centered <code>Condition A − Condition B</code> contrast panel.",
            "<strong>Biomarker Comparison &amp; Paired Dots:</strong> Plots condition means with individual participant dots and subtle connecting lines whenever the same participant appears in multiple conditions.",
            "<strong>APA 7th Export &amp; Stats Tables:</strong> Click <strong>Save Figure ▾</strong> for publication-ready 300 DPI PNG or Vector SVG, or download the participant-level summary statistics table in <code>.csv</code> or <code>.xlsx</code>."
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
      if (sec.diff) inner += "<p><strong>What you can see:</strong> " + sec.diff + "</p>";
      if (sec.note) inner += "<div class='how-subnote'>" + sec.note + "</div>";
      if (sec.list && sec.list.length) {
        var tag = sec.listTag === "ol" ? "ol" : "ul";
        var itemsHtml = sec.list.map(function (item) { return "<li>" + item + "</li>"; }).join("");
        inner += "<" + tag + " class='how-modes-list'>" + itemsHtml + "</" + tag + ">";
      }
      return "<div class='how-item'><div class='how-item-title'>" + sec.title + "</div>" + inner + "</div>";
    }).join("");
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
