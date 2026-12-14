# Onera: Methodological and Technical Reference

**Onera** (version `1.0.0`, DOI: [10.5281/zenodo.25213522](https://doi.org/10.5281/zenodo.25213522), Concept DOI: [10.5281/zenodo.25213521](https://doi.org/10.5281/zenodo.25213521), Python `>= 3.13`, GNU General Public License v3.0) is an open-source suite for sleep electroencephalography (EEG) and polysomnography (PSG) staging, pre-awakening neurophysiological analysis, and non-destructive event-marker editing. All signal processing, automated staging, visualization, and session storage execute 100% locally with zero telemetry or outbound data transmission, preserving participant privacy and offline analytical reproducibility. The suite integrates a desktop launcher (**Onera Hub**) with three specialized applications (**Onera SleepScorer**, **Onera Pre-Awakening**, and **Onera MarkerEditor**), and every algorithm, parameter default, mathematical formula, unit convention, edge-case guard, and export schema documented below reflects the verified `v1.0.0` source code; for installation and quick-start instructions, see [README.md](../README.md).

---

## Table of Contents

- [Provenance & Code Verification Guide](#provenance--code-verification-guide)
- [At-a-Glance Defaults & Core Engines](#at-a-glance-defaults--core-engines)
- [1. Suite Architecture and Shared Infrastructure](#1-suite-architecture-and-shared-infrastructure)
  - [1.1 Active Suite Components and Local Runtime Model](#11-active-suite-components-and-local-runtime-model)
  - [1.2 Shared EEG Ingestion and Mixed-Rate Boundary Protection](#12-shared-eeg-ingestion-and-mixed-rate-boundary-protection)
  - [1.3 Physiological Channel Classification and Stage Normalization](#13-physiological-channel-classification-and-stage-normalization)
  - [1.4 Local Storage, Export Path Safety, and Session Reproducibility](#14-local-storage-export-path-safety-and-session-reproducibility)
- [2. Onera SleepScorer: Automated, Manual, and Consensus Sleep Staging](#2-onera-sleepscorer-automated-manual-and-consensus-sleep-staging)
  - [2.1 Recording Discovery, Chunked Streaming, and Session Caching](#21-recording-discovery-chunked-streaming-and-session-caching)
  - [2.2 Scoring and Recording Event Ingestion](#22-scoring-and-recording-event-ingestion)
  - [2.3 Selective Re-Referencing, Montage Defaults, and Resampling](#23-selective-re-referencing-montage-defaults-and-resampling)
  - [2.4 Automated Multi-Electrode Soft-Voting Consensus (YASA)](#24-automated-multi-electrode-soft-voting-consensus-yasa)
  - [2.5 Wake Interval Overrides and Diagnostic Confidence Flagging](#25-wake-interval-overrides-and-diagnostic-confidence-flagging)
  - [2.6 Two-Scorer Consensus and Inter-Rater Reliability](#26-two-scorer-consensus-and-inter-rater-reliability)
  - [2.7 Manual Scoring, Session Resuming, and Editing State](#27-manual-scoring-session-resuming-and-editing-state)
  - [2.8 Pre-Filtered Waveform Display, Caliper Tool, and Hypnogram Canvas](#28-pre-filtered-waveform-display-caliper-tool-and-hypnogram-canvas)
  - [2.9 Scoring Export Formats and Publication Hypnogram Figures](#29-scoring-export-formats-and-publication-hypnogram-figures)
- [3. Onera Pre-Awakening: Whole-Night and Pre-Awakening EEG Analysis](#3-onera-pre-awakening-whole-night-and-pre-awakening-eeg-analysis)
  - [3.1 Multi-Format Discovery, Pairing, Offset Alignment, and Wake Snapping](#31-multi-format-discovery-pairing-offset-alignment-and-wake-snapping)
  - [3.2 Whole-Night Sleep Macro-Architecture and Pre-Awakening Stage Extraction](#32-whole-night-sleep-macro-architecture-and-pre-awakening-stage-extraction)
  - [3.3 Buffer-Padded Signal Pre-Processing and Spherical Spline Interpolation](#33-buffer-padded-signal-pre-processing-and-spherical-spline-interpolation)
  - [3.4 Decoupled Four-Criterion Artifact Rejection](#34-decoupled-four-criterion-artifact-rejection)
  - [3.5 Welch Power Spectral Density (PSD) and Bandpower Integration](#35-welch-power-spectral-density-psd-and-bandpower-integration)
  - [3.6 Aperiodic (1/f) and Periodic Gaussian Decomposition](#36-aperiodic-1f-and-periodic-gaussian-decomposition)
  - [3.7 Pre-Awakening Time-Course Trajectories and Arousal Ratios](#37-pre-awakening-time-course-trajectories-and-arousal-ratios)
  - [3.8 Sleep Micro-Architecture: Spindles, Slow Oscillations, Coupling, and Micro-Arousals](#38-sleep-micro-architecture-spindles-slow-oscillations-coupling-and-micro-arousals)
  - [3.9 REM Density and Phasic-Tonic REM Analysis](#39-rem-density-and-phasic-tonic-rem-analysis)
  - [3.10 Signal Complexity and Entropy Biomarkers](#310-signal-complexity-and-entropy-biomarkers)
  - [3.11 Hemispheric Asymmetry, Anterior-Posterior Gradients, and Posterior Hot Zone](#311-hemispheric-asymmetry-anterior-posterior-gradients-and-posterior-hot-zone)
  - [3.12 Functional Connectivity: Debiased Squared wPLI (dwPLI2)](#312-functional-connectivity-debiased-squared-wpli-dwpli2)
  - [3.13 Multimodal Autonomic Physiology (ECG-HRV, Chin EMG, and Respiration)](#313-multimodal-autonomic-physiology-ecg-hrv-chin-emg-and-respiration)
  - [3.14 Scalp Topography (Whole-Window, Dynamic, and Split-Screen)](#314-scalp-topography-whole-window-dynamic-and-split-screen)
  - [3.15 Power-Domain STFT Spectrograms](#315-power-domain-stft-spectrograms)
  - [3.16 Within-Subject View Scope, Batch Study, and Per-Recording Drill-Down](#316-within-subject-view-scope-batch-study-and-per-recording-drill-down)
  - [3.17 Participant-First Group Analysis and Anti-Pseudoreplication](#317-participant-first-group-analysis-and-anti-pseudoreplication)
  - [3.18 Publication-Ready APA 7th Figure Export](#318-publication-ready-apa-7th-figure-export)
  - [3.19 Tabular, Multi-Sheet OOXML, Stats-Ready Wide Export Schemas, and Export Path Safety](#319-tabular-multi-sheet-ooxml-stats-ready-wide-export-schemas-and-export-path-safety)
- [4. Onera MarkerEditor: Non-Destructive Marker Inspection, Batch Editing, and Format Conversion](#4-onera-markereditor-non-destructive-marker-inspection-batch-editing-and-format-conversion)
  - [4.1 Pure-Text BrainVision Fast Scanning, Lazy MNE/pandas Loading, 10 Formats, and Paired .vmrk Deduplication](#41-pure-text-brainvision-fast-scanning-lazy-mnepandas-loading-10-formats-and-paired-vmrk-deduplication)
  - [4.2 Dual Elapsed and 24h Clock Timeline Inspection and Two-Level Selection](#42-dual-elapsed-and-24h-clock-timeline-inspection-and-two-level-selection)
  - [4.3 Scoped Cohort Workflow and 4-Step Edit Precedence](#43-scoped-cohort-workflow-and-4-step-edit-precedence)
  - [4.4 Read-Only Source Protection, onera_exports Redirect, and Atomic Chunked Writes](#44-read-only-source-protection-onera_exports-redirect-and-atomic-chunked-writes)
  - [4.5 BrainVision Header Updates, .vmrk Serialization, and Format Conversion Targets](#45-brainvision-header-updates-vmrk-serialization-and-format-conversion-targets)
- [5. Methodological Assumptions, Scope Boundaries, and Statistical Limitations](#5-methodological-assumptions-scope-boundaries-and-statistical-limitations)
- [6. References](#6-references)
- [Appendix A: Source Code Verification Index (v1.0.0)](#appendix-a-source-code-verification-index-v100)
- [Appendix B: Suggested Methods Wording (Optional)](#appendix-b-suggested-methods-wording-optional)

---

## Provenance & Code Verification Guide

For peer-review transparency, every numbered subsection (`1.1`–`4.5`) includes a concise **Implementation Provenance** note separating peer-reviewed upstream dependencies from Onera-authored code:

1. **Upstream Peer-Reviewed Algorithms & Scientific Libraries:** Explicitly identifies third-party scientific packages invoked by Onera `v1.0.0`: **MNE-Python** (`mne`; Gramfort et al., 2013), **YASA** (`yasa`; Vallat & Walker, 2021 — wrapping **LightGBM**; Ke et al., 2017 for `SleepStaging` and published detectors by Lacourse et al., 2019; Massimini et al., 2004; Carrier et al., 2011; Agarwal et al., 2005; Yetton et al., 2016), **SciPy** (`scipy.signal`, `scipy.optimize`, `scipy.fft`, `scipy.stats`; Virtanen et al., 2020), **AntroPy** (`antropy`; Vallat, 2021–2026), **NumPy** (Harris et al., 2020), **pandas** (McKinney, 2010), **Matplotlib** (Hunter, 2007), and waveform export backends **`pybv`** (Appelhoff et al., 2019–2026), **`edfio`** (The Siesta Group, 2024–2026), and optional **`eeglabio`**. All upstream methods and libraries are cited in [Section 6](#6-references).
2. **Onera-Implemented Methods & Key Non-Dependencies:** Identifies custom pipelines, numerical guards, and export engines authored in-house. Notably:
   - **Section 3.6 (Aperiodic $1/f$ Decomposition)** does **not** import or depend on `specparam` / `fooof` (or `yasa.irasa`); it implements an in-house SciPy `least_squares` + NumPy OLS fixed-mode parameterization modeled on Donoghue et al. (2020).
   - **Section 3.12 (Functional Connectivity)** does **not** import or depend on `mne_connectivity`; its debiased squared wPLI (`dwPLI²`; Vinck et al., 2011) estimator is implemented directly in NumPy.
   - **Section 3.13 (Multimodal Autonomic Physiology)** does **not** import or depend on `NeuroKit2`; its ECG-HRV (Pan & Tompkins, 1985; Task Force, 1996), Chin EMG atonia/twitch (Ferri et al., 2010), and respiration extractors are implemented in-house using `scipy.signal`, `numpy`, and `pandas`.
3. **Durable Source Code Verification Index:** Repository-relative `path/to/file.py::symbol_name` mappings across all 37 subsections (`1.1`–`4.5`) are consolidated in **[Appendix A: Source Code Verification Index (v1.0.0)](#appendix-a-source-code-verification-index-v100)** without volatile line numbers.

## At-a-Glance Defaults & Core Engines

The table below summarizes Onera `v1.0.0` core defaults, upstream scientific packages, and in-house implementations across all modules.

| Module / Stage | Core Defaults (v1.0.0) | Upstream Engine | Onera In-House | Section |
|---|---|---|---|---|
| **Shared I/O & Typing** | 6 EEG formats; mixed-rate padding $\ge \max(2\text{ records}, 10\text{ s})$; 7-tier PSG classifier; 27-token AASM/R&K parser | MNE-Python (`read_raw_*`, `preload=False`) | Unified lazy reader, record-aligned padding, channel classifier, stage + `+MA` parser | [§1.2–1.3](#12-shared-eeg-ingestion-and-mixed-rate-boundary-protection) |
| **SleepScorer — Staging & Display** | `30 s` epochs; `100 Hz` YASA; `[C3, C4]`; `<60%` conf.; `<80%` agr.; `<15%` margin; EEG `±50 µV` default; EOG `±100 µV` floor | `yasa.SleepStaging` (LightGBM), `scipy.signal` (`resample_poly`, `sosfiltfilt`) | Soft-voting consensus, Wake overrides, 7-rule diagnostic tagging, zero-phase SOS display filter | [§2.3–2.8](#23-selective-re-referencing-montage-defaults-and-resampling) |
| **SleepScorer — Consensus & Export** | Epoch alignment (`UNS` excluded, `ART` included); `auto_resolve_yasa=False`; 6 text/tabular exports + `.onera.json` + 300 DPI PNG/SVG | `mne.Annotations`, Matplotlib OO | Pure-Python unweighted Cohen's $\kappa$, YASA tie-break, `onera_exports` path-safety guard | [§2.6](#26-two-scorer-consensus-and-inter-rater-reliability), [§2.9](#29-scoring-export-formats-and-publication-hypnogram-figures) |
| **Pre-Awakening — Window & Filtering** | `10.0 min` window; Wake snapping `False` (`±60 s`); `20 s` padding; composite FIR `0.3–45 Hz` + `50 Hz` notch | `mne.filter.create_filter`, `scipy.signal.oaconvolve`, `interpolate_bads`, `yasa.Hypnogram` | 6-tier pairing, `.Markers` offset alignment, Wake snapping, composite FIR fusion | [§3.1–3.3](#31-multi-format-discovery-pairing-offset-alignment-and-wake-snapping) |
| **Pre-Awakening — Epoching & QC** | `4.0 s` epochs; flatline `<0.5 µV`, EEG PTP `>400 µV`, step `>50 µV/ms`, chin EMG `>100 µV` | MNE `pick_types`, NumPy | Decoupled PSD/metric cache, priority-ordered 4-criterion masking, leg EMG exclusion | [§3.4](#34-decoupled-four-criterion-artifact-rejection), [§3.16](#316-within-subject-view-scope-batch-study-and-per-recording-drill-down) |
| **Pre-Awakening — Spectral & 1/f** | Welch (`4 s` Hamming, `0.25 Hz`, `0.5–45 Hz`, `µV²/Hz`); Clinical Sleep bands; `1/f` `1–40 Hz` (`<= 6` peaks) | `scipy.signal.welch`, `yasa.bandpower_from_psd`, `least_squares`, `find_peaks` | In-house fixed-mode `1/f` fitter (**no `specparam`/`fooof`**), backward-binned ratios | [§3.5–3.7](#35-welch-power-spectral-density-psd-and-bandpower-integration) |
| **Pre-Awakening — Micro & REM** | Spindles `12–15 Hz`; SO `0.3–1.5 Hz`; coupling `±0.25 s` ($n \ge 2$); REM `min_amp=50 µV`, `0.3–1.2 s`, `rem_only=True` | `yasa.spindles_detect`, `yasa.sw_detect`, `yasa.rem_detect`, `scipy.signal.hilbert` | Event-locked SO–spindle PAC & Rayleigh $p$, single/bipolar REM detector, phasic/tonic split | [§3.8–3.9](#38-sleep-micro-architecture-spindles-slow-oscillations-coupling-and-micro-arousals) |
| **Pre-Awakening — Complexity & Connectivity** | Spectral entropy, Hjorth (`Hz`), `100 Hz` LZC & PermEn (`m=3, tau=1`); 23 L/R pairs, Hot Zone; `dwPLI²` (`4 s`, `50%`) | `antropy` (`hjorth_params`, `lziv_complexity`, `perm_entropy`), `yasa.bandpower_from_psd`, NumPy `rfft` | Spectral Entropy, `100 Hz` downsampling, Hot Zone, Vinck (2011) `dwPLI²` (**no `mne_connectivity`**) | [§3.10–3.12](#310-signal-complexity-and-entropy-biomarkers) |
| **Pre-Awakening — Autonomic Physiology** | Un-gated by EEG QC; ECG `5–25 Hz`; EMG `10–90 Hz` (Ferri atonia, twitches); Resp `0.08–0.8 Hz` | `scipy.signal` (`butter`, `sosfiltfilt`, `iirnotch`, `find_peaks`), pandas | In-house ECG-HRV, EMG atonia/twitch, and respiration extractors (**no `NeuroKit2`**) | [§3.13](#313-multimodal-autonomic-physiology-ecg-hrv-chin-emg-and-respiration) |
| **Pre-Awakening — Group & Exports** | `64 × 64` Clough–Tocher topomaps; Hamming STFT (`4 s`, `87.5%`/`75%`); participant-first CI95 (descriptive); 12/13-sheet + Wide `.xlsx` | MNE `_GridData`, `scipy.signal.spectrogram`, `scipy.stats.t.ppf`, Matplotlib OO | Anti-pseudoreplication engine, dependency-free OOXML/Wide writers (**no `openpyxl`**), APA 7th renderer | [§3.14–3.19](#314-scalp-topography-whole-window-dynamic-and-split-screen) |
| **MarkerEditor — Edit & Convert** | 10 input formats; pure-Python `.vhdr`/`.vmrk`; 4-step edit precedence; `vmrk_only` default; hard source block + `onera_exports` | MNE `preload=False` / `export_raw` (lazy), `pybv`, `edfio`, optional `eeglabio` | Pure-Python BrainVision parser & serializers, 4-step edit engine, `4 MiB` atomic copy | [§4.1–4.5](#41-pure-text-brainvision-fast-scanning-lazy-mnepandas-loading-10-formats-and-paired-vmrk-deduplication) |

---

## 1. Suite Architecture and Shared Infrastructure

**Onera Hub** manages three independent local FastAPI backends (**Onera SleepScorer**, **Onera Pre-Awakening**, and **Onera MarkerEditor**) built on shared EEG ingestion, channel-typing, stage-normalization, and export path-safety modules.

### 1.1 Active Suite Components and Local Runtime Model

Onera separates sleep staging, quantitative pre-awakening analysis, and marker curation into dedicated local applications launched from a single hub so full-night electrophysiological workflows stay modular, responsive, and isolated from external networks.

- **Active Suite Components:**
  - **Onera Hub:** Unified local launcher managing single-instance execution, application lifecycle, and theme synchronization across child backends.
  - **Onera SleepScorer:** Automated (YASA), manual, resumed, and two-scorer consensus sleep staging in 30-second epochs.
  - **Onera Pre-Awakening:** Whole-night sleep macro-architecture and multi-domain neurophysiological analysis preceding awakenings across single recordings and participant cohorts.
  - **Onera MarkerEditor:** Non-destructive inspection, batch editing, and cross-format conversion of EEG recordings and event/stage marker files.
- **Scientific Runtime Stack:** Python `>= 3.13`, MNE-Python (`mne >= 1.13.2`; Gramfort et al., 2013), YASA (`yasa >= 0.8.1`; Vallat & Walker, 2021 — bundling AntroPy (`antropy`; Vallat, 2021–2026) and LightGBM (Ke et al., 2017)), SciPy (`scipy >= 1.17.1`; Virtanen et al., 2020), NumPy (`numpy >= 2.4.6`; Harris et al., 2020), pandas (`pandas >= 3.1.1`; McKinney, 2010), and Matplotlib (`matplotlib >= 3.11.2`; Hunter, 2007), served locally over `FastAPI` / `uvicorn` (`127.0.0.1` loopback binding on ephemeral OS-assigned ports) and rendered either in a native desktop container (`pywebview >= 5.4`) or a local browser tab.
- **Deterministic Environment & Memory-Safety Guarantees:** All three analysis applications disable Numba JIT compilation (`MNE_USE_NUMBA=false`) prior to importing `mne` to ensure deterministic execution across platforms, and Pre-Awakening sets `MPLBACKEND=Agg` so server-side Matplotlib figure rendering runs headless and thread-safely. Long multi-gigabyte PSG recordings are opened header-first (`preload=False`) and streamed lazily or in bounded-RAM caches rather than loading full-night arrays into memory simultaneously.

**Implementation Provenance:** Runtime orchestration, local loopback binding, lifecycle shutdown, and native launcher management are implemented in-house (`onera_common/server.py`, `onera_hub/manager.py`, `apps/`) wrapping `FastAPI`, `uvicorn`, `pywebview`, and the declared scientific Python stack (`pyproject.toml`).

### 1.2 Shared EEG Ingestion and Mixed-Rate Boundary Protection

Onera reads six clinical EEG/PSG formats lazily through one unified header-first wrapper while protecting mixed-rate EDF/BDF/GDF recordings (Kemp & Oliván, 2003) from slice-boundary resampling distortion.

- **Unified Raw Reader:**
  Suppresses MNE informational noise (`verbose="ERROR"`) and dispatches lazily (`preload=False` by default) across all supported formats:
  - **BrainVision (`.vhdr`):** `mne.io.read_raw_brainvision(p, preload=preload, verbose="ERROR")`
  - **EDF / EDF+ (`.edf`):** `mne.io.read_raw_edf(p, infer_types=False, preload=preload, verbose="ERROR")`
  - **BioSemi BDF (`.bdf`):** `mne.io.read_raw_bdf(p, infer_types=False, preload=preload, verbose="ERROR")`
  - **MNE FIF (`.fif`, `.fif.gz`):** `mne.io.read_raw_fif(p, allow_maxshield="yes", preload=preload, verbose="ERROR")`
  - **EEGLAB (`.set`):** `mne.io.read_raw_eeglab(p, preload=preload, verbose="ERROR")`, automatically retrying with `preload=True` if lazy header/data access raises an exception.
  - **GDF (`.gdf`):** `mne.io.read_raw_gdf(p, preload=preload, verbose="ERROR")`
  - **Generic fallback:** `mne.io.read_raw(p, preload=preload, verbose="ERROR")` for any other extension.
  - Passing `infer_types=False` on EDF/BDF prevents MNE's heuristic header parser from overriding Onera's physiological channel classifier, and compound `.fif.gz` stems strip both extensions cleanly.
- **Mixed-Rate Lazy EDF/BDF/GDF Boundary Protection:**
  - When `preload=False`, MNE resamples lower-rate channels on the fly inside every slice read; reading unaligned short slices directly causes filter ringing at slice edges.
  - Onera inspects header per-channel sample counts per data record; if any selected channel has fewer samples per record than the recording maximum, the reader pads outward by:
    $$n_{\text{pad\_rec}} = \max\!\left(2,\; \left\lceil \frac{\max(1.0,\; \text{pad\_sec}) \cdot f_s}{L_{\text{rec}}} \right\rceil\right), \qquad \text{default } \text{pad\_sec} = 10.0\text{ s}$$
    aligns `[a_0, a_1)` to integer multiples of the data-record length $L_{\text{rec}}$ (clamping to the recording end), reads the padded span, and returns the exact requested C-contiguous slice in native MNE units (**Volts** for bioelectric channels).
- **Shared Sorting, Event & Sidecar Helpers:**
  - Recording filenames are ordered via natural sorting (splitting numeric runs so `S2` precedes `S10`).
  - Shared utilities also parse `.vhdr` metadata, decode BrainVision markers (unescaping `\1` $\to$ `,` on marker type and description per BrainVision spec), extract recording events, format elapsed timestamps, and load `.onera.json` session sidecars.

**Implementation Provenance:** Header/data ingestion delegates to MNE-Python's format readers (`mne.io.read_raw_*`; Gramfort et al., 2013), whereas the unified dispatch, `.set` preload fallback, compound `.fif.gz` stem handling, mixed-rate record-aligned outward padding guard, and BrainVision/BIDS/`.onera.json` helpers are implemented in-house (`onera_common/eeg_shared.py`).

### 1.3 Physiological Channel Classification and Stage Normalization

SleepScorer and Pre-Awakening classify polysomnography channels via a shared 7-tier priority hierarchy, and all three tools apply a canonical 27-entry alias table unifying AASM (Iber et al., 2007; Berry et al., 2020), Rechtschaffen & Kales (R&K, 1968), and numeric sleep stage codes.

- **7-Tier Channel Classification Priority:**
  Evaluated per channel name in strict top-to-bottom order after uppercasing and stripping any leading `EEG ` prefix:

| Priority | Assigned MNE Type | Matching Rule (First Match Wins) |
|---|---|---|
| 1 | `misc` (Reference) | Exact case-sensitive membership in user-selected references, **or** bare uppercase name $\in \{\text{M1}, \text{M2}, \text{A1}, \text{A2}, \text{TP9}, \text{TP10}\}$ |
| 2 | `emg` | Substring in `("EMG", "CHIN", "SUBMENT", "MENTALIS", "TIB", "LEG")` *(checked before EOG so `EMG_eye` stays EMG)* |
| 3 | `eog` | Substring in `("EOG", "LOC", "ROC", "HEOG", "VEOG")`, **or** token regex <code>(?:^&#124;[\s_\-])E[12](?:$&#124;[\s_\-])</code> |
| 4 | `ecg` | Substring in `("ECG", "EKG", "HEART", "PULSE")` |
| 5 | `resp` | Substring in `("RESP", "FLOW", "AIRFLOW", "NASAL", "ORAL", "THERM", "THOR", "ABDO", "BELT", "EFFORT", "CHEST", "PNEUMO")` |
| 6 | `misc` (Auxiliary) | Substring in `("SNORE", "MIC", "SOUND", "SPO2", "SAO2", "OXIM", "PLETH", "POS", "BODY", "TEMP", "RECTAL", "EVENT", "MARKER", "STATUS", "STIM", "TRIG", "SCR", "EDA", "GSR", "PPG", "LIGHT", "BATT", "ACC", "GYRO", "CPAP", "PRESS")` |
| 7 | `eeg` | Default fallback for all remaining neural channels |

  Because step 1 checks exact equality on the bare channel name, bipolar EEG derivations such as `C3-M2` or `F4-M1` are preserved as `eeg` rather than misclassified as mastoid references.

- **Canonical Sleep Stage Parsing:**
  SleepScorer and Pre-Awakening share the central stage-alias parser directly, whereas MarkerEditor keeps a lightweight pure-Python copy so directory scanning never imports `mne`, `numpy`, or `pandas` at startup:
  1. Strips optional leading `Sleep stage` prefix (`re.IGNORECASE`).
  2. Detects and strips optional trailing micro-arousal suffix (`+MA`, setting `has_ma`).
  3. Maps the uppercase stage token via the canonical 27-entry alias table:

| Canonical Code | Accepted Uppercase Tokens |
|---|---|
| `W` | `W`, `WAKE`, `0` |
| `N1` | `N1`, `S1`, `1` |
| `N2` | `N2`, `S2`, `2` |
| `N3` | `N3`, `S3`, `3` |
| `S4` | `S4`, `4` *(kept distinct internally and in SleepScorer R&K exports; collapsed to `N3` in SleepScorer AASM exports and in Pre-Awakening)* |
| `REM` | `REM`, `R`, `5` |
| `ART` | `ART`, `MT`, `MOVEMENT`, `MOVEMENT TIME`, `8` |
| `UNS` | `?`, `UNS`, `UNSCORED`, `-1`, `NAN` |

**Implementation Provenance:** MNE canonical channel-type strings follow MNE-Python (Gramfort et al., 2013) and sleep stage vocabularies implement AASM (Iber et al., 2007; Berry et al., 2020) and R&K (1968) standards; the 7-tier PSG channel classifier, 27-token stage + `+MA` parser, and `S4` export/analysis maps are implemented in-house (`onera_common/eeg_shared.py`, `onera_scorer/eeg_io.py`, `onera_preawakening/core.py`, `onera_markereditor/scanner.py`).

### 1.4 Local Storage, Export Path Safety, and Session Reproducibility

Onera guarantees non-destructive handling of raw recordings, reproducible local session state, and strict offline privacy without external network dependencies for data processing.

- **Local Execution & Zero Outbound Data Transfer:** All waveform streaming, DSP filtering, staging, statistical aggregation, and figure rendering execute locally on the researcher's machine with zero telemetry, analytics, or remote file upload.
- **Non-Destructive Read-Only Source Protection & Atomic Writes:**
  - Paths are canonicalized across symlinks, slashes, and OS case, destination directory writability is verified prior to export, and all disk outputs are written atomically via sibling temporary files committed with `os.replace`.
  - **SleepScorer and Pre-Awakening** pre-flight exports against raw/marker source directories and existing files, offering one-click redirection into an `onera_exports` subfolder. **MarkerEditor** enforces a stricter read-only guard that hard-blocks any export targeting the input directory, any source recording's parent folder, or any scanned EEG/marker source path, redirecting safely into `onera_exports`.
- **Reproducible Preferences & `.onera.json` Sidecars:**
  - User workspace preferences persist locally in `.onera_prefs.json` using thread-safe atomic writes.
  - SleepScorer exports automatically write a companion `<output_dir>/.onera_sessions/<target_stem>.onera.json` sidecar (searched in `output_dir/.onera_sessions/` then the EEG parent's `.onera_sessions/` folder) capturing `scoring_mode`, `n_epochs`, `fs`, `manual_edits`, `ma_flags`, `final_stages`, `yasa_config`, and `consensus_config` so manual edits, `+MA` annotations, `UNS` vs. `W` disambiguation, and inter-rater reliability metrics remain fully auditable and reproducible across sessions.

**Implementation Provenance:** Atomic file replacement, path canonicalization, collision detection, `onera_exports` redirection, local preferences, and `.onera.json` session serialization are implemented in-house using Python standard-library primitives (`onera_common/path_safety.py`, `onera_prefs.py`, `onera_common/eeg_shared.py`).

---

## 2. Onera SleepScorer: Automated, Manual, and Consensus Sleep Staging

**Onera SleepScorer** performs 30-second polysomnography staging across four workflows—**Automated (YASA)**, **Manual**, **Resume Session**, and **Two-Scorer Consensus**—paired with interactive waveform and hypnogram visualization.

### 2.1 Recording Discovery, Chunked Streaming, and Session Caching

Recording directories are indexed from headers alone (`preload=False`) so full-night polysomnography folders load without saturating RAM, and signal arrays stream on demand in fixed 10-minute blocks.

- **Recursive Discovery & Deduplication:**
  - Recursively walks the raw directory, pruning hidden directories and files (`.*`) and excluding standalone annotation sidecars (`-hypnogram.edf`, `_hypnogram.edf`, `-annot.fif`, `_annot.fif`, `-annot.fif.gz`, `_annot.fif.gz`, case-insensitive).
  - Deduplicates recordings sharing the same parent folder and stem according to strict format priority:
    `1. .vhdr (0) > 2. .edf (1) > 3. .bdf (2) > 4. .fif / .fif.gz (3) > 5. .set (4) > 6. .gdf (5)`
  - Orders entries naturally and labels root files by filename and nested/BIDS files as forward-slash relative POSIX paths.
- **Lazy Header Inspection & Clock Start:**
  - Opens headers lazily (`preload=False`). Detected sampling rate prefers `.vhdr` `SamplingInterval` ($1{,}000{,}000 / \Delta t_{\mu\text{s}}$, cast to integer when within $10^{-6}\text{ Hz}$ of an integer, else rounded to 4 decimals) over the MNE header rate, validating `> 0` across both sources and falling back to `500.0 Hz` if neither is positive. Estimated epoch count is `floor(duration_sec / 30.0)`.
  - Effective clock start shifts the header measurement timestamp (`meas_date`) by the initial time offset (`first_time`) when $|t_0| > 10^{-6}\text{ s}$ (cropped `.fif` support), falling back to the 14-digit timestamp (`%Y%m%d%H%M%S`) of the first BrainVision `New Segment` marker.
- **Chunked Disk Streaming:**
  - Streams only channels absent from the active recording cache in **`600.0 s` (10-minute) contiguous chunks** with record-aligned outward padding ($\ge \max(2\text{ records},\; 10\text{ s})$) on mixed-rate lazy EDF/BDF/GDF files into pre-allocated `float32` RAM arrays in Volts.
- **Single-Recording Cache & Invalidation:**
  - Keyed by file path, nanosecond modification timestamp, and byte size; switching recordings or modifying the source file clears cached raw channels, YASA passes, pre-filtered display channels, and encoded waveform caches.

**Implementation Provenance:** Header reading relies on MNE-Python (`preload=False`; Gramfort et al., 2013; Kemp & Oliván, 2003); priority-deduplicated indexing, `.vhdr` sampling-rate precedence, cropped-FIF clock shifting, `600 s` chunked streaming, mixed-rate boundary padding, and file-fingerprint cache invalidation are implemented in-house (`onera_scorer/eeg_io.py`, `onera_scorer/scoring_pipeline.py`, `onera_scorer/session.py`).

### 2.2 Scoring and Recording Event Ingestion

Existing hypnograms from six standard formats are ingested onto the 30-second staging grid alongside recording event markers, with duration and prefix guards preventing biocalibration or brief hardware triggers from being misread as sleep stages.

- **Scoring File Auto-Detection & Parsing:**
  Supports `.onera.json` / `.json`, BIDS `.tsv` (Pernet et al., 2019), `.csv`, `.Markers`, `.vmrk`, and `.txt` (UTF-8 with BOM stripping; unpopulated epochs initialize to `"UNS"`):
  1. **`.onera.json`:** Replays saved manual edits onto the final stage vector and restores `+MA` flags.
  2. **BIDS `.tsv`:** Detected by `.tsv` extension or tab-delimited header with `onset` plus `trial_type` or `description`, skipping rows with `status == "event"`, blank, or `"n/a"`. Rows without a `"Sleep stage"` prefix are skipped if `duration < 15.0 s`, and bare numeric tokens without a `status` column are skipped unless $25.0 \le \text{duration} \le 35.0\text{ s}$. Explicit epoch rows (carrying a `"Sleep stage"` prefix or $25.0 \le \text{duration} \le 35.0\text{ s}$) cannot be overwritten by non-explicit rows, with 0-based epoch index `round(onset / 30.0)`.
  3. **`.csv` (two schemas):** Accepts either a *rich hypnogram CSV* (`epoch` plus `stage` or `stage_int`, 1-based) or an *MNE annotations CSV* (`onset` plus `description` or `trial_type`). The annotations parser handles numeric seconds or ISO-8601 timestamps, normalizing mixed naive and timezone-aware rows to UTC *before* computing the earliest timestamp and inferring $t_0$ from `1970-01-01` when the earliest timestamp lies in `1970-01-01..02`, else `meas_date`, else the earliest timestamp. It enforces the same `< 15.0 s` unprefixed-event guard and explicit-row ($25.0 \le \text{duration} \le 35.0\text{ s}$ or prefixed) overwrite protection.
  4. **`.Markers` / `.vmrk`:** Scans the first 30 lines for `Sampling rate: X Hz`, `SamplingInterval: Y ms` ($1000/Y$), or INI `SamplingInterval=Z` $\mu\text{s}$ ($10^6/Z$, fallback to recording rate). Rows unescape `\1` $\to$ `,`, require `>= 4` CSV fields with `"sleep stage"` in `Type`, and validate a canonical stage token before recording the epoch or `+MA` flag, mapping 1-based sample position to 0-based epoch via:
     $$\text{ep\_idx} = \operatorname{round}\!\left(\frac{\text{pos} - 1.0}{30.0 \cdot f_{\text{marker}}}\right)$$
  5. **Plain `.txt`:** Tab/comma/whitespace-delimited 1- or 2-column rows (`stage [has_ma]`) assigned sequentially from epoch 0. When a companion `.onera.json` sidecar exists, epochs coded `0` (`W`) are restored to `UNS` or `ART` using the sidecar's `final_stages` to resolve the numeric `0` ambiguity.
  - Out-of-range indices (`< 0` or `>= n_epochs`) are ignored and reported with a warning; short `.txt`/`.tsv`/`.csv` files warn when fewer rows than recording epochs are found.
- **Unified Recording Events:**
  - For `.vhdr`, resolves the companion `.vmrk` (`MarkerFile=` relative path $\to$ `MarkerFile=` basename $\to$ `<stem>.vmrk` $\to$ case-insensitive `.vmrk` stem match).
  - For `.edf`/`.bdf`/`.fif`/`.set`/`.gdf`, extracts embedded MNE annotations (shifted by `first_time`, clipping negative-onset spans) and merges adjacent BIDS `<bids_base>_events.tsv` or `<stem>_events.tsv` (stripping `_(eeg|ieeg|meg|psg)`), deduplicating on `(Position, Description)`.
  - If the user overrides `fs_marker` on non-`.vhdr` recordings, `Position` and `Length` rescale proportionally (`round((pos - 1) * fs_marker / raw_sf) + 1`).
  - **Calibration & Stage Filtering:** Excludes `Sleep Stage`, `New Segment`, and pre-sleep biocalibration markers matching `eyes?|teeth|blink|calib|biocal` (case-insensitive) from waveform and hypnogram overlays while retaining them for `LightsOff` / Wake-override lookup.
  - Sample positions map to elapsed seconds $t = \max(0, (\text{pos} - 1) / f_{\text{marker}})$, 0-based epoch index `floor(t / 30)`, intra-epoch offset `min(30.0, round(t - 30 * ep_idx, 2))`, and continuous 1-based hypnogram coordinate $x_{\text{ep}} = t/30 + 1$.

**Implementation Provenance:** Embedded annotation extraction and BIDS schemas follow MNE-Python (Gramfort et al., 2013) and EEG-BIDS (Pernet et al., 2019); the 6-format auto-detector, trigger-misclassification and explicit-epoch overwrite guards, `.txt` zero-code sidecar disambiguation, event merger, `fs_marker` rescaling, and biocalibration filter are implemented in-house (`onera_scorer/eeg_io.py`, `onera_common/eeg_shared.py`).

### 2.3 Selective Re-Referencing, Montage Defaults, and Resampling

Before automated staging or display, SleepScorer checks whether EEG derivations are already bipolar, subtracts user-selected references strictly from cortical EEG leads, retains native sampling rates for inspection, and builds a 100 Hz copy for YASA.

- **Bipolar Detection & Montage Defaults:**
  - If all detected EEG candidates contain a hyphen (e.g., `C3-M2`), the recording is treated as pre-referenced bipolar and default references are left empty `[]` to prevent double-referencing; otherwise up to two canonical mastoids (`M1`, `M2`, `A1`, `A2`) are pre-selected.
  - Default waveform display montage selects up to 2 EOG leads, canonical AASM EEG leads (`F3, F4, C3, C4, O1, O2` or fallback `Fpz-Cz, Pz-Oz, Cz, Fz` / first 4 EEG; Silber et al., 2007; Berry et al., 2020), 1 chin/generic EMG lead (prioritizing `CHIN`/`SUBMENT`/`MENTALIS` over generic `EMG` and excluding eye/jaw/orbicularis/zygomaticus/limb leads), 1 ECG lead, and up to 2 respiratory channels.
- **Selective Re-Referencing:**
  - When at least one reference channel is active, computes the sample-wise arithmetic mean across finite reference values in `float64`:
    $$\bar{r}[t] = \begin{cases} \dfrac{\sum_{r \in R,\ \text{finite}(x_r[t])} x_r[t]}{\text{count}_{\text{finite}}[t]}, & \text{if } \text{count}_{\text{finite}}[t] > 0 \\ 0.0, & \text{otherwise} \end{cases}$$
  - Casts $\bar{r}[t]$ to `float32` and subtracts it from **`eeg`-typed channels only**, honoring explicit YASA channel-type overrides and leaving `eog`, `emg`, `ecg`, `resp`, and `misc` channels untouched.
- **Resampling Policy (Automated vs. Manual vs. Consensus):**
  - **Display Waveforms (All Modes):** Always kept at the recording's **native sampling rate** (lazy display channels resample only if the display rate differs from raw by `> 0.05 Hz` via `resample_poly`).
  - **YASA Scoring Copy:** Required whenever YASA runs (`Auto`, `Resume + YASA`, or `Consensus + YASA`). Rejects recordings with raw sampling rate `<= 80.0 Hz`. Non-finite samples are median-imputed per channel prior to resampling into a `float64` `mne.io.RawArray` at **100.0 Hz**:
    1. Pass-through if $|f_s - 100.0| \le 10^{-5}\text{ Hz}$.
    2. Integer sampling rates ($|f_s - \operatorname{round}(f_s)| < 10^{-5}$): exact rational polyphase filtering (`scipy.signal.resample_poly`) with `Fraction(100, round(f_s))` (e.g., `500 -> 1/5`, `256 -> 25/64`, `200 -> 1/2`).
    3. Non-integer rates with exact rational match (`Fraction(100/f_s).limit_denominator(20000)` with relative error $< 10^{-8}$ and numerator/denominator $\le 20{,}000$): `resample_poly`.
    4. Arbitrary non-integer fallback: direct `scipy.signal.resample` when $\le 4$ samples, else phase-aligned reflect-padded FFT resampling (`scipy.signal.resample`) choosing left/right padding lengths (`<= 250` / `<= 5000` search steps) to align phase at integer sample boundaries, trimming any overshoot to `floor(n_in * 100 / f_s + 1e-9)`.

**Implementation Provenance:** Polyphase and FFT resampling use `scipy.signal.resample_poly` and `scipy.signal.resample` (Virtanen et al., 2020) wrapped into MNE `RawArray` objects (Gramfort et al., 2013); bipolar pre-reference detection, AASM clinical montage defaults, EEG-only finite reference subtraction, and the 4-tier 100 Hz resampler are implemented in-house (`onera_scorer/eeg_io.py`, `onera_scorer/scoring_pipeline.py`).

### 2.4 Automated Multi-Electrode Soft-Voting Consensus (YASA)

Multi-electrode staging mitigates single-channel noise and regional amplitude differences by running YASA's pretrained LightGBM classifier independently across cortical derivations and averaging per-epoch stage probabilities prior to hard classification.

- **Per-Derivation Execution:**
  - Each selected cortical EEG channel $m \in \{1, \dots, M\}$ is passed to `yasa.SleepStaging(raw_100, eeg_name=eeg_m, eog_name=eog_ch, emg_name=emg_ch)` (Vallat & Walker, 2021) using YASA's default pretrained LightGBM classifier (Ke et al., 2017; without demographic metadata), validating that EOG and EMG leads do not collide with active EEG channels, reference leads, or each other.
  - Predicted probability tables are aligned onto `["W", "N1", "N2", "N3", "REM"]` (`fill_value=0.0`, `float64`) and hard predictions are normalized to canonical stage labels.
  - If different derivations yield slightly different lengths, all passes are truncated to $N_{\text{ep}} = \min_m T_m$ epochs.
- **Electrode Presets & Canonical Channel Matching:**
  - Supported presets: `"Central [C3, C4]"` (`["C3", "C4"]`, default when multi-electrode mode is active), `"Frontal-Central Pair [F3, C4]"` (`["F3", "C4"]`), `"Frontal-Central Quad [F3, F4, C3, C4]"` (`["F3", "F4", "C3", "C4"]`), and `"Custom EEG Channels"` (plus legacy 6-channel sidecar compatibility).
  - Canonical matching strips modality prefixes (`EEG`, `EOG`, `EMG`) and reference suffixes (`-M1`, `-M2`, `-A1`, `-A2`, `-REF`, `-AVG`, `-LE`, `-AR`), falling back to the primary EEG lead if no preset target matches.
- **Soft-Voting Consensus Formulas:**
  For each 30-second epoch $e$ and stage $k \in \{\text{W}, \text{N1}, \text{N2}, \text{N3}, \text{REM}\}$:
  $$\bar{p}_{e,k} = \frac{1}{M} \sum_{m=1}^{M} p_{m,e,k}$$
  - **Consensus Stage:** $\hat{k}_e = \arg\max_k \bar{p}_{e,k}$, $\hat{y}_e = \text{STAGE\_ORDER}[\hat{k}_e]$.
  - **Confidence (%):** $C_e = \operatorname{round}(100.0 \cdot \bar{p}_{e,\hat{k}_e},\; 1)$.
  - **Inter-Electrode Agreement (%):**
    $$A_e = \operatorname{round}\!\left(\frac{100.0}{M} \sum_{m=1}^{M} \mathbf{1}\!\left\{\hat{y}_{m,e} = \hat{y}_e\right\},\; 1\right)$$
    where $\hat{y}_{m,e}$ is derivation $m$'s hard YASA prediction.
  - **Runner-Up Stage & Decision Margin ($\Delta\%$):** Let $k_{\text{top2}}$ be the highest-probability stage excluding $\hat{k}_e$ (tie-safe via descending sort). Then:
    $$\Delta_e = \operatorname{round}\!\left(100.0 \cdot \left(\bar{p}_{e,\hat{k}_e} - \bar{p}_{e,k_{\text{top2}}}\right),\; 1\right)$$

**Implementation Provenance:** Automated single-channel sleep staging uses `yasa.SleepStaging` (Vallat & Walker, 2021) backed by LightGBM (Ke et al., 2017); EOG/EMG/reference collision validation, canonical 10-20 site matching, per-derivation caching, equal-weight probability soft voting, hard-vote agreement, and decision margin computation are implemented in-house (`onera_scorer/eeg_io.py`, `onera_scorer/scoring_pipeline.py`).

### 2.5 Wake Interval Overrides and Diagnostic Confidence Flagging

Pre-sleep wakefulness and experimental report awakenings are handled via deterministic Wake overrides anchored to epoch midpoints, while uncertain or transitional epochs are tagged automatically for targeted visual review.

- **30-Second Epoch Geometry:**
  With $L_{\text{ep}} = \operatorname{round}(30.0 \cdot f_{\text{marker}})$, epoch $e \in \{0, \dots, N_{\text{ep}}-1\}$ starts at 1-based sample $p_{\text{start}}[e] = 1 + e \cdot L_{\text{ep}}$ and has temporal midpoint ($\ge 50\%$ overlap criterion):
  $$p_{\text{mid}}[e] = p_{\text{start}}[e] + \frac{L_{\text{ep}}}{2}$$
- **`LightsOff` Override:** Auto-detects markers normalizing to `lightsoff`/`lightoff`. Using the first occurrence $p_{\text{LO}}$, every epoch with $p_{\text{mid}}[e] < p_{\text{LO}}$ receives `Forced Wake` (`LightsOff (< label)`), shading $[0,\; \max(0,\; (p_{\text{LO}} - 1)/f_{\text{marker}})]$ s across the hypnogram.
- **Ignore Marker Intervals:** Auto-seeds Pair #1 with `Start_DreamReport` $\to$ `Stop_DreamReport` if present; users may add unlimited pairs. Events matching the Start and Stop labels are sorted stably by `Position` and paired greedily without nesting (nested starts and unmatched trailing starts or leading stops are ignored). Any epoch satisfying $p_{\text{start\_ev}} < p_{\text{mid}}[e] < p_{\text{stop\_ev}}$ is overridden to `W`.
- **Confidence Flagging Parameters & Diagnostic Tagging:**

| Parameter | Default | Allowed Range | Notes |
|---|---|---|---|
| `confidence_thresh` ($\theta$) | `60.0%` | `30–99%` | Epochs with $C_e < \theta$ are flagged for review unless covered by `exclude_forced_wake` |
| `exclude_forced_wake` | `True` | `True` / `False` | Excludes `Forced Wake` epochs from low-confidence flagging when `True` |
| Low-agreement threshold | `< 80.0%` | Fixed diagnostic rule | Triggers `Low Agreement` tag across multi-electrode passes |
| Narrow-margin threshold | `< 15.0%` | Fixed diagnostic rule | Triggers `Narrow Margin` tag when $\Delta_e < 15.0\%$ |

  - **Automated Flagging Criterion:** An epoch is flagged (`Is_Flagged = True`) **if and only if** $C_e < \theta$ and not (`exclude_forced_wake` and Wake override active).
  - **Diagnostic Reason Tags (`Flag_Reason`):**
    1. `Forced Wake (<source>)` — Wake override active (exclusive; skips checks 2–6; sets `Base_Status = "Wake Override"`).
    2. `Low Agreement (<round(A_e, 0)>%)` — formatted to 0 decimals when $A_e < 80.0\%$.
    3. `Transition (<prev>→<curr>→<next>)` — when either adjacent epoch differs (edge-clamped at $e=0$ and $e=N_{\text{ep}}-1$).
    4. `Narrow Margin (<curr> vs <top2>: Δ<Delta_e>%)` — when $\Delta_e < 15.0\%$.
    5. `N1 Uncertainty` — when $(\hat{y}_e = \text{N1} \text{ or } k_{\text{top2}} = \text{N1})$ and $C_e < \theta$.
    6. `Low Prob (<C_e>%)` — fallback when $C_e < \theta$ and checks 2–5 did not trigger.
    7. `High Confidence` — default when no reason triggers.
    *(Checks 2–4 also attach informational `Flag_Reason` tags on unflagged epochs where $C_e \ge \theta$.)*

**Implementation Provenance:** Epoch-midpoint Wake override geometry, `LightsOff` detection, greedy non-nested interval pairing, confidence-threshold flagging, and the 7-rule diagnostic `Flag_Reason` classifier are implemented in-house (`onera_scorer/eeg_io.py`, `onera_scorer/scoring_pipeline.py`).

### 2.6 Two-Scorer Consensus and Inter-Rater Reliability

For dual-rater protocols, SleepScorer aligns two independent hypnograms epoch-by-epoch, quantifies nominal inter-rater reliability via unweighted Cohen's kappa (Cohen, 1960), optionally integrates YASA as a third opinion or confidence-gated tie-breaker, and tracks conflict resolution.

- **Alignment & Disagreement Detection:**
  - Loads Scorer 1 and Scorer 2 files onto the recording's 30 s epoch grid (`"UNS"` for missing epochs, without applying sidecar restorations).
  - Flags stage disagreements between Scorer 1 and Scorer 2 (including one-sided `UNS` and `ART`) and optional micro-arousal disagreements when `flag_ma_diffs=True` (default `False`). Initial `+MA` flags equal the union of both scorers' `+MA` epochs.
- **Optional YASA 3rd-Opinion & Auto Tie-Break:**
  - When `consensus_with_yasa=True`, full multi-electrode YASA probabilities and vote summaries populate alongside Scorer 1 and Scorer 2.
  - When `auto_resolve_yasa=True` (default `False`), a stage disagreement is automatically settled to YASA's predicted stage (`YASA Tie-Break`) **if and only if** YASA confidence is finite, $C_e \ge \theta$, YASA agrees with either Scorer 1 or Scorer 2, and YASA's stage is not `"UNS"`.
  - Unresolved disagreements default initially to Scorer 1's stage and are added to the review jump list. Wake overrides append to `Flag_Reason` text in consensus mode without overwriting Scorer 1's initial stage.
- **Inter-Rater Reliability:**
  - Implemented directly in pure Python (does not invoke `sklearn.metrics.cohen_kappa_score`). Evaluated over $n_{\text{ep}} = \min(|S_1|, |S_2|)$ epochs. Pairs where either scorer assigned `"UNS"` are counted as unscored and **excluded** from percent agreement and $\kappa$ (though one-sided `UNS` counts in stage disagreements). **`ART` is included** as a valid categorical label.
  - Over the $N_{\text{both}}$ jointly scored epochs, let $p_o = n_{\text{agree\_both}} / N_{\text{both}}$ be observed agreement (`agree_pct = round(100 * p_o, 1)`) and $L$ be the set of unique stage labels observed across those pairs. Chance agreement and unweighted Cohen's $\kappa$ (Cohen, 1960; rounded to 3 decimals) are:
    $$p_e = \sum_{\ell \in L} \frac{\#\{s_1 = \ell\}}{N_{\text{both}}} \cdot \frac{\#\{s_2 = \ell\}}{N_{\text{both}}}, \qquad \kappa = \begin{cases} 1.0, & \text{if } p_e \ge 1 - 10^{-12} \text{ and } p_o \ge 1 - 10^{-12} \\ 0.0, & \text{if } p_e \ge 1 - 10^{-12} \text{ and } p_o < 1 - 10^{-12} \\ \dfrac{p_o - p_e}{1 - p_e}, & \text{otherwise} \end{cases}$$
  - *Scope boundary:* Weighted kappa, confusion matrices, and per-stage F1/sensitivity/specificity are not computed in the backend.
- **Resolution Workflow:** Reviewing an epoch with `Accept Scorer 1`, `Accept Scorer 2`, or a manual stage edit resolves stage + `+MA` (adopting the accepted scorer's `+MA` state only when `flag_ma_diffs=True`) and advances to the next unresolved epoch when `Auto-Advance` is enabled. Toggling `+MA` resolves `+MA`-only conflicts **without** triggering auto-advance. On the hypnogram, epochs where Scorer 2 differs from the final consensus stage and Scorer 2's label is a valid scored stage (`W`, `N1`, `N2`, `N3`, `S4`, `REM`; excluding `ART`/`UNS`) display Scorer 2's choice as a dashed ghost trace.

**Implementation Provenance:** Unweighted Cohen's $\kappa$ (Cohen, 1960) is implemented directly in pure Python alongside dual-scorer alignment, confidence-gated YASA tie-breaking (Vallat & Walker, 2021; Ke et al., 2017), `UNS`-excluded / `ART`-included IRR accounting, and disagreement resolution tracking (`onera_scorer/eeg_io.py`, `onera_scorer/scoring_pipeline.py`, `onera_scorer/session.py`).

### 2.7 Manual Scoring, Session Resuming, and Editing State

Scratch manual scoring, resumed sessions with edit provenance, and keyboard-driven navigation are supported through an isolated per-session editing state backed by an unbounded undo stack.

- **Manual Mode:**
  - For all non-YASA runs (Manual and Consensus without YASA), computes $N_{\text{ep}} = \lfloor (N_{\text{samples}} / f_{s,\text{raw}}) / 30.0 + 10^{-9} \rfloor$ without resampling or running YASA.
  - Epochs matching `LightsOff` or Ignore Marker intervals initialize to `W`; all others initialize to `UNS` (which populates the `Prev/Next Unscored` jump list).
- **Resuming Sessions:**
  - Auto-discovers up to 25 recent scoring files in `output_dir`, the EEG parent directory, and `.onera_sessions/` (skipping raw acquisition `.vmrk` files lacking `Sleep Stage` rows).
  - *Resume without YASA (`manual`):* Imports prior stages as a frozen baseline (`Base_Status = "Imported"` or `"Unscored"`).
  - *Resume with YASA (`auto`):* Re-runs YASA and reconciles edits via the companion `.onera.json` sidecar (promoting manual-mode sidecar `final_stages` into edits, or marking epochs differing from YASA as manual edits if absent), alerting the user if the saved `yasa_config` (`active_eegs`, `eog`, `emg`, `refs`) differs from the current run so prior channels can be restored in one click.
- **Sidecar Session Schema (`.onera_sessions/<target_stem>.onera.json`):**
  Written alongside disk exports:
  - `stem`, `recording_id`, `scoring_mode` (`"auto" | "manual" | "consensus"`), `n_epochs`, `fs`
  - `manual_edits` (0-based string index $\to$ canonical stage), `ma_flags` (sorted 0-based epoch list), `final_stages` (full length-`n_epochs` list)
  - `yasa_config`: `{"active_eegs": [...], "eog": ..., "emg": ..., "refs": [...], "thresh": ...}`
  - `consensus_config` *(Consensus mode only)*: `scorer1_label`, `scorer2_label`, `scorer1_file`, `scorer2_file`, `flag_ma_diffs`, `has_yasa`, `auto_resolve_yasa`, `n_yasa_resolved`, `irr`, `stage_diff_indices`, `ma_diff_indices`, `yasa_resolved_indices`.
- **Undo & State Isolation:** Edit maps, `+MA` flags, `+MA` review state, and an **unbounded** in-memory undo stack are isolated per recording and scoring mode (with no separate redo stack). Clearing all edits resets manual edits and undo history while preserving imported `+MA` flags in consensus and resumed-manual sessions.
- **Keyboard Shortcuts & Auto-Advance:**

| Key | Action | Notes |
|---|---|---|
| `0` / `1` / `2` / `3` / `5` | Assign `W` / `N1` / `N2` / `N3` / `REM` | Applies to all selected epochs (`S4` is toolbar button-only, no keybinding) |
| `F` | Assign `ART` | Applies to all selected epochs |
| `G` | Toggle `+MA` | Clears iff all selected epochs have `+MA`, else sets all; never auto-advances |
| `X` | Unselect | Clears epoch multi-selection while keeping active epoch focused |
| `←` / `→` | Previous / Next Epoch | Supports key-repeat |
| `↑` / `↓` | Taller / Shorter Amplitude | Steps EEG half-scale (`±35..±200 µV`, default `±50 µV`; EOG floored at `±100 µV`) |
| `Backspace` / `Ctrl+Z` / `Cmd+Z` | Undo | Reverts last stage, `+MA`, or consensus accept action |
| `Esc` | Dismiss Overlay | Closes open modal/menu, clears caliper ruler, or exits fullscreen |

  When `Auto-Advance` is checked (default `True`) and a single epoch's stage is edited or accepted, focus advances to the next epoch (Manual), the next unresolved epoch with wraparound (Consensus), or the next unedited flagged epoch with wraparound (Auto). Multi-epoch batch edits clear the selection without advancing.

**Implementation Provenance:** Manual epoch grid sizing, saved-scoring discovery, YASA-resume sidecar reconciliation, `.onera.json` schema serialization, per-session unbounded undo isolation, and mode-aware `Auto-Advance` are implemented in-house (`onera_scorer/eeg_io.py`, `onera_scorer/scoring_pipeline.py`, `onera_scorer/session.py`).

### 2.8 Pre-Filtered Waveform Display, Caliper Tool, and Hypnogram Canvas

Display traces undergo one-time zero-phase Butterworth filtering on the backend, fixed clinical scaling for EEG (`±50 µV` default) and EOG (hard `±100 µV` floor), modality-specific percentile auto-scaling for auxiliary traces (EMG, ECG, Resp, Misc), and exact min-max envelope compression for high-rate EMG, paired with a measurement caliper and interactive hypnogram.

- **Zero-Phase Display Filtering & Amplitude Scaling:**
  Signals convert from Volts to $\mu\text{V}$ (except `resp` and `misc`, which remain median-centered in native units), undergo per-channel median sanitization for non-finite samples, and are filtered in `float64` via `scipy.signal.butter(..., output="sos")` + forward-backward `scipy.signal.sosfiltfilt` (when $> 30$ samples exist; cached in `float32`). Per Widmann et al. (2015), `butter(N, ..., btype="bandpass")` produces a $2N$-th order single-pass filter ($N$-th order per band edge), whereas `btype="highpass"` produces an $N$-th order single-pass filter; `sosfiltfilt` doubles the effective zero-phase roll-off order. **No notch filter** is applied in SleepScorer:

| Modality | `butter(N, btype)` Design | Effective Zero-Phase Order | Passband (Hz) | Default / Auto-Scale (`ylim`) & Headroom |
|---|---|---|---|---|
| **EEG** | `N=4, bandpass` (8th-order, 4th/edge) | **16th-order** (**8th-order/edge**, 48 dB/oct) | $[0.3,\; \min(35.0, f_N - 1.0)]$ ($f_N > 1.5$) | Fixed `±50 µV` default (`±35–±200 µV`; encoded headroom `>= 300 µV`) |
| **EOG** | `N=4, bandpass` (8th-order, 4th/edge) | **16th-order** (**8th-order/edge**, 48 dB/oct) | $[0.3,\; \min(35.0, f_N - 1.0)]$ ($f_N > 1.5$) | Fixed **`±100 µV` floor** (tracks `±150`/`±200 µV`; headroom `>= 300 µV`) |
| **EMG** | `N=4, bandpass` (8th-order, 4th/edge) | **16th-order** (**8th-order/edge**, 48 dB/oct) | $[10.0,\; \min(70.0, f_N - 1.0)]$ ($f_N > 12.0$) | `clip(P88 * 1.3, 15.0, 40.0)` µV |
| **ECG** | `N=4, bandpass` (or `highpass` if $f_N \le 1.5$) | **16th-order** bandpass (**8th/edge**) or **8th-order** HPF | $[0.5,\; \min(35.0, f_N - 1.0)]$ ($f_N > 1.5$), else $0.5\text{ Hz}$ HPF ($f_N > 0.6$) | `clip(P99 * 1.3, 100.0, 5000.0)` µV |
| **Resp** | `N=2, bandpass` (4th-order, 2nd/edge) | **8th-order** (**4th-order/edge**, 24 dB/oct) | $[0.1,\; \min(2.0, 0.45 f_N)]$ ($f_N > 2.2$) | `max(1e-9, P98 * 1.35)` native units (fallback `1.0`) |
| **Misc** | Unfiltered (median-centered) | — | Unfiltered | `max(1e-9, P99 * 1.3)` native units (fallback `1.0`) |

  Auxiliary modality auto-scales (`EMG`, `ECG`, `Resp`, `Misc`) are estimated on strided $|x|$ (`stride = 10` when $\ge 100$ samples exist). In the viewer, EEG defaults to `±50 µV` and a hard **`±100 µV` floor** applies to all EOG leads (identified by channel type or `EOG`/`LOC`/`ROC`/`E1`/`E2` naming), so fixed EEG half-scales (`±35`, `±50`, `±75`, `±100 µV`) scale cortical EEG while holding EOG at `±100 µV` (expanding to `±150`/`±200 µV` when selected).
- **Exact Min-Max Envelope Downsampling & Quantization:**
  - Waveforms are symmetrically quantized to 16-bit signed integers scaled to the encoding range (`±32767`).
  - Smooth channels (`eeg`, `eog`, `ecg`, `resp`, `misc`, or low-rate `emg`) transmit one epoch plus one boundary overlap sample, linearly resampled to **6,001 points/epoch** when sampling rates exceed `256 Hz` ($> 7{,}680$ samples/epoch).
  - High-rate EMG ($\ge 120\text{ Hz}$, i.e., $\ge 3{,}600$ samples/epoch) is compressed into **`1,800` non-overlapping temporal bins** (`3,600` interleaved `[min, max]` points/epoch) via exact blockwise minima and maxima (`np.minimum.reduceat` / `np.maximum.reduceat`).
- **Waveform Inspector & Precision Caliper:**
  - Displays `30 s` (default), `60 s`, or `90 s` windows in 1- or 2-column layouts with `5 s` (or `10 s`) sub-epoch gridlines, fixed EEG half-scales (`±35`, `±50` [default], `±75`, `±100`, `±150`, `±200 µV`; EOG floored at `±100 µV`), and default-ON **`±37.5 µV`** (75 µV peak-to-peak AASM N3 slow-wave criterion; Berry et al., 2020) dashed guides on non-EOG EEG rows whenever `ylim > 37.5 µV`.
  - The interactive caliper (`Ruler` toggle or `Alt + Left-Drag`, with a `3×` vector magnifier displaying raw samples plus zero and `±37.5 µV` guides) scans exact cached samples (or min/max envelopes) across the selected span to report duration $\Delta t$ (`s`), equivalent frequency $1/\Delta t$ (when $0.005 < \Delta t < 2.0\text{ s}$, i.e., `0.5–200 Hz`), exact Peak-to-Peak amplitude (`PTP` in µV when $\Delta t \ge 0.005\text{ s}$), and manual voltage delta $\Delta V$.
- **Hypnogram Display:**
  - Initial viewport spans **240 epochs (~2 hours)** (minimum zoom `10` epochs / `5 min`) with cursor-anchored zoom, `Box Select`, and adaptive wall-clock/elapsed ticks from `[30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400]` s.
  - When $> 250$ events exist, `lights` landmarks and rare markers ($\le 25$ occurrences) remain unbinned while dense repeated markers bin into `~200` epoch intervals (`max(1, n_epochs / 200)`), and vertical event lines thin non-landmarks across roughly `120` intervals while preserving all `lights`/awakening landmarks and rare events ($\le 10$ occurrences).
  - Each `ART` epoch visually inherits the vertical level of the most recent preceding scored non-`ART` epoch (falling back to the first scored epoch, else `W`), whereas `UNS` epochs sit on a separate unscored row and break the stage polyline.

**Implementation Provenance:** Zero-phase Butterworth filtering uses `scipy.signal.butter(..., output="sos")` and `scipy.signal.sosfiltfilt` (Virtanen et al., 2020) following AASM slow-wave amplitude criteria (Berry et al., 2020); the modality filter bank, EOG `±100 µV` floor, min-max EMG envelope compression, precision caliper, and high-event-binned hypnogram renderer are implemented in-house (`onera_scorer/eeg_io.py`, `onera_scorer/scoring_pipeline.py`, `onera_scorer/static/waveforms.js`, `onera_scorer/static/waveforms_render.js`).

### 2.9 Scoring Export Formats and Publication Hypnogram Figures

Completed scorings pass export path-safety validation before writing across six standard text and tabular formats alongside a session sidecar and publication-grade hypnogram figures; whole-night clinical sleep statistics (TST, SE, SOL, WASO) are computed downstream in Onera Pre-Awakening ([§3.2](#32-whole-night-sleep-macro-architecture-and-pre-awakening-stage-extraction)).

- **Stage Encoding Table:**

| Internal Canonical | AASM Label | R&K Label | 2-Col `.txt` Integer Code (`AASM` / `R&K`) |
|---|---|---|---|
| `W` | `W` | `W` | `0` / `0` |
| `N1` | `N1` | `S1` | `1` / `1` |
| `N2` | `N2` | `S2` | `2` / `2` |
| `N3` | `N3` | `S3` | `3` / `3` |
| `S4` | `N3` | `S4` | `3` / `4` |
| `REM` | `REM` | `REM` | `5` / `5` |
| `ART` | `ART` | `MT` | `8` / `8` |
| `UNS` | `?` | `?` | `0` / `0` |

- **6 Supported Text/Tabular Export Formats (UTF-8, `\n` line endings):**
  1. **BrainVision `.Markers` (`<stem>.Markers`):** Analyzer CSV (`Sampling rate: X Hz, SamplingInterval: Y ms`; columns `Type, Description, Position, Length, Channel`) with `Sleep Stage, Sleep stage <STAGE>[+MA], <pos_1idx>, <len>, All`. Optionally retains original non-stage events (commas converted to `;`).
  2. **BrainVision `.vmrk` (`<stem>.vmrk`):** Standard Version 1.0 INI (`DataFile=<committed_data_file>`, using the `.vhdr` `DataFile=` basename or actual non-`.vhdr` recording filename, `\1`-escaped commas, `Mk<N>=Sleep Stage,<STAGE>[+MA],<pos_1idx>,<len>,0`), preserving original events and `New Segment` clock timestamps.
  3. **2-Column Numeric `.txt` (`<stem>.txt`):** Headerless tab-separated `<stage_int>\t<0|1_for_MA>`. Writes `ART`/`MT` as `8` and `UNS` as `0` (with `.onera.json` restoring `UNS` vs `W` on reload).
  4. **BIDS Events (`<stem>_events.tsv`, default strips `_(eeg|ieeg|meg|psg)$`):** Tab-separated `onset`, `duration`, `trial_type`, `micro_arousal` (`0`/`1`), `confidence` (`n/a` when absent), `status`; optionally merges original events (`status = Event`, point events `duration = 0.0`). In R&K exports, `trial_type` and stage tokens inside `status` use R&K names (`S1`, `S2`, `S3`, `S4`, `MT`).
  5. **MNE Annotations (`<stem>_annotations.csv`):** Generated via `mne.Annotations(..., orig_time=orig_time_utc).to_data_frame()` (`onset`, `duration`, `description`) with `Sleep stage <STAGE>[+MA]`.
  6. **Rich Hypnogram Table (`<stem>_hypnogram.csv`):** 9-column per-epoch table: `Epoch` (1-based), `Time_Start`, `Time_End`, `Stage`, `Stage_Int`, `Has_MA`, `Confidence_Pct`, `Agreement_Pct`, `Status` (likewise formatting stage labels inside `Status` in AASM or R&K nomenclature).
- **Export Path Safety & Sidecar Persistence:**
  - Before writing to disk, export path checks verify destination writability, raw/recording folder overlap, original source/marker file collisions, and existing-file overwrites, offering one-click redirection to `<output_dir>/onera_exports`.
  - Disk saves write atomically and automatically persist `<target_dir>/.onera_sessions/<target_stem>.onera.json` (best-effort).
- **Publication Hypnogram Image Export:**
  - Thread-safe object-oriented Matplotlib renderer supporting **Current Theme PNG (300 DPI)** (`<stem>_hypnogram_<theme>.png`), **APA 7th PNG (300 DPI)** (`<stem>_hypnogram_APA7.png`), and **APA 7th Vector SVG** (`<stem>_hypnogram_APA7.svg` with `svg.fonttype="none"` preserving editable text).
  - Figures measure `9.0 in` wide (`3.45–3.94 in` tall depending on overlays) using sans-serif typography (`10.5 pt` base) and Okabe–Ito colorblind-safe accents (Okabe & Ito, 2008; APA, 2020). Axes support AASM (`N3..W`) or R&K (`S4..W`) stages, a dotted `ART` horizontal bridge, dual `Elapsed / HH:MM` ticks when recording start time is known, an optional `+MA` top rail, and optional event overlays (thinning dense labels with $> 40$ occurrences when $> 250$ total events exist to $\ge \max(\text{dur\_hr}/60,\; 0.03)\text{ h}$ while preserving all `lights`/awakening landmarks).

**Implementation Provenance:** Annotation serialization and figure rendering use MNE-Python (`mne.Annotations`; Gramfort et al., 2013), `pandas` (McKinney, 2010), and Matplotlib OO (Hunter, 2007) following AASM (Berry et al., 2020), R&K (1968), EEG-BIDS (Pernet et al., 2019), APA 7th (APA, 2020), and Okabe–Ito (2008) standards; stage mappers, the 6 text/CSV/TSV/INI serializers, `.onera.json` persistence, export safety guards, and hypnogram layout rendering are implemented in-house (`onera_scorer/eeg_io.py`, `onera_scorer/hypnogram_export.py`, `onera_common/path_safety.py`).

---

## 3. Onera Pre-Awakening: Whole-Night and Pre-Awakening EEG Analysis

**Onera Pre-Awakening** computes whole-night sleep macro-architecture and isolates user-defined time windows preceding serial or spontaneous awakenings. Segments undergo zero-phase FIR filtering, optional spherical spline interpolation, and four-criterion artifact rejection before extracting 10 spectral, micro-architectural, ocular, complexity, spatial, connectivity, and autonomic feature families across single recordings, within-subject conditions, and multi-participant cohorts.

### 3.1 Multi-Format Discovery, Pairing, Offset Alignment, and Wake Snapping

Heterogeneous sleep datasets are paired across nested BIDS or custom directories without manual renaming, aligning cropped `.Markers` timelines back to the raw recording clock and optionally snapping awakening triggers onto physiological Wake transitions.

- **Recursive Discovery & Deduplication:**
  - Scans `data_dir` across all 6 EEG formats using priority `.vhdr (0) > .edf (1) > .bdf (2) > .fif/.fif.gz (3) > .set (4) > .gdf (5)`, skipping hidden files/folders and standalone annotation sidecars (`-hypnogram.edf`, `_hypnogram.edf`, `-annot.fif`, `_annot.fif`, `-annot.fif.gz`, `_annot.fif.gz`).
  - Scans `markers_dir` (defaulting to `data_dir` if left blank) across 7 external scoring formats with deduplication priority:
    `1. .Markers (0) > 2. BIDS _events.tsv (1) > 3. MNE .csv (2) > 4. Rich _hypnogram.csv (3) > 5. .txt (4) > 6. .vmrk (5) > 7. .onera.json (6)`
  - Suppresses `.onera_sessions/<stem>.onera.json` sidecars whenever a primary scoring file shares the same stem in the parent folder, and suppresses raw companion `.vmrk` or `*_events.tsv` files already claimed by a primary scoring file. When `markers_dir == data_dir` or zero external marker files are found, unclaimed raw recordings expose embedded annotations (`marker_format = "embedded"`).
- **6-Tier Marker-to-Raw Pairing Cascade:**
  Strips scoring suffixes (`_events`, `_annotations`, `_hypnogram`, `_scored`, `_scoring`, `_stages`) and BIDS modality tags (`_eeg`, `_ieeg`, `_meg`, `_psg`; Pernet et al., 2019) to form normalized stems, pairing each marker file to a raw recording in strict order:
  1. Exact `(relative_subdir, raw_stem)` match.
  2. Exact `(relative_subdir, normalized_stem)` match.
  3. Global exact `raw_stem` match (preferring matching immediate parent folder name).
  4. Global `normalized_stem` match (preferring matching `relative_subdir`, then parent folder).
  5. Separator-delimited prefix match (`_`, `-`, `.`, space) in either direction (prioritizing matching `relative_subdir`, then longest shorter normalized stem, then parent folder, then natural sorting).
  6. Legacy two-token `_` prefix match (`Participant_Condition_*`).
- **Fast Label Discovery & Sampling Rate Precedence:**
  - Scans non-stage event labels in strict order—primary markers $\to$ companion `.vmrk`/`_events.tsv` $\to$ embedded raw annotations—without loading signal arrays. Companion `*_events.tsv` scans skip further fallback once labels are found, and `.vhdr` files are skipped in the embedded scan so non-`.vhdr` recordings with companion events are never double-counted.
  - Sampling rate resolves in Single mode via marker header $\to$ raw EEG header $\to$ `500.0 Hz`, and in Batch Study via per-recording override $\to$ marker header $\to$ raw EEG header $\to$ global study default $\to$ `500.0 Hz`.
- **Cropped-`.Markers` Offset Alignment:**
  - When a `.Markers` file is paired with an uncropped companion `.vmrk`, Onera matches shared non-stage anchor descriptions (lowercased, stripping whitespace/`_`/`-`) to compute the non-negative temporal shift $\Delta t_{\text{raw}} \ge 0$ (`s`):
    1. *Unique shared anchors:* Takes the median of $t_{\text{vmrk}} - t_{\text{markers}}$ across labels appearing exactly once in both files, allowing $-0.05\text{ s}$ rounding jitter and clamping $\ge 0.0\text{ s}$.
    2. *Repeated-marker consensus fallback:* Quantizes candidate shifts ($t_v - t_m \ge -0.05\text{ s}$, up to 50 occurrences per label) into `50 ms` buckets, selects the shift maximizing matched markers within $\pm 0.25\text{ s}$ (ties favor smaller shift), and returns $\max(0.0, \text{median}(\text{matched deltas}))$.
  - *EOF Guard:* If applying $\Delta t_{\text{raw}}$ pushes the final awakening past `recording_end + 1.0 s`, $\Delta t_{\text{raw}}$ resets to `0.0 s`.
- **Target Window & Wake-Snapping Parameters:**

| Parameter | Default | Allowed Range | Notes |
|---|---|---|---|
| `awake_marker` | `"Start_DreamReport"` | User-selectable label | Experimental awakening anchor marker |
| `window_min` | `10.0 min` | `0.5–180.0 min` | Pre-awakening analysis window preceding each anchor |
| `fs` (marker rate) | Auto-detected (fallback `500.0 Hz`) | UI `50–10,000 Hz` (`>= 1.0 Hz`) | Precedence: override $\to$ marker header $\to$ raw header $\to$ global $\to$ `500 Hz` |
| `snap_to_wake` | `False` | `True` / `False` | Optionally shifts awakening markers to nearest Wake-bout onset |
| `snap_wake_tol_sec` | `60.0 s` | UI `10–300 s` (clamped `5–600 s`) | Ties break to earlier onset ($\le 0$ offset); logs `Original_Position`, `Wake_Snap_Sec` (`0.1 s`), `Wake_Snapped` |

**Implementation Provenance:** Header/annotation reading uses MNE-Python (`preload=False`; Gramfort et al., 2013) and EEG-BIDS conventions (Pernet et al., 2019); priority-deduplicated discovery, the 6-tier pairing cascade, cropped-`.Markers` offset alignment + EOF guard, and Wake-onset snapping are implemented in-house (`onera_preawakening/io_markers.py`, `onera_preawakening/dsp_core.py`, `onera_preawakening/study_runner.py`).

### 3.2 Whole-Night Sleep Macro-Architecture and Pre-Awakening Stage Extraction

Whole-night sleep macro-architecture is summarized on a uniform 30-second grid via YASA, while pre-awakening stage sequences and experimental events are extracted with explicit protection against post-awakening arousal contamination.

- **Whole-Night Hypnogram & YASA Sleep Statistics:**
  - Reconstructs a uniform 30-second grid from the first to last stage position, filling any gaps with `"UNS"` (rejecting corrupt outlier positions beyond $\max(4 \times N_{\text{raw}}, 5000)$ epochs).
  - Shifts wall-clock start (`New Segment` or `meas_date`) by `offset_hours + raw_offset_sec / 3600` so 24-hour clock labels align with $t = 0$ on the hypnogram.
  - Computes clinical sleep macro-statistics via `yasa.Hypnogram(stages_list).sleep_statistics()` (Vallat & Walker, 2021; Iber et al., 2007; Silber et al., 2007; rounded to `2` decimals in exported tables; durations in **minutes**, efficiencies in **%**):

| Metric | Definition / Formula in `yasa.Hypnogram.sleep_statistics()` |
|---|---|
| `TIB` | Time in Bed: $N_{\text{ep}} / 2.0$ (`min`) |
| `SPT` | Sleep Period Time: duration from first sleep epoch (`N1`/`N2`/`N3`/`REM`) to last sleep epoch (`min`) |
| `WASO` | Wake After Sleep Onset: `W` duration strictly within `[first_sleep, last_sleep]` (`min`) |
| `TST` | Total Sleep Time: sum of `N1 + N2 + N3 + REM` within `SPT` (`min`; excludes `ART` and `UNS`) |
| `SE` | Sleep Efficiency: $100 \times \text{TST} / \text{TIB}$ (`%`) |
| `SME` | Sleep Maintenance Efficiency: $100 \times \text{TST} / \text{SPT}$ (`%`) |
| `SFI` | Sleep Fragmentation Index: transitions from any sleep stage to `W` divided by $(\text{TST} / 60)$ (`transitions/hour`) |
| `SOL` | Sleep Onset Latency: latency from recording start to first sleep epoch (`min`) |
| `SOL_5min` | Persistent Sleep Latency: latency to first contiguous run of $\ge 5\text{ min}$ ($\ge 10$ epochs) of sleep (`min`) |
| `Lat_REM` | Latency from recording start to first `REM` epoch (`min`; AASM sleep-onset-relative REM latency equals `Lat_REM - SOL`) |
| `WAKE`, `N1`..`REM` | Total recording duration spent in each stage (`min`; `ART`/`UNS` included only when non-zero) |
| `%N1`, `%N2`, `%N3`, `%REM` | Stage percentage of `TST`: $100 \times \text{Stage}_{\min} / \text{TST}$ (`%`) |

- **Pre-Awakening Stage & Event Extraction:**
  - Over the pre-awakening window `window_min` (default `10.0 min`, floor `0.5 min`), strips `"Sleep stage"` prefixes and `"+MA"` flags before normalizing via the canonical sleep stage map (`S1->N1`, `S2->N2`, `S3/S4->N3`, `R->REM`, `MT/MOVEMENT->ART`, `?->UNS`; unrecognized tokens default to `"UNS"`).
  - Selects 30 s epochs whose 15-second midpoint lies in $(p_{\text{start}}, p_{\text{awake}}]$ (falling back to start positions $[p_{\text{start}}, p_{\text{awake}})$ if empty).
  - **Post-Awakening Contamination Guard:** When $> 1$ window epoch exists and the final epoch strictly straddles $p_{\text{awake}}$ ($p_{\text{last}} < p_{\text{awake}} < p_{\text{last}} + 30 f_s$) while scored `W`, `ART`, or `UNS`, that trailing epoch is dropped so post-awakening arousal or report movement does not mask the true pre-awakening sleep stage (`Last Stage at Awakening`).
  - Compresses consecutive identical stages (retaining up to the final 4 transitions), computes tie-joined `Dominant Stage` (`" / "`) across `{W, N1, N2, N3, REM}` (excluding `ART`/`UNS`, emitting `"None"` if absent), and extracts the most recent selected experimental event inside $(\max(p_{\text{prev\_awake}},\; p_{\text{awake}} - \max(W,\; 15\text{ min})),\; p_{\text{awake}}]$ for `Event Type` and `Event Latency (MM:SS)`.

**Implementation Provenance:** Macro-architectural metrics use `yasa.Hypnogram.sleep_statistics()` (Vallat & Walker, 2021) implementing AASM standards (Iber et al., 2007; Silber et al., 2007); uniform 30 s grid reconstruction, wall-clock alignment, midpoint pre-awakening selection, post-awakening contamination guarding, and event latency extraction are implemented in-house (`onera_preawakening/io_markers.py`, `onera_preawakening/core.py`).

### 3.3 Buffer-Padded Signal Pre-Processing and Spherical Spline Interpolation

Each pre-awakening segment is read with symmetric 20-second edge buffers to prevent filter-edge ringing, processed with a single composite zero-phase linear-phase FIR filter, and optionally repaired via 3D spherical spline interpolation (Perrin et al., 1989).

- **Buffer Padding & Memory-Bounded Caching:**
  - Extends each window $[t_{\text{start}}, t_{\text{end}}]$ by **`pad_sec = 20.0 s`** on both ends ($[\max(0, t_{\text{start}} - 20),\; \min(t_{\max}, t_{\text{end}} + 20)]$) and reads once into a 1-entry `float32` raw cache fingerprinted against both the resolved EEG file and companion `.eeg`/`.fdt` files; buffers exceeding **`1.5 GiB`** bypass raw caching and stream directly, while preprocessed segments are retained in bounded LRU pools (`1 GiB` single-recording, `1.5 GiB` study).
- **Channel Exclusion, Montage & Re-Referencing Policy:**
  - Drops `bad_channels`; classifies remaining leads via the 7-tier PSG classifier ([§1.3](#13-physiological-channel-classification-and-stage-normalization)); attaches MNE's `standard_1020` montage (`match_case=False`, `on_missing="ignore"`).
  - **Reference Selection Behavior:** Before any recording is loaded, `ref_channels` initializes empty (`[]`). Upon loading a recording in Single mode, Onera automatically populates `ref_channels` with up to two available canonical mastoid/earlobe channels in priority order `("M1", "M2", "A1", "A2", "TP9", "TP10")` (remaining `[]` when none exist, e.g., bipolar montages). Users may edit or clear this selection prior to preprocessing; in Single mode, an explicit `[]` retains the recording's native reference without fallback. In Batch Study mode, when a user-configured **non-empty** reference list has zero channels present in a specific recording, Onera falls back to up to two available canonical mastoid leads, whereas an intentionally empty `[]` preserves native referencing across the cohort.
  - Subtracts the finite reference mean in `float64` from both `eeg` channels and reference channels, leaving `eog`, `emg`, `ecg`, `resp`, and `misc` untouched.
- **Pre-Processing Parameters:**

| Parameter | Default | Allowed Range | Notes |
|---|---|---|---|
| `pad_sec` | `20.0 s` | Fixed bilateral buffer | Absorbs low-frequency FIR edge transients before cropping |
| `ref_channels` | Up to 2 mastoids on load | Any non-bad, non-interp channel or `[]` | `[]` preserves native recording reference (no automatic CAR) |
| `l_freq` | `0.3 Hz` | `0–50 Hz` (`0` disables HPF) | Linear-phase `firwin` high-pass cutoff for EEG & EOG |
| `h_freq` | `45.0 Hz` | `1–500 Hz` (`<= 0` resets to `45.0 Hz`) | Linear-phase `firwin` low-pass cutoff for EEG & EOG |
| `notch_freq` | `50.0 Hz` | `0–200 Hz` (`0` disables notch) | Applies harmonic band-stop notches at $k \cdot f_{\text{notch}}$ |
| `emg_bandpass` | `10.0–90.0 Hz` | `[10.0, min(90.0, f_N - 1.0)] Hz` | Applied when upper bound $> 15.0\text{ Hz}$, plus harmonic notches |
| `interp_channels` | `[]` | Subset of kept EEG leads | Requires EEG type, `standard_1020` coords, and $\ge 3$ good localized EEG leads |

- **Composite Zero-Phase FIR Filtering:**
  - Non-finite (`NaN`/`Inf`) samples are temporarily imputed with the channel's finite median prior to FFT convolution so `NaN`s cannot smear across epochs, while the original non-finite sample mask is preserved for downstream artifact rejection.
  - Designs **one odd-length linear-phase `firwin` composite kernel** per channel group via `mne.filter.create_filter` (Widmann et al., 2015; Gramfort et al., 2013) and `scipy.signal.oaconvolve` (Virtanen et al., 2020):
    - **EEG & EOG:** Bandpass $[l_{\text{freq}},\; h_{\text{freq}}]$ (MNE `"auto"` transition bandwidths) convolved with edge-valid harmonic powerline notches at $k \cdot f_{\text{notch}}$ satisfying $(f + f/400 + 1.0 < f_N) \land (f - f/400 - 1.0 > 0)$, using `notch_widths = f / 200.0`, `trans_bandwidth = 1.0 Hz`, and `l_trans_bandwidth = h_trans_bandwidth = 0.5 Hz`.
    - **EMG:** Bandpass $[10.0,\; \min(90.0,\; f_N - 1.0)]\text{ Hz}$ convolved with edge-valid harmonic notches.
    - **ECG / Resp / Misc:** Unfiltered in this step (processed later by dedicated physiological filters in [§3.13](#313-multimodal-autonomic-physiology-ecg-hrv-chin-emg-and-respiration)).
  - Applies symmetric reflect padding (`pad = len(kernel) - 1`) in `float64` via `oaconvolve` (multithreaded when $\ge 4$ channels), falling back to MNE `filter_data`/`notch_filter` if the segment is shorter than the filter kernel.
- **Post-Filter Cropping, Spherical Spline Interpolation & Validation PSD:**
  - Crops the `20 s` buffers into an `mne.io.RawArray` in Volts. Requested `interp_channels` are repaired via `seg_raw.interpolate_bads(reset_bads=True, mode="accurate")` (Perrin et al., 1989) **only** if classified `eeg`, possessing finite non-zero `standard_1020` coordinates, and $\ge 3$ good localized EEG leads remain (otherwise dropped cleanly); repaired channels clear their non-finite sample flags.
  - Optionally computes Awakening #1's post-rereference vs. post-filter EEG PSD (`0–60 Hz`, `nperseg = min(2048, T)`, `noverlap = 0`, dB re $1\text{ }\mu\text{V}^2/\text{Hz}$).

**Implementation Provenance:** FIR kernel design and spherical spline interpolation use MNE-Python (`mne.filter.create_filter`, `set_montage("standard_1020")`, `interpolate_bads`; Gramfort et al., 2013; Widmann et al., 2015; Perrin et al., 1989) and SciPy `oaconvolve` (Virtanen et al., 2020); `±20 s` buffer reading, bounded RAM caching, EEG+ref re-referencing, non-finite masking, composite kernel fusion, and interpolation eligibility guards are implemented in-house (`onera_preawakening/dsp_core.py`, `onera_preawakening/session.py`).

### 3.4 Decoupled Four-Criterion Artifact Rejection

Epoch metric and PSD extraction is decoupled from four-criterion threshold evaluation so researchers can adjust artifact gates interactively without recomputing FFTs.

- **Stage 1 — Non-Overlapping Epoch Extraction:**
  - Slices the preprocessed awakening into contiguous non-overlapping epochs of duration `ep_dur` (default `4.0 s`; UI `2–30 s`), dropping any trailing partial epoch ($\lfloor T_{\text{samples}} / \operatorname{round}(\text{ep\_dur} \cdot f_s) \rfloor$).
  - **Tibial / Leg EMG Exclusion:** EMG channels containing `"TIB"` or `"LEG"` are excluded from artifact screening so periodic limb movements do not discard clean scalp EEG epochs.
  - Propagates the pre-filter non-finite mask by setting epoch peak-to-peak and voltage-step metrics to `NaN` for any epoch containing a non-finite sample on that channel.
  - In Single mode, per-epoch Welch PSDs are computed once across all epochs ($\mu\text{V}^2/\text{Hz}$) and cached; in Batch Study mode, Welch PSDs are computed directly on clean epochs.
- **Stage 2 — Vectorized 4-Criterion Exclusive Rejection:**
  Each criterion has an independent enable/disable toggle (`flat_enabled`, `ptp_enabled`, `step_enabled`, `emg_enabled`; all default `True`), with disabled checks skipped and logged in an audit trail. Enabled checks evaluate across all `(n_ep, n_ch)` arrays in **strict exclusive priority order**. Non-finite (`NaN`/`Inf`) EEG and EMG samples are **always rejected unconditionally**—assigned to Priority 2 (`Max Amp / PTP`) for EEG and Priority 4 (`EMG`) when EMG channels exist—even if amplitude thresholds are disabled:

| Priority | Criterion (Toggle) | Rejection Condition (If ANY Channel Satisfies) | Default | Allowed Range |
|---|---|---|---|---|
| 1 | **Min Amplitude / Flatline** (`flat_enabled`) | $\text{PTP}_{\text{EEG}} < V_{\text{flat}}$ (finite samples) | `0.5 µV` | `0.1–2.0 µV` |
| 2 | **Max Amplitude / PTP** (`ptp_enabled`) | Non-finite EEG (*unconditional*) **or** $\text{PTP}_{\text{EEG}} > V_{\text{ptp}}$ *(when enabled)* | `400 µV` | `100–1000 µV` |
| 3 | **Voltage Step** (`step_enabled`) | $\max_t \lvert x[t+1] - x[t] \rvert > S_{\max} \cdot \frac{1000}{f_s}$ (finite samples) | `50 µV/ms` | `10–100 µV/ms` |
| 4 | **EMG Activity** (`emg_enabled`) | Non-finite EMG (*unconditional* when EMG present) **or** $\text{PTP}_{\text{EMG}} > V_{\text{emg}}$ *(when enabled)* | `100 µV` | `20–300 µV` |

  - Exclusive drop counts and per-criterion channel counts reconcile cleanly with total rejected epochs, while non-exclusive per-channel failure counts rank noisy leads across all active criteria.
  - Clean indices slice directly into cached epoch PSDs (shape `(n_clean, n_eeg, n_freqs)` in $\mu\text{V}^2/\text{Hz}$) with zero recomputed FFTs, recording rejected relative-minute intervals `[(i*ep_dur)/60 - total_dur_min, ((i+1)*ep_dur)/60 - total_dur_min]`.

**Implementation Provenance:** Channel selection uses MNE `pick_types` (Gramfort et al., 2013) and NumPy array reductions (Harris et al., 2020); tibial EMG exclusion, non-finite sample propagation, toggleable priority-ordered 4-criterion masking, disabled-criterion auditing, and cached clean-PSD slicing are implemented in-house (`onera_preawakening/dsp_core.py`, `onera_preawakening/awakening_pipeline.py`).

### 3.5 Welch Power Spectral Density (PSD) and Bandpower Integration

Artifact-free EEG epochs are transformed into power spectral density estimates via Welch's averaged periodogram (Welch, 1967) and integrated across canonical sleep or standard EEG frequency bands using composite Simpson's rule.

- **Welch PSD Estimation:**
  - Estimator: `scipy.signal.welch` (Virtanen et al., 2020) with Hamming window (`window="hamming"`), density scaling (`scaling="density"`), multithreaded across up to `min(os.cpu_count() or 4, 8)` workers when $\ge 4$ items are queued.
  - Window length: `nperseg = min(round(4.0 * sfreq), ep_samps)` (`0.25 Hz` frequency resolution whenever `ep_dur >= 4.0 s`); overlap `int(0.50 * nperseg)` when `nperseg < ep_samps` else `0`.
  - Frequency span: $[0.5,\; \min(45.0,\; h_{\text{freq}})]\text{ Hz}$ (default `0.5–45.0 Hz`); units converted from $\text{V}^2/\text{Hz}$ to **$\mu\text{V}^2/\text{Hz}$** ($\times 10^{12}$).
- **Epoch Aggregation & Bandpower Integration:**
  - Clean epoch PSDs contain no non-finite values ([§3.4](#34-decoupled-four-criterion-artifact-rejection)) and are aggregated per channel across clean epochs using either the arithmetic mean (`"Mean across epochs"`, default) or the median (`"Median across epochs"`).
  - Integrated via composite Simpson's rule (`yasa.bandpower_from_psd`; Vallat & Walker, 2021), retaining only bands spanning $\ge 2$ inclusive PSD frequency bins, clipped to `h_freq`:

| Band Preset | Bands & Frequency Bounds (Hz) |
|---|---|
| **Clinical Sleep** *(default)* | `SWA` ($0.5\text{–}4.0$), `Theta` ($4.0\text{–}8.0$), `Alpha` ($8.0\text{–}12.0$), `Slow spindles` ($11.0\text{–}13.0$), `Fast spindles` ($13.0\text{–}15.0$), `Beta` ($15.0\text{–}25.0$) |
| **Standard EEG** | `Delta` ($1.0\text{–}4.0$), `Theta` ($4.0\text{–}8.0$), `Alpha` ($8.0\text{–}12.0$), `Beta` ($12.0\text{–}30.0$), `Gamma` ($30.0\text{–}45.0$) |

- **Absolute vs. Relative Power & Overlap Note:**
  - **Absolute ($\mu\text{V}^2$, default):** Direct Simpson integral within each band.
  - **Relative (`%`):** Divides each band's integral by `TotalAbsPow` (integral across `[min_band_lo, max_band_hi]` of the active preset) and multiplies by `100.0`. Because *Clinical Sleep* includes overlapping *Alpha* ($8\text{–}12\text{ Hz}$) and *Slow spindles* ($11\text{–}13\text{ Hz}$), relative percentages summed across all six Clinical Sleep bands can exceed $100\%$.
- **PSD Curve Summary & Regional Rows:**
  - Channel PSDs convert to decibels re $1\text{ }\mu\text{V}^2/\text{Hz}$ via $10 \log_{10}(\max(P, 10^{-12}))$ and report channel mean $\pm$ population SD (`ddof=0`).
  - Batch Study bandpower tables append arithmetic `Regional Mean` rows (`Frontal`, `Central`, `Parietal`, `Occipital`, `Temporal`, `Other`, plus `Global Mean`) using standard 10-20 site prefixes.

**Implementation Provenance:** Welch spectral estimation uses `scipy.signal.welch` (Welch, 1967; Virtanen et al., 2020) and Simpson integration uses `yasa.bandpower_from_psd` (Vallat & Walker, 2021); multithreaded Welch batching, memoized clean-PSD aggregation, $\ge 2$-bin band guarding, 10-20 regional summaries, and curve/table formatters are implemented in-house (`onera_preawakening/dsp_core.py`, `onera_preawakening/core.py`).

### 3.6 Aperiodic (1/f) and Periodic Gaussian Decomposition

Broadband $1/f$-like aperiodic background activity and narrowband periodic oscillatory peaks are separated parametrically so spectral slope and oscillatory power can be evaluated independently without conflating broadband shifts with bandpower changes. Implemented directly in NumPy and SciPy with **zero `specparam`/`fooof` or `yasa.irasa` dependency**, the fitter adopts the additive log-power power-law plus Gaussian peak model of Donoghue et al. (2020) in **fixed (no-knee) mode** so fitting behavior remains deterministic and self-contained; knee-mode spectra with low-frequency bends are out of scope in `v1.0.0`.

- **Parametric Model:**
  $$\log_{10} P(f) = b - \chi \log_{10}(f) + \sum_{k=1}^{K} a_k \exp\!\left(-\frac{(f - c_k)^2}{2\sigma_k^2}\right)$$
  where $\chi$ (`Exponent`) is **positive** for decaying $1/f^\chi$ spectra, $b$ (`Offset`) is the $\log_{10}(\mu\text{V}^2/\text{Hz})$ intercept at $1\text{ Hz}$, $a_k$ is peak height in $\log_{10}$ units (`power_db = 10 * a_k`), and FWHM bandwidth is $\text{bw\_hz} = 2.3548\,\sigma_k$ ($2\sqrt{2\ln 2}\,\sigma_k$).
- **Model Parameters, Bounds & Guards:**

| Parameter | Default | Allowed Range / Guard | Notes |
|---|---|---|---|
| `fmin` | `1.0 Hz` | `0.5–20 Hz` (floor `>= 0.5 Hz`) | Lower bound of fitting frequency range |
| `fmax` | `40.0 Hz` | `10–45 Hz` (clamped `>= fmin + 4.0 Hz`, $\le f_{\max\_\text{PSD}}$) | Default `40.0 Hz` sits below 50/60 Hz mains frequencies (no explicit notch gap carved out) |
| `max_n_peaks` | `6` | Fixed (`<= 6` Gaussians) | Maximum oscillatory peaks extracted per spectrum |
| `min_peak_height` | `0.12` $\log_{10}$ (`1.2 dB`) | Fixed (retained if $a_k \ge 0.75 \times 0.12 = 0.09$) | Initial MAD floor $\max(0.12,\; 1.5 \times 1.4826 \cdot \text{MAD})$ |
| `bw_limits` (FWHM) | `(0.5, 6.0) Hz` | $\sigma_k \in [\max(0.15, 0.5/2.3548),\; 6.0/2.3548]$ | Bounds Gaussian peak width during optimization |
| Exponent ($\chi$) bounds | Unconstrained seed $\to$ `[-2.0, 8.0]` | Joint bounded `least_squares` | Requires $\ge 6$ finite positive bins; power floored at `1e-12` $\mu\text{V}^2/\text{Hz}$ |

- **4-Stage Optimization Pipeline:**
  1. *Robust Initial Baseline:* OLS seed (`np.polyfit`) refined via `scipy.optimize.least_squares(..., loss="soft_l1", f_scale=0.1)` to resist oscillatory peaks.
  2. *Iterative MAD Peak Extraction:* On the flattened residual `y - ap0`, repeatedly finds peaks exceeding $\max(0.12,\; 1.5 \times 1.4826 \cdot \text{MAD})$ via `scipy.signal.find_peaks`, estimates FWHM at half-maximum, clips $\sigma_k$, and peels each Gaussian (up to 6 peaks).
  3. *Multi-Gaussian Fit & Pruning:* Bounded `least_squares` (`max_nfev=300`) refines peak parameters over $c_k \in [c_0 \pm 2.0\text{ Hz}]$, $a_k \in [0.01, \max(2.5 a_0, 1.5)]$, and $\sigma_k$. Peaks are pruned if $a_k < 0.09$ (`0.9 dB`) or if their optimized center lies within `edge_margin = max(1e-3, min(0.5 * df_step, 0.25))` Hz of `[f_lo, f_hi]`.
  4. *OLS Refit & Joint Refinement:* Performs a peak-subtracted OLS refit (`np.linalg.lstsq`). When $\ge 1$ peak survives, runs iterative joint bounded `least_squares` (`max_nfev=200`, $\chi \in [-2.0, 8.0]$) with final pruning at `0.09` $\log_{10}$ units, dropping any boundary-sliding or sub-threshold Gaussian and refitting the aperiodic baseline and remaining peaks.
- **Goodness-of-Fit & Channel-Average Convention:**
  - Reports $R^2 = \operatorname{clip}(1 - \text{SS}_{\text{res}} / \max(\text{SS}_{\text{tot}}, 10^{-12}),\; 0,\; 1)$ and $\text{MAE} = \operatorname{mean}(|y - y_{\text{fit}}|)$ in $\log_{10}$ space, plus parametric `periodic_db = 10 * g_total`.
  - The channel-mean overlay curve uses the **geometric mean** across channels ($10^{\operatorname{mean}(\log_{10} P_c)}$) to match the dB PSD summary without Jensen's inequality offset.

**Implementation Provenance:** Formulated conceptually on the fixed-mode neural spectral model of Donoghue et al. (2020) and solved via `scipy.optimize.least_squares`, `scipy.signal.find_peaks` (Virtanen et al., 2020), and `numpy` linear algebra (Harris et al., 2020); the 4-stage robust baseline, MAD peak peeling, and joint refinement fitter are implemented entirely in-house without `specparam`/`fooof` or `yasa.irasa` (`onera_preawakening/spectral_features.py`).

### 3.7 Pre-Awakening Time-Course Trajectories and Arousal Ratios

Temporal dynamics approaching awakening are resolved by partitioning each pre-awakening segment into uniform bins anchored flush at awakening ($t = 0.0\text{ min}$) and tracking bandpower alongside fixed arousal/depth ratios.

- **Backward-Anchored Binning:**
  - Bin width `bin_sec`: default `60 s` (UI choices `30`, `60`, `120 s`; backend clamp `[15.0, 300.0] s`; window duration floor `0.25 min`).
  - Anchors bin edges backward from awakening ($t = 0.0\text{ min}$) across $[-\text{total\_dur\_min},\; 0.0]$ so the final bin always terminates cleanly at $t = 0.0$ (any partial remainder sits at the earliest edge $-\text{total\_dur\_min}$, while negligible leading residuals $< \min(1/60,\; 0.5\,\Delta t_{\text{bin}})$ min from 1-sample/float remainders are absorbed into the first full bin to avoid zero-width boundary bins).
  - Clean epochs are assigned by epoch midpoint, with an interval-overlap fallback when epoch duration exceeds the bin width. Empty bins emit `None` (no temporal smoothing or interpolation across gaps).
- **Bandpower & Fixed Arousal/Depth Ratios:**
  - Averages selected bands arithmetically across user-selected EEG channels (`%` or $\mu\text{V}^2$ using `mean` or `median` epoch aggregation).
  - **Arousal & Depth Ratios:** Always computed from **absolute power ($\mu\text{V}^2$, `relative=False`)** averaged across selected channels over fixed bands clipped to $f_{\max}$:
    $$\text{SWA/Beta} = \frac{\overline{P}_{0.5\text{–}4\text{ Hz}}}{\overline{P}_{15\text{–}25\text{ Hz}}}, \qquad \text{Alpha/Theta} = \frac{\overline{P}_{8\text{–}12\text{ Hz}}}{\overline{P}_{4\text{–}8\text{ Hz}}}$$
    (rounded to `3` decimals; `None` if denominator $\le 10^{-12}\text{ }\mu\text{V}^2$).

**Implementation Provenance:** Bandpower integration uses `yasa.bandpower_from_psd` (Vallat & Walker, 2021) and NumPy array reductions (Harris et al., 2020); backward-anchored edge construction, overlap fallback, and arousal/depth ratio computation are implemented in-house (`onera_preawakening/core.py`, `onera_preawakening/spectral_features.py`).

### 3.8 Sleep Micro-Architecture: Spindles, Slow Oscillations, Coupling, and Micro-Arousals

Discrete sleep spindles, slow oscillations (SOs), and cortical micro-arousals (`+MA`) are detected across artifact-free segments, and event-locked SO–spindle phase-amplitude coupling (Canolty et al., 2006) is quantified with circular statistics.

- **Clean-Sample Masking & Stage-Scope Policy:**
  - Builds a sample-level binary mask marking clean QC epochs (`1`) versus rejected epochs and unscreened trailing samples (`0`), requiring $> 0.05\text{ min}$ (`> 3.0 s`) of clean EEG and scaling Volts to $\mu\text{V}$ ($\times 10^6$).
  - **Artifact-Gated (Not Stage-Gated) Detection Scope:** Both `yasa.spindles_detect` and `yasa.sw_detect` run across **all artifact-free epochs** within the pre-awakening window (`include=(1,)` on the clean-epoch mask) **regardless of scored sleep stage** (unlike REM detection in [§3.9](#39-rem-density-and-phasic-tonic-rem-analysis), which defaults to `rem_only=True`). Window-level detection is intentionally artifact-gated rather than NREM-stage-gated so transitional pre-awakening segments remain inspectable without discarding mixed-stage windows; stage-specific NREM isolation in cohort analyses is controlled via `stage_filter` ([§3.17](#317-participant-first-group-analysis-and-anti-pseudoreplication)).

| Parameter / Detector | Default | Allowed Range / Bounds | Notes |
|---|---|---|---|
| Spindle band (`freq_sp`) | `12–15 Hz` (Standard) | `12–15 Hz` or `11–16 Hz` (Broad) | `yasa.spindles_detect` (`freq_broad=(1, 30) Hz`, `duration=(0.5, 2.0) s`, `min_distance=500 ms`, `thresh={"rel_pow": 0.20, "corr": 0.65, "rms": 1.5}`) |
| Slow oscillations (`freq_sw`) | `0.3–1.5 Hz` | Fixed YASA defaults | `yasa.sw_detect` (`dur_neg=(0.3, 1.5) s`, `dur_pos=(0.1, 1.0) s`, `amp_neg=(40, 200) µV`, `amp_pos=(10, 150) µV`, `amp_ptp=(75, 350) µV`) |
| Coupling interval padding | `±0.25 s` around SO `[Start, End]` | Fixed | Spindles whose sigma-envelope peak falls inside padded SO bounds are classified as coupled |
| Minimum coupled events | $n \ge 2$ per channel / pooled | $n = 1$ yields `None` for MVL & $p$ | Avoids trivial single-event $\text{MVL} = 1.0$ while retaining preferred phase angle |

  - **Spindles** (Lacourse et al., 2019; Vallat & Walker, 2021) report count, density (`/min` of clean EEG), mean duration (`s`), amplitude ($\mu\text{V}$), and frequency (`Hz`).
  - **Slow Oscillations** (Massimini et al., 2004; Carrier et al., 2011; Vallat & Walker, 2021) report count, density (`/min`), mean PTP ($\mu\text{V}$), frequency (`Hz`), and slope ($\mu\text{V/s}$).
- **SO–Spindle Phase-Amplitude Coupling:**
  - Implemented directly in Onera (does **not** invoke `yasa.sw_detect(coupling=True)`). Primary bandpass filtering uses MNE zero-phase FIR (`mne.filter.filter_data(..., method="fir")`) over $0.3\text{–}\min(1.5,\; f_N - 0.5)\text{ Hz}$ (`0.2 Hz` transition) for SOs and $[\max(1.0, sp_{\min}),\; \min(sp_{\max}, f_N - 1.6)]\text{ Hz}$ (`1.5 Hz` transition) for sigma activity. If FIR filtering fails (e.g., short segments), both fall back to `scipy.signal.butter(N=4, ..., btype="bandpass", output="sos")` (single-pass 8th-order bandpass / 4th-order per edge) applied via `scipy.signal.sosfiltfilt`, yielding an **effective zero-phase 16th-order bandpass filter (8th-order roll-off per edge)** (Widmann et al., 2015; sigma fallback upper bound `min(sp_fmax, f_N - 0.5)`).
  - Instantaneous SO phase $\phi(t) \in [-\pi, \pi]$ and the sigma amplitude envelope are computed via `scipy.signal.hilbert` padded to `scipy.fft.next_fast_len(n_times)`, falling back to YASA's `Peak` or `0.5 * (Start + End)` if the sigma envelope is unavailable.
  - On each channel independently, a spindle is classified as **coupled** if its sigma-envelope peak timestamp falls inside any detected SO interval padded by **`±0.25 s`** (`[Start - 0.25, End + 0.25]`).
  - Over $n$ coupled spindles with SO phases $\{\phi_k\}_{k=1}^n$, Mean Vector Length (MVL; Canolty et al., 2006), preferred phase $\bar{\phi}$, and Zar (1999) / Berens (2009) Rayleigh $p$-value (uncorrected for multiple comparisons) are:
    $$r = \left|\frac{1}{n} \sum_{k=1}^{n} e^{i\phi_k}\right|, \qquad \bar{\phi} = \operatorname{atan2}\!\left(\sum \sin\phi_k,\; \sum \cos\phi_k\right) \cdot \frac{180}{\pi}$$
    $$R_n = \operatorname{clip}(n r,\; 0,\; n), \qquad p = \operatorname{clip}\!\left(\exp\!\left(\min\!\left(0,\; \sqrt{\max(0,\; 1 + 4n + 4(n^2 - R_n^2))} - (1 + 2n)\right)\right),\; 0,\; 1\right)$$
  - *Edge Cases:* When $n = 1$, `SO_Spindle_MVL` and `Rayleigh_p` are omitted (`None`), while `Preferred_SO_Phase_deg` and `Phase_Zone` remain populated. Phase zones map to `"Up-state (0°)"` ($|\bar{\phi}| \le 45^\circ$), `"Down-state (±180°)"` ($|\bar{\phi}| \ge 135^\circ$), `"Down→Up (-90°)"` ($-135^\circ < \bar{\phi} < -45^\circ$), and `"Up→Down (+90°)"` ($45^\circ < \bar{\phi} < 135^\circ$). Global pooled coupling accumulates an 18-bin (`20°`) phase histogram across all channels.
- **Window Micro-Arousals:** Counts `+MA` tags in the pre-awakening stage sequence (falling back to micro-arousal/arousal event markers if zero) and computes `MA_Density_per_min = ma_count / max(0.05, total_dur_min)`.

**Implementation Provenance:** Spindle and slow-wave detection use `yasa.spindles_detect` and `yasa.sw_detect` (Vallat & Walker, 2021; Lacourse et al., 2019; Massimini et al., 2004; Carrier et al., 2011), FIR/IIR filtering uses MNE-Python (Gramfort et al., 2013) and SciPy (Virtanen et al., 2020), and Hilbert transforms use `scipy.signal.hilbert`; clean-epoch masking, event-locked SO–spindle PAC (`±0.25 s`), Zar/Berens Rayleigh testing, 4-quadrant phase labeling, and `+MA` density are implemented in-house (`onera_preawakening/spectral_features.py`, `onera_preawakening/extended_analysis.py`).

### 3.9 REM Density and Phasic-Tonic REM Analysis

Rapid eye movement (REM) analysis automatically selects the highest-priority EOG montage available (binocular, bipolar horizontal/vertical, or single-channel), detects individual eye movements, partitions phasic versus tonic REM periods, and computes a whole-night REM density baseline for within-recording comparison.

- **4-Tier EOG Auto-Detection:**
  1. **Binocular L/R pairs (`montage = "binocular"`):** `LOC`/`ROC`, `EOGL`/`EOGR` (`EOG_L`/`EOG_R`/`LEOG`/`REOG`/`EOG_LEFT`/`EOG_RIGHT`), `E1`/`E2`, or `EOG1`/`EOG2`.
  2. **Horizontal + Vertical (`montage = "bipolar_hv"`):** `HEOG` (or `EOG_H`/`EOG-H`) paired with `VEOG` (`EOG_V`/`V_EOG`); if only horizontal exists, falls back to `"single"`.
  3. **Generic EOG:** `>= 2` leads $\to$ `"binocular"`; `1` lead $\to$ `"bipolar_hv"` if vertical exists else `"single"`.
  4. **Vertical only:** `"single"`; else `"none"`. (Selecting a manual `eog_ch1` while leaving `eog_ch2 = "AUTO"` runs single-channel mode.)
- **REM Detection Parameters:**

| Parameter | Default | Allowed Range / Clamp | Notes |
|---|---|---|---|
| `eog_ch1`, `eog_ch2` | `"AUTO"` | Valid channel names or `"AUTO"` | Drives 4-tier montage selection |
| `min_amp_uv` | `50.0 µV` | UI `10–400 µV`; backend `>= 10.0 µV` | Artifact ceiling `max_amp = max(325.0, 4.0 * min_amp_uv)` µV |
| `dur_min` | `0.3 s` | UI `0.1–1.5 s`; backend `>= 0.05 s` | Minimum REM deflection duration |
| `dur_max` | `1.2 s` | UI `0.4–3.0 s`; backend `>= dur_min + 0.1 s` (after `dur_min` clamp) | Maximum REM deflection duration |
| `rem_only` | `True` | `True` (`"REM Epochs Only"`) / `False` (`"Full Window"`) | `True` requires $\ge 29.95\text{ s}$ of scored REM ($\ge 0.02\text{ min}$ analyzed) |
| Phasic padding & merge | `±1.0 s` pad, `<= 3.0 s` merge | Fixed | Merges adjacent padded REM bursts into phasic REM intervals |

- **Filtering & Detection:**
  - **Binocular (`yasa.rem_detect`):** Passes both EOG arrays ($\mu\text{V}$) directly into `yasa.rem_detect(..., include=4, amplitude=(min_amp_uv, max_amp), duration=(dur_min, dur_max), freq_rem=(0.5, min(5.0, f_N - 0.5)))` (Agarwal et al., 2005; Yetton et al., 2016; Vallat & Walker, 2021), which internally applies **MNE zero-phase FIR filtering** (`relative_prominence=0.8`) and antiphase negative-product peak detection, retaining events whose peak lies inside the analysis mask. For visual display of the binocular difference trace `0.5 * (filt1 - filt2)`, EOG channels are filtered with `scipy.signal.butter(N=4, [0.5, min(5.0, f_N - 0.5)], btype="bandpass", output="sos")` (8th-order single-pass, 4th/edge) via `sosfiltfilt`, giving an **effective zero-phase 16th-order bandpass filter (8th-order roll-off per edge)** (Widmann et al., 2015).
  - **Single-Channel / Bipolar H+V:** Filters EOG with the same `butter(N=4, bandpass)` + `sosfiltfilt` (**effective zero-phase 16th-order bandpass, 8th-order/edge**; median-centered fallback if $< 30$ samples or Nyquist is too low). Detects peaks on `|filt|` inside the analysis mask (`height=(min_amp_uv, max_amp)`, `prominence=0.55 * min_amp_uv`, `distance=round(0.25 * sf)`) and expands left/right across same-sign samples up to `dur_max * sf`, breaking at inflection valleys $|x_{\text{next}}| > 1.15 |x_{\text{cur}}|$ once $\ge \lfloor 0.12 f_s \rfloor$ samples past the peak. Candidates must satisfy `dur_min <= dur_s <= dur_max` and `rise_slope >= min_amp_uv / max(0.6, dur_max)`; Bipolar H+V runs both leads and deduplicates events $< 0.25\text{ s}$ apart by retaining the higher amplitude.
- **Derived Ocular & Phasic/Tonic Metrics:**
  - **REM Density (`/min`):** `rems_count / analyzed_dur_min`.
  - **3-s Mini-Epoch Density (`%`):** Percentage of valid non-overlapping `3.0 s` bins (midpoint inside the analysis mask) overlapped by $\ge 1$ REM event.
  - **Phasic vs. Tonic REM (`%`):** Pads each REM event by **`±1.0 s`**, merges padded intervals separated by **`<= 3.0 s`**, and computes `Phasic_REM_Pct = 100 * sum(phasic_mask & analysis_mask) / sum(analysis_mask)` (`Tonic_REM_Pct = 100 - Phasic_REM_Pct`).
  - **Whole-Night REM Baseline:** Lazily reads EOG across merged whole-night REM bouts (`gap <= 5.0 s`, `±5.0 s` IIR padding, decimated by `floor(sf/100)` via `scipy.signal.resample_poly` when `sf > 180 Hz`), returning total REMs/min across the night (`None` if total REM $\le 0.05\text{ min}$).
  - **Stimulus Contrast:** Splits events around the last interior experimental marker strictly inside `(-total_dur_min + 0.05, -0.05)` min (`> 3 s` from boundaries, requiring $\ge 0.1\text{ min}$ analyzed data on both sides) into `Stim_Pre_Density`, `Stim_Post_Density`, and `delta_density`.

**Implementation Provenance:** Binocular detection uses `yasa.rem_detect` (Vallat & Walker, 2021; Agarwal et al., 2005; Yetton et al., 2016) and EOG filtering/peak detection uses `scipy.signal` (Virtanen et al., 2020); 4-tier EOG auto-detection, single-channel & bipolar H+V REM detection, 3-s mini-epoch density, phasic/tonic segmentation, whole-night REM baselines, and stimulus contrasts are implemented in-house (`onera_preawakening/extended_analysis.py`, `onera_preawakening/session.py`).

### 3.10 Signal Complexity and Entropy Biomarkers

Non-linear cortical irregularity and temporal predictability complementary to linear bandpower are quantified through six epoch-level complexity and entropy biomarkers plus backward-binned trajectories approaching awakening.

- **Per-Epoch, Per-Channel Complexity:**
  Requires $\ge 1$ clean epoch, $\ge 16$ samples per epoch, and $\ge 4$ samples after resampling (multithreaded across channels when $\ge 4$ channels and $\ge 8$ clean epochs exist).
  1. **Spectral Entropy (`[0, 1]`):** In-house normalized Shannon entropy (Inouye et al., 1991) of each epoch's clean Welch PSD over $[0.5,\; \min(45.0, h_{\text{freq}}, f_N)]\text{ Hz}$:
     $$p_k = \max\!\left(\frac{\text{PSD}_k}{\max(\sum_j \text{PSD}_j,\; 10^{-24})},\; 10^{-18}\right), \qquad H_{\text{spec}} = -\frac{\sum_{k=1}^{N_f} p_k \log_2 p_k}{\log_2(\max(2,\; N_f))}$$
  2. **Hjorth Activity (`Hjorth_Activity_uV2`, $\mu\text{V}^2$):** Epoch sample variance `np.var(x_uv, ddof=0)` (Hjorth, 1970).
  3. **Hjorth Mobility (`Hjorth_Mobility_Hz`, $\text{Hz}$):** `antropy.hjorth_params(x_uv, sf=sf)[0] / (2 * pi)` (Hjorth, 1970; Vallat, 2021–2026; converted from $\text{rad/s}$ to $\text{Hz}$).
  4. **Hjorth Complexity (dimensionless):** `antropy.hjorth_params(x_uv, sf=sf)[1]` (Hjorth, 1970; Vallat, 2021–2026).
  5. **Lempel-Ziv Complexity (`LZC`):** If $f_s > 100.001\text{ Hz}$, time-domain EEG is first resampled down to **`100 Hz`** via `scipy.signal.resample_poly(..., padtype="line")` (never upsampled if $f_s \le 100\text{ Hz}$) so binary sequence length does not inflate complexity at higher sampling rates. Each epoch is binarized around its median (`sig > median(sig)`) and passed to `antropy.lziv_complexity(..., normalize=True)` (Lempel & Ziv, 1976; Zhang et al., 2009 normalization $\text{LZ} / (n / \log_2 n)$, which is asymptotically $\le 1$ as $n \to \infty$ and can slightly exceed $1.0$ on noisy finite segments).
  6. **Permutation Entropy (`Perm_Entropy`, `[0, 1]`):** Computed on the canonical `100 Hz` signal via `antropy.perm_entropy(sig, order=3, delay=1, normalize=True)` (Bandt & Pompe, 2002; embedding order $m=3$, lag $\tau=1$, normalized by $\log_2 3!$).
- **Time-Course Trajectory & Display Scaling:**
  - Uses backward-anchored binning (`bin_sec` default `60 s`, UI `30/60/120 s`, clamped `[15, 300] s`), averaging across matching epochs and all EEG channels for `LZC`, `Perm_Entropy`, `Spectral_Entropy`, `Hjorth_Mobility`, and `Hjorth_Complexity` (supporting raw scales or Z-score normalization using population SD `ddof=0`, returning `0.0` if $\sigma < 10^{-12}$).

**Implementation Provenance:** Hjorth parameters, LZC, and permutation entropy use `antropy` (Vallat, 2021–2026; Hjorth, 1970; Lempel & Ziv, 1976; Zhang et al., 2009; Bandt & Pompe, 2002) and downsampling uses `scipy.signal.resample_poly` (Virtanen et al., 2020); normalized Spectral Entropy (Inouye et al., 1991), `2π` Hjorth Mobility conversion to Hz, canonical `100 Hz` downsampling + median binarization, multithreaded execution, and display Z-scoring are implemented in-house (`onera_preawakening/extended_analysis.py`, `onera_preawakening/static/app_modules.js`).

### 3.11 Hemispheric Asymmetry, Anterior-Posterior Gradients, and Posterior Hot Zone

Regional cortical activation and low- versus high-frequency topography prior to awakening are quantified via log-power contrasts between homologous left-right derivations, anterior-posterior regions, and a Siclari-inspired Posterior Hot Zone index (Siclari et al., 2017).

- **Bandpower Inputs:**
  Computes **absolute** ($\mu\text{V}^2$) clean bandpower (`yasa.bandpower_from_psd`; Vallat & Walker, 2021) across `SWA` ($0.5\text{–}4\text{ Hz}$), `Theta` ($4\text{–}8\text{ Hz}$), `Alpha` ($8\text{–}12\text{ Hz}$, default band), and `Beta` ($15\text{–}25\text{ Hz}$), clipped to $f_{\max}$ and filtered for $\ge 2$ PSD bins.
- **Homologous Hemispheric Pairs:**
  - Matches 23 canonical right-first 10-20/10-10 pairs (`Fp2/Fp1`, `AF4/AF3`, `AF8/AF7`, `F4/F3`, `F6/F5`, `F8/F7`, `FC4/FC3`, `FC6/FC5`, `FT8/FT7`, `C4/C3`, `C6/C5`, `T4/T3`, `T8/T7`, `CP4/CP3`, `CP6/CP5`, `TP8/TP7`, `P4/P3`, `P6/P5`, `P8/P7`, `T6/T5`, `PO4/PO3`, `PO8/PO7`, `O2/O1`), followed by regex `^([A-Za-z]+)(\d+)$` pairing odd (left) with `num + 1` even (right). Unpaired contralateral leads are omitted.
  - **Asymmetry Index:**
    $$\text{Asym}_{R/L}(b) = \ln\!\left(\max(P_R(b),\; 10^{-12})\right) - \ln\!\left(\max(P_L(b),\; 10^{-12})\right)$$
    (positive = Right $>$ Left, rounded to `4` decimals; returns `None` if either bandpower $\le 0$).
- **Anterior–Posterior (AP) Gradients:**
  - Groups leads via case-insensitive regexes: Frontal (`^(Fp|AF|F)\d*z?$`), Occipital (`^O\d*z?$`), Parietal (`^(P|PO)\d*z?$`), and Posterior (union of Occipital and Parietal).
  - Computes `"Frontal vs Occipital"`, `"Frontal vs Parietal"`, and (only when both Occipital and Parietal leads exist) `"Frontal vs Posterior"`:
    $$\text{AP\_Index}(b) = \ln\!\left(\max(\bar{P}_{\text{ant}}(b),\; 10^{-12})\right) - \ln\!\left(\max(\bar{P}_{\text{post}}(b),\; 10^{-12})\right), \qquad \text{AP\_Ratio}(b) = \frac{\bar{P}_{\text{ant}}(b)}{\max(\bar{P}_{\text{post}}(b),\; 10^{-12})}$$
    (`AP_Index` rounded to `4` decimals or `None` if either power $\le 0$; `AP_Ratio` rounded to `3` decimals or `None` if $\bar{P}_{\text{post}} \le 10^{-12}$).
- **Posterior Hot Zone:**
  - Over posterior leads matching `^(?:P|PO|O)\d*z?$`, computes absolute power in `Post_SWA` ($1.0\text{–}\min(4.0, f_{\max})\text{ Hz}$, gated on $f_{\max} > 1.5\text{ Hz}$) and `Post_HF` ($20.0\text{–}\min(45.0, f_{\max})\text{ Hz}$, gated on $f_{\max} > 20.5\text{ Hz}$), returning an absent status if no posterior leads or valid bands exist, else:
    $$\text{HotZone\_Index} = \ln\!\left(\max(\overline{\text{Post\_HF}},\; 10^{-12})\right) - \ln\!\left(\max(\overline{\text{Post\_SWA}},\; 10^{-12})\right)$$
    alongside `Frontal_Post_SWA_Ratio` ($\overline{P}_{\text{Frontal, 1–4 Hz}} / \overline{P}_{\text{Post, 1–4 Hz}}$) when frontal leads exist.

**Implementation Provenance:** Bandpower inputs use `yasa.bandpower_from_psd` (Vallat & Walker, 2021) and the Posterior Hot Zone contrast adapts Siclari et al. (2017); 23-pair plus odd/even homologous pairing, log-power hemispheric and AP contrasts, and the Hot Zone index are implemented in-house (`onera_preawakening/core.py`, `onera_preawakening/spectral_features.py`, `onera_preawakening/extended_analysis.py`).

### 3.12 Functional Connectivity: Debiased Squared wPLI (dwPLI2)

Inter-regional phase synchronization is quantified via the debiased squared Weighted Phase Lag Index (`dwPLI²`; Vinck et al., 2011), implemented directly in vectorized NumPy with **zero `mne_connectivity` dependency** to suppress zero-lag volume conduction and finite-sample upward bias. Connectivity is evaluated directly on the EEG reference montage configured in [§3.3](#33-buffer-padded-signal-pre-processing-and-spherical-spline-interpolation) without automatic common average re-referencing (CAR).

- **Segmentation & Cross-Spectral Estimation:**
  - Requires $\ge 2$ EEG channels, $\ge 1$ clean epoch (each containing $\ge 16$ samples), and $\ge 4$ clean sub-segments.
  - Inside each clean epoch independently (never crossing rejected epoch boundaries), divides the $\mu\text{V}$ signal into `4.0 s` sub-segments (capped at the epoch sample length, with `50%` overlap), subtracts per-segment DC mean, applies a Hanning window, and computes the real-input FFT (`np.fft.rfft`).
- **Vinck et al. (2011) Eq. 32 Estimator:**
  For cross-spectral imaginary part $I_{ij,m}(f) = \operatorname{Im}\!\left(X_{i,m}(f)\,X_{j,m}^*(f)\right)$ across $N_{\text{seg}}$ clean sub-segments:
  $$\widehat{\text{dwPLI}^2}_{ij}(f) = \begin{cases} \dfrac{\left(\sum_{m=1}^{N_{\text{seg}}} I_{ij,m}(f)\right)^2 - \sum_{m=1}^{N_{\text{seg}}} I_{ij,m}(f)^2}{\left(\sum_{m=1}^{N_{\text{seg}}} |I_{ij,m}(f)|\right)^2 - \sum_{m=1}^{N_{\text{seg}}} I_{ij,m}(f)^2}, & \text{if denominator} > 10^{-20} \\ 0, & \text{otherwise} \end{cases}$$
  - Averaged across frequency bins in each of the 6 *Clinical Sleep* bands (`SWA`, `Theta`, `Alpha` [default], `Slow spindles`, `Fast spindles`, `Beta`, clipped to the upper bandpass cutoff `h_freq` [fallback `45.0 Hz` if unset] and excluding Nyquist), zeroed on the diagonal, symmetrized (`0.5 * (mat + mat.T)`), and clipped to `[0.0, 1.0]`.
- **Non-Negative Floor Convention:**
  Because finite-sample bias subtraction in Eq. 32 can produce slightly negative `dwPLI²` estimates when true phase synchronization is near zero, clamping negative band-averaged values to `0.0` guarantees valid non-negative `[0, 1]` connectivity weights for matrix summaries and visualizations at the cost of a slight upward floor bias at very low sub-segment counts ($N_{\text{seg}}$ near `4`) relative to the unconstrained Vinck et al. (2011) estimator (see [Section 5](#5-methodological-assumptions-scope-boundaries-and-statistical-limitations)).
- **Network Summaries (Strict Upper Triangle $i < j$):**
  Reports `Global Mean`, `Frontal-Parietal` mean (pairs connecting `Frontal` and `Parietal` derivations), `Inter-Hemispheric` mean (homologous left–right pairs), and `Strongest Pair`. The batch summary table merges these with Posterior Hot Zone metrics.

**Implementation Provenance:** The Vinck et al. (2011) Eq. 32 estimator is implemented directly in NumPy (Harris et al., 2020) alongside MNE `pick_types` (Gramfort et al., 2013) without `mne_connectivity`; epoch-boundary-safe `4.0 s` 50%-overlap segmentation, vectorized `dwPLI²` matrix construction, and regional/inter-hemispheric summaries are implemented in-house (`onera_preawakening/extended_analysis.py`, `onera_preawakening/core.py`).

### 3.13 Multimodal Autonomic Physiology (ECG-HRV, Chin EMG, and Respiration)

Pre-Awakening extracts cardiac heart rate variability (Pan & Tompkins, 1985; Task Force, 1996), chin EMG tone and REM atonia/twitches (Ferri et al., 2010), and respiratory rate directly from auxiliary polysomnography channels using custom SciPy/NumPy pipelines with **no `NeuroKit2` dependency**. Autonomic signals are evaluated across the **entire pre-awakening segment without gating by scalp EEG artifact rejection**, because ocular blinks, cortical electrode pops, and transient scalp artifacts frequently discard valid EEG epochs while cardiac, submental, and respiratory recordings remain intact; excising scalp-rejected epochs would artificially fragment RR intervals, adjacent-beat RMSSD pairs, and breath cycles. Instead, each modality applies dedicated physiological artifact rejection (while passing scalp-rejected intervals solely for timeline shading).

- **Channel Auto-Detection:**
  Auto-detects `ECG` (`ECG`/`EKG`/`HEART`/`PULSE`), `Chin EMG` (prioritizing `CHIN`/`SUBMENT`/`MENTALIS`, else `EMG` excluding `LEG`/`TIB`/`ARM`), and `Resp` (`RESP`/`FLOW`/`THOR`/`ABDO`/`AIRFLOW`/`BREATH`/`BELT`/`THERM`/`NASAL`/`EFFORT`), or accepts manual overrides / `"NONE"`.
- **Modality Filter Specifications (Widmann et al., 2015) & Physiological Parameters:**

| Modality | Filter Design & Effective Zero-Phase Order | Passband (Hz) & Units | Physiological & Artifact Bounds | Derived Metrics & Trace |
|---|---|---|---|---|
| **ECG** | `butter(N=4, bandpass)` + `sosfiltfilt` $\to$ 8th-order single-pass (4th/edge), **16th-order zero-phase** (**8th/edge**) | $[5.0,\; \min(25.0, f_N - 1.0)]$ ($> 6.0\text{ Hz}$, $T > 2.0\text{ s}$); Volts $\to \mu\text{V}$ | Pan–Tompkins energy (`0.12 s` boxcar, `0.35 s` dist., `0.22 × P95` prom.); `±0.08 s` polarity lock; `0.30 s` refractory; RR `300–2000 ms` (`30–200 BPM`) & `±25%` 7-beat centered rolling median ($\ge 2$ clean RRs) | `Mean_HR_BPM` (`mean(60000 / clean_rr)`), `HRV_SDNN_ms` (`ddof=1`), strictly adjacent-clean `HRV_RMSSD_ms`; `5 s` trace (`limit=2` interp) |
| **Chin EMG** | `butter(N=4, bandpass)` + `sosfiltfilt` $\to$ **16th-order zero-phase** (**8th/edge**) + `iirnotch(Q=30.0)` via `filtfilt` (**4th-order zero-phase notch**) | $[10.0,\; \min(90.0, f_N - 1.0)]$ ($> 15.0\text{ Hz}$, $T > 2.0\text{ s}$) + harmonic notches strictly inside the EMG passband; Volts $\to \mu\text{V}$ | Ferri (2010) atonia requires $\ge 30$ REM `1 s` bins & $\ge 30$ total `1 s` bins (`60 s` centered rolling-min noise floor); `100 ms` RMS twitches ($\ge 10$ bins, threshold $\max(3 P_{25},\; P_{25} + 5)\,\mu\text{V}$, merge $< 0.5\text{ s}$, keep `0.1–5.0 s`) | `EMG_Mean_RMS_uV` (`1 s` bins), `REM_Atonia_Index`, `EMG_Twitch_Count`, `EMG_Twitch_Density_per_min`; `5 s` RMS trace |
| **Respiration** | `butter(N=3, bandpass)` + `sosfiltfilt` $\to$ 6th-order single-pass (3rd/edge), **12th-order zero-phase** (**6th/edge**) | $[0.08,\; \min(0.8, f_N - 0.1)]$ ($> 0.15\text{ Hz}$, $T > 4.0\text{ s}$); **native units** | Peaks `distance >= 1.5 s`, `prominence >= max(1e-12, 0.30*std, 0.22*(P90-P10))`; IBI `1.5–15.0 s` (`4–40 br/min`, $\ge 2$ clean IBIs) | `Mean_Breathing_Rate_br_min` (`mean(60 / clean_ibi)`), `Breath_Variability_SD_s` (`ddof=1`); `10 s` trace (`limit=2` interp) |

- **Detailed Estimation Rules:**
  - **ECG Adjacent-Clean RMSSD:** $\text{HRV\_RMSSD\_ms} = \sqrt{\operatorname{mean}(\Delta \text{RR}_{\text{adj}}^2)}$ is computed **strictly across adjacent clean RR intervals** (`None` if no adjacent clean pair exists).
  - **HRV Window-Length & Stationarity Caveat:** Although `HRV_SDNN_ms` and `HRV_RMSSD_ms` are reported whenever $\ge 2$ clean RR intervals exist, `SDNN` reflects total beat-to-beat variance and depends strongly on window duration and pre-awakening autonomic non-stationarity; valid cohort comparisons require matched analysis window lengths (typically $\ge 5\text{ min}$ for `SDNN` per Task Force, 1996; see [Section 5](#5-methodological-assumptions-scope-boundaries-and-statistical-limitations)).
  - **Ferri et al. (2010) REM Atonia Index:** Rectifies the bandpass-filtered chin EMG signal in `1 s` bins, subtracts a `60 s` centered rolling-minimum noise floor ($\text{amp} = \max(0,\; \text{rect}_{1\text{s}} - \text{bg}_{\min})$), and evaluates over REM bins (`None` if denominator $\le 10^{-6}$):
    $$\text{Atonia Index} = \operatorname{clip}\!\left(\frac{P(\text{amp} \le 1\,\mu\text{V})}{1 - P(1 < \text{amp} \le 2\,\mu\text{V})},\; 0,\; 1\right)$$
  - **Pre- vs. Post-Stimulus Deltas:** Splits each trace around the last interior experimental marker strictly within the window boundaries (excluding the first and last `0.05 min` and requiring non-empty finite values on both sides) to report `post - pre` deltas (`HR_Delta_BPM`, `EMG_RMS_Delta_uV`, `Resp_Delta_br_min`).

**Implementation Provenance:** Signal filtering and peak detection use `scipy.signal` (Virtanen et al., 2020) and rolling statistics use `pandas` (McKinney, 2010) implementing Pan & Tompkins (1985), Task Force (1996), and Ferri et al. (2010); all autonomic channel detection, polarity-locked QRS/RR cleaning, adjacent-clean RMSSD, adaptive twitch bursting, respiratory IBI extraction, and stimulus deltas are implemented in-house with zero `NeuroKit2` dependency (`onera_preawakening/extended_analysis.py`).

### 3.14 Scalp Topography (Whole-Window, Dynamic, and Split-Screen)

Pre-Awakening projects electrode bandpower onto 2D scalp topographies across whole pre-awakening windows, sliding sub-windows, and pre/post-stimulus split screens. Topographies project bandpower computed under the EEG reference montage configured in [§3.3](#33-buffer-padded-signal-pre-processing-and-spherical-spline-interpolation) with **no automatic common average re-referencing (CAR)** applied.

- **Montage Eligibility & Clough–Tocher Interpolation:**
  - Requires **`>= 3` EEG channels** with finite, non-zero 3D `standard_1020` coordinates in the recording metadata; otherwise topography computation is skipped (or reports empty when zero clean epochs remain).
  - Projects sensors via MNE's `_get_pos_outlines` and `_GridData(pos, image_interp="cubic", extrapolate="head", border="mean")` (Gramfort et al., 2013; SciPy Clough–Tocher cubic interpolation, Virtanen et al., 2020) onto a **`64 × 64`** Cartesian grid clipped to the head contour (`viridis` colormap, `%` if Relative else $\mu\text{V}^2$, with `20/40/60/80%` marching-squares isolines). Non-finite sensor values or grid pixels impute with the finite channel mean.
- **Topography Modes & Parameters:**

| Parameter | Default | Allowed Range / Options | Notes |
|---|---|---|---|
| Grid resolution (`res`) | `64 × 64` | Fixed Cartesian grid | Interpolated via MNE `_GridData(..., image_interp="cubic")` |
| Minimum localized leads | `>= 3` EEG | Finite non-zero `standard_1020` coords | Skips topography if `< 3` localized EEG channels exist |
| `sub_win_sec` | `30 s` | `15, 30, 60, 120, 240 s` (split-screen down to `4 s`) | Epochs included by midpoint (with overlap fallback) |
| `scale_mode` | `"Fixed Scale"` | `"Fixed Scale"` / `"Dynamic Scale"` | Fixed locks colorbar to **2nd–98th percentile** across **15 evenly spaced probes** |
| `compare_stim` | `False` | `True` / `False` | Anchors split screen to last experimental marker $t_{\text{stim}}$ before awakening |

- **Split-Screen Pre- vs. Post-Stimulus Mode (`compare_stim=True`):**
  - Anchors Baseline $[t_{\text{stim}} - W_{\text{pre}},\; t_{\text{stim}}]$ and Stimulation $[t_{\text{stim}},\; t_{\text{stim}} + W_{\text{post}}]$ around the **last** experimental stimulus marker $t_{\text{stim}}$ before awakening (falling back to single-window view if none exists; equal widths locked by default, overridable via independent dragging down to `4 s`).
  - **Strict Non-Straddling Epoch Rule:** Baseline requires epoch end $\le t_{\text{stim}}$ and Stimulation requires epoch start $\ge t_{\text{stim}}$ so epochs straddling stimulus onset never bleed across sides. Under `Dynamic Scale`, Baseline and Stimulation colorbars are **pair-locked** to the joint `(min, max)` across both windows.

**Implementation Provenance:** Planar sensor projection and Clough–Tocher cubic interpolation use MNE-Python (`_get_pos_outlines`, `_GridData`; Gramfort et al., 2013; Virtanen et al., 2020) and per-epoch bandpower uses `yasa.bandpower_from_psd` (Vallat & Walker, 2021); 15-window 2nd–98th percentile scale locking, strict non-straddling pre/post-stimulus gating, and pair-locked split-screen scaling are implemented in-house (`onera_preawakening/topomap.py`).

### 3.15 Power-Domain STFT Spectrograms

Continuous rhythmic shifts across the pre-awakening interval are tracked without epoch discretization via power-domain Short-Time Fourier Transform (STFT) spectrograms averaged across channels before decibel conversion.

- **Interactive Single-Awakening Spectrogram:**
  - Extracts selected EEG channels (defaulting to up to 2 of `[F3, F4, C3, C4]` or first EEG) in $\mu\text{V}$ and computes `scipy.signal.spectrogram(..., window="hamming", scaling="density")` (Virtanen et al., 2020) per channel (multithreaded when $> 1$ channel, capped at `8` workers).
  - *Parameters:* `win_sec` default `4 s` (`1–30 s`), fixed **`87.5%` temporal overlap** (`noverlap = min(round(0.875 * nperseg), nperseg - 1)`), frequency range `0.5` to `fmax` (default `25 Hz`; `10–45 Hz`).
  - **Linear Power Averaging & Percentile Clipping:** Averages across channels in the **linear power domain** ($\mu\text{V}^2/\text{Hz}$) before converting to decibels:
    $$S_{\text{dB}} = 10 \log_{10}\!\left(\max(\overline{S}_{xx},\; 10^{-12})\right)$$
    Clips visual contrast to the **5th–95th percentiles**, subsamples time columns to `1,600` when $> 1,800$, and overlays rejected artifact intervals and experimental markers.
- **Compact Artifact-Masked STFT:**
  - Used by Batch Study and Within-Subject aggregation: computes a `4.0 s` Hamming STFT (`75%` overlap, `0.5–25.0 Hz` in Batch Study / within-subject vs. `30.0 Hz` standalone default) and averages channels in the **linear power domain** ($\mu\text{V}^2/\text{Hz}$).
  - Masks out any STFT frame whose temporal support $[t - \frac{\text{nperseg}}{2 f_s},\; t + \frac{\text{nperseg}}{2 f_s}]$ overlaps a rejected artifact epoch or extends beyond the screened epochs, requires `>= 2` clean frames, and resamples onto a `50 × 120` `float32` linear `µV²/Hz` grid preserving `NaN` holes across rejected spans.

**Implementation Provenance:** STFT estimation uses `scipy.signal.spectrogram` (Virtanen et al., 2020) and MNE `pick_types` (Gramfort et al., 2013); linear-power multi-channel averaging, 5th–95th percentile contrast clipping, and artifact-support-masked `50 × 120` linear STFT grids are implemented in-house (`onera_preawakening/dsp_core.py`, `onera_preawakening/group_analysis.py`).

### 3.16 Within-Subject View Scope, Batch Study, and Per-Recording Drill-Down

Pre-Awakening scales single-awakening feature extraction to within-subject condition averages and multi-participant cohorts via a two-phase lazy Batch Study runner that computes fast QC and sleep macro-architecture first, defers heavy spectral/micro/autonomic modules until requested, and supports sparse per-recording override drill-down.

- **Within-Subject View Scope:**
  - Switches between **`Single Awakening`**, **`Mean (All)`**, and **`By Condition`** (grouped by `"event"` or `"stage"`).
  - Eagerly caches `bandpower`, `aperiodic`, `trajectory`, and `asymmetry`, while lazily computing `micro`, `rem`, `complexity`, `connectivity`, `physiology`, and `spectrogram` on first visit.
  - Averages across awakenings (`exclude_flagged=False`, `error_bar="sem"`), requiring at least one clean epoch for EEG modules while retaining all awakenings for `rem` and `physiology`. For `micro` coupling, weights each awakening's complex phase vector by $w \cdot r_k$ (coupled spindle count $\times$ awakening MVL, setting $r_k = 1.0$ when $w = 1$) across $\ge 2$ total coupled spindles to compute pooled MVL, preferred phase, and Zar (1999) Rayleigh $p$-value.
- **Two-Phase Lazy Multi-Subject Batch Study:**
  - **Participant & Night Parsing:** Checks BIDS entities (`sub-`, `ses-`, `task-`, defaulting night to `"Session 1"`), falling back to non-generic parent directories and cleaned filename tokens (default night `"—"`).
  - **Phase 1 — Fast QC & Macro Pass:** Iterates sequentially with cooperative cancellation, **Resume** support, and in-memory study result and override caches, computing only `qc`, `macro`, and `stages` while populating bounded RAM segment pools (`1 GiB` / `1.5 GiB`).
  - **Phase 2 — On-Demand Module Computation:** Lazily computes only the downstream modules (`bandpower`, `aperiodic`, `trajectory`, `micro`, `coupling`, `rem`, `complexity`, `asymmetry`, `connectivity`, `physiology`, `stft`) required by an active Group Figure or Master Export, caching results keyed by recording, module, and configuration signature.
  - **Sampling Rate Precedence:** Per-recording override $\to$ marker header rate $\to$ raw EEG header rate $\to$ global study default $\to$ `500.0 Hz`.
  - **QC Flagging & Error Isolation:** Flags any awakening with zero total epochs, zero clean epochs, clean epoch percentage below `min_clean_pct` (default `20.0%`, clamped `[0, 100]`), or clean epoch count below `min_clean_epochs` (default `3`, clamped `>= 1`). Exceptions during any recording are isolated (recorded as `"error"` status with a synthetic QC row) so remaining participants finish normally.
- **Per-Recording Drill-Down & Sparse Audit Trail:**
  - Inspecting any recording from the QC Matrix loads it into Single Recording mode with its overrides applied while protecting global cohort settings. Committing saves only sparse parameter differences exceeding $10^{-6}$ tolerance against the global snapshot, reuses valid preprocessed segments, recomputes that recording, and restores global defaults.
  - Exported rows record `Overrides_Applied`, joining per-recording overrides with globally disabled artifact criteria (`"{lbl}: Disabled (Global)"`) separated by `" · "`.

**Implementation Provenance:** Within-subject aggregation, BIDS/heuristic participant+night parsing, two-phase lazy cohort execution, bounded `PreprocessLRUCache` pools, sparse drill-down overrides, and audit-string formatting are implemented in-house (`onera_preawakening/awakening_pipeline.py`, `onera_preawakening/group_analysis.py`, `onera_preawakening/study_runner.py`, `onera_preawakening/core.py`).

### 3.17 Participant-First Group Analysis and Anti-Pseudoreplication

When participants contribute unequal numbers of awakenings, naive pooling induces pseudoreplication; Group Figures Studio addresses this by collapsing awakenings within each participant prior to computing cohort dispersion statistics.

- **Two-Stage Anti-Pseudoreplication Hierarchy:**
  1. **Stage 1 (Within-Participant Collapse):** Within each condition $c$, all eligible awakenings belonging to participant $p$ (identified by `participant`, fallback recording key, else sequential fallback participant identifier) are collapsed via NaN-masked unweighted elementwise arithmetic mean into a single participant-level value $\bar{x}_{p,c}$.
  2. **Stage 2 (Between-Participant Aggregation):** Over the $N_p$ participant means $\{\bar{x}_{p,c}\}_{p=1}^{N_p}$ (per finite element for multidimensional arrays), Onera computes:
     $$\hat{\mu}_c = \frac{1}{N_p}\sum_{p=1}^{N_p} \bar{x}_{p,c}, \qquad s_c = \sqrt{\frac{1}{N_p - 1}\sum_{p=1}^{N_p}\left(\bar{x}_{p,c} - \hat{\mu}_c\right)^2} \quad (\text{ddof}=1,\; N_p \ge 2)$$
     $$\text{SEM}_c = \frac{s_c}{\sqrt{N_p}}, \qquad \text{CI}_{95,c} = t_{0.975,\; df = N_p - 1} \cdot \text{SEM}_c$$
     where $t_{0.975,\, N_p - 1}$ is evaluated via `scipy.stats.t.ppf(0.975, df=N_p - 1)` (Virtanen et al., 2020; computed per unique valid sample count $n_{\text{valid}} > 1$). When $N_p = 1$, dispersion metrics are `NaN` (`None` in exported tables, `0.0` in plot ribbons).
- **Filtering, Grouping, Canonicalization & Alignment Rules:**
  - *QC & Stage Filtering:* `exclude_flagged=True` (default in Batch Study) drops QC-flagged awakenings; `stage_filter` supports `all`, `nrem` (all stage tokens in `{N1, N2, N3}`), `rem` (`["REM"]`), `N1`, `N2`, and `N3`.
  - *Condition Grouping:* `event` (4-tier primary event precedence, default), `stage`, `night`, or `overall`.
  - *10-20 Label Canonicalization:* Normalizes legacy 10-20 aliases (`T3→T7`, `T4→T8`, `T5→P7`, `T6→P8`) to MNE `standard_1020` casing.
  - *Spectral dB Conversion Convention:* For **PSD**, linear power ($\mu\text{V}^2/\text{Hz}$) converts to decibels ($10\log_{10}(\max(P, 10^{-12}))$) **before** ROI, awakening, and participant averaging to prevent right-skewed linear outliers from biasing means; for **STFT**, EEG channels average in the linear power domain first and convert to dB **before** grid alignment, awakening collapse, and participant averaging.
  - *Artifact-Aware Alignment:* Aligns trajectories and spectrograms onto the widest reference grid without bridging across rejected `NaN` gaps (masks any grid bin whose nearest original bin is non-finite).
- **All 6 Supported Batch Study Group Figures:**
  1. **`psd`:** ROI-averaged (`All EEG`, `Frontal`, `Central`, `Parietal`, `Occipital`, or `Custom`) dB PSD curves $\pm$ error ribbon + per-ROI aperiodic $1/f$ Exponent and Offset statistics.
  2. **`topomap`:** Retains localized 10-20 channels present in $\ge 50\%$ of awakenings (falling back to the sorted union of observed channels if $< 3$ satisfy `>= 50%`, requiring `>= 3` localized channels overall), renders shared-scale `viridis` maps per band plus optional descriptive `cond_a - cond_b` `RdBu_r` difference maps.
  3. **`trajectory`:** Time-course $\pm$ error ribbons across 15 selectable metrics (`SWA`, `Delta`, `Theta`, `Alpha`, `Slow spindles`, `Fast spindles`, `Beta`, `Gamma`, `SWA/Beta`, `Alpha/Theta`, `LZC`, `Spectral_Entropy`, `Hjorth_Complexity`, `Heart_Rate`, `Chin_EMG_RMS`, with `SWA <-> Delta` preset fallback), reporting OLS linear slope (`/min`, `np.polyfit`) on the condition grand-mean curve.
  4. **`spectrogram`:** Participant-grand-averaged STFT panels scaled jointly to global **5th–95th percentiles**, plus optional `cond_a - cond_b` contrast scaled symmetrically to $\max(0.5,\; P_{98}(|\Delta\text{dB}|))$.
  5. **`biomarker`:** Group means, SD, SEM, 95% CI, per-participant dots, and within-participant paired links across all 14 scalar biomarkers (`rem_density_per_min`, `rem_3s_density_pct`, `phasic_rem_pct`, `spindle_density`, `so_density`, `so_spindle_mvl`, `lzc`, `spectral_entropy`, `aperiodic_exponent`, `posterior_hot_zone`, `frontal_alpha_asymmetry`, `heart_rate_bpm`, `hrv_rmssd_ms`, `rem_atonia_index`).
  6. **`wpli`:** Strict canonical channel intersection (`>= 2` common leads), shared `cividis` `dwPLI²` connectivity matrices (max floored at `0.10`), and optional symmetric `RdBu_r` contrast (`cond_a - cond_b`, bound floored at `0.05`).
- **Explicit Statistical Scope Boundary:** Group Figures Studio computes descriptive participant-first grand averages, Student-$t$ dispersion intervals (`±SEM` / `±95% CI`), descriptive condition difference panels (`cond_a - cond_b`), and **condition-level summary statistics** CSV/XLSX exports (1 row per condition, or `Condition × Band` for topomap, with `Mean`, `SD`, `SEM`, `CI95`, `N_Participants`, `N_Awakenings`). Formal inferential testing ($t$-tests, ANOVA, linear mixed models, multiple-comparison corrections) is intentionally deferred to downstream statistical software via the exported tables (see [Section 5](#5-methodological-assumptions-scope-boundaries-and-statistical-limitations)).

**Implementation Provenance:** Student-$t$ critical values use `scipy.stats.t.ppf` (Virtanen et al., 2020) alongside MNE `standard_1020` coordinates (Gramfort et al., 2013) and Zar/Berens circular statistics; two-stage participant-first anti-pseudoreplication aggregation, NaN-gap-preserving temporal grid alignment, legacy 10-20 canonicalization, and all 6 group figure pipelines are implemented in-house (`onera_preawakening/group_analysis.py`).

### 3.18 Publication-Ready APA 7th Figure Export

Pre-Awakening provides a thread-safe server-side Matplotlib renderer formatted to APA 7th Edition conventions (American Psychological Association, 2020) alongside quick client-side PNG snapshots.

- **Server-Side Renderer:**
  - Thread-safe object-oriented Matplotlib (`Figure` + `FigureCanvasAgg` / `FigureCanvasSVG` serialized under a thread lock; Hunter, 2007).
  - **Formats:** **300 DPI PNG** and **Vector SVG** (with `svg.fonttype="none"` preserving editable text; PDF export is not emitted).
  - **APA 7th & Accessibility Design Standards:** White canvas, open top/right spines (except dual-Y ratio or secondary-axis trajectories), outward axis ticks, sans-serif typography (`Arial`, `Helvetica`, `DejaVu Sans`), Okabe–Ito colorblind-safe palette (Okabe & Ito, 2008) paired with distinct linestyles and markers for grayscale readability, and `include_title = False` by default.
  - **Statistical & Annotation Elements:** Displays shaded `±SEM` / `±95% CI` / `±1 SD` ribbons, error bars, deterministic jittered participant dots with paired connecting lines, italicized APA `Note.` captions, topomap isolines, and polar coupling statistics (`MVL`, preferred phase, APA-formatted Rayleigh $p$ without leading zero). No significance asterisks or pairwise brackets are drawn automatically.
  - **Supported Figure Domains (24 figure types):** Hypnogram (`hypno`), spectral PSD (`spectral_psd`, `group_psd`), time-course trajectories (`traj_bands`, `traj_ratios`, `comp_traj`, `group_trajectory`), sleep micro-architecture & coupling (`micro_timeline`, `coupling_polar`), ocular REM (`rem_raster`), complexity & spatial contrasts (`comp_bar`, `asym_pairs`, `asym_ap`), functional connectivity (`wpli_matrix`, `group_wpli`), scalp topography (`whole_topo`, `dyn_topo`, `group_topomap`), spectrograms (`spectrogram`, `group_spectrogram`), cohort biomarkers (`group_biomarker`), and autonomic physiology (`phys_ecg`, `phys_emg`, `phys_resp`).

**Implementation Provenance:** Figure rendering uses Matplotlib's object-oriented API (Hunter, 2007) following APA 7th reporting standards (APA, 2020) and the Okabe–Ito CUD palette (Okabe & Ito, 2008); the 24-type APA layout and statistical annotation engine is implemented in-house (`onera_preawakening/apa_figures.py`).

### 3.19 Tabular, Multi-Sheet OOXML, Stats-Ready Wide Export Schemas, and Export Path Safety

Pre-Awakening verifies destination path safety and exports results as individual tables, multi-sheet workbooks, ZIP archives, and a single-row-per-awakening Wide table formatted directly for statistical modeling packages.

- **Four Export Flows:**
  1. *Individual Module Tables:* Single-sheet `.xlsx` or UTF-8-SIG `.csv` for any analysis table (including pairwise `dwPLI²` tables and individual REM event tables).
  2. *Single-Recording Master Batch:* Up to **12 sheets** (`macro`, `stages`, `bandpower`, `aperiodic`, `trajectory`, `micro`, `coupling`, `rem`, `complexity`, `asymmetry`, `connectivity`, `physiology`).
  3. *Multi-Subject Batch Study Master:* Up to **13 sheets** (the 12 sheets above prepended by `qc` = `QC & Overrides Summary`, with `Participant` and `Night_Condition` prepended to every table and `QC_Flag` / `Overrides_Applied` inline).
  4. *Group Figure Stats:* Condition-level summary statistics tables (`{stem}_Group_{figure}_Stats.csv` / `.xlsx`).
  - When `fmt == "csv"` and multiple non-empty sheets are exported, one UTF-8-SIG CSV per sheet (converting `±inf` $\to$ `NaN` $\to$ empty string `""`) is bundled into a compressed `.zip` archive.
- **Export Path Safety Pre-Flight & `onera_exports` Guard:**
  - Both single-recording and study exports run a pre-flight path-safety check targeting `onera_exports` to verify folder writability, input-folder overlap (recording, marker, and loaded session parent folders), source file collisions, and existing file overwrites, offering one-click redirection into `onera_exports` and committing output bytes atomically.
- **Dependency-Free Pure-Python OOXML Writer:**
  - Builds valid `.xlsx` archives directly via Python's `zipfile` without external Excel packages (`openpyxl`/`xlsxwriter` are not used), writing inline strings, native booleans, integers, and finite floats rounded to **8 decimal places** (non-finite values emit empty cells preserving row styling).
  - Sanitizes sheet names ($\le 31$ chars, unique case-insensitive suffixes), freezes header rows for scrolling, auto-sizes columns, and visually highlights rows whose `QC_Flag`/`Status` starts with `"flagged"`, `"error"`, or `"fail"`.
- **Stats-Ready Single-Sheet Wide Table (`fmt="xlsx_wide"`):**
  - Collapses all selected modules into **exactly 1 row per awakening** keyed by `(participant, night_condition, recording, awakening_int)` in study mode (or `(recording, awakening_int)` in single mode), sorted by first-seen recording and integer awakening (with QC-flagged row highlighting preserved).
  - Groups columns under 11 top-level section banners (`ID & QC`, `Stages`, `Whole-Night Macro`, `Spectral Bandpower`, `Time Trajectory`, `Aperiodic 1/f`, `Spindles & SO`, `REM Density`, `Complexity`, `Asymmetry, Hot Zone & dwPLI²`, `Physiology`).
  - *Identifier Normalization:* Normalizes variable names to **ASCII underscore-delimited identifiers** preserving mixed casing (`µV²→uV2`, `%→_pct`, `/min→_per_min`, `1/f→1f`, leading digits prefixed with `v_`, e.g., `Clean_EEG_Epochs`, `global_SWA`, `so_spindle_mvl_mean`, with case-insensitive `_2`, `_3` deduplication).
  - *Unit Disambiguation:* Aligns breathing-rate columns to `Mean_Breathing_Rate_br_min` / `Resp_Delta_br_min` across both Master/CSV and Wide tables to disambiguate from cardiac BPM, and includes `_Hz` on Hjorth Mobility (`Hjorth_Mobility_Mean_Hz` / `{ch}_Hjorth_Mobility_Hz`).
  - *Derived Temporal & Coupling Summaries:* Computes per-awakening trajectory OLS slopes (`*_Slope_per_min`) and second-minus-first-half deltas (`*_Delta`), and pools per-channel SO–spindle coupling vectors weighted by spindle counts ($N_{\text{pooled}} \ge 2$ required for `so_spindle_mvl_mean`).
  - *Channel Granularity Modes:* Toggles between **`summary`** (global + regional averages) and **`all_channels`** (appending per-electrode bandpower [excluding `TotalAbsPow`], 1/f, spindle/SO density, MVL [when `Coupled_Spindles >= 2`], and complexity [excluding `Hjorth_Activity_uV2`] columns).

**Implementation Provenance:** Tabular CSV serialization uses `pandas` (McKinney, 2010) and OOXML archiving uses Python stdlib `zipfile`/`xml.sax.saxutils`; multi-table packaging, dependency-free `.xlsx` generation, single-row-per-awakening Wide feature collapsing, ASCII identifier normalization, and export path safety are implemented in-house (`onera_preawakening/export_manager.py`, `onera_preawakening/xlsx_writer.py`, `onera_preawakening/wide_export.py`, `onera_common/path_safety.py`).

---

## 4. Onera MarkerEditor: Non-Destructive Marker Inspection, Batch Editing, and Format Conversion

**Onera MarkerEditor** provides read-only-safe inspection, batch relabeling/deletion, single-instance editing, and cross-format conversion across raw EEG recordings and standalone marker files without modifying original source directories.

### 4.1 Pure-Text BrainVision Fast Scanning, Lazy MNE/pandas Loading, 10 Formats, and Paired .vmrk Deduplication

Large multi-format recording directories can be inspected rapidly without inflating memory by deferring MNE, NumPy, and pandas imports, parsing BrainVision `.vhdr`/`.vmrk` headers and standalone marker files in pure Python without loading signal arrays, deduplicating paired `.vmrk` sidecars, and separating sleep stages from experimental events.

- **Lazy MNE / pandas Loading:**
  - No MarkerEditor module imports `mne`, `numpy`, or `pandas` at startup. Thread-safe lazy loaders import MNE and shared EEG I/O utilities only on the first non-fast-path EEG scan, MNE CSV export, or MNE waveform conversion, while local pure-Python helpers handle natural sorting, stem resolution, and stage/MA parsing during directory scans.
- **Pure-Text BrainVision Fast Path & Header-Only MNE Fallback:**
  - Recursively walks the input directory skipping hidden entries (`.*`) and ordering discovered files in natural path order with cooperative job cancellation.
  - **BrainVision (`.vhdr`) Pure-Text Fast Path:** Decodes headers honoring `Codepage=` (`ANSI -> cp1252`, UTF-8, Latin-1 fallback) and parses `[Common Infos]` and `[Binary Infos]` in one pass. Whenever `DataFormat=BINARY`, `DataOrientation` $\in \{\text{MULTIPLEXED}, \text{VECTORIZED}\}$, `BinaryFormat` $\in \{\text{INT\_16}:2,\; \text{INT\_32}:4,\; \text{IEEE\_FLOAT\_32}:4\}$, `NumberOfChannels > 0`, and `SamplingInterval > 0`, MarkerEditor computes `n_samples = file_bytes // (sample_bytes * n_channels)` (falling back to header sample count / sampling rate) directly **without importing or invoking MNE**.
  - **MNE `preload=False` Fallback & Non-BrainVision Formats:** Only when the fast path cannot resolve binary geometry does `.vhdr` fall back to `mne.io.read_raw_brainvision(..., preload=False)`. EEGLAB `.set` opens directly with `mne.io.read_raw_eeglab(..., preload=False)` and `.edf`/`.bdf`/`.fif`/`.gdf` open via shared `preload=False` MNE readers (falling back to `mne.read_annotations` for standalone `.edf`/`.fif` annotation files), closing headers without reading waveform samples.
  - **Duration & Wall-Clock Resolution:** Computes duration from total sample count divided by sampling rate (falling back to `max(onset_sec + duration_sec)` across timed markers). Resolves recording start times from recording measurement metadata (shifted by `first_time` when $|t_0| > 10^{-6}\text{ s}$), the first BrainVision `New Segment` UTC timestamp (`YYYYMMDDHHMMSS[uuuuuu]`), or the earliest non-Unix-epoch ISO-8601 timestamp in MNE CSV files. When a standalone marker file lacks a timestamp, 4-tier same-folder companion inheritance prioritizes EEG over marker sources across (1) `DataFile=` match, (2) exact stem, (3) normalized stem, and (4) unambiguous longest prefix sharing one unique start time.
- **10 Supported Input Formats:**

| Format Key | Kind | Extensions / Detection Rule | Marker & Timestamp Extraction |
|---|---|---|---|
| `vhdr` | `eeg` | `.vhdr` | Pure-Python `.vhdr` fast path (MNE `preload=False` fallback) + companion `.vmrk` (pure-Python BrainVision parser) |
| `edf` | `eeg` | `.edf` | MNE `preload=False` + embedded MNE annotations (`mne.read_annotations` fallback) |
| `bdf` | `eeg` | `.bdf` | MNE `preload=False` + embedded MNE annotations |
| `fif` | `eeg` | `.fif`, `.fif.gz` | MNE `preload=False` + embedded MNE annotations (`mne.read_annotations` fallback) |
| `set` | `eeg` | `.set` | `mne.io.read_raw_eeglab(..., preload=False)` + embedded MNE annotations |
| `gdf` | `eeg` | `.gdf` | MNE `preload=False` + embedded MNE annotations |
| `vmrk` | `marker` | `.vmrk` *(standalone only)* | Pure-Python INI `Mk<N>=` rows, `\1` $\to$ `,`, `SamplingInterval=` / header rate |
| `markers` | `marker` | `.Markers` | Pure-Python CSV rows, `Sampling rate:` / `SamplingInterval:` header |
| `bids_tsv` | `marker` | `*_events.tsv`, or tab-delimited header with `onset` plus `trial_type`, `description`, `value`, or `stage` | Pure-Python TSV parser; preserves `sample`, `channel`, `status`, and all `extra_columns`, populating `length_samples` from `duration` when `sfreq` is known (min `1`) |
| `mne_csv` | `marker` | `*_annotations.csv`, or comma-delimited header with `onset` plus `description` or `trial_type` *(excludes rich hypnogram CSVs with `epoch` plus `stage` or `stage_int`)* | Pure-Python CSV parser; float seconds and ISO-8601 timestamps (handling `1970-01-01..02` baselines and normalizing mixed naive/tz-aware rows to UTC *before* earliest-timestamp resolution) |

- **Paired `.vmrk` Deduplication:**
  - Resolves each `.vhdr`'s companion `.vmrk` via strict cascade (`MarkerFile=` relative path $\to$ `MarkerFile=` basename $\to$ `<stem>.vmrk` $\to$ case-insensitive `.vmrk` stem match) and paired binary data file (`DataFile=` $\to$ `.eeg`/`.dat`/`.seg`), suppressing paired `.vmrk` files from standalone `.vmrk` listings while retaining orphan `.vmrk` files.
- **Sleep Stage vs. Event Classification:**
  - Excludes `New Segment` and `status == "event"` rows from sleep stages, and identifies explicit `"Sleep Stage"` types/prefixes as well as scoring-status rows (`manual:`/`auto:`/`override:`/`resolved:` with trailing `+MA` extraction).
  - Treats **unambiguous canonical sleep stage tokens (`WAKE`, `N1`, `N2`, `N3`, `REM`) and any symbolic token with `+MA` as sleep stages regardless of `duration_sec`**; remaining symbolic tokens (`W`, `S1`–`S4`, `R`, `ART`, `MT`, `MOVEMENT`, `MOVEMENT TIME`, `UNS`, `UNSCORED`, `?` without `+MA`) qualify when `duration_sec` is absent or $\ge 15.0\text{ s}$. Empty `New Segment` records are preserved internally while omitted from marker-count tallies.

**Implementation Provenance:** Non-fast-path EEG header/annotation ingestion uses MNE-Python (`preload=False`; Gramfort et al., 2013; Kemp & Oliván, 2003) and EEG-BIDS schemas (Pernet et al., 2019); lazy MNE loading, pure-Python `.vhdr`/`.vmrk`/`.Markers`/BIDS/CSV parsers, paired `.vmrk` deduplication, 4-tier timestamp inheritance, and duration-aware stage classification are implemented in-house (`onera_markereditor/scanner.py`, `onera_markereditor/session.py`).

### 4.2 Dual Elapsed and 24h Clock Timeline Inspection and Two-Level Selection

MarkerEditor visualizes event distributions across a waveform-free timeline showing both elapsed recording time and 24-hour wall-clock time, with interactive selection at both the label-group and individual-marker or hypnogram-segment level.

- **Dual Elapsed + 24h Real-Time Clock Axis:**
  - Selects adaptive tick intervals from `[1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400]` s.
  - Displays zero-padded elapsed recording time (`HH:MM`, or `HH:MM:SS` for sub-minute steps) on the primary axis (`"Elapsed"`). Whenever a recording start time is available (from EEG `meas_date`, BrainVision `New Segment`, or paired folder inheritance), renders a secondary 24-hour wall-clock row (`modulo 86,400 s`, wrapping past midnight) labeled `"24h clock"`. Sample-indexed files without known `sfreq` fall back to 1-based sample indices (`"Samples"`).
- **Markers, Duration Spans & Overlaid Background Hypnogram:**
  - Renders non-stage events as stems with translucent duration spans (`duration_sec > 0`) and marks deleted items distinctly while preserving context. Each label receives a deterministic categorical color that remains locked to its original label across renames unless merged into an existing label.
  - When recognizable sleep stages (`W`, `REM`, `N1`, `N2`, `N3`, including `+MA` variants) are present, the timeline draws a background step-line hypnogram (`W / R / N1 / N2 / N3`) beneath the marker stems—inferring zero-duration epoch width from the median inter-stage gap clamped to `[5, 120] s` (fallback `30 s`), inheriting the preceding stage level for `ART`, and updating live on stage edits/removals.
- **Navigation & Two-Level Selection:** Supports cursor-anchored zoom, overview scrubbing, hover inspection (`old → new` / removed status, marker `type`, elapsed time, 24h clock, duration), label-group highlighting, and single-instance isolation to rename, delete/restore, or revert individual markers or hypnogram segments.

**Implementation Provenance:** Waveform-free timeline rendering, dual elapsed/24h-clock axis formatting, background hypnogram epoch-width inference with `ART` inheritance, stable rename color-locking, and two-level group/instance selection are implemented in-house (`onera_markereditor/static/timeline.js`, `onera_markereditor/static/app.js`).

### 4.3 Scoped Cohort Workflow and 4-Step Edit Precedence

Cohort-wide batch edits are scoped explicitly across selected files, staged as drafts requiring confirmation prior to export, and resolved through a deterministic 4-step precedence hierarchy so individual overrides interact predictably with global rules.

- **Checked-File Cohort Scopes & Explicit Confirmation:**
  - Uses checked files as the single source of truth across **`single`** (`Active File`), **`selected`** (custom checked subset), and **`all`** (all scanned files).
  - Re-scanning the same folder preserves active edits and file selections, whereas switching to a new folder resets stale state. Both bulk label renames and single-instance renames remain in draft state until confirmed; attempting to export with unvalidated rename drafts raises an explicit confirmation dialog listing each pending `Original → Draft` change.
  - Maintains a **60-step** in-memory undo stack (`Ctrl+Z` / `Cmd+Z`) alongside full-reset controls.
- **Deterministic 4-Step Edit Precedence:**
  Evaluated per marker in strict order (never mutating source catalog entries):
  1. **Instance Delete:** Deleting an individual marker `id` short-circuits all subsequent rules for that marker.
  2. **Instance Rename:** Replacing `description` (and optional `type`) for an individual marker re-evaluates sleep-stage status and **bypasses** bulk rules (steps 3–4).
  3. **Bulk Removal (`remove_labels`):** After preserving empty `New Segment` markers untouched, deletes non-segment markers matching `remove_labels` (`remove_match_case=True` by default; optional case-insensitive matching via API).
  4. **Bulk Single-Pass Rename (`rename_rules`):** Applies one-pass dictionary lookup `old_label -> new_label` (so `A -> B` and `B -> C` never chain or cycle within a pass) and re-evaluates sleep-stage status.
- **Dry-Run Preview:** Evaluates the 4-step precedence pipeline in memory across the active scope and returns per-file and aggregate `original_count`, `final_count`, `renamed_count`, and `removed_count`.

**Implementation Provenance:** Cohort scoping, same-folder re-scan preservation, unvalidated-draft guarding, 60-step undo, deterministic 4-step edit precedence, and dry-run previews are implemented in-house (`onera_markereditor/editor.py`, `onera_markereditor/session.py`, `onera_markereditor/static/app.js`).

### 4.4 Read-Only Source Protection, onera_exports Redirect, and Atomic Chunked Writes

MarkerEditor guarantees that original EEG and marker files are never modified or overwritten in place, redirecting unsafe destinations into an `onera_exports` subfolder, estimating total disk usage before export starts, and committing outputs via atomic writes.

- **Read-Only Source Protection & `onera_exports` Redirect:**
  - Aggregates every scanned source entry's recording path, paired `.vmrk` path, and paired binary EEG path into canonicalized source path sets. Export is **hard-blocked** whenever `output_dir` is empty, matches `input_dir`, collides with any scanned source file path, or targets any source recording's parent folder. Existing non-source collisions in a separate output folder prompt explicit overwrite confirmation, while `onera_exports` redirection resolves to `<input_dir>/onera_exports` (if empty or overlapping `input_dir`) or `<output_dir>/onera_exports` (for existing export collisions).
- **Subdirectory Mirroring & Custom Naming:**
  - Preserves nested folder structure under the output root, strips trailing `_events`/`_annotations`/`.fif.gz` before re-attaching target suffixes, and supports single-file custom filenames or multi-file sanitized suffixes.
- **Pre-Export Disk Size Estimation:**
  - Computes live estimated output size across checked files, post-edit marker counts ($N_{\text{mk}}$), target format, and BrainVision copy mode (estimating marker-only outputs from $N_{\text{mk}}$ and waveform targets from channel count $C$, sample count $T$, and sample bit width across `.edf` [16-bit], `.bdf` [24-bit], `.fif`/`.set`/BrainVision `float32` [32-bit], and BrainVision `full_copy` source sizes).
- **Atomic Chunked Writes & Error Isolation:**
  - **Marker Text Outputs:** Serialize to UTF-8 (`\n` line endings) into sibling temporary files and commit atomically via `os.replace`.
  - **BrainVision `4 MiB` Chunked Binary Copy:** Streams paired `.eeg`/`.dat`/`.seg` files in **`4 MiB` chunks** into sibling temporary files with cooperative cancellation and cleanup on abort or I/O error.
  - **MNE Waveform Outputs & Batch Worker:** Stages converted waveforms into sibling temporary files/directories before atomic `os.replace`, executing sequentially with cooperative cancellation and per-file error isolation (`exported`, `skipped`, `failed`, `written_files`).

**Implementation Provenance:** Atomic filesystem replacement uses Python OS primitives (`os.scandir`, `os.replace`); read-only source protection, `onera_exports` redirection, subdirectory mirroring, cross-format disk-size estimation, `4 MiB` chunked atomic binary copying, and batch error isolation are implemented in-house (`onera_markereditor/editor.py`, `onera_markereditor/session.py`, `onera_common/path_safety.py`).

### 4.5 BrainVision Header Updates, .vmrk Serialization, and Format Conversion Targets

MarkerEditor serializes updated BrainVision `.vhdr`/`.vmrk` files and performs cross-format EEG and marker conversions while keeping headers, sample indices, and annotations synchronized.

- **BrainVision Modes & Header Synchronization:**
  - **`vmrk_only` (default for `.vhdr`):** Writes only the edited `.vmrk` file without copying large binary `.eeg` waveforms, pointing `DataFile=` to the paired binary basename (paired EEG filename $\to$ `.vmrk` `DataFile=` $\to$ `<stem>.eeg`).
  - **`full_copy`:** Requires an existing paired binary EEG file and streams the binary waveform in `4 MiB` chunks. Rewrites `.vhdr` by decoding source bytes with codepage-aware decoding (preserving ANSI/`cp1252`/`latin-1` `µV` units), skipping `[Comment]` blocks, updating `DataFile=<output.eeg>`, `MarkerFile=<output.vmrk>`, and `Codepage=UTF-8`, and inserting missing keys immediately after `[Common Infos]`. Serializes `.vmrk`, stages all three sibling temporary files, and atomically promotes the `.eeg`, `.vhdr`, and `.vmrk` outputs via `os.replace`.
  - **`.vmrk` Serialization:** Emits BrainVision Data Exchange Version 1.0 UTF-8 INI with `; Sampling rate: <fs> Hz, SamplingInterval: <ms> ms`, `Codepage=UTF-8`, `DataFile=<basename>`, and `\1`-escaped commas. Maps onset times to 1-based sample positions (`max(1, round(onset * sf) + 1)`, fallback `500.0 Hz`) and resolves `length_samples` from `duration_sec` and effective sampling rate with minimum `1` even when `position_samples` is already populated (e.g., BIDS `sample` + `duration`). Prepends a guaranteed `New Segment` entry at sample `1` (stamped `YYYYMMDDHHMMSS000000` when `start_time_iso` is known), stably sorted by `(Position, is_not_segment)` and renumbered `Mk1..MkN`.
  - **`brainvision_convert`:** When converting non-`.vhdr` EEG files to BrainVision, opens the recording via `preload=False`, loads signal data, replaces annotations via `raw.set_annotations(...)`, exports through `mne.export.export_raw(..., fmt="brainvision")` (delegating to `pybv`; Appelhoff et al., 2019–2026) inside a sibling temporary directory, overwrites the generated `.vmrk` using Onera's pure-Python `.vmrk` writer (preserving original marker types/channels), and atomically moves `.eeg`, `.vhdr`, and `.vmrk` to their final paths.
- **Format Conversion Targets & Compatibility Matrix:**
  Interactive selection exposes 8 primary export targets (`same_as_input`, `vmrk`, `markers`, `bids_tsv`, `mne_csv`, `brainvision`, `edf`, `fif`), while `bdf` and `set` are reachable via `same_as_input` or the API:

| Target Format (`export_format`) | Output File(s) | Eligible Inputs | Writer / Upstream Backend & Compatibility Guard |
|---|---|---|---|
| `same_as_input` *(default)* | Preserves input format (`.vmrk` or `.vhdr+.vmrk+.eeg` for `.vhdr`) | All except `.gdf` | Dispatches to matching native/marker writer below |
| `vmrk` | `<stem>.vmrk` | All 10 formats | Onera pure-Python `.vmrk` serializer (atomic write) |
| `markers` | `<stem>.Markers` | All 10 formats | Onera pure-Python `.Markers` serializer (commas $\to$ `;`, 5-col CSV, guaranteed `New Segment` at sample `1`, atomic write) |
| `bids_tsv` | `<stem>_events.tsv` | All 10 formats | Onera pure-Python BIDS TSV serializer (Pernet et al., 2019; preserves `extra_columns`, omits empty `New Segment`, requires known `sfreq` for sample-only markers) |
| `mne_csv` | `<stem>_annotations.csv` | All 10 formats | `mne.Annotations.to_data_frame()` + `pandas.DataFrame.to_csv()` (Gramfort et al., 2013; McKinney, 2010; requires known `sfreq` for sample-only markers) |
| `brainvision` (`vhdr`) | `<stem>.vmrk` (`vmrk_only`) or `.vhdr` + `.vmrk` + `.eeg` (`full_copy` / convert) | EEG (`kind="eeg"`) only | Standalone markers blocked; `full_copy` requires paired binary EEG file; convert delegates to `mne.export.export_raw(..., fmt="brainvision")` $\to$ `pybv` (`binary_float32`; Appelhoff et al., 2019–2026) + Onera `.vmrk` serializer |
| `edf` / `bdf` | `<stem>.edf` / `<stem>.bdf` | EEG (`kind="eeg"`) only | `mne.export.export_raw(..., fmt=target_fmt)` $\to$ `edfio` (The Siesta Group, 2024–2026; Kemp & Oliván, 2003) with `raw.set_annotations(...)` (`bdf` via `same_as_input`/API) |
| `fif` | `<stem>.fif` / `<stem>.fif.gz` | EEG (`kind="eeg"`) only | `raw.save(...)` (Gramfort et al., 2013) preserving `.fif.gz` under `same_as_input` |
| `set` | `<stem>.set` | EEG (`kind="eeg"`) only | Reachable via `same_as_input`/API; requires optional `eeglabio`; `mne.export.export_raw(..., fmt="eeglab")` |
| `gdf` | — *(Unsupported)* | — | Explicitly blocked in export planner (MNE does not support writing `.gdf` waveforms) |

**Implementation Provenance:** Waveform conversions delegate to MNE-Python (`mne.export.export_raw`, `raw.save`; Gramfort et al., 2013), `pybv` (Appelhoff et al., 2019–2026), `edfio` (The Siesta Group, 2024–2026; Kemp & Oliván, 2003), optional `eeglabio`, and `pandas` (McKinney, 2010); compatibility planning, pure-Python `.vmrk`/`.Markers`/BIDS TSV serializers, codepage-preserving `.vhdr` rewriting, and hybrid MNE+Onera `.vmrk` BrainVision conversion are implemented in-house (`onera_markereditor/editor.py`).

---

## 5. Methodological Assumptions, Scope Boundaries, and Statistical Limitations

To aid peer review and appropriate statistical reporting, the design boundaries, analytical assumptions, and estimator caveats across the Onera `v1.0.0` suite are summarized below:

1. **Descriptive-Only Cohort Aggregation (`Group Figures Studio`; [§3.17](#317-participant-first-group-analysis-and-anti-pseudoreplication), [§3.19](#319-tabular-multi-sheet-ooxml-stats-ready-wide-export-schemas-and-export-path-safety)):** Group Figures Studio collapses awakenings within each participant prior to computing between-participant means, sample SD (`ddof=1`), SEM, Student-$t$ 95% confidence intervals, and descriptive condition contrasts (`cond_a - cond_b`). It intentionally omits formal inferential tests ($t$-tests, ANOVA, linear mixed-effects models, permutation testing) and multiple-comparison corrections; researchers should run formal hypothesis testing on the exported Wide (`xlsx_wide`) or multi-sheet tables in dedicated statistical software.
2. **Artifact-Gated Pre-Awakening Micro-Architecture & Uncorrected Coupling Tests ([§3.8](#38-sleep-micro-architecture-spindles-slow-oscillations-coupling-and-micro-arousals), [§3.16](#316-within-subject-view-scope-batch-study-and-per-recording-drill-down), [§3.17](#317-participant-first-group-analysis-and-anti-pseudoreplication)):** Within each recording's pre-awakening window, `yasa.spindles_detect` and `yasa.sw_detect` run across all artifact-free epochs regardless of scored sleep stage (unlike ocular REM detection, which restricts to scored `REM` epochs by default) so transitional or mixed-stage awakenings remain inspectable; researchers isolating stage-pure NREM phenomena should filter cohorts via `stage_filter` (e.g., `nrem` or `N2`/`N3`) in Batch Study / Group Figures Studio. Additionally, channel-wise and pooled SO–spindle Rayleigh $p$-values (Zar, 1999; Berens, 2009) are reported uncorrected for multiple comparisons, and pooled histograms do not model inter-electrode spatial correlation.
3. **Fixed-Mode Aperiodic $1/f$ Model & Overlapping Clinical Bandpower Sums ([§3.5](#35-welch-power-spectral-density-psd-and-bandpower-integration), [§3.6](#36-aperiodic-1f-and-periodic-gaussian-decomposition)):** The in-house $1/f$ fitter models a single power-law exponent (fixed/no-knee mode) over `1–40 Hz` and does not parameterize curved low-frequency spectral knees. In the default *Clinical Sleep* preset, *Alpha* (`8–12 Hz`) and *Slow spindles* (`11–13 Hz`) overlap, so relative bandpower percentages summed across all six bands can exceed `100%`.
4. **Non-Negative `dwPLI²` Floor Bias at Small Sub-Segment Counts ([§3.12](#312-functional-connectivity-debiased-squared-wpli-dwpli2)):** Clamping negative band-averaged `dwPLI²` estimates to `0.0` guarantees valid `[0, 1]` connectivity weights for matrix summaries and figures, at the cost of a slight upward floor bias when the clean sub-segment count $N_{\text{seg}}$ is very small (near the minimum of `4`) relative to the unconstrained Vinck et al. (2011) estimator.
5. **Unweighted Nominal Inter-Rater Reliability ([§2.6](#26-two-scorer-consensus-and-inter-rater-reliability)):** Two-scorer consensus reports unweighted Cohen's $\kappa$ (`UNS` excluded, `ART` included; Cohen, 1960); weighted $\kappa$, confusion matrices, and per-stage sensitivity, specificity, or F1 scores are not computed in-app and can be derived externally from exported epoch tables.
6. **Modality-Decoupled Autonomic Channels & HRV Window-Length Dependence ([§3.13](#313-multimodal-autonomic-physiology-ecg-hrv-chin-emg-and-respiration)):** Auxiliary autonomic channels (ECG, chin EMG, respiration) are decoupled from scalp EEG artifact rejection and rely on modality-specific physiological bounds. Furthermore, although `HRV_SDNN_ms` and `HRV_RMSSD_ms` compute whenever $\ge 2$ clean RR intervals exist, `SDNN` is sensitive to recording duration and pre-awakening autonomic non-stationarity, so valid cohort comparisons require matched analysis window lengths (typically $\ge 5\text{ min}$ for `SDNN` per Task Force, 1996).
7. **Reference-Montage Sensitivity of Spatial and Connectivity Metrics ([§3.3](#33-buffer-padded-signal-pre-processing-and-spherical-spline-interpolation), [§3.12](#312-functional-connectivity-debiased-squared-wpli-dwpli2), [§3.14](#314-scalp-topography-whole-window-dynamic-and-split-screen)):** Both `dwPLI²` functional connectivity and 2D scalp topographies operate directly on the EEG reference montage configured in [§3.3](#33-buffer-padded-signal-pre-processing-and-spherical-spline-interpolation) without automatic common average re-referencing (CAR), so spatial and phase-lag estimates remain sensitive to the user-selected reference.

---

## 6. References

### Core Software and Scientific Python Libraries
- AntroPy: Vallat, R. (2021–2026). *AntroPy: Entropy and complexity of time-series in Python* [Computer software]. GitHub. https://github.com/raphaelvallat/antropy
- edfio: The Siesta Group. (2024–2026). *edfio: Read and write EDF/EDF+/BDF/BDF+ files in pure Python* [Computer software]. GitHub. https://github.com/the-siesta-group/edfio
- FastAPI: Ramírez, S. (2018–2026). *FastAPI: High performance, easy to learn, fast to code, ready for production* [Computer software]. https://fastapi.tiangolo.com/
- LightGBM: Ke, G., Meng, Q., Finley, T., Wang, T., Chen, W., Ma, W., Ye, Q., & Liu, T.-Y. (2017). LightGBM: A highly efficient gradient boosting decision tree. *Advances in Neural Information Processing Systems*, 30, 3146–3154. https://papers.nips.cc/paper/6907-lightgbm-a-highly-efficient-gradient-boosting-decision-tree
- Matplotlib: Hunter, J. D. (2007). Matplotlib: A 2D graphics environment. *Computing in Science & Engineering*, 9(3), 90–95. https://doi.org/10.1109/MCSE.2007.55
- MNE-Python: Gramfort, A., Luessi, M., Larson, E., Engemann, D. A., Strohmeier, D., Brodbeck, C., Goj, R., Jas, M., Brooks, T., Parkkonen, L., & Hämäläinen, M. (2013). MEG and EEG data analysis with MNE-Python. *Frontiers in Neuroscience*, 7, 267. https://doi.org/10.3389/fnins.2013.00267
- NumPy: Harris, C. R., Millman, K. J., van der Walt, S. J., Gommers, R., Virtanen, P., Cournapeau, D., Wieser, E., Taylor, J., Berg, S., Smith, N. J., Kern, R., Picus, M., Hoyer, S., van Kerkwijk, M. H., Brett, M., Haldane, A., del Río, J. F., Wiebe, M., Peterson, P., ... Oliphant, T. E. (2020). Array programming with NumPy. *Nature*, 585(7825), 357–362. https://doi.org/10.1038/s41586-020-2649-2
- Onera: Lupu, A. (2026). *Onera: Interactive Sleep EEG Analysis Suite* (Version 1.0.0) [Computer software]. Zenodo. https://doi.org/10.5281/zenodo.25213522 (Concept DOI for all versions: https://doi.org/10.5281/zenodo.25213521; source: https://github.com/alexandru-lupu-sci/Onera)
- pandas: McKinney, W. (2010). Data structures for statistical computing in Python. *Proceedings of the 9th Python in Science Conference*, 56–61. https://doi.org/10.25080/Majora-92bf1922-00a
- pybv: Appelhoff, S., Brunner, C., Stenner, T., Holdgraf, C. R., Höchenberger, R., Li, A., Alday, P., Pradhan, A., Cutellic, P., Klotzsche, F., Beasley, B., & Oostenveld, R. (2019–2026). *pybv: A lightweight I/O utility for the BrainVision data format* [Computer software]. Zenodo. https://doi.org/10.5281/zenodo.5539451
- SciPy: Virtanen, P., Gommers, R., Oliphant, T. E., Haberland, M., Reddy, T., Cournapeau, D., Burovski, E., Peterson, P., Weckesser, W., Bright, J., van der Walt, S. J., Brett, M., Wilson, J., Millman, K. J., Mayorov, N., Nelson, A. R. J., Jones, E., Kern, R., Larson, E., ... van Mulbregt, P. (2020). SciPy 1.0: Fundamental algorithms for scientific computing in Python. *Nature Methods*, 17(3), 261–272. https://doi.org/10.1038/s41592-019-0686-2
- YASA: Vallat, R., & Walker, M. P. (2021). An open-source, high-performance tool for automated sleep staging in Python. *eLife*, 10, e70092. https://doi.org/10.7554/eLife.70092

### Sleep Staging Standards, File Specifications, and Inter-Rater Reliability
- Berry, R. B., Quan, S. F., Abreu, A. R., Bibbs, M. L., DelRosso, L., Harding, S. M., Mao, M.-M., Plante, D. T., Pressman, M. R., Troester, M. M., & Vaughn, B. V. (2020). *The AASM manual for the scoring of sleep and associated events: Rules, terminology and technical specifications* (Version 2.6). American Academy of Sleep Medicine.
- Cohen, J. (1960). A coefficient of agreement for nominal scales. *Educational and Psychological Measurement*, 20(1), 37–46. https://doi.org/10.1177/001316446002000104
- Iber, C., Ancoli-Israel, S., Chesson, A. L., & Quan, S. F. (2007). *The AASM manual for the scoring of sleep and associated events: Rules, terminology and technical specifications* (1st ed.). American Academy of Sleep Medicine.
- Kemp, B., & Oliván, J. (2003). European data format 'plus' (EDF+), an EDF alike standard format for the exchange of physiological data. *Clinical Neurophysiology*, 114(9), 1755–1761. https://doi.org/10.1016/S1388-2457(03)00123-8
- Pernet, C. R., Appelhoff, S., Gorgolewski, K. J., Flandin, G., Phillips, C., Delorme, A., & Oostenveld, R. (2019). EEG-BIDS, an extension to the brain imaging data structure for electroencephalography. *Scientific Data*, 6, 103. https://doi.org/10.1038/s41597-019-0104-8
- Rechtschaffen, A., & Kales, A. (Eds.). (1968). *A manual of standardized terminology, techniques and scoring system for sleep stages of human subjects* (NIH Publication No. 204). U.S. Government Printing Office.
- Silber, M. H., Ancoli-Israel, S., Bonnet, M. H., Chokroverty, S., Grigg-Damberger, M. M., Hirshkowitz, M., Kapen, S., Keenan, S. A., Kryger, M. H., Penzel, T., Pressman, M. R., & Iber, C. (2007). The visual scoring of sleep in adults. *Journal of Clinical Sleep Medicine*, 3(2), 121–131. https://doi.org/10.5664/jcsm.26814

### Signal Processing, Spectral Parameterization, and Scalp Topography
- Donoghue, T., Haller, M., Peterson, E. J., Varma, P., Sebastian, P., Gao, R., Noto, T., Lara, A. H., Wallis, J. D., Knight, R. T., Shestyuk, A., & Voytek, B. (2020). Parameterizing neural power spectra into periodic and aperiodic components. *Nature Neuroscience*, 23(12), 1655–1665. https://doi.org/10.1038/s41593-020-00744-x
- Perrin, F., Pernier, J., Bertrand, O., & Echallier, J. F. (1989). Spherical splines for scalp potential and current density mapping. *Electroencephalography and Clinical Neurophysiology*, 72(2), 184–187. https://doi.org/10.1016/0013-4694(89)90180-6
- Welch, P. D. (1967). The use of fast Fourier transform for the estimation of power spectra: A method based on time averaging over short, modified periodograms. *IEEE Transactions on Audio and Electroacoustics*, 15(2), 70–73. https://doi.org/10.1109/TAU.1967.1161901
- Widmann, A., Schröger, E., & Maess, B. (2015). Digital filter design for electrophysiological data—A practical approach. *Journal of Neuroscience Methods*, 250, 34–46. https://doi.org/10.1016/j.jneumeth.2014.08.002

### Sleep Micro-Architecture, Ocular REM Detection, Dreaming, Connectivity, and Circular Statistics
- Agarwal, R., Takeuchi, T., Laroche, S., & Gotman, J. (2005). Detection of rapid-eye movements in sleep studies. *IEEE Transactions on Biomedical Engineering*, 52(8), 1390–1396. https://doi.org/10.1109/TBME.2005.851512
- Berens, P. (2009). CircStat: A MATLAB toolbox for circular statistics. *Journal of Statistical Software*, 31(10), 1–21. https://doi.org/10.18637/jss.v031.i10
- Canolty, R. T., Edwards, E., Dalal, S. S., Soltani, M., Nagarajan, S. S., Kirsch, H. E., Berger, M. S., Barbaro, N. M., & Knight, R. T. (2006). High gamma power is phase-locked to theta oscillations in human neocortex. *Science*, 313(5793), 1626–1628. https://doi.org/10.1126/science.1128115
- Carrier, J., Viens, I., Poirier, G., Robillard, R., Lafortune, M., Vandewalle, G., Martin, N., Barakat, M., Paquet, J., & Filipini, D. (2011). Sleep slow wave changes during the middle years of life. *European Journal of Neuroscience*, 33(4), 758–766. https://doi.org/10.1111/j.1460-9568.2010.07543.x
- Lacourse, K., Delfrate, J., Beaudry, J., Peppard, P., & Warby, S. C. (2019). A sleep spindle detection algorithm that emulates human expert spindle scoring. *Journal of Neuroscience Methods*, 316, 3–11. https://doi.org/10.1016/j.jneumeth.2018.08.014
- Massimini, M., Huber, R., Ferrarelli, F., Hill, S. L., & Tononi, G. (2004). The sleep slow oscillation as a traveling wave. *The Journal of Neuroscience*, 24(31), 6862–6870. https://doi.org/10.1523/JNEUROSCI.1318-04.2004
- Siclari, F., Baird, B., Perogamvros, L., Bernardi, G., LaRocque, J. J., Riedner, B., Boly, M., Postle, B. R., & Tononi, G. (2017). The neural correlates of dreaming. *Nature Neuroscience*, 20(6), 872–878. https://doi.org/10.1038/nn.4545
- Vinck, M., Oostenveld, R., van Wingerden, M., Battaglia, F., & Pennartz, C. M. A. (2011). An improved index of phase-synchronization for electrophysiological data in the presence of volume-conduction, noise and sample-size bias. *NeuroImage*, 55(4), 1548–1565. https://doi.org/10.1016/j.neuroimage.2011.01.055
- Yetton, B. D., Niknazar, M., Duggan, K. A., McDevitt, E. A., Whitehurst, L. N., Sattari, N., & Mednick, S. C. (2016). Automatic detection of rapid eye movements (REMs): A machine learning approach. *Journal of Neuroscience Methods*, 259, 72–82. https://doi.org/10.1016/j.jneumeth.2015.11.015
- Zar, J. H. (1999). *Biostatistical analysis* (4th ed.). Prentice Hall.

### Signal Complexity and Autonomic Physiology
- Bandt, C., & Pompe, B. (2002). Permutation entropy: A natural complexity measure for time series. *Physical Review Letters*, 88(17), 174102. https://doi.org/10.1103/PhysRevLett.88.174102
- Ferri, R., Rundo, F., Manconi, M., Plazzi, G., Bruni, O., Oldani, A., Ferini-Strambi, L., & Zucconi, M. (2010). Improved computation of the atonia index in normal controls and patients with REM sleep behavior disorder. *Sleep Medicine*, 11(9), 947–949. https://doi.org/10.1016/j.sleep.2010.06.003
- Hjorth, B. (1970). EEG analysis based on time domain properties. *Electroencephalography and Clinical Neurophysiology*, 29(3), 306–310. https://doi.org/10.1016/0013-4694(70)90143-4
- Inouye, T., Shinosaki, K., Sakamoto, H., Toi, S., Ukai, S., Iyama, A., Katsuda, Y., & Hirano, M. (1991). Quantification of EEG irregularity by use of the entropy of the power spectrum. *Electroencephalography and Clinical Neurophysiology*, 79(3), 204–210. https://doi.org/10.1016/0013-4694(91)90138-T
- Lempel, A., & Ziv, J. (1976). On the complexity of finite sequences. *IEEE Transactions on Information Theory*, 22(1), 75–81. https://doi.org/10.1109/TIT.1976.1055501
- Pan, J., & Tompkins, W. J. (1985). A real-time QRS detection algorithm. *IEEE Transactions on Biomedical Engineering*, BME-32(3), 230–236. https://doi.org/10.1109/TBME.1985.325532
- Task Force of the European Society of Cardiology and the North American Society of Pacing and Electrophysiology. (1996). Heart rate variability: Standards of measurement, physiological interpretation, and clinical use. *Circulation*, 93(5), 1043–1065. https://doi.org/10.1161/01.CIR.93.5.1043
- Zhang, Y., Hao, J., Zhou, C., & Chang, K. (2009). Normalized Lempel-Ziv complexity and its application in bio-sequence analysis. *Journal of Mathematical Chemistry*, 46(4), 1203–1212. https://doi.org/10.1007/s10910-008-9512-2

### Visualization and Reporting Standards
- American Psychological Association. (2020). *Publication manual of the American Psychological Association* (7th ed.). https://doi.org/10.1037/0000165-000
- Okabe, M., & Ito, K. (2008). *Color universal design (CUD): How to make figures and presentations that are friendly to colorblind people*. J*FLY, Data Depository for Drosophila Researchers. https://jfly.uni-koeln.de/color/

---

## Appendix A: Source Code Verification Index (v1.0.0)

Every section (`1.1`–`4.5`) maps directly to verified modules, functions, classes, and constants in the `v1.0.0` repository using durable `path/to/file::symbol` identifiers:

| Section | Module / Method | Source File & Symbol(s) |
|---|---|---|
| **1.1** | Suite Launchers & Local Runtime | `pyproject.toml`; `apps/Onera_Hub.py::main`; `apps/Onera_SleepScorer.py`; `apps/Onera_PreAwakening.py`; `apps/Onera_MarkerEditor.py`; `onera_common/server.py::OneraServer`, `LifecycleManager`, `pick_free_port`, `run_standalone_app`; `onera_hub/manager.py::APP_SPECS`, `HubManager`; `onera_hub/backend.py`; `onera_hub/instance.py::write_instance_info`, `try_reopen_existing_hub` |
| **1.2** | Shared EEG Ingestion & Mixed-Rate Padding | `onera_common/eeg_shared.py::SUPPORTED_EEG_EXTS`, `get_recording_stem`, `read_raw_eeg`, `get_mixed_edf_record_len`, `safe_get_raw_data`, `natural_sort_key`, `detect_vhdr_metadata`, `read_brainvision_markers`, `extract_recording_events`, `format_hms`, `parse_onera_session_json` |
| **1.3** | Channel Classification & Stage Normalization | `onera_common/eeg_shared.py::STAGE_ORDER`, `_STAGE_ALIASES`, `classify_sleep_channels`, `normalize_stage`, `parse_stage_and_ma`; `onera_scorer/eeg_io.py::AASM_STAGE_MAP`, `RK_STAGE_MAP`; `onera_preawakening/core.py::STAGE_MAP`; `onera_markereditor/scanner.py::parse_stage_and_ma` |
| **1.4** | Local Storage, Path Safety & Reproducibility | `onera_prefs.py::load_prefs`, `get_pref`, `set_prefs`; `onera_common/paths.py::normalize_user_path`, `load_saved_theme`, `save_theme`; `onera_common/path_safety.py::normalize_comparable_path`, `check_dir_writable`, `atomic_write_bytes`, `atomic_write_text`, `check_export_safety`; `onera_scorer/eeg_io.py::build_sidecar_payload` |
| **2.1** | SleepScorer Discovery, Streaming & Cache | `onera_scorer/eeg_io.py::scan_recordings`; `onera_common/eeg_shared.py::read_raw_eeg`, `safe_get_raw_data`, `detect_vhdr_metadata`; `onera_scorer/scoring_pipeline.py::stream_missing_raw_channels`; `onera_scorer/session.py::SessionManager`, `_effective_meas_date`, `_clear_data_cache_locked`, `select_recording`; `onera_scorer/backend.py::scan_dirs`, `select_recording` |
| **2.2** | Scoring & Recording Event Ingestion | `onera_common/eeg_shared.py::extract_recording_events`, `parse_stage_and_ma`, `parse_onera_session_json`; `onera_scorer/eeg_io.py::_assign_parsed_epoch`, `_parse_tsv_scoring`, `_parse_csv_scoring`, `_detect_markers_fs`, `_parse_markers_scoring`, `_parse_txt_scoring`, `parse_saved_scoring_file`, `parse_scoring_upload`, `is_calibration_marker`, `extract_vmrk_events` |
| **2.3** | Selective Re-Referencing & 100 Hz Resampling | `onera_scorer/eeg_io.py::_norm_ch_token`, `_emg_priority`, `compute_channel_defaults`, `_sanitize_nonfinite_1d`, `fast_resample_to_100`; `onera_scorer/scoring_pipeline.py::CH_ORDER_RANK`, `resolve_channel_plan`, `assemble_referenced_channels`; `onera_scorer/session.py::ensure_display_channel` |
| **2.4** | Multi-Electrode YASA Soft-Voting | `onera_scorer/eeg_io.py::MULTI_ELECTRODE_PRESETS`, `_LEGACY_MULTI_ELECTRODE_PRESETS`, `_norm_ch_token`, `resolve_preset_channels`, `align_proba_df`; `onera_scorer/scoring_pipeline.py::resolve_channel_plan`, `run_yasa_consensus_passes` |
| **2.5** | Wake Overrides & Confidence Flagging | `onera_scorer/eeg_io.py::match_marker_intervals`, `compute_wake_overrides`; `onera_scorer/scoring_pipeline.py::build_auto_base_df`; `onera_scorer/session.py::_run_scoring_job` |
| **2.6** | Two-Scorer Consensus & Cohen's $\kappa$ | `onera_scorer/eeg_io.py::compute_inter_rater_metrics`, `format_epoch_overlay`; `onera_scorer/scoring_pipeline.py::build_consensus_base_df`; `onera_scorer/session.py::_compute_consensus_counts_locked`, `accept_consensus_scorer`, `toggle_ma`; `onera_scorer/backend.py::edit_consensus_accept`; `onera_scorer/static/app_setup.js::inferScorerLabels`, `countScoringFileEpochs`; `onera_scorer/static/app_session.js::computeHypnoDerived`, `acceptConsensusScorer` |
| **2.7** | Manual Scoring, Resume & Sidecar State | `onera_scorer/eeg_io.py::_read_sidecar_summary`, `discover_saved_scorings`, `build_scored_epochs_df`, `build_sidecar_payload`; `onera_scorer/scoring_pipeline.py::parse_scoring_mode`, `build_manual_base_df`, `_extract_sidecar_edits`, `reconcile_auto_resume_edits`; `onera_scorer/session.py::_run_scoring_job`, `apply_stage_edit`, `clear_all_edits`; `onera_scorer/static/app_setup.js::applyYasaConfigFromSidecar`; `onera_scorer/static/app_session.js::advanceAfterMutation` |
| **2.8** | Display Filtering, Caliper & Hypnogram | `onera_scorer/eeg_io.py::MAX_SMOOTH_PTS_PER_EP`, `SMOOTH_RESAMPLE_PTS`, `EMG_BINS_PER_EP`, `prepare_display_waveforms`, `build_hypnogram_events`; `onera_scorer/scoring_pipeline.py::build_channel_meta_entry`, `encode_channel_waveforms_int16`; `onera_scorer/session.py::ensure_display_channel`; `onera_scorer/static/waveforms_render.js::DEFAULT_AMP_SCALE_UV`, `EOG_MIN_AMP_UV`, `isEogChannel`, `resolveEffectiveYlim`, `resolveWaveformSnap`, `drawRulerLoupe`; `onera_scorer/static/waveforms.js::computeRulerPtp`; `onera_scorer/static/hypnogram.js::setSession` |
| **2.9** | Scoring Exports & Publication Hypnograms | `onera_scorer/eeg_io.py::map_stage_for_export`, `map_stage_to_int`, `build_export_content`, `build_sidecar_payload`; `onera_common/path_safety.py::check_export_safety`, `atomic_write_text`; `onera_scorer/session.py::save_export`, `export_hypnogram_image`; `onera_scorer/hypnogram_export.py::_MPL_RENDER_LOCK`, `render_hypnogram_image` |
| **3.1** | Multi-Format Discovery, Pairing & Wake Snap | `onera_preawakening/io_markers.py::_SKIP_ANNOT_SUFFIXES`, `_RAW_EXT_PRIORITY`, `_norm_pair_stem`, `_classify_marker_file`, `detect_marker_fs`, `detect_raw_fs`, `scan_marker_label_counts_fast`, `read_session_markers`, `get_raw_marker_offset_sec`, `scan_sessions`, `_pair_raw`, `snap_awakenings_to_wake_onset`; `onera_preawakening/dsp_core.py::resolve_effective_marker_fs`; `onera_preawakening/session.py::update_target_params` |
| **3.2** | Macro-Architecture & Pre-Awakening Stages | `onera_preawakening/core.py::STAGE_MAP`; `onera_preawakening/io_markers.py::parse_recording_start_time`, `analyze_sleep_stages`, `compute_whole_night_hypnogram_payload`, `extract_window_stages_and_markers`; `onera_preawakening/session.py::_recompute_stages_and_hypno_locked` |
| **3.3** | Buffer-Padded FIR & Spline Interpolation | `onera_preawakening/core.py::DEFAULT_REF_CANDIDATES`, `get_worker_count`; `onera_preawakening/dsp_core.py::design_composite_fir_kernel`, `apply_fir_oaconvolve_mt`, `normalize_filter_freqs`, `resolve_effective_preprocess_channels`, `resolve_study_preprocess_config`, `build_file_fingerprint`, `PreprocessLRUCache`, `preprocess_awakening_segments`; `onera_preawakening/session.py::sync_preprocess_config` |
| **3.4** | Decoupled 4-Criterion Artifact Rejection | `onera_preawakening/dsp_core.py::_is_leg_emg_channel`, `extract_epoch_metrics`, `ARTIFACT_CRITERIA_SPECS`, `normalize_artifact_config`, `format_disabled_criteria_audit`, `evaluate_artifact_masks`; `onera_preawakening/awakening_pipeline.py::process_awakening_segment`; `onera_preawakening/session.py::_compute_epoch_bundle_locked`, `_evaluate_artifacts_locked` |
| **3.5** | Welch PSD & Bandpower Integration | `onera_preawakening/core.py::CLINICAL_BANDS`, `STANDARD_BANDS`, `filter_valid_bands`, `resolve_selected_bands`, `classify_eeg_region`; `onera_preawakening/dsp_core.py::compute_welch_psd_mt`, `aggregate_psd_uv`, `compute_clean_psd_bundle`, `compute_bandpower_table`, `format_batch_bandpower_df`, `compute_psd_curve_summary`; `onera_preawakening/session.py::_compute_spectral_locked` |
| **3.6** | Aperiodic (1/f) & Gaussian Decomposition | `onera_preawakening/spectral_features.py::_fit_single_spectrum_1f`, `compute_aperiodic_decomposition`; `onera_preawakening/session.py::compute_aperiodic` |
| **3.7** | Pre-Awakening Trajectories & Ratios | `onera_preawakening/core.py::filter_valid_bands`, `build_backward_bin_edges`; `onera_preawakening/spectral_features.py::compute_trajectory_data`; `onera_preawakening/session.py::compute_trajectory` |
| **3.8** | Spindles, SOs, PAC & Micro-Arousals | `onera_preawakening/spectral_features.py::compute_micro_architecture`; `onera_preawakening/extended_analysis.py::_MA_MARKER_RE`, `extract_window_ma_summary`, `_phase_zone_label`, `_rayleigh_p_value`, `compute_so_spindle_coupling`; `onera_preawakening/session.py::compute_micro` |
| **3.9** | REM Density & Phasic-Tonic REM | `onera_preawakening/extended_analysis.py::auto_detect_eog_channels`, `resolve_eog_channels`, `_bandpass_eog_uv`, `_detect_rems_single_channel`, `_detect_rems_from_arrays`, `compute_whole_night_rem_density`, `compute_rem_density`; `onera_preawakening/session.py::compute_rem` |
| **3.10** | Signal Complexity & Entropy Biomarkers | `onera_preawakening/extended_analysis.py::compute_complexity_analysis`; `onera_preawakening/core.py::build_backward_bin_edges`; `onera_preawakening/session.py::compute_complexity`; `onera_preawakening/static/app_modules.js::buildCompTrajDisplayPayload` |
| **3.11** | Hemispheric Asymmetry, AP & Hot Zone | `onera_preawakening/core.py::_CANONICAL_LR_PAIRS`, `detect_lr_pairs`; `onera_preawakening/spectral_features.py::compute_asymmetry_gradients`; `onera_preawakening/extended_analysis.py::_POSTERIOR_HZ_RE`, `_FRONTAL_HZ_RE`, `compute_posterior_hot_zone` |
| **3.12** | Functional Connectivity (`dwPLI²`) | `onera_preawakening/extended_analysis.py::compute_wpli_connectivity`; `onera_preawakening/core.py::CLINICAL_BANDS`, `classify_eeg_region`, `detect_lr_pairs`; `onera_preawakening/session.py::compute_connectivity` |
| **3.13** | Multimodal Autonomic Physiology | `onera_preawakening/extended_analysis.py::auto_detect_physiology_channels`, `_compute_stim_delta`, `compute_physiology_analysis`; `onera_preawakening/session.py::compute_physiology` |
| **3.14** | Scalp Topography (Whole, Dynamic & Split) | `onera_preawakening/topomap.py::build_topomap_interpolator`, `_interpolate_band_grid`, `compute_whole_window_topomap_data`, `build_topo_precomp`, `compute_dynamic_topomap_data`; `onera_preawakening/session.py::get_whole_topomap`, `get_dynamic_topomap`; `onera_preawakening/static/plots_spatial.js::createTopomapStrip`, `createTopoTimeline` |
| **3.15** | Power-Domain STFT Spectrograms | `onera_preawakening/dsp_core.py::compute_stft_spectrogram`; `onera_preawakening/group_analysis.py::compute_compact_stft_linear`; `onera_preawakening/session.py::compute_spectrogram`; `onera_preawakening/static/plots_spatial.js::createSpectrogramChart` |
| **3.16** | Within-Subject, Batch Study & Drill-Down | `onera_preawakening/awakening_pipeline.py::process_awakening_segment`, `populate_within_subject_lazy_module`; `onera_preawakening/group_analysis.py::compute_within_subject_module`, `build_awakening_group_entry`; `onera_preawakening/study_runner.py::STUDY_PHASE1_SHEETS`, `STUDY_DOWNSTREAM_MODULES`, `build_override_audit_str`, `build_export_audit_str`, `build_study_module_cache_key`, `process_single_study_recording`, `compute_study_recording_modules`; `onera_preawakening/core.py::parse_participant_and_night`; `onera_preawakening/session.py::start_study_batch_job`, `enter_study_drilldown`, `commit_study_drilldown`, `_ensure_study_modules_computed`, `_ensure_within_subject_cache_locked` |
| **3.17** | Participant-First Group Analysis | `onera_preawakening/group_analysis.py::_canonical_1020_channel`, `BIOMARKER_DEFS`, `extract_primary_event`, `filter_and_group_items`, `_align_1d_to_grid`, `_rayleigh_p_from_r`, `compute_scalar_stats`, `_aggregate_array_stack`, `aggregate_condition_arrays`, `compute_group_psd`, `compute_group_topomap`, `compute_group_trajectory`, `compute_group_spectrogram`, `compute_group_biomarker`, `compute_group_wpli`, `compute_study_group_figure`; `onera_preawakening/session.py::compute_study_group_figure`, `export_study_group_stats` |
| **3.18** | Publication-Ready APA 7th Figure Export | `onera_preawakening/apa_figures.py::_MPL_RENDER_LOCK`, `APA_COLORS`, `_RC_PARAMS`, `_apply_apa_style`, `_export_figure_bytes`, `render_apa_figure`; `onera_preawakening/backend.py::export_apa_figure`; `onera_preawakening/static/plots_core.js::exportPng` |
| **3.19** | OOXML, Wide Table & Export Path Safety | `onera_preawakening/export_manager.py::sanitize_df_for_csv`, `BATCH_GROUP_LABELS`, `STUDY_SHEET_LABELS`, `resolve_multi_table_export_filename`, `package_multi_table_export`, `package_single_table_export`, `finalize_export_output`; `onera_preawakening/xlsx_writer.py::sanitize_sheet_name`, `_build_worksheet_xml`, `build_multisheet_xlsx_bytes`, `build_single_sheet_wide_xlsx_bytes`; `onera_preawakening/wide_export.py::_clean_var_name`, `_compute_slope_and_delta`, `build_wide_awakening_table`; `onera_common/path_safety.py::check_export_safety`, `atomic_write_bytes`; `onera_preawakening/session.py::_get_export_df_locked`, `check_study_export_safety` |
| **4.1** | BrainVision Fast Scan & 10 Input Formats | `onera_markereditor/scanner.py::SUPPORTED_INPUT_FORMATS`, `FORMAT_LABELS`, `_SYMBOLIC_STAGE_TOKENS`, `_UNAMBIGUOUS_STAGE_TOKENS`, `_SCORING_STATUS_TOKENS`, `_BV_BINARY_SAMPLE_BYTES`, `_STAGE_ALIASES`, `_get_mne`, `_get_read_raw_eeg`, `is_sleep_stage_marker`, `_decode_bv_bytes`, `parse_vhdr_header`, `_resolve_vhdr_companions`, `discover_files`, `_read_bv_markers_list`, `_read_bids_tsv_markers`, `_read_mne_csv_markers`, `read_file_entry`, `_inherit_paired_start_times`, `scan_directory`; `onera_markereditor/session.py::start_scan_job`, `_run_scan_worker` |
| **4.2** | Dual Elapsed/24h Timeline & Selection | `onera_markereditor/static/timeline.js::createTimelineController`, `chooseTimeStep`, `chooseSampleStep`, `formatClockAbsolute`, `formatElapsedClockStyle`, `drawHypnogramOverlay`, `hitTest`; `onera_markereditor/static/app.js::buildColorContext`, `resolveStableColorKey`, `syncHypnogramToggleUi`, `openInstanceBar` |
| **4.3** | Cohort Scoping & 4-Step Edit Precedence | `onera_markereditor/editor.py::apply_marker_edits`; `onera_markereditor/session.py::_resolve_scope_entries`, `preview_edits`; `onera_markereditor/backend.py::RenameRule`, `EditPreviewRequest`; `onera_markereditor/static/app.js::pushUndoSnapshot`, `computeEditedMarkers`, `collectUnvalidatedRenames`, `confirmUnvalidatedRenames` |
| **4.4** | Read-Only Protection & Atomic Chunked Copy | `onera_markereditor/editor.py::_COPY_CHUNK_BYTES`, `format_byte_size`, `estimate_export_size_bytes`, `plan_file_export`, `_evaluate_export_safety`, `validate_export_safety`, `_watch_write_progress`, `_copy_file_atomic`, `export_single_file`; `onera_markereditor/session.py::check_export`, `start_export_job`, `_run_export_worker`; `onera_common/path_safety.py::check_dir_writable`, `atomic_write_text` |
| **4.5** | BrainVision Header Sync & Conversions | `onera_markereditor/editor.py::SUPPORTED_EXPORT_FORMATS`, `_has_eeglabio`, `plan_file_export`, `_resolve_marker_samples`, `serialize_vmrk`, `serialize_markers`, `serialize_bids_tsv`, `_build_mne_annotations`, `serialize_mne_csv`, `_rewrite_vhdr_text`, `export_single_file` |

---

## Appendix B: Suggested Methods Wording (Optional)

*The brief examples below are optional starting points that authors can adapt to their study parameters and journal style. Replace bracketed values with the exact settings used in your run (see exported session sidecars or QC summary tables).*

### Onera SleepScorer

> Sleep was scored in [30 s] epochs according to [AASM (Berry et al., 2020) / R&K (Rechtschaffen & Kales, 1968)] criteria using Onera SleepScorer (v1.0.0; Lupu, 2026). [Cortical EEG channels (e.g., C3, C4) were re-referenced to linked mastoids (M1/M2).] Staging was performed via [automated YASA classification (Vallat & Walker, 2021) with multi-electrode soft-voting consensus across C3 and C4, followed by visual review of epochs below 60% confidence / manual visual scoring / two-scorer consensus review with manual resolution of disagreements (unweighted Cohen's κ = [value]; Cohen, 1960)]. [Epochs preceding Lights Off and epochs falling within awakening report intervals were assigned to Wake.]

### Onera Pre-Awakening

> Whole-night sleep architecture and pre-awakening EEG analyses were performed in Onera Pre-Awakening (v1.0.0; Lupu, 2026) over the [e.g., 10 min] preceding each awakening[, with awakening markers snapped to the nearest physiological Wake onset within 60 s]. Segments were extracted with 20 s edge padding via MNE-Python (Gramfort et al., 2013), [re-referenced to linked mastoids], filtered with a zero-phase composite FIR bandpass filter ([0.3–45 Hz]) and [50 Hz] notch filter, and cropped[, with bad scalp channels repaired via 3D spherical spline interpolation (Perrin et al., 1989)]. Preprocessed segments were divided into non-overlapping [4 s] epochs, and epochs exceeding artifact thresholds (flatline < [0.5 µV], peak-to-peak > [400 µV], voltage step > [50 µV/ms], or chin EMG > [100 µV]) were excluded. For cohort summaries, awakening-level metrics were averaged within each participant before computing between-participant group statistics.

*Optional module sentences (include only those analyses used in your study):*

- **Macro-architecture (§3.2):** Whole-night sleep statistics (TST, SE, SOL, WASO, and stage percentages) were computed from the full-night hypnogram using YASA (Vallat & Walker, 2021).
- **Spectral power (§3.5):** Power spectral density was estimated on clean epochs using Welch's method (4 s Hamming window, 0.25 Hz frequency resolution; Welch, 1967), and [absolute / relative] bandpower was integrated via Simpson's rule across [Clinical Sleep (SWA, theta, alpha, slow/fast spindles, beta) / Standard EEG (delta, theta, alpha, beta, gamma)] bands (Vallat & Walker, 2021).
- **Aperiodic 1/f decomposition (§3.6):** Fixed-mode aperiodic offset and exponent parameters and periodic Gaussian peaks were estimated from clean power spectra over [1–40 Hz] (following Donoghue et al., 2020).
- **Time-course trajectories (§3.7):** Temporal changes approaching awakening were quantified in backward-anchored [60 s] sub-windows together with SWA/Beta (0.5–4 Hz / 15–25 Hz) and Alpha/Theta (8–12 Hz / 4–8 Hz) absolute power ratios.
- **Sleep micro-architecture (§3.8):** Within artifact-free segments, sleep spindles ([12–15 Hz]; Lacourse et al., 2019) and slow oscillations (0.3–1.5 Hz; Massimini et al., 2004; Carrier et al., 2011; Vallat & Walker, 2021) were detected alongside micro-arousal density, and event-locked SO–spindle phase-amplitude coupling was quantified using mean vector length and Rayleigh's uniformity test (Canolty et al., 2006; Zar, 1999; Berens, 2009).
- **REM density and phasic/tonic REM (§3.9):** Rapid eye movements were detected from EOG recordings ([binocular via YASA / single-channel / bipolar H+V]; Agarwal et al., 2005; Yetton et al., 2016; Vallat & Walker, 2021) to compute pre-awakening, 3 s mini-epoch, and whole-night REM density as well as phasic versus tonic REM proportions.
- **Signal complexity (§3.10):** Epoch-wise non-linear complexity and irregularity were quantified via spectral entropy (Inouye et al., 1991), Hjorth activity, mobility, and complexity (Hjorth, 1970), normalized Lempel-Ziv complexity at 100 Hz (Lempel & Ziv, 1976; Zhang et al., 2009), and permutation entropy at 100 Hz (order = 3, delay = 1; Bandt & Pompe, 2002; Vallat, 2021–2026).
- **Regional gradients and Posterior Hot Zone (§3.11):** Spatial power contrasts were quantified via homologous log-power hemispheric asymmetry, anterior-posterior gradients, and the posterior hot-zone high-to-low frequency contrast (20–45 Hz vs. 1–4 Hz; Siclari et al., 2017).
- **Functional connectivity (§3.12):** Inter-electrode phase synchronization was quantified across clean epochs using the debiased squared weighted phase lag index (dwPLI²; Vinck et al., 2011).
- **Multimodal physiology (§3.13):** Auxiliary polysomnography channels were used to extract ECG heart rate and heart rate variability (SDNN and RMSSD; Pan & Tompkins, 1985; Task Force, 1996), chin EMG RMS amplitude, phasic twitch density, and REM atonia index (Ferri et al., 2010), as well as respiratory rate and variability.
- **Topography and spectrograms (§3.14–§3.15):** Spatial bandpower distributions were visualized with cubic-interpolated scalp topographies in MNE-Python (Gramfort et al., 2013), and time-frequency dynamics were summarized with power-domain Hamming STFT spectrograms (Virtanen et al., 2020).

### Onera MarkerEditor

*Optional wording when event markers were inspected, modified, or converted across a dataset:*

> Recording event markers were inspected, edited non-destructively, and exported from [input format] to [output format] using Onera MarkerEditor (v1.0.0; Lupu, 2026). [Where EEG waveforms were converted across formats, export relied on MNE-Python (Gramfort et al., 2013) together with pybv (Appelhoff et al., 2019–2026) for BrainVision output or edfio (The Siesta Group, 2024–2026) for EDF/BDF output.]
