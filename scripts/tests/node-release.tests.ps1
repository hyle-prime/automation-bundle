$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot '..\Bundle.Common.ps1')

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (!$Condition) { throw $Message }
}

$fixture = @(
    [pscustomobject]@{
        version = 'v26.7.0'
        lts = $false
        files = @('win-x64-msi')
    },
    [pscustomobject]@{
        version = 'v22.23.2'
        lts = 'Jod'
        files = @('win-x64-msi')
    },
    [pscustomobject]@{
        version = 'v24.19.0'
        lts = 'Krypton'
        files = @('win-x64-msi')
    },
    [pscustomobject]@{
        version = 'v24.18.1'
        lts = 'Krypton'
        files = @('win-x64-zip')
    }
)

$nestedPowerShell51Shape = ,$fixture
$selected = Select-NodeLtsWindowsX64Release -ReleaseIndex $nestedPowerShell51Shape
Assert-True ($null -ne $selected) 'A supported Node.js LTS Windows x64 MSI release was not selected.'
Assert-True ([string]$selected.version -eq 'v24.19.0') "Expected the newest supported LTS MSI release; found $($selected.version)."

$noInstaller = Select-NodeLtsWindowsX64Release -ReleaseIndex @(
    [pscustomobject]@{ version = 'v24.19.0'; lts = 'Krypton'; files = @('win-x64-zip') },
    [pscustomobject]@{ version = 'v26.7.0'; lts = $false; files = @('win-x64-msi') }
)
Assert-True ($null -eq $noInstaller) 'The selector accepted a non-LTS release or a release without an x64 MSI.'

$hashFixture = Join-Path ([IO.Path]::GetTempPath()) ("ABHashTest-" + [Guid]::NewGuid().ToString('N') + '.txt')
try {
    [IO.File]::WriteAllText($hashFixture, 'portable hash test', (New-Object Text.UTF8Encoding($false)))
    $actualHash = Get-FileSha256Hex -Path $hashFixture
    Assert-True ($actualHash -ceq '3f6f23afbda5a5bbc80ba8f166836ed86ac97414349a0c66effde6da102486b9') 'The module-independent SHA-256 helper returned an unexpected digest.'
    $unsignedTrust = Get-WindowsAuthenticodeInfo -Path $hashFixture
    Assert-True (!$unsignedTrust.IsValid) 'The Windows trust helper accepted an unsigned file.'
} finally {
    if (Test-Path -LiteralPath $hashFixture -PathType Leaf) { Remove-Item -LiteralPath $hashFixture -Force }
}

Write-Host 'PASS Node.js LTS selection plus module-independent SHA-256 and Authenticode validation.'
