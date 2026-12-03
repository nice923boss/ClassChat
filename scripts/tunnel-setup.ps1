# tunnel-setup.ps1 - one-time: route the hostname in tunnel.local.json through the named tunnel
# to the ClassChat public listener, then write the public URL file.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

function Fail($msg) {
  Write-Host ''
  Write-Host "[錯誤] $msg" -ForegroundColor Red
  exit 1
}

function Invoke-Cloudflared([string[]]$cfArgs) {
  # cloudflared logs to stderr; collect both streams without turning them into PowerShell errors.
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $out = & $script:cf @cfArgs 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prev
  return @{ Code = $code; Text = ($out -join "`n") }
}

if (-not $TunnelName -or -not $TunnelHost) {
  Fail '還沒設定 Tunnel 名稱與網域。請把 tunnel.example.json 複製成 tunnel.local.json，填入你的 Tunnel 名稱（tunnelName）與學員網址的網域（host），再執行一次。'
}
$script:cf = Get-CloudflaredExe
if (-not $cf) { Fail '找不到 cloudflared。請先安裝：winget install Cloudflare.cloudflared' }
if (-not (Test-Path $CloudflaredConfig)) { Fail "找不到 $CloudflaredConfig，這台電腦還沒有設定過 Tunnel（$TunnelName）。" }

# --- 1. ingress rule ---
$changed = $false
if (Test-TunnelConfigured) {
  Write-Host "設定檔已有 $TunnelHost，略過修改。"
} else {
  $text = [IO.File]::ReadAllText($CloudflaredConfig)
  $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
  $m = [regex]::Match($text, '(?m)^([ \t]*)-[ \t]*service:[ \t]*http_status:404')
  if (-not $m.Success) { Fail "設定檔裡找不到「- service: http_status:404」這一行，請手動加入 $TunnelHost。" }
  $indent = $m.Groups[1].Value
  $rule = "$indent- hostname: $TunnelHost$nl$indent  service: $TunnelService$nl"
  $backup = "$CloudflaredConfig.bak-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
  Copy-Item $CloudflaredConfig $backup
  Write-Host "已備份設定檔：$backup"
  $updated = $text.Insert($m.Index, $rule)
  [IO.File]::WriteAllText($CloudflaredConfig, $updated, (New-Object Text.UTF8Encoding $false))

  $v = Invoke-Cloudflared @('tunnel', 'ingress', 'validate')
  if ($v.Code -ne 0) {
    Copy-Item $backup $CloudflaredConfig -Force
    Write-Host $v.Text
    Fail '設定檔驗證失敗，已還原成原本的內容。'
  }
  Write-Host "已加入：$TunnelHost 指向 $TunnelService"
  $changed = $true
}

$rule = Invoke-Cloudflared @('tunnel', 'ingress', 'rule', "https://$TunnelHost")
if ($rule.Text -notmatch [regex]::Escape($TunnelService)) {
  Write-Host $rule.Text
  Fail "設定檔裡的 $TunnelHost 沒有指向 $TunnelService，請檢查 $CloudflaredConfig。"
}

# --- 2. DNS record (CNAME to the tunnel) ---
$dns = Invoke-Cloudflared @('tunnel', 'route', 'dns', $TunnelName, $TunnelHost)
if ($dns.Code -eq 0) {
  Write-Host "DNS 已指向 Tunnel：$TunnelHost"
} elseif ($dns.Text -match 'already exists') {
  Write-Host "[提醒] $TunnelHost 已經有 DNS 紀錄，沒有覆寫。如果打不開，請到 Cloudflare 後台確認它指向 Tunnel $TunnelName。"
} else {
  Write-Host $dns.Text
  Fail 'DNS 設定失敗（上面是 cloudflared 的訊息）。'
}

# --- 3. public URL file (read by the server for invite links and QR codes) ---
[IO.File]::WriteAllText($PublicUrlFile, "https://$TunnelHost", (New-Object Text.UTF8Encoding $false))
Write-Host "已寫入 公網網址.txt：https://$TunnelHost"

# --- 4. a running cloudflared only reads its config at startup ---
$running = Get-Process cloudflared -ErrorAction SilentlyContinue
if ($changed -and $running) {
  Write-Host ''
  Write-Host 'cloudflared 正在執行，要重新啟動才會套用新網址。'
  Write-Host '重新啟動時，共用這個 Tunnel 的其他網站會中斷幾秒。'
  $ans = Read-Host '現在重新啟動？輸入 y 確認，其他鍵略過'
  if ($ans -eq 'y') {
    $running | Stop-Process -Force
    Start-Sleep -Seconds 1
    [void](Start-Tunnel)
  } else {
    Write-Host '已略過。下次 cloudflared 重新啟動（例如重開機後執行 start.bat）就會生效。'
  }
}
Write-Host ''
Write-Host '完成。之後只要執行 start.bat，學員就能用網址連進來。' -ForegroundColor Green
