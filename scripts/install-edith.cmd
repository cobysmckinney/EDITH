@echo off
rem Sets Wingman up for every user of this computer: run it from an
rem administrator prompt. For yourself only, without one:
rem scripts\install-edith.cmd -PerUser
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-edith.ps1" %*
echo.
pause
