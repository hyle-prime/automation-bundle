import { safeLoginReason } from "./autoCreateEvidence.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { setTimeout as placementDelay } from "node:timers/promises";
import { inspectStartupProfile, inspectProfileEvidence, isBrowserIdentity, browserIdentity, sameBrowser, inspectOwnedProfileProcess } from "./autoCreateProcessOwnership.js";
import { createLoginUiHandoff } from './chatgptLoginUiHandoff.js';
import type { Page } from "playwright";
import { setCreationActionContext } from "../gologin/creationActionTrace.js";
import {
  requestProfileStart,
  ProfileStartClickError,
  readVerifiedProfileIdentity,
  startProfile,
  stopProfile,
  stopSelectedVerifiedProfile,
  type ProfileStartDispatch
} from "../gologin/profileRuntime.js";
import { createProfileSearchMemo } from "../gologin/selectors.js";
import { startTiming, type TimingOptions } from "./autoCreateTiming.js";
import type { Logger, LogStatus } from "../utils/logger.js";
import { abortableDelay } from "../utils/retry.js";
import { chatGptLoginManualAction, helperMismatchMessage } from "./chatgptLoginManualAction.js";
import {
  CHATGPT_LOGIN_JOB_TIMEOUT_MS,
  ChatGptExtensionBridge,
  EXPECTED_CHATGPT_HELPER_VERSION,
  chatGptStartupUrl,
  maskNonce,
  nativeAuthFailureFields,
  type ChatGptExtensionEvent
} from "./chatgptExtensionBridge.js";
import {
  acquirePersistentChatGptBridge,
  supportsPersistentChatGptBridgeRuntime
} from "./chatgptExtensionBridgeRuntime.js";
import {
  calculateWindowProfilePlacementPlan,
  scanWindowProfiles,
  watchAndPlaceProfileWindows,
  type WindowProfilePlacementPlan,
  type WindowProfilePlacementResult
} from "./windowArrangerService.js";
import type {
  ChatGptAccountInput,
  ChatGptAutoLoginOptions,
  ChatGptLoginBatchResult,
  ChatGptLoginJobStatus,
  ChatGptLoginResult,
  ChatGptLoginState,
  CreatedProfileSummary
} from "./chatgptLoginTypes.js";
import type { RuntimeSettings } from "./types.js";
import { runWorkerPool, type WorkerPoolItemResult } from "./workerPool.js";

const PROFILE_START_RECONCILIATION_WINDOW_MS = 20_000;
const CHATGPT_HELPER_DISPATCH_RECONCILIATION_MS = 5_000;
const CHATGPT_HELPER_START_GRACE_MS = 60_000;
const CHATGPT_HELPER_START_TIMEOUT_MS = 240_000;
const execFileAsync = promisify(execFile);
// Keep a generation tombstone for each profile so an older delayed dispatch
// cannot reclaim it after a newer login has already finished.
export class LoginProfileFence {
  private sequence = 0;
  private readonly operations = new Map<string, number>();
  private readonly owners = new Map<string, { nonce: string; generation: number }>();

  begin(nonces: string[]): void {
    const generation = ++this.sequence;
    for (const nonce of nonces) this.operations.set(nonce, generation);
  }

  claim(profileId: string, nonce: string): void {
    const generation = this.operations.get(nonce);
    const previous = this.owners.get(profileId);
    if (generation !== undefined && (!previous || generation >= previous.generation)) {
      this.owners.set(profileId, { nonce, generation });
    }
  }

  isOwner(profileId: string, nonce: string): boolean {
    return this.operations.has(nonce) && this.owners.get(profileId)?.nonce === nonce;
  }

  end(nonces: string[]): void {
    for (const nonce of nonces) this.operations.delete(nonce);
  }
}
const activeLoginProfileOwners = new LoginProfileFence();

/** Fixed, privacy-safe error families for the auto-create JSONL. */
function loginBatchFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return "NON_ERROR";
  if (error.name === "AbortError") return "ABORTED";
  const code = nativeAuthFailureFields(error)?.authCode ?? (error as NodeJS.ErrnoException).code;
  if (code === "EPERM") return "ERRNO_EPERM";
  if (code === "EACCES") return "ERRNO_EACCES";
  if (code === "ENOENT") return "ERRNO_ENOENT";
  if (code === "EBUSY") return "ERRNO_EBUSY";
  if (code === "EEXIST") return "ERRNO_EEXIST";
  if (code === "EMFILE") return "ERRNO_EMFILE";
  if (code === "ENOSPC") return "ERRNO_ENOSPC";
  if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) return "ERRNO_OTHER";
  if (error.message === "No local ChatGPT extension bridge port was available.") return "NO_BRIDGE_PORT";
  if (error.message === "Failed to initialize authenticated native bridge transport.") return "NATIVE_AUTH_INIT";
  if (error.name === "TypeError") return "TYPE_ERROR";
  if (error.name === "RangeError") return "RANGE_ERROR";
  return "ERROR";
}

export function isChatGptHelperStartupEvent(event: ChatGptExtensionEvent): boolean {
  // Terminal/version-mismatch results must also release the startup watchdog.
  return event.type === "result" || event.status === "extension_not_reloaded"
    || (event.type === "hello" || event.type === "state")
      && event.helperVersion === EXPECTED_CHATGPT_HELPER_VERSION;
}

/** Stronger than startup-watchdog evidence: only a live current helper can
 * prove that an ambiguous Run click actually opened this exact job. */
export function isChatGptHelperDispatchEvidenceEvent(
  event: ChatGptExtensionEvent,
  expected?: { nonce: string; profileName: string }
): boolean {
  return (!expected || event.nonce === expected.nonce && event.profileName === expected.profileName)
    && (event.type === "hello" || event.type === "state")
    && event.helperVersion === EXPECTED_CHATGPT_HELPER_VERSION;
}

export async function reconcileProfileStartDispatchWithHelper({
  result, profile, profileId, isHelperReady, waitForHelper, verifyRunning, signal
}: {
  result: WorkerPoolItemResult<ProfileStartDispatch>;
  profile: string;
  profileId?: string;
  isHelperReady: () => boolean;
  waitForHelper: () => Promise<boolean>;
  verifyRunning?: () => Promise<{ profileName: string; profileId: string; status: string } | undefined>;
  signal?: AbortSignal;
}): Promise<{ result: WorkerPoolItemResult<ProfileStartDispatch>; reason?: "helper_confirmed" | "runtime_confirmed" }> {
  const alreadyDispatched = result.status === "fulfilled" && result.value?.status !== "unavailable";
  if (alreadyDispatched || result.status === "stopped" || signal?.aborted) return { result };
  const notNeeded = Boolean(profileId) && result.status === "fulfilled"
    && result.value?.errorCode === "PROFILE_START_NOT_NEEDED"
    && result.value.profile === profile && result.value.profileId === profileId;
  const clickAmbiguous = result.status === "rejected" && result.reason instanceof ProfileStartClickError
    && Boolean(profileId) && result.reason.profileName === profile && result.reason.profileId === profileId;
  if (!notNeeded && !clickAmbiguous) return { result };
  const ready = isHelperReady() || await waitForHelper().catch(() => false);
  if (signal?.aborted) return { result };
  let reason: "helper_confirmed" | "runtime_confirmed" | undefined = ready ? "helper_confirmed" : undefined;
  if (!reason && isHelperReady()) reason = "helper_confirmed";
  if (!reason && clickAmbiguous && verifyRunning) {
    const identity = await verifyRunning().catch(() => undefined);
    if (signal?.aborted) return { result };
    if (isHelperReady()) {
      reason = "helper_confirmed";
    } else if (identity?.profileName === profile && identity.profileId === profileId && identity.status === "running") {
      reason = "runtime_confirmed";
    }
  }
  if (!reason) return { result };
  return {
    result: { index: result.index, status: "fulfilled",
      value: { profile, profileId, status: "already_running" } },
    reason
  };
}

export class ChatGptHelperStartupError extends Error {
  constructor(readonly code: "PROFILE_START_FAILED" | "PROFILE_START_IDENTITY_UNAVAILABLE" | "CHATGPT_EXTENSION_NOT_READY") {
    super({
      PROFILE_START_FAILED: "Profile did not remain running before the login helper connected.",
      PROFILE_START_IDENTITY_UNAVAILABLE: "Exact profile identity could not be verified during startup recovery.",
      CHATGPT_EXTENSION_NOT_READY: "Profile is running but the login helper did not connect within the startup deadline."
    }[code]);
    this.name = "ChatGptHelperStartupError";
  }
}

export function autoCreateStartupFailureStatus(error: unknown): "proxy_or_page_slow" | "failed" {
  return error instanceof ChatGptHelperStartupError && error.code === "PROFILE_START_FAILED"
    ? "proxy_or_page_slow" : "failed";
}

/** Startup is bounded independently of the much longer authentication deadline.
 * reconcile owns a short UI lock, checks fresh identity and readiness again,
 * and may retry Run once only when the exact profile is stopped. */
export async function monitorChatGptHelperStartup({
  isReady, reconcile, startedAt, signal, now = Date.now,
  wait = abortableDelay, firstGraceMs = CHATGPT_HELPER_START_GRACE_MS,
  startupTimeoutMs = CHATGPT_HELPER_START_TIMEOUT_MS
}: {
  isReady: () => boolean;
  reconcile: (allowStoppedRetry: boolean) => Promise<"running" | "stopped" | "unknown" | "ready">;
  startedAt: number;
  signal?: AbortSignal;
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  firstGraceMs?: number;
  startupTimeoutMs?: number;
}): Promise<void> {
  const waitUntil = async (deadline: number) => {
    while (!isReady() && now() < deadline) {
      signal?.throwIfAborted();
      await wait(Math.min(250, deadline - now()), signal);
    }
    signal?.throwIfAborted();
  };
  await waitUntil(startedAt + Math.min(firstGraceMs, startupTimeoutMs));
  if (isReady()) return;
  const deadline = startedAt + startupTimeoutMs;
  const initial = await reconcile(now() < deadline);
  signal?.throwIfAborted();
  if (isReady() || initial === "ready") return;
  await waitUntil(deadline);
  if (isReady()) return;
  const final = await reconcile(false);
  signal?.throwIfAborted();
  if (isReady() || final === "ready") return;
  throw new ChatGptHelperStartupError(final === "running" ? "CHATGPT_EXTENSION_NOT_READY" : "PROFILE_START_FAILED");
}

type ValidationScenario = NonNullable<ChatGptAutoLoginOptions["validationScenario"]>;

function createAsyncMutex(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail = Promise.resolve();
  return async (task) => {
    const previous = tail.catch(() => undefined);
    let release!: () => void;
    tail = previous.then(() => new Promise<void>((resolve) => {
      release = resolve;
    }));
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

export async function dispatchProfileStartRequests<TInput, TOutput>({
  items,
  request,
  signal,
  shouldRetry,
  retryWindowMs = 0,
  maxRetryRounds = 24,
  retryDelayMs = 0,
  now = Date.now
}: {
  items: TInput[];
  request: (item: TInput, index: number, signal?: AbortSignal, attemptNumber?: number) => Promise<TOutput>;
  signal?: AbortSignal;
  shouldRetry?: (result: WorkerPoolItemResult<TOutput>) => boolean;
  retryWindowMs?: number;
  maxRetryRounds?: number;
  retryDelayMs?: number;
  now?: () => number;
}): Promise<Array<WorkerPoolItemResult<TOutput>>> {
  // GoLogin has one UI surface, so clicks remain serialized. The request
  // itself returns immediately after clicking Run and never waits for the
  // profile browser or login result before the next item is attempted.
  const results = await runWorkerPool({
    items,
    maxParallel: 1,
    worker: (item, index, workerSignal) => request(item, index, workerSignal, 1),
    signal
  });
  if (!shouldRetry || retryWindowMs <= 0 || signal?.aborted) return results;

  // Every profile receives its first Run attempt before any transient miss is
  // retried. This is a round-robin reconciliation pass: a slow virtual-table
  // refresh for profile A can never delay the first click attempt for B/C.
  // Optional bounded backoff gives a still-rendering exact row time to become
  // actionable; it never delays the first attempt for an independent item.
  // The global deadline and round cap bound every retry before any Run click.
  const deadline = now() + retryWindowMs;
  let retryRound = 0;
  let pending = results.filter(shouldRetry).map((result) => result.index);
  while (pending.length && retryRound < maxRetryRounds && now() < deadline) {
    retryRound += 1;
    const nextPending: number[] = [];
    for (const index of pending) {
      if (signal?.aborted || now() >= deadline) break;
      let result: WorkerPoolItemResult<TOutput>;
      try {
        result = {
          index,
          status: "fulfilled",
          value: await request(items[index]!, index, signal, retryRound + 1)
        };
      } catch (reason) {
        result = {
          index,
          status: signal?.aborted ? "stopped" : "rejected",
          reason
        };
      }
      results[index] = result;
      if (shouldRetry(result)) nextPending.push(index);
    }
    pending = nextPending;
    if (pending.length && retryDelayMs > 0 && now() < deadline) {
      await abortableDelay(Math.min(retryDelayMs, deadline - now()), signal);
    }
  }
  return results;
}

const RETRYABLE_PROFILE_START_ERROR_CODES = new Set([
  "PROFILE_NOT_FOUND",
  "PROFILE_ROW_DISCONNECTED",
  "PROFILE_RUNTIME_UNKNOWN",
  "RUN_CONTROL_UNAVAILABLE"
]);

export function shouldRetryProfileStartDispatch(
  result: WorkerPoolItemResult<ProfileStartDispatch>
): boolean {
  if (result.status === "fulfilled") {
    return result.value?.status === "unavailable" && result.value.retryable === true;
  }
  if (result.status !== "rejected") return false;
  const reason = result.reason;
  return Boolean(
    reason
    && typeof reason === "object"
    && "code" in reason
    && typeof reason.code === "string"
    && RETRYABLE_PROFILE_START_ERROR_CODES.has(reason.code)
  );
}

function holdStateForScenario(scenario?: ValidationScenario): string | undefined {
  if (scenario === "return-from-facebook") return "logged_out_home";
  if (scenario === "resume-password" || scenario === "stop-start-resume") return "password_step";
  if (scenario === "resume-totp") return "totp_step";
  return undefined;
}

function quotePowerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

async function navigateProfileBrowserWindow(profile: string, url: string): Promise<void> {
  const script = `
$ErrorActionPreference = 'Stop'
$ProfileName = ${quotePowerShellString(profile)}
$TargetUrl = ${quotePowerShellString(url)}
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class GlaWindowFocus {
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
Add-Type -AssemblyName System.Windows.Forms
$escaped = [regex]::Escape($ProfileName)
$windowProcesses = Get-Process -ErrorAction SilentlyContinue |
  Where-Object {
    $_.MainWindowHandle -ne 0 -and (
      $_.ProcessName -match '^(chrome|orbita|browser|gologin)' -or
      $_.MainWindowTitle -match $escaped -or
      $_.MainWindowTitle -match 'ChatGPT|OpenAI|Facebook'
    )
  } |
  Sort-Object StartTime -Descending
$process = $windowProcesses |
  Where-Object { $_.MainWindowTitle -match $escaped -or $_.MainWindowTitle -match "^$escaped\\s+-" } |
  Select-Object -First 1
if (-not $process) {
  $process = $windowProcesses |
    Where-Object { $_.ProcessName -match '^(chrome|orbita|browser)' } |
    Select-Object -First 1
}
if (-not $process) { throw "Profile browser window not found for $ProfileName" }
[GlaWindowFocus]::ShowWindow($process.MainWindowHandle, 9) | Out-Null
[GlaWindowFocus]::SetForegroundWindow($process.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 250
$oldClipboard = $null
try { $oldClipboard = [System.Windows.Forms.Clipboard]::GetText() } catch {}
[System.Windows.Forms.Clipboard]::SetText($TargetUrl)
[System.Windows.Forms.SendKeys]::SendWait('^l')
Start-Sleep -Milliseconds 120
[System.Windows.Forms.SendKeys]::SendWait('^v')
Start-Sleep -Milliseconds 120
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
Start-Sleep -Milliseconds 1500
if ($null -ne $oldClipboard) {
  try { [System.Windows.Forms.Clipboard]::SetText($oldClipboard) } catch {}
}
`;
  await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-STA",
    "-Command",
    script
  ], {
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 1024 * 512
  });
}

export function chatGptLoginWindowColumns(profileCount: number): 3 | 4 {
  if (!Number.isInteger(profileCount) || profileCount < 1) {
    throw new Error("At least one ChatGPT login profile is required for window placement.");
  }
  return profileCount <= 9 ? 3 : 4;
}

export function resolveLoginPlacementNames(
  createdProfileNames: string[], placementProfileNames?: string[]
): string[] {
  const names = placementProfileNames?.length ? placementProfileNames : createdProfileNames;
  const unique = [...new Set(names)];
  if (unique.length !== names.length || createdProfileNames.some((name) => !unique.includes(name))) {
    throw new Error("Window placement names must be unique and include every login profile.");
  }
  return unique;
}

export async function prepareLoginWindowPlacement(
  profileNames: string[],
  fixedRows?: number,
  fixedIndices?: Readonly<Record<string, number>>
): Promise<WindowProfilePlacementPlan> {
  const options = {
    keyword: "",
    maxPrimary: 200,
    gap: 0,
    sort: true,
    restore: true,
    timeoutMs: 30_000
  };
  const scan = await scanWindowProfiles(options);
  return calculateWindowProfilePlacementPlan(
    profileNames,
    chatGptLoginWindowColumns(profileNames.length),
    scan.monitors,
    0,
    fixedRows,
    fixedIndices
  );
}

export function verifiedLoginWindowPlacement(
  result: WindowProfilePlacementResult, expectedNames: string[]
): boolean {
  const expected = new Set(expectedNames);
  const actual = new Set(result.slots.map((slot) => slot.profileName));
  return expected.size === expectedNames.length && result.ok
    && result.slots.length === expectedNames.length && actual.size === expected.size
    && result.slots.every((slot) => expected.has(slot.profileName) && slot.placed);
}

/** A missing window blocks its own job, not already verified siblings.
 * Reject malformed/duplicate identities for the entire placement result. */
export function placedLoginProfileNames(result: WindowProfilePlacementResult, expectedNames: string[]): Set<string> {
  const expected = new Set(expectedNames);
  if (expected.size !== expectedNames.length || result.slots.length !== expected.size
    || new Set(result.slots.map(slot => slot.profileName)).size !== expected.size
    || result.slots.some(slot => !expected.has(slot.profileName))) {
    throw new Error("Window placement result does not match the exact login batch.");
  }
  return new Set(result.slots.filter(slot => slot.placed).map(slot => slot.profileName));
}

/** Admission failure belongs to this job; never throw across sibling jobs. */
export function releasePlacedLoginProfile(
  profileName: string, nonce: string, placed: Set<string>, release: (nonce: string) => boolean
): Error | undefined {
  if (!placed.has(profileName)) return new Error(`Window placement could not be verified for ${profileName}; other placed profiles continue.`);
  try {
    if (release(nonce)) return undefined;
  } catch { /* A lost job/bridge state cannot cancel siblings already admitted. */ }
  return new Error(`Login launch hold could not be released for ${profileName}; other placed profiles continue.`);
}

/** Capture terminal startup events immediately, but budget login time only after admission. */
export function createLoginAdmissionResultWaiter<T>({
  subscribe, predicate, timeoutMs, signal, timing, timingNow,
  scheduleTimeout = (callback, delay) => {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  }
}: TimingOptions & {
  subscribe: (listener: (event: T) => void) => () => void;
  predicate: (event: T) => boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  scheduleTimeout?: (callback: () => void, delay: number) => () => void;
}): { promise: Promise<T>; admit: () => void } {
  const observation = startTiming("login", { timing, timingNow });
  let resolve!: (event: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  let settled = false;
  let admitted = false;
  let unsubscribe = () => {};
  let cancelTimeout = () => {};
  const cleanup = () => {
    unsubscribe();
    cancelTimeout();
    signal?.removeEventListener("abort", onAbort);
  };
  const fail = (error: unknown, result: "deadline_exceeded" | "cancellation_requested") => {
    if (settled) return;
    settled = true;
    cleanup();
    reject(error);
    observation?.finish(result);
  };
  const onAbort = () => fail(signal?.reason ?? new Error("ChatGPT login result wait was aborted."), "cancellation_requested");
  if (signal?.aborted) onAbort();
  else {
    unsubscribe = subscribe((event) => {
      if (settled || !predicate(event)) return;
      settled = true;
      cleanup();
      resolve(event);
      observation?.finish("callback_received");
    });
    // A subscriber may synchronously deliver a buffered terminal startup event.
    if (settled) unsubscribe();
    else signal?.addEventListener("abort", onAbort, { once: true });
  }
  return { promise, admit: () => {
    if (settled || admitted) return;
    admitted = true;
    observation?.enter("callback");
    cancelTimeout = scheduleTimeout(() => fail(
      new Error("Timed out waiting for ChatGPT extension bridge event after login admission."), "deadline_exceeded"
    ), timeoutMs);
  } };
}

/** No authentication admission can start until exact window placement succeeds. */
export async function admitLoginBatchAfterArrangement<T>({
  arrange, admit, signal
}: {
  arrange?: () => Promise<void>;
  admit: () => Promise<T>;
  signal?: AbortSignal;
}): Promise<T> {
  signal?.throwIfAborted();
  if (arrange) await arrange();
  signal?.throwIfAborted();
  return admit();
}

async function runValidationScenarioController({
  scenario,
  bridge,
  nonce,
  profileName,
  endpointPort,
  goLoginPage,
  settings,
  logger,
  withGoLoginUi,
  signal
}: {
  scenario?: ValidationScenario;
  bridge: ChatGptExtensionBridge;
  nonce: string;
  profileName: string;
  endpointPort: number;
  goLoginPage: Page;
  settings: RuntimeSettings;
  logger: Logger;
  withGoLoginUi: <T>(task: () => Promise<T>) => Promise<T>;
  signal?: AbortSignal;
}): Promise<void> {
  const holdState = holdStateForScenario(scenario);
  if (!scenario || !holdState) return;

  await logger.write({
    action: `chatgpt:scenario_${scenario}`,
    profile: profileName,
    status: "started",
    message: `Waiting for extension to pause at ${holdState}`,
    details: { chatgptStatus: `scenario_${scenario}`, holdState, nonceMasked: maskNonce(nonce) }
  });

  await bridge.waitForEvent(
    (event) => event.nonce === nonce && event.notes === `validation_hold_${holdState}`,
    4 * 60_000,
    signal
  );

  await logger.write({
    action: `chatgpt:scenario_${scenario}`,
    profile: profileName,
    status: "started",
    message: `Extension paused at ${holdState}`,
    details: { chatgptStatus: `scenario_${scenario}`, holdState, phase: "hold_reached", nonceMasked: maskNonce(nonce) }
  });

  if (scenario === "return-from-facebook") {
    await navigateProfileBrowserWindow(profileName, "https://www.facebook.com");
    await logger.write({
      action: `chatgpt:scenario_${scenario}`,
      profile: profileName,
      status: "success",
      message: "Navigated profile browser to facebook.com without credential entry",
      details: { chatgptStatus: `scenario_${scenario}`, phase: "facebook" }
    });
    await abortableDelay(2500, signal);
    await navigateProfileBrowserWindow(profileName, chatGptStartupUrl(nonce, endpointPort, "https://chatgpt.com/"));
    bridge.releaseHold(nonce);
    await logger.write({
      action: `chatgpt:scenario_${scenario}`,
      profile: profileName,
      status: "success",
      message: "Returned profile browser to ChatGPT with the same nonce and released extension hold",
      details: { chatgptStatus: `scenario_${scenario}`, phase: "returned_to_chatgpt", nonceMasked: maskNonce(nonce) }
    });
    return;
  }

  const stopped = await withGoLoginUi(() => {
    setCreationActionContext(goLoginPage, { phase: "login", profile: profileName, attemptId: undefined });
    return stopProfile(goLoginPage, profileName, Math.max(90_000, settings.timeoutMs));
  });
  await logger.write({
    action: `chatgpt:scenario_${scenario}`,
    profile: profileName,
    status: stopped === "stopped" ? "success" : "warning",
    message: `Profile stop during ${holdState} returned ${stopped}`,
    details: { chatgptStatus: `scenario_${scenario}`, holdState, phase: "stopped", runtime: stopped }
  });
  const started = await withGoLoginUi(() => {
    setCreationActionContext(goLoginPage, { phase: "login", profile: profileName, attemptId: undefined });
    return startProfile(goLoginPage, profileName, Math.max(90_000, settings.timeoutMs));
  });
  await logger.write({
    action: `chatgpt:scenario_${scenario}`,
    profile: profileName,
    status: started === "running" ? "success" : "warning",
    message: `Profile restart during ${holdState} returned ${started}`,
    details: { chatgptStatus: `scenario_${scenario}`, holdState, phase: "restarted", runtime: started }
  });
  bridge.releaseHold(nonce);
  await logger.write({
    action: `chatgpt:scenario_${scenario}`,
    profile: profileName,
    status: "success",
    message: `Released extension hold after profile restart from ${holdState}`,
    details: { chatgptStatus: `scenario_${scenario}`, holdState, phase: "released", nonceMasked: maskNonce(nonce) }
  });
}

function failedResult(profile: string, account: ChatGptAccountInput, message: string, attempts = 1, reasonCode = "failed"): ChatGptLoginResult {
  return {
    profile,
    username: account.username,
    status: "failed",
    reasonCode,
    state: "unknown",
    attempts,
    proxyRotateUsed: false,
    message
  };
}

function proxyOrPageSlowResult(profile: string, account: ChatGptAccountInput, message: string): ChatGptLoginResult {
  return {
    profile,
    username: account.username,
    status: "proxy_or_page_slow",
    reasonCode: "proxy_or_page_slow",
    state: "proxy_or_page_slow",
    attempts: 1,
    proxyRotateUsed: false,
    message
  };
}

function stoppedResult(profile: string, account: ChatGptAccountInput, message = "Login stopped before completion."): ChatGptLoginResult {
  return {
    profile,
    username: account.username,
    status: "stopped",
    reasonCode: "stopped",
    state: "unknown",
    attempts: 0,
    proxyRotateUsed: false,
    message
  };
}

function statusFromEvent(event: ChatGptExtensionEvent): ChatGptLoginJobStatus {
  if (event.status) return event.status;
  if (event.type === "presence" || event.type === "beacon") return "chatgpt_tab_ready";
  if (event.type === "hello") return "chatgpt_tab_ready";
  if (event.type === "account_released") return event.state === "password_step" ? "filling_password" : "filling_email";
  if (event.type === "totp_released") return "filling_totp";
  if (event.type === "automation_receipt") return event.state === "password_step"
    ? "filling_password"
    : event.state === "totp_step"
      ? "filling_totp"
      : "filling_email";
  if (event.type === "denied") return "failed";
  if (event.state === "logged_in") return event.type === "result" ? "login_success" : "chatgpt_tab_ready";
  if (event.state === "offer_prompt") return "claim_offer_waiting_for_user";
  if (event.state === "manual_action_required") return "manual_action_required";
  if (event.state === "offer_missing") return "offer_missing";
  if (event.state === "invalid_credentials") return "invalid_credentials";
  if (event.state === "invalid_totp") return "invalid_totp";
  if (event.state === "proxy_or_page_slow") return "proxy_or_page_slow";
  return "chatgpt_tab_ready";
}

/** A fixed, value-free lifecycle marker for diagnosing a stalled login. */
export function autoCreateLoginDiagnosticStage(event: Pick<ChatGptExtensionEvent, "type" | "state" | "notes">): string | undefined {
  // The watchdog emits this before rechecking the document. It can still cancel.
  if (event.type === "state" && event.state === "unknown") {
    switch (event.notes) {
      case "login_url_stall_reload_1": return "login_reload_planned_1";
      case "login_url_stall_reload_2": return "login_reload_planned_2";
      case "login_url_stall_reload_3": return "login_reload_planned_3";
    }
  }
  if (["noi_rotation_requested", "noi_rotation_applied", "noi_rotation_receipt_unconfirmed", "offer_rotations_exhausted"].includes(event.notes ?? "")) return event.notes;
  if (event.notes === "auto_create_payment_success") return "success_payment_observed";
  if (event.type === "state" && /^noi_rotation_(?:RUNTIME_ERROR|INVALID_INPUT|STALE_SESSION|APP_NOT_READY|NOT_PAIRED|UNKNOWN|PENDING|BUSY|PROFILE_RATE_LIMIT|OTHER)$/.test(event.notes ?? "")) return event.notes;
  if (event.notes === "auto_create_offer_gate_upgrade") return "offer_upgrade";
  if (event.notes === "auto_create_offer_gate_unconfirmed" || event.state === "offer_missing") return "offer_unconfirmed";
  if (event.notes?.startsWith("validation_hold_")) return "validation_hold";
  if (event.type === "denied") return "bridge_denied";
  if (event.type === "presence" || event.type === "hello") return "helper_connected";
  if (event.type === "account_released") return "credentials_released";
  if (event.type === "automation_receipt") {
    if (event.state === "email_step") return "email_submit_dispatched";
    if (event.state === "password_step") return "password_submit_dispatched";
    if (event.state === "totp_step") return "totp_submit_dispatched";
    return undefined;
  }
  switch (event.state) {
    case "email_step": return "email_form_detected";
    case "email_verification_step": return "email_verification";
    case "password_step": return "password_form_detected";
    case "totp_step": return "totp_form_detected";
    case "logged_in": return event.type === "result" ? "login_completed" : undefined;
    case "proxy_or_page_slow": return event.type === "result" ? "login_timeout_or_page_slow" : "login_page_slow_observed";
    case "invalid_credentials": return "login_invalid_credentials";
    case "invalid_totp": return "login_invalid_totp";
    case "manual_action_required": return "login_manual_action";
    default: return undefined;
  }
}

/** Fence only jobs actually registered by this batch; abort is synchronous so
 * a pending route verifier cannot release credentials while cleanup waits. */
export function attachLoginJobAbort(signal: AbortSignal | undefined,
  clearNonce: (nonce: string) => void, registered: Set<string>): () => void {
  const abort = () => { for (const nonce of registered) clearNonce(nonce); };
  if (signal?.aborted) { abort(); signal.throwIfAborted(); }
  signal?.addEventListener("abort", abort, { once: true });
  return () => signal?.removeEventListener("abort", abort);
}

export async function waitForPlacementProcess(
  observe: () => Promise<Awaited<ReturnType<typeof inspectProfileEvidence>>>,
  allowed: () => boolean, signal: AbortSignal, timeoutMs = 25_000,
  pause = async (ms: number) => { await placementDelay(ms, undefined, { signal }); }
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    if (!allowed()) throw new Error("PLACEMENT_OWNER_CHANGED");
    const evidence = await observe();
    signal.throwIfAborted();
    if (!allowed()) throw new Error("PLACEMENT_OWNER_CHANGED");
    // Run acknowledges a click before Windows publishes the browser process.
    // An unreadable command line can be transient while Windows starts a browser.
    // Retry only with fresh complete inventories and retain the ownership fence.
    // Ambiguous or conflicting identities still fail immediately.
    const pending = evidence.state === "stopped" ||
      (evidence.state === "unknown" && ((evidence.reason === "UNCONFIRMED" && !evidence.retryReason) ||
        evidence.reason === "BROWSER_COMMAND_UNAVAILABLE"));
    if (!pending) return evidence;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (evidence.state === "unknown" && evidence.reason === "BROWSER_COMMAND_UNAVAILABLE") return evidence;
      throw new Error("PLACEMENT_PROCESS_TIMEOUT");
    }
    await pause(Math.min(350, remaining));
  }
}

export async function bindAutoCreatePlacement(input: {
  name: string; profileId?: string; dispatchId?: string; allowed: () => boolean;
  observe: (id: string) => Promise<Awaited<ReturnType<typeof inspectProfileEvidence>>>;
}): Promise<Map<string, string>> {
  const id = input.profileId;
  if (!id || !/^[a-f0-9]{24}$/.test(id) || (input.dispatchId !== undefined && input.dispatchId !== id)
    || !input.allowed()) throw new Error("PLACEMENT_IDENTITY_CONFLICT");
  const evidence = await input.observe(id);
  if (!input.allowed()) throw new Error("PLACEMENT_OWNER_CHANGED");
  if (evidence.state !== "running") throw new Error(evidence.state === "unknown" ? evidence.reason : "PLACEMENT_PROCESS_ABSENT");
  if (!isBrowserIdentity(evidence.identity)) throw new Error("PLACEMENT_IDENTITY_CONFLICT");
  return new Map([[input.name, evidence.identity]]);
}

export async function stopLoginVerificationProfileSafely(input: {
  allowed: () => boolean;
  captureProcess: () => Promise<unknown>;
  withUi: (operation: () => Promise<boolean>) => Promise<boolean>;
  identify: () => Promise<{ status: string }>;
  stop: (identity: { status: string }, processIdentity: unknown) => Promise<unknown>;
  inspect: () => Promise<"running" | "stopped" | "unknown">;
  pause: () => Promise<void>;
}): Promise<boolean> {
  if (!input.allowed()) return false;
  const processIdentity = await input.captureProcess();
  if (!processIdentity || !input.allowed()) return false;
  return input.withUi(async () => {
    if (!input.allowed()) return false;
    const identity = await input.identify();
    if (identity.status !== "running" || !input.allowed()) return false;
    // UI selection may yield while the original process exits and its PID is reused.
    // The production adapter also checks the same binding immediately before clicking.
    if (await input.captureProcess() !== processIdentity || !input.allowed()) return false;
    await input.stop(identity, processIdentity);
    for (let attempt = 0; attempt < 5 && input.allowed(); attempt++) {
      const state = await input.inspect();
      if (state === "stopped") return input.allowed();
      if (state === "unknown") return false;
      await input.pause();
    }
    return false;
  });
}

export async function closeSelectedLoginProfileForVerification(input: {
  reasonCode?: string; profileId?: string; startStatus: string; close: () => Promise<boolean>;
}): Promise<boolean | undefined> {
  if (input.reasonCode !== "email_verification_after_totp") return undefined;
  if (!input.profileId || !["requested", "already_running"].includes(input.startStatus)) return false;
  try { return await input.close(); } catch { return false; }
}

export function isTerminalAutoCreateOfferResult(
  event: Pick<ChatGptExtensionEvent, "type" | "state" | "notes">
): boolean {
  return event.type === "result" && event.state === "manual_action_required"
    && (event.notes === "manual_action:email_verification_after_totp"
      || event.notes === "auto_create_offer_gate_upgrade"
      || event.notes === "auto_create_offer_gate_unconfirmed");
}

function isSuccessfulChatGptStatus(status: ChatGptLoginJobStatus): boolean {
  return status === "login_success"
    || status === "already_logged_in"
    || status === "claim_offer_waiting_for_user"
    || status === "claim_offer_completed";
}

function logStatus(status: ChatGptLoginJobStatus): LogStatus {
  if (isSuccessfulChatGptStatus(status)) return "success";
  if (status === "manual_action_required" || status === "manual_login_observed" || status === "proxy_or_page_slow") return "warning";
  if (status === "stopped") return "warning";
  if (
    status === "invalid_credentials"
    || status === "invalid_totp"
    || status === "offer_missing"
    || status === "extension_not_reloaded"
    || status === "failed"
  ) return "failed";
  return "started";
}

function eventMessage(event: ChatGptExtensionEvent, status: ChatGptLoginJobStatus): string {
  if (status === "extension_not_reloaded") {
    return helperMismatchMessage(event.helperVersion, EXPECTED_CHATGPT_HELPER_VERSION);
  }
  if (event.type === "hello") return "ChatGPT login helper extension connected with matching nonce";
  if (event.type === "presence" || event.type === "beacon") return "ChatGPT login helper extension reported presence with matching nonce";
  if (event.type === "account_released") return "Bridge released username/password to matching nonce";
  if (event.type === "totp_released") return "Bridge released one TOTP code to matching nonce";
  if (event.type === "automation_receipt") return `Automation dispatched the ${event.state ?? "login"} submit action`;
  if (event.type === "denied") return "Bridge rejected an extension message";
  if (status === "manual_action_required" && event.notes?.startsWith("auto_create_ctrl_shift_9_")) {
    return event.notes;
  }
  if (status === "manual_action_required" && (event.notes === "auto_create_offer_gate_upgrade"
    || event.notes === "auto_create_offer_gate_unconfirmed")) return event.notes;
  const manualAction = chatGptLoginManualAction(status, event.notes);
  if (manualAction) return manualAction.message;
  if (event.notes === "claim_offer_clicking") return "ChatGPT login succeeded; clicking Claim free offer";
  if (event.notes === "manual_action_after_claim_offer_click") {
    return "Claim offer was clicked successfully; the next page requires manual action";
  }
  if (event.notes === "claim_offer_click_not_confirmed") {
    return "Claim offer was clicked, but the page did not confirm completion";
  }
  if (event.notes === "claim_offer_button_not_found") {
    return "Claim offer page was detected, but the Claim button was not found";
  }
  if (event.notes === "claim_offer_waiting_for_user" || status === "claim_offer_waiting_for_user") {
    return "ChatGPT login succeeded; waiting for manual Claim click";
  }
  if (event.notes === "claim_offer_completed" || status === "claim_offer_completed") {
    return "ChatGPT login succeeded; Claim offer click completed";
  }
  if (event.notes === "claim_free_offer_waiting") return "ChatGPT login succeeded; waiting for manual Claim click";
  if (event.notes === "claim_free_offer_not_found") return "ChatGPT login succeeded, but Claim free offer button was not found";
  if (status === "login_success") {
    return "ChatGPT login succeeded through extension";
  }
  if (status === "manual_action_required") {
    return "Manual action required; automation paused, with memory-only reopen recovery until the original 60-minute Login deadline (keep Operator open)";
  }
  if (status === "manual_login_observed") {
    return "A logged-in page was observed, but this run has no complete automation submit evidence; it is not counted as automatic success";
  }
  if (status === "proxy_or_page_slow") return "ChatGPT page timed out or proxy was too slow";
  if (status === "invalid_credentials") return "ChatGPT reported invalid credentials";
  if (status === "invalid_totp") return "ChatGPT reported invalid TOTP";
  if (status === "offer_missing") return "The exact Thai free-offer button was not found after login";
  return event.notes || `ChatGPT extension status: ${status}`;
}

export function resultFromEvent(
  profile: string,
  account: ChatGptAccountInput,
  event: ChatGptExtensionEvent
): ChatGptLoginResult {
  const status = statusFromEvent(event);
  return {
    profile,
    username: account.username,
    status,
    reasonCode: safeLoginReason(event.notes),
    state: event.state ?? "unknown",
    attempts: 1,
    proxyRotateUsed: false,
    message: eventMessage(event, status)
  };
}

export function isAutoCreateWorkflowStartedEvent(event: Pick<ChatGptExtensionEvent, "state" | "notes">): boolean {
  return event.state === "logged_in"
    && (event.notes === "login_success" || event.notes === "already_logged_in_preexisting");
}

export function createAutoCreateWorkflowStartReceipt(start: () => void | Promise<void>, isCurrent: () => boolean): () => Promise<boolean> {
  let receipt: Promise<boolean> | undefined;
  return () => {
    if (!isCurrent()) return Promise.resolve(false);
    receipt ??= Promise.resolve().then(start).then(() => true, () => false);
    return receipt.then(accepted => accepted && isCurrent());
  };
}

async function loginChatGptForCreatedProfilesBatchImpl({
  createdProfiles,
  accounts,
  maxParallel,
  autoArrangeProfileWindows = true,
  placementProfileNames,
  fixedPlacementRows,
  fixedPlacementIndices,
  validationScenario,
  autoCreateOfferGate = false,
  onAutoCreateWorkflowStarted,
  onAutoCreateSuccessOwnerReview,
  onAutoCreatePaymentSuccess,
  onAutoCreateLoginReceipt,
  onTrialNoiTerminal,
  trialNoiNetworkVerifier,
  noiProxyRequestId, noiAuthority,
  trialNoiBootstrapVerifier,
  trialNoiBootstrapObserver,
  onLoginUiReady,
  onProfileLaunchUiReady,
  postLaunchGoLoginUi,
  settings,
  goLoginPage,
  logger,
  signal
}: {
  createdProfiles: CreatedProfileSummary[];
  accounts: ChatGptAccountInput[];
  maxParallel: number;
  autoArrangeProfileWindows?: boolean;
  placementProfileNames?: string[];
  fixedPlacementRows?: number;
  fixedPlacementIndices?: Readonly<Record<string, number>>;
  validationScenario?: ValidationScenario;
  autoCreateOfferGate?: boolean;
  onAutoCreateSuccessOwnerReview?: (profile: CreatedProfileSummary) => void | Promise<void>;
  onAutoCreateWorkflowStarted?: (profile: CreatedProfileSummary, account: ChatGptAccountInput) => void | Promise<void>;
  onAutoCreatePaymentSuccess?: (profile: CreatedProfileSummary, account: ChatGptAccountInput) => void | Promise<void>;
  onAutoCreateLoginReceipt?: (profile: CreatedProfileSummary,
    observation: import("./chatgptExtensionBridge.js").AutoCreateLoginReceiptObservation) => Promise<boolean>;
  onTrialNoiTerminal?: (profile: CreatedProfileSummary, event: import("./autoCreateSupervisor.js").NoiOfferTerminalEvent) => Promise<boolean>;
  trialNoiNetworkVerifier?: (profile: CreatedProfileSummary, attemptId: string) => Promise<boolean>;
  noiProxyRequestId?: string;
  noiAuthority?: (kind: "proxy" | "login", requestId: string, profileId: string) => boolean;
  trialNoiBootstrapVerifier?: (profile: CreatedProfileSummary, claim: { tabId: number; documentId: string; bootstrapAttemptId: string }) => Promise<boolean>;
  trialNoiBootstrapObserver?: (profile: CreatedProfileSummary, nonce: string, claim: { tabId: number; documentId: string; bootstrapAttemptId: string }) => Promise<void>;
  onLoginUiReady?: () => void;
  onProfileLaunchUiReady?: (profiles: CreatedProfileSummary[]) => void | Promise<void>;
  postLaunchGoLoginUi?: <T>(task: () => Promise<T>) => Promise<T>;
  settings: RuntimeSettings;
  goLoginPage: Page;
  logger: Logger;
  signal?: AbortSignal;
}): Promise<ChatGptLoginBatchResult> {
  if (createdProfiles.length !== accounts.length) {
    throw new Error("ChatGPT account count must match the number of newly created profiles.");
  }
  if (createdProfiles.some((profile) => !profile.extensionNonce)) {
    throw new Error("ChatGPT extension auto-login requires a unique nonce for every newly created profile.");
  }
  signal?.throwIfAborted();
  if (autoCreateOfferGate) await Promise.allSettled(createdProfiles.map((profile) => logger.write({
    action: "auto-create:run-stage", status: "started", profileName: profile.name,
    profileId: profile.profileId, details: { stage: "run_setup_started" }
  })));

  const concurrency = Math.max(1, Math.floor(maxParallel));
  const createdProfileNames = createdProfiles.map((profile) => profile.name);
  const placementNames = resolveLoginPlacementNames(createdProfileNames, placementProfileNames);
  const uiHandoff = createLoginUiHandoff(signal, postLaunchGoLoginUi);
  const withGoLoginUi = uiHandoff.run;
  const placementPreparationPromise = autoArrangeProfileWindows
    ? prepareLoginWindowPlacement(placementNames, fixedPlacementRows, fixedPlacementIndices)
    : undefined;
  if (autoArrangeProfileWindows) await logger.write({ action: "chatgpt:window-arrange-waiting", status: "started",
    message: "Login actions are held until all profile windows have been opened and arranged",
    details: { phase: "waiting_for_profile_windows", profiles: createdProfiles.length } });
  // Monitor preparation can run while browser starts are dispatched. Consume an
  // early rejection until the placement barrier reports it below.
  void placementPreparationPromise?.catch(() => undefined);
  if (autoCreateOfferGate) await Promise.allSettled(createdProfiles.map((profile) => logger.write({
    action: "auto-create:run-stage", status: "started", profileName: profile.name,
    profileId: profile.profileId, details: { stage: "run_placement_prepared" }
  })));
  // This cache is scoped to one Run-dispatch batch. A new batch always probes
  // for an already-visible Search input once; route/document changes reset it.
  const startSearchMemo = createProfileSearchMemo();
  const retainBridgeForManualReopen = supportsPersistentChatGptBridgeRuntime();
  const bridge = retainBridgeForManualReopen
    ? await acquirePersistentChatGptBridge()
    : new ChatGptExtensionBridge();
  const endpoint = bridge.endpoint ?? await bridge.start();
  if (autoCreateOfferGate) await Promise.allSettled(createdProfiles.map((profile) => logger.write({
    action: "auto-create:run-stage", status: "started", profileName: profile.name,
    profileId: profile.profileId, details: { stage: "run_bridge_acquired" }
  })));
  const batchNonces = new Set(createdProfiles.map((profile) => profile.extensionNonce!));
  const startupProfiles = new Map(createdProfiles.map((profile) => [profile.extensionNonce!, profile.name]));
  const helperReadyNonces = new Set<string>();
  // A profile identity is already verified when the helper presence event is
  // bound to the exact nonce/profile pair. Do not leave its credential request
  // behind an arrangement hold if the window watcher misses an onPlaced event.
  const releasedLaunchHoldNonces = new Set<string>();
  const helperDispatchEvidenceNonces = new Set<string>();
  const startDispatchReconciliationReasons = new Map<string, "helper_confirmed" | "runtime_confirmed">();
  const pendingLogWrites: Array<Promise<void>> = [];
  const loggedUnboundDeniedNonces = new Set<string>();
  let collectPendingLogWrites = true;
  let retainListenerForManualReopen = false;
  const retainedRecoveryNonces = new Set<string>();
  const paymentNotifications = new Map<string, "pending" | "delivering" | "accepted">();
  const workflowStartedNonces = new Set<string>();
  const workflowStartFailures = new Set<string>();
  const workflowStartReceipts: Promise<void>[] = [];
  const workflowStarts = new Map<string, () => Promise<boolean>>();
  const reportedWarnings = new Set<string>();
  const warnOnce = (index: number, stage: "success_owner_unconfirmed" | "success_waiting_for_owner"
    | "success_owner_retired" | "success_callback_unavailable"
    | "success_owner_review_required" | "success_owner_review_failed") => {
    const key = String(index) + ":" + stage;
    if (reportedWarnings.has(key)) return;
    reportedWarnings.add(key);
    const profile = createdProfiles[index]!;
    const write = logger.write({ action: "auto-create:success-stage", profileName: profile.name,
      profileId: profile.profileId, status: "warning", details: { stage } }).catch(() => undefined);
    if (collectPendingLogWrites) pendingLogWrites.push(write);
  };
  // Bound the time to surface an unowned observation, not the lifetime of
  // the independent prepare handler. This timer cannot grant authority.
  const pendingReviews = new Map<string, { index: number; timer: ReturnType<typeof setTimeout> }>();
  const cancelReview = (nonce: string) => {
    const review = pendingReviews.get(nonce);
    if (!review) return;
    clearTimeout(review.timer);
    pendingReviews.delete(nonce);
  };
  const requestReview = (nonce: string) => {
    const review = pendingReviews.get(nonce);
    if (!review) return;
    cancelReview(nonce);
    if (signal?.aborted || workflowStartedNonces.has(nonce) || paymentNotifications.get(nonce) !== "pending") return;
    const { index } = review;
    warnOnce(index, "success_owner_review_required");
    // The supervisor must recheck the captured attempt inside its state writer.
    // Review storage is advisory and must not delay shutdown or trigger replay.
    if (onAutoCreateSuccessOwnerReview) {
      void Promise.resolve().then(() => {
        if (!signal?.aborted && !workflowStartedNonces.has(nonce)) {
          return onAutoCreateSuccessOwnerReview(createdProfiles[index]!);
        }
      }).catch(() => warnOnce(index, "success_owner_review_failed"));
    }
  };
  const finishReviews = () => {
    for (const nonce of pendingReviews.keys()) requestReview(nonce);
    signal?.removeEventListener("abort", finishReviews);
  };
  // A notification may precede the independent ownership receipt. Neither the
  // notification nor a duplicate is allowed to start a workflow on its own.
  const deliverPaymentSuccess = async (nonce: string, index: number) => {
    if (signal?.aborted || !onAutoCreatePaymentSuccess || !workflowStartedNonces.has(nonce)
      || paymentNotifications.get(nonce) !== "pending") return;
    const profile = createdProfiles[index]!;
    paymentNotifications.set(nonce, "delivering");
    try {
      await onAutoCreatePaymentSuccess(profile, accounts[index]!);
      paymentNotifications.set(nonce, "accepted");
    } catch {
      // A later observation may retry delivery. Never replay a side effect here.
      paymentNotifications.delete(nonce);
      void logger.write({ action: "auto-create:success-stage", profileName: profile.name,
        profileId: profile.profileId, status: "warning", details: { stage: "success_notification_failed" } })
        .catch(() => undefined);
    }
  };
  const ensureWorkflowStarted = (nonce: string, index: number, independentPrepare = false): Promise<boolean> => {
    if (signal?.aborted) return Promise.resolve(false);
    let start = workflowStarts.get(nonce);
    // A fresh bridge prepare can retry a rejected owner check. A notification
    // alone cannot start a workflow or reattempt a failed persistence write.
    if (!start && (independentPrepare || !workflowStartFailures.has(nonce))) {
      start = createAutoCreateWorkflowStartReceipt(
        () => onAutoCreateWorkflowStarted?.(createdProfiles[index]!, accounts[index]!),
        () => !signal?.aborted
      );
      workflowStarts.set(nonce, start);
      const receipt = start().then(accepted => {
        if (!accepted || signal?.aborted) {
          workflowStartFailures.add(nonce);
          if (signal?.aborted) paymentNotifications.delete(nonce);
          workflowStarts.delete(nonce);
          warnOnce(index, signal?.aborted ? "success_owner_retired" : "success_owner_unconfirmed");
        } else if (onAutoCreateWorkflowStarted) {
          workflowStartFailures.delete(nonce);
          workflowStartedNonces.add(nonce);
          cancelReview(nonce);
          void deliverPaymentSuccess(nonce, index);
        }
      });
      if (collectPendingLogWrites) {
        workflowStartReceipts.push(receipt);
        pendingLogWrites.push(receipt);
      }
    }
    return start ? start() : Promise.resolve(false);
  };
  const loggedLoginStages = new Set<string>();
  const terminalAutoCreateOfferResults = new Map<string, ChatGptExtensionEvent>();

  // The Nối verifier can briefly lose the profile's CDP binding while the
  // browser window and helper worker finish attaching. Retry the read-only
  // verification for a short bounded window instead of leaving credentials
  // behind a permanent validation hold after the first presence event.
  const releaseTrialNoiNetworkHold = async (nonce: string, loginAttemptId: string): Promise<boolean> => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (await bridge.releaseTrialNoiNetworkHold(nonce, loginAttemptId).catch(() => false)) return true;
      if (attempt < 7) await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    return false;
  };

  const onBridgeEvent = (event: ChatGptExtensionEvent) => {
    if (!event.nonce || !batchNonces.has(event.nonce)) return;
    if (trialNoiNetworkVerifier && (event.type === "presence" || event.type === "hello") && event.loginAttemptId) {
      // Read-only verification is registered for this exact job above. The
      // bridge rechecks attempt and job after the asynchronous verifier.
      void releaseTrialNoiNetworkHold(event.nonce, event.loginAttemptId);
    }
    if (autoCreateOfferGate) {
      const index = createdProfiles.findIndex((profile) => profile.extensionNonce === event.nonce);
      const profile = index >= 0 ? createdProfiles[index] : undefined;
      const stage = autoCreateLoginDiagnosticStage(event);
      const key = `${event.nonce}:${stage}`;
      if (profile && event.profileName === profile.name && stage && !loggedLoginStages.has(key)) {
        loggedLoginStages.add(key);
        const write = logger.write({ action: "auto-create:login-stage", profileName: profile.name,
          profileId: profile.profileId, status: "started", details: { stage } });
        if (collectPendingLogWrites) pendingLogWrites.push(write);
        else void write.catch(() => undefined);
      }
      if (profile && event.profileName === profile.name && isTerminalAutoCreateOfferResult(event)) {
        terminalAutoCreateOfferResults.set(event.nonce, event);
      }
    }
    if (autoCreateOfferGate && isAutoCreateWorkflowStartedEvent(event)) {
      const index = createdProfiles.findIndex((profile) => profile.extensionNonce === event.nonce);
      if (index >= 0 && event.profileName === createdProfiles[index]!.name && !workflowStarts.has(event.nonce)) {
        void ensureWorkflowStarted(event.nonce, index);
      }
    }
    if (autoCreateOfferGate && event.notes === "auto_create_payment_success") {
      const index = createdProfiles.findIndex((profile) => profile.extensionNonce === event.nonce);
      if (index < 0 || event.profileName !== createdProfiles[index]!.name) return;
      if (signal?.aborted) return warnOnce(index, "success_owner_retired");
      if (!onAutoCreateWorkflowStarted || !onAutoCreatePaymentSuccess) return warnOnce(index, "success_callback_unavailable");
      if (paymentNotifications.has(event.nonce)) return;
      paymentNotifications.set(event.nonce, "pending");
      if (!workflowStartedNonces.has(event.nonce)) {
        const nonce = event.nonce;
        const timer = setTimeout(() => requestReview(nonce), 15_000);
        timer.unref?.();
        pendingReviews.set(nonce, { index, timer });
        return warnOnce(index, "success_waiting_for_owner");
      }
      void deliverPaymentSuccess(event.nonce, index);
      return;
    }
    if (event.profileName === startupProfiles.get(event.nonce) && isChatGptHelperStartupEvent(event)) {
      helperReadyNonces.add(event.nonce);
      if (autoArrangeProfileWindows && !releasedLaunchHoldNonces.has(event.nonce)) {
        releasedLaunchHoldNonces.add(event.nonce);
        try { bridge.releaseLaunchHold(event.nonce); } catch { /* stale/expired job */ }
      }
    }
    if (event.profileName === startupProfiles.get(event.nonce) && isChatGptHelperDispatchEvidenceEvent(event, {
      nonce: event.nonce, profileName: startupProfiles.get(event.nonce)!
    })) {
      helperDispatchEvidenceNonces.add(event.nonce);
    }
    if (event.type === "input_telemetry") {
      const write = logger.write({
        action: "chatgpt:input-telemetry", profile: event.profileName, status: "started",
        message: "Helper input transport measurements (no input values)",
        details: { diagnostic: true, inputTelemetry: event.inputTelemetry, domain: event.domain, helperVersion: event.helperVersion }
      });
      if (collectPendingLogWrites) pendingLogWrites.push(write);
      else void write.catch(() => undefined);
      return;
    }
    if (event.type === "denied" && !event.profileName) {
      if (loggedUnboundDeniedNonces.has(event.nonce)) return;
      loggedUnboundDeniedNonces.add(event.nonce);
    }
    const status = statusFromEvent(event);
    const write = logger.write({
      action: `chatgpt:${status}`,
      profile: event.profileName,
      status: chatGptLoginManualAction(status, event.notes) ? "warning" : logStatus(status),
      message: eventMessage(event, status),
      details: {
        chatgptStatus: status,
        extensionEvent: event.type,
        extensionState: event.state,
        account: event.username,
        nonceMasked: maskNonce(event.nonce),
        domain: event.domain,
        notes: event.notes,
        helperVersion: event.helperVersion,
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION
      }
    });
    if (collectPendingLogWrites) pendingLogWrites.push(write);
    else void write.catch(() => undefined);
  };
  if (signal?.aborted) {
    if (!retainBridgeForManualReopen) await bridge.stop();
    signal.throwIfAborted();
  }
  const registeredNonces = new Set<string>();
  const detachAbort = attachLoginJobAbort(signal, nonce => bridge.clearNonce(nonce), registeredNonces);
  signal?.addEventListener("abort", finishReviews, { once: true });
  bridge.on("event", onBridgeEvent);
  const detachBatchListener = () => {
    bridge.off("event", onBridgeEvent);
    detachAbort();
    finishReviews();
  };

  const pairs = (() => { try { return createdProfiles.map((profile, index) => {
    const account = accounts[index]!;
    const nonce = profile.extensionNonce!;
    bridge.registerJob({
      profileName: profile.name,
      profileId: profile.profileId,
      account,
      nonce,
      bootstrapAttemptId: profile.bootstrapAttemptId,
      ttlMs: CHATGPT_LOGIN_JOB_TIMEOUT_MS,
      holdState: holdStateForScenario(validationScenario),
      launchHeld: autoArrangeProfileWindows,
      trialNoiNetworkHeld: Boolean(trialNoiNetworkVerifier),
      noiProxyRequestId, noiAuthority,
      autoCreateOfferGate,
      loginUntilStopped: autoCreateOfferGate
    });
    registeredNonces.add(nonce);
    if (autoCreateOfferGate && onAutoCreateWorkflowStarted) {
      // The native handoff must wait for durable ownership and the success
      // receipt baseline, before the companion can open its workflow tabs.
      bridge.setAutoCreateWorkflowPrepareHandler(nonce, () => ensureWorkflowStarted(nonce, index, true));
    }
    if (autoCreateOfferGate && onAutoCreateLoginReceipt) {
      bridge.setAutoCreateLoginReceiptHandler(nonce, observation => onAutoCreateLoginReceipt(profile, observation));
    }
    signal?.throwIfAborted();
    if (trialNoiNetworkVerifier) {
      bridge.setTrialNoiNetworkVerifier(nonce, (profileId, attemptId) =>
        profile.profileId === profileId ? trialNoiNetworkVerifier(profile, attemptId) : Promise.resolve(false));
      if (trialNoiBootstrapVerifier) bridge.setTrialNoiBootstrapVerifier(nonce, (profileId, claim) =>
        profile.profileId === profileId ? trialNoiBootstrapVerifier(profile, claim) : Promise.resolve(false));
      if (trialNoiBootstrapObserver) bridge.setTrialNoiBootstrapObserver(nonce, claim =>
        trialNoiBootstrapObserver(profile, nonce, claim));
    }
    if (onTrialNoiTerminal && autoCreateOfferGate && profile.profileId) {
      bridge.setTrialNoiTerminalHandler(nonce, event => {
        if (event.owner?.profileId !== profile.profileId) return Promise.resolve(false);
        return onTrialNoiTerminal(profile, event);
      });
    }
    if (autoCreateOfferGate) {
      const write = logger.write({ action: "auto-create:login-stage", profileName: profile.name,
        profileId: profile.profileId, status: "started", details: { stage: "job_registered" } });
      pendingLogWrites.push(write);
      void write.catch(() => undefined);
    }
    const eventController = new AbortController();
    const eventSignal = signal
      ? AbortSignal.any([signal, eventController.signal])
      : eventController.signal;
    const resultWaiter = createLoginAdmissionResultWaiter<ChatGptExtensionEvent>({
      subscribe: (listener) => {
        bridge.on("event", listener);
        return () => { bridge.off("event", listener); };
      },
      predicate: (event) => event.nonce === nonce && (event.type === "result" || event.status === "extension_not_reloaded"),
      timeoutMs: CHATGPT_LOGIN_JOB_TIMEOUT_MS + 5_000,
      timing: autoCreateOfferGate ? event => logger.writeDiagnostic({ ...event, profileId: profile.profileId }) : undefined,
      signal: eventSignal
    });
    if (!autoArrangeProfileWindows) resultWaiter.admit();
    const resultPromise = resultWaiter.promise;
    // A start-dispatch failure aborts this waiter before the result worker
    // consumes it. Attach a handler immediately so that rejection is never
    // reported as unhandled while the remaining profiles are being opened.
    void resultPromise.catch(() => undefined);
    return {
      profile,
      account,
      nonce,
      eventController,
      eventSignal,
      resultPromise,
      resultWaiter,
      startupPromise: undefined as Promise<void> | undefined,
      guardedResultPromise: resultPromise,
      firstStartAt: undefined as number | undefined,
      startDispatchAttempts: 0,
      startDispatch: undefined as Awaited<ReturnType<typeof requestProfileStart>> | undefined,
      startError: undefined as unknown,
      admissionError: undefined as unknown
    };
  }); } catch (error) {
    for (const nonce of registeredNonces) bridge.clearNonce(nonce);
    detachBatchListener();
    if (!retainBridgeForManualReopen) void bridge.stop().catch(() => undefined);
    throw error;
  } })();
  if (autoCreateOfferGate) await Promise.allSettled(createdProfiles.map((profile) => logger.write({
    action: "auto-create:run-stage", status: "started", profileName: profile.name,
    profileId: profile.profileId, details: { stage: "run_pairs_ready" }
  })));
  let placementPlan: WindowProfilePlacementPlan | undefined;
  let placedProfiles: Set<string> | undefined;
  const admittedProfiles = new Set<string>();
  let launchStage: "bridge" | "before_run" | "run" = "bridge";

  try {
    signal?.throwIfAborted();
    // Keep the published lease aligned with the longest registered job.
    await bridge.start();
    launchStage = "before_run";
    if (autoCreateOfferGate) for (const pair of pairs) await logger.write({
      action: "auto-create:run-stage", status: "success", profileName: pair.profile.name,
      profileId: pair.profile.profileId, details: { stage: "run_bridge_ready" }
    });
    await logger.write({
      action: "chatgpt:bridge_started",
      status: "started",
      message: `ChatGPT extension bridge is listening on ${endpoint.host}:${endpoint.port}`,
      details: {
        chatgptStatus: "bridge_started",
        bridgeHost: endpoint.host,
        bridgePort: endpoint.port,
        loginJobTimeoutMs: CHATGPT_LOGIN_JOB_TIMEOUT_MS,
        autoArrangeProfileWindows,
        validationScenario,
        nonceMappings: pairs.map((pair) => ({
          profile: pair.profile.name,
          account: pair.account.username,
          nonceMasked: maskNonce(pair.nonce)
        }))
      }
    });

    for (const pair of pairs) {
      await logger.write({
        action: "chatgpt:queued",
        profile: pair.profile.name,
        status: "planned",
        message: "ChatGPT extension auto-login queued for newly created profile",
        details: {
          chatgptStatus: "queued",
          account: pair.account.username,
          nonceMasked: maskNonce(pair.nonce)
        }
      });
    }
    const arrangeBeforeLogin = placementPreparationPromise
      ? async () => {
        if (!pairs.some(pair => pair.startDispatch && !pair.eventSignal.aborted)) return;
        const plan = await placementPreparationPromise;
        signal?.throwIfAborted();
        placementPlan = plan;
        const expectedNames = placementNames;
        if (plan.slots.length !== expectedNames.length
          || new Set(plan.slots.map((slot) => slot.profileName)).size !== expectedNames.length
          || plan.slots.some((slot) => !expectedNames.includes(slot.profileName))) {
          throw new Error("Window placement plan does not match the exact login batch.");
        }
        await logger.write({
          action: "chatgpt:window-arrange-plan",
          status: "planned",
          message: `Prepared ${plan.slots.length} exact browser slot(s) in ${plan.columns} column(s); login actions remain held`,
          details: {
            chatgptStatus: "window_arrange_plan",
            columns: plan.columns,
            rows: plan.rows,
            monitor: plan.monitor.deviceName,
            profileNames: plan.slots.map((slot) => slot.profileName),
            phase: "before_login_admission",
            independentOfGlobalAutoArrangePause: true
          }
        });
        signal?.throwIfAborted();
        const placementStartedAt = Date.now();
        let processIdentities: Map<string, string> | undefined;
        let placementSignal = signal;
        if (autoCreateOfferGate) {
          const appData = process.env.APPDATA;
          if (!appData) throw new Error("PLACEMENT_APPDATA_UNAVAILABLE");
          if (pairs.length !== plan.slots.length || !pairs.length) throw new Error("PLACEMENT_IDENTITY_CONFLICT");
          processIdentities = new Map();
          placementSignal = AbortSignal.any(pairs.map(pair => pair.eventSignal).concat(signal ? [signal] : []));
          for (const pair of pairs) {
            const name = pair.profile.name;
            if (!pair.startDispatch || processIdentities.has(name) || !plan.slots.some(slot => slot.profileName === name))
              throw new Error("PLACEMENT_IDENTITY_CONFLICT");
            const currentSignal = placementSignal;
            const allowed = () => !currentSignal.aborted && activeLoginProfileOwners.isOwner(pair.profile.profileId!, pair.nonce);
            const binding = await bindAutoCreatePlacement({
              name, profileId: pair.profile.profileId, dispatchId: pair.startDispatch.profileId, allowed,
              observe: id => waitForPlacementProcess(
                () => inspectStartupProfile(id, join(appData, "GoLogin", "profiles"), undefined, currentSignal),
                allowed, currentSignal)
            });
            const identity = binding.get(name)!;
            if ([...processIdentities.values()].includes(identity)) throw new Error("PLACEMENT_IDENTITY_CONFLICT");
            processIdentities.set(name, identity);
          }
          if (pairs.some(pair => !activeLoginProfileOwners.isOwner(pair.profile.profileId!, pair.nonce)))
            throw new Error("PLACEMENT_OWNER_CHANGED");
        }
        const result = await watchAndPlaceProfileWindows(plan, {
          processIdentities,
          timeoutMs: 90_000,
          stableForMs: 750,
          signal: placementSignal,
          onPlaced: (profileName) => {
            if (signal?.aborted || admittedProfiles.has(profileName)) return;
            const pair = pairs.find(item => item.profile.name === profileName);
            if (!pair?.startDispatch || pair.eventSignal.aborted
                || (autoCreateOfferGate && !activeLoginProfileOwners.isOwner(pair.profile.profileId!, pair.nonce))) return;
            const error = releasePlacedLoginProfile(profileName, pair.nonce, new Set([profileName]), nonce => bridge.releaseLaunchHold(nonce));
            if (error) return; // Final admission below classifies this job.
            pair.resultWaiter.admit();
            admittedProfiles.add(profileName);
            const write = logger.write({ action: "chatgpt:profile-login-admitted", profile: profileName,
              status: "success", message: "Exact window placement is stable; login released while other windows are still opening",
              details: { phase: "login_admission", placementElapsedMs: Date.now() - placementStartedAt } });
            pendingLogWrites.push(write);
            void write.catch(() => undefined);
          }
        });
        const placedCount = result.slots.filter((slot) => slot.placed).length;
        const confirmed = placedLoginProfileNames(result, expectedNames);
        placedProfiles = confirmed;
        const verified = verifiedLoginWindowPlacement(result, expectedNames);
        if (autoCreateOfferGate) await Promise.allSettled(pairs.map(({profile}) => logger.write({
          action: "auto-create:run-stage", status: confirmed.has(profile.name) ? "success" : "failed",
          profileId: profile.profileId, profileName: profile.name,
          details: {stage: confirmed.has(profile.name) ? "placement_verified" : "placement_incomplete"}
        })));
        await logger.write({
          action: "chatgpt:windows_arranged",
          status: verified ? "success" : placedCount > 0 ? "warning" : "failed",
          message: verified
            ? `Placed all ${placedCount} profile browser window(s) into the precomputed ${plan.columns}-column grid before admitting login workers`
            : `Placed ${placedCount} of ${result.slots.length} profile browser window(s) before the placement timeout`,
          details: {
            chatgptStatus: "windows_arranged",
            columns: plan.columns,
            rows: plan.rows,
            placedCount,
            total: result.slots.length,
            arrangeElapsedMs: Date.now() - placementStartedAt,
            phase: "before_login_admission",
            independentOfGlobalAutoArrangePause: true,
            outcomes: result.slots.map((slot) => ({
              profileName: slot.profileName,
              placed: slot.placed,
              firstPlacedAtMs: slot.firstPlacedAtMs,
              planned: { left: slot.left, top: slot.top, width: slot.width, height: slot.height },
              target: slot.target,
              actual: slot.actual,
              sizeConstrained: slot.sizeConstrained,
              moveCount: slot.moveCount
            }))
          }
        });
        signal?.throwIfAborted();
        if (placedProfiles.size === 0 && admittedProfiles.size === 0) throw Object.assign(new Error(
          `Exact-profile window placement failed: ${placedCount} of ${result.slots.length} windows verified.`
        ), { code: "CHATGPT_WINDOW_ARRANGEMENT_FAILED" });
      }
      : undefined;
    const onArrangementError = async (error: unknown) => {
      if (autoCreateOfferGate) await Promise.allSettled(pairs.map(({profile}) => logger.write({
        action: "auto-create:run-stage", status: "failed", profileId: profile.profileId, profileName: profile.name,
        details: {stage: "placement_failed", reasonCode: error instanceof Error &&
          /^(PLACEMENT_[A-Z_]+|[A-Z_]{3,40})$/.test(error.message) ? error.message : "ERROR"}
      })));
      await logger.write({
        action: "chatgpt:windows_arranged",
        status: "failed",
        message: `Login actions remain blocked because exact-profile window placement failed: ${error instanceof Error ? error.message : String(error)}`,
        details: {
          chatgptStatus: "windows_arranged",
          columns: placementPlan?.columns ?? chatGptLoginWindowColumns(pairs.length),
          phase: "before_login_admission",
          independentOfGlobalAutoArrangePause: true
        }
      });
    };

    launchStage = "run";
    let startDispatchResults = await dispatchProfileStartRequests({
      items: pairs,
      signal,
      retryDelayMs: 250,
      maxRetryRounds: 80,
      retryWindowMs: Math.min(
        PROFILE_START_RECONCILIATION_WINDOW_MS,
        Math.max(5_000, settings.timeoutMs)
      ),
      shouldRetry: shouldRetryProfileStartDispatch,
      request: async (pair, _index, _workerSignal, attemptNumber = 1) => {
        pair.firstStartAt ??= Date.now();
        pair.startDispatchAttempts = attemptNumber;
        if (autoCreateOfferGate) await logger.write({ action: "auto-create:run-stage", status: "started",
          profileName: pair.profile.name, profileId: pair.profile.profileId,
          details: { stage: "run_lookup_started", attemptNumber } });
        if (attemptNumber === 1) {
          await logger.write({
            action: "chatgpt:starting_profile",
            profile: pair.profile.name,
            status: "started",
            message: "Dispatching Run without waiting for another profile to finish",
            details: {
              chatgptStatus: "starting_profile",
              attemptNumber,
              account: pair.account.username,
              nonceMasked: maskNonce(pair.nonce)
            }
          });
        }
        // First attempts stay immediate for every profile. Reconciliation waits
        // for the exact row to render instead of consuming all rounds in a spin.
        const rowWaitMs = attemptNumber > 1 ? Math.min(1000, settings.timeoutMs) : 0;
        const dispatch = await withGoLoginUi(() => requestProfileStart(goLoginPage, pair.profile.name, rowWaitMs, {
          expectedProfileId: pair.profile.profileId,
          signal: pair.eventSignal,
          searchMemo: startSearchMemo,
          shouldStart: () => !helperDispatchEvidenceNonces.has(pair.nonce),
          onSearchResolution: (diagnostics) => logger.write({
            action: "chatgpt:profile-search-resolution",
            event: "chatgpt:profile-search-resolution",
            level: diagnostics.outcome === "unavailable" ? "info" : "debug",
            status: diagnostics.outcome === "applied"
              ? "success"
              : diagnostics.outcome === "skipped" ? "planned" : "warning",
            profile: pair.profile.name,
            message: diagnostics.reason === "memoized_search_unavailable"
              ? "Search detection skipped because this batch already proved it unavailable"
              : "Best-effort Search detection completed before direct exact-row scan",
            details: {
              chatgptStatus: "profile_search_resolution",
              lookupPhase: "run_dispatch",
              attemptNumber,
              ...diagnostics
            }
          })
        }));
        if (dispatch.status === "unavailable") {
          if (autoCreateOfferGate) await logger.write({ action: "auto-create:run-stage", status: "warning",
            profileName: pair.profile.name, profileId: pair.profile.profileId,
            details: { stage: "run_predispatch_unavailable", attemptNumber, reasonCode: dispatch.errorCode } });
          return dispatch;
        }
        if (autoCreateOfferGate) await logger.write({ action: "auto-create:run-stage", status: "success",
          profileName: pair.profile.name, profileId: pair.profile.profileId,
          details: { stage: "run_dispatched", attemptNumber } });
        await logger.write({
          action: "chatgpt:browser_start_dispatched",
          profile: pair.profile.name,
          status: "success",
          message: dispatch.status === "already_running"
            ? "Profile was already running; continuing immediately"
            : "Run was clicked; continuing immediately without waiting for running state",
          details: {
            chatgptStatus: "browser_started",
            startDispatchStatus: dispatch.status,
            runControlReason: dispatch.runControlReason,
            startDispatchAttempt: attemptNumber,
            dispatchElapsedMs: dispatch.lookupElapsedMs,
            searchOutcome: dispatch.searchResolution?.outcome,
            searchSkipReason: dispatch.searchResolution?.reason,
            reconciledAfterVirtualTableRefresh: attemptNumber > 1,
            profileId: dispatch.profileId,
            nonceMasked: maskNonce(pair.nonce)
          }
        });
        return dispatch;
      }
    });

    const helperReconciliationDeadline = Date.now() + CHATGPT_HELPER_DISPATCH_RECONCILIATION_MS;
    startDispatchResults = await Promise.all(startDispatchResults.map(async (result) => {
      const pair = pairs[result.index]!;
      const reconciled = await reconcileProfileStartDispatchWithHelper({
        result,
        profile: pair.profile.name,
        profileId: pair.profile.profileId,
        isHelperReady: () => helperDispatchEvidenceNonces.has(pair.nonce),
        waitForHelper: async () => {
          if (helperDispatchEvidenceNonces.has(pair.nonce)) return true;
          const remainingMs = Math.max(0, helperReconciliationDeadline - Date.now());
          if (!remainingMs) return false;
          try {
            await bridge.waitForEvent(
              event => isChatGptHelperDispatchEvidenceEvent(event, {
                nonce: pair.nonce, profileName: pair.profile.name
              }),
              remainingMs,
              pair.eventSignal
            );
            return true;
          } catch {
            return helperDispatchEvidenceNonces.has(pair.nonce);
          }
        },
        verifyRunning: pair.profile.profileId ? () => withGoLoginUi(async () => {
          pair.eventSignal.throwIfAborted();
          const identity = await readVerifiedProfileIdentity(
            goLoginPage, pair.profile.name, pair.profile.profileId!, 1_000
          );
          pair.eventSignal.throwIfAborted();
          return identity;
        }) : undefined,
        signal: pair.eventSignal
      });
      if (reconciled.reason) startDispatchReconciliationReasons.set(pair.nonce, reconciled.reason);
      return reconciled.result;
    }));

    for (const dispatchResult of startDispatchResults) {
      const pair = pairs[dispatchResult.index]!;
      if (dispatchResult.status === "fulfilled"
        && dispatchResult.value
        && dispatchResult.value.status !== "unavailable") {
        pair.startDispatch = dispatchResult.value;
        const resolvedId = dispatchResult.value.profileId;
        if (resolvedId) activeLoginProfileOwners.claim(resolvedId, pair.nonce);
        continue;
      }
      const unavailable = dispatchResult.status === "fulfilled" ? dispatchResult.value : undefined;
      pair.startError = dispatchResult.reason
        ?? signal?.reason
        ?? Object.assign(
          new Error(`Run control remained unavailable for ${pair.profile.name} after fresh-row reconciliation.`),
          { code: unavailable?.errorCode ?? "PROFILE_START_DISPATCH_UNAVAILABLE" }
        );
      pair.eventController.abort(pair.startError);
      bridge.clearNonce(pair.nonce);
      if (autoCreateOfferGate) await logger.write({ action: "auto-create:run-stage", status: "warning",
        profileName: pair.profile.name, profileId: pair.profile.profileId,
        details: { stage: "run_start_unconfirmed", attemptNumber: pair.startDispatchAttempts,
          reasonCode: unavailable?.errorCode } });
      await logger.write({
        action: "chatgpt:profile_start_dispatch_failed",
        profile: pair.profile.name,
        status: dispatchResult.status === "stopped" ? "warning" : "failed",
        message: `Profile Run dispatch failed; continuing with the next profile: ${
          pair.startError instanceof Error ? pair.startError.message : String(pair.startError)
        }`,
        details: {
          chatgptStatus: "profile_start_dispatch_failed",
          errorCode: unavailable?.errorCode
            ?? (pair.startError && typeof pair.startError === "object" && "code" in pair.startError
              ? pair.startError.code
              : "PROFILE_START_DISPATCH_FAILED"),
          retryable: unavailable?.retryable ?? false,
          dispatchElapsedMs: unavailable?.lookupElapsedMs,
          runControlReason: unavailable?.runControlReason,
          startDispatchAttempts: pair.startDispatchAttempts,
          searchOutcome: unavailable?.searchResolution?.outcome,
          searchSkipReason: unavailable?.searchResolution?.reason,
          nonceMasked: maskNonce(pair.nonce)
        }
      });
    }

    // Start every watchdog before result-worker admission. Otherwise a small
    // worker pool could leave later failed browser starts waiting for an hour.
    for (const pair of pairs) {
      if (!pair.startDispatch) continue;
      // The Nối bootstrap is deliberately held before the normal login hello.
      // Once its exact browser document is verified, proxy readiness has its
      // own deadline and must not be mistaken for a missing login helper.
      const isReady = () => helperReadyNonces.has(pair.nonce) ||
        Boolean(noiProxyRequestId && bridge.hasVerifiedNoiBootstrap(pair.nonce));
      pair.startupPromise = monitorChatGptHelperStartup({
        isReady,
        startedAt: pair.firstStartAt ?? Date.now(),
        signal: pair.eventSignal,
        reconcile: (allowStoppedRetry) => withGoLoginUi(async () => {
          setCreationActionContext(goLoginPage, { phase: "login", profile: pair.profile.name, attemptId: undefined });
          pair.eventSignal.throwIfAborted();
          if (isReady()) return "ready";
          let identity;
          try {
            const expectedId = pair.profile.profileId ?? pair.startDispatch?.profileId;
            if (!expectedId) throw new ChatGptHelperStartupError("PROFILE_START_IDENTITY_UNAVAILABLE");
            identity = await readVerifiedProfileIdentity(goLoginPage, pair.profile.name, expectedId, 5_000);
          } catch {
            pair.eventSignal.throwIfAborted();
            if (isReady()) return "ready";
            throw new ChatGptHelperStartupError("PROFILE_START_IDENTITY_UNAVAILABLE");
          }
          // A helper may connect while the exact-row lookup holds the UI lock.
          // It owns authentication from that point and must never be restarted.
          if (isReady()) return "ready";
          if (!autoCreateOfferGate && allowStoppedRetry && identity.status === "stopped") {
            await logger.write({ action: "chatgpt:startup_retry", profile: pair.profile.name, status: "started",
              message: "Exact stopped profile has no helper; retrying Run once",
              details: { profileId: identity.profileId, startupRetry: 1 } });
            if (isReady()) return "ready";
            try {
              await requestProfileStart(goLoginPage, pair.profile.name, 0, {
                expectedProfileId: identity.profileId, searchMemo: startSearchMemo,
                signal: pair.eventSignal,
                shouldStart: () => !isReady() && !pair.eventSignal.aborted
              });
            } catch {
              pair.eventSignal.throwIfAborted();
              if (isReady()) return "ready";
              throw new ChatGptHelperStartupError("PROFILE_START_FAILED");
            }
          }
          return identity.status;
        })
      }).catch(async (error) => {
        if (error instanceof ChatGptHelperStartupError) {
          // A verified bootstrap can arrive while the last UI poll is settling.
          if (!pair.eventSignal.aborted && isReady()) return;
          const diagnostic = noiProxyRequestId && bridge.trialNoiProxyDiagnostic(pair.nonce, noiProxyRequestId);
          pair.eventController.abort(error);
          bridge.clearNonce(pair.nonce);
          if (autoCreateOfferGate && diagnostic) await logger.write({
            action: "auto-create:run-stage", status: "warning", profileName: pair.profile.name,
            profileId: pair.profile.profileId, details: { stage: "run_watchdog_cleared", reasonCode: error.code,
              ...diagnostic, startupDeadlineMs: CHATGPT_HELPER_START_TIMEOUT_MS }
          }).catch(() => undefined);
          await logger.write({ action: "chatgpt:startup_failed", profile: pair.profile.name, status: "failed",
            message: error.message, details: { errorCode: error.code, startupDeadlineMs: CHATGPT_HELPER_START_TIMEOUT_MS } });
        }
        throw error;
      });
      pair.guardedResultPromise = pair.startupPromise.then(() => pair.resultPromise);
      void pair.guardedResultPromise.catch(() => undefined);
    }

    try {
      await admitLoginBatchAfterArrangement({
        arrange: arrangeBeforeLogin,
        signal,
        admit: async () => {
          // Launch holds are separate from validation holds. Release only jobs
          // whose exact profile start and startup monitor are still active.
          if (autoArrangeProfileWindows) {
            for (const pair of pairs) {
              if (admittedProfiles.has(pair.profile.name)) continue;
              if (!pair.startDispatch || pair.eventSignal.aborted) continue;
              const error = releasePlacedLoginProfile(pair.profile.name, pair.nonce,
                autoCreateOfferGate && !activeLoginProfileOwners.isOwner(pair.profile.profileId!, pair.nonce)
                  ? new Set() : placedProfiles ?? new Set(), nonce => bridge.releaseLaunchHold(nonce));
              if (error) {
                pair.admissionError = error;
                pair.eventController.abort(error);
                bridge.clearNonce(pair.nonce);
                await logger.write({ action: "chatgpt:window-placement-failed", profile: pair.profile.name,
                  status: "failed", message: error.message });
                continue;
              }
              pair.resultWaiter.admit();
              admittedProfiles.add(pair.profile.name);
            }
          }
          await logger.write({ action: "chatgpt:login-admitted", status: "success",
            message: autoArrangeProfileWindows
              ? "Login actions released for verified profile windows; missing windows isolated"
              : "Parallel login actions admitted with window arrangement disabled",
            details: { phase: "login_admission", profiles: pairs.length, autoArrangeProfileWindows } });
        }
      });
    } catch (error) {
      if (!signal?.aborted) await onArrangementError(error);
      for (const pair of pairs) {
        if (admittedProfiles.has(pair.profile.name) && !signal?.aborted) continue;
        if (!pair.startDispatch) continue;
        pair.admissionError = error;
        pair.eventController.abort(error);
        bridge.clearNonce(pair.nonce);
      }
    }

    // Bootstrap needs a proxy before it can send ChatGPT hello. Report only
    // completed Run/placement UI here; this is not proof of login or process identity.
    await uiHandoff.handover(() => onProfileLaunchUiReady?.(pairs.filter(pair => pair.startDispatch && !pair.eventSignal.aborted &&
      (!autoArrangeProfileWindows || admittedProfiles.has(pair.profile.name))).map(pair => ({...pair.profile}))));
    // Profile creation/start/arrangement and startup reconciliation are the
    // only GoLogin-UI-critical phases. Release the caller's UI lease here;
    // terminal login observation continues independently through the bridge.
    await Promise.allSettled(pairs.map((pair) => pair.startupPromise ?? Promise.resolve()));
    onLoginUiReady?.();

    const poolResultsPromise = runWorkerPool({
      items: pairs,
      maxParallel: concurrency,
      signal,
      worker: async ({ profile, account, nonce, guardedResultPromise, eventSignal, startDispatch, startError, admissionError }) => {
        signal?.throwIfAborted();
        if (admissionError) return failedResult(profile.name, account,
          `Login blocked before admission: ${admissionError instanceof Error ? admissionError.message : String(admissionError)}`);
        if (!startDispatch) {
          return failedResult(
            profile.name,
            account,
            startError instanceof Error ? startError.message : "Profile Run dispatch failed."
          );
        }
        await logger.write({
          action: "chatgpt:browser_started",
          profile: profile.name,
          status: "success",
          message: "Profile Run was dispatched; waiting for ChatGPT login helper extension event",
          details: {
            chatgptStatus: "browser_started",
            startDispatchStatus: startDispatch.status,
            startDispatchReason: startDispatchReconciliationReasons.get(nonce),
            account: account.username,
            nonceMasked: maskNonce(nonce)
          }
        });
        const finishResult = async (event: ChatGptExtensionEvent): Promise<ChatGptLoginResult> => {
          const result = resultFromEvent(profile.name, account, event);
          if (autoCreateOfferGate || result.reasonCode !== "email_verification_after_totp") return result;
          const id = profile.profileId && startDispatch.profileId && profile.profileId !== startDispatch.profileId
            ? undefined : profile.profileId ?? startDispatch.profileId;
          const closeConfirmed = await closeSelectedLoginProfileForVerification({
            reasonCode: result.reasonCode, profileId: id, startStatus: startDispatch.status,
            close: async () => {
              if (!id || !process.env.APPDATA || !/^[a-f0-9]{24}$/.test(id)) return false;
              const root = join(process.env.APPDATA, "GoLogin", "profiles");
              const directory = join(root, id);
              const allowed = () => !eventSignal.aborted && !signal?.aborted
                && activeLoginProfileOwners.isOwner(id, nonce);
              return stopLoginVerificationProfileSafely({
                allowed,
                captureProcess: () => browserIdentity(directory),
                withUi: operation => withGoLoginUi(operation),
                identify: () => readVerifiedProfileIdentity(goLoginPage, profile.name, id, settings.timeoutMs),
                stop: (identity, processIdentity) => stopSelectedVerifiedProfile(goLoginPage,
                  identity as Awaited<ReturnType<typeof readVerifiedProfileIdentity>>,
                  settings.timeoutMs, allowed, () => sameBrowser(directory, String(processIdentity))),
                inspect: () => inspectOwnedProfileProcess(id, root, directory, eventSignal),
                pause: () => new Promise(resolve => setTimeout(resolve, 500))
              });
            }
          });
          result.message = closeConfirmed ? "Email verification after TOTP; profile closed" : "Email verification after TOTP; profile close not confirmed";
          await logger.write({ action: "chatgpt:email-verification-profile-close", profile: profile.name,
            status: closeConfirmed ? "success" : "warning", message: result.message,
            details: { chatgptStatus: "manual_action_required", reasonCode: "email_verification_after_totp", closeConfirmed } });
          return result;
        };
        let scenarioError: unknown;
        const scenarioPromise = runValidationScenarioController({
          scenario: validationScenario,
          bridge,
          nonce,
          profileName: profile.name,
          endpointPort: endpoint.port,
          goLoginPage,
          settings,
          logger,
          withGoLoginUi,
          signal: eventSignal
        }).catch(async (error) => {
          scenarioError = error;
          bridge.releaseHold(nonce);
          await logger.write({
            action: validationScenario ? `chatgpt:scenario_${validationScenario}` : "chatgpt:scenario",
            profile: profile.name,
            status: "failed",
            message: `Validation scenario controller failed: ${error instanceof Error ? error.message : String(error)}`,
            details: {
              chatgptStatus: validationScenario ? `scenario_${validationScenario}` : "scenario",
              error: error instanceof Error ? error.message : String(error)
            }
          });
        });
        try {
          const event = await guardedResultPromise;
          await scenarioPromise;
          if (scenarioError) {
            bridge.clearNonce(nonce);
            return failedResult(
              profile.name,
              account,
              `Validation scenario ${validationScenario} failed: ${
                scenarioError instanceof Error ? scenarioError.message : String(scenarioError)
              }`
            );
          }
          return await finishResult(event);
        } catch (error) {
          await scenarioPromise;
          bridge.clearNonce(nonce);
          const terminalOffer = terminalAutoCreateOfferResults.get(nonce);
          if (terminalOffer) return await finishResult(terminalOffer);
          if (error instanceof ChatGptHelperStartupError
            && autoCreateStartupFailureStatus(error) === "proxy_or_page_slow") {
            return proxyOrPageSlowResult(profile.name, account, error.message);
          }
          throw error;
        }
      }
    });
    const poolResults = await poolResultsPromise;
    await Promise.all(workflowStartReceipts);
    const results = poolResults.map((result, index) => {
      const terminalOffer = terminalAutoCreateOfferResults.get(pairs[index]!.nonce);
      if (terminalOffer && result.status === "rejected") return resultFromEvent(pairs[index]!.profile.name, pairs[index]!.account, terminalOffer);
      return workflowStartFailures.has(pairs[index]!.nonce)
        ? failedResult(pairs[index]!.profile.name, pairs[index]!.account,
          "Workflow ownership receipt could not be persisted.")
        : result.status === "fulfilled" && result.value
        ? result.value
        : result.status === "stopped"
          ? stoppedResult(pairs[index]!.profile.name, pairs[index]!.account)
          : failedResult(
            pairs[index]!.profile.name,
            pairs[index]!.account,
            result.reason instanceof Error ? result.reason.message : "Login worker failed before completion.",
            1, result.reason instanceof Error && result.reason.message === "Timed out waiting for ChatGPT extension bridge event after login admission."
              ? "login_deadline" : "failed"
          );
    });
    const success = results.filter((result) => isSuccessfulChatGptStatus(result.status)).length;
    const manualActionRequired = results.filter((result) =>
      result.status === "manual_action_required" || result.status === "manual_login_observed"
    ).length;
    retainListenerForManualReopen = results.some((result) => result.status === "manual_action_required" && result.reasonCode !== "email_verification_after_totp");
    for (let index = 0; index < results.length; index += 1) {
      if (results[index]?.status === "manual_action_required" && results[index]?.reasonCode !== "email_verification_after_totp") retainedRecoveryNonces.add(pairs[index]!.nonce);
    }
    if (autoCreateOfferGate) {
      retainListenerForManualReopen = true;
      for (let index = 0; index < pairs.length; index += 1) {
        if (results[index]?.reasonCode !== "email_verification_after_totp") retainedRecoveryNonces.add(pairs[index]!.nonce);
      }
    }
    const stopped = results.filter((result) => result.status === "stopped").length;
    const failed = results.length - success - manualActionRequired - stopped;
    const status: ChatGptLoginBatchResult["status"] = signal?.aborted || stopped
      ? "stopped"
      : failed || manualActionRequired
        ? success > 0 || manualActionRequired > 0 ? "partial" : "failed"
        : "success";

    await logger.write({
      action: "chatgpt:batch-complete",
      status: status === "success" ? "success" : "warning",
      message: `ChatGPT extension auto-login finished: ${success} succeeded, ${manualActionRequired} need manual action, ${failed} failed`,
      details: {
        chatgptStatus: "batch-complete",
        total: results.length,
        success,
        manualActionRequired,
        failed,
        stopped,
        outcomeStatus: status
      }
    });

    return {
      status,
      total: results.length,
      success,
      manualActionRequired,
      failed,
      stopped,
      results
    };
  } catch (error) {
    if (autoCreateOfferGate && launchStage !== "run") for (const pair of pairs) await logger.write({
      action: "auto-create:run-stage", status: "warning", profileName: pair.profile.name,
      profileId: pair.profile.profileId, details: { stage: launchStage === "bridge" ? "run_bridge_failed" : "run_before_dispatch_failed",
        aborted: Boolean(signal?.aborted), reasonCode: loginBatchFailureReason(error), ...nativeAuthFailureFields(error) }
    }).catch(() => undefined);
    throw error;
  } finally {
    for (const pair of pairs) {
      pair.eventController.abort();
      if (signal?.aborted || !retainedRecoveryNonces.has(pair.nonce)) bridge.clearNonce(pair.nonce);
    }
    collectPendingLogWrites = false;
    await Promise.allSettled(pendingLogWrites);
    if (retainBridgeForManualReopen) {
      if (retainListenerForManualReopen) {
        const listenerExpiry = setTimeout(
          detachBatchListener,
          CHATGPT_LOGIN_JOB_TIMEOUT_MS
        );
        listenerExpiry.unref?.();
      } else {
        detachBatchListener();
      }
    } else {
      detachBatchListener();
      await bridge.stop();
    }
  }
}

export async function loginChatGptForCreatedProfilesBatch(
  options: Parameters<typeof loginChatGptForCreatedProfilesBatchImpl>[0]
): Promise<ChatGptLoginBatchResult> {
  if (options.autoCreateOfferGate && options.validationScenario) throw new Error("AUTO_CREATE_VALIDATION_SCENARIO_FORBIDDEN");
  const owned = options.createdProfiles.flatMap(profile => profile.profileId && profile.extensionNonce
    ? [{ id: profile.profileId, nonce: profile.extensionNonce }] : []);
  const nonces = options.createdProfiles.map(profile => profile.extensionNonce).filter((nonce): nonce is string => Boolean(nonce));
  activeLoginProfileOwners.begin(nonces);
  for (const entry of owned) activeLoginProfileOwners.claim(entry.id, entry.nonce);
  try {
    return await loginChatGptForCreatedProfilesBatchImpl(options);
  } catch (error) {
    if (options.autoCreateOfferGate) {
      const reasonCode = loginBatchFailureReason(error);
      await Promise.allSettled(options.createdProfiles.map((profile) => options.logger.write({
        action: "auto-create:run-stage", status: "warning", profileName: profile.name,
        profileId: profile.profileId, details: { stage: "run_batch_failed", reasonCode, ...nativeAuthFailureFields(error) }
      })));
    }
    throw error;
  } finally {
    activeLoginProfileOwners.end(nonces);
  }
}
