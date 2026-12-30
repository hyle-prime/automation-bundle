import { normalizeEvidence, type AutoCreateEvidence } from "./autoCreateEvidence.js";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";

export type AutoCreateCompletionStatus = "pending" | "retryable" | "committed" | "isolated";
export type AutoCreateWorkflowLeaseState = "active" | "terminal_success" | "terminal_failure" | "owner_lost";

export interface AutoCreateOwnerKey {
  generation: number;
  operationId: string;
}

export interface AutoCreateDurableCompletion {
  eventId: string;
  attemptId: string;
  owner: AutoCreateOwnerKey;
  slot: number;
  profileId: string;
  accountCorrelationId?: string;
  evidence?: AutoCreateEvidence;
  outcome: "success" | "already_logged_in" | "offer_verified" | "offer_missing" | "offer_upgrade" | "handoff_unconfirmed" | "offer_unconfirmed"
    | "proxy_or_page_slow" | "invalid_credentials" | "invalid_totp" | "unknown" | "failed" | "exhausted" | "noi_rotation_unconfirmed";
  status: AutoCreateCompletionStatus;
  attempts: number;
  receivedAt: string;
  updatedAt: string;
  nextAttemptAt?: string;
  receiptId?: string;
  reasonCode?: string;
}

export interface AutoCreateWorkflowLease {
  leaseId: string;
  owner: AutoCreateOwnerKey;
  profileId: string;
  revision: number;
  state: AutoCreateWorkflowLeaseState;
  startedAt: string;
  updatedAt: string;
  lastHeartbeatAt: string;
  terminalReceiptId?: string;
}

export interface AutoCreateControlStateV2 {
  version: 2;
  revision: number;
  migrationState: "prepared" | "committed";
  migrationRevision: number;
  completions: Record<string, AutoCreateDurableCompletion>;
  leases: Record<string, AutoCreateWorkflowLease>;
  receipts: Record<string, { receiptId: string; effectId: string; committedAt: string }>;
}

export interface AutoCreateControlStoreAdapter {
  ensureCommitted(): Promise<void>;
  acceptCompletion(event: AutoCreateDurableCompletion): Promise<AutoCreateDurableCompletion>;
  readCompletion?(eventId: string): Promise<AutoCreateDurableCompletion | undefined>;
  pendingCompletions(): Promise<AutoCreateDurableCompletion[]>;
  markCompletion(eventId: string, status: Exclude<AutoCreateCompletionStatus, "pending">,
    fields?: { receiptId?: string; reasonCode?: string; nextAttemptAt?: string }): Promise<void>;
  recordWorkflowLease(lease: AutoCreateWorkflowLease): Promise<AutoCreateWorkflowLease>;
  readWorkflowLease(operationId: string): Promise<AutoCreateWorkflowLease | null>;
  /** Permanently discard this closed owner from the journal, rejecting callbacks in this process. */
  forgetOwner?(owner: AutoCreateOwnerKey, profileId: string): Promise<void>;
}

// Shared by adapters for the same journal so a superseded supervisor cannot revive a closed owner.
// This is process-local callback cancellation, never a durable reconciliation record.
const discardedOwnersByPath = new Map<string, Set<string>>();
const ownerKey = (owner: AutoCreateOwnerKey) => JSON.stringify([owner.generation, owner.operationId]);

export function autoCreateSafetyV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTO_CREATE_SAFETY_V2 === "1";
}

export function defaultAutoCreateControlStorePath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "auto-create-control-v2.json");
}

function validOwner(value: unknown): value is AutoCreateOwnerKey {
  const owner = value as Partial<AutoCreateOwnerKey> | null;
  return Boolean(owner) && Number.isInteger(owner?.generation) && Number(owner?.generation) >= 0
    && typeof owner?.operationId === "string" && owner.operationId.length > 0;
}

function validCompletion(value: unknown): value is AutoCreateDurableCompletion {
  const event = value as Partial<AutoCreateDurableCompletion> | null;
  return Boolean(event) && typeof event?.eventId === "string" && event.eventId.length > 0
    && typeof event.attemptId === "string" && event.attemptId.length > 0
    && validOwner(event.owner) && Number.isInteger(event.slot) && Number(event.slot) >= 1 && Number(event.slot) <= 9
    && typeof event.profileId === "string" && /^[a-f0-9]{24}$/.test(event.profileId)
    && event.eventId === autoCreateCompletionEventId(event as AutoCreateDurableCompletion)
    && ["success", "already_logged_in", "offer_verified", "offer_missing", "offer_upgrade", "handoff_unconfirmed", "offer_unconfirmed", "proxy_or_page_slow",
      "invalid_credentials", "invalid_totp", "unknown", "failed", "exhausted", "noi_rotation_unconfirmed"].includes(event.outcome ?? "")
    && ["pending", "retryable", "committed", "isolated"].includes(event.status ?? "")
    && Number.isInteger(event.attempts) && Number(event.attempts) >= 0
    && typeof event.receivedAt === "string" && typeof event.updatedAt === "string"
    && (event.accountCorrelationId === undefined || typeof event.accountCorrelationId === "string")
    && (event.nextAttemptAt === undefined || typeof event.nextAttemptAt === "string")
    && (event.receiptId === undefined || typeof event.receiptId === "string")
    && (event.reasonCode === undefined || typeof event.reasonCode === "string");
}

function validLease(value: unknown): value is AutoCreateWorkflowLease {
  const lease = value as Partial<AutoCreateWorkflowLease> | null;
  return Boolean(lease) && typeof lease?.leaseId === "string" && lease.leaseId.length > 0
    && validOwner(lease.owner) && typeof lease.profileId === "string" && /^[a-f0-9]{24}$/.test(lease.profileId)
    && Number.isInteger(lease.revision) && Number(lease.revision) >= 1
    && ["active", "terminal_success", "terminal_failure", "owner_lost"].includes(lease.state ?? "")
    && typeof lease.startedAt === "string" && typeof lease.updatedAt === "string"
    && typeof lease.lastHeartbeatAt === "string"
    && (lease.terminalReceiptId === undefined || typeof lease.terminalReceiptId === "string");
}

function isControlState(value: unknown): value is AutoCreateControlStateV2 {
  const state = value as Partial<AutoCreateControlStateV2> | null;
  return Boolean(state) && state?.version === 2 && Number.isInteger(state.revision) && Number(state.revision) >= 0
    && (state.migrationState === "prepared" || state.migrationState === "committed")
    && Number.isInteger(state.migrationRevision) && Number(state.migrationRevision) >= 0
    && Boolean(state.completions) && typeof state.completions === "object" && !Array.isArray(state.completions)
    && Object.entries(state.completions ?? {}).every(([key, event]) =>
      validCompletion(event) && key === event.eventId)
    && Boolean(state.leases) && typeof state.leases === "object" && !Array.isArray(state.leases)
    && Object.entries(state.leases ?? {}).every(([key, lease]) =>
      validLease(lease) && key === lease.owner.operationId)
    && Boolean(state.receipts) && typeof state.receipts === "object" && !Array.isArray(state.receipts)
    && Object.values(state.receipts ?? {}).every((receipt) => {
      const item = receipt as { receiptId?: unknown; effectId?: unknown; committedAt?: unknown };
      return typeof item.receiptId === "string" && typeof item.effectId === "string"
        && typeof item.committedAt === "string";
    });
}

function emptyState(): AutoCreateControlStateV2 {
  return { version: 2, revision: 0, migrationState: "prepared", migrationRevision: 0,
    completions: {}, leases: {}, receipts: {} };
}

function completionIdentity(event: AutoCreateDurableCompletion): string {
  return JSON.stringify([event.owner.generation, event.owner.operationId, event.attemptId,
    event.slot, event.profileId, event.accountCorrelationId ?? null, event.outcome]);
}

export function autoCreateCompletionEventId(input: Omit<AutoCreateDurableCompletion,
  "eventId" | "status" | "attempts" | "receivedAt" | "updatedAt">): string {
  return createHash("sha256").update([input.owner.generation, input.owner.operationId,
    input.attemptId, input.slot, input.profileId].join(":"))
    .digest("base64url");
}

export function autoCreateEffectId(owner: AutoCreateOwnerKey, kind: string, ordinal = 0): string {
  return createHash("sha256").update(`v2:${owner.generation}:${owner.operationId}:${kind}:${ordinal}`)
    .digest("base64url");
}

export function createAutoCreateControlStore(
  path: string | null = defaultAutoCreateControlStorePath()
): AutoCreateControlStoreAdapter {
  const storeKey = path === null ? undefined : resolve(path);
  const discardedOwners = storeKey === undefined ? new Set<string>()
    : discardedOwnersByPath.get(storeKey) ?? new Set<string>();
  if (storeKey !== undefined) discardedOwnersByPath.set(storeKey, discardedOwners);
  const assertOwnerCurrent = (owner: AutoCreateOwnerKey) => {
    if (discardedOwners.has(ownerKey(owner))) throw new Error("Closed profile owner was discarded. [AC_OWNER_DISCARDED]");
  };
  // Only explicitly ephemeral callers pass null. Production uses the durable adapter.
  let session = emptyState();
  const read = async () => path === null ? structuredClone(session)
    : readJsonStrict(path, isControlState, { backupMalformed: false });
  const update = async (operation: string,
    transform: (state: AutoCreateControlStateV2) => AutoCreateControlStateV2): Promise<AutoCreateControlStateV2> =>
    path === null ? updateSession(transform) : atomicUpdateJson(path, `auto-create-control-${operation}`, isControlState, emptyState, (current) => {
      const next = transform(current);
      return { ...next, revision: current.revision + 1 };
    }, { backupMalformed: false });
  function updateSession(transform: (state: AutoCreateControlStateV2) => AutoCreateControlStateV2) {
    const next = { ...transform(structuredClone(session)), revision: session.revision + 1 };
    if (!isControlState(next)) throw new Error("Invalid Auto Create session.");
    session = structuredClone(next);
    return next;
  }
  const committed = (state: AutoCreateControlStateV2) => {
    if (state.migrationState !== "committed") throw new Error("Auto Create safety migration is not committed.");
  };
  return {
    async ensureCommitted() {
      await update("migration-commit", (state) => state.migrationState === "committed" ? state : {
        ...state, migrationState: "committed", migrationRevision: state.migrationRevision + 1
      });
    },
    async acceptCompletion(event) {
      assertOwnerCurrent(event.owner);
      let accepted = event;
      await update(`completion-${event.eventId.slice(0, 16)}`, (state) => {
        assertOwnerCurrent(event.owner);
        committed(state);
        const current = state.completions[event.eventId];
        if (current) {
          if (completionIdentity(current) !== completionIdentity(event)) {
            accepted = { ...current, status: "isolated", reasonCode: "completion_identity_conflict",
              updatedAt: event.updatedAt };
            // A conflicting late duplicate must not rewrite committed proof.
            if (current.status === "committed") return state;
            return { ...state, completions: { ...state.completions, [event.eventId]: accepted } };
          }
          accepted = current;
          return state;
        }
        const { evidence: rawEvidence, ...fields } = event;
        const evidence = normalizeEvidence(rawEvidence);
        accepted = { ...fields, ...(evidence ? { evidence } : {}) };
        return { ...state, completions: { ...state.completions, [event.eventId]: accepted } };
      });
      return accepted;
    },
    async readCompletion(eventId) {
      const state = await read();
      if (state) committed(state);
      const event = state?.completions[eventId];
      return event && { ...event, evidence: normalizeEvidence(event.evidence) };
    },
    async pendingCompletions() {
      const state = await read();
      if (state) committed(state);
      return Object.values(state?.completions ?? {}).filter((event) =>
        event.status === "pending" || event.status === "retryable").map(event => {
          const { evidence: rawEvidence, ...fields } = event;
          const evidence = normalizeEvidence(rawEvidence);
          return { ...fields, ...(evidence ? { evidence } : {}) };
        });
    },
    async markCompletion(eventId, status, fields = {}) {
      await update(`completion-${eventId.slice(0, 16)}-${status}`, (state) => {
        committed(state);
        const current = state.completions[eventId];
        if (!current || current.status === "committed" || current.status === "isolated") return state;
        const now = new Date().toISOString();
        return { ...state, completions: { ...state.completions, [eventId]: {
          ...current, ...fields, status, attempts: current.attempts + (status === "retryable" ? 1 : 0), updatedAt: now
        } } };
      });
    },
    async recordWorkflowLease(lease) {
      assertOwnerCurrent(lease.owner);
      let recorded = lease;
      await update(`lease-${lease.owner.operationId}`, (state) => {
        assertOwnerCurrent(lease.owner);
        committed(state);
        const current = state.leases[lease.owner.operationId];
        const incomingRevivesTerminal = Boolean(current && current.state !== "active" && lease.state === "active");
        const conflictingTerminal = Boolean(current && current.state !== "active" && lease.state !== current.state);
        if (current && (current.owner.generation !== lease.owner.generation || current.profileId !== lease.profileId
          || lease.revision < current.revision || incomingRevivesTerminal || conflictingTerminal
          || (lease.revision === current.revision && (lease.state !== current.state || lease.leaseId !== current.leaseId))
          || (current.leaseId !== lease.leaseId && current.state === "active"))) {
          recorded = current;
          return state;
        }
        recorded = { ...lease };
        return { ...state, leases: { ...state.leases, [lease.owner.operationId]: recorded } };
      });
      return recorded;
    },
    async forgetOwner(owner, profileId) {
      if (!validOwner(owner) || !/^[a-f0-9]{24}$/.test(profileId)) throw new Error("Invalid closed profile owner.");
      discardedOwners.add(ownerKey(owner));
      await update(`discard-${owner.operationId}`, (state) => {
        committed(state);
        const matches = (item: { owner: AutoCreateOwnerKey; profileId: string }) =>
          ownerKey(item.owner) === ownerKey(owner) && item.profileId === profileId;
        const removed = Object.values(state.completions).filter(matches);
        const eventIds = new Set(removed.map(event => event.eventId));
        const receiptIds = new Set(removed.flatMap(event => event.receiptId ? [event.receiptId] : []));
        const lease = state.leases[owner.operationId];
        if (lease && matches(lease) && lease.terminalReceiptId) receiptIds.add(lease.terminalReceiptId);
        return {
          ...state,
          completions: Object.fromEntries(Object.entries(state.completions).filter(([, event]) => !matches(event))),
          leases: Object.fromEntries(Object.entries(state.leases).filter(([, item]) => !matches(item))),
          receipts: Object.fromEntries(Object.entries(state.receipts).filter(([key, receipt]) =>
            !eventIds.has(key) && !receiptIds.has(receipt.receiptId)))
        };
      });
    },
    async readWorkflowLease(operationId) {
      const state = await read();
      if (state) committed(state);
      return state?.leases[operationId] ?? null;
    }
  };
}
