import { createHash, createPublicKey } from 'node:crypto';
import { open } from 'node:fs/promises';
import { win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

export const productionExtensionId='elnmieemjggoaagamjielppdhnobgcob';
const pathNames=['browserPath','appPath','helperPath','asarPath'];
const phaseOneFields=['spki','releaseId','extensionId','fixedPaths'];
const phaseTwoFields=['phase1Sha256','installedHelperSha256','installationSpki','systemPowerShellSha256','vaultRoot'];
const maxInput=8192;
const reviewedPhase1=new WeakSet(), reviewedPhase2=new WeakSet();
const fail=()=>{throw new Error('Nối public release configuration rejected.');};
const exact=(value,keys)=>value!==null && typeof value==='object' &&
  Object.getPrototypeOf(value)===Object.prototype && Object.keys(value).length===keys.length &&
  keys.every(k=>Object.hasOwn(value,k));
const samePath=(a,b)=>a.toLowerCase()===b.toLowerCase();
const digest=value=>typeof value==='string' && value.length===64 && !/[^a-f0-9]/.test(value);

function publicSpki(value) {
  if(typeof value!=='string' || !/^[A-Za-z0-9_-]{122}$/.test(value)) fail();
  const decoded=Buffer.from(value,'base64url');
  if(decoded.length!==91 || decoded.toString('base64url')!==value)fail();
  try {
    const key=createPublicKey({key:decoded,type:'spki',format:'der'});
    if(key.asymmetricKeyType!=='ec' || key.asymmetricKeyDetails?.namedCurve!=='prime256v1' ||
       !key.export({type:'spki',format:'der'}).equals(decoded))fail();
    return value;
  } catch { fail(); }
}

function canonicalPath(value) {
  if(typeof value!=='string' || value.length>440 || !/^[A-Z]:\\/.test(value) ||
     win32.normalize(value)!==value) fail();
  const parts=value.slice(3).split('\\');
  if(parts.some(p=>!p || p.length>128 || !/^[A-Za-z0-9_.() -]+$/.test(p) ||
     /^ |[ .]$/.test(p) || /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(p)))fail();
  return value;
}

// Decode JSON once, then reject duplicate keys, including equivalent escaped
// spellings. JSON.parse already checks the remaining lexical grammar.
export function parsePublicJson(bytes) {
  try {
    if(!Buffer.isBuffer(bytes) || bytes.length<1 || bytes.length>maxInput)fail();
    const input=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
    const parsed=JSON.parse(input);
    const tokens=input.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g) || [];
    let i=0;
    function walk(depth) {
      if(depth>12 || i>=tokens.length)fail();
      const token=tokens[i++];
      if(token==='{' || token==='[') {
        const closed=token==='{'?'}':']';
        const names=new Set();
        if(tokens[i]===closed){i++;return;}
        for(;;) {
          if(token==='{') {
            const key=JSON.parse(tokens[i++]);
            if(typeof key!=='string' || names.has(key) || tokens[i++]!==':')fail();
            names.add(key);
          }
          walk(depth+1);
          if(tokens[i]===closed){i++;return;}
          if(tokens[i++]!==',')fail();
        }
      }
    }
    walk(0);
    if(i!==tokens.length)fail();
    return parsed;
  } catch { fail(); }
}

export function phaseOne(json,{fixture=false}={}) {
  if(!exact(json,phaseOneFields) || !exact(json.fixedPaths,pathNames) ||
     typeof json.releaseId!=='string' || json.releaseId.length<1 || json.releaseId.length>64 || /[^A-Za-z0-9._-]/.test(json.releaseId) ||
     json.releaseId==='.' || json.releaseId==='..' ||
     typeof json.extensionId!=='string' || json.extensionId.length!==32 || /[^a-p]/.test(json.extensionId) ||
     (fixture ? (json.extensionId===productionExtensionId || !json.releaseId.startsWith('fixture-'))
       : (json.extensionId!==productionExtensionId || json.releaseId.startsWith('fixture-'))))fail();
  const fixedPaths=Object.freeze(Object.fromEntries(pathNames.map(k=>[k,canonicalPath(json.fixedPaths[k])])));
  if(new Set(pathNames.map(k=>fixedPaths[k].toLowerCase())).size!==4)fail();
  const appDir=win32.dirname(fixedPaths.appPath);
  if(!/\.exe$/i.test(fixedPaths.appPath) || /^electron\.exe$/i.test(win32.basename(fixedPaths.appPath)) ||
     !samePath(fixedPaths.helperPath,win32.join(appDir,'resources','noi-native','NoiNativeHost.exe')) ||
     !samePath(fixedPaths.asarPath,win32.join(appDir,'resources','app.asar')) ||
     !/\\\.gologin\\browser\\orbita-browser-156\\chrome\.exe$/i.test(fixedPaths.browserPath) ||
     fixedPaths.browserPath.toLowerCase().startsWith(appDir.toLowerCase()+'\\'))fail();
  const value=Object.freeze({spki:publicSpki(json.spki),releaseId:json.releaseId,extensionId:json.extensionId,fixedPaths});
  reviewedPhase1.add(value);
  return value;
}
export function phaseOneHash(phase1) {
  if(!reviewedPhase1.has(phase1))fail();
  return createHash('sha256').update('noi-public-config-phase1-v1\0').update(JSON.stringify(phase1)).digest('hex');
}
export function phaseTwo(phase1,json) {
  if(!exact(json,phaseTwoFields) || !digest(json.phase1Sha256) || json.phase1Sha256!==phaseOneHash(phase1) ||
     !digest(json.installedHelperSha256) || !digest(json.systemPowerShellSha256))fail();
  const installationSpki=publicSpki(json.installationSpki);
  if(installationSpki===phase1.spki)fail();
  const vaultRoot=canonicalPath(json.vaultRoot);
  if(!/\\AppData\\Local\\NoiIdentityVault-\d{2}$/i.test(vaultRoot) ||
     (phase1.extensionId==='elnmieemjggoaagamjielppdhnobgcob' && vaultRoot!=="C:\\Users\\HuyHaySuy\\AppData\\Local\\NoiIdentityVault-01"))fail();
  const value=Object.freeze({...phase1,installedHelperSha256:json.installedHelperSha256,installationSpki,
    systemPowerShellSha256:json.systemPowerShellSha256,vaultRoot});
  reviewedPhase2.add(value);
  return value;
}
export function renderHelper(phase1) {
  if(!reviewedPhase1.has(phase1))fail();
  const values={ReleaseSpki:phase1.spki,ReleaseId:phase1.releaseId,
    ReleaseBrowserPath:phase1.fixedPaths.browserPath,ReleaseAppPath:phase1.fixedPaths.appPath,
    ReleaseHelperPath:phase1.fixedPaths.helperPath,ReleaseAsarPath:phase1.fixedPaths.asarPath};
  return '// Reviewed public build constants only; no helper self-hash.\n'+
    Object.entries(values).map(([name,value])=>'private const string '+name+' = '+JSON.stringify(value)+';').join('\n')+'\n';
}
export function renderApp(phase2) {
  if(!reviewedPhase2.has(phase2))fail();
  return '// Reviewed public build constants only.\nexport const PACKAGED_RELEASE_TRUST = '+
    JSON.stringify(phase2,null,2)+' as const;\n';
}
export function renderBrowser(phase2) {
  if(!reviewedPhase2.has(phase2))fail();
  return 'const installationSpki = '+JSON.stringify(phase2.installationSpki)+';\n';
}
async function readPublic(file) {
  const fd=await open(file,'r');
  try {
    const info=await fd.stat();
    if(!info.isFile() || info.size<1 || info.size>maxInput)fail();
    const buf=Buffer.alloc(maxInput+1);
    const {bytesRead}=await fd.read(buf);
    if(bytesRead!==info.size||bytesRead>maxInput)fail();
    return parsePublicJson(buf.subarray(0,bytesRead));
  } finally {await fd.close();}
}
async function run(args) {
  const fixture=args[0]==='--fixture';
  if(fixture)args=args.slice(1);
  const [task,p1,p2]=args;
  if(!['helper','audit','app','browser'].includes(task) ||
     args.length!==(['helper','audit'].includes(task)?2:3))fail();
  const base=phaseOne(await readPublic(p1),{fixture});
  if(task==='audit')return JSON.stringify({kind:fixture?'isolated-fixture':'reviewed-public-config',
    phase1Sha256:phaseOneHash(base)},null,2)+'\n';
  if(task==='helper')return renderHelper(base);
  const final=phaseTwo(base,await readPublic(p2));
  return task==='browser'?renderBrowser(final):renderApp(final);
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  run(process.argv.slice(2)).then(value=>process.stdout.write(value),()=>{
    // Do not print user data or key material for malformed input.
    process.stderr.write('Nối public release configuration rejected.\n');process.exitCode=1;
  });
}
