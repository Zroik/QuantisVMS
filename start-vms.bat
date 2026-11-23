@echo off
setlocal
cd /d "%~dp0"
title Quantis Starter
set "BUILD_FLAG="
if /I "%~1"=="--build" set "BUILD_FLAG=--build"
echo ========================================================
echo                  QUANTIS - STARTER
echo ========================================================
echo.
echo [1/3] Starting host telemetry and ONVIF publisher (singleton)...

set SPAWN_PUB=1
if exist ".vms-host-publisher.pid" (
    set /p PUB_PID=<".vms-host-publisher.pid"
    if defined PUB_PID (
        tasklist /FI "PID eq %PUB_PID%" /FI "IMAGENAME eq node.exe" 2>nul | find /I "node.exe" >nul
        if not errorlevel 1 (
            set SPAWN_PUB=0
            echo Host publisher already active under PID %PUB_PID%.
        )
    )
)

if "%SPAWN_PUB%"=="1" (
    where node >nul 2>nul
    if %ERRORLEVEL% EQU 0 (
        start /b "" node scripts\host-ram-publisher.mjs >nul 2>&1
    )
)

echo [2/3] Ensuring SHA-256 verified YOLOv8n weights in data\models...
where node >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    if not exist "data\models\yolov8n.pt" (
        node scripts\fetch-yolo-model.mjs
    )
)

echo [3/3] Starting Quantis Docker Compose services...
where docker >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    docker compose up -d %BUILD_FLAG%
) else (
    wsl bash -c "docker compose up -d %BUILD_FLAG%"
)

echo.
echo ========================================================
echo [OK] Quantis services started.
echo Web Dashboard: http://localhost:8080
echo ========================================================
echo.
pause
