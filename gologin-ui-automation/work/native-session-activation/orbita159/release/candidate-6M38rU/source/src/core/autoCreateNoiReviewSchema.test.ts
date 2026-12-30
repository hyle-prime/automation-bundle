import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { autoCreateEffectId } from "./autoCreateControlStore.js";
import { emptyAutoCreateRegistry, isAutoCreateRegistry, isClosedNoiReview, readAutoCreateRegistry,
  registryForDisk, writeAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";

const bootstrap: AutoCreatePersistedSlot = {
  slot: 3, operationId: "bootstrap", ownerGeneration: 1, ownerRevision: 3, networkMode: "noi",
  profileName: "profile-1", profileId: "a".repeat(24), accountRuntimeId: "runtime-1", accountCorrelationId: "corr-1",
  state: "STALE_ISOLATED", noiStage: "BOOTSTRAP_PENDING", accountState: "reserved", reviewReason: "start_unconfirmed",
  loginAttempts: 1, proxyFailureCount: 0, createdAt: new Date(0).toISOString(),
  updatedAt: new Date(1200000).toISOString(), closedObservedAt: new Date(1205000).toISOString()
};
const expired: AutoCreatePersistedSlot = {
  ...bootstrap, operationId: "expired", profileName: "profile-2", profileId: "b".repeat(24),
  accountRuntimeId: "runtime-2", accountCorrelationId: "corr-2", state: "CLEANUP_PENDING", reviewReason: undefined,
  noiStage: "LOGIN_DISPATCHED", accountState: "login_pending", noiRequestId: "00000000-0000-4000-8000-000000000001",
  closeReason: "slot_expired", closeInitiator: "slot_deadline", deadlineStopDispatch: "may_have_run",
  closeIntentId: autoCreateEffectId({ generation: 1, operationId: "expired" }, "SLOT_EXPIRY_STOP")
};

test("closed Nối reviews persist capacity reuse and the exact expiry claim without runtime secrets", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "noi-review-")), "registry.json");
  const registry = { ...emptyAutoCreateRegistry(), generation: 2, closedNoiReviews: [
    { ...bootstrap, password: "runtime-canary", lastError: "runtime-canary" }, expired
  ] };
  await writeAutoCreateRegistry(registry, "review", path);
  const restored = await readAutoCreateRegistry(path);
  assert.deepEqual(restored.closedNoiReviews, JSON.parse(JSON.stringify([bootstrap, expired])));
  assert.equal(restored.slots.length, 0);
  assert.doesNotMatch(await readFile(path, "utf8"), /runtime-canary|password|lastError/);
  assert.ok(isClosedNoiReview({ ...bootstrap, reviewReason: "retry_unconfirmed" }));
  assert.deepEqual(registryForDisk(restored), restored);
});

test("closed reviews fail closed on incomplete identities, leases, committed results or mixed effects", () => {
  for (const row of [bootstrap, expired]) {
    assert.ok(isClosedNoiReview(row));
    for (const patch of [{ ownerGeneration: undefined }, { operationId: " " }, { accountRuntimeId: "" },
      { accountCorrelationId: undefined }, { profileId: undefined }, { slot: 0 }, { closedObservedAt: "bad" },
      { workflowLeaseRevision: 1 }, { workflowLeaseId: "lease" }, { workflowLeaseState: "active" },
      { workflowLeaseUpdatedAt: row.updatedAt }, { closeReceiptId: "receipt" }, { completionReceiptId: "receipt" },
      { lastCompletionEventId: "event" }, { noiCloseDispatch: "may_have_run" }, { cleanupIntentAt: row.updatedAt }]) {
      const registry = { ...emptyAutoCreateRegistry(), closedNoiReviews: [{ ...row, ...patch }] };
      assert.equal(isAutoCreateRegistry(registry), false, Object.keys(patch)[0]);
    }
  }
  for (const row of [{ ...bootstrap, noiRequestId: expired.noiRequestId }, { ...bootstrap, closeIntentId: "other" },
    { ...expired, closeIntentId: "wrong" }, { ...expired, deadlineStopDispatch: undefined },
    { ...expired, closeInitiator: "manual" }, { ...expired, ownerGeneration: 2 }]) {
    assert.equal(isClosedNoiReview(row), false);
  }
});

test("a closed review cannot collide with current or detached identities", () => {
  const registry = { ...emptyAutoCreateRegistry(), generation: 2, closedNoiReviews: [bootstrap] };
  assert.ok(isAutoCreateRegistry({ ...registry, slots: [expired] }));
  for (const key of ["operationId", "profileId", "accountCorrelationId", "accountRuntimeId"] as const) {
    const collision = { ...expired, [key]: bootstrap[key] };
    assert.equal(isAutoCreateRegistry({ ...registry, slots: [collision] }), false, key);
    assert.equal(isAutoCreateRegistry({ ...registry, detachedNoiOwners: [{ ...collision, state: "WORKFLOW_ACTIVE",
      workflowLeaseState: "active", workflowLeaseId: "lease", workflowLeaseRevision: 1 }] }), false, key);
  }
  assert.throws(() => registryForDisk({ ...registry, closedNoiReviews: [bootstrap, bootstrap] }));
  assert.equal(isAutoCreateRegistry({ ...registry, closedNoiReviews: {} }), false);
  assert.ok(isAutoCreateRegistry(emptyAutoCreateRegistry()));
});
