import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, open, readFile, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { abortableDelay } from "../utils/retry.js";

interface LegacyLockOwner {
  version: 1;
  ownerToken: string;
  pid: number;
  operationId: string;
  createdAt: string;
}

interface LockOwnerV2 {
  version: 2;
  ownerToken: string;
  pid: number;
  operationId: string;
  createdAt: string;
  processStartedAt: string;
}

type LockOwner = LegacyLockOwner | LockOwnerV2;

const execFileAsync = promisify(execFile);
const PROCESS_START_TOLERANCE_MS = 2_000;
const CURRENT_PROCESS_STARTED_AT_MS = Date.now() - Math.round(process.uptime() * 1_000);

export interface HeldFileLock {
  handle: FileHandle;
  owner: LockOwner;
}

export class AutomationWorkspaceBusyError extends Error {
  readonly code = "workspace_busy";
  constructor(message: string) { super(message); this.name = "AutomationWorkspaceBusyError"; }
}

export function defaultAutomationLockPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_RUNTIME_DIR || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "automation.lock");
}

export function defaultProxyExtractionLockPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_RUNTIME_DIR || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "proxy-extraction.lock");
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readProcessStartedAtMs(pid: number): Promise<number | null | undefined> {
  if (!processIsAlive(pid)) return null;
  if (pid === process.pid) return CURRENT_PROCESS_STARTED_AT_MS;
  if (process.platform !== "win32") return undefined;
  try {
    const command = `$process = Get-Process -Id ${pid} -ErrorAction Stop; ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds()`;
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { encoding: "utf8", timeout: 3_000, windowsHide: true }
    );
    const startedAtMs = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(startedAtMs) ? startedAtMs : undefined;
  } catch {
    return processIsAlive(pid) ? undefined : null;
  }
}

export function lockOwnerMatchesObservedProcess(owner: LockOwner, observedStartedAtMs: number): boolean {
  const referenceMs = Date.parse(owner.version === 2 ? owner.processStartedAt : owner.createdAt);
  if (!Number.isFinite(referenceMs) || !Number.isFinite(observedStartedAtMs)) return true;
  if (owner.version === 2) {
    return Math.abs(observedStartedAtMs - referenceMs) <= PROCESS_START_TOLERANCE_MS;
  }
  return observedStartedAtMs <= referenceMs + PROCESS_START_TOLERANCE_MS;
}

async function lockOwnerProcessIsAlive(owner: LockOwner): Promise<boolean> {
  if (!processIsAlive(owner.pid)) return false;
  const observedStartedAtMs = await readProcessStartedAtMs(owner.pid);
  if (observedStartedAtMs === null) return false;
  if (observedStartedAtMs === undefined) return true;
  return lockOwnerMatchesObservedProcess(owner, observedStartedAtMs);
}

async function readOwner(path: string): Promise<LockOwner | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    if (
      typeof value.ownerToken === "string"
      && typeof value.operationId === "string"
      && typeof value.createdAt === "string"
      && typeof value.pid === "number"
    ) {
      const base = {
        ownerToken: value.ownerToken,
        pid: value.pid,
        operationId: value.operationId,
        createdAt: value.createdAt
      };
      if (value.version === 1) return { version: 1, ...base };
      if (value.version === 2 && typeof value.processStartedAt === "string") {
        return { version: 2, ...base, processStartedAt: value.processStartedAt };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function removeStaleLock(path: string): Promise<boolean> {
  const owner = await readOwner(path);
  if (owner && await lockOwnerProcessIsAlive(owner)) return false;
  if (!owner) {
    try {
      const info = await stat(path);
      if (Date.now() - info.mtimeMs < 5000) return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  const confirmed = await readOwner(path);
  if (owner?.ownerToken && confirmed?.ownerToken !== owner.ownerToken) return false;
  try {
    await unlink(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

async function acquireFileLock(
  path: string,
  operationId: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<HeldFileLock> {
  await mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    signal?.throwIfAborted();
    const owner: LockOwnerV2 = {
      version: 2,
      ownerToken: randomUUID(),
      pid: process.pid,
      operationId,
      createdAt: new Date().toISOString(),
      processStartedAt: new Date(CURRENT_PROCESS_STARTED_AT_MS).toISOString()
    };
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(JSON.stringify(owner), "utf8");
      await handle.sync();
      return { handle, owner };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await removeStaleLock(path)) continue;
      if (Date.now() >= deadline) {
        const current = await readOwner(path);
        throw new AutomationWorkspaceBusyError(
          `Automation workspace is locked by ${current?.operationId ?? "another process"} (PID ${current?.pid ?? "unknown"}).`
        );
      }
      await abortableDelay(100, signal);
    }
  }
}

async function releaseFileLock(path: string, held: HeldFileLock): Promise<void> {
  await held.handle.close();
  const current = await readOwner(path);
  if (current?.ownerToken !== held.owner.ownerToken) return;
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export class AutomationCoordinator {
  private tail: Promise<void> = Promise.resolve();
  private blocked = false;

  constructor(private readonly lockPath = defaultAutomationLockPath(),
    private readonly releaseLock = releaseFileLock) {}

  async runExclusive<T>(
    operationId: string,
    task: (signal: AbortSignal) => Promise<T>,
    options: { timeoutMs?: number; taskTimeoutMs?: number | null; signal?: AbortSignal } = {}
  ): Promise<T> {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const operationBudget = Math.max(0, options.timeoutMs ?? 30_000);
    const deadline = Date.now() + operationBudget;
    let timer: NodeJS.Timeout | undefined = operationBudget > 0 ? setTimeout(() => controller.abort(
      new AutomationWorkspaceBusyError(
        "Automation workspace is locked or its operation deadline exceeded; mutation outcome may require reconciliation."
      )), operationBudget) : undefined;
    const previous = this.tail.catch(() => undefined);
    let releaseLocal!: () => void;
    const localGate = new Promise<void>((resolve) => { releaseLocal = resolve; });
    this.tail = previous.then(() => localGate);
    try {
      if (this.blocked) throw new AutomationWorkspaceBusyError("Automation coordinator requires lock reconciliation.");
      await waitForTurn(previous, signal);
    } catch (error) {
      if (timer) clearTimeout(timer);
      releaseLocal();
      throw error;
    }
    let held: HeldFileLock | undefined;
    let running: Promise<T> | undefined;
    try {
      if (this.blocked) throw new AutomationWorkspaceBusyError("Automation coordinator requires lock reconciliation.");
      held = await acquireFileLock(
        this.lockPath,
        operationId,
        Math.max(0, deadline - Date.now()),
        signal
      );
      signal.throwIfAborted();
      if (timer) clearTimeout(timer);
      if (options.taskTimeoutMs !== null && options.taskTimeoutMs !== undefined) {
        const taskBudget = Math.max(0, options.taskTimeoutMs);
        timer = setTimeout(() => controller.abort(new AutomationWorkspaceBusyError(
          "Automation workspace is locked or its task deadline exceeded; mutation outcome may require reconciliation."
        )), taskBudget);
      }
      running = Promise.resolve().then(() => { signal.throwIfAborted(); return task(signal); });
      return await waitForResult(running, signal);
    } finally {
      if (timer) clearTimeout(timer);
      // Abort does not prove an adapter stopped. Keep the physical lock until
      // the task settles, and refuse further mutations in this instance.
      if (running && signal.aborted) {
        this.blocked = true;
        const retained = held;
        void running.catch(() => undefined).then(async () => {
          if (retained) await this.releaseLock(this.lockPath, retained);
          // The ambiguous task has now settled and its exact physical lock was
          // released. New mutations may proceed; callers still reconcile the
          // timed-out operation before repeating that operation itself.
          this.blocked = false;
        }).catch(() => { this.blocked = true; });
        releaseLocal();
      } else {
        try {
          if (held) await this.releaseLock(this.lockPath, held);
        } catch (error) {
          this.blocked = true;
          throw error;
        } finally {
          releaseLocal();
        }
      }
    }
  }
}

function waitForResult<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const abort = () => reject(signal.reason ?? new Error("Operation aborted."));
    signal.addEventListener("abort", abort, { once: true });
    result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function waitForTurn(turn: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return turn;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Operation aborted."));
      return;
    }
    const onAbort = () => reject(signal.reason ?? new Error("Operation aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    turn.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export const automationCoordinator = new AutomationCoordinator();
export const proxyExtractionCoordinator = new AutomationCoordinator(defaultProxyExtractionLockPath());
