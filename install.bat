@echo off
chcp 65001 >nul
title plugin-glm setup
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if "%ERRORLEVEL%"=="2" exit /b 2
echo.
pause
