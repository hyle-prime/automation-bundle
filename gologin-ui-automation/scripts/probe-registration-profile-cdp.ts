#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import {
  listLocalBrowserDebugEndpoints,
  readDebugTargets
} from "../src/core/profileBrowserCdp.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/core/types.js";
import {
  readVerifiedProfileIdentity,
  startVerifiedProfile,
  stopOwnedVerifiedProfile,
  type OwnedProfileStart
} from "../src/gologin/profileRuntime.js";
import { abortableDelay } from "../src/utils/retry.js";

const execFileAsync = promisify(execFile);
const profileName = process.argv[2]?.trim();

interface ProcessSignal {
  pid: number;
  process: string;
  hasRemoteDebugPort: boolean;
  remoteDebugPort: number | null;
  hasRemoteDebugAddress: boolean;
  hasRemoteDebugPipe: boolean;
}

if (!profileName) {
  throw new Error("Usage: npx tsx scripts/probe-registration-profile-cdp.ts <exact-profile-name>");
}

async function readSanitizedProcessSignals(): Promise<ProcessSignal[]> {
  const command = [
    "$items = @();",
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(chrome|orbita|gologin).*\\.exe$' } | ForEach-Object {",
    "$cmd = [string]$_.CommandLine;",
    "$port = $null;",
    "if ($cmd -match '--remote-debugging-port=(\\d+)') { $port = [int]$Matches[1] }",
    "$items += [PSCustomObject]@{",
    "PID = [int]$_.ProcessId;",
    "Process = [string]$_.Name;",
    "HasRemoteDebugPort = [bool]($cmd -match '--remote-debugging-port=');",
    "RemoteDebugPort = $port;",
    "HasRemoteDebugAddress = [bool]($cmd -match '--remote-debugging-address=');",
    "HasRemoteDebugPipe = [bool]($cmd -match '--remote-debugging-pipe(?:\\s|$)')",
    "}",
    "};",
    "$items | ConvertTo-Json -Compress"
  ].join(" ");
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    command
  ], { timeout: 10_000 });
  const parsed = stdout.trim() ? JSON.parse(stdout) as unknown : [];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const item = row as Record<string, unknown>;
    const pid = Number(item.PID);
    const port = Number(item.RemoteDebugPort);
    if (!Number.isInteger(pid) || pid <= 0) return [];
    return [{
      pid,
      process: String(item.Process ?? ""),
      hasRemoteDebugPort: Boolean(item.HasRemoteDebugPort),
      remoteDebugPort: Number.isInteger(port) && port > 0 ? port : null,
      hasRemoteDebugAddress: Boolean(item.HasRemoteDebugAddress),
      hasRemoteDebugPipe: Boolean(item.HasRemoteDebugPipe)
    }];
  });
}

function targetDomain(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.hostname || parsed.protocol.replace(":", "");
  } catch {
    return "non-url";
  }
}

let owned: OwnedProfileStart | undefined;
const operationToken = randomUUID();

try {
  const { page } = await sessionManager.get(DEFAULT_RUNTIME_SETTINGS);
  const identity = await readVerifiedProfileIdentity(page, profileName, undefined, 30_000);
  if (identity.status !== "stopped") {
    throw new Error(`Profile ${profileName} must be stopped before the CDP probe.`);
  }
  const beforeProcesses = await readSanitizedProcessSignals();
  const beforePids = new Set(beforeProcesses.map((item) => item.pid));
  const beforePorts = new Set(
    (await listLocalBrowserDebugEndpoints()).map((item) => item.port)
  );

  owned = await startVerifiedProfile(
    page,
    identity,
    operationToken,
    Math.max(30_000, DEFAULT_RUNTIME_SETTINGS.timeoutMs)
  );

  const deadline = Date.now() + 30_000;
  let newProcesses: ProcessSignal[] = [];
  let newEndpoints = await listLocalBrowserDebugEndpoints();
  while (Date.now() < deadline) {
    const processes = await readSanitizedProcessSignals();
    newProcesses = processes.filter((item) => !beforePids.has(item.pid));
    newEndpoints = (await listLocalBrowserDebugEndpoints())
      .filter((item) => !beforePorts.has(item.port));
    if (newProcesses.length && (newEndpoints.length || newProcesses.some((item) => item.hasRemoteDebugPipe))) {
      break;
    }
    await abortableDelay(500);
  }

  const endpointTargets = [];
  for (const endpoint of newEndpoints) {
    const targets = await readDebugTargets(endpoint.endpoint);
    endpointTargets.push({
      port: endpoint.port,
      targetCount: targets.length,
      targetDomains: [...new Set(targets.map((item) => targetDomain(item.url)).filter(Boolean))]
    });
  }

  process.stdout.write(`${JSON.stringify({
    profileName,
    exactIdentityConfirmed: true,
    newProcesses,
    newEndpoints: endpointTargets
  }, null, 2)}\n`);
} finally {
  try {
    if (owned) {
      const { page } = await sessionManager.get(DEFAULT_RUNTIME_SETTINGS);
      await stopOwnedVerifiedProfile(
        page,
        owned,
        operationToken,
        Math.max(30_000, DEFAULT_RUNTIME_SETTINGS.timeoutMs)
      );
    }
  } finally {
    await sessionManager.close();
  }
}
