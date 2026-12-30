@echo off
chcp 65001 >nul
set ROOT_DIR=%~dp0\..

echo === 1. Cloudflare Giris Kontrolu ===
cd /d "%ROOT_DIR%\workers\erp-connect"
call npx wrangler whoami >nul 2>&1
if errorlevel 1 (
  echo Cloudflare hesabiniza tarayici uzerinden giris yapin...
  call npx wrangler login
)

echo.
echo === 2. erp-connect (Connect Departmani Worker) Canliya Aliniyor ===
if not exist "%ROOT_DIR%\workers\erp-connect\node_modules" (
  echo erp-connect bagimliliklari yukleniyor...
  call npm.cmd install
)
call npx wrangler deploy --keep-vars
if errorlevel 1 (
  echo HATA: erp-connect dagitimi basarisiz oldu.
  pause
  exit /b 1
)

echo.
echo === 3. orders-hub (Siparisler Departmani Worker) Canliya Aliniyor ===
cd /d "%ROOT_DIR%\workers\orders-hub"
if not exist "%ROOT_DIR%\workers\orders-hub\node_modules" (
  echo orders-hub bagimliliklari yukleniyor...
  call npm.cmd install
)
call npx wrangler deploy --keep-vars
if errorlevel 1 (
  echo HATA: orders-hub dagitimi basarisiz oldu.
  pause
  exit /b 1
)

echo.
echo === 4. hr-hub (Insan Kaynaklari Departmani Worker) Canliya Aliniyor ===
cd /d "%ROOT_DIR%\workers\hr-hub"
if not exist "%ROOT_DIR%\workers\hr-hub\node_modules" (
  echo hr-hub bagimliliklari yukleniyor...
  call npm.cmd install
)
call npx wrangler deploy --keep-vars
if errorlevel 1 (
  echo HATA: hr-hub dagitimi basarisiz oldu.
  pause
  exit /b 1
)

echo.
echo === 5. warehouse-hub (Depo Departmani Worker) Canliya Aliniyor ===
cd /d "%ROOT_DIR%\workers\warehouse-hub"
if not exist "%ROOT_DIR%\workers\warehouse-hub\node_modules" (
  echo warehouse-hub bagimliliklari yukleniyor...
  call npm.cmd install
)
call npx wrangler deploy --keep-vars
if errorlevel 1 (
  echo HATA: warehouse-hub dagitimi basarisiz oldu.
  pause
  exit /b 1
)

echo.
echo === 6. api-gateway (Service Binding ile) Canliya Aliniyor ===
cd /d "%ROOT_DIR%\workers\api-gateway"
call npx wrangler deploy --keep-vars
if errorlevel 1 (
  echo HATA: api-gateway dagitimi basarisiz oldu.
  pause
  exit /b 1
)

echo.
echo TAMAMLANDI! erp-connect, orders-hub, hr-hub, warehouse-hub ve api-gateway canliya alindi.
pause
