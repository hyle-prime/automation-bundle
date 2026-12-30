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

for (const failure of ["throw", "reject"] as const) {
  test(`Stop remains incomplete on production drain ${failure} and retries safely`, async () => {
    let failed = true;
    const f = fixture({
      drainProductionRuns() {
        if (!failed) return Promise.resolve();
        const error = new Error("synthetic drain failure");
        if (failure === "throw") throw error;
        return Promise.reject(error);
      }
    });
    f.stored.slots = [];
    assert.equal((await f.supervisor.stop()).stopIncomplete?.phase, "drain");
    failed = false;
    assert.equal((await f.supervisor.stop()).stopCompletion?.phase, "complete");
  });
}

test("Stop releases only physically stopped profiles from a mixed batch", async () => {
  const released: string[] = [];
  const f = fixture({
    freshStartOnStart: true, discardClosedProfiles: true, stopDrainTimeoutMs: 500,
    async inspectPhysicalProfile(owner) {
      return owner.slot === 1 ? "stopped" : owner.slot === 2 ? "running" : "unknown";
    },
    async discardClosedProfile(owner) { released.push(owner.operationId); }
  });
  const original = f.stored.slots[0]!;
  f.stored.slots = [1, 2, 3].map(slot => ({ ...original, slot, operationId: "op-" + slot,
    profileName: "fixture-" + slot, profileId: String(slot).repeat(24) }));
  const result = await f.supervisor.stop();
  assert.equal(result.stopCompletion?.phase, "owner-reconciliation");
  assert.deepEqual(released, ["op-1"]);
  assert.deepEqual(f.stored.slots.map(row => row.operationId), ["op-2", "op-3"]);
  assert.equal(f.mutations, 0);
});
