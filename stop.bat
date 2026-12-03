@echo off
REM Stop ClassChat only (tray icon and server). cloudflared keeps running (the tunnel is shared).
taskkill /f /im pythonw_classchat.exe >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop.ps1"
pause
