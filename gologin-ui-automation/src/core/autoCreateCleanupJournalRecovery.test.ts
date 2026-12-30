import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { createProductionStopAdapter } from "./autoCreateProduction.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import { createAutoCreateSuccessCleanupStore } from "./autoCreateSuccessCleanupStore.js";
import type { AutoCreatePersistedSlot, AutoCreateRegistry } from "./autoCreateTypes.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cleanup-recovery-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createAutoCreateSuccessCleanupStore(directory);
  const at = new Date(1000).toISOString();
  const owner: AutoCreatePersistedSlot = { slot: 1, operationId: "synthetic-recovery-owner", ownerGeneration: 19,
    ownerRevision: 1, profileId: "a".repeat(24), profileName: "synthetic-recovery-profile", networkMode: "noi",
    noiStage: "LOGIN_DISPATCHED", state: "TERMINAL_SUCCESS", accountState: "consumed_success",
    accountRuntimeId: "synthetic-runtime", accountCorrelationId: "synthetic-correlation", loginAttempts: 1,
    proxyFailureCount: 0, workflowLeaseId: "synthetic-lease", workflowLeaseRevision: 2,
    workflowLeaseState: "terminal_success", createdAt: at, updatedAt: at };
  const proof = { noiProcessIdentity: "123:638000000000000000", localProfileDirectory: "C:/synthetic/profile" };
  let disk = JSON.stringify({ ...emptyAutoCreateRegistry(9, at), generation: 19, mode: "running", slots: [owner] });
  const receiver = { running: true, stops: 0, adapterCalls: 0 };
  const stages: string[] = [];
  const forbidden = async (): Promise<never> => { throw Error("Unexpected external operation"); };
  const snapshot = () => {
    const text = owner.profileName + "\n" + (receiver.running ? "Stop" : "Run");
    return { connected: true, renderedText: text, rowText: text, cellTexts: [], html: owner.profileId };
  };
  const button = {
    filter: () => button, count: async () => 1,
    evaluate: async (_fn: unknown, args: unknown) => {
      assert.deepEqual(args, { name: owner.profileName, id: owner.profileId });
      receiver.stops++; receiver.running = false; return true;
    }
  };
  const rows = {
    first: () => rows, nth: () => rows, waitFor: async () => {},
    evaluateAll: async () => [{ index: 0, snapshot: snapshot() }],
    evaluate: async () => snapshot(), getByRole: () => button
  };
  const page = { url: () => "https://synthetic.invalid/#/profileList",
    locator: (selector: string) => selector === "div.gologin-table-row" ? rows : { count: async () => 0 },
    waitForFunction: async () => {} } as unknown as Page;
  const stop = createProductionStopAdapter({
    logger: { async write(entry) { stages.push((entry.details as { stage: string }).stage); } },
    checks: (slot, _signal, active) => ({
      async verifyProcess() {
        return active() && receiver.running && slot.noiProcessIdentity === proof.noiProcessIdentity
          && slot.localProfileDirectory === proof.localProfileDirectory;
      },
      async verifyAbsent() { return active() && !receiver.running; }
    }),
    getPage: async () => page,
    withGoLoginUi: (_operation, signal, run) => run(signal), successCleanupStore: open(), timeoutMs: 100
  });
  const deps: AutoCreateSupervisorDependencies = {
    now: () => 1000, schedule: () => null, clearSchedule() {},
    proxyPool: new AutoCreateProxyPool({ fetchCandidates: forbidden, probe: forbidden }),
    loadRegistry: async () => JSON.parse(disk),
    saveRegistry: async next => { disk = JSON.stringify(next); return JSON.parse(disk); },
    createProfile: forbidden, retryProfile: forbidden, rotateRunningProfile: forbidden,
    inspectProfile: forbidden, healthCheck: forbidden, deleteProfileCache: forbidden,
    async inspectPhysicalProfile() { return receiver.running ? "running" : "stopped"; },
    async recoverNoiCleanupProcess() { return proof; },
    async stopOwnedProfile(...args) { receiver.adapterCalls++; await stop(...args); },
    commitSuccessCleanupIntent: slot => open().commitIntentWithPhysicalEnrichment(slot)
  };
  const make = () => {
    const instance: any = new AutoCreateSupervisor(deps);
    instance.registry = JSON.parse(disk); instance.experimentalNoiMode = true;
    instance.accounts.set("synthetic-runtime", { correlationId: "synthetic-runtime", state: "consumed_success", attempts: 1,
      account: { username: "synthetic@example.invalid", password: "", totpSecret: "" } });
    return instance;
  };
  const supervisor = make();
  const expectedOwner = supervisor.captureFinalizationOwner(owner.profileId, owner.profileName, "synthetic@example.invalid");
  assert.ok(expectedOwner);
  assert.equal(await supervisor.queueWorkflowCleanup(owner.profileId, owner.operationId, owner.workflowLeaseId, expectedOwner), true);
  const reconcile = async (instance = supervisor, signal = instance.controller.signal) => {
    const current = instance.registry.slots[0];
    if (current) await instance.reconcileNoiCleanup(structuredClone(current), signal, 19);
  };
  return { supervisor, owner, proof, deps, receiver, stages, make, open, reconcile,
    saved: (): AutoCreateRegistry => JSON.parse(disk),
    async journal() {
      const file = (await readdir(directory)).find(name => name.endsWith(".json"))!;
      return JSON.parse(await readFile(join(directory, file), "utf8"));
    } };
}

test("recovered success cleanup identity reaches the real Stop adapter and receiver once", async t => {
  const f = await fixture(t);
  assert.equal((await f.journal()).identity.noiProcessIdentity, null);
  await f.reconcile();
  assert.equal(f.saved().slots[0]?.noiProcessIdentity, f.proof.noiProcessIdentity);
  assert.equal(f.receiver.stops, 0);
  await f.reconcile();
  assert.equal(f.receiver.stops, 1);
  assert.equal(f.receiver.running, false);
  assert.equal(f.saved().slots.length, 0);
  assert.equal((await f.journal()).dispatch, "may_have_run");
  await f.reconcile(f.make());
  assert.equal(f.receiver.stops, 1);
});

test("restart after physical recovery refreshes the durable intent before dispatch", async t => {
  const f = await fixture(t);
  await f.reconcile();
  const restarted = f.make();
  await f.reconcile(restarted);
  assert.equal(f.receiver.stops, 1);
  assert.equal(f.saved().slots.length, 0);
  assert.equal((await f.journal()).identity.noiProcessIdentity, f.proof.noiProcessIdentity);
});

for (const failure of ["before write", "after write"] as const) {
  test(`journal failure ${failure} leaves recovered cleanup retryable before dispatch`, async t => {
    const f = await fixture(t); await f.reconcile();
    const commit = f.deps.commitSuccessCleanupIntent!;
    f.deps.commitSuccessCleanupIntent = async slot => {
      if (failure === "after write") await commit(slot);
      throw Error("Synthetic journal failure");
    };
    await assert.rejects(f.reconcile(), /Synthetic journal failure/);
    assert.equal(f.receiver.stops, 0);
    assert.equal(f.receiver.adapterCalls, 0);
    assert.equal(f.saved().slots[0]?.noiCloseDispatch, undefined);
    assert.equal(f.saved().slots[0]?.state, "CLEANUP_PENDING");
    assert.equal((await f.journal()).dispatch, "intent");
    f.deps.commitSuccessCleanupIntent = commit;
    await f.reconcile(f.make());
    assert.equal(f.receiver.stops, 1);
    assert.equal(f.saved().slots.length, 0);
  });
}

for (const boundary of ["owner", "generation", "cancel", "stop"] as const) {
  test(`${boundary} change during cleanup journal acknowledgement cannot dispatch Stop`, async t => {
    const f = await fixture(t); await f.reconcile();
    const entered = deferred(), release = deferred();
    const commit = f.deps.commitSuccessCleanupIntent!;
    f.deps.commitSuccessCleanupIntent = async slot => { await commit(slot); entered.resolve(); await release.promise; };
    const controller = new AbortController();
    const task = f.reconcile(f.supervisor, controller.signal);
    await entered.promise;
    let writerProgressed = false;
    const mutate = f.supervisor.withStateWriter(async () => {
      writerProgressed = true;
      if (boundary === "owner") f.supervisor.registry.slots[0].operationId = "synthetic-replacement";
      if (boundary === "generation") f.supervisor.registry.generation++;
      if (boundary === "cancel") controller.abort();
      if (boundary === "stop") f.supervisor.stopRequested = true;
    });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(writerProgressed, true, "journal I/O cannot hold the global registry writer");
    } finally { release.resolve(); await Promise.all([task, mutate]); }
    assert.equal(f.receiver.stops, 0);
    assert.equal(f.receiver.adapterCalls, 0);
    assert.equal(f.saved().slots[0]?.noiCloseDispatch, undefined);
    assert.equal((await f.journal()).dispatch, "intent");
  });
}

test("recovered identity cannot overwrite a claimed journal or dispatch an ambiguous Stop", async t => {
  const f = await fixture(t);
  const old = f.saved().slots[0]!;
  assert.ok(await f.open().claimStop(old));
  const claimed = await f.journal();
  await f.reconcile();
  await assert.rejects(f.reconcile(), /invalid/);
  assert.equal(f.receiver.stops, 0);
  assert.equal(f.receiver.adapterCalls, 0);
  assert.equal(f.saved().slots[0]?.noiCloseDispatch, undefined);
  assert.deepEqual(await f.journal(), claimed);
  await assert.rejects(f.reconcile(f.make()), /invalid/);
  assert.equal(f.receiver.stops, 0);
});

test("two reconciliation paths after recovery dispatch one physical Stop", async t => {
  const f = await fixture(t); await f.reconcile();
  await Promise.all([f.reconcile(), f.reconcile()]);
  assert.equal(f.receiver.stops, 1);
  assert.equal(f.saved().slots.length, 0);
  assert.equal((await f.journal()).dispatch, "may_have_run");
});

test("an exact already claimed recovered identity never replays Stop across restart", async t => {
  const f = await fixture(t); await f.reconcile();
  const recovered = f.saved().slots[0]!;
  await f.open().commitIntentWithPhysicalEnrichment(recovered);
  assert.ok(await f.open().claimStop(recovered));
  await f.reconcile();
  assert.equal(f.receiver.stops, 0);
  assert.equal(f.saved().slots[0]?.noiCloseDispatch, "may_have_run");
  const calls = f.receiver.adapterCalls;
  await f.reconcile(f.make());
  assert.equal(f.receiver.stops, 0);
  assert.equal(f.receiver.adapterCalls, calls);
  assert.equal((await f.journal()).dispatch, "may_have_run");
});
