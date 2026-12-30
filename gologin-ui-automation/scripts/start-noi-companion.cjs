'use strict';
// Starts the existing pinned release; never modifies its executable, ASAR or keys.
const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const fs=require('node:fs'),path=require('node:path');
const run=promisify(execFile);
const app='C:\\Users\\HuyHaySuy\\Noi-Desktop-Verified-02\\gologin-ui-automation.exe';
const statusFile=path.join(__dirname,'noi-companion-startup-status.json');
const ps='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
function status(state,extra={}){fs.writeFileSync(statusFile,JSON.stringify({at:new Date().toISOString(),state,...extra},null,2));}
async function main(){

 const recover=process.argv[2]==='--recover';
 const {inspectCompanionListener,verifyCompanionInstallation}=await import('../src/desktop/noiCompanionRuntime.mjs');
 const trustFile=path.join(__dirname,'../src/desktop/noiCompiledReleaseTrust.ts');
 const source=fs.readFileSync(trustFile,'utf8');
 const trust=JSON.parse(source.slice(source.indexOf('{'),source.lastIndexOf('}')+1));
 if(trust.fixedPaths.appPath!==app || !await verifyCompanionInstallation(trust))throw Error('INVALID_INSTALLATION');
 const observation=await inspectCompanionListener();
 if(observation!=='absent' && (!recover || !observation.endsWith('-missing'))){status('ALREADY_RUNNING');return;}
 const cmd=String.raw`
$ErrorActionPreference='Stop'
$app='C:\Users\HuyHaySuy\Noi-Desktop-Verified-02\gologin-ui-automation.exe'
$all=@(Get-CimInstance Win32_Process -Filter "Name='gologin-ui-automation.exe' OR Name='chrome.exe' OR Name='NoiNativeHost.exe'")
$roots=@($all | Where-Object { $_.ExecutablePath -eq $app -and $_.CommandLine -notmatch '--type=|--noi-proof-service' })
if(!$roots.Count){'EMPTY';exit}
if($roots.Count -ne 1 -or $env:NOI_RECOVERY_MODE -ne '1'){'BUSY';exit}
$r=$roots[0]
if($r.CommandLine -notmatch '(?:^|\s)"?--user-data-dir=C:\\Users\\HuyHaySuy\\AppData\\Roaming\\gologin-ui-automation-noi-service"?(?:\s|$)' -or $r.CreationDate -gt (Get-Date).AddSeconds(-20)){'BUSY';exit}
if(@($all | Where-Object {($_.Name -eq 'chrome.exe' -and (!$_.ExecutablePath -or $_.ExecutablePath -match 'orbita-browser')) -or $_.Name -eq 'NoiNativeHost.exe'}).Count){'BUSY';exit}
$l=@(Get-NetTCPConnection -LocalPort 18479 -State Listen)
if($l.Count -ne 1 -or $l[0].OwningProcess -ne $r.ProcessId -or $l[0].LocalAddress -ne '127.0.0.1'){'BUSY';exit}
$p=Get-Process -Id $r.ProcessId
$null=$p.Handle
if($p.Path -ne $app -or [Math]::Abs(($p.StartTime-$r.CreationDate).TotalMilliseconds) -gt 2){'BUSY';exit}
if(@(Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$r.ProcessId) | Where-Object {$_.CommandLine -match '--broker|--noi-proof-service'}).Count -gt 1){'BUSY';exit}
if($p.MainWindowHandle -ne 0){
 if(!$p.CloseMainWindow() -or !$p.WaitForExit(5000)){'UNCONFIRMED';exit}
}else{
 if(@(Get-Process -Name NoiNativeHost -ErrorAction SilentlyContinue).Count -or @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object {!$_.ExecutablePath -or $_.ExecutablePath -match 'orbita-browser'}).Count){'BUSY';exit}
 $p.Kill()
 if(!$p.WaitForExit(5000)){'UNCONFIRMED';exit}
}
'EMPTY'`;
 const env={...process.env,NOI_RECOVERY_MODE:recover?'1':'0'};delete env.PSModulePath;
 const {stdout}=await run(ps,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(cmd,'utf16le').toString('base64')],{env,windowsHide:true,timeout:15000});
 if(stdout.trim()!=='EMPTY'){
  status('RECOVERY_DEFERRED');
  // 73 means the recovery guard declined before any close/kill/spawn.
  if(recover && stdout.trim()==='BUSY') process.exitCode=73;
  return;
 }
 async function failedLaunch(){
  // A child exit alone is insufficient. A disconnected or starting root,
  // an unidentifiable process or a bound port must still prevent a retry.
  const inventory=String.raw`
$ErrorActionPreference='Stop'
$all=@(Get-CimInstance Win32_Process -Filter "Name='gologin-ui-automation.exe' OR Name='NoiNativeHost.exe'" -Property Name,ExecutablePath)
if(@($all | Where-Object {!$_.ExecutablePath -or $_.Name -eq 'NoiNativeHost.exe' -or $_.ExecutablePath -eq 'C:\Users\HuyHaySuy\Noi-Desktop-Verified-02\gologin-ui-automation.exe'}).Count){'BUSY';exit}
if(@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq 18479).Count){'BUSY';exit}
'EMPTY'`;
  const result=await run(ps,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(inventory,'utf16le').toString('base64')],{env,windowsHide:true,timeout:10000,maxBuffer:4096});
  status('STARTUP_FAILED');
  process.exitCode=result.stdout.trim()==='EMPTY'?72:1;
 }
 const companionData=String.raw`C:\Users\HuyHaySuy\AppData\Roaming\gologin-ui-automation-noi-service`;
 fs.mkdirSync(companionData,{recursive:true});
 const companionSettings=path.join(companionData,'settings.json');
 // This separate app is kept on Config and must never arrange profile windows.
 if(!fs.existsSync(companionSettings)) fs.writeFileSync(companionSettings,JSON.stringify({version:4,settings:{autoArrangeEnabled:false,dryRun:true}}),{flag:'wx'});
 const saved=JSON.parse(fs.readFileSync(companionSettings,'utf8'));
 const values=saved.version?saved.settings:saved;
 if(!values || typeof values!=='object' || Array.isArray(values)) throw Error('COMPANION_SETTINGS_INVALID');
 if(values.autoArrangeEnabled!==false || values.dryRun!==true) {
   values.autoArrangeEnabled=false;values.dryRun=true;
   fs.writeFileSync(companionSettings,JSON.stringify(saved));
 }

 const clean=Object.fromEntries(['SystemRoot','windir','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','COMPUTERNAME','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
 const child=spawn(app,['--user-data-dir='+companionData],{cwd:path.resolve(__dirname,'..'),env:clean,windowsHide:true,detached:true,stdio:'ignore'});
 try {
  await new Promise((resolve,reject)=>{child.once('error',reject);child.once('spawn',resolve)});
 } catch(error) {
  if(child.pid!==undefined)throw error;
  return failedLaunch();
 }
 child.unref();
 status('STARTING',{pid:child.pid});
 for(let i=0;i<18;i++){
  await new Promise(resolve=>setTimeout(resolve,1200));
  if(child.exitCode!==null)return failedLaunch();
  const state=await inspectCompanionListener();
  if(state==='ready'){status('BACKGROUND_READY',{pid:child.pid});return;}
  if(state==='conflict')break;
 }
 if(child.exitCode!==null)return failedLaunch();
 status('NATIVE_UNAVAILABLE',{pid:child.pid});
}
main().catch(()=>{status('STARTUP_FAILED');process.exitCode=1});
