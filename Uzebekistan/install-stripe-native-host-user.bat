@echo off
setlocal

set "HOST_NAME=com.stripe_autofill_new_site.data_import"
set "EXTENSION_ID=oeiofggfobphplhofdknonobekddbpgm"
set "ROOT=%~dp0"
set "HOST_SCRIPT=%ROOT%stripe_autofill_native_host.exe"
set "HOST_MANIFEST=%ROOT%stripe_autofill_native_host.json"

if not exist "%HOST_SCRIPT%" (
  echo Missing "%HOST_SCRIPT%".
  echo Build stripe_autofill_native_host.exe first, then run this installer again.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$hostName = $env:HOST_NAME;" ^
  "$extensionId = $env:EXTENSION_ID;" ^
  "$hostScript = $env:HOST_SCRIPT;" ^
  "$hostManifest = $env:HOST_MANIFEST;" ^
  "$manifest = [ordered]@{ name = $hostName; description = 'Stripe Auto-Fill data importer'; path = $hostScript; type = 'stdio'; allowed_origins = @('chrome-extension://' + $extensionId + '/') };" ^
  "$json = $manifest | ConvertTo-Json -Depth 4;" ^
  "[System.IO.File]::WriteAllText($hostManifest, $json, [System.Text.UTF8Encoding]::new($false));" ^
  "$roots = @('HKCU:\Software\Google\Chrome\NativeMessagingHosts', 'HKCU:\Software\Chromium\NativeMessagingHosts', 'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts', 'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts', 'HKCU:\Software\Orbita-Browser\NativeMessagingHosts', 'HKCU:\Software\Orbita\NativeMessagingHosts', 'HKCU:\Software\GoLogin\Orbita-Browser\NativeMessagingHosts');" ^
  "foreach ($root in $roots) { $keyPath = Join-Path $root $hostName; New-Item -Path $keyPath -Force | Out-Null; Set-Item -Path $keyPath -Value $hostManifest; Write-Host ('Registered: ' + $keyPath) }" ^
  "Write-Host ('Installed current-user native host: ' + $hostName);" ^
  "Write-Host ('Manifest: ' + $hostManifest);" ^
  "Write-Host ('Allowed extension ID: ' + $extensionId);"

if errorlevel 1 (
  echo Failed to install current-user native host.
  pause
  exit /b 1
)

echo Done. Fully close GoLogin/Orbita or the browser, then open it again before using Ctrl+Shift+7.
pause
endlocal
