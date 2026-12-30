import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";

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

for (const state of ["running", "unknown"] as const) {
  test("Stop archives drained runtime before revocation with nine " + state + " owners", async () => {
    const active = new Set(Array.from({length: 9}, (_, i) => "owner-" + i));
    const history: string[][] = [];
    const f = fixture({
      freshStartOnStart: true, discardClosedProfiles: true, stopDrainTimeoutMs: 500,
      async inspectPhysicalProfile() { return state; },
      async archivePreviousRun(snapshot) { history.push(snapshot.slots.map(row => row.operationId)); },
      async discardClosedProfile(owner) {
        assert.ok(history[0]?.includes(owner.operationId));
        assert.ok(active.delete(owner.operationId));
      }
    });
    const seed = f.stored.slots[0]!;
    f.stored.slots = Array.from(active, (operationId, i) => ({...seed, operationId, slot: i+1,
      profileName: "fake-" + i, profileId: String(i+1).repeat(24)}));
    const stopped = await f.supervisor.stop();
    assert.equal(stopped.stopCompletion?.phase, "complete");
    assert.equal(history[0]?.length, 9);
    assert.equal(active.size, 0);
    assert.deepEqual(f.stored.slots, []);
    assert.equal(f.mutations, 0);
    assert.equal((await f.supervisor.start({ accountsText: "new@example.invalid\tfixture\tJBSWY3DPEHPK3PXP" })).mode, "running");
    assert.equal(f.mutations, 0);
  });
}

for (const failure of ["archive", "release", "unresolved", "ambiguous"]) {
  test("Stop retains safety evidence on " + failure, async () => {
    let releases = 0;
    const f = fixture({
      freshStartOnStart: true, discardClosedProfiles: true, stopDrainTimeoutMs: 500,
      async inspectPhysicalProfile() { return "unknown"; },
      async archivePreviousRun() { if (failure === "archive") throw new Error("offline write failed"); },
      async discardClosedProfile() { releases++; throw new Error("receiver offline"); }
    });
    if (failure === "unresolved") f.stored.slots[0]!.state = "CREATING";
    if (failure === "ambiguous") f.stored.slots.push({...f.stored.slots[0]!, slot: 2, operationId: "other"});
    const stopped = await f.supervisor.stop();
    assert.notEqual(stopped.stopCompletion?.phase, "complete");
    assert.equal(releases, failure === "release" ? 1 : 0);
    assert.equal(f.stored.slots.length, failure === "ambiguous" ? 2 : 1);
    assert.equal(f.mutations, 0);
  });
}

test("Stop cannot forget an open NOI owner on unconfirmed Native release, then succeeds on retry", async () => {
  let confirmed = false, releases = 0;
  const f = fixture({
    freshStartOnStart: true, discardClosedProfiles: true, stopDrainTimeoutMs: 500,
    async inspectPhysicalProfile() { return "running"; },
    async archivePreviousRun() {},
    async confirmNoiSessionReleased() { return confirmed; },
    async discardClosedProfile() { releases++; }
  });
  f.stored.slots[0]!.networkMode = "noi";
  assert.equal((await f.supervisor.stop()).stopIncomplete?.phase, "drain");
  assert.equal(f.stored.slots.length, 1);
  assert.equal(releases, 0);
  confirmed = true;
  assert.equal((await f.supervisor.stop()).stopCompletion?.phase, "complete");
  assert.equal(releases, 1);
  assert.equal(f.stored.slots.length, 0);
});
