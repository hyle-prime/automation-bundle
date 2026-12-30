export class SchedulerCancelledError extends Error {
  readonly code = "CANCELLED";
  constructor(readonly dispatched: boolean) {
    super(dispatched ? "Operation cancelled after dispatch; effects may have occurred." : "Operation cancelled before dispatch.");
  }
}

interface Work {
  key: string;
  controller: AbortController;
  start: () => Promise<void>;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

/** Global capacity with FIFO serialization per profile. Running cancellation is cooperative:
 * capacity and ownership stay reserved until the task actually settles. */
export class Scheduler {
  private readonly queue: Work[] = [];
  private readonly active = new Map<string, Work>();
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  constructor(private readonly options: { maxConcurrent: number; maxQueued: number }) {
    if (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1
      || !Number.isInteger(options.maxQueued) || options.maxQueued < 0) {
      throw new Error("Scheduler limits must be integers with positive concurrency and nonnegative queue capacity.");
    }
  }

  run<T>(key: string, task: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Scheduler is closed."));
    if (signal?.aborted) return Promise.reject(new SchedulerCancelledError(false));
    const canStart = this.active.size < this.options.maxConcurrent && !this.active.has(key)
      && !this.queue.some((work) => work.key === key);
    if (!canStart && this.queue.length >= this.options.maxQueued) {
      return Promise.reject(new Error("Scheduler queue is full."));
    }
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const onAbort = () => {
        controller.abort(new SchedulerCancelledError(this.active.get(key) === work));
        const index = this.queue.indexOf(work);
        if (index >= 0) {
          this.queue.splice(index, 1);
          work.cleanup();
          reject(new SchedulerCancelledError(false));
          this.pump();
        }
      };
      const work: Work = {
        key, controller, reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
        start: async () => {
          try {
            const value = await task(controller.signal);
            if (controller.signal.aborted) reject(new SchedulerCancelledError(true));
            else resolve(value);
          } catch (error) {
            reject(controller.signal.aborted ? new SchedulerCancelledError(true) : error);
          } finally {
            work.cleanup();
            this.active.delete(key);
            this.pump();
          }
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(work);
      this.pump();
    });
  }

  stats(): { running: number; queued: number; closed: boolean } {
    return { running: this.active.size, queued: this.queue.length, closed: this.closed };
  }

  drain(): Promise<void> {
    if (!this.active.size && !this.queue.length) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const work of this.queue.splice(0)) {
      work.cleanup();
      work.reject(new SchedulerCancelledError(false));
    }
    for (const work of this.active.values()) work.controller.abort(new SchedulerCancelledError(true));
    this.pump();
    await this.drain();
  }

  private pump(): void {
    if (!this.closed) {
      while (this.active.size < this.options.maxConcurrent) {
        const index = this.queue.findIndex((work) => !this.active.has(work.key));
        if (index < 0) break;
        const work = this.queue.splice(index, 1)[0];
        this.active.set(work.key, work);
        void work.start();
      }
    }
    if (!this.active.size && !this.queue.length) for (const resolve of this.waiters.splice(0)) resolve();
  }
}
