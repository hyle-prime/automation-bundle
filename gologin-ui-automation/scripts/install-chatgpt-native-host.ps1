param([switch]$AutoCreateNoiCompanion)
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$hostName = "com.gla_chatgpt_login_bridge"
$nativeDir = Join-Path $projectRoot "extensions\chatgpt-login-helper\native-host"
$source = Join-Path $nativeDir "GlaChatGptNativeRelay.cs"
$exe = Join-Path $nativeDir "gla_chatgpt_native_relay_persistent.exe"
$manifestPath = Join-Path $nativeDir "gla_chatgpt_native_relay.json"
$stableExtensionIds = @("mkgohmbhiedjbkcaakpmfkpoffonapeb")
if ($AutoCreateNoiCompanion) {
  $hostName = "com.gla_chatgpt_login_bridge_autocreate"
  $exe = Join-Path $nativeDir "gla_chatgpt_native_relay_autocreate.exe"
  $manifestPath = Join-Path $nativeDir "gla_chatgpt_native_relay_autocreate.json"
}

if (!(Test-Path -LiteralPath $source)) {
  throw "Native relay source not found: $source"
}

$compilerRoots = @(
  "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$compiler = $compilerRoots | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (!$compiler) {
  throw "Windows C# compiler csc.exe was not found."
}

$needsCompile = !(Test-Path -LiteralPath $exe)
if (!$needsCompile) {
  $needsCompile = (Get-Item -LiteralPath $source).LastWriteTimeUtc -gt (Get-Item -LiteralPath $exe).LastWriteTimeUtc
}
if ($needsCompile) {
  $definitions = if ($AutoCreateNoiCompanion) { "/define:AUTO_CREATE_NOI_COMPANION" } else { "/define:LEGACY_BRIDGE" }
  & $compiler /nologo /target:exe /platform:x64 $definitions "/out:$exe" /reference:System.Web.Extensions.dll "$source"
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to compile ChatGPT native relay."
  }
}

$extensionIds = New-Object System.Collections.Generic.List[string]
$stableExtensionIds | ForEach-Object { $extensionIds.Add($_) }
$userExtensionsRoot = Join-Path $env:USERPROFILE ".gologin\extensions\user-extensions"
if (!$AutoCreateNoiCompanion -and (Test-Path -LiteralPath $userExtensionsRoot)) {
  Get-ChildItem -LiteralPath $userExtensionsRoot -Directory | ForEach-Object {
    $manifest = Join-Path $_.FullName "manifest.json"
    if (!(Test-Path -LiteralPath $manifest)) { return }
    try {
      $data = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
      if ($data.name -eq "ChatGPT Login Helper") {
        $extensionIds.Add($_.Name)
      }
    } catch {
      # Ignore unrelated malformed extension manifests.
    }
  }
}

if ($extensionIds.Count -eq 0) {
  throw "No GoLogin ChatGPT Login Helper extension copy was found under $userExtensionsRoot."
}

$allowedOrigins = $extensionIds |
  Sort-Object -Unique |
  ForEach-Object { "chrome-extension://$_/" }

$manifest = [ordered]@{
  name = $hostName
  description = "Local ChatGPT Login Helper bridge relay"
  path = $exe
  type = "stdio"
  allowed_origins = @($allowedOrigins)
}
$json = $manifest | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($manifestPath, $json, [System.Text.UTF8Encoding]::new($false))

$roots = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts",
  "HKCU:\Software\Chromium\NativeMessagingHosts",
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts",
  "HKCU:\Software\Orbita-Browser\NativeMessagingHosts",
  "HKCU:\Software\Orbita\NativeMessagingHosts",
  "HKCU:\Software\GoLogin\Orbita-Browser\NativeMessagingHosts"
)

foreach ($root in $roots) {
  $keyPath = Join-Path $root $hostName
  New-Item -Path $keyPath -Force | Out-Null
  Set-Item -Path $keyPath -Value $manifestPath
  Write-Host "Registered: $keyPath"
}

Write-Host "Installed current-user native host: $hostName"
Write-Host "Manifest: $manifestPath"
Write-Host ("Allowed helper extension IDs: " + (($extensionIds | Sort-Object -Unique) -join ","))
