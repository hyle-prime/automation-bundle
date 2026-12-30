import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { verifyPinReceipt } from './noiPinReceipt.mjs';

// Electron's normal fs treats .asar as a virtual directory. Verify the raw
// signed archive bytes through Electron's original filesystem implementation.
const rawFs = process.versions.electron ? createRequire(import.meta.url)('original-fs') : nodeFs;
const { createReadStream } = rawFs;
const { lstat, readFile, realpath } = rawFs.promises;

const run = promisify(execFile);
const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const companionApp = 'C:\\Users\\HuyHaySuy\\Noi-Desktop-Verified-02\\gologin-ui-automation.exe';
const equalPath = (a,b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
let verifiedMetadata;
async function hash(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
async function plain(file,allowSystemHardlinks = false) {
  const info = await lstat(file);
  return info.isFile() && !info.isSymbolicLink() && (allowSystemHardlinks || info.nlink === 1) && equalPath(await realpath(file),file);
}

// This is installation preflight only. The signed companion still performs its
// own complete release/ACL checks and native authentication without our help.
export async function verifyCompanionInstallation(trust) {
  try {
    const receipt = join(dirname(trust.fixedPaths.helperPath),'noi-native-pins.json');
    const metadata = JSON.stringify(await Promise.all([ps,receipt,...Object.values(trust.fixedPaths)].map(async file => {
      if (!await plain(file,file === ps)) throw new Error('Non-regular installation file');
      const row = await lstat(file);
      return [file,row.size,row.mtimeMs,row.ctimeMs];
    })));
    if (metadata === verifiedMetadata) return true;
    if (process.platform !== 'win32' || !await plain(ps,true) || await hash(ps) !== trust.systemPowerShellSha256) return false;
    if (!await plain(receipt) || (await lstat(receipt)).size > 16384) return false;
    const pins = verifyPinReceipt(await readFile(receipt),trust);
    for (const kind of ['app','asar','helper','browser']) {
      const file = trust.fixedPaths[kind+'Path'];
      if (!await plain(file) || await hash(file) !== pins[kind+'Sha256']) return false;
    }
    verifiedMetadata = metadata;
    return true;
  } catch { return false; }
}

export function classifyCompanion(value) {
  if (value === null) return 'absent';
  if (value?.address !== '127.0.0.1' || !equalPath(value.path,companionApp) ||
      !Number.isSafeInteger(value.pid) || value.pid <= 0 || !Array.isArray(value.children)) return 'conflict';
  const helper = join(dirname(companionApp),'resources','noi-native','NoiNativeHost.exe');
  const children = value.children.filter(c=>c?.parent===value.pid && Number.isSafeInteger(c.pid) && c.pid>0 && c.pid!==value.pid);
  const proof = children.filter(c=>equalPath(c.path,companionApp) && c.role==='proof');
  const broker = children.filter(c=>equalPath(c.path,helper) && c.role==='broker');
  if(proof.length>1 || broker.length>1)return 'conflict';
  if(!proof.length && !broker.length)return 'native-missing';
  if(!proof.length)return 'proof-missing';
  if(!broker.length)return 'broker-missing';
  return proof[0].pid!==broker[0].pid ? 'ready':'conflict';
}

export async function inspectCompanionListener() {
  try {
    const script = String.raw`
$ErrorActionPreference='Stop'
$c=@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq 18479)
if(!$c.Count){'null';exit}
if($c.Count -ne 1){'{}';exit}
$l=@(Get-NetTCPConnection -LocalPort 18479 -State Listen -ErrorAction Stop)
if($l.Count -ne 1){'{}';exit}
$p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$l[0].OwningProcess)
$children=@(Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$p.ProcessId) | ForEach-Object {
 if($_.CreationDate -ge $p.CreationDate){
  $role=if($_.CommandLine -match '^\s*(?:"[^"]+"|\S+)\s+--noi-proof-service-v1\s*$'){'proof'}elseif($_.CommandLine -match '^\s*(?:"[^"]+"|\S+)\s+--broker\s*$'){'broker'}else{'other'}
  if($role -ne 'other'){@{parent=$_.ParentProcessId;pid=$_.ProcessId;path=$_.ExecutablePath;role=$role}}
 }
})
@{address=$l[0].LocalAddress;path=$p.ExecutablePath;pid=$p.ProcessId;children=$children}|ConvertTo-Json -Depth 4 -Compress`;
    const env={...process.env};delete env.PSModulePath;
    const {stdout}=await run(ps,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
      {windowsHide:true,timeout:10000,maxBuffer:4096,env});
    return classifyCompanion(JSON.parse(stdout.trim()));
  } catch { throw new Error('NOI_LISTENER_INSPECTION_FAILED'); }
}

export async function launchCompanion(launcher, recover = false, signal) {
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  if (!await plain(node) || !await plain(launcher)) throw new Error('NOI_COMPANION_LAUNCH_UNAVAILABLE');
  signal?.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^NODE_(OPTIONS|PATH)$/i.test(name)));
  return new Promise((resolve,reject) => {
    const child = spawn(node,recover ? [launcher,'--recover'] : [launcher],{cwd:dirname(launcher),windowsHide:true,detached:true,stdio:'ignore',env});
    child.once('spawn',()=>{
      // Trust only the exit of our own launcher. The status JSON is shared,
      // can be stale and must never be used to authorize another launch.
      const exit = new Promise(done => {
        const timer = setTimeout(() => finish('unconfirmed'), 45_000);
        timer.unref();
        function finish(result) {
          clearTimeout(timer);
          child.off('exit', onExit);
          done(result);
        }
        function onExit(code, killedBy) {
          if (killedBy === null && code === 72) return finish('failed-absent');
          if (killedBy === null && recover && code === 73) return finish('deferred');
          finish('unconfirmed');
        }
        child.once('exit', onExit);
        child.once('error', () => finish('unconfirmed'));
      });
      child.unref();
      resolve({exit});
    });
    child.once('error',reject);
  });
}
