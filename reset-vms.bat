@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -STA -File "%~dp0scripts\full-factory-reset.ps1"
set "RESET_EXIT=%ERRORLEVEL%"
pause
exit /b %RESET_EXIT%

