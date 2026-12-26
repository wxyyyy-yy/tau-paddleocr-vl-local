@echo off
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" "local-service\doctor.py" %*
  exit /b %errorlevel%
)
where py >nul 2>nul
if not errorlevel 1 (
  py -3.12 "local-service\doctor.py" %*
  exit /b %errorlevel%
)
python "local-service\doctor.py" %*
exit /b %errorlevel%
