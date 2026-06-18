@echo off
title Stop Stem Practice Backend
echo Stopping Stem Practice backend (port 8000)...

set "found="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8000" ^| findstr "LISTENING"') do (
  taskkill /PID %%a /F >nul 2>&1
  set "found=1"
)

if defined found (echo Stopped.) else (echo Backend was not running.)
timeout /t 2 >nul
