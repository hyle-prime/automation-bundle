@echo off
setlocal
set "START_SCRIPT=%~dp0scripts\start.ps1"
if not exist "%START_SCRIPT%" (
  echo Missing launcher: "%START_SCRIPT%"
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%START_SCRIPT%"
if errorlevel 1 (
  echo.
  echo Automation Bundle could not be started.
  pause
  exit /b 1
)
exit /b 0
