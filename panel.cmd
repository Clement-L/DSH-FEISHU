@echo off
rem Start the configuration panel (opens in your browser).
setlocal
cd /d "%~dp0"
chcp 65001 >nul

set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

"%NODE_EXE%" panel.mjs %*
pause
