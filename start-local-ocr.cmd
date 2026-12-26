@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo [Tau PaddleOCR-VL] Missing .venv. Recreate the project-local Python environment as described in README.md.
  exit /b 1
)
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
".venv\Scripts\python.exe" "local-service\server.py" %*
exit /b %errorlevel%
