import type { AutoCreateSnapshot } from "../../core/autoCreateTypes.js";

type StatusSource = {
  getAutoCreateStatus(): Promise<AutoCreateSnapshot>;
  onAutoCreateSnapshot(listener: (snapshot: AutoCreateSnapshot) => void): () => void;
};

// This only coalesces the display poll. Commands and preflight always read independently.
export function pollAutoCreateStatus(
  source: StatusSource,
  accept: (snapshot: AutoCreateSnapshot) => void,
  unavailable: (value: boolean) => void,
  clock: Pick<Window, "setInterval" | "clearInterval">
): () => void {
  let disposed = false;
  let received = false;
  let outstanding = 0;
  let pending: { ticks: number } | undefined;

  function publish(value: AutoCreateSnapshot) {
    if (disposed || !Number.isSafeInteger(value?.revision) || (value.revision ?? 0) <= 0) return;
    received = true;
    unavailable(false);
    accept(value); // latestSnapshot arbitrates ordering across pushes, actions and late polls.
  }

  async function poll() {
    if (disposed) return;
    // IPC invoke cannot be cancelled. After three missed ticks allow a fresh read,
    // while preserving valid responses even when every read takes longer than that.
    if (pending && ++pending.ticks < 3) return;
    if (pending && !received) unavailable(true);
    if (outstanding >= 2) return;
    outstanding++;
    const request = { ticks: 0 };
    pending = request;
    let value: AutoCreateSnapshot;
    try {
      value = await source.getAutoCreateStatus();
    } catch {
      if (!disposed && pending === request && !received) unavailable(true);
      return;
    } finally {
      outstanding--;
      if (pending === request) pending = undefined;
    }
    publish(value);
  }

  const unsubscribe = source.onAutoCreateSnapshot(publish);
  void poll();
  const timer = clock.setInterval(() => { void poll(); }, 2000);
  return () => {
    disposed = true;
    clock.clearInterval(timer);
    unsubscribe();
  };
}
