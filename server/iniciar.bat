@echo off
chcp 65001 >nul
title Pacofy - servidor del PC
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo Falta Python. Instalalo con:  winget install Python.Python.3.12
  echo y vuelve a abrir este archivo.
  pause
  exit /b 1
)

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo Instalando ffmpeg, solo la primera vez...
  winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
  echo.
  echo Cierra esta ventana y vuelve a abrir iniciar.bat para que Windows encuentre ffmpeg.
  pause
  exit /b 0
)

if not exist ".venv" (
  echo Preparando Pacofy, solo la primera vez...
  python -m venv .venv
)
rem Actualiza yt-dlp en cada arranque: YouTube cambia a menudo.
".venv\Scripts\python.exe" -m pip install -q -U pip yt-dlp mutagen
rem Lo que yt-dlp necesita para funcionar bien con YouTube (Deno, unos 50 MB la primera vez).
".venv\Scripts\python.exe" -m pip install -q -U "yt-dlp[default,deno]"
".venv\Scripts\python.exe" pacofy_server.py
pause
