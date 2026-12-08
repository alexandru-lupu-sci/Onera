"""Single-instance registry and reopen IPC helpers for Onera Hub."""

from __future__ import annotations

import ctypes
import json
import os
import time
import urllib.error
import urllib.request
from ctypes import wintypes
from pathlib import Path
from typing import Any

INSTANCE_FILE_NAME = "hub_instance.json"
_ALLOWED_HOSTS = ("127.0.0.1", "localhost")
_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
_STILL_ACTIVE = 259
_ERROR_ACCESS_DENIED = 5


def instance_file_path(repo_root: Path) -> Path:
    """Return the path to ``.onera_sessions/hub_instance.json`` under *repo_root*."""
    return repo_root / ".onera_sessions" / INSTANCE_FILE_NAME


def is_pid_running(pid: int) -> bool:
    """Return ``True`` if an OS process with *pid* is currently alive."""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False

    if os.name == "nt":
        try:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
            kernel32.GetExitCodeProcess.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL

            handle = kernel32.OpenProcess(_PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return ctypes.get_last_error() == _ERROR_ACCESS_DENIED
            try:
                exit_code = wintypes.DWORD(0)
                if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return False
                return int(exit_code.value) == _STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False

    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def allow_set_foreground(pid: int) -> None:
    """Grant Windows foreground-activation permission to an existing Hub *pid* (best-effort)."""
    if os.name != "nt" or not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return
    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.AllowSetForegroundWindow.argtypes = [wintypes.DWORD]
        user32.AllowSetForegroundWindow.restype = wintypes.BOOL
        user32.AllowSetForegroundWindow(pid)
    except Exception:
        pass


def read_instance_info(repo_root: Path) -> dict[str, Any] | None:
    """Read and validate ``hub_instance.json``, returning ``None`` if absent or invalid."""
    path = instance_file_path(repo_root)
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
    except Exception:
        return None

    if not isinstance(data, dict):
        return None

    pid = data.get("pid")
    host = data.get("host")
    port = data.get("port")
    token = data.get("token")

    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return None
    if host not in _ALLOWED_HOSTS:
        return None
    if not isinstance(port, int) or isinstance(port, bool) or not (1 <= port <= 65535):
        return None
    if not isinstance(token, str) or not token:
        return None

    return data


def write_instance_info(
    repo_root: Path,
    *,
    host: str,
    port: int,
    token: str,
    pid: int | None = None,
) -> Path:
    """Atomically write Hub instance connection metadata to ``.onera_sessions/hub_instance.json``."""
    target = instance_file_path(repo_root)
    target.parent.mkdir(parents=True, exist_ok=True)
    actual_pid = os.getpid() if pid is None else int(pid)
    payload = {
        "pid": actual_pid,
        "host": host,
        "port": int(port),
        "token": token,
        "started_at": time.time(),
    }
    tmp_path = target.with_name(f"{INSTANCE_FILE_NAME}.tmp.{actual_pid}")
    tmp_path.write_text(json.dumps(payload), encoding="utf-8")
    if os.name != "nt":
        try:
            tmp_path.chmod(0o600)
        except OSError:
            pass
    os.replace(tmp_path, target)
    return target


def remove_instance_info(repo_root: Path, *, pid: int, token: str) -> None:
    """Remove ``hub_instance.json`` only if its ``pid`` and ``token`` match this instance."""
    data = read_instance_info(repo_root)
    if data is None:
        return
    if data.get("pid") == pid and data.get("token") == token:
        try:
            instance_file_path(repo_root).unlink(missing_ok=True)
        except OSError:
            pass


def try_reopen_existing_hub(
    repo_root: Path,
    *,
    prefer_browser: bool = False,
    timeout: float = 2.0,
) -> bool:
    """Ask a running Onera Hub instance to show/focus itself; return ``True`` if handled.

    If the existing Hub reports HTTP 409 (shutting down), waits up to 3.0 s for its
    PID to exit before returning ``False`` so the caller can launch a clean instance.
    """
    info = read_instance_info(repo_root)
    if info is None:
        return False

    pid = info["pid"]
    if pid == os.getpid() or not is_pid_running(pid):
        return False

    allow_set_foreground(pid)

    url = f"http://{info['host']}:{info['port']}/api/hub/reopen"
    body = json.dumps({"prefer_browser": bool(prefer_browser)}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Onera-Token": info["token"],
        },
    )
    # Bypass system HTTP proxies so loopback IPC never routes externally.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    try:
        with opener.open(req, timeout=timeout) as resp:
            if resp.status == 200:
                payload = json.loads(resp.read().decode("utf-8"))
                return isinstance(payload, dict) and payload.get("ok") is True
    except urllib.error.HTTPError as exc:
        if exc.code == 409:
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline and is_pid_running(pid):
                time.sleep(0.1)
        return False
    except (urllib.error.URLError, OSError, TimeoutError, ValueError):
        return False

    return False
