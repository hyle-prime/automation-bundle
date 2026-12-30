import {createHash,createPublicKey} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import hostPath, {dirname,isAbsolute,join,resolve,win32} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const {staged,baseline,changed}=JSON.parse(readFileSync(new URL('./allowlist.json',import.meta.url),'utf8'));
export const observedTarget="C:\\Users\\HuyHaySuy\\.gologin\\extensions\\user-extensions\\celrkbkzcefwwhvtcbqyhcbhruoquimg";
export const observedId='elnmieemjggoaagamjielppdhnobgcob';
const cap=512*1024;
const sha=x=>createHash('sha256').update(x).digest('hex');
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
const pathExists=x=>{try{lstatSync(x);return true;}catch(e){if(e.code==='ENOENT') return false;throw e;}};
function directory(p) {
  if(!isAbsolute(p)||!same(resolve(p),p)||!same(realpathSync(p),p))throw Error('Exact local directory required.');
  for(let c=p;;c=dirname(c)){
    const st=lstatSync(c);
    if(st.isSymbolicLink()||!st.isDirectory())throw Error('Reparse/link or non-directory rejected.');
    if(c===dirname(c))break;
  }
  return p;
}
export function inside(parent,child,pathApi=hostPath) {
  const r=pathApi.relative(parent,child);
  return r==='' || (!pathApi.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+pathApi.sep));
}
function ordinary(file,max=cap){
  const st=lstatSync(file);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size<1||st.size>max)throw Error('Non-ordinary, linked or oversized input.');
  const bytes=readFileSync(file);
  if(bytes.length!==st.size)throw Error('Input changed during preflight.');
  return bytes;
}
function load(dir,expected){
  return Object.fromEntries(Object.entries(expected).map(([name,hash])=>{
    const bytes=ordinary(join(dir,name));
    if(sha(bytes)!==hash)throw Error('Unexpected reviewed code baseline: '+name);
    return [name,bytes];
  }));
}
function pinInput(file) {
  directory(dirname(file));
  const s=ordinary(file,256).toString('utf8');
  const result=/^([A-Za-z0-9_-]{122})(?:\r?\n)?$/.exec(s);
  if(!result || result[0]!==s)throw Error('Expected one canonical public installation SPKI.');
  const pin=result[1], der=Buffer.from(pin,'base64url');
  try{
    const key=createPublicKey({key:der,format:'der',type:'spki'});
    if(key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1'||
       key.export({format:'der',type:'spki'}).toString('base64url')!==pin)throw Error();
  }catch{throw Error('Expected one canonical P-256 public SPKI.');}
  return pin;
}
export function prepare({stageDirectory, snapshotDirectory, publicPinFile, outDirectory, target, runtimeId}) {
  if(target!==observedTarget || win32.normalize(target)!==target || runtimeId!==observedId)throw Error('Use the exact UI-confirmed path and runtime ID.');
  for(const p of [stageDirectory,snapshotDirectory,dirname(publicPinFile),dirname(outDirectory)]) {
    directory(p);
    if(process.platform==='win32'&&(inside(target,p)||inside(p,target)))throw Error('Use a separate local scratch tree, not a live or containing tree.');
  }
  if(!isAbsolute(outDirectory)||!same(resolve(outDirectory),outDirectory)||
     pathExists(outDirectory)||inside(stageDirectory,outDirectory)||inside(snapshotDirectory,outDirectory)||
     inside(stageDirectory,snapshotDirectory)||inside(snapshotDirectory,stageDirectory))throw Error('Fresh isolated scratch output required.');
  const source=load(stageDirectory,staged), backup=load(snapshotDirectory,baseline);
  const old=JSON.parse(backup['manifest.json']), next=JSON.parse(source['manifest.json']);
  const delta=structuredClone(old);
  delta.version='1.3.4';delta.permissions.push('nativeMessaging');
  assert.equal(old.version,'1.3.3'); assert.equal('key' in old||'key' in next,false);
  assert.deepEqual(next,delta);
  assert(!source['worker.js'].includes(Buffer.from('rank-external.js')));
  const pin=pinInput(publicPinFile), token='const installationSpki = null;';
  const code=source['rank-local.js'].toString('utf8');
  assert.equal(code.split(token).length,2);
  const result={...source,'rank-local.js':Buffer.from(code.replace(token,'const installationSpki = '+JSON.stringify(pin)+';'),'utf8')};
  const receipt={v:1,target,runtimeId,native:'ready-only',installationSpkiSha256:sha(Buffer.from(pin,'base64url')),
    allowlist: Object.keys(staged).map(name=>({name,before:sha(backup[name]),after:sha(result[name]),changed:changed.includes(name)})),
    order:changed};
  mkdirSync(outDirectory);
  const payload=join(outDirectory,'promote'), rollback=join(outDirectory,'backup');
  mkdirSync(payload);mkdirSync(rollback);
  for(const name of changed){
    writeFileSync(join(payload,name),result[name],{flag:'wx'});
    writeFileSync(join(rollback,name),backup[name],{flag:'wx'});
  }
  writeFileSync(join(outDirectory,'promotion.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
  return receipt;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const a=process.argv.slice(2);
    if(a.length!==6)throw Error('Usage: node plan.mjs <stage> <snapshot> <public-pin-file> <fresh-out> <verified-load-path> <verified-runtime-id>');
    const [stageDirectory,snapshotDirectory,publicPinFile,outDirectory,target,runtimeId]=a;
    const receipt=prepare({stageDirectory,snapshotDirectory,publicPinFile,outDirectory,target,runtimeId});
    console.log(JSON.stringify({files:receipt.order,fingerprint:receipt.installationSpkiSha256,wroteLive:false}));
  }catch(e){ console.error(e.message);process.exitCode=1; }
}
