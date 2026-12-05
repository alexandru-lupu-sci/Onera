"""FastAPI application routes for Onera Demo Data Generator."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import tomllib
import uuid
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from onera_prefs import get_pref, set_prefs  # noqa: E402
from scripts.generate_demo_data import (  # noqa: E402
    CH_NAMES,
    DEFAULT_DEMO_DIR,
    VALID_STAGES,
    _build_recording_spec,
    _estimate_size_mb,
    _sanitize_prefix,
    auto_events_and_artifacts,
    build_natural_stage_plan,
    generate_custom_dataset,
    get_presets,
    synthesize_preview_epoch,
)

STATIC_DIR = Path(__file__).resolve().parent / "static"
FAVICON_PATH = REPO_ROOT / "assets" / "onera_icon.ico"


def get_local_version() -> str:
    pyproject = REPO_ROOT / "pyproject.toml"
    try:
        data = tomllib.loads(pyproject.read_text(encoding="utf-8"))
        version = data.get("project", {}).get("version")
        if isinstance(version, str) and version.strip():
            return version.strip().lstrip("vV")
    except Exception:
        pass
    return "1.0.0"


APP_VERSION = get_local_version()

app = FastAPI(title="Onera EEG Data Generator", version=APP_VERSION)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

_jobs_lock = threading.Lock()
_jobs: dict[str, dict[str, Any]] = {}


def _has_active_jobs() -> bool:
    with _jobs_lock:
        return any(j.get("status") == "running" for j in _jobs.values())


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
            while _has_active_jobs():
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
class ValidatePathRequest(BaseModel):
    out_dir: str = ""
    recordings: int = 2
    duration_min: int = 60
    sfreq: int = 200
    layout: str = "mixed"
    name_prefix: str = "Demo"
    channels: list[str] = Field(default_factory=lambda: list(CH_NAMES))
    preset_id: str = "quick_demo"
    is_modified: bool = False


class BrowseFolderRequest(BaseModel):
    initial_dir: str = ""


class PlanGenerateRequest(BaseModel):
    duration_min: int = 30
    mode: str = "natural"
    fill_stage: str = "W"
    seed: int = 42


class CustomEventItem(BaseModel):
    name: str
    t_sec: float


class PreviewRequest(BaseModel):
    preset_id: str = "quick_demo"
    is_modified: bool = False
    stage_plan: list[str] = Field(default_factory=lambda: ["W"] * 10)
    ma_epochs: list[int] = Field(default_factory=list)
    epoch_idx: int = 0
    window_sec: int = 30
    reference_mastoid: bool = False
    sfreq: int = 200
    seed: int = 42
    channels: list[str] = Field(default_factory=lambda: list(CH_NAMES))
    line_noise_hz: float = 50.0
    line_noise_uv: float = 12.0
    drift_uv: float = 20.0
    pink_noise_uv: float = 1.6
    band_gains: dict[str, float] = Field(default_factory=dict)
    artifact_types: list[str] = Field(default_factory=lambda: ["movement", "step", "emg_burst"])
    artifact_density: str = "low"
    include_events: bool = True
    include_lightsoff: bool = True
    include_dream_reports: bool = True
    include_music: bool = True
    custom_events: list[CustomEventItem] = Field(default_factory=list)


class GenerateRequest(BaseModel):
    out_dir: str = ""
    preset_id: str = "quick_demo"
    is_modified: bool = False
    recordings: int = 2
    duration_min: int = 60
    layout: str = "mixed"
    name_prefix: str = "Demo"
    sfreq: int = 200
    seed: int = 42
    channels: list[str] = Field(default_factory=lambda: list(CH_NAMES))
    line_noise_hz: float = 50.0
    line_noise_uv: float = 12.0
    drift_uv: float = 20.0
    pink_noise_uv: float = 1.6
    band_gains: dict[str, float] = Field(default_factory=dict)
    artifact_types: list[str] = Field(default_factory=lambda: ["movement", "step", "emg_burst"])
    artifact_density: str = "low"
    include_events: bool = True
    include_lightsoff: bool = True
    include_dream_reports: bool = True
    include_music: bool = True
    stage_plan: list[str] = Field(default_factory=lambda: ["W"] * 10)
    ma_epochs: list[int] = Field(default_factory=list)
    custom_events: list[CustomEventItem] = Field(default_factory=list)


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


@app.get("/api/defaults")
def get_defaults() -> dict[str, Any]:
    saved_out = get_pref("demo", "out_dir")
    return {
        "version": APP_VERSION,
        "default_out_dir": str(DEFAULT_DEMO_DIR),
        "saved_out_dir": saved_out or str(DEFAULT_DEMO_DIR),
        "os_name": os.name,
        "drive_hint": "C:\\" if os.name == "nt" else "/",
        "channels": list(CH_NAMES),
        "presets": get_presets(),
    }


# ------------------------------------------------------------------
# Path Validation & Folder Picker
# ------------------------------------------------------------------
@app.post("/api/validate-path")
def validate_path(req: ValidatePathRequest) -> dict[str, Any]:
    raw_dir = (req.out_dir or "").strip().strip('"').strip("'")
    target = Path(raw_dir).expanduser() if raw_dir else DEFAULT_DEMO_DIR
    try:
        resolved = target.resolve()
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid path: {exc}") from exc

    exists = resolved.exists()
    is_dir = resolved.is_dir() if exists else False
    existing_vhdr = 0
    if is_dir:
        try:
            existing_vhdr = sum(1 for _ in resolved.rglob("*.vhdr"))
        except Exception:
            existing_vhdr = 0

    parent_ok = True
    anchor = resolved.anchor
    if os.name == "nt" and anchor:
        parent_ok = Path(anchor).exists()
    if parent_ok and raw_dir:
        set_prefs("demo", {"out_dir": str(resolved)})

    n_rec = max(1, min(5, int(req.recordings)))
    sfreq = max(100, min(1000, int(req.sfreq)))
    n_ch = max(1, len([c for c in req.channels if c in CH_NAMES]))
    safe_prefix = _sanitize_prefix(req.name_prefix or "Demo")

    if req.preset_id == "quick_demo" and not req.is_modified:
        durations = [60, 30]
        layout = "mixed"
        n_rec = 2
        n_ch = len(CH_NAMES)
    else:
        dur = max(1, min(240, int(req.duration_min)))
        durations = [dur] * n_rec
        layout = req.layout if req.layout in ("mixed", "flat", "bids") else "flat"

    est_mb = _estimate_size_mb(durations, sfreq, n_channels=n_ch)
    planned_files: list[str] = []
    for idx in range(1, n_rec + 1):
        use_bids = (layout == "bids") or (layout == "mixed" and idx >= 2)
        if use_bids:
            planned_files.append(f"sub-{idx:02d}/ses-01/sub-{idx:02d}_ses-01_task-sleep_eeg.vhdr")
        else:
            suffix = "Baseline_Night" if idx == 1 else f"Night_{idx:02d}"
            planned_files.append(f"{safe_prefix}{idx:02d}_{suffix}.vhdr")

    return {
        "resolved_path": str(resolved),
        "exists": exists,
        "is_dir": is_dir,
        "parent_ok": parent_ok,
        "existing_vhdr": existing_vhdr,
        "est_mb": round(est_mb, 2),
        "planned_files": planned_files,
        "file_count": len(planned_files) * 4,
    }


def _open_folder_dialog_subprocess(initial_dir: str) -> dict[str, Any]:
    script = (
        "import sys, tkinter as tk; from tkinter import filedialog; "
        "root = tk.Tk(); root.withdraw(); "
        "root.attributes('-topmost', True); "
        "p = filedialog.askdirectory(initialdir=sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else None, "
        "title='Select Onera Demo Export Folder'); "
        "print(p or '', end=''); root.destroy()"
    )
    init_arg = ""
    if initial_dir:
        candidate = Path(initial_dir).expanduser()
        if candidate.exists() and candidate.is_dir():
            init_arg = str(candidate)
        elif candidate.parent.exists():
            init_arg = str(candidate.parent)
    try:
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        proc = subprocess.run(
            [sys.executable, "-c", script, init_arg],
            capture_output=True,
            text=True,
            timeout=120,
            creationflags=creationflags,
        )
        if proc.returncode != 0:
            return {"supported": False, "cancelled": False, "path": None}
        chosen = (proc.stdout or "").strip()
        if not chosen:
            return {"supported": True, "cancelled": True, "path": None}
        return {"supported": True, "cancelled": False, "path": str(Path(chosen).resolve())}
    except Exception:
        return {"supported": False, "cancelled": False, "path": None}


@app.post("/api/browse-folder")
async def browse_folder(req: BrowseFolderRequest) -> dict[str, Any]:
    return await asyncio.to_thread(_open_folder_dialog_subprocess, req.initial_dir)


# ------------------------------------------------------------------
# Stage Plan Builder & Live Epoch Preview
# ------------------------------------------------------------------
@app.post("/api/plan/generate")
def generate_plan(req: PlanGenerateRequest) -> dict[str, Any]:
    dur = max(1, min(240, int(req.duration_min)))
    mode = (req.mode or "natural").lower()
    if mode == "fill":
        st = req.fill_stage if req.fill_stage in VALID_STAGES else "W"
        plan = [st] * (dur * 2)
    elif mode == "random":
        plan = build_natural_stage_plan(dur, seed=int(req.seed), randomize=True)
    else:
        plan = build_natural_stage_plan(dur, seed=int(req.seed), randomize=False)

    ev = auto_events_and_artifacts(plan, include_events=True, seed=int(req.seed))
    return {
        "stage_plan": plan,
        "ma_epochs": sorted(ev["ma_epochs"]),
        "duration_min": dur,
    }


def _resolve_events_for_preview(req: PreviewRequest) -> dict[str, Any]:
    if req.preset_id == "quick_demo" and not req.is_modified and len(req.stage_plan) == 120:
        spec = _build_recording_spec(1, 60, "mixed", "Demo", True, True)
        return {
            "exp_events": list(spec["exp_events"]),  # type: ignore[arg-type]
            "stim_intervals": list(spec["stim_intervals"]),  # type: ignore[arg-type]
            "ma_epochs": set(req.ma_epochs) if req.ma_epochs else set(spec["ma_epochs"]),  # type: ignore[arg-type]
            "artifact_times": {k: [float(v)] for k, v in spec["artifact_times"].items()},  # type: ignore[union-attr]
        }

    custom_ev = [(e.name, float(e.t_sec)) for e in req.custom_events]
    ev = auto_events_and_artifacts(
        stage_plan=req.stage_plan,
        include_events=req.include_events,
        include_lightsoff=req.include_lightsoff,
        include_dream_reports=req.include_dream_reports,
        include_music=req.include_music,
        artifact_types=req.artifact_types,
        artifact_density=req.artifact_density,
        seed=int(req.seed),
        custom_events=custom_ev,
    )
    ma_set = set(req.ma_epochs)
    if req.include_events:
        ma_set |= ev["ma_epochs"]
    ev["ma_epochs"] = ma_set
    return ev


@app.post("/api/preview")
def preview_epoch(req: PreviewRequest) -> dict[str, Any]:
    try:
        ev = _resolve_events_for_preview(req)
        preview = synthesize_preview_epoch(
            stage_plan=req.stage_plan,
            epoch_idx=req.epoch_idx,
            sfreq=float(max(100, min(1000, req.sfreq))),
            seed=int(req.seed),
            channels=req.channels,
            line_noise_hz=float(req.line_noise_hz),
            line_noise_uv=float(req.line_noise_uv),
            drift_uv=float(req.drift_uv),
            pink_noise_uv=float(req.pink_noise_uv),
            band_gains=req.band_gains,
            artifact_times_sec=ev["artifact_times"],
            stim_intervals_sec=ev["stim_intervals"],
            exp_events_sec=ev["exp_events"],
            ma_epochs=ev["ma_epochs"],
            reference_mastoid=bool(req.reference_mastoid),
            window_sec=int(req.window_sec),
        )
        preview["all_events"] = [{"name": n, "t_sec": t} for n, t in ev["exp_events"]]
        preview["all_artifacts"] = ev["artifact_times"]
        return preview
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ------------------------------------------------------------------
# Dataset Export & Progress SSE
# ------------------------------------------------------------------
@app.post("/api/generate")
def start_generate(req: GenerateRequest) -> dict[str, str]:
    raw_dir = (req.out_dir or "").strip().strip('"').strip("'")
    out_dir = Path(raw_dir).expanduser() if raw_dir else DEFAULT_DEMO_DIR
    if os.name == "nt" and out_dir.anchor and not Path(out_dir.anchor).exists():
        raise HTTPException(status_code=400, detail=f"Drive '{out_dir.anchor}' was not found.")

    job_id = uuid.uuid4().hex[:12]
    cfg = req.model_dump()
    cfg["out_dir"] = str(out_dir)

    with _jobs_lock:
        _jobs[job_id] = {
            "status": "running",
            "progress": 0.02,
            "message": "Preparing EEG synthesis...",
            "result": None,
            "error": None,
        }

    def _run() -> None:
        def _on_prog(frac: float, msg: str) -> None:
            with _jobs_lock:
                if job_id in _jobs:
                    _jobs[job_id]["progress"] = max(0.02, min(0.99, float(frac)))
                    _jobs[job_id]["message"] = msg

        try:
            sessions = generate_custom_dataset(cfg, progress_cb=_on_prog)
            total_bytes = sum(p.stat().st_size for s in sessions for p in s.values())
            resolved_out = str(out_dir.resolve())
            set_prefs("demo", {"out_dir": resolved_out})
            files_out = []
            for idx, s in enumerate(sessions, start=1):
                eeg_mb = s["eeg"].stat().st_size / (1024.0 * 1024.0)
                files_out.append(
                    {
                        "index": idx,
                        "vhdr": str(s["vhdr"]),
                        "vhdr_name": s["vhdr"].name,
                        "markers_name": s["markers"].name,
                        "rel_vhdr": str(s["vhdr"].relative_to(out_dir.resolve())),
                        "size_mb": round(eeg_mb, 2),
                    }
                )
            with _jobs_lock:
                _jobs[job_id]["status"] = "done"
                _jobs[job_id]["progress"] = 1.0
                _jobs[job_id]["message"] = f"Generated {len(sessions)} recording(s)."
                _jobs[job_id]["result"] = {
                    "out_dir": resolved_out,
                    "count": len(sessions),
                    "total_mb": round(total_bytes / (1024.0 * 1024.0), 2),
                    "recordings": files_out,
                }
        except Exception as exc:
            with _jobs_lock:
                _jobs[job_id]["status"] = "error"
                _jobs[job_id]["error"] = str(exc)
                _jobs[job_id]["message"] = f"Export failed: {exc}"

    threading.Thread(target=_run, daemon=True).start()
    return {"job_id": job_id}


@app.get("/api/generate/progress/{job_id}")
async def stream_generate_progress(job_id: str) -> StreamingResponse:
    with _jobs_lock:
        if job_id not in _jobs:
            raise HTTPException(status_code=404, detail="Job not found")

    async def _event_stream():
        last_sig = None
        while True:
            with _jobs_lock:
                job = dict(_jobs.get(job_id) or {})
            if not job:
                yield f"event: error\ndata: {json.dumps({'detail': 'Job disappeared'})}\n\n"
                break
            sig = (job.get("status"), job.get("progress"), job.get("message"))
            if sig != last_sig:
                last_sig = sig
                status = job.get("status")
                if status == "done":
                    yield f"event: done\ndata: {json.dumps(job)}\n\n"
                    break
                if status == "error":
                    yield f"event: job_error\ndata: {json.dumps(job)}\n\n"
                    break
                yield f"event: progress\ndata: {json.dumps(job)}\n\n"
            await asyncio.sleep(0.12)

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
