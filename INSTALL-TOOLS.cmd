@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\portable\install-tools.ps1" -Install
set "result=%errorlevel%"
if not "%result%"=="0" echo Tool setup did not complete. Review the error above.
pause
exit /b %result%
