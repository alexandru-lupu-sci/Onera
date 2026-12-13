"""Process, native window, theme, and updater orchestration for Onera Hub."""

from __future__ import annotations

import ctypes
import inspect
import json
import os
import queue
import secrets
import shlex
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

from onera_common.dialog_picker import (
    normalize_webview_dialog_result,
    pick_file_native,
    pick_folder_native,
    resolve_initial_dir,
)
from onera_common.paths import (
    ICON_PATH,
    REPO_ROOT,
    VALID_THEMES,
    load_saved_moon_lit,
    load_saved_theme,
    save_moon_lit,
    save_theme,
    theme_background_color,
)
from onera_common.server import pick_free_port
from scripts.update_onera import (
    RELEASES_URL,
    check_for_update,
    download_and_apply_update,
    find_uv_executable,
    list_local_backups,
    list_published_releases,
    read_local_version,
    restore_from_backup,
)

APP_ORDER = ("scorer", "preawakening", "markereditor")
DEFAULT_REVEAL_SETTLE_SECONDS = 0.05
DEFAULT_REVEAL_FAILSAFE_SECONDS = 1.8


@dataclass(frozen=True)
class AppSpec:
    """Immutable descriptor for a child Onera application launched by the Hub."""

    app_id: str
    name: str
    window_title: str
    description: str
    entry_script: Path
    extra_args: tuple[str, ...] = ()
    maximized: bool = True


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
    "markereditor": AppSpec(
        app_id="markereditor",
        name="Onera MarkerEditor",
        window_title="Onera MarkerEditor",
        description="Non-destructive marker timeline viewer, batch renamer/remover & format converter.",
        entry_script=REPO_ROOT / "apps" / "Onera_MarkerEditor.py",
    ),
}


@dataclass
class ManagedApp:
    """Mutable runtime state for a managed child app (guarded by ``HubManager._lock``)."""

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


def _resolve_child_python() -> str:
    """Use console python.exe on Windows so child stdout/stderr pipes work under CREATE_NO_WINDOW."""
    exe = Path(sys.executable)
    if os.name == "nt" and exe.name.lower() == "pythonw.exe":
        console_py = exe.with_name("python.exe")
        if console_py.is_file():
            return str(console_py)
    return str(exe)


def _extract_window_hwnd(window: Any) -> int | None:
    """Extract a Win32 HWND integer from a pywebview window wrapper, or None."""
    native = getattr(window, "native", None)
    handle_obj = getattr(native, "Handle", None) if native is not None else None
    if handle_obj is None:
        return None
    hwnd = int(handle_obj.ToInt64()) if hasattr(handle_obj, "ToInt64") else int(handle_obj)
    return hwnd if hwnd > 0 else None


def _set_winforms_window_icon(native: Any, icon_str: str) -> None:
    """Set WinForms Form.Icon on the owning UI thread when System.Drawing is available."""
    try:
        import clr  # type: ignore[import-not-found]

        clr.AddReference("System")
        clr.AddReference("System.Drawing")
        from System import Action  # type: ignore[import-not-found]
        from System.Drawing import Icon  # type: ignore[import-not-found]

        def _apply() -> None:
            native.Icon = Icon(icon_str)

        # WinForms controls must be mutated on the UI thread that created the form.
        if getattr(native, "InvokeRequired", False):
            native.Invoke(Action(_apply))
        else:
            _apply()
    except Exception:
        pass


def _apply_win32_window_hicons(hwnd: int, icon_str: str) -> None:
    """Push small (titlebar) and large (taskbar/Alt-Tab) Win32 ``HICON`` handles via ``WM_SETICON``."""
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

    # (msg_idx=0 ICON_SMALL -> SM_CXSMICON=49/SM_CYSMICON=50; msg_idx=1 ICON_BIG -> SM_CXICON=11/SM_CYICON=12).
    for msg_idx, (sm_w, sm_h) in ((0, (49, 50)), (1, (11, 12))):
        cx = user32.GetSystemMetrics(sm_w) or (16 if msg_idx == 0 else 32)
        cy = user32.GetSystemMetrics(sm_h) or (16 if msg_idx == 0 else 32)
        # IMAGE_ICON=1, LR_LOADFROMFILE=0x00000010, WM_SETICON=0x0080.
        h_icon = user32.LoadImageW(None, icon_str, 1, cx, cy, 0x00000010)
        if h_icon:
            user32.SendMessageW(hwnd, 0x0080, msg_idx, h_icon)


def apply_window_icon(window: Any, icon_path: Path = ICON_PATH) -> None:
    """Apply the Onera ``.ico`` via WinForms ``Form.Icon`` and Win32 ``WM_SETICON``.

    Best-effort no-op on non-Windows hosts, ``None`` windows, or missing icon files.
    """
    if os.name != "nt" or window is None or not Path(icon_path).is_file():
        return
    try:
        native = getattr(window, "native", None)
        if native is None:
            return
        icon_str = str(icon_path)
        # Set both the managed WinForms Form.Icon and native Win32 small/large HICONs for titlebar + taskbar.
        _set_winforms_window_icon(native, icon_str)
        hwnd = _extract_window_hwnd(window)
        if hwnd is not None:
            _apply_win32_window_hicons(hwnd, icon_str)
    except Exception:
        pass


def apply_window_maximized(window: Any) -> None:
    """Best-effort maximize a pywebview window while preserving its native title bar and taskbar."""
    if window is None:
        return
    if os.name == "nt":
        native = getattr(window, "native", None)
        if native is not None:
            try:
                import clr  # type: ignore[import-not-found]

                clr.AddReference("System")
                clr.AddReference("System.Windows.Forms")
                import System.Windows.Forms as WinForms  # type: ignore[import-not-found]
                from System import Action  # type: ignore[import-not-found]

                def _apply_winforms() -> None:
                    if native.WindowState != WinForms.FormWindowState.Maximized:
                        native.WindowState = WinForms.FormWindowState.Maximized

                if getattr(native, "InvokeRequired", False):
                    native.Invoke(Action(_apply_winforms))
                else:
                    _apply_winforms()
                return
            except Exception:
                pass
    elif sys.platform == "darwin":
        native = getattr(window, "native", None)
        if native is not None:
            try:
                import AppKit  # type: ignore[import-not-found]
                from PyObjCTools import AppHelper  # type: ignore[import-not-found]

                def _apply_macos() -> None:
                    screen = native.screen() or AppKit.NSScreen.mainScreen()
                    if screen is not None:
                        native.setFrame_display_(screen.visibleFrame(), True)

                AppHelper.callAfter(_apply_macos)
                return
            except Exception:
                pass
    try:
        window.maximize()
    except Exception:
        pass


def focus_native_window(window: Any) -> None:
    """Best-effort restore and raise an existing pywebview window to the foreground."""
    if window is None:
        return

    hwnd = _extract_window_hwnd(window) if os.name == "nt" else None
    if os.name == "nt" and hwnd is not None:
        try:
            user32 = ctypes.windll.user32
            if user32.IsIconic(hwnd):
                user32.ShowWindow(hwnd, 9)  # SW_RESTORE preserves maximized state when un-minimizing.
        except Exception:
            pass
    else:
        try:
            window.restore()
        except Exception:
            pass

    try:
        window.show()
    except Exception:
        pass

    if os.name == "nt" and hwnd is not None:
        try:
            ctypes.windll.user32.SetForegroundWindow(hwnd)
        except Exception:
            pass

    # Brief on_top toggle nudges Z-order forward when Windows focus-stealing rules block SetForegroundWindow.
    try:
        window.on_top = True
        window.on_top = False
    except Exception:
        pass


def reveal_window_when_ready(
    window: Any,
    *,
    icon_path: Path = ICON_PATH,
    settle_seconds: float = DEFAULT_REVEAL_SETTLE_SECONDS,
    failsafe_seconds: float = DEFAULT_REVEAL_FAILSAFE_SECONDS,
    should_show: Callable[[], bool] | None = None,
    maximize: bool = False,
) -> Callable[[], None]:
    """Reveal a hidden pywebview window once ``loaded`` fires, with a failsafe timer.

    Returns an idempotent cancellation callback that disarms pending timers.
    """
    lock = threading.Lock()
    done = False
    timers: list[threading.Timer] = []

    def _cancel() -> None:
        nonlocal done
        with lock:
            done = True
            pending = list(timers)
            timers.clear()
        for t in pending:
            t.cancel()

    def _reveal_once() -> None:
        nonlocal done
        with lock:
            if done:
                return
            done = True
            pending = list(timers)
            timers.clear()
        for t in pending:
            t.cancel()
        if should_show is not None:
            try:
                if not should_show():
                    return
            except Exception:
                return
        try:
            apply_window_icon(window, icon_path)
        except Exception:
            pass
        if maximize:
            try:
                apply_window_maximized(window)
            except Exception:
                pass
        try:
            window.show()
        except Exception:
            pass
        try:
            apply_window_icon(window, icon_path)
        except Exception:
            pass

    def _on_loaded() -> None:
        try:
            apply_window_icon(window, icon_path)
        except Exception:
            pass
        if settle_seconds <= 0:
            _reveal_once()
            return
        with lock:
            if done:
                return
            settle_timer = threading.Timer(float(settle_seconds), _reveal_once)
            settle_timer.daemon = True
            timers.append(settle_timer)
            settle_timer.start()

    failsafe_timer = threading.Timer(max(0.5, float(failsafe_seconds)), _reveal_once)
    failsafe_timer.daemon = True
    with lock:
        timers.append(failsafe_timer)

    try:
        if maximize and sys.platform == "darwin":
            def _on_before_show() -> None:
                try:
                    apply_window_maximized(window)
                except Exception:
                    pass

            window.events.before_show += _on_before_show
            if window.events.before_show.is_set():
                _on_before_show()
        window.events.loaded += _on_loaded
        window.events.closed += _cancel
    except Exception:
        _reveal_once()
        return _cancel

    failsafe_timer.start()
    try:
        if window.events.loaded.is_set():
            _on_loaded()
    except Exception:
        pass

    return _cancel


class ChildWindowApi:
    """Bridge exposed as `window.pywebview.api` inside child native app windows."""

    def __init__(self, app_id: str, manager: HubManager) -> None:
        """Bind the JS bridge instance to ``app_id`` and parent ``manager``."""
        self._app_id = app_id
        self._manager = manager
        self._window: Any = None
        self._is_fullscreen = False
        self._dialog_lock = threading.Lock()

    def bind_window(self, window: Any) -> None:
        """Attach the created pywebview ``window`` after ``create_window()`` returns."""
        self._window = window

    def set_fullscreen(self, enabled: bool) -> dict[str, bool]:
        """Idempotently match fullscreen state via ``toggle_fullscreen()``; return ``{"fullscreen": bool}``."""
        target = bool(enabled)
        win = self._window
        if win is not None and target != self._is_fullscreen:
            try:
                win.toggle_fullscreen()
                self._is_fullscreen = target
            except Exception:
                pass
        return {"fullscreen": self._is_fullscreen}

    def notify_theme(self, theme: str) -> dict[str, Any]:
        """Propagate a child-window theme change to ``HubManager`` without echoing back."""
        return self._manager.set_theme(theme, source_app_id=self._app_id)

    def open_external(self, url: str) -> dict[str, bool]:
        """Open a validated ``http://`` or ``https://`` URL in the system browser."""
        cleaned = (url or "").strip()
        if cleaned.startswith(("https://", "http://")):
            webbrowser.open(cleaned)
            return {"ok": True}
        return {"ok": False}

    def browse_folder(self, initial_dir: str = "", title: str = "Select Folder") -> dict[str, Any]:
        """Open a native folder picker attached to this child pywebview window."""
        win = self._window
        start_dir = resolve_initial_dir(initial_dir)
        if win is not None:
            try:
                import webview

                dialog_type = (
                    webview.FileDialog.FOLDER
                    if hasattr(webview, "FileDialog")
                    else webview.FOLDER_DIALOG
                )
                with self._dialog_lock:
                    res = win.create_file_dialog(
                        dialog_type,
                        directory=start_dir,
                        allow_multiple=False,
                    )
                return normalize_webview_dialog_result(res)
            except Exception:
                pass
        return pick_folder_native(initial_dir=start_dir, title=title)

    def browse_file(
        self,
        initial_dir: str = "",
        title: str = "Select File",
        filters: list[str] | None = None,
    ) -> dict[str, Any]:
        """Open a native file picker attached to this child pywebview window."""
        win = self._window
        start_dir = resolve_initial_dir(initial_dir)
        if win is not None:
            try:
                import webview

                dialog_type = (
                    webview.FileDialog.OPEN
                    if hasattr(webview, "FileDialog")
                    else webview.OPEN_DIALOG
                )
                file_types = tuple(str(f) for f in (filters or []) if str(f).strip())
                with self._dialog_lock:
                    res = win.create_file_dialog(
                        dialog_type,
                        directory=start_dir,
                        allow_multiple=False,
                        file_types=file_types,
                    )
                return normalize_webview_dialog_result(res)
            except Exception:
                pass
        return pick_file_native(initial_dir=start_dir, title=title, filters=filters)


class HubManager:
    """Central coordinator for Onera's apps, windows, theme, and updates.

    Locking hierarchy: ``_lock`` (``RLock``) protects app runtime, theme, and
    update/release UI state; ``_subscribers_lock`` protects SSE client queues;
    ``_update_lock`` serializes background update/restore jobs.
    """

    def __init__(self, repo_root: Path = REPO_ROOT) -> None:
        """Initialize child app entries, load saved theme, and start the process monitor thread."""
        self.repo_root = repo_root
        self._lock = threading.RLock()
        self._apps: dict[str, ManagedApp] = {
            app_id: ManagedApp(spec=spec) for app_id, spec in APP_SPECS.items()
        }
        self._theme: str = load_saved_theme()
        self._theme_seq: int = 0
        self._moon_lit: bool = load_saved_moon_lit()
        self._native_mode: bool = True
        self._shutting_down: bool = False
        self._hub_hidden: bool = False
        self._hub_window: Any = None
        self._hub_url: str | None = None
        self._instance_token: str = ""
        self._hub_shutdown_cb: Callable[[], None] | None = None
        self._launch_browser_flag: bool = False

        self._subscribers_lock = threading.Lock()
        self._subscribers: set[queue.Queue[str]] = set()

        self._update_check: dict[str, Any] = {
            "status": "checking",
            "available": False,
            "current_version": read_local_version(self.repo_root),
            "latest_version": None,
            "release_url": RELEASES_URL,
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
        """Record whether Hub runs in native pywebview or browser-only mode and broadcast state."""
        with self._lock:
            self._native_mode = bool(native)
        self._broadcast_state()

    def set_launch_browser_flag(self, browser_flag: bool) -> None:
        """Record the ``--browser`` launch flag so post-update relaunches preserve it."""
        with self._lock:
            self._launch_browser_flag = bool(browser_flag)

    def set_hub_window(self, window: Any) -> None:
        """Register the Hub's native pywebview window for clean destruction on exit/restart."""
        with self._lock:
            self._hub_window = window

    def set_hub_shutdown_callback(self, cb: Callable[[], None] | None) -> None:
        """Register the Uvicorn server shutdown callback invoked by ``shutdown_all()``."""
        with self._lock:
            self._hub_shutdown_cb = cb

    def set_hub_url(self, url: str | None) -> None:
        """Record the Hub HTTP URL for browser-mode reopen requests."""
        with self._lock:
            self._hub_url = url

    def set_instance_token(self, token: str) -> None:
        """Store the per-instance secret token authenticating ``/api/hub/reopen``."""
        with self._lock:
            self._instance_token = token or ""

    def verify_instance_token(self, token: str) -> bool:
        """Constant-time validation of an incoming ``X-Onera-Token`` header."""
        with self._lock:
            expected = self._instance_token
        return bool(expected) and secrets.compare_digest(expected, token or "")

    @staticmethod
    def _is_app_active_locked(inst: ManagedApp) -> bool:
        """Return ``True`` while a child app has a live process or native window."""
        if inst.window is not None:
            return True
        return (
            inst.status in ("starting", "running")
            and inst.process is not None
            and inst.process.poll() is None
        )

    def _has_active_apps_locked(self) -> bool:
        """Return ``True`` if any managed child app is starting, running, or has a window."""
        return any(self._is_app_active_locked(inst) for inst in self._apps.values())

    def _is_maintenance_running_locked(self) -> bool:
        """Return ``True`` while a background update or restore job is active."""
        return self._update_job.get("status") in ("running", "restarting")

    def should_keep_alive(self) -> bool:
        """Return ``True`` if active child apps or maintenance jobs require keeping Hub alive."""
        with self._lock:
            return self._has_active_apps_locked() or self._is_maintenance_running_locked()

    def is_hub_hidden_or_shutting_down(self) -> bool:
        """Return ``True`` when the Hub window is intentionally hidden or shutting down."""
        with self._lock:
            return self._hub_hidden or self._shutting_down

    def handle_hub_window_closing(self) -> bool:
        """Intercept Hub window close: hide instead of exiting when child apps are active."""
        win_to_hide: Any = None
        with self._lock:
            if self._shutting_down:
                return True
            if self._has_active_apps_locked() or self._is_maintenance_running_locked():
                self._hub_hidden = True
                win_to_hide = self._hub_window
            else:
                return True
        if win_to_hide is not None:
            threading.Thread(
                target=self._hide_hub_window_deferred,
                args=(win_to_hide,),
                daemon=True,
            ).start()
        return False

    def _hide_hub_window_deferred(self, win: Any) -> None:
        """Hide the Hub window off the synchronous ``closing`` callback thread."""
        time.sleep(0.02)
        with self._lock:
            should_hide = (
                self._hub_hidden
                and (not self._shutting_down)
                and self._hub_window is win
            )
        if should_hide:
            try:
                win.hide()
            except Exception:
                pass
        self._maybe_exit_if_idle()

    def _show_and_focus_hub(self, win: Any) -> None:
        """Reveal and foreground a hidden Hub native window."""
        focus_native_window(win)
        apply_window_icon(win, ICON_PATH)
        self._broadcast_state()

    def reopen_hub(self, prefer_browser: bool = False) -> dict[str, Any]:
        """Show/focus the Hub native window or open Hub in the browser if running headless."""
        with self._lock:
            if self._shutting_down:
                return {"ok": False, "shutting_down": True}
            self._hub_hidden = False
            win = self._hub_window
            native_mode = self._native_mode
            hub_url = self._hub_url
            theme = self._theme
            moon_lit = self._moon_lit

        if native_mode and win is not None and not prefer_browser:
            threading.Thread(target=self._show_and_focus_hub, args=(win,), daemon=True).start()
            return {"ok": True, "action": "shown"}

        if hub_url:
            moon = "1" if moon_lit else "0"
            target_url = hub_url if "?" in hub_url else f"{hub_url}?theme={theme}&moon={moon}"
            threading.Thread(target=webbrowser.open, args=(target_url,), daemon=True).start()
        return {"ok": True, "action": "opened_browser"}

    @property
    def theme(self) -> str:
        """Return the active theme identifier (``"light"``, ``"night"``, or ``"dark"``)."""
        with self._lock:
            return self._theme

    @property
    def moon_lit(self) -> bool:
        """Return whether the Hub crescent-moon Easter egg is lit."""
        with self._lock:
            return self._moon_lit

    def build_hub_url(self, base_url: str | None = None) -> str:
        """Build the Hub launch URL carrying initial theme and moon state query parameters."""
        with self._lock:
            url = self._hub_url if base_url is None else base_url
            theme = self._theme
            moon = "1" if self._moon_lit else "0"
        if not url:
            return ""
        return url if "?" in url else f"{url}?theme={theme}&moon={moon}"

    def set_moon_lit(self, lit: bool) -> dict[str, bool]:
        """Persist and broadcast the Hub crescent-moon Easter egg state."""
        cleaned = bool(lit)
        with self._lock:
            self._moon_lit = cleaned
            save_moon_lit(cleaned)
        self._broadcast_state()
        return {"moon_lit": cleaned}

    def set_theme(self, theme: str, source_app_id: str | None = None) -> dict[str, Any]:
        """Validate, persist, and propagate a theme update across Hub and child windows.

        Invalid themes fall back to ``"light"``. Skips pushing JS back to
        ``source_app_id`` to avoid circular updates, and returns ``{"theme": str}``.
        """
        cleaned = (theme or "").strip().lower()
        if cleaned not in VALID_THEMES:
            cleaned = "light"

        windows_to_sync: list[Any] = []
        with self._lock:
            self._theme_seq += 1
            seq = self._theme_seq
            self._theme = cleaned
            save_theme(cleaned)
            for app_id, inst in self._apps.items():
                if app_id != source_app_id and inst.window is not None:
                    windows_to_sync.append(inst.window)

        # Evaluate JS outside self._lock so pywebview UI callbacks re-entering HubManager cannot deadlock.
        js_call = f"window.__oneraApplyTheme && window.__oneraApplyTheme({json.dumps(cleaned)});"
        for win in windows_to_sync:
            with self._lock:
                if seq != self._theme_seq:
                    break
            try:
                win.evaluate_js(js_call)
            except Exception:
                pass

        self._broadcast_state()
        return {"theme": cleaned}

    def _get_backups_payload(self) -> list[dict[str, Any]]:
        """Return UI-safe local backup metadata dicts (omitting absolute filesystem paths)."""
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
        """Thread-safely build the JSON-serializable Hub state snapshot."""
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
                "moon_lit": self._moon_lit,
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
        """Register and return a bounded (``maxsize=32``) SSE subscriber queue."""
        q: queue.Queue[str] = queue.Queue(maxsize=32)
        with self._subscribers_lock:
            self._subscribers.add(q)
        return q

    def unsubscribe(self, q: queue.Queue[str]) -> None:
        """Remove an SSE subscriber queue."""
        with self._subscribers_lock:
            self._subscribers.discard(q)

    def _broadcast_state(self) -> None:
        """Serialize ``get_state()`` once and push non-blockingly to all SSE subscribers."""
        payload = json.dumps(self.get_state())
        with self._subscribers_lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                # Latest-state-wins: drop oldest queued snapshot so slow clients never stall broadcasts.
                if q.full():
                    try:
                        q.get_nowait()
                    except queue.Empty:
                        pass
                q.put_nowait(payload)
            except Exception:
                pass

    def _activate_running_app_locked(
        self, app_id: str, inst: ManagedApp, use_native: bool
    ) -> dict[str, Any]:
        """Focus/open a window or browser tab for an already-running ``ManagedApp`` (requires ``_lock``)."""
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

    def _spawn_app_process_locked(
        self, inst: ManagedApp, use_native: bool
    ) -> tuple[int, int, subprocess.Popen[str]] | dict[str, Any]:
        """Allocate a free port, bump ``ManagedApp.generation``, and spawn the child server (requires ``_lock``).

        Returns ``(generation, port, proc)`` on success, or an error response dict
        ``{"action": "error", "state": ...}`` if process startup fails.
        """
        port = pick_free_port("127.0.0.1")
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
        # Hub opens the window/browser, while child LifecycleManager auto-exit lets
        # browser-mode apps shut down cleanly once all their tabs close.
        cmd = [
            py_bin,
            str(inst.spec.entry_script),
            *inst.spec.extra_args,
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--no-browser",
        ]
        env = os.environ.copy()
        env["PYTHONUTF8"] = "1"
        # Suppress console windows when spawning console python.exe child servers on Windows.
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
        return gen, port, proc

    def launch_app(self, app_id: str, mode: str = "app") -> dict[str, Any]:
        """Start, focus, or open ``app_id`` in ``"app"`` or ``"browser"`` mode.

        Returns ``{"action", "state"}``; raises ``KeyError`` if ``app_id`` is unknown.
        """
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
                return self._activate_running_app_locked(app_id, inst, use_native)

            spawned = self._spawn_app_process_locked(inst, use_native)
            if isinstance(spawned, dict):
                return spawned
            gen, port, proc = spawned

        threading.Thread(target=self._drain_logs, args=(app_id, gen, proc), daemon=True).start()
        threading.Thread(target=self._wait_and_open, args=(app_id, gen, port), daemon=True).start()
        self._broadcast_state()
        return {"action": "starting", "state": self.get_state()}

    def _drain_logs(self, app_id: str, gen: int, proc: subprocess.Popen[str]) -> None:
        """Continuously drain child stdout/stderr into ``ManagedApp.logs`` while ``gen`` matches."""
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
        """Probe ``http://127.0.0.1:<port>/`` every 0.25 s (up to 90.0 s), then open window/browser."""
        probe_url = f"http://127.0.0.1:{port}/"
        local_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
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
                self._maybe_exit_if_idle()
                return

            try:
                with local_opener.open(probe_url, timeout=1.0) as resp:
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
        """Mark timed-out app as ``"error"``, terminate its process, and broadcast state."""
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
        self._maybe_exit_if_idle()

    def _fallback_to_browser(self, app_id: str, gen: int, app_url: str) -> None:
        """Open ``app_url`` in the system browser when native pywebview creation fails."""
        with self._lock:
            inst = self._apps[app_id]
            if inst.generation == gen:
                inst.opened_in_browser = True
        webbrowser.open(app_url)
        self._broadcast_state()

    def _open_native_window(self, app_id: str, gen: int, app_url: str) -> None:
        """Create a pywebview window (maximized for analysis apps, 1380x860 restored bounds) with ``ChildWindowApi``."""
        try:
            import webview
        except Exception:
            self._fallback_to_browser(app_id, gen, app_url)
            return

        with self._lock:
            inst = self._apps[app_id]
            if inst.generation != gen or inst.status != "running" or self._shutting_down:
                return
            if inst.window is not None:
                focus_native_window(inst.window)
                return
            title = inst.spec.window_title
            want_maximized = bool(inst.spec.maximized)
            current_theme = self._theme
            bg_color = theme_background_color(current_theme)
            if inst.port is not None:
                app_url = f"http://127.0.0.1:{inst.port}/?theme={current_theme}"

        api = ChildWindowApi(app_id, self)
        try:
            create_kwargs: dict[str, Any] = {
                "title": title,
                "url": app_url,
                "width": 1380,
                "height": 860,
                "min_size": (900, 600),
                "resizable": True,
                "hidden": True,
                "background_color": bg_color,
                "js_api": api,
            }
            if os.name == "nt" and want_maximized and "maximized" in inspect.signature(webview.create_window).parameters:
                create_kwargs["maximized"] = True
            win = webview.create_window(**create_kwargs)
            if win is None:
                self._fallback_to_browser(app_id, gen, app_url)
                return
            api.bind_window(win)
        except Exception:
            self._fallback_to_browser(app_id, gen, app_url)
            return

        with self._lock:
            inst = self._apps[app_id]
            if inst.generation != gen or self._shutting_down:
                self._safe_destroy(win)
                return
            inst.window = win
            inst.js_api = api

        def _can_show_child() -> bool:
            with self._lock:
                cur = self._apps[app_id]
                return (not self._shutting_down) and cur.generation == gen and cur.window is win

        try:
            # Apply icon immediately and on shown/loaded because native handle readiness varies by backend.
            win.events.shown += lambda w=win: apply_window_icon(w, ICON_PATH)
            win.events.closed += lambda a=app_id, g=gen, w=win: self._on_child_window_closed(a, g, w)
            apply_window_icon(win, ICON_PATH)
            reveal_window_when_ready(
                win,
                icon_path=ICON_PATH,
                failsafe_seconds=DEFAULT_REVEAL_FAILSAFE_SECONDS,
                should_show=_can_show_child,
                maximize=want_maximized,
            )
        except Exception:
            if want_maximized:
                apply_window_maximized(win)
            try:
                win.show()
            except Exception:
                pass

        self._broadcast_state()

    def _on_child_window_closed(self, app_id: str, gen: int, win: Any) -> None:
        """Handle child window closure, stopping the backend process unless also open in browser."""
        should_stop = False
        with self._lock:
            inst = self._apps[app_id]
            if inst.generation == gen and inst.window is win:
                inst.window = None
                inst.js_api = None
                # Keep child running if also opened in a browser tab; otherwise stop off the UI callback thread.
                should_stop = (not inst.opened_in_browser) and (not self._shutting_down)
        if should_stop:
            threading.Thread(target=self.stop_app, args=(app_id,), daemon=True).start()
        else:
            self._broadcast_state()
            self._maybe_exit_if_idle()

    def _terminate_process(self, proc: subprocess.Popen[str] | None) -> None:
        """Terminate ``proc`` (3.0 s wait), escalating to ``kill()`` (2.0 s wait) if needed."""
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
        """Stop ``app_id``, destroy any native window, and return ``{"action": "stopped", "state"}``.

        Raises ``KeyError`` if ``app_id`` is unknown.
        """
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
            self._safe_destroy(win)
        self._terminate_process(proc)
        self._broadcast_state()
        self._maybe_exit_if_idle()
        return {"action": "stopped", "state": self.get_state()}

    def stop_all_apps(self) -> None:
        """Concurrently stop all active child apps in daemon threads (joining up to 5.0 s each)."""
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

    def _claim_shutdown_locked(self) -> tuple[bool, Callable[[], None] | None, Any]:
        """Atomically claim shutdown ownership once (requires ``_lock``)."""
        if self._shutting_down:
            return False, None, None
        self._shutting_down = True
        return True, self._hub_shutdown_cb, self._hub_window

    def _finish_shutdown(
        self,
        cb: Callable[[], None] | None,
        win: Any,
        *,
        destroy_hub: bool,
    ) -> None:
        """Stop child apps, trigger Hub server exit, and optionally destroy the Hub window."""
        self.stop_all_apps()
        if cb is not None:
            try:
                cb()
            except Exception:
                pass
        if destroy_hub and win is not None:
            self._safe_destroy(win)

    def _maybe_exit_if_idle(self) -> None:
        """If the Hub window is hidden and no apps/jobs remain active, exit cleanly."""
        with self._lock:
            if (
                not self._hub_hidden
                or self._shutting_down
                or self._has_active_apps_locked()
                or self._is_maintenance_running_locked()
            ):
                return
            claimed, cb, win = self._claim_shutdown_locked()
        if claimed:
            threading.Thread(
                target=self._finish_shutdown,
                args=(cb, win),
                kwargs={"destroy_hub": True},
                daemon=True,
            ).start()

    def shutdown_all(self) -> None:
        """Idempotently shut down all child apps and invoke the Hub server exit callback."""
        with self._lock:
            claimed, cb, _win = self._claim_shutdown_locked()
        if not claimed:
            return
        self._finish_shutdown(cb, None, destroy_hub=False)

    def _monitor_loop(self) -> None:
        """Daemon loop polling child processes every 1.5 s to report unexpected exits."""
        while True:
            time.sleep(1.5)
            changed = False
            should_check_idle = False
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
                should_check_idle = changed or self._hub_hidden
            if changed:
                self._broadcast_state()
            if should_check_idle:
                self._maybe_exit_if_idle()

    @staticmethod
    def _safe_destroy(win: Any) -> None:
        """Best-effort ``win.destroy()`` ignoring errors from already-closed windows."""
        try:
            win.destroy()
        except Exception:
            pass

    def check_updates_now(self) -> dict[str, Any]:
        """Run ``check_for_update`` (3.5 s timeout), broadcasting ``"checking"`` and final state."""
        with self._lock:
            self._update_check["status"] = "checking"
        self._broadcast_state()

        result = check_for_update(self.repo_root, timeout=3.5)
        with self._lock:
            self._update_check = result
        self._broadcast_state()
        return result

    def trigger_update_check_async(self) -> None:
        """Start ``check_updates_now()`` on a background daemon thread."""
        threading.Thread(target=self.check_updates_now, daemon=True).start()

    def fetch_releases_now(self) -> dict[str, Any]:
        """Fetch published GitHub releases (6.0 s timeout) and broadcast updated ``_releases_state``."""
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
        """Start ``fetch_releases_now()`` on a background daemon thread."""
        threading.Thread(target=self.fetch_releases_now, daemon=True).start()

    def _start_maintenance_job(
        self,
        initial_msg: str,
        worker_fn: Callable[[], dict[str, Any]],
        *,
        force_sync: bool,
        success_prefix: Callable[[dict[str, Any]], str],
        error_message: str,
    ) -> dict[str, Any]:
        """Non-blockingly acquire ``_update_lock`` and run a serialized maintenance worker.

        Returns ``{"started": True}`` or ``{"started": False, "message": str}`` if busy.
        """
        if not self._update_lock.acquire(blocking=False):
            return {"started": False, "message": "An update is already in progress."}

        with self._lock:
            self._update_job = {
                "status": "running",
                "progress": 5,
                "message": initial_msg,
                "error": None,
            }
        self._broadcast_state()
        threading.Thread(
            target=self._run_maintenance_worker,
            args=(worker_fn, force_sync, success_prefix, error_message),
            daemon=True,
        ).start()
        return {"started": True}

    def start_update(self, force: bool = False, branch: str = "", version: str = "") -> dict[str, Any]:
        """Launch a background GitHub update/version-switch job; returns ``{"started": bool, ...}``."""
        clean_version = str(version or "").strip()
        clean_branch = str(branch or "").strip()
        initial_msg = (
            f"Preparing to install {clean_version}..." if clean_version else "Preparing update..."
        )
        verb = "Switched to" if clean_version else "Updated to"
        return self._start_maintenance_job(
            initial_msg,
            lambda: download_and_apply_update(
                project_dir=self.repo_root,
                branch=clean_branch,
                version=clean_version,
                force=bool(force),
                progress_cb=lambda frac, msg: self._set_update_progress(int(round(frac * 100)), msg),
            ),
            force_sync=bool(force),
            success_prefix=lambda res: f"{verb} v{res.get('new_version', '')}",
            error_message="Update could not be completed.",
        )

    def start_restore_backup(self, filename: str = "") -> dict[str, Any]:
        """Launch an offline backup restore job (newest if ``filename`` is empty); returns ``{"started": bool, ...}``."""
        backups = list_local_backups(self.repo_root)
        if not backups:
            return {"started": False, "message": "No local backup is available."}

        clean_name = str(filename or "").strip()
        if clean_name:
            # Match against enumerated backups rather than joining user input to prevent path traversal.
            target = next((b for b in backups if b["filename"] == clean_name), None)
            if target is None:
                return {"started": False, "message": "Selected backup was not found."}
        else:
            target = backups[0]

        backup_path = Path(target["path"])
        return self._start_maintenance_job(
            f"Preparing to revert to v{target['version']}...",
            lambda: restore_from_backup(
                backup_path=backup_path,
                project_dir=self.repo_root,
                create_safety_backup=True,
                progress_cb=lambda frac, msg: self._set_update_progress(int(round(frac * 100)), msg),
            ),
            force_sync=False,
            success_prefix=lambda res: f"Reverted to v{res.get('new_version', '')}",
            error_message="Restore could not be completed.",
        )

    def _set_update_progress(self, pct: int, message: str, status: str = "running", error: str | None = None) -> None:
        """Clamp ``pct`` to ``0..100``, update ``_update_job``, and broadcast state."""
        with self._lock:
            self._update_job = {
                "status": status,
                "progress": max(0, min(100, int(pct))),
                "message": message,
                "error": error,
            }
        self._broadcast_state()

    def _run_maintenance_worker(
        self,
        worker_fn: Callable[[], dict[str, Any]],
        force_sync: bool,
        success_prefix: Callable[[dict[str, Any]], str],
        error_message: str,
    ) -> None:
        """Stop child apps, execute ``worker_fn``, spawn detached relaunch helper, and exit Hub."""
        try:
            self._set_update_progress(10, "Closing running Onera apps...")
            self.stop_all_apps()
            result = worker_fn()

            if result.get("already_up_to_date"):
                ver = result.get("new_version", "")
                self._set_update_progress(100, f"Onera is already up to date (v{ver}).", status="idle")
                self._maybe_exit_if_idle()
                return

            need_sync = bool(result.get("deps_changed")) or bool(force_sync)
            self._set_update_progress(94, "Scheduling clean restart...")
            self._spawn_relaunch_helper(need_sync=need_sync)

            prefix = success_prefix(result)
            suffix = "Syncing libraries & restarting Onera..." if need_sync else "Restarting Onera..."
            self._set_update_progress(100, f"{prefix} — {suffix}", status="restarting")

            # Allow SSE clients time to receive and render the "restarting" state before server teardown.
            time.sleep(1.4)
            self._request_hub_exit()
        except Exception as exc:
            self._set_update_progress(0, error_message, status="error", error=str(exc))
            self._maybe_exit_if_idle()
        finally:
            try:
                self._update_lock.release()
            except RuntimeError:
                pass

    def _resolve_relaunch_python(self) -> str:
        """Select ``.venv`` Python for post-update Hub relaunch (``pythonw.exe`` native vs ``python.exe`` ``--browser``)."""
        if os.name == "nt":
            py_native = self.repo_root / ".venv" / "Scripts" / "pythonw.exe"
            py_browser = self.repo_root / ".venv" / "Scripts" / "python.exe"
            if self._launch_browser_flag or not py_native.is_file():
                return str(py_browser if py_browser.is_file() else Path(sys.executable))
            return str(py_native)
        py_venv = self.repo_root / ".venv" / "bin" / "python"
        return str(py_venv if py_venv.is_file() else Path(sys.executable))

    def _spawn_windows_relaunch(
        self, hub_pid: int, uv_bin: str, launch_exe: str, hub_script: Path, extra_arg: str, need_sync: bool
    ) -> None:
        """Launch a hidden detached self-deleting PowerShell helper to sync and restart Hub."""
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
            # Allow Windows 0.7s after PID exit to release .venv file/DLL handles before uv sync.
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
            # Run from tempdir with closed FDs so the helper holds no locks on repo_root or Hub sockets.
            cwd=tempfile.gettempdir(),
            creationflags=flags,
            close_fds=True,
        )

    def _spawn_posix_relaunch(
        self, hub_pid: int, uv_bin: str, launch_exe: str, hub_script: Path, extra_arg: str, need_sync: bool
    ) -> None:
        """Launch a detached self-deleting ``/bin/sh`` helper to sync and restart Hub on POSIX."""
        helper_path = Path(tempfile.gettempdir()) / f"onera_relaunch_{hub_pid}.sh"
        sync_line = f"{shlex.quote(uv_bin)} sync >/dev/null 2>&1 || true" if (need_sync and uv_bin) else ":"
        arg_part = f" {shlex.quote(extra_arg)}" if extra_arg else ""
        sh_lines = [
            "#!/bin/sh",
            f"PID={hub_pid}",
            "i=0",
            'while [ "$i" -lt 200 ] && kill -0 "$PID" 2>/dev/null; do',
            "  sleep 0.1",
            "  i=$((i + 1))",
            "done",
            # Brief 0.7s grace delay ensures all process handles are released before uv sync.
            "sleep 0.7",
            f"cd {shlex.quote(str(self.repo_root))} || exit 1",
            sync_line,
            f"{shlex.quote(launch_exe)} {shlex.quote(str(hub_script))}{arg_part} >/dev/null 2>&1 &",
            'rm -f "$0"',
        ]
        helper_path.write_text("\n".join(sh_lines) + "\n", encoding="utf-8")
        helper_path.chmod(0o700)
        subprocess.Popen(
            ["/bin/sh", str(helper_path)],
            # Run from tempdir with closed FDs so the helper holds no open handles on repo_root or Hub sockets.
            cwd=tempfile.gettempdir(),
            start_new_session=True,
            close_fds=True,
        )

    def _spawn_relaunch_helper(self, need_sync: bool) -> None:
        """Spawn an external detached relaunch helper that preserves ``--browser`` across restarts.

        Running externally is required because ``uv sync`` cannot safely mutate
        ``.venv`` while Onera Hub is actively executing from inside it.
        """
        hub_pid = os.getpid()
        uv_bin = find_uv_executable() or ""
        hub_script = self.repo_root / "apps" / "Onera_Hub.py"
        extra_arg = "--browser" if self._launch_browser_flag else ""
        launch_exe = self._resolve_relaunch_python()
        if os.name == "nt":
            self._spawn_windows_relaunch(hub_pid, uv_bin, launch_exe, hub_script, extra_arg, need_sync)
        else:
            self._spawn_posix_relaunch(hub_pid, uv_bin, launch_exe, hub_script, extra_arg, need_sync)

    @staticmethod
    def _ps_quote(value: str) -> str:
        """Single-quote ``value`` for safe PowerShell literal interpolation (``'`` -> ``''``)."""
        return "'" + value.replace("'", "''") + "'"

    def _request_hub_exit(self) -> None:
        """Shut down child apps/server and destroy the Hub native window for clean relaunch."""
        with self._lock:
            claimed, cb, win = self._claim_shutdown_locked()
            fallback_win = self._hub_window
        if claimed:
            self._finish_shutdown(cb, win, destroy_hub=True)
        elif fallback_win is not None:
            self._safe_destroy(fallback_win)
