import { randomInt, randomUUID } from "node:crypto";
import { GpmApiClient, GpmApiError } from "../gpm/apiClient.js";
import { ChatGptExtensionBridge, CHATGPT_LOGIN_JOB_TIMEOUT_MS, EXPECTED_CHATGPT_HELPER_VERSION, chatGptStartupUrl, generateChatGptLoginNonce } from "./chatgptExtensionBridge.js";
import type { ChatGptExtensionEvent } from "./chatgptExtensionBridge.js";
import { CHATGPT_MANUAL_RECOVERY_TTL_MS } from "./chatgptExtensionBridge.js";
import { acquirePersistentChatGptBridge, supportsPersistentChatGptBridgeRuntime } from "./chatgptExtensionBridgeRuntime.js";
import type { ChatGptAccountInput, ChatGptLoginBatchResult, ChatGptLoginJobStatus, ChatGptLoginResult, ChatGptLoginState } from "./chatgptLoginTypes.js";
import type { Logger } from "../utils/logger.js";
import { GpmProvider, gpmProviderInstanceId } from "./browserProviders/gpmProvider.js";
import type { ProfileRef } from "./browserProviders/types.js";
import { loadChatGptAccountsForQuickCreate, prepareQuickCreateProfiles } from "./quickCreateService.js";
import { recordGpmProfile } from "./gpmProfileLedger.js";
import { prepareLoginWindowPlacement } from "./chatgptLoginBatchService.js";
import type { QuickCreateOptions, RuntimeSettings } from "./types.js";
import { prepareGpmLegacyHelper, syncChatGptExtensionToGpmGlobal } from "./chatgptExtensionSyncService.js";
import { abortableDelay } from "../utils/retry.js";
import type { GpmStartOptions } from "../gpm/apiClient.js";
import type { ProfileRuntimeHandle } from "./browserProviders/types.js";
import { validateGpmLegacyExtensionPaths } from "./gpmExtensionPreflight.js";
import { gpmCreationOsPayload, resolveGpmCreationSettings, type GpmCreationSettings } from "./gpmCreationPolicy.js";

export interface GpmCreatedItem {
  itemId: string;
  originalIndex: number;
  profile: ProfileRef;
  proxyPreview?: string;
  accountUsername?: string;
  createConfirmed: boolean;
  configurationAccepted: boolean;
  fingerprintVerified: "unverified";
}

const GPM_CHATGPT_STARTUP_URL = "https://chatgpt.com/";

export function bindGpmAccountsToCreatedItems<T extends { originalIndex: number }>(items: T[], accounts: ChatGptAccountInput[]): ChatGptAccountInput[] {
  return items.map((item) => {
    const account = accounts[item.originalIndex];
    if (!account) throw new Error(`Missing ChatGPT account for planned item ${item.originalIndex + 1}.`);
    return account;
  });
}

function maskedUsername(username: string): string {
  const at = username.indexOf("@");
  if (at <= 1) return "***";
  return `${username.slice(0, 2)}***${username.slice(at)}`;
}

export function serializeGpmRawProxy(
  profile: Awaited<ReturnType<typeof prepareQuickCreateProfiles>>["profiles"][number],
  apiVersion: "v1" | "v3" = "v1"
): string {
  const proxy = profile.proxy;
  if (!proxy) return "";
  if (apiVersion === "v3" && proxy.type !== "http" && proxy.type !== "socks5") {
    throw new Error(`GPMLogin 4 API v3 does not document ${proxy.type} proxies. Use HTTP or SOCKS5.`);
  }
  const prefix = apiVersion === "v3" && proxy.type === "http" ? "" : `${proxy.type}://`;
  if (!proxy.username) return `${prefix}${proxy.host}:${proxy.port}`;
  const password = proxy.password ?? "";
  if (proxy.username.includes(":") || password.includes(":")) {
    throw new Error("GPM authenticated proxy username and password cannot contain ':' because its canonical proxy format is protocol://host:port:username:password.");
  }
  if (/\s/.test(proxy.username) || /\s/.test(password)) {
    throw new Error("GPM authenticated proxy username and password cannot contain whitespace.");
  }
  return `${prefix}${proxy.host}:${proxy.port}:${proxy.username}:${password}`;
}

export function buildGpmCreateBody(input: {
  apiVersion: "v1" | "v3";
  name: string;
  rawProxy: string;
  browserVersion: string;
  groupId: string;
  groupName?: string;
  correlation: string;
  gpmProfile?: GpmCreationSettings;
}, chooseIndex: (max: number) => number = randomInt): Record<string, unknown> {
  const gpmProfile = resolveGpmCreationSettings(input.gpmProfile);
  if (input.apiVersion === "v3") {
    if (!input.browserVersion.trim()) {
      throw new Error("GPMLogin 4 requires an explicit installed Chromium version before profile creation.");
    }
    return {
      profile_name: input.name,
      group_name: input.groupName,
      browser_core: "chromium",
      browser_name: "Chrome",
      browser_version: input.browserVersion || undefined,
      is_random_browser_version: false,
      raw_proxy: input.rawProxy,
      startup_urls: GPM_CHATGPT_STARTUP_URL,
      is_masked_font: true,
      is_noise_canvas: true,
      is_noise_webgl: true,
      is_noise_client_rect: true,
      is_noise_audio_context: true,
      is_random_screen: true,
      is_masked_webgl_data: true,
      is_masked_media_device: true,
      ...gpmCreationOsPayload(input.apiVersion, gpmProfile, chooseIndex),
      webrtc_mode: 2
    };
  }
  const body: Record<string, unknown> = {
    name: input.name,
    browser_type: 1,
    browser_version: input.browserVersion || undefined,
    ...gpmCreationOsPayload(input.apiVersion, gpmProfile, chooseIndex),
    raw_proxy: input.rawProxy,
    canvas_mode: 1,
    client_rect_mode: 1,
    webgl_image_mode: 1,
    webrtc_mode: 4,
    note: input.correlation
  };
  if (input.groupId) body.group_id = input.groupId;
  return body;
}

function terminalStatus(state: ChatGptLoginState | undefined, status: ChatGptLoginJobStatus | undefined): ChatGptLoginJobStatus {
  if (status) return status;
  if (state === "logged_in") return "login_success";
  if (state === "manual_action_required") return "manual_action_required";
  if (state === "invalid_credentials") return "invalid_credentials";
  if (state === "invalid_totp") return "invalid_totp";
  if (state === "proxy_or_page_slow") return "proxy_or_page_slow";
  return "failed";
}
function successfulLoginStatus(status: ChatGptLoginJobStatus): boolean {
  return ["login_success", "already_logged_in", "claim_offer_waiting_for_user", "claim_offer_completed"].includes(status);
}
function progressStatus(event: { type: string; status?: ChatGptLoginJobStatus; state?: ChatGptLoginState }): ChatGptLoginJobStatus {
  if (event.status) return event.status;
  if (event.type === "account_released") return event.state === "password_step" ? "filling_password" : "filling_email";
  if (event.type === "totp_released") return "filling_totp";
  if (event.type === "automation_receipt") return event.state === "totp_step" ? "filling_totp" : event.state === "password_step" ? "filling_password" : "filling_email";
  if (event.state === "manual_action_required") return "manual_action_required";
  if (event.state === "logged_in") return event.type === "result" ? "login_success" : "chatgpt_tab_ready";
  return "chatgpt_tab_ready";
}

function isProfileInUseAfterStop(error: unknown): boolean {
  return error instanceof GpmApiError
    && error.code === "business"
    && /:\s*ProfileInUse\s*$/i.test(error.message);
}

function isTrialProfileLimit(error: unknown): boolean {
  return error instanceof GpmApiError
    && error.code === "business"
    && /:\s*(?:TrialProfileLimitReached|Quá giới hạn profile của License dùng thử)\s*$/iu.test(error.message);
}

export async function startGpmProfileAfterExplicitStop(
  provider: Pick<GpmProvider, "startProfile">,
  profile: ProfileRef,
  signal?: AbortSignal,
  options?: GpmStartOptions,
  dependencies: { sleep?: typeof abortableDelay; now?: () => number } = {}
): Promise<ProfileRuntimeHandle> {
  const sleep = dependencies.sleep ?? abortableDelay;
  const now = dependencies.now ?? Date.now;
  const deadline = now() + 10_000;
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new Error("Job stopped by user.");
    try {
      return await provider.startProfile(profile, signal, options);
    } catch (error) {
      if (!isProfileInUseAfterStop(error)) throw error;
      const remaining = deadline - now();
      if (remaining <= 0) throw error;
      await sleep(Math.min(500, remaining), signal);
    }
  }
}

const GPM_LOGIN_ATTEMPT_INACTIVITY_MS = 15_000;

async function loginCreatedGpmProfilesUntilStopped(
  provider: Pick<GpmProvider, "updateProfile" | "startProfile">,
  items: GpmCreatedItem[],
  accounts: ChatGptAccountInput[],
  maxParallel: number,
  logger: Logger,
  signal: AbortSignal,
  bridge: ChatGptExtensionBridge,
  endpointPort: number,
  placementPlan: Awaited<ReturnType<typeof prepareLoginWindowPlacement>> | undefined,
  dependencies: {
    inputTransport?: "browser" | "dom";
    startupBaseUrl?: string;
  }
): Promise<ChatGptLoginBatchResult> {
  type AttemptEvent = ChatGptExtensionEvent & { loginAttemptId?: string };
  type AttemptContext = {
    index: number;
    item: GpmCreatedItem;
    account: ChatGptAccountInput;
    maskedAccount: string;
    nonce: string;
    attempts: number;
    currentAttemptId?: string;
    lastResultKey?: string;
  };

  const results: ChatGptLoginResult[] = new Array(items.length);
  const contexts = items.map((item, index): AttemptContext => ({
    index,
    item,
    account: accounts[index]!,
    maskedAccount: maskedUsername(accounts[index]!.username),
    nonce: generateChatGptLoginNonce(),
    attempts: 0
  }));
  if (signal.aborted) {
    const stoppedResults = contexts.map((context): ChatGptLoginResult => ({
      profile: context.item.profile.name,
      username: context.maskedAccount,
      status: "stopped",
      state: "unknown",
      attempts: 0,
      proxyRotateUsed: false,
      message: "Login monitoring stopped before profile launch."
    }));
    return { status: "stopped", total: stoppedResults.length, success: 0, manualActionRequired: 0, failed: 0, stopped: stoppedResults.length, results: stoppedResults };
  }
  const contextByNonce = new Map(contexts.map((context) => [context.nonce, context]));
  const readyLogins = new Map<string, string>();
  const activeLogins = new Map<string, string>();
  const inactivityTimers = new Map<string, NodeJS.Timeout>();
  let cleanedUp = false;

  const clearInactivityTimer = (nonce: string) => {
    const timer = inactivityTimers.get(nonce);
    if (timer) clearTimeout(timer);
    inactivityTimers.delete(nonce);
  };
  const releaseReadyLogins = () => {
    if (signal.aborted) return;
    for (const [nonce, attemptId] of readyLogins) {
      if (activeLogins.size >= maxParallel) break;
      readyLogins.delete(nonce);
      if (!bridge.releaseHold(nonce)) continue;
      activeLogins.set(nonce, attemptId);
      const timer = setTimeout(() => {
        inactivityTimers.delete(nonce);
        if (activeLogins.get(nonce) !== attemptId) return;
        const attemptBridge = bridge as ChatGptExtensionBridge & {
          rearmLoginHold?: (jobNonce: string, loginAttemptId?: string) => boolean;
        };
        attemptBridge.rearmLoginHold?.(nonce, attemptId === "legacy" ? undefined : attemptId);
        activeLogins.delete(nonce);
        releaseReadyLogins();
      }, GPM_LOGIN_ATTEMPT_INACTIVITY_MS);
      timer.unref?.();
      inactivityTimers.set(nonce, timer);
    }
  };
  const releaseActiveLogin = (nonce: string) => {
    clearInactivityTimer(nonce);
    activeLogins.delete(nonce);
    releaseReadyLogins();
  };
  const rearmAndReleaseActiveLogin = (nonce: string, attemptId: string) => {
    const attemptBridge = bridge as ChatGptExtensionBridge & {
      rearmLoginHold?: (jobNonce: string, loginAttemptId?: string) => boolean;
    };
    attemptBridge.rearmLoginHold?.(nonce, attemptId === "legacy" ? undefined : attemptId);
    releaseActiveLogin(nonce);
  };
  const refreshActiveLogin = (nonce: string, attemptId: string) => {
    if (activeLogins.get(nonce) !== attemptId) return;
    clearInactivityTimer(nonce);
    const timer = setTimeout(() => {
      inactivityTimers.delete(nonce);
      if (activeLogins.get(nonce) !== attemptId) return;
      const attemptBridge = bridge as ChatGptExtensionBridge & {
        rearmLoginHold?: (jobNonce: string, loginAttemptId?: string) => boolean;
      };
      attemptBridge.rearmLoginHold?.(nonce, attemptId === "legacy" ? undefined : attemptId);
      activeLogins.delete(nonce);
      releaseReadyLogins();
    }, GPM_LOGIN_ATTEMPT_INACTIVITY_MS);
    timer.unref?.();
    inactivityTimers.set(nonce, timer);
  };

  const onProgress = (rawEvent: ChatGptExtensionEvent) => {
    const event = rawEvent as AttemptEvent;
    const context = contextByNonce.get(event.nonce);
    if (!context || signal.aborted) return;
    const attemptId = event.loginAttemptId || "legacy";
    if (event.type === "presence" && context.currentAttemptId !== attemptId) {
      releaseActiveLogin(event.nonce);
      readyLogins.delete(event.nonce);
      context.currentAttemptId = attemptId;
    }
    if (event.notes === "validation_hold_launch_ready") {
      if (activeLogins.get(event.nonce) !== attemptId) {
        readyLogins.set(event.nonce, attemptId);
        releaseReadyLogins();
      }
    } else if (activeLogins.get(event.nonce) === attemptId) {
      if (
        event.type === "result"
        || event.state === "logged_in"
        || event.state === "manual_action_required"
        || event.state === "proxy_or_page_slow"
      ) rearmAndReleaseActiveLogin(event.nonce, attemptId);
      else if (event.type === "presence" && !["email_step", "password_step", "totp_step", "offer_prompt"].includes(event.state ?? "unknown")) {
        rearmAndReleaseActiveLogin(event.nonce, attemptId);
      }
      else refreshActiveLogin(event.nonce, attemptId);
    }

    const status = event.type === "result" ? terminalStatus(event.state, event.status) : progressStatus(event);
    if (event.type === "result") {
      const resultKey = event.loginAttemptId
        ? `${event.loginAttemptId}:${status}`
        : `${event.timestamp || "event"}:${status}:${event.notes || ""}`;
      if (context.lastResultKey === resultKey) return;
      context.lastResultKey = resultKey;
      context.attempts += 1;
      results[context.index] = {
        profile: context.item.profile.name,
        username: context.maskedAccount,
        status,
        state: event.state ?? "unknown",
        attempts: context.attempts,
        proxyRotateUsed: false,
        message: event.notes
      };
    }
    const write = logger.write({
      action: `chatgpt:${status}`,
      profile: context.item.profile.name,
      status: successfulLoginStatus(status) ? "success" : status === "manual_action_required" ? "warning" : "started",
      message: event.notes || `GPM helper event: ${event.type}`,
      details: {
        provider: "gpm",
        instanceId: context.item.profile.instanceId,
        profileId: context.item.profile.profileId,
        itemId: context.item.itemId,
        account: context.maskedAccount,
        extensionEvent: event.type,
        extensionState: event.state,
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion: event.helperVersion,
        loginAttemptId: event.loginAttemptId
      }
    });
    void write.catch(() => undefined);
  };

  bridge.on("event", onProgress);
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const timer of inactivityTimers.values()) clearTimeout(timer);
    inactivityTimers.clear();
    readyLogins.clear();
    activeLogins.clear();
    bridge.off("event", onProgress);
    for (const context of contexts) bridge.clearNonce(context.nonce);
  };
  let resolveStop!: () => void;
  const stopPromise = new Promise<void>((resolve) => { resolveStop = resolve; });
  const onAbort = () => {
    // Credential revocation is synchronous with Operator Stop, even if a GPM
    // start request is still waiting to return.
    cleanup();
    resolveStop();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    for (const context of contexts) {
      signal.throwIfAborted();
      bridge.registerJob({
        profileName: context.item.profile.name,
        browserProvider: "gpm",
        account: context.account,
        nonce: context.nonce,
        ttlMs: CHATGPT_LOGIN_JOB_TIMEOUT_MS,
        loginUntilStopped: true,
        holdState: "launch_ready"
      });
    }
    // Re-publish native relay state after the Stop-bound jobs establish their
    // effectively unbounded Operator lifetime and before any profile can open.
    await bridge.start();
  } catch (error) {
    cleanup();
    signal.removeEventListener("abort", onAbort);
    throw error;
  }
  let next = 0;
  const monitors: Promise<void>[] = [];
  const monitorItem = async (context: AttemptContext, launchFinished: () => void) => {
    let boundStartupUrl = false;
    let launchReleased = false;
    const releaseLaunch = () => {
      if (launchReleased) return;
      launchReleased = true;
      launchFinished();
    };
    try {
      signal.throwIfAborted();
      const startupUrl = chatGptStartupUrl(
        context.nonce,
        endpointPort,
        dependencies.startupBaseUrl,
        dependencies.inputTransport ?? "browser"
      );
      await provider.updateProfile(context.item.profile.profileId, { startup_urls: startupUrl }, signal);
      boundStartupUrl = true;
      await logger.write({ action: "chatgpt:starting_profile", profile: context.item.profile.name, status: "started", message: "Starting GPM profile with a Stop-bound helper nonce", details: { provider: "gpm", instanceId: context.item.profile.instanceId, profileId: context.item.profile.profileId } });
      const slot = placementPlan?.slots[context.index];
      try {
        await provider.startProfile(context.item.profile, signal, slot ? {
          windowPosition: { x: slot.left, y: slot.top },
          windowSize: { width: slot.width, height: slot.height },
          windowScale: 1
        } : undefined);
        signal.throwIfAborted();
        await logger.write({ action: "chatgpt:profile_opened", profile: context.item.profile.name, status: "success", message: "GPM profile launch confirmed; helper login remains available until Stop", details: { provider: "gpm", profileId: context.item.profile.profileId, itemId: context.item.itemId } });
      } catch (error) {
        if (signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        if (!successfulLoginStatus(results[context.index]?.status ?? "failed")) {
          results[context.index] = { profile: context.item.profile.name, username: context.maskedAccount, status: "failed", state: "unknown", attempts: 1, proxyRotateUsed: false, message };
        }
        await logger.write({
          action: error instanceof GpmApiError && error.code === "timeout" ? "chatgpt:start_reconciling" : "chatgpt:failed",
          profile: context.item.profile.name,
          status: "warning",
          message: error instanceof GpmApiError && error.code === "timeout"
            ? "GPM start timed out; the bound helper job remains available for a manual profile reopen until Stop"
            : `${message} The bound helper job remains available for a manual profile reopen until Stop.`,
          details: { provider: "gpm", profileId: context.item.profile.profileId }
        });
      } finally {
        releaseLaunch();
      }
      await stopPromise;
    } catch (error) {
      releaseLaunch();
      // A transport failure can occur after GPM saved the bound startup URL.
      // Keep that exact nonce usable, without dispatching an uncertain start.
      const ambiguousBinding = !boundStartupUrl && error instanceof GpmApiError &&
        ["timeout", "offline", "contract"].includes(error.code);
      if (!boundStartupUrl && !ambiguousBinding) bridge.clearNonce(context.nonce);
      if (!signal.aborted) {
        results[context.index] = { profile: context.item.profile.name, username: context.maskedAccount, status: "failed", state: "unknown", attempts: 1, proxyRotateUsed: false, message: error instanceof Error ? error.message : String(error) };
        await logger.write({ action: "chatgpt:failed", profile: context.item.profile.name, status: ambiguousBinding ? "warning" : "failed", message: ambiguousBinding
          ? "GPM startup URL update was not confirmed. The helper job remains available until Stop if GPM saved the URL; no profile start was dispatched."
          : error instanceof Error ? error.message : String(error), details: { provider: "gpm", profileId: context.item.profile.profileId } });
      }
      if (ambiguousBinding) await stopPromise;
    }
  };
  const launchWorker = async () => {
    while (next < contexts.length && !signal.aborted) {
      const context = contexts[next++]!;
      let launchFinished!: () => void;
      const launched = new Promise<void>((resolve) => { launchFinished = resolve; });
      const monitor = monitorItem(context, launchFinished);
      monitors.push(monitor);
      void monitor.catch(() => undefined);
      await launched;
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(2, contexts.length) }, launchWorker));
    await Promise.all(monitors);
  } finally {
    cleanup();
    signal.removeEventListener("abort", onAbort);
  }

  for (const context of contexts) {
    if (successfulLoginStatus(results[context.index]?.status ?? "failed")) continue;
    results[context.index] = {
      profile: context.item.profile.name,
      username: context.maskedAccount,
      status: "stopped",
      state: results[context.index]?.state ?? "unknown",
      attempts: results[context.index]?.attempts ?? 0,
      proxyRotateUsed: false,
      message: "Login monitoring stopped by user."
    };
  }
  const success = results.filter((result) => successfulLoginStatus(result.status)).length;
  const stoppedCount = results.length - success;
  await logger.write({ action: "chatgpt:batch-complete", status: "warning", message: `ChatGPT login monitoring stopped: ${success} profile(s) had a successful latest result`, details: { provider: "gpm", success, stopped: stoppedCount, outcomeStatus: "stopped" } });
  return { status: "stopped", total: results.length, success, manualActionRequired: 0, failed: 0, stopped: stoppedCount, results };
}

export async function loginCreatedGpmProfiles(
  provider: Pick<GpmProvider, "updateProfile" | "startProfile">,
  items: GpmCreatedItem[],
  accounts: ChatGptAccountInput[],
  maxParallel: number,
  autoArrangeProfileWindows: boolean,
  logger: Logger,
  signal?: AbortSignal,
  dependencies: {
    bridge?: ChatGptExtensionBridge;
    persistentBridge?: boolean;
    inputTransport?: "browser" | "dom";
    startupBaseUrl?: string;
    startReconciliationTimeoutMs?: number;
    loginUntilStopped?: boolean;
  } = {}
): Promise<ChatGptLoginBatchResult> {
  const loginUntilStopped = dependencies.loginUntilStopped ?? Boolean(signal);
  if (loginUntilStopped && !signal) {
    throw new Error("Stop-bound ChatGPT login monitoring requires an Operator cancellation signal.");
  }
  const persistentBridge = dependencies.persistentBridge ?? supportsPersistentChatGptBridgeRuntime();
  const bridge = dependencies.bridge ?? (persistentBridge ? await acquirePersistentChatGptBridge() : new ChatGptExtensionBridge());
  const endpoint = await bridge.start();
  const results: ChatGptLoginResult[] = new Array(items.length);
  if (!Number.isInteger(maxParallel) || !Number.isFinite(maxParallel) || maxParallel < 1) throw new Error("GPM parallel login limit must be a positive integer.");
  let next = 0;
  const placementPlan = autoArrangeProfileWindows
    ? await prepareLoginWindowPlacement(items.map((item) => item.profile.name)).catch(async (error) => {
        await logger.write({ action: "chatgpt:window-arrange-plan", status: "warning", message: `GPM window geometry could not be prepared: ${error instanceof Error ? error.message : String(error)}`, details: { provider: "gpm", geometryAppliedAtStart: false } });
        return undefined;
      })
    : undefined;
  if (loginUntilStopped) {
    try {
      return await loginCreatedGpmProfilesUntilStopped(
        provider,
        items,
        accounts,
        maxParallel,
        logger,
        signal!,
        bridge,
        endpoint.port,
        placementPlan,
        dependencies
      );
    } finally {
      if (!persistentBridge) await bridge.stop();
    }
  }
  const batchNonces = new Set<string>();
  const nonceContexts = new Map<string, { item: GpmCreatedItem; maskedAccount: string }>();
  const retainedRecoveryNonces = new Set<string>();
  const readyLogins = new Set<string>();
  const activeLogins = new Set<string>();
  const completedLogins = new Set<string>();
  // All opened profiles share one bridge listener rather than adding two
  // EventEmitter listeners per profile for the entire login timeout.
  const eventWaiters = new Set<(event: ChatGptExtensionEvent) => void>();
  const waitForBatchEvent = (predicate: (event: ChatGptExtensionEvent) => boolean, waiterSignal: AbortSignal): Promise<ChatGptExtensionEvent> => new Promise((resolve, reject) => {
    if (waiterSignal.aborted) {
      reject(waiterSignal.reason ?? new Error("ChatGPT extension bridge wait was aborted."));
      return;
    }
    const cleanup = () => {
      clearTimeout(timeout);
      eventWaiters.delete(onEvent);
      waiterSignal.removeEventListener("abort", onAbort);
    };
    const onEvent = (event: ChatGptExtensionEvent) => {
      if (!predicate(event)) return;
      cleanup();
      resolve(event);
    };
    const onAbort = () => {
      cleanup();
      reject(waiterSignal.reason ?? new Error("ChatGPT extension bridge wait was aborted."));
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for ChatGPT extension bridge event."));
    }, CHATGPT_LOGIN_JOB_TIMEOUT_MS + 5_000);
    eventWaiters.add(onEvent);
    waiterSignal.addEventListener("abort", onAbort, { once: true });
  });
  const releaseReadyLogins = () => {
    if (signal?.aborted) return;
    for (const nonce of readyLogins) {
      if (activeLogins.size >= maxParallel) break;
      readyLogins.delete(nonce);
      if (!completedLogins.has(nonce) && bridge.releaseHold(nonce)) activeLogins.add(nonce);
    }
  };
  let batchFinished = false;
  const onProgress = (event: ChatGptExtensionEvent) => {
    if (!batchNonces.has(event.nonce)) return;
    for (const waiter of eventWaiters) waiter(event);
    if (event.notes === "validation_hold_launch_ready" && !completedLogins.has(event.nonce) && !activeLogins.has(event.nonce)) {
      readyLogins.add(event.nonce);
      releaseReadyLogins();
    }
    const status = event.type === "result" ? terminalStatus(event.state, event.status) : progressStatus(event);
    if (event.type === "result" && !retainedRecoveryNonces.has(event.nonce)) return;
    const context = nonceContexts.get(event.nonce);
    const write = logger.write({
      action: `chatgpt:${status}`,
      profile: context?.item.profile.name ?? event.profileName,
      status: successfulLoginStatus(status) ? "success" : status === "manual_action_required" ? "warning" : "started",
      message: event.notes || `GPM helper event: ${event.type}`,
      details: {
        provider: "gpm",
        instanceId: context?.item.profile.instanceId,
        profileId: context?.item.profile.profileId,
        itemId: context?.item.itemId,
        account: context?.maskedAccount,
        extensionEvent: event.type,
        extensionState: event.state,
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion: event.helperVersion
      }
    });
    void write.catch(() => undefined);
    if (event.type === "result" && retainedRecoveryNonces.has(event.nonce) && status !== "manual_action_required") {
      retainedRecoveryNonces.delete(event.nonce);
      nonceContexts.delete(event.nonce);
      bridge.clearNonce(event.nonce);
      if (batchFinished && retainedRecoveryNonces.size === 0) bridge.off("event", onProgress);
    }
  };
  bridge.on("event", onProgress);
  const monitorItem = async (index: number, launchFinished: () => void) => {
    const item = items[index]!;
    const account = accounts[index]!;
    const nonce = generateChatGptLoginNonce();
    batchNonces.add(nonce);
    nonceContexts.set(nonce, { item, maskedAccount: maskedUsername(account.username) });
    bridge.registerJob({ profileName: item.profile.name, browserProvider: "gpm", account, nonce, ttlMs: CHATGPT_LOGIN_JOB_TIMEOUT_MS, holdState: "launch_ready" });
    const waiterController = new AbortController();
    const waiterSignal = signal ? AbortSignal.any([signal, waiterController.signal]) : waiterController.signal;
    let preserveRecovery = false;
    let boundStartupUrl = false;
    try {
      if (signal?.aborted) throw signal.reason ?? new Error("Job stopped by user.");
      const startupUrl = chatGptStartupUrl(nonce, endpoint.port, dependencies.startupBaseUrl, dependencies.inputTransport ?? "browser");
      await provider.updateProfile(item.profile.profileId, { startup_urls: startupUrl }, signal);
      boundStartupUrl = true;
      await logger.write({ action: "chatgpt:starting_profile", profile: item.profile.name, status: "started", message: "Starting GPM profile with a bound helper nonce", details: { provider: "gpm", instanceId: item.profile.instanceId, profileId: item.profile.profileId } });
      const eventPromise = waitForBatchEvent(
        (candidate) => candidate.nonce === nonce && (candidate.type === "result" || candidate.status === "extension_not_reloaded"),
        waiterSignal
      );
      void eventPromise.catch(() => undefined);
      // Observe the exact job before dispatch: a timed-out start may still
      // open its window, and its helper can report before the API rejects.
      const helperEvidencePromise = waitForBatchEvent(
        (candidate) => candidate.nonce === nonce && candidate.type !== "presence_no_nonce" && candidate.type !== "denied",
        waiterSignal
      );
      void helperEvidencePromise.catch(() => undefined);
      const slot = placementPlan?.slots[index];
      try {
        await provider.startProfile(item.profile, signal, slot ? {
          windowPosition: { x: slot.left, y: slot.top },
          windowSize: { width: slot.width, height: slot.height },
          windowScale: 1
        } : undefined);
      } catch (error) {
        if (!(error instanceof GpmApiError) || error.code !== "timeout" || signal?.aborted) throw error;
        await logger.write({ action: "chatgpt:start_reconciling", profile: item.profile.name, status: "warning", message: "GPM start timed out; waiting for this profile's helper without retrying start", details: { provider: "gpm", profileId: item.profile.profileId } });
        const deadlineController = new AbortController();
        const deadlineSignal = AbortSignal.any([waiterSignal, deadlineController.signal]);
        try {
          await Promise.race([
            helperEvidencePromise,
            abortableDelay(dependencies.startReconciliationTimeoutMs ?? 90_000, deadlineSignal).then(() => {
              throw new Error(`${error.message} No helper evidence arrived for this job within the start reconciliation deadline.`);
            })
          ]);
        } finally {
          deadlineController.abort();
        }
      }
      launchFinished();
      await logger.write({ action: "chatgpt:profile_opened", profile: item.profile.name, status: "success", message: "GPM profile launch confirmed; monitoring helper login independently", details: { provider: "gpm", profileId: item.profile.profileId, itemId: item.itemId } });
      // Helper presence confirms the launch only; success still requires a
      // terminal result from the same nonce.
      const event = await eventPromise;
      const status = terminalStatus(event.state, event.status);
      preserveRecovery = status === "manual_action_required";
      if (preserveRecovery) {
        bridge.retainForManualRecovery(nonce);
        retainedRecoveryNonces.add(nonce);
      }
      results[index] = { profile: item.profile.name, username: maskedUsername(account.username), status, state: event.state ?? "unknown", attempts: 1, proxyRotateUsed: false, message: event.notes };
      await logger.write({ action: `chatgpt:${status}`, profile: item.profile.name, status: successfulLoginStatus(status) ? "success" : status === "manual_action_required" ? "warning" : "failed", message: successfulLoginStatus(status) ? "ChatGPT login succeeded through the helper in GPM" : event.notes ?? status, details: {
        provider: "gpm", instanceId: item.profile.instanceId, profileId: item.profile.profileId,
        extensionEvent: event.type, expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION, helperVersion: event.helperVersion
      } });
    } catch (error) {
      waiterController.abort(error);
      const stopped = Boolean(signal?.aborted);
      results[index] = { profile: item.profile.name, username: maskedUsername(account.username), status: stopped ? "stopped" : "failed", state: "unknown", attempts: 1, proxyRotateUsed: false, message: error instanceof Error ? error.message : String(error) };
      await logger.write({ action: stopped ? "chatgpt:stopped" : "chatgpt:failed", profile: item.profile.name, status: stopped ? "warning" : "failed", message: error instanceof Error ? error.message : String(error), details: { provider: "gpm", profileId: item.profile.profileId } });
    } finally {
      launchFinished();
      if (boundStartupUrl && dependencies.startupBaseUrl && !preserveRecovery && !signal?.aborted) {
        try {
          await provider.updateProfile(item.profile.profileId, { startup_urls: dependencies.startupBaseUrl });
        } catch (error) {
          await logger.write({ action: "chatgpt:startup-url-restore", profile: item.profile.name, status: "warning", message: `GPM startup URL could not be restored: ${error instanceof Error ? error.message : String(error)}`, details: { provider: "gpm", profileId: item.profile.profileId } });
        }
      }
      completedLogins.add(nonce);
      readyLogins.delete(nonce);
      activeLogins.delete(nonce);
      releaseReadyLogins();
      waiterController.abort();
      if (!preserveRecovery) {
        bridge.clearNonce(nonce);
        nonceContexts.delete(nonce);
      }
    }
  };
  const monitors: Promise<void>[] = [];
  const launchWorker = async () => {
    while (next < items.length && !signal?.aborted) {
      const index = next++;
      let launchFinished!: () => void;
      const launched = new Promise<void>((resolve) => { launchFinished = resolve; });
      const monitor = monitorItem(index, launchFinished);
      // A logger failure must not strand the launch queue or leave a rejected
      // monitor unobserved while other profiles are still opening.
      monitors.push(monitor.finally(launchFinished));
      void monitors[monitors.length - 1]!.catch(() => undefined);
      await launched;
    }
  };
  // Launch capacity covers start confirmation/reconciliation only. Each
  // profile's terminal waiter continues independently after its slot is freed.
  try {
    await Promise.all(Array.from({ length: Math.min(2, items.length) }, launchWorker));
    await Promise.all(monitors);
    for (let index = next; index < items.length; index += 1) {
      results[index] = { profile: items[index]!.profile.name, username: maskedUsername(accounts[index]!.username), status: "stopped", state: "unknown", attempts: 0, proxyRotateUsed: false, message: "Job stopped before profile launch." };
    }
  }
  finally {
    batchFinished = true;
    if (retainedRecoveryNonces.size === 0) bridge.off("event", onProgress);
    else {
      const cleanup = setTimeout(() => {
        bridge.off("event", onProgress);
        nonceContexts.clear();
      }, CHATGPT_MANUAL_RECOVERY_TTL_MS + 1_000);
      cleanup.unref?.();
    }
    if (!persistentBridge) await bridge.stop();
  }
  const success = results.filter((result) => successfulLoginStatus(result.status)).length;
  const manualActionRequired = results.filter((result) => result.status === "manual_action_required").length;
  const stopped = results.filter((result) => result.status === "stopped").length;
  const failed = results.length - success - manualActionRequired - stopped;
  return { status: stopped ? "stopped" : failed || manualActionRequired ? (success ? "partial" : "failed") : "success", total: results.length, success, manualActionRequired, failed, stopped, results };
}

export async function runGpmQuickCreate(
  quantity: number,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal,
  options?: QuickCreateOptions,
  jobId: string = randomUUID(),
  dependencies: {
    allowUnauthenticatedPastedProxies?: boolean;
    recordProfile?: typeof recordGpmProfile;
    syncGpmHelper?: typeof syncChatGptExtensionToGpmGlobal;
    prepareLegacyHelper?: typeof prepareGpmLegacyHelper;
  } = {}
) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 60) throw new Error("Quick Create quantity must be an integer from 1 to 60.");
  const gpmProfile = resolveGpmCreationSettings(options?.gpmProfile);
  if (settings.gpm.apiVersion === "v3" && !settings.gpm.browserVersion.trim()) {
    throw new Error("GPMLogin 4 requires an explicit installed Chromium version before profile creation.");
  }
  const apiVersion = settings.gpm.apiVersion;
  const instanceId = gpmProviderInstanceId(apiVersion, settings.gpm.instanceId);
  const client = new GpmApiClient({ host: settings.gpm.host, port: settings.gpm.port, apiVersion, timeoutMs: settings.timeoutMs });
  const autoLogin = options?.chatGptAutoLogin;
  if (autoLogin?.enabled && (!Number.isInteger(autoLogin.maxParallelLogin) || !Number.isFinite(autoLogin.maxParallelLogin) || autoLogin.maxParallelLogin < 1)) {
    throw new Error("GPM parallel login limit must be a positive integer.");
  }
  let accounts: ChatGptAccountInput[] = [];
  try {
    if (apiVersion === "v3") await validateGpmLegacyExtensionPaths({ signal });
    let helperExtensionPath: string | undefined;
    if (autoLogin?.enabled) {
      const helperSync = apiVersion === "v3"
        ? await (dependencies.prepareLegacyHelper ?? prepareGpmLegacyHelper)({ expectedBuildId: EXPECTED_CHATGPT_HELPER_VERSION })
        : await (dependencies.syncGpmHelper ?? syncChatGptExtensionToGpmGlobal)({ expectedBuildId: EXPECTED_CHATGPT_HELPER_VERSION });
      if (apiVersion === "v3") helperExtensionPath = helperSync.path;
      await logger.write({
        action: "chatgpt:extension_sync",
        status: helperSync.status === "failed" ? "failed" : "success",
        message: helperSync.status === "copied" ? "ChatGPT helper was updated in the configured GPM extension directory" : helperSync.status === "already_current" ? "Configured GPM ChatGPT helper is current" : helperSync.error ?? "GPM ChatGPT helper sync failed",
        details: { provider: "gpm", installedHelperVersion: helperSync.version, installedHelperBuildId: helperSync.buildId }
      });
      if (helperSync.status === "failed") throw new Error(helperSync.error ?? "GPM ChatGPT helper sync failed.");
    }
    const provider = new GpmProvider(client, instanceId, {
      helperExtensionPath,
      ...(apiVersion === "v3" ? { languageCode: "th-TH" as const } : {})
    });
    const connection = await provider.inspectConnection(signal);
    if (autoLogin?.enabled && apiVersion === "v1" && (!connection.helper.installed || !connection.helper.active)) throw new Error("ChatGPT Login Helper is missing or inactive in GPM. Create-only remains available.");
    if (autoLogin?.enabled) {
      if (supportsPersistentChatGptBridgeRuntime()) {
        await acquirePersistentChatGptBridge();
      } else {
        const probeBridge = new ChatGptExtensionBridge();
        await probeBridge.start();
        await probeBridge.stop();
      }
    }
    await logger.write({ action: "gpm:preflight", status: "success", message: `GPM API ready: ${connection.sender || "sender unknown"}`, details: { provider: "gpm", helperInstalled: connection.helper.installed, helperActive: connection.helper.active, helperVersion: connection.helper.version, helperRuntimeVerified: false } });
    if (autoLogin?.enabled) accounts = (await loadChatGptAccountsForQuickCreate(autoLogin, quantity)).accounts;
    const existing = await provider.listProfiles(signal);
    const prepared = await prepareQuickCreateProfiles(existing.map((profile) => profile.name), quantity, settings, options, logger, {
      allowUnauthenticatedPastedProxies: dependencies.allowUnauthenticatedPastedProxies
    });
    // Validate and freeze every GPM proxy string before writing an intent or
    // dispatching the first create mutation. GPM v5 only activates an
    // authenticated proxy with its host-first canonical credential form.
    const rawProxies = prepared.profiles.map((profile) => serializeGpmRawProxy(profile, apiVersion));
    if (prepared.profiles.length !== quantity || rawProxies.length !== quantity) {
      throw new Error(`GPM create plan count mismatch: expected ${quantity}, prepared ${prepared.profiles.length}.`);
    }
    if (prepared.proxySource !== "direct" && rawProxies.some((proxy) => !proxy)) {
      throw new Error("GPM proxied create plan contains a profile without a proxy.");
    }
    const selectedGroup = connection.groupOptions.find((group) => group.id === settings.gpm.groupId);
    if (settings.gpm.groupId && !selectedGroup) {
      throw new Error(`Selected GPM group ${settings.gpm.groupId} is no longer available.`);
    }
    // Complete the entire create plan before removing any existing browser data.
    const createBodies = prepared.profiles.map((planned, index) => buildGpmCreateBody({
      apiVersion,
      name: planned.name,
      rawProxy: rawProxies[index]!,
      browserVersion: settings.gpm.browserVersion,
      groupId: settings.gpm.groupId,
      groupName: selectedGroup?.name,
      correlation: `gla:${jobId}:${index + 1}`,
      gpmProfile
    }));
    await logger.write({
      action: "gpm:create-plan",
      status: "success",
      message: `Prepared ${quantity} GPM profile payload(s)`,
      details: {
        provider: "gpm",
        proxySource: prepared.proxySource,
        proxyConfiguredCount: rawProxies.filter(Boolean).length,
        directCount: rawProxies.filter((proxy) => !proxy).length
      }
    });
    const existingIds = new Set(existing.map((profile) => profile.id));
    if (existingIds.size !== existing.length || existingIds.has("")) {
      throw new Error("GPM returned duplicate or empty profile IDs; cleanup cannot safely continue.");
    }
    await logger.write({ action: "gpm:cleanup-plan", status: "started", message: `Closing and deleting ${existing.length} existing GPM profile(s) across all groups before Create`, details: { provider: "gpm", instanceId, count: existing.length } });
    let deletedCount = 0;
    for (const profile of existing) {
      if (signal?.aborted) throw signal.reason ?? new Error("Job stopped by user before GPM cleanup completed.");
      try {
        await logger.write({ action: "gpm:cleanup:stop", profile: profile.name, status: "started", message: "Closing existing GPM profile before deletion", details: { provider: "gpm", instanceId, profileId: profile.id } });
        if (signal?.aborted) throw signal.reason ?? new Error("Job stopped by user before GPM close.");
        await provider.stopProfile(profile.id, signal);
        if (signal?.aborted) throw signal.reason ?? new Error("Job stopped by user before GPM deletion.");
        await logger.write({ action: "gpm:cleanup:delete", profile: profile.name, status: "started", message: "Deleting existing GPM profile", details: { provider: "gpm", instanceId, profileId: profile.id } });
        if (signal?.aborted) throw signal.reason ?? new Error("Job stopped by user before GPM deletion.");
        try {
          await provider.deleteProfile(profile.id, signal);
        } catch (error) {
          if (!(error instanceof GpmApiError) || !["timeout", "offline", "contract"].includes(error.code) || signal?.aborted) throw error;
          // A timed-out delete may already have committed. Read the complete
          // profile list once; never repeat the destructive request blindly.
          const afterAmbiguousDelete = await provider.listProfiles(signal);
          if (afterAmbiguousDelete.some((candidate) => candidate.id === profile.id)) throw error;
        }
        deletedCount += 1;
        await logger.write({ action: "gpm:cleanup:deleted", profile: profile.name, status: "success", message: "Existing GPM profile deletion acknowledged", details: { provider: "gpm", instanceId, profileId: profile.id, deletedCount, total: existing.length } });
      } catch (error) {
        await logger.write({ action: "gpm:cleanup:failed", profile: profile.name, status: "failed", message: error instanceof Error ? error.message : String(error), details: { provider: "gpm", instanceId, profileId: profile.id, deletedCount, total: existing.length } });
        throw new Error(`GPM cleanup stopped after ${deletedCount}/${existing.length} deletion(s); no new profiles were created. Failed at ${profile.name} (${profile.id}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
    if (signal?.aborted) throw signal.reason ?? new Error("Job stopped by user before GPM creation.");
    const afterCleanup = await provider.listProfiles(signal);
    if (afterCleanup.length !== 0) {
      const message = `GPM cleanup is incomplete: ${afterCleanup.length} profile(s) remain; no new profiles were created.`;
      await logger.write({ action: "gpm:cleanup:failed", status: "failed", message, details: { provider: "gpm", instanceId, deletedCount, remainingCount: afterCleanup.length } });
      throw new Error(message);
    }
    await logger.write({ action: "gpm:cleanup:complete", status: "success", message: `GPM has no remaining profiles; starting Create`, details: { provider: "gpm", instanceId, deletedCount } });
    const items: GpmCreatedItem[] = [];
    const outcomes: Array<Record<string, unknown>> = [];
    for (let index = 0; index < prepared.profiles.length; index += 1) {
      if (signal?.aborted) break;
      const planned = prepared.profiles[index]!;
      const itemId = `${jobId}:${index + 1}`;
      const correlation = `gla:${jobId}:${index + 1}`;
      const body = createBodies[index]!;
      let knownProfile: ProfileRef | undefined;
      try {
        await (dependencies.recordProfile ?? recordGpmProfile)({ jobId, itemId, instanceId, correlation, name: planned.name, status: "intent", createdAt: new Date().toISOString() });
        await logger.write({ action: "gpm:create:intent", profile: planned.name, status: "started", message: "Creating profile through GPM Local API", details: { provider: "gpm", itemId, correlation } });
        let created;
        try { created = await provider.createProfile(body, signal); }
        catch (error) {
          if (!(error instanceof GpmApiError) || !["timeout", "offline", "contract"].includes(error.code)) throw error;
          const matches = signal?.aborted ? [] : (await provider.listProfiles()).filter((profile) => {
            if (profile.name !== planned.name) return false;
            if (apiVersion === "v3") {
              // Legacy create has no correlation/note field. Adopt only a
              // unique, newly observed profile whose persisted create fields
              // exactly match this item; never retry the ambiguous mutation.
              return !existingIds.has(profile.id)
                && profile.raw_proxy === rawProxies[index]
                && String(profile.group_id ?? "") === settings.gpm.groupId;
            }
            return profile.note === correlation || (!profile.note && error.code === "contract");
          });
          if (matches.length !== 1) {
            await (dependencies.recordProfile ?? recordGpmProfile)({ jobId, itemId, instanceId, correlation, name: planned.name, status: "unknown", createdAt: new Date().toISOString() });
            outcomes.push({ id: itemId, provider: "gpm", profile: planned.name, status: signal?.aborted ? "stopped" : "unknown", phase: "create", error: "Create response was ambiguous and reconciliation was inconclusive." });
            await logger.write({ action: "create:complete", profile: planned.name, status: "unknown", message: "GPM create outcome is unknown; no duplicate create was attempted", details: { provider: "gpm", itemId, correlation, errorCode: error.code, errorMessage: error.message, reconciliationCandidateCount: matches.length } });
            if (settings.stopOnError) break;
            continue;
          }
          created = matches[0]!;
          await logger.write({ action: "gpm:create:reconciled", profile: planned.name, status: "success", message: "GPM create response was ambiguous, but one exact persisted profile was confirmed without retrying Create", details: { provider: "gpm", itemId, profileId: created.id, errorCode: error.code, errorMessage: error.message } });
        }
        const profileRef: ProfileRef = { provider: "gpm", instanceId, profileId: created.id, name: planned.name };
        knownProfile = profileRef;
        await (dependencies.recordProfile ?? recordGpmProfile)({ jobId, itemId, instanceId, profile: profileRef, correlation, name: planned.name, status: "created", createdAt: new Date().toISOString() });
        let readback;
        try { readback = await provider.getProfile(created.id, signal); }
        catch (error) {
          outcomes.push({ id: itemId, provider: "gpm", profileId: created.id, profile: planned.name, status: signal?.aborted ? "stopped" : "unknown", phase: "readback", createConfirmed: false, configurationAccepted: false, fingerprintVerified: "unverified", error: error instanceof Error ? error.message : String(error) });
          await logger.write({ action: "create:complete", profile: planned.name, status: signal?.aborted ? "warning" : "unknown", message: `GPM returned profile ${created.id}, but read-back was not completed`, details: { provider: "gpm", profileId: created.id, itemId } });
          if (settings.stopOnError || signal?.aborted) break;
          continue;
        }
        const confirmed = readback.id === created.id && readback.name === planned.name
          && (!settings.gpm.groupId || String(readback.group_id ?? "") === settings.gpm.groupId)
          && readback.raw_proxy === rawProxies[index];
        if (!confirmed) throw new Error("GPM profile read-back did not match the requested identity.");
        await (dependencies.recordProfile ?? recordGpmProfile)({ jobId, itemId, instanceId, profile: profileRef, correlation, name: planned.name, status: "confirmed", createdAt: new Date().toISOString() });
        const item: GpmCreatedItem = { itemId, originalIndex: index, profile: profileRef, proxyPreview: prepared.proxyPreviews[index], accountUsername: accounts[index] ? maskedUsername(accounts[index]!.username) : undefined, createConfirmed: true, configurationAccepted: true, fingerprintVerified: "unverified" };
        items.push(item);
        outcomes.push({ id: itemId, provider: "gpm", profileId: created.id, profile: planned.name, status: "success", phase: "create", createConfirmed: true, configurationAccepted: true, fingerprintVerified: "unverified", proxy: prepared.proxyPreviews[index] });
        await logger.write({ action: "create:complete", profile: planned.name, status: "success", message: "GPM profile created and identity confirmed", details: { provider: "gpm", instanceId, profileId: created.id, proxyConfigured: Boolean(rawProxies[index]), fingerprintVerified: "unverified" } });
      } catch (error) {
        outcomes.push({ id: itemId, provider: "gpm", profileId: knownProfile?.profileId, profile: planned.name, status: signal?.aborted ? "stopped" : knownProfile ? "unknown" : "failed", phase: knownProfile ? "readback" : "create", createConfirmed: false, configurationAccepted: false, fingerprintVerified: "unverified", error: error instanceof Error ? error.message : String(error) });
        await logger.write({ action: "create:complete", profile: planned.name, status: signal?.aborted ? "warning" : knownProfile ? "unknown" : "failed", message: error instanceof Error ? error.message : String(error), details: { provider: "gpm", itemId, profileId: knownProfile?.profileId } });
        if (isTrialProfileLimit(error)) {
          for (let remaining = index + 1; remaining < prepared.profiles.length; remaining += 1) {
            const remainingProfile = prepared.profiles[remaining]!;
            const remainingItemId = `${jobId}:${remaining + 1}`;
            const message = "Not dispatched because GPM reported its trial profile limit for this instance.";
            outcomes.push({ id: remainingItemId, provider: "gpm", profile: remainingProfile.name, status: "failed", phase: "preflight", createConfirmed: false, configurationAccepted: false, fingerprintVerified: "unverified", error: message });
            await logger.write({ action: "create:complete", profile: remainingProfile.name, status: "failed", message, details: { provider: "gpm", itemId: remainingItemId, errorCode: "TrialProfileLimitReached", createDispatched: false } });
          }
          break;
        }
        if (settings.stopOnError) break;
      }
    }
    const loginAccounts = autoLogin?.enabled ? bindGpmAccountsToCreatedItems(items, accounts) : [];
    const login = autoLogin?.enabled && items.length ? await loginCreatedGpmProfiles(provider, items, loginAccounts, autoLogin.maxParallelLogin, autoLogin.autoArrangeProfileWindows ?? true, logger, signal, {
      inputTransport: apiVersion === "v3" ? "dom" : "browser",
      startupBaseUrl: apiVersion === "v3" ? GPM_CHATGPT_STARTUP_URL : undefined
    }) : undefined;
    const failed = outcomes.filter((outcome) => outcome.status === "failed").length;
    const unknown = outcomes.filter((outcome) => outcome.status === "unknown").length;
    const stoppedCount = outcomes.filter((outcome) => outcome.status === "stopped").length + (signal?.aborted ? Math.max(0, quantity - outcomes.length) : 0);
    const status = signal?.aborted || login?.status === "stopped" ? "stopped" : failed || unknown || (login && login.status !== "success") ? (items.length ? "partial" : "failed") : "success";
    return { status, provider: "gpm", instanceId, requested: quantity, created: items.length, loginSuccess: login?.success ?? 0, outcomes, login, summary: { requested: quantity, success: login ? login.success : items.length, failed: failed + (login?.failed ?? 0), stopped: stoppedCount + (login?.stopped ?? 0), unknown, skipped: signal?.aborted ? 0 : Math.max(0, quantity - outcomes.length) } };
  } finally {
    for (const account of accounts) { account.password = ""; account.totpSecret = ""; }
    accounts.length = 0;
  }
}

export async function retryGpmChatGptLogin(
  profile: ProfileRef,
  account: ChatGptAccountInput,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal,
  dependencies: {
    syncGpmHelper?: typeof syncChatGptExtensionToGpmGlobal;
    prepareLegacyHelper?: typeof prepareGpmLegacyHelper;
  } = {}
): Promise<ChatGptLoginResult> {
  const apiVersion = settings.gpm.apiVersion;
  const instanceId = gpmProviderInstanceId(apiVersion, settings.gpm.instanceId);
  if (profile.provider !== "gpm" || profile.instanceId !== instanceId) {
    throw new Error("Retry profile does not belong to the configured GPM instance.");
  }
  const provider = new GpmProvider(
    new GpmApiClient({ host: settings.gpm.host, port: settings.gpm.port, apiVersion, timeoutMs: settings.timeoutMs }),
    instanceId
  );
  const readback = await provider.getProfile(profile.profileId, signal);
  if (readback.id !== profile.profileId || readback.name !== profile.name) throw new Error("GPM retry profile identity could not be confirmed.");
  await provider.stopProfile(profile.profileId, signal);
  const helperSync = apiVersion === "v3"
    ? await (dependencies.prepareLegacyHelper ?? prepareGpmLegacyHelper)({ expectedBuildId: EXPECTED_CHATGPT_HELPER_VERSION })
    : await (dependencies.syncGpmHelper ?? syncChatGptExtensionToGpmGlobal)({ expectedBuildId: EXPECTED_CHATGPT_HELPER_VERSION });
  if (helperSync.status === "failed") throw new Error(helperSync.error ?? "GPM ChatGPT helper sync failed.");
  await logger.write({ action: "chatgpt:extension_sync", profile: profile.name, status: "success", message: helperSync.status === "copied" ? "ChatGPT helper was updated in the configured GPM extension directory" : "Configured GPM ChatGPT helper is current", details: { provider: "gpm", instanceId: profile.instanceId, profileId: profile.profileId, installedHelperVersion: helperSync.version, installedHelperBuildId: helperSync.buildId } });
  const startProvider = apiVersion === "v3" ? new GpmProvider(provider.client, instanceId, { helperExtensionPath: helperSync.path, languageCode: "th-TH" }) : provider;
  const retryProvider = {
    updateProfile: startProvider.updateProfile.bind(startProvider),
    startProfile: (target: ProfileRef, retrySignal?: AbortSignal, options?: GpmStartOptions) => (
      startGpmProfileAfterExplicitStop(startProvider, target, retrySignal, options)
    )
  };
  const batch = await loginCreatedGpmProfiles(retryProvider, [{
    itemId: `retry:${profile.profileId}`,
    originalIndex: 0,
    profile,
    accountUsername: maskedUsername(account.username),
    createConfirmed: true,
    configurationAccepted: true,
    fingerprintVerified: "unverified"
  }], [account], 1, false, logger, signal, {
    inputTransport: apiVersion === "v3" ? "dom" : "browser",
    startupBaseUrl: apiVersion === "v3" ? GPM_CHATGPT_STARTUP_URL : undefined
  });
  return batch.results[0]!;
}
