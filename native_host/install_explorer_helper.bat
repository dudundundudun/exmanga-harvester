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

py -3 -V >nul 2>nul
if not errorlevel 1 goto :write_with_py

python --version >nul 2>nul
if not errorlevel 1 goto :write_with_python

goto :write_with_batch

:write_with_py
py -3 -c "import json, sys; p, j, e = sys.argv[1], sys.argv[2], sys.argv[3]; open(j, 'w', encoding='utf-8').write(json.dumps({'name': 'com.exmanga.harvester', 'description': 'ExManga Harvester Windows Explorer Helper', 'path': p, 'type': 'stdio', 'allowed_origins': [f'chrome-extension://{e}/']}, indent=2, ensure_ascii=False) + '\n')" "%BAT_PATH%" "%JSON_PATH%" "%EXT_ID%"
if errorlevel 1 goto :write_with_batch
goto :register_keys

:write_with_python
python -c "import json, sys; p, j, e = sys.argv[1], sys.argv[2], sys.argv[3]; open(j, 'w', encoding='utf-8').write(json.dumps({'name': 'com.exmanga.harvester', 'description': 'ExManga Harvester Windows Explorer Helper', 'path': p, 'type': 'stdio', 'allowed_origins': [f'chrome-extension://{e}/']}, indent=2, ensure_ascii=False) + '\n')" "%BAT_PATH%" "%JSON_PATH%" "%EXT_ID%"
if errorlevel 1 goto :write_with_batch
goto :register_keys

:write_with_batch
setlocal EnableDelayedExpansion
set "BAT_JSON=!BAT_PATH:\=\\!"
(
  echo {
  echo   "name": "com.exmanga.harvester",
  echo   "description": "ExManga Harvester Windows Explorer Helper",
  echo   "path": "!BAT_JSON!",
  echo   "type": "stdio",
  echo   "allowed_origins": [
  echo     "chrome-extension://!EXT_ID!/"
  echo   ]
  echo }
) > "%JSON_PATH%"
endlocal

:register_keys
reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.exmanga.harvester" /ve /t REG_SZ /d "%JSON_PATH%" /f >nul
reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.exmanga.harvester" /ve /t REG_SZ /d "%JSON_PATH%" /f >nul 2>nul
reg add "HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.exmanga.harvester" /ve /t REG_SZ /d "%JSON_PATH%" /f >nul 2>nul

reg query "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.exmanga.harvester" >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Failed to register Native Messaging Host in Windows Registry.
  pause
  exit /b 1
)

echo.
echo [OK] ExManga Harvester Explorer Helper installed!
echo Extension ID: %EXT_ID%
echo Manifest: %JSON_PATH%
echo Host script: %BAT_PATH%
echo You can close this window and click Open Folder in Chrome.
echo.
pause
