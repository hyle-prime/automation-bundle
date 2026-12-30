'use strict';
const { generateKeyPairSync, createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
// Physical PE/ASAR metadata must bypass Electron's ASAR virtual filesystem.
// No browser-mode fallback: inability to load original-fs fails closed.
const syncFs = process.type==='browser' ? require('original-fs') : require('node:fs');

const leaf = 'noi-native-identity-v1';
const name = 'private.dpapi';
const max = 4096;
const windowsRoot = 'C:\\Windows';
const windowsPowerShell = path.win32.join(windowsRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');

function reject(message = 'NOI_IDENTITY_PROVISION_FAILED') {
  return new Error(message);
}
const eqPath = (a, b, win) => win ? a.toLowerCase() === b.toLowerCase() : a === b;

async function pathChain(file, lastFile, win) {
  const root = path.parse(file).root;
  const result = [];
  for (let entry = file;; entry = path.dirname(entry)) {
    const info = await fs.lstat(entry);
    if (info.isSymbolicLink() || !eqPath(await fs.realpath(entry), entry, win) ||
        (entry === file && lastFile ? !info.isFile() : !info.isDirectory())) throw reject();
    result.unshift(entry);
    if (entry === root) return result;
  }
}

// Reads only. The pathname list is data on stdin, not PowerShell source.
// Inherit-only ACEs are not effective at the object being examined.
const aclScript = String.raw`
$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
  $raw = [Console]::In.ReadToEnd()
  $spec = ConvertFrom-Json -InputObject $raw
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $owner = $identity.User.Value
  if ($spec.expectedSid -and (([string]$spec.expectedSid -cne $owner) -or
      ([string]$spec.expectedWindowsName -ine $identity.Name))) { exit 11 }
  $trustedSystem = @('S-1-5-18', 'S-1-5-32-544',
    'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
  $groups = if ($spec.groups) { $spec.groups } else { @($spec) }
  foreach ($group in $groups) {
  $trusted = if ($group.system) { $trustedSystem } else { @($owner) + $trustedSystem }
  $root = [IO.Path]::GetPathRoot([string]$group.paths[0])
  $volume = [IO.DriveInfo]::new($root)
  if ($volume.DriveType -ne [IO.DriveType]::Fixed -or ($group.privateVault -and $volume.DriveFormat -cne 'NTFS')) { exit 3 }
  foreach ($p in $group.paths) {
    $item = Get-Item -LiteralPath $p -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 4 }
    $acl = Get-Acl -LiteralPath $p
    if (-not $acl.AreAccessRulesCanonical -or -not ($trusted -contains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value)) { exit 5 }
    if ($group.privateVault -and ($p -ieq [string]$group.sensitiveRoot) -and
        (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $owner)) { exit 13 }
    $native = $acl.GetSecurityDescriptorBinaryForm()
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($native, 0)
    if ($null -eq $descriptor.DiscretionaryAcl) { exit 6 }
    foreach ($ace in $descriptor.DiscretionaryAcl) {
      if ($ace.AceFlags.HasFlag([Security.AccessControl.AceFlags]::InheritOnly) -and
          -not ($group.privateVault -and $p.Length -ge ([string]$group.sensitiveRoot).Length)) { continue }
      # Unknown ACE forms cannot be evaluated safely here.
      if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback) { exit 7 }
      if ($ace.AceQualifier -ne [Security.AccessControl.AceQualifier]::AccessAllowed -and
          $ace.AceQualifier -ne [Security.AccessControl.AceQualifier]::AccessDenied) { exit 7 }
      if ($ace.AceQualifier -ne [Security.AccessControl.AceQualifier]::AccessAllowed -or $trusted -contains $ace.SecurityIdentifier.Value) { continue }
      if ($group.privateVault -and $p.Length -ge ([string]$group.sensitiveRoot).Length) { exit 14 }
      # Ancestors may permit creating siblings, but may not permit takeover,
      # deletion/replacement, or changing ACLs/attributes. Target subtree is
      # stricter, including reading/listing contents.
      $ancestorMutation = 0x500D0150
      $targetAccess = 0xD00D01FF
      if (($group.system -or $group.publicMetadata) -and $p.Length -ge ([string]$group.sensitiveRoot).Length) {
        # FileReadAttributes (0x80) is read-only and not a mutation right.
        if (($ace.AccessMask -band 0x500D0156) -ne 0) { exit 12 }
      } elseif ($p.Length -ge ([string]$group.sensitiveRoot).Length) {
        if (($ace.AccessMask -band $targetAccess) -ne 0) { exit 8 }
      } elseif (($ace.AccessMask -band $ancestorMutation) -ne 0) { exit 9 }
    }
  }
  }
  exit 0
} catch { exit 10 }
`;

async function reviewSystemInspector(expectedHash) {
  if(typeof expectedHash!=='string' || !/^[a-f0-9]{64}$/.test(expectedHash))throw reject('NOI_IDENTITY_INSPECTOR_REFUSED');
  try {
    await pathChain(windowsPowerShell,true,true);
    const hash=createHash('sha256');
    for await(const chunk of createReadStream(windowsPowerShell))hash.update(chunk);
    if(hash.digest('hex')!==expectedHash)throw reject();
  } catch {throw reject('NOI_IDENTITY_INSPECTOR_REFUSED');}
}

function checkWindowsAcl(paths, sensitiveRoot, {privateVault=false}={}) {
  return new Promise((resolve, rejectPromise) => {
    const proc=spawn(windowsPowerShell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',
      Buffer.from(aclScript,'utf16le').toString('base64')],
      {shell:false, windowsHide:true, stdio:['pipe','ignore','ignore'],
        env:{SystemRoot:windowsRoot,windir:windowsRoot}});
    const timer=setTimeout(()=>{proc.kill(); rejectPromise(reject());},8000);
    const done = ok=>{clearTimeout(timer); if(ok)resolve();else rejectPromise(reject());};
    proc.once('error',()=>done(false));
    proc.once('close',code=>done(code===0));
    proc.stdin.on('error',()=>done(false));
    proc.stdin.end(JSON.stringify({paths,sensitiveRoot,privateVault}));
  });
}

async function provisionCore({userData, vaultRoot, encrypt, checkAcl, win}) {
  if(typeof userData!=='string' || userData!==path.normalize(userData) ||
     !path.isAbsolute(userData) || userData===path.parse(userData).root ||
     (win && (!/^[a-z]:\\/i.test(userData) || /[:<>:"|?*\x00-\x1f]/.test(userData.slice(2)) ||
              userData.split('\\').slice(1).some(part=>/[. ]$/.test(part))))) throw reject();

  if(vaultRoot!==undefined && (typeof vaultRoot!=='string'||!path.isAbsolute(vaultRoot)||
       path.normalize(vaultRoot)!==vaultRoot||vaultRoot===path.parse(vaultRoot).root||
       eqPath(vaultRoot,userData,win)|| (win && !/^[A-Za-z]:\\[^\\]/.test(vaultRoot))))throw reject();
  const dir=vaultRoot??path.join(userData,leaf), target=path.join(dir,name);
  const validate=async(loc,lastFile=false)=>checkAcl(await pathChain(loc,lastFile,win),vaultRoot??userData,{privateVault:vaultRoot!==undefined});
  if(vaultRoot===undefined){
    try { await validate(userData); } catch { throw reject('NOI_IDENTITY_USERDATA_REFUSED'); }
    try { await fs.mkdir(dir,{mode:0o700}); } catch(err) { if(err?.code!=='EEXIST')throw reject('NOI_IDENTITY_DIRECTORY_REFUSED'); }
  }
  try { await validate(dir); } catch { throw reject('NOI_IDENTITY_DIRECTORY_REFUSED'); }
  try { await fs.lstat(target); throw reject('NOI_IDENTITY_ALREADY_EXISTS'); }
  catch(err) { if(err?.code!=='ENOENT')throw err; }

  if(vaultRoot!==undefined && (await fs.readdir(dir)).length!==0)throw reject('NOI_IDENTITY_DIRECTORY_REFUSED');
  const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const pub=pair.publicKey.export({type:'spki',format:'der'});
  const data=pair.privateKey.export({type:'pkcs8',format:'der'});
  const temp=path.join(dir,'.provision-'+randomBytes(16).toString('hex')+'.dpapi');
  let cipher, fd, written=false, published=false;
  try {
    // Electron safeStorage accepts a string. Its transient immutable JS
    // representation cannot be wiped; it is never emitted or written.
    cipher=encrypt(data.toString('base64url'));
    data.fill(0);
    if(!Buffer.isBuffer(cipher) || cipher.length<1 || cipher.length>max) throw reject();
    await validate(dir);
    fd=await fs.open(temp,'wx',0o600);
    written=true;
    await fd.writeFile(cipher);
    await fd.sync();
    await fd.close(); fd=undefined;
    await validate(temp,true);
    // Atomic publish without replacing a concurrent writer; same volume only.
    // No fallback to rename (overwrites on some platforms) or partial copy.
    try { await fs.link(temp,target);published=true; }
    catch(err) { if(err?.code==='EEXIST')throw reject('NOI_IDENTITY_ALREADY_EXISTS'); throw err; }
    if(vaultRoot!==undefined){
      await fs.unlink(temp);written=false;
      await validate(target,true);
      const final=await fs.lstat(target);
      const files=await fs.readdir(dir);
      if(!final.isFile()||final.isSymbolicLink()||final.nlink!==1||files.length!==1||files[0]!==name)throw reject();
    }
    return Object.freeze({
      publicSpki:pub.toString('base64url'),
      fingerprintSha256:createHash('sha256').update(pub).digest('hex')
    });
  } catch(err) {
    if(published)throw reject('NOI_IDENTITY_PUBLISHED_NEEDS_REVIEW');
    if(err?.message==='NOI_IDENTITY_ALREADY_EXISTS')throw reject('NOI_IDENTITY_ALREADY_EXISTS');
    throw reject(); // No exception with private data or private paths escapes.
  } finally {
    data.fill(0); cipher?.fill?.(0);
    if(fd) await fd.close().catch(()=>{});
    if(written) await fs.unlink(temp).catch(()=>{});
  }
}

/** Authorized Windows Electron MAIN process only, after app.whenReady().
 * Call directly from a trusted, explicit installer action. Do not expose via
 * app startup, command-line inference, renderer IPC, or network requests.
 */
async function provisionNoiNativeInstallation(options) {
  if(process.platform!=='win32' || process.type!=='browser' || options?.authorized!==true) throw reject('NOI_IDENTITY_NOT_AUTHORIZED');
  let app, safeStorage;
  try {
    ({app,safeStorage}=require('electron'));
    if(!app.isPackaged || !app.isReady() || !safeStorage.isEncryptionAvailable()) throw reject();
  } catch { throw reject('NOI_IDENTITY_DPAPI_UNAVAILABLE'); }
  await reviewSystemInspector(options.systemPowerShellSha256);
  try {
    return await provisionCore({userData:app.getPath('userData'),vaultRoot:options.vaultRoot,
      encrypt:value=>safeStorage.encryptString(value), checkAcl:checkWindowsAcl, win:true});
  } catch(err) {
    if(['NOI_IDENTITY_ALREADY_EXISTS','NOI_IDENTITY_USERDATA_REFUSED','NOI_IDENTITY_DIRECTORY_REFUSED','NOI_IDENTITY_PUBLISHED_NEEDS_REVIEW'].includes(err?.message))
      throw reject(err.message);
    throw reject();
  }
}

const linkAllowedFor = (file,nlink) => Number.isInteger(nlink) && (nlink===1 ||
  (nlink>1 && typeof file==='string' && eqPath(file,windowsPowerShell,true)));

// Standalone packaged gate's synchronous pre-ready adapter only. It does
// not load settings, change an ACL, supply an alternate userData, or provision.
function verifyProvisionMetadata({systemPowerShellSha256,sid,windowsName,groups}) {
  if(process.platform!=='win32' || process.type!=='browser' ||
     !/^[0-9a-f]{64}$/.test(systemPowerShellSha256) || !/^S-1-5-21-(?:[0-9]{1,10}-){3}[0-9]{1,10}$/.test(sid) ||
     typeof windowsName!=='string' || !Array.isArray(groups) || groups.length>12)throw reject();
  const chain=(file,lastFile)=>{
    const result=[];
    for(let entry=file;;entry=path.dirname(entry)){
      const f=syncFs.lstatSync(entry);
      if(f.isSymbolicLink() || !eqPath(syncFs.realpathSync.native(entry),entry,true) ||
         (entry===file && lastFile ? !f.isFile() || !linkAllowedFor(entry,f.nlink) : !f.isDirectory()))throw reject();
      result.unshift(entry);
      if(entry===path.parse(file).root)return result;
    }
  };
  const systemPaths=chain(windowsPowerShell,true);
  if(provisionFileHash(windowsPowerShell,32*1024*1024)!==systemPowerShellSha256)throw reject();
  const checked=groups.map(({file,isFile,sensitiveRoot,publicMetadata,privateVault})=>{
    const paths=chain(file,isFile);
    if(!paths.some(p=>eqPath(p,sensitiveRoot,true)))throw reject();
    return {paths,sensitiveRoot,publicMetadata:publicMetadata===true,privateVault:privateVault===true};
  });
  checked.unshift({paths:systemPaths,sensitiveRoot:windowsRoot,system:true});
  const result=spawnSync(windowsPowerShell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(aclScript,'utf16le').toString('base64')],{shell:false, windowsHide:true, timeout:8000, maxBuffer:4096,
    stdio:['pipe','ignore','ignore'],env:{SystemRoot:windowsRoot,windir:windowsRoot},
    input:JSON.stringify({groups:checked,expectedSid:sid,expectedWindowsName:windowsName})});
  if(result.error || result.status!==0)throw reject();
}
function provisionFileHash(file,cap){
  const fd=syncFs.openSync(file,'r');
  try {
    const stat=syncFs.fstatSync(fd);
    if(!stat.isFile() || !linkAllowedFor(file,stat.nlink) || stat.size<1 || stat.size>cap)throw reject();
    const hash=createHash('sha256'), buf=Buffer.alloc(1024*1024);
    let read, bytes=0;
    while((read=syncFs.readSync(fd,buf,0,buf.length,null))!==0){
      bytes+=read; if(bytes>stat.size)throw reject(); hash.update(buf.subarray(0,read));
    }
    if(bytes!==stat.size)throw reject();
    return hash.digest('hex');
  } finally{syncFs.closeSync(fd);}
}
module.exports={provisionNoiNativeInstallation,verifyProvisionMetadata,provisionFileHash};
// Separate internal seam for synthetic tests; production consumers use only
// the explicit Windows/main wrapper above and never inject paths or a cipher.
Object.defineProperty(module.exports,'testLinkAllowedFor',{value:linkAllowedFor});
Object.defineProperty(module.exports,'testProvisionCore',{value:provisionCore});
