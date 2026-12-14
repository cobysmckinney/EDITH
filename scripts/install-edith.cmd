@echo off
rem The setup script's name before Wingman 27.1: older bundles and docs say
rem to run it. It runs install-wingman.cmd with the same arguments.
call "%~dp0install-wingman.cmd" %*
exit /b %ERRORLEVEL%
