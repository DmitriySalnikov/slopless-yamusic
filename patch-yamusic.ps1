# patch-yamusic.ps1 — убивает запущенный Яндекс Музыка, патчит asar+exe, перезапускает.
# Запуск из PowerShell (из каталога проекта):  .\patch-yamusic.ps1 [-Restart]
# Пути берутся из расположения скрипта ($PSScriptRoot) и окружения (%LOCALAPPDATA%/%YM_APP_DIR%).
param(
    [switch]$Restart
)

$ErrorActionPreference = 'Stop'
$AppDir  = if ($env:YM_APP_DIR) { $env:YM_APP_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\YandexMusic' }
$Script  = Join-Path $PSScriptRoot 'patch-yamusic.js'   # рядом с этим .ps1
$ExePath = Join-Path $AppDir 'Яндекс Музыка.exe'

Write-Host '== Останавливаю процессы Яндекс Музыки ==' -ForegroundColor Cyan
Get-Process | Where-Object { $_.Path -like "$AppDir\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 5

Write-Host '== Патчу asar + exe ==' -ForegroundColor Cyan
& node $Script
if ($LASTEXITCODE -ne 0) {
    Write-Host 'ПАТЧ НЕ УДАЛСЯ. Клиент не тронут (или восстановите backup\).' -ForegroundColor Red
    exit 1
}

if ($Restart) {
    Write-Host '== Запускаю клиент ==' -ForegroundColor Cyan
    Start-Process -FilePath $ExePath -ArgumentList '--remote-debugging-port=9222'
    Start-Sleep -Seconds 15
    $n = (Get-Process | Where-Object { $_.Path -like "$AppDir\*" }).Count
    Write-Host "Процессов запущено: $n"
    if ($n -eq 0) {
        Write-Host 'КЛИЕНТ НЕ ЗАПУСТИЛСЯ — проверьте вывод выше. Восстановление: скопируйте backup\app.asar.orig и backup\*.exe.orig обратно.' -ForegroundColor Red
        exit 2
    }
    Write-Host 'Готово. Slopless встроен.' -ForegroundColor Green
}
