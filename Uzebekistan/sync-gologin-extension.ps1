param([switch]$Apply)
$ErrorActionPreference = 'Stop'

$projectRoot = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
$source = [IO.Path]::GetFullPath((Join-Path $projectRoot 'build\extension')).TrimEnd('\')
$targetRoot = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.gologin\extensions\user-extensions')).TrimEnd('\')
$assets = @(
  'manifest.json', 'icon.png', 'background.js', 'content.js', 'iframe-filler.js',
  'popup.html', 'popup.js', 'clipboard.html', 'clipboard.js', 'page-bridge.js',
  'billing-trusted-client.js', 'billing-trusted-input.js', 'timing-config.js', 'timing-utils.js',
  'plus-checkout-background.js', 'plus-checkout-content.js', 'plus-checkout-main.js', 'plus-checkout-shared.js',
  'checkout-grade.js', 'graded-checkout-background.js', 'multi-tab-f8-background.js'
)

foreach ($path in @($source, $targetRoot)) {
  $item = Get-Item -LiteralPath $path -Force
  if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Extension root must be a real directory.'
  }
}
if (@(Get-ChildItem -LiteralPath $source -File -Force).Count -ne $assets.Count) {
  throw 'Release package has an unexpected asset count.'
}
$sourceManifest = Get-Content -LiteralPath (Join-Path $source 'manifest.json') -Raw | ConvertFrom-Json
if ($sourceManifest.version -ne '1.0.81' -or -not $sourceManifest.key) {
  throw 'Expected keyed Uzebekistan v1.0.81 release package.'
}

$targets = @()
foreach ($directory in Get-ChildItem -LiteralPath $targetRoot -Directory -Force) {
  $path = [IO.Path]::GetFullPath($directory.FullName).TrimEnd('\')
  if ((-not $path.StartsWith($targetRoot + '\', [StringComparison]::OrdinalIgnoreCase)) -or
    ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Unsafe extension target.'
  }
  $manifestPath = Join-Path $path 'manifest.json'
  if (-not (Test-Path -LiteralPath $manifestPath)) { continue }
  try { $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json }
  catch { continue }
  if ($manifest.name -match '^Uzebekistan(?:\s|$)' -and $manifest.key -ceq $sourceManifest.key) {
    $targets += $path
  }
}
if ($targets.Count -lt 1) { throw 'No keyed GoLogin Uzebekistan copy was found.' }

if ($Apply) {
  foreach ($target in $targets) {
    foreach ($asset in $assets) {
      $from = Join-Path $source $asset
      $to = Join-Path $target $asset
      $temp = Join-Path $target ('.saf-v1081-' + [Guid]::NewGuid().ToString('N') + '.tmp')
      try {
        [IO.File]::Copy($from, $temp, $false)
        if (Test-Path -LiteralPath $to) { [IO.File]::Replace($temp, $to, [System.Management.Automation.Language.NullString]::Value) }
        else { [IO.File]::Move($temp, $to) }
      } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
      }
    }
  }
}

$sourceContentHash = (Get-FileHash -LiteralPath (Join-Path $source 'content.js') -Algorithm SHA256).Hash
$verified = 0
foreach ($target in $targets) {
  $manifest = Get-Content -LiteralPath (Join-Path $target 'manifest.json') -Raw | ConvertFrom-Json
  if (($manifest.version -eq '1.0.81') -and
    ((Get-FileHash -LiteralPath (Join-Path $target 'content.js') -Algorithm SHA256).Hash -eq $sourceContentHash)) {
    $verified++
  }
}
[pscustomobject]@{
  mode = $(if ($Apply) { 'apply' } else { 'dry-run' })
  targets = $targets.Count
  verified = $verified
  version = '1.0.81'
  requiresBrowserRestart = $true
} | ConvertTo-Json
