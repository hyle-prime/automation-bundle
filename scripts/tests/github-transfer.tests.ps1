$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\GitHubTransfer.Common.ps1')
function Assert-True([bool]$Condition, [string]$Message) { if (!$Condition) { throw $Message } }
function Assert-Fails([scriptblock]$Action) { $failed = $false; try { & $Action | Out-Null } catch { $failed = $true }; Assert-True $failed 'Expected failure.' }
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('ABGithubTransfer-' + [Guid]::NewGuid().ToString('N'))
$script:downloadCalls = 0
$script:downloadMode = 'success'
$script:payload = [Text.Encoding]::UTF8.GetBytes('fake encrypted fixture bytes')
$sha = [Security.Cryptography.SHA256]::Create()
try { $expectedHash = ([BitConverter]::ToString($sha.ComputeHash($script:payload))).Replace('-', '') } finally { $sha.Dispose() }
function Invoke-WebRequest {
    param($Uri, $OutFile, [switch]$UseBasicParsing, $TimeoutSec, $ErrorAction)
    $script:downloadCalls++
    Assert-True ($TimeoutSec -gt 0 -and $TimeoutSec -le 600) 'Network timeout must be bounded.'
    [IO.File]::WriteAllBytes($OutFile, $script:payload)
    if ($script:downloadMode -eq 'partial') { throw 'fixture network failure' }
    if ($script:downloadMode -eq 'race') { [IO.File]::WriteAllText((Join-Path (Split-Path -Parent $OutFile) 'private-state.saf'), 'concurrent-state') }
}
function New-Fixture([string]$Name, [string]$Hash = $expectedHash, [string]$Url = 'https://github.com/hyle-prime/automation-bundle/releases/download/v17-20261208/private-state.saf') {
    $path = Join-Path $testRoot $Name
    New-Item -ItemType Directory -Path $path -Force | Out-Null
    $descriptor = @{ schemaVersion = 1; downloadUrl = $Url; sha256 = $Hash } | ConvertTo-Json
    [IO.File]::WriteAllText((Join-Path $path 'github-transfer-state.json'), $descriptor)
    return $path
}
try {
    $root = New-Fixture 'path with spaces'
    $result = Initialize-GitHubTransferState -BundleRoot $root
    Assert-True ([IO.File]::ReadAllText($result) -eq [Text.Encoding]::UTF8.GetString($script:payload)) 'Successful download differs.'
    $calls = $script:downloadCalls
    [IO.File]::WriteAllText($result, 'existing-state')
    $cached = Initialize-GitHubTransferState -BundleRoot $root
    Assert-True ($script:downloadCalls -eq $calls) 'Existing state was downloaded again.'
    Assert-True ([IO.File]::ReadAllText($cached) -eq 'existing-state') 'Existing state was overwritten.'
    $badHash = New-Fixture 'bad-hash' ('0' * 64)
    Assert-Fails { Initialize-GitHubTransferState -BundleRoot $badHash }
    Assert-True (!(Test-Path -LiteralPath (Join-Path $badHash 'migration\private-state.saf'))) 'Bad hash became installed.'
    Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $badHash 'migration') -Force).Count -eq 0) 'Bad hash left a partial file.'
    foreach ($url in @('http://github.com/hyle-prime/automation-bundle/releases/download/v17/private-state.saf', 'https://evil.test/file', 'https://github.com/hyle-prime/automation-bundle/releases/latest/download/private-state.saf', 'https://github.com/other/repo/releases/download/v17/private-state.saf')) {
        $root = New-Fixture ([Guid]::NewGuid().ToString('N')) $expectedHash $url
        $calls = $script:downloadCalls
        Assert-Fails { Initialize-GitHubTransferState -BundleRoot $root }
        Assert-True ($script:downloadCalls -eq $calls) 'Invalid URL triggered a request.'
    }
    $root = New-Fixture 'partial'; $script:downloadMode = 'partial'
    Assert-Fails { Initialize-GitHubTransferState -BundleRoot $root }
    Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $root 'migration') -Force).Count -eq 0) 'Network failure left a partial file.'
    $root = New-Fixture 'race'; $script:downloadMode = 'race'
    Assert-Fails { Initialize-GitHubTransferState -BundleRoot $root }
    Assert-True ([IO.File]::ReadAllText((Join-Path $root 'migration\private-state.saf')) -eq 'concurrent-state') 'Concurrent state was overwritten.'
    Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $root 'migration') -Force).Count -eq 1) 'Race left a partial file.'
    Write-Host 'PASS GitHub encrypted-state download, checksum, cache, URL restrictions, partial cleanup, and concurrent destination preservation'
} finally {
    $resolved = [IO.Path]::GetFullPath($testRoot)
    $prefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if ($resolved.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolved).StartsWith('ABGithubTransfer-') -and (Test-Path -LiteralPath $resolved)) { Remove-Item -LiteralPath $resolved -Recurse -Force }
}
