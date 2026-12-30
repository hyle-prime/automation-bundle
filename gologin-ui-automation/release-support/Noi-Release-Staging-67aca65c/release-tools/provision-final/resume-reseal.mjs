import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { win32 } from 'node:path';
import { phaseOne, phaseOneHash, phaseTwo, renderHelper, renderApp, renderBrowser } from '../config/configure.mjs';
import { sealReviewedRelease } from '../integrity/seal-reviewed-receipt.mjs';
import { parsePublicIdentityReceipt } from './operator-phase.mjs';

const reviewed=new WeakMap();
const domain=Buffer.from('noi-provision-consent-v2\0','ascii');
const fields=['v','approvalId','notBefore','expiresAt','sid','windowsName','userData','exe','exeSha256','asarSha256','systemPowerShellSha256','challengeSha256','vaultRoot'];
const approvalFields=['approvalId','sid','windowsName','userData','exe','exeSha256','asarSha256','systemPowerShellSha256','vaultRoot'];
const protectedPath=String.raw`C:\Users\HuyHaySuy\AppData\Roaming\gologin-ui-automation`;
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const exact=(o,n)=>o&&Object.getPrototypeOf(o)===Object.prototype&&Reflect.ownKeys(o).length===n.length&&n.every(k=>Object.hasOwn(o,k));
const reject=()=>{throw Error('NOI_RESEAL_EVIDENCE_REFUSED');};
const encode=x=>Buffer.from(JSON.stringify(x),'utf8');
function decode(bytes,limit){
  if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>limit)reject();
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(bytes));
}
const pub=k=>k.export({type:'spki',format:'der'}).toString('base64url');

/** Call only with independently collected physical Windows evidence. This
 * function is read-only: neither creates keys nor accesses DPAPI or a device.
 * `audit` reports a prior check, not a substitute for doing that check. */
export function verifyCompletedProvision({originalPhase1,originalPhase2,approvalPublic,originalConsent,expected,publicReceipt,audit,now=Date.now()}){
  try {
    const previous=phaseOne(originalPhase1), previousFinal=phaseTwo(previous,originalPhase2);
    const a=decode(approvalPublic,8192);
    if(!exact(a,['approvalSpki','vaultRoot'])||!encode({approvalSpki:a.approvalSpki,vaultRoot:a.vaultRoot}).equals(approvalPublic)||
       a.vaultRoot!==previousFinal.vaultRoot||typeof a.approvalSpki!=='string'||!/^[A-Za-z0-9_-]{122}$/.test(a.approvalSpki)||
       [previous.spki,previousFinal.installationSpki].includes(a.approvalSpki))reject();
    const der=Buffer.from(a.approvalSpki,'base64url'), key=createPublicKey({key:der,format:'der',type:'spki'});
    if(key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1'||pub(key)!==a.approvalSpki)reject();
    const env=decode(originalConsent,8192);
    if(!exact(env,['v','body','signature'])||env.v!==2||typeof env.body!=='string'||!/^[A-Za-z0-9_-]+$/.test(env.body)||
       typeof env.signature!=='string'||!/^[a-f0-9]{128}$/.test(env.signature)||
       !encode({v:2,body:env.body,signature:env.signature}).equals(originalConsent))reject();
    const raw=Buffer.from(env.body,'base64url');
    if(raw.toString('base64url')!==env.body||!verify('sha256',Buffer.concat([domain,raw]),{key,dsaEncoding:'ieee-p1363'},Buffer.from(env.signature,'hex')))reject();
    const p=decode(raw,4096);
    if(!exact(p,fields)||p.v!==2||!encode(Object.fromEntries(fields.map(k=>[k,p[k]]))).equals(raw)||
       !exact(expected,[...approvalFields,'completedAt'])||approvalFields.some(k=>p[k]!==expected[k])||
       p.userData!==protectedPath||p.vaultRoot!==previousFinal.vaultRoot||p.systemPowerShellSha256!==previousFinal.systemPowerShellSha256||
       !/^[A-Z]:\\/.test(p.exe)||win32.normalize(p.exe)!==p.exe||win32.basename(p.exe)!=='NoiIdentityProvision.exe'||
       !/^[a-f0-9]{32}$/.test(p.approvalId)||!/^S-1-5-21-(?:\d{1,10}-){3}\d{1,10}$/.test(p.sid)||
       !/^[A-Za-z0-9_. -]{1,32}\\[A-Za-z0-9_. -]{1,48}$/.test(p.windowsName)||
       ![p.exeSha256,p.asarSha256,p.challengeSha256,p.systemPowerShellSha256].every(hex)||
       ![p.notBefore,p.expiresAt,expected.completedAt,now].every(Number.isSafeInteger)||p.expiresAt<=p.notBefore||
       p.expiresAt-p.notBefore>30*60*1000||expected.completedAt<p.notBefore||expected.completedAt>=p.expiresAt||now<expected.completedAt)reject();
    const identity=parsePublicIdentityReceipt(publicReceipt);
    if(identity.publicSpki!==previousFinal.installationSpki)reject();
    if(!exact(audit,['at','pinnedSystemPowerShellSha256','cleanNativeEnvironment','controlledReceiptVerified','originalProvisionArtifactsVerified','privateVaultMetadataVerified','runtimeDependencyAclVerified'])||
       !Number.isSafeInteger(audit.at)||audit.at<expected.completedAt||audit.at>now||now-audit.at>15*60*1000||
       audit.pinnedSystemPowerShellSha256!==previousFinal.systemPowerShellSha256||
       !['cleanNativeEnvironment','controlledReceiptVerified','originalProvisionArtifactsVerified','privateVaultMetadataVerified','runtimeDependencyAclVerified'].every(k=>audit[k]===true))reject();
    const cap=Object.freeze(Object.create(null));
    reviewed.set(cap,{previous,previousFinal,identity,expires:audit.at+15*60*1000});
    return cap;
  }catch{reject();}
}

/** Requires successful independent read-only checks first; no provisioning API. */
export function beginReseal(cap,{releaseId,now=Date.now()}){
  const evidence=reviewed.get(cap);
  if(!evidence||releaseId===evidence.previous.releaseId||!Number.isSafeInteger(now)||now>=evidence.expires||
     now<evidence.expires-15*60*1000)reject();
  // Validate proposed Phase 1 against previous public key before generating a signer.
  phaseOne({...evidence.previous,releaseId});
  reviewed.delete(cap);
  let key=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),compiled;
  const phase1=phaseOne({...evidence.previous,releaseId,spki:pub(key.publicKey)});
  return Object.freeze({phase1,phase1Sha256:phaseOneHash(phase1),helperConstants:renderHelper(phase1),
    finalizeConfig({installedHelperSha256}){
      if(!key||compiled||installedHelperSha256===evidence.previousFinal.installedHelperSha256)reject();
      const phase2={phase1Sha256:phaseOneHash(phase1),installedHelperSha256,installationSpki:evidence.identity.publicSpki,
        systemPowerShellSha256:evidence.previousFinal.systemPowerShellSha256,vaultRoot:evidence.previousFinal.vaultRoot};
      compiled=phaseTwo(phase1,phase2);
      return Object.freeze({publicPhase2:encode(phase2),appConstants:renderApp(compiled),browserConstants:renderBrowser(compiled)});
    },
    async sealFinal(review){
      if(!key||!compiled)reject();
      return sealReviewedRelease({compiled,review,signOffline:bytes=>sign('sha256',bytes,{key:key.privateKey,dsaEncoding:'ieee-p1363'})});
    },
    close(){key=undefined;compiled=undefined;},
  });
}
