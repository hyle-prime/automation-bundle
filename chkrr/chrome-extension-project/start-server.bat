@echo off
title Chkr Extension - Local Server
color 0A
cd /d "%~dp0"

echo ============================================
echo   Chkr Extension - Local Server
echo   http://127.0.0.1:3000
echo   Giu cua so nay mo trong khi dung extension
echo ============================================
echo.

:: Kiem tra Node.js co san khong
where node >nul 2>&1
if errorlevel 1 (
    color 0C
    echo [LOI] Khong tim thay Node.js!
    echo Tai Node.js tai: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

:: Kiem tra server.js ton tai khong
if not exist "%~dp0server.js" (
    color 0C
    echo [LOI] Khong tim thay server.js trong thu muc:
    echo %~dp0
    echo.
    pause
    exit /b 1
)

echo [OK] Node.js: 
node --version
echo [OK] Thu muc: %~dp0
echo.
echo [DANG CHAY] Khoi dong server...
echo.

node server.js

:: Neu server bi tat dot xuat
echo.
color 0C
echo [DA DUNG] Server da thoat.
pause
