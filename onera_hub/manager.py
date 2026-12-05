"""Process, native window, theme, and updater orchestration for Onera Hub."""

from __future__ import annotations

import ctypes
import json
import os
import queue
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from collections import deque
from ctypes import wintypes
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from scripts.update_onera import (
    check_for_update,
    download_and_apply_update,
    find_uv_executable,
    list_local_backups,
    list_published_releases,
    read_local_version,
    restore_from_backup,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
ICON_PATH = REPO_ROOT / "assets" / "onera_icon.ico"
PREFS_PATH = REPO_ROOT / ".onera_sessions" / "hub_prefs.json"
VALID_THEMES = ("light", "night", "dark")

APP_ORDER = ("scorer", "preawakening", "demo")


@dataclass(frozen=True)
class AppSpec:
    app_id: str
    name: str
    window_title: str
    description: str
    entry_script: Path
    extra_args: tuple[str, ...] = ()


APP_SPECS: dict[str, AppSpec] = {
    "scorer": AppSpec(
        app_id="scorer",
        name="Onera SleepScorer",
        window_title="Onera SleepScorer",
        description="Automated YASA, manual & two-scorer consensus sleep staging across major EEG/PSG formats.",
        entry_script=REPO_ROOT / "apps" / "Onera_SleepScorer.py",
    ),
    "preawakening": AppSpec(
        app_id="preawakening",
        name="Onera Pre-Awakening",
        window_title="Onera Pre-Awakening",
        description="Whole-night macro-architecture & pre-awakening spectral, topographic, and STFT EEG analysis.",
        entry_script=REPO_ROOT / "apps" / "Onera_PreAwakening.py",
    ),
    "demo": AppSpec(
        app_id="demo",
        name="EEG Data Generator",
        window_title="Onera EEG Data Generator",
        description="Interactive HTML5 synthetic PSG/EEG dataset generator for testing workflows and demos.",
        entry_script=REPO_ROOT / "scripts" / "generate_demo_data.py",
        extra_args=("--web",),
    ),
}


@dataclass
class ManagedApp:
    spec: AppSpec
    status: str = "stopped"  # stopped | starting | running | error
    port: int | None = None
    process: subprocess.Popen[str] | None = None
    window: Any = None
    js_api: Any = None
    opened_in_browser: bool = False
    pending_mode: str = "app"
    error: str | None = None
    logs: deque[str] = field(default_factory=lambda: deque(maxlen=60))
    # Monotonic generation token guards async log/probe/close callbacks against stop/restart races.
    generation: int = 0


def _pick_free_port(host: str = "127.0.0.1") -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


def _resolve_child_python() -> str:
    """Use console python.exe on Windows so child stdout/stderr pipes work under CREATE_NO_WINDOW."""
    exe = Path(sys.executable)
    if os.name == "nt" and exe.name.lower() == "pythonw.exe":
        console_py = exe.with_name("python.exe")
        if console_py.is_file():
            return str(console_py)
    return str(exe)


def apply_window_icon(window: Any, icon_path: Path = ICON_PATH) -> None:
    """Apply the Onera .ico icon via WinForms Form.Icon and Win32 WM_SETICON."""
    if os.name != "nt" or window is None or not Path(icon_path).is_file():
        return
    try:
        native = getattr(window, "native", None)
        if native is None:
            return

        icon_str = str(icon_path)
        try:
            import clr  # type: ignore[import-not-found]

            clr.AddReference("System")
            clr.AddReference("System.Drawing")
            from System import Action  # type: ignore[import-not-found]
            from System.Drawing import Icon  # type: ignore[import-not-found]

            def _set_winforms_icon() -> None:
                native.Icon = Icon(icon_str)

            # WinForms controls must be mutated on the UI thread that created the form.
            if getattr(native, "InvokeRequired", False):
                native.Invoke(Action(_set_winforms_icon))
            else:
                _set_winforms_icon()
        except Exception:
            pass

        handle_obj = getattr(native, "Handle", None)
        if handle_obj is None:
            return
        hwnd = int(handle_obj.ToInt64()) if hasattr(handle_obj, "ToInt64") else int(handle_obj)
        if hwnd <= 0:
            return

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.GetSystemMetrics.argtypes = [ctypes.c_int]
        user32.GetSystemMetrics.restype = ctypes.c_int
        user32.LoadImageW.argtypes = [
            wintypes.HINSTANCE,
            wintypes.LPCWSTR,
            wintypes.UINT,
            ctypes.c_int,
            ctypes.c_int,
            wintypes.UINT,
        ]
        user32.LoadImageW.restype = wintypes.HANDLE
        user32.SendMessageW.argtypes = [
            wintypes.HWND,
            wintypes.UINT,
            wintypes.WPARAM,
            wintypes.LPARAM,
        ]
        user32.SendMessageW.restype = wintypes.LPARAM

        cx_sm = user32.GetSystemMetrics(49) or 16
        cy_sm = user32.GetSystemMetrics(50) or 16
        cx_big = user32.GetSystemMetrics(11) or 32
        cy_big = user32.GetSystemMetrics(12) or 32

        # Also push native HICON handles via WM_SETICON (0=small titlebar, 1=large Alt-Tab/taskbar).
        h_small = user32.LoadImageW(None, icon_str, 1, cx_sm, cy_sm, 0x00000010)
        if h_small:
            user32.SendMessageW(hwnd, 0x0080, 0, h_small)

        h_big = user32.LoadImageW(None, icon_str, 1, cx_big, cy_big, 0x00000010)
        if h_big:
            user32.SendMessageW(hwnd, 0x0080, 1, h_big)
    except Exception:
        pass


def focus_native_window(window: Any) -> None:
    """Restore and bring an existing pywebview window to the foreground."""
    if window is None:
        return
    try:
        window.restore()
    except Exception:
        pass
    try:
        window.show()
    except Exception:
        pass

    if os.name == "nt":
        try:
            native = getattr(window, "native", None)
            handle_obj = getattr(native, "Handle", None) if native is not None else None
            if handle_obj is not None:
                hwnd = int(handle_obj.ToInt64()) if hasattr(handle_obj, "ToInt64") else int(handle_obj)
                if hwnd > 0:
                    user32 = ctypes.windll.user32
                    if user32.IsIconic(hwnd):
                        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
                    user32.SetForegroundWindow(hwnd)
        except Exception:
            pass

    # Brief on_top toggle nudges Z-order forward when Windows focus-stealing rules block SetForegroundWindow.
    try:
        window.on_top = True
        window.on_top = False
    except Exception:
        pass


class ChildWindowApi:
    """Bridge exposed as `window.pywebview.api` inside child native app windows."""

    def __init__(self, app_id: str, manager: HubManager) -> None:
        self._app_id = app_id
        self._manager = manager
        self._window: Any = None
        self._is_fullscreen = False

    def bind_window(self, window: Any) -> None:
        self._window = window

    def set_fullscreen(self, enabled: bool) -> dict[str, bool]:
        target = bool(enabled)
        win = self._window
        if win is not None and target != self._is_fullscreen:
            try:
                win.toggle_fullscreen()
                self._is_fullscreen = target
            except Exception:
                pass
        return {"fullscreen": self._is_fullscreen}

    def toggle_fullscreen(self) -> dict[str, bool]:
        return self.set_fullscreen(not self._is_fullscreen)

    def get_fullscreen(self) -> dict[str, bool]:
        return {"fullscreen": self._is_fullscreen}

    def notify_theme(self, theme: str) -> dict[str, Any]:
        return self._manager.set_theme(theme, source_app_id=self._app_id)

    def open_external(self, url: str) -> dict[str, bool]:
        cleaned = (url or "").strip()
        if cleaned.startswith(("https://", "http://")):
            webbrowser.open(cleaned)
            return {"ok": True}
        return {"ok": False}


class HubManager:
    """Central coordinator for Onera's three apps, windows, theme, and updates."""

    def __init__(self, repo_root: Path = REPO_ROOT) -> None:
        self.repo_root = repo_root
        self._lock = threading.RLock()
        self._apps: dict[str, ManagedApp] = {
            app_id: ManagedApp(spec=spec) for app_id, spec in APP_SPECS.items()
        }
        self._theme: str = self._load_saved_theme()
        self._native_mode: bool = True
        self._shutting_down: bool = False
        self._hub_window: Any = None
        self._hub_shutdown_cb: Callable[[], None] | None = None
        self._launch_browser_flag: bool = False

        self._subscribers_lock = threading.Lock()
        self._subscribers: set[queue.Queue[str]] = set()

        self._update_check: dict[str, Any] = {
            "status": "checking",
            "available": False,
            "current_version": read_local_version(self.repo_root),
            "latest_version": None,
            "release_url": "https://github.com/alexandru-lupu-sci/Onera/releases",
            "release_name": None,
            "download_url": None,
            "asset_label": None,
            "error": None,
        }
        self._update_job: dict[str, Any] = {
            "status": "idle",  # idle | running | restarting | error
            "progress": 0,
            "message": "",
            "error": None,
        }
        self._releases_state: dict[str, Any] = {
            "status": "idle",  # idle | loading | ok | no_releases | offline
            "releases": [],
            "latest_version": None,
            "error": None,
        }
        self._update_lock = threading.Lock()

        self._monitor_thread = threading.Thread(target=self._monitor_loop, daemon=True)
        self._monitor_thread.start()

    def set_native_mode(self, native: bool) -> None:
        with self._lock:
            self._native_mode = bool(native)
        self._broadcast_state()

    def set_launch_browser_flag(self, browser_flag: bool) -> None:
        with self._lock:
            self._launch_browser_flag = bool(browser_flag)

    def set_hub_window(self, window: Any) -> None:
        with self._lock:
            self._hub_window = window

    def set_hub_shutdown_callback(self, cb: Callable[[], None] | None) -> None:
        with self._lock:
            self._hub_shutdown_cb = cb

    def _load_saved_theme(self) -> str:
        try:
            if PREFS_PATH.is_file():
                data = json.loads(PREFS_PATH.read_text(encoding="utf-8"))
                theme = str(data.get("theme") or "").strip().lower()
                if theme in VALID_THEMES:
                    return theme
        except Exception:
            pass
        return "light"

    def _save_theme(self, theme: str) -> None:
        try:
            PREFS_PATH.parent.mkdir(parents=True, exist_ok=True)
            PREFS_PATH.write_text(json.dumps({"theme": theme}, indent=2), encoding="utf-8")
        except Exception:
            pass

    @property
    def theme(self) -> str:
        with self._lock:
            return self._theme

    def set_theme(self, theme: str, source_app_id: str | None = None) -> dict[str, Any]:
        cleaned = (theme or "").strip().lower()
        if cleaned not in VALID_THEMES:
            cleaned = "light"

        windows_to_sync: list[Any] = []
        with self._lock:
            self._theme = cleaned
            self._save_theme(cleaned)
            for app_id, inst in self._apps.items():
                if app_id != source_app_id and inst.window is not None:
                    windows_to_sync.append(inst.window)

        js_call = f"window.__oneraApplyTheme && window.__oneraApplyTheme({json.dumps(cleaned)});"
        for win in windows_to_sync:
            try:
                win.evaluate_js(js_call)
            except Exception:
                pass

        self._broadcast_state()
        return {"theme": cleaned}

    def _get_backups_payload(self) -> list[dict[str, Any]]:
        backups: list[dict[str, Any]] = []
        for entry in list_local_backups(self.repo_root):
            backups.append(
                {
                    "filename": entry["filename"],
                    "version": entry["version"],
                    "created_at": entry["created_at"],
                    "created_label": entry["created_label"],
                    "size_bytes": entry["size_bytes"],
                }
            )
        return backups

    def get_state(self) -> dict[str, Any]:
        with self._lock:
            apps_payload = []
            for app_id in APP_ORDER:
                inst = self._apps[app_id]
                apps_payload.append(
                    {
                        "id": inst.spec.app_id,
                        "name": inst.spec.name,
                        "description": inst.spec.description,
                        "status": inst.status,
                        "port": inst.port,
                        "url": f"http://127.0.0.1:{inst.port}/" if inst.port else None,
                        "has_window": inst.window is not None,
                        "opened_in_browser": inst.opened_in_browser,
                        "error": inst.error,
                    }
                )
            releases_copy = dict(self._releases_state)
            releases_copy["releases"] = list(self._releases_state.get("releases") or [])
            return {
                "version": read_local_version(self.repo_root),
                "theme": self._theme,
                "native_mode": self._native_mode,
                "os_name": os.name,
                "platform": sys.platform,
                "apps": apps_payload,
                "update_check": dict(self._update_check),
                "update_job": dict(self._update_job),
                "backups": self._get_backups_payload(),
                "releases_state": releases_copy,
            }

    def subscribe(self) -> queue.Queue[str]:
        q: queue.Queue[str] = queue.Queue(maxsize=32)
        with self._subscribers_lock:
            self._subscribers.add(q)
        return q

    def unsubscribe(self, q: queue.Queue[str]) -> None:
        with self._subscribers_lock:
            self._subscribers.discard(q)

    def _broadcast_state(self) -> None:
        payload = json.dumps(self.get_state())
        with self._subscribers_lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                if q.full():
                    try:
                        q.get_nowait()
                    except queue.Empty:
                        pass
                q.put_nowait(payload)
            except Exception:
                pass

    def launch_app(self, app_id: str, mode: str = "app") -> dict[str, Any]:
        if app_id not in self._apps:
            raise KeyError(f"Unknown app: {app_id}")
        req_mode = "browser" if mode == "browser" else "app"

        with self._lock:
            if self._shutting_down:
                return {"action": "shutting_down", "state": self.get_state()}
            inst = self._apps[app_id]
            use_native = (req_mode == "app") and self._native_mode

            if inst.status == "starting":
                inst.pending_mode = "app" if use_native else "browser"
                return {"action": "starting", "state": self.get_state()}

            if inst.status == "running" and inst.process is not None and inst.process.poll() is None:
                url = f"http://127.0.0.1:{inst.port}/?theme={self._theme}"
                if use_native:
                    if inst.window is not None:
                        win_ref = inst.window
                        threading.Thread(target=focus_native_window, args=(win_ref,), daemon=True).start()
                        return {"action": "focused", "state": self.get_state()}
                    threading.Thread(
                        target=self._open_native_window,
                        args=(app_id, inst.generation, url),
                        daemon=True,
                    ).start()
                    return {"action": "opened_window", "state": self.get_state()}
                inst.opened_in_browser = True
                threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
                self._broadcast_state()
                return {"action": "opened_browser", "state": self.get_state()}

            # Start fresh subprocess
            port = _pick_free_port("127.0.0.1")
            inst.generation += 1
            gen = inst.generation
            inst.status = "starting"
            inst.port = port
            inst.window = None
            inst.js_api = None
            inst.opened_in_browser = False
            inst.pending_mode = "app" if use_native else "browser"
            inst.error = None
            inst.logs.clear()

            py_bin = _resolve_child_python()
            cmd = [
                py_bin,
                str(inst.spec.entry_script),
                *inst.spec.extra_args,
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--no-browser",
                "--no-auto-exit",
            ]
            env = os.environ.copy()
            env["PYTHONUTF8"] = "1"
            creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
            try:
                proc = subprocess.Popen(
                    cmd,
                    cwd=str(self.repo_root),
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    creationflags=creationflags,
                )
            except Exception as exc:
                inst.status = "error"
                inst.port = None
                inst.error = f"Failed to start {inst.spec.name}: {exc}"
                self._broadcast_state()
                return {"action": "error", "state": self.get_state()}

            inst.process = proc

        threading.Thread(target=self._drain_logs, args=(app_id, gen, proc), daemon=True).start()
        threading.Thread(target=self._wait_and_open, args=(app_id, gen, port), daemon=True).start()
        self._broadcast_state()
        return {"action": "starting", "state": self.get_state()}

    def _drain_logs(self, app_id: str, gen: int, proc: subprocess.Popen[str]) -> None:
        stream = proc.stdout
        if stream is None:
            return
        try:
            for line in iter(stream.readline, ""):
                cleaned = line.rstrip()
                if not cleaned:
                    continue
                with self._lock:
                    inst = self._apps[app_id]
                    if inst.generation == gen:
                        inst.logs.append(cleaned)
        except Exception:
            pass
        finally:
            try:
                stream.close()
            except Exception:
                pass

    def _wait_and_open(self, app_id: str, gen: int, port: int) -> None:
        probe_url = f"http://127.0.0.1:{port}/"
        deadline = time.monotonic() + 90.0

        while time.monotonic() < deadline:
            with self._lock:
                if self._shutting_down:
                    return
                inst = self._apps[app_id]
                if inst.generation != gen or inst.status != "starting":
                    return
                proc = inst.process

            if proc is None or proc.poll() is not None:
                with self._lock:
                    inst = self._apps[app_id]
                    if inst.generation == gen:
                        tail = list(inst.logs)[-3:]
                        detail = tail[-1] if tail else "Process exited before becoming ready."
                        inst.status = "error"
                        inst.port = None
                        inst.process = None
                        inst.error = f"Could not start {inst.spec.name}: {detail}"
                self._broadcast_state()
                return

            try:
                with urllib.request.urlopen(probe_url, timeout=1.0) as resp:
                    if resp.status < 500:
                        break
            except (urllib.error.URLError, TimeoutError, OSError):
                time.sleep(0.25)
        else:
            self._handle_startup_timeout(app_id, gen)
            return

        with self._lock:
            if self._shutting_down:
                return
            inst = self._apps[app_id]
            if inst.generation != gen:
                return
            inst.status = "running"
            inst.error = None
            open_mode = inst.pending_mode if self._native_mode else "browser"
            app_url = f"http://127.0.0.1:{port}/?theme={self._theme}"
            if open_mode == "browser":
                inst.opened_in_browser = True

        self._broadcast_state()

        if open_mode == "app":
            self._open_native_window(app_id, gen, app_url)
        else:
            webbrowser.open(app_url)

    def _handle_startup_timeout(self, app_id: str, gen: int) -> None:
        with self._lock:
            inst = self._apps[app_id]
            if inst.generation != gen:
                return
            proc = inst.process
            inst.status = "error"
            inst.port = None
            inst.process = None
            inst.error = f"{inst.spec.name} took too long to respond."
        self._terminate_process(proc)
        self._broadcast_state()

    def _open_native_window(self, app_id: str, gen: int, app_url: str) -> None:
        try:
            import webview
        except Exception:
            with self._lock:
                inst = self._apps[app_id]
                if inst.generation == gen:
                    inst.opened_in_browser = True
            webbrowser.open(app_url)
            self._broadcast_state()
            return

        with self._lock:
            inst = self._apps[app_id]
            if inst.generation != gen or inst.status != "running" or self._shutting_down:
                return
            if inst.window is not None:
                focus_native_window(inst.window)
                return
            title = inst.spec.window_title

        api = ChildWindowApi(app_id, self)
        try:
            win = webview.create_window(
                title=title,
                url=app_url,
                width=1380,
                height=860,
                min_size=(900, 600),
                resizable=True,
                js_api=api,
            )
            api.bind_window(win)
        except Exception:
            with self._lock:
                inst = self._apps[app_id]
                if inst.generation == gen:
                    inst.opened_in_browser = True
            webbrowser.open(app_url)
            self._broadcast_state()
            return

        with self._lock:
            inst = self._apps[app_id]
            if inst.generation != gen or self._shutting_down:
                try:
                    win.destroy()
                except Exception:
                    pass
                return
            inst.window = win
            inst.js_api = api

        try:
            win.events.shown += lambda w=win: apply_window_icon(w, ICON_PATH)
            win.events.loaded += lambda w=win: apply_window_icon(w, ICON_PATH)
            win.events.closed += lambda a=app_id, g=gen, w=win: self._on_child_window_closed(a, g, w)
            apply_window_icon(win, ICON_PATH)
        except Exception:
            pass

        self._broadcast_state()

    def _on_child_window_closed(self, app_id: str, gen: int, win: Any) -> None:
        should_stop = False
        with self._lock:
            inst = self._apps[app_id]
            if inst.generation == gen and inst.window is win:
                inst.window = None
                inst.js_api = None
                should_stop = (not inst.opened_in_browser) and (not self._shutting_down)
        if should_stop:
            threading.Thread(target=self.stop_app, args=(app_id,), daemon=True).start()
        else:
            self._broadcast_state()

    def _terminate_process(self, proc: subprocess.Popen[str] | None) -> None:
        if proc is None:
            return
        try:
            if proc.poll() is not None:
                return
            proc.terminate()
            try:
                proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=2.0)
                except Exception:
                    pass
        except Exception:
            pass

    def stop_app(self, app_id: str) -> dict[str, Any]:
        if app_id not in self._apps:
            raise KeyError(f"Unknown app: {app_id}")

        with self._lock:
            inst = self._apps[app_id]
            inst.generation += 1
            proc = inst.process
            win = inst.window
            inst.process = None
            inst.window = None
            inst.js_api = None
            inst.port = None
            inst.opened_in_browser = False
            inst.status = "stopped"
            inst.error = None

        if win is not None:
            try:
                win.destroy()
            except Exception:
                pass
        self._terminate_process(proc)
        self._broadcast_state()
        return {"action": "stopped", "state": self.get_state()}

    def stop_all_apps(self) -> None:
        threads = []
        for app_id in APP_ORDER:
            with self._lock:
                inst = self._apps[app_id]
                active = inst.status in ("starting", "running") or inst.process is not None or inst.window is not None
            if active:
                t = threading.Thread(target=self.stop_app, args=(app_id,), daemon=True)
                t.start()
                threads.append(t)
        for t in threads:
            t.join(timeout=5.0)

    def shutdown_all(self) -> None:
        with self._lock:
            if self._shutting_down:
                return
            self._shutting_down = True
            cb = self._hub_shutdown_cb
        self.stop_all_apps()
        if cb is not None:
            try:
                cb()
            except Exception:
                pass

    def _monitor_loop(self) -> None:
        while True:
            time.sleep(1.5)
            changed = False
            with self._lock:
                if self._shutting_down:
                    return
                for inst in self._apps.values():
                    if inst.status == "running" and inst.process is not None:
                        code = inst.process.poll()
                        if code is not None:
                            win = inst.window
                            inst.process = None
                            inst.window = None
                            inst.js_api = None
                            inst.port = None
                            inst.opened_in_browser = False
                            inst.status = "stopped" if code == 0 else "error"
                            if code != 0:
                                tail = list(inst.logs)[-1:]
                                inst.error = tail[0] if tail else f"{inst.spec.name} stopped unexpectedly (code {code})."
                            changed = True
                            if win is not None:
                                threading.Thread(target=self._safe_destroy, args=(win,), daemon=True).start()
            if changed:
                self._broadcast_state()

    @staticmethod
    def _safe_destroy(win: Any) -> None:
        try:
            win.destroy()
        except Exception:
            pass

    def check_updates_now(self) -> dict[str, Any]:
        with self._lock:
            self._update_check["status"] = "checking"
        self._broadcast_state()

        result = check_for_update(self.repo_root, timeout=3.5)
        with self._lock:
            self._update_check = result
        self._broadcast_state()
        return result

    def trigger_update_check_async(self) -> None:
        threading.Thread(target=self.check_updates_now, daemon=True).start()

    def fetch_releases_now(self) -> dict[str, Any]:
        with self._lock:
            self._releases_state["status"] = "loading"
            self._releases_state["error"] = None
        self._broadcast_state()

        result = list_published_releases(self.repo_root, timeout=6.0)
        with self._lock:
            self._releases_state = {
                "status": result.get("status", "offline"),
                "releases": list(result.get("releases") or []),
                "latest_version": result.get("latest_version"),
                "error": result.get("error"),
            }
            payload = {
                **self._releases_state,
                "current_version": result.get("current_version") or read_local_version(self.repo_root),
                "backups": self._get_backups_payload(),
            }
        self._broadcast_state()
        return payload

    def trigger_releases_fetch_async(self) -> None:
        threading.Thread(target=self.fetch_releases_now, daemon=True).start()

    def start_update(self, force: bool = False, branch: str = "", version: str = "") -> dict[str, Any]:
        if not self._update_lock.acquire(blocking=False):
            return {"started": False, "message": "An update is already in progress."}

        clean_version = str(version or "").strip()
        initial_msg = (
            f"Preparing to install {clean_version}..." if clean_version else "Preparing update..."
        )
        with self._lock:
            self._update_job = {
                "status": "running",
                "progress": 5,
                "message": initial_msg,
                "error": None,
            }
        self._broadcast_state()
        threading.Thread(
            target=self._run_update_worker,
            args=(bool(force), str(branch or ""), clean_version),
            daemon=True,
        ).start()
        return {"started": True}

    def start_restore_backup(self, filename: str = "") -> dict[str, Any]:
        backups = list_local_backups(self.repo_root)
        if not backups:
            return {"started": False, "message": "No local backup is available."}

        clean_name = str(filename or "").strip()
        if clean_name:
            target = next((b for b in backups if b["filename"] == clean_name), None)
            if target is None:
                return {"started": False, "message": "Selected backup was not found."}
        else:
            target = backups[0]

        if not self._update_lock.acquire(blocking=False):
            return {"started": False, "message": "An update is already in progress."}

        with self._lock:
            self._update_job = {
                "status": "running",
                "progress": 5,
                "message": f"Preparing to revert to v{target['version']}...",
                "error": None,
            }
        self._broadcast_state()
        threading.Thread(
            target=self._run_restore_worker,
            args=(Path(target["path"]),),
            daemon=True,
        ).start()
        return {"started": True}

    def _set_update_progress(self, pct: int, message: str, status: str = "running", error: str | None = None) -> None:
        with self._lock:
            self._update_job = {
                "status": status,
                "progress": max(0, min(100, int(pct))),
                "message": message,
                "error": error,
            }
        self._broadcast_state()

    def _run_update_worker(self, force: bool, branch: str, version: str = "") -> None:
        try:
            self._set_update_progress(10, "Closing running Onera apps...")
            self.stop_all_apps()

            def _on_prog(frac: float, msg: str) -> None:
                self._set_update_progress(int(round(frac * 100)), msg)

            result = download_and_apply_update(
                project_dir=self.repo_root,
                branch=branch,
                version=version,
                force=force,
                progress_cb=_on_prog,
            )

            if result.get("already_up_to_date"):
                ver = result.get("new_version", "")
                self._set_update_progress(100, f"Onera is already up to date (v{ver}).", status="idle")
                return

            new_ver = result.get("new_version", "")
            need_sync = bool(result.get("deps_changed")) or bool(force)
            self._set_update_progress(94, "Scheduling clean restart...")
            self._spawn_relaunch_helper(need_sync=need_sync)

            verb = "Switched to" if version.strip() else "Updated to"
            if need_sync:
                msg = f"{verb} v{new_ver} — Syncing libraries & restarting Onera..."
            else:
                msg = f"{verb} v{new_ver} — Restarting Onera..."
            self._set_update_progress(100, msg, status="restarting")

            time.sleep(1.4)
            self._request_hub_exit()
        except Exception as exc:
            self._set_update_progress(0, "Update could not be completed.", status="error", error=str(exc))
        finally:
            try:
                self._update_lock.release()
            except RuntimeError:
                pass

    def _run_restore_worker(self, backup_path: Path) -> None:
        try:
            self._set_update_progress(10, "Closing running Onera apps...")
            self.stop_all_apps()

            def _on_prog(frac: float, msg: str) -> None:
                self._set_update_progress(int(round(frac * 100)), msg)

            result = restore_from_backup(
                backup_path=backup_path,
                project_dir=self.repo_root,
                create_safety_backup=True,
                progress_cb=_on_prog,
            )

            new_ver = result.get("new_version", "")
            need_sync = bool(result.get("deps_changed"))
            self._set_update_progress(94, "Scheduling clean restart...")
            self._spawn_relaunch_helper(need_sync=need_sync)

            if need_sync:
                msg = f"Reverted to v{new_ver} — Syncing libraries & restarting Onera..."
            else:
                msg = f"Reverted to v{new_ver} — Restarting Onera..."
            self._set_update_progress(100, msg, status="restarting")

            time.sleep(1.4)
            self._request_hub_exit()
        except Exception as exc:
            self._set_update_progress(0, "Restore could not be completed.", status="error", error=str(exc))
        finally:
            try:
                self._update_lock.release()
            except RuntimeError:
                pass

    def _spawn_relaunch_helper(self, need_sync: bool) -> None:
        """Spawn a detached helper that waits for Hub exit before running uv sync and relaunching."""
        hub_pid = os.getpid()
        uv_bin = find_uv_executable() or ""
        hub_script = self.repo_root / "apps" / "Onera_Hub.py"
        extra_arg = "--browser" if self._launch_browser_flag else ""

        if os.name == "nt":
            py_native = self.repo_root / ".venv" / "Scripts" / "pythonw.exe"
            py_browser = self.repo_root / ".venv" / "Scripts" / "python.exe"
            if self._launch_browser_flag or not py_native.is_file():
                launch_exe = str(py_browser if py_browser.is_file() else Path(sys.executable))
            else:
                launch_exe = str(py_native)

            helper_path = Path(tempfile.gettempdir()) / f"onera_relaunch_{hub_pid}.ps1"
            ps_lines = [
                "$ErrorActionPreference = 'SilentlyContinue'",
                f"$targetPid = {hub_pid}",
                "$elapsed = 0",
                "while ($elapsed -lt 200) {",
                "  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }",
                "  Start-Sleep -Milliseconds 100",
                "  $elapsed++",
                "}",
                "Start-Sleep -Milliseconds 700",
                f"Set-Location -LiteralPath {self._ps_quote(str(self.repo_root))}",
            ]
            if need_sync and uv_bin:
                ps_lines.append(f"& {self._ps_quote(uv_bin)} sync | Out-Null")

            if extra_arg:
                arg_list = f"@({self._ps_quote(str(hub_script))}, {self._ps_quote(extra_arg)})"
            else:
                arg_list = f"@({self._ps_quote(str(hub_script))})"

            ps_lines.append(
                f"Start-Process -FilePath {self._ps_quote(launch_exe)} -ArgumentList {arg_list} "
                f"-WorkingDirectory {self._ps_quote(str(self.repo_root))}"
            )
            ps_lines.append("Remove-Item -LiteralPath $PSCommandPath -Force")
            helper_path.write_text("\n".join(ps_lines) + "\n", encoding="utf-8")

            flags = (
                getattr(subprocess, "DETACHED_PROCESS", 0)
                | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                | getattr(subprocess, "CREATE_NO_WINDOW", 0)
            )
            subprocess.Popen(
                [
                    "powershell",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-WindowStyle",
                    "Hidden",
                    "-File",
                    str(helper_path),
                ],
                cwd=tempfile.gettempdir(),
                creationflags=flags,
                close_fds=True,
            )
        else:
            py_venv = self.repo_root / ".venv" / "bin" / "python"
            launch_exe = str(py_venv if py_venv.is_file() else Path(sys.executable))
            helper_path = Path(tempfile.gettempdir()) / f"onera_relaunch_{hub_pid}.sh"
            sync_line = f'"{uv_bin}" sync >/dev/null 2>&1 || true' if (need_sync and uv_bin) else ":"
            arg_part = f'"{extra_arg}"' if extra_arg else ""
            sh_lines = [
                "#!/bin/sh",
                f"PID={hub_pid}",
                "i=0",
                'while [ "$i" -lt 200 ] && kill -0 "$PID" 2>/dev/null; do',
                "  sleep 0.1",
                "  i=$((i + 1))",
                "done",
                "sleep 0.7",
                f'cd "{self.repo_root}" || exit 1',
                sync_line,
                f'"{launch_exe}" "{hub_script}" {arg_part} >/dev/null 2>&1 &',
                'rm -f "$0"',
            ]
            helper_path.write_text("\n".join(sh_lines) + "\n", encoding="utf-8")
            helper_path.chmod(0o700)
            subprocess.Popen(
                ["/bin/sh", str(helper_path)],
                cwd=tempfile.gettempdir(),
                start_new_session=True,
                close_fds=True,
            )

    @staticmethod
    def _ps_quote(value: str) -> str:
        return "'" + value.replace("'", "''") + "'"

    def _request_hub_exit(self) -> None:
        with self._lock:
            win = self._hub_window
        self.shutdown_all()
        if win is not None:
            try:
                win.destroy()
            except Exception:
                pass
