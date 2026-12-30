import type { AutomationConfig, BulkConfig, Defaults, ProfileConfig } from "../config/schema.js";
import type { ChatGptAccountInput, ChatGptAutoLoginOptions } from "./chatgptLoginTypes.js";
import type { ProfileRef } from "./browserProviders/types.js";
import type { ChatGptRegistrationInput } from "./chatgptRegistrationTypes.js";
import type { DiscoveryResult } from "../gologin/discovery.js";
import type { LogRecord } from "../utils/logger.js";

export type JobStatus = "idle" | "running" | "success" | "partial" | "failed" | "stopped";

export type OutcomeStatus = "success" | "partial" | "failed" | "stopped" | "unknown";
export type ItemOutcomeStatus = "success" | "failed" | "stopped" | "unknown" | "skipped";

export interface ItemOutcome<T = unknown> {
  id: string;
  status: ItemOutcomeStatus;
  phase: string;
  data?: T;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
  };
}

export interface OperationOutcome<T = unknown> {
  status: OutcomeStatus;
  data?: T;
  items: ItemOutcome[];
  summary: {
    requested: number;
    success: number;
    failed: number;
    stopped: number;
    unknown: number;
    skipped: number;
  };
}

export type ProfileRunStatus =
  | "pending"
  | "running"
  | "creating"
  | "verifying"
  | "success"
  | "failed"
  | "skipped"
  | "unknown";

export type AutomationCommand =
  | "discover"
  | "dry-run"
  | "apply-defaults"
  | "quick-create"
  | "retry-gpm-login"
  | "register-chatgpt"
  | "create-profiles"
  | "edit-profiles"
  | "bulk-edit"
  | "remove-extension";

export type ProxyMode = "direct" | "novproxy" | "cliproxy" | "mixed" | "pasted";
export type BrowserProvider = "gologin" | "gpm";

export interface GpmSettings {
  host: "127.0.0.1";
  apiVersion: "v1" | "v3";
  port: number;
  instanceId: string;
  groupId: string;
  browserVersion: string;
}
export type NovProxyProtocol = "socks5" | "http";
export type VerificationMode = "fast-create" | "proxy-pre-submit" | "full-manual-debug";
export type ProxyVerificationMode = "fast-pre-submit" | "post-save-readback" | "unknown";

export interface NovProxySettings {
  apiKey?: string;
  hasApiKey?: boolean;
  apiKeySource?: "env" | "settings" | "none";
  startingPort: number;
  state: string;
  city: string;
  protocol: NovProxyProtocol;
  recentlyUsedCountries: string[];
}

export interface CliproxySettings {
  recycleStoppedProfiles?: boolean;
  apiKey?: string;
  hasApiKey?: boolean;
  apiKeySource?: "env" | "settings" | "none";
  startingPort: number;
  protocol: "socks5";
  recentlyUsedCountries: string[];
}

export type ProxyExtractionProvider = "novproxy" | "cliproxy";

export interface ProxyExtractionRequest {
  provider: ProxyExtractionProvider;
  country: string;
  quantity: number;
}

export interface ProxyExtractionResult {
  provider: ProxyExtractionProvider;
  country: string;
  quantity: number;
  protocol: NovProxyProtocol;
  startingPort: number;
  proxies: string[];
}

export interface QuickCreateProxyDistribution {
  novproxy: number;
  cliproxy: number;
}

export interface QuickCreateOptions {
  gologinProfile?: import("./gologinCreationPolicy.js").GoLoginCreationSettings;
  gpmProfile?: import("./gpmCreationPolicy.js").GpmCreationSettings;
  browserProvider?: BrowserProvider;
  proxyMode: ProxyMode;
  country?: string;
  proxyDistribution?: QuickCreateProxyDistribution;
  pastedProxyText?: string;
  chatGptAutoLogin?: ChatGptAutoLoginOptions;
}

export interface RunningProfile {
  profile: string;
  country: string | null;
  status: "running" | "stopped" | "unknown";
  currentProxy: string | null;
  lastRotated: string | null;
  source: "row" | "cache" | "unknown";
  proxyProvider: "novproxy" | "cliproxy" | "pasted" | null;
}

export interface RunningProfilesSnapshot {
  profiles: RunningProfile[] | null;
  blocked: boolean;
  message?: string;
}

export interface RotateProxyRequest {
  profile: string;
  country?: string;
  confirmRestart: boolean;
  verificationMode?: Exclude<ProxyVerificationMode, "unknown">;
}

export interface RotateProxyResult {
  profile: string;
  country: string;
  status: "success" | "partial" | "failed" | "unknown" | "stopped";
  previousProxy: string | null;
  currentProxy: string | null;
  wasRunning: boolean;
  restarted: boolean;
  stoppedByOperation: boolean;
  proxyUpdate: "success" | "failed" | "unknown" | "stopped";
  restartRecovery: "not-needed" | "success" | "failed" | "unknown";
  mutationError?: string;
  recoveryError?: string;
  verificationMode: ProxyVerificationMode;
  logPath?: string;
  message?: string;
}

export type AppPage =
  | "dashboard"
  | "config"
  | "dry-run"
  | "create"
  | "auto-create"
  | "register"
  | "verify-student"
  | "proxy-extractor"
  | "cliproxy-latency"
  | "advanced"
  | "bulk"
  | "extensions"
  | "windows"
  | "results"
  | "settings";

export interface NoiProxySettings {
  provider: "711proxy" | "cliproxy";
  host: string;
  port: number;
  username: string;
  password?: string;
  hasPassword?: boolean;
}

export const DEFAULT_NOI_PROXY_SETTINGS: NoiProxySettings = {
  provider: "711proxy",
  host: "global.rotgb.trustsource.live",
  port: 10000,
  username: "",
  password: ""
};

export interface RuntimeSettings {
  browserProvider: BrowserProvider;
  appPath?: string;
  debugHost: "127.0.0.1";
  debugPort: number;
  screenshotFolder: string;
  logFolder: string;
  timeoutMs: number;
  retryCount: number;
  stopOnError: boolean;
  batchSize: "auto" | number;
  restartIfNeeded: boolean;
  autoArrangeEnabled: boolean;
  novProxy: NovProxySettings;
  cliproxy: CliproxySettings;
  noiProxy?: NoiProxySettings;
  gpm: GpmSettings;
}

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  browserProvider: "gologin",
  debugHost: "127.0.0.1",
  debugPort: 9223,
  screenshotFolder: "artifacts/screenshots",
  logFolder: "logs",
  timeoutMs: 15000,
  retryCount: 3,
  stopOnError: false,
  batchSize: "auto",
  restartIfNeeded: true,
  autoArrangeEnabled: true,
  novProxy: {
    startingPort: 443,
    state: "Random",
    city: "Random",
    protocol: "socks5",
    recentlyUsedCountries: []
  },
  cliproxy: {
    startingPort: 443,
    protocol: "socks5",
    recentlyUsedCountries: []
  },
  noiProxy: { ...DEFAULT_NOI_PROXY_SETTINGS },
  gpm: {
    host: "127.0.0.1",
    apiVersion: "v1",
    port: 9495,
    instanceId: "gpm-local-default",
    groupId: "",
    browserVersion: ""
  }
};

export interface ConfigIssue {
  row?: number;
  field?: string;
  severity: "warning" | "error";
  message: string;
}

export interface ConfigPreviewRow {
  index: number;
  name: string;
  status: "valid" | "warning" | "invalid";
  issues: ConfigIssue[];
  data: Record<string, unknown>;
}

export interface ConfigPreview {
  path: string;
  format: "csv" | "json";
  valid: boolean;
  rowCount: number;
  validCount: number;
  warningCount: number;
  invalidCount: number;
  issues: ConfigIssue[];
  rows: ConfigPreviewRow[];
  normalized?: AutomationConfig;
}

export interface ExecutionPlan {
  profileCount: number;
  profilesToCreate: number;
  advancedProfileCount: number;
  invalidProfileCount: number;
  identicalGroups: string[][];
  defaultFields: string[];
  bulkFields: string[];
  perProfileAdvanced: Array<{ name: string; fields: string[] }>;
  sequentialFallbackFields: string[];
  batchLimit: number | null;
  batchCount: number;
  estimatedSeconds: { min: number; max: number };
}

export interface DryRunResult {
  configPath: string;
  receiptPath: string;
  environment: DiscoveryResult;
  plan: ExecutionPlan;
}

export interface JobRequest {
  command: AutomationCommand;
  settings: RuntimeSettings;
  configPath?: string;
  extension?: string;
  quantity?: number;
  execute?: boolean;
  confirmation?: string;
  quickCreate?: QuickCreateOptions;
  gpmRetry?: { profile: ProfileRef; account: ChatGptAccountInput };
  registration?: ChatGptRegistrationInput;
}

export interface JobResult {
  jobId: string;
  command: AutomationCommand;
  status: Exclude<JobStatus, "idle" | "running">;
  startedAt: string;
  finishedAt: string;
  logPath?: string;
  data?: unknown;
  error?: string;
}

export type JobEvent =
  | { type: "job"; jobId: string; status: JobStatus; command: AutomationCommand; message?: string }
  | { type: "log"; jobId: string; record: LogRecord }
  | {
      type: "profile";
      jobId: string;
      profile: string;
      status: ProfileRunStatus;
      action: string;
      message?: string;
      screenshotPath?: string;
    }
  | { type: "result"; jobId: string; result: JobResult };

export interface ExportReportRequest {
  format: "json" | "csv";
  suggestedName: string;
  data: unknown;
}

export interface WindowArrangeOptions {
  keyword: string;
  columns: number;
  autoColumns?: boolean;
  maxPrimary: number;
  gap: number;
  marginLeft: number;
  marginTop: number;
  marginRight: number;
  marginBottom: number;
  sort: boolean;
  restore: boolean;
  timeoutMs?: number;
}

export interface AutoWindowArrangeStatus {
  enabled: boolean;
  monitorActive: boolean;
  arranging: boolean;
  activeAutomaticArranges: number;
}

export interface WindowArrangeRectangle {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface WindowArrangeMonitor {
  deviceName: string;
  primary: boolean;
  bounds: WindowArrangeRectangle;
  workingArea: WindowArrangeRectangle;
}

export interface WindowProfileWindow {
  hwnd: string;
  handleValue: number;
  pid: number;
  processName: string;
  title: string;
  path: string;
  targetMonitor: string;
  enumIndex: number;
}

export interface WindowArrangeResult {
  ok: boolean;
  mode: "Scan" | "Arrange";
  keyword: string;
  columns: number;
  maxPrimary: number;
  debugLogPath: string;
  summary: {
    windowCount: number;
    primaryCount: number;
    secondaryCount: number;
    movedCount: number;
    skippedCount: number;
  };
  monitors: WindowArrangeMonitor[];
  windows: WindowProfileWindow[];
  movedWindows: WindowProfileWindow[];
  error?: string;
  rawOutput?: string;
}

export type { AutomationConfig, BulkConfig, Defaults, DiscoveryResult, LogRecord, ProfileConfig };
export type {
  FieldClassification,
  FingerprintMeasurementRequest,
  FingerprintRegistrySummary,
  FingerprintRunPhase,
  FingerprintVerificationStatus,
  FingerprintWorkflowStatus,
  MeasurementEnvironment,
  ObservedFingerprintRegistry,
  ObservedFingerprintRun,
  ObservedFingerprintValues,
  ObservedProfileEntry,
  ProfileIsolationResult,
  RuntimeDistinctnessResult,
  RuntimeStabilityResult
} from "./fingerprintTypes.js";
export type { ProfileRef, ProfileRuntimeHandle } from "./browserProviders/types.js";
