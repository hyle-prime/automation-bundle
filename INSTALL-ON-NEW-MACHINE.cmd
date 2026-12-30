@echo off
rem Current entry point never imports the historical v17.1 transfer state.
call "%~dp0INSTALL-TOOLS.cmd" %*
exit /b %errorlevel%
