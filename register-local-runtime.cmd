@echo off
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
if not exist ".venv\Scripts\python.exe" (
  echo [Tau PaddleOCR-VL] Runtime is not installed yet. Run setup-local-runtime.cmd first.
  exit /b 1
)
".venv\Scripts\python.exe" "local-service\register_runtime.py"
exit /b %errorlevel%
