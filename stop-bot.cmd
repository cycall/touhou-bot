@echo off
chcp 65001 >nul
echo 正在停止机器人（端口 3200）...
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 3200 -State Listen -ErrorAction SilentlyContinue; if ($c) { Stop-Process -Id $c.OwningProcess -Force; Write-Host '已停止' } else { Write-Host '本来就没在跑' }"
echo.
echo SnowLuma 没有动。要一起停就把下面这句取消注释：
echo powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 3001 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }"
pause
