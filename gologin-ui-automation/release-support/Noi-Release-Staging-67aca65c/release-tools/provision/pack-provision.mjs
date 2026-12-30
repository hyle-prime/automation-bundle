import assert from 'node:assert/strict';
import {createHash,createPublicKey} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,realpath,readFile,writeFile,mkdir,mkdtemp,readdir} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {packager} from '@electron/packager';
import {extractFile,getRawHeader} from '@electron/asar';
import {FuseVersion,FuseV1Options,FuseState,flipFuses,getCurrentFuseWire} from '@electron/fuses';
import {NtExecutable,NtExecutableResource} from 'resedit';

const here=dirname(fileURLToPath(import.meta.url)), tools=dirname(here);
const zip='electron-v42.4.0-win32-x64.zip', runtimeHash='ffc056685b4a769d7977ef3d58bdc332446d081f025ee074d77b498d2962e2cd';
const reviewed={
  'provision-main.cjs':'a772ce56e7b0647b50452bcd3f0e5dd171608dcd8570fb725bcaeb8fb0d897d3',
  'guarded-provision.cjs':'ba7620d767df49ed3f672c8510f1c0eade21ec4951bb9720c5dac2053ea01c59',
  'provision.cjs':'4450975ca38172ec5386d5deff4795afac94310118af89fa4e8f3b0831d022f5'};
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
  const {approvalSpki}=JSON.parse(raw);
  if(typeof approvalSpki!=='string'||!/^[A-Za-z0-9_-]{122}$/.test(approvalSpki)||
     ![JSON.stringify({approvalSpki}),JSON.stringify({approvalSpki})+'\n'].includes(raw.toString('utf8')))throw Error('Provide canonical JSON with only an approval public SPKI.');
  const der=Buffer.from(approvalSpki,'base64url');
  const key=createPublicKey({key:der,type:'spki',format:'der'});
  if(key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1'||
     key.export({type:'spki',format:'der'}).toString('base64url')!==approvalSpki)throw Error('Expected canonical P-256 public SPKI.');
  return approvalSpki;
}
async function build(pin){
  const lock=JSON.parse(await readFile(join(tools,'package-lock.json')));
  for(const [name,item] of Object.entries(lock.packages))if(name && (new URL(item.resolved).origin!=='https://registry.npmjs.org'||
    !/^sha512-[A-Za-z0-9+/]+=*$/.test(item.integrity)))throw Error('Invalid tooling lock.');
  const vendor=join(tools,'vendor'), runtime=join(vendor,zip);
  await plain(runtime,210*1024*1024);assert.equal(await hashFile(runtime),runtimeHash);
  const sources={};
  for(const [name,digest] of Object.entries(reviewed)){
    const path=join(here,name);await plain(path);const bytes=await readFile(path);
    assert.equal(hash(bytes),digest);sources[name]=bytes;
  }
  const manifest={name:'gologin-ui-automation',version:'0.2.0',main:'provision-main.cjs'};
  const main=sources['provision-main.cjs'].toString('utf8');
  assert.equal(main.split('const releaseSpki=null;').length,2);
  if(pin)sources['provision-main.cjs']=Buffer.from(main.replace('const releaseSpki=null;',`const releaseSpki=${JSON.stringify(pin)};`));
  const dir=await mkdtemp(join(here,'ProvisionPack-'));
  const app=join(dir,'build-input'), out=join(dir,'packages'), tmp=join(dir,'tmp');
  for(const p of [app,out,tmp])await mkdir(p);
  for(const [name,bytes] of Object.entries(sources))await writeFile(join(app,name),bytes,{flag:'wx'});
  await writeFile(join(app,'package.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  const [pkg,...extra]=await packager({dir:app,out,tmpdir:tmp,electronZipDir:vendor,electronVersion:'42.4.0',platform:'win32',arch:'x64',
    name:manifest.name,executableName:'NoiIdentityProvision',asar:true,overwrite:false,prune:false,quiet:true,ignore:()=>false});
  assert.equal(pkg,join(out,'gologin-ui-automation-win32-x64'));assert.equal(extra.length,0);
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
  const report={kind:pin?'REVIEW-ONLY-UNSIGNED-SIDECAR':'INERT-SMOKE-DO-NOT-LAUNCH',expectedName:basename(exe),
    exePath:exe,asarPath:asar,exeSha256:await hashFile(exe),asarSha256:await hashFile(asar),asarHeaderSha256:headerHash,
    approvalPublicFingerprint:pin?hash(Buffer.from(pin,'base64url')):null,windowsRun:false,signedConsent:false,authenticodeSigned:false};
  await writeFile(join(dir,'UNSIGNED-BUILD-REPORT.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report,null,2));
}
const [cmd,record,...rest]=process.argv.slice(2);
try {
  if(cmd==='--smoke'&&!record&&!rest.length)await build(null);
  else if(cmd==='--build'&&record&&!rest.length)await build(await publicPin(record));
  else throw Error('Use --smoke or --build <canonical-absolute-approval-public.json>.');
} catch(error){console.error(error.message);process.exitCode=1;}
