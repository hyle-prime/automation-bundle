import { join } from "node:path";
import { AutomationCoordinator } from "./automationCoordinator.js";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";

export type ProfileCreationConfirmationStatus =
  | "not_submitted"
  | "pending"
  | "confirmed"
  | "unknown"
  | "failed";

export interface ProfileCreationLedgerEntry {
  jobId: string;
  profileName: string;
  attemptId: string;
  submissionPerformed: boolean;
  submittedAt?: string;
  confirmationStatus: ProfileCreationConfirmationStatus;
  confirmedProfileId?: string;
  recoveredFromAttemptId?: string;
  errorCode?: string;
  updatedAt: string;
}

interface ProfileCreationLedger {
  version: 1;
  entries: Record<string, ProfileCreationLedgerEntry>;
  updatedAt: string;
}

const coordinators = new Map<string, AutomationCoordinator>();

export function defaultProfileCreationLedgerPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "profile-creation-attempts.json");
}

export function defaultProfileCreationOperationLockPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_RUNTIME_DIR || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "profile-creation-operation.lock");
}

function entryKey(profileName: string): string {
  return profileName.trim().toLocaleLowerCase("en-US");
}

function isEntry(value: unknown): value is ProfileCreationLedgerEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ProfileCreationLedgerEntry>;
  return typeof entry.jobId === "string"
    && typeof entry.profileName === "string"
    && typeof entry.attemptId === "string"
    && typeof entry.submissionPerformed === "boolean"
    && ["not_submitted", "pending", "confirmed", "unknown", "failed"].includes(entry.confirmationStatus ?? "")
    && typeof entry.updatedAt === "string"
    && (entry.submittedAt === undefined || typeof entry.submittedAt === "string")
    && (entry.confirmedProfileId === undefined || /^[a-f0-9]{24}$/.test(entry.confirmedProfileId))
    && (entry.recoveredFromAttemptId === undefined || typeof entry.recoveredFromAttemptId === "string")
    && (entry.errorCode === undefined || typeof entry.errorCode === "string");
}

function isLedger(value: unknown): value is ProfileCreationLedger {
  if (!value || typeof value !== "object") return false;
  const ledger = value as Partial<ProfileCreationLedger>;
  return ledger.version === 1
    && typeof ledger.updatedAt === "string"
    && Boolean(ledger.entries)
    && typeof ledger.entries === "object"
    && Object.values(ledger.entries).every(isEntry);
}

function emptyLedger(now = new Date().toISOString()): ProfileCreationLedger {
  return { version: 1, entries: {}, updatedAt: now };
}

export async function readProfileCreationAttempt(
  profileName: string,
  path = defaultProfileCreationLedgerPath()
): Promise<ProfileCreationLedgerEntry | null> {
  const ledger = await readJsonStrict(path, isLedger);
  return ledger?.entries[entryKey(profileName)] ?? null;
}

/** A slot can lose both its name and its ID between submission and the first callback. */
export async function readSingleCreateAttemptForOperation(
  operationId: string, path = defaultProfileCreationLedgerPath()
): Promise<ProfileCreationLedgerEntry | null> {
  if (!operationId) return null;
  const ledger = await readJsonStrict(path, isLedger);
  const entries = Object.values(ledger?.entries ?? {}).filter((entry) => entry.jobId === operationId);
  const [only] = entries;
  return entries.length === 1 && only ? only : null;
}

export async function readProfileCreationNames(
  path = defaultProfileCreationLedgerPath()
): Promise<string[]> {
  const ledger = await readJsonStrict(path, isLedger);
  return ledger ? Object.values(ledger.entries).map((entry) => entry.profileName) : [];
}

export async function recordProfileCreationAttempt(
  entry: ProfileCreationLedgerEntry,
  path = defaultProfileCreationLedgerPath()
): Promise<ProfileCreationLedgerEntry> {
  await atomicUpdateJson<ProfileCreationLedger>(
    path,
    `profile-creation-${entryKey(entry.profileName)}`,
    isLedger,
    () => emptyLedger(entry.updatedAt),
    (ledger) => ({
      ...ledger,
      entries: { ...ledger.entries, [entryKey(entry.profileName)]: entry },
      updatedAt: entry.updatedAt
    })
  );
  return entry;
}

export async function withProfileCreationOperationLock<T>(
  profileName: string,
  task: () => Promise<T>,
  options: { path?: string; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<T> {
  const path = options.path ?? defaultProfileCreationOperationLockPath();
  let coordinator = coordinators.get(path);
  if (!coordinator) {
    coordinator = new AutomationCoordinator(path);
    coordinators.set(path, coordinator);
  }
  return coordinator.runExclusive(
    `profile-create:${entryKey(profileName)}`,
    task,
    { timeoutMs: options.timeoutMs ?? 30000, signal: options.signal }
  );
}

export async function readProfileCreationLedgerForTest(
  path: string
): Promise<Record<string, ProfileCreationLedgerEntry> | null> {
  return (await readJsonStrict(path, isLedger))?.entries ?? null;
}
