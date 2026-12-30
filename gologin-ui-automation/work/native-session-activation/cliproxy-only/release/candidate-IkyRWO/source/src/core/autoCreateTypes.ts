import { DEFAULT_PROXY_BATCH_SIZE } from "./autoCreateLimits.js";
import type { AutoCreateEvidence } from "./autoCreateEvidence.js";
import type { AutoCreateCapabilities } from "./autoCreateCapabilities.js";
import type { ChatGptAccountInput } from "./chatgptLoginTypes.js";

export const AUTO_CREATE_MAX_SLOTS = 9;
export const AUTO_CREATE_PROFILE_ID = /^[a-f0-9]{24}$/;
export const DEFAULT_TRUSTSOURCE_API_URL = `http://as.rotgbapi.trustsource.live:8089/gen?zone=custom&ptype=1&region=TH&count=${DEFAULT_PROXY_BATCH_SIZE}&proto=socks5&stype=json&sessType=sticky&sessTime=20&sessAuto=1`;

export type AutoCreateProxySource = "cliproxy" | "trustsource" | "trustsource_fallback" | "noi";
export type AutoCreateProxyProvider = "cliproxy" | "trustsource";

export type AutoCreateSupervisorMode = "stopped" | "paused" | "running";
export type AutoCreateAccountState =
  | "queued"
  | "reserved"
  | "login_pending"
  | "consumed_success"
  | "discarded_invalid"
  | "discarded_exhausted";

export type AutoCreateProfileState =
  | "ACCOUNT_QUEUED"
  | "PROXY_POOL_LOADING"
  | "PROXY_MEASURING"
  | "PROXY_SELECTED"
  | "CREATE_INTENT"
  | "CREATING"
  | "CREATE_UNKNOWN"
  | "STARTING"
  | "START_UNKNOWN"
  | "WINDOW_WAITING"
  | "ARRANGING"
  | "LOGIN_PENDING"
  | "LOGIN_UNCONFIRMED"
  | "RUNNING"
  | "WORKFLOW_ACTIVE"
  | "TERMINAL_SUCCESS"
  | "TERMINAL_FAILURE"
  | "CLOSE_OBSERVED"
  | "STALE_ISOLATED"
  | "PROXY_SUSPECT"
  | "STOPPING_FOR_PROXY"
  | "PROXY_REPLACING"
  | "RESTARTING"
  | "PROFILE_CLOSED_GRACE"
  | "CLEANUP_PENDING"
  | "CLEANING_LOCAL_CACHE"
  | "SLOT_EMPTY"
  | "FAILED"
  | "PAUSED"
  | "STOPPED";

export interface AutoCreateSettings {
  targetSlots: number;
  proxyBatchSize: number;
  proxyProtocol: "socks5" | "http";
  proxySource: AutoCreateProxySource;
  trustSourceApiUrl: string;
  maxLatencyMs: number;
  healthIntervalMs: number;
  consecutiveProxyFailures: number;
  maxAccountAttempts: number;
  closedGraceMs: number;
  cleanupLocalCache: boolean;
}

export const DEFAULT_AUTO_CREATE_SETTINGS: AutoCreateSettings = Object.freeze({
  targetSlots: 9,
  proxyBatchSize: DEFAULT_PROXY_BATCH_SIZE,
  proxyProtocol: "socks5",
  proxySource: "cliproxy",
  trustSourceApiUrl: DEFAULT_TRUSTSOURCE_API_URL,
  maxLatencyMs: 3000,
  healthIntervalMs: 60_000,
  consecutiveProxyFailures: 2,
  maxAccountAttempts: 3,
  closedGraceMs: 5_000,
  cleanupLocalCache: false
});

export interface AutoCreateAccountRuntime {
  correlationId: string;
  account: ChatGptAccountInput;
  state: AutoCreateAccountState;
  attempts: number;
}

export interface AutoCreateProxyRuntime {
  endpoint: string;
  protocol: "socks5" | "http";
  provider: AutoCreateProxyProvider;
  latencyMs: number;
  measuredAt: string;
}

export interface AutoCreatePersistedSlot {
  evidence?: AutoCreateEvidence;
  slot: number;
  operationId: string;
  ownerGeneration?: number;
  ownerRevision?: number;
  state: AutoCreateProfileState;
  /** Missing on legacy records means the original GoLogin proxy flow. */
  networkMode?: "gologin" | "noi";
  /** Experimental Nối checkpoint; see autoCreateNoiPipeline.ts. */
  noiStage?: "CREATE_MAY_HAVE_RUN" | "BOOTSTRAP_PENDING" | "PROXY_MAY_HAVE_RUN" |
    "CONNECTIVITY_PENDING" | "LOGIN_MAY_HAVE_RUN" | "LOGIN_DISPATCHED";
  noiRequestId?: string;
  noiCloseDispatch?: "may_have_run";
  noiOfferTerminalId?: string;
  profileName?: string;
  profileId?: string;
  /** Exact user-data-dir observed while this confirmed profile process was running. */
  localProfileDirectory?: string;
  /** Historical PID and creation ticks. Requires a fresh matching observation before use. */
  browserProcessIdentity?: string;
  cleanupStopDispatch?: "may_have_run";
  cleanupCacheDispatch?: "may_have_run";
  noiProcessIdentity?: string;
  accountRuntimeId?: string;
  accountCorrelationId?: string;
  accountMasked?: string;
  accountReviewDigest?: string;
  accountState?: AutoCreateAccountState;
  proxyMasked?: string;
  previousProxyMasked?: string;
  pendingProxyMasked?: string;
  pendingProxyProtocol?: "socks5" | "http";
  proxyProvider?: AutoCreateProxyProvider;
  proxyLatencyMs?: number;
  loginAttempts: number;
  proxyFailureCount: number;
  offerCheckFailures?: number;
  reviewReason?: "offer_upgrade" | "handoff_unconfirmed" | "offer_unconfirmed" | "login_unconfirmed" | "success_owner_unconfirmed" | "login_timeout_or_page_slow"
    | "start_unconfirmed" | "retry_unconfirmed" | "slot_expired_unconfirmed" | "email_verification_after_totp";
  createdAt: string;
  updatedAt: string;
  phaseEnteredAt?: string;
  deadlineAt?: string;
  workflowLeaseId?: string;
  workflowLeaseState?: "active" | "terminal_success" | "terminal_failure" | "owner_lost";
  workflowLeaseRevision?: number;
  workflowLeaseUpdatedAt?: string;
  closeReason?: string;
  closeInitiator?: string;
  closeIntentId?: string;
  closeReceiptId?: string;
  deadlineStopDispatch?: "may_have_run";
  lastCompletionEventId?: string;
  completionReceiptId?: string;
  closedObservedAt?: string;
  cleanupIntentAt?: string;
  lastError?: string;
}

export interface AutoCreateRegistry {
  version: 1;
  runId: string;
  mode: AutoCreateSupervisorMode;
  generation: number;
  targetSlots: number;
  slots: AutoCreatePersistedSlot[];
  /** Durable Stop reset intent, retained until the assignment ledger commits. */
  assignmentResetPending?: { runId: string; operationIds: string[] };
  reviewSalt?: string;
  reviewRecords?: AutoCreateReviewRecord[];
  /** Closed previous-run workflow owners retained for late receipts, never active capacity. */
  detachedNoiOwners?: AutoCreatePersistedSlot[];
  /** Physically closed login attempts whose result remains unknown. Never replay. */
  detachedNoiLoginOwners?: AutoCreatePersistedSlot[];
  /** Historical, physically closed owners with unresolved results. Never replay or count as capacity. */
  closedNoiReviews?: AutoCreatePersistedSlot[];
  /** Durable terminal evidence retained after a Nối slot is released. */
  noiOfferReceipts?: Array<{ terminalId: string; operationId: string; profileId: string; generation: number;
    requestId: string; revision: string; observationId: string; attemptId: string; documentId: string }>;
  updatedAt: string;
}

export interface AutoCreateSlotStatus extends AutoCreatePersistedSlot {
  waitingForWindows?: true;
  email?: string;
  proxyEndpoint?: string;
}

export interface AutoCreateReviewRecord {
  operationId: string;
  profileId: string;
  profileName: string;
  accountMasked: string;
  accountReviewDigest: string;
  reason: "email_verification_after_totp";
  closedAt: string;
}

export interface AutoCreateReviewStatus {
  profileIdSuffix: string;
  reason: "email_verification_after_totp";
  closeStatus: "confirmed_at_review";
  closedAt: string;
}

export const AUTO_CREATE_ADMISSION_REASONS = [
  "IDENTITY_CONFLICT", "BROWSER_COMMAND_UNAVAILABLE", "INCOMPLETE_INVENTORY", "AMBIGUOUS_DIRECTORY",
  "ACCESS_DENIED", "TIMEOUT", "INVALID_COMMAND", "INVALID_DIRECTORY", "INVALID_IDENTITY", "DUPLICATE_PROCESS",
  "INVALID_JSON", "EXECUTABLE_MISSING", "PROCESS_PRESENT", "NATIVE_UNCONFIRMED", "STALE_OBSERVATION", "UNCONFIRMED"
] as const;
export type AutoCreateAdmissionReason = typeof AUTO_CREATE_ADMISSION_REASONS[number];
export function safeAdmissionReason(value: unknown): AutoCreateAdmissionReason {
  return AUTO_CREATE_ADMISSION_REASONS.find(reason => reason === value) ?? "UNCONFIRMED";
}

export interface AutoCreateSnapshot {
  queueProgress?: { reached: number; total: number; bySlot: Record<number, number> };
  closedNoiReviewCount?: number;
  pendingNoiWorkflowCount?: number;
  admissionHold?: { slot: number; reason: AutoCreateAdmissionReason; blockedForSeconds: number };
  capabilities?: AutoCreateCapabilities;
  revision?: number;
  /** Capability of the configured adapter/build, not a GoLogin version claim. */
  noiTransportAvailable?: boolean;
  /** Derived from retained registry owners, including after restart. */
  retainedNoiOwners?: boolean;
  mode: AutoCreateSupervisorMode;
  runId: string;
  generation: number;
  settings: AutoCreateSettings;
  slots: AutoCreateSlotStatus[];
  reviewRecords?: AutoCreateReviewStatus[];
  queuedAccounts: number;
  successfulAccounts: number;
  invalidAccounts: number;
  exhaustedAccounts: number;
  activeOwnedProfiles: number;
  reservedSlots: number;
  emptySlots: number;
  proxyPoolSize: number;
  busy: boolean;
  /** Outcome of a drained Stop for this registry generation. "complete" means
   * no registry owner was retained; it is not a system-wide process inventory. */
  stopCompletion?:
    | { phase: "owner-reconciliation"; generation: number; retainedOwnerSlots: number }
    | { phase: "complete"; generation: number; retainedOwnerSlots: 0 };
  /** A bounded Stop returned without proving a completed shutdown. */
  stopIncomplete?: {
    phase: "registry" | "stop-intent" | "drain" | "reset";
    pendingTasks: number;
    retainedOwnerSlots?: number;
  };
  lastError?: string;
}

export interface AutoCreateStartRequest {
  accountsText: string;
  settings?: Partial<AutoCreateSettings>;
}

export function normalizeAutoCreateSettings(input: Partial<AutoCreateSettings> = {}): AutoCreateSettings {
  const integer = (value: unknown, fallback: number, min: number, max: number) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
  };
  return {
    targetSlots: integer(input.targetSlots, 9, 1, AUTO_CREATE_MAX_SLOTS),
    proxyBatchSize: integer(input.proxyBatchSize, DEFAULT_PROXY_BATCH_SIZE, 1, 60),
    proxyProtocol: input.proxyProtocol === "http" ? "http" : "socks5",
    proxySource: input.proxySource === "trustsource" || input.proxySource === "trustsource_fallback" || input.proxySource === "noi"
      ? input.proxySource : "cliproxy",
    trustSourceApiUrl: typeof input.trustSourceApiUrl === "string" && input.trustSourceApiUrl.trim()
      ? input.trustSourceApiUrl.trim() : DEFAULT_TRUSTSOURCE_API_URL,
    maxLatencyMs: integer(input.maxLatencyMs, 3000, 100, 30_000),
    healthIntervalMs: integer(input.healthIntervalMs, 60_000, 5_000, 3_600_000),
    consecutiveProxyFailures: integer(input.consecutiveProxyFailures, 2, 1, 10),
    maxAccountAttempts: integer(input.maxAccountAttempts, 3, 1, 10),
    closedGraceMs: integer(input.closedGraceMs, 5_000, 1_000, 300_000),
    cleanupLocalCache: input.cleanupLocalCache === true
  };
}

export function autoCreateStateOccupiesSlot(state: AutoCreateProfileState): boolean {
  return !["SLOT_EMPTY", "STOPPED"].includes(state);
}

export function maskAutoCreateEmail(value: string): string {
  const normalized = value.trim();
  const at = normalized.indexOf("@");
  if (at <= 0) return normalized ? `${normalized[0]}***` : "***";
  return `${normalized[0]}***${normalized.slice(at)}`;
}

/**
 * Keep Auto Create diagnostics useful without ever forwarding exception text.
 * Error messages can contain paths, URLs, account data, or proxy credentials;
 * only a stable, non-sensitive category is exposed to the renderer.
 */
export function sanitizeAutoCreateError(value: unknown): string {
  const error = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  const name = typeof error?.name === "string" ? error.name : "";
  const message = typeof error?.message === "string" ? error.message.toLocaleLowerCase("en-US") : "";
  const code = typeof error?.code === "string" && ["EACCES", "ENOENT", "EIO", "ENOSPC", "ECONNRESET", "ETIMEDOUT", "EPERM", "EBUSY"].includes(error.code)
    ? error.code : "";
  if (code) return `Auto Create error [${code}].`;
  if (/AutomationWorkspaceBusyError/i.test(name)) return "Auto Create error [AUTOMATION_WORKSPACE_BUSY].";
  if (/TimeoutError|Timeout/i.test(name)) return "Auto Create error [AUTOMATION_TIMEOUT].";
  if (/AbortError/i.test(name)) return "Auto Create error [AUTOMATION_ABORTED].";
  if (/GoLoginNavigationBlockedError/i.test(name)) return "Auto Create error [GOLOGIN_NAVIGATION_BLOCKED].";
  if (/NotFound|NoSuch/i.test(name)) return "Auto Create error [DEPENDENCY_NOT_FOUND].";
  if (/workspace|coordinator|lock reconciliation|ui lease/.test(message)) return "Auto Create error [AUTOMATION_WORKSPACE].";
  if (/assignment|account binding|correlation/.test(message)) return "Auto Create error [ACCOUNT_BINDING].";
  if (/extension|helper|native|bootstrap|handshake|document/.test(message)) return "Auto Create error [EXTENSION_SESSION].";
  if (/proxy|connectivity|route/.test(message)) return "Auto Create error [NOI_PROXY].";
  if (/run\/placement|startup|start.*profile|profile.*start|browser startup/.test(message)) return "Auto Create error [PROFILE_START].";
  if (/create|profile.*binding|profile.*identity|profile.*checkpoint/.test(message)) return "Auto Create error [PROFILE_CREATE].";
  if (/owner|operation|generation|fence/.test(message)) return "Auto Create error [NOI_OWNER_FENCE].";
  return "Auto Create error [UNKNOWN].";
}
