@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-paseo-dev.ps1"
exit /b %ERRORLEVEL%
