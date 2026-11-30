@echo off
setlocal
title Chanakya AI - rebuild installer
cd /d "%~dp0" || exit /b 1
if not exist ".tmp" mkdir ".tmp"
set "LOG=%~dp0.tmp\rebuild-log.txt"
set "BUILDLOG=%~dp0.tmp\rebuild-build-log.txt"
echo [%date% %time%] rebuild started > "%LOG%"

if exist "%~dp0node_modules\electron-builder\cli.js" goto :build
echo.
echo [1/2] Updating electron-builder to 26.x (needs internet, one time)...
call npm install -D electron-builder@^26.15.3 -w frontend >> "%LOG%" 2>&1
if errorlevel 1 (
  echo [X] npm install failed. Details: .tmp\rebuild-log.txt
  echo [X] npm install failed >> "%LOG%"
  pause
  exit /b 1
)

:build
echo.
echo [2/2] Building the installer. This takes 10-15 minutes.
echo       Full output is written to .tmp\rebuild-build-log.txt
set "CHANAKYA_NO_PAUSE=1"
call "%~dp0build-exe.cmd" > "%BUILDLOG%" 2>&1
set "RESULT=%errorlevel%"
echo [%date% %time%] rebuild finished exit=%RESULT% >> "%LOG%"
echo.
echo ---------------- last lines of the build ----------------
powershell -NoProfile -Command "Get-Content -LiteralPath $env:BUILDLOG -Tail 25"
echo ---------------------------------------------------------
if "%RESULT%"=="0" (echo BUILD OK) else (echo [X] Build failed - see .tmp\rebuild-build-log.txt)
pause
exit /b %RESULT%
