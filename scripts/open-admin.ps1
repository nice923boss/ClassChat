# open-admin.ps1 - open the teacher console as its own window (no address bar, tabs or bookmarks)
# when Chrome or Edge exists, else in the default browser. Used by start.ps1 and the tray.
. (Join-Path $PSScriptRoot 'common.ps1')

$adminUrl = "http://localhost:$AdminPort"
$appBrowser = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LocalAppData\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if ($appBrowser) {
  Start-Process $appBrowser -ArgumentList "--app=$adminUrl"
} else {
  Write-Host '找不到 Chrome 或 Edge，改用預設瀏覽器開啟（會有網址列）。' -ForegroundColor Yellow
  Start-Process $adminUrl
}
