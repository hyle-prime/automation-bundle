import { createHmac, randomBytes } from "node:crypto";
import { isEvidenceReason } from "../core/autoCreateEvidence.js";
import type { AutoCreateProfileState } from "../core/autoCreateTypes.js";

export interface AutoCreateDiagnostic {
  component: string;
  eventCode: string;
  generation?: number;
  slot?: number;
  operationId?: string;
  ownerId?: string;
  attemptId?: string;
  requestId?: string;
  profileId?: string;
  runId?: string;
  stage?: string;
  previousState?: string;
  nextState?: string;
  reasonCode?: string;
  evidenceType?: string;
  result?: string;
  queueElapsedMs?: number;
  lockElapsedMs?: number;
  operationElapsedMs?: number;
  callbackElapsedMs?: number;
  totalElapsedMs?: number;
}

const states: readonly AutoCreateProfileState[] = [
  "ACCOUNT_QUEUED", "PROXY_POOL_LOADING", "PROXY_MEASURING", "PROXY_SELECTED", "CREATE_INTENT",
  "CREATING", "CREATE_UNKNOWN", "STARTING", "START_UNKNOWN", "WINDOW_WAITING", "ARRANGING",
  "LOGIN_PENDING", "LOGIN_UNCONFIRMED", "RUNNING", "WORKFLOW_ACTIVE", "TERMINAL_SUCCESS",
  "TERMINAL_FAILURE", "CLOSE_OBSERVED", "STALE_ISOLATED", "PROXY_SUSPECT", "STOPPING_FOR_PROXY",
  "PROXY_REPLACING", "RESTARTING", "PROFILE_CLOSED_GRACE", "CLEANUP_PENDING", "CLEANING_LOCAL_CACHE",
  "SLOT_EMPTY", "FAILED", "PAUSED", "STOPPED"
];
export const inventoryReasons: readonly string[] = [
  "BROWSER_COMMAND_UNAVAILABLE", "AMBIGUOUS_DIRECTORY", "ACCESS_DENIED", "TIMEOUT", "EXECUTABLE_MISSING",
  "OTHER", "INVALID_JSON", "INCOMPLETE_INVENTORY", "INVALID_COMMAND", "INVALID_DIRECTORY", "DUPLICATE_PROCESS",
  "INVALID_IDENTITY", "IDENTITY_CONFLICT", "CANCELLED", "UNCONFIRMED", "PROCESS_ABSENT", "IDENTITY_MISSING",
  "PROCESS_PRESENT", "NATIVE_UNCONFIRMED", "IDENTITY_MISMATCH", "STALE_OBSERVATION", "PERSISTENT", "RECOVERED", "DISAPPEARED", "PID_REUSED"
];
const labels = {
  component: ["supervisor", "production", "coordinator", "login"],
  eventCode: ["CLOSED_OBSERVATION", "INVENTORY_STARTED", "INVENTORY_RUNNING", "INVENTORY_ABSENT", "INVENTORY_UNKNOWN",
    "INVENTORY_RETRIED", "RECONCILIATION_REQUIRED", "ADMISSION_RESUMED", "SLOT_RETAINED", "SLOT_RELEASED", "SLOT_COMMITTED", "COMPLETION_RECEIVED", "COMPLETION_STALE", "COMPLETION_DUPLICATE",
    "STORE_FAILED", "proxy_request_result", "proxy_status_result", "login_observation", "timing"],
  stage: ["request", "status", "queue", "lock", "execution", "callback", "admission"],
  evidenceType: ["observed", "unconfirmed", "conflicting", "missing"],
  previousState: states, nextState: states,
  result: ["APPLIED", "PENDING", "UNKNOWN", "REJECTED", "STALE", "DUPLICATE", "COMMITTED",
    "pending", "success", "already_logged_in", "offer_verified", "offer_missing", "offer_upgrade",
    "handoff_unconfirmed", "offer_unconfirmed", "proxy_or_page_slow", "invalid_credentials",
    "invalid_totp", "unknown", "failed", "exhausted", "settled", "interrupted", "deadline_exceeded",
    "cancellation_requested", "callback_received", "waiter_closed"]
};

// Process-local aliases permit joins across logger instances without storing a key or reusable credentials.
const aliasKey = randomBytes(32);
export function projectDiagnostic(input: AutoCreateDiagnostic): Record<string, string | number> {
  input = Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(input)).flatMap(
    ([key, descriptor]) => "value" in descriptor ? [[key, descriptor.value]] : []
  )) as unknown as AutoCreateDiagnostic;
  const fields: Record<string, string | number> = Object.create(null);
  for (const [key, allowed] of Object.entries(labels)) {
    const value: unknown = Object.getOwnPropertyDescriptor(input, key)?.value;
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) fields[key] = value;
  }
  const reason = input.reasonCode;
  if (typeof reason === "string" && (isEvidenceReason(reason) || inventoryReasons.includes(reason))) fields.reasonCode = reason;
  for (const key of ["operationId", "ownerId", "attemptId", "requestId", "profileId", "runId"] as const) {
    const value = input[key];
    if (typeof value === "string" && value.length <= 512 && value.trim()) {
      fields[key] = createHmac("sha256", aliasKey).update(key).update("\0").update(value, "utf16le").digest("hex").slice(0, 32);
    }
  }
  for (const key of ["slot", "generation", "queueElapsedMs", "lockElapsedMs", "operationElapsedMs",
    "callbackElapsedMs", "totalElapsedMs"] as const) {
    const value = input[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) continue;
    if (key === "slot" && (!Number.isInteger(value) || value < 1 || value > 9)) continue;
    if (key === "generation" && !Number.isInteger(value)) continue;
    fields[key] = value;
  }
  fields.component ??= "unknown";
  fields.eventCode ??= "unknown";
  fields.correlationStatus = fields.operationId && fields.slot && fields.generation !== undefined
    && fields.component !== "unknown" && fields.eventCode !== "unknown" ? "BOUND" : "UNBOUND";
  return fields;
}
