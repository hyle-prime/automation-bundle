#!/usr/bin/env node
import "dotenv/config";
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

interface Options {
  country: string;
  timeoutMs: number;
  host: "127.0.0.1";
  port: number;
  appPath?: string;
  noRestart: boolean;
}

interface DiagnosticSummary {
  country: string;
  bridgeStarted: boolean;
  bridgePort: number | null;
  nonceGenerated: boolean;
  nonceMasked: string;
  createdExactlyOneProfile: boolean;
  profileName: string;
  startupUrlNonceEnabled: boolean;
  rowVisibleAfterCreate: boolean;
  startResult: string;
  rowStatus: string;
  extensionEventReceived: boolean;
  extensionEventType: string;
  extensionState: string;
  extensionDomain: string;
  credentialsSent: false;
  result: "pass" | "fail";
  notes: string;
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
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 10_000 || options.timeoutMs > 180_000) {
    throw new Error("--timeout must be an integer from 10000 to 180000.");
  }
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

function eventSummary(event: ChatGptExtensionEvent | null): Pick<DiagnosticSummary, "extensionEventType" | "extensionState" | "extensionDomain"> {
  return {
    extensionEventType: event?.type ?? "",
    extensionState: event?.state ?? "",
    extensionDomain: event?.domain ?? ""
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const runtime = runtimeSettings(options);
  const logger = new Logger("diagnose-chatgpt-extension-bridge");
  const bridge = new ChatGptExtensionBridge();
  let eventPromise: Promise<ChatGptExtensionEvent> | null = null;
  let summary: DiagnosticSummary = {
    country: options.country,
    bridgeStarted: false,
    bridgePort: null,
    nonceGenerated: false,
    nonceMasked: "",
    createdExactlyOneProfile: false,
    profileName: "",
    startupUrlNonceEnabled: false,
    rowVisibleAfterCreate: false,
    startResult: "not_started",
    rowStatus: "unknown",
    extensionEventReceived: false,
    extensionEventType: "",
    extensionState: "",
    extensionDomain: "",
    credentialsSent: false,
    result: "fail",
    notes: ""
  };

  try {
    const endpoint = await bridge.start();
    summary.bridgeStarted = true;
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
    profile.advanced = {
      ...profile.advanced,
      startUrl: startupUrl
    };
    summary.profileName = profile.name;
    summary.nonceGenerated = true;
    summary.nonceMasked = maskNonce(nonce);
    summary.startupUrlNonceEnabled = true;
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
      summary.notes = "Fresh NovProxy profile was not created successfully.";
      console.log(JSON.stringify(summary, null, 2));
      process.exitCode = 1;
      return;
    }

    eventPromise = bridge.waitForEvent(
      (event) => event.nonce === nonce && (
        event.type === "presence"
        || event.type === "beacon"
        || event.type === "hello"
        || event.type === "state"
      ),
      180_000
    );
    summary.startResult = await startProfile(page, profile.name, Math.max(90_000, runtime.timeoutMs))
      .catch((error) => `error:${error instanceof Error ? error.message : String(error)}`);
    const row = await readProfileRuntime(page, profile.name).catch(() => null);
    summary.rowStatus = row?.status ?? "unknown";
    if (summary.startResult !== "running" && summary.rowStatus !== "running") {
      void eventPromise.catch(() => undefined);
      summary.notes = "Fresh profile did not enter running state.";
      console.log(JSON.stringify(summary, null, 2));
      process.exitCode = 1;
      return;
    }

    const event = await eventPromise.catch(() => null);
    summary.extensionEventReceived = Boolean(event);
    summary = { ...summary, ...eventSummary(event) };
    summary.result = event ? "pass" : "fail";
    summary.notes = event
      ? "Extension bridge received a sanitized event for the matching nonce. No credentials were registered or sent."
      : "No extension event was received. Confirm the extension is included in new GoLogin profiles.";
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
