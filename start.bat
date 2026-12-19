@echo off
setlocal EnableExtensions
cd /d "%~dp0"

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
  echo Install it from https://www.python.org/downloads/ and run this file again.
  pause
  exit /b 1
)

echo Starting Watch Party with "%PY%" ...
"%PY%" server.py
pause
