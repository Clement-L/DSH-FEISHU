@echo off
rem Stop the running feishu-dsh-bot (by pid in state\ws.lock).
setlocal
cd /d "%~dp0"

if not exist "state\ws.lock" (
  echo [feishu-dsh-bot] not running: state\ws.lock not found
  if /i not "%~1"=="/y" pause
  exit /b 0
)

for /f "tokens=2 delims=:,}" %%a in ('type "state\ws.lock"') do set "PID=%%a"
set "PID=%PID: =%"
echo [feishu-dsh-bot] stopping pid %PID% ...
taskkill /PID %PID% /F >nul 2>&1
if exist "state\ws.lock" del "state\ws.lock" >nul 2>&1
echo [feishu-dsh-bot] done
if /i not "%~1"=="/y" pause
