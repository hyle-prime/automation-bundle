import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { AutoCreateSupervisor, AutoCreateStartUnconfirmedError, createAutoCreateConfirmation } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreateRegistry } from "./autoCreateTypes.js";
import { readFileSync } from "node:fs";
import { autoCreateEffectId } from "./autoCreateControlStore.js";
import type { AccountAssignmentEntry } from "./accountAssignmentLedger.js";

test("production Start always archives the previous registry and begins with empty slots", () => {
  const source = readFileSync("src/core/autoCreateProduction.ts", "utf8");
  assert.match(source, /freshStartOnStart:\s*true/);
  assert.match(source, /archivePreviousRun:\s*archiveAutoCreateRun/);
});

function fixture(archiveFails = false, noi?: { status: "running" | "stopped" | "unknown";
  fields?: Partial<AutoCreateRegistry["slots"][number]>; probe?: () => Promise<"running" | "stopped" | "unknown">;
  durable?: "lease" | "completion" | "retryable" | "read_error"; failNextStartSave?: boolean }, assignment?: AccountAssignmentEntry | "read_error") {
  let saved = emptyAutoCreateRegistry();
  saved.generation = 10;
  const now = new Date().toISOString();
  saved.slots = Array.from({ length: 9 }, (_, i) => ({ slot: i + 1, operationId: `old-${i}`, ownerGeneration: 9,
    ownerRevision: 2, profileName: `old-profile-${i}`, profileId: (i + 1).toString(16).padStart(24, "0"),
    state: "WORKFLOW_ACTIVE" as const, workflowLeaseState: "active" as const, workflowLeaseId: `old-lease-${i}`,
    workflowLeaseRevision: 1, loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }));
  if (noi) saved.slots = [{ slot: 1, operationId: "old-noi", ownerGeneration: 10, ownerRevision: 1,
    profileName: "old-noi-profile", profileId: "a".repeat(24), networkMode: "noi", noiStage: "BOOTSTRAP_PENDING",
    state: "STARTING", loginAttempts: 0, proxyFailureCount: 0, createdAt: now, updatedAt: now, ...noi.fields }];
  const history: AutoCreateRegistry[] = [];
  let creates = 0, stops = 0;
  const supervisor = new AutoCreateSupervisor({
    freshStartOnStart: true, maxParallelSlotPipelines: 9,
    async archivePreviousRun(registry) { if (archiveFails) throw new Error("archive failed"); history.push(registry); },
    ...(assignment ? { async resolveAccountAssignment() {
      if (assignment === "read_error") throw new Error("fixture ledger unavailable");
      return assignment;
    } } : {}),
    proxyPool: new AutoCreateProxyPool({
      async fetchCandidates() { return Array.from({ length: 30 }, (_, i) => `192.0.2.${i + 1}:1234`); }, async probe() { return 1; }
    }),
    async createProfile(input) { creates++; return { profile: { name: `new-${creates}`,
      profileId: (100 + creates).toString(16).padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile() { throw new Error("must not retry"); }, async inspectProfile() { return "running"; },
    ...(noi ? { inspectPhysicalProfile: async () => noi.probe ? noi.probe() : noi.status,
      controlStore: {
        async ensureCommitted() {}, async acceptCompletion(event: any) { return event; },
        async pendingCompletions() {
          if (noi.durable === "read_error") throw new Error("store unavailable");
          return noi.durable === "completion" || noi.durable === "retryable"
            ? [{ owner: { generation: noi.fields?.ownerGeneration ?? 10, operationId: "old-noi" }, status: noi.durable === "completion" ? "pending" : "retryable" }] : [];
        }, async markCompletion() {}, async recordWorkflowLease(lease: any) { return lease; },
        async readWorkflowLease() {
          if (noi.durable === "read_error") throw new Error("store unavailable");
          return noi.durable === "lease" ? { state: "active", leaseId: "lease", owner: { generation: 9, operationId: "old-noi" } } : null;
        }
      } as any } : {}),
    async healthCheck() { return 1; }, async rotateRunningProfile() {}, async stopOwnedProfile() { stops++; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next, operationId) {
      if (noi?.failNextStartSave && operationId.startsWith("start-")) {
        noi.failNextStartSave = false;
        throw new Error("fixture start write failed");
      }
      saved = structuredClone(next); return structuredClone(next);
    },
    schedule() { return 1; }, clearSchedule() {}
  });
  const text = Array.from({ length: 9 }, (_, i) => `new${i}@example.invalid\tfixture-pass\tJBSWY3DPEHPK3PXP`).join("\n");
  return { supervisor, history, text, get saved() { return saved; }, get creates() { return creates; }, get stops() { return stops; } };
}

test("fresh Start archives a physically absent Nối bootstrap with its exact old identity", async () => {
  const f = fixture(false, { status: "stopped" });
  const snapshot = await f.supervisor.start({ accountsText: f.text });
  assert.equal(snapshot.reservedSlots, 0);
  assert.equal(f.history[0]?.slots[0]?.operationId, "old-noi");
  assert.equal(f.history[0]?.slots[0]?.profileId, "a".repeat(24));
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

const stoppedCleanup = {
  ownerGeneration: 9,
  state: "CLEANUP_PENDING" as const,
  noiCloseDispatch: "may_have_run" as const,
  closeIntentId: "prior-close-intent",
  closeReason: "noi_proxy_request_failed"
};

const stoppedProxy = {
  ownerGeneration: 9,
  state: "STARTING" as const,
  noiStage: "PROXY_MAY_HAVE_RUN" as const,
  noiRequestId: "11111111-1111-4111-8111-111111111111"
};

test("fresh Start retains unidentified Create intent and never launches a duplicate", async () => {
  const f = fixture(false, { status: "stopped" });
  f.saved.slots = [{ ...f.saved.slots[0]!, state: "CREATING", noiStage: "CREATE_MAY_HAVE_RUN",
    profileName: undefined, profileId: undefined, accountState: "reserved" }];
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.saved.slots.length, 1);
  assert.equal(f.creates, 0);
  assert.equal(f.history.length, 0);
});

test("restart after receiver Create but before receipt retains the old owner and does not replay", async () => {
  const f = fixture(false, { status: "stopped" });
  f.saved.slots = [{ ...f.saved.slots[0]!, state: "CREATING", noiStage: "CREATE_MAY_HAVE_RUN",
    profileName: undefined, profileId: undefined, accountState: "reserved" }];
  // The receiver's independent durable state survives the simulated crash;
  // the caller never received an identity or completion receipt.
  const receiver = { profiles: new Map([["old-noi", "a".repeat(24)]]) };
  const persisted = structuredClone(f.saved);
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.deepEqual(f.saved, persisted);
  assert.equal(receiver.profiles.get("old-noi"), "a".repeat(24));
  assert.equal(receiver.profiles.size, 1);
  assert.equal(f.creates, 0);
  assert.equal(f.history.length, 0);
});

for (const state of ["CREATE_INTENT", "CREATING", "CREATE_UNKNOWN", "STALE_ISOLATED"] as const) {
  test(`fresh Start retains legacy Nối ${state} without a checkpoint or profile identity`, async () => {
    const f = fixture(false, { status: "stopped" });
    f.saved.slots = [{ ...f.saved.slots[0]!, state, noiStage: undefined,
      profileName: undefined, profileId: undefined, accountState: "reserved" }];
    await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
    assert.equal(f.saved.slots[0]?.operationId, "old-noi");
    assert.equal(f.history.length, 0);
    assert.equal(f.creates, 0);
    assert.equal(f.stops, 0);
  });
}

test("fresh Start retains a non-Nối owner whose process has not been reconciled", async () => {
  const f = fixture();
  f.saved.slots = [f.saved.slots[0]!];
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_OWNER_RECONCILE/);
  assert.equal(f.saved.slots[0]?.operationId, "old-0");
  assert.equal(f.history.length, 0);
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

for (const key of ["detachedNoiOwners", "detachedNoiLoginOwners"] as const) {
  test(`fresh Start retains unresolved ${key} independently of active slots`, async () => {
    const f = fixture();
    const owner = { ...f.saved.slots[0]!, operationId: "detached-unknown" };
    f.saved.slots = [];
    f.saved[key] = [owner];
    await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_OWNER_RECONCILE/);
    assert.equal(f.saved[key]?.[0]?.operationId, "detached-unknown");
    assert.equal(f.history.length, 0);
    assert.equal(f.creates, 0);
    assert.equal(f.stops, 0);
  });
}

for (const result of ["reserved", "unknown", "success", "failed"] as const) {
  test(`fresh Start cannot replay a ${result} ledger assignment without its owner`, async () => {
    const f = fixture(false, undefined, { result, correlationId: "synthetic-correlation-1",
      profile: "synthetic-profile", jobId: "uncertain-create", assignedAt: new Date(0).toISOString() });
    f.saved.slots = [];
    await assert.rejects(f.supervisor.start({ accountsText: "a@example.invalid\tfixture\tJBSWY3DPEHPK3PXP" }),
      /AC_START_OWNER_UNRESOLVED/);
    assert.equal(f.saved.slots.length, 0);
    assert.equal(f.history.length, 0);
    assert.equal(f.creates, 0);
    assert.equal(f.stops, 0);
  });
}

test("fresh Start fails closed when the assignment ledger cannot be read", async () => {
  const f = fixture(false, undefined, "read_error");
  f.saved.slots = [];
  const before = structuredClone(f.saved);
  await assert.rejects(f.supervisor.start({ accountsText: "a@example.invalid\tfixture\tJBSWY3DPEHPK3PXP" }),
    /AC_START_ASSIGNMENT_READ/);
  assert.deepEqual(f.saved, before);
  assert.equal(f.history.length, 0);
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

const crashedOwners: Array<Partial<AutoCreateRegistry["slots"][number]>> = [
  { ownerGeneration: 10, state: "STALE_ISOLATED", noiStage: "BOOTSTRAP_PENDING",
    reviewReason: "retry_unconfirmed", accountState: "reserved" },
  { ownerGeneration: 10, state: "CLEANUP_PENDING", noiStage: "PROXY_MAY_HAVE_RUN",
    accountState: "discarded_exhausted", closeReason: "noi_proxy_not_confirmed", closeInitiator: "noi_pipeline",
    closeIntentId: autoCreateEffectId({ generation: 10, operationId: "old-noi" }, "NOI_PROXY_UNCONFIRMED_STOP"),
    noiRequestId: "11111111-1111-4111-8111-111111111111" }
];
for (const fields of crashedOwners) {
  test(`restart reconciles physically absent ${fields.state} with unchanged generation`, async () => {
    const f = fixture(false, { status: "stopped", fields });
    assert.equal((await f.supervisor.start({ accountsText: f.text })).emptySlots, 9);
    assert.equal(f.history[0]?.slots[0]?.state, fields.state);
    assert.equal(f.creates, 0); assert.equal(f.stops, 0);
  });
  for (const status of ["running", "unknown"] as const) test(`restart retains ${fields.state} when process ${status}`, async () => {
    const f = fixture(false, { status, fields });
    await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
    assert.equal(f.history.length, 0); assert.equal(f.stops, 0);
  });
  for (const durable of ["lease", "completion", "retryable", "read_error"] as const) test(`restart ${fields.state} retains durable ${durable}`, async () => {
    const f = fixture(false, { status: "stopped", fields, durable });
    await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE|AC_START_STATE_READ/);
    assert.equal(f.history.length, 0);
  });
  for (const at of [2, 3]) test(`restart ${fields.state} rechecks physical absence at probe ${at}`, async () => {
    let probes = 0;
    const f = fixture(false, { status: "stopped", fields, probe: async () => ++probes === at ? "running" : "stopped" });
    await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
    assert.equal(f.saved.slots.length, 1); assert.equal(f.stops, 0);
  });
  test(`restart ${fields.state} retains owner when archive fails and can retry`, async () => {
    const f = fixture(true, { status: "stopped", fields });
    for (let i = 0; i < 2; i++) await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_STATE_WRITE/);
    assert.equal(f.saved.slots.length, 1); assert.equal(f.stops, 0);
  });
}
test("restart does not reconcile isolated identity conflicts", async () => {
  const f = fixture(false, { status: "stopped", fields: { ...crashedOwners[0], reviewReason: undefined } });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
});
test("restart reconciles both observed generation-69 owners together without replay", async () => {
  const f = fixture(false, { status: "stopped", fields: crashedOwners[0] });
  f.saved.generation = 69;
  const base = structuredClone(f.saved.slots[0]);
  f.saved.slots = crashedOwners.map((fields, i) => ({ ...base, ...fields, slot: i + 2,
    ownerGeneration: 69, operationId: `crashed-${i}`, profileName: `old-profile-${i}`,
    profileId: (i + 1).toString(16).padStart(24, "0"),
    ...(i === 1 ? { closeIntentId: autoCreateEffectId({ generation: 69, operationId: `crashed-${i}` },
      "NOI_PROXY_UNCONFIRMED_STOP") } : {}) }));
  assert.equal((await f.supervisor.start({ accountsText: f.text })).emptySlots, 9);
  assert.deepEqual(f.history[0]?.slots.map(slot => slot.state), ["STALE_ISOLATED", "CLEANUP_PENDING"]);
  assert.equal(f.creates, 0); assert.equal(f.stops, 0);
});
for (const fields of crashedOwners) test(`restart ${fields.state} rejects a completion arriving during probe`, async () => {
  const options: NonNullable<Parameters<typeof fixture>[1]> = { status: "stopped", fields };
  options.probe = async () => { options.durable = "completion"; return "stopped"; };
  const f = fixture(false, options);
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0); assert.equal(f.stops, 0);
});
for (const fields of crashedOwners) {
  for (const change of ["modified", "new-owner"] as const) test(`restart rejects ${fields.state} ${change} after initial load`, async () => {
    const f = fixture(false, { status: "stopped", fields });
    const internal = f.supervisor as unknown as { ensureRegistry(): Promise<AutoCreateRegistry> };
    const registry = await internal.ensureRegistry();
    if (change === "modified") registry.slots[0].ownerRevision = 2;
    else registry.slots[0] = { ...registry.slots[0], operationId: "created-in-this-process",
      ...(fields.closeIntentId ? { closeIntentId: autoCreateEffectId({ generation: 10,
        operationId: "created-in-this-process" }, "NOI_PROXY_UNCONFIRMED_STOP") } : {}) };
    await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
    assert.equal(f.history.length, 0); assert.equal(f.creates, 0); assert.equal(f.stops, 0);
  });
  test(`restart ${fields.state} can retry after final Start persist fails`, async () => {
    const f = fixture(false, { status: "stopped", fields, failNextStartSave: true });
    await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_STATE_WRITE/);
    assert.equal(f.history.length, 1);
    assert.equal(f.saved.slots[0]?.state, fields.state);
    assert.equal(f.saved.generation, 10);
    assert.equal(f.creates, 0); assert.equal(f.stops, 0);
    assert.equal((await f.supervisor.start({ accountsText: f.text })).emptySlots, 9);
    assert.equal(f.history.length, 2);
    assert.equal(f.creates, 0); assert.equal(f.stops, 0);
  });
}

test("fresh Start archives an absent old initial-proxy attempt without replaying it", async () => {
  const f = fixture(false, { status: "stopped", fields: stoppedProxy });
  const snapshot = await f.supervisor.start({ accountsText: f.text });
  assert.equal(snapshot.emptySlots, 9);
  assert.equal(f.history[0]?.slots[0]?.noiRequestId, stoppedProxy.noiRequestId);
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

test("initial-proxy archive failure retains the exact previous owner", async () => {
  const f = fixture(true, { status: "stopped", fields: stoppedProxy });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_STATE_WRITE/);
  assert.equal(f.saved.slots[0]?.noiRequestId, stoppedProxy.noiRequestId);
  assert.equal(f.creates, 0);
});

for (const fields of [
  { ...stoppedProxy, ownerGeneration: 10 },
  { ...stoppedProxy, noiStage: "LOGIN_MAY_HAVE_RUN" as const },
  { ...stoppedProxy, noiRequestId: "invalid" }
]) test(`initial-proxy archive rejects an unproven old owner`, async () => {
  const f = fixture(false, { status: "stopped", fields });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
});

for (const status of ["running", "unknown"] as const) test(`initial-proxy owner ${status} cannot be archived`, async () => {
  const f = fixture(false, { status, fields: stoppedProxy });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
});

test("an old initial-proxy owner is retained when the process reappears before archive", async () => {
  let probes = 0;
  const f = fixture(false, { status: "stopped", fields: stoppedProxy,
    probe: async () => ++probes === 1 ? "stopped" : "running" });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
});

for (const durable of ["lease", "completion", "retryable", "read_error"] as const) test(`initial-proxy ${durable} remains fenced`, async () => {
  const f = fixture(false, { status: "stopped", fields: stoppedProxy, durable });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE|AC_START_STATE_READ/);
  assert.equal(f.history.length, 0);
});

test("fresh Start archives an absent unconfirmed login without replaying its committed receipt", async () => {
  const f = fixture(false, { status: "stopped", fields: {
    ownerGeneration: 9,
    state: "LOGIN_UNCONFIRMED",
    accountState: "reserved",
    noiStage: "LOGIN_DISPATCHED",
    noiRequestId: "11111111-1111-4111-8111-111111111111",
    completionReceiptId: "login-receipt",
    lastCompletionEventId: "login-event"
  } });
  const snapshot = await f.supervisor.start({ accountsText: f.text });
  assert.equal(snapshot.emptySlots, 9);
  assert.equal(f.history[0]?.slots[0]?.completionReceiptId, "login-receipt");
  assert.equal(f.history[0]?.slots[0]?.workflowLeaseId, undefined);
  assert.equal(f.stops, 0);
});

for (const durable of ["lease", "completion", "read_error"] as const) test(`unconfirmed login with durable ${durable} remains fenced`, async () => {
  const f = fixture(false, { status: "stopped", durable, fields: {
    ownerGeneration: 9,
    state: "LOGIN_UNCONFIRMED",
    accountState: "reserved",
    noiStage: "LOGIN_DISPATCHED",
    completionReceiptId: "login-receipt",
    lastCompletionEventId: "login-event"
  } });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), durable === "read_error"
    ? /AC_START_NOI_RECONCILE|AC_START_STATE_READ/ : /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
});

for (const status of ["running", "unknown"] as const) test(`unconfirmed login ${status} cannot be archived`, async () => {
  const f = fixture(false, { status, fields: {
    ownerGeneration: 9,
    state: "LOGIN_UNCONFIRMED",
    accountState: "reserved",
    noiStage: "LOGIN_DISPATCHED",
    completionReceiptId: "login-receipt",
    lastCompletionEventId: "login-event"
  } });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
});

test("fresh Start archives absent pre-proxy Nối cleanup without replaying Stop", async () => {
  const f = fixture(false, { status: "stopped", fields: stoppedCleanup });
  const snapshot = await f.supervisor.start({ accountsText: f.text });
  assert.equal(snapshot.reservedSlots, 0);
  assert.equal(f.history[0]?.slots[0]?.noiCloseDispatch, "may_have_run");
  assert.equal(f.history[0]?.slots[0]?.closeIntentId, "prior-close-intent");
  assert.equal(f.stops, 0);
});

test("fresh Start retains the two-slot Nối residue when one Create is unidentified", async () => {
  const f = fixture(false, { status: "stopped", fields: stoppedCleanup });
  // This mirrors the real persisted shape after a failed two-account attempt:
  // slot 1 has an exact stopped identity, while slot 2 stopped before a profile
  // name/ID was durably bound. The unresolved effect cannot be presumed absent.
  f.saved.slots.push({
    slot: 2, operationId: "old-noi-unbound", ownerGeneration: 9, ownerRevision: 1,
    state: "CLEANUP_PENDING", networkMode: "noi", noiStage: "CREATE_MAY_HAVE_RUN",
    accountState: "discarded_exhausted", loginAttempts: 1, proxyFailureCount: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    closeReason: "noi_proxy_request_failed", closeInitiator: "noi_pipeline",
    closeIntentId: "prior-close-intent-2"
  } as AutoCreateRegistry["slots"][number]);
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
  assert.equal(f.saved.slots.length, 2);
  assert.equal(f.saved.slots[1]?.operationId, "old-noi-unbound");
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

for (const status of ["running", "unknown"] as const) test(`Nối cleanup ${status} remains retained on Start`, async () => {
  const f = fixture(false, { status, fields: stoppedCleanup });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
  assert.equal(f.stops, 0);
});

test("Nối cleanup is checked again before archive and retained if the process reappears", async () => {
  let probes = 0;
  const f = fixture(false, { status: "stopped", fields: stoppedCleanup,
    probe: async () => ++probes === 1 ? "stopped" : "running" });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(probes, 2);
  assert.equal(f.history.length, 0);
  assert.equal(f.saved.slots[0]?.operationId, "old-noi");
  assert.equal(f.stops, 0);
});

for (const durable of ["lease", "completion", "read_error"] as const) test(`Nối durable ${durable} blocks fresh archive admission`, async () => {
  const f = fixture(false, { status: "stopped", fields: stoppedCleanup, durable });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), durable === "read_error"
    ? /AC_START_STATE_READ/ : /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
  assert.equal(f.saved.slots[0]?.operationId, "old-noi");
});

for (const fields of [
  { noiStage: "PROXY_MAY_HAVE_RUN" as const },
  { workflowLeaseState: "active" as const, workflowLeaseId: "lease" },
  { ownerGeneration: 10 },
  { closeReceiptId: "prior-receipt" }
]) test(`Nối cleanup retains ambiguous evidence ${Object.keys(fields)[0]}`, async () => {
  const f = fixture(false, { status: "stopped", fields: { ...stoppedCleanup, ...fields } });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
  assert.equal(f.stops, 0);
});

for (const status of ["running", "unknown"] as const) test(`Nối bootstrap ${status} cannot release capacity on Start`, async () => {
  const f = fixture(false, { status });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.equal(f.history.length, 0);
  assert.equal(f.saved.slots.length, 1);
});

for (const fields of [{ noiRequestId: "already-dispatched" }, { workflowLeaseState: "active" as const },
  { noiStage: "PROXY_MAY_HAVE_RUN" as const }, { profileId: "invalid" }, { closeIntentId: "pending-close" }]) {
  test(`Nối reconciliation retains an ambiguous owner ${Object.keys(fields)[0]}`, async () => {
    const f = fixture(false, { status: "stopped", fields });
    await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
    assert.equal(f.history.length, 0);
    assert.equal(f.saved.slots.length, 1);
  });
}

test("Pause during a physical Nối probe invalidates Start reconciliation", async () => {
  let resolveProbe!: (status: "stopped") => void;
  let entered!: () => void;
  const probing = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture(false, { status: "stopped", probe: () => {
    entered(); return new Promise((resolve) => { resolveProbe = resolve; });
  } });
  const starting = f.supervisor.start({ accountsText: f.text });
  await probing;
  await f.supervisor.pause();
  resolveProbe("stopped");
  await assert.rejects(starting, /AC_START_NOI_RECONCILE|AC_START_STOPPED|AC_START_BUSY/);
  assert.equal(f.history.length, 0);
  assert.equal(f.saved.slots.length, 1);
});

test("fresh Start retains nine unverified owners and does not create replacements", async () => {
  const f = fixture();
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_OWNER_RECONCILE/);
  assert.equal(f.saved.slots.length, 9);
  assert.equal(f.history.length, 0);
  assert.equal(f.stops, 0);
  assert.equal(f.creates, 0);
  assert.equal((await f.supervisor.status()).reservedSlots, 9);
});

test("fresh Start archives nine exactly identified, physically absent bootstrap owners", async () => {
  const f = fixture(false, { status: "stopped" });
  const original = f.saved.slots[0]!;
  f.saved.slots = Array.from({ length: 9 }, (_, index) => ({ ...original, slot: index + 1,
    operationId: `old-verified-${index}`, profileName: `profile-${index}`,
    profileId: (index + 1).toString(16).padStart(24, "0") }));
  const expected = structuredClone(f.saved.slots);
  const started = await f.supervisor.start({ accountsText: f.text });
  assert.equal(started.reservedSlots, 0);
  assert.deepEqual(f.history[0]?.slots, expected);
  assert.equal(f.saved.slots.length, 0);
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

test("archive failure prevents fresh Start from discarding any old owner", async () => {
  const f = fixture(true, { status: "stopped" });
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_STATE_WRITE/);
  assert.equal((await f.supervisor.status()).reservedSlots, 1);
  assert.equal(f.saved.slots[0]?.operationId, "old-noi");
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

test("default Start retains prior owners so a restart cannot replay their capacity", async () => {
  const now = new Date().toISOString();
  let saved = emptyAutoCreateRegistry();
  saved.slots = [{ slot: 1, operationId: "retained-owner", ownerGeneration: 0, ownerRevision: 1,
    profileName: "profile-retained", profileId: "a".repeat(24), state: "WORKFLOW_ACTIVE",
    workflowLeaseState: "active", workflowLeaseId: "retained-lease", workflowLeaseRevision: 1,
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let creates = 0;
  const supervisor = new AutoCreateSupervisor({
    maxParallelSlotPipelines: 9,
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return ["192.0.2.1:1234"]; }, async probe() { return 1; } }),
    async createProfile() { creates++; throw new Error("capacity is retained"); },
    async retryProfile() { throw new Error("must not retry"); }, async inspectProfile() { return "running"; },
    async healthCheck() { return 1; }, async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(next); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const started = await supervisor.start({ accountsText: "new@example.invalid\tfixture-pass\tJBSWY3DPEHPK3PXP",
    settings: { targetSlots: 1 } });
  assert.equal(started.reservedSlots, 1);
  assert.equal(started.slots[0]?.operationId, "op-94b1b2500e8938e0d77d2c56d972e1f373b25e4ec9a9d8c9865ce0dde051412d");
  assert.equal(saved.slots[0]?.operationId, "retained-owner");
  await supervisor.tick();
  assert.equal(creates, 0);
});

test("confirmed Create with failed startup retains its exact identity instead of becoming Create unknown", async () => {
  const controller = new AbortController();
  const gate = createAutoCreateConfirmation("op", controller.signal, async () => {}, () => {});
  const rejected = assert.rejects(gate.runtimeReady, (error: unknown) => {
    assert(error instanceof AutoCreateStartUnconfirmedError);
    assert.deepEqual(error.profile, { name: "created", profileId: "f".repeat(24) });
    return true;
  });
  await gate.autoCreateConfirmation.intent("op", ["created"]);
  await gate.autoCreateConfirmation.outcome("op", [{ name: "created", attemptId: "attempt", status: "success",
    submissionPerformed: true, confirmedProfileId: "f".repeat(24) }], async () => ({
      profileName: "created", profileId: "f".repeat(24), status: "stopped"
    }));
  gate.finish(new Error("Run did not dispatch"));
  await rejected;
});

test("Fresh Start never archives an unresolved deadline dispatch as untouched bootstrap", async () => {
  const f = fixture(false, { status: "stopped", fields: { deadlineStopDispatch: "may_have_run" } });
  const before = structuredClone(f.saved);
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.deepEqual(f.saved, before);
  assert.deepEqual(f.history, []);
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

for (const patch of [
  { noiCloseDispatch: "may_have_run" },
  { noiStage: "CREATE_MAY_HAVE_RUN", completionReceiptId: undefined, lastCompletionEventId: undefined },
  { lastCompletionEventId: undefined },
  { cleanupStopDispatch: "may_have_run" }
] as const) test("archive refuses contradictory login " + Object.keys(patch)[0], async () => {
  const f = fixture(false, { status: "stopped", fields: {
    state: "LOGIN_UNCONFIRMED", ownerGeneration: 9, accountState: "reserved", noiStage: "LOGIN_DISPATCHED",
    completionReceiptId: "receipt", lastCompletionEventId: "event", ...patch
  } });
  const before = structuredClone(f.saved.slots);
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_NOI_RECONCILE/);
  assert.deepEqual(f.saved.slots, before);
  assert.deepEqual([f.history.length, f.stops, f.creates], [0, 0, 0]);
});

test("public snapshot omits custom endpoint and cannot mutate supervisor settings", async () => {
  const f = fixture();
  f.saved.slots = [];
  const first = await f.supervisor.start({ accountsText: f.text, settings: {
    trustSourceApiUrl: "https://fixture:PRIVATE_URL@example.invalid/?token=PRIVATE_URL"
  } });
  assert.equal(JSON.stringify(first).includes("PRIVATE_URL"), false);
  first.settings.targetSlots = 1;
  assert.equal(f.supervisor.snapshot().settings.targetSlots, 9);
});