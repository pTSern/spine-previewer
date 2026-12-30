@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if %errorlevel%==0 (
  echo Starting Spine Preview local server...
  node "%~dp0server.js"
) else (
  echo Node.js not found - opening standalone index.html directly...
  start "" "%~dp0index.html"
)
