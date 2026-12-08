@echo off
setlocal
chcp 65001 >nul
title Install Automation Bundle On This Machine
set "SCRIPT=%~dp0scripts\install-on-new-machine.ps1"
if not exist "%SCRIPT%" (
  echo Missing installer: "%SCRIPT%"
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%"
if errorlevel 1 (
  echo.
  echo Installation failed. Read the error above; secrets were not displayed.
  pause
  exit /b 1
)
echo.
echo Automation Bundle is ready.
pause
exit /b 0
