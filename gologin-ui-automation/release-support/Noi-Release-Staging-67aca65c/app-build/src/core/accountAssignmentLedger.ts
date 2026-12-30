import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ChatGptAccountInput } from "./chatgptLoginTypes.js";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";

interface SecretState { version: 1; secret: string }
export interface AccountAssignmentEntry {
  correlationId: string;
  profile: string;
  assignedAt: string;
  jobId: string;
  result: "reserved" | "success" | "failed" | "unknown";
}
interface AssignmentLedgerV1 { version: 1; assignments: Record<string, AccountAssignmentEntry> }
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
  revision: number;
  assignments: Record<string, AccountAssignmentEntry>;
  receipts: Record<string, AccountAssignmentEffectReceipt>;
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
    && typeof (value as Partial<SecretState>).secret === "string";
}

function isAssignmentLedger(value: unknown): value is AssignmentLedger {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<AssignmentLedger>;
  if (!Boolean(state.assignments) || typeof state.assignments !== "object") return false;
  if (state.version === 1) return true;
  const v2 = value as Partial<AssignmentLedgerV2>;
  return v2.version === 2 && Number.isInteger(v2.revision) && Number(v2.revision) >= 0
    && Boolean(v2.receipts) && typeof v2.receipts === "object"
    && Object.values(v2.receipts ?? {}).every((receipt) => Boolean(receipt)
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

export async function readAccountAssignment(
  username: string,
  paths: AssignmentLedgerPaths = defaultAssignmentLedgerPaths()
): Promise<AccountAssignmentEntry | null> {
  const secret = await assignmentSecret(paths.secretPath);
  const ledger = await readJsonStrict(paths.ledgerPath, isAssignmentLedger);
  return ledger?.assignments[correlationId(secret, username)] ?? null;
}

export async function reserveAccountAssignments(
  assignments: Array<{ account: ChatGptAccountInput; profile: string }>,
  options: {
    allowAccountReuse?: boolean;
    jobId?: string;
    paths?: AssignmentLedgerPaths;
  } = {}
): Promise<AccountAssignmentEntry[]> {
  const paths = options.paths ?? defaultAssignmentLedgerPaths();
  const secret = await assignmentSecret(paths.secretPath);
  const jobId = options.jobId ?? randomUUID();
  let reserved: AccountAssignmentEntry[] = [];
  await atomicUpdateJson<AssignmentLedger>(
    paths.ledgerPath,
    "account-reservation",
    isAssignmentLedger,
    () => ({ version: 1, assignments: {} }),
    (state) => {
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
        : { version: 2, revision: 0, assignments: { ...current.assignments }, receipts: {} };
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
      assignments: { ...current.assignments },
      receipts: {}
    }
  );
}

export async function readAssignmentLedgerForTest(path: string): Promise<AssignmentLedger | null> {
  return readJsonStrict(path, isAssignmentLedger);
}
