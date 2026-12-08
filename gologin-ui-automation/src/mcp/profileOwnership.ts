import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { win32 } from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import type { GpmProfile } from "../gpm/schemas.js";
import { McpControlError } from "./contracts.js";

const run = promisify(execFile);

export interface ExistingRuntime {
  endpoint: string;
  browserPid: number;
  processStartedAt: string;
  profileDirectory: string;
  browserIdentity: string;
}

export interface BrowserProcessEvidence {
  pid: number;
  startedAt: string;
  main: boolean;
  inspectable: boolean;
  directories: string[];
  ports: string[];
}

export interface RuntimeSnapshot {
  processes: BrowserProcessEvidence[];
  listeners: { pid: number; port: number; address: string }[];
}

/** Read-only OS/filesystem/HTTP evidence injection for adversarial fixtures. */
export interface ProfileOwnershipDependencies {
  platform: string;
  profileSavePath(): Promise<string>;
  canonicalPath(path: string): Promise<string>;
  snapshot(): Promise<RuntimeSnapshot>;
  version(endpoint: string): Promise<unknown>;
}

// Constant command: selected identity fields only; full command lines may contain credentials.
const SNAPSHOT_COMMAND = String.raw`
$ErrorActionPreference = 'Stop'
$browsers = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(chrome|chromium|gpm[-_]browser|orbita|msedge)\.exe$' } | ForEach-Object {
  $line = $_.CommandLine
  $dirs = @([regex]::Matches([string]$line, '(?i)(?:^|\s)(?:"--user-data-dir=([^"]*)"|--user-data-dir(?:=|\s+)(?:"([^"]*)"|([^\s"]+)))') | ForEach-Object { if ($_.Groups[1].Success) { $_.Groups[1].Value } elseif ($_.Groups[2].Success) { $_.Groups[2].Value } else { $_.Groups[3].Value } })
  $ports = @([regex]::Matches([string]$line, '(?i)(?:^|\s)(?:"--remote-debugging-port=([^"]*)"|--remote-debugging-port(?:=|\s+)(?:"([^"]*)"|([^\s"]+)))') | ForEach-Object { if ($_.Groups[1].Success) { $_.Groups[1].Value } elseif ($_.Groups[2].Success) { $_.Groups[2].Value } else { $_.Groups[3].Value } })
  $dirFlags = [regex]::Matches([string]$line, '(?i)(?:^|\s)"?--user-data-dir(?:=|\s|"|$)').Count
  $portFlags = [regex]::Matches([string]$line, '(?i)(?:^|\s)"?--remote-debugging-port(?:=|\s|"|$)').Count
  [pscustomobject]@{ pid = [int]$_.ProcessId; startedAt = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }); main = ($line -notmatch '(?i)(?:^|\s)"?--type(?:=|\s|"|$)'); inspectable = ($null -ne $line -and $dirFlags -eq $dirs.Count -and $portFlags -eq $ports.Count); directories = $dirs; ports = $ports }
})
$listeners = @(Get-NetTCPConnection -State Listen | ForEach-Object { [pscustomobject]@{ pid = [int]$_.OwningProcess; port = [int]$_.LocalPort; address = $_.LocalAddress } })
[pscustomobject]@{ processes = $browsers; listeners = $listeners } | ConvertTo-Json -Depth 5 -Compress
`;

function unverified(message: string): never { throw new McpControlError("ownership_unverified", message); }

async function powershell(command: string): Promise<string> {
  try {
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    return stdout.trim();
  } catch { return unverified("Cannot inspect Windows runtime ownership."); }
}

const defaults: ProfileOwnershipDependencies = {
  platform: process.platform,
  async profileSavePath() {
    const documents = await powershell("[Environment]::GetFolderPath('MyDocuments')");
    if (!win32.isAbsolute(documents)) return unverified("Cannot locate the GPM profile settings.");
    try {
      const settings: unknown = JSON.parse((await readFile(win32.join(documents, "GPMLogin", "setting.dat"), "utf8")).replace(/^\uFEFF/, ""));
      if (!settings || typeof settings !== "object" || !("ProfileSavePath" in settings) || typeof settings.ProfileSavePath !== "string") return unverified("GPM settings do not identify a profile root.");
      return settings.ProfileSavePath;
    } catch { return unverified("Cannot read the GPM profile settings."); }
  },
  async canonicalPath(path) {
    const result = await realpath(path);
    if (!(await stat(result)).isDirectory()) return unverified("GPM profile path is not a directory.");
    return result;
  },
  async snapshot() {
    try {
      const result: unknown = JSON.parse(await powershell(SNAPSHOT_COMMAND));
      if (!result || typeof result !== "object" || !("processes" in result) || !("listeners" in result) || !Array.isArray(result.processes) || !Array.isArray(result.listeners)) return unverified("Invalid Windows runtime evidence.");
      return result as RuntimeSnapshot;
    } catch { return unverified("Cannot read Windows runtime evidence."); }
  },
  async version(endpoint) {
    try {
      const response = await fetch(`${endpoint}/json/version`, { redirect: "error", signal: AbortSignal.timeout(3_000) });
      if (!response.ok) return unverified("The profile debugging endpoint is unavailable.");
      const reader = response.body?.getReader();
      if (!reader) return unverified("The profile debugging endpoint returned no metadata.");
      let body = "";
      let bytes = 0;
      const decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 64 * 1024) return unverified("The profile debugging metadata exceeds the limit.");
          body += decoder.decode(chunk.value, { stream: true });
        }
        return JSON.parse(body + decoder.decode());
      } finally { await reader.cancel().catch(() => {}); }
    } catch { return unverified("Cannot verify the profile debugging metadata."); }
  }
};

function normalized(path: string): string { return win32.normalize(path).replace(/[\\/]+$/, "").toLowerCase(); }

async function canonical(path: string, dependencies: ProfileOwnershipDependencies): Promise<string> {
  if (!/^[a-z]:[\\/]/i.test(path) || /[\0\r\n]/.test(path) || path.slice(2).includes(":")) return unverified("Profile ownership requires an absolute local directory.");
  try {
    const result = await dependencies.canonicalPath(path);
    if (!/^[a-z]:[\\/]/i.test(result)) return unverified("Cannot establish a canonical local profile directory.");
    return win32.normalize(result);
  } catch { return unverified("Cannot establish the canonical profile directory."); }
}

export async function resolveProfileDirectory(profile: GpmProfile, dependencies: ProfileOwnershipDependencies = defaults): Promise<string> {
  if (dependencies.platform !== "win32") return unverified("Profile runtime ownership is currently verified only on Windows.");
  const path = profile.profile_path;
  if (typeof path !== "string" || !path.trim() || /[\0\r\n]/.test(path)) return unverified("GPM did not expose a valid profile directory.");
  if (win32.isAbsolute(path)) return canonical(path, dependencies);
  if (path.includes(":") || path.split(/[\\/]/).some(part => part === "..")) return unverified("GPM exposed an ambiguous relative profile directory.");
  const root = await canonical(await dependencies.profileSavePath(), dependencies);
  const directory = await canonical(win32.join(root, path), dependencies);
  const relative = win32.relative(normalized(root), normalized(directory));
  if (!relative || relative === ".." || relative.startsWith("..\\") || win32.isAbsolute(relative)) return unverified("GPM profile directory is outside its configured root.");
  return directory;
}

function validateSnapshot(snapshot: RuntimeSnapshot): void {
  if (!snapshot || !Array.isArray(snapshot.processes) || !Array.isArray(snapshot.listeners)) return unverified("Invalid runtime ownership evidence.");
  for (const row of snapshot.processes) {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 0 || typeof row.startedAt !== "string" || typeof row.main !== "boolean" || typeof row.inspectable !== "boolean" || !Array.isArray(row.directories) || !row.directories.every(value => typeof value === "string") || !Array.isArray(row.ports) || !row.ports.every(value => typeof value === "string")) return unverified("Cannot inspect a browser process to verify profile ownership.");
  }
  for (const row of snapshot.listeners) {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid < 0 || !Number.isInteger(row.port) || row.port < 1 || row.port > 65535 || typeof row.address !== "string") return unverified("Invalid debugging listener evidence.");
  }
}

async function matchingProcesses(directory: string, snapshot: RuntimeSnapshot, dependencies: ProfileOwnershipDependencies, requireAllInspectable = true): Promise<BrowserProcessEvidence[]> {
  validateSnapshot(snapshot);
  const matches: BrowserProcessEvidence[] = [];
  for (const row of snapshot.processes) {
    if (!row.inspectable) {
      if (requireAllInspectable || row.directories.some(path => normalized(path) === normalized(directory))) return unverified("Cannot inspect a process that may own this profile.");
      continue;
    }
    if (!row.main || !row.directories.length) continue;
    if (row.directories.length !== 1) return unverified("A browser process has ambiguous profile directory flags.");
    let processDirectory: string;
    try { processDirectory = await canonical(row.directories[0]!, dependencies); }
    catch (error) { if (requireAllInspectable || normalized(row.directories[0]!) === normalized(directory)) throw error; else continue; }
    if (normalized(processDirectory) === normalized(directory)) matches.push(row);
  }
  return matches;
}

async function candidate(directory: string, snapshot: RuntimeSnapshot, dependencies: ProfileOwnershipDependencies): Promise<{ row: BrowserProcessEvidence; port: number }> {
  const matches = await matchingProcesses(directory, snapshot, dependencies, false);
  if (matches.length !== 1) return unverified("The profile must have exactly one existing main browser process.");
  const row = matches[0]!;
  if (row.ports.length !== 1 || !/^[1-9]\d{0,4}$/.test(row.ports[0]!)) return unverified("The profile has no unique positive debugging port.");
  const port = Number(row.ports[0]);
  if (snapshot.processes.some(other => other !== row && (other.pid === row.pid || (!other.inspectable && other.ports.some(value => Number(value) === port))))) return unverified("Conflicting evidence for the selected browser process.");
  if (port > 65535 || !Number.isFinite(Date.parse(row.startedAt))) return unverified("Invalid profile process identity.");
  const listeners = snapshot.listeners.filter(listener => listener.port === port && listener.address === "127.0.0.1");
  if (listeners.length !== 1 || listeners[0]!.pid !== row.pid || snapshot.listeners.some(listener => listener.port === port && listener.pid !== row.pid)) return unverified("The profile process does not uniquely own its local debugging listener.");
  return { row, port };
}

export function validateBrowserIdentity(metadata: unknown, port: number): string {
  if (!metadata || typeof metadata !== "object" || !("webSocketDebuggerUrl" in metadata) || typeof metadata.webSocketDebuggerUrl !== "string") return unverified("Missing browser debugging identity.");
  try {
    const url = new URL(metadata.webSocketDebuggerUrl);
    if (url.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password || Number(url.port) !== port || url.search || url.hash || !/^\/devtools\/browser\/[A-Za-z0-9_-]+$/.test(url.pathname)) return unverified("Browser debugging identity does not match the local profile endpoint.");
    return `ws://127.0.0.1:${port}${url.pathname}`;
  } catch { return unverified("Invalid browser debugging identity."); }
}

/** No start, stop, CDP attachment, or DevToolsActivePort ownership signal. */
export async function resolveExistingRuntime(profile: GpmProfile, dependencies: ProfileOwnershipDependencies = defaults): Promise<ExistingRuntime> {
  const profileDirectory = await resolveProfileDirectory(profile, dependencies);
  const before = await candidate(profileDirectory, await dependencies.snapshot(), dependencies);
  const endpoint = `http://127.0.0.1:${before.port}`;
  const browserIdentity = validateBrowserIdentity(await dependencies.version(endpoint), before.port);
  const afterDirectory = await resolveProfileDirectory(profile, dependencies);
  const after = await candidate(afterDirectory, await dependencies.snapshot(), dependencies);
  if (normalized(afterDirectory) !== normalized(profileDirectory) || after.row.pid !== before.row.pid || after.row.startedAt !== before.row.startedAt || after.port !== before.port) return unverified("The profile runtime changed during identity verification.");
  return { endpoint, browserPid: before.row.pid, processStartedAt: before.row.startedAt, profileDirectory, browserIdentity };
}

/** An existing user browser must never be marked as opened by this session. */
export async function verifyProfileStopped(profile: GpmProfile, dependencies: ProfileOwnershipDependencies = defaults): Promise<void> {
  const directory = await resolveProfileDirectory(profile, dependencies);
  if ((await matchingProcesses(directory, await dependencies.snapshot(), dependencies)).length) throw new McpControlError("profile_running", "This profile is already running. Keep its browser unchanged.");
}
