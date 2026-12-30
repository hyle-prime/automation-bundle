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

export async function inspectCompanionListener() {
  try {
    const script = "$ErrorActionPreference='Stop'; $c=@(Get-NetTCPConnection -LocalPort 18479 -State Listen -ErrorAction SilentlyContinue); if($c.Count -eq 0){'null';exit}; if($c.Count -ne 1){'{}';exit}; $p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$c[0].OwningProcess); @{address=$c[0].LocalAddress;path=$p.ExecutablePath;pid=$p.ProcessId} | ConvertTo-Json -Compress";
    const { stdout } = await run(ps,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
      {windowsHide:true,timeout:10000,maxBuffer:4096});
    const value = JSON.parse(stdout.trim());
    if (value === null) return 'absent';
    return value.address === '127.0.0.1' && equalPath(value.path,companionApp) && Number.isSafeInteger(value.pid)
      ? 'ready' : 'conflict';
  } catch { throw new Error('NOI_LISTENER_INSPECTION_FAILED'); }
}

export async function launchCompanion(launcher) {
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  if (!await plain(node) || !await plain(launcher)) throw new Error('NOI_COMPANION_LAUNCH_UNAVAILABLE');
  await new Promise((resolve,reject) => {
    const child = spawn(node,[launcher],{cwd:dirname(launcher),windowsHide:true,detached:true,stdio:'ignore'});
    child.once('error',reject);
    child.once('spawn',()=>{child.unref();resolve();});
  });
}
