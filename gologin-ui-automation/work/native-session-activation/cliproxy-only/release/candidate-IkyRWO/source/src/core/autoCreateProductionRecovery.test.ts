import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAutoCreateProductionSupervisor } from "./autoCreateProduction.js";
import { autoCreateEffectId, autoCreateCompletionEventId } from "./autoCreateControlStore.js";
import { defaultAutoCreateRegistryPath, emptyAutoCreateRegistry, readAutoCreateRegistry,
  writeAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { RuntimeSettings } from "./types.js";
import { awaitClosedProfileNativeRelease } from "../desktop/noiClosedProfileRelease.js";
import type { AutoCreateNoiProductionBridge } from "./autoCreateNoiProductionBridge.js";

async function isolated(run: (open: (bridge?: AutoCreateNoiProductionBridge) => ReturnType<typeof createAutoCreateProductionSupervisor>) => Promise<void>) {
  const old = process.env.LOCALAPPDATA;
  const dir = await mkdtemp(join(tmpdir(), "ac-restart-"));
  process.env.LOCALAPPDATA = dir;
  try {
    await run(bridge => createAutoCreateProductionSupervisor({ logFolder: dir, timeoutMs: 1000 } as RuntimeSettings, undefined, bridge));
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = old;
    await rm(dir, { recursive: true, force: true });
  }
}

function prior() {
  const state = emptyAutoCreateRegistry(1);
  state.generation = 3;
  state.mode = "running";
  state.slots.push({ slot: 1, operationId: "synthetic-op", ownerGeneration: 3, networkMode: "noi",
    state: "CREATING", noiStage: "CREATE_MAY_HAVE_RUN", accountState: "reserved",
    loginAttempts: 0, proxyFailureCount: 0, createdAt: state.updatedAt, updatedAt: state.updatedAt });
  return state;
}

test("production recovers an ambiguous Create through Stop and instance replacement", () => isolated(async open => {
  await writeAutoCreateRegistry(prior(), "fixture");
  const instance = open();
  assert.equal((await instance.status()).mode, "stopped");
  const receiver = { stops: 0 };
  instance["dependencies"].stopOwnedProfile = async () => { receiver.stops++; };
  const stopped = await instance.stop();
  assert.equal(stopped.stopCompletion?.phase, "owner-reconciliation");
  const restored = open();
  await restored.status();
  assert.deepEqual(restored["registry"]!.slots, (await readAutoCreateRegistry()).slots);
  assert.equal(restored["registry"]!.slots[0]?.noiStage, "CREATE_MAY_HAVE_RUN");
  assert.equal(restored["registry"]!.slots[0]?.ownerGeneration, 3);
  assert.equal(restored["registry"]!.generation, 4);
  assert.equal(receiver.stops, 0);
}));

test("production saves completion evidence across a fresh instance without an environment flag", () => isolated(async open => {
  const store = open()["controlStore"]!;
  await store.ensureCommitted();
  const base = { owner: { operationId: "synthetic-op", generation: 3 }, slot: 1, attemptId: "synthetic-op:login:1",
    profileId: "a".repeat(24), outcome: "handoff_unconfirmed" as const };
  const now = new Date().toISOString();
  const event = { ...base, eventId: autoCreateCompletionEventId(base), status: "pending" as const,
    receivedAt: now, updatedAt: now, attempts: 0 };
  await store.acceptCompletion(event);
  assert.deepEqual(await open()["controlStore"]!.pendingCompletions(), [event]);
}));

test("a stale production writer cannot erase a replacement owner during Stop", () => isolated(async open => {
  const stale = open();
  await stale.status();
  const replacement = prior();
  await writeAutoCreateRegistry(replacement, "replacement");
  assert.ok((await stale.stop()).stopIncomplete);
  assert.deepEqual((await readAutoCreateRegistry()).slots, replacement.slots);
}));

test("corrupt registry is preserved and blocks production initialization", () => isolated(async open => {
  await writeAutoCreateRegistry(prior(), "fixture");
  await writeFile(defaultAutoCreateRegistryPath(), "{");
  await assert.rejects(open().status(), /malformed/);
  assert.equal(await readFile(defaultAutoCreateRegistryPath(), "utf8"), "{");
}));

test("desktop startup, shutdown and Stop never purge ownership files", async () => {
  for (const file of ["main.ts", "ipc.ts"]) {
    const source = await readFile(new URL("../../src/desktop/" + file, import.meta.url), "utf8");
    assert.equal(source.includes("clearLegacyAutoCreateState("), false, file);
  }
});

test("production cannot infer release from companion readiness or a missing observer", () => isolated(async open => {
  const row = prior().slots[0]!;
  const signal = new AbortController().signal;
  const check = open()["dependencies"].confirmNoiSessionReleased;
  assert.ok(check);
  assert.equal(await check(row, signal), false);
}));

test("production requires an idle broker and an empty Native queue for the exact browser", () => isolated(async () => {
  let idle = false, drained = false;
  const inspected: Array<number | null> = [];
  const expected = "71:638000000000000000";
  const row = { ...prior().slots[0]!, noiProcessIdentity: expected };
  const stop = new AbortController();
  const { confirmNativeRelease } = await import("./autoCreateNoiProductionBridge.js");
  const check = () => confirmNativeRelease(row, stop.signal, {
    isIdle: () => idle,
    isNativePidDrained: (pid: number | null) => { inspected.push(pid); return drained; }
  });
  assert.equal(check(), false);
  idle = true;
  assert.equal(check(), false);
  drained = true;
  assert.equal(check(), true);
  assert.equal(inspected.at(-1), 71);
  row.noiProcessIdentity = "71:bad";
  assert.equal(check(), false);
  row.noiProcessIdentity = expected;
  stop.abort();
  assert.equal(check(), false);
}));
test("restarted production releases physically closed owners while Native cleanup remains pending", () => isolated(async open => {
  const state = prior();
  const row = state.slots[0]!;
  Object.assign(row, { slot: 3, state: "STALE_ISOLATED", noiStage: "BOOTSTRAP_PENDING", reviewReason: "start_unconfirmed",
    accountRuntimeId: "runtime", accountCorrelationId: "correlation", profileName: "fixture", profileId: "b".repeat(24) });
  const live = { ...row, slot: 4, operationId: "live-operation", profileName: "live-fixture", profileId: "c".repeat(24),
    accountRuntimeId: "live-runtime", accountCorrelationId: "live-correlation" };
  state.slots.push(live);
  state.mode = "stopped"; state.generation = 4;
  await writeAutoCreateRegistry(state, "restart-discard");
  let now = Date.now();
  let finishNative!: () => void;
  const receiver = new Set([row.profileId!, live.profileId!]);
  const instance = open({
    discardClosedProfile: async closed => {
      assert.equal(closed.operationId, row.operationId, "live peer must never be disposed");
      await new Promise<void>(resolve => { finishNative = () => { receiver.delete(closed.profileId!); resolve(); }; });
    },
    requiresProfileCdp: false,
    verifyOfferTerminal: async () => false,
    forOwner: () => { throw new Error("No work may restart while stopped"); }
  } as AutoCreateNoiProductionBridge);
  const internal = instance as any;
  internal.now = () => now;
  internal.dependencies.observeOwnedProfilesBatch = async () => new Map([[row.operationId, "stopped"], [live.operationId, "running"]]);
  internal.dependencies.inspectPhysicalProfile = async () => { throw new Error("Batch observation should serve both owners"); };
  await instance.status();
  const store = instance["controlStore"]!;
  await store.ensureCommitted();
  for (const owner of [row, live]) await store.recordWorkflowLease({
    owner: {generation:owner.ownerGeneration!,operationId:owner.operationId}, profileId:owner.profileId!,
    leaseId: owner.operationId+"-lease", revision:1,state:"active",startedAt:state.updatedAt,
    updatedAt:state.updatedAt,lastHeartbeatAt:state.updatedAt
  });
  const poll = async () => {
    await instance.reconcileStoppedReviews();
    assert.equal(instance.snapshot().mode, "stopped");
    return readAutoCreateRegistry();
  };
  const pending = await poll();
  assert.deepEqual(pending.slots.map(item=>item.operationId),[live.operationId]);
  assert.equal(await store.readWorkflowLease(row.operationId), null, "Native cleanup cannot retain the closed workflow lease");
  assert.deepEqual([...receiver],[row.profileId,live.profileId]);
  assert.equal(pending.closedNoiReviews?.length ?? 0,0);
  assert.equal((await poll()).slots.length,1,"pending Native cleanup cannot reclaim released capacity");
  finishNative();
  await new Promise(resolve=>setImmediate(resolve));
  const disk=await poll();
  assert.deepEqual(disk.slots.map(item=>item.operationId),[live.operationId]);
  assert.equal(disk.closedNoiReviews?.length ?? 0,0);
  assert.equal(await store.readWorkflowLease(row.operationId),null);
  assert.ok(await store.readWorkflowLease(live.operationId));
  assert.deepEqual([...receiver],[live.profileId]);
  await open().status();
  const restarted=await readAutoCreateRegistry();
  assert.deepEqual(restarted.slots.map(item=>item.operationId),[live.operationId]);
  assert.equal(restarted.closedNoiReviews?.length ?? 0,0);
}));

function failedUnboundCreate() {
  const state = prior();
  state.mode = "stopped";
  const owner = state.slots[0]!;
  Object.assign(owner, { state: "CLEANUP_PENDING", closeReason: "noi_proxy_request_failed",
    closeInitiator: "noi_pipeline", accountState: "discarded_exhausted", loginAttempts: 1,
    closeIntentId: autoCreateEffectId({ generation: 3, operationId: owner.operationId }, "NOI_PROXY_FAILURE_STOP") });
  return state;
}

test("explicit Stop archives failed unbound Create and releases capacity across restart", () => isolated(async open => {
  await writeAutoCreateRegistry(failedUnboundCreate(), "fixture");
  const instance = open();
  const calls: string[] = [];
  instance["dependencies"].discardClosedProfile = async () => { calls.push("discard"); };
  instance["dependencies"].stopOwnedProfile = async () => { calls.push("stop"); };
  const [a,b] = await Promise.all([instance.stop(), instance.stop()]);
  assert.equal(a.stopCompletion?.phase, "complete");
  assert.equal(b.stopCompletion?.phase, "complete");
  assert.deepEqual(calls, []);
  assert.deepEqual((await readAutoCreateRegistry()).slots, []);
  const folder = join(defaultAutoCreateRegistryPath(), "..", "auto-create-history");
  const files = await readdir(folder);
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(await readFile(join(folder, files[0]!), "utf8")).slots[0].noiStage, "CREATE_MAY_HAVE_RUN");
  const next = open();
  await next.status();
  assert.deepEqual(next["registry"]!.slots, []);
  Object.defineProperty(next, "schedule", {value: () => 1});
  const started = await next.start({ accountsText:"fresh@example.invalid\tfixture-pass\tJBSWY3DPEHPK3PXP" });
  assert.equal(started.mode,"running");
  await next.stop();
}));

for (const fault of ["archive","lease","intent","read","completion","late","save"]) {
  test("explicit Stop preserves unbound evidence on " + fault, () => isolated(async open => {
    const state = failedUnboundCreate();
    if (fault === "intent") state.slots[0]!.closeIntentId = "wrong";
    await writeAutoCreateRegistry(state,"fixture");
    const instance = open();
    await instance.status();
    if (fault === "archive") instance["dependencies"].archivePreviousRun = async () => { throw Error("disk"); };
    if (fault === "save") {
      const save = instance["saveRegistry"];
      Object.defineProperty(instance, "saveRegistry", {value: async (registry: Parameters<typeof save>[0], id: string) => {
        if (id.startsWith("stop-retire-")) throw Error("storage");
        return save(registry, id);
      }});
    }
    const store = instance["controlStore"]!;
    if (fault === "late") store.pendingCompletions = async () => {
      instance["lateCreations"].set("synthetic-op", {profile:{name:"late",profileId:"b".repeat(24)}} as any);
      return [];
    };
    if (fault === "lease") store.readWorkflowLease = async () => ({state:"active"} as any);
    if (fault === "read") store.readWorkflowLease = async () => { throw Error("storage"); };
    if (fault === "completion") store.pendingCompletions = async () => [{owner:{generation:3,operationId:"synthetic-op"}} as any];
    assert.notEqual((await instance.stop()).stopCompletion?.phase, "complete");
    assert.equal((await readAutoCreateRegistry()).slots[0]?.operationId,"synthetic-op");
  }));
}


test("production Stop resets only its batch assignments and preserves unrelated Quick Create", () => isolated(async open => {
  const { reserveAccountAssignments, readAccountAssignment } = await import("./accountAssignmentLedger.js");
  const state = emptyAutoCreateRegistry(1);
  state.generation = 1;
  await writeAutoCreateRegistry(state, "stop-reset-fixture");
  const account = { username: "batch@example.invalid", password: "fixture", totpSecret: "JBSWY3DPEHPK3PXP" };
  await reserveAccountAssignments([{ account, profile: "batch-profile" }],
    { jobId: "released-batch-operation", autoCreateRunId: state.runId });
  await reserveAccountAssignments([{ account: { ...account, username: "quick@example.invalid" }, profile: "quick-profile" }],
    { jobId: "quick-operation" });
  const stopped = await open().stop();
  assert.equal(stopped.stopCompletion?.phase, "complete");
  assert.equal(await readAccountAssignment(account.username), null);
  assert.equal((await readAccountAssignment("quick@example.invalid"))!.jobId, "quick-operation");
  assert.equal((await readAutoCreateRegistry()).assignmentResetPending, undefined);
}));
