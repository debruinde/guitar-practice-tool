@echo off
title Stem Practice Backend
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo.
  echo  Virtual environment not found.
  echo  Run setup.ps1 first:  powershell -ExecutionPolicy Bypass -File setup.ps1
  echo.
  pause
  exit /b 1
)

echo ============================================================
echo   Stem Practice backend
echo   Running at: http://127.0.0.1:8000
echo.
echo   Leave this window open while you use the extension / app.
echo   To STOP: close this window, or press Ctrl+C.
echo ============================================================
echo.

.venv\Scripts\python.exe -m uvicorn backend.main:app --host 127.0.0.1 --port 8000

echo.
echo  Server stopped.
pause
