@echo off
setlocal
pushd "%~dp0"
if errorlevel 1 exit /b 1
title Bo sung kho Thai - 1500 bo moi tinh
echo Bo sung phan thieu de moi tinh con du 1500 bo.
echo Vui long cho den khi hien HOAN TAT.
echo.
python -X utf8 -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_python
py -3 -X utf8 -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>&1
if not errorlevel 1 goto run_py
echo LOI: Can Python 3.10 tro len. Hay kiem tra cai dat Python.
set "REFILL_EXIT=1"
goto finish
:run_python
python -u -X utf8 "%~dp0refill_thai_addresses.py" --database "%~dp0thai_addresses.sqlite3" --target 1500
set "REFILL_EXIT=%ERRORLEVEL%"
goto finish
:run_py
py -3 -u -X utf8 "%~dp0refill_thai_addresses.py" --database "%~dp0thai_addresses.sqlite3" --target 1500
set "REFILL_EXIT=%ERRORLEVEL%"
:finish
echo.
if not "%REFILL_EXIT%"=="0" echo Chua hoan tat. Xem thong bao loi ben tren va chay lai de tiep tuc.
popd
if /i not "%~1"=="--no-pause" pause
exit /b %REFILL_EXIT%
