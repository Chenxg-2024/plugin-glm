@echo off
chcp 65001 >nul
title plugin-glm setup
if "%~1"=="" goto noargs
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
exit /b %ERRORLEVEL%
:noargs
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if errorlevel 43 goto rc43
if errorlevel 8 goto rc8
if errorlevel 7 goto rc7
if errorlevel 6 goto rc6
if errorlevel 5 goto rc5
if errorlevel 2 goto rc2
if errorlevel 1 goto rc1
echo.
pause
exit /b 0
:rc43
echo.
pause
exit /b 43
:rc8
echo.
pause
exit /b 8
:rc7
echo.
pause
exit /b 7
:rc6
echo.
pause
exit /b 6
:rc5
echo.
pause
exit /b 5
:rc2
echo.
pause
exit /b 2
:rc1
echo.
pause
exit /b 1
