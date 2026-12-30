param([switch]$Install)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\Bundle.Common.ps1')
. (Join-Path $PSScriptRoot 'Prerequisites.Common.ps1')
$layout = Get-BundleLayout -ScriptsDirectory (Join-Path $PSScriptRoot '..')

function Test-PortableNodeVersion {
    param([string]$Version)
    try { $parsed = [version]$Version.Trim() } catch { return $false }
    return (($parsed.Major -eq 20 -and $parsed.Minor -ge 19) -or ($parsed.Major -eq 22 -and $parsed.Minor -ge 12) -or $parsed.Major -ge 24)
}

function Invoke-PortableCommand {
    param([string]$Executable, [string[]]$CommandArguments, [string]$Directory)
    Push-Location -LiteralPath $Directory
    try {
        & $Executable @CommandArguments
        if ($LASTEXITCODE -ne 0) { throw "Command failed with exit code $LASTEXITCODE. Setup remains incomplete." }
    } finally { Pop-Location }
}
function Assert-CompletePortableCheckout {
    $required = @('gologin-ui-automation\package.json','gologin-ui-automation\package-lock.json','gologin-ui-automation\python\requirements-registration.txt','gologin-ui-automation\extensions\chatgpt-login-helper\manifest.json','gologin-ui-automation\external\Noi-1.3.8\manifest.json','Uzebekistan\manifest.json','Uzebekistan\portable_paths.py','chkrr\chrome-extension-project\server.js')
    foreach ($relative in $required) {
        $path = Join-Path $layout.Root $relative
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Incomplete download. Missing $relative. Use DOWNLOAD-ON-NEW-MACHINE.cmd." }
    }
    if (!(Test-Path -LiteralPath (Join-Path $layout.Root '.git'))) { throw 'Use the authenticated Git downloader. A GitHub source ZIP does not hydrate Git LFS payloads.' }
    $sparse = & git.exe -C $layout.Root config --get core.sparseCheckout
    if ($sparse -eq 'true') { throw 'Sparse checkout refused for installation.' }
    Invoke-PortableCommand -Executable 'git.exe' -CommandArguments @('lfs','fsck') -Directory $layout.Root
    $previousEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
        $tracked = & git.exe -c core.quotepath=false -C $layout.Root ls-files
        $trackedExit = $LASTEXITCODE
    } finally { [Console]::OutputEncoding = $previousEncoding }
    if ($trackedExit -ne 0) { throw 'Cannot enumerate tracked files.' }
    foreach ($relative in $tracked) {
        $path = Join-Path $layout.Root $relative
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Tracked file missing: $relative" }
        $stream = [IO.File]::OpenRead($path)
        try {
            $buffer = New-Object byte[] 128
            $length = $stream.Read($buffer,0,$buffer.Length)
            if ([Text.Encoding]::ASCII.GetString($buffer,0,$length).StartsWith('version https://git-lfs.github.com/spec/v1')) { throw "Unhydrated LFS pointer: $relative. Run git lfs pull." }
        } finally { $stream.Dispose() }
    }
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or ![Environment]::Is64BitOperatingSystem) { throw 'Windows x64 is required.' }
if (!(Resolve-CommandPath 'git.exe')) { throw 'Git is missing. Use DOWNLOAD-ON-NEW-MACHINE.cmd first.' }
Assert-CompletePortableCheckout
if (!$Install) {
    $node = Resolve-CommandPath 'node.exe'
    $npm = Resolve-CommandPath 'npm.cmd'
    $pythonAvailable = $true
    try { $python = Get-PythonCommand -BundleRoot $layout.Root } catch { $pythonAvailable = $false }
    Write-Host "Checkout payloads verified. Node=$([bool]$node), npm=$([bool]$npm), Python=$pythonAvailable, GoLogin=$([bool](Get-GoLoginExecutable))"
    Write-Host 'This checks files and tools only. It does not certify account configuration, Nói provisioning, state restore, or end-to-end operation.'
    if (!$node -or !$npm -or !$pythonAvailable -or !(Get-GoLoginExecutable)) { exit 2 }
    exit 0
}
$running = @(Get-Process -Name 'gologin','gologin-ui-automation','NoiNativeHost' -ErrorAction SilentlyContinue)
if ($running.Count) { throw 'Related applications are running. No process was stopped. Install on the new machine with these applications closed.' }
$control = Join-Path $env:LOCALAPPDATA 'GoLogin UI Automation\auto-create-registry.json'
if (Test-Path -LiteralPath $control) {
    $state = Get-Content -LiteralPath $control -Raw | ConvertFrom-Json
    if ($state.mode -notin @('idle','stopped','completed')) { throw 'Auto Create is active or ambiguous. Installation was not started.' }
}
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('automation-bundle-tools-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temporary | Out-Null
try {
    Update-InstallerProcessPath
    Ensure-NodeRuntime -TemporaryDirectory $temporary
    $candidateNode = Resolve-CommandPath 'node.exe'
    $candidateVersion = & $candidateNode -p process.versions.node
    if ($LASTEXITCODE -ne 0 -or !(Test-PortableNodeVersion -Version $candidateVersion)) {
        Install-NodeFallback -TemporaryDirectory $temporary
        Update-InstallerProcessPath
    }
    Ensure-PythonRuntime -TemporaryDirectory $temporary
    $candidatePython = Get-PythonCommand -BundleRoot $layout.Root
    $candidateArguments = @($candidatePython.Arguments)+@('-c','import sys;sys.exit(0 if sys.version_info >= (3,11) else 1)')
    & $candidatePython.Executable @candidateArguments
    if ($LASTEXITCODE -ne 0) { throw 'Python 3.11+ is required for the pinned NumPy tool. Select a supported interpreter using SAF_PYTHON_EXE and retry. No older interpreter was removed.' }
    Ensure-GoLogin -TemporaryDirectory $temporary | Out-Null
    $node = Resolve-CommandPath 'node.exe'
    $npm = Resolve-CommandPath 'npm.cmd'
    $python = Get-PythonCommand -BundleRoot $layout.Root
    $nodeVersion = & $node -p process.versions.node
    if ($LASTEXITCODE -ne 0 -or !(Test-PortableNodeVersion -Version $nodeVersion)) { throw 'Node.js is still incompatible with this build.' }
    Invoke-PortableCommand -Executable $python.Executable -CommandArguments (@($python.Arguments)+@('-c','import sys;sys.exit(0 if sys.version_info >= (3,11) else 1)')) -Directory $layout.Root
    Invoke-PortableCommand -Executable $npm -CommandArguments @('ci') -Directory $layout.GoLogin
    $electron = Join-Path $layout.GoLogin 'node_modules\electron\dist\electron.exe'
    if (!(Test-Path -LiteralPath $electron)) {
        Invoke-PortableCommand -Executable $node -CommandArguments @((Join-Path $layout.GoLogin 'node_modules\electron\install.js')) -Directory $layout.GoLogin
    }
    if (!(Test-Path -LiteralPath $electron)) { throw 'Electron runtime remains absent.' }
    $requirements = Join-Path $layout.GoLogin 'python\requirements-registration.txt'
    $venv = Join-Path $layout.GoLogin 'python\.venv'
    $interpreter = Join-Path $venv 'Scripts\python.exe'
    if (!(Test-Path -LiteralPath $interpreter)) {
        Invoke-PortableCommand -Executable $python.Executable -CommandArguments (@($python.Arguments)+@('-m','venv',$venv)) -Directory $layout.Root
    }
    Invoke-PortableCommand -Executable $interpreter -CommandArguments @('-m','pip','install','-r',$requirements,'numpy==2.4.0') -Directory $layout.GoLogin
    $env:AUTOMATION_BUNDLE_REGISTRATION_PYTHON = $interpreter
    Invoke-PortableCommand -Executable $npm -CommandArguments @('run','typecheck') -Directory $layout.GoLogin
    Invoke-PortableCommand -Executable $npm -CommandArguments @('run','ui:build') -Directory $layout.GoLogin
    $compiler = Get-CSharpCompiler
    if (!$compiler) { throw 'C# compiler is missing. Native helpers were not prepared. Install the supported .NET Framework developer tools and retry.' }
    foreach ($definition in (Get-NativeHostDefinitions -Layout $layout)) {
        $arguments = @('/nologo','/target:exe',('/platform:'+$definition.Platform),('/out:'+$definition.Executable))
        foreach ($reference in $definition.References) { $arguments += '/reference:'+$reference }
        $arguments += $definition.Source
        Invoke-PortableCommand -Executable $compiler -CommandArguments $arguments -Directory $layout.Root
        Write-NativeHostManifest -Definition $definition
    }
    Write-Host 'TOOLS_BUILT_CONFIGURATION_PENDING'
    Write-Host 'No application was launched, no old transfer package was imported, and native-host Registry was not changed.'
    Write-Host 'Follow NEW-MACHINE-SETUP.md for configuration, staged state review and Nói provisioning before starting automation.'
} finally {
    $base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
    $full = [IO.Path]::GetFullPath($temporary)
    if ($full.StartsWith($base,[StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $full).StartsWith('automation-bundle-tools-') -and (Test-Path -LiteralPath $full)) { Remove-Item -LiteralPath $full -Recurse -Force }
}
