import test from "node:test";
import assert from "node:assert/strict";
import { autoCreateEffectId } from "./autoCreateControlStore.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry, registryForDisk } from "./autoCreateRegistry.js";
import { AutoCreateSupervisor, AUTO_CREATE_SLOT_MAX_AGE_MS } from "./autoCreateSupervisor.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";

const owner = { generation: 2, operationId: "review-owner" };
const profileId = "a".repeat(24);
type Case = "bootstrap" | "deadline";
function fixture(kind: Case) {
  let now = 4_000_000;
  const controls = {
    physical: "stopped" as "running" | "unknown" | "stopped",
    native: true, pending: false, lease: false, failWrite: false,
    duringRelease: () => {}
  };
  const calls = { probes: 0, releases: [] as string[], effects: [] as string[] };
  const unexpected = (name: string): never => { calls.effects.push(name); throw Error(name); };
  const row: AutoCreatePersistedSlot = {
    slot: 1, operationId: owner.operationId, ownerGeneration: owner.generation, ownerRevision: 3,
    profileId, profileName: "review-fixture", networkMode: "noi", accountRuntimeId: "runtime-review",
    accountCorrelationId: "correlation-review", loginAttempts: 1, proxyFailureCount: 0,
    createdAt: new Date(now - AUTO_CREATE_SLOT_MAX_AGE_MS - 1000).toISOString(),
    updatedAt: new Date(now).toISOString(),
    ...(kind === "bootstrap" ? {
      state: "STALE_ISOLATED", noiStage: "BOOTSTRAP_PENDING", accountState: "reserved",
      reviewReason: "start_unconfirmed"
    } as const : {
      state: "CLEANUP_PENDING", noiStage: "LOGIN_DISPATCHED", accountState: "login_pending",
      noiRequestId: "00000000-0000-4000-8000-000000000001",
      closeInitiator: "slot_deadline", closeReason: "slot_expired", deadlineStopDispatch: "may_have_run",
      closeIntentId: autoCreateEffectId(owner, "SLOT_EXPIRY_STOP")
    } as const)
  };
  let disk = registryForDisk({ ...emptyAutoCreateRegistry(), generation: owner.generation, mode: "running", slots: [row] });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
    async createProfile() { return unexpected("create"); }, async retryProfile() { return unexpected("retry"); },
    async rotateRunningProfile() { return unexpected("rotate"); }, async healthCheck() { return 0; },
    async stopOwnedProfile() { return unexpected("stop"); }, async deleteProfileCache() { return unexpected("delete"); },
    async inspectProfile() { return unexpected("UI"); },
    async inspectPhysicalProfile() { calls.probes++; return controls.physical; },
    async confirmNoiSessionReleased(slot) {
      calls.releases.push(slot.operationId);
      controls.duringRelease();
      return controls.native;
    },
    async loadRegistry() { return structuredClone(disk); },
    async saveRegistry(next) {
      if (controls.failWrite && !next.slots.length) throw Error("checkpoint unavailable");
      disk = JSON.parse(JSON.stringify(registryForDisk(next)));
      return structuredClone(disk);
    },
    controlStore: {
      async ensureCommitted() {},
      async pendingCompletions() { return controls.pending ? [{ owner, status: "pending", eventId: "pending-review" }] : []; },
      async readWorkflowLease() { return controls.lease ? { owner, profileId, leaseId: "active-review", state: "active", revision: 1 } : null; },
      async markCompletion() { return unexpected("mark"); }
    } as any,
    closedObservationMode: "enforce", now: () => now, schedule: () => 1, clearSchedule() {}
  });
  const internal = supervisor as any;
  internal.experimentalNoiMode = true;
  if (kind === "deadline") internal.pendingLoginSlots.add(row.slot);
  const account = { account: { username: "fixture", password: "", totpSecret: "" }, state: row.accountState, runtimeId: row.accountRuntimeId };
  internal.accounts.set(row.accountRuntimeId, account);
  return {
    controls, calls, internal, row, account, get disk() { return disk; },
    async tick(ms = 0) {
      now += ms;
      await supervisor.tick();
      await Promise.all(internal.activeReconcileTasks.values());
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(calls.effects, []);
    },
    held() {
      assert.equal(disk.slots[0]?.operationId, row.operationId);
      assert.equal(disk.closedNoiReviews?.length ?? 0, 0);
    }
  };
}

for (const kind of ["bootstrap", "deadline"] as const) {
  test(kind + " preserves unknown outcome after confirmed physical and Native closure", async () => {
    const f = fixture(kind);
    await f.tick();
    f.held();
    assert.ok(f.calls.probes > 0);
    await f.tick(4999);
    f.held();
    assert.deepEqual(f.calls.releases, []);
    await f.tick(16000);
    assert.equal(f.disk.slots.length, 0);
    assert.equal(f.disk.closedNoiReviews?.length, 1);
    const review = f.disk.closedNoiReviews![0]!;
    assert.ok(Number.isFinite(Date.parse(review.closedObservedAt!)));
    for (const key of ["operationId", "ownerGeneration", "profileId", "accountRuntimeId", "accountCorrelationId",
      "accountState", "state", "noiStage", "noiRequestId", "closeIntentId", "deadlineStopDispatch", "reviewReason"] as const)
      assert.equal(review[key], f.row[key], key);
    assert.equal(f.internal.pendingLoginSlots.has(1), false);
    assert.notEqual(f.account.state, "queued");
    await f.tick(16000);
    assert.deepEqual(f.calls.releases, [owner.operationId]);
    assert.equal(f.disk.closedNoiReviews?.length, 1);
  });

  for (const physical of ["unknown", "running"] as const)
    test(kind + " retains owner on " + physical + " after initial absence", async () => {
      const f = fixture(kind);
      await f.tick();
      f.controls.physical = physical;
      await f.tick(16000);
      f.held();
      assert.deepEqual(f.calls.releases, []);
    });

  test(kind + " Native refusal blocks capacity until confirmed", async () => {
    const f = fixture(kind);
    f.controls.native = false;
    await f.tick();
    await f.tick(16000);
    f.held();
    assert.deepEqual(f.calls.releases, [owner.operationId]);
    f.controls.native = true;
    await f.tick(16000);
    assert.equal(f.disk.slots.length, 0);
    assert.equal(f.disk.closedNoiReviews?.length, 1);
  });

  for (const conflict of ["pending", "lease", "replacement"] as const)
    test(kind + " revalidates " + conflict + " after Native await", async () => {
      const f = fixture(kind);
      await f.tick();
      f.controls.duringRelease = () => {
        if (conflict === "replacement") f.internal.registry.slots[0].ownerRevision++;
        else f.controls[conflict] = true;
      };
      await f.tick(16000);
      assert.deepEqual(f.calls.releases, [owner.operationId]);
      f.held();
      assert.equal(f.internal.registry.slots[0]?.operationId, owner.operationId);
      if (kind === "deadline") assert.equal(f.internal.pendingLoginSlots.has(1), true);
    });

  test(kind + " release write failure leaves the original owner recoverable", async () => {
    const f = fixture(kind);
    await f.tick();
    f.controls.failWrite = true;
    await f.tick(16000);
    f.held();
    assert.deepEqual(f.calls.releases, [owner.operationId]);
    assert.equal(f.internal.registry.slots[0]?.operationId, owner.operationId);
    if (kind === "deadline") assert.equal(f.internal.pendingLoginSlots.has(1), true);
    f.controls.failWrite = false;
    await f.tick(16000);
    assert.equal(f.disk.slots.length, 0);
    assert.equal(f.disk.closedNoiReviews?.length, 1);
  });
}
