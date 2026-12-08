$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$scripts = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$bundleRoot = [IO.Path]::GetFullPath((Join-Path $scripts '..'))
. (Join-Path $scripts 'Bundle.Common.ps1')
$layout = Get-BundleLayout -ScriptsDirectory $scripts

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (!$Condition) { throw $Message }
}

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ("ABXTest " + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $testRoot | Out-Null
try {
    $targets = @(
        [pscustomobject]@{
            Name = 'uz-copy'
            Source = $layout.Uzbekistan
            Legacy = $false
            Mutate = 'background.js'
            Verify = @(
                'background.js',
                'billing-trusted-client.js',
                'billing-trusted-input.js',
                'content.js',
                'checkout-grade.js',
                'graded-checkout-background.js',
                'multi-tab-f8-background.js',
                'manifest.json',
                'plus-checkout-background.js',
                'plus-checkout-content.js',
                'plus-checkout-main.js',
                'plus-checkout-shared.js',
                'popup.js'
            )
        },
        [pscustomobject]@{
            Name = 'uz-legacy-id-copy'
            Source = $layout.Uzbekistan
            Legacy = $true
            Mutate = 'content.js'
            Verify = @(
                'background.js',
                'billing-trusted-client.js',
                'billing-trusted-input.js',
                'content.js',
                'checkout-grade.js',
                'graded-checkout-background.js',
                'multi-tab-f8-background.js',
                'manifest.json',
                'plus-checkout-background.js',
                'plus-checkout-content.js',
                'plus-checkout-main.js',
                'plus-checkout-shared.js',
                'popup.js'
            )
        },
        [pscustomobject]@{
            Name = 'chat-copy'
            Source = Join-Path $layout.GoLogin 'extensions\chatgpt-login-helper'
            Legacy = $false
            Mutate = 'content.js'
            Verify = @(
                'content.js', 'extension_adapter.js', 'input_diagnostic.js', 'manifest.json',
                'native_bridge_client.js', 'service_worker.js',
                'service_worker_20261130_native_pipeline.js', 'student_content.js',
                'student_observer.js', 'student_pdf_native_adapter.js', 'student_popup.html',
                'student_popup.js', 'student_workflow.js', 'trusted_input.js'
            )
        }
    )
    foreach ($target in $targets) {
        $directory = Join-Path $testRoot $target.Name
        New-Item -ItemType Directory -Path $directory | Out-Null
        Copy-Item -LiteralPath (Join-Path $target.Source 'manifest.json') -Destination (Join-Path $directory 'manifest.json')
        if ($target.Legacy) {
            $legacyManifestPath = Join-Path $directory 'manifest.json'
            $legacyManifest = Get-Content -LiteralPath $legacyManifestPath -Raw | ConvertFrom-Json
            $legacyManifest.name = 'Uzebekistan v1.0.26'
            $legacyManifest.version = '1.0.26'
            $legacyManifest.key = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('legacy-uzbekistan-test-key'))
            [IO.File]::WriteAllText(
                $legacyManifestPath,
                ($legacyManifest | ConvertTo-Json -Depth 20),
                (New-Object Text.UTF8Encoding($false))
            )
            Assert-True ((Get-ChromiumExtensionId -ManifestPath $legacyManifestPath) -ne (Get-ExpectedExtensionIds).Uzbekistan) 'Legacy fixture unexpectedly has the current extension ID.'
        }
        Copy-Item -LiteralPath (Join-Path $target.Source $target.Mutate) -Destination (Join-Path $directory $target.Mutate)
        Add-Content -LiteralPath (Join-Path $directory $target.Mutate) -Value "`n// stale test copy"
        [IO.File]::WriteAllText((Join-Path $directory 'preserve-me.txt'), 'preserved')
    }

    $sync = Join-Path $scripts 'sync-gologin-extensions.ps1'
    & $sync -UserExtensionsRoot $testRoot -RequireBoth | Out-Null

    foreach ($target in $targets) {
        $directory = Join-Path $testRoot $target.Name
        Assert-True ((Get-Content -LiteralPath (Join-Path $directory 'preserve-me.txt') -Raw) -eq 'preserved') 'An unrelated extension file was not preserved.'
        foreach ($file in $target.Verify) {
            $sourceHash = Get-FileSha256Hex -Path (Join-Path $target.Source $file)
            $targetHash = Get-FileSha256Hex -Path (Join-Path $directory $file)
            Assert-True ($sourceHash -ceq $targetHash) "Synchronized extension file mismatch: $file"
        }
        # Follow static resource references from the manifest through JS imports,
        # injected script names and popup HTML. Query-string build tags are not filenames.
        $queue = New-Object 'Collections.Generic.Queue[string]'
        $seen = @{}
        $queue.Enqueue('manifest.json')
        while ($queue.Count -gt 0) {
            $resource = $queue.Dequeue()
            if ($seen.ContainsKey($resource)) { continue }
            $seen[$resource] = $true
            $sourceResource = Join-Path $target.Source $resource
            $installedResource = Join-Path $directory $resource
            Assert-True (Test-Path -LiteralPath $installedResource -PathType Leaf) "Missing runtime dependency: $resource"
            Assert-True ((Get-FileSha256Hex -Path $sourceResource) -ceq (Get-FileSha256Hex -Path $installedResource)) "Runtime dependency content differs: $resource"
            if ([IO.Path]::GetExtension($resource) -notin @('.json', '.js', '.html')) { continue }
            $text = [IO.File]::ReadAllText($sourceResource)
            foreach ($match in [regex]::Matches($text, '["''](?<file>[A-Za-z0-9_./-]+\.(?:js|html|css|png))(?:\?[^"'']*)?["'']')) {
                $reference = $match.Groups['file'].Value
                $resourceParent = [IO.Path]::GetDirectoryName($resource)
                $relative = if ([string]::IsNullOrEmpty($resourceParent)) { $reference } else { Join-Path $resourceParent $reference }
                if ($resource -eq 'manifest.json') {
                    Assert-True (Test-Path -LiteralPath (Join-Path $target.Source $relative) -PathType Leaf) "Manifest references a missing source resource: $relative"
                }
                if (Test-Path -LiteralPath (Join-Path $target.Source $relative) -PathType Leaf) {
                    $queue.Enqueue($relative)
                }
            }
        }
        if ($target.Legacy) {
            Assert-True ((Get-ChromiumExtensionId -ManifestPath (Join-Path $directory 'manifest.json')) -eq (Get-ExpectedExtensionIds).Uzbekistan) 'Legacy Uzebekistan copy was not migrated to the current extension ID.'
        }
    }
    $orphans = @(Get-ChildItem -LiteralPath $testRoot -Directory -Force | Where-Object { $_.Name -like '.*.ab-*' })
    Assert-True ($orphans.Count -eq 0) 'Extension synchronization left a temporary or backup directory.'
    Write-Host 'PASS atomic GoLogin extension synchronization migrates legacy IDs, preserves unrelated files, and installs exact source content'
} finally {
    if (Test-Path -LiteralPath $testRoot -PathType Container) {
        $resolved = [IO.Path]::GetFullPath($testRoot)
        $tempPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
        if ($resolved.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase) -and
            (Split-Path -Leaf $resolved).StartsWith('ABXTest ')) {
            [IO.Directory]::Delete('\\?\' + $resolved, $true)
        }
    }
}
