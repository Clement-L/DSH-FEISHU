@echo off
rem Stop every running bot (by the pid in each state\<name>\ws.lock).
setlocal
cd /d "%~dp0"
chcp 65001 >nul

set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

"%NODE_EXE%" bot.mjs --stop-all
echo.
pause
