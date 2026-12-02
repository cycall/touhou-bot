@echo off
cd /d "%~dp0"
if not exist logs mkdir logs
node "%~dp0src\index.mjs" >> "%~dp0logs\bot.log" 2>&1
