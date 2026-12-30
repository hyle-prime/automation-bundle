import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { SuccessList, ClearResult } from "./autoCreateSuccessAccounts.js";
import type { NoiLatencyBridgeState } from "./noiLatencyBridge.js";
import type { CliproxyProgress, RankCliproxyRequest, RankCliproxyResult } from "../core/manualCliproxyLatency.js";
import type {
  AutoWindowArrangeStatus,
  ConfigPreview,
  CliproxySettings,
  ExportReportRequest,
  FingerprintMeasurementRequest,
  FingerprintRegistrySummary,
  JobEvent,
  JobRequest,
  JobResult,
  NovProxySettings,
  ProxyExtractionRequest,
  ProxyExtractionResult,
  RotateProxyRequest,
  RotateProxyResult,
  RunningProfilesSnapshot,
  RuntimeSettings,
  WindowArrangeOptions,
  WindowArrangeResult
} from "../core/types.js";
import type { GpmConnectionInfo } from "../gpm/apiClient.js";
import type { StudentJob } from "../core/studentVerificationService.js";
import type { StudentRecord } from "../core/studentVerificationData.js";
import type { StudentOAuthStatus, StudentSetupStatus } from "./studentVerificationRuntime.js";
import type {
  ChatGptRegistrationProfileSummary,
  RegistrationEmailProviderId,
  OtpGmailServiceListResult
} from "../core/chatgptRegistrationTypes.js";
import type { AutoCreateControlTarget } from "../core/autoCreateCapabilities.js";
import type { AutoCreateStartRequest, AutoCreateSnapshot } from "../core/autoCreateTypes.js";

export interface DesktopApi {
  startAutoCreate(request: AutoCreateStartRequest, target: AutoCreateControlTarget): Promise<AutoCreateSnapshot>;
  resumeAutoCreate(target: AutoCreateControlTarget): Promise<AutoCreateSnapshot>;
  pauseAutoCreate(target: AutoCreateControlTarget): Promise<AutoCreateSnapshot>;
  stopAutoCreate(target: AutoCreateControlTarget): Promise<AutoCreateSnapshot>;
  getAutoCreateSuccessCount(): Promise<number | null>;
  listAutoCreateSuccessAccounts(): Promise<SuccessList | null>;
  clearAutoCreateSuccessAccounts(version: string): Promise<ClearResult>;
  getAutoCreateStatus(): Promise<AutoCreateSnapshot>;
  onAutoCreateSnapshot(listener: (snapshot: AutoCreateSnapshot) => void): () => void;
  studentPreview(path: string): Promise<{ records: StudentRecord[]; fingerprints: string[]; gmail: { connected: boolean; email?: string }; oauthConfigured: boolean; jobs: StudentJob[] }>;
  studentSaveOAuth(input: { clientId: string; clientSecret?: string }): Promise<StudentOAuthStatus>;
  studentImportOAuth(): Promise<StudentOAuthStatus | null>;
  studentSetup(): Promise<StudentSetupStatus>;
  studentConfigure(input: { path: string; automaticRestartLimit?: number; flowRunLimit?: number;mailProvider?:'gmail'|'outlook';outlookPath?:string }): Promise<void>;
  studentOutlookCheck(email:string):Promise<{connected:true}>;
  studentStatus(): Promise<StudentJob[]>;
  studentStop(): Promise<void>;
  getSettings(): Promise<RuntimeSettings>;
  saveSettings(settings: RuntimeSettings): Promise<RuntimeSettings>;
  testNovProxy(settings: Partial<NovProxySettings>): Promise<{ ok: true; source: string; proxy: string | null }>;
  testCliproxy(settings: Partial<CliproxySettings>): Promise<{ ok: true; source: string; proxy: string | null }>;
  testGpm(settings: Partial<RuntimeSettings["gpm"]>): Promise<GpmConnectionInfo>;
  extractProxies(request: ProxyExtractionRequest): Promise<ProxyExtractionResult>;
  rankCliproxy(request: RankCliproxyRequest): Promise<RankCliproxyResult>;
  noiBridgeStatus(): Promise<NoiLatencyBridgeState>;
  noiBridgeEnable(): Promise<NoiLatencyBridgeState>;
  noiBridgeStart(extensionId: string): Promise<NoiLatencyBridgeState>;
  noiBridgeApprove(clientId: string, fingerprint: string): Promise<NoiLatencyBridgeState>;
  noiBridgeStop(): Promise<NoiLatencyBridgeState>;
  onCliproxyProgress(listener: (snapshot: CliproxyProgress) => void): () => void;
  copyProxyText(value: string): Promise<{ ok: true }>;
  selectConfig(): Promise<string | null>;
  loadConfig(path: string): Promise<ConfigPreview>;
  validateConfig(path: string): Promise<ConfigPreview>;
  runJob(request: JobRequest): Promise<JobResult>;
  stopJob(): Promise<boolean>;
  openScreenshot(path: string, mode?: "preview" | "external"): Promise<string | null>;
  exportReport(request: ExportReportRequest): Promise<string | null>;
  scanWindows(options: Partial<WindowArrangeOptions>): Promise<WindowArrangeResult>;
  arrangeWindows(options: Partial<WindowArrangeOptions>): Promise<WindowArrangeResult>;
  autoArrangeWindows(options: Partial<WindowArrangeOptions>): Promise<WindowArrangeResult>;
  getAutoArrangeStatus(): Promise<AutoWindowArrangeStatus>;
  setAutoArrangeEnabled(enabled: boolean): Promise<{ settings: RuntimeSettings; status: AutoWindowArrangeStatus }>;
  openWindowArranger(): Promise<{ ok: true; launcherPath: string }>;
  getRunningProfiles(): Promise<RunningProfilesSnapshot>;
  rotateProxy(request: RotateProxyRequest): Promise<RotateProxyResult>;
  getFingerprintRegistry(): Promise<FingerprintRegistrySummary>;
  inspectRegistrationProfile(profileName: string): Promise<ChatGptRegistrationProfileSummary | null>;
  listRegistrationProfiles(): Promise<ChatGptRegistrationProfileSummary[]>;
  listOtpGmailServices(): Promise<OtpGmailServiceListResult>;
  listRegistrationEmailServices(provider: RegistrationEmailProviderId): Promise<OtpGmailServiceListResult>;
  measureFingerprint(request: FingerprintMeasurementRequest): Promise<FingerprintRegistrySummary["entries"][number]>;
  getPathForFile(file: File): string;
  onJobEvent(listener: (event: JobEvent) => void): () => void;
}

const channels = {
  discover: "discover",
  "dry-run": "dry-run",
  "apply-defaults": "apply-defaults",
  "quick-create": "quick-create",
  "retry-gpm-login": "retry-gpm-login",
  "register-chatgpt": "register-chatgpt",
  "create-profiles": "create-profiles",
  "edit-profiles": "edit-profiles",
  "bulk-edit": "bulk-edit",
  "remove-extension": "remove-extension"
} as const;

const api: DesktopApi = {
  startAutoCreate: (request, target) => ipcRenderer.invoke("auto-create:start", request, target, "start"),
  resumeAutoCreate: (target) => ipcRenderer.invoke("auto-create:start", undefined, target, "resume"),
  pauseAutoCreate: (target) => ipcRenderer.invoke("auto-create:pause", target),
  stopAutoCreate: (target) => ipcRenderer.invoke("auto-create:stop", target),
  getAutoCreateSuccessCount: () => ipcRenderer.invoke("auto-create:success-count"),
  listAutoCreateSuccessAccounts: () => ipcRenderer.invoke("auto-create:success-list"),
  clearAutoCreateSuccessAccounts: version => ipcRenderer.invoke("auto-create:success-clear", version),
  getAutoCreateStatus: () => ipcRenderer.invoke("auto-create:status"),
  onAutoCreateSnapshot: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: AutoCreateSnapshot) => listener(snapshot);
    ipcRenderer.on("auto-create:snapshot", handler);
    return () => ipcRenderer.removeListener("auto-create:snapshot", handler);
  },
  studentPreview: (path) => ipcRenderer.invoke("student:preview", path),
  studentSaveOAuth: (input) => ipcRenderer.invoke("student:oauth-save", input),
  studentImportOAuth: () => ipcRenderer.invoke("student:oauth-import"),
  studentSetup: () => ipcRenderer.invoke("student:setup"),
  studentConfigure: (input) => ipcRenderer.invoke("student:configure", input),
  studentOutlookCheck: email => ipcRenderer.invoke('student:outlook-check',email),
  studentStatus: () => ipcRenderer.invoke("student:status"),
  studentStop: () => ipcRenderer.invoke("student:stop"),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (settings) => ipcRenderer.invoke("settings:save", settings),
  testNovProxy: (settings) => ipcRenderer.invoke("novproxy:test-api", settings),
  testCliproxy: (settings) => ipcRenderer.invoke("cliproxy:test-api", settings),
  testGpm: (settings) => ipcRenderer.invoke("gpm:test-api", settings),
  extractProxies: (request) => ipcRenderer.invoke("proxy:extract", request),
  rankCliproxy: (request) => ipcRenderer.invoke("proxy:rank-whitelist", request),
  noiBridgeStatus: () => ipcRenderer.invoke("noi:latency-status"),
  noiBridgeEnable: () => ipcRenderer.invoke("noi:latency-enable"),
  noiBridgeStart: (id) => ipcRenderer.invoke("noi:latency-start", id),
  noiBridgeApprove: (id, fingerprint) => ipcRenderer.invoke("noi:latency-approve", id, fingerprint),
  noiBridgeStop: () => ipcRenderer.invoke("noi:latency-stop"),
  onCliproxyProgress: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: CliproxyProgress) => listener(snapshot);
    ipcRenderer.on("proxy:rank-whitelist-progress", handler);
    return () => ipcRenderer.removeListener("proxy:rank-whitelist-progress", handler);
  },
  copyProxyText: (value) => ipcRenderer.invoke("proxy:copy", value),
  selectConfig: () => ipcRenderer.invoke("config:select"),
  loadConfig: (path) => ipcRenderer.invoke("config:load", path),
  validateConfig: (path) => ipcRenderer.invoke("config:validate", path),
  runJob: (request) => ipcRenderer.invoke(channels[request.command], request),
  stopJob: () => ipcRenderer.invoke("stop-job"),
  openScreenshot: (path, mode = "preview") => ipcRenderer.invoke("open-screenshot", path, mode),
  exportReport: (request) => ipcRenderer.invoke("export-report", request),
  scanWindows: (options) => ipcRenderer.invoke("window-arranger:scan", options),
  arrangeWindows: (options) => ipcRenderer.invoke("window-arranger:arrange", options),
  autoArrangeWindows: (options) => ipcRenderer.invoke("window-arranger:auto-arrange", options),
  getAutoArrangeStatus: () => ipcRenderer.invoke("window-arranger:auto-status"),
  setAutoArrangeEnabled: (enabled) => ipcRenderer.invoke("window-arranger:auto-set-enabled", enabled),
  openWindowArranger: () => ipcRenderer.invoke("window-arranger:open"),
  getRunningProfiles: () => ipcRenderer.invoke("dashboard:running-profiles"),
  rotateProxy: (request) => ipcRenderer.invoke("dashboard:rotate-proxy", request),
  getFingerprintRegistry: () => ipcRenderer.invoke("fingerprint:get-registry"),
  inspectRegistrationProfile: (profileName) => ipcRenderer.invoke("registration:profile", profileName),
  listRegistrationProfiles: () => ipcRenderer.invoke("registration:profiles"),
  listOtpGmailServices: () => ipcRenderer.invoke("registration:services"),
  listRegistrationEmailServices: (provider) => ipcRenderer.invoke("registration:email-services", provider),
  measureFingerprint: (request) => ipcRenderer.invoke("fingerprint:measure", request),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  onJobEvent: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: JobEvent) => listener(payload);
    ipcRenderer.on("job:event", handler);
    return () => ipcRenderer.removeListener("job:event", handler);
  }
};

contextBridge.exposeInMainWorld("gologin", api);
