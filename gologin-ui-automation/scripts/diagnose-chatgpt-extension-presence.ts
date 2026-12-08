#!/usr/bin/env node
import "dotenv/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AutomationConfigSchema } from "../src/config/schema.js";
import { createProfiles, readAllProfileNames } from "../src/gologin/profiles.js";
import { readProfileRuntime, startProfile } from "../src/gologin/profileRuntime.js";
import {
  ChatGptExtensionBridge,
  chatGptStartupUrl,
  generateChatGptLoginNonce,
  maskNonce,
  type ChatGptExtensionEvent
} from "../src/core/chatgptExtensionBridge.js";
import { isKnownCountry, normalizeCountryCode } from "../src/core/countries.js";
import { prepareQuickCreateProfiles } from "../src/core/quickCreateService.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from "../src/core/types.js";
import { Logger } from "../src/utils/logger.js";

const execFileAsync = promisify(execFile);

interface Options {
  country: string;
  timeoutMs: number;
  host: "127.0.0.1";
  port: number;
  appPath?: string;
  noRestart: boolean;
}

interface SanitizedProcess {
  process: string;
  pid: number;
  windowTitle: string;
  hasProfileMarker: boolean;
  hasLoadExtension: boolean;
  hasChatGptHelperMarker: boolean;
  hasRemoteDebugPort: boolean;
  remoteDebugPort: number | null;
}

interface PresenceSummary {
  country: string;
  profileName: string;
  bridgePort: number | null;
  nonceMasked: string;
  createdExactlyOneProfile: boolean;
  rowVisibleAfterCreate: boolean;
  startResult: string;
  rowStatus: string;
  browserProcessFound: boolean;
  chatGptWindowLikely: boolean;
  extensionAutoAdded: "pass" | "fail" | "unknown";
  contentScriptRuns: "pass" | "fail" | "unknown";
  websocketWorks: "pass" | "fail" | "unknown";
  httpBeaconWorks: "pass" | "fail" | "unknown";
  eventReceived: boolean;
  eventType: string;
  eventState: string;
  eventDomain: string;
  interpretation: string;
  processes: SanitizedProcess[];
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    country: "US",
    timeoutMs: Number(process.env.GOLOGIN_TIMEOUT_MS || 90_000),
    host: "127.0.0.1",
    port: Number(process.env.GOLOGIN_DEBUG_PORT || 9223),
    noRestart: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--country") options.country = argv[++index] ?? "";
    else if (arg === "--timeout") options.timeoutMs = Number(argv[++index] ?? options.timeoutMs);
    else if (arg === "--port") options.port = Number(argv[++index] ?? options.port);
    else if (arg === "--app-path") options.appPath = argv[++index];
    else if (arg === "--no-restart") options.noRestart = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  options.country = normalizeCountryCode(options.country);
  if (!isKnownCountry(options.country)) throw new Error(`Unsupported country: ${options.country}`);
  return options;
}

function runtimeSettings(options: Options): RuntimeSettings {
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    appPath: options.appPath,
    debugHost: options.host,
    debugPort: options.port,
    timeoutMs: options.timeoutMs,
    restartIfNeeded: !options.noRestart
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
    "HasProfileMarker = [bool]($cmd -match '(?i)orbita|gologin-cached-profiles|Gologin\\\\profiles|GoLogin\\\\profiles');",
    "HasLoadExtension = [bool]($cmd -match '--load-extension');",
    "HasChatGptHelperMarker = [bool]($cmd -match '(?i)chatgpt-login-helper');",
    "HasRemoteDebugPort = [bool]($cmd -match '--remote-debugging-port=\\d+');",
    "RemoteDebugPort = $port",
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
        hasLoadExtension: Boolean(row.HasLoadExtension),
        hasChatGptHelperMarker: Boolean(row.HasChatGptHelperMarker),
        hasRemoteDebugPort: Boolean(row.HasRemoteDebugPort),
        remoteDebugPort: Number.isInteger(port) && port > 0 ? port : null
      };
    })
    .filter((row) => row.process && row.pid);
}

function newBrowserProcess(before: SanitizedProcess[], after: SanitizedProcess[], profile: string): boolean {
  const beforePids = new Set(before.map((item) => item.pid));
  const profileLower = profile.toLowerCase();
  return after.some((item) =>
    !beforePids.has(item.pid)
    && (
      item.hasProfileMarker
      || item.windowTitle.toLowerCase().includes(profileLower)
      || /orbita|chrome/i.test(item.process)
    )
  );
}

function interpret(summary: PresenceSummary): string {
  if (summary.eventType === "hello" || summary.eventType === "state") {
    return "content_script_runs_and_websocket_bridge_works";
  }
  if (summary.eventType === "beacon") {
    return "content_script_runs_and_http_beacon_works_but_websocket_event_was_not_seen";
  }
  if (summary.extensionAutoAdded === "pass") {
    return "extension_marker_seen_in_process_but_content_script_or_bridge_connectivity_failed";
  }
  if (summary.extensionAutoAdded === "fail") {
    return "extension_marker_not_seen_in_process_and_no_extension_event_received";
  }
  return "no_extension_event_received_and_process_marker_is_inconclusive";
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const runtime = runtimeSettings(options);
  const logger = new Logger("diagnose-chatgpt-extension-presence");
  const bridge = new ChatGptExtensionBridge();
  let eventPromise: Promise<ChatGptExtensionEvent> | null = null;
  const summary: PresenceSummary = {
    country: options.country,
    profileName: "",
    bridgePort: null,
    nonceMasked: "",
    createdExactlyOneProfile: false,
    rowVisibleAfterCreate: false,
    startResult: "not_started",
    rowStatus: "unknown",
    browserProcessFound: false,
    chatGptWindowLikely: false,
    extensionAutoAdded: "unknown",
    contentScriptRuns: "unknown",
    websocketWorks: "unknown",
    httpBeaconWorks: "unknown",
    eventReceived: false,
    eventType: "",
    eventState: "",
    eventDomain: "",
    interpretation: "",
    processes: []
  };

  try {
    const endpoint = await bridge.start();
    summary.bridgePort = endpoint.port;
    console.log(`bridgeStarted=pass port=${endpoint.port}`);

    const { page } = await sessionManager.get(runtime);
    const existingNames = await readAllProfileNames(page);
    const prepared = await prepareQuickCreateProfiles(existingNames, 1, runtime, {
      proxyMode: "novproxy",
      country: options.country
    }, logger);
    const profile = prepared.profiles[0];
    if (!profile) throw new Error("No profile was prepared.");
    const nonce = generateChatGptLoginNonce();
    const startupUrl = chatGptStartupUrl(nonce);
    profile.startUrl = startupUrl;
    profile.advanced = { ...profile.advanced, startUrl: startupUrl };
    summary.profileName = profile.name;
    summary.nonceMasked = maskNonce(nonce);
    bridge.registerJob({ profileName: profile.name, nonce });
    console.log(`profile=${profile.name} nonce=${summary.nonceMasked} credentials=none`);

    const config = AutomationConfigSchema.parse({
      dryRun: false,
      stopOnError: true,
      batchSize: "auto",
      timeoutMs: runtime.timeoutMs,
      profiles: prepared.profiles
    });
    const created = await createProfiles(page, config, logger, true, undefined, {
      verificationMode: "proxy-pre-submit",
      applyAdvancedDuringCreate: true
    });
    summary.createdExactlyOneProfile = created.requested === 1;
    summary.rowVisibleAfterCreate = created.success === 1 && created.outcomes[0]?.status === "success";
    if (!summary.rowVisibleAfterCreate) {
      summary.interpretation = "fresh_profile_creation_failed";
      console.log(JSON.stringify(summary, null, 2));
      process.exitCode = 1;
      return;
    }

    const beforeProcesses = await listSanitizedProcesses().catch(() => []);
    eventPromise = bridge.waitForEvent(
      (event) => event.nonce === nonce && ["presence", "hello", "state", "beacon"].includes(event.type),
      180_000
    );
    summary.startResult = await startProfile(page, profile.name, Math.max(90_000, runtime.timeoutMs))
      .catch((error) => `error:${error instanceof Error ? error.message : String(error)}`);
    const row = await readProfileRuntime(page, profile.name).catch(() => null);
    summary.rowStatus = row?.status ?? "unknown";

    const event = await eventPromise.catch(() => null);
    summary.eventReceived = Boolean(event);
    summary.eventType = event?.type ?? "";
    summary.eventState = event?.state ?? "";
    summary.eventDomain = event?.domain ?? "";
    summary.contentScriptRuns = event ? "pass" : "unknown";
    summary.websocketWorks = event?.type === "hello" || event?.type === "state" ? "pass" : event?.type === "beacon" || event?.type === "presence" ? "fail" : "unknown";
    summary.httpBeaconWorks = event?.type === "beacon" || event?.type === "presence" ? "pass" : "unknown";

    summary.processes = await listSanitizedProcesses().catch(() => []);
    summary.browserProcessFound = newBrowserProcess(beforeProcesses, summary.processes, profile.name);
    summary.chatGptWindowLikely = summary.processes.some((item) => /chatgpt|openai/i.test(item.windowTitle));
    const helperMarker = summary.processes.some((item) => item.hasChatGptHelperMarker);
    const loadExtensionMarker = summary.processes.some((item) => item.hasLoadExtension);
    summary.extensionAutoAdded = helperMarker ? "pass" : loadExtensionMarker ? "unknown" : "fail";
    if (event) summary.extensionAutoAdded = "pass";
    summary.interpretation = interpret(summary);
    console.log(JSON.stringify(summary, null, 2));
    if (!event) process.exitCode = 1;
  } finally {
    if (eventPromise) void eventPromise.catch(() => undefined);
    await bridge.stop();
    await sessionManager.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}).finally(async () => {
  await sessionManager.close();
});
