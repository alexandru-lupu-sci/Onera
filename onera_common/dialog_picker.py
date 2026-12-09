"""Cross-platform, DPI-sharp native folder and file picker helpers for Onera."""

from __future__ import annotations

import argparse
from collections.abc import Sequence
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
from typing import Any

from .paths import REPO_ROOT, normalize_user_path

_DIALOG_LOCK = threading.Lock()
_DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
_PROCESS_PER_MONITOR_DPI_AWARE = 2


def resolve_initial_dir(raw_path: str | None) -> str:
    """Return an existing directory path for *raw_path* (or its parent if a file), else ``""``."""
    cleaned = str(raw_path or "").strip()
    if not cleaned:
        return ""
    try:
        p = normalize_user_path(cleaned, "", resolve_relative=True)
        if p.is_dir():
            return str(p)
        if p.is_file() and p.parent.is_dir():
            return str(p.parent)
    except Exception:
        pass
    return ""


def _enable_windows_dpi_awareness() -> None:
    """Enable Per-Monitor V2 DPI awareness on Windows before creating any native UI."""
    if os.name != "nt":
        return
    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        if hasattr(user32, "SetProcessDpiAwarenessContext"):
            user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
            user32.SetProcessDpiAwarenessContext.restype = wintypes.BOOL
            if user32.SetProcessDpiAwarenessContext(
                ctypes.c_void_p(_DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
            ):
                return
    except Exception:
        pass
    try:
        shcore = ctypes.WinDLL("shcore", use_last_error=True)
        if hasattr(shcore, "SetProcessDpiAwareness"):
            shcore.SetProcessDpiAwareness.argtypes = [ctypes.c_int]
            shcore.SetProcessDpiAwareness.restype = ctypes.c_long
            # S_OK (0) or E_ACCESSDENIED (already set)
            shcore.SetProcessDpiAwareness(_PROCESS_PER_MONITOR_DPI_AWARE)
            return
    except Exception:
        pass
    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        if hasattr(user32, "SetProcessDPIAware"):
            user32.SetProcessDPIAware()
    except Exception:
        pass


def _parse_filter_specs(filters: Sequence[str] | None) -> tuple[list[tuple[str, str]], list[str]]:
    """Normalize filter strings (e.g. ``'EDF (*.edf)'`` or ``'.edf'``) into Tk pairs & bare extensions."""
    tk_types: list[tuple[str, str]] = []
    exts: list[str] = []
    for raw in filters or ():
        item = str(raw or "").strip()
        if not item:
            continue
        m = re.match(r"^(.*?)\s*\(([^)]+)\)\s*$", item)
        if m:
            label = m.group(1).strip() or "Files"
            patterns = [p.strip() for p in re.split(r"[\s;]+", m.group(2).strip()) if p.strip()]
            if patterns:
                tk_types.append((label, " ".join(patterns)))
                for pat in patterns:
                    ext = pat.lstrip("*.").strip().lower()
                    if ext and ext not in exts:
                        exts.append(ext)
                continue
        ext_clean = item.lstrip("*.").strip().lower()
        if ext_clean:
            tk_types.append((f"{ext_clean.upper()} files", f"*.{ext_clean}"))
            if ext_clean not in exts:
                exts.append(ext_clean)
    if tk_types and not any(pat == "*.*" for _, pat in tk_types):
        tk_types.append(("All files", "*.*"))
    return tk_types, exts


def normalize_webview_dialog_result(result: Any) -> dict[str, Any]:
    """Normalize a pywebview ``create_file_dialog`` return value into ``{'path', 'cancelled'}``."""
    chosen: str | None = None
    if isinstance(result, str):
        chosen = result.strip() or None
    elif isinstance(result, (list, tuple)) and result:
        first = str(result[0] or "").strip()
        chosen = first or None
    if chosen and os.name == "nt":
        chosen = os.path.normpath(chosen)
    return {"path": chosen, "cancelled": chosen is None}


def _resolve_helper_python() -> str:
    """Use console ``python.exe`` on Windows so helper subprocess stdout pipes work reliably."""
    exe = Path(sys.executable)
    if os.name == "nt" and exe.name.lower() == "pythonw.exe":
        console_py = exe.with_name("python.exe")
        if console_py.is_file():
            return str(console_py)
    return str(exe)


def _run_tkinter_dialog_helper(
    mode: str,
    title: str,
    initial_dir: str,
    filters: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Run a Per-Monitor V2 DPI-aware tkinter native file/folder dialog in the current process."""
    _enable_windows_dpi_awareness()
    import tkinter as tk
    from tkinter import filedialog

    start_dir = resolve_initial_dir(initial_dir)
    root = tk.Tk()
    try:
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except Exception:
            pass
        root.update_idletasks()
        if mode == "file":
            tk_types, _ = _parse_filter_specs(filters)
            kwargs: dict[str, Any] = {
                "parent": root,
                "title": title or "Select File",
            }
            if start_dir:
                kwargs["initialdir"] = start_dir
            if tk_types:
                kwargs["filetypes"] = tk_types
            chosen = filedialog.askopenfilename(**kwargs)
        else:
            kwargs = {
                "parent": root,
                "title": title or "Select Folder",
                "mustexist": True,
            }
            if start_dir:
                kwargs["initialdir"] = start_dir
            chosen = filedialog.askdirectory(**kwargs)
    finally:
        try:
            root.destroy()
        except Exception:
            pass

    cleaned = str(chosen or "").strip()
    if cleaned and os.name == "nt":
        cleaned = os.path.normpath(cleaned)
    return {"path": cleaned or None, "cancelled": not bool(cleaned)}


def _spawn_helper_dialog(
    mode: str,
    initial_dir: str,
    title: str,
    filters: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Launch ``dialog_picker --helper`` in a fresh DPI-aware subprocess."""
    cmd = [
        _resolve_helper_python(),
        "-m",
        "onera_common.dialog_picker",
        "--helper",
        "--mode",
        mode,
        "--title",
        title,
        "--initial-dir",
        resolve_initial_dir(initial_dir),
    ]
    for f in filters or ():
        cmd.extend(["--filter", str(f)])

    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    proc = subprocess.run(
        cmd,
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=creationflags,
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip() or f"Dialog helper failed (code {proc.returncode})."
        raise RuntimeError(err)
    raw_out = (proc.stdout or "").strip()
    if not raw_out:
        return {"path": None, "cancelled": True}
    last_line = raw_out.splitlines()[-1].strip()
    data = json.loads(last_line)
    chosen = str(data.get("path") or "").strip() or None
    if chosen and os.name == "nt":
        chosen = os.path.normpath(chosen)
    return {"path": chosen, "cancelled": chosen is None}


def _pick_macos_native(
    mode: str,
    initial_dir: str,
    title: str,
    filters: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Open native macOS ``choose folder`` / ``choose file`` dialog via ``osascript``."""
    start_dir = resolve_initial_dir(initial_dir)
    _, exts = _parse_filter_specs(filters)

    if mode == "file":
        lines = ["on run argv"]
        if exts:
            type_list = ", ".join(f'"{e}"' for e in exts)
            if start_dir:
                lines.append(
                    f'set chosen to choose file with prompt (item 1 of argv) of type {{{type_list}}} '
                    f'default location (POSIX file (item 2 of argv))'
                )
            else:
                lines.append(f'set chosen to choose file with prompt (item 1 of argv) of type {{{type_list}}}')
        else:
            if start_dir:
                lines.append(
                    "set chosen to choose file with prompt (item 1 of argv) "
                    "default location (POSIX file (item 2 of argv))"
                )
            else:
                lines.append("set chosen to choose file with prompt (item 1 of argv)")
        lines.extend(["return POSIX path of chosen", "end run"])
    else:
        lines = ["on run argv"]
        if start_dir:
            lines.append(
                "set chosen to choose folder with prompt (item 1 of argv) "
                "default location (POSIX file (item 2 of argv))"
            )
        else:
            lines.append("set chosen to choose folder with prompt (item 1 of argv)")
        lines.extend(["return POSIX path of chosen", "end run"])

    cmd = ["osascript"]
    for ln in lines:
        cmd.extend(["-e", ln])
    cmd.append(title or ("Select File" if mode == "file" else "Select Folder"))
    if start_dir:
        cmd.append(start_dir)

    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        return {"path": None, "cancelled": True}
    chosen = (proc.stdout or "").strip()
    if not chosen:
        return {"path": None, "cancelled": True}
    if len(chosen) > 1:
        chosen = chosen.rstrip("/")
    return {"path": chosen, "cancelled": False}


def _pick_linux_native(
    mode: str,
    initial_dir: str,
    title: str,
    filters: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Open native Linux picker via ``zenity``, ``kdialog``, or tkinter fallback."""
    start_dir = resolve_initial_dir(initial_dir)
    zenity = shutil.which("zenity")
    if zenity:
        cmd = [zenity, "--file-selection", f"--title={title}"]
        if mode != "file":
            cmd.append("--directory")
        else:
            tk_types, _ = _parse_filter_specs(filters)
            for label, pat in tk_types:
                cmd.append(f"--file-filter={label} | {pat}")
        if start_dir:
            cmd.append(f"--filename={start_dir.rstrip('/')}/")
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            return {"path": None, "cancelled": True}
        chosen = (proc.stdout or "").strip()
        return {"path": chosen or None, "cancelled": not bool(chosen)}

    kdialog = shutil.which("kdialog")
    if kdialog:
        if mode == "file":
            _, exts = _parse_filter_specs(filters)
            flt = " ".join(f"*.{e}" for e in exts) if exts else "*"
            cmd = [kdialog, "--getopenfilename", start_dir or str(Path.home()), flt, "--title", title]
        else:
            cmd = [kdialog, "--getexistingdirectory", start_dir or str(Path.home()), "--title", title]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            return {"path": None, "cancelled": True}
        chosen = (proc.stdout or "").strip()
        return {"path": chosen or None, "cancelled": not bool(chosen)}

    return _spawn_helper_dialog(mode, initial_dir, title, filters=filters)


def pick_folder_native(initial_dir: str = "", title: str = "Select Folder") -> dict[str, Any]:
    """Open a native OS folder selection dialog and return ``{'path': str|None, 'cancelled': bool}``."""
    with _DIALOG_LOCK:
        if os.name == "nt":
            return _spawn_helper_dialog("folder", initial_dir, title)
        if sys.platform == "darwin":
            return _pick_macos_native("folder", initial_dir, title)
        return _pick_linux_native("folder", initial_dir, title)


def pick_file_native(
    initial_dir: str = "",
    title: str = "Select File",
    filters: Sequence[str] | None = None,
) -> dict[str, Any]:
    """Open a native OS file selection dialog and return ``{'path': str|None, 'cancelled': bool}``."""
    with _DIALOG_LOCK:
        if os.name == "nt":
            return _spawn_helper_dialog("file", initial_dir, title, filters=filters)
        if sys.platform == "darwin":
            return _pick_macos_native("file", initial_dir, title, filters=filters)
        return _pick_linux_native("file", initial_dir, title, filters=filters)


def _main(argv: list[str] | None = None) -> int:
    """Subprocess entrypoint for DPI-aware tkinter dialogs."""
    parser = argparse.ArgumentParser(description="Onera native file/folder dialog helper.")
    parser.add_argument("--helper", action="store_true", required=True)
    parser.add_argument("--mode", choices=("folder", "file"), default="folder")
    parser.add_argument("--title", default="Select Folder")
    parser.add_argument("--initial-dir", default="")
    parser.add_argument("--filter", action="append", default=[])
    args = parser.parse_args(argv)

    result = _run_tkinter_dialog_helper(
        args.mode,
        args.title,
        args.initial_dir,
        filters=args.filter,
    )
    print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
