[CmdletBinding()]
param(
    [switch]$SkipRegistry,
    [switch]$Runtime
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Bundle.Common.ps1')
$layout = Get-BundleLayout -ScriptsDirectory $PSScriptRoot
$script:FailureCount = 0
$script:WarningCount = 0

function Write-Result {
    param([string]$Level, [string]$Label, [string]$Detail = '')
    $color = switch ($Level) {
        'OK' { 'Green' }
        'WARNING' { 'Yellow' }
        'ERROR' { 'Red' }
        default { 'Gray' }
    }
    $suffix = if ([string]::IsNullOrWhiteSpace($Detail)) { '' } else { " - $Detail" }
    Write-Host "[$Level] $Label$suffix" -ForegroundColor $color
    if ($Level -eq 'ERROR') { $script:FailureCount += 1 }
    if ($Level -eq 'WARNING') { $script:WarningCount += 1 }
}

function Confirm-Path {
    param([string]$Label, [string]$Path, [switch]$Directory)
    $pathType = if ($Directory) { 'Container' } else { 'Leaf' }
    if (Test-Path -LiteralPath $Path -PathType $pathType) {
        Write-Result 'OK' $Label $Path
        return $true
    }
    Write-Result 'ERROR' $Label "Missing: $Path"
    return $false
}

function Invoke-Captured {
    param([string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory)
    Push-Location -LiteralPath $WorkingDirectory
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $output = (& $FilePath @Arguments 2>&1 | Out-String).Trim()
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
        Pop-Location
    }
    [pscustomobject]@{ Output = $output; ExitCode = $code }
}

Write-Host "Automation Bundle Doctor`nRoot: $($layout.Root)`n"

if ([Environment]::Is64BitOperatingSystem) {
    Write-Result 'OK' 'Windows architecture' 'x64'
} else {
    Write-Result 'ERROR' 'Windows architecture' 'x64 Windows is required'
}
Write-Result 'OK' 'PowerShell' $PSVersionTable.PSVersion.ToString()

$pathsOk = $true
$pathsOk = (Confirm-Path 'Bundle root' $layout.Root -Directory) -and $pathsOk
$pathsOk = (Confirm-Path 'Uzebekistan module' $layout.Uzbekistan -Directory) -and $pathsOk
$pathsOk = (Confirm-Path 'chkrr module' $layout.Chkrr -Directory) -and $pathsOk
$pathsOk = (Confirm-Path 'GoLogin module' $layout.GoLogin -Directory) -and $pathsOk
$pathsOk = (Confirm-Path 'Portable Python resolver' (Join-Path $layout.Uzbekistan 'portable_paths.py')) -and $pathsOk
$pathsOk = (Confirm-Path 'Window arranger' (Join-Path $layout.Uzbekistan 'window-arranger\arrange-orbita-gui.ps1')) -and $pathsOk
$pathsOk = (Confirm-Path 'Bundle launcher' (Join-Path $layout.Root 'start.bat')) -and $pathsOk
$pythonCaches = @(Get-ChildItem -LiteralPath $layout.Uzbekistan -Directory -Filter '__pycache__' -Recurse -Force -ErrorAction SilentlyContinue)
if ($pythonCaches.Count -eq 0) {
    Write-Result 'OK' 'Extension directory hygiene' 'no __pycache__ directories'
} else {
    Write-Result 'ERROR' 'Extension directory hygiene' (($pythonCaches | ForEach-Object { $_.FullName }) -join '; ')
}

$node = Resolve-CommandPath 'node.exe'
$npm = Resolve-CommandPath 'npm.cmd'
if (!$node) {
    Write-Result 'ERROR' 'Node.js' 'node.exe was not found'
} else {
    $nodeCheck = Invoke-Captured $node @('--version') $layout.Root
    if ($nodeCheck.ExitCode -eq 0 -and $nodeCheck.Output -match '^v(?<major>\d+)\.') {
        if ([int]$Matches.major -ge 20) { Write-Result 'OK' 'Node.js' $nodeCheck.Output }
        else { Write-Result 'ERROR' 'Node.js' "20+ required; found $($nodeCheck.Output)" }
    } else {
        Write-Result 'ERROR' 'Node.js' $nodeCheck.Output
    }
}
if ($npm) {
    $npmCheck = Invoke-Captured $npm @('--version') $layout.Root
    if ($npmCheck.ExitCode -eq 0) { Write-Result 'OK' 'npm' $npmCheck.Output }
    else { Write-Result 'ERROR' 'npm' $npmCheck.Output }
} else {
    Write-Result 'ERROR' 'npm' 'npm.cmd was not found'
}

$python = $null
try {
    $python = Get-PythonCommand -BundleRoot $layout.Root
    $versionArguments = @($python.Arguments) + @('--version')
    $pythonCheck = Invoke-Captured $python.Executable $versionArguments $layout.Root
    if ($pythonCheck.ExitCode -eq 0 -and $pythonCheck.Output -match 'Python\s+(?<major>\d+)\.(?<minor>\d+)') {
        if ([int]$Matches.major -gt 3 -or ([int]$Matches.major -eq 3 -and [int]$Matches.minor -ge 10)) {
            Write-Result 'OK' 'Python' "$($pythonCheck.Output) via $($python.Source)"
        } else {
            Write-Result 'ERROR' 'Python' "3.10+ required; found $($pythonCheck.Output)"
        }
    } else {
        Write-Result 'ERROR' 'Python' $pythonCheck.Output
    }
} catch {
    Write-Result 'ERROR' 'Python' $_.Exception.Message
}

$compiler = Get-CSharpCompiler
if ($compiler) { Write-Result 'OK' 'C# compiler' $compiler }
else { Write-Result 'WARNING' 'C# compiler' 'csc.exe was not found; it is build-only when current prepared native hosts are present' }
$goLogin = Get-GoLoginExecutable
if ($goLogin) { Write-Result 'OK' 'GoLogin' $goLogin }
else { Write-Result 'ERROR' 'GoLogin' 'GoLogin.exe was not found; set GOLOGIN_APP_PATH if installed elsewhere' }

$packageLock = Join-Path $layout.GoLogin 'package-lock.json'
Confirm-Path 'package-lock.json' $packageLock | Out-Null
$nodeModules = Join-Path $layout.GoLogin 'node_modules'
if (Confirm-Path 'Node dependencies' $nodeModules -Directory) {
    if ($npm) {
        $dependencyCheck = Invoke-Captured $npm @('ls', '--depth=0', '--ignore-scripts') $layout.GoLogin
        if ($dependencyCheck.ExitCode -eq 0) { Write-Result 'OK' 'npm dependency tree' 'complete' }
        else { Write-Result 'ERROR' 'npm dependency tree' $dependencyCheck.Output }
    }
}

foreach ($output in @(
    (Join-Path $layout.GoLogin 'out\main\main.js'),
    (Join-Path $layout.GoLogin 'out\preload\preload.cjs'),
    (Join-Path $layout.GoLogin 'out\renderer\index.html'),
    (Join-Path $layout.GoLogin 'node_modules\electron\dist\electron.exe')
)) {
    Confirm-Path 'Production runtime' $output | Out-Null
}

if ($node) {
    $serverSyntax = Invoke-Captured $node @('--check', (Join-Path $layout.Chkrr 'server.js')) $layout.Chkrr
    if ($serverSyntax.ExitCode -eq 0) { Write-Result 'OK' 'chkrr server syntax' 'node --check passed' }
    else { Write-Result 'ERROR' 'chkrr server syntax' $serverSyntax.Output }
}

if ($python) {
    $pythonFiles = @(Get-ChildItem -LiteralPath $layout.Uzbekistan -Filter '*.py' -File -Recurse | Where-Object { $_.FullName -notmatch '\\__pycache__\\' } | ForEach-Object { $_.FullName })
    $astScript = "import ast,pathlib,sys;[ast.parse(pathlib.Path(raw).read_text(encoding='utf-8-sig'),filename=raw) for raw in sys.argv[1:]];print('parsed %d Python file(s)' % (len(sys.argv)-1))"
    $astArguments = @($python.Arguments) + @('-B', '-c', $astScript) + $pythonFiles
    $astCheck = Invoke-Captured $python.Executable $astArguments $layout.Uzbekistan
    if ($astCheck.ExitCode -eq 0) { Write-Result 'OK' 'Python syntax' $astCheck.Output }
    else { Write-Result 'ERROR' 'Python syntax' $astCheck.Output }
}

$ids = Get-ExpectedExtensionIds
$extensionManifests = @(
    [pscustomobject]@{ Label = 'Uzebekistan extension ID'; Path = Join-Path $layout.Uzbekistan 'manifest.json'; Expected = $ids.Uzbekistan },
    [pscustomobject]@{ Label = 'ChatGPT helper extension ID'; Path = Join-Path $layout.GoLogin 'extensions\chatgpt-login-helper\manifest.json'; Expected = $ids.ChatGptHelper }
)
foreach ($item in $extensionManifests) {
    try {
        $actual = Get-ChromiumExtensionId -ManifestPath $item.Path
        if ($actual -eq $item.Expected) { Write-Result 'OK' $item.Label $actual }
        else { Write-Result 'ERROR' $item.Label "Expected $($item.Expected), found $actual" }
    } catch {
        Write-Result 'ERROR' $item.Label $_.Exception.Message
    }
}

$definitions = Get-NativeHostDefinitions -Layout $layout
foreach ($definition in $definitions) {
    $sourceExists = Confirm-Path "$($definition.Name) source" $definition.Source
    $exeExists = Confirm-Path "$($definition.Name) executable" $definition.Executable
    if ($sourceExists -and $exeExists) {
        if ((Get-Item -LiteralPath $definition.Executable).LastWriteTimeUtc -ge (Get-Item -LiteralPath $definition.Source).LastWriteTimeUtc) {
            Write-Result 'OK' "$($definition.Name) build freshness" 'executable is current'
        } else {
            Write-Result 'ERROR' "$($definition.Name) build freshness" 'source is newer than executable'
        }
    }
    if (Confirm-Path "$($definition.Name) manifest" $definition.Manifest) {
        try {
            $manifest = Get-Content -LiteralPath $definition.Manifest -Raw | ConvertFrom-Json
            $expectedPath = [IO.Path]::GetFullPath($definition.Executable)
            $origins = @($manifest.allowed_origins)
            $expectedOrigin = "chrome-extension://$($definition.ExtensionId)/"
            if ([string]$manifest.path -ne $expectedPath) {
                Write-Result 'ERROR' "$($definition.Name) manifest path" "Expected $expectedPath, found $($manifest.path)"
            } else {
                Write-Result 'OK' "$($definition.Name) manifest path" $expectedPath
            }
            if ($origins.Count -eq 1 -and $origins[0] -eq $expectedOrigin) {
                Write-Result 'OK' "$($definition.Name) allowed origin" $expectedOrigin
            } else {
                Write-Result 'ERROR' "$($definition.Name) allowed origin" ($origins -join ', ')
            }
        } catch {
            Write-Result 'ERROR' "$($definition.Name) manifest JSON" $_.Exception.Message
        }
    }
}

if ($SkipRegistry) {
    Write-Result 'WARNING' 'Native messaging Registry' 'skipped by request; no Registry values were changed'
} else {
    foreach ($root in (Get-NativeMessagingRegistryRoots)) {
        foreach ($definition in $definitions) {
            $keyPath = Join-Path $root $definition.Name
            if (!(Test-Path -LiteralPath $keyPath)) {
                Write-Result 'ERROR' 'Native messaging Registry' "Missing: $keyPath"
                continue
            }
            $actual = (Get-Item -LiteralPath $keyPath).GetValue('')
            $expected = [IO.Path]::GetFullPath($definition.Manifest)
            if ([string]$actual -eq $expected) {
                Write-Result 'OK' 'Native messaging Registry' "$keyPath -> $expected"
            } else {
                Write-Result 'ERROR' 'Native messaging Registry' "$keyPath points to $actual"
            }
        }
    }
}

$machineRoots = @(
    'HKLM:\Software\Google\Chrome\NativeMessagingHosts',
    'HKLM:\Software\Chromium\NativeMessagingHosts',
    'HKLM:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts',
    'HKLM:\Software\Microsoft\Edge\NativeMessagingHosts',
    'HKLM:\Software\WOW6432Node\Google\Chrome\NativeMessagingHosts',
    'HKLM:\Software\WOW6432Node\Microsoft\Edge\NativeMessagingHosts'
)
foreach ($root in $machineRoots) {
    foreach ($definition in $definitions) {
        $keyPath = Join-Path $root $definition.Name
        if (Test-Path -LiteralPath $keyPath) {
            $value = (Get-Item -LiteralPath $keyPath).GetValue('')
            if ([string]$value -ne [IO.Path]::GetFullPath($definition.Manifest)) {
                Write-Result 'WARNING' 'Machine-level native host entry' "$keyPath points to $value"
            }
        }
    }
}

$runtimeFiles = @()
$runtimeFiles += Get-ChildItem -LiteralPath $layout.Uzbekistan -File -Recurse | Where-Object { $_.Extension -in @('.py', '.cs', '.js', '.bat', '.ps1', '.json', '.html') }
$runtimeFiles += Get-ChildItem -LiteralPath $layout.Chkrr -File -Recurse | Where-Object { $_.Extension -in @('.js', '.json', '.html') }
$runtimeFiles += Get-ChildItem -LiteralPath (Join-Path $layout.GoLogin 'src') -File -Recurse | Where-Object { $_.Extension -in @('.ts', '.tsx', '.js') }
$runtimeFiles += Get-ChildItem -LiteralPath (Join-Path $layout.GoLogin 'scripts') -File -Recurse | Where-Object { $_.Extension -in @('.ts', '.ps1', '.js') }
$runtimeFiles += Get-Item -LiteralPath (Join-Path $layout.GoLogin 'package.json')
$runtimeFiles += Get-Item -LiteralPath (Join-Path $layout.GoLogin 'Start GoLogin Operator.bat')
$generatedManifests = @($definitions | ForEach-Object { [IO.Path]::GetFullPath($_.Manifest) })
$scanFiles = @($runtimeFiles | Where-Object { $generatedManifests -notcontains [IO.Path]::GetFullPath($_.FullName) } | Sort-Object FullName -Unique)
$stalePatterns = @('HuyHaySuy', 'C:\New_folder', 'C:/New_folder')
$staleMatches = @(Select-String -LiteralPath ($scanFiles | ForEach-Object { $_.FullName }) -SimpleMatch -Pattern $stalePatterns -ErrorAction SilentlyContinue)
if ($staleMatches.Count -eq 0) {
    Write-Result 'OK' 'Stale machine path scan' "No source references to $($stalePatterns -join ', ')"
} else {
    $details = $staleMatches | Select-Object -First 5 | ForEach-Object { "$($_.Path):$($_.LineNumber)" }
    Write-Result 'ERROR' 'Stale machine path scan' ($details -join '; ')
}

$resultsParent = Split-Path -Parent (Join-Path $layout.Chkrr 'results.txt')
Confirm-Path 'chkrr results directory' $resultsParent -Directory | Out-Null

foreach ($secretState in @(
    [pscustomobject]@{ Label = 'Cliproxy/local environment'; Path = Join-Path $layout.GoLogin '.env.local' },
    [pscustomobject]@{ Label = 'Account input'; Path = Join-Path $layout.GoLogin 'test.txt' },
    [pscustomobject]@{ Label = 'Google Sheet status secret'; Path = Join-Path $layout.Uzbekistan 'google_sheet_status_config.json' }
)) {
    if (Test-Path -LiteralPath $secretState.Path -PathType Leaf) {
        Write-Result 'OK' $secretState.Label 'configured (value not displayed)'
    } else {
        Write-Result 'WARNING' $secretState.Label "not configured: $($secretState.Path)"
    }
}

$sourceUzbekManifest = Get-Content -LiteralPath (Join-Path $layout.Uzbekistan 'manifest.json') -Raw | ConvertFrom-Json
$sourceChatManifest = Get-Content -LiteralPath (Join-Path $layout.GoLogin 'extensions\chatgpt-login-helper\manifest.json') -Raw | ConvertFrom-Json
$extensionRoots = @(
    $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.gologin\extensions\user-extensions' }),
    $(if ($env:APPDATA) { Join-Path $env:APPDATA 'Gologin\extensions\user-extensions' }),
    $(if ($env:APPDATA) { Join-Path $env:APPDATA 'GoLogin\extensions\user-extensions' })
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Sort-Object -Unique
if ($extensionRoots.Count -eq 0) {
    Write-Result 'WARNING' 'GoLogin extension inventory' 'No local user-extensions directory was found; let profiles sync first'
} else {
    $inventory = @()
    foreach ($root in $extensionRoots) {
        foreach ($manifestPath in (Get-ChildItem -LiteralPath $root -Filter 'manifest.json' -File -Recurse -ErrorAction SilentlyContinue)) {
            try {
                $manifest = Get-Content -LiteralPath $manifestPath.FullName -Raw | ConvertFrom-Json
                if (![string]::IsNullOrWhiteSpace([string]$manifest.key)) {
                    $inventory += [pscustomobject]@{
                        Id = Get-ChromiumExtensionId -ManifestPath $manifestPath.FullName
                        Name = [string]$manifest.name
                        Version = [string]$manifest.version
                        ManifestPath = $manifestPath.FullName
                    }
                }
            } catch {
                # Malformed unrelated copies are ignored; source manifests are checked above.
            }
        }
    }
    foreach ($extension in @(
        [pscustomobject]@{ Label = 'Uzebekistan GoLogin copies'; Id = $ids.Uzbekistan; Version = [string]$sourceUzbekManifest.version },
        [pscustomobject]@{ Label = 'ChatGPT helper GoLogin copies'; Id = $ids.ChatGptHelper; Version = [string]$sourceChatManifest.version }
    )) {
        $copies = @($inventory | Where-Object { $_.Id -eq $extension.Id })
        if ($copies.Count -eq 0) {
            Write-Result 'WARNING' $extension.Label 'none found; install/sync the extension into the required profiles'
        } else {
            $current = @($copies | Where-Object { $_.Version -eq $extension.Version }).Count
            Write-Result 'OK' $extension.Label "$($copies.Count) found; $current at source version $($extension.Version)"
            if ($current -lt $copies.Count) {
                Write-Result 'WARNING' "$($extension.Label) version drift" "$($copies.Count - $current) copy/copies are older or different"
            }
        }
    }
    $legacyUzbekistanCopies = @($inventory | Where-Object {
        $_.Name -match '^Uzebekistan(?:\s+v[0-9]+(?:\.[0-9]+)*)?$' -and
        $_.Id -ne $ids.Uzbekistan
    })
    if ($legacyUzbekistanCopies.Count -eq 0) {
        Write-Result 'OK' 'Legacy Uzebekistan extension IDs' 'none found'
    } else {
        Write-Result 'WARNING' 'Legacy Uzebekistan extension IDs' "$($legacyUzbekistanCopies.Count) copy/copies can run obsolete checkout code; run scripts\sync-gologin-extensions.ps1 with all profile browsers closed"
    }
}

if ($Runtime) {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/' -Method Get -TimeoutSec 2
        if ($health.service -eq 'chkrr' -and $health.status -eq 'running') {
            Write-Result 'OK' 'chkrr runtime' "port 3000; $($health.totalSaved) saved result(s)"
        } else {
            Write-Result 'ERROR' 'chkrr runtime' 'port 3000 responded, but it was not the expected service'
        }
    } catch {
        Write-Result 'ERROR' 'chkrr runtime' 'http://127.0.0.1:3000 is not healthy'
    }

    try {
        $cdp = Invoke-RestMethod -Uri 'http://127.0.0.1:9223/json/version' -Method Get -TimeoutSec 2
        Write-Result 'OK' 'GoLogin CDP runtime' ([string]$cdp.Browser)
    } catch {
        Write-Result 'ERROR' 'GoLogin CDP runtime' 'http://127.0.0.1:9223/json/version is not healthy'
    }

    $authPath = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'GLA ChatGPT Login Helper\bridge-auth.json' } else { $null }
    if ($authPath -and (Test-Path -LiteralPath $authPath -PathType Leaf)) {
        try {
            $auth = Get-Content -LiteralPath $authPath -Raw | ConvertFrom-Json
            $bridgePort = [int]$auth.port
            if (Test-LocalTcpPort -Port $bridgePort) { Write-Result 'OK' 'ChatGPT bridge runtime' "listening on 127.0.0.1:$bridgePort" }
            else { Write-Result 'ERROR' 'ChatGPT bridge runtime' "auth state exists but port $bridgePort is closed" }
        } catch {
            Write-Result 'ERROR' 'ChatGPT bridge runtime' 'bridge auth state is invalid'
        }
    } else {
        Write-Result 'ERROR' 'ChatGPT bridge runtime' 'bridge auth state is absent; start GoLogin Operator first'
    }

    foreach ($portInfo in @(
        [pscustomobject]@{ Port = 5173; Label = 'Vite development server' },
        [pscustomobject]@{ Port = 7654; Label = 'GoLogin internal listener' },
        [pscustomobject]@{ Port = 8765; Label = 'Legacy country helper' }
    )) {
        $state = if (Test-LocalTcpPort -Port $portInfo.Port) { 'listening' } else { 'not listening' }
        Write-Result 'INFO' $portInfo.Label "port $($portInfo.Port) is $state"
    }
}

Write-Host "`nSummary: $script:FailureCount error(s), $script:WarningCount warning(s)."
if ($script:FailureCount -gt 0) { exit 1 }
exit 0
