import { app, clipboard, dialog, ipcMain, safeStorage, shell, type BrowserWindow } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import Papa from "papaparse";
import { validateConfigFile, maskSecrets } from "../core/configService.js";
import { autoWindowArrangeControl } from "../core/autoWindowArrangeControl.js";
import { getAutoWindowArrangeStatus, setAutoWindowArrangeEnabled } from "../core/autoWindowArrangeRuntime.js";
import { JobRunner } from "../core/jobRunner.js";
import { fetchNovProxyCredentials, maskApiKey, resolveNovProxyKey } from "../core/novProxyService.js";
import { fetchCliproxyCredentials, resolveCliproxyKey } from "../core/cliproxyService.js";
import { extractProxyCredentials } from "../core/proxyExtractionService.js";
import { rankCliproxy } from "../core/manualCliproxyLatency.js";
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
      cliproxy: { ...state.settings.cliproxy, apiKey: cliproxyApiKey }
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
    cliproxy: { ...settings.cliproxy, apiKey: undefined }
  };
  return {
    version: 4,
    settings: cleanSettings,
    encryptedNovProxyApiKey: encryptSettingsSecret(novProxyApiKey, safeStorage),
    encryptedCliproxyApiKey: encryptSettingsSecret(cliproxyApiKey, safeStorage)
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
      () => stateFromSettings(settings)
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
    cliproxy: sanitizeCliproxySettings(input.cliproxy)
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

async function saveSettings(input: RuntimeSettings): Promise<RuntimeSettings> {
  let settings = { ...DEFAULT_RUNTIME_SETTINGS };
  await atomicUpdateJson<PersistedSettings>(
    settingsPath(),
    "settings-save",
    isPersistedSettings,
    () => stateFromSettings({ ...DEFAULT_RUNTIME_SETTINGS }),
    (state) => {
      const stored = sanitizeSettings({ ...DEFAULT_RUNTIME_SETTINGS, ...settingsFromState(state) });
      settings = mergeRuntimeSettings(stored, input);
      return stateFromSettings(settings);
    }
  );
  return publicSettings(settings);
}

async function saveSettingsWithAutoArrangeRuntime(input: RuntimeSettings): Promise<{
  settings: RuntimeSettings;
  status: ReturnType<typeof getAutoWindowArrangeStatus>;
}> {
  if (input.autoArrangeEnabled === false) await setAutoWindowArrangeEnabled(false);
  const stored = await readSettings();
  const enabled = typeof input.autoArrangeEnabled === "boolean"
    ? input.autoArrangeEnabled
    : stored.autoArrangeEnabled;
  const settings = await saveSettings({ ...input, autoArrangeEnabled: enabled });
  const status = await setAutoWindowArrangeEnabled(enabled);
  return { settings, status };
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

function reportRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map((item) =>
      typeof item === "object" && item !== null ? item as Record<string, unknown> : { value: item }
    );
  }
  if (typeof data === "object" && data !== null) return [data as Record<string, unknown>];
  return [{ value: data }];
}

function isInside(parent: string, child: string): boolean {
  const path = relative(resolve(parent), resolve(child));
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

export function registerIpc(window: BrowserWindow, runner: JobRunner): () => void {
  const student = createStudentRuntime();
  void student.startBridge().catch(() => undefined);
  const unsubscribe = runner.subscribe((event) => {
    if (!window.isDestroyed()) window.webContents.send("job:event", event);
  });
  type IpcHandler = Parameters<typeof ipcMain.handle>[1];
  const handle = (channel: string, listener: IpcHandler) => ipcMain.handle(channel, (event, ...args) => {
    const expectedUrl = window.webContents.getURL();
    const actualUrl = event.senderFrame?.url ?? "";
    if (event.sender.id !== window.webContents.id || !isTrustedRendererUrl(actualUrl, expectedUrl)) {
      throw new Error("IPC sender is not the trusted application renderer.");
    }
    return listener(event, ...args);
  });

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
  handle("settings:save", async (_event, input: RuntimeSettings) => {
    const saved = await saveSettingsWithAutoArrangeRuntime(input);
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
  let latencyBatchBusy = false;
  handle("proxy:rank-whitelist", async (event, input: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame !== window.webContents.mainFrame) {
      throw new Error("IPC sender is not the trusted application renderer.");
    }
    const startedAtUrl = frame.url;
    if (latencyBatchBusy) throw new Error("Đang có lượt đo CliProxy. Hãy chờ lượt này hoàn tất.");
    latencyBatchBusy = true;
    try {
      return await rankCliproxy(input, {
        onProgress: (snapshot) => {
          if (window.isDestroyed() || frame !== window.webContents.mainFrame
              || !isTrustedRendererUrl(frame.url, startedAtUrl)) return;
          frame.send("proxy:rank-whitelist-progress", snapshot);
        }
      });
    }
    finally { latencyBatchBusy = false; }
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
    const stored = await readSettings();
    return saveSettingsWithAutoArrangeRuntime({ ...stored, autoArrangeEnabled: enabled });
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
    const allowedRoots = [settings.screenshotFolder, resolve("artifacts", "screenshots")];
    if (!allowedRoots.some((root) => isInside(root, path))) {
      throw new Error("Screenshot path is outside the configured artifact folders.");
    }
    const extension = extname(path).toLowerCase();
    if (![".png", ".jpg", ".jpeg", ".webp"].includes(extension)) {
      throw new Error("Unsupported screenshot format.");
    }
    if (mode === "external") {
      await shell.openPath(resolve(path));
      return null;
    }
    const bytes = await readFile(resolve(path));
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
      : Papa.unparse(reportRows(sanitized));
    await writeFile(result.filePath, content, "utf8");
    return result.filePath;
  });

  return () => {
    void student.stop();
    for (const channel of ['student:outlook-check',"student:preview", "student:oauth-save", "student:oauth-import", "student:setup", "student:configure", "student:status", "student:stop"]) ipcMain.removeHandler(channel);
    unsubscribe();
    ipcMain.removeHandler("proxy:rank-whitelist");
    ipcMain.removeHandler("settings:get");
    ipcMain.removeHandler("retry-gpm-login");
    ipcMain.removeHandler("gpm:test-api");
    ipcMain.removeHandler("settings:save");
    ipcMain.removeHandler("novproxy:test-api");
    ipcMain.removeHandler("config:select");
    ipcMain.removeHandler("config:load");
    ipcMain.removeHandler("config:validate");
    for (const channel of [
      "discover",
      "dry-run",
      "apply-defaults",
      "quick-create",
      "register-chatgpt",
      "create-profiles",
      "edit-profiles",
      "bulk-edit",
      "remove-extension",
      "stop-job",
      "window-arranger:scan",
      "window-arranger:arrange",
      "window-arranger:auto-arrange",
      "window-arranger:auto-status",
      "window-arranger:auto-set-enabled",
      "window-arranger:open",
      "dashboard:running-profiles",
      "dashboard:rotate-proxy",
      "fingerprint:get-registry",
      "registration:profile",
      "registration:profiles",
      "registration:services",
      "fingerprint:measure",
      "open-screenshot",
      "export-report"
    ]) {
      ipcMain.removeHandler(channel);
    }
  };
}
