import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import type {
  ChatGptRegistrationResult,
  OtpGmailLease,
  OtpGmailOtpReceipt,
  OtpGmailServiceListResult,
  OtpGmailServiceSummary,
  ResolvedChatGptRegistrationInput
} from "./chatgptRegistrationTypes.js";
import type { Logger } from "../utils/logger.js";

interface WorkerEvent {
  type: "event";
  timestamp?: string;
  runId?: string;
  profileName?: string;
  state?: string;
  category?: string;
  message?: string;
  details?: unknown;
}

interface WorkerResult {
  type: "result";
  result: ChatGptRegistrationResult;
}

interface WorkerServices {
  type: "services";
  services: OtpGmailServiceSummary[];
  count: number;
}

interface WorkerError {
  type: "error";
  category?: string;
  message?: string;
  retryable?: boolean;
  statusCode?: number;
  retryAfterMs?: number;
  deadlineReason?: "worker_window" | "first_code_deadline" | string;
  lastSuccessfulPollAt?: string;
  pollElapsedMs?: number;
  lease?: OtpGmailLease;
}

interface WorkerEmailOrder {
  type: "email-order";
  lease: OtpGmailLease;
}

interface WorkerEmailOtp {
  type: "email-otp";
  lease: OtpGmailLease;
  receipt: OtpGmailOtpReceipt;
}

interface WorkerEmailCancel {
  type: "email-cancel";
  lease: OtpGmailLease;
  cancelled: boolean;
}

type WorkerMessage =
  | WorkerEvent
  | WorkerResult
  | WorkerServices
  | WorkerError
  | WorkerEmailOrder
  | WorkerEmailOtp
  | WorkerEmailCancel;

export interface OtpGmailKeyStatus {
  key?: string;
  source: "env" | "env-local" | "none";
}

const SECRET_LINE = /^OTPGMAIL_API_KEY\s*=\s*(.*)$/;
const MAX_WORKER_LINE_LENGTH = 256 * 1024;
export const OTP_GMAIL_WORKER_WAIT_MAX_MS = 900_000;
const OTP_GMAIL_WORKER_WAIT_MIN_MS = 1_000;
const OTP_GMAIL_WORKER_TIMEOUT_SLOP_MS = 5_000;

type OtpGmailWaitResult = { lease: OtpGmailLease; receipt: OtpGmailOtpReceipt };
type OtpGmailWaitWindow = (options: {
  lease: OtpGmailLease;
  timeoutMs: number;
  notBefore?: string;
  signal?: AbortSignal;
}) => Promise<OtpGmailWaitResult>;

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;
}

function errorLease(error: unknown): OtpGmailLease | undefined {
  return error && typeof error === "object" && "lease" in error
    ? (error as { lease?: OtpGmailLease }).lease
    : undefined;
}

function errorDeadlineReason(error: unknown): string | undefined {
  return error && typeof error === "object" && "deadlineReason" in error
    ? String((error as { deadlineReason?: unknown }).deadlineReason ?? "") || undefined
    : undefined;
}

/**
 * Keeps the caller's full OTP deadline while respecting the Python worker's
 * per-invocation 1..900 second contract. A fast OTP_TIMEOUT is not retried:
 * it means the provider's own code deadline was reached, rather than that a
 * complete worker window elapsed.
 */
export async function waitForOtpGmailOtpAcrossWorkerWindows({
  lease,
  timeoutMs,
  notBefore,
  signal,
  waitWindow,
  now = Date.now
}: {
  lease: OtpGmailLease;
  timeoutMs: number;
  notBefore?: string;
  signal?: AbortSignal;
  waitWindow: OtpGmailWaitWindow;
  now?: () => number;
}): Promise<OtpGmailWaitResult> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < OTP_GMAIL_WORKER_WAIT_MIN_MS) {
    throw Object.assign(new Error("OTP wait timeout must be at least 1000ms."), {
      code: "INVALID_INPUT",
      retryable: false
    });
  }

  const deadline = now() + timeoutMs;
  let activeLease = lease;
  let lastTimeout: unknown;
  while (true) {
    signal?.throwIfAborted();
    const remainingMs = deadline - now();
    if (remainingMs < OTP_GMAIL_WORKER_WAIT_MIN_MS) {
      throw Object.assign(new Error("No new OTP arrived before the configured deadline."), {
        code: "OTP_TIMEOUT",
        retryable: false,
        deadlineReason: "job_deadline",
        lease: activeLease,
        previousDeadlineReason: errorDeadlineReason(lastTimeout)
      });
    }

    const windowMs = Math.min(remainingMs, OTP_GMAIL_WORKER_WAIT_MAX_MS);
    const windowStartedAt = now();
    try {
      const result = await waitWindow({
        lease: activeLease,
        timeoutMs: windowMs,
        notBefore,
        signal
      });
      activeLease = result.lease;
      return result;
    } catch (error) {
      activeLease = errorLease(error) ?? activeLease;
      if (errorCode(error) !== "OTP_TIMEOUT") throw error;
      lastTimeout = error;
      if (errorDeadlineReason(error) === "first_code_deadline") throw error;
      const elapsedMs = Math.max(0, now() - windowStartedAt);
      const timeoutSlopMs = Math.min(OTP_GMAIL_WORKER_TIMEOUT_SLOP_MS, windowMs / 10);
      const exhaustedWorkerWindow = elapsedMs >= windowMs - timeoutSlopMs;
      if (deadline - now() < OTP_GMAIL_WORKER_WAIT_MIN_MS) {
        throw Object.assign(new Error("No new OTP arrived before the configured deadline."), {
          code: "OTP_TIMEOUT",
          retryable: false,
          deadlineReason: "job_deadline",
          lease: activeLease,
          previousDeadlineReason: errorDeadlineReason(error)
        });
      }
      if (!exhaustedWorkerWindow) {
        throw error;
      }
    }
  }
}

async function readEnvLocalKey(projectRoot = process.cwd()): Promise<string | undefined> {
  try {
    const content = await readFile(resolve(projectRoot, ".env.local"), "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const match = line.match(SECRET_LINE);
      if (!match) continue;
      const value = match[1]!.trim().replace(/^['"]|['"]$/g, "");
      return value || undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function resolveOtpGmailKey(projectRoot = process.cwd()): Promise<OtpGmailKeyStatus> {
  const environment = process.env.OTPGMAIL_API_KEY?.trim();
  if (environment) return { key: environment, source: "env" };
  const local = await readEnvLocalKey(projectRoot);
  if (local) return { key: local, source: "env-local" };
  return { source: "none" };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveRegistrationPython(projectRoot = process.cwd()): Promise<string> {
  const configured = process.env.AUTOMATION_BUNDLE_REGISTRATION_PYTHON?.trim();
  if (configured && await fileExists(configured)) return configured;
  const candidates = process.platform === "win32"
    ? [
        resolve(projectRoot, "python", ".venv", "Scripts", "python.exe"),
        resolve(projectRoot, ".venv", "Scripts", "python.exe")
      ]
    : [
        resolve(projectRoot, "python", ".venv", "bin", "python"),
        resolve(projectRoot, ".venv", "bin", "python")
      ];
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  return process.platform === "win32" ? "python.exe" : "python3";
}

function isWorkerMessage(value: unknown): value is WorkerMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const type = (value as { type?: unknown }).type;
  return type === "event"
    || type === "result"
    || type === "services"
    || type === "error"
    || type === "email-order"
    || type === "email-otp"
    || type === "email-cancel";
}

async function runWorker({
  request,
  apiKey,
  logger,
  signal,
  projectRoot = process.cwd()
}: {
  request: Record<string, unknown>;
  apiKey: string;
  logger?: Logger;
  signal?: AbortSignal;
  projectRoot?: string;
}): Promise<{ messages: WorkerMessage[]; exitCode: number }> {
  signal?.throwIfAborted();
  const executable = await resolveRegistrationPython(projectRoot);
  const workerRoot = resolve(projectRoot, "python");
  const child = spawn(executable, ["-m", "chatgpt_registration"], {
    cwd: workerRoot,
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      OTPGMAIL_API_KEY: apiKey,
      PYTHONIOENCODING: "utf-8",
      PYTHONUNBUFFERED: "1"
    }
  });
  const messages: WorkerMessage[] = [];
  let stderrLength = 0;
  const onAbort = () => child.kill();
  signal?.addEventListener("abort", onAbort, { once: true });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrLength = Math.min(1_000_000, stderrLength + chunk.length);
  });

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    if (line.length > MAX_WORKER_LINE_LENGTH) {
      child.kill();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      child.kill();
      return;
    }
    if (!isWorkerMessage(parsed)) {
      child.kill();
      return;
    }
    messages.push(parsed);
    if (parsed.type === "event" && logger) {
      const workerDetails = parsed.details && typeof parsed.details === "object"
        ? parsed.details as Record<string, unknown>
        : undefined;
      const screenshotPath = typeof workerDetails?.screenshotPath === "string"
        ? workerDetails.screenshotPath
        : undefined;
      void logger.write({
        action: `registration:${parsed.category || "event"}`,
        profile: parsed.profileName,
        status: parsed.category === "registration_finished"
          ? parsed.details && typeof parsed.details === "object"
            && "status" in parsed.details && parsed.details.status === "success"
            ? "success"
            : "warning"
          : "started",
        message: parsed.message,
        screenshotPath,
        details: {
          registrationState: parsed.state,
          registrationRunId: parsed.runId,
          eventTimestamp: parsed.timestamp,
          workerDetails
        }
      }).catch(() => undefined);
    }
  });

  child.stdin.end(JSON.stringify(request));
  const exitCode = await new Promise<number>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolveExit(code ?? 1));
  }).finally(() => {
    signal?.removeEventListener("abort", onAbort);
    lines.close();
  });
  if (signal?.aborted) throw signal.reason ?? new Error("Registration worker was stopped.");
  if (stderrLength && logger) {
    await logger.write({
      action: "registration:python-stderr",
      status: exitCode === 0 ? "warning" : "failed",
      message: "Python registration worker wrote diagnostic stderr output.",
      details: { exitCode, stderrLength }
    });
  }
  return { messages, exitCode };
}

function workerError(messages: WorkerMessage[], fallback: string): Error {
  const error = [...messages].reverse().find((message): message is WorkerError => message.type === "error");
  const category = error?.category || "REGISTRATION_WORKER_FAILED";
  const message = error?.message || fallback;
  return Object.assign(new Error(message), {
    code: category,
    retryable: Boolean(error?.retryable),
    statusCode: error?.statusCode,
    retryAfterMs: error?.retryAfterMs,
    deadlineReason: error?.deadlineReason,
    lastSuccessfulPollAt: error?.lastSuccessfulPollAt,
    pollElapsedMs: error?.pollElapsedMs,
    lease: error?.lease
  });
}

export async function listOtpGmailServices({
  signal,
  projectRoot = process.cwd()
}: {
  signal?: AbortSignal;
  projectRoot?: string;
} = {}): Promise<OtpGmailServiceListResult> {
  const keyStatus = await resolveOtpGmailKey(projectRoot);
  if (!keyStatus.key) return { configured: false, source: "none", services: [] };
  const worker = await runWorker({
    request: { mode: "services" },
    apiKey: keyStatus.key,
    signal,
    projectRoot
  });
  const result = worker.messages.find((message): message is WorkerServices => message.type === "services");
  if (!result || worker.exitCode !== 0) {
    throw workerError(worker.messages, `Service discovery worker exited with code ${worker.exitCode}.`);
  }
  return {
    configured: true,
    source: keyStatus.source,
    services: result.services
  };
}

async function requireOtpGmailKey(projectRoot: string): Promise<string> {
  const keyStatus = await resolveOtpGmailKey(projectRoot);
  if (!keyStatus.key) {
    throw Object.assign(new Error("OTPGMAIL_API_KEY is not configured."), {
      code: "PROVIDER_NOT_CONFIGURED",
      retryable: false
    });
  }
  return keyStatus.key;
}

export async function createOtpGmailOrder({
  runId,
  serviceCode,
  idempotencyKey = randomUUID(),
  signal,
  projectRoot = process.cwd()
}: {
  runId: string;
  serviceCode: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
  projectRoot?: string;
}): Promise<OtpGmailLease> {
  const apiKey = await requireOtpGmailKey(projectRoot);
  const worker = await runWorker({
    request: {
      mode: "email-create",
      runId,
      serviceCode,
      idempotencyKey
    },
    apiKey,
    signal,
    projectRoot
  });
  const result = worker.messages.find(
    (message): message is WorkerEmailOrder => message.type === "email-order"
  );
  if (!result || worker.exitCode !== 0) {
    throw workerError(worker.messages, `Email order worker exited with code ${worker.exitCode}.`);
  }
  return result.lease;
}

export async function waitForOtpGmailOtp({
  lease,
  timeoutMs,
  notBefore,
  profileName,
  logger,
  signal,
  projectRoot = process.cwd()
}: {
  lease: OtpGmailLease;
  timeoutMs: number;
  notBefore?: string;
  profileName?: string;
  logger?: Logger;
  signal?: AbortSignal;
  projectRoot?: string;
}): Promise<{ lease: OtpGmailLease; receipt: OtpGmailOtpReceipt }> {
  const apiKey = await requireOtpGmailKey(projectRoot);
  return waitForOtpGmailOtpAcrossWorkerWindows({
    lease,
    timeoutMs,
    notBefore,
    signal,
    waitWindow: async (window) => {
      const worker = await runWorker({
        request: {
          mode: "email-wait",
          lease: window.lease,
          timeoutSeconds: window.timeoutMs / 1000,
          notBefore: window.notBefore,
          profileName
        },
        apiKey,
        logger,
        signal: window.signal,
        projectRoot
      });
      const result = worker.messages.find(
        (message): message is WorkerEmailOtp => message.type === "email-otp"
      );
      if (!result || worker.exitCode !== 0) {
        throw workerError(worker.messages, `Email OTP worker exited with code ${worker.exitCode}.`);
      }
      return { lease: result.lease, receipt: result.receipt };
    }
  });
}

export async function cancelOtpGmailOrderIfUnused({
  lease,
  signal,
  projectRoot = process.cwd()
}: {
  lease: OtpGmailLease;
  signal?: AbortSignal;
  projectRoot?: string;
}): Promise<{ lease: OtpGmailLease; cancelled: boolean }> {
  const apiKey = await requireOtpGmailKey(projectRoot);
  const worker = await runWorker({
    request: { mode: "email-cancel", lease },
    apiKey,
    signal,
    projectRoot
  });
  const result = worker.messages.find(
    (message): message is WorkerEmailCancel => message.type === "email-cancel"
  );
  if (!result || worker.exitCode !== 0) {
    throw workerError(worker.messages, `Email cancel worker exited with code ${worker.exitCode}.`);
  }
  return { lease: result.lease, cancelled: result.cancelled };
}

export async function runRegistrationWorker({
  runId,
  cdpEndpoint,
  input,
  screenshotFolder,
  resultPath,
  logger,
  signal,
  projectRoot = process.cwd()
}: {
  runId: string;
  cdpEndpoint: string;
  input: ResolvedChatGptRegistrationInput;
  screenshotFolder: string;
  resultPath: string;
  logger: Logger;
  signal?: AbortSignal;
  projectRoot?: string;
}): Promise<ChatGptRegistrationResult> {
  const keyStatus = await resolveOtpGmailKey(projectRoot);
  if (!keyStatus.key) {
    throw Object.assign(new Error("OTPGMAIL_API_KEY is not configured."), {
      code: "PROVIDER_NOT_CONFIGURED",
      retryable: false
    });
  }
  const worker = await runWorker({
    request: {
      mode: "register",
      runId,
      cdpEndpoint,
      profileName: input.profileName,
      serviceCode: input.serviceCode,
      password: input.password,
      fullName: input.fullName,
      birthdate: input.birthdate,
      headless: input.headless,
      domTimeoutMs: input.domTimeoutMs,
      otpTimeoutMs: input.otpTimeoutMs,
      authTimeoutMs: input.authTimeoutMs,
      maxRetries: input.maxRetries,
      screenshotFolder,
      resultPath
    },
    apiKey: keyStatus.key,
    logger,
    signal,
    projectRoot
  });
  const result = worker.messages.find((message): message is WorkerResult => message.type === "result");
  if (!result) {
    throw workerError(worker.messages, `Registration worker exited with code ${worker.exitCode}.`);
  }
  if (worker.exitCode !== 0 && result.result.status === "success") {
    throw new Error("Registration worker exit code contradicted its success result.");
  }
  return result.result;
}
