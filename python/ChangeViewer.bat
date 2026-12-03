@echo off
rem ChangeViewer: starts the local server without a console and opens the desktop window (Electron).
rem Usage: ChangeViewer.bat [repo path ...]   (no path = repositories saved from the UI)
chcp 65001 >nul
setlocal
set "PY=%~dp0.venv\Scripts\pythonw.exe"
if exist "%PY%" goto args
set "PY=pythonw.exe"
where pythonw.exe >nul 2>&1
if errorlevel 1 set "PY=python.exe"
:args
set "ARGS="
:loop
if "%~1"=="" goto run
set ARGS=%ARGS% --repo "%~f1"
shift
goto loop
:run
start "" /b "%PY%" -I "%~dp0cv_desktop.py" %ARGS%
exit /b 0
