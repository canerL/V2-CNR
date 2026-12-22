@echo off
chcp 65001 >nul
cd /d "%~dp0.."
echo Masaustu uygulamasi yerel test modunda derlenip baslatiliyor...
call npm.cmd --prefix apps/desktop run start
if %ERRORLEVEL% NEQ 0 (
  echo.
  echo Hata olustu! Pencereyi kapatmak icin bir tusa basin...
  pause >nul
)
