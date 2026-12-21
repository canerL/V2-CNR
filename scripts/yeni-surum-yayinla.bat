@echo off
chcp 65001 >nul
cd /d "%~dp0\.."
node "%~dp0\publish-release.mjs"
echo.
pause
