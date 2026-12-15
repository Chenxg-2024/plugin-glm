@echo off
chcp 65001 >nul
echo [DEPRECATED] use: start.bat -mcp
call "%~dp0start.bat" -mcp
pause
