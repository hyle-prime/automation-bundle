[CmdletBinding()]
param(
    [Security.SecureString]$Password,
    [string]$MigrationPackage,
    [switch]$ValidationOnly,
    [switch]$SkipLaunch
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
. (Join-Path $PSScriptRoot 'Bundle.Common.ps1')
. (Join-Path $PSScriptRoot 'Migration.Common.ps1')
$layout = Get-BundleLayout -ScriptsDirectory $PSScriptRoot

function Write-Step {
    param([string]$Message)
    Write-Host "`n== $Message ==" -ForegroundColor Cyan
}

function Update-InstallerProcessPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @($machine, $user) | Where-Object { ![string]::IsNullOrWhiteSpace($_) }
    $env:Path = $parts -join ';'
}

function Invoke-WingetPackageInstall {
    param([Parameter(Mandatory = $true)][string]$PackageId)

    $winget = Resolve-CommandPath 'winget.exe'
    if (!$winget) { return $false }
    & $winget install --exact --id $PackageId --silent --accept-package-agreements --accept-source-agreements --disable-interactivity
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "winget could not install $PackageId (exit code $LASTEXITCODE); an official-download fallback will be used."
        return $false
    }
    Update-InstallerProcessPath
    return $true
}

function Invoke-OfficialDownload {
    param(
        [Parameter(Mandatory = $true)][string]$Uri,
        [Parameter(Mandatory = $true)][string]$Destination
    )

    Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $Destination
    if (!(Test-Path -LiteralPath $Destination -PathType Leaf) -or (Get-Item -LiteralPath $Destination).Length -eq 0) {
        throw "Official download failed: $Uri"
    }
}

function Assert-AuthenticodePublisher {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$PublisherPattern
    )

    $signature = Get-WindowsAuthenticodeInfo -Path $Path
    if (!$signature.IsValid -or $signature.Subject -notmatch $PublisherPattern) {
        throw "Installer signature validation failed ($($signature.StatusHex)): $Path"
    }
}

function Test-NodeRuntime {
    $node = Resolve-CommandPath 'node.exe'
    $npm = Resolve-CommandPath 'npm.cmd'
    if (!$node -or !$npm) { return $false }
    $version = (& $node --version 2>$null | Out-String).Trim()
    return $LASTEXITCODE -eq 0 -and $version -match '^v(?<major>\d+)\.' -and [int]$Matches.major -ge 20
}

function Install-NodeFallback {
    param([Parameter(Mandatory = $true)][string]$TemporaryDirectory)

    Write-Host 'Resolving the current supported Node.js LTS installer from nodejs.org...'
    $releaseIndex = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json'
    $release = Select-NodeLtsWindowsX64Release -ReleaseIndex $releaseIndex
    if (!$release) { throw 'The official Node.js release index did not provide a supported Windows x64 LTS installer.' }
    $version = [string]$release.version
    $fileName = "node-$version-x64.msi"
    $baseUri = "https://nodejs.org/dist/$version"
    $checksumsPath = Join-Path $TemporaryDirectory 'node-SHASUMS256.txt'
    $installerPath = Join-Path $TemporaryDirectory $fileName
    Invoke-OfficialDownload -Uri "$baseUri/SHASUMS256.txt" -Destination $checksumsPath
    Invoke-OfficialDownload -Uri "$baseUri/$fileName" -Destination $installerPath
    $line = Get-Content -LiteralPath $checksumsPath | Where-Object { $_ -match "\s+$([regex]::Escape($fileName))$" } | Select-Object -First 1
    if (!$line -or $line -notmatch '^([a-fA-F0-9]{64})\s+') { throw 'Node.js checksum metadata is missing or invalid.' }
    $expected = $Matches[1].ToLowerInvariant()
    $actual = Get-FileSha256Hex -Path $installerPath
    if ($actual -cne $expected) { throw 'The downloaded Node.js installer failed SHA-256 validation.' }
    Assert-AuthenticodePublisher -Path $installerPath -PublisherPattern 'OpenJS|Node\.js Foundation'
    $process = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', "`"$installerPath`"", '/qn', '/norestart') -Verb RunAs -Wait -PassThru
    if ($process.ExitCode -notin @(0, 3010)) { throw "Node.js installer failed with exit code $($process.ExitCode)." }
    Update-InstallerProcessPath
}

function Ensure-NodeRuntime {
    param([Parameter(Mandatory = $true)][string]$TemporaryDirectory)

    if (Test-NodeRuntime) {
        $version = (& (Resolve-CommandPath 'node.exe') --version).Trim()
        Write-Host "Node.js already available: $version"
        return
    }
    Write-Host 'Node.js 20+ is missing; installing it now.'
    if (!(Invoke-WingetPackageInstall -PackageId 'OpenJS.NodeJS.LTS')) {
        Install-NodeFallback -TemporaryDirectory $TemporaryDirectory
    }
    if (!(Test-NodeRuntime)) { throw 'Node.js/npm is still unavailable after installation.' }
}

function Test-PythonRuntime {
    try {
        $python = Get-PythonCommand -BundleRoot $layout.Root
        $arguments = @($python.Arguments) + @('--version')
        $version = (& $python.Executable @arguments 2>&1 | Out-String).Trim()
        return $LASTEXITCODE -eq 0 -and
            $version -match 'Python\s+(?<major>\d+)\.(?<minor>\d+)' -and
            ([int]$Matches.major -gt 3 -or ([int]$Matches.major -eq 3 -and [int]$Matches.minor -ge 10))
    } catch {
        return $false
    }
}

function Install-PythonFallback {
    param([Parameter(Mandatory = $true)][string]$TemporaryDirectory)

    $version = '3.12.10'
    $installerPath = Join-Path $TemporaryDirectory "python-$version-amd64.exe"
    Invoke-OfficialDownload -Uri "https://www.python.org/ftp/python/$version/python-$version-amd64.exe" -Destination $installerPath
    Assert-AuthenticodePublisher -Path $installerPath -PublisherPattern 'Python Software Foundation'
    $arguments = @('/quiet', 'InstallAllUsers=0', 'PrependPath=1', 'Include_launcher=1', 'Include_pip=1', 'Include_test=0', 'SimpleInstall=1')
    $process = Start-Process -FilePath $installerPath -ArgumentList $arguments -Wait -PassThru
    if ($process.ExitCode -notin @(0, 3010)) { throw "Python installer failed with exit code $($process.ExitCode)." }
    Update-InstallerProcessPath
}

function Ensure-PythonRuntime {
    param([Parameter(Mandatory = $true)][string]$TemporaryDirectory)

    if (Test-PythonRuntime) {
        Write-Host 'Python 3.10+ is already available.'
        return
    }
    Write-Host 'Python 3.10+ is missing; installing Python 3.12 now.'
    if (!(Invoke-WingetPackageInstall -PackageId 'Python.Python.3.12')) {
        Install-PythonFallback -TemporaryDirectory $TemporaryDirectory
    }
    if (!(Test-PythonRuntime)) { throw 'Python 3.10+ is still unavailable after installation.' }
}

function Ensure-GoLogin {
    param([Parameter(Mandatory = $true)][string]$TemporaryDirectory)

    $existing = Get-GoLoginExecutable
    if ($existing) {
        Assert-AuthenticodePublisher -Path $existing -PublisherPattern 'Scalehat Technologies Limited'
        Write-Host "GoLogin already installed: $existing"
        return $existing
    }
    Write-Host 'GoLogin is missing; downloading its official Windows installer.'
    $installerPath = Join-Path $TemporaryDirectory 'gologin-installer.exe'
    Invoke-OfficialDownload -Uri 'https://dl.gologin.com/gologin.exe' -Destination $installerPath
    Assert-AuthenticodePublisher -Path $installerPath -PublisherPattern 'Scalehat Technologies Limited'
    $process = Start-Process -FilePath $installerPath -ArgumentList @('/S') -Wait -PassThru
    if ($process.ExitCode -notin @(0, 3010)) { throw "GoLogin installer failed with exit code $($process.ExitCode)." }
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 500
        $installed = Get-GoLoginExecutable
    } while (!$installed -and [DateTime]::UtcNow -lt $deadline)
    if (!$installed) { throw 'GoLogin was not detected after its installer completed.' }
    Assert-AuthenticodePublisher -Path $installed -PublisherPattern 'Scalehat Technologies Limited'
    return $installed
}

function Assert-MigrationPayloadTargets {
    param(
        [Parameter(Mandatory = $true)]$Payload,
        [Parameter(Mandatory = $true)]$TargetMap
    )

    $required = @('bundle.gologin.envLocal', 'bundle.uzbekistan.sheetConfig')
    $ids = @($Payload.files | ForEach-Object { [string]$_.id })
    foreach ($id in $required) {
        if ($ids -notcontains $id) { throw "Required private state is absent from the transfer package: $id" }
    }
    foreach ($id in $ids) {
        if (!$TargetMap.ContainsKey($id)) { throw "The transfer package requests an unknown migration target: $id" }
    }
    $hasAddressData = $ids -contains 'bundle.uzbekistan.uzbekistanData'
    $hasAddressProvenance = $ids -contains 'bundle.uzbekistan.addressProvenance'
    if ($hasAddressData -ne $hasAddressProvenance) { throw 'Uzbekistan address state is incomplete in the transfer package.' }
    $hasSecret = $ids -contains 'local.accountAssignmentSecret'
    $hasLedger = $ids -contains 'local.accountAssignments'
    if ($hasSecret -ne $hasLedger) { throw 'Account assignment state is incomplete in the transfer package.' }
}

function Import-PrivateState {
    param(
        [Parameter(Mandatory = $true)]$Payload,
        [Parameter(Mandatory = $true)]$TargetMap,
        [Parameter(Mandatory = $true)][string]$ElectronExecutable
    )

    foreach ($record in @($Payload.files)) {
        $target = $TargetMap[[string]$record.id]
        $bytes = Get-MigrationRecordBytes -Record $record
        try {
            $result = Write-MigrationFileAtomically -Path $target.Path -Bytes $bytes -Private:([bool]$target.Private)
            Write-Host "Imported $($record.id): $result (value hidden)"
        } finally {
            [Array]::Clear($bytes, 0, $bytes.Length)
        }
    }

    if ($null -ne $Payload.electronSettings) {
        $settingsPath = Join-Path $env:APPDATA 'gologin-ui-automation\settings.json'
        if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
            $backup = "$settingsPath.pre-migration.bak"
            if (!(Test-Path -LiteralPath $backup -PathType Leaf)) {
                Copy-Item -LiteralPath $settingsPath -Destination $backup
                Set-MigrationPrivateFileAcl -Path $backup
            }
        }
        $helper = Join-Path $PSScriptRoot 'electron-settings-migration.mjs'
        $settingsJson = $Payload.electronSettings | ConvertTo-Json -Depth 20 -Compress
        $resultJson = Invoke-ElectronSettingsMigration -Mode import -ElectronExecutable $ElectronExecutable -HelperScript $helper -SettingsPath $settingsPath -InputJson $settingsJson
        $result = $resultJson | ConvertFrom-Json
        if (!$result.ok) { throw 'Electron settings import did not report success.' }
        Set-MigrationPrivateFileAcl -Path $settingsPath
        Write-Host 'Imported application settings and re-encrypted DPAPI secrets for this Windows account.'
    }
}

function Register-NativeHostsTransactionally {
    param([Parameter(Mandatory = $true)]$Definitions)

    $snapshot = New-Object 'Collections.Generic.List[object]'
    foreach ($root in (Get-NativeMessagingRegistryRoots)) {
        foreach ($definition in $Definitions) {
            $path = Join-Path $root $definition.Name
            $exists = Test-Path -LiteralPath $path
            $value = if ($exists) { [string](Get-Item -LiteralPath $path).GetValue('') } else { $null }
            $snapshot.Add([pscustomobject]@{ Path = $path; Existed = $exists; Value = $value })
            New-Item -Path $path -Force | Out-Null
            Set-Item -Path $path -Value ([IO.Path]::GetFullPath($definition.Manifest))
        }
    }
    return $snapshot
}

function Restore-NativeHostRegistry {
    param([Parameter(Mandatory = $true)]$Snapshot)

    foreach ($entry in @($Snapshot)) {
        if ($entry.Existed) {
            New-Item -Path $entry.Path -Force | Out-Null
            Set-Item -Path $entry.Path -Value $entry.Value
        } elseif (Test-Path -LiteralPath $entry.Path) {
            Remove-Item -LiteralPath $entry.Path -Force
        }
    }
}

function New-AutomationBundleShortcut {
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    if ([string]::IsNullOrWhiteSpace($desktop)) { return $null }
    $shortcutPath = Join-Path $desktop 'Automation Bundle.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $env:ComSpec
    $shortcut.Arguments = '/c ""' + (Join-Path $layout.Root 'start.bat') + '""'
    $shortcut.WorkingDirectory = $layout.Root
    $goLogin = Get-GoLoginExecutable
    if ($goLogin) { $shortcut.IconLocation = "$goLogin,0" }
    $shortcut.Description = 'Start Automation Bundle'
    $shortcut.Save()
    return $shortcutPath
}

function Test-AutomationBundleRuntimeReady {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/' -Method Get -TimeoutSec 1
        if ($health.service -ne 'chkrr' -or $health.status -ne 'running') { return $false }
        $cdp = Invoke-RestMethod -Uri 'http://127.0.0.1:9223/json/version' -Method Get -TimeoutSec 1
        if ([string]::IsNullOrWhiteSpace([string]$cdp.Browser) -or
            [string]::IsNullOrWhiteSpace([string]$cdp.webSocketDebuggerUrl)) { return $false }
        $authPath = Join-Path $env:LOCALAPPDATA 'GLA ChatGPT Login Helper\bridge-auth.json'
        if (!(Test-Path -LiteralPath $authPath -PathType Leaf)) { return $false }
        $auth = Get-Content -LiteralPath $authPath -Raw | ConvertFrom-Json
        $port = [int]$auth.port
        if ($port -lt 1 -or $port -gt 65535 -or !(Test-LocalTcpPort -Port $port)) { return $false }
        return $true
    } catch {
        return $false
    }
}

if (![Environment]::Is64BitOperatingSystem) { throw 'Automation Bundle requires 64-bit Windows.' }
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Automation Bundle supports Windows only.' }
if ([string]::IsNullOrWhiteSpace($env:APPDATA) -or [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw 'APPDATA/LOCALAPPDATA is unavailable for the current Windows account.'
}
if ([string]::IsNullOrWhiteSpace($MigrationPackage)) {
    $MigrationPackage = Join-Path $layout.Root 'migration\private-state.saf'
    if (!(Test-Path -LiteralPath $MigrationPackage -PathType Leaf)) {
        Write-Step 'Prepare encrypted transfer state from GitHub'
        . (Join-Path $PSScriptRoot 'GitHubTransfer.Common.ps1')
        $MigrationPackage = Initialize-GitHubTransferState -BundleRoot $layout.Root
    }
}

Write-Step 'Validate encrypted private state before changing this machine'
if (!$Password) { $Password = Read-ExistingMigrationPassword }
$payload = Unprotect-MigrationPayload -Path $MigrationPackage -Password $Password
Test-MigrationPayloadRecords -Payload $payload | Out-Null
$targetMap = Get-MigrationTargetMap -Layout $layout -AppData $env:APPDATA -LocalAppData $env:LOCALAPPDATA
Assert-MigrationPayloadTargets -Payload $payload -TargetMap $targetMap
Write-Host "Encrypted private state is valid: $(@($payload.files).Count) record(s). Values were not displayed."
if ($ValidationOnly) {
    Write-Host 'Validation-only mode completed; no machine state was changed.' -ForegroundColor Green
    return
}

$temporaryDirectory = Join-Path ([IO.Path]::GetTempPath()) ("automation-bundle-installer-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temporaryDirectory | Out-Null
try {
    Write-Step 'Install or verify prerequisites'
    # A retry can be launched from a shell that was opened before Node/Python were installed.
    # Refresh PATH first so an already completed prerequisite is detected instead of reinstalled.
    Update-InstallerProcessPath
    Ensure-NodeRuntime -TemporaryDirectory $temporaryDirectory
    Ensure-PythonRuntime -TemporaryDirectory $temporaryDirectory
    $goLogin = Ensure-GoLogin -TemporaryDirectory $temporaryDirectory

    Write-Step 'Build and verify the application without changing Registry'
    $setup = Join-Path $PSScriptRoot 'setup-new-machine.ps1'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $setup -SkipRegistry -UsePreparedNativeHosts
    if ($LASTEXITCODE -ne 0) { throw "Bundle setup failed with exit code $LASTEXITCODE." }

    Write-Step 'Import private state'
    $electron = Join-Path $layout.GoLogin 'node_modules\electron\dist\electron.exe'
    Import-PrivateState -Payload $payload -TargetMap $targetMap -ElectronExecutable $electron

    Write-Step 'Register native messaging and run final doctor'
    $definitions = Get-NativeHostDefinitions -Layout $layout
    $registrySnapshot = Register-NativeHostsTransactionally -Definitions $definitions
    try {
        $doctor = Join-Path $PSScriptRoot 'doctor.ps1'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $doctor
        if ($LASTEXITCODE -ne 0) { throw "Final doctor failed with exit code $LASTEXITCODE." }
    } catch {
        Restore-NativeHostRegistry -Snapshot $registrySnapshot
        throw "Final verification failed, so native-host Registry values were restored. $($_.Exception.Message)"
    }

    $receiptPath = Join-Path $env:LOCALAPPDATA 'GoLogin UI Automation\migration-receipt.json'
    $receipt = [ordered]@{
        schemaVersion = 1
        installedAtUtc = [DateTime]::UtcNow.ToString('o')
        bundleRoot = $layout.Root
        stateCreatedAtUtc = [string]$payload.createdAtUtc
        stateRecordCount = @($payload.files).Count
    }
    $receiptBytes = [Text.Encoding]::UTF8.GetBytes(($receipt | ConvertTo-Json -Depth 4))
    try { Write-MigrationFileAtomically -Path $receiptPath -Bytes $receiptBytes -Private | Out-Null }
    finally { [Array]::Clear($receiptBytes, 0, $receiptBytes.Length) }

    $shortcut = New-AutomationBundleShortcut
    if ($shortcut) { Write-Host "Desktop shortcut created: $shortcut" }

    if (!$SkipLaunch) {
        Write-Step 'Launch GoLogin and synchronize profile extensions'
        Start-Process -FilePath $goLogin -ArgumentList @(
            '--remote-debugging-address=127.0.0.1',
            '--remote-debugging-port=9223'
        ) | Out-Null
        Write-Host 'GoLogin is open. Sign in with your existing account and wait until the profile list is visible and synchronized.' -ForegroundColor Yellow
        Read-Host 'When the profile list is ready and no profile browser is running, press Enter to continue' | Out-Null
        $extensionSync = Join-Path $PSScriptRoot 'sync-gologin-extensions.ps1'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $extensionSync -RequireBoth
        if ($LASTEXITCODE -ne 0) { throw "GoLogin extension synchronization failed with exit code $LASTEXITCODE." }
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'doctor.ps1')
        if ($LASTEXITCODE -ne 0) { throw "Post-sync doctor failed with exit code $LASTEXITCODE." }

        Write-Step 'Launch and verify Automation Bundle'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start.ps1')
        if ($LASTEXITCODE -ne 0) { throw "Automation Bundle start failed with exit code $LASTEXITCODE." }
        $runtimeReady = $false
        for ($attempt = 0; $attempt -lt 60; $attempt++) {
            if (Test-AutomationBundleRuntimeReady) {
                $runtimeReady = $true
                break
            }
            Start-Sleep -Milliseconds 500
        }
        $runtimeDoctor = Join-Path $PSScriptRoot 'doctor.ps1'
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $runtimeDoctor -Runtime
        if ($LASTEXITCODE -ne 0 -or !$runtimeReady) {
            throw 'Automation Bundle did not reach a fully healthy runtime state within 30 seconds.'
        }
    }

    Write-Host "`nInstallation completed successfully." -ForegroundColor Green
    Write-Host 'Secrets were imported without being displayed and DPAPI-protected settings were encrypted for this Windows account.'
    Write-Host 'Use the Automation Bundle desktop shortcut for future starts.'
} finally {
    $tempBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    $resolvedTemporary = [IO.Path]::GetFullPath($temporaryDirectory)
    if ($resolvedTemporary.StartsWith($tempBase, [StringComparison]::OrdinalIgnoreCase) -and
        (Split-Path -Leaf $resolvedTemporary).StartsWith('automation-bundle-installer-') -and
        (Test-Path -LiteralPath $resolvedTemporary -PathType Container)) {
        Remove-Item -LiteralPath $resolvedTemporary -Recurse -Force
    }
}
