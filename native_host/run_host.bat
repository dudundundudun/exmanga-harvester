@echo off
setlocal
py -3 -V >nul 2>nul
if not errorlevel 1 goto :use_py

python --version >nul 2>nul
if not errorlevel 1 goto :use_python

exit /b 1

:use_py
py -3 "%~dp0open_folder_host.py"
exit /b %errorlevel%

:use_python
python "%~dp0open_folder_host.py"
exit /b %errorlevel%
