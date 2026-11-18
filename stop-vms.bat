@echo off
setlocal
cd /d "%~dp0"
title Quantis Stopper
echo ========================================================
echo                  QUANTIS - STOPPER
echo ========================================================
echo.
echo [1/2] Stopping host telemetry publisher (if running)...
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

echo [2/2] Stopping Quantis Docker Compose services gracefully...
where docker >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    docker compose down
) else (
    wsl bash -c "docker compose down"
)

echo.
echo [OK] Quantis services stopped cleanly (WSL2 host untouched).
pause
