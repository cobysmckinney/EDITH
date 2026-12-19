@echo off
rem Sets Orion up for every user of this computer: run it from an
rem administrator prompt. For yourself only, without one:
rem scripts\install-orion.cmd -PerUser
setlocal
rem PowerShell 7 where its installer puts it, else Windows PowerShell 5.1
rem (src\windows-system.js elevatedPowerShellHost does the same). By full
rem path: cmd.exe looks for a bare name in the current folder first. This
rem runs as an administrator, so Program Files is read where Windows records
rem it (HKLM, 64-bit view), never from %ProgramFiles% or %ProgramW6432%,
rem which the user can set (#981).
set "ORION_PROGRAM_FILES="
for /f "tokens=2,*" %%A in ('""%SystemRoot%\System32\reg.exe" query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion" /v ProgramFilesDir /reg:64"') do if /i "%%A"=="REG_SZ" set "ORION_PROGRAM_FILES=%%B"
if not defined ORION_PROGRAM_FILES (
  echo Could not read the Program Files folder from the registry; Orion was not installed.
  echo.
  pause
  exit /b 1
)
set "ORION_POWERSHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if exist "%ORION_PROGRAM_FILES%\PowerShell\7\pwsh.exe" set "ORION_POWERSHELL=%ORION_PROGRAM_FILES%\PowerShell\7\pwsh.exe"
"%ORION_POWERSHELL%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-orion.ps1" %*
set "ORION_RESULT=%ERRORLEVEL%"
echo.
pause
exit /b %ORION_RESULT%
