@echo off
rem Double-click to set Wingman up for this user. For every user, run from an
rem administrator prompt: scripts\install-edith.cmd -AllUsers
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-edith.ps1" %*
echo.
pause
