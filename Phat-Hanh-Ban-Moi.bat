@echo off
chcp 65001 >nul
title Phat Hanh Ban Cap Nhat Moi Len GitHub
echo ================================================================
echo   PHAT HANH BAN MOI LEN GITHUB (AUTO-UPDATE CHO TOAN BO APP)
echo ================================================================
echo.
set /p NOTES="Nhap ghi chu ban cap nhat (hoac Enter de bo qua): "
echo.
node "%~dp0scripts\publish-release.mjs" %NOTES%
echo.
pause
