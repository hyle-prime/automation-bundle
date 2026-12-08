[CmdletBinding()]
param([string[]]$AdditionalRegistryRoots = @())
$ErrorActionPreference = 'Stop'
$roots = @('HKCU:\Software\Google\Chrome\NativeMessagingHosts', 'HKCU:\Software\Chromium\NativeMessagingHosts', 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts') + $AdditionalRegistryRoots
$expected = Join-Path (Split-Path -Parent $PSScriptRoot) 'native-queue-host\com.local.student_queue_bridge.json'
foreach ($registryRoot in $roots) {
  if ($registryRoot -notmatch '^HKCU:\\Software\\[A-Za-z0-9 _\\.-]+\\NativeMessagingHosts$') { throw 'Đường dẫn registry không hợp lệ.' }
  $key = Join-Path $registryRoot 'com.local.student_queue_bridge'
  if (Test-Path -LiteralPath $key) {
    $current = (Get-Item -LiteralPath $key).GetValue('')
    if ($current -ne $expected) { Write-Warning 'Bỏ qua đăng ký Queue Bridge thuộc bản cài khác.'; continue }
    Remove-Item -LiteralPath $key
  }
}
Write-Host 'Đã gỡ đăng ký Queue Bridge của bản cài này. Giữ nguyên dữ liệu SQLite/assignment và PDF; không sửa PDF Bridge.'
