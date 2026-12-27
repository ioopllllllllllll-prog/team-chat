@echo off
title Team chat
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is needed: https://nodejs.org & pause & exit /b 1)
rem "start.bat quiet" starts the website without opening the browser. Windows uses it at sign-in.
set "OPEN=--open"
if /i "%~1"=="quiet" set "OPEN="
node server.js %OPEN% || pause
