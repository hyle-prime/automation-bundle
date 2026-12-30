import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const execFileAsync = promisify(execFile);

export type ProcessInventoryErrorCode = "BROWSER_COMMAND_UNAVAILABLE" | "AMBIGUOUS_DIRECTORY" |
  "ACCESS_DENIED" | "TIMEOUT" | "EXECUTABLE_MISSING" | "OTHER" | "INVALID_JSON" |
  "INCOMPLETE_INVENTORY" | "INVALID_COMMAND" | "INVALID_DIRECTORY" | "DUPLICATE_PROCESS" |
  "INVALID_IDENTITY" | "IDENTITY_CONFLICT" | "CANCELLED" | "UNCONFIRMED";

type RetryReason = "PERSISTENT" | "RECOVERED" | "DISAPPEARED" | "PID_REUSED" | "UNCONFIRMED";
export type ProcessEvidence = (
  | { state: "running"; identity: string; directory: string }
  | { state: "stopped" }
  | { state: "unknown"; reason: ProcessInventoryErrorCode }
) & { retryReason?: RetryReason };

class InventoryError extends Error {
  constructor(readonly code: ProcessInventoryErrorCode) { super(code); }
}

export function processInventoryErrorCode(error: unknown): ProcessInventoryErrorCode {
  if (error instanceof InventoryError) return error.code;
  if (!error || typeof error !== "object") return "OTHER";
  const row = error as { code?: unknown; killed?: unknown; signal?: unknown; stderr?: unknown };
  if (row.code === "ABORT_ERR") return "CANCELLED";
  if (row.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "INCOMPLETE_INVENTORY";
  if (row.killed === true || row.signal === "SIGTERM" || row.code === "ETIMEDOUT") return "TIMEOUT";
  if (row.code === "ENOENT") return "EXECUTABLE_MISSING";
  const stderr = typeof row.stderr === "string" ? row.stderr : "";
  if (row.code === "EACCES" || row.code === "EPERM" || /access (is )?denied|0x80070005|0x80041003|PermissionDenied/i.test(stderr)) return "ACCESS_DENIED";
  if (stderr.includes("browser command line unavailable")) return "BROWSER_COMMAND_UNAVAILABLE";
  if (stderr.includes("ambiguous profile process directory")) return "AMBIGUOUS_DIRECTORY";
  return "OTHER";
}

// These compatibility wrappers accept one raw scan. Already classified
// inventory results have spent their read budget and must not be retried.
export async function retryProfileInventory<T>(
  scan: () => Promise<T>, signal: AbortSignal,
  wait: (signal: AbortSignal) => Promise<unknown> = signal => delay(2000, undefined, { signal })
): Promise<T> {
  signal.throwIfAborted();
  try {
    const result = await scan();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof InventoryError || processInventoryErrorCode(error) !== "BROWSER_COMMAND_UNAVAILABLE") throw error;
    await wait(signal);
    signal.throwIfAborted();
    const result = await scan();
    signal.throwIfAborted();
    return result;
  }
}

export function withFreshProcessInventory<T>(scan: () => Promise<T>): Promise<T> {
  return retryProfileInventory(scan, new AbortController().signal, async () => {});
}

export function isBrowserIdentity(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9]\d{0,9}:[1-9]\d{16,18}$/.test(value)) return false;
  const [pid, ticks] = value.split(":");
  return Number(pid) <= 0xffffffff && BigInt(ticks) <= 3155378975999999999n;
}

// Scope is local drive paths. No cwd-dependent resolution, device paths,
// short names, traversal or ambiguous trailing dots/spaces.
function directory(value: string): string {
  if (typeof value !== "string" || !/^[a-z]:[\\/]/i.test(value) ||
      /[\x00-\x1f:*?"<>|\ufffd]/.test(value.slice(2)) ||
      value.slice(3).split(/[\\/]/).some(part => /[ .]$|~\d|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) {
    throw new InventoryError("INVALID_DIRECTORY");
  }
  const path = win32.normalize(value);
  return path.length > 3 ? path.replace(/\\$/, "") : path;
}

function profileDirectory(id: string | undefined, root: string, observed?: string): string {
  if (!id || !/^[a-f0-9]{24}$/.test(id)) throw new InventoryError("INVALID_IDENTITY");
  const expected = win32.join(directory(root), id);
  if (observed !== undefined && directory(observed).toLowerCase() !== expected.toLowerCase()) {
    throw new InventoryError("IDENTITY_CONFLICT");
  }
  return expected;
}

// Windows argv backslash parity applies before double quotes. Never search
// within another flag's value or inside positional text after "--".
function browserArgs(line: string, allowSeparated = false) {
  if (/[\0\r\n\ufffd]/.test(line)) throw new InventoryError("INVALID_COMMAND");
  const args: string[] = [];
  let quoted = false, word = "", started = false;
  for (let i = 0; i < line.length; ) {
    if (!quoted && /[ \t]/.test(line[i])) {
      if (started) args.push(word);
      started = false;
      word = "";
      i++;
      continue;
    }
    started = true;
    const from = i;
    while (line[i] === "\\") i++;
    const n = i - from;
    if (line[i] === '"') {
      word += "\\".repeat(Math.floor(n / 2));
      if (n % 2) word += '"';
      else quoted = !quoted;
      i++;
    } else {
      word += "\\".repeat(n);
      if (i < line.length && (quoted || !/[ \t]/.test(line[i]))) word += line[i++];
    }
  }
  if (quoted) throw new InventoryError("INVALID_COMMAND");
  if (started) args.push(word);
  const dirs: string[] = [];
  let child = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break;
    // Whitespace preserved by quoting can hide a switch or terminator.
    // Reject ambiguous tokens without reinterpreting positional text.
    const token = args[i];
    if ((token.trim() === "--") ||
        (/^\s*(?:--?|\/)(?:type|user-data-dir)(?:\s|=|$)/i.test(token) &&
         (/^\s/.test(token) || /^(?:--?|\/)(?:type|user-data-dir)\s/i.test(token)))) {
      throw new InventoryError("INVALID_COMMAND");
    }
    if (/^(?:--?|\/)type(?:=|$)/i.test(args[i])) child = true;
    const match = /^(?:--?|\/)user-data-dir(?:=(.*))?$/i.exec(args[i]);
    if (match) {
      // A positional token cannot establish which directory the browser selected.
      if (!allowSeparated && match[1] === undefined) throw new InventoryError("INVALID_COMMAND");
      dirs.push(directory(match[1] ?? args[++i]));
      // An unquoted path containing spaces may split into an apparent
      // directory and a positional argument. Neither proves ownership.
      if (args[i+1] && !/^(?:-|\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(args[i+1])) {
        throw new InventoryError("INVALID_COMMAND");
      }
    }
  }
  return { dirs, child, image: win32.basename(args[0] ?? "") };
}

export function userDataDirectoriesFromCommandLine(commandLine: string): string[] {
  return parsedDirectories(commandLine, true);
}

export function verifiedUserDataDirectories(commandLine: string): string[] {
  return parsedDirectories(commandLine, false);
}

function parsedDirectories(commandLine: string, allowSeparated: boolean): string[] {
  try { return browserArgs(commandLine, allowSeparated).dirs; }
  catch (error) {
    if (error instanceof InventoryError) return [];
    throw error;
  }
}

type Provider = (expectedPid?: number) => Promise<string>;
async function cimSnapshot(expectedPid?: number | readonly number[]): Promise<string> {
  const pids = (Array.isArray(expectedPid) ? expectedPid : expectedPid === undefined ? [] : [expectedPid]) as readonly number[];
  if (pids.some(pid => !Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff)) throw new InventoryError("INVALID_IDENTITY");
  const powershell = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "$seen=$false",
    "$rows=@(Get-CimInstance Win32_Process -Property Name,ProcessId,CreationDate,CommandLine -ErrorAction Stop | ForEach-Object {",
    "  $seen=$true; if(-not $_.Name){throw 'missing image'}",
    // Keep the known PID in scope even when it is reused by an unrelated executable.
    `  if(@(${pids.length ? pids.join(',') : -1}) -contains $_.ProcessId -or $_.Name -match 'chrome|orbita' -or $_.CommandLine -match ('user-data-'+'dir')){`,
    "    $created=if($_.CreationDate){[string]$_.CreationDate.ToUniversalTime().Ticks}else{$null}",
    "    [pscustomobject]@{pid=$_.ProcessId;name=$_.Name;created=$created;command=$_.CommandLine}",
    "  }",
    "})",
    "ConvertTo-Json -Compress -Depth 4 -InputObject @{complete=$seen;count=$rows.Count;rows=$rows}"
  ].join("\n");
  const { stdout, stderr } = await execFileAsync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8"
  });
  if (stderr.trim()) throw new InventoryError(processInventoryErrorCode({stderr}));
  return stdout;
}

type Snapshot = { identities: Map<number,string>; unreadable: Set<number>; mains: string[]; used: boolean };
function parseSnapshot(raw: string, target: string, expected?: string, requiredPid?: number): Snapshot {
  let payload;
  try { payload = JSON.parse(raw); }
  catch { throw new InventoryError("INVALID_JSON"); }
  if (payload?.complete !== true || !Array.isArray(payload.rows) || payload.count !== payload.rows.length) {
    throw new InventoryError("INCOMPLETE_INVENTORY");
  }
  const result: Snapshot = {identities:new Map(), unreadable:new Set(), mains:[], used:false};
  for (const row of payload.rows) {
    if (!Number.isInteger(row?.pid) || typeof row.created !== "string" || typeof row.name !== "string" || !row.name.trim()) {
      throw new InventoryError("INVALID_IDENTITY");
    }
    const identity = row.pid + ":" + row.created;
    if (!isBrowserIdentity(identity)) throw new InventoryError("INVALID_IDENTITY");
    if (result.identities.has(row.pid)) throw new InventoryError("DUPLICATE_PROCESS");
    result.identities.set(row.pid, identity);
    if (row.command == null || (typeof row.command === "string" && !row.command.trim())) {
      // Crashpad is a separate executable, never a profile main. A reused
      // expected PID must still fail closed, including for this helper.
      if (/^(?:chrome|orbita)_crashpad_handler[.]exe$/i.test(row.name)
        && row.pid !== requiredPid && !expected?.startsWith(row.pid + ":")) continue;
      result.unreadable.add(row.pid);
      continue;
    }
    if (typeof row.command !== "string") throw new InventoryError("INVALID_COMMAND");
    const {dirs, child, image} = browserArgs(row.command);
    const browser = /^(?:orbita|chrome)\.exe$/i.test(row.name);
    if (browser && image.toLowerCase() !== row.name.toLowerCase()) throw new InventoryError("INVALID_COMMAND");
    if (dirs.length > 1) throw new InventoryError("AMBIGUOUS_DIRECTORY");
    const matches = dirs[0]?.toLowerCase() === target.toLowerCase();
    if (expected?.startsWith(row.pid + ":") && (!matches || child || expected !== identity)) throw new InventoryError("IDENTITY_CONFLICT");
    if (!matches) continue;
    if (!browser) throw new InventoryError("IDENTITY_CONFLICT");
    result.used = true;
    if (!child) result.mains.push(identity);
  }
  return result;
}

function compareUnreadable(first: Snapshot, next: Snapshot): RetryReason {
  const ids = [...first.unreadable];
  if (ids.some(pid => next.identities.has(pid) && first.identities.get(pid) !== next.identities.get(pid))) return "PID_REUSED";
  if (ids.some(pid => !next.identities.has(pid))) return "DISAPPEARED";
  if (ids.some(pid => next.unreadable.has(pid))) return "PERSISTENT";
  return next.unreadable.size ? "UNCONFIRMED" : "RECOVERED";
}

async function observe(target: string, signal: AbortSignal, expected?: string, provider: Provider = cimSnapshot, startup = false): Promise<ProcessEvidence> {
  let first: Snapshot | undefined;
  try {
    if (expected !== undefined && !isBrowserIdentity(expected)) throw new InventoryError("INVALID_IDENTITY");
    if (signal.aborted) throw new InventoryError("CANCELLED");
    const expectedPid = expected ? Number(expected.split(":")[0]) : undefined;
    let current = parseSnapshot(await provider(expectedPid), target, expected);
    if (signal.aborted) throw new InventoryError("CANCELLED");
    if (current.unreadable.size) {
      first = current;
      current = parseSnapshot(await provider(expectedPid), target, expected);
      if (signal.aborted) throw new InventoryError("CANCELLED");
    }
    const retry = first ? {retryReason:compareUnreadable(first,current)} : {};
    // Positive startup evidence only. Never infer absence, authorize cleanup
    // or select among competing mains from a partial inventory.
    const stableMain = startup && first && retry.retryReason === "PERSISTENT"
      && first.mains.length === 1 && current.mains.length === 1 && first.mains[0] === current.mains[0]
      && first.unreadable.size === current.unreadable.size
      && [...current.unreadable].every(pid => first!.unreadable.has(pid));
    if (current.unreadable.size && !stableMain) return {state:"unknown", reason:"BROWSER_COMMAND_UNAVAILABLE", ...retry};
    if (retry.retryReason === "PID_REUSED") return {state:"unknown", reason:"IDENTITY_CONFLICT", ...retry};
    if (current.mains.length > 1) throw new InventoryError("AMBIGUOUS_DIRECTORY");
    const identity = current.mains[0];
    if (!identity) {
      if (current.used || first) return {state:"unknown", reason:"UNCONFIRMED", ...retry};
      return {state:"stopped"};
    }
    if ((expected && expected !== identity) || first?.mains.some(value => value !== identity)) throw new InventoryError("IDENTITY_CONFLICT");
    return {state:"running", identity, directory:target, ...retry};
  } catch (error) {
    return {state:"unknown", reason:signal.aborted ? "CANCELLED" : processInventoryErrorCode(error),
      ...(first ? {retryReason:"UNCONFIRMED" as const} : {})};
  }
}

export async function inspectStartupProfile(
  profileId: string | undefined, profilesRoot: string, observedDirectory: string | undefined,
  signal: AbortSignal, expectedIdentity?: string, provider?: Provider
): Promise<ProcessEvidence> {
  try {
    return await observe(profileDirectory(profileId, profilesRoot, observedDirectory), signal, expectedIdentity, provider, true);
  } catch (error) {
    return {state:"unknown",reason:processInventoryErrorCode(error)};
  }
}

export async function inspectProfileEvidence(
  profileId: string | undefined, profilesRoot: string, observedDirectory: string | undefined,
  signal: AbortSignal, expectedIdentity?: string, provider?: Provider
): Promise<ProcessEvidence> {
  try {
    return await observe(profileDirectory(profileId, profilesRoot, observedDirectory), signal, expectedIdentity, provider);
  } catch (error) {
    return {state:"unknown",reason:processInventoryErrorCode(error)};
  }
}

export interface ProfileEvidenceSubject {
  operationId: string;
  profileId?: string;
  localProfileDirectory?: string;
  browserProcessIdentity?: string;
  noiProcessIdentity?: string;
  networkMode?: string;
}

/**
 * Admission only, for an already detached Nối owner. A newer creation time
 * on the same PID distinguishes a replacement from the original process.
 * Require the same replacement and an unused target in two full scans. This
 * evidence never identifies a browser to stop or releases an active slot.
 */
export async function confirmDetachedPidReuse(
  subject: ProfileEvidenceSubject, profilesRoot: string, signal: AbortSignal, provider: Provider = cimSnapshot
): Promise<boolean> {
  const expected = subject.noiProcessIdentity;
  if (subject.networkMode !== "noi" || !subject.localProfileDirectory || !isBrowserIdentity(expected)
    || signal.aborted) return false;
  try {
    const target = profileDirectory(subject.profileId, profilesRoot, subject.localProfileDirectory);
    const [rawPid, ticks] = expected.split(":");
    const pid = Number(rawPid);
    let replacement: string | undefined;
    for (let pass = 0; pass < 2; pass++) {
      const raw = await provider(pid);
      if (signal.aborted) return false;
      // Keep the PID in the inventory but compare creation times here. Passing
      // expected to the strict parser would correctly reject every replacement.
      const scan = parseSnapshot(raw, target, undefined, pid);
      const identity = scan.identities.get(pid);
      if (scan.used || scan.unreadable.size || !identity || BigInt(identity.split(":")[1]!) <= BigInt(ticks!)
        || (replacement !== undefined && identity !== replacement)) return false;
      replacement = identity;
    }
    return true;
  } catch { return false; }
}

// Observation only: callers must still obtain a fresh single-profile physical
// proof before releasing ownership. Neither raw snapshot is cached across rounds.
export async function inspectProfilesEvidence(
  subjects: readonly ProfileEvidenceSubject[], profilesRoot: string, signal: AbortSignal,
  provider: (expectedPids: readonly number[]) => Promise<string> = cimSnapshot
): Promise<Map<string, ProcessEvidence>> {
  const captured = subjects.map(subject => ({...subject}));
  const expected = (subject: ProfileEvidenceSubject) => subject.networkMode === "noi"
    ? subject.noiProcessIdentity : subject.browserProcessIdentity;
  const pids = [...new Set(captured.map(expected).filter(isBrowserIdentity).map(identity => Number(identity.split(":")[0])))];
  const scans: Promise<string>[] = [];
  const counts = new Map<string, number>();
  for (const subject of captured) counts.set(subject.operationId, (counts.get(subject.operationId) ?? 0) + 1);
  const results = await Promise.all(captured.map(async subject => {
    if (counts.get(subject.operationId)! > 1) return [subject.operationId, {state:"unknown", reason:"IDENTITY_CONFLICT"}] as const;
    let ordinal = 0;
    const sharedScan: Provider = () => {
      const index = ordinal++;
      // Store the promise before execution, sharing failures as well as success.
      return scans[index] ??= Promise.resolve().then(() => {
        if (signal.aborted) throw new InventoryError("CANCELLED");
        return provider(pids);
      });
    };
    return [subject.operationId, await inspectProfileEvidence(subject.profileId, profilesRoot,
      subject.localProfileDirectory, signal, expected(subject), sharedScan)] as const;
  }));
  return new Map<string, ProcessEvidence>(results);
}

export async function inspectOwnedProfileProcess(
  profileId: string | undefined, profilesRoot: string, observedDirectory: string | undefined,
  signal: AbortSignal, usesDirectory?: (directory: string) => Promise<boolean>
): Promise<"running" | "stopped" | "unknown"> {
  if (!usesDirectory) return (await inspectProfileEvidence(profileId,profilesRoot,observedDirectory,signal)).state;
  if (signal.aborted) return "unknown";
  try {
    const present = await usesDirectory(profileDirectory(profileId,profilesRoot,observedDirectory));
    return signal.aborted ? "unknown" : present === false ? "stopped" : present === true ? "running" : "unknown";
  } catch { return "unknown"; }
}

export async function scanDirectory(targetPath: string, identity: boolean): Promise<string> {
  const result = await observe(directory(targetPath), new AbortController().signal);
  if (result.state === "unknown") throw new InventoryError(result.reason);
  if (identity) return result.state === "running" ? result.identity : "unknown";
  return String(result.state === "running");
}

export async function browserProcessUsesDirectory(path: string): Promise<boolean> {
  return await scanDirectory(path, false) === "true";
}

export async function browserIdentity(path: string): Promise<string | undefined> {
  const value = await scanDirectory(path, true);
  return isBrowserIdentity(value) ? value : undefined;
}

export async function sameBrowser(path: string | undefined, expected: string | undefined, lookup = browserIdentity) {
  return !!path && isBrowserIdentity(expected) && await lookup(path) === expected;
}

export async function findRunningProfileDirectory(profileId: string, profilesRoot: string, provider?: Provider): Promise<string | null> {
  const result = await inspectProfileEvidence(profileId, profilesRoot, undefined, new AbortController().signal, undefined, provider);
  if (result.state === "unknown") throw new InventoryError(result.reason);
  return result.state === "running" ? result.directory : null;
}
