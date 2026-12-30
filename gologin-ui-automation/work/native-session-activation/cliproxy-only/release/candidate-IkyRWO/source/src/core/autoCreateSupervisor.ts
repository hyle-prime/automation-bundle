import { AUTO_CREATE_SLOT_MAX_AGE_MINUTES } from "./autoCreateLimits.js";
import { ProxyWaitError } from "../utils/proxyWaitReason.js";
import { isBrowserIdentity } from "./autoCreateProcessOwnership.js";
import { classifyEvidence, normalizeEvidence, type AutoCreateEvidence as LoginEvidence } from "./autoCreateEvidence.js";
import { autoCreateCapabilities, assertControlTarget, assertResumeAllowed, type AutoCreateControlTarget } from "./autoCreateCapabilities.js";
import type { AutoCreateDiagnostic } from "../utils/autoCreateDiagnostics.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertAutoCreateTransport } from "./autoCreateTransport.js";
import { parseChatGptAccountLines } from "./chatgptAccountParser.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { runFreshNoiPipeline, resumeNoiProxyPipeline, type NoiOwner, type NoiPipelineAdapter, type NoiPipelineResult } from "./autoCreateNoiPipeline.js";
import { isClosedNoiReview, emptyAutoCreateRegistry, readAutoCreateRegistry, writeAutoCreateRegistry } from "./autoCreateRegistry.js";
import { occupiedAutoCreateSlots, removeAutoCreateSlot, reserveAutoCreateSlot, transitionAutoCreateSlot } from "./autoCreateState.js";
import {
  autoCreateStateOccupiesSlot,
  maskAutoCreateEmail,
  normalizeAutoCreateSettings,
  sanitizeAutoCreateError,
  type AutoCreateAccountRuntime,
  type AutoCreatePersistedSlot,
  type AutoCreateProfileState,
  type AutoCreateRegistry,
  type AutoCreateSettings,
  type AutoCreateSnapshot,
  type AutoCreateStartRequest
} from "./autoCreateTypes.js";
import type { ChatGptAccountInput, CreatedProfileSummary } from "./chatgptLoginTypes.js";
import { AUTO_CREATE_MAX_SLOTS, AUTO_CREATE_PROFILE_ID, safeAdmissionReason, type AutoCreateAdmissionReason } from "./autoCreateTypes.js";
import type { ProfileCreationLedgerEntry } from "./profileCreationLedger.js";
import type { ProfileCreationOutcome } from "../gologin/profiles.js";
import type { VerifiedProfileIdentity } from "../gologin/profileIdentity.js";
import type { AccountAssignmentEntry } from "./accountAssignmentLedger.js";
import {
  autoCreateCompletionEventId,
  autoCreateEffectId,
  type AutoCreateControlStoreAdapter,
  type AutoCreateDurableCompletion,
  type AutoCreateWorkflowLease,
  type AutoCreateWorkflowLeaseState
} from "./autoCreateControlStore.js";

export type AutoCreateLoginOutcome =
  | "pending"
  | "success"
  | "already_logged_in"
  | "offer_verified"
  | "offer_missing"
  | "offer_upgrade"
  | "handoff_unconfirmed" | "offer_unconfirmed"
  | "proxy_or_page_slow"
  | "invalid_credentials"
  | "invalid_totp"
  | "exhausted"
  | "noi_rotation_unconfirmed"
  | "unknown"
  | "failed";

type AutoCreateCompletionOutcome = Exclude<AutoCreateLoginOutcome, "pending"> | "exhausted";

const AUTO_CREATE_PRE_EFFECT_STATES = new Set<AutoCreateProfileState>([
  "ACCOUNT_QUEUED", "PROXY_POOL_LOADING", "PROXY_MEASURING", "PROXY_SELECTED"
]);

function freezeLegacyOwnerGenerations(registry: AutoCreateRegistry): void {
  for (const owner of registry.slots) {
    if (owner.ownerGeneration === undefined) owner.ownerGeneration = registry.generation;
  }
}

export interface AutoCreateProfileHandle extends CreatedProfileSummary {
  name: string;
  profileId: string;
  proxyEndpoint: string;
  accountCorrelationId?: string;
  accountJobId?: string;
  localProfileDirectory?: string;
  browserProcessIdentity?: string;
}

export interface AutoCreateEvidence {
  operationId: string;
  expectedName: string;
  expectedId?: string;
  source?: { jobId: string; outcome: ProfileCreationOutcome };
  rows: readonly VerifiedProfileIdentity[];
  runtime?: readonly CreatedProfileSummary[];
  helper?: readonly CreatedProfileSummary[];
}

type CreateDecision = { status: "pending" | "unknown" | "failed" | "identity_mismatch" }
  | { status: "confirmed"; name: string; profileId: string; localProfileDirectory?: string;
      browserProcessIdentity?: string; requiresLoginRetry?: boolean };

export class AutoCreateStartUnconfirmedError extends Error {
  readonly code = "AUTO_CREATE_START_UNCONFIRMED";
  constructor(readonly profile: { name: string; profileId: string }, cause?: unknown) {
    super("Profile creation is confirmed, but browser startup is not confirmed.", { cause });
  }
}

export function resolveCreatedProfileEvidence(input: AutoCreateEvidence): CreateDecision {
  const { operationId, expectedName, expectedId, source, rows, runtime, helper } = input;
  if (!source) return { status: "pending" };
  const { outcome } = source;
  if (!operationId || source.jobId !== operationId || !expectedName || outcome.name !== expectedName) {
    return { status: "identity_mismatch" };
  }
  if (outcome.status === "failed") return { status: "failed" };
  // Recovery can rewrite the ledger's jobId. A prior submission never grants ownership.
  if (!outcome.attemptId || !outcome.submissionPerformed || outcome.recovered) return { status: "unknown" };
  const id = outcome.confirmedProfileId;
  if (rows.length > 1 || [runtime, helper].some((list) => list && list.length > 1)) {
    return { status: "identity_mismatch" };
  }
  if (!id) return { status: "unknown" };
  if (!AUTO_CREATE_PROFILE_ID.test(id) || (expectedId !== undefined && id !== expectedId)
    || [runtime, helper].some((list) => list?.some((p) => p.name !== expectedName
      || (p.profileId !== undefined && p.profileId !== id)))) return { status: "identity_mismatch" };
  const [row] = rows;
  if (!row) return { status: "pending" };
  if (row.profileName !== expectedName || row.profileId !== id) return { status: "identity_mismatch" };
  if (row.status !== "running" && !helper?.some((p) => p.profileId === id)) return { status: "pending" };
  return { status: "confirmed", name: expectedName, profileId: id };
}

/** Only the validated success/owner path may supply this callback. A Run receipt is not a running row. */
export async function readOrReopenOwnedProfile(
  name: string, id: string, shouldStart: () => boolean,
  readUnique: () => Promise<VerifiedProfileIdentity>,
  readStatus: () => Promise<VerifiedProfileIdentity>,
  requestStart: () => Promise<{ profile: string; profileId?: string; status: "requested" | "already_running" | "unavailable" }>,
  readAfter: () => Promise<VerifiedProfileIdentity>
): Promise<VerifiedProfileIdentity> {
  const unknown: VerifiedProfileIdentity = { profileName: name, profileId: id, status: "unknown" };
  const exact = (row: VerifiedProfileIdentity) => row.profileName === name && row.profileId === id;
  if (!name || !AUTO_CREATE_PROFILE_ID.test(id) || !shouldStart()) return unknown;
  const current = await readUnique();
  if (!exact(current) || !shouldStart()) return unknown;
  if (current.status === "running") return current;
  // The unique-row reader proves ownership but only distinguishes running from unknown.
  // Require an explicit stopped state from a second identity-checked read before Run.
  const status = await readStatus();
  if (!exact(status) || status.status !== "stopped" || !shouldStart()) return unknown;
  const receipt = await requestStart();
  if (!shouldStart() || receipt.profile !== name || receipt.profileId !== id
    || !["requested", "already_running"].includes(receipt.status)) return unknown;
  const verified = await readAfter();
  return shouldStart() && exact(verified) && verified.status === "running" ? verified : unknown;
}

export async function recoverCreatedProfileEvidence(
  slot: Pick<AutoCreatePersistedSlot, "operationId" | "profileName" | "profileId">,
  entry: ProfileCreationLedgerEntry | null,
  readRow: (name: string, id: string) => Promise<VerifiedProfileIdentity>
): Promise<CreateDecision> {
  if (!entry || entry.confirmationStatus !== "confirmed" || !entry.confirmedProfileId
    || entry.jobId !== slot.operationId || entry.recoveredFromAttemptId !== undefined
    || !entry.submissionPerformed || !entry.attemptId || !entry.profileName || entry.errorCode === "DUPLICATE_PROFILE_NAME_DETECTED"
    || !AUTO_CREATE_PROFILE_ID.test(entry.confirmedProfileId)
    || (slot.profileName !== undefined && entry.profileName !== slot.profileName)
    || (slot.profileId !== undefined && entry.confirmedProfileId !== slot.profileId)) return { status: "unknown" };
  const row = await readRow(entry.profileName, entry.confirmedProfileId);
  return resolveCreatedProfileEvidence({
    operationId: slot.operationId, expectedName: slot.profileName ?? entry.profileName, expectedId: slot.profileId,
    source: { jobId: entry.jobId, outcome: { name: entry.profileName, attemptId: entry.attemptId,
      status: "success", submissionPerformed: true, confirmedProfileId: entry.confirmedProfileId } },
    rows: [row]
  });
}

export function canAcceptLateCreate(
  slot: Pick<AutoCreatePersistedSlot, "operationId" | "state" | "accountRuntimeId" | "profileName" | "profileId">,
  operationId: string, accountRuntimeId: string, identity: { name: string; profileId: string },
  active: boolean, alreadyQueued: boolean
): boolean {
  return active && !alreadyQueued && slot.operationId === operationId && slot.accountRuntimeId === accountRuntimeId
    && (["CREATING", "CREATE_UNKNOWN"].includes(slot.state)
      || (["STARTING", "START_UNKNOWN"].includes(slot.state) && slot.profileId === identity.profileId))
    && Boolean(identity.name) && AUTO_CREATE_PROFILE_ID.test(identity.profileId)
    && (slot.profileName === undefined || slot.profileName === identity.name)
    && (slot.profileId === undefined || slot.profileId === identity.profileId);
}

/** The runtime callback describes a plan, not proof that a helper started. */
export function createAutoCreateConfirmation<T>(
  operationId: string, signal: AbortSignal,
  persistIntent: (name: string) => Promise<void>,
  onLate: (created: { profile: CreatedProfileSummary & { profileId: string }; completion: Promise<T> }) => void
) {
  type Ready = Parameters<typeof onLate>[0];
  const evidence: AutoCreateEvidence = { operationId, expectedName: "", rows: [] };
  let resolve!: (value: Ready) => void;
  let reject!: (error: unknown) => void;
  const runtimeReady = new Promise<Ready>((ok, fail) => { resolve = ok; reject = fail; });
  let completion: Promise<T> | undefined;
  let ended = false;
  let accepted = false;
  const settle = () => {
    if (accepted || signal.aborted || !completion) return;
    const decision = resolveCreatedProfileEvidence(evidence);
    if (decision.status !== "confirmed" || !evidence.helper?.some((p) => p.profileId === decision.profileId)) return;
    if (evidence.source?.outcome.status === "unknown" && !evidence.runtime?.some((p) => p.profileId === decision.profileId)) return;
    const [summary] = evidence.runtime ?? evidence.helper ?? [];
    const value = { profile: { ...summary, name: decision.name, profileId: decision.profileId }, completion };
    accepted = true;
    if (ended) onLate(value);
    else resolve(value);
  };
  return {
    runtimeReady,
    autoCreateConfirmation: {
      async intent(jobId: string, names: readonly string[]) {
        signal.throwIfAborted();
        const [name] = names;
        if (jobId !== operationId || !name || names.length !== 1 || evidence.expectedName) {
          throw new Error("Auto Create expected a single operation-bound profile.");
        }
        evidence.expectedName = name;
        await persistIntent(name);
      },
      async outcome(jobId: string, outcomes: readonly ProfileCreationOutcome[],
        readRow: (name: string, id: string) => Promise<VerifiedProfileIdentity>) {
        signal.throwIfAborted();
        const [outcome] = outcomes;
        if (outcomes.length !== 1 || !outcome || evidence.source) throw new Error("Ambiguous Create outcome.");
        evidence.source = { jobId, outcome: { ...outcome } };
        const decision = resolveCreatedProfileEvidence(evidence);
        if (decision.status !== "pending" || !outcome.confirmedProfileId) {
          if (outcome.status === "success") throw new Error("Missing authoritative Create identity.");
          return;
        }
        evidence.rows = [await readRow(outcome.name, outcome.confirmedProfileId)];
        signal.throwIfAborted();
        if (resolveCreatedProfileEvidence(evidence).status === "identity_mismatch") {
          throw new Error("Create identity does not match its exact row.");
        }
        settle();
      }
    },
    onRuntimeProfiles(profiles: CreatedProfileSummary[]) {
      if (accepted || signal.aborted || evidence.runtime) return;
      evidence.runtime = profiles.map((profile) => ({ ...profile }));
      settle();
    },
    onLoginStarted(result: Promise<T>, profiles: CreatedProfileSummary[]) {
      if (accepted || signal.aborted || evidence.helper) return;
      evidence.helper = profiles.map((profile) => ({ ...profile }));
      completion = result;
      void result.catch(() => undefined);
      settle();
    },
    finish(error?: unknown) {
      if (ended) return;
      settle();
      ended = true;
      if (!accepted) {
        const created = evidence.source;
        const id = created?.outcome.confirmedProfileId;
        if (created?.jobId === operationId && created.outcome.status !== "failed" && !created.outcome.recovered && created.outcome.submissionPerformed
          && created.outcome.name === evidence.expectedName && id && AUTO_CREATE_PROFILE_ID.test(id)) {
          reject(new AutoCreateStartUnconfirmedError({ name: evidence.expectedName, profileId: id }, error));
        } else reject(error ?? new Error("Auto Create finished without a confirmed profile and helper."));
      }
    }
  };
}

export interface AutoCreateProfileExecutionResult {
  evidence?: LoginEvidence;
  profile: AutoCreateProfileHandle;
  login: AutoCreateLoginOutcome;
  accountCorrelationId?: string;
  message?: string;
  completion?: Promise<{ login: Exclude<AutoCreateLoginOutcome, "pending">; message?: string; evidence?: LoginEvidence }>;
}

export interface NoiOfferTerminalEvent {
  owner: { profileId: string; operationId: string; generation: number };
  attemptId: string;
  documentId: string;
  terminalId: string;
  requestId: string;
  revision: string;
  observationId: string;
  reason: "offer_exhausted";
}

export interface AutoCreateSupervisorDependencies {
  writeDiagnostic?: (event: AutoCreateDiagnostic) => Promise<void>;
  /** Explicitly disable an unverified transport without affecting other proxy modes. */
  noiTransportAvailable?: boolean;
  proxyPool: AutoCreateProxyPool;
  /** Test-only deterministic reservation IDs; default remains cryptographic UUID. */
  experimentalReservationId?: () => string;
  /** Trial: verifies authenticated caller, document, attempt, owner and the
   * durable caller receipt showing five distinct completed offer rotations. */
  experimentalVerifyNoiOfferTerminal?: (event: NoiOfferTerminalEvent, slot: AutoCreatePersistedSlot,
    signal: AbortSignal) => Promise<boolean>;
  /** Trial-only injected transport; production has no provider and fails closed. */
  experimentalNoiAdapter?: (account: ChatGptAccountInput, owner: NoiOwner,
    authority: (kind: "proxy" | "login", requestId: string, profileId: string) => boolean, autoCreateRunId?: string) => Omit<NoiPipelineAdapter, "persist" | "canDispatch"> & {
    /** Login outcome source must carry the exact owner; unknown outcome remains isolated. */
    loginCompletion?: Promise<{ owner: NoiOwner; profileId: string; login: Exclude<AutoCreateLoginOutcome, "pending">; message?: string; evidence?: LoginEvidence }>;
    /** Synchronously revoke the exact attempt before a failed pipeline queues profile cleanup. */
    cancelLoginAttempt?: () => void;
    waitingForWindows?: () => boolean;
  };
  /** Read-only observer for a persisted owner. It must authenticate its source. */
  experimentalNoiReconcile?: (slot: AutoCreatePersistedSlot, signal: AbortSignal) => Promise<{
    operationId: string; generation: number; profileId: string; requestId: string;
    status: "UNKNOWN" | "PENDING" | "APPLIED_CURRENT";
    terminal?: { leaseId: string; revision: number; receiptId: string; success: boolean };
  }>;
  createProfile(input: {
    autoCreateRunId?: string;
    account: ChatGptAccountInput;
    proxyEndpoint: string;
    proxyProtocol: "socks5" | "http";
    placementProfileNames: string[];
    placementSlotIndex: number;
    operationId: string;
    signal: AbortSignal;
    transition: (state: AutoCreateProfileState, fields?: Partial<AutoCreatePersistedSlot>) => Promise<void>;
    onLateConfirmed: (profile: { name: string; profileId: string }, result: () => AutoCreateProfileExecutionResult) => boolean;
  }): Promise<AutoCreateProfileExecutionResult>;
  retryProfile(input: {
    profile: AutoCreateProfileHandle;
    account: ChatGptAccountInput;
    proxyEndpoint: string;
    proxyProtocol: "socks5" | "http";
    placementProfileNames: string[];
    placementSlotIndex: number;
    operationId: string;
    signal: AbortSignal;
    shouldMutate?: () => boolean;
    transition: (state: AutoCreateProfileState, fields?: Partial<AutoCreatePersistedSlot>) => Promise<void>;
  }): Promise<AutoCreateProfileExecutionResult>;
  recoverCreatedProfile?: (slot: AutoCreatePersistedSlot, signal: AbortSignal,
    shouldReopen?: () => boolean) => Promise<CreateDecision>;
  commitSuccessCleanupIntent?: (slot: AutoCreatePersistedSlot) => Promise<void>;
  observeOwnedProfilesBatch?: (slots: AutoCreatePersistedSlot[], signal: AbortSignal) =>
    Promise<Map<string, "running" | "stopped" | "unknown">>;
  closedObservationMode?: "observe" | "enforce";
  /** Closed profiles are disposable; retain no workflow or review owner. */
  discardClosedProfiles?: boolean;
  discardClosedProfile?: (slot: AutoCreatePersistedSlot, signal: AbortSignal) => Promise<void>;
  cancelClosedProfile?: (slot: AutoCreatePersistedSlot) => void;
  inspectProfile(slot: AutoCreatePersistedSlot, signal: AbortSignal): Promise<"running" | "stopped" | "unknown">;
  inspectPhysicalProfile?: (slot: AutoCreatePersistedSlot, signal: AbortSignal, report?: (reason: string) => void) =>
    Promise<"running" | "stopped" | "unknown">;
  /** Read-only Companion evidence, after physical absence, for this exact browser incarnation. */
  confirmNoiSessionReleased?: (slot: AutoCreatePersistedSlot, signal: AbortSignal) => Promise<boolean>;
  /** Admission only. Never supplies ownership for Stop or cache cleanup. */
  inspectDetachedProfiles?: (slots: AutoCreatePersistedSlot[], signal: AbortSignal) =>
    Promise<Map<string, { state: "running" | "stopped" | "unknown"; reason?: string }>>;
  confirmDetachedPidReuse?: (slot: AutoCreatePersistedSlot, signal: AbortSignal) => Promise<boolean>;
  recoverNoiCleanupProcess?: (slot: AutoCreatePersistedSlot, signal: AbortSignal, shouldMutate: () => boolean) =>
    Promise<{ localProfileDirectory: string; noiProcessIdentity: string } | undefined>;
  healthCheck(slot: AutoCreatePersistedSlot, signal: AbortSignal): Promise<number | null>;
  rotateRunningProfile(input: {
    slot: AutoCreatePersistedSlot;
    proxyEndpoint: string;
    proxyProtocol: "socks5" | "http";
    placementProfileNames: string[];
    signal: AbortSignal;
    shouldMutate?: () => boolean;
  }): Promise<void | { browserProcessIdentity: string; localProfileDirectory: string }>;
  recoverInterruptedProfile?: (slot: AutoCreatePersistedSlot, placementProfileNames: string[], signal: AbortSignal,
    shouldMutate?: () => boolean) => Promise<string | undefined | { endpoint?: string; browserProcessIdentity: string; localProfileDirectory: string }>;
  stopOwnedProfile(slot: AutoCreatePersistedSlot, signal: AbortSignal, shouldMutate?: () => boolean): Promise<void>;
  deleteProfileCache(slot: AutoCreatePersistedSlot, signal: AbortSignal, shouldMutate?: () => boolean): Promise<void>;
  finalizeAccount?: (profile: AutoCreateProfileHandle, outcome: "success" | "invalid" | "exhausted",
    context?: { generation: number; operationId: string; effectId: string }) => Promise<void | { receiptId: string }>;
  finalizeUnconfirmedAccount?: (slot: AutoCreatePersistedSlot,
    context: { generation: number; operationId: string; effectId: string }) => Promise<void | { receiptId: string }>;
  drainProductionRuns?: () => Promise<void>;
  resetStoppedAssignments?: (intent: NonNullable<AutoCreateRegistry['assignmentResetPending']>, signal: AbortSignal) => Promise<void>;
  sessionOnly?: boolean;
  finishSessionStop?(slots: AutoCreatePersistedSlot[]): Promise<void>;
  loadRegistry?: () => Promise<AutoCreateRegistry>;
  saveRegistry?: (registry: AutoCreateRegistry, operationId: string) => Promise<AutoCreateRegistry>;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  clearSchedule?: (handle: unknown) => void;
  onSnapshot?: (snapshot: AutoCreateSnapshot) => void;
  resolveAccountAssignment?: (account: ChatGptAccountInput) => Promise<AccountAssignmentEntry | null>;
  canMutateProfiles?: () => boolean;
  controlStore?: AutoCreateControlStoreAdapter;
  stopDrainTimeoutMs?: number;
  prepareSafetyV2?: () => Promise<void>;
  maxParallelSlotPipelines?: number;
  freshStartOnStart?: boolean;
  archivePreviousRun?: (registry: AutoCreateRegistry) => Promise<void>;
}

function successful(outcome: AutoCreateCompletionOutcome): outcome is "success" | "already_logged_in" {
  return outcome === "success" || outcome === "already_logged_in";
}

function invalid(outcome: AutoCreateCompletionOutcome): outcome is "invalid_credentials" | "invalid_totp" {
  return outcome === "invalid_credentials" || outcome === "invalid_totp";
}

function retryableProxyIssue(outcome: AutoCreateCompletionOutcome): boolean {
  return outcome === "proxy_or_page_slow";
}

function offerVerificationFinished(outcome: AutoCreateCompletionOutcome): boolean {
  return outcome === "offer_verified";
}

export const AUTO_CREATE_UNCONFIRMED_RETRY_MS = 2 * 60_000;
export const AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS = 3 * 60_000;
export const AUTO_CREATE_OFFER_UPGRADE_CHECK_LIMIT = 2;
export const AUTO_CREATE_SLOT_MAX_AGE_MS = AUTO_CREATE_SLOT_MAX_AGE_MINUTES * 60_000;
const ABSENCE_PROOF_MS = 5_000;

interface CompletedLoginRecord {
  evidence?: LoginEvidence;
  operationId: string;
  attemptId: string;
  ownerGeneration: number;
  accountRuntimeId: string;
  profile: AutoCreateProfileHandle;
  login: AutoCreateCompletionOutcome;
  message?: string;
  eventId?: string;
  nextAttemptAt?: string;
  receivedAt?: string;
  durabilityPending?: boolean;
}

export interface AutoCreateWorkflowEvent {
  kind: "WORKFLOW_STARTED" | "HEARTBEAT" | "TERMINAL_SUCCESS" | "TERMINAL_FAILURE" | "OWNER_LOST";
  generation: number;
  operationId: string;
  profileId: string;
  workflowLeaseId: string;
  revision: number;
  at?: string;
  receiptId?: string;
}

export class AutoCreateSupervisor {
  private registry: AutoCreateRegistry | undefined;
  // Exact owners loaded by this process, before it has admitted any new run.
  // A crash does not advance the persisted generation like a drained Stop does.
  private loadedNoiOwners = new Map<string, string>();
  private capturedLoadedNoiOwners = false;
  private registryReady: Promise<AutoCreateRegistry> | undefined;
  private readonly discardedClosedOwners = new Set<string>();
  private readonly closedDiscards = new Map<string, Promise<boolean>>();
  private readonly closedAttemptCancels = new Map<string, () => void>();
  private readonly pendingLoginOwners = new Map<Promise<void>, string>();
  private settings = normalizeAutoCreateSettings();
  private experimentalNoiMode = false;
  private readonly accounts = new Map<string, AutoCreateAccountRuntime>();
  private accountOrder: string[] = [];
  // Display only. Do not retain credentials or renumber after a skip, retry or release.
  private readonly originalPositions = new WeakMap<AutoCreateAccountRuntime["account"], number>();
  private queueProgress?: { reached: number; total: number };
  private readonly runtimeProfiles = new Map<number, AutoCreateProfileHandle>();
  private readonly lastHealthAt = new Map<number, number>();
  private readonly completedLogins = new Map<number, CompletedLoginRecord>();
  private readonly stoppedCompletions = new Map<string, AutoCreateDurableCompletion>();
  private readonly lateCreations = new Map<string, AutoCreateProfileExecutionResult>();
  private readonly pendingLoginSlots = new Set<number>();
  private readonly pendingLoginTasks = new Set<Promise<void>>();
  private readonly activeSlotTasks = new Map<number, Promise<void>>();
  private readonly activeReconcileTasks = new Map<string, Promise<void>>();
  private readonly settledNoiSchedulerTasks = new Set<Promise<void>>();
  private noiCompletionPass?: { runId: string; generation: number };
  private readonly reviewAbsence = new Map<string, { witness: AutoCreatePersistedSlot; at: number; generation: number }>();
  private readonly noiClosedProbeAt = new Map<string, number>();
  // Retry only positively proven non-dispatches; uncertain effects retain the
  // durable claim across restarts. Budget is local to this owner and process.
  private readonly noiStopRetry = new Map<string, { failures: number; nextAt: number }>();
  // The durable deadline fence stays set. Only this process knows which exact
  // attempt was rejected before dispatch, and only for the current controller.
  private readonly deadlineStopRetry = new Map<number, {
    signal: AbortSignal; generation: number; witness: AutoCreatePersistedSlot; failures: number; nextAt: number;
  }>();
  private readonly pendingNoiProxies = new Map<string, {
    waitingForWindows?: () => boolean;
    owner: NoiOwner; profileId: string; requestId: string; nextAt: number; resume(): Promise<void>;
  }>();
  private currentTick: Promise<void> | undefined;
  private retired = false;
  private sessionShutdownFinished = false;
  private timer: unknown;
  private controller = new AbortController();
  private busy = false;
  private lastError = "";
  private admissionHold?: {
    run: number; owner: AutoCreatePersistedSlot; since: number; reason: AutoCreateAdmissionReason;
  };
  private stopRequested = false;
  private stopIncomplete?: AutoCreateSnapshot["stopIncomplete"];
  private stopCompletion?: AutoCreateSnapshot["stopCompletion"];
  private stopInFlight?: Promise<AutoCreateSnapshot>;
  private stateWriter: Promise<void> = Promise.resolve();
  private readonly loadRegistry: () => Promise<AutoCreateRegistry>;
  private readonly saveRegistry: (registry: AutoCreateRegistry, operationId: string) => Promise<AutoCreateRegistry>;
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, delayMs: number) => unknown;
  private readonly clearSchedule: (handle: unknown) => void;
  private readonly controlStore?: AutoCreateControlStoreAdapter;
  private readonly safetyV2: boolean;
  private readonly stopDrainTimeoutMs: number;
  private readonly maxParallelSlotPipelines: number;

  constructor(private readonly dependencies: AutoCreateSupervisorDependencies) {
    this.loadRegistry = dependencies.loadRegistry ?? (() => readAutoCreateRegistry());
    this.saveRegistry = dependencies.saveRegistry ?? ((registry, operationId) => writeAutoCreateRegistry(registry, operationId));
    this.now = dependencies.now ?? Date.now;
    this.schedule = dependencies.schedule ?? ((callback, delay) => {
      const timer = setTimeout(callback, delay);
      timer.unref?.();
      return timer;
    });
    this.clearSchedule = dependencies.clearSchedule ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.controlStore = dependencies.controlStore;
    this.safetyV2 = Boolean(dependencies.controlStore);
    this.stopDrainTimeoutMs = Math.max(1, dependencies.stopDrainTimeoutMs ?? 5_000);
    this.maxParallelSlotPipelines = Math.max(1, Math.min(AUTO_CREATE_MAX_SLOTS,
      dependencies.maxParallelSlotPipelines ?? 1));
  }


  private closedOwnerKey(owner: Pick<AutoCreatePersistedSlot, "operationId" | "ownerGeneration" | "profileId">): string {
    return JSON.stringify([owner.ownerGeneration ?? this.registry?.generation ?? 0, owner.operationId, owner.profileId]);
  }

  private closedOwnerMatches(a: AutoCreatePersistedSlot, b: AutoCreatePersistedSlot, generation: number): boolean {
    return a.operationId === b.operationId && a.profileId === b.profileId
      && (a.ownerGeneration ?? generation) === (b.ownerGeneration ?? generation);
  }

  private stripClosedOwner(registry: AutoCreateRegistry, owner: AutoCreatePersistedSlot): void {
    const keep = (row: AutoCreatePersistedSlot) => !this.closedOwnerMatches(row, owner, registry.generation);
    registry.slots = registry.slots.filter(keep);
    for (const field of ["detachedNoiOwners", "detachedNoiLoginOwners", "closedNoiReviews"] as const) {
      if (registry[field]) {
        registry[field] = registry[field]!.filter(keep);
        if (!registry[field]!.length) delete registry[field];
      }
    }
    registry.reviewRecords = registry.reviewRecords?.filter(row => row.operationId !== owner.operationId || row.profileId !== owner.profileId);
    registry.noiOfferReceipts = registry.noiOfferReceipts?.filter(row => row.operationId !== owner.operationId
      || row.profileId !== owner.profileId || row.generation !== (owner.ownerGeneration ?? registry.generation));
    if (!registry.reviewRecords?.length) delete registry.reviewRecords;
    if (!registry.noiOfferReceipts?.length) delete registry.noiOfferReceipts;
    registry.updatedAt = new Date(this.now()).toISOString();
  }

  private forgetClosedRuntime(owner: AutoCreatePersistedSlot): void {
    const key = this.closedOwnerKey(owner);
    this.discardedClosedOwners.add(key);
    try { this.dependencies.cancelClosedProfile?.(structuredClone(owner)); }
    catch (error) { this.lastError = this.sanitizeError(error); }
    const attemptKey = JSON.stringify([this.slotOwnerGeneration(owner), owner.operationId]);
    this.closedAttemptCancels.get(attemptKey)?.();
    this.closedAttemptCancels.delete(attemptKey);
    for (const [task, taskOwner] of this.pendingLoginOwners) {
      if (taskOwner !== key) continue;
      this.pendingLoginTasks.delete(task);
      this.pendingLoginOwners.delete(task);
    }
    this.pendingNoiProxies.delete(owner.operationId);
    this.lateCreations.delete(owner.operationId);
    this.loadedNoiOwners.delete(owner.operationId);
    for (const [id, event] of this.stoppedCompletions) {
      if (event.owner.operationId === owner.operationId && event.owner.generation === this.slotOwnerGeneration(owner)) this.stoppedCompletions.delete(id);
    }
    const current = this.registry?.slots.find(row => row.slot === owner.slot);
    // A detached historical owner may share the slot number with a new profile.
    if (!current || this.closedOwnerMatches(current, owner, this.registry!.generation)) {
      this.pendingLoginSlots.delete(owner.slot);
      const completion = this.completedLogins.get(owner.slot);
      if (!completion || completion.operationId === owner.operationId) this.completedLogins.delete(owner.slot);
      this.runtimeProfiles.delete(owner.slot);
      this.lastHealthAt.delete(owner.slot);
      this.deadlineStopRetry.delete(owner.slot);
      this.activeSlotTasks.delete(owner.slot);
    }
    this.reviewAbsence.delete(this.reconciliationKey(owner));
    this.noiClosedProbeAt.delete(this.reconciliationKey(owner));
    const account = owner.accountRuntimeId ? this.accounts.get(owner.accountRuntimeId) : undefined;
    if (account) {
      account.account.password = "";
      account.account.totpSecret = "";
      account.state = "discarded_exhausted";
      this.accounts.delete(owner.accountRuntimeId!);
      this.accountOrder = this.accountOrder.filter(id => id !== owner.accountRuntimeId);
    }
    if (this.admissionHold && this.closedOwnerMatches(this.admissionHold.owner, owner, this.registry?.generation ?? 0)) this.admissionHold = undefined;
  }

  private async releaseClosedResources(owner: AutoCreatePersistedSlot, signal: AbortSignal, controlReady = false): Promise<void> {
    if (this.controlStore && !this.controlStore.forgetOwner) throw new Error("Closed owner deletion is unavailable.");
    if (!controlReady) await this.controlStore?.ensureCommitted();
    signal.throwIfAborted();
    await this.dependencies.discardClosedProfile?.(structuredClone(owner), signal);
    signal.throwIfAborted();
    await this.controlStore?.forgetOwner?.({ generation: this.slotOwnerGeneration(owner), operationId: owner.operationId }, owner.profileId!);
  }

  /** Migration consumes existing durable closure evidence, never infers closure from a missing lease. */
  private async discardLoadedClosedOwners(loaded: AutoCreateRegistry, signal = new AbortController().signal): Promise<AutoCreateRegistry> {
    if (!this.dependencies.discardClosedProfiles) return loaded;
    const owners = [...loaded.slots.filter(row => row.state === "CLOSE_OBSERVED" && !!row.closedObservedAt),
      ...(loaded.detachedNoiOwners ?? []).filter(row => row.state === "CLOSE_OBSERVED" || !!row.closedObservedAt),
      ...(loaded.detachedNoiLoginOwners ?? []), ...(loaded.closedNoiReviews ?? [])];
    for (const review of loaded.reviewRecords ?? []) {
      if (owners.some(owner => owner.operationId === review.operationId && owner.profileId === review.profileId)
        || [...loaded.slots, ...(loaded.detachedNoiOwners ?? [])].some(owner => owner.profileId === review.profileId)) continue;
      let generation = loaded.generation;
      try {
        const lease = await this.controlStore?.readWorkflowLease(review.operationId);
        if (lease?.profileId === review.profileId) generation = lease.owner.generation;
      } catch { /* An absent legacy lease does not negate the durable closure record. */ }
      owners.push({ slot: 1, operationId: review.operationId, profileId: review.profileId, profileName: review.profileName,
        ownerGeneration: generation, ownerRevision: 0, state: "CLOSE_OBSERVED", closedObservedAt: review.closedAt,
        accountState: "reserved", loginAttempts: 0, proxyFailureCount: 0, createdAt: review.closedAt, updatedAt: review.closedAt });
    }
    const seen = new Set<string>();
    const pending: AutoCreatePersistedSlot[] = [];
    for (const original of owners) {
      if (!original.profileId) continue;
      const owner = { ...original, ownerGeneration: original.ownerGeneration ?? loaded.generation };
      const key = this.closedOwnerKey(owner);
      if (seen.has(key)) continue;
      seen.add(key);
      this.discardedClosedOwners.add(key);
      pending.push(owner);
    }
    if (!pending.length || signal.aborted) return loaded;
    try {
      // Initialize once so concurrent hooks reach the same-turn native drain
      // batch without serializing behind one control-store write per owner.
      await this.controlStore?.ensureCommitted();
      signal.throwIfAborted();
    } catch (error) {
      this.lastError = this.sanitizeError(error);
      return loaded;
    }
    const released: AutoCreatePersistedSlot[] = [];
    for (let offset = 0; offset < pending.length && !signal.aborted; offset += 128) {
      const batch = pending.slice(offset, offset + 128);
      const results = await Promise.allSettled(batch.map(owner => this.releaseClosedResources(owner, signal, true)));
      for (let index = 0; index < results.length; index++) {
        const result = results[index]!;
        if (result.status === "fulfilled") released.push(batch[index]!);
        else this.lastError = this.sanitizeError(result.reason);
      }
    }
    if (!released.length || signal.aborted) return loaded;
    try {
      const next = structuredClone(loaded);
      for (const owner of released) this.stripClosedOwner(next, owner);
      // A failed write leaves every durable closure record available for retry;
      // failed resource hooks are never included in the removal transaction.
      loaded = await this.saveRegistry(next, released[0]!.operationId + "-discard-closed-batch");
      for (const owner of released) this.forgetClosedRuntime(owner);
    } catch (error) { this.lastError = this.sanitizeError(error); }
    return loaded;
  }

  /** After positive physical closure, revoke first and remove only this exact owner. */
  private discardClosedOwner(witness: AutoCreatePersistedSlot, signal: AbortSignal): Promise<boolean> {
    const key = this.closedOwnerKey(witness);
    const existing = this.closedDiscards.get(key);
    if (existing) return existing;
    const action = (async () => {
      let owner: AutoCreatePersistedSlot | undefined;
      await this.withStateWriter(async () => {
        const registry = this.registry;
        const current = registry?.slots.find(row => this.closedOwnerMatches(row, witness, registry.generation));
        if (!registry || !current || signal.aborted || !isDeepStrictEqual(current, witness)) return;
        this.discardedClosedOwners.add(key);
        this.forgetClosedRuntime(witness);
        const next = structuredClone(registry);
        const row = next.slots.find(row => this.closedOwnerMatches(row, witness, next.generation))!;
        row.state = "CLOSE_OBSERVED";
        row.closedObservedAt ??= new Date(this.now()).toISOString();
        row.ownerGeneration ??= registry.generation;
        row.ownerRevision = (row.ownerRevision ?? 0) + 1;
        row.updatedAt = new Date(this.now()).toISOString();
        this.registry = await this.saveRegistry(next, witness.operationId + "-closed-discard-intent");
        owner = structuredClone(row);
      });
      if (!owner) return false;
      await this.releaseClosedResources(owner, signal);
      return this.withStateWriter(async () => {
        const registry = this.registry;
        if (!registry || signal.aborted) return false;
        const current = registry.slots.find(row => this.closedOwnerMatches(row, owner!, registry.generation));
        if (!current || current.state !== "CLOSE_OBSERVED" || !current.closedObservedAt) return false;
        const next = structuredClone(registry);
        this.stripClosedOwner(next, owner!);
        this.registry = await this.saveRegistry(next, owner!.operationId + "-discard-closed");
        this.forgetClosedRuntime(owner!);
        this.diagnose(owner!, "SLOT_RELEASED", { result: "COMMITTED", reasonCode: "PROFILE_DISCARDED" });
        this.publish();
        return true;
      });
    })().finally(() => { if (this.closedDiscards.get(key) === action) this.closedDiscards.delete(key); });
    this.closedDiscards.set(key, action);
    return action;
  }

  private scheduleDiscardClosedProfiles(signal: AbortSignal): void {
    const inspect = this.dependencies.inspectPhysicalProfile;
    if (!this.dependencies.discardClosedProfiles || !inspect || signal.aborted) return;
    const candidates = (this.registry?.slots ?? []).filter(row => !!row.profileId && !!row.profileName);
    let batch: Promise<Map<string, "running" | "stopped" | "unknown">> | undefined;
    for (const copy of candidates) {
      // A Create/Run still in flight is not a closed browser. Its pipeline must first settle or bind process identity.
      if (["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN", "STARTING", "START_UNKNOWN"].includes(copy.state)
        && this.activeSlotTasks.has(copy.slot) && !copy.browserProcessIdentity && !copy.noiProcessIdentity) continue;
      const key = "discard:" + this.closedOwnerKey(copy);
      if (this.activeReconcileTasks.has(key)) continue;
      const witness = structuredClone(copy);
      const task = (async () => {
        const physical = witness.state === "CLOSE_OBSERVED" && witness.closedObservedAt
          && this.discardedClosedOwners.has(this.closedOwnerKey(witness)) ? "stopped"
          : this.dependencies.observeOwnedProfilesBatch
            ? (await (batch ??= this.dependencies.observeOwnedProfilesBatch(structuredClone(candidates), signal))).get(witness.operationId) ?? "unknown"
            : await inspect(witness, signal);
        const row = this.registry?.slots.find(row => row.slot === witness.slot && row.operationId === witness.operationId);
        if (physical !== "stopped" || signal.aborted || !isDeepStrictEqual(row, witness)) return;
        await this.discardClosedOwner(witness, signal);
      })().catch(error => { this.lastError = this.sanitizeError(error); }).finally(() => {
        if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
        if (!this.registry?.slots.some(row => row.operationId === witness.operationId) && this.registry?.mode === "running"
          && !this.controller.signal.aborted && !this.stopRequested) this.setTimer(0);
        this.publish();
      });
      this.activeReconcileTasks.set(key, task);
    }
  }

  private async ensureRegistry(): Promise<AutoCreateRegistry> {
    if (this.registry) return this.registry;
    if (this.registryReady) return this.registryReady;
    const loading = (async () => {
      let loaded = await this.loadRegistry();
      loaded = await this.discardLoadedClosedOwners(loaded);
      if (this.controlStore) {
        let changed = false;
        for (const slot of loaded.slots) {
          if (!slot.profileId || this.discardedClosedOwners.has(this.closedOwnerKey({ ...slot, ownerGeneration: slot.ownerGeneration ?? loaded.generation }))) continue;
          const lease = await this.controlStore.readWorkflowLease(slot.operationId);
          if (!lease) continue;
          const ownerGeneration = slot.ownerGeneration ?? loaded.generation;
          if (lease.owner.generation !== ownerGeneration || lease.profileId !== slot.profileId) {
            transitionAutoCreateSlot(loaded, slot.slot, slot.operationId, "STALE_ISOLATED", {
              lastError: "Workflow lease identity conflicts with the persisted owner."
            }, new Date(this.now()).toISOString());
            changed = true;
            continue;
          }
          if ((slot.workflowLeaseRevision ?? 0) >= lease.revision && slot.workflowLeaseId === lease.leaseId) continue;
          const phase: AutoCreateProfileState = lease.state === "active" ? "WORKFLOW_ACTIVE"
            : lease.state === "terminal_success" ? "TERMINAL_SUCCESS"
              : lease.state === "terminal_failure" ? "TERMINAL_FAILURE" : "CLOSE_OBSERVED";
          transitionAutoCreateSlot(loaded, slot.slot, slot.operationId, phase, {
            workflowLeaseId: lease.leaseId,
            workflowLeaseState: lease.state,
            workflowLeaseRevision: lease.revision,
            workflowLeaseUpdatedAt: lease.updatedAt,
            ...(lease.state === "owner_lost" ? {
              closeReason: "external_unknown", closeInitiator: "workflow_lease_recovery"
            } : {})
          }, new Date(this.now()).toISOString());
          changed = true;
        }
        // A terminal lease may have reached durable storage immediately before
        // a failed registry write. Rehydrate detached owners by identity rather
        // than touching the slot number, which may belong to a new profile.
        for (const owner of loaded.detachedNoiOwners ?? []) {
          if (this.discardedClosedOwners.has(this.closedOwnerKey({ ...owner, ownerGeneration: owner.ownerGeneration ?? loaded.generation }))) continue;
          const lease = await this.controlStore.readWorkflowLease(owner.operationId);
          if (!lease || lease.owner.generation !== owner.ownerGeneration || lease.profileId !== owner.profileId
            || lease.leaseId !== owner.workflowLeaseId || lease.revision < (owner.workflowLeaseRevision ?? 0)) {
            throw new Error("Detached workflow lease identity is unavailable or inconsistent.");
          }
          if (lease.revision === owner.workflowLeaseRevision && lease.state === owner.workflowLeaseState) continue;
          if (lease.revision === owner.workflowLeaseRevision || lease.state === "active") {
            throw new Error("Detached workflow lease revision is inconsistent.");
          }
          owner.workflowLeaseRevision = lease.revision;
          owner.workflowLeaseState = lease.state;
          owner.workflowLeaseUpdatedAt = lease.updatedAt;
          owner.state = lease.state === "terminal_success" ? "TERMINAL_SUCCESS"
            : lease.state === "terminal_failure" ? "TERMINAL_FAILURE" : "CLOSE_OBSERVED";
          owner.ownerRevision = (owner.ownerRevision ?? 0) + 1;
          owner.updatedAt = lease.updatedAt;
          changed = true;
        }
        if (changed) loaded = await this.saveRegistry(loaded, "workflow-lease-reconcile");
      }
      if (!this.capturedLoadedNoiOwners) {
        this.loadedNoiOwners = new Map(loaded.slots.filter(slot => slot.networkMode === "noi")
          .map(slot => [slot.operationId, JSON.stringify(slot)]));
        this.capturedLoadedNoiOwners = true;
      }
      this.registry = loaded;
      return loaded;
    })();
    this.registryReady = loading;
    try { return await loading; }
    catch (error) {
      this.registry = undefined;
      throw error;
    } finally {
      if (this.registryReady === loading) this.registryReady = undefined;
    }
  }

  private async withStateWriter<T>(task: () => Promise<T>, timeoutMs?: number, taskTimeoutMs?: number): Promise<T> {
    const previous = this.stateWriter.catch(() => undefined);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    this.stateWriter = previous.then(() => gate);
    if (timeoutMs === undefined) await previous;
    else {
      const acquired = await Promise.race([previous.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), Math.max(1, timeoutMs)))]);
      if (!acquired) {
        release();
        throw new Error("Auto Create state writer did not settle before the Stop deadline.");
      }
    }
    let releaseWhenSettled = false;
    try {
      const running = Promise.resolve().then(task);
      if (taskTimeoutMs === undefined) return await running;
      const outcome = await Promise.race([
        running.then((value) => ({ settled: true as const, value }), (error) => ({ settled: true as const, error })),
        new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), Math.max(1, taskTimeoutMs)))
      ]);
      if (!outcome.settled) {
        releaseWhenSettled = true;
        void running.then(release, release);
        throw new Error("Auto Create state writer task did not settle before the Stop deadline.");
      }
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    } finally {
      if (!releaseWhenSettled) release();
    }
  }

  private async persist(operationId: string): Promise<void> {
    return this.withStateWriter(() => this.persistUnlocked(operationId));
  }

  private async persistUnlocked(operationId: string): Promise<void> {
    if (!this.registry) return;
    this.registry = await this.saveRegistry(this.registry, operationId);
    this.publish();
  }

  /** An exited browser can still have a Native admission, session or job.
   * Only explicit confirmation within the physical observation's lifetime
   * permits release. The next tick can observe again, never dispatch again. */
  private async nativeSessionReleased(slot: AutoCreatePersistedSlot, signal: AbortSignal, absentAt: number, report?: (reason: string) => void): Promise<boolean> {
    const confirm = this.dependencies.confirmNoiSessionReleased;
    if (slot.networkMode !== "noi" || !confirm) return true;
    const remaining = ABSENCE_PROOF_MS - (performance.now() - absentAt);
    if (signal.aborted || remaining <= 0 || !this.dependencies.inspectPhysicalProfile) return false;
    const deadline = new AbortController();
    const probe = AbortSignal.any([signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), remaining);
    let cancel!: () => void;
    const cancelled = new Promise<false>(resolve => { cancel = () => resolve(false); });
    probe.addEventListener("abort", cancel, { once: true });
    try {
      const result = await Promise.race([confirm(structuredClone(slot), probe), cancelled]);
      if (result === true && !probe.aborted && performance.now() - absentAt <= ABSENCE_PROOF_MS) return true;
    } catch { /* Observation unavailable. Retain the owner and report a safe category below. */ }
    finally {
      clearTimeout(timer);
      probe.removeEventListener("abort", cancel);
    }
    if (!signal.aborted && report) report(deadline.signal.aborted ? "TIMEOUT" : "NATIVE_UNCONFIRMED");
    else if (!signal.aborted) this.diagnose(slot, "SLOT_RETAINED", {
      stage: "admission", result: "UNKNOWN", reasonCode: deadline.signal.aborted ? "TIMEOUT" : "UNCONFIRMED"
    });
    return false;
  }

  /** The caller validates the owner set and expiry again before commit. */
  private async observeNoiRelease(slot: AutoCreatePersistedSlot, signal: AbortSignal,
    report?: (reason: string) => void): Promise<number | undefined> {
    const inspect = this.dependencies.inspectPhysicalProfile;
    if (!inspect || signal.aborted || !slot.profileId) return;
    const physical = await inspect(structuredClone(slot), signal, report).catch(() => "unknown");
    if (physical === "running") report?.("PROCESS_PRESENT");
    if (physical !== "stopped" || signal.aborted) return;
    const absentAt = performance.now();
    if (await this.nativeSessionReleased(slot, signal, absentAt, report)) return absentAt + ABSENCE_PROOF_MS;
  }

  private async removeSlotAndPersist(slot: Pick<AutoCreatePersistedSlot, "slot" | "operationId">,
    operationId: string, signal?: AbortSignal, expectedGeneration = this.registry?.generation,
    finalCheck?: () => Promise<boolean>): Promise<boolean> {
    const owner = this.currentOwnedSlot(slot);
    if (!owner || expectedGeneration !== this.registry?.generation || signal?.aborted
      || !this.slotMutationAllowed(owner)) return false;
    const witness = structuredClone(owner);
    const expectedMode = this.registry?.mode;
    if (witness.closeReason === "email_verification_after_totp" &&
        (!this.dependencies.inspectPhysicalProfile || !witness.accountReviewDigest || !witness.accountMasked || !witness.profileId || !witness.profileName)) return false;
    let observedAbsentAt: number | undefined;
    if (witness.profileId || witness.profileName) {
      if (!signal || !witness.profileId) return false;
      // Inventory stays outside the writer. Only changes to this exact owner
      // invalidate its proof; independent slots may keep making progress.
      await this.stateWriter;
      if (signal.aborted || this.registry?.generation !== expectedGeneration
        || JSON.stringify(this.currentOwnedSlot(slot)) !== JSON.stringify(witness)) return false;
      const absent = await (this.dependencies.inspectPhysicalProfile
        ? this.dependencies.inspectPhysicalProfile(witness, signal)
        : this.dependencies.inspectProfile(witness, signal)).catch(() => "unknown");
      if (absent !== "stopped") {
        this.diagnose(witness, "SLOT_RETAINED", { result: "UNKNOWN", reasonCode: absent === "running" ? "PROCESS_PRESENT" : "UNCONFIRMED" });
        return false;
      }
      observedAbsentAt = performance.now();
      if (this.dependencies.discardClosedProfiles) return this.discardClosedOwner(witness, signal);
      if (!await this.nativeSessionReleased(witness, signal, observedAbsentAt)) return false;
    }
    const proofFresh = () => observedAbsentAt === undefined || performance.now() - observedAbsentAt <= ABSENCE_PROOF_MS;
    return this.withStateWriter(async () => {
      const registry = this.registry;
      const current = this.currentOwnedSlot(slot);
      if (!registry || !current || signal?.aborted || registry.generation !== expectedGeneration || registry.mode !== expectedMode || !proofFresh()
        || !this.slotMutationAllowed(current)
        || current.ownerGeneration !== witness.ownerGeneration || current.ownerRevision !== witness.ownerRevision
        || current.profileId !== witness.profileId || current.profileName !== witness.profileName
        || JSON.stringify(current) !== JSON.stringify(witness)) return false;
      if (finalCheck && !await finalCheck()) return false;
      if (signal?.aborted || !proofFresh() || registry.mode !== expectedMode || this.registry !== registry || this.currentOwnedSlot(slot) !== current
        || !this.slotMutationAllowed(current) || JSON.stringify(current) !== JSON.stringify(witness)) return false;
      const before = structuredClone(registry);
      if (current.closeReason === "email_verification_after_totp") {
        if (!current.closeReceiptId || !current.accountReviewDigest || !current.accountMasked || !current.profileId || !current.profileName || !registry.reviewSalt) return false;
        registry.reviewRecords ??= [];
        if (!registry.reviewRecords.some(record => record.operationId === current.operationId)) registry.reviewRecords.push({
          operationId: current.operationId, profileId: current.profileId, profileName: current.profileName,
          accountMasked: current.accountMasked, accountReviewDigest: current.accountReviewDigest,
          reason: "email_verification_after_totp", closedAt: new Date(this.now()).toISOString()
        });
      }
      removeAutoCreateSlot(registry, slot.slot, slot.operationId, new Date(this.now()).toISOString());
      try { await this.persistUnlocked(operationId); }
      catch (error) { this.registry = before; throw error; }
      this.diagnose(witness, "SLOT_RELEASED", { result: "COMMITTED" });
      return true;
    });
  }

  private async reserveSlotAndPersist(expectedGeneration: number, signal: AbortSignal,
    admissionCurrent?: () => boolean): Promise<{
    slot: AutoCreatePersistedSlot; account: AutoCreateAccountRuntime;
  } | null> {
    return this.withStateWriter(async () => {
      if (!this.registry || this.registry.mode !== "running" || this.registry.generation !== expectedGeneration
        || signal.aborted || this.stopRequested || (admissionCurrent && !admissionCurrent())) return null;
      // A legacy STOPPED row can still carry a named owner. The reservation
      // primitive treats it as empty and would otherwise replace it silently.
      if (this.dependencies.confirmNoiSessionReleased && this.registry.slots.some(row =>
        row.networkMode === "noi" && (row.profileId || row.profileName) && !autoCreateStateOccupiesSlot(row.state))) return null;
      const account = this.accountOrder.map(id => this.accounts.get(id)).find(entry => entry?.state === "queued"
        && !this.registry!.slots.some(owner => owner.accountRuntimeId === entry.correlationId));
      if (!account) return null;
      const before = structuredClone(this.registry);
      const slot = reserveAutoCreateSlot(this.registry, new Date(this.now()).toISOString(),
        this.dependencies.experimentalReservationId?.());
      if (slot) {
        if (this.registry.noiOfferReceipts?.some(receipt => receipt.operationId === slot.operationId)) {
          this.registry = before;
          throw new Error("New operation conflicts with a retained Nối terminal receipt.");
        }
        if (this.experimentalNoiMode) slot.networkMode = "noi";
        this.registry.reviewSalt ??= randomBytes(32).toString("hex");
        slot.accountReviewDigest = createHash("sha256").update(this.registry.reviewSalt + "\0" + account.account.username.trim().toLowerCase()).digest("hex");
        slot.accountRuntimeId = account.correlationId;
        slot.accountMasked = maskAutoCreateEmail(account.account.username);
        slot.accountState = "reserved";
        account.state = "reserved";
        try { await this.persistUnlocked(`${slot.operationId}-reserve`); }
        catch (error) {
          // A writer can commit and then fail while releasing its lock. Only
          // a fresh read proving the reservation absent permits requeue.
          let absent = false;
          try {
            const stored = await this.loadRegistry();
            absent = stored.runId === before.runId && stored.generation === before.generation
              && !stored.slots.some(owner => owner.operationId === slot.operationId
                || owner.accountRuntimeId === account.correlationId);
          } catch { /* An unreadable commit outcome retains the claim. */ }
          if (absent) { this.registry = before; account.state = "queued"; }
          else if (this.registry) this.registry.mode = "paused";
          throw error;
        }
      }
      if (slot && this.queueProgress && this.accounts.get(account.correlationId) === account) {
        this.queueProgress.reached = Math.max(this.queueProgress.reached, this.originalPositions.get(account.account) ?? 0);
      }
      return slot ? { slot, account } : null;
    });
  }

  private publish(): void {
    if (this.retired) return;
    this.dependencies.onSnapshot?.(this.snapshot());
  }

  private setTimer(delayMs = 1000): void {
    if (this.retired) return;
    if (this.timer !== undefined) this.clearSchedule(this.timer);
    this.timer = this.schedule(() => {
      this.timer = undefined;
      void this.tick();
    }, delayMs);
  }

  private scrubAccounts(): void {
    for (const entry of this.accounts.values()) {
      entry.account.password = "";
      entry.account.totpSecret = "";
    }
    this.accounts.clear();
    this.accountOrder = [];
    this.queueProgress = undefined;
  }

  private sanitizeError(error: unknown): string {
    let value = sanitizeAutoCreateError(error);
    for (const entry of this.accounts.values()) {
      for (const secret of [entry.account.password, entry.account.totpSecret]) {
        if (secret) value = value.split(secret).join("***");
      }
    }
    return value;
  }

  private slotOwnerGeneration(slot: AutoCreatePersistedSlot): number {
    return slot.ownerGeneration ?? this.registry?.generation ?? 0;
  }

  async persistBridgeLoginReceipt(owner: { operationId: string; generation: number; slot: number; attempt: number },
    profileName: string, observation: import("./chatgptExtensionBridge.js").AutoCreateLoginReceiptObservation,
    store: Pick<ReturnType<typeof import("./autoCreateLoginReceiptStore.js").createLoginReceiptStore>, "record">): Promise<boolean> {
    if (!observation.loginAttemptId) return false;
    const captured = await this.withStateWriter(async () => {
      const current = this.registry?.slots.find(row => row.slot === owner.slot && row.operationId === owner.operationId
        && this.slotOwnerGeneration(row) === owner.generation && row.profileId === observation.profileId
        && row.profileName === profileName && row.loginAttempts === owner.attempt && Boolean(row.accountCorrelationId));
      if (!current || this.discardedClosedOwners.has(this.closedOwnerKey(current))) return undefined;
      return { witness: JSON.stringify(current), accountCorrelationId: current.accountCorrelationId! };
    });
    if (!captured) return false;
    // The receipt is append-only evidence for the captured owner. Never hold the
    // supervisor writer across storage I/O; an interrupted or late write must
    // not prevent Stop or let a replacement owner inherit this receipt.
    const result = await store.record({ generation: owner.generation, operationId: owner.operationId,
        slot: owner.slot, profileId: observation.profileId, accountCorrelationId: captured.accountCorrelationId,
        attempt: owner.attempt, bridgeAttemptId: observation.loginAttemptId! }, observation.state, observation.status);
    if (result === "conflict") return false;
    return this.withStateWriter(async () => JSON.stringify(this.currentOwnedSlot(owner)) === captured.witness);
  }

  private currentOwnedSlot(slot: Pick<AutoCreatePersistedSlot, "slot" | "operationId">): AutoCreatePersistedSlot | undefined {
    return this.registry?.slots.find((entry) => entry.slot === slot.slot && entry.operationId === slot.operationId
      && !this.discardedClosedOwners.has(this.closedOwnerKey(entry)));
  }

  private slotMutationAllowed(slot: Pick<AutoCreatePersistedSlot, "slot" | "operationId">): boolean {
    const current = this.currentOwnedSlot(slot);
    return Boolean(current) && current?.workflowLeaseState !== "active";
  }

  private async cleanupTerminalSlot(slot: AutoCreatePersistedSlot, signal: AbortSignal,
    endpoint?: string, recovery = false): Promise<void> {
    const generation = this.registry?.generation;
    if (generation === undefined || slot.deadlineStopDispatch || !slot.profileId || !slot.profileName) return;
    if (slot.networkMode === "noi") {
      await this.reconcileNoiCleanup(structuredClone(slot), signal, generation);
      return;
    }
    let witness = structuredClone(slot);
    const valid = () => !signal.aborted && !this.stopRequested && this.registry?.mode === "running"
      && this.registry.generation === generation && witness.state === "CLEANUP_PENDING"
      && this.slotMutationAllowed(witness) && JSON.stringify(this.currentOwnedSlot(witness)) === JSON.stringify(witness);
    const inspect = () => (this.dependencies.inspectPhysicalProfile ?? this.dependencies.inspectProfile)(
      structuredClone(witness), signal);
    const checkpoint = (fields: Partial<AutoCreatePersistedSlot>) => this.withStateWriter(async () => {
      if (!valid()) return false;
      await this.transitionUnlocked(witness, "CLEANUP_PENDING", fields);
      const current = this.currentOwnedSlot(witness);
      if (!current || current.ownerGeneration !== witness.ownerGeneration || current.profileId !== witness.profileId
        || current.browserProcessIdentity !== witness.browserProcessIdentity || current.profileName !== witness.profileName
        || current.localProfileDirectory !== witness.localProfileDirectory || current.ownerRevision !== (witness.ownerRevision ?? 0) + 1
        || Object.entries(fields).some(([key, value]) => current[key as keyof AutoCreatePersistedSlot] !== value)) return false;
      witness = structuredClone(current);
      return valid();
    });
    if (!valid()) return;
    // A previous receipt cannot supersede a current running UI. Removal still
    // performs its own fresh physical check, after any intervening writes.
    let state = witness.closeReceiptId
      ? await this.dependencies.inspectProfile(structuredClone(witness), signal)
      : await inspect();
    if (!valid()) return;
    if (state === "running" && !witness.closeReceiptId && !witness.cleanupStopDispatch && witness.closeIntentId) {
      // Persist before the receiver boundary. After a crash only observe this operation.
      if (!await checkpoint({ cleanupStopDispatch: "may_have_run" }) || !valid()) return;
      await this.dependencies.stopOwnedProfile(structuredClone(witness), signal, valid);
      if (!valid()) return;
      state = await inspect();
    }
    if (!valid()) return;
    if (state !== "stopped" || witness.cleanupCacheDispatch) {
      this.diagnose(witness, "RECONCILIATION_REQUIRED", { result: "UNKNOWN" });
      return;
    }
    if (!witness.closeReceiptId && !await checkpoint({
      closeReceiptId: autoCreateEffectId({ generation: this.slotOwnerGeneration(witness),
        operationId: witness.operationId }, "STOP_RECEIPT")
    })) return;
    if (!valid()) return;
    const review = witness.closeReason === "email_verification_after_totp";
    if (!review && this.settings.cleanupLocalCache) {
      if (!await checkpoint({ cleanupCacheDispatch: "may_have_run" }) || !valid()) return;
      if (await inspect() !== "stopped" || !valid()) return;
      try {
        await this.dependencies.deleteProfileCache(structuredClone(witness), signal, valid);
      } catch (error) {
        // Only an explicit pre-dispatch rejection proves a later attempt is safe.
        if (error instanceof Error && "code" in error && error.code === "AUTO_CREATE_CACHE_NOT_DISPATCHED" && valid()) {
          await checkpoint({ cleanupCacheDispatch: undefined });
        }
        throw error;
      }
      if (!valid()) return;
    }
    const suffix = review ? "email-review" : recovery ? "pending-cleanup-recovered" : "terminal-cleanup";
    if (await this.removeSlotAndPersist(witness, witness.operationId + "-" + suffix, signal, generation, async () => valid())) {
      if (endpoint) this.dependencies.proxyPool.release(endpoint, recovery && !review);
      if (recovery && !review) this.requeueAccountForClosedSlot(witness);
      if (!this.registry?.slots.some(entry => entry.slot === witness.slot)) this.runtimeProfiles.delete(witness.slot);
    }
  }

  private slotExceededMaximumAge(slot: AutoCreatePersistedSlot): boolean {
    const createdAt = Date.parse(slot.createdAt);
    return Number.isFinite(createdAt) && this.now() - createdAt >= AUTO_CREATE_SLOT_MAX_AGE_MS;
  }

  // The created identity alone does not confirm Run or placement. A failed
  // isolation write may leave the same bootstrap at its STARTING checkpoint.
  private isUnconfirmedNoiBootstrap(slot: AutoCreatePersistedSlot): boolean {
    return slot.networkMode === "noi" && slot.noiStage === "BOOTSTRAP_PENDING" && !slot.noiRequestId;
  }

  private async deadlineRetryHasClearWorkflow(slot: AutoCreatePersistedSlot): Promise<boolean> {
    const noLease = slot.workflowLeaseState === undefined && slot.workflowLeaseId === undefined
      && slot.workflowLeaseRevision === undefined && slot.workflowLeaseUpdatedAt === undefined;
    if (!this.controlStore) return noLease;
    const lease = await this.controlStore.readWorkflowLease(slot.operationId);
    if (noLease ? lease !== null : !lease || slot.workflowLeaseState !== "active" || lease.state !== "active"
      || !slot.workflowLeaseId || lease.leaseId !== slot.workflowLeaseId || lease.profileId !== slot.profileId
      || lease.owner.generation !== slot.ownerGeneration || lease.owner.operationId !== slot.operationId
      || lease.revision !== slot.workflowLeaseRevision) return false;
    const pending = await this.controlStore.pendingCompletions();
    return !pending.some(event => event.owner.operationId === slot.operationId
      && event.owner.generation === slot.ownerGeneration);
  }

  /** Stop and release an exact owner after the configured slot lifetime. */
  private async expireOwnedSlot(copy: AutoCreatePersistedSlot, signal: AbortSignal,
    generation: number, observedRunning = false): Promise<boolean> {
    if (!this.slotExceededMaximumAge(copy)) return false;
    const current = this.currentOwnedSlot(copy);
    if (!current || this.isUnconfirmedNoiBootstrap(current)) return true;
    const retry = current.deadlineStopDispatch && this.deadlineStopRetry.get(copy.slot);
    if (current.noiCloseDispatch || current.cleanupStopDispatch || current.cleanupCacheDispatch || current.closeReceiptId
      || (!retry && (current.deadlineStopDispatch || current.closeIntentId))) return true;
    const retryIdle = () => !this.retired && !this.pauseRequested && !this.stopRequested && !signal.aborted
      && this.registry?.mode === "running" && this.registry.generation === generation
      && !this.activeSlotTasks.has(copy.slot) && !this.completedLogins.has(copy.slot)
      && !this.pendingLoginSlots.has(copy.slot) && !this.pendingNoiProxies.has(copy.operationId);
    const retryCurrent = () => retry && retry.signal === signal && retry.generation === generation
      && this.deadlineStopRetry.get(copy.slot) === retry && retryIdle()
      && isDeepStrictEqual(this.currentOwnedSlot(copy), retry.witness);
    if (retry) {
      const inspect = this.dependencies.inspectPhysicalProfile;
      if (!inspect || this.now() < retry.nextAt || !retryCurrent() || !isDeepStrictEqual(copy, retry.witness)
        || !await this.deadlineRetryHasClearWorkflow(copy) || !retryCurrent()
        || (!observedRunning && await inspect(structuredClone(copy), signal) !== "running") || !retryCurrent()) return true;
    }
    if (!current.profileId || !current.profileName) {
      // A deadline is not proof that Create failed or that a browser is absent.
      // Retain the exact owner and assignment until independent reconciliation.
      await this.withStateWriter(async () => {
        const owner = this.currentOwnedSlot(copy);
        if (!owner || signal.aborted || this.registry?.mode !== "running" || this.registry.generation !== generation
          || owner.ownerGeneration !== copy.ownerGeneration || owner.ownerRevision !== copy.ownerRevision
          || (owner.profileId && owner.profileName) || owner.state === "STALE_ISOLATED") return;
        await this.transitionUnlocked(owner, "STALE_ISOLATED", {
          reviewReason: "slot_expired_unconfirmed",
          lastError: "Profile identity is unconfirmed; ownership requires reconciliation.", deadlineAt: undefined
        });
      });
      return true;
    }
    {
      // Claim each attempt before entering the receiver. Never clear the fence.
      if (this.activeSlotTasks.has(current.slot)) return true;
      let claimed: AutoCreatePersistedSlot | undefined;
      await this.withStateWriter(async () => {
        const latest = this.currentOwnedSlot(copy);
        if (!latest || this.isUnconfirmedNoiBootstrap(latest) || signal.aborted
          || this.registry?.mode !== "running" || this.registry.generation !== generation
          || !isDeepStrictEqual(latest, copy) || latest.noiCloseDispatch || latest.cleanupStopDispatch
          || latest.cleanupCacheDispatch || latest.closeReceiptId
          || (latest.workflowLeaseState === "active" && !latest.workflowLeaseId)
          || (retry ? !retryCurrent() : latest.deadlineStopDispatch || latest.closeIntentId)) return;
        // An ambiguous write consumes the retry as well.
        this.deadlineStopRetry.delete(copy.slot);
        const fields = {
          closeReason: "slot_expired", closeInitiator: "slot_deadline", deadlineStopDispatch: "may_have_run" as const,
          closeIntentId: autoCreateEffectId({ generation: this.slotOwnerGeneration(latest), operationId: latest.operationId }, "SLOT_EXPIRY_STOP")
        };
        await this.transitionUnlocked(latest, "CLEANUP_PENDING", fields);
        const committed = this.currentOwnedSlot(copy);
        if (committed && isDeepStrictEqual(committed, { ...latest, ...fields, state: "CLEANUP_PENDING",
          ownerRevision: (latest.ownerRevision ?? 0) + 1, updatedAt: committed.updatedAt,
          phaseEnteredAt: committed.phaseEnteredAt })) claimed = structuredClone(committed);
      });

      const witness = claimed as AutoCreatePersistedSlot | undefined;
      if (!witness) return true;
      const stillOwned = () => (!retry || retryIdle()) && !signal.aborted && !this.stopRequested
        && this.registry?.mode === "running" && this.registry.generation === generation
        && isDeepStrictEqual(this.currentOwnedSlot(copy), witness);
      // The earlier probe cannot cover a process exit or a completion arriving
      // while the claim was being persisted. Verify both again outside the writer.
      if (retry && (!stillOwned()
        || await this.dependencies.inspectPhysicalProfile?.(structuredClone(witness), signal) !== "running"
        || !stillOwned() || !await this.deadlineRetryHasClearWorkflow(witness))) return true;
      let stopped = false;
      if (stillOwned()) {
        try { await this.dependencies.stopOwnedProfile(structuredClone(witness), signal, stillOwned); stopped = true; }
        catch (error) {
          const failures = (retry?.failures ?? 0) + 1;
          const identity = witness.networkMode === "noi" ? witness.noiProcessIdentity : witness.browserProcessIdentity;
          if (error instanceof Error && "code" in error && error.code === "AUTO_CREATE_STOP_NOT_DISPATCHED"
            && failures <= 2 && stillOwned() && retryIdle() && witness.ownerGeneration === generation
            && isBrowserIdentity(identity) && witness.localProfileDirectory?.trim()
            && AUTO_CREATE_PROFILE_ID.test(witness.profileId ?? "")) {
            this.deadlineStopRetry.set(copy.slot, { signal, generation, witness, failures,
              nextAt: this.now() + 5000 * 2 ** (failures - 1) });
          }
        }
      }
      if (stopped && this.dependencies.inspectPhysicalProfile && stillOwned() && witness.workflowLeaseState !== "active"
        && witness.accountState !== "reserved" && witness.accountState !== "login_pending"
        && await this.removeSlotAndPersist(witness, `${witness.operationId}-deadline-confirmed`, signal, generation,
          async () => (!retry || await this.deadlineRetryHasClearWorkflow(witness)) && stillOwned())) {
        const account = witness.accountRuntimeId ? this.accounts.get(witness.accountRuntimeId) : undefined;
        if (account) account.state = "discarded_exhausted";
        this.runtimeProfiles.delete(witness.slot);
      }
      return true;
    }
  }

  private diagnose(slot: AutoCreatePersistedSlot, eventCode: string, fields: Partial<AutoCreateDiagnostic>): void {
    try {
      const owned = this.registry?.slots.some(row => row.operationId === slot.operationId &&
        row.slot === slot.slot && this.slotOwnerGeneration(row) === this.slotOwnerGeneration(slot));
      void this.dependencies.writeDiagnostic?.({
        component: "supervisor", eventCode, slot: slot.slot, operationId: slot.operationId,
        generation: this.slotOwnerGeneration(slot), profileId: slot.profileId,
        runId: owned ? this.registry?.runId : undefined, ...fields
      }).catch(() => {});
    } catch { /* Diagnostic failure cannot affect the state writer. */ }
  }

  private async acceptCompletedLogin(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    profile: AutoCreateProfileHandle, completion: {
      login: AutoCreateCompletionOutcome;
      evidence?: LoginEvidence;
      message?: string;
    }, attempt: number): Promise<void> {
    const current = this.registry?.slots.find((entry) => entry.slot === slot.slot && entry.operationId === slot.operationId);
    if (!current || this.discardedClosedOwners.has(this.closedOwnerKey(current)) || this.slotOwnerGeneration(current) !== this.slotOwnerGeneration(slot)
      || current.profileId !== profile.profileId || current.loginAttempts !== attempt
      || current.accountRuntimeId !== account.correlationId || this.accounts.get(account.correlationId) !== account
      || (current.accountCorrelationId !== undefined && profile.accountCorrelationId !== undefined
        && current.accountCorrelationId !== profile.accountCorrelationId)) {
      this.diagnose(slot, "COMPLETION_STALE", { result: "STALE" });
      return;
    }
    const ownerGeneration = this.slotOwnerGeneration(slot);
    let eventId: string | undefined;
    const receivedAt = new Date(this.now()).toISOString();
    const record: CompletedLoginRecord = {
      operationId: slot.operationId,
      attemptId: `${slot.operationId}:login:${attempt}`,
      ownerGeneration,
      accountRuntimeId: account.correlationId,
      profile,
      ...completion,
      evidence: normalizeEvidence(completion.evidence) ?? classifyEvidence(completion.login),
      receivedAt
    };
    this.diagnose(slot, "COMPLETION_RECEIVED", { result: record.login, attemptId: record.attemptId,
      reasonCode: record.evidence?.reasonCode });
    const recordSlot = slot.slot;
    const stillOwnsCompletion = () => {
      const owner = this.registry?.slots.find((entry) => entry.slot === recordSlot
        && entry.operationId === record.operationId);
      return Boolean(owner && this.slotOwnerGeneration(owner) === ownerGeneration
        && owner.profileId === profile.profileId && owner.loginAttempts === attempt
        && owner.accountRuntimeId === account.correlationId
        && this.accounts.get(account.correlationId) === account
        && this.completedLogins.get(recordSlot) === record);
    };
    this.pendingLoginSlots.add(slot.slot);
    if (this.controlStore) {
      const base = {
        owner: { generation: ownerGeneration, operationId: slot.operationId },
        attemptId: record.attemptId,
        slot: slot.slot,
        profileId: profile.profileId,
        ...(profile.accountCorrelationId || slot.accountCorrelationId
          ? { accountCorrelationId: profile.accountCorrelationId ?? slot.accountCorrelationId } : {}),
        evidence: normalizeEvidence(completion.evidence) ?? classifyEvidence(completion.login), outcome: completion.login
      } satisfies Omit<AutoCreateDurableCompletion,
        "eventId" | "status" | "attempts" | "receivedAt" | "updatedAt">;
      eventId = autoCreateCompletionEventId(base);
      Object.assign(record, { eventId, durabilityPending: true });
      this.completedLogins.set(slot.slot, record);
      try {
        const accepted = await this.controlStore.acceptCompletion({ ...base, eventId, status: "pending", attempts: 0,
          receivedAt, updatedAt: receivedAt });
        if (!stillOwnsCompletion()) {
          if (this.completedLogins.get(recordSlot) === record) this.completedLogins.delete(recordSlot);
          return;
        }
        if (accepted.status === "isolated") {
          await this.withStateWriter(async () => {
            if (!stillOwnsCompletion()) return;
            const owner = this.currentOwnedSlot(slot);
            if (owner) await this.transitionUnlocked(owner, "STALE_ISOLATED", { lastError: "Completion identity conflict." });
          });
          if (this.completedLogins.get(recordSlot) === record) this.completedLogins.delete(recordSlot);
          return;
        }
        record.durabilityPending = false;
      } catch {
        if (!stillOwnsCompletion()) {
          if (this.completedLogins.get(recordSlot) === record) this.completedLogins.delete(recordSlot);
          return;
        }
        record.nextAttemptAt = new Date(this.now() + 1_000).toISOString();
        if (this.registry?.mode === "running") this.setTimer(1_000);
        return;
      }
    }
    this.completedLogins.set(slot.slot, { ...record, ...(eventId ? { eventId } : {}) });
    if (this.registry?.mode === "running") this.setTimer(0);
  }

  private hydrationReadPending = false;

  private async hydrateDurableCompletions(): Promise<void> {
    if (!this.controlStore || !this.registry) return;
    const { signal } = this.controller;
    const registry = this.registry;
    const generation = registry.generation;
    signal.throwIfAborted();
    // The store cannot cancel a physical read. Drop late snapshots and keep
    // subsequent ticks fail-closed until a fresh read can actually start.
    if (this.hydrationReadPending) throw new Error("Completion storage read still pending.");
    const deadline = this.now() + this.stopDrainTimeoutMs;
    const timeout = new Error("Completion storage read timed out.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(timeout), this.stopDrainTimeoutMs);
    });
    let events: AutoCreateDurableCompletion[];
    try {
      this.hydrationReadPending = true;
      const read = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return this.controlStore!.pendingCompletions();
      }).finally(() => { this.hydrationReadPending = false; });
      events = await Promise.race([read, interrupted]);
      signal.throwIfAborted();
      if (this.now() >= deadline) throw timeout;
      if (this.controller.signal !== signal || this.registry?.generation !== generation) {
        throw new Error("Completion storage read superseded.");
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    for (const event of events) {
      const slot = this.registry.slots.find((entry) => entry.slot === event.slot
        && entry.operationId === event.owner.operationId && this.slotOwnerGeneration(entry) === event.owner.generation
        && entry.profileId === event.profileId);
      if (!slot && this.registry.closedNoiReviews?.some(row => row.operationId === event.owner.operationId
        && row.ownerGeneration === event.owner.generation && row.profileId === event.profileId
        && row.slot === event.slot && row.accountCorrelationId === event.accountCorrelationId
        && event.attemptId === row.operationId + ":login:" + row.loginAttempts)) {
        await this.controlStore.markCompletion(event.eventId, "isolated", { reasonCode: "completion_owner_stale" });
        continue;
      }
      if (!slot && this.registry.detachedNoiOwners?.some((entry) => entry.operationId === event.owner.operationId
        && entry.ownerGeneration === event.owner.generation && entry.profileId === event.profileId)) {
        // Retain the durable event for explicit reconciliation; it must never
        // be applied to a new owner merely because the slot number matches.
        this.lastError = "A previous Nối workflow has a pending completion for reconciliation.";
        continue;
      }
      if (!slot?.accountRuntimeId || this.completedLogins.has(slot.slot)) continue;
      const account = this.accounts.get(slot.accountRuntimeId);
      if (!account || !slot.accountCorrelationId || event.accountCorrelationId !== slot.accountCorrelationId) {
        await this.controlStore.markCompletion(event.eventId, "isolated", { reasonCode: "completion_owner_missing" });
        continue;
      }
      this.pendingLoginSlots.add(slot.slot);
      this.completedLogins.set(slot.slot, {
        operationId: slot.operationId,
        attemptId: event.attemptId,
        ownerGeneration: event.owner.generation,
        accountRuntimeId: slot.accountRuntimeId,
        profile: this.runtimeProfiles.get(slot.slot) ?? {
          name: slot.profileName!, profileId: slot.profileId!, proxyEndpoint: slot.proxyMasked ?? "",
          accountCorrelationId: slot.accountCorrelationId,
          accountJobId: slot.operationId
        },
        login: event.outcome, evidence: normalizeEvidence(event.evidence),
        eventId: event.eventId,
        ...(event.nextAttemptAt ? { nextAttemptAt: event.nextAttemptAt } : {})
      });
    }
  }

  private async finishDurableCompletion(completion: CompletedLoginRecord, receiptId?: string): Promise<void> {
    if (completion.eventId) {
      const effectId = autoCreateEffectId({ generation: completion.ownerGeneration,
        operationId: completion.operationId }, "FINALIZE_ASSIGNMENT");
      await this.controlStore?.markCompletion(completion.eventId, "committed", {
        receiptId: receiptId ?? autoCreateEffectId({ generation: completion.ownerGeneration,
          operationId: completion.operationId }, `RECEIPT:${effectId}`)
      });
    }
  }

  private completionCommitFields(completion: CompletedLoginRecord, receiptId?: string): Partial<AutoCreatePersistedSlot> {
    if (!completion.eventId) return { evidence: completion.evidence };
    return {
      evidence: completion.evidence,
      lastCompletionEventId: completion.eventId,
      completionReceiptId: receiptId ?? autoCreateEffectId({ generation: completion.ownerGeneration,
        operationId: completion.operationId }, `COMPLETION:${completion.eventId}`)
    };
  }

  private async retryDurableCompletion(completion: CompletedLoginRecord): Promise<string | null | undefined> {
    if (!completion.eventId) return undefined;
    const current = (await this.controlStore?.pendingCompletions())?.find((event) => event.eventId === completion.eventId);
    const attempts = current?.attempts ?? 0;
    const delay = Math.min(60_000, 1_000 * (2 ** Math.min(attempts, 6)));
    const nextAttemptAt = attempts < 7 ? new Date(this.now() + delay).toISOString() : undefined;
    await this.controlStore?.markCompletion(completion.eventId, attempts >= 7 ? "isolated" : "retryable", {
      reasonCode: attempts >= 7 ? "completion_retry_exhausted" : "completion_apply_failed",
      ...(nextAttemptAt ? { nextAttemptAt } : {})
    });
    return attempts >= 7 ? null : nextAttemptAt;
  }

  async recordWorkflowEvent(event: AutoCreateWorkflowEvent, expectedOwnerRevision?: number,
    finalizationOwner?: AutoCreatePersistedSlot): Promise<boolean> {
    await this.ensureRegistry();
    return this.withStateWriter(async () => {
      const registry = this.registry;
      const active = registry?.slots.find((entry) => entry.operationId === event.operationId
        && entry.profileId === event.profileId && this.slotOwnerGeneration(entry) === event.generation);
      const detached = !active ? registry?.detachedNoiOwners?.find((entry) => entry.operationId === event.operationId
        && entry.profileId === event.profileId && entry.ownerGeneration === event.generation) : undefined;
      const slot = active ?? detached;
      if (finalizationOwner && (!slot || !this.matchesFinalizationOwner(slot, finalizationOwner)
        || !this.retainsFinalizationOwner(finalizationOwner))) return false;
      if (!registry || !slot || this.discardedClosedOwners.has(this.closedOwnerKey(slot)) || !event.workflowLeaseId || event.revision < 1) return false;
      if (detached && (expectedOwnerRevision !== undefined
        || !["TERMINAL_SUCCESS", "TERMINAL_FAILURE"].includes(event.kind) || !event.receiptId
        || slot.workflowLeaseId !== event.workflowLeaseId)) return false;
      if (expectedOwnerRevision !== undefined && (registry.mode !== "running" || this.controller.signal.aborted
        || this.stopRequested || (slot.ownerRevision ?? 0) !== expectedOwnerRevision || slot.workflowLeaseState !== "active"
        || this.activeSlotTasks.has(slot.slot))) return false;
      if (event.kind === "WORKFLOW_STARTED"
        && ["PROXY_SELECTED", "STOPPING_FOR_PROXY", "PROXY_REPLACING", "RESTARTING"].includes(slot.state)) return false;
      if (slot.workflowLeaseState && slot.workflowLeaseState !== "active"
        && (event.kind === "WORKFLOW_STARTED" || event.kind === "HEARTBEAT")) return false;
      if (slot.workflowLeaseState === "owner_lost") return false;
      if (slot.workflowLeaseId && slot.workflowLeaseId !== event.workflowLeaseId
        && slot.workflowLeaseState === "active") return false;
      if ((slot.workflowLeaseRevision ?? 0) > event.revision) return false;
      const at = event.at ?? new Date(this.now()).toISOString();
      const state: AutoCreateWorkflowLeaseState = event.kind === "WORKFLOW_STARTED" || event.kind === "HEARTBEAT"
        ? "active" : event.kind === "TERMINAL_SUCCESS" ? "terminal_success"
          : event.kind === "TERMINAL_FAILURE" ? "terminal_failure" : "owner_lost";
      const lease: AutoCreateWorkflowLease = {
        leaseId: event.workflowLeaseId,
        owner: { generation: event.generation, operationId: event.operationId },
        profileId: event.profileId,
        revision: event.revision,
        state,
        startedAt: slot.workflowLeaseUpdatedAt ?? at,
        updatedAt: at,
        lastHeartbeatAt: at,
        ...(event.receiptId ? { terminalReceiptId: event.receiptId } : {})
      };
      const ownerBeforeStore = JSON.stringify(slot);
      const recorded = await this.controlStore?.recordWorkflowLease(lease) ?? lease;
      if (recorded.leaseId !== lease.leaseId || recorded.revision !== lease.revision
        || recorded.state !== lease.state || recorded.owner.generation !== lease.owner.generation
        || recorded.owner.operationId !== lease.owner.operationId || recorded.profileId !== lease.profileId
        || (lease.terminalReceiptId !== undefined && recorded.terminalReceiptId !== lease.terminalReceiptId)) return false;
      if (this.registry !== registry || JSON.stringify(slot) !== ownerBeforeStore
        || (active ? this.currentOwnedSlot(slot) !== slot : !registry.detachedNoiOwners?.includes(slot))
        || (finalizationOwner && !this.retainsFinalizationOwner(finalizationOwner))) return false;
      const targetState = state === "active" ? "WORKFLOW_ACTIVE"
        : state === "terminal_success" ? "TERMINAL_SUCCESS"
          : state === "terminal_failure" ? "TERMINAL_FAILURE" : "CLOSE_OBSERVED";
      try {
        if (detached) {
          Object.assign(detached, { state: targetState, workflowLeaseState: state,
            workflowLeaseRevision: event.revision, workflowLeaseUpdatedAt: at,
            ownerRevision: (detached.ownerRevision ?? 0) + 1, updatedAt: at });
          await this.persistUnlocked(`${event.operationId}-detached-terminal`);
          return true;
        }
        await this.transitionUnlocked(slot, targetState, {
          workflowLeaseId: event.workflowLeaseId,
          ...((slot.reviewReason === "login_unconfirmed" || slot.reviewReason === "success_owner_unconfirmed") && state === "active" ? { reviewReason: undefined } : {}),
          workflowLeaseState: state,
          workflowLeaseRevision: event.revision,
          workflowLeaseUpdatedAt: at,
          ownerGeneration: event.generation,
          ...(state === "owner_lost" ? { closeReason: "external_unknown", closeInitiator: "process_inventory" } : {})
        });
      } catch (error) {
        // The lease is already durable. Force the next read to reconcile it
        // before any admission or mutation can proceed.
        this.registry = undefined;
        throw error;
      }
      return true;
    });
  }

  private async resolveWorkflowOwner(profileId: string, profileName?: string,
    expectedOwner?: AutoCreatePersistedSlot): Promise<AutoCreatePersistedSlot | null> {
    const registry = await this.ensureRegistry();
    if (registry.mode !== "running" || this.stopRequested || this.controller.signal.aborted) return null;
    const sameAttempt = (row: AutoCreatePersistedSlot) => !expectedOwner || (
      row.slot === expectedOwner.slot && row.operationId === expectedOwner.operationId
      && row.ownerGeneration === expectedOwner.ownerGeneration && row.loginAttempts === expectedOwner.loginAttempts
      && row.accountRuntimeId === expectedOwner.accountRuntimeId
      && (expectedOwner.accountCorrelationId === undefined || row.accountCorrelationId === expectedOwner.accountCorrelationId));
    const bound = registry.slots.find((entry) => entry.profileId === profileId && autoCreateStateOccupiesSlot(entry.state));
    if (bound) return sameAttempt(bound) ? bound : null;
    if (!profileName || !AUTO_CREATE_PROFILE_ID.test(profileId) || registry.mode !== "running"
      || this.controller.signal.aborted || !this.dependencies.recoverCreatedProfile) return null;

    // A helper can reach the authenticated offer surface just after GoLogin
    // confirms Create but before the normal completion gate persists the ID.
    // Recover only one exact named owner; unnamed or duplicate candidates stay
    // isolated because they cannot prove which account owns this browser.
    const candidates = registry.slots.filter((entry) => sameAttempt(entry) && autoCreateStateOccupiesSlot(entry.state)
      && ["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN", "STARTING"].includes(entry.state)
      && entry.profileName === profileName && (entry.profileId === undefined || entry.profileId === profileId));
    if (candidates.length !== 1) return null;
    const candidate = { ...candidates[0]! };
    const generation = this.slotOwnerGeneration(candidate);
    const proof = await this.dependencies.recoverCreatedProfile(candidate, this.controller.signal).catch(() => undefined);
    if (proof?.status !== "confirmed" || proof.name !== profileName || proof.profileId !== profileId) return null;

    return this.withStateWriter(async () => {
      const currentRegistry = this.registry;
      if (!currentRegistry || currentRegistry.mode !== "running" || currentRegistry.generation !== generation
        || this.stopRequested || this.controller.signal.aborted) return null;
      const current = currentRegistry.slots.find((entry) => entry.slot === candidate.slot
        && entry.operationId === candidate.operationId && this.slotOwnerGeneration(entry) === generation);
      if (!current || !sameAttempt(current) || current.accountRuntimeId !== candidate.accountRuntimeId
        || current.accountCorrelationId !== candidate.accountCorrelationId || current.loginAttempts !== candidate.loginAttempts
        || !autoCreateStateOccupiesSlot(current.state)
        || !["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN", "STARTING"].includes(current.state)
        || current.profileName !== profileName || (current.profileId !== undefined && current.profileId !== profileId)
        || currentRegistry.slots.some((entry) => entry !== current && entry.profileId === profileId)) return null;
      await this.transitionUnlocked(current, "STARTING", {
        profileName, profileId, lastError: undefined,
        ...(proof.browserProcessIdentity ? { browserProcessIdentity: proof.browserProcessIdentity } : {}),
        ...(proof.localProfileDirectory ? { localProfileDirectory: proof.localProfileDirectory } : {})
      });
      return this.registry?.slots.find((entry) => entry.slot === candidate.slot
        && entry.operationId === candidate.operationId) ?? null;
    });
  }

  async markWorkflowStarted(profileId: string, profileName?: string, expectedOwner?: AutoCreatePersistedSlot): Promise<string | null> {
    const slot = await this.resolveWorkflowOwner(profileId, profileName, expectedOwner);
    if (!slot) return null;
    const leaseId = slot.workflowLeaseId ?? randomUUID();
    const accepted = await this.recordWorkflowEvent({ kind: "WORKFLOW_STARTED",
      generation: this.slotOwnerGeneration(slot), operationId: slot.operationId, profileId,
      workflowLeaseId: leaseId, revision: (slot.workflowLeaseRevision ?? 0) + 1 }, undefined, expectedOwner);
    return accepted ? leaseId : null;
  }

  async markWorkflowTerminal(profileId: string, success: boolean, receiptId: string,
    expectedOwner?: AutoCreatePersistedSlot): Promise<{
    operationId: string;
    workflowLeaseId: string;
  } | null> {
    const registry = await this.ensureRegistry();
    const slot = registry.slots.find((entry) => entry.profileId === profileId && autoCreateStateOccupiesSlot(entry.state))
      ?? registry.detachedNoiOwners?.find((entry) => entry.profileId === profileId);
    if (!slot) return null;
    const workflowLeaseId = slot.workflowLeaseId ?? randomUUID();
    const accepted = await this.recordWorkflowEvent({ kind: success ? "TERMINAL_SUCCESS" : "TERMINAL_FAILURE",
      generation: this.slotOwnerGeneration(slot), operationId: slot.operationId, profileId,
      workflowLeaseId, revision: (slot.workflowLeaseRevision ?? 0) + 1, receiptId }, undefined, expectedOwner);
    return accepted ? { operationId: slot.operationId, workflowLeaseId } : null;
  }

  async queueWorkflowCleanup(profileId: string, operationId: string, workflowLeaseId: string,
    expectedOwner?: AutoCreatePersistedSlot): Promise<boolean> {
    await this.ensureRegistry();
    const prepared = await this.withStateWriter(async () => {
      if (expectedOwner && !this.retainsFinalizationOwner(expectedOwner)) return false;
      const registry = this.registry;
      const generation = registry?.generation;
      const mode = registry?.mode;
      const detached = this.registry?.detachedNoiOwners?.find((entry) => entry.profileId === profileId
        && entry.operationId === operationId && entry.workflowLeaseId === workflowLeaseId);
      // The browser for a detached owner was confirmed absent. Record its
      // terminal receipt, but never stop a later owner that reused the slot.
      if (detached && ["terminal_success", "terminal_failure"].includes(detached.workflowLeaseState ?? "")) return true;
      const slot = this.registry?.slots.find((entry) => entry.profileId === profileId
        && entry.operationId === operationId && entry.workflowLeaseId === workflowLeaseId);
      if (!slot || this.discardedClosedOwners.has(this.closedOwnerKey(slot)) || !["terminal_success", "terminal_failure"].includes(slot.workflowLeaseState ?? "")) return false;
      if (expectedOwner && !this.matchesFinalizationOwner(slot, expectedOwner)) return false;
      if (slot.state === "CLEANUP_PENDING") return true;
      const witness = structuredClone(slot);
      const closeIntentId = autoCreateEffectId({ generation: this.slotOwnerGeneration(slot), operationId: slot.operationId }, "STOP_INTENT");
      return { witness, closeIntentId, generation, mode, runId: registry?.runId };
    });
    let queued: boolean;
    if (typeof prepared === "boolean") queued = prepared;
    else {
      const { witness, closeIntentId, generation, mode, runId } = prepared;
      // The durable journal may wait on independent I/O. Keep that wait out
      // of the registry writer, then revalidate the complete owner snapshot.
      if (witness.workflowLeaseState === "terminal_success" && this.dependencies.commitSuccessCleanupIntent) {
        await this.dependencies.commitSuccessCleanupIntent({ ...witness, closeReason: "terminal_success", closeIntentId });
      }
      queued = await this.withStateWriter(async () => {
        const slot = this.currentOwnedSlot(witness);
        if (!slot || this.registry?.runId !== runId || this.registry?.generation !== generation || this.registry?.mode !== mode
          || this.discardedClosedOwners.has(this.closedOwnerKey(slot)) || JSON.stringify(slot) !== JSON.stringify(witness)
          || (expectedOwner && !this.retainsFinalizationOwner(expectedOwner))) return false;
        await this.transitionUnlocked(slot, "CLEANUP_PENDING", {
          closeReason: slot.workflowLeaseState === "terminal_success" ? "terminal_success" : "terminal_failure",
          closeInitiator: "workflow_terminal",
          cleanupIntentAt: new Date(this.now()).toISOString(),
          closeIntentId
        });
        return true;
      });
    }
    if (queued && this.registry?.mode === "running" && !this.controller.signal.aborted && !this.stopRequested) {
      this.setTimer(0);
    }
    return queued;
  }

  workflowTerminalMutationAllowed(profileId: string, operationId: string, workflowLeaseId: string): boolean {
    const slot = this.registry?.slots.find((entry) => entry.profileId === profileId && entry.operationId === operationId);
    return Boolean(slot && !this.discardedClosedOwners.has(this.closedOwnerKey(slot)) && slot.workflowLeaseId === workflowLeaseId
      && (slot.workflowLeaseState === "terminal_success" || slot.workflowLeaseState === "terminal_failure"));
  }

  /** Trial terminal receiver. Only an independent authenticated verifier may
   * attest the caller's durable five-rotation receipt; page data alone is not
   * authoritative. The receipt and close intent are committed together. */
  async acceptNoiOfferTerminal(event: NoiOfferTerminalEvent): Promise<boolean> {
    const verify = this.dependencies.experimentalVerifyNoiOfferTerminal;
    if (!verify || !event || event.reason !== "offer_exhausted" || !event.owner ||
        !/^[a-f0-9]{24}$/.test(event.owner.profileId) || !event.owner.operationId ||
        !Number.isSafeInteger(event.owner.generation) || event.owner.generation < 0 ||
        typeof event.attemptId !== "string" || !event.attemptId || event.attemptId.length > 128 ||
        typeof event.documentId !== "string" || !event.documentId || event.documentId.length > 128 ||
        typeof event.requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(event.requestId) ||
        typeof event.revision !== "string" || !event.revision || event.revision.length > 128 ||
        typeof event.observationId !== "string" || !event.observationId || event.observationId.length > 128 ||
        event.terminalId !== `offer-exhausted:${event.owner.operationId}`) return false;
    const registry = await this.ensureRegistry();
    const row = registry.slots.find(s => s.networkMode === "noi" && s.operationId === event.owner.operationId);
    if (!row || row.profileId !== event.owner.profileId || row.ownerGeneration !== event.owner.generation ||
        row.noiStage !== "LOGIN_DISPATCHED") return false;
    const copy = structuredClone(row);
    const signal = this.controller.signal;
    if (signal.aborted || !await verify(event, copy, signal).catch(() => false) || signal.aborted) return false;
    let accepted = false;
    await this.withStateWriter(async () => {
      const current = this.currentOwnedSlot(copy);
      if (signal.aborted || this.controller.signal !== signal || this.stopRequested ||
          this.registry?.mode !== "running" || !current || current.networkMode !== "noi" ||
          current.profileId !== copy.profileId || current.ownerGeneration !== copy.ownerGeneration ||
          current.noiStage !== "LOGIN_DISPATCHED" || current.workflowLeaseState === "active") return;
      if (current.noiOfferTerminalId === event.terminalId && current.state === "CLEANUP_PENDING") {
        const receipt = this.registry?.noiOfferReceipts?.find(r => r.terminalId === event.terminalId);
        accepted = Boolean(receipt && receipt.requestId === event.requestId && receipt.revision === event.revision &&
          receipt.observationId === event.observationId && receipt.attemptId === event.attemptId && receipt.documentId === event.documentId);
        return;
      }
      if (current.ownerRevision !== copy.ownerRevision || current.noiOfferTerminalId ||
          !["LOGIN_PENDING", "LOGIN_UNCONFIRMED"].includes(current.state)) return;
      const registry = this.registry!;
      if (registry.noiOfferReceipts?.some(r => r.terminalId === event.terminalId)) return;
      const before = structuredClone(registry);
      registry.noiOfferReceipts ??= [];
      registry.noiOfferReceipts.push({ terminalId: event.terminalId, operationId: event.owner.operationId,
        profileId: event.owner.profileId, generation: event.owner.generation, requestId: event.requestId,
        revision: event.revision, observationId: event.observationId, attemptId: event.attemptId, documentId: event.documentId });
      try {
        await this.transitionUnlocked(current, "CLEANUP_PENDING", {
          noiOfferTerminalId: event.terminalId, accountState: "discarded_exhausted", reviewReason: undefined,
          closeReason: "terminal_exhausted", closeInitiator: "noi_offer_terminal",
          closeIntentId: autoCreateEffectId({ generation: event.owner.generation,
            operationId: event.owner.operationId }, "STOP")
        });
      } catch (error) {
        this.registry = before;
        throw error;
      }
      const account = current.accountRuntimeId ? this.accounts.get(current.accountRuntimeId) : undefined;
      if (account) account.state = "discarded_exhausted";
      accepted = true;
    });
    if (accepted && this.registry?.mode === "running") this.setTimer(0);
    return accepted;
  }

  /** Trial read-only reconciliation: never reissues a request or starts login. */
  async reconcileNoiOwner(operationId: string): Promise<"UNAVAILABLE" | "STALE" | "UNKNOWN" | "PENDING" | "APPLIED_CURRENT" | "TERMINAL"> {
    const observe = this.dependencies.experimentalNoiReconcile;
    if (!observe) return "UNAVAILABLE";
    const registry = await this.ensureRegistry();
    const row = registry.slots.find(slot => slot.networkMode === "noi" && slot.operationId === operationId);
    if (!row || !row.profileId || !row.noiRequestId || row.ownerGeneration === undefined) return "UNAVAILABLE";
    const copy = structuredClone(row);
    let result: Awaited<ReturnType<NonNullable<AutoCreateSupervisorDependencies["experimentalNoiReconcile"]>>>;
    try {
      result = await observe(copy, this.controller.signal);
    } catch {
      // A failed read says nothing about whether the prior operation ran.
      return "UNKNOWN";
    }
    if (!result || typeof result !== "object" || this.controller.signal.aborted) return "UNKNOWN";
    const latest = this.currentOwnedSlot(copy);
    if (!latest || latest.ownerRevision !== copy.ownerRevision || latest.networkMode !== "noi" ||
        latest.profileId !== copy.profileId || latest.ownerGeneration !== copy.ownerGeneration ||
        latest.noiRequestId !== copy.noiRequestId || result.operationId !== copy.operationId ||
        result.generation !== copy.ownerGeneration || result.profileId !== copy.profileId || result.requestId !== copy.noiRequestId) return "STALE";
    if (result.terminal) {
      const terminal = result.terminal;
      if (typeof terminal.receiptId !== "string" || !terminal.receiptId || typeof terminal.success !== "boolean" ||
          terminal.leaseId !== latest.workflowLeaseId || latest.workflowLeaseState !== "active" ||
          !Number.isSafeInteger(terminal.revision) || terminal.revision <= (latest.workflowLeaseRevision ?? 0)) return "STALE";
      const accepted = await this.recordWorkflowEvent({ kind: terminal.success ? "TERMINAL_SUCCESS" : "TERMINAL_FAILURE",
        operationId, generation: copy.ownerGeneration, profileId: copy.profileId, workflowLeaseId: terminal.leaseId,
        revision: terminal.revision, receiptId: terminal.receiptId });
      if (!accepted) return "STALE";
      return await this.queueWorkflowCleanup(copy.profileId, operationId, terminal.leaseId) ? "TERMINAL" : "STALE";
    }
    if (result.status === "PENDING") return "PENDING";
    if (result.status !== "APPLIED_CURRENT") return "UNKNOWN";
    // Receipt is evidence only. Leave the saved intent intact until an actual
    // connectivity observer and recovery policy are wired into the supervisor.
    return "APPLIED_CURRENT";
  }

  private pendingStarts = 0;
  private stopRevision = 0;

  async start(request: AutoCreateStartRequest): Promise<AutoCreateSnapshot> {
    this.pendingStarts++;
    try { return await this.startRun(request); }
    finally { this.pendingStarts--; }
  }

  private async startRun(request: AutoCreateStartRequest): Promise<AutoCreateSnapshot> {
    // An unknown source currently normalizes to CliProxy. Refuse the reserved
    // Nối value before touching accounts, registry, or the existing pool until
    // the profile-bound adapter and its recovery protocol are implemented.
    assertAutoCreateTransport(request.settings?.proxySource, this.dependencies.noiTransportAvailable);
    const requestedNoi = (request.settings as { proxySource?: unknown } | undefined)?.proxySource === "noi";
    if (requestedNoi && !this.dependencies.experimentalNoiAdapter) {
      throw new Error("Nối mode is not available: profile-bound proxy adapter is not configured. [AC_START_NOI_UNAVAILABLE]");
    }
    if (this.stopRequested) {
      throw new Error("Auto Create Stop is not yet durably confirmed. [AC_START_STOP_UNCONFIRMED]");
    }
    const admissionRevision = this.stopRevision;
    if (this.safetyV2) await this.dependencies.prepareSafetyV2?.().catch(() => {
      throw new Error("Unable to prepare Auto Create safety migration. [AC_START_SAFETY_MIGRATION]");
    });
    if (this.stopRevision !== admissionRevision) throw new Error("Start stopped. [AC_START_STOPPED]");
    const parsed = (() => {
      try { return parseChatGptAccountLines(request.accountsText, { allowAccountReuse: false }); }
      catch { throw new Error("Auto Create could not parse the input. [AC_START_INPUT]"); }
    })();
    if (!parsed.length) throw new Error("Auto Create requires at least one account. [AC_START_INPUT]");
    if (this.currentTick) throw new Error("Auto Create is finishing an existing operation; try Start again after it settles. [AC_START_BUSY]");
    if (this.stoppedCompletions.size) throw new Error("A stopped completion needs reconciliation. [AC_START_OWNER_RECONCILE]");
    // Establish cancellation before a potentially stalled registry read. Stop
    // can abort this admission without waiting for the read to settle.
    const startController = new AbortController();
    this.controller = startController;
    let registry = await this.ensureRegistry().catch(() => {
      throw new Error("Unable to load the Auto Create state. [AC_START_STATE_READ]");
    });
    if (registry.assignmentResetPending) {
      throw new Error("Stop must finish resetting this batch's account links. Retry Stop. [AC_START_STOP_UNCONFIRMED]");
    }
    if (this.controller !== startController || startController.signal.aborted || this.stopRequested) {
      throw new Error("Auto Create Start was superseded or stopped. [AC_START_STOPPED]");
    }
    if (this.dependencies.discardClosedProfiles) {
      await this.withStateWriter(async () => { this.registry = await this.discardLoadedClosedOwners(this.registry!, startController.signal); });
      this.scheduleDiscardClosedProfiles(startController.signal);
      await Promise.all(this.activeReconcileTasks.values());
      registry = this.registry!;
    }
    // Only an ordinary reservation with pre-Create metadata can be archived.
    // Fail closed on new fields, conflicting history, and durable work.
    const reservationFields = new Set(["slot", "operationId", "ownerGeneration", "ownerRevision", "state",
      "accountRuntimeId", "accountMasked", "accountReviewDigest", "accountState", "networkMode",
      "proxyMasked", "proxyProvider", "proxyLatencyMs", "loginAttempts", "proxyFailureCount",
      "createdAt", "updatedAt", "phaseEnteredAt", "deadlineAt"]);
    const reservations = new Map<number, string>();
    const hasUnreconciledOtherOwners = () => Boolean(registry.detachedNoiOwners?.length
      || registry.detachedNoiLoginOwners?.length || registry.slots.some((slot) => slot.networkMode !== "noi"
        && (autoCreateStateOccupiesSlot(slot.state) || slot.profileId || slot.profileName)
        && reservations.get(slot.slot) !== JSON.stringify(slot)));
    // A missing identity is not evidence that Create was never submitted.
    // Retain the owner for reconciliation instead of archiving it on Start.
    if (this.dependencies.freshStartOnStart && registry.slots.some((slot) =>
      slot.networkMode === "noi" && (!slot.profileName || !slot.profileId))) {
      throw new Error("Nối Create outcome requires reconciliation. [AC_START_NOI_RECONCILE]");
    }
    // A persisted Nối owner with a confirmed profile identity must never enter
    // the legacy pool/recovery paths. An unnamed CREATE_MAY_HAVE_RUN was
    // already rejected above because the effect may have occurred.
    const reconciledNoiOwners = new Map<number, string>();
    const noiOwners = registry.slots.filter((slot) => slot.networkMode === "noi"
      && (!this.dependencies.freshStartOnStart || slot.profileId || slot.profileName));
    const recoveryWorkIsActive = () => Boolean(this.currentTick || this.stopInFlight || this.stopIncomplete
      || this.activeSlotTasks.size || this.activeReconcileTasks.size || this.pendingLoginTasks.size
      || this.pendingLoginSlots.size || this.pendingNoiProxies.size || this.completedLogins.size || this.lateCreations.size);
    const hasNoiReceipt = (slot: AutoCreatePersistedSlot) => Boolean(registry.noiOfferReceipts?.some(
      (receipt) => receipt.operationId === slot.operationId));
    // The in-memory guards below do not cover work that survived a worker
    // restart. Read the durable control store before probing and immediately
    // before archive admission. A read failure is treated as active work so a
    // transient storage error can never turn into a replayable fresh run.
    const hasDurableNoiWork = async (slot: AutoCreatePersistedSlot, allowDetachedWorkflow = false): Promise<boolean> => {
      if (!this.controlStore) return false;
      try {
        const lease = await this.controlStore.readWorkflowLease(slot.operationId);
        if (allowDetachedWorkflow) {
          if (!lease || lease.state !== "active" || lease.owner.generation !== slot.ownerGeneration
            || lease.owner.operationId !== slot.operationId || lease.profileId !== slot.profileId
            || lease.leaseId !== slot.workflowLeaseId || lease.revision !== slot.workflowLeaseRevision) return true;
        } else if (lease && lease.state !== "owner_lost") return true;
        const pending = await this.controlStore.pendingCompletions();
        return pending.some((event) => event.owner.operationId === slot.operationId
          && event.owner.generation === slot.ownerGeneration);
      } catch {
        return true;
      }
    };
    const verifyReservations = async () => {
      if (!reservations.size) return;
      const blocked = () => new Error("Prior reservation requires reconciliation. [AC_START_OWNER_RECONCILE]");
      if (this.controlStore) {
        try {
          for (const row of registry.slots) {
            if (reservations.has(row.slot) && await this.controlStore.readWorkflowLease(row.operationId)) throw blocked();
          }
          const pending = await this.controlStore.pendingCompletions();
          if (pending.some(event => registry.slots.some(row => row.operationId === event.owner.operationId))) throw blocked();
        } catch { throw blocked(); }
      }
      if (this.controller !== startController || startController.signal.aborted || this.registry !== registry
        || registry.mode !== "stopped" || recoveryWorkIsActive() || this.runtimeProfiles.size || this.admissionHold
        || [...reservations].some(([id, witness]) => {
          const row = registry.slots.find(candidate => candidate.slot === id);
          return !row || JSON.stringify(row) !== witness || hasNoiReceipt(row)
            || registry.reviewRecords?.some(record => record.operationId === row.operationId)
            || registry.closedNoiReviews?.some(record => record.operationId === row.operationId)
            || registry.slots.some(other => other !== row && other.operationId === row.operationId);
        })) throw blocked();
    };
    if (this.dependencies.freshStartOnStart) {
      for (const row of registry.slots) {
        if (AUTO_CREATE_PRE_EFFECT_STATES.has(row.state) && (!row.networkMode || row.networkMode === "gologin")
          && row.ownerGeneration === registry.generation && row.accountState === "reserved"
          && row.proxyFailureCount === 0 && (row.loginAttempts === 0 || (row.state === "PROXY_SELECTED" && row.loginAttempts === 1))
          && Object.keys(row).every(key => reservationFields.has(key))) {
          reservations.set(row.slot, JSON.stringify(row));
        }
      }
      if (hasUnreconciledOtherOwners()) {
        throw new Error("Prior profile ownership requires reconciliation. [AC_START_OWNER_RECONCILE]");
      }
      if (reservations.size) await verifyReservations();
    }
    const writerBeforeNoiProbe = this.stateWriter;
    const detachedWorkflowIds = new Set<number>();
    for (const slot of noiOwners) {
      const witness = structuredClone(slot);
      const loadedPriorOwner = witness.ownerGeneration === registry.generation
        && this.loadedNoiOwners.get(witness.operationId) === JSON.stringify(witness);
      const stoppedIsolatedBootstrap = loadedPriorOwner && witness.state === "STALE_ISOLATED"
        && this.isUnconfirmedNoiBootstrap(witness) && witness.accountState === "reserved"
        && (witness.reviewReason === "retry_unconfirmed" || witness.reviewReason === "start_unconfirmed")
        && !witness.noiCloseDispatch && !witness.closeIntentId;
      const stoppedUnconfirmedProxyCleanup = loadedPriorOwner && witness.state === "CLEANUP_PENDING"
        && witness.noiStage === "PROXY_MAY_HAVE_RUN" && witness.accountState === "discarded_exhausted"
        && witness.closeReason === "noi_proxy_not_confirmed" && witness.closeInitiator === "noi_pipeline"
        && witness.closeIntentId === autoCreateEffectId({ generation: witness.ownerGeneration!,
          operationId: witness.operationId }, "NOI_PROXY_UNCONFIRMED_STOP")
        && (!witness.noiCloseDispatch || witness.noiCloseDispatch === "may_have_run");
      const untouchedBootstrap = witness.state === "STARTING"
        && !witness.noiCloseDispatch && !witness.closeIntentId;
      // A failed pre-proxy startup may already have issued its one Stop. Once
      // the old generation has been stopped and the exact process is absent,
      // archive its close intent as evidence; never reissue Stop here.
      const stoppedCleanup = witness.state === "CLEANUP_PENDING"
        && witness.noiCloseDispatch === "may_have_run" && Boolean(witness.closeIntentId)
        && witness.closeReason === "noi_proxy_request_failed"
        && witness.ownerGeneration !== undefined && witness.ownerGeneration < registry.generation;
      // The old run was stopped after an initial proxy request but before login.
      // When its exact browser is absent and no durable work remains, archive
      // the unresolved request with the old owner. Never replay that request.
      const stoppedInitialProxy = witness.noiStage === "PROXY_MAY_HAVE_RUN"
        && typeof witness.noiRequestId === "string"
        && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(witness.noiRequestId)
        && witness.ownerGeneration !== undefined && (witness.ownerGeneration < registry.generation || stoppedUnconfirmedProxyCleanup)
        && ((witness.state === "STARTING" && !witness.noiCloseDispatch && !witness.closeIntentId)
          || stoppedCleanup || stoppedUnconfirmedProxyCleanup);
      // A completed login whose browser is physically absent can be detached
      // from the new run without declaring the old workflow's outcome. Its
      // durable lease and exact owner are retained for late terminal receipts.
      const closedWorkflow = ["WORKFLOW_ACTIVE", "CLOSE_OBSERVED"].includes(witness.state) && witness.workflowLeaseState === "active"
        && Boolean(witness.workflowLeaseId) && Number.isSafeInteger(witness.workflowLeaseRevision)
        && witness.accountState === "consumed_success" && Boolean(witness.completionReceiptId)
        && Boolean(witness.lastCompletionEventId) && witness.ownerGeneration !== undefined
        && witness.ownerGeneration < registry.generation && Boolean(this.controlStore);
      // A login result that stayed unconfirmed after its browser exited has no
      // live workflow lease. On an explicit fresh Start, archive that exact
      // owner; its committed receipt is evidence only and is never replayed.
      const stoppedUnconfirmedLogin = witness.state === "LOGIN_UNCONFIRMED"
        && witness.noiStage === "LOGIN_DISPATCHED" && Boolean(witness.completionReceiptId && witness.lastCompletionEventId)
        && witness.accountState !== "consumed_success"
        && !witness.workflowLeaseId && !witness.workflowLeaseState
        && witness.ownerGeneration !== undefined && witness.ownerGeneration < registry.generation;
      // Unknown Create, workflow or active work must retain its owner. A
      // process-absence observation is not permission to replay those effects.
      if (!this.dependencies.freshStartOnStart || registry.mode !== "stopped"
        || !this.dependencies.inspectPhysicalProfile || !witness.profileName
        || !/^[a-f\d]{24}$/i.test(witness.profileId ?? "")
        || !(closedWorkflow || stoppedUnconfirmedLogin || stoppedInitialProxy || stoppedIsolatedBootstrap
          || (witness.noiStage === "BOOTSTRAP_PENDING" && (untouchedBootstrap || stoppedCleanup)))
        || (!(closedWorkflow || stoppedUnconfirmedLogin)
          && ((!stoppedInitialProxy && witness.noiRequestId) || witness.workflowLeaseId
            || witness.workflowLeaseState || witness.completionReceiptId || witness.lastCompletionEventId))
        || witness.cleanupStopDispatch || witness.cleanupCacheDispatch
        || ((closedWorkflow || stoppedUnconfirmedLogin) && (witness.noiCloseDispatch || witness.closeIntentId
          || witness.noiStage !== "LOGIN_DISPATCHED"))
        || witness.deadlineStopDispatch || witness.noiOfferTerminalId || witness.closeReceiptId || witness.cleanupIntentAt || hasNoiReceipt(witness)
        || registry.slots.some((other) => other !== slot && (other.profileId === witness.profileId
          || other.operationId === witness.operationId || other.profileName === witness.profileName))
        || recoveryWorkIsActive() || await hasDurableNoiWork(witness, closedWorkflow)) break;
      const expiresAt = await this.observeNoiRelease(witness, startController.signal);
      if (expiresAt === undefined || this.controller !== startController || startController.signal.aborted
        || this.stopRequested || this.registry !== registry || this.stateWriter !== writerBeforeNoiProbe
        || registry.mode !== "stopped" || recoveryWorkIsActive() || hasNoiReceipt(witness)
        || await hasDurableNoiWork(witness, closedWorkflow)
        || performance.now() > expiresAt || this.controller !== startController || startController.signal.aborted
        || JSON.stringify(registry.slots.find((candidate) => candidate.slot === witness.slot)) !== JSON.stringify(witness)) break;
      reconciledNoiOwners.set(witness.slot, JSON.stringify(witness));
      if (closedWorkflow) detachedWorkflowIds.add(witness.slot);
    }
    if (noiOwners.length !== reconciledNoiOwners.size) {
      throw new Error("Nối owner requires reconciliation before Start. [AC_START_NOI_RECONCILE]");
    }
    this.scrubAccounts();
    this.experimentalNoiMode = requestedNoi;
    this.settings = normalizeAutoCreateSettings(request.settings);
    if (!requestedNoi) this.dependencies.proxyPool.configure({ batchSize: this.settings.proxyBatchSize,
      maxLatencyMs: this.settings.maxLatencyMs, protocol: this.settings.proxyProtocol,
      source: this.settings.proxySource, trustSourceApiUrl: this.settings.trustSourceApiUrl });
    const progress = { reached: 0, total: parsed.length };
    const startSnapshot = structuredClone(registry);
    const reclaimedEndpoints = new Set<string>();
    const signal = startController.signal;
    const generation = registry.generation;
    const ensureCurrentStart = () => {
      signal.throwIfAborted();
      if (this.controller.signal !== signal || this.stopRequested || this.registry !== registry || registry.generation !== generation
        || registry.mode !== "stopped") {
        throw new Error("Auto Create start was superseded. [AC_START_BUSY]");
      }
      if (this.dependencies.freshStartOnStart && hasUnreconciledOtherOwners()) {
        throw new Error("Prior profile ownership requires reconciliation. [AC_START_OWNER_RECONCILE]");
      }
      if (this.dependencies.freshStartOnStart &&
        registry.slots.filter(slot => slot.networkMode === "noi").length !== reconciledNoiOwners.size) {
        throw new Error("Nối owner set changed during reconciliation. [AC_START_NOI_RECONCILE]");
      }
      for (const [slotId, witness] of reconciledNoiOwners) {
        const current = registry.slots.find((slot) => slot.slot === slotId);
        if (recoveryWorkIsActive() || !current || hasNoiReceipt(current) || JSON.stringify(current) !== witness) {
          throw new Error("Nối owner changed during reconciliation. [AC_START_NOI_RECONCILE]");
        }
      }
    };
    const prepareStart = async () => {
    ensureCurrentStart();
    const blocked = new Set<string>();
    const rejectBinding = (code: string) => { blocked.add(code); return undefined; };
    // These states precede the durable named Create intent. After a drained Stop
    // or process restart no external profile can belong to an unnamed entry, so
    // retaining it would only consume capacity forever. Named/identified owners
    // remain fenced for exact reconciliation.
    for (const slot of this.dependencies.freshStartOnStart ? [] : [...registry.slots]) {
      if (!AUTO_CREATE_PRE_EFFECT_STATES.has(slot.state) || slot.profileName || slot.profileId
        || slot.accountCorrelationId || this.activeSlotTasks.has(slot.slot)) continue;
      for (const endpoint of [slot.proxyMasked, slot.previousProxyMasked, slot.pendingProxyMasked]) {
        if (endpoint) reclaimedEndpoints.add(endpoint);
      }
      removeAutoCreateSlot(registry, slot.slot, slot.operationId, new Date(this.now()).toISOString());
    }
    const ownedAssignmentSlot = async (assignment: AccountAssignmentEntry) => {
      if (assignment.result !== "reserved" && assignment.result !== "success") return rejectBinding("ASSIGNMENT_FAILED");
      if (!assignment.correlationId || !assignment.jobId || !assignment.profile) return rejectBinding("BINDING_MISSING");
      // A stale or conflicting binding is not permission to choose the first row.
      const claims = registry.slots.filter((slot) => slot.accountCorrelationId === assignment.correlationId
        || slot.operationId === assignment.jobId || slot.profileName === assignment.profile);
      const [slot] = claims;
      if (!slot) return rejectBinding("NO_SLOT");
      if (claims.length !== 1 || slot.operationId !== assignment.jobId) return rejectBinding("BINDING_CONFLICT");
      if (!slot.accountCorrelationId || !slot.profileName) return rejectBinding("BINDING_MISSING");
      if (slot.accountCorrelationId !== assignment.correlationId || slot.profileName !== assignment.profile
        || (slot.accountRuntimeId && this.accounts.has(slot.accountRuntimeId))) return rejectBinding("BINDING_CONFLICT");
      if (!autoCreateStateOccupiesSlot(slot.state)) return rejectBinding("SLOT_STATE");
      const completed = assignment.result === "success";
      // The old adapter could finish the assignment before the slot received the runtime ID.
      // Only reconcile that exact operation, and never issue Run on an unresolved Create.
      const legacy = completed && slot.state === "CREATE_UNKNOWN"
        && ["reserved", "login_pending", "consumed_success"].includes(slot.accountState ?? "");
      if (completed && !legacy) {
        if (!["RUNNING", "WORKFLOW_ACTIVE", "TERMINAL_SUCCESS", "TERMINAL_FAILURE",
          "CLOSE_OBSERVED", "PROFILE_CLOSED_GRACE"].includes(slot.state)
          || slot.accountState !== "consumed_success") return rejectBinding("SLOT_STATE");
        if (!slot.profileId) return rejectBinding("SLOT_ID_MISSING");
      }
      if (slot.profileId !== undefined && !AUTO_CREATE_PROFILE_ID.test(slot.profileId)) return rejectBinding("IDENTITY");
      if (!completed && (!["reserved", "login_pending"].includes(slot.accountState ?? "")
        || !["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN", "STARTING", "LOGIN_PENDING", "LOGIN_UNCONFIRMED",
          "PROXY_SUSPECT", "STALE_ISOLATED", "WORKFLOW_ACTIVE"].includes(slot.state)
        || (slot.state === "PROXY_SUSPECT" && !(slot.offerCheckFailures && slot.offerCheckFailures > 0))
        || (["STALE_ISOLATED", "WORKFLOW_ACTIVE"].includes(slot.state) && slot.reviewReason !== "offer_upgrade"))) {
        return rejectBinding("SLOT_STATE");
      }
      const candidate = { ...slot };
      const stillOwned = () => !signal.aborted && this.controller.signal === signal
        && this.registry === registry && registry.generation === generation && registry.slots.includes(slot)
        && slot.operationId === assignment.jobId && slot.accountCorrelationId === assignment.correlationId
        && slot.profileName === assignment.profile && slot.state === candidate.state
        && slot.accountState === candidate.accountState && slot.profileId === candidate.profileId
        && slot.accountRuntimeId === candidate.accountRuntimeId
        && !registry.slots.some((other) => other !== slot && (other.slot === slot.slot
          || (slot.profileId !== undefined && other.profileId === slot.profileId) || other.operationId === assignment.jobId
          || other.profileName === assignment.profile || other.accountCorrelationId === assignment.correlationId));
      if (!stillOwned()) return rejectBinding("BINDING_CONFLICT");
      const mayReopen = completed && !legacy && candidate.workflowLeaseState !== "active"
        && ["RUNNING", "PROFILE_CLOSED_GRACE"].includes(candidate.state);
      const proof = await this.dependencies.recoverCreatedProfile?.(candidate, signal, mayReopen ? stillOwned : undefined)
        .catch(() => undefined);
      ensureCurrentStart();
      if (!stillOwned()) return rejectBinding("BINDING_CONFLICT");
      if (!proof) return rejectBinding("VERIFY_UNAVAILABLE");
      if (proof.status !== "confirmed") return rejectBinding(proof.status === "unknown" ? "CREATE_UNCONFIRMED"
        : proof.status === "pending" ? "NOT_RUNNING" : "IDENTITY");
      if (!AUTO_CREATE_PROFILE_ID.test(proof.profileId)
        || proof.name !== assignment.profile || (slot.profileId !== undefined && slot.profileId !== proof.profileId)
        || registry.slots.some((other) => other !== slot && other.profileId === proof.profileId)) return rejectBinding("IDENTITY");
      return { slot, profileId: proof.profileId, localProfileDirectory: proof.localProfileDirectory, browserProcessIdentity: proof.browserProcessIdentity };
    };
    for (const [index, account] of parsed.entries()) {
      this.originalPositions.set(account, index + 1);
      const digest = registry.reviewSalt ? createHash("sha256").update(registry.reviewSalt + "\0" + account.username.trim().toLowerCase()).digest("hex") : undefined;
      if (digest && (registry.reviewRecords?.some(record => record.accountReviewDigest === digest)
        || registry.closedNoiReviews?.some(record => record.accountReviewDigest === digest))) {
        blocked.add("OWNER_UNRESOLVED");
        account.password = ""; account.totpSecret = "";
        continue;
      }
      const assignment = await this.dependencies.resolveAccountAssignment?.(account)
        .catch(() => { throw new Error("Unable to verify the saved assignment. [AC_START_ASSIGNMENT_READ]"); }) ?? null;
      ensureCurrentStart();
      // A ledger entry can outlive its registry slot. Even a terminal login
      // result does not prove that the associated browser is absent.
      if (this.dependencies.freshStartOnStart && assignment) {
        blocked.add("OWNER_UNRESOLVED");
        account.password = "";
        account.totpSecret = "";
        continue;
      }
      const binding = assignment && !this.dependencies.freshStartOnStart ? await ownedAssignmentSlot(assignment) : undefined;
      const owned = binding?.slot;
      ensureCurrentStart();
      const unresolvedClaim = !this.dependencies.freshStartOnStart && this.safetyV2 && Boolean(assignment && !owned && registry.slots.some((slot) =>
        autoCreateStateOccupiesSlot(slot.state)
        && (slot.operationId === assignment.jobId || slot.accountCorrelationId === assignment.correlationId
          || slot.profileName === assignment.profile)));
      if (unresolvedClaim) {
        blocked.add("OWNER_UNRESOLVED");
        account.password = "";
        account.totpSecret = "";
        continue;
      }
      // Reattach an independently verified active slot. An assignment without
      // such a slot is historical only: Auto Create explicitly permits the
      // operator to reuse a pasted account, regardless of its prior result.
      if (owned) progress.reached = index + 1;
      if (assignment && owned && assignment.result === "success") {
        if (binding) {
          const id = randomUUID();
          this.accounts.set(id, { correlationId: id, account, state: "consumed_success", attempts: owned.loginAttempts });
          this.accountOrder.push(id);
          const reboundState = ["PROFILE_CLOSED_GRACE", "CREATE_UNKNOWN"].includes(owned.state)
            ? "RUNNING" : owned.state;
          transitionAutoCreateSlot(registry, owned.slot, owned.operationId, reboundState, {
            accountRuntimeId: id, accountState: "consumed_success", profileId: binding.profileId,
            ...(binding.browserProcessIdentity ? { browserProcessIdentity: binding.browserProcessIdentity } : {}),
            ...(binding.localProfileDirectory ? { localProfileDirectory: binding.localProfileDirectory } : {}),
            ...(owned.state === "PROFILE_CLOSED_GRACE" ? { closedObservedAt: undefined } : {}), lastError: undefined
          }, new Date(this.now()).toISOString());
        }
        account.password = ""; account.totpSecret = ""; continue;
      }
      const id = randomUUID();
      this.accounts.set(id, { correlationId: id, account, state: owned ? "reserved" : "queued",
        attempts: owned?.loginAttempts ?? 0 });
      this.accountOrder.push(id);
      if (owned) {
          const slot = owned;
          slot.accountRuntimeId = id;
          slot.accountMasked = maskAutoCreateEmail(account.username);
          slot.updatedAt = new Date(this.now()).toISOString();
      }
    }
    if (!this.accounts.size) {
      const [reason] = blocked;
      const code = blocked.size === 1 && reason ? reason : "MULTIPLE";
      throw new Error("Every pasted account is already assigned or unavailable. [AC_START_" + code + "]");
    }
    ensureCurrentStart();
    };
    const requireReconciliation = (): never => {
      this.scrubAccounts();
      throw new Error("Nối profile or session requires reconciliation. [AC_START_NOI_RECONCILE]");
    };
    const verifyPreviousOwners = async () => {
      ensureCurrentStart();
      if (reservations.size) await verifyReservations();
      const expirations = await Promise.all([...reconciledNoiOwners.keys()].map(async slotId => {
        const witness = structuredClone(registry.slots.find(slot => slot.slot === slotId)!);
        if (await hasDurableNoiWork(witness, detachedWorkflowIds.has(slotId))) return;
        ensureCurrentStart();
        const expiresAt = await this.observeNoiRelease(witness, signal);
        ensureCurrentStart();
        if (expiresAt === undefined || await hasDurableNoiWork(witness, detachedWorkflowIds.has(slotId))) return;
        return expiresAt;
      }));
      ensureCurrentStart();
      const expiresAt = Math.min(...expirations.map(value => value ?? -Infinity));
      if (performance.now() > expiresAt) requireReconciliation();
      return expiresAt;
    };
    const archivePrevious = async () => {
      if (!this.dependencies.freshStartOnStart || !registry.slots.length) return Infinity;
      if (!this.dependencies.archivePreviousRun) throw new Error("Previous run archive is unavailable. [AC_START_SETUP]");
      await verifyPreviousOwners();
      try { await this.dependencies.archivePreviousRun(structuredClone(registry)); }
      catch {
        if (this.controller === startController) this.scrubAccounts();
        throw new Error("Unable to archive the previous run. [AC_START_STATE_WRITE]");
      }
      // The archive write may have outlived any previous observation.
      return verifyPreviousOwners();
    };
    const commitStart = async (expiresAt: number) => {
    ensureCurrentStart();
    if (this.dependencies.freshStartOnStart && registry.slots.length) {
      if (performance.now() > expiresAt) requireReconciliation();
      if (detachedWorkflowIds.size) {
        registry.detachedNoiOwners = [...(registry.detachedNoiOwners ?? []), ...registry.slots
          .filter((slot) => detachedWorkflowIds.has(slot.slot)).map((slot) => structuredClone(slot))];
      }
      registry.slots = [];
    }
    freezeLegacyOwnerGenerations(registry);
    registry.mode = "running";
    registry.generation += 1;
    registry.runId = randomUUID();
    registry.targetSlots = this.settings.targetSlots;
    registry.updatedAt = new Date(this.now()).toISOString();
    this.queueProgress = progress;
    await this.persistUnlocked(`start-${registry.runId}`).catch(() => {
      this.registry = startSnapshot;
      this.scrubAccounts();
      throw new Error("Unable to save the Auto Create state. [AC_START_STATE_WRITE]");
    });
    this.loadedNoiOwners.clear();
    if (!requestedNoi && this.dependencies.freshStartOnStart) this.dependencies.proxyPool.beginBatch();
    if (!requestedNoi) for (const endpoint of reclaimedEndpoints) this.dependencies.proxyPool.release(endpoint, true);
    if (this.dependencies.freshStartOnStart) {
      this.runtimeProfiles.clear();
      this.lastHealthAt.clear();
      this.completedLogins.clear();
      this.lateCreations.clear();
      this.pendingLoginSlots.clear();
    }
    this.stopCompletion = undefined;
    for (const slot of registry.slots) {
      if (autoCreateStateOccupiesSlot(slot.state) && slot.proxyMasked) this.dependencies.proxyPool.reserve(slot.proxyMasked, slot.proxyProvider);
      if (autoCreateStateOccupiesSlot(slot.state) && slot.previousProxyMasked) this.dependencies.proxyPool.reserve(slot.previousProxyMasked, slot.proxyProvider);
      if (autoCreateStateOccupiesSlot(slot.state) && slot.pendingProxyMasked) this.dependencies.proxyPool.reserve(slot.pendingProxyMasked, slot.proxyProvider);
    }
    this.setTimer(0);
    return this.snapshot();
    };
    if (reconciledNoiOwners.size && this.dependencies.confirmNoiSessionReleased) {
      // An old owner remains reserved throughout network I/O. Stop and late
      // receipts retain access to the writer and invalidate the commit.
      await this.withStateWriter(prepareStart);
      const expiresAt = await archivePrevious();
      return this.withStateWriter(() => commitStart(expiresAt));
    }
    return this.withStateWriter(async () => {
      await prepareStart();
      return commitStart(await archivePrevious());
    });
  }

  private pauseRequested = false;

  private capabilities(registry: AutoCreateRegistry) {
    return autoCreateCapabilities({
      mode: registry.mode, stopRequested: this.stopRequested,
      retainedNoiOwners: registry.slots.some(slot => slot.networkMode === "noi"),
      needsNoiTransport: this.settings.proxySource === "noi",
      noiTransportAvailable: this.dependencies.noiTransportAvailable === true && !!this.dependencies.experimentalNoiAdapter,
      hasAccounts: this.accounts.size > 0,
      pendingTasks: this.stopTasks().size > 0,
      reconciliationRequired: !!(registry.detachedNoiOwners?.length || registry.detachedNoiLoginOwners?.length),
      pauseRequested: this.pauseRequested
    });
  }

  async pause(expected?: AutoCreateControlTarget): Promise<AutoCreateSnapshot> {
    const current = await this.ensureRegistry();
    if (expected) assertControlTarget(this.publicTarget(current), expected);
    // Direct cancellation during the pre-admission physical probe also fences Start.
    const cancelProbe = !expected && this.pendingStarts > 0 && !this.stopRequested && !this.pauseRequested;
    if (!cancelProbe && !this.capabilities(current).canPause) throw new Error("Pause unavailable.");
    this.pauseRequested = true;
    if (this.timer !== undefined) this.clearSchedule(this.timer);
    this.timer = undefined;
    try {
      this.publish();
      await this.withStateWriter(async () => {
        const registry = this.registry!;
        if (expected) assertControlTarget(this.publicTarget(registry), expected);
        if (this.stopRequested || (!cancelProbe && registry.mode !== "running")) throw new Error("Pause unavailable.");
        const before = structuredClone(registry);
        freezeLegacyOwnerGenerations(registry);
        registry.mode = "paused";
        registry.generation += 1;
        registry.updatedAt = new Date(this.now()).toISOString();
        try { await this.persistUnlocked(`pause-${registry.generation}`); }
        catch (error) { this.registry = before; throw error; }
      });
    } finally {
      this.pauseRequested = false;
      if (!this.stopRequested && this.registry?.mode === "running") this.setTimer(0);
      this.publish();
    }
    return this.snapshot();
  }

  async resume(expected?: AutoCreateControlTarget): Promise<AutoCreateSnapshot> {
    // A failed Stop may have an outstanding registry read that never settles.
    if (this.stopRequested) throw new Error("Stop is not yet confirmed. [AC_START_STOP_UNCONFIRMED]");
    const current = await this.ensureRegistry();
    if (expected) assertControlTarget(this.publicTarget(current), expected);
    assertResumeAllowed(this.capabilities(current));
    await this.withStateWriter(async () => {
      const registry = this.registry!;
      if (expected) assertControlTarget(this.publicTarget(registry), expected);
      assertResumeAllowed(this.capabilities(registry));
      const before = structuredClone(registry);
      freezeLegacyOwnerGenerations(registry);
      registry.mode = "running";
      registry.generation += 1;
      registry.updatedAt = new Date(this.now()).toISOString();
      try { await this.persistUnlocked(`resume-${registry.generation}`); }
      catch (error) { this.registry = before; throw error; }
      if (!this.stopRequested && this.controller.signal.aborted) this.controller = new AbortController();
    });
    if (!this.stopRequested && this.registry?.mode === "running") this.setTimer(0);
    return this.snapshot();
  }

  private stopTasks(): Set<Promise<void>> {
    return new Set([
      ...(this.currentTick ? [this.currentTick] : []),
      ...this.pendingLoginTasks,
      ...this.activeSlotTasks.values(),
      ...this.activeReconcileTasks.values()
    ]);
  }

  private async persistStoppedCompletion(event: AutoCreateDurableCompletion): Promise<boolean> {
    if (this.dependencies.discardClosedProfiles && this.discardedClosedOwners.has(this.closedOwnerKey({
      operationId: event.owner.operationId, ownerGeneration: event.owner.generation, profileId: event.profileId
    }))) {
      this.stoppedCompletions.delete(event.eventId);
      return true;
    }
    try {
      if (!this.controlStore) throw new Error("No completion store");
      const accepted = await this.controlStore.acceptCompletion(event);
      if (accepted.status === "isolated") this.lastError = "Stopped completion identity requires reconciliation.";
      if (this.stoppedCompletions.get(event.eventId) === event) this.stoppedCompletions.delete(event.eventId);
      return true;
    } catch {
      this.lastError = "Stopped completion could not be saved; reconciliation is required.";
      return false;
    }
  }

  private async withinStopDeadline<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, this.stopDrainTimeoutMs) as unknown as ReturnType<typeof setTimeout>;
      })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private captureAssignmentResetIntent(registry: AutoCreateRegistry): void {
    if (!this.dependencies.resetStoppedAssignments) return;
    registry.assignmentResetPending = {
      runId: registry.runId,
      operationIds: [...new Set([
        ...(registry.assignmentResetPending?.operationIds ?? []),
        ...[...registry.slots, ...(registry.detachedNoiOwners ?? []),
          ...(registry.detachedNoiLoginOwners ?? []), ...(registry.closedNoiReviews ?? [])]
          .map(owner => owner.operationId)
      ])]
    };
  }

  private retainedStopOwners(): AutoCreatePersistedSlot[] | undefined {
    return this.registry?.slots.filter((slot) => autoCreateStateOccupiesSlot(slot.state)
      || Boolean(slot.profileId || slot.profileName));
  }

  private incompleteStop(phase: NonNullable<AutoCreateSnapshot["stopIncomplete"]>["phase"],
    message: string, pendingTasks = this.stopTasks().size): AutoCreateSnapshot {
    const retained = this.retainedStopOwners();
    this.stopIncomplete = { phase, pendingTasks, ...(retained ? { retainedOwnerSlots: retained.length } : {}) };
    this.lastError = message;
    this.scrubAccounts();
    return this.snapshot();
  }

  stop(): Promise<AutoCreateSnapshot> {
    if (this.stopInFlight) return this.stopInFlight;
    if (this.dependencies.sessionOnly) {
      this.retired = true;
      this.stopRevision++;
      this.stopRequested = true;
      this.controller.abort(new Error("Auto Create session ended."));
      if (this.timer !== undefined) this.clearSchedule(this.timer);
      this.timer = undefined;
      this.scrubAccounts();
      const action = Promise.resolve().then(async () => {
        if (this.dependencies.resetStoppedAssignments) {
          const saved = await this.withinStopDeadline(this.withStateWriter(async () => {
            const registry = await this.ensureRegistry();
            const before = structuredClone(registry);
            registry.mode = "stopped";
            this.captureAssignmentResetIntent(registry);
            try { this.registry = await this.saveRegistry(registry, "stop-intent-" + randomUUID()); }
            catch (error) { this.registry = before; throw error; }
            return true;
          })).catch(() => false);
          if (!saved) return this.incompleteStop("stop-intent", "Session Stop reset intent could not be saved. Retry Stop.");
        }
        if (this.registry) this.registry.mode = "stopped";
        const drained = await this.withinStopDeadline((async () => {
          while (this.stopTasks().size) await Promise.allSettled(this.stopTasks());
          return true;
        })());
        if (!drained) return this.incompleteStop("drain", "Tasks still stopping. Retry Stop.");
        try {
          if (this.dependencies.resetStoppedAssignments) {
            const productionDrained = await this.withinStopDeadline((async () => {
              await this.dependencies.drainProductionRuns?.();
              return true;
            })());
            if (!productionDrained) return this.incompleteStop("drain", "Production workers still stopping. Retry Stop.");
          }
          if (!this.sessionShutdownFinished) {
            await this.dependencies.finishSessionStop?.(structuredClone(this.registry?.slots ?? []));
            this.sessionShutdownFinished = true;
          }
          // Stop already aborted the run signal. A separate, bounded read may
          // confirm shutdown; a retry must not issue another successful Stop.
          if (this.dependencies.discardClosedProfiles && this.registry) {
            const discardSignal = AbortSignal.timeout(this.stopDrainTimeoutMs);
            const discarded = await this.withinStopDeadline(this.withStateWriter(async () => {
              this.registry = await this.discardLoadedClosedOwners(this.registry!, discardSignal);
              return true;
            }));
            if (!discarded) return this.incompleteStop("drain", "Closed session deletion did not finish before Stop deadline.");
            this.scheduleDiscardClosedProfiles(discardSignal);
            await this.withinStopDeadline(Promise.allSettled(this.activeReconcileTasks.values()));
            if (this.registry.slots.some(row => row.profileId) || this.registry.detachedNoiOwners?.length) {
              return this.incompleteStop("drain", "Profile closure or session deletion is unconfirmed. Retry Stop.");
            }
          } else if (this.dependencies.confirmNoiSessionReleased && this.registry) {
            const registry = this.registry;
            const owners = () => [...registry.slots, ...(registry.detachedNoiOwners ?? [])]
              .filter(row => row.networkMode === "noi" && (row.profileId || row.profileName));
            const witnesses = structuredClone(owners());
            const signal = AbortSignal.timeout(this.stopDrainTimeoutMs);
            const expires = await this.withinStopDeadline(Promise.all(witnesses.map(row => this.observeNoiRelease(row, signal))));
            if (!expires || signal.aborted || expires.some(value => value === undefined || performance.now() > value)
              || this.registry !== registry || JSON.stringify(owners()) !== JSON.stringify(witnesses)) {
              return this.incompleteStop("drain", "Nối session release unconfirmed. Retry Stop.");
            }
          }
        } catch {
          return this.incompleteStop("drain", "Profile shutdown unconfirmed. Check GoLogin and retry Stop.");
        }
        if (this.registry?.assignmentResetPending) {
          const resetSignal = AbortSignal.timeout(this.stopDrainTimeoutMs);
          const reset = await this.withinStopDeadline((async () => {
            if (!await this.retireStoppedRuntime(resetSignal)) return false;
            return this.withStateWriter(async () => {
              const current = this.registry!;
              if ([current.slots, current.detachedNoiOwners, current.detachedNoiLoginOwners,
                current.closedNoiReviews].some(rows => rows?.length)
                || current.noiOfferReceipts?.length || this.lateCreations.size
                || this.stoppedCompletions.size || this.stopTasks().size
                || !this.dependencies.resetStoppedAssignments || !current.assignmentResetPending) return false;
              await this.dependencies.resetStoppedAssignments(structuredClone(current.assignmentResetPending), resetSignal);
              resetSignal.throwIfAborted();
              if (this.registry !== current) return false;
              const empty = emptyAutoCreateRegistry(this.settings.targetSlots);
              this.registry = await this.saveRegistry(empty, "stop-reset-" + randomUUID());
              return true;
            });
          })()).catch(() => false);
          if (!reset) return this.incompleteStop("reset", "Session account reset or owner reconciliation is incomplete. Retry Stop.");
        } else {
          this.registry = emptyAutoCreateRegistry(this.settings.targetSlots);
        }
        this.stopIncomplete = undefined;
        this.stopCompletion = undefined;
        this.lastError = "";
        return this.snapshot();
      }).finally(() => { this.stopInFlight = undefined; });
      this.stopInFlight = action;
      return action;
    }
    // A repeated Stop may finish a previously timed-out drain. It only retries
    // the stopped intent/drain/reset protocol; Start/Resume stay fenced until
    // that protocol has persisted its final reset successfully.
    const action = Promise.resolve().then(() => this.stopOnce()).finally(() => {
      if (this.stopInFlight === action) this.stopInFlight = undefined;
    });
    this.stopRevision++;
    this.stopInFlight = action;
    this.stopRequested = true;
    this.controller.abort(new Error("Auto Create stopped."));
    return action;
  }

  /** Explicit Stop retires drained runtime, without claiming the external browser closed. */
  private async retireStoppedRuntime(signal: AbortSignal): Promise<boolean> {
    const archive = this.dependencies.archivePreviousRun;
    if (!this.dependencies.freshStartOnStart || !this.dependencies.discardClosedProfiles
      || !archive || !this.dependencies.discardClosedProfile) return true;
    return this.withStateWriter(async () => {
      const current = this.registry!;
      const all = [...current.slots, ...(current.detachedNoiOwners ?? []),
        ...(current.detachedNoiLoginOwners ?? []), ...(current.closedNoiReviews ?? [])];
      const owners = current.slots.filter(owner =>
        owner.profileId && AUTO_CREATE_PROFILE_ID.test(owner.profileId) && owner.profileName && owner.operationId
        && ["RUNNING", "WORKFLOW_ACTIVE", "TERMINAL_SUCCESS", "TERMINAL_FAILURE"].includes(owner.state)
        && !owner.cleanupStopDispatch && !owner.cleanupCacheDispatch && !owner.noiCloseDispatch
        && !owner.deadlineStopDispatch && !this.lateCreations.has(owner.operationId)
        && (!owner.noiStage || owner.noiStage === "LOGIN_DISPATCHED")
        && all.every(row => row === owner || (row.operationId !== owner.operationId
          && row.profileId !== owner.profileId && row.profileName !== owner.profileName && row.slot !== owner.slot)));
      // A terminal pipeline failure may have no profile binding. Explicit Stop can
      // retire its local reservation after drain, but cannot infer remote closure.
      const unbound = current.slots.filter(row =>
        row.networkMode === "noi" && row.noiStage === "CREATE_MAY_HAVE_RUN"
        && row.state === "CLEANUP_PENDING" && row.accountState === "discarded_exhausted"
        && row.closeInitiator === "noi_pipeline" && row.closeReason === "noi_proxy_request_failed"
        && row.ownerGeneration !== undefined && row.operationId
        && row.closeIntentId === autoCreateEffectId({ generation: row.ownerGeneration,
          operationId: row.operationId }, "NOI_PROXY_FAILURE_STOP")
        && !row.profileId && !row.profileName && !row.noiRequestId && !row.accountCorrelationId
        && !row.localProfileDirectory && !row.noiProcessIdentity && !row.browserProcessIdentity
        && !row.workflowLeaseId && !row.workflowLeaseState && !row.completionReceiptId
        && !row.lastCompletionEventId && !row.closeReceiptId && !row.noiOfferTerminalId
        && !row.cleanupStopDispatch && !row.cleanupCacheDispatch && !row.noiCloseDispatch
        && !row.deadlineStopDispatch && !this.runtimeProfiles.has(row.slot)
        && !this.lateCreations.has(row.operationId) && !this.pendingNoiProxies.has(row.operationId)
        && !current.noiOfferReceipts?.some(r => r.operationId === row.operationId)
        && !current.reviewRecords?.some(r => r.operationId === row.operationId)
        && all.every(other => other === row || (other.slot !== row.slot && other.operationId !== row.operationId)));
      if (!owners.length && !unbound.length) return true;
      const snapshot = structuredClone(current);
      const valid = () => !signal.aborted && this.stopRequested && this.registry === current
        && current.mode === "stopped" && isDeepStrictEqual(current, snapshot)
        && !this.stoppedCompletions.size && !this.activeReconcileTasks.size;
      if (!valid()) return false;
      // Preserve the exact pre-revocation identities. A failed archive must never authorize cleanup.
      await archive(structuredClone(snapshot));
      if (!valid()) return false;
      await this.controlStore?.ensureCommitted();
      if (!valid()) return false;
      const results = await Promise.allSettled(owners.map(async owner => {
        // Unlike physical closure, retiring an open profile cannot rely on a background sweep.
        if (owner.networkMode === "noi" &&
            await this.dependencies.confirmNoiSessionReleased?.(structuredClone(owner), signal) !== true) {
          throw new Error("Native release is unconfirmed.");
        }
        if (!valid()) throw new Error("Stop was superseded.");
        await this.releaseClosedResources(owner, signal, true);
      }));
      if (!valid()) return false;
      const released = owners.filter((_, i) => results[i]?.status === "fulfilled");
      // Check durable work after the archive and any asynchronous owner cleanup.
      // An unknown Create stays in history and is never replayed by Stop.
      const retiredIds = new Set<string>();
      const store = this.controlStore;
      if (unbound.length && store) {
        for (const row of unbound) {
          if (await store.readWorkflowLease(row.operationId)) continue;
          retiredIds.add(row.operationId);
        }
        for (const event of await store.pendingCompletions()) retiredIds.delete(event.owner.operationId);
      }
      for (const id of this.lateCreations.keys()) retiredIds.delete(id);
      if (!valid() || (!released.length && !retiredIds.size)) return false;
      const next = structuredClone(current);
      for (const owner of released) this.stripClosedOwner(next, owner);
      next.slots = next.slots.filter(row => !retiredIds.has(row.operationId));
      this.registry = await this.saveRegistry(next, "stop-retire-" + current.generation);
      for (const id of retiredIds) this.loadedNoiOwners.delete(id);
      for (const owner of released) {
        const endpoints = new Set([owner.proxyMasked, owner.previousProxyMasked, owner.pendingProxyMasked,
          this.runtimeProfiles.get(owner.slot)?.proxyEndpoint]);
        for (const endpoint of endpoints) if (endpoint) this.dependencies.proxyPool.release(endpoint, true);
        this.forgetClosedRuntime(owner);
      }
      return released.length === owners.length;
    }, this.stopDrainTimeoutMs, this.stopDrainTimeoutMs);
  }

  private async stopOnce(): Promise<AutoCreateSnapshot> {
    if (this.timer !== undefined) this.clearSchedule(this.timer);
    this.timer = undefined;
    const ready = await this.withinStopDeadline(this.ensureRegistry().then(() => true, () => false));
    if (!ready) return this.incompleteStop("registry", "Stop could not confirm registry readiness before its deadline.");
    try {
      await this.withStateWriter(async () => {
        const registry = this.registry!;
        const before = structuredClone(registry);
        try {
          // Legacy slots inherit the current generation; persist that identity
          // before Stop advances the run generation.
          freezeLegacyOwnerGenerations(registry);
          for (const [operationId, result] of this.lateCreations) {
            const owners = registry.slots.filter((slot) => slot.operationId === operationId);
            const owner = owners[0];
            const profile = result.profile;
            if (owners.length !== 1 || !owner || !profile?.name || !AUTO_CREATE_PROFILE_ID.test(profile.profileId)
              || (owner.profileName && owner.profileName !== profile.name)
              || (owner.profileId && owner.profileId !== profile.profileId)
              || registry.slots.some((other) => other !== owner
                && (other.profileId === profile.profileId || other.profileName === profile.name))
              || (profile.accountJobId && profile.accountJobId !== operationId)
              || (owner.accountCorrelationId && profile.accountCorrelationId
                && owner.accountCorrelationId !== profile.accountCorrelationId)) {
              throw new Error("Late Create identity requires reconciliation.");
            }
            transitionAutoCreateSlot(registry, owner.slot, operationId, "STALE_ISOLATED", {
              profileName: profile.name, profileId: profile.profileId, deadlineAt: undefined,
              lastError: "Late Create result retained for reconciliation."
            }, new Date(this.now()).toISOString());
          }
          registry.mode = "stopped";
          this.captureAssignmentResetIntent(registry);
          registry.generation += 1;
          registry.updatedAt = new Date(this.now()).toISOString();
          await this.persistUnlocked(`stop-intent-${registry.generation}`);
        } catch (error) { this.registry = before; throw error; }
      }, this.stopDrainTimeoutMs, this.stopDrainTimeoutMs);
    } catch {
      return this.incompleteStop("stop-intent", "Stop could not durably record the shutdown intent.");
    }
    if (this.dependencies.discardClosedProfiles) {
      this.scheduleDiscardClosedProfiles(AbortSignal.timeout(this.stopDrainTimeoutMs));
      await this.withinStopDeadline(Promise.allSettled(this.activeReconcileTasks.values()));
    }
    const operations = this.stopTasks();
    // A rejected drain cannot attest that the production workers have settled.
    let productionDrainFailed = false;
    if (this.dependencies.drainProductionRuns) {
      operations.add(Promise.resolve().then(() => this.dependencies.drainProductionRuns!())
        .catch(() => { productionDrainFailed = true; }));
    }
    const pending = new Set(operations);
    const pendingDrain = Promise.allSettled(Array.from(operations, (operation) => operation.then(
      () => { pending.delete(operation); },
      () => { pending.delete(operation); }
    ))).then(() => true);
    const drained = await this.withinStopDeadline(pendingDrain);
    if (!drained || productionDrainFailed) {
      // Keep the operation promises, ownership records and mutation lock intact.
      const pendingAtDeadline = pending.size + Number(productionDrainFailed);
      this.incompleteStop("drain", "Stop left unresolved operations; ownership retained.", pendingAtDeadline);
      try {
        await this.withStateWriter(async () => {
          const registry = this.registry!;
          const before = structuredClone(registry);
          for (const slot of [...registry.slots]) {
            if (this.pendingLoginSlots.has(slot.slot)) {
              transitionAutoCreateSlot(registry, slot.slot, slot.operationId, "STALE_ISOLATED", {
                deadlineAt: undefined,
                lastError: "Stop could not confirm completion shutdown."
              }, new Date(this.now()).toISOString());
            }
          }
          try { await this.persistUnlocked(`stop-incomplete-${registry.generation}`); }
          catch (error) { this.registry = before; throw error; }
        }, this.stopDrainTimeoutMs, this.stopDrainTimeoutMs);
      } catch {
        return this.incompleteStop("drain", "Stop could not durably mark unresolved owners.", pendingAtDeadline);
      }
      return this.snapshot();
    }
    if (this.dependencies.discardClosedProfiles) {
      const discardSignal = AbortSignal.timeout(this.stopDrainTimeoutMs);
      const discarded = await this.withinStopDeadline(this.withStateWriter(async () => {
        this.registry = await this.discardLoadedClosedOwners(this.registry!, discardSignal);
        return true;
      }));
      if (!discarded) return this.incompleteStop("drain", "Closed session deletion did not finish before Stop deadline.");
      this.scheduleDiscardClosedProfiles(discardSignal);
      await this.withinStopDeadline(Promise.allSettled(this.activeReconcileTasks.values()));
    }
    for (const event of this.stoppedCompletions.values()) {
      const saved = await this.withinStopDeadline(this.persistStoppedCompletion(event));
      if (!saved) return this.incompleteStop("drain", "Stop could not persist a received completion.", 0);
    }
    try {
      const retired = await this.withinStopDeadline(this.retireStoppedRuntime(AbortSignal.timeout(this.stopDrainTimeoutMs)));
      if (!retired) return this.incompleteStop("drain", "Runtime revocation remains unconfirmed. Retry Stop.");
    } catch {
      return this.incompleteStop("reset", "Stop could not archive or persist runtime retirement.");
    }
    this.stopIncomplete = undefined;
    const registry = this.registry!;
    // Owners with unresolved effects or missing identity still require reconciliation.
    const generation = registry.generation;
    const retainedOwnerSlots = this.retainedStopOwners()?.length ?? 0;
    if (retainedOwnerSlots > 0 || registry.detachedNoiOwners?.length
      || registry.closedNoiReviews?.length || registry.detachedNoiLoginOwners?.length || registry.noiOfferReceipts?.length || this.lateCreations.size
      || this.stoppedCompletions.size) {
      this.stopCompletion = { phase: "owner-reconciliation", generation, retainedOwnerSlots };
      this.lastError = "Stop preserved owned profiles for explicit reconciliation.";
      this.scrubAccounts();
      this.stopRequested = false;
      return this.snapshot();
    }
    const endpoints = new Set<string>();
    for (const slot of registry.slots) {
      for (const endpoint of [slot.proxyMasked, slot.previousProxyMasked, slot.pendingProxyMasked]) {
        if (endpoint) endpoints.add(endpoint);
      }
    }
    for (const profile of this.runtimeProfiles.values()) {
      if (profile.proxyEndpoint) endpoints.add(profile.proxyEndpoint);
    }
    const resetSignal = AbortSignal.timeout(this.stopDrainTimeoutMs);
    try {
      await this.withStateWriter(async () => {
        const current = this.registry!;
        if (current !== registry || current.generation !== generation || current.mode !== "stopped"
          || !this.stopRequested) throw new Error("Stop reset was superseded.");
        // An owner can be registered while reset waits for the writer.
        if (this.retainedStopOwners()?.length || current.detachedNoiOwners?.length
          || current.closedNoiReviews?.length || current.detachedNoiLoginOwners?.length || current.noiOfferReceipts?.length || this.lateCreations.size
          || this.stoppedCompletions.size) {
          throw new Error("Stop reset requires owner reconciliation.");
        }
        const before = structuredClone(current);
        if (current.assignmentResetPending) {
          if (!this.dependencies.resetStoppedAssignments) throw new Error("Assignment reset is unavailable.");
          await this.dependencies.resetStoppedAssignments(structuredClone(current.assignmentResetPending), resetSignal);
          resetSignal.throwIfAborted();
          if (this.registry !== current || current.generation !== generation || !this.stopRequested) {
            throw new Error("Assignment reset was superseded.");
          }
          delete current.assignmentResetPending;
        }
        current.slots = [];
        delete current.detachedNoiOwners;
        delete current.detachedNoiLoginOwners;
        delete current.noiOfferReceipts;
        current.updatedAt = new Date(this.now()).toISOString();
        try { await this.persistUnlocked(`stop-reset-${current.generation}`); }
        catch (error) { this.registry = before; throw error; }
      }, this.stopDrainTimeoutMs, this.stopDrainTimeoutMs);
    } catch {
      return this.incompleteStop("reset", "Stop could not durably reset account links or the registry. Retry Stop.");
    }
    for (const endpoint of endpoints) this.dependencies.proxyPool.release(endpoint, true);
    this.loadedNoiOwners.clear();
    this.lastError = "";
    this.runtimeProfiles.clear();
    this.lastHealthAt.clear();
    this.completedLogins.clear();
    this.pendingLoginSlots.clear();
    this.pendingLoginTasks.clear();
    this.activeSlotTasks.clear();
    this.activeReconcileTasks.clear();
    this.pendingNoiProxies.clear();
    this.scrubAccounts();
    this.stopCompletion = { phase: "complete", generation, retainedOwnerSlots: 0 };
    this.stopRequested = false;
    return this.snapshot();
  }

  async status(): Promise<AutoCreateSnapshot> {
    await this.ensureRegistry();
    if (this.dependencies.discardClosedProfiles) {
      await this.withStateWriter(async () => { this.registry = await this.discardLoadedClosedOwners(this.registry!); });
    }
    return this.snapshot();
  }

  ownsCurrentRunProfile(profileId: string): boolean {
    return this.registry?.mode === "running" && !this.controller.signal.aborted && !this.stopRequested
      && this.registry.slots.some((slot) => slot.profileId === profileId && autoCreateStateOccupiesSlot(slot.state)
        && !this.discardedClosedOwners.has(this.closedOwnerKey(slot)));
  }

  /** Allows receipt finalization for an archived owner, never browser mutation. */
  retainsWorkflowForFinalization(profileId: string): boolean {
    return this.ownsCurrentRunProfile(profileId) || Boolean(this.registry?.detachedNoiOwners?.some(
      (slot) => slot.profileId === profileId && slot.workflowLeaseState === "active"
        && !this.discardedClosedOwners.has(this.closedOwnerKey(slot))));
  }

  private matchesFinalizationOwner(slot: AutoCreatePersistedSlot, owner: AutoCreatePersistedSlot): boolean {
    return !this.discardedClosedOwners.has(this.closedOwnerKey(slot))
      && slot.operationId === owner.operationId && slot.slot === owner.slot
      && slot.ownerGeneration === owner.ownerGeneration && slot.profileId === owner.profileId
      && slot.profileName === owner.profileName && Boolean(owner.accountRuntimeId)
      && Boolean(owner.accountCorrelationId) && slot.accountRuntimeId === owner.accountRuntimeId
      && slot.accountCorrelationId === owner.accountCorrelationId && slot.loginAttempts === owner.loginAttempts;
  }

  captureOperationOwner(operationId: string): AutoCreatePersistedSlot | undefined {
    const registry = this.registry;
    if (!registry || registry.mode !== "running" || this.stopRequested || this.controller.signal.aborted) return;
    const row = registry.slots.find(slot => slot.operationId === operationId && slot.ownerGeneration === registry.generation
      && Boolean(slot.accountRuntimeId) && autoCreateStateOccupiesSlot(slot.state)
      && !this.discardedClosedOwners.has(this.closedOwnerKey(slot)));
    return row && structuredClone(row);
  }

  // An observation can refine an existing review, never authorize a workflow or Stop.
  async reviewUnboundSuccess(attempt: AutoCreatePersistedSlot, profileId: string, profileName: string): Promise<void> {
    await this.withStateWriter(async () => {
      const row = this.captureOperationOwner(attempt.operationId);
      if (!row || row.networkMode !== "noi" || row.state !== "LOGIN_UNCONFIRMED"
        || row.reviewReason !== "login_unconfirmed" || row.profileId !== profileId || row.profileName !== profileName
        || !row.accountCorrelationId || !attempt.accountRuntimeId || row.accountRuntimeId !== attempt.accountRuntimeId
        || row.ownerGeneration !== attempt.ownerGeneration || row.slot !== attempt.slot || row.loginAttempts !== attempt.loginAttempts
        || (attempt.accountCorrelationId && attempt.accountCorrelationId !== row.accountCorrelationId)
        || (attempt.profileId && attempt.profileId !== profileId) || row.workflowLeaseId || row.workflowLeaseState
        || row.workflowLeaseRevision || row.deadlineStopDispatch || row.closeIntentId || row.noiCloseDispatch) return;
      await this.transitionUnlocked(row, row.state, { reviewReason: "success_owner_unconfirmed" });
    });
  }

  async prepareFinalizationOwner(profileId: string, profileName: string, email: string,
    attemptOwner?: AutoCreatePersistedSlot): Promise<AutoCreatePersistedSlot | undefined> {
    const attemptMatches = () => {
      if (!attemptOwner) return true;
      const row = this.captureOperationOwner(attemptOwner.operationId);
      return row && row.slot === attemptOwner.slot && row.ownerGeneration === attemptOwner.ownerGeneration
        && row.accountRuntimeId === attemptOwner.accountRuntimeId && row.loginAttempts === attemptOwner.loginAttempts;
    };
    if (!attemptMatches()) return;
    const source = attemptOwner ?? this.registry?.slots.find(row => row.profileId === profileId || row.profileName === profileName);
    const account = source?.accountRuntimeId ? this.accounts.get(source.accountRuntimeId) : undefined;
    if (!account || account.account.username.trim().toLowerCase() !== email.trim().toLowerCase()) return;
    await this.resolveWorkflowOwner(profileId, profileName, attemptOwner);
    if (!attemptMatches()) return;
    const owner = this.captureFinalizationOwner(profileId, profileName, email);
    return owner && (!attemptOwner || owner.operationId === attemptOwner.operationId) ? owner : undefined;
  }

  captureFinalizationOwner(profileId: string, profileName: string, email: string): AutoCreatePersistedSlot | undefined {
    const registry = this.registry;
    if (!registry || registry.mode !== "running" || this.controller.signal.aborted || this.stopRequested) return;
    const slot = [...registry.slots, ...(registry.detachedNoiOwners ?? [])].find(row =>
      row.profileId === profileId && row.profileName === profileName && row.ownerGeneration === registry.generation);
    const account = slot?.accountRuntimeId ? this.accounts.get(slot.accountRuntimeId) : undefined;
    if (!slot || !slot.accountCorrelationId || !account
      || account.account.username.trim().toLowerCase() !== email.trim().toLowerCase()) return;
    return structuredClone(slot);
  }

  retainsFinalizationOwner(owner: AutoCreatePersistedSlot): boolean {
    const registry = this.registry;
    if (!registry || registry.mode !== "running" || this.controller.signal.aborted || this.stopRequested
      || registry.generation !== owner.ownerGeneration) return false;
    const slot = [...registry.slots, ...(registry.detachedNoiOwners ?? [])].find(row => this.matchesFinalizationOwner(row, owner));
    return Boolean(slot && (registry.slots.includes(slot) || slot.workflowLeaseState === "active"));
  }

  /** Legacy SUCCESS has no workflow lease. Persist an exact-owner intent before
   * making it eligible for the existing verified, single-dispatch cleanup. */
  async queueSavedSuccessCleanup(owner: AutoCreatePersistedSlot): Promise<boolean> {
    const commit = this.dependencies.commitSuccessCleanupIntent;
    if (!commit || this.controlStore || !this.retainsFinalizationOwner(owner)) return false;
    const current = this.currentOwnedSlot(owner);
    if (!current || !this.matchesFinalizationOwner(current, owner) || current.workflowLeaseState
      || current.workflowLeaseId || current.workflowLeaseRevision || current.deadlineStopDispatch
      || this.activeSlotTasks.has(owner.slot) || this.pendingLoginSlots.has(owner.slot)
      || this.completedLogins.has(owner.slot)) return false;
    if (current.state === "CLEANUP_PENDING" && current.closeReason === "terminal_success" && current.closeIntentId) return true;
    if (current.closeIntentId || current.noiCloseDispatch || current.cleanupStopDispatch
      || !["RUNNING", "LOGIN_UNCONFIRMED", "CLOSE_OBSERVED"].includes(current.state)) return false;
    const witness = structuredClone(current);
    const fields: Partial<AutoCreatePersistedSlot> = {
      closeReason: "terminal_success", closeInitiator: "workflow_terminal",
      cleanupIntentAt: new Date(this.now()).toISOString(),
      closeIntentId: autoCreateEffectId({ generation: this.slotOwnerGeneration(witness), operationId: witness.operationId }, "STOP")
    };
    await commit({ ...witness, ...fields, state: "CLEANUP_PENDING" });
    const queued = await this.withStateWriter(async () => {
      const row = this.currentOwnedSlot(owner);
      if (!row || !this.retainsFinalizationOwner(owner) || JSON.stringify(row) !== JSON.stringify(witness)) return false;
      await this.transitionUnlocked(row, "CLEANUP_PENDING", fields);
      return true;
    });
    if (queued) this.setTimer(0);
    return queued;
  }

  /** Internal trial input to native peer reconciliation. This snapshot is a
   * hint only: profile directories must be independently verified on Windows,
   * and the generation/revision must be rechecked at the effect boundary. */
  trialNoiOwnerSnapshot(): Array<{ profileId: string; operationId: string; generation: number; ownerRevision: number; profileDirectory: string }> {
    const registry = this.registry;
    if (!registry || registry.mode !== "running" || this.controller.signal.aborted || this.stopRequested) return [];
    return registry.slots.flatMap(slot => {
      if (slot.networkMode !== "noi" || !slot.profileId || !AUTO_CREATE_PROFILE_ID.test(slot.profileId) ||
          !slot.operationId || !slot.localProfileDirectory || !slot.ownerRevision ||
          this.slotOwnerGeneration(slot) !== registry.generation ||
          !["BOOTSTRAP_PENDING", "PROXY_MAY_HAVE_RUN", "CONNECTIVITY_PENDING", "LOGIN_MAY_HAVE_RUN", "LOGIN_DISPATCHED"].includes(slot.noiStage ?? "") ||
          !["CREATING", "STARTING", "LOGIN_PENDING", "RUNNING"].includes(slot.state)) return [];
      return [{ profileId: slot.profileId, operationId: slot.operationId, generation: registry.generation,
        ownerRevision: slot.ownerRevision, profileDirectory: slot.localProfileDirectory }];
    });
  }

  private publicTarget(registry: AutoCreateControlTarget): AutoCreateControlTarget {
    const { runId, generation } = registry;
    return { generation, runId: !runId || /^[a-f0-9-]{36}$/i.test(runId) ? runId
      : "legacy:" + createHash("sha256").update(runId).digest("hex") };
  }

  snapshot(): AutoCreateSnapshot {
    const registry = this.registry ?? { version: 1 as const, runId: "", mode: "stopped" as const,
      generation: 0, targetSlots: this.settings.targetSlots, slots: [], updatedAt: "" };
    // Project public status explicitly; even internal *Masked endpoints can be raw.
    const waitingForWindows = (slot: AutoCreatePersistedSlot) => {
      const entry = this.pendingNoiProxies.get(slot.operationId);
      if (!entry || slot.state !== "STARTING" || slot.networkMode !== "noi" || slot.noiStage !== "PROXY_MAY_HAVE_RUN"
        || slot.ownerGeneration !== entry.owner.generation || slot.slot !== entry.owner.slot
        || slot.profileId !== entry.profileId || slot.noiRequestId !== entry.requestId) return false;
      try { return entry.waitingForWindows?.() === true; } catch { return false; }
    };
    const slots: AutoCreateSnapshot["slots"] = registry.slots.map((slot) => ({
      ...(waitingForWindows(slot) ? { waitingForWindows: true as const } : {}),
      slot: slot.slot,
      operationId: "op-" + createHash("sha256").update(slot.operationId).digest("hex"),
      state: slot.state,
      loginAttempts: slot.loginAttempts,
      proxyFailureCount: slot.proxyFailureCount,
      createdAt: Number.isFinite(Date.parse(slot.createdAt)) ? new Date(slot.createdAt).toISOString() : "",
      updatedAt: Number.isFinite(Date.parse(slot.updatedAt)) ? new Date(slot.updatedAt).toISOString() : "",
      ...(slot.accountMasked ? { accountMasked: "***" } : {}),
      ...(slot.proxyMasked ? { proxyMasked: "***" } : {}),
      ...(slot.proxyLatencyMs != null ? { proxyLatencyMs: slot.proxyLatencyMs } : {}),
      ...(slot.workflowLeaseState && ["active", "terminal_success", "terminal_failure", "owner_lost"].includes(slot.workflowLeaseState) ? { workflowLeaseState: slot.workflowLeaseState } : {}),
      ...(slot.workflowLeaseRevision != null ? { workflowLeaseRevision: slot.workflowLeaseRevision } : {}),
      ...(normalizeEvidence(slot.evidence) ? { evidence: normalizeEvidence(slot.evidence) } : {}),
      ...(slot.closeReason && ["terminal_success", "terminal_failure", "terminal_exhausted", "terminal_invalid",
        "external_unknown", "noi_proxy_request_failed", "noi_proxy_not_confirmed", "noi_proxy_confirmation_timeout", "noi_windows_timeout", "slot_expired"].includes(slot.closeReason) ? { closeReason: slot.closeReason } : {}),
      ...(slot.reviewReason ? { reviewReason: slot.reviewReason } : {}),
      ...(slot.lastError ? { lastError: "Slot error. Details hidden." } : {})
    }));
    const values = [...this.accounts.values()];
    const activeOwnedProfiles = slots.filter((slot) => ["STARTING", "WINDOW_WAITING", "ARRANGING", "LOGIN_PENDING", "RUNNING",
      "WORKFLOW_ACTIVE", "TERMINAL_SUCCESS", "TERMINAL_FAILURE", "PROXY_SUSPECT", "STOPPING_FOR_PROXY",
      "PROXY_REPLACING", "RESTARTING"].includes(slot.state)).length;
    const reservedSlots = slots.filter((slot) => autoCreateStateOccupiesSlot(slot.state)).length;
    const hold = this.admissionHold;
    const admissionHold = hold && registry.mode === "running" && hold.run === registry.generation
      && !this.stopRequested && !this.pauseRequested && reservedSlots < this.settings.targetSlots
      && values.some(value => value.state === "queued")
      && this.registry?.detachedNoiOwners?.some(row => isDeepStrictEqual(row, hold.owner))
      ? { slot: hold.owner.slot, reason: hold.reason, blockedForSeconds: Math.max(0, Math.floor((this.now() - hold.since) / 1000)) }
      : undefined;
    return {
      mode: registry.mode,
      capabilities: this.capabilities(registry),
      noiTransportAvailable: Boolean(this.dependencies.experimentalNoiAdapter && this.dependencies.noiTransportAvailable === true),
      retainedNoiOwners: registry.slots.some(slot => slot.networkMode === "noi"),
      ...this.publicTarget(registry),
      settings: { ...this.settings, trustSourceApiUrl: "" },
      slots,
      closedNoiReviewCount: registry.closedNoiReviews?.length ?? 0,
      pendingNoiWorkflowCount: registry.detachedNoiOwners?.filter(row => row.workflowLeaseState === "active").length ?? 0,
      reviewRecords: (registry.reviewRecords ?? []).map(record => ({
        profileIdSuffix: AUTO_CREATE_PROFILE_ID.test(record.profileId) ? record.profileId.slice(-12) : "unavailable",
        reason: "email_verification_after_totp" as const, closeStatus: "confirmed_at_review" as const,
        closedAt: Number.isFinite(Date.parse(record.closedAt)) ? new Date(record.closedAt).toISOString() : ""
      })),
      ...(this.queueProgress ? { queueProgress: { ...this.queueProgress,
        bySlot: Object.fromEntries((this.registry?.slots ?? []).flatMap(row => {
          const entry = row.accountRuntimeId ? this.accounts.get(row.accountRuntimeId) : undefined;
          const position = entry && this.originalPositions.get(entry.account);
          return position && position <= this.queueProgress!.reached ? [[row.slot, position]] : [];
        }))
      } } : {}),
      queuedAccounts: values.filter((entry) => entry.state === "queued").length,
      successfulAccounts: values.filter((entry) => entry.state === "consumed_success").length,
      invalidAccounts: values.filter((entry) => entry.state === "discarded_invalid").length,
      exhaustedAccounts: values.filter((entry) => entry.state === "discarded_exhausted").length,
      activeOwnedProfiles,
      reservedSlots,
      emptySlots: Math.max(0, this.settings.targetSlots - reservedSlots),
      ...(admissionHold ? { admissionHold } : {}),
      proxyPoolSize: this.dependencies.proxyPool.availableCount,
      busy: this.busy || this.activeSlotTasks.size > 0 || this.activeReconcileTasks.size > 0,
      ...(this.stopIncomplete ? { stopIncomplete: { ...this.stopIncomplete } } : {}),
      ...(!this.stopRequested && !this.stopIncomplete && registry.mode === "stopped"
        && this.stopCompletion?.generation === registry.generation
        ? { stopCompletion: { ...this.stopCompletion } } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {})
    };
  }

  tick(): Promise<void> {
    if (this.currentTick) return this.currentTick;
    const task = this.runTick().finally(() => {
      this.currentTick = undefined;
      this.busy = false;
      this.publish();
    });
    this.currentTick = task;
    this.busy = true;
    this.publish();
    return task;
  }

  private async transition(slot: AutoCreatePersistedSlot, state: AutoCreateProfileState,
    fields: Partial<AutoCreatePersistedSlot> = {}): Promise<void> {
    return this.withStateWriter(() => this.transitionUnlocked(slot, state, fields));
  }

  private async transitionUnlocked(slot: AutoCreatePersistedSlot, state: AutoCreateProfileState,
    fields: Partial<AutoCreatePersistedSlot> = {}): Promise<void> {
    if (!this.registry) return;
    const before = structuredClone(this.registry);
    try {
      transitionAutoCreateSlot(this.registry, slot.slot, slot.operationId, state, fields,
        new Date(this.now()).toISOString());
      await this.persistUnlocked(`${slot.operationId}-${state}`);
      this.diagnose(slot, "SLOT_COMMITTED", { previousState: before.slots.find(row => row.slot === slot.slot)?.state,
        nextState: state, result: "COMMITTED", reasonCode: fields.evidence?.reasonCode });
    } catch (error) {
      this.diagnose(slot, "STORE_FAILED", { result: "UNKNOWN" });
      this.registry = before;
      this.publish();
      throw error;
    }
  }

  private nextAccount(): AutoCreateAccountRuntime | undefined {
    for (const id of this.accountOrder) {
      const entry = this.accounts.get(id);
      if (entry?.state === "queued") return entry;
    }
    return undefined;
  }

  private requeueAccountForClosedSlot(slot: AutoCreatePersistedSlot): void {
    const account = slot.accountRuntimeId ? this.accounts.get(slot.accountRuntimeId) : undefined;
    if (!account || !["reserved", "login_pending"].includes(account.state)) return;
    if (slot.reviewReason) {
      // Closing a profile under review is not permission to replay the same
      // unconfirmed outcome or a rejected offer in this batch.
      account.state = "discarded_exhausted";
      return;
    }
    account.state = "queued";
  }

  private placementNames(extra?: string): string[] {
    const placementStates = new Set<AutoCreateProfileState>([
      "STARTING", "START_UNKNOWN", "WINDOW_WAITING", "ARRANGING", "LOGIN_PENDING", "LOGIN_UNCONFIRMED",
      "RUNNING", "WORKFLOW_ACTIVE", "TERMINAL_SUCCESS", "TERMINAL_FAILURE", "PROXY_SUSPECT",
      "STOPPING_FOR_PROXY", "PROXY_REPLACING", "RESTARTING"
    ]);
    const names = (this.registry?.slots ?? []).flatMap((slot) => slot.profileName && placementStates.has(slot.state)
      ? [slot.profileName] : []);
    if (extra) names.push(extra);
    return [...new Set(names)];
  }

  private async bindProfileResult(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    result: AutoCreateProfileExecutionResult, attempt: number, generation = this.registry?.generation ?? 0,
    committedNoiLogin?: () => boolean): Promise<boolean> {
    const profile = { ...result.profile };
    const pending = result.login === "pending" && !!result.completion;
    await this.withStateWriter(async () => {
      const owner = this.currentOwnedSlot(slot);
      if (!owner || this.slotOwnerGeneration(owner) !== (slot.ownerGeneration ?? generation)
        || owner.loginAttempts > attempt
        || (owner.profileName && owner.profileName !== profile.name)
        || (owner.profileId && owner.profileId !== profile.profileId)
        || (owner.accountRuntimeId && owner.accountRuntimeId !== account.correlationId)
        || (profile.accountJobId && profile.accountJobId !== owner.operationId)
        || (profile.accountCorrelationId && result.accountCorrelationId
          && profile.accountCorrelationId !== result.accountCorrelationId)
        || (owner.accountCorrelationId && profile.accountCorrelationId
          && owner.accountCorrelationId !== profile.accountCorrelationId)
        || (owner.accountCorrelationId && result.accountCorrelationId
          && owner.accountCorrelationId !== result.accountCorrelationId)) {
        throw new Error("Profile result owner changed.");
      }
      const correlation = owner.accountCorrelationId ?? result.accountCorrelationId ?? profile.accountCorrelationId;
      if (correlation) profile.accountCorrelationId = correlation;
      // Nối commits the login state and deadline together. A second write here
      // would create a failure window before subscribing to the completion.
      if (committedNoiLogin) {
        if (!committedNoiLogin() || owner.noiStage !== "LOGIN_DISPATCHED" || owner.state !== "LOGIN_PENDING") {
          throw new Error("Nối login checkpoint changed.");
        }
      } else {
        await this.transitionUnlocked(owner, result.login === "proxy_or_page_slow" ? "PROXY_SUSPECT" : "LOGIN_PENDING", {
          profileName: profile.name,
          profileId: profile.profileId,
          localProfileDirectory: profile.localProfileDirectory,
          ...(profile.browserProcessIdentity ? { browserProcessIdentity: profile.browserProcessIdentity } : {}),
          proxyMasked: profile.proxyEndpoint,
          loginAttempts: attempt,
          evidence: pending ? undefined : normalizeEvidence(result.evidence) ?? classifyEvidence(result.login),
          ownerGeneration: slot.ownerGeneration ?? generation,
          ...(this.safetyV2 ? { deadlineAt: new Date(this.now() + AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS).toISOString() } : {}),
          lastError: result.message ? this.sanitizeError(result.message) : undefined,
          ...(correlation ? { accountCorrelationId: correlation } : {}),
          ...(pending ? { accountState: "login_pending" } : {})
        });
      }
      this.runtimeProfiles.set(slot.slot, { ...profile });
      if (pending) {
        account.state = "login_pending";
        this.pendingLoginSlots.add(slot.slot);
      }
    });
    if (pending && result.completion) {
      const owner = { slot: slot.slot, operationId: slot.operationId, generation: slot.ownerGeneration ?? generation,
        profileId: profile.profileId, accountRuntimeId: account.correlationId,
        accountCorrelationId: profile.accountCorrelationId, attempt };
      const receiveCompletion = async (completion: { login: AutoCreateCompletionOutcome; message?: string; evidence?: LoginEvidence }) => {
        // Resolve the owner after any in-flight review checkpoint, including rollback.
        if (slot.networkMode === "noi") await this.stateWriter;
        const current = this.registry?.slots.find(entry => entry.slot === owner.slot && entry.operationId === owner.operationId
            && this.slotOwnerGeneration(entry) === owner.generation && entry.profileId === owner.profileId
            && entry.accountRuntimeId === owner.accountRuntimeId && entry.loginAttempts === owner.attempt
            && (!entry.accountCorrelationId || entry.accountCorrelationId === owner.accountCorrelationId));
        if (this.dependencies.discardClosedProfiles && (!current || this.discardedClosedOwners.has(this.closedOwnerKey(current)))) return;
        if (this.registry?.mode === "stopped" || this.stopRequested || !current) {
          this.diagnose(slot, current ? "COMPLETION_RECEIVED" : "COMPLETION_STALE", {
            generation: owner.generation, attemptId: `${owner.operationId}:login:${owner.attempt}`,
            result: current ? completion.login : "STALE" });
          const base = { owner: { generation: owner.generation, operationId: owner.operationId },
            attemptId: `${owner.operationId}:login:${owner.attempt}`, slot: owner.slot, profileId: owner.profileId,
            ...(owner.accountCorrelationId ? { accountCorrelationId: owner.accountCorrelationId } : {}), evidence: normalizeEvidence(completion.evidence) ?? classifyEvidence(completion.login), outcome: completion.login };
          const eventId = autoCreateCompletionEventId(base);
          const now = new Date(this.now()).toISOString();
          const event: AutoCreateDurableCompletion = { ...base, eventId, status: current ? "pending" : "isolated", attempts: 0, receivedAt: now, updatedAt: now,
            ...(!current ? { reasonCode: "completion_owner_stale" } : {}) };
          this.stoppedCompletions.set(eventId, event);
          await this.persistStoppedCompletion(event);
          return;
        }
        if (!this.registry?.slots.some((entry) => entry.slot === slot.slot && entry.operationId === slot.operationId)) return;
        await this.acceptCompletedLogin(slot, account, profile, completion, attempt);
      };
      const pendingTask = result.completion.then(receiveCompletion, async (error) =>
        receiveCompletion({ login: "unknown", message: this.sanitizeError(error) }))
        .finally(() => { this.pendingLoginTasks.delete(pendingTask); this.pendingLoginOwners.delete(pendingTask); if (this.registry?.mode === "paused") this.publish(); });
      this.pendingLoginTasks.add(pendingTask);
      this.pendingLoginOwners.set(pendingTask, this.closedOwnerKey({ operationId: owner.operationId, ownerGeneration: owner.generation, profileId: owner.profileId }));
      return true;
    }
    return false;
  }

  private async applySynchronousCompletion(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    profile: AutoCreateProfileHandle, login: AutoCreateCompletionOutcome, attempt: number,
    signal: AbortSignal, generation: number, message?: string, endpoint?: string, evidence?: LoginEvidence): Promise<void> {
    await this.acceptCompletedLogin(slot, account, profile, { login, evidence, ...(message ? { message } : {}) }, attempt);
    await this.applyCompletedLogins(signal, generation);
    const current = this.currentOwnedSlot(slot);
    if (current?.state === "CLEANUP_PENDING") await this.cleanupTerminalSlot(current, signal, endpoint);
  }

  private async executeAccount(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    signal: AbortSignal, generation: number, existingProfile?: AutoCreateProfileHandle): Promise<void> {
    if (slot.networkMode === "noi") {
      await this.executeNoiAccount(slot, account, signal, generation);
      return;
    }
    const canDispatch = () => this.registry?.mode === "running" && this.registry.generation === generation
      && !signal.aborted && this.slotMutationAllowed(slot);
    const admitted = await this.withStateWriter(async () => {
      const current = this.currentOwnedSlot(slot);
      if (!current || this.registry?.mode !== "running" || this.registry.generation !== generation
        || signal.aborted || !this.slotMutationAllowed(current)
        || current.accountRuntimeId !== account.correlationId
        || this.accounts.get(account.correlationId) !== account
        || this.registry.slots.some(owner => owner.operationId !== current.operationId
          && owner.accountRuntimeId === account.correlationId)) return false;
      await this.transitionUnlocked(current, "PROXY_POOL_LOADING", {
        accountRuntimeId: account.correlationId,
        accountMasked: maskAutoCreateEmail(account.account.username),
        accountState: "reserved"
      });
      return true;
    });
    if (!admitted) return;
    account.state = "reserved";
    let profile: AutoCreateProfileHandle | undefined = existingProfile;
    let proxyEndpoint = "";
    let offerCheckFailures = slot.offerCheckFailures ?? 0;
    for (let attempt = Math.max(1, slot.loginAttempts + 1);
      attempt <= Math.max(this.settings.maxAccountAttempts, offerCheckFailures > 0 ? 2 : 0); attempt += 1) {
      if (!canDispatch()) return;
      signal.throwIfAborted();
      account.attempts = attempt;
      let proxy;
      try {
        proxy = await this.dependencies.proxyPool.acquire(signal);
      } catch (error) {
        if (!profile) {
          account.state = "queued";
          await this.removeSlotAndPersist(slot, `${slot.operationId}-proxy-acquire-failed`);
        } else {
          await this.transition(slot, "PROXY_SUSPECT", { lastError: this.sanitizeError(error) });
        }
        throw error;
      }
      proxyEndpoint = proxy.endpoint;
      if (!canDispatch()) {
        this.dependencies.proxyPool.release(proxyEndpoint, true);
        if (profile) {
          await this.transition(slot, "PROXY_SUSPECT", { accountState: account.state });
        } else {
          account.state = "queued";
          await this.removeSlotAndPersist(slot, `${slot.operationId}-paused-before-create`);
        }
        return;
      }
      const proxySelected = await this.withStateWriter(async () => {
        const current = this.currentOwnedSlot(slot);
        if (!current || this.registry?.mode !== "running" || this.registry.generation !== generation
          || signal.aborted || !this.slotMutationAllowed(current)) return false;
        await this.transitionUnlocked(current, "PROXY_SELECTED", {
          proxyMasked: proxy.endpoint,
          proxyProvider: proxy.provider,
          proxyLatencyMs: proxy.latencyMs,
          loginAttempts: attempt,
          proxyFailureCount: Math.max(0, attempt - 1)
        });
        return true;
      });
      if (!proxySelected) {
        this.dependencies.proxyPool.release(proxyEndpoint, true);
        return;
      }
      const { operationId: createOperationId, slot: slotNumber } = slot;
      const ownedSlot = () => this.registry?.slots.find((current) =>
        current.slot === slotNumber && current.operationId === createOperationId);
      const transition = async (state: AutoCreateProfileState, fields: Partial<AutoCreatePersistedSlot> = {}) => {
        await this.withStateWriter(async () => {
          const current = ownedSlot();
          if (!current || this.registry?.mode !== "running" || this.registry.generation !== generation
            || signal.aborted || !this.slotMutationAllowed(current)) return;
          await this.transitionUnlocked(current, state, fields);
        });
      };
      const onLateConfirmed: Parameters<AutoCreateSupervisorDependencies["createProfile"]>[0]["onLateConfirmed"] = (identity, result) => {
        const current = ownedSlot();
        if (!current || !canAcceptLateCreate(current, createOperationId, account.correlationId, identity,
          canDispatch(), this.lateCreations.has(createOperationId))) return false;
        const late = result();
        if (late.login !== "pending" || !late.completion || late.profile.name !== identity.name
          || late.profile.profileId !== identity.profileId) return false;
        this.lateCreations.set(createOperationId, late);
        this.setTimer(0);
        return true;
      };
      if (!canDispatch()) {
        this.dependencies.proxyPool.release(proxyEndpoint, true);
        if (profile) {
          await this.transition(slot, "PROXY_SUSPECT", { accountState: account.state });
        } else {
          account.state = "queued";
          await this.removeSlotAndPersist(slot, `${slot.operationId}-paused-after-proxy`);
        }
        return;
      }
      let result: AutoCreateProfileExecutionResult;
      try {
        result = profile
          ? await this.dependencies.retryProfile({ profile, account: account.account, proxyEndpoint,
              proxyProtocol: proxy.protocol, placementProfileNames: this.placementNames(profile.name), placementSlotIndex: slot.slot - 1,
              operationId: slot.operationId, signal, shouldMutate: canDispatch, transition })
          : await this.dependencies.createProfile({ account: account.account, proxyEndpoint,
              proxyProtocol: proxy.protocol, placementProfileNames: this.placementNames(), placementSlotIndex: slot.slot - 1,
              operationId: slot.operationId, autoCreateRunId: this.registry!.runId, signal, transition, onLateConfirmed });
        if (signal.aborted || !ownedSlot()) return;
        if (!profile && (!result.profile.name || !AUTO_CREATE_PROFILE_ID.test(result.profile.profileId)
          || (ownedSlot()?.profileName !== undefined && ownedSlot()?.profileName !== result.profile.name)
          || (ownedSlot()?.profileId !== undefined && ownedSlot()?.profileId !== result.profile.profileId))) {
          throw new Error("Create result does not match its reserved profile.");
        }
      } catch (error) {
        if (signal.aborted || !ownedSlot()) return;
        if (!profile && error instanceof AutoCreateStartUnconfirmedError
          && (!ownedSlot()?.profileName || ownedSlot()?.profileName === error.profile.name)) {
          await this.transition(slot, "START_UNKNOWN", {
            profileName: error.profile.name, profileId: error.profile.profileId,
            reviewReason: "start_unconfirmed", lastError: "Create confirmed; Run requires verification."
          });
          return;
        }
        // The Create intent persists the exact generated name before the UI
        // effect. Without that name no Create was dispatched, so retaining a
        // ghost slot would only consume capacity and poison later UI work.
        if (!profile && !ownedSlot()?.profileName) {
          this.dependencies.proxyPool.release(proxyEndpoint, true);
          account.state = "queued";
          await this.removeSlotAndPersist(slot, `${slot.operationId}-create-not-dispatched`);
          return;
        }
        // Once an intent exists, the outcome remains ambiguous and keeps both
        // the slot and endpoint until exact ledger/row reconciliation.
        if (profile) {
          await this.withStateWriter(async () => {
            const current = ownedSlot();
            if (!current || current.workflowLeaseState === "active" || this.registry?.generation !== generation
              || signal.aborted) return;
            await this.transitionUnlocked(current, "STALE_ISOLATED", { accountState: account.state,
              reviewReason: "retry_unconfirmed", deadlineAt: undefined,
              lastError: this.sanitizeError(error), loginAttempts: attempt });
          });
          return;
        }
        await this.transition(slot, "CREATE_UNKNOWN", {
          lastError: this.sanitizeError(error), loginAttempts: attempt
        });
        return; // Creation outcome is ambiguous; reconcile before any retry.
      }
      profile = result.profile;
      if (await this.bindProfileResult(slot, account, result, attempt, generation)) return;
      const completedLogin = result.login as AutoCreateCompletionOutcome;
      if (result.evidence?.outcome === "manual_action_required" && result.evidence.reasonCode === "email_verification_after_totp") {
        account.state = "reserved";
        await this.transition(slot, "CLEANUP_PENDING", { accountState: "reserved", deadlineAt: undefined,
          reviewReason: "email_verification_after_totp", closeReason: "email_verification_after_totp",
          closeInitiator: "completion_reducer", closeIntentId: autoCreateEffectId({ generation, operationId: slot.operationId }, "STOP") });
        return;
      }
      if (successful(completedLogin)) {
        await this.applySynchronousCompletion(slot, account, profile, completedLogin, attempt,
          signal, generation, result.message, proxyEndpoint, result.evidence);
        return;
      }
      if (invalid(completedLogin)) {
        await this.applySynchronousCompletion(slot, account, profile, completedLogin, attempt,
          signal, generation, result.message, proxyEndpoint, result.evidence);
        return;
      }
      if (completedLogin === "offer_upgrade") {
        const checks = (ownedSlot()?.offerCheckFailures ?? offerCheckFailures) + 1;
        offerCheckFailures = checks;
        if (checks < AUTO_CREATE_OFFER_UPGRADE_CHECK_LIMIT) {
          this.dependencies.proxyPool.release(proxyEndpoint, false);
          account.state = "reserved";
          await this.transition(slot, "PROXY_SUSPECT", { accountState: account.state,
            offerCheckFailures: checks, reviewReason: undefined, deadlineAt: undefined });
          if (!canDispatch()) return;
          continue;
        }
        await this.transition(slot, "PROXY_SUSPECT", { offerCheckFailures: checks,
          reviewReason: undefined, deadlineAt: undefined });
        break;
      }
      if (["offer_missing", "offer_unconfirmed", "handoff_unconfirmed"].includes(completedLogin)) {
        account.state = "reserved";
        await this.transition(slot, "STALE_ISOLATED", { accountState: account.state,
          reviewReason: completedLogin === "handoff_unconfirmed" ? "handoff_unconfirmed" : "offer_unconfirmed",
          deadlineAt: undefined });
        return;
      }
      if (retryableProxyIssue(completedLogin)) {
        account.state = "reserved";
        this.dependencies.proxyPool.release(proxyEndpoint, false);
        if (attempt < this.settings.maxAccountAttempts) {
          await this.transition(slot, "PROXY_SUSPECT", { accountState: account.state,
            proxyFailureCount: attempt, reviewReason: undefined, deadlineAt: undefined });
          if (!canDispatch()) return;
          continue;
        }
        break;
      }
      if (offerVerificationFinished(completedLogin)) {
        account.state = "discarded_exhausted";
        await this.transition(slot, "CLEANUP_PENDING", {
          accountState: account.state, closeReason: "terminal_exhausted",
          closeInitiator: "completion_reducer",
          closeIntentId: autoCreateEffectId({ generation, operationId: slot.operationId }, "STOP"),
          lastError: result.message ? this.sanitizeError(result.message) : undefined
        });
        return;
      }
      account.state = "reserved";
      await this.transition(slot, "LOGIN_UNCONFIRMED", {
        accountState: account.state,
        lastError: result.message ? this.sanitizeError(result.message) : undefined
      });
      return;
    }
    if (profile) {
      await this.applySynchronousCompletion(slot, account, profile, "exhausted",
        Math.max(1, account.attempts), signal, generation, undefined, proxyEndpoint);
      return;
    }
    account.state = "discarded_exhausted";
    if (proxyEndpoint) this.dependencies.proxyPool.release(proxyEndpoint, false);
    await this.removeSlotAndPersist(slot, `${slot.operationId}-exhausted-cleanup`);
  }

  /** Trial-only path. No legacy pool or GoLogin proxy recovery is reachable. */
  private async executeNoiAccount(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    signal: AbortSignal, generation: number): Promise<void> {
    const factory = this.dependencies.experimentalNoiAdapter;
    if (!factory) return;
    const owner: NoiOwner = { operationId: slot.operationId, generation, slot: slot.slot };
    const stages = ["CREATE_MAY_HAVE_RUN", "BOOTSTRAP_PENDING", "PROXY_MAY_HAVE_RUN",
      "CONNECTIVITY_PENDING", "LOGIN_MAY_HAVE_RUN", "LOGIN_DISPATCHED"] as const;
    const current = () => this.registry?.slots.find((row) => row.slot === owner.slot &&
      row.operationId === owner.operationId && row.ownerGeneration === generation && row.networkMode === "noi"
      && !this.discardedClosedOwners.has(this.closedOwnerKey(row)));
    let expected = structuredClone(slot);
    const allowed = () => {
      const row = current();
      return !signal.aborted && !this.stopRequested && this.registry?.mode === "running"
        && this.registry.generation === generation && !!row
        && row.ownerRevision === expected.ownerRevision && row.state === expected.state
        && row.profileId === expected.profileId && row.profileName === expected.profileName
        && row.accountRuntimeId === expected.accountRuntimeId && row.accountCorrelationId === expected.accountCorrelationId
        && row.noiProcessIdentity === expected.noiProcessIdentity && row.localProfileDirectory === expected.localProfileDirectory
        && row.browserProcessIdentity === expected.browserProcessIdentity && row.accountState === expected.accountState
        && row.loginAttempts === expected.loginAttempts && row.noiRequestId === expected.noiRequestId
        && row.noiStage === expected.noiStage && !row.noiCloseDispatch && !row.deadlineStopDispatch
        && !row.closeIntentId && !row.closeReceiptId && this.slotMutationAllowed(row);
    };
    if (!allowed()) return;
    // expected advances only after saveRegistry resolves. Never authorize
    // from the mutable registry while its checkpoint is still in flight.
    let revoked = false;
    const operations = factory(account.account, owner, (kind, request, profile) => {
      const row = current();
      if (!row || signal.aborted || this.stopRequested || this.registry?.mode !== "running"
        || this.registry.generation !== generation || expected.profileId !== profile || expected.noiRequestId !== request
        || row.profileId !== profile || row.noiRequestId !== request || row.accountRuntimeId !== expected.accountRuntimeId
        || row.accountCorrelationId !== expected.accountCorrelationId || row.loginAttempts !== 1
        || row.closeIntentId || row.deadlineStopDispatch || row.noiCloseDispatch || row.closeReceiptId) return false;
      if (revoked || this.slotExceededMaximumAge(expected)) return false;
      if (kind === "proxy") return expected.noiStage === "PROXY_MAY_HAVE_RUN" && allowed();
      return allowed() && row.state === "LOGIN_PENDING" && row.noiStage === expected.noiStage
        && (expected.noiStage === "LOGIN_MAY_HAVE_RUN" || expected.noiStage === "LOGIN_DISPATCHED");
    }, this.registry!.runId);
    let rejected = false;
    let proxyWaitStartedAt = this.now();
    let windowsTimedOut = false, windowsSince: number | undefined;
    const adapter: NoiPipelineAdapter = {
      ...operations,
      requestProxy: async (...args) => {
        proxyWaitStartedAt = this.now();
        const outcome = await operations.requestProxy(...args);
        rejected = outcome === "REJECTED";
        return outcome;
      },
      readProxyStatus: operations.readProxyStatus ? async (...args) => {
        const remaining = Math.min(480_000 - (this.now() - proxyWaitStartedAt),
          windowsSince === undefined ? Infinity : 90_000 - (this.now() - windowsSince));
        if (remaining <= 0) return "UNKNOWN";
        const parent = args[3];
        const deadline = new AbortController();
        const active = AbortSignal.any([parent, deadline.signal]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let end!: () => void;
        const expired = new Promise<"UNKNOWN">(resolve => {
          end = () => resolve("UNKNOWN");
          active.addEventListener("abort", end, { once: true });
          timer = setTimeout(() => deadline.abort(), remaining);
        });
        try {
          if (active.aborted) return "UNKNOWN";
          args[3] = active;
          const outcome = await Promise.race([expired, operations.readProxyStatus!(...args)]);
          return active.aborted || this.now() - proxyWaitStartedAt >= 480_000 ? "UNKNOWN" : outcome;
        } finally {
          clearTimeout(timer);
          active.removeEventListener("abort", end);
        }
      } : undefined,
      canDispatch: async () => !revoked && allowed() && !this.slotExceededMaximumAge(expected),
      persist: async (checkpoint) => this.withStateWriter(async () => {
        const row = current();
        if (revoked || !row || !allowed() || checkpoint.owner.operationId !== owner.operationId ||
          checkpoint.owner.generation !== generation || checkpoint.owner.slot !== owner.slot ||
          (row.profileId !== undefined && checkpoint.profile?.profileId !== row.profileId) ||
          (row.profileName !== undefined && checkpoint.profile?.name !== row.profileName) ||
          (checkpoint.profile && row.accountCorrelationId && checkpoint.profile.accountCorrelationId !== row.accountCorrelationId) ||
          (checkpoint.profile && (!checkpoint.profile.accountCorrelationId || checkpoint.profile.accountJobId !== owner.operationId)) ||
          (row.noiRequestId !== undefined && checkpoint.requestId !== row.noiRequestId)) return false;
        const next = stages.indexOf(checkpoint.stage);
        const previous = row.noiStage === undefined ? -1 : stages.indexOf(row.noiStage);
        if (next !== previous + 1) return false;
        await this.transitionUnlocked(row, next === 0 ? "CREATING" : next >= 4 ? "LOGIN_PENDING" : "STARTING", {
          noiStage: checkpoint.stage, ...(checkpoint.requestId ? { noiRequestId: checkpoint.requestId } : {}),
          ...(checkpoint.profile ? { profileId: checkpoint.profile.profileId, profileName: checkpoint.profile.name,
            accountCorrelationId: checkpoint.profile.accountCorrelationId,
            ...(checkpoint.profile.noiProcessIdentity ? { noiProcessIdentity: checkpoint.profile.noiProcessIdentity } : {}),
            ...(checkpoint.profile.localProfileDirectory ? { localProfileDirectory: checkpoint.profile.localProfileDirectory } : {}) } : {}),
          ...(next === 5 && this.safetyV2 && operations.loginCompletion
            ? { deadlineAt: new Date(this.now() + AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS).toISOString() } : {}),
          loginAttempts: 1, accountState: next === 5 ? "login_pending" : "reserved"
        });
        const committed = current();
        if (!committed) return false;
        expected = structuredClone(committed);
        return allowed();
      })
    };
    const complete = async (result: NoiPipelineResult) => {
      if (result.state !== "LOGIN_DISPATCHED" || !allowed()) return;
      account.state = "login_pending";
      const profile = result.checkpoint.profile;
      if (profile && operations.loginCompletion) {
        const completion = operations.loginCompletion.then((value) => {
          if (value.owner.operationId !== owner.operationId || value.owner.generation !== owner.generation ||
            value.owner.slot !== owner.slot || value.profileId !== profile.profileId) return { login: "unknown" as const };
          const evidence = normalizeEvidence(value.evidence) ?? classifyEvidence(value.login);
          if (value.login === "handoff_unconfirmed" && evidence.reasonCode === "auto_create_ctrl_shift_9_exhausted") {
            return { login: "exhausted" as const, evidence, message: value.message };
          }
          // Legacy offer handling rotates via GoLogin; never route it there.
          if (["offer_upgrade", "offer_unconfirmed"].includes(value.login)) {
            return { login: "noi_rotation_unconfirmed" as const, evidence: normalizeEvidence(value.evidence) ?? classifyEvidence(value.login) };
          }
          if (!["success", "already_logged_in", "invalid_credentials", "invalid_totp", "exhausted", "noi_rotation_unconfirmed"].includes(value.login)) {
            return { login: "unknown" as const, evidence: normalizeEvidence(value.evidence) ?? classifyEvidence(value.login) };
          }
          return { login: value.login, evidence: value.evidence, message: value.message };
        });
        try {
          await this.bindProfileResult(slot, account, {
            profile: { ...profile, proxyEndpoint: "" }, accountCorrelationId: profile.accountCorrelationId, login: "pending", completion
          }, 1, generation, allowed);
        } catch (error) {
          this.lastError = this.sanitizeError(error);
          await review("Login completion binding is unconfirmed.");
        }
      }
    };
    // Only retry a failed review write. Once a continuation exits we may
    // never re-enter the proxy, connectivity or login operation.

    const revoke = () => {
      if (revoked) return;
      revoked = true;
      try { operations.cancelLoginAttempt?.(); }
      catch (error) { this.lastError = this.sanitizeError(error); }
    };
    this.closedAttemptCancels.set(JSON.stringify([generation, slot.operationId]), revoke);
    const isolateBootstrap = async () => {
      revoke();
      await this.withStateWriter(async () => {
        const row = current();
        if (!row || !allowed() || !this.isUnconfirmedNoiBootstrap(row) || row.state !== "STARTING"
          || !row.profileId || !row.profileName || row.accountState !== "reserved"
          || row.cleanupStopDispatch || row.cleanupCacheDispatch) return;
        await this.transitionUnlocked(row, "STALE_ISOLATED", {
          reviewReason: "start_unconfirmed", deadlineAt: undefined,
          lastError: "Profile created. Run, window placement or process identity requires verification."
        });
      });
    };
    const review = async (reason: string) => {
      revoke();
      if (!allowed() || !expected.profileId || !expected.noiRequestId) return;
      const retry = { owner, profileId: expected.profileId, requestId: expected.noiRequestId,
        nextAt: this.now() + 2_500, resume: () => review(reason) };
      this.pendingNoiProxies.set(owner.operationId, retry);
      await this.withStateWriter(async () => {
        const row = current();
        if (!row || !allowed()) return;
        const login = expected.noiStage === "LOGIN_MAY_HAVE_RUN" || expected.noiStage === "LOGIN_DISPATCHED";
        await this.transitionUnlocked(row, "STALE_ISOLATED", {
          reviewReason: login ? "login_unconfirmed" : "retry_unconfirmed", deadlineAt: undefined,
          lastError: reason
        });
      });
      if (this.pendingNoiProxies.get(owner.operationId) === retry) this.pendingNoiProxies.delete(owner.operationId);
    };
    const expireProxyWait = async (): Promise<void> => {
      revoke();
      if (!allowed() || !expected.profileId || !expected.noiRequestId) return;
      // A failed save must not send the owner back to the network poller.
      // Only retry persisting the same deterministic cleanup intent.
      const retry = { owner, profileId: expected.profileId, requestId: expected.noiRequestId,
        nextAt: this.now() + 2_500, resume: expireProxyWait };
      this.pendingNoiProxies.set(owner.operationId, retry);
      const failed = await this.withStateWriter(async () => {
        const row = current();
        if (!row || !allowed()) return;
        await this.transitionUnlocked(row, "CLEANUP_PENDING", {
          accountState: "discarded_exhausted",
          closeReason: windowsTimedOut ? "noi_windows_timeout" : "noi_proxy_confirmation_timeout",
          closeInitiator: "noi_pipeline",
          closeIntentId: autoCreateEffectId({ generation, operationId: slot.operationId }, "NOI_PROXY_TIMEOUT_STOP"),
          lastError: windowsTimedOut ? "Windows did not confirm the Native session within 90 seconds. No proxy command issued." : "Nối proxy confirmation timed out after 480 seconds."
        });
        return current();
      });
      if (this.pendingNoiProxies.get(owner.operationId) === retry) this.pendingNoiProxies.delete(owner.operationId);
      if (failed) await this.cleanupTerminalSlot(failed, signal);
    };
    const unresolved = (error?: unknown) => error instanceof ProxyWaitError && error.reason === "job_missing"
      ? "Nối login job is missing. Proxy outcome remains unconfirmed."
      : expected.noiStage === "CONNECTIVITY_PENDING" ? "Connectivity is unconfirmed."
      : expected.noiStage?.startsWith("LOGIN_") ? "Login dispatch is unconfirmed."
      : this.slotExceededMaximumAge(expected) ? "Proxy confirmation expired." : "Proxy outcome is unconfirmed.";
    let result: NoiPipelineResult;
    try {
      result = await runFreshNoiPipeline(owner, randomUUID(), adapter, signal);
    } catch (error) {
      if (expected.noiRequestId && expected.profileId) return review(unresolved(error));
      revoke();
      // Unavailable inventory and placement failures both leave a possibly live
      // browser. Neither is a terminal proxy outcome or permission to Stop.
      if (this.isUnconfirmedNoiBootstrap(expected)) return isolateBootstrap();
      const failed = await this.withStateWriter(async () => {
        const row = current();
        if (!row || !allowed()) return;
        await this.transitionUnlocked(row, "CLEANUP_PENDING", {
          accountState: "discarded_exhausted",
          closeReason: "noi_proxy_request_failed",
          closeInitiator: "noi_pipeline",
          closeIntentId: autoCreateEffectId({ generation, operationId: slot.operationId }, "NOI_PROXY_FAILURE_STOP"),
          lastError: this.sanitizeError(error)
        });
        return current();
      });
      if (failed) await this.cleanupTerminalSlot(failed, signal);
      return;
    }
    if (result.state === "PROXY_PENDING" && operations.readProxyStatus && result.checkpoint.profile &&
        result.checkpoint.requestId && allowed()) {
      const checkpoint = structuredClone(result.checkpoint);
      const windowsExpired = () => {
        let waiting = false;
        try { waiting = operations.waitingForWindows?.() === true; } catch { /* keep overall deadline */ }
        if (!waiting) { windowsSince = undefined; windowsTimedOut = false; return false; }
        windowsSince ??= this.now();
        windowsTimedOut = this.now() - windowsSince >= 90_000;
        return windowsTimedOut;
      };
      windowsExpired();
      const entry = { owner, profileId: checkpoint.profile!.profileId, requestId: checkpoint.requestId!, nextAt: this.now(),
        waitingForWindows: operations.waitingForWindows,
        resume: async () => {
          if (this.pendingNoiProxies.get(owner.operationId) !== entry) return;
          if (this.slotExceededMaximumAge(expected)) return review("Proxy confirmation expired.");
          if (this.now() - proxyWaitStartedAt >= 480_000 || windowsExpired()) return expireProxyWait();
          let next: NoiPipelineResult;
          try {
            next = await resumeNoiProxyPipeline(checkpoint, adapter, signal);
          } catch (error) {
            await review(unresolved(error));
            if (error instanceof ProxyWaitError && error.reason === "job_missing") return;
            throw error;
          }
          if (next.state === "PROXY_PENDING" && allowed() && !this.slotExceededMaximumAge(expected)) {
            if (this.now() - proxyWaitStartedAt >= 480_000 || windowsExpired()) return expireProxyWait();
            entry.nextAt = this.now() + 2_500;
            return;
          }
          if (next.state !== "LOGIN_DISPATCHED" || !allowed()) return review(unresolved());
          await complete(next);
          if (this.pendingNoiProxies.get(owner.operationId) === entry) this.pendingNoiProxies.delete(owner.operationId);
        } };

      this.pendingNoiProxies.set(owner.operationId, entry);
    } else if (result.state === "LOGIN_DISPATCHED" && allowed()) {
      await complete(result);
    } else if (expected.noiRequestId && expected.profileId && !rejected) {
      await review(unresolved());
    } else if (this.isUnconfirmedNoiBootstrap(expected)) {
      await isolateBootstrap();
    } else {
      const profile = result.checkpoint.profile;
      operations.cancelLoginAttempt?.();
      const failed = await this.withStateWriter(async () => {
        const row = current();
        if (!row || !allowed()) return;
        await this.transitionUnlocked(row, "CLEANUP_PENDING", {
          accountState: "discarded_exhausted",
          closeReason: "noi_proxy_not_confirmed",
          closeInitiator: "noi_pipeline",
          closeIntentId: autoCreateEffectId({ generation, operationId: slot.operationId }, "NOI_PROXY_UNCONFIRMED_STOP"),
          lastError: "Nối proxy was not confirmed before login admission."
        });
        return current();
      });
      if (failed) await this.cleanupTerminalSlot(failed, signal);
      void profile;
    }
  }

  /** Status polling is read-only, scoped and independent of the create queue. */
  private scheduleNoiProxyStatuses(signal: AbortSignal, generation: number): void {
    for (const [operationId, entry] of this.pendingNoiProxies) {
      const row = this.registry?.slots.find(item => item.slot === entry.owner.slot && item.operationId === operationId);
      if (!row || row.ownerGeneration !== generation || row.networkMode !== "noi" ||
          row.profileId !== entry.profileId || row.noiRequestId !== entry.requestId || row.state === "STALE_ISOLATED") {
        this.pendingNoiProxies.delete(operationId); continue;
      }
      const key = this.reconciliationKey(row);
      if (signal.aborted || this.stopRequested || this.activeSlotTasks.has(row.slot) ||
          this.activeReconcileTasks.has(key) || this.now() < entry.nextAt) continue;
      const task = entry.resume().catch(error => {
        if (this.pendingNoiProxies.get(operationId) === entry) this.pendingNoiProxies.delete(operationId);
        if (!signal.aborted) this.lastError = this.sanitizeError(error);
      }).finally(() => {
        if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
        if (this.registry?.mode === "running" && this.registry.generation === generation && !signal.aborted) this.setTimer(0);
        this.publish();
      });
      this.activeReconcileTasks.set(key, task);
    }
  }

  /** Trial cleanup: uncertain dispatch is never repeated; only verified process
   * absence permits release. A hanging stop stays local to this owner. */
  private async reconcileNoiCleanup(copy: AutoCreatePersistedSlot, signal: AbortSignal, generation: number): Promise<void> {
    const physical = this.dependencies.inspectPhysicalProfile;
    let expected = structuredClone(copy);
    if (!physical || !copy.profileId || !copy.profileName || !copy.closeIntentId || copy.deadlineStopDispatch) return;
    // Older builds could queue a Stop for startup verification alone. A later
    // readable process is evidence of presence, never authorization to close it.
    if (copy.noiStage === "BOOTSTRAP_PENDING" && !copy.noiRequestId) return;
    const valid = () => {
      const row = this.currentOwnedSlot(copy);
      return !signal.aborted && !this.stopRequested && this.registry?.mode === "running" &&
        this.registry.generation === generation && row?.networkMode === "noi" && row.state === "CLEANUP_PENDING" &&
        row.profileId === copy.profileId && row.profileName === copy.profileName && row.ownerGeneration === copy.ownerGeneration &&
        row.ownerRevision === expected.ownerRevision && row.noiCloseDispatch === expected.noiCloseDispatch &&
        !row.deadlineStopDispatch && !row.cleanupStopDispatch && !row.cleanupCacheDispatch &&
        row.noiRequestId === copy.noiRequestId && row.browserProcessIdentity === copy.browserProcessIdentity &&
        row.closeReceiptId === copy.closeReceiptId &&
        row.accountRuntimeId === copy.accountRuntimeId && row.accountCorrelationId === copy.accountCorrelationId &&
        row.accountState === copy.accountState && row.loginAttempts === copy.loginAttempts &&
        row.noiProcessIdentity === copy.noiProcessIdentity && row.localProfileDirectory === copy.localProfileDirectory &&
        row.workflowLeaseRevision === copy.workflowLeaseRevision && row.workflowLeaseState === copy.workflowLeaseState &&
        row.workflowLeaseId === copy.workflowLeaseId &&
        (row.workflowLeaseState === undefined || row.workflowLeaseState === "terminal_success" || row.workflowLeaseState === "terminal_failure") &&
        row.closeIntentId === copy.closeIntentId;
    };
    if (!valid()) return;
    const retryKey = this.reconciliationKey(copy) + ":" + copy.ownerGeneration + ":" + copy.closeIntentId;
    const retry = this.noiStopRetry.get(retryKey);
    if ((!copy.noiProcessIdentity || !copy.localProfileDirectory) && !copy.noiCloseDispatch && !copy.closeReceiptId
      && this.dependencies.recoverNoiCleanupProcess) {
      if (retry && this.now() < retry.nextAt) return;
      const proof = await this.dependencies.recoverNoiCleanupProcess(structuredClone(copy), signal, valid).catch(() => undefined);
      if (!valid()) return;
      if (!proof || !isBrowserIdentity(proof.noiProcessIdentity) || !proof.localProfileDirectory
        || (copy.noiProcessIdentity && copy.noiProcessIdentity !== proof.noiProcessIdentity)
        || (copy.localProfileDirectory && copy.localProfileDirectory !== proof.localProfileDirectory)) {
        const failures = (retry?.failures ?? 0) + 1;
        this.noiStopRetry.set(retryKey, { failures, nextAt: this.now() + Math.min(60_000, 5000 * 2 ** Math.min(failures - 1, 4)) });
        return;
      }
      await this.withStateWriter(async () => {
        const row = this.currentOwnedSlot(copy);
        if (row && valid()) await this.transitionUnlocked(row, "CLEANUP_PENDING", proof);
      });
      this.noiStopRetry.delete(retryKey);
      return;
    }
    let state = await physical(copy, signal).catch(() => "unknown" as const);
    if (!valid()) return;
    if (state === "running" && !copy.noiCloseDispatch && !copy.closeReceiptId) {
      if (retry && this.now() < retry.nextAt) return;
      // A late process recovery (or login completion) may enrich an already
      // queued owner after its original success intent was written. Bring the
      // exact unclaimed journal identity up to date before consuming the
      // registry dispatch claim. Journal failures remain pre-dispatch and
      // retryable; uncertain journal claims remain immutable in the store.
      // This independent I/O must not occupy the global registry writer.
      if (copy.closeReason === "terminal_success" && this.dependencies.commitSuccessCleanupIntent) {
        await this.dependencies.commitSuccessCleanupIntent(structuredClone(copy));
        if (!valid()) return;
      }
      let claimed = false;
      await this.withStateWriter(async () => {
        const row = this.currentOwnedSlot(copy);
        if (!row || !valid() || row.noiCloseDispatch) return;
        await this.transitionUnlocked(row, "CLEANUP_PENDING", { noiCloseDispatch: "may_have_run" });
        const committed = this.currentOwnedSlot(copy);
        if (!committed || committed.noiCloseDispatch !== "may_have_run") return;
        expected = structuredClone(committed);
        claimed = true;
      });
      if (!claimed || !valid()) return;
      try { await this.dependencies.stopOwnedProfile(structuredClone(expected), signal, valid); }
      catch (error) {
        if (error instanceof Error && (error as Error & { code?: string }).code === "AUTO_CREATE_STOP_NOT_DISPATCHED" && valid()) {
          const failures = (this.noiStopRetry.get(retryKey)?.failures ?? 0) + 1;
          this.noiStopRetry.set(retryKey, { failures, nextAt: this.now() + Math.min(60_000, 5000 * 2 ** Math.min(failures - 1, 4)) });
          await this.withStateWriter(async () => {
            const row = this.currentOwnedSlot(copy);
            if (!row || !valid()) return;
            // Failed persistence rolls back to may_have_run: safe, no replay.
            await this.transitionUnlocked(row, "CLEANUP_PENDING", {
              noiCloseDispatch: undefined,
              lastError: "Stop was not dispatched. Awaiting a fresh owned-process verification."
            });
          });
        }
        return;
      }
      if (!valid()) return;
      state = await physical(this.currentOwnedSlot(copy)!, signal).catch(() => "unknown" as const);
    }
    if (state !== "stopped" || !valid()) return;
    this.noiStopRetry.delete(retryKey);
    const row = this.currentOwnedSlot(copy);
    if (!row) return;
    if (row.closeReason === "email_verification_after_totp") {
      if (!row.closeReceiptId) {
        await this.transition(row, "CLEANUP_PENDING", { closeReceiptId: autoCreateEffectId({ generation: this.slotOwnerGeneration(row), operationId: row.operationId }, "STOP_RECEIPT") });
      }
      const current = this.currentOwnedSlot(row);
      if (current && await this.removeSlotAndPersist(current, `${current.operationId}-email-review`, signal, generation)) {
        const endpoint = this.runtimeProfiles.get(current.slot)?.proxyEndpoint ?? current.proxyMasked;
        if (endpoint) this.dependencies.proxyPool.release(endpoint, false);
        this.runtimeProfiles.delete(current.slot);
      }
      return;
    }
    if (await this.removeSlotAndPersist(row, `${row.operationId}-noi-terminal-cleanup`, signal, generation, async () => valid())) {
      this.runtimeProfiles.delete(row.slot);
      this.pendingLoginSlots.delete(row.slot);
    }
  }

  /** Recover only the gap between a durable terminal success and its cleanup
   * intent. Neither a login receipt nor a page observation proves success. */
  private scheduleNoiTerminalSuccessRecovery(signal: AbortSignal, generation: number): void {
    const store = this.controlStore;
    if (!store || !this.dependencies.commitSuccessCleanupIntent) return;
    for (const row of this.registry?.slots ?? []) {
      if (row.networkMode !== "noi" || row.ownerGeneration !== generation || row.state !== "TERMINAL_SUCCESS"
        || row.workflowLeaseState !== "terminal_success" || !row.workflowLeaseId || !row.workflowLeaseRevision
        || !row.profileId || !row.profileName || !row.accountRuntimeId || !row.accountCorrelationId
        || row.closeIntentId || row.closeReceiptId || row.noiCloseDispatch || row.deadlineStopDispatch
        || row.cleanupStopDispatch || row.cleanupCacheDispatch || this.activeSlotTasks.has(row.slot)) continue;
      const key = this.reconciliationKey(row);
      if (this.activeReconcileTasks.has(key)) continue;
      const witness = structuredClone(row);
      const task = (async () => {
        const lease = await store.readWorkflowLease(witness.operationId);
        if (signal.aborted || this.pauseRequested || !this.retainsFinalizationOwner(witness)
          || !isDeepStrictEqual(this.currentOwnedSlot(witness), witness)) return;
        if (!lease || lease.owner.generation !== generation || lease.owner.operationId !== witness.operationId
          || lease.profileId !== witness.profileId || lease.leaseId !== witness.workflowLeaseId
          || lease.revision !== witness.workflowLeaseRevision || lease.state !== "terminal_success"
          || !lease.terminalReceiptId?.trim()) return;
        await this.queueWorkflowCleanup(lease.profileId, witness.operationId, lease.leaseId, witness);
      })().catch(error => { if (!signal.aborted) this.lastError = this.sanitizeError(error); })
        .finally(() => {
          if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
        });
      this.activeReconcileTasks.set(key, task);
    }
  }

  private scheduleNoiCleanups(signal: AbortSignal, generation: number): void {
    for (const copy of this.registry?.slots ?? []) {
      if (copy.networkMode !== "noi" || copy.state !== "CLEANUP_PENDING" || copy.deadlineStopDispatch
        || this.activeSlotTasks.has(copy.slot)) continue;
      const key = this.reconciliationKey(copy);
      if (this.activeReconcileTasks.has(key)) continue;
      const task = this.reconcileNoiCleanup(structuredClone(copy), signal, generation)
        .catch(error => { if (!signal.aborted) this.lastError = this.sanitizeError(error); })
        .finally(() => {
          if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
          const current = this.currentOwnedSlot(copy);
          const changed = !current || current.ownerRevision !== copy.ownerRevision || current.state !== copy.state;
          if (changed && this.registry?.mode === "running" && this.registry.generation === generation && !signal.aborted) this.setTimer(0);
        });
      this.activeReconcileTasks.set(key, task);
    }
  }

  private scheduleNoiExpiryChecks(signal: AbortSignal, generation: number): void {
    for (const row of this.registry?.slots ?? []) {
      if (row.networkMode !== "noi" || this.pendingNoiProxies.has(row.operationId)
        || this.isUnconfirmedNoiBootstrap(row)
        || (row.state === "STALE_ISOLATED" && row.noiRequestId && row.noiStage !== "LOGIN_DISPATCHED")
        || !this.slotExceededMaximumAge(row)
        // Cleanup owns terminal close observations, including after max age.
        || (row.state === "CLEANUP_PENDING" && Boolean(row.closeIntentId))
        || this.activeSlotTasks.has(row.slot) || row.deadlineStopDispatch) continue;
      const key = this.reconciliationKey(row);
      if (this.activeReconcileTasks.has(key)) continue;
      const witness = structuredClone(row);
      const task = this.expireOwnedSlot(witness, signal, generation)
        .catch(error => { if (!signal.aborted) this.lastError = this.sanitizeError(error); })
        .finally(() => {
          if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
          this.publish();
        }).then(() => undefined);
      this.activeReconcileTasks.set(key, task);
    }
  }

  /** Observe only owned, post-login Nối profiles. Absence is never a payment
   * outcome; the durable owner-lost lease remains available for reconciliation. */
  // An expired login can still deliver a result. Save a separate copy before
  // freeing the slot so that a callback during a failed save keeps its owner.
  private async quarantineClosedNoi(witness: AutoCreatePersistedSlot, key: string, generation: number,
    signal: AbortSignal, current: () => boolean): Promise<void> {
    const store = this.controlStore;
    if (!store || !this.dependencies.confirmNoiSessionReleased || !current()) return;
    const first = this.reviewAbsence.get(key);
    if (!first || first.generation !== generation || !isDeepStrictEqual(first.witness, witness)) {
      this.reviewAbsence.set(key, { witness, at: this.now(), generation });
      return;
    }
    if (this.now() - first.at < Math.max(5000, this.settings.closedGraceMs)) return;
    const clear = async () => !await store.readWorkflowLease(witness.operationId)
      && !(await store.pendingCompletions()).some(event => event.owner.operationId === witness.operationId
        && event.owner.generation === witness.ownerGeneration) && current();
    if (!await clear()) return;
    const expiry = await this.observeNoiRelease(witness, signal, reasonCode => {
      if (reasonCode !== "NATIVE_UNCONFIRMED") this.reviewAbsence.delete(key);
      this.diagnose(witness, "SLOT_RETAINED", { reasonCode });
    });
    if (expiry === undefined || !current()) return;
    await this.withStateWriter(async () => {
      const registry = this.registry;
      if (!registry || !current() || !await clear() || performance.now() > expiry || registry !== this.registry) return;
      const review = { ...witness, closedObservedAt: new Date(first.at).toISOString() };
      if (!isClosedNoiReview(review)) return;
      const next = structuredClone(registry);
      (next.closedNoiReviews ??= []).push(review);
      removeAutoCreateSlot(next, witness.slot, witness.operationId, new Date(this.now()).toISOString());
      this.registry = await this.saveRegistry(next, witness.operationId + "-closed-review");
      this.pendingLoginSlots.delete(witness.slot);
      this.runtimeProfiles.delete(witness.slot);
      this.deadlineStopRetry.delete(witness.slot);
      this.reviewAbsence.delete(key);
      this.noiClosedProbeAt.delete(key);
      this.diagnose(witness, "SLOT_RELEASED", { result: "COMMITTED", reasonCode: "CLOSED_FOR_REVIEW" });
      this.publish();
    });
  }

  // Only the desktop status poll opts in. Internal status reads used by
  // Start, reset and shutdown must remain free of background work.
  async reconcileStoppedReviews(isCurrent: () => boolean = () => true): Promise<void> {
    if (this.dependencies.discardClosedProfiles && isCurrent() && !this.pendingStarts && !this.stopInFlight) {
      this.scheduleDiscardClosedProfiles(new AbortController().signal);
      await Promise.all(this.activeReconcileTasks.values());
      return;
    }
    const registry = this.registry;
    if (!registry || registry.mode !== "stopped" || this.dependencies.sessionOnly
      || !this.loadedNoiOwners.size || this.activeReconcileTasks.size
      || this.dependencies.closedObservationMode !== "enforce") return;
    const idle = () => isCurrent() && !this.pendingStarts && !this.stopInFlight
      && !this.stopIncomplete && !this.currentTick && !this.stopRequested && !this.retired;
    if (!idle()) return;
    this.scheduleNoiClosedObservations(this.controller.signal, registry.generation, idle);
    await Promise.all(this.activeReconcileTasks.values());
  }

  private scheduleNoiClosedObservations(signal: AbortSignal, generation: number, stopped?: () => boolean): void {
    if (this.dependencies.discardClosedProfiles) return;
    const inspect = this.dependencies.inspectPhysicalProfile;
    if (!inspect) return;
    let batch: Promise<Map<string, "running" | "stopped" | "unknown">> | undefined;
    const candidates = [...(this.registry?.slots ?? [])].filter(row => row.networkMode === "noi" && !!row.profileId);
    const periodicObservation = (row: AutoCreatePersistedSlot) => {
      if (!this.dependencies.observeOwnedProfilesBatch) return inspect(row, signal);
      batch ??= this.dependencies.observeOwnedProfilesBatch(candidates.map(row => structuredClone(row)), signal);
      return batch.then(results => results.get(row.operationId) ?? "unknown" as const);
    };
    for (const copy of this.registry?.slots ?? []) {
      const review = (copy.state === "STALE_ISOLATED" || (copy.state === "CLEANUP_PENDING" && this.slotExceededMaximumAge(copy)))
        && !copy.cleanupStopDispatch && !copy.cleanupCacheDispatch && !!this.controlStore
        && !!this.dependencies.confirmNoiSessionReleased
        && isClosedNoiReview({ ...copy, closedObservedAt: new Date(this.now()).toISOString() });
      if (stopped && (!review || copy.state !== "STALE_ISOLATED"
        || !this.isUnconfirmedNoiBootstrap(copy)
        || this.loadedNoiOwners.get(copy.operationId) !== JSON.stringify(copy)
        || this.registry?.noiOfferReceipts?.some(receipt => receipt.operationId === copy.operationId))) continue;
      if (!review && copy.state === "CLEANUP_PENDING" && ["reserved", "login_pending"].includes(copy.accountState ?? "")) continue;
      // A partial or store-backed lease cannot be treated as a legacy owner.
      if (!this.controlStore && (copy.workflowLeaseId || copy.workflowLeaseState || copy.workflowLeaseRevision)) continue;
      if (copy.networkMode !== "noi" || !copy.profileId || !copy.profileName
        || !(review || (copy.state === "WORKFLOW_ACTIVE" && copy.workflowLeaseState === "active" && copy.workflowLeaseId)
          || (["RUNNING", "LOGIN_UNCONFIRMED"].includes(copy.state) && !copy.workflowLeaseState && !copy.workflowLeaseId)
          || (copy.state === "CLEANUP_PENDING" && copy.deadlineStopDispatch === "may_have_run")
          || (copy.state === "CLOSE_OBSERVED" && (copy.workflowLeaseState === "active" || copy.workflowLeaseState === "owner_lost"
            || (!copy.workflowLeaseState && !copy.workflowLeaseId))))) continue;
      if (this.activeSlotTasks.has(copy.slot) || this.completedLogins.has(copy.slot)
        || (!review && this.pendingLoginSlots.has(copy.slot))) continue;
      const key = this.reconciliationKey(copy);
      if (this.activeReconcileTasks.has(key) || (this.noiClosedProbeAt.get(key) ?? 0) > this.now()) continue;
      this.noiClosedProbeAt.set(key, this.now() + 5000);
      const witness = structuredClone(copy);
      const current = () => {
        const row = this.currentOwnedSlot(witness);
        return !signal.aborted && !this.stopRequested && this.registry?.mode === (stopped ? "stopped" : "running")
          && (!stopped || stopped())
          && this.registry.generation === generation && row?.ownerGeneration === witness.ownerGeneration
          && row?.ownerRevision === witness.ownerRevision && row?.profileId === witness.profileId
          && row?.workflowLeaseId === witness.workflowLeaseId && row?.workflowLeaseState === witness.workflowLeaseState
          && row?.state === witness.state && !this.activeSlotTasks.has(witness.slot)
          && !this.completedLogins.has(witness.slot) && (review
            ? !this.pauseRequested && !this.retired && !this.pendingNoiProxies.has(witness.operationId)
              && isDeepStrictEqual(row, witness)
            : !this.pendingLoginSlots.has(witness.slot));
      };
      const task = (async () => {
        if (!current()) return;
        const physical = await periodicObservation(witness).catch(() => "unknown");
        if (!current()) return;
        this.diagnose(witness, "CLOSED_OBSERVATION", { reasonCode: physical === "stopped" ? "PROCESS_ABSENT" : physical === "running" ? "PROCESS_PRESENT" : "UNCONFIRMED" });
        if (this.dependencies.closedObservationMode === "observe") return;
        if (review) {
          if (physical !== "stopped") this.reviewAbsence.delete(key);
          else await this.quarantineClosedNoi(witness, key, generation, signal, current);
          return;
        }
        this.reviewAbsence.delete(key);
        if (physical === "running" && witness.state === "CLEANUP_PENDING" && witness.deadlineStopDispatch) {
          await this.expireOwnedSlot(witness, signal, generation, true);
          return;
        }
        if (physical === "running" && witness.state === "CLOSE_OBSERVED"
          && (witness.workflowLeaseState === "active" || !witness.workflowLeaseState)) {
          await this.withStateWriter(async () => {
            if (!current()) return;
            const row = this.currentOwnedSlot(witness);
            if (row) await this.transitionUnlocked(row, witness.deadlineStopDispatch ? "CLEANUP_PENDING"
              : witness.workflowLeaseState === "active" ? "WORKFLOW_ACTIVE"
                : witness.accountState === "consumed_success" ? "RUNNING" : "LOGIN_UNCONFIRMED", { closedObservedAt: undefined,
              closeReason: witness.deadlineStopDispatch ? "slot_expired" : undefined,
              closeInitiator: witness.deadlineStopDispatch ? "slot_deadline" : undefined });
          });
          return;
        }
        if (physical !== "stopped") return;
        const pending = (await this.controlStore?.pendingCompletions() ?? []);
        if (!current() || pending.some(event => event.owner.operationId === witness.operationId
          && event.owner.generation === witness.ownerGeneration)) return;
        if (witness.workflowLeaseState === "active") {
          if (witness.state !== "CLOSE_OBSERVED") {
            if (!current()) return;
            await this.withStateWriter(async () => {
              if (!current()) return;
              const row = this.currentOwnedSlot(witness);
              if (row) await this.transitionUnlocked(row, "CLOSE_OBSERVED", { closeReason: witness.deadlineStopDispatch ? "slot_expired" : "external_unknown",
                closeInitiator: witness.deadlineStopDispatch ? "slot_deadline" : "process_inventory", closedObservedAt: new Date(this.now()).toISOString() });
            });
            return;
          }
          const observedAt = Date.parse(witness.closedObservedAt ?? "");
          if (!Number.isFinite(observedAt) || this.now() - observedAt < this.settings.closedGraceMs) return;
          const expiresAt = await this.observeNoiRelease(witness, signal);
          if (expiresAt === undefined || !current()) return;
          const absenceFresh = () => performance.now() <= expiresAt
            && JSON.stringify(this.currentOwnedSlot(witness)) === JSON.stringify(witness);
          // Keep the lease active after browser exit: a terminal receipt may
          // still arrive. Detach the exact owner atomically with slot release.
          await this.withStateWriter(async () => {
            if (!current() || !this.registry || !absenceFresh()) return;
            const events = (await this.controlStore?.pendingCompletions() ?? []);
            const lease = await this.controlStore?.readWorkflowLease(witness.operationId);
            if (!current() || !absenceFresh() || events.some(event => event.owner.operationId === witness.operationId
              && event.owner.generation === witness.ownerGeneration)
              || lease?.state !== "active" || lease.owner.generation !== witness.ownerGeneration
              || lease.profileId !== witness.profileId || lease.leaseId !== witness.workflowLeaseId
              || lease.revision !== witness.workflowLeaseRevision) return;
            const registry = this.registry!;
            const before = structuredClone(registry);
            registry.detachedNoiOwners = [...(registry.detachedNoiOwners ?? []), structuredClone(witness)];
            removeAutoCreateSlot(registry, witness.slot, witness.operationId, new Date(this.now()).toISOString());
            try { await this.persistUnlocked(`${witness.operationId}-noi-detach-closed`); }
            catch (error) { this.registry = before; throw error; }
            this.runtimeProfiles.delete(witness.slot);
            this.noiClosedProbeAt.delete(key);
          });
          return;
        }
        if (witness.state !== "CLOSE_OBSERVED") {
          if (!current()) return;
          await this.withStateWriter(async () => {
            if (!current()) return;
            const row = this.currentOwnedSlot(witness);
            if (row) await this.transitionUnlocked(row, "CLOSE_OBSERVED", { closeReason: witness.deadlineStopDispatch ? "slot_expired" : "external_unknown",
              closeInitiator: witness.deadlineStopDispatch ? "slot_deadline" : "process_inventory", closedObservedAt: new Date(this.now()).toISOString() });
          });
          return;
        }
        const lease = await this.controlStore?.readWorkflowLease(witness.operationId);
        if (!current()) return;
        if (witness.workflowLeaseState === "owner_lost") {
          if (lease?.state !== "owner_lost" || lease.profileId !== witness.profileId
            || lease.leaseId !== witness.workflowLeaseId || lease.owner.generation !== witness.ownerGeneration) return;
        } else if (lease) return;
        const observedAt = Date.parse(witness.closedObservedAt ?? witness.workflowLeaseUpdatedAt ?? "");
        if (!Number.isFinite(observedAt) || this.now() - observedAt < this.settings.closedGraceMs) return;
        const noPendingCompletion = async () => {
          if (!current()) return false;
          const events = (await this.controlStore?.pendingCompletions() ?? []);
          if (!current() || events.some(event => event.owner.operationId === witness.operationId
            && event.owner.generation === witness.ownerGeneration)) return false;
          const latestLease = await this.controlStore?.readWorkflowLease(witness.operationId);
          return current() && (witness.workflowLeaseState === "owner_lost"
            ? latestLease?.state === "owner_lost" && latestLease.leaseId === witness.workflowLeaseId
              && latestLease.profileId === witness.profileId && latestLease.owner.generation === witness.ownerGeneration
            : !latestLease);
        };
        if (await this.removeSlotAndPersist(witness, `${witness.operationId}-noi-closed-observed`, signal, generation, noPendingCompletion)) {
          const account = witness.accountRuntimeId ? this.accounts.get(witness.accountRuntimeId) : undefined;
          if (account && account.state !== "consumed_success") account.state = "discarded_exhausted";
          this.runtimeProfiles.delete(witness.slot);
          this.noiClosedProbeAt.delete(key);
        }
      })().catch(error => { if (!signal.aborted) this.lastError = this.sanitizeError(error); }).finally(() => {
        if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
        const row = this.currentOwnedSlot(witness);
        if (!stopped && (!row || row.ownerRevision !== witness.ownerRevision) && this.registry?.mode === "running"
          && this.registry.generation === generation && !signal.aborted) this.setTimer(0);
        this.publish();
      });
      this.activeReconcileTasks.set(key, task);
    }
  }

  private async observeInterruptedRotation(copy: AutoCreatePersistedSlot, signal: AbortSignal,
    generation: number): Promise<void> {
    const valid = () => !signal.aborted && !this.stopRequested && this.registry?.mode === "running"
      && this.registry.generation === generation && this.slotMutationAllowed(copy)
      && JSON.stringify(this.currentOwnedSlot(copy)) === JSON.stringify(copy);
    if (!valid()) return;
    const state = await this.dependencies.inspectProfile(structuredClone(copy), signal);
    if (!valid()) return;
    let proof: Awaited<ReturnType<NonNullable<AutoCreateSupervisorDependencies["recoverInterruptedProfile"]>>>;
    if (state === "running" && copy.profileName && copy.profileId && copy.browserProcessIdentity
        && copy.localProfileDirectory && copy.pendingProxyMasked && this.dependencies.recoverInterruptedProfile) {
      try {
        proof = await this.dependencies.recoverInterruptedProfile(structuredClone(copy),
          this.placementNames(copy.profileName), signal, valid);
      } catch (error) {
        if (!valid()) return;
        this.lastError = this.sanitizeError(error);
      }
    }
    await this.withStateWriter(async () => {
      if (!valid()) return;
      if (typeof proof === "object" && proof && proof.endpoint === copy.pendingProxyMasked
          && proof.browserProcessIdentity === copy.browserProcessIdentity
          && proof.localProfileDirectory === copy.localProfileDirectory) {
        await this.transitionUnlocked(copy, copy.accountState === "consumed_success" ? "RUNNING" : "LOGIN_UNCONFIRMED", {
          proxyMasked: proof.endpoint, previousProxyMasked: undefined, pendingProxyMasked: undefined,
          pendingProxyProtocol: undefined, proxyFailureCount: 0
        });
        return;
      }
      await this.transitionUnlocked(copy, state === "stopped" ? "PROFILE_CLOSED_GRACE" : "STALE_ISOLATED", {
        reviewReason: "retry_unconfirmed", lastError: "Interrupted rotation requires process and settings reconciliation.",
        ...(state === "stopped" ? { closedObservedAt: new Date(this.now()).toISOString() } : {})
      });
      this.diagnose(copy, "RECONCILIATION_REQUIRED", { result: "UNKNOWN" });
    });
  }

  /** A missing callback is UNKNOWN, not permission to replay login or close a
   * workflow. Both network paths use the same owner-fenced deadline reduction. */
  private async reconcileLoginDeadline(copy: AutoCreatePersistedSlot, signal: AbortSignal,
    generation: number): Promise<boolean> {
    const due = (row: AutoCreatePersistedSlot) => this.safetyV2 && row.state === "LOGIN_PENDING"
      && Boolean(row.deadlineAt) && this.now() >= Date.parse(row.deadlineAt!)
      && row.workflowLeaseState === undefined && row.workflowLeaseId === undefined
      && !this.activeSlotTasks.has(row.slot) && !this.completedLogins.has(row.slot);
    if (!due(copy)) return false;
    const witness = structuredClone(copy);
    const current = () => {
      if (signal.aborted || this.retired || this.stopRequested || this.pauseRequested
        || this.registry?.mode !== "running" || this.registry.generation !== generation) return;
      const row = this.currentOwnedSlot(witness);
      return row && isDeepStrictEqual(row, witness) && due(row) ? row : undefined;
    };
    if (!current()) return false;
    // Store observations must not hold the state writer: a stalled receipt
    // reader must not prevent another owner from committing cleanup.
    const events = await this.controlStore!.pendingCompletions();
    if (!current() || events.some(event => event.owner.operationId === witness.operationId
      && event.owner.generation === this.slotOwnerGeneration(witness) && event.slot === witness.slot
      && event.profileId === witness.profileId && event.attemptId === `${witness.operationId}:login:${witness.loginAttempts}`)) return false;
    const lease = await this.controlStore!.readWorkflowLease(witness.operationId);
    if (!current() || lease) return false;
    return this.withStateWriter(async () => {
      // Completion acceptance publishes the pending marker before store I/O;
      // workflow events use this writer and change the captured owner revision.
      const row = current();
      if (!row) return false;
      await this.transitionUnlocked(row, "STALE_ISOLATED", {
        deadlineAt: undefined, evidence: classifyEvidence("unknown", "missing_callback"),
        lastError: "Login completion deadline expired without a durable receipt."
      });
      // Retain the completion subscription: a correctly scoped late receipt
      // still belongs to this attempt. Only retire the pending marker on commit.
      this.pendingLoginSlots.delete(witness.slot);
      return true;
    });
  }

  private scheduleNoiLoginDeadlines(signal: AbortSignal, generation: number): Promise<void>[] {
    const tasks: Promise<void>[] = [];
    for (const copy of this.registry?.slots ?? []) {
      if (copy.networkMode !== "noi" || copy.state !== "LOGIN_PENDING" || !copy.deadlineAt
        || this.now() < Date.parse(copy.deadlineAt)) continue;
      const key = "login-deadline:" + this.reconciliationKey(copy);
      const existing = this.activeReconcileTasks.get(key);
      if (existing) { tasks.push(existing); continue; }
      const task = this.reconcileLoginDeadline(structuredClone(copy), signal, generation)
        .catch(error => { if (!signal.aborted) this.lastError = this.sanitizeError(error); })
        .then(() => undefined)
        .finally(() => {
          if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
        });
      this.activeReconcileTasks.set(key, task);
      tasks.push(task);
    }
    return tasks;
  }

  private async reconcileSlots(signal: AbortSignal, generation: number,
    copies: AutoCreatePersistedSlot[] = [...(this.registry?.slots ?? [])]): Promise<void> {
    if (!this.registry) return;
    const canStartRecovery = () => this.registry?.mode === "running"
      && this.registry.generation === generation && !signal.aborted;
    for (const copy of copies) {
      signal.throwIfAborted();
      const fresh = this.registry.slots.find((slot) => slot.slot === copy.slot && slot.operationId === copy.operationId);
      if (!fresh) continue;
      if (this.activeSlotTasks.has(fresh.slot)) continue;
      if (await this.reconcileLoginDeadline(fresh, signal, generation)) continue;
      if (fresh.state === "CREATE_UNKNOWN" && !fresh.profileName && !fresh.profileId) {
        // Missing identity cannot prove that a prior Create did not run.
        await this.transition(fresh, "STALE_ISOLATED", {
          deadlineAt: undefined, lastError: "Create outcome requires identity reconciliation."
        });
        continue;
      }
      if (["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN"].includes(fresh.state)
        || (["STARTING", "START_UNKNOWN"].includes(fresh.state) && this.lateCreations.has(fresh.operationId))) {
        if (!canStartRecovery()) return;
        const late = this.lateCreations.get(fresh.operationId);
        const account = fresh.accountRuntimeId ? this.accounts.get(fresh.accountRuntimeId) : undefined;
        if (late && account) {
          this.lateCreations.delete(fresh.operationId);
          await this.bindProfileResult(fresh, account, late, fresh.loginAttempts, generation);
          continue;
        }
        const decision = await this.dependencies.recoverCreatedProfile?.(fresh, signal).catch(() => undefined);
        const current = this.registry.slots.find((slot) => slot.slot === copy.slot && slot.operationId === copy.operationId);
        if (!canStartRecovery() || !current || this.lateCreations.has(copy.operationId)
          || JSON.stringify(current) !== JSON.stringify(copy)) continue;
        if (decision?.status === "confirmed" && AUTO_CREATE_PROFILE_ID.test(decision.profileId)
          && (!current.profileName || current.profileName === decision.name) && (!current.profileId || current.profileId === decision.profileId)) {
          // A newly discovered exact row proves Create ownership, but it does
          // not prove that the original Run/login pipeline survived. Re-enter
          // through the existing-profile proxy/start path exactly once.
          await this.transition(current, decision.requiresLoginRetry ? "PROXY_SUSPECT" : "STARTING", {
            profileName: decision.name, profileId: decision.profileId, lastError: undefined,
            ...(decision.requiresLoginRetry ? {
              accountState: "reserved" as const, reviewReason: undefined, deadlineAt: undefined
            } : {}),
            ...(decision.browserProcessIdentity ? { browserProcessIdentity: decision.browserProcessIdentity } : {}),
            ...(decision.localProfileDirectory ? { localProfileDirectory: decision.localProfileDirectory } : {})
          });
        } else if (current.state !== "CREATE_UNKNOWN") {
          await this.transition(current, "CREATE_UNKNOWN");
        } else if (this.slotExceededMaximumAge(current)) {
          await this.expireOwnedSlot(current, signal, generation);
        }
        continue;
      }
      if (copy.state === "CLEANUP_PENDING") {
        if (!canStartRecovery()) return;
        if (copy.deadlineStopDispatch) {
          await this.expireOwnedSlot(copy, signal, generation);
          continue;
        }
        await this.cleanupTerminalSlot(copy, signal, this.runtimeProfiles.get(copy.slot)?.proxyEndpoint ?? copy.proxyMasked, true);
        continue;
      }
      // A previous Stop, Save or Run may have crossed the receiver boundary.
      // Neither expiry nor an externally closed browser authorizes a replay.
      if (copy.reviewReason === "retry_unconfirmed" && ["PROFILE_CLOSED_GRACE", "STALE_ISOLATED"].includes(copy.state)) continue;
      if (["STOPPING_FOR_PROXY", "PROXY_REPLACING", "RESTARTING"].includes(copy.state)) {
        await this.observeInterruptedRotation(copy, signal, generation);
        continue;
      }
      if (await this.expireOwnedSlot(copy, signal, generation)) continue;
      if (!copy.profileId || !copy.profileName || !canStartRecovery()) continue;
      const state = await this.dependencies.inspectProfile(copy, signal);
      if (state === "unknown" || !canStartRecovery()
        || JSON.stringify(this.currentOwnedSlot(copy)) !== JSON.stringify(copy)) continue;
      if (fresh.state === "STALE_ISOLATED" && fresh.reviewReason === "email_verification_after_totp") continue;
      if (state === "stopped") {
        if (fresh.workflowLeaseState === "active") {
          await this.transition(fresh, "CLOSE_OBSERVED", {
            workflowLeaseState: "owner_lost",
            closeReason: "external_unknown",
            closeInitiator: "process_inventory",
            closedObservedAt: fresh.closedObservedAt ?? new Date(this.now()).toISOString()
          });
          continue;
        }
        const observedAt = fresh.closedObservedAt ? Date.parse(fresh.closedObservedAt) : this.now();
        if (!fresh.closedObservedAt) {
          await this.transition(fresh, "PROFILE_CLOSED_GRACE", { closedObservedAt: new Date(observedAt).toISOString() });
          continue;
        }
        if (this.now() - observedAt < this.settings.closedGraceMs) continue;
        const closed = await this.withStateWriter(async () => {
          if (!canStartRecovery() || JSON.stringify(this.currentOwnedSlot(copy)) !== JSON.stringify(copy)) return;
          await this.transitionUnlocked(copy, "CLEANUP_PENDING", { cleanupIntentAt: new Date(this.now()).toISOString() });
          return structuredClone(this.currentOwnedSlot(copy));
        });
        if (closed && canStartRecovery()) {
          await this.cleanupTerminalSlot(closed, signal, this.runtimeProfiles.get(closed.slot)?.proxyEndpoint, true);
        }
        continue;
      }
      if (state === "running" && fresh.state === "STARTING" && !this.lateCreations.has(fresh.operationId)) {
        // The browser exists, but neither the current process nor durable state
        // has a login completion receipt. Preserve the owner and enter the
        // existing bounded unconfirmed-login recovery instead of leaving the
        // slot permanently in STARTING.
        await this.transition(fresh, "LOGIN_UNCONFIRMED", {
          lastError: "Running profile has no durable login completion receipt."
        });
        continue;
      }
      if (state === "running" && fresh.state === "PROFILE_CLOSED_GRACE") {
        await this.transition(fresh, fresh.accountState === "consumed_success" ? "RUNNING" : "LOGIN_UNCONFIRMED", {
          closedObservedAt: undefined
        });
      }
      if (state === "running" && fresh.state === "PROXY_SUSPECT" && fresh.workflowLeaseState !== "active") {
        // Older runs may have left an ambiguous offer/login result in this
        // state. Retain the owner and make the required review explicit.
        // A read-only runtime probe does not authorize a profile restart.
        if ((fresh.offerCheckFailures ?? 0) >= AUTO_CREATE_OFFER_UPGRADE_CHECK_LIMIT) {
          let committed = false;
          await this.withStateWriter(async () => {
            const current = this.currentOwnedSlot(copy);
            if (!canStartRecovery() || !current || current.state !== "PROXY_SUSPECT"
              || current.workflowLeaseState === "active" || current.ownerGeneration !== copy.ownerGeneration
              || current.ownerRevision !== copy.ownerRevision || current.profileId !== copy.profileId
              || (current.offerCheckFailures ?? 0) < AUTO_CREATE_OFFER_UPGRADE_CHECK_LIMIT) return;
            await this.transitionUnlocked(current, "CLEANUP_PENDING", { accountState: "discarded_exhausted",
              reviewReason: undefined, deadlineAt: undefined, closeReason: "terminal_exhausted",
              closeInitiator: "completion_reducer",
              closeIntentId: autoCreateEffectId({ generation: this.slotOwnerGeneration(current),
                operationId: current.operationId }, "STOP") });
            committed = true;
          });
          if (committed) {
            const account = fresh.accountRuntimeId ? this.accounts.get(fresh.accountRuntimeId) : undefined;
            if (account) account.state = "discarded_exhausted";
          }
          continue;
        }
        await this.withStateWriter(async () => {
          const current = this.currentOwnedSlot(copy);
          if (!canStartRecovery() || !current || current.state !== "PROXY_SUSPECT"
            || current.workflowLeaseState === "active" || current.ownerGeneration !== copy.ownerGeneration
            || current.ownerRevision !== copy.ownerRevision || current.profileId !== copy.profileId) return;
          await this.transitionUnlocked(current, "STALE_ISOLATED", {
            reviewReason: current.offerCheckFailures ? "offer_upgrade" : "login_unconfirmed",
            deadlineAt: undefined
          });
        });
        continue;
      }
      if (state === "running" && fresh.state === "LOGIN_UNCONFIRMED"
        && this.now() - Date.parse(fresh.updatedAt) >= AUTO_CREATE_UNCONFIRMED_RETRY_MS) {
        await this.withStateWriter(async () => {
          const current = this.currentOwnedSlot(copy);
          if (!canStartRecovery() || !current || current.state !== "LOGIN_UNCONFIRMED"
            || current.workflowLeaseState === "active" || current.ownerGeneration !== copy.ownerGeneration
            || current.ownerRevision !== copy.ownerRevision || current.profileId !== copy.profileId) return;
          await this.transitionUnlocked(current, "STALE_ISOLATED", {
            reviewReason: "login_unconfirmed", deadlineAt: undefined,
            lastError: "Unconfirmed login requires review."
          });
        });
        continue;
      }
      if (state === "running" && fresh.state === "RUNNING"
        && this.now() - (this.lastHealthAt.get(fresh.slot) ?? 0) >= this.settings.healthIntervalMs) {
        this.lastHealthAt.set(fresh.slot, this.now());
        const latency = await this.dependencies.healthCheck(structuredClone(copy), signal);
        if (!canStartRecovery() || JSON.stringify(this.currentOwnedSlot(copy)) !== JSON.stringify(copy)) return;
        if (latency !== null) {
          if (fresh.proxyFailureCount) await this.transition(fresh, "RUNNING", { proxyFailureCount: 0, proxyLatencyMs: latency });
          continue;
        }
        const failures = fresh.proxyFailureCount + 1;
        if (failures < this.settings.consecutiveProxyFailures || this.dependencies.canMutateProfiles?.() === false) {
          await this.transition(fresh, "RUNNING", { proxyFailureCount: failures });
          continue;
        }
        const replacement = await this.dependencies.proxyPool.acquire(signal);
        if (!canStartRecovery()) {
          this.dependencies.proxyPool.release(replacement.endpoint, true);
          return;
        }
        const rotation = await this.withStateWriter(async () => {
          if (!canStartRecovery() || !this.slotMutationAllowed(copy)
            || JSON.stringify(this.currentOwnedSlot(copy)) !== JSON.stringify(copy)) return;
          await this.transitionUnlocked(copy, "STOPPING_FOR_PROXY", { proxyFailureCount: failures,
            previousProxyMasked: copy.proxyMasked, pendingProxyMasked: replacement.endpoint,
            pendingProxyProtocol: replacement.protocol });
          return structuredClone(this.currentOwnedSlot(copy));
        });
        const shouldMutate = () => !!rotation && canStartRecovery() && this.slotMutationAllowed(rotation)
          && JSON.stringify(this.currentOwnedSlot(rotation)) === JSON.stringify(rotation);
        if (!rotation || !shouldMutate()) {
          this.dependencies.proxyPool.release(replacement.endpoint, true);
          continue;
        }
        const evidence = await this.dependencies.rotateRunningProfile({ slot: structuredClone(rotation), proxyEndpoint: replacement.endpoint,
          proxyProtocol: replacement.protocol, placementProfileNames: this.placementNames(rotation.profileName),
          signal, shouldMutate });
        await this.withStateWriter(async () => {
          if (!shouldMutate()) return;
          await this.transitionUnlocked(rotation, "RUNNING", { proxyMasked: replacement.endpoint,
            ...(evidence ? { browserProcessIdentity: evidence.browserProcessIdentity, localProfileDirectory: evidence.localProfileDirectory } : {}),
            proxyLatencyMs: replacement.latencyMs, proxyFailureCount: 0,
            previousProxyMasked: undefined, pendingProxyMasked: undefined, pendingProxyProtocol: undefined });
          const runtime = this.runtimeProfiles.get(rotation.slot);
          if (runtime?.proxyEndpoint) this.dependencies.proxyPool.release(runtime.proxyEndpoint, false);
          if (runtime) Object.assign(runtime, evidence, { proxyEndpoint: replacement.endpoint });
        });
        continue;
      }
    }
  }

  private reconciliationKey(slot: Pick<AutoCreatePersistedSlot, "slot" | "operationId">): string {
    return `${slot.slot}:${slot.operationId}`;
  }

  /**
   * Reconciliation is deliberately detached from the short scheduler tick.
   * A slow/blocked profile inspection retains only that owner's capacity; it
   * cannot prevent independent proven vacancies from being reserved.
   */
  private scheduleReconciliations(signal: AbortSignal, generation: number): Promise<void>[] {
    const registry = this.registry;
    if (!registry || registry.mode !== "running" || registry.generation !== generation || signal.aborted) return [];
    const started: Promise<void>[] = [];
    for (const copy of [...registry.slots]) {
      if (this.activeSlotTasks.has(copy.slot)) continue;
      const key = this.reconciliationKey(copy);
      if (this.activeReconcileTasks.has(key)) continue;
      const task = this.reconcileSlots(signal, generation, [structuredClone(copy)])
        .catch((error) => { if (!signal.aborted) this.lastError = this.sanitizeError(error); })
        .finally(() => {
          if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
          const current = this.currentOwnedSlot(copy);
          const changed = !current || current.ownerRevision !== copy.ownerRevision || current.state !== copy.state;
          if (this.registry?.mode === "running" && this.registry.generation === generation
            && !signal.aborted && !this.stopRequested && changed) this.setTimer(0);
          this.publish();
        });
      this.activeReconcileTasks.set(key, task);
      started.push(task);
    }
    if (started.length) this.publish();
    return started;
  }

  private async yieldForReadyReconciliations(tasks: Promise<void>[]): Promise<void> {
    if (!tasks.length) return;
    await Promise.race([
      Promise.allSettled(tasks).then(() => undefined),
      new Promise<void>((resolve) => setImmediate(resolve))
    ]);
  }

  // Keep a single durable inbox read, but never hold that read gate while
  // awaiting a receiver. Each owner retains its own Stop drain barrier through
  // the registry commit and durable receipt acknowledgement.
  private readonly reducingNoiOwners = new Set<string>();

  private scheduleNoiCompletions(signal: AbortSignal, generation: number): Promise<void>[] {
    const key = "noi-completion-inbox";
    const existing = this.activeReconcileTasks.get(key);
    if (existing) return [existing];
    if (signal.aborted || this.stopRequested || this.registry?.mode !== "running"
      || this.registry.generation !== generation) return [];
    const runId = this.registry.runId;
    const valid = () => !signal.aborted && !this.stopRequested && !this.pauseRequested
      && this.registry?.mode === "running" && this.registry.runId === runId
      && this.registry.generation === generation && this.controller.signal === signal;
    this.noiCompletionPass = undefined;
    const report = (error: unknown) => { if (valid()) this.lastError = this.sanitizeError(error); };
    const read = Promise.resolve().then(() => this.hydrateDurableCompletions())
      .then(async () => {
        if (!valid()) return;
        this.noiCompletionPass = { runId, generation };
        for (const [slotNumber, completion] of this.completedLogins) {
          if (completion.nextAttemptAt && Date.parse(completion.nextAttemptAt) > this.now()) continue;
          const owner = JSON.stringify([completion.ownerGeneration, completion.operationId]);
          if (this.reducingNoiOwners.has(owner)) continue;
          this.reducingNoiOwners.add(owner);
          const base = "noi-completion-reducer";
          const lane = this.activeReconcileTasks.has(base) ? base + ":" + owner : base;
          const task = Promise.resolve().then(() => {
            if (valid() && this.completedLogins.get(slotNumber) === completion) {
              return this.reduceCompletedLogin(signal, generation, slotNumber, completion);
            }
          }).catch(report).finally(() => {
            this.reducingNoiOwners.delete(owner);
            if (this.activeReconcileTasks.get(lane) === task) this.activeReconcileTasks.delete(lane);
            this.publish();
          });
          this.activeReconcileTasks.set(lane, task);
        }
        this.settledNoiSchedulerTasks.add(read);
        await this.completeNoiRunIfDrained(signal, generation, true);
      })
      .catch(report)
      .finally(() => {
        if (this.activeReconcileTasks.get(key) === read) this.activeReconcileTasks.delete(key);
        this.settledNoiSchedulerTasks.delete(read);
        this.publish();
      });
    this.activeReconcileTasks.set(key, read);
    return [read];
  }

  private async applyCompletedLogins(signal: AbortSignal, generation: number): Promise<void> {
    if (!this.registry || this.registry.mode !== "running" || this.registry.generation !== generation) return;
    await this.hydrateDurableCompletions();
    for (const [slotNumber, completion] of [...this.completedLogins]) {
      await this.reduceCompletedLogin(signal, generation, slotNumber, completion);
    }
  }

  private async reduceCompletedLogin(signal: AbortSignal, generation: number,
    slotNumber: number, completion: CompletedLoginRecord): Promise<void> {
    if (!this.registry || this.registry.mode !== "running" || this.registry.generation !== generation
      || this.completedLogins.get(slotNumber) !== completion) return;
    const clearCompletion = (slotNumber: number, completion: CompletedLoginRecord) => {
      if (this.completedLogins.get(slotNumber) !== completion) return;
      this.completedLogins.delete(slotNumber);
      this.pendingLoginSlots.delete(slotNumber);
    };
    signal.throwIfAborted();
    if (completion.nextAttemptAt && Date.parse(completion.nextAttemptAt) > this.now()) return;
    let slot = this.registry.slots.find((entry) => entry.slot === slotNumber
      && entry.operationId === completion.operationId
      && this.slotOwnerGeneration(entry) === completion.ownerGeneration
      && entry.profileId === completion.profile.profileId
      && entry.accountRuntimeId === completion.accountRuntimeId
      && completion.attemptId === `${entry.operationId}:login:${entry.loginAttempts}`
      && (!entry.accountCorrelationId || !completion.profile.accountCorrelationId
        || entry.accountCorrelationId === completion.profile.accountCorrelationId));
    const account = this.accounts.get(completion.accountRuntimeId);
    if (!slot || !account) {
      if (completion.eventId) await this.controlStore?.markCompletion(completion.eventId, "isolated",
        { reasonCode: "completion_owner_stale" });
      clearCompletion(slotNumber, completion);
      return;
    }
    const staleCompletion = Symbol("stale-completion");
    const currentCompletionSlot = () => this.registry?.slots.find((entry) =>
      this.registry?.mode === "running" && this.registry.generation === generation
      && entry.slot === slotNumber && entry.operationId === completion.operationId
      && this.slotOwnerGeneration(entry) === completion.ownerGeneration
      && entry.profileId === completion.profile.profileId
      && entry.accountRuntimeId === completion.accountRuntimeId
      && completion.attemptId === `${entry.operationId}:login:${entry.loginAttempts}`
      && (!entry.accountCorrelationId || !completion.profile.accountCorrelationId
        || entry.accountCorrelationId === completion.profile.accountCorrelationId)
      && this.accounts.get(completion.accountRuntimeId) === account
      && this.completedLogins.get(slotNumber) === completion);
    const transitionCompletion = (state: AutoCreateProfileState, fields: Partial<AutoCreatePersistedSlot>) =>
      this.withStateWriter(async () => {
        const current = currentCompletionSlot();
        if (!current) throw staleCompletion;
        await this.transitionUnlocked(current, state, fields);
      });
    if (completion.durabilityPending && completion.eventId && this.controlStore) {
      const receivedAt = completion.receivedAt ?? new Date(this.now()).toISOString();
      try {
        const accepted = await this.controlStore.acceptCompletion({
          eventId: completion.eventId,
          owner: { generation: completion.ownerGeneration, operationId: completion.operationId },
          attemptId: completion.attemptId,
          slot: slot.slot,
          profileId: completion.profile.profileId,
          ...(completion.profile.accountCorrelationId || slot.accountCorrelationId
            ? { accountCorrelationId: completion.profile.accountCorrelationId ?? slot.accountCorrelationId } : {}),
          evidence: normalizeEvidence(completion.evidence) ?? classifyEvidence(completion.login), outcome: completion.login,
          status: "pending",
          attempts: 0,
          receivedAt,
          updatedAt: new Date(this.now()).toISOString()
        });
        if (accepted.status === "isolated") {
          await transitionCompletion("STALE_ISOLATED", { lastError: "Completion identity conflict." });
          clearCompletion(slotNumber, completion);
          return;
        }
        completion.durabilityPending = false;
        completion.nextAttemptAt = undefined;
      } catch (error) {
        if (error === staleCompletion) { clearCompletion(slotNumber, completion); return; }
        completion.nextAttemptAt = new Date(this.now() + 1_000).toISOString();
        return;
      }
    }
    try {
      if (!currentCompletionSlot()) throw staleCompletion;
      if (completion.eventId && slot.lastCompletionEventId === completion.eventId) {
        if (slot.accountState) account.state = slot.accountState;
        await this.finishDurableCompletion(completion, slot.completionReceiptId);
        clearCompletion(slotNumber, completion);
        return;
      }
      if (completion.profile.browserProcessIdentity && slot.browserProcessIdentity &&
          completion.profile.browserProcessIdentity !== slot.browserProcessIdentity) throw staleCompletion;
      if ((completion.profile.localProfileDirectory && slot.localProfileDirectory !== completion.profile.localProfileDirectory)
          || (completion.profile.browserProcessIdentity && !slot.browserProcessIdentity)) {
        await transitionCompletion(slot.state, {
          ...(completion.profile.localProfileDirectory ? { localProfileDirectory: completion.profile.localProfileDirectory } : {}),
          ...(completion.profile.browserProcessIdentity ? { browserProcessIdentity: completion.profile.browserProcessIdentity } : {})
        });
        slot = this.registry.slots.find((entry) => entry.slot === slotNumber
          && entry.operationId === completion.operationId
          && this.slotOwnerGeneration(entry) === completion.ownerGeneration);
        if (!slot) throw new Error("Completion owner changed during local directory update.");
      }
      if (!currentCompletionSlot()) throw staleCompletion;
      const hiddenError = completion.message ? this.sanitizeError(completion.message) : undefined;
      let completionReceiptId: string | undefined;
      if (completion.evidence?.outcome === "manual_action_required" && completion.evidence.reasonCode === "email_verification_after_totp") {
        account.state = "reserved";
        await transitionCompletion("CLEANUP_PENDING", { accountState: "reserved", deadlineAt: undefined,
          reviewReason: "email_verification_after_totp", closeReason: "email_verification_after_totp",
          closeInitiator: "completion_reducer", closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
            operationId: completion.operationId }, "STOP"), ...this.completionCommitFields(completion) });
      } else if (successful(completion.login)) {
        const stillPending = async () => {
          if (!completion.eventId || !this.controlStore?.readCompletion) return true;
          const event = await this.controlStore.readCompletion(completion.eventId);
          return !!event && (event.status === "pending" || event.status === "retryable")
            && event.eventId === completion.eventId && event.owner.generation === completion.ownerGeneration
            && event.owner.operationId === completion.operationId && event.profileId === completion.profile.profileId
            && event.attemptId === completion.attemptId && event.outcome === completion.login
            && event.evidence?.confidence !== "conflicting";
        };
        if (completion.evidence?.confidence === "conflicting" || !(await stillPending())) {
          if (completion.eventId) await this.controlStore?.markCompletion(completion.eventId, "isolated",
            { reasonCode: "completion_identity_conflict" });
          await transitionCompletion("STALE_ISOLATED", { lastError: "Completion identity conflict.", deadlineAt: undefined });
          clearCompletion(slotNumber, completion);
          return;
        }
        if (!currentCompletionSlot() || signal.aborted || this.stopRequested || this.pauseRequested) throw staleCompletion;
        const finalization = await this.dependencies.finalizeAccount?.(completion.profile, "success", {
          generation: completion.ownerGeneration, operationId: completion.operationId,
          effectId: autoCreateEffectId({ generation: completion.ownerGeneration,
            operationId: completion.operationId }, "FINALIZE_ASSIGNMENT")
        });
        completionReceiptId = finalization?.receiptId;
        const pending = await stillPending();
        await this.withStateWriter(async () => {
          const current = currentCompletionSlot();
          if (!current || signal.aborted || this.stopRequested || this.pauseRequested) throw staleCompletion;
          // A conflicting report can isolate the event while finalization is in flight.
          // Do not erase the durable conflict or publish an unverified success.
          if (!pending) {
            await this.transitionUnlocked(current, "STALE_ISOLATED", {
              lastError: "Completion identity conflict after finalization.", deadlineAt: undefined,
              completionReceiptId
            });
            throw staleCompletion;
          }
          // Finalization may await another process while this same owner
          // advances to workflow terminal/cleanup. Login success commits its
          // own receipt; it must not rewind that later lifecycle or erase
          // the physical identity captured by cleanup.
          const advanced = Boolean(current.closeIntentId || current.closeReceiptId || current.noiCloseDispatch
              || current.deadlineStopDispatch || current.cleanupStopDispatch || current.cleanupCacheDispatch)
            || ["TERMINAL_SUCCESS", "TERMINAL_FAILURE", "CLEANUP_PENDING", "CLEANING_LOCAL_CACHE",
              "CLOSE_OBSERVED", "STOPPED"].includes(current.state);
          const state = advanced ? current.state : current.workflowLeaseState === "active" ? "WORKFLOW_ACTIVE" : "RUNNING";
          await this.transitionUnlocked(current, state, {
            accountState: "consumed_success", deadlineAt: undefined,
            ...(!advanced ? { proxyFailureCount: 0, offerCheckFailures: 0, lastError: hiddenError } : {}),
            ...this.completionCommitFields(completion, completionReceiptId)
          });
          account.state = "consumed_success";
          if (!advanced) this.lastHealthAt.set(current.slot, this.now());
        });
      } else if (invalid(completion.login)) {
        const finalization = await this.dependencies.finalizeAccount?.(completion.profile, "invalid", {
          generation: completion.ownerGeneration, operationId: completion.operationId,
          effectId: autoCreateEffectId({ generation: completion.ownerGeneration,
            operationId: completion.operationId }, "FINALIZE_ASSIGNMENT")
        });
        completionReceiptId = finalization?.receiptId;
        await transitionCompletion("CLEANUP_PENDING", { accountState: "discarded_invalid",
          deadlineAt: undefined, closeReason: "terminal_invalid", closeInitiator: "completion_reducer",
          closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
            operationId: completion.operationId }, "STOP"), lastError: hiddenError,
          ...this.completionCommitFields(completion, completionReceiptId) });
        account.state = "discarded_invalid";
      } else if (completion.login === "noi_rotation_unconfirmed" && slot.networkMode === "noi") {
        await transitionCompletion("CLEANUP_PENDING", { accountState: "reserved",
          deadlineAt: undefined, reviewReason: "retry_unconfirmed", closeReason: "noi_proxy_not_confirmed",
          closeInitiator: "completion_reducer", closeIntentId: autoCreateEffectId({
            generation: completion.ownerGeneration, operationId: completion.operationId }, "STOP"),
          lastError: "Nối proxy rotation confirmation timed out. Account remains reserved.",
          ...this.completionCommitFields(completion) });
        account.state = "reserved";
      } else if (completion.login === "exhausted") {
        const finalization = await this.dependencies.finalizeAccount?.(completion.profile, "exhausted", {
          generation: completion.ownerGeneration, operationId: completion.operationId,
          effectId: autoCreateEffectId({ generation: completion.ownerGeneration,
            operationId: completion.operationId }, "FINALIZE_ASSIGNMENT")
        });
        completionReceiptId = finalization?.receiptId;
        await transitionCompletion("CLEANUP_PENDING", { accountState: "discarded_exhausted",
          deadlineAt: undefined, closeReason: "terminal_exhausted", closeInitiator: "completion_reducer",
          closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
            operationId: completion.operationId }, "STOP"), lastError: hiddenError,
          ...this.completionCommitFields(completion, completionReceiptId) });
        account.state = "discarded_exhausted";
      } else if (completion.login === "offer_upgrade") {
        const checks = (slot.offerCheckFailures ?? 0) + 1;
        if (checks < AUTO_CREATE_OFFER_UPGRADE_CHECK_LIMIT) {
          await transitionCompletion("PROXY_SUSPECT", { accountState: "reserved",
            offerCheckFailures: checks, reviewReason: undefined, deadlineAt: undefined,
            ...this.completionCommitFields(completion) });
          account.state = "reserved";
        } else {
          const finalization = await this.dependencies.finalizeAccount?.(completion.profile, "exhausted", {
            generation: completion.ownerGeneration, operationId: completion.operationId,
            effectId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "FINALIZE_ASSIGNMENT")
          });
          completionReceiptId = finalization?.receiptId;
          await transitionCompletion("CLEANUP_PENDING", { accountState: "discarded_exhausted",
            offerCheckFailures: checks, reviewReason: undefined, deadlineAt: undefined,
            closeReason: "terminal_exhausted", closeInitiator: "completion_reducer",
            closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "STOP"),
            ...this.completionCommitFields(completion, completionReceiptId) });
          account.state = "discarded_exhausted";
        }
      } else if (["offer_missing", "offer_unconfirmed", "handoff_unconfirmed"].includes(completion.login)) {
        await transitionCompletion("STALE_ISOLATED", { accountState: "reserved",
          reviewReason: completion.login === "handoff_unconfirmed" ? "handoff_unconfirmed" : "offer_unconfirmed",
          deadlineAt: undefined, ...this.completionCommitFields(completion) });
        account.state = "reserved";
      } else if (retryableProxyIssue(completion.login)) {
        if (slot.loginAttempts < this.settings.maxAccountAttempts) {
          await transitionCompletion("PROXY_SUSPECT", { accountState: "reserved",
            proxyFailureCount: Math.max(slot.proxyFailureCount, slot.loginAttempts),
            reviewReason: undefined, deadlineAt: undefined, lastError: hiddenError,
            ...this.completionCommitFields(completion) });
          account.state = "reserved";
          if (slot.proxyMasked) this.dependencies.proxyPool.release(slot.proxyMasked, false);
        } else {
          const finalization = await this.dependencies.finalizeAccount?.(completion.profile, "exhausted", {
            generation: completion.ownerGeneration, operationId: completion.operationId,
            effectId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "FINALIZE_ASSIGNMENT")
          });
          completionReceiptId = finalization?.receiptId;
          await transitionCompletion("CLEANUP_PENDING", { accountState: "discarded_exhausted",
            proxyFailureCount: Math.max(slot.proxyFailureCount, slot.loginAttempts),
            reviewReason: undefined, deadlineAt: undefined, lastError: hiddenError,
            closeReason: "terminal_exhausted", closeInitiator: "completion_reducer",
            closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "STOP"),
            ...this.completionCommitFields(completion, completionReceiptId) });
          account.state = "discarded_exhausted";
        }
      } else if (offerVerificationFinished(completion.login)) {
        await transitionCompletion("CLEANUP_PENDING", { accountState: "discarded_exhausted",
          deadlineAt: undefined, closeReason: "terminal_exhausted",
          closeInitiator: "completion_reducer",
          closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
            operationId: completion.operationId }, "STOP"), lastError: hiddenError,
          ...this.completionCommitFields(completion) });
        account.state = "discarded_exhausted";
      } else {
        // An unknown login can arrive after an independent workflow receipt.
        // Serialize the decision with workflow and cleanup writes so it cannot
        // rewind their phase or remove the only scheduler path to cleanup.
        await this.withStateWriter(async () => {
          const current = currentCompletionSlot();
          if (!current || signal.aborted || this.stopRequested || this.pauseRequested) throw staleCompletion;
          const advanced = Boolean(current.workflowLeaseState || current.closeIntentId || current.closeReceiptId
            || current.noiCloseDispatch || current.deadlineStopDispatch || current.cleanupStopDispatch || current.cleanupCacheDispatch)
            || ["WORKFLOW_ACTIVE", "TERMINAL_SUCCESS", "TERMINAL_FAILURE", "CLEANUP_PENDING",
              "CLEANING_LOCAL_CACHE", "CLOSE_OBSERVED", "STOPPED"].includes(current.state);
          const receipt = this.completionCommitFields(completion);
          if (advanced) {
            await this.transitionUnlocked(current, current.state, receipt);
            return;
          }
          await this.transitionUnlocked(current, "LOGIN_UNCONFIRMED", {
            accountState: "reserved", deadlineAt: undefined, lastError: hiddenError,
            ...(current.networkMode === "noi" && !current.reviewReason ? { reviewReason: "login_unconfirmed" as const } : {}),
            ...receipt
          });
          account.state = "reserved";
        });
      }
      const committedSlot = this.currentOwnedSlot(slot);
      await this.finishDurableCompletion(completion,
        completionReceiptId ?? committedSlot?.completionReceiptId);
      clearCompletion(slotNumber, completion);
    } catch (error) {
      if (error === staleCompletion) { clearCompletion(slotNumber, completion); return; }
      const retryAt = await this.retryDurableCompletion(completion);
      if (!currentCompletionSlot()) { clearCompletion(slotNumber, completion); return; }
      if (retryAt === null) {
        try {
          await transitionCompletion("STALE_ISOLATED", {
            deadlineAt: undefined,
            lastError: "Completion retry budget was exhausted."
          });
        } catch (transitionError) {
          if (transitionError !== staleCompletion) throw transitionError;
        }
        clearCompletion(slotNumber, completion);
      } else {
        completion.nextAttemptAt = retryAt;
      }
      this.lastError = this.sanitizeError(error);
    }
  }

  private runSlotPipeline(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    signal: AbortSignal, generation: number, profile?: AutoCreateProfileHandle): Promise<void> {
    if (this.maxParallelSlotPipelines === 1) return this.executeAccount(slot, account, signal, generation, profile);
    if (this.activeSlotTasks.has(slot.slot)) return this.activeSlotTasks.get(slot.slot)!;
    const task = this.executeAccount(slot, account, signal, generation, profile)
      .catch((error) => { if (!signal.aborted) this.lastError = this.sanitizeError(error); })
      .finally(() => {
        if (this.activeSlotTasks.get(slot.slot) === task) this.activeSlotTasks.delete(slot.slot);
        if (this.registry?.mode === "running" && !this.controller.signal.aborted && !this.stopRequested) this.setTimer(0);
        this.publish();
      });
    this.activeSlotTasks.set(slot.slot, task);
    this.publish();
    return Promise.resolve();
  }

  private async migrateOfferUpgradeRetries(signal: AbortSignal, generation: number): Promise<void> {
    const candidates = (this.registry?.slots ?? []).filter((slot) => ["STALE_ISOLATED", "WORKFLOW_ACTIVE"].includes(slot.state)
      && slot.reviewReason === "offer_upgrade"
      && Boolean(slot.accountRuntimeId && this.accounts.get(slot.accountRuntimeId))
      && !this.activeSlotTasks.has(slot.slot) && !this.activeReconcileTasks.has(this.reconciliationKey(slot)));
    for (const candidate of candidates) {
      if (signal.aborted || this.registry?.mode !== "running" || this.registry.generation !== generation) return;
      if (candidate.workflowLeaseState === "active") {
        if (!candidate.workflowLeaseId || !candidate.profileId) continue;
        const revoked = await this.recordWorkflowEvent({ kind: "OWNER_LOST",
          generation: this.slotOwnerGeneration(candidate), operationId: candidate.operationId,
          profileId: candidate.profileId, workflowLeaseId: candidate.workflowLeaseId,
          revision: (candidate.workflowLeaseRevision ?? 0) + 1 });
        if (!revoked) continue;
      }
      await this.withStateWriter(async () => {
        const current = this.currentOwnedSlot(candidate);
        if (!current || this.registry?.mode !== "running" || this.registry.generation !== generation
          || signal.aborted || !["STALE_ISOLATED", "CLOSE_OBSERVED", "WORKFLOW_ACTIVE"].includes(current.state)
          || current.reviewReason !== "offer_upgrade"
          || current.workflowLeaseState === "active" || current.ownerGeneration !== candidate.ownerGeneration
          || current.profileId !== candidate.profileId) return;
        await this.transitionUnlocked(current, "PROXY_SUSPECT", {
          offerCheckFailures: Math.max(1, current.offerCheckFailures ?? 0),
          reviewReason: undefined, deadlineAt: undefined
        });
      });
    }
  }

  private async startProfileRetries(signal: AbortSignal, generation: number): Promise<number> {
    await this.migrateOfferUpgradeRetries(signal, generation);
    const candidates = (this.registry?.slots ?? []).filter((slot) => slot.state === "PROXY_SUSPECT"
      && (((slot.offerCheckFailures ?? 0) > 0 && (slot.offerCheckFailures ?? 0) < AUTO_CREATE_OFFER_UPGRADE_CHECK_LIMIT)
        || ((slot.offerCheckFailures ?? 0) === 0 && slot.loginAttempts < this.settings.maxAccountAttempts))
      && slot.reviewReason === undefined && slot.workflowLeaseState !== "active"
      && Boolean(slot.accountRuntimeId && slot.profileId && slot.profileName)
      && !this.activeSlotTasks.has(slot.slot) && !this.activeReconcileTasks.has(this.reconciliationKey(slot)));
    let started = 0;
    for (const slot of candidates) {
      if (signal.aborted || this.registry?.mode !== "running" || this.registry.generation !== generation
        || this.activeSlotTasks.size >= this.maxParallelSlotPipelines) break;
      const account = slot.accountRuntimeId ? this.accounts.get(slot.accountRuntimeId) : undefined;
      if (!account || !["queued", "reserved"].includes(account.state)) continue;
      const profile: AutoCreateProfileHandle = {
        name: slot.profileName!, profileId: slot.profileId!, proxyEndpoint: slot.proxyMasked ?? "",
        accountCorrelationId: slot.accountCorrelationId, accountJobId: slot.operationId,
        localProfileDirectory: slot.localProfileDirectory, browserProcessIdentity: slot.browserProcessIdentity
      };
      this.runtimeProfiles.set(slot.slot, profile);
      await this.runSlotPipeline(slot, account, signal, generation, profile);
      started += 1;
    }
    return started;
  }

  private recordAdmissionHold(owner: AutoCreatePersistedSlot, run: number, reason: AutoCreateAdmissionReason): void {
    const prior = this.admissionHold;
    const same = prior?.run === run && isDeepStrictEqual(prior.owner, owner);
    if (same && prior.reason === reason) return;
    this.admissionHold = { owner, run, reason, since: same ? prior.since : this.now() };
    this.diagnose(owner, "SLOT_RETAINED", { stage: "admission", result: "UNKNOWN", reasonCode: reason });
  }

  private async admitOneVacancy(signal: AbortSignal, generation: number): Promise<boolean> {
    const registry = this.registry;
    if (!registry || registry.mode !== "running" || registry.generation !== generation || signal.aborted) return false;
    if (this.activeSlotTasks.size >= this.maxParallelSlotPipelines) return false;
    if (occupiedAutoCreateSlots(registry) >= this.settings.targetSlots) return false;
    if (!this.nextAccount()) return false;
    // A detached owner is not a slot reservation, but if its browser is
    // reopened it must not be invisible to the physical capacity check.
    const detached = structuredClone(registry.detachedNoiOwners ?? []);
    let expiresAt = Infinity;
    let earliest: AutoCreatePersistedSlot | undefined;
    // An unrelated slot commit can replace the registry object while the
    // observation is in flight. Validate the run and all detached witnesses.
    const runId = registry.runId;
    const current = () => !signal.aborted && !this.pauseRequested && !this.stopRequested && !this.retired
      && this.registry?.mode === "running" && this.registry.runId === runId && this.registry.generation === generation
      && isDeepStrictEqual(this.registry.detachedNoiOwners ?? [], detached);
    // Share one fresh Windows inventory within this admission attempt only.
    // Each owner still needs its own Native acknowledgement before expiry.
    const batch = detached.length > 1 && this.dependencies.inspectDetachedProfiles;
    const started = performance.now();
    const evidence = batch ? await batch(structuredClone(detached), signal).catch(() => undefined) : undefined;
    if (!current()) return false;
    const results = await Promise.all(detached.map(async owner => {
      let reason: AutoCreateAdmissionReason = "UNCONFIRMED";
      const report = (value: string) => { reason = safeAdmissionReason(value); };
      let expiry: number | undefined;
      if (!batch) expiry = await this.observeNoiRelease(owner, signal, report);
      else {
        const item = evidence?.get(owner.operationId);
        if (item?.state === "running") report("PROCESS_PRESENT");
        else if (item?.state === "unknown") report(item.reason ?? "UNCONFIRMED");
        else if (item?.state === "stopped" && owner.profileId && owner.networkMode === "noi"
          && this.dependencies.confirmNoiSessionReleased) {
          if (performance.now() - started >= ABSENCE_PROOF_MS) report("STALE_OBSERVATION");
          else if (await this.nativeSessionReleased(owner, signal, started, report)) expiry = started + ABSENCE_PROOF_MS;
        }
      }
      if (!current()) return;
      // Only an already detached owner can take this path. Keep the original
      // lease and the strict active-slot identity checks intact.
      if (expiry === undefined && safeAdmissionReason(reason) === "IDENTITY_CONFLICT"
        && this.dependencies.confirmNoiSessionReleased && this.dependencies.confirmDetachedPidReuse
        && owner.networkMode === "noi" && owner.profileId) {
        const reused = await this.dependencies.confirmDetachedPidReuse(structuredClone(owner), signal).catch(() => false);
        if (!current()) return;
        if (reused === true) {
          const absentAt = performance.now();
          this.diagnose(owner, "INVENTORY_RETRIED", { stage: "admission", reasonCode: "PID_REUSED" });
          if (await this.nativeSessionReleased(owner, signal, absentAt, report)) expiry = absentAt + ABSENCE_PROOF_MS;
          if (!current()) return;
        }
      }
      return {owner, expiry, reason};
    }));
    if (!current()) return false;
    for (const result of results) {
      if (!result) return false;
      const {owner, expiry, reason} = result;
      if (expiry === undefined) {
        this.recordAdmissionHold(owner, generation, reason);
        return false;
      }
      if (expiry < expiresAt) { earliest = owner; expiresAt = expiry; }
    }
    const admissionCurrent = () => performance.now() <= expiresAt && current();
    const reservation = await this.reserveSlotAndPersist(generation, signal, admissionCurrent);
    if (!reservation) {
      if (earliest && current() && performance.now() > expiresAt) this.recordAdmissionHold(earliest, generation, "STALE_OBSERVATION");
      return false;
    }
    const prior = this.admissionHold;
    this.admissionHold = undefined;
    if (prior?.run === generation) this.diagnose(prior.owner, "ADMISSION_RESUMED", {
      stage: "admission", result: "COMMITTED", reasonCode: prior.reason, totalElapsedMs: Math.max(0, this.now() - prior.since)
    });
    const { slot, account } = reservation;
    await this.runSlotPipeline(slot, account, signal, generation);
    return true;
  }

  private async admitVacancies(signal: AbortSignal, generation: number): Promise<number> {
    if (this.experimentalNoiMode && this.dependencies.noiTransportAvailable === false) return 0;
    if (this.maxParallelSlotPipelines === 1) {
      return await this.admitOneVacancy(signal, generation) ? 1 : 0;
    }
    let admitted = 0;
    while (await this.admitOneVacancy(signal, generation)) {
      admitted += 1;
      if (this.experimentalNoiMode && this.dependencies.noiTransportAvailable === false) break;
    }
    return admitted;
  }

  /** Detached-owner inventory can outlive a scheduler tick. Serialize the
   * entire admission attempt, including its durable reservation and dispatch,
   * while allowing later ticks to process unrelated owner cleanup. */
  private scheduleNoiAdmission(signal: AbortSignal, generation: number): Promise<void>[] {
    const key = "noi-admission";
    const existing = this.activeReconcileTasks.get(key);
    if (existing) return [existing];
    if (signal.aborted || this.stopRequested || this.registry?.mode !== "running"
      || this.registry.generation !== generation) return [];
    const task = Promise.resolve().then(() => this.admitVacancies(signal, generation))
      .then(async () => {
        this.settledNoiSchedulerTasks.add(task);
        await this.completeNoiRunIfDrained(signal, generation, true);
      })
      .catch(error => { if (!signal.aborted) this.lastError = this.sanitizeError(error); })
      .finally(() => {
        if (this.activeReconcileTasks.get(key) === task) this.activeReconcileTasks.delete(key);
        this.settledNoiSchedulerTasks.delete(task);
        // No immediate self-retry when an inventory result remains unknown.
        // Slot pipeline completion already requests a tick after real work.
        this.publish();
      });
    this.activeReconcileTasks.set(key, task);
    return [task];
  }

  /** A delayed empty inbox must be able to finish a run between ticks. Keep
   * settlement/drain writes in the Stop barrier, but exclude only already
   * settled scheduler work from its own drain predicate. Failed or superseded
   * inbox reads never provide evidence for this transition. */
  private completeNoiRunIfDrained(signal: AbortSignal, generation: number, allowSettledTasks = false): Promise<boolean> {
    const pass = this.noiCompletionPass;
    const allowed = () => !!pass && this.noiCompletionPass === pass
      && this.registry?.runId === pass.runId && pass.generation === generation
      && !this.pendingNoiProxies.size && !this.lateCreations.size && !this.stoppedCompletions.size
      && !this.pauseRequested && !this.stopRequested && !this.retired;
    return this.completeRunIfDrained(signal, generation, allowSettledTasks, allowed);
  }

  private async completeRunIfDrained(signal: AbortSignal, generation: number,
    allowSettledNoiTasks = false, allowed: () => boolean = () => true): Promise<boolean> {
    const hasReconcileWork = () => [...this.activeReconcileTasks.values()]
      .some(task => !allowSettledNoiTasks || !this.settledNoiSchedulerTasks.has(task));
    if (signal.aborted || !allowed() || this.nextAccount() || this.activeSlotTasks.size > 0
      || hasReconcileWork() || this.pendingLoginTasks.size > 0
      || this.completedLogins.size > 0 || this.pendingLoginSlots.size > 0) return false;
    return this.withStateWriter(async () => {
      const registry = this.registry;
      if (!registry || registry.mode !== "running" || registry.generation !== generation
        || signal.aborted || !allowed() || registry.slots.length > 0 || this.nextAccount()
        || this.activeSlotTasks.size > 0 || hasReconcileWork()
        || this.pendingLoginTasks.size > 0 || this.completedLogins.size > 0
        || this.pendingLoginSlots.size > 0) return false;
      const before = structuredClone(registry);
      registry.mode = "stopped";
      registry.updatedAt = new Date(this.now()).toISOString();
      try { await this.persistUnlocked(`complete-${registry.runId}`); }
      catch (error) { this.registry = before; throw error; }
      return true;
    });
  }

  private async runTick(): Promise<void> {
    const initial = await this.ensureRegistry();
    if (this.pauseRequested || initial.mode !== "running") return;
    // Fail closed even if a running Nối registry is supplied by a future or
    // incompatible producer; no old pool, stop/restart or login effects.
    if (initial.slots.some((slot) => slot.networkMode === "noi") && !this.experimentalNoiMode) return;
    const generation = initial.generation;
    const signal = this.controller.signal;
    this.scheduleDiscardClosedProfiles(signal);
    try {
      if (this.experimentalNoiMode) {
        await this.yieldForReadyReconciliations(this.scheduleNoiCompletions(signal, generation));
        await this.yieldForReadyReconciliations(this.scheduleNoiLoginDeadlines(signal, generation));
        this.scheduleNoiTerminalSuccessRecovery(signal, generation);
        this.scheduleNoiExpiryChecks(signal, generation);
        this.scheduleNoiCleanups(signal, generation);
        this.scheduleNoiProxyStatuses(signal, generation);
        this.scheduleNoiClosedObservations(signal, generation);
        await this.yieldForReadyReconciliations(this.scheduleNoiAdmission(signal, generation));
        await this.completeNoiRunIfDrained(signal, generation);
        return;
      }
      await this.applyCompletedLogins(signal, generation);
      await this.startProfileRetries(signal, generation);
      // Give already-ready owner observations one event-loop turn so placement
      // and cleanup use fresh state. A blocked observation is never awaited
      // beyond that turn and therefore cannot keep proven vacancies empty.
      const reconciliations = this.scheduleReconciliations(signal, generation);
      await this.yieldForReadyReconciliations(reconciliations);
      const admittedBeforeReconcile = await this.admitVacancies(signal, generation);
      const registry = this.registry!;
      if (this.pauseRequested || registry.mode !== "running" || registry.generation !== generation) return;
      const recoverySlot = registry.slots.find((slot) => slot.accountRuntimeId
        && slot.profileId && slot.profileName && !["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN", "STARTING", "START_UNKNOWN", "PROXY_SUSPECT",
          "LOGIN_UNCONFIRMED", "PROFILE_CLOSED_GRACE", "RUNNING", "WORKFLOW_ACTIVE", "TERMINAL_SUCCESS",
          "TERMINAL_FAILURE", "CLOSE_OBSERVED", "STALE_ISOLATED", "CLEANUP_PENDING", "CLEANING_LOCAL_CACHE"].includes(slot.state)
        && !this.activeReconcileTasks.has(this.reconciliationKey(slot))
        && !(slot.state === "LOGIN_PENDING" && this.pendingLoginSlots.has(slot.slot))
        && ["queued", "reserved"].includes(this.accounts.get(slot.accountRuntimeId)?.state ?? ""));
      if (recoverySlot) {
        const account = this.accounts.get(recoverySlot.accountRuntimeId!)!;
        const profile: AutoCreateProfileHandle = {
          name: recoverySlot.profileName!, profileId: recoverySlot.profileId!,
          proxyEndpoint: recoverySlot.proxyMasked ?? "",
          accountCorrelationId: recoverySlot.accountCorrelationId,
          accountJobId: recoverySlot.operationId,
          localProfileDirectory: recoverySlot.localProfileDirectory, browserProcessIdentity: recoverySlot.browserProcessIdentity
        };
        this.runtimeProfiles.set(recoverySlot.slot, profile);
        await this.runSlotPipeline(recoverySlot, account, signal, generation, profile);
      }
      if (this.maxParallelSlotPipelines > 1 || admittedBeforeReconcile === 0) {
        await this.admitVacancies(signal, generation);
      }
      await this.completeRunIfDrained(signal, generation);
    } catch (error) {
      if (!signal.aborted) this.lastError = this.sanitizeError(error);
    } finally {
      const registry = this.registry;
      if (registry?.mode === "running" && !this.controller.signal.aborted && !this.stopRequested) this.setTimer(1000);
    }
  }
}
