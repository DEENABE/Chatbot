@echo off
setlocal EnableExtensions
title Chanakya AI - Document Intelligence Python Worker Setup

set "SD=%~dp0"
if "%SD:~-1%"=="\" set "SD=%SD:~0,-1%"
cd /d "%SD%" || exit /b 1

echo ============================================================
echo  Chanakya AI - Python Document Worker Setup (Offline-Ready)
echo  Folder: %SD%
echo ============================================================

set "PY="
where py >nul 2>&1 && (
  py -3.12 --version >nul 2>&1 && set "PY=py -3.12"
  if not defined PY py -3.11 --version >nul 2>&1 && set "PY=py -3.11"
  if not defined PY py -3.10 --version >nul 2>&1 && set "PY=py -3.10"
)
if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python310\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python310\python.exe"

if not defined PY (
  echo [X] Python 3.10-3.12 not found. Install 64-bit Python from python.org.
  exit /b 1
)

echo [1/3] Using Python: %PY%
if not exist "%SD%\.venv\Scripts\python.exe" %PY% -m venv "%SD%\.venv" || exit /b 1

echo [2/3] Installing document worker dependencies...
if exist "%SD%\wheels" (
  "%SD%\.venv\Scripts\python.exe" -m pip install --no-index --find-links "%SD%\wheels" -r "%SD%\requirements.txt" || exit /b 1
) else (
  "%SD%\.venv\Scripts\python.exe" -m pip install -r "%SD%\requirements.txt" || exit /b 1
)

echo [3/3] Verifying worker health...
"%SD%\.venv\Scripts\python.exe" "%SD%\worker.py" --health || exit /b 1

echo DONE.
exit /b 0
