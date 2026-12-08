import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { abortableDelay } from "../utils/retry.js";

interface LockOwner {
  version: 1;
  ownerToken: string;
  pid: number;
  operationId: string;
  createdAt: string;
}

interface HeldFileLock {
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

async function readOwner(path: string): Promise<LockOwner | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<LockOwner>;
    if (
      value.version === 1
      && typeof value.ownerToken === "string"
      && typeof value.operationId === "string"
      && typeof value.createdAt === "string"
      && typeof value.pid === "number"
    ) return value as LockOwner;
    return null;
  } catch {
    return null;
  }
}

async function removeStaleLock(path: string): Promise<boolean> {
  const owner = await readOwner(path);
  if (owner && processIsAlive(owner.pid)) return false;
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
    const owner: LockOwner = {
      version: 1,
      ownerToken: randomUUID(),
      pid: process.pid,
      operationId,
      createdAt: new Date().toISOString()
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

  constructor(private readonly lockPath = defaultAutomationLockPath()) {}

  async runExclusive<T>(
    operationId: string,
    task: () => Promise<T>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<T> {
    const previous = this.tail.catch(() => undefined);
    let releaseLocal!: () => void;
    const localGate = new Promise<void>((resolve) => { releaseLocal = resolve; });
    this.tail = previous.then(() => localGate);
    try {
      await waitForTurn(previous, options.signal);
    } catch (error) {
      releaseLocal();
      throw error;
    }
    let held: HeldFileLock | undefined;
    try {
      held = await acquireFileLock(
        this.lockPath,
        operationId,
        Math.max(0, options.timeoutMs ?? 30_000),
        options.signal
      );
      options.signal?.throwIfAborted();
      return await task();
    } finally {
      if (held) await releaseFileLock(this.lockPath, held);
      releaseLocal();
    }
  }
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
