import assert from "node:assert/strict";
import test from "node:test";
import { AutoCreateSupervisor } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";

const request = { accountsText: "offline@example.invalid\tfixture-pass\tJBSWY3DPEHPK3PXP" };
function fixture(patch: Partial<AutoCreatePersistedSlot>) {
  const prior = emptyAutoCreateRegistry(1);
  prior.generation = 3;
  prior.slots.push({ slot: 1, operationId: "old", ownerGeneration: 3, state: "PROXY_POOL_LOADING",
    accountState: "reserved", loginAttempts: 0, proxyFailureCount: 0, createdAt: prior.updatedAt,
    updatedAt: prior.updatedAt, ...patch });
  const archives: typeof prior[] = [];
  const unexpected = async (): Promise<never> => { throw new Error("unexpected profile action"); };
  const supervisor = new AutoCreateSupervisor({
    createProfile: unexpected, retryProfile: unexpected, inspectProfile: unexpected,
    healthCheck: unexpected, rotateRunningProfile: unexpected, stopOwnedProfile: unexpected,
    deleteProfileCache: unexpected,
    async loadRegistry() { return structuredClone(prior); },
    async saveRegistry(next) { return structuredClone(next); },
    freshStartOnStart: true, discardClosedProfiles: true, schedule: () => 1, clearSchedule() {},
    async archivePreviousRun(next) { archives.push(next); },
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 1; } })
  });
  return { supervisor, archives, prior };
}

test("fresh Start archives only pre-Create reservations after restart", async () => {
  for (const state of ["ACCOUNT_QUEUED", "PROXY_POOL_LOADING", "PROXY_MEASURING", "PROXY_SELECTED"] as const) {
    const { supervisor, archives, prior } = fixture({ state, loginAttempts: state === "PROXY_SELECTED" ? 1 : 0 });
    const snapshot = await supervisor.start(request);
    assert.equal(snapshot.mode, "running");
    assert.equal(snapshot.reservedSlots, 0);
    assert.deepEqual(archives[0].slots, prior.slots);
  }
});

test("fresh Start preserves ambiguous effects and ownership", async () => {
  const patches: Partial<AutoCreatePersistedSlot>[] = [{ state: "CREATING" }, { state: "CREATE_INTENT" },
    { state: "CREATE_UNKNOWN" }, { profileName: "old" }, { profileId: "old" }, { accountCorrelationId: "old" },
    { workflowLeaseId: "old" }, { completionReceiptId: "old" }, { ownerGeneration: 2 }, { loginAttempts: 2 }];
  for (const patch of patches) {
    const { supervisor, archives } = fixture(patch);
    await assert.rejects(supervisor.start(request), /AC_START_OWNER_RECONCILE/);
    assert.equal(archives.length, 0);
  }
});
