[CmdletBinding()]
param([switch]$VerifyGoLoginOnly)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Bundle.Common.ps1')
$layout = Get-BundleLayout -ScriptsDirectory $PSScriptRoot

function Get-GoLoginCdpHealth {
    try {
        $version = Invoke-RestMethod -Uri 'http://127.0.0.1:9223/json/version' -Method Get -TimeoutSec 1
        if (![string]::IsNullOrWhiteSpace([string]$version.Browser) -and
            ![string]::IsNullOrWhiteSpace([string]$version.webSocketDebuggerUrl)) {
            return $version
        }
    } catch {
        return $null
    }
    return $null
}

function Get-RunningGoLoginProcesses {
    param([Parameter(Mandatory = $true)][string]$Executable)

    $expected = [IO.Path]::GetFullPath($Executable)
    @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        ($_.Name -ieq 'GoLogin.exe' -or $_.Name -ieq 'Gologin.exe') -and
        ![string]::IsNullOrWhiteSpace([string]$_.ExecutablePath) -and
        [string]::Equals([IO.Path]::GetFullPath([string]$_.ExecutablePath), $expected, [StringComparison]::OrdinalIgnoreCase)
    })
}

function Get-RunningGoLoginProfileProcesses {
    if (!$env:USERPROFILE) { return @() }
    $browserRoot = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.gologin\browser')).TrimEnd('\') + '\'
    @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -ieq 'chrome.exe' -and
        ![string]::IsNullOrWhiteSpace([string]$_.ExecutablePath) -and
        [IO.Path]::GetFullPath([string]$_.ExecutablePath).StartsWith($browserRoot, [StringComparison]::OrdinalIgnoreCase)
    })
}

function Sync-GoLoginProfileExtensions {
    $runningProfiles = @(Get-RunningGoLoginProfileProcesses)
    if ($runningProfiles.Count -gt 0) {
        throw 'A GoLogin profile browser is running. Close every GoLogin profile window, then run start.bat again so all legacy Uzebekistan copies can be upgraded safely.'
    }

    $sync = Join-Path $PSScriptRoot 'sync-gologin-extensions.ps1'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $sync -RequireBoth
    if ($LASTEXITCODE -ne 0) {
        throw "GoLogin extension synchronization failed with exit code $LASTEXITCODE. Wait for profile synchronization, close every profile browser, then run start.bat again."
    }
}

function Ensure-GoLoginAutomationRuntime {
    $goLogin = Get-GoLoginExecutable
    if (!$goLogin) { throw 'GoLogin was not found. Run INSTALL-ON-NEW-MACHINE.cmd first.' }
    $version = (Get-Item -LiteralPath $goLogin).VersionInfo.ProductVersion
    $health = Get-GoLoginCdpHealth
    if ($health) {
        Write-Host "GoLogin $version CDP is already healthy: $($health.Browser)"
        return
    }
    if (Test-LocalTcpPort -Port 9223) {
        throw 'Port 9223 is occupied, but it is not a valid Chromium CDP endpoint. The existing process was not changed.'
    }

    $running = Get-RunningGoLoginProcesses -Executable $goLogin
    if ($running.Count -eq 0) {
        Start-Process -FilePath $goLogin -ArgumentList @(
            '--remote-debugging-address=127.0.0.1',
            '--remote-debugging-port=9223'
        ) | Out-Null
        Write-Host "Started GoLogin $version with local CDP on port 9223."
    } else {
        $debugEnabled = @($running | Where-Object {
            [string]$_.CommandLine -match '(?i)--remote-debugging-port(?:=|\s+)9223(?:\s|$)'
        }).Count -gt 0
        if (!$debugEnabled) {
            throw 'GoLogin is already running without the required local CDP flag. Close GoLogin completely, then run start.bat again.'
        }
        Write-Host "GoLogin $version is starting with the required CDP flag; waiting for its endpoint."
    }

    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        Start-Sleep -Milliseconds 500
        $health = Get-GoLoginCdpHealth
        if ($health) {
            Write-Host "GoLogin CDP is healthy: $($health.Browser)"
            return
        }
    }
    throw 'GoLogin did not expose a healthy CDP endpoint on 127.0.0.1:9223 within 30 seconds.'
}

function Get-ChkrrHealth {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/' -Method Get -TimeoutSec 1
        if ($health.service -eq 'chkrr' -and $health.status -eq 'running') { return $health }
    } catch {
        return $null
    }
    return $null
}

$node = Resolve-CommandPath 'node.exe'
if (!$node) { throw 'Node.js was not found. Run scripts\setup-new-machine.ps1 after installing Node.js 20+.' }
$serverScript = Join-Path $layout.Chkrr 'server.js'
$electron = Join-Path $layout.GoLogin 'node_modules\electron\dist\electron.exe'
$mainOutput = Join-Path $layout.GoLogin 'out\main\main.js'
$registrationRequirements = Join-Path $layout.GoLogin 'python\requirements-registration.txt'
$requirementsHash = (Get-FileSha256Hex -Path $registrationRequirements).Substring(0, 16)
$registrationPython = if ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "AutomationBundle\python-envs\$requirementsHash\Scripts\python.exe"
} else {
    Join-Path $layout.GoLogin 'python\.venv\Scripts\python.exe'
}
$env:AUTOMATION_BUNDLE_REGISTRATION_PYTHON = $registrationPython

foreach ($required in @($serverScript, $electron, $mainOutput, $registrationPython)) {
    if (!(Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "Production runtime is incomplete: $required. Run scripts\setup-new-machine.ps1 first."
    }
}

Sync-GoLoginProfileExtensions
Ensure-GoLoginAutomationRuntime
if ($VerifyGoLoginOnly) {
    Write-Host 'GoLogin-only verification completed; chkrr and Automation Bundle UI were not started.' -ForegroundColor Green
    return
}

$health = Get-ChkrrHealth
if (!$health) {
    if (Test-LocalTcpPort -Port 3000) {
        throw 'Port 3000 is occupied by another service. The existing process was not changed.'
    }
    $serverProcess = Start-Process -FilePath $node -ArgumentList @('server.js') -WorkingDirectory $layout.Chkrr -WindowStyle Hidden -PassThru
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        Start-Sleep -Milliseconds 250
        $health = Get-ChkrrHealth
        if ($health) { break }
        if ($serverProcess.HasExited) { break }
    }
    if (!$health) {
        if (!$serverProcess.HasExited) { Stop-Process -Id $serverProcess.Id -Force }
        throw 'chkrr server did not become healthy on port 3000.'
    }
    Write-Host "Started chkrr server (PID $($serverProcess.Id))."
} else {
    Write-Host 'chkrr server is already healthy on port 3000.'
}

$operator = Start-Process -FilePath $electron -ArgumentList @('.') -WorkingDirectory $layout.GoLogin -PassThru
Write-Host "Started GoLogin Operator production UI (PID $($operator.Id))."
