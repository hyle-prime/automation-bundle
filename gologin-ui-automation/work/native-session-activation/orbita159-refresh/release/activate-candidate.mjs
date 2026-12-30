import {verifyPrevious,verifyTransaction,snapshot,candidate as loadCandidate} from './guard.mjs';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

const repo='C:/Users/HuyHaySuy/Downloads/gologin-ui-automation';
const staging='C:/Users/HuyHaySuy/Noi-Release-Staging-67aca65c';
const installed='C:/Users/HuyHaySuy/Noi-Desktop-Verified-02';
assert(process.argv.length===3&&['--prepare','--install','--resume-preparation'].includes(process.argv[2]));
const metadata=await loadCandidate();
const {source,report}=metadata;
const work=path.join(repo,'work/native-session-activation/orbita159-refresh/release');
const marker=path.join(work,'ACTIVATION-TRANSACTION.json');
const ps='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const cleanEnvironment=Object.fromEntries(['SystemRoot','windir','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','COMPUTERNAME','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const sha=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const nativeRel='resources/noi-native';
const trustRel='src/desktop/noiCompiledReleaseTrust.ts';
const expectedOrigin='chrome-extension://'+report.trust.extensionId+'/';
const expectedManifest={name:'com.noi.orbita_session',description:'Noi private Windows profile-session bridge',path:report.trust.fixedPaths.helperPath,type:'stdio',allowed_origins:[expectedOrigin]};
function write(p,value){
  const tmp=p+'.'+process.pid+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{flag:'wx',flush:true});
  fs.renameSync(tmp,p);
}
function powershell(script){const p=spawnSync(ps,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from('$ProgressPreference="SilentlyContinue"; $ErrorActionPreference="Stop";\n'+script,'utf16le').toString('base64')],{env:cleanEnvironment,encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:4*1024*1024});if(p.status!==0||p.error){write(path.join(work,'ACTIVATION-CHECK-FAILURE.json'),{status:p.status,stdoutBytes:p.stdout?.length,stderrBytes:p.stderr?.length,error:p.error?.code});throw Error('ACTIVATION_SYSTEM_CHECK_FAILED');}return JSON.parse(p.stdout.trim());}
function inventory(root){const out={};function walk(dir,prefix=''){const s=fs.lstatSync(dir);assert(s.isDirectory()&&!s.isSymbolicLink());for(const e of fs.readdirSync(dir,{withFileTypes:true})){const p=path.join(dir,e.name),n=prefix+e.name;if(e.isDirectory())walk(p,n+'/');else{const s=fs.lstatSync(p);assert(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1);out[n]=sha(p);}}}walk(root);return out;}
function verifyMovedPath(p,root){const full=path.resolve(p),base=path.resolve(root);assert(full.startsWith(base+path.sep)&&full!==base);assert.equal(fs.realpathSync.native(path.dirname(full)).toLowerCase(),path.dirname(full).toLowerCase());}
function verifyArtifacts(){for(const artifact of Object.values(report.artifacts))assert.equal(sha(artifact.path),artifact.sha256);assert.equal(sha(path.join(installed,nativeRel,'noi-native-pins.json')),report.receiptSha256);assert.deepEqual(read(path.join(installed,nativeRel,'com.noi.orbita_session.json')),expectedManifest);}
assert.equal(process.platform,'win32');
assert.equal(sha(ps),report.trust.systemPowerShellSha256);
assert.equal(path.resolve(report.trust.fixedPaths.appPath),path.join(path.resolve(installed),'gologin-ui-automation.exe'));
assert.equal(sha(report.receiptPath),report.receiptSha256);
if(process.argv.includes('--prepare')){
  assert(!fs.existsSync(marker),'Transaction already exists');
  const before=inventory(path.join(repo,'src'));
  assert.deepEqual(before,read(report.sourceInventory),'Source changed since sealed build');
  assert.deepEqual(read(path.join(installed,nativeRel,'com.noi.orbita_session.json')),expectedManifest);
  const registry=powershell("$p=Get-ItemProperty -LiteralPath 'Registry::HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.noi.orbita_session'; @{manifest=$p.'(default)'}|ConvertTo-Json -Compress");
  assert.equal(registry.manifest.toLowerCase(),path.join(installed,nativeRel,'com.noi.orbita_session.json').replaceAll('/','\\').toLowerCase());
  const transaction=fs.mkdtempSync(path.join(staging,'activation-session-'));
  const replacement=path.join(transaction,'replacement');
  fs.cpSync(report.candidate,replacement,{recursive:true,errorOnExist:true,force:false});
  fs.copyFileSync(report.receiptPath,path.join(replacement,nativeRel,'noi-native-pins.json'));
  fs.copyFileSync(path.join(installed,nativeRel,'com.noi.orbita_session.json'),path.join(replacement,nativeRel,'com.noi.orbita_session.json'));
  const extension=path.join(installed,'extensions');
  let externalExtensions={};
  if(fs.existsSync(extension)){externalExtensions=inventory(extension);fs.cpSync(extension,path.join(replacement,'extensions'),{recursive:true,errorOnExist:true,force:false});assert.deepEqual(inventory(path.join(replacement,'extensions')),externalExtensions);}
  fs.copyFileSync(path.join(repo,trustRel),path.join(transaction,'previous-noiCompiledReleaseTrust.ts'));
  const state={v:1,status:'PREPARED',reportHash:metadata.reportHash,previousOutInventory:snapshot(path.join(repo,'out')),releaseId:report.releaseId,transaction,replacement,previousInstalled:path.join(transaction,'previous-installed'),previousOut:path.join(transaction,'previous-operator-out'),registry,externalExtensions,previousInstalledInventory:inventory(installed),replacementInventory:inventory(replacement),preparedAt:new Date().toISOString()};
  verifyTransaction(state,metadata);
  fs.writeFileSync(marker,JSON.stringify(state,null,2)+'\n',{flag:'wx',flush:true});console.log(JSON.stringify({ok:true,status:state.status,transaction,preservedExternalExtensionFiles:Object.keys(externalExtensions).length}));
}else if(process.argv.includes('--resume-preparation')){
  const state=read(marker);verifyTransaction(state,metadata);assert.equal(state.status,'ROLLED_BACK');
  verifyMovedPath(state.transaction,staging);
  const failed=path.join(state.transaction,'failed-installed');verifyMovedPath(failed,state.transaction);
  assert.deepEqual(inventory(installed),state.previousInstalledInventory);
  assert.deepEqual(inventory(failed),state.replacementInventory);
  assert(!fs.existsSync(state.replacement));assert(!fs.existsSync(state.previousInstalled));assert(!fs.existsSync(state.previousOut));
  state.previousAttempts=[...(state.previousAttempts??[]),{status:state.status,failure:state.failure,at:new Date().toISOString()}];
  fs.renameSync(failed,state.replacement);state.status='PREPARED';delete state.failure;write(marker,state);
  console.log(JSON.stringify({ok:true,status:state.status,previousAttempts:state.previousAttempts.length}));
}else if(process.argv.includes('--install')){
  const state=read(marker);verifyTransaction(state,metadata);assert.equal(state.status,'PREPARED');
  verifyMovedPath(state.transaction,staging);verifyMovedPath(state.replacement,state.transaction);verifyMovedPath(state.previousInstalled,state.transaction);verifyMovedPath(state.previousOut,state.transaction);
  assert.equal(path.resolve(installed),'C:\\Users\\HuyHaySuy\\Noi-Desktop-Verified-02');
  const checkOffline=()=>powershell("$paths=@('C:\\Users\\HuyHaySuy\\Noi-Desktop-Verified-02\\gologin-ui-automation.exe','C:\\Users\\HuyHaySuy\\Noi-Desktop-Verified-02\\resources\\noi-native\\NoiNativeHost.exe','C:\\Users\\HuyHaySuy\\Downloads\\gologin-ui-automation\\node_modules\\electron\\dist\\electron.exe'); @{remaining=@(Get-CimInstance Win32_Process -Property Name,ExecutablePath|Where-Object {$_.ExecutablePath -in $paths -or $_.Name -eq 'NoiNativeHost.exe' -or $_.Name -like '*orbita*' -or ($_.Name -eq 'chrome.exe' -and (!$_.ExecutablePath -or $_.ExecutablePath -match 'orbita-browser'))}).Count;listeners=@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()|Where-Object Port -eq 18479).Count}|ConvertTo-Json -Compress");
  const processes=checkOffline();assert.equal(processes.remaining,0,'Target app processes still running');assert.equal(processes.listeners,0,'Native listener still running');
  assert.deepEqual(inventory(path.join(repo,'src')),read(report.sourceInventory),'Source changed since sealed build');
  assert.deepEqual(inventory(state.replacement),state.replacementInventory);
  assert.deepEqual(inventory(installed),state.previousInstalledInventory);
  verifyMovedPath(path.join(repo,'out'),repo);verifyMovedPath(path.join(state.transaction,'failed-installed'),state.transaction);verifyMovedPath(path.join(state.transaction,'failed-operator-out'),state.transaction);
  assert.equal(fs.realpathSync.native(installed).toLowerCase(),path.resolve(installed).toLowerCase());
  assert.equal(fs.realpathSync.native(state.transaction).toLowerCase(),path.resolve(state.transaction).toLowerCase());
  assert(!fs.existsSync(state.previousInstalled)&&!fs.existsSync(state.previousOut));
  assert.deepEqual(snapshot(path.join(repo,'out')),state.previousOutInventory);
  assert.deepEqual(snapshot(state.replacement),{...report.packagedInventory,
    [nativeRel+'/noi-native-pins.json']:report.receiptSha256,
    [nativeRel+'/com.noi.orbita_session.json']:sha(path.join(installed,nativeRel,'com.noi.orbita_session.json')),
    ...Object.fromEntries(Object.entries(state.externalExtensions).map(([k,v])=>['extensions/'+k,v]))});
  assert.deepEqual(snapshot(path.join(installed,'extensions')),state.externalExtensions);
  const registryNow=powershell("$p=Get-ItemProperty -LiteralPath 'Registry::HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.noi.orbita_session'; @{manifest=$p.'(default)'}|ConvertTo-Json -Compress");
  assert.deepEqual(registryNow,state.registry);
  await verifyPrevious();
  assert.deepEqual(checkOffline(),{remaining:0,listeners:0});
  let movedOld=false,movedNew=false,movedOut=false,updatingTrust=false;
  try{
    fs.renameSync(installed,state.previousInstalled);movedOld=true;state.status='OLD_BACKED_UP';write(marker,state);
    fs.renameSync(state.replacement,installed);movedNew=true;state.status='FILES_INSTALLED';write(marker,state);
    verifyArtifacts();
    const audit=powershell(fs.readFileSync(path.join(staging,'review-noi-program-roots-v1.ps1'),'utf8'));
    const second=powershell(fs.readFileSync(path.join(staging,'review-noi-program-roots-v1.ps1'),'utf8').replace('orbita-browser-156','orbita-browser-159'));
    assert(second.localFixed&&second.checkedBrowserMutationProtected&&second.checkedProgramMutationProtected);
    assert(audit.localFixed&&audit.checkedBrowserMutationProtected&&audit.checkedProgramMutationProtected);
    const {verifyCompanionInstallation}=await import(pathToFileURL(path.join(repo,'src/desktop/noiCompanionRuntime.mjs')).href);
    assert.equal(await verifyCompanionInstallation(report.trust),true,'Installed receipt/artifacts verification failed');
    assert.deepEqual(snapshot(path.join(repo,'out')),state.previousOutInventory);
    assert.deepEqual(snapshot(path.join(repo,'src')),read(report.sourceInventory));
    fs.renameSync(path.join(repo,'out'),state.previousOut);movedOut=true;state.status='OUT_BACKED_UP';write(marker,state);
    updatingTrust=true;
    fs.copyFileSync(path.join(source,'noiCompiledReleaseTrust.ts'),path.join(repo,trustRel));
    fs.cpSync(path.join(source,'source/out'),path.join(repo,'out'),{recursive:true,errorOnExist:true,force:false});
    assert.deepEqual(inventory(path.join(repo,'out')),inventory(path.join(source,'source/out')));
    assert.equal(sha(path.join(repo,trustRel)),sha(path.join(source,'noiCompiledReleaseTrust.ts')));
    assert.deepEqual(snapshot(path.join(repo,'out')),report.operatorInventory);
    await loadCandidate(true);
    state.status='VERIFIED_INSTALLED';state.physicalAudit=audit;state.installedAt=new Date().toISOString();state.registryChanged=false;state.identityReprovisioned=false;state.privateKeyRead=false;write(marker,state);
    console.log(JSON.stringify({ok:true,status:state.status,releaseId:report.releaseId,appEntries:audit.appEntries,browserEntries:audit.browserEntries,backup:state.previousInstalled}));
  }catch(error){
    if(movedOut){if(fs.existsSync(path.join(repo,'out')))fs.renameSync(path.join(repo,'out'),path.join(state.transaction,'failed-operator-out'));fs.renameSync(state.previousOut,path.join(repo,'out'));}
    if(updatingTrust)fs.copyFileSync(path.join(state.transaction,'previous-noiCompiledReleaseTrust.ts'),path.join(repo,trustRel));
    if(movedNew)fs.renameSync(installed,path.join(state.transaction,'failed-installed'));
    if(movedOld)fs.renameSync(state.previousInstalled,installed);
    assert.deepEqual(snapshot(installed),state.previousInstalledInventory);assert.deepEqual(snapshot(path.join(repo,'out')),state.previousOutInventory);await verifyPrevious();
    state.status='ROLLED_BACK';state.failure=error.code??'ACTIVATION_FAILED';write(marker,state);throw error;
  }
}else throw Error('Use --prepare or --install');
