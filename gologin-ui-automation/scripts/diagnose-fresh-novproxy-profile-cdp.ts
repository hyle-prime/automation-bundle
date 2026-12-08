#!/usr/bin/env node
import "dotenv/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { AutomationConfigSchema } from "../src/config/schema.js";
import { CREATION_ADVANCED_DEFAULTS } from "../src/gologin/advancedSettings.js";
import { createProfiles } from "../src/gologin/profiles.js";
import { readProfileRuntime, startProfile } from "../src/gologin/profileRuntime.js";
import { sessionManager } from "../src/core/session.js";
import { isKnownCountry, normalizeCountryCode } from "../src/core/countries.js";
import {
  fetchNovProxyCredentials,
  maskProxy,
  resolveNovProxyKey,
  type ProxyCredential
} from "../src/core/novProxyService.js";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "../src/core/types.js";
import { Logger } from "../src/utils/logger.js";

const execFileAsync = promisify(execFile);

interface Options {
  country: string;
  timeoutMs: number;
  host: "127.0.0.1";
  port: number;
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

interface DiagnosticSummary {
  country: string;
  profileName: string;
  novProxyKeyLoaded: boolean;
  novProxyKeySource: string;
  freshProxyFetched: boolean;
  maskedProxy: string;
  randomLocationOmitted: boolean;
  stopEndpointCalled: false;
  createdExactlyOneProfile: boolean;
  proxyFieldsFilled: boolean;
  preSubmitProxyVerification: boolean;
  rowVisibleAfterCreate: boolean;
  postCreateAdvancedVerificationSkipped: true;
  startResult: string;
  browserWindow: boolean;
  rowStatus: string;
  rowError: string;
  profileProcessFound: boolean;
  debugPortFound: boolean;
  desktopRendererOnly: boolean | null;
  chatGptAuthTargetFound: boolean | null;
  connectOverCdpWorks: boolean | null;
  attachNote: string;
  processes: SanitizedProcess[];
  endpoints: EndpointSummary[];
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    country: "US",
    timeoutMs: Number(process.env.GOLOGIN_TIMEOUT_MS || 90_000),
    host: "127.0.0.1",
    port: Number(process.env.GOLOGIN_DEBUG_PORT || 9223)
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--country") options.country = argv[++index] ?? "";
    else if (arg === "--timeout") options.timeoutMs = Number(argv[++index] ?? options.timeoutMs);
    else if (arg === "--port") options.port = Number(argv[++index] ?? options.port);
    else throw new Error(`Unknown option: ${arg}`);
  }
  options.country = normalizeCountryCode(options.country);
  if (!isKnownCountry(options.country)) throw new Error(`Unsupported country: ${options.country}`);
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 10_000 || options.timeoutMs > 180_000) {
    throw new Error("--timeout must be an integer from 10000 to 180000.");
  }
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) {
    throw new Error("--port must be an integer from 1024 to 65535.");
  }
  return options;
}

function runtimeSettings(options: Options): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    debugHost: options.host,
    debugPort: options.port,
    timeoutMs: options.timeoutMs,
    novProxy: {
      ...DEFAULT_RUNTIME_SETTINGS.novProxy,
      state: "Random",
      city: "Random"
    }
  };
}

function profileName(country: string): string {
  const stamp = new Date().toISOString()
    .replace(/\D/g, "")
    .slice(0, 14);
  return `cdp-novproxy-${country}-${stamp}`;
}

function rowError(rowText: string | undefined): string {
  if (!rowText) return "";
  const lines = rowText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errorIndex = lines.findIndex((line) => /^error$/i.test(line));
  if (errorIndex >= 0) return lines.slice(errorIndex + 1, errorIndex + 3).join(" | ");
  return lines.find((line) => /choose location or proxy|failed|error/i.test(line)) ?? "";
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
    "HasProfileMarker = [bool]($cmd -match '(?i)orbita|gologin-cached-profiles|Gologin\\\\profiles|GoLogin\\\\profiles');",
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
    .map((row) => {
      const port = Number(row.RemoteDebugPort);
      return {
        process: String(row.Process ?? ""),
        pid: Number(row.PID ?? 0),
        windowTitle: String(row.WindowTitle ?? ""),
        hasProfileMarker: Boolean(row.HasProfileMarker),
        hasRemoteDebugPort: Boolean(row.HasRemoteDebugPort),
        remoteDebugPort: Number.isInteger(port) && port > 0 ? port : null,
        hasRemoteDebugAddress: Boolean(row.HasRemoteDebugAddress),
        hasRemoteDebugPipe: Boolean(row.HasRemoteDebugPipe)
      };
    })
    .filter((row) => row.process && row.pid);
}

function newProfileProcessFound(before: SanitizedProcess[], after: SanitizedProcess[], profile: string): boolean {
  const beforePids = new Set(before.map((item) => item.pid));
  const profileLower = profile.toLowerCase();
  return after.some((item) =>
    !beforePids.has(item.pid)
    && (
      item.hasProfileMarker
      || item.hasRemoteDebugPort
      || item.windowTitle.toLowerCase().includes(profileLower)
      || /orbita|chrome/i.test(item.process)
    )
  );
}

async function waitForBrowserWindow(profile: string, before: SanitizedProcess[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const after = await listSanitizedProcesses().catch(() => []);
    if (newProfileProcessFound(before, after, profile)) return true;
    if (after.some((item) => item.windowTitle.toLowerCase().includes(profile.toLowerCase()))) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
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

function isDesktopOnlyEndpoint(endpoint: EndpointSummary): boolean {
  return endpoint.targets.length === 1 && endpoint.targets[0]?.domain === "127.0.0.1:7654";
}

function isLikelyProfileEndpoint(endpoint: EndpointSummary, desktopPort: number): boolean {
  if (!endpoint.reachable) return false;
  if (endpoint.port !== desktopPort) return true;
  return endpoint.targets.some((target) =>
    target.domain
    && target.domain !== "127.0.0.1:7654"
    && target.domain !== "localhost:7654"
  );
}

async function createFreshProfile({
  runtime,
  country,
  name,
  proxy,
  logger
}: {
  runtime: RuntimeSettings;
  country: string;
  name: string;
  proxy: ProxyCredential;
  logger: Logger;
}): Promise<boolean> {
  const { page } = await sessionManager.get(runtime);
  const config = AutomationConfigSchema.parse({
    dryRun: false,
    stopOnError: true,
    batchSize: "auto",
    timeoutMs: runtime.timeoutMs,
    profiles: [{
      name,
      advanced: CREATION_ADVANCED_DEFAULTS,
      proxy: {
        type: runtime.novProxy.protocol,
        host: proxy.host,
        port: proxy.port,
        username: proxy.username,
        password: proxy.password
      }
    }]
  });
  const result = await createProfiles(page, config, logger, true, undefined, {
    verificationMode: "proxy-pre-submit",
    applyAdvancedDuringCreate: true
  });
  return result.requested === 1
    && result.success === 1
    && result.outcomes.length === 1
    && result.outcomes[0]?.name === name
    && result.outcomes[0]?.status === "success"
    && Boolean(country);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const runtime = runtimeSettings(options);
  const name = profileName(options.country);
  const logger = new Logger("diagnose-fresh-novproxy-profile-cdp");
  const summary: DiagnosticSummary = {
    country: options.country,
    profileName: name,
    novProxyKeyLoaded: false,
    novProxyKeySource: "none",
    freshProxyFetched: false,
    maskedProxy: "",
    randomLocationOmitted: runtime.novProxy.state === "Random" && runtime.novProxy.city === "Random",
    stopEndpointCalled: false,
    createdExactlyOneProfile: false,
    proxyFieldsFilled: false,
    preSubmitProxyVerification: false,
    rowVisibleAfterCreate: false,
    postCreateAdvancedVerificationSkipped: true,
    startResult: "not_started",
    browserWindow: false,
    rowStatus: "unknown",
    rowError: "",
    profileProcessFound: false,
    debugPortFound: false,
    desktopRendererOnly: null,
    chatGptAuthTargetFound: null,
    connectOverCdpWorks: null,
    attachNote: "",
    processes: [],
    endpoints: []
  };

  try {
    const keyStatus = await resolveNovProxyKey(runtime.novProxy);
    summary.novProxyKeyLoaded = Boolean(keyStatus.key);
    summary.novProxyKeySource = keyStatus.source;
    console.log(`novProxyKeyLoaded=${summary.novProxyKeyLoaded ? "pass" : "fail"} source=${keyStatus.source} key=***`);
    if (!keyStatus.key) throw new Error("NovProxy key is not configured.");

    const proxies = await fetchNovProxyCredentials({
      key: keyStatus.key,
      country: options.country,
      state: runtime.novProxy.state,
      city: runtime.novProxy.city,
      port: runtime.novProxy.startingPort,
      protocol: runtime.novProxy.protocol,
      num: 1
    }, logger);
    const proxy = proxies[0];
    if (!proxy) throw new Error("NovProxy returned no proxy.");
    summary.freshProxyFetched = true;
    summary.maskedProxy = maskProxy(proxy) ?? "";
    console.log(`freshProxyFetched=pass proxy=${summary.maskedProxy}`);

    const created = await createFreshProfile({
      runtime,
      country: options.country,
      name,
      proxy,
      logger
    });
    summary.createdExactlyOneProfile = created;
    summary.proxyFieldsFilled = created;
    summary.preSubmitProxyVerification = created;
    summary.rowVisibleAfterCreate = created;
    if (!created) throw new Error("Fresh NovProxy profile was not created successfully.");

    const { page } = await sessionManager.get(runtime);
    const beforeProcesses = await listSanitizedProcesses().catch(() => []);
    const beforeRow = await readProfileRuntime(page, name).catch(() => null);
    console.log(`profile=${name} rowStatusBefore=${beforeRow?.status ?? "unknown"}`);
    summary.startResult = await startProfile(page, name, runtime.timeoutMs).catch((error) =>
      `error:${error instanceof Error ? error.message : String(error)}`
    );
    const afterRow = await readProfileRuntime(page, name).catch(() => null);
    summary.rowStatus = afterRow?.status ?? "unknown";
    summary.rowError = rowError(afterRow?.rowText);
    summary.browserWindow = summary.startResult === "running" || summary.rowStatus === "running"
      ? await waitForBrowserWindow(name, beforeProcesses, Math.min(90_000, runtime.timeoutMs))
      : false;
    summary.processes = await listSanitizedProcesses().catch(() => []);
    summary.profileProcessFound = newProfileProcessFound(beforeProcesses, summary.processes, name)
      || summary.processes.some((item) => item.windowTitle.toLowerCase().includes(name.toLowerCase()));

    console.log(`profile=${name} startResult=${summary.startResult} rowStatus=${summary.rowStatus} browserWindow=${summary.browserWindow ? "yes" : "no"} rowError=${summary.rowError}`);
    if (!summary.browserWindow) {
      summary.attachNote = "profile_start_failed_fresh_proxy";
      console.log(JSON.stringify(summary, null, 2));
      process.exitCode = 1;
      return;
    }

    const ports = new Set<number>([options.port]);
    for (const process of summary.processes) {
      if (process.hasRemoteDebugPort && process.remoteDebugPort) ports.add(process.remoteDebugPort);
    }
    summary.debugPortFound = [...ports].some((port) => port !== options.port);
    for (const port of [...ports].sort((left, right) => left - right)) {
      summary.endpoints.push(await probeEndpoint(options.host, port));
    }

    const desktopEndpoint = summary.endpoints.find((endpoint) => endpoint.port === options.port);
    summary.desktopRendererOnly = desktopEndpoint ? isDesktopOnlyEndpoint(desktopEndpoint) : null;
    summary.chatGptAuthTargetFound = summary.endpoints.some((endpoint) =>
      endpoint.targets.some((target) => isChatGptDomain(target.domain))
    );

    const profileEndpoint = summary.endpoints.find((endpoint) => isLikelyProfileEndpoint(endpoint, options.port));
    if (!profileEndpoint) {
      summary.connectOverCdpWorks = false;
      summary.attachNote = "Profile started, but no profile-browser CDP endpoint was discovered.";
      console.log(JSON.stringify(summary, null, 2));
      process.exitCode = 1;
      return;
    }

    try {
      const browser = await chromium.connectOverCDP(`http://${options.host}:${profileEndpoint.port}`, {
        timeout: 10_000
      });
      await browser.close().catch(() => undefined);
      summary.connectOverCdpWorks = true;
      summary.attachNote = `Connected to profile browser CDP port ${profileEndpoint.port}.`;
    } catch (error) {
      summary.connectOverCdpWorks = false;
      summary.attachNote = error instanceof Error ? error.message : String(error);
    }

    console.log(JSON.stringify(summary, null, 2));
    if (!summary.connectOverCdpWorks) process.exitCode = 1;
  } finally {
    await sessionManager.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}).finally(async () => {
  await sessionManager.close();
});
