import { create } from "zustand";
import type {
  AppPage,
  AutoWindowArrangeStatus,
  AutomationCommand,
  BrowserProvider,
  ConfigPreview,
  DiscoveryResult,
  DryRunResult,
  ExecutionPlan,
  FingerprintMeasurementRequest,
  FingerprintRegistrySummary,
  JobEvent,
  JobResult,
  JobStatus,
  LogRecord,
  ProfileRef,
  QuickCreateOptions,
  ProfileRunStatus,
  RotateProxyRequest,
  RotateProxyResult,
  RunningProfile,
  RuntimeSettings
} from "../../../core/types.js";
import type { ChatGptRegistrationInput } from "../../../core/chatgptRegistrationTypes.js";
import type { ChatGptAccountInput } from "../../../core/chatgptLoginTypes.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../../../core/types.js";
import type { GpmConnectionInfo } from "../../../gpm/apiClient.js";

let gpmConnectionTestGeneration = 0;
let runningProfilesRefreshInFlight = false;

export interface ProfileResult {
  name: string;
  provider?: BrowserProvider;
  instanceId?: string;
  profileId?: string;
  itemId?: string;
  status: ProfileRunStatus;
  action: string;
  message?: string;
  screenshotPath?: string;
}

interface RunOptions {
  execute?: boolean;
  confirmation?: string;
  extension?: string;
  configPath?: string;
  quantity?: number;
  quickCreate?: QuickCreateOptions;
  gpmRetry?: { profile: ProfileRef; account: ChatGptAccountInput };
  registration?: ChatGptRegistrationInput;
}

interface GpmCreateProgress {
  created: number;
  failed: number;
  trialLimitReached: boolean;
}

const emptyGpmCreateProgress = (): GpmCreateProgress => ({ created: 0, failed: 0, trialLimitReached: false });

interface AppState {
  page: AppPage;
  browserProvider: BrowserProvider;
  activeBrowserProvider?: BrowserProvider;
  dryRun: boolean;
  jobStatus: JobStatus;
  currentCommand?: AutomationCommand;
  currentAction?: string;
  settings: RuntimeSettings;
  autoArrangeStatus: AutoWindowArrangeStatus;
  autoArrangeUpdating: boolean;
  configPath?: string;
  bulkConfigPath?: string;
  config?: ConfigPreview;
  discovery?: DiscoveryResult & { appPath?: string; endpoint?: string };
  plan?: ExecutionPlan;
  logs: LogRecord[];
  currentLogPath?: string;
  gpmCreateProgress: GpmCreateProgress;
  profiles: Record<string, ProfileResult>;
  screenshots: string[];
  selectedScreenshot?: string;
  screenshotData?: string;
  lastResult?: JobResult;
  runningProfiles: RunningProfile[];
  runningProfilesLoading: boolean;
  runningProfilesUpdatedAt?: number;
  lastRotateResult?: RotateProxyResult;
  fingerprintRegistry?: FingerprintRegistrySummary;
  fingerprintLoading: boolean;
  gpmConnection?: GpmConnectionInfo;
  gpmTesting: boolean;
  gpmTestError?: string;
  gpmTestEndpoint?: { apiVersion: RuntimeSettings["gpm"]["apiVersion"]; port: number };
  error?: string;
  jobStartedAt?: number;
  jobFinishedAt?: number;
  initialized: boolean;
  setPage(page: AppPage): void;
  setBrowserProvider(provider: BrowserProvider): void;
  setDryRun(value: boolean): void;
  initialize(): Promise<void>;
  bindJobEvents(): () => void;
  chooseConfig(validate?: boolean): Promise<void>;
  loadConfig(path: string): Promise<void>;
  setBulkConfigPath(path: string): void;
  runJob(command: AutomationCommand, options?: RunOptions): Promise<JobResult | undefined>;
  stopJob(): Promise<void>;
  refreshRunningProfiles(): Promise<void>;
  rotateProxy(request: RotateProxyRequest): Promise<RotateProxyResult | undefined>;
  refreshFingerprintRegistry(): Promise<void>;
  measureFingerprint(request: FingerprintMeasurementRequest): Promise<void>;
  testNovProxy(settings?: Partial<RuntimeSettings["novProxy"]>): Promise<{ ok: true; source: string; proxy: string | null } | undefined>;
  testCliproxy(settings?: Partial<RuntimeSettings["cliproxy"]>): Promise<{ ok: true; source: string; proxy: string | null } | undefined>;
  testGpm(settings?: Partial<RuntimeSettings["gpm"]>): Promise<GpmConnectionInfo | undefined>;
  previewScreenshot(path: string): Promise<void>;
  exportReport(format: "json" | "csv"): Promise<string | null>;
  saveSettings(settings: RuntimeSettings): Promise<void>;
  setAutoArrangeEnabled(enabled: boolean): Promise<void>;
  clearError(): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readSettingsAfterFailure() {
  const [preference, runtime] = await Promise.allSettled([
    Promise.resolve().then(() => window.gologin.getSettings()),
    Promise.resolve().then(() => window.gologin.getAutoArrangeStatus())
  ]);
  return { preference, runtime };
}

let arrangeRevision = 0;
let providerSaveTail: Promise<void> = Promise.resolve();

type RendererProfileIdentity = {
  provider?: BrowserProvider;
  instanceId?: string;
  profileId?: string;
  itemId?: string;
};

function recordIdentity(value: unknown): RendererProfileIdentity {
  if (!value || typeof value !== "object") return {};
  const record = value as Record<string, unknown>;
  const details = record.details && typeof record.details === "object"
    ? record.details as Record<string, unknown>
    : {};
  const providerValue = record.provider ?? details.provider;
  const instanceIdValue = record.instanceId ?? details.instanceId;
  const profileIdValue = record.profileId ?? details.profileId;
  const itemIdValue = record.itemId ?? details.itemId;
  const identity: RendererProfileIdentity = {};
  if (providerValue === "gologin" || providerValue === "gpm") identity.provider = providerValue;
  if (typeof instanceIdValue === "string" && instanceIdValue.trim()) identity.instanceId = instanceIdValue;
  if (typeof profileIdValue === "string" && profileIdValue.trim()) identity.profileId = profileIdValue;
  if (typeof itemIdValue === "string" && itemIdValue.trim()) identity.itemId = itemIdValue;
  return identity;
}

function profileResultKey(identity: RendererProfileIdentity, name: string): string {
  return `${identity.provider ?? "unknown"}:${identity.instanceId ?? "default"}:${identity.profileId ?? identity.itemId ?? name}`;
}

function matchingProfileEntry(
  profiles: Record<string, ProfileResult>,
  name: string,
  identity: RendererProfileIdentity
): [string, ProfileResult] | undefined {
  const entries = Object.entries(profiles);
  const sameScope = (profile: ProfileResult) => (
    (!identity.provider || !profile.provider || profile.provider === identity.provider)
    && (!identity.instanceId || !profile.instanceId || profile.instanceId === identity.instanceId)
  );
  const exact = entries.find(([, profile]) => sameScope(profile) && (
    (identity.profileId && profile.profileId === identity.profileId)
    || (identity.itemId && profile.itemId === identity.itemId)
  ));
  if (exact) return exact;
  const pending = entries.filter(([, profile]) => sameScope(profile)
    && profile.name === name
    && !profile.profileId);
  return pending.length === 1 ? pending[0] : undefined;
}

function enrichProfileFromLog(state: AppState, record: LogRecord): Record<string, ProfileResult> {
  if (!record.profile) return state.profiles;
  const identity = recordIdentity(record);
  if (!identity.provider && !identity.profileId) return state.profiles;
  const existing = matchingProfileEntry(state.profiles, record.profile, identity);
  if (!existing) return state.profiles;
  const [oldKey, profile] = existing;
  const enriched = { ...profile, ...identity };
  const nextKey = profileResultKey(enriched, enriched.name);
  if (oldKey === nextKey) return { ...state.profiles, [oldKey]: enriched };
  const next = { ...state.profiles };
  delete next[oldKey];
  next[nextKey] = enriched;
  return next;
}

function applyEvent(state: AppState, event: JobEvent): Partial<AppState> {
  if (event.type === "job") {
    return {
      jobStatus: event.status,
      currentCommand: event.status === "running" ? event.command : state.currentCommand,
      currentLogPath: event.status === "running" ? undefined : state.currentLogPath,
      jobFinishedAt: event.status === "running" ? undefined : Date.now(),
      error: event.status === "failed" ? event.message : state.error
    };
  }
  if (event.type === "log") {
    const screenshot = event.record.screenshotPath;
    const details = event.record.details && typeof event.record.details === "object"
      ? event.record.details as Record<string, unknown> : {};
    const gpmCreateComplete = event.record.action === "create:complete" && details.provider === "gpm";
    const gpmCreateProgress = gpmCreateComplete ? {
      created: state.gpmCreateProgress.created + (event.record.status === "success" ? 1 : 0),
      failed: state.gpmCreateProgress.failed + (event.record.status === "failed" ? 1 : 0),
      trialLimitReached: state.gpmCreateProgress.trialLimitReached
        || details.errorCode === "TrialProfileLimitReached"
        || /TrialProfileLimitReached|Quá giới hạn profile của License dùng thử/iu.test(event.record.message ?? "")
    } : state.gpmCreateProgress;
    return {
      logs: [...state.logs, event.record].slice(-1200),
      currentLogPath: typeof details.logPath === "string" ? details.logPath : state.currentLogPath,
      gpmCreateProgress,
      profiles: enrichProfileFromLog(state, event.record),
      currentAction: event.record.action,
      screenshots: screenshot && !state.screenshots.includes(screenshot)
        ? [...state.screenshots, screenshot]
        : state.screenshots
    };
  }
  if (event.type === "profile") {
    const eventIdentity = recordIdentity(event);
    const matchingLog = [...state.logs].reverse().find((record) => record.profile === event.profile);
    const logIdentity = recordIdentity(matchingLog);
    const provider = eventIdentity.provider ?? logIdentity.provider ?? state.activeBrowserProvider;
    const instanceId = eventIdentity.instanceId ?? logIdentity.instanceId
      ?? (provider === "gpm" ? state.settings.gpm.instanceId : undefined);
    const profileId = eventIdentity.profileId ?? logIdentity.profileId;
    const itemId = eventIdentity.itemId ?? logIdentity.itemId;
    const identity = { provider, instanceId, profileId, itemId };
    const existing = matchingProfileEntry(state.profiles, event.profile, identity);
    const key = profileResultKey(identity, event.profile);
    const nextProfiles = { ...state.profiles };
    if (existing && existing[0] !== key) delete nextProfiles[existing[0]];
    return {
      profiles: {
        ...nextProfiles,
        [key]: {
          name: event.profile,
          provider,
          instanceId,
          profileId,
          itemId,
          status: event.status,
          action: event.action,
          message: event.message,
          screenshotPath: event.screenshotPath
        }
      }
    };
  }
  const data = event.result.data as DryRunResult | undefined;
  const isDryRun = event.result.command === "dry-run" && data && "plan" in data;
  const isDiscovery = event.result.command === "discover" && data;
  return {
    lastResult: event.result,
    jobStatus: event.result.status,
    jobFinishedAt: Date.now(),
    plan: isDryRun ? data.plan : state.plan,
    discovery: isDryRun
      ? data.environment
      : isDiscovery
        ? data as unknown as AppState["discovery"]
        : state.discovery,
    error: event.result.error
  };
}

export const useAppStore = create<AppState>((set, get) => ({
  page: "dashboard",
  browserProvider: DEFAULT_RUNTIME_SETTINGS.browserProvider,
  dryRun: true,
  jobStatus: "idle",
  settings: DEFAULT_RUNTIME_SETTINGS,
  autoArrangeStatus: {
    enabled: DEFAULT_RUNTIME_SETTINGS.autoArrangeEnabled,
    monitorActive: false,
    arranging: false,
    activeAutomaticArranges: 0
  },
  autoArrangeUpdating: false,
  logs: [],
  gpmCreateProgress: emptyGpmCreateProgress(),
  profiles: {},
  runningProfiles: [],
  runningProfilesLoading: false,
  fingerprintLoading: false,
  gpmTesting: false,
  screenshots: [],
  initialized: false,

  setPage: (page) => set({ page }),
  setBrowserProvider: (browserProvider) => {
    const nextSettings = { ...get().settings, browserProvider };
    set({ browserProvider, settings: nextSettings, error: undefined });
    if (!window.gologin) return;
    providerSaveTail = providerSaveTail.catch(() => undefined).then(async () => {
      const desiredProvider = get().browserProvider;
      const settings = await window.gologin.saveSettings({ ...get().settings, browserProvider: desiredProvider });
      if (get().browserProvider === settings.browserProvider) {
        set({ settings, error: undefined });
      }
    }).catch((error) => {
      set({ error: message(error) });
    });
  },
  setDryRun: (dryRun) => set({ dryRun }),
  clearError: () => set({ error: undefined }),
  setBulkConfigPath: (bulkConfigPath) => set({ bulkConfigPath }),

  initialize: async () => {
    if (get().initialized) return;
    if (!window.gologin) {
      set({ initialized: true });
      return;
    }
    try {
      const [settings, fingerprintRegistry, autoArrangeStatus] = await Promise.all([
        window.gologin.getSettings(),
        window.gologin.getFingerprintRegistry(),
        window.gologin.getAutoArrangeStatus()
      ]);
      set({
        settings: {
          ...DEFAULT_RUNTIME_SETTINGS,
          ...settings,
          gpm: {
            ...DEFAULT_RUNTIME_SETTINGS.gpm,
            ...settings.gpm,
            groupId: settings.gpm.groupId.trim().toLowerCase() === "all" ? "" : settings.gpm.groupId
          }
        },
        browserProvider: settings.browserProvider ?? DEFAULT_RUNTIME_SETTINGS.browserProvider,
        fingerprintRegistry,
        autoArrangeStatus,
        initialized: true
      });
    } catch (error) {
      set({ error: message(error), initialized: true });
    }
  },

  bindJobEvents: () => {
    if (!window.gologin) return () => undefined;
    return window.gologin.onJobEvent((event) => {
      set((state) => applyEvent(state, event));
    });
  },

  chooseConfig: async (validate = true) => {
    try {
      const path = await window.gologin.selectConfig();
      if (!path) return;
      if (!validate) {
        set({ bulkConfigPath: path, error: undefined });
        return;
      }
      await get().loadConfig(path);
    } catch (error) {
      set({ error: message(error) });
    }
  },

  loadConfig: async (path) => {
    try {
      const config = await window.gologin.loadConfig(path);
      set({
        configPath: path,
        config,
        error: undefined,
        profiles: Object.fromEntries(config.rows.map((row) => [
          row.name,
          { name: row.name, status: "pending", action: "awaiting-run" }
        ]))
      });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  runJob: async (command, options = {}) => {
    if (get().jobStatus === "running") {
      set({ error: "A job is already running." });
      return undefined;
    }
    const configPath = options.configPath
      ?? (command === "bulk-edit" ? get().bulkConfigPath : get().configPath);
    try {
      set({
        jobStatus: "running",
        currentCommand: command,
        currentAction: "starting",
        jobStartedAt: Date.now(),
        jobFinishedAt: undefined,
        error: undefined,
        logs: command === "discover" || command === "retry-gpm-login" ? get().logs : [],
        gpmCreateProgress: command === "quick-create" ? emptyGpmCreateProgress() : get().gpmCreateProgress,
        screenshots: command === "discover" ? get().screenshots : [],
        profiles: command === "quick-create" || command === "register-chatgpt" ? {} : get().profiles,
        activeBrowserProvider: command === "quick-create"
          ? options.quickCreate?.browserProvider ?? get().browserProvider
          : command === "retry-gpm-login"
            ? "gpm"
            : command === "register-chatgpt"
              ? options.registration?.profileCreation?.browserProvider ?? "gologin"
              : "gologin"
      });
      const result = await window.gologin.runJob({
        command,
        settings: get().settings,
        configPath,
        extension: options.extension,
        quantity: options.quantity,
        quickCreate: options.quickCreate,
        gpmRetry: options.gpmRetry,
        registration: options.registration,
        execute: Boolean(options.execute),
        confirmation: options.confirmation
      });
      set({ lastResult: result, jobStatus: result.status, jobFinishedAt: Date.now(), error: result.error });
      if (command === "quick-create" && get().activeBrowserProvider === "gologin") {
        await get().refreshFingerprintRegistry();
      }
      return result;
    } catch (error) {
      set({ jobStatus: "failed", jobFinishedAt: Date.now(), error: message(error) });
      return undefined;
    }
  },

  stopJob: async () => {
    await window.gologin.stopJob();
  },

  refreshRunningProfiles: async () => {
    if (!window.gologin) return;
    if (runningProfilesRefreshInFlight || get().runningProfilesLoading || get().jobStatus === "running") return;
    runningProfilesRefreshInFlight = true;
    try {
      set({ runningProfilesLoading: true, error: undefined });
      const snapshot = await window.gologin.getRunningProfiles();
      if (snapshot.blocked || snapshot.profiles === null) {
        set({ error: snapshot.message ?? "Running profile refresh is blocked by the current GoLogin dialog.", runningProfilesLoading: false });
        return;
      }
      set({ runningProfiles: snapshot.profiles, runningProfilesUpdatedAt: Date.now(), runningProfilesLoading: false });
    } catch (error) {
      set({ error: message(error), runningProfilesLoading: false });
    } finally {
      runningProfilesRefreshInFlight = false;
    }
  },

  rotateProxy: async (request) => {
    if (!window.gologin) return undefined;
    if (get().jobStatus === "running") {
      set({ error: "A job is already running." });
      return undefined;
    }
    try {
      set({ runningProfilesLoading: true, error: undefined });
      const result = await window.gologin.rotateProxy(request);
      set({
        lastRotateResult: result,
        runningProfilesLoading: false,
        runningProfiles: get().runningProfiles.map((row) => row.profile === result.profile
          ? {
              ...row,
              currentProxy: result.currentProxy,
              lastRotated: new Date().toISOString(),
              status: result.wasRunning && result.restarted ? "running" : row.status,
              source: "cache"
            }
          : row)
      });
      await get().refreshRunningProfiles();
      return result;
    } catch (error) {
      set({ error: message(error), runningProfilesLoading: false });
      return undefined;
    }
  },

  refreshFingerprintRegistry: async () => {
    if (!window.gologin) return;
    try {
      const fingerprintRegistry = await window.gologin.getFingerprintRegistry();
      set({ fingerprintRegistry, error: undefined });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  measureFingerprint: async (request) => {
    if (!window.gologin || get().fingerprintLoading || get().jobStatus === "running") return;
    try {
      set({ fingerprintLoading: true, error: undefined });
      await window.gologin.measureFingerprint(request);
      const fingerprintRegistry = await window.gologin.getFingerprintRegistry();
      set({ fingerprintRegistry, fingerprintLoading: false });
    } catch (error) {
      set({ error: message(error), fingerprintLoading: false });
    }
  },

  testNovProxy: async (settings = {}) => {
    if (!window.gologin) return undefined;
    try {
      const result = await window.gologin.testNovProxy(settings);
      set({ error: undefined });
      return result;
    } catch (error) {
      set({ error: message(error) });
      return undefined;
    }
  },

  testCliproxy: async (settings = {}) => {
    if (!window.gologin) return undefined;
    try {
      const result = await window.gologin.testCliproxy(settings);
      set({ error: undefined });
      return result;
    } catch (error) {
      set({ error: message(error) });
      return undefined;
    }
  },

  testGpm: async (settings = {}) => {
    if (!window.gologin) return undefined;
    const generation = ++gpmConnectionTestGeneration;
    const current = get().settings.gpm;
    const endpoint = { apiVersion: settings.apiVersion ?? current.apiVersion, port: settings.port ?? current.port };
    try {
      set({ gpmConnection: undefined, gpmTesting: true, gpmTestError: undefined, gpmTestEndpoint: endpoint });
      const result = await window.gologin.testGpm(settings);
      if (generation !== gpmConnectionTestGeneration) return undefined;
      set({ gpmConnection: result, gpmTesting: false, gpmTestError: undefined, error: undefined });
      return result;
    } catch (error) {
      if (generation !== gpmConnectionTestGeneration) return undefined;
      const errorMessage = message(error);
      set({ gpmConnection: undefined, gpmTesting: false, gpmTestError: errorMessage, error: errorMessage });
      return undefined;
    }
  },

  previewScreenshot: async (path) => {
    try {
      const screenshotData = await window.gologin.openScreenshot(path, "preview");
      set({ selectedScreenshot: path, screenshotData: screenshotData ?? undefined });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  exportReport: async (format) => {
    const state = get();
    const provider = state.activeBrowserProvider ?? state.browserProvider;
    return window.gologin.exportReport({
      format,
      suggestedName: `${provider}-report-${new Date().toISOString().slice(0, 10)}.${format}`,
      data: {
        provider,
        result: state.lastResult,
        discovery: state.discovery,
        plan: state.plan,
        profiles: Object.values(state.profiles),
        fingerprintRegistry: state.fingerprintRegistry,
        logs: state.logs
      }
    });
  },

  saveSettings: async (settings) => {
    const previous = get().settings;
    const startRevision = arrangeRevision;
    try {
      const saved = await window.gologin.saveSettings(settings);
      const revision = ++arrangeRevision;
      set({ settings: saved, browserProvider: saved.browserProvider, error: undefined });
      try {
        const autoArrangeStatus = await window.gologin.getAutoArrangeStatus();
        if (arrangeRevision === revision) set({ autoArrangeStatus });
      } catch {
        if (arrangeRevision === revision) set({ error: "Settings saved. Automatic arrange status unavailable." });
      }
    } catch (error) {
      const { preference, runtime } = await readSettingsAfterFailure();
      if (get().settings === previous && startRevision === arrangeRevision) {
        ++arrangeRevision;
        set({
          ...(preference.status === "fulfilled" ? {
            settings: preference.value, browserProvider: preference.value.browserProvider
          } : {}),
          ...(runtime.status === "fulfilled" ? { autoArrangeStatus: runtime.value } : {}),
          error: message(error)
        });
      }
      throw error;
    }
  },

  setAutoArrangeEnabled: async (enabled) => {
    if (!window.gologin || get().autoArrangeUpdating) return;
    set({ autoArrangeUpdating: true, error: undefined });
    try {
      const result = await window.gologin.setAutoArrangeEnabled(enabled);
      ++arrangeRevision;
      set({
        settings: result.settings,
        autoArrangeStatus: result.status,
        autoArrangeUpdating: false,
        error: undefined
      });
    } catch (error) {
      // A rejected response can follow a successful disk commit. A batch
      // may defer the runtime change, so never infer preference from status.
      const revision = ++arrangeRevision;
      const { preference, runtime } = await readSettingsAfterFailure();
      if (revision !== arrangeRevision) {
        set({ autoArrangeUpdating: false });
        return;
      }
      set({
        ...(preference.status === "fulfilled" ? {
          settings: { ...get().settings, autoArrangeEnabled: preference.value.autoArrangeEnabled }
        } : {}),
        ...(runtime.status === "fulfilled" ? { autoArrangeStatus: runtime.value } : {}),
        autoArrangeUpdating: false,
        error: message(error)
      });
    }
  }
}));
