import { randomUUID } from "node:crypto";
import { parseChatGptAccountLines } from "./chatgptAccountParser.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { readAutoCreateRegistry, writeAutoCreateRegistry } from "./autoCreateRegistry.js";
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
import { AUTO_CREATE_MAX_SLOTS, AUTO_CREATE_PROFILE_ID } from "./autoCreateTypes.js";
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
  | "offer_unconfirmed"
  | "proxy_or_page_slow"
  | "invalid_credentials"
  | "invalid_totp"
  | "unknown"
  | "failed";

type AutoCreateCompletionOutcome = Exclude<AutoCreateLoginOutcome, "pending"> | "exhausted";

const AUTO_CREATE_PRE_EFFECT_STATES = new Set<AutoCreateProfileState>([
  "ACCOUNT_QUEUED", "PROXY_POOL_LOADING", "PROXY_MEASURING", "PROXY_SELECTED", "CREATE_INTENT", "CREATING"
]);

export interface AutoCreateProfileHandle extends CreatedProfileSummary {
  name: string;
  profileId: string;
  proxyEndpoint: string;
  accountCorrelationId?: string;
  accountJobId?: string;
  localProfileDirectory?: string;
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
      requiresLoginRetry?: boolean };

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
  profile: AutoCreateProfileHandle;
  login: AutoCreateLoginOutcome;
  accountCorrelationId?: string;
  message?: string;
  completion?: Promise<{ login: Exclude<AutoCreateLoginOutcome, "pending">; message?: string }>;
}

export interface AutoCreateSupervisorDependencies {
  proxyPool: AutoCreateProxyPool;
  createProfile(input: {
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
  inspectProfile(slot: AutoCreatePersistedSlot, signal: AbortSignal): Promise<"running" | "stopped" | "unknown">;
  inspectPhysicalProfile?: (slot: AutoCreatePersistedSlot, signal: AbortSignal) =>
    Promise<"running" | "stopped" | "unknown">;
  healthCheck(slot: AutoCreatePersistedSlot, signal: AbortSignal): Promise<number | null>;
  rotateRunningProfile(input: {
    slot: AutoCreatePersistedSlot;
    proxyEndpoint: string;
    proxyProtocol: "socks5" | "http";
    placementProfileNames: string[];
    signal: AbortSignal;
    shouldMutate?: () => boolean;
  }): Promise<void>;
  recoverInterruptedProfile?: (slot: AutoCreatePersistedSlot, placementProfileNames: string[], signal: AbortSignal,
    shouldMutate?: () => boolean) => Promise<string | undefined>;
  stopOwnedProfile(slot: AutoCreatePersistedSlot, signal: AbortSignal, shouldMutate?: () => boolean): Promise<void>;
  deleteProfileCache(slot: AutoCreatePersistedSlot, signal: AbortSignal, shouldMutate?: () => boolean): Promise<void>;
  finalizeAccount?: (profile: AutoCreateProfileHandle, outcome: "success" | "invalid" | "exhausted",
    context?: { generation: number; operationId: string; effectId: string }) => Promise<void | { receiptId: string }>;
  finalizeUnconfirmedAccount?: (slot: AutoCreatePersistedSlot,
    context: { generation: number; operationId: string; effectId: string }) => Promise<void | { receiptId: string }>;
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
export const AUTO_CREATE_SLOT_MAX_AGE_MS = 20 * 60_000;

interface CompletedLoginRecord {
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
  private registryReady: Promise<AutoCreateRegistry> | undefined;
  private settings = normalizeAutoCreateSettings();
  private readonly accounts = new Map<string, AutoCreateAccountRuntime>();
  private accountOrder: string[] = [];
  private readonly runtimeProfiles = new Map<number, AutoCreateProfileHandle>();
  private readonly lastHealthAt = new Map<number, number>();
  private readonly completedLogins = new Map<number, CompletedLoginRecord>();
  private readonly lateCreations = new Map<string, AutoCreateProfileExecutionResult>();
  private readonly pendingLoginSlots = new Set<number>();
  private readonly pendingLoginTasks = new Set<Promise<void>>();
  private readonly activeSlotTasks = new Map<number, Promise<void>>();
  private readonly activeReconcileTasks = new Map<string, Promise<void>>();
  private currentTick: Promise<void> | undefined;
  private timer: unknown;
  private controller = new AbortController();
  private busy = false;
  private lastError = "";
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

  private async ensureRegistry(): Promise<AutoCreateRegistry> {
    if (this.registry) return this.registry;
    if (this.registryReady) return this.registryReady;
    const loading = (async () => {
      let loaded = await this.loadRegistry();
      if (this.controlStore) {
        let changed = false;
        for (const slot of loaded.slots) {
          if (!slot.profileId) continue;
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
        if (changed) loaded = await this.saveRegistry(loaded, "workflow-lease-reconcile");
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

  private async removeSlotAndPersist(slot: Pick<AutoCreatePersistedSlot, "slot" | "operationId">,
    operationId: string, signal?: AbortSignal, expectedGeneration = this.registry?.generation): Promise<boolean> {
    const owner = this.currentOwnedSlot(slot);
    if (!owner || expectedGeneration !== this.registry?.generation || signal?.aborted
      || !this.slotMutationAllowed(owner)) return false;
    const witness = structuredClone(owner);
    if (witness.profileId || witness.profileName) {
      if (!signal || !witness.profileId) return false;
      // Do not hold the writer during process inventory. Revalidate this exact persisted
      // owner after the read and abandon the proof if another write is already queued.
      const writerBeforeProbe = this.stateWriter;
      await writerBeforeProbe;
      if (this.stateWriter !== writerBeforeProbe || signal.aborted
        || this.registry?.generation !== expectedGeneration) return false;
      const absent = await (this.dependencies.inspectPhysicalProfile
        ? this.dependencies.inspectPhysicalProfile(witness, signal)
        : this.dependencies.inspectProfile(witness, signal)).catch(() => "unknown");
      if (absent !== "stopped" || this.stateWriter !== writerBeforeProbe) return false;
    }
    return this.withStateWriter(async () => {
      const registry = this.registry;
      const current = this.currentOwnedSlot(slot);
      if (!registry || !current || signal?.aborted || registry.generation !== expectedGeneration
        || !this.slotMutationAllowed(current)
        || current.ownerGeneration !== witness.ownerGeneration || current.ownerRevision !== witness.ownerRevision
        || current.profileId !== witness.profileId || current.profileName !== witness.profileName) return false;
      const before = structuredClone(registry);
      removeAutoCreateSlot(registry, slot.slot, slot.operationId, new Date(this.now()).toISOString());
      try { await this.persistUnlocked(operationId); }
      catch (error) { this.registry = before; throw error; }
      return true;
    });
  }

  /**
   * A 20-minute owner without a complete profile identity cannot be stopped
   * safely, but it must not retain scheduler capacity forever. Remove only the
   * exact persisted owner observed by this reconciliation pass. Late callbacks
   * are fenced by generation, operationId and owner revision.
   */
  private async releaseExpiredUnidentifiedSlotAndPersist(slot: AutoCreatePersistedSlot,
    operationId: string, signal: AbortSignal, expectedGeneration: number): Promise<boolean> {
    return this.withStateWriter(async () => {
      const registry = this.registry;
      const current = this.currentOwnedSlot(slot);
      if (!registry || !current || signal.aborted || registry.mode !== "running"
        || registry.generation !== expectedGeneration || (current.profileId && current.profileName)
        || current.ownerGeneration !== slot.ownerGeneration || current.ownerRevision !== slot.ownerRevision) return false;
      const before = structuredClone(registry);
      removeAutoCreateSlot(registry, slot.slot, slot.operationId, new Date(this.now()).toISOString());
      try { await this.persistUnlocked(operationId); }
      catch (error) { this.registry = before; throw error; }
      return true;
    });
  }

  private async reserveSlotAndPersist(expectedGeneration: number, signal: AbortSignal): Promise<{
    slot: AutoCreatePersistedSlot; account: AutoCreateAccountRuntime;
  } | null> {
    return this.withStateWriter(async () => {
      if (!this.registry || this.registry.mode !== "running" || this.registry.generation !== expectedGeneration
        || signal.aborted || this.stopRequested) return null;
      const account = this.accountOrder.map(id => this.accounts.get(id)).find(entry => entry?.state === "queued"
        && !this.registry!.slots.some(owner => owner.accountRuntimeId === entry.correlationId));
      if (!account) return null;
      const before = structuredClone(this.registry);
      const slot = reserveAutoCreateSlot(this.registry, new Date(this.now()).toISOString());
      if (slot) {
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
      return slot ? { slot, account } : null;
    });
  }

  private publish(): void {
    this.dependencies.onSnapshot?.(this.snapshot());
  }

  private setTimer(delayMs = 1000): void {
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

  private currentOwnedSlot(slot: Pick<AutoCreatePersistedSlot, "slot" | "operationId">): AutoCreatePersistedSlot | undefined {
    return this.registry?.slots.find((entry) => entry.slot === slot.slot && entry.operationId === slot.operationId);
  }

  private slotMutationAllowed(slot: Pick<AutoCreatePersistedSlot, "slot" | "operationId">): boolean {
    const current = this.currentOwnedSlot(slot);
    return Boolean(current) && current?.workflowLeaseState !== "active";
  }

  private async cleanupTerminalSlot(slot: AutoCreatePersistedSlot, signal: AbortSignal,
    endpoint?: string): Promise<void> {
    const generation = this.registry?.generation;
    const shouldMutate = () => !signal.aborted && this.registry?.generation === generation
      && this.slotMutationAllowed(slot);
    if (!shouldMutate()) return;
    let current = this.currentOwnedSlot(slot);
    if (!current) return;
    if (!current?.closeReceiptId) {
      await this.dependencies.stopOwnedProfile(current, signal, shouldMutate);
      if (!shouldMutate()) return;
      await this.transition(current, "CLEANUP_PENDING", {
        closeReceiptId: autoCreateEffectId({ generation: this.slotOwnerGeneration(slot),
          operationId: slot.operationId }, "STOP_RECEIPT")
      });
      current = this.currentOwnedSlot(slot);
      if (!current) return;
    }
    if (this.settings.cleanupLocalCache) await this.dependencies.deleteProfileCache(current, signal, shouldMutate);
    if (await this.removeSlotAndPersist(slot, `${slot.operationId}-terminal-cleanup`, signal, generation)) {
      if (endpoint) this.dependencies.proxyPool.release(endpoint, false);
      if (!this.registry?.slots.some((entry) => entry.slot === slot.slot)) this.runtimeProfiles.delete(slot.slot);
    }
  }

  private slotExceededMaximumAge(slot: AutoCreatePersistedSlot): boolean {
    const createdAt = Date.parse(slot.createdAt);
    return Number.isFinite(createdAt) && this.now() - createdAt >= AUTO_CREATE_SLOT_MAX_AGE_MS;
  }

  /** Stop and release an exact owner after the hard 20-minute slot lifetime. */
  private async expireOwnedSlot(copy: AutoCreatePersistedSlot, signal: AbortSignal,
    generation: number): Promise<boolean> {
    if (!this.slotExceededMaximumAge(copy)) return false;
    let current = this.currentOwnedSlot(copy);
    if (!current) return true;
    if (!current.profileId || !current.profileName) {
      const account = current.accountRuntimeId ? this.accounts.get(current.accountRuntimeId) : undefined;
      const endpoints = new Set([current.proxyMasked, current.previousProxyMasked, current.pendingProxyMasked]
        .filter((endpoint): endpoint is string => Boolean(endpoint)));
      if (current.accountCorrelationId) {
        await this.dependencies.finalizeUnconfirmedAccount?.(current, {
          generation: this.slotOwnerGeneration(current), operationId: current.operationId,
          effectId: autoCreateEffectId({ generation: this.slotOwnerGeneration(current),
            operationId: current.operationId }, "FINALIZE_UNCONFIRMED_ASSIGNMENT")
        });
      }
      const removed = await this.releaseExpiredUnidentifiedSlotAndPersist(current,
        `${current.operationId}-expired-unidentified-release`, signal, generation);
      if (removed) {
        if (account) account.state = "discarded_exhausted";
        for (const endpoint of endpoints) this.dependencies.proxyPool.release(endpoint, false);
        this.pendingLoginSlots.delete(current.slot);
        this.completedLogins.delete(current.slot);
        this.lateCreations.delete(current.operationId);
        this.runtimeProfiles.delete(current.slot);
      }
      return true;
    }
    if (current.workflowLeaseState === "active") {
      if (!current.workflowLeaseId) return true;
      const revoked = await this.recordWorkflowEvent({ kind: "OWNER_LOST",
        generation: this.slotOwnerGeneration(current), operationId: current.operationId,
        profileId: current.profileId, workflowLeaseId: current.workflowLeaseId,
        revision: (current.workflowLeaseRevision ?? 0) + 1 });
      if (!revoked) return true;
      current = this.currentOwnedSlot(copy);
      if (!current) return true;
    }
    let committed = false;
    await this.withStateWriter(async () => {
      const latest = this.currentOwnedSlot(copy);
      if (!latest || this.registry?.mode !== "running" || this.registry.generation !== generation || signal.aborted
        || latest.workflowLeaseState === "active" || latest.profileId !== current?.profileId
        || latest.ownerGeneration !== copy.ownerGeneration) return;
      if (latest.state !== "CLEANUP_PENDING") {
        await this.transitionUnlocked(latest, "CLEANUP_PENDING", {
          accountState: "discarded_exhausted", reviewReason: undefined, deadlineAt: undefined,
          closeReason: "slot_expired", closeInitiator: "slot_deadline",
          cleanupIntentAt: new Date(this.now()).toISOString(),
          closeIntentId: autoCreateEffectId({ generation: this.slotOwnerGeneration(latest),
            operationId: latest.operationId }, "SLOT_EXPIRY_STOP")
        });
      }
      committed = true;
    });
    if (!committed) return true;
    const account = current.accountRuntimeId ? this.accounts.get(current.accountRuntimeId) : undefined;
    if (account) account.state = "discarded_exhausted";
    current = this.currentOwnedSlot(copy);
    if (current) await this.cleanupTerminalSlot(current, signal,
      this.runtimeProfiles.get(current.slot)?.proxyEndpoint ?? current.proxyMasked);
    return true;
  }

  private async acceptCompletedLogin(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    profile: AutoCreateProfileHandle, completion: {
      login: AutoCreateCompletionOutcome;
      message?: string;
    }, attempt: number): Promise<void> {
    if (!this.registry?.slots.some((entry) => entry.slot === slot.slot && entry.operationId === slot.operationId)) return;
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
      receivedAt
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
        outcome: completion.login
      } satisfies Omit<AutoCreateDurableCompletion,
        "eventId" | "status" | "attempts" | "receivedAt" | "updatedAt">;
      eventId = autoCreateCompletionEventId(base);
      Object.assign(record, { eventId, durabilityPending: true });
      this.completedLogins.set(slot.slot, record);
      try {
        const accepted = await this.controlStore.acceptCompletion({ ...base, eventId, status: "pending", attempts: 0,
          receivedAt, updatedAt: receivedAt });
        if (accepted.status === "isolated") {
          await this.transition(slot, "STALE_ISOLATED", { lastError: "Completion identity conflict." });
          this.completedLogins.delete(slot.slot);
          return;
        }
        record.durabilityPending = false;
      } catch {
        record.nextAttemptAt = new Date(this.now() + 1_000).toISOString();
        if (this.registry?.mode === "running") this.setTimer(1_000);
        return;
      }
    }
    this.completedLogins.set(slot.slot, { ...record, ...(eventId ? { eventId } : {}) });
    if (this.registry?.mode === "running") this.setTimer(0);
  }

  private async hydrateDurableCompletions(): Promise<void> {
    if (!this.controlStore || !this.registry) return;
    const events = await this.controlStore.pendingCompletions();
    for (const event of events) {
      const slot = this.registry.slots.find((entry) => entry.slot === event.slot
        && entry.operationId === event.owner.operationId && this.slotOwnerGeneration(entry) === event.owner.generation
        && entry.profileId === event.profileId);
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
        login: event.outcome,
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
    if (!completion.eventId) return {};
    return {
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

  async recordWorkflowEvent(event: AutoCreateWorkflowEvent): Promise<boolean> {
    await this.ensureRegistry();
    return this.withStateWriter(async () => {
      const registry = this.registry;
      const slot = registry?.slots.find((entry) => entry.operationId === event.operationId
        && entry.profileId === event.profileId && this.slotOwnerGeneration(entry) === event.generation);
      if (!registry || !slot || !event.workflowLeaseId || event.revision < 1) return false;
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
      const recorded = await this.controlStore?.recordWorkflowLease(lease) ?? lease;
      if (recorded.leaseId !== lease.leaseId || recorded.revision !== lease.revision
        || recorded.state !== lease.state || recorded.owner.generation !== lease.owner.generation
        || recorded.owner.operationId !== lease.owner.operationId || recorded.profileId !== lease.profileId
        || (lease.terminalReceiptId !== undefined && recorded.terminalReceiptId !== lease.terminalReceiptId)) return false;
      const targetState = state === "active" ? "WORKFLOW_ACTIVE"
        : state === "terminal_success" ? "TERMINAL_SUCCESS"
          : state === "terminal_failure" ? "TERMINAL_FAILURE" : "CLOSE_OBSERVED";
      try {
        await this.transitionUnlocked(slot, targetState, {
          workflowLeaseId: event.workflowLeaseId,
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

  private async resolveWorkflowOwner(profileId: string, profileName?: string): Promise<AutoCreatePersistedSlot | null> {
    const registry = await this.ensureRegistry();
    const bound = registry.slots.find((entry) => entry.profileId === profileId && autoCreateStateOccupiesSlot(entry.state));
    if (bound) return bound;
    if (!profileName || !AUTO_CREATE_PROFILE_ID.test(profileId) || registry.mode !== "running"
      || this.controller.signal.aborted || !this.dependencies.recoverCreatedProfile) return null;

    // A helper can reach the authenticated offer surface just after GoLogin
    // confirms Create but before the normal completion gate persists the ID.
    // Recover only one exact named owner; unnamed or duplicate candidates stay
    // isolated because they cannot prove which account owns this browser.
    const candidates = registry.slots.filter((entry) => autoCreateStateOccupiesSlot(entry.state)
      && ["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN", "STARTING"].includes(entry.state)
      && entry.profileName === profileName && (entry.profileId === undefined || entry.profileId === profileId));
    if (candidates.length !== 1) return null;
    const candidate = { ...candidates[0]! };
    const generation = this.slotOwnerGeneration(candidate);
    const proof = await this.dependencies.recoverCreatedProfile(candidate, this.controller.signal).catch(() => undefined);
    if (proof?.status !== "confirmed" || proof.name !== profileName || proof.profileId !== profileId) return null;

    return this.withStateWriter(async () => {
      const currentRegistry = this.registry;
      if (!currentRegistry || currentRegistry.mode !== "running" || currentRegistry.generation !== registry.generation
        || this.controller.signal.aborted) return null;
      const current = currentRegistry.slots.find((entry) => entry.slot === candidate.slot
        && entry.operationId === candidate.operationId && this.slotOwnerGeneration(entry) === generation);
      if (!current || !autoCreateStateOccupiesSlot(current.state)
        || !["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN", "STARTING"].includes(current.state)
        || current.profileName !== profileName || (current.profileId !== undefined && current.profileId !== profileId)
        || currentRegistry.slots.some((entry) => entry !== current && entry.profileId === profileId)) return null;
      await this.transitionUnlocked(current, "STARTING", {
        profileName, profileId, lastError: undefined,
        ...(proof.localProfileDirectory ? { localProfileDirectory: proof.localProfileDirectory } : {})
      });
      return this.registry?.slots.find((entry) => entry.slot === candidate.slot
        && entry.operationId === candidate.operationId) ?? null;
    });
  }

  async markWorkflowStarted(profileId: string, profileName?: string): Promise<string | null> {
    const slot = await this.resolveWorkflowOwner(profileId, profileName);
    if (!slot) return null;
    const leaseId = slot.workflowLeaseId ?? randomUUID();
    const accepted = await this.recordWorkflowEvent({ kind: "WORKFLOW_STARTED",
      generation: this.slotOwnerGeneration(slot), operationId: slot.operationId, profileId,
      workflowLeaseId: leaseId, revision: (slot.workflowLeaseRevision ?? 0) + 1 });
    return accepted ? leaseId : null;
  }

  async markWorkflowTerminal(profileId: string, success: boolean, receiptId: string): Promise<{
    operationId: string;
    workflowLeaseId: string;
  } | null> {
    const registry = await this.ensureRegistry();
    const slot = registry.slots.find((entry) => entry.profileId === profileId && autoCreateStateOccupiesSlot(entry.state));
    if (!slot) return null;
    const workflowLeaseId = slot.workflowLeaseId ?? randomUUID();
    const accepted = await this.recordWorkflowEvent({ kind: success ? "TERMINAL_SUCCESS" : "TERMINAL_FAILURE",
      generation: this.slotOwnerGeneration(slot), operationId: slot.operationId, profileId,
      workflowLeaseId, revision: (slot.workflowLeaseRevision ?? 0) + 1, receiptId });
    return accepted ? { operationId: slot.operationId, workflowLeaseId } : null;
  }

  async queueWorkflowCleanup(profileId: string, operationId: string, workflowLeaseId: string): Promise<boolean> {
    await this.ensureRegistry();
    const queued = await this.withStateWriter(async () => {
      const slot = this.registry?.slots.find((entry) => entry.profileId === profileId
        && entry.operationId === operationId && entry.workflowLeaseId === workflowLeaseId);
      if (!slot || !["terminal_success", "terminal_failure"].includes(slot.workflowLeaseState ?? "")) return false;
      if (slot.state === "CLEANUP_PENDING") return true;
      await this.transitionUnlocked(slot, "CLEANUP_PENDING", {
        closeReason: slot.workflowLeaseState === "terminal_success" ? "terminal_success" : "terminal_failure",
        closeInitiator: "workflow_terminal",
        cleanupIntentAt: new Date(this.now()).toISOString(),
        closeIntentId: autoCreateEffectId({ generation: this.slotOwnerGeneration(slot),
          operationId: slot.operationId }, "STOP_INTENT")
      });
      return true;
    });
    if (queued && this.registry?.mode === "running" && !this.controller.signal.aborted && !this.stopRequested) {
      this.setTimer(0);
    }
    return queued;
  }

  workflowTerminalMutationAllowed(profileId: string, operationId: string, workflowLeaseId: string): boolean {
    const slot = this.registry?.slots.find((entry) => entry.profileId === profileId && entry.operationId === operationId);
    return Boolean(slot && slot.workflowLeaseId === workflowLeaseId
      && (slot.workflowLeaseState === "terminal_success" || slot.workflowLeaseState === "terminal_failure"));
  }

  async start(request: AutoCreateStartRequest): Promise<AutoCreateSnapshot> {
    if (this.stopRequested) {
      throw new Error("Auto Create Stop is not yet durably confirmed. [AC_START_STOP_UNCONFIRMED]");
    }
    if (this.safetyV2) await this.dependencies.prepareSafetyV2?.().catch(() => {
      throw new Error("Unable to prepare Auto Create safety migration. [AC_START_SAFETY_MIGRATION]");
    });
    const parsed = (() => {
      try { return parseChatGptAccountLines(request.accountsText, { allowAccountReuse: false }); }
      catch { throw new Error("Auto Create could not parse the input. [AC_START_INPUT]"); }
    })();
    if (!parsed.length) throw new Error("Auto Create requires at least one account. [AC_START_INPUT]");
    if (this.currentTick) throw new Error("Auto Create is finishing an existing operation; try Start again after it settles. [AC_START_BUSY]");
    this.scrubAccounts();
    this.settings = normalizeAutoCreateSettings(request.settings);
    this.dependencies.proxyPool.configure({ batchSize: this.settings.proxyBatchSize,
      maxLatencyMs: this.settings.maxLatencyMs, protocol: this.settings.proxyProtocol,
      source: this.settings.proxySource, trustSourceApiUrl: this.settings.trustSourceApiUrl });
    this.controller = new AbortController();
    const registry = await this.ensureRegistry().catch(() => {
      throw new Error("Unable to load the Auto Create state. [AC_START_STATE_READ]");
    });
    return this.withStateWriter(async () => {
    const startSnapshot = structuredClone(registry);
    const reclaimedEndpoints = new Set<string>();
    const signal = this.controller.signal;
    const generation = registry.generation;
    const ensureCurrentStart = () => {
      signal.throwIfAborted();
      if (this.controller.signal !== signal || this.registry !== registry || registry.generation !== generation) {
        throw new Error("Auto Create start was superseded. [AC_START_BUSY]");
      }
    };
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
      return { slot, profileId: proof.profileId, localProfileDirectory: proof.localProfileDirectory };
    };
    for (const account of parsed) {
      const assignment = await this.dependencies.resolveAccountAssignment?.(account)
        .catch(() => { throw new Error("Unable to verify the saved assignment. [AC_START_ASSIGNMENT_READ]"); }) ?? null;
      ensureCurrentStart();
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
      if (assignment && owned && assignment.result === "success") {
        if (binding) {
          const id = randomUUID();
          this.accounts.set(id, { correlationId: id, account, state: "consumed_success", attempts: owned.loginAttempts });
          this.accountOrder.push(id);
          const reboundState = ["PROFILE_CLOSED_GRACE", "CREATE_UNKNOWN"].includes(owned.state)
            ? "RUNNING" : owned.state;
          transitionAutoCreateSlot(registry, owned.slot, owned.operationId, reboundState, {
            accountRuntimeId: id, accountState: "consumed_success", profileId: binding.profileId,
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
    if (this.dependencies.freshStartOnStart && registry.slots.length) {
      if (!this.dependencies.archivePreviousRun) throw new Error("Previous run archive is unavailable. [AC_START_SETUP]");
      try { await this.dependencies.archivePreviousRun(structuredClone(registry)); }
      catch {
        this.scrubAccounts();
        throw new Error("Unable to archive the previous run. [AC_START_STATE_WRITE]");
      }
      ensureCurrentStart();
      registry.slots = [];
    }
    registry.mode = "running";
    registry.generation += 1;
    registry.runId = randomUUID();
    registry.targetSlots = this.settings.targetSlots;
    registry.updatedAt = new Date(this.now()).toISOString();
    await this.persistUnlocked(`start-${registry.runId}`).catch(() => {
      this.registry = startSnapshot;
      this.scrubAccounts();
      throw new Error("Unable to save the Auto Create state. [AC_START_STATE_WRITE]");
    });
    if (this.dependencies.freshStartOnStart) this.dependencies.proxyPool.beginBatch();
    for (const endpoint of reclaimedEndpoints) this.dependencies.proxyPool.release(endpoint, true);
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
    });
  }

  async pause(): Promise<AutoCreateSnapshot> {
    await this.ensureRegistry();
    if (this.timer !== undefined) this.clearSchedule(this.timer);
    this.timer = undefined;
    await this.withStateWriter(async () => {
      const registry = this.registry!;
      const before = structuredClone(registry);
      registry.mode = "paused";
      registry.generation += 1;
      registry.updatedAt = new Date(this.now()).toISOString();
      try { await this.persistUnlocked(`pause-${registry.generation}`); }
      catch (error) { this.registry = before; throw error; }
    });
    return this.snapshot();
  }

  async resume(): Promise<AutoCreateSnapshot> {
    if (this.stopRequested) throw new Error("Auto Create Stop is not yet durably confirmed. [AC_START_STOP_UNCONFIRMED]");
    const current = await this.ensureRegistry();
    if (this.stopRequested) throw new Error("Auto Create Stop is not yet durably confirmed. [AC_START_STOP_UNCONFIRMED]");
    if (current.mode !== "paused") throw new Error("Auto Create can resume only from paused state.");
    if (!this.accounts.size) throw new Error("Auto Create account queue is no longer available; Stop and paste it again.");
    if (this.controller.signal.aborted) this.controller = new AbortController();
    await this.withStateWriter(async () => {
      const registry = this.registry!;
      if (this.stopRequested) throw new Error("Auto Create Stop is not yet durably confirmed. [AC_START_STOP_UNCONFIRMED]");
      if (registry.mode !== "paused") throw new Error("Auto Create can resume only from paused state.");
      const before = structuredClone(registry);
      registry.mode = "running";
      registry.generation += 1;
      registry.updatedAt = new Date(this.now()).toISOString();
      try { await this.persistUnlocked(`resume-${registry.generation}`); }
      catch (error) { this.registry = before; throw error; }
    });
    this.setTimer(0);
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
    // A drain timeout is not permission for this instance to resume or replay work.
    if (this.stopIncomplete?.phase === "drain") return Promise.resolve(this.snapshot());
    const action = Promise.resolve().then(() => this.stopOnce()).finally(() => {
      if (this.stopInFlight === action) this.stopInFlight = undefined;
    });
    this.stopInFlight = action;
    this.stopRequested = true;
    this.controller.abort(new Error("Auto Create stopped."));
    return action;
  }

  private async stopOnce(): Promise<AutoCreateSnapshot> {
    this.lateCreations.clear();
    if (this.timer !== undefined) this.clearSchedule(this.timer);
    this.timer = undefined;
    const ready = await this.withinStopDeadline(this.ensureRegistry().then(() => true, () => false));
    if (!ready) return this.incompleteStop("registry", "Stop could not confirm registry readiness before its deadline.");
    try {
      await this.withStateWriter(async () => {
        const registry = this.registry!;
        const before = structuredClone(registry);
        registry.mode = "stopped";
        registry.generation += 1;
        registry.updatedAt = new Date(this.now()).toISOString();
        try { await this.persistUnlocked(`stop-intent-${registry.generation}`); }
        catch (error) { this.registry = before; throw error; }
      }, this.stopDrainTimeoutMs, this.stopDrainTimeoutMs);
    } catch {
      return this.incompleteStop("stop-intent", "Stop could not durably record the shutdown intent.");
    }
    const operations = this.stopTasks();
    const pending = new Set(operations);
    const pendingDrain = Promise.allSettled(Array.from(operations, (operation) => operation.then(
      () => { pending.delete(operation); },
      () => { pending.delete(operation); }
    ))).then(() => true);
    const drained = await this.withinStopDeadline(pendingDrain);
    if (!drained) {
      // Keep the operation promises, ownership records and mutation lock intact.
      const pendingAtDeadline = pending.size;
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
    this.stopIncomplete = undefined;
    const registry = this.registry!;
    // Neither worker settlement nor the Stop request itself proves process absence.
    const generation = registry.generation;
    const retainedOwnerSlots = this.retainedStopOwners()?.length ?? 0;
    if (retainedOwnerSlots > 0) {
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
    for (const endpoint of endpoints) this.dependencies.proxyPool.release(endpoint, true);
    try {
      await this.withStateWriter(async () => {
        const current = this.registry!;
        const before = structuredClone(current);
        current.slots = [];
        current.updatedAt = new Date(this.now()).toISOString();
        try { await this.persistUnlocked(`stop-reset-${current.generation}`); }
        catch (error) { this.registry = before; throw error; }
      }, this.stopDrainTimeoutMs, this.stopDrainTimeoutMs);
    } catch {
      return this.incompleteStop("reset", "Stop could not durably reset the empty registry.");
    }
    this.runtimeProfiles.clear();
    this.lastHealthAt.clear();
    this.completedLogins.clear();
    this.pendingLoginSlots.clear();
    this.pendingLoginTasks.clear();
    this.activeSlotTasks.clear();
    this.activeReconcileTasks.clear();
    this.scrubAccounts();
    this.stopCompletion = { phase: "complete", generation, retainedOwnerSlots: 0 };
    this.stopRequested = false;
    return this.snapshot();
  }

  async status(): Promise<AutoCreateSnapshot> {
    await this.ensureRegistry();
    return this.snapshot();
  }

  ownsCurrentRunProfile(profileId: string): boolean {
    return this.registry?.mode === "running" && !this.controller.signal.aborted && !this.stopRequested
      && this.registry.slots.some((slot) => slot.profileId === profileId && autoCreateStateOccupiesSlot(slot.state));
  }

  snapshot(): AutoCreateSnapshot {
    const registry = this.registry ?? { version: 1 as const, runId: "", mode: "stopped" as const,
      generation: 0, targetSlots: this.settings.targetSlots, slots: [], updatedAt: "" };
    // Project public status explicitly; even internal *Masked endpoints can be raw.
    const slots: AutoCreateSnapshot["slots"] = registry.slots.map((slot) => ({
      slot: slot.slot,
      operationId: slot.operationId,
      state: slot.state,
      loginAttempts: slot.loginAttempts,
      proxyFailureCount: slot.proxyFailureCount,
      createdAt: slot.createdAt,
      updatedAt: slot.updatedAt,
      ...(slot.accountMasked ? { accountMasked: "***" } : {}),
      ...(slot.proxyMasked ? { proxyMasked: "***" } : {}),
      ...(slot.proxyLatencyMs != null ? { proxyLatencyMs: slot.proxyLatencyMs } : {}),
      ...(slot.workflowLeaseState ? { workflowLeaseState: slot.workflowLeaseState } : {}),
      ...(slot.workflowLeaseRevision != null ? { workflowLeaseRevision: slot.workflowLeaseRevision } : {}),
      ...(slot.closeReason ? { closeReason: slot.closeReason } : {}),
      ...(slot.reviewReason ? { reviewReason: slot.reviewReason } : {}),
      ...(slot.lastError ? { lastError: "Slot error. Details hidden." } : {})
    }));
    const values = [...this.accounts.values()];
    const activeOwnedProfiles = slots.filter((slot) => ["STARTING", "WINDOW_WAITING", "ARRANGING", "LOGIN_PENDING", "RUNNING",
      "WORKFLOW_ACTIVE", "TERMINAL_SUCCESS", "TERMINAL_FAILURE", "PROXY_SUSPECT", "STOPPING_FOR_PROXY",
      "PROXY_REPLACING", "RESTARTING"].includes(slot.state)).length;
    const reservedSlots = slots.filter((slot) => autoCreateStateOccupiesSlot(slot.state)).length;
    return {
      mode: registry.mode,
      runId: registry.runId,
      generation: registry.generation,
      settings: this.settings,
      slots,
      queuedAccounts: values.filter((entry) => entry.state === "queued").length,
      successfulAccounts: values.filter((entry) => entry.state === "consumed_success").length,
      invalidAccounts: values.filter((entry) => entry.state === "discarded_invalid").length,
      exhaustedAccounts: values.filter((entry) => entry.state === "discarded_exhausted").length,
      activeOwnedProfiles,
      reservedSlots,
      emptySlots: Math.max(0, this.settings.targetSlots - reservedSlots),
      proxyPoolSize: this.dependencies.proxyPool.availableCount,
      busy: this.busy || this.activeSlotTasks.size > 0 || this.activeReconcileTasks.size > 0,
      ...(this.stopIncomplete ? { stopIncomplete: { ...this.stopIncomplete } } : {}),
      ...(!this.stopRequested && !this.stopIncomplete && registry.mode === "stopped"
        && this.stopCompletion?.generation === registry.generation
        ? { stopCompletion: { ...this.stopCompletion } } : {}),
      ...(this.lastError ? { lastError: "Auto Create error. Details hidden." } : {})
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
    } catch (error) {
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
    result: AutoCreateProfileExecutionResult, attempt: number, generation = this.registry?.generation ?? 0): Promise<boolean> {
    const profile = result.profile;
    this.runtimeProfiles.set(slot.slot, profile);
    await this.transition(slot, result.login === "proxy_or_page_slow" ? "PROXY_SUSPECT" : "LOGIN_PENDING", {
      profileName: profile.name,
      profileId: profile.profileId,
      localProfileDirectory: profile.localProfileDirectory,
      proxyMasked: profile.proxyEndpoint,
      loginAttempts: attempt,
      ownerGeneration: slot.ownerGeneration ?? generation,
      ...(this.safetyV2 ? { deadlineAt: new Date(this.now() + AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS).toISOString() } : {}),
      lastError: result.message ? this.sanitizeError(result.message) : undefined,
      ...(result.accountCorrelationId ? { accountCorrelationId: result.accountCorrelationId } : {})
    });
    if (result.login === "pending" && result.completion) {
      account.state = "login_pending";
      await this.transition(slot, "LOGIN_PENDING", { accountState: account.state });
      this.pendingLoginSlots.add(slot.slot);
      const pendingTask = result.completion.then(async (completion) => {
        if (this.registry?.mode === "stopped"
          || !this.registry?.slots.some((entry) => entry.slot === slot.slot && entry.operationId === slot.operationId)) return;
        await this.acceptCompletedLogin(slot, account, result.profile, completion, attempt);
      }, async (error) => {
        if (this.registry?.mode === "stopped"
          || !this.registry?.slots.some((entry) => entry.slot === slot.slot && entry.operationId === slot.operationId)) return;
        await this.acceptCompletedLogin(slot, account, result.profile,
          { login: "failed", message: this.sanitizeError(error) }, attempt);
      }).finally(() => { this.pendingLoginTasks.delete(pendingTask); });
      this.pendingLoginTasks.add(pendingTask);
      return true;
    }
    return false;
  }

  private async applySynchronousCompletion(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    profile: AutoCreateProfileHandle, login: AutoCreateCompletionOutcome, attempt: number,
    signal: AbortSignal, generation: number, message?: string, endpoint?: string): Promise<void> {
    await this.acceptCompletedLogin(slot, account, profile, { login, ...(message ? { message } : {}) }, attempt);
    await this.applyCompletedLogins(signal, generation);
    const current = this.currentOwnedSlot(slot);
    if (current?.state === "CLEANUP_PENDING") await this.cleanupTerminalSlot(current, signal, endpoint);
  }

  private async executeAccount(slot: AutoCreatePersistedSlot, account: AutoCreateAccountRuntime,
    signal: AbortSignal, generation: number, existingProfile?: AutoCreateProfileHandle): Promise<void> {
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
              operationId: slot.operationId, signal, transition, onLateConfirmed });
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
      if (successful(completedLogin)) {
        await this.applySynchronousCompletion(slot, account, profile, completedLogin, attempt,
          signal, generation, result.message, proxyEndpoint);
        return;
      }
      if (invalid(completedLogin)) {
        await this.applySynchronousCompletion(slot, account, profile, completedLogin, attempt,
          signal, generation, result.message, proxyEndpoint);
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
      if (["offer_missing", "offer_unconfirmed"].includes(completedLogin)) {
        account.state = "reserved";
        await this.transition(slot, "STALE_ISOLATED", { accountState: account.state,
          reviewReason: "offer_unconfirmed",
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
        await this.transition(slot, "LOGIN_UNCONFIRMED", {
          accountState: account.state,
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
      if (this.safetyV2 && fresh.state === "LOGIN_PENDING" && fresh.deadlineAt && this.now() >= Date.parse(fresh.deadlineAt)
        && !this.completedLogins.has(fresh.slot)) {
        this.pendingLoginSlots.delete(fresh.slot);
        await this.transition(fresh, "STALE_ISOLATED", {
          deadlineAt: undefined,
          lastError: "Login completion deadline expired without a durable receipt."
        });
        continue;
      }
      if (fresh.state === "CREATE_UNKNOWN" && !fresh.profileName && !fresh.profileId) {
        // Create intent persists the generated profile name before any UI
        // submission. An unnamed unknown slot therefore has no possible
        // external owner and is safe to reclaim, including after a restart.
        const account = fresh.accountRuntimeId ? this.accounts.get(fresh.accountRuntimeId) : undefined;
        if (account && account.state === "reserved") account.state = "queued";
        for (const endpoint of [fresh.proxyMasked, fresh.previousProxyMasked, fresh.pendingProxyMasked]) {
          if (endpoint) this.dependencies.proxyPool.release(endpoint, true);
        }
        await this.removeSlotAndPersist(fresh, `${fresh.operationId}-unnamed-create-reclaimed`);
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
        if (!canStartRecovery() || !current || this.lateCreations.has(copy.operationId)) continue;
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
            ...(decision.localProfileDirectory ? { localProfileDirectory: decision.localProfileDirectory } : {})
          });
        } else if (current.state !== "CREATE_UNKNOWN") {
          await this.transition(current, "CREATE_UNKNOWN");
        } else if (this.slotExceededMaximumAge(current)) {
          await this.expireOwnedSlot(current, signal, generation);
        }
        continue;
      }
      if (await this.expireOwnedSlot(copy, signal, generation)) continue;
      if (!copy.profileId || !copy.profileName) continue;
      const state = await this.dependencies.inspectProfile(copy, signal);
      if (state === "unknown") continue;
      if (fresh.state === "CLEANUP_PENDING") {
        if (!canStartRecovery()) return;
        if (!this.slotMutationAllowed(fresh)) continue;
        const shouldMutate = () => canStartRecovery() && this.slotMutationAllowed(fresh);
        if (fresh.closeReceiptId && state !== "stopped") continue;
        if (!fresh.closeReceiptId) {
          if (state === "running") await this.dependencies.stopOwnedProfile(fresh, signal, shouldMutate);
          else if (state !== "stopped") continue;
          if (!shouldMutate()) continue;
          await this.transition(fresh, "CLEANUP_PENDING", {
            closeReceiptId: autoCreateEffectId({ generation: this.slotOwnerGeneration(fresh),
              operationId: fresh.operationId }, "STOP_RECEIPT")
          });
        }
        if (!shouldMutate()) continue;
        if (this.settings.cleanupLocalCache) await this.dependencies.deleteProfileCache(fresh, signal, shouldMutate);
        if (!shouldMutate()) continue;
        const endpoint = this.runtimeProfiles.get(fresh.slot)?.proxyEndpoint ?? fresh.proxyMasked;
        if (await this.removeSlotAndPersist(fresh, `${fresh.operationId}-pending-cleanup-recovered`, signal, generation)) {
          if (endpoint) this.dependencies.proxyPool.release(endpoint, true);
          if (!this.registry.slots.some((entry) => entry.slot === fresh.slot)) this.runtimeProfiles.delete(fresh.slot);
        }
        continue;
      }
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
        await this.transition(fresh, "CLEANUP_PENDING", { cleanupIntentAt: new Date(this.now()).toISOString() });
        if (!canStartRecovery()) return;
        const shouldMutate = () => canStartRecovery() && this.slotMutationAllowed(fresh);
        if (!shouldMutate()) continue;
        await this.dependencies.stopOwnedProfile(fresh, signal, shouldMutate);
        if (!shouldMutate()) continue;
        if (this.settings.cleanupLocalCache) await this.dependencies.deleteProfileCache(fresh, signal, shouldMutate);
        const endpoint = this.runtimeProfiles.get(fresh.slot)?.proxyEndpoint;
        if (await this.removeSlotAndPersist(fresh, `${fresh.operationId}-closed-cleanup`, signal, generation)) {
          if (endpoint) this.dependencies.proxyPool.release(endpoint, true);
          this.requeueAccountForClosedSlot(fresh);
          if (!this.registry.slots.some((entry) => entry.slot === fresh.slot)) this.runtimeProfiles.delete(fresh.slot);
        }
        continue;
      }
      if (["STOPPING_FOR_PROXY", "PROXY_REPLACING", "RESTARTING"].includes(fresh.state)) {
        if (!canStartRecovery()) return;
        if (!this.slotMutationAllowed(fresh)) continue;
        if (!this.dependencies.recoverInterruptedProfile) continue;
        const shouldMutate = () => canStartRecovery() && this.slotMutationAllowed(fresh);
        const endpoint = await this.dependencies.recoverInterruptedProfile(fresh, this.placementNames(fresh.profileName),
          signal, shouldMutate);
        if (!shouldMutate()) continue;
        await this.transition(fresh, fresh.accountState === "consumed_success" ? "RUNNING" : "LOGIN_UNCONFIRMED", {
          ...(endpoint ? { proxyMasked: endpoint } : {}),
          previousProxyMasked: undefined, pendingProxyMasked: undefined, pendingProxyProtocol: undefined,
          proxyFailureCount: 0
        });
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
        const latency = await this.dependencies.healthCheck(fresh, signal);
        if (!canStartRecovery()) return;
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
        await this.transition(fresh, "STOPPING_FOR_PROXY", { proxyFailureCount: failures,
          previousProxyMasked: fresh.proxyMasked, pendingProxyMasked: replacement.endpoint,
          pendingProxyProtocol: replacement.protocol });
        const shouldMutate = () => canStartRecovery() && this.slotMutationAllowed(fresh);
        if (!shouldMutate()) {
          this.dependencies.proxyPool.release(replacement.endpoint, true);
          continue;
        }
        await this.dependencies.rotateRunningProfile({ slot: fresh, proxyEndpoint: replacement.endpoint,
          proxyProtocol: replacement.protocol, placementProfileNames: this.placementNames(fresh.profileName),
          signal, shouldMutate });
        if (!shouldMutate()) continue;
        const old = this.runtimeProfiles.get(fresh.slot)?.proxyEndpoint;
        if (old) this.dependencies.proxyPool.release(old, false);
        const runtime = this.runtimeProfiles.get(fresh.slot);
        if (runtime) runtime.proxyEndpoint = replacement.endpoint;
        await this.transition(fresh, "RUNNING", { proxyMasked: replacement.endpoint,
          proxyLatencyMs: replacement.latencyMs, proxyFailureCount: 0,
          previousProxyMasked: undefined, pendingProxyMasked: undefined, pendingProxyProtocol: undefined });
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

  private async applyCompletedLogins(signal: AbortSignal, generation: number): Promise<void> {
    if (!this.registry || this.registry.mode !== "running" || this.registry.generation !== generation) return;
    await this.hydrateDurableCompletions();
    for (const [slotNumber, completion] of [...this.completedLogins]) {
      signal.throwIfAborted();
      if (completion.nextAttemptAt && Date.parse(completion.nextAttemptAt) > this.now()) continue;
      let slot = this.registry.slots.find((entry) => entry.slot === slotNumber
        && entry.operationId === completion.operationId
        && this.slotOwnerGeneration(entry) === completion.ownerGeneration
        && entry.profileId === completion.profile.profileId);
      const account = this.accounts.get(completion.accountRuntimeId);
      if (!slot || !account) {
        if (completion.eventId) await this.controlStore?.markCompletion(completion.eventId, "isolated",
          { reasonCode: "completion_owner_stale" });
        this.completedLogins.delete(slotNumber);
        this.pendingLoginSlots.delete(slotNumber);
        continue;
      }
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
            outcome: completion.login,
            status: "pending",
            attempts: 0,
            receivedAt,
            updatedAt: new Date(this.now()).toISOString()
          });
          if (accepted.status === "isolated") {
            await this.transition(slot, "STALE_ISOLATED", { lastError: "Completion identity conflict." });
            this.completedLogins.delete(slotNumber);
            this.pendingLoginSlots.delete(slotNumber);
            continue;
          }
          completion.durabilityPending = false;
          completion.nextAttemptAt = undefined;
        } catch {
          completion.nextAttemptAt = new Date(this.now() + 1_000).toISOString();
          continue;
        }
      }
      try {
        if (completion.eventId && slot.lastCompletionEventId === completion.eventId) {
          if (slot.accountState) account.state = slot.accountState;
          await this.finishDurableCompletion(completion, slot.completionReceiptId);
          this.completedLogins.delete(slotNumber);
          this.pendingLoginSlots.delete(slotNumber);
          continue;
        }
        if (completion.profile.localProfileDirectory && slot.localProfileDirectory !== completion.profile.localProfileDirectory) {
          await this.transition(slot, slot.state, { localProfileDirectory: completion.profile.localProfileDirectory });
          slot = this.registry.slots.find((entry) => entry.slot === slotNumber
            && entry.operationId === completion.operationId
            && this.slotOwnerGeneration(entry) === completion.ownerGeneration);
          if (!slot) throw new Error("Completion owner changed during local directory update.");
        }
        const hiddenError = completion.message ? this.sanitizeError(completion.message) : undefined;
        let completionReceiptId: string | undefined;
        if (successful(completion.login)) {
          const finalization = await this.dependencies.finalizeAccount?.(completion.profile, "success", {
            generation: completion.ownerGeneration, operationId: completion.operationId,
            effectId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "FINALIZE_ASSIGNMENT")
          });
          completionReceiptId = finalization?.receiptId;
          await this.transition(slot, slot.workflowLeaseState === "active" ? "WORKFLOW_ACTIVE" : "RUNNING", {
            accountState: "consumed_success", proxyFailureCount: 0,
            deadlineAt: undefined,
            localProfileDirectory: completion.profile.localProfileDirectory,
            offerCheckFailures: 0, lastError: hiddenError,
            ...this.completionCommitFields(completion, completionReceiptId) });
          account.state = "consumed_success";
          this.lastHealthAt.set(slot.slot, this.now());
        } else if (invalid(completion.login)) {
          const finalization = await this.dependencies.finalizeAccount?.(completion.profile, "invalid", {
            generation: completion.ownerGeneration, operationId: completion.operationId,
            effectId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "FINALIZE_ASSIGNMENT")
          });
          completionReceiptId = finalization?.receiptId;
          await this.transition(slot, "CLEANUP_PENDING", { accountState: "discarded_invalid",
            deadlineAt: undefined, closeReason: "terminal_invalid", closeInitiator: "completion_reducer",
            closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "STOP"), lastError: hiddenError,
            ...this.completionCommitFields(completion, completionReceiptId) });
          account.state = "discarded_invalid";
        } else if (completion.login === "exhausted") {
          const finalization = await this.dependencies.finalizeAccount?.(completion.profile, "exhausted", {
            generation: completion.ownerGeneration, operationId: completion.operationId,
            effectId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "FINALIZE_ASSIGNMENT")
          });
          completionReceiptId = finalization?.receiptId;
          await this.transition(slot, "CLEANUP_PENDING", { accountState: "discarded_exhausted",
            deadlineAt: undefined, closeReason: "terminal_exhausted", closeInitiator: "completion_reducer",
            closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
              operationId: completion.operationId }, "STOP"), lastError: hiddenError,
            ...this.completionCommitFields(completion, completionReceiptId) });
          account.state = "discarded_exhausted";
        } else if (completion.login === "offer_upgrade") {
          const checks = (slot.offerCheckFailures ?? 0) + 1;
          if (checks < AUTO_CREATE_OFFER_UPGRADE_CHECK_LIMIT) {
            await this.transition(slot, "PROXY_SUSPECT", { accountState: "reserved",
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
            await this.transition(slot, "CLEANUP_PENDING", { accountState: "discarded_exhausted",
              offerCheckFailures: checks, reviewReason: undefined, deadlineAt: undefined,
              closeReason: "terminal_exhausted", closeInitiator: "completion_reducer",
              closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
                operationId: completion.operationId }, "STOP"),
              ...this.completionCommitFields(completion, completionReceiptId) });
            account.state = "discarded_exhausted";
          }
        } else if (["offer_missing", "offer_unconfirmed"].includes(completion.login)) {
          await this.transition(slot, "STALE_ISOLATED", { accountState: "reserved",
            reviewReason: "offer_unconfirmed",
            deadlineAt: undefined, ...this.completionCommitFields(completion) });
          account.state = "reserved";
        } else if (retryableProxyIssue(completion.login)) {
          if (slot.loginAttempts < this.settings.maxAccountAttempts) {
            await this.transition(slot, "PROXY_SUSPECT", { accountState: "reserved",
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
            await this.transition(slot, "CLEANUP_PENDING", { accountState: "discarded_exhausted",
              proxyFailureCount: Math.max(slot.proxyFailureCount, slot.loginAttempts),
              reviewReason: undefined, deadlineAt: undefined, lastError: hiddenError,
              closeReason: "terminal_exhausted", closeInitiator: "completion_reducer",
              closeIntentId: autoCreateEffectId({ generation: completion.ownerGeneration,
                operationId: completion.operationId }, "STOP"),
              ...this.completionCommitFields(completion, completionReceiptId) });
            account.state = "discarded_exhausted";
          }
        } else if (offerVerificationFinished(completion.login)) {
          await this.transition(slot, "LOGIN_UNCONFIRMED", { accountState: "discarded_exhausted",
            deadlineAt: undefined, lastError: hiddenError,
            ...this.completionCommitFields(completion) });
          account.state = "discarded_exhausted";
        } else {
          await this.transition(slot, "LOGIN_UNCONFIRMED", {
            accountState: "reserved", deadlineAt: undefined, lastError: hiddenError,
            ...this.completionCommitFields(completion)
          });
          account.state = "reserved";
        }
        const committedSlot = this.currentOwnedSlot(slot);
        await this.finishDurableCompletion(completion,
          completionReceiptId ?? committedSlot?.completionReceiptId);
        this.completedLogins.delete(slotNumber);
        this.pendingLoginSlots.delete(slotNumber);
      } catch (error) {
        const retryAt = await this.retryDurableCompletion(completion);
        if (retryAt === null) {
          const current = this.currentOwnedSlot({ slot: slotNumber, operationId: completion.operationId });
          if (current) await this.transition(current, "STALE_ISOLATED", {
            deadlineAt: undefined,
            lastError: "Completion retry budget was exhausted."
          });
          this.completedLogins.delete(slotNumber);
          this.pendingLoginSlots.delete(slotNumber);
        } else {
          completion.nextAttemptAt = retryAt;
        }
        this.lastError = this.sanitizeError(error);
      }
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
        localProfileDirectory: slot.localProfileDirectory
      };
      this.runtimeProfiles.set(slot.slot, profile);
      await this.runSlotPipeline(slot, account, signal, generation, profile);
      started += 1;
    }
    return started;
  }

  private async admitOneVacancy(signal: AbortSignal, generation: number): Promise<boolean> {
    const registry = this.registry;
    if (!registry || registry.mode !== "running" || registry.generation !== generation || signal.aborted) return false;
    if (this.activeSlotTasks.size >= this.maxParallelSlotPipelines) return false;
    if (occupiedAutoCreateSlots(registry) >= this.settings.targetSlots) return false;
    const reservation = await this.reserveSlotAndPersist(generation, signal);
    if (!reservation) return false;
    const { slot, account } = reservation;
    await this.runSlotPipeline(slot, account, signal, generation);
    return true;
  }

  private async admitVacancies(signal: AbortSignal, generation: number): Promise<number> {
    if (this.maxParallelSlotPipelines === 1) {
      return await this.admitOneVacancy(signal, generation) ? 1 : 0;
    }
    let admitted = 0;
    while (await this.admitOneVacancy(signal, generation)) admitted += 1;
    return admitted;
  }

  private async completeRunIfDrained(signal: AbortSignal, generation: number): Promise<boolean> {
    if (signal.aborted || this.nextAccount() || this.activeSlotTasks.size > 0
      || this.activeReconcileTasks.size > 0 || this.pendingLoginTasks.size > 0
      || this.completedLogins.size > 0 || this.pendingLoginSlots.size > 0) return false;
    return this.withStateWriter(async () => {
      const registry = this.registry;
      if (!registry || registry.mode !== "running" || registry.generation !== generation
        || signal.aborted || registry.slots.length > 0 || this.nextAccount()
        || this.activeSlotTasks.size > 0 || this.activeReconcileTasks.size > 0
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
    if (initial.mode !== "running") return;
    const generation = initial.generation;
    const signal = this.controller.signal;
    try {
      await this.applyCompletedLogins(signal, generation);
      await this.startProfileRetries(signal, generation);
      // Give already-ready owner observations one event-loop turn so placement
      // and cleanup use fresh state. A blocked observation is never awaited
      // beyond that turn and therefore cannot keep proven vacancies empty.
      const reconciliations = this.scheduleReconciliations(signal, generation);
      await this.yieldForReadyReconciliations(reconciliations);
      const admittedBeforeReconcile = await this.admitVacancies(signal, generation);
      const registry = this.registry!;
      if (registry.mode !== "running" || registry.generation !== generation) return;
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
          localProfileDirectory: recoverySlot.localProfileDirectory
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
