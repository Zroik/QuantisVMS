@echo off
:: ============================================================================
:: Quantis VMS - WSL2 Virtual Disk Compaction Script
:: Must be run as Administrator (Right click -> Run as administrator)
:: ============================================================================
setlocal EnableDelayedExpansion
cd /d "%~dp0"

:: Check Administrator Privileges
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo [ERROR] This script requires Administrator privileges.
    echo Please right click this file and select "Run as administrator".
    echo.
    pause
    exit /b 1
)

echo ============================================================================
echo   Quantis VMS - WSL2 Virtual Disk Compactor
echo ============================================================================
echo.
echo WARNING: Compacting the WSL2 virtual disk requires shutting down ALL
echo active WSL2 distributions (`wsl --shutdown`) during DiskPart attachment.
echo.
set /p CONFIRM="Proceed with WSL2 shutdown and VHDX compaction? [y/N]: "
if /I not "%CONFIRM%"=="y" (
    echo Aborted. No changes made.
    pause
    exit /b 0
)

echo.
echo [1/4] Stopping WSL2 cleanly...
wsl --shutdown
timeout /t 3 /nobreak >nul

echo [2/4] Temporarily disabling sparse flag for DiskPart compatibility...
wsl --manage Ubuntu-24.04 --set-sparse false

echo [3/4] Compacting "%~dp0wsl\ext4.vhdx" via diskpart...
(
echo select vdisk file="%~dp0wsl\ext4.vhdx"
echo attach vdisk readonly
echo compact vdisk
echo detach vdisk
) | diskpart

echo.
echo [4/4] Re-enabling sparse VHD mode on compacted disk...
wsl --manage Ubuntu-24.04 --set-sparse true

echo.
echo ============================================================================
echo   Compaction Completed. Run start-vms.bat when ready to restart Quantis.
echo ============================================================================
pause
