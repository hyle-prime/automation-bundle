export interface WorkerPoolItemResult<T> {
  index: number;
  status: "fulfilled" | "rejected" | "stopped";
  value?: T;
  reason?: unknown;
}

export async function runWorkerPool<TInput, TOutput>({
  items,
  maxParallel,
  worker,
  signal
}: {
  items: TInput[];
  maxParallel: number;
  worker: (item: TInput, index: number, signal?: AbortSignal) => Promise<TOutput>;
  signal?: AbortSignal;
}): Promise<Array<WorkerPoolItemResult<TOutput>>> {
  const limit = Math.max(1, Math.floor(maxParallel));
  const results: Array<WorkerPoolItemResult<TOutput>> = new Array(items.length);
  let nextIndex = 0;

  async function runNext(): Promise<void> {
    while (nextIndex < items.length) {
      if (signal?.aborted) return;
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = {
          index,
          status: "fulfilled",
          value: await worker(items[index]!, index, signal)
        };
      } catch (reason) {
        results[index] = { index, status: signal?.aborted ? "stopped" : "rejected", reason };
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => runNext())
  );
  if (signal?.aborted) {
    for (let index = 0; index < items.length; index += 1) {
      results[index] ??= { index, status: "stopped", reason: signal.reason };
    }
  }
  return results;
}
