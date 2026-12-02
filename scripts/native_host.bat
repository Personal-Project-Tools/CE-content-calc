@echo off
setlocal EnableExtensions
for %%I in ("%~dp0..") do set "REPO_DIR=%%~fI"
if "%REPO_DIR:~-1%"=="\" set "REPO_DIR=%REPO_DIR:~0,-1%"
set "VENV_PY=%REPO_DIR%\.venv\Scripts\python.exe"
if exist "%VENV_PY%" (
    "%VENV_PY%" -u "%REPO_DIR%\scripts\native_host.py"
) else (
    python -u "%REPO_DIR%\scripts\native_host.py"
)
