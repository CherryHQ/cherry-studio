@echo off
setlocal
set "BASE=%CHERRY_DOCTOR_BASE_URL%"
if "%BASE%"=="" set "BASE=https://cdn.cherry-ai.com/doctor"
set "PS1=%TEMP%\cherry-doctor-%RANDOM%%RANDOM%.ps1"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing '%BASE%/doctor.ps1' -OutFile '%PS1%'" || exit /b 1
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
set "CODE=%ERRORLEVEL%"
del "%PS1%" >nul 2>&1
exit /b %CODE%
