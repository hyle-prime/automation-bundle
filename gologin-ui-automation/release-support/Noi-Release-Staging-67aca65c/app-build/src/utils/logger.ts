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
  "hmacsecret", "nativehmacsecret"
]);

function redact(value: unknown, key = ""): unknown {
  const normalizedKey = key.replace(/[-_]/g, "").toLocaleLowerCase("en-US");
  if (SENSITIVE_DIAGNOSTIC_KEYS.has(normalizedKey)) return "***";
  if (!SAFE_DIAGNOSTIC_KEYS.has(normalizedKey) && SECRET_KEY.test(key)) return "***";
  if (IDENTITY_KEY.test(key) && typeof value === "string") return maskEmail(value);
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redact(child, childKey)]));
  }
  if (typeof value === "string") {
    return value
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
  "auto-create:login-stage", "auto-create:success-stage", "auto-create:profile-stop", "auto-create:run-stage"
]);
const AUTO_LIFECYCLE_STAGES = new Set([
  "run_lookup_started", "run_predispatch_unavailable", "run_dispatched", "run_start_unconfirmed",
  "job_registered", "helper_connected", "email_form_detected", "credentials_released", "email_submit_dispatched",
  "email_verification", "password_form_detected", "password_submit_dispatched", "totp_form_detected",
  "totp_submit_dispatched", "login_completed", "login_page_slow_observed", "login_timeout_or_page_slow", "login_failed_unconfirmed", "login_invalid_credentials",
  "login_invalid_totp", "login_manual_action", "bridge_denied", "offer_upgrade", "offer_unconfirmed",
  "success_wait_started", "success_account_saved", "success_cleanup_queued", "stop_waiting_for_ui",
  "stop_requesting", "stop_ui_stopped", "stop_process_absent", "close_unconfirmed"
]);
const AUTO_LOG_STATUSES = new Set<LogStatus>(["planned", "started", "success", "partial", "failed", "warning", "error", "unknown"]);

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
    const source = details as Record<string, unknown>;
    const fields: Record<string, number | boolean | string> = {};
    for (const key of ["receivedFrames", "receivedChunks", "expectedChunks", "processExitCode", "attemptNumber"]) {
      const n = source[key];
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647) fields[key] = n;
    }
    for (const key of ["contextDecodeSuccess", "semanticMatch", "pathSemanticMatch", "doneSeen", "payloadHashMatch", "retryable"]) {
      const flag = source[key];
      if (typeof flag === "boolean") fields[key] = flag;
    }
    if (action === "gologin:create-action") {
      for (const key of ["method", "stage", "phase", "errorCategory"]) {
        const label = source[key];
        if (typeof label === "string" && /^[a-z0-9:_-]{1,64}$/i.test(label)) fields[key] = label;
      }
    }
    if (Object.keys(fields).length) safe.details = fields;
    if (AUTO_LIFECYCLE_ACTIONS.has(action) && typeof source.stage === "string" && AUTO_LIFECYCLE_STAGES.has(source.stage)) {
      safe.details = { ...fields, stage: source.stage };
      if (action === "auto-create:run-stage" && typeof source.reasonCode === "string"
        && ["PROFILE_NOT_FOUND", "PROFILE_ROW_DISCONNECTED", "PROFILE_RUNTIME_UNKNOWN", "RUN_CONTROL_UNAVAILABLE",
          "PROFILE_START_NOT_NEEDED", "PROFILE_START_DISPATCH_UNAVAILABLE"].includes(source.reasonCode)) {
        Object.assign(safe.details!, { reasonCode: source.reasonCode });
      }
    }
  }
  return safe;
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

  async write(event: Omit<LogEvent, "command">): Promise<void> {
    const record = this.command === "auto-create"
      ? autoLogRecord(event, ++this.sequence)
      : this.maskKnownSecrets(redact(this.maskKnownSecrets({
          timestamp: new Date().toISOString(),
          command: this.command,
          ...event,
          jobId: event.jobId ?? this.context.jobId,
          sequence: ++this.sequence
        }))) as LogRecord;
    const write = this.writeTail.then(async () => {
      const root = resolve(this.logPath, "..");
      await mkdir(root, { recursive: true });
      if (!this.retentionChecked) {
        this.retentionChecked = true;
        await enforceRetention(root, {
          maxAgeMs: 14 * 24 * 60 * 60_000,
          maxBytes: 50 * 1024 * 1024,
          exclude: [this.logPath]
        });
      }
      await appendFile(this.logPath, `${JSON.stringify(record)}\n`, "utf8");
      await this.sink?.(record);
      const profile = record.profile ? ` [${record.profile}]` : "";
      const message = record.message ? ` - ${record.message}` : "";
      if (record.action !== "gologin:create-action" || record.level !== "debug") {
        console.log(`${record.status.toUpperCase()} ${record.action}${profile}${message}`);
      }
    });
    this.writeTail = write.catch(() => undefined);
    await write;
  }
}
