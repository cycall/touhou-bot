@echo off
chcp 65001 >nul
cd /d "%~dp0"

set SNOWLUMA=C:\SnowLuma

echo [1/3] 检查 SnowLuma（OneBot 网关）...
powershell -NoProfile -Command "if (-not (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue)) { Write-Host '     没在跑，正在启动...'; Start-Process '%SNOWLUMA%\node.exe' -ArgumentList 'index.mjs' -WorkingDirectory '%SNOWLUMA%' -WindowStyle Minimized } else { Write-Host '     已经在跑' }"

echo [2/3] 等 SnowLuma 的 WebSocket 起来（最多 40 秒）...
powershell -NoProfile -Command "for ($i=0; $i -lt 40; $i++) { if (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue) { Write-Host '     ok'; exit 0 }; Start-Sleep -Seconds 1 }; Write-Host '     超时：SnowLuma 没起来，看看 C:\SnowLuma\logs 最新那个文件'; exit 1"
if errorlevel 1 (
  echo.
  echo 没起来，机器人先不启动。
  pause
  exit /b 1
)

echo [3/3] 启动机器人...
start "" http://127.0.0.1:3200
node src/index.mjs
pause
