@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PY=C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
if not exist "%PY%" set "PY=python"
echo 正在启动《申万一级行业技术分析与ETF择时看板》 (http://127.0.0.1:8766)...
"%PY%" server.py --port 8766 --open
pause
