@echo off
chcp 65001 >nul
title plugin-glm setup
rem 0.11.6-fixed-r1: install.ps1 prints conclusion-first result, handles "Press any key"
rem pause itself (-NoPause / -NonInteractive skip it) and returns 0/2/5/6/7/8/43/44.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
exit /b %ERRORLEVEL%
