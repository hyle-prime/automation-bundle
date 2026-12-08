import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface BrowserDebugEndpoint {
  endpoint: string;
  port: number;
  pids: number[];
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
    "$rows = @();",
    "Get-CimInstance Win32_Process | ForEach-Object {",
    "$cmd = [string]$_.CommandLine;",
    "if ($cmd -match '--remote-debugging-port=(\\d+)') {",
    "$rows += [PSCustomObject]@{ PID = [int]$_.ProcessId; Port = [int]$Matches[1] }",
    "}",
    "};",
    "$rows | ConvertTo-Json -Compress"
  ].join(" ");
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    command
  ], { timeout: 5000 });
  const parsed = stdout.trim() ? JSON.parse(stdout) as unknown : [];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const byPort = new Map<number, number[]>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const port = Number((row as { Port?: unknown }).Port);
    const pid = Number((row as { PID?: unknown }).PID);
    if (!Number.isInteger(port) || port <= 0) continue;
    byPort.set(port, [...(byPort.get(port) ?? []), Number.isInteger(pid) ? pid : 0].filter(Boolean));
  }
  return [...byPort.entries()].map(([port, pids]) => ({
    endpoint: `http://${host}:${port}`,
    port,
    pids
  }));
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
  timeoutMs
}: {
  host: "127.0.0.1";
  desktopPort: number;
  knownPorts: Set<number>;
  timeoutMs: number;
}): Promise<BrowserDebugEndpointTargets> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const processEndpoints = await listLocalBrowserDebugEndpoints(host).catch(() => []);
    const endpointMap = new Map<number, BrowserDebugEndpoint>();
    endpointMap.set(desktopPort, {
      endpoint: `http://${host}:${desktopPort}`,
      port: desktopPort,
      pids: []
    });
    for (const endpoint of processEndpoints) endpointMap.set(endpoint.port, endpoint);

    let firstNewProfileEndpoint: BrowserDebugEndpointTargets | null = null;
    for (const endpoint of endpointMap.values()) {
      const targets = await readDebugTargets(endpoint.endpoint);
      const pageTargets = targets.filter((target) => target.type === "page" || target.url);
      if (pageTargets.some((target) => isChatGptOrAuthUrl(target.url))) {
        return { ...endpoint, targets };
      }
      if (
        endpoint.port !== desktopPort
        && !knownPorts.has(endpoint.port)
        && pageTargets.length
        && !firstNewProfileEndpoint
      ) {
        firstNewProfileEndpoint = { ...endpoint, targets };
      }
    }
    if (firstNewProfileEndpoint) return firstNewProfileEndpoint;
    await new Promise((resolve) => setTimeout(resolve, 750));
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
