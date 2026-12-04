@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath '%~dp0..' -Recurse -ErrorAction SilentlyContinue | Unblock-File" >nul 2>nul
setlocal
chcp 65001 >nul 2>&1
set "PYTHONUTF8=1"
title Update Onera

for %%I in ("%~dp0..") do set "ONERA_ROOT=%%~fI"
cd /d "%ONERA_ROOT%"
if errorlevel 1 (
    echo [ERROR] Could not switch to the Onera folder.
    pause
    exit /b 1
)

if exist "%USERPROFILE%\.local\bin" set "PATH=%USERPROFILE%\.local\bin;%PATH%"
if exist "%USERPROFILE%\.cargo\bin" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"

set "UV_BIN="
for /f "delims=" %%I in ('where uv 2^>nul') do (
    if not defined UV_BIN set "UV_BIN=%%I"
)
if not defined UV_BIN if exist "%USERPROFILE%\.local\bin\uv.exe" set "UV_BIN=%USERPROFILE%\.local\bin\uv.exe"
if not defined UV_BIN if exist "%USERPROFILE%\.cargo\bin\uv.exe" set "UV_BIN=%USERPROFILE%\.cargo\bin\uv.exe"

if not defined UV_BIN (
    echo First-time setup: installing uv and Python environment... this takes 1-2 minutes and only happens once.
    echo.
    powershell -NoProfile -ExecutionPolicy ByPass -Command "irm https://astral.sh/uv/install.ps1 | iex"
    if errorlevel 1 (
        echo.
        echo [ERROR] Automatic installation of uv failed.
        echo Please check your internet connection and try again, or install uv from https://docs.astral.sh/uv/
        echo.
        pause
        exit /b 1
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
        echo Please close this window and double-click Windows\Update_Onera.bat again.
        echo.
        pause
        exit /b 1
    )
)

if not exist ".venv\Scripts\python.exe" (
    echo.
    echo First-time setup: installing Python environment and Onera dependencies...
    echo This takes 1-2 minutes and only happens once.
    echo.
    "%UV_BIN%" sync
    if errorlevel 1 (
        echo.
        echo [ERROR] Failed to set up the Python environment with uv sync.
        echo.
        pause
        exit /b 1
    )
)

REM Run inside a single parenthesized block so cmd.exe keeps the tail in memory
REM even if update_onera.py overwrites Windows\Update_Onera.bat in place.
(
    "%UV_BIN%" run --no-sync python scripts\update_onera.py %* && (
        echo.
        pause
        exit /b 0
    ) || (
        echo.
        echo [ERROR] Onera update did not complete. Please read or screenshot the message above.
        echo.
        pause
        exit /b 1
    )
)
