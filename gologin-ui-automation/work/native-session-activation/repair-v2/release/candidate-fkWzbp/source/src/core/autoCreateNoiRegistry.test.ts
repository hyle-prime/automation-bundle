import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyAutoCreateRegistry, isAutoCreateRegistry, readAutoCreateRegistry, writeAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";

const requestId = "01234567-89ab-4cde-8fab-0123456789ab";
function slot(): AutoCreatePersistedSlot {
  return { slot: 1, operationId: "operation", ownerGeneration: 1, state: "STARTING", profileName: "profile",
    profileId: "0123456789abcdef01234567", loginAttempts: 0, proxyFailureCount: 0,
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" };
}

test("Nối checkpoint survives disk roundtrip; restart stays stopped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "noi-registry-test-"));
  try {
    const path = join(dir, "registry.json");
    const registry = emptyAutoCreateRegistry();
    registry.mode = "running";
    registry.slots = [{ ...slot(), networkMode: "noi", noiStage: "PROXY_MAY_HAVE_RUN", noiRequestId: requestId }];
    await writeAutoCreateRegistry(registry, "fixture", path);
    const stored = JSON.parse(await readFile(path, "utf8"));
    assert.equal(stored.slots[0].networkMode, "noi");
    assert.equal(stored.slots[0].noiStage, "PROXY_MAY_HAVE_RUN");
    assert.equal(stored.slots[0].noiRequestId, requestId);
    const restored = await readAutoCreateRegistry(path);
    assert.equal(restored.mode, "stopped");
    assert.equal(restored.slots[0]?.noiRequestId, requestId);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("legacy GoLogin slots remain valid without a mode", () => {
  const registry = emptyAutoCreateRegistry(); registry.slots = [slot()];
  assert.equal(isAutoCreateRegistry(registry), true);
});

for (const field of ["profileName", "accountCorrelationId", "accountRuntimeId"] as const) {
  test(`legacy registry rejects non-string ${field} rather than treating it as missing`, () => {
    const registry = emptyAutoCreateRegistry();
    registry.slots = [{ ...slot(), [field]: 42 } as unknown as AutoCreatePersistedSlot];
    assert.equal(isAutoCreateRegistry(registry), false);
  });
}

for (const field of ["operationId", "profileId", "accountCorrelationId"] as const) {
  test(`legacy registry rejects two live slots claiming the same ${field}`, () => {
    const registry = emptyAutoCreateRegistry();
    const first = { ...slot(), accountCorrelationId: "ledger-a" };
    const second = { ...slot(), slot: 2, operationId: "other-operation", profileName: "other-profile",
      profileId: "abcdefabcdefabcdefabcdef", accountCorrelationId: "ledger-b" };
    second[field] = first[field]!;
    registry.slots = [first, second];
    assert.equal(isAutoCreateRegistry(registry), false);
  });
}

test("conflicting legacy registry fails closed without modifying evidence on disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "noi-registry-conflict-"));
  try {
    const path = join(dir, "registry.json");
    const registry = emptyAutoCreateRegistry();
    registry.slots = [slot(), { ...slot(), slot: 2, profileId: "abcdefabcdefabcdefabcdef" }];
    const evidence = JSON.stringify(registry);
    await writeFile(path, evidence, "utf8");
    await assert.rejects(readAutoCreateRegistry(path));
    assert.equal(await readFile(path, "utf8"), evidence);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a detached owner and an active slot cannot claim the same account", () => {
  const registry = emptyAutoCreateRegistry();
  const first = { ...slot(), accountCorrelationId: "ledger-a" };
  registry.slots = [first];
  registry.detachedNoiOwners = [{ ...slot(), slot: 2, operationId: "old-operation",
    profileName: "old-profile", profileId: "abcdefabcdefabcdefabcdef", accountCorrelationId: "ledger-a",
    networkMode: "noi", state: "WORKFLOW_ACTIVE", workflowLeaseId: "old-lease", workflowLeaseState: "active",
    workflowLeaseRevision: 1 }];
  assert.equal(isAutoCreateRegistry(registry), false);
});

test("terminal tombstone survives disk roundtrip without any slot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "noi-receipt-test-"));
  try {
    const path = join(dir, "registry.json");
    const registry = emptyAutoCreateRegistry();
    registry.noiOfferReceipts = [{ terminalId: "offer-exhausted:operation", operationId: "operation",
      profileId: "0123456789abcdef01234567", generation: 1, requestId, revision: "r1", observationId: "o1", attemptId: "a1", documentId: "d1" }];
    await writeAutoCreateRegistry(registry, "receipt", path);
    const restored = await readAutoCreateRegistry(path);
    assert.deepEqual(restored.noiOfferReceipts, registry.noiOfferReceipts);
    assert.deepEqual(restored.slots, []);
    restored.noiOfferReceipts!.push({ ...restored.noiOfferReceipts![0]! });
    assert.equal(isAutoCreateRegistry(restored), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("reject incomplete, malformed or cross-mode Nối checkpoints", () => {
  const registry = emptyAutoCreateRegistry();
  const values: Partial<AutoCreatePersistedSlot>[] = [
    { networkMode: "gologin", noiStage: "BOOTSTRAP_PENDING" },
    { networkMode: "noi", noiStage: "PROXY_MAY_HAVE_RUN" },
    { networkMode: "noi", noiStage: "PROXY_MAY_HAVE_RUN", noiRequestId: "not-a-uuid" },
    { networkMode: "noi", noiStage: "BOOTSTRAP_PENDING", profileId: undefined },
    { networkMode: "gologin", noiRequestId: requestId }
  ];
  for (const value of values) {
    registry.slots = [{ ...slot(), ...value }];
    assert.equal(isAutoCreateRegistry(registry), false);
  }
});

test("deadline dispatch without identity or close intent is invalid on disk", () => {
  const registry = emptyAutoCreateRegistry();
  const claimed = { ...slot(), state: "CLEANUP_PENDING" as const, deadlineStopDispatch: "may_have_run" as const,
    closeIntentId: "deadline-intent" };
  registry.slots = [claimed];
  assert.equal(isAutoCreateRegistry(registry), true);
  for (const key of ["closeIntentId", "profileId", "profileName"] as const) {
    registry.slots = [{ ...claimed, [key]: undefined }];
    assert.equal(isAutoCreateRegistry(registry), false, key);
  }
});

test("process history and both ambiguous dispatches survive restart without changing legacy slots", async t => {
  const dir = await mkdtemp(join(tmpdir(), "process-roundtrip-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "registry.json");
  const registry = emptyAutoCreateRegistry();
  const record: AutoCreatePersistedSlot = { ...slot(), state: "CLEANUP_PENDING",
    browserProcessIdentity: "4242:638712864000000000", cleanupStopDispatch: "may_have_run",
    closeReceiptId: "receipt-1", cleanupCacheDispatch: "may_have_run" };
  registry.slots = [record];
  await writeAutoCreateRegistry(registry, "fixture", path);
  const restored = await readAutoCreateRegistry(path);
  assert.deepEqual(restored.slots, [record]);
  for (const state of ["WORKFLOW_ACTIVE", "CLOSE_OBSERVED", "TERMINAL_SUCCESS", "TERMINAL_FAILURE", "STALE_ISOLATED"] as const) {
    registry.slots = [{ ...record, state }];
    await writeAutoCreateRegistry(registry, "fixture", path);
    assert.deepEqual((await readAutoCreateRegistry(path)).slots, registry.slots);
  }
  for (const invalid of [
    { browserProcessIdentity: "4294967296:638712864000000000" }, { browserProcessIdentity: "4242" }, { browserProcessIdentity: "0:638712864000000000" },
    { profileId: undefined }, { networkMode: "noi" }, { cleanupStopDispatch: "sent" },
    { cleanupCacheDispatch: "sent" }, { closeReceiptId: undefined }, { state: "STARTING" }
  ]) {
    assert.equal(isAutoCreateRegistry({ ...registry, slots: [{ ...record, ...invalid }] }), false, JSON.stringify(invalid));
  }
  registry.slots = [slot()];
  await writeAutoCreateRegistry(registry, "fixture", path);
  assert.deepEqual((await readAutoCreateRegistry(path)).slots, [slot()]);
});
