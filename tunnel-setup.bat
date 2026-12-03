@echo off
REM One-time setup: route the hostname in tunnel.local.json to ClassChat through the named tunnel.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\tunnel-setup.ps1"
pause
