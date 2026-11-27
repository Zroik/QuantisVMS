@echo off
setlocal
cd /d "%~dp0"
if exist ".quantis-reset-in-progress" (
    echo [ERROR] A full factory reset is pending. Finish or recover it before starting Quantis.
    exit /b 1
)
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

echo [2/3] Ensuring SHA-256 verified YOLO26n weights in data\models...
where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Node.js is required to verify YOLO26n weights before startup.
    exit /b 1
)
node scripts\fetch-yolo-model.mjs
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Failed to verify or provision YOLO26n weights. Aborting startup.
    exit /b 1
)

echo [3/3] Starting Quantis Docker Compose services...
where docker >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    docker compose up -d %BUILD_FLAG%
) else (
    wsl bash -c "docker compose up -d %BUILD_FLAG%"
)

echo.
echo [4/4] Starting hotspot TCP relay (172.27.224.1:8080 -^> 192.168.137.45:8080)...
set SPAWN_RELAY=1
if exist ".vms-hotspot-relay.pid" (
    set /p RELAY_PID=<".vms-hotspot-relay.pid"
    if defined RELAY_PID (
        tasklist /FI "PID eq %RELAY_PID%" /FI "IMAGENAME eq node.exe" 2>nul | find /I "node.exe" >nul
        if not errorlevel 1 (
            set SPAWN_RELAY=0
            echo Hotspot TCP relay already active under PID %RELAY_PID%.
        )
    )
)
if "%SPAWN_RELAY%"=="1" (
    where node >nul 2>nul
    if %ERRORLEVEL% EQU 0 (
        powershell -NoProfile -Command "Start-Process -FilePath 'node' -ArgumentList 'scripts\hotspot-tcp-relay.mjs' -WorkingDirectory '%~dp0' -WindowStyle Hidden"
    )
)

echo.
echo ========================================================
echo [OK] Quantis services started.
echo Web Dashboard: http://localhost:8080
echo ========================================================
echo.
pause
