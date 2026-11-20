@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed or is not available in PATH.
  echo Install Node.js 18 or newer, then reopen this file.
  pause
  exit /b 1
)
echo Starting Yitran Attendance at http://localhost:4000
echo Keep this window open while the website is in use.
set DAYMARK_OPEN_BROWSER=1
node server.js
pause
