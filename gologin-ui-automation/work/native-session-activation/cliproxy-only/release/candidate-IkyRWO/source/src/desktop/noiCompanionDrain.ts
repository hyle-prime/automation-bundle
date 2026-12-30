import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { promisify } from "node:util";
import { confirmNativeRelease } from "../core/autoCreateNoiProductionBridge.js";
import type { AutoCreatePersistedSlot } from "../core/autoCreateTypes.js";
import type { NativeReleaseTrust } from "./noiReleaseGate.mjs";
import { verifyCompanionInstallation } from "./noiCompanionRuntime.mjs";

const run = promisify(execFile);
const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const validRelease = /^[a-zA-Z0-9_-]{1,100}$/;
const pipeName = (release: string) => "noi-drain-v1-" + release;
type Observer = { isIdle(): boolean; isNativePidDrained(pid: number | null): boolean; sweepSessions?(): Promise<void> };

// Exactly one bounded request. No credentials, account data or control verbs.
export function serveDrain(socket: Socket, release: string, observer: Observer) {
  let input = "";
  const timer = setTimeout(() => socket.destroy(), 2000);
  socket.once("close", () => clearTimeout(timer));
  socket.on("error", () => socket.destroy());
  socket.on("data", async function read(bytes: Buffer) {
    input += bytes.toString("latin1");
    if (input.length > 1450) return void socket.destroy();
    if (!input.includes("\n")) return;
    socket.off("data", read);
    const match = /^([0-9a-f]{32}) ((?:0|[1-9]\d{0,9})(?:,(?:0|[1-9]\d{0,9})){0,127})\n$/.exec(input);
    if (!match || match[2].split(",").some(x => Number(x) > 0xffffffff)) return void socket.destroy();
    try {
      // Trigger only the existing OS-backed watcher. A client supplies no
      // revocation authority; exact browser/session identity remains required.
      await observer.sweepSessions?.();
      if (socket.destroyed) return;
      const idle = observer.isIdle() === true;
      const drained = match[2].split(",").map(x =>
        idle && observer.isNativePidDrained(Number(x) || null) === true ? "1" : "0").join("");
      socket.end(input.trim() + " " + release + " " + drained + "\n");
    } catch { socket.destroy(); }
  });
}

export function startCompanionDrain(release: string, observer: Observer) {
  if (process.platform !== "win32" || !validRelease.test(release)) return () => {};
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    serveDrain(socket, release, observer);
  });
  server.maxConnections = 16;
  server.on("error", () => { console.warn("NOI_DRAIN_PIPE_UNAVAILABLE"); });
  server.listen("\\\\.\\pipe\\" + pipeName(release));
  server.unref();
  return () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
}

// Query the kernel for both endpoints. Keep the process handle and the actual
// pipe open through the reply so PID reuse cannot transfer a positive result.
const probe = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DrainIdentity {
  [DllImport("kernel32.dll")] public static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
  [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr table, ref int length, bool order, int family, int type, uint reserved);
  public static bool Listener(uint pid) {
    int size=0;
    if(GetExtendedTcpTable(IntPtr.Zero,ref size,false,2,3,0)!=122 || size<4 || size>16777216) return false;
    IntPtr p=Marshal.AllocHGlobal(size);
    try {
      if(GetExtendedTcpTable(p,ref size,false,2,3,0)!=0) return false;
      int n=Marshal.ReadInt32(p), count=0;
      if(n<0 || n>(size-4)/24) return false;
      for(int i=0;i<n;i++) {
        int at=4+i*24;
        if(Marshal.ReadByte(p,at+8)*256+Marshal.ReadByte(p,at+9)!=18479) continue;
        if(Marshal.ReadInt32(p,at+4)!=0x0100007f || Marshal.ReadInt32(p,at+20)!=pid) return false;
        count++;
      }
      return count==1;
    } finally { Marshal.FreeHGlobal(p); }
  }
}
"@
$pipe=[IO.Pipes.NamedPipeClientStream]::new('.',$env:NOI_DRAIN_NAME,[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification)
try {
  $pipe.Connect(400)
  [uint32]$owner=0
  if(![DrainIdentity]::GetNamedPipeServerProcessId($pipe.SafePipeHandle,[ref]$owner) -or !$owner){exit 1}
  $proc=[Diagnostics.Process]::GetProcessById($owner)
  $null=$proc.Handle
  if($proc.MainModule.FileName -ne $env:NOI_DRAIN_APP -or ![DrainIdentity]::Listener($owner)){exit 1}
  $bytes=[Text.Encoding]::ASCII.GetBytes($env:NOI_DRAIN_REQUEST+[char]10)
  $pipe.Write($bytes,0,$bytes.Length)
  $reply=''
  while($reply.Length -lt 1700){
    $b=$pipe.ReadByte()
    if($b -eq 10){break}
    if($b -lt 32 -or $b -gt 126){exit 1}
    $reply+=[char]$b
  }
  if($b -ne 10 -or ![DrainIdentity]::Listener($owner) -or $proc.HasExited){exit 1}
  [Console]::Write($reply)
} finally {$pipe.Dispose()}
`;
export async function queryDrain(trust: NativeReleaseTrust, request: string, signal: AbortSignal) {
  const {stdout} = await run(powershell, ["-NoProfile","-NonInteractive","-NoLogo","-EncodedCommand",
    Buffer.from(probe,"utf16le").toString("base64")], {
    signal, timeout: 3000, maxBuffer: 4096, windowsHide: true,
    env: { ...process.env, NOI_DRAIN_NAME: pipeName(trust.releaseId), NOI_DRAIN_APP: trust.fixedPaths.appPath,
      NOI_DRAIN_REQUEST: request }
  });
  return stdout;
}

// Only coalesce checks submitted in the same turn. Never cache an observation.
type Pending = { pid: number | null; signal: AbortSignal; resolve: (result: boolean) => void };
export function createDrainCheck(trust: NativeReleaseTrust, verify = verifyCompanionInstallation, query = queryDrain) {
  let pending: Pending[] = [];
  async function flush(batch: Pending[]) {
    if (pending === batch) pending = [];
    const stop = new AbortController();
    const expired = () => { if (batch.every(item => item.signal.aborted)) stop.abort(); };
    let bits = "";
    try {
      for (const item of batch) item.signal.addEventListener("abort", expired);
      expired();
      if (stop.signal.aborted || !await verify(trust) || stop.signal.aborted) return;
      const request = randomBytes(16).toString("hex") + " " + batch.map(x => x.pid ?? 0).join(",");
      const prefix = request + " " + trust.releaseId + " ";
      const reply = await query(trust, request, stop.signal);
      const result = reply.slice(prefix.length);
      if (reply.startsWith(prefix) && result.length === batch.length && /^[01]+$/.test(result)) bits = result;
    } catch { /* No reply is evidence of neither release nor failure. */ }
    finally {
      batch.forEach((item, i) => {
        item.signal.removeEventListener("abort", expired);
        item.resolve(!item.signal.aborted && bits[i] === "1");
      });
    }
  }
  return async (slot: AutoCreatePersistedSlot, signal: AbortSignal): Promise<boolean> => {
    const start = performance.now();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
    let pid: number | null = null;
    if (!validRelease.test(trust.releaseId) || !confirmNativeRelease(slot, deadline, {
      isIdle: () => true, isNativePidDrained(value) { pid = value; return true; }
    })) return false;
    const requested = pid;
    const drained = await new Promise<boolean>(resolve => {
      if (pending.length >= 128) pending = [];
      if (!pending.length) {
        const batch = pending;
        queueMicrotask(() => void flush(batch));
      }
      const cancel = () => resolve(false);
      deadline.addEventListener("abort", cancel, {once:true});
      pending.push({pid: requested, signal: deadline, resolve: value => {
        deadline.removeEventListener("abort", cancel);
        resolve(value);
      }});
    });
    return drained && performance.now() - start < 3500 && confirmNativeRelease(slot, deadline, {
      isIdle: () => true, isNativePidDrained: value => value === requested
    });
  };
}
