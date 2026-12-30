import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";

function harness() {
  let disk = emptyAutoCreateRegistry();
  disk.mode = "running";
  disk.generation = 2;
  const now = new Date(0).toISOString();
  disk.slots = [{ slot: 1, operationId: "op-5", ownerGeneration: 2, ownerRevision: 4,
    profileId: "a".repeat(24), profileName: "synthetic", state: "CLEANUP_PENDING",
    accountState: "consumed_success", loginAttempts: 1, proxyFailureCount: 0,
    createdAt: now, updatedAt: now, closeIntentId: "intent-5" }];
  const receiver = { physical: "running" as "running" | "unknown" | "stopped",
    readbacks: 0, requests: 0, deletions: 0, lostCacheAck: false, lostAck: false, failClaim: false, changeOwner: false };
  const deps: AutoCreateSupervisorDependencies = {
    now: () => 1000,
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 1; } }),
    async loadRegistry() { return structuredClone(disk); },
    async saveRegistry(next) {
      if (receiver.failClaim && next.slots[0]?.cleanupStopDispatch) throw new Error("claim rejected");
      disk = structuredClone(next);
      return structuredClone(disk);
    },
    async createProfile() { throw new Error("unexpected create"); },
    async retryProfile() { throw new Error("unexpected retry"); },
    async recoverInterruptedProfile(slot) {
      receiver.readbacks++;
      return { endpoint: slot.pendingProxyMasked, localProfileDirectory: slot.localProfileDirectory!,
        browserProcessIdentity: "43:133000000000000000" };
    },
    async rotateRunningProfile() { throw new Error("unexpected rotation"); },
    async healthCheck() { return 1; },
    async inspectProfile() { return receiver.physical; },
    async inspectPhysicalProfile() { return receiver.physical; },
    async stopOwnedProfile(_slot, _signal, valid) {
      assert.ok(valid?.());
      receiver.requests++;
      if (receiver.changeOwner) {
        supervisor.registry.slots[0].ownerGeneration++;
        receiver.physical = "stopped";
      }
      if (receiver.lostAck) throw new Error("lost ACK");
    },
    async deleteProfileCache() {
      receiver.deletions++;
      if (receiver.lostCacheAck) throw new Error("cache ACK lost");
    },
    schedule() { return 1; }, clearSchedule() {}
  };
  let supervisor: any;
  const restart = async () => {
    supervisor = new AutoCreateSupervisor(deps);
    await supervisor.ensureRegistry();
    supervisor.settings.cleanupLocalCache = true;
  };
  const reconcile = () => supervisor.reconcileSlots(new AbortController().signal, 2,
    structuredClone(supervisor.registry.slots));
  return { receiver, restart, reconcile, get disk() { return disk; } };
}

test("P5 lost ACK survives restart without replay and fresh absence releases the owner", async () => {
  const h = harness();
  await h.restart();
  h.receiver.lostAck = true;
  await assert.rejects(h.reconcile(), /lost ACK/);
  assert.equal(h.disk.slots[0].cleanupStopDispatch, "may_have_run");
  await h.restart();
  h.receiver.lostAck = false;
  await h.reconcile();
  assert.equal(h.receiver.requests, 1);
  assert.equal(h.disk.slots[0].closeReceiptId, undefined);
  h.receiver.physical = "stopped";
  await h.reconcile();
  assert.equal(h.disk.slots.length, 0);
  assert.equal(h.receiver.deletions, 1);
});

test("P5 slow exit and concurrent cleanup never treat an ACK as absence", async () => {
  const h = harness();
  await h.restart();
  await Promise.all([h.reconcile(), h.reconcile()]);
  assert.equal(h.receiver.requests, 1);
  assert.equal(h.receiver.deletions, 0);
  assert.equal(h.disk.slots[0].closeReceiptId, undefined);
});

test("P5 failed claim cannot dispatch Stop", async () => {
  const h = harness();
  h.receiver.failClaim = true;
  await h.restart();
  await assert.rejects(h.reconcile(), /claim rejected/);
  assert.equal(h.receiver.requests, 0);
  assert.equal(h.disk.slots[0].cleanupStopDispatch, undefined);
});

test("P5 changed generation during Stop fences receipt, deletion and release", async () => {
  const h = harness();
  h.receiver.changeOwner = true;
  await h.restart();
  await h.reconcile();
  assert.equal(h.receiver.requests, 1);
  assert.equal(h.receiver.deletions, 0);
  assert.equal(h.disk.slots[0].closeReceiptId, undefined);
});


test("P5 cache deletion with lost ACK remains fenced across restart", async () => {
  const h = harness();
  h.receiver.physical = "stopped";
  h.receiver.lostCacheAck = true;
  await h.restart();
  await assert.rejects(h.reconcile(), /cache ACK lost/);
  assert.equal(h.disk.slots[0].cleanupCacheDispatch, "may_have_run");
  assert.ok(h.disk.slots[0].closeReceiptId);
  await h.restart();
  await h.reconcile();
  assert.equal(h.receiver.requests, 0);
  assert.equal(h.receiver.deletions, 1);
  assert.equal(h.disk.slots.length, 1);
});

test("P5 unknown inventory after restart cannot authorize cleanup", async () => {
  const h = harness();
  await h.restart();
  h.receiver.physical = "unknown";
  await h.reconcile();
  await h.restart();
  await h.reconcile();
  assert.equal(h.receiver.requests, 0);
  assert.equal(h.receiver.deletions, 0);
  assert.equal(h.disk.slots[0].closeReceiptId, undefined);
  assert.equal(h.disk.slots[0].operationId, "op-5");
});


for (const physical of ["running", "stopped"] as const) {
  test("P5 interrupted rotation with " + physical + " never assumes a new process belongs to this owner", async () => {
    const h = harness();
    Object.assign(h.disk.slots[0], { state: "STOPPING_FOR_PROXY", closeIntentId: undefined,
      browserProcessIdentity: "42:133000000000000000", localProfileDirectory: "C:/fake/owner",
      pendingProxyMasked: "192.0.2.5:1234" });
    h.receiver.physical = physical;
    await h.restart();
    await h.reconcile();
    await h.restart();
    await h.reconcile();
    assert.equal(h.disk.slots[0].pendingProxyMasked, "192.0.2.5:1234");
    assert.equal(h.disk.slots[0].browserProcessIdentity, "42:133000000000000000");
    assert.notEqual(h.disk.slots[0].state, "RUNNING");
    assert.ok(h.disk.slots[0].lastError);
    assert.equal(h.receiver.requests, 0);
    assert.equal(h.receiver.deletions, 0);
  });
}
