@echo off
chcp 65001 >nul
cd /d "%~dp0\.."
node scripts/create-super-admin.mjs
echo.
pause
