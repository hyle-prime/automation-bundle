import { startTiming, type TimingOptions } from "./autoCreateTiming.js";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { link, mkdir, open, readFile, rmdir, unlink, type FileHandle } from "node:fs/promises";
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

// null is definitive absence. Unknown probes must never authorize reclamation.
async function readProcessStartedAtMs(pid: number): Promise<number | null | undefined> {
  if (pid === process.pid) return CURRENT_PROCESS_STARTED_AT_MS;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ESRCH" ? null : undefined;
  }
  if (process.platform !== "win32") return undefined;
  try {
    const command = `$process = Get-Process -Id ${pid} -ErrorAction Stop; ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds()`;
    const { stdout, stderr } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { encoding: "utf8", timeout: 3_000, windowsHide: true }
    );
    if (stderr.trim() || !/^[1-9][0-9]{0,15}$/.test(stdout.trim())) return undefined;
    const startedAtMs = Number(stdout.trim());
    return Number.isSafeInteger(startedAtMs) && startedAtMs <= Date.now() ? startedAtMs : undefined;
  } catch {
    return undefined;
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
  const observedStartedAtMs = await readProcessStartedAtMs(owner.pid);
  if (observedStartedAtMs === null) return false;
  if (observedStartedAtMs === undefined) return true;
  // A clock discrepancy (including a start earlier than recorded) is
  // ambiguous. Only a process born after lock creation proves PID reuse.
  return lockOwnerMatchesObservedProcess(owner, observedStartedAtMs)
    || observedStartedAtMs <= Date.parse(owner.createdAt) + PROCESS_START_TOLERANCE_MS;
}

function isLockTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value;
}

async function readOwner(path: string, strict = false): Promise<LockOwner | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    if (
      typeof value.ownerToken === "string" && value.ownerToken.trim()
      && typeof value.operationId === "string" && value.operationId.trim()
      && isLockTime(value.createdAt)
      && typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0 && value.pid <= 0x7fffffff
    ) {
      const base = {
        ownerToken: value.ownerToken,
        pid: value.pid,
        operationId: value.operationId,
        createdAt: value.createdAt
      };
      if (value.version === 1) return { version: 1, ...base };
      if (value.version === 2 && isLockTime(value.processStartedAt)
        && Date.parse(value.processStartedAt) <= Date.parse(value.createdAt)) {
        return { version: 2, ...base, processStartedAt: value.processStartedAt };
      }
    }
    if (strict) throw new Error("Invalid lock owner during release.");
    return null;
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

async function removeStaleLock(path: string): Promise<boolean> {
  const owner = await readOwner(path);
  if (!owner || await lockOwnerProcessIsAlive(owner)) return false;
  // Serialize competing stale removers across processes. A crash leaving
  // this guard behind requires manual reconciliation, never an age override.
  const guard = path + ".reclaim";
  try {
    await mkdir(guard);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    const confirmed = await readOwner(path);
    if (JSON.stringify(confirmed) !== JSON.stringify(owner)) return false;
    await unlink(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  } finally {
    await rmdir(guard);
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
    const candidate = `${path}.${process.pid}.${owner.ownerToken}.pending`;
    let handle: FileHandle | undefined;
    try {
      // Publish a complete, flushed owner with an exclusive hard link. A crash
      // during initialization leaves only a candidate, never an empty lock.
      // link() fails with EEXIST and cannot overwrite an existing owner.
      handle = await open(candidate, "wx", 0o600);
      await handle.writeFile(JSON.stringify(owner), "utf8");
      await handle.sync();
      await link(candidate, path);
      await unlink(candidate).catch(() => undefined);
      return { handle, owner };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(candidate).catch(() => undefined);
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await removeStaleLock(path)) continue;
      if (Date.now() >= deadline) {
        throw new AutomationWorkspaceBusyError(
          "Automation workspace is locked. Owner reconciliation may be required."
        );
      }
      await abortableDelay(100, signal);
    }
  }
}

async function releaseFileLock(path: string, held: HeldFileLock): Promise<void> {
  await held.handle.close();
  await releaseOwnedPath(path, held.owner);
}

async function releaseOwnedPath(path: string, owner: LockOwner): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      const current = await readOwner(path, true);
      if (JSON.stringify(current) !== JSON.stringify(owner)) return;
      await unlink(path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      // Recheck ownership before retrying an uncertain unlink.
      if (code !== "EIO" || attempt > 0) throw error;
    }
  }
}

export class AutomationCoordinator {
  private localHeld = false;
  private cleanupStreak = 0;
  private readonly waiting: Array<{ cleanup: boolean; grant: () => void }> = [];

  private dispatchNext(): void {
    if (this.localHeld) return;
    if (!this.waiting.length) { this.cleanupStreak = 0; return; }
    const cleanup = this.waiting.findIndex(entry => entry.cleanup);
    const normal = this.waiting.findIndex(entry => !entry.cleanup);
    const index = cleanup >= 0 && (normal < 0 || this.cleanupStreak < 3) ? cleanup : normal;
    const entry = this.waiting.splice(index, 1)[0]!;
    this.cleanupStreak = entry.cleanup ? Math.min(3, this.cleanupStreak + 1) : 0;
    this.localHeld = true;
    entry.grant();
  }

  private enqueue(cleanup: boolean): { turn: Promise<void>; release: () => void } {
    let granted = false, released = false;
    let resolve!: () => void;
    const turn = new Promise<void>(done => { resolve = done; });
    const entry = { cleanup, grant: () => { granted = true; resolve(); } };
    this.waiting.push(entry);
    this.dispatchNext();
    return { turn, release: () => {
      if (released) return;
      released = true;
      if (granted) this.localHeld = false;
      else {
        const index = this.waiting.indexOf(entry);
        if (index >= 0) this.waiting.splice(index, 1);
        // Settle cancelled waiters to detach their continuation from waitForTurn.
        resolve();
      }
      this.dispatchNext();
    } };
  }
  private blocked = false;
  private pendingRelease?: LockOwner;

  private async releaseHeld(held: HeldFileLock): Promise<void> {
    try {
      await this.releaseLock(this.lockPath, held);
    } catch (error) {
      if (this.releaseLock === releaseFileLock && (error as NodeJS.ErrnoException).code === "EIO") {
        this.pendingRelease = held.owner;
      }
      throw error;
    }
  }

  constructor(private readonly lockPath = defaultAutomationLockPath(),
    private readonly releaseLock = releaseFileLock) {}

  async runExclusive<T>(
    operationId: string,
    task: (signal: AbortSignal) => Promise<T>,
    options: TimingOptions & { timeoutMs?: number; taskTimeoutMs?: number | null; queueDuringDrain?: boolean; signal?: AbortSignal; priority?: "normal" | "cleanup" } = {}
  ): Promise<T> {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const timing = startTiming("coordinator", options);
    const interruption = () => controller.signal.aborted && signal.reason === controller.signal.reason
      ? "deadline_exceeded" : signal.aborted ? "cancellation_requested" : "interrupted";
    const operationBudget = Math.max(0, options.timeoutMs ?? 30_000);
    const deadline = Date.now() + operationBudget;
    let timer: NodeJS.Timeout | undefined = operationBudget > 0 ? setTimeout(() => controller.abort(
      new AutomationWorkspaceBusyError(
        "Automation workspace is locked or its operation deadline exceeded; mutation outcome may require reconciliation."
      )), operationBudget) : undefined;
    const { turn, release: releaseLocal } = this.enqueue(options.priority === "cleanup");
    try {
      if (this.blocked && !this.pendingRelease) throw new AutomationWorkspaceBusyError("Automation coordinator requires lock reconciliation.");
      await waitForTurn(turn, signal);
    } catch (error) {
      if (timer) clearTimeout(timer);
      releaseLocal();
      timing?.finish(interruption());
      throw error;
    }
    timing?.enter("lock");
    let held: HeldFileLock | undefined;
    let running: Promise<T> | undefined;
    try {
      // Only the local gate holder can reconcile a settled operation.
      if (this.pendingRelease) {
        await releaseOwnedPath(this.lockPath, this.pendingRelease);
        this.pendingRelease = undefined;
        this.blocked = false;
      }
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
      timing?.enter("execution");
      running = Promise.resolve().then(() => { signal.throwIfAborted(); return task(signal); });
      const result = await waitForResult(running, signal);
      timing?.finish("settled");
      return result;
    } catch (error) {
      timing?.finish(interruption());
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      // Abort does not prove an adapter stopped. Keep the physical lock until
      // the task settles, and refuse further mutations in this instance.
      if (running && signal.aborted) {
        // Keep serialized batch waiters behind the local gate until lock release.
        if (!options.queueDuringDrain) this.blocked = true;
        const retained = held;
        void running.catch(() => undefined).then(async () => {
          if (retained) await this.releaseHeld(retained);
          // The ambiguous task has now settled and its exact physical lock was
          // released. New mutations may proceed; callers still reconcile the
          // timed-out operation before repeating that operation itself.
          this.blocked = false;
        }).catch(() => { this.blocked = true; }).finally(() => {
          if (options.queueDuringDrain) releaseLocal();
        });
        if (!options.queueDuringDrain) releaseLocal();
      } else {
        try {
          if (held) await this.releaseHeld(held);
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
