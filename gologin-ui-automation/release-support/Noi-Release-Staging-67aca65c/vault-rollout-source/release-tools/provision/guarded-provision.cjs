'use strict';
const { createHash, createPublicKey, timingSafeEqual, verify }=require('node:crypto');
const {win32}=require('node:path');
const logicalName='gologin-ui-automation';
const domain=v=>Buffer.from(`noi-provision-consent-v${v}\0`,'ascii');
const fields=['v','approvalId','notBefore','expiresAt','sid','windowsName','userData','exe','exeSha256','asarSha256','systemPowerShellSha256','challengeSha256'];
const reject=()=>{throw Error('NOI_PROVISION_AUTHORIZATION_REFUSED');};
const hex=x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
const samePath=(a,b)=>typeof a==='string' && a.toLowerCase()===b.toLowerCase();
const exact=(o,keys)=>o && Object.getPrototypeOf(o)===Object.prototype && Reflect.ownKeys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k));
function local(file){
  if(typeof file!=='string' || file.length>440 || !/^[a-z]:\\[^\\]/i.test(file) || win32.normalize(file)!==file ||
     file.slice(3).split('\\').some(p=>!/^[A-Za-z0-9_.() -]{1,120}$/.test(p) || /^ |[ .]$/.test(p) ||
       /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)))reject();
  return file;
}
function base64(value,max){
  if(typeof value!=='string' || !/^[A-Za-z0-9_-]+$/.test(value))reject();
  const b=Buffer.from(value,'base64url');
  if(b.length>max || b.toString('base64url')!==value)reject();
  return b;
}
function decode(raw){return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(raw));}
function readConsent(raw,publicSpki,expectedVault){
  const version=expectedVault===undefined?1:2;
  const allowed=version===2?[...fields,'vaultRoot']:fields;
  if(!Buffer.isBuffer(raw) || raw.length>8192)reject();
  const e=decode(raw);
  if(!exact(e,['v','body','signature']) || e.v!==version || typeof e.signature!=='string' || !/^[a-f0-9]{128}$/.test(e.signature) ||
     !Buffer.from(JSON.stringify({v:version,body:e.body,signature:e.signature})).equals(raw))reject();
  const body=base64(e.body,4096), der=base64(publicSpki,91);
  const key=createPublicKey({key:der,type:'spki',format:'der'});
  if(key.asymmetricKeyType!=='ec' || key.asymmetricKeyDetails?.namedCurve!=='prime256v1' ||
     !key.export({type:'spki',format:'der'}).equals(der) ||
     !verify('sha256',Buffer.concat([domain(version),body]),{key,dsaEncoding:'ieee-p1363'},Buffer.from(e.signature,'hex')))reject();
  const p=decode(body);
  if(!exact(p,allowed) || !Buffer.from(JSON.stringify(Object.fromEntries(allowed.map(k=>[k,p[k]])))).equals(body) || p.v!==version ||
     typeof p.approvalId!=='string' || !/^[a-f0-9]{32}$/.test(p.approvalId) ||
     typeof p.sid!=='string' || !/^S-1-5-21-(?:\d{1,10}-){3}\d{1,10}$/.test(p.sid) ||
     typeof p.windowsName!=='string' || !/^[A-Za-z0-9_. -]{1,32}\\[A-Za-z0-9_. -]{1,48}$/.test(p.windowsName) ||
     ![p.exeSha256,p.asarSha256,p.systemPowerShellSha256,p.challengeSha256].every(hex) ||
     !Number.isSafeInteger(p.notBefore) || !Number.isSafeInteger(p.expiresAt) || p.expiresAt<=p.notBefore ||
     p.expiresAt-p.notBefore>30*60*1000)reject();
  local(p.userData);local(p.exe);
  if(version===2 && (local(p.vaultRoot)!==local(expectedVault) ||
     !/^[A-Za-z]:\\Users\\[A-Za-z0-9_. -]+\\AppData\\Local\\NoiIdentityVault-[A-Za-z0-9-]{2,64}$/.test(p.vaultRoot)))reject();
  if(win32.basename(p.exe)!=='NoiIdentityProvision.exe' || win32.basename(p.userData)!==logicalName)reject();
  return Object.freeze(p);
}
function validNow(p,now){if(!Number.isSafeInteger(now) || now<p.notBefore || now>=p.expiresAt)reject();}
/** All injected hooks belong to one closed main-process adapter, not IPC. */
function makeGuardedProvisioner({app,platform,processType,execPath,resourcesPath,args,releaseSpki,
  readSidecar,verifyMetadata,hashFile,confirm,createInstallation,vaultRoot,clock=Date.now}) {
  let called=false;
  return async function run(){
    if(called)reject(); called=true;
    if(platform!=='win32' || processType!=='browser' || app.isPackaged!==true || app.isReady() ||
       app.name!==logicalName || !Array.isArray(args) || args.length!==1 || !/^--confirm-noi=[a-f0-9]{32}$/.test(args[0]))reject();
    const root=win32.dirname(local(execPath));
    if(!samePath(local(resourcesPath),win32.join(root,'resources')))reject();
    const consent=win32.join(resourcesPath,'noi-provision-consent.json');
    // The initial bounded read carries no authority; signed digest, ACL and
    // canonical paths are verified again before it can effect any action.
    const raw=readSidecar(consent), p=readConsent(raw,releaseSpki,vaultRoot);
    validNow(p,clock());
    if(!timingSafeEqual(createHash('sha256').update(args[0].slice('--confirm-noi='.length),'ascii').digest(),
       Buffer.from(p.challengeSha256,'hex')) || !samePath(execPath,p.exe) ||
       !samePath(app.getPath('userData'),p.userData) ||
       !samePath(win32.join(app.getPath('appData'),logicalName),p.userData) ||
       samePath(root,p.userData) || root.toLowerCase().startsWith(p.userData.toLowerCase()+'\\') ||
       p.userData.toLowerCase().startsWith(root.toLowerCase()+'\\'))reject();
    const production=vaultRoot!==undefined;
    const overlaps=(a,b)=>samePath(a,b)||[a,b].some((x,i)=>x.toLowerCase().startsWith([b,a][i].toLowerCase()+'\\'));
    if(production && (overlaps(p.userData,vaultRoot)||overlaps(root,vaultRoot)))reject();
    const asar=win32.join(resourcesPath,'app.asar');
    const scratch=win32.join(root,'provision-runtime');
    const locations={sessionData:win32.join(scratch,'session'),logs:win32.join(scratch,'logs'),crashDumps:win32.join(scratch,'crash')};
    const inspect=()=>{
      const rows=[
        {file:execPath,isFile:true,sensitiveRoot:root},{file:asar,isFile:true,sensitiveRoot:root},
        {file:consent,isFile:true,sensitiveRoot:root},{file:p.userData,isFile:false,sensitiveRoot:p.userData},
        ...Object.values(locations).map(file=>({file,isFile:false,sensitiveRoot:root}))];
      if(production){for(const row of rows)row.publicMetadata=true;
        rows.push({file:vaultRoot,isFile:false,sensitiveRoot:vaultRoot,privateVault:true});}
      verifyMetadata({systemPowerShellSha256:p.systemPowerShellSha256,sid:p.sid,windowsName:p.windowsName,groups:rows});
      if(!raw.equals(readSidecar(consent)) || hashFile(execPath)!==p.exeSha256 || hashFile(asar)!==p.asarSha256)reject();
    };
    inspect();
    for(const [key,file] of Object.entries(locations)) app.setPath(key,file);
    await app.whenReady();
    if(!samePath(app.getPath('userData'),p.userData) || !await confirm({windowsName:p.windowsName,userData:p.userData,approvalId:p.approvalId,...(production?{vaultRoot}:{})}))reject();
    validNow(p,clock());
    inspect();
    validNow(p,clock());
    if(!samePath(app.getPath('userData'),p.userData))reject();
    return createInstallation({authorized:true,systemPowerShellSha256:p.systemPowerShellSha256,...(production?{vaultRoot}:{})});
  };
}
module.exports={makeGuardedProvisioner};
