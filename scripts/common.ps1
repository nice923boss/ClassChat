# Shared constants and helpers for start.ps1 / stop.ps1 / tunnel-setup.ps1.
# Saved as UTF-8 with BOM so Windows PowerShell 5.1 reads the Chinese messages correctly.

$Root = Split-Path -Parent $PSScriptRoot
$AdminPort = 28490
$PublicPort = 28491
$TunnelConfigFile = Join-Path $Root 'tunnel.local.json'
$TunnelName = $null
$TunnelHost = $null
if (Test-Path $TunnelConfigFile) {
  # Machine-specific tunnel name and hostname; git-ignored, template is tunnel.example.json.
  $tunnelCfg = Get-Content $TunnelConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $TunnelName = "$($tunnelCfg.tunnelName)".Trim()
  $TunnelHost = "$($tunnelCfg.host)".Trim()
}
$TunnelService = "http://127.0.0.1:$PublicPort"
$CloudflaredConfig = Join-Path $env:USERPROFILE '.cloudflared\config.yml'
$LogDir = Join-Path $Root 'logs'
$PublicUrlFile = Join-Path $Root '公網網址.txt'

function Get-ClassChatPids {
  # Only node processes that own one of our loopback ports; other node apps are never touched.
  $conns = Get-NetTCPConnection -LocalAddress 127.0.0.1 -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalPort -eq $AdminPort -or $_.LocalPort -eq $PublicPort }
  $ids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique)
  return @($ids | Where-Object { (Get-Process -Id $_ -ErrorAction SilentlyContinue).ProcessName -eq 'node' })
}

function Test-TunnelConfigured {
  if (-not $TunnelName -or -not $TunnelHost) { return $false }
  if (-not (Test-Path $CloudflaredConfig)) { return $false }
  $text = [IO.File]::ReadAllText($CloudflaredConfig)
  return $text -match ('hostname:\s*' + [regex]::Escape($TunnelHost) + '\s')
}

function Get-CloudflaredExe {
  return (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
}

function Start-Tunnel {
  # The named tunnel is shared by several projects: start it when missing, never stop it here.
  $cf = Get-Process cloudflared -ErrorAction SilentlyContinue
  if ($cf) {
    Write-Host "Tunnel（cloudflared）已在執行（PID $($cf[0].Id)）。"
    return $true
  }
  $exe = Get-CloudflaredExe
  if (-not $exe) {
    Write-Host '[警告] 找不到 cloudflared，學員目前只能在這台電腦連線。'
    return $false
  }
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  Start-Process -FilePath $exe -ArgumentList "tunnel run $TunnelName" -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $LogDir 'cloudflared.log') `
    -RedirectStandardError (Join-Path $LogDir 'cloudflared.err.log') | Out-Null
  Write-Host "已啟動 Tunnel（cloudflared tunnel run $TunnelName）。"
  return $true
}
