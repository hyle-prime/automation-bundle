param(
  [string]$OutputDirectory = 'build\extension',
  [string]$ArchivePath = ''
)
$ErrorActionPreference = 'Stop'
$destination = if ([IO.Path]::IsPathRooted($OutputDirectory)) {
  $OutputDirectory
} else {
  Join-Path $PSScriptRoot $OutputDirectory
}
# Only these browser assets may enter the distributable archive.
$files = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'extension-assets.json') -Raw | ConvertFrom-Json

# Validate every source before changing an existing output or archive.
foreach ($file in $files) {
  if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $file) -PathType Leaf)) {
    throw "Missing browser asset: $file"
  }
}
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') -Raw | ConvertFrom-Json
$required = @($manifest.options_ui.page, $manifest.action.default_popup, $manifest.background.service_worker)
foreach ($script in $manifest.content_scripts) {
  $required += @($script.js)
  $required += @($script.css)
}
foreach ($file in $required) {
  if ($file -and $files -cnotcontains $file) {
    throw "Manifest references unpackaged asset: $file"
  }
}
if (-not $ArchivePath) {
  $ArchivePath = Join-Path (Split-Path -Parent $destination) ('Uzebekistan-' + $manifest.version + '.zip')
} elseif (-not [IO.Path]::IsPathRooted($ArchivePath)) {
  $ArchivePath = Join-Path $PSScriptRoot $ArchivePath
}
$ArchivePath = [IO.Path]::GetFullPath($ArchivePath)
if ([IO.Path]::GetExtension($ArchivePath) -ine '.zip') { throw 'ArchivePath must name a .zip file.' }

New-Item -ItemType Directory -Path $destination -Force | Out-Null
foreach ($file in $files) {
  New-Item -ItemType Directory -Path (Split-Path -Parent (Join-Path $destination $file)) -Force | Out-Null
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $destination $file) -Force
}

# Preserve relative subdirectories and exclude unrelated files in the output folder.
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archiveDirectory = Split-Path -Parent $ArchivePath
New-Item -ItemType Directory -Path $archiveDirectory -Force | Out-Null
$tempArchive = Join-Path $archiveDirectory ('.uz-package-' + [Guid]::NewGuid().ToString('N') + '.zip')
try {
  $archive = [IO.Compression.ZipFile]::Open($tempArchive, [IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($file in $files) {
      $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $archive, (Join-Path $destination $file), $file.Replace('\', '/'), [IO.Compression.CompressionLevel]::Optimal)
    }
  } finally {
    $archive.Dispose()
  }
  if (Test-Path -LiteralPath $ArchivePath) {
    [IO.File]::Replace($tempArchive, $ArchivePath, [System.Management.Automation.Language.NullString]::Value)
  } else {
    [IO.File]::Move($tempArchive, $ArchivePath)
  }
} finally {
  if (Test-Path -LiteralPath $tempArchive) { Remove-Item -LiteralPath $tempArchive -Force }
}
Write-Output ('Packaged ' + $files.Count + ' browser files into ' + $destination)
Write-Output ('ZIP package: ' + $ArchivePath)
