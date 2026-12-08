[CmdletBinding()]
param(
    [string[]]$UserExtensionsRoot,
    [switch]$RequireBoth
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
. (Join-Path $PSScriptRoot 'Bundle.Common.ps1')
$layout = Get-BundleLayout -ScriptsDirectory $PSScriptRoot

function Get-SyncDefinitions {
    $ids = Get-ExpectedExtensionIds
    @(
        [pscustomobject]@{
            Label = 'Uzebekistan'
            Id = $ids.Uzbekistan
            LegacyNamePattern = '^Uzebekistan(?:\s+v[0-9]+(?:\.[0-9]+)*)?$'
            Source = $layout.Uzbekistan
            Files = @(
                'background.js',
                'billing-trusted-client.js',
                'billing-trusted-input.js',
                'clipboard.html',
                'clipboard.js',
                'checkout-grade.js',
                'content.js',
                'graded-checkout-background.js',
                'icon.png',
                'iframe-filler.js',
                'manifest.json',
                'multi-tab-f8-background.js',
                'page-bridge.js',
                'plus-checkout-background.js',
                'plus-checkout-content.js',
                'plus-checkout-main.js',
                'plus-checkout-shared.js',
                'popup.html',
                'popup.js',
                'timing-config.js',
                'timing-utils.js'
            )
        },
        [pscustomobject]@{
            Label = 'ChatGPT Login Helper'
            Id = $ids.ChatGptHelper
            LegacyNamePattern = $null
            Source = Join-Path $layout.GoLogin 'extensions\chatgpt-login-helper'
            Files = @(
                'content.js', 'extension_adapter.js', 'input_diagnostic.js', 'manifest.json',
                'native_bridge_client.js', 'README.md', 'service_worker.js',
                'service_worker_20261130_native_pipeline.js', 'student_content.js',
                'student_observer.js', 'student_pdf_native_adapter.js', 'student_popup.html',
                'student_popup.js', 'student_workflow.js', 'trusted_input.js'
            )
        }
    )
}

function Get-RequiredContentHash {
    param(
        [Parameter(Mandatory = $true)][string]$Directory,
        [Parameter(Mandatory = $true)][string[]]$Files
    )

    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        foreach ($file in @($Files | Sort-Object)) {
            $path = Join-Path $Directory $file
            if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
            $nameBytes = [Text.Encoding]::UTF8.GetBytes($file)
            $contentBytes = [IO.File]::ReadAllBytes($path)
            try {
                [void]$sha.TransformBlock($nameBytes, 0, $nameBytes.Length, $null, 0)
                [void]$sha.TransformBlock($contentBytes, 0, $contentBytes.Length, $null, 0)
            } finally {
                [Array]::Clear($nameBytes, 0, $nameBytes.Length)
                [Array]::Clear($contentBytes, 0, $contentBytes.Length)
            }
        }
        [void]$sha.TransformFinalBlock((New-Object byte[] 0), 0, 0)
        ([BitConverter]::ToString($sha.Hash)).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Remove-ExtensionSyncDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$AllowedParent,
        [Parameter(Mandatory = $true)][string]$ExpectedLeafPrefix
    )

    if (!(Test-Path -LiteralPath $Path -PathType Container)) { return }
    $parent = [IO.Path]::GetFullPath($AllowedParent).TrimEnd('\')
    $resolved = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    $leaf = Split-Path -Leaf $resolved
    if ((Split-Path -Parent $resolved) -ne $parent -or !$leaf.StartsWith($ExpectedLeafPrefix, [StringComparison]::Ordinal)) {
        throw "Refusing to remove an unexpected extension-sync directory: $resolved"
    }
    [IO.Directory]::Delete('\\?\' + $resolved, $true)
}

function Copy-ExtensionAtomically {
    param(
        [Parameter(Mandatory = $true)]$Definition,
        [Parameter(Mandatory = $true)][string]$Target,
        [Parameter(Mandatory = $true)][string]$ExpectedSourceHash
    )

    $parent = [IO.Path]::GetFullPath((Split-Path -Parent $Target)).TrimEnd('\')
    $targetName = Split-Path -Leaf $Target
    $temporaryName = ".$targetName.ab-sync-$([Guid]::NewGuid().ToString('N'))"
    $backupName = ".$targetName.ab-backup-$([Guid]::NewGuid().ToString('N'))"
    $temporary = Join-Path $parent $temporaryName
    $backup = Join-Path $parent $backupName
    $targetMoved = $false
    try {
        Copy-Item -LiteralPath $Target -Destination $temporary -Recurse
        foreach ($file in $Definition.Files) {
            Copy-Item -LiteralPath (Join-Path $Definition.Source $file) -Destination (Join-Path $temporary $file) -Force
        }
        $temporaryId = Get-ChromiumExtensionId -ManifestPath (Join-Path $temporary 'manifest.json')
        if ($temporaryId -ne $Definition.Id) { throw "Extension ID changed while staging $($Definition.Label)." }
        $temporaryHash = Get-RequiredContentHash -Directory $temporary -Files $Definition.Files
        if ($temporaryHash -cne $ExpectedSourceHash) { throw "Staged content checksum mismatch for $($Definition.Label)." }

        Move-Item -LiteralPath $Target -Destination $backup
        $targetMoved = $true
        Move-Item -LiteralPath $temporary -Destination $Target
        $installedHash = Get-RequiredContentHash -Directory $Target -Files $Definition.Files
        if ($installedHash -cne $ExpectedSourceHash) { throw "Installed content checksum mismatch for $($Definition.Label)." }
        Remove-ExtensionSyncDirectory -Path $backup -AllowedParent $parent -ExpectedLeafPrefix ".$targetName.ab-backup-"
        $targetMoved = $false
    } catch {
        if ($targetMoved -and (Test-Path -LiteralPath $backup -PathType Container)) {
            if (Test-Path -LiteralPath $Target -PathType Container) {
                Remove-ExtensionSyncDirectory -Path $Target -AllowedParent $parent -ExpectedLeafPrefix $targetName
            }
            Move-Item -LiteralPath $backup -Destination $Target
            $targetMoved = $false
        }
        throw
    } finally {
        if (Test-Path -LiteralPath $temporary -PathType Container) {
            Remove-ExtensionSyncDirectory -Path $temporary -AllowedParent $parent -ExpectedLeafPrefix ".$targetName.ab-sync-"
        }
        if (!$targetMoved -and (Test-Path -LiteralPath $backup -PathType Container)) {
            Remove-ExtensionSyncDirectory -Path $backup -AllowedParent $parent -ExpectedLeafPrefix ".$targetName.ab-backup-"
        }
    }
}

if (!$UserExtensionsRoot -or $UserExtensionsRoot.Count -eq 0) {
    $UserExtensionsRoot = @(
        $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.gologin\extensions\user-extensions' }),
        $(if ($env:APPDATA) { Join-Path $env:APPDATA 'Gologin\extensions\user-extensions' }),
        $(if ($env:APPDATA) { Join-Path $env:APPDATA 'GoLogin\extensions\user-extensions' })
    )
}
$roots = @($UserExtensionsRoot | Where-Object {
    ![string]::IsNullOrWhiteSpace($_) -and (Test-Path -LiteralPath $_ -PathType Container)
} | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\') } | Sort-Object -Unique)
if ($roots.Count -eq 0) { throw 'No GoLogin user-extensions directory was found. Sign in and wait for profile synchronization first.' }

$definitions = Get-SyncDefinitions
$summary = New-Object 'Collections.Generic.List[object]'
foreach ($definition in $definitions) {
    foreach ($file in $definition.Files) {
        if (!(Test-Path -LiteralPath (Join-Path $definition.Source $file) -PathType Leaf)) {
            throw "Required source extension file is missing: $($definition.Source)\$file"
        }
    }
    $sourceId = Get-ChromiumExtensionId -ManifestPath (Join-Path $definition.Source 'manifest.json')
    if ($sourceId -ne $definition.Id) { throw "Unexpected source extension ID for $($definition.Label): $sourceId" }
    $sourceHash = Get-RequiredContentHash -Directory $definition.Source -Files $definition.Files
    $targets = New-Object 'Collections.Generic.List[object]'
    foreach ($root in $roots) {
        foreach ($directory in (Get-ChildItem -LiteralPath $root -Directory -Force -ErrorAction SilentlyContinue)) {
            $manifest = Join-Path $directory.FullName 'manifest.json'
            if (!(Test-Path -LiteralPath $manifest -PathType Leaf)) { continue }
            try {
                $manifestData = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
                $installedId = Get-ChromiumExtensionId -ManifestPath $manifest
                $installedName = [string]$manifestData.name
                $legacyNameMatch =
                    ![string]::IsNullOrWhiteSpace([string]$definition.LegacyNamePattern) -and
                    $installedName -match [string]$definition.LegacyNamePattern
                if ($installedId -eq $definition.Id -or $legacyNameMatch) {
                    $targets.Add([pscustomobject]@{
                        Path = $directory.FullName
                        PreviousId = $installedId
                        LegacyId = ($installedId -ne $definition.Id)
                    })
                }
            } catch {
                # Malformed unrelated extension copies are ignored.
            }
        }
    }

    $updated = 0
    $current = 0
    $legacyMigrated = 0
    foreach ($target in $targets) {
        $installedHash = Get-RequiredContentHash -Directory $target.Path -Files $definition.Files
        if ($installedHash -ceq $sourceHash) {
            $current += 1
            continue
        }
        Copy-ExtensionAtomically -Definition $definition -Target $target.Path -ExpectedSourceHash $sourceHash
        $updated += 1
        if ($target.LegacyId) { $legacyMigrated += 1 }
    }
    foreach ($target in $targets) {
        $installedId = Get-ChromiumExtensionId -ManifestPath (Join-Path $target.Path 'manifest.json')
        $installedHash = Get-RequiredContentHash -Directory $target.Path -Files $definition.Files
        if ($installedId -ne $definition.Id -or $installedHash -cne $sourceHash) {
            throw "Post-sync verification failed for $($definition.Label): $($target.Path)"
        }
    }
    $summary.Add([pscustomobject]@{
        Label = $definition.Label
        Id = $definition.Id
        Found = $targets.Count
        Updated = $updated
        AlreadyCurrent = $current
        LegacyMigrated = $legacyMigrated
    })
    Write-Host "$($definition.Label): $($targets.Count) copy/copies; $updated updated; $current already current; $legacyMigrated legacy ID copy/copies migrated."
}

if ($RequireBoth) {
    foreach ($result in $summary) {
        if ($result.Found -eq 0) {
            throw "$($result.Label) was not found in synchronized GoLogin profiles. Wait for GoLogin profile sync and run this installer again."
        }
    }
}

Write-Host 'GoLogin extension synchronization completed successfully.' -ForegroundColor Green
