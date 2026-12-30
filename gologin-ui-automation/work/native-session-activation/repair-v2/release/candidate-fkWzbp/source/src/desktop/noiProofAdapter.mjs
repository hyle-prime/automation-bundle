// Windows-only transport for the one packaged desktop and its private signer.
// This code is not reachable from the renderer, extension or network.
import { app, safeStorage } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import { win32 as path } from 'node:path';
import { PACKAGED_RELEASE_TRUST as trust } from './noiCompiledReleaseTrust.js';
import { prepareNoiSignerRelease } from './noiReleaseGate.mjs';
import { openProofClient, attachNoiProofService } from './proof-only.mjs';
import { openSignerDescriptors } from './noiProofDescriptors.mjs';

const ROLE = '--noi-proof-service-v1';
const id = 'oelcilnmihgpeihnmngcabdaolmcfdpj';
// This exact directory must also pass the pinned C# metadata gate. No caller-
// controlled paths, Local State copy, identity generation or fallback session.
const retainedSession = 'C:\\Users\\HuyHaySuy\\Noi-Release-Staging-67aca65c\\release-tools\\provision-final\\ProvisionPack-USckYH\\packages\\gologin-ui-automation-win32-x64\\provision-runtime\\session';
const equalPath = (a,b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff;
function requireValid(value) { if (!value) throw new Error('PRIVATE_CHANNEL_UNAVAILABLE'); }
function packagedHere() {
  requireValid(process.platform === 'win32' && process.type === 'browser' &&
    app.isPackaged && trust?.extensionId === id &&
    equalPath(process.execPath, trust.fixedPaths.appPath) &&
    equalPath(process.resourcesPath, path.join(path.dirname(process.execPath),'resources')) &&
    equalPath(trust.fixedPaths.asarPath, path.join(process.resourcesPath,'app.asar')));
}
function checkMetadata(release) {
  requireValid(release && Object.isFrozen(release) &&
    release.systemRoot === 'C:\\Windows' &&
    equalPath(release.helperPath,trust.fixedPaths.helperPath) &&
    equalPath(release.helperPath,path.join(process.resourcesPath,'noi-native','NoiNativeHost.exe')) &&
    release.installationSpki === trust.installationSpki);
}
export function isPrivateNoiInvocation() {
  // Even a malformed attempt must never fall through to desktop startup.
  return process.argv.slice(1).some(x => typeof x === 'string' && x.toLowerCase().startsWith('--noi-proof-service'));
}

// Caller is the desktop after signed receipt + protected physical checks. The
// only process we launch is this exact, already verified, integrity-fused app.
export function openVerifiedProofClient({release, admitNative, releasePending, onClose}) {
  packagedHere();checkMetadata(release);
  requireValid(!isPrivateNoiInvocation() && app.isReady() && app.hasSingleInstanceLock());
  const root = release.systemRoot;
  // Do not inherit Electron/Node environment switches, CLI flags or credentials.
  const home=app.getPath('home'), temp=app.getPath('temp');
  const env={SystemRoot:root, windir:root, USERPROFILE:home,
    APPDATA:app.getPath('appData'), LOCALAPPDATA:path.join(home,'AppData','Local'), TEMP:temp, TMP:temp};
  const child=spawn(process.execPath, [ROLE], {
    cwd:path.dirname(process.execPath), shell:false, windowsHide:true, env,
    stdio:['pipe','pipe','ignore','pipe','pipe']
  });
  const pid=child.pid, input=child.stdio[4], output=child.stdio[3];
  let closed=false, protocol;
  const alive=()=>!closed && validPid(pid) && child.pid === pid &&
    child.exitCode === null && child.signalCode === null && !child.killed &&
    input?.readable === true && output?.writable === true && !input.destroyed && !output.destroyed;
  const close=()=>{
    if(closed)return;
    closed=true;
    try { protocol?.close(); } finally {
      for(const stream of [input,output,child.stdin,child.stdout]) stream?.destroy();
      // Closing our private pipe releases pending Windows reads. Kill only our
      // still-live owned handle if the child has not observed EOF promptly.
      if(validPid(pid) && child.exitCode===null && child.signalCode===null && !child.killed) {
        const timer=setTimeout(()=>{
          if(child.pid===pid && child.exitCode===null && child.signalCode===null && !child.killed) {
            try{child.kill();}catch{}
          }
        },1500);
        timer.unref();child.once('exit',()=>clearTimeout(timer));
      }
      onClose();
    }
  };
  child.once('error',close);child.once('exit',close);child.once('close',close);
  child.stdin?.on('error',close);child.stdout?.on('error',close);child.stdout?.resume();
  try {
    requireValid(alive() && input!==output && child.spawnfile===process.execPath);
    // Direct CreateProcess with no token switch, elevation, shell, detachment,
    // or addressable endpoint. A signed proof is still required per admission.
    const lease=Object.freeze({role:'signer',pid,directRelativePid:pid,directSpawnHandle:true,
      privateInheritedStdio:true,sameWindowsUser:true,sameInteractiveSession:true,
      pinnedApp:true,pinnedAsar:true,verifiedReceipt:true,live:alive,close});
    protocol=openProofClient({channel:{input,output},lease,expectedSpki:release.installationSpki,
      admitNative,releasePending});
    if(closed)protocol.close();
    return protocol;
  } catch {close();throw new Error('PRIVATE_CHANNEL_UNAVAILABLE');}
}

// Invoked by the ESM entry point with top-level await, only for the child.
// DO await the pre-ready checks before setting sessionData; NEVER await
// app.whenReady() at top level: Electron waits for ESM evaluation first.
export async function startPrivateNoiService() {
  let stopping=false,service;
  const stop=(code=0)=>{
    if(stopping)return;
    stopping=true;
    try{service?.close();}finally{app.exit(code);}
  };
  try {
    packagedHere();
    requireValid(!app.isReady() && process.argv.length===2 && process.argv[1]===ROLE &&
      equalPath(process.argv[0],process.execPath) && !app.hasSingleInstanceLock());
    const pid=process.ppid;
    requireValid(validPid(pid) && pid!==process.pid);
    app.commandLine.appendSwitch('disable-background-networking');
    app.on('browser-window-created',()=>stop(48));
    const release=await prepareNoiSignerRelease({trust,resourcesPath:process.resourcesPath,
      packaged:app.isPackaged,expectedExtensionId:id});
    checkMetadata(release);
    requireValid(typeof release.readVerifiedCipher==='function' && !app.isReady() && !stopping);
    // Child forwards the PAYLOAD handles unchanged. The signed verifier checks
    // both kernel peer PIDs, the live lineage, SID, session, image and archive
    // pins, plus the fixed retained session path. It reads/writes no frames.
    const checked=spawnSync(release.helperPath,['--verify-signer-parent'], {
      cwd:path.dirname(release.helperPath),shell:false,windowsHide:true,
      env:{SystemRoot:release.systemRoot,windir:release.systemRoot},
      stdio:[3,4,'ignore'],timeout:12000
    });
    requireValid(checked.status===0 && !checked.error && !checked.signal &&
      process.ppid===pid && !app.isReady() && !stopping);
    const normal=app.getPath('userData');
    app.setPath('sessionData',retainedSession);
    requireValid(equalPath(app.getPath('sessionData'),retainedSession) &&
      equalPath(app.getPath('userData'),normal));
    const channel=openSignerDescriptors();
    const alive=()=>!stopping && process.ppid===pid && !channel.input.destroyed &&
      !channel.output.destroyed && channel.input.readable && channel.output.writable;
    const lease=Object.freeze({role:'desktop',pid,directRelativePid:pid,
      stdinServerPid:pid,stdoutServerPid:pid,protectedSession:true,
      sameWindowsUser:true,sameInteractiveSession:true,pinnedApp:true,pinnedAsar:true,
      verifiedReceipt:true,live:alive,close:()=>{channel.input.destroy();channel.output.destroy();}});
    void app.whenReady().then(()=>{
      requireValid(alive() && !app.hasSingleInstanceLock() && equalPath(app.getPath('userData'),normal) &&
        equalPath(app.getPath('sessionData'),retainedSession));
      service=attachNoiProofService({channel,lease,expectedSpki:release.installationSpki,
        safeStorage,readVerifiedCipher:release.readVerifiedCipher,exit:()=>stop()});
    }).catch(()=>stop(49));
  }catch{stop(47);}
}
