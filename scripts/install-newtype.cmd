@echo off
setlocal EnableExtensions
set "PSARGS="
:parse
if "%~1"=="" goto launch
if /I "%~1"=="--uninstall" (set "PSARGS=%PSARGS% -Uninstall" & shift & goto parse)
if /I "%~1"=="--desktop" (set "PSARGS=%PSARGS% -DesktopShortcut" & shift & goto parse)
if /I "%~1"=="--desktop-shortcut" (set "PSARGS=%PSARGS% -DesktopShortcut" & shift & goto parse)
if /I "%~1"=="--no-start-menu" (set "PSARGS=%PSARGS% -NoStartMenuShortcut" & shift & goto parse)
if /I "%~1"=="--purge-data" (set "PSARGS=%PSARGS% -PurgeData" & shift & goto parse)
if /I "%~1"=="--force-build" (set "PSARGS=%PSARGS% -ForceBuild" & shift & goto parse)
if /I "%~1"=="--dry-run" (set "PSARGS=%PSARGS% -DryRun" & shift & goto parse)
if /I "%~1"=="-WhatIf" (set "PSARGS=%PSARGS% -WhatIf" & shift & goto parse)
echo Unknown option: %~1 1>&2 & echo Usage: install-newtype.cmd [--desktop-shortcut] [--uninstall] [--purge-data] [--dry-run] 1>&2 & exit /b 2
:launch
powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-newtype.ps1" %PSARGS%
exit /b %ERRORLEVEL%
