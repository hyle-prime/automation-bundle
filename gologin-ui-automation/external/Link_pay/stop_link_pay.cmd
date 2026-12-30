@echo off
setlocal
cd /d "%~dp0"
set "LINKPAY_PYTHON="
if exist "%USERPROFILE%\miniconda3\python.exe" set "LINKPAY_PYTHON=%USERPROFILE%\miniconda3\python.exe"
if not defined LINKPAY_PYTHON for /f "delims=" %%P in ('where python 2^>nul') do if not defined LINKPAY_PYTHON set "LINKPAY_PYTHON=%%P"
if not defined LINKPAY_PYTHON (
  echo Khong tim thay Python.
  pause
  exit /b 1
)
"%LINKPAY_PYTHON%" "%~dp0pay_server.py" --stop
if errorlevel 1 pause
