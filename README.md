# Onera EEG Analysis Suite

**Onera** is a **fast and interactive** desktop suite for a wide variety of **EEG analysis**. Featuring **automated / manual sleep staging**, analysis of **Pre-Awakening states** including hypnograms / power spectral analysis (PSD) / spectrograms / automated pre-processing & artifact rejection, and **non-destructive EEG/PSG marker inspection, batch editing, and format conversion**! (Interactive ERPs coming soon!)
Built for researchers and students using EEG; it is very interactive and intuitive - fast reliable sleep scoring and complex analysis now accessible to everyone!
Using validated peer-reviewed state-of-the-art Python libraries like MNE-Python and YASA.
Runs locally (100% private) on Windows and macOS with a simple launcher. Open-source and completely free to use!

[![License](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.13%2B-3776AB.svg)](https://www.python.org/)
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.25213521.svg)](https://doi.org/10.5281/zenodo.25213521)

---

## What's Included

Launching Onera opens **Onera Hub**, a central launcher where you can open each tool in its own desktop window or in your web browser, create a Desktop shortcut, and update the suite when a new version is released.

### **Onera SleepScorer** — Interactive & intuitive automated/manual sleep scoring matching or surpassing top sleep scorers
- **Automated Sleep Scoring** with *YASA's machine learning model* adapted to be interactive with **Human-in-the-Process capability**. Set the confidence threshold for YASA; all epochs falling under it will be flagged for you to review and manually edit if needed.
  - **Multiple Electrode Consensus:** Similar to researchers comparing their scored night, ask YASA to compare its results across multiple electrodes.
- **Two-Scorer Consensus:** Upload two sleep-scored files of the same night (for example, scored by you and a colleague) to quickly compare differences and resolve them! You can also run YASA's probabilities as a 3rd opinion.
- **Manual Sleep Scoring**: Score nights manually in a fast and interactive way - progressively creating the hypnogram of the night.
- **Many supported input and output File Formats:**
  - **Input:** EEG/PSG (`.vhdr`, `.edf`, `.bdf`, `.fif`, `.fif.gz`, `.set`, `.gdf`); Scoring & Events (`.Markers`, `.vmrk`, `.tsv`, `.csv`, `.txt`, `.onera.json`)
  - **Output:** `.Markers`, `.vmrk`, `.txt` (2-column), `*_events.tsv` (BIDS), `*_annotations.csv` (MNE), `*_hypnogram.csv` (Rich table), `.onera.json` (session sidecar).



### **Onera Pre-Awakening** — Analysis of pre-awakening states
- **Import data:** EEG, marker files, and sleep-stage files across multiple formats.
- **Pre-processing & Artifacts:** Set your own filters for the pre-processing (low/high pass, notch, references) and your own rejection criteria for *max EMG amplitude*, *max voltage step*, *max EEG amplitude* and *minimum EEG flatline*. Artifact rejection is automatic, shows before/after PSD and stats for the rejection.
- **Main capabilities:** 
  - Choose the window you want to analyze (default: 10 min before each selected marker, e.g., awakening marker).
  - **Sleep Stages data**: Table with how many epochs spent in each sleep stage in each window. Export to .csv/.xlsx.
  - **Hypnograms:** Edit displayed markers, exportable as PNG/SVG.
  - **Time-Frequency Spectrograms**: Choose which electrodes (incl. mean across electrodes), STFT window size, max displayed frequency and colormaps. Exportable as PNG/SVG.
  - **Night Macro-Architecture Data:** Total sleep time, Time in bed, Sleep efficiency, Fragmentation index, Time to first sleep epoch, % of each sleep stage across night...
  - **Spectral Power Analysis PSD:** In **Absolute (μV²)** or **Relative (%)** metrics. Mean/median epoch aggregation. Clinical Sleep (SWA, Spindles) or Standard EEG frequency bands. **Aperiodic 1/f Decomposition**. Table and image exportable (PNG/SVG).
   - **Time-Course Trajectory:** Bandpower Evolution, Arousal & Depth Ratios.
   - **Hemispheric Asymmetry & Anterior-Posterior Gradients**
   - **Scalp Topography (Topomaps):** 
     - Mean topomap of the entire selected window
     - **Time-resolved topography** of selected window size with **pre vs post-stimulus topomap comparison**.
   - **Master Data Export:** Export one single .csv/.xlsx with all relevant data across the entire night and multiple participants.



### **Onera MarkerEditor** — Non-destructive marker inspection, batch editing, and format conversion
- **Edit / Remove Markers:** Load one or multiple files and rename the markers (e.g. if mislabeled, or want to convert S1 to N1).
- **Non-destructive:** The input folder remains untouched — read-only.
- **Export / Convert:** Easily apply your edits across multiple files at once and export to the folder of your choice. You can also export to a different format (conversion).

For full algorithmic, signal-processing, sleep-scoring, and marker-editing technical details, see [docs/METHODOLOGY.md](docs/METHODOLOGY.md).

---

## Quick Start

1. **Get Onera:**
   - **Download the release archive:** Download the latest `Onera-vx.x.x.zip` from the [GitHub Releases page](https://github.com/alexandru-lupu-sci/Onera/releases) and extract it to a folder of your choice (for example `Documents\Onera`). On **Windows**, right-click the `.zip` -> **Properties** -> check **Unblock** -> **OK** before extracting to avoid SmartScreen warnings.
   - **Zero-popup alternative on macOS (`git clone`):** Instead of downloading a `.zip` through a browser, you can clone the repository in Terminal:
     ```bash
     git clone https://github.com/alexandru-lupu-sci/Onera.git
     ```
     Files cloned with `git` do not receive the macOS browser quarantine flag, so `macOS/Onera.command` opens on the first double-click with no Gatekeeper popup.

2. **Launch according to your computer's OS:**
   - **Windows:** Open the `Windows` folder and double-click `Onera.bat`. *(If you skipped unblocking the `.zip` and see "Windows protected your PC", click **More info** -> **Run anyway** — first launch only; `Onera.bat` unblocks the folder automatically. See [`Windows/FIRST_LAUNCH_WINDOWS.txt`](Windows/FIRST_LAUNCH_WINDOWS.txt).)*
   - **macOS:** Open the `macOS` folder and double-click `Onera.command`. If you downloaded the `.zip` in a browser and Gatekeeper blocks the first launch (see [`macOS/FIRST_LAUNCH_MACOS.txt`](macOS/FIRST_LAUNCH_MACOS.txt)):
     1. Click **Done** *(not Move to Trash)* -> **System Settings -> Privacy & Security** -> **Open Anyway** *(on macOS 14 and earlier, Right-click -> **Open** works directly)*; **or**
     2. Run once via **Terminal** (`bash <drag Onera.command>` or `xattr -cr <drag Onera folder>`) — especially helpful on university/managed Macs.
     
     On its first run, `Onera.command` automatically removes `com.apple.quarantine` from the Onera folder so future double-clicks open cleanly.

   On the first launch, the program automatically downloads Python (if needed) and installs Onera's scientific dependencies via `uv` into a local `.venv` folder inside `Onera`. The process might take 1-2 minutes, please don't close anything — **Onera Hub** (the launcher) will automatically open.

3. **Start analyzing:** You are all set! From **Onera Hub**, launch the program you want in a standalone desktop window or in your browser. You can also click **Create Desktop Shortcut** inside the Hub for easy one-click access, or click **Update Now** whenever a new release is available. Enjoy!

> **Demo Recording Included (`sample_data/`):** Onera comes with a synthetic 2-hour (100 Hz) polysomnography recording ([`sample_data/Demo_Sleep_2h.edf`](sample_data/Demo_Sleep_2h.edf)) and matching pre-scored hypnogram/events file ([`sample_data/Demo_Sleep_2h_scored.Markers`](sample_data/Demo_Sleep_2h_scored.Markers)) — ready to load directly into **Onera SleepScorer**, **Onera Pre-Awakening**, and **Onera MarkerEditor** for testing.

---

<details>
<summary><strong>For Developers (Git + uv Setup)</strong></summary>

If you prefer to run Onera from a Git clone using [`uv`](https://docs.astral.sh/uv/):

1. Install `uv` if it is not already installed:
   - **Windows (PowerShell):** `irm https://astral.sh/uv/install.ps1 | iex`
   - **macOS / Linux:** `curl -LsSf https://astral.sh/uv/install.sh | sh`
2. Clone the repository and sync dependencies:
   ```bash
   git clone https://github.com/alexandru-lupu-sci/Onera.git
   cd Onera
   uv sync
   ```
3. Launch the Hub or an individual tool:
   ```bash
   uv run python apps/Onera_Hub.py
   uv run python apps/Onera_SleepScorer.py
   uv run python apps/Onera_PreAwakening.py
   uv run python apps/Onera_MarkerEditor.py
   ```
4. To update a source checkout or run the built-in updater CLI:
   ```bash
   git pull && uv sync
   uv run python scripts/update_onera.py --check-only
   ```

</details>

---

## Citation

If you use Onera in your research, please cite it using the metadata in [CITATION.cff](CITATION.cff) or the Zenodo DOIs below (use the **Version `v1.0.0` DOI** to cite this exact release, or the **Concept DOI** to cite Onera across all versions):

> Lupu, A. (2026). *Onera: Interactive Sleep EEG Analysis Suite* (Version 1.0.0) [Computer software]. Zenodo. https://doi.org/10.5281/zenodo.25213522

- **Concept DOI (cite all versions):** [10.5281/zenodo.25213521](https://doi.org/10.5281/zenodo.25213521)
- **Version `v1.0.0` DOI:** [10.5281/zenodo.25213522](https://doi.org/10.5281/zenodo.25213522)

Onera also builds on **MNE-Python** and **YASA** for EEG reading, spectral estimation, topographic mapping, and automated sleep staging. If you use those features in published work, please cite them as well:

- Gramfort, A., Luessi, M., Larson, E., Engemann, D. A., Strohmeier, D., Brodbeck, C., ... & Hämäläinen, M. (2013). MEG and EEG data analysis with MNE-Python. *Frontiers in Neuroscience*, 7, 267. [doi:10.3389/fnins.2013.00267](https://doi.org/10.3389/fnins.2013.00267)
- Vallat, R., & Walker, M. P. (2021). An open-source, high-performance tool for automated sleep staging in Python. *eLife*, 10, e70092. [doi:10.7554/eLife.70092](https://doi.org/10.7554/eLife.70092)

---

## Bugs, Feedback & Feature Requests

- **Bug reports & feature requests:** Please open an issue on [GitHub Issues](https://github.com/alexandru-lupu-sci/Onera/issues) (you can choose the **Bug Report** or **Feature Request** template).
- **Private inquiries:** For matters that cannot be shared publicly — such as sending restricted participant EEG files to help reproduce a bug, or discussing research collaborations — please email [OneraEEG@proton.me](mailto:OneraEEG@proton.me).

---

## Support

Onera is free, open-source, 100% local, built and maintained independently over hundreds of hours of work. If it saves you time in the lab, you can leave an optional tip on Ko-fi — entirely optional, never required, but greatly appreciated!

[![Ko-fi](https://img.shields.io/badge/Support_on-Ko--fi-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/alexandrulupusci)

---

## Author

**Alexandru Lupu**  
University of Fribourg, Switzerland  
ORCID: [0009-0005-3320-7467](https://orcid.org/0009-0005-3320-7467) · GitHub: [@alexandru-lupu-sci](https://github.com/alexandru-lupu-sci)

## License

Copyright (c) 2026 Alexandru Lupu. Released under the [GNU General Public License v3.0 (GPLv3)](LICENSE).
