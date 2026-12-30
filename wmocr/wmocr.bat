@echo off
chcp 65001 >nul
cd /d "%~dp0.."
if exist ".venv\Scripts\python.exe" (
  set "PY=.venv\Scripts\python.exe"
) else (
  set "PY=python"
)
start "" http://127.0.0.1:8123/wmocr/
"%PY%" wmocr\serve.py --port 8123
