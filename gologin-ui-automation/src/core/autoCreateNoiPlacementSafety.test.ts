import assert from "node:assert/strict";
import test from "node:test";
import type { NoiProfile } from "./autoCreateNoiPipeline.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry, isAutoCreateRegistry } from "./autoCreateRegistry.js";
import { AutoCreateSupervisor } from "./autoCreateSupervisor.js";
import type { AutoCreatePersistedSlot, AutoCreateRegistry } from "./autoCreateTypes.js";

const operationId = "placement-fixture";
const profile = { profileId: "a".repeat(24), name: "profile-fixture",
  accountCorrelationId: "fixture-correlation", accountJobId: operationId };
const accountsText = "test@example.invalid\tfixture\tJBSWY3DPEHPK3PXP";

function fixture() {
  const effects: string[] = [];
  const writes: string[] = [];
  let now = Date.now();
  const stamp = new Date(now).toISOString();
  const slot: AutoCreatePersistedSlot = { slot: 1, operationId, ownerGeneration: 2, ownerRevision: 1,
    networkMode: "noi", state: "ACCOUNT_QUEUED", accountState: "reserved", accountRuntimeId: "fixture-runtime",
    loginAttempts: 0, proxyFailureCount: 0, createdAt: stamp, updatedAt: stamp };
  let disk: AutoCreateRegistry = { ...emptyAutoCreateRegistry(), mode: "running", generation: 2, slots: [slot] };
  let rejectIsolation = false;
  const adapter: any = {
    cancelLoginAttempt() { effects.push("cancel"); },
    async createDirect(_owner: unknown, _signal: AbortSignal, record: (p: NoiProfile) => Promise<void>) {
      await record(profile);
      throw new Error("Nối Run/placement unconfirmed. private fixture text");
    },
    async withBoundOwner() { effects.push("bind"); },
    async requestProxy() { effects.push("proxy"); },
    async verifyConnectivity() { effects.push("verify"); },
    async beginLogin() { effects.push("login"); }
  };
  const createSupervisor = (physical: "running" | "unknown" | "stopped") => new AutoCreateSupervisor({
    freshStartOnStart: true,
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
    experimentalNoiAdapter: () => adapter,
    async createProfile() { throw Error("unexpected"); }, async retryProfile() { throw Error("unexpected"); },
    async inspectProfile() { throw Error("unexpected"); }, async healthCheck() { return 0; },
    async rotateRunningProfile() { throw Error("unexpected"); },
    async inspectPhysicalProfile() { return physical; },
    async stopOwnedProfile() { effects.push("stop"); },
    async deleteProfileCache() { effects.push("delete"); },
    async archivePreviousRun() { effects.push("archive"); },
    async loadRegistry() { return structuredClone(disk); },
    async saveRegistry(value) {
      const state = value.slots[0]?.state;
      if (state) writes.push(state);
      if (state === "STALE_ISOLATED") {
        assert.deepEqual(effects, ["cancel"], "revoke before persisting isolation");
        if (rejectIsolation) throw Error("storage unavailable");
      }
      disk = structuredClone(value);
      return structuredClone(disk);
    },
    now: () => now, schedule: () => 1, clearSchedule() {}
  });
  const supervisor: any = createSupervisor("running");
  supervisor.registry = structuredClone(disk);
  const account = { account: {}, state: "reserved" };
  const signal = new AbortController().signal;
  return {
    effects, writes, supervisor, account, adapter,
    get saved() { return disk.slots[0]!; },
    get current() { return supervisor.registry.slots[0] as AutoCreatePersistedSlot; },
    failIsolation() { rejectIsolation = true; },
    execute() { return supervisor.executeNoiAccount(supervisor.registry.slots[0], account, signal, 2); },
    async expire() {
      now += 21 * 60_000;
      supervisor.scheduleNoiExpiryChecks(signal, 2);
      supervisor.scheduleNoiCleanups(signal, 2);
      await Promise.all([...supervisor.activeReconcileTasks.values()]);
      await supervisor.expireOwnedSlot(structuredClone(supervisor.registry.slots[0]), signal, 2);
    },
    restart(physical: "running" | "unknown" | "stopped") {
      disk.mode = "stopped";
      return createSupervisor(physical).start({ accountsText });
    }
  };
}

test("unconfirmed placement retains the recorded owner without authorizing Stop or expiry cleanup", async () => {
  const f = fixture();
  await f.execute();
  assert.deepEqual(f.effects, ["cancel"]);
  assert.deepEqual(f.writes, ["CREATING", "STARTING", "STALE_ISOLATED"]);
  assert.equal(f.saved.reviewReason, "start_unconfirmed");
  assert.equal(f.saved.noiStage, "BOOTSTRAP_PENDING");
  assert.equal(f.saved.profileId, profile.profileId);
  assert.equal(f.saved.profileName, profile.name);
  assert.equal(f.saved.accountCorrelationId, profile.accountCorrelationId);
  assert.equal(f.saved.accountRuntimeId, "fixture-runtime");
  assert.equal(f.saved.accountState, "reserved");
  assert.equal(f.account.state, "reserved");
  assert.equal(f.saved.noiRequestId, undefined);
  assert.equal(f.saved.closeIntentId, undefined);
  assert.equal(f.saved.deadlineAt, undefined);
  assert.equal(f.saved.closeReason, undefined);
  assert.doesNotMatch(f.saved.lastError ?? "", /private fixture text|proxy/i);
  assert.ok(isAutoCreateRegistry(f.supervisor.registry));
  assert.equal(f.supervisor.pendingNoiProxies.size, 0);
  const before = structuredClone(f.saved);
  await f.expire();
  assert.deepEqual(f.effects, ["cancel"]);
  assert.deepEqual(f.saved, before);
});

test("failed placement isolation save retains the durable bootstrap across expiry and restart", async () => {
  const f = fixture();
  f.failIsolation();
  await assert.rejects(f.execute(), /storage unavailable/);
  assert.equal(f.saved.state, "STARTING");
  assert.equal(f.saved.noiStage, "BOOTSTRAP_PENDING");
  assert.equal(f.saved.accountState, "reserved");
  const before = structuredClone(f.saved);
  await f.expire();
  assert.deepEqual(f.saved, before);
  assert.deepEqual(f.current, before);
  await assert.rejects(f.restart("running"), /AC_START_NOI_RECONCILE/);
  assert.deepEqual(f.effects, ["cancel"]);
});

for (const physical of ["running", "unknown", "stopped"] as const) {
  test("restart keeps unconfirmed placement fenced until absence is proven: " + physical, async () => {
    const f = fixture();
    await f.execute();
    if (physical === "stopped") {
      await f.restart(physical);
      assert.deepEqual(f.effects, ["cancel", "archive"]);
    } else {
      await assert.rejects(f.restart(physical), /AC_START_NOI_RECONCILE/);
      assert.equal(f.saved.state, "STALE_ISOLATED");
      assert.deepEqual(f.effects, ["cancel"]);
    }
  });
}

test("placement failure queued behind a writer cannot isolate or clean up a reassigned slot", async () => {
  const f = fixture();
  let replacement!: AutoCreatePersistedSlot;
  let writer!: Promise<void>;
  f.adapter.cancelLoginAttempt = () => {
    f.effects.push("cancel");
    writer = f.supervisor.withStateWriter(async () => {
      replacement = { ...f.current, ownerRevision: 42, accountRuntimeId: "replacement" };
      f.supervisor.registry.slots[0] = structuredClone(replacement);
    });
  };
  await f.execute();
  await writer;
  assert.deepEqual(f.current, replacement);
  assert.deepEqual(f.writes, ["CREATING", "STARTING"]);
  assert.deepEqual(f.effects, ["cancel"]);
});

test("unconfirmed return after recording a profile also retains its bootstrap", async () => {
  const f = fixture();
  f.adapter.createDirect = async (_owner: unknown, _signal: unknown, record: (p: NoiProfile) => Promise<void>) => {
    await record(profile);
    return undefined;
  };
  await f.execute();
  assert.equal(f.saved.state, "STALE_ISOLATED");
  assert.equal(f.saved.accountState, "reserved");
  assert.deepEqual(f.effects, ["cancel"]);
});


test("unavailable inventory after Run cannot close the profile when the process becomes readable again", async () => {
  const f = fixture();
  f.adapter.createDirect = async (_owner: unknown, _signal: AbortSignal, record: (p: NoiProfile) => Promise<void>) => {
    await record(profile);
    throw Object.assign(Error("private inventory text"), { code: "NOI_PROFILE_INVENTORY_UNCONFIRMED" });
  };
  await f.execute();
  assert.equal(f.saved.state, "STALE_ISOLATED");
  assert.equal(f.saved.noiStage, "BOOTSTRAP_PENDING");
  assert.equal(f.saved.accountState, "reserved");
  assert.doesNotMatch(f.saved.lastError ?? "", /private|proxy/i);
  await f.expire();
  await assert.rejects(f.restart("running"), /AC_START_NOI_RECONCILE/);
  assert.deepEqual(f.effects, ["cancel"]);
});

test("legacy pre-request bootstrap cleanup must not dispatch Stop after reload", async () => {
  const f = fixture();
  await f.execute();
  const legacy = { ...structuredClone(f.saved), state: "CLEANUP_PENDING" as const,
    closeReason: "noi_proxy_not_confirmed", closeInitiator: "noi_pipeline",
    reviewReason: "retry_unconfirmed" as const, closeIntentId: "legacy-bootstrap-cleanup",
    noiProcessIdentity: "77:638909280000000000", localProfileDirectory: "C:\\profiles\\" + profile.profileId };
  f.supervisor.registry.slots = [structuredClone(legacy)];
  const signal = new AbortController().signal;
  await f.supervisor.reconcileNoiCleanup(structuredClone(legacy), signal, 2);
  assert.deepEqual(f.effects, ["cancel"]);
  assert.deepEqual(f.current, legacy);
});
