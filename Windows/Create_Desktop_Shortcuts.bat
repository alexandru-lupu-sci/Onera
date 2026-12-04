@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath '%~dp0..' -Recurse -ErrorAction SilentlyContinue | Unblock-File" >nul 2>nul
setlocal
chcp 65001 >nul 2>&1
title Create Onera Desktop Shortcuts

set "WIN_DIR=%~dp0"
if "%WIN_DIR:~-1%"=="\" set "WIN_DIR=%WIN_DIR:~0,-1%"
for %%I in ("%~dp0..") do set "ONERA_ROOT=%%~fI"

echo Creating Desktop shortcuts for Onera...
echo Folder: %ONERA_ROOT%
echo.

powershell -NoProfile -ExecutionPolicy ByPass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$winDir = $env:WIN_DIR;" ^
  "$rootDir = $env:ONERA_ROOT;" ^
  "$iconPath = Join-Path $rootDir 'assets\onera_icon.ico';" ^
  "$hasIcon = Test-Path -LiteralPath $iconPath;" ^
  "$ws = New-Object -ComObject WScript.Shell;" ^
  "$desktop = [Environment]::GetFolderPath('Desktop');" ^
  "if (-not $desktop) { $desktop = $ws.SpecialFolders('Desktop') };" ^
  "$items = @(" ^
  "  @{ Name = 'Onera SleepScorer'; Target = 'Start_SleepScorer.bat'; Desc = 'Launch Onera SleepScorer' }," ^
  "  @{ Name = 'Onera PreAwakening'; Target = 'Start_PreAwakening.bat'; Desc = 'Launch Onera Pre-Awakening Dashboard' }," ^
  "  @{ Name = 'Onera Demo Data'; Target = 'Generate_Demo_Data.bat'; Desc = 'Generate synthetic Onera demo EEG data' }," ^
  "  @{ Name = 'Update Onera'; Target = 'Update_Onera.bat'; Desc = 'Update Onera to the latest release' }" ^
  ");" ^
  "foreach ($item in $items) {" ^
  "  $targetPath = Join-Path $winDir $item.Target;" ^
  "  if (-not (Test-Path -LiteralPath $targetPath)) { throw ('Missing launcher: ' + $targetPath) };" ^
  "  $lnkPath = Join-Path $desktop ($item.Name + '.lnk');" ^
  "  $sc = $ws.CreateShortcut($lnkPath);" ^
  "  $sc.TargetPath = $targetPath;" ^
  "  $sc.WorkingDirectory = $rootDir;" ^
  "  $sc.Description = $item.Desc;" ^
  "  if ($hasIcon) { $sc.IconLocation = ($iconPath + ',0') };" ^
  "  $sc.Save();" ^
  "  Write-Host ('  [OK] ' + $lnkPath);" ^
  "}"

if errorlevel 1 (
    echo.
    echo [ERROR] Could not create Desktop shortcuts.
    echo Please read or screenshot the message above.
    echo.
    pause
    exit /b 1
)

echo.
echo Done! You can now launch, generate demo data, or update Onera directly from your Desktop.
echo.
pause
exit /b 0
