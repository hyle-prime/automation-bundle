import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import { createAutoCreateSuccessCleanupStore } from "./autoCreateSuccessCleanupStore.js";
import { createAutoCreateControlStore } from "./autoCreateControlStore.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(ok => { resolve = ok; });
  return { promise, resolve };
}

async function fixture(t: { after(fn: () => Promise<unknown>): void }, overrides: Partial<AutoCreateSupervisorDependencies> = {}) {
  const root = await mkdtemp(join(tmpdir(), "success-lifecycle-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const journal = createAutoCreateSuccessCleanupStore(root);
  const date = new Date(0).toISOString();
  let stored = emptyAutoCreateRegistry(9, date);
  stored.mode = "running"; stored.generation = 1;
  stored.slots = [{ slot: 1, operationId: "synthetic-success-operation", ownerGeneration: 1, ownerRevision: 3,
    profileId: "a".repeat(24), profileName: "synthetic-success-profile", state: "RUNNING", networkMode: "noi",
    accountRuntimeId: "synthetic-runtime", accountCorrelationId: "synthetic-correlation",
    createdAt: date, updatedAt: date, loginAttempts: 1, proxyFailureCount: 0 }];
  const sequence: string[] = [];
  let stops = 0, failSave = false;
  const deps: AutoCreateSupervisorDependencies = {
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { throw Error("No network"); }, async probe() { throw Error("No network"); } }),
    async createProfile() { throw Error("No Create"); }, async retryProfile() { throw Error("No Retry"); },
    async inspectProfile() { return "unknown"; }, async inspectPhysicalProfile() { return "unknown"; },
    async healthCheck() { return null; }, async rotateRunningProfile() { throw Error("No Rotate"); },
    async stopOwnedProfile() { stops++; }, async deleteProfileCache() { throw Error("No Delete"); },
    async loadRegistry() { return structuredClone(stored); },
    async saveRegistry(next) {
      if (failSave) throw Error("synthetic registry failure");
      sequence.push("registry"); stored = structuredClone(next); return next;
    },
    async commitSuccessCleanupIntent(owner) { await journal.commitIntent(owner); sequence.push("journal"); },
    now: () => 0, schedule: () => null, clearSchedule() {}, ...overrides
  };
  await deps.controlStore?.ensureCommitted();
  const supervisor = new AutoCreateSupervisor(deps);
  await supervisor.status();
  const internal = supervisor as any;
  internal.accounts.set("synthetic-runtime", { correlationId: "synthetic-runtime", state: "consumed_success", attempts: 1,
    account: { username: "synthetic@example.invalid", password: "", totpSecret: "" } });
  return { supervisor, internal, deps, sequence, journal, root, get stops() { return stops; },
    set failSave(value: boolean) { failSave = value; },
    get row(): AutoCreatePersistedSlot { return internal.registry.slots[0]; }, get stored() { return stored; },
    capture() { return supervisor.captureFinalizationOwner("a".repeat(24), "synthetic-success-profile", "synthetic@example.invalid")!; } };
}

test("legacy saved success commits owner journal before cleanup registry and queues once without Stop", async t => {
  const f = await fixture(t);
  const owner = f.capture();
  assert.ok(owner);
  assert.equal(f.supervisor.retainsFinalizationOwner(owner), true);
  assert.equal(await f.supervisor.queueSavedSuccessCleanup(owner), true);
  assert.deepEqual(f.sequence, ["journal", "registry"]);
  assert.equal(f.row.state, "CLEANUP_PENDING");
  assert.equal(f.stored.slots[0]?.closeReason, "terminal_success");
  assert.ok(f.stored.slots[0]?.closeIntentId);
  assert.equal(f.row.workflowLeaseId, undefined);
  assert.equal(f.stops, 0);
  assert.equal(await f.supervisor.queueSavedSuccessCleanup(owner), true);
  assert.deepEqual(f.sequence, ["journal", "registry"]);
  // A new journal instance can observe the committed intent without any RAM fixture.
  assert.equal(await createAutoCreateSuccessCleanupStore(f.root).claimDispatch(f.stored.slots[0]!), true);
  assert.equal(f.stops, 0);
});

test("legacy success journal failure preserves owner without registry transition or Stop", async t => {
  const f = await fixture(t, { async commitSuccessCleanupIntent() { throw Error("synthetic disk failure"); } });
  const before = structuredClone(f.row);
  await assert.rejects(f.supervisor.queueSavedSuccessCleanup(f.capture()), /synthetic disk failure/);
  assert.deepEqual(f.row, before);
  assert.deepEqual(f.stored.slots[0], before);
  assert.deepEqual(f.sequence, []);
  assert.equal(f.stops, 0);
});

test("legacy cleanup registry failure rolls RAM back and retains durable intent for safe retry", async t => {
  const f = await fixture(t);
  const before = structuredClone(f.row);
  f.failSave = true;
  await assert.rejects(f.supervisor.queueSavedSuccessCleanup(f.capture()), /synthetic registry failure/);
  assert.deepEqual(f.row, before);
  assert.deepEqual(f.stored.slots[0], before);
  assert.equal(f.stops, 0);
  f.failSave = false;
  assert.equal(await f.supervisor.queueSavedSuccessCleanup(f.capture()), true);
  assert.equal(f.stops, 0);
});

test("legacy success rejects every replaced owner token", async t => {
  for (const change of [{ operationId: "replacement" }, { profileId: "b".repeat(24) },
    { profileName: "replacement" }, { accountCorrelationId: "replacement" },
    { accountRuntimeId: "replacement" }, { loginAttempts: 2 }, { ownerGeneration: 2 }]) {
    const f = await fixture(t);
    const owner = f.capture();
    Object.assign(f.row, change);
    const before = structuredClone(f.row);
    assert.equal(f.supervisor.retainsFinalizationOwner(owner), false);
    assert.equal(await f.supervisor.queueSavedSuccessCleanup(owner), false);
    assert.deepEqual(f.row, before);
    assert.deepEqual(f.sequence, []);
    assert.equal(f.stops, 0);
  }
});

test("Stop and generation replacement during journal await cannot mutate a later owner", async t => {
  for (const cancellation of ["stop", "generation", "operation"]) {
    const entered = deferred(), gate = deferred();
    const f = await fixture(t, { async commitSuccessCleanupIntent() { entered.resolve(); await gate.promise; } });
    const operation = f.supervisor.queueSavedSuccessCleanup(f.capture());
    await entered.promise;
    if (cancellation === "stop") f.internal.stopRequested = true;
    else if (cancellation === "generation") f.internal.registry.generation++;
    else f.row.operationId = "replacement";
    const before = structuredClone(f.row);
    gate.resolve();
    assert.equal(await operation, false);
    assert.deepEqual(f.row, before);
    assert.deepEqual(f.sequence, []);
    assert.equal(f.stops, 0);
  }
});

test("storeless owner with partial or complete lease metadata cannot use legacy cleanup", async t => {
  for (const metadata of [{ workflowLeaseId: "synthetic-lease" }, { workflowLeaseRevision: 1 },
    { workflowLeaseState: "active" as const }]) {
    const f = await fixture(t);
    Object.assign(f.row, metadata);
    assert.equal(await f.supervisor.queueSavedSuccessCleanup(f.capture()), false);
    assert.deepEqual(f.sequence, []);
    assert.equal(f.stops, 0);
  }
});

test("missing account correlation, account mapping or wrong account cannot capture finalizer authority", async t => {
  const f = await fixture(t);
  assert.equal(f.supervisor.captureFinalizationOwner("a".repeat(24), "synthetic-success-profile", "other@example.invalid"), undefined);
  f.row.accountCorrelationId = undefined;
  assert.equal(f.capture(), undefined);
  f.row.accountCorrelationId = "synthetic-correlation";
  f.internal.accounts.clear();
  assert.equal(f.capture(), undefined);
});

test("V2 terminal notification with captured old owner rejects same-profile replacement", async t => {
  const controlStore = createAutoCreateControlStore(null);
  const f = await fixture(t, { controlStore });
  const owner = f.capture();
  f.row.operationId = "replacement-operation";
  const before = structuredClone(f.row);
  assert.equal(await f.supervisor.markWorkflowTerminal(owner.profileId!, true, "synthetic-receipt", owner), null);
  assert.deepEqual(f.row, before);
  assert.equal(await controlStore.readWorkflowLease("replacement-operation"), null);
  assert.equal(f.stops, 0);
});

test("V2 terminal notification revalidates captured owner after delayed lease persistence", async t => {
  const base = createAutoCreateControlStore(null);
  const entered = deferred(), gate = deferred();
  const controlStore = { ...base, async recordWorkflowLease(lease: Parameters<typeof base.recordWorkflowLease>[0]) {
    entered.resolve(); await gate.promise; return base.recordWorkflowLease(lease);
  } };
  const f = await fixture(t, { controlStore });
  const owner = f.capture();
  const terminal = f.supervisor.markWorkflowTerminal(owner.profileId!, true, "synthetic-receipt", owner);
  await entered.promise;
  // Models independent cancellation/replacement while persistent IO is pending.
  f.internal.registry.slots[0] = { ...f.row, operationId: "replacement-operation", accountCorrelationId: "replacement-account" };
  const before = structuredClone(f.row);
  gate.resolve();
  assert.equal(await terminal, null);
  assert.deepEqual(f.row, before);
  assert.equal(await base.readWorkflowLease("replacement-operation"), null);
  assert.equal(f.stops, 0);
});

test("callback before normal Create binding recovers only exact owner and returns bound finalizer token", async t => {
  let recovered: AutoCreatePersistedSlot | undefined;
  const f = await fixture(t, { async recoverCreatedProfile(owner) {
    recovered = structuredClone(owner);
    return { status: "confirmed", profileId: "a".repeat(24), name: "synthetic-success-profile" };
  } });
  f.row.state = "CREATING"; f.row.profileId = undefined;
  const attempt = f.supervisor.captureOperationOwner(f.row.operationId)!;
  assert.ok(attempt);
  assert.equal(attempt.profileId, undefined);
  const token = await f.supervisor.prepareFinalizationOwner("a".repeat(24), "synthetic-success-profile", "synthetic@example.invalid", attempt);
  assert.equal(recovered?.operationId, attempt.operationId);
  assert.equal(token?.profileId, "a".repeat(24));
  assert.equal(token?.operationId, attempt.operationId);
  assert.equal(token?.loginAttempts, attempt.loginAttempts);
  assert.equal(f.row.state, "STARTING");
  assert.equal(f.stored.slots[0]?.profileId, "a".repeat(24));
  assert.equal(f.stops, 0);
});

test("wrong recovery profile identity does not bind or authorize finalization", async t => {
  for (const proof of [{ profileId: "b".repeat(24), name: "synthetic-success-profile" },
    { profileId: "a".repeat(24), name: "different-profile" }]) {
    const f = await fixture(t, { async recoverCreatedProfile() { return { status: "confirmed", ...proof }; } });
    f.row.state = "CREATING"; f.row.profileId = undefined;
    const before = structuredClone(f.row);
    const attempt = f.supervisor.captureOperationOwner(f.row.operationId)!;
    assert.equal(await f.supervisor.prepareFinalizationOwner("a".repeat(24), "synthetic-success-profile", "synthetic@example.invalid", attempt), undefined);
    assert.deepEqual(f.row, before);
    assert.deepEqual(f.sequence, []);
  }
});

test("callback for another profile name cannot bind a different candidate under the original attempt token", async t => {
  let probes = 0;
  const f = await fixture(t, { async recoverCreatedProfile(owner) {
    probes++;
    return { status: "confirmed", profileId: "b".repeat(24), name: owner.profileName! };
  } });
  f.row.state = "CREATING"; f.row.profileId = undefined;
  const attempt = f.supervisor.captureOperationOwner(f.row.operationId)!;
  f.internal.registry.slots.push({ ...f.row, slot: 2, operationId: "other-operation",
    accountRuntimeId: "other-runtime", accountCorrelationId: "other-correlation", profileName: "other-profile" });
  const before = structuredClone(f.internal.registry.slots);
  assert.equal(await f.supervisor.prepareFinalizationOwner("b".repeat(24), "other-profile", "synthetic@example.invalid", attempt), undefined);
  assert.deepEqual(f.internal.registry.slots, before);
  assert.equal(probes, 0);
  assert.deepEqual(f.sequence, []);
});

test("wrong operation or account callback before binding cannot mutate a valid Create owner", async t => {
  for (const mismatch of ["operation", "email"]) {
    let probes = 0;
    const f = await fixture(t, { async recoverCreatedProfile() {
      probes++; return { status: "confirmed", profileId: "a".repeat(24), name: "synthetic-success-profile" };
    } });
    f.row.state = "CREATING"; f.row.profileId = undefined;
    const before = structuredClone(f.row);
    const attempt = f.supervisor.captureOperationOwner(f.row.operationId)!;
    if (mismatch === "operation") attempt.operationId = "wrong-operation";
    const email = mismatch === "email" ? "wrong@example.invalid" : "synthetic@example.invalid";
    assert.equal(await f.supervisor.prepareFinalizationOwner("a".repeat(24), "synthetic-success-profile", email, attempt), undefined);
    assert.deepEqual(f.row, before);
    assert.equal(probes, 0);
    assert.deepEqual(f.sequence, []);
  }
});

test("replacement attempt, generation and Stop during Create recovery cannot persist a stale binding", async t => {
  for (const replacement of ["attempt", "generation", "stop", "operation", "correlation"]) {
    const entered = deferred(), gate = deferred();
    const f = await fixture(t, { async recoverCreatedProfile() {
      entered.resolve(); await gate.promise;
      return { status: "confirmed", profileId: "a".repeat(24), name: "synthetic-success-profile" };
    } });
    f.row.state = "CREATING"; f.row.profileId = undefined;
    const attempt = f.supervisor.captureOperationOwner(f.row.operationId)!;
    const pending = f.supervisor.prepareFinalizationOwner("a".repeat(24), "synthetic-success-profile", "synthetic@example.invalid", attempt);
    await entered.promise;
    if (replacement === "attempt") f.row.loginAttempts++;
    else if (replacement === "generation") f.internal.registry.generation++;
    else if (replacement === "stop") f.internal.stopRequested = true;
    else if (replacement === "correlation") f.row.accountCorrelationId = "replacement-correlation";
    else f.row.operationId = "replacement-operation";
    const before = structuredClone(f.row);
    gate.resolve();
    assert.equal(await pending, undefined, replacement);
    assert.deepEqual(f.row, before, replacement);
    assert.deepEqual(f.sequence, [], replacement);
    assert.equal(f.stops, 0);
  }
});

test("legacy success flows from durable queue through exact fake Stop to fresh absence and capacity release once", async t => {
  let physical: "running" | "stopped" = "running", probes = 0;
  const effects: Array<{ operationId: string; profileId: string | undefined }> = [];
  let journal: ReturnType<typeof createAutoCreateSuccessCleanupStore>;
  const f = await fixture(t, {
    async inspectPhysicalProfile() { probes++; return physical; },
    async stopOwnedProfile(owner, _signal, shouldMutate) {
      assert.equal(shouldMutate?.(), true);
      assert.equal(owner.closeReason, "terminal_success");
      assert.equal(owner.noiCloseDispatch, "may_have_run");
      // Same durable guard used at production's dispatch boundary.
      assert.equal(await journal.claimDispatch(owner), true);
      assert.equal(shouldMutate?.(), true);
      effects.push({ operationId: owner.operationId, profileId: owner.profileId });
      physical = "stopped";
    }
  });
  journal = f.journal;
  f.internal.experimentalNoiMode = true;
  const attempt = f.supervisor.captureOperationOwner(f.row.operationId)!;
  const owner = await f.supervisor.prepareFinalizationOwner(f.row.profileId!, f.row.profileName!, "synthetic@example.invalid", attempt);
  assert.ok(owner);
  assert.equal(await f.supervisor.queueSavedSuccessCleanup(owner), true);
  assert.equal(await f.supervisor.queueSavedSuccessCleanup(owner), true);
  const cleanup = structuredClone(f.row);
  assert.deepEqual(effects, []);
  await f.supervisor.tick();
  await Promise.all([...f.internal.activeReconcileTasks.values()]);
  assert.deepEqual(effects, [{ operationId: owner.operationId, profileId: owner.profileId }]);
  assert.ok(probes >= 3, "read initial process, post-Stop absence, and fresh release evidence");
  assert.equal(f.stored.slots.length, 0);
  assert.equal(f.supervisor.snapshot().reservedSlots, 0);
  assert.equal(await f.supervisor.queueSavedSuccessCleanup(owner), false);
  await f.supervisor.tick();
  await Promise.all([...f.internal.activeReconcileTasks.values()]);
  assert.equal(effects.length, 1);
  assert.equal(await createAutoCreateSuccessCleanupStore(f.root).claimDispatch(cleanup), false);
});

test("legacy durable success with unknown physical state keeps capacity and does not dispatch Stop", async t => {
  const f = await fixture(t);
  f.internal.experimentalNoiMode = true;
  const owner = f.capture();
  assert.equal(await f.supervisor.queueSavedSuccessCleanup(owner), true);
  const cleanup = structuredClone(f.row);
  for (let i = 0; i < 2; i++) {
    await f.supervisor.tick();
    await Promise.all([...f.internal.activeReconcileTasks.values()]);
  }
  assert.equal(f.stops, 0);
  assert.equal(f.stored.slots.length, 1);
  assert.equal(f.row.state, "CLEANUP_PENDING");
  assert.equal(f.row.noiCloseDispatch, undefined);
  assert.equal(f.row.operationId, owner.operationId);
  assert.equal(f.supervisor.snapshot().reservedSlots, 1);
  // Unknown observation did not consume the durable dispatch claim.
  assert.equal(await createAutoCreateSuccessCleanupStore(f.root).claimDispatch(cleanup), true);
});

async function reduceUnknownNoiLogin(f: Awaited<ReturnType<typeof fixture>>) {
  const row = f.row;
  const completion = {
    operationId: row.operationId, ownerGeneration: row.ownerGeneration, accountRuntimeId: row.accountRuntimeId,
    attemptId: row.operationId + ":login:" + row.loginAttempts, login: "unknown",
    profile: { name: row.profileName, profileId: row.profileId, accountCorrelationId: row.accountCorrelationId }
  };
  f.internal.completedLogins.set(row.slot, completion);
  await f.internal.reduceCompletedLogin(new AbortController().signal, 1, row.slot, completion);
  assert.equal(f.internal.completedLogins.size, 0);
}

test("BUG-028 unknown Nối completion needs review, then independently confirmed ownership clears review", async t => {
  const controlStore = createAutoCreateControlStore(null);
  const f = await fixture(t, { controlStore });
  Object.assign(f.row, { state: "LOGIN_PENDING", noiStage: "LOGIN_DISPATCHED", accountState: "login_pending" });
  await reduceUnknownNoiLogin(f);
  assert.equal(f.row.state, "LOGIN_UNCONFIRMED");
  assert.equal(f.stored.slots[0]?.reviewReason, "login_unconfirmed");
  assert.equal(f.row.closeIntentId, undefined);
  assert.equal(f.row.accountState, "reserved");
  const owner = f.capture();
  assert.equal(await f.supervisor.queueSavedSuccessCleanup(owner), false);
  assert.ok(await f.supervisor.markWorkflowStarted(owner.profileId!, owner.profileName, owner));
  assert.equal(f.row.state, "WORKFLOW_ACTIVE");
  assert.equal(f.row.reviewReason, undefined);
  assert.equal(f.stops, 0);
});

for (const phase of ["WORKFLOW_ACTIVE", "TERMINAL_SUCCESS", "CLEANUP_PENDING"] as const) {
  test("BUG-028 late unknown Nối login cannot rewind " + phase, async t => {
    const controlStore = createAutoCreateControlStore(null);
    const f = await fixture(t, { controlStore });
    const owner = f.capture();
    const lease = await f.supervisor.markWorkflowStarted(owner.profileId!, owner.profileName, owner);
    assert.ok(lease);
    if (phase !== "WORKFLOW_ACTIVE") {
      assert.ok(await f.supervisor.markWorkflowTerminal(owner.profileId!, true, "synthetic-success", owner));
      if (phase === "CLEANUP_PENDING") {
        assert.equal(await f.supervisor.queueWorkflowCleanup(owner.profileId!, owner.operationId, lease, owner), true);
      }
    }
    const intent = f.row.closeIntentId;
    await reduceUnknownNoiLogin(f);
    assert.equal(f.stored.slots[0]?.state, phase);
    assert.equal(f.row.workflowLeaseId, lease);
    assert.equal(f.row.closeIntentId, intent);
    assert.equal(f.row.reviewReason, undefined);
    assert.equal(f.stops, 0);
  });
}

test("BUG-028 Nối recovers a committed terminal receipt before cleanup intent exactly once", async t => {
  const controlStore = createAutoCreateControlStore(null);
  const f = await fixture(t, { controlStore });
  f.internal.experimentalNoiMode = true;
  const owner = f.capture();
  const lease = await f.supervisor.markWorkflowStarted(owner.profileId!, owner.profileName, owner);
  assert.ok(lease);
  assert.ok(await f.supervisor.markWorkflowTerminal(owner.profileId!, true, "synthetic-success", owner));
  for (let i = 0; i < 2; ++i) {
    await f.supervisor.tick();
    await Promise.all([...f.internal.activeReconcileTasks.values()]);
  }
  assert.equal(f.stored.slots[0]?.state, "CLEANUP_PENDING");
  assert.equal(f.row.closeReason, "terminal_success");
  assert.ok(f.row.closeIntentId);
  assert.equal(f.sequence.filter(s => s === "journal").length, 1);
  assert.equal(f.stops, 0);
});

test("BUG-028 Nối terminal metadata alone or a mismatched durable lease cannot authorize cleanup", async t => {
  for (const missing of [true, false]) {
    const controlStore = createAutoCreateControlStore(null);
    const f = await fixture(t, { controlStore });
    f.internal.experimentalNoiMode = true;
    if (!missing) {
      const owner = f.capture();
      assert.ok(await f.supervisor.markWorkflowStarted(owner.profileId!, owner.profileName, owner));
      assert.ok(await f.supervisor.markWorkflowTerminal(owner.profileId!, true, "synthetic-success", owner));
    }
    Object.assign(f.row, { state: "TERMINAL_SUCCESS", workflowLeaseState: "terminal_success",
      workflowLeaseId: "mismatch", workflowLeaseRevision: 2 });
    await f.supervisor.tick();
    await Promise.all([...f.internal.activeReconcileTasks.values()]);
    assert.equal(f.row.closeIntentId, undefined);
    assert.equal(f.sequence.includes("journal"), false);
    assert.equal(f.stops, 0);
  }
});

test("BUG-028 11411 persists review once without fabricating a lease, then independent prepare clears it", async t => {
  const controlStore = createAutoCreateControlStore(null);
  const f = await fixture(t, { controlStore });
  const attempt = f.capture();
  Object.assign(f.row, { state: "LOGIN_PENDING", noiRequestId: "12345678-1234-4234-8234-123456789abc", noiStage: "LOGIN_DISPATCHED", accountState: "login_pending" });
  await reduceUnknownNoiLogin(f);
  const before = structuredClone(f.row);
  const review = () => f.supervisor.reviewUnboundSuccess(attempt, attempt.profileId!, attempt.profileName!);
  await Promise.all([review(), review()]);
  assert.equal(f.stored.slots[0]?.reviewReason, "success_owner_unconfirmed");
  assert.equal(f.row.ownerRevision, before.ownerRevision! + 1);
  assert.equal(f.row.state, "LOGIN_UNCONFIRMED");
  assert.equal(f.row.createdAt, before.createdAt);
  assert.equal(f.row.accountState, "reserved");
  assert.equal(f.row.closeIntentId, undefined);
  assert.equal(await controlStore.readWorkflowLease(attempt.operationId), null);
  const { registryForDisk, isAutoCreateRegistry } = await import("./autoCreateRegistry.js");
  assert.ok(isAutoCreateRegistry(JSON.parse(JSON.stringify(registryForDisk(f.stored)))));
  assert.ok(await f.supervisor.markWorkflowStarted(attempt.profileId!, attempt.profileName, attempt));
  await review();
  assert.equal(f.row.reviewReason, undefined);
  assert.equal(f.row.state, "WORKFLOW_ACTIVE");
  assert.equal(f.stops, 0);
});

test("BUG-028 owner review fences stale attempts, stop, foreign profiles, expiry and failed storage", async t => {
  const f = await fixture(t);
  Object.assign(f.row, { state: "LOGIN_UNCONFIRMED", reviewReason: "login_unconfirmed" });
  const a = f.capture();
  const review = (change: Partial<AutoCreatePersistedSlot> = {}, id = a.profileId!, name = a.profileName!) =>
    f.supervisor.reviewUnboundSuccess({ ...a, ...change }, id, name);
  for (const patch of [{ slot: 2 }, { operationId: "old" }, { ownerGeneration: 0 }, { accountRuntimeId: "other" },
    { loginAttempts: 2 }, { accountCorrelationId: "other" }]) await review(patch);
  await review({}, "b".repeat(24));
  await review({}, a.profileId!, "other");
  f.row.closeIntentId = "expired";
  await review();
  delete f.row.closeIntentId;
  assert.deepEqual(f.sequence, []);
  f.failSave = true;
  await assert.rejects(review(), /synthetic registry failure/);
  assert.equal(f.row.reviewReason, "login_unconfirmed");
  f.failSave = false;
  f.internal.stopRequested = true;
  await review();
  assert.deepEqual(f.sequence, []);
  assert.equal(f.stops, 0);
});
