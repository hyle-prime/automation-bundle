$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$scripts = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$bundleRoot = [IO.Path]::GetFullPath((Join-Path $scripts '..'))
. (Join-Path $scripts 'Bundle.Common.ps1')
. (Join-Path $scripts 'Migration.Common.ps1')

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (!$Condition) { throw $Message }
}

function Write-Utf8TestFile {
    param([string]$Path, [string]$Content)
    $parent = Split-Path -Parent $Path
    if (!(Test-Path -LiteralPath $parent -PathType Container)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $utf8 = New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($Path, $Content, $utf8)
}

function New-TestSecureString {
    param([Parameter(Mandatory = $true)][string]$PlainText)

    $secure = New-Object Security.SecureString
    foreach ($character in $PlainText.ToCharArray()) { $secure.AppendChar($character) }
    $secure.MakeReadOnly()
    return $secure
}

$testRoot = Join-Path ([IO.Path]::GetTempPath()) ("ABMTest " + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $testRoot | Out-Null
$safeStorageTempCountBefore = @(Get-ChildItem -LiteralPath ([IO.Path]::GetTempPath()) -Directory -Filter 'automation-bundle-safe-storage-*' -ErrorAction SilentlyContinue).Count
$previousAppData = $env:APPDATA
$previousLocalAppData = $env:LOCALAPPDATA
$previousAttemptHmacKey = $env:ATTEMPT_EVENTS_HMAC_KEY
try {
    $sourceUzbekistan = Join-Path $testRoot 'Old Machine Sources\Uzebekistan'
    $sourceGoLogin = Join-Path $testRoot 'Old Machine Sources\gologin-ui-automation'
    $sourceChkrr = Join-Path $testRoot 'Old Machine Sources\chkrr'
    $fakeAppData = Join-Path $testRoot 'Old Machine AppData\Roaming'
    $fakeLocalAppData = Join-Path $testRoot 'Old Machine AppData\Local'
    $output = Join-Path $testRoot 'Transfer Output With Spaces'
    foreach ($directory in @($sourceUzbekistan, $sourceGoLogin, (Join-Path $sourceChkrr 'chrome-extension-project'), $fakeAppData, $fakeLocalAppData, $output)) {
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
    }

    Write-Utf8TestFile (Join-Path $sourceUzbekistan 'manifest.json') '{"name":"fixture"}'
    Write-Utf8TestFile (Join-Path $sourceUzbekistan 'google_sheet_status_config.json') '{"schemaVersion":1,"enabled":true,"webAppUrl":"https://example.test/fake-sheet","sharedSecret":"fake-sheet-secret-sentinel"}'
    Write-Utf8TestFile (Join-Path $sourceUzbekistan 'UZBEKISTAN.txt') 'fake-private-data-sentinel'
    Write-Utf8TestFile (Join-Path $sourceUzbekistan 'address_pattern_log.txt') 'fake-provenance-sentinel'
    Write-Utf8TestFile (Join-Path $sourceUzbekistan 'Student_info.txt') 'fake-student-sentinel'
    Write-Utf8TestFile (Join-Path $sourceUzbekistan 'kho_outlook.txt') 'fake-outlook-sentinel'
    Write-Utf8TestFile (Join-Path $sourceUzbekistan 'attempt_events.jsonl') '{"fixture":"fake-attempt-sentinel"}'
    Write-Utf8TestFile (Join-Path $sourceUzbekistan '.attempt_hmac_key') 'fake-attempt-file-key-sentinel'
    $env:ATTEMPT_EVENTS_HMAC_KEY = 'fake-attempt-env-key-sentinel'
    Write-Utf8TestFile (Join-Path (Split-Path -Parent $sourceUzbekistan) 'Link_pay\link_result.txt') 'fake-link-result-sentinel'
    Write-Utf8TestFile (Join-Path $fakeAppData 'gologin-ui-automation\student-verification\extension-config.json') '{"path":"C:\\old-machine\\Student_info.txt"}'
    Write-Utf8TestFile (Join-Path $sourceGoLogin 'package.json') '{"name":"fixture"}'
    Write-Utf8TestFile (Join-Path $sourceGoLogin '.env.local') 'CLIPROXY_KEY=fake-proxy-secret-sentinel'
    Write-Utf8TestFile (Join-Path $sourceChkrr 'chrome-extension-project\manifest.json') '{"name":"fixture"}'
    Write-Utf8TestFile (Join-Path $sourceChkrr 'chrome-extension-project\results.txt') 'fake-card-result-sentinel'
    $stateDirectory = Join-Path $fakeLocalAppData 'GoLogin UI Automation'
    Write-Utf8TestFile (Join-Path $stateDirectory 'account-assignment-secret.json') '{"version":1,"secret":"fake-assignment-secret"}'
    Write-Utf8TestFile (Join-Path $stateDirectory 'account-assignments.json') '{"version":1,"assignments":{}}'

    $electron = Join-Path $bundleRoot 'gologin-ui-automation\node_modules\electron\dist\electron.exe'
    $helper = Join-Path $scripts 'electron-settings-migration.mjs'
    $sourceSettings = Join-Path $fakeAppData 'gologin-ui-automation\settings.json'
    $settingsPayload = [ordered]@{
        schemaVersion = 1
        settings = [ordered]@{ debugHost = '127.0.0.1'; screenshotFolder = 'screenshots'; logFolder = 'logs' }
        secrets = [ordered]@{ novProxyApiKey = 'fake-nov-dpapi-sentinel'; cliproxyApiKey = 'fake-clip-dpapi-sentinel' }
        studentSecrets = [ordered]@{ oauthClient = '{"clientId":"fake-client","clientSecret":"fake-student-oauth-sentinel"}'; gmailToken = '{"refreshToken":"fake-student-refresh-sentinel"}' }
    }
    $settingsInput = $settingsPayload | ConvertTo-Json -Depth 8 -Compress
    $settingsResult = Invoke-ElectronSettingsMigration -Mode import -ElectronExecutable $electron -HelperScript $helper -SettingsPath $sourceSettings -InputJson $settingsInput
    Assert-True ([bool](($settingsResult | ConvertFrom-Json).ok)) 'Electron fixture settings import failed.'
    $storedSettings = Get-Content -LiteralPath $sourceSettings -Raw
    Assert-True (!$storedSettings.Contains('fake-nov-dpapi-sentinel')) 'DPAPI fixture leaked plaintext.'

    $env:APPDATA = $fakeAppData
    $env:LOCALAPPDATA = $fakeLocalAppData
    $password = New-TestSecureString -PlainText 'fake-migration-password-1234'
    $createScript = Join-Path $scripts 'create-transfer-package.ps1'
    & $createScript -SourceUzbekistan $sourceUzbekistan -SourceGoLogin $sourceGoLogin -SourceChkrr $sourceChkrr -OutputDirectory $output -Password $password -SkipBundleValidation | Out-Null

    $transferRoots = @(Get-ChildItem -LiteralPath $output -Directory -Filter 'AutomationBundle-Transfer-*')
    Assert-True ($transferRoots.Count -eq 1) 'Expected exactly one transfer folder.'
    $transferRoot = $transferRoots[0].FullName
    Assert-True (!(Test-Path -LiteralPath (Join-Path $transferRoot 'gologin-ui-automation\python\.venv'))) 'Machine-specific Python environment leaked into transfer folder.'
    Assert-True (Test-Path -LiteralPath (Join-Path $transferRoot 'gologin-ui-automation\python\requirements-registration.txt') -PathType Leaf) 'Registration Python requirements were omitted from transfer folder.'
    $encrypted = Join-Path $transferRoot 'migration\private-state.saf'
    Assert-True (Test-Path -LiteralPath $encrypted -PathType Leaf) 'Encrypted private state was not created.'
    foreach ($plaintextPath in @(
        (Join-Path $transferRoot 'gologin-ui-automation\.env.local'),
        (Join-Path $transferRoot 'Uzebekistan\google_sheet_status_config.json'),
        (Join-Path $transferRoot 'Uzebekistan\UZBEKISTAN.txt'),
        (Join-Path $transferRoot 'Uzebekistan\address_pattern_log.txt'),
        (Join-Path $transferRoot 'Uzebekistan\Student_info.txt'),
        (Join-Path $transferRoot 'Uzebekistan\kho_outlook.txt'),
        (Join-Path $transferRoot 'Uzebekistan\attempt_events.jsonl'),
        (Join-Path $transferRoot 'Uzebekistan\.attempt_hmac_key'),
        (Join-Path $transferRoot 'Link_pay\link_result.txt'),
        (Join-Path $transferRoot 'chkrr\chrome-extension-project\results.txt')
    )) {
        Assert-True (!(Test-Path -LiteralPath $plaintextPath -PathType Leaf)) "Private plaintext leaked into transfer folder: $plaintextPath"
    }
    $encryptedText = Get-Content -LiteralPath $encrypted -Raw
    foreach ($sentinel in @('fake-proxy-secret-sentinel', 'fake-sheet-secret-sentinel', 'fake-private-data-sentinel', 'fake-provenance-sentinel', 'fake-nov-dpapi-sentinel', 'fake-student-oauth-sentinel', 'fake-student-refresh-sentinel', 'fake-student-sentinel', 'fake-outlook-sentinel', 'fake-attempt-file-key-sentinel', 'fake-attempt-env-key-sentinel')) {
        Assert-True (!$encryptedText.Contains($sentinel)) 'A plaintext sentinel appeared in the encrypted package.'
    }

    $decrypted = Unprotect-MigrationPayload -Path $encrypted -Password $password
    Test-MigrationPayloadRecords -Payload $decrypted | Out-Null
    $decryptedIds = @($decrypted.files | ForEach-Object { [string]$_.id })
    Assert-True ($decryptedIds -contains 'bundle.uzbekistan.addressProvenance') 'Address provenance was not included in encrypted migration state.'
    foreach ($id in @('bundle.uzbekistan.studentInfo', 'bundle.uzbekistan.outlookPool', 'app.studentExtensionConfig', 'bundle.uzbekistan.attemptEvents', 'bundle.uzbekistan.attemptHmacKey', 'bundle.linkPay.results')) {
        Assert-True ($decryptedIds -contains $id) "Student migration record was omitted: $id"
    }
    foreach ($expected in @(
        @{ Id = 'bundle.uzbekistan.attemptEvents'; Value = '{"fixture":"fake-attempt-sentinel"}' },
        @{ Id = 'bundle.uzbekistan.attemptHmacKey'; Value = 'fake-attempt-file-key-sentinel' },
        @{ Id = 'bundle.linkPay.results'; Value = 'fake-link-result-sentinel' }
    )) {
        $record = @($decrypted.files | Where-Object { $_.id -eq $expected.Id })[0]
        $recordBytes = Get-MigrationRecordBytes -Record $record
        try { Assert-True ([Text.Encoding]::UTF8.GetString($recordBytes) -ceq $expected.Value) 'Runtime state did not survive encrypted export.' }
        finally { [Array]::Clear($recordBytes, 0, $recordBytes.Length) }
    }
    $targetLayout = Get-BundleLayout -ScriptsDirectory (Join-Path $transferRoot 'scripts')
    $targetMap = Get-MigrationTargetMap -Layout $targetLayout -AppData $fakeAppData -LocalAppData $fakeLocalAppData
    Assert-True ($targetMap['bundle.uzbekistan.attemptHmacKey'].Path -ceq (Join-Path $transferRoot 'Uzebekistan\.attempt_hmac_key')) 'Attempt HMAC key target is not portable.'
    Assert-True ([bool]$targetMap['bundle.uzbekistan.attemptHmacKey'].Private) 'Attempt HMAC key target must be marked private.'
    # Remove only the known fixture file to exercise the process-environment
    # fallback. Both source and environment contain fake test values only.
    Remove-Item -LiteralPath (Join-Path $sourceUzbekistan '.attempt_hmac_key')
    $fallbackOutput = Join-Path $testRoot 'Environment Fallback Output'
    & $createScript -SourceUzbekistan $sourceUzbekistan -SourceGoLogin $sourceGoLogin -SourceChkrr $sourceChkrr -OutputDirectory $fallbackOutput -Password $password -SkipBundleValidation | Out-Null
    $fallbackRoot = @(Get-ChildItem -LiteralPath $fallbackOutput -Directory -Filter 'AutomationBundle-Transfer-*')[0].FullName
    $fallbackEncrypted = Join-Path $fallbackRoot 'migration\private-state.saf'
    Assert-True (!(Test-Path -LiteralPath (Join-Path $fallbackRoot 'Uzebekistan\.attempt_hmac_key'))) 'Environment HMAC key leaked to a plaintext file.'
    Assert-True (!(Get-Content -LiteralPath $fallbackEncrypted -Raw).Contains('fake-attempt-env-key-sentinel')) 'Environment HMAC key leaked into the encrypted envelope.'
    $fallbackPayload = Unprotect-MigrationPayload -Path $fallbackEncrypted -Password $password
    Test-MigrationPayloadRecords -Payload $fallbackPayload | Out-Null
    $fallbackRecord = @($fallbackPayload.files | Where-Object { $_.id -eq 'bundle.uzbekistan.attemptHmacKey' })
    Assert-True ($fallbackRecord.Count -eq 1) 'Environment HMAC fallback was not captured exactly once.'
    $fallbackBytes = Get-MigrationRecordBytes -Record $fallbackRecord[0]
    try { Assert-True ([Text.Encoding]::UTF8.GetString($fallbackBytes) -ceq 'fake-attempt-env-key-sentinel') 'Environment HMAC fallback changed value.' }
    finally { [Array]::Clear($fallbackBytes, 0, $fallbackBytes.Length) }
    Assert-True ($decrypted.electronSettings.studentSecrets.oauthClient -ceq $settingsPayload.studentSecrets.oauthClient) 'Student OAuth client did not survive export.'
    Assert-True ($decrypted.electronSettings.studentSecrets.gmailToken -ceq $settingsPayload.studentSecrets.gmailToken) 'Student refresh token did not survive export.'
    $provenanceRecord = @($decrypted.files | Where-Object { $_.id -eq 'bundle.uzbekistan.addressProvenance' })[0]
    $provenanceBytes = Get-MigrationRecordBytes -Record $provenanceRecord
    try {
        Assert-True ([Text.Encoding]::UTF8.GetString($provenanceBytes) -eq 'fake-provenance-sentinel') 'Address provenance did not survive encrypted export.'
    } finally {
        [Array]::Clear($provenanceBytes, 0, $provenanceBytes.Length)
    }
    Assert-True ($decrypted.electronSettings.secrets.novProxyApiKey -eq 'fake-nov-dpapi-sentinel') 'DPAPI secret did not survive encrypted export.'
    Assert-True ($decrypted.electronSettings.secrets.cliproxyApiKey -eq 'fake-clip-dpapi-sentinel') 'Cliproxy DPAPI secret did not survive encrypted export.'

    $installScript = Join-Path $transferRoot 'scripts\install-on-new-machine.ps1'
    & $installScript -Password $password -ValidationOnly | Out-Null

    $targetSettings = Join-Path $testRoot 'New Machine State With Spaces\settings.json'
    $seedInput = @{ schemaVersion = 1; settings = @{ debugHost = '127.0.0.1' }; secrets = @{ novProxyApiKey = 'fake-existing-target-secret' } } | ConvertTo-Json -Depth 8 -Compress
    $seedResult = Invoke-ElectronSettingsMigration -Mode import -ElectronExecutable $electron -HelperScript $helper -SettingsPath $targetSettings -InputJson $seedInput | ConvertFrom-Json
    Assert-True ([bool]$seedResult.ok) 'Target independent profile initialization failed.'
    $targetLocalState = Join-Path (Split-Path -Parent $targetSettings) 'Local State'
    $targetKeyBefore = (Get-Content -LiteralPath $targetLocalState -Raw | ConvertFrom-Json).os_crypt.encrypted_key
    $targetLock = Join-Path (Split-Path -Parent $targetSettings) 'lockfile'
    Write-Utf8TestFile $targetLock ''
    $beforeLocked = [IO.File]::ReadAllBytes($targetSettings)
    $lockHandle = [IO.File]::Open($targetLock, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $lockedRejected = $false
    try {
        try { Invoke-ElectronSettingsMigration -Mode import -ElectronExecutable $electron -HelperScript $helper -SettingsPath $targetSettings -InputJson $seedInput | Out-Null }
        catch { $lockedRejected = $true }
    } finally { $lockHandle.Dispose() }
    Assert-True $lockedRejected 'Import did not reject an OS-held profile lock.'
    Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($targetSettings)) -ceq [Convert]::ToBase64String($beforeLocked)) 'Locked-profile failure changed destination settings.'
    # The released lockfile deliberately remains on disk. The following import
    # must accept it, as Electron can leave this file after shutdown.
    $sourceKey = (Get-Content -LiteralPath (Join-Path (Split-Path -Parent $sourceSettings) 'Local State') -Raw | ConvertFrom-Json).os_crypt.encrypted_key
    Assert-True (![string]::IsNullOrWhiteSpace($targetKeyBefore)) 'Target Chromium key was not persisted.'
    Assert-True ($targetKeyBefore -cne $sourceKey) 'Source and target fixtures did not have independent encryption keys.'
    # Simulate a worker launched with a seeded source snapshot after the target
    # has independently changed. It must reject before reading import secrets.
    $raceProfile = Join-Path $testRoot 'Snapshot Race Isolated Profile'
    New-Item -ItemType Directory -Path $raceProfile | Out-Null
    $raceSourceState = Join-Path (Split-Path -Parent $sourceSettings) 'Local State'
    Copy-Item -LiteralPath $raceSourceState -Destination (Join-Path $raceProfile 'Local State')
    $raceHash = Get-FileSha256Hex -Path $raceSourceState
    $raceInfo = New-Object Diagnostics.ProcessStartInfo
    $raceInfo.FileName = $electron
    $raceInfo.Arguments = ('"{0}" import "{1}" worker' -f $helper, $targetSettings)
    $raceInfo.UseShellExecute = $false
    $raceInfo.CreateNoWindow = $true
    $raceInfo.RedirectStandardOutput = $true
    $raceInfo.RedirectStandardError = $true
    $raceInfo.EnvironmentVariables['SAF_MIGRATION_TEMP_ROOT'] = $raceProfile
    $raceInfo.EnvironmentVariables['SAF_MIGRATION_PROFILE_SNAPSHOT'] = 'sha256:' + $raceHash.ToLowerInvariant()
    $raceProcess = New-Object Diagnostics.Process
    $raceProcess.StartInfo = $raceInfo
    [void]$raceProcess.Start()
    $raceStdout = $raceProcess.StandardOutput.ReadToEnd()
    $raceError = $raceProcess.StandardError.ReadToEnd()
    $raceProcess.WaitForExit()
    Assert-True ($raceProcess.ExitCode -ne 0 -and $raceError.Contains('Profile Local State changed after isolation')) 'Worker accepted a changed coordinator snapshot.'
    Assert-True ([string]::IsNullOrWhiteSpace($raceStdout)) 'Rejected worker emitted credential output.'
    $raceProcess.Dispose()
    Assert-True ([Convert]::ToBase64String([IO.File]::ReadAllBytes($targetSettings)) -ceq [Convert]::ToBase64String($beforeLocked)) 'Snapshot rejection changed target settings.'
    $targetSettingsInput = $decrypted.electronSettings | ConvertTo-Json -Depth 20 -Compress
    $targetResult = Invoke-ElectronSettingsMigration -Mode import -ElectronExecutable $electron -HelperScript $helper -SettingsPath $targetSettings -InputJson $targetSettingsInput
    Assert-True ([bool](($targetResult | ConvertFrom-Json).ok)) 'Target DPAPI import failed.'
    Assert-True (((Get-Content -LiteralPath $targetLocalState -Raw | ConvertFrom-Json).os_crypt.encrypted_key) -ceq $targetKeyBefore) 'Import replaced the existing target encryption key.'
    $targetRaw = Get-Content -LiteralPath $targetSettings -Raw
    Assert-True (!$targetRaw.Contains('fake-nov-dpapi-sentinel')) 'Target settings leaked a plaintext secret.'
    $targetExport = Invoke-ElectronSettingsMigration -Mode export -ElectronExecutable $electron -HelperScript $helper -SettingsPath $targetSettings | ConvertFrom-Json
    Assert-True ($targetExport.secrets.novProxyApiKey -eq 'fake-nov-dpapi-sentinel') 'Target DPAPI NovProxy roundtrip failed.'
    Assert-True ($targetExport.secrets.cliproxyApiKey -eq 'fake-clip-dpapi-sentinel') 'Target DPAPI Cliproxy roundtrip failed.'
    Assert-True ($targetExport.studentSecrets.oauthClient -ceq $settingsPayload.studentSecrets.oauthClient) 'Target Student OAuth roundtrip failed.'
    Assert-True ($targetExport.studentSecrets.gmailToken -ceq $settingsPayload.studentSecrets.gmailToken) 'Target Student refresh token roundtrip failed.'
    foreach ($file in @('oauth-client.enc', 'gmail-token.enc')) {
        $cipher = [IO.File]::ReadAllBytes((Join-Path (Split-Path -Parent $targetSettings) "student-verification\$file"))
        $cipherText = [Text.Encoding]::UTF8.GetString($cipher)
        Assert-True (!$cipherText.Contains('fake-student-')) 'Student credential file contains plaintext.'
    }
    # A v15 payload has no Student secrets: importing it must leave existing
    # Student credentials alone while still restoring the original settings.
    $legacyPayload = [ordered]@{ schemaVersion = 1; settings = $settingsPayload.settings; secrets = $settingsPayload.secrets }
    $legacyInput = $legacyPayload | ConvertTo-Json -Depth 10 -Compress
    $legacyResult = Invoke-ElectronSettingsMigration -Mode import -ElectronExecutable $electron -HelperScript $helper -SettingsPath $targetSettings -InputJson $legacyInput | ConvertFrom-Json
    Assert-True ([bool]$legacyResult.ok) 'Legacy settings import failed.'
    $afterLegacy = Invoke-ElectronSettingsMigration -Mode export -ElectronExecutable $electron -HelperScript $helper -SettingsPath $targetSettings | ConvertFrom-Json
    Assert-True ($afterLegacy.studentSecrets.gmailToken -ceq $settingsPayload.studentSecrets.gmailToken) 'Legacy import removed an existing Student token.'
    $freshSettings = Join-Path $testRoot 'No Student State\settings.json'
    Write-Utf8TestFile (Join-Path (Split-Path -Parent $freshSettings) 'Local State') '{"fixturePreserved":{"value":123},"os_crypt":{"fixtureProperty":true}}'
    $freshResult = Invoke-ElectronSettingsMigration -Mode import -ElectronExecutable $electron -HelperScript $helper -SettingsPath $freshSettings -InputJson $legacyInput | ConvertFrom-Json
    Assert-True ([bool]$freshResult.ok) 'Fresh legacy settings import failed.'
    $freshState = Get-Content -LiteralPath (Join-Path (Split-Path -Parent $freshSettings) 'Local State') -Raw | ConvertFrom-Json
    Assert-True ($freshState.fixturePreserved.value -eq 123 -and [bool]$freshState.os_crypt.fixtureProperty) 'Key initialization discarded existing Local State properties.'
    Assert-True (![string]::IsNullOrWhiteSpace($freshState.os_crypt.encrypted_key)) 'New target Chromium key was not persisted.'
    $freshExport = Invoke-ElectronSettingsMigration -Mode export -ElectronExecutable $electron -HelperScript $helper -SettingsPath $freshSettings | ConvertFrom-Json
    Assert-True (@($freshExport.studentSecrets.PSObject.Properties).Count -eq 0) 'Missing Student credentials were invented.'
    $safeStorageTempCountAfter = @(Get-ChildItem -LiteralPath ([IO.Path]::GetTempPath()) -Directory -Filter 'automation-bundle-safe-storage-*' -ErrorAction SilentlyContinue).Count
    Assert-True ($safeStorageTempCountAfter -eq $safeStorageTempCountBefore) 'Electron settings migration left a safe-storage temp directory behind.'

    Write-Host 'PASS migration crypto, tamper-safe packaging, validation-only install, DPAPI re-encryption, and paths with spaces'
} finally {
    $env:APPDATA = $previousAppData
    $env:LOCALAPPDATA = $previousLocalAppData
    $env:ATTEMPT_EVENTS_HMAC_KEY = $previousAttemptHmacKey
    if (Test-Path -LiteralPath $testRoot -PathType Container) {
        $tempPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
        $resolved = [IO.Path]::GetFullPath($testRoot)
        if ($resolved.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase) -and
            (Split-Path -Leaf $resolved).StartsWith('ABMTest ')) {
            [IO.Directory]::Delete('\\?\' + $resolved, $true)
        }
    }
}
