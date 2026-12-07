"""FastAPI application routes for Onera PreAwakening."""

from __future__ import annotations

import asyncio
import json
import re
import threading
import tomllib
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .apa_figures import render_apa_figure
from .session import PreAwakeningManager

STATIC_DIR = Path(__file__).resolve().parent / "static"
REPO_ROOT = Path(__file__).resolve().parent.parent
FAVICON_PATH = REPO_ROOT / "assets" / "onera_icon.ico"
GITHUB_REPO = "alexandru-lupu-sci/Onera"
GITHUB_LATEST_RELEASE_API = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
GITHUB_RELEASES_URL = f"https://github.com/{GITHUB_REPO}/releases"


def _normalize_version(raw: str) -> str:
    cleaned = (raw or "").strip()
    if cleaned.lower().startswith("v"):
        cleaned = cleaned[1:]
    return cleaned


def _parse_version_key(raw: str) -> tuple[tuple[int, ...], int, tuple[tuple[int, int | str], ...]]:
    """Build a comparable SemVer tuple (final releases sort above pre-releases without TypeError)."""
    cleaned = _normalize_version(raw)
    base, _, _build = cleaned.partition("+")
    core_str, has_pre, pre_str = base.partition("-")
    nums: list[int] = []
    for part in core_str.split("."):
        match = re.match(r"^(\d+)", part.strip())
        if match:
            nums.append(int(match.group(1)))
    while len(nums) < 3:
        nums.append(0)
    is_final = 0 if (has_pre and pre_str.strip()) else 1
    pre_parts: list[tuple[int, int | str]] = []
    if not is_final:
        for token in re.split(r"[.\-_]+", pre_str.strip().lower()):
            if not token:
                continue
            pre_parts.append((0, int(token)) if token.isdigit() else (1, token))
    return (tuple(nums), is_final, tuple(pre_parts))


def _is_newer_version(candidate: str, current: str) -> bool:
    return _parse_version_key(candidate) > _parse_version_key(current)


def get_local_version() -> str:
    pyproject = REPO_ROOT / "pyproject.toml"
    try:
        data = tomllib.loads(pyproject.read_text(encoding="utf-8"))
        version = data.get("project", {}).get("version")
        if isinstance(version, str) and version.strip():
            return _normalize_version(version)
    except Exception:
        pass
    return "0.0.0"


APP_VERSION = get_local_version()
_update_cache_lock = threading.Lock()
_update_cache: dict[str, Any] | None = None


def _check_github_latest_release(timeout: float = 3.0) -> dict[str, Any]:
    base_result: dict[str, Any] = {
        "available": False,
        "current_version": APP_VERSION,
        "latest_version": None,
        "release_url": GITHUB_RELEASES_URL,
        "release_name": None,
    }
    req = urllib.request.Request(
        GITHUB_LATEST_RELEASE_API,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": f"Onera-PreAwakening/{APP_VERSION}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return base_result

    if not isinstance(payload, dict):
        return base_result
    tag = _normalize_version(str(payload.get("tag_name") or ""))
    if not tag:
        return base_result

    html_url = str(payload.get("html_url") or "")
    if not html_url.startswith("https://github.com/"):
        html_url = GITHUB_RELEASES_URL
    release_name = payload.get("name")
    return {
        "available": _is_newer_version(tag, APP_VERSION),
        "current_version": APP_VERSION,
        "latest_version": tag,
        "release_url": html_url,
        "release_name": str(release_name) if isinstance(release_name, str) and release_name.strip() else None,
    }


def _get_cached_update_check() -> dict[str, Any]:
    """Check GitHub Releases once per process, keeping network I/O outside the cache lock."""
    global _update_cache
    with _update_cache_lock:
        if _update_cache is not None:
            return dict(_update_cache)
    result = _check_github_latest_release(timeout=3.0)
    with _update_cache_lock:
        if _update_cache is None:
            _update_cache = result
        return dict(_update_cache)


class NoCacheStaticFiles(StaticFiles):
    """Serve static assets with strict no-cache headers for WebView2 reliability."""

    async def get_response(self, path: str, scope: Any) -> Response:
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        return response


app = FastAPI(title="Onera PreAwakening", version=APP_VERSION)
app.mount("/static", NoCacheStaticFiles(directory=str(STATIC_DIR)), name="static")

manager = PreAwakeningManager()


class LifecycleManager:
    """Track connected browser clients and trigger clean auto-exit after a grace period."""

    def __init__(self) -> None:
        self.auto_exit_enabled: bool = False
        self.active_clients: int = 0
        self.ever_connected: bool = False
        self.grace_seconds: float = 5.0
        self.is_shutting_down: bool = False
        self._shutdown_callback: Callable[[], None] | None = None
        self._shutdown_task: asyncio.Task[None] | None = None
        self._shutdown_triggered: bool = False

    def configure(
        self,
        shutdown_callback: Callable[[], None] | None,
        grace_seconds: float = 5.0,
        enabled: bool = True,
    ) -> None:
        self._shutdown_callback = shutdown_callback
        self.grace_seconds = float(grace_seconds)
        self.auto_exit_enabled = bool(enabled)
        self.is_shutting_down = False
        self._shutdown_triggered = False

    def mark_shutting_down(self) -> None:
        self.is_shutting_down = True
        if self._shutdown_task is not None and not self._shutdown_task.done():
            try:
                self._shutdown_task.cancel()
            except Exception:
                pass
        self._shutdown_task = None

    def on_connect(self) -> None:
        self.active_clients += 1
        self.ever_connected = True
        if self._shutdown_task is not None and not self._shutdown_task.done():
            self._shutdown_task.cancel()
        self._shutdown_task = None

    def on_disconnect(self) -> None:
        self.active_clients = max(0, self.active_clients - 1)
        if (
            self.auto_exit_enabled
            and self.ever_connected
            and self.active_clients == 0
            and not self._shutdown_triggered
            and not self.is_shutting_down
        ):
            if self._shutdown_task is not None and not self._shutdown_task.done():
                self._shutdown_task.cancel()
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
            if loop is not None:
                self._shutdown_task = loop.create_task(self._grace_shutdown_loop())

    async def _grace_shutdown_loop(self) -> None:
        """Wait out the refresh grace window and any active DSP/batch jobs before exiting."""
        try:
            await asyncio.sleep(self.grace_seconds)
            if self.active_clients > 0 or not self.auto_exit_enabled or self.is_shutting_down:
                return
            while manager.has_active_jobs():
                await asyncio.sleep(1.0)
                if self.active_clients > 0 or not self.auto_exit_enabled or self.is_shutting_down:
                    return
            if (
                self.active_clients == 0
                and self.auto_exit_enabled
                and not self._shutdown_triggered
                and not self.is_shutting_down
            ):
                self._shutdown_triggered = True
                self.is_shutting_down = True
                if self._shutdown_callback is not None:
                    self._shutdown_callback()
        except asyncio.CancelledError:
            return


lifecycle = LifecycleManager()


class ScanRequest(BaseModel):
    data_dir: str
    markers_dir: str = ""


class SelectRecordingRequest(BaseModel):
    recording_key: str


class TargetUpdateRequest(BaseModel):
    awake_marker: str
    window_min: float = 10.0
    event_markers: list[str] = []
    fs: float = 500.0
    hypno_markers: list[str] | None = None
    snap_to_wake: bool = False
    snap_wake_tol_sec: float = 60.0


class HypnoMarkersRequest(BaseModel):
    hypno_markers: list[str] = []


class PreprocessRequest(BaseModel):
    ref_channels: list[str] = []
    bad_channels: list[str] = []
    interp_channels: list[str] = []
    l_freq: float | None = 0.3
    h_freq: float | None = 45.0
    notch_freq: float | None = 50.0


class PreprocessConfigSyncRequest(BaseModel):
    ref_channels: list[str] = []
    bad_channels: list[str] = []
    interp_channels: list[str] = []
    l_freq: float | None = 0.3
    h_freq: float | None = 45.0
    notch_freq: float | None = 50.0


class AwakeningSelectRequest(BaseModel):
    segment_idx: int = 0
    epoch_len: float = 4.0


class ArtifactsEvaluateRequest(BaseModel):
    flat_uv: float = 0.5
    ptp_uv: float = 400.0
    step_uv_ms: float = 50.0
    emg_uv: float = 100.0


class SpectralComputeRequest(BaseModel):
    band_preset: str
    power_norm: str
    psd_agg: str


class EpochOverrideRequest(BaseModel):
    ep_idx: int | None = None
    action: str = "auto"


class AperiodicRequest(BaseModel):
    fmin: float = 1.0
    fmax: float = 40.0


class TrajectoryRequest(BaseModel):
    bin_sec: float = 60.0
    channels: list[str] = []


class MicroRequest(BaseModel):
    sp_fmin: float = 12.0
    sp_fmax: float = 15.0


class RemComputeRequest(BaseModel):
    eog_ch1: str = "AUTO"
    eog_ch2: str = "AUTO"
    min_amp_uv: float = 50.0
    dur_min: float = 0.3
    dur_max: float = 1.2
    rem_only: bool = True


class ComplexityRequest(BaseModel):
    bin_sec: float = 60.0


class PhysiologyRequest(BaseModel):
    ecg_ch: str = "AUTO"
    emg_ch: str = "AUTO"
    resp_ch: str = "AUTO"


class BatchStartRequest(BaseModel):
    groups: list[str] | None = None


class DynamicTopoRequest(BaseModel):
    sub_win_sec: float = 30.0
    scale_mode: str = "Fixed Scale"
    compare_stim: bool = False
    slider_min: float = -5.0
    theme: str = "light"
    pre_win_sec: float | None = None
    post_win_sec: float | None = None


class SpectrogramRequest(BaseModel):
    channels: list[str] = []
    win_sec: float = 4.0
    fmax: float = 25.0


class ExportCsvRequest(BaseModel):
    table: str = "master"
    fmt: str = "csv"
    save_dir: str = "."
    filename: str = ""
    groups: list[str] | None = None
    wide_scope: str = "summary"


class StudyRunRequest(BaseModel):
    recording_keys: list[str] = []
    min_clean_pct: float = 20.0
    min_clean_epochs: int = 3


class StudyDrilldownRequest(BaseModel):
    recording_key: str
    segment_idx: int | None = None


class StudyCommitRequest(BaseModel):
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
    rem_eog_ch1: str | None = None
    rem_eog_ch2: str | None = None
    rem_min_amp_uv: float | None = None
    rem_dur_min: float | None = None
    rem_dur_max: float | None = None
    rem_only: bool | None = None
    phys_ecg_ch: str | None = None
    phys_emg_ch: str | None = None
    phys_resp_ch: str | None = None


class StudyResetRequest(BaseModel):
    recording_key: str | None = None


class StudyExportRequest(BaseModel):
    fmt: str = "xlsx"
    sheets: list[str] | None = None
    save_dir: str = "."
    filename: str = ""
    wide_scope: str = "summary"


class FigureExportRequest(BaseModel):
    kind: str
    fmt: str = "png"
    include_title: bool = False
    title: str = ""
    filename: str = ""
    data: dict[str, Any] = {}


class WithinSubjectModuleRequest(BaseModel):
    module: str
    scope: str = "mean"
    group_by: str = "event"
    cond_a: str | None = None
    cond_b: str | None = None
    params: dict[str, Any] = {}


class StudyGroupFigureRequest(BaseModel):
    figure: str = "psd"
    group_by: str = "event"
    stage_filter: str = "all"
    exclude_flagged: bool = True
    error_bar: str = "sem"
    cond_a: str | None = None
    cond_b: str | None = None
    params: dict[str, Any] = {}


class StudyGroupStatsExportRequest(StudyGroupFigureRequest):
    fmt: str = "csv"


@app.get("/")
def index() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "index.html",
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


@app.get("/favicon.ico")
def favicon() -> FileResponse:
    if not FAVICON_PATH.is_file():
        raise HTTPException(status_code=404, detail="Favicon not found")
    return FileResponse(
        FAVICON_PATH,
        media_type="image/x-icon",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.get("/api/state")
def get_state() -> dict[str, Any]:
    state = manager.get_initial_state()
    state["version"] = APP_VERSION
    return state


@app.get("/api/update-check")
async def get_update_check() -> dict[str, Any]:
    return await asyncio.to_thread(_get_cached_update_check)


@app.get("/api/lifecycle")
async def stream_lifecycle(request: Request) -> StreamingResponse:
    lifecycle.on_connect()

    async def _event_stream():
        tick = 0
        try:
            yield "event: connected\ndata: ok\n\n"
            while not lifecycle.is_shutting_down:
                if await request.is_disconnected():
                    break
                await asyncio.sleep(0.25)
                tick += 1
                if tick % 20 == 0:
                    yield ": ping\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            lifecycle.on_disconnect()

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/scan")
def scan_dirs(req: ScanRequest) -> dict[str, Any]:
    try:
        return manager.scan_directories(req.data_dir, req.markers_dir)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/recording/select")
def select_recording(req: SelectRecordingRequest) -> dict[str, Any]:
    try:
        return manager.select_recording(req.recording_key)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/target/update")
def update_target(req: TargetUpdateRequest) -> dict[str, Any]:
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
    try:
        return manager.update_hypno_markers(req.hypno_markers)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _stream_job_progress(job_id: str) -> StreamingResponse:
    """Stream job progress over SSE, deduplicating unchanged polling ticks."""
    async def _event_stream():
        last_sig = None
        while True:
            job = manager.get_job_status(job_id)
            if job is None:
                payload = json.dumps({"status": "error", "error": f"Unknown job: {job_id}"})
                yield f"data: {payload}\n\n"
                return
            sig = (job.get("status"), job.get("pct"), job.get("subtitle"), job.get("error"), job.get("completed_count"))
            if sig != last_sig:
                last_sig = sig
                yield f"data: {json.dumps(job)}\n\n"
            if job.get("status") in ("done", "error", "cancelled"):
                return
            await asyncio.sleep(0.1)

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/preprocess/config")
def sync_preprocess_config(req: PreprocessConfigSyncRequest) -> dict[str, Any]:
    try:
        return manager.sync_preprocess_config(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/preprocess/start")
def start_preprocess(req: PreprocessRequest) -> dict[str, str]:
    try:
        job_id = manager.start_preprocess_job(req.model_dump())
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/preprocess/progress/{job_id}")
async def stream_preprocess_progress(job_id: str) -> StreamingResponse:
    return _stream_job_progress(job_id)


@app.get("/api/preprocess/result")
def get_preprocess_result() -> dict[str, Any]:
    try:
        return manager.get_preprocess_result()
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/awakening/select")
def select_awakening(req: AwakeningSelectRequest) -> dict[str, Any]:
    try:
        return manager.select_awakening(req.segment_idx, req.epoch_len)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/artifacts/evaluate")
def evaluate_artifacts(req: ArtifactsEvaluateRequest) -> dict[str, Any]:
    try:
        return manager.evaluate_artifacts(req.flat_uv, req.ptp_uv, req.step_uv_ms, req.emg_uv)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/spectral/compute")
def compute_spectral(req: SpectralComputeRequest) -> dict[str, Any]:
    try:
        return manager.compute_spectral(req.band_preset, req.power_norm, req.psd_agg)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/artifacts/epoch/{ep_idx}")
def get_epoch_waveform(ep_idx: int) -> dict[str, Any]:
    try:
        return manager.get_epoch_waveform(ep_idx)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/artifacts/override")
def override_artifact_epoch(req: EpochOverrideRequest) -> dict[str, Any]:
    try:
        return manager.set_epoch_override(req.ep_idx, req.action)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/spectral/aperiodic")
def compute_aperiodic(req: AperiodicRequest) -> dict[str, Any]:
    try:
        return manager.compute_aperiodic(req.fmin, req.fmax)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/trajectory/compute")
def compute_trajectory(req: TrajectoryRequest) -> dict[str, Any]:
    try:
        return manager.compute_trajectory(req.bin_sec, req.channels)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/micro/compute")
def compute_micro(req: MicroRequest) -> dict[str, Any]:
    try:
        return manager.compute_micro(req.sp_fmin, req.sp_fmax)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/asymmetry/compute")
def compute_asymmetry() -> dict[str, Any]:
    try:
        return manager.compute_asymmetry()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/rem/compute")
def compute_rem(req: RemComputeRequest) -> dict[str, Any]:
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
    try:
        return manager.compute_complexity(bin_sec=req.bin_sec)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/connectivity/compute")
def compute_connectivity() -> dict[str, Any]:
    try:
        return manager.compute_connectivity()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/physiology/compute")
def compute_physiology(req: PhysiologyRequest) -> dict[str, Any]:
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
    try:
        return manager.get_whole_topomap()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/topomap/dynamic")
def get_dynamic_topomap(req: DynamicTopoRequest) -> dict[str, Any]:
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
    try:
        return manager.compute_spectrogram(req.channels, req.win_sec, req.fmax)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/batch/start")
def start_batch(req: BatchStartRequest | None = Body(default=None)) -> dict[str, str]:
    try:
        groups = req.groups if req is not None else None
        job_id = manager.start_batch_job(groups=groups)
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/batch/progress/{job_id}")
async def stream_batch_progress(job_id: str) -> StreamingResponse:
    return _stream_job_progress(job_id)


@app.get("/api/batch/result")
def get_batch_result() -> dict[str, Any]:
    try:
        return manager.get_batch_result()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/download")
def export_download(req: ExportCsvRequest) -> Response:
    try:
        res = manager.export_table(
            req.table,
            fmt=req.fmt,
            save_dir=None,
            filename=req.filename or None,
            groups=req.groups,
            wide_scope=req.wide_scope,
        )
        assert isinstance(res, tuple)
        raw_bytes, fname, media_type = res
        safe_name = str(fname).replace('"', "")
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/save")
def export_save(req: ExportCsvRequest) -> dict[str, Any]:
    try:
        res = manager.export_table(
            req.table,
            fmt=req.fmt,
            save_dir=req.save_dir,
            filename=req.filename or None,
            groups=req.groups,
            wide_scope=req.wide_scope,
        )
        assert isinstance(res, dict)
        return res
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/figure/export")
def export_apa_figure(req: FigureExportRequest) -> Response:
    try:
        raw_bytes, media_type = render_apa_figure(
            kind=req.kind,
            data=req.data,
            fmt=req.fmt,
            include_title=req.include_title,
            title=req.title,
        )
        ext = ".svg" if media_type == "image/svg+xml" else ".png"
        base = Path(str(req.filename or f"onera_{req.kind}{ext}").strip() or f"onera_{req.kind}{ext}").name
        stem = Path(base).stem or f"onera_{req.kind}"
        safe_name = f"{stem}{ext}".replace('"', "")
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/study/catalog")
def get_study_catalog() -> dict[str, Any]:
    try:
        return manager.get_study_catalog()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/run")
def start_study_run(req: StudyRunRequest) -> dict[str, str]:
    try:
        job_id = manager.start_study_batch_job(
            recording_keys=req.recording_keys,
            min_clean_pct=req.min_clean_pct,
            min_clean_epochs=req.min_clean_epochs,
        )
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/cancel")
def cancel_study_run() -> dict[str, Any]:
    return manager.cancel_study_batch_job()


@app.get("/api/study/progress/{job_id}")
async def stream_study_progress(job_id: str) -> StreamingResponse:
    return _stream_job_progress(job_id)


@app.get("/api/study/result")
def get_study_result() -> dict[str, Any]:
    try:
        return manager.get_study_result()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/drilldown/enter")
def enter_study_drilldown(req: StudyDrilldownRequest) -> dict[str, Any]:
    try:
        return manager.enter_study_drilldown(req.recording_key, req.segment_idx)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/drilldown/commit")
def commit_study_drilldown(req: StudyCommitRequest | None = Body(default=None)) -> dict[str, Any]:
    try:
        ui_state = req.model_dump(exclude_none=True) if req is not None else None
        return manager.commit_study_drilldown(ui_state=ui_state)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/drilldown/reset")
def reset_study_drilldown(req: StudyResetRequest | None = Body(default=None)) -> dict[str, Any]:
    try:
        rk = req.recording_key if req is not None else None
        return manager.reset_study_drilldown(rk)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/export/download")
def study_export_download(req: StudyExportRequest) -> Response:
    try:
        res = manager.export_study_master(
            fmt=req.fmt,
            sheets=req.sheets,
            save_dir=None,
            filename=req.filename or None,
            wide_scope=req.wide_scope,
        )
        assert isinstance(res, tuple)
        raw_bytes, fname, media_type = res
        safe_name = str(fname).replace('"', "")
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/study/export/save")
def study_export_save(req: StudyExportRequest) -> dict[str, Any]:
    try:
        res = manager.export_study_master(
            fmt=req.fmt,
            sheets=req.sheets,
            save_dir=req.save_dir,
            filename=req.filename or None,
            wide_scope=req.wide_scope,
        )
        assert isinstance(res, dict)
        return res
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/within-subject/module")
def compute_within_subject_module_route(req: WithinSubjectModuleRequest) -> dict[str, Any]:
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
        safe_name = str(fname).replace('"', "")
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
