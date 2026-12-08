param([string]$OutputDirectory = 'build\extension')
$ErrorActionPreference = 'Stop'
$destination = if ([IO.Path]::IsPathRooted($OutputDirectory)) {
  $OutputDirectory
} else {
  Join-Path $PSScriptRoot $OutputDirectory
}
New-Item -ItemType Directory -Path $destination -Force | Out-Null
# Package browser assets only. Python caches are rejected by Load unpacked.
$files = @(
  'manifest.json', 'icon.png', 'background.js', 'content.js', 'iframe-filler.js',
  'popup.html', 'popup.js', 'clipboard.html', 'clipboard.js', 'page-bridge.js',
  'billing-trusted-client.js', 'billing-trusted-input.js',
  'timing-config.js', 'timing-utils.js',
  'plus-checkout-background.js', 'plus-checkout-content.js',
  'plus-checkout-main.js', 'plus-checkout-shared.js',
  'checkout-grade.js', 'graded-checkout-background.js', 'multi-tab-f8-background.js'
)
foreach ($file in $files) {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $destination $file) -Force
}
Write-Output ('Packaged ' + $files.Count + ' browser files into ' + $destination)
