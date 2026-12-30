import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reserveAccountAssignments, resetAccountAssignmentsForStoppedRun, readAccountAssignment,
  readAssignmentLedgerForTest, finalizeAssignmentOnce } from "./accountAssignmentLedger.js";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { createAutoCreateRegistrySession, emptyAutoCreateRegistry, registryForDisk, isAutoCreateRegistry } from "./autoCreateRegistry.js";
import { reserveQuickCreateAssignments } from "./quickCreateService.js";

const account = (username = "fixture@example.invalid") => ({ username, password: "fixture", totpSecret: "JBSWY3DPEHPK3PXP" });
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "ac-stop-assignments-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  const registryPath = join(directory, "registry.json");
  const initial = emptyAutoCreateRegistry(1);
  initial.generation = 1;
  initial.mode = "running";
  await writeFile(registryPath, JSON.stringify(initial));
  const order: string[] = [];
  const open = (overrides: Partial<AutoCreateSupervisorDependencies> = {}) => {
    const session = createAutoCreateRegistrySession(registryPath);
    const supervisor = new AutoCreateSupervisor({
      proxyPool: new AutoCreateProxyPool({
        async fetchCandidates() { throw new Error("No network"); },
        async probe() { throw new Error("No probe"); }
      }),
      async createProfile() { throw new Error("No Create"); },
      async retryProfile() { throw new Error("No retry"); },
      async inspectProfile() { return "unknown"; },
      async inspectPhysicalProfile() { return "unknown"; },
      async healthCheck() { return null; },
      async rotateRunningProfile() { throw new Error("No rotation"); },
      async stopOwnedProfile() { throw new Error("No physical Stop"); },
      async deleteProfileCache() { throw new Error("No deletion"); },
      async archivePreviousRun() { order.push("archive"); },
      async discardClosedProfile() { order.push("release"); },
      async drainProductionRuns() { order.push("drain"); },
      async resetStoppedAssignments(intent, signal) {
        order.push("reset");
        await resetAccountAssignmentsForStoppedRun({ ...intent, paths, signal });
      },
      resolveAccountAssignment: value => readAccountAssignment(value.username, paths),
      ...session,
      freshStartOnStart: true, discardClosedProfiles: true, stopDrainTimeoutMs: 1500,
      schedule: () => null, clearSchedule() {},
      ...overrides
    });
    return { supervisor, session };
  };
  const reserve = (runId: string | undefined, jobId = "owner", username?: string, allowAccountReuse = false) =>
    reserveAccountAssignments([{ account: account(username), profile: "profile-" + jobId }],
      { paths, jobId, autoCreateRunId: runId, allowAccountReuse });
  const ledger = () => readAssignmentLedgerForTest(paths.ledgerPath);
  const registry = async () => JSON.parse(await readFile(registryPath, "utf8"));
  return { directory, paths, initial, order, open, reserve, ledger, registry, registryPath };
}

test("Stop resets this batch even after its slot disappeared, then accepts a fresh pasted queue", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  const { supervisor } = f.open();
  assert.equal((await supervisor.stop()).stopCompletion?.phase, "complete");
  assert.deepEqual((await f.ledger())!.assignments, {});
  assert.deepEqual(f.order, ["drain", "reset"]);
  assert.equal((await f.registry()).assignmentResetPending, undefined);
  const started = await supervisor.start({ accountsText: "fixture@example.invalid\tfixture\tJBSWY3DPEHPK3PXP" });
  assert.equal(started.mode, "running");
  assert.notEqual((await f.registry()).runId, f.initial.runId);
  assert.deepEqual((await f.registry()).slots, []);
});

test("reset preserves other batches, Quick Create, receipts and secret bytes", async t => {
  const f = await fixture(t);
  const [old] = await f.reserve("batch-old", "old");
  await f.reserve("batch-other", "other", "other@example.invalid");
  await f.reserve(undefined, "quick", "quick@example.invalid");
  const receipt = await finalizeAssignmentOnce({ correlationId: old!.correlationId, profile: old!.profile,
    jobId: old!.jobId, effectId: "a".repeat(64), result: "success", paths: f.paths });
  const before = await f.ledger();
  const secret = await readFile(f.paths.secretPath, "utf8");
  assert.equal(await resetAccountAssignmentsForStoppedRun({ runId: "batch-old", paths: f.paths }), 1);
  const after = await f.ledger();
  assert.deepEqual(Object.values(after!.assignments).map(row => row.jobId).sort(), ["other", "quick"]);
  assert.equal(after!.secretFingerprint, before!.secretFingerprint);
  assert.equal(await readFile(f.paths.secretPath, "utf8"), secret);
  assert.equal(after!.version, 2);
  if (after!.version === 2) assert.deepEqual(after!.receipts, { [receipt.effectId]: receipt });
  assert.equal((await readdir(f.directory)).filter(name => /backup|bak/.test(name)).length, 0);
});

test("legacy reset requires exact persisted operation and cannot clear a replacement batch", async t => {
  const f = await fixture(t);
  await f.reserve(undefined, "legacy-owner");
  await f.reserve(undefined, "unrelated", "unrelated@example.invalid");
  await f.reserve("new-batch", "legacy-owner", "replacement@example.invalid");
  assert.equal(await resetAccountAssignmentsForStoppedRun({
    runId: "old-batch", operationIds: ["legacy-owner"], paths: f.paths
  }), 1);
  assert.deepEqual(Object.values((await f.ledger())!.assignments).map(row => row.autoCreateRunId ?? row.jobId).sort(),
    ["new-batch", "unrelated"]);
});

test("retired batch rejects late reservations even when reuse was requested", async t => {
  const f = await fixture(t);
  await f.reserve("old-batch", "old");
  await resetAccountAssignmentsForStoppedRun({ runId: "old-batch", paths: f.paths });
  await assert.rejects(f.reserve("old-batch", "late", undefined, true), /stopped/);
  await f.reserve("new-batch", "new");
  await assert.rejects(f.reserve("old-batch", "late", undefined, true), /stopped/);
  assert.equal((await readAccountAssignment(account().username, f.paths))!.jobId, "new");
});

test("reset is idempotent across reload and preserves a new reservation against old completion replay", async t => {
  const f = await fixture(t);
  const [old] = await f.reserve("old-batch", "old");
  const input = { correlationId: old!.correlationId, profile: old!.profile, jobId: old!.jobId,
    effectId: "b".repeat(64), result: "success" as const, paths: f.paths };
  const receipt = await finalizeAssignmentOnce(input);
  await resetAccountAssignmentsForStoppedRun({ runId: "old-batch", paths: f.paths });
  const committed = await f.ledger();
  assert.equal(await resetAccountAssignmentsForStoppedRun({ runId: "old-batch", paths: f.paths }), 0);
  assert.deepEqual(await f.ledger(), committed);
  await f.reserve("new-batch", "new");
  assert.deepEqual(await finalizeAssignmentOnce(input), receipt);
  assert.equal((await readAccountAssignment(account().username, f.paths))!.jobId, "new");
});

test("concurrent reset and same-batch reservation cannot leave the stopped batch assigned", async t => {
  const f = await fixture(t);
  await f.reserve("other-batch", "other", "other@example.invalid");
  const outcomes = await Promise.allSettled([
    resetAccountAssignmentsForStoppedRun({ runId: "stopped-batch", paths: f.paths }),
    f.reserve("stopped-batch", "racing")
  ]);
  assert.equal(outcomes[0]!.status, "fulfilled");
  assert.equal(Object.values((await f.ledger())!.assignments).some(row => row.autoCreateRunId === "stopped-batch"), false);
  await assert.rejects(f.reserve("stopped-batch", "later"), /stopped/);
});

test("corrupt ledger is preserved and cannot be interpreted as a completed reset", async t => {
  const f = await fixture(t);
  await writeFile(f.paths.ledgerPath, "{corrupt");
  await assert.rejects(resetAccountAssignmentsForStoppedRun({ runId: "batch", paths: f.paths }), /malformed/);
  assert.equal(await readFile(f.paths.ledgerPath, "utf8"), "{corrupt");
  assert.equal((await readdir(f.directory)).filter(name => /backup|bak/.test(name)).length, 0);
});

test("missing secret and cancelled reset preserve assignments", async t => {
  const f = await fixture(t);
  await f.reserve("batch");
  const before = await readFile(f.paths.ledgerPath, "utf8");
  await assert.rejects(resetAccountAssignmentsForStoppedRun({ runId: "batch", paths: f.paths,
    signal: AbortSignal.abort(new Error("cancelled")) }), /cancelled/);
  await rm(f.paths.secretPath);
  await assert.rejects(resetAccountAssignmentsForStoppedRun({ runId: "batch", paths: f.paths }), /secret/);
  assert.equal(await readFile(f.paths.ledgerPath, "utf8"), before);
});

test("failed assignment reset remains durable and blocks Start after instance replacement until Stop retry", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  const failed = f.open({ async resetStoppedAssignments() { throw new Error("disk unavailable"); } });
  assert.equal((await failed.supervisor.stop()).stopIncomplete?.phase, "reset");
  assert.equal((await f.registry()).assignmentResetPending.runId, f.initial.runId);
  assert.equal(Object.keys((await f.ledger())!.assignments).length, 1);
  const restarted = f.open().supervisor;
  await assert.rejects(restarted.start({ accountsText: "fresh@example.invalid\tfixture\tJBSWY3DPEHPK3PXP" }), /Retry Stop/);
  assert.equal((await restarted.stop()).stopCompletion?.phase, "complete");
  assert.deepEqual((await f.ledger())!.assignments, {});
  assert.equal((await f.registry()).assignmentResetPending, undefined);
});

test("ledger commit followed by registry write failure is safe to recover in a fresh instance", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  const writer = createAutoCreateRegistrySession(f.registryPath);
  const failed = f.open({
    loadRegistry: writer.loadRegistry,
    async saveRegistry(next, operationId) {
      if (operationId.startsWith("stop-reset-")) throw new Error("registry unavailable after ledger commit");
      return writer.saveRegistry(next, operationId);
    }
  }).supervisor;
  assert.equal((await failed.stop()).stopIncomplete?.phase, "reset");
  assert.deepEqual((await f.ledger())!.assignments, {});
  assert.equal((await f.registry()).assignmentResetPending.runId, f.initial.runId);
  const committed = await f.ledger();
  assert.equal((await f.open().supervisor.stop()).stopCompletion?.phase, "complete");
  assert.deepEqual(await f.ledger(), committed);
  assert.equal((await f.registry()).assignmentResetPending, undefined);
});

test("failed production drain never resets assignments", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  const result = await f.open({ async drainProductionRuns() { throw new Error("worker unknown"); } }).supervisor.stop();
  assert.ok(result.stopIncomplete);
  assert.equal(f.order.includes("reset"), false);
  assert.equal(Object.keys((await f.ledger())!.assignments).length, 1);
  assert.ok((await f.registry()).assignmentResetPending);
});

test("unreconciled owner keeps its assignments and durable reset intent", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  f.initial.slots.push({ slot: 1, operationId: "owner", ownerGeneration: 1, ownerRevision: 1,
    state: "CREATING", networkMode: "noi", noiStage: "CREATE_MAY_HAVE_RUN",
    loginAttempts: 0, proxyFailureCount: 0, createdAt: f.initial.updatedAt, updatedAt: f.initial.updatedAt });
  await writeFile(f.registryPath, JSON.stringify(f.initial));
  const result = await f.open().supervisor.stop();
  assert.notEqual(result.stopCompletion?.phase, "complete");
  assert.equal(f.order.includes("reset"), false);
  assert.equal(Object.keys((await f.ledger())!.assignments).length, 1);
  assert.ok((await f.registry()).assignmentResetPending);
});

test("registry serialization preserves reset intent and rejects malformed or foreign-run intent", () => {
  const registry = emptyAutoCreateRegistry();
  registry.assignmentResetPending = { runId: registry.runId, operationIds: ["owner"] };
  assert.deepEqual(registryForDisk(registry).assignmentResetPending, registry.assignmentResetPending);
  for (const intent of [null, { runId: "other", operationIds: [] },
    { runId: registry.runId, operationIds: ["owner", "owner"] },
    { runId: registry.runId, operationIds: [1] }]) {
    assert.equal(isAutoCreateRegistry({ ...registry, assignmentResetPending: intent }), false);
  }
  assert.equal(isAutoCreateRegistry({ ...registry, mode: "running" }), false);
});

test("Quick Create binds the supervised batch before authorizing Create", async t => {
  const f = await fixture(t);
  const entries = await reserveQuickCreateAssignments([{ account: account(), profile: "bound" }], {
    supervised: true, createdJobId: "operation", autoCreateRunId: "batch",
    onAssignments: rows => { assert.equal(rows[0]!.autoCreateRunId, "batch"); }
  }, (rows, options) => reserveAccountAssignments(rows, { ...options, paths: f.paths }));
  assert.equal(entries[0]!.autoCreateRunId, "batch");
  let bound = false;
  await assert.rejects(reserveQuickCreateAssignments([{ account: account(), profile: "bound" }], {
    supervised: true, createdJobId: "operation", autoCreateRunId: "expected",
    onAssignments: () => { bound = true; }
  }, async () => entries), /does not match/);
  assert.equal(bound, false);
});


test("positive physical close releases the owner before resetting the batch assignments", async t => {
  const f = await fixture(t);
  const [assignment] = await f.reserve(f.initial.runId);
  f.initial.slots.push({ slot: 1, operationId: "owner", ownerGeneration: 1, ownerRevision: 1,
    state: "RUNNING", profileId: "a".repeat(24), profileName: assignment!.profile,
    accountCorrelationId: assignment!.correlationId, accountState: "reserved",
    loginAttempts: 0, proxyFailureCount: 0, createdAt: f.initial.updatedAt, updatedAt: f.initial.updatedAt });
  await writeFile(f.registryPath, JSON.stringify(f.initial));
  const stopped = await f.open({ async inspectPhysicalProfile() { return "stopped"; } }).supervisor.stop();
  assert.equal(stopped.stopCompletion?.phase, "complete");
  assert.ok(f.order.indexOf("release") >= 0);
  assert.ok(f.order.indexOf("release") < f.order.indexOf("reset"));
  assert.deepEqual((await f.ledger())!.assignments, {});
});

test("timed-out reset leaves the journal pending and its late callback cannot clear assignments", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  let settled!: () => void;
  const late = new Promise<void>(resolve => { settled = resolve; });
  const stopped = await f.open({
    stopDrainTimeoutMs: 200,
    async resetStoppedAssignments(intent, signal) {
      try {
        await new Promise(resolve => setTimeout(resolve, 450));
        await resetAccountAssignmentsForStoppedRun({ ...intent, paths: f.paths, signal });
      } finally { settled(); }
    }
  }).supervisor.stop();
  assert.equal(stopped.stopIncomplete?.phase, "reset");
  assert.ok((await f.registry()).assignmentResetPending);
  await late;
  assert.equal(Object.keys((await f.ledger())!.assignments).length, 1);
  assert.equal((await f.open().supervisor.stop()).stopCompletion?.phase, "complete");
});


test("sessionOnly Stop persists its batch reset before replacing the registry", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  let shutdowns = 0;
  const stopped = await f.open({ sessionOnly: true, async finishSessionStop() { shutdowns++; } }).supervisor.stop();
  assert.equal(stopped.stopIncomplete, undefined);
  assert.equal(shutdowns, 1);
  assert.deepEqual((await f.ledger())!.assignments, {});
  assert.notEqual((await f.registry()).runId, f.initial.runId);
  assert.equal((await f.registry()).assignmentResetPending, undefined);
  await assert.rejects(f.reserve(f.initial.runId, "late"), /stopped/);
});

test("sessionOnly reset failure retains the old batch identity for restart and retry", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  const failed = await f.open({ sessionOnly: true,
    async resetStoppedAssignments() { throw new Error("disk unavailable"); }
  }).supervisor.stop();
  assert.equal(failed.stopIncomplete?.phase, "reset");
  assert.equal((await f.registry()).runId, f.initial.runId);
  assert.equal((await f.registry()).assignmentResetPending.runId, f.initial.runId);
  const recovered = await f.open({ sessionOnly: true }).supervisor.stop();
  assert.equal(recovered.stopIncomplete, undefined);
  assert.deepEqual((await f.ledger())!.assignments, {});
});


test("sessionOnly intent write failure prevents shutdown/reset and preserves assignments", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  let shutdowns = 0;
  const stopped = await f.open({ sessionOnly: true,
    async saveRegistry() { throw new Error("intent disk failure"); },
    async finishSessionStop() { shutdowns++; }
  }).supervisor.stop();
  assert.equal(stopped.stopIncomplete?.phase, "stop-intent");
  assert.equal(shutdowns, 0);
  assert.equal(f.order.includes("reset"), false);
  assert.equal(Object.keys((await f.ledger())!.assignments).length, 1);
});


test("sessionOnly Stop retains unmatched offer receipts and its assignment reset journal", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  const receipt = { terminalId: "offer-exhausted:owner", operationId: "owner", profileId: "b".repeat(24),
    generation: 1, requestId: "11111111-1111-4111-8111-111111111111", revision: "revision", observationId: "observation",
    attemptId: "attempt", documentId: "document" };
  const state = { ...f.initial, noiOfferReceipts: [receipt] };
  assert.equal(isAutoCreateRegistry(state), true);
  await writeFile(f.registryPath, JSON.stringify(state));
  const stopped = await f.open({ sessionOnly: true }).supervisor.stop();
  assert.equal(stopped.stopIncomplete?.phase, "reset");
  assert.equal(f.order.includes("reset"), false);
  assert.deepEqual((await f.registry()).noiOfferReceipts, [receipt]);
  assert.equal((await f.registry()).assignmentResetPending.runId, f.initial.runId);
  assert.equal(Object.keys((await f.ledger())!.assignments).length, 1);
});

test("sessionOnly Stop retains assignment ownership while a late creation remains", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  const { supervisor } = f.open({ sessionOnly: true });
  supervisor["lateCreations"].set("late", { profile: { name: "late", profileId: "b".repeat(24) } } as any);
  const stopped = await supervisor.stop();
  assert.equal(stopped.stopIncomplete?.phase, "reset");
  assert.equal(f.order.includes("reset"), false);
  assert.equal((await f.registry()).assignmentResetPending.runId, f.initial.runId);
  assert.equal(Object.keys((await f.ledger())!.assignments).length, 1);
});

test("sessionOnly registry commit failure after ledger reset can recover without losing batch identity", async t => {
  const f = await fixture(t);
  await f.reserve(f.initial.runId);
  const { supervisor, session } = f.open({ sessionOnly: true,
    async saveRegistry(registry, transition) {
      if (transition.startsWith("stop-reset-")) throw new Error("registry commit failed");
      return session.saveRegistry(registry, transition);
    }
  });
  assert.equal((await supervisor.stop()).stopIncomplete?.phase, "reset");
  assert.deepEqual((await f.ledger())!.assignments, {});
  assert.equal((await f.registry()).assignmentResetPending.runId, f.initial.runId);
  const committed = await f.ledger();
  assert.equal((await f.open({ sessionOnly: true }).supervisor.stop()).stopIncomplete, undefined);
  assert.deepEqual(await f.ledger(), committed);
  assert.equal((await f.registry()).assignmentResetPending, undefined);
});
