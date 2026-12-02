@echo off
rem Start the feishu <-> DSH bridge. Closing this window stops the bridge.
setlocal
cd /d "%~dp0"
rem UTF-8 console so the bot's Chinese log lines display correctly
chcp 65001 >nul

set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

echo [feishu-dsh-bot] starting ...
"%NODE_EXE%" bot.mjs %*

echo.
echo [feishu-dsh-bot] exited (code %errorlevel%)
pause
