import { reportCsv, writeReportAtomically } from "./reportExport.js";
import { createSettingsWriter } from "./settingsWriter.js";
import { createIpcDisposer } from "./ipcDisposal.js";
import { createDrainCheck, startCompanionDrain } from "./noiCompanionDrain.js";
import { app, clipboard, dialog, ipcMain, safeStorage, shell, type BrowserWindow } from "electron";
import { appendFile, open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { validateConfigFile, maskSecrets } from "../core/configService.js";
import { autoWindowArrangeControl } from "../core/autoWindowArrangeControl.js";
import { getAutoWindowArrangeStatus, setAutoWindowArrangeEnabled } from "../core/autoWindowArrangeRuntime.js";
import { JobRunner } from "../core/jobRunner.js";
import { fetchNovProxyCredentials, maskApiKey, resolveNovProxyKey } from "../core/novProxyService.js";
import { fetchCliproxyCredentials, resolveCliproxyKey } from "../core/cliproxyService.js";
import { extractProxyCredentials } from "../core/proxyExtractionService.js";
import { rankCliproxy } from "../core/manualCliproxyLatency.js";
import { rankSevenEleven } from "../core/sevenElevenProxyService.js";
import { normalizeNoiProxySettings, mergeNoiProxySettings, publicNoiProxySettings } from "./sevenElevenSettings.js";
import { createNoiLatencyBridge } from "./noiLatencyBridge.js";
import { startNoiNativeCandidate } from "./noiNativeGateway.js";
import { createNoiCompanionService } from "./noiCompanionService.js";
import { PACKAGED_RELEASE_TRUST } from "./noiCompiledReleaseTrust.js";
import { verifyCompanionInstallation, inspectCompanionListener, launchCompanion } from "./noiCompanionRuntime.mjs";
import { createSuccessCountReader } from "./autoCreateSuccessCount.js";
import { currentAutoCreateStatus, startReplacementAutoCreate } from "./autoCreateIpcSession.js";
import { assertControlTarget, assertStartIntent, safeControl, type AutoCreateControlTarget } from "../core/autoCreateCapabilities.js";
import { isNoiTransportReady } from "./noiTransportReadiness.js";
import { assertAutoCreateAdmission } from "../core/autoCreateTransport.js";
import { createNoiExtensionProxyBridge } from "../core/noiExtensionProxyBridge.js";
import { acquirePersistentChatGptBridge, peekPersistentChatGptBridge } from "../core/chatgptExtensionBridgeRuntime.js";
import { makeNoiLatencyStore } from "./noiLatencyStore.js";
import { scanRunningProfiles } from "../core/runningProfilesService.js";
import { GoLoginNavigationBlockedError } from "../gologin/navigator.js";
import { rotateProfileProxy } from "../core/rotateProxyService.js";
import { rememberCountry } from "../core/countries.js";
import { arrangeWindowProfiles, autoArrangeWindowProfiles, openWindowArranger, scanWindowProfiles } from "../core/windowArrangerService.js";
import { automationCoordinator, proxyExtractionCoordinator } from "../core/automationCoordinator.js";
import { measureObservedFingerprint } from "../core/fingerprintRuntimeService.js";
import { observedFingerprintSummary } from "../core/observedFingerprintRegistry.js";
import { listOtpGmailServices } from "../core/otpGmailService.js";
import { listRegistrationEmailServices } from "../core/registrationEmailProviderService.js";
import { resolveRegistrationEmailProvider } from "../core/chatgptRegistrationTypes.js";
import { inspectRegistrationProfile, listRegistrationProfiles } from "../core/registrationProfileService.js";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";
import { Logger } from "../utils/logger.js";
import { isTrustedRendererUrl } from "./electronSecurity.js";
import { decryptSettingsSecret, encryptSettingsSecret } from "./settingsSecretStorage.js";
import { GpmApiClient } from "../gpm/apiClient.js";
import { createStudentRuntime } from "./studentVerificationRuntime.js";
import { confirmNativeRelease } from "../core/autoCreateNoiProductionBridge.js";
import { awaitClosedProfileNativeRelease } from "./noiClosedProfileRelease.js";
import { createAutoCreateProductionSupervisor } from "../core/autoCreateProduction.js";
import type { AutoCreateStartRequest, AutoCreateSnapshot } from "../core/autoCreateTypes.js";
import {
  DEFAULT_RUNTIME_SETTINGS,
  type CliproxySettings,
  type ExportReportRequest,
  type FingerprintMeasurementRequest,
  type JobRequest,
  type NovProxySettings,
  type ProxyExtractionRequest,
  type RotateProxyRequest,
  type RuntimeSettings,
  type WindowArrangeOptions
} from "../core/types.js";

const SETTINGS_FILE = "settings.json";

interface VersionedSettingsV1 {
  version: 1;
  settings: RuntimeSettings;
}

interface VersionedSettingsV2 {
  version: 2;
  settings: RuntimeSettings;
  encryptedNovProxyApiKey?: string;
}

interface VersionedSettingsV3 {
  version: 3;
  settings: RuntimeSettings;
  encryptedNovProxyApiKey?: string;
  encryptedCliproxyApiKey?: string;
}

interface VersionedSettingsV4 {
  version: 4;
  encryptedNoiProxyPassword?: string;
  settings: RuntimeSettings;
  encryptedNovProxyApiKey?: string;
  encryptedCliproxyApiKey?: string;
}

type PersistedSettings = VersionedSettingsV1 | VersionedSettingsV2 | VersionedSettingsV3 | VersionedSettingsV4 | Partial<RuntimeSettings>;

function isPersistedSettings(value: unknown): value is PersistedSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version === 1 || record.version === 2 || record.version === 3 || record.version === 4) {
    return Boolean(record.settings) && typeof record.settings === "object" && !Array.isArray(record.settings);
  }
  return record.version === undefined;
}

function settingsFromState(state: PersistedSettings): Partial<RuntimeSettings> {
  if ("version" in state && (state.version === 3 || state.version === 4) && "settings" in state) {
    const novProxyApiKey = decryptSettingsSecret(state.encryptedNovProxyApiKey, safeStorage);
    const cliproxyApiKey = decryptSettingsSecret(state.encryptedCliproxyApiKey, safeStorage);
    return {
      ...state.settings,
      novProxy: { ...state.settings.novProxy, apiKey: novProxyApiKey },
      cliproxy: { ...state.settings.cliproxy, apiKey: cliproxyApiKey },
      noiProxy: normalizeNoiProxySettings({ ...state.settings.noiProxy,
        password: state.version === 4 ? decryptSettingsSecret(state.encryptedNoiProxyPassword, safeStorage) : undefined })
    };
  }
  if ("version" in state && state.version === 2 && "settings" in state) {
    const apiKey = decryptSettingsSecret(state.encryptedNovProxyApiKey, safeStorage);
    return { ...state.settings, novProxy: { ...state.settings.novProxy, apiKey } };
  }
  if ("version" in state && state.version === 1 && "settings" in state) return state.settings;
  return state as Partial<RuntimeSettings>;
}

function stateFromSettings(settings: RuntimeSettings): VersionedSettingsV4 {
  const novProxyApiKey = settings.novProxy.apiKey;
  const cliproxyApiKey = settings.cliproxy.apiKey;
  const cleanSettings: RuntimeSettings = {
    ...settings,
    novProxy: { ...settings.novProxy, apiKey: undefined },
    cliproxy: { ...settings.cliproxy, apiKey: undefined },
    noiProxy: { ...normalizeNoiProxySettings(settings.noiProxy), password: undefined }
  };
  return {
    version: 4,
    settings: cleanSettings,
    encryptedNovProxyApiKey: encryptSettingsSecret(novProxyApiKey, safeStorage),
    encryptedCliproxyApiKey: encryptSettingsSecret(cliproxyApiKey, safeStorage),
    encryptedNoiProxyPassword: encryptSettingsSecret(settings.noiProxy?.password, safeStorage)
  };
}

function settingsPath(): string {
  return resolve(app.getPath("userData"), SETTINGS_FILE);
}

export async function readSettings(): Promise<RuntimeSettings> {
  const stored = await readJsonStrict(settingsPath(), isPersistedSettings);
  const settings = stored
    ? sanitizeSettings({ ...DEFAULT_RUNTIME_SETTINGS, ...settingsFromState(stored) })
    : { ...DEFAULT_RUNTIME_SETTINGS };
  if (stored && (!("version" in stored) || stored.version !== 4)) {
    await atomicUpdateJson<PersistedSettings>(
      settingsPath(),
      "settings-secret-migration",
      isPersistedSettings,
      () => stateFromSettings(settings),
      current => "version" in current && current.version === 4 ? current
        : stateFromSettings(sanitizeSettings({ ...DEFAULT_RUNTIME_SETTINGS, ...settingsFromState(current) }))
    );
  }
  return settings;
}

function sanitizeNovProxySettings(input?: Partial<NovProxySettings>): NovProxySettings {
  const defaults = DEFAULT_RUNTIME_SETTINGS.novProxy;
  const protocol = input?.protocol === "http" ? "http" : "socks5";
  return {
    apiKey: input?.apiKey,
    hasApiKey: input?.hasApiKey,
    apiKeySource: input?.apiKeySource,
    startingPort: Math.min(65535, Math.max(1, Number(input?.startingPort ?? defaults.startingPort))),
    state: String(input?.state || defaults.state),
    city: String(input?.city || defaults.city),
    protocol,
    recentlyUsedCountries: Array.isArray(input?.recentlyUsedCountries)
      ? input.recentlyUsedCountries.map((country) => country.toUpperCase()).slice(0, 8)
      : [...defaults.recentlyUsedCountries]
  };
}

function sanitizeCliproxySettings(input?: Partial<CliproxySettings>): CliproxySettings {
  const defaults = DEFAULT_RUNTIME_SETTINGS.cliproxy;
  return {
    recycleStoppedProfiles: input?.recycleStoppedProfiles === true,
    apiKey: input?.apiKey,
    hasApiKey: input?.hasApiKey,
    apiKeySource: input?.apiKeySource,
    startingPort: Math.min(3000, Math.max(443, Number(input?.startingPort ?? defaults.startingPort))),
    protocol: "socks5",
    recentlyUsedCountries: Array.isArray(input?.recentlyUsedCountries)
      ? input.recentlyUsedCountries.map((country) => country.toUpperCase()).slice(0, 8)
      : [...defaults.recentlyUsedCountries]
  };
}

function sanitizeSettings(input: RuntimeSettings): RuntimeSettings {
  if (input.debugHost !== "127.0.0.1") {
    throw new Error("Debug host must remain 127.0.0.1.");
  }
  if (!Number.isInteger(input.debugPort) || input.debugPort < 1024 || input.debugPort > 65535) {
    throw new Error("Debug port must be an integer between 1024 and 65535.");
  }
  const gpmPort = Number(input.gpm?.port ?? DEFAULT_RUNTIME_SETTINGS.gpm.port);
  if (!Number.isInteger(gpmPort) || !Number.isFinite(gpmPort) || gpmPort < 1024 || gpmPort > 65535) {
    throw new Error("GPM port must be an integer between 1024 and 65535.");
  }
  const gpmInstanceId = String(input.gpm?.instanceId ?? DEFAULT_RUNTIME_SETTINGS.gpm.instanceId).trim();
  if (!gpmInstanceId) throw new Error("GPM instance ID is required.");
  return {
    ...DEFAULT_RUNTIME_SETTINGS,
    ...input,
    debugHost: "127.0.0.1",
    browserProvider: input.browserProvider === "gpm" ? "gpm" : "gologin",
    timeoutMs: Math.min(120000, Math.max(1000, Number(input.timeoutMs))),
    retryCount: Math.min(10, Math.max(1, Number(input.retryCount))),
    autoArrangeEnabled: input.autoArrangeEnabled !== false,
    novProxy: sanitizeNovProxySettings(input.novProxy),
    cliproxy: sanitizeCliproxySettings(input.cliproxy),
    noiProxy: normalizeNoiProxySettings(input.noiProxy)
    ,gpm: {
      host: "127.0.0.1",
      apiVersion: input.gpm?.apiVersion === "v3" ? "v3" : "v1",
      port: gpmPort,
      instanceId: gpmInstanceId.slice(0, 120),
      groupId: ["", "all"].includes(String(input.gpm?.groupId ?? "").trim().toLowerCase())
        ? ""
        : String(input.gpm?.groupId ?? "").trim().slice(0, 120),
      browserVersion: String(input.gpm?.browserVersion || "").trim().slice(0, 80)
    }
  };
}

async function publicSettings(settings: RuntimeSettings): Promise<RuntimeSettings> {
  const keyStatus = await resolveNovProxyKey(settings.novProxy);
  const cliproxyKeyStatus = await resolveCliproxyKey(settings.cliproxy);
  return {
    ...settings,
    noiProxy: publicNoiProxySettings(settings.noiProxy),
    novProxy: {
      ...settings.novProxy,
      apiKey: settings.novProxy.apiKey ? maskApiKey(settings.novProxy.apiKey) : undefined,
      hasApiKey: Boolean(keyStatus.key),
      apiKeySource: keyStatus.source
    },
    cliproxy: {
      ...settings.cliproxy,
      apiKey: settings.cliproxy.apiKey ? maskApiKey(settings.cliproxy.apiKey) : undefined,
      hasApiKey: Boolean(cliproxyKeyStatus.key),
      apiKeySource: cliproxyKeyStatus.source
    }
  };
}

function mergeRuntimeSettings(
  stored: RuntimeSettings,
  input: RuntimeSettings
): RuntimeSettings {
  const incomingKey = input.novProxy?.apiKey;
  const keepStoredKey = incomingKey === undefined || /^\*+$/.test(incomingKey);
  const incomingCliproxyKey = input.cliproxy?.apiKey;
  const keepStoredCliproxyKey = incomingCliproxyKey === undefined || /^\*+$/.test(incomingCliproxyKey);
  return sanitizeSettings({
    ...stored,
    ...input,
    noiProxy: mergeNoiProxySettings(stored.noiProxy, input.noiProxy),
    novProxy: {
      ...stored.novProxy,
      ...input.novProxy,
      apiKey: keepStoredKey ? stored.novProxy.apiKey : incomingKey || undefined
    },
    cliproxy: {
      ...stored.cliproxy,
      ...input.cliproxy,
      apiKey: keepStoredCliproxyKey ? stored.cliproxy.apiKey : incomingCliproxyKey || undefined
    }
  });
}

async function saveSettings(input: RuntimeSettings | boolean): Promise<RuntimeSettings> {
  let settings = { ...DEFAULT_RUNTIME_SETTINGS };
  await atomicUpdateJson<PersistedSettings>(
    settingsPath(),
    "settings-save",
    isPersistedSettings,
    () => stateFromSettings({ ...DEFAULT_RUNTIME_SETTINGS }),
    (state) => {
      const stored = sanitizeSettings({ ...DEFAULT_RUNTIME_SETTINGS, ...settingsFromState(state) });
      settings = typeof input === "boolean"
        ? { ...stored, autoArrangeEnabled: input }
        : mergeRuntimeSettings(stored, {
            ...input,
            autoArrangeEnabled: typeof input.autoArrangeEnabled === "boolean" ? input.autoArrangeEnabled : stored.autoArrangeEnabled
          });
      return stateFromSettings(settings);
    }
  );
  return settings;
}



async function saveRecentCountry(provider: "novproxy" | "cliproxy", country: string): Promise<void> {
  await atomicUpdateJson<PersistedSettings>(
    settingsPath(),
    "recent-country-save",
    isPersistedSettings,
    () => stateFromSettings({ ...DEFAULT_RUNTIME_SETTINGS }),
    (state) => {
      const stored = sanitizeSettings({ ...DEFAULT_RUNTIME_SETTINGS, ...settingsFromState(state) });
      const settings = sanitizeSettings({
        ...stored,
        [provider === "cliproxy" ? "cliproxy" : "novProxy"]: provider === "cliproxy"
          ? {
              ...stored.cliproxy,
              recentlyUsedCountries: rememberCountry(stored.cliproxy.recentlyUsedCountries, country)
            }
          : {
              ...stored.novProxy,
              recentlyUsedCountries: rememberCountry(stored.novProxy.recentlyUsedCountries, country)
            }
      });
      return stateFromSettings(settings);
    }
  );
}

function assertRealJob(request: JobRequest): void {
  if (!request.execute || request.command === "quick-create" || request.command === "retry-gpm-login") return;
  if (request.confirmation !== "RUN REAL JOB") {
    throw new Error('Type "RUN REAL JOB" to allow changes.');
  }
}

function isInside(parent: string, child: string): boolean {
  const path = relative(resolve(parent), resolve(child));
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

function localScreenshotPath(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error("Invalid screenshot path.");
  }
  const path = resolve(value);
  if (process.platform === "win32" && !/^[a-z]:[\\/][^:]*$/i.test(path)) {
    throw new Error("A local screenshot path is required.");
  }
  return path;
}

async function screenshotRoot(value: string): Promise<string> {
  const root = localScreenshotPath(await realpath(localScreenshotPath(value)));
  if (resolve(root, "..") === root || !(await stat(root)).isDirectory()) {
    throw new Error("Select a dedicated screenshot folder.");
  }
  return root;
}

async function screenshotFile(value: string, configured: string): Promise<string> {
  const candidate = localScreenshotPath(value);
  for (const folder of [configured, resolve("artifacts", "screenshots")]) {
    if (!folder || !isInside(localScreenshotPath(folder), candidate)) continue;
    const root = await screenshotRoot(folder);
    const target = localScreenshotPath(await realpath(candidate));
    if (isInside(root, target)) return target;
  }
  throw new Error("Screenshot path is outside the configured artifact folders.");
}

export function registerIpc(window: BrowserWindow, runner: JobRunner, expectedUrl: string): () => Promise<void> {
  const cleanups: Array<() => unknown> = [];
  let stopSupervisor: (() => Promise<void>) | undefined;
  const dispose = createIpcDisposer(cleanups, () => stopSupervisor?.());
  try { stopSupervisor = installIpc(window, runner, expectedUrl, cleanups); }
  catch (error) { void dispose(); throw error; }
  return dispose;
}

function installIpc(window: BrowserWindow, runner: JobRunner, expectedUrl: string,
    cleanups: Array<() => unknown>): () => Promise<void> {
  let disposed = false;
  const registered = new Set<string>();
  cleanups.push(() => {
    disposed = true;
    for (const channel of registered) {
      try { ipcMain.removeHandler(channel); } catch { /* continue owned handler cleanup */ }
    }
    registered.clear();
  });
  const trustedFrame = (): Electron.WebFrameMain | undefined => {
    if (disposed || window.isDestroyed() || window.webContents.isDestroyed()) return;
    try {
      const frame = window.webContents.mainFrame;
      return isTrustedRendererUrl(frame.url, expectedUrl) ? frame : undefined;
    } catch {
      return undefined;
    }
  };
  const student = createStudentRuntime();
  cleanups.push(() => student.stop());
  void student.startBridge().catch(() => undefined);
  const unsubscribe = runner.subscribe((event) => {
    trustedFrame()?.send("job:event", event);
  });
  cleanups.push(unsubscribe);
  let autoCreateSupervisor: ReturnType<typeof createAutoCreateProductionSupervisor> | undefined;
  // GoLogin Desktop rejects the per-profile remote-debugging launch flags.
  // Auto Create therefore uses the installed Helper + Nối extension transport;
  // the provider is lazy because the persistent ChatGPT bridge is created when
  // the login batch is opened.
  const noiExtensionBridge = createNoiExtensionProxyBridge(() => peekPersistentChatGptBridge());
  const confirmCompanionDrain = createDrainCheck(PACKAGED_RELEASE_TRUST);
  const companionMode = !app.isPackaged && process.env.NOI_USE_VERIFIED_COMPANION === "1";
  // Correlate Windows process observations with extension timestamps. A
  // listener is not proof of a specific profile's paired native session.
  let lastObservation = "", lastObservationAt = 0;
  const windowsLog = companionMode ? readSettings().then(settings =>
    new Logger("noi-windows", settings.logFolder)).catch(() => undefined) : undefined;
  const companion = companionMode ? createNoiCompanionService({
    observe(observation) {
      const now = Date.now();
      if (lastObservation === observation && now >= lastObservationAt && now - lastObservationAt < 60000) return;
      lastObservation = observation;
      lastObservationAt = now;
      void windowsLog?.then(logger => logger?.write({
        action: "noi:windows-listener", status: observation === "verified" ? "success" : "warning",
        details: { observation }
      })).catch(() => undefined);
    },
    verifyInstalled: () => verifyCompanionInstallation(PACKAGED_RELEASE_TRUST),
    inspect: inspectCompanionListener,
    recover: async signal => {
      signal.throwIfAborted();
      return launchCompanion(join(app.getAppPath(), "scripts", "start-noi-companion.cjs"), true, signal);
    },
    launch: async signal => {
      signal.throwIfAborted();
      // Bind the one shared Helper port before the installed app starts.
      await acquirePersistentChatGptBridge();
      signal.throwIfAborted();
      return launchCompanion(join(app.getAppPath(), "scripts", "start-noi-companion.cjs"), false, signal);
    }, timeoutMs: 45_000, pollMs: 1000, healthTtlMs: 10_000
  }) : undefined;
  if (companion) {
    const check = () => void acquirePersistentChatGptBridge().then(() => companion.ensure()).catch(() => undefined);
    check();
    const timer = setInterval(check, 10_000);
    timer.unref();
    cleanups.push(() => { clearInterval(timer); companion.close(); });
  }
  let autoCreatePreviousArrangeEnabled: boolean | undefined;
  let autoCreateStartInFlight = false;
  let autoCreateControlTail: Promise<void> = Promise.resolve();
  const serializeAutoCreate = <T>(task: () => Promise<T>): Promise<T> => {
    const result = autoCreateControlTail.catch(() => undefined).then(task);
    autoCreateControlTail = result.then(() => undefined, () => undefined);
    return result;
  };
  let revision = 0;
  let autoCreateControlEpoch = 0;
  let pendingPause: { supervisor: NonNullable<typeof autoCreateSupervisor>; target: AutoCreateControlTarget } | undefined;
  let pendingAdmission: AutoCreateControlTarget | undefined;
  const stamp = (snapshot: AutoCreateSnapshot) => ({ ...snapshot, revision: ++revision });
  const stampCurrent = (supervisor: NonNullable<typeof autoCreateSupervisor>) => {
    if (autoCreateSupervisor !== supervisor) throw new Error("Auto Create state changed. [AC_START_STOPPED]");
    return stamp(supervisor.snapshot());
  };
  const autoCreate = async (fresh = false, expected?: AutoCreateControlTarget, resetting = false) => {
    if (companion && !resetting) {
      await acquirePersistentChatGptBridge();
      await companion.ensure(fresh);
    }
    if (fresh && autoCreateSupervisor) {
      const previous = autoCreateSupervisor;
      const snapshot = await previous.status();
      if (autoCreateSupervisor !== previous) throw new Error("Auto Create state changed. [AC_START_STOPPED]");
      if (expected) assertStartIntent(snapshot, expected, "start");
      if (snapshot.stopIncomplete) throw new Error("Retry Stop. [AC_START_STOP_UNCONFIRMED]");
      if (snapshot.mode !== "stopped") throw new Error("Stop Auto Create before starting a new account queue.");
      autoCreateSupervisor = undefined;
    }
    if (!autoCreateSupervisor) {
      const settings = await readSettings();
      if (autoCreateSupervisor) return autoCreateSupervisor;
      const supervisor = createAutoCreateProductionSupervisor(settings, snapshot => {
        if (autoCreateSupervisor === supervisor) trustedFrame()?.send("auto-create:snapshot", stamp(snapshot));
      }, {
        get available() { return isNoiTransportReady(app.isPackaged, noiNative, companion, noiExtensionBridge.available); },
        // Companion readiness cannot attest to the state of its remote queue.
        confirmSessionReleased: async (slot, signal) => companionMode
          ? confirmCompanionDrain(slot, signal)
          : confirmNativeRelease(slot, signal, noiNative && {
          isIdle: noiNative.isIdle, isNativePidDrained: noiBridge.isNativePidDrained
        }),
        discardClosedProfile: (slot, signal) => awaitClosedProfileNativeRelease(slot, signal,
          async (closed, boundedSignal) => {
            if (companionMode) return confirmCompanionDrain(closed, boundedSignal);
            await noiNative?.sweepSessions();
            return confirmNativeRelease(closed, boundedSignal, noiNative && {
              isIdle: noiNative.isIdle, isNativePidDrained: noiBridge.isNativePidDrained
            });
          }),
        requiresProfileCdp: noiExtensionBridge.requiresProfileCdp,
        verifyOfferTerminal: noiExtensionBridge.verifyOfferTerminal,
        forOwner: noiExtensionBridge.forOwner
      });
      autoCreateSupervisor = supervisor;
    }
    return autoCreateSupervisor;
  };
  type IpcHandler = Parameters<typeof ipcMain.handle>[1];
  const handle = (channel: string, listener: IpcHandler) => {
    ipcMain.handle(channel, (event, ...args) => {
      const frame = trustedFrame();
      if (!frame || event.sender !== window.webContents || event.senderFrame !== frame) {
        throw new Error("IPC sender is not the trusted application renderer.");
      }
      return listener(event, ...args);
    });
    registered.add(channel);
  };

  handle("student:preview", (_event, path: string) => student.preview(path));
  handle("student:oauth-save", (_event, input) => student.saveOAuth(input));
  handle("student:oauth-import", async () => {
    const result = await dialog.showOpenDialog(window, {
      title: "Import Google Desktop OAuth JSON", properties: ["openFile"],
      filters: [{ name: "Google OAuth Desktop client", extensions: ["json"] }]
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return student.importOAuth(result.filePaths[0]);
  });
  handle("student:setup", () => student.setup());
  handle('student:outlook-check',(_event,email:string)=>student.outlookCheck(email));
  handle("student:configure", (_event, input) => student.configure(input));
  handle("student:status", () => student.service.status());
  handle("student:stop", () => student.stop());
  handle("settings:get", async () => publicSettings(await readSettings()));
  const readSuccessCount = createSuccessCountReader();
  handle("auto-create:success-count", () => readSuccessCount());
  handle("auto-create:start", async (_event, request: AutoCreateStartRequest | undefined,
    target: AutoCreateControlTarget, intent: "start" | "resume") => serializeAutoCreate(async () => {
    let phase = "GATE";
    const admissionEpoch = autoCreateControlEpoch;
    const assertAdmission = () => {
      if (admissionEpoch !== autoCreateControlEpoch) throw new Error("Auto Create was stopped. [AC_START_STOPPED]");
    };
    autoCreateStartInFlight = true;
    try {
      if (runner.isRunning()) throw new Error("Stop the current Operator job before starting Auto Create. [AC_START_BUSY]");

      // Hydrate retained owners before SETUP: restarted paused runs may have
      // default settings while their saved slots still belong to Nối.
      const admittedSupervisor = await autoCreate();
      const admission = await admittedSupervisor.status();
      assertAdmission();
      if (autoCreateSupervisor !== admittedSupervisor) throw new Error("Auto Create state changed. [AC_START_STOPPED]");
      assertStartIntent(admission, target, intent);
      pendingAdmission = target;
      if (intent === "start" && !request) throw new Error("Missing input. [AC_START_INPUT]");
      assertAutoCreateAdmission(admission, request?.settings);

      // Only the short preparation step owns the UI coordinator. The
      // supervisor itself schedules profile mutations through the same
      // coordinator, so keeping this lock across supervisor.start() would
      // deadlock the first Nối/Create operation in CREATING.
      phase = "SETUP";
      const arrangeEnabled = getAutoWindowArrangeStatus().enabled;
      const retainedArrange = autoCreatePreviousArrangeEnabled;
      autoCreatePreviousArrangeEnabled ??= arrangeEnabled;
      if (arrangeEnabled) {
        await automationCoordinator.runExclusive("auto-create:start-setup", async () => {
          assertAdmission();
          await setAutoWindowArrangeEnabled(false);
        });
      }

      if (intent === "resume") {
        phase = "RESUME";
        try {
          assertAdmission();
          const supervisor = autoCreateSupervisor!;
          if (companion) await companion.ensure(true);
          assertAdmission();
          await supervisor.resume(target);
          return stampCurrent(supervisor);
        }
        catch (error) {
          if (retainedArrange === undefined) {
            if (autoCreatePreviousArrangeEnabled) await setAutoWindowArrangeEnabled(true);
            autoCreatePreviousArrangeEnabled = undefined;
          }
          throw error;
        }
      }

      phase = "START";
      try {
        assertStartIntent(autoCreateSupervisor!.snapshot(), target, intent);
        const supervisor = await startReplacementAutoCreate({
          admitted: admittedSupervisor, target, request: request!,
          replace: () => autoCreate(true, target),
          isCurrent: candidate => autoCreateSupervisor === candidate,
          assertAdmission
        });
        if (autoCreateSupervisor !== supervisor) throw new Error("Auto Create state changed. [AC_START_STOPPED]");
        return stampCurrent(supervisor);
      }
      catch (error) {
        if (autoCreatePreviousArrangeEnabled) await setAutoWindowArrangeEnabled(true);
        autoCreatePreviousArrangeEnabled = undefined;
        throw error;
      }
    } catch (error) {
      // Electron only transports the message reliably. Never forward raw errors or pasted data.
      const tag = error instanceof Error
        ? /\[AC_START_(INPUT|BUSY|STATE_READ|STATE_WRITE|ASSIGNMENT_READ|ASSIGNMENT_FAILED|BINDING_MISSING|BINDING_CONFLICT|NO_SLOT|SLOT_STATE|SLOT_ID_MISSING|VERIFY_UNAVAILABLE|CREATE_UNCONFIRMED|NOT_RUNNING|IDENTITY|MULTIPLE|NOI_UNAVAILABLE|NOI_TRANSPORT_UNAVAILABLE|NOI_RECONCILE|OWNER_RECONCILE|OWNER_UNRESOLVED|STOP_UNCONFIRMED|STOPPED|SAFETY_MIGRATION|SETUP|START|RESUME)\]$/.exec(error.message)?.[1]
        : undefined;
      throw new Error("Auto Create start failed. [AC_START_" + (tag ?? phase) + "]");
    } finally {
      pendingAdmission = undefined;
      autoCreateStartInFlight = false;
    }
  }));
  handle("auto-create:pause", (_event, target: AutoCreateControlTarget) => safeControl("pause", async () => {
    const supervisor = await autoCreate();
    assertControlTarget(await supervisor.status(), target);
    if (pendingPause || supervisor !== autoCreateSupervisor) throw new Error("Pause unavailable.");
    pendingPause = { supervisor, target };
    try {
      await supervisor.pause(target);
      return stampCurrent(supervisor);
    } finally {
      pendingPause = undefined;
    }
  }));
  handle("auto-create:stop", (_event, target: AutoCreateControlTarget) => safeControl("stop", async () => {
    // Stop must reach the existing supervisor even while a read or companion startup is pending.
    const stopsAdmission = pendingAdmission && pendingAdmission.runId === target?.runId &&
      pendingAdmission.generation === target.generation;
    const supervisor = autoCreateSupervisor ?? await autoCreate();
    if (!stopsAdmission) {
      const current = supervisor.snapshot();
      // Pause advances generation before persistence settles. Accept the prior
      // target only across that single transition on the same supervisor.
      if (pendingPause && pendingPause.supervisor === supervisor && current.mode === "paused" &&
          current.runId === pendingPause.target.runId && current.generation === pendingPause.target.generation + 1 &&
          target?.generation === pendingPause.target.generation) {
        assertControlTarget(pendingPause.target, target);
      } else {
        assertControlTarget(current, target);
      }
    }
    autoCreateControlEpoch++;
    const stopped = await supervisor.stop();
    if (stopped.stopIncomplete) return stampCurrent(supervisor);
    if (autoCreateSupervisor !== supervisor) throw new Error("Session changed.");
    autoCreateSupervisor = undefined;
    pendingAdmission = undefined;
    if (autoCreatePreviousArrangeEnabled) await setAutoWindowArrangeEnabled(true);
    autoCreatePreviousArrangeEnabled = undefined;
    const next = await autoCreate(false, undefined, true);
    await next.status();
    return stampCurrent(next);
  }));
  handle("auto-create:status", () => safeControl("status", () => currentAutoCreateStatus({
    ensure: async () => {
      const supervisor = await autoCreate();
      await supervisor.status();
      void supervisor.reconcileStoppedReviews(() => autoCreateSupervisor === supervisor);
      return supervisor;
    }, isCurrent: supervisor => autoCreateSupervisor === supervisor, stamp
  })));
  const saveSettingsWithAutoArrangeRuntime = createSettingsWriter({
    persist: saveSettings, publish: publicSettings, status: getAutoWindowArrangeStatus,
    apply: setAutoWindowArrangeEnabled,
    defer(enabled) {
      if (disposed) return true;
      if (autoCreatePreviousArrangeEnabled === undefined) return false;
      // The batch owns placement until Stop. Restore the latest saved preference then.
      autoCreatePreviousArrangeEnabled = enabled;
      return true;
    }
  });
  handle("settings:save", async (_event, input: RuntimeSettings) => {
    let screenshotFolder = (await readSettings()).screenshotFolder;
    if (input.screenshotFolder !== undefined && input.screenshotFolder !== screenshotFolder) {
      const result = await dialog.showOpenDialog(window, {
        title: "Choose an approved screenshot folder",
        properties: ["openDirectory", "createDirectory"]
      });
      if (result.canceled || !result.filePaths[0]) throw new Error("Screenshot folder change canceled.");
      screenshotFolder = await screenshotRoot(result.filePaths[0]);
    }
    const saved = await saveSettingsWithAutoArrangeRuntime({ ...input, screenshotFolder });
    return saved.settings;
  });
  handle("novproxy:test-api", async (_event, input: Partial<NovProxySettings> = {}) => {
    const stored = await readSettings();
    const merged = sanitizeNovProxySettings({ ...stored.novProxy, ...input });
    const keyStatus = await resolveNovProxyKey(merged);
    if (!keyStatus.key) throw new Error("NovProxy API key is not configured.");
    const proxies = await fetchNovProxyCredentials({
      key: keyStatus.key,
      country: "US",
      state: merged.state,
      city: merged.city,
      port: merged.startingPort,
      protocol: merged.protocol,
      num: 1
    });
    return {
      ok: true,
      source: keyStatus.source,
      proxy: proxies[0] ? `${proxies[0].host}:${proxies[0].port}:${proxies[0].username}:***` : null
    };
  });
  handle("cliproxy:test-api", async (_event, input: Partial<CliproxySettings> = {}) => {
    const stored = await readSettings();
    const merged = sanitizeCliproxySettings({ ...stored.cliproxy, ...input });
    const keyStatus = await resolveCliproxyKey(merged);
    if (!keyStatus.key) throw new Error("Cliproxy API key is not configured.");
    const result = await proxyExtractionCoordinator.runExclusive("cliproxy:test-api", () =>
      extractProxyCredentials({ provider: "cliproxy", country: "US", quantity: 1 }, { ...stored, cliproxy: merged })
    );
    return {
      ok: true,
      source: keyStatus.source,
      proxy: result.proxies[0]?.replace(/:[^:]*$/, ":***") ?? null
    };
  });
  handle("gpm:test-api", async (_event, input: Partial<RuntimeSettings["gpm"]> = {}) => {
    const stored = await readSettings();
    const port = Number(input.port ?? stored.gpm.port);
    const apiVersion = input.apiVersion ?? stored.gpm.apiVersion;
    const connection = await new GpmApiClient({ host: "127.0.0.1", port, apiVersion, timeoutMs: Math.min(stored.timeoutMs, 5_000) }).inspectConnectionWhenReady();
    if (apiVersion === "v3") {
      const { prepareGpmLegacyHelper } = await import("../core/chatgptExtensionSyncService.js");
      try {
        const helper = await prepareGpmLegacyHelper();
        connection.helper = { installed: true, active: true, version: helper.version, source: "launch" };
      } catch {
        connection.helper = { installed: false, active: false, source: "launch" };
      }
    }
    return connection;
  });
  handle("proxy:extract", async (_event, request: ProxyExtractionRequest) => {
    const settings = await readSettings();
    const result = await proxyExtractionCoordinator.runExclusive(
      `proxy:extract:${request.provider}`,
      () => extractProxyCredentials(request, settings),
      { timeoutMs: 30_000 }
    );
    await saveRecentCountry(request.provider, result.country);
    return result;
  });
  // Public extension ID chosen by the app owner; admits pending pairing only.
  const noiBridge = createNoiLatencyBridge(async (input, deps) => {
    deps?.signal?.throwIfAborted();
    const config = normalizeNoiProxySettings((await readSettings()).noiProxy);
    deps?.signal?.throwIfAborted();
    return config.provider === "cliproxy"
      ? rankCliproxy(input, deps)
      : rankSevenEleven(config, { signal: deps?.signal });
  }, { presetPairId:"oelcilnmihgpeihnmngcabdaolmcfdpj", store:makeNoiLatencyStore({
    file:join(app.getPath("userData"),"noi-latency","resume.bin"),
    crypto:{
      isEncryptionAvailable:()=>process.platform === "win32" && safeStorage.isEncryptionAvailable(),
      encryptString:value=>safeStorage.encryptString(value),
      decryptString:value=>safeStorage.decryptString(value)
    }
  }) });
  cleanups.splice(1, 0, () => noiBridge.close());
  if (!companionMode) void noiBridge.restore();
  const noiNative = !companionMode ? startNoiNativeCandidate(process.resourcesPath, {
    admitNative(claim) {
      const result = noiBridge.admitNative(claim);
      // Only aggregate counts and fixed reason codes. No claim, profile or key material.
      try {
        const capacity = noiBridge.status().nativeCapacity;
        const event = { timestamp: new Date().toISOString(), code: result.ok ? "PENDING" : result.error, ...capacity };
        void appendFile(join(app.getPath("userData"), "noi-native-admission.jsonl"),
          JSON.stringify(event) + "\n", "utf8").catch(() => undefined);
      } catch { /* Diagnostic failures never change the admission decision. */ }
      return result;
    },
    isPending:noiBridge.isPendingNative,
    releasePending:noiBridge.releasePendingNative,
    isCurrentNativeSession:noiBridge.isCurrentNativeSession,
    trackNativeSession:noiBridge.bindNativeBrowser,
    releaseNativeSession(claim,admission) {
      const released=noiBridge.releaseNativeSession(claim,admission);
      if(released) {
        try {
          void appendFile(join(app.getPath("userData"),"noi-native-admission.jsonl"),
            JSON.stringify({timestamp:new Date().toISOString(),code:"RELEASED_BROWSER_EXIT",
              ...noiBridge.status().nativeCapacity})+"\n","utf8").catch(()=>undefined);
        } catch { /* Diagnostic failures never change cleanup. */ }
      }
      return released;
    }
  }, app.isPackaged) : undefined;
  cleanups.splice(1, 0, () => noiNative?.stop());
  if (app.isPackaged && noiNative) cleanups.splice(1, 0, startCompanionDrain(PACKAGED_RELEASE_TRUST.releaseId, {
    isIdle: noiNative.isIdle, isNativePidDrained: noiBridge.isNativePidDrained, sweepSessions: noiNative.sweepSessions
  }));
  const companionStatus = () => ({ ...noiBridge.status(), nativeCapacity: undefined, running: companion?.isReady() === true,
    enabled: true, companion: true, companionPhase: companion?.status().phase });
  const companionControls = () => { throw new Error("Nối is managed by the verified connection service."); };
  handle("noi:latency-enable", async () => { if (companion) { await companion.ensure(); return companionStatus(); } return noiBridge.enable(); });
  handle("noi:latency-status", () => companion ? companionStatus() : noiBridge.status());
  handle("noi:latency-start", (_event, extensionId: string) => companion ? companionControls() : noiBridge.start(extensionId));
  handle("noi:latency-approve", (_event, clientId: string, fingerprint: string) => companion ? companionControls() : noiBridge.approve(clientId,fingerprint));
  handle("noi:latency-stop", () => companion ? companionControls() : noiBridge.stop());
  handle("proxy:rank-whitelist", async (event, input: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame !== window.webContents.mainFrame) {
      throw new Error("IPC sender is not the trusted application renderer.");
    }
    const startedAtUrl = frame.url;
    return noiBridge.runManual(() => rankCliproxy(input, {
        onProgress: (snapshot) => {
          if (window.isDestroyed() || frame !== window.webContents.mainFrame
              || !isTrustedRendererUrl(frame.url, startedAtUrl)) return;
          frame.send("proxy:rank-whitelist-progress", snapshot);
        }
      }));
  });
  handle("proxy:copy", (_event, value: string) => {
    if (typeof value !== "string" || value.length > 500_000) {
      throw new Error("Proxy clipboard payload is invalid or too large.");
    }
    clipboard.writeText(value);
    return { ok: true } as const;
  });
  handle("config:select", async () => {
    const result = await dialog.showOpenDialog(window, {
      properties: ["openFile"],
      filters: [{ name: "Automation config", extensions: ["csv", "json"] }]
    });
    return result.canceled ? null : result.filePaths[0];
  });
  handle("config:load", (_event, path: string) => validateConfigFile(path));
  handle("config:validate", (_event, path: string) => validateConfigFile(path));

  const run = async (_event: Electron.IpcMainInvokeEvent, request: JobRequest) => {
    if (autoCreateStartInFlight || (await autoCreate()).snapshot().mode === "running") {
      throw new Error("Pause or Stop Auto Create before starting another Operator job.");
    }
    assertRealJob(request);
    const stored = await readSettings();
    const settings = mergeRuntimeSettings(stored, sanitizeSettings(request.settings));
    const result = await runner.run({ ...request, settings });
    if (result.status === "success" && request.command === "quick-create" && request.quickCreate?.country) {
      const providers = request.quickCreate.proxyMode === "mixed"
        ? (["novproxy", "cliproxy"] as const)
        : request.quickCreate.proxyMode === "novproxy" || request.quickCreate.proxyMode === "cliproxy"
          ? [request.quickCreate.proxyMode]
          : [];
      for (const provider of providers) {
        await saveRecentCountry(provider, request.quickCreate.country);
      }
    }
    return result;
  };
  handle("discover", run);
  handle("dry-run", run);
  handle("apply-defaults", run);
  handle("quick-create", run);
  handle("retry-gpm-login", run);
  handle("register-chatgpt", run);
  handle("create-profiles", run);
  handle("edit-profiles", run);
  handle("bulk-edit", run);
  handle("remove-extension", run);
  handle("stop-job", () => runner.stop());
  handle("window-arranger:scan", (_event, options: Partial<WindowArrangeOptions>) => scanWindowProfiles(options));
  handle("window-arranger:arrange", (_event, options: Partial<WindowArrangeOptions>) => arrangeWindowProfiles(options));
  handle("window-arranger:auto-arrange", async (_event, options: Partial<WindowArrangeOptions>) => {
    const execution = await autoWindowArrangeControl.run(() => autoArrangeWindowProfiles(options));
    if (!execution.executed) {
      throw new Error("Automatic window arrange is paused. Manual Arrange remains available.");
    }
    return execution.value;
  });
  handle("window-arranger:auto-status", () => getAutoWindowArrangeStatus());
  handle("window-arranger:auto-set-enabled", async (_event, enabled: boolean) => {
    if (typeof enabled !== "boolean") throw new Error("Automatic window arrange state must be a boolean.");
    return saveSettingsWithAutoArrangeRuntime(enabled);
  });
  handle("window-arranger:open", () => openWindowArranger());
  handle("dashboard:running-profiles", async () => {
    const settings = await readSettings();
    try {
      const profiles = await automationCoordinator.runExclusive(
        "dashboard:running-profiles",
        () => scanRunningProfiles(settings),
        { timeoutMs: 1000 }
      );
      return { profiles, blocked: false };
    } catch (error) {
      if (error instanceof GoLoginNavigationBlockedError) {
        return { profiles: null, blocked: true, message: error.message };
      }
      throw error;
    }
  });
  handle("dashboard:rotate-proxy", async (_event, request: RotateProxyRequest) => {
    if ((await autoCreate()).snapshot().mode === "running") {
      throw new Error("Pause or Stop Auto Create before rotating a proxy manually.");
    }
    const settings = await readSettings();
    return automationCoordinator.runExclusive(
      `dashboard:rotate-proxy:${request.profile}`,
      () => rotateProfileProxy(settings, request),
      { timeoutMs: 1000 }
    );
  });
  handle("fingerprint:get-registry", () => observedFingerprintSummary());
  handle("registration:profile", async (_event, profileName: string) => {
    if (typeof profileName !== "string" || !profileName.trim() || profileName.trim().length > 200) {
      throw new Error("Registration profile name must contain 1–200 characters.");
    }
    const normalizedProfileName = profileName.trim();
    const settings = await readSettings();
    return automationCoordinator.runExclusive(
      `registration:profile:${normalizedProfileName}`,
      () => inspectRegistrationProfile(settings, normalizedProfileName),
      { timeoutMs: 1_000 }
    );
  });
  handle("registration:profiles", async () => {
    const settings = await readSettings();
    return automationCoordinator.runExclusive(
      "registration:profiles",
      () => listRegistrationProfiles(settings),
      { timeoutMs: 1_000 }
    );
  });
  handle("registration:services", () => listOtpGmailServices());
  handle("registration:email-services", (_event, provider: unknown) =>
    listRegistrationEmailServices(resolveRegistrationEmailProvider(provider)));
  handle("fingerprint:measure", async (_event, request: FingerprintMeasurementRequest) => {
    const settings = await readSettings();
    const logger = new Logger("fingerprint-verification", settings.logFolder);
    return automationCoordinator.runExclusive(
      `fingerprint:measure:${request.profileId}:${request.phase}`,
      () => measureObservedFingerprint(request, settings, logger),
      { timeoutMs: 1000 }
    );
  });

  handle("open-screenshot", async (_event, path: string, mode: "preview" | "external" = "preview") => {
    const settings = await readSettings();
    if (mode !== "preview" && mode !== "external") throw new Error("Invalid screenshot mode.");
    const target = await screenshotFile(path, settings.screenshotFolder);
    const extension = extname(target).toLowerCase();
    if (![".png", ".jpg", ".jpeg", ".webp"].includes(extension) || !(await stat(target)).isFile()) {
      throw new Error("Unsupported screenshot file.");
    }
    const file = await open(target, "r");
    let bytes: Buffer;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size < 12 || info.size > 16 * 1024 * 1024) {
        throw new Error("Invalid screenshot or larger than 16 MiB.");
      }
      bytes = Buffer.alloc(info.size);
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error("Incomplete screenshot.");
        offset += bytesRead;
      }
    } finally {
      await file.close();
    }
    const valid = extension === ".png" ? bytes.toString("hex", 0, 8) === "89504e470d0a1a0a"
      : extension === ".webp" ? bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP"
      : bytes.toString("hex", 0, 3) === "ffd8ff";
    if (!valid) throw new Error("Screenshot signature does not match its extension.");
    if (mode === "external") {
      if (await shell.openPath(target)) throw new Error("Could not open screenshot.");
      return null;
    }
    const mime = extension === ".jpg" || extension === ".jpeg" ? "image/jpeg" : `image/${extension.slice(1)}`;
    return `data:${mime};base64,${bytes.toString("base64")}`;
  });

  handle("export-report", async (_event, request: ExportReportRequest) => {
    const result = await dialog.showSaveDialog(window, {
      defaultPath: request.suggestedName,
      filters: request.format === "json"
        ? [{ name: "JSON report", extensions: ["json"] }]
        : [{ name: "CSV report", extensions: ["csv"] }]
    });
    if (result.canceled || !result.filePath) return null;
    const sanitized = maskSecrets(request.data);
    const content = request.format === "json"
      ? JSON.stringify(sanitized, null, 2)
      : reportCsv(sanitized);
    await writeReportAtomically(result.filePath, content);
    return result.filePath;
  });

  return async () => {
    autoCreateControlEpoch++;
    const previous = autoCreateSupervisor;
    autoCreateSupervisor = undefined;
    const result = await previous?.stop();
    if (result?.stopIncomplete) console.warn("[OPERATOR_STOP_INCOMPLETE]");
  };
}
