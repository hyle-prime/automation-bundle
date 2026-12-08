#!/usr/bin/env node
import "dotenv/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Page } from "playwright";
import { chromium } from "playwright";
import { AutomationConfigSchema } from "../src/config/schema.js";
import {
  CREATION_ADVANCED_DEFAULTS,
  openAdvancedTab,
  openExistingProfileSettings,
  saveExistingProfileSettings
} from "../src/gologin/advancedSettings.js";
import { createProfiles } from "../src/gologin/profiles.js";
import { readProfileRuntime, startProfile, stopProfile } from "../src/gologin/profileRuntime.js";
import { controlNearText } from "../src/gologin/formControls.js";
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
  desktopPort: number;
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

interface EndpointSummary {
  port: number;
  reachable: boolean;
  product: string;
  targetCount: number;
  targets: Array<{ type: string; domain: string }>;
}

interface UiFindings {
  profileSettings: string[];
  advanced: string[];
  browserSettings: string[];
  globalSettings: string[];
  launchArguments: string[];
}

interface DebugTest {
  settingFound: boolean;
  appliedToOneProfileOnly: boolean;
  debugPort: number | null;
  profileStillStarts: boolean | null;
  debugPortOpens: boolean | null;
  playwrightAttachWorks: boolean | null;
  note: string;
}

interface Summary {
  country: string;
  profileName: string;
  freshProxyFetched: boolean;
  maskedProxy: string;
  freshProfileCreated: boolean;
  profileStarted: boolean;
  browserWindowOpened: boolean;
  rowStatus: string;
  rowError: string;
  currentProfileProcessFound: boolean;
  currentHasRemoteDebugPort: boolean;
  currentDesktopRendererOnly: boolean | null;
  currentChatGptAuthTargetFound: boolean;
  currentConnectOverCdpWorks: boolean;
  uiFindings: UiFindings;
  debugTest: DebugTest;
  processes: SanitizedProcess[];
  endpoints: EndpointSummary[];
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    country: "US",
    timeoutMs: Number(process.env.GOLOGIN_TIMEOUT_MS || 90_000),
    host: "127.0.0.1",
    desktopPort: Number(process.env.GOLOGIN_DEBUG_PORT || 9223)
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--country") options.country = argv[++index] ?? "";
    else if (arg === "--timeout") options.timeoutMs = Number(argv[++index] ?? options.timeoutMs);
    else if (arg === "--port") options.desktopPort = Number(argv[++index] ?? options.desktopPort);
    else throw new Error(`Unknown option: ${arg}`);
  }
  options.country = normalizeCountryCode(options.country);
  if (!isKnownCountry(options.country)) throw new Error(`Unsupported country: ${options.country}`);
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 10_000 || options.timeoutMs > 180_000) {
    throw new Error("--timeout must be an integer from 10000 to 180000.");
  }
  if (!Number.isInteger(options.desktopPort) || options.desktopPort < 1024 || options.desktopPort > 65535) {
    throw new Error("--port must be an integer from 1024 to 65535.");
  }
  return options;
}

function runtimeSettings(options: Options): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    debugHost: options.host,
    debugPort: options.desktopPort,
    timeoutMs: options.timeoutMs,
    novProxy: {
      ...DEFAULT_RUNTIME_SETTINGS.novProxy,
      state: "Random",
      city: "Random"
    }
  };
}

function profileName(country: string): string {
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return `cdp-options-${country}-${stamp}`;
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
  const sanitizedTargets = Array.isArray(targets)
    ? targets.map((target) => ({
        type: String(target.type ?? ""),
        domain: domainOnly(target.url)
      }))
    : [];
  return {
    port,
    reachable: Boolean(version || targets),
    product: version?.Browser ?? "",
    targetCount: sanitizedTargets.length,
    targets: sanitizedTargets
  };
}

function isDesktopOnlyEndpoint(endpoint: EndpointSummary): boolean {
  return endpoint.targets.length === 1 && endpoint.targets[0]?.domain === "127.0.0.1:7654";
}

async function probePorts(host: string, desktopPort: number, processes: SanitizedProcess[]): Promise<EndpointSummary[]> {
  const ports = new Set<number>([desktopPort]);
  for (const process of processes) {
    if (process.hasRemoteDebugPort && process.remoteDebugPort) ports.add(process.remoteDebugPort);
  }
  const endpoints: EndpointSummary[] = [];
  for (const port of [...ports].sort((left, right) => left - right)) {
    endpoints.push(await probeEndpoint(host, port));
  }
  return endpoints;
}

async function portReachable(host: string, port: number): Promise<boolean> {
  return Boolean(await fetchJson<unknown>(`http://${host}:${port}/json/version`, 1000));
}

async function chooseDebugPort(host: string): Promise<number> {
  const base = 9400 + (Date.now() % 400);
  for (let offset = 0; offset < 10; offset += 1) {
    const port = base + offset;
    if (!(await portReachable(host, port))) return port;
  }
  throw new Error("Could not choose a free bounded local debug port.");
}

function uniqueRelevantLines(lines: string[], limit = 30): string[] {
  const pattern = /remote|debug|devtools|launch|argument|flag|orbita|browser|port|extra/i;
  return [...new Set(
    lines
      .map((line) => line.trim().replace(/\s+/g, " "))
      .filter((line) => line && pattern.test(line))
  )].slice(0, limit);
}

async function scanVisibleUi(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    function visible(element: Element): boolean {
      const item = element as HTMLElement;
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      return Boolean(rect.width && rect.height)
        && style.visibility !== "hidden"
        && style.display !== "none"
        && rect.right > 0
        && rect.bottom > 0
        && rect.left < window.innerWidth
        && rect.top < window.innerHeight;
    }
    return [...document.querySelectorAll("input,textarea,button,label,div,span,[role=tab],[role=button],[role=combobox]")]
      .filter(visible)
      .map((element) => {
        const input = element as HTMLInputElement;
        const text = [
          input.placeholder,
          element.getAttribute("aria-label"),
          element.getAttribute("title"),
          input.value,
          (element as HTMLElement).innerText || element.textContent || ""
        ].filter(Boolean).join(" ");
        return text.replace(/\s+/g, " ").trim().slice(0, 220);
      })
      .filter(Boolean);
  }).then(uniqueRelevantLines);
}

async function clickTabIfVisible(page: Page, tabName: string): Promise<boolean> {
  const tab = page.getByRole("tab", { name: tabName, exact: true })
    .or(page.getByText(tabName, { exact: true }))
    .first();
  if (!(await tab.isVisible().catch(() => false))) return false;
  await tab.click().catch(() => undefined);
  await page.waitForTimeout(500);
  return true;
}

async function inspectUiFindings(page: Page, profile: string): Promise<UiFindings> {
  const findings: UiFindings = {
    profileSettings: [],
    advanced: [],
    browserSettings: [],
    globalSettings: [],
    launchArguments: []
  };

  const profileConfig = AutomationConfigSchema.parse({ profiles: [{ name: profile }] }).profiles[0]!;
  if (await openExistingProfileSettings(page, profileConfig)) {
    findings.profileSettings = await scanVisibleUi(page);
    for (const tabName of ["Overview", "Proxy", "Timezone", "Geolocation", "Advanced"]) {
      await clickTabIfVisible(page, tabName);
      const lines = await scanVisibleUi(page);
      if (tabName === "Advanced") findings.advanced = lines;
      if (/Overview|Advanced/i.test(tabName)) {
        findings.browserSettings = [...new Set([...findings.browserSettings, ...lines])].slice(0, 30);
      }
    }
    findings.launchArguments = await findLaunchArgumentsControl(page) ? ["Launch arguments field is visible in profile Advanced settings."] : [];
  }

  await page.evaluate(() => {
    window.location.hash = "#/profileList";
  }).catch(() => undefined);
  await page.waitForTimeout(1000);
  findings.globalSettings = await scanVisibleUi(page);
  return findings;
}

async function findLaunchArgumentsControl(page: Page) {
  await openAdvancedTab(page).catch(() => false);
  const addLaunchArguments = page.getByText(/Add launch arguments|Launch arguments/i).last();
  if (await addLaunchArguments.isVisible().catch(() => false)) {
    await addLaunchArguments.click().catch(() => undefined);
    await page.waitForTimeout(500);
  }

  const placeholder = page.getByPlaceholder(/Launch arguments/i).first();
  if (await placeholder.isVisible().catch(() => false)) return placeholder;

  const nearby = await controlNearText(page, "Launch arguments", "textarea,input");
  if (nearby && await nearby.isVisible().catch(() => false)) return nearby;

  await page.evaluate(() => {
    document.querySelectorAll("[data-gologin-launch-args-control]").forEach((element) => {
      element.removeAttribute("data-gologin-launch-args-control");
    });
    function visible(element: Element): boolean {
      const item = element as HTMLElement;
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      return Boolean(rect.width && rect.height)
        && style.visibility !== "hidden"
        && style.display !== "none"
        && rect.right > 0
        && rect.bottom > 0
        && rect.left < window.innerWidth
        && rect.top < window.innerHeight;
    }
    const controls = document.querySelectorAll("textarea,input");
    for (let index = 0; index < controls.length; index += 1) {
      const control = controls[index] as HTMLInputElement | HTMLTextAreaElement;
      if (!visible(control)) continue;
      let text = `${control.placeholder || ""} ${control.getAttribute("aria-label") || ""} ${control.getAttribute("title") || ""}`;
      let node = control.parentElement;
      for (let depth = 0; depth < 4 && node; depth += 1) {
        text += ` ${node.innerText || node.textContent || ""}`;
        node = node.parentElement;
      }
      if (/launch\s+arguments?/i.test(text)) {
        control.setAttribute("data-gologin-launch-args-control", "true");
        return;
      }
    }
  }).catch(() => undefined);
  const tagged = page.locator('[data-gologin-launch-args-control="true"]').first();
  return await tagged.isVisible().catch(() => false) ? tagged : null;
}

async function setLaunchArguments(page: Page, profile: string, args: string[], logger: Logger): Promise<boolean> {
  const profileConfig = AutomationConfigSchema.parse({ profiles: [{ name: profile }] }).profiles[0]!;
  if (!(await openExistingProfileSettings(page, profileConfig))) return false;
  const control = await findLaunchArgumentsControl(page);
  if (!control) return false;
  const value = args.join("\n");
  await control.fill(value).catch(() => undefined);
  await control.press("Tab").catch(() => undefined);
  const entered = await control.inputValue()
    .then((current) => current === value)
    .catch(() => false);
  if (!entered) {
    await logger.write({
      action: "advanced:launchArgs",
      profile,
      status: "failed",
      message: "Launch arguments field was visible but did not accept the debug arguments"
    });
    return false;
  }
  await logger.write({
    action: "advanced:launchArgs",
    profile,
    status: "success",
    message: "Debug launch arguments entered for diagnostic profile only"
  });
  await saveExistingProfileSettings(page, 30_000);
  return true;
}

async function clearLaunchArguments(page: Page, profile: string): Promise<boolean> {
  const profileConfig = AutomationConfigSchema.parse({ profiles: [{ name: profile }] }).profiles[0]!;
  if (!(await openExistingProfileSettings(page, profileConfig))) return false;
  const control = await findLaunchArgumentsControl(page);
  if (!control) return false;
  await control.fill("");
  await control.press("Tab").catch(() => undefined);
  await saveExistingProfileSettings(page, 30_000);
  return true;
}

async function createFreshProfile({
  runtime,
  name,
  proxy,
  logger
}: {
  runtime: RuntimeSettings;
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
    && result.outcomes[0]?.status === "success";
}

async function attemptConnect(host: string, endpoint: EndpointSummary): Promise<boolean> {
  try {
    const browser = await chromium.connectOverCDP(`http://${host}:${endpoint.port}`, { timeout: 10_000 });
    await browser.close().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

async function testUiLaunchArguments({
  page,
  host,
  desktopPort,
  profile,
  runtime,
  logger
}: {
  page: Page;
  host: "127.0.0.1";
  desktopPort: number;
  profile: string;
  runtime: RuntimeSettings;
  logger: Logger;
}): Promise<DebugTest> {
  const profileConfig = AutomationConfigSchema.parse({ profiles: [{ name: profile }] }).profiles[0]!;
  if (!(await openExistingProfileSettings(page, profileConfig))) {
    return {
      settingFound: false,
      appliedToOneProfileOnly: false,
      debugPort: null,
      profileStillStarts: null,
      debugPortOpens: null,
      playwrightAttachWorks: null,
      note: "Profile settings could not be reopened for UI debug test."
    };
  }
  const settingFound = Boolean(await findLaunchArgumentsControl(page));
  const result: DebugTest = {
    settingFound,
    appliedToOneProfileOnly: false,
    debugPort: null,
    profileStillStarts: null,
    debugPortOpens: null,
    playwrightAttachWorks: null,
    note: settingFound ? "Launch arguments field found." : "No launch/debug field found in inspected UI."
  };
  if (!settingFound) return result;

  await stopProfile(page, profile, runtime.timeoutMs).catch(() => "unknown");
  const debugPort = await chooseDebugPort(host);
  result.debugPort = debugPort;
  const applied = await setLaunchArguments(page, profile, [
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${debugPort}`
  ], logger);
  result.appliedToOneProfileOnly = applied;
  if (!applied) {
    result.note = "Launch arguments field was found, but it could not be saved through UI.";
    return result;
  }

  const before = await listSanitizedProcesses().catch(() => []);
  const startResult = await startProfile(page, profile, runtime.timeoutMs).catch((error) =>
    `error:${error instanceof Error ? error.message : String(error)}`
  );
  const afterRow = await readProfileRuntime(page, profile).catch(() => null);
  result.profileStillStarts = startResult === "running" || afterRow?.status === "running";
  if (!result.profileStillStarts) {
    await clearLaunchArguments(page, profile).catch(() => false);
    result.note = "Profile failed to start after launch arguments were saved; attempted to clear launch arguments.";
    return result;
  }

  await waitForBrowserWindow(profile, before, Math.min(90_000, runtime.timeoutMs));
  result.debugPortOpens = await portReachable(host, debugPort);
  if (!result.debugPortOpens) {
    result.playwrightAttachWorks = false;
    result.note = "Profile still starts, but the requested debug port did not open.";
    return result;
  }

  const endpoint = await probeEndpoint(host, debugPort);
  result.playwrightAttachWorks = await attemptConnect(host, endpoint);
  result.note = result.playwrightAttachWorks
    ? `Playwright connected to profile debug port ${debugPort}.`
    : `Debug port ${debugPort} opened, but Playwright could not attach.`;
  if (!result.playwrightAttachWorks) {
    await clearLaunchArguments(page, profile).catch(() => false);
  }
  return result;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const runtime = runtimeSettings(options);
  const name = profileName(options.country);
  const logger = new Logger("diagnose-profile-browser-cdp-options");
  const summary: Summary = {
    country: options.country,
    profileName: name,
    freshProxyFetched: false,
    maskedProxy: "",
    freshProfileCreated: false,
    profileStarted: false,
    browserWindowOpened: false,
    rowStatus: "unknown",
    rowError: "",
    currentProfileProcessFound: false,
    currentHasRemoteDebugPort: false,
    currentDesktopRendererOnly: null,
    currentChatGptAuthTargetFound: false,
    currentConnectOverCdpWorks: false,
    uiFindings: {
      profileSettings: [],
      advanced: [],
      browserSettings: [],
      globalSettings: [],
      launchArguments: []
    },
    debugTest: {
      settingFound: false,
      appliedToOneProfileOnly: false,
      debugPort: null,
      profileStillStarts: null,
      debugPortOpens: null,
      playwrightAttachWorks: null,
      note: "not reached"
    },
    processes: [],
    endpoints: []
  };

  const keyStatus = await resolveNovProxyKey(runtime.novProxy);
  console.log(`novProxyKeyLoaded=${keyStatus.key ? "pass" : "fail"} source=${keyStatus.source} key=***`);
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

  summary.freshProfileCreated = await createFreshProfile({
    runtime,
    name,
    proxy,
    logger
  });
  if (!summary.freshProfileCreated) throw new Error("Fresh NovProxy profile was not created successfully.");

  const { page } = await sessionManager.get(runtime);
  const beforeStartProcesses = await listSanitizedProcesses().catch(() => []);
  const startResult = await startProfile(page, name, runtime.timeoutMs).catch((error) =>
    `error:${error instanceof Error ? error.message : String(error)}`
  );
  const afterStartRow = await readProfileRuntime(page, name).catch(() => null);
  summary.profileStarted = startResult === "running" || afterStartRow?.status === "running";
  summary.rowStatus = afterStartRow?.status ?? "unknown";
  summary.rowError = rowError(afterStartRow?.rowText);
  summary.browserWindowOpened = summary.profileStarted
    ? await waitForBrowserWindow(name, beforeStartProcesses, Math.min(90_000, runtime.timeoutMs))
    : false;
  summary.processes = await listSanitizedProcesses().catch(() => []);
  summary.currentProfileProcessFound = newProfileProcessFound(beforeStartProcesses, summary.processes, name)
    || summary.processes.some((process) => process.windowTitle.toLowerCase().includes(name.toLowerCase()));
  summary.currentHasRemoteDebugPort = summary.processes.some((process) =>
    process.hasRemoteDebugPort && process.remoteDebugPort !== options.desktopPort
  );
  summary.endpoints = await probePorts(options.host, options.desktopPort, summary.processes);
  const desktopEndpoint = summary.endpoints.find((endpoint) => endpoint.port === options.desktopPort);
  summary.currentDesktopRendererOnly = desktopEndpoint ? isDesktopOnlyEndpoint(desktopEndpoint) : null;
  summary.currentChatGptAuthTargetFound = summary.endpoints.some((endpoint) =>
    endpoint.targets.some((target) => isChatGptDomain(target.domain))
  );
  const profileEndpoint = summary.endpoints.find((endpoint) =>
    endpoint.port !== options.desktopPort && endpoint.reachable
  );
  summary.currentConnectOverCdpWorks = profileEndpoint ? await attemptConnect(options.host, profileEndpoint) : false;

  if (!summary.profileStarted || !summary.browserWindowOpened) {
    console.log(JSON.stringify(summary, null, 2));
    process.exitCode = 1;
    return;
  }

  await stopProfile(page, name, runtime.timeoutMs).catch(() => "unknown");
  summary.uiFindings = await inspectUiFindings(page, name);
  summary.debugTest = await testUiLaunchArguments({
    page,
    host: options.host,
    desktopPort: options.desktopPort,
    profile: name,
    runtime,
    logger
  });

  summary.processes = await listSanitizedProcesses().catch(() => summary.processes);
  summary.endpoints = await probePorts(options.host, options.desktopPort, summary.processes);
  if (summary.debugTest.debugPort) {
    const debugEndpoint = await probeEndpoint(options.host, summary.debugTest.debugPort);
    if (!summary.endpoints.some((endpoint) => endpoint.port === debugEndpoint.port)) {
      summary.endpoints.push(debugEndpoint);
    }
  }

  console.log(JSON.stringify(summary, null, 2));
  if (!summary.debugTest.playwrightAttachWorks) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}).finally(async () => {
  await sessionManager.close();
});
