@echo off
setlocal
chcp 65001 >nul 2>&1
set "PYTHONUTF8=1"
title Onera Hub

for %%I in ("%~dp0..") do set "ONERA_ROOT=%%~fI"
cd /d "%ONERA_ROOT%"
if errorlevel 1 (
    echo [ERROR] Could not switch to the Onera folder.
    goto :fail
)

:: Clear Windows Zone.Identifier Mark-of-the-Web on downloaded ZIP extracts so scripts/binaries aren't blocked.
powershell -NoProfile -ExecutionPolicy Bypass -Command "if ((Get-Item -LiteralPath ($env:ONERA_ROOT + '\Windows\Onera.bat') -Stream Zone.Identifier -ErrorAction SilentlyContinue) -or (Get-Item -LiteralPath ($env:ONERA_ROOT + '\apps\Onera_Hub.py') -Stream Zone.Identifier -ErrorAction SilentlyContinue) -or (Get-Item -LiteralPath ($env:ONERA_ROOT + '\pyproject.toml') -Stream Zone.Identifier -ErrorAction SilentlyContinue)) { Get-ChildItem -LiteralPath $env:ONERA_ROOT -ErrorAction SilentlyContinue | Where-Object { $_.Name -notin '.venv','.git','.onera_sessions','.onera_backups','Downloads' } | ForEach-Object { if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -File -ErrorAction SilentlyContinue } else { $_ } } | Unblock-File }" >nul 2>nul

if exist "%ONERA_ROOT%\.venv\Scripts\pythonw.exe" (
    start "" /D "%ONERA_ROOT%" /B "%ONERA_ROOT%\.venv\Scripts\pythonw.exe" "%ONERA_ROOT%\apps\Onera_Hub.py" %*
    exit /b 0
)

echo ============================================================
echo   Welcome to Onera!
echo ============================================================
echo First-time setup is preparing your environment (this takes
echo 1-2 minutes and only happens once).
echo.

if exist "%USERPROFILE%\.local\bin" set "PATH=%USERPROFILE%\.local\bin;%PATH%"
if exist "%USERPROFILE%\.cargo\bin" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"

set "UV_BIN="
for /f "delims=" %%I in ('where uv 2^>nul') do (
    if not defined UV_BIN set "UV_BIN=%%I"
)
if not defined UV_BIN if exist "%USERPROFILE%\.local\bin\uv.exe" set "UV_BIN=%USERPROFILE%\.local\bin\uv.exe"
if not defined UV_BIN if exist "%USERPROFILE%\.cargo\bin\uv.exe" set "UV_BIN=%USERPROFILE%\.cargo\bin\uv.exe"

if not defined UV_BIN (
    echo [1/2] Installing uv package manager...
    powershell -NoProfile -ExecutionPolicy ByPass -Command "irm https://astral.sh/uv/install.ps1 | iex"
    if errorlevel 1 (
        echo.
        echo [ERROR] Automatic installation of uv failed.
        echo Please check your internet connection and try again, or install uv from https://docs.astral.sh/uv/
        goto :fail
    )
    if exist "%USERPROFILE%\.local\bin" set "PATH=%USERPROFILE%\.local\bin;%PATH%"
    if exist "%USERPROFILE%\.cargo\bin" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
    if exist "%USERPROFILE%\.local\bin\uv.exe" set "UV_BIN=%USERPROFILE%\.local\bin\uv.exe"
    if not defined UV_BIN if exist "%USERPROFILE%\.cargo\bin\uv.exe" set "UV_BIN=%USERPROFILE%\.cargo\bin\uv.exe"
    if not defined UV_BIN (
        for /f "delims=" %%I in ('where uv 2^>nul') do (
            if not defined UV_BIN set "UV_BIN=%%I"
        )
    )
    if not defined UV_BIN (
        echo.
        echo [ERROR] uv was installed, but uv.exe could not be found yet.
        echo Please close this window and double-click Windows\Onera.bat again.
        goto :fail
    )
) else (
    echo [1/2] uv package manager found.
)

echo.
echo [2/2] Downloading Python ^& scientific libraries...
"%UV_BIN%" sync
if errorlevel 1 (
    echo.
    echo [ERROR] Failed to set up the Python environment with uv sync.
    goto :fail
)

if not exist "%ONERA_ROOT%\.venv\Scripts\pythonw.exe" (
    echo.
    echo [ERROR] Python environment setup finished, but pythonw.exe was not found in .venv.
    goto :fail
)

echo.
echo Setup complete! Opening Onera...
start "" /D "%ONERA_ROOT%" /B "%ONERA_ROOT%\.venv\Scripts\pythonw.exe" "%ONERA_ROOT%\apps\Onera_Hub.py" %*
timeout /t 2 /nobreak >nul
exit /b 0

:fail
echo.
echo Please read or screenshot the message above if you need help.
pause
exit /b 1
