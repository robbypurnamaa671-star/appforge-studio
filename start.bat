@echo off
setlocal
cd /d "%~dp0"
title AppForge Studio
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it with:  winget install OpenJS.NodeJS.LTS
  echo Then close this window and run start.bat again.
  pause
  exit /b 1
)
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)"
if errorlevel 1 (
  echo AppForge Studio needs Node.js 22.13 or newer. Update it with:  winget upgrade OpenJS.NodeJS.LTS
  pause
  exit /b 1
)
node --disable-warning=ExperimentalWarning dist\server.mjs --open
if errorlevel 1 pause
