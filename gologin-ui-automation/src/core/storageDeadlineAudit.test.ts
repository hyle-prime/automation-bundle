import assert from "node:assert/strict";
import test from "node:test";
import { AutoCreateSupervisor } from "./autoCreateSupervisor.js";

function fixture() {
  let resolve!: (events: unknown[]) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<unknown[]>((done, fail) => { resolve = done; reject = fail; });
  const gate = { promise, resolve, reject };
  let reads = 0;
  const supervisor = Object.assign(Object.create(AutoCreateSupervisor.prototype), {
    registry: { generation: 3, slots: [] },
    controller: new AbortController(),
    now: () => 0,
    stopDrainTimeoutMs: 5000,
    controlStore: { pendingCompletions: () => ++reads === 1 ? gate.promise : Promise.resolve([]) }
  });
  const hydrate = (): Promise<void> => supervisor.hydrateDurableCompletions();
  return { gate, supervisor, hydrate, reads: () => reads };
}

test("stalled hydration times out, refuses duplicate reads and retries after settlement", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const pending = f.hydrate();
  await Promise.resolve();
  t.mock.timers.tick(5000);
  await assert.rejects(pending, /timed out/);
  await assert.rejects(f.hydrate(), /still pending/);
  assert.equal(f.reads(), 1);
  f.gate.resolve([null]);
  await new Promise<void>(resolve => setImmediate(resolve));
  await f.hydrate();
  assert.equal(f.reads(), 2);
});

test("abort releases hydration immediately and observes late storage failure", async () => {
  const f = fixture();
  const pending = f.hydrate();
  await Promise.resolve();
  f.supervisor.controller.abort(new Error("stop"));
  await assert.rejects(pending, /stop/);
  f.gate.reject(new Error("late"));
  await assert.rejects(f.hydrate(), /stop/);
  assert.equal(f.reads(), 1);
});

test("late completion snapshot is discarded even before timer dispatch", async () => {
  const f = fixture();
  const pending = f.hydrate();
  f.supervisor.now = () => 5001;
  f.gate.resolve([null]);
  await assert.rejects(pending, /timed out/);
});
