param([string]$Destination = 'C:\AutomationBundle')
$ErrorActionPreference = 'Stop'
$repository = 'https://github.com/hyle-prime/Automation-Bundle.git'

function Refresh-DownloadPath {
    $env:PATH = [Environment]::GetEnvironmentVariable('PATH','Machine') + ';' + [Environment]::GetEnvironmentVariable('PATH','User')
}
function Invoke-DownloadGit {
    param([string[]]$GitArguments)
    & git.exe @GitArguments
    if ($LASTEXITCODE -ne 0) { throw 'Git operation failed. Existing files were preserved. Authenticate with access to the private repository and retry.' }
}
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or ![Environment]::Is64BitOperatingSystem) { throw 'Windows x64 is required.' }
Refresh-DownloadPath
if (!(Get-Command git.exe -ErrorAction SilentlyContinue)) {
    if (!(Get-Command winget.exe -ErrorAction SilentlyContinue)) { throw 'Install Git for Windows from https://git-scm.com/downloads/win, then run this downloader again.' }
    & winget.exe install --id Git.Git --exact --source winget --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -notin @(0,3010)) { throw 'Git installation failed.' }
    Refresh-DownloadPath
}
if (!(Get-Command git.exe -ErrorAction SilentlyContinue)) { throw 'Git is unavailable. Open a new terminal and retry.' }
& git.exe lfs version
if ($LASTEXITCODE -ne 0) {
    if (!(Get-Command winget.exe -ErrorAction SilentlyContinue)) { throw 'Install Git LFS from https://git-lfs.com and retry.' }
    & winget.exe install --id GitHub.GitLFS --exact --source winget --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -notin @(0,3010)) { throw 'Git LFS installation failed.' }
    Refresh-DownloadPath
    & git.exe lfs version
    if ($LASTEXITCODE -ne 0) { throw 'Git LFS remains unavailable.' }
}
$target = [IO.Path]::GetFullPath($Destination)
if ($target.StartsWith('\\') -or $target.Length -gt 100) { throw 'Choose a short local path such as C:\AutomationBundle.' }
$item = [IO.DirectoryInfo]$target
while ($null -ne $item) {
    if ($item.Exists -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Reparse-point destination refused.' }
    $item = $item.Parent
}
$oldSmudge = $env:GIT_LFS_SKIP_SMUDGE
$env:GIT_LFS_SKIP_SMUDGE = '1'
try {
    if (Test-Path -LiteralPath $target) {
        if (!(Test-Path -LiteralPath (Join-Path $target '.git'))) { throw 'Destination exists without Git. Select a new path. Nothing was overwritten.' }
        $origin = & git.exe -C $target remote get-url origin
        if ($LASTEXITCODE -ne 0 -or $origin -ine $repository) { throw 'Destination belongs to another repository or remote.' }
        $dirty = & git.exe -C $target status --porcelain
        if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Destination has local changes. Select a new path or review them separately.' }
        $sparse = & git.exe -C $target config --get core.sparseCheckout
        if ($sparse -eq 'true') { throw 'Sparse checkout is incomplete. Select a new destination.' }
        Invoke-DownloadGit -GitArguments @('-C',$target,'fetch','--depth','1','origin','main')
        Invoke-DownloadGit -GitArguments @('-C',$target,'merge','--ff-only','origin/main')
    } else {
        Invoke-DownloadGit -GitArguments @('-c','core.longpaths=true','clone','--depth','1','--single-branch','--branch','main',$repository,$target)
    }
} finally { $env:GIT_LFS_SKIP_SMUDGE = $oldSmudge }
Invoke-DownloadGit -GitArguments @('-C',$target,'config','core.longpaths','true')
Invoke-DownloadGit -GitArguments @('-C',$target,'lfs','install','--local')
Invoke-DownloadGit -GitArguments @('-C',$target,'lfs','pull')
Invoke-DownloadGit -GitArguments @('-C',$target,'lfs','fsck')
Invoke-DownloadGit -GitArguments @('-C',$target,'fsck','--no-reflogs')
$head = & git.exe -C $target rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw 'Cannot read checkout commit.' }
$remote = & git.exe -C $target rev-parse origin/main
if ($LASTEXITCODE -ne 0 -or $head -ne $remote) { throw 'Checkout differs from origin/main. No reset was performed.' }
Write-Host "Download verified at commit $head. Run INSTALL-TOOLS.cmd in $target. Account configuration and state restoration remain separate."
