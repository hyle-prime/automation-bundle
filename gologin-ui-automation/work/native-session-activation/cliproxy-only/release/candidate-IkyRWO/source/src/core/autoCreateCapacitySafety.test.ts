import test from "node:test";
import assert from "node:assert/strict";
import { win32 } from "node:path";
import { inspectOwnedProfileProcess } from "./autoCreateProcessOwnership.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { AutoCreateSupervisor } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const root = "C:\\fake-profile-fixture";
const id = "a".repeat(24);
const directory = win32.join(root, id);
const signal = new AbortController().signal;

test("physical proof is exact, and inventory errors and cancellation are unknown", async () => {
  let probes = 0;
  const absent = async (path: string) => {
    probes += 1;
    assert.equal(path, directory);
    return false;
  };
  assert.equal(await inspectOwnedProfileProcess(id, root, directory, signal, absent), "stopped");
  assert.equal(await inspectOwnedProfileProcess(id, root, directory, signal, async () => true), "running");
  assert.equal(await inspectOwnedProfileProcess(id, root, directory + "-other", signal, absent), "unknown");
  assert.equal(await inspectOwnedProfileProcess("../outside", root, undefined, signal, absent), "unknown");
  assert.equal(await inspectOwnedProfileProcess(id, root, undefined, signal, async () => false), "stopped");
  assert.equal(await inspectOwnedProfileProcess(id, root, directory, signal, async () => {
    throw new Error("inventory unavailable");
  }), "unknown");
  const controller = new AbortController();
  assert.equal(await inspectOwnedProfileProcess(id, root, directory, controller.signal, async () => {
    controller.abort();
    return false;
  }), "unknown");
  assert.equal(probes, 1);
});

function fixture(ui: "running" | "stopped", probe: () => Promise<"running" | "stopped" | "unknown">) {
  const date = new Date(0).toISOString();
  let registry = emptyAutoCreateRegistry(9, date);
  registry.mode = "running";
  registry.generation = 1;
  registry.slots = Array.from({ length: 9 }, (_, i) => ({
    slot: i + 1, operationId: "fake-op-" + i, ownerGeneration: 1, ownerRevision: 5,
    profileId: i === 0 ? id : String(i).repeat(24), profileName: "fake-profile-" + i,
    state: i === 0 ? "CLEANUP_PENDING" : "RUNNING",
    ...(i === 0 ? { closeReceiptId: "old-receipt" } : {}),
    createdAt: date, updatedAt: date, loginAttempts: 0, proxyFailureCount: 0
  }));
  let stopCalls = 0;
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({
      async fetchCandidates() { throw new Error("No proxy calls expected"); },
      async probe() { throw new Error("No proxy probe expected"); }
    }),
    async createProfile() { throw new Error("No real Create"); },
    async retryProfile() { throw new Error("No real retry"); },
    async inspectProfile(slot) { return slot.slot === 1 ? ui : "running"; },
    async inspectPhysicalProfile() { return probe(); },
    async healthCheck() { return 1; },
    async rotateRunningProfile() { throw new Error("No real rotation"); },
    async stopOwnedProfile() { stopCalls++; },
    async deleteProfileCache() { throw new Error("No real deletion"); },
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return next; },
    now: () => 0,
    schedule: () => null,
    clearSchedule() {}
  });
  return { supervisor, get slots() { return registry.slots; }, get stops() { return stopCalls; } };
}

for (const status of ["running", "unknown"] as const) {
  test("stopped UI with physical " + status + " cannot release an owner", async () => {
    const f = fixture("stopped", async () => status);
    await f.supervisor.tick();
    assert.equal(f.slots.length, 9);
    assert.equal(f.slots[0]?.operationId, "fake-op-0");
    assert.equal(f.stops, 0);
  });
}

test("a stale close receipt cannot override freshly observed running", async () => {
  const f = fixture("running", async () => { throw new Error("must not release running owner"); });
  await f.supervisor.tick();
  assert.equal(f.slots.length, 9);
  assert.equal(f.stops, 0);
});

test("exact absence releases once without a second Stop", async () => {
  let probes = 0;
  const f = fixture("stopped", async () => { probes++; return "stopped"; });
  await f.supervisor.tick();
  await f.supervisor.tick();
  assert.deepEqual(f.slots.map(slot => slot.slot), [2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(f.stops, 0);
  assert.equal(probes, 1);
});

test("a process proof arriving after a generation change cannot release its owner", async () => {
  const entered = deferred<void>();
  const complete = deferred<"stopped">();
  const f = fixture("stopped", async () => { entered.resolve(); return complete.promise; });
  const tick = f.supervisor.tick();
  await entered.promise;
  await f.supervisor.pause();
  complete.resolve("stopped");
  await tick;
  assert.equal(f.slots.length, 9);
  assert.equal(f.stops, 0);
});
