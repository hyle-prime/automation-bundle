[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
  [string]$PythonPath,
  [string[]]$AdditionalRegistryRoots = @()
)
$ErrorActionPreference = 'Stop'
$extensionRoot = Split-Path -Parent $PSScriptRoot
$hostRoot = Join-Path $extensionRoot 'native-queue-host'
if (-not $PythonPath) { $PythonPath = (Get-Command python.exe -ErrorAction Stop).Source }
$PythonPath = (Resolve-Path -LiteralPath $PythonPath -ErrorAction Stop).Path
foreach ($candidate in @($PythonPath, $hostRoot)) {
  if ($candidate -match '[%!\r\n&|<>^]') { throw 'Đường dẫn không hỗ trợ ký tự điều khiển của cmd.exe.' }
}
& $PythonPath -c 'import sys, sqlite3; sys.exit(0 if sys.version_info >= (3,9) else 1)'
if ($LASTEXITCODE -ne 0) { throw 'Cần Python 3.9+ với thư viện chuẩn sqlite3.' }
$launcher = Join-Path $hostRoot 'launch-queue-host.cmd'
$hostScript = Join-Path $hostRoot 'host.py'
$launcherText = "@echo off`r`nchcp 65001 >nul`r`n`"$PythonPath`" -B -u `"$hostScript`" %*`r`n"
[IO.File]::WriteAllText($launcher, $launcherText, (New-Object Text.UTF8Encoding($false)))
$manifestPath = Join-Path $hostRoot 'com.local.student_queue_bridge.json'
$manifest = [ordered]@{
  name = 'com.local.student_queue_bridge'
  description = 'Local Student Queue Bridge'
  path = $launcher
  type = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
$roots = @('HKCU:\Software\Google\Chrome\NativeMessagingHosts', 'HKCU:\Software\Chromium\NativeMessagingHosts', 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts') + $AdditionalRegistryRoots
foreach ($registryRoot in $roots) {
  if ($registryRoot -notmatch '^HKCU:\\Software\\[A-Za-z0-9 _\\.-]+\\NativeMessagingHosts$') { throw 'Chỉ chấp nhận đường dẫn HKCU Software ... NativeMessagingHosts.' }
  $key = Join-Path $registryRoot 'com.local.student_queue_bridge'
  New-Item -Path $key -Force | Out-Null
  Set-Item -LiteralPath $key -Value $manifestPath
}
Write-Host "Đã cài Queue Bridge cho Extension ID: $ExtensionId"
Write-Host 'Không thay đổi PDF Bridge. Không đọc hoặc cấp phát Student_info.txt trong bước cài đặt.'
Write-Host 'GoLogin dùng registry riêng: chạy lại với -AdditionalRegistryRoots theo tài liệu quản trị của bản GoLogin đó.'
