import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const content = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8");
const functionSource = (name: string, next: string): string => {
  const start = content.indexOf(`  async function ${name}(`);
  const end = content.indexOf(`  ${next}`, start);
  assert.ok(start >= 0 && end > start, `${name} exists`);
  return content.slice(start, end);
};
type Reply = { ok?: boolean; holdState?: string; reason?: string; terminal?: boolean };

function harness(options: {
  expiresInMs?: number;
  mode?: string;
  launchHeld?: boolean;
  initialState?: string;
  reply: (notes: string) => Reply | Promise<Reply>;
}) {
  let now = 100_000;
  let loginCalls = 0;
  let registrationCalls = 0;
  let cleared = 0;
  const events: string[] = [];
  const config = { nonce: "fixture", port: 38476 };
  const context = {
    crypto: globalThis.crypto, TextEncoder,
    Date: { now: () => now },
    LOGIN_JOB_TIMEOUT_MS: 60 * 60_000,
    runInProgress: false,
    runCompleted: false,
    disposeTriggers: null,
    activeConfig: null,
    terminalLoginObservation: null,
    automationOwnershipLost: false,
    lastBridgeRetryAt: 0,
    addMarker: () => undefined,
    updateMarker: () => undefined,
    resolveConfig: async () => config,
    urlKind: () => "chatgpt",
    detectState: () => options.initialState ?? "logged_out_home",
    basePayload: () => ({}),
    setTimeout,
    clearTimeout,
    clearStoredConfig: async () => { cleared += 1; },
    sendPresence: async () => {
      events.push("presence");
      return { ok: true, mode: options.mode ?? "login", launchHeld: options.launchHeld === true, loginExpiresAt: now + (options.expiresInMs ?? 40 * 60_000) };
    },
    sleep: async (ms: number) => { now += ms; },
    sendRuntime: async (_type: string, payload: { notes: string }) => {
      events.push(payload.notes);
      return options.reply(payload.notes);
    },
    runLogin: async () => { loginCalls += 1; return {}; },
    runRegistration: async () => { registrationCalls += 1; return {}; }
  };
  const api = runInNewContext([
    functionSource("loginTotpMarkerFor", "async function resolveConfig"),
    functionSource("sendState", "async function sendAutomationSubmitReceipt"),
    functionSource("waitForHoldRelease", "async function sendResult"),
    functionSource("reportAutoCreatePaymentSuccess", "function loginUrlStallDecision"),
    functionSource("ensureRun", "async function main"),
    "({ ensureRun, waitForHoldRelease, completed: () => runCompleted })"
  ].join("\n"), context) as {
    ensureRun(): Promise<void>;
    waitForHoldRelease(config: object, state: string): Promise<boolean>;
    completed(): boolean;
  };
  return { api, events, loginCalls: () => loginCalls, registrationCalls: () => registrationCalls, cleared: () => cleared, now: () => now };
}

test("login has no actions before launch hold release; long queues survive the old five-minute deadline", async () => {
  let release!: (reply: Reply) => void;
  let reachedPoll!: () => void;
  const pollReached = new Promise<void>((resolve) => { reachedPoll = resolve; });
  let polls = 0;
  const runner = harness({ reply: async (notes) => {
    if (notes === "login_launch_ready") return { ok: true, holdState: "launch_ready" };
    if (++polls <= 301) return { ok: true, holdState: "launch_ready" };
    reachedPoll();
    return new Promise<Reply>((resolve) => { release = resolve; });
  } });
  const run = runner.api.ensureRun();
  await pollReached;
  assert.equal(runner.loginCalls(), 0);
  assert.ok(runner.now() > 100_000 + 5 * 60_000);
  assert.deepEqual(runner.events.slice(0, 3), ["presence", "login_launch_ready", "paused_launch_ready"]);
  release({ ok: true });
  await run;
  assert.equal(runner.loginCalls(), 1);
  assert.equal(runner.api.completed(), true);
});

test("login launch hold expires closed and clears the ticket", async () => {
  const runner = harness({ expiresInMs: 2_000, reply: () => ({ ok: true, holdState: "launch_ready" }) });
  await runner.api.ensureRun();
  assert.equal(runner.loginCalls(), 0);
  assert.equal(runner.cleared(), 1);
  assert.equal(runner.api.completed(), true);
  assert.equal(runner.now(), 102_000);
});

test("already expired launch tickets do not enter login even when no hold is returned", async () => {
  const runner = harness({ expiresInMs: 0, reply: () => ({ ok: true }) });
  await runner.api.ensureRun();
  assert.equal(runner.loginCalls(), 0);
  assert.equal(runner.cleared(), 1);
  assert.equal(runner.api.completed(), true);
});

test("cancelled login launch tickets never enter login, on initial gate or later polling", async () => {
  for (const cancelInitially of [true, false]) {
    const runner = harness({ reply: (notes) => notes === "login_launch_ready" && !cancelInitially
      ? { ok: true, holdState: "launch_ready" }
      : { ok: false, reason: "unknown_or_expired_nonce" } });
    await runner.api.ensureRun();
    assert.equal(runner.loginCalls(), 0);
    assert.equal(runner.cleared(), 1);
    assert.equal(runner.api.completed(), true);
  }
});

test("missing or failed poll responses do not release a launch hold", async () => {
  let polls = 0;
  const runner = harness({ reply: (notes) => {
    if (notes === "login_launch_ready") return { ok: true, holdState: "launch_ready" };
    polls += 1;
    if (polls < 3) return { ok: false, reason: "bridge_unreachable" };
    return { ok: true };
  } });
  await runner.api.ensureRun();
  assert.equal(polls, 3);
  assert.equal(runner.loginCalls(), 1);
});

test("unavailable initial launch gate remains retryable without any login action", async () => {
  const runner = harness({ reply: () => ({ ok: false, reason: "bridge_unreachable" }) });
  await runner.api.ensureRun();
  assert.equal(runner.loginCalls(), 0);
  assert.equal(runner.cleared(), 0);
  assert.equal(runner.api.completed(), false);
});

test("no-hold login jobs and registration jobs retain their existing flow", async () => {
  const login = harness({ reply: () => ({ ok: true }) });
  await login.api.ensureRun();
  assert.equal(login.loginCalls(), 1);
  assert.deepEqual(login.events, ["presence", "login_launch_ready"]);
  const registration = harness({ mode: "registration", reply: () => ({ ok: true }) });
  await registration.api.ensureRun();
  assert.equal(registration.registrationCalls(), 1);
  assert.deepEqual(registration.events, ["presence"]);
});

test("registration validation holds still return after their existing five-minute timeout", async () => {
  const runner = harness({ reply: () => ({ ok: true, holdState: "registration_email_step" }) });
  assert.equal(await runner.api.waitForHoldRelease({}, "registration_email_step"), false);
  assert.equal(runner.now(), 100_000 + 5 * 60_000);
});

// Cookie banners may initially classify as unknown; admission still precedes runLogin,
// which owns cookie rejection as well as credential entry.
test("arrangement gate blocks unknown and already-authenticated pages before any login bootstrap", async () => {
  for (const initialState of ["unknown", "logged_in"]) {
    let release!: (reply: Reply) => void;
    let reached!: () => void;
    const pending = new Promise<void>(resolve => { reached = resolve; });
    const runner = harness({ initialState, launchHeld: true, reply: async notes => {
      if (notes === "login_launch_ready") return { ok: true, holdState: "launch_ready" };
      reached(); return new Promise<Reply>(resolve => { release = resolve; });
    } });
    const run = runner.api.ensureRun();
    await pending;
    assert.equal(runner.loginCalls(), 0);
    assert.equal(runner.cleared(), 0, "recognized job remains available while windows arrange");
    release({ ok: true }); await run;
    assert.equal(runner.loginCalls(), 1);
  }
});
