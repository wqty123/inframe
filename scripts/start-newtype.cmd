@echo off
setlocal EnableExtensions
set "ACTION=start"
set "PSARGS="
:parse
if "%~1"=="" goto launch
if /I "%~1"=="--status" (set "ACTION=status" & shift & goto parse)
if /I "%~1"=="--stop" (set "ACTION=stop" & shift & goto parse)
if /I "%~1"=="--open-settings" (set "ACTION=open-settings" & shift & goto parse)
if /I "%~1"=="--start" (set "ACTION=start" & shift & goto parse)
if /I "%~1"=="--dry-run" (set "PSARGS=%PSARGS% -DryRun" & shift & goto parse)
if /I "%~1"=="-WhatIf" (set "PSARGS=%PSARGS% -WhatIf" & shift & goto parse)
if /I "%~1"=="--what-if" (set "PSARGS=%PSARGS% -WhatIf" & shift & goto parse)
echo Unknown option: %~1 1>&2 & echo Usage: start-newtype.cmd [--start ^| --status ^| --stop ^| --open-settings] [--dry-run] 1>&2 & exit /b 2
:launch
powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0start-newtype.ps1" -Action %ACTION% %PSARGS%
exit /b %ERRORLEVEL%
