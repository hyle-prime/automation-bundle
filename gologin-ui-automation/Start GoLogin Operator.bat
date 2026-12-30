@echo off
setlocal
cd /d "%~dp0"
title GoLogin Operator Launcher
set "AUTO_CREATE_SAFETY_V2=1"
set "NOI_USE_VERIFIED_COMPANION=1"

for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":38477" ^| findstr "LISTENING"') do (
  echo Operator bridge port 38477 is already in use by PID %%P.
  echo Stop the existing Operator before starting this source build.
  pause
  exit /b 2
)

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found.
  echo Install Node.js 20 or newer, then run this file again.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 goto :error
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo Installing Electron runtime...
  call node node_modules\electron\install.js
  if errorlevel 1 goto :error
)

if not exist "python\.venv\Scripts\python.exe" (
  echo Creating the isolated ChatGPT registration Python environment...
  where py >nul 2>&1
  if not errorlevel 1 (
    py -3 -m venv "python\.venv"
  ) else (
    where python >nul 2>&1
    if errorlevel 1 (
      echo Python 3 was not found.
      echo Install Python 3.11 or newer, then run this file again.
      pause
      exit /b 1
    )
    python -m venv "python\.venv"
  )
  if errorlevel 1 goto :error
)

"python\.venv\Scripts\python.exe" -c "import importlib.metadata as m; raise SystemExit(0 if m.version('playwright') == '1.60.0' else 1)" >nul 2>&1
if errorlevel 1 (
  echo Installing the ChatGPT registration worker dependencies...
  "python\.venv\Scripts\python.exe" -m pip install -r "python\requirements-registration.txt"
  if errorlevel 1 goto :error
)

echo Starting GoLogin Operator...
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\install-chatgpt-native-host.ps1" -AutoCreateNoiCompanion
if errorlevel 1 goto :error
call npm run ui:dev
if errorlevel 1 goto :error
exit /b 0

:error
echo.
echo GoLogin Operator could not be started.
echo Review the error above, then press any key to close.
pause >nul
exit /b 1
