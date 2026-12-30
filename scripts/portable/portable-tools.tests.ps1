$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$count=0
function Assert-PortableTest {
    param([bool]$Condition,[string]$Name)
    if (!$Condition) { throw "FAIL $Name" }
    $script:count++
    Write-Host "PASS $Name"
}
$files=@('scripts\download-bundle.ps1','scripts\portable\install-tools.ps1','scripts\portable\Prerequisites.Common.ps1')
foreach($file in $files) {
    $tokens=$null;$errors=$null
    [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $file),[ref]$tokens,[ref]$errors)|Out-Null
    Assert-PortableTest ($errors.Count -eq 0) "PowerShell syntax $file"
}
$scriptText=Get-Content (Join-Path $PSScriptRoot 'install-tools.ps1') -Raw
$download=Get-Content (Join-Path $root 'scripts\download-bundle.ps1') -Raw
Assert-PortableTest ($scriptText -notmatch 'Unprotect-MigrationPayload|Import-PrivateState|Initialize-GitHubTransferState') 'Installer never imports legacy state'
Assert-PortableTest ($scriptText -notmatch 'Stop-Process|taskkill|Set-Item.*HKCU|Start-Process') 'Installer does not stop apps or directly launch automation'
Assert-PortableTest ($scriptText -match 'TOOLS_BUILT_CONFIGURATION_PENDING') 'Installer reports configuration pending'
Assert-PortableTest ($scriptText -match 'git-lfs.github.com/spec/v1') 'Installer rejects unhydrated LFS pointers'
Assert-PortableTest ($download -match "'merge','--ff-only'" -and $download -notmatch 'reset.*--hard|push.*--force') 'Downloader preserves divergent work'
Assert-PortableTest ($download -match "'lfs','pull'" -and $download -match "'lfs','fsck'") 'Downloader verifies LFS'
Assert-PortableTest ($download -notmatch 'github.*token|Authorization.*Bearer') 'Downloader uses Git authentication instead of embedded credentials'
$legacy=Get-Content (Join-Path $root 'scripts\install-on-new-machine.ps1') -Raw
$start=$legacy.IndexOf('function Write-Step {')
$end=$legacy.IndexOf('function Assert-MigrationPayloadTargets {')
$expected=$legacy.Substring($start,$end-$start).Replace("`r`n","`n").Trim()
$shared=Get-Content (Join-Path $PSScriptRoot 'Prerequisites.Common.ps1') -Raw
$actual=$shared.Substring($shared.IndexOf('function Write-Step {')).Replace("`r`n","`n").Trim()
Assert-PortableTest ($expected -ceq $actual) 'Copied prerequisites match reviewed legacy functions'
$tokens=$null;$errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseInput($scriptText,[ref]$tokens,[ref]$errors)
$definition=$ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Assert-CompletePortableCheckout'},$true)
Invoke-Expression $definition.Extent.Text
$versionDefinition=$ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-PortableNodeVersion'},$true)
Invoke-Expression $versionDefinition.Extent.Text
foreach($version in @('20.19.0','22.12.0','24.0.0')) { Assert-PortableTest (Test-PortableNodeVersion $version) "Supported Node version $version" }
foreach($version in @('18.20.0','20.18.0','22.11.0','invalid')) { Assert-PortableTest (!(Test-PortableNodeVersion $version)) "Unsupported Node version $version" }
$fixture=Join-Path ([IO.Path]::GetTempPath()) ('portable-checkout-tests-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fixture|Out-Null
try {
    $layout=[pscustomobject]@{Root=$fixture}
    $script:fakeSparse=$false
    $script:fakeGitFailure=$false
    $script:fixtureFiles=@('gologin-ui-automation\package.json','gologin-ui-automation\package-lock.json','gologin-ui-automation\python\requirements-registration.txt','gologin-ui-automation\extensions\chatgpt-login-helper\manifest.json','gologin-ui-automation\external\Noi-1.3.8\manifest.json','Uzebekistan\manifest.json','Uzebekistan\portable_paths.py','chkrr\chrome-extension-project\server.js',('t'+[char]0x1ec7+'p.txt'))
    foreach($file in $script:fixtureFiles) {
        $path=Join-Path $fixture $file
        New-Item -ItemType Directory -Path (Split-Path -Parent $path) -Force|Out-Null
        [IO.File]::WriteAllText($path,'fixture')
    }
    New-Item -ItemType Directory -Path (Join-Path $fixture '.git')|Out-Null
    function git.exe {
        $global:LASTEXITCODE=0
        if($args -contains 'config') { if($script:fakeSparse){'true'};return }
        if($args -contains 'ls-files') { if($script:fakeGitFailure){$global:LASTEXITCODE=1;return};$script:fixtureFiles;return }
        throw 'Unexpected mocked Git operation'
    }
    function Invoke-PortableCommand {
        param([string]$Executable,[string[]]$CommandArguments,[string]$Directory)
        if($Executable -ne 'git.exe' -or ($CommandArguments -join ' ') -ne 'lfs fsck') { throw 'Unexpected external operation in fixture' }
    }
    Assert-CompletePortableCheckout
    Assert-PortableTest $true 'Executable preflight accepts complete fixture and Unicode path'
    $pointer=Join-Path $fixture $script:fixtureFiles[-1]
    [IO.File]::WriteAllText($pointer,'version https://git-lfs.github.com/spec/v1')
    $rejected=$false
    try{Assert-CompletePortableCheckout}catch{$rejected=$_.Exception.Message -like 'Unhydrated LFS pointer*'}
    Assert-PortableTest $rejected 'Executable preflight rejects LFS pointer'
    [IO.File]::WriteAllText($pointer,'fixture')
    $script:fakeSparse=$true;$rejected=$false
    try{Assert-CompletePortableCheckout}catch{$rejected=$_.Exception.Message -like 'Sparse checkout refused*'}
    Assert-PortableTest $rejected 'Executable preflight rejects sparse checkout'
    $script:fakeSparse=$false;$script:fakeGitFailure=$true;$rejected=$false
    try{Assert-CompletePortableCheckout}catch{$rejected=$_.Exception.Message -like 'Cannot enumerate tracked files*'}
    Assert-PortableTest $rejected 'Executable preflight rejects Git enumeration failure'
    $script:fakeGitFailure=$false
    [IO.File]::Delete($pointer);$rejected=$false
    try{Assert-CompletePortableCheckout}catch{$rejected=$_.Exception.Message -like 'Tracked file missing*'}
    Assert-PortableTest $rejected 'Executable preflight rejects missing tracked file'
    [IO.File]::Delete((Join-Path $fixture $script:fixtureFiles[0]));$rejected=$false
    try{Assert-CompletePortableCheckout}catch{$rejected=$_.Exception.Message -like 'Incomplete download*'}
    Assert-PortableTest $rejected 'Executable preflight rejects missing required file'
} finally {
    $tempBase=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
    $resolved=[IO.Path]::GetFullPath($fixture)
    if($resolved.StartsWith($tempBase,[StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolved).StartsWith('portable-checkout-tests-')){Remove-Item -LiteralPath $resolved -Recurse -Force}
}
Write-Host "$count PASS / 0 FAIL"
