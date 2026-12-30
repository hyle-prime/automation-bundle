import assert from 'node:assert/strict';
import {createHash,createPublicKey} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,realpath,readFile,writeFile,mkdir,mkdtemp,readdir} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve,win32} from 'node:path';
import {fileURLToPath} from 'node:url';
import {packager} from '@electron/packager';
import {extractFile,getRawHeader} from '@electron/asar';
import {FuseVersion,FuseV1Options,FuseState,flipFuses,getCurrentFuseWire} from '@electron/fuses';
import {NtExecutable,NtExecutableResource} from 'resedit';

const here=dirname(fileURLToPath(import.meta.url)), tools=dirname(here);
const zip='electron-v42.4.0-win32-x64.zip', runtimeHash='ffc056685b4a769d7977ef3d58bdc332446d081f025ee074d77b498d2962e2cd';
const reviewed={
  'provision-main.cjs':'b93d869298a5e64487a4f796b086cb7200b42076f6217c61bce8f0ad5c4b0a27',
  'guarded-provision.cjs':'114dcbdd733d52817d3da81fe3d6fe8eeeebb31799f25db76750661721a89932',
  'provision.cjs':'7fa25fb54b597a4ca372c5b95cc36fa4d48093739288ce57b71fec96b9d947fa'};
const fuses={version:FuseVersion.V1,[FuseV1Options.RunAsNode]:false,[FuseV1Options.EnableNodeOptionsEnvironmentVariable]:false,
  [FuseV1Options.EnableNodeCliInspectArguments]:false,[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]:true,
  [FuseV1Options.OnlyLoadAppFromAsar]:true};
const hash=x=>createHash('sha256').update(x).digest('hex');
const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
async function plain(file,max=128*1024){
  if(!isAbsolute(file) || !same(file,resolve(file)) || !same(file,await realpath(file)))throw Error('Canonical absolute input file required.');
  const status=await lstat(file);
  if(!status.isFile() || status.isSymbolicLink() || status.nlink!==1 || status.size<1 || status.size>max)throw Error('Invalid input file.');
}
async function hashFile(file){const h=createHash('sha256');for await(const p of createReadStream(file))h.update(p);return h.digest('hex');}
async function publicPin(file){
  await plain(file,8192);
  const raw=await readFile(file);
  const {approvalSpki,vaultRoot}=JSON.parse(raw);
  if(typeof approvalSpki!=='string'||!/^[A-Za-z0-9_-]{122}$/.test(approvalSpki)||
     typeof vaultRoot!=='string'||win32.normalize(vaultRoot)!==vaultRoot||
     !/^[A-Za-z]:\\Users\\[A-Za-z0-9_. -]+\\AppData\\Local\\NoiIdentityVault-[A-Za-z0-9-]{2,64}$/.test(vaultRoot)||
     ![JSON.stringify({approvalSpki,vaultRoot}),JSON.stringify({approvalSpki,vaultRoot})+'\n'].includes(raw.toString('utf8')))throw Error('Provide canonical JSON with an approval public SPKI and exact protected vaultRoot.');
  const der=Buffer.from(approvalSpki,'base64url');
  const key=createPublicKey({key:der,type:'spki',format:'der'});
  if(key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1'||
     key.export({type:'spki',format:'der'}).toString('base64url')!==approvalSpki)throw Error('Expected canonical P-256 public SPKI.');
  return {approvalSpki,vaultRoot};
}
async function qaInput(file){
  await plain(file,8192);
  const raw=await readFile(file), r=JSON.parse(raw);
  if(!r || Object.keys(r).sort().join(',')!=='appData,approvalSpki,logicalName,qaIntentSha256' ||
     typeof r.logicalName!=='string'||!/^Noi-Provision-Isolation-[a-f0-9]{32}$/.test(r.logicalName)||
     typeof r.appData!=='string'||!/^[a-z]:\\[A-Za-z0-9_.() -]+(?:\\[A-Za-z0-9_.() -]+)+$/i.test(r.appData)||
     win32.normalize(r.appData)!==r.appData||r.appData.split('\\').slice(1).some(p=>/^ |[. ]$/.test(p)||
        /^(?:con|prn|aux|nul|com\d|lpt\d|gologin-ui-automation)(?:\.|$)/i.test(p))||
     !/(?:\\Noi-QA-[a-f0-9]{32}\\Roaming|^[a-z]:\\Users\\[A-Za-z0-9_. -]+\\AppData\\Roaming)$/i.test(r.appData)||
     typeof r.qaIntentSha256!=='string'||!/^[a-f0-9]{64}$/.test(r.qaIntentSha256))throw Error('Wrong disposable QA account or scratch anchor.');
  const key=createPublicKey({key:Buffer.from(r.approvalSpki,'base64url'),type:'spki',format:'der'});
  if(key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1'||
     key.export({type:'spki',format:'der'}).toString('base64url')!==r.approvalSpki)throw Error('Wrong QA approval public pin.');
  return r;
}
function replaceOnce(source, needle, replacement){
  assert.equal(source.split(needle).length,2);return source.replace(needle,()=>replacement);
}
function qaMain(source,qa){
  const declaration=`const qa=${JSON.stringify({logicalName:qa.logicalName,appData:qa.appData,qaIntentSha256:qa.qaIntentSha256})};`;
  source=replaceOnce(source,"  const {app,dialog}=require('electron');",`  const {app}=require('electron');
  const {createHash}=require('node:crypto');
  const {win32}=require('node:path');
  ${declaration}
  if(app.getPath('appData').toLowerCase()!==qa.appData.toLowerCase() ||
     app.getPath('userData').toLowerCase()!==win32.join(qa.appData,qa.logicalName).toLowerCase())app.exit(79);
  else {
  let qaFailure=81;`);
  source=replaceOnce(source,
    '    verifyMetadata:verifyProvisionMetadata,hashFile:file=>provisionFileHash(file,768*1024*1024),',
    '    verifyMetadata:spec=>{qaFailure=82;return verifyProvisionMetadata(spec);},hashFile:file=>{qaFailure=83;return provisionFileHash(file,768*1024*1024);},');
  const start=source.indexOf('    confirm:async '), end=source.indexOf('    createInstallation:',start);
  assert.ok(start>0&&end>start);
  source=source.slice(0,start)+`    confirm:async ({userData,approvalId})=>{
      qaFailure=84;
      const file=win32.join(process.resourcesPath,'noi-qa-intent.json');
      const bytes=readSidecar(file);
      if(createHash('sha256').update(bytes).digest('hex')!==qa.qaIntentSha256)return false;
      const record=JSON.parse(bytes);
      return Buffer.from(JSON.stringify({v:1,kind:'synthetic-isolation-only',approvalId,userData})).equals(bytes);
    },
`+source.slice(end);
  source=replaceOnce(source,'    createInstallation:provisionNoiNativeInstallation});',
    '    createInstallation:spec=>{qaFailure=85;return provisionNoiNativeInstallation(spec);}});');
  const post=source.indexOf('  run().then('), disabled=source.indexOf("}else{\n  // A copied",post);
  assert.ok(post>0&&disabled>post);
  source=source.slice(0,post)+`  run().then(({fingerprintSha256})=>{
    qaFailure=86;
    fs.writeFileSync(win32.join(app.getPath('logs'),'qa-result.json'),JSON.stringify({v:1,ok:true,fingerprintSha256}),{flag:'wx'});
    app.exit(0);
  }).catch(()=>app.exit(qaFailure));
  }
`+source.slice(disabled);
  return source;
}
async function build(pin,qa=null,vaultRoot=null){
  const lock=JSON.parse(await readFile(join(tools,'package-lock.json')));
  for(const [name,item] of Object.entries(lock.packages))if(name && (new URL(item.resolved).origin!=='https://registry.npmjs.org'||
    !/^sha512-[A-Za-z0-9+/]+=*$/.test(item.integrity)))throw Error('Invalid tooling lock.');
  const vendor=join(tools,'vendor'), runtime=join(vendor,zip);
  await plain(runtime,210*1024*1024);assert.equal(await hashFile(runtime),runtimeHash);
  const sources={};
  for(const [name,digest] of Object.entries(reviewed)){
    const qaMainSource=qa && name==='provision-main.cjs';
    const path=join(here,qaMainSource?'provision-main.qa-template.cjs':name);await plain(path);const bytes=await readFile(path);
    assert.equal(hash(bytes),qaMainSource?'a772ce56e7b0647b50452bcd3f0e5dd171608dcd8570fb725bcaeb8fb0d897d3':digest);sources[name]=bytes;
  }
  const manifest={name:qa?.logicalName??'gologin-ui-automation',version:'0.2.0',main:'provision-main.cjs'};
  const main=sources['provision-main.cjs'].toString('utf8');
  assert.equal(main.split('const releaseSpki=null;').length,2);
  if(pin){
    let source=replaceOnce(qa?qaMain(main,qa):main,'const releaseSpki=null;',`const releaseSpki=${JSON.stringify(pin)};`);
    if(!qa)source=replaceOnce(source,'const vaultRoot=null;',`const vaultRoot=${JSON.stringify(vaultRoot)};`);
    sources['provision-main.cjs']=Buffer.from(source);
  }
  if(qa){
    const guard=sources['guarded-provision.cjs'].toString('utf8');
    sources['guarded-provision.cjs']=Buffer.from(replaceOnce(guard,"const logicalName='gologin-ui-automation';",`const logicalName=${JSON.stringify(qa.logicalName)};`));
  }
  const dir=await mkdtemp(join(here,'ProvisionPack-'));
  const app=join(dir,'build-input'), out=join(dir,'packages'), tmp=join(dir,'tmp');
  for(const p of [app,out,tmp])await mkdir(p);
  for(const [name,bytes] of Object.entries(sources))await writeFile(join(app,name),bytes,{flag:'wx'});
  await writeFile(join(app,'package.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  const [pkg,...extra]=await packager({dir:app,out,tmpdir:tmp,electronZipDir:vendor,electronVersion:'42.4.0',platform:'win32',arch:'x64',
    name:manifest.name,executableName:'NoiIdentityProvision',asar:true,overwrite:false,prune:false,quiet:true,ignore:()=>false});
  assert.equal(pkg,join(out,`${manifest.name}-win32-x64`));assert.equal(extra.length,0);
  const exe=join(pkg,'NoiIdentityProvision.exe'), asar=join(pkg,'resources','app.asar');
  await flipFuses(exe,fuses);
  const settings=await getCurrentFuseWire(exe);
  assert.equal(settings.version,FuseVersion.V1);
  for(const [k,v] of Object.entries(fuses))if(k!=='version')assert.equal(settings[k],v?FuseState.ENABLE:FuseState.DISABLE);
  assert.deepEqual(await readdir(dirname(asar)),['app.asar']);
  const {header,headerString}=getRawHeader(asar), headerHash=hash(headerString);
  assert.deepEqual(Object.keys(header.files).sort(),[...Object.keys(reviewed),'package.json'].sort());
  for(const [name,bytes] of Object.entries(sources)){
    assert.ok(!header.files[name].link&&!header.files[name].unpacked);assert.deepEqual(extractFile(asar,name),bytes);
  }
  assert.deepEqual(JSON.parse(extractFile(asar,'package.json')),manifest);
  const entries=NtExecutableResource.from(NtExecutable.from(await readFile(exe),{ignoreCert:true})).entries
    .filter(x=>x.type==='INTEGRITY'&&x.id==='ELECTRONASAR');
  assert.equal(entries.length,1);
  const [integrity,...rest]=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(entries[0].bin));
  assert.equal(rest.length,0);assert.equal(integrity.file.replaceAll('/','\\').toLowerCase(),'resources\\app.asar');
  assert.equal(integrity.alg.toLowerCase(),'sha256');assert.equal(integrity.value,headerHash);
  const report={kind:qa?'SYNTHETIC-WINDOWS-ISOLATION-ONLY':pin?'REVIEW-ONLY-UNSIGNED-SIDECAR':'INERT-SMOKE-DO-NOT-LAUNCH',expectedName:basename(exe),
    exePath:exe,asarPath:asar,exeSha256:await hashFile(exe),asarSha256:await hashFile(asar),asarHeaderSha256:headerHash,
    approvalPublicFingerprint:pin?hash(Buffer.from(pin,'base64url')):null,windowsRun:false,signedConsent:false,authenticodeSigned:false};
  await writeFile(join(dir,'UNSIGNED-BUILD-REPORT.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report,null,2));
}
const [cmd,record,...rest]=process.argv.slice(2);
try {
  if(cmd==='--smoke'&&!record&&!rest.length)await build(null);
  else if(cmd==='--build'&&record&&!rest.length){const input=await publicPin(record);await build(input.approvalSpki,null,input.vaultRoot);}
  else if(cmd==='--qa-build'&&record&&!rest.length){const qa=await qaInput(record);await build(qa.approvalSpki,qa);}
  else throw Error('Use --smoke, --build <absolute-public-record>, or --qa-build <absolute-qa-review-record>.');
} catch(error){console.error(error.message);process.exitCode=1;}
