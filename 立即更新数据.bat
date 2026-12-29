@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PY=C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
if not exist "%PY%" set "PY=python"
echo 正在拉取申万31行业指数、5年估值、代表ETF及全市场成分股广度快照...
"%PY%" src\build_snapshot.py
echo.
pause
