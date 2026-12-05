"""Cross-platform Desktop shortcut creation for Onera Hub."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from typing import Any


def _create_windows_shortcut(repo_root: Path) -> dict[str, Any]:
    pythonw = repo_root / ".venv" / "Scripts" / "pythonw.exe"
    target = pythonw if pythonw.is_file() else Path(sys.executable)
    hub_script = repo_root / "apps" / "Onera_Hub.py"
    icon_path = repo_root / "assets" / "onera_icon.ico"

    ps_script = (
        "$ErrorActionPreference = 'Stop';"
        "$ws = New-Object -ComObject WScript.Shell;"
        "$desktop = [Environment]::GetFolderPath('Desktop');"
        "if (-not $desktop) { $desktop = $ws.SpecialFolders('Desktop') };"
        "if (-not $desktop) { throw 'Could not locate Desktop folder.' };"
        "$lnkPath = Join-Path $desktop 'Onera.lnk';"
        "$sc = $ws.CreateShortcut($lnkPath);"
        "$sc.TargetPath = $env:ONERA_SC_TARGET;"
        "$sc.Arguments = $env:ONERA_SC_ARGS;"
        "$sc.WorkingDirectory = $env:ONERA_SC_WORKDIR;"
        "$sc.Description = 'Launch Onera — Sleep EEG Suite';"
        "if ($env:ONERA_SC_ICON -and (Test-Path -LiteralPath $env:ONERA_SC_ICON)) { $sc.IconLocation = ($env:ONERA_SC_ICON + ',0') };"
        "$sc.Save();"
        "Write-Output $lnkPath;"
    )

    # Pass user paths through environment variables to avoid PowerShell quoting issues.
    env = os.environ.copy()
    env["ONERA_SC_TARGET"] = str(target)
    env["ONERA_SC_ARGS"] = f'"{hub_script}"'
    env["ONERA_SC_WORKDIR"] = str(repo_root)
    env["ONERA_SC_ICON"] = str(icon_path) if icon_path.is_file() else ""

    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            creationflags=creationflags,
            check=False,
        )
    except Exception as exc:
        return {
            "ok": False,
            "guidance": False,
            "path": None,
            "message": f"Could not create Desktop shortcut: {exc}",
        }

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip() or "PowerShell shortcut creation failed."
        return {
            "ok": False,
            "guidance": False,
            "path": None,
            "message": err,
        }

    lnk_path = (proc.stdout or "").strip() or "Desktop\\Onera.lnk"
    return {
        "ok": True,
        "guidance": False,
        "path": lnk_path,
        "message": "Created 'Onera' shortcut on your Desktop.",
    }


def _apply_macos_icon(icon_path: Path, target_path: Path) -> None:
    """Apply a custom Finder icon to a .command file or alias using JXA AppKit."""
    jxa = (
        'ObjC.import("AppKit");'
        "function run(argv) {"
        "  var img = $.NSImage.alloc.initWithContentsOfFile(argv[0]);"
        "  if (!img || img.isNil()) { return 'no_image'; }"
        "  var ok = $.NSWorkspace.sharedWorkspace.setIconForFileOptions(img, argv[1], 0);"
        "  return ok ? 'ok' : 'failed';"
        "}"
    )
    try:
        subprocess.run(
            ["osascript", "-l", "JavaScript", "-e", jxa, str(icon_path), str(target_path)],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except Exception:
        pass


def _create_macos_shortcut(repo_root: Path) -> dict[str, Any]:
    target = repo_root / "macOS" / "Onera.command"
    if not target.is_file():
        return {
            "ok": False,
            "guidance": True,
            "path": None,
            "message": "Launcher macOS/Onera.command was not found.",
        }

    try:
        mode = target.stat().st_mode
        target.chmod(mode | 0o111)
    except Exception:
        pass

    icon_path = repo_root / "assets" / "onera_icon.ico"
    if icon_path.is_file():
        _apply_macos_icon(icon_path, target)

    desktop_dir = Path.home() / "Desktop"
    if not desktop_dir.is_dir():
        return {
            "ok": False,
            "guidance": True,
            "path": None,
            "message": "Desktop folder not accessible. Drag macOS/Onera.command to your Desktop while holding Option+Command.",
        }

    link_path = desktop_dir / "Onera.command"
    try:
        if link_path.is_symlink() or link_path.exists():
            link_path.unlink()
        link_path.symlink_to(target)
        if icon_path.is_file():
            _apply_macos_icon(icon_path, link_path)
    except OSError:
        return {
            "ok": False,
            "guidance": True,
            "path": None,
            "message": "macOS blocked Desktop access. Drag macOS/Onera.command to your Desktop while holding Option+Command to make an alias.",
        }

    return {
        "ok": True,
        "guidance": False,
        "path": str(link_path),
        "message": "Created 'Onera.command' alias on your Desktop.",
    }


def _create_linux_shortcut(repo_root: Path) -> dict[str, Any]:
    desktop_dir = Path.home() / "Desktop"
    if not desktop_dir.is_dir():
        return {
            "ok": False,
            "guidance": True,
            "path": None,
            "message": f"Run '{sys.executable} {repo_root / 'apps' / 'Onera_Hub.py'}' to launch Onera.",
        }

    desktop_file = desktop_dir / "Onera.desktop"
    hub_script = repo_root / "apps" / "Onera_Hub.py"
    content = (
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=Onera\n"
        "Comment=Onera Sleep EEG Suite\n"
        f'Exec="{sys.executable}" "{hub_script}"\n'
        f"Path={repo_root}\n"
        "Terminal=false\n"
        "Categories=Science;Education;\n"
    )
    try:
        desktop_file.write_text(content, encoding="utf-8")
        desktop_file.chmod(0o755)
    except OSError as exc:
        return {
            "ok": False,
            "guidance": True,
            "path": None,
            "message": f"Could not write Desktop entry ({exc}).",
        }

    return {
        "ok": True,
        "guidance": False,
        "path": str(desktop_file),
        "message": "Created 'Onera.desktop' launcher on your Desktop.",
    }


def create_desktop_shortcut(repo_root: Path) -> dict[str, Any]:
    """Create a single clean Onera Desktop shortcut for the current OS."""
    if os.name == "nt":
        return _create_windows_shortcut(repo_root)
    if sys.platform == "darwin":
        return _create_macos_shortcut(repo_root)
    return _create_linux_shortcut(repo_root)
