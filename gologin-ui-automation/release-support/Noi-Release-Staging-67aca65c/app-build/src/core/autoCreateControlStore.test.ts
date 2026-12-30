import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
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

