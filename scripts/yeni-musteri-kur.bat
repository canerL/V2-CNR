@echo off
chcp 65001 >nul
node "%~dp0cloudflare-fleet.mjs" provision
pause
