@echo off
chcp 65001 >nul
title plugin-glm

if /i "%~1"=="-visible" goto argVisible
if /i "%~1"=="-hidden" goto argHidden
if /i "%~1"=="-stop" goto argStop
if /i "%~1"=="-status" goto argStatus
if /i "%~1"=="-install" goto argInstall
if /i "%~1"=="-mcp" goto argMcp
if /i "%~1"=="-mcp-bg" goto argMcpBg
if /i "%~1"=="-heal" goto argHeal
if /i "%~1"=="-ps" goto argPs
if /i "%~1"=="-version" goto argVersion
if /i "%~1"=="-profile" goto argProfile
if /i "%~1"=="-menu" goto menu
if /i "%~1"=="-help" goto argHelp
if /i "%~1"=="--help" goto argHelp
goto menu

:menu
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -GuardCheck -RequestMode menu
if "%ERRORLEVEL%"=="10" goto guardExit
cls
echo ==========================================
echo  plugin-glm
echo ==========================================
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -StatusLine
echo.
echo  [1] Start visible  (show status, sign in)
echo  [2] Start hidden   (AI silent)
echo  [3] Stop           (close plugin Chrome + MCP)
echo  [4] Status         (page / login / model)
echo  [5] Install or repair
echo  [0] Exit
echo.
echo  More commands (with arguments):
echo    -mcp  -mcp-bg  -heal  -ps  -version  -profile  -help
echo    -visible -takeover   take over a hidden/other MCP host
echo.
choice /c 123450 /n /m "Select [1-5,0]: "
if errorlevel 6 goto end
if errorlevel 5 goto menuInstall
if errorlevel 4 goto menuStatus
if errorlevel 3 goto menuStop
if errorlevel 2 goto menuHidden
if errorlevel 1 goto menuVisible
goto menu

:menuVisible
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -GuardCheck -RequestMode visible
if "%ERRORLEVEL%"=="10" goto menu
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Mode visible -MenuMode
if "%ERRORLEVEL%"=="10" goto menu
if errorlevel 1 (
  echo.
  echo [ERROR] start failed. Read the messages above.
  pause
)
goto end

:menuHidden
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -GuardCheck -RequestMode hidden
if "%ERRORLEVEL%"=="10" goto menu
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -PromptTakeover -RequestMode hidden
if "%ERRORLEVEL%"=="20" goto menuHiddenLaunch
if "%ERRORLEVEL%"=="0" goto menu
echo.
echo [ERROR] takeover failed. See output\start.log
pause
goto menu
:menuHiddenLaunch
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%~dp0start.ps1','-Mode','hidden','-Takeover'"
echo [OK] hidden host requested. Log: output\start.log
timeout /t 2 >nul
goto menu

:menuStop
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop.ps1"
pause
goto menu

:menuStatus
echo.
node "%~dp0smoke.mjs" --status
if errorlevel 1 (
  echo.
  echo [WARN] status failed. Choose [1] to start visible and sign in first.
)
pause
goto menu

:menuInstall
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\install.ps1"
pause
goto menu

:argVisible
echo.
if /i "%~2"=="-takeover" goto argVisibleTakeover
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -GuardCheck -RequestMode visible
if "%ERRORLEVEL%"=="10" goto guardExit
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Mode visible
if errorlevel 1 (
  echo.
  echo [ERROR] start failed. Read the messages above.
  pause
)
goto end

:argVisibleTakeover
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Mode visible -Takeover
if errorlevel 1 (
  echo.
  echo [ERROR] start failed. Read the messages above.
  pause
)
goto end

:argHidden
echo.
if /i "%~2"=="-takeover" goto argHiddenTakeover
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -GuardCheck -RequestMode hidden
if "%ERRORLEVEL%"=="10" goto guardExit
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -PromptTakeover -RequestMode hidden
if "%ERRORLEVEL%"=="20" goto argHiddenLaunch
if "%ERRORLEVEL%"=="0" goto end
echo.
echo [ERROR] takeover failed. See output\start.log
pause
exit /b 7
:argHiddenLaunch
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%~dp0start.ps1','-Mode','hidden','-Takeover'"
goto end

:argHiddenTakeover
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%~dp0start.ps1','-Mode','hidden','-Takeover'"
goto end

:argStop
if /i "%~2"=="-KeepChrome" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop.ps1" -KeepChrome
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop.ps1"
)
goto end

:argStatus
node "%~dp0smoke.mjs" --status
if errorlevel 1 (
  echo.
  echo [WARN] status failed. Start visible and sign in first.
  pause
)
goto end

:argInstall
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\install.ps1"
goto end

:argMcp
if /i "%~2"=="-takeover" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Mcp -Takeover
  goto end
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -GuardCheck -RequestMode mcp
if "%ERRORLEVEL%"=="10" goto guardExit
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Mcp
goto end

:argMcpBg
if /i "%~2"=="-takeover" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -McpBg -Takeover
  goto end
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -GuardCheck -RequestMode mcp-bg
if "%ERRORLEVEL%"=="10" goto guardExit
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -McpBg
goto end

:argProfile
echo.
if /i "%~2"=="status" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -ProfileStatus
  goto end
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -GuardCheck -RequestMode profile
if "%ERRORLEVEL%"=="10" goto guardExit
if "%~2"=="" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -ProfileMenu
  goto end
)
if /i "%~2"=="default" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -ProfileDefault
  goto end
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -ProfileSet "%~2"
goto end

:argHeal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Heal
goto end

:argPs
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Ps
goto end

:argVersion
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Version
goto end

:argHelp
echo.
echo plugin-glm
echo.
echo Menu (no arguments):
echo   1 Start visible     2 Start hidden      3 Stop
echo   4 Status            5 Install/repair    0 Exit
echo.
echo Commands:
echo   start.bat -visible    visible start (status page)
echo   start.bat -hidden     hidden start (AI)
echo   start.bat -stop       stop MCP service + Chrome
echo   start.bat -status     page/login/model status
echo   start.bat -mcp        start MCP service bound to this window (127.0.0.1:9030/mcp)
echo   start.bat -mcp-bg     start MCP service in background (no window binding)
echo   start.bat -visible -takeover   stop the current MCP host, make this window own it
echo   start.bat -mcp -takeover       same, MCP-only foreground window
echo   start.bat -mcp-bg -takeover    replace owner, keep background mode
echo   start.bat -heal       Chrome health/self-heal check
echo   start.bat -ps         MCP service, agents, tabs
echo   start.bat -version    version, ports, profile source
echo   start.bat -profile    choose or remember Chrome profile
echo                         -profile "<dir>"  set and remember path (persistent)
echo                         -profile default  restore default (C user dir)
echo                         -profile status   show resolved profile
echo                         temp override: start.ps1 -ProfileOverride "<dir>"
echo   start.bat -install    guided installer
echo   start.bat -menu       interactive menu
echo.
echo   Duplicate launch is blocked; no arguments opens the menu even when
echo   background mcp-bg is running; choosing 1/2 takes it over.
echo   Manual -mcp/-visible/-hidden also takes over background mcp-bg.
echo   Use -takeover to replace an existing host.
echo   When a plugin-glm instance is already running, start shows a 10-second
echo   prompt: [1] takeover (stop old instance, start current mode) /
echo   [0] keep existing (default, no prompt wait). Non-interactive or
echo   -NoPrompt keeps the existing instance (exit 0).
echo.
pause
goto end

:guardExit
timeout /t 2 /nobreak >nul 2>nul
exit /b 0

:end
exit /b %ERRORLEVEL%
