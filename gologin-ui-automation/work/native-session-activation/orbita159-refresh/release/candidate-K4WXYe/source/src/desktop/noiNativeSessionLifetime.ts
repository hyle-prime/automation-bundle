import { execFile } from "node:child_process";
import { win32 } from "node:path";
import type { Admission, NativeBrowserPeer, NativeClaim } from "./noiNativeGateway.js";

type AcceptedAdmission = Extract<Admission, { ok: true }>;
export type NativeProcessObservation =
  | { state: "present"; created: string; image: string }
  | { state: "absent" }
  | { state: "unknown" };
export type NativeProcessInspector = (pids: readonly number[], signal: AbortSignal) =>
  Promise<ReadonlyMap<number, NativeProcessObservation>>;

const MAX_PEERS = 32;
const validCreated = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,18}$/.test(value)) return false;
  return BigInt(value) <= 9223372036854775807n;
};
const validPid = (value: unknown): value is number => Number.isSafeInteger(value) &&
  (value as number) > 0 && (value as number) <= 2147483647;
function imageKey(value: string): string | undefined {
  if (!value || value.includes("\0")) return undefined;
  const path = value.replace(/^\\\\\?\\/, "");
  return win32.isAbsolute(path) && win32.normalize(path) === path ? win32.normalize(path).toLowerCase() : undefined;
}

/** Reads only PID, executable and Windows FILETIME. Never requests CommandLine.
 * One bounded PowerShell child serves the whole batch; failures are UNKNOWN,
 * and only PowerShell's specific missing-PID error is explicit absence. */
export function createNativeSessionProcessInspector(options: {
  platform?: string;
  run?: (script: string, signal: AbortSignal) => Promise<string>;
} = {}): NativeProcessInspector {
  const run = options.run ?? ((script: string, signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    execFile("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, timeout: 4_000, maxBuffer: 64 * 1024, signal,
      cwd:"C:\\Windows\\System32",env:{SystemRoot:"C:\\Windows",windir:"C:\\Windows"} },
    (error, stdout) => error ? reject(new Error("Native process observation unavailable.")) : resolve(stdout));
  }));
  return async (pids, signal) => {
  const unknown = new Map(pids.map(pid => [pid, { state: "unknown" } as const]));
  if ((options.platform ?? process.platform) !== "win32" || signal.aborted || pids.length > MAX_PEERS ||
      pids.some(pid => !validPid(pid)) || new Set(pids).size !== pids.length) return unknown;
  if (!pids.length) return unknown;
  const script = [
    "$ErrorActionPreference='Stop'",
    "$items=@()",
    `foreach($target in @(${pids.join(",")})){`,
    " $p=$null",
    " try {",
    "  $p=Get-Process -Id $target -ErrorAction Stop",
    // Pin the process object before reading identity; never combine a CIM row
    // from one incarnation with a later StartTime from a reused PID.
    "  $null=$p.Handle",
    "  $created=$p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)",
    "  $image=$p.MainModule.FileName",
    "  if($p.HasExited -or -not $image){throw 'observation unavailable'}",
    "  $items+=@{pid=$target;state='present';created=$created;image=$image}",
    " } catch {",
    "  $state=if($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId,*'){'absent'}else{'unknown'}",
    "  $items+=@{pid=$target;state=$state}",
    " } finally {if($p){$p.Dispose()}}",
    "}",
    "ConvertTo-Json -InputObject $items -Compress"
  ].join("\n");
  try {
    const output = await run(script, signal);
    if (signal.aborted) return unknown;
    const rows: unknown = JSON.parse(output);
    if (!Array.isArray(rows) || rows.length !== pids.length) return unknown;
    const result = new Map<number, NativeProcessObservation>();
    for (const row of rows) {
      if (!row || typeof row !== "object" || !validPid(row.pid) || !unknown.has(row.pid) || result.has(row.pid)) return unknown;
      if (row.state === "absent") result.set(row.pid, { state: "absent" });
      else if (row.state === "present" && validCreated(row.created) && typeof row.image === "string" && imageKey(row.image)) {
        result.set(row.pid, { state: "present", created: row.created, image: row.image });
      } else result.set(row.pid, { state: "unknown" });
    }
    return result;
  } catch { return unknown; }
  };
}
export const inspectNativeSessionProcesses = createNativeSessionProcessInspector();

type Entry = {
  claim: NativeClaim; admission: AcceptedAdmission; browser: NativeBrowserPeer;
  session: string; verifiedImage?: string;
};
export interface NativeSessionLifetimeDependencies {
  browserImage: string | readonly string[];
  inspect?: NativeProcessInspector;
  /** Must compare the entire claim and admission incarnation, not clientId alone. */
  isCurrent(claim: NativeClaim, admission: AcceptedAdmission): boolean;
  /** Synchronous exact-session removal. True includes already absent. Never
   * remove a replacement session with the same clientId. False/throw retries
   * only after another fresh process observation in a later sweep. */
  release(claim: NativeClaim, admission: AcceptedAdmission): boolean;
  intervalMs?: number;
  observationTimeoutMs?: number;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  clearSchedule?: (handle: unknown) => void;
}

/** Authenticated transport lifecycle cleanup only: this is NOT profile/workflow
 * authorization. Feed track() exclusively from the trusted broker admission
 * callback, never from the provisional document/owner observer. A live exact
 * browser incarnation must first be independently verified. If it disappeared
 * before verification we retain the session for its existing expiry rather
 * than treating unverified metadata as authority to revoke it. */
export function createNoiNativeSessionLifetime(deps: NativeSessionLifetimeDependencies) {
  const images = typeof deps.browserImage === "string" ? [deps.browserImage] : deps.browserImage;
  const expectedImages = new Set(images.map(imageKey));
  function verifiedKey(image: string) {
    const key = imageKey(image);
    return expectedImages.has(key) ? key : undefined;
  }
  if (!expectedImages.size || expectedImages.has(undefined)) throw new Error("Native session watcher requires an absolute browser image.");
  const inspect = deps.inspect ?? inspectNativeSessionProcesses;
  const interval = Number.isFinite(deps.intervalMs) ? Math.max(100, Math.min(60_000, deps.intervalMs!)) : 5_000;
  const timeout = Number.isFinite(deps.observationTimeoutMs) ? Math.max(100, Math.min(10_000, deps.observationTimeoutMs!)) : 5_000;
  const schedule = deps.schedule ?? ((callback: () => void, delay: number) => {
    const handle = setTimeout(callback, delay); handle.unref(); return handle;
  });
  const clearSchedule = deps.clearSchedule ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const entries = new Map<string, Entry>();
  // Bounded duplicate tombstones prevent repeated broker callbacks from
  // reconstructing a released session. isCurrent remains authoritative.
  const retired = new Set<string>();
  let closed = false, timer: unknown, pending: Promise<void> | undefined;
  let observation: AbortController | undefined;
  const identity = (claim: NativeClaim) => claim.origin + "\n" + claim.clientId;
  const sessionKey = (claim: NativeClaim, admission: AcceptedAdmission) =>
    [identity(claim), claim.hello, admission.hello, admission.fingerprint].join("\n");
  function current(entry: Entry): boolean {
    try { return deps.isCurrent({ ...entry.claim }, { ...entry.admission }); }
    catch { return true; } // An unavailable check is not proof of session absence.
  }
  function arm(delay = interval) {
    if (closed || timer !== undefined || !entries.size) return;
    timer = schedule(() => { timer = undefined; void sweep(); }, delay);
  }
  async function run() {
    if (closed) return;
    for (const [key, entry] of entries) if (!current(entry)) entries.delete(key);
    const batch = [...entries.values()];
    if (!batch.length) return;
    const controller = new AbortController(); observation = controller;
    let deadline: unknown;
    let onAbort: (() => void) | undefined;
    try {
      const cancelled = new Promise<undefined>(resolve => {
        onAbort = () => resolve(undefined);
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });
      deadline = schedule(() => controller.abort(), timeout);
      const result = await Promise.race([
        Promise.resolve().then(() => inspect([...new Set(batch.map(entry => entry.browser.pid))], controller.signal)),
        cancelled
      ]);
      if (!result || closed || controller.signal.aborted) return;
      for (const entry of batch) {
        const key = identity(entry.claim);
        if (closed || entries.get(key) !== entry) continue;
        if (!current(entry)) { entries.delete(key); continue; }
        const row = result.get(entry.browser.pid);
        if (!row || row.state === "unknown") continue;
        if (!entry.verifiedImage) {
          if (row.state === "present" && validCreated(row.created) && row.created === entry.browser.created &&
              typeof row.image === "string") entry.verifiedImage = verifiedKey(row.image);
          continue;
        }
        const ended = row.state === "absent" || (row.state === "present" && validCreated(row.created) &&
          row.created !== entry.browser.created);
        if (!ended) continue;
        // The receiver must compare exact session identity atomically. Never
        // use a generic clientId-only deletion here.
        let released = false;
        try { released = deps.release({ ...entry.claim }, { ...entry.admission }); }
        catch { /* Keep the same claim for fresh-evidence reconciliation. */ }
        if (released && entries.get(key) === entry) {
          entries.delete(key); retired.add(entry.session);
          if (retired.size > 256) retired.delete(retired.values().next().value!);
        }
      }
    } catch { /* Inspection failure preserves every unconfirmed session. */ }
    finally {
      if (deadline !== undefined) clearSchedule(deadline);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      controller.abort();
      if (observation === controller) observation = undefined;
    }
  }
  function sweep(): Promise<void> {
    if (closed) return Promise.resolve();
    if (pending) return pending;
    if (timer !== undefined) { clearSchedule(timer); timer = undefined; }
    const task = run().finally(() => { if (pending === task) pending = undefined; arm(); });
    pending = task;
    return task;
  }
  function register(claim: NativeClaim, admission: Admission, browser: NativeBrowserPeer, verifiedImage?: string): boolean {
    if (closed || !admission.ok || !/^chrome-extension:\/\/[a-p]{32}$/.test(claim.origin) ||
        !/^[a-f0-9]{32}$/.test(claim.clientId) || !/^04[a-f0-9]{128}$/.test(claim.hello) ||
        !/^04[a-f0-9]{128}$/.test(admission.hello) || !/^[a-f0-9]{12}$/.test(admission.fingerprint) ||
        !validPid(browser.pid) || !validCreated(browser.created)) return false;
    const key = identity(claim), session = sessionKey(claim, admission);
    if (retired.has(session)) return false;
    const previous = entries.get(key);
    if (previous?.session === session) {
      if (previous.browser.pid !== browser.pid || previous.browser.created !== browser.created) return false;
      if (verifiedImage) {
        if (previous.verifiedImage && previous.verifiedImage !== verifiedImage) return false;
        try { if (!deps.isCurrent({ ...claim }, { ...admission })) return false; }
        catch { return false; }
        // A concurrent sweep may hold an earlier absence for this peer.
        // Give the verified observation its own identity to fence that sweep.
        entries.set(key, { ...previous, verifiedImage });
      }
      return true;
    }
    if (!previous && entries.size >= MAX_PEERS) {
      for (const [oldKey, entry] of entries) if (!current(entry)) entries.delete(oldKey);
      if (entries.size >= MAX_PEERS) return false;
    }
    const entry = { claim: { ...claim }, admission: { ...admission }, browser: { ...browser }, session, verifiedImage };
    try { if (!deps.isCurrent({ ...claim }, { ...admission })) return false; }
    catch { return false; }
    entries.set(key, entry);
    // Standalone tracking requires an initial live sample. The packaged
    // gate already took that sample, so avoid a second immediate query.
    arm(verifiedImage ? interval : 0);
    return true;
  }
  function track(claim: NativeClaim, admission: Admission, browser: NativeBrowserPeer): boolean {
    return register(claim, admission, browser);
  }
  // No mutation on the asynchronous path. The broker can commit this exact
  // observation once, synchronously with its final pending/deadline checks.
  async function inspectAdmission(claim: NativeClaim, admission: AcceptedAdmission, browser: NativeBrowserPeer,
      signal: AbortSignal): Promise<(() => boolean) | undefined> {
    if (closed || signal.aborted || !validPid(browser.pid) || !validCreated(browser.created)) return;
    const owner = { ...claim }, peer = { ...browser };
    const session: AcceptedAdmission = { ok: true, hello: admission.hello, fingerprint: admission.fingerprint };
    const result = await inspect([peer.pid], signal);
    const row = result.get(peer.pid);
    if (closed || signal.aborted || result.size !== 1 || row?.state !== "present" ||
        row.created !== peer.created || typeof row.image !== "string") return;
    const verifiedImage = verifiedKey(row.image);
    if (!verifiedImage) return;
    let used = false;
    return () => {
      if (used || closed || signal.aborted) return false;
      used = true;
      return register(owner, session, peer, verifiedImage);
    };
  }
  function close() {
    closed = true;
    if (timer !== undefined) { clearSchedule(timer); timer = undefined; }
    observation?.abort(); entries.clear(); retired.clear();
  }
  return Object.freeze({ track, inspectAdmission, sweep, close, trackedCount: () => entries.size });
}
