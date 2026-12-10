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
          title: "Overview",
          body: "This step pairs each raw EEG/PSG recording with its sleep scoring and event markers, then defines a fixed analysis window ending at every awakening marker (default <code>10 min</code>).",
          diffLabel: "How to read it:",
          diff: "Once scanned, the metadata bar confirms the paired raw EEG file, detected header sampling rate, awakening count, and detected marker labels so you can verify alignment before loading signal data.",
          note: "<strong>Align awakening marker to nearest Wake (W) onset:</strong> Experimenter or button-press markers often lag physiological awakening by seconds, letting post-awakening wake movement enter the window. Enabling this snaps each marker to the closest scored <code>W</code> bout onset within your tolerance (default <code>±60 s</code>; equidistant ties snap earlier)."
        },
        {
          title: "Workflow & troubleshooting",
          listTag: "ul",
          list: [
            "<strong>Markers / Scoring Path:</strong> Leave this field blank when scoring files live inside the same folder tree as your raw EEG data; Onera discovers and pairs them recursively.",
            "<strong>Marker Sampling Rate (Hz):</strong> Must match the sampling rate used to encode marker sample positions. Double-check this if <code>.Markers</code> files were exported after downsampling while raw EEG remains at its native rate (Onera warns when header rates disagree).",
            "<strong>Event / Stimulation Markers (Optional):</strong> Select any stimulus or cue labels here to overlay them on downstream plots, measure event-to-awakening latencies, and enable pre/post-stimulus contrasts."
          ]
        }
      ]
    },
    preprocess: {
      title: "2. Signal Pre-Processing",
      sections: [
        {
          title: "Overview",
          body: "Each pre-awakening segment is extracted with symmetric <code>20 s</code> edge buffers to prevent filter edge ringing, optionally re-referenced and channel-repaired, and filtered with a zero-phase FIR bandpass (default <code>0.3–45 Hz</code> for EEG/EOG, <code>10–90 Hz</code> for EMG) plus harmonic mains notch (<code>50/60 Hz</code>).",
          diffLabel: "How to read it:",
          diff: "After running Step 2, click <strong>▸ Check Filter PSDs</strong> in the step header to compare <strong>BEFORE Filters</strong> vs. <strong>AFTER Filters</strong> power spectra and confirm low-frequency drift and <code>50/60 Hz</code> mains spikes are attenuated without distorting sleep rhythms.",
          note: "<strong>Avoid double-referencing:</strong> Mastoid leads (<code>M1</code>, <code>M2</code>, <code>A1</code>, <code>A2</code>) auto-populate on load and subtract from <strong>EEG channels only</strong> (leaving EOG, EMG, ECG, and respiration untouched). Clear <strong>EEG Reference Channels</strong> if your EEG is already pre-referenced (for example, bipolar derivations or previously mastoid-referenced exports)."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Exclude vs. Interpolate Bad Channels:</strong> Place detached or non-scalp sensors in <strong>Exclude Bad Channels</strong> to drop them. Place noisy scalp EEG leads in <strong>Interpolate Bad Channels</strong> to rebuild them via 3D spherical splines; interpolation requires a standard 10–20 channel name and at least <code>3</code> clean localized scalp leads.",
            "<strong>Filter Cutoffs:</strong> Set <strong>Notch</strong> to <code>50 Hz</code> (Europe), <code>60 Hz</code> (North America), or <code>0</code> to disable. High-pass <code>0</code> disables high-pass filtering; ECG and respiration are left untouched here and filtered later in Autonomic Physiology.",
            "<strong>Re-running on Changes:</strong> Modifying targeting settings in Step 1 marks Step 2 stale until you click <strong>▶ Run Signal Pre-Processing</strong> again."
          ]
        }
      ]
    },
    artifacts: {
      title: "3. Artifact Rejection",
      sections: [
        {
          title: "Overview",
          body: "Pre-processed segments are divided into contiguous non-overlapping epochs (default <code>4 s</code>) and screened across four toggleable criteria in exclusive priority order: <strong>Min Flatline</strong> (<code>&lt; 0.5 µV</code>), <strong>Max EEG PTP</strong> (<code>&gt; 400 µV</code>), <strong>Max Step</strong> (<code>&gt; 50 µV/ms</code>), and <strong>Max EMG PTP</strong> (<code>&gt; 100 µV</code>).",
          diffLabel: "How to read it:",
          diff: "Click any chip in <strong>Awakenings Retention</strong> to inspect that awakening across <strong>PSD BEFORE Rejection</strong>, <strong>PSD AFTER Rejection</strong>, and <strong>Rejection Summary</strong>. Slider or checkbox changes recompute clean counts immediately without re-running Step 2.",
          note: "<strong>Unconditional guards:</strong> Non-finite (<code>NaN</code>/<code>Inf</code>) EEG or EMG samples are always rejected even if amplitude checks are unchecked. Leg and tibial EMG leads (<code>TIB</code>, <code>LEG</code>) are ignored automatically so limb movements do not discard clean scalp EEG."
        },
        {
          title: "Workflow & troubleshooting",
          listTag: "ul",
          list: [
            "<strong>Zero or very few clean epochs (e.g., <code>0/150</code>):</strong> Check <strong>Top artifact channels</strong> above the awakening chips. If one faulty EEG lead accounts for most rejections, return to Step 2 and move it to <strong>Exclude Bad Channels</strong> or <strong>Interpolate Bad Channels</strong>.",
            "<strong>Chin muscle tension rejecting clean EEG:</strong> Raise the <strong>Max EMG PTP</strong> slider or uncheck its toggle to bypass chin-EMG gating for that recording (disabled checks are logged in exports).",
            "<strong>Unlocking Analysis:</strong> Click <strong>✓ Confirm Artifact Rejection &amp; Unlock Analysis</strong> once thresholds are satisfactory. Uncheck <strong>Auto-collapse after confirm</strong> if you want Setup Pipeline to stay expanded."
          ]
        }
      ]
    },
    stages: {
      title: "Pre-Awakening Sleep Stages",
      sections: [
        {
          title: "Overview",
          body: "This table summarizes the scored 30-second sleep stages inside each awakening's pre-awakening window alongside the most recent selected experimental event and its latency before awakening.",
          diffLabel: "Key metrics:",
          diff: "<code>W (Wake)</code>, <code>N1</code>, <code>N2</code>, <code>N3</code>, and <code>REM</code> report <strong>30-second epoch counts</strong> (for example, <code>20</code> epochs = <code>10 min</code>). <strong>Last Stage at Awakening</strong> is the final stage immediately before waking, whereas <strong>Dominant Stage</strong> is the most frequent stage across the whole window (so a window with extended early wakefulness can show Dominant <code>W</code> even when the participant woke from <code>N2</code>).",
          note: "<strong>Post-awakening straddling guard:</strong> When the final 30-second epoch straddles the awakening marker and is scored <code>W</code>, <code>ART</code>, or <code>UNS</code>, Onera drops it automatically so post-awakening arousal or report movement does not overwrite the true pre-awakening stage."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Switch Active Awakening:</strong> Once <strong>Step 3</strong> is confirmed, clicking any table row switches the active awakening across all unlocked analysis modules.",
            "<strong>Wake Alignment (s):</strong> Shown when Wake-onset alignment is enabled in Step 1; negative values (<code>-</code>) shifted the awakening earlier and positive values (<code>+</code>) shifted it later.",
            "<strong>Stage Sequence &amp; Export:</strong> <strong>Stage Sequence</strong> compresses consecutive identical epochs into the final four transitions. Export the table with <strong>⬇ CSV</strong> and <strong>⬇ XLSX</strong>."
          ]
        }
      ]
    },
    hypno: {
      title: "Whole-Night Architecture (Hypnogram & YASA Statistics)",
      sections: [
        {
          title: "Overview",
          body: "The hypnogram displays the complete 30-second sleep-stage timeline against elapsed time and 24-hour clock time (when present in recording headers), marking awakenings (<code>A#1</code>, <code>A#2</code>, ...) and selected events as vertical dashed lines.",
          diffLabel: "Key metrics:",
          diff: "Whole-night clinical statistics (<code>TST</code>, <code>TIB</code>, <code>SPT</code>, <code>SE</code>, <code>SME</code>, <code>WASO</code>, <code>SOL</code>, <code>SFI</code>, stage durations in minutes, and <code>%TST</code>) are computed via YASA across the <strong>full scored night</strong>. Adjusting the pre-awakening window length or Step 3 artifact sliders does not alter these whole-night numbers."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Zoom &amp; Pan:</strong> Scroll the mouse wheel over the hypnogram to zoom into a sleep cycle, drag horizontally to pan, or click <strong>Full Night</strong> to reset the view.",
            "<strong>Overlay Markers:</strong> Choose visible labels in <strong>Markers Displayed on Hypnogram</strong>. Hover any marker label along the top axis to rename or hide it before exporting with <strong>Save Figure ▾</strong> (<strong>↺ Reset Visuals</strong> restores defaults).",
            "<strong>Definitions &amp; Export:</strong> Expand <strong>▸ Clinical Metric Definitions</strong> for metric formulas, or download the whole-night statistics table via <strong>⬇ Stats CSV</strong> and <strong>⬇ Stats XLSX</strong>."
          ]
        }
      ]
    },
    spectral: {
      title: "Spectral Power (PSD) & Aperiodic 1/f",
      sections: [
        {
          title: "Overview",
          body: "Welch power spectral density (<code>4 s</code> Hamming window, <code>0.25 Hz</code> resolution, <code>0.5–45 Hz</code>) is averaged across clean epochs and integrated into canonical bands, while a fixed-mode (no-knee) <code>1–40 Hz</code> model separates the broadband <code>1/f</code> aperiodic background from narrowband periodic peaks.",
          diffLabel: "How to read it:",
          diff: "<strong>1/f Exponent (Slope)</strong> is positive for typical <code>1/f</code> spectral decay (steeper in deep NREM, flatter toward <code>0</code> in Wake or REM; negative values usually indicate high-frequency muscle noise). <strong>1/f Offset</strong> gives <code>log10</code> power at <code>1 Hz</code>, and <strong>Model Fit (R²)</strong> evaluates goodness of fit over the chosen frequency span.",
          note: "<strong>Clinical Sleep relative power (&gt; 100%):</strong> In the <em>Clinical Sleep</em> preset, <code>Alpha</code> (<code>8–12 Hz</code>) and <code>Slow spindles</code> (<code>11–13 Hz</code>) overlap across <code>11–12 Hz</code>, so <strong>Relative (%)</strong> values summed across all six bands can slightly exceed <code>100%</code>."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Preset, Units &amp; Aggregation:</strong> Switch between <strong>Clinical Sleep</strong> and <strong>Standard EEG</strong>, toggle <strong>Absolute (µV²)</strong> vs. <strong>Relative (%)</strong>, and choose <strong>Mean</strong> or <strong>Median</strong> epoch aggregation (Median reduces outlier influence).",
            "<strong>1/f Overlay &amp; Range:</strong> Toggle <strong>Overlay Aperiodic 1/f Fit &amp; Peaks</strong>, adjust <strong>1/f Min (Hz)</strong> / <strong>1/f Max (Hz)</strong> (default <code>1–40 Hz</code> stays below <code>50/60 Hz</code> notches), or click <strong>Clean PSD (Hide Bands)</strong> to hide band shading.",
            "<strong>Separate Table Exports:</strong> Use <strong>⬇ CSV</strong> and <strong>⬇ XLSX</strong> above the top table for channel bandpower, and <strong>⬇ 1/f CSV</strong> and <strong>⬇ 1/f XLSX</strong> below for aperiodic parameters and detected peaks."
          ]
        }
      ]
    },
    trajectory: {
      title: "Pre-Awakening Time-Course Trajectory",
      sections: [
        {
          title: "Overview",
          body: "Clean epoch bandpower is grouped into uniform time bins anchored backward from awakening (<code>0 min</code>), plotted over the 30-second sleep-stage background alongside two sleep-depth and arousal ratios.",
          diffLabel: "How to read it:",
          diff: "Because bins are anchored backward from <code>0 min</code>, the final bin always ends flush at awakening (any partial remainder sits at the earliest edge <code>-T</code>). Bins with zero clean epochs remain empty gaps rather than interpolated lines.",
          note: "<strong>Ratio scaling:</strong> <strong>SWA/Beta</strong> (<code>0.5–4</code> / <code>15–25 Hz</code>) and <strong>Alpha/Theta</strong> (<code>8–12</code> / <code>4–8 Hz</code>) are always computed from <strong>absolute power (µV²)</strong> on dual Y-axes, even when Bandpower is set to <code>Relative (%)</code>."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Time Bin Width &amp; Channels:</strong> Switch between <strong>30 s</strong>, <strong>60 s</strong>, and <strong>120 s</strong> bins and choose which electrodes are averaged in <strong>EEG Channels (Mean)</strong>.",
            "<strong>Band Filter Pills:</strong> Click pills under <strong>Visible Frequency Bands</strong> to isolate specific trajectories (at least one band stays active).",
            "<strong>Markers &amp; Export:</strong> Hover event markers along the top axis to rename or hide them (<strong>↺ Reset Markers</strong> restores all), export plots with <strong>Save Figure ▾</strong>, or save the bin table via <strong>⬇ CSV</strong> and <strong>⬇ XLSX</strong>."
          ]
        }
      ]
    },
    micro: {
      title: "Spindles, Slow Oscillations & Coupling",
      sections: [
        {
          title: "Overview",
          body: "Individual sleep spindles (<code>12–15 Hz</code> or <code>11–16 Hz</code>) and slow oscillations (<code>0.3–1.5 Hz</code>) are detected via YASA across clean EEG epochs, while Onera computes Hilbert phase-amplitude coupling (SO phase at each spindle peak, padded <code>±0.25 s</code>), Rayleigh circular tests, and scored micro-arousal (<code>+MA</code>) density.",
          diffLabel: "Key metrics:",
          diff: "<strong>Spindles (Total)</strong> and <strong>Slow Waves (Total)</strong> sum events across all EEG channels, whereas <strong>Spindle Density</strong> and <strong>SW Density</strong> (<code>/min</code>) average per-channel rates per minute of clean EEG. <strong>Coupling Strength (MVL)</strong> spans <code>0–1</code>, and <strong>Preferred SO Phase</strong> near <code>0°</code> indicates up-state locking.",
          note: "<strong>Stage scope &amp; coupling floor:</strong> Detection runs across <strong>all clean epochs regardless of sleep stage</strong>, so Wake- or REM-dominated windows naturally yield <code>0</code> slow oscillations and no coupling. Both <code>MVL</code> and Rayleigh <code>p</code> require at least <code>2</code> coupled spindles (a single coupled spindle reports preferred phase only)."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Spindle Frequency Band:</strong> Switch between <strong>12–15 Hz (Standard)</strong> and <strong>11–16 Hz (Broad)</strong> to include slower frontal (<code>11–12 Hz</code>) and faster centroparietal (<code>15–16 Hz</code>) spindles.",
            "<strong>Timeline &amp; Polar Histogram:</strong> Hover raster ticks for per-event timing, frequency, and amplitude (coral blocks mark Step 3 rejected epochs), and inspect the 18-bin circular SO phase histogram below.",
            "<strong>Exports:</strong> Save either chart with <strong>Save Figure ▾</strong>, and download the event and coupling tables separately using their <strong>⬇ CSV</strong> and <strong>⬇ XLSX</strong> buttons."
          ]
        }
      ]
    },
    rem: {
      title: "REM Density — Rapid Eye Movements & Phasic/Tonic REM",
      sections: [
        {
          title: "Overview",
          body: "Rapid eye movements are detected from cleaned <code>0.5–5 Hz</code> EOG signals (automatically using YASA binocular antiphase detection for L/R pairs such as <code>LOC</code>/<code>ROC</code>, or bandpass peak detection for bipolar and single-channel EOG) and compared against the recording's whole-night REM baseline.",
          diffLabel: "Key metrics:",
          diff: "<strong>REM Density (/min)</strong> counts eye movements per analyzed minute; <strong>3s Mini-Epoch Density (%)</strong> reports the percentage of 3-second bins containing at least <code>1</code> eye movement; <strong>Phasic vs. Tonic REM (%)</strong> pads each event by <code>±1 s</code> and merges intervals within <code>≤ 3 s</code> to separate phasic bursts from quiescent tonic REM; and <strong>Whole-Night REM</strong> gives the full-night reference rate.",
          note: "<strong>REM Epochs Only requirement:</strong> Standard <strong>REM Epochs Only</strong> mode requires at least one scored 30-second <code>REM</code> epoch in the window (NREM or Wake windows show an informational notice with the whole-night baseline). Switch to <strong>Full Window</strong> to inspect eye movements regardless of sleep stage."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Channel Override:</strong> Keep <strong>Auto-detect</strong> for standard montages, or manually pick <strong>EOG Channel 1</strong> and <strong>EOG Channel 2 / ROC</strong> (selecting Channel 1 alone runs single-channel detection).",
            "<strong>Amplitude &amp; Duration Bounds:</strong> Adjust <strong>Min Amp (µV)</strong> (default <code>50 µV</code>), <strong>Min Dur (s)</strong> (<code>0.3 s</code>), and <strong>Max Dur (s)</strong> (<code>1.2 s</code>) if EOG gain differs substantially across participants.",
            "<strong>Stimulus Contrast &amp; Export:</strong> When an interior experimental marker falls in the window, pre/post density deltas appear above the EOG raster. Export the event list with <strong>⬇ CSV</strong> and <strong>⬇ XLSX</strong>."
          ]
        }
      ]
    },
    complexity: {
      title: "Signal Complexity & Entropy",
      sections: [
        {
          title: "Overview",
          body: "Non-linear waveform irregularity and spectral flatness are computed per clean epoch and electrode using <strong>Lempel-Ziv Complexity (LZC)</strong>, <strong>Permutation Entropy</strong>, <strong>Spectral Entropy</strong>, and time-domain <strong>Hjorth Parameters</strong>.",
          diffLabel: "Key metrics:",
          diff: "<strong>LZC</strong> measures binary pattern complexity (incompressibility) after median-thresholding (higher = less predictable; can slightly exceed <code>1.0</code> on short noisy epochs). <strong>Permutation Entropy</strong> (order <code>3</code>, <code>0–1</code>) quantifies ordinal pattern diversity, <strong>Spectral Entropy</strong> (<code>0–1</code>) captures spectral flatness over <code>0.5–45 Hz</code>, and <strong>Hjorth Mobility (Hz)</strong> and <strong>Complexity</strong> index mean frequency and bandwidth spread.",
          note: "<strong>Sampling-rate standardization:</strong> Signals sampled above <code>100 Hz</code> are automatically downsampled to <code>100 Hz</code> before computing <code>LZC</code> and <code>Permutation Entropy</code> so values remain comparable across different recording sampling rates."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Raw vs. Z-Score Toggle:</strong> On the time-course plot, <strong>Raw</strong> plots <code>0–1</code> indices on the left Y-axis and routes Hjorth metrics to a secondary right Y-axis; <strong>Z-Score</strong> standardizes each curve (in SD units) so relative trends can be compared on one scale.",
            "<strong>Time-Course Bin Size &amp; Pills:</strong> Switch between <strong>30 s</strong>, <strong>60 s</strong>, and <strong>120 s</strong> backward-anchored bins and click metric pills to show or hide individual curves.",
            "<strong>Exports:</strong> Save either chart with <strong>Save Figure ▾</strong>, or download per-channel metrics via <strong>⬇ CSV</strong> and <strong>⬇ XLSX</strong>."
          ]
        }
      ]
    },
    asymmetry: {
      title: "Regions, Hot Zone & Functional Connectivity (dwPLI²)",
      sections: [
        {
          title: "Overview",
          body: "This module pairs regional log-power contrasts (homologous left–right pairs, anterior–posterior gradients, and the parieto-occipital <strong>Posterior Hot-Zone Index</strong>) with electrode-pair <strong>debiased squared Weighted Phase Lag Index (dwPLI²)</strong> functional connectivity.",
          diffLabel: "Key metrics:",
          diff: "Hemispheric asymmetry is <code>ln(Right) − ln(Left)</code> (<code>+</code> = right-dominant, <code>−</code> = left-dominant). Anterior–posterior gradients use <code>ln(Ant) − ln(Post)</code> (<code>+</code> = frontal-dominant). <strong>Posterior Hot-Zone Index</strong> computes <code>ln(Post HF 20–45 Hz) − ln(Post SWA 1–4 Hz)</code> (higher = stronger posterior high-frequency activity relative to slow waves). <strong>dwPLI²</strong> spans <code>0–1</code>, isolating non-zero-lag phase synchronization resistant to volume conduction.",
          note: "<strong>Band coverage &amp; reference:</strong> <strong>Asymmetry &amp; Hot Zone</strong> evaluates 4 bands (<code>Alpha</code>, <code>SWA</code>, <code>Theta</code>, <code>Beta</code>), whereas <strong>Connectivity (dwPLI²)</strong> evaluates all 6 Clinical Sleep bands (adding <code>Slow Spindles</code> and <code>Fast Spindles</code>). Both sub-tabs are evaluated on your Step 2 EEG reference without automatic common-average re-referencing."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Sub-Tabs:</strong> Switch between <strong>Asymmetry &amp; Hot Zone</strong> and <strong>Connectivity (dwPLI²)</strong> in the card header; each sub-tab has its own frequency-band selector and export buttons.",
            "<strong>Minimum Requirements:</strong> Hemispheric bars require standard homologous 10–20 pairs (e.g., <code>F4/F3</code>, <code>C4/C3</code>); Posterior Hot Zone requires parietal/occipital leads (<code>P</code>, <code>PO</code>, <code>O</code>); <code>dwPLI²</code> requires at least <code>2</code> EEG leads and <code>4</code> clean 4-second sub-segments.",
            "<strong>Exports:</strong> Save plots via <strong>Save Figure ▾</strong>, or download pair/gradient and connectivity tables with <strong>⬇ CSV</strong> and <strong>⬇ XLSX</strong>."
          ]
        }
      ]
    },
    physiology: {
      title: "Autonomic Physiology (ECG/HRV, Chin EMG & Respiration)",
      sections: [
        {
          title: "Overview",
          body: "Auxiliary PSG channels are analyzed independently for <strong>Cardiac (ECG / HRV)</strong> (<code>5–25 Hz</code> R-peak detection), <strong>Muscle Tone (Chin EMG)</strong> (<code>10–90 Hz</code> RMS, Ferri atonia index, and phasic muscle twitches), and <strong>Respiration</strong> (<code>0.08–0.8 Hz</code> breath intervals). Absent modalities are noted cleanly without interrupting available channels.",
          diffLabel: "Key metrics:",
          diff: "ECG reports mean heart rate (<code>BPM</code>), <code>HRV RMSSD</code> (strictly adjacent clean RR pairs), and <code>HRV SDNN</code>. Chin EMG reports mean RMS (<code>µV</code>), <strong>REM Atonia Index</strong> (<code>0–1</code>, where <code>1</code> = complete muscle atonia), and phasic twitch count/density. Respiration reports breathing rate (<code>br/min</code>) and cycle variability (<code>SD</code> in seconds).",
          note: "<strong>Independent physiological QC &amp; comparability:</strong> ECG, Chin EMG, and Respiration run across the <strong>full pre-awakening window without cutting out Step 3 scalp-EEG artifacts</strong>, so blinks or scalp pops never fragment RR or breath intervals. Each modality enforces physiological bounds: <code>300–2000 ms</code> RR intervals within <code>±25%</code> of a 7-beat rolling median, <code>100 ms</code> RMS adaptive twitch thresholds, and <code>1.5–15 s</code> breath intervals. <strong>REM Atonia Index</strong> requires at least <code>30 s</code> of scored REM, and <strong>HRV SDNN</strong> depends on window duration so compare SDNN only across matched window lengths."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Channel Overrides:</strong> Keep dropdowns on <strong>Auto-detect</strong>, select a specific channel manually, or pick <strong>(None)</strong> to hide a modality.",
            "<strong>Stimulus Deltas:</strong> When an interior experimental marker falls within the window, pre- vs. post-marker shifts (<code>HR</code>, <code>EMG RMS</code>, <code>Resp</code>) appear in the summary strip above the cards.",
            "<strong>Exports:</strong> Save individual traces with <strong>Save Figure ▾</strong>, or download the combined summary table via <strong>⬇ CSV</strong> and <strong>⬇ XLSX</strong>."
          ]
        }
      ]
    },
    topomap: {
      title: "Scalp Topographies",
      sections: [
        {
          title: "Overview",
          body: "Clean EEG bandpower is interpolated onto a 2D head contour (<code>64 × 64</code> Clough–Tocher cubic grid) across the full pre-awakening window, a sliding sub-window, or a pre- vs. post-stimulus split screen.",
          diffLabel: "How to read it:",
          diff: "Maps inherit the Band Preset and units (<code>µV²</code> or <code>%</code>) from Spectral Power and reflect your <strong>Step 2 EEG reference</strong> (no automatic common-average reference is applied). Hover any electrode dot for exact per-channel values.",
          note: "<strong>Fixed Scale vs. Dynamic Scale:</strong> <strong>Fixed Scale</strong> locks each band's colorbar to the <code>2nd–98th</code> percentile across <code>15</code> evenly spaced probes of the window so color changes reflect true power shifts over time. <strong>Dynamic Scale</strong> rescales per slice for local contrast, and in <strong>Split-Screen</strong> mode pair-locks Baseline and Stimulation colorbars to the same range."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Montage Requirement:</strong> Requires at least <code>3</code> EEG channels matching standard 10–20 names with valid 3D sensor coordinates.",
            "<strong>Time-Resolved Scrubbing:</strong> Pick an <strong>Integration Sub-Window Width</strong> (<code>15 s</code> to <code>240 s</code>), then click or drag along the timeline bar below the map to inspect temporal shifts.",
            "<strong>Split-Screen: Pre- vs. Post-Stimulus:</strong> Requires an Event/Stimulation marker from Step 1 inside the window. Epochs straddling the stimulus marker are excluded to prevent boundary leakage; drag the shaded edges to resize windows or keep <strong>Lock equal widths</strong> checked."
          ]
        }
      ]
    },
    spectrogram: {
      title: "Time-Frequency Spectrogram",
      sections: [
        {
          title: "Overview",
          body: "A continuous Short-Time Fourier Transform (STFT, Hamming window, <code>87.5%</code> overlap) is computed across selected EEG channels from <code>-T</code> to awakening (<code>0 min</code>), averaging channels in linear power (<code>µV²/Hz</code>) before converting to decibels so phase differences never cancel signal power.",
          diffLabel: "How to read it:",
          diff: "Unlike epoch-filtered tables, the spectrogram plots the <strong>continuous</strong> time-frequency trace so the time axis has no jumps. Step 3 rejected epochs are marked with <strong>coral bars along the top edge</strong>, so a bright broadband vertical stripe beneath a coral bar identifies a flagged movement or muscle artifact rather than clean cortical activity.",
          note: "<strong>STFT Window trade-off:</strong> Shorter windows (<code>1–2 s</code>) sharpen timing of brief events, whereas longer windows (<code>6–8 s</code>) sharpen frequency resolution (such as separating slow and fast spindles). Visual contrast clips to the <code>5th–95th</code> percentiles."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Channel Selection:</strong> Choose specific leads or use the <strong>Frontal-Central</strong> and <strong>All EEG</strong> presets.",
            "<strong>Display Tuning:</strong> Adjust <strong>STFT Window (sec)</strong>, <strong>Max Frequency (Hz)</strong> (default <code>25 Hz</code>), and <strong>Colormap</strong> (default <code>RdBu_r</code>).",
            "<strong>Markers &amp; Export:</strong> Hover event markers along the top edge to rename or hide them (<strong>↺ Reset Markers</strong> restores all), and export via <strong>Save Figure ▾</strong>."
          ]
        }
      ]
    },
    export: {
      title: "Session Summary & Modular Master Export",
      sections: [
        {
          title: "Overview",
          body: "Modular Master Export evaluates <strong>all awakenings in the active recording</strong> using your current Step 1–3 parameters and module settings, packaging up to <code>12</code> selected metric tables into one file.",
          diffLabel: "How to read it:",
          diff: "Export as <strong>Multi-Sheet .xlsx</strong> (one sheet per metric group), <strong>Single-Sheet .xlsx (Wide Table)</strong> (1 row per awakening with <code>Scalp / Regional Summary</code> or <code>All Channels Wide</code> layout for R, Python, or JASP), or <strong>CSV Bundle (.csv / .zip)</strong>.",
          note: "<strong>Single recording vs. cohort studies:</strong> This section exports every awakening from the currently loaded recording. For multi-participant datasets, switch to <strong>Batch Export</strong> (top right), which adds the <code>QC &amp; Overrides Summary</code> sheet, <strong>Group Figures</strong>, and a combined cohort Wide <code>.xlsx</code> table."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>Metric Selection:</strong> Check any subset of the 12 sheets (or click <strong>Select All</strong> / <strong>Core Only</strong>), then click <strong>🔄 Generate / Refresh Master Export (All Awakenings)</strong> whenever upstream parameters change.",
            "<strong>Preview &amp; Path Safety:</strong> Inspect sheet previews below before saving. <strong>Save to Folder</strong> writes atomically and guards against overwriting raw source folders (offering an <code>onera_exports</code> subfolder), while <strong>⬇ Browser Download</strong> saves directly through the browser."
          ]
        }
      ]
    },
    batch_study: {
      title: "Batch Export (Multi-Participant Study)",
      sections: [
        {
          title: "Overview",
          body: "Batch Export runs one shared preprocessing and artifact-rejection pipeline across multiple participants and nights, pairing raw EEG and scoring files recursively while isolating file errors and flagging low-quality awakenings.",
          diffLabel: "How to read it:",
          diff: "Processing runs in two phases: <strong>▶ Run Preprocessing &amp; Artifact Rejection</strong> computes fast QC retention and whole-night/stage summaries first to populate the <strong>QC Matrix</strong>. Downstream spectral, micro-architecture, complexity, connectivity, and physiology modules are then computed lazily only when requested by <strong>Group Figures</strong> or <strong>Master Export</strong>.",
          note: "<strong>Per-recording drill-down:</strong> Clicking any awakening chip (e.g., <code>A#2</code>) or row in the QC Matrix opens only that recording in Single Recording mode so you can inspect PSDs, exclude or interpolate a faulty lead, or adjust artifact thresholds without modifying global study settings. Every recording-specific deviation is logged in <code>Overrides_Applied</code>."
        },
        {
          title: "Workflow & troubleshooting",
          listTag: "ul",
          list: [
            "<strong>Global Settings &amp; QC Flags:</strong> Section 2 inherits your shared settings from Single Recording mode (click <strong>Edit Global Settings</strong> to update them). Awakenings below <strong>Clean %</strong> or <strong>Clean Epochs</strong> are flagged in rose and shaded in Excel exports.",
            "<strong>Fixing Exceptions:</strong> Switch the QC Matrix filter to <strong>Flagged / Errors Only</strong>, click a flagged chip to adjust that recording, and click <strong>✓ Apply &amp; Return to Batch</strong> to recalculate it in the background.",
            "<strong>Combined Cohort Exports:</strong> Under <strong>Master Export</strong>, select up to <code>13</code> sheets (adding <code>QC &amp; Overrides Summary</code>) and export as <strong>Multi-Sheet .xlsx</strong>, <strong>Single-Sheet .xlsx (Wide Table)</strong> (1 row per awakening across the cohort), or <strong>CSV Bundle (.csv / .zip)</strong>."
          ]
        }
      ]
    },
    group_figures: {
      title: "Group Figures Studio",
      sections: [
        {
          title: "Overview",
          body: "Group Figures builds descriptive cohort plots across six domains (grand-average PSD &amp; 1/f, scalp topographies, time trajectories, spectrograms, 14 scalar biomarkers, and <code>dwPLI²</code> connectivity) directly from your completed Batch Export study.",
          diffLabel: "How to read it:",
          diff: "To prevent pseudoreplication when participants contribute unequal awakening counts, awakenings are averaged <strong>within each participant per condition first</strong> before computing the cohort grand mean and <strong>±SEM</strong> or <strong>±95% CI</strong> across participants. Legends show both counts (e.g., <code>n = 12 participants, 31 awakenings</code>).",
          note: "<strong>Descriptive scope:</strong> Difference maps (<code>Condition A − Condition B</code>) and error ribbons are descriptive visualizations. Export summary tables via <strong>⬇ Stats CSV</strong> and <strong>⬇ Stats XLSX</strong> or the Wide <code>.xlsx</code> table for formal inferential testing (mixed models, ANOVA, or permutation tests)."
        },
        {
          title: "Key controls",
          listTag: "ul",
          list: [
            "<strong>QC &amp; Stage Filtering:</strong> <strong>Exclude QC-Flagged Awakenings</strong> is enabled by default and honors all drill-down overrides. Use <strong>Group By</strong> (event, sleep stage, night/condition, or grand mean) and <strong>Filter by Sleep Stage</strong> (<code>NREM Only</code>, <code>REM Only</code>, <code>N2</code>, <code>N3</code>, <code>N1</code>) to define contrasts.",
            "<strong>Contrast Maps &amp; Paired Dots:</strong> With two or more conditions, Topomaps, Spectrograms, and <code>dwPLI²</code> matrices include a zero-centered <code>Condition A − Condition B</code> panel, while <strong>Biomarker Comparison</strong> overlays participant dots with paired lines when <strong>Connect Paired Participants</strong> is checked.",
            "<strong>Publication Export:</strong> Click <strong>Save Figure ▾</strong> for APA 7th 300 DPI PNG or editable vector SVG, and use <strong>⬇ Stats CSV</strong> and <strong>⬇ Stats XLSX</strong> for condition-level summary tables."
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
      if (sec.diff) {
        var diffPrefix = sec.diffLabel ? ("<strong>" + sec.diffLabel + "</strong> ") : "";
        inner += "<p>" + diffPrefix + sec.diff + "</p>";
      }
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
