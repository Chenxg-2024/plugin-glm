@echo off
chcp 65001 >nul
echo [DEPRECATED] use: start.bat -stop
call "%~dp0start.bat" -stop
pause
