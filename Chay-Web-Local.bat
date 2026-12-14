@echo off
chcp 65001 >nul
title Shopee SG Hunter - Local App
if exist "%~dp0ShopeeSGHunter.exe" (
    start "" "%~dp0ShopeeSGHunter.exe"
    exit /b 0
)

set "NODE_BIN=node"
if exist "%~dp0runtime\node.exe" set "NODE_BIN=%~dp0runtime\node.exe"

echo Dang kiem tra ban cap nhat moi tu GitHub...
"%NODE_BIN%" "%~dp0server\src\updater.js" --auto-update

powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8787/api/health' -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %ERRORLEVEL% EQU 0 (
    echo Server dang chay san! Dang mo giao dien Web Local...
    start "" "http://localhost:8787"
    exit /b 0
)

cd /d "%~dp0server"
"%NODE_BIN%" src/index.js --open
pause
