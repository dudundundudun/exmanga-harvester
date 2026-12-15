@echo off
setlocal DisableDelayedExpansion
set "HOST_DIR=%~dp0"
if "%HOST_DIR:~-1%"=="\" set "HOST_DIR=%HOST_DIR:~0,-1%"
set "BAT_PATH=%HOST_DIR%\run_host.bat"
set "JSON_PATH=%HOST_DIR%\com.exmanga.harvester.json"
set "EXT_ID=fbfkbcpeggepocnefhialccafhmiggbe"
if not "%~1"=="" set "EXT_ID=%~1"

if not exist "%BAT_PATH%" (
  echo [ERROR] run_host.bat not found at "%BAT_PATH%"
  pause
  exit /b 1
)

py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)" >nul 2>nul
if not errorlevel 1 goto :write_with_py

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)" >nul 2>nul
if not errorlevel 1 goto :write_with_python

echo.
echo [ERROR] Python 3.8+ is required for ExManga Harvester Explorer Helper!
echo Neither "py -3" nor "python" (v3.8+) was found in PATH.
echo Please install Python 3 from https://www.python.org/downloads/ (check "Add Python to PATH")
echo and run install_explorer_helper.bat again.
echo.
pause
exit /b 1

:write_with_py
py -3 -c "import json, sys; p, j, e = sys.argv[1], sys.argv[2], sys.argv[3]; open(j, 'w', encoding='utf-8').write(json.dumps({'name': 'com.exmanga.harvester', 'description': 'ExManga Harvester Windows Explorer Helper', 'path': p, 'type': 'stdio', 'allowed_origins': [f'chrome-extension://{e}/']}, indent=2, ensure_ascii=False) + '\n')" "%BAT_PATH%" "%JSON_PATH%" "%EXT_ID%"
if errorlevel 1 (
  echo [ERROR] Failed to generate "%JSON_PATH%" via py -3.
  pause
  exit /b 1
)
goto :register_keys

:write_with_python
python -c "import json, sys; p, j, e = sys.argv[1], sys.argv[2], sys.argv[3]; open(j, 'w', encoding='utf-8').write(json.dumps({'name': 'com.exmanga.harvester', 'description': 'ExManga Harvester Windows Explorer Helper', 'path': p, 'type': 'stdio', 'allowed_origins': [f'chrome-extension://{e}/']}, indent=2, ensure_ascii=False) + '\n')" "%BAT_PATH%" "%JSON_PATH%" "%EXT_ID%"
if errorlevel 1 (
  echo [ERROR] Failed to generate "%JSON_PATH%" via python.
  pause
  exit /b 1
)
goto :register_keys

:register_keys
reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.exmanga.harvester" /ve /t REG_SZ /d "%JSON_PATH%" /f >nul
reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.exmanga.harvester" /ve /t REG_SZ /d "%JSON_PATH%" /f >nul 2>nul
reg add "HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.exmanga.harvester" /ve /t REG_SZ /d "%JSON_PATH%" /f >nul 2>nul
reg add "HKCU\Software\Yandex\YandexBrowser\NativeMessagingHosts\com.exmanga.harvester" /ve /t REG_SZ /d "%JSON_PATH%" /f >nul 2>nul

reg query "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.exmanga.harvester" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Failed to register Native Messaging Host in Windows Registry.
  pause
  exit /b 1
)

echo.
echo [OK] ExManga Harvester Explorer Helper installed (Chrome, Edge, Brave, Vivaldi, Yandex Browser)!
echo Extension ID: %EXT_ID%
echo Manifest: %JSON_PATH%
echo Host script: %BAT_PATH%
echo You can close this window and click Open Folder in your browser.
echo.
pause
