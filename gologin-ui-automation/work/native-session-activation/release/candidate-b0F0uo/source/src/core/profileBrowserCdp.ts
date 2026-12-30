import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isBrowserIdentity, processInventoryErrorCode, verifiedUserDataDirectories, withFreshProcessInventory } from "./autoCreateProcessOwnership.js";

export { userDataDirectoriesFromCommandLine } from "./autoCreateProcessOwnership.js";

const execFileAsync = promisify(execFile);

export interface BrowserDebugEndpoint {
  endpoint: string;
  port: number;
  pids: number[];
  owners?: { pid: number; creationTicks: string; userDataDirectories: string[]; browser: boolean; listening: boolean }[];
}

export interface BrowserDebugTarget {
  type?: string;
  url?: string;
}

export interface BrowserDebugEndpointTargets extends BrowserDebugEndpoint {
  targets: BrowserDebugTarget[];
}

export function isChatGptOrAuthUrl(url: string | undefined): boolean {
  return Boolean(url && /^https:\/\/(chatgpt\.com|auth\.openai\.com)(\/|$)/i.test(url));
}

export async function listLocalBrowserDebugEndpoints(host = "127.0.0.1"): Promise<BrowserDebugEndpoint[]> {
  const command = [
    "$ErrorActionPreference='Stop';",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);",
    "$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop);",
    "$rows = @();",
    "Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {",
    "$cmd = [string]$_.CommandLine;",
    "if ($_.Name -match '^(chrome|orbita)\\.exe$' -and [string]::IsNullOrWhiteSpace($cmd)) { throw 'browser command line unavailable' };",
    "if ($cmd -match '(?:^|\\s)--remote-debugging-port=(\\d+)(?:\\s|$)') {",
    "$port=[int]$Matches[1]; $processId=[int]$_.ProcessId;",
    "$owners=@($listeners | Where-Object { $_.LocalPort -eq $port });",
    "$rows += [PSCustomObject]@{ PID=$processId; CreationTicks=[string]$_.CreationDate.ToUniversalTime().Ticks; Port=$port; CommandLine=$cmd; Name=[string]$_.Name;",
    "Listening=[bool]($owners.Count -gt 0 -and @($owners | Where-Object { $_.OwningProcess -ne $processId }).Count -eq 0 -and @($owners | Where-Object { $_.LocalAddress -eq '127.0.0.1' }).Count -gt 0) }",
    "}",
    "};",
    "ConvertTo-Json -InputObject $rows -Compress"
  ].join(" ");
  try {
    const { stdout, stderr } = await withFreshProcessInventory(() => execFileAsync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command", command
    ], { timeout: 5000, windowsHide: true }));
    if (stderr.trim()) throw new DiscoveryError(processInventoryErrorCode({ stderr }));
    return parseDebugInventory(stdout, host);
  } catch (error) {
    throw sanitizedDiscoveryError(error);
  }
}

function sanitizedDiscoveryError(error: unknown) {
  return error instanceof DiscoveryError ? error : new DiscoveryError(processInventoryErrorCode(error));
}

class DiscoveryError extends Error {}

export function parseDebugInventory(stdout: string, host = "127.0.0.1"): BrowserDebugEndpoint[] {
  let rows: unknown;
  try { rows = JSON.parse(stdout); } catch { throw new DiscoveryError("INVALID_DEBUG_INVENTORY"); }
  if (!Array.isArray(rows)) throw new DiscoveryError("INVALID_DEBUG_INVENTORY");
  const byPort = new Map<number, BrowserDebugEndpoint>();
  const seen = new Set<number>();
  for (const row of rows) {
    const { Port: port, PID: pid, CommandLine: commandLine, CreationTicks: creationTicks } = row ?? {};
    if (!Number.isInteger(port) || port < 0 || port > 65535 || !validIdentity(pid, creationTicks)
      || seen.has(pid) || typeof commandLine !== "string" || !commandLine.trim()
      || typeof row.Name !== "string" || !row.Name.trim() || typeof row.Listening !== "boolean") {
      throw new DiscoveryError("INVALID_DEBUG_INVENTORY");
    }
    seen.add(pid);
    if (port === 0) continue; // Ephemeral request, never an attachable listener.
    const flags = [...commandLine.matchAll(/(?:^|\s)--remote-debugging-port=(\d+)(?=\s|$)/gi)];
    if (flags.length !== 1 || Number(flags[0]?.[1]) !== port) throw new DiscoveryError("INVALID_DEBUG_INVENTORY");
    const endpoint: BrowserDebugEndpoint = byPort.get(port) ?? { endpoint: `http://${host}:${port}`, port, pids: [], owners: [] };
    endpoint.pids.push(pid);
    endpoint.owners!.push({ pid, creationTicks, userDataDirectories: verifiedUserDataDirectories(commandLine),
      browser: /^(?:orbita|chrome)\.exe$/i.test(row.Name) && !/(?:^|\s)"?(?:--?|\/)type(?:=|\s|"|$)/i.test(commandLine),
      listening: row.Listening });
    byPort.set(port, endpoint);
  }
  return [...byPort.values()];
}

function validIdentity(pid: number, ticks: string): boolean {
  return Number.isInteger(pid) && typeof ticks === "string" && isBrowserIdentity(String(pid) + ":" + ticks);
}

export function debugProcessIdentity(endpoint: BrowserDebugEndpoint): string | undefined {
  const owner = endpoint.owners?.[0];
  if (!owner || endpoint.owners?.length !== 1 || !validIdentity(owner.pid, owner.creationTicks)
    || endpoint.pids.length !== 1 || endpoint.pids[0] !== owner.pid) return undefined;
  return String(owner.pid) + ":" + owner.creationTicks;
}

/** URLs and newly observed ports are never evidence of profile ownership. */
export function selectProfileDebugEndpoint(endpoints: BrowserDebugEndpoint[], profileId: string, profilesRoot: string,
  desktopPort: number): BrowserDebugEndpoint | null {
  if (!/^[a-f0-9]{24}$/i.test(profileId) || !/^[a-z]:[\\/]/i.test(profilesRoot)) return null;
  const expected = win32.resolve(profilesRoot, profileId).toLowerCase();
  const candidates = endpoints.filter(endpoint => endpoint.port !== desktopPort
    && Number.isInteger(endpoint.port) && endpoint.port > 0 && endpoint.port <= 65535
    && endpoint.endpoint === "http://127.0.0.1:" + endpoint.port
    && !!debugProcessIdentity(endpoint) && endpoint.owners?.length === 1
    && endpoint.owners.every(owner => owner.browser && owner.listening && endpoint.pids.length === 1
      && endpoint.pids[0] === owner.pid && owner.userDataDirectories.length === 1
      && /^[a-z]:[\\/]/i.test(owner.userDataDirectories[0])
      && !owner.userDataDirectories[0].split(/[\\/]/).some(segment => /[ .]$/.test(segment))
      && win32.resolve(owner.userDataDirectories[0]).toLowerCase() === expected));
  return candidates.length === 1 ? candidates[0] : null;
}

export async function readDebugTargets(endpoint: string, timeoutMs = 1500): Promise<BrowserDebugTarget[]> {
  try {
    const response = await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return [];
    const targets = await response.json() as BrowserDebugTarget[];
    return Array.isArray(targets) ? targets : [];
  } catch {
    return [];
  }
}

export async function waitForProfileDebugEndpoint({
  host,
  desktopPort,
  knownPorts,
  timeoutMs,
  profileId,
  profilesRoot,
  signal,
  discovery = { list: listLocalBrowserDebugEndpoints, read: readDebugTargets }
}: {
  host: "127.0.0.1";
  desktopPort: number;
  knownPorts: Set<number>;
  timeoutMs: number;
  profileId: string;
  profilesRoot: string;
  signal?: AbortSignal;
  discovery?: { list: typeof listLocalBrowserDebugEndpoints; read: typeof readDebugTargets };
}): Promise<BrowserDebugEndpointTargets> {
  const deadline = Date.now() + timeoutMs;
  const observe = async () => {
    try {
      const rows = await discovery.list(host);
      signal?.throwIfAborted();
      return selectProfileDebugEndpoint(rows, profileId, profilesRoot, desktopPort);
    } catch (error) {
      signal?.throwIfAborted();
      throw sanitizedDiscoveryError(error);
    }
  };
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const endpoint = await observe();
    if (endpoint && knownPorts.has(endpoint.port)) throw new DiscoveryError("DEBUG_PORT_PREEXISTING");
    if (endpoint && Date.now() < deadline) {
      const identity = debugProcessIdentity(endpoint);
      const port = endpoint.port;
      const targets = await discovery.read(endpoint.endpoint, Math.min(1500, Math.max(1, deadline - Date.now())));
      signal?.throwIfAborted();
      // Recheck process ownership after the asynchronous endpoint read (including port/PID reuse).
      const current = await observe();
      signal?.throwIfAborted();
      if (!current || current.port !== port || debugProcessIdentity(current) !== identity) {
        throw new DiscoveryError("DEBUG_IDENTITY_CHANGED");
      }
      if (Date.now() < deadline && targets.length) return { ...current, targets };
    }
    await delay(Math.min(750, Math.max(0, deadline - Date.now())), undefined, { signal });
  }
  throw new Error("Profile browser CDP endpoint was not discovered before timeout.");
}

export async function waitForSpecificDebugEndpoint({
  host,
  port,
  timeoutMs
}: {
  host: "127.0.0.1";
  port: number;
  timeoutMs: number;
}): Promise<BrowserDebugEndpointTargets> {
  const endpoint = `http://${host}:${port}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const targets = await readDebugTargets(endpoint);
    if (targets.length) return { endpoint, port, pids: [], targets };
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  throw new Error("Profile browser CDP endpoint was not discovered before timeout.");
}
