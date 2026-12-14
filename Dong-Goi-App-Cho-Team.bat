@echo off
chcp 65001 >nul
title Dong Goi Shopee SG Hunter Portable (Kem San API Muse Cho Team)
echo ================================================================
echo   DONG GOI APP PORTABLE KEM SAN API MUSE CHO MAY NGUOI KHAC
echo   (File ZIP rieng tu — KHONG day Cookie/API len GitHub cong khai)
echo ================================================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build-portable-app.ps1" -IncludeTeamPreset
echo.
pause
