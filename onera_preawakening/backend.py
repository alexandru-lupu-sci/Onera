"""FastAPI application routes for Onera PreAwakening."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
import json
from pathlib import Path
import re
import threading
import tomllib
import urllib.request
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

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
    global _update_cache
    with _update_cache_lock:
        if _update_cache is not None:
            return dict(_update_cache)
    result = _check_github_latest_release(timeout=3.0)
    with _update_cache_lock:
        if _update_cache is None:
            _update_cache = result
        return dict(_update_cache)


app = FastAPI(title="Onera PreAwakening", version=APP_VERSION)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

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

    def reset(self) -> None:
        self.mark_shutting_down()
        self.auto_exit_enabled = False
        self.active_clients = 0
        self.ever_connected = False
        self.grace_seconds = 5.0
        self.is_shutting_down = False
        self._shutdown_callback = None
        self._shutdown_triggered = False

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


# ------------------------------------------------------------------
# Request Models
# ------------------------------------------------------------------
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


# ------------------------------------------------------------------
# Core Shell & Lifecycle Routes
# ------------------------------------------------------------------
@app.get("/")
def index() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "index.html",
        headers={"Cache-Control": "no-cache"},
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


# ------------------------------------------------------------------
# Discovery, Targeting & Whole-Night Routes
# ------------------------------------------------------------------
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


# ------------------------------------------------------------------
# Signal Pre-Processing & Job Progress SSE
# ------------------------------------------------------------------
def _stream_job_progress(job_id: str) -> StreamingResponse:
    async def _event_stream():
        last_sig = None
        while True:
            job = manager.get_job_status(job_id)
            if job is None:
                payload = json.dumps({"status": "error", "error": f"Unknown job: {job_id}"})
                yield f"data: {payload}\n\n"
                return
            sig = (job.get("status"), job.get("pct"), job.get("subtitle"), job.get("error"))
            if sig != last_sig:
                last_sig = sig
                yield f"data: {json.dumps(job)}\n\n"
            if job.get("status") in ("done", "error"):
                return
            await asyncio.sleep(0.1)

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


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


# ------------------------------------------------------------------
# Awakening Inspection, Artifact Rejection & Spectral PSD
# ------------------------------------------------------------------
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


# ------------------------------------------------------------------
# Scalp Topomaps & STFT Spectrogram
# ------------------------------------------------------------------
@app.get("/api/topomap/whole")
def get_whole_topomap(theme: str = Query("light")) -> dict[str, Any]:
    try:
        return manager.get_whole_topomap(theme=theme)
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
            theme=req.theme,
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


# ------------------------------------------------------------------
# Batch Session Summary & CSV Export
# ------------------------------------------------------------------
@app.post("/api/batch/start")
def start_batch() -> dict[str, str]:
    try:
        job_id = manager.start_batch_job()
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
        res = manager.export_table(req.table, fmt=req.fmt, save_dir=None, filename=req.filename or None)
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
        res = manager.export_table(req.table, fmt=req.fmt, save_dir=req.save_dir, filename=req.filename or None)
        assert isinstance(res, dict)
        return res
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
