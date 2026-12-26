@echo off
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
where py >nul 2>nul
if not errorlevel 1 (
  py -3.12 "local-service\bootstrap.py" install %*
  exit /b %errorlevel%
)
python "local-service\bootstrap.py" install %*
exit /b %errorlevel%
