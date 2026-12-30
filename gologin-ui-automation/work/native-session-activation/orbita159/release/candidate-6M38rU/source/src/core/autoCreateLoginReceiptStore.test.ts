import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLoginReceiptStore, type LoginReceiptIdentity } from "./autoCreateLoginReceiptStore.js";

const identity: LoginReceiptIdentity = { generation: 1, operationId: "fixture-owner", slot: 1,
  profileId: "a".repeat(24), accountCorrelationId: "opaque_account_correlation", attempt: 1,
  bridgeAttemptId: "fixture_attempt_1" };

test("closed profile receipts are deleted and late writers cannot restore them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "discarded-login-receipt-"));
  try {
    const path = join(dir, "receipt.json");
    const writer = createLoginReceiptStore(path), cleanup = createLoginReceiptStore(path);
    const other = { ...identity, generation: 2, operationId: "live-owner", profileId: "b".repeat(24) };
    await writer.record(identity, "logged_in", "login_success");
    await writer.record(other, "logged_in", "login_success");
    await cleanup.forgetOwner(identity, identity.profileId);
    await cleanup.forgetOwner(identity, identity.profileId);
    assert.deepEqual((await writer.list()).map(row => row.operationId), ["live-owner"]);
    await assert.rejects(writer.record(identity, "logged_in", "login_success"), /AC_OWNER_DISCARDED/);
    assert.doesNotMatch(await readFile(path, "utf8"), /fixture-owner|discarded|tombstone/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("receipt survives restart, deduplicates, and isolates contradictory outcomes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "auto-create-login-receipt-"));
  try {
    const path = join(dir, "receipt.json");
    const first = createLoginReceiptStore(path);
    assert.equal(await first.record(identity, "logged_in", "login_success"), "stored");
    const restarted = createLoginReceiptStore(path);
    assert.equal(await restarted.record(identity, "logged_in", "login_success"), "duplicate");
    assert.equal((await restarted.list()).length, 1);
    assert.equal(await restarted.record(identity, "logged_in", "manual_action_required"), "conflict");
    const [receipt] = await createLoginReceiptStore(path).list();
    assert.equal(receipt?.conflict, true);
    assert.equal(receipt?.status, "login_success");
    assert.doesNotMatch(await readFile(path, "utf8"), /password|totp|nonce|cookie/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("malformed journal fails closed and preserves original evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "auto-create-login-receipt-invalid-"));
  try {
    const path = join(dir, "receipt.json");
    const evidence = JSON.stringify({ version: 1, receipts: [] });
    await writeFile(path, evidence, "utf8");
    const store = createLoginReceiptStore(path);
    await assert.rejects(store.record(identity, "logged_in", "login_success"));
    assert.equal(await readFile(path, "utf8"), evidence);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
