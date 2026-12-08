#!/usr/bin/env node
import "dotenv/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { AutomationConfigSchema } from "../src/config/schema.js";
import { CREATION_ADVANCED_DEFAULTS } from "../src/gologin/advancedSettings.js";
import { createProfiles, readAllProfileNames } from "../src/gologin/profiles.js";
import { startProfile, readProfileRuntime } from "../src/gologin/profileRuntime.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "../src/core/types.js";
import { Logger } from "../src/utils/logger.js";

const execFileAsync = promisify(execFile);

interface Options {
  profile: string;
  autoPickStartable: boolean;
  host: "127.0.0.1";
  port: number;
  timeoutMs: number;
  appPath?: string;
}

interface SanitizedProcess {
  process: string;
  pid: number;
  windowTitle: string;
  hasProfileMarker: boolean;
  hasRemoteDebugPort: boolean;
  remoteDebugPort: number | null;
  hasRemoteDebugAddress: boolean;
  hasRemoteDebugPipe: boolean;
}

interface TargetSummary {
  type: string;
  domain: string;
}

interface EndpointSummary {
  port: number;
  reachable: boolean;
  product: string;
  targets: TargetSummary[];
}

interface ProfileStartAttempt {
  profile: string;
  startResult: string;
  rowError: string;
  notes: string;
  windowAppeared: boolean;
  created: boolean;
}

const STARTABLE_CANDIDATES = ["US-001", "profile-044", "profile-002", "profile-003"];

function parseArgs(argv: string[]): Options {
  const options: Options = {
    profile: "",
    autoPickStartable: false,
    host: "127.0.0.1",
    port: Number(process.env.GOLOGIN_DEBUG_PORT || 9223),
    timeoutMs: Number(process.env.GOLOGIN_TIMEOUT_MS || 60_000)
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--profile") options.profile = argv[++index] ?? "";
    else if (arg === "--auto-pick-startable") options.autoPickStartable = true;
    else if (arg === "--port") options.port = Number(argv[++index] ?? options.port);
    else if (arg === "--timeout") options.timeoutMs = Number(argv[++index] ?? options.timeoutMs);
    else if (arg === "--app-path") options.appPath = argv[++index];
    else throw new Error(`Unknown option: ${arg}`);
  }
  options.profile = options.profile.trim();
  if (!options.profile && !options.autoPickStartable) {
    throw new Error("Usage: npx tsx scripts/diagnose-profile-browser-cdp.ts --profile <profile-name> [--auto-pick-startable]");
  }
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) {
    throw new Error("--port must be an integer from 1024 to 65535.");
  }
  return options;
}

function settings(options: Options): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    appPath: options.appPath,
    debugHost: options.host,
    debugPort: options.port,
    timeoutMs: options.timeoutMs
  };
}

function domainOnly(url: unknown): string {
  if (typeof url !== "string" || !url) return "";
  try {
    return new URL(url).host;
  } catch {
    const match = url.match(/^([a-z][a-z0-9+.-]*:\/\/)?([^/?#]+)/i);
    return match?.[2] ?? "";
  }
}

function isChatGptDomain(domain: string): boolean {
  return /^chatgpt\.com$/i.test(domain) || /^auth\.openai\.com$/i.test(domain);
}

async function fetchJson<T>(url: string, timeoutMs = 1500): Promise<T | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    return await response.json() as T;
  } catch {
    return null;
  }
}

async function waitForProfileWindow(profile: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const processes = await listSanitizedProcesses();
    if (processes.some((item) => item.windowTitle.toLowerCase().includes(profile.toLowerCase()))) return true;
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return false;
}

function rowError(rowText: string | undefined): string {
  if (!rowText) return "";
  const lines = rowText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errorIndex = lines.findIndex((line) => /^error$/i.test(line));
  if (errorIndex >= 0) return lines.slice(errorIndex + 1, errorIndex + 3).join(" | ");
  const location = lines.find((line) => /choose location or proxy/i.test(line));
  return location ?? "";
}

async function tryStartProfile(page: Awaited<ReturnType<typeof sessionManager.get>>["page"], profile: string, timeoutMs: number, created = false): Promise<ProfileStartAttempt> {
  const before = await readProfileRuntime(page, profile).catch(() => null);
  console.log(`profile=${profile} statusBefore=${before?.status ?? "unknown"}`);
  const startResult = await startProfile(page, profile, timeoutMs).catch((error) =>
    `error:${error instanceof Error ? error.message : String(error)}`
  );
  const after = await readProfileRuntime(page, profile).catch(() => null);
  const windowAppeared = await waitForProfileWindow(profile, Math.min(60_000, timeoutMs));
  const notes = after?.rowText.split(/\r?\n/).slice(0, 8).join(" | ") ?? "";
  const attempt = {
    profile,
    startResult,
    rowError: rowError(after?.rowText),
    notes,
    windowAppeared,
    created
  };
  console.log(`profile=${profile} startResult=${attempt.startResult} windowAppeared=${attempt.windowAppeared ? "yes" : "no"} rowError=${attempt.rowError || ""}`);
  return attempt;
}

function nextDisposableName(existingNames: string[]): string {
  const occupied = new Set(existingNames.map((name) => name.toLowerCase()));
  for (let index = 1; index <= 99; index += 1) {
    const name = `cdp-test-${index.toString().padStart(3, "0")}`;
    if (!occupied.has(name.toLowerCase())) return name;
  }
  throw new Error("Could not choose a disposable cdp-test profile name.");
}

async function createDisposableDirectProfile(page: Awaited<ReturnType<typeof sessionManager.get>>["page"], timeoutMs: number): Promise<string> {
  const existingNames = await readAllProfileNames(page);
  const name = nextDisposableName(existingNames);
  const logger = new Logger("diagnose-profile-browser-cdp");
  const config = AutomationConfigSchema.parse({
    dryRun: false,
    stopOnError: true,
    batchSize: "auto",
    timeoutMs,
    profiles: [{
      name,
      advanced: CREATION_ADVANCED_DEFAULTS
    }]
  });
  console.log(`creatingDisposableProfile=${name}`);
  const result = await createProfiles(page, config, logger, true, undefined, {
    verificationMode: "fast-create",
    applyAdvancedDuringCreate: true
  });
  const created = result.outcomes.find((outcome) => outcome.name === name && outcome.status === "success");
  if (!created) throw new Error(`Disposable direct profile ${name} was not created successfully.`);
  return name;
}

async function pickStartableProfile(page: Awaited<ReturnType<typeof sessionManager.get>>["page"], timeoutMs: number): Promise<{
  selectedProfile: string | null;
  attempts: ProfileStartAttempt[];
  disposableCreated: boolean;
}> {
  const attempts: ProfileStartAttempt[] = [];
  for (const profile of STARTABLE_CANDIDATES) {
    const attempt = await tryStartProfile(page, profile, timeoutMs);
    attempts.push(attempt);
    if (attempt.windowAppeared) return { selectedProfile: profile, attempts, disposableCreated: false };
  }

  const disposable = await createDisposableDirectProfile(page, timeoutMs);
  const disposableAttempt = await tryStartProfile(page, disposable, timeoutMs, true);
  attempts.push(disposableAttempt);
  return {
    selectedProfile: disposableAttempt.windowAppeared ? disposable : null,
    attempts,
    disposableCreated: true
  };
}

async function listSanitizedProcesses(): Promise<SanitizedProcess[]> {
  const command = [
    "$procTitles = @{};",
    "Get-Process | ForEach-Object { $procTitles[[int]$_.Id] = [string]$_.MainWindowTitle };",
    "$items = @();",
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(chrome|orbita|gologin).*\\.exe$' } | ForEach-Object {",
    "$cmd = [string]$_.CommandLine;",
    "$port = $null;",
    "if ($cmd -match '--remote-debugging-port=(\\d+)') { $port = [int]$Matches[1] }",
    "$pidValue = [int]$_.ProcessId;",
    "$items += [PSCustomObject]@{",
    "Process = [string]$_.Name;",
    "PID = $pidValue;",
    "WindowTitle = [string]$procTitles[$pidValue];",
    "HasProfileMarker = [bool]($cmd -match '(?i)orbita|gologin-cached-profiles|Gologin\\\\profiles');",
    "HasRemoteDebugPort = [bool]($cmd -match '--remote-debugging-port=\\d+');",
    "RemoteDebugPort = $port;",
    "HasRemoteDebugAddress = [bool]($cmd -match '--remote-debugging-address=');",
    "HasRemoteDebugPipe = [bool]($cmd -match '--remote-debugging-pipe')",
    "}",
    "};",
    "$items | Sort-Object Process, PID | ConvertTo-Json -Compress"
  ].join(" ");
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    command
  ], { timeout: 10_000 });
  const parsed = stdout.trim() ? JSON.parse(stdout) as unknown : [];
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
    .map((row) => ({
      process: String(row.Process ?? ""),
      pid: Number(row.PID ?? 0),
      windowTitle: String(row.WindowTitle ?? ""),
      hasProfileMarker: Boolean(row.HasProfileMarker),
      hasRemoteDebugPort: Boolean(row.HasRemoteDebugPort),
      remoteDebugPort: Number.isInteger(Number(row.RemoteDebugPort)) ? Number(row.RemoteDebugPort) : null,
      hasRemoteDebugAddress: Boolean(row.HasRemoteDebugAddress),
      hasRemoteDebugPipe: Boolean(row.HasRemoteDebugPipe)
    }))
    .filter((row) => row.process && row.pid);
}

async function probeEndpoint(host: string, port: number): Promise<EndpointSummary> {
  const version = await fetchJson<{ Browser?: string }>(`http://${host}:${port}/json/version`);
  const targets = await fetchJson<Array<{ type?: string; url?: string }>>(`http://${host}:${port}/json/list`);
  return {
    port,
    reachable: Boolean(version || targets),
    product: version?.Browser ?? "",
    targets: Array.isArray(targets)
      ? targets.map((target) => ({
          type: String(target.type ?? ""),
          domain: domainOnly(target.url)
        }))
      : []
  };
}

function printTable(title: string, rows: Record<string, unknown>[]): void {
  console.log(`\n${title}`);
  if (rows.length) console.table(rows);
  else console.log("(none)");
}

const options = parseArgs(process.argv.slice(2));
const runtime = settings(options);
let attachWorks = false;
let attachNote = "";
let selectedProfile = options.profile;
let attempts: ProfileStartAttempt[] = [];
let disposableCreated = false;

try {
  console.log(`diagnosticProfile=${options.profile || "(auto-pick)"}`);
  const desktop = await fetchJson<{ Browser?: string }>(`http://${options.host}:${options.port}/json/version`);
  console.log(`desktopCdpReachable=${desktop ? "yes" : "no"}`);
  if (!desktop) throw new Error(`GoLogin Desktop CDP is not reachable on ${options.host}:${options.port}.`);

  const { page } = await sessionManager.get(runtime);
  if (options.autoPickStartable) {
    const picked = await pickStartableProfile(page, runtime.timeoutMs);
    selectedProfile = picked.selectedProfile ?? "";
    attempts = picked.attempts;
    disposableCreated = picked.disposableCreated;
  } else {
    const attempt = await tryStartProfile(page, options.profile, runtime.timeoutMs);
    attempts = [attempt];
    selectedProfile = attempt.windowAppeared ? options.profile : "";
  }
  printTable("Profile Startability", attempts.map((attempt) => ({
    Profile: attempt.profile,
    StartResult: attempt.windowAppeared ? "pass" : "fail",
    RowError: attempt.rowError,
    Created: attempt.created ? "yes" : "no",
    Notes: attempt.notes
  })));
  console.log(`selectedProfile=${selectedProfile || ""}`);
  console.log(`disposableCreated=${disposableCreated ? "yes" : "no"}`);

  if (!selectedProfile) {
    attachNote = "No candidate profile started, so CDP diagnosis was not reached.";
    console.log(`playwrightAttach=not-reached`);
    console.log(`playwrightAttachNote=${attachNote}`);
    process.exitCode = 1;
    throw new Error(attachNote);
  }

  const processes = await listSanitizedProcesses();
  printTable("Process Discovery", processes.map((item) => ({
    PID: item.pid,
    Process: item.process,
    WindowTitle: item.windowTitle,
    HasProfileMarker: item.hasProfileMarker ? "yes" : "no",
    HasRemoteDebugPort: item.hasRemoteDebugPort ? "yes" : "no",
    Port: item.remoteDebugPort ?? "",
    HasRemoteDebugAddress: item.hasRemoteDebugAddress ? "yes" : "no",
    HasRemoteDebugPipe: item.hasRemoteDebugPipe ? "yes" : "no"
  })));

  const ports = new Set<number>([options.port]);
  for (const item of processes) {
    if (item.hasRemoteDebugPort && item.remoteDebugPort) ports.add(item.remoteDebugPort);
  }

  const endpoints: EndpointSummary[] = [];
  for (const port of [...ports].sort((a, b) => a - b)) {
    endpoints.push(await probeEndpoint(options.host, port));
  }
  printTable("CDP Endpoint Discovery", endpoints.map((endpoint) => ({
    Port: endpoint.port,
    Reachable: endpoint.reachable ? "yes" : "no",
    Product: endpoint.product,
    TargetCount: endpoint.targets.length,
    TargetDomains: [...new Set(endpoint.targets.map((target) => target.domain).filter(Boolean))].join(", ")
  })));
  printTable("CDP Targets", endpoints.flatMap((endpoint) =>
    endpoint.targets.map((target) => ({
      Port: endpoint.port,
      Type: target.type,
      Domain: target.domain
    }))
  ));

  const chatGptEndpoint = endpoints.find((endpoint) =>
    endpoint.targets.some((target) => isChatGptDomain(target.domain))
  );
  if (!chatGptEndpoint) {
    attachNote = "No ChatGPT/Auth target was visible on any reachable CDP endpoint.";
  } else {
    try {
      await chromium.connectOverCDP(`http://${options.host}:${chatGptEndpoint.port}`, {
        timeout: 10_000
      });
      attachWorks = true;
      attachNote = `Connected to port ${chatGptEndpoint.port}.`;
    } catch (error) {
      attachNote = error instanceof Error ? error.message : String(error);
    }
  }

  console.log(`playwrightAttach=${attachWorks ? "pass" : "fail"}`);
  console.log(`playwrightAttachNote=${attachNote}`);
  const desktopTargets = endpoints.find((endpoint) => endpoint.port === options.port)?.targets ?? [];
  console.log(`desktopRendererOnly=${desktopTargets.length === 1 && desktopTargets[0]?.domain === "127.0.0.1:7654" ? "yes" : "no"}`);
  console.log(`profileTargetsVisibleOnDesktopPort=${desktopTargets.some((target) => isChatGptDomain(target.domain)) ? "yes" : "no"}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await sessionManager.close();
}
