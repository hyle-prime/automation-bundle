import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import { phaseOne, phaseOneHash, phaseTwo, renderHelper, renderApp, renderBrowser, productionExtensionId } from '../config/configure.mjs';
import { sealReviewedRelease } from '../integrity/seal-reviewed-receipt.mjs';

const realVault=String.raw`C:\Users\HuyHaySuy\AppData\Local\NoiIdentityVault-01`;
const consentDomain=Buffer.from('noi-provision-consent-v2\0','ascii');
const publicNames=new Set(['phase1.json','approval-public.json','phase2.json','noi-native-pins.json','noi-provision-consent.json']);
const reject=()=>{throw Error('NOI_OPERATOR_INPUT_REFUSED');};
const sha=x=>createHash('sha256').update(x).digest('hex');
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const exact=(o,n)=>o&&Object.getPrototypeOf(o)===Object.prototype&&Reflect.ownKeys(o).length===n.length&&n.every(k=>Object.hasOwn(o,k));
const canonicalPath=p=>typeof p==='string'&&p.length<440&&/^[A-Z]:\\/.test(p)&&win32.normalize(p)===p&&
  p.slice(3).split('\\').every(x=>/^[A-Za-z0-9_.() -]{1,120}$/.test(x)&&!/^ |[ .]$/.test(x)&&
  !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(x));
const pub=k=>k.export({type:'spki',format:'der'}).toString('base64url');
const encode=o=>Buffer.from(JSON.stringify(o),'utf8');
const p1363=(key,bytes)=>sign('sha256',bytes,{key,dsaEncoding:'ieee-p1363'});
const casePath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
async function directory(dir){
  if(!isAbsolute(dir)||!casePath(resolve(dir),dir)||!casePath(await realpath(dir),dir))reject();
  const st=await lstat(dir);if(!st.isDirectory()||st.isSymbolicLink())reject();
}
/** Only writer for bounded phase documents. Caller independently audits Windows ACLs first. */
export async function writePhaseFile(dir,name,bytes){
  if(!publicNames.has(name)||!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>16_384)reject();
  await directory(dir);
  const f=await open(join(dir,name),'wx',0o600);
  try{await f.writeFile(bytes);await f.sync();}finally{await f.close();}
}
export function parsePublicIdentityReceipt(raw){
  if(!Buffer.isBuffer(raw)||raw.length>4096)reject();
  const p=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(raw));
  if(!exact(p,['v','publicSpki','fingerprintSha256'])||p.v!==1||typeof p.publicSpki!=='string'||
    !/^[A-Za-z0-9_-]{122}$/.test(p.publicSpki)||!hex(p.fingerprintSha256)||
    !encode({v:1,publicSpki:p.publicSpki,fingerprintSha256:p.fingerprintSha256}).equals(raw))reject();
  const der=Buffer.from(p.publicSpki,'base64url'), key=createPublicKey({key:der,format:'der',type:'spki'});
  if(key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1'||pub(key)!==p.publicSpki||
     sha(der)!==p.fingerprintSha256)reject();
  return Object.freeze(p);
}
export async function readPublicIdentityReceipt(dir){
  await directory(dir);
  const file=join(dir,'noi-public-identity.json');
  if(!casePath(await realpath(file),file))reject();
  const st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size<1||st.size>4096)reject();
  const f=await open(file,'r');
  try{
    const actual=await f.stat();if(actual.nlink!==1||actual.size!==st.size||actual.ino!==st.ino||actual.dev!==st.dev)reject();
    const bytes=Buffer.alloc(st.size+1),{bytesRead}=await f.read(bytes);
    if(bytesRead!==st.size)reject();
    return parsePublicIdentityReceipt(bytes.subarray(0,bytesRead));
  } finally{await f.close();}
}
/** Construct only from the explicitly authorized interactive operator process.
 * There is deliberately no CLI, key export, logging, network, Windows token
 * discovery or child-launch path here. A close drops application references;
 * Node may retain internal memory beyond this call. Never write a crash dump. */
export function beginProductionOperator({releaseId,fixedPaths,vaultRoot}){
  if(vaultRoot!==realVault)reject();
  let rel=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),
      auth=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const phase1=phaseOne({spki:pub(rel.publicKey),releaseId,extensionId:productionExtensionId,fixedPaths});
  const approvalSpki=pub(auth.publicKey);
  let issued=false,finalized=false,compiled,inspectorHash;
  const active=()=>{if(!rel||!auth)reject();};
  return Object.freeze({
    phase1,phase1Sha256:phaseOneHash(phase1), helperConstants:renderHelper(phase1),
    provisionPublicConfig:encode({approvalSpki,vaultRoot}),
    // Caller supplies account metadata from a separately verified, pinned
    // System32 inspector. That metadata is included only in protected consent.
    issueConsent({authorized,identity,userData,exe,exeSha256,asarSha256,systemPowerShellSha256,now=Date.now(),durationMs=10*60*1000}){
      active();if(issued||authorized!==true||!exact(identity,['sid','windowsName'])||typeof identity.sid!=='string'||
        !/^S-1-5-21-(?:\d{1,10}-){3}\d{1,10}$/.test(identity.sid)||typeof identity.windowsName!=='string'||
        !/^[A-Za-z0-9_. -]{1,32}\\[A-Za-z0-9_. -]{1,48}$/.test(identity.windowsName)||![exe,userData].every(canonicalPath)||
        win32.basename(exe)!=='NoiIdentityProvision.exe'||userData!==String.raw`C:\Users\HuyHaySuy\AppData\Roaming\gologin-ui-automation`||
        [userData,vaultRoot].some(path=>exe.toLowerCase().startsWith(path.toLowerCase()+'\\'))||
        ![exeSha256,asarSha256,systemPowerShellSha256].every(hex)||!Number.isSafeInteger(now)||
        !Number.isSafeInteger(durationMs)||durationMs<1||durationMs>30*60*1000||!Number.isSafeInteger(now+durationMs))reject();
      const approvalId=randomBytes(16).toString('hex'),challenge=randomBytes(16).toString('hex');
      const body=encode({v:2,approvalId,notBefore:now,expiresAt:now+durationMs,sid:identity.sid,windowsName:identity.windowsName,
        userData,exe,exeSha256,asarSha256,systemPowerShellSha256,challengeSha256:sha(challenge),vaultRoot});
      const consent=encode({v:2,body:body.toString('base64url'),signature:p1363(auth.privateKey,Buffer.concat([consentDomain,body])).toString('hex')});
      inspectorHash=systemPowerShellSha256;issued=true;
      // challenge belongs exclusively in the one child argv, never stdout or a file.
      return Object.freeze({approvalId,consent,challenge});
    },
    finalizeConfig({publicReceipt,installedHelperSha256,systemPowerShellSha256}){
      active();if(!issued||finalized||systemPowerShellSha256!==inspectorHash)reject();
      const receipt=parsePublicIdentityReceipt(publicReceipt);
      if(receipt.publicSpki===approvalSpki||receipt.publicSpki===phase1.spki)reject();
      const publicPhase2={phase1Sha256:phaseOneHash(phase1),installedHelperSha256,installationSpki:receipt.publicSpki,systemPowerShellSha256,vaultRoot};
      compiled=phaseTwo(phase1,publicPhase2);finalized=true;
      return Object.freeze({publicPhase2:encode(publicPhase2),appConstants:renderApp(compiled),browserConstants:renderBrowser(compiled)});
    },
    async sealFinal(review){
      active();if(!finalized||!compiled)reject();
      return sealReviewedRelease({compiled,review,signOffline:bytes=>p1363(rel.privateKey,bytes)});
    },
    close(){rel=undefined;auth=undefined;compiled=undefined;},
  });
}
