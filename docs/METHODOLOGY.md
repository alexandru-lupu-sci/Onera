# Onera: Methodological and Technical Reference

**Onera** (version `1.0.0`, Python `>=3.13`, BSD 3-Clause License) is an open-source, 100% local desktop and browser suite for sleep electroencephalography (EEG) and polysomnography (PSG) scoring and pre-awakening analysis. The suite consists solely of its unified launcher (**Onera Hub**) and two active analytical applications (**Onera SleepScorer** and **Onera Pre-Awakening**); no discontinued tools remain in the codebase. Every algorithm, parameter default, mathematical formula, unit convention, edge-case guard, and export schema documented below is derived directly from the current source code. For installation and quick-start instructions, see [README.md](../README.md).

---

## Table of Contents

- [1. Suite Architecture and Shared Infrastructure](#1-suite-architecture-and-shared-infrastructure)
  - [1.1 Active Suite Components and Local Runtime Model](#11-active-suite-components-and-local-runtime-model)
  - [1.2 Shared EEG Ingestion and Mixed-Rate Boundary Protection](#12-shared-eeg-ingestion-and-mixed-rate-boundary-protection)
  - [1.3 Physiological Channel Classification and Stage Normalization](#13-physiological-channel-classification-and-stage-normalization)
  - [1.4 Preferences, Session Storage, and Offline-Safe Updates](#14-preferences-session-storage-and-offline-safe-updates)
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
  - [3.19 Tabular, Multi-Sheet OOXML, and Stats-Ready Wide Export Schemas](#319-tabular-multi-sheet-ooxml-and-stats-ready-wide-export-schemas)
- [4. References](#4-references)

---

## 1. Suite Architecture and Shared Infrastructure

Onera runs entirely on the researcher's local machine so sensitive polysomnography recordings never leave local storage. A lightweight Python launcher (**Onera Hub**) manages two independent analytical backends (**Onera SleepScorer** and **Onera Pre-Awakening**) that share common EEG file-reading, channel-typing, and stage-normalization primitives.

### 1.1 Active Suite Components and Local Runtime Model

In plain terms, launching Onera opens a local desktop control panel (**Onera Hub**) that starts each analysis tool on demand inside its own native desktop window or web browser tab, keeping all data processing strictly on `localhost`.

- **Active Application Registry (`apps/`, `onera_hub/manager.py`):**
  - `apps/Onera_Hub.py`: Unified native desktop launcher (`840 × 560` px window, minimum `680 × 520` px) using `pywebview` (`>= 5.4`) backed by a local `FastAPI` (`>= 0.115.0`) and `uvicorn` (`>= 0.34.0`) server.
  - `apps/Onera_SleepScorer.py`: Sleep staging and consensus review (`1380 × 860` px child window, minimum `900 × 600` px).
  - `apps/Onera_PreAwakening.py`: Whole-night macro-architecture and pre-awakening EEG/PSG analysis (`1380 × 860` px child window, minimum `900 × 600` px).
- **Scientific Runtime Stack (`pyproject.toml`):** Python `>= 3.13`, `mne >= 1.13.2`, `yasa >= 0.8.1` (bringing `antropy` for entropy/complexity), `scipy >= 1.17.1`, `numpy >= 2.4.6`, `pandas >= 3.1.1`, `matplotlib >= 3.11.2`, `fastapi >= 0.115.0`, `uvicorn >= 0.34.0`, `python-multipart >= 0.0.20`, `pywebview >= 5.4`.
- **Startup Environment Guards:** Both tools set `MNE_USE_NUMBA=false` prior to importing `mne` to eliminate Numba JIT compilation overhead and packaging conflicts, and `Onera_PreAwakening.py` sets `MPLBACKEND=Agg` so server-side Matplotlib rendering operates headless and thread-safely.
- **Local Loopback Binding & Ephemeral Ports (`onera_common/server.py`):**
  - All HTTP/SSE servers bind exclusively to `127.0.0.1` (`--host 127.0.0.1`) on an OS-assigned ephemeral TCP port (`--port 0` via `socket.bind(("127.0.0.1", 0))`).
  - Child processes spawned by the Hub pass `--host 127.0.0.1 --port <free_port> --no-browser` and are polled at `0.25 s` intervals (HTTP `GET /`, `1.0 s` request timeout) up to a `90.0 s` startup deadline.
  - Static frontend assets and `index.html` are served via `NoCacheStaticFiles` with `Cache-Control: no-store, no-cache, must-revalidate`, `Pragma: no-cache`, and `Expires: 0`.
- **Client-Presence Lifecycle & Auto-Exit:**
  - In standalone browser mode (`--browser` or PyWebView fallback), `GET /api/lifecycle` streams Server-Sent Events (SSE) with `0.25 s` disconnect checks and `5.0 s` heartbeat pings.
  - Once at least one client connects (`ever_connected=True`), disconnecting all clients starts a `5.0 s` grace timer (`grace_seconds = 5.0`) to tolerate page reloads, then polls `has_active_jobs_cb()` every `1.0 s` so running DSP or YASA jobs finish cleanly before setting `server.should_exit = True` (`timeout_graceful_shutdown = 2 s`).
  - In Hub mode, closing a child desktop window terminates its child process (`terminate()` with `3.0 s` wait, escalating to `kill()` with `2.0 s` wait) unless that tool was opened in the external browser.

### 1.2 Shared EEG Ingestion and Mixed-Rate Boundary Protection

EEG files come in many clinical and research formats, and some formats (especially EDF/BDF/GDF) store different channels—such as high-rate EEG alongside slow-rate respiration—at different sampling frequencies. Onera uses one unified reader that opens file headers without loading full signals into memory and protects low-rate channels from boundary distortion when reading short time slices.

- **Unified Raw Reader (`onera_common/eeg_shared.py::read_raw_eeg`):**
  - **BrainVision (`.vhdr`):** `mne.io.read_raw_brainvision(p, preload=preload)`
  - **EDF / EDF+ (`.edf`):** `mne.io.read_raw_edf(p, infer_types=False, preload=preload)`
  - **BioSemi BDF (`.bdf`):** `mne.io.read_raw_bdf(p, infer_types=False, preload=preload)`
  - **MNE FIF (`.fif`, `.fif.gz`):** `mne.io.read_raw_fif(p, allow_maxshield="yes", preload=preload)`
  - **EEGLAB (`.set`):** `mne.io.read_raw_eeglab(p, preload=preload)`, automatically retrying with `preload=True` if lazy header/data access raises an exception.
  - **GDF (`.gdf`):** `mne.io.read_raw_gdf(p, preload=preload)`
  - Passing `infer_types=False` on EDF/BDF prevents MNE's heuristic header parser from overriding Onera's channel classifier (`classify_sleep_channels`). Compound `.fif.gz` stems strip all 7 suffix characters (`get_recording_stem`).
- **Mixed-Rate Lazy EDF/BDF/GDF Boundary Protection (`get_mixed_edf_record_len`, `safe_get_raw_data`):**
  - When `raw.preload` is `False`, MNE resamples lower-rate channels on the fly inside every `get_data()` call. Reading unaligned short slices directly causes filter ringing at slice edges.
  - Onera inspects `raw._raw_extras[0]["n_samps"]` across selected channels; if any picked channel has fewer samples per data record than `max_samp` (`buf_len`), `safe_get_raw_data` pads outward by:
    $$n_{\text{pad\_rec}} = \max\!\left(2,\; \left\lceil \frac{\max(1.0,\; \text{pad\_sec}) \cdot f_s}{L_{\text{rec}}} \right\rceil\right), \qquad \text{default } \text{pad\_sec} = 10.0\text{ s}$$
    aligns `[a_0, a_1)` to integer multiples of the data-record length $L_{\text{rec}}$, reads `[a_0, a_1)`, and returns the exact requested contiguous slice `[:, (s_0 - a_0):(s_1 - a_0)]` in native MNE units (**Volts** for bioelectric channels).
- **Natural Sorting (`natural_sort_key`):** Splits filenames on `(\d+)` so numeric substrings sort numerically before alphabetic substrings (e.g., `S2` before `S10`), case-insensitively.

### 1.3 Physiological Channel Classification and Stage Normalization

Polysomnography channel labels vary widely across laboratories (e.g., `EMG_eye`, `EEG M1`, `C3-M2`, `E1`). Both Onera apps rely on a single deterministic priority hierarchy to separate cortical EEG channels from ocular, muscle, cardiac, respiratory, and auxiliary signals, and a canonical alias table to unify AASM, Rechtschaffen & Kales (R&K), and numeric sleep stage codes.

- **7-Tier Channel Classification Priority (`onera_common/eeg_shared.py::classify_sleep_channels`):**
  Evaluated per channel name in strict top-to-bottom order (`up = ch.upper().strip()`, `up_bare` strips leading `^EEG\s+`):

| Priority | Assigned MNE Type | Matching Rule (First Match Wins) |
|---|---|---|
| 1 | `misc` (Reference) | Exact case-sensitive membership in user-selected `ref_chs`, **or** `up_bare` $\in \{\text{M1}, \text{M2}, \text{A1}, \text{A2}, \text{TP9}, \text{TP10}\}$ |
| 2 | `emg` | Substring in `("EMG", "CHIN", "SUBMENT", "MENTALIS", "TIB", "LEG")` *(checked before EOG so `EMG_eye` stays EMG)* |
| 3 | `eog` | Substring in `("EOG", "LOC", "ROC", "HEOG", "VEOG")`, **or** token regex `(?:^\|[\s_\-])E[12](?:$\|[\s_\-])` |
| 4 | `ecg` | Substring in `("ECG", "EKG", "HEART", "PULSE")` |
| 5 | `resp` | Substring in `("RESP", "FLOW", "AIRFLOW", "NASAL", "ORAL", "THERM", "THOR", "ABDO", "BELT", "EFFORT", "CHEST", "PNEUMO")` |
| 6 | `misc` (Auxiliary) | Substring in `("SNORE", "MIC", "SOUND", "SPO2", "SAO2", "OXIM", "PLETH", "POS", "BODY", "TEMP", "RECTAL", "EVENT", "MARKER", "STATUS", "STIM", "TRIG", "SCR", "EDA", "GSR", "PPG", "LIGHT", "BATT", "ACC", "GYRO", "CPAP", "PRESS")` |
| 7 | `eeg` | Default fallback for all remaining neural channels |

  Because step 1 checks exact equality on `up_bare`, bipolar EEG derivations such as `C3-M2` or `F4-M1` are preserved as `eeg` rather than misclassified as mastoid references.

- **Canonical Sleep Stage Parsing (`parse_stage_and_ma` and `_STAGE_ALIASES`):**
  1. Strips optional leading `^Sleep\s*stage\s*[:\s]+` (case-insensitive).
  2. Detects and strips optional trailing micro-arousal tag `\s*\+\s*MA\s*$` (`has_ma: bool`).
  3. Maps the uppercase stage token via `_STAGE_ALIASES`:

| Canonical Code | Accepted Uppercase Tokens |
|---|---|
| `W` | `W`, `WAKE`, `0` |
| `N1` | `N1`, `S1`, `1` |
| `N2` | `N2`, `S2`, `2` |
| `N3` | `N3`, `S3`, `3` |
| `S4` | `S4`, `4` *(kept distinct in SleepScorer; collapsed to `N3` in Pre-Awakening via `STAGE_MAP`)* |
| `REM` | `REM`, `R`, `5` |
| `ART` | `ART`, `MT`, `MOVEMENT`, `MOVEMENT TIME`, `8` |
| `UNS` | `?`, `UNS`, `UNSCORED`, `-1`, `NAN` |

### 1.4 Preferences, Session Storage, and Offline-Safe Updates

User folders, theme preferences, desktop shortcuts, and software updates are handled locally without touching raw EEG data or user-created files.

- **Atomic Preferences (`onera_prefs.py`):** Stores two-level JSON `{section: {key: value}}` in `.onera_prefs.json` at the repository root, protected by a module `threading.Lock` and written atomically via sibling temporary file + `os.replace`.
- **Three-Way Theme Engine (`onera_common/paths.py`, `ui_common.js`):** Supports `"light"` (default), `"night"`, and `"dark"` (OLED `#000000`) persisted in `.onera_prefs.json` (`hub.theme`) and `localStorage["onera-theme-v2"]`, synchronized bidirectionally between Onera Hub and native child windows (`?theme=` startup query parameter and `window.__oneraApplyTheme`).
- **Runtime Directories:** `.onera_sessions/hub.log` (`pythonw.exe` stdio log), `.onera_sessions/webview_cache/` (persistent WebView2/WebKit storage), `<target_dir>/.onera_sessions/*.onera.json` (scoring sidecars), and `.onera_backups/` (rolling pre-update ZIP backups).
- **Git-Free Updater & Rollback (`scripts/update_onera.py`):**
  - Queries GitHub Releases (`alexandru-lupu-sci/Onera`) over HTTPS using Python's standard library (`3.0–6.0 s` timeouts), strictly validating `https://github.com/` asset URLs and verifying every archive member against zip-slip path traversal before extraction.
  - Maintains up to `MAX_BACKUPS = 3` rolling `ZIP_DEFLATED` backups (`backup-v<ver>-YYYYMMDD-HHMMSS.zip`) allowlisting application code only (`apps`, `assets`, `docs`, `macOS`, `onera_*`, `scripts`, `Windows`, `pyproject.toml`, `uv.lock`, etc.) while excluding `.venv`, `.git`, `.onera_sessions`, `.onera_prefs.json`, and all EEG/marker suffixes.
  - Compares SHA-256 digests of `pyproject.toml` and `uv.lock` before and after apply, invoking `uv sync` (via a detached, self-deleting `.ps1`/`.sh` relaunch script after Hub exits) only when dependencies changed or `force=True`.

---

## 2. Onera SleepScorer: Automated, Manual, and Consensus Sleep Staging

**Onera SleepScorer** (`apps/Onera_SleepScorer.py`, `onera_scorer/`) provides end-to-end 30-second polysomnography staging across four workflows—**Automated (YASA)**, **Manual**, **Resume Session**, and **Two-Scorer Consensus**—paired with a hardware-accelerated waveform and hypnogram review workspace.

### 2.1 Recording Discovery, Chunked Streaming, and Session Caching

Instead of loading multi-gigabyte whole-night recordings into memory upfront, SleepScorer indexes folders lazily by reading only file headers and streams just the channels needed for scoring or display in 10-minute blocks.

- **Recursive Discovery & Deduplication (`onera_scorer/eeg_io.py::scan_recordings`):**
  - Recursively walks the configured raw directory via `os.walk`, pruning hidden directories (`.*`) and hidden files (`.*`).
  - Excludes standalone annotation sidecars matching `("-hypnogram.edf", "_hypnogram.edf", "-annot.fif", "_annot.fif", "-annot.fif.gz", "_annot.fif.gz")` (case-insensitive).
  - Deduplicates recordings sharing the same `(os.path.normcase(parent), stem.lower())` according to strict format priority:
    `1. .vhdr (0) > 2. .edf (1) > 3. .bdf (2) > 4. .fif / .fif.gz (3) > 5. .set (4) > 6. .gdf (5)`
  - Orders entries with `natural_sort_key` and labels root files as `<filename>` and nested/BIDS files as forward-slash relative POSIX paths.
- **Lazy Header Inspection & Clock Start (`onera_scorer/session.py`):**
  - Opens headers with `preload=False` (`read_raw_eeg`). Sampling rate `sfreq_detected` prefers `.vhdr` `SamplingInterval` ($1{,}000{,}000 / \Delta t_{\mu\text{s}}$, converted to `int` when within $10^{-6}\text{ Hz}$ of an integer) over `raw_hdr.info["sfreq"]` (fallback `500.0 Hz`). Estimated epochs: `n_epochs_est = int(duration_sec // 30.0)`.
  - Effective clock start (`_effective_meas_date`) shifts `raw_hdr.info["meas_date"]` by `raw_hdr.first_time` when $|t_0| > 10^{-6}\text{ s}$ (cropped `.fif` support), falling back to the 14-digit timestamp (`%Y%m%d%H%M%S`) of the first BrainVision `New Segment` marker.
- **Chunked Disk Streaming (`onera_scorer/scoring_pipeline.py::stream_missing_raw_channels`):**
  - Streams only channels absent from `data_cache["channels"]` in **`600.0 s` (10-minute) contiguous chunks** (`chunk_samps = max(1, round(600.0 * raw_sf))`) via `safe_get_raw_data` into pre-allocated `float32` RAM arrays (`(len(missing), n_times)` in Volts).
- **Single-Recording Cache & Invalidation (`session.py::data_cache`):**
  - Keyed by `file_key = f"{eeg_path}|{st_mtime_ns}|{st_size}"`. Switching files or modifying the source file clears `channels`, `yasa_passes` (keyed by `(eeg_ch, eog_ch, emg_ch, sorted_refs)`), `disp_channels` (keyed by `(ch, type, round(disp_sfreq, 3), sorted_refs)`), and `wave_cache`.

### 2.2 Scoring and Recording Event Ingestion

SleepScorer reads existing sleep stage files in six formats and extracts recording event markers (lights off, dream-report triggers, stimuli, annotations) while automatically filtering out pre-sleep biocalibration markers and preventing brief stimulus triggers from being mistaken for sleep stages.

- **Scoring File Auto-Detection & Parsing (`eeg_io.py::parse_saved_scoring_file`, `parse_scoring_upload`):**
  Supports `.onera.json` / `.json`, BIDS `.tsv`, `.csv`, `.Markers`, `.vmrk`, and `.txt` (UTF-8 with BOM stripping; default vector `["UNS"] * n_epochs`):
  1. **`.onera.json`:** Parsed via `parse_onera_session_json`; replays `manual_edits` onto `final_stages` and restores `ma_flags`.
  2. **BIDS `.tsv`:** Detected by `.tsv` extension or `\t` header with `onset` + (`trial_type` or `description`). Skips rows with `status == "event"`, blank, or `"n/a"`. Guards against trigger misclassification: rows without a `"Sleep stage"` prefix are skipped if `duration < 15.0 s`, and bare numeric tokens without a `status` column are skipped unless $25.0 \le \text{duration} \le 35.0\text{ s}$. Explicit epoch rows (`has_prefix` or $25.0 \le \text{dur} \le 35.0\text{ s}$) cannot be overwritten by non-explicit rows. Epoch index: `ep_idx = round(onset / 30.0)`.
  3. **`.csv` (two schemas):** *Rich hypnogram CSV* (`epoch` + `stage|stage_int`, 1-based `epoch - 1`); or *MNE annotations CSV* (`onset` + `description|trial_type`), supporting numeric seconds or ISO-8601 timestamps (inferring $t_0$ from `1970-01-01` when `min_ts` is `1970-01-01..02`, else `meas_date`, else `min_ts`, normalizing UTC awareness).
  4. **`.Markers` / `.vmrk`:** Scans the first 30 lines for `Sampling rate: X Hz`, `SamplingInterval: Y ms` ($1000/Y$), or INI `SamplingInterval=Z` $\mu\text{s}$ ($10^6/Z$, fallback `default_fs`). Unescapes `\1` $\to$ `,`, requires `>= 4` CSV fields with `"sleep stage"` in `Type`, and maps 1-based sample position to 0-based epoch via:
     $$\text{ep\_idx} = \operatorname{round}\!\left(\frac{\text{pos} - 1.0}{30.0 \cdot f_{\text{marker}}}\right)$$
  5. **Plain `.txt`:** Tab/comma/whitespace-delimited 1- or 2-column rows (`stage [has_ma]`) assigned sequentially from epoch 0. When a companion `.onera.json` sidecar exists, epochs coded `0` (`W`) are restored to `UNS` or `ART` using the sidecar's `final_stages` to resolve the numeric `0` ambiguity.
  - Out-of-range indices (`< 0` or `>= n_epochs`) are ignored and reported with a warning; short `.txt`/`.tsv`/`.csv` files warn when `n_rows_found < n_epochs`.
- **Unified Recording Events (`eeg_shared.py::extract_recording_events`, `eeg_io.py::extract_vmrk_events`):**
  - For `.vhdr`, resolves companion `.vmrk` (`MarkerFile=` relative path $\to$ `MarkerFile=` basename $\to$ `<stem>.vmrk` $\to$ case-insensitive `.vmrk` stem match).
  - For `.edf`/`.bdf`/`.fif`/`.set`/`.gdf`, extracts embedded `raw_hdr.annotations` (shifted by `raw_hdr.first_time`, clipping negative-onset spans) and merges adjacent BIDS `<bids_base>_events.tsv` or `<stem>_events.tsv` (stripping `_(eeg|ieeg|meg|psg)`), deduplicating on `(Position, Description)`.
  - If the user overrides `fs_marker` on non-`.vhdr` recordings, `Position` and `Length` rescale proportionally (`round((pos - 1) * fs_marker / raw_sf) + 1`).
  - **Calibration & Stage Filtering:** Excludes `Sleep Stage`, `New Segment`, and pre-sleep biocalibration markers matching `eyes?|teeth|blink|calib|biocal` (case-insensitive) from waveform and hypnogram overlays while retaining them for `LightsOff` / Wake-override lookup.
  - Sample positions map to elapsed seconds $t = \max(0, (\text{pos} - 1) / f_{\text{marker}})$, 0-based `ep_idx = floor(t / 30)`, intra-epoch offset `min(30.0, round(t - 30 * ep_idx, 2))`, and continuous 1-based hypnogram coordinate $x_{\text{ep}} = t/30 + 1$.

### 2.3 Selective Re-Referencing, Montage Defaults, and Resampling

Before automated staging or display, SleepScorer detects whether channels are already bipolar-referenced, subtracts user-selected reference electrodes from cortical EEG channels only, preserves native sampling rates for visual inspection, and resamples a dedicated copy to 100 Hz for YASA.

- **Bipolar Detection & Montage Defaults (`eeg_io.py::compute_channel_defaults`):**
  - If all detected EEG candidates contain a hyphen (`all("-" in c for c in eeg_candidates)`), the recording is treated as pre-referenced bipolar and default references are left empty `[]` to prevent double-referencing; otherwise up to two canonical mastoids (`M1`, `M2`, `A1`, `A2`) are pre-selected.
  - Default waveform display montage selects up to 2 EOG leads, canonical AASM EEG leads (`F3, F4, C3, C4, O1, O2` or fallback `Fpz-Cz, Pz-Oz, Cz, Fz` / first 4 EEG), 1 EMG lead (prioritizing `CHIN`/`SUBMENT`/`MENTALIS` over limb leads), 1 ECG lead, and up to 2 respiratory channels.
- **Selective Re-Referencing (`scoring_pipeline.py::assemble_referenced_channels`):**
  - When `len(ref_chs) >= 1`, computes the sample-wise arithmetic mean across finite reference values in `float64`:
    $$\bar{r}[t] = \begin{cases} \dfrac{\sum_{r \in R,\ \text{finite}(x_r[t])} x_r[t]}{\text{count}_{\text{finite}}[t]}, & \text{if } \text{count}_{\text{finite}}[t] > 0 \\ 0.0, & \text{otherwise} \end{cases}$$
  - Casts $\bar{r}[t]$ to `float32` and subtracts it from **`eeg`-typed channels only** (`out[c] = src[c] - r_bar`), leaving `eog`, `emg`, `ecg`, `resp`, and `misc` channels untouched.
- **Resampling Policy (Automated vs. Manual vs. Consensus):**
  - **Display Waveforms (All Modes):** Always kept at the recording's **native sampling rate** (`disp_sfreq = raw_sf`).
  - **YASA Scoring Copy (`eeg_io.py::fast_resample_to_100`):** Required whenever YASA runs (`Auto`, `Resume + YASA`, or `Consensus + YASA`). Rejects recordings with `raw_sf <= 80.0 Hz`. Non-finite samples are median-imputed per channel prior to resampling into a `float64` `mne.io.RawArray` at **100.0 Hz**:
    1. Pass-through if $|f_s - 100.0| \le 10^{-5}\text{ Hz}$.
    2. Integer sampling rates ($|f_s - \operatorname{round}(f_s)| < 10^{-5}$): exact rational polyphase filtering (`scipy.signal.resample_poly`) with `Fraction(100, round(f_s))` (e.g., `500 -> 1/5`, `256 -> 25/64`, `200 -> 1/2`).
    3. Non-integer rates with exact rational match (`Fraction(100/f_s).limit_denominator(20000)` with relative error $< 10^{-8}$ and denominator/numerator $\le 20{,}000$): `resample_poly`.
    4. Arbitrary non-integer fallback: phase-aligned reflect-padded FFT resampling (`scipy.signal.resample`) choosing left/right padding lengths (`<= 250` / `<= 5000` search steps) to align phase at integer sample boundaries, trimming any overshoot to `floor(n_in * 100 / f_s)`.

### 2.4 Automated Multi-Electrode Soft-Voting Consensus (YASA)

Single-electrode staging can be vulnerable to focal artifacts or regional amplitude differences. SleepScorer supports multi-electrode consensus scoring by running YASA's pretrained sleep classifier independently on multiple cortical derivations and averaging their full class-probability distributions before making a final stage decision.

- **Per-Derivation Execution (`scoring_pipeline.py::run_yasa_consensus_passes`):**
  - Each selected cortical EEG channel $m \in \{1, \dots, M\}$ is passed to `yasa.SleepStaging(raw_100, eeg_name=eeg_m, eog_name=eog_ch, emg_name=emg_ch)` using YASA's default LightGBM classifier (without demographic metadata). `eog_ch` and `emg_ch` are validated not to collide with `active_eegs`, `ref_chs`, or each other.
  - Predicted probability tables (`hyp.proba`) are reindexed onto `STAGE_ORDER = ["W", "N1", "N2", "N3", "REM"]` (`fill_value=0.0`, `float64`) and hard predictions (`hyp.hypno`) normalized via `normalize_stage`.
  - If different derivations yield slightly different lengths, all passes are truncated to $N_{\text{ep}} = \min_m T_m$ epochs.
- **Electrode Presets & Canonical Channel Matching (`eeg_io.py::MULTI_ELECTRODE_PRESETS`):**
  - UI presets: `"Central [C3, C4]"` (`["C3", "C4"]`, default when Multi-Electrode is checked), `"Frontal-Central Pair [F3, C4]"` (`["F3", "C4"]`), `"Frontal-Central Quad [F3, F4, C3, C4]"` (`["F3", "F4", "C3", "C4"]`), and `"Custom EEG Channels"`. (Legacy presets such as `"Full AASM 6-Channel [F3, F4, C3, C4, O1, O2]"` remain supported in backend sidecar lookup.)
  - Canonical matching strips modality prefixes `^(?:EEG|EOG|EMG)\s+` and reference suffixes `-(?:M[12]|A[12]|REF|AVG|LE|AR)$` (`_norm_ch_token`), falling back to `[fallback_eeg]` if no preset target matches.
- **Soft-Voting Consensus Formulas:**
  For each 30-second epoch $e$ and stage $k \in \{\text{W}, \text{N1}, \text{N2}, \text{N3}, \text{REM}\}$:
  $$\bar{p}_{e,k} = \frac{1}{M} \sum_{m=1}^{M} p_{m,e,k}$$
  - **Consensus Stage:** $\hat{k}_e = \arg\max_k \bar{p}_{e,k}$, $\hat{y}_e = \text{STAGE\_ORDER}[\hat{k}_e]$.
  - **Confidence (%):** $C_e = \operatorname{round}(100.0 \cdot \bar{p}_{e,\hat{k}_e},\; 1)$.
  - **Inter-Electrode Agreement (%):**
    $$A_e = \operatorname{round}\!\left(\frac{100.0}{M} \sum_{m=1}^{M} \mathbf{1}\!\left\{\hat{y}_{m,e} = \hat{y}_e\right\},\; 1\right)$$
    where $\hat{y}_{m,e}$ is derivation $m$'s hard YASA prediction.
  - **Runner-Up Stage & Decision Margin ($\Delta\%$):** Let $k_{\text{top2}}$ be the highest-probability stage excluding $\hat{k}_e$ (tie-safe via descending `argsort`). Then:
    $$\Delta_e = \operatorname{round}\!\left(100.0 \cdot \left(\bar{p}_{e,\hat{k}_e} - \bar{p}_{e,k_{\text{top2}}}\right),\; 1\right)$$

### 2.5 Wake Interval Overrides and Diagnostic Confidence Flagging

Pre-sleep calibration blocks and experimental awakening or report intervals often contain wake-like or movement artifacts that should automatically be assigned Wake rather than misclassified as sleep. Meanwhile, epochs where the model is uncertain are flagged with clear diagnostic reasons so human scorers only need to inspect ambiguous segments.

- **30-Second Epoch Geometry (`eeg_io.py::compute_wake_overrides`):**
  With `ep_len_samps = round(30.0 * fs_marker)`, epoch $e \in \{0, \dots, N_{\text{ep}}-1\}$ starts at 1-based sample $p_{\text{start}}[e] = 1 + e \cdot L_{\text{ep}}$ and has temporal midpoint ($\ge 50\%$ overlap criterion):
  $$p_{\text{mid}}[e] = p_{\text{start}}[e] + \frac{L_{\text{ep}}}{2}$$
- **`LightsOff` Override:** Auto-detects markers normalizing to `lightsoff`/`lightoff`. Using the first occurrence $p_{\text{LO}}$, every epoch with $p_{\text{mid}}[e] < p_{\text{LO}}$ receives `Forced Wake` (`LightsOff (< label)`), shading $[0,\; (p_{\text{LO}} - 1)/f_{\text{marker}}]$ s across the hypnogram.
- **Ignore Marker Intervals (`match_marker_intervals`):** Auto-seeds Pair #1 with `Start_DreamReport` $\to$ `Stop_DreamReport` if present; users may add unlimited pairs. Events matching the Start and Stop labels are sorted stably by `Position` and paired greedily without nesting (nested starts and unmatched trailing starts or leading stops are ignored). Any epoch satisfying $p_{\text{start\_ev}} < p_{\text{mid}}[e] < p_{\text{stop\_ev}}$ is overridden to `W`.
- **Flagging & Diagnostic Tagging (`scoring_pipeline.py`):**
  - Default confidence threshold: `confidence_thresh = 60.0%` (UI slider `30–99%`, step `1%`). Default `exclude_forced_wake = True`.
  - **Automated Flagging Criterion:** An epoch is flagged (`Is_Flagged = True`) **if and only if** $C_e < \theta$ and not (`exclude_forced_wake` and Wake override active).
  - **Diagnostic Reason Tags (`Flag_Reason`):**
    1. `Forced Wake (<source>)` — Wake override active (exclusive; skips checks 2–6; sets `Base_Status = "Wake Override"`).
    2. `Low Agreement (<A_e>%)` — when $A_e < 80.0\%$.
    3. `Transition (<prev>→<curr>→<next>)` — when either adjacent epoch differs (edge-clamped at $e=0$ and $e=N_{\text{ep}}-1$).
    4. `Narrow Margin (<curr> vs <top2>: Δ<Delta_e>%)` — when $\Delta_e < 15.0\%$.
    5. `N1 Uncertainty` — when $(\hat{y}_e = \text{N1} \text{ or } k_{\text{top2}} = \text{N1})$ and $C_e < \theta$.
    6. `Low Prob (<C_e>%)` — fallback when $C_e < \theta$ and checks 2–5 did not trigger.
    7. `High Confidence` — default when no reason triggers.

### 2.6 Two-Scorer Consensus and Inter-Rater Reliability

When two human experts (or two pipelines) score the same night independently, SleepScorer aligns both hypnograms epoch-by-epoch, quantifies inter-rater reliability using unweighted Cohen's kappa, optionally consults YASA as a third opinion or automatic tie-breaker, and guides the reviewer through every remaining disagreement.

- **Alignment & Disagreement Detection (`scoring_pipeline.py::build_consensus_base_df`):**
  - Loads Scorer 1 and Scorer 2 files onto the recording's `n_epochs` 30 s grid (`"UNS"` for missing epochs).
  - Flags stage disagreements `st_diff = (s1_st != s2_st)` (including one-sided `UNS` and `ART`) and optional micro-arousal disagreements `ma_diff = (i in s1_ma) != (i in s2_ma)` when `flag_ma_diffs=True` (default `False`). Initial `+MA` flags equal the union `s1_ma | s2_ma`.
- **Optional YASA 3rd-Opinion & Auto Tie-Break:**
  - When `consensus_with_yasa=True`, full multi-electrode YASA probabilities and vote summaries populate alongside Scorer 1 and Scorer 2.
  - When `auto_resolve_yasa=True` (default `False`), a stage disagreement `st_diff` is automatically settled to YASA's stage `y_st` (`YASA Tie-Break`) **if and only if** `y_conf` is finite, $C_e \ge \theta$, `y_st` $\in \{s_{1,e}, s_{2,e}\}$, and `y_st != "UNS"`.
  - Unresolved disagreements default initially to Scorer 1's stage (`init_st = s1_st`) and are added to the review jump list. Note that Wake overrides are appended to `Flag_Reason` text in consensus mode without overwriting `init_st`.
- **Inter-Rater Reliability (`eeg_io.py::compute_inter_rater_metrics`):**
  - Evaluated over $n_{\text{ep}} = \min(|S_1|, |S_2|)$ epochs. Pairs where either scorer assigned `"UNS"` are counted in `n_unscored_either` and **excluded** from `agree_pct` and $\kappa$ (though one-sided `UNS` counts in `n_stage_disagree`). **`ART` is included** as a valid categorical label.
  - Over the $N_{\text{both}}$ jointly scored epochs (`pairs`), let $p_o = n_{\text{agree\_both}} / N_{\text{both}}$ be observed agreement (`agree_pct = round(100 * p_o, 1)`) and $L$ be the set of unique stage labels observed in `pairs`. Chance agreement and unweighted Cohen's $\kappa$ (rounded to 3 decimals) are:
    $$p_e = \sum_{\ell \in L} \frac{\#\{s_1 = \ell\}}{N_{\text{both}}} \cdot \frac{\#\{s_2 = \ell\}}{N_{\text{both}}}, \qquad \kappa = \begin{cases} 1.0, & \text{if } p_e \ge 1 - 10^{-12} \text{ and } p_o \ge 1 - 10^{-12} \\ 0.0, & \text{if } p_e \ge 1 - 10^{-12} \text{ and } p_o < 1 - 10^{-12} \\ \dfrac{p_o - p_e}{1 - p_e}, & \text{otherwise} \end{cases}$$
  - *Scope boundary:* Weighted kappa, confusion matrices, and per-stage F1/sensitivity/specificity are not computed in the backend.
- **Resolution Workflow:** Reviewing an epoch with `Accept Scorer 1`, `Accept Scorer 2`, a manual stage edit, or toggling `+MA` (for `+MA`-only conflicts) marks it resolved and advances to the next unresolved epoch when `Auto-Advance` is enabled. On the hypnogram canvas, epochs where `scorer2_stage[i] != final_stage[i]` display Scorer 2's choice as a dashed `[4, 3]` ghost trace.

### 2.7 Manual Scoring, Session Resuming, and Editing State

Researchers can score a night completely from scratch, resume an earlier manual or automated session without losing edit provenance, and navigate rapidly using keyboard shortcuts with unbounded undo support.

- **Manual Mode (`scoring_pipeline.py::build_manual_base_df`):**
  - Computes $N_{\text{ep}} = \lfloor (N_{\text{samples}} / f_{s,\text{raw}}) / 30.0 + 10^{-9} \rfloor$ without resampling or running YASA.
  - Epochs matching `LightsOff` or Ignore Marker intervals initialize to `W`; all others initialize to `UNS` (which populates the `Prev/Next Unscored` jump list).
- **Resuming Sessions (`eeg_io.py::discover_saved_scorings`, `scoring_pipeline.py::reconcile_auto_resume_edits`):**
  - Auto-discovers up to 25 recent scoring files in `output_dir`, `eeg_path.parent`, and `.onera_sessions/` (skipping raw acquisition `.vmrk` files lacking `Sleep Stage` rows).
  - *Resume without YASA (`manual`):* Imports prior stages as a frozen baseline (`Base_Status = "Imported"` or `"Unscored"`).
  - *Resume with YASA (`auto`):* Re-runs YASA and reconciles edits via the companion `.onera.json` sidecar (or, if absent, marks epochs differing from YASA as manual edits), warning if the saved `yasa_config` (`active_eegs`, `eog`, `emg`, `refs`) differs from the current run.
- **Sidecar Session Schema (`.onera_sessions/<stem>.onera.json`):**
  Written alongside disk exports (`build_sidecar_payload`, `eeg_io.py`):
  - `stem`, `recording_id`, `scoring_mode` (`"auto" | "manual" | "consensus"`), `n_epochs`, `fs`
  - `manual_edits` (0-based string index $\to$ canonical stage), `ma_flags` (sorted 0-based epoch list), `final_stages` (full length-`n_epochs` list)
  - `yasa_config`: `{"active_eegs": [...], "eog": ..., "emg": ..., "refs": [...], "thresh": ...}`
  - `consensus_config` *(Consensus mode only)*: `scorer1_label`, `scorer2_label`, `scorer1_file`, `scorer2_file`, `flag_ma_diffs`, `has_yasa`, `auto_resolve_yasa`, `n_yasa_resolved`, `irr`, `stage_diff_indices`, `ma_diff_indices`, `yasa_resolved_indices`.
- **Undo & State Isolation:** Edit maps, `+MA` flags, and an **unbounded** in-memory undo stack are isolated per `session_key = f"{recording_id}__{scoring_mode}"` (no redo stack exists). `Clear All` clears manual edits and undo history while preserving imported `+MA` flags in consensus and resumed-manual sessions.
- **Keyboard Shortcuts & Auto-Advance (`app.js`, `app_session.js`):**

| Key | Action | Notes |
|---|---|---|
| `0` / `1` / `2` / `3` / `5` | Assign `W` / `N1` / `N2` / `N3` / `REM` | Applies to all selected epochs (`S4` is toolbar button-only, no keybinding) |
| `F` | Assign `ART` | Applies to all selected epochs |
| `G` | Toggle `+MA` | Clears iff all selected epochs have `+MA`, else sets all; never auto-advances |
| `X` | Unselect | Clears epoch multi-selection while keeping active epoch focused |
| `←` / `→` | Previous / Next Epoch | Supports key-repeat |
| `↑` / `↓` | Taller / Shorter Amplitude | Steps EEG/EOG display half-scale (`Auto`, `±35..±200 µV`) |
| `Backspace` / `Ctrl+Z` / `Cmd+Z` | Undo | Reverts last stage, `+MA`, or consensus accept action |
| `Esc` | Dismiss Overlay | Closes open modal/menu, clears caliper ruler, or exits fullscreen |

  When `Auto-Advance` is checked (default `True`) and a single epoch's stage is edited, focus advances to `cur + 1` (Manual), the next unresolved epoch with wraparound (Consensus), or the next unedited flagged epoch with wraparound (Auto). Multi-epoch batch edits clear the selection without advancing.

### 2.8 Pre-Filtered Waveform Display, Caliper Tool, and Hypnogram Canvas

To inspect raw sleep waveforms at 60 FPS without loading entire recordings into the browser, the backend pre-filters display channels once, auto-scales amplitudes robustly, compresses dense channels using exact min-max envelopes, and streams 16-bit integer packets over HTTP to dual HTML5 `<canvas>` renderers.

- **Zero-Phase Display Filtering (`eeg_io.py::prepare_display_waveforms`):**
  Signals are converted to $\mu\text{V}$ (except `resp` and `misc`), median-sanitized for non-finite values, filtered in `float64` using zero-phase `scipy.signal.sosfiltfilt` (guard `n_s > 30`; doubles effective roll-off order), and cached in `float32`. **No notch filter** is applied in SleepScorer:
  - **EEG & EOG:** 4th-order Butterworth bandpass, $[0.3,\; \min(35.0,\; f_N - 1.0)]\text{ Hz}$ (when $f_N > 1.5\text{ Hz}$).
  - **EMG:** 4th-order Butterworth bandpass, $[10.0,\; \min(70.0,\; f_N - 1.0)]\text{ Hz}$ (when $f_N > 12.0\text{ Hz}$).
  - **ECG:** 4th-order Butterworth bandpass, $[0.5,\; \min(35.0,\; f_N - 1.0)]\text{ Hz}$ (or 4th-order $0.5\text{ Hz}$ high-pass if $0.6 < f_N \le 1.5\text{ Hz}$).
  - **Resp:** Native units, median-centered, 2nd-order Butterworth bandpass $[0.1,\; \min(2.0,\; 0.45 f_N)]\text{ Hz}$ (when $f_N > 2.2\text{ Hz}$).
  - **Misc:** Native units, median-centered, unfiltered.
- **Robust Percentile Auto-Scaling & Encoding Range (`ylim`, `encodeMax`):**
  Estimated on strided $|x|$ (`stride = 10` when `n_s >= 100`):
  - **EEG / EOG:** `ylim = clip(P92 * 1.25, 50.0, 85.0)` µV (`encodeMax = max(ylim, 300.0)` µV to preserve full headroom during interactive zoom).
  - **EMG:** `ylim = clip(P88 * 1.3, 15.0, 40.0)` µV (`encodeMax = max(ylim, 1e-12)`).
  - **ECG:** `ylim = clip(P99 * 1.3, 100.0, 5000.0)` µV.
  - **Resp / Misc:** `max(1e-9, P98 * 1.35)` (Resp) or `max(1e-9, P99 * 1.3)` (Misc) in native units.
- **Exact Min-Max Envelope Downsampling & Binary Wire Protocol (`session.py`, `scoring_pipeline.py`):**
  - `GET /api/waveforms` serves up to **32 epochs** per request in a 4-byte-aligned binary packet `[uint32 hdr_len][JSON header][Int16 LE blocks]` quantized symmetrically via `clip(rint(x * 32767.0 / encodeMax), -32767, 32767)`.
  - Smooth channels (`eeg`, `eog`, `ecg`, `resp`, `misc`, or low-rate `emg`) transmit `ep_samps + 1` samples (+1 boundary overlap sample), linearly resampled to **6,001 points/epoch** (`SMOOTH_RESAMPLE_PTS = 6000`) when `ep_samps > 7680` ($> 256\text{ Hz}$).
  - High-rate EMG (`ep_samps >= 3600`, i.e., $\ge 120\text{ Hz}$) is compressed into **`1,800` non-overlapping temporal bins** (`3,600` interleaved `[min, max]` points/epoch) via `np.minimum.reduceat` and `np.maximum.reduceat`.
- **Waveform Inspector Canvas & Caliper Tool (`waveforms.js`, `waveforms_render.js`):**
  - Displays `30 s` (default), `60 s`, or `90 s` windows in `1 Col` (default) or `2 Col` layouts, with fixed EEG/EOG half-scales (`Auto`, `±35`, `±50`, `±75`, `±100`, `±150`, `±200 µV`), optional `±37.5 µV` (75 µV peak-to-peak AASM N3 slow-wave) dashed guides, `5 s` sub-epoch gridlines (coarsening to `10 s`), dynamic `+ Channel` addition, track `×` removal, drag-reordering, and continuous horizontal scrubbing with a **`9.0 s` magnetic snap** to 30-second epoch centers.
  - **Caliper / Ruler (`Alt + Left-Drag` or `Ruler` toggle):** Scans exact cached Int16 samples (or min/max envelopes) across the selected span to display duration $\Delta t$ (`s`), equivalent frequency $1/\Delta t$ (shown when $0.005 < \Delta t < 2.0\text{ s}$, i.e., `0.5–200 Hz`), exact Peak-to-Peak (`PTP` in µV when $\Delta t \ge 0.005\text{ s}$), and manual voltage delta $\Delta V$ (when vertical drag $\ge 6\text{ px}$).
- **Hypnogram `<canvas>` Architecture (`hypnogram.js`, `eeg_io.py::build_hypnogram_events`):**
  - Initial viewport spans **240 epochs (~2 hours)** anchored at epoch 1 if initial epoch $\le 180$, else centered on the active epoch; minimum zoom is `10` epochs (`5 min`).
  - Supports cursor-anchored wheel zoom, drag pan, `Box Select` (`Shift + Drag` additive union), and adaptive wall-clock/elapsed ticks from `[30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400]` s.
  - **High-Event Binning (`build_hypnogram_events`):** When $> 250$ events exist, `lights` landmarks and rare markers ($\le 25$ occurrences) remain unbinned while dense repeated markers bin into `~200` epoch intervals (`max(1, n_epochs / 200)`), and vertical event lines thin to `<= 120` lines while preserving all landmarks.
  - **`ART` Visual Inheritance:** Each `ART` epoch inherits the Y-level of the most recent preceding scored non-`ART` epoch (falling back to the first scored epoch, else `W` `4.0`) and renders as a coral (`3.0 px` stroke, minimum `2.5 px` width) segment with square markers. `+MA` flags render in a `9 px` top rail and as stage-line upward carets; per-row `Epoch #` label decluttering (`max(28, text_len * 5.8 + 10)` px spacing) prevents overlaps.

### 2.9 Scoring Export Formats and Publication Hypnogram Figures

Once scoring and review are complete, SleepScorer exports the full night in six standard EEG/sleep formats alongside a session sidecar and publication-ready hypnogram figures. Note that clinical whole-night sleep architecture tables (TST, SE, SOL, WASO) are not computed inside SleepScorer; those are generated by Onera Pre-Awakening.

- **Stage Encoding Table (`eeg_io.py::map_stage_for_export`):**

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

- **6 Supported Text/Tabular Export Formats (`eeg_io.py`, UTF-8, `\n` line endings):**
  1. **BrainVision `.Markers` (`<stem>.Markers`):** Analyzer CSV (`Sampling rate: X Hz, SamplingInterval: Y ms`; columns `Type, Description, Position, Length, Channel`) with `Sleep Stage, Sleep stage <STAGE>[+MA], <pos_1idx>, <len>, All`. Optionally retains original non-stage events (commas converted to `;`).
  2. **BrainVision `.vmrk` (`<stem>.vmrk`):** Standard Version 1.0 INI (`DataFile=<stem>.eeg`, `\1`-escaped commas, `Mk<N>=Sleep Stage,<STAGE>[+MA],<pos_1idx>,<len>,0`), preserving original events and `New Segment` clock timestamps.
  3. **2-Column Numeric `.txt` (`<stem>.txt`):** Headerless tab-separated `<stage_int>\t<0|1_for_MA>`. Writes `ART`/`MT` as `8` and `UNS` as `0` (with `.onera.json` restoring `UNS` vs `W` on reload).
  4. **BIDS Events (`<stem>_events.tsv`):** Tab-separated `onset`, `duration`, `trial_type`, `micro_arousal` (`0`/`1`), `confidence` (`n/a` when absent), `status`; optionally merges original events (`status = Event`, point events `duration = 0.0`). In R&K exports, `trial_type` and stage tokens inside `status` use R&K names (`S1`, `S2`, `S3`, `S4`, `MT`).
  5. **MNE Annotations (`<stem>_annotations.csv`):** Generated via `mne.Annotations(..., orig_time=orig_time_utc).to_data_frame()` (`onset`, `duration`, `description`) with `Sleep stage <STAGE>[+MA]`.
  6. **Rich Hypnogram Table (`<stem>_hypnogram.csv`):** 9-column per-epoch table: `Epoch` (1-based), `Time_Start`, `Time_End`, `Stage`, `Stage_Int`, `Has_MA`, `Confidence_Pct`, `Agreement_Pct`, `Status` (likewise formatting stage labels inside `Status` in AASM or R&K nomenclature).
  - Writing to disk (`POST /api/export/save`) automatically writes `<target_dir>/.onera_sessions/<target_stem>.onera.json`.
- **Publication Hypnogram Image Export (`onera_scorer/hypnogram_export.py`):**
  - Thread-safe OO Matplotlib renderer (`_MPL_RENDER_LOCK`) supporting **Current Theme PNG (300 DPI)** (`<stem>_hypnogram_<theme>.png`), **APA 7th PNG (300 DPI)** (`<stem>_hypnogram_APA7.png`), and **APA 7th Vector SVG** (`<stem>_hypnogram_APA7.svg` with `svg.fonttype="none"` preserving editable text).
  - `9.0 in` wide (`3.45–3.94 in` tall depending on overlays), `Arial`/`Helvetica`/`DejaVu Sans` (`10.5 pt` base), AASM (`N3..W`) or R&K (`S4..W`) Y-axis, contiguous REM highlight (`#D55E00` in APA/light), dotted `ART` horizontal bridge, dual `Elapsed / HH:MM` X-axis when recording start time is known, optional `+MA` top rail, and optional event overlays (thinning dense labels with $> 40$ occurrences when $> 250$ total events exist to $\ge \max(\text{dur\_hr}/60,\; 0.03)\text{ h}$ while preserving all `lights`/awakening landmarks).

---

## 3. Onera Pre-Awakening: Whole-Night and Pre-Awakening EEG Analysis

**Onera Pre-Awakening** (`apps/Onera_PreAwakening.py`, `onera_preawakening/`) isolates user-defined time windows preceding serial or spontaneous awakenings, computes whole-night clinical sleep macro-architecture, cleans EEG/PSG segments through zero-phase FIR filtering, spherical spline interpolation, and four-criterion artifact rejection, and extracts 10 specialized spectral, micro-architectural, ocular, complexity, spatial, connectivity, and autonomic feature families across single recordings, within-subject conditions, and multi-participant cohorts.

### 3.1 Multi-Format Discovery, Pairing, Offset Alignment, and Wake Snapping

Sleep laboratories frequently export scored marker files into separate folders or crop BrainVision exports at Lights Off while keeping raw EEG files uncropped. Pre-Awakening automatically pairs raw EEG files with external or embedded scoring files across nested BIDS or custom directories, aligns cropped timelines back to the raw recording clock, and optionally snaps delayed button-press awakening markers onto the physiological Wake transition.

- **Recursive Discovery & Deduplication (`onera_preawakening/io_markers.py::scan_sessions`):**
  - Scans `data_dir` across all 6 EEG formats using priority `.vhdr (0) > .edf (1) > .bdf (2) > .fif/.fif.gz (3) > .set (4) > .gdf (5)`, skipping hidden files/folders and standalone `-hypnogram.edf`/`-annot.fif` files.
  - Scans `markers_dir` (which defaults to `data_dir` if left blank) across 7 external scoring formats with deduplication priority:
    `1. .Markers (0) > 2. BIDS _events.tsv (1) > 3. MNE .csv (2) > 4. Rich _hypnogram.csv (3) > 5. .txt (4) > 6. .vmrk (5) > 7. .onera.json (6)`
  - Suppresses `.onera_sessions/<stem>.onera.json` sidecars whenever a primary scoring file shares the same stem in the parent folder, and suppresses raw companion `.vmrk` or `*_events.tsv` files already claimed by a primary scoring file while still supporting `.vmrk`-only or embedded-annotation recordings (`marker_format = "embedded"`).
- **6-Tier Marker-to-Raw Pairing Cascade (`_pair_raw`):**
  Strips scoring suffixes (`_events`, `_annotations`, `_hypnogram`, `_scored`, `_scoring`, `_stages`) and BIDS modality tags (`_eeg`, `_ieeg`, `_meg`, `_psg`) to form normalized stems (`_norm_pair_stem`), pairing each marker file to a raw recording in strict order:
  1. Exact `(relative_subdir, raw_stem)` match.
  2. Exact `(relative_subdir, normalized_stem)` match.
  3. Global exact `raw_stem` match (preferring matching immediate parent folder name).
  4. Global `normalized_stem` match (preferring matching `relative_subdir`, then parent folder).
  5. Separator-delimited prefix match (`_`, `-`, `.`, space) in either direction (longest shared normalized prefix wins).
  6. Legacy two-token `_` prefix match (`Participant_Condition_*`).
- **Fast Label Discovery & Sampling Rate Precedence (`scan_marker_file_fast`, `session.py`):**
  - Scans non-stage event labels across primary markers $\to$ companion `.vmrk`/`_events.tsv` $\to$ embedded raw annotations without building full DataFrames.
  - Sampling rate defaults to `detect_marker_fs` $\to$ `detect_raw_fs` $\to$ `500.0 Hz` (`fs_input` UI range `50–10,000 Hz`; Batch Study inserts `ov["fs"]` at highest priority).
- **Cropped-`.Markers` Offset Alignment (`io_markers.py::get_raw_marker_offset_sec`):**
  - When a `.Markers` file is paired with an uncropped companion `.vmrk`, Onera matches shared non-stage anchor descriptions (lowercased, stripping whitespace/`_`/`-`) to compute the non-negative temporal shift $\Delta t_{\text{raw}} \ge 0$ (`s`):
    1. *Unique shared anchors:* Takes the median of $t_{\text{vmrk}} - t_{\text{markers}}$ across labels appearing exactly once in both files (allowing $-0.05\text{ s}$ rounding jitter, clamped $\ge 0.0\text{ s}$).
    2. *Repeated-marker consensus fallback:* Quantizes candidate shifts ($t_v - t_m \ge -0.05\text{ s}$, up to 50 occurrences per label) into `50 ms` buckets, selects the shift maximizing matched markers within $\pm 0.25\text{ s}$ (ties favor smaller shift), and returns $\max(0.0, \text{median}(\text{matched deltas}))$.
  - *EOF Guard (`dsp_core.py`):* If applying $\Delta t_{\text{raw}}$ pushes the final awakening past `raw_max_time + 1.0 s`, $\Delta t_{\text{raw}}$ resets to `0.0 s`.
- **Awakening-to-Wake-Onset Snapping (`io_markers.py::snap_awakenings_to_wake_onset`):**
  - Optional (`snap_to_wake`, default `False`; tolerance default `60.0 s`, UI range `10–300 s`, backend clamp `5–600 s`).
  - Identifies all Wake-bout onset positions (`Stage_YASA == "W"` preceded by non-`W`, or index `0`). For each awakening marker within $\pm \text{max\_snap\_sec}$ of a Wake onset, snaps `Position` to the nearest onset, breaking equidistant ties in favor of the earlier onset ($\le 0$ offset, compensating for delayed experimenter/button-press triggers). Records `Original_Position`, `Wake_Snap_Sec` (rounded to `0.1 s`), and `Wake_Snapped`.

### 3.2 Whole-Night Sleep Macro-Architecture and Pre-Awakening Stage Extraction

Before examining brain activity right before waking up, Pre-Awakening summarizes the entire night's sleep architecture—total sleep time, efficiency, latency, fragmentation, and stage proportions—and profiles the sequence of sleep stages leading up to each awakening.

- **Whole-Night Hypnogram & YASA Sleep Statistics (`io_markers.py::compute_whole_night_hypnogram_payload`):**
  - Reconstructs a uniform 30-second grid from the first to last stage position, filling any gaps with `"UNS"` (guarded by `n_grid <= max(4 * len(raw_stages), 5000)` to reject corrupt outlier positions).
  - Shifts wall-clock start (`New Segment` or `meas_date`) by `offset_hours + raw_offset_sec / 3600` (`parse_recording_start_time`) so 24-hour clock labels align with $t = 0$ on the hypnogram.
  - Computes clinical sleep macro-statistics via `yasa.Hypnogram(stages_list).sleep_statistics()` (rounded to `2` decimals in `stats_df`; durations in **minutes**, efficiencies in **%**):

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

- **Pre-Awakening Stage & Event Extraction (`io_markers.py::analyze_sleep_stages`, `extract_window_stages_and_markers`):**
  - Window duration: default `window_min = 10.0 min` (UI `0.5–180 min`, step `1 min`; backend floor `0.5 min`).
  - Maps stages via `STAGE_MAP` (`S1->N1`, `S2->N2`, `S3/S4->N3`, `R->REM`, `MT/MOVEMENT->ART`, `?->UNS`).
  - Selects 30 s epochs whose 15-second midpoint lies in $(p_{\text{start}}, p_{\text{awake}}]$ (falling back to start positions $[p_{\text{start}}, p_{\text{awake}})$ if empty).
  - **Post-Awakening Contamination Guard:** If `len(epochs_window) > 1` and the final epoch strictly straddles $p_{\text{awake}}$ ($p_{\text{last}} < p_{\text{awake}} < p_{\text{last}} + 30 f_s$) and is scored `W`, `ART`, or `UNS`, that trailing epoch is dropped so post-awakening arousal/report movement does not mask the true pre-awakening sleep stage (`Last Stage at Awakening`).
  - Compresses consecutive identical stages (retaining up to the final 4 transitions), computes tie-joined `Dominant Stage` (`" / "`), and extracts the most recent selected experimental event inside $(\max(p_{\text{prev\_awake}},\; p_{\text{awake}} - \max(W,\; 15\text{ min})),\; p_{\text{awake}}]$ for `Event Type` and `Event Latency (MM:SS)`.

### 3.3 Buffer-Padded Signal Pre-Processing and Spherical Spline Interpolation

Filtering short EEG segments directly can introduce ringing distortions at the start and end edges. Pre-Awakening reads extra 20-second padding buffers around each awakening, caches them in memory so filter adjustments never re-read the hard drive, applies a single mathematical composite linear-phase filter, and repairs bad scalp electrodes using 3D spherical spline interpolation.

- **Buffer Padding & 1.5 GiB RAM Cache (`dsp_core.py::preprocess_awakening_segments`):**
  - Extends each window $[t_{\text{start}}, t_{\text{end}}]$ by **`pad_sec = 20.0 s`** on both ends ($[\max(0, t_{\text{start}} - 20),\; \min(t_{\max}, t_{\text{end}} + 20)]$) and reads once via `safe_get_raw_data` into a 1-entry `float32` RAM cache keyed by `(resolved_path, mtime_ns, size_bytes, bounds)`. If total buffer size exceeds **`1.5 GiB`**, caching is skipped and segments stream directly.
- **Channel Exclusion, Montage & Selective Re-Referencing:**
  - Drops `bad_channels`; classifies remaining leads via `classify_sleep_channels`; attaches MNE's `standard_1020` montage (`match_case=False`, `on_missing="ignore"`).
  - *UI/Backend Default Cutoffs:* `l_freq = 0.3 Hz` (UI `0–50 Hz`, `0` disables high-pass), `h_freq = 45.0 Hz` (UI `1–500 Hz`), `notch_freq = 50.0 Hz` (UI `0–200 Hz`, `0` disables notch), `ref_channels = []` in Single mode (default up to 2 from `("M1", "M2", "A1", "A2", "TP9", "TP10")` on recording load; Batch Study enables `fallback_default_refs=True` when selected refs are absent).
  - Subtracts the finite reference mean in `float64` from both `eeg` channels and reference channels (`seg_all[eeg_pos] -= ref_mean`; `seg_all[ref_pos] -= ref_mean`).
- **Composite Zero-Phase FIR Filtering (`design_composite_fir_kernel`, `apply_fir_oaconvolve_mt`):**
  - Non-finite (`NaN`/`Inf`) samples are temporarily imputed with the channel's finite median prior to FFT convolution so NaNs cannot smear across epochs, while the original crop mask `seg_raw._onera_nonfin_mask` is preserved for downstream artifact rejection.
  - Designs **one odd-length linear-phase `firwin` composite kernel** per channel group via `mne.filter.create_filter` and `scipy.signal.oaconvolve`:
    - **EEG & EOG:** Bandpass $[l_{\text{freq}},\; h_{\text{freq}}]$ (defaults `0.3–45.0 Hz`) convolved with harmonic powerline band-stop notches at $k \cdot f_{\text{notch}} < f_N$ (`notch_widths = f / 200.0`, `trans_bandwidth = 1.0 Hz`, `l_trans_bandwidth = h_trans_bandwidth = 0.5 Hz`).
    - **EMG:** Bandpass $[10.0,\; \min(90.0,\; f_N - 1.0)]\text{ Hz}$ (applied when upper bound $> 15.0\text{ Hz}$) convolved with harmonic notches.
    - **ECG / Resp / Misc:** Unfiltered in this step (processed later by dedicated physiological filters).
  - Applies symmetric reflect padding (`pad = len(kernel) - 1`, centered at `start = pad - pad // 2`) in `float64` via `oaconvolve`, multithreaded across channels with `ThreadPoolExecutor(max_workers=min(os.cpu_count() or 4, 8))` when `n_ch >= 4` (falling back to MNE `filter_data`/`notch_filter` if `n_times < len(kernel)`).
- **Post-Filter Cropping, Spherical Spline Interpolation & Validation PSD:**
  - Crops the `20 s` buffers into an `mne.io.RawArray` in Volts.
  - Requested `interp_channels` are repaired via `seg_raw.interpolate_bads(reset_bads=True, mode="accurate")` **only** if the channel is classified `eeg`, has finite non-zero `standard_1020` coordinates, and $\ge 3$ good localized EEG channels remain; channels failing these checks or throwing interpolation errors are dropped cleanly. Successfully interpolated channels clear their `_onera_nonfin_mask` entries.
  - When `compute_validation_psd=True`, computes Awakening #1's post-rereference vs. post-filter EEG PSD (`0–60 Hz`, `nperseg = min(2048, T)`, `noverlap = 0`, dB re $1\text{ }\mu\text{V}^2/\text{Hz}$).

### 3.4 Decoupled Four-Criterion Artifact Rejection

Rather than discarding entire recordings because of brief movement or muscle bursts, Pre-Awakening slices each awakening into short epochs and flags contaminated epochs using four objective signal-quality rules. Metric extraction and Welch PSDs are cached upfront so adjusting rejection sliders updates results in under a millisecond.

- **Stage 1 — Non-Overlapping Epoch Extraction (`dsp_core.py::extract_epoch_metrics`):**
  - Slices the preprocessed awakening into contiguous non-overlapping epochs of duration `ep_dur` (default `4.0 s`; UI slider `2–30 s`, step `1 s`), dropping any trailing partial epoch ($n_{\text{ep}} = \lfloor n_{\text{times}} / \operatorname{round}(\text{ep\_dur} \cdot f_s) \rfloor$).
  - **Tibial / Leg EMG Exclusion:** EMG channels containing `"TIB"` or `"LEG"` are excluded from `emg_picks` so periodic limb movements do not discard clean scalp EEG epochs.
  - Propagates `seg_raw._onera_nonfin_mask` by setting `eeg_ptp`, `eeg_step`, and `emg_ptp` to `NaN` for any epoch containing a non-finite sample on that channel.
  - Computes per-epoch Welch PSDs once across all epochs (`epoch_cache_bundle`, in $\mu\text{V}^2/\text{Hz}$).
- **Stage 2 — Vectorized 4-Criterion Exclusive Rejection (`dsp_core.py::evaluate_artifact_masks`):**
  Evaluated across all `(n_ep, n_ch)` arrays (thresholds converted from $\mu\text{V}$ / $\mu\text{V/ms}$ to Volts / Volts per sample) in **strict exclusive priority order**:

| Priority | Criterion | Condition (Rejected if ANY channel satisfies) | Default (UI Range, Step) |
|---|---|---|---|
| 1 | **Min Amplitude (Flatline)** | $\text{PTP}_{\text{EEG}} < V_{\text{flat}}$ (finite samples) | `0.5 µV` (`0.1–2.0 µV`, `0.1`) |
| 2 | **Max Amplitude (PTP)** | $\text{PTP}_{\text{EEG}} > V_{\text{ptp}}$ **or** non-finite EEG (`NaN`/`Inf`) | `400 µV` (`100–1000 µV`, `25`) |
| 3 | **Voltage Step** | $\max_t |x[t+1] - x[t]| > S_{\max} \cdot \frac{1000}{f_s}$ (finite samples) | `50 µV/ms` (`10–100 µV/ms`, `5`) |
| 4 | **EMG Activity** | $\text{PTP}_{\text{EMG}} > V_{\text{emg}}$ **or** non-finite EMG (`NaN`/`Inf`) | `100 µV` (`20–300 µV`, `10`) |

  - `drop_counts` and `criterion_chan_counts` report mutually exclusive epoch/channel counts in priority order so per-criterion channel totals reconcile with total rejected epochs, while `chan_fail_counts` tracks non-exclusive per-channel failure totals for diagnostic ranking.
  - Clean indices slice directly into `clean_psd_bundle` (`psd_uv` of shape `(n_clean, n_eeg, n_freqs)` in $\mu\text{V}^2/\text{Hz}$) with zero recomputed FFTs, recording rejected relative-minute intervals `[(i*ep_dur)/60 - total_dur_min, ((i+1)*ep_dur)/60 - total_dur_min]`.

### 3.5 Welch Power Spectral Density (PSD) and Bandpower Integration

Once artifactual epochs are removed, Pre-Awakening quantifies how much electrical power is present in classical EEG frequency bands (such as slow-wave activity, theta, alpha, spindles, beta, and gamma) using Welch's averaged periodogram and Simpson numerical integration.

- **Welch PSD Estimation (`dsp_core.py::compute_welch_psd_mt`, `compute_clean_psd_bundle`):**
  - Window: Hamming (`window="hamming"`), density scaling (`scaling="density"`), multithreaded across `min(cpu_count, 8)` workers when `n_items >= 4`.
  - Window length: `nperseg = min(round(4.0 * sfreq), ep_samps)` (`0.25 Hz` frequency resolution whenever `ep_dur >= 4.0 s`); overlap `int(0.50 * nperseg)` when `nperseg < ep_samps` else `0`.
  - Frequency span: $[0.5,\; \min(45.0,\; h_{\text{freq}})]\text{ Hz}$ (default `0.5–45.0 Hz`); units converted from $\text{V}^2/\text{Hz}$ to **$\mu\text{V}^2/\text{Hz}$** ($\times 10^{12}$).
- **Epoch Aggregation & Bandpower Integration (`aggregate_psd_uv`, `compute_bandpower_table`):**
  - Clean epochs are aggregated per channel by `np.nanmean` (`"Mean across epochs"`, default) or `np.nanmedian` (`"Median across epochs"`).
  - Integrated via composite Simpson's rule (`yasa.bandpower_from_psd`), retaining only bands spanning $\ge 2$ inclusive PSD frequency bins (`core.py::filter_valid_bands`), clipped to `h_freq`.

| Band Preset | Bands & Frequency Bounds (Hz) |
|---|---|
| **Clinical Sleep** *(default)* | `SWA` ($0.5\text{–}4.0$), `Theta` ($4.0\text{–}8.0$), `Alpha` ($8.0\text{–}12.0$), `Slow spindles` ($11.0\text{–}13.0$), `Fast spindles` ($13.0\text{–}15.0$), `Beta` ($15.0\text{–}25.0$) |
| **Standard EEG** | `Delta` ($1.0\text{–}4.0$), `Theta` ($4.0\text{–}8.0$), `Alpha` ($8.0\text{–}12.0$), `Beta` ($12.0\text{–}30.0$), `Gamma` ($30.0\text{–}45.0$) |

- **Absolute vs. Relative Power & Overlap Note:**
  - **Absolute ($\mu\text{V}^2$, default):** Direct Simpson integral within each band.
  - **Relative (`%`):** Divides each band's integral by `TotalAbsPow` (integral across `[min_band_lo, max_band_hi]` of the active preset) and multiplies by `100.0`. Because *Clinical Sleep* includes overlapping *Alpha* ($8\text{–}12\text{ Hz}$) and *Slow spindles* ($11\text{–}13\text{ Hz}$), row sums in relative Clinical Sleep mode can exceed $100\%$.
- **PSD Curve Summary & Regional Rows:**
  - `compute_psd_curve_summary` converts channel PSDs to decibels re $1\text{ }\mu\text{V}^2/\text{Hz}$ via $10 \log_{10}(\max(P, 10^{-12}))$ and reports channel mean $\pm$ population SD (`ddof=0`).
  - Batch Study exports (`format_batch_bandpower_df(..., include_regional_rows=True)`) append arithmetic `Regional Mean` rows (`Frontal`, `Central`, `Parietal`, `Occipital`, `Temporal`, `Other`, plus `Global Mean`) via `classify_eeg_region`.

### 3.6 Aperiodic (1/f) and Periodic Gaussian Decomposition

Raw EEG power mixes broadband background $1/f$-like neural noise (which steepens during deep sleep and flattens during wake/REM) with narrowband oscillatory peaks (such as alpha or sleep spindles). Pre-Awakening separates these two components mathematically so researchers can tell whether a power change reflects a broadband spectral tilt or a true oscillation.

- **Parametric Model (`spectral_features.py::_fit_single_spectrum_1f`, `compute_aperiodic_decomposition`):**
  Implements an in-house FOOOF/specparam-style fixed-mode (no-knee) decomposition in $\log_{10} P$ vs. $\log_{10} f$ space (does not invoke IRASA):
  $$\log_{10} P(f) = b - \chi \log_{10}(f) + \sum_{k=1}^{K} a_k \exp\!\left(-\frac{(f - c_k)^2}{2\sigma_k^2}\right)$$
  where $\chi$ (`Exponent`) is **positive** for decaying $1/f^\chi$ spectra, $b$ (`Offset`) is the $\log_{10}(\mu\text{V}^2/\text{Hz})$ intercept at $1\text{ Hz}$, $a_k$ is peak height in $\log_{10}$ units (`power_db = 10 * a_k`), and FWHM bandwidth is $\text{bw\_hz} = 2.3548\,\sigma_k$ ($2\sqrt{2\ln 2}\,\sigma_k$).
- **Defaults, Bounds & Edge Guards:**
  - Fitting range: `fmin = 1.0 Hz` (UI `0.5–20 Hz`, step `0.5`), `fmax = 40.0 Hz` (UI `10–45 Hz`, step `1`), clamped to $[\max(0.5, f_{\min}),\; \min(f_{\max\_\text{PSD}}, \max(f_{\min} + 4.0, f_{\max}))]$. Requires $\ge 6$ finite positive bins; floors power at `1e-12` $\mu\text{V}^2/\text{Hz}$.
  - Peak constraints: `max_n_peaks = 6`, `min_peak_height = 0.12` $\log_{10}$ units (`1.2 dB`), `bw_limits = (0.5, 6.0) Hz` FWHM ($\sigma \in [\max(0.15, 0.5/2.3548),\; 6.0/2.3548]$).
  - *Notch exclusion note:* No explicit notch-exclusion window is carved out; the default `fmax = 40.0 Hz` sits below 50/60 Hz mains frequencies.
- **4-Stage Optimization Pipeline:**
  1. *Robust Initial Baseline:* OLS seed (`np.polyfit`) refined via `scipy.optimize.least_squares(..., loss="soft_l1", f_scale=0.1)` to resist oscillatory peaks.
  2. *Iterative MAD Peak Extraction:* On the flattened residual `y - ap0`, repeatedly finds peaks exceeding $\max(0.12,\; 1.5 \times 1.4826 \cdot \text{MAD})$ via `scipy.signal.find_peaks`, estimates FWHM at half-maximum, clips $\sigma_k$, and peels each Gaussian (up to 6 peaks).
  3. *Multi-Gaussian Fit & Pruning:* Bounded `least_squares` (`max_nfev=300`) over $[c_k \in [c_0 \pm 2.0\text{ Hz}],\; a_k \in [0.01, \max(2.5 a_0, 1.5)],\; \sigma_k]$; prunes peaks with $a_k < 0.75 \times 0.12 = 0.09$ (`0.9 dB`) or whose optimized center lies within half a frequency bin of the fit-range edges ($f_{\min}$ or $f_{\max}$).
  4. *OLS Refit & Joint Refinement:* Peak-subtracted OLS refit (`np.linalg.lstsq`), followed when $\ge 1$ peak survives by iterative joint bounded `least_squares` (`max_nfev=200`) with $\chi \in [-2.0, 8.0]$ and final pruning at `0.09` $\log_{10}$ units (dropping any boundary-sliding or sub-threshold Gaussian and refitting the aperiodic baseline and remaining peaks).
- **Goodness-of-Fit & Channel-Average Convention:**
  - Reports $R^2 = \operatorname{clip}(1 - \text{SS}_{\text{res}} / \max(\text{SS}_{\text{tot}}, 10^{-12}),\; 0,\; 1)$ and $\text{MAE} = \operatorname{mean}(|y - y_{\text{fit}}|)$ in $\log_{10}$ space, plus parametric `periodic_db = 10 * g_total`.
  - The channel-mean overlay curve uses the **geometric mean** across channels ($10^{\operatorname{mean}(\log_{10} P_c)}$) to match `compute_psd_curve_summary` without Jensen's inequality offset.

### 3.7 Pre-Awakening Time-Course Trajectories and Arousal Ratios

Brain activity often shifts dynamically during the final minutes before waking up. Pre-Awakening divides the pre-awakening window into uniform time bins anchored flush against the moment of awakening so researchers can track rising arousal or deepening slow waves over time.

- **Backward-Anchored Binning (`spectral_features.py::compute_trajectory_data`):**
  - Bin width `bin_sec`: default `60 s` (UI choices `30`, `60`, `120 s`; backend clamp `[15.0, 300.0] s`).
  - Anchors bin edges backward from awakening ($t = 0.0\text{ min}$) across $[-\text{total\_dur\_min},\; 0.0]$ so the final bin always terminates cleanly at $t = 0.0$ (any partial remainder sits at the earliest edge $-\text{total\_dur\_min}$, while negligible leading residuals $< 1.0\text{ s}$ from 1-sample/float remainders are absorbed into the first full bin to avoid zero-width boundary bins).
  - Clean epochs are assigned by midpoint (`ep_center_min`), with an interval-overlap fallback when `ep_dur > bin_w_sec`. Empty bins emit `None` (no temporal smoothing or interpolation across gaps).
- **Bandpower & Fixed Arousal/Depth Ratios:**
  - Averages selected bands arithmetically across user-selected EEG channels (`%` or $\mu\text{V}^2$ using Mean or Median epoch PSD aggregation).
  - **Arousal & Depth Ratios:** Always computed from **absolute power ($\mu\text{V}^2$, `relative=False`)** averaged across selected channels over fixed bands clipped to $f_{\max}$:
    $$\text{SWA/Beta} = \frac{\overline{P}_{0.5\text{–}4\text{ Hz}}}{\overline{P}_{15\text{–}25\text{ Hz}}}, \qquad \text{Alpha/Theta} = \frac{\overline{P}_{8\text{–}12\text{ Hz}}}{\overline{P}_{4\text{–}8\text{ Hz}}}$$
    (rounded to `3` decimals; `None` if denominator $\le 10^{-12}\text{ }\mu\text{V}^2$).

### 3.8 Sleep Micro-Architecture: Spindles, Slow Oscillations, Coupling, and Micro-Arousals

Beyond broadband spectral averages, sleep stability and memory consolidation depend on discrete neural events—sleep spindles, slow oscillations (SOs), and their temporal phase-locking—alongside brief cortical micro-arousals (`+MA`). Pre-Awakening detects these transient waveforms inside artifact-free intervals and measures whether spindles consistently nest into specific phases of the slow oscillation cycle.

- **Clean-Sample Masking (`spectral_features.py::compute_micro_architecture`):**
  - Builds a sample-level binary mask (`clean_hypno == 1` inside clean QC epochs, `0` in rejected epochs and unscreened trailing samples), requiring `clean_dur_min > 0.05 min` (`> 3.0 s` clean EEG). Scales EEG from Volts to $\mu\text{V}$ ($\times 10^6$).
- **Event Detectors (`yasa.spindles_detect`, `yasa.sw_detect`):**
  - **Spindles:** `yasa.spindles_detect(data_uv, sf=sf, ch_names=eeg_names, hypno=clean_hypno, include=(1,), freq_sp=(sp_fmin, sp_fmax))` with UI choices **`12–15 Hz`** (Standard, default) or **`11–16 Hz`** (Broad) and YASA defaults (`freq_broad=(1, 30) Hz`, `duration=(0.5, 2.0) s`, `min_distance=500 ms`, `thresh={"rel_pow": 0.20, "corr": 0.65, "rms": 1.5}`). Reports count, density (`/min` of clean EEG), mean duration (`s`), amplitude ($\mu\text{V}$), and frequency (`Hz`).
  - **Slow Oscillations (SOs):** `yasa.sw_detect(data_uv, sf=sf, ch_names=eeg_names, hypno=clean_hypno, include=(1,), freq_sw=(0.3, 1.5))` using YASA defaults (`dur_neg=(0.3, 1.5) s`, `dur_pos=(0.1, 1.0) s`, `amp_neg=(40, 200) µV`, `amp_pos=(10, 150) µV`, `amp_ptp=(75, 350) µV`). Reports count, density (`/min`), mean PTP ($\mu\text{V}$), frequency (`Hz`), and slope ($\mu\text{V/s}$).
- **SO–Spindle Phase-Amplitude Coupling (`extended_analysis.py::compute_so_spindle_coupling`):**
  - Filters SOs ($0.3\text{–}\min(1.5,\; f_N - 0.5)\text{ Hz}$, `0.2 Hz` FIR transition, 4th-order Butterworth fallback) and sigma activity ($[\max(1.0, sp_{\min}),\; \min(sp_{\max}, f_N - 1.6)]\text{ Hz}$, `1.5 Hz` FIR transition) and computes instantaneous SO phase $\phi(t) \in [-\pi, \pi]$ and sigma amplitude envelope via `scipy.signal.hilbert` padded to `scipy.fft.next_fast_len(n_times)`.
  - On each channel independently, a spindle is classified as **coupled** if its sigma-envelope peak timestamp falls inside any detected SO interval padded by **`±0.25 s`** (`[Start - 0.25, End + 0.25]`).
  - Over $n$ coupled spindles with SO phases $\{\phi_k\}_{k=1}^n$, Mean Vector Length (MVL), preferred phase $\bar{\phi}$, and Zar (1999) / Berens (2009) Rayleigh $p$-value (uncorrected) are:
    $$r = \left|\frac{1}{n} \sum_{k=1}^{n} e^{i\phi_k}\right|, \qquad \bar{\phi} = \operatorname{atan2}\!\left(\sum \sin\phi_k,\; \sum \cos\phi_k\right) \cdot \frac{180}{\pi}$$
    $$R_n = \operatorname{clip}(n r,\; 0,\; n), \qquad p = \operatorname{clip}\!\left(\exp\!\left(\min\!\left(0,\; \sqrt{\max(0,\; 1 + 4n + 4(n^2 - R_n^2))} - (1 + 2n)\right)\right),\; 0,\; 1\right)$$
  - *Edge Cases:* When $n = 1$, `SO_Spindle_MVL` and `Rayleigh_p` are omitted (`None`) because single-event MVL is trivially $1.0$, while `Preferred_SO_Phase_deg` and `Phase_Zone` remain populated. Phase zones map to `"Up-state (0°)"` ($|\bar{\phi}| \le 45^\circ$), `"Down-state (±180°)"` ($|\bar{\phi}| \ge 135^\circ$), `"Down→Up (-90°)"` ($-135^\circ < \bar{\phi} < -45^\circ$), and `"Up→Down (+90°)"` ($45^\circ < \bar{\phi} < 135^\circ$). Global pooled coupling accumulates an 18-bin (`20°`) phase histogram across all channels.
- **Window Micro-Arousals (`extract_window_ma_summary`):** Counts `+MA` tags in `win_stages` (falling back to markers matching `^(?:\+?\s*MA|MICRO[\s_-]?AROUSAL|AROUSAL)$` if zero) and computes `MA_Density_per_min = ma_count / max(0.05, total_dur_min)`.

### 3.9 REM Density and Phasic-Tonic REM Analysis

Rapid eye movements (REMs) are the hallmark of phasic REM sleep and are closely linked to dream vividness and emotional processing. Pre-Awakening automatically selects the best available EOG montage, detects saccadic eye movements within clean intervals, distinguishes active phasic bursts from quiescent tonic periods, and compares pre-awakening density against the rest of the night.

- **4-Tier EOG Auto-Detection (`extended_analysis.py::auto_detect_eog_channels`):**
  1. **Binocular L/R pairs (`montage = "binocular"`):** `LOC`/`ROC`, `EOGL`/`EOGR` (`EOG_L`/`EOG_R`/`LEOG`/`REOG`/`EOG_LEFT`/`EOG_RIGHT`), `E1`/`E2`, or `EOG1`/`EOG2`.
  2. **Horizontal + Vertical (`montage = "bipolar_hv"`):** `HEOG` (or `EOG_H`/`EOG-H`) paired with `VEOG` (`EOG_V`/`V_EOG`); if only horizontal exists, falls back to `"single"`.
  3. **Generic EOG:** `>= 2` leads $\to$ `"binocular"`; `1` lead $\to$ `"bipolar_hv"` if vertical exists else `"single"`.
  4. **Vertical only:** `"single"`; else `"none"`. (Selecting a manual `eog_ch1` while leaving `eog_ch2 = "AUTO"` runs single-channel mode.)
- **Filtering, Detection & Thresholds (`compute_rem_density`):**
  - *Defaults & Ranges:* `min_amp_uv = 50.0 µV` (UI `10–400 µV`, step `5`; backend floor `10.0 µV`), `dur_min = 0.3 s` (UI `0.1–1.5 s`, step `0.05`; floor `0.05 s`), `dur_max = 1.2 s` (UI `0.4–3.0 s`, step `0.1`), `rem_only = True` (`"REM Epochs Only"` vs. `"Full Window"`). Upper amplitude artifact ceiling: `max_amp = max(325.0, 4.0 * min_amp_uv)` $\mu\text{V}$.
  - Filters EOG with a 4th-order zero-phase Butterworth bandpass $[0.5,\; \min(5.0,\; f_N - 0.5)]\text{ Hz}$ (median-centered fallback if $N < 30$ or Nyquist too low).
  - **Binocular (`yasa.rem_detect`):** Evaluates antiphase deflections across both EOG leads (`include=4` on `analysis_mask`, `amplitude=(min_amp_uv, max_amp)`, `duration=(dur_min, dur_max)`), retaining events whose peak lies inside `analysis_mask`.
  - **Single-Channel / Bipolar H+V (`_detect_rems_single_channel`):** Finds peaks on `|filt|` inside `analysis_mask` (`height=(min_amp_uv, max_amp)`, `prominence=0.55 * min_amp_uv`, `distance=round(0.25 * sf)`), expands left/right across same-sign samples up to `dur_max * sf` (breaking at inflection valleys $|x_{\text{next}}| > 1.15 |x_{\text{cur}}|$ once $\ge \lfloor 0.12 f_s \rfloor$ samples past peak), enforces `dur_min <= dur_s <= dur_max` and `rise_slope >= min_amp_uv / max(0.6, dur_max)`. Bipolar H+V runs both leads and deduplicates events $< 0.25\text{ s}$ apart keeping the higher amplitude.
  - *Minimum-Data Gates:* When `rem_only=True`, requires $\ge 29.95\text{ s}$ of scored REM in the window (status `"no_rem"` otherwise); analyzed duration `analyzed_dur_min` must be $\ge 0.02\text{ min}$ (`1.2 s`).
- **Derived Ocular & Phasic/Tonic Metrics:**
  - **REM Density (`/min`):** `rems_count / analyzed_dur_min`.
  - **3-s Mini-Epoch Density (`%`):** Percentage of valid non-overlapping `3.0 s` bins (midpoint inside `analysis_mask`) overlapped by $\ge 1$ REM event.
  - **Phasic vs. Tonic REM (`%`):** Pads each REM event by **`±1.0 s`**, merges padded intervals separated by **`<= 3.0 s`**, and computes `Phasic_REM_Pct = 100 * sum(phasic_mask & analysis_mask) / sum(analysis_mask)` (`Tonic_REM_Pct = 100 - Phasic_REM_Pct`).
  - **Whole-Night REM Baseline (`compute_whole_night_rem_density`):** Lazily reads EOG across merged whole-night REM bouts (`gap <= 5.0 s`, `±5.0 s` IIR padding, decimated by `floor(sf/100)` when `sf > 180 Hz`), returning total REMs/min across the night (`None` if total REM $\le 0.05\text{ min}$).
  - **Stimulus Contrast:** Splits events around the last interior experimental marker (requiring $\ge 0.1\text{ min}$ analyzed data on both sides) into `Stim_Pre_Density`, `Stim_Post_Density`, and `delta_density`.

### 3.10 Signal Complexity and Entropy Biomarkers

Conscious states and dreaming are often accompanied by richer, less predictable cortical dynamics than dreamless slow-wave sleep. Pre-Awakening computes six complementary non-linear complexity and entropy measures per clean epoch and tracks their temporal evolution toward awakening.

- **Per-Epoch, Per-Channel Complexity (`extended_analysis.py::compute_complexity_analysis`):**
  Requires `n_clean > 0`, `ep_samps >= 16`, and $\ge 4$ samples after resampling (multithreaded across channels when `n_ch >= 4` and `n_clean >= 8`).
  1. **Spectral Entropy (`[0, 1]`):** Normalized Shannon entropy of each epoch's clean Welch PSD over $[0.5,\; \min(45.0, h_{\text{freq}}, f_N)]\text{ Hz}$:
     $$p_k = \max\!\left(\frac{\text{PSD}_k}{\max(\sum_j \text{PSD}_j,\; 10^{-24})},\; 10^{-18}\right), \qquad H_{\text{spec}} = -\frac{\sum_{k=1}^{N_f} p_k \log_2 p_k}{\log_2(\max(2,\; N_f))}$$
  2. **Hjorth Activity (`Hjorth_Activity_uV2`, $\mu\text{V}^2$):** Epoch sample variance `np.var(x_uv, ddof=0)`.
  3. **Hjorth Mobility (`Hjorth_Mobility_Hz`, $\text{Hz}$):** `antropy.hjorth_params(x_uv, sf=sf)[0] / (2 * pi)` (converted from $\text{rad/s}$ to $\text{Hz}$).
  4. **Hjorth Complexity (dimensionless):** `antropy.hjorth_params(x_uv, sf=sf)[1]`.
  5. **Lempel-Ziv Complexity (`LZC`, `[0, 1]`):** If $f_s > 100.001\text{ Hz}$, time-domain EEG is first resampled down to **`100 Hz`** via `scipy.signal.resample_poly(..., padtype="line")` (never upsampled if $f_s \le 100\text{ Hz}$) so binary sequence length does not inflate complexity at higher sampling rates. Each epoch is binarized around its median (`sig > median(sig)`) and passed to `antropy.lziv_complexity(..., normalize=True)`.
  6. **Permutation Entropy (`Perm_Entropy`, `[0, 1]`):** Computed on the canonical `100 Hz` signal via `antropy.perm_entropy(sig, order=3, delay=1, normalize=True)` (embedding order $m=3$, lag $\tau=1$, normalized by $\log_2 3!$).
- **Time-Course Trajectory & UI Scaling:**
  - Uses backward-anchored binning (`bin_sec` default `60 s`, UI `30/60/120 s`, clamped `[15, 300] s`), averaging across matching epochs and all EEG channels for `LZC`, `Perm_Entropy`, `Spectral_Entropy`, `Hjorth_Mobility`, and `Hjorth_Complexity` (default visible pills: `LZC`, `Perm_Entropy`, `Spectral_Entropy`).
  - The frontend provides `Raw` (automatically routing `Hjorth_Mobility` and `Hjorth_Complexity` onto a right secondary Y-axis when plotted alongside `[0, 1]` metrics) and `Z-Score` normalization (client-side population SD `ddof=0`, returning `0.0` if $\sigma < 10^{-12}$).

### 3.11 Hemispheric Asymmetry, Anterior-Posterior Gradients, and Posterior Hot Zone

Regional power imbalances—such as frontal alpha asymmetry or posterior high-frequency activation relative to slow waves—reveal localized arousal and dream-related cortical activation. Pre-Awakening quantifies homologous left-right contrasts, anterior-posterior gradients, and a Siclari-inspired Posterior Hot Zone index.

- **Bandpower Inputs (`spectral_features.py::compute_asymmetry_gradients`):**
  Computes **absolute** ($\mu\text{V}^2$) clean bandpower across `SWA` ($0.5\text{–}4\text{ Hz}$), `Theta` ($4\text{–}8\text{ Hz}$), `Alpha` ($8\text{–}12\text{ Hz}$), and `Beta` ($15\text{–}25\text{ Hz}$), clipped to $f_{\max}$ and filtered for $\ge 2$ PSD bins. (UI selector exposes all 4 bands.)
- **Homologous Hemispheric Pairs (`core.py::detect_lr_pairs`):**
  - Matches 23 canonical right-first 10-20/10-10 pairs (`Fp2/Fp1`, `AF4/AF3`, `AF8/AF7`, `F4/F3`, `F6/F5`, `F8/F7`, `FC4/FC3`, `FC6/FC5`, `FT8/FT7`, `C4/C3`, `C6/C5`, `T4/T3`, `T8/T7`, `CP4/CP3`, `CP6/CP5`, `TP8/TP7`, `P4/P3`, `P6/P5`, `P8/P7`, `T6/T5`, `PO4/PO3`, `PO8/PO7`, `O2/O1`), followed by regex `^([A-Za-z]+)(\d+)$` pairing odd (left) with `num + 1` even (right). Unpaired contralateral leads are omitted.
  - **Asymmetry Index:**
    $$\text{Asym}_{R/L}(b) = \ln\!\left(\max(P_R(b),\; 10^{-12})\right) - \ln\!\left(\max(P_L(b),\; 10^{-12})\right)$$
    (positive = Right $>$ Left, rounded to `4` decimals).
- **Anterior–Posterior (AP) Gradients:**
  - Groups leads via case-insensitive regexes: Frontal (`^(Fp|AF|F)\d*z?$`), Occipital (`^O\d*z?$`), Parietal (`^(P|PO)\d*z?$`), and Posterior (union of Occipital and Parietal).
  - Computes `"Frontal vs Occipital"`, `"Frontal vs Parietal"`, and (only when both Occipital and Parietal leads exist) `"Frontal vs Posterior"`:
    $$\text{AP\_Index}(b) = \ln\!\left(\max(\bar{P}_{\text{ant}}(b),\; 10^{-12})\right) - \ln\!\left(\max(\bar{P}_{\text{post}}(b),\; 10^{-12})\right), \qquad \text{AP\_Ratio}(b) = \frac{\bar{P}_{\text{ant}}(b)}{\max(\bar{P}_{\text{post}}(b),\; 10^{-12})}$$
- **Posterior Hot Zone (`extended_analysis.py::compute_posterior_hot_zone`):**
  - Over posterior leads matching `^(?:P|PO|O)\d*z?$`, computes absolute power in `Post_SWA` ($1.0\text{–}\min(4.0, f_{\max})\text{ Hz}$) and `Post_HF` ($20.0\text{–}\min(45.0, f_{\max})\text{ Hz}$), returning:
    $$\text{HotZone\_Index} = \ln\!\left(\max(\overline{\text{Post\_HF}},\; 10^{-12})\right) - \ln\!\left(\max(\overline{\text{Post\_SWA}},\; 10^{-12})\right)$$
    alongside `Frontal_Post_SWA_Ratio` ($\overline{P}_{\text{Frontal, 1–4 Hz}} / \overline{P}_{\text{Post, 1–4 Hz}}$) when frontal leads exist.

### 3.12 Functional Connectivity: Debiased Squared wPLI (dwPLI2)

Volume conduction causes nearby scalp electrodes to pick up identical electrical fields instantaneously, inflating naive coherence measures. Pre-Awakening measures inter-regional phase coupling using the debiased squared Weighted Phase Lag Index (`dwPLI²`), which ignores zero-lag volume conduction and removes finite-sample upward bias.

- **Segmentation & Cross-Spectral Estimation (`extended_analysis.py::compute_wpli_connectivity`):**
  - Requires $\ge 2$ EEG channels, $\ge 1$ clean epoch (`ep_samps >= 16`), and $\ge 4$ clean sub-segments.
  - Inside each clean epoch independently (never crossing rejected epoch boundaries), divides the $\mu\text{V}$ signal into `sub_len = min(round(4.0 * sf), ep_samps)` sub-segments with `50%` overlap (`step = max(1, sub_len // 2)`), subtracts per-segment DC mean, applies a Hanning window, and takes `np.fft.rfft`.
- **Vinck et al. (2011) Eq. 32 Estimator:**
  For cross-spectral imaginary part $I_{ij,m}(f) = \operatorname{Im}\!\left(X_{i,m}(f)\,X_{j,m}^*(f)\right)$ across $N_{\text{seg}}$ clean sub-segments:
  $$\widehat{\text{dwPLI}^2}_{ij}(f) = \begin{cases} \dfrac{\left(\sum_{m=1}^{N_{\text{seg}}} I_{ij,m}(f)\right)^2 - \sum_{m=1}^{N_{\text{seg}}} I_{ij,m}(f)^2}{\left(\sum_{m=1}^{N_{\text{seg}}} |I_{ij,m}(f)|\right)^2 - \sum_{m=1}^{N_{\text{seg}}} I_{ij,m}(f)^2}, & \text{if denominator} > 10^{-20} \\ 0, & \text{otherwise} \end{cases}$$
  - Averaged across frequency bins in each of the 6 *Clinical Sleep* bands (`SWA`, `Theta`, `Alpha` [default in UI], `Slow spindles`, `Fast spindles`, `Beta`, clipped to `h_freq` and excluding Nyquist), symmetrized, diagonal zeroed, and clipped to `[0.0, 1.0]`.
- **Network Summaries (Strict Upper Triangle $i < j$):**
  Reports `Global Mean`, `Frontal-Parietal` mean (pairs connecting `Frontal` and `Parietal` via `classify_eeg_region`), `Inter-Hemispheric` mean (pairs from `detect_lr_pairs`), and `Strongest Pair`. The batch summary DataFrame merges these with Posterior Hot Zone metrics.

### 3.13 Multimodal Autonomic Physiology (ECG-HRV, Chin EMG, and Respiration)

Autonomic shifts in heart rate, heart-rate variability, chin muscle tone/twitches, and breathing rate frequently accompany REM phasic activity and awakenings. Pre-Awakening extracts cardiac, submental EMG, and respiratory time series directly from polysomnography auxiliary channels.

- **Scope & Channel Detection (`extended_analysis.py::compute_physiology_analysis`):**
  Analyzes the full pre-awakening segment (not gated by scalp EEG `clean_ep_mask`, passing `rejected_intervals` solely for timeline shading). Auto-detects `ECG` (`ECG`/`EKG`/`HEART`/`PULSE`), `Chin EMG` (prioritizing `CHIN`/`SUBMENT`/`MENTALIS`, else `EMG` excluding `LEG`/`TIB`/`ARM`), and `Resp` (`RESP`/`FLOW`/`THOR`/`ABDO`/`AIRFLOW`/`BREATH`/`BELT`/`THERM`/`NASAL`/`EFFORT`), or uses manual channel overrides / `"NONE"`.
- **1. Cardiac — ECG & HRV:**
  - Scales Volts $\to \mu\text{V}$, applies 4th-order Butterworth bandpass $[5.0,\; \min(25.0, f_N - 1.0)]\text{ Hz}$ (requires upper bound $> 6.0\text{ Hz}$ and $T > 2.0\text{ s}$).
  - Computes QRS energy envelope via `(diff(ecg_f))^2` convolved with a `0.12 s` boxcar (`mode="same"`), detects candidate peaks (`distance >= 0.35 s`, `prominence >= 0.22 * P95`), locks R-wave polarity across `±0.08 s` (`median(max)` vs. `median(-min)`), refines exact peaks, and enforces a `0.30 s` refractory window keeping the higher amplitude.
  - **RR Artifact Filtering:** Keeps physiological intervals `300 <= RR <= 2000 ms` (`30–200 BPM`) and, when $\ge 3$ valid RRs exist, rejects outliers outside $\pm 25\%$ of a 7-beat centered rolling median. Requires $\ge 2$ clean RR intervals:
    - `Mean_HR_bpm`: `mean(60000 / clean_rr)` (`BPM`, `1` decimal).
    - `HRV_SDNN_ms`: `std(clean_rr, ddof=1)` (`ms`, `1` decimal).
    - `HRV_RMSSD_ms`: $\sqrt{\operatorname{mean}(\Delta \text{RR}_{\text{adj}}^2)}$ computed **strictly across adjacent clean RR intervals** (`clean_rr_mask[:-1] & clean_rr_mask[1:]`, `ms`, `1` decimal; `None` if no adjacent clean pair exists).
    - 5-second HR trace linearly interpolates gaps up to `limit = 2` bins.
- **2. Chin EMG — Tonic RMS, Ferri (2010) REM Atonia Index, and Phasic Twitches:**
  - Scales Volts $\to \mu\text{V}$, applies 4th-order Butterworth bandpass $[10.0,\; \min(90.0, f_N - 1.0)]\text{ Hz}$ plus zero-phase `scipy.signal.iirnotch(Q=30.0)` at fundamental and harmonic powerline frequencies (`notch_freq`, default `50 Hz`) inside $(10\text{ Hz},\; f_N - 1\text{ Hz})$.
  - `Mean_Chin_EMG_RMS_uV`: mean of non-overlapping `1.0 s` RMS bins; `5.0 s` RMS trace for plotting.
  - **Ferri et al. (2010) REM Atonia Index:** Requires $\ge 30$ REM `1 s` bins and $\ge 30$ total `1 s` bins. Rectifies `|emg_f|` in `1 s` bins, subtracts a `60 s` centered rolling-minimum noise floor ($\text{amp} = \max(0,\; \text{rect}_{1\text{s}} - \text{bg}_{\min})$), and evaluates over REM bins:
    $$\text{Atonia Index} = \operatorname{clip}\!\left(\frac{P(\text{amp} \le 1\,\mu\text{V})}{1 - P(1 < \text{amp} \le 2\,\mu\text{V})},\; 0,\; 1\right)$$
    (`None` if denominator $\le 10^{-6}$).
  - **Phasic Muscle Twitches:** Computes `100 ms` non-overlapping RMS bins ($\ge 10$ bins), sets adaptive threshold $\max(3.0 \cdot P_{25},\; P_{25} + 5.0)\,\mu\text{V}$, merges supra-threshold bursts with gaps $< 0.5\text{ s}$ (`<= 5` steps), counts bursts lasting `0.1–5.0 s`, and reports `Twitch_Density_per_min`.
- **3. Respiration:**
  - Kept in **native units** (no $10^6$ scaling); 3rd-order Butterworth bandpass $[0.08,\; \min(0.8, f_N - 0.1)]\text{ Hz}$ (requires upper bound $> 0.15\text{ Hz}$ and $T > 4.0\text{ s}$).
  - Detects breath peaks (`distance >= 1.5 s`, `prominence >= max(1e-12, 0.30*std, 0.22*(P90 - P10))`), retains inter-breath intervals `1.5 <= IBI <= 15.0 s` (`4–40 breaths/min`, $\ge 2$ clean IBIs), and reports `Mean_Breathing_Rate_br_min` (`mean(60 / clean_ibi)`), `Breath_Variability_SD_s` (`ddof=1`), `Resp_Delta_br_min`, and a `10.0 s` trace (`limit = 2` linear interpolation).
- **Pre- vs. Post-Stimulus Deltas:** `_compute_stim_delta` splits each trace around the last interior experimental marker in `(-dur_min + 0.05, -0.05)` min (requiring non-empty finite values on both sides) to report `Stim_Delta = post - pre`.

### 3.14 Scalp Topography (Whole-Window, Dynamic, and Split-Screen)

Scalp topographies project electrode bandpower onto a 2D head map so researchers can inspect spatial patterns across the whole pre-awakening window, scrub through sliding sub-windows over time, or compare brain topography immediately before versus after an experimental stimulus.

- **Montage Eligibility & Clough-Tocher Interpolation (`onera_preawakening/topomap.py`):**
  - Requires **`>= 3` EEG channels** with finite, non-zero 3D `standard_1020` coordinates in `clean_psd_bundle["eeg_info"]`; otherwise returns `status: "skipped"`.
  - Uses MNE's `_get_pos_outlines` and `_GridData(pos, image_interp="cubic", extrapolate="head", border="mean")` on a **`64 × 64`** Cartesian grid (`elliptical mask <= 1.005`), Y-inverted into normalized `[0, 1]` HTML5 Canvas coordinates (`y=0` nose, `y=1` occiput). Non-finite sensor values/pixels impute with the finite channel mean; grid values quantize to Base64 `uint8` with `viridis` colormap (`%` if Relative, else $\mu\text{V}^2$). The frontend renders marching-squares isolines at `[51, 102, 153, 204]` (`20/40/60/80%`).
- **Whole-Window Topomaps (`compute_whole_window_topomap_data`):**
  - Renders `bp_df` per band with independent per-band dynamic `(min, max)` sensor limits (`viridis` for both Absolute and Relative).
- **Time-Resolved Sliding Sub-Windows (`build_topo_precomp`, `compute_dynamic_topomap_data`):**
  - Supported widths `sub_win_sec`: `15`, `30` (default), `60`, `120`, `240 s`. Epochs are included by midpoint (`ep_center_min`), with interval-overlap fallback if empty.
  - **Fixed Scale (default):** Probes **15 evenly spaced sub-windows** across the awakening and locks each band's colorbar to the **2nd–98th percentile** across those 15 windows so outliers do not compress contrast.
  - **Dynamic Scale:** Auto-scales each band to the current window's `(min, max)`.
- **Split-Screen Pre- vs. Post-Stimulus Mode (`compare_stim=True`):**
  - Anchors to the **last** experimental stimulus marker $t_{\text{stim}}$ before awakening (falling back to single-window view with a notice if none exists).
  - Baseline spans $[t_{\text{stim}} - W_{\text{pre}},\; t_{\text{stim}}]$ and Stimulation spans $[t_{\text{stim}},\; t_{\text{stim}} + W_{\text{post}}]$ (default equal widths `sub_win_sec`, adjustable down to `4 s` via timeline dragging; `Lock equal widths` default `True`, overridable via `Shift`/`Alt`).
  - **Strict Non-Straddling Epoch Rule:** Baseline requires `ep_t1_min <= t_stim` and Stimulation requires `ep_t0_min >= t_stim` so epochs straddling stimulus onset never bleed across sides.
  - When `Dynamic Scale` is active in Split-Screen mode, Baseline and Stimulation colorbars are **pair-locked** to the joint `(min, max)` across both windows.

### 3.15 Power-Domain STFT Spectrograms

Time-frequency spectrograms reveal continuous shifts in rhythmic brain activity—such as spindle bursts, alpha intrusions, or gradual slow-wave buildup—across the entire pre-awakening period at fine temporal resolution.

- **Interactive Single-Awakening Spectrogram (`dsp_core.py::compute_stft_spectrogram`):**
  - Extracts selected EEG channels (defaulting to up to 2 of `[F3, F4, C3, C4]` or first EEG) in $\mu\text{V}$ and computes `scipy.signal.spectrogram(..., window="hamming", scaling="density")` per channel (multithreaded when $> 1$ channel, capped at `8` workers).
  - *Parameters:* `win_sec` default `4 s` (UI slider `1–30 s`, step `1 s`), fixed **`87.5%` temporal overlap** (`noverlap = min(round(0.875 * nperseg), nperseg - 1)`), frequency range `0.5` to `fmax` (default `25 Hz`; UI slider `10–45 Hz`, step `1 Hz`).
  - **Linear Power Averaging & Percentile Clipping:** Averages across channels in the **linear power domain** ($\mu\text{V}^2/\text{Hz}$) before converting to decibels:
    $$S_{\text{dB}} = 10 \log_{10}\!\left(\max(\overline{S}_{xx},\; 10^{-12})\right)$$
    Clips visual contrast to the **5th–95th percentiles**, subsamples time columns to `1,600` when $> 1,800$, quantizes to `uint8`, and renders on `<canvas>` with selectable colormaps (`RdBu_r` [default], `viridis`, `inferno`, `magma`, `Spectral_r`, `jet`) plus rejected artifact bands and vertical event markers.
- **Compact Artifact-Masked STFT (`group_analysis.py::compute_compact_stft_linear`):**
  - Used by Batch Study and Within-Subject aggregation: computes `4.0 s` Hamming STFT (`75%` overlap, `0.5–25.0 Hz` in Batch Study / `30.0 Hz` default), masks out any STFT frame whose support $[t - \frac{\text{nperseg}}{2 f_s},\; t + \frac{\text{nperseg}}{2 f_s}]$ overlaps a rejected artifact epoch, and resamples onto a `50 × 120` `float32` linear `µV²/Hz` grid preserving `NaN` holes across rejected spans.

### 3.16 Within-Subject View Scope, Batch Study, and Per-Recording Drill-Down

Analyzing a single awakening is useful for inspection, but sleep studies typically compare multiple awakenings within a night or process dozens of nights across participants. Pre-Awakening offers two scaling layers: an interactive **Within-Subject View Scope** across a single night's awakenings and a **Batch Export / Study Runner** across an entire cohort, complete with per-recording override drill-down and full audit tracking.

- **Within-Subject View Scope (`awakening_pipeline.py::populate_within_subject_lazy_module`, `group_analysis.py::compute_within_subject_module`):**
  - Switches Zone B between **`Single Awakening`**, **`Mean (All)`** (`scope="mean"`, `group_by="overall"`), and **`By Condition`** (`scope="condition"`, `group_by="event"` or `"stage"`).
  - Eagerly builds `within_subject_cache` for `bandpower`, `aperiodic`, `trajectory`, and `asymmetry`, while lazily computing and caching `micro`, `rem`, `complexity`, `connectivity`, `physiology`, and `spectrogram` on first visit (recomputing automatically on parameter changes).
  - Applies `exclude_flagged=False` and `error_bar="sem"` across awakenings (`n_clean > 0` filter for the 8 EEG modules; all awakenings retained for `rem` and `physiology`). For `micro` coupling, pools per-awakening phase counts into an 18-bin histogram and computes count-weighted complex resultant MVL, preferred phase, and Zar (1999) Rayleigh $p$-value.
- **Multi-Subject Batch Study (`study_runner.py`, `session.py`):**
  - **Participant & Night Parsing (`core.py::parse_participant_and_night`):** Checks BIDS entities (`sub-`, `ses-`, `task-`, defaulting night to `"Session 1"`), falling back to non-generic parent directories and cleaned filename tokens (default night `"—"`).
  - **Sequential Execution & Cancellation:** Iterates sequentially across selected recordings on a single background worker thread with cooperative cancellation between recordings (`study_cancel_event`) and **in-memory** storage (`study_results`, `study_overrides`; no on-disk checkpointing).
  - **Sampling Rate Precedence:** `ov["fs"]` $\to$ `detect_marker_fs` $\to$ `detect_raw_fs` $\to$ `global_cfg["fs"]` $\to$ `500.0 Hz`.
  - **QC Flagging & Error Isolation:** Flags any awakening with `n_total == 0`, `n_clean == 0`, `clean_pct < min_clean_pct` (default `20.0%`, clamped `[0, 100]`), or `n_clean < min_clean_epochs` (default `3`, clamped `>= 1`). Exceptions during any recording are isolated (`status = "error"`, synthetic QC row) so remaining participants finish normally.
- **Per-Recording Drill-Down & Sparse Audit Trail (`session.py::enter_study_drilldown`, `commit_study_drilldown`, `study_runner.py::build_override_audit_str`):**
  - Selecting any recording or awakening chip in the QC Matrix loads that recording into Single Recording mode with its overrides applied while protecting `study_global_snapshot`.
  - Committing saves only sparse parameter differences exceeding $10^{-6}$ tolerance against `study_global_snapshot`, reuses preprocessed segments when valid, recomputes that recording, restores global defaults, and writes a `" · "`-joined `Overrides_Applied` string into every exported row.

### 3.17 Participant-First Group Analysis and Anti-Pseudoreplication

When participants contribute different numbers of awakenings (for example, 2 awakenings for Participant A and 10 for Participant B), pooling all awakenings directly violates statistical independence and allows prolific participants to dominate group averages (pseudoreplication). Pre-Awakening's Group Figures Studio prevents this by collapsing awakenings within each participant first before calculating cohort summaries.

- **Two-Stage Anti-Pseudoreplication Hierarchy (`group_analysis.py::aggregate_condition_arrays`, `compute_group_biomarker`):**
  1. **Stage 1 (Within-Participant Collapse):** Within each condition $c$, all eligible awakenings belonging to participant $p$ (identified by `participant`, fallback `recording_key`) are collapsed via unweighted elementwise arithmetic mean (`np.nanmean`) into a single participant-level value $\bar{x}_{p,c}$.
  2. **Stage 2 (Between-Participant Aggregation):** Over the $N_p$ participant means $\{\bar{x}_{p,c}\}_{p=1}^{N_p}$ (per finite element for multidimensional arrays), Onera computes:
     $$\hat{\mu}_c = \frac{1}{N_p}\sum_{p=1}^{N_p} \bar{x}_{p,c}, \qquad s_c = \sqrt{\frac{1}{N_p - 1}\sum_{p=1}^{N_p}\left(\bar{x}_{p,c} - \hat{\mu}_c\right)^2} \quad (\text{ddof}=1,\; N_p \ge 2)$$
     $$\text{SEM}_c = \frac{s_c}{\sqrt{N_p}}, \qquad \text{CI}_{95,c} = t_{0.975,\; df = N_p - 1} \cdot \text{SEM}_c$$
     where $t_{0.975,\, N_p - 1}$ is evaluated via `scipy.stats.t.ppf(0.975, df=N_p - 1)` (computed per unique valid cell count `n_valid > 1`). When $N_p = 1$, dispersion metrics are `NaN` (`None` in tables, `0.0` in plot ribbons).
- **Filtering, Grouping, Canonicalization & Alignment Rules:**
  - *QC & Stage Filtering:* `exclude_flagged=True` (default in Batch Study) drops QC-flagged awakenings; `stage_filter` supports `all`, `nrem` (all stage tokens in `{N1, N2, N3}`), `rem` (`["REM"]`), `N1`, `N2`, and `N3`.
  - *Condition Grouping (`resolve_group_label`):* `event` (4-tier `extract_primary_event` precedence, default), `stage`, `night`, or `overall`.
  - *10-20 Label Canonicalization:* Normalizes legacy 10-20 aliases (`T3→T7`, `T4→T8`, `T5→P7`, `T6→P8`) to MNE `standard_1020` casing.
  - *dB-Before-Averaging Rule:* Spectral PSDs and STFT matrices convert linear power ($\mu\text{V}^2/\text{Hz}$) to decibels ($10\log_{10}(\max(P, 10^{-12}))$) **before** ROI, awakening, or participant averaging to prevent right-skewed linear outliers from biasing means.
  - *Artifact-Aware Alignment (`_align_1d_to_grid`):* Aligns trajectories and spectrograms onto the widest reference grid without bridging across rejected `NaN` gaps (masks any grid bin whose nearest original bin is non-finite).
- **All 6 Supported Batch Study Group Figures (`compute_study_group_figure`):**
  1. **`psd` (`compute_group_psd`):** ROI-averaged (`All EEG`, `Frontal`, `Central`, `Parietal`, `Occipital`, or `Custom`) dB PSD curves $\pm$ error ribbon + per-ROI aperiodic $1/f$ Exponent and Offset statistics.
  2. **`topomap` (`compute_group_topomap`):** Retains localized 10-20 channels present in $\ge 50\%$ of awakenings (`>= 3` channels required), renders shared-scale `viridis` maps per band plus optional descriptive `cond_a - cond_b` `RdBu_r` difference maps.
  3. **`trajectory` (`compute_group_trajectory`):** Time-course $\pm$ error ribbons across 15 selectable metrics (`SWA`, `Delta`, `Theta`, `Alpha`, `Slow spindles`, `Fast spindles`, `Beta`, `Gamma`, `SWA/Beta`, `Alpha/Theta`, `LZC`, `Spectral_Entropy`, `Hjorth_Complexity`, `Heart_Rate`, `Chin_EMG_RMS`), reporting condition OLS linear slope (`/min`).
  4. **`spectrogram` (`compute_group_spectrogram`):** Participant-grand-averaged STFT panels scaled jointly to global **5th–95th percentiles**, plus optional `cond_a - cond_b` contrast scaled symmetrically to the **98th percentile** of $| \Delta\text{dB} |$.
  5. **`biomarker` (`compute_group_biomarker`):** Group means, SD, SEM, 95% CI, per-participant dots, and within-participant paired links across all 14 scalar biomarkers (`rem_density_per_min`, `rem_3s_density_pct`, `phasic_rem_pct`, `spindle_density`, `so_density`, `so_spindle_mvl`, `lzc`, `spectral_entropy`, `aperiodic_exponent`, `posterior_hot_zone`, `frontal_alpha_asymmetry`, `heart_rate_bpm`, `hrv_rmssd_ms`, `rem_atonia_index`).
  6. **`wpli` (`compute_group_wpli`):** Strict canonical channel intersection (`>= 2` common leads), shared `cividis` `dwPLI²` connectivity matrices, and optional symmetric `RdBu_r` contrast (`cond_a - cond_b`).
- **Explicit Statistical Scope Boundary:** Group Figures Studio provides descriptive participant-first grand averages, Student-$t$ dispersion intervals (`±SEM` / `±95% CI`), descriptive condition difference panels (`cond_a - cond_b`), and participant-level stats CSV/XLSX exports (`group_analysis.py` does **not** run $t$-tests, ANOVA, linear mixed models, FDR corrections, effect sizes, or external CSV merges; formal hypothesis testing is left to downstream statistical software using the wide/stats-ready exports, with Rayleigh's circular uniformity test applied exclusively to pooled SO–spindle coupling).

### 3.18 Publication-Ready APA 7th Figure Export

Preparing figures for journal submission usually requires redrawing plots outside the analysis tool to fix fonts, remove clutter, and ensure colorblind accessibility. Pre-Awakening includes a dedicated server-side APA 7th Edition figure renderer alongside instant client-side screen captures.

- **Server-Side Renderer (`onera_preawakening/apa_figures.py::render_apa_figure`):**
  - Thread-safe object-oriented Matplotlib (`Figure` + `FigureCanvasAgg` / `FigureCanvasSVG` guarded by `_MPL_RENDER_LOCK` and `rc_context`).
  - **Formats:** **300 DPI PNG** (`image/png`) and **Vector SVG** (`image/svg+xml` with `"svg.fonttype": "none"` preserving editable text; PDF export is not emitted).
  - **APA 7th Visual Grammar:** Pure `#FFFFFF` canvas, hidden top/right spines (except dual-Y ratio trajectories), `1.0 pt` `#000000` axes and outward `4.0 pt` ticks, sans-serif stack (`Arial`, `Helvetica`, `DejaVu Sans` at `10.5 pt` base / `11.0 pt` labels / `10.0 pt` ticks), Okabe-Ito colorblind-safe palette (`#0072B2`, `#D55E00`, `#009E73`, `#334155`, `#CC79A7`, `#E69F00`) paired with distinct linestyles and markers for grayscale readability, and `include_title = False` by default.
  - **Statistical & Annotation Elements:** Displays shaded `±SEM` / `±95% CI` / `±1 SD` ribbons (`alpha=0.16`), black whisker error bars (`elinewidth=1.4`, `capsize=5`), deterministic fan-jittered participant dots with paired connecting lines, italicized APA `Note.` captions, and polar coupling statistics (`MVL`, preferred phase, APA-formatted Rayleigh $p$ without leading zero). *Note:* No significance asterisks or pairwise brackets are drawn automatically.
  - **Supported `kind` Discriminators (24):** `hypno`, `spectral_psd`, `group_psd`, `traj_bands`, `traj_ratios`, `comp_traj`, `group_trajectory`, `micro_timeline`, `coupling_polar`, `rem_raster`, `comp_bar`, `asym_pairs`, `asym_ap`, `wpli_matrix`, `group_wpli`, `whole_topo`, `dyn_topo`, `group_topomap`, `spectrogram`, `group_spectrogram`, `group_biomarker`, `phys_ecg`, `phys_emg`, `phys_resp`.
- **Client-Side Quick PNG (`plots_core.js::exportPng`):** Exports any on-screen HTML5 `<canvas>` at current screen DPR (capped at `3×`) with a composited title, subtitle, and wrapped legend header.

### 3.19 Tabular, Multi-Sheet OOXML, and Stats-Ready Wide Export Schemas

To support both human inspection and direct import into statistical packages (R, SPSS, JASP, statsmodels), Pre-Awakening packages results into individual CSV/XLSX tables, multi-sheet workbooks, ZIP archives, and a single-sheet wide table with one row per awakening.

- **Four Export Flows (`onera_preawakening/export_manager.py`, `session.py`):**
  1. *Individual Module Tables:* Single-sheet `.xlsx` or UTF-8-SIG `.csv` for any of the 12 analysis tables (plus inline within-subject `table_data`).
  2. *Single-Recording Master Batch:* Up to **12 sheets** (`macro`, `stages`, `bandpower`, `aperiodic`, `trajectory`, `micro`, `coupling`, `rem`, `complexity`, `asymmetry`, `connectivity`, `physiology`).
  3. *Multi-Subject Batch Study Master:* Up to **13 sheets** (the 12 sheets above prepended by `qc` = `QC & Overrides Summary`, with `Participant` and `Night_Condition` prepended to every table and `QC_Flag` / `Overrides_Applied` inline; no separate `Parameters` tab is generated).
  4. *Group Figure Stats:* Participant-level summary tables (`{stem}_Group_{figure}_Stats.csv` / `.xlsx`).
  - When `fmt == "csv"` and multiple sheets are selected, `package_multi_table_export` automatically bundles one UTF-8-SIG CSV per sheet (converting `±inf` $\to$ `NaN` $\to$ empty string `""`) into a `ZIP_DEFLATED` `.zip` archive.
- **Dependency-Free Pure-Python OOXML Writer (`onera_preawakening/xlsx_writer.py`):**
  - Builds valid `.xlsx` archives directly via Python's `zipfile` without external Excel packages, writing inline strings (`t="inlineStr"`), native booleans, integers, and finite floats rounded to **8 decimal places** (non-finite values emit empty cells preserving row styling).
  - Sanitizes sheet names ($\le 31$ chars, unique case-insensitive suffixes), freezes header row `A2`, auto-sizes columns (`[10, 42]` chars), and highlights rows whose `QC_Flag`/`Status` starts with `"flagged"`, `"error"`, or `"fail"` in soft rose (`#FDE8EA` fill, `#8B1E28` text).
- **Stats-Ready Single-Sheet Wide Table (`fmt="xlsx_wide"`, `wide_export.py`):**
  - Collapses all selected modules into **exactly 1 row per awakening** keyed by `(participant, night_condition, recording, awakening_int)` in study mode (or `(recording, awakening_int)` in single mode), sorted by first-seen recording and integer awakening.
  - Freezes panes at **`C3`**, adds merged pastel section banners (`Row 1`, cycling 6 fills) and column headers (`Row 2`) with medium `#64748B` vertical section dividers across up to 11 sections (`ID & QC`, `Stages`, `Whole-Night Macro`, `Spectral Bandpower`, `Time Trajectory`, `Aperiodic 1/f`, `Spindles & SO`, `REM Density`, `Complexity`, `Asymmetry, Hot Zone & dwPLI²`, `Physiology`).
  - Normalizes all variable names to ASCII snake_case (`µV²→uV2`, `%→_pct`, `/min→_per_min`, `1/f→1f`, leading digits prefixed with `v_`), aligns breathing-rate columns to `Mean_Breathing_Rate_br_min` / `Resp_Delta_br_min` across both Master/CSV and Wide tables to disambiguate from cardiac BPM, includes `_Hz` on Hjorth Mobility (`Hjorth_Mobility_Mean_Hz` / `{ch}_Hjorth_Mobility_Hz`), computes per-awakening trajectory OLS slopes (`*_Slope_per_min`) and second-minus-first-half deltas (`*_Delta`), pools per-channel SO–spindle coupling vectors weighted by spindle counts ($N_{\text{pooled}} \ge 2$ required for `so_spindle_mvl_mean`), and toggles between **`summary`** (global + regional averages) and **`all_channels`** (appending per-electrode bandpower, 1/f, spindle/SO density, MVL, and complexity columns).

---

## 4. References

### Core Software and Scientific Python Libraries
- FastAPI: Ramírez, S. (2018–2026). *FastAPI: High performance, easy to learn, fast to code, ready for production* [Computer software]. https://fastapi.tiangolo.com/
- Matplotlib: Hunter, J. D. (2007). Matplotlib: A 2D graphics environment. *Computing in Science & Engineering*, 9(3), 90–95. https://doi.org/10.1109/MCSE.2007.55
- MNE-Python: Gramfort, A., Luessi, M., Larson, E., Engemann, D. A., Strohmeier, D., Brodbeck, C., Goj, R., Jas, M., Brooks, T., Parkkonen, L., & Hämäläinen, M. (2013). MEG and EEG data analysis with MNE-Python. *Frontiers in Neuroscience*, 7, 267. https://doi.org/10.3389/fnins.2013.00267
- NumPy: Harris, C. R., Millman, K. J., van der Walt, S. J., Gommers, R., Virtanen, P., Cournapeau, D., Wieser, E., Taylor, J., Berg, S., Smith, N. J., Kern, R., Picus, M., Hoyer, S., van Kerkwijk, M. H., Brett, M., Haldane, A., del Río, J. F., Wiebe, M., Peterson, P., ... Oliphant, T. E. (2020). Array programming with NumPy. *Nature*, 585(7825), 357–362. https://doi.org/10.1038/s41586-020-2649-2
- pandas: McKinney, W. (2010). Data structures for statistical computing in Python. *Proceedings of the 9th Python in Science Conference*, 56–61. https://doi.org/10.25080/Majora-92bf1922-00a
- SciPy: Virtanen, P., Gommers, R., Oliphant, T. E., Haberland, M., Reddy, T., Cournapeau, D., Burovski, E., Peterson, P., Weckesser, W., Bright, J., van der Walt, S. J., Brett, M., Wilson, J., Millman, K. J., Mayorov, N., Nelson, A. R. J., Jones, E., Kern, R., Larson, E., ... van Mulbregt, P. (2020). SciPy 1.0: Fundamental algorithms for scientific computing in Python. *Nature Methods*, 17(3), 261–272. https://doi.org/10.1038/s41592-019-0686-2
- YASA & AntroPy: Vallat, R., & Walker, M. P. (2021). An open-source, high-performance tool for automated sleep staging in Python. *eLife*, 10, e70092. https://doi.org/10.7554/eLife.70092

### Sleep Staging Standards, File Specifications, and Inter-Rater Reliability
- Berry, R. B., Quan, S. F., Abreu, A. R., Bibbs, M. L., DelRosso, L., Harding, S. M., Mao, M.-M., Plante, D. T., Pressman, M. R., Troester, M. M., & Vaughn, B. V. (2020). *The AASM manual for the scoring of sleep and associated events: Rules, terminology and technical specifications* (Version 2.6). American Academy of Sleep Medicine.
- Cohen, J. (1960). A coefficient of agreement for nominal scales. *Educational and Psychological Measurement*, 20(1), 37–46. https://doi.org/10.1177/001316446002000104
- Iber, C., Ancoli-Israel, S., Chesson, A. L., & Quan, S. F. (2007). *The AASM manual for the scoring of sleep and associated events: Rules, terminology and technical specifications* (1st ed.). American Academy of Sleep Medicine.
- Pernet, C. R., Appelhoff, S., Gorgolewski, K. J., Flandin, G., Phillips, C., Delorme, A., & Oostenveld, R. (2019). EEG-BIDS, an extension to the brain imaging data structure for electroencephalography. *Scientific Data*, 6, 103. https://doi.org/10.1038/s41597-019-0104-8
- Rechtschaffen, A., & Kales, A. (Eds.). (1968). *A manual of standardized terminology, techniques and scoring system for sleep stages of human subjects* (NIH Publication No. 204). U.S. Government Printing Office.
- Silber, M. H., Ancoli-Israel, S., Bonnet, M. H., Chokroverty, S., Grigg-Damberger, M. M., Hirshkowitz, M., Kapen, S., Keenan, S. A., Kryger, M. H., Penzel, T., Pressman, M. R., & Iber, C. (2007). The visual scoring of sleep in adults. *Journal of Clinical Sleep Medicine*, 3(2), 121–131. https://doi.org/10.5664/jcsm.26814

### Signal Processing, Spectral Parameterization, and Scalp Topography
- Donoghue, T., Haller, M., Peterson, E. J., Varma, P., Sebastian, P., Gao, R., Noto, T., Lara, A. H., Wallis, J. D., Knight, R. T., Shestyuk, A., & Voytek, B. (2020). Parameterizing neural power spectra into periodic and aperiodic components. *Nature Neuroscience*, 23(12), 1655–1665. https://doi.org/10.1038/s41593-020-00744-x
- Perrin, F., Pernier, J., Bertrand, O., & Echallier, J. F. (1989). Spherical splines for scalp potential and current density mapping. *Electroencephalography and Clinical Neurophysiology*, 72(2), 184–187. https://doi.org/10.1016/0013-4694(89)90180-6
- Welch, P. D. (1967). The use of fast Fourier transform for the estimation of power spectra: A method based on time averaging over short, modified periodograms. *IEEE Transactions on Audio and Electroacoustics*, 15(2), 70–73. https://doi.org/10.1109/TAU.1967.1161901

### Sleep Micro-Architecture, Dreaming, Connectivity, and Circular Statistics
- Berens, P. (2009). CircStat: A MATLAB toolbox for circular statistics. *Journal of Statistical Software*, 31(10), 1–21. https://doi.org/10.18637/jss.v031.i10
- Canolty, R. T., Edwards, E., Dalal, S. S., Soltani, M., Nagarajan, S. S., Kirsch, H. E., Berger, M. S., Barbaro, N. M., & Knight, R. T. (2006). High gamma power is phase-locked to theta oscillations in human neocortex. *Science*, 313(5793), 1626–1628. https://doi.org/10.1126/science.1128115
- Siclari, F., Baird, B., Perogamvros, L., Bernardi, G., LaRocque, J. J., Riedner, B., Boly, M., Postle, B. R., & Tononi, G. (2017). The neural correlates of dreaming. *Nature Neuroscience*, 20(6), 872–878. https://doi.org/10.1038/nn.4545
- Vinck, M., Oostenveld, R., van Wingerden, M., Battaglia, F., & Pennartz, C. M. A. (2011). An improved index of phase-synchronization for electrophysiological data in the presence of volume-conduction, noise and sample-size bias. *NeuroImage*, 55(4), 1548–1565. https://doi.org/10.1016/j.neuroimage.2011.01.055
- Zar, J. H. (1999). *Biostatistical analysis* (4th ed.). Prentice Hall.

### Signal Complexity and Autonomic Physiology
- Bandt, C., & Pompe, B. (2002). Permutation entropy: A natural complexity measure for time series. *Physical Review Letters*, 88(17), 174102. https://doi.org/10.1103/PhysRevLett.88.174102
- Ferri, R., Rundo, F., Manconi, M., Plazzi, G., Bruni, O., Oldani, A., Ferini-Strambi, L., & Zucconi, M. (2010). Improved computation of the atonia index in normal controls and patients with REM sleep behavior disorder. *Sleep Medicine*, 11(9), 947–949. https://doi.org/10.1016/j.sleep.2010.06.003
- Hjorth, B. (1970). EEG analysis based on time domain properties. *Electroencephalography and Clinical Neurophysiology*, 29(3), 306–310. https://doi.org/10.1016/0013-4694(70)90143-4
- Inouye, T., Shinosaki, K., Sakamoto, H., Toi, S., Ukai, S., Iyama, A., Katsuda, Y., & Hirano, M. (1991). Quantification of EEG irregularity by use of the entropy of the power spectrum. *Electroencephalography and Clinical Neurophysiology*, 79(3), 204–210. https://doi.org/10.1016/0013-4694(91)90138-T
- Lempel, A., & Ziv, J. (1976). On the complexity of finite sequences. *IEEE Transactions on Information Theory*, 22(1), 75–81. https://doi.org/10.1109/TIT.1976.1055501
- Task Force of the European Society of Cardiology and the North American Society of Pacing and Electrophysiology. (1996). Heart rate variability: Standards of measurement, physiological interpretation, and clinical use. *Circulation*, 93(5), 1043–1065. https://doi.org/10.1161/01.CIR.93.5.1043

### Visualization and Reporting Standards
- American Psychological Association. (2020). *Publication manual of the American Psychological Association* (7th ed.). https://doi.org/10.1037/0000165-000
- Okabe, M., & Ito, K. (2008). *Color universal design (CUD): How to make figures and presentations that are friendly to colorblind people*. J*FLY, Data Depository for Drosophila Researchers. https://jfly.uni-koeln.de/color/
