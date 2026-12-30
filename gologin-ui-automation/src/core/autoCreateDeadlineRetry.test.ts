import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateSupervisor, AUTO_CREATE_SLOT_MAX_AGE_MS } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry, registryForDisk } from "./autoCreateRegistry.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";
import type { AutoCreateWorkflowLease } from "./autoCreateControlStore.js";

function fixture(mode: "noi" | "gologin" = "noi", active = false) {
  let now = 2_000_000;
  const owner = { generation: 2, operationId: "deadline-test-owner" };
  const profileId = "a".repeat(24), identity = "71:638909280000000000";
  const date = new Date(now).toISOString();
  let stored = emptyAutoCreateRegistry(1, date);
  stored.generation = owner.generation;
  stored.mode = "running";
  stored.slots = [{ slot: 1, operationId: owner.operationId, ownerGeneration: owner.generation, ownerRevision: 1,
    profileId, profileName: "fixture", networkMode: mode, localProfileDirectory: "C:\\synthetic\\" + profileId,
    ...(mode === "noi" ? { noiProcessIdentity: identity, noiStage: "LOGIN_DISPATCHED" as const,
      noiRequestId: "01234567-89ab-4cde-8fab-0123456789ab" } : { browserProcessIdentity: identity }),
    ...(active ? { workflowLeaseId: "original", workflowLeaseState: "active" as const, workflowLeaseRevision: 1 } : {}),
    state: active ? "WORKFLOW_ACTIVE" : "RUNNING", accountState: "consumed_success",
    createdAt: new Date(now - AUTO_CREATE_SLOT_MAX_AGE_MS - 1).toISOString(), updatedAt: date,
    loginAttempts: 1, proxyFailureCount: 0 }];
  const calls: { revision?: number; durableRevision?: number; intent?: string; allowed?: boolean }[] = [];
  const lease: AutoCreateWorkflowLease | null = active ? { leaseId: "original", profileId, owner, revision: 1,
    state: "active", startedAt: date, updatedAt: date, lastHeartbeatAt: date } : null;
  const state = {
    physical: "running" as "running" | "unknown" | "stopped", pending: false, lease, failClaim: false,
    outcome: "unsent" as "unsent" | "lost" | "success", afterClaim: () => {}, onInspect: () => {},
    writes: 0, probes: 0
  };
  function makeSupervisor() {
    const result = new AutoCreateSupervisor({
      proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
      async createProfile() { throw Error("unexpected create"); }, async retryProfile() { throw Error("unexpected retry"); },
      async healthCheck() { return 0; }, async rotateRunningProfile() { throw Error("unexpected rotation"); },
      async inspectProfile() { return "running"; },
      async inspectPhysicalProfile() { state.probes++; state.onInspect(); return state.physical; },
      async stopOwnedProfile(row, _signal, allowed) {
        calls.push({ revision: row.ownerRevision, durableRevision: stored.slots[0]?.ownerRevision,
          intent: stored.slots[0]?.closeIntentId, allowed: allowed?.() });
        if (state.outcome === "unsent") throw Object.assign(Error("no dispatch"), { code: "AUTO_CREATE_STOP_NOT_DISPATCHED" });
        if (state.outcome === "lost") throw Error("lost ACK");
        state.physical = "stopped";
      },
      async deleteProfileCache() { throw Error("unexpected cache deletion"); },
      async loadRegistry() { return structuredClone(stored); },
      async saveRegistry(next) {
        state.writes++;
        if (state.failClaim) throw Error("failed claim");
        stored = registryForDisk(next);
        state.afterClaim();
        return structuredClone(next);
      },
      controlStore: {
        async ensureCommitted() {}, async acceptCompletion(event) { return event; }, async markCompletion() {},
        async pendingCompletions() { return state.pending ? [{ owner, profileId, status: "pending", slot: 1, eventId: "pending",
          attemptId: "1", outcome: "unknown", attempts: 1, receivedAt: date, updatedAt: date }] : []; },
        async readWorkflowLease() { return structuredClone(state.lease); }, async recordWorkflowLease(value) { return value; }
      },
      now: () => now, schedule: () => null, clearSchedule() {}
    });
    (result as any).experimentalNoiMode = mode === "noi";
    return result;
  }
  let supervisor = makeSupervisor();
  return { state, calls, get stored() { return stored; },
    current: (): AutoCreatePersistedSlot => (supervisor as any).registry.slots[0],
    restart() { supervisor = makeSupervisor(); },
    async tick(ms = 6000) {
      now += ms;
      await supervisor.tick();
      await Promise.all((supervisor as any).activeReconcileTasks.values());
    }
  };
}

for (const mode of ["noi", "gologin"] as const) {
  test(mode + " retries a proven unsent deadline Stop with a fresh durable claim and the same intent", async () => {
    const f = fixture(mode);
    await f.tick();
    assert.equal(f.stored.slots[0].deadlineStopDispatch, "may_have_run");
    await f.tick(100);
    assert.equal(f.calls.length, 1);
    f.state.outcome = "success";
    await f.tick();
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls[0].intent && f.calls[1].intent === f.calls[0].intent);
    assert.ok(f.calls[1].revision! > f.calls[0].revision!);
    assert.ok(f.calls.every(call => call.allowed && call.revision === call.durableRevision));
    assert.equal(f.stored.slots.length, 0);
  });
}

test("consecutive proven non-dispatches back off and exhaust a finite budget", async () => {
  const f = fixture();
  await f.tick();
  await f.tick(5000);
  assert.equal(f.calls.length, 2);
  await f.tick(5000);
  assert.equal(f.calls.length, 2);
  await f.tick(5000);
  assert.equal(f.calls.length, 3);
  for (let i = 0; i < 5; i++) await f.tick(60_000);
  assert.equal(f.calls.length, 3);
  assert.equal(f.stored.slots[0].deadlineStopDispatch, "may_have_run");
});

test("unknown inventory and pending completion postpone retry until fresh evidence", async () => {
  const f = fixture("noi", true);
  await f.tick();
  f.state.physical = "unknown";
  await f.tick();
  f.state.physical = "running";
  f.state.pending = true;
  await f.tick();
  assert.equal(f.calls.length, 1);
  f.state.pending = false;
  f.state.outcome = "lost";
  await f.tick();
  await f.tick(60_000);
  assert.equal(f.calls.length, 2, "ambiguous second Stop must never repeat");
  assert.equal(f.stored.slots[0].workflowLeaseState, "active");
});

test("a process that disappears during the durable claim cannot receive a retried Stop", async () => {
  const f = fixture();
  await f.tick();
  f.state.afterClaim = () => { f.state.physical = "stopped"; };
  await f.tick();
  assert.equal(f.state.writes, 2);
  assert.equal(f.calls.length, 1);
  await f.tick();
  assert.equal(f.stored.slots[0].state, "CLOSE_OBSERVED");
  await f.tick(16_000);
  assert.equal(f.stored.slots.length, 0);
});

test("persisted may_have_run cannot reconstruct in-memory proof after restart", async () => {
  const f = fixture();
  await f.tick();
  f.restart();
  await f.tick(60_000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.writes, 1);
});

test("failed retry claim permanently fences replay for this owner", async () => {
  const f = fixture();
  await f.tick();
  f.state.failClaim = true;
  await f.tick();
  assert.equal(f.state.writes, 2);
  f.state.failClaim = false;
  await f.tick(60_000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.stored.slots[0].deadlineStopDispatch, "may_have_run");
});

for (const change of ["profile", "revision", "process", "lease", "late pending", "late process"] as const) {
  test("deadline retry refuses changed " + change, async () => {
    const f = fixture("noi", true);
    await f.tick();
    if (change === "profile") f.current().profileId = "b".repeat(24);
    if (change === "revision") f.current().ownerRevision!++;
    if (change === "process") f.current().noiProcessIdentity = "72:638909280000000000";
    if (change === "lease") f.state.lease!.revision++;
    if (change === "late pending") f.state.afterClaim = () => { f.state.pending = true; };
    if (change === "late process") f.state.onInspect = () => { f.current().noiProcessIdentity = "73:638909280000000000"; };
    await f.tick();
    await f.tick(60_000);
    assert.equal(f.calls.length, 1);
    assert.equal(f.stored.slots[0].deadlineStopDispatch, "may_have_run");
  });
}
