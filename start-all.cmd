@echo off
rem Start every bot under bots\ (one hidden process each).
setlocal
cd /d "%~dp0"
chcp 65001 >nul

set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

"%NODE_EXE%" bot.mjs --start-all
echo.
pause
