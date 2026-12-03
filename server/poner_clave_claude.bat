@echo off
chcp 65001 >nul
title Pacofy - clave de Claude
cd /d "%~dp0"
echo.
echo Pega aqui tu clave de Claude (empieza por sk-ant-) y pulsa Enter.
echo Para pegar: clic derecho dentro de esta ventana.
echo.
set /p CLAVE=Clave: 
if "%CLAVE%"=="" (
  echo No has pegado nada.
  pause
  exit /b 1
)
> clave_claude.txt echo %CLAVE%
echo.
echo Guardada. Cierra la ventana negra del servidor y abre iniciar.bat otra vez.
pause
