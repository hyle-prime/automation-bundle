import { createConnection } from "node:net";
import { AutomationCoordinator, automationCoordinator } from "../core/automationCoordinator.js";

function bridgeOccupied(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (occupied: boolean) => { socket.destroy(); resolve(occupied); };
    socket.setTimeout(1000, () => { socket.destroy(); reject(new Error("Unable to verify persistent helper bridge ownership.")); });
    socket.once("connect", () => finish(true));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") finish(false);
      else { socket.destroy(); reject(error); }
    });
  });
}

interface Cycle {
  acquired: Promise<void>;
  done: Promise<void>;
  openGate: () => void;
}

/** A lifetime reservation against the desktop coordinator. The bridge check intentionally
 * refuses even an idle persistent helper: its browser sessions outlive its operation lock. */
export class WorkspaceOwnership {
  private readonly coordinator: AutomationCoordinator;
  private cycle?: Cycle;
  private references = 0;
  private state: "idle" | "acquiring" | "held" | "releasing" = "idle";

  constructor(private readonly options: { lockPath?: string; timeoutMs?: number; bridgePort?: number; checkBridge?: boolean } = {}) {
    this.coordinator = options.lockPath ? new AutomationCoordinator(options.lockPath) : automationCoordinator;
  }

  async retain(): Promise<{ release(): Promise<void> }> {
    // Release must finish removing the lock before a new acquisition can begin.
    if (this.state === "releasing") {
      await this.cycle!.done;
      return this.retain();
    }
    if (!this.cycle) this.acquire();
    const cycle = this.cycle!;
    this.references += 1; // Reserve before awaiting acquisition, including simultaneous starts.
    try {
      await cycle.acquired;
    } catch (error) {
      this.references -= 1;
      if (this.references === 0 && this.cycle === cycle) {
        await cycle.done.catch(() => undefined);
        this.cycle = undefined;
        this.state = "idle";
      }
      throw error;
    }
    let releasePromise: Promise<void> | undefined;
    return {
      release: () => {
        if (!releasePromise) {
          releasePromise = (async () => {
            this.references -= 1;
            if (this.references === 0) {
              this.state = "releasing";
              cycle.openGate();
              try { await cycle.done; }
              finally {
                if (this.cycle === cycle) {
                  this.cycle = undefined;
                  this.state = "idle";
                }
              }
            }
          })();
        }
        return releasePromise;
      }
    };
  }

  private acquire(): void {
    this.state = "acquiring";
    let signalAcquired!: () => void;
    let failAcquired!: (error: unknown) => void;
    const acquired = new Promise<void>((resolve, reject) => { signalAcquired = resolve; failAcquired = reject; });
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const done = this.coordinator.runExclusive("gpm-mcp-controller", async () => {
      if (this.options.checkBridge !== false && await bridgeOccupied(this.options.bridgePort ?? 38476)) {
        throw new Error("Persistent desktop helper bridge is occupied; stop the helper before controlling profiles through MCP.");
      }
      this.state = "held";
      signalAcquired();
      await gate;
    }, { timeoutMs: this.options.timeoutMs, taskTimeoutMs: null });
    // Separate acquisition from the lifetime gate; waiters must never wait for release.
    void done.catch(failAcquired);
    this.cycle = { acquired, done, openGate };
  }
}
