export type AutomaticArrangeExecution<T> =
  | { executed: true; value: T }
  | { executed: false };

export class AutoWindowArrangeControl {
  private enabled = true;
  private activeCount = 0;
  private readonly idleWaiters = new Set<() => void>();

  isEnabled(): boolean {
    return this.enabled;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (!enabled) await this.waitForIdle();
  }

  async run<T>(task: () => Promise<T>): Promise<AutomaticArrangeExecution<T>> {
    if (!this.enabled) return { executed: false };
    this.activeCount += 1;
    try {
      return { executed: true, value: await task() };
    } finally {
      this.activeCount -= 1;
      if (this.activeCount === 0) {
        for (const resolve of this.idleWaiters) resolve();
        this.idleWaiters.clear();
      }
    }
  }

  private waitForIdle(): Promise<void> {
    if (this.activeCount === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }
}

export const autoWindowArrangeControl = new AutoWindowArrangeControl();
