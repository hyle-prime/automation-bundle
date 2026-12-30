import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { atomicUpdateJson, atomicWriteFile, readJsonStrict } from "../utils/atomicFile.js";
import {
  AUTO_CREATE_MAX_SLOTS,
  AUTO_CREATE_PROFILE_ID,
  type AutoCreatePersistedSlot,
  type AutoCreateRegistry,
  type AutoCreateSupervisorMode
} from "./autoCreateTypes.js";

export function defaultAutoCreateRegistryPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "auto-create-registry.json");
}

function validMode(value: unknown): value is AutoCreateSupervisorMode {
  return value === "stopped" || value === "paused" || value === "running";
}

const storedSlotKeys = [
  "slot", "operationId", "ownerGeneration", "ownerRevision", "state", "profileName", "profileId", "accountRuntimeId", "accountCorrelationId",
  "accountMasked", "accountState", "proxyMasked", "previousProxyMasked", "pendingProxyMasked", "pendingProxyProtocol",
  "proxyProvider", "proxyLatencyMs", "loginAttempts", "proxyFailureCount", "offerCheckFailures", "reviewReason", "createdAt", "updatedAt",
  "closedObservedAt", "cleanupIntentAt", "localProfileDirectory", "phaseEnteredAt", "deadlineAt",
  "workflowLeaseId", "workflowLeaseState", "workflowLeaseRevision", "workflowLeaseUpdatedAt",
  "closeReason", "closeInitiator", "closeIntentId", "closeReceiptId", "lastCompletionEventId", "completionReceiptId"
] as const;
const numericSlotKeys = new Set<string>(["slot", "ownerGeneration", "ownerRevision", "proxyLatencyMs", "loginAttempts",
  "proxyFailureCount", "offerCheckFailures", "workflowLeaseRevision"]);

function registryForDisk(registry: AutoCreateRegistry): AutoCreateRegistry {
  const invalid = () => new Error("Invalid Auto Create registry state.");
  if (!registry || !Array.isArray(registry.slots)) throw invalid();
  const { version, runId, mode, generation, targetSlots, updatedAt } = registry;
  const slots = Array.from(registry.slots, (slot) => {
    if (!slot || typeof slot !== "object" || Array.isArray(slot)) throw invalid();
    const record: Record<string, unknown> = {};
    for (const key of storedSlotKeys) {
      const value = slot[key];
      if (value === undefined) continue;
      if (typeof value !== (numericSlotKeys.has(key) ? "number" : "string")) throw invalid();
      record[key] = value;
    }
    if (!validSlot(record)) throw invalid();
    return record;
  });
  const result = { version, runId, mode, generation, targetSlots, updatedAt, slots };
  if (!isAutoCreateRegistry(result)) throw invalid();
  return result;
}

function validSlot(value: unknown): value is AutoCreatePersistedSlot {
  if (!value || typeof value !== "object") return false;
  const slot = value as Partial<AutoCreatePersistedSlot>;
  const states = new Set([
    "ACCOUNT_QUEUED", "PROXY_POOL_LOADING", "PROXY_MEASURING", "PROXY_SELECTED", "CREATE_INTENT", "CREATING",
    "CREATE_UNKNOWN", "STARTING", "START_UNKNOWN", "WINDOW_WAITING", "ARRANGING", "LOGIN_PENDING",
    "LOGIN_UNCONFIRMED", "RUNNING", "WORKFLOW_ACTIVE", "TERMINAL_SUCCESS", "TERMINAL_FAILURE",
    "CLOSE_OBSERVED", "STALE_ISOLATED",
    "PROXY_SUSPECT", "STOPPING_FOR_PROXY", "PROXY_REPLACING", "RESTARTING", "PROFILE_CLOSED_GRACE",
    "CLEANUP_PENDING", "CLEANING_LOCAL_CACHE", "SLOT_EMPTY", "FAILED", "PAUSED", "STOPPED"
  ]);
  const allowed = new Set<string>([...storedSlotKeys, "lastError"]);
  return Number.isInteger(slot.slot) && Number(slot.slot) >= 1 && Number(slot.slot) <= AUTO_CREATE_MAX_SLOTS
    && typeof slot.operationId === "string" && slot.operationId.length > 0
    && (slot.ownerGeneration === undefined || (Number.isInteger(slot.ownerGeneration) && slot.ownerGeneration >= 0))
    && (slot.ownerRevision === undefined || (Number.isInteger(slot.ownerRevision) && slot.ownerRevision >= 1))
    && typeof slot.state === "string" && states.has(slot.state)
    && typeof slot.loginAttempts === "number" && Number.isInteger(slot.loginAttempts) && slot.loginAttempts >= 0
    && typeof slot.proxyFailureCount === "number" && Number.isInteger(slot.proxyFailureCount) && slot.proxyFailureCount >= 0
    && (slot.proxyProvider === undefined || slot.proxyProvider === "cliproxy" || slot.proxyProvider === "trustsource")
    && (slot.offerCheckFailures === undefined || (Number.isInteger(slot.offerCheckFailures) && slot.offerCheckFailures >= 0))
    && (slot.reviewReason === undefined || ["offer_upgrade", "offer_unconfirmed", "login_unconfirmed",
      "login_timeout_or_page_slow", "start_unconfirmed", "retry_unconfirmed", "slot_expired_unconfirmed"].includes(slot.reviewReason))
    && (slot.workflowLeaseRevision === undefined
      || (Number.isInteger(slot.workflowLeaseRevision) && slot.workflowLeaseRevision >= 1))
    && typeof slot.createdAt === "string" && typeof slot.updatedAt === "string"
    && (slot.profileId === undefined || AUTO_CREATE_PROFILE_ID.test(slot.profileId))
    && Object.keys(slot).every((key) => allowed.has(key));
}

export function isAutoCreateRegistry(value: unknown): value is AutoCreateRegistry {
  if (!value || typeof value !== "object") return false;
  const registry = value as Partial<AutoCreateRegistry>;
  return registry.version === 1
    && typeof registry.runId === "string"
    && validMode(registry.mode)
    && Number.isInteger(registry.generation) && Number(registry.generation) >= 0
    && Number.isInteger(registry.targetSlots) && Number(registry.targetSlots) >= 1
    && Number(registry.targetSlots) <= AUTO_CREATE_MAX_SLOTS
    && Array.isArray(registry.slots) && registry.slots.every(validSlot)
    && new Set(registry.slots.map((slot) => slot.slot)).size === registry.slots.length
    && typeof registry.updatedAt === "string";
}

export function emptyAutoCreateRegistry(targetSlots = 9, now = new Date().toISOString()): AutoCreateRegistry {
  return { version: 1, runId: randomUUID(), mode: "stopped", generation: 0,
    targetSlots: Math.min(AUTO_CREATE_MAX_SLOTS, Math.max(1, Math.floor(targetSlots))), slots: [], updatedAt: now };
}

export async function readAutoCreateRegistry(
  path = defaultAutoCreateRegistryPath()
): Promise<AutoCreateRegistry> {
  const registry = await readJsonStrict(path, isAutoCreateRegistry, { backupMalformed: false }) ?? emptyAutoCreateRegistry();
  // A persisted run is evidence for reconciliation, never permission to resume.
  return { ...registry, mode: "stopped" };
}

export async function updateAutoCreateRegistry(
  operationId: string,
  update: (registry: AutoCreateRegistry) => AutoCreateRegistry | Promise<AutoCreateRegistry>,
  path = defaultAutoCreateRegistryPath()
): Promise<AutoCreateRegistry> {
  let runtime: AutoCreateRegistry | undefined;
  const stored = await atomicUpdateJson(path, `auto-create-${operationId}`, isAutoCreateRegistry,
    () => emptyAutoCreateRegistry(), async (current) => {
      const next = await update(current);
      const record = registryForDisk(next);
      runtime = next;
      return record;
    }, { backupMalformed: false });
  return runtime ?? stored;
}

export async function writeAutoCreateRegistry(
  registry: AutoCreateRegistry,
  operationId: string,
  path = defaultAutoCreateRegistryPath()
): Promise<AutoCreateRegistry> {
  registryForDisk(registry);
  return updateAutoCreateRegistry(operationId, () => registry, path);
}

/** Historical owners are evidence only and never capacity for a later run. */
export async function archiveAutoCreateRun(registry: AutoCreateRegistry): Promise<void> {
  const record = registryForDisk(registry);
  const key = createHash("sha256").update(`${record.runId}:${record.generation}`).digest("hex");
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  await atomicWriteFile(join(base, "GoLogin UI Automation", "auto-create-history", `${key}.json`),
    JSON.stringify(record, null, 2));
}
