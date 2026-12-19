@echo off
setlocal EnableExtensions
cd /d "%~dp0"

rem ---- find a working Python -------------------------------------------
set "PY="
for /f "delims=" %%Q in ('where python.exe 2^>nul') do (
  "%%Q" -c "import sys" >nul 2>nul
  if not errorlevel 1 if not defined PY set "PY=%%Q"
)
if not defined PY if exist "%LOCALAPPDATA%\Python\bin\python.exe" set "PY=%LOCALAPPDATA%\Python\bin\python.exe"
if not defined PY for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python3*") do (
  if not defined PY if exist "%%D\python.exe" set "PY=%%D\python.exe"
)
if not defined PY (
  echo Python 3.9+ is required but was not found.
  echo Install it from https://www.python.org/downloads/
  pause
  exit /b 1
)

rem ---- find cloudflared -------------------------------------------------
set "CF="
for /f "delims=" %%Q in ('where cloudflared.exe 2^>nul') do if not defined CF set "CF=%%Q"
if not defined CF if exist "%LOCALAPPDATA%\cloudflared\cloudflared.exe" set "CF=%LOCALAPPDATA%\cloudflared\cloudflared.exe"
if not defined CF (
  echo cloudflared was not found.
  echo Download it from https://github.com/cloudflare/cloudflared/releases
  echo ^(cloudflared-windows-amd64.exe^) and save it as:
  echo   %LOCALAPPDATA%\cloudflared\cloudflared.exe
  pause
  exit /b 1
)

echo Starting Watch Party server...
start "Watch Party Server" /min "%PY%" "%~dp0server.py"
timeout /t 2 /nobreak >nul

echo.
echo ============================================================
echo  Starting the public tunnel...
echo  Look for the https://....trycloudflare.com link below.
echo  Share it with your friend - keep this window open.
echo  Close this window to stop sharing (Ctrl+C also works).
echo ============================================================
echo.
"%CF%" tunnel --url http://localhost:8000 --no-autoupdate
pause
