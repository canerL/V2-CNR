@echo off
chcp 65001 >nul
cd /d "%~dp0\..\workers\api-gateway"
echo === 1. Cloudflare Giris Kontrolu ===
call npx wrangler whoami >nul 2>&1
if errorlevel 1 (
  echo Cloudflare hesabiniza tarayici uzerinden giris yapin...
  call npx wrangler login
)
echo.
echo === 2. api-gateway Cloudflare Workers Canliya Aliniyor ===
call npx wrangler deploy --keep-vars
echo.
echo Islem tamamlandi. Yukaridaki workers.dev adresini kopyalayabilirsiniz.
pause
