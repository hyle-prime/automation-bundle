@echo off
setlocal
set "BUNDLE_LAUNCHER=%~dp0..\start.bat"
if not exist "%BUNDLE_LAUNCHER%" (
  echo Portable bundle launcher was not found: "%BUNDLE_LAUNCHER%"
  pause
  exit /b 1
)
call "%BUNDLE_LAUNCHER%"
exit /b %errorlevel%
