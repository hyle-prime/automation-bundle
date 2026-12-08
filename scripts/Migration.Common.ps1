Set-StrictMode -Version 2.0

$script:MigrationFormat = 'automation-bundle-private-state'
$script:MigrationVersion = 1
$script:MigrationIterations = 300000

function ConvertFrom-MigrationSecureString {
    param([Parameter(Mandatory = $true)][Security.SecureString]$SecureString)

    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureString)
    try {
        [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}

function Read-NewMigrationPassword {
    while ($true) {
        $first = Read-Host 'Create a transfer password (at least 12 characters)' -AsSecureString
        if ($first.Length -lt 12) {
            Write-Warning 'The transfer password must contain at least 12 characters.'
            continue
        }
        $second = Read-Host 'Enter the same transfer password again' -AsSecureString
        $firstText = ConvertFrom-MigrationSecureString $first
        $secondText = ConvertFrom-MigrationSecureString $second
        try {
            if ($firstText -ceq $secondText) { return $first }
        } finally {
            $firstText = $null
            $secondText = $null
        }
        Write-Warning 'The two passwords did not match. Try again.'
    }
}

function Read-ExistingMigrationPassword {
    Read-Host 'Enter the transfer password' -AsSecureString
}

function Get-MigrationSha256Hex {
    param([Parameter(Mandatory = $true)][byte[]]$Bytes)

    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Join-MigrationMacBytes {
    param(
        [Parameter(Mandatory = $true)][int]$Iterations,
        [Parameter(Mandatory = $true)][byte[]]$Salt,
        [Parameter(Mandatory = $true)][byte[]]$InitializationVector,
        [Parameter(Mandatory = $true)][byte[]]$Ciphertext
    )

    $prefix = [Text.Encoding]::UTF8.GetBytes(
        "$script:MigrationFormat|$script:MigrationVersion|PBKDF2-HMAC-SHA256|$Iterations|AES-256-CBC|HMAC-SHA256|"
    )
    $stream = New-Object IO.MemoryStream
    try {
        $stream.Write($prefix, 0, $prefix.Length)
        $stream.Write($Salt, 0, $Salt.Length)
        $stream.Write($InitializationVector, 0, $InitializationVector.Length)
        $stream.Write($Ciphertext, 0, $Ciphertext.Length)
        $stream.ToArray()
    } finally {
        $stream.Dispose()
    }
}

function Test-MigrationFixedTimeEquals {
    param(
        [Parameter(Mandatory = $true)][byte[]]$Left,
        [Parameter(Mandatory = $true)][byte[]]$Right
    )

    if ($Left.Length -ne $Right.Length) { return $false }
    $difference = 0
    for ($index = 0; $index -lt $Left.Length; $index++) {
        $difference = $difference -bor ($Left[$index] -bxor $Right[$index])
    }
    return $difference -eq 0
}

function New-MigrationDerivedBytes {
    param(
        [Parameter(Mandatory = $true)][string]$Password,
        [Parameter(Mandatory = $true)][byte[]]$Salt,
        [Parameter(Mandatory = $true)][int]$Iterations
    )

    try {
        $kdf = [Security.Cryptography.Rfc2898DeriveBytes]::new(
            $Password,
            $Salt,
            $Iterations,
            [Security.Cryptography.HashAlgorithmName]::SHA256
        )
    } catch {
        throw 'This Windows/.NET version does not support PBKDF2-HMAC-SHA256. Windows 10 or newer is required.'
    }
    try {
        $kdf.GetBytes(64)
    } finally {
        $kdf.Dispose()
    }
}

function Protect-MigrationPayload {
    param(
        [Parameter(Mandatory = $true)]$Payload,
        [Parameter(Mandatory = $true)][Security.SecureString]$Password,
        [Parameter(Mandatory = $true)][string]$Destination
    )

    $totalTimer = [Diagnostics.Stopwatch]::StartNew()
    $phaseTimer = [Diagnostics.Stopwatch]::StartNew()
    $plainTextPassword = ConvertFrom-MigrationSecureString $Password
    $plainBytes = [Text.Encoding]::UTF8.GetBytes(($Payload | ConvertTo-Json -Depth 20 -Compress))
    $payloadSerializeMs = $phaseTimer.ElapsedMilliseconds
    $salt = New-Object byte[] 32
    $iv = New-Object byte[] 16
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($salt)
        $rng.GetBytes($iv)
    } finally {
        $rng.Dispose()
    }

    $derived = $null
    $encryptionKey = $null
    $authenticationKey = $null
    $ciphertext = $null
    try {
        $phaseTimer.Restart()
        $derived = New-MigrationDerivedBytes -Password $plainTextPassword -Salt $salt -Iterations $script:MigrationIterations
        $kdfMs = $phaseTimer.ElapsedMilliseconds
        $encryptionKey = New-Object byte[] 32
        $authenticationKey = New-Object byte[] 32
        [Array]::Copy($derived, 0, $encryptionKey, 0, 32)
        [Array]::Copy($derived, 32, $authenticationKey, 0, 32)

        $phaseTimer.Restart()
        $aes = [Security.Cryptography.Aes]::Create()
        try {
            $aes.KeySize = 256
            $aes.BlockSize = 128
            $aes.Mode = [Security.Cryptography.CipherMode]::CBC
            $aes.Padding = [Security.Cryptography.PaddingMode]::PKCS7
            $aes.Key = $encryptionKey
            $aes.IV = $iv
            $encryptor = $aes.CreateEncryptor()
            try {
                $ciphertext = $encryptor.TransformFinalBlock($plainBytes, 0, $plainBytes.Length)
            } finally {
                $encryptor.Dispose()
            }
        } finally {
            $aes.Dispose()
        }
        $encryptMs = $phaseTimer.ElapsedMilliseconds

        $phaseTimer.Restart()
        $macBytes = Join-MigrationMacBytes -Iterations $script:MigrationIterations -Salt $salt -InitializationVector $iv -Ciphertext $ciphertext
        $hmac = New-Object Security.Cryptography.HMACSHA256 -ArgumentList (, $authenticationKey)
        try {
            $mac = $hmac.ComputeHash($macBytes)
        } finally {
            $hmac.Dispose()
            [Array]::Clear($macBytes, 0, $macBytes.Length)
        }

        $envelope = [ordered]@{
            format = $script:MigrationFormat
            version = $script:MigrationVersion
            kdf = [ordered]@{
                name = 'PBKDF2-HMAC-SHA256'
                iterations = $script:MigrationIterations
                salt = [Convert]::ToBase64String($salt)
            }
            cipher = [ordered]@{
                name = 'AES-256-CBC'
                iv = [Convert]::ToBase64String($iv)
                ciphertext = [Convert]::ToBase64String($ciphertext)
            }
            authentication = [ordered]@{
                name = 'HMAC-SHA256'
                value = [Convert]::ToBase64String($mac)
            }
        }
        $parent = Split-Path -Parent $Destination
        if (!(Test-Path -LiteralPath $parent -PathType Container)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        $utf8 = New-Object Text.UTF8Encoding($false)
        [IO.File]::WriteAllText($Destination, ($envelope | ConvertTo-Json -Depth 8), $utf8)
        $envelopeMs = $phaseTimer.ElapsedMilliseconds
        Write-Host "migrationTiming phase=protect totalMs=$($totalTimer.ElapsedMilliseconds) payloadSerializeMs=$payloadSerializeMs kdfMs=$kdfMs encryptMs=$encryptMs envelopeMacWriteMs=$envelopeMs"
    } finally {
        $plainTextPassword = $null
        if ($plainBytes) { [Array]::Clear($plainBytes, 0, $plainBytes.Length) }
        if ($derived) { [Array]::Clear($derived, 0, $derived.Length) }
        if ($encryptionKey) { [Array]::Clear($encryptionKey, 0, $encryptionKey.Length) }
        if ($authenticationKey) { [Array]::Clear($authenticationKey, 0, $authenticationKey.Length) }
    }
}

function Unprotect-MigrationPayload {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][Security.SecureString]$Password
    )

    $totalTimer = [Diagnostics.Stopwatch]::StartNew()
    $phaseTimer = [Diagnostics.Stopwatch]::StartNew()
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Encrypted migration package is missing: $Path"
    }
    try {
        $envelope = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    } catch {
        throw 'The migration package is not valid JSON.'
    }
    $envelopeParseMs = $phaseTimer.ElapsedMilliseconds
    if ($envelope.format -ne $script:MigrationFormat -or [int]$envelope.version -ne $script:MigrationVersion) {
        throw 'The migration package format or version is unsupported.'
    }
    if ($envelope.kdf.name -ne 'PBKDF2-HMAC-SHA256' -or
        $envelope.cipher.name -ne 'AES-256-CBC' -or
        $envelope.authentication.name -ne 'HMAC-SHA256') {
        throw 'The migration package uses unsupported cryptography.'
    }
    $iterations = [int]$envelope.kdf.iterations
    if ($iterations -lt 100000 -or $iterations -gt 2000000) {
        throw 'The migration package KDF iteration count is outside the accepted range.'
    }
    try {
        $salt = [Convert]::FromBase64String([string]$envelope.kdf.salt)
        $iv = [Convert]::FromBase64String([string]$envelope.cipher.iv)
        $ciphertext = [Convert]::FromBase64String([string]$envelope.cipher.ciphertext)
        $expectedMac = [Convert]::FromBase64String([string]$envelope.authentication.value)
    } catch {
        throw 'The migration package contains invalid binary fields.'
    }
    if ($salt.Length -ne 32 -or $iv.Length -ne 16 -or $expectedMac.Length -ne 32 -or $ciphertext.Length -eq 0) {
        throw 'The migration package contains invalid cryptographic field lengths.'
    }

    $plainTextPassword = ConvertFrom-MigrationSecureString $Password
    $derived = $null
    $encryptionKey = $null
    $authenticationKey = $null
    $plainBytes = $null
    try {
        $phaseTimer.Restart()
        $derived = New-MigrationDerivedBytes -Password $plainTextPassword -Salt $salt -Iterations $iterations
        $kdfMs = $phaseTimer.ElapsedMilliseconds
        $encryptionKey = New-Object byte[] 32
        $authenticationKey = New-Object byte[] 32
        [Array]::Copy($derived, 0, $encryptionKey, 0, 32)
        [Array]::Copy($derived, 32, $authenticationKey, 0, 32)

        $phaseTimer.Restart()
        $macBytes = Join-MigrationMacBytes -Iterations $iterations -Salt $salt -InitializationVector $iv -Ciphertext $ciphertext
        $hmac = New-Object Security.Cryptography.HMACSHA256 -ArgumentList (, $authenticationKey)
        try {
            $actualMac = $hmac.ComputeHash($macBytes)
        } finally {
            $hmac.Dispose()
            [Array]::Clear($macBytes, 0, $macBytes.Length)
        }
        if (!(Test-MigrationFixedTimeEquals -Left $actualMac -Right $expectedMac)) {
            throw 'The transfer password is incorrect, or the migration package was modified.'
        }
        $authenticationMs = $phaseTimer.ElapsedMilliseconds

        $phaseTimer.Restart()
        $aes = [Security.Cryptography.Aes]::Create()
        try {
            $aes.KeySize = 256
            $aes.BlockSize = 128
            $aes.Mode = [Security.Cryptography.CipherMode]::CBC
            $aes.Padding = [Security.Cryptography.PaddingMode]::PKCS7
            $aes.Key = $encryptionKey
            $aes.IV = $iv
            $decryptor = $aes.CreateDecryptor()
            try {
                $plainBytes = $decryptor.TransformFinalBlock($ciphertext, 0, $ciphertext.Length)
            } finally {
                $decryptor.Dispose()
            }
        } finally {
            $aes.Dispose()
        }
        $decryptMs = $phaseTimer.ElapsedMilliseconds
        $phaseTimer.Restart()
        try {
            $payload = [Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json
        } catch {
            throw 'The decrypted migration payload is invalid.'
        }
        if ([int]$payload.schemaVersion -ne 1 -or $null -eq $payload.files) {
            throw 'The decrypted migration payload schema is unsupported.'
        }
        $payloadParseMs = $phaseTimer.ElapsedMilliseconds
        Write-Host "migrationTiming phase=unprotect totalMs=$($totalTimer.ElapsedMilliseconds) envelopeParseMs=$envelopeParseMs kdfMs=$kdfMs authenticationMs=$authenticationMs decryptMs=$decryptMs payloadParseMs=$payloadParseMs"
        return $payload
    } finally {
        $plainTextPassword = $null
        if ($plainBytes) { [Array]::Clear($plainBytes, 0, $plainBytes.Length) }
        if ($derived) { [Array]::Clear($derived, 0, $derived.Length) }
        if ($encryptionKey) { [Array]::Clear($encryptionKey, 0, $encryptionKey.Length) }
        if ($authenticationKey) { [Array]::Clear($authenticationKey, 0, $authenticationKey.Length) }
    }
}

function Read-StableMigrationFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [int]$Attempts = 8
    )

    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
        $before = Get-Item -LiteralPath $Path
        $bytes = [IO.File]::ReadAllBytes($Path)
        $after = Get-Item -LiteralPath $Path
        if ($before.Length -eq $after.Length -and $before.LastWriteTimeUtc -eq $after.LastWriteTimeUtc) {
            return $bytes
        }
        Start-Sleep -Milliseconds 250
    }
    throw "The file is still changing. Stop the running automation and retry: $Path"
}

function New-MigrationFileRecord {
    param(
        [Parameter(Mandatory = $true)][string]$Id,
        [Parameter(Mandatory = $true)][byte[]]$Bytes
    )

    [ordered]@{
        id = $Id
        length = $Bytes.Length
        sha256 = Get-MigrationSha256Hex -Bytes $Bytes
        contentBase64 = [Convert]::ToBase64String($Bytes)
    }
}

function Get-MigrationRecordBytes {
    param([Parameter(Mandatory = $true)]$Record)

    try {
        $bytes = [Convert]::FromBase64String([string]$Record.contentBase64)
    } catch {
        throw "Migration record '$($Record.id)' contains invalid Base64 data."
    }
    if ($bytes.Length -ne [int64]$Record.length) {
        throw "Migration record '$($Record.id)' has an invalid length."
    }
    $actualHash = Get-MigrationSha256Hex -Bytes $bytes
    if ($actualHash -cne [string]$Record.sha256) {
        throw "Migration record '$($Record.id)' failed its checksum."
    }
    return $bytes
}

function Test-MigrationPayloadRecords {
    param([Parameter(Mandatory = $true)]$Payload)

    $seen = @{}
    foreach ($record in @($Payload.files)) {
        $id = [string]$record.id
        if ([string]::IsNullOrWhiteSpace($id)) { throw 'A migration record has no ID.' }
        if ($seen.ContainsKey($id)) { throw "Duplicate migration record ID: $id" }
        $seen[$id] = $true
        $bytes = Get-MigrationRecordBytes -Record $record
        [Array]::Clear($bytes, 0, $bytes.Length)
    }
    return $true
}

function Invoke-ElectronSettingsMigration {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('export', 'import')][string]$Mode,
        [Parameter(Mandatory = $true)][string]$ElectronExecutable,
        [Parameter(Mandatory = $true)][string]$HelperScript,
        [Parameter(Mandatory = $true)][string]$SettingsPath,
        [string]$InputJson
    )

    foreach ($required in @($ElectronExecutable, $HelperScript)) {
        if (!(Test-Path -LiteralPath $required -PathType Leaf)) { throw "Required Electron migration file is missing: $required" }
    }
    $safeStorageDirectory = Join-Path ([IO.Path]::GetTempPath()) ("automation-bundle-safe-storage-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $safeStorageDirectory | Out-Null
    $arguments = @($HelperScript, $Mode, $SettingsPath)
    $quoted = $arguments | ForEach-Object { '"' + ([string]$_).Replace('"', '\"') + '"' }
    $startInfo = New-Object Diagnostics.ProcessStartInfo
    $startInfo.FileName = $ElectronExecutable
    $startInfo.Arguments = $quoted -join ' '
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.RedirectStandardInput = $false
    $startInfo.EnvironmentVariables['SAF_MIGRATION_TEMP_ROOT'] = $safeStorageDirectory
    if ($Mode -eq 'import') {
        $inputBytes = [Text.Encoding]::UTF8.GetBytes($InputJson)
        try {
            $startInfo.EnvironmentVariables['SAF_MIGRATION_SETTINGS_JSON'] = [Convert]::ToBase64String($inputBytes)
        } finally {
            [Array]::Clear($inputBytes, 0, $inputBytes.Length)
        }
    }
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $startInfo
    try {
        if (!$process.Start()) { throw 'Electron settings migration process could not be started.' }
        $outputTask = $process.StandardOutput.ReadToEndAsync()
        $errorTask = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(60000)) {
            try { $process.Kill() } catch { }
            $process.WaitForExit()
            throw 'Electron settings migration timed out after 60 seconds.'
        }
        $standardOutput = $outputTask.Result
        $standardError = $errorTask.Result
        if ($process.ExitCode -ne 0) {
            $safeError = ($standardError -replace '[\r\n]+', ' ').Trim()
            if ([string]::IsNullOrWhiteSpace($safeError)) { $safeError = 'unknown error' }
            throw "Electron settings migration failed: $safeError"
        }
        return $standardOutput.Trim()
    } finally {
        $process.Dispose()
        $tempPrefix = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
        $resolvedTemporary = [IO.Path]::GetFullPath($safeStorageDirectory)
        if (!$resolvedTemporary.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase) -or
            !(Split-Path -Leaf $resolvedTemporary).StartsWith('automation-bundle-safe-storage-')) {
            throw "Refusing to clean an unexpected Electron migration directory: $resolvedTemporary"
        }
        for ($attempt = 0; $attempt -lt 10 -and (Test-Path -LiteralPath $resolvedTemporary -PathType Container); $attempt++) {
            try {
                [IO.Directory]::Delete('\\?\' + $resolvedTemporary, $true)
            } catch {
                if ($attempt -eq 9) { throw }
                Start-Sleep -Milliseconds 100
            }
        }
    }
}

function Set-MigrationPrivateFileAcl {
    param([Parameter(Mandatory = $true)][string]$Path)

    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $security = New-Object Security.AccessControl.FileSecurity
        $security.SetOwner($identity.User)
        $security.SetAccessRuleProtection($true, $false)
        $rule = New-Object Security.AccessControl.FileSystemAccessRule(
            $identity.User,
            [Security.AccessControl.FileSystemRights]::FullControl,
            [Security.AccessControl.AccessControlType]::Allow
        )
        $security.AddAccessRule($rule)
        [IO.File]::SetAccessControl($Path, $security)
    } catch {
        Write-Warning "Could not restrict ACL for $Path`: $($_.Exception.Message)"
    }
}

function Write-MigrationFileAtomically {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][byte[]]$Bytes,
        [switch]$Private
    )

    $parent = Split-Path -Parent $Path
    if (!(Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        $current = [IO.File]::ReadAllBytes($Path)
        try {
            if ((Get-MigrationSha256Hex -Bytes $current) -eq (Get-MigrationSha256Hex -Bytes $Bytes)) {
                if ($Private) { Set-MigrationPrivateFileAcl -Path $Path }
                return 'already_current'
            }
        } finally {
            [Array]::Clear($current, 0, $current.Length)
        }
        $backup = "$Path.pre-migration.bak"
        if (!(Test-Path -LiteralPath $backup -PathType Leaf)) {
            Copy-Item -LiteralPath $Path -Destination $backup
            if ($Private) { Set-MigrationPrivateFileAcl -Path $backup }
        }
    }
    $temporary = "$Path.migration-$PID-$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllBytes($temporary, $Bytes)
        Move-Item -LiteralPath $temporary -Destination $Path -Force
        if ($Private) { Set-MigrationPrivateFileAcl -Path $Path }
        return 'written'
    } finally {
        if (Test-Path -LiteralPath $temporary -PathType Leaf) { Remove-Item -LiteralPath $temporary -Force }
    }
}

function Get-MigrationTargetMap {
    param(
        [Parameter(Mandatory = $true)]$Layout,
        [Parameter(Mandatory = $true)][string]$AppData,
        [Parameter(Mandatory = $true)][string]$LocalAppData
    )

    $map = @{}
    $map['bundle.gologin.envLocal'] = [pscustomobject]@{ Path = Join-Path $Layout.GoLogin '.env.local'; Private = $true }
    $map['bundle.gologin.accountInput'] = [pscustomobject]@{ Path = Join-Path $Layout.GoLogin 'test.txt'; Private = $true }
    $map['bundle.uzbekistan.sheetConfig'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'google_sheet_status_config.json'; Private = $true }
    $map['bundle.uzbekistan.studentInfo'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Student_info.txt'; Private = $true }
    $map['bundle.uzbekistan.outlookPool'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'kho_outlook.txt'; Private = $true }
    $map['bundle.uzbekistan.batchEpoch'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan '.uz_batch_epoch'; Private = $false }
    $map['bundle.uzbekistan.uzbekistanData'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'UZBEKISTAN.txt'; Private = $true }
    $map['bundle.uzbekistan.addressProvenance'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'address_pattern_log.txt'; Private = $true }
    $map['bundle.uzbekistan.attemptEvents'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'attempt_events.jsonl'; Private = $true }
    $map['bundle.uzbekistan.attemptHmacKey'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan '.attempt_hmac_key'; Private = $true }
    $map['bundle.uzbekistan.uzbekistanCards'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'UZBEKISTAN_card.txt'; Private = $true }
    $map['bundle.uzbekistan.successCards'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'success_card.txt'; Private = $true }
    $map['bundle.uzbekistan.amexCards'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Amex_card.txt'; Private = $true }
    $map['bundle.uzbekistan.fallback'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'fall_back.txt'; Private = $true }
    $map['bundle.uzbekistan.myanmarData'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Myanmar.txt'; Private = $true }
    $map['bundle.uzbekistan.myanmarCards'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Myanmar_card.txt'; Private = $true }
    $map['bundle.uzbekistan.myanmarCardVariants'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Myanmar_card_variants.txt'; Private = $true }
    $map['bundle.uzbekistan.singaporeData'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Singapore.txt'; Private = $true }
    $map['bundle.uzbekistan.singaporeCards'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Singapore_card.txt'; Private = $true }
    $map['bundle.uzbekistan.thailandData'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Thailand.txt'; Private = $true }
    $map['bundle.uzbekistan.thailandCards'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'Thailand_card.txt'; Private = $true }
    $map['bundle.uzbekistan.uzbekistanCardsV8'] = [pscustomobject]@{ Path = Join-Path $Layout.Uzbekistan 'UZBEKISTAN_card_v8.txt'; Private = $true }
    $map['bundle.chkrr.results'] = [pscustomobject]@{ Path = Join-Path $Layout.Chkrr 'results.txt'; Private = $true }
    $map['bundle.linkPay.results'] = [pscustomobject]@{ Path = Join-Path $Layout.Root 'Link_pay\link_result.txt'; Private = $true }
    $map['app.studentExtensionConfig'] = [pscustomobject]@{ Path = Join-Path $AppData 'gologin-ui-automation\student-verification\extension-config.json'; Private = $true }
    $localState = Join-Path $LocalAppData 'GoLogin UI Automation'
    $map['local.accountAssignmentSecret'] = [pscustomobject]@{ Path = Join-Path $localState 'account-assignment-secret.json'; Private = $true }
    $map['local.accountAssignments'] = [pscustomobject]@{ Path = Join-Path $localState 'account-assignments.json'; Private = $true }
    $map['local.observedFingerprints'] = [pscustomobject]@{ Path = Join-Path $localState 'observed-fingerprints.json'; Private = $true }
    $map['local.profileCreationAttempts'] = [pscustomobject]@{ Path = Join-Path $localState 'profile-creation-attempts.json'; Private = $true }
    return $map
}
