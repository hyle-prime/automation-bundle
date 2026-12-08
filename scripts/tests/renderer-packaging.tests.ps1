$ErrorActionPreference = 'Stop'

$bundleRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$rendererRoot = Join-Path $bundleRoot 'gologin-ui-automation\out\renderer'
$indexPath = Join-Path $rendererRoot 'index.html'
$mainSourcePath = Join-Path $bundleRoot 'gologin-ui-automation\src\desktop\main.ts'
$loginSourcePath = Join-Path $bundleRoot 'gologin-ui-automation\src\core\chatgptLoginBatchService.ts'
$registrationSourcePath = Join-Path $bundleRoot 'gologin-ui-automation\src\core\chatgptRegistrationService.ts'

if (!(Test-Path -LiteralPath $indexPath -PathType Leaf)) {
    throw "Renderer index is missing: $indexPath"
}

$html = Get-Content -LiteralPath $indexPath -Raw
if ($html -match '(?:src|href)=["'']/') {
    throw 'Renderer contains root-relative assets that fail when Electron loads file://.'
}

$assets = [regex]::Matches($html, '(?:src|href)=["''](?<path>[^"'']+)["'']')
if ($assets.Count -lt 2) {
    throw 'Renderer index does not reference the expected JavaScript and CSS assets.'
}

foreach ($asset in $assets) {
    $relative = $asset.Groups['path'].Value
    if ($relative -match '^(?:[a-z]+:|data:|#)') { continue }
    if ([IO.Path]::IsPathRooted($relative)) {
        throw "Renderer asset is not portable: $relative"
    }
    $resolved = Join-Path $rendererRoot $relative
    if (!(Test-Path -LiteralPath $resolved -PathType Leaf)) {
        throw "Renderer asset is missing: $resolved"
    }
}

$mainSource = Get-Content -LiteralPath $mainSourcePath -Raw
if ($mainSource -notmatch 'shutdownPersistentChatGptBridge\(\)') {
    throw 'Production shutdown does not release the authenticated ChatGPT bridge.'
}

foreach ($bridgeSourcePath in @($loginSourcePath, $registrationSourcePath)) {
    $bridgeSource = Get-Content -LiteralPath $bridgeSourcePath -Raw
    if ($bridgeSource -notmatch 'supportsPersistentChatGptBridgeRuntime\(\)' -or
        $bridgeSource -notmatch 'await\s+acquirePersistentChatGptBridge\(\)') {
        throw "Production flow does not lazily initialize the authenticated ChatGPT bridge: $bridgeSourcePath"
    }
}

Write-Host "Renderer packaging tests passed: $($assets.Count) relative asset(s)."
