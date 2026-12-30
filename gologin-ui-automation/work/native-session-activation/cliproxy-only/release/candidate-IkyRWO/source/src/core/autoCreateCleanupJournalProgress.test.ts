import assert from "node:assert/strict";
import test from "node:test";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreatePersistedSlot, AutoCreateRegistry } from "./autoCreateTypes.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture() {
  const date = new Date(1000).toISOString();
  const owner: AutoCreatePersistedSlot = {
    slot: 1, operationId: "journal-owner", ownerGeneration: 19, ownerRevision: 1,
    profileId: "a".repeat(24), profileName: "synthetic-journal", networkMode: "noi",
    state: "WORKFLOW_ACTIVE", accountState: "consumed_success", loginAttempts: 1,
    proxyFailureCount: 0, workflowLeaseId: "journal-lease", workflowLeaseRevision: 2,
    workflowLeaseState: "terminal_success", createdAt: date, updatedAt: date
  };
  let disk: AutoCreateRegistry = { ...emptyAutoCreateRegistry(9, date),
    generation: 19, mode: "running", slots: [owner] };
  const entered = deferred(), release = deferred();
  let fail = false, saves = 0;
  const forbidden = async (): Promise<never> => { throw Error("Unexpected external operation"); };
  const deps: AutoCreateSupervisorDependencies = {
    now: () => 1000, schedule: () => null, clearSchedule() {},
    proxyPool: new AutoCreateProxyPool({ fetchCandidates: forbidden, probe: forbidden }),
    loadRegistry: async () => structuredClone(disk),
    saveRegistry: async next => { saves++; disk = structuredClone(next); return structuredClone(disk); },
    createProfile: forbidden, retryProfile: forbidden, rotateRunningProfile: forbidden,
    inspectProfile: forbidden, healthCheck: forbidden, stopOwnedProfile: forbidden,
    deleteProfileCache: forbidden,
    async commitSuccessCleanupIntent() {
      entered.resolve(); await release.promise;
      if (fail) throw Error("Synthetic journal unavailable");
    }
  };
  const supervisor: any = new AutoCreateSupervisor(deps);
  supervisor.registry = structuredClone(disk);
  supervisor.experimentalNoiMode = true;
  return { supervisor, owner, entered, release, get disk() { return disk; },
    get saves() { return saves; }, failJournal() { fail = true; } };
}

test("a pending success journal leaves unrelated registry writes able to progress", async () => {
  const f = fixture();
  const cleanup = f.supervisor.queueWorkflowCleanup(f.owner.profileId, f.owner.operationId, f.owner.workflowLeaseId);
  let wrote = false;
  await f.entered.promise;
  const other = f.supervisor.withStateWriter(async () => { wrote = true; });
  try {
    await turn();
    assert.equal(wrote, true, "external journal I/O must not own the global registry writer");
    assert.equal(f.saves, 0, "cleanup intent remains uncommitted until its journal succeeds");
  } finally { f.release.resolve(); await Promise.allSettled([cleanup, other]); }
  assert.equal(await cleanup, true);
  assert.equal(f.disk.slots[0]?.state, "CLEANUP_PENDING");
});

test("a journal reply cannot commit cleanup onto a replacement owner", async () => {
  const f = fixture();
  const cleanup = f.supervisor.queueWorkflowCleanup(f.owner.profileId, f.owner.operationId, f.owner.workflowLeaseId);
  await f.entered.promise;
  let replaced = false;
  const replacement = f.supervisor.withStateWriter(async () => {
    f.supervisor.registry.slots[0] = { ...f.owner, operationId: "replacement-owner", ownerRevision: 2 };
    replaced = true;
  });
  try { await turn(); assert.equal(replaced, true); }
  finally { f.release.resolve(); await Promise.allSettled([cleanup, replacement]); }
  assert.equal(await cleanup, false);
  assert.equal(f.supervisor.registry.slots[0].operationId, "replacement-owner");
  assert.equal(f.supervisor.registry.slots[0].state, "WORKFLOW_ACTIVE");
  assert.equal(f.saves, 0);
});

test("a failed success journal leaves the owner and cleanup authorization unchanged", async () => {
  const f = fixture(); f.failJournal();
  const cleanup = f.supervisor.queueWorkflowCleanup(f.owner.profileId, f.owner.operationId, f.owner.workflowLeaseId);
  const rejected = assert.rejects(cleanup, /Synthetic journal unavailable/);
  await f.entered.promise; f.release.resolve(); await rejected;
  assert.deepEqual(f.supervisor.registry.slots[0], f.owner);
  assert.equal(f.saves, 0);
});

test("retiring the run while journaling prevents a late cleanup commit", async () => {
  const f = fixture();
  const cleanup = f.supervisor.queueWorkflowCleanup(f.owner.profileId, f.owner.operationId, f.owner.workflowLeaseId);
  await f.entered.promise;
  f.supervisor.registry.mode = "stopped";
  f.supervisor.registry.generation++;
  f.release.resolve();
  assert.equal(await cleanup, false);
  assert.equal(f.saves, 0);
});

test("unrelated registry replacement does not invalidate an unchanged cleanup owner", async () => {
  const f = fixture();
  const cleanup = f.supervisor.queueWorkflowCleanup(f.owner.profileId, f.owner.operationId, f.owner.workflowLeaseId);
  await f.entered.promise;
  await f.supervisor.withStateWriter(async () => {
    f.supervisor.registry = structuredClone(f.supervisor.registry);
    f.supervisor.registry.slots.push({ ...f.owner, slot: 2, profileId: "b".repeat(24), operationId: "independent-owner" });
  });
  f.release.resolve();
  assert.equal(await cleanup, true);
  assert.equal(f.disk.slots[0]?.state, "CLEANUP_PENDING");
  assert.equal(f.disk.slots[1]?.operationId, "independent-owner");
});

test("workflow lease replacement during journaling rejects the stale cleanup intent", async () => {
  const f = fixture();
  const cleanup = f.supervisor.queueWorkflowCleanup(f.owner.profileId, f.owner.operationId, f.owner.workflowLeaseId);
  await f.entered.promise;
  await f.supervisor.withStateWriter(async () => {
    f.supervisor.registry.slots[0].workflowLeaseId = "replacement-lease";
    f.supervisor.registry.slots[0].workflowLeaseRevision++;
  });
  f.release.resolve();
  assert.equal(await cleanup, false);
  assert.equal(f.saves, 0);
});
