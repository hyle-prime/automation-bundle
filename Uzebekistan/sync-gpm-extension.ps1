param(
  [string]$SourceDirectory = 'build\extension',
  [switch]$Apply
)
$ErrorActionPreference = 'Stop'

# Default execution only inventories targets and writes a local plan report.
# -Apply updates browser assets only; it never starts/stops profiles or edits settings.
function Get-SafeDirectory([string]$Path, [string]$Within = '') {
  if ($Path -match '(^|[\\/])\.\.([\\/]|$)') { throw 'Parent traversal is forbidden.' }
  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
  if ($Within -and -not $full.StartsWith($Within.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Directory is outside its approved root.'
  }
  $item = Get-Item -LiteralPath $full -Force
  if (-not $item.PSIsContainer) { throw 'Expected a directory.' }
  while ($null -ne $item) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse directories are forbidden.' }
    $item = $item.Parent
  }
  return $full
}
function Get-SafeHash([string]$Path, [switch]$Optional) {
  if (-not (Test-Path -LiteralPath $Path)) {
    if ($Optional) { return $null }
    throw 'Required asset is missing.'
  }
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Asset must be a regular file.' }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}
function Read-Manifest([string]$Directory) {
  $path = Join-Path $Directory 'manifest.json'
  $null = Get-SafeHash $path
  return (Get-Content -LiteralPath $path -Raw | ConvertFrom-Json)
}
function Find-Extension([string]$Root) {
  $rootPath = Get-SafeDirectory $Root
  $extensionMatches = @()
  foreach ($child in Get-ChildItem -LiteralPath $rootPath -Directory -Force) {
    $childPath = Get-SafeDirectory $child.FullName $rootPath
    if (Test-Path -LiteralPath (Join-Path $childPath 'manifest.json')) {
      $manifest = Read-Manifest $childPath
      if ($manifest.key -ceq $sourceManifest.key -and $manifest.name -match '^Uzebekistan(?:\s|$)') { $extensionMatches += $childPath }
    }
  }
  if ($extensionMatches.Count -ne 1) { throw "Expected exactly one matching extension; found $($extensionMatches.Count)." }
  return $extensionMatches[0]
}
function Set-Asset([string]$From, [string]$To) {
  $null = Get-SafeDirectory ([IO.Path]::GetDirectoryName($To))
  $null = Get-SafeHash $To -Optional
  $temp = Join-Path ([IO.Path]::GetDirectoryName($To)) ('.saf-sync-' + [Guid]::NewGuid().ToString('N') + '.tmp')
  try {
    [IO.File]::Copy($From, $temp, $false)
    if (Test-Path -LiteralPath $To) { [IO.File]::Replace($temp, $To, [System.Management.Automation.Language.NullString]::Value) }
    else { [IO.File]::Move($temp, $To) }
  } finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
  }
}

$projectRoot = Get-SafeDirectory $PSScriptRoot
$sourcePath = if ([IO.Path]::IsPathRooted($SourceDirectory)) { Get-SafeDirectory $SourceDirectory } else { Get-SafeDirectory (Join-Path $projectRoot $SourceDirectory) $projectRoot }
$assets = @('manifest.json', 'icon.png', 'background.js', 'content.js', 'iframe-filler.js',
  'popup.html', 'popup.js', 'clipboard.html', 'clipboard.js', 'page-bridge.js',
  'billing-trusted-client.js', 'billing-trusted-input.js', 'timing-config.js', 'timing-utils.js',
  'plus-checkout-background.js', 'plus-checkout-content.js', 'plus-checkout-main.js', 'plus-checkout-shared.js',
  'checkout-grade.js', 'graded-checkout-background.js')
$buildText = Get-Content -LiteralPath (Join-Path $projectRoot 'build-extension.ps1') -Raw
$buildList = [regex]::Match($buildText, '(?s)\$files\s*=\s*@\((.*?)\)').Groups[1].Value
$buildAssets = @([regex]::Matches($buildList, "'([^']+)'") | ForEach-Object { $_.Groups[1].Value })
if ($buildAssets.Count -ne 20 -or @(Compare-Object ($assets | Sort-Object) ($buildAssets | Sort-Object)).Count) { throw 'Build asset list differs from approved 20 assets.' }
$sourceItems = @(Get-ChildItem -LiteralPath $sourcePath -Force)
if ($sourceItems.Count -ne 20 -or @($sourceItems | Where-Object PSIsContainer).Count -or @(Compare-Object ($assets | Sort-Object) ($sourceItems.Name | Sort-Object)).Count) { throw 'Source must contain exactly 20 flat browser assets.' }
$sourceHashes = @{}
foreach ($asset in $assets) { $sourceHashes[$asset] = Get-SafeHash (Join-Path $sourcePath $asset) }
$sourceManifest = Read-Manifest $sourcePath
if ($sourceManifest.version -ne '1.0.81' -or $sourceManifest.name -notmatch '^Uzebekistan(?:\s|$)' -or -not $sourceManifest.key) { throw 'Source must be the keyed Uzebekistan v1.0.81 release.' }
$sha = [Security.Cryptography.SHA256]::Create()
try { $keyHash = $sha.ComputeHash([Convert]::FromBase64String($sourceManifest.key)) } finally { $sha.Dispose() }
$extensionId = -join ($keyHash[0..15] | ForEach-Object { [char](97 + ($_ -shr 4)); [char](97 + ($_ -band 15)) })
if ($extensionId -cne 'oeiofggfobphplhofdknonobekddbpgm') { throw 'Unexpected extension key identity.' }

$documents = [Environment]::GetFolderPath('MyDocuments')
$gpmRoot = Get-SafeDirectory (Join-Path $documents 'GPMLogin')
$settingsPath = Join-Path $gpmRoot 'setting.dat'
$settingsHash = Get-SafeHash $settingsPath
$rootManifestPath = Join-Path $projectRoot 'manifest.json'
$rootManifestHash = Get-SafeHash $rootManifestPath
$settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
if (-not [IO.Path]::IsPathRooted([string]$settings.ProfileSavePath)) { throw 'ProfileSavePath must be absolute.' }
$profileRoot = Get-SafeDirectory $settings.ProfileSavePath

# Verify the configured matching default source rather than overwriting the project.
$defaultMatches = @()
foreach ($directory in @($settings.DefaultExtensions)) {
  if (Test-Path -LiteralPath (Join-Path $directory 'manifest.json')) {
    $manifest = Read-Manifest (Get-SafeDirectory $directory)
    if ($manifest.key -ceq $sourceManifest.key -and $manifest.name -match '^Uzebekistan(?:\s|$)') { $defaultMatches += (Get-SafeDirectory $directory) }
  }
}
if ($defaultMatches.Count -ne 1 -or ($defaultMatches[0] -ine $projectRoot -and $defaultMatches[0] -ine $sourcePath)) { throw 'Configured default extension must be this project source or release package.' }
foreach ($asset in $assets) { if ((Get-SafeHash (Join-Path $defaultMatches[0] $asset)) -cne $sourceHashes[$asset]) { throw 'Configured default source differs from release package.' } }

$profiles = @()
$inventoryMode = 'api'
try {
  $page = 1
  do {
    $response = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:19995/api/v3/profiles?page=$page&per_page=100" -TimeoutSec 15
    if (-not $response.success -or [int]$response.pagination.page -ne $page -or [int]$response.pagination.total_page -lt $page) { throw 'Invalid profile API pagination.' }
    if ($page -eq 1) { $total = [int]$response.pagination.total; $lastPage = [int]$response.pagination.total_page }
    if ([int]$response.pagination.total -ne $total -or [int]$response.pagination.total_page -ne $lastPage) { throw 'Profile list changed during pagination.' }
    $profiles += @($response.data | Select-Object id, name, profile_path)
    $page++
  } while ($page -le $lastPage)
  if ($total -ne 12 -or $profiles.Count -ne $total -or @($profiles.id | Sort-Object -Unique).Count -ne $total) { throw 'Expected exactly 12 unique API-registered profiles.' }
} catch [System.Net.Http.HttpRequestException], [System.Net.WebException] {
  # GPM may be intentionally closed while extension files are maintained.
  # In that state, accept only an exact, unambiguous set of 12 direct profile
  # directories containing the keyed extension; unrelated/stale directories
  # are ignored and every selected target is revalidated below.
  $inventoryMode = 'offline-keyed-directories'
  $profiles = @()
  foreach ($child in Get-ChildItem -LiteralPath $profileRoot -Directory -Force) {
    $directory = Get-SafeDirectory $child.FullName $profileRoot
    $extensionsRoot = Join-Path $directory 'Default\GPMSoft\Extensions'
    if (-not (Test-Path -LiteralPath $extensionsRoot)) { continue }
    $extensionMatches = @()
    foreach ($extension in Get-ChildItem -LiteralPath (Get-SafeDirectory $extensionsRoot $directory) -Directory -Force) {
      $manifestPath = Join-Path $extension.FullName 'manifest.json'
      if (-not (Test-Path -LiteralPath $manifestPath)) { continue }
      $manifest = Read-Manifest (Get-SafeDirectory $extension.FullName $directory)
      if ($manifest.key -ceq $sourceManifest.key -and $manifest.name -match '^Uzebekistan(?:\s|$)') { $extensionMatches += $extension.FullName }
    }
    if ($extensionMatches.Count -gt 1) { throw 'Offline profile contains duplicate keyed extension copies.' }
    if ($extensionMatches.Count -eq 1) {
      $profiles += [pscustomobject]@{ id = $null; name = $child.Name; profile_path = $child.Name }
    }
  }
  if ($profiles.Count -ne 12 -or @($profiles.profile_path | Sort-Object -Unique).Count -ne 12) { throw 'Offline inventory did not find exactly 12 unique keyed profile directories.' }
}

# Process command lines are inspected locally; only matched directory names enter the report.
$runningDirectories = @()
foreach ($process in Get-CimInstance Win32_Process) {
  if ($process.CommandLine -and $process.CommandLine -notmatch '(?:^|\s)--type=' -and $process.CommandLine -match '--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s]+))') {
    $directory = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
    $runningDirectories += [IO.Path]::GetFullPath($directory).TrimEnd('\', '/')
  }
}
$targets = @()
foreach ($profile in $profiles) {
  if (-not $profile.profile_path -or [IO.Path]::IsPathRooted($profile.profile_path) -or $profile.profile_path -match '[\\/:]|^\.{1,2}$|[. ]$') { throw 'Profile directory must be an unambiguous relative basename.' }
  $directory = Get-SafeDirectory (Join-Path $profileRoot $profile.profile_path) $profileRoot
  $target = Find-Extension (Get-SafeDirectory (Join-Path $directory 'Default\GPMSoft\Extensions') $directory)
  $targets += [pscustomobject]@{ kind = 'profile'; id = $profile.id; name = $profile.name; relativeProfileDirectory = $profile.profile_path; path = $target; pendingReload = ($runningDirectories -icontains $directory) }
}
if (@($targets.relativeProfileDirectory | Sort-Object -Unique).Count -ne 12) { throw 'Duplicate profile directories are forbidden.' }
$seed = Find-Extension (Join-Path $gpmRoot 'chrome_extensions')
$globalRoot = Get-SafeDirectory (Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'GPMLoginGlobal\Extensions')
$globalTarget = Get-SafeDirectory (Join-Path $globalRoot $extensionId) $globalRoot
$globalManifest = Read-Manifest $globalTarget
if ($globalManifest.key -cne $sourceManifest.key -or $globalManifest.name -notmatch '^Uzebekistan(?:\s|$)') { throw 'Global extension identity differs from source.' }
$targets += [pscustomobject]@{ kind = 'future-seed'; id = $null; name = 'chrome_extensions'; relativeProfileDirectory = $null; path = $seed; pendingReload = $false }
$targets += [pscustomobject]@{ kind = 'global-cache'; id = $extensionId; name = 'GPMLoginGlobal'; relativeProfileDirectory = $null; path = $globalTarget; pendingReload = $false }
if (@($targets.path | Sort-Object -Unique).Count -ne 14) { throw 'Expected 14 distinct target directories.' }
$targets = @($targets | Sort-Object kind, name, path)

# Preflight every target before backing up or changing any profile file.
$records = @()
foreach ($target in $targets) {
  $manifest = Read-Manifest $target.path
  if ($manifest.key -cne $sourceManifest.key -or $manifest.name -notmatch '^Uzebekistan(?:\s|$)' -or $manifest.version -notmatch '^\d+(?:\.\d+){0,3}$') { throw 'Target extension identity/version is invalid.' }
  $before = @{}
  foreach ($asset in $assets) { $before[$asset] = Get-SafeHash (Join-Path $target.path $asset) -Optional }
  $different = @($assets | Where-Object { $before[$_] -cne $sourceHashes[$_] })
  $records += [pscustomobject]@{ kind = $target.kind; id = $target.id; name = $target.name; relativeProfileDirectory = $target.relativeProfileDirectory; extensionDirectoryName = [IO.Path]::GetFileName($target.path); beforeVersion = $manifest.version; targetManifestVersion = '1.0.81'; observedManifestVersion = $manifest.version; pendingReload = $target.pendingReload; beforeHashes = $before; afterHashes = $before.Clone(); changedAssetCount = $different.Count; verified = ($different.Count -eq 0); status = $(if ($different.Count -eq 0) { 'already-current' } else { 'planned' }) }
}
$reportDirectory = Join-Path $projectRoot 'work\merge-v1.0.81'
$null = Get-SafeDirectory (Join-Path $projectRoot 'work') $projectRoot
New-Item -ItemType Directory -Path $reportDirectory -Force | Out-Null
$null = Get-SafeDirectory $reportDirectory $projectRoot
$reportPath = Join-Path $reportDirectory 'gpm-sync-report.json'
$null = Get-SafeHash $reportPath -Optional
$report = [ordered]@{ mode = $(if ($Apply) { 'apply' } else { 'dry-run' }); version = '1.0.81'; timestampUtc = [DateTime]::UtcNow.ToString('o'); inventoryMode = $inventoryMode; assetCount = 20; targetCount = 14; sourceHashes = $sourceHashes; defaultSourceVerified = $true; settingsUnchanged = $false; rootManifestUnchanged = $false; backupRelativeDirectory = $null; targets = $records; completed = $false; rollbackVerified = $null }
$changed = [Collections.Generic.List[object]]::new()
try {
  if ($Apply) {
    $backupRelative = 'backup\sync-gpm-v1.0.81-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
    $backupRoot = Join-Path $projectRoot $backupRelative
    $null = Get-SafeDirectory (Join-Path $projectRoot 'backup') $projectRoot
    if (Test-Path -LiteralPath $backupRoot) { throw 'Backup directory already exists.' }
    New-Item -ItemType Directory -Path $backupRoot | Out-Null
    $null = Get-SafeDirectory $backupRoot $projectRoot
    $report.backupRelativeDirectory = $backupRelative
    # Snapshot the existing asset names only, outside the profiles.
    for ($i = 0; $i -lt $targets.Count; $i++) {
      $backupTarget = Join-Path $backupRoot ('target-' + $i)
      New-Item -ItemType Directory -Path $backupTarget | Out-Null
      foreach ($asset in $assets) {
        $path = Join-Path $targets[$i].path $asset
        if ((Get-SafeHash $path -Optional) -cne $records[$i].beforeHashes[$asset]) { throw 'Target changed after preflight.' }
        if ($records[$i].beforeHashes[$asset]) {
          [IO.File]::Copy($path, (Join-Path $backupTarget $asset), $false)
          if ((Get-SafeHash (Join-Path $backupTarget $asset)) -cne $records[$i].beforeHashes[$asset]) { throw 'Backup hash verification failed.' }
        }
      }
    }
    # Canary is first. Each target is verified before the next begins; manifest is last.
    for ($i = 0; $i -lt $targets.Count; $i++) {
      $null = Get-SafeDirectory $targets[$i].path
      foreach ($asset in @($assets | Where-Object { $_ -ne 'manifest.json' }) + @('manifest.json')) {
        $from = Join-Path $sourcePath $asset
        $to = Join-Path $targets[$i].path $asset
        if ((Get-SafeHash $from) -cne $sourceHashes[$asset] -or (Get-SafeHash $to -Optional) -cne $records[$i].beforeHashes[$asset]) { throw 'Asset changed after preflight.' }
        if ($records[$i].beforeHashes[$asset] -cne $sourceHashes[$asset]) {
          Set-Asset $from $to
          $changed.Add([pscustomobject]@{ index = $i; asset = $asset; path = $to })
        }
      }
      foreach ($asset in $assets) {
        $records[$i].afterHashes[$asset] = Get-SafeHash (Join-Path $targets[$i].path $asset)
        if ($records[$i].afterHashes[$asset] -cne $sourceHashes[$asset]) { throw 'Post-copy hash verification failed.' }
      }
      $records[$i].verified = $true
      $records[$i].observedManifestVersion = (Read-Manifest $targets[$i].path).version
      $records[$i].status = if ($records[$i].changedAssetCount) { 'verified' } else { 'already-current' }
    }
  }
  $report.completed = $true
} catch {
  $report.completed = $false
  $report.rollbackVerified = $true
  for ($j = $changed.Count - 1; $j -ge 0; $j--) {
    $change = $changed[$j]
    try {
      if ((Get-SafeHash $change.path -Optional) -cne $sourceHashes[$change.asset]) { throw 'Changed asset has an external modification; refusing rollback overwrite.' }
      $oldHash = $records[$change.index].beforeHashes[$change.asset]
      if ($oldHash) { Set-Asset (Join-Path (Join-Path $backupRoot ('target-' + $change.index)) $change.asset) $change.path }
      else { Remove-Item -LiteralPath $change.path -Force }
      if ((Get-SafeHash $change.path -Optional) -cne $oldHash) { throw 'Rollback hash verification failed.' }
      $records[$change.index].status = 'rolled-back'
      $records[$change.index].verified = $false
    } catch { $report.rollbackVerified = $false; Write-Warning 'An asset could not be safely restored; inspect the local backup.' }
  }
  throw
} finally {
  for ($i = 0; $i -lt $records.Count; $i++) {
    $record = $records[$i]
    if ($record.status -eq 'rolled-back') {
      $target = $targets[$i]
      foreach ($asset in $assets) { $record.afterHashes[$asset] = Get-SafeHash (Join-Path $target.path $asset) -Optional }
      $record.observedManifestVersion = (Read-Manifest $target.path).version
    }
  }
  $report.settingsUnchanged = ((Get-SafeHash $settingsPath) -ceq $settingsHash)
  $report.rootManifestUnchanged = ((Get-SafeHash $rootManifestPath) -ceq $rootManifestHash)
  $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportPath -Encoding UTF8
}
if (-not $report.settingsUnchanged -or -not $report.rootManifestUnchanged) { throw 'Protected settings or root manifest changed during sync.' }
Write-Output "$($report.mode): 14 targets, 20 assets each; report work\merge-v1.0.81\gpm-sync-report.json"
