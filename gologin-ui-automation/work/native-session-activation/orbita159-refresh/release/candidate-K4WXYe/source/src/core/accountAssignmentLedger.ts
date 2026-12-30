import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ChatGptAccountInput } from "./chatgptLoginTypes.js";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";

interface SecretState { version: 1; secret: string }
export interface AccountAssignmentEntry {
  autoCreateRunId?: string;
  correlationId: string;
  profile: string;
  assignedAt: string;
  jobId: string;
  result: "reserved" | "success" | "failed" | "unknown";
}
interface AssignmentLedgerV1 { version: 1; secretFingerprint?: string; assignments: Record<string, AccountAssignmentEntry> }
export interface AccountAssignmentEffectReceipt {
  effectId: string;
  receiptId: string;
  correlationId: string;
  profile: string;
  jobId: string;
  result: AccountAssignmentEntry["result"];
  committedAt: string;
}
interface AssignmentLedgerV2 {
  version: 2;
  secretFingerprint?: string;
  revision: number;
  assignments: Record<string, AccountAssignmentEntry>;
  receipts: Record<string, AccountAssignmentEffectReceipt>;
  retiredAutoCreateRuns?: string[];
}
type AssignmentLedger = AssignmentLedgerV1 | AssignmentLedgerV2;

export interface AssignmentLedgerPaths { secretPath: string; ledgerPath: string }

export function defaultAssignmentLedgerPaths(): AssignmentLedgerPaths {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  const directory = join(base, "GoLogin UI Automation");
  return {
    secretPath: join(directory, "account-assignment-secret.json"),
    ledgerPath: join(directory, "account-assignments.json")
  };
}

function isSecretState(value: unknown): value is SecretState {
  return Boolean(value)
    && typeof value === "object"
    && (value as Partial<SecretState>).version === 1
    && typeof (value as Partial<SecretState>).secret === "string"
    && /^[A-Za-z0-9+/]{43}=$/.test((value as SecretState).secret)
    && Buffer.from((value as SecretState).secret, "base64").toString("base64") === (value as SecretState).secret;
}

function validRunId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
}

function isAssignmentLedger(value: unknown): value is AssignmentLedger {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<AssignmentLedger>;
  if (!state.assignments || typeof state.assignments !== "object" || Array.isArray(state.assignments)
    || !Object.entries(state.assignments).every(([key, entry]) => Boolean(entry)
      && entry.correlationId === key && typeof entry.profile === "string" && entry.profile.length > 0
      && typeof entry.jobId === "string" && entry.jobId.length > 0 && typeof entry.assignedAt === "string"
      && (entry.autoCreateRunId === undefined || validRunId(entry.autoCreateRunId))
      && ["reserved", "success", "failed", "unknown"].includes(entry.result))) return false;
  if (state.secretFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(state.secretFingerprint)) return false;
  if (state.version === 1) return true;
  const v2 = value as Partial<AssignmentLedgerV2>;
  return v2.version === 2
    && (v2.retiredAutoCreateRuns === undefined || (Array.isArray(v2.retiredAutoCreateRuns)
      && v2.retiredAutoCreateRuns.every(validRunId)
      && new Set(v2.retiredAutoCreateRuns).size === v2.retiredAutoCreateRuns.length))
    && Number.isInteger(v2.revision) && Number(v2.revision) >= 0
    && Boolean(v2.receipts) && typeof v2.receipts === "object" && !Array.isArray(v2.receipts)
    && Object.entries(v2.receipts ?? {}).every(([key, receipt]) => Boolean(receipt) && key === receipt.effectId
      && typeof receipt.effectId === "string" && typeof receipt.receiptId === "string"
      && typeof receipt.correlationId === "string" && typeof receipt.profile === "string"
      && typeof receipt.jobId === "string" && typeof receipt.committedAt === "string"
      && ["reserved", "success", "failed", "unknown"].includes(receipt.result));
}

async function assignmentSecret(path: string): Promise<string> {
  let secret = "";
  await atomicUpdateJson<SecretState>(
    path,
    "account-secret",
    isSecretState,
    () => ({ version: 1, secret: randomBytes(32).toString("base64") }),
    (state) => {
      secret = state.secret;
      return state;
    }
  );
  return secret;
}

function correlationId(secret: string, username: string): string {
  return createHmac("sha256", Buffer.from(secret, "base64"))
    .update(username.trim().toLocaleLowerCase(), "utf8")
    .digest("base64url");
}

function secretFingerprint(secret: string): string {
  return createHash("sha256").update("assignment-secret-binding-v1:").update(secret).digest("hex");
}

function hasAssignmentEvidence(ledger: AssignmentLedger): boolean {
  return Object.keys(ledger.assignments).length > 0
    || (ledger.version === 2 && Object.keys(ledger.receipts).length > 0)
    || ledger.secretFingerprint !== undefined;
}

function requireSecretBinding(ledger: AssignmentLedger, secret: string): void {
  if (hasAssignmentEvidence(ledger) && ledger.secretFingerprint !== secretFingerprint(secret)) {
    throw new Error("Assignment identity binding is unverified; reconciliation required.");
  }
}

/** Bind legacy evidence only when every stored account correlation is independently reproduced. */
export async function bindLegacyAssignmentSecret(usernames: readonly string[],
  paths: AssignmentLedgerPaths = defaultAssignmentLedgerPaths()): Promise<void> {
  const secretState = await readJsonStrict(paths.secretPath, isSecretState, { backupMalformed: false });
  if (!secretState) throw new Error("Assignment identity secret is unavailable; reconciliation required.");
  const ids = usernames.map((name) => correlationId(secretState.secret, name));
  const supplied = new Set(ids);
  if (usernames.some((name) => !name.trim()) || supplied.size !== ids.length) {
    throw new Error("Assignment identity evidence is incomplete or duplicated.");
  }
  await atomicUpdateJson<AssignmentLedger>(paths.ledgerPath, "account-legacy-binding", isAssignmentLedger,
    () => { throw new Error("Assignment ledger is unavailable; reconciliation required."); }, async (ledger) => {
      const latestSecret = await readJsonStrict(paths.secretPath, isSecretState, { backupMalformed: false });
      if (!latestSecret || latestSecret.secret !== secretState.secret) {
        throw new Error("Assignment identity changed; reconciliation required.");
      }
      const keys = Object.keys(ledger.assignments);
      if (!keys.length || keys.length !== ids.length || keys.some((key) => !supplied.has(key))) {
        throw new Error("Assignment identity evidence is incomplete or conflicting.");
      }
      if (ledger.secretFingerprint && ledger.secretFingerprint !== secretFingerprint(secretState.secret)) {
        throw new Error("Assignment identity binding conflicts with the supplied evidence.");
      }
      ledger.secretFingerprint = secretFingerprint(secretState.secret);
      if (ledger.version === 2) ledger.revision += 1;
      return ledger;
    }, { backupMalformed: false });
}

export async function readAccountAssignment(
  username: string,
  paths: AssignmentLedgerPaths = defaultAssignmentLedgerPaths()
): Promise<AccountAssignmentEntry | null> {
  const ledger = await readJsonStrict(paths.ledgerPath, isAssignmentLedger);
  if (!ledger) return null;
  const secretState = await readJsonStrict(paths.secretPath, isSecretState, { backupMalformed: false });
  if (!secretState && !hasAssignmentEvidence(ledger)) return null;
  if (!secretState) throw new Error("Assignment identity secret is unavailable; reconciliation required.");
  requireSecretBinding(ledger, secretState.secret);
  return ledger.assignments[correlationId(secretState.secret, username)] ?? null;
}

export async function reserveAccountAssignments(
  assignments: Array<{ account: ChatGptAccountInput; profile: string }>,
  options: {
    allowAccountReuse?: boolean;
    jobId?: string;
    autoCreateRunId?: string;
    paths?: AssignmentLedgerPaths;
  } = {}
): Promise<AccountAssignmentEntry[]> {
  if (options.autoCreateRunId !== undefined && !validRunId(options.autoCreateRunId)) {
    throw new Error('Auto Create batch identity is invalid.');
  }
  const paths = options.paths ?? defaultAssignmentLedgerPaths();
  const existingLedger = await readJsonStrict(paths.ledgerPath, isAssignmentLedger, { backupMalformed: false });
  const existingSecret = await readJsonStrict(paths.secretPath, isSecretState, { backupMalformed: false });
  if (existingLedger && hasAssignmentEvidence(existingLedger) && !existingSecret) {
    throw new Error("Assignment identity secret is unavailable; reconciliation required.");
  }
  const secret = existingSecret?.secret ?? await assignmentSecret(paths.secretPath);
  if (existingLedger) requireSecretBinding(existingLedger, secret);
  const jobId = options.jobId ?? randomUUID();
  let reserved: AccountAssignmentEntry[] = [];
  await atomicUpdateJson<AssignmentLedger>(
    paths.ledgerPath,
    "account-reservation",
    isAssignmentLedger,
    () => ({ version: 1, secretFingerprint: secretFingerprint(secret), assignments: {} }),
    async (state) => {
      const currentSecret = await readJsonStrict(paths.secretPath, isSecretState, { backupMalformed: false });
      if (!currentSecret || currentSecret.secret !== secret || (!existingSecret && !existingLedger
        && Object.keys(state.assignments).length > 0)) {
        throw new Error("Assignment identity changed; reconciliation required.");
      }
      requireSecretBinding(state, secret);
      if (options.autoCreateRunId && state.version === 2 && state.retiredAutoCreateRuns?.includes(options.autoCreateRunId)) {
        throw new Error('Auto Create batch was stopped. A late reservation cannot reopen it.');
      }
      if (!state.secretFingerprint) state.secretFingerprint = secretFingerprint(secret);
      reserved = assignments.map(({ account, profile }) => {
        const id = correlationId(secret, account.username);
        const existing = state.assignments[id];
        if (existing && !options.allowAccountReuse) {
          throw new Error("Account is already assigned; allowAccountReuse is false.");
        }
        const entry: AccountAssignmentEntry = {
          correlationId: id,
          profile,
          assignedAt: new Date().toISOString(),
          jobId,
          ...(options.autoCreateRunId === undefined ? {} : { autoCreateRunId: options.autoCreateRunId }),
          result: "reserved"
        };
        state.assignments[id] = entry;
        return entry;
      });
      if (state.version === 2) state.revision += 1;
      return state;
    }
  );
  return reserved;
}

// Compare the full reservation after the external process check. A late
// completion or a replacement owner must win over stale cleanup.
export async function releaseStoppedReservation(expected: AccountAssignmentEntry, paths = defaultAssignmentLedgerPaths()) {
  if (expected.result !== "reserved") return false;
  let released = false;
  await atomicUpdateJson<AssignmentLedger>(paths.ledgerPath, "release-stopped-reservation",
    isAssignmentLedger, () => ({ version: 1, assignments: {} }), state => {
      const current = state.assignments[expected.correlationId];
      if (current?.result === "reserved" && current.jobId === expected.jobId &&
          current.profile === expected.profile && current.assignedAt === expected.assignedAt &&
          current.correlationId === expected.correlationId) {
        delete state.assignments[expected.correlationId];
        if (state.version === 2) state.revision += 1;
        released = true;
      }
      return state;
    });
  return released;
}

export async function recordAccountAssignmentResult(
  correlationId: string,
  result: AccountAssignmentEntry["result"],
  options: { profile?: string; jobId?: string; paths?: AssignmentLedgerPaths } = {}
): Promise<AccountAssignmentEntry> {
  if (!/^[A-Za-z0-9_-]{20,}$/.test(correlationId)) throw new Error("Account assignment correlation ID is invalid.");
  if (!["reserved", "success", "failed", "unknown"].includes(result)) throw new Error("Account assignment result is invalid.");
  const paths = options.paths ?? defaultAssignmentLedgerPaths();
  let recorded: AccountAssignmentEntry | undefined;
  await atomicUpdateJson<AssignmentLedger>(
    paths.ledgerPath,
    `account-result-${correlationId.slice(0, 16)}`,
    isAssignmentLedger,
    () => ({ version: 1, assignments: {} }),
    (state) => {
      const current = state.assignments[correlationId];
      if (!current) throw new Error("Account assignment was not reserved.");
      if (options.profile && current.profile !== options.profile) throw new Error("Account assignment profile changed.");
      if (options.jobId && current.jobId !== options.jobId) throw new Error("Account assignment job changed.");
      if ((current.result === "success" || current.result === "failed") && current.result !== result) {
        throw new Error("Account assignment terminal result conflicts with the recorded result.");
      }
      recorded = { ...current, result };
      state.assignments[correlationId] = recorded;
      return state;
    }
  );
  return recorded!;
}

export async function finalizeAssignmentOnce(input: {
  correlationId: string;
  profile: string;
  jobId: string;
  effectId: string;
  result: "success" | "failed" | "unknown";
  paths?: AssignmentLedgerPaths;
}): Promise<AccountAssignmentEffectReceipt> {
  if (!/^[A-Za-z0-9_-]{20,}$/.test(input.correlationId)) throw new Error("Account assignment correlation ID is invalid.");
  if (!input.profile || !input.jobId || !/^[A-Za-z0-9_-]{20,}$/.test(input.effectId)) {
    throw new Error("Account assignment finalization identity is invalid.");
  }
  const paths = input.paths ?? defaultAssignmentLedgerPaths();
  let recorded: AccountAssignmentEffectReceipt | undefined;
  await atomicUpdateJson<AssignmentLedger>(
    paths.ledgerPath,
    `account-effect-${input.effectId.slice(0, 16)}`,
    isAssignmentLedger,
    () => ({ version: 2, revision: 0, assignments: {}, receipts: {} }),
    (current) => {
      const state: AssignmentLedgerV2 = current.version === 2 ? current
        : { version: 2, revision: 0, secretFingerprint: current.secretFingerprint,
          assignments: { ...current.assignments }, receipts: {} };
      const priorReceipt = state.receipts[input.effectId];
      if (priorReceipt) {
        if (priorReceipt.correlationId !== input.correlationId || priorReceipt.profile !== input.profile
          || priorReceipt.jobId !== input.jobId || priorReceipt.result !== input.result) {
          throw new Error("Account assignment effect receipt conflicts with the requested finalization.");
        }
        recorded = priorReceipt;
        return state;
      }
      const assignment = state.assignments[input.correlationId];
      if (!assignment) throw new Error("Account assignment was not reserved.");
      if (assignment.profile !== input.profile) throw new Error("Account assignment profile changed.");
      if (assignment.jobId !== input.jobId) throw new Error("Account assignment job changed.");
      if ((assignment.result === "success" || assignment.result === "failed") && assignment.result !== input.result) {
        throw new Error("Account assignment terminal result conflicts with the recorded result.");
      }
      const committedAt = new Date().toISOString();
      const receiptId = createHash("sha256").update(`assignment-v2:${input.effectId}:${input.result}`).digest("base64url");
      recorded = { effectId: input.effectId, receiptId, correlationId: input.correlationId,
        profile: input.profile, jobId: input.jobId, result: input.result, committedAt };
      return {
        ...state,
        revision: state.revision + 1,
        assignments: { ...state.assignments, [input.correlationId]: { ...assignment, result: input.result } },
        receipts: { ...state.receipts, [input.effectId]: recorded }
      };
    }
  );
  return recorded!;
}

export async function migrateAssignmentLedgerV2(
  paths: AssignmentLedgerPaths = defaultAssignmentLedgerPaths()
): Promise<void> {
  await atomicUpdateJson<AssignmentLedger>(
    paths.ledgerPath,
    "account-ledger-v2-migration",
    isAssignmentLedger,
    () => ({ version: 2, revision: 0, assignments: {}, receipts: {} }),
    (current) => current.version === 2 ? current : {
      version: 2,
      revision: 1,
      secretFingerprint: current.secretFingerprint,
      assignments: { ...current.assignments },
      receipts: {}
    }
  );
}

export async function readAssignmentLedgerForTest(path: string): Promise<AssignmentLedger | null> {
  return readJsonStrict(path, isAssignmentLedger);
}

/** Dispose only the reservation and receipts belonging to this closed profile.
 * Missing entries are already disposed; replacements remain untouched. */
export async function discardClosedProfileAssignment(expected: {
  correlationId?: string; profile: string; jobId: string;
}, paths = defaultAssignmentLedgerPaths()): Promise<void> {
  if (!expected.profile || !expected.jobId) throw new Error("Closed assignment identity is incomplete.");
  await atomicUpdateJson<AssignmentLedger>(paths.ledgerPath, "discard-closed-assignment",
    isAssignmentLedger, () => ({ version: 2, revision: 0, assignments: {}, receipts: {} }), state => {
      let changed = false;
      const matches = (entry: {correlationId:string;profile:string;jobId:string}) =>
        entry.profile === expected.profile && entry.jobId === expected.jobId
        && (!expected.correlationId || entry.correlationId === expected.correlationId);
      for (const [key, entry] of Object.entries(state.assignments)) if (matches(entry)) {
        delete state.assignments[key]; changed = true;
      }
      if (state.version === 2) {
        for (const [key, receipt] of Object.entries(state.receipts)) if (matches(receipt)) {
          delete state.receipts[key]; changed = true;
        }
        if (changed) state.revision += 1;
      }
      return state;
    });
}


/** Reset a drained batch atomically, retaining result receipts and identity binding.
 * Legacy entries require an exact operation recorded by the Stop intent.
 * The retired-run record fences reservations that arrive after reset commits. */
export async function resetAccountAssignmentsForStoppedRun(input: {
  runId: string; operationIds?: readonly string[]; paths?: AssignmentLedgerPaths; signal?: AbortSignal;
}): Promise<number> {
  if (!validRunId(input.runId) || input.operationIds?.some(id => typeof id !== "string" || !id.trim())) {
    throw new Error("Stopped assignment identity is invalid.");
  }
  const paths = input.paths ?? defaultAssignmentLedgerPaths();
  const legacyOperations = new Set(input.operationIds ?? []);
  let removed = 0;
  input.signal?.throwIfAborted();
  await atomicUpdateJson<AssignmentLedger>(paths.ledgerPath, "reset-stopped-assignments",
    isAssignmentLedger, () => ({ version: 2, revision: 0, assignments: {}, receipts: {} }), async current => {
      input.signal?.throwIfAborted();
      const secret = await readJsonStrict(paths.secretPath, isSecretState, { backupMalformed: false });
      if (hasAssignmentEvidence(current)) {
        if (!secret) throw new Error("Assignment identity secret is unavailable; reconciliation required.");
        requireSecretBinding(current, secret.secret);
      }
      input.signal?.throwIfAborted();
      const state: AssignmentLedgerV2 = current.version === 2 ? current : {
        ...current, version: 2, revision: 0, receipts: {}
      };
      for (const [key, entry] of Object.entries(state.assignments)) {
        if (entry.autoCreateRunId === input.runId
          || (entry.autoCreateRunId === undefined && legacyOperations.has(entry.jobId))) {
          delete state.assignments[key];
          removed++;
        }
      }
      const retired = state.retiredAutoCreateRuns ?? [];
      if (!retired.includes(input.runId)) {
        state.retiredAutoCreateRuns = [...retired, input.runId];
        state.revision++;
      } else if (removed) {
        state.revision++;
      }
      return state;
    }, { backupMalformed: false });
  return removed;
}
