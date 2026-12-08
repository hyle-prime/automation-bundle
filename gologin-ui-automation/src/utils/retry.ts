export async function retry<T>(
  operation: () => Promise<T>,
  options: {
    attempts?: number;
    delayMs?: number;
    maxDelayMs?: number;
    maxElapsedMs?: number;
    jitterRatio?: number;
    signal?: AbortSignal;
    shouldRetry?: (error: unknown) => boolean;
    retryAfterMs?: (error: unknown) => number | undefined;
    random?: () => number;
  } = {}
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 3));
  const startedAt = Date.now();
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    options.signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || options.shouldRetry?.(error) === false) throw error;
      const baseDelay = Math.max(0, options.delayMs ?? 300) * (2 ** (attempt - 1));
      const cappedDelay = Math.min(baseDelay, options.maxDelayMs ?? 30_000);
      const jitterRatio = Math.max(0, Math.min(1, options.jitterRatio ?? 0.2));
      const random = options.random ?? Math.random;
      const jitteredDelay = Math.max(0, Math.round(cappedDelay * (1 + (random() * 2 - 1) * jitterRatio)));
      const delayMs = Math.max(jitteredDelay, Math.max(0, options.retryAfterMs?.(error) ?? 0));
      if (options.maxElapsedMs !== undefined && Date.now() - startedAt + delayMs > options.maxElapsedMs) {
        throw error;
      }
      await abortableDelay(delayMs, options.signal);
    }
  }
  throw lastError;
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Operation aborted."));
      return;
    }
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timeout);
      cleanup();
      reject(signal?.reason ?? new Error("Operation aborted."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
