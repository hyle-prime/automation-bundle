import { spawn } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { win32 } from "node:path";
import { verifyPinReceipt, verifyInstalledRelease } from "./noiPinReceipt.mjs";

const domains=["browserPath","appPath","helperPath","asarPath"];
const known=["spki","releaseId","extensionId","fixedPaths","installedHelperSha256","installationSpki","systemPowerShellSha256","vaultRoot"];
const exact=(data,names)=>data!==null && typeof data==="object" &&
  Object.getPrototypeOf(data)===Object.prototype && Object.keys(data).length===names.length &&
  names.every(k=>Object.hasOwn(data,k));
const goodHex=(value,n)=>typeof value==="string" && value.length===n && /^[a-f0-9]+$/.test(value);
const samePath=(a,b)=>a.toLowerCase()===b.toLowerCase();
// This build targets the exact independently reviewed OS installation. The
// engine may update; on an unknown executable the manual flow remains.
const trustedSystemRoot="C:\\Windows";
const systemPowerShell=win32.join(trustedSystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");

function checkedPath(file) {
  return typeof file==="string" && file.length<=480 && /^[A-Za-z]:\\[^\\]/.test(file) &&
    /^[\x20-\x7e]+$/.test(file) && !/[\/<>:"|?*]/.test(file.slice(2)) && win32.normalize(file)===file &&
    file.slice(3).split("\\").every(x=>/^[A-Za-z0-9_.() -]{1,128}$/.test(x) && !/^ |[. ]$/.test(x) &&
      !/^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(x));
}

const productionId="oelcilnmihgpeihnmngcabdaolmcfdpj";
const productionVault="C:\\Users\\HuyHaySuy\\AppData\\Local\\NoiIdentityVault-01";
export function checkedVaultRoot(root,extensionId) {
  return checkedPath(root) && /\\AppData\\Local\\NoiIdentityVault-\d{2}$/i.test(root) &&
    extensionId===productionId && root===productionVault;
}

function checkedPublicPin(publicKey) {
  try {
    if(typeof publicKey!=="string" || !/^[A-Za-z0-9_-]{122}$/.test(publicKey))return false;
    const bytes=Buffer.from(publicKey,"base64url");
    const key=createPublicKey({key:bytes,type:"spki",format:"der"});
    return key.asymmetricKeyType==="ec" && key.asymmetricKeyDetails?.namedCurve==="prime256v1" &&
      key.export({type:"spki",format:"der"}).toString("base64url")===publicKey;
  } catch { return false; }
}

// Used for one local, read-only disk/ACL inspection at application startup,
// never per profile, and never with paths from the unverified receipt.
const inspectScript=String.raw`
$ErrorActionPreference='Stop'
try {
 [Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
 [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
 $spec=ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
 $files=@($spec.files)
 if($files.Count -lt 1 -or $files.Count -gt 4 -or ($spec.readReceipt -and $files.Count -ne 1) -or ($spec.privateVault -and !$spec.readReceipt)){exit 2}
 $user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $owners=@($user,'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
 $results=@()
 foreach($file in $files) {
   $path=[string]$file
   if($path -cnotmatch '\A[A-Za-z]:\\[^\\]+') {exit 3}
   $root=[IO.Path]::GetPathRoot($path)
   if([IO.DriveInfo]::new($root).DriveType -ne [IO.DriveType]::Fixed -or
      ![string]::Equals([IO.Path]::GetFullPath($path),$path,[StringComparison]::OrdinalIgnoreCase)){exit 4}
   if($spec.privateVault -and [IO.DriveInfo]::new($root).DriveFormat -ine 'NTFS'){exit 15}
   $vault=[IO.Path]::GetDirectoryName($path)
   $cursor=$root
   $parts=$path.Substring($root.Length).Split([char]92)
   $guardRoots=@($spec.dependencyRoots)
   for($i=-1;$i -lt $parts.Length;$i++) {
     if($i -ge 0){
       if(!$parts[$i] -or $parts[$i].EndsWith('.') -or $parts[$i].EndsWith(' ')){exit 5}
       $cursor=[IO.Path]::Combine($cursor,$parts[$i])
     }
     $item=Get-Item -LiteralPath $cursor -Force
     $last=$i -eq ($parts.Length-1)
     if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
        ($last -and $item.PSIsContainer) -or (!$last -and !$item.PSIsContainer) -or
        ![string]::Equals($item.FullName,$cursor,[StringComparison]::OrdinalIgnoreCase)) {exit 6}
     $private=$spec.privateVault -and ($last -or [string]::Equals($cursor,$vault,[StringComparison]::OrdinalIgnoreCase))
     if($spec.privateVault -and $last -and (!$item.PSObject.Properties['LinkType'] -or $item.LinkType)){exit 16}
     $acl=Get-Acl -LiteralPath $cursor
     if($private -and !$last -and !$acl.AreAccessRulesProtected){exit 17}
     if(!$acl.AreAccessRulesCanonical -or $owners -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value){exit 7}
     $rd=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
     if($null -eq $rd.DiscretionaryAcl){exit 8}
     foreach($ace in $rd.DiscretionaryAcl) {
       if(!$private -and $ace.AceFlags.HasFlag([Security.AccessControl.AceFlags]::InheritOnly)){continue}
       if($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback){exit 9}
       if($ace.AceQualifier -ne [Security.AccessControl.AceQualifier]::AccessAllowed -and
          $ace.AceQualifier -ne [Security.AccessControl.AceQualifier]::AccessDenied){exit 9}
       if($ace.AceQualifier -ne [Security.AccessControl.AceQualifier]::AccessAllowed -or
          $owners -contains $ace.SecurityIdentifier.Value){continue}
       if($private){exit 18}
       # Unrelated accounts can read program files. They may not alter,
       # redirect, delete or change ownership/DACL of the selected files.
       $atDependencyRoot=$false
       foreach($guard in $guardRoots){
         if([string]::Equals($cursor,[string]$guard,[StringComparison]::OrdinalIgnoreCase) -or
            $cursor.StartsWith(([string]$guard+[char]92),[StringComparison]::OrdinalIgnoreCase)){
           $atDependencyRoot=$true
         }
       }
       $mask=0x500D0150
       if($last -or $atDependencyRoot){$mask=0x500D0156}
       if(($ace.AccessMask -band $mask) -ne 0){exit 10}
     }
   }
   $handle=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
   try {
     if(([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -ne 0){exit 11}
     if($handle.Length -lt 1 -or $handle.Length -gt 1073741824){exit 12}
     if($spec.readReceipt){
       if($handle.Length -gt 16384 -or ($spec.privateVault -and $handle.Length -gt 4096)){exit 13}
       $mem=[IO.MemoryStream]::new()
       try{$handle.CopyTo($mem);$blob=[Convert]::ToBase64String($mem.ToArray())}finally{$mem.Dispose()}
       if($spec.privateVault){$results+=@{canonicalPath=$path;protected=$true;regular=$true;privateVault=$true;bytes=$blob}}
       else{$results+=@{canonicalPath=$path;protected=$true;regular=$true;bytes=$blob}}
     }else{
       $hasher=[Security.Cryptography.SHA256]::Create()
       try{$digest=([BitConverter]::ToString($hasher.ComputeHash($handle))).Replace('-','').ToLowerInvariant()}
       finally{$hasher.Dispose()}
       $results+=@{canonicalPath=$path;protected=$true;regular=$true;sha256=$digest}
     }
   }finally{$handle.Dispose()}
 }
 ConvertTo-Json -InputObject @($results) -Compress
 exit 0
} catch {exit 14}
`;

async function approveLocalSystemInspector(expectedHash) {
  if(process.platform!=="win32"||!goodHex(expectedHash,64))return false;
  try {
    for(let path=systemPowerShell;;path=win32.dirname(path)){
      const entry=await lstat(path);
      if(entry.isSymbolicLink() || !samePath(await realpath(path),path) ||
         (path===systemPowerShell ? !entry.isFile() : !entry.isDirectory()))return false;
      if(samePath(path,trustedSystemRoot))break;
    }
    const digest=createHash("sha256");
    for await(const chunk of createReadStream(systemPowerShell))digest.update(chunk);
    return digest.digest("hex")===expectedHash;
  } catch {return false;}
}
function windowsInspect(files,readReceipt,privateVault=false) {
  return new Promise((resolve,reject)=>{
    if(process.platform!=="win32" || files.some(x=>!checkedPath(x))) {
      reject(Error("Cannot inspect local protected files."));return;
    }
    const dependencyRoots=privateVault ? [win32.dirname(files[0])] : readReceipt ?
      [win32.dirname(win32.dirname(win32.dirname(files[0])))] :
      files.slice(0,2).map(file=>win32.dirname(file));
    if(dependencyRoots.some(x=>!checkedPath(x))){reject(Error("Missing protected dependency path."));return;}
    // This function is reachable only via prepare after the compile-time
    // exact OS executable and bytes have passed, never via runtime fields.
    const child=spawn(systemPowerShell,["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand",
      Buffer.from(inspectScript,"utf16le").toString("base64")],
      {shell:false,stdio:["pipe","pipe","ignore"],windowsHide:true,
       env:{SystemRoot:trustedSystemRoot,windir:trustedSystemRoot}});
    let chunks=[],size=0,settled=false;
    const stop=()=>{if(child.exitCode===null && child.signalCode===null)child.kill();};
    const bad=()=>{if(!settled){settled=true;clearTimeout(timer);stop();reject(Error("Cannot inspect local protected files."));}};
    const timer=setTimeout(bad,22000);
    child.stdout.on("data",chunk=>{
      if(settled)return;
      if((size+=chunk.length)>24000){bad();return;}
      chunks.push(chunk);
    });
    child.on("error",bad);child.stdout.on("error",bad);child.stdin.on("error",bad);
    child.once("close",code=>{
      if(settled)return;
      if(code!==0){bad();return;}
      try {
        const rows=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
        if(!Array.isArray(rows) || rows.length!==files.length){bad();return;}
        settled=true;clearTimeout(timer);resolve(rows);chunks=[];
      } catch {bad();}
    });
    child.stdin.end(JSON.stringify({files,readReceipt,dependencyRoots,privateVault}));
  });
}

/** All direct inputs to the raw inspector are compile-time paths, never
 * unverified receipt fields; no NT/UNC forms or app-data source can turn on
 * a disabled package. Kept separate to test the complete authorization gate. */
export async function verifyNoiReleaseEntry({
  trust, resourcesPath, packaged, expectedExtensionId, platform, execPath, inspect
}) {
  try {
    if(packaged!==true || platform!=="win32" || !exact(trust,known) || !exact(trust.fixedPaths,domains) ||
        typeof trust.releaseId!=="string" || !/^[A-Za-z0-9._-]{1,64}$/.test(trust.releaseId) ||
        typeof expectedExtensionId!=="string" || !/^[a-p]{32}$/.test(expectedExtensionId) || expectedExtensionId!==trust.extensionId ||
        !checkedPublicPin(trust.spki) || !checkedPublicPin(trust.installationSpki) ||
        trust.spki===trust.installationSpki || !goodHex(trust.installedHelperSha256,64) ||
        !goodHex(trust.systemPowerShellSha256,64) || !checkedVaultRoot(trust.vaultRoot,trust.extensionId) ||
        !checkedPath(resourcesPath) || !checkedPath(execPath) ||
        domains.some(k=>!checkedPath(trust.fixedPaths[k]))) return null;
    const {appPath,browserPath,helperPath,asarPath}=trust.fixedPaths;
    if(!samePath(appPath,execPath) || !samePath(resourcesPath,win32.join(win32.dirname(execPath),"resources")) ||
        !samePath(asarPath,win32.join(resourcesPath,"app.asar")) ||
        !samePath(helperPath,win32.join(resourcesPath,"noi-native","NoiNativeHost.exe")) ||
        !/\\\.gologin\\browser\\orbita-browser-156\\chrome\.exe$/i.test(browserPath) ||
        !/\.exe$/i.test(win32.basename(appPath)) || /^electron\.exe$/i.test(win32.basename(appPath))) return null;

    const path=win32.join(win32.dirname(helperPath),"noi-native-pins.json");
    const [entry,...surplus]=await inspect([path],true);
    if(surplus.length || !exact(entry,["canonicalPath","protected","regular","bytes"]) ||
        entry.protected!==true || entry.regular!==true ||
        !checkedPath(entry.canonicalPath) || !samePath(path,entry.canonicalPath) ||
        typeof entry.bytes!=="string" || entry.bytes.length>22000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.bytes))return null;
    const receipt=Buffer.from(entry.bytes,"base64");
    if(receipt.toString("base64")!==entry.bytes)return null;
    // Deliberately before hashing any file mentioned in the receipt.
    verifyPinReceipt(receipt,trust);
    const files=domains.map(name=>trust.fixedPaths[name]);
    const checked=await inspect(files,false);
    if(!Array.isArray(checked) || checked.length!==files.length ||
        checked.some((row,i)=>!exact(row,["canonicalPath","protected","regular","sha256"]) ||
          typeof row.canonicalPath!=="string" || !samePath(row.canonicalPath,files[i])))return null;
    const fileMeta=new Map(files.map((name,i)=>[name.toLowerCase(),checked[i]]));
    const verified=await verifyInstalledRelease({receipt,trust,processExecPath:execPath,
      inspectFile:async name=>fileMeta.get(name.toLowerCase())});
    // The v2 receipt authenticates the mandatory 156 image, helper and ASAR.
    // The signed helper and ASAR both embed this additional reviewed pin.
    // A missing/updated optional browser must not disable the primary one.
    const images=[verified.browserPath];
    const optional=String.raw`C:\Users\HuyHaySuy\.gologin\browser\orbita-browser-159\chrome.exe`;
    if(samePath(verified.browserPath,optional.replace("browser-159","browser-156"))){
      try {
        const rows=await inspect([optional],false);
        const row=Array.isArray(rows) && rows.length===1 ? rows[0] : null;
        if(exact(row,["canonicalPath","protected","regular","sha256"]) &&
           row.protected===true && row.regular===true && checkedPath(row.canonicalPath) &&
           samePath(row.canonicalPath,optional) &&
           row.sha256==="97ae4ea8201d4b0fd8a383ce31356ed1a7edd61eb6cf5f6f473cf5dc59765ca0") images.push(optional);
      } catch { /* Optional installation unavailable. Keep only the signed primary. */ }
    }
    return Object.freeze({helperPath:verified.helperPath,installationSpki:trust.installationSpki,
      systemRoot:trustedSystemRoot,browserImages:Object.freeze(images)});
  } catch { return null; }
}

// Read one bounded DPAPI ciphertext from the vetted inspector's open handle.
export async function readNoiVaultCiphertext(trust, inspect) {
  try {
    if(!checkedVaultRoot(trust?.vaultRoot,trust?.extensionId))return null;
    const path=win32.join(trust.vaultRoot,"private.dpapi");
    const entries=await inspect([path],true,true);
    if(!Array.isArray(entries) || entries.length!==1)return null;
    const [entry]=entries;
    if(!exact(entry,["canonicalPath","protected","regular","privateVault","bytes"]) ||
       entry.protected!==true || entry.regular!==true || entry.privateVault!==true ||
       !checkedPath(entry.canonicalPath) || !samePath(path,entry.canonicalPath) ||
       typeof entry.bytes!=="string" || entry.bytes.length>5464 || !/^[A-Za-z0-9+/]+={0,2}$/.test(entry.bytes))return null;
    const cipher=Buffer.from(entry.bytes,"base64");
    if(cipher.length>=1 && cipher.length<=4096 && cipher.toString("base64")===entry.bytes)return cipher;
    cipher.fill(0);
    return null;
  } catch {return null;}
}

function authorizedInspector(options) {
  let permitted;
  const inspect=async (...args)=>{
    permitted??=approveLocalSystemInspector(options.trust?.systemPowerShellSha256);
    if(!await permitted)throw Error("System inspector pin mismatch.");
    return windowsInspect(...args);
  };
  return inspect;
}

export async function prepareNoiDesktopRelease(options) {
  const inspect=authorizedInspector(options);
  return verifyNoiReleaseEntry({...options,platform:process.platform,execPath:process.execPath,inspect});
}

export async function prepareNoiInstalledRelease(options) {
  const inspect=authorizedInspector(options);
  const release=await verifyNoiReleaseEntry({...options,platform:process.platform,execPath:process.execPath,inspect});
  if(!release)return null;
  const cipher=await readNoiVaultCiphertext(options.trust,inspect);
  return cipher ? Object.freeze({...release,cipher}) : null;
}

// Signer-only preflight: no ciphertext or user-session files read here. The
// separately verified parent/session gate must authorize the launch before
// invoking this process-local one-use capability. Never expose it to IPC.
export async function prepareNoiSignerRelease(options) {
  const inspect=authorizedInspector(options);
  const vault=Object.freeze({vaultRoot:options?.trust?.vaultRoot,extensionId:options?.trust?.extensionId});
  const release=await verifyNoiReleaseEntry({...options,platform:process.platform,execPath:process.execPath,inspect});
  if(!release)return null;
  let used=false;
  async function readVerifiedCipher(...args) {
    if(used)return null;
    used=true;
    if(args.length!==0)return null;
    return readNoiVaultCiphertext(vault,inspect);
  }
  return Object.freeze({...release,readVerifiedCipher});
}
