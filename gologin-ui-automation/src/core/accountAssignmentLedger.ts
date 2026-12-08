import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ChatGptAccountInput } from "./chatgptLoginTypes.js";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";

interface SecretState { version: 1; secret: string }
interface AssignmentEntry {
  correlationId: string;
  profile: string;
  assignedAt: string;
  jobId: string;
  result: "reserved" | "success" | "failed" | "unknown";
}
interface AssignmentLedger { version: 1; assignments: Record<string, AssignmentEntry> }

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
  return state.version === 1 && Boolean(state.assignments) && typeof state.assignments === "object";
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

export async function reserveAccountAssignments(
  assignments: Array<{ account: ChatGptAccountInput; profile: string }>,
  options: {
    allowAccountReuse?: boolean;
    jobId?: string;
    paths?: AssignmentLedgerPaths;
  } = {}
): Promise<AssignmentEntry[]> {
  const paths = options.paths ?? defaultAssignmentLedgerPaths();
  const secret = await assignmentSecret(paths.secretPath);
  const jobId = options.jobId ?? randomUUID();
  let reserved: AssignmentEntry[] = [];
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
          throw new Error(`Account ${id.slice(0, 10)}… is already assigned to ${existing.profile}; allowAccountReuse is false.`);
        }
        const entry: AssignmentEntry = {
          correlationId: id,
          profile,
          assignedAt: new Date().toISOString(),
          jobId,
          result: "reserved"
        };
        state.assignments[id] = entry;
        return entry;
      });
      return state;
    }
  );
  return reserved;
}

export async function readAssignmentLedgerForTest(path: string): Promise<AssignmentLedger | null> {
  return readJsonStrict(path, isAssignmentLedger);
}
