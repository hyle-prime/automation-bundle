import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { WindowArrangeOptions, WindowArrangeResult } from "./types.js";
import { profileWindowSignature } from "./windowArrangePolicy.js";
import { arrangeWindowProfiles } from "./windowArrangerService.js";

const SIGNAL_POLL_MS = 250;
const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_MAX_WAIT_MS = 1_200;
const MONITOR_RESTART_DELAY_MS = 1_000;
const AUTO_OPTIONS: Partial<WindowArrangeOptions> = {
  keyword: "",
  autoColumns: true,
  maxPrimary: 200,
  gap: 0,
  marginLeft: 0,
  marginTop: 0,
  marginRight: 0,
  marginBottom: 0,
  sort: true,
  restore: true,
  timeoutMs: 30_000
};

export interface WindowSetSignal {
  count: number;
  signature: string;
}

interface WindowSignalMonitor {
  stop(): void;
}

export type WindowSignalMonitorStarter = (
  onSignal: (signal: WindowSetSignal) => void,
  onError: (error: Error) => void
) => WindowSignalMonitor;

type ArrangeWindows = (options?: Partial<WindowArrangeOptions>) => Promise<WindowArrangeResult>;

interface AutoWindowArrangeWatcherDependencies {
  startMonitor?: WindowSignalMonitorStarter;
  arrange?: ArrangeWindows;
  debounceMs?: number;
  maxWaitMs?: number;
  restartDelayMs?: number;
  now?: () => number;
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

interface PendingWindowSet extends WindowSetSignal {
  firstDetectedAt: number;
  latestDetectedAt: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseWindowSetSignal(line: string): WindowSetSignal | undefined {
  const separator = line.indexOf("\t");
  if (separator < 1) return undefined;
  const count = Number(line.slice(0, separator));
  const signature = line.slice(separator + 1).trim().toUpperCase();
  if (!Number.isInteger(count) || count < 0 || count > 200) return undefined;
  if (count === 0) return signature ? undefined : { count, signature };
  const entries = signature.split("|");
  if (entries.length !== count || entries.some((entry) => !/^0X[0-9A-F]+:\d+$/.test(entry))) return undefined;
  return { count, signature: entries.sort().join("|") };
}

export function buildWindowSetMonitorScript(): string {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$lastSignature = $null
function Test-ManagedBrowserWindow($process) {
  $processPath = ''
  try { $processPath = [string]$process.Path } catch {}
  $pathLower = $processPath.ToLowerInvariant()
  $orbitaPath = $pathLower.Contains('orbita') -or $pathLower.Contains('.gologin\\browser') -or $pathLower.Contains('.gologin/browser')
  if ($orbitaPath) { return $true }
  $gpmPath = $pathLower.Contains('\\gpmlogin\\gpm_browser\\') -or $pathLower.Contains('/gpmlogin/gpm_browser/') -or $pathLower.Contains('\\gpmloginglobal\\browsers\\') -or $pathLower.Contains('/gpmloginglobal/browsers/')
  if (-not $gpmPath) { return $false }
  $title = [string]$process.MainWindowTitle
  if ([string]::IsNullOrWhiteSpace($title)) { return $false }
  $profileTitle = $title -match '^\\s*profile\\b' -or $title -match '^\\s*[A-Z]{2}-\\d{3,}\\s+-\\s+\\S+' -or $title -match '^\\s*\\d+\\.\\s+\\S+' -or $title -match '^\\s*[^@\\s]+@[^@\\s]+\\.[^\\s]+'
  if (-not $profileTitle) {
    foreach ($word in @('DevTools', 'Extensions', 'Settings', 'Task Manager', 'Downloads', 'History')) {
      if ($title.IndexOf($word, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $false }
    }
  }
  return ($profileTitle -or $title.EndsWith(' - GPM-Browser', [StringComparison]::OrdinalIgnoreCase))
}
while ($true) {
  $entries = @(
    Get-Process -Name 'chrome','orbita','orbita-browser' -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 -and (Test-ManagedBrowserWindow $_) } |
      ForEach-Object {
        ('0x{0:X}:{1}' -f ([Int64]$_.MainWindowHandle), $_.Id)
      } |
      Where-Object { -not [string]::IsNullOrWhiteSpace($_) } |
      Sort-Object
  )
  $signature = $entries -join '|'
  if ($signature -ne $lastSignature) {
    $lastSignature = $signature
    [Console]::Out.WriteLine(('{0}{1}{2}' -f $entries.Count, [char]9, $signature))
    [Console]::Out.Flush()
  }
  Start-Sleep -Milliseconds ${SIGNAL_POLL_MS}
}`;
}

export const startOrbitaWindowSignalMonitor: WindowSignalMonitorStarter = (onSignal, onError) => {
  const child = spawn("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    buildWindowSetMonitorScript()
  ], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const lines = createInterface({ input: child.stdout });
  let stopped = false;
  let stderr = "";

  lines.on("line", (line) => {
    const signal = parseWindowSetSignal(line);
    if (signal) onSignal(signal);
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-1_000);
  });
  child.once("error", (error) => {
    if (!stopped) onError(error);
  });
  child.once("exit", (code) => {
    if (!stopped) onError(new Error(`Orbita window monitor exited with code ${code ?? "unknown"}.${stderr.trim() ? ` ${stderr.trim()}` : ""}`));
  });

  return {
    stop() {
      stopped = true;
      lines.close();
      if (!child.killed) child.kill();
    }
  };
};

export class AutoWindowArrangeWatcher {
  private readonly startSignalMonitor: WindowSignalMonitorStarter;
  private readonly arrange: ArrangeWindows;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly restartDelayMs: number;
  private readonly now: () => number;
  private readonly info: (message: string) => void;
  private readonly warn: (message: string) => void;
  private monitor: WindowSignalMonitor | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private maxWaitTimer: NodeJS.Timeout | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private pending: PendingWindowSet | undefined;
  private arranging = false;
  private stopped = true;
  private lastArrangedSignature = "";
  private readonly idleWaiters = new Set<() => void>();

  constructor(dependencies: AutoWindowArrangeWatcherDependencies = {}) {
    this.startSignalMonitor = dependencies.startMonitor ?? startOrbitaWindowSignalMonitor;
    this.arrange = dependencies.arrange ?? arrangeWindowProfiles;
    this.debounceMs = dependencies.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.maxWaitMs = dependencies.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.restartDelayMs = dependencies.restartDelayMs ?? MONITOR_RESTART_DELAY_MS;
    this.now = dependencies.now ?? Date.now;
    this.info = dependencies.info ?? console.info;
    this.warn = dependencies.warn ?? console.warn;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.openMonitor();
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (enabled) {
      this.start();
      return;
    }
    this.stop();
    await this.waitForIdle();
  }

  getStatus(): { enabled: boolean; monitorActive: boolean; arranging: boolean } {
    return {
      enabled: !this.stopped,
      monitorActive: Boolean(this.monitor),
      arranging: this.arranging
    };
  }

  stop(): void {
    this.stopped = true;
    this.monitor?.stop();
    this.monitor = undefined;
    this.clearArrangeTimers();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.pending = undefined;
    this.lastArrangedSignature = "";
  }

  private waitForIdle(): Promise<void> {
    if (!this.arranging) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  private openMonitor(): void {
    if (this.stopped || this.monitor) return;
    try {
      this.monitor = this.startSignalMonitor(
        (signal) => this.queue(signal),
        (error) => this.handleMonitorFailure(error)
      );
    } catch (error) {
      this.handleMonitorFailure(error);
    }
  }

  private handleMonitorFailure(error: unknown): void {
    if (this.stopped) return;
    this.monitor?.stop();
    this.monitor = undefined;
    this.warn(`[window-arranger:auto] monitor failed: ${errorMessage(error)}`);
    if (this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.openMonitor();
    }, this.restartDelayMs);
  }

  private queue(signal: WindowSetSignal): void {
    if (this.stopped) return;
    if (signal.signature === this.lastArrangedSignature) {
      this.pending = undefined;
      this.clearArrangeTimers();
      return;
    }

    const detectedAt = this.now();
    this.pending = {
      ...signal,
      firstDetectedAt: this.pending?.firstDetectedAt ?? detectedAt,
      latestDetectedAt: detectedAt
    };
    this.scheduleDebounce();
    if (!this.maxWaitTimer) {
      this.maxWaitTimer = setTimeout(() => {
        this.maxWaitTimer = undefined;
        void this.flush();
      }, this.maxWaitMs);
    }
  }

  private scheduleDebounce(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.flush();
    }, this.debounceMs);
  }

  private clearArrangeTimers(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.maxWaitTimer) clearTimeout(this.maxWaitTimer);
    this.debounceTimer = undefined;
    this.maxWaitTimer = undefined;
  }

  private queuedAfterArrange(): PendingWindowSet | undefined {
    return this.pending;
  }

  private async flush(): Promise<void> {
    if (this.stopped || this.arranging) return;
    const pending = this.pending;
    this.pending = undefined;
    this.clearArrangeTimers();
    if (!pending || pending.signature === this.lastArrangedSignature) return;
    if (pending.count === 0) {
      this.lastArrangedSignature = "";
      return;
    }

    this.arranging = true;
    const arrangeStartedAt = this.now();
    try {
      const arranged = await this.arrange(AUTO_OPTIONS);
      const completedAt = this.now();
      this.lastArrangedSignature = profileWindowSignature(arranged) || pending.signature;
      this.info(`[window-arranger:auto] ${JSON.stringify({
        trigger: "window-set-changed",
        detectedWindowCount: pending.count,
        arrangedWindowCount: arranged.summary.windowCount,
        movedWindowCount: arranged.summary.movedCount,
        columns: arranged.columns,
        coalesceMs: arrangeStartedAt - pending.latestDetectedAt,
        arrangeMs: completedAt - arrangeStartedAt,
        totalMs: completedAt - pending.firstDetectedAt
      })}`);
    } catch (error) {
      this.warn(`[window-arranger:auto] arrange failed: ${errorMessage(error)}`);
    } finally {
      this.arranging = false;
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
      if (this.stopped) {
        this.pending = undefined;
        this.clearArrangeTimers();
        return;
      }
      const trailing = this.queuedAfterArrange();
      if (trailing?.signature === this.lastArrangedSignature) this.pending = undefined;
      if (this.queuedAfterArrange()) {
        this.scheduleDebounce();
        if (!this.maxWaitTimer) {
          this.maxWaitTimer = setTimeout(() => {
            this.maxWaitTimer = undefined;
            void this.flush();
          }, this.maxWaitMs);
        }
      }
    }
  }
}

export const autoWindowArrangeWatcher = new AutoWindowArrangeWatcher();
