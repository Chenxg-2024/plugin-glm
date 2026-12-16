@echo off
chcp 65001 >nul
echo [DEPRECATED] use: start.bat -mcp
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Mcp -ClientEntry
exit /b %ERRORLEVEL%
