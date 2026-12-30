import {setTimeout as delay} from "node:timers/promises";
import type {AutoCreatePersistedSlot} from "../core/autoCreateTypes.js";

export class NoiClosedProfileReleasePendingError extends Error {
  readonly code = "AC_NATIVE_RELEASE_PENDING";
  readonly retryable = true;
  constructor() { super("Closed profile native session release is pending. [AC_NATIVE_RELEASE_PENDING]"); }
}

/** Poll the existing trusted drain protocol. A sweep request or a missing ACK
 * is never proof of release. Supports companions with only periodic sweeps. */
export async function awaitClosedProfileNativeRelease(slot: AutoCreatePersistedSlot, signal: AbortSignal,
  check: (slot: AutoCreatePersistedSlot, signal: AbortSignal) => Promise<boolean>, options: {
    budgetMs?: number; intervalMs?: number; now?: () => number;
    wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  } = {}): Promise<void> {
  signal.throwIfAborted();
  if (slot.networkMode !== "noi") return;
  const captured = structuredClone(slot);
  const budget = options.budgetMs ?? 8_000;
  const interval = options.intervalMs ?? 250;
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(interval) || interval <= 0)
    throw new Error("Invalid native release polling limits.");
  const now = options.now ?? (() => performance.now());
  const wait = options.wait ?? (async (milliseconds, cancel) => { await delay(milliseconds, undefined, {signal:cancel}); });
  const deadline = now() + budget;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), budget);
  const cancel = AbortSignal.any([signal, timeout.signal]);
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.aborted ? signal.reason : new NoiClosedProfileReleasePendingError());
    cancel.addEventListener("abort", onAbort, {once:true});
    if (cancel.aborted) onAbort();
  });
  try {
    while (now() < deadline && !cancel.aborted) {
      let released = false;
      try { released = await Promise.race([check(structuredClone(captured), cancel), cancelled]); }
      catch { signal.throwIfAborted(); }
      signal.throwIfAborted();
      if (released === true && !cancel.aborted && now() < deadline) return;
      const remaining = deadline - now();
      if (remaining <= 0 || cancel.aborted) break;
      await Promise.race([wait(Math.min(interval, remaining), cancel), cancelled]);
    }
    throw new NoiClosedProfileReleasePendingError();
  } finally {
    clearTimeout(timer);
    cancel.removeEventListener("abort", onAbort);
    timeout.abort();
  }
}
