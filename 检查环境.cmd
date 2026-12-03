@echo off
chcp 65001 >nul
where node >nul 2>nul
if errorlevel 1 (
  echo 请先安装 Node.js 24 或更高版本，然后重新打开本窗口。
  pause
  exit /b 1
)
node "%~dp0平台适配\通用\check-environment.mjs"
set "CHECK_EXIT=%ERRORLEVEL%"
pause
exit /b %CHECK_EXIT%
