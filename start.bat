@echo off
chcp 65001 >nul
title AI 사이트 점검기
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [!] Node.js가 설치되어 있지 않아요.
  echo     https://nodejs.org 에서 LTS 버전을 설치한 뒤 이 파일을 다시 실행해 주세요.
  echo.
  start "" "https://nodejs.org/ko"
  pause
  exit /b 1
)

if not exist "node_modules\playwright" (
  echo [1/2] 처음 실행이라 필요한 프로그램을 설치하고 있어요. ^(1~3분^)
  call npm install --no-fund --no-audit
  if errorlevel 1 ( echo 설치에 실패했어요. 인터넷 연결을 확인해 주세요. & pause & exit /b 1 )
)

if not exist ".chromium-ready" (
  echo [2/2] 점검용 브라우저(Chromium)를 내려받고 있어요. ^(처음 한 번만^)
  call npx playwright install chromium
  if errorlevel 1 ( echo 브라우저 설치에 실패했어요. & pause & exit /b 1 )
  echo ok> .chromium-ready
)

echo.
echo 프로그램을 켭니다. 잠시 후 브라우저에 점검 화면이 열려요.
node server.js
pause
