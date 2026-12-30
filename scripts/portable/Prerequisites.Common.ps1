# Prerequisite installation functions shared with the reviewed legacy installer.
# No application state import, launch, or Registry host registration.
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
