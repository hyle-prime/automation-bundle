param(
  [switch]$Apply,
  [string]$UserExtensionsPath = (Join-Path $env:USERPROFILE '.gologin\extensions\user-extensions')
)
$ErrorActionPreference = 'Stop'

$projectRoot = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
$source = [IO.Path]::GetFullPath((Join-Path $projectRoot 'build\extension')).TrimEnd('\')
$targetRoot = [IO.Path]::GetFullPath($UserExtensionsPath).TrimEnd('\')
$assets = Get-Content -LiteralPath (Join-Path $projectRoot 'extension-assets.json') -Raw | ConvertFrom-Json

foreach ($path in @($source, $targetRoot)) {
  $item = Get-Item -LiteralPath $path -Force
  if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Extension root must be a real directory.'
  }
}
if (@(Get-ChildItem -LiteralPath $source -File -Force -Recurse).Count -ne $assets.Count) {
  throw 'Release package has an unexpected asset count.'
}
$sourceManifest = Get-Content -LiteralPath (Join-Path $source 'manifest.json') -Raw | ConvertFrom-Json
if ($sourceManifest.name -notmatch '^Uzebekistan(?:\s|$)' -or -not $sourceManifest.version -or -not $sourceManifest.key) {
  throw 'Expected keyed Uzebekistan release package.'
}
foreach ($asset in $assets) {
  if (-not (Test-Path -LiteralPath (Join-Path $source $asset) -PathType Leaf)) { throw "Missing browser asset: $asset" }
}
# Publish the manifest after every asset it references exists.
$assets = @($assets | Where-Object { $_ -ne 'manifest.json' }) + @('manifest.json')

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
      $assetParent = Split-Path -Parent $to
      New-Item -ItemType Directory -Path $assetParent -Force | Out-Null
      if ((Get-Item -LiteralPath $assetParent -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe asset directory.' }
      $temp = Join-Path $target ('.saf-sync-' + [Guid]::NewGuid().ToString('N') + '.tmp')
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

function Get-NoiAssetHash([string]$LiteralPath) {
  $stream = [IO.File]::OpenRead($LiteralPath)
  $algorithm = [Security.Cryptography.SHA256]::Create()
  try {
    $hash = [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '')
    return [pscustomobject]@{ Hash = $hash }
  } finally {
    $algorithm.Dispose()
    $stream.Dispose()
  }
}

$sourceHashes = @{}
foreach ($asset in $assets) {
  $sourceHashes[$asset] = (Get-NoiAssetHash -LiteralPath (Join-Path $source $asset)).Hash
}
$verified = 0
foreach ($target in $targets) {
  $manifest = Get-Content -LiteralPath (Join-Path $target 'manifest.json') -Raw | ConvertFrom-Json
  $allAssetsMatch = $true
  foreach ($asset in $assets) {
    $targetAsset = Join-Path $target $asset
    if (-not (Test-Path -LiteralPath $targetAsset) -or
      ((Get-NoiAssetHash -LiteralPath $targetAsset).Hash -ne $sourceHashes[$asset])) {
      $allAssetsMatch = $false
      break
    }
  }
  if (($manifest.version -eq $sourceManifest.version) -and $allAssetsMatch) {
    $verified++
  }
}
[pscustomobject]@{
  mode = $(if ($Apply) { 'apply' } else { 'dry-run' })
  targets = $targets.Count
  verified = $verified
  version = $sourceManifest.version
  requiresBrowserRestart = $true
} | ConvertTo-Json
