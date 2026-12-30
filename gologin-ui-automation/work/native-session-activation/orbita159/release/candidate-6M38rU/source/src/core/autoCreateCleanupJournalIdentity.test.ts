import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import { createAutoCreateSuccessCleanupStore } from "./autoCreateSuccessCleanupStore.js";
import type { AutoCreatePersistedSlot, AutoCreateRegistry } from "./autoCreateTypes.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("same-owner completion enrichment during durable cleanup intent allows a fresh cleanup retry", async t => {
  const root = await mkdtemp(join(tmpdir(), "cleanup-identity-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createAutoCreateSuccessCleanupStore(root);
  const entered = deferred(), release = deferred();
  const at = new Date(1000).toISOString();
  const owner: AutoCreatePersistedSlot = { slot: 1, operationId: "synthetic-journal-owner", ownerGeneration: 19,
    ownerRevision: 1, profileId: "a".repeat(24), profileName: "synthetic-journal-profile", networkMode: "noi",
    noiStage: "LOGIN_DISPATCHED", state: "TERMINAL_SUCCESS", accountState: "login_pending",
    accountRuntimeId: "synthetic-runtime", accountCorrelationId: "synthetic-correlation", loginAttempts: 1,
    proxyFailureCount: 0, workflowLeaseId: "synthetic-lease", workflowLeaseRevision: 2,
    workflowLeaseState: "terminal_success", noiProcessIdentity: "123:638000000000000000",
    localProfileDirectory: "C:/synthetic/profile", createdAt: at, updatedAt: at };
  let disk = JSON.stringify({ ...emptyAutoCreateRegistry(9, at), generation: 19, mode: "running", slots: [owner] });
  let journalWrites = 0, finalizations = 0;
  const forbidden = async (): Promise<never> => { throw Error("Unexpected external operation"); };
  const deps: AutoCreateSupervisorDependencies = {
    now: () => 1000, schedule: () => null, clearSchedule() {},
    proxyPool: new AutoCreateProxyPool({ fetchCandidates: forbidden, probe: forbidden }),
    loadRegistry: async () => JSON.parse(disk),
    saveRegistry: async next => { disk = JSON.stringify(next); return JSON.parse(disk); },
    controlStore: {
      async ensureCommitted() {}, async pendingCompletions() { return []; },
      async readWorkflowLease() { return null; }, async recordWorkflowLease(value) { return value; },
      async acceptCompletion(value) { return value; }, async markCompletion() {}
    },
    createProfile: forbidden, retryProfile: forbidden, rotateRunningProfile: forbidden,
    inspectProfile: forbidden, healthCheck: forbidden, stopOwnedProfile: forbidden, deleteProfileCache: forbidden,
    async finalizeAccount() { finalizations++; return { receiptId: "synthetic-finalization" }; },
    async commitSuccessCleanupIntent(slot) {
      await store.commitIntentWithPhysicalEnrichment(slot);
      if (++journalWrites === 1) { entered.resolve(); await release.promise; }
    }
  };
  const supervisor: any = new AutoCreateSupervisor(deps);
  supervisor.registry = JSON.parse(disk);
  supervisor.experimentalNoiMode = true;
  const account = { correlationId: "synthetic-runtime", state: "login_pending", attempts: 1,
    account: { username: "synthetic@example.invalid", password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  const expectedOwner = supervisor.captureFinalizationOwner(owner.profileId, owner.profileName, account.account.username);
  assert.ok(expectedOwner, "production finalizer captures an exact account/attempt owner");
  const cleanup = supervisor.queueWorkflowCleanup(owner.profileId, owner.operationId, owner.workflowLeaseId, expectedOwner);
  await entered.promise;
  try {
    // Exercise the real completion acceptance/reduction path. A delayed callback
    // adds process metadata; it does not replace operation, account or attempt.
    await supervisor.acceptCompletedLogin(owner, account, { name: owner.profileName, profileId: owner.profileId,
      proxyEndpoint: "", accountCorrelationId: owner.accountCorrelationId, accountJobId: owner.operationId,
      localProfileDirectory: owner.localProfileDirectory, browserProcessIdentity: owner.noiProcessIdentity },
    { login: "success" }, 1);
    await supervisor.applyCompletedLogins(supervisor.controller.signal, 19);
    const enriched: AutoCreateRegistry = JSON.parse(disk);
    assert.equal(enriched.slots[0]?.browserProcessIdentity, owner.noiProcessIdentity);
    assert.equal(enriched.slots[0]?.state, "TERMINAL_SUCCESS");
    assert.equal(enriched.slots[0]?.completionReceiptId, "synthetic-finalization");
    assert.equal(supervisor.retainsFinalizationOwner(expectedOwner), true);
    assert.equal(finalizations, 1);
    const file = (await readdir(root)).find(name => name.endsWith(".json"))!;
    const oldIntent = JSON.parse(await readFile(join(root, file), "utf8"));
    assert.equal(oldIntent.dispatch, "intent");
    assert.equal(oldIntent.identity.browserProcessIdentity, null);
  } finally { release.resolve(); }
  assert.equal(await cleanup, false, "stale full-slot witness must not commit cleanup");
  // Production retries this same captured finalization owner. An unclaimed
  // journal must not strand this exact owner after harmless metadata enrichment.
  const restarted: any = new AutoCreateSupervisor(deps);
  restarted.experimentalNoiMode = true;
  restarted.accounts.set(account.correlationId, account);
  await restarted.status();
  assert.equal(restarted.retainsFinalizationOwner(expectedOwner), true);
  assert.equal(await restarted.queueWorkflowCleanup(owner.profileId, owner.operationId, owner.workflowLeaseId, expectedOwner), true);
  const queued: AutoCreateRegistry = JSON.parse(disk);
  assert.equal(queued.slots[0]?.state, "CLEANUP_PENDING");
  let receiverEffects = 0;
  if (await createAutoCreateSuccessCleanupStore(root).claimDispatch(queued.slots[0]!)) receiverEffects++;
  if (await createAutoCreateSuccessCleanupStore(root).claimDispatch(queued.slots[0]!)) receiverEffects++;
  assert.equal(receiverEffects, 1, "restart and duplicate claim allow only one receiver effect");
});

const journalOwner = (): AutoCreatePersistedSlot => ({ slot: 1, operationId: "synthetic-enrichment-owner", ownerGeneration: 19,
  ownerRevision: 1, profileId: "a".repeat(24), profileName: "synthetic-profile", networkMode: "noi",
  state: "CLEANUP_PENDING", accountRuntimeId: "synthetic-runtime", accountCorrelationId: "synthetic-account",
  loginAttempts: 1, proxyFailureCount: 0, closeIntentId: "synthetic-close", closeReason: "terminal_success",
  createdAt: new Date(1000).toISOString(), updatedAt: new Date(1000).toISOString() });

async function journalFixture(t: { after(fn: () => Promise<unknown>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "cleanup-enrichment-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, store: createAutoCreateSuccessCleanupStore(directory),
    async read() {
      const file = (await readdir(directory)).find(name => name.endsWith(".json"))!;
      return JSON.parse(await readFile(join(directory, file), "utf8"));
    } };
}

test("physical enrichment survives lost write acknowledgement and restart without duplicate dispatch", async t => {
  const f = await journalFixture(t), owner = journalOwner();
  await f.store.commitIntent(owner);
  const enriched = { ...owner, localProfileDirectory: "C:/synthetic/profile", browserProcessIdentity: "123:638000000000000000",
    noiProcessIdentity: "123:638000000000000000" };
  await assert.rejects(async () => {
    await f.store.commitIntentWithPhysicalEnrichment(enriched);
    throw Error("Synthetic acknowledgement lost after durable write");
  }, /acknowledgement lost/);
  const restarted = createAutoCreateSuccessCleanupStore(f.directory);
  await restarted.commitIntentWithPhysicalEnrichment(enriched);
  let effects = 0;
  if (await restarted.claimDispatch(enriched)) effects++;
  await restarted.commitIntentWithPhysicalEnrichment(enriched);
  if (await createAutoCreateSuccessCleanupStore(f.directory).claimDispatch(enriched)) effects++;
  assert.equal(effects, 1);
  assert.equal((await f.read()).dispatch, "may_have_run");
});

test("enrichment never changes stable owner, account, attempt or close intent fields", async t => {
  const f = await journalFixture(t), owner = journalOwner();
  await f.store.commitIntent(owner);
  for (const change of [{ profileId: "b".repeat(24) }, { profileName: "synthetic-other" }, { slot: 2 },
    { accountRuntimeId: "other-runtime" }, { accountCorrelationId: "other-account" }, { loginAttempts: 2 },
    { closeIntentId: "other-close" }]) {
    await assert.rejects(f.store.commitIntentWithPhysicalEnrichment({ ...owner, ...change,
      browserProcessIdentity: "123:638000000000000000" }), /invalid/);
  }
  assert.equal((await f.read()).identity.browserProcessIdentity, null);
  assert.equal(await f.store.claimDispatch(owner), true);
});

test("known physical identities cannot be changed or erased through enrichment", async t => {
  const f = await journalFixture(t);
  const owner = { ...journalOwner(), localProfileDirectory: "C:/synthetic/profile",
    browserProcessIdentity: "123:638000000000000000", noiProcessIdentity: "123:638000000000000000" };
  await f.store.commitIntent(owner);
  for (const key of ["localProfileDirectory", "browserProcessIdentity", "noiProcessIdentity"] as const) {
    await assert.rejects(f.store.commitIntentWithPhysicalEnrichment({ ...owner, [key]: undefined }), /invalid/);
    await assert.rejects(f.store.commitIntentWithPhysicalEnrichment({ ...owner, [key]: "replacement" }), /invalid/);
  }
  assert.equal(await f.store.claimDispatch(owner), true);
});

for (const claimMode of ["legacy", "owned"] as const) {
  test(`${claimMode} uncertain dispatch rejects enrichment even when receiver never ran`, async t => {
    const f = await journalFixture(t), owner = journalOwner();
    await f.store.commitIntent(owner);
    if (claimMode === "legacy") assert.equal(await f.store.claimDispatch(owner), true);
    else assert.ok(await f.store.claimStop(owner));
    const before = await f.read();
    await assert.rejects(createAutoCreateSuccessCleanupStore(f.directory).commitIntentWithPhysicalEnrichment({ ...owner,
      browserProcessIdentity: "123:638000000000000000" }), /invalid/);
    assert.deepEqual(await f.read(), before);
    assert.equal(await f.store.claimDispatch(owner), false);
  });
}

test("competing physical amendments retain one exact identity and permit one receiver effect", async t => {
  const f = await journalFixture(t), owner = journalOwner();
  await f.store.commitIntent(owner);
  const candidates = [123, 456].map(pid => ({ ...owner, browserProcessIdentity: `${pid}:638000000000000000` }));
  const results = await Promise.allSettled(candidates.map(value =>
    createAutoCreateSuccessCleanupStore(f.directory).commitIntentWithPhysicalEnrichment(value)));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const winner = candidates[results.findIndex(result => result.status === "fulfilled")]!;
  const loser = candidates.find(value => value !== winner)!;
  await assert.rejects(f.store.claimDispatch(loser), /invalid/);
  let effects = 0;
  const claims = await Promise.all(Array.from({ length: 4 }, async () => {
    if (await createAutoCreateSuccessCleanupStore(f.directory).claimDispatch(winner)) effects++;
  }));
  assert.equal(claims.length, 4); assert.equal(effects, 1);
});

test("a claim racing physical amendment cannot authorize both identities", async t => {
  const f = await journalFixture(t), owner = journalOwner();
  await f.store.commitIntent(owner);
  const enriched = { ...owner, browserProcessIdentity: "123:638000000000000000" };
  const result = await Promise.allSettled([
    createAutoCreateSuccessCleanupStore(f.directory).claimDispatch(owner),
    createAutoCreateSuccessCleanupStore(f.directory).commitIntentWithPhysicalEnrichment(enriched)
  ]);
  const current = await f.read();
  if (current.dispatch === "may_have_run") {
    assert.equal(result[0].status, "fulfilled"); assert.equal(result[1].status, "rejected");
    assert.equal(current.identity.browserProcessIdentity, null);
    assert.equal(await f.store.claimDispatch(owner), false);
    await assert.rejects(f.store.claimDispatch(enriched), /invalid/);
  } else {
    assert.equal(result[0].status, "rejected"); assert.equal(result[1].status, "fulfilled");
    assert.equal(current.identity.browserProcessIdentity, enriched.browserProcessIdentity);
    assert.equal(await f.store.claimDispatch(enriched), true);
    await assert.rejects(f.store.claimDispatch(owner), /invalid/);
  }
});

test("different operation or generation has no authority over the old journal", async t => {
  const f = await journalFixture(t), owner = journalOwner();
  await f.store.commitIntent(owner);
  const before = await f.read();
  for (const change of [{ operationId: "new-operation" }, { ownerGeneration: 20 }]) {
    await assert.rejects(f.store.claimDispatch({ ...owner, ...change }), /missing/);
    assert.deepEqual(await f.read(), before);
  }
});
