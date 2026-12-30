// Isolated trial only. This is a point-in-time observation, not an authority
// to dispatch credentials or bind Login Helper to Nối.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { win32 } from "node:path";
import { verifiedUserDataDirectories } from "../core/autoCreateProcessOwnership.js";

const execFileAsync=promisify(execFile);
type ProcessRow={pid:number;parent:number;created:string;image:string;command:string};
export type NativePeer={pid:number;created:string};
export type Observation={state:"OBSERVED";peer:NativePeer;root:NativePeer}|{state:"UNCONFIRMED"};
const invalid:Observation={state:"UNCONFIRMED"};
const canonical=(s:string)=>win32.normalize(win32.resolve(s)).replace(/[\\/]+$/,"").toLowerCase();
const rowValid=(r:ProcessRow)=>Number.isSafeInteger(r?.pid)&&r.pid>0&&Number.isSafeInteger(r.parent)&&r.parent>=0&&
  typeof r.created==="string"&&/^[1-9][0-9]{0,18}$/.test(r.created)&&typeof r.image==="string"&&!!r.image&&typeof r.command==="string"&&!!r.command;

// Arrays are two independent, bounded Windows inventory reads. Ancestor
// creation time must precede the child's to reject stale/recycled parent PIDs.
export function comparePeerObservations(peer:NativePeer, profileDir:string, image:string, before:ProcessRow[], after:ProcessRow[]):Observation {
  if(!Number.isSafeInteger(peer?.pid)||peer.pid<1||!/^[1-9][0-9]{0,18}$/.test(peer.created)||
     !win32.isAbsolute(profileDir)||!win32.isAbsolute(image)||!Array.isArray(before)||!Array.isArray(after)||
     before.length<1||before.length>16||before.length!==after.length)return invalid;
  const seen=new Set<number>();
  for(let i=0;i<before.length;i++){
    const a=before[i],b=after[i];
    if(!rowValid(a)||!rowValid(b)||seen.has(a.pid)||a.pid!==b.pid||a.parent!==b.parent||a.created!==b.created||
       canonical(a.image)!==canonical(image)||canonical(b.image)!==canonical(image)||a.command!==b.command)return invalid;
    if(i===0&&(a.pid!==peer.pid||a.created!==peer.created))return invalid;
    if(i>0&&(before[i-1].parent!==a.pid||BigInt(a.created)>BigInt(before[i-1].created)))return invalid;
    seen.add(a.pid);
  }
  const root=before[before.length-1];
  // Browser main process has no Chromium --type. An ambiguous/multiple data
  // directory is rejected, even when one value matches.
  if(/(?:^|\s)(?:"--type(?:=|\s)|--type(?:=|\s))/i.test(root.command))return invalid;
  const dirs=verifiedUserDataDirectories(root.command);
  if(dirs.length!==1||!win32.isAbsolute(dirs[0])||canonical(dirs[0])!==canonical(profileDir))return invalid;
  return {state:"OBSERVED",peer:{...peer},root:{pid:root.pid,created:root.created}};
}

// Only accepts data passed directly by trusted native gateway callback; it
// must never receive peer/paths/profile IDs from an extension/page request.
// Input root/profileId/image must come from Operator's verified registry.
export async function inspectWindowsNativePeer(peer:NativePeer, profileDir:string, image:string, signal:AbortSignal):Promise<Observation>{
  const results=await inspectWindowsNativePeerCandidates(peer,[profileDir],image,signal);
  return results.length===1?results[0].observation:invalid;
}

// One pair of OS snapshots is shared by all candidates. This is a provisional
// observation only; caller must keep native scopes and effect fence live.
export async function inspectWindowsNativePeerCandidates(peer:NativePeer,profileDirs:string[],image:string,signal:AbortSignal):Promise<Array<{profileDir:string;observation:Extract<Observation,{state:'OBSERVED'}>}>>{
  if(process.platform!=="win32"||signal.aborted||!Number.isSafeInteger(peer?.pid)||peer.pid<1||peer.pid>2147483647||
     typeof peer.created!=="string"||!/^[1-9][0-9]{0,18}$/.test(peer.created)||!Array.isArray(profileDirs)||profileDirs.length>9||profileDirs.some(x=>typeof x!=='string'||!win32.isAbsolute(x))||!win32.isAbsolute(image))return [];
  // PID is validated integer; command line contents are never interpolated in
  // shell source and are not logged. Errors are intentionally indistinguishable.
  const script=`$ErrorActionPreference='Stop'\nfunction ReadChain([int]$p) {\n $items=@();$seen=@{}\n for($i=0;$i -lt 16;$i++){\n if($p -le 0 -or $seen.ContainsKey($p)){throw 'lineage'};$seen[$p]=$true\n $c=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p) -ErrorAction Stop\n if(-not $c -or -not $c.CommandLine -or -not $c.ExecutablePath){throw 'missing'}\n $proc=[Diagnostics.Process]::GetProcessById($p); try {$created=$proc.StartTime.ToUniversalTime().ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)} finally {$proc.Dispose()}\n $items+=@{pid=[int]$c.ProcessId;parent=[int]$c.ParentProcessId;created=$created;image=[string]$c.ExecutablePath;command=[string]$c.CommandLine}\n if($c.CommandLine -notmatch '(?i)(?:^|\\s)(?:"--type(?:=|\\s)|--type(?:=|\\s))'){return $items};$p=[int]$c.ParentProcessId\n };throw 'depth'\n}\n$a=@(ReadChain ${peer.pid});$b=@(ReadChain ${peer.pid});@{before=$a;after=$b}|ConvertTo-Json -Depth 5 -Compress`;
  try {
    const encoded=Buffer.from(script,"utf16le").toString("base64");
    const shell=win32.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
    const {stdout}=await execFileAsync(shell,["-NoProfile","-NonInteractive","-EncodedCommand",encoded],{windowsHide:true,timeout:10000,maxBuffer:256*1024,signal});
    if(signal.aborted)return [];
    const data=JSON.parse(stdout) as {before:ProcessRow[];after:ProcessRow[]};
    const results=profileDirs.flatMap(profileDir=>{const observation=comparePeerObservations(peer,profileDir,image,data.before,data.after);return observation.state==='OBSERVED'?[{profileDir,observation}]:[];});
    return signal.aborted?[]:results;
  } catch {return [];}
}
