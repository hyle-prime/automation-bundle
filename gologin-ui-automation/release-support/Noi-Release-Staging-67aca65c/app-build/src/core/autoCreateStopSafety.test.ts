import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function fixture(overrides: Partial<AutoCreateSupervisorDependencies> = {}) {
  const date = new Date(0).toISOString();
  let stored = emptyAutoCreateRegistry(9, date);
  stored.mode = "running";
  stored.generation = 1;
  stored.slots = [{
    slot: 1, operationId: "synthetic-unresolved-owner", ownerGeneration: 1, ownerRevision: 3,
    profileId: "a".repeat(24), profileName: "synthetic-test-owner",
    state: "RUNNING", createdAt: date, updatedAt: date, loginAttempts: 0, proxyFailureCount: 0
  }];
  let aborts = 0, mutations = 0, writes = 0;
  const deps: AutoCreateSupervisorDependencies = {
    proxyPool: new AutoCreateProxyPool({
      async fetchCandidates() { throw new Error("No network in this test"); },
      async probe() { throw new Error("No probe in this test"); }
    }),
    async createProfile() { mutations++; throw new Error("No Create"); },
    async retryProfile() { mutations++; throw new Error("No retry"); },
    async inspectProfile() { return "unknown"; },
    async healthCheck() { return null; },
    async rotateRunningProfile() { mutations++; throw new Error("No rotation"); },
    async stopOwnedProfile() { mutations++; throw new Error("No physical Stop"); },
    async deleteProfileCache() { mutations++; throw new Error("No deletion"); },
    async loadRegistry() { return structuredClone(stored); },
    async saveRegistry(next) { writes++; stored = structuredClone(next); return next; },
    now: () => 0,
    stopDrainTimeoutMs: 15,
    schedule: () => null,
    clearSchedule() {},
    ...overrides
  };
  const supervisor = new AutoCreateSupervisor(deps);
  return { supervisor, get mutations() { return mutations; }, get writes() { return writes; },
    get stored() { return stored; }, recordAbort() { aborts++; }, get aborts() { return aborts; } };
}

async function finite<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Stop failed to finish within the test safety budget")), 1000);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test("legacy Stop returns with an uncooperative tick and retains the unresolved owner", async () => {
  const entered = deferred<void>();
  const blocked = deferred<"unknown">();
  const f = fixture({ async inspectProfile(_slot, signal) {
    signal.addEventListener("abort", () => f.recordAbort(), { once: true });
    entered.resolve();
    return blocked.promise;
  } });
  const tick = f.supervisor.tick();
  await entered.promise;
  const first = f.supervisor.stop();
  assert.equal(f.supervisor.stop(), first, "a concurrent Stop must not initiate another drain");
  const stopped = await finite(first);
  assert.equal(stopped.mode, "stopped");
  assert.equal(stopped.busy, true);
  assert.equal(stopped.stopCompletion, undefined);
  assert.equal(stopped.stopIncomplete?.phase, "drain");
  assert.ok((stopped.stopIncomplete?.pendingTasks ?? 0) >= 1,
    "every unresolved scheduler/reconciliation task remains recorded at the Stop deadline");
  assert.equal(stopped.stopIncomplete?.retainedOwnerSlots, 1);
  assert.equal(f.stored.slots.length, 1);
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.aborts, 1);
  assert.equal(f.mutations, 0);
  await assert.rejects(f.supervisor.start({ accountsText: "" }), /STOP_UNCONFIRMED/);
  await assert.rejects(f.supervisor.resume(), /STOP_UNCONFIRMED/);
  blocked.resolve("unknown");
  await tick;
  assert.deepEqual((await f.supervisor.stop()).stopIncomplete, stopped.stopIncomplete);
  await assert.rejects(f.supervisor.resume(), /STOP_UNCONFIRMED/);
  assert.equal(f.stored.slots.length, 1);
});

test("legacy Stop has a bounded registry-read failure and does not imply no owners", async () => {
  const f = fixture({ async loadRegistry() { return new Promise(() => {}); } });
  const stopped = await finite(f.supervisor.stop());
  assert.deepEqual(stopped.stopIncomplete, { phase: "registry", pendingTasks: 0 });
  assert.equal(f.writes, 0);
  assert.equal(f.mutations, 0);
  await assert.rejects(f.supervisor.resume(), /STOP_UNCONFIRMED/);
});

test("legacy Stop has a bounded persist failure before attempting to drain", async () => {
  const f = fixture({ async saveRegistry() { return new Promise(() => {}); } });
  const stopped = await finite(f.supervisor.stop());
  assert.deepEqual(stopped.stopIncomplete, { phase: "stop-intent", pendingTasks: 0, retainedOwnerSlots: 1 });
  assert.equal(f.mutations, 0);
  assert.equal(f.stored.mode, "running", "the in-flight write is not a durable Stop");
  assert.equal(f.stored.slots.length, 1);
  await assert.rejects(f.supervisor.resume(), /STOP_UNCONFIRMED/);
});

test("cooperative Stop does not imply the browser is absent", async () => {
  const entered = deferred<void>();
  const f = fixture({ async inspectProfile(_slot, signal) {
    entered.resolve();
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve("unknown"), { once: true }));
  } });
  const tick = f.supervisor.tick();
  await entered.promise;
  const stopped = await finite(f.supervisor.stop());
  await tick;
  assert.equal(stopped.stopIncomplete, undefined);
  assert.equal(stopped.mode, "stopped");
  assert.deepEqual(stopped.stopCompletion, {
    phase: "owner-reconciliation", generation: stopped.generation, retainedOwnerSlots: 1
  });
  assert.deepEqual((await f.supervisor.status()).stopCompletion, stopped.stopCompletion);
  assert.equal(stopped.reservedSlots, 1);
  assert.equal(f.stored.slots.length, 1);
  assert.equal(f.mutations, 0);
});

test("safety V2 reports a pending worker without removing task bookkeeping or ownership", async () => {
  const f = fixture({
    controlStore: { async readWorkflowLease() { return null; } } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>
  });
  const worker = deferred<void>();
  const active = (f.supervisor as unknown as { activeSlotTasks: Map<number, Promise<void>> }).activeSlotTasks;
  active.set(1, worker.promise);
  try {
    const stopped = await finite(f.supervisor.stop());
    assert.deepEqual(stopped.stopIncomplete, { phase: "drain", pendingTasks: 1, retainedOwnerSlots: 1 });
    assert.equal(active.get(1), worker.promise);
    assert.equal(f.stored.slots[0]?.profileId, "a".repeat(24));
    assert.equal(f.mutations, 0);
  } finally {
    worker.resolve();
  }
});

test("owner-free Stop reports completion only after the empty registry was saved", async () => {
  const empty = emptyAutoCreateRegistry(9);
  const f = fixture({ async loadRegistry() { return structuredClone(empty); } });
  const stopped = await finite(f.supervisor.stop());
  assert.equal(stopped.stopIncomplete, undefined);
  assert.deepEqual(stopped.stopCompletion, {
    phase: "complete", generation: stopped.generation, retainedOwnerSlots: 0
  });
  assert.equal(f.stored.generation, stopped.generation);
  assert.deepEqual(f.stored.slots, []);
  assert.equal(f.stored.mode, "stopped");
  assert.equal(f.writes, 2, "Stop intent and final empty registry were saved");
  assert.equal(f.mutations, 0);
});

test("an empty registry reset that has not persisted is not a completed Stop", async () => {
  const empty = emptyAutoCreateRegistry(9);
  const inFlight = deferred<void>();
  const f = fixture({
    async loadRegistry() { return structuredClone(empty); },
    async saveRegistry(next, operationId) {
      if (operationId.startsWith("stop-reset-")) await inFlight.promise;
      return next;
    }
  });
  try {
    const stopped = await finite(f.supervisor.stop());
    assert.equal(stopped.stopCompletion, undefined);
    assert.deepEqual(stopped.stopIncomplete, { phase: "reset", pendingTasks: 0, retainedOwnerSlots: 0 });
    assert.equal(f.mutations, 0);
  } finally {
    inFlight.resolve();
  }
});
