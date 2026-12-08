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
  "credential", "credentials", "password", "otp", "otpcode", "totp", "token",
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
    const record = this.maskKnownSecrets(redact({
      timestamp: new Date().toISOString(),
      command: this.command,
      ...event,
      jobId: event.jobId ?? this.context.jobId,
      sequence: ++this.sequence
    })) as LogRecord;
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
