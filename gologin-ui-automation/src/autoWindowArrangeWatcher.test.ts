import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  AutoWindowArrangeWatcher,
  parseWindowSetSignal,
  type WindowSetSignal,
  type WindowSignalMonitorStarter
} from "./core/autoWindowArrangeWatcher.js";
import type { WindowArrangeOptions, WindowArrangeResult } from "./core/types.js";

function resultFor(signal: WindowSetSignal, columns: number): WindowArrangeResult {
  const entries = signal.signature ? signal.signature.split("|") : [];
  return {
    ok: true,
    mode: "Arrange",
    keyword: "",
    columns,
    maxPrimary: 200,
    debugLogPath: "",
    summary: {
      windowCount: entries.length,
      primaryCount: entries.length,
      secondaryCount: 0,
      movedCount: entries.length,
      skippedCount: 0
    },
    monitors: [],
    windows: entries.map((entry, index) => {
      const [hwnd, pid] = entry.split(":");
      return {
        hwnd: hwnd!,
        handleValue: index + 1,
        pid: Number(pid),
        processName: "chrome",
        title: `profile-${index + 1}`,
        path: "orbita-browser/chrome.exe",
        targetMonitor: "primary",
        enumIndex: index
      };
    }),
    movedWindows: []
  };
}

function signalFor(count: number, offset = 0): WindowSetSignal {
  return {
    count,
    signature: Array.from({ length: count }, (_, index) => `0X${(index + offset + 1).toString(16).toUpperCase()}:${index + offset + 100}`).join("|")
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 250): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for watcher test condition.");
    await delay(2);
  }
}

test("window signal parser accepts redacted handle metadata and rejects malformed input", () => {
  assert.deepEqual(parseWindowSetSignal("2\t0xB:11|0xA:10"), {
    count: 2,
    signature: "0XA:10|0XB:11"
  });
  assert.deepEqual(parseWindowSetSignal("0\t"), { count: 0, signature: "" });
  assert.equal(parseWindowSetSignal("2\t0xA:10"), undefined);
  assert.equal(parseWindowSetSignal("1\twindow title"), undefined);
});

test("auto watcher coalesces a burst and arranges the latest six-window set once", async () => {
  let emit: ((signal: WindowSetSignal) => void) | undefined;
  let monitorStopped = false;
  let latest = signalFor(0);
  const calls: Partial<WindowArrangeOptions>[] = [];
  const startMonitor: WindowSignalMonitorStarter = (onSignal) => {
    emit = (signal) => {
      latest = signal;
      onSignal(signal);
    };
    return { stop: () => { monitorStopped = true; } };
  };
  const watcher = new AutoWindowArrangeWatcher({
    startMonitor,
    debounceMs: 8,
    maxWaitMs: 30,
    info: () => undefined,
    warn: () => undefined,
    arrange: async (options) => {
      calls.push(options ?? {});
      return resultFor(latest, latest.count <= 1 ? 1 : Math.ceil(Math.sqrt(latest.count)));
    }
  });

  watcher.start();
  // Emit one burst in the same event-loop turn: a busy machine can delay a
  // short sleep past the debounce deadline and legitimately split the burst.
  emit!(signalFor(2));
  emit!(signalFor(4));
  emit!(signalFor(6));
  await waitFor(() => calls.length === 1);
  await delay(20);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.columns, undefined);
  assert.equal(calls[0]!.autoColumns, true);
  assert.equal(calls[0]!.maxPrimary, 200);
  watcher.stop();
  assert.equal(monitorStopped, true);
});

test("auto watcher runs a trailing arrange when the window set changes during a move", async () => {
  let emit: ((signal: WindowSetSignal) => void) | undefined;
  let latest = signalFor(0);
  let releaseFirst: (() => void) | undefined;
  const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const calls: number[] = [];
  const watcher = new AutoWindowArrangeWatcher({
    startMonitor: (onSignal) => {
      emit = (signal) => {
        latest = signal;
        onSignal(signal);
      };
      return { stop: () => undefined };
    },
    debounceMs: 5,
    maxWaitMs: 20,
    info: () => undefined,
    warn: () => undefined,
    arrange: async (options) => {
      calls.push(latest.count);
      const callSignal = latest;
      if (calls.length === 1) await firstReleased;
      return resultFor(callSignal, callSignal.count <= 1 ? 1 : Math.ceil(Math.sqrt(callSignal.count)));
    }
  });

  watcher.start();
  emit!(signalFor(1));
  await waitFor(() => calls.length === 1);
  emit!(signalFor(6, 10));
  releaseFirst!();
  await waitFor(() => calls.length === 2);

  assert.deepEqual(calls, [1, 6]);
  watcher.stop();
});

test("pausing auto arrange cancels a queued debounce before any window move", async () => {
  let emit: ((signal: WindowSetSignal) => void) | undefined;
  let monitorStopped = false;
  let arrangeCalls = 0;
  const watcher = new AutoWindowArrangeWatcher({
    startMonitor: (onSignal) => {
      emit = onSignal;
      return { stop: () => { monitorStopped = true; } };
    },
    debounceMs: 15,
    maxWaitMs: 40,
    info: () => undefined,
    warn: () => undefined,
    arrange: async () => {
      arrangeCalls += 1;
      return resultFor(signalFor(3), 2);
    }
  });

  watcher.start();
  emit!(signalFor(3));
  await watcher.setEnabled(false);
  await delay(60);

  assert.equal(arrangeCalls, 0);
  assert.equal(monitorStopped, true);
  assert.deepEqual(watcher.getStatus(), {
    enabled: false,
    monitorActive: false,
    arranging: false
  });
});

test("pausing waits for an in-flight move and suppresses its queued trailing arrange", async () => {
  let emit: ((signal: WindowSetSignal) => void) | undefined;
  let releaseArrange: (() => void) | undefined;
  const arrangeReleased = new Promise<void>((resolve) => { releaseArrange = resolve; });
  let arrangeCalls = 0;
  const watcher = new AutoWindowArrangeWatcher({
    startMonitor: (onSignal) => {
      emit = onSignal;
      return { stop: () => undefined };
    },
    debounceMs: 5,
    maxWaitMs: 20,
    info: () => undefined,
    warn: () => undefined,
    arrange: async () => {
      arrangeCalls += 1;
      await arrangeReleased;
      return resultFor(signalFor(1), 1);
    }
  });

  watcher.start();
  emit!(signalFor(1));
  await waitFor(() => arrangeCalls === 1);
  emit!(signalFor(6, 20));

  let pauseCompleted = false;
  const pausing = watcher.setEnabled(false).then(() => { pauseCompleted = true; });
  await delay(10);
  assert.equal(pauseCompleted, false);

  releaseArrange!();
  await pausing;
  await delay(30);

  assert.equal(pauseCompleted, true);
  assert.equal(arrangeCalls, 1);
  assert.equal(watcher.getStatus().enabled, false);
  assert.equal(watcher.getStatus().arranging, false);
});

test("resuming after a pause starts a fresh monitor and handles new window signals", async () => {
  const emitters: Array<(signal: WindowSetSignal) => void> = [];
  let monitorStarts = 0;
  let monitorStops = 0;
  let arrangeCalls = 0;
  const watcher = new AutoWindowArrangeWatcher({
    startMonitor: (onSignal) => {
      monitorStarts += 1;
      emitters.push(onSignal);
      return { stop: () => { monitorStops += 1; } };
    },
    debounceMs: 5,
    maxWaitMs: 20,
    info: () => undefined,
    warn: () => undefined,
    arrange: async () => {
      arrangeCalls += 1;
      return resultFor(signalFor(2), 2);
    }
  });

  watcher.start();
  await watcher.setEnabled(false);
  await watcher.setEnabled(true);

  assert.equal(monitorStarts, 2);
  assert.equal(monitorStops, 1);
  assert.equal(watcher.getStatus().enabled, true);
  assert.equal(watcher.getStatus().monitorActive, true);

  emitters[1]!(signalFor(2));
  await waitFor(() => arrangeCalls === 1);
  watcher.stop();
});
