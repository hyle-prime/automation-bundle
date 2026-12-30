import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { fetchTrustSourceCandidates } from "./trustSourceProxyService.js";
import { AutoCreateSupervisor, recoverCreatedProfileEvidence, createAutoCreateConfirmation, readOrReopenOwnedProfile,
  type AutoCreateLoginOutcome, type AutoCreateProfileExecutionResult,
  type AutoCreateProfileHandle } from "./autoCreateSupervisor.js";
import { readSingleCreateAttemptForOperation, recordProfileCreationAttempt,
  type ProfileCreationLedgerEntry } from "./profileCreationLedger.js";
import { cleanupAutoCreateProfileCache } from "./autoCreateProfileCleanup.js";
import { browserProcessUsesDirectory, findRunningProfileDirectory, inspectOwnedProfileProcess } from "./autoCreateProcessOwnership.js";
import { rankCliproxy, probeCliproxyEndpoint } from "./manualCliproxyLatency.js";
import { runQuickCreate } from "./quickCreateService.js";
import { loginChatGptForCreatedProfilesBatch, prepareLoginWindowPlacement, placedLoginProfileNames } from "./chatgptLoginBatchService.js";
import { replaceAutoCreateProfileProxy } from "./rotateProxyService.js";
import { finalizeAssignmentOnce, migrateAssignmentLedgerV2, readAccountAssignment, recordAccountAssignmentResult,
  type AccountAssignmentEntry } from "./accountAssignmentLedger.js";
import { sessionManager } from "./session.js";
import { discoverUniqueProfileIdentityByName, readVerifiedProfileIdentity, requestProfileStart,
  stopOwnedVerifiedProfile, stopProfile } from "../gologin/profileRuntime.js";
import { openExistingProfileSettings } from "../gologin/advancedSettings.js";
import { verifyProxyOnOpenPage } from "../gologin/proxySettings.js";
import { AutomationConfigSchema } from "../config/schema.js";
import { chatGptStartupUrl, generateChatGptLoginNonce } from "./chatgptExtensionBridge.js";
import { watchAndPlaceProfileWindows } from "./windowArrangerService.js";
import { Logger } from "../utils/logger.js";
import type { RuntimeSettings } from "./types.js";
import type { ChatGptAccountInput, ChatGptLoginBatchResult, ChatGptLoginJobStatus, CreatedProfileSummary } from "./chatgptLoginTypes.js";
import { AUTO_CREATE_PROFILE_ID, type AutoCreatePersistedSlot, type AutoCreateSnapshot,
  type AutoCreateStartRequest } from "./autoCreateTypes.js";
import { automationCoordinator } from "./automationCoordinator.js";
import { drainAutoCreateLogin } from "./autoCreateLoginDrain.js";
import { finalizeAutoCreatePaymentSuccess, hasAutoCreateSuccessAccount } from "./autoCreatePaymentSuccess.js";
import { autoCreateSafetyV2Enabled, createAutoCreateControlStore } from "./autoCreateControlStore.js";
import { archiveAutoCreateRun } from "./autoCreateRegistry.js";

export const AUTO_CREATE_GOLOGIN_PROFILE_SETTINGS = Object.freeze({
  os: "Mac ARM" as const,
  locale: "thai" as const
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

function autoCreateTimedLoginResult(error: unknown): { login: "proxy_or_page_slow"; message: string } | never {
  if (error && typeof error === "object" && "code" in error && error.code === "AUTO_CREATE_LOGIN_TIMEOUT") {
    return { login: "proxy_or_page_slow", message: "Auto Create login attempt timed out." };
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

function loginOutcome(status: ChatGptLoginJobStatus | undefined, message?: string): AutoCreateLoginOutcome {
  if (status === "login_success") return "success";
  if (status === "already_logged_in") return "already_logged_in";
  if (status === "invalid_credentials") return "invalid_credentials";
  if (status === "invalid_totp") return "invalid_totp";
  if (status === "offer_missing") return "offer_missing";
  if (status === "manual_action_required" && message === "auto_create_offer_gate_upgrade") return "offer_upgrade";
  if (status === "manual_action_required" && message === "auto_create_offer_gate_unconfirmed") return "offer_unconfirmed";
  if (status === "manual_action_required" && message?.startsWith("auto_create_ctrl_shift_9_")) return "offer_verified";
  if (status === "proxy_or_page_slow" || status === "page_timeout") return "proxy_or_page_slow";
  if (status === "failed" || status === "extension_not_reloaded") return "failed";
  return "unknown";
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

async function arrangeOwnedProfile(profileName: string, slotIndex: number, signal: AbortSignal): Promise<void> {
  if (!profileName || !Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= 9) {
    throw new Error("Auto Create placement requires an exact profile and reserved slot.");
  }
  const names = [profileName];
  const plan = await prepareLoginWindowPlacement(names, 3, { [profileName]: slotIndex });
  signal.throwIfAborted();
  const result = await watchAndPlaceProfileWindows(plan, { timeoutMs: 90_000, stableForMs: 750, signal });
  const placed = placedLoginProfileNames(result, names);
  if (placed.size !== names.length) throw new Error("Auto Create could not verify every owned profile window placement.");
}

export function createAutoCreateProductionSupervisor(
  settings: RuntimeSettings,
  onSnapshot?: (snapshot: AutoCreateSnapshot) => void
): AutoCreateSupervisor {
  const logger = new Logger("auto-create", settings.logFolder);
  const controlStore = autoCreateSafetyV2Enabled() ? createAutoCreateControlStore() : undefined;
  let supervisor!: AutoCreateSupervisor;
  const paymentFinalizations = new Map<string, Promise<void>>();
  const withGoLoginUi = <T>(operation: string, signal: AbortSignal, task: () => Promise<T>) =>
    automationCoordinator.runExclusive(`auto-create:${operation}`, task, {
      timeoutMs: Math.max(AUTO_CREATE_UI_QUEUE_TIMEOUT_MS, settings.timeoutMs),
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
  const schedulePaymentSuccess = (profile: CreatedProfileSummary, account: ChatGptAccountInput) => {
    const profileId = profile.profileId;
    if (!profileId || !AUTO_CREATE_PROFILE_ID.test(profileId) || !profile.name || paymentFinalizations.has(profileId)) return;
    let cleanupQueued = false;
    const logSuccessStage = (stage: string, status: "started" | "success" | "warning" = "started", jobId?: string) =>
      logger.write({ action: "auto-create:success-stage", status, profileName: profile.name, profileId, jobId, details: { stage } })
        .catch(() => undefined);
    const task = finalizeAutoCreatePaymentSuccess({
      email: account.username,
      // The extension/native host is the sole writer in production. Poll for
      // its durable receipt before allowing the profile to be cleaned up.
      confirmAccountSaved: async () => {
        while (supervisor.ownsCurrentRunProfile(profileId)) {
          try { if (await hasAutoCreateSuccessAccount(account.username)) return true; }
          catch { /* A locked/unavailable file is not evidence of a save. */ }
          await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
        }
        return false;
      },
      shouldContinue: () => supervisor.ownsCurrentRunProfile(profileId),
      onStage: (stage) => { void logSuccessStage(stage,
        stage === "success_account_saved" || stage === "success_stop_completed" ? "success"
          : stage === "success_account_save_failed" ? "warning" : "started"); },
      stopProfile: async () => {
        const terminalReceiptId = randomUUID();
        const terminal = controlStore
          ? await supervisor.markWorkflowTerminal(profileId, true, terminalReceiptId) : null;
        if (controlStore && !terminal) throw new Error("Payment-success workflow owner is unavailable.");
        if (terminal) {
          if (!await supervisor.queueWorkflowCleanup(profileId, terminal.operationId, terminal.workflowLeaseId)) {
            throw new Error("Payment-success cleanup intent could not be persisted.");
          }
          cleanupQueued = true;
          await logSuccessStage("success_cleanup_queued", "success", terminal.operationId);
          return;
        }
        let lastError: unknown;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await automationCoordinator.runExclusive(`auto-create:payment-success:${profileId}`, async () => {
              const page = (await sessionManager.get(settings)).page;
              let runtime = await readVerifiedProfileIdentity(page, profile.name, profileId, 5_000);
              if (runtime.status === "unknown") throw new Error("Payment-success profile identity is unavailable.");
              if (runtime.status === "running") {
                const stopped = await stopProfile(page, profile.name, settings.timeoutMs);
                if (stopped !== "stopped") throw new Error("Payment-success profile did not stop.");
                runtime = await readVerifiedProfileIdentity(page, profile.name, profileId, 5_000);
              }
              if (runtime.status !== "stopped") throw new Error("Payment-success profile stopped state is unconfirmed.");
            }, { timeoutMs: Math.max(30_000, settings.timeoutMs) });
            return;
          } catch (error) {
            lastError = error;
            if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
          }
        }
        throw lastError;
      }
    }).then(async (result) => {
      if (result === "write_failed") await logSuccessStage("success_account_save_failed", "warning");
      else if (!cleanupQueued) await logSuccessStage("stop_ui_stopped", "success");
    }).catch(async () => {
      await logSuccessStage("close_unconfirmed", "warning");
    }).finally(() => {
      if (!cleanupQueued) paymentFinalizations.delete(profileId);
    });
    paymentFinalizations.set(profileId, task);
  };
  const scheduleWorkflowStarted = async (profile: CreatedProfileSummary) => {
    if (!controlStore) return;
    if (!profile.profileId || !AUTO_CREATE_PROFILE_ID.test(profile.profileId)) return;
    if (!await supervisor.markWorkflowStarted(profile.profileId, profile.name)) {
      throw new Error("Auto Create could not persist workflow ownership.");
    }
  };

  supervisor = new AutoCreateSupervisor({
    proxyPool,
    ...(controlStore ? { controlStore } : {}),
    ...(controlStore ? { prepareSafetyV2: async () => {
      await migrateAssignmentLedgerV2();
      await controlStore.ensureCommitted();
    } } : {}),
    onSnapshot,
    resolveAccountAssignment: (account) => readAccountAssignment(account.username),
    canMutateProfiles: () => true,
    maxParallelSlotPipelines: 9,
    freshStartOnStart: true,
    archivePreviousRun: archiveAutoCreateRun,
    async createProfile(input) {
      let assignment: AccountAssignmentEntry | undefined;
      const attemptController = new AbortController();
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
      const ready = await withGoLoginUi(`create:${input.operationId}`, input.signal, async () => {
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
          onAutoCreateWorkflowStarted: scheduleWorkflowStarted,
          onAutoCreatePaymentSuccess: schedulePaymentSuccess,
          autoCreateConfirmation: gate.autoCreateConfirmation,
          onRuntimeProfiles: gate.onRuntimeProfiles,
          onAccountAssignments: (assignments) => { assignment = assignments[0]; },
          onLoginStarted: gate.onLoginStarted,
          onLoginUiReady: releaseLoginUi
        });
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
            profile.localProfileDirectory = await findRunningProfileDirectory(profile.profileId, profileRoot()) ?? undefined;
            const outcome = loginOutcome(batch.results[0]?.status, batch.results[0]?.message) as Exclude<AutoCreateLoginOutcome, "pending">;
            if (outcome === "proxy_or_page_slow" || outcome === "failed" || outcome === "unknown") {
              void logger.write({ action: "auto-create:login-stage", status: "warning", profileName: profile.name,
                profileId: profile.profileId, jobId: input.operationId, details: {
                  stage: outcome === "proxy_or_page_slow" ? "login_timeout_or_page_slow" : "login_failed_unconfirmed"
                } }).catch(() => undefined);
            }
            return { login: outcome,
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
      return makeResult(ready.profile, ready.completion);
    },
    async retryProfile(input) {
      if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create retry lost its workflow fence.");
      const proxy = endpointParts(input.proxyEndpoint);
      const attemptController = new AbortController();
      const attemptSignal = AbortSignal.any([input.signal, attemptController.signal]);
      let releaseLoginUi!: () => void;
      const loginUiReady = new Promise<void>((resolve) => { releaseLoginUi = resolve; });
      await logger.write({ action: "auto-create:proxy-retry", status: "started" }).catch(() => undefined);
      await input.transition("STOPPING_FOR_PROXY");
      let batchPromise!: Promise<ChatGptLoginBatchResult>;
      await withGoLoginUi(`retry:${input.operationId}`, input.signal, async () => {
        if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create retry lost its workflow fence.");
        await refreshAutoCreateProfileLogin(input.profile, async (startupUrl) => {
          await replaceAutoCreateProfileProxy(settings, {
            profileName: input.profile.name,
            profileId: input.profile.profileId,
            operationId: input.operationId,
            country: "TH",
            protocol: input.proxyProtocol,
            proxy: { ...proxy, username: "", password: "" },
            startupUrl,
            shouldMutate: input.shouldMutate
          }, logger, attemptSignal);
        });
        if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create retry lost its workflow fence.");
        await input.transition("STARTING", { proxyMasked: input.proxyEndpoint });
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
          onAutoCreateWorkflowStarted: scheduleWorkflowStarted,
          onAutoCreatePaymentSuccess: schedulePaymentSuccess,
          onLoginUiReady: releaseLoginUi,
          settings,
          goLoginPage: (await sessionManager.get(settings, attemptSignal)).page,
          logger,
          signal: attemptSignal
        });
        await Promise.race([loginUiReady, batchPromise.then(() => undefined)]);
      });
      const completion = autoCreateLoginDeadline(batchPromise, attemptController).then(async (batch) => {
        const outcome = loginOutcome(batch.results[0]?.status, batch.results[0]?.message) as Exclude<AutoCreateLoginOutcome, "pending">;
        if (outcome === "proxy_or_page_slow" || outcome === "failed" || outcome === "unknown") {
          void logger.write({ action: "auto-create:login-stage", status: "warning", profileName: input.profile.name,
            profileId: input.profile.profileId, jobId: input.operationId, details: {
              stage: outcome === "proxy_or_page_slow" ? "login_timeout_or_page_slow" : "login_failed_unconfirmed"
            } }).catch(() => undefined);
        }
        if (outcome !== "proxy_or_page_slow" && outcome !== "unknown") {
          await recordTerminalAssignment(input.profile, outcome);
        }
        return { login: outcome, message: batch.results[0]?.message };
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
        const discovered = await withGoLoginUi(`discover:${slot.operationId}`, signal, async () => {
          const page = (await sessionManager.get(settings, signal)).page;
          return discoverUniqueProfileIdentityByName(page, entry!.profileName, 5_000);
        }).catch(() => undefined);
        if (discovered && AUTO_CREATE_PROFILE_ID.test(discovered.profileId)
          && discovered.profileName === entry.profileName) {
          const recovered: ProfileCreationLedgerEntry = {
            ...entry,
            confirmationStatus: "confirmed",
            confirmedProfileId: discovered.profileId,
            errorCode: undefined,
            updatedAt: new Date().toISOString()
          };
          await recordProfileCreationAttempt(recovered);
          return {
            status: "confirmed" as const,
            name: recovered.profileName,
            profileId: discovered.profileId,
            localProfileDirectory: join(profileRoot(), discovered.profileId),
            requiresLoginRetry: true
          };
        }
      }
      const expectedDirectory = entry?.confirmedProfileId
        ? join(profileRoot(), entry.confirmedProfileId) : undefined;
      const decision = await recoverCreatedProfileEvidence(slot, entry, (name, id) =>
        withGoLoginUi(`confirm:${slot.operationId}`, signal, async () => {
          signal.throwIfAborted();
          const page = (await sessionManager.get(settings, signal)).page;
          const readUnique = () => readVerifiedProfileIdentity(page, name, id, 5_000, true);
          if (!shouldReopen) return readUnique();
          const stillOwned = () => !signal.aborted && shouldReopen();
          return readOrReopenOwnedProfile(name, id, stillOwned, readUnique,
            () => readVerifiedProfileIdentity(page, name, id, 5_000),
            () => requestProfileStart(page, name, 5_000, { expectedProfileId: id, signal, shouldStart: stillOwned }),
            async () => {
              // Retry only status reads. Never issue another Run after a missing receipt.
              const until = Date.now() + 5_000;
              let current = await readUnique();
              while (current.status !== "running" && Date.now() < until && stillOwned()) {
                await new Promise<void>((resolve) => setTimeout(resolve, 250));
                signal.throwIfAborted();
                if (!stillOwned()) break;
                current = await readUnique();
              }
              return current;
            });
        })).catch(async () => {
          if (!entry?.profileName || !entry.confirmedProfileId || !expectedDirectory) return { status: "unknown" as const };
          const running = await browserProcessUsesDirectory(expectedDirectory);
          return recoverCreatedProfileEvidence(slot, entry, async () => ({
            profileName: entry.profileName!, profileId: entry.confirmedProfileId!,
            status: running ? "running" : "stopped"
          }));
        });
      return decision.status === "confirmed" && expectedDirectory
        ? { ...decision, localProfileDirectory: expectedDirectory }
        : decision;
    },
    inspectPhysicalProfile(slot, signal) {
      return inspectOwnedProfileProcess(slot.profileId, profileRoot(), slot.localProfileDirectory, signal);
    },
    async inspectProfile(slot, signal) {
      if (!slot.profileName || !slot.profileId) return "unknown";
      signal.throwIfAborted();
      try {
        const row = await withGoLoginUi(`inspect:${slot.profileId}`, signal, async () =>
          readVerifiedProfileIdentity((await sessionManager.get(settings, signal)).page,
            slot.profileName!, slot.profileId!, 5_000));
        if (row.profileId !== slot.profileId || row.profileName !== slot.profileName) return "unknown";
        if (row.status !== "stopped") return row.status;
        const physical = await inspectOwnedProfileProcess(slot.profileId, profileRoot(), slot.localProfileDirectory, signal);
        // A fresh contradictory observation must retain ownership; do not infer a successful closure.
        return physical === "stopped" ? "stopped" : "unknown";
      } catch {
        return inspectOwnedProfileProcess(slot.profileId, profileRoot(), slot.localProfileDirectory, signal);
      }
    },
    async healthCheck(slot, signal) {
      if (!slot.proxyMasked) return null;
      return proxyPool.check(slot.proxyMasked, signal);
    },
    async rotateRunningProfile(input) {
      if (!input.slot.profileName || !input.slot.profileId) throw new Error("Auto Create rotation identity is incomplete.");
      const proxy = endpointParts(input.proxyEndpoint);
      await withGoLoginUi(`health-rotate:${input.slot.profileId}`, input.signal, async () => {
        if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create rotation lost its workflow fence.");
        await replaceAutoCreateProfileProxy(settings, {
        profileName: input.slot.profileName!,
        profileId: input.slot.profileId!,
        operationId: input.slot.operationId,
        country: "TH",
        protocol: input.proxyProtocol,
        proxy: { ...proxy, username: "", password: "" }
        }, logger, input.signal);
        if (input.shouldMutate && !input.shouldMutate()) throw new Error("Auto Create rotation lost its workflow fence.");
        const page = (await sessionManager.get(settings, input.signal)).page;
        const dispatch = await requestProfileStart(page, input.slot.profileName!, 0, {
          expectedProfileId: input.slot.profileId,
          signal: input.signal
        });
        if (dispatch.status === "unavailable") throw new Error("Auto Create could not restart the rotated profile.");
        await arrangeOwnedProfile(input.slot.profileName!, input.slot.slot - 1, input.signal);
      });
    },
    async recoverInterruptedProfile(slot, placementProfileNames, signal, shouldMutate) {
      if (!slot.profileName || !slot.profileId) throw new Error("Auto Create recovery identity is incomplete.");
      return withGoLoginUi(`rotation-recovery:${slot.profileId}`, signal, async () => {
        if (shouldMutate && !shouldMutate()) throw new Error("Auto Create recovery lost its workflow fence.");
        const page = (await sessionManager.get(settings, signal)).page;
        let current = await readVerifiedProfileIdentity(page, slot.profileName!, slot.profileId!, 5_000);
        if (current.status === "unknown") throw new Error("Auto Create rotation recovery runtime is unknown.");
        if (current.status === "running") {
          if (shouldMutate && !shouldMutate()) throw new Error("Auto Create recovery lost its workflow fence.");
          const stopped = await stopOwnedVerifiedProfile(page, {
            identity: current, operationToken: slot.operationId, startedByOperation: true
          }, slot.operationId, settings.timeoutMs);
          if (stopped !== "stopped") throw new Error("Auto Create rotation recovery could not verify Stop.");
          current = await readVerifiedProfileIdentity(page, slot.profileName!, slot.profileId!, 5_000);
        }
        if (current.status !== "stopped") throw new Error("Auto Create rotation recovery requires stopped state.");
        if (slot.pendingProxyMasked) {
          const proxy = endpointParts(slot.pendingProxyMasked);
          const expected = AutomationConfigSchema.parse({ profiles: [{ name: slot.profileName!, proxy: {
            type: slot.pendingProxyProtocol ?? "socks5", host: proxy.host, port: proxy.port
          } }] }).profiles[0]!;
          let verified = "unknown";
          if (await openExistingProfileSettings(page, expected)) {
            verified = await verifyProxyOnOpenPage(page, expected, logger, "auto-create:proxy:recovery-readback");
          }
          if (verified !== "success") {
            await replaceAutoCreateProfileProxy(settings, {
              profileName: slot.profileName!, profileId: slot.profileId!, country: "TH",
              operationId: slot.operationId,
              protocol: slot.pendingProxyProtocol ?? "socks5",
              proxy: { ...proxy, username: "", password: "" }
            }, logger, signal);
          }
        }
        const dispatch = await requestProfileStart(page, slot.profileName!, 0, {
          expectedProfileId: slot.profileId!, signal
        });
        if (dispatch.status === "unavailable") throw new Error("Auto Create rotation recovery could not restart the profile.");
        await arrangeOwnedProfile(slot.profileName!, slot.slot - 1, signal);
        return slot.pendingProxyMasked ?? slot.proxyMasked;
      });
    },
    async stopOwnedProfile(slot, signal, shouldMutate) {
      if (!slot.profileName || !slot.profileId) throw new Error("Auto Create cleanup identity is incomplete.");
      const logStopStage = (stage: string, status: "started" | "success" | "warning" = "started") =>
        logger.write({ action: "auto-create:profile-stop", status, profileName: slot.profileName,
          profileId: slot.profileId, jobId: slot.operationId, details: { stage } }).catch(() => undefined);
      await logStopStage("stop_waiting_for_ui");
      try { await withGoLoginUi(`stop-owned:${slot.profileId}`, signal, async () => {
        if (shouldMutate && !shouldMutate()) throw new Error("Auto Create stop lost its workflow fence.");
        const page = (await sessionManager.get(settings, signal)).page;
        let runtime = await readVerifiedProfileIdentity(page, slot.profileName!, slot.profileId!, 5_000);
        if (runtime.status === "running") {
          if (shouldMutate && !shouldMutate()) throw new Error("Auto Create stop lost its workflow fence.");
          await logStopStage("stop_requesting");
          const stopped = await stopOwnedVerifiedProfile(page, {
            identity: runtime, operationToken: slot.operationId, startedByOperation: true
          }, slot.operationId, settings.timeoutMs);
          if (stopped !== "stopped") throw new Error("Auto Create could not verify profile stop before cleanup.");
          runtime = await readVerifiedProfileIdentity(page, slot.profileName!, slot.profileId!, 5_000);
        }
        if (runtime.status !== "stopped") throw new Error("Auto Create could not verify stopped state.");
        await logStopStage("stop_ui_stopped", "success");
        const physical = await inspectOwnedProfileProcess(slot.profileId, profileRoot(), slot.localProfileDirectory, signal);
        if (physical !== "stopped") throw new Error("Auto Create could not verify physical process absence after Stop.");
        if (shouldMutate && !shouldMutate()) throw new Error("Auto Create Stop changed owner before receipt.");
      }); } catch (error) {
        await logStopStage("close_unconfirmed", "warning");
        throw error;
      }
      await logStopStage("stop_process_absent", "success");
    },
    async deleteProfileCache(slot, signal, shouldMutate) {
      if (!slot.profileName || !slot.profileId) throw new Error("Auto Create cleanup identity is incomplete.");
      await withGoLoginUi(`delete-cache:${slot.profileId}`, signal, async () => {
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
        await cleanupAutoCreateProfileCache({ profileId: slot.profileId!, profilesRoot: profileRoot(),
          observedProfileDirectory: slot.localProfileDirectory!, operationId: slot.operationId,
          owned: true, runtimeState: runtime.status }, {
            processUsesDirectory: browserProcessUsesDirectory,
            signal
          });
      });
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
  });
  return supervisor;
}
