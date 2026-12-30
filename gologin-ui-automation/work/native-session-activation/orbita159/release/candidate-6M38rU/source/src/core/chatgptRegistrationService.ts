import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Page } from "playwright";
import {
  requestProfileStart,
  type ProfileStartDispatch,
  type OwnedProfileStart,
  type VerifiedProfileIdentity
} from "../gologin/profileRuntime.js";
import { createProfileSearchMemo, type ProfileSearchMemo } from "../gologin/selectors.js";
import { atomicUpdateJson } from "../utils/atomicFile.js";
import type { Logger } from "../utils/logger.js";
import { abortableDelay } from "../utils/retry.js";
import {
  ChatGptExtensionBridge,
  chatGptStartupUrl,
  EXPECTED_CHATGPT_HELPER_VERSION,
  generateChatGptLoginNonce,
  maskNonce,
  type ChatGptExtensionEvent
} from "./chatgptExtensionBridge.js";
import {
  acquirePersistentChatGptBridge,
  supportsPersistentChatGptBridgeRuntime
} from "./chatgptExtensionBridgeRuntime.js";
import { syncChatGptExtensionToGoLoginUserExtensions } from "./chatgptExtensionSyncService.js";
import { dismissGoLoginSavePasswordPrompt } from "./goLoginBrowserChromeUi.js";
import {
  cancelRegistrationEmailOrderIfUnused,
  createBatchRegistrationEmailOrderFactory,
  createRegistrationEmailOrder,
  listRegistrationEmailServices,
  waitForRegistrationEmailOtp,
  type RegistrationEmailLease,
  type RegistrationEmailOrderFactory
} from "./registrationEmailProviderService.js";
import {
  shouldRetryProfileStartDispatch
} from "./chatgptLoginBatchService.js";
import { runQuickCreate, type QuickCreateExecutionPolicy } from "./quickCreateService.js";
import { createGpmRegistrationProfiles, gpmRegistrationInputTransport } from "./gpmRegistrationProfiles.js";
import type { GpmProvider } from "./browserProviders/gpmProvider.js";
import type { ProfileRef } from "./browserProviders/types.js";
import { GpmApiError } from "../gpm/apiClient.js";
import { sessionManager } from "./session.js";
import type {
  ChatGptRegistrationBatchItemResult,
  ChatGptRegistrationBatchJobResult,
  ChatGptRegistrationHistoryEntry,
  ChatGptRegistrationInput,
  ChatGptRegistrationJobResult,
  ChatGptRegistrationProfileCreationInput,
  ChatGptRegistrationResult,
  ChatGptRegistrationState
} from "./chatgptRegistrationTypes.js";
import { CHATGPT_REGISTRATION_JOB_TIMEOUT_MS, isRegistrationEmailServiceAvailable, REGISTRATION_EMAIL_PROVIDERS, resolveRegistrationEmailProvider } from "./chatgptRegistrationTypes.js";
import { runWorkerPool } from "./workerPool.js";
import type { QuickCreateOptions, RuntimeSettings } from "./types.js";
import { resolveGpmCreationSettings } from "./gpmCreationPolicy.js";
import { appendChatGptRegistrationAccount } from "./chatgptRegistrationAccountStore.js";
import {
  calculateWindowProfilePlacementPlan,
  scanWindowProfiles,
  watchAndPlaceProfileWindows,
  type WindowProfilePlacementPlan,
  type WindowProfilePlacementResult
} from "./windowArrangerService.js";

export const REGISTRATION_PROFILE_CREATION_EXECUTION_POLICY = {
  profileCreation: {
    deferConfirmationUntilBatchEnd: true,
    skipRowConfirmation: false,
    reconciliationTimeoutMs: 3_000,
    freshNamesPrevalidatedAtBatchStart: true
  },
  registerFingerprintProfiles: false
} satisfies QuickCreateExecutionPolicy;

const REGISTRATION_START_URL = "https://chatgpt.com/";
const RESULT_PATH = resolve("artifacts", "registration-results.json");
const REGISTRATION_AUTO_ARRANGE_RETRY_DELAY_MS = 250;
const REGISTRATION_PROFILE_START_RECONCILIATION_WINDOW_MS = 20_000;
const REGISTRATION_MFA_SAVE_PASSWORD_PROMPT_TIMEOUT_MS = 4_000;

interface RegistrationResultStore {
  version: 1;
  runs: Record<string, ChatGptRegistrationResult>;
}

type AsyncMutex = <T>(task: () => Promise<T>) => Promise<T>;

function createAsyncMutex(): AsyncMutex {
  let tail = Promise.resolve();
  return async (task) => {
    const previous = tail.catch(() => undefined);
    let release!: () => void;
    tail = previous.then(() => new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    }));
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

function createAsyncSemaphore(limit: number): (signal?: AbortSignal) => Promise<() => void> {
  let active = 0;
  const queued: Array<() => void> = [];
  const releasePermit = () => {
    const next = queued.shift();
    if (next) next();
    else active -= 1;
  };
  return async (signal) => {
    signal?.throwIfAborted();
    if (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        let grant!: () => void;
        const onAbort = () => {
          signal?.removeEventListener("abort", onAbort);
          const index = queued.indexOf(grant);
          if (index >= 0) queued.splice(index, 1);
          reject(signal?.reason ?? new Error("Registration launch was stopped."));
        };
        grant = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        queued.push(grant);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    } else active += 1;
    if (signal?.aborted) {
      releasePermit();
      signal.throwIfAborted();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releasePermit();
    };
  };
}

export function registrationBatchWindowColumns(quantity: number): number {
  return quantity <= 9 ? 3 : 4;
}

export function registrationWindowKeyword(profileNames: string[]): string {
  if (!profileNames.length) return "profile";
  const prefix = profileNames[0]!.match(/^([A-Za-z]+-)\d+$/)?.[1]
    ?? profileNames[0]!.match(/^(profile-)\d+$/i)?.[1]
    ?? "";
  if (prefix && profileNames.every((name) => name.startsWith(prefix))) return prefix;
  return profileNames.length === 1 ? profileNames[0]! : "profile";
}

function normalizedRegistrationQuantity(input: ChatGptRegistrationInput): number {
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 60) {
    throw new Error("Registration quantity must be an integer from 1 to 60.");
  }
  return quantity;
}

function normalizedRegistrationParallel(input: ChatGptRegistrationInput, quantity: number): number {
  const parallel = input.maxParallelRegistrations ?? quantity;
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > quantity) {
    throw new Error(`Registration parallel workers must be an integer from 1 to ${quantity}.`);
  }
  return parallel;
}

function isRegistrationResultStore(value: unknown): value is RegistrationResultStore {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { version?: unknown; runs?: unknown };
  if (candidate.version !== 1 || !candidate.runs || typeof candidate.runs !== "object" || Array.isArray(candidate.runs)) {
    return false;
  }
  return Object.entries(candidate.runs).every(([runId, result]) => Boolean(
    runId
    && result
    && typeof result === "object"
    && !Array.isArray(result)
    && (result as { run_id?: unknown }).run_id === runId
  ));
}

async function persistRegistrationResult(result: ChatGptRegistrationResult): Promise<void> {
  await atomicUpdateJson<RegistrationResultStore>(
    RESULT_PATH,
    result.run_id,
    isRegistrationResultStore,
    () => ({ version: 1, runs: {} }),
    (current) => ({
      version: 1,
      runs: {
        ...current.runs,
        [result.run_id]: current.runs[result.run_id]?.status === "success" && result.status === "success"
          ? current.runs[result.run_id]!
          : result
      }
    })
  );
}

export function isConfirmedRegistrationProfileOutcome(outcome: {
  status: string;
  rowConfirmed?: boolean;
  confirmationSkipped?: boolean;
  confirmedProfileId?: string;
}): boolean {
  return outcome.status === "success"
    && outcome.rowConfirmed === true
    && outcome.confirmationSkipped !== true
    && /^[a-f0-9]{24}$/.test(outcome.confirmedProfileId ?? "");
}

function validateInput(input: ChatGptRegistrationInput): void {
  resolveRegistrationEmailProvider(input.emailProvider);
  const quantity = normalizedRegistrationQuantity(input);
  normalizedRegistrationParallel(input, quantity);
  const required: Array<[string, string]> = [
    ["serviceCode", input.serviceCode],
    ["password", input.password],
    ["fullName", input.fullName],
    ["birthdate", input.birthdate]
  ];
  for (const [field, value] of required) {
    if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required.`);
  }
  if (!input.profileCreation || input.profileName?.trim()) {
    throw new Error("Browser-first registration requires one fresh profileCreation input.");
  }
  if (input.profileCreation.browserProvider !== undefined && input.profileCreation.browserProvider !== "gologin" && input.profileCreation.browserProvider !== "gpm") {
    throw new Error("Registration browser provider must be GoLogin or GPM.");
  }
  if (input.profileCreation.browserProvider === "gpm" || input.profileCreation.gpmProfile !== undefined) {
    resolveGpmCreationSettings(input.profileCreation.gpmProfile);
  }
  const { proxyMode, country, pastedProxyText } = input.profileCreation;
  if (!["direct", "novproxy", "cliproxy", "pasted"].includes(proxyMode)) {
    throw new Error("Registration profile proxyMode is invalid.");
  }
  if ((proxyMode === "novproxy" || proxyMode === "cliproxy") && !country?.trim()) {
    throw new Error(`${proxyMode} registration profile creation requires a country.`);
  }
  if (proxyMode === "pasted" && !pastedProxyText?.trim()) {
    throw new Error("Pasted proxy registration profile creation requires one proxy line.");
  }
  if (proxyMode === "pasted") {
    const parsedProxyCount = pastedProxyText
      ?.split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .length ?? 0;
    if (parsedProxyCount < quantity) {
      throw new Error(`Pasted proxy registration requires at least ${quantity} proxy line(s).`);
    }
  }
  if ((pastedProxyText?.length ?? 0) > 20_000) throw new Error("Pasted proxy input is too long.");
  if (input.serviceCode.trim().length > 100) throw new Error("serviceCode is too long.");
  if (input.fullName.trim().length > 200) throw new Error("fullName is too long.");
  if (input.password.length < 8 || input.password.length > 256) {
    throw new Error("Password must contain between 8 and 256 characters.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.birthdate)) throw new Error("Birthdate must use YYYY-MM-DD.");
  const birthdate = new Date(`${input.birthdate}T00:00:00Z`);
  if (Number.isNaN(birthdate.getTime()) || birthdate.toISOString().slice(0, 10) !== input.birthdate) {
    throw new Error("Birthdate is not a valid calendar date.");
  }
  if (input.birthdate >= new Date().toISOString().slice(0, 10)) throw new Error("Birthdate must be in the past.");
  if (input.headless !== false) throw new Error("Registration requires a visible browser; headless must remain false.");
  for (const [field, value, minimum, maximum] of [
    ["domTimeoutMs", input.domTimeoutMs, 5_000, CHATGPT_REGISTRATION_JOB_TIMEOUT_MS],
    ["otpTimeoutMs", input.otpTimeoutMs, 10_000, CHATGPT_REGISTRATION_JOB_TIMEOUT_MS],
    ["authTimeoutMs", input.authTimeoutMs, 10_000, CHATGPT_REGISTRATION_JOB_TIMEOUT_MS],
    ["maxRetries", input.maxRetries, 0, 5]
  ] as const) {
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
      throw new Error(`${field} must be an integer between ${minimum} and ${maximum}.`);
    }
  }
}

export function registrationQuickCreateOptions(
  creation: ChatGptRegistrationProfileCreationInput
): QuickCreateOptions {
  return {
    ...(creation.gpmProfile ? { gpmProfile: creation.gpmProfile } : {}),
    proxyMode: creation.proxyMode,
    country: creation.proxyMode === "novproxy" || creation.proxyMode === "cliproxy"
      ? creation.country?.trim()
      : undefined,
    pastedProxyText: creation.proxyMode === "pasted" ? creation.pastedProxyText ?? "" : undefined,
    chatGptAutoLogin: {
      enabled: false,
      accountsText: "",
      maxParallelLogin: 1,
      allowAccountReuse: false,
      autoArrangeProfileWindows: false
    }
  };
}

async function createAndConfirmRegistrationProfile({
  creation,
  startupUrl,
  settings,
  logger,
  runId,
  signal
}: {
  creation: ChatGptRegistrationProfileCreationInput;
  startupUrl: string;
  settings: RuntimeSettings;
  logger: Logger;
  runId: string;
  signal?: AbortSignal;
}): Promise<VerifiedProfileIdentity> {
  const startedAt = Date.now();
  const creationResult = await runQuickCreate(
    1,
    { ...settings, timeoutMs: Math.max(30_000, settings.timeoutMs) },
    logger,
    signal,
    registrationQuickCreateOptions(creation),
    runId,
    { ...REGISTRATION_PROFILE_CREATION_EXECUTION_POLICY, registrationStartupUrl: startupUrl }
  );
  const profileName = creationResult.names[0];
  const outcome = profileName
    ? creationResult.result.outcomes.find((candidate) => candidate.name === profileName)
    : undefined;
  if (!profileName || creationResult.names.length !== 1 || !outcome) {
    throw Object.assign(new Error("Quick Create did not return exactly one registration profile."), {
      code: "PROFILE_CREATION_RESULT_INVALID"
    });
  }
  if (!isConfirmedRegistrationProfileOutcome(outcome)) {
    throw Object.assign(
      new Error(`Profile ${profileName} was submitted, but GoLogin did not confirm one exact persistent profile row.`),
      { code: outcome.errorCode ?? "PROFILE_CREATION_UNCONFIRMED", retryable: false, profileName }
    );
  }
  // createProfiles already confirmed this exact persistent row. Run dispatch
  // re-reads the row by this ID and verifies the stopped state immediately
  // before clicking, so another full table scan here would be redundant.
  const identity: VerifiedProfileIdentity = {
    profileId: outcome.confirmedProfileId!,
    profileName,
    status: "stopped"
  };
  await logger.write({
    action: "registration:profile-created",
    profile: profileName,
    status: "success",
    message: "Fresh profile, exact profile ID, Start URL, and stopped state were confirmed",
    details: {
      proxyMode: creation.proxyMode,
      rowConfirmed: outcome.rowConfirmed,
      durationMs: Math.max(0, Date.now() - startedAt)
    }
  });
  return identity;
}

async function verifyServiceCode(input: ChatGptRegistrationInput, signal?: AbortSignal): Promise<void> {
  const providerId = resolveRegistrationEmailProvider(input.emailProvider);
  const provider = REGISTRATION_EMAIL_PROVIDERS[providerId];
  const serviceResult = await listRegistrationEmailServices(providerId, { signal });
  if (!serviceResult.configured) {
    throw Object.assign(new Error(`${provider.keyVariable} is not configured.`), { code: "PROVIDER_NOT_CONFIGURED" });
  }
  const normalized = input.serviceCode.trim().toLocaleLowerCase("en-US");
  const matches = serviceResult.services.filter((service) =>
    service.code?.trim().toLocaleLowerCase("en-US") === normalized
  );
  if (matches.length !== 1) {
    throw Object.assign(new Error(
      matches.length ? `${provider.label} service code is ambiguous.` : `${provider.label} service code is not present in its service catalogue.`
    ), { code: "EMAIL_PROVIDER_BLOCKER" });
  }
  if (!isRegistrationEmailServiceAvailable(providerId, matches[0]!, normalizedRegistrationQuantity(input))) {
    throw Object.assign(new Error(`${provider.label} service is unavailable or its stock cannot cover this batch.`), {
      code: "EMAIL_PROVIDER_BLOCKER"
    });
  }
}

async function syncRegistrationExtension(logger: Logger): Promise<void> {
  const sync = await syncChatGptExtensionToGoLoginUserExtensions({
    expectedBuildId: EXPECTED_CHATGPT_HELPER_VERSION
  });
  const failed = sync.targets.filter((target) => target.status === "failed");
  await logger.write({
    action: "registration:extension-sync",
    status: sync.targets.length && !failed.length ? "success" : "failed",
    message: "Registration helper extension was reconciled with GoLogin user extensions",
    details: {
      sourceVersion: sync.sourceVersion,
      sourceBuildId: sync.sourceBuildId,
      targets: sync.targets.length,
      copied: sync.targets.filter((target) => target.status === "copied").length,
      current: sync.targets.filter((target) => target.status === "already_current").length,
      failed: failed.length
    }
  });
  if (!sync.targets.length) throw new Error("ChatGPT helper extension is not installed in GoLogin user extensions.");
  if (failed.length) throw new Error("ChatGPT helper extension could not be synced into every GoLogin copy.");
}

function isTerminalBridgeEvent(event: ChatGptExtensionEvent): boolean {
  return event.type === "result" || event.type === "denied" || event.status === "extension_not_reloaded";
}

function historyStateForEvent(event: ChatGptExtensionEvent): ChatGptRegistrationState | undefined {
  switch (event.state) {
    case "registration_email_step": return "SIGNUP_PAGE";
    case "registration_password_choice": return "EMAIL_SUBMITTED";
    case "registration_password_step": return "PASSWORD_PAGE";
    case "registration_otp_step": return "WAITING_OTP";
    case "registration_profile_step": return "PROFILE_PAGE";
    case "registration_onboarding_step": return "ONBOARDING_PAGE";
    case "registration_waiting_auth": return "WAITING_AUTH";
    case "logged_in": return "AUTHENTICATED";
    case "registration_mfa_settings": return "MFA_SETTINGS";
    case "registration_mfa_email_otp_step": return "MFA_EMAIL_VERIFY";
    case "registration_mfa_setup": return "MFA_SETUP";
    case "registration_account_exists": return "ACCOUNT_EXISTS";
    case "registration_invalid_input": return "INVALID_INPUT";
    case "registration_otp_expired": return "OTP_EXPIRED";
    case "invalid_totp": return "OTP_INVALID";
    case "manual_action_required": return "HUMAN_CHECKPOINT";
    case "proxy_or_page_slow": return "NETWORK_ERROR";
    default: return undefined;
  }
}

function pushHistory(
  history: ChatGptRegistrationHistoryEntry[],
  state: ChatGptRegistrationState,
  reason?: string
): void {
  if (history.at(-1)?.state === state) return;
  history.push({ state, timestamp: new Date().toISOString(), reason });
}

function terminalOutcome(event: ChatGptExtensionEvent): {
  status: "success" | "partial" | "failed";
  state: ChatGptRegistrationState;
  errorCategory?: string;
  message: string;
  keepOpen: boolean;
} {
  if (event.state === "logged_in" && event.notes === "registration_success") {
    return {
      status: "success",
      state: "SUCCESS",
      message: "Registration, authenticated DOM state, MFA, and recovery-code capture were confirmed.",
      keepOpen: false
    };
  }
  if (event.state === "manual_action_required") {
    return {
      status: "partial",
      state: "HUMAN_CHECKPOINT",
      errorCategory: "HUMAN_CHECKPOINT",
      message: "Registration paused at a security or unsupported human checkpoint.",
      keepOpen: true
    };
  }
  const mapping: Partial<Record<NonNullable<ChatGptExtensionEvent["state"]>, [ChatGptRegistrationState, string]>> = {
    registration_account_exists: ["ACCOUNT_EXISTS", "ACCOUNT_EXISTS"],
    registration_invalid_input: ["INVALID_INPUT", "INVALID_INPUT"],
    registration_otp_expired: ["OTP_EXPIRED", "OTP_EXPIRED"],
    invalid_totp: ["OTP_INVALID", "OTP_INVALID"],
    proxy_or_page_slow: ["NETWORK_ERROR", "BROWSER_STATE_TIMEOUT"]
  };
  const [state, category] = mapping[event.state ?? "unknown"] ?? [
    "FAILED",
    event.status === "extension_not_reloaded"
      ? "EXTENSION_NOT_RELOADED"
      : event.type === "denied" ? "EXTENSION_BRIDGE_DENIED" : "AUTH_FAILED"
  ];
  return {
    status: "failed",
    state,
    errorCategory: category,
    message: event.notes || "Registration did not reach the authenticated state.",
    keepOpen: false
  };
}

function failureState(error: unknown): ChatGptRegistrationState {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  if (code === "OTP_TIMEOUT") return "OTP_TIMEOUT";
  if (/PROVIDER|EMAIL_PROVIDER/.test(code)) return "PROVIDER_ERROR";
  if (/NETWORK|TIMEOUT/.test(code)) return "NETWORK_ERROR";
  return "FAILED";
}

function providerErrorMetadata(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") return {};
  const candidate = error as Record<string, unknown>;
  return {
    providerCode: typeof candidate.code === "string" ? candidate.code : undefined,
    retryable: typeof candidate.retryable === "boolean" ? candidate.retryable : undefined,
    statusCode: typeof candidate.statusCode === "number" ? candidate.statusCode : undefined,
    retryAfterMs: typeof candidate.retryAfterMs === "number" ? candidate.retryAfterMs : undefined,
    deadlineReason: typeof candidate.deadlineReason === "string" ? candidate.deadlineReason : undefined,
    lastSuccessfulPollAt: typeof candidate.lastSuccessfulPollAt === "string"
      ? candidate.lastSuccessfulPollAt
      : undefined,
    pollElapsedMs: typeof candidate.pollElapsedMs === "number" ? candidate.pollElapsedMs : undefined
  };
}

function leaseCheckpointFromProviderError(
  error: unknown,
  activeLease: RegistrationEmailLease
): RegistrationEmailLease {
  if (activeLease.provider !== "otpgmail" || !error || typeof error !== "object" || !("lease" in error)) {
    return activeLease;
  }
  const checkpoint = (error as { lease?: Partial<RegistrationEmailLease> }).lease;
  const observedOtpCount = checkpoint?.lastSeenOtpCount;
  if (
    !checkpoint
    || checkpoint.orderId !== activeLease.orderId
    || checkpoint.runId !== activeLease.runId
    || typeof checkpoint.status !== "string"
    || typeof observedOtpCount !== "number"
    || !Number.isInteger(observedOtpCount)
    || !Array.isArray(checkpoint.usedOtpIndexes)
  ) {
    return activeLease;
  }
  return {
    ...activeLease,
    status: checkpoint.status,
    lastSeenOtpCount: observedOtpCount,
    usedOtpIndexes: checkpoint.usedOtpIndexes.filter((index): index is number => (
      Number.isInteger(index) && index >= 0
    )),
    codeDeadlineAt: checkpoint.codeDeadlineAt ?? activeLease.codeDeadlineAt,
    rentExpiresAt: checkpoint.rentExpiresAt ?? activeLease.rentExpiresAt
  };
}

interface RegistrationEventLatch {
  promise: Promise<ChatGptExtensionEvent>;
  observe: (event: ChatGptExtensionEvent) => void;
}

interface PreparedRegistrationFlowRuntime {
  startedAt: string;
  expiresAt: number;
  history: ChatGptRegistrationHistoryEntry[];
  profileName: string;
  pendingLogs: Array<Promise<void>>;
  onEvent: (event: ChatGptExtensionEvent) => void;
  emailReady: RegistrationEventLatch;
  terminal: RegistrationEventLatch;
  ownedStart?: OwnedProfileStart;
  disposed: boolean;
}

export type RegistrationSavePasswordPromptWatchKind = "initial" | "mfa-entry";

export function createRegistrationSavePasswordPromptWatchGate(): {
  next: (event: Pick<ChatGptExtensionEvent, "state" | "notes">) => RegistrationSavePasswordPromptWatchKind[];
} {
  let initialStarted = false;
  let mfaEntryStarted = false;
  return {
    next: (event) => {
      const watches: RegistrationSavePasswordPromptWatchKind[] = [];
      const isMfaEntry = event.state === "registration_mfa_settings"
        || (
          event.state === "registration_waiting_auth"
          && /^mfa_security_route_requested_post_auth_ms_\d+$/u.test(event.notes ?? "")
        );
      // If the first browser event is already MFA Security entry, this exact
      // watcher covers the initial post-auth opportunity as well. Starting a
      // second UIA watcher against the same native prompt can double-invoke it.
      if (isMfaEntry && !mfaEntryStarted) {
        initialStarted = true;
        mfaEntryStarted = true;
        watches.push("mfa-entry");
        return watches;
      }
      if (
        ["registration_onboarding_step", "registration_waiting_auth", "logged_in"].includes(event.state ?? "")
        && !initialStarted
      ) {
        initialStarted = true;
        watches.push("initial");
      }
      return watches;
    }
  };
}

export function registrationWaitBudget(expiresAt: number, requestedMs = CHATGPT_REGISTRATION_JOB_TIMEOUT_MS): number {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) {
    throw Object.assign(new Error("Registration recovery window expired; the profile was left open."), {
      code: "REGISTRATION_RECOVERY_TIMEOUT"
    });
  }
  return Math.min(requestedMs, remaining);
}

function createRegistrationEventLatch(
  predicate: (event: ChatGptExtensionEvent) => boolean
): RegistrationEventLatch {
  let settled = false;
  let resolveEvent!: (event: ChatGptExtensionEvent) => void;
  const promise = new Promise<ChatGptExtensionEvent>((resolve) => {
    resolveEvent = resolve;
  });
  return {
    promise,
    observe: (event) => {
      if (settled || !predicate(event)) return;
      settled = true;
      resolveEvent(event);
    }
  };
}

function waitForRegistrationEventLatch(
  latch: RegistrationEventLatch,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ChatGptExtensionEvent> {
  return new Promise((resolveEvent, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("ChatGPT registration event wait was aborted."));
      return;
    }
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const timeout = setTimeout(() => {
      finish(() => reject(Object.assign(new Error("Timed out waiting for ChatGPT registration browser event; the profile was left open."), {
        code: "REGISTRATION_BROWSER_TIMEOUT"
      })));
    }, timeoutMs);
    const onAbort = () => {
      finish(() => reject(signal?.reason ?? new Error("ChatGPT registration event wait was aborted.")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    latch.promise.then(
      (event) => finish(() => resolveEvent(event)),
      (error) => finish(() => reject(error))
    );
  });
}

function prepareRegistrationFlowRuntime({
  input,
  logger,
  bridge,
  nonce,
  runId,
  identity,
  browserProvider = "gologin"
}: {
  input: ChatGptRegistrationInput;
  logger: Logger;
  bridge: ChatGptExtensionBridge;
  nonce: string;
  runId: string;
  identity: VerifiedProfileIdentity;
  browserProvider?: "gologin" | "gpm";
}): PreparedRegistrationFlowRuntime {
  const startedAt = new Date().toISOString();
  const expiresAt = Date.now() + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS;
  const history: ChatGptRegistrationHistoryEntry[] = [
    { state: "START", timestamp: startedAt, reason: "run_started" }
  ];
  const profileName = identity.profileName;
  input.profileName = profileName;
  bridge.registerJob({
    profileName,
    browserProvider,
    nonce,
    mode: "registration",
    ttlMs: Math.max(1, expiresAt - Date.now()),
    registration: {
      runId,
      password: input.password,
      fullName: input.fullName,
      birthdate: input.birthdate,
      maxRetries: input.maxRetries
    }
  });

  const pendingLogs: Array<Promise<void>> = [];
  const emailReady = createRegistrationEventLatch(
    (event) => event.nonce === nonce
      && (event.state === "registration_email_step" || isTerminalBridgeEvent(event))
  );
  const terminal = createRegistrationEventLatch(
    (event) => event.nonce === nonce && isTerminalBridgeEvent(event)
  );
  const savePasswordPromptWatchGate = createRegistrationSavePasswordPromptWatchGate();
  const onEvent = (event: ChatGptExtensionEvent) => {
    if (event.nonce !== nonce) return;
    if (event.type === "input_telemetry") {
      pendingLogs.push(logger.write({
        action: "registration:input-telemetry", profile: profileName, status: "started",
        message: "Helper input transport measurements (no input values)",
        details: { inputTelemetry: event.inputTelemetry, domain: event.domain, helperVersion: event.helperVersion }
      }).catch(() => undefined));
      return;
    }
    emailReady.observe(event);
    terminal.observe(event);
    const historyState = historyStateForEvent(event);
    if (historyState) pushHistory(history, historyState, event.notes || event.state);
    pendingLogs.push(logger.write({
      action: `registration:browser-${event.state || event.type}`,
      profile: profileName,
      status: event.type === "result"
        ? event.state === "logged_in" ? "success" : event.state === "manual_action_required" ? "partial" : "failed"
        : event.status === "extension_not_reloaded" ? "failed" : "started",
      message: "Registration helper reported browser state",
      details: {
        elapsedMs: Math.max(0, Date.now() - Date.parse(startedAt)),
        recoveryRemainingMs: Math.max(0, expiresAt - Date.now()),
        extensionEvent: event.type,
        registrationState: event.state,
        notes: event.notes,
        domain: event.domain,
        helperVersion: event.helperVersion,
        mode: event.mode,
        domEvidence: event.domEvidence,
        nonceMasked: maskNonce(nonce)
      }
    }).catch(() => undefined));
    for (const watchKind of browserProvider === "gologin" ? savePasswordPromptWatchGate.next(event) : []) {
      const mfaEntry = watchKind === "mfa-entry";
      pendingLogs.push(
        (mfaEntry
          ? dismissGoLoginSavePasswordPrompt(profileName, REGISTRATION_MFA_SAVE_PASSWORD_PROMPT_TIMEOUT_MS)
          : dismissGoLoginSavePasswordPrompt(profileName)
        )
          .then((dismissal) => logger.write({
            action: mfaEntry
              ? "registration:browser-save-password-prompt-mfa-entry"
              : "registration:browser-save-password-prompt",
            profile: profileName,
            status: dismissal.status === "dismissed" ? "success" : "warning",
            message: dismissal.status === "dismissed"
              ? mfaEntry
                ? "Orbita save-password prompt was dismissed at MFA Security entry"
                : "Orbita save-password prompt was dismissed before onboarding and MFA navigation"
              : mfaEntry
                ? "Orbita save-password prompt was not dismissed at MFA Security entry"
                : "Orbita save-password prompt was not dismissed",
            details: dismissal
          }))
          .catch((error) => logger.write({
            action: mfaEntry
              ? "registration:browser-save-password-prompt-mfa-entry"
              : "registration:browser-save-password-prompt",
            profile: profileName,
            status: "warning",
            message: mfaEntry
              ? "Orbita save-password prompt watcher failed at MFA Security entry without exposing credentials"
              : "Orbita save-password prompt watcher failed without exposing credentials",
            details: mfaEntry
              ? { reason: "native_save_password_prompt_mfa_entry_watch_failed" }
              : { error: error instanceof Error ? error.message : String(error) }
          }))
          .catch(() => undefined)
      );
    }
  };
  bridge.on("event", onEvent);
  return {
    startedAt,
    expiresAt,
    history,
    profileName,
    pendingLogs,
    onEvent,
    emailReady,
    terminal,
    disposed: false
  };
}

async function disposeRegistrationFlowRuntime(
  runtime: PreparedRegistrationFlowRuntime,
  bridge: ChatGptExtensionBridge
): Promise<void> {
  if (runtime.disposed) return;
  runtime.disposed = true;
  bridge.off("event", runtime.onEvent);
  await Promise.allSettled(runtime.pendingLogs);
}

async function logRegistrationProfileLeftOpen(
  logger: Logger,
  profileName: string,
  reason: string,
  details: Record<string, unknown> = {}
): Promise<void> {
  await logger.write({
    action: "registration:profile-left-open",
    profile: profileName,
    status: "success",
    message: "Registration browser remains open for manual profile lifecycle management",
    details: {
      reason,
      policy: "manual_close_only",
      ...details
    }
  }).catch(() => undefined);
}

async function runPreparedRegistrationFlow({
  input,
  settings,
  logger,
  signal,
  bridge,
  persistentBridge,
  page,
  runId,
  nonce,
  identity,
  browserProvider = "gologin",
  runtime: suppliedRuntime,
  withGoLoginUi,
  createEmailOrder = createRegistrationEmailOrder,
  startProfileRun,
  restoreStartupUrl,
  onProfileStartDispatched
}: {
  input: ChatGptRegistrationInput;
  settings: RuntimeSettings;
  logger: Logger;
  signal?: AbortSignal;
  bridge: ChatGptExtensionBridge;
  persistentBridge: boolean;
  page?: Page;
  runId: string;
  nonce: string;
  identity: VerifiedProfileIdentity;
  browserProvider?: "gologin" | "gpm";
  runtime?: PreparedRegistrationFlowRuntime;
  withGoLoginUi?: AsyncMutex;
  createEmailOrder?: RegistrationEmailOrderFactory;
  startProfileRun?: (profileName: string, recoveryRemainingMs: number) => Promise<ProfileStartDispatch>;
  restoreStartupUrl?: () => Promise<void>;
  onProfileStartDispatched?: (profileName: string) => void;
}): Promise<ChatGptRegistrationJobResult> {
  const runWithGoLoginUi = withGoLoginUi ?? (async (task) => task());
  const runtime = suppliedRuntime ?? prepareRegistrationFlowRuntime({ input, logger, bridge, nonce, runId, identity, browserProvider });
  const { startedAt, history, profileName } = runtime;
  const waitAbort = new AbortController();
  const waitSignal = signal ? AbortSignal.any([signal, waitAbort.signal]) : waitAbort.signal;
  let ownedStart = runtime.ownedStart;
  let lease: RegistrationEmailLease | undefined;
  let terminalEvent: ChatGptExtensionEvent | undefined;
  let flowError: unknown;
  let accountOutputPath: string | undefined;
  const cleanup: ChatGptRegistrationJobResult["cleanup"] = "not-started";
  const resultPromise = waitForRegistrationEventLatch(
    runtime.terminal,
    Math.max(1, runtime.expiresAt - Date.now()),
    waitSignal
  );
  void resultPromise.catch(() => undefined);

  try {
    // The native relay is started before profile creation. Republish its lease
    // after registering this job, otherwise it still expires after 12 minutes.
    await bridge.start();
    await logger.write({
      action: "registration:recovery-window", profile: profileName, status: "started",
      message: "Register can resume in the same profile until the original deadline while Operator remains open",
      details: { recoveryWindowMs: CHATGPT_REGISTRATION_JOB_TIMEOUT_MS, expiresAt: new Date(runtime.expiresAt).toISOString(), elapsedMs: Date.now() - Date.parse(startedAt) }
    });
    if (!ownedStart) {
      const dispatch = startProfileRun
        ? await startProfileRun(profileName, Math.max(1, runtime.expiresAt - Date.now()))
        : await runWithGoLoginUi(() => requestProfileStart(
            page ?? (() => { throw new Error("GoLogin registration page is unavailable."); })(),
            profileName,
            Math.max(5_000, settings.timeoutMs),
            { expectedProfileId: identity.profileId }
          ));
      if (dispatch.status !== "requested" || dispatch.profileId !== identity.profileId) {
        throw Object.assign(new Error(`${browserProvider === "gpm" ? "GPM Start" : "GoLogin Run"} was not accepted for exact profile ${profileName}.`), {
          code: dispatch.errorCode
            ?? (dispatch.status === "already_running" ? "PROFILE_ALREADY_RUNNING" : "PROFILE_START_FAILED")
        });
      }
      ownedStart = {
        identity: { ...identity, status: "running" },
        operationToken: runId,
        startedByOperation: true
      };
      runtime.ownedStart = ownedStart;
      pushHistory(history, "BROWSER_READY", `${browserProvider}_run_dispatched_for_exact_profile`);
      await logger.write({
        action: "registration:profile-started",
        profile: profileName,
        status: "success",
        message: `${browserProvider === "gpm" ? "GPM Start" : "GoLogin Run"} was dispatched for the exact registration profile`,
        details: { browserProvider, profileId: identity.profileId, nonceMasked: maskNonce(nonce) }
      });
      onProfileStartDispatched?.(profileName);
    }

    const emailReady = await waitForRegistrationEventLatch(
      runtime.emailReady,
      registrationWaitBudget(runtime.expiresAt),
      waitSignal
    );
    if (isTerminalBridgeEvent(emailReady)) {
      terminalEvent = emailReady;
    } else {
      const otpStagePromise = bridge.waitForEvent(
        (event) => event.nonce === nonce
          && (event.state === "registration_otp_step" || isTerminalBridgeEvent(event)),
        registrationWaitBudget(runtime.expiresAt),
        waitSignal
      );
      void otpStagePromise.catch(() => undefined);
      const emailAllocationStartedAt = Date.now();
      lease = await createEmailOrder({
        provider: input.emailProvider,
        runId,
        serviceCode: input.serviceCode,
        idempotencyKey: randomUUID(),
        signal
      });
      await logger.write({
        action: "registration:email-allocated",
        profile: profileName,
        status: "success",
        message: "The selected provider allocated one email after the signup email DOM was confirmed",
        details: {
          emailProvider: lease.provider,
          orderId: lease.orderId,
          email: lease.email,
          orderCreatedAt: lease.orderCreatedAt,
          lastSeenOtpCount: lease.lastSeenOtpCount,
          allocationElapsedMs: Date.now() - emailAllocationStartedAt
        }
      });
      if (!bridge.setRegistrationEmail(nonce, lease.email)) {
        throw Object.assign(new Error("Registration bridge rejected the allocated email."), {
          code: "REGISTRATION_EMAIL_BRIDGE_REJECTED"
        });
      }
      if (!bridge.setRegistrationMfaCompletionHandler(nonce, async (record) => {
        if (record.email !== lease?.email) {
          throw new Error("MFA completion record does not match the active email lease.");
        }
        try {
          const stored = await appendChatGptRegistrationAccount({
            runId,
            email: record.email,
            password: record.password,
            totpSecret: record.totpSecret
          });
          accountOutputPath = stored.path;
          await logger.write({
            action: "registration:account-record-persisted",
            profile: profileName,
            status: "success",
            message: stored.appended
              ? "MFA-verified registration account was appended to the common TXT store before browser success"
              : "The exact MFA-verified registration account record was already present before browser success",
            details: { path: stored.path, appended: stored.appended }
          });
          return stored;
        } catch (error) {
          await logger.write({
            action: "registration:account-record-persisted",
            profile: profileName,
            status: "failed",
            message: "The MFA-verified account record could not be written before browser success",
            details: { error: error instanceof Error ? error.message : String(error) }
          });
          throw error;
        }
      })) {
        throw Object.assign(new Error("Registration bridge rejected the MFA completion persistence handler."), {
          code: "REGISTRATION_MFA_PERSISTENCE_HANDLER_REJECTED"
        });
      }

      const otpStage = await otpStagePromise;
      if (isTerminalBridgeEvent(otpStage)) {
        terminalEvent = otpStage;
      } else {
        let activeLease: RegistrationEmailLease = lease;
        // Delivery can precede the OTP page rendering on a slow proxy. The
        // first receipt belongs to this newly allocated order, not DOM time.
        let notBefore = activeLease.orderCreatedAt;
        let resendCount = 0;
        while (!terminalEvent) {
          const providerAbort = new AbortController();
          const providerSignal = AbortSignal.any([waitSignal, providerAbort.signal]);
          const providerWait: Promise<{
            kind: "otp";
            value: Awaited<ReturnType<typeof waitForRegistrationEmailOtp>>;
          }> = waitForRegistrationEmailOtp({
            lease: activeLease,
            timeoutMs: registrationWaitBudget(runtime.expiresAt, input.otpTimeoutMs),
            notBefore,
            profileName,
            logger,
            signal: providerSignal
          }).then((value) => ({ kind: "otp" as const, value }));
          const terminalDuringWait = resultPromise.then((event) => ({ kind: "terminal" as const, event }));
          let providerOutcome: Awaited<typeof providerWait> | Awaited<typeof terminalDuringWait>;
          try {
            providerOutcome = await Promise.race([providerWait, terminalDuringWait]);
          } catch (error) {
            providerAbort.abort(new Error("OTP wait was superseded by registration failure."));
            await providerWait.catch(() => undefined);
            activeLease = leaseCheckpointFromProviderError(error, activeLease);
            lease = activeLease;
            await logger.write({
              action: "registration:provider-terminal",
              profile: profileName,
              status: "failed",
              message: "Email provider OTP wait ended without a usable new receipt",
              details: {
                orderId: activeLease.orderId,
                providerStatus: activeLease.status,
                observedOtpCount: activeLease.lastSeenOtpCount,
                usedOtpCount: activeLease.usedOtpIndexes.length,
                ...providerErrorMetadata(error)
              }
            });
            throw error;
          }
          if (providerOutcome.kind === "terminal") {
            providerAbort.abort(new Error("Browser flow ended while waiting for email OTP."));
            await providerWait.catch(() => undefined);
            terminalEvent = providerOutcome.event;
            break;
          }
          activeLease = providerOutcome.value.lease;
          lease = activeLease;
          const receipt = providerOutcome.value.receipt;
          pushHistory(history, "OTP_RECEIVED", "new_provider_otp_index_observed");
          await logger.write({
            action: "registration:otp-received",
            profile: profileName,
            status: "success",
            message: "A new OTP index was matched to this registration run",
            details: {
              orderId: receipt.orderId,
              otpIndex: receipt.index,
              receivedAt: receipt.receivedAt,
              observedAt: receipt.observedAt
            }
          });
          const nextBrowserEvent = bridge.waitForEvent(
            (event) => event.nonce === nonce
              && (
                isTerminalBridgeEvent(event)
                || event.notes === "otp_resend_requested"
                || event.notes === "mfa_email_otp_requested"
              ),
            registrationWaitBudget(runtime.expiresAt),
            waitSignal
          );
          void nextBrowserEvent.catch(() => undefined);
          const accepted = bridge.setRegistrationOtp(
            nonce,
            receipt.code,
            `${receipt.orderId}:${receipt.index}`
          );
          receipt.code = "";
          if (!accepted) {
            throw Object.assign(new Error("Registration bridge rejected the provider OTP."), {
              code: "REGISTRATION_OTP_BRIDGE_REJECTED"
            });
          }
          const browserEvent = await nextBrowserEvent;
          if (
            (browserEvent.notes === "otp_resend_requested" || browserEvent.notes === "mfa_email_otp_requested")
            && !isTerminalBridgeEvent(browserEvent)
          ) {
            if (browserEvent.notes === "otp_resend_requested") {
              resendCount += 1;
              if (resendCount > input.maxRetries) {
                throw Object.assign(new Error("Registration OTP resend limit was exceeded."), {
                  code: "OTP_RETRY_LIMIT_EXCEEDED"
                });
              }
            }
            notBefore = browserEvent.timestamp;
            continue;
          }
          terminalEvent = browserEvent;
        }
      }
    }
  } catch (error) {
    flowError = error;
  } finally {
    waitAbort.abort(new Error("Registration event waiters disposed."));
  }

  let preliminary: ReturnType<typeof terminalOutcome> = terminalEvent
    ? terminalOutcome(terminalEvent)
    : {
        status: "failed" as const,
        state: failureState(flowError),
        errorCategory: flowError && typeof flowError === "object" && "code" in flowError
          ? String(flowError.code)
          : "REGISTRATION_ORCHESTRATION_FAILED",
        message: flowError instanceof Error ? flowError.message : "Registration orchestration failed.",
        keepOpen: false
      };
  if (preliminary.status === "success" && !accountOutputPath) {
    const mfaMaterial = bridge.registrationMfaMaterial(nonce);
    if (!lease?.email || !mfaMaterial?.totpSecret) {
      if (mfaMaterial) mfaMaterial.totpSecret = "";
      preliminary = {
        status: "partial",
        state: "HUMAN_CHECKPOINT",
        errorCategory: "MFA_TOTP_SECRET_UNAVAILABLE",
        message: "MFA was enabled, but its TOTP secret was unavailable for the required account record.",
        keepOpen: true
      };
    } else {
      try {
        const stored = await appendChatGptRegistrationAccount({
          runId,
          email: lease.email,
          password: input.password,
          totpSecret: mfaMaterial.totpSecret
        });
        accountOutputPath = stored.path;
        await logger.write({
          action: "registration:account-record-persisted",
          profile: profileName,
          status: "success",
          message: stored.appended
            ? "MFA-verified registration account was appended to the common TXT store"
            : "The exact MFA-verified registration account record was already present",
          details: { path: stored.path, appended: stored.appended }
        });
      } catch (error) {
        preliminary = {
          status: "partial",
          state: "FAILED",
          errorCategory: "ACCOUNT_RECORD_PERSISTENCE_FAILED",
          message: "Registration and MFA succeeded, but the required TXT record could not be persisted.",
          keepOpen: true
        };
        await logger.write({
          action: "registration:account-record-persisted",
          profile: profileName,
          status: "failed",
          message: "The MFA-verified account record could not be written",
          details: { error: error instanceof Error ? error.message : String(error) }
        });
      } finally {
        mfaMaterial.totpSecret = "";
      }
    }
  }

  let registrationTerminalPublished = false;
  if (
    preliminary.status !== "success"
    && !preliminary.keepOpen
    && !signal?.aborted
    && (preliminary.state === "PROVIDER_ERROR" || preliminary.state === "OTP_TIMEOUT")
  ) {
    registrationTerminalPublished = bridge.setRegistrationTerminal(nonce, {
      state: preliminary.state,
      reason: preliminary.errorCategory || preliminary.state
    });
  }
  await logger.write({
    action: "registration:profile-terminal",
    profile: profileName,
    status: preliminary.status === "success"
      ? "success"
      : preliminary.status === "partial" ? "warning" : "failed",
    message: "Registration profile reached an explicit orchestration outcome",
    details: {
      terminalStatus: preliminary.status,
      terminalState: preliminary.state,
      errorCategory: preliminary.errorCategory,
      bridgeTerminalPublished: registrationTerminalPublished,
      providerStatus: lease?.status,
      observedOtpCount: lease?.lastSeenOtpCount
    }
  });

  if (lease && preliminary.status !== "success" && (!preliminary.keepOpen || signal?.aborted)) {
    let cleanupLease = lease;
    const cachedOtpCount = cleanupLease.lastSeenOtpCount;
    let cancellation: Awaited<ReturnType<typeof cancelRegistrationEmailOrderIfUnused>> | undefined;
    let cancellationError: unknown;
    try {
      cancellation = await cancelRegistrationEmailOrderIfUnused({ lease: cleanupLease });
      cleanupLease = cancellation.lease;
      lease = cleanupLease;
    } catch (error) {
      cancellationError = error;
    }
    await logger.write({
      action: "registration:provider-cleanup",
      profile: profileName,
      status: cancellationError ? "failed" : cancellation?.cancelled ? "success" : "warning",
      message: cancellationError
        ? "Email-order cleanup failed and the provider lease was left unchanged"
        : cancellation?.supported === false
        ? "The selected provider has no documented cancellation endpoint; no cancellation was attempted"
        : "Unused email-order cancellation eligibility was evaluated",
      details: {
        orderId: cleanupLease.orderId,
        cancelled: cancellation?.cancelled ?? false,
        cachedOtpCount,
        observedOtpCount: cleanupLease.lastSeenOtpCount,
        observedAt: new Date().toISOString(),
        providerStatus: cleanupLease.status,
        cancellationOrigin: signal?.aborted ? "user_stop" : "automatic_terminal_cleanup",
        cancellationError: cancellationError instanceof Error ? cancellationError.message : undefined
      }
    });
  }
  const keepBridgeState = preliminary.keepOpen && persistentBridge && !signal?.aborted;
  if (restoreStartupUrl) {
    try {
      await restoreStartupUrl();
    } catch (error) {
      await logger.write({
        action: "registration:startup-url-restore",
        profile: profileName,
        status: "warning",
        message: `GPM startup URL could not be restored: ${error instanceof Error ? error.message : String(error)}`,
        details: { browserProvider: "gpm", profileId: identity.profileId }
      });
    }
  }
  if (!keepBridgeState && !registrationTerminalPublished) bridge.clearNonce(nonce);
  if (ownedStart) {
    await logRegistrationProfileLeftOpen(
      logger,
      profileName,
      "registration_terminal",
      {
        terminalStatus: preliminary.status,
        terminalState: preliminary.state
      }
    );
  }
  await disposeRegistrationFlowRuntime(runtime, bridge);

  if (signal?.aborted) throw signal.reason ?? new Error("Registration was stopped.");
  pushHistory(history, preliminary.state, preliminary.errorCategory);
  const result: ChatGptRegistrationResult = {
    run_id: runId,
    profile_name: profileName,
    status: preliminary.status,
    state: preliminary.state,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    email: lease?.email,
    provider_order_id: lease?.orderId,
    email_provider: resolveRegistrationEmailProvider(input.emailProvider),
    error_category: preliminary.errorCategory,
    message: preliminary.message,
    account_output_path: accountOutputPath,
    retry_count: lease?.usedOtpIndexes.length ? Math.max(0, lease.usedOtpIndexes.length - 1) : 0,
    history
  };
  await persistRegistrationResult(result);
  return {
    status: result.status,
    result,
    profile: profileName,
    cleanup,
    message: result.message
  };
}

async function runSingleChatGptRegistrationCore(
  input: ChatGptRegistrationInput,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal
): Promise<ChatGptRegistrationJobResult> {
  validateInput(input);
  signal?.throwIfAborted();
  await verifyServiceCode(input, signal);
  const browserProvider = input.profileCreation!.browserProvider ?? "gologin";
  if (browserProvider === "gologin") await syncRegistrationExtension(logger);

  const runId = randomUUID();
  const persistentBridge = supportsPersistentChatGptBridgeRuntime();
  const bridge = persistentBridge ? await acquirePersistentChatGptBridge() : new ChatGptExtensionBridge();
  const endpoint = bridge.endpoint ?? await bridge.start();
  const nonce = generateChatGptLoginNonce();
  const startupUrl = chatGptStartupUrl(
    nonce, endpoint.port, REGISTRATION_START_URL,
    browserProvider === "gpm" ? gpmRegistrationInputTransport(settings.gpm.apiVersion) : "browser"
  );
  try {
    if (browserProvider === "gpm") {
      const creation = await createGpmRegistrationProfiles(1, [startupUrl], input.profileCreation!, settings, logger, signal);
      const item = creation.items[0];
      if (!item || item.status !== "success" || !item.profile) {
        throw Object.assign(new Error(item?.error ?? "GPM registration profile was not confirmed."), {
          code: item?.status === "unknown" ? "PROFILE_CREATION_UNCONFIRMED" : "PROFILE_CREATION_FAILED"
        });
      }
      const identity: VerifiedProfileIdentity = {
        profileId: item.profile.profileId,
        profileName: item.profile.name,
        status: "stopped"
      };
      return await runPreparedRegistrationFlow({
        input, settings, logger, signal, bridge, persistentBridge, runId, nonce, identity,
        browserProvider,
        startProfileRun: (_profileName, recoveryRemainingMs) => startGpmRegistrationProfile(
          creation.provider, item.profile!, startupUrl, bridge, nonce, logger, signal,
          { recoveryTimeoutMs: recoveryRemainingMs }
        ),
        restoreStartupUrl: () => creation.provider.updateProfile(item.profile!.profileId, { startup_urls: REGISTRATION_START_URL }).then(() => undefined)
      });
    }
    const identity = await createAndConfirmRegistrationProfile({
      creation: input.profileCreation!,
      startupUrl,
      settings,
      logger,
      runId,
      signal
    });
    const { page } = await sessionManager.get(settings, signal);
    return await runPreparedRegistrationFlow({
      input,
      settings,
      logger,
      signal,
      bridge,
      persistentBridge,
      page,
      runId,
      nonce,
      identity
    });
  } finally {
    if (!persistentBridge) await bridge.stop().catch(() => undefined);
  }
}

export async function startGpmRegistrationProfile(
  provider: Pick<GpmProvider, "updateProfile" | "startProfile">,
  profile: ProfileRef,
  startupUrl: string,
  bridge: Pick<ChatGptExtensionBridge, "waitForEvent">,
  nonce: string,
  logger: Logger,
  signal?: AbortSignal,
  options: { recoveryTimeoutMs?: number; onStartAttempted?: () => void } = {}
): Promise<ProfileStartDispatch> {
  const recoveryDeadline = Date.now() + (options.recoveryTimeoutMs ?? 90_000);
  // A create payload can be accepted while GPM normalizes its startup URL.
  // Set the exact nonce again immediately before launch, as the GPM Login
  // flow does, without touching any other profile.
  await provider.updateProfile(profile.profileId, { startup_urls: startupUrl }, signal);
  const evidenceController = new AbortController();
  const evidenceSignal = signal ? AbortSignal.any([signal, evidenceController.signal]) : evidenceController.signal;
  const helperEvidence = bridge.waitForEvent(
    (event) => event.nonce === nonce && event.type !== "presence_no_nonce" && event.type !== "denied",
    Math.max(1, recoveryDeadline - Date.now()),
    evidenceSignal
  );
  void helperEvidence.catch(() => undefined);
  try {
    try {
      await provider.startProfile(profile, signal);
    } catch (error) {
      const recoverableStart = error instanceof GpmApiError && (
        error.code === "timeout"
        || (error.code === "business" && /ALREADY_OPEN|Không thể kết nối tới proxy|cannot connect to proxy|could not connect to proxy|proxy connection failed/iu.test(error.message))
      );
      if (!recoverableStart || signal?.aborted) throw error;
      await logger.write({
        action: "registration:gpm-start-reconciling",
        profile: profile.name,
        status: "warning",
        message: "Waiting for this profile to reconnect after a recoverable GPM Start response",
        details: { provider: "gpm", profileId: profile.profileId, recoveryReason: error.code }
      });
    } finally {
      // The launch slot covers the API attempt. A profile awaiting manual
      // recovery must not prevent other profiles in the batch from starting.
      options.onStartAttempted?.();
    }
    await helperEvidence;
  } finally {
    evidenceController.abort();
  }
  return { profile: profile.name, profileId: profile.profileId, status: "requested" };
}

async function requestRegistrationProfileStartWithRetry({
  page,
  profileName,
  profileId,
  settings,
  logger,
  nonce,
  searchMemo,
  withGoLoginUi,
  signal
}: {
  page: Page;
  profileName: string;
  profileId: string;
  settings: RuntimeSettings;
  logger: Logger;
  nonce: string;
  searchMemo: ProfileSearchMemo;
  withGoLoginUi: AsyncMutex;
  signal?: AbortSignal;
}): Promise<ProfileStartDispatch> {
  const deadline = Date.now() + Math.min(
    REGISTRATION_PROFILE_START_RECONCILIATION_WINDOW_MS,
    Math.max(5_000, settings.timeoutMs)
  );
  let attemptNumber = 0;
  let latest: ProfileStartDispatch | undefined;
  while (!signal?.aborted) {
    attemptNumber += 1;
    const request = () => requestProfileStart(page, profileName, 0, {
      expectedProfileId: profileId,
      searchMemo,
      onSearchResolution: (diagnostics) => logger.write({
        action: "registration:profile-search-resolution",
        event: "registration:profile-search-resolution",
        level: diagnostics.outcome === "unavailable" ? "info" : "debug",
        status: diagnostics.outcome === "applied"
          ? "success"
          : diagnostics.outcome === "skipped" ? "planned" : "warning",
        profile: profileName,
        message: diagnostics.reason === "memoized_search_unavailable"
          ? "Search detection skipped because this registration batch already proved it unavailable"
          : "Best-effort Search detection completed before direct exact-row scan",
        details: {
          lookupPhase: "registration_run_dispatch",
          attemptNumber,
          nonceMasked: maskNonce(nonce),
          ...diagnostics
        }
      })
    });
    // GoLogin drops simultaneous Run clicks during its table re-render. Keep
    // only the click dispatch serialized; exact-ID lookup now takes one bulk
    // renderer snapshot and this path never waits for Orbita to reach running.
    latest = await withGoLoginUi(request);
    if (!shouldRetryProfileStartDispatch({ index: 0, status: "fulfilled", value: latest })) {
      return latest;
    }
    if (Date.now() >= deadline) return latest;
    await abortableDelay(REGISTRATION_AUTO_ARRANGE_RETRY_DELAY_MS, signal);
  }
  signal?.throwIfAborted();
  return latest ?? { profile: profileName, status: "unavailable", errorCode: "PROFILE_NOT_FOUND", retryable: true };
}

function failedBatchItem(
  index: number,
  runId: string,
  profile: string | undefined,
  message: string,
  errorCategory = "REGISTRATION_BATCH_ITEM_FAILED"
): ChatGptRegistrationBatchItemResult {
  return {
    index,
    run_id: runId,
    profile,
    status: "failed",
    cleanup: "not-started",
    message,
    error_category: errorCategory
  };
}

function itemFromJobResult(index: number, runId: string, result: ChatGptRegistrationJobResult): ChatGptRegistrationBatchItemResult {
  return {
    index,
    run_id: result.result?.run_id ?? runId,
    profile: result.profile,
    status: result.status,
    result: result.result,
    cleanup: result.cleanup,
    message: result.message,
    error_category: result.result?.error_category
  };
}

function stoppedBatchItem(index: number, runId: string, profile?: string): ChatGptRegistrationBatchItemResult {
  return {
    index,
    run_id: runId,
    profile,
    status: "stopped",
    cleanup: "not-started",
    message: "Registration batch was stopped before this profile completed.",
    error_category: "STOPPED"
  };
}

function summarizeBatchResult(input: {
  total: number;
  profiles: string[];
  results: ChatGptRegistrationBatchItemResult[];
  windowColumns: number;
  autoArrangeProfileWindows: boolean;
  aborted?: boolean;
}): ChatGptRegistrationBatchJobResult {
  const success = input.results.filter((result) => result.status === "success").length;
  const partial = input.results.filter((result) => result.status === "partial").length;
  const stopped = input.results.filter((result) => result.status === "stopped").length;
  const failed = input.total - success - partial - stopped;
  const status: ChatGptRegistrationBatchJobResult["status"] = input.aborted || stopped
    ? "partial"
    : failed || partial
      ? success || partial ? "partial" : "failed"
      : "success";
  return {
    status,
    total: input.total,
    success,
    partial,
    failed,
    stopped,
    profiles: input.profiles,
    window_columns: input.windowColumns,
    auto_arrange_profile_windows: input.autoArrangeProfileWindows,
    results: input.results,
    message: `Registration batch finished: ${success} succeeded, ${partial} partial, ${failed} failed, ${stopped} stopped.`
  };
}

async function runBatchChatGptRegistrationCore(
  input: ChatGptRegistrationInput,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal
): Promise<ChatGptRegistrationBatchJobResult> {
  validateInput(input);
  const quantity = normalizedRegistrationQuantity(input);
  const maxParallel = normalizedRegistrationParallel(input, quantity);
  // This is an explicit registration-job option. Global auto-arrange only
  // controls the background watcher and must not silently disable this layout.
  const autoArrangeProfileWindows = input.autoArrangeProfileWindows !== false;
  const browserProvider = input.profileCreation!.browserProvider ?? "gologin";
  signal?.throwIfAborted();
  await verifyServiceCode(input, signal);
  if (browserProvider === "gologin") await syncRegistrationExtension(logger);

  const batchId = randomUUID();
  const persistentBridge = supportsPersistentChatGptBridgeRuntime();
  const bridge = persistentBridge ? await acquirePersistentChatGptBridge() : new ChatGptExtensionBridge();
  const endpoint = bridge.endpoint ?? await bridge.start();
  const windowColumns = registrationBatchWindowColumns(quantity);
  const descriptors = Array.from({ length: quantity }, () => {
    const runId = randomUUID();
    const nonce = generateChatGptLoginNonce();
    return {
      runId,
      nonce,
      startupUrl: chatGptStartupUrl(
        nonce, endpoint.port, REGISTRATION_START_URL,
        browserProvider === "gpm" ? gpmRegistrationInputTransport(settings.gpm.apiVersion) : "browser"
      )
    };
  });

  try {
    await logger.write({
      action: "registration:batch-plan",
      status: "planned",
      message: `${quantity} ChatGPT registration profile(s) will be created, then up to ${maxParallel} browser worker(s) will run in parallel`,
      details: {
        batchId,
        quantity,
        maxParallel,
        autoArrangeProfileWindows,
        windowColumns,
        nonceMappings: descriptors.map((descriptor, index) => ({
          index,
          runId: descriptor.runId,
          nonceMasked: maskNonce(descriptor.nonce)
        }))
      }
    });

    const placementEnvironmentPromise = autoArrangeProfileWindows
      ? scanWindowProfiles({
          keyword: "__gla_registration_monitor_probe__",
          columns: windowColumns,
          autoColumns: false,
          maxPrimary: 200,
          gap: 0,
          sort: true,
          restore: false,
          timeoutMs: 30_000
        }).then(
          (scan) => ({ scan, error: undefined }),
          (error: unknown) => ({
            scan: undefined,
            error: error instanceof Error ? error.message : String(error)
          })
        )
      : undefined;
    const profileCreationStartedAt = Date.now();
    const gpmCreation = browserProvider === "gpm"
      ? await createGpmRegistrationProfiles(
          quantity,
          descriptors.map((descriptor) => descriptor.startupUrl),
          input.profileCreation!, settings, logger, signal
        )
      : undefined;
    const goLoginCreation = browserProvider === "gologin"
      ? await runQuickCreate(
          quantity,
          { ...settings, timeoutMs: Math.max(30_000, settings.timeoutMs) },
          logger,
          signal,
          registrationQuickCreateOptions(input.profileCreation!),
          batchId,
          {
            ...REGISTRATION_PROFILE_CREATION_EXECUTION_POLICY,
            registrationStartupUrls: descriptors.map((descriptor) => descriptor.startupUrl)
          }
        )
      : undefined;
    const page = goLoginCreation ? (await sessionManager.get(settings, signal)).page : undefined;
    const profiles = gpmCreation
      ? gpmCreation.items.map((item) => item.name)
      : goLoginCreation!.names.slice(0, quantity);
    const prepared: Array<{
      index: number;
      runId: string;
      nonce: string;
      identity: VerifiedProfileIdentity;
      profileRef?: ProfileRef;
      input: ChatGptRegistrationInput;
    }> = [];
    const itemResults = new Map<number, ChatGptRegistrationBatchItemResult>();

    for (let index = 0; index < quantity; index += 1) {
      const descriptor = descriptors[index]!;
      const profileName = profiles[index];
      const gpmItem = gpmCreation?.items[index];
      const outcome = profileName && goLoginCreation
        ? goLoginCreation.result.outcomes.find((candidate) => candidate.name === profileName)
        : undefined;
      if (gpmCreation) {
        if (!gpmItem || gpmItem.status !== "success" || !gpmItem.profile) {
          itemResults.set(index, failedBatchItem(
            index, descriptor.runId, profileName,
            gpmItem?.error ?? "GPM registration profile was not confirmed.",
            gpmItem?.status === "unknown" ? "PROFILE_CREATION_UNCONFIRMED" : "PROFILE_CREATION_FAILED"
          ));
          continue;
        }
        prepared.push({
          index,
          runId: descriptor.runId,
          nonce: descriptor.nonce,
          identity: { profileId: gpmItem.profile.profileId, profileName: gpmItem.profile.name, status: "stopped" },
          profileRef: gpmItem.profile,
          input: { ...input, profileName: gpmItem.profile.name, profileCreation: undefined, quantity: 1, maxParallelRegistrations: 1, autoArrangeProfileWindows: false }
        });
        continue;
      }
      if (!profileName || !outcome) {
        itemResults.set(index, failedBatchItem(
          index,
          descriptor.runId,
          profileName,
          "Quick Create did not return a matching registration profile outcome.",
          "PROFILE_CREATION_RESULT_INVALID"
        ));
        continue;
      }
      if (!isConfirmedRegistrationProfileOutcome(outcome)) {
        itemResults.set(index, failedBatchItem(
          index,
          descriptor.runId,
          profileName,
          `Profile ${profileName} was submitted, but GoLogin did not confirm one exact persistent profile row.`,
          outcome.errorCode ?? "PROFILE_CREATION_UNCONFIRMED"
        ));
        continue;
      }
      const identity: VerifiedProfileIdentity = {
        profileId: outcome.confirmedProfileId!,
        profileName,
        status: "stopped"
      };
      await logger.write({
        action: "registration:profile-created",
        profile: profileName,
        status: "success",
        message: "Fresh exact profile identity was reused from the batch confirmation",
        details: {
          batchId,
          index,
          proxyMode: input.profileCreation?.proxyMode,
          rowConfirmed: outcome.rowConfirmed,
          runtimeRevalidatedAtRun: true
        }
      });
      prepared.push({
        index,
        runId: descriptor.runId,
        nonce: descriptor.nonce,
        identity,
        input: {
          ...input,
          profileName,
          profileCreation: undefined,
          quantity: 1,
          maxParallelRegistrations: 1,
          autoArrangeProfileWindows: false
        }
      });
    }

    await logger.write({
      action: "registration:batch-profiles-ready",
      status: prepared.length > 0 ? "success" : "failed",
      message: `${prepared.length} of ${quantity} registration profile(s) were fully created and confirmed stopped before any Run dispatch`,
      details: {
        batchId,
        quantity,
        preparedProfiles: prepared.length,
        failedProfiles: quantity - prepared.length,
        profileCreationElapsedMs: Date.now() - profileCreationStartedAt
      }
    });

    if (gpmCreation) {
      // GPM starts can take much longer than the API response suggests. Each
      // registration lease begins only when its worker gets a launch slot, so
      // a large batch cannot spend its whole lease waiting for other Starts.
      const acquireGpmLaunch = createAsyncSemaphore(2);
      const createEmailOrder = createBatchRegistrationEmailOrderFactory({
        provider: resolveRegistrationEmailProvider(input.emailProvider)
      });
      let placementCompletion: Promise<void> | undefined;
      if (autoArrangeProfileWindows && prepared.length > 0) {
        const environment = await placementEnvironmentPromise;
        if (environment?.scan) {
          try {
            const plan = calculateWindowProfilePlacementPlan(
              prepared.map((item) => item.identity.profileName),
              windowColumns,
              environment.scan.monitors,
              0
            );
            placementCompletion = watchAndPlaceProfileWindows(plan, {
              timeoutMs: 90_000,
              stableForMs: 1_000,
              signal
            }).then(async (result) => {
              await logger.write({
                action: "registration:windows-placed-live",
                status: result.ok ? "success" : "warning",
                message: result.ok ? "GPM registration windows reached their planned slots" : "Some GPM registration windows did not reach their slots in time",
                details: { batchId, browserProvider, placed: result.slots.filter((slot) => slot.placed).length, expected: plan.slots.length }
              });
            }).catch(async (error: unknown) => {
              await logger.write({
                action: "registration:windows-placed-live",
                status: "warning",
                message: `GPM registration window placement failed: ${error instanceof Error ? error.message : String(error)}`,
                details: { batchId, browserProvider }
              });
            });
          } catch (error) {
            await logger.write({
              action: "registration:window-arrange-plan",
              status: "warning",
              message: `GPM registration window placement could not be planned: ${error instanceof Error ? error.message : String(error)}`,
              details: { batchId, browserProvider }
            });
          }
        }
      }
      const workerResults = await runWorkerPool({
        items: prepared,
        maxParallel,
        signal,
        worker: async (item) => {
          const releaseGpmLaunch = await acquireGpmLaunch(signal);
          const profile = item.profileRef!;
          const startupUrl = descriptors[item.index]!.startupUrl;
          let startupRestored = false;
          const restoreStartupUrl = async () => {
            if (startupRestored) return;
            await gpmCreation.provider.updateProfile(profile.profileId, { startup_urls: REGISTRATION_START_URL });
            startupRestored = true;
          };
          try {
            signal?.throwIfAborted();
            const result = await runPreparedRegistrationFlow({
              input: item.input,
              settings,
              logger,
              signal,
              bridge,
              persistentBridge,
              browserProvider,
              runId: item.runId,
              nonce: item.nonce,
              identity: item.identity,
              createEmailOrder,
              restoreStartupUrl,
              startProfileRun: async (_profileName, recoveryRemainingMs) => {
                try {
                  return await startGpmRegistrationProfile(
                    gpmCreation.provider, profile, startupUrl, bridge, item.nonce, logger, signal,
                    { recoveryTimeoutMs: recoveryRemainingMs, onStartAttempted: releaseGpmLaunch }
                  );
                } finally {
                  releaseGpmLaunch();
                }
              }
            });
            return itemFromJobResult(item.index, item.runId, result);
          } catch (error) {
            await restoreStartupUrl().catch(() => undefined);
            throw error;
          } finally {
            releaseGpmLaunch();
          }
        }
      });
      for (const result of workerResults) {
        const item = prepared[result.index]!;
        item.input.password = "";
        if (result.status === "fulfilled" && result.value) {
          itemResults.set(item.index, result.value);
        } else {
          itemResults.set(item.index, result.status === "stopped"
            ? stoppedBatchItem(item.index, item.runId, item.identity.profileName)
            : failedBatchItem(
                item.index,
                item.runId,
                item.identity.profileName,
                result.reason instanceof Error ? result.reason.message : "GPM registration worker failed.",
                result.reason && typeof result.reason === "object" && "code" in result.reason
                  ? String(result.reason.code) : "REGISTRATION_WORKER_FAILED"
              ));
        }
      }
      if (placementCompletion) await placementCompletion;
      const orderedResults = Array.from({ length: quantity }, (_, index) =>
        itemResults.get(index) ?? stoppedBatchItem(index, descriptors[index]!.runId, profiles[index])
      );
      const batch = summarizeBatchResult({
        total: quantity,
        profiles,
        results: orderedResults,
        windowColumns,
        autoArrangeProfileWindows,
        aborted: signal?.aborted
      });
      await logger.write({
        action: "registration:batch-complete",
        status: batch.status === "success" ? "success" : "warning",
        message: batch.message,
        details: { batchId, browserProvider, total: batch.total, success: batch.success, partial: batch.partial, failed: batch.failed, stopped: batch.stopped }
      });
      return batch;
    }

    const withGoLoginUi = createAsyncMutex();
    const createEmailOrder = createBatchRegistrationEmailOrderFactory({
      provider: resolveRegistrationEmailProvider(input.emailProvider)
    });
    const startSearchMemo = createProfileSearchMemo();
    const startedProfiles = new Set<string>();

    const preparedWithRuntime: Array<typeof prepared[number] & {
      runtime: PreparedRegistrationFlowRuntime;
    }> = [];
    for (const item of prepared) {
      try {
        preparedWithRuntime.push({
          ...item,
          runtime: prepareRegistrationFlowRuntime({
            input: item.input,
            logger,
            bridge,
            nonce: item.nonce,
            runId: item.runId,
            identity: item.identity,
            browserProvider
          })
        });
      } catch (error) {
        item.input.password = "";
        itemResults.set(item.index, failedBatchItem(
          item.index,
          item.runId,
          item.identity.profileName,
          error instanceof Error ? error.message : String(error),
          "REGISTRATION_WORKER_PREPARATION_FAILED"
        ));
      }
    }

    await bridge.start();
    const placementProfiles = preparedWithRuntime.map((item) => item.identity.profileName);
    const windowKeyword = registrationWindowKeyword(placementProfiles);
    let placementPlan: WindowProfilePlacementPlan | undefined;
    let placementWatcher: Promise<WindowProfilePlacementResult | undefined> | undefined;
    const placementAbortController = new AbortController();
    const placementSignal = signal
      ? AbortSignal.any([signal, placementAbortController.signal])
      : placementAbortController.signal;
    if (autoArrangeProfileWindows && placementProfiles.length > 0) {
      const environment = await placementEnvironmentPromise;
      if (environment?.scan) {
        try {
          placementPlan = calculateWindowProfilePlacementPlan(
            placementProfiles,
            windowColumns,
            environment.scan.monitors,
            0
          );
          await logger.write({
            action: "registration:window-arrange-plan",
            status: "planned",
            message: `Precomputed ${placementPlan.slots.length} final browser slot(s) with ${windowColumns} column(s) before any Run dispatch`,
            details: {
              batchId,
              quantity,
              preparedProfiles: placementProfiles.length,
              windowColumns,
              rows: placementPlan.rows,
              monitor: placementPlan.monitor.deviceName,
              workingArea: placementPlan.monitor.workingArea,
              slots: placementPlan.slots.map(({ profileName, index, left, top, width, height }) => ({
                profileName,
                index,
                left,
                top,
                width,
                height
              })),
              keyword: windowKeyword,
              autoArrangeProfileWindows,
              independentOfGlobalAutoArrangePause: true
            }
          });
          const watcherStartedAt = Date.now();
          placementWatcher = watchAndPlaceProfileWindows(placementPlan, {
            timeoutMs: 45_000,
            stableForMs: 1_500,
            signal: placementSignal
          }).then(async (result) => {
            await logger.write({
              action: "registration:windows-placed-live",
              status: result.ok ? "success" : "warning",
              message: result.ok
                ? "Every registration browser was moved into its precomputed final slot as it appeared"
                : "One or more registration browsers did not reach their precomputed slot before the live placement timeout",
              details: {
                batchId,
                columns: windowColumns,
                rows: placementPlan?.rows,
                elapsedMs: result.elapsedMs,
                stableForMs: result.stableForMs,
                watcherElapsedMs: Date.now() - watcherStartedAt,
                outcomes: result.slots.map(({ profileName, index, placed, firstPlacedAtMs, actual }) => ({
                  profileName,
                  index,
                  placed,
                  firstPlacedAtMs,
                  actual
                }))
              }
            });
            return result;
          }, async (error: unknown) => {
            await logger.write({
              action: "registration:windows-placed-live",
              status: "warning",
              message: `Live registration window placement failed: ${error instanceof Error ? error.message : String(error)}`,
              details: {
                batchId,
                columns: windowColumns,
                watcherElapsedMs: Date.now() - watcherStartedAt
              }
            });
            return undefined;
          });
        } catch (error) {
          await logger.write({
            action: "registration:window-arrange-plan",
            status: "warning",
            message: `Registration window placement could not be precomputed: ${error instanceof Error ? error.message : String(error)}`,
            details: { batchId, quantity, windowColumns, keyword: windowKeyword }
          });
        }
      } else {
        await logger.write({
          action: "registration:window-arrange-plan",
          status: "warning",
          message: `Registration monitor discovery failed before Run: ${environment?.error ?? "unknown error"}`,
          details: { batchId, quantity, windowColumns, keyword: windowKeyword }
        });
      }
    } else {
      await logger.write({
        action: "registration:window-arrange-plan",
        status: "warning",
        message: autoArrangeProfileWindows
          ? "No runnable registration profile was available for window placement"
          : "Registration window arrange is disabled for this batch",
        details: {
          batchId,
          quantity,
          preparedProfiles: placementProfiles.length,
          windowColumns,
          keyword: windowKeyword,
          autoArrangeProfileWindows
        }
      });
    }

    const profileStartBarrierStartedAt = Date.now();
    const startOne = async (item: typeof preparedWithRuntime[number]) => {
      signal?.throwIfAborted();
      const profileName = item.identity.profileName;
      const dispatch = await requestRegistrationProfileStartWithRetry({
            page: page ?? (() => { throw new Error("GoLogin registration page is unavailable."); })(),
            profileName,
            profileId: item.identity.profileId,
            settings,
            logger,
            nonce: item.nonce,
            searchMemo: startSearchMemo,
            withGoLoginUi,
            signal
          });
      if (dispatch.status !== "requested" || dispatch.profileId !== item.identity.profileId) {
        throw Object.assign(new Error(`${browserProvider === "gpm" ? "GPM Start" : "GoLogin Run"} was not accepted for exact profile ${profileName}.`), {
          code: dispatch.errorCode
            ?? (dispatch.status === "already_running" ? "PROFILE_ALREADY_RUNNING" : "PROFILE_START_FAILED")
        });
      }
      item.runtime.ownedStart = {
        identity: { ...item.identity, status: "running" },
        operationToken: item.runId,
        startedByOperation: true
      };
      pushHistory(item.runtime.history, "BROWSER_READY", `${browserProvider}_run_dispatched_for_exact_profile`);
      startedProfiles.add(profileName);
      await logger.write({
        action: "registration:profile-started",
        profile: profileName,
        status: "success",
        message: "Run was dispatched after the entire registration profile batch was created",
        details: {
          batchId,
          browserProvider,
          profileId: item.identity.profileId,
          nonceMasked: maskNonce(item.nonce),
          dispatchElapsedMs: dispatch.lookupElapsedMs,
          searchSkipReason: dispatch.searchResolution?.reason
        }
      });
      return item;
    };
    const startResults = await Promise.allSettled(preparedWithRuntime.map(startOne));

    const runnable: typeof preparedWithRuntime = [];
    for (const [startIndex, result] of startResults.entries()) {
      const item = preparedWithRuntime[startIndex]!;
      if (result.status === "fulfilled") {
        runnable.push(result.value);
        continue;
      }
      if (item.runtime.ownedStart) {
        await logRegistrationProfileLeftOpen(
          logger,
          item.identity.profileName,
          "start_barrier_rejected"
        );
      }
      bridge.clearNonce(item.nonce);
      await disposeRegistrationFlowRuntime(item.runtime, bridge);
      item.input.password = "";
      itemResults.set(item.index, failedBatchItem(
        item.index,
        item.runId,
        item.identity.profileName,
        result.reason instanceof Error ? result.reason.message : "Registration profile start failed.",
        result.reason && typeof result.reason === "object" && "code" in result.reason
          ? String(result.reason.code)
          : "PROFILE_START_FAILED"
      ));
    }

    await logger.write({
      action: "registration:batch-start-barrier-complete",
      status: runnable.length > 0 ? "success" : "failed",
      message: `${runnable.length} registration browser(s) were started only after profile creation completed; worker processing may now begin`,
      details: {
        batchId,
        preparedProfiles: preparedWithRuntime.length,
        startedProfiles: runnable.length,
        failedStarts: preparedWithRuntime.length - runnable.length,
        maxParallel,
        profileStartElapsedMs: Date.now() - profileStartBarrierStartedAt
      }
    });

    if (startedProfiles.size < 1) placementAbortController.abort(new Error("No registration browser was started."));
    const placementCompletion = startedProfiles.size > 0 && autoArrangeProfileWindows
      ? (async () => {
          const liveResult = placementWatcher ? await placementWatcher : undefined;
          if (liveResult?.ok) return;
          const fallbackStartedAt = Date.now();
          try {
            if (!placementPlan) throw new Error("No exact profile placement plan is available for retry.");
            const retried = await watchAndPlaceProfileWindows(placementPlan, {
              timeoutMs: 15_000,
              stableForMs: 1_000,
              signal: placementSignal
            });
            await logger.write({
              action: "registration:windows-arranged-fallback",
              status: retried.ok ? "success" : "warning",
              message: "Retried exact per-profile placement after the live watcher was incomplete",
              details: {
                batchId,
                expectedWindowCount: startedProfiles.size,
                placedWindowCount: retried.slots.filter((slot) => slot.placed).length,
                columns: windowColumns,
                keyword: windowKeyword,
                arrangeElapsedMs: Date.now() - fallbackStartedAt
              }
            });
          } catch (error) {
            await logger.write({
              action: "registration:windows-arranged-fallback",
              status: "warning",
              message: `Registration fallback window arrange failed: ${error instanceof Error ? error.message : String(error)}`,
              details: {
                batchId,
                expectedWindowCount: startedProfiles.size,
                arrangeElapsedMs: Date.now() - fallbackStartedAt
              }
            });
          }
        })()
      : placementWatcher?.then(() => undefined);

    const workerResults = await runWorkerPool({
      items: runnable,
      maxParallel,
      signal,
      worker: async (item) => {
        signal?.throwIfAborted();
        const result = await runPreparedRegistrationFlow({
          input: item.input,
          settings,
          logger,
          signal,
          bridge,
          persistentBridge,
          page,
          browserProvider,
          runId: item.runId,
          nonce: item.nonce,
          identity: item.identity,
          runtime: item.runtime,
          withGoLoginUi,
          createEmailOrder
        });
        return itemFromJobResult(item.index, item.runId, result);
      }
    });

    for (const result of workerResults) {
      const item = runnable[result.index]!;
      item.input.password = "";
      if (result.status === "fulfilled" && result.value) {
        itemResults.set(item.index, result.value);
      } else if (result.status === "stopped") {
        if (!item.runtime.disposed) {
          if (item.runtime.ownedStart) {
            await logRegistrationProfileLeftOpen(
              logger,
              item.identity.profileName,
              "worker_stopped"
            );
          }
          bridge.clearNonce(item.nonce);
          await disposeRegistrationFlowRuntime(item.runtime, bridge);
        }
        itemResults.set(item.index, stoppedBatchItem(item.index, item.runId, item.identity.profileName));
      } else {
        if (!item.runtime.disposed) {
          if (item.runtime.ownedStart) {
            await logRegistrationProfileLeftOpen(
              logger,
              item.identity.profileName,
              "worker_rejected"
            );
          }
          bridge.clearNonce(item.nonce);
          await disposeRegistrationFlowRuntime(item.runtime, bridge);
        }
        itemResults.set(item.index, failedBatchItem(
          item.index,
          item.runId,
          item.identity.profileName,
          result.reason instanceof Error ? result.reason.message : "Registration worker failed before completion.",
          result.reason && typeof result.reason === "object" && "code" in result.reason
            ? String(result.reason.code)
            : "REGISTRATION_WORKER_FAILED"
        ));
      }
    }

    if (placementCompletion) await placementCompletion;
    const orderedResults = Array.from({ length: quantity }, (_, index) =>
      itemResults.get(index) ?? stoppedBatchItem(index, descriptors[index]!.runId, profiles[index])
    );
    const batch = summarizeBatchResult({
      total: quantity,
      profiles,
      results: orderedResults,
      windowColumns,
      autoArrangeProfileWindows,
      aborted: signal?.aborted
    });
    await logger.write({
      action: "registration:batch-complete",
      status: batch.status === "success" ? "success" : "warning",
      message: batch.message,
      details: {
        batchId,
        total: batch.total,
        success: batch.success,
        partial: batch.partial,
        failed: batch.failed,
        stopped: batch.stopped,
        windowColumns,
        autoArrangeProfileWindows
      }
    });
    return batch;
  } finally {
    if (!persistentBridge) await bridge.stop().catch(() => undefined);
  }
}

export async function runChatGptRegistration(
  input: ChatGptRegistrationInput,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal
): Promise<ChatGptRegistrationJobResult | ChatGptRegistrationBatchJobResult> {
  try {
    const quantity = normalizedRegistrationQuantity(input);
    return quantity > 1
      ? await runBatchChatGptRegistrationCore(input, settings, logger, signal)
      : await runSingleChatGptRegistrationCore(input, settings, logger, signal);
  } catch (error) {
    await logger.write({
      action: "registration:orchestration-failed",
      profile: input.profileName?.trim() || undefined,
      status: "failed",
      message: "Registration orchestration stopped without blind retry",
      details: {
        errorCategory: error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "REGISTRATION_ORCHESTRATION_FAILED",
        error: error instanceof Error ? error.message : String(error)
      }
    }).catch(() => undefined);
    throw error;
  } finally {
    input.password = "";
    if (input.profileCreation) input.profileCreation.pastedProxyText = "";
  }
}
