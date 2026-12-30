import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { startTiming } from "./autoCreateTiming.js";
import { AutomationCoordinator } from "./automationCoordinator.js";
import { createLoginAdmissionResultWaiter, resultFromEvent } from "./chatgptLoginBatchService.js";
import { ChatGptExtensionBridge, EXPECTED_CHATGPT_HELPER_VERSION } from "./chatgptExtensionBridge.js";
import type { AutoCreateDiagnostic } from "../utils/autoCreateDiagnostics.js";

function waiter() {
  let now = 0;
  const events: AutoCreateDiagnostic[] = [];
  const abort = new AbortController();
  let emit!: (event: number) => void;
  let expire!: () => void;
  let active = false;
  const result = createLoginAdmissionResultWaiter<number>({
    timeoutMs: 10, signal: abort.signal, predicate: n => n === 1,
    timing: event => { events.push(event); }, timingNow: () => now,
    subscribe: listener => { emit = listener; return () => { emit = () => {}; }; },
    scheduleTimeout: (cb, ms) => {
      assert.equal(ms, 10);
      active = true;
      expire = cb;
      return () => { active = false; };
    }
  });
  return { result, abort, events, emit, set: (n: number) => { now = n; },
    tick: () => { if (active && now >= 40) expire(); } };
}

for (const delta of [-1, 0, 1]) test("admission deadline delta " + delta, async () => {
  const f = waiter();
  f.set(30); f.result.admit();
  f.set(40 + delta); f.tick(); f.emit(1);
  if (delta < 0) assert.equal(await f.result.promise, 1);
  else await assert.rejects(f.result.promise, /after login admission/);
  assert.equal(f.events.length, 1);
  const [event] = f.events;
  assert.equal(event.result, delta < 0 ? "callback_received" : "deadline_exceeded");
  assert.equal(event.callbackElapsedMs, 10 + delta);
  assert.equal(event.totalElapsedMs, 40 + delta);
  assert.equal(event.queueElapsedMs, undefined);
});

test("delayed event loop, overlapping cancellation and callback in progress do not imply external completion", async () => {
  const a = waiter(), b = waiter();
  a.set(30); b.set(30); a.result.admit(); b.result.admit();
  a.set(42); b.set(42);
  a.emit(1); b.abort.abort();
  a.tick(); b.tick();
  assert.equal(await a.result.promise, 1);
  await assert.rejects(b.result.promise, { name: "AbortError" });
  assert.deepEqual(a.events.map(e => e.result), ["callback_received"]);
  assert.deepEqual(b.events.map(e => e.result), ["cancellation_requested"]);
  assert.equal(a.events[0].callbackElapsedMs, 12);
  assert.notEqual(a.events[0].requestId, b.events[0].requestId);
});

test("queued cancellation cannot execute and timing separates lock and execution", async () => {
  const lock = join(await mkdtemp(join(tmpdir(), "timing-")), "test.lock");
  const coordinator = new AutomationCoordinator(lock);
  const events: AutoCreateDiagnostic[] = [];
  let now = 0;
  const options = { timing: (e: AutoCreateDiagnostic) => { events.push(e); }, timingNow: () => now };
  let release!: () => void, started!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = coordinator.runExclusive("private-canary", async () => { started(); await gate; }, options);
  await start;
  const controller = new AbortController();
  const second = coordinator.runExclusive("private-canary", async () => assert.fail(), { ...options, signal: controller.signal });
  now = 12;
  controller.abort();
  await assert.rejects(second, { name: "AbortError" });
  now = 25;
  release(); await first;
  assert.equal(events[0].stage, "queue");
  assert.equal(events[0].queueElapsedMs, 12);
  assert.equal(events[0].operationElapsedMs, undefined);
  assert.equal(events[1].lockElapsedMs, 0);
  assert.equal(events[1].operationElapsedMs, 25);
  assert.ok(!JSON.stringify(events).includes("private-canary"));
});

test("Auto Create refuses screenshot before decoding image data", async () => {
  const bridge = new ChatGptExtensionBridge({ persistNativeAuthState: false });
  const nonce = bridge.registerJob({ profileName: "fixture", autoCreateOfferGate: true });
  const internals = bridge as unknown as {
    handleClaimScreenshot(m: object, response: object): Promise<void>;
    writeJson(r: object, code: number, body: { reason: string }): void;
  };
  let status = 0;
  internals.writeJson = (_, code) => { status = code; };
  try {
    await internals.handleClaimScreenshot({ nonce, helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
      get imageData(): never { throw new Error("read image data"); } }, {});
    assert.equal(status, 403);
  } finally { bridge.clearNonce(nonce); }
});


test("protocol reason survives business result mapping without its private suffix", () => {
  const cases = [
    ["manual_action_required", "manual_action:email_verification;private-detail", "email_verification"],
    ["invalid_totp", "totp_code_unavailable", "totp_code_unavailable"],
    ["offer_missing", "auto_create_offer_gate_unconfirmed", "auto_create_offer_gate_unconfirmed"],
    ["failed", "SyntheticPrivatePayload", "unrecognized"]
  ];
  for (const [status, notes, reason] of cases) {
    const result = resultFromEvent("synthetic", { username: "synthetic@example.test", password: "synthetic" } as any,
      { type: "result", nonce: "synthetic", state: "unknown", status, notes } as any);
    assert.equal(result.status, status);
    assert.equal(result.reasonCode, reason);
  }
});


test("one timing observer retains its request across cancellation and settlement", () => {
  let now = 0;
  const events: AutoCreateDiagnostic[] = [];
  const observer = startTiming("coordinator", { timingNow: () => now, timing: event => { events.push(event); } })!;
  observer.enter("execution");
  now = 10;
  observer.finish("cancellation_requested");
  now = 20;
  observer.finish("settled");
  assert.ok(events[0].requestId);
  assert.equal(events[0].requestId, events[1].requestId);
  assert.equal(events[0].operationElapsedMs, 10);
  assert.equal(events[1].operationElapsedMs, 20);
});
