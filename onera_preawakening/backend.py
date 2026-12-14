"""FastAPI HTTP and SSE application routes for Onera Pre-Awakening.

Exports module-level ``app``, ``manager`` (:class:`PreAwakeningManager`), and
``lifecycle`` (:class:`LifecycleManager`). Synchronous ``def`` routes run in AnyIO's
worker threadpool so ``manager._lock`` never blocks the asyncio event loop, while
``async def`` routes serve SSE heartbeats/job progress and async update checks. Most
domain errors map to HTTP 400 (missing recordings / unpreprocessed state map to 404).
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

from onera_common.paths import ICON_PATH, content_disposition_attachment
from onera_common.server import (
    LifecycleManager,
    NoCacheStaticFiles,
    favicon_response,
    mount_shared_static,
    no_cache_index_response,
    register_dialog_routes,
    stream_lifecycle_response,
)
from onera_common.updates import get_local_version, make_cached_update_checker

from .apa_figures import render_apa_figure
from .session import PreAwakeningManager

STATIC_DIR = Path(__file__).resolve().parent / "static"
APP_VERSION = get_local_version()
_get_cached_update_check = make_cached_update_checker(APP_VERSION)

app = FastAPI(title="Onera Pre-Awakening", version=APP_VERSION)
mount_shared_static(app)
register_dialog_routes(app)
# Disable browser caching on local frontend static assets; tie lifecycle idle shutdown to active DSP jobs.
app.mount("/static", NoCacheStaticFiles(directory=str(STATIC_DIR)), name="static")

manager = PreAwakeningManager()
lifecycle = LifecycleManager(has_active_jobs_cb=manager.has_active_jobs)


class ScanRequest(BaseModel):
    """Directory scan payload for raw EEG (``data_dir``) and optional ``markers_dir``."""

    data_dir: str
    markers_dir: str = ""
    persist: bool = True
    auto_boot: bool = False
    force: bool = True
    scan_id: str | None = None


class ScanCancelRequest(BaseModel):
    """Cooperative cancellation payload identifying an active scan by ``scan_id`` or ``job_id``."""

    scan_id: str | None = None
    job_id: str | None = None


class SelectRecordingRequest(BaseModel):
    """Recording selection payload keyed by catalog ``recording_key``."""

    recording_key: str


class TargetUpdateRequest(BaseModel):
    """Awakening marker, pre-awakening ``window_min`` (min), event filters, ``fs`` (Hz), and wake-snap settings."""

    awake_marker: str
    window_min: float = 10.0
    event_markers: list[str] = []
    fs: float = 500.0
    hypno_markers: list[str] | None = None
    snap_to_wake: bool = False
    snap_wake_tol_sec: float = 60.0


class HypnoMarkersRequest(BaseModel):
    """Hypnogram event-overlay marker selection payload."""

    hypno_markers: list[str] = []


class PreprocessRequest(BaseModel):
    """Montage, bad/interpolated channel lists, and FIR filter cutoffs in Hz (``None``/``0`` disables HPF/notch)."""

    ref_channels: list[str] = []
    bad_channels: list[str] = []
    interp_channels: list[str] = []
    l_freq: float | None = 0.3
    h_freq: float | None = 45.0
    notch_freq: float | None = 50.0


class AwakeningSelectRequest(BaseModel):
    """Active awakening switch payload: 0-based ``segment_idx`` and ``epoch_len`` (s)."""

    segment_idx: int = 0
    epoch_len: float = 4.0


class ArtifactsEvaluateRequest(BaseModel):
    """Artifact rejection thresholds and enabled flags: ``flat_uv``/``ptp_uv``/``emg_uv`` (uV), ``step_uv_ms`` (uV/ms), and ``*_enabled``."""

    flat_uv: float = 0.5
    ptp_uv: float = 400.0
    step_uv_ms: float = 50.0
    emg_uv: float = 100.0
    flat_enabled: bool = True
    ptp_enabled: bool = True
    step_enabled: bool = True
    emg_enabled: bool = True


class SpectralComputeRequest(BaseModel):
    """Spectral bandpower preset, normalization mode, and epoch aggregation settings."""

    band_preset: str
    power_norm: str
    psd_agg: str


class AperiodicRequest(BaseModel):
    """FOOOF-style ``1/f`` fitting range (``fmin``, ``fmax`` in Hz)."""

    fmin: float = 1.0
    fmax: float = 40.0


class TrajectoryRequest(BaseModel):
    """Pre-awakening trajectory bin width (``bin_sec`` in s) and optional EEG ``channels``."""

    bin_sec: float = 60.0
    channels: list[str] = []


class MicroRequest(BaseModel):
    """Spindle detection passband (``sp_fmin``, ``sp_fmax`` in Hz)."""

    sp_fmin: float = 12.0
    sp_fmax: float = 15.0


class RemComputeRequest(BaseModel):
    """EOG REM detection parameters: channel names (or ``"AUTO"``), ``min_amp_uv`` (uV), and ``dur_min``/``max`` (s)."""

    eog_ch1: str = "AUTO"
    eog_ch2: str = "AUTO"
    min_amp_uv: float = 50.0
    dur_min: float = 0.3
    dur_max: float = 1.2
    rem_only: bool = True


class ComplexityRequest(BaseModel):
    """Signal complexity/entropy trajectory bin width (``bin_sec`` in s)."""

    bin_sec: float = 60.0


class PhysiologyRequest(BaseModel):
    """Autonomic polygraphy channel selection (``"AUTO"`` or explicit channel names)."""

    ecg_ch: str = "AUTO"
    emg_ch: str = "AUTO"
    resp_ch: str = "AUTO"


class BatchStartRequest(BaseModel):
    """Optional subset of ``BATCH_GROUP_LABELS`` keys for single-recording batch export."""

    groups: list[str] | None = None


class DynamicTopoRequest(BaseModel):
    """Dynamic/split-screen topomap controls: durations (s), ``slider_min`` (negative min), and compat ``theme``."""

    sub_win_sec: float = 30.0
    scale_mode: str = "Fixed Scale"
    compare_stim: bool = False
    slider_min: float = -5.0
    # Kept for frontend payload compatibility; styling happens client-side.
    theme: str = "light"
    pre_win_sec: float | None = None
    post_win_sec: float | None = None


class SpectrogramRequest(BaseModel):
    """STFT spectrogram settings: ``channels``, ``win_sec`` (s), and ``fmax`` (Hz)."""

    channels: list[str] = []
    win_sec: float = 4.0
    fmax: float = 25.0


class ExportTableRequest(BaseModel):
    """Table download/disk-save request supporting optional client ``table_data`` (within-subject)."""

    table: str = "master"
    fmt: str = "csv"
    save_dir: str = "."
    filename: str = ""
    groups: list[str] | None = None
    wide_scope: str = "summary"
    table_data: dict[str, Any] | None = None


class StudyRunRequest(BaseModel):
    """Batch Study execution payload: ``recording_keys``, ``min_clean_pct`` (%), ``min_clean_epochs``, and ``resume``."""

    recording_keys: list[str] = []
    min_clean_pct: float = 20.0
    min_clean_epochs: int = 3
    resume: bool = False


class StudyDrilldownRequest(BaseModel):
    """Batch Study drill-down entry payload (``recording_key`` and optional 0-based ``segment_idx``)."""

    recording_key: str
    segment_idx: int | None = None


class StudyCommitRequest(BaseModel):
    """Sparse optional per-recording overrides saved on drill-down commit (``None`` fields omitted)."""

    ref_channels: list[str] | None = None
    bad_channels: list[str] | None = None
    interp_channels: list[str] | None = None
    l_freq: float | None = None
    h_freq: float | None = None
    notch_freq: float | None = None
    epoch_len: float | None = None
    flat_uv: float | None = None
    ptp_uv: float | None = None
    step_uv_ms: float | None = None
    emg_uv: float | None = None
    flat_enabled: bool | None = None
    ptp_enabled: bool | None = None
    step_enabled: bool | None = None
    emg_enabled: bool | None = None
    rem_eog_ch1: str | None = None
    rem_eog_ch2: str | None = None
    rem_min_amp_uv: float | None = None
    rem_dur_min: float | None = None
    rem_dur_max: float | None = None
    rem_only: bool | None = None
    phys_ecg_ch: str | None = None
    phys_emg_ch: str | None = None
    phys_resp_ch: str | None = None
    fast_exit: bool = False
    background: bool = False


class StudyResetRequest(BaseModel):
    """Batch Study override reset request (defaults to active drill-down recording when ``None``)."""

    recording_key: str | None = None


class StudyExportRequest(BaseModel):
    """Batch Study workbook download/save options (`fmt`, sheet keys, ``wide_scope``)."""

    fmt: str = "xlsx"
    sheets: list[str] | None = None
    save_dir: str = "."
    filename: str = ""
    wide_scope: str = "summary"


class StudyExportStartRequest(StudyExportRequest):
    """Async Batch Study Phase 2 export job request (`mode`: ``save`` | ``download``)."""

    mode: str = "save"


class FigureExportRequest(BaseModel):
    """Server-side APA 7th figure export payload (`kind`, ``png``/``svg``, optional title, plot ``data``)."""

    kind: str
    fmt: str = "png"
    include_title: bool = False
    title: str = ""
    filename: str = ""
    data: dict[str, Any] = {}


class WithinSubjectModuleRequest(BaseModel):
    """Within-subject single-recording module aggregation request."""

    module: str
    scope: str = "mean"
    group_by: str = "event"
    cond_a: str | None = None
    cond_b: str | None = None
    params: dict[str, Any] = {}


class StudyGroupFigureRequest(BaseModel):
    """Multi-participant Group Figures computation request (anti-pseudoreplication settings)."""

    figure: str = "psd"
    group_by: str = "event"
    stage_filter: str = "all"
    exclude_flagged: bool = True
    error_bar: str = "sem"
    cond_a: str | None = None
    cond_b: str | None = None
    params: dict[str, Any] = {}


class StudyGroupStatsExportRequest(StudyGroupFigureRequest):
    """Group Figures participant-level stats table export request (`csv` or `xlsx`)."""

    fmt: str = "csv"


@app.get("/")
def index() -> FileResponse:
    """Serve ``static/index.html`` with no-cache headers."""
    return no_cache_index_response(STATIC_DIR)


@app.get("/favicon.ico")
def favicon() -> FileResponse:
    """Serve shared application icon."""
    return favicon_response(ICON_PATH)


@app.get("/api/state")
def get_state() -> dict[str, Any]:
    """Return initial application state plus local ``APP_VERSION``."""
    state = manager.get_initial_state()
    state["version"] = APP_VERSION
    return state


@app.get("/api/update-check")
async def get_update_check() -> dict[str, Any]:
    """Run non-blocking cached GitHub/remote version update check."""
    return await asyncio.to_thread(_get_cached_update_check)


@app.get("/api/lifecycle")
async def stream_lifecycle(request: Request) -> StreamingResponse:
    """Stream SSE lifecycle events for standalone window idle management."""
    return stream_lifecycle_response(request, lifecycle)


@app.post("/api/scan")
def scan_dirs(req: ScanRequest) -> dict[str, Any]:
    """Scan raw EEG and marker folders and return the recording catalog overview."""
    try:
        return manager.scan_directories(
            req.data_dir,
            req.markers_dir,
            persist=req.persist,
            auto_boot=req.auto_boot,
            force=req.force,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/scan/start")
def start_scan(req: ScanRequest) -> dict[str, Any]:
    """Reuse matching scanned folders or start an async background scan job."""
    try:
        return manager.start_scan_job(
            req.data_dir,
            req.markers_dir,
            persist=req.persist,
            auto_boot=req.auto_boot,
            force=req.force,
            scan_id=req.scan_id,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/scan/cancel")
def cancel_scan(req: ScanCancelRequest | None = Body(default=None)) -> dict[str, Any]:
    """Signal cooperative cancellation for an active directory scan job."""
    target_id = (req.scan_id or req.job_id) if req is not None else None
    return manager.cancel_scan_job(job_id=target_id)


@app.get("/api/scan/progress/{job_id}")
async def stream_scan_progress(job_id: str) -> StreamingResponse:
    """Stream SSE progress for a directory scan job."""
    return _stream_job_progress(job_id)


@app.get("/api/scan/result")
def get_scan_result(job_id: str | None = Query(default=None)) -> dict[str, Any]:
    """Return latest directory scan overview for ``job_id`` or current session."""
    try:
        return manager.get_scan_result(job_id=job_id)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/recording/select")
def select_recording(req: SelectRecordingRequest) -> dict[str, Any]:
    """Select an active recording by key (HTTP 404 if missing, 400 on other errors)."""
    try:
        return manager.select_recording(req.recording_key)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/target/update")
def update_target(req: TargetUpdateRequest) -> dict[str, Any]:
    """Update awakening marker, window duration, event filters, ``fs`` (Hz), and wake-snap settings."""
    try:
        return manager.update_target_params(
            awake_marker=req.awake_marker,
            window_min=req.window_min,
            event_markers=req.event_markers,
            fs=req.fs,
            hypno_markers=req.hypno_markers,
            snap_to_wake=req.snap_to_wake,
            snap_wake_tol_sec=req.snap_wake_tol_sec,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/hypno/markers")
def update_hypno_markers(req: HypnoMarkersRequest) -> dict[str, Any]:
    """Update overlay marker selection on the whole-night hypnogram."""
    try:
        return manager.update_hypno_markers(req.hypno_markers)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _stream_job_progress(job_id: str) -> StreamingResponse:
    """Stream job progress at 10 Hz over SSE, deduplicating unchanged status tuples.

    Terminates once status reaches ``"done"``, ``"error"``, or ``"cancelled"`` (or if
    ``job_id`` is unknown). Disables proxy buffering via ``X-Accel-Buffering: no``.
    """
    async def _event_stream():
        last_sig = None
        while True:
            job = manager.get_job_status(job_id)
            if job is None:
                payload = json.dumps({"status": "error", "error": f"Unknown job: {job_id}"})
                yield f"data: {payload}\n\n"
                return
            # Deduplicate 10 Hz poll ticks when status/progress fields are unchanged.
            sig = (
                job.get("status"),
                job.get("pct"),
                job.get("subtitle"),
                job.get("error"),
                job.get("completed_count"),
                job.get("matrix_rev"),
                job.get("eta_sec"),
                job.get("eta_mode"),
                job.get("active_rec_key"),
                job.get("active_stage"),
                job.get("active_step_progress"),
                job.get("active_completed_aw"),
                job.get("active_n_aw"),
            )
            if sig != last_sig:
                last_sig = sig
                yield f"data: {json.dumps(job)}\n\n"
            if job.get("status") in ("done", "error", "cancelled"):
                return
            await asyncio.sleep(0.1)

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        # Prevent proxy/WebView buffering so incremental progress frames flush immediately.
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/preprocess/config")
def sync_preprocess_config(req: PreprocessRequest) -> dict[str, Any]:
    """Sync montage/filter settings without starting preprocessing; updates stale indicator."""
    try:
        return manager.sync_preprocess_config(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/preprocess/start")
def start_preprocess(req: PreprocessRequest) -> dict[str, str]:
    """Start background preprocessing job and return ``{"job_id": ...}``."""
    try:
        job_id = manager.start_preprocess_job(req.model_dump())
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/preprocess/progress/{job_id}")
async def stream_preprocess_progress(job_id: str) -> StreamingResponse:
    """Stream SSE progress for a preprocessing job."""
    return _stream_job_progress(job_id)


@app.get("/api/preprocess/result")
def get_preprocess_result() -> dict[str, Any]:
    """Return latest preprocessed awakening metadata, validation PSD, and payloads (404 if absent)."""
    try:
        return manager.get_preprocess_result()
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/awakening/select")
def select_awakening(req: AwakeningSelectRequest) -> dict[str, Any]:
    """Switch active 0-based ``segment_idx`` and ``epoch_len`` (s), recomputing artifacts & PSD."""
    try:
        return manager.select_awakening(req.segment_idx, req.epoch_len)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/artifacts/evaluate")
def evaluate_artifacts(req: ArtifactsEvaluateRequest) -> dict[str, Any]:
    """Re-evaluate 4-criterion artifact thresholds and toggles for the active awakening."""
    try:
        return manager.evaluate_artifacts(
            req.flat_uv,
            req.ptp_uv,
            req.step_uv_ms,
            req.emg_uv,
            flat_enabled=req.flat_enabled,
            ptp_enabled=req.ptp_enabled,
            step_enabled=req.step_enabled,
            emg_enabled=req.emg_enabled,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/spectral/compute")
def compute_spectral(req: SpectralComputeRequest) -> dict[str, Any]:
    """Recompute Welch bandpower and PSD summary curve for the active awakening."""
    try:
        return manager.compute_spectral(req.band_preset, req.power_norm, req.psd_agg)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/spectral/aperiodic")
def compute_aperiodic(req: AperiodicRequest) -> dict[str, Any]:
    """Compute FOOOF-style ``1/f`` aperiodic decomposition over ``[fmin, fmax]`` Hz."""
    try:
        return manager.compute_aperiodic(req.fmin, req.fmax)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/trajectory/compute")
def compute_trajectory(req: TrajectoryRequest) -> dict[str, Any]:
    """Compute pre-awakening bandpower trajectory over ``bin_sec`` (s) bins."""
    try:
        return manager.compute_trajectory(req.bin_sec, req.channels)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/micro/compute")
def compute_micro(req: MicroRequest) -> dict[str, Any]:
    """Detect spindles (``sp_fmin``–``sp_fmax`` Hz), slow oscillations, and phase coupling."""
    try:
        return manager.compute_micro(req.sp_fmin, req.sp_fmax)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/asymmetry/compute")
def compute_asymmetry() -> dict[str, Any]:
    """Compute hemispheric asymmetry, anterior–posterior gradients, and Posterior Hot Zone."""
    try:
        return manager.compute_asymmetry()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/rem/compute")
def compute_rem(req: RemComputeRequest) -> dict[str, Any]:
    """Compute EOG REM density and phasic/tonic breakdown for the active awakening."""
    try:
        return manager.compute_rem(
            eog_ch1=req.eog_ch1,
            eog_ch2=req.eog_ch2,
            min_amp_uv=req.min_amp_uv,
            dur_min=req.dur_min,
            dur_max=req.dur_max,
            rem_only=req.rem_only,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/complexity/compute")
def compute_complexity(req: ComplexityRequest) -> dict[str, Any]:
    """Compute signal entropy, LZC, and Hjorth complexity metrics and trajectory."""
    try:
        return manager.compute_complexity(bin_sec=req.bin_sec)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/connectivity/compute")
def compute_connectivity() -> dict[str, Any]:
    """Compute pairwise ``dwPLI^2`` functional connectivity and Posterior Hot Zone metrics."""
    try:
        return manager.compute_connectivity()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/physiology/compute")
def compute_physiology(req: PhysiologyRequest) -> dict[str, Any]:
    """Compute ECG/HRV, Chin EMG atonia/twitches, and respiration physiology metrics."""
    try:
        return manager.compute_physiology(
            ecg_ch=req.ecg_ch,
            emg_ch=req.emg_ch,
            resp_ch=req.resp_ch,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/topomap/whole")
def get_whole_topomap(theme: str = Query("light")) -> dict[str, Any]:
    """Compute whole-window scalp topomap grids (``theme`` kept for client compatibility)."""
    try:
        return manager.get_whole_topomap()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/topomap/dynamic")
def get_dynamic_topomap(req: DynamicTopoRequest) -> dict[str, Any]:
    """Compute sliding-window or split-screen pre/post-stimulus scalp topomap grids."""
    try:
        return manager.get_dynamic_topomap(
            sub_win_sec=req.sub_win_sec,
            scale_mode=req.scale_mode,
            compare_stim=req.compare_stim,
            slider_min=req.slider_min,
            pre_win_sec=req.pre_win_sec,
            post_win_sec=req.post_win_sec,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/spectrogram/compute")
def compute_spectrogram(req: SpectrogramRequest) -> dict[str, Any]:
    """Compute pre-awakening STFT spectrogram across selected EEG ``channels``."""
    try:
        return manager.compute_spectrogram(req.channels, req.win_sec, req.fmax)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/batch/start")
def start_batch(req: BatchStartRequest | None = Body(default=None)) -> dict[str, str]:
    """Start single-recording batch export across all awakenings and return ``job_id``."""
    try:
        groups = req.groups if req is not None else None
        job_id = manager.start_batch_job(groups=groups)
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/batch/progress/{job_id}")
async def stream_batch_progress(job_id: str) -> StreamingResponse:
    """Stream SSE progress for a single-recording batch export job."""
    return _stream_job_progress(job_id)


@app.get("/api/batch/result")
def get_batch_result() -> dict[str, Any]:
    """Return latest single-recording batch sheets preview and export metadata."""
    try:
        return manager.get_batch_result()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/check")
def export_check(req: ExportTableRequest) -> dict[str, Any]:
    """Pre-flight writability, input-folder, and collision check for single-recording export."""
    try:
        return manager.check_table_export_safety(
            req.table,
            fmt=req.fmt,
            save_dir=req.save_dir or ".",
            filename=req.filename or None,
            groups=req.groups,
            wide_scope=req.wide_scope,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/download")
def export_download(req: ExportTableRequest) -> Response:
    """Download a single table or master batch package as CSV, ZIP, or XLSX."""
    try:
        res = manager.export_table(
            req.table,
            fmt=req.fmt,
            save_dir=None,
            filename=req.filename or None,
            groups=req.groups,
            wide_scope=req.wide_scope,
            table_data=req.table_data,
        )
        # export_table returns a 3-tuple whenever save_dir is None.
        assert isinstance(res, tuple)
        raw_bytes, fname, media_type = res
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": content_disposition_attachment(str(fname))},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/save")
def export_save(req: ExportTableRequest) -> dict[str, Any]:
    """Save a single table or master batch package to ``req.save_dir``."""
    try:
        res = manager.export_table(
            req.table,
            fmt=req.fmt,
            save_dir=req.save_dir,
            filename=req.filename or None,
            groups=req.groups,
            wide_scope=req.wide_scope,
            table_data=req.table_data,
        )
        # export_table returns a metadata dict whenever save_dir is non-None.
        assert isinstance(res, dict)
        return res
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/figure/export")
def export_apa_figure(req: FigureExportRequest) -> Response:
    """Render an APA 7th publication figure (300 DPI PNG or vector SVG) for download."""
    try:
        raw_bytes, media_type = render_apa_figure(
            kind=req.kind,
            data=req.data,
            fmt=req.fmt,
            include_title=req.include_title,
            title=req.title,
        )
        ext = ".svg" if media_type == "image/svg+xml" else ".png"
        # Strip directory segments from client filename and enforce matching .png/.svg extension.
        base = Path(str(req.filename or f"onera_{req.kind}{ext}").strip() or f"onera_{req.kind}{ext}").name
        stem = Path(base).stem or f"onera_{req.kind}"
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": content_disposition_attachment(f"{stem}{ext}")},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/study/catalog")
def get_study_catalog() -> dict[str, Any]:
    """Return Batch Study recording catalog, global configuration summary, and QC status."""
    try:
        return manager.get_study_catalog()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/run")
def start_study_run(req: StudyRunRequest) -> dict[str, str]:
    """Start sequential Batch Study execution across selected recordings (or resume remaining)."""
    try:
        job_id = manager.start_study_batch_job(
            recording_keys=req.recording_keys,
            min_clean_pct=req.min_clean_pct,
            min_clean_epochs=req.min_clean_epochs,
            resume=req.resume,
        )
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/cancel")
def cancel_study_run() -> dict[str, Any]:
    """Signal cooperative cancellation for the active Batch Study job."""
    return manager.cancel_study_batch_job()


@app.get("/api/study/progress/{job_id}")
async def stream_study_progress(job_id: str) -> StreamingResponse:
    """Stream SSE progress for a Batch Study job."""
    return _stream_job_progress(job_id)


@app.get("/api/study/job/{job_id}")
def get_study_job_status(job_id: str) -> dict[str, Any]:
    """Return current status snapshot for a Batch Study or Export job."""
    job = manager.get_job_status(job_id)
    if job is None:
        return {"job_id": job_id, "status": "unknown"}
    return job


@app.get("/api/study/result")
def get_study_result(include_sheets: bool = Query(default=True)) -> dict[str, Any]:
    """Return current Batch Study QC matrix and optional truncated 200-row sheet previews."""
    try:
        return manager.get_study_result(include_sheets=include_sheets)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/drilldown/enter")
def enter_study_drilldown(req: StudyDrilldownRequest) -> dict[str, Any]:
    """Load a Batch Study recording into Single mode for per-recording inspection/overrides (404 if missing)."""
    try:
        return manager.enter_study_drilldown(req.recording_key, req.segment_idx)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/drilldown/commit")
def commit_study_drilldown(req: StudyCommitRequest | None = Body(default=None)) -> dict[str, Any]:
    """Commit drill-down overrides for the active recording, recompute it (inline or background), and restore global defaults."""
    try:
        # Exclude unset None fields so sparse override semantics preserve existing values.
        fast_exit = bool(req.fast_exit) if req is not None else False
        background = bool(req.background) if req is not None else False
        ui_state = req.model_dump(exclude_none=True, exclude={"fast_exit", "background"}) if req is not None else None
        return manager.commit_study_drilldown(ui_state=ui_state, fast_exit=fast_exit, background=background)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/drilldown/reset")
def reset_study_drilldown(req: StudyResetRequest | None = Body(default=None)) -> dict[str, Any]:
    """Clear per-recording overrides and re-enter drill-down using global baseline settings."""
    try:
        rk = req.recording_key if req is not None else None
        return manager.reset_study_drilldown(rk)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/export/check")
def study_export_check(req: StudyExportRequest) -> dict[str, Any]:
    """Pre-flight writability, input-folder, and collision check before Batch Study Phase 2 export."""
    try:
        return manager.check_study_export_safety(
            fmt=req.fmt,
            sheets=req.sheets,
            save_dir=req.save_dir or ".",
            filename=req.filename or None,
            wide_scope=req.wide_scope,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/export/download")
def study_export_download(req: StudyExportRequest) -> Response:
    """Download consolidated Batch Study sheets as CSV, ZIP, or XLSX."""
    try:
        res = manager.export_study_master(
            fmt=req.fmt,
            sheets=req.sheets,
            save_dir=None,
            filename=req.filename or None,
            wide_scope=req.wide_scope,
        )
        # export_study_master returns a 3-tuple whenever save_dir is None.
        assert isinstance(res, tuple)
        raw_bytes, fname, media_type = res
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": content_disposition_attachment(str(fname))},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/export/save")
def study_export_save(req: StudyExportRequest) -> dict[str, Any]:
    """Save consolidated Batch Study workbook/CSV/ZIP to ``req.save_dir``."""
    try:
        res = manager.export_study_master(
            fmt=req.fmt,
            sheets=req.sheets,
            save_dir=req.save_dir,
            filename=req.filename or None,
            wide_scope=req.wide_scope,
        )
        # export_study_master returns a metadata dict whenever save_dir is non-None.
        assert isinstance(res, dict)
        return res
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/export/start")
def start_study_export(req: StudyExportStartRequest) -> dict[str, str]:
    """Start async Phase 2 computation + packaging job for Batch Study export."""
    try:
        job_id = manager.start_study_export_job(
            mode=req.mode,
            fmt=req.fmt,
            sheets=req.sheets,
            save_dir=req.save_dir or ".",
            filename=req.filename or None,
            wide_scope=req.wide_scope,
        )
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/export/cancel")
def cancel_study_export() -> dict[str, Any]:
    """Signal cooperative cancellation for the active Batch Study export job."""
    return manager.cancel_study_export_job()


@app.get("/api/study/export/progress/{job_id}")
async def stream_study_export_progress(job_id: str) -> StreamingResponse:
    """Stream SSE progress for a Batch Study export job."""
    return _stream_job_progress(job_id)


@app.get("/api/study/export/artifact/{job_id}")
def get_study_export_artifact(job_id: str) -> Response:
    """Download packaged file bytes produced by a completed Batch Study export job."""
    try:
        raw_bytes, fname, media_type = manager.get_study_export_artifact(job_id)
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": content_disposition_attachment(str(fname))},
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/within-subject/module")
def compute_within_subject_module_route(req: WithinSubjectModuleRequest) -> dict[str, Any]:
    """Compute within-subject aggregated payload for one analysis module."""
    try:
        return manager.compute_within_subject_module(
            module=req.module,
            scope=req.scope,
            group_by=req.group_by,
            cond_a=req.cond_a,
            cond_b=req.cond_b,
            params=req.params,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/group-figures/compute")
def compute_study_group_figure_route(req: StudyGroupFigureRequest) -> dict[str, Any]:
    """Compute participant-first grand-average Batch Study figure payload."""
    try:
        return manager.compute_study_group_figure(
            figure=req.figure,
            group_by=req.group_by,
            stage_filter=req.stage_filter,
            exclude_flagged=req.exclude_flagged,
            error_bar=req.error_bar,
            cond_a=req.cond_a,
            cond_b=req.cond_b,
            params=req.params,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/group-figures/export-stats")
def export_study_group_stats_route(req: StudyGroupStatsExportRequest) -> Response:
    """Download participant-level statistics backing a Batch Study group figure."""
    try:
        raw_bytes, fname, media_type = manager.export_study_group_stats(
            figure=req.figure,
            group_by=req.group_by,
            stage_filter=req.stage_filter,
            exclude_flagged=req.exclude_flagged,
            error_bar=req.error_bar,
            cond_a=req.cond_a,
            cond_b=req.cond_b,
            params=req.params,
            fmt=req.fmt,
        )
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": content_disposition_attachment(str(fname))},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
