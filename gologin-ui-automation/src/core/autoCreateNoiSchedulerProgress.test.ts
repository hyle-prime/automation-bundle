import assert from "node:assert/strict";
import test from "node:test";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreatePersistedSlot, AutoCreateRegistry } from "./autoCreateTypes.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// An event-loop barrier, not elapsed-time advancement: all ready fixture I/O
// settles, while the intentionally deferred dependency remains pending.
const readyTurn = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(block: "finalization" | "completion-read") {
  const date = new Date(1000).toISOString();
  const completionOwner: AutoCreatePersistedSlot = {
    slot: 1, operationId: "completion-owner", ownerGeneration: 19, ownerRevision: 1,
    profileId: "a".repeat(24), profileName: "synthetic-completion", networkMode: "noi",
    state: "LOGIN_PENDING", accountState: "login_pending", accountRuntimeId: "runtime-a",
    accountCorrelationId: "correlation-a", loginAttempts: 1, proxyFailureCount: 0,
    noiStage: "LOGIN_DISPATCHED", noiRequestId: "request-a", createdAt: date, updatedAt: date
  };
  const cleanupOwner: AutoCreatePersistedSlot = {
    slot: 2, operationId: "cleanup-owner", ownerGeneration: 19, ownerRevision: 3,
    profileId: "b".repeat(24), profileName: "synthetic-cleanup", networkMode: "noi",
    state: "CLEANUP_PENDING", accountState: "consumed_success", accountRuntimeId: "runtime-b",
    accountCorrelationId: "correlation-b", loginAttempts: 1, proxyFailureCount: 0,
    noiStage: "LOGIN_DISPATCHED", noiRequestId: "request-b", closeIntentId: "close-b",
    closeReason: "terminal_success", workflowLeaseState: "terminal_success",
    workflowLeaseId: "lease-b", workflowLeaseRevision: 2,
    noiProcessIdentity: "123:638000000000000000", localProfileDirectory: "C:\\synthetic\\profile-b",
    createdAt: date, updatedAt: date
  };
  let disk = { ...emptyAutoCreateRegistry(9, date), generation: 19, mode: "running" as const,
    slots: [completionOwner, cleanupOwner] };
  const entered = deferred<void>(), release = deferred<void>();
  const receiver = { running: true, stops: 0, finalizations: 0, readCalls: 0, lostAck: false,
    created: [] as string[], observe: undefined as Promise<"running" | "stopped" | "unknown"> | undefined };
  let supervisor: any;
  const deps: AutoCreateSupervisorDependencies = {
    now: () => 1000, schedule: () => null, clearSchedule() {}, maxParallelSlotPipelines: 9,
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { throw Error("No network"); }, async probe() { throw Error("No network"); } }),
    async loadRegistry() { return structuredClone(disk); },
    async saveRegistry(next) { disk = JSON.parse(JSON.stringify(next)); return structuredClone(disk); },
    async createProfile() { throw Error("No legacy Create"); }, async retryProfile() { throw Error("No Retry"); },
    async rotateRunningProfile() { throw Error("No Rotate"); }, async healthCheck() { return null; },
    async inspectProfile() { throw Error("No UI"); }, async deleteProfileCache() { throw Error("No Delete"); },
    async inspectPhysicalProfile(owner) {
      if (owner.operationId !== cleanupOwner.operationId) return "unknown";
      return receiver.observe ?? (receiver.running ? "running" : "stopped");
    },
    async stopOwnedProfile(owner, _signal, valid) {
      assert.equal(owner.operationId, cleanupOwner.operationId);
      assert.equal(valid?.(), true);
      receiver.stops++;
      if (receiver.lostAck) throw Error("synthetic lost ACK");
      receiver.running = false;
    },
    async finalizeAccount() {
      receiver.finalizations++;
      if (block === "finalization") { entered.resolve(); await release.promise; }
      return { receiptId: "synthetic-finalization" };
    },
    controlStore: {
      async ensureCommitted() {}, async readWorkflowLease() { return null; },
      async pendingCompletions() {
        receiver.readCalls++;
        if (block === "completion-read") { entered.resolve(); await release.promise; }
        return [];
      },
      async markCompletion() {}
    } as any,
    experimentalNoiAdapter: (_account, owner) => ({
      async createDirect(_owner, _signal, recordCreated) {
        const profile = { profileId: "c".repeat(24), name: "synthetic-new",
          accountCorrelationId: "correlation-new", accountJobId: owner.operationId };
        receiver.created.push(profile.profileId);
        await recordCreated?.(profile);
        return profile;
      },
      async withBoundOwner(_owner, _profile, signal, callback) { return callback(signal, {} as any); },
      async bindProfile() { return true; }, async requestProxy() { return "PENDING"; },
      async readProxyStatus() { return "PENDING"; }, async verifyConnectivity() { return false; },
      async beginLogin() { throw Error("No login"); }
    })
  };
  supervisor = new AutoCreateSupervisor(deps);
  supervisor.experimentalNoiMode = true;
  supervisor.registry = structuredClone(disk);
  supervisor.accounts.set("runtime-a", { correlationId: "runtime-a", state: "login_pending", attempts: 1,
    account: { username: "a@example.invalid", password: "", totpSecret: "" } });
  supervisor.completedLogins.set(1, { operationId: "completion-owner", ownerGeneration: 19,
    accountRuntimeId: "runtime-a", attemptId: "completion-owner:login:1", login: "success",
    profile: { name: completionOwner.profileName, profileId: completionOwner.profileId,
      accountCorrelationId: "correlation-a", accountJobId: "completion-owner", proxyEndpoint: "" } });
  supervisor.pendingLoginSlots.add(1);
  return { supervisor, entered, release, receiver, cleanupOwner, deps, get disk() { return disk; },
    async finish(first: Promise<void>) {
      release.resolve();
      await first;
      await Promise.allSettled(supervisor.activeReconcileTasks.values());
      await Promise.allSettled(supervisor.activeSlotTasks.values());
    } };
}

for (const block of ["finalization", "completion-read"] as const) {
  test(`Nối ${block} stalled for one owner cannot block another terminal cleanup`, async () => {
    const f = fixture(block);
    const first = f.supervisor.tick();
    try {
      await f.entered.promise;
      await readyTurn();
      await readyTurn();
      assert.equal(f.receiver.stops, 1, "independent receiver must receive Stop before completion work settles");
      assert.equal(f.receiver.running, false);
      assert.equal(f.disk.slots.some(row => row.operationId === "cleanup-owner"), false);
      assert.equal(f.disk.slots[0]?.accountState, "login_pending");
      await f.supervisor.tick();
      assert.equal(block === "finalization" ? f.receiver.finalizations : f.receiver.readCalls, 1,
        "another tick must reuse the same pending completion task");
    } finally { await f.finish(first); }
    assert.equal(f.receiver.finalizations, 1);
    assert.equal(f.disk.slots[0]?.accountState, "consumed_success");
  });
}

test("Nối deferred completion leaves independent vacant-slot admission and receiver creation live", async () => {
  const f = fixture("finalization");
  f.supervisor.settings.targetSlots = 3;
  f.supervisor.accounts.set("runtime-new", { correlationId: "runtime-new", state: "queued", attempts: 0,
    account: { username: "new@example.invalid", password: "", totpSecret: "" } });
  f.supervisor.accountOrder = ["runtime-new"];
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn(); await readyTurn();
    assert.deepEqual(f.receiver.created, ["c".repeat(24)]);
    assert.ok(f.disk.slots.some(row => row.accountRuntimeId === "runtime-new" && row.profileId === "c".repeat(24)));
    assert.equal(f.receiver.finalizations, 1);
  } finally { await f.finish(first); }
});

test("Nối concurrent completion scheduling retains uncertain Stop claim without replay across restart", async () => {
  const f = fixture("finalization");
  f.receiver.lostAck = true;
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn(); await readyTurn();
    assert.equal(f.receiver.stops, 1);
    assert.equal(f.disk.slots.find(row => row.operationId === "cleanup-owner")?.noiCloseDispatch, "may_have_run");
    await f.supervisor.tick();
    await readyTurn();
    assert.equal(f.receiver.stops, 1);
  } finally { await f.finish(first); }
  const restarted: any = new AutoCreateSupervisor(f.deps);
  restarted.experimentalNoiMode = true;
  await restarted.tick();
  await Promise.all(restarted.activeReconcileTasks.values());
  assert.equal(f.receiver.stops, 1);
  assert.ok(f.disk.slots.some(row => row.operationId === "cleanup-owner"));
  f.receiver.running = false;
  await restarted.tick();
  await Promise.all(restarted.activeReconcileTasks.values());
  assert.equal(f.receiver.stops, 1);
  assert.equal(f.disk.slots.some(row => row.operationId === "cleanup-owner"), false);
});

test("Nối delayed completion and physical observation cannot mutate replaced owners", async () => {
  const f = fixture("finalization");
  const inspection = deferred<"running">();
  f.receiver.observe = inspection.promise;
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn();
    const replacement = f.supervisor.registry.slots.map((row: AutoCreatePersistedSlot) => ({ ...row,
      operationId: row.operationId + "-replacement", ownerRevision: (row.ownerRevision ?? 0) + 1 }));
    f.supervisor.registry.slots = replacement;
    inspection.resolve("running");
    f.release.resolve();
    await first;
    await Promise.all(f.supervisor.activeReconcileTasks.values());
    assert.equal(f.receiver.stops, 0);
    assert.deepEqual(f.supervisor.registry.slots, replacement);
    assert.equal(f.receiver.finalizations, 1);
  } finally { inspection.resolve("running"); await f.finish(first); }
});

test("Nối background completion stays in Stop drain barrier until underlying mutation settles", async () => {
  const f = fixture("finalization");
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn(); await readyTurn();
    assert.equal(f.supervisor.currentTick, undefined, "scheduler must not be held by a completion dependency");
    const pending = [...f.supervisor.stopTasks()] as Promise<void>[];
    assert.ok(pending.length > 0, "completion mutation remains tracked for Stop");
    let drained = false;
    void Promise.allSettled(pending).then(() => { drained = true; });
    await readyTurn();
    assert.equal(drained, false);
    f.release.resolve();
    await Promise.allSettled(pending);
    assert.equal(drained, true);
  } finally { await f.finish(first); }
});

test("Nối Stop reports an unresolved background finalization and does not release its mutation barrier", async () => {
  const f = fixture("finalization");
  f.supervisor.stopDrainTimeoutMs = 10;
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn(); await readyTurn();
    const stopped = await f.supervisor.stop();
    assert.equal(stopped.stopIncomplete?.phase, "drain");
    assert.ok(f.supervisor.activeReconcileTasks.size > 0);
    assert.ok(f.disk.slots.some(row => row.operationId === "completion-owner"));
    assert.equal(f.receiver.finalizations, 1);
    f.release.resolve();
    await Promise.allSettled(f.supervisor.activeReconcileTasks.values());
    assert.equal(f.disk.slots.find(row => row.operationId === "completion-owner")?.accountState, "login_pending");
    assert.equal(f.receiver.finalizations, 1);
  } finally { await f.finish(first); }
});

test("Nối completion-store read rejection is observed without poisoning later cleanup or reducer scheduling", async () => {
  const f = fixture("finalization");
  let reads = 0;
  (f.deps.controlStore as any).pendingCompletions = async () => {
    if (++reads === 1) throw Error("synthetic completion-store read failure");
    return [];
  };
  f.release.resolve();
  await f.supervisor.tick();
  await Promise.all(f.supervisor.activeReconcileTasks.values());
  assert.equal(f.receiver.stops, 1);
  assert.equal(f.disk.slots.some(row => row.operationId === "cleanup-owner"), false);
  assert.equal(f.supervisor.lastError, "Auto Create error [UNKNOWN].");
  await f.supervisor.tick();
  await Promise.all(f.supervisor.activeReconcileTasks.values());
  assert.equal(f.receiver.finalizations, 1);
  assert.equal(f.disk.slots[0]?.accountState, "consumed_success");
});

function admissionFixture() {
  const f = fixture("finalization");
  f.release.resolve();
  f.supervisor.completedLogins.clear();
  f.supervisor.pendingLoginSlots.clear();
  const cleanup = f.supervisor.registry.slots[1];
  cleanup.state = "RUNNING";
  cleanup.closeIntentId = undefined;
  f.supervisor.registry.detachedNoiOwners = JSON.parse(JSON.stringify([{ ...cleanup, slot: 4, operationId: "detached-owner",
    profileId: "d".repeat(24), profileName: "synthetic-detached", workflowLeaseState: "active" }]));
  f.supervisor.accounts.set("runtime-new", { correlationId: "runtime-new", state: "queued", attempts: 0,
    account: { username: "new@example.invalid", password: "", totpSecret: "" } });
  f.supervisor.accountOrder = ["runtime-new"];
  f.supervisor.settings.targetSlots = 3;
  const entered = deferred<void>(), observation = deferred<"stopped" | "unknown">();
  let probes = 0;
  const inspect = f.deps.inspectPhysicalProfile!;
  f.deps.inspectPhysicalProfile = async (owner, signal) => {
    if (owner.operationId !== "detached-owner") return inspect(owner, signal);
    probes++;
    entered.resolve();
    return observation.promise;
  };
  f.deps.confirmNoiSessionReleased = async () => true;
  return { ...f, entered, observation, get probes() { return probes; },
    async queueCleanup() {
      return f.supervisor.queueWorkflowCleanup("b".repeat(24), "cleanup-owner", "lease-b");
    } };
}

test("Nối cleanup arriving during an admission inventory wait progresses on the next tick", async () => {
  const f = admissionFixture();
  const first = f.supervisor.tick();
  let second: Promise<void> | undefined;
  try {
    await f.entered.promise;
    assert.equal(await f.queueCleanup(), true);
    await readyTurn();
    second = f.supervisor.tick();
    await readyTurn(); await readyTurn();
    assert.equal(f.receiver.stops, 1, "late cleanup must not wait for the detached-owner inventory probe");
    assert.equal(f.probes, 1, "ticks must share the pending admission task");
    assert.deepEqual(f.receiver.created, []);
  } finally {
    f.observation.resolve("stopped");
    await f.finish(first);
    await second;
  }
  assert.deepEqual(f.receiver.created, ["c".repeat(24)]);
  assert.equal(f.supervisor.registry.slots.filter((row: AutoCreatePersistedSlot) => row.accountRuntimeId === "runtime-new").length, 1);
});

test("Nối login deadline becoming due during an admission probe is reduced on the next tick", async () => {
  const f = admissionFixture();
  let clock = 1000;
  f.supervisor.now = () => clock;
  f.supervisor.registry.slots[0].deadlineAt = new Date(1500).toISOString();
  const first = f.supervisor.tick();
  let second: Promise<void> | undefined;
  try {
    await f.entered.promise;
    await readyTurn();
    clock = 2000;
    second = f.supervisor.tick();
    await readyTurn(); await readyTurn();
    assert.equal(f.supervisor.registry.slots.find((row: AutoCreatePersistedSlot) => row.operationId === "completion-owner")?.state,
      "STALE_ISOLATED");
    assert.equal(f.probes, 1);
    assert.deepEqual(f.receiver.created, []);
  } finally {
    f.observation.resolve("unknown");
    await f.finish(first);
    await second;
  }
});

for (const change of ["generation", "detached-owner", "abort"] as const) {
  test(`Nối delayed admission probe cannot create after ${change} changes`, async () => {
    const f = admissionFixture();
    const first = f.supervisor.tick();
    try {
      await f.entered.promise;
      await readyTurn();
      assert.equal(f.supervisor.currentTick, undefined);
      if (change === "generation") f.supervisor.registry.generation++;
      else if (change === "detached-owner") f.supervisor.registry.detachedNoiOwners[0].operationId = "replacement";
      else f.supervisor.controller.abort();
      f.observation.resolve("stopped");
      await first;
      await Promise.allSettled(f.supervisor.activeReconcileTasks.values());
      await Promise.allSettled(f.supervisor.activeSlotTasks.values());
      assert.deepEqual(f.receiver.created, []);
      assert.equal(f.supervisor.accounts.get("runtime-new").state, "queued");
    } finally { f.observation.resolve("stopped"); await f.finish(first); }
  });
}

test("Nối Stop retains a pending background admission in its drain barrier", async () => {
  const f = admissionFixture();
  f.supervisor.stopDrainTimeoutMs = 10;
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn();
    assert.equal(f.supervisor.currentTick, undefined);
    const stopped = await f.supervisor.stop();
    assert.equal(stopped.stopIncomplete?.phase, "drain");
    assert.ok(f.supervisor.activeReconcileTasks.size > 0);
    f.observation.resolve("stopped");
    await Promise.allSettled(f.supervisor.activeReconcileTasks.values());
    assert.deepEqual(f.receiver.created, []);
  } finally { f.observation.resolve("stopped"); await f.finish(first); }
});

test("Nối slow empty completion read does not schedule itself in a zero-delay loop", async () => {
  const f = fixture("completion-read");
  f.supervisor.registry.slots = [];
  f.supervisor.completedLogins.clear();
  f.supervisor.pendingLoginSlots.clear();
  const delays: number[] = [];
  f.supervisor.schedule = (_callback: () => void, delay: number) => { delays.push(delay); return null; };
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn();
    f.release.resolve();
    await f.finish(first);
    assert.deepEqual(delays, [1000]);
    assert.equal(f.supervisor.registry.mode, "stopped", "an empty run must drain after its delayed inbox read settles");
    assert.equal(f.disk.mode, "stopped");
  } finally { await f.finish(first); }
});

test("Nối slow admission without an absence proof waits for the next ordinary tick", async () => {
  const f = admissionFixture();
  const delays: number[] = [];
  f.supervisor.schedule = (_callback: () => void, delay: number) => { delays.push(delay); return null; };
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn();
    assert.equal(f.supervisor.currentTick, undefined);
    f.observation.resolve("unknown");
    await f.finish(first);
    assert.deepEqual(delays, [1000]);
    assert.deepEqual(f.receiver.created, []);
  } finally { f.observation.resolve("unknown"); await f.finish(first); }
});

function emptyRunFixture() {
  const f = fixture("completion-read");
  f.supervisor.registry.slots = [];
  f.supervisor.completedLogins.clear();
  f.supervisor.pendingLoginSlots.clear();
  return f;
}

test("Nối empty run cannot drain after an inbox error and recovers after a successful pass", async () => {
  const f = emptyRunFixture();
  const read = f.supervisor.controlStore.pendingCompletions;
  let failing = true;
  f.supervisor.controlStore.pendingCompletions = async () => {
    const result = await read();
    if (failing) throw new Error("synthetic inbox unavailable");
    return result;
  };
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn();
    await f.finish(first);
    assert.equal(f.supervisor.registry.mode, "running");
    assert.equal(f.disk.mode, "running");
    failing = false;
    await f.finish(f.supervisor.tick());
    assert.equal(f.supervisor.registry.mode, "stopped");
    assert.equal(f.disk.mode, "stopped");
  } finally { await f.finish(first); }
});

for (const changed of ["generation", "runId", "abort", "pause"] as const) {
  test(`Nối a delayed empty inbox cannot drain after ${changed} changes`, async () => {
    const f = emptyRunFixture();
    const first = f.supervisor.tick();
    try {
      await f.entered.promise;
      await readyTurn();
      if (changed === "generation") f.supervisor.registry.generation++;
      else if (changed === "runId") f.supervisor.registry.runId = "replacement-run";
      else if (changed === "abort") f.supervisor.controller.abort();
      else f.supervisor.pauseRequested = true;
      await f.finish(first);
      assert.equal(f.supervisor.registry.mode, "running");
      assert.equal(f.disk.mode, "running");
    } finally { await f.finish(first); }
  });
}

test("Nối settlement drain retains its persistence promise in the Stop barrier", async () => {
  const f = emptyRunFixture();
  const entered = deferred<void>(), release = deferred<void>();
  const save = f.supervisor.saveRegistry;
  f.supervisor.saveRegistry = async (value: AutoCreateRegistry, operationId: string) => {
    if (operationId.startsWith("complete-")) { entered.resolve(); await release.promise; }
    return save(value, operationId);
  };
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn();
    f.release.resolve();
    await entered.promise;
    assert.equal(f.disk.mode, "running");
    assert.ok(f.supervisor.settledNoiSchedulerTasks.size > 0);
    assert.ok([...f.supervisor.settledNoiSchedulerTasks].every(task => f.supervisor.stopTasks().has(task)));
    release.resolve();
    await f.finish(first);
    assert.equal(f.disk.mode, "stopped");
  } finally { release.resolve(); await f.finish(first); }
});

for (const pending of ["pendingNoiProxies", "lateCreations", "stoppedCompletions"] as const) {
  test(`Nối settlement rechecks ${pending} after waiting for the state writer`, async () => {
    const f = emptyRunFixture();
    const writer = deferred<void>();
    const first = f.supervisor.tick();
    try {
      await f.entered.promise;
      await readyTurn();
      f.supervisor.stateWriter = writer.promise;
      f.release.resolve();
      await readyTurn();
      assert.ok(f.supervisor.settledNoiSchedulerTasks.size > 0);
      f.supervisor[pending].set("synthetic-pending", {});
      writer.resolve();
      await f.finish(first);
      assert.equal(f.supervisor.registry.mode, "running");
      assert.equal(f.disk.mode, "running");
    } finally { writer.resolve(); await f.finish(first); }
  });
}

test("Nối successful inbox settlement does not drain an empty registry with pending admission", async () => {
  const f = admissionFixture();
  f.supervisor.registry.slots = [];
  const first = f.supervisor.tick();
  try {
    await f.entered.promise;
    await readyTurn();
    assert.equal(f.supervisor.registry.mode, "running");
    assert.equal(f.supervisor.accounts.get("runtime-new").state, "queued");
    assert.ok(f.supervisor.activeReconcileTasks.has("noi-admission"));
    assert.deepEqual(f.receiver.created, []);
    f.observation.resolve("unknown");
    await f.finish(first);
    assert.equal(f.supervisor.registry.mode, "running");
  } finally { f.observation.resolve("unknown"); await f.finish(first); }
});
