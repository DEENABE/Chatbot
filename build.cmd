@echo off
setlocal
cd /d "%~dp0" || exit /b 1

call "%~dp0build-exe.cmd" %*
exit /b %errorlevel%
