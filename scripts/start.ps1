# start.ps1 - launch ClassChat in the background and make sure the shared tunnel runs.
# -FromTray: called by the tray app, which opens the teacher console itself and has no console to keep open.
param([switch]$FromTray)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location $Root

function Fail($msg) {
  Write-Host ''
  Write-Host "[錯誤] $msg" -ForegroundColor Red
  exit 1
}

# --- node ---
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Fail '找不到 Node.js，請先安裝 Node.js 22.13 以上版本（https://nodejs.org）。' }
$ver = [version]((& $node -v).TrimStart('v'))
if ($ver -lt [version]'22.13.0') { Fail "Node.js 版本 $ver 太舊，需要 22.13 以上（內建 SQLite）。" }

# --- dependencies (first run only) ---
if (-not (Test-Path (Join-Path $Root 'node_modules\express'))) {
  Write-Host '第一次啟動，正在安裝套件（npm ci）…'
  & npm.cmd ci --omit=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Fail '套件安裝失敗，請檢查網路後再執行一次。' }
}

# --- server ---
$running = Get-ClassChatPids
if ($running.Count -gt 0) {
  Write-Host "ClassChat 已在執行（PID $($running -join ', ')），不重複啟動。"
} else {
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  $p = Start-Process -FilePath $node `
    -ArgumentList '--disable-warning=ExperimentalWarning', 'server/index.js' `
    -WorkingDirectory $Root -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $LogDir 'server.log') `
    -RedirectStandardError (Join-Path $LogDir 'server.err.log')
  Write-Host "ClassChat 啟動中（PID $($p.Id)）…"

  $ok = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if ($p.HasExited) { break }
    try {
      $r = Invoke-WebRequest "http://127.0.0.1:$AdminPort/api/admin/overview" -UseBasicParsing -TimeoutSec 3
      if ($r.StatusCode -eq 200) { $ok = $true; break }
    } catch { }
  }
  if (-not $ok) {
    $err = Join-Path $LogDir 'server.err.log'
    if (Test-Path $err) { Get-Content $err -Tail 15 -Encoding UTF8 | ForEach-Object { Write-Host "  $_" } }
    Fail "ClassChat 沒有正常啟動，詳細原因在 $err"
  }
}

# --- tunnel ---
if (Test-TunnelConfigured) {
  [void](Start-Tunnel)
} else {
  Write-Host '[提醒] 還沒設定 Cloudflare Tunnel，學員目前只能在這台電腦連線。請先執行 tunnel-setup.bat。'
}

$public = if (Test-Path $PublicUrlFile) { (Get-Content $PublicUrlFile -Raw -Encoding UTF8).Trim() } else { "http://localhost:$PublicPort" }
Write-Host ''
Write-Host "講師管理介面：http://localhost:$AdminPort" -ForegroundColor Green
Write-Host "學員網址：    $public/群組代碼（在管理介面的群組裡可以複製）" -ForegroundColor Green
Write-Host '關閉 ClassChat 請執行 stop.bat。'
if ($FromTray) { exit 0 }

& (Join-Path $PSScriptRoot 'open-admin.ps1')
Start-Sleep -Seconds 6
