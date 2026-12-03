@echo off
REM Start ClassChat. With the tray installed (tray\relink_launcher.bat) it runs as a tray icon;
REM otherwise the console script starts the server and the shared Cloudflare tunnel.
if exist "%~dp0tray\pythonw_classchat.exe" (
  start "" "%~dp0tray\pythonw_classchat.exe" "%~dp0tray\launcher.py"
  exit /b 0
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1"
if errorlevel 1 pause
