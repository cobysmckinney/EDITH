@echo off
rem Sets Wingman up for every user of this computer: run it from an
rem administrator prompt. For yourself only, without one:
rem scripts\install-wingman.cmd -PerUser
setlocal
rem PowerShell 7 where its installer puts it, else Windows PowerShell 5.1
rem (src\windows-system.js does the same). By full path: cmd.exe looks for a
rem bare name in the current folder first.
set "WINGMAN_PROGRAM_FILES=%ProgramFiles%"
if defined ProgramW6432 set "WINGMAN_PROGRAM_FILES=%ProgramW6432%"
set "WINGMAN_POWERSHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if exist "%WINGMAN_PROGRAM_FILES%\PowerShell\7\pwsh.exe" set "WINGMAN_POWERSHELL=%WINGMAN_PROGRAM_FILES%\PowerShell\7\pwsh.exe"
"%WINGMAN_POWERSHELL%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-wingman.ps1" %*
echo.
pause
