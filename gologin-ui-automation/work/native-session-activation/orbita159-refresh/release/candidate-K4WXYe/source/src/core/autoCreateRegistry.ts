import { autoCreateEffectId } from "./autoCreateControlStore.js";
import { isBrowserIdentity } from "./autoCreateProcessOwnership.js";
import { normalizeEvidence } from "./autoCreateEvidence.js";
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
  "slot", "operationId", "ownerGeneration", "ownerRevision", "state", "networkMode", "noiStage", "noiRequestId", "noiCloseDispatch", "noiOfferTerminalId", "profileName", "profileId", "accountRuntimeId", "accountCorrelationId",
  "accountMasked", "accountReviewDigest", "accountState", "proxyMasked", "previousProxyMasked", "pendingProxyMasked", "pendingProxyProtocol",
  "proxyProvider", "proxyLatencyMs", "loginAttempts", "proxyFailureCount", "offerCheckFailures", "reviewReason", "createdAt", "updatedAt",
  "closedObservedAt", "cleanupIntentAt", "localProfileDirectory", "noiProcessIdentity",
  "browserProcessIdentity", "cleanupStopDispatch", "cleanupCacheDispatch", "phaseEnteredAt", "deadlineAt",
  "workflowLeaseId", "workflowLeaseState", "workflowLeaseRevision", "workflowLeaseUpdatedAt",
  "closeReason", "closeInitiator", "closeIntentId", "closeReceiptId", "deadlineStopDispatch", "lastCompletionEventId", "completionReceiptId"
] as const;
const numericSlotKeys = new Set<string>(["slot", "ownerGeneration", "ownerRevision", "proxyLatencyMs", "loginAttempts",
  "proxyFailureCount", "offerCheckFailures", "workflowLeaseRevision"]);

export function registryForDisk(registry: AutoCreateRegistry): AutoCreateRegistry {
  const invalid = () => new Error("Invalid Auto Create registry state.");
  if (!registry || !Array.isArray(registry.slots)) throw invalid();
  const { version, runId, mode, generation, targetSlots, updatedAt } = registry;
  if (registry.noiOfferReceipts !== undefined && !Array.isArray(registry.noiOfferReceipts)) throw invalid();
  if (registry.detachedNoiOwners !== undefined && !Array.isArray(registry.detachedNoiOwners)) throw invalid();
  const storeSlot = (slot: AutoCreatePersistedSlot) => {
    if (!slot || typeof slot !== "object" || Array.isArray(slot)) throw invalid();
    const record: Record<string, unknown> = {};
    for (const key of storedSlotKeys) {
      const value = slot[key];
      if (value === undefined) continue;
      if (typeof value !== (numericSlotKeys.has(key) ? "number" : "string")) throw invalid();
      record[key] = value;
    }
    const evidence = normalizeEvidence(slot.evidence);
    if (evidence) record.evidence = evidence;
    if (!validSlot(record)) throw invalid();
    return record;
  };
  if (registry.detachedNoiLoginOwners !== undefined && !Array.isArray(registry.detachedNoiLoginOwners)) throw invalid();
  if (registry.closedNoiReviews !== undefined && !Array.isArray(registry.closedNoiReviews)) throw invalid();
  const closedNoiReviews = registry.closedNoiReviews?.map(storeSlot);
  const detachedNoiLoginOwners = registry.detachedNoiLoginOwners?.map(storeSlot);
  const slots = Array.from(registry.slots, storeSlot);
  const detachedNoiOwners = registry.detachedNoiOwners?.map(storeSlot);
  const noiOfferReceipts = registry.noiOfferReceipts?.map(({ terminalId, operationId, profileId, generation,
    requestId, revision, observationId, attemptId, documentId }) =>
    ({ terminalId, operationId, profileId, generation, requestId, revision, observationId, attemptId, documentId }));
  const reviewSalt = registry.reviewSalt;
  const reviewRecords = registry.reviewRecords?.map(({ operationId, profileId, profileName, accountMasked, accountReviewDigest, reason, closedAt }) =>
    ({ operationId, profileId, profileName, accountMasked, accountReviewDigest, reason, closedAt }));
  const assignmentResetPending = registry.assignmentResetPending === undefined ? undefined : structuredClone(registry.assignmentResetPending);
  const result = { version, runId, mode, generation, targetSlots, updatedAt, slots,
    ...(assignmentResetPending === undefined ? {} : { assignmentResetPending }),
    ...(reviewSalt ? { reviewSalt } : {}), ...(reviewRecords ? { reviewRecords } : {}),
    ...(detachedNoiOwners ? { detachedNoiOwners } : {}),
    ...(detachedNoiLoginOwners ? { detachedNoiLoginOwners } : {}),
    ...(closedNoiReviews ? { closedNoiReviews } : {}),
    ...(noiOfferReceipts ? { noiOfferReceipts } : {}) };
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
  const allowed = new Set<string>([...storedSlotKeys, "lastError", "evidence"]);
  return Number.isInteger(slot.slot) && Number(slot.slot) >= 1 && Number(slot.slot) <= AUTO_CREATE_MAX_SLOTS
    && storedSlotKeys.every((key) => slot[key] === undefined
      || typeof slot[key] === (numericSlotKeys.has(key) ? "number" : "string"))
    && (slot.lastError === undefined || typeof slot.lastError === "string")
    && typeof slot.operationId === "string" && slot.operationId.length > 0
    && (slot.ownerGeneration === undefined || (Number.isInteger(slot.ownerGeneration) && slot.ownerGeneration >= 0))
    && (slot.ownerRevision === undefined || (Number.isInteger(slot.ownerRevision) && slot.ownerRevision >= 1))
    && typeof slot.state === "string" && states.has(slot.state)
    && (slot.networkMode === undefined || slot.networkMode === "gologin" || slot.networkMode === "noi")
    && (slot.noiStage === undefined || slot.networkMode === "noi" && ["CREATE_MAY_HAVE_RUN", "BOOTSTRAP_PENDING",
      "PROXY_MAY_HAVE_RUN", "CONNECTIVITY_PENDING", "LOGIN_MAY_HAVE_RUN", "LOGIN_DISPATCHED"].includes(slot.noiStage))
    && (slot.noiRequestId === undefined || slot.networkMode === "noi" &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(slot.noiRequestId))
    && (slot.browserProcessIdentity === undefined || (slot.networkMode !== "noi"
      && typeof slot.profileId === "string" && AUTO_CREATE_PROFILE_ID.test(slot.profileId)
      && isBrowserIdentity(slot.browserProcessIdentity)))
    && (slot.cleanupStopDispatch === undefined && slot.cleanupCacheDispatch === undefined
      || (slot.networkMode !== "noi"
        && ["CLEANUP_PENDING", "WORKFLOW_ACTIVE", "CLOSE_OBSERVED", "TERMINAL_SUCCESS", "TERMINAL_FAILURE",
          "STALE_ISOLATED"].includes(slot.state)
        && typeof slot.profileId === "string" && AUTO_CREATE_PROFILE_ID.test(slot.profileId)
        && !!slot.profileName?.trim()
        && (slot.cleanupStopDispatch === undefined || slot.cleanupStopDispatch === "may_have_run")
        && (slot.cleanupCacheDispatch === undefined || slot.cleanupCacheDispatch === "may_have_run" && !!slot.closeReceiptId?.trim())))
    && (slot.noiProcessIdentity === undefined || slot.networkMode === "noi" && typeof slot.noiProcessIdentity === "string"
      && /^[1-9][0-9]{0,9}:[0-9]{17,19}$/.test(slot.noiProcessIdentity))
    && (slot.noiCloseDispatch === undefined || slot.networkMode === "noi" && slot.noiCloseDispatch === "may_have_run")
    && (slot.deadlineStopDispatch === undefined || (slot.deadlineStopDispatch === "may_have_run"
      && typeof slot.profileName === "string" && !!slot.profileName.trim()
      && typeof slot.profileId === "string" && AUTO_CREATE_PROFILE_ID.test(slot.profileId)
      && typeof slot.closeIntentId === "string" && !!slot.closeIntentId.trim() && !slot.noiCloseDispatch))
    && (slot.noiOfferTerminalId === undefined || slot.networkMode === "noi" && typeof slot.noiOfferTerminalId === "string" && slot.noiOfferTerminalId === `offer-exhausted:${slot.operationId}`)
    && (slot.noiStage === undefined || slot.noiStage === "CREATE_MAY_HAVE_RUN" ||
      (typeof slot.profileName === "string" && !!slot.profileName && typeof slot.profileId === "string" && AUTO_CREATE_PROFILE_ID.test(slot.profileId)))
    && (slot.noiStage === undefined || ["CREATE_MAY_HAVE_RUN", "BOOTSTRAP_PENDING"].includes(slot.noiStage) || !!slot.noiRequestId)
    && typeof slot.loginAttempts === "number" && Number.isInteger(slot.loginAttempts) && slot.loginAttempts >= 0
    && typeof slot.proxyFailureCount === "number" && Number.isInteger(slot.proxyFailureCount) && slot.proxyFailureCount >= 0
    && (slot.proxyProvider === undefined || slot.proxyProvider === "cliproxy" || slot.proxyProvider === "trustsource")
    && (slot.offerCheckFailures === undefined || (Number.isInteger(slot.offerCheckFailures) && slot.offerCheckFailures >= 0))
    && (slot.accountReviewDigest === undefined || /^[a-f0-9]{64}$/.test(slot.accountReviewDigest))
    && (slot.reviewReason === undefined || ["offer_upgrade", "handoff_unconfirmed", "offer_unconfirmed", "login_unconfirmed", "success_owner_unconfirmed",
      "login_timeout_or_page_slow", "start_unconfirmed", "retry_unconfirmed", "slot_expired_unconfirmed", "email_verification_after_totp"].includes(slot.reviewReason))
    && (slot.workflowLeaseRevision === undefined
      || (Number.isInteger(slot.workflowLeaseRevision) && slot.workflowLeaseRevision >= 1))
    && typeof slot.createdAt === "string" && typeof slot.updatedAt === "string"
    && (slot.profileId === undefined || AUTO_CREATE_PROFILE_ID.test(slot.profileId))
    && Object.keys(slot).every((key) => allowed.has(key));
}

/** Shape of a quarantined owner only. Live process and native release evidence must be checked by the writer. */
export function isClosedNoiReview(slot: AutoCreatePersistedSlot): boolean {
  if (!validSlot(slot) || slot.networkMode !== "noi" || !slot.operationId.trim()
    || !Number.isSafeInteger(slot.ownerGeneration) || !slot.profileName?.trim() || !slot.profileId
    || !slot.accountRuntimeId?.trim() || !slot.accountCorrelationId?.trim()
    || !Number.isFinite(Date.parse(slot.closedObservedAt ?? ""))
    || slot.workflowLeaseId !== undefined || slot.workflowLeaseState !== undefined
    || slot.workflowLeaseRevision !== undefined || slot.workflowLeaseUpdatedAt !== undefined
    || slot.completionReceiptId !== undefined || slot.lastCompletionEventId !== undefined
    || slot.closeReceiptId !== undefined || slot.noiOfferTerminalId !== undefined
    || slot.noiCloseDispatch !== undefined || slot.cleanupIntentAt !== undefined || slot.evidence !== undefined) return false;
  if (slot.state === "STALE_ISOLATED") {
    return slot.noiStage === "BOOTSTRAP_PENDING" && slot.accountState === "reserved" && slot.noiRequestId === undefined
      && (slot.reviewReason === "start_unconfirmed" || slot.reviewReason === "retry_unconfirmed")
      && slot.closeIntentId === undefined && slot.deadlineStopDispatch === undefined
      && slot.closeReason === undefined && slot.closeInitiator === undefined;
  }
  return slot.state === "CLEANUP_PENDING" && slot.noiStage === "LOGIN_DISPATCHED" && slot.accountState === "login_pending"
    && (slot.reviewReason === undefined || slot.reviewReason === "slot_expired_unconfirmed")
    && slot.closeReason === "slot_expired" && slot.closeInitiator === "slot_deadline"
    && slot.deadlineStopDispatch === "may_have_run"
    && slot.closeIntentId === autoCreateEffectId({ generation: slot.ownerGeneration!, operationId: slot.operationId }, "SLOT_EXPIRY_STOP");
}

export function isAutoCreateRegistry(value: unknown): value is AutoCreateRegistry {
  if (!value || typeof value !== "object") return false;
  const registry = value as Partial<AutoCreateRegistry>;
  return registry.version === 1
    && typeof registry.runId === "string"
    && validMode(registry.mode)
    && (registry.assignmentResetPending === undefined || (
      registry.mode === "stopped" && !!registry.assignmentResetPending
      && registry.assignmentResetPending.runId === registry.runId
      && Array.isArray(registry.assignmentResetPending.operationIds)
      && registry.assignmentResetPending.operationIds.every(id => typeof id === "string" && !!id.trim())
      && new Set(registry.assignmentResetPending.operationIds).size === registry.assignmentResetPending.operationIds.length
      && Object.keys(registry.assignmentResetPending).length === 2))
    && Number.isInteger(registry.generation) && Number(registry.generation) >= 0
    && Number.isInteger(registry.targetSlots) && Number(registry.targetSlots) >= 1
    && Number(registry.targetSlots) <= AUTO_CREATE_MAX_SLOTS
    && (registry.reviewSalt === undefined || /^[a-f0-9]{64}$/.test(registry.reviewSalt))
    && (registry.reviewRecords === undefined || Array.isArray(registry.reviewRecords) && !!registry.reviewSalt
      && registry.reviewRecords.every(r => !!r && typeof r.operationId === "string" && !!r.operationId
        && typeof r.profileName === "string" && !!r.profileName && AUTO_CREATE_PROFILE_ID.test(r.profileId)
        && typeof r.accountMasked === "string" && !!r.accountMasked && /^[a-f0-9]{64}$/.test(r.accountReviewDigest)
        && r.reason === "email_verification_after_totp" && typeof r.closedAt === "string" && Number.isFinite(Date.parse(r.closedAt))
        && Object.keys(r).length === 7)
      && new Set(registry.reviewRecords.map(r => r.operationId)).size === registry.reviewRecords.length)
    && Array.isArray(registry.slots) && registry.slots.every(validSlot)
    && new Set(registry.slots.map((slot) => slot.slot)).size === registry.slots.length
    && new Set(registry.slots.map((slot) => slot.operationId)).size === registry.slots.length
    && (["profileId", "accountCorrelationId"] as const).every((key) => {
      const ids = registry.slots!.map((slot) => slot[key]).filter((id): id is string => typeof id === "string" && id.length > 0);
      return new Set(ids).size === ids.length;
    })
    && (registry.detachedNoiOwners === undefined || Array.isArray(registry.detachedNoiOwners)
      && registry.detachedNoiOwners.every((slot) => validSlot(slot) && slot.networkMode === "noi"
        && Number.isSafeInteger(slot.ownerGeneration) && typeof slot.profileName === "string" && !!slot.profileName
        && typeof slot.profileId === "string" && AUTO_CREATE_PROFILE_ID.test(slot.profileId)
        && typeof slot.workflowLeaseId === "string" && !!slot.workflowLeaseId
        && ["active", "terminal_success", "terminal_failure", "owner_lost"].includes(slot.workflowLeaseState ?? "")
        && Number.isSafeInteger(slot.workflowLeaseRevision) && Number(slot.workflowLeaseRevision) >= 1)
      && new Set(registry.detachedNoiOwners.map(slot => slot.operationId)).size === registry.detachedNoiOwners.length
      && new Set(registry.detachedNoiOwners.map(slot => slot.profileId)).size === registry.detachedNoiOwners.length
      && registry.detachedNoiOwners.every(owner => !registry.slots!.some(slot =>
        slot.operationId === owner.operationId || slot.profileId === owner.profileId)))
    && (registry.detachedNoiLoginOwners === undefined || Array.isArray(registry.detachedNoiLoginOwners)
      && registry.detachedNoiLoginOwners.every(slot => validSlot(slot) && slot.networkMode === "noi"
        && slot.state === "LOGIN_PENDING" && slot.noiStage === "LOGIN_DISPATCHED"
        && slot.accountState === "login_pending" && Number.isSafeInteger(slot.ownerGeneration)
        && !!slot.profileName && AUTO_CREATE_PROFILE_ID.test(slot.profileId ?? "")
        && !!slot.accountCorrelationId && !slot.workflowLeaseId && !slot.workflowLeaseState
        && !slot.completionReceiptId && !slot.lastCompletionEventId
        && !slot.closeIntentId && !slot.closeReceiptId && !slot.noiCloseDispatch)
      && new Set(registry.detachedNoiLoginOwners.map(slot => slot.operationId)).size === registry.detachedNoiLoginOwners.length
      && new Set(registry.detachedNoiLoginOwners.map(slot => slot.profileId)).size === registry.detachedNoiLoginOwners.length
      && registry.detachedNoiLoginOwners.every(owner => ![...registry.slots!, ...(registry.detachedNoiOwners ?? [])].some(slot =>
        slot.operationId === owner.operationId || slot.profileId === owner.profileId)))
    && (registry.closedNoiReviews === undefined || Array.isArray(registry.closedNoiReviews)
      && registry.closedNoiReviews.every(isClosedNoiReview)
      && (["operationId", "profileId", "accountCorrelationId", "accountRuntimeId", "noiRequestId"] as const).every(key => {
        const owners = [...registry.slots!, ...(registry.detachedNoiOwners ?? []), ...(registry.detachedNoiLoginOwners ?? [])];
        const seen = new Set(owners.map(owner => owner[key]));
        for (const review of registry.closedNoiReviews!) {
          const id = review[key];
          if (id === undefined) continue;
          if (seen.has(id)) return false;
          seen.add(id);
        }
        return true;
      }))
    && (() => {
      const owners = [...registry.slots!, ...(registry.detachedNoiOwners ?? []), ...(registry.detachedNoiLoginOwners ?? [])];
      const ids = owners.map((owner) => owner.accountCorrelationId).filter((id): id is string => typeof id === "string" && id.length > 0);
      return new Set(ids).size === ids.length;
    })()
    && (registry.noiOfferReceipts === undefined || Array.isArray(registry.noiOfferReceipts) &&
      registry.noiOfferReceipts.every(r => !!r && typeof r.operationId === "string" && !!r.operationId &&
        r.terminalId === `offer-exhausted:${r.operationId}` && typeof r.profileId === "string" &&
        AUTO_CREATE_PROFILE_ID.test(r.profileId) && Number.isSafeInteger(r.generation) && r.generation >= 0 &&
        typeof r.requestId === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(r.requestId) &&
        [r.revision, r.observationId, r.attemptId, r.documentId].every(x => typeof x === "string" && x.length > 0 && x.length <= 128) &&
        Object.keys(r).length === 9) &&
      new Set(registry.noiOfferReceipts.map(r => r.terminalId)).size === registry.noiOfferReceipts.length)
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
  return { ...registryForDisk(registry), mode: "stopped" };
}

/** One supervisor owns a snapshot. Compare the last durable image under the
 * same file lock as the next write, including the initially absent case. */
export function createAutoCreateRegistrySession(path = defaultAutoCreateRegistryPath()) {
  let expected: string | null | undefined;
  return {
    async loadRegistry(): Promise<AutoCreateRegistry> {
      const disk = await readJsonStrict(path, isAutoCreateRegistry, { backupMalformed: false });
      expected = disk ? JSON.stringify(disk) : null;
      return disk ? { ...registryForDisk(disk), mode: "stopped" } : emptyAutoCreateRegistry();
    },
    async saveRegistry(registry: AutoCreateRegistry, operationId: string): Promise<AutoCreateRegistry> {
      const next = registryForDisk(registry);
      const absent = emptyAutoCreateRegistry();
      const snapshot = expected;
      await atomicUpdateJson(path, `auto-create-${operationId}`, isAutoCreateRegistry,
        () => absent, current => {
          if (snapshot === undefined || (current === absent ? null : JSON.stringify(current)) !== snapshot) {
            throw new Error("Auto Create ownership changed on disk. Reconciliation required.");
          }
          return next;
        }, { backupMalformed: false });
      expected = JSON.stringify(next);
      return registry;
    }
  };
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
  const key = createHash("sha256").update(JSON.stringify(record)).digest("hex");
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  await atomicWriteFile(join(base, "GoLogin UI Automation", "auto-create-history", `${key}.json`),
    JSON.stringify(record, null, 2));
}
