[CmdletBinding()]
param(
    [string]$SourceUzbekistan,
    [string]$SourceGoLogin,
    [string]$SourceChkrr,
    [string]$OutputDirectory,
    [Security.SecureString]$Password,
    [switch]$SkipBundleValidation
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Bundle.Common.ps1')
. (Join-Path $PSScriptRoot 'Migration.Common.ps1')
$layout = Get-BundleLayout -ScriptsDirectory $PSScriptRoot

function Write-Step {
    param([string]$Message)
    Write-Host "`n== $Message ==" -ForegroundColor Cyan
}

function Resolve-SourceModule {
    param(
        [string]$ExplicitPath,
        [Parameter(Mandatory = $true)][string[]]$Candidates,
        [Parameter(Mandatory = $true)][string]$Marker,
        [Parameter(Mandatory = $true)][string]$Label
    )

    $all = @()
    if (![string]::IsNullOrWhiteSpace($ExplicitPath)) { $all += $ExplicitPath }
    $all += $Candidates
    foreach ($candidate in @($all | Where-Object { ![string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique)) {
        try { $resolved = [IO.Path]::GetFullPath($candidate) } catch { continue }
        if ((Test-Path -LiteralPath $resolved -PathType Container) -and
            (Test-Path -LiteralPath (Join-Path $resolved $Marker) -PathType Leaf)) {
            return $resolved
        }
    }
    throw "$Label source could not be located. Pass its path explicitly to create-transfer-package.ps1."
}

function Assert-EnvSecretFile {
    param([Parameter(Mandatory = $true)][string]$Path)

    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Proxy secret file is missing: $Path"
    }
    $hasProxyKey = $false
    foreach ($line in (Get-Content -LiteralPath $Path)) {
        if ($line -match '^\s*(CLIPROXY_KEY|NOVPROXY_KEY)\s*=\s*(.+?)\s*$') {
            $value = $Matches[2].Trim().Trim('"').Trim("'")
            if (![string]::IsNullOrWhiteSpace($value)) { $hasProxyKey = $true }
        }
    }
    if (!$hasProxyKey) { throw 'The discovered .env.local has no non-empty CLIPROXY_KEY or NOVPROXY_KEY.' }
}

function Assert-GoogleSheetSecretFile {
    param([Parameter(Mandatory = $true)][string]$Path)

    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Google Sheet status secret file is missing: $Path"
    }
    try { $config = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json }
    catch { throw 'google_sheet_status_config.json is invalid JSON.' }
    if ([string]::IsNullOrWhiteSpace([string]$config.webAppUrl) -or
        [string]$config.webAppUrl -match 'REPLACE_|PLACEHOLDER|CHANGEME') {
        throw 'google_sheet_status_config.json has no configured webAppUrl.'
    }
    if ([string]::IsNullOrWhiteSpace([string]$config.sharedSecret) -or
        [string]$config.sharedSecret -match 'REPLACE_|PLACEHOLDER|CHANGEME') {
        throw 'google_sheet_status_config.json has no configured sharedSecret.'
    }
}

function Add-SourceRecord {
    param(
        [Parameter(Mandatory = $true)][AllowEmptyCollection()][Collections.Generic.List[object]]$Records,
        [Parameter(Mandatory = $true)][string]$Id,
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$Required
    )

    $bytes = Read-StableMigrationFile -Path $Path
    if ($null -eq $bytes) {
        if ($Required) { throw "Required migration state is missing: $Path" }
        return
    }
    try {
        $Records.Add((New-MigrationFileRecord -Id $Id -Bytes $bytes))
    } finally {
        [Array]::Clear($bytes, 0, $bytes.Length)
    }
}

function Get-PrivateSourceDefinitions {
    param(
        [Parameter(Mandatory = $true)][string]$Uzbekistan,
        [Parameter(Mandatory = $true)][string]$GoLogin,
        [Parameter(Mandatory = $true)][string]$Chkrr
    )

    $localState = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'GoLogin UI Automation' } else { '' }
    $studentState = if ($env:APPDATA) { Join-Path $env:APPDATA 'gologin-ui-automation\student-verification' } else { '' }
    @(
        [pscustomobject]@{ Id = 'bundle.gologin.envLocal'; Path = Join-Path $GoLogin '.env.local'; Required = $true },
        [pscustomobject]@{ Id = 'bundle.gologin.accountInput'; Path = Join-Path $GoLogin 'test.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.sheetConfig'; Path = Join-Path $Uzbekistan 'google_sheet_status_config.json'; Required = $true },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.studentInfo'; Path = Join-Path $Uzbekistan 'Student_info.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.outlookPool'; Path = Join-Path $Uzbekistan 'kho_outlook.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.batchEpoch'; Path = Join-Path $Uzbekistan '.uz_batch_epoch'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.uzbekistanData'; Path = Join-Path $Uzbekistan 'UZBEKISTAN.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.addressProvenance'; Path = Join-Path $Uzbekistan 'address_pattern_log.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.attemptEvents'; Path = Join-Path $Uzbekistan 'attempt_events.jsonl'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.attemptHmacKey'; Path = Join-Path $Uzbekistan '.attempt_hmac_key'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.uzbekistanCards'; Path = Join-Path $Uzbekistan 'UZBEKISTAN_card.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.successCards'; Path = Join-Path $Uzbekistan 'success_card.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.amexCards'; Path = Join-Path $Uzbekistan 'Amex_card.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.fallback'; Path = Join-Path $Uzbekistan 'fall_back.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.myanmarData'; Path = Join-Path $Uzbekistan 'Myanmar.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.myanmarCards'; Path = Join-Path $Uzbekistan 'Myanmar_card.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.myanmarCardVariants'; Path = Join-Path $Uzbekistan 'Myanmar_card_variants.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.singaporeData'; Path = Join-Path $Uzbekistan 'Singapore.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.singaporeCards'; Path = Join-Path $Uzbekistan 'Singapore_card.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.thailandData'; Path = Join-Path $Uzbekistan 'Thailand.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.thailandCards'; Path = Join-Path $Uzbekistan 'Thailand_card.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.uzbekistan.uzbekistanCardsV8'; Path = Join-Path $Uzbekistan 'UZBEKISTAN_card_v8.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.chkrr.results'; Path = Join-Path $Chkrr 'chrome-extension-project\results.txt'; Required = $false },
        [pscustomobject]@{ Id = 'bundle.linkPay.results'; Path = Join-Path (Split-Path -Parent $Uzbekistan) 'Link_pay\link_result.txt'; Required = $false },
        [pscustomobject]@{ Id = 'app.studentExtensionConfig'; Path = Join-Path $studentState 'extension-config.json'; Required = $false },
        [pscustomobject]@{ Id = 'local.accountAssignmentSecret'; Path = Join-Path $localState 'account-assignment-secret.json'; Required = $false },
        [pscustomobject]@{ Id = 'local.accountAssignments'; Path = Join-Path $localState 'account-assignments.json'; Required = $false },
        [pscustomobject]@{ Id = 'local.observedFingerprints'; Path = Join-Path $localState 'observed-fingerprints.json'; Required = $false },
        [pscustomobject]@{ Id = 'local.profileCreationAttempts'; Path = Join-Path $localState 'profile-creation-attempts.json'; Required = $false }
    )
}

function Remove-StagedPrivateFiles {
    param(
        [Parameter(Mandatory = $true)][string]$StagingRoot,
        [Parameter(Mandatory = $true)]$TargetMap
    )

    $rootPrefix = [IO.Path]::GetFullPath($StagingRoot).TrimEnd('\') + '\'
    foreach ($target in $TargetMap.Values) {
        $destination = [string]$target.Path
        if (![IO.Path]::GetFullPath($destination).StartsWith([IO.Path]::GetFullPath($layout.Root).TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
            continue
        }
        $relative = $destination.Substring([IO.Path]::GetFullPath($layout.Root).TrimEnd('\').Length).TrimStart('\')
        $staged = [IO.Path]::GetFullPath((Join-Path $StagingRoot $relative))
        if (!$staged.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing to scrub a path outside the staging root: $staged"
        }
        if (Test-Path -LiteralPath $staged -PathType Leaf) { Remove-Item -LiteralPath $staged -Force }
    }
}

Write-Step 'Locate current-machine sources'
$bundleParent = Split-Path -Parent $layout.Root
$SourceUzbekistan = Resolve-SourceModule -ExplicitPath $SourceUzbekistan -Candidates @(
    (Join-Path $bundleParent 'Uzebekistan'),
    $layout.Uzbekistan
) -Marker 'manifest.json' -Label 'Uzebekistan'
$SourceChkrr = Resolve-SourceModule -ExplicitPath $SourceChkrr -Candidates @(
    (Join-Path $bundleParent 'chkrr'),
    (Split-Path -Parent $layout.Chkrr)
) -Marker 'chrome-extension-project\manifest.json' -Label 'chkrr'
$SourceGoLogin = Resolve-SourceModule -ExplicitPath $SourceGoLogin -Candidates @(
    $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE 'Downloads\gologin-ui-automation' }),
    (Join-Path $bundleParent 'gologin-ui-automation'),
    $layout.GoLogin
) -Marker 'package.json' -Label 'gologin-ui-automation'

$envSecretPath = Join-Path $SourceGoLogin '.env.local'
$sheetSecretPath = Join-Path $SourceUzbekistan 'google_sheet_status_config.json'
Assert-EnvSecretFile -Path $envSecretPath
Assert-GoogleSheetSecretFile -Path $sheetSecretPath
Write-Host 'Proxy secret source: configured (value hidden)'
Write-Host 'Google Sheet source: configured (value hidden)'

if (!$SkipBundleValidation) {
    Write-Step 'Validate and prepare the portable bundle'
    $setup = Join-Path $PSScriptRoot 'setup-new-machine.ps1'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $setup -SkipRegistry
    if ($LASTEXITCODE -ne 0) { throw "Bundle validation failed with exit code $LASTEXITCODE." }
}

Write-Step 'Capture private state'
if (!$Password) { $Password = Read-NewMigrationPassword }
$records = New-Object 'Collections.Generic.List[object]'
$sourceDefinitions = Get-PrivateSourceDefinitions -Uzbekistan $SourceUzbekistan -GoLogin $SourceGoLogin -Chkrr $SourceChkrr
foreach ($definition in $sourceDefinitions) {
    Add-SourceRecord -Records $records -Id $definition.Id -Path $definition.Path -Required:([bool]$definition.Required)
}
# Older installations store this key in the user environment instead of a
# bundle-local file. Capture it only inside the encrypted transfer payload.
if (@($records | Where-Object { $_.id -eq 'bundle.uzbekistan.attemptHmacKey' }).Count -eq 0) {
    $attemptKey = [Environment]::GetEnvironmentVariable('ATTEMPT_EVENTS_HMAC_KEY', 'Process')
    if ([string]::IsNullOrWhiteSpace($attemptKey)) {
        $attemptKey = [Environment]::GetEnvironmentVariable('ATTEMPT_EVENTS_HMAC_KEY', 'User')
    }
    if (![string]::IsNullOrWhiteSpace($attemptKey)) {
        $attemptKeyBytes = [Text.Encoding]::UTF8.GetBytes($attemptKey)
        try { $records.Add((New-MigrationFileRecord -Id 'bundle.uzbekistan.attemptHmacKey' -Bytes $attemptKeyBytes)) }
        finally { [Array]::Clear($attemptKeyBytes, 0, $attemptKeyBytes.Length); $attemptKey = $null }
    }
}
$addressDataPresent = @($records | Where-Object { $_.id -eq 'bundle.uzbekistan.uzbekistanData' }).Count -eq 1
$addressProvenancePresent = @($records | Where-Object { $_.id -eq 'bundle.uzbekistan.addressProvenance' }).Count -eq 1
if ($addressDataPresent -ne $addressProvenancePresent) {
    throw 'Uzbekistan address state is incomplete; UZBEKISTAN.txt and address_pattern_log.txt must exist together.'
}
$assignmentSecretPresent = @($records | Where-Object { $_.id -eq 'local.accountAssignmentSecret' }).Count -eq 1
$assignmentLedgerPresent = @($records | Where-Object { $_.id -eq 'local.accountAssignments' }).Count -eq 1
if ($assignmentSecretPresent -ne $assignmentLedgerPresent) {
    throw 'Account assignment state is incomplete; both the secret and ledger must exist together.'
}

$electronSettings = $null
$settingsPath = if ($env:APPDATA) { Join-Path $env:APPDATA 'gologin-ui-automation\settings.json' } else { $null }
if ($settingsPath -and (Test-Path -LiteralPath $settingsPath -PathType Leaf)) {
    $electron = Join-Path $layout.GoLogin 'node_modules\electron\dist\electron.exe'
    $helper = Join-Path $PSScriptRoot 'electron-settings-migration.mjs'
    $settingsJson = Invoke-ElectronSettingsMigration -Mode export -ElectronExecutable $electron -HelperScript $helper -SettingsPath $settingsPath
    $electronSettings = $settingsJson | ConvertFrom-Json
    foreach ($pathField in @('screenshotFolder', 'logFolder')) {
        if ($electronSettings.settings.PSObject.Properties.Name -contains $pathField) {
            $value = [string]$electronSettings.settings.$pathField
            if (![string]::IsNullOrWhiteSpace($value) -and [IO.Path]::IsPathRooted($value)) {
                $electronSettings.settings.$pathField = if ($pathField -eq 'screenshotFolder') { 'screenshots' } else { 'logs' }
            }
        }
    }
}

$payload = [ordered]@{
    schemaVersion = 1
    createdAtUtc = [DateTime]::UtcNow.ToString('o')
    files = $records.ToArray()
    electronSettings = $electronSettings
}
Test-MigrationPayloadRecords -Payload ([pscustomobject]$payload) | Out-Null

Write-Step 'Create clean transfer folder'
if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    $OutputDirectory = [Environment]::GetFolderPath('DesktopDirectory')
}
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
if (!(Test-Path -LiteralPath $OutputDirectory -PathType Container)) {
    New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$transferRoot = Join-Path $OutputDirectory "AutomationBundle-Transfer-$stamp"
if (Test-Path -LiteralPath $transferRoot) { throw "Transfer output already exists: $transferRoot" }
New-Item -ItemType Directory -Path $transferRoot | Out-Null

$excludedDirectories = @('.git', '.venv', '.pytest_cache', 'node_modules', 'out', 'dist', 'logs', 'artifacts', '__pycache__', 'migration')
$excludedFiles = @(
    '.env.local', 'test.txt', 'google_sheet_status_config.json', 'manifest_key.pem',
    'stripe_autofill_native_host.json', 'gla_chatgpt_native_relay.json',
    '.uz_batch_epoch', '.attempt_hmac_key', 'UZBEKISTAN.txt', 'UZBEKISTAN_card.txt', 'success_card.txt', 'Student_info.txt', 'kho_outlook.txt',
    'Amex_card.txt', 'fall_back.txt', 'Myanmar.txt', 'Myanmar_card.txt', 'Myanmar_card_variants.txt',
    'Singapore.txt', 'Singapore_card.txt', 'Thailand.txt', 'Thailand_card.txt', 'UZBEKISTAN_card_v8.txt',
    'results.txt', 'address_pattern_log.txt', 'attempt_events.jsonl', 'link_result.txt', '*.log', '*.tmp', '*.bak', '*.pfx', '*.key'
)
$robocopyArguments = @($layout.Root, $transferRoot, '/E', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XD') +
    $excludedDirectories + @('/XF') + $excludedFiles
& robocopy.exe @robocopyArguments | Out-Null
$robocopyCode = $LASTEXITCODE
if ($robocopyCode -ge 8) { throw "Could not stage the portable bundle (robocopy exit code $robocopyCode)." }

$targetMap = Get-MigrationTargetMap -Layout $layout -AppData $env:APPDATA -LocalAppData $env:LOCALAPPDATA
Remove-StagedPrivateFiles -StagingRoot $transferRoot -TargetMap $targetMap
$migrationDirectory = Join-Path $transferRoot 'migration'
New-Item -ItemType Directory -Path $migrationDirectory | Out-Null
$encryptedState = Join-Path $migrationDirectory 'private-state.saf'
Protect-MigrationPayload -Payload $payload -Password $Password -Destination $encryptedState

$manifest = [ordered]@{
    schemaVersion = 1
    createdAtUtc = [DateTime]::UtcNow.ToString('o')
    encryptedState = 'migration/private-state.saf'
    stateRecordCount = $records.Count
    requirements = [ordered]@{
        operatingSystem = 'Windows 10/11 x64'
        internetDuringInstall = $true
        node = '20+'
        python = '3.10+'
    }
}
$utf8 = New-Object Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $transferRoot 'transfer-manifest.json'), ($manifest | ConvertTo-Json -Depth 6), $utf8)

foreach ($required in @(
    (Join-Path $transferRoot 'INSTALL-ON-NEW-MACHINE.cmd'),
    (Join-Path $transferRoot 'scripts\install-on-new-machine.ps1'),
    (Join-Path $transferRoot 'Uzebekistan\stripe_autofill_native_host.exe'),
    (Join-Path $transferRoot 'gologin-ui-automation\extensions\chatgpt-login-helper\native-host\gla_chatgpt_native_relay.exe'),
    $encryptedState
)) {
    if (!(Test-Path -LiteralPath $required -PathType Leaf)) { throw "Transfer package is incomplete: $required" }
}

$stagedPrivatePaths = @(
    (Join-Path $transferRoot 'gologin-ui-automation\.env.local'),
    (Join-Path $transferRoot 'Uzebekistan\google_sheet_status_config.json'),
    (Join-Path $transferRoot 'Uzebekistan\Student_info.txt'),
    (Join-Path $transferRoot 'Uzebekistan\kho_outlook.txt'),
    (Join-Path $transferRoot 'Uzebekistan\UZBEKISTAN.txt'),
    (Join-Path $transferRoot 'Uzebekistan\address_pattern_log.txt'),
    (Join-Path $transferRoot 'Uzebekistan\attempt_events.jsonl'),
    (Join-Path $transferRoot 'Uzebekistan\.attempt_hmac_key'),
    (Join-Path $transferRoot 'Link_pay\link_result.txt'),
    (Join-Path $transferRoot 'chkrr\chrome-extension-project\results.txt')
)
foreach ($privatePath in $stagedPrivatePaths) {
    if (Test-Path -LiteralPath $privatePath -PathType Leaf) {
        throw "A private plaintext file leaked into the transfer folder: $privatePath"
    }
}

$zipPath = "$transferRoot.zip"
Compress-Archive -LiteralPath $transferRoot -DestinationPath $zipPath -CompressionLevel Optimal
if (!(Test-Path -LiteralPath $zipPath -PathType Leaf)) { throw 'Transfer ZIP creation failed.' }

Write-Host "`nTransfer package created successfully." -ForegroundColor Green
Write-Host "Folder: $transferRoot"
Write-Host "ZIP   : $zipPath"
Write-Host "Private state records: $($records.Count) (encrypted; values were never displayed)"
Write-Host 'Keep the transfer password separate from the ZIP. Extract the ZIP before running the installer.' -ForegroundColor Yellow
