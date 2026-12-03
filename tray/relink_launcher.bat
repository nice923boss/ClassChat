@echo off
REM Create the renamed pythonw for the ClassChat tray (run once, and again after a Python update).
REM pythonw_classchat.exe shows up as its own process, so stop.bat can end only the tray.
set "PYHOME=%LOCALAPPDATA%\Programs\Python\Python312"
if not exist "%PYHOME%\pythonw.exe" (
  echo [ERROR] Python 3.12 not found at %PYHOME%
  pause
  exit /b 1
)
copy /y "%PYHOME%\pythonw.exe" "%~dp0pythonw_classchat.exe" >nul || goto fail
copy /y "%PYHOME%\python312.dll" "%~dp0python312.dll" >nul || goto fail
copy /y "%PYHOME%\python3.dll" "%~dp0python3.dll" >nul || goto fail
> "%~dp0pyvenv.cfg" echo home = %PYHOME%
"%PYHOME%\python.exe" -c "import pystray, PIL" 2>nul || (
  echo Installing pystray and Pillow ...
  "%PYHOME%\python.exe" -m pip install pystray pillow || goto fail
)
echo OK: tray\pythonw_classchat.exe is ready.
exit /b 0
:fail
echo [ERROR] Copy or install failed. Close the ClassChat tray first, then run this again.
pause
exit /b 1
