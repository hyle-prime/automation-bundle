@echo off
cd /d "%~dp0"
rem Chromium rejects reserved underscore-prefixed paths inside an unpacked extension.
rem Remove only Python's disposable cache directory before starting the helper.
if exist "%~dp0__pycache__" rd /s /q "%~dp0__pycache__"
set PYTHONDONTWRITEBYTECODE=1
set PYTHONIOENCODING=utf-8
set PYTHONUTF8=1

where py >nul 2>nul
if %errorlevel%==0 (
  py -3 country_queue_helper.py
) else (
  python country_queue_helper.py
)
