@echo off
setlocal
chcp 65001 >nul
title Link Pay V5 - Dong cua so nay de dung
cd /d "%~dp0"

if not defined LINKPAY_PYTHON if exist "%USERPROFILE%\miniconda3\python.exe" set "LINKPAY_PYTHON=%USERPROFILE%\miniconda3\python.exe"
if not defined LINKPAY_PYTHON for /f "delims=" %%P in ('where python 2^>nul') do if not defined LINKPAY_PYTHON set "LINKPAY_PYTHON=%%P"
if not defined LINKPAY_PYTHON (
  echo Không tìm thấy Python. Cần Python 3.11 trở lên.
  pause
  exit /b 1
)

echo Link Pay V5
echo Giữ cửa sổ này mở để ứng dụng chạy và tự học.
echo Đóng cửa sổ này để dừng. Đóng tab trình duyệt sẽ không dừng bộ xử lý.
echo.

if "%LINKPAY_NO_BROWSER%"=="1" (
  "%LINKPAY_PYTHON%" "%~dp0pay_server.py" --restart %*
) else (
  "%LINKPAY_PYTHON%" "%~dp0pay_server.py" --restart --open-browser %*
)
set "LINKPAY_EXIT=%ERRORLEVEL%"
if not "%LINKPAY_EXIT%"=="0" (
  echo.
  echo Chưa chạy được ứng dụng. Xem thông báo lỗi phía trên.
  pause
)
exit /b %LINKPAY_EXIT%
