@echo off
setlocal
cd /d "%~dp0"
title Quantis Stopper
echo ========================================================
echo                  QUANTIS - STOPPER
echo ========================================================
echo.
echo [1/3] Stopping host telemetry publisher (if running)...
if exist ".vms-host-publisher.pid" (
    set /p PUB_PID=<".vms-host-publisher.pid"
    if defined PUB_PID (
        tasklist /FI "PID eq %PUB_PID%" /FI "IMAGENAME eq node.exe" 2>nul | find /I "node.exe" >nul
        if not errorlevel 1 (
            taskkill /PID %PUB_PID% /F >nul 2>nul
        )
    )
    del /f /q ".vms-host-publisher.pid" >nul 2>nul
)

if exist ".vms-hotspot-relay.pid" (
    set /p RELAY_PID=<".vms-hotspot-relay.pid"
    if defined RELAY_PID (
        tasklist /FI "PID eq %RELAY_PID%" /FI "IMAGENAME eq node.exe" 2>nul | find /I "node.exe" >nul
        if not errorlevel 1 (
            taskkill /PID %RELAY_PID% /F >nul 2>nul
        )
    )
    del /f /q ".vms-hotspot-relay.pid" >nul 2>nul
)

echo [2/3] Stopping Quantis Docker Compose services gracefully...
where docker >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    docker compose down
) else (
    wsl bash -c "docker compose down"
)

echo [3/3] Shutting down WSL2...
wsl --shutdown

echo.
echo [OK] Quantis services and WSL2 stopped cleanly.
if /i "%~1"=="--no-pause" goto :eof
pause
