import { ProxyWaitError, receiptIssueCodes, isStatusIssue } from "../utils/proxyWaitReason.js";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { ChatGptAccountInput, ChatGptLoginJobStatus, ChatGptLoginState } from "./chatgptLoginTypes.js";
import type { BrowserProvider } from "./browserProviders/types.js";
import { validateTotpSecret } from "./chatgptAccountParser.js";
import { generateTotpCode } from "./totpService.js";
import { studentRequestRejectionCode } from "./studentVerificationDiagnostics.js";
import {
  activateGoLoginBrowserWindow,
  fillGoLoginRegistrationBirthdate,
  type BrowserWindowActivationResult,
  type RegistrationBirthdateInputResult
} from "./goLoginBrowserChromeUi.js";

export const DEFAULT_CHATGPT_EXTENSION_BRIDGE_PORT = process.env.NOI_USE_VERIFIED_COMPANION === "1" ? 38477 : 38476;
export const CHATGPT_EXTENSION_BRIDGE_PORTS = [DEFAULT_CHATGPT_EXTENSION_BRIDGE_PORT] as const;
export const DEFAULT_CHATGPT_STARTUP_URL = "https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing";
export const EXPECTED_CHATGPT_HELPER_VERSION = "v0.1.211 build 20261221-windows-readiness";
export const CHATGPT_LOGIN_JOB_TIMEOUT_MS = 60 * 60_000;
// A finite JSON-compatible deadline for Operator-controlled login jobs.
// These jobs have no expiry timer and are revoked explicitly by Stop/shutdown.
const OPERATOR_LOGIN_DEADLINE = 253402214400000;
export const CHATGPT_MANUAL_RECOVERY_TTL_MS = 12 * 60_000;
const MAX_ACCOUNT_REQUESTS_PER_NONCE = 6;
const MAX_TOTP_REQUESTS_PER_NONCE = 2;
const MAX_REGISTRATION_OTP_REQUESTS_PER_NONCE = 6;
const MAX_MFA_ENROLLMENT_REQUESTS_PER_NONCE = 2;
const MAX_SCREENSHOT_UPLOADS_PER_NONCE = 2;
const MAX_REGISTRATION_WINDOW_ACTIVATIONS_PER_NONCE = 6;
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const MAX_SCREENSHOT_BODY_BYTES = Math.ceil(MAX_SCREENSHOT_BYTES * 4 / 3) + 4096;
const NATIVE_AUTH_VERSION = "1";
const NATIVE_AUTH_CLOCK_SKEW_MS = 30_000;
const NATIVE_AUTH_REPLAY_TTL_MS = 2 * NATIVE_AUTH_CLOCK_SKEW_MS;
const REGISTRATION_TERMINAL_TOMBSTONE_TTL_MS = 15 * 60_000;
const LOGIN_INPUT_LEASE_TTL_MS = 15_000;
const LOGIN_INPUT_LEASE_MARGIN_MS = 500;
const LOGIN_INPUT_QUEUE_TTL_MS = 20_000;
const MAX_LOGIN_INPUT_QUEUE = 128;

export type ChatGptExtensionJobMode = "login" | "registration";

export interface ChatGptRegistrationExtensionInput {
  runId?: string;
  password: string;
  fullName: string;
  birthdate: string;
  maxRetries: number;
  email?: string;
}

export type ChatGptExtensionEventType =
  | "presence_no_nonce"
  | "presence"
  | "hello"
  | "state"
  | "result"
  | "denied"
  | "account_released"
  | "totp_released"
  | "automation_receipt"
  | "input_telemetry"
  | "beacon";

export interface ChatGptExtensionEvent {
  loginAttemptId?: string;
  type: ChatGptExtensionEventType;
  nonce: string;
  profileName?: string;
  username?: string;
  state?: ChatGptLoginState;
  status?: ChatGptLoginJobStatus;
  domain?: string;
  notes?: string;
  domEvidence?: Record<string, unknown>;
  inputTelemetry?: Record<string, unknown>;
  helperVersion?: string;
  mode?: ChatGptExtensionJobMode;
  timestamp: string;
}

export interface AutoCreateLoginReceiptObservation {
  profileId: string;
  loginAttemptId?: string;
  state: ChatGptLoginState;
  status: ChatGptLoginJobStatus;
  notes?: string;
}

export interface ChatGptExtensionJob {
  profileName: string;
  profileId?: string;
  browserProvider?: BrowserProvider;
  account?: ChatGptAccountInput;
  mode?: ChatGptExtensionJobMode;
  registration?: ChatGptRegistrationExtensionInput;
  nonce?: string;
  ttlMs?: number;
  loginUntilStopped?: boolean;
  launchHeld?: boolean;
  /** Trial: keep credentials held until a registered verifier proves Nối. */
  trialNoiNetworkHeld?: boolean;
  bootstrapAttemptId?: string;
  noiProxyRequestId?: string;
  noiAuthority?: (kind: "proxy" | "login", requestId: string, profileId: string) => boolean;
  autoCreateOfferGate?: boolean;
  holdState?: string;
}

interface RegisteredJob {
  profileName: string;
  profileId?: string;
  browserProvider: BrowserProvider;
  account?: ChatGptAccountInput;
  mode: ChatGptExtensionJobMode;
  registration?: ChatGptRegistrationExtensionInput & {
    otp?: string;
    otpReceiptId?: string;
    mfaSecret?: string;
    mfaEnrollmentRequests?: number;
    mfaVerified?: boolean;
    mfaAccountRecordPersisted?: boolean;
    otpRetryCount?: number;
  };
  nonce: string;
  ttlMs: number;
  expiresAt: number;
  loginUntilStopped: boolean;
  launchHeld: boolean;
  trialNoiNetworkHeld: boolean;
  noiProxyRequestId?: string;
  noiAuthority?: (kind: "proxy" | "login", requestId: string, profileId: string) => boolean;
  noiProxyPrepared?: boolean;
  noiProxyDocument?: { tabId: number; documentId: string };
  noiProxyCommandIssued?: boolean;
  noiProxyDispatchId?: string;
  noiProxyReadiness?: Record<string, string | number>;
  noiNextStatusAt?: number;
  noiStatusIssued?: boolean;
  noiRetryAt?: number;
  noiProxyDocumentRevoked?: boolean;
  noiProxyResult?: TrialNoiProxyResult;
  noiReadIssue?: { code: string; at: number };
  noiLastReceiptAt?: number;
  noiLastPresenceAt?: number;
  noiReadCount?: number;
  noiRetryCode?: string;
  bootstrapAttemptId?: string;
  autoCreateOfferGate: boolean;
  loginAttemptId?: string;
  retiredLoginAttemptIds?: Set<string>;
  loginAttemptFinished?: boolean;
  accountRequests: number;
  totpRequests: number;
  screenshotUploads: number;
  registrationWindowActivations: number;
  loginPostPasswordFocusAttempted: boolean;
  loginPostPasswordFocusBlocked?: boolean;
  loginStartupFocusAttempted: boolean;
  observedLoginStates: Set<ChatGptLoginState>;
  releasedLoginCredentialStates: Set<ChatGptLoginState>;
  releasedRegistrationCredentialStates: Set<string>;
  loginAutomationReceipts: Set<ChatGptLoginState>;
  releasedRegistrationOtpReceipts: Set<string>;
  firstObservedLoginState?: ChatGptLoginState;
  totpReleased: boolean;
  completed: boolean;
  holdState?: string;
  holdReleased: boolean;
}

export type TrialNoiProxyResult = {
  historical?: boolean;
  requestId: string;
  code: string;
  acceptance: string;
  ok: boolean;
  readiness?: Record<string, string | number>;
};

function safeNoiReadiness(message: Record<string, unknown>): Record<string, string | number> | undefined {
  const safe: Record<string, string | number> = {};
  const allowed: Record<string, readonly string[]> = {
    readinessState: ["READY", "CHECKING", "WAIT_WINDOWS", "WAIT_PAIRING", "WAIT_PERMISSION", "REVOKED", "MISSING_NOI", "UNCONFIRMED", "EXPIRED", "UNAVAILABLE"],
    probeIssue: ["receiver_missing", "probe_timeout", "bad_reply", "transport_error"],
    probeNative: ["RECENT", "UNCONFIRMED"], probeRank: ["ALLOWED", "NOT_ALLOWED"],
    probeTrigger: ["startup", "installed", "alarm", "worker-wake"],
    requestPhase: ["queued", "lock", "records", "wait_ready", "session", "dispatch", "complete", "error"],
    failurePhase: ["queued", "lock", "records", "wait_ready", "session", "dispatch", "complete", "error"],
    receiptIssue: receiptIssueCodes,
    requestFailure: ["worker_ineligible", "lock_unavailable", "lock_busy", "readiness_timeout", "session_unconfirmed", "dispatch_unconfirmed", "remote_unavailable", "exception"]
  };
  for (const [key, values] of Object.entries(allowed)) {
    if (typeof message[key] === "string" && values.includes(message[key] as string)) safe[key] = message[key] as string;
  }
  for (const key of ["probeAgeMs", "nextProbeInMs", "probeFailures", "queueWaitMs", "readyWaitMs", "sessionWaitMs", "dispatchWaitMs", "totalWaitMs"]) {
    const value = message[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= (key === "probeFailures" ? 4 : 3600000)) safe[key] = value;
  }
  return Object.keys(safe).length ? safe : undefined;
}

function authorizedNoi(job: RegisteredJob, kind: "proxy" | "login"): boolean {
  if (!job.noiAuthority) return !job.noiProxyRequestId;
  if (!job.profileId || !job.noiProxyRequestId || job.completed) return false;
  if (kind === "login" && !(job.noiProxyResult?.ok && job.noiProxyResult.code === "APPLIED"
    && job.noiProxyResult.acceptance === "ACCEPTED" && job.noiProxyResult.requestId === job.noiProxyRequestId)) return false;
  return job.noiAuthority(kind, job.noiProxyRequestId, job.profileId);
}

function loginCredentialsHeld(job: RegisteredJob): boolean {
  // loginUntilStopped controls job lifetime only. Credential access is gated
    // by independent window-launch, trial network and validation holds.
  return job.launchHeld || job.trialNoiNetworkHeld || !authorizedNoi(job, "login") || Boolean(job.holdState && !job.holdReleased);
}

interface RegistrationTerminalTombstone {
  profileName: string;
  state: "PROVIDER_ERROR" | "OTP_TIMEOUT";
  reason: string;
  expiresAt: number;
}

interface BridgeOptions {
  host?: "127.0.0.1";
  portRange?: readonly number[];
  credentialTtlMs?: number;
  now?: () => number;
  nativeAuthSecret?: string;
  persistNativeAuthState?: boolean;
  nativeAuthStatePath?: string;
  registrationBirthdateInput?: (
    profileName: string,
    isoBirthdate: string,
    browserProvider?: BrowserProvider
  ) => Promise<RegistrationBirthdateInputResult>;
  registrationWindowActivation?: (
    profileName: string,
    browserProvider?: BrowserProvider,
    canActivate?: () => boolean
  ) => Promise<BrowserWindowActivationResult>;
}

export interface ChatGptRegistrationMfaCompletionRecord {
  nonce: string;
  runId?: string;
  profileName: string;
  email: string;
  password: string;
  totpSecret: string;
}

export interface ChatGptRegistrationMfaCompletionResult {
  path: string;
  appended: boolean;
}

export type ChatGptRegistrationMfaCompletionHandler = (
  record: ChatGptRegistrationMfaCompletionRecord
) => Promise<ChatGptRegistrationMfaCompletionResult>;

export interface BridgeStartResult {
  host: "127.0.0.1";
  port: number;
}

class AuthFileError extends Error {}

/** Never pass paths, native messages or OS error text through the run log. */
export function nativeAuthFailureFields(error: unknown) {
  const value = error instanceof AuthFileError ? error : error instanceof Error ? error.cause : undefined;
  if (!(value instanceof AuthFileError)) return undefined;
  const { code, operation, syscall, attempts } = value as AuthFileError &
    { code: string; operation: string; syscall: string; attempts: number };
  return { authOperation: operation, authSyscall: syscall, authAttempts: attempts, authCode: code };
}

function authFileError(error: unknown, operation: string, attempts: number): Error {
  if (error instanceof AuthFileError) return error;
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  const safeCode = /^E[A-Z0-9_]{1,24}$/.test(code ?? "") ? code : "EIO";
  const safeCall = ["open", "read", "write", "close", "rename", "unlink", "mkdir", "stat"].includes(syscall ?? "")
    ? syscall : "unknown";
  return Object.assign(new AuthFileError("Native auth " + operation + " " + safeCall + " " + safeCode + " attempts=" + attempts),
    { code: safeCode, syscall: safeCall, operation, attempts });
}

interface NativeAuthState {
  version: 1;
  secret: string;
  port: number;
  createdAt: number;
  expiresAt: number;
}

interface ReadBodyResult {
  raw: string;
  message: Record<string, unknown>;
}

const FINAL_STATES = new Set<ChatGptLoginState>([
  "logged_in",
  "manual_action_required",
  "offer_missing",
  "invalid_credentials",
  "invalid_totp",
  "proxy_or_page_slow",
  "registration_account_exists",
  "registration_invalid_input",
  "registration_otp_expired"
]);

const LOGIN_ACTIONABLE_STATES = new Set<ChatGptLoginState>([
  "email_step",
  "password_step",
  "totp_step"
]);

const LOGIN_OBSERVATION_STATES = new Set<ChatGptLoginState>([
  "chatgpt_logged_out_home",
  "email_verification_step",
  ...LOGIN_ACTIONABLE_STATES,
  "offer_prompt",
  "logged_in"
]);

export function generateChatGptLoginNonce(byteLength = 24): string {
  return randomBytes(byteLength).toString("hex");
}

export function maskNonce(nonce: string): string {
  return nonce.length <= 10 ? "***" : `${nonce.slice(0, 6)}...${nonce.slice(-4)}`;
}

export function defaultNativeAuthStatePath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_RUNTIME_DIR || process.env.TMP || ".";
  return join(base, "GLA ChatGPT Login Helper", process.env.NOI_USE_VERIFIED_COMPANION === "1"
    ? "bridge-auth-noi-companion.json" : "bridge-auth.json");
}

function bodyDigest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function nativeAuthCanonical(
  timestamp: string,
  requestNonce: string,
  method: string,
  pathname: string,
  body: string
): string {
  return [
    NATIVE_AUTH_VERSION,
    timestamp,
    requestNonce,
    method.toUpperCase(),
    pathname,
    bodyDigest(body)
  ].join("\n");
}

export function createNativeBridgeAuthHeaders(
  secret: string,
  method: string,
  pathname: string,
  body = "",
  timestamp = Date.now(),
  requestNonce = randomBytes(16).toString("hex")
): Record<string, string> {
  const timestampText = String(timestamp);
  const signature = createHmac("sha256", Buffer.from(secret, "base64"))
    .update(nativeAuthCanonical(timestampText, requestNonce, method, pathname, body), "utf8")
    .digest("base64");
  return {
    "x-gla-auth-version": NATIVE_AUTH_VERSION,
    "x-gla-timestamp": timestampText,
    "x-gla-request-nonce": requestNonce,
    "x-gla-signature": signature
  };
}

export function chatGptStartupUrl(
  nonce: string,
  port = DEFAULT_CHATGPT_EXTENSION_BRIDGE_PORT,
  baseUrl = DEFAULT_CHATGPT_STARTUP_URL,
  inputTransport: "browser" | "dom" = "browser"
): string {
  const url = new URL(baseUrl);
  url.searchParams.set("gla_job", nonce);
  url.searchParams.set("gla_port", String(port));
  if (inputTransport === "dom") url.searchParams.set("gla_transport", "dom");
  const hashParts = url.hash
    ? url.hash.slice(1).split("&").filter((part) => part && !/^gla_(?:job|port|transport)(?:=|$)/.test(part))
    : [];
  hashParts.push(`gla_job=${encodeURIComponent(nonce)}`, `gla_port=${encodeURIComponent(String(port))}`);
  if (inputTransport === "dom") hashParts.push("gla_transport=dom");
  url.hash = hashParts.join("&");
  return url.toString();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeState(value: unknown): ChatGptLoginState {
  const state = typeof value === "string" ? value : "unknown";
  if (state === "boot") return "boot";
  if (state === "self_test") return "self_test";
  if (state === "logged_out_home") return "chatgpt_logged_out_home";
  if (state === "page_timeout") return "proxy_or_page_slow";
  if ([
    "chatgpt_logged_out_home",
    "email_step",
    "email_verification_step",
    "password_step",
    "totp_step",
    "registration_signup_home",
    "registration_email_step",
    "registration_password_choice",
    "registration_password_step",
    "registration_otp_step",
    "registration_profile_step",
    "registration_onboarding_step",
    "registration_waiting_auth",
    "registration_mfa_settings",
    "registration_mfa_email_otp_step",
    "registration_mfa_setup",
    "registration_account_exists",
    "registration_invalid_input",
    "registration_otp_expired",
    "offer_prompt",
    "logged_in",
    "manual_action_required",
    "offer_missing",
    "proxy_or_page_slow",
    "invalid_credentials",
    "invalid_totp",
    "unknown"
  ].includes(state)) {
    return state as ChatGptLoginState;
  }
  return "unknown";
}

function safeDomEvidenceString(value: unknown, maxLength = 120): string | undefined {
  if (typeof value !== "string") return undefined;
  const sanitized = value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "<REDACTED_EMAIL>")
    .replace(/otpauth:\/\/[^\s]+/gi, "<REDACTED_TOTP_URI>")
    .replace(/\b\d{4,}\b/g, "<REDACTED_NUMBER>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
  return sanitized || undefined;
}

function safeInputTelemetry(value: unknown): Record<string, unknown> | undefined {
  if (!isObject(value)
    || !["fill", "activate", "enter", "click"].includes(String(value.action))
    || !["keyboard", "characters", "insert", "key"].includes(String(value.mode))
    || !["browser", "dom_fallback"].includes(String(value.transport))) return undefined;
  const reasons = new Set([
    "", "target_changed", "target_unavailable", "target_readonly", "unsupported_input_type",
    "unsupported_activation", "target_focus_changed", "input_value_mismatch", "target_inspection_failed",
    "target_offscreen", "target_occluded",
    "debugger_unavailable", "debugger_attach_failed", "debugger_detached", "debugger_detach_failed",
    "trusted_input_unavailable", "trusted_input_failed", "invalid_trusted_input_request", "focus_cleanup_failed", "invalid_public_bootstrap", "public_bootstrap_focus_unavailable", "login_input_busy", "login_input_lease_lost", "login_input_lease_failed", "login_input_lease_unavailable", "login_input_lease_timeout",
    "invalid_sender", "unsupported_action", "invalid_token", "invalid_hold", "invalid_fill",
    "tab_not_owner", "trusted_sender_rejected", "trusted_nonce_rejected", "runtime_last_error", "service_worker_bridge_failed"
  ]);
  const result: Record<string, unknown> = {
    action: value.action, mode: value.mode, transport: value.transport,
    ok: value.ok === true,
    reason: reasons.has(String(value.reason)) ? String(value.reason) : "unclassified"
  };
  for (const key of ["inputDispatched", "publicBootstrap"]) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  for (const key of ["trusted", "untrusted", "clicks", "elapsedMs", "queueMs", "attachMs", "commandMs", "waitMs", "detachMs", "leaseAcquireMs", "leaseValidateMs", "leaseReleaseMs"]) {
    const number = value[key];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0 && number <= 3_600_000) {
      result[key] = Math.round(number);
    }
  }
  if (typeof value.browserBuild === "string" && /^(?:Chrome|Chromium|Edg)\/\d{1,3}(?:\.\d{1,6}){0,3}$/.test(value.browserBuild)) {
    result.browserBuild = value.browserBuild;
  }
  return result;
}

function safeRegistrationDomEvidence(value: unknown): Record<string, unknown> | undefined {
  if (!isObject(value) || value.capture !== "GLA_REGISTRATION_DOM_V3") return undefined;
  const page = isObject(value.page) ? value.page : {};
  const rawControls = Array.isArray(value.controls) ? value.controls.slice(0, 30) : [];
  const controls = rawControls.filter(isObject).map((control) => ({
    tag: safeDomEvidenceString(control.tag, 24),
    role: safeDomEvidenceString(control.role, 48),
    name: safeDomEvidenceString(control.name, 80),
    type: safeDomEvidenceString(control.type, 32),
    ariaLabel: safeDomEvidenceString(control.ariaLabel, 120),
    placeholder: safeDomEvidenceString(control.placeholder, 120),
    autocomplete: safeDomEvidenceString(control.autocomplete, 80),
    testId: safeDomEvidenceString(control.testId, 120),
    text: safeDomEvidenceString(control.text, 120),
    disabled: control.disabled === true,
    visible: control.visible === true
  }));
  const headings = (Array.isArray(value.headings) ? value.headings : [])
    .slice(0, 8)
    .map((heading) => safeDomEvidenceString(heading, 120))
    .filter((heading): heading is string => Boolean(heading));
  return {
    capture: "GLA_REGISTRATION_DOM_V3",
    state: safeState(value.state),
    phase: safeDomEvidenceString(value.phase, 64),
    page: {
      origin: safeDomEvidenceString(page.origin, 120),
      pathname: safeDomEvidenceString(page.pathname, 160),
      language: safeDomEvidenceString(page.language, 32)
    },
    safety: {
      inputValuesRead: false,
      cookiesRead: false,
      storageValuesIncluded: false,
      secretLikeTextRedacted: true
    },
    headings,
    dialogCount: Number.isInteger(value.dialogCount)
      ? Math.max(0, Math.min(100, Number(value.dialogCount)))
      : 0,
    controls
  };
}

function statusFromState(state: ChatGptLoginState): ChatGptLoginJobStatus {
  if (state === "logged_in") return "login_success";
  if (state === "offer_prompt") return "claim_offer_waiting_for_user";
  if (state === "manual_action_required") return "manual_action_required";
  if (state === "offer_missing") return "offer_missing";
  if (state === "invalid_credentials") return "invalid_credentials";
  if (state === "invalid_totp") return "invalid_totp";
  if (state === "proxy_or_page_slow") return "proxy_or_page_slow";
  return "failed";
}

function statusFromResultStateAndNotes(state: ChatGptLoginState, notes?: string): ChatGptLoginJobStatus {
  if (state === "manual_action_required") return "manual_action_required";
  if (state === "logged_in" && notes === "claim_offer_completed") {
    return "claim_offer_completed";
  }
  return statusFromState(state);
}

function preserveForManualReopen(status: ChatGptLoginJobStatus): boolean {
  return status === "manual_action_required";
}

function helperVersionFromMessage(message: Record<string, unknown>): string | undefined {
  return typeof message.helperVersion === "string"
    ? message.helperVersion.slice(0, 120)
    : undefined;
}

function helperVersionIsCurrent(message: Record<string, unknown>): boolean {
  return helperVersionFromMessage(message) === EXPECTED_CHATGPT_HELPER_VERSION;
}

function helperVersionMismatchNote(helperVersion: string | undefined): string {
  return helperVersion
    ? `extension_not_reloaded expected=${EXPECTED_CHATGPT_HELPER_VERSION} actual=${helperVersion}`
    : `extension_not_reloaded expected=${EXPECTED_CHATGPT_HELPER_VERSION} actual=missing`;
}

function jsonHeaders(): Record<string, string> {
  return {
    "content-type": "application/json",
    "cache-control": "no-store"
  };
}

function scrubAccount(account: ChatGptAccountInput): void {
  account.password = "";
  account.totpSecret = "";
}

function scrubRegistration(registration: RegisteredJob["registration"]): void {
  if (!registration) return;
  registration.password = "";
  registration.otp = "";
  registration.mfaSecret = "";
}

function safeFilePart(value: string): string {
  return value.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "unknown";
}

export class ChatGptExtensionBridge extends EventEmitter {
  private readonly host: "127.0.0.1";
  private readonly portRange: readonly number[];
  private readonly credentialTtlMs: number;
  private readonly now: () => number;
  private readonly nativeAuthSecret: string;
  private readonly persistNativeAuthState: boolean;
  private readonly nativeAuthStatePath: string;
  private readonly registrationBirthdateInput: (
    profileName: string,
    isoBirthdate: string,
    browserProvider?: BrowserProvider
  ) => Promise<RegistrationBirthdateInputResult>;
  private readonly registrationWindowActivation: (
    profileName: string,
    browserProvider?: BrowserProvider,
    canActivate?: () => boolean
  ) => Promise<BrowserWindowActivationResult>;
  private readonly registrationMfaCompletionHandlers = new Map<string, ChatGptRegistrationMfaCompletionHandler>();
  private readonly autoCreateWorkflowPrepareHandlers = new Map<string, () => Promise<boolean> | boolean>();
  private readonly autoCreateLoginReceiptHandlers = new Map<string, (event: AutoCreateLoginReceiptObservation) => Promise<boolean>>();
  private readonly trialNoiTerminalHandlers = new Map<string, (event: import("./autoCreateSupervisor.js").NoiOfferTerminalEvent) => Promise<boolean>>();
  private readonly trialNoiNetworkVerifiers = new Map<string, (profileId: string, attemptId: string) => Promise<boolean>>();
  private readonly trialNoiBootstrapObservers = new Map<string, (claim: { tabId: number; documentId: string; bootstrapAttemptId: string }) => Promise<void>>();
  // Trial only. READY is a short-lived authorization to ask the worker to
  // recheck its own route and document under its final navigation fence. It is
  // never a credential release, nor proof supplied by the bootstrap page.
  private readonly trialNoiBootstrapVerifiers = new Map<string, (profileId: string, claim: { tabId: number; documentId: string; bootstrapAttemptId: string }) => Promise<boolean>>();
  private readonly trialNoiBootstrapClaims = new Map<string, { tabId: number; documentId: string; revision: number; pending: boolean; readyUntil: number; verified: boolean }>();
  private readonly trialNoiLoginClaims = new Map<string, {loginAttemptId:string;scopeAttemptId:string;tabId:number;documentId:string;revision:number}>();
  private trialNoiLoginClaimRevision = 0;
  private readonly usedAuthNonces = new Map<string, number>();
  private readonly jobs = new Map<string, RegisteredJob>();
  private readonly registrationTerminalTombstones = new Map<string, RegistrationTerminalTombstone>();
  private readonly discardedProfileIds = new Set<string>();
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();
  private loginInputLease?: { nonce: string; requestId: string; leaseId: string; expiresAt: number; expiryNotified?: boolean };
  private loginInputQueue: { nonce: string; requestId: string; expiresAt: number }[] = [];
  private server?: Server;
  private wsServer?: WebSocketServer;
  private port?: number;
  private nativeAuthStateWriteTail: Promise<void> = Promise.resolve();
  private nativeAuthRenewalTimer?: NodeJS.Timeout;
  private nativeAuthGeneration = 0;
  private stopping = false;
  private studentWorkflowHandler?: (input: unknown) => Promise<Record<string, unknown>>;

  setStudentWorkflowHandler(handler?: (input: unknown) => Promise<Record<string, unknown>>): void {
    this.studentWorkflowHandler = handler;
  }

  constructor(options: BridgeOptions = {}) {
    super();
    this.host = options.host ?? "127.0.0.1";
    this.portRange = options.portRange ?? CHATGPT_EXTENSION_BRIDGE_PORTS;
    this.credentialTtlMs = options.credentialTtlMs ?? CHATGPT_MANUAL_RECOVERY_TTL_MS;
    this.now = options.now ?? Date.now;
    this.nativeAuthSecret = options.nativeAuthSecret ?? randomBytes(32).toString("base64");
    this.persistNativeAuthState = options.persistNativeAuthState ?? true;
    this.nativeAuthStatePath = options.nativeAuthStatePath ?? defaultNativeAuthStatePath();
    this.registrationBirthdateInput = options.registrationBirthdateInput
      ?? ((profileName, isoBirthdate, browserProvider) => fillGoLoginRegistrationBirthdate(profileName, isoBirthdate, 12_000, browserProvider));
    this.registrationWindowActivation = options.registrationWindowActivation
      ?? ((profileName, browserProvider, canActivate) => activateGoLoginBrowserWindow(profileName, 5_000, browserProvider, canActivate));
  }

  get endpoint(): BridgeStartResult | null {
    return this.port ? { host: this.host, port: this.port } : null;
  }

  registerJob(job: ChatGptExtensionJob): string {
    if (job.profileId && this.discardedProfileIds.has(job.profileId)) throw new Error("Profile lifecycle has been discarded.");
    const nonce = job.nonce ?? generateChatGptLoginNonce();
    this.clearNonce(nonce);
    const ttlMs = job.ttlMs ?? this.credentialTtlMs;
    const mode = job.mode ?? (job.registration ? "registration" : "login");
    const loginUntilStopped = mode === "login" && job.loginUntilStopped === true;
    if (mode === "registration" && !job.registration) {
      throw new Error("Registration extension jobs require registration input.");
    }
    this.jobs.set(nonce, {
      profileName: job.profileName,
      profileId: job.profileId,
      browserProvider: job.browserProvider ?? "gologin",
      account: job.account ? { ...job.account } : undefined,
      mode,
      registration: job.registration ? { ...job.registration, otpRetryCount: 0 } : undefined,
      nonce,
      ttlMs,
      expiresAt: loginUntilStopped ? OPERATOR_LOGIN_DEADLINE : this.now() + ttlMs,
      loginUntilStopped,
      launchHeld: mode === "login" && job.launchHeld === true,
      trialNoiNetworkHeld: mode === "login" && job.trialNoiNetworkHeld === true,
      noiProxyRequestId: mode === "login" && /^[a-f0-9-]{36}$/.test(job.noiProxyRequestId ?? "")
        ? job.noiProxyRequestId : undefined,
      noiAuthority: job.noiAuthority ?? (job.noiProxyRequestId ? () => false : undefined),
      noiProxyCommandIssued: false,
      bootstrapAttemptId: mode === "login" && /^[a-f0-9]{48}$/.test(job.bootstrapAttemptId ?? "") && job.bootstrapAttemptId !== nonce ? job.bootstrapAttemptId : undefined,
      autoCreateOfferGate: mode === "login" && job.autoCreateOfferGate === true,
      accountRequests: 0,
      totpRequests: 0,
      screenshotUploads: 0,
      registrationWindowActivations: 0,
      loginPostPasswordFocusAttempted: false,
      loginStartupFocusAttempted: false,
      observedLoginStates: new Set(),
      releasedLoginCredentialStates: new Set(),
      releasedRegistrationCredentialStates: new Set(),
      loginAutomationReceipts: new Set(),
      releasedRegistrationOtpReceipts: new Set(),
      totpReleased: false,
      completed: false,
      holdState: job.holdState,
      holdReleased: false
    });
    if (!loginUntilStopped) this.scheduleExpiry(nonce, ttlMs);
    return nonce;
  }

  setRegistrationEmail(nonce: string, email: string): boolean {
    const job = this.jobs.get(nonce);
    if (!job || this.isExpired(job) || job.mode !== "registration" || !job.registration) return false;
    const normalized = email.trim();
    if (!normalized || !normalized.includes("@") || normalized.length > 500) return false;
    job.registration.email = normalized;
    return true;
  }

  setRegistrationOtp(nonce: string, code: string, receiptId: string): boolean {
    const job = this.jobs.get(nonce);
    if (!job || this.isExpired(job) || job.mode !== "registration" || !job.registration) return false;
    const normalizedCode = code.trim();
    const normalizedReceiptId = receiptId.trim();
    if (!/^\d{4,12}$/.test(normalizedCode) || !normalizedReceiptId || normalizedReceiptId.length > 500) {
      return false;
    }
    job.registration.otp = normalizedCode;
    job.registration.otpReceiptId = normalizedReceiptId;
    return true;
  }

  setRegistrationTerminal(
    nonce: string,
    outcome: { state: "PROVIDER_ERROR" | "OTP_TIMEOUT"; reason: string }
  ): boolean {
    const job = this.jobs.get(nonce);
    if (!job || this.isExpired(job) || job.mode !== "registration") return false;
    const reason = outcome.reason.trim().slice(0, 100);
    if (!reason) return false;
    const profileName = job.profileName;
    this.clearActiveJob(nonce);
    const ttlMs = REGISTRATION_TERMINAL_TOMBSTONE_TTL_MS;
    this.registrationTerminalTombstones.set(nonce, {
      profileName,
      state: outcome.state,
      reason,
      expiresAt: this.now() + ttlMs
    });
    this.scheduleExpiry(nonce, ttlMs);
    return true;
  }

  setRegistrationMfaCompletionHandler(
    nonce: string,
    handler: ChatGptRegistrationMfaCompletionHandler
  ): boolean {
    const job = this.jobs.get(nonce);
    if (!job || this.isExpired(job) || job.mode !== "registration" || !job.registration) return false;
    this.registrationMfaCompletionHandlers.set(nonce, handler);
    return true;
  }

  registrationMfaMaterial(nonce: string): {
    totpSecret: string;
  } | undefined {
    const job = this.jobs.get(nonce);
    const registration = job?.registration;
    if (
      !job
      || this.isExpired(job)
      || job.mode !== "registration"
      || !registration?.mfaVerified
      || !registration.mfaSecret
    ) {
      return undefined;
    }
    return {
      totpSecret: registration.mfaSecret
    };
  }

  releaseHold(nonce: string): boolean {
    const job = this.jobs.get(nonce);
    if (!job || this.isExpired(job)) return false;
    job.holdReleased = true;
    return true;
  }

  releaseLaunchHold(nonce: string): boolean {
    const job = this.jobs.get(nonce);
    if (!job || this.isExpired(job) || job.mode !== "login" || job.completed) return false;
    if (job.launchHeld) {
      job.launchHeld = false;
      if (!job.loginUntilStopped) {
        job.expiresAt = this.now() + job.ttlMs;
        this.scheduleExpiry(nonce, job.ttlMs);
      }
    }
    return true;
  }

  /** Trial-only: verifier must independently bind the browser/process and
   * prove the current route. No page-provided flag releases credentials. */
  setTrialNoiNetworkVerifier(nonce: string, verifier: (profileId: string, attemptId: string) => Promise<boolean>): () => void {
    const job = this.jobs.get(nonce);
    if (!job?.trialNoiNetworkHeld || !job.profileId || this.trialNoiNetworkVerifiers.has(nonce)) throw new Error("Invalid Nối verifier registration");
    this.trialNoiNetworkVerifiers.set(nonce, verifier);
    return () => { if (this.trialNoiNetworkVerifiers.get(nonce) === verifier) this.trialNoiNetworkVerifiers.delete(nonce); };
  }

  /** A claim is only a wake signal; no field proves profile identity. */
  setTrialNoiBootstrapObserver(nonce: string, observer: (claim: { tabId: number; documentId: string; bootstrapAttemptId: string }) => Promise<void>): () => void {
    if (!this.jobs.get(nonce)?.trialNoiNetworkHeld || this.trialNoiBootstrapObservers.has(nonce)) throw new Error("Invalid Nối bootstrap observer registration");
    this.trialNoiBootstrapObservers.set(nonce, observer);
    return () => { if (this.trialNoiBootstrapObservers.get(nonce) === observer) this.trialNoiBootstrapObservers.delete(nonce); };
  }

  /** Operator-internal lookup for the native peer join. Values are correlation
   * hints, not authorization: the join must independently verify the current
   * worker document and OS peer and recheck the job after asynchronous work.
   * Never expose this snapshot to a page or extension. */
  trialNoiBootstrapSnapshot(): Array<{ nonce: string; bootstrapAttemptId: string; profileId: string; tabId: number; documentId: string; revision: number }> {
    const rows: Array<{ nonce: string; bootstrapAttemptId: string; profileId: string; tabId: number; documentId: string; revision: number }> = [];
    for (const [nonce, job] of this.jobs) {
      const claim = this.trialNoiBootstrapClaims.get(nonce);
      if (!job.trialNoiNetworkHeld || job.completed || this.isExpired(job) || !job.profileId || !job.bootstrapAttemptId || !claim) continue;
      rows.push({ nonce, bootstrapAttemptId: job.bootstrapAttemptId, profileId: job.profileId,
        tabId: claim.tabId, documentId: claim.documentId, revision: claim.revision });
    }
    return rows;
  }

  /**
   * Wait for the profile-local helper to report the result of the one proxy
   * command issued for this login job.  The helper/native bridge is the only
   * component that sees the proxy receipt; this API deliberately exposes only
   * the bounded status tuple, never an endpoint, session or credential.
   */
  async waitForTrialNoiProxyResult(nonce: string, requestId: string,
    signal: AbortSignal, timeoutMs = 120_000): Promise<TrialNoiProxyResult> {
    if (!/^[a-f0-9]{48}$/.test(nonce) || !/^[a-f0-9-]{36}$/.test(requestId)) {
      throw new ProxyWaitError("invalid_identity", "Invalid Nối proxy result identity.");
    }
    const deadline = this.now() + Math.max(1, Math.min(timeoutMs, 180_000));
    const expected = this.jobs.get(nonce);
    for (;;) {
      signal.throwIfAborted();
      const job = this.jobs.get(nonce);
      const ownershipError = "Nối proxy result is no longer owned by the login job.";
      if (!job) throw new ProxyWaitError("job_missing", ownershipError);
      if (job !== expected) throw new ProxyWaitError("job_replaced", ownershipError);
      if (this.isExpired(job)) throw new ProxyWaitError("job_expired", ownershipError);
      if (job.completed) throw new ProxyWaitError("job_completed", ownershipError);
      if (job.noiProxyRequestId !== requestId) throw new ProxyWaitError("request_mismatch", ownershipError);
      const result = job.noiProxyResult;
      if (result) {
        if (!authorizedNoi(job, "proxy") && !authorizedNoi(job, "login")) {
          throw new ProxyWaitError("authority_expired", "Proxy result authority expired.");
        }
        return { ...result };
      }
      if (!job.trialNoiNetworkHeld) {
        throw new ProxyWaitError("network_released", "Nối proxy result is no longer held by the login job.");
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        if (!authorizedNoi(job, "proxy")) throw new ProxyWaitError("authority_expired", "Proxy result authority expired.");
        return { requestId, code: "PENDING", acceptance: "UNKNOWN", ok: false };
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          reject(signal.reason ?? new Error("Nối proxy wait aborted."));
        };
        timer = setTimeout(finish, Math.min(250, remaining));
        timer.unref?.();
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    }
  }

  /** Same wait, fenced to the current login document attempt. This keeps the
   * network hold verifier from confusing loginAttemptId with the proxy UUID. */
  async waitForTrialNoiProxyResultForAttempt(nonce: string, loginAttemptId: string,
    signal: AbortSignal, timeoutMs = 120_000): Promise<TrialNoiProxyResult> {
    const job = this.jobs.get(nonce);
    if (!job || !job.loginUntilStopped || !loginAttemptId || job.loginAttemptId !== loginAttemptId
      || !job.noiProxyRequestId) throw new Error("Nối proxy result attempt is not current.");
    const deadline = this.now() + Math.max(1, Math.min(timeoutMs, 180_000));
    for (;;) {
      const result = await this.waitForTrialNoiProxyResult(nonce, job.noiProxyRequestId, signal,
        Math.max(1, Math.min(2_000, deadline - this.now())));
      if (this.jobs.get(nonce) !== job || job.loginAttemptId !== loginAttemptId || job.loginAttemptFinished
        || signal.aborted) throw new Error("Nối proxy result attempt changed.");
      if (result.code !== "PENDING") return result;
      if (deadline - this.now() <= 0) throw new Error("Nối proxy terminal result timed out.");
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 250);
        const abort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("Nối proxy wait aborted.")); };
        signal.addEventListener("abort", abort, { once: true });
        timer.unref?.();
        if (signal.aborted) abort();
      });
    }
  }

  /** Untrusted document correlation hints for a NEW native peer join. This
   * snapshot never releases the network hold or discloses account data. */
  trialNoiLoginDocumentSnapshot() {
    return [...this.trialNoiLoginClaims].flatMap(([nonce,claim])=>{
      const job=this.jobs.get(nonce);
      return job && job.mode==='login' && job.loginUntilStopped && job.autoCreateOfferGate && job.bootstrapAttemptId &&
        job.profileId && !job.completed && !this.isExpired(job) && job.loginAttemptId===claim.loginAttemptId
        ? [{nonce,profileId:job.profileId,...claim}] : [];
    });
  }

  /** Trial authority must independently bind the native peer to this exact
   * profile/document and verify the current route; caller-supplied claims are
   * only wake signals. Worker MUST revalidate at the actual navigation fence. */
  setTrialNoiBootstrapVerifier(nonce: string, verifier: (profileId: string, claim: { tabId: number; documentId: string; bootstrapAttemptId: string }) => Promise<boolean>): () => void {
    const job = this.jobs.get(nonce);
    if (!job?.trialNoiNetworkHeld || !job.profileId || this.trialNoiBootstrapVerifiers.has(nonce)) throw new Error("Invalid Nối bootstrap verifier registration");
    this.trialNoiBootstrapVerifiers.set(nonce, verifier);
    return () => {
      if (this.trialNoiBootstrapVerifiers.get(nonce) === verifier) {
        this.trialNoiBootstrapVerifiers.delete(nonce);
        this.trialNoiBootstrapClaims.delete(nonce);
      }
    };
  }

  /** Reserve the one proxy command for this login job before a bootstrap
   * presence is answered.  Presence can arrive before the Auto Create reducer
   * reaches its proxy stage, so the worker must not invent a different UUID. */
  prepareTrialNoiProxyRequest(nonce: string, requestId: string): boolean {
    const job = this.jobs.get(nonce);
    if (!job || this.isExpired(job) || job.completed || !job.mode || job.mode !== "login" ||
        !job.trialNoiNetworkHeld || !job.loginUntilStopped || !job.profileId ||
        !/^[a-f0-9-]{36}$/.test(requestId)) return false;
    if (job.noiProxyRequestId && job.noiProxyRequestId !== requestId) return false;
    job.noiProxyRequestId = requestId;
    if (job.noiAuthority && !authorizedNoi(job, "proxy")) return false;
    job.noiProxyPrepared = true;
    return true;
  }

  /** Bounded diagnostics only; no nonce, credentials, endpoint or session data. */
  trialNoiProxyDiagnostic(nonce: string, requestId: string) {
    const job = this.jobs.get(nonce);
    return {
      ...(job?.noiProxyRequestId === requestId ? {
        documentRevoked: Boolean(job.noiProxyDocumentRevoked),
        statusGrants: job.noiReadCount ?? 0,
        ...(job.noiLastPresenceAt !== undefined ? { presenceAgeMs: Math.max(0, this.now() - job.noiLastPresenceAt) } : {}),
        ...(job.noiLastReceiptAt !== undefined ? { receiptAgeMs: Math.max(0, this.now() - job.noiLastReceiptAt) } : {}),
        ...(job.noiReadIssue ? { statusIssue: job.noiReadIssue.code, issueAgeMs: Math.max(0, this.now() - job.noiReadIssue.at) } : {}),
        ...(!job.noiProxyCommandIssued ? job.noiProxyReadiness : {}),
        ...(job.noiRetryCode ? { retryCode: job.noiRetryCode } : {})
      } : {}),
      jobPresent: Boolean(job),
      bootstrapSeen: this.trialNoiBootstrapClaims.has(nonce),
      commandPrepared: Boolean(job?.noiProxyPrepared && job.noiProxyRequestId === requestId),
      commandIssued: Boolean(job?.noiProxyCommandIssued),
      resultSeen: Boolean(job?.noiProxyResult),
      networkHeld: Boolean(job?.trialNoiNetworkHeld),
      jobCompleted: Boolean(job?.completed)
    };
  }

  /** Startup evidence only. This never grants a proxy or login action. */
  hasVerifiedNoiBootstrap(nonce: string): boolean {
    const job = this.jobs.get(nonce);
    return Boolean(job && !job.completed && !this.isExpired(job) && job.trialNoiNetworkHeld &&
      this.trialNoiBootstrapClaims.get(nonce)?.verified);
  }

  async releaseTrialNoiNetworkHold(nonce: string, attemptId: string): Promise<boolean> {
    const job = this.jobs.get(nonce);
    const verifier = this.trialNoiNetworkVerifiers.get(nonce);
    if (!job?.trialNoiNetworkHeld || !job.profileId || !job.loginUntilStopped || !attemptId ||
      job.loginAttemptId !== attemptId || job.completed || this.isExpired(job) || !verifier) return false;
    if (!authorizedNoi(job, "login")) return false;
    const passed = await verifier(job.profileId, attemptId).catch(() => false);
    if (!passed || this.jobs.get(nonce) !== job || this.trialNoiNetworkVerifiers.get(nonce) !== verifier ||
      job.loginAttemptId !== attemptId || !job.trialNoiNetworkHeld || job.completed || this.isExpired(job)) return false;
    if (!authorizedNoi(job, "login")) return false;
    job.trialNoiNetworkHeld = false;
    return true;
  }

  rearmLoginHold(nonce: string, attemptId?: string): boolean {
    const job = this.jobs.get(nonce);
    if (!job?.loginUntilStopped || (attemptId && job.loginAttemptId !== attemptId)) return false;
    job.holdReleased = false;
    return true;
  }

  hasNonce(nonce: string): boolean {
    const job = this.jobs.get(nonce);
    if (!job) return false;
    if (this.isExpired(job)) {
      this.clearNonce(nonce);
      return false;
    }
    return true;
  }

  setAutoCreateWorkflowPrepareHandler(nonce: string, handler: () => Promise<boolean> | boolean): () => void {
    if (!nonce || this.autoCreateWorkflowPrepareHandlers.has(nonce)) {
      throw new Error("Auto Create workflow prepare handler is already registered or invalid.");
    }
    this.autoCreateWorkflowPrepareHandlers.set(nonce, handler);
    return () => {
      if (this.autoCreateWorkflowPrepareHandlers.get(nonce) === handler) {
        this.autoCreateWorkflowPrepareHandlers.delete(nonce);
      }
    };
  }

  setAutoCreateLoginReceiptHandler(nonce: string, handler: (event: AutoCreateLoginReceiptObservation) => Promise<boolean>): () => void {
    if (!this.jobs.get(nonce)?.autoCreateOfferGate || this.autoCreateLoginReceiptHandlers.has(nonce)) {
      throw new Error("Invalid login receipt registration.");
    }
    this.autoCreateLoginReceiptHandlers.set(nonce, handler);
    return () => { if (this.autoCreateLoginReceiptHandlers.get(nonce) === handler) this.autoCreateLoginReceiptHandlers.delete(nonce); };
  }

  private async persistLoginReceipt(nonce: string, job: RegisteredJob, state: ChatGptLoginState,
    classification: { status: ChatGptLoginJobStatus; notes?: string }): Promise<boolean> {
    const handler = this.autoCreateLoginReceiptHandlers.get(nonce);
    if (!handler) return true;
    const attemptId = job.loginAttemptId;
    try {
      return Boolean(job.profileId && await handler({ profileId: job.profileId, loginAttemptId: attemptId,
        state, status: classification.status, notes: classification.notes })
        && this.jobs.get(nonce) === job && job.loginAttemptId === attemptId
        && this.autoCreateLoginReceiptHandlers.get(nonce) === handler);
    } catch { return false; }
  }

  /** Trial only. Handler MUST authenticate sender/profile and independently
   * verify the durable route/offer evidence before accepting a terminal. */
  setTrialNoiTerminalHandler(nonce: string, handler: (event: import("./autoCreateSupervisor.js").NoiOfferTerminalEvent) => Promise<boolean>): () => void {
    if (!this.jobs.has(nonce) || this.trialNoiTerminalHandlers.has(nonce)) throw new Error("Invalid Nối terminal registration");
    this.trialNoiTerminalHandlers.set(nonce, handler);
    return () => { if (this.trialNoiTerminalHandlers.get(nonce) === handler) this.trialNoiTerminalHandlers.delete(nonce); };
  }

  /** Trusted lifecycle call after this exact profile has physically closed.
   * Clear its input lease too: a closed worker cannot send a release callback. */
  discardClosedProfile(profileId: string): number {
    if (!/^[a-f0-9]{24}$/.test(profileId)) throw new Error("Invalid closed profile identity.");
    this.discardedProfileIds.add(profileId);
    const nonces = [...this.jobs].filter(([, job]) => job.profileId === profileId).map(([nonce]) => nonce);
    for (const nonce of nonces) {
      if (this.loginInputLease?.nonce === nonce) this.releaseLoginInputLease("lease_released");
      this.clearNonce(nonce);
    }
    return nonces.length;
  }

  clearNonce(nonce: string): void {
    this.clearActiveJob(nonce);
    this.registrationTerminalTombstones.delete(nonce);
    this.autoCreateWorkflowPrepareHandlers.delete(nonce);
    this.autoCreateLoginReceiptHandlers.delete(nonce);
    this.trialNoiTerminalHandlers.delete(nonce);
    this.trialNoiNetworkVerifiers.delete(nonce);
    this.trialNoiBootstrapObservers.delete(nonce);
    this.trialNoiBootstrapVerifiers.delete(nonce);
    this.trialNoiBootstrapClaims.delete(nonce);
    this.trialNoiLoginClaims.delete(nonce);
  }

  retainForManualRecovery(nonce: string, ttlMs = CHATGPT_MANUAL_RECOVERY_TTL_MS): boolean {
    const job = this.jobs.get(nonce);
    if (!job || this.isExpired(job)) return false;
    if (job.loginUntilStopped) return true;
    const boundedTtl = Math.max(1, Math.min(CHATGPT_MANUAL_RECOVERY_TTL_MS, ttlMs));
    job.ttlMs = boundedTtl;
    job.expiresAt = Math.min(job.expiresAt, this.now() + boundedTtl);
    this.scheduleExpiry(nonce, Math.max(1, job.expiresAt - this.now()));
    return true;
  }

  private clearActiveJob(nonce: string): void {
    this.loginInputQueue = this.loginInputQueue.filter((entry) => entry.nonce !== nonce);
    // Revocation prevents further input validation, but the worker may still be
    // cleaning up an in-flight input. Only its matching release unlocks input.
    const expiryTimer = this.expiryTimers.get(nonce);
    if (expiryTimer) clearTimeout(expiryTimer);
    this.expiryTimers.delete(nonce);
    const job = this.jobs.get(nonce);
    if (job?.account) scrubAccount(job.account);
    scrubRegistration(job?.registration);
    this.registrationMfaCompletionHandlers.delete(nonce);
    this.jobs.delete(nonce);
  }

  private registrationTerminalTombstone(nonce: string): RegistrationTerminalTombstone | undefined {
    const tombstone = this.registrationTerminalTombstones.get(nonce);
    if (!tombstone) return undefined;
    if (this.now() >= tombstone.expiresAt) {
      this.clearNonce(nonce);
      return undefined;
    }
    return tombstone;
  }

  private recordObservedLoginState(job: RegisteredJob, state: ChatGptLoginState): void {
    if (job.mode === "login" && ["totp_step", "logged_in", "offer_prompt", "manual_action_required", "invalid_credentials", "invalid_totp"].includes(state)) {
      job.loginPostPasswordFocusBlocked = true;
    }
    if (job.mode !== "login" || !LOGIN_OBSERVATION_STATES.has(state)) return;
    if (!job.firstObservedLoginState) job.firstObservedLoginState = state;
    if (LOGIN_ACTIONABLE_STATES.has(state)) job.observedLoginStates.add(state);
  }

  private classifyTerminalStatus(
    job: RegisteredJob,
    state: ChatGptLoginState,
    notes?: string
  ): { status: ChatGptLoginJobStatus; notes?: string } {
    if (job.mode !== "login" || state !== "logged_in") {
      return { status: statusFromResultStateAndNotes(state, notes), notes };
    }

    const preexistingSession = notes === "already_logged_in_preexisting"
      && (job.firstObservedLoginState === "logged_in" || job.firstObservedLoginState === "offer_prompt")
      && job.observedLoginStates.size === 0
      && job.accountRequests === 0
      && job.totpRequests === 0
      && job.loginAutomationReceipts.size === 0;
    if (preexistingSession) return { status: "already_logged_in", notes };

    const preexistingClaimFlow = notes === "claim_offer_completed"
      && job.firstObservedLoginState === "offer_prompt"
      && job.observedLoginStates.size === 0
      && job.accountRequests === 0
      && job.totpRequests === 0
      && job.loginAutomationReceipts.size === 0;
    if (preexistingClaimFlow) return { status: "claim_offer_completed", notes };

    const requiredStates = [...new Set([
      ...job.observedLoginStates,
      ...job.releasedLoginCredentialStates,
      ...(job.totpReleased ? ["totp_step" as ChatGptLoginState] : [])
    ])];
    const missing = requiredStates.filter((requiredState) => {
      if (!job.loginAutomationReceipts.has(requiredState)) return true;
      if (requiredState === "totp_step") return !job.totpReleased;
      return !job.releasedLoginCredentialStates.has(requiredState);
    });
    if (requiredStates.length === 0 || missing.length > 0) {
      const missingReceiptStates = missing.length > 0 ? missing : ["actionable_login_state"];
      return {
        status: "manual_login_observed",
        notes: `manual_login_observed_missing_automation_receipt:${missingReceiptStates.join(",")}`
      };
    }

    return { status: statusFromResultStateAndNotes(state, notes), notes };
  }

  private scheduleExpiry(nonce: string, ttlMs: number): void {
    const currentTimer = this.expiryTimers.get(nonce);
    if (currentTimer) clearTimeout(currentTimer);
    const expiryTimer = setTimeout(() => this.clearNonce(nonce), Math.max(1, ttlMs));
    expiryTimer.unref?.();
    this.expiryTimers.set(nonce, expiryTimer);
  }

  private authorizeLoginAttempt(job: RegisteredJob, message: Record<string, unknown>, presence: boolean): boolean {
    if (!job.loginUntilStopped) return true;
    const attemptId = String(message.loginAttemptId ?? "");
    if (!/^[A-Za-z0-9_-]{8,96}$/.test(attemptId)) return false;
    if (presence && attemptId !== job.loginAttemptId) {
      if (job.retiredLoginAttemptIds?.has(attemptId)) return false;
      const retired = job.retiredLoginAttemptIds ??= new Set();
      if (job.loginAttemptId) retired.add(job.loginAttemptId);
      job.loginAttemptId = attemptId;
      this.trialNoiLoginClaims.delete(job.nonce);
      job.accountRequests = 0;
      job.totpRequests = 0;
      // Redirects create a new document. Keep the submit receipts across that
      // navigation so automated login remains distinguishable from manual login.
      if (job.loginAttemptFinished) {
        job.totpReleased = false;
        job.firstObservedLoginState = undefined;
        job.observedLoginStates.clear();
        job.releasedLoginCredentialStates.clear();
        job.loginAutomationReceipts.clear();
        job.loginAttemptFinished = false;
      }
      job.loginPostPasswordFocusAttempted = false;
      job.loginPostPasswordFocusBlocked = false;
      job.holdReleased = false;
    }
    return job.loginAttemptId === attemptId;
  }

  async start(): Promise<BridgeStartResult> {
    if (this.stopping) throw new Error("Native bridge transport is stopping.");
    if (this.endpoint) {
      await this.queueNativeAuthStateWrite(this.endpoint.port);
      this.scheduleNativeAuthRenewal();
      return this.endpoint;
    }
    for (const port of this.portRange) {
      const result = await this.tryListen(port);
      if (result) {
        try {
          await this.queueNativeAuthStateWrite(result.port);
          this.scheduleNativeAuthRenewal();
          return result;
        } catch (error) {
          await this.stop();
          throw new Error("Failed to initialize authenticated native bridge transport.", { cause: error });
        }
      }
    }
    throw new Error("No local ChatGPT extension bridge port was available.");
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.nativeAuthGeneration++;
    if (this.nativeAuthRenewalTimer) clearTimeout(this.nativeAuthRenewalTimer);
    this.nativeAuthRenewalTimer = undefined;
    for (const nonce of new Set([
      ...this.jobs.keys(),
      ...this.registrationTerminalTombstones.keys()
    ])) this.clearNonce(nonce);
    await new Promise<void>((resolve) => {
      this.wsServer?.close(() => resolve());
      if (!this.wsServer) resolve();
    });
    await new Promise<void>((resolve) => {
      this.server?.close(() => resolve());
      if (!this.server) resolve();
    });
    this.wsServer = undefined;
    this.server = undefined;
    this.port = undefined;
    this.loginInputLease = undefined;
    this.loginInputQueue = [];
    this.usedAuthNonces.clear();
    await this.nativeAuthStateWriteTail.catch(() => undefined);
    try {
      await this.removeNativeAuthState();
    } finally {
      this.stopping = false;
    }
  }

  waitForEvent(
    predicate: (event: ChatGptExtensionEvent) => boolean,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<ChatGptExtensionEvent> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("ChatGPT extension bridge wait was aborted."));
        return;
      }
      const cleanup = () => {
        clearTimeout(timeout);
        this.off("event", onEvent);
        signal?.removeEventListener("abort", onAbort);
      };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error("Timed out waiting for ChatGPT extension bridge event."));
      }, timeoutMs);
      const onEvent = (event: ChatGptExtensionEvent) => {
        if (!predicate(event)) return;
        cleanup();
        resolve(event);
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason ?? new Error("ChatGPT extension bridge wait was aborted."));
      };
      this.on("event", onEvent);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private lastAuthPublication?: NativeAuthState;

  private async writeNativeAuthState(port: number): Promise<void> {
    if (!this.persistNativeAuthState) return;
    try {
      await mkdir(dirname(this.nativeAuthStatePath), { recursive: true });
    } catch (error) {
      throw authFileError(error, "auth_directory", 1);
    }
    await this.withNativeAuthGate(() => this.publishNativeAuthState(port));
  }

  // One Operator publisher per auth path. Node opens with shared access, so
  // serialize publisher instances in this process as well. The Windows relay
  // allows only readers on this sibling for the duration of its snapshot.
  // A leftover empty file is inert: only an open handle holds the gate.
  private static readonly authGates = new Map<string, Promise<void>>();

  private async withNativeAuthGate(action: () => Promise<void>): Promise<void> {
    const path = resolve(this.nativeAuthStatePath) + ".gate";
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    const gates = ChatGptExtensionBridge.authGates;
    const previous = gates.get(key) ?? Promise.resolve();
    const run = previous.then(async () => {
      if (process.platform !== "win32") return action();
      let handle;
      for (let attempt = 0; ; attempt++) {
        try {
          handle = await open(path, "a", 0o600);
          break;
        } catch (error) {
          if (!["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "") || attempt >= 6)
            throw authFileError(error, "auth_gate_open", attempt + 1);
          await new Promise(resolve => setTimeout(resolve, Math.min(400, 25 * 2 ** attempt)));
        }
      }
      try { await action(); }
      finally {
        try { await handle.close(); }
        catch (error) { throw authFileError(error, "auth_gate_close", 1); }
      }
    });
    const tail = run.catch(() => undefined);
    gates.set(key, tail);
    try { await run; }
    finally { if (gates.get(key) === tail) gates.delete(key); }
  }

  private async publishNativeAuthState(port: number): Promise<void> {
    const now = this.now();
    const jobDeadline = Math.max(0, ...[...this.jobs.values()].map(job => job.expiresAt));
    const prior = this.lastAuthPublication;
    const expiresAt = Math.max(now + this.credentialTtlMs, jobDeadline);
    // Reuse only our intact publication. A completed, long-running job
    // must not leave a longer relay lease behind on the next refresh.
    if (prior && prior.port === port && prior.createdAt <= now && prior.expiresAt <= expiresAt &&
        prior.expiresAt > now + (this.credentialTtlMs * 2 / 3) && prior.expiresAt >= jobDeadline) {
      try {
        if (await readFile(this.nativeAuthStatePath, "utf8") === JSON.stringify(prior)) return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw authFileError(error, "auth_read", 1);
      }
    }
    const state: NativeAuthState = {
      version: 1, secret: this.nativeAuthSecret, port, createdAt: now,
      expiresAt
    };
    const temporaryPath = `${this.nativeAuthStatePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let published = false;
    let created = false;
    try {
      try {
        const file = await open(temporaryPath, "wx", 0o600);
        created = true;
        try { await file.writeFile(JSON.stringify(state), "utf8"); }
        finally { await file.close(); }
      } catch (error) {
        throw authFileError(error, "auth_stage", 1);
      }
      await this.replaceNativeAuthState(temporaryPath);
      published = true;
      this.lastAuthPublication = state;
    } finally {
      if (created && !published) {
        try { await unlink(temporaryPath); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(authFileError(error, "auth_discard", 1).message);
        }
      }
    }
  }

  private async replaceNativeAuthState(
    temporaryPath: string,
    replace: typeof rename = rename,
    wait: (milliseconds: number) => Promise<void> = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  ): Promise<void> {
    // Windows may briefly deny replacement while another process reads the
    // file. Keep the old file intact and retry the same atomic rename.
    for (let attempt = 0; ; attempt++) {
      try {
        await replace(temporaryPath, this.nativeAuthStatePath);
        return;
      } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '') || attempt >= 6) throw authFileError(error, "auth_replace", attempt + 1);
        await wait(Math.min(400, 25 * 2 ** attempt));
      }
    }
  }

  private queueNativeAuthStateWrite(port: number): Promise<void> {
    const generation = this.nativeAuthGeneration;
    const write = this.nativeAuthStateWriteTail
      .catch(() => undefined)
      .then(() => {
        if (this.stopping || generation !== this.nativeAuthGeneration) return;
        return this.writeNativeAuthState(port);
      });
    this.nativeAuthStateWriteTail = write.catch(() => undefined);
    return write;
  }

  private scheduleNativeAuthRenewal(): void {
    if (!this.persistNativeAuthState || this.stopping || !this.endpoint || this.nativeAuthRenewalTimer) return;
    const generation = this.nativeAuthGeneration;
    const interval = Math.max(1, Math.min(60_000, this.credentialTtlMs / 3));
    this.nativeAuthRenewalTimer = setTimeout(() => {
      // Keep the timer marker while writing so repeated start() cannot add a renewal.
      const endpoint = this.endpoint;
      if (this.stopping || generation !== this.nativeAuthGeneration || !endpoint) return;
      void this.queueNativeAuthStateWrite(endpoint.port).catch(error => {
        console.warn("Native bridge authentication renewal failed; retrying on the next cycle.", authFileError(error, "auth_renew", 1).message);
      }).finally(() => {
        if (generation !== this.nativeAuthGeneration) return;
        this.nativeAuthRenewalTimer = undefined;
        this.scheduleNativeAuthRenewal();
      });
    }, interval);
    this.nativeAuthRenewalTimer.unref();
  }

  private async removeNativeAuthState(): Promise<void> {
    this.lastAuthPublication = undefined;
    if (!this.persistNativeAuthState) return;
    let removed = false;
    try {
      await this.withNativeAuthGate(async () => {
        const state = JSON.parse(await readFile(this.nativeAuthStatePath, "utf8")) as Partial<NativeAuthState>;
        if (state.secret !== this.nativeAuthSecret) return;
        await unlink(this.nativeAuthStatePath);
        removed = true;
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw authFileError(error, "auth_remove", 1);
    }
    // After shutdown the reader opens only existing gates. Cleanup is optional
    // and must not fail shutdown if an in-flight reader still holds the gate.
    if (removed && process.platform === "win32") {
      try { await unlink(this.nativeAuthStatePath + ".gate"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(authFileError(error, "auth_gate_discard", 1).message);
      }
    }
  }

  private async tryListen(port: number): Promise<BridgeStartResult | null> {
    const server = createServer((request, response) => {
      if (request.method === "OPTIONS") {
        this.writeJson(response, 403, { ok: false, reason: "browser_origin_not_allowed" });
        return;
      }
      const url = new URL(request.url ?? "/", `http://${this.host}:${port || DEFAULT_CHATGPT_EXTENSION_BRIDGE_PORT}`);
      if (request.method === "GET" && url.pathname === "/health") {
        this.writeJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "GET" && url.pathname === "/__gla_extension_self_test") {
        this.writeSelfTest(response, url.searchParams.get("gla_job") ?? "");
        return;
      }
      if (request.method === "GET" && url.pathname === "/extension-event") {
        if (!this.isAuthorizedNativeRequest(request, "GET", url.pathname, "")) {
          this.writeJson(response, 401, { ok: false, reason: "native_auth_required" });
          return;
        }
        void this.handleExtensionEvent(this.messageFromSearchParams(url.searchParams), response, false);
        return;
      }
      if (request.method === "POST" && [
        "/beacon",
        "/extension-event",
        "/credential-request",
        "/totp-request",
        "/mfa-enrollment",
        "/mfa-enrollment-complete",
        "/login-result",
        "/claim-screenshot",
        "/registration-birthdate-input",
        "/registration-window-activation",
        "/student-workflow"
      ].includes(url.pathname)) {
        void this.handleHttpEndpoint(url.pathname, request, response);
        return;
      }
      response.writeHead(404);
      response.end();
    });
    const wsServer = new WebSocketServer({
      server,
      verifyClient: (info, done) => {
        const pathname = new URL(info.req.url ?? "/", `http://${this.host}`).pathname;
        const authorized = this.isAuthorizedNativeRequest(info.req, "GET", pathname, "");
        done(authorized, authorized ? 101 : 401, authorized ? undefined : "Native authentication required");
      }
    });
    wsServer.on("connection", (socket) => this.handleConnection(socket));

    const result = await new Promise<BridgeStartResult | null>((resolve, reject) => {
      const cleanup = () => {
        server.off("error", onError);
        server.off("listening", onListening);
      };
      const onError = (error: NodeJS.ErrnoException) => {
        cleanup();
        wsServer.close();
        server.close();
        if (error.code === "EADDRINUSE" || error.code === "EACCES") {
          resolve(null);
          return;
        }
        reject(error);
      };
      const onListening = () => {
        cleanup();
        const address = server.address();
        const actualPort = typeof address === "object" && address ? address.port : port;
        resolve({ host: this.host, port: actualPort });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, this.host);
    });

    if (!result) return null;
    this.server = server;
    this.wsServer = wsServer;
    this.port = result.port;
    return result;
  }

  private handleConnection(socket: WebSocket): void {
    socket.on("message", (raw) => {
      const message = this.parseMessage(raw.toString());
      if (!message) {
        socket.send(JSON.stringify({ type: "error", reason: "invalid_message" }));
        return;
      }
      void this.handleMessage(socket, message).catch(() => {
        if (socket.readyState === 1) socket.send(JSON.stringify({ type: "error", reason: "bridge_error" }));
      });
    });
  }

  private writeJson(response: ServerResponse, status: number, body: Record<string, unknown>): void {
    response.writeHead(status, jsonHeaders());
    response.end(JSON.stringify(body));
  }

  private hasNativeAuthEnvelope(request: IncomingMessage): boolean {
    return !request.headers.origin
      && request.headers["x-gla-auth-version"] === NATIVE_AUTH_VERSION
      && typeof request.headers["x-gla-timestamp"] === "string"
      && typeof request.headers["x-gla-request-nonce"] === "string"
      && typeof request.headers["x-gla-signature"] === "string";
  }

  private isAuthorizedNativeRequest(
    request: IncomingMessage,
    method: string,
    pathname: string,
    body: string
  ): boolean {
    if (!this.hasNativeAuthEnvelope(request)) return false;
    const timestampText = request.headers["x-gla-timestamp"] as string;
    const requestNonce = request.headers["x-gla-request-nonce"] as string;
    const signature = request.headers["x-gla-signature"] as string;
    const timestamp = Number(timestampText);
    const now = this.now();
    if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > NATIVE_AUTH_CLOCK_SKEW_MS) return false;
    if (!/^[a-f0-9]{32,128}$/i.test(requestNonce)) return false;
    if (this.usedAuthNonces.has(requestNonce)) return false;

    let supplied: Buffer;
    try {
      supplied = Buffer.from(signature, "base64");
    } catch {
      return false;
    }
    const expected = createHmac("sha256", Buffer.from(this.nativeAuthSecret, "base64"))
      .update(nativeAuthCanonical(timestampText, requestNonce, method, pathname, body), "utf8")
      .digest();
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return false;

    for (const [nonce, usedAt] of this.usedAuthNonces) {
      if (now - usedAt > NATIVE_AUTH_REPLAY_TTL_MS) this.usedAuthNonces.delete(nonce);
    }
    this.usedAuthNonces.set(requestNonce, now);
    return true;
  }

  private writeSelfTest(response: ServerResponse, nonce: string): void {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store"
    });
    response.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>GLA ChatGPT Helper Self Test</title></head>
<body>
  <main>
    <h1>GLA ChatGPT Helper Self Test</h1>
    <p id="gla-self-test-nonce">${nonce ? "nonce-present" : "nonce-missing"}</p>
  </main>
</body>
</html>`);
  }

  private messageFromSearchParams(params: URLSearchParams): Record<string, unknown> {
    return {
      type: params.get("type") || "",
      source: params.get("source") || "",
      nonce: params.get("nonce") || "",
      domain: params.get("domain") || "",
      urlKind: params.get("urlKind") || "",
      state: params.get("state") || "unknown"
    };
  }

  private async readJsonBody(
    request: IncomingMessage,
    maxBytes = 4096
  ): Promise<ReadBodyResult | "too_large" | null> {
    const contentLength = Number(request.headers["content-length"] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      request.resume();
      return "too_large";
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        request.resume();
        return "too_large";
      }
      chunks.push(buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const message = this.parseMessage(raw);
    return message ? { raw, message } : null;
  }

  private async handleHttpEndpoint(
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    if (!this.hasNativeAuthEnvelope(request)) {
      request.resume();
      this.writeJson(response, 401, { ok: false, reason: "native_auth_required" });
      return;
    }
    const body = await this.readJsonBody(request, pathname === "/claim-screenshot" ? MAX_SCREENSHOT_BODY_BYTES : pathname === "/student-workflow" ? 16_384 : 4096);
    if (body === "too_large") {
      this.writeJson(response, 413, { ok: false, reason: "request_too_large" });
      return;
    }
    if (!body) {
      this.writeJson(response, 400, { ok: false, reason: "invalid_message" });
      return;
    }
    if (!this.isAuthorizedNativeRequest(request, request.method ?? "POST", pathname, body.raw)) {
      this.writeJson(response, 401, { ok: false, reason: "invalid_or_replayed_native_auth" });
      return;
    }
    const { message } = body;
    if (pathname === "/student-workflow") {
      if (!this.studentWorkflowHandler) { this.writeJson(response, 503, { ok: false, reason: "student_workflow_unavailable" }); return; }
      try { this.writeJson(response, 200, await this.studentWorkflowHandler(message)); }
      catch (error) {
        const rejectionCode = studentRequestRejectionCode(error);
        console.warn('[Student bridge]', JSON.stringify({ event: 'request_rejected',
          action: typeof message.action === 'string' && ['start','poll','reply','cancel'].includes(message.action) ? message.action : 'unknown',rejectionCode,httpStatus: 409 }));
        this.writeJson(response, 409, { ok: false, reason: "student_workflow_request_rejected",rejectionCode });
      }
      return;
    }
    if (pathname === "/extension-event" && message.type === "noi_bootstrap_presence") {
      // Bootstrap claims can wake later independent process verification; they
      // do not identify a browser and never grant credentials or route access.
      const job = this.jobs.get(String(message.nonce ?? ""));
      if (!job || this.isExpired(job) || !job.trialNoiNetworkHeld || !job.loginUntilStopped || !job.bootstrapAttemptId || message.bootstrapAttemptId !== job.bootstrapAttemptId ||
          !helperVersionIsCurrent(message) || !Number.isSafeInteger(message.tabId) || Number(message.tabId) < 0 ||
          typeof message.documentId !== "string" || !message.documentId || message.documentId.length > 128 ||
          !Number.isInteger(message.gla_port) || Number(message.gla_port) !== this.port) {
        this.writeJson(response, 409, { ok: false, reason: "noi_bootstrap_unconfirmed" });
        return;
      }
      const observer = this.trialNoiBootstrapObservers.get(job.nonce);
      // The helper worker is already authenticated by the native bridge and
      // owns the profile-local Nối API. Issue one stable UUID per login job;
      // the worker must report only a sanitized outcome for that UUID.
      let proxyStatusRequest: { requestId: string; profileId: string } | undefined;
      let proxyCommand: { requestId: string; profileId: string; region: "TH"; protocol: "socks5"; dispatchId: string } | undefined;
      let claim = this.trialNoiBootstrapClaims.get(job.nonce);
      const tabId = Number(message.tabId), documentId = message.documentId as string;
      if (!claim || claim.tabId !== tabId || claim.documentId !== documentId) {
        // A superseded bootstrap claim cannot get another status grant or
        // submit late evidence. Keep the issued bit to forbid redispatch.
        if (job.noiProxyCommandIssued && (!job.noiProxyResult || ["PENDING", "UNKNOWN"].includes(job.noiProxyResult.code))) {
          job.noiProxyDocumentRevoked = true;
        }
        claim = { tabId, documentId, revision: (claim?.revision ?? 0) + 1, pending: false, readyUntil: 0, verified: false };
        this.trialNoiBootstrapClaims.set(job.nonce, claim);
      }
      job.noiLastPresenceAt = this.now();
      // Diagnostic only. This cannot create or update an effect receipt.
      if (isStatusIssue(message.statusIssue) && job.noiProxyRequestId && message.statusRequestId === job.noiProxyRequestId
          && job.noiProxyCommandIssued && !job.noiProxyDocumentRevoked && job.noiProxyDocument?.tabId === tabId
          && job.noiProxyDocument.documentId === documentId && (job.noiStatusIssued || message.statusIssue === "request_ack")
          && (!job.noiProxyResult || ["PENDING", "UNKNOWN"].includes(job.noiProxyResult.code))) {
        job.noiReadIssue = { code: message.statusIssue, at: this.now() };
      }
      const verifier = this.trialNoiBootstrapVerifiers.get(job.nonce);
      const currentClaim = claim;
      const ready = Boolean(verifier && currentClaim.readyUntil > this.now());
      // Older workers omit the observation. New workers may defer a grant,
      // never create authority. Status reads must remain available while offline.
      const observed = message.readinessState === undefined ? undefined : safeNoiReadiness(message);
      if (!job.noiProxyCommandIssued && !job.noiProxyResult && message.readinessState !== undefined) {
        job.noiProxyReadiness = observed;
      }
      const mayStart = message.readinessState === undefined || observed?.readinessState === "READY";
      if (ready && mayStart && job.noiProxyPrepared && !job.noiProxyCommandIssued && !job.noiProxyResult
        && this.now() >= (job.noiRetryAt ?? 0)
        && job.noiProxyRequestId && job.profileId && authorizedNoi(job, "proxy")) {
        job.noiProxyCommandIssued = true;
        job.noiProxyReadiness = undefined;
        job.noiRetryCode = undefined;
        job.noiReadIssue = undefined;
        job.noiProxyDispatchId = randomBytes(16).toString("hex");
        job.noiProxyDocument = { tabId, documentId };
        job.noiNextStatusAt = this.now() + 2500;
        proxyCommand = { requestId: job.noiProxyRequestId, profileId: job.profileId, region: "TH", protocol: "socks5", dispatchId: job.noiProxyDispatchId };
      } else if (ready && job.noiProxyCommandIssued && job.noiProxyRequestId && job.profileId
        && !job.noiProxyDocumentRevoked && job.noiProxyDocument?.tabId === tabId && job.noiProxyDocument.documentId === documentId
        && (!job.noiProxyResult || ["PENDING", "UNKNOWN"].includes(job.noiProxyResult.code))
        && this.now() >= (job.noiNextStatusAt ?? Infinity) && authorizedNoi(job, "proxy")) {
        // Lost ACK and PENDING both allow status reads only, never another change.
        job.noiNextStatusAt = this.now() + 2500;
        job.noiStatusIssued = true;
        job.noiReadCount = (job.noiReadCount ?? 0) + 1;
        proxyStatusRequest = { requestId: job.noiProxyRequestId, profileId: job.profileId };
      }
      if (verifier && job.profileId && !ready && !currentClaim.pending) {
        currentClaim.pending = true;
        void Promise.resolve().then(() => verifier(job.profileId!, { tabId, documentId, bootstrapAttemptId: job.bootstrapAttemptId! })).then(ok => {
          if (ok === true && this.jobs.get(job.nonce) === job && !this.isExpired(job) && job.trialNoiNetworkHeld &&
              this.trialNoiBootstrapVerifiers.get(job.nonce) === verifier && this.trialNoiBootstrapClaims.get(job.nonce) === currentClaim) {
            currentClaim.readyUntil = this.now() + 1000;
            currentClaim.verified = true;
          }
        }).catch(() => undefined).finally(() => { currentClaim.pending = false; });
      }
      if (observer) {
        // Schedule independently: observation cannot hold the native response
        // or be interpreted as an authorization; the consumer must fence it.
        void Promise.resolve().then(() => {
          if (this.jobs.get(job.nonce) !== job || !job.trialNoiNetworkHeld || this.trialNoiBootstrapClaims.get(job.nonce) !== currentClaim ||
              this.trialNoiBootstrapObservers.get(job.nonce) !== observer || this.isExpired(job)) return;
          return observer({ tabId: Number(message.tabId), documentId: message.documentId as string, bootstrapAttemptId: job.bootstrapAttemptId! });
        }).catch(() => undefined);
      }
      this.writeJson(response, 200, {
        ok: true,
        state: ready ? "BOOTSTRAP_READY_RECHECK_REQUIRED" : "BOOTSTRAP_UNCONFIRMED",
        proxyReady: !!job.noiProxyResult && !["PENDING", "UNKNOWN"].includes(job.noiProxyResult.code),
        // Expose only the terminal outcome, never the proxy endpoint or any
        // native session material. The Helper uses this bit to gate its first
        // login document until the profile-local route is actually applied.
        proxyApplied: job.noiProxyResult?.code === "APPLIED"
          && job.noiProxyResult.acceptance === "ACCEPTED"
          && job.noiProxyResult.ok === true && !job.noiProxyDocumentRevoked && job.noiProxyDocument?.tabId === tabId
          && job.noiProxyDocument.documentId === documentId && (authorizedNoi(job, "proxy") || authorizedNoi(job, "login")),
        ...(proxyCommand ? { proxyCommand } : {}),
        ...(proxyStatusRequest ? { proxyStatusRequest } : {})
      });
      return;
    }
    if (pathname === "/extension-event" && message.type === "noi_bootstrap_proxy_result") {
      const job = this.jobs.get(String(message.nonce ?? ""));
      const requestId = String(message.requestId ?? "");
      const code = String(message.code ?? "");
      const acceptance = String(message.acceptance ?? "");
      const profileId = String(message.profileId ?? "");
      const ok = message.ok === true;
      if (!job || job.mode !== "login" || !job.trialNoiNetworkHeld || job.completed || this.isExpired(job) ||
          !job.bootstrapAttemptId || message.bootstrapAttemptId !== job.bootstrapAttemptId ||
          !job.noiProxyCommandIssued || !job.noiProxyDocument || message.documentId !== job.noiProxyDocument.documentId ||
          message.tabId !== job.noiProxyDocument.tabId || !authorizedNoi(job, "proxy") ||
          // A revoked document may still supply a bounded pre-dispatch
          // diagnostic. It can neither authorize a route nor resume polling.
          (job.noiProxyDocumentRevoked && !(code === "APP_NOT_READY" && acceptance === "NOT_SENT" && !job.noiProxyResult)) ||
          (message.historical !== undefined && message.historical !== false) ||
          typeof message.nonce !== "string" || typeof message.requestId !== "string" || typeof message.profileId !== "string" ||
          typeof message.code !== "string" || typeof message.acceptance !== "string" || typeof message.ok !== "boolean" ||
          (code === "APPLIED" ? !ok || acceptance !== "ACCEPTED" : ok) ||
          !job.profileId || profileId !== job.profileId || requestId !== job.noiProxyRequestId || !/^[a-f0-9-]{36}$/.test(requestId) ||
          !["APPLIED", "PENDING", "FAILED", "CANCELED", "UNKNOWN", "APP_NOT_READY", "BUSY", "NOT_PAIRED", "UNAVAILABLE"].includes(code) ||
          !["ACCEPTED", "UNKNOWN", "NOT_SENT", "REFUSED"].includes(acceptance)) {
        this.writeJson(response, 409, { ok: false, reason: "noi_bootstrap_proxy_result_unconfirmed" });
        return;
      }
      // Each initial dispatch carries its own opaque receipt identifier. Status
      // observations never carry it, and a consumed identifier cannot reset a retry.
      const dispatchMatches = typeof message.dispatchId === "string"
        && message.dispatchId === job.noiProxyDispatchId;
      if (message.dispatchId !== undefined && !dispatchMatches) {
        this.writeJson(response, 409, { ok: false, reason: "noi_bootstrap_proxy_dispatch_stale" });
        return;
      }
      if ((job.noiStatusIssued || job.noiRetryAt !== undefined) && acceptance === "NOT_SENT" && !dispatchMatches) {
        this.writeJson(response, 409, { ok: false, reason: "noi_status_unconfirmed" });
        return;
      }
      // These outcomes are produced before the worker reserves or sends a
      // proxy change. Reusing the same logical request preserves deduplication.
      if (!job.noiProxyResult && !job.noiProxyDocumentRevoked && acceptance === "NOT_SENT"
        && ["APP_NOT_READY", "BUSY", "NOT_PAIRED"].includes(code)) {
        job.noiProxyCommandIssued = false;
        job.noiProxyDispatchId = undefined;
        job.noiStatusIssued = false;
        job.noiRetryCode = code;
        job.noiProxyReadiness = safeNoiReadiness(message);
        job.noiRetryAt = this.now() + 2500;
        this.writeJson(response, 200, { ok: true, retrying: true });
        return;
      }
      const noteReceipt = () => {
        job.noiLastReceiptAt = this.now();
        job.noiReadIssue = undefined;
      };
      if (job.noiProxyResult) {
        if (job.noiProxyResult.requestId !== requestId) {
          this.writeJson(response, 409, { ok: false, reason: "noi_bootstrap_proxy_result_conflict" });
          return;
        }
        const terminal = !["PENDING"].includes(code);
        const priorPending = job.noiProxyResult.code === "PENDING"
          || (job.noiProxyResult.code === "UNKNOWN" && code === "APPLIED");
        if (priorPending && terminal) {
          noteReceipt();
          job.noiProxyResult = { requestId, code, acceptance, ok, readiness: safeNoiReadiness(message) };
          this.writeJson(response, 200, { ok: true, updated: true });
          return;
        }
        const sameResult = job.noiProxyResult.code === code && job.noiProxyResult.acceptance === acceptance
          && job.noiProxyResult.ok === ok;
        if (sameResult) noteReceipt();
        this.writeJson(response, sameResult ? 200 : 409,
          sameResult
            ? { ok: true, duplicate: true } : { ok: false, reason: "noi_bootstrap_proxy_result_conflict" });
        return;
      }
      noteReceipt();
      job.noiProxyResult = { requestId, code, acceptance, ok, readiness: safeNoiReadiness(message) };
      this.writeJson(response, 200, { ok: true });
      return;
    }
    const attemptJob = this.jobs.get(String(message.nonce ?? ""));
    if (attemptJob && helperVersionIsCurrent(message) && !this.matchesLoginInputLeaseRelease(message)
      && !this.authorizeLoginAttempt(attemptJob, message,
        pathname === "/extension-event" && message.type === "presence")) {
      this.writeJson(response, 409, { ok: false, reason: "stale_login_attempt" });
      return;
    }
    if(pathname==='/extension-event' && message.type==='noi_login_document_presence') {
      const loginAttemptId=String(message.loginAttemptId??''),scopeAttemptId=String(message.scopeAttemptId??'');
      if(!attemptJob || attemptJob.mode!=='login' || !attemptJob.loginUntilStopped || !attemptJob.autoCreateOfferGate ||
        !attemptJob.bootstrapAttemptId || !attemptJob.profileId || attemptJob.completed || this.isExpired(attemptJob) ||
        !helperVersionIsCurrent(message) || attemptJob.loginAttemptId!==loginAttemptId ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(loginAttemptId) ||
        !/^[a-f0-9]{48}$/.test(scopeAttemptId) || !Number.isSafeInteger(message.tabId) || Number(message.tabId)<0 ||
        typeof message.documentId!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(message.documentId) ||
        !['chatgpt.com','auth.openai.com'].includes(String(message.domain)) ||
        message.profileId!==undefined && message.profileId!==attemptJob.profileId) {
        this.writeJson(response,409,{ok:false,reason:'noi_login_document_unconfirmed'});return;
      }
      const prior=this.trialNoiLoginClaims.get(attemptJob.nonce);
      if(prior && prior.loginAttemptId===loginAttemptId &&
        (prior.scopeAttemptId!==scopeAttemptId || prior.tabId!==message.tabId || prior.documentId!==message.documentId)) {
        this.writeJson(response,409,{ok:false,reason:'noi_login_document_conflict'});return;
      }
      this.trialNoiLoginClaims.set(attemptJob.nonce,{loginAttemptId,scopeAttemptId,tabId:Number(message.tabId),
        documentId:message.documentId,revision:prior?.revision??++this.trialNoiLoginClaimRevision});
      this.writeJson(response,200,{ok:true,state:'LOGIN_DOCUMENT_UNCONFIRMED'});return;
    }
    const credentialPath = ["/credential-request", "/totp-request"].includes(pathname);
    const activationHeld = pathname === "/registration-window-activation" && attemptJob?.launchHeld === true;
    if (attemptJob && (activationHeld || (credentialPath && loginCredentialsHeld(attemptJob)))) {
      const holdState = attemptJob.launchHeld ? "launch_ready" : attemptJob.holdState ?? "launch_ready";
      this.emitEvent({ type: "state", nonce: attemptJob.nonce,
        profileName: attemptJob.profileName, mode: "login", state: "unknown",
        notes: `validation_hold_${holdState}` });
      this.writeJson(response, 409, { ok: false, reason: "validation_hold", holdState,
        launchHeld: attemptJob.launchHeld, noiNetworkHeld: attemptJob.trialNoiNetworkHeld, autoCreateOfferGate: attemptJob.autoCreateOfferGate,
        loginExpiresAt: attemptJob.expiresAt });
      return;
    }
    if (pathname === "/extension-event" || pathname === "/beacon") {
      await this.handleExtensionEvent(message, response, pathname === "/beacon");
      return;
    }
    if (pathname === "/credential-request") {
      this.handleCredentialRequest(message, response);
      return;
    }
    if (pathname === "/registration-birthdate-input") {
      await this.handleRegistrationBirthdateInput(message, response);
      return;
    }
    if (pathname === "/registration-window-activation") {
      await this.handleRegistrationWindowActivation(message, response);
      return;
    }
    if (pathname === "/totp-request") {
      this.handleTotpRequest(message, response);
      return;
    }
    if (pathname === "/mfa-enrollment") {
      this.handleMfaEnrollmentRequest(message, response);
      return;
    }
    if (pathname === "/mfa-enrollment-complete") {
      await this.handleMfaEnrollmentComplete(message, response);
      return;
    }
    if (pathname === "/login-result") {
      await this.handleLoginResult(message, response);
      return;
    }
    if (pathname === "/claim-screenshot") {
      await this.handleClaimScreenshot(message, response);
      return;
    }
    this.writeJson(response, 404, { ok: false });
  }

  private async handleClaimScreenshot(message: Record<string, unknown>, response: ServerResponse): Promise<void> {
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      return;
    }
    if (job.autoCreateOfferGate) {
      this.writeJson(response, 403, { ok: false, reason: "auto_create_screenshot_disabled" });
      return;
    }
    if (job.screenshotUploads >= MAX_SCREENSHOT_UPLOADS_PER_NONCE) {
      this.writeJson(response, 429, { ok: false, reason: "screenshot_rate_limit_reached" });
      return;
    }
    const imageData = typeof message.imageData === "string" ? message.imageData : "";
    const match = imageData.match(/^data:image\/png;base64,([a-z0-9+/=]+)$/i);
    if (!match) {
      this.writeJson(response, 400, { ok: false, reason: "invalid_screenshot_image" });
      return;
    }
    const image = Buffer.from(match[1], "base64");
    if (image.length > MAX_SCREENSHOT_BYTES) {
      this.writeJson(response, 413, { ok: false, reason: "screenshot_too_large" });
      return;
    }
    job.screenshotUploads += 1;
    const dir = resolve("artifacts", "screenshots");
    await mkdir(dir, { recursive: true });
    const timestamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    const fileName = `${timestamp}-chatgpt-claim-${safeFilePart(job.profileName)}.png`;
    const screenshotPath = resolve(dir, fileName);
    await writeFile(screenshotPath, image);
    this.writeJson(response, 200, { ok: true, screenshotPath });
  }

  private releaseLoginInputLease(notes: "lease_released"): void {
    const lease = this.loginInputLease;
    this.loginInputLease = undefined;
    if (!lease) return;
    const job = this.jobs.get(lease.nonce);
    this.emitEvent({ type: "state", nonce: lease.nonce, profileName: job?.profileName,
      mode: "login", state: "unknown", notes });
  }

  private matchesLoginInputLeaseRelease(message: Record<string, unknown>): boolean {
    const lease = this.loginInputLease;
    return !!lease && message.type === "login_input_lease" && message.action === "release"
      && message.nonce === lease.nonce && message.requestId === lease.requestId && message.leaseId === lease.leaseId;
  }

  private handleLoginInputLease(
    job: RegisteredJob,
    message: Record<string, unknown>,
    response: ServerResponse
  ): void {
    const lost = (): void => this.writeJson(response, 409, { ok: false, reason: "login_input_lease_lost" });
    if (job.mode !== "login" || loginCredentialsHeld(job) || job.completed || job.loginAttemptFinished
      || !this.authorizeLoginAttempt(job, message, false)) {
      lost();
      return;
    }
    const now = this.now();
    if (this.loginInputLease && now + LOGIN_INPUT_LEASE_MARGIN_MS >= this.loginInputLease.expiresAt) {
      if (!this.loginInputLease.expiryNotified) {
        this.loginInputLease.expiryNotified = true;
        const owner = this.jobs.get(this.loginInputLease.nonce);
        this.emitEvent({ type: "state", nonce: this.loginInputLease.nonce, profileName: owner?.profileName,
          mode: "login", state: "unknown", notes: "lease_expired" });
      }
    }
    this.loginInputQueue = this.loginInputQueue.filter((entry) => {
      const queuedJob = this.jobs.get(entry.nonce);
      return entry.expiresAt > now && queuedJob && !this.isExpired(queuedJob)
        && queuedJob.mode === "login" && !queuedJob.launchHeld && !queuedJob.trialNoiNetworkHeld && !queuedJob.completed && !queuedJob.loginAttemptFinished;
    });
    const action = String(message.action ?? "");
    const requestId = typeof message.requestId === "string" ? message.requestId : "";
    if (!/^[A-Za-z0-9_-]{8,96}$/.test(requestId) || !["acquire", "validate"].includes(action)) {
      lost();
      return;
    }
    const current = this.loginInputLease;
    const ownsLease = current?.nonce === job.nonce && current.requestId === requestId;
    if (ownsLease && now + LOGIN_INPUT_LEASE_MARGIN_MS >= current.expiresAt) {
      lost();
      return;
    }
    if (action !== "acquire") {
      if (!ownsLease || typeof message.leaseId !== "string" || message.leaseId !== current.leaseId) {
        lost();
        return;
      }
      this.writeJson(response, 200, { ok: true, leaseId: current.leaseId, expiresAt: current.expiresAt });
      return;
    }
    if (ownsLease) {
      this.writeJson(response, 200, { ok: true, leaseId: current.leaseId, expiresAt: current.expiresAt });
      return;
    }
    let queued = this.loginInputQueue.find((entry) => entry.nonce === job.nonce && entry.requestId === requestId);
    if (!queued && this.loginInputQueue.length < MAX_LOGIN_INPUT_QUEUE) {
      queued = { nonce: job.nonce, requestId, expiresAt: now + LOGIN_INPUT_QUEUE_TTL_MS };
      this.loginInputQueue.push(queued);
    }
    if (current || !queued || this.loginInputQueue[0] !== queued) {
      this.writeJson(response, 409, { ok: false, reason: "login_input_busy" });
      return;
    }
    this.loginInputQueue.shift();
    const lease = { nonce: job.nonce, requestId, leaseId: randomBytes(24).toString("base64url"),
      expiresAt: now + LOGIN_INPUT_LEASE_TTL_MS };
    this.loginInputLease = lease;
    this.emitEvent({ type: "state", nonce: job.nonce, profileName: job.profileName,
      mode: "login", state: "unknown", notes: "lease_acquired" });
    this.writeJson(response, 200, { ok: true, leaseId: lease.leaseId, expiresAt: lease.expiresAt });
  }

  private async handleExtensionEvent(
    message: Record<string, unknown>,
    response: ServerResponse,
    legacyBeacon: boolean
  ): Promise<void> {
    const messageType = String(message.type ?? "");
    const nonce = message ? String(message.nonce ?? "") : "";
    // Cleanup ownership outlives the job/attempt and the input TTL. Native auth,
    // current helper and all opaque lease fields must still match exactly.
    if (messageType === "login_input_lease" && message.action === "release" && helperVersionIsCurrent(message)) {
      if (this.matchesLoginInputLeaseRelease(message)) {
        this.releaseLoginInputLease("lease_released");
        this.writeJson(response, 200, { ok: true });
      } else {
        this.writeJson(response, 409, { ok: false, reason: "login_input_lease_lost" });
      }
      return;
    }
    if (!nonce && messageType === "presence_no_nonce") {
      this.emitEvent({
        type: "presence_no_nonce",
        nonce: "",
        state: safeState(message.state),
        domain: typeof message.domain === "string" ? message.domain : undefined,
        notes: typeof message.urlKind === "string" ? message.urlKind.slice(0, 80) : undefined
      });
      this.writeJson(response, 200, { ok: true });
      return;
    }
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!message || !job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      const terminal = nonce ? this.registrationTerminalTombstone(nonce) : undefined;
      if (terminal) {
        this.writeJson(response, 410, {
          ok: false,
          mode: "registration",
          terminal: true,
          retryable: false,
          state: terminal.state,
          reason: terminal.reason
        });
        this.emitEvent({
          type: "denied",
          nonce,
          profileName: terminal.profileName,
          state: "unknown",
          mode: "registration",
          notes: terminal.reason
        });
        return;
      }
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      this.emitEvent({ type: "denied", nonce, state: "unknown" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      this.emitEvent({
        type: legacyBeacon ? "beacon" : messageType === "presence" ? "presence" : "state",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state: safeState(message.state),
        status: "extension_not_reloaded",
        mode: job.mode,
        domain: typeof message.domain === "string" ? message.domain : undefined,
        notes: helperVersionMismatchNote(helperVersion),
        helperVersion
      });
      return;
    }
    if (messageType === "login_input_lease") {
      this.handleLoginInputLease(job, message, response);
      return;
    }
    if (messageType === "input_telemetry") {
      const inputTelemetry = safeInputTelemetry(message.inputTelemetry);
      if (!inputTelemetry) {
        this.writeJson(response, 400, { ok: false, reason: "invalid_input_telemetry" });
        return;
      }
      // Metrics cannot announce a login state, release credentials or satisfy
      // an automation receipt. Keep this before all state-machine mutation.
      this.emitEvent({
        type: "input_telemetry", nonce, profileName: job.profileName,
        domain: ["chatgpt.com", "auth.openai.com"].includes(String(message.domain)) ? String(message.domain) : undefined,
        helperVersion, mode: job.mode, inputTelemetry
      });
      this.writeJson(response, 200, { ok: true });
      return;
    }
    if (messageType === "noi_offer_terminal") {
      const handler = this.trialNoiTerminalHandlers.get(nonce);
      const raw = message.terminal;
      if (!handler || job.mode !== "login" || !job.autoCreateOfferGate || !job.loginUntilStopped || !job.loginAttemptId || !job.profileId ||
          !raw || typeof raw !== "object" || Array.isArray(raw)) {
        this.writeJson(response, 409, { ok: false, reason: "noi_terminal_unavailable" });
        return;
      }
      const terminal = raw as import("./autoCreateSupervisor.js").NoiOfferTerminalEvent;
      if (!terminal.owner || terminal.owner.profileId !== job.profileId ||
          terminal.attemptId !== job.loginAttemptId || terminal.reason !== "offer_exhausted") {
        this.writeJson(response, 409, { ok: false, reason: "noi_terminal_identity_mismatch" });
        return;
      }
      try {
        // The handler persists the receipt before returning true; an error or
        // ambiguous write is never acknowledged as an accepted terminal.
        const accepted = await handler(terminal);
        this.writeJson(response, accepted ? 200 : 409, accepted ? { ok: true } : { ok: false, reason: "noi_terminal_rejected" });
      } catch {
        this.writeJson(response, 503, { ok: false, reason: "noi_terminal_unconfirmed" });
      }
      return;
    }
    const rawState = String(message.state ?? "");
    const observedState = safeState(message.state);
    this.recordObservedLoginState(job, observedState);
    if (messageType === "automation_receipt") {
      const receipt = String(message.receipt ?? "");
      const credentialWasReleased = observedState === "totp_step"
        ? job.totpReleased
        : job.releasedLoginCredentialStates.has(observedState);
      if (
        job.mode !== "login"
        || !LOGIN_ACTIONABLE_STATES.has(observedState)
        || receipt !== "submit_dispatched"
        || !credentialWasReleased
      ) {
        this.writeJson(response, 400, { ok: false, reason: "login_automation_receipt_invalid" });
        return;
      }
      job.loginAutomationReceipts.add(observedState);
      this.emitEvent({
        type: "automation_receipt",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state: observedState,
        domain: typeof message.domain === "string" ? message.domain : undefined,
        helperVersion,
        mode: job.mode,
        notes: `${observedState}_submit_dispatched_by_automation`
      });
      this.writeJson(response, 200, { ok: true, mode: job.mode, receipt });
      return;
    }
    const launchReadyHeld = job.mode === "login" && job.launchHeld && rawState === "launch_ready";
    if (messageType === "state" && (launchReadyHeld || (job.holdState && !job.holdReleased && rawState === job.holdState))) {
      const holdState = launchReadyHeld ? "launch_ready" : job.holdState;
      const state = observedState;
      this.emitEvent({
        type: "state",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state,
        domain: typeof message.domain === "string" ? message.domain : undefined,
        notes: `validation_hold_${holdState}`,
        helperVersion,
        mode: job.mode
      });
      this.writeJson(response, 200, {
        ok: true,
        mode: job.mode,
        holdState,
        launchHeld: job.launchHeld,
        autoCreateOfferGate: job.autoCreateOfferGate,
        loginExpiresAt: job.expiresAt,
        loginUntilStopped: job.loginUntilStopped,
        reason: "validation_hold"
      });
      return;
    }
    const notes = typeof message.notes === "string"
      ? message.notes.slice(0, 160)
      : legacyBeacon
        ? "http_beacon"
        : typeof message.urlKind === "string"
          ? message.urlKind.slice(0, 80)
          : undefined;
    if (job.autoCreateOfferGate && notes === "auto_create_workflow_prepared") {
      const prepareAttemptId = job.loginAttemptId;
      const handler = this.autoCreateWorkflowPrepareHandlers.get(nonce);
      if (!handler) {
        this.writeJson(response, 409, { ok: false, reason: "workflow_prepare_handler_unavailable" });
        return;
      }
      try {
        if (!await handler() || this.jobs.get(nonce) !== job || this.isExpired(job)
          || job.loginAttemptId !== prepareAttemptId) {
          this.writeJson(response, 409, { ok: false, reason: "workflow_prepare_rejected" });
          return;
        }
      } catch {
        this.writeJson(response, 500, { ok: false, reason: "workflow_prepare_persist_failed" });
        return;
      }
    }
    const domEvidence = safeRegistrationDomEvidence(message.domEvidence);
    let duplicateRegistrationOtpResend = false;
    if (
      job.mode === "registration"
      && (notes === "otp_resend_requested" || notes === "mfa_email_otp_requested")
      && job.registration
    ) {
      if (notes === "otp_resend_requested" && job.registration.otpReceiptId) {
        job.registration.otpRetryCount = (job.registration.otpRetryCount ?? 0) + 1;
      } else if (notes === "otp_resend_requested") {
        duplicateRegistrationOtpResend = true;
      }
      job.registration.otp = "";
      job.registration.otpReceiptId = undefined;
    }
    if (duplicateRegistrationOtpResend) {
      this.writeJson(response, 200, {
        ok: true,
        mode: job.mode,
        registrationExpiresAt: job.expiresAt,
        registrationMaxRetries: job.registration?.maxRetries ?? 0,
        registrationOtpRetryCount: job.registration?.otpRetryCount ?? 0,
        duplicateTransition: true
      });
      return;
    }
    this.emitEvent({
      type: legacyBeacon ? "beacon" : messageType === "presence" ? "presence" : "state",
      nonce,
      profileName: job.profileName,
      username: job.account?.username,
      state: safeState(message.state),
      domain: typeof message.domain === "string" ? message.domain : undefined,
      helperVersion,
      mode: job.mode,
      notes,
      domEvidence
    });
    this.writeJson(response, 200, {
      ok: true,
      mode: job.mode,
      ...(messageType === "presence" && job.mode === "login" && job.autoCreateOfferGate
        && job.profileId && /^[a-f0-9]{24}$/.test(job.profileId) && job.account?.username
        ? { autoCreateAccountBinding: { jobId: job.nonce, profileId: job.profileId,
            email: job.account.username } }
        : {}),
      ...(job.mode === "login"
        ? { loginExpiresAt: job.expiresAt, loginUntilStopped: job.loginUntilStopped,
            launchHeld: job.launchHeld, autoCreateOfferGate: job.autoCreateOfferGate }
        : {
            registrationExpiresAt: job.expiresAt,
            registrationMaxRetries: job.registration?.maxRetries ?? 0,
            registrationOtpRetryCount: job.registration?.otpRetryCount ?? 0
          })
    });
  }

  private handleCredentialRequest(message: Record<string, unknown>, response: ServerResponse): void {
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      this.emitEvent({ type: "denied", nonce, state: "unknown" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      this.emitEvent({
        type: "denied",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state: safeState(message.state),
        status: "extension_not_reloaded",
        notes: helperVersionMismatchNote(helperVersion),
        helperVersion
      });
      return;
    }
    if (job.mode === "registration") {
      const registration = job.registration;
      if (!registration) {
        this.writeJson(response, 403, { ok: false, reason: "registration_unavailable" });
        this.emitEvent({ type: "denied", nonce, profileName: job.profileName, mode: job.mode });
        return;
      }
      if (!registration.email) {
        this.writeJson(response, 409, {
          ok: false,
          mode: job.mode,
          reason: "registration_email_pending",
          retryable: true
        });
        return;
      }
      if (job.accountRequests >= MAX_ACCOUNT_REQUESTS_PER_NONCE || job.completed) {
        this.writeJson(response, 403, { ok: false, reason: "account_request_limit_reached" });
        this.emitEvent({ type: "denied", nonce, profileName: job.profileName, mode: job.mode });
        return;
      }
      const requestedState = safeState(message.state);
      if (!["registration_email_step", "registration_password_step", "registration_profile_step"].includes(requestedState)) {
        this.writeJson(response, 400, { ok: false, reason: "registration_credential_state_invalid" });
        return;
      }
      if (!job.releasedRegistrationCredentialStates.has(requestedState)) {
        job.accountRequests += 1;
        job.releasedRegistrationCredentialStates.add(requestedState);
      }
      this.writeJson(response, 200, {
        ok: true,
        nonce,
        mode: job.mode,
        email: requestedState === "registration_email_step" ? registration.email : undefined,
        password: requestedState === "registration_password_step" ? registration.password : undefined,
        fullName: requestedState === "registration_profile_step" ? registration.fullName : undefined,
        birthdate: requestedState === "registration_profile_step" ? registration.birthdate : undefined,
        maxRetries: registration.maxRetries
      });
      this.emitEvent({
        type: "account_released",
        nonce,
        profileName: job.profileName,
        state: requestedState,
        helperVersion,
        mode: job.mode
      });
      return;
    }
    if (!job.account) {
      this.writeJson(response, 403, { ok: false, reason: "account_unavailable" });
      this.emitEvent({ type: "denied", nonce, profileName: job.profileName });
      return;
    }
    if (job.accountRequests >= MAX_ACCOUNT_REQUESTS_PER_NONCE || job.completed) {
      this.writeJson(response, 403, { ok: false, reason: "account_request_limit_reached" });
      this.emitEvent({ type: "denied", nonce, profileName: job.profileName, username: job.account.username });
      return;
    }
    const requestedLoginState: ChatGptLoginState = safeState(message.state) === "password_step"
      ? "password_step"
      : "email_step";
    job.accountRequests += 1;
    job.releasedLoginCredentialStates.add(requestedLoginState);
    this.writeJson(response, 200, {
      ok: true,
      nonce,
      mode: job.mode,
      username: job.account.username,
      password: job.account.password
    });
    this.emitEvent({
      type: "account_released",
      nonce,
      profileName: job.profileName,
      username: job.account.username,
      state: requestedLoginState,
      helperVersion,
      mode: job.mode
    });
  }

  private async handleRegistrationBirthdateInput(
    message: Record<string, unknown>,
    response: ServerResponse
  ): Promise<void> {
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      return;
    }
    if (
      job.mode !== "registration"
      || !job.registration
      || safeState(message.state) !== "registration_profile_step"
    ) {
      this.writeJson(response, 400, { ok: false, reason: "registration_birthdate_state_invalid" });
      return;
    }
    try {
      const result = await this.registrationBirthdateInput(job.profileName, job.registration.birthdate, job.browserProvider);
      this.emitEvent({
        type: "state",
        nonce,
        profileName: job.profileName,
        state: "registration_profile_step",
        helperVersion,
        mode: job.mode,
        notes: `registration_birthdate_native_${result.status}`
      });
      if (result.status === "filled") {
        this.writeJson(response, 200, { ok: true, status: result.status, elapsedMs: result.elapsedMs });
        return;
      }
      const statusCode = result.status === "unsupported" ? 501 : 409;
      this.writeJson(response, statusCode, {
        ok: false,
        reason: `registration_birthdate_native_${result.status}`,
        retryable: result.status === "not_found" || result.status === "mismatch",
        elapsedMs: result.elapsedMs
      });
    } catch {
      this.writeJson(response, 500, {
        ok: false,
        reason: "registration_birthdate_native_error",
        retryable: true
      });
    }
  }

  private async handleRegistrationWindowActivation(
    message: Record<string, unknown>,
    response: ServerResponse
  ): Promise<void> {
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      return;
    }
    const state = safeState(message.state);
    const validRegistrationState = job.mode === "registration"
      && Boolean(job.registration)
      && state === "registration_password_step";
    const validLoginState = job.mode === "login"
      && Boolean(job.account)
      && state === "password_step";
    const validStartupState = job.mode === "login" && Boolean(job.account)
      && state === "chatgpt_logged_out_home" && message.action === "activate_startup_once";
    if (!validRegistrationState && !validStartupState && !validLoginState) {
      this.writeJson(response, 400, { ok: false, reason: "registration_window_activation_state_invalid" });
      return;
    }

    const action = String(message.action ?? (validLoginState ? "activate_once" : "acquire"));
    if ((validStartupState && action !== "activate_startup_once") || (validLoginState && action !== "activate_once") || (validRegistrationState && action !== "acquire")) {
      this.writeJson(response, 400, { ok: false, reason: "window_activation_action_invalid" });
      return;
    }

    if (validRegistrationState && job.registrationWindowActivations >= MAX_REGISTRATION_WINDOW_ACTIVATIONS_PER_NONCE) {
      this.writeJson(response, 429, { ok: false, reason: "registration_window_activation_limit_reached" });
      return;
    }

    if (validLoginState || validStartupState) {
      this.recordObservedLoginState(job, state);
      if (validStartupState ? job.loginStartupFocusAttempted : job.loginPostPasswordFocusAttempted) {
        this.writeJson(response, 200, {
          ok: true,
          status: "already_activated_once",
          elapsedMs: 0
        });
        return;
      }
      // Mark before awaiting native activation so a navigation/reload cannot
      // focus the same profile twice. Different profiles are not queued and
      // may request their one short pulse concurrently.
      if (validStartupState) job.loginStartupFocusAttempted = true;
      else job.loginPostPasswordFocusAttempted = true;
    }

    if (validRegistrationState) job.registrationWindowActivations += 1;
    const focusedBefore = message.focusedBefore === true;
    const visibilityBefore = message.visibilityBefore === "visible" ? "visible" : "hidden";
    try {
      const canActivate = () => this.jobs.get(nonce) === job && !this.isExpired(job)
        && !job.completed && !job.loginAttemptFinished
        && this.authorizeLoginAttempt(job, message, false)
        && (!validLoginState || job.loginPostPasswordFocusBlocked !== true);
      const result = await this.registrationWindowActivation(job.profileName, job.browserProvider, canActivate);
      this.emitEvent({
        type: "state",
        nonce,
        profileName: job.profileName,
        state,
        helperVersion,
        mode: job.mode,
        notes: `${job.mode}_window_${result.status}_focus_before_${focusedBefore ? "yes" : "no"}_${visibilityBefore}_elapsed_ms_${result.elapsedMs}`
      });
      if (result.status === "activated") {
        this.writeJson(response, 200, {
          ok: true,
          status: result.status,
          elapsedMs: result.elapsedMs
        });
        return;
      }
      const statusCode = result.status === "unsupported" ? 501 : 409;
      this.writeJson(response, statusCode, {
        ok: false,
        reason: `${job.mode}_window_${result.status}`,
        retryable: result.status === "not_found" || result.status === "not_activated",
        elapsedMs: result.elapsedMs
      });
    } catch {
      this.writeJson(response, 500, {
        ok: false,
        reason: `${job.mode}_window_activation_error`,
        retryable: true
      });
    }
  }

  private handleTotpRequest(message: Record<string, unknown>, response: ServerResponse): void {
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      const terminal = nonce ? this.registrationTerminalTombstone(nonce) : undefined;
      if (terminal) {
        this.writeJson(response, 410, {
          ok: false,
          mode: "registration",
          terminal: true,
          retryable: false,
          state: terminal.state,
          reason: terminal.reason
        });
        this.emitEvent({
          type: "denied",
          nonce,
          profileName: terminal.profileName,
          state: "unknown",
          mode: "registration",
          notes: terminal.reason
        });
        return;
      }
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      this.emitEvent({ type: "denied", nonce, state: "unknown" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      this.emitEvent({
        type: "denied",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state: safeState(message.state),
        status: "extension_not_reloaded",
        notes: helperVersionMismatchNote(helperVersion),
        helperVersion
      });
      return;
    }
    if (job.mode === "registration") {
      const registration = job.registration;
      if (!registration) {
        this.writeJson(response, 403, { ok: false, reason: "registration_unavailable" });
        this.emitEvent({ type: "denied", nonce, profileName: job.profileName, mode: job.mode });
        return;
      }
      if (!registration.otp || !registration.otpReceiptId) {
        this.writeJson(response, 409, {
          ok: false,
          mode: job.mode,
          reason: "registration_otp_pending",
          retryable: true
        });
        return;
      }
      const receiptAlreadyReleased = job.releasedRegistrationOtpReceipts.has(registration.otpReceiptId);
      if (
        job.completed
        || (!receiptAlreadyReleased && job.totpRequests >= MAX_REGISTRATION_OTP_REQUESTS_PER_NONCE)
      ) {
        this.writeJson(response, 403, { ok: false, reason: "totp_limit_reached" });
        this.emitEvent({ type: "denied", nonce, profileName: job.profileName, mode: job.mode });
        return;
      }
      if (!receiptAlreadyReleased) {
        job.totpRequests += 1;
        job.releasedRegistrationOtpReceipts.add(registration.otpReceiptId);
      }
      this.writeJson(response, 200, {
        ok: true,
        nonce,
        mode: job.mode,
        code: registration.otp,
        receiptId: registration.otpReceiptId
      });
      this.emitEvent({
        type: "totp_released",
        nonce,
        profileName: job.profileName,
        state: safeState(message.state) === "registration_mfa_email_otp_step"
          ? "registration_mfa_email_otp_step"
          : "registration_otp_step",
        helperVersion,
        mode: job.mode
      });
      return;
    }
    if (!job.account) {
      this.writeJson(response, 403, { ok: false, reason: "account_unavailable" });
      this.emitEvent({ type: "denied", nonce, profileName: job.profileName });
      return;
    }
    if (job.completed || job.totpRequests >= MAX_TOTP_REQUESTS_PER_NONCE) {
      this.writeJson(response, 403, { ok: false, reason: "totp_limit_reached" });
      this.emitEvent({ type: "denied", nonce, profileName: job.profileName, username: job.account.username });
      return;
    }
    job.totpRequests += 1;
    job.totpReleased = true;
    const code = generateTotpCode(job.account.totpSecret);
    this.writeJson(response, 200, { ok: true, nonce, mode: job.mode, code });
    this.emitEvent({
      type: "totp_released",
      nonce,
      profileName: job.profileName,
      username: job.account.username,
      state: "totp_step",
      helperVersion,
      mode: job.mode
    });
  }

  private handleMfaEnrollmentRequest(message: Record<string, unknown>, response: ServerResponse): void {
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      return;
    }
    const registration = job.registration;
    if (job.mode !== "registration" || !registration || job.completed) {
      this.writeJson(response, 403, { ok: false, reason: "registration_unavailable" });
      return;
    }
    const requests = registration.mfaEnrollmentRequests ?? 0;
    if (requests >= MAX_MFA_ENROLLMENT_REQUESTS_PER_NONCE) {
      this.writeJson(response, 403, { ok: false, reason: "mfa_enrollment_limit_reached" });
      return;
    }
    const secret = typeof message.secret === "string"
      ? message.secret.replace(/\s+/g, "").toUpperCase()
      : "";
    if (secret.length > 256 || !validateTotpSecret(secret)) {
      this.writeJson(response, 400, { ok: false, reason: "invalid_mfa_secret" });
      return;
    }
    registration.mfaEnrollmentRequests = requests + 1;
    registration.mfaSecret = secret;
    registration.mfaVerified = false;
    const generatedAt = this.now();
    this.writeJson(response, 200, {
      ok: true,
      nonce,
      mode: job.mode,
      code: generateTotpCode(secret, generatedAt),
      validForMs: 30_000 - (generatedAt % 30_000)
    });
  }

  private async handleMfaEnrollmentComplete(message: Record<string, unknown>, response: ServerResponse): Promise<void> {
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      return;
    }
    const registration = job.registration;
    if (job.mode !== "registration" || !registration?.mfaSecret || job.completed) {
      this.writeJson(response, 409, { ok: false, reason: "mfa_enrollment_not_started" });
      return;
    }
    if (registration.mfaVerified && registration.mfaAccountRecordPersisted) {
      this.writeJson(response, 200, {
        ok: true,
        nonce,
        mode: job.mode,
        accountRecordPersisted: true
      });
      return;
    }
    const completionHandler = this.registrationMfaCompletionHandlers.get(nonce);
    if (completionHandler) {
      if (!registration.email || !registration.password) {
        this.writeJson(response, 409, { ok: false, reason: "mfa_account_record_material_unavailable" });
        return;
      }
      try {
        await completionHandler({
          nonce,
          runId: registration.runId,
          profileName: job.profileName,
          email: registration.email,
          password: registration.password,
          totpSecret: registration.mfaSecret
        });
        registration.mfaAccountRecordPersisted = true;
      } catch {
        this.writeJson(response, 500, {
          ok: false,
          reason: "mfa_account_record_persist_failed",
          retryable: true
        });
        return;
      }
    }
    registration.mfaVerified = true;
    this.writeJson(response, 200, {
      ok: true,
      nonce,
      mode: job.mode,
      accountRecordPersisted: Boolean(completionHandler)
    });
  }

  private async handleLoginResult(message: Record<string, unknown>, response: ServerResponse): Promise<void> {
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      this.writeJson(response, 403, { ok: false, reason: "unknown_or_expired_nonce" });
      this.emitEvent({ type: "denied", nonce, state: "unknown" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      this.writeJson(response, 409, {
        ok: false,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      });
      this.emitEvent({
        type: "denied",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state: safeState(message.state),
        status: "extension_not_reloaded",
        notes: helperVersionMismatchNote(helperVersion),
        helperVersion
      });
      return;
    }
    const state = safeState(message.state);
    const submittedNotes = typeof message.notes === "string" ? message.notes.slice(0, 160) : undefined;
    if (
      job.mode === "registration"
      && state === "logged_in"
      && submittedNotes === "registration_success"
      && !job.registration?.mfaVerified
    ) {
      this.writeJson(response, 409, { ok: false, reason: "mfa_not_verified" });
      return;
    }
    const registrationPaused = job.mode === "registration" && state === "manual_action_required";
    if (!FINAL_STATES.has(state) || state === "proxy_or_page_slow" || registrationPaused) {
      // A slow page is progress, not a failed job. A registration checkpoint
      // stops automation in this document, but retains the Operator waiter and
      // email lease for a user-directed reopen within the ORIGINAL deadline.
      this.emitEvent({
        type: "state",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state,
        domain: typeof message.domain === "string" ? message.domain : undefined,
        notes: submittedNotes,
        helperVersion,
        mode: job.mode
      });
      this.writeJson(response, 200, {
        ok: true,
        nonce,
        mode: job.mode,
        terminal: registrationPaused,
        retryable: !registrationPaused,
        preserveConfig: registrationPaused
      });
      return;
    }
    const classification = this.classifyTerminalStatus(job, state, submittedNotes);
    if (this.autoCreateLoginReceiptHandlers.has(nonce) && !await this.persistLoginReceipt(nonce, job, state, classification)) {
      this.writeJson(response, 503, { ok: false, reason: "login_receipt_unconfirmed" });
      return;
    }
    if (job.loginUntilStopped) job.loginAttemptFinished = true;
    const status = classification.status;
    const notes = classification.notes;
    this.emitEvent({
      type: "result",
      nonce,
      profileName: job.profileName,
      username: job.account?.username,
      state,
      status,
      domain: typeof message.domain === "string" ? message.domain : undefined,
      notes,
      helperVersion,
      mode: job.mode
    });
    const preserveConfig = notes !== "manual_action:email_verification_after_totp" && (job.loginUntilStopped || preserveForManualReopen(status));
    this.writeJson(response, 200, {
      ok: true,
      nonce,
      mode: job.mode,
      terminal: true,
      retryable: false,
      preserveConfig
    });
    const retainRegistrationMfa = job.mode === "registration"
      && state === "logged_in"
      && notes === "registration_success";
    if (!preserveConfig && !retainRegistrationMfa) {
      job.completed = true;
      this.clearNonce(nonce);
    } else if (retainRegistrationMfa) {
      job.completed = true;
    }
  }

  private parseMessage(raw: string): Record<string, unknown> | null {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return isObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async handleMessage(socket: WebSocket, message: Record<string, unknown>): Promise<void> {
    const type = String(message.type ?? "");
    const nonce = String(message.nonce ?? "");
    const job = nonce ? this.jobs.get(nonce) : undefined;
    if (!job || this.isExpired(job)) {
      if (job) this.clearNonce(nonce);
      socket.send(JSON.stringify({ type: "denied", nonce, reason: "unknown_or_expired_nonce" }));
      this.emitEvent({ type: "denied", nonce, state: "unknown" });
      return;
    }
    const helperVersion = helperVersionFromMessage(message);
    if (!helperVersionIsCurrent(message)) {
      socket.send(JSON.stringify({
        type: "denied",
        nonce,
        reason: "extension_not_reloaded",
        expectedHelperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        helperVersion
      }));
      this.emitEvent({
        type: "denied",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state: safeState(message.state),
        status: "extension_not_reloaded",
        notes: helperVersionMismatchNote(helperVersion),
        helperVersion
      });
      return;
    }

    if (!this.authorizeLoginAttempt(job, message, type === "hello")) {
      socket.send(JSON.stringify({ type: "denied", nonce, reason: "stale_login_attempt" }));
      return;
    }
    if (loginCredentialsHeld(job) && ["account_request", "totp_request"].includes(type)) {
      const holdState = job.launchHeld ? "launch_ready" : job.holdState ?? "launch_ready";
      this.emitEvent({ type: "state", nonce, profileName: job.profileName,
        mode: "login", state: "unknown", notes: `validation_hold_${holdState}` });
      socket.send(JSON.stringify({ type: "denied", nonce, reason: "validation_hold", holdState,
        launchHeld: job.launchHeld, autoCreateOfferGate: job.autoCreateOfferGate,
        loginExpiresAt: job.expiresAt }));
      return;
    }

    if (type === "hello" || type === "state") {
      const state = safeState(message.state);
      this.recordObservedLoginState(job, state);
      const launchReadyHeld = type === "state" && job.mode === "login" && job.launchHeld && message.state === "launch_ready";
      const scenarioHeld = type === "state" && job.holdState && !job.holdReleased && message.state === job.holdState;
      const holdState = launchReadyHeld ? "launch_ready" : scenarioHeld ? job.holdState : undefined;
      this.emitEvent({
        type: type === "hello" ? "hello" : "state",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state,
        domain: typeof message.domain === "string" ? message.domain : undefined,
        notes: holdState ? `validation_hold_${holdState}` : typeof message.notes === "string" ? message.notes.slice(0, 160) : undefined,
        helperVersion
      });
      socket.send(JSON.stringify({ type: "ack", nonce,
        mode: job.mode, launchHeld: job.launchHeld,
        autoCreateOfferGate: job.autoCreateOfferGate,
        ...(holdState ? { holdState, reason: "validation_hold" } : {}),
        loginUntilStopped: job.loginUntilStopped, loginExpiresAt: job.expiresAt }));
      return;
    }

    if (type === "automation_receipt") {
      const state = safeState(message.state);
      const credentialWasReleased = state === "totp_step"
        ? job.totpReleased
        : job.releasedLoginCredentialStates.has(state);
      if (
        job.mode !== "login"
        || !LOGIN_ACTIONABLE_STATES.has(state)
        || message.receipt !== "submit_dispatched"
        || !credentialWasReleased
      ) {
        socket.send(JSON.stringify({ type: "denied", nonce, reason: "login_automation_receipt_invalid" }));
        return;
      }
      job.loginAutomationReceipts.add(state);
      this.emitEvent({
        type: "automation_receipt",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state,
        helperVersion,
        mode: job.mode,
        notes: `${state}_submit_dispatched_by_automation`
      });
      socket.send(JSON.stringify({ type: "ack", nonce, receipt: "submit_dispatched" }));
      return;
    }

    if (type === "account_request") {
      if (!job.account) {
        socket.send(JSON.stringify({ type: "denied", nonce, reason: "account_unavailable" }));
        this.emitEvent({ type: "denied", nonce, profileName: job.profileName });
        return;
      }
      if (job.accountRequests >= MAX_ACCOUNT_REQUESTS_PER_NONCE || job.completed) {
        socket.send(JSON.stringify({ type: "denied", nonce, reason: "account_request_limit_reached" }));
        this.emitEvent({ type: "denied", nonce, profileName: job.profileName, username: job.account.username });
        return;
      }
      const requestedLoginState: ChatGptLoginState = safeState(message.state) === "password_step"
        ? "password_step"
        : "email_step";
      job.accountRequests += 1;
      job.releasedLoginCredentialStates.add(requestedLoginState);
      socket.send(JSON.stringify({
        type: "account",
        nonce,
        username: job.account.username,
        password: job.account.password
      }));
      this.emitEvent({
        type: "account_released",
        nonce,
        profileName: job.profileName,
        username: job.account.username,
        state: requestedLoginState,
        helperVersion
      });
      return;
    }

    if (type === "totp_request") {
      if (!job.account) {
        socket.send(JSON.stringify({ type: "denied", nonce, reason: "account_unavailable" }));
        this.emitEvent({ type: "denied", nonce, profileName: job.profileName });
        return;
      }
      if (job.completed || job.totpRequests >= MAX_TOTP_REQUESTS_PER_NONCE) {
        socket.send(JSON.stringify({ type: "denied", nonce, reason: "totp_limit_reached" }));
        this.emitEvent({ type: "denied", nonce, profileName: job.profileName, username: job.account.username });
        return;
      }
      job.totpRequests += 1;
      job.totpReleased = true;
      const code = generateTotpCode(job.account.totpSecret);
      socket.send(JSON.stringify({ type: "totp_code", nonce, code }));
      this.emitEvent({
        type: "totp_released",
        nonce,
        profileName: job.profileName,
        username: job.account.username,
        state: "totp_step",
        helperVersion
      });
      return;
    }

    if (type === "result") {
      const state = safeState(message.state);
      const notes = typeof message.notes === "string" ? message.notes.slice(0, 160) : undefined;
      const registrationPaused = job.mode === "registration" && state === "manual_action_required";
      if (!FINAL_STATES.has(state) || state === "proxy_or_page_slow" || registrationPaused) {
        this.emitEvent({
          type: "state",
          nonce,
          profileName: job.profileName,
          username: job.account?.username,
          state,
          domain: typeof message.domain === "string" ? message.domain : undefined,
          notes,
          helperVersion
        });
        socket.send(JSON.stringify({
          type: "ack",
          nonce,
          terminal: registrationPaused,
          retryable: !registrationPaused,
          preserveConfig: registrationPaused
        }));
        return;
      }
      const classification = this.classifyTerminalStatus(job, state, notes);
      if (this.autoCreateLoginReceiptHandlers.has(nonce) && !await this.persistLoginReceipt(nonce, job, state, classification)) {
        socket.send(JSON.stringify({ type: "denied", nonce, reason: "login_receipt_unconfirmed" }));
        return;
      }
      if (job.loginUntilStopped) job.loginAttemptFinished = true;
      const status = classification.status;
      this.emitEvent({
        type: "result",
        nonce,
        profileName: job.profileName,
        username: job.account?.username,
        state,
        status,
        domain: typeof message.domain === "string" ? message.domain : undefined,
        notes: classification.notes,
        helperVersion
      });
      const preserveConfig = classification.notes !== "manual_action:email_verification_after_totp" && (job.loginUntilStopped || preserveForManualReopen(status));
      socket.send(JSON.stringify({
        type: "ack",
        nonce,
        terminal: true,
        retryable: false,
        preserveConfig
      }));
      if (!preserveConfig) {
        job.completed = true;
        this.clearNonce(nonce);
      }
      return;
    }

    socket.send(JSON.stringify({ type: "error", nonce, reason: "unsupported_type" }));
  }

  private isExpired(job: RegisteredJob): boolean {
    return !job.loginUntilStopped && this.now() >= job.expiresAt;
  }

  private emitEvent(event: Omit<ChatGptExtensionEvent, "timestamp">): void {
    this.emit("event", {
      ...event,
      loginAttemptId: event.loginAttemptId ?? this.jobs.get(event.nonce)?.loginAttemptId,
      timestamp: new Date(this.now()).toISOString()
    } satisfies ChatGptExtensionEvent);
  }
}
