import test from "node:test";
import assert from "node:assert/strict";
import { resolveQuickCreateProfileCreationPolicy } from "./quickCreateService.js";
import { AutoCreateSupervisor, canAcceptLateCreate, createAutoCreateConfirmation,
  recoverCreatedProfileEvidence, resolveCreatedProfileEvidence, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import type { ProfileCreationLedgerEntry } from "./profileCreationLedger.js";
import type { VerifiedProfileIdentity } from "../gologin/profileIdentity.js";

const name = "created-exact";
const id = "123456789abcdef012345678";
const other = "abcdef0123456789abcdef01";
const identity = { name, profileId: id };
const row: VerifiedProfileIdentity = { profileName: name, profileId: id, status: "running" };
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
type Order = "normal" | "runtimeFirst" | "skipped" | "lateUnknown" | "earlyFinish" | "lateRuntime" | "lost" | "absent"
  | "mismatch" | "duplicate" | "skippedWithoutId";

async function fake(order: Order) {
  let registry = emptyAutoCreateRegistry();
  const counts = { creates: 0, writes: 0, accepted: 0, stale: 0, retries: 0, releases: 0 };
  const rows: VerifiedProfileIdentity[] = [];
  let late = () => {};
  let entry: ProfileCreationLedgerEntry | null = null;
  let ownedOp = "";
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; }
  });
  const release = pool.release.bind(pool);
  pool.release = (...args) => { counts.releases++; return release(...args); };
  const readRow = async (expectedName: string, expectedId: string) => {
    const matches = rows.filter((p) => p.profileName === expectedName);
    const [match] = matches;
    if (!match || matches.length !== 1 || match.profileId !== expectedId) throw new Error("No unique verified row");
    return match;
  };
  const deps: AutoCreateSupervisorDependencies = {
    proxyPool: pool,
    async createProfile(input) {
      const { operationId, signal } = input;
      ownedOp = operationId;
      await input.transition("CREATING");
      const execution = (profile: typeof identity, completion: Promise<{ login: "success" }>) =>
        ({ profile: { ...profile, proxyEndpoint: input.proxyEndpoint }, login: "pending" as const, completion });
      const gate = createAutoCreateConfirmation<{ login: "success" }>(operationId, signal,
        (profileName) => input.transition("CREATING", { profileName, accountCorrelationId: "ledger_correlation_identifier_12345" }),
        ({ profile, completion }) => {
          if (input.onLateConfirmed(profile, () => execution(profile, completion))) counts.accepted++;
          else counts.stale++;
        });
      await gate.autoCreateConfirmation.intent(operationId, [name]);
      counts.creates++;
      if (order !== "absent") rows.push({ ...row, profileId: order === "mismatch" ? other : id });
      if (order === "duplicate") rows.push({ ...row, profileId: other });
      const skipped = order === "skipped" || order === "skippedWithoutId";
      const confirmedProfileId = order === "skippedWithoutId" ? undefined : id;
      entry = { jobId: operationId, profileName: name, attemptId: "one", submissionPerformed: true,
        updatedAt: new Date().toISOString(), confirmationStatus: order === "lateUnknown" || skipped ? "unknown" : "confirmed",
        confirmedProfileId };
      if (order === "lost" || order === "absent" || order === "duplicate" || order === "mismatch") {
        throw new Error("Lost Create response");
      }
      await gate.autoCreateConfirmation.outcome(operationId, [{ name, attemptId: "one", submissionPerformed: true,
        status: order === "lateUnknown" ? "unknown" : "success", confirmedProfileId,
        rowConfirmed: !skipped, confirmationSkipped: skipped }], readRow);
      const login = Promise.resolve({ login: "success" as const });
      late = () => gate.onRuntimeProfiles([identity]);
      if (order === "runtimeFirst" || order === "normal" || order === "skipped") {
        gate.onRuntimeProfiles([identity]);
        gate.onLoginStarted(login, [identity]);
        if (order === "runtimeFirst") assert.equal((await gate.runtimeReady).profile.profileId, id);
        gate.finish();
      } else if (order === "earlyFinish") {
        gate.finish();
        late = () => { gate.onRuntimeProfiles([identity]); gate.onLoginStarted(login, [identity]); };
      } else {
        gate.onLoginStarted(login, [identity]);
        await login;
        gate.finish();
      }
      const ready = await gate.runtimeReady;
      const result = execution(ready.profile, ready.completion);
      counts.accepted++;
      await input.transition("STARTING", { profileName: result.profile.name, profileId: result.profile.profileId });
      return result;
    },
    async recoverCreatedProfile(slot) { return recoverCreatedProfileEvidence(slot, entry, readRow); },
    async retryProfile() { counts.retries++; throw new Error("Unexpected replay"); },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return registry; },
    async saveRegistry(next) {
      counts.writes += next.slots.length;
      registry = structuredClone(next);
      return registry;
    },
    schedule() { return 1; }, clearSchedule() {}
  };
  const supervisor = new AutoCreateSupervisor(deps);
  const accountsText = "fixture@example.invalid\tfixture-pass\tJBSWY3DPEHPK3PXP";
  await supervisor.start({ accountsText });
  await supervisor.tick();
  return {
    supervisor, get slot() { return registry.slots[0]!; }, get ownedOp() { return ownedOp; },
    async settle() { await turn(); await supervisor.tick(); await turn(); await supervisor.tick(); },
    async restart() {
      // Simulate process restart: persisted slots survive, but persisted mode
      // never grants permission to resume until Start is pressed again.
      registry.mode = "stopped";
      registry.generation += 1;
      const next = new AutoCreateSupervisor({ ...deps, async resolveAccountAssignment() {
        return { correlationId: "ledger_correlation_identifier_12345", profile: name,
          assignedAt: new Date().toISOString(), jobId: ownedOp, result: "reserved" };
      } });
      await next.start({ accountsText });
      await next.tick();
      return next;
    },
    late, counts, rows
  };
}

function one(f: Awaited<ReturnType<typeof fake>>, profiles = 1) {
  assert.equal(f.counts.creates, 1);
  assert.equal(f.rows.length, profiles);
  assert.equal(f.counts.retries, 0);
  assert.equal(f.counts.releases, 0);
  assert.ok(f.counts.writes > 0);
}

for (const [order, label] of [
  ["normal", "success and exact ID"], ["skipped", "skipped confirmation with authoritative ID"],
  ["lateUnknown", "unknown then exact late runtime"], ["runtimeFirst", "runtime before fullRun completion"],
  ["earlyFinish", "fullRun ends before the callbacks"], ["lateRuntime", "login succeeds before runtime callback"]
] as const) {
  test("Auto Create evidence: " + label, async () => {
    const f = await fake(order);
    if (order === "lateUnknown" || order === "earlyFinish") assert.equal(f.slot.state, "START_UNKNOWN");
    else assert.equal(f.slot.state, "LOGIN_PENDING");
    f.late();
    await f.settle();
    assert.equal(f.slot.state, "RUNNING");
    assert.equal(f.slot.profileId, id);
    assert.equal(f.slot.profileName, name);
    assert.equal(f.slot.operationId, f.ownedOp);
    const writes = f.counts.writes;
    f.late();
    await f.supervisor.tick();
    assert.equal(f.counts.writes, writes);
    assert.equal(f.counts.accepted, 1);
    assert.equal(f.counts.stale, 0);
    one(f);
  });
}

test("Auto Create evidence: exact running row and current ledger recover without login replay", async () => {
  const f = await fake("lost");
  assert.equal(f.slot.state, "CREATE_UNKNOWN");
  assert.equal(f.slot.profileId, undefined);
  await f.settle();
  assert.equal(f.slot.state, "LOGIN_UNCONFIRMED");
  assert.equal(f.slot.profileId, id);
  assert.equal(f.slot.operationId, f.ownedOp);
  one(f);
});

for (const [order, label, count] of [
  ["mismatch", "same name with different ID", 1], ["duplicate", "two exact rows", 2],
  ["absent", "missing profile", 0], ["skippedWithoutId", "skipped with no authoritative ID", 1]
] as const) {
  test("Auto Create evidence rejects " + label, async () => {
    const f = await fake(order);
    const writes = f.counts.writes;
    await f.settle();
    assert.equal(f.slot.state, "CREATE_UNKNOWN");
    assert.equal(f.slot.profileId, undefined);
    assert.equal(f.counts.writes, writes);
    assert.equal(f.counts.accepted, 0);
    one(f, count);
  });
}

test("Auto Create evidence: old operation cannot claim a reused slot", async () => {
  const f = await fake("lateUnknown");
  f.slot.operationId = "replacement";
  const writes = f.counts.writes;
  f.late();
  await f.settle();
  assert.equal(f.counts.accepted, 0);
  assert.equal(f.counts.stale, 1);
  assert.equal(f.counts.writes, writes);
  assert.equal(f.slot.state, "START_UNKNOWN");
  assert.equal(canAcceptLateCreate(f.slot, f.ownedOp, f.slot.accountRuntimeId!, identity, true, false), false);
  one(f);
});

test("Auto Create evidence: Stop before callback cannot write or accept it", async () => {
  const f = await fake("lateUnknown");
  const stopped = await f.supervisor.stop();
  const writes = f.counts.writes;
  f.late();
  await turn();
  assert.equal(f.counts.writes, writes);
  assert.equal(f.counts.accepted, 0);
  assert.equal((await f.supervisor.status()).slots.length, 1,
    "Stop retains the ambiguous Create owner until absence is explicitly reconciled");
  assert.deepEqual(stopped.stopCompletion, {
    phase: "owner-reconciliation", generation: stopped.generation, retainedOwnerSlots: 1
  });
  assert.equal(f.counts.creates, 1);
  assert.equal(f.rows.length, 1);
  assert.equal(f.counts.retries, 0);
  assert.equal(f.counts.releases, 0, "the retained ambiguous owner keeps its proxy reservation");
});

test("Auto Create evidence: app restart restores the exact ID without Create or login replay", async () => {
  const f = await fake("lost");
  const next = await f.restart();
  await next.tick();
  assert.equal(f.slot.state, "LOGIN_UNCONFIRMED");
  assert.equal(f.slot.profileId, id);
  assert.equal(f.slot.operationId, f.ownedOp);
  one(f);
});

test("Auto Create evidence: lost response then delayed matching identity", async () => {
  const f = await fake("absent");
  await f.supervisor.tick();
  assert.equal(f.slot.state, "CREATE_UNKNOWN");
  f.rows.push(row);
  await f.settle();
  assert.equal(f.slot.state, "LOGIN_UNCONFIRMED");
  assert.equal(f.slot.profileId, id);
  one(f);
});

test("Auto Create evidence: a login alone, malformed ID, recovered attempt or stale operation is not proof", () => {
  const outcome = { name, status: "success" as const, attemptId: "a", submissionPerformed: true, confirmedProfileId: id };
  const source = { jobId: "op", outcome };
  const base = { operationId: "op", expectedName: name, source, rows: [row] };
  assert.equal(resolveCreatedProfileEvidence({ ...base, rows: [] }).status, "pending");
  assert.equal(resolveCreatedProfileEvidence({ ...base, rows: [{ ...row, status: "stopped" }] }).status, "pending");
  assert.equal(resolveCreatedProfileEvidence({ ...base, rows: [row, row] }).status, "identity_mismatch");
  assert.equal(resolveCreatedProfileEvidence({ ...base, operationId: "other" }).status, "identity_mismatch");
  assert.equal(resolveCreatedProfileEvidence({ ...base, expectedName: name + "-copy" }).status, "identity_mismatch");
  assert.equal(resolveCreatedProfileEvidence({ ...base, runtime: [{ name, profileId: other }] }).status, "identity_mismatch");
  assert.equal(resolveCreatedProfileEvidence({ ...base, helper: [{ name, profileId: other }] }).status, "identity_mismatch");
  const decide = (change: Partial<typeof outcome> & { recovered?: boolean }) =>
    resolveCreatedProfileEvidence({ ...base, source: { ...source, outcome: { ...outcome, ...change } } }).status;
  assert.equal(decide({ submissionPerformed: false }), "unknown");
  assert.equal(decide({ recovered: true }), "unknown");
  assert.equal(decide({ confirmedProfileId: "abc" }), "identity_mismatch");
  assert.equal(resolveCreatedProfileEvidence({ ...base, source: { ...source, outcome: { ...outcome, status: "failed" } } }).status, "failed");
});

test("Auto Create evidence: only the supervised path requests a confirmed ID before the helper", () => {
  assert.equal(resolveQuickCreateProfileCreationPolicy(true).skipRowConfirmation, true);
  const policy = resolveQuickCreateProfileCreationPolicy(true, undefined, true);
  assert.equal(policy.skipRowConfirmation, false);
  assert.equal(policy.deferConfirmationUntilBatchEnd, false);
});

test("Auto Create evidence: recovery does not bind another operation, a rewritten ledger or a stopped row", async () => {
  const slot = { operationId: "op", profileName: name };
  const entry: ProfileCreationLedgerEntry = { jobId: "op", profileName: name, attemptId: "one",
    confirmationStatus: "confirmed", submissionPerformed: true, confirmedProfileId: id, updatedAt: new Date().toISOString() };
  let reads = 0;
  const read = async () => { reads++; return row; };
  for (const invalid of [{ ...entry, jobId: "old" }, { ...entry, recoveredFromAttemptId: "previous" },
    { ...entry, submissionPerformed: false }, { ...entry, confirmedProfileId: undefined }]) {
    assert.equal((await recoverCreatedProfileEvidence(slot, invalid, read)).status, "unknown");
  }
  assert.equal(reads, 0);
  const stopped = await recoverCreatedProfileEvidence(slot, entry, async () => ({ ...row, status: "stopped" }));
  assert.equal(stopped.status, "pending");
  const restored = await recoverCreatedProfileEvidence({ operationId: slot.operationId }, entry, read);
  assert.deepEqual(restored, { status: "confirmed", ...identity });
  assert.equal(reads, 1);
});
