import { explainProxyUnknown, isProxyReasonCode, isProxyWaitReason, receiptIssueCodes, isStatusIssue } from "./proxyWaitReason.js";
import { inventoryReasons, projectDiagnostic, type AutoCreateDiagnostic } from "./autoCreateDiagnostics.js";
import { mkdir, appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { enforceRetention } from "./retention.js";
import { maskEmail } from "./identity.js";

export type LogStatus = "planned" | "started" | "success" | "partial" | "failed" | "warning" | "error" | "unknown";

export interface LogEvent {
  command: string;
  action: string;
  event?: string;
  level?: "info" | "debug" | "warn" | "error";
  status: LogStatus;
  profile?: string;
  jobId?: string;
  profileId?: string;
  profileName?: string;
  phase?: "A" | "B" | "C";
  attemptId?: string;
  sessionId?: string;
  message?: string;
  screenshotPath?: string;
  details?: unknown;
}

export interface LogRecord extends LogEvent {
  timestamp: string;
  sequence?: number;
}

export type LogSink = (record: LogRecord) => void | Promise<void>;

const SECRET_KEY = /(^key$|key$|api[-_]?key|password|^otp$|otp[-_]?code|totp|code|secret|token|cookie|session|localStorage|sessionStorage|authorization)/i;
const IDENTITY_KEY = /(^|_)(username|email|account)(s)?$/i;
const SAFE_DIAGNOSTIC_KEYS = new Set([
  "sessionid", "expectedsessionid", "jobid", "expectedjobid", "decodedjobid",
  "profileid", "expectedprofileid", "decodedprofileid", "attemptid", "expectedattemptid",
  "phase", "expectedphase", "decodedphase", "errorcode", "providererrorcode", "rejectioncode",
  "servicecode", "otpindex", "otpcount", "lastseenotpcount", "cachedotpcount", "observedotpcount", "usedotpcount",
  "contextdecodesuccess", "actualdecodedcontexthash", "expectedcontexthash",
  "encodedcontextlength", "semanticmatch", "pathsemanticmatch", "receivedframes",
  "receivedchunks", "expectedchunks", "doneseen", "payloadhashmatch", "processexitcode",
  "retryable"
]);
const SENSITIVE_DIAGNOSTIC_KEYS = new Set([
  "rawcontext", "encodedcontext", "ctx", "rawurl", "starturl", "rawstarturl", "encodedurl",
  "payload", "rawpayload", "chunk", "rawchunk", "glafp2chunk", "rawglafp2chunk",
  "accountstext", "credential", "credentials", "password", "otp", "otpcode", "totp", "token",
  "cookie", "authorization", "apikey", "proxycredential", "proxypassword", "nativesecret",
  "hmacsecret", "nativehmacsecret", "pan", "primaryaccountnumber", "card", "paymentcard", "creditcard",
  "cardnumber", "creditcardnumber", "paymentcardnumber", "cvv", "cvc", "cvv2", "cvc2", "securitycode",
  "cardsecuritycode", "cardexpiry", "cardexpiration", "cardexpirydate", "cardholder", "cardholdername"
]);

// Free-form errors can include quoted JSON, whitespace and multi-word values.
// Keep the diagnostic prefix, and omit the rest when a sensitive assignment starts.
const PRIVATE_ASSIGNMENT = new RegExp(
  String.raw`(\b(?:` + [
    String.raw`(?:proxy[-_ ]?)?password|(?:access[-_ ]?|refresh[-_ ]?)?token|api[-_ ]?key|secret|otp|totp`,
    String.raw`pan|primary[-_ ]?account[-_ ]?number|cvv2?|cvc2?|(?:card[-_ ]?)?security[-_ ]?code`,
    String.raw`(?:(?:credit|payment)[-_ ]?)?card(?:[-_ ]?(?:number|expiry(?:[-_ ]?date)?|expiration|holder(?:[-_ ]?name)?))?`
  ].join("|") + String.raw`)["']?\s*[:=]\s*)[\s\S]*`, "i"
);

function redact(value: unknown, key = ""): unknown {
  const normalizedKey = key.replace(/[-_ ]/g, "").toLocaleLowerCase("en-US");
  if (SENSITIVE_DIAGNOSTIC_KEYS.has(normalizedKey)) return "***";
  if (!SAFE_DIAGNOSTIC_KEYS.has(normalizedKey) && SECRET_KEY.test(key)) return "***";
  if (IDENTITY_KEY.test(key) && typeof value === "string") value = maskEmail(value);
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redact(child, childKey)]));
  }
  if (typeof value === "string") {
    return value
      .replace(PRIVATE_ASSIGNMENT, "$1***")
      .replace(/(\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)["']?\s*[:=]\s*)[^\r\n]*/gi, "$1***")
      .replace(/\b(Bearer|Basic)\s+[a-z0-9._~+\/=-]+/gi, "$1 ***")
      .replace(/\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi, (_match, first: string, domain: string) => `${first}***@${domain}`)
      .replace(/(proxy_password|password|token)=([^&\s]+)/gi, "$1=***")
      .replace(/([?&](?:api[-_]?key|key)=)([^&\s]+)/gi, "$1***")
      .replace(/:\/\/([^:@/\s]+):([^@/\s]+)@/g, "://$1:***@");
  }
  return value;
}

const AUTO_LOG_LABELS = new Set([
  "auto-create", "gologin:create-action", "auto-create:proxy:recovery-readback",
  "auto-create:proxy-retry", "auto-create:profile-stop", "auto-create:payment-success-finalized",
  "chatgpt:browser_started", "chatgpt:profile_opened", "chatgpt:startup_failed",
  "chatgpt:invalid_credentials", "chatgpt:invalid_totp", "chatgpt:proxy_or_page_slow",
  "chatgpt:failed", "chatgpt:batch-complete"
]);
const AUTO_LIFECYCLE_ACTIONS = new Set([
  "auto-create:login-stage", "auto-create:success-stage", "auto-create:profile-stop", "auto-create:run-stage", "auto-create:noi-proxy"
]);
const AUTO_LIFECYCLE_STAGES = new Set([
  "placement_verified", "placement_incomplete", "placement_failed",
  "run_setup_started", "run_placement_prepared", "run_bridge_acquired", "run_pairs_ready", "run_batch_failed",
  "run_lookup_started", "run_predispatch_unavailable", "run_dispatched", "run_start_unconfirmed",
  "run_bridge_ready", "run_bridge_failed", "run_before_dispatch_failed", "run_watchdog_cleared",
  "job_registered", "helper_connected", "email_form_detected", "credentials_released", "email_submit_dispatched",
  "email_verification", "password_form_detected", "password_submit_dispatched", "totp_form_detected",
  "totp_submit_dispatched", "login_completed", "login_page_slow_observed", "login_timeout_or_page_slow", "login_failed_unconfirmed", "login_invalid_credentials",
  "login_invalid_totp", "login_manual_action", "bridge_denied", "offer_upgrade", "offer_unconfirmed",
  "noi_rotation_RUNTIME_ERROR", "noi_rotation_INVALID_INPUT", "noi_rotation_STALE_SESSION",
  "noi_rotation_APP_NOT_READY", "noi_rotation_NOT_PAIRED", "noi_rotation_UNKNOWN",
  "noi_rotation_PENDING", "noi_rotation_BUSY", "noi_rotation_PROFILE_RATE_LIMIT", "noi_rotation_OTHER",
  "noi_rotation_requested", "noi_rotation_applied", "noi_rotation_receipt_unconfirmed", "offer_rotations_exhausted",
  "success_payment_observed", "success_receipt_detected", "success_stop_started", "success_stop_completed",
  "success_wait_started", "success_account_saved", "success_account_save_failed", "success_cleanup_queued", "stop_waiting_for_ui",
  "stop_requesting", "stop_ui_stopped", "stop_process_absent", "close_unconfirmed",
  "request_started", "request", "status", "route_readback", "launch_ui_ready", "create_returned", "launch_failed",
  "pipeline_diagnostic", "startup_verified", "startup_verification_failed"
]);
const SUCCESS_WARNINGS = new Set([
  "success_owner_review_required", "success_owner_review_failed",
  "success_notification_failed", "success_owner_unconfirmed", "success_waiting_for_owner",
  "success_owner_retired", "success_callback_unavailable"
]);
const AUTO_LOG_STATUSES = new Set<LogStatus>(["planned", "started", "success", "partial", "failed", "warning", "error", "unknown"]);

function dataFields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const fields: Record<string, unknown> = Object.create(null);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if ("value" in descriptor) fields[key] = descriptor.value;
  }
  return fields;
}

function autoLogRecord(input: Omit<LogEvent, "command">, sequence: number): LogRecord {
  const { action, event, status, level, phase, details } = input;
  const safe: LogRecord = {
    timestamp: new Date().toISOString(), command: "auto-create", sequence,
    action: AUTO_LOG_LABELS.has(action) || AUTO_LIFECYCLE_ACTIONS.has(action) ? action : "auto-create",
    status: AUTO_LOG_STATUSES.has(status) ? status : "unknown"
  };
  if (event && AUTO_LOG_LABELS.has(event)) safe.event = event;
  if (level === "info" || level === "debug" || level === "warn" || level === "error") safe.level = level;
  if (phase === "A" || phase === "B" || phase === "C") safe.phase = phase;
  if (AUTO_LIFECYCLE_ACTIONS.has(action)) {
    if (typeof input.profileId === "string" && /^[a-f0-9]{24}$/.test(input.profileId)) safe.profileId = input.profileId;
    const name = input.profileName ?? input.profile;
    if (typeof name === "string" && /^profile-\d{1,12}$/.test(name)) safe.profileName = name;
    if (typeof input.jobId === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.jobId)) safe.jobId = input.jobId;
  }
  if (input.message !== undefined) safe.message = "Details omitted for privacy.";
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const source = dataFields(details);
    const fields: Record<string, number | boolean | string> = {};
    for (const key of ["receivedFrames", "receivedChunks", "expectedChunks", "processExitCode", "attemptNumber"]) {
      const n = source[key];
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647) fields[key] = n;
    }
    for (const key of ["contextDecodeSuccess", "semanticMatch", "pathSemanticMatch", "doneSeen", "payloadHashMatch", "retryable", "aborted"]) {
      const flag = source[key];
      if (typeof flag === "boolean") fields[key] = flag;
    }
    if (action === "gologin:create-action") {
      const labels: Record<string, readonly string[]> = {
        method: ["click", "dblclick", "fill", "press", "check", "uncheck", "selectOption", "waitFor", "waitForSelector", "waitForTimeout", "count", "isVisible", "isEnabled", "inputValue", "innerText", "textContent", "getAttribute", "evaluate", "evaluateAll", "hover", "focus", "scrollIntoViewIfNeeded", "setInputFiles", "goto", "reload", "waitForLoadState", "waitForURL", "screenshot"],
        stage: ["start", "end", "summary"],
        phase: ["create", "creating", "configure", "proxy", "extensions", "fingerprint", "submit", "verify", "A", "B", "C"],
        errorCategory: ["timeout", "type_error", "operation_error"]
      };
      for (const [key, allowed] of Object.entries(labels)) {
        if (typeof source[key] === "string" && allowed.includes(source[key] as string)) fields[key] = source[key] as string;
      }
    }
    if (Object.keys(fields).length) safe.details = fields;
    if (action === "auto-create:noi-proxy") {
      if (source.stage === "pipeline_diagnostic") {
        const labels: Record<string, readonly string[]> = {
          phase: ["initial_persist", "initial_gate", "create_direct", "profile_binding", "created_persist", "profile_gate",
            "proxy_intent_persist", "proxy_gate", "owner_scope", "bind_profile", "bound_gate", "proxy_request", "post_proxy"],
          outcome: ["started", "failed", "unconfirmed"],
          reason: ["aborted", "exception", "invalid_profile", "binding_mismatch", "scope_unavailable", "bind_rejected",
            "persist_rejected", "gate_rejected"]
        };
        for (const [key, allowed] of Object.entries(labels)) {
          if (typeof source[key] === "string" && allowed.includes(source[key] as string)) fields[key] = source[key] as string;
        }
        if (typeof source.generation === "number" && Number.isSafeInteger(source.generation) && source.generation >= 0) fields.generation = source.generation;
        if (typeof source.slot === "number" && Number.isInteger(source.slot) && source.slot >= 1 && source.slot <= 9) fields.slot = source.slot;
      }
      if (source.stage === "startup_verification_failed" && typeof source.step === "string" &&
          ["check_abort", "profile_binding", "account_binding", "bridge_binding", "profile_directory"].includes(source.step)) fields.step = source.step;
      if (source.stage === "startup_verification_failed" && source.step === "profile_directory" && typeof source.inventoryCode === "string" &&
          inventoryReasons.includes(source.inventoryCode)) fields.inventoryCode = source.inventoryCode;
      const readinessLabels: Record<string, readonly string[]> = {
        readinessState: ["READY", "CHECKING", "WAIT_WINDOWS", "WAIT_PAIRING", "WAIT_PERMISSION", "REVOKED", "MISSING_NOI", "UNCONFIRMED", "EXPIRED", "UNAVAILABLE"],
        probeIssue: ["receiver_missing", "probe_timeout", "bad_reply", "transport_error"],
        probeNative: ["RECENT", "UNCONFIRMED"], probeRank: ["ALLOWED", "NOT_ALLOWED"],
        probeTrigger: ["startup", "installed", "alarm", "worker-wake"],
        requestPhase: ["queued", "lock", "records", "wait_ready", "session", "dispatch", "complete", "error"],
        failurePhase: ["queued", "lock", "records", "wait_ready", "session", "dispatch", "complete", "error"],
        receiptIssue: receiptIssueCodes,
        requestFailure: ["worker_ineligible", "lock_unavailable", "lock_busy", "readiness_timeout", "session_unconfirmed", "dispatch_unconfirmed", "remote_unavailable", "exception"]
      };
      for (const [key, allowed] of Object.entries(readinessLabels)) {
        if (typeof source[key] === "string" && allowed.includes(source[key] as string)) fields[key] = source[key] as string;
      }
      for (const key of ["probeAgeMs", "nextProbeInMs", "probeFailures", "queueWaitMs", "readyWaitMs", "sessionWaitMs", "dispatchWaitMs", "totalWaitMs"]) {
        const value = source[key];
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= (key === "probeFailures" ? 4 : 3600000)) fields[key] = value;
      }
      if (isProxyWaitReason(source.wait)) fields.wait = source.wait;
      if (isProxyReasonCode(source.previousReason)) fields.previousReason = source.previousReason;
      if (isStatusIssue(source.statusIssue)) fields.statusIssue = source.statusIssue;
      if (typeof source.documentRevoked === "boolean") fields.documentRevoked = source.documentRevoked;
      if (typeof source.retryCode === "string" && ["BUSY", "APP_NOT_READY", "NOT_PAIRED"].includes(source.retryCode)) fields.retryCode = source.retryCode;
      if (typeof source.stage === "string" && ["request_started", "request", "status", "route_readback"].includes(source.stage)) {
        const slot = source.slot;
        if (typeof slot === "number" && Number.isSafeInteger(slot) && slot >= 1 && slot <= 9) fields.slot = slot;
        for (const key of ["generation", "pollNumber", "sinceRequestMs", "reasonStreak", "reasonDurationMs", "statusGrants", "presenceAgeMs", "receiptAgeMs", "issueAgeMs", "operationNumber"]) {
          const value = source[key];
          if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647) fields[key] = value;
        }
      }
      if (typeof source.launchPhase === "string" && ["create", "profile_binding", "ui_handoff", "verify_started"].includes(source.launchPhase)) fields.launchPhase = source.launchPhase;
      if (typeof source.reasonCode === "string" && ["STARTUP_TIMEOUT", "EARLY_COMPLETION", "ABORTED", "OTHER"].includes(source.reasonCode)) fields.reasonCode = source.reasonCode;
      for (const key of ["jobPresent", "bootstrapSeen", "commandPrepared", "commandIssued", "resultSeen", "networkHeld", "jobCompleted"]) {
        if (typeof source[key] === "boolean") fields[key] = source[key] as boolean;
      }
      if (typeof source.outcome === "string" && ["APPLIED", "PENDING", "UNKNOWN", "REJECTED"].includes(source.outcome)) fields.outcome = source.outcome;
      if (typeof source.code === "string" && ["APPLIED", "PENDING", "FAILED", "CANCELED", "UNKNOWN", "APP_NOT_READY", "BUSY", "NOT_PAIRED", "UNAVAILABLE"].includes(source.code)) fields.code = source.code;
      if (typeof source.acceptance === "string" && ["ACCEPTED", "UNKNOWN", "NOT_SENT", "REFUSED"].includes(source.acceptance)) fields.acceptance = source.acceptance;
      if (typeof source.ok === "boolean") fields.ok = source.ok;
      if (action === "auto-create:noi-proxy" && (source.stage === "request" || source.stage === "status") &&
          (fields.outcome === "UNKNOWN" || fields.outcome === "PENDING" || fields.outcome === "REJECTED")) {
        const reason = explainProxyUnknown(fields);
        fields.reasonCode = reason.code;
        fields.reasonSource = reason.source;
        if (fields.outcome === "UNKNOWN") fields.outcome = reason.code;
        if (typeof source.reasonChanged === "boolean") fields.reasonChanged = source.reasonChanged;
        if (fields.code === "UNKNOWN") delete fields.code;
        if (fields.acceptance === "UNKNOWN") delete fields.acceptance;
        const label = fields.slot !== undefined ? "Slot " + fields.slot + " · " : "";
        const step = source.stage === "status" ? "Kiểm tra lần " + (fields.pollNumber ?? "—") : "Yêu cầu proxy";
        const elapsed = typeof fields.sinceRequestMs === "number" ? " · " + (fields.sinceRequestMs / 1000).toFixed(1) + " giây từ lúc bắt đầu" : "";
        const repeated = typeof fields.reasonStreak === "number" && fields.reasonStreak > 1 ? " · " + fields.reasonStreak + " lần liên tiếp" : "";
        safe.message = label + step + " · " + reason.code + " — " + reason.message + elapsed + repeated;
      }
      if (fields.outcome === "APPLIED" && fields.previousReason) {
        safe.message = "Đã xác nhận cấp proxy sau " + fields.previousReason + ".";
      }
      if (typeof source.elapsedMs === "number" && Number.isSafeInteger(source.elapsedMs) && source.elapsedMs >= 0 && source.elapsedMs <= 3600000) fields.elapsedMs = source.elapsedMs;
      if (Object.keys(fields).length) safe.details = fields;
    }
    if (action === "auto-create:profile-stop") {
      const closeLabels: Record<string, readonly string[]> = {
        closeReason: ["external_unknown", "slot_expired", "terminal_success", "terminal_failure", "terminal_exhausted", "terminal_invalid", "noi_proxy_request_failed", "noi_proxy_not_confirmed", "other_or_missing"],
        closeInitiator: ["workflow_lease_recovery", "slot_deadline", "process_inventory", "workflow_terminal", "noi_offer_terminal", "completion_reducer", "noi_pipeline", "other_or_missing"]
      };
      for (const [key, allowed] of Object.entries(closeLabels)) {
        if (typeof source[key] === "string" && allowed.includes(source[key] as string)) fields[key] = source[key] as string;
      }
    }
    if (AUTO_LIFECYCLE_ACTIONS.has(action) && typeof source.stage === "string" &&
        (AUTO_LIFECYCLE_STAGES.has(source.stage) ||
         (action === "auto-create:login-stage" && status === "started"
           && ["login_reload_planned_1", "login_reload_planned_2", "login_reload_planned_3"].includes(source.stage)) ||
         (action === "auto-create:profile-stop" && status === "warning" && source.stage === "stop_not_dispatched") ||
         (action === "auto-create:success-stage" && status === "warning" && SUCCESS_WARNINGS.has(source.stage)))) {
      safe.details = { ...fields, stage: source.stage };
      if (action === "auto-create:run-stage" && ["run_bridge_failed", "run_batch_failed"].includes(source.stage)) {
        const operations = ["auth_gate_open", "auth_gate_close", "auth_gate_discard", "auth_read",
          "auth_directory", "auth_stage", "auth_replace", "auth_discard", "auth_remove", "auth_cleanup", "auth_unlink"];
        const calls = ["open", "read", "write", "close", "rename", "unlink", "mkdir", "stat", "unknown"];
        const codes = ["EPERM", "EACCES", "ENOENT", "EBUSY", "EEXIST", "EMFILE", "ENOSPC", "EIO", "ENOTDIR", "EISDIR", "EROFS"];
        if (typeof source.authOperation === "string" && operations.includes(source.authOperation)
            && typeof source.authSyscall === "string" && calls.includes(source.authSyscall)
            && typeof source.authAttempts === "number" && Number.isInteger(source.authAttempts)
            && source.authAttempts >= 1 && source.authAttempts <= 7) {
          Object.assign(safe.details!, { authOperation: source.authOperation, authSyscall: source.authSyscall,
            authAttempts: source.authAttempts, authCode: typeof source.authCode === "string" && codes.includes(source.authCode) ? source.authCode : "OTHER" });
        }
      }
      if (action === "auto-create:run-stage" && source.stage === "run_watchdog_cleared") {
        for (const key of ["jobPresent", "bootstrapSeen", "commandPrepared", "commandIssued", "networkHeld", "resultSeen"]) {
          if (typeof source[key] === "boolean") Object.assign(safe.details!, { [key]: source[key] });
        }
        if (source.startupDeadlineMs === 240000) Object.assign(safe.details!, { startupDeadlineMs: 240000 });
      }
      const safeReasonCodes = [
        "PROFILE_START_FAILED", "PROFILE_START_IDENTITY_UNAVAILABLE", "CHATGPT_EXTENSION_NOT_READY",
        "PROFILE_NOT_FOUND", "PROFILE_ROW_DISCONNECTED", "PROFILE_RUNTIME_UNKNOWN", "RUN_CONTROL_UNAVAILABLE",
        "PROFILE_START_NOT_NEEDED", "PROFILE_START_DISPATCH_UNAVAILABLE",
        "ERRNO_EPERM", "ERRNO_EACCES", "ERRNO_ENOENT", "ERRNO_EBUSY", "ERRNO_EEXIST", "ERRNO_EMFILE",
        "ERRNO_ENOSPC", "ERRNO_OTHER", "ABORTED", "TYPE_ERROR", "RANGE_ERROR", "ERROR", "NON_ERROR",
        "NO_BRIDGE_PORT", "NATIVE_AUTH_INIT", "PLACEMENT_PROCESS_TIMEOUT", "PLACEMENT_IDENTITY_CONFLICT", "PLACEMENT_APPDATA_UNAVAILABLE",
        "PLACEMENT_OWNER_CHANGED", "AMBIGUOUS_DIRECTORY", "ACCESS_DENIED", "IDENTITY_CONFLICT",
        "UNCONFIRMED", "BROWSER_COMMAND_UNAVAILABLE", "INCOMPLETE_INVENTORY", "INVALID_DIRECTORY", "TIMEOUT"
      ];
      if (action === "auto-create:run-stage" && typeof source.reasonCode === "string"
        && safeReasonCodes.includes(source.reasonCode)) {
        Object.assign(safe.details!, { reasonCode: source.reasonCode });
      }
    }
  }
  if (AUTO_LIFECYCLE_ACTIONS.has(action) && safe.status === "success" && !(safe.details as Record<string, unknown> | undefined)?.stage) safe.status = "unknown";
  return safe;
}

// Listener events are a closed set. Never forward process data, free text
// or inherited job context to the file, console or optional sink.
const WINDOWS_OBSERVATIONS = new Set([
  "verified", "absent", "conflict", "native-missing", "broker-missing", "proof-missing",
  "invalid-installation", "inspect-error", "timeout", "launch-error", "verify-error"
]);

function windowsListenerRecord(event: Omit<LogEvent, "command">, sequence: number): LogRecord {
  const fields = dataFields(event);
  const observation = dataFields(fields.details).observation;
  const action = fields.action === "noi:windows-listener" ? "noi:windows-listener" : "noi:unknown";
  const status = observation === "verified" ? "success" : "warning";
  const base = { timestamp: new Date().toISOString(), command: "noi-windows", action, sequence };
  if (action !== "noi:windows-listener" || typeof observation !== "string" ||
      !WINDOWS_OBSERVATIONS.has(observation) || fields.status !== status) {
    return { ...base, status: "unknown" };
  }
  return { ...base, status, details: { observation } };
}

// A live logger may append again after another logger starts a retention sweep.
const writers = new Set<WeakRef<Logger>>();
function* activeLogPaths() {
  for (const ref of writers) {
    const writer = ref.deref();
    if (writer) yield writer.logPath;
    else writers.delete(ref);
  }
}

export class Logger {
  readonly logPath: string;
  private writeTail: Promise<void> = Promise.resolve();
  private retentionChecked = false;
  private sequence = 0;
  private readonly secrets = new Set<string>();

  constructor(
    private readonly command: string,
    root = resolve("logs"),
    private readonly sink?: LogSink,
    private readonly context: { jobId?: string } = {}
  ) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    writers.add(new WeakRef(this));
    this.logPath = join(resolve(root), `${stamp}-${command}.jsonl`);
  }

  /** Defense in depth for exception strings; input values are never trace metadata. */
  registerSecrets(values: Iterable<string | undefined>): void {
    for (const value of values) {
      if (!value || value.length < 4) continue;
      this.secrets.add(value);
      this.secrets.add(encodeURIComponent(value));
    }
  }

  get jobId(): string | undefined { return this.context.jobId; }

  private maskKnownSecrets(value: unknown): unknown {
    if (typeof value === "string") {
      for (const secret of this.secrets) value = (value as string).split(secret).join("***");
      return value;
    }
    if (Array.isArray(value)) return value.map(item => this.maskKnownSecrets(item));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, this.maskKnownSecrets(child)]));
    }
    return value;
  }

  publicError(error: unknown): string {
    // Never invoke arbitrary coercion or getters while handling a failed operation.
    try {
      const message = typeof error === "string" ? error
        : error instanceof Error ? Object.getOwnPropertyDescriptor(error, "message")?.value : undefined;
      if (typeof message === "string") return redact(this.maskKnownSecrets(message)) as string;
    } catch { /* The rejected object itself may no longer be accessible. */ }
    return "Job failed.";
  }

  async write(event: Omit<LogEvent, "command">): Promise<void> {
    if (this.command === "noi-windows") {
      const record = windowsListenerRecord(event, ++this.sequence);
      await this.appendRecord(this.maskKnownSecrets(record) as LogRecord);
      return;
    }
    const safeEvent = this.command === "auto-create" ? dataFields(event) as unknown as Omit<LogEvent, "command"> : event;
    const record = this.command === "auto-create"
      ? this.maskKnownSecrets(autoLogRecord(safeEvent, ++this.sequence)) as LogRecord
      : this.maskKnownSecrets(redact(this.maskKnownSecrets({
          timestamp: new Date().toISOString(),
          command: this.command,
          ...event,
          jobId: event.jobId ?? this.context.jobId,
          sequence: ++this.sequence
        }))) as LogRecord;
    await this.appendRecord(record);
  }

  async writeDiagnostic(input: AutoCreateDiagnostic): Promise<void> {
    await this.appendRecord({ timestamp: new Date().toISOString(), command: this.command,
      sequence: ++this.sequence, action: "auto-create:diagnostic", status: "success",
      details: { ...projectDiagnostic(input) } });
  }

  private async appendRecord(record: LogRecord): Promise<void> {
    const write = this.writeTail.then(async () => {
      const root = resolve(this.logPath, "..");

      if (!this.retentionChecked) {
        await mkdir(root, { recursive: true });
        this.retentionChecked = true;
        await enforceRetention(root, {
          maxAgeMs: 14 * 24 * 60 * 60_000,
          maxBytes: 50 * 1024 * 1024,
          exclude: activeLogPaths()
        });
      }
      let serialized = JSON.stringify(record);
      if (this.command !== "auto-create" && this.command !== "noi-windows") {
        // Generic events may carry a custom toJSON. Sanitize its output as
        // plain data and use that same snapshot for the file, sink and CLI.
        const snapshot: unknown = JSON.parse(serialized);
        record = this.maskKnownSecrets(redact(this.maskKnownSecrets(snapshot))) as LogRecord;
        serialized = JSON.stringify(record);
      }
      const line = serialized + "\n";
      try {
        await appendFile(this.logPath, line, "utf8");
      } catch (error) {
        // Only a missing path at open proves no bytes were appended.
        const failure = error as NodeJS.ErrnoException;
        if (failure?.code !== "ENOENT" || failure.syscall !== "open") throw error;
        await mkdir(root, { recursive: true });
        await appendFile(this.logPath, line, "utf8");
      }
      // The sink receives its own plain copy and cannot alter console output.
      await this.sink?.(JSON.parse(serialized) as LogRecord);
      const profile = record.profile ? ` [${record.profile}]` : "";
      const message = record.message ? ` - ${record.message}` : "";
      if (record.action !== "gologin:create-action" || record.level !== "debug") {
        // A desktop launcher can close its pipe while Electron is still running.
        // File and UI logging above do not depend on the lifetime of stdout.
        if (!process.versions.electron) console.log(`${record.status.toUpperCase()} ${record.action}${profile}${message}`);
      }
    });
    this.writeTail = write.catch(() => undefined);
    try { await write; }
    catch (error) {
      if (this.command === "auto-create") throw new Error("Auto Create diagnostic write failed");
      throw error;
    }
  }
}
