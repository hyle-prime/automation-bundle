import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAutoCreateSuccessCleanupStore } from "./autoCreateSuccessCleanupStore.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";

const slot = (): AutoCreatePersistedSlot => ({ slot: 1, operationId: "synthetic-operation", ownerGeneration: 7,
  ownerRevision: 1, profileId: "0123456789abcdef01234567", profileName: "synthetic-profile",
  state: "CLEANUP_PENDING", closeReason: "terminal_success", closeIntentId: "synthetic-close",
  accountCorrelationId: "synthetic-correlation", accountRuntimeId: "synthetic-runtime", loginAttempts: 1,
  proxyFailureCount: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });

async function fixture(t: { after(fn: () => Promise<unknown>): void }) {
  const root = await mkdtemp(join(tmpdir(), "success-cleanup-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: createAutoCreateSuccessCleanupStore(root) };
}

test("committed owner dispatches once at receiver across concurrent store instances and restart", async t => {
  const { root, store } = await fixture(t);
  const owner = slot();
  await store.commitIntent(owner);
  let effects = 0;
  const results = await Promise.all(Array.from({ length: 8 }, async () => {
    const permitted = await createAutoCreateSuccessCleanupStore(root).claimDispatch(owner);
    if (permitted) effects++;
    return permitted;
  }));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(effects, 1);
  await createAutoCreateSuccessCleanupStore(root).commitIntent(owner);
  assert.equal(await createAutoCreateSuccessCleanupStore(root).claimDispatch(owner), false);
  const file = (await readdir(root)).find(name => name.endsWith(".json"))!;
  assert.equal(JSON.parse(await readFile(join(root, file), "utf8")).dispatch, "may_have_run");
});

test("crash after durable claim before receiver does not replay", async t => {
  const { root, store } = await fixture(t);
  await store.commitIntent(slot());
  assert.equal(await store.claimDispatch(slot()), true);
  let effects = 0;
  if (await createAutoCreateSuccessCleanupStore(root).claimDispatch(slot())) effects++;
  assert.equal(effects, 0);
});

test("missing intent and invalid ownership cannot grant dispatch", async t => {
  const { root, store } = await fixture(t);
  await assert.rejects(store.claimDispatch(slot()), /intent is missing/);
  assert.deepEqual(await readdir(root), []);
  await assert.rejects(store.commitIntent({ ...slot(), ownerGeneration: undefined }), /invalid/);
  await assert.rejects(store.commitIntent({ ...slot(), closeIntentId: undefined }), /invalid/);
});

test("all owner and process identity mismatches fail closed without overwriting intent", async t => {
  const { store } = await fixture(t);
  const owner = { ...slot(), localProfileDirectory: "C:/synthetic/profile", noiProcessIdentity: "123:12345678901234567" };
  await store.commitIntent(owner);
  for (const change of [{ profileId: "1123456789abcdef01234567" }, { profileName: "other" }, { slot: 2 },
    { accountCorrelationId: "other" }, { accountRuntimeId: "other" }, { loginAttempts: 2 },
    { localProfileDirectory: "C:/synthetic/other" }, { noiProcessIdentity: "124:12345678901234567" },
    { browserProcessIdentity: "other" }, { closeIntentId: "other" }]) {
    await assert.rejects(store.commitIntent({ ...owner, ...change }), /invalid/);
    await assert.rejects(store.claimDispatch({ ...owner, ...change }), /invalid/);
  }
  await assert.rejects(store.claimDispatch({ ...owner, ownerGeneration: 8 }), /missing/);
  await assert.rejects(store.claimDispatch({ ...owner, operationId: "other" }), /missing/);
  assert.equal(await store.claimDispatch(owner), true);
});

test("disk failure does not create intent or authorize receiver effect", async t => {
  const { root } = await fixture(t);
  const blocked = join(root, "blocked");
  await writeFile(blocked, "not a directory");
  const store = createAutoCreateSuccessCleanupStore(blocked);
  await assert.rejects(store.commitIntent(slot()));
  let effects = 0;
  await assert.rejects(async () => { if (await store.claimDispatch(slot())) effects++; });
  assert.equal(effects, 0);
});

test("malformed journal and unreadable journal never reset the claim", async t => {
  const { root, store } = await fixture(t);
  await store.commitIntent(slot());
  const file = join(root, (await readdir(root)).find(name => name.endsWith(".json"))!);
  await writeFile(file, "{corrupt");
  await assert.rejects(store.commitIntent(slot()), /malformed/);
  await assert.rejects(store.claimDispatch(slot()), /malformed/);
  assert.equal(await readFile(file, "utf8"), "{corrupt");
  await rm(file);
  await mkdir(file);
  await assert.rejects(store.claimDispatch(slot()));
});

test("journal allowlist excludes secret-bearing runtime fields and uses hashed operation path", async t => {
  const { root, store } = await fixture(t);
  await store.commitIntent({ ...slot(), operationId: "../../synthetic-operation",
    proxyMasked: "SYNTHETIC_PROXY_SECRET", lastError: "SYNTHETIC_PASSWORD_SECRET",
    accountMasked: "SYNTHETIC_EMAIL_SECRET" });
  const files = await readdir(root);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^7-[a-f0-9]{64}\.json$/);
  const raw = await readFile(join(root, files[0]!), "utf8");
  assert.doesNotMatch(raw, /SYNTHETIC_(PROXY|PASSWORD|EMAIL)_SECRET/);
});
