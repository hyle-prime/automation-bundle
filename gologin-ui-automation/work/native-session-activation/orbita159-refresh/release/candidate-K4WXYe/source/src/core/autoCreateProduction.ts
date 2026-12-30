import { loggedProxyOperations } from "./loggedProxyOperations.js";
import { classifyEvidence, type AutoCreateEvidence } from "./autoCreateEvidence.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { fetchTrustSourceCandidates } from "./trustSourceProxyService.js";
import { AutoCreateStartUnconfirmedError, AutoCreateSupervisor, recoverCreatedProfileEvidence, createAutoCreateConfirmation,
  type AutoCreateLoginOutcome, type AutoCreateProfileExecutionResult,
  type AutoCreateProfileHandle } from "./autoCreateSupervisor.js";
import { readSingleCreateAttemptForOperation, recordProfileCreationAttempt,
  type ProfileCreationLedgerEntry } from "./profileCreationLedger.js";
import { cleanupAutoCreateProfileCache } from "./autoCreateProfileCleanup.js";
import { browserProcessUsesDirectory, confirmDetachedPidReuse, inspectProfilesEvidence, inspectProfileEvidence, inspectStartupProfile, isBrowserIdentity, processInventoryErrorCode,
  type ProcessEvidence } from "./autoCreateProcessOwnership.js";
import type { AutoCreateDiagnostic } from "../utils/autoCreateDiagnostics.js";
import { rankCliproxy, probeCliproxyEndpoint } from "./manualCliproxyLatency.js";
import { runQuickCreate } from "./quickCreateService.js";
import { loginChatGptForCreatedProfilesBatch, prepareLoginWindowPlacement, placedLoginProfileNames } from "./chatgptLoginBatchService.js";
import { replaceAutoCreateProfileProxy } from "./rotateProxyService.js";
import { resetAccountAssignmentsForStoppedRun, discardClosedProfileAssignment, finalizeAssignmentOnce, migrateAssignmentLedgerV2, readAccountAssignment, recordAccountAssignmentResult,
  type AccountAssignmentEntry } from "./accountAssignmentLedger.js";
import { sessionManager } from "./session.js";
import { discoverUniqueProfileIdentityByName, readVerifiedProfileIdentity, requestProfileStart,
  StopNotDispatchedError, stopOwnedVerifiedProfile } from "../gologin/profileRuntime.js";
import { openExistingProfileSettings } from "../gologin/advancedSettings.js";
import { verifyProxyOnOpenPage } from "../gologin/proxySettings.js";
import { AutomationConfigSchema } from "../config/schema.js";
import { chatGptStartupUrl, generateChatGptLoginNonce } from "./chatgptExtensionBridge.js";
import { createLoginReceiptStore } from "./autoCreateLoginReceiptStore.js";
import { peekPersistentChatGptBridge } from "./chatgptExtensionBridgeRuntime.js";
import { watchAndPlaceProfileWindows } from "./windowArrangerService.js";
import { Logger } from "../utils/logger.js";
import type { RuntimeSettings } from "./types.js";
import type { ChatGptAccountInput, ChatGptLoginBatchResult, ChatGptLoginJobStatus, CreatedProfileSummary } from "./chatgptLoginTypes.js";
import { AUTO_CREATE_PROFILE_ID, type AutoCreatePersistedSlot, type AutoCreateSnapshot,
  type AutoCreateStartRequest } from "./autoCreateTypes.js";
import { automationCoordinator } from "./automationCoordinator.js";
import { drainAutoCreateLogin } from "./autoCreateLoginDrain.js";
import { finalizeAutoCreatePaymentSuccess, hasAutoCreateSuccessAccount, waitForAutoCreateSuccessReceipt, watchAutoCreateSuccessAccount } from "./autoCreatePaymentSuccess.js";
import { createAutoCreateSuccessCleanupStore, type SuccessStopClaim } from "./autoCreateSuccessCleanupStore.js";
import { createAutoCreateControlStore } from "./autoCreateControlStore.js";
import { archiveAutoCreateRun, createAutoCreateRegistrySession } from "./autoCreateRegistry.js";
import type { AutoCreateNoiProductionBridge, NoiCreatedProfile } from './autoCreateNoiProductionBridge.js';
import { waitForNoiLaunch } from './chatgptLoginUiHandoff.js';
import { chooseLoopbackPort } from './profileDebugSession.js';
import { debugProcessIdentity, listLocalBrowserDebugEndpoints, waitForProfileDebugEndpoint } from './profileBrowserCdp.js';
import type { AutoCreateSupervisorDependencies } from './autoCreateSupervisor.js';

export const AUTO_CREATE_GOLOGIN_PROFILE_SETTINGS = Object.freeze({
  os: "Windows 11" as const,
  locale: "thai" as const,
  advanced: {
    timezone: "Asia/Bangkok",
    webrtc: "off" as const,
    geolocation: "block" as const,
    geolocationBasedOnIp: false,
    geolocationLatitude: 13.7563,
    geolocationLongitude: 100.5018,
    geolocationAccuracy: 10
  }
});
export const AUTO_CREATE_LOGIN_START_URL = "https://chatgpt.com/auth/login";
export const AUTO_CREATE_LOGIN_ATTEMPT_TIMEOUT_MS = 3 * 60_000;
// Nine UI mutations remain serialized. The queue budget must cover the worst
// supported burst without consuming the per-task execution budget while a
// request is merely waiting for its turn.
export const AUTO_CREATE_UI_QUEUE_TIMEOUT_MS = 60 * 60_000;
export const AUTO_CREATE_UI_TASK_TIMEOUT_MS = 5 * 60_000;

function autoCreateLoginDeadline<T>(promise: Promise<T>, controller: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error("Auto Create login attempt timed out."), {
        code: "AUTO_CREATE_LOGIN_TIMEOUT"
      });
      controller.abort(error);
      reject(error);
    }, AUTO_CREATE_LOGIN_ATTEMPT_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function autoCreateTimedLoginResult(error: unknown): { login: "proxy_or_page_slow"; message: string; evidence: AutoCreateEvidence } | never {
  if (error && typeof error === "object" && "code" in error && error.code === "AUTO_CREATE_LOGIN_TIMEOUT") {
    return { login: "proxy_or_page_slow", evidence: classifyEvidence("proxy_or_page_slow", "login_deadline"), message: "Auto Create login attempt timed out." };
  }
  throw error;
}

export async function refreshAutoCreateProfileLogin(
  profile: AutoCreateProfileHandle,
  replaceStartUrl: (startupUrl: string) => Promise<void>
): Promise<void> {
  const nonce = generateChatGptLoginNonce();
  const startupUrl = chatGptStartupUrl(nonce, undefined, AUTO_CREATE_LOGIN_START_URL);
  await replaceStartUrl(startupUrl);
  profile.extensionNonce = nonce;
  profile.startupUrl = startupUrl;
}

function endpointParts(endpoint: string): { host: string; port: number } {
  const match = /^([^\s:]+):(\d{1,5})$/.exec(endpoint);
  const port = Number(match?.[2]);
  if (!match?.[1] || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Auto Create proxy endpoint is invalid.");
  }
  return { host: match[1], port };
}

function legacyLoginOutcome(status: unknown, message?: string): AutoCreateLoginOutcome {
  if (status === "login_success") return "success";
  if (status === "already_logged_in") return "already_logged_in";
  if (status === "invalid_credentials") return "invalid_credentials";
  if (status === "invalid_totp") return "invalid_totp";
  if (status === "manual_action_required" && message === "noi_rotation_receipt_unconfirmed") return "noi_rotation_unconfirmed";
  if (status === "offer_missing") return "offer_missing";
  if (status === "manual_action_required" && message === "auto_create_offer_gate_upgrade") return "offer_upgrade";
  if (status === "manual_action_required" && message === "auto_create_offer_gate_unconfirmed") return "offer_unconfirmed";
  if (status === "manual_action_required" && message?.startsWith("auto_create_ctrl_shift_9_")) return "handoff_unconfirmed";
  if (status === "proxy_or_page_slow" || status === "page_timeout") return "proxy_or_page_slow";
  if (status === "failed" || status === "extension_not_reloaded") return "failed";
  return "unknown";
}

export function mapAutoCreateLogin(status: unknown, reason?: unknown): { login: Exclude<AutoCreateLoginOutcome, "pending">; evidence: AutoCreateEvidence } {
  const evidence = classifyEvidence(status, reason);
  const login = evidence.confidence === "conflicting" || evidence.reasonCode === "totp_code_unavailable"
    ? "unknown" : legacyLoginOutcome(status, ["unspecified", "unrecognized"].includes(evidence.reasonCode) ? undefined : typeof reason === "string" ? reason : undefined) as Exclude<AutoCreateLoginOutcome, "pending">;
  return { login, evidence };
}
function loginOutcome(status: unknown, reason?: string): Exclude<AutoCreateLoginOutcome, "pending"> {
  return mapAutoCreateLogin(status, reason).login;
}

function accountLine(account: ChatGptAccountInput): string {
  return `${account.username}\t${account.password}\t${account.totpSecret}`;
}

function profileRoot(): string {
  const base = process.env.APPDATA;
  if (!base) throw new Error("APPDATA is unavailable; Auto Create local cleanup is disabled.");
  return join(base, "GoLogin", "profiles");
}

async function recordTerminalAssignment(profile: AutoCreateProfileHandle, outcome: AutoCreateLoginOutcome): Promise<void> {
  if (!profile.accountCorrelationId) return;
  const result = outcome === "success" || outcome === "already_logged_in" ? "success"
    : outcome === "invalid_credentials" || outcome === "invalid_totp" ? "failed" : "unknown";
  await recordAccountAssignmentResult(profile.accountCorrelationId, result, {
    profile: profile.name,
    ...(profile.accountJobId ? { jobId: profile.accountJobId } : {})
  });
}

type ProcessSubject = Pick<AutoCreatePersistedSlot, "operationId" | "profileId" | "localProfileDirectory" |
  "browserProcessIdentity" | "noiProcessIdentity" | "networkMode" | "ownerGeneration"> & { slot?: number };

class StartupProcessError extends Error {
  constructor(readonly code: string) { super("Profile process unconfirmed."); }
}

export function productionProcessChecks(
  subject: ProcessSubject, signal: AbortSignal, owned: () => boolean,
  diagnostic: (input: AutoCreateDiagnostic) => void,
  probe?: () => Promise<ProcessEvidence>,
  waitForStartupRetry: (signal: AbortSignal) => Promise<void> = async signal => { await delay(1000, undefined, { signal }); }
) {
  const expected = subject.networkMode === "noi" ? subject.noiProcessIdentity : subject.browserProcessIdentity;
  const active = () => !signal.aborted && owned();
  function emit(eventCode: string, reasonCode?: string) {
    diagnostic({ component: "production", eventCode, reasonCode, operationId: subject.operationId,
      generation: subject.ownerGeneration, slot: subject.slot, profileId: subject.profileId });
  }
  async function observe(scan = inspectProfileEvidence): Promise<ProcessEvidence> {
    emit("INVENTORY_STARTED");
    const result = active() ? await (probe ? probe() : scan(subject.profileId,
      profileRoot(), subject.localProfileDirectory, signal, expected)) : undefined;
    if (result?.retryReason) emit("INVENTORY_RETRIED", result.retryReason);
    if (!result || !active()) {
      emit("INVENTORY_UNKNOWN", "CANCELLED");
      return { state: "unknown", reason: "CANCELLED" };
    }
    if (result.state === "running" && (!isBrowserIdentity(result.identity) ||
      (expected !== undefined && expected !== result.identity))) {
      emit("INVENTORY_UNKNOWN", "IDENTITY_CONFLICT");
      return { state: "unknown", reason: "IDENTITY_CONFLICT" };
    }
    if (result.state === "unknown") emit("INVENTORY_UNKNOWN", result.reason);
    else emit(result.state === "running" ? "INVENTORY_RUNNING" : "INVENTORY_ABSENT");
    return result;
  }
  return {
    observe,
    async startup() {
      let result = await observe(inspectStartupProfile);
      // Process command lines can briefly be unavailable while browsers start.
      // Only retry this transient startup condition, with a complete fresh scan
      // each time. Ownership and identity checks still apply on every scan.
      for (let retry = 0; subject.networkMode === "noi" && retry < 4 && active() &&
        result.state === "unknown" && result.reason === "BROWSER_COMMAND_UNAVAILABLE"; retry++) {
        try { await waitForStartupRetry(signal); }
        catch (error) { if (!signal.aborted) throw error; }
        if (!active()) break;
        result = await observe(inspectStartupProfile);
      }
      if (result.state !== "running" || !active()) {
        const code = !active() ? "CANCELLED" : result.state === "unknown" ? result.reason : "PROCESS_ABSENT";
        emit("RECONCILIATION_REQUIRED", code);
        throw new StartupProcessError(code);
      }
      return { localProfileDirectory: result.directory, browserProcessIdentity: result.identity };
    },
    async verifyProcess() {
      if (!isBrowserIdentity(expected) || !subject.localProfileDirectory) {
        emit("RECONCILIATION_REQUIRED", "IDENTITY_MISSING");
        return false;
      }
      const result = await observe();
      return active() && result.state === "running" && result.identity === expected;
    },
    async verifyAbsent() {
      return (await observe()).state === "stopped" && active();
    }
  };
}

export function autoCreateUiPriority(operation: string): "cleanup" | "normal" {
  return operation.startsWith("stop-owned:") || operation.startsWith("delete-cache:") ? "cleanup" : "normal";
}

export async function verifyRotationReadback(input: {
  profileId: string; active: () => boolean; url: () => string;
  open: (options: { readOnly: true }) => Promise<boolean>;
  read: () => Promise<boolean>; verifyProcess: () => Promise<boolean>;
}): Promise<boolean> {
  const current = () => input.active() && new URL(input.url()).hash === "#/update/" + input.profileId;
  if (!AUTO_CREATE_PROFILE_ID.test(input.profileId) || !input.active() ||
      !await input.open({ readOnly: true }) || !current()) return false;
  if (!await input.verifyProcess() || !current() || !await input.read() || !current()) return false;
  return await input.verifyProcess() && current();
}

async function arrangeOwnedProfile(profileName: string, slotIndex: number, signal: AbortSignal,
  processChecks: ReturnType<typeof productionProcessChecks>) {
  if (!profileName || !Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= 9) {
    throw new Error("Auto Create placement requires an exact profile and reserved slot.");
  }
  const names = [profileName];
  const plan = await prepareLoginWindowPlacement(names, 3, { [profileName]: slotIndex });
  signal.throwIfAborted();
  const binding = await processChecks.startup();
  const result = await watchAndPlaceProfileWindows(plan, {
    processIdentities: new Map([[profileName, binding.browserProcessIdentity]]), timeoutMs: 90_000, stableForMs: 750, signal });
  const placed = placedLoginProfileNames(result, names);
  if (placed.size !== names.length) throw new Error("Auto Create could not verify every owned profile window placement.");
  const current = await processChecks.startup();
  if (current.browserProcessIdentity !== binding.browserProcessIdentity) throw new Error("Placement identity changed.");
  return current;
}

/** Only retry the trusted exact-session sweep. It checks process incarnation
 * and current admission on every sweep. Never resend a Stop or a login here. */
export function createClosedNativeDrain(
  bridge: Pick<AutoCreateNoiProductionBridge, "discardClosedProfile" | "confirmSessionReleased"> | undefined,
  options: {wait?: (ms: number) => Promise<void>; budgetMs?: number} = {}
) {
  const pending = new Map<string, Promise<void>>();
  const wait = options.wait ?? ((ms: number) => delay(ms, undefined, {ref:false}));
  const unavailable = () => new Error("Native drain unconfirmed. [AC_NATIVE_RELEASE_PENDING]");
  async function attempt(owner: AutoCreatePersistedSlot, recheck: boolean) {
    const controller = new AbortController();
    const {signal} = controller;
    // The desktop adapter has its own 8 s polling budget. Bound an adapter
    // that ignores cancellation too, including the preliminary read.
    let timer!: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, options.budgetMs ?? 10_000);
    });
    const run = async () => {
      if (recheck && bridge?.confirmSessionReleased) {
        if (await bridge.confirmSessionReleased(structuredClone(owner), signal) === true) return;
        signal.throwIfAborted();
      }
      if (!bridge?.discardClosedProfile) throw unavailable();
      await bridge.discardClosedProfile(structuredClone(owner), signal);
    };
    try { await Promise.race([run(), expired]); }
    finally { clearTimeout(timer); controller.abort(); }
  }
  async function reconcile(owner: AutoCreatePersistedSlot) {
    for (const pause of [0, 1000, 5000, 15000]) {
      if (pause) await wait(pause);
      try { await attempt(owner, pause > 0); return; }
      catch { /* Only fresh trusted drain evidence can settle the next attempt. */ }
    }
    throw unavailable();
  }
  return (row: AutoCreatePersistedSlot): Promise<void> => {
    if (row.networkMode !== "noi") return Promise.resolve();
    const key = JSON.stringify([row.ownerGeneration,row.operationId,row.profileId,row.slot,
      row.noiProcessIdentity,row.browserProcessIdentity]);
    const active = pending.get(key);
    if (active) return active;
    const owner = structuredClone(row);
    const task = Promise.resolve().then(() => reconcile(owner)).finally(() => pending.delete(key));
    pending.set(key,task);
    return task;
  };
}

export async function finishClosedProfileResources(input: {
  cancel(): void;
  forgetLocal(): Promise<void>;
  releaseNative(): Promise<void> | undefined;
  reportNativeError(): Promise<unknown> | void;
}): Promise<void> {
  input.cancel();
  // Native confirmation is independent of the physically closed browser slot.
  void Promise.resolve().then(input.releaseNative).catch(input.reportNativeError).catch(() => undefined);
  await input.forgetLocal();
}

export function createAutoCreateProductionSupervisor(
  settings: RuntimeSettings,
  onSnapshot?: (snapshot: AutoCreateSnapshot) => void,
  noiBridge?: AutoCreateNoiProductionBridge
): AutoCreateSupervisor {
  const logger = new Logger("auto-create", settings.logFolder);
  const registrySession = createAutoCreateRegistrySession();
  const successCleanupStore = createAutoCreateSuccessCleanupStore();
  const controlStore = createAutoCreateControlStore();
  const checks = (subject: ProcessSubject, signal: AbortSignal, owned: () => boolean = () => true) =>
    productionProcessChecks(subject, signal, owned, event => {
      void logger.writeDiagnostic(event).catch(() => undefined);
    });
  const runs = new Set<Promise<unknown>>();
  const profileAttempts = new Map<string, AbortController>();
  function trackRun(run: Promise<unknown>) {
    runs.add(run);
    const done = () => runs.delete(run);
    void run.then(done, done);
  }
  let supervisor!: AutoCreateSupervisor;
  const paymentFinalizations = new Map<string, Promise<void>>();
  const withGoLoginUi = <T>(operation: string, signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>) =>
    automationCoordinator.runExclusive(`auto-create:${operation}`, task, {
      timeoutMs: Math.max(AUTO_CREATE_UI_QUEUE_TIMEOUT_MS, settings.timeoutMs),
      queueDuringDrain: operation.startsWith("noi-create:"),
      priority: autoCreateUiPriority(operation),
      timing: event => logger.writeDiagnostic(event),
      taskTimeoutMs: Math.max(AUTO_CREATE_UI_TASK_TIMEOUT_MS, settings.timeoutMs), signal
    });
  const proxyPool = new AutoCreateProxyPool({
    async fetchCandidates(quantity, signal, options) {
      const source = options?.source ?? "cliproxy";
      const cliproxy = async (count: number) => {
        const ranked = await rankCliproxy({ region: "TH", quantity: count, duration: 10,
          protocol: options?.protocol ?? "socks5", runId: randomUUID().replace(/-/g, "") }, { signal });
        return ranked.ranked.map((entry) => ({ endpoint: entry.proxy, provider: "cliproxy" as const }));
      };
      if (source === "trustsource" || source === "trustsource_fallback") {
        try {
          const trustSource = await fetchTrustSourceCandidates({ apiUrl: options?.trustSourceApiUrl ?? "",
            quantity, protocol: options?.protocol ?? "socks5", signal });
          if (source === "trustsource" || trustSource.length >= quantity) return trustSource;
          const fallback = await cliproxy(quantity - trustSource.length);
          const seen = new Set(trustSource.map((entry) => entry.endpoint));
          return [...trustSource, ...fallback.filter((entry) => !seen.has(entry.endpoint))];
        } catch (error) {
          if (source === "trustsource") throw error;
        }
      }
      return cliproxy(quantity);
    },
    probe: (endpoint, protocol, signal) => probeCliproxyEndpoint(endpoint, protocol, signal)
  });
  const schedulePaymentSuccess = (profile: CreatedProfileSummary, account: ChatGptAccountInput,
    capturedOwner: AutoCreatePersistedSlot) => {
    const profileId = profile.profileId;
    if (!profileId || !AUTO_CREATE_PROFILE_ID.test(profileId) || !profile.name) return;
    const finalizationOwner = capturedOwner;
    if (!finalizationOwner || !supervisor.retainsFinalizationOwner(finalizationOwner)
      || finalizationOwner.profileId !== profileId || finalizationOwner.profileName !== profile.name
      || supervisor.captureFinalizationOwner(profileId, profile.name, account.username)?.accountRuntimeId !== finalizationOwner.accountRuntimeId) return;
    const finalizationKey = `${finalizationOwner.ownerGeneration}:${finalizationOwner.operationId}:${finalizationOwner.loginAttempts}`;
    if (paymentFinalizations.has(finalizationKey)) return;
    let cleanupQueued = false;
    const logSuccessStage = (stage: string, status: "started" | "success" | "warning" = "started", jobId?: string) =>
      logger.write({ action: "auto-create:success-stage", status, profileName: profile.name, profileId, jobId, details: { stage } })
        .catch(() => undefined);
    const task = finalizeAutoCreatePaymentSuccess({
      email: account.username,
      // The extension/native host is the sole writer in production. Poll for
      // its durable receipt before allowing the profile to be cleaned up.
      confirmAccountSaved: () => waitForAutoCreateSuccessReceipt({
        shouldContinue: () => supervisor.retainsFinalizationOwner(finalizationOwner),
        readSaved: () => hasAutoCreateSuccessAccount(account.username),
        onStorageWarning: stage => { void logSuccessStage(stage, "warning", finalizationOwner.operationId); }
      }),
      shouldContinue: () => supervisor.retainsFinalizationOwner(finalizationOwner),
      onStage: (stage) => { void logSuccessStage(stage,
        stage === "success_account_saved" || stage === "success_stop_completed" || stage === "success_cleanup_queued" ? "success"
          : stage === "success_account_save_failed" ? "warning" : "started", finalizationOwner.operationId); },
      stopProfile: async () => {
        const terminalReceiptId = randomUUID();
        while (supervisor.retainsFinalizationOwner(finalizationOwner)) {
          const terminal = controlStore
            ? await supervisor.markWorkflowTerminal(profileId, true, terminalReceiptId, finalizationOwner) : null;
          if (controlStore && !terminal) throw new Error("Payment-success workflow owner is unavailable.");
          const queued = terminal
            ? await supervisor.queueWorkflowCleanup(profileId, terminal.operationId, terminal.workflowLeaseId, finalizationOwner)
            : await supervisor.queueSavedSuccessCleanup(finalizationOwner);
          if (queued) {
            cleanupQueued = true;
            return "cleanup_queued";
          }
          // A login completion or another same-owner write can still be settling.
          // Retry the intent only; the cleanup reducer owns the Stop dispatch.
          await new Promise<void>(resolve => setTimeout(resolve, 2_000));
        }
        throw new Error("Payment-success cleanup owner is unavailable.");
      }
    }).then(async (result) => {
      if (result === "write_failed") return; // Already reported by onStage.
      else if (!cleanupQueued) await logSuccessStage("stop_ui_stopped", "success");
    }).catch(async () => {
      await logSuccessStage("close_unconfirmed", "warning");
    }).finally(() => {
      if (!cleanupQueued) paymentFinalizations.delete(finalizationKey);
    });
    paymentFinalizations.set(finalizationKey, task);
  };
  const paymentReceiptWatchers = new Map<string, ReturnType<typeof watchAutoCreateSuccessAccount>>();
  const scheduleWorkflowStarted = async (profile: CreatedProfileSummary, account: ChatGptAccountInput,
    finalizationOwner: AutoCreatePersistedSlot) => {
    if (!profile.profileId || !AUTO_CREATE_PROFILE_ID.test(profile.profileId)) return;
    if (!supervisor.retainsFinalizationOwner(finalizationOwner)) throw new Error("Workflow attempt owner changed.");
    if (controlStore && !await supervisor.markWorkflowStarted(profile.profileId, profile.name, finalizationOwner)) {
      throw new Error("Auto Create could not persist workflow ownership.");
    }
    const profileId = profile.profileId;
    if (!supervisor.retainsFinalizationOwner(finalizationOwner)) throw new Error("Auto Create receipt watcher owner changed.");
    const watcherKey = `${finalizationOwner.ownerGeneration}:${finalizationOwner.operationId}:${finalizationOwner.loginAttempts}`;
    if (!paymentReceiptWatchers.has(watcherKey)) {
      const watching = watchAutoCreateSuccessAccount({ email: account.username,
        onStorageWarning: stage => {
          void logger.write({ action: "auto-create:success-stage", status: "warning", profileName: profile.name,
            profileId, jobId: finalizationOwner.operationId, details: { stage } }).catch(() => undefined);
        },
        shouldContinue: () => supervisor.retainsFinalizationOwner(finalizationOwner),
        onSuccess: () => {
          void logger.write({ action: "auto-create:success-stage", status: "success", profileName: profile.name,
            profileId, details: { stage: "success_receipt_detected" } }).catch(() => undefined);
          schedulePaymentSuccess(profile, account, finalizationOwner);
        }
      });
      paymentReceiptWatchers.set(watcherKey, watching);
      void watching.then(({ completion }) => completion).catch(() => undefined).finally(() => {
        if (paymentReceiptWatchers.get(watcherKey) === watching) paymentReceiptWatchers.delete(watcherKey);
      });
    }
    // This resolves after the initial read. The watch continues independently.
    await paymentReceiptWatchers.get(watcherKey);
  };

  const workflowCallbacks = (operationId: string) => {
    const attemptOwner = supervisor.captureOperationOwner(operationId);
    let finalizationOwner: AutoCreatePersistedSlot | undefined;
    return {
      onAutoCreateWorkflowStarted: async (profile: CreatedProfileSummary, account: ChatGptAccountInput) => {
        if (!attemptOwner || !profile.profileId) throw new Error("Workflow attempt owner unavailable.");
        const owner = await supervisor.prepareFinalizationOwner(profile.profileId, profile.name, account.username, attemptOwner);
        if (!owner) throw new Error("Workflow attempt owner changed before handoff.");
        await scheduleWorkflowStarted(profile, account, owner);
        if (!supervisor.retainsFinalizationOwner(owner)) throw new Error("Workflow attempt owner changed during handoff.");
        finalizationOwner = owner;
      },
      onAutoCreateSuccessOwnerReview: async (profile: CreatedProfileSummary) => {
        if (!attemptOwner || !profile.profileId) throw new Error("Missing review identity.");
        await supervisor.reviewUnboundSuccess(attemptOwner, profile.profileId, profile.name);
      },
      onAutoCreatePaymentSuccess: (profile: CreatedProfileSummary, account: ChatGptAccountInput) => {
        if (!finalizationOwner || !supervisor.retainsFinalizationOwner(finalizationOwner)) {
          throw new Error("Success notification owner unavailable.");
        }
        schedulePaymentSuccess(profile, account, finalizationOwner);
      }
    };
  };

  const noiAdapters = new Map<string, ReturnType<NonNullable<AutoCreateSupervisorDependencies['experimentalNoiAdapter']>>>();
  const noiAdapter: AutoCreateSupervisorDependencies['experimentalNoiAdapter'] = noiBridge ? (account, owner, authority, autoCreateRunId) => {
    const key = `${owner.generation}:${owner.operationId}:${owner.slot}`;
    const existing = noiAdapters.get(key); if (existing) return existing;
    const session = noiBridge.forOwner(structuredClone(owner));
    const noiOperations = loggedProxyOperations(session, owner, logger);
    let accountText = accountLine(account);
    let dispatched = false;
    let activeAttempt: AbortController | undefined;
    let activeNonce: string | undefined;
    let finish!: (value: {owner:typeof owner;profileId:string;login:Exclude<AutoCreateLoginOutcome,'pending'>;message?:string;evidence?:AutoCreateEvidence}) => void;
    const loginCompletion = new Promise<Parameters<typeof finish>[0]>(resolve => { finish = resolve; });
    const adapter: ReturnType<NonNullable<AutoCreateSupervisorDependencies['experimentalNoiAdapter']>> = {
      ...noiOperations, loginCompletion,
      waitingForWindows() {
        const d = session.getProxyDiagnostic?.();
        return d?.readinessState === "WAIT_WINDOWS" && d.commandIssued === false && d.resultSeen === false;
      },
      cancelLoginAttempt() {
        if (activeNonce) peekPersistentChatGptBridge()?.clearNonce(activeNonce);
        activeAttempt?.abort(new Error("Auto Create Nối attempt canceled before cleanup."));
      },
      diagnostic(event) {
        try {
          void logger.write({ action: "auto-create:noi-proxy", status: event.outcome === "started" ? "started" : "warning",
            jobId: owner.operationId, details: { stage: "pipeline_diagnostic", generation: owner.generation,
              slot: owner.slot, phase: event.phase, outcome: event.outcome, reason: event.reason } }).catch(() => undefined);
        } catch { /* Diagnostics must not affect the pipeline. */ }
      },
      async createDirect(requestedOwner, signal, recordCreated, requestId) {
        if (dispatched || requestedOwner.operationId !== owner.operationId || requestedOwner.generation !== owner.generation || requestedOwner.slot !== owner.slot)
          throw new Error('Nối Create already dispatched or owner changed.');
        signal.throwIfAborted(); dispatched = true;
        const attemptController = new AbortController();
        activeAttempt = attemptController;
        const attemptSignal = AbortSignal.any([signal, attemptController.signal]);
        let profile: NoiCreatedProfile | undefined;
        let launchIdentity: string | undefined;
        let assignment: AccountAssignmentEntry | undefined;
        let launchPhase: "create" | "profile_binding" | "ui_handoff" | "verify_started" = "create";
        let committed!: () => void;
        const profileCommitted = new Promise<void>(resolve => { committed = resolve; });
        let ready!: () => void; const uiReady = new Promise<void>(resolve => { ready = resolve; });
        const requiresProfileCdp = noiBridge?.requiresProfileCdp !== false;
        const knownDebugPorts = requiresProfileCdp
          ? new Set((await listLocalBrowserDebugEndpoints()).map((endpoint) => endpoint.port))
          : new Set<number>();
        const profileDebugPort = requiresProfileCdp ? await chooseLoopbackPort() : undefined;
        const noiCreationSettings = requiresProfileCdp
          ? {
              ...AUTO_CREATE_GOLOGIN_PROFILE_SETTINGS,
              advanced: {
                ...AUTO_CREATE_GOLOGIN_PROFILE_SETTINGS.advanced,
                launchArgs: [
                  "--remote-debugging-address=127.0.0.1",
                  `--remote-debugging-port=${profileDebugPort}`
                ]
              }
            }
          : AUTO_CREATE_GOLOGIN_PROFILE_SETTINGS;
        let fullRun!: ReturnType<typeof runQuickCreate>;
        try { await withGoLoginUi(`noi-create:${owner.operationId}`, attemptSignal, async (uiSignal) => {
          const runSignal = AbortSignal.any([attemptSignal, uiSignal]);
          fullRun = runQuickCreate(1, settings, logger, runSignal, {
            browserProvider:'gologin', proxyMode:'direct', gologinProfile:noiCreationSettings,
            chatGptAutoLogin:{enabled:true,accountsText:accountText,maxParallelLogin:1,
              autoArrangeProfileWindows:true,startupUrlBase:AUTO_CREATE_LOGIN_START_URL}
          }, owner.operationId, {
            loginPlacementRows:3, loginPlacementIndex:owner.slot-1, autoCreateOfferGate:true, autoCreateRunId,
            postLaunchGoLoginUi: task => withGoLoginUi(`noi-startup:${owner.operationId}`, attemptSignal, async sharedSignal => {
              const cancelled = () => attemptController.abort(sharedSignal.reason);
              sharedSignal.addEventListener('abort',cancelled,{once:true});
              try { sharedSignal.throwIfAborted();runSignal.throwIfAborted();return await task(); }
              finally { sharedSignal.removeEventListener('abort',cancelled); }
            }),
            ...workflowCallbacks(owner.operationId),
            onAccountAssignments: assignments => {
              runSignal.throwIfAborted();
              if(assignments.length!==1 || assignments[0]?.jobId!==owner.operationId || !assignments[0].correlationId)
                throw new Error('Nối account assignment owner mismatch.');
              assignment={...assignments[0]};
            },
            trialNoiNetworkVerifier:(p,id)=>session.verifyNetwork(p,id),
            trialNoiProxyRequestId: requestId,
            noiAuthority: (kind, id, pid) => !attemptSignal.aborted && authority(kind, id, pid),
            // Auto Create's creation form is already controlled by the
            // policy above; do not reopen every new profile just to repeat
            // the same settings readback before starting the login flow.
            skipSettingsReadback:true,
            trialNoiBootstrapVerifier:(p,c)=>session.verifyBootstrap(p,c),
            trialNoiBootstrapObserver:(p,n,c)=>session.observeBootstrap(p,n,c),
            onTrialNoiTerminal:async(p,event)=>p.profileId===event.owner.profileId && event.owner.operationId===owner.operationId && event.owner.generation===owner.generation
              ? supervisor.acceptNoiOfferTerminal(event) : false,
            autoCreateConfirmation:{
              async intent(jobId,names){runSignal.throwIfAborted();if(jobId!==owner.operationId || names.length!==1 || !await session.persistCreateIntent(names[0]!,runSignal))throw new Error('Nối Create intent not committed.');runSignal.throwIfAborted();},
              async outcome(jobId){runSignal.throwIfAborted();if(jobId!==owner.operationId)throw new Error('Nối Create outcome owner mismatch.');}
            },
            async onRuntimeProfiles(profiles){
              launchPhase = "profile_binding";
              runSignal.throwIfAborted();
              const p=profiles[0];
              if(profiles.length!==1 || !p?.profileId || !AUTO_CREATE_PROFILE_ID.test(p.profileId) || !p.extensionNonce || !p.bootstrapAttemptId)
                throw new Error('Nối created profile binding unavailable.');
              const candidate={...p,profileId:p.profileId,extensionNonce:p.extensionNonce,bootstrapAttemptId:p.bootstrapAttemptId};
              activeNonce = p.extensionNonce;
              if(!assignment || assignment.jobId!==owner.operationId || assignment.profile!==p.name)
                throw new Error('Nối created profile account binding unavailable.');
              if(!recordCreated)throw new Error('Nối profile checkpoint writer unavailable.');
              await recordCreated({...candidate,accountCorrelationId:assignment.correlationId,accountJobId:assignment.jobId});
              runSignal.throwIfAborted();
              profile=candidate;
              launchPhase = "ui_handoff";
              committed();
            },async onProfileLaunchUiReady(profiles){
              runSignal.throwIfAborted();
              if(profiles.length!==1 || profiles[0]?.profileId!==profile?.profileId)throw new Error('Nối Run/placement unconfirmed.');
              if (!profile) throw new Error('Nối profile binding disappeared before startup verification.');
              if (requiresProfileCdp) {
                const launchProfile = profile;
                const discovered = await waitForProfileDebugEndpoint({
                  host: '127.0.0.1', desktopPort: settings.debugPort, knownPorts: knownDebugPorts,
                  timeoutMs: Math.max(30_000, settings.timeoutMs),
                  profileId: launchProfile.profileId,
                  profilesRoot: profileRoot(),
                  signal: runSignal
                });
                runSignal.throwIfAborted();
                launchIdentity = debugProcessIdentity(discovered);
                if (!launchIdentity || discovered.port !== profileDebugPort || knownDebugPorts.has(discovered.port))
                  throw new Error("Nối startup process identity conflict.");
                profile = { ...profile, cdpPort: discovered.port };
              }
              if (!await session.registerProfile(profile, runSignal)) throw new Error('Nối profile binding not committed.');
              runSignal.throwIfAborted();
              void logger.write({ action: "auto-create:noi-proxy", status: "success", profileId: profile.profileId, profileName: profile.name, jobId: owner.operationId, details: { stage: "launch_ui_ready" } }).catch(() => undefined);
              ready();
            }
          });
          accountText = '';
          trackRun(fullRun);
          void fullRun.then(result=>finish({owner:{...owner},profileId:profile?.profileId??'',
            ...mapAutoCreateLogin(result.chatGptLogin?.results[0]?.status,result.chatGptLogin?.results[0]?.reasonCode ?? result.chatGptLogin?.results[0]?.message)}),
            ()=>finish({owner:{...owner},profileId:profile?.profileId??'',login:'unknown',evidence:classifyEvidence(undefined)}));
          // Leave room inside the five-minute coordinator deadline for cleanup.
          // Placement alone can take 90 s, followed by process verification.
          await waitForNoiLaunch(uiReady, fullRun, runSignal, error => attemptController.abort(error),
            150_000, { committed: profileCommitted, timeoutMs: 140_000 });
        }); } catch (error) {
          const message = error instanceof Error ? error.message : "";
          const reasonCode = message === "Nối startup is unconfirmed." ? "STARTUP_TIMEOUT"
            : message === "Nối startup ended before UI readiness." ? "EARLY_COMPLETION"
              : signal.aborted ? "ABORTED" : "OTHER";
          await logger.write({ action: "auto-create:noi-proxy", status: "warning",
            profileId: profile?.profileId, profileName: profile?.name, jobId: owner.operationId,
            details: { stage: "launch_failed", launchPhase, reasonCode } }).catch(() => undefined);
          throw error;
        } finally { accountText = ''; }
        if (profile) void logger.write({ action: "auto-create:noi-proxy", status: "started", profileId: profile.profileId, profileName: profile.name, jobId: owner.operationId, details: { stage: "create_returned" } }).catch(() => undefined);
        let verificationStep = "check_abort";
        try {
          signal.throwIfAborted();
          launchPhase = "verify_started";
          verificationStep = "profile_binding";
          if (!profile) throw new Error('Nối browser startup not verified.');
          verificationStep = "account_binding";
          if (!assignment || assignment.jobId !== owner.operationId || assignment.profile !== profile.name)
            throw new Error('Nối browser startup not verified.');
          verificationStep = "bridge_binding";
          if (!await session.verifyStarted(profile, signal)) throw new Error('Nối browser startup not verified.');
          verificationStep = "profile_directory";
          const { localProfileDirectory, browserProcessIdentity } = await checks({
            operationId: owner.operationId, slot: owner.slot, ownerGeneration: owner.generation,
            profileId: profile.profileId, networkMode: "noi", noiProcessIdentity: launchIdentity
          }, attemptSignal, () => activeAttempt === attemptController).startup();
          attemptSignal.throwIfAborted();
          void logger.write({ action: "auto-create:noi-proxy", status: "success", profileId: profile.profileId,
            profileName: profile.name, jobId: owner.operationId, details: { stage: "startup_verified" } }).catch(() => undefined);
          return { ...profile, accountCorrelationId: assignment.correlationId, accountJobId: assignment.jobId,
            localProfileDirectory, noiProcessIdentity: browserProcessIdentity };
        } catch (error) {
          void logger.write({ action: "auto-create:noi-proxy", status: "warning", profileId: profile?.profileId,
            profileName: profile?.name, jobId: owner.operationId, details: { stage: "startup_verification_failed",
              step: verificationStep, aborted: signal.aborted,
              ...(verificationStep === "profile_directory" ? { inventoryCode: error instanceof StartupProcessError ? error.code : processInventoryErrorCode(error) } : {}) } }).catch(() => undefined);
          if (verificationStep === "profile_directory" && !signal.aborted) {
            throw Object.assign(new Error("Profile process inventory is unconfirmed."),
              { code: "NOI_PROFILE_INVENTORY_UNCONFIRMED" });
          }
          throw error;
        }
      }
    };
    noiAdapters.set(key, adapter); return adapter;
  } : undefined;

  const drainClosedNative = createClosedNativeDrain(noiBridge);
  const production: ConstructorParameters<typeof AutoCreateSupervisor>[0] = {
    discardClosedProfiles: true,
    cancelClosedProfile(slot) {
      if (!slot.profileId) return;
      const key = `${slot.ownerGeneration}:${slot.operationId}:${slot.slot}`;
      peekPersistentChatGptBridge()?.discardClosedProfile(slot.profileId);
      noiAdapters.get(key)?.cancelLoginAttempt?.();
      noiAdapters.delete(key);
      profileAttempts.get(slot.operationId)?.abort(new Error("Auto Create profile closed."));
      profileAttempts.delete(slot.operationId);
    },
    async discardClosedProfile(slot, signal) {
      signal.throwIfAborted();
      if (!slot.profileId) throw new Error("Closed profile identity unavailable.");
      await finishClosedProfileResources({
        cancel: () => production.cancelClosedProfile?.(slot),
        forgetLocal: async () => {
          await Promise.all([
            createLoginReceiptStore().forgetOwner({generation: slot.ownerGeneration!, operationId: slot.operationId}, slot.profileId!),
            slot.profileName ? discardClosedProfileAssignment({ correlationId: slot.accountCorrelationId,
              profile: slot.profileName, jobId: slot.operationId }) : Promise.resolve()
          ]);
        },
        releaseNative: () => drainClosedNative(slot),
        reportNativeError: () => logger.write({ action: "auto-create:closed-native-release", status: "warning",
          profileId: slot.profileId, jobId: slot.operationId,
          details: { reasonCode: "NATIVE_RELEASE_PENDING", blocksSlot: false } })
      });
      signal.throwIfAborted();
    },
    resetStoppedAssignments: async (intent, signal) => {
      await resetAccountAssignmentsForStoppedRun({ ...intent, signal });
    },
    stopDrainTimeoutMs: 30_000,
    // A completed local run is not proof of process exit or assignment outcome.
    // Stop drains only. Profile effects go through the supervisor's durable claims.
    drainProductionRuns: async () => { await Promise.allSettled([...runs]); },
    commitSuccessCleanupIntent: slot => successCleanupStore.commitIntentWithPhysicalEnrichment(slot),
    closedObservationMode: process.env.AUTO_CREATE_CLOSED_OBSERVATION_MODE === "observe" ? "observe" : "enforce",
    observeOwnedProfilesBatch: async (slots, signal) => {
      const evidence = await inspectProfilesEvidence(slots, profileRoot(), signal);
      return new Map([...evidence].map(([operationId, result]) => [operationId, result.state]));
    },
    ...registrySession,
    async confirmNoiSessionReleased(slot, signal) {
      return await noiBridge?.confirmSessionReleased?.(slot, signal) === true;
    },
    writeDiagnostic: event => logger.writeDiagnostic(event),
    get noiTransportAvailable() { return Boolean(noiAdapter && noiBridge?.available === true); },
    ...(noiAdapter ? {experimentalNoiAdapter:noiAdapter} : {}),
    ...(noiBridge ? {experimentalVerifyNoiOfferTerminal:(...args:Parameters<typeof noiBridge.verifyOfferTerminal>)=>noiBridge.verifyOfferTerminal(...args),
      ...(noiBridge.reconcile ? {experimentalNoiReconcile:(...args:Parameters<NonNullable<typeof noiBridge.reconcile>>)=>noiBridge.reconcile!(...args)} : {})} : {}),
    proxyPool,
    controlStore,
    async prepareSafetyV2() {
      await migrateAssignmentLedgerV2();
      await controlStore.ensureCommitted();
    },
    onSnapshot,
    resolveAccountAssignment: account => readAccountAssignment(account.username),
    canMutateProfiles: () => true,
    maxParallelSlotPipelines: 9,
    freshStartOnStart: true,
    archivePreviousRun: archiveAutoCreateRun,
    async createProfile(input) {
      let assignment: AccountAssignmentEntry | undefined;
      const attemptController = new AbortController();
      profileAttempts.set(input.operationId, attemptController);
      const attemptSignal = AbortSignal.any([input.signal, attemptController.signal]);
      let releaseLoginUi!: () => void;
      const loginUiReady = new Promise<void>((resolve) => { releaseLoginUi = resolve; });
      const gate = createAutoCreateConfirmation<ChatGptLoginBatchResult>(
        input.operationId, attemptSignal,
        (name) => input.transition("CREATING", {
          profileName: name, ...(assignment ? { accountCorrelationId: assignment.correlationId } : {})
        }),
        ({ profile, completion }) => { input.onLateConfirmed(profile, () => makeResult(profile, completion)); }
      );
      await input.transition("CREATING");
      let fullRun!: ReturnType<typeof runQuickCreate>;
      const ready = await withGoLoginUi(`create:${input.operationId}`, attemptSignal, async () => {
        fullRun = runQuickCreate(1, settings, logger, attemptSignal, {
          browserProvider: "gologin",
          proxyMode: "pasted",
          pastedProxyText: `${input.proxyProtocol}://${input.proxyEndpoint}`,
          gologinProfile: AUTO_CREATE_GOLOGIN_PROFILE_SETTINGS,
          chatGptAutoLogin: {
            enabled: true,
            accountsText: accountLine(input.account),
            maxParallelLogin: 1,
            autoArrangeProfileWindows: true,
            startupUrlBase: AUTO_CREATE_LOGIN_START_URL
          }
        }, input.operationId, {
          allowUnauthenticatedPastedProxies: true,
          additionalLoginPlacementProfileNames: input.placementProfileNames,
          loginPlacementRows: 3,
          loginPlacementIndex: input.placementSlotIndex,
          autoCreateOfferGate: true,
          autoCreateRunId: input.autoCreateRunId,
          ...workflowCallbacks(input.operationId),
          // Trial receiver remains fail-closed unless an independently trusted
          // Nối verifier is supplied by the supervisor's integration adapter.
          onTrialNoiTerminal: async (profile, event) => {
            if (!profile.profileId || profile.profileId !== event.owner?.profileId ||
              input.operationId !== event.owner.operationId) return false;
            return supervisor.acceptNoiOfferTerminal(event);
          },
          autoCreateConfirmation: gate.autoCreateConfirmation,
          onRuntimeProfiles: gate.onRuntimeProfiles,
          onAccountAssignments: (assignments) => {
            assignment = assignments[0];
          },
          onLoginStarted: gate.onLoginStarted,
          onLoginUiReady: releaseLoginUi
        });
        trackRun(fullRun);
        void fullRun.then(() => gate.finish(), (error) => gate.finish(error));
        await Promise.race([loginUiReady, fullRun.then(() => undefined)]);
        return gate.runtimeReady;
      });
      function makeResult(runtimeProfile: CreatedProfileSummary & { profileId: string },
        loginCompletion: Promise<ChatGptLoginBatchResult>): AutoCreateProfileExecutionResult {
        const profile: AutoCreateProfileHandle = {
          ...runtimeProfile,
          name: runtimeProfile.name,
          profileId: runtimeProfile.profileId,
          proxyEndpoint: input.proxyEndpoint,
          accountCorrelationId: assignment?.correlationId,
          accountJobId: assignment?.jobId
        };
        const completion = autoCreateLoginDeadline(
          drainAutoCreateLogin(loginCompletion, fullRun), attemptController
        ).then(async (batch) => {
            const binding = await checks({ ...profile, operationId: input.operationId }, attemptSignal).startup();
            attemptSignal.throwIfAborted();
            Object.assign(profile, binding);
            const mapped = mapAutoCreateLogin(batch.results[0]?.status, batch.results[0]?.reasonCode ?? batch.results[0]?.message);
            const outcome = mapped.login;
            if (outcome === "proxy_or_page_slow" || outcome === "failed" || outcome === "unknown") {
              void logger.write({ action: "auto-create:login-stage", status: "warning", profileName: profile.name,
                profileId: profile.profileId, jobId: input.operationId, details: {
                  stage: outcome === "proxy_or_page_slow" ? "login_timeout_or_page_slow" : "login_failed_unconfirmed"
                } }).catch(() => undefined);
            }
            return { login: outcome, evidence: mapped.evidence,
              message: batch.results[0]?.message };
          }).catch((error) => {
            const result = autoCreateTimedLoginResult(error);
            void logger.write({ action: "auto-create:login-stage", status: "warning", profileName: profile.name,
              profileId: profile.profileId, jobId: input.operationId, details: { stage: "login_timeout_or_page_slow" } })
              .catch(() => undefined);
            return result;
          });
        void completion.catch(() => undefined);
        return { profile, login: "pending", completion, accountCorrelationId: assignment?.correlationId };
      }
      input.signal.throwIfAborted();
      await input.transition("STARTING", { profileName: ready.profile.name, profileId: ready.profile.profileId });
      try {
        const binding = await checks({ operationId: input.operationId, profileId: ready.profile.profileId }, attemptSignal).startup();
        attemptSignal.throwIfAborted();
        await input.transition("STARTING", binding);
        return makeResult({ ...ready.profile, ...binding }, ready.completion);
      } catch (error) {
        attemptController.abort();
        throw new AutoCreateStartUnconfirmedError({ name: ready.profile.name, profileId: ready.profile.profileId }, error);
      }
    },
    async retryProfile(input) {
      if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create retry lost its workflow fence.");
      const proxy = endpointParts(input.proxyEndpoint);
      const attemptController = new AbortController();
      profileAttempts.set(input.operationId, attemptController);
      const attemptSignal = AbortSignal.any([input.signal, attemptController.signal]);
      let releaseLoginUi!: () => void;
      const loginUiReady = new Promise<void>((resolve) => { releaseLoginUi = resolve; });
      await logger.write({ action: "auto-create:proxy-retry", status: "started" }).catch(() => undefined);
      await input.transition("STOPPING_FOR_PROXY");
      let batchPromise!: Promise<ChatGptLoginBatchResult>;
      await withGoLoginUi(`retry:${input.operationId}`, attemptSignal, async (uiSignal) => {
        if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create retry lost its workflow fence.");
        const active = () => !uiSignal.aborted && !attemptSignal.aborted && input.shouldMutate?.() === true;
        const rotation = checks({ ...input.profile, operationId: input.operationId }, attemptSignal, active);
        await refreshAutoCreateProfileLogin(input.profile, async (startupUrl) => {
          await replaceAutoCreateProfileProxy(settings, {
            profileName: input.profile.name,
            profileId: input.profile.profileId,
            operationId: input.operationId,
            country: "TH",
            protocol: input.proxyProtocol,
            proxy: { ...proxy, username: "", password: "" },
            startupUrl,
            shouldMutate: active, verifyProcess: rotation.verifyProcess, verifyAbsent: rotation.verifyAbsent
          }, logger, attemptSignal);
        });
        if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create retry lost its workflow fence.");
        if (!await rotation.verifyAbsent()) throw new Error("Previous process absence unconfirmed.");
        await input.transition("STARTING", { proxyMasked: input.proxyEndpoint, browserProcessIdentity: undefined });
        if (!active()) throw new Error("Auto Create retry owner changed.");
        input.profile.browserProcessIdentity = undefined;
        input.profile.proxyEndpoint = input.proxyEndpoint;
        batchPromise = loginChatGptForCreatedProfilesBatch({
          createdProfiles: [input.profile],
          accounts: [input.account],
          maxParallel: 1,
          autoArrangeProfileWindows: true,
          placementProfileNames: [input.profile.name],
          fixedPlacementRows: 3,
          fixedPlacementIndices: { [input.profile.name]: input.placementSlotIndex },
          autoCreateOfferGate: true,
          ...workflowCallbacks(input.operationId),
          onLoginUiReady: releaseLoginUi,
          settings,
          goLoginPage: (await sessionManager.get(settings, attemptSignal)).page,
          logger,
          signal: attemptSignal
        });
        await Promise.race([loginUiReady, batchPromise.then(() => undefined)]);
        const binding = await checks({ ...input.profile, operationId: input.operationId }, attemptSignal, active).startup();
        if (!active()) throw new Error("Auto Create retry owner changed.");
        await input.transition("STARTING", binding);
        Object.assign(input.profile, binding);
      });
      const completion = autoCreateLoginDeadline(batchPromise, attemptController).then(async (batch) => {
        const mapped = mapAutoCreateLogin(batch.results[0]?.status, batch.results[0]?.reasonCode ?? batch.results[0]?.message);
        const outcome = mapped.login;
        if (outcome === "proxy_or_page_slow" || outcome === "failed" || outcome === "unknown") {
          void logger.write({ action: "auto-create:login-stage", status: "warning", profileName: input.profile.name,
            profileId: input.profile.profileId, jobId: input.operationId, details: {
              stage: outcome === "proxy_or_page_slow" ? "login_timeout_or_page_slow" : "login_failed_unconfirmed"
            } }).catch(() => undefined);
        }
        if (outcome !== "proxy_or_page_slow" && outcome !== "unknown") {
          await recordTerminalAssignment(input.profile, outcome);
        }
        return { login: outcome, evidence: mapped.evidence, message: batch.results[0]?.message };
      }).catch((error) => {
        const result = autoCreateTimedLoginResult(error);
        void logger.write({ action: "auto-create:login-stage", status: "warning", profileName: input.profile.name,
          profileId: input.profile.profileId, jobId: input.operationId, details: { stage: "login_timeout_or_page_slow" } })
          .catch(() => undefined);
        return result;
      });
      void completion.catch(() => undefined);
      return { profile: input.profile, login: "pending", completion,
        accountCorrelationId: input.profile.accountCorrelationId };
    },
    async recoverCreatedProfile(slot, signal, shouldReopen) {
      signal.throwIfAborted();
      let entry = await readSingleCreateAttemptForOperation(slot.operationId);
      if (entry && entry.jobId === slot.operationId && entry.submissionPerformed && entry.attemptId
        && entry.profileName && !entry.confirmedProfileId
        && ["pending", "unknown"].includes(entry.confirmationStatus)
        && (slot.profileName === undefined || slot.profileName === entry.profileName)) {
        const discovered = await withGoLoginUi(`discover:${slot.operationId}`, signal, async (signal) => {
          const page = (await sessionManager.get(settings, signal)).page;
          return discoverUniqueProfileIdentityByName(page, entry!.profileName, 5_000);
        }).catch(() => undefined);
        if (discovered?.status === "running" && AUTO_CREATE_PROFILE_ID.test(discovered.profileId)
          && discovered.profileName === entry.profileName) {
          const recovered: ProfileCreationLedgerEntry = {
            ...entry,
            confirmationStatus: "confirmed",
            confirmedProfileId: discovered.profileId,
            errorCode: undefined,
            updatedAt: new Date().toISOString()
          };
          if (signal.aborted || (shouldReopen && !shouldReopen()) ||
            (slot.profileId && slot.profileId !== discovered.profileId)) return { status: "unknown" as const };
          await recordProfileCreationAttempt(recovered);
          const observation = await checks({ ...slot, profileId: discovered.profileId }, signal, shouldReopen).observe();
          if (signal.aborted || (shouldReopen && !shouldReopen()) || observation.state !== "running") return { status: "unknown" as const };
          return {
            status: "confirmed" as const,
            name: recovered.profileName,
            profileId: discovered.profileId,
            localProfileDirectory: observation.directory, browserProcessIdentity: observation.identity,
            requiresLoginRetry: true
          };
        }
      }
      const decision = await recoverCreatedProfileEvidence(slot, entry, (name, id) =>
        withGoLoginUi(`confirm:${slot.operationId}`, signal, async (signal) => {
          signal.throwIfAborted();
          const page = (await sessionManager.get(settings, signal)).page;
          // A missing Run receipt cannot authorize another launch after restart.
          if (shouldReopen && !shouldReopen()) throw new Error("Auto Create confirmation owner changed.");
          return readVerifiedProfileIdentity(page, name, id, 5_000, true);
        })).catch(() => ({ status: "unknown" as const }));
      if (decision.status !== "confirmed") return decision;
      const evidence = await checks({ ...slot, profileId: decision.profileId }, signal, shouldReopen).observe();
      return evidence.state === "running" && !signal.aborted && (!shouldReopen || shouldReopen())
        ? { ...decision, localProfileDirectory: evidence.directory, browserProcessIdentity: evidence.identity }
        : { status: "unknown" as const };
    },
    inspectDetachedProfiles: (slots, signal) => inspectProfilesEvidence(slots, profileRoot(), signal),
    confirmDetachedPidReuse: (slot, signal) => confirmDetachedPidReuse(slot, profileRoot(), signal),
    async inspectPhysicalProfile(slot, signal, report) {
      const evidence = await checks(slot, signal).observe();
      if (evidence.state === "unknown") report?.(evidence.reason);
      return evidence.state;
    },
    async recoverNoiCleanupProcess(slot, signal, shouldMutate) {
      if (slot.networkMode !== "noi" || slot.state !== "CLEANUP_PENDING" || !slot.closeIntentId
        || !slot.profileId || !slot.profileName || slot.noiCloseDispatch || slot.closeReceiptId
        || !shouldMutate()) return;
      try {
        const proof = await checks(slot, signal, shouldMutate).startup();
        return !signal.aborted && shouldMutate()
          ? { localProfileDirectory: proof.localProfileDirectory, noiProcessIdentity: proof.browserProcessIdentity }
          : undefined;
      } catch { return undefined; }
    },
    async inspectProfile(slot, signal) {
      if (!slot.profileName || !slot.profileId || signal.aborted) return "unknown";
      let row;
      try {
        row = await withGoLoginUi(`inspect:${slot.profileId}`, signal, async () =>
          readVerifiedProfileIdentity((await sessionManager.get(settings, signal)).page,
            slot.profileName!, slot.profileId!, 5_000));
      } catch {
        return "unknown";
      }
      if (row.profileId !== slot.profileId || row.profileName !== slot.profileName || row.status === "unknown") return "unknown";
      const physical = await checks(slot, signal).observe();
      return !signal.aborted && physical.state === row.status ? row.status : "unknown";
    },
    async healthCheck(slot, signal) {
      if (!slot.proxyMasked) return null;
      return proxyPool.check(slot.proxyMasked, signal);
    },
    async rotateRunningProfile(input) {
      if (!input.slot.profileName || !input.slot.profileId) throw new Error("Auto Create rotation identity is incomplete.");
      const proxy = endpointParts(input.proxyEndpoint);
      return withGoLoginUi(`health-rotate:${input.slot.profileId}`, input.signal, async (uiSignal) => {
        if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create rotation lost its workflow fence.");
        const active = () => !uiSignal.aborted && input.shouldMutate?.() === true;
        const rotation = checks(input.slot, uiSignal, active);
        await replaceAutoCreateProfileProxy(settings, {
        shouldMutate: active, verifyProcess: rotation.verifyProcess, verifyAbsent: rotation.verifyAbsent,
        profileName: input.slot.profileName!,
        profileId: input.slot.profileId!,
        operationId: input.slot.operationId,
        country: "TH",
        protocol: input.proxyProtocol,
        proxy: { ...proxy, username: "", password: "" }
        }, logger, uiSignal);
        if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create rotation lost its workflow fence.");
        const page = (await sessionManager.get(settings, uiSignal)).page;
        if (!await rotation.verifyAbsent()) throw new Error("Previous process absence unconfirmed.");
        const dispatch = await requestProfileStart(page, input.slot.profileName!, 0, {
          expectedProfileId: input.slot.profileId,
          signal: uiSignal, shouldStart: active
        });
        if (dispatch.status !== "requested") throw new Error("Auto Create could not restart the rotated profile.");
        return arrangeOwnedProfile(input.slot.profileName!, input.slot.slot - 1, uiSignal,
          checks({ ...input.slot, browserProcessIdentity: undefined }, uiSignal, active));
      });
    },
    async recoverInterruptedProfile(slot, placementProfileNames, signal, shouldMutate) {
      if (!slot.profileName || !slot.profileId) throw new Error("Auto Create recovery identity is incomplete.");
      return withGoLoginUi(`rotation-recovery:${slot.profileId}`, signal, async (signal) => {
        if (shouldMutate && !shouldMutate()) throw new Error("Auto Create recovery lost its workflow fence.");
        const page = (await sessionManager.get(settings, signal)).page;
        const active = () => !signal.aborted && shouldMutate?.() === true;
        const rotation = checks(slot, signal, active);
        const current = await readVerifiedProfileIdentity(page, slot.profileName!, slot.profileId!, 5_000);
        // An interrupted rotation may have dispatched Stop, Save or Run. No replay.
        if (current.status !== "running" || !await rotation.verifyProcess() || !active())
          throw new Error("Rotation recovery requires the original running process.");
        if (slot.pendingProxyMasked) {
          const proxy = endpointParts(slot.pendingProxyMasked);
          const expected = AutomationConfigSchema.parse({ profiles: [{ name: slot.profileName!, proxy: {
            type: slot.pendingProxyProtocol ?? "socks5", host: proxy.host, port: proxy.port
          } }] }).profiles[0]!;
          if (!await verifyRotationReadback({
            profileId: slot.profileId!, active, url: () => page.url(), verifyProcess: rotation.verifyProcess,
            open: options => openExistingProfileSettings(page, expected, options),
            read: async () => await verifyProxyOnOpenPage(page, expected, logger, "auto-create:proxy:recovery-readback") === "success"
          }))
            throw new Error("Rotation recovery lacks settings readback.");
        }
        const binding = await rotation.startup();
        if (!active() || (slot.pendingProxyMasked && new URL(page.url()).hash !== "#/update/" + slot.profileId))
          throw new Error("Rotation owner changed during reconciliation.");
        return { endpoint: slot.pendingProxyMasked ?? slot.proxyMasked, ...binding };
      });
    },
    stopOwnedProfile: createProductionStopAdapter({
      logger, checks, withGoLoginUi, successCleanupStore, timeoutMs: settings.timeoutMs,
      getPage: async signal => (await sessionManager.get(settings, signal)).page
    }),
    async deleteProfileCache(slot, signal, shouldMutate) {
      if (!slot.profileName || !slot.profileId) throw new Error("Auto Create cleanup identity is incomplete.");
      let dispatched = false;
      try { await withGoLoginUi(`delete-cache:${slot.profileId}`, signal, async (signal) => {
        if (shouldMutate && !shouldMutate()) throw new Error("Auto Create cleanup lost its workflow fence.");
        const expectedDirectory = join(profileRoot(), slot.profileId!);
        if (!slot.localProfileDirectory
          || slot.localProfileDirectory.toLocaleLowerCase() !== expectedDirectory.toLocaleLowerCase()) {
          throw new Error("Auto Create cleanup lacks verified running-process path ownership.");
        }
        const page = (await sessionManager.get(settings, signal)).page;
        const runtime = await readVerifiedProfileIdentity(page, slot.profileName!, slot.profileId!, 5_000);
        if (runtime.status !== "stopped") throw new Error("Auto Create cache deletion requires verified stopped state.");
        signal.throwIfAborted();
        if (shouldMutate && !shouldMutate()) throw new Error("Auto Create cleanup lost its workflow fence.");
        if (!await checks(slot, signal, shouldMutate).verifyAbsent() || !shouldMutate?.())
          throw new Error("Auto Create cleanup lacks current process absence.");
        dispatched = true;
        await cleanupAutoCreateProfileCache({ profileId: slot.profileId!, profilesRoot: profileRoot(),
          observedProfileDirectory: slot.localProfileDirectory!, operationId: slot.operationId,
          owned: true, runtimeState: runtime.status }, {
            processUsesDirectory: browserProcessUsesDirectory,
            signal
          });
      }); } catch (error) {
        if (dispatched) throw error;
        throw Object.assign(new Error("Auto Create cache deletion was not dispatched.", { cause: error }),
          { code: "AUTO_CREATE_CACHE_NOT_DISPATCHED" });
      }
    },
    async finalizeAccount(profile, outcome, context) {
      if (controlStore) {
        if (!profile.accountCorrelationId || !profile.accountJobId || !context
          || context.operationId !== profile.accountJobId) {
          throw new Error("Auto Create safety finalization lacks an exact operation binding.");
        }
        const receipt = await finalizeAssignmentOnce({ correlationId: profile.accountCorrelationId,
          profile: profile.name, jobId: profile.accountJobId, effectId: context.effectId,
          result: outcome === "success" ? "success" : "failed" });
        return { receiptId: receipt.receiptId };
      }
      if (!profile.accountCorrelationId) return;
      await recordAccountAssignmentResult(profile.accountCorrelationId, outcome === "success" ? "success" : "failed", {
        profile: profile.name,
        ...(profile.accountJobId ? { jobId: profile.accountJobId } : {})
      });
    },
    async finalizeUnconfirmedAccount(slot, context) {
      if (!slot.accountCorrelationId || context.operationId !== slot.operationId) return;
      if (controlStore && slot.profileName) {
        const receipt = await finalizeAssignmentOnce({ correlationId: slot.accountCorrelationId,
          profile: slot.profileName, jobId: slot.operationId, effectId: context.effectId,
          result: "unknown" });
        return { receiptId: receipt.receiptId };
      }
      await recordAccountAssignmentResult(slot.accountCorrelationId, "unknown", {
        ...(slot.profileName ? { profile: slot.profileName } : {}),
        jobId: slot.operationId
      });
    }
  };
  supervisor = new AutoCreateSupervisor(production);
  return supervisor;
}

export function createProductionStopAdapter({
  logger, checks, getPage, withGoLoginUi, successCleanupStore, timeoutMs
}: {
  logger: Pick<Logger, "write">;
  checks: (owner: AutoCreatePersistedSlot, signal: AbortSignal, active: () => boolean) =>
    Pick<ReturnType<typeof productionProcessChecks>, "verifyProcess" | "verifyAbsent">;
  getPage: (signal: AbortSignal) => Promise<import("playwright").Page>;
  withGoLoginUi: (operation: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  successCleanupStore: ReturnType<typeof createAutoCreateSuccessCleanupStore>;
  timeoutMs: number;
}): AutoCreateSupervisorDependencies["stopOwnedProfile"] {
  return async (slot, signal, shouldMutate) => {
    if (!slot.profileName || !slot.profileId) throw new Error("Auto Create cleanup identity is incomplete.");
    const knownCloseReasons = ["external_unknown", "slot_expired", "terminal_success", "terminal_failure",
      "terminal_exhausted", "terminal_invalid", "noi_proxy_request_failed", "noi_proxy_not_confirmed"];
    const knownCloseInitiators = ["workflow_lease_recovery", "slot_deadline", "process_inventory",
      "workflow_terminal", "noi_offer_terminal", "completion_reducer", "noi_pipeline"];
    const logStopStage = (stage: string, status: "started" | "success" | "warning" = "started") =>
      logger.write({ action: "auto-create:profile-stop", status, profileName: slot.profileName,
        profileId: slot.profileId, jobId: slot.operationId, details: { stage,
          closeReason: slot.closeReason && knownCloseReasons.includes(slot.closeReason) ? slot.closeReason : "other_or_missing",
          closeInitiator: slot.closeInitiator && knownCloseInitiators.includes(slot.closeInitiator) ? slot.closeInitiator : "other_or_missing" } }).catch(() => undefined);
    let notDispatched = true;
    await logStopStage("stop_waiting_for_ui");
    try { await withGoLoginUi(`stop-owned:${slot.profileId}`, signal, async (signal) => {
      const active = () => !signal.aborted && shouldMutate?.() === true;
      const processChecks = checks(slot, signal, active);
      if (!active()) throw new Error("Auto Create stop lost its workflow fence.");
      const page = await getPage(signal);
      let runtime = await readVerifiedProfileIdentity(page, slot.profileName!, slot.profileId!, 5_000);
      if (runtime.status === "running") {
        if (shouldMutate && !shouldMutate()) throw new Error("Auto Create stop lost its workflow fence.");
        let claim: SuccessStopClaim | undefined;
        if (slot.closeReason === "terminal_success") {
          if (!await processChecks.verifyProcess() || !active()) throw new Error("Success Stop process is unconfirmed.");
          // A failed/unknown journal claim is conservative: the next pass may
          // inspect absence, but must never replay a possibly dispatched Stop.
          notDispatched = false;
          claim = await successCleanupStore.claimStop(slot);
          if (!claim || !active()) {
            throw new Error("Success Stop claim is unavailable or already used.");
          }
        }
        await logStopStage("stop_requesting");
        notDispatched = false;
        const stopped = await stopOwnedVerifiedProfile(page, {
          identity: runtime, operationToken: slot.operationId, startedByOperation: true
        }, slot.operationId, timeoutMs, active, processChecks.verifyProcess).catch(async error => {
          // Only this helper can prove that its renderer request was never
          // sent or explicitly refused. Keep the UI lock through the rollback.
          if (error instanceof StopNotDispatchedError && active()) {
            if (claim) await claim.releaseUndispatched(active);
            notDispatched = true;
          }
          throw error;
        });
        if (stopped !== "stopped") throw new Error("Auto Create could not verify profile stop before cleanup.");
        runtime = await readVerifiedProfileIdentity(page, slot.profileName!, slot.profileId!, 5_000);
      }
      if (runtime.status !== "stopped") throw new Error("Auto Create could not verify stopped state.");
      await logStopStage("stop_ui_stopped", "success");
      if (!await processChecks.verifyAbsent()) throw new Error("Auto Create could not verify physical process absence after Stop.");
      if (!active()) throw new Error("Auto Create Stop changed owner before receipt.");
    }); } catch (error) {
      await logStopStage(notDispatched ? "stop_not_dispatched" : "close_unconfirmed", "warning");
      if (notDispatched) throw new StopNotDispatchedError(error);
      // No code supplied by a journal, coordinator or post-click check can
      // turn an uncertain dispatch into permission to retry.
      if (error instanceof Error && "code" in error && error.code === "AUTO_CREATE_STOP_NOT_DISPATCHED") {
        throw new Error("Auto Create Stop is unconfirmed.", { cause: error });
      }
      throw error;
    }
    await logStopStage("stop_process_absent", "success");
  };
}
