# Onera: Interactive Sleep EEG Analysis Suite

**Onera** is an interactive Python desktop and HTML5 suite for sleep EEG and polysomnography (PSG) staging and analysis. A single native desktop **Onera Hub** (`apps/Onera_Hub.py`, built with `pywebview`) centralizes launching, updates, and shortcuts for three standalone local web applications (`FastAPI` + HTML5 Canvas):

- **`Onera SleepScorer` (`apps/Onera_SleepScorer.py`)** — Standalone whole-night automated (YASA), manual, and two-scorer consensus sleep staging across major EEG/PSG formats (`.vhdr`, `.edf`, `.bdf`, `.fif`, `.set`, `.gdf`), featuring persistent zero-flash canvases, native Full-Screen mode, Light / Night / Dark (OLED) themes, tile-cached native-rate waveforms, session resuming, and multi-format export.
- **`Onera Pre-Awakening` (`apps/Onera_PreAwakening.py`)** — Standalone whole-night sleep macro-architecture and targeted pre-awakening EEG analysis workspace with Light / Night / Dark (OLED) themes, recursive recording discovery and a searchable **Recording** selector, interactive HTML5 `<canvas>` hypnogram, PSD, timeline scrubber, and power-domain STFT spectrograms, $\pm 20\text{ s}$ buffer-padded composite FIR filtering with in-memory caching, automated artifact rejection, multi-threaded Welch PSD bandpower, whole-window/time-resolved/pre-vs-post-stimulus scalp topomaps, and master `.csv` export.
- **`EEG Data Generator` (`scripts/generate_demo_data.py`)** — Interactive HTML5 synthetic PSG/EEG dataset generator creating customizable 12-channel BrainVision (`.vhdr`/`.eeg`/`.vmrk`) and `.Markers` recordings for testing workflows and demos.

> **Looking for signal-processing parameters, scoring consensus math, or file-format schemas?** See [`docs/METHODOLOGY.md`](docs/METHODOLOGY.md) for the complete technical reference.

---

## Quick Start

Onera runs locally on **Windows** and **macOS** from a single unified **Onera Hub** desktop app:

1. **Download & Extract:** Click **Releases** (right sidebar on GitHub), download the latest **`Onera-vX.Y.Z.zip`**, and extract it anywhere you like (e.g., `Documents/Onera`).
   - *Windows:* Right-click the `.zip` → **Properties** → check **Unblock** before extracting, or click **Run** once when launching.
   - *macOS:* If Gatekeeper prompts on first run, **right-click → Open** on `macOS/Onera.command` (or allow in **System Settings → Privacy & Security**).
2. **Launch Onera Hub:** Double-click **`Windows/Onera.bat`** (Windows) or **`macOS/Onera.command`** (macOS). First launch sets up [`uv`](https://docs.astral.sh/uv/) and Python libraries automatically (~1–2 min); after that, Onera opens directly as a desktop app (and you can click **Create Desktop Shortcut** inside the Hub for a single moon-icon Desktop shortcut).
3. **Run & Update:** Launch **Onera SleepScorer**, **Onera Pre-Awakening**, or **EEG Data Generator** in its own app window or browser—and click **Update Now** inside the Hub whenever a new version appears (your `.venv`, saved sessions, and EEG folders are preserved automatically).

### Project Structure

```text
Onera/
├── Windows/             # Single double-click Onera.bat launcher
├── macOS/               # Single double-click Onera.command launcher
├── apps/                # Onera_Hub.py, Onera_SleepScorer.py & Onera_PreAwakening.py
├── scripts/             # generate_demo_data.py & update_onera.py
├── onera_hub/           # Native Onera Hub FastAPI backend & HTML5 UI
├── onera_demo/          # EEG Data Generator FastAPI backend & HTML5/Canvas UI
├── onera_scorer/        # SleepScorer FastAPI backend & canvas UI
├── onera_preawakening/  # PreAwakening FastAPI backend & HTML5 canvas UI
├── assets/              # Onera application & shortcut icon (onera_icon.ico)
└── docs/                # METHODOLOGY.md
```

<details>
<summary><strong>For Developers &amp; Command-Line Users</strong></summary>

Onera uses [`uv`](https://docs.astral.sh/uv/) to manage Python (`>=3.13`) and dependencies automatically.

#### 1. Install `uv`
- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
  ```
- **macOS / Linux:**
  ```bash
  curl -LsSf https://astral.sh/uv/install.sh | sh
  ```

#### 2. Clone & Sync Dependencies
```bash
git clone https://github.com/alexandru-lupu-sci/Onera.git
cd Onera
uv sync
```

#### 3. Launch from the Terminal
```bash
# Unified Native Desktop Hub
uv run python apps/Onera_Hub.py

# Or launch individual HTML5 apps directly
uv run python apps/Onera_SleepScorer.py
uv run python apps/Onera_PreAwakening.py
uv run python scripts/generate_demo_data.py
```

#### 4. Update via Git
```bash
git pull
uv sync
```
If you modified tracked files locally or want a clean reset to `origin/main`:
```bash
git fetch origin
git reset --hard origin/main
uv sync
```
*(You can also run the standalone Git-free updater from the CLI with `uv run python scripts/update_onera.py` or `uv run python scripts/update_onera.py --branch main`.)*

</details>

---

## 1. `Onera_SleepScorer.py` — Automated, Manual & Consensus Sleep Staging

### Overview

- **Standalone Persistent Web Workspace:** Runs locally via `FastAPI` + `Uvicorn` with zero-flash persistent canvases, native Full-Screen mode (`⛶`), cross-OS Windows/macOS/Linux support, and **Light / Night / Dark (OLED)** themes.
- **Multi-Format EEG/PSG Loading:** Opens BrainVision (`.vhdr`), EDF/EDF+ (`.edf`), BioSemi (`.bdf`), MNE FIF (`.fif`, `.fif.gz`), EEGLAB (`.set`), and GDF (`.gdf`) recordings directly, automatically loading `.vmrk`, embedded annotations, or BIDS `*_events.tsv` events.
- **Automated & Manual Scoring:** Runs automated 30-second sleep staging with YASA (single-channel or multi-electrode consensus) or lets you score recordings manually at their native sampling rate.
- **Two-Scorer Consensus Mode:** Compares two scoring files epoch-by-epoch (even with identical filenames from separate folders), auto-validates union `+MA` tags with optional `+MA` difference flagging, displays Agreement % & Cohen's $\kappa$, overlays Scorer 2's differing segments on the hypnogram, offers one-click Scorer 1 / Scorer 2 adjudication plus optional YASA 3rd opinion & confidence tie-breaking, and warns on export when unresolved conflicts default to Scorer 1.
- **Wake Overrides & Event Markers:** Automatically marks pre-`LightsOff` segments and custom start/stop intervals (e.g., dream report windows) as Wake, while displaying recording events on both the hypnogram and waveforms.
- **Fast Interactive Hypnogram & Shortcuts:** Smooth zoom, trackpad/wheel pan, click, and box-selection across the night, paired with stage buttons (`W`, `N1`, `N2`, `N3`, `S4`, `REM`, `ART`), toggleable micro-arousals (`+MA`), undo (`Backspace` / `Ctrl`/`Cmd`+`Z`), auto-advance, `Ctrl`/`Cmd`+Click multi-select, and single-key shortcuts (`0`–`3`, `5`, `F`, `G`, `X`, `←`/`→`, `↑`/`↓`).
- **Tile-Cached Binary Waveform Viewer:** Streams compact Int16 waveforms on demand with offscreen epoch tile caching for smooth 60 FPS scrolling/panning (`30s`/`60s`/`90s`, 1- or 2-column, amplitude scaling, dynamic channel add/reorder), alongside YASA stage probabilities and scorer consensus controls.
- **Session Resuming & 6 Export Formats:** Resumes unfinished sessions with saved edits and `+MA` tags restored, and exports scored hypnograms in **AASM** or **R&K** notation to `.Markers`, `.txt`, BIDS `*_events.tsv`, MNE `*_annotations.csv`, Rich `*_hypnogram.csv`, or `.vmrk`.

---

## 2. `Onera_PreAwakening.py` — Pre-Awakening & Whole-Night EEG Analysis

### Core Features & Methodology

- **Standalone HTML5 Workspace & Theme Support:** Runs locally via `FastAPI` + `Uvicorn` with Light / Night / Dark (OLED) themes, SSE progress tracking, auto-exit on browser tab close, interactive HTML5 `<canvas>` plots (with PNG export), and sortable/searchable tables.
- **Flexible Recording Discovery & Whole-Night Macro-Statistics:** Recursively discovers `.Markers`/`.vmrk` and raw BrainVision `.vhdr` files across arbitrary filenames and folder structures (flat, per-participant, or BIDS) in a single searchable **Recording** dropdown, automatically pairing markers with raw EEG, aligning whole-night **AASM** or **R&K** hypnograms to 24-hour clock time, computing clinical sleep metrics via `YASA`, and extracting pre-awakening stage sequences and trigger latencies.
- **Fast Buffer-Padded Composite FIR Pre-Processing:** Classifies channels (`EEG`, `EOG`, `EMG`, `ECG`, `Misc`), supports bad-channel exclusion and direct EEG re-referencing, caches buffered ($\pm 20\text{ s}$) raw awakening windows in RAM so filter adjustments skip disk I/O, and applies precomputed composite zero-phase FIR bandpass ($0.3\text{–}45\text{ Hz}$ EEG/EOG; $10\text{–}90\text{ Hz}$ EMG) + harmonic notch kernels via multi-threaded overlap-add FFT convolution, verified with before/after PSD plots.
- **Instant Threshold-Driven Artifact Rejection:** Precomputes per-epoch metrics and multi-threaded Welch PSDs once per awakening so adjusting flatline, peak-to-peak amplitude, fast voltage step ($\mu\text{V/ms}$), or chin EMG burst sliders updates diagnostics, retention rates, and top artifact-triggering channels instantaneously without re-running FFTs.
- **Standardized Welch Bandpower (PSD):** Reuses precomputed clean-epoch Welch PSDs ($4\text{-s}$ Hamming window, $0.25\text{ Hz}$ resolution) for instant switching across **Mean/Median** aggregation, **Absolute ($\mu\text{V}^2$)/Relative ($\%$)** metrics, and Clinical Sleep (*SWA, Theta, Alpha, Slow/Fast Spindles, Beta*) or Standard EEG (*Delta–Gamma*) presets.
- **Scalp Topomaps & Power-Domain STFT Spectrograms:** Generates whole-window scalp maps, smooth interactive $15\text{–}240\text{ s}$ sliding-window topographies (with precomputed Fixed Scale limits and pre-filtered timeline overlays), and split-screen pre- vs. post-stimulus maps; computes multi-channel STFT spectrograms in parallel and averages in the linear power domain before $\text{dB}$ conversion.
- **Fast Session Master Export:** Consolidates pre-awakening sleep stage metadata and channel-level clean spectral bandpower across all awakenings in a recording into a single `.csv` table.

---

## Expected File Structure

Both applications work with **any filename or folder layout** (flat directories, per-participant subfolders, spaces, dates, hyphens, or BIDS hierarchies) and present recordings in a single searchable **Recording** dropdown:

- **`Onera_SleepScorer.py`:** Recursively scans your raw data folder for `.vhdr`, `.edf`, `.bdf`, `.fif`, `.fif.gz`, `.set`, and `.gdf` files (skipping hidden folders and companion files), automatically detecting `.vmrk`, embedded annotations, or BIDS `*_events.tsv` markers.
- **`Onera_PreAwakening.py`:** Recursively scans your raw BrainVision folder (`.vhdr`, `.vmrk`, `.eeg`) and markers folder (`.Markers` or `.vmrk`, which may be the same or separate folders) and automatically pairs each scored marker file with its matching raw `.vhdr` recording (exact relative path & stem first, followed by unique stem, separator-delimited prefix, and legacy `Participant_Condition_*` fallback).

*Note: Onera automatically detects marker/header sampling rates per active recording from `.vhdr`, `.Markers`, `.vmrk`, or embedded recording headers, even when marker files were exported at a different rate than the raw PSG.*

---

## EEG Data Generator (Synthetic Demo Data)

To test either analysis app immediately without your own EEG recordings, launch **EEG Data Generator** from the **Onera Hub** (in its own app window or browser), or run from the CLI:
```bash
uv run python scripts/generate_demo_data.py          # opens the interactive HTML5 web app
uv run python scripts/generate_demo_data.py --out demo_data --recordings 2 --sfreq 200  # headless CLI
```
- Saves by default to `demo_data/` inside your Onera folder (or any custom folder you enter or browse to) with step-by-step presets (*Quick Onera Demo*, *Short Test (15m)*, *Full Cycle (90m)*, *BIDS 3-Night Study*, *From Scratch*).
- Includes an interactive hypnogram painter (`1–240 min` length, `W`/`N1`/`N2`/`N3`/`REM`/`+MA`), signal/noise/artifact/event controls, channel & band gain customization, and a live multi-channel EEG/EOG/EMG + Welch PSD preview before exporting.
- By default (Quick preset), generates a 60-minute flat recording (`Demo01_Baseline_Night`) and a 30-minute nested BIDS recording (`sub-02/ses-01/...`, paired with a `LightsOff`-cropped `.Markers` file) covering `W`, `N1`, `N2`, `N3`, `REM`, `+MA` tags, `50 Hz` line noise, mastoid drift, and awakening/stimulus triggers.
- In **`Onera_SleepScorer.py`**, set **Raw EEG/PSG Data Path** to `demo_data`; in **`Onera_PreAwakening.py`**, set both **Raw Data Path** and **Markers Path** to `demo_data`.

---

## Citation

If you use Onera in your research, please cite this software along with the core toolboxes it relies on. GitHub's **"Cite this repository"** button (right sidebar) reads [`CITATION.cff`](CITATION.cff) and exports APA or BibTeX.

<!-- TODO after the first Zenodo release: add the DOI badge here, e.g.
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.XXXXXXX.svg)](https://doi.org/10.5281/zenodo.XXXXXXX) -->

* **Onera:** Lupu, A. (2026) Onera: Interactive Sleep EEG Analysis Suite (Version 1.0.0) [Computer software]. https://github.com/alexandru-lupu-sci/Onera
* **MNE-Python:** Gramfort, A., Luessi, M., Larson, E., Engemann, D. A., Strohmeier, D., Brodbeck, C., ... & Hämäläinen, M. (2013). MEG and EEG data analysis with MNE-Python. *Frontiers in Neuroscience*, 7, 267. [doi:10.3389/fnins.2013.00267](https://doi.org/10.3389/fnins.2013.00267)
* **YASA:** Vallat, R., & Walker, M. P. (2021). An open-source, high-performance tool for automated sleep staging in Python. *eLife*, 10, e70092. [doi:10.7554/eLife.70092](https://doi.org/10.7554/eLife.70092)

---

## Support

Onera is free and open-source software (BSD-3-Clause). If it saves you hours of sleep scoring or EEG analysis, you can [support its development on Ko-fi](https://ko-fi.com/alexandrulupusci).

---

## Author

**Alexandru Lupu**  
University of Fribourg, Switzerland  
ORCID: [0009-0005-3320-7467](https://orcid.org/0009-0005-3320-7467)  
GitHub: [@alexandru-lupu-sci](https://github.com/alexandru-lupu-sci)
