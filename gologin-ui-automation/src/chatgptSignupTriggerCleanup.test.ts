import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8");
const runtime = [
  source.slice(source.indexOf("  async function loginTotpMarkerFor("), source.indexOf("  async function resolveConfig(")),
  source.slice(source.indexOf("  function isAutoCreatePaymentSuccessUrl("), source.indexOf("  function loginUrlStallDecision(")),
  source.slice(source.indexOf("  let runInProgress"), source.lastIndexOf("\n  main();"))
].join("\n");
type Callback = (...args: any[]) => void;

class Events {
  readonly listeners = new Map<string, Set<Callback>>();
  addEventListener(type: string, fn: Callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: Callback) { this.listeners.get(type)?.delete(fn); }
  emit(type: string) { for (const fn of [...(this.listeners.get(type) || [])]) fn(); }
  count() { return [...this.listeners.values()].reduce((sum, values) => sum + values.size, 0); }
}

function fixture(options: { mode?: string; retryable?: boolean; untilStopped?: boolean; bodyReady?: boolean; terminalPresence?: boolean } = {}) {
  const window = new Events();
  const document = Object.assign(new Events(), { hidden: false, body: options.bodyReady === false ? null : {}, documentElement: null });
  let now = 100_000, nextTimer = 1, observerCalls = 0, disconnects = 0, observed = 0, jobs = 0;
  const timers = new Map<number, { fn: Callback; at: number; period: number }>();
  const setTimer = (fn: Callback, ms: number, period = 0) => {
    const id = nextTimer++;
    timers.set(id, { fn, at: now + ms, period });
    return id;
  };
  const advance = (ms: number) => {
    const end = now + ms;
    let callbacks = 0;
    while (true) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      now = timer.at;
      if (timer.period) timer.at += timer.period;
      else timers.delete(id);
      timer.fn();
      callbacks++;
    }
    now = end;
    return callbacks;
  };
  let mutationCallback: Callback = () => {};
  const pushState = () => "original-push";
  const replaceState = () => "original-replace";
  const history = { pushState, replaceState };
  const api = runInNewContext(`${runtime}\n({
    installTriggers, scheduleRun, ensureRun,
    completed: () => runCompleted,
    scheduled: () => scheduled,
    dispose: () => disposeTriggers?.()
  });`, {
    crypto: globalThis.crypto, TextEncoder,
    Date: { now: () => now }, window, document, history, URL,
    location: { href: "https://chatgpt.com/" },
    MutationObserver: class {
      constructor(fn: Callback) { mutationCallback = fn; }
      observe() { observed++; }
      disconnect() { disconnects++; }
    },
    TIMEOUTS: { pollMs: 500 }, LOGIN_PRESENCE_POLL_MS: 5000,
    setTimeout: (fn: Callback, ms: number) => setTimer(fn, ms),
    clearTimeout: (id: number) => timers.delete(id),
    setInterval: (fn: Callback, ms: number) => setTimer(fn, ms, ms),
    clearInterval: (id: number) => timers.delete(id),
    addMarker() {}, updateMarker() {},
    resolveConfig: async () => ({ nonce: "fixture", port: 38476 }),
    urlKind: () => "chatgpt", detectState: () => "unknown",
    clearStoredConfig: async () => {}, sendState: async () => ({ ok: true }),
    sendPresence: async () => ({
      ok: !options.terminalPresence,
      terminal: options.terminalPresence === true,
      mode: options.mode || "registration",
      loginUntilStopped: options.untilStopped === true,
      reason: options.terminalPresence ? "provider_terminal" : ""
    }),
    runRegistration: async () => { jobs++; return { retryable: options.retryable === true }; },
    runLogin: async () => { jobs++; return { retryable: false }; }
  });
  api.installTriggers();
  return {
    api, window, document, history, pushState, replaceState, timers, advance,
    counts: () => ({ disconnects, observed, jobs, observerCalls }),
    mutate: () => { observerCalls++; mutationCallback(); }
  };
}

test("terminal signup disposes its observer, both intervals and a queued trigger", async () => {
  const f = fixture();
  f.api.scheduleRun();
  assert.equal(f.timers.size, 3);
  await f.api.ensureRun();
  assert.equal(f.api.completed(), true);
  assert.equal(f.timers.size, 0);
  assert.equal(f.counts().disconnects, 1);
  assert.equal(f.window.count() + f.document.count(), 0);
  assert.equal(f.api.scheduled(), false);
  assert.equal(f.history.pushState, f.pushState);
  assert.equal(f.history.replaceState, f.replaceState);
  f.window.emit("focus");
  f.mutate(); // A previously queued MutationObserver callback must also be inert.
  f.api.scheduleRun();
  assert.equal(f.advance(10_000), 0);
  assert.equal(f.counts().jobs, 1);
});

test("installing triggers twice reuses the same resource scope", () => {
  const f = fixture();
  const listeners = f.window.count() + f.document.count();
  const first = f.api.installTriggers();
  assert.equal(f.api.installTriggers(), first);
  assert.equal(f.counts().observed, 1);
  assert.equal(f.timers.size, 2);
  assert.equal(f.window.count() + f.document.count(), listeners);
  f.api.dispose();
});

test("retryable signup retains its scheduling resources", async () => {
  const f = fixture({ retryable: true });
  await f.api.ensureRun();
  assert.equal(f.api.completed(), false);
  assert.equal(f.counts().disconnects, 0);
  assert.equal(f.timers.size, 2);
  f.window.emit("focus");
  assert.equal(f.api.scheduled(), true);
  f.api.dispose();
});

test("terminal login until Stop retains its observation triggers", async () => {
  const f = fixture({ mode: "login", untilStopped: true });
  await f.api.ensureRun();
  assert.equal(f.api.completed(), true);
  assert.equal(f.counts().disconnects, 0);
  assert.equal(f.timers.size, 2);
  f.window.emit("focus");
  assert.equal(f.api.scheduled(), true);
  f.api.dispose();
});

test("dispose is idempotent, removes a pending DOM-ready handler and preserves later history wrappers", () => {
  const f = fixture({ bodyReady: false });
  const laterWrapper = () => "later-owner";
  f.history.pushState = laterWrapper;
  f.api.dispose();
  f.api.dispose();
  f.document.emit("DOMContentLoaded");
  assert.equal(f.counts().disconnects, 1);
  assert.equal(f.counts().observed, 0);
  assert.equal(f.history.pushState, laterWrapper);
  assert.equal(f.history.replaceState, f.replaceState);
  assert.equal(f.window.count() + f.document.count(), 0);
  assert.equal(f.timers.size, 0);
});

test("terminal registration presence disposes triggers before a workflow starts", async () => {
  const f = fixture({ terminalPresence: true });
  await f.api.ensureRun();
  assert.equal(f.counts().jobs, 0);
  assert.equal(f.counts().disconnects, 1);
  assert.equal(f.timers.size, 0);
});
