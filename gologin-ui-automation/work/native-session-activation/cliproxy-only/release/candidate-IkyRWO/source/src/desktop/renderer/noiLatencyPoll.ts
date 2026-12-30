/** Electron invokes cannot be cancelled. Keep at most one stalled read and
 * one replacement. Actions fence every earlier observation immediately. */
export function createNoiLatencyPoll<T>(
  read: () => Promise<T>,
  publish: (value: T) => void,
  working: (busy: boolean) => void,
  actionError: (failed: boolean) => void,
  unavailable: (failed: boolean) => void,
) {
  let disposed = false;
  let changing = false;
  let version = 0;
  let outstanding = 0;
  let currentRead = 0;
  let missedTicks = 0;

  async function refresh() {
    if (disposed || changing) return;
    if (currentRead) {
      if (++missedTicks < 3) return;
      unavailable(true);
    }
    if (outstanding >= 2) return;
    const ticket = ++version;
    currentRead = ticket;
    missedTicks = 0;
    outstanding++;
    try {
      const value = await read();
      if (!disposed && ticket === version) {
        publish(value);
        unavailable(false);
      }
    } catch {
      if (!disposed && ticket === version) unavailable(true);
    } finally {
      outstanding--;
      if (currentRead === ticket) currentRead = 0;
    }
  }

  async function change(action: () => Promise<T>) {
    if (disposed || changing) return;
    changing = true;
    version++;
    currentRead = 0;
    working(true);
    actionError(false);
    try {
      const value = await action();
      if (!disposed) {
        publish(value);
        unavailable(false);
      }
    } catch {
      if (!disposed) actionError(true);
    } finally {
      changing = false;
      if (!disposed) working(false);
    }
  }

  return { refresh, change, dispose() { disposed = true; } };
}
