#Requires -Version 7.2
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Preview','Commit','Rollback')][string]$Mode,
  [Parameter(Mandatory)][string]$PromotionRoot,
  [Parameter(Mandatory)][string]$PackageReceipt,
  [Parameter(Mandatory)][string]$VerifiedGate,
  [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$VerifiedGateSha256
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if (!$IsWindows) { throw 'Windows only; no action.' }
$Target='C:\Users\HuyHaySuy\.gologin\extensions\user-extensions\celrkbkzcefwwhvtcbqyhcbhruoquimg'
$Id='elnmieemjggoaagamjielppdhnobgcob'
$Order=@('rank-local.js','rank-popup.js','worker.js','manifest.json')
$Names=@('clip-ui.js','cliproxy.js','icon128.png','icon16.png','icon32.png','icon48.png','manifest.json','model.js','popup.css','popup.html','popup.js','rank-local.js','rank-popup.js','toast.js','worker.js')
$Cap=512KB
function Assert-True($ok,[string]$why) { if (!$ok) { throw $why } }
function Hash([string]$p) { (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash.ToLowerInvariant() }
function Canonical([string]$p) {
  Assert-True ($p -cmatch '^[A-Za-z]:\\[^\r\n:*?"<>|]+$' -and [IO.Path]::GetFullPath($p) -ceq $p) 'Require an exact absolute local path.'
  $root=[IO.Path]::GetPathRoot($p)
  $drive=[IO.DriveInfo]::new($root)
  Assert-True ($drive.DriveType -eq 'Fixed' -and $drive.DriveFormat -eq 'NTFS') 'Require fixed local NTFS.'
}
function Directory([string]$p) {
  Canonical $p
  for ($path=$p; $path; $path=[IO.Path]::GetDirectoryName($path)) {
    $i=Get-Item -LiteralPath $path -Force
    Assert-True ($i.PSIsContainer -and !($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) 'Directory or ancestor is reparse/non-directory.'
  }
}
function Ordinary([string]$p,[long]$max=$Cap) {
  Directory ([IO.Path]::GetDirectoryName($p))
  $i=Get-Item -LiteralPath $p -Force
  Assert-True (!$i.PSIsContainer -and !($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
    $i.PSObject.Properties['LinkType'] -and !$i.LinkType -and $i.Length -gt 0 -and $i.Length -le $max) 'Unexpected file type, link or file size.'
}
function CheckedHash([string]$p,[string]$expected) {
  Ordinary $p
  Assert-True ($expected -cmatch '^[a-f0-9]{64}$' -and (Hash $p) -ceq $expected) 'Hash mismatch; no overwrite.'
}
function Read-JsonFile([string]$p) {
  Ordinary $p
  Get-Content -Raw -Encoding UTF8 -LiteralPath $p | ConvertFrom-Json -AsHashtable
}
function Exact-Keys($obj,[string[]]$keys) {
  Assert-True ($obj -is [Collections.IDictionary] -and $obj.Count -eq $keys.Count) 'Unexpected JSON schema.'
  foreach($name in $keys){ Assert-True ($obj.Keys -ccontains $name) 'Unexpected JSON schema.' }
}
function Descriptor([string]$p) {
  (Get-Acl -LiteralPath $p).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Access,Owner,Group')
}
function ScratchFile([string]$d,[string]$name) { [IO.Path]::Combine($d,$name) }
function Assert-Disjoint([string]$a,[string]$b) {
  $prefixA=$a.TrimEnd('\')+'\'; $prefixB=$b.TrimEnd('\')+'\'
  Assert-True (!$prefixA.StartsWith($prefixB,[StringComparison]::OrdinalIgnoreCase) -and
    !$prefixB.StartsWith($prefixA,[StringComparison]::OrdinalIgnoreCase)) 'Scratch overlaps live installation.'
}
Directory $Target
Directory $PromotionRoot
Assert-Disjoint $PromotionRoot $Target
Assert-True ([IO.Path]::GetPathRoot($PromotionRoot) -ieq [IO.Path]::GetPathRoot($Target)) 'Scratch must be on the target NTFS volume.'
foreach($name in @($PackageReceipt,$VerifiedGate)) { Ordinary $name; Assert-Disjoint $name $Target }
CheckedHash $VerifiedGate $VerifiedGateSha256
$gate=Read-JsonFile $VerifiedGate
Exact-Keys $gate @('v','profile','readyOnly','approved','packageReceiptSha256','promotionSha256')
Assert-True ($gate.v -eq 1 -and $gate.profile -eq 9 -and $gate.readyOnly -is [bool] -and
  $gate.readyOnly -and $gate.approved -is [bool] -and $gate.approved) 'External final-package gate not approved.'
CheckedHash $PackageReceipt $gate.packageReceiptSha256
$receiptPath=ScratchFile $PromotionRoot 'promotion.json'
CheckedHash $receiptPath $gate.promotionSha256
$r=Read-JsonFile $receiptPath
Exact-Keys $r @('v','target','runtimeId','native','installationSpkiSha256','allowlist','order')
Assert-True ($r.v -eq 1 -and $r.target -ceq $Target -and $r.runtimeId -ceq $Id -and
  $r.native -ceq 'ready-only' -and $r.installationSpkiSha256 -cmatch '^[a-f0-9]{64}$' -and
  ($r.order -join ',') -ceq ($Order -join ',') -and $r.allowlist.Count -eq $Names.Count) 'Promotion identity/order mismatch.'
$rows=@{}
foreach($row in $r.allowlist) {
  Exact-Keys $row @('name','before','after','changed')
  Assert-True ($Names -ccontains $row.name -and !$rows.ContainsKey($row.name) -and
    $row.before -cmatch '^[a-f0-9]{64}$' -and $row.after -cmatch '^[a-f0-9]{64}$' -and
    $row.changed -is [bool] -and $row.changed -eq ($Order -ccontains $row.name) -and
    $row.changed -eq ($row.before -cne $row.after)) 'Invalid or duplicate promotion row.'
  $rows[$row.name]=$row
}
$promote=ScratchFile $PromotionRoot 'promote'
$backup=ScratchFile $PromotionRoot 'backup'
foreach($dir in @($promote,$backup)) { Directory $dir }
foreach($name in $Order) {
  CheckedHash (ScratchFile $promote $name) $rows[$name].after
  CheckedHash (ScratchFile $backup $name) $rows[$name].before
}
# Explicit closed-world check: no extra file or subdirectory is touched or accepted.
$seen=@(Get-ChildItem -LiteralPath $Target -Force -Name | Sort-Object)
Assert-True (($seen -join ',') -ceq (($Names | Sort-Object) -join ',')) 'Live extension inventory changed.'
$journal=ScratchFile $PromotionRoot 'transaction-journal.json'
$changes=ScratchFile $PromotionRoot 'transaction-files'
$journalPossible=Test-Path -LiteralPath $journal
function Check-Live([bool]$initial) {
  foreach($name in $Names){
    $path=ScratchFile $Target $name
    Ordinary $path
    $h=Hash $path
    Assert-True ($h -ceq $rows[$name].before -or (!$initial -and $rows[$name].changed -and $h -ceq $rows[$name].after)) 'Unexpected live bytes; no overwrite.'
  }
}
function Write-Exclusive([string]$p,[string]$text) {
  $f=[IO.FileStream]::new($p,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try { $buf=[Text.Encoding]::UTF8.GetBytes($text);$f.Write($buf,0,$buf.Length);$f.Flush($true) } finally {$f.Dispose()}
}
function Replace-Exact([string]$name,[string]$src,[string]$wanted,[string]$current,$journalData) {
  $dest=ScratchFile $Target $name
  CheckedHash $dest $current
  CheckedHash $src $wanted
  Assert-True ((Descriptor $dest) -ceq $journalData.descriptors[$name]) 'Destination ACL changed; stop.'
  Directory $changes
  $tag=[Guid]::NewGuid().ToString('N')
  $temp=ScratchFile $changes ($tag+'.incoming')
  $out=ScratchFile $changes ($tag+'.before')
  Assert-True (!(Test-Path -LiteralPath $out)) 'Unexpected transaction filename.'
  [IO.File]::Copy($src,$temp,$false)
  CheckedHash $temp $wanted
  CheckedHash $dest $current
  Assert-True ((Descriptor $dest) -ceq $journalData.descriptors[$name]) 'Destination ACL changed before replacement.'
  [IO.File]::Replace($temp,$dest,$out,$false)
  CheckedHash $out $current
  CheckedHash $dest $wanted
  Assert-True ((Descriptor $dest) -ceq $journalData.descriptors[$name]) 'Post-replacement ACL mismatch; stop.'
}
function Undo($data) {
  Directory $changes
  Check-Live $false
  for($i=$Order.Count-1;$i -ge 0;$i--){
    $name=$Order[$i]
    $dest=ScratchFile $Target $name
    Ordinary $dest
    Assert-True ((Descriptor $dest) -ceq $data.descriptors[$name]) 'ACL conflict; manual review required.'
    $h=Hash $dest
    if($h -ceq $rows[$name].before){continue}
    Assert-True ($h -ceq $rows[$name].after) 'Rollback conflict; do not overwrite unknown bytes.'
    Replace-Exact $name (ScratchFile $backup $name) $rows[$name].before $rows[$name].after $data
  }
  Check-Live $true
}
if ($Mode -ceq 'Preview'){
  Check-Live (!$journalPossible)
  [pscustomobject]@{Mode=$Mode;VerifiedFiles=$Names.Count;JournalExists=$journalPossible;WroteFiles=$false}
  return
}
if($Mode -ceq 'Rollback'){
  Assert-True $journalPossible 'No transaction journal.'
  $data=Read-JsonFile $journal
  Exact-Keys $data @('v','promotionSha256','gateSha256','descriptors')
  Exact-Keys $data.descriptors $Order
  Assert-True ($data.v -eq 1 -and $data.promotionSha256 -ceq $gate.promotionSha256 -and
    $data.gateSha256 -ceq $VerifiedGateSha256) 'Journal belongs to a different transaction.'
  Undo $data
  [pscustomobject]@{Mode=$Mode;VerifiedFiles=$Names.Count;Restored=$true}
  return
}
Assert-True (!$journalPossible -and !(Test-Path -LiteralPath $changes)) 'Existing transaction; use guarded rollback or fresh reviewed scratch.'
Check-Live $true
$descriptors=@{}
foreach($name in $Order){ $descriptors[$name]=Descriptor (ScratchFile $Target $name) }
$data=@{v=1;promotionSha256=$gate.promotionSha256;gateSha256=$VerifiedGateSha256;descriptors=$descriptors}
Assert-True (!(Test-Path -LiteralPath $changes)) 'Transaction directory already exists.'
New-Item -Path $changes -ItemType Directory -ErrorAction Stop | Out-Null
Directory $changes
Write-Exclusive $journal ($data | ConvertTo-Json -Depth 4)
try{
  foreach($name in $Order){ Replace-Exact $name (ScratchFile $promote $name) $rows[$name].after $rows[$name].before $data }
  foreach($name in $Names){CheckedHash (ScratchFile $Target $name) $rows[$name].after}
} catch {
  $reason=$_.Exception.Message
  try { Undo $data } catch { throw "Promotion stopped. Rollback refused a conflict. Do not launch Nối. Review the protected journal. $reason" }
  throw "Promotion failed and original bytes were restored. $reason"
}
[pscustomobject]@{Mode=$Mode;VerifiedFiles=$Names.Count;Written=$Order.Count;Reloaded=$false}
