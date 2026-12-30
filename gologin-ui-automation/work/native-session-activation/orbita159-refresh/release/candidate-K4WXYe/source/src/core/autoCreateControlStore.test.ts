import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  autoCreateCompletionEventId,
  autoCreateSafetyV2Enabled,
  createAutoCreateControlStore,
  type AutoCreateDurableCompletion,
  type AutoCreateWorkflowLease
} from "./autoCreateControlStore.js";

async function fixture(run: (input: { store: ReturnType<typeof createAutoCreateControlStore>; now: string }) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-control-v2-"));
  try {
    const store = createAutoCreateControlStore(join(directory, "control.json"));
    await store.ensureCommitted();
    await run({ store, now: "2026-01-01T00:00:00.000Z" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function completion(now: string): AutoCreateDurableCompletion {
  const base = { owner: { generation: 3, operationId: "operation-1" }, slot: 1,
    attemptId: "operation-1:login:1", profileId: "1".padStart(24, "0"),
    accountCorrelationId: "opaque-correlation", outcome: "success" as const };
  return { ...base, eventId: autoCreateCompletionEventId(base), status: "pending", attempts: 0,
    receivedAt: now, updatedAt: now };
}

test("safety v2 is opt-in", () => {
  assert.equal(autoCreateSafetyV2Enabled({}), false);
  assert.equal(autoCreateSafetyV2Enabled({ AUTO_CREATE_SAFETY_V2: "1" }), true);
});

test("discarding a closed owner deletes its lease and events while preserving the reused slot", () => fixture(async ({ store, now }) => {
  const old = completion(now);
  const replacement = { ...old, owner: { generation: 4, operationId: "replacement-operation" },
    profileId: "b".repeat(24), attemptId: "replacement-login" };
  replacement.eventId = autoCreateCompletionEventId(replacement);
  await store.acceptCompletion(old);
  await store.acceptCompletion(replacement);
  await store.recordWorkflowLease({ leaseId: "old-lease", owner: old.owner, profileId: old.profileId,
    revision: 1, state: "active", startedAt: now, updatedAt: now, lastHeartbeatAt: now });
  await store.forgetOwner!(old.owner, old.profileId);
  await store.forgetOwner!(old.owner, old.profileId);
  assert.equal(await store.readWorkflowLease(old.owner.operationId), null);
  assert.deepEqual((await store.pendingCompletions()).map(event => event.eventId), [replacement.eventId]);
  await assert.rejects(store.acceptCompletion(old), /AC_OWNER_DISCARDED/);
  await assert.rejects(store.recordWorkflowLease({ leaseId: "late-lease", owner: old.owner, profileId: old.profileId,
    revision: 8, state: "active", startedAt: now, updatedAt: now, lastHeartbeatAt: now }), /AC_OWNER_DISCARDED/);
}));

test("discarded owner cancellation is shared by journal adapters without saving a tombstone", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discarded-control-"));
  try {
    const path = join(directory, "control.json");
    const writer = createAutoCreateControlStore(path), cleanup = createAutoCreateControlStore(path);
    await writer.ensureCommitted();
    const event = completion("2026-01-01T00:00:00.000Z");
    await writer.acceptCompletion(event);
    await cleanup.forgetOwner!(event.owner, event.profileId);
    await assert.rejects(writer.acceptCompletion(event), /AC_OWNER_DISCARDED/);
    const persisted = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(persisted.completions, {});
    assert.deepEqual(persisted.leases, {});
    assert.deepEqual(persisted.receipts, {});
    assert.doesNotMatch(JSON.stringify(persisted), /operation-1|discarded|tombstone/);
    const newer = { ...event, owner: { ...event.owner, generation: 4 } };
    newer.eventId = autoCreateCompletionEventId(newer);
    await writer.acceptCompletion(newer);
    await cleanup.forgetOwner!(event.owner, event.profileId);
    assert.equal((await writer.pendingCompletions()).length, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("technical Noi rotation uncertainty survives durable completion readback",()=>fixture(async({store,now})=>{
 const event=completion(now);
 event.outcome="noi_rotation_unconfirmed";
 event.eventId=autoCreateCompletionEventId(event);
 await store.acceptCompletion(event);
 assert.equal((await store.pendingCompletions())[0]?.outcome,"noi_rotation_unconfirmed");
}));

test("prepared migration blocks effects until an explicit commit marker is durable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-control-migration-"));
  try {
    const store = createAutoCreateControlStore(join(directory, "control.json"));
    const event = completion("2026-01-01T00:00:00.000Z");
    await assert.rejects(store.acceptCompletion(event), /migration is not committed/);
    await store.ensureCommitted();
    assert.equal((await store.acceptCompletion(event)).status, "pending");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("completion acceptance is idempotent and a conflicting identity is isolated", () => fixture(async ({ store, now }) => {
  const event = completion(now);
  assert.equal((await store.acceptCompletion(event)).status, "pending");
  assert.equal((await store.acceptCompletion(event)).status, "pending");
  const conflict = { ...event, profileId: "2".padStart(24, "0") };
  assert.equal((await store.acceptCompletion(conflict)).status, "isolated");
  assert.equal((await store.pendingCompletions()).length, 0);
}));

test("same completion key with different account correlation is isolated across restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-correlation-"));
  try {
    const path = join(directory, "control.json");
    const store = createAutoCreateControlStore(path);
    await store.ensureCommitted();
    const event = completion("2026-01-01T00:00:00.000Z");
    await store.acceptCompletion(event);
    const restored = createAutoCreateControlStore(path);
    const conflict = await restored.acceptCompletion({ ...event, accountCorrelationId: "different-account" });
    assert.equal(conflict.status, "isolated");
    assert.equal(conflict.reasonCode, "completion_identity_conflict");
    assert.deepEqual(await restored.pendingCompletions(), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a conflicting duplicate cannot erase a committed receipt", () => fixture(async ({ store, now }) => {
  const event = completion(now);
  await store.acceptCompletion(event);
  await store.markCompletion(event.eventId, "committed", { receiptId: "receipt-original" });
  const conflicting = await store.acceptCompletion({ ...event, accountCorrelationId: "different-account" });
  assert.equal(conflicting.status, "isolated");
  assert.equal(conflicting.reasonCode, "completion_identity_conflict");
  const original = await store.acceptCompletion(event);
  assert.equal(original.status, "committed");
  assert.equal(original.receiptId, "receipt-original");
  assert.deepEqual(await store.pendingCompletions(), []);
}));

test("a completion cannot be persisted with an event ID belonging to another owner", () => fixture(async ({ store, now }) => {
  const forged = { ...completion(now), eventId: "unrelated-event-id" };
  await assert.rejects(store.acceptCompletion(forged));
  assert.deepEqual(await store.pendingCompletions(), []);
}));

test("a mismatched completion storage key fails closed and preserves the file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-control-key-"));
  try {
    const path = join(directory, "control.json");
    const store = createAutoCreateControlStore(path);
    await store.ensureCommitted();
    const event = completion("2026-01-01T00:00:00.000Z");
    await store.acceptCompletion(event);
    const state = JSON.parse(await readFile(path, "utf8"));
    state.completions = { "wrong-key": state.completions[event.eventId] };
    const evidence = JSON.stringify(state);
    await writeFile(path, evidence, "utf8");
    await assert.rejects(store.pendingCompletions());
    assert.equal(await readFile(path, "utf8"), evidence);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a mismatched lease storage key cannot be interpreted as absent lease", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-lease-key-"));
  try {
    const path = join(directory, "control.json");
    const store = createAutoCreateControlStore(path);
    await store.ensureCommitted();
    const now = "2026-01-01T00:00:00.000Z";
    const lease: AutoCreateWorkflowLease = { leaseId: "lease-1", owner: { generation: 3, operationId: "operation-1" },
      profileId: "1".padStart(24, "0"), revision: 1, state: "active", startedAt: now, updatedAt: now, lastHeartbeatAt: now };
    await store.recordWorkflowLease(lease);
    const state = JSON.parse(await readFile(path, "utf8"));
    state.leases = { "wrong-key": state.leases[lease.owner.operationId] };
    const evidence = JSON.stringify(state);
    await writeFile(path, evidence, "utf8");
    await assert.rejects(store.readWorkflowLease("operation-1"));
    assert.equal(await readFile(path, "utf8"), evidence);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const field of ["completions", "leases", "receipts"] as const) {
  test(`an array instead of a ${field} map fails closed`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "auto-create-control-shape-"));
    try {
      const path = join(directory, "control.json");
      const store = createAutoCreateControlStore(path);
      await store.ensureCommitted();
      const state = JSON.parse(await readFile(path, "utf8"));
      state[field] = [];
      const evidence = JSON.stringify(state);
      await writeFile(path, evidence, "utf8");
      await assert.rejects(store.pendingCompletions());
      assert.equal(await readFile(path, "utf8"), evidence);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}

test("retryable completion remains durable until committed", () => fixture(async ({ store, now }) => {
  const event = completion(now);
  await store.acceptCompletion(event);
  await store.markCompletion(event.eventId, "retryable", {
    reasonCode: "temporary", nextAttemptAt: "2026-01-01T00:00:01.000Z"
  });
  const [retry] = await store.pendingCompletions();
  assert.equal(retry?.attempts, 1);
  assert.equal(retry?.reasonCode, "temporary");
  await store.markCompletion(event.eventId, "committed", { receiptId: "receipt-1" });
  assert.deepEqual(await store.pendingCompletions(), []);
  await store.markCompletion(event.eventId, "retryable", { reasonCode: "late" });
  assert.deepEqual(await store.pendingCompletions(), []);
}));

test("two attempts with the same outcome receive different durable event IDs", () => fixture(async ({ store, now }) => {
  const first = completion(now);
  const second = { ...first, attemptId: "operation-1:login:2" };
  second.eventId = autoCreateCompletionEventId({ owner: second.owner, attemptId: second.attemptId,
    slot: second.slot, profileId: second.profileId, accountCorrelationId: second.accountCorrelationId,
    outcome: second.outcome });
  assert.notEqual(first.eventId, second.eventId);
  await store.acceptCompletion(first);
  await store.acceptCompletion(second);
  assert.equal((await store.pendingCompletions()).length, 2);
}));

test("active workflow lease rejects a different lease and stale revisions", () => fixture(async ({ store, now }) => {
  const lease: AutoCreateWorkflowLease = {
    leaseId: "lease-1", owner: { generation: 3, operationId: "operation-1" },
    profileId: "1".padStart(24, "0"), revision: 1, state: "active",
    startedAt: now, updatedAt: now, lastHeartbeatAt: now
  };
  assert.equal((await store.recordWorkflowLease(lease)).leaseId, "lease-1");
  assert.equal((await store.recordWorkflowLease({ ...lease, leaseId: "other", revision: 2 })).leaseId, "lease-1");
  assert.equal((await store.recordWorkflowLease({ ...lease, revision: 2,
    state: "terminal_success", terminalReceiptId: "terminal-1" })).state, "terminal_success");
  assert.equal((await store.recordWorkflowLease({ ...lease, revision: 1 })).state, "terminal_success");
  assert.equal((await store.recordWorkflowLease({ ...lease, revision: 3 })).state, "terminal_success");
  assert.equal((await store.recordWorkflowLease({ ...lease, revision: 4, state: "terminal_failure" })).state,
    "terminal_success");
}));

test("retryable completion survives a store restart and commits without a second event", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-control-restart-"));
  const path = join(directory, "control.json");
  try {
    const first = createAutoCreateControlStore(path);
    await first.ensureCommitted();
    const event = completion("2026-01-01T00:00:00.000Z");
    await first.acceptCompletion(event);
    await first.markCompletion(event.eventId, "retryable", {
      reasonCode: "temporary", nextAttemptAt: "2026-01-01T00:00:01.000Z"
    });
    const restored = createAutoCreateControlStore(path);
    assert.deepEqual((await restored.pendingCompletions()).map((item) => item.eventId), [event.eventId]);
    await restored.markCompletion(event.eventId, "committed", { receiptId: "receipt-after-restart" });
    assert.deepEqual(await createAutoCreateControlStore(path).pendingCompletions(), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("late completions stay in the retired Operator session", async () => {
  const old = createAutoCreateControlStore(null);
  const next = createAutoCreateControlStore(null);
  await Promise.all([old.ensureCommitted(), next.ensureCommitted()]);
  await old.acceptCompletion(completion("2026-01-01T00:00:00.000Z"));
  assert.equal((await old.pendingCompletions()).length, 1);
  assert.deepEqual(await next.pendingCompletions(), []);
});
