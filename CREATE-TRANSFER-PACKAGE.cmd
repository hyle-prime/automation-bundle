@echo off
setlocal
chcp 65001 >nul
title Create Automation Bundle Transfer Package
set "SCRIPT=%~dp0scripts\create-transfer-package.ps1"
if not exist "%SCRIPT%" (
  echo Missing transfer script: "%SCRIPT%"
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%"
if errorlevel 1 (
  echo.
  echo Transfer package creation failed. No source folder was changed.
  pause
  exit /b 1
)
echo.
echo Transfer package is ready.
pause
exit /b 0
