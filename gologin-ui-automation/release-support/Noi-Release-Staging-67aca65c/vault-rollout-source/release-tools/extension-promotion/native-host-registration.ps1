#Requires -Version 7.2
[CmdletBinding()]
param(
 [Parameter(Mandatory)][ValidateSet('Preview','Create','Rollback')][string]$Mode,
 [Parameter(Mandatory)][ValidateSet('Registry64','Registry32')][string]$View,
 [Parameter(Mandatory)][string]$Manifest,
 [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ManifestSha256,
 [Parameter(Mandatory)][string]$Helper,
 [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$HelperSha256
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
if (!$IsWindows -or ![Environment]::Is64BitOperatingSystem){throw 'Requires the verified 64-bit Windows host.'}
$parent='Software\Google\Chrome\NativeMessagingHosts'
$hostName='com.noi.orbita_session'
$origin='chrome-extension://elnmieemjggoaagamjielppdhnobgcob/'
$views=@('Registry64','Registry32')
$viewFlag=if($View -ceq 'Registry64'){256}else{512}
function Check-File([string]$path,[string]$digest,[long]$limit) {
 if($path -cnotmatch '^[A-Za-z]:\\[^\r\n:*?"<>|]+$' -or
    [IO.Path]::GetFullPath($path) -cne $path){throw 'Expected a canonical local artifact path.'}
 $d=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
 if($d.DriveType -ne 'Fixed' -or $d.DriveFormat -ne 'NTFS'){throw 'Expected fixed NTFS.'}
 $file=Get-Item -Force -LiteralPath $path -ErrorAction Stop
 if($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    !$file.PSObject.Properties['LinkType'] -or $file.LinkType -or
    $file.Length -lt 1 -or $file.Length -gt $limit){throw 'Unexpected manifest/helper type or size.'}
 for($part=[IO.Path]::GetDirectoryName($path);$part;$part=[IO.Path]::GetDirectoryName($part)){
   $dir=Get-Item -Force -LiteralPath $part -ErrorAction Stop
   if(!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)){
      throw 'Reparse or non-directory on artifact path.'
   }
 }
 if((Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant() -cne $digest){throw 'Artifact hash mismatch.'}
}
function Check-Manifest {
 Check-File $Manifest $ManifestSha256 16384
 Check-File $Helper $HelperSha256 33554432
 if([IO.Path]::GetFileName($Helper) -cne 'NoiNativeHost.exe' -or [IO.Path]::GetExtension($Manifest) -cne '.json'){
   throw 'Unexpected artifact filename.'
 }
 $m=Get-Content -Raw -LiteralPath $Manifest -Encoding UTF8 | ConvertFrom-Json -AsHashtable
 if($m.Count -ne 5 -or
    @($m.Keys | Where-Object {$_ -cnotin @('name','description','path','type','allowed_origins')}).Count -ne 0 -or
    $m.name -cne $hostName -or $m.description -isnot [string] -or !$m.description -or $m.description.Length -gt 240 -or
    $m.path -cne $Helper -or $m.type -cne 'stdio' -or $m.allowed_origins -isnot [array] -or
    $m.allowed_origins.Count -ne 1 -or $m.allowed_origins[0] -cne $origin){
   throw 'Native manifest must contain exactly one approved origin and exact helper.'
 }
}
function Root([string]$mode) {
 [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]$mode)
}
function Status([string]$mode) {
 $base=Root $mode
 try {
   $key=$base.OpenSubKey($parent+'\'+$hostName,$false)
   if($null -eq $key){return 'absent'}
   try {
     $values=$key.GetValueNames()
     if($key.SubKeyCount -ne 0 -or $values.Length -ne 1 -or $values[0] -cne '' -or
        $key.GetValueKind('') -ne [Microsoft.Win32.RegistryValueKind]::String -or
        $key.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) -cne $Manifest){
       return 'conflict'
     }
     return 'exact'
   }finally{$key.Dispose()}
 }finally{$base.Dispose()}
}
function Check-Both {
 $map=@{}
 foreach($candidate in $views){$map[$candidate]=Status $candidate}
 return $map
}
Check-Manifest
$states=Check-Both
if($Mode -ceq 'Preview'){
 [pscustomobject]@{Mode='Preview';SelectedView=$View;Registry64=$states.Registry64;Registry32=$states.Registry32;WroteRegistry=$false}
 return
}
if(!('NoiNativeRegistry2026' -as [type])){
 Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NoiNativeRegistry2026 {
 [DllImport("advapi32.dll", CharSet=CharSet.Unicode, EntryPoint="RegCreateKeyExW", ExactSpelling=true)]
 public static extern int Create(IntPtr key,string subkey,int reserved,IntPtr cls,int opts,int access,IntPtr sd,out IntPtr opened,out int disposition);
 [DllImport("advapi32.dll", CharSet=CharSet.Unicode, EntryPoint="RegSetValueExW", ExactSpelling=true)]
 public static extern int Set(IntPtr key,string value,int reserved,int kind,byte[] data,int size);
 [DllImport("advapi32.dll", CharSet=CharSet.Unicode, EntryPoint="RegDeleteKeyExW", ExactSpelling=true)]
 public static extern int Delete(IntPtr key,string subkey,int view,int reserved);
 [DllImport("advapi32.dll", ExactSpelling=true)]
 public static extern int RegCloseKey(IntPtr key);
}
'@
}
$base=Root $View
try {
 # Only a single already-existing exact parent is opened for writes; never create ancestry.
 $container=$base.OpenSubKey($parent,[Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree,
  ([Security.AccessControl.RegistryRights]'ReadKey,CreateSubKey'))
 if($null -eq $container){throw 'Exact existing native-host parent missing; do not create it here.'}
 try {
   $handle=$container.Handle.DangerousGetHandle()
   Check-Manifest
   $states=Check-Both
   if($Mode -ceq 'Rollback'){
      if($states.Registry64 -ceq 'absent' -and $states.Registry32 -ceq 'absent'){
        [pscustomobject]@{Mode=$Mode;AlreadyAbsent=$true}
        return
      }
      if($states[$View] -cne 'exact' -or $states.Registry64 -ceq 'conflict' -or $states.Registry32 -ceq 'conflict'){
        throw 'Rollback refused unknown registry state.'
      }
      if([NoiNativeRegistry2026]::Delete($handle,$hostName,$viewFlag,0) -ne 0){throw 'Scoped key deletion failed.'}
      $after=Check-Both
      if($after.Registry64 -cne 'absent' -or $after.Registry32 -cne 'absent'){
        throw 'Another registration remains. Do not delete another view.'
      }
      [pscustomobject]@{Mode=$Mode;RemovedView=$View}
      return
   }
   if($states.Registry64 -cne 'absent' -or $states.Registry32 -cne 'absent'){
     throw 'Native-host key exists in one or both views; never overwrite.'
   }
   $created=[IntPtr]::Zero
   $disposition=0
   $rc=[NoiNativeRegistry2026]::Create($handle,$hostName,0,[IntPtr]::Zero,0,($viewFlag -bor 0x3),
      [IntPtr]::Zero,[ref]$created,[ref]$disposition)
   if($rc -ne 0){throw 'Exact key creation failed.'}
   try{
     if($disposition -ne 1){throw 'Key appeared concurrently; no value changed.'}
     $data=[Text.Encoding]::Unicode.GetBytes($Manifest+[char]0)
     if([NoiNativeRegistry2026]::Set($created,$null,0,1,$data,$data.Length) -ne 0){
       throw 'Cannot set exact default value. Inspect the newly created key; no automatic deletion on uncertain state.'
     }
   }finally{[void][NoiNativeRegistry2026]::RegCloseKey($created)}
   $after=Check-Both
   if($after[$View] -cne 'exact' -or $after.Registry64 -ceq 'conflict' -or $after.Registry32 -ceq 'conflict'){
     throw 'Registration verification failed; do not launch.'
   }
   Check-Manifest
   [pscustomobject]@{Mode=$Mode;CreatedView=$View;Registry64=$after.Registry64;Registry32=$after.Registry32}
 }finally{$container.Dispose()}
}finally{$base.Dispose()}
