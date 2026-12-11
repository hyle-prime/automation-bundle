[CmdletBinding()]
param(
    [switch]$SkipRegistry,
    [switch]$ReplaceExistingNativeHosts,
    [switch]$UsePreparedNativeHosts
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Bundle.Common.ps1')

$layout = Get-BundleLayout -ScriptsDirectory $PSScriptRoot

if ($SkipRegistry -and $ReplaceExistingNativeHosts) {
    throw '-SkipRegistry and -ReplaceExistingNativeHosts cannot be used together.'
}

function Write-Step {
    param([string]$Message)
    Write-Host "`n== $Message ==" -ForegroundColor Cyan
}

function Invoke-CheckedCommand {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$Label
    )

    Push-Location -LiteralPath $WorkingDirectory
    try {
        & $FilePath @Arguments
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($code -ne 0) { throw "$Label failed with exit code $code." }
}

function Test-PythonPip {
    param([Parameter(Mandatory = $true)][string]$PythonExecutable)

    & $PythonExecutable -m pip --version *> $null
    return $LASTEXITCODE -eq 0
}

function Repair-PythonVenvPip {
    param(
        [Parameter(Mandatory = $true)][string]$PythonExecutable,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    for ($attempt = 1; $attempt -le 3; $attempt++) {
        Push-Location -LiteralPath $WorkingDirectory
        try {
            & $PythonExecutable -m ensurepip --upgrade --default-pip
            $code = $LASTEXITCODE
        } finally {
            Pop-Location
        }
        if ($code -eq 0 -and (Test-PythonPip -PythonExecutable $PythonExecutable)) { return }
        if ($attempt -lt 3) { Start-Sleep -Milliseconds (500 * $attempt) }
    }
    throw 'The registration Python environment exists, but pip could not be initialized after three attempts.'
}

function Build-CSharpExecutable {
    param(
        [Parameter(Mandatory = $true)][string]$Compiler,
        [Parameter(Mandatory = $true)]$Definition
    )

    if (Test-Path -LiteralPath $Definition.Executable -PathType Leaf) {
        $sourceTime = (Get-Item -LiteralPath $Definition.Source).LastWriteTimeUtc
        $outputTime = (Get-Item -LiteralPath $Definition.Executable).LastWriteTimeUtc
        if ($outputTime -ge $sourceTime) {
            Write-Host "Current native host: $($Definition.Executable)"
            return
        }
    }

    # csc.exe creates intermediate files next to its output. Keep that output
    # short even when the bundle itself lives under a deep Windows path.
    $temporary = Join-Path ([IO.Path]::GetTempPath()) ("ab-host-" + [Guid]::NewGuid().ToString('N') + '.exe')
    if (Test-Path -LiteralPath $temporary) { throw "Temporary native-host path already exists: $temporary" }
    $arguments = @(
        '/nologo',
        '/target:exe',
        "/platform:$($Definition.Platform)",
        "/out:$temporary"
    )
    foreach ($reference in $Definition.References) {
        $arguments += "/reference:$reference"
    }
    $arguments += $Definition.Source

    try {
        & $Compiler @arguments
        if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $temporary -PathType Leaf)) {
            throw "Compilation failed for $($Definition.Name)."
        }
        Move-Item -LiteralPath $temporary -Destination $Definition.Executable -Force
        Write-Host "Built native host: $($Definition.Executable)"
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
}

function Invoke-NativeHostTests {
    param([Parameter(Mandatory = $true)][string]$Compiler)

    $temporaryRoot = Join-Path ([IO.Path]::GetTempPath()) ("automation-bundle-native-tests-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temporaryRoot | Out-Null
    try {
        $testExecutable = Join-Path $temporaryRoot 'native_host_tests.exe'
        $hostSource = Join-Path $layout.Uzbekistan 'stripe_autofill_native_host.cs'
        $testSource = Join-Path $layout.Uzbekistan 'tests\native_host_tests.cs'
        & $Compiler /nologo /target:exe /main:NativeHostTests "/out:$testExecutable" /reference:System.Net.Http.dll /reference:System.Web.Extensions.dll $hostSource $testSource
        if ($LASTEXITCODE -ne 0) { throw 'Native host test compilation failed.' }
        & $testExecutable
        if ($LASTEXITCODE -ne 0) { throw 'Native host tests failed.' }
    } finally {
        $tempBase = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
        $resolvedTemporary = [IO.Path]::GetFullPath($temporaryRoot)
        if ($resolvedTemporary.StartsWith($tempBase, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $resolvedTemporary)) {
            Remove-Item -LiteralPath $resolvedTemporary -Recurse -Force
        }
    }
}

Write-Step 'Preflight'
$requiredPaths = @(
    $layout.Uzbekistan,
    (Join-Path $layout.Uzbekistan 'manifest.json'),
    (Join-Path $layout.Uzbekistan 'portable_paths.py'),
    (Join-Path $layout.Uzbekistan 'window-arranger\arrange-orbita-gui.ps1'),
    $layout.Chkrr,
    (Join-Path $layout.Chkrr 'server.js'),
    $layout.GoLogin,
    (Join-Path $layout.GoLogin 'package.json'),
    (Join-Path $layout.GoLogin 'package-lock.json'),
    (Join-Path $layout.GoLogin 'python\requirements-registration.txt'),
    (Join-Path $layout.GoLogin 'extensions\chatgpt-login-helper\manifest.json')
)
foreach ($required in $requiredPaths) {
    if (!(Test-Path -LiteralPath $required)) { throw "Required bundle path is missing: $required" }
}

if (!$SkipRegistry) {
    $registryConflicts = @()
    foreach ($root in (Get-NativeMessagingRegistryRoots)) {
        foreach ($definition in (Get-NativeHostDefinitions -Layout $layout)) {
            $keyPath = Join-Path $root $definition.Name
            if (!(Test-Path -LiteralPath $keyPath)) { continue }
            $current = [string](Get-Item -LiteralPath $keyPath).GetValue('')
            $expected = [IO.Path]::GetFullPath($definition.Manifest)
            if (![string]::IsNullOrWhiteSpace($current) -and ![string]::Equals($current, $expected, [StringComparison]::OrdinalIgnoreCase)) {
                $registryConflicts += [pscustomobject]@{ Key = $keyPath; Current = $current; Expected = $expected }
            }
        }
    }
    if ($registryConflicts.Count -gt 0 -and !$ReplaceExistingNativeHosts) {
        $preview = $registryConflicts | Select-Object -First 4 | ForEach-Object { "$($_.Key) -> $($_.Current)" }
        throw (
            "Native messaging is already registered to another installation. " +
            "No Registry value was changed. Use -SkipRegistry for verification, or use " +
            "-ReplaceExistingNativeHosts only during an intentional cutover after closing browsers. " +
            "Conflicts: " + ($preview -join '; ')
        )
    }
}

$node = Resolve-CommandPath 'node.exe'
$npm = Resolve-CommandPath 'npm.cmd'
if (!$node) { throw 'Node.js was not found. Install Node.js 20 or newer.' }
if (!$npm) { throw 'npm.cmd was not found.' }
$nodeVersion = (& $node --version).Trim()
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(?<major>\d+)\.') { throw "Unable to read Node.js version: $nodeVersion" }
if ([int]$Matches.major -lt 20) { throw "Node.js 20 or newer is required; found $nodeVersion." }

$python = Get-PythonCommand -BundleRoot $layout.Root
$pythonVersionArguments = @($python.Arguments) + @('--version')
$pythonVersion = (& $python.Executable @pythonVersionArguments 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $pythonVersion -notmatch 'Python\s+(?<major>\d+)\.(?<minor>\d+)') {
    throw "Unable to read Python version using $($python.Source): $pythonVersion"
}
if ([int]$Matches.major -lt 3 -or ([int]$Matches.major -eq 3 -and [int]$Matches.minor -lt 10)) {
    throw "Python 3.10 or newer is required; found $pythonVersion."
}

$compiler = Get-CSharpCompiler
if (!$compiler -and !$UsePreparedNativeHosts) {
    throw 'The .NET Framework C# compiler csc.exe was not found. Use -UsePreparedNativeHosts only with a transfer package that contains current native-host executables.'
}
if (!$compiler) {
    foreach ($definition in (Get-NativeHostDefinitions -Layout $layout)) {
        if (!(Test-Path -LiteralPath $definition.Executable -PathType Leaf)) {
            throw "Prepared native host is missing: $($definition.Executable)"
        }
        if ((Get-Item -LiteralPath $definition.Executable).LastWriteTimeUtc -lt (Get-Item -LiteralPath $definition.Source).LastWriteTimeUtc) {
            throw "Prepared native host is older than its source: $($definition.Executable)"
        }
    }
}
$goLogin = Get-GoLoginExecutable
if (!$goLogin) { throw 'GoLogin.exe was not found. Install GoLogin or set GOLOGIN_APP_PATH.' }

$ids = Get-ExpectedExtensionIds
$uzbekId = Get-ChromiumExtensionId -ManifestPath (Join-Path $layout.Uzbekistan 'manifest.json')
$chatGptId = Get-ChromiumExtensionId -ManifestPath (Join-Path $layout.GoLogin 'extensions\chatgpt-login-helper\manifest.json')
if ($uzbekId -ne $ids.Uzbekistan) { throw "Unexpected Uzebekistan extension ID: $uzbekId" }
if ($chatGptId -ne $ids.ChatGptHelper) { throw "Unexpected ChatGPT helper extension ID: $chatGptId" }

Write-Host "Bundle root : $($layout.Root)"
Write-Host "Node        : $nodeVersion"
Write-Host "Python      : $pythonVersion ($($python.Source))"
Write-Host "GoLogin     : $goLogin"
Write-Host "C# compiler : $(if ($compiler) { $compiler } else { 'not installed; verified prepared native hosts' })"

Write-Step 'Install locked Node dependencies'
Invoke-CheckedCommand -FilePath $npm -Arguments @('ci') -WorkingDirectory $layout.GoLogin -Label 'npm ci'
$electronExecutable = Join-Path $layout.GoLogin 'node_modules\electron\dist\electron.exe'
if (!(Test-Path -LiteralPath $electronExecutable -PathType Leaf)) {
    $electronInstaller = Join-Path $layout.GoLogin 'node_modules\electron\install.js'
    if (!(Test-Path -LiteralPath $electronInstaller -PathType Leaf)) {
        throw "Electron installer is missing after npm ci: $electronInstaller"
    }
    Invoke-CheckedCommand -FilePath $node -Arguments @($electronInstaller) -WorkingDirectory $layout.GoLogin -Label 'Electron runtime install'
}
if (!(Test-Path -LiteralPath $electronExecutable -PathType Leaf)) {
    throw "Electron runtime is missing after installation: $electronExecutable"
}

Write-Step 'Prepare isolated Python registration worker'
$registrationRequirements = Join-Path $layout.GoLogin 'python\requirements-registration.txt'
$requirementsHash = (Get-FileSha256Hex -Path $registrationRequirements).Substring(0, 16)
$registrationVenv = if ($env:LOCALAPPDATA) {
    Join-Path $env:LOCALAPPDATA "AutomationBundle\python-envs\$requirementsHash"
} else {
    Join-Path $layout.GoLogin 'python\.venv'
}
$registrationPython = Join-Path $registrationVenv 'Scripts\python.exe'
if (!(Test-Path -LiteralPath $registrationPython -PathType Leaf)) {
    $venvArguments = @($python.Arguments) + @('-m', 'venv', $registrationVenv)
    Push-Location -LiteralPath $layout.GoLogin
    try {
        & $python.Executable @venvArguments
        $venvCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if (!(Test-Path -LiteralPath $registrationPython -PathType Leaf)) {
        throw "Registration Python environment failed with exit code $venvCode and did not create $registrationPython."
    }
    if ($venvCode -ne 0) {
        Write-Warning "Python venv returned exit code $venvCode after creating its interpreter; attempting a bounded pip repair."
    }
}
if (!(Test-PythonPip -PythonExecutable $registrationPython)) {
    Repair-PythonVenvPip -PythonExecutable $registrationPython -WorkingDirectory $layout.GoLogin
}
Invoke-CheckedCommand -FilePath $registrationPython -Arguments @('-m', 'pip', 'install', '-r', $registrationRequirements) -WorkingDirectory $layout.GoLogin -Label 'Registration Python dependencies'
$env:AUTOMATION_BUNDLE_REGISTRATION_PYTHON = $registrationPython
# Python subprocesses spawned by the tests do not inherit the -B flag.
$env:PYTHONDONTWRITEBYTECODE = '1'

Write-Step 'Prepare native hosts for integration tests'
foreach ($definition in (Get-NativeHostDefinitions -Layout $layout)) {
    if ($compiler) {
        Build-CSharpExecutable -Compiler $compiler -Definition $definition
    } else {
        Write-Host "Using prepared native host: $($definition.Executable)"
    }
}

$env:SAF_NATIVE_HOST_EXE = Join-Path $layout.Uzbekistan 'stripe_autofill_native_host.exe'

Write-Step 'Run tests and typecheck'
$previousPythonPath = $env:PYTHONPATH
try {
    $env:PYTHONPATH = Join-Path $layout.GoLogin 'python'
    Invoke-CheckedCommand -FilePath $registrationPython -Arguments @('-B', '-W', 'error', '-m', 'unittest', 'discover', '-s', (Join-Path $layout.GoLogin 'python\tests'), '-v') -WorkingDirectory $layout.GoLogin -Label 'Registration Python tests'
} finally {
    $env:PYTHONPATH = $previousPythonPath
}
$pythonTestArguments = @($python.Arguments) + @('-B', '-m', 'unittest', 'discover', '-s', (Join-Path $layout.Uzbekistan 'tests'), '-p', 'test_*.py')
Invoke-CheckedCommand -FilePath $python.Executable -Arguments $pythonTestArguments -WorkingDirectory $layout.Uzbekistan -Label 'Python portability tests'

$javascriptTests = @(Get-ChildItem -LiteralPath (Join-Path $layout.Uzbekistan 'tests') -Filter '*.test.js' -File | Sort-Object Name | ForEach-Object { $_.FullName })
if ($javascriptTests.Count -gt 0) {
    Invoke-CheckedCommand -FilePath $node -Arguments (@('--test') + $javascriptTests) -WorkingDirectory $layout.Uzbekistan -Label 'Uzebekistan JavaScript tests'
}
Invoke-CheckedCommand -FilePath $node -Arguments @('--test', (Join-Path $layout.Chkrr 'server.portability.test.js')) -WorkingDirectory $layout.Chkrr -Label 'chkrr portability tests'
if ($compiler) {
    Invoke-NativeHostTests -Compiler $compiler
} else {
    Write-Warning 'Native-host source tests were skipped because csc.exe is unavailable; prepared executables were freshness-checked.'
}
$migrationTests = Join-Path $layout.Scripts 'tests\migration.tests.ps1'
Invoke-CheckedCommand -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $migrationTests) -WorkingDirectory $layout.Root -Label 'Encrypted migration tests'
$nodeReleaseTests = Join-Path $layout.Scripts 'tests\node-release.tests.ps1'
Invoke-CheckedCommand -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $nodeReleaseTests) -WorkingDirectory $layout.Root -Label 'Node.js installer release selection tests'
$extensionSyncTests = Join-Path $layout.Scripts 'tests\extension-sync.tests.ps1'
Invoke-CheckedCommand -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $extensionSyncTests) -WorkingDirectory $layout.Root -Label 'GoLogin extension synchronization tests'
Invoke-CheckedCommand -FilePath $npm -Arguments @('run', 'typecheck') -WorkingDirectory $layout.GoLogin -Label 'GoLogin typecheck'
Invoke-CheckedCommand -FilePath $npm -Arguments @('test') -WorkingDirectory $layout.GoLogin -Label 'GoLogin tests'

Write-Step 'Build production UI and native hosts'
Invoke-CheckedCommand -FilePath $npm -Arguments @('run', 'ui:build') -WorkingDirectory $layout.GoLogin -Label 'GoLogin production UI build'
$rendererPackagingTests = Join-Path $layout.Scripts 'tests\renderer-packaging.tests.ps1'
Invoke-CheckedCommand -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $rendererPackagingTests) -WorkingDirectory $layout.Root -Label 'Renderer packaging tests'
foreach ($definition in (Get-NativeHostDefinitions -Layout $layout)) {
    if ($compiler) {
        Build-CSharpExecutable -Compiler $compiler -Definition $definition
    } else {
        Write-Host "Using prepared native host: $($definition.Executable)"
    }
    Write-NativeHostManifest -Definition $definition
    Write-Host "Generated manifest: $($definition.Manifest)"
}

if ($SkipRegistry) {
    Write-Warning 'Registry registration was skipped. Existing native-host registrations were not changed.'
} else {
    Write-Step 'Register current-user native messaging hosts'
    foreach ($root in (Get-NativeMessagingRegistryRoots)) {
        foreach ($definition in (Get-NativeHostDefinitions -Layout $layout)) {
            $keyPath = Join-Path $root $definition.Name
            New-Item -Path $keyPath -Force | Out-Null
            Set-Item -Path $keyPath -Value ([IO.Path]::GetFullPath($definition.Manifest))
            Write-Host "Registered: $keyPath"
        }
    }
}

Write-Step 'Run doctor'
$doctor = Join-Path $PSScriptRoot 'doctor.ps1'
$doctorArguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $doctor)
if ($SkipRegistry) { $doctorArguments += '-SkipRegistry' }
& powershell.exe @doctorArguments
if ($LASTEXITCODE -ne 0) { throw "doctor.ps1 reported one or more failures (exit code $LASTEXITCODE)." }

Write-Host "`nSetup completed successfully." -ForegroundColor Green
if ($SkipRegistry) {
    Write-Host 'Native manifests were generated, but Registry was intentionally left unchanged.' -ForegroundColor Yellow
} else {
    Write-Host 'Fully close Chrome/GoLogin/Orbita before testing native messaging.' -ForegroundColor Yellow
}
