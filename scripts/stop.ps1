# stop.ps1 - stop ClassChat only. cloudflared is never touched (the tunnel is shared).
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$ids = Get-ClassChatPids
if ($ids.Count -eq 0) {
  Write-Host "ClassChat 沒有在執行（127.0.0.1:$AdminPort 與 $PublicPort 都沒有在聽）。"
} else {
  foreach ($id in $ids) {
    Stop-Process -Id $id -Force
    Write-Host "已關閉 ClassChat（PID $id）。"
  }
  for ($i = 0; $i -lt 20 -and (Get-ClassChatPids).Count -gt 0; $i++) { Start-Sleep -Milliseconds 250 }
  if ((Get-ClassChatPids).Count -gt 0) {
    Write-Host '[錯誤] ClassChat 仍在執行，請用工作管理員結束 node.exe。' -ForegroundColor Red
    exit 1
  }
}
Write-Host 'Tunnel（cloudflared）維持執行，其他共用的網站不受影響。'
