"""FastAPI application routes for Onera SleepScorer."""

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

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .session import SessionManager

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
            "User-Agent": f"Onera-SleepScorer/{APP_VERSION}",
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


app = FastAPI(title="Onera SleepScorer", version=APP_VERSION)
app.mount("/static", NoCacheStaticFiles(directory=str(STATIC_DIR)), name="static")

manager = SessionManager()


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
    output_dir: str = ""


class SelectRecordingRequest(BaseModel):
    recording_key: str


class StageEditRequest(BaseModel):
    epochs: list[int]
    stage: str


class MaEditRequest(BaseModel):
    epochs: list[int]


class ConsensusAcceptRequest(BaseModel):
    epochs: list[int]
    scorer: int


class EnsureChannelRequest(BaseModel):
    channel: str


class ExportRequest(BaseModel):
    fmt_key: str = "markers"
    output_dir: str = "."
    filename: str = ""
    use_rk: bool = False
    include_events: bool = True


class HypnogramImageExportRequest(BaseModel):
    style: str = "theme"
    theme: str = "light"
    fmt: str = "png"
    show_events: bool = False
    selected_markers: list[str] | None = None
    show_ma: bool = False
    highlight_rem: bool = True
    include_title: bool = False
    use_rk: bool = False
    title: str = ""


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
        return manager.scan_directories(req.data_dir, req.output_dir)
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


@app.post("/api/score/start")
def start_score(
    config: str = Form(...),
    resume_file: UploadFile | None = File(None),
    scorer1_file: UploadFile | None = File(None),
    scorer2_file: UploadFile | None = File(None),
) -> dict[str, str]:
    try:
        cfg = json.loads(config)
        if not isinstance(cfg, dict):
            raise ValueError("Invalid scoring config payload.")
        resume_bytes: bytes | None = None
        resume_name: str | None = None
        if resume_file is not None and resume_file.filename:
            resume_bytes = resume_file.file.read()
            resume_name = resume_file.filename
        s1_bytes: bytes | None = None
        s1_name: str | None = None
        if scorer1_file is not None and scorer1_file.filename:
            s1_bytes = scorer1_file.file.read()
            s1_name = scorer1_file.filename
        s2_bytes: bytes | None = None
        s2_name: str | None = None
        if scorer2_file is not None and scorer2_file.filename:
            s2_bytes = scorer2_file.file.read()
            s2_name = scorer2_file.filename
        job_id = manager.start_scoring_job(
            cfg,
            resume_bytes=resume_bytes,
            resume_filename=resume_name,
            scorer1_bytes=s1_bytes,
            scorer1_filename=s1_name,
            scorer2_bytes=s2_bytes,
            scorer2_filename=s2_name,
        )
        return {"job_id": job_id}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/score/status/{job_id}")
def get_score_status(job_id: str) -> dict[str, Any]:
    job = manager.get_job_status(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job not found: {job_id}")
    return job


@app.get("/api/score/progress/{job_id}")
async def stream_score_progress(job_id: str) -> StreamingResponse:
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


@app.get("/api/session")
def get_session() -> dict[str, Any]:
    try:
        return manager.get_serialized_session()
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.post("/api/edits/stage")
def edit_stage(req: StageEditRequest) -> dict[str, Any]:
    try:
        return manager.apply_stage_edit(req.epochs, req.stage)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/ma")
def edit_ma(req: MaEditRequest) -> dict[str, Any]:
    try:
        return manager.toggle_ma(req.epochs)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/consensus_accept")
def edit_consensus_accept(req: ConsensusAcceptRequest) -> dict[str, Any]:
    try:
        return manager.accept_consensus_scorer(req.epochs, req.scorer)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/undo")
def edit_undo() -> dict[str, Any]:
    try:
        return manager.undo_last_edit()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/edits/clear")
def edit_clear() -> dict[str, Any]:
    try:
        return manager.clear_all_edits()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/channels/ensure")
def ensure_channel(req: EnsureChannelRequest) -> dict[str, Any]:
    res = manager.ensure_display_channel(req.channel)
    if res is None:
        raise HTTPException(status_code=404, detail=f"Channel unavailable: {req.channel}")
    return {
        "name": res["name"],
        "type": res["type"],
        "unit": res["unit"],
        "color": res["color"],
        "ylim": res["ylim"],
        "encodeMax": res["encodeMax"],
    }


@app.get("/api/waveforms")
def get_waveforms(
    start_ep: int | None = Query(None, ge=0),
    end_ep: int | None = Query(None, gt=0),
    epochs: str | None = Query(None),
    channels: list[str] = Query(...),
) -> Response:
    try:
        with manager._lock:
            known_chs = set(
                (manager.scored_bundle.get("all_recording_chs") or [])
                if manager.scored_bundle is not None
                else []
            )
        # Support both repeated (?channels=C3&channels=C4) and comma-joined params without splitting names containing commas.
        expanded: list[str] = []
        for item in channels:
            if item in known_chs or "," not in item:
                expanded.append(item)
            else:
                expanded.extend(part for part in item.split(",") if part)
        if epochs is not None and epochs.strip():
            tokens = [tok.strip() for tok in epochs.split(",") if tok.strip()]
            if not tokens:
                raise ValueError("Empty epochs parameter.")
            ep_list = [int(tok) for tok in tokens]
            raw_bytes = manager.build_waveforms_binary_epochs(ep_list, expanded)
        else:
            if start_ep is None or end_ep is None:
                raise ValueError("Provide either epochs or start_ep and end_ep.")
            raw_bytes = manager.build_waveforms_binary(start_ep, end_ep, expanded)
        return Response(content=raw_bytes, media_type="application/octet-stream")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/api/export/preview")
def export_preview(req: ExportRequest) -> dict[str, Any]:
    try:
        return manager.preview_export(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/save")
def export_save(req: ExportRequest) -> dict[str, Any]:
    try:
        return manager.save_export(req.model_dump())
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/download")
def export_download(req: ExportRequest) -> Response:
    try:
        raw_bytes, fname = manager.download_export(req.model_dump())
        safe_name = fname.replace('"', "")
        return Response(
            content=raw_bytes,
            media_type="text/plain; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/export/hypnogram_image")
def export_hypnogram_image(req: HypnogramImageExportRequest) -> Response:
    try:
        raw_bytes, media_type, fname = manager.export_hypnogram_image(req.model_dump())
        safe_name = fname.replace('"', "")
        return Response(
            content=raw_bytes,
            media_type=media_type,
            headers={
                "Content-Disposition": f'attachment; filename="{safe_name}"',
                "Cache-Control": "no-store",
            },
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
