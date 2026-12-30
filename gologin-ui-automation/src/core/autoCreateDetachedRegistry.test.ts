import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { emptyAutoCreateRegistry, isAutoCreateRegistry, readAutoCreateRegistry, writeAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";

function owner(index = 1): AutoCreatePersistedSlot {
  return { slot: 1, operationId: `old-${index}`, ownerGeneration: 2, ownerRevision: 1,
    state: "WORKFLOW_ACTIVE", networkMode: "noi", profileName: `profile-${index}`,
    profileId: index.toString(16).padStart(24, "0"), workflowLeaseId: `lease-${index}`,
    workflowLeaseState: "active", workflowLeaseRevision: 1, loginAttempts: 1, proxyFailureCount: 0,
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
}

test("detached workflow identities survive restart with active and terminal receipts", async () => {
  const registry = emptyAutoCreateRegistry();
  registry.detachedNoiOwners = [owner(), { ...owner(2), state: "TERMINAL_SUCCESS",
    workflowLeaseState: "terminal_success", workflowLeaseRevision: 2, completionReceiptId: "receipt-2" }];
  const path = join(await mkdtemp(join(tmpdir(), "auto-create-detached-")), "registry.json");
  await writeAutoCreateRegistry(registry, "fixture-detach", path);
  assert.deepEqual((await readAutoCreateRegistry(path)).detachedNoiOwners, registry.detachedNoiOwners);
});

test("detached records use the same credential redaction as active slots", async () => {
  const registry = emptyAutoCreateRegistry();
  registry.detachedNoiOwners = [{ ...owner(), password: "fixture-secret", lastError: "fixture-secret" } as AutoCreatePersistedSlot];
  const path = join(await mkdtemp(join(tmpdir(), "auto-create-detached-")), "registry.json");
  await writeAutoCreateRegistry(registry, "fixture-redaction", path);
  assert.doesNotMatch(await readFile(path, "utf8"), /fixture-secret|password|lastError/);
});

test("historical owners can share slot positions and exceed nine records", () => {
  const registry = emptyAutoCreateRegistry();
  registry.detachedNoiOwners = Array.from({ length: 12 }, (_, i) => owner(i + 1));
  assert.equal(isAutoCreateRegistry(registry), true);
});

for (const invalid of [
  { profileId: undefined }, { profileName: "" }, { networkMode: "gologin" },
  { ownerGeneration: undefined }, { workflowLeaseId: undefined }, { workflowLeaseState: "invalid" },
  { workflowLeaseRevision: 0 }
]) test(`invalid detached identity is rejected: ${Object.keys(invalid)[0]}`, () => {
  const registry = emptyAutoCreateRegistry();
  registry.detachedNoiOwners = [{ ...owner(), ...invalid } as AutoCreatePersistedSlot];
  assert.equal(isAutoCreateRegistry(registry), false);
});

test("duplicate historical identities and identities overlapping live slots are rejected", () => {
  const registry = emptyAutoCreateRegistry();
  registry.detachedNoiOwners = [owner(), { ...owner(2), operationId: owner().operationId }];
  assert.equal(isAutoCreateRegistry(registry), false);
  registry.detachedNoiOwners = [owner(), { ...owner(2), profileId: owner().profileId }];
  assert.equal(isAutoCreateRegistry(registry), false);
  registry.detachedNoiOwners = [owner()];
  registry.slots = [owner()];
  assert.equal(isAutoCreateRegistry(registry), false);
});

test("email verification review records and salt survive disk reload", async () => {
  const registry = emptyAutoCreateRegistry();
  registry.reviewSalt = "a".repeat(64);
  registry.reviewRecords = [{ operationId: "operation-1", profileId: "1".repeat(24), profileName: "profile-1",
    accountMasked: "a***@example.invalid", accountReviewDigest: "b".repeat(64),
    reason: "email_verification_after_totp", closedAt: new Date().toISOString() }];
  const path = join(await mkdtemp(join(tmpdir(), "auto-create-review-")), "registry.json");
  await writeAutoCreateRegistry(registry, "fixture-review", path);
  const restored = await readAutoCreateRegistry(path);
  assert.deepEqual(restored.reviewRecords, registry.reviewRecords);
  assert.equal(restored.reviewSalt, registry.reviewSalt);
  assert.equal(isAutoCreateRegistry({ ...registry, reviewRecords: [{ ...registry.reviewRecords[0], reason: "wrong" }] }), false);
});
