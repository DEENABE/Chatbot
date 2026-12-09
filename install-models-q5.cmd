@echo off
setlocal EnableExtensions
title Chanakya AI - replace models with Q5_K_M
rem One window: pulls the Q5_K_M build of each model in backend\.env, gives it a short local name,
rem and (if you choose) removes the old Q4 model ONLY after its Q5 replacement installed successfully.
rem nomic-embed-text is intentionally NOT touched (already F16; changing it needs a full re-index).
rem Usage:  install-models-q5.cmd           (asks whether to remove old models)
rem         install-models-q5.cmd --remove  (removes old models without asking)
rem         install-models-q5.cmd --keep    (keeps old models)

where ollama >nul 2>nul || (echo [X] Ollama not found in PATH. & pause & exit /b 1)
ollama --version
echo.

set "REMOVE_OLD="
if /i "%~1"=="--remove" set "REMOVE_OLD=1"
if /i "%~1"=="--keep" goto :start
if /i not "%~1"=="--remove" (
  choice /c YN /m "Remove the old Q4 models after each Q5 model installs"
  if not errorlevel 2 set "REMOVE_OLD=1"
)

:start
set "FAILED="
echo.
rem      source (Ollama library or Hugging Face GGUF)                  local name                 old model to remove
call :get qwen2.5-coder:14b-instruct-q5_K_M                            ""                         qwen2.5-coder:14b
call :get hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M                             qwen3:14b-q5_K_M           qwen3:14b
call :get hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M     deepseek-r1:14b-q5_K_M     deepseek-r1:14b
call :get hf.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF:Q5_K_M    phi4-mini:3.8b-q5_K_M      phi4-mini:latest
call :get hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M                  qwen3.5:9b-q5_K_M          qwen3.5:9b

echo.
echo ===================== Models now installed =====================
ollama list
echo.
if defined FAILED (
  echo [!] Failed ^(old model kept^):%FAILED%
  echo     qwen3.5 Hugging Face GGUFs need a recent Ollama ^(0.30+^). If it failed, keep qwen3.5:9b ^(Q4_K_M^).
) else (
  echo [OK] All Q5 models installed.
)
echo Next: update the model names in backend\.env and restart the app.
if /i not "%~2"=="--no-pause" pause
exit /b 0

:get
echo -----------------------------------------------------------------
echo Pulling %~1
ollama pull %~1
if errorlevel 1 (
  echo [!] Failed: %~1
  set "FAILED=%FAILED% %~1"
  exit /b 0
)
set "NEWNAME=%~1"
if not "%~2"=="" (
  ollama cp %~1 %~2
  if errorlevel 1 (
    echo [!] Could not save %~1 as %~2 - old model kept.
    set "FAILED=%FAILED% %~2"
    exit /b 0
  )
  rem The short name shares the same files; drop the long hf.co name so 'ollama list' stays clean.
  ollama rm %~1 >nul
  set "NEWNAME=%~2"
)
rem Quick load test before deleting anything.
echo Testing %NEWNAME% ...
ollama run %NEWNAME% "Reply with only: OK" --keepalive 0s >nul 2>&1
if errorlevel 1 (
  echo [!] %NEWNAME% downloaded but failed to load - old model kept.
  set "FAILED=%FAILED% %NEWNAME%"
  exit /b 0
)
echo [OK] %NEWNAME% works.
if defined REMOVE_OLD if not "%~3"=="" (
  ollama rm %~3 >nul 2>&1 && echo [OK] Removed old %~3
)
exit /b 0
