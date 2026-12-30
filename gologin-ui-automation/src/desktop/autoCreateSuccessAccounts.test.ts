import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { appendFile, link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSuccessAccounts } from "./autoCreateSuccessAccounts.js";
import { canClearSuccessAccounts } from "./autoCreateClearGuard.js";
import { createSuccessCountReader } from "./autoCreateSuccessCount.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "operator-success-list-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "success_accounts.txt");
  return { root, file, store: createSuccessAccounts(file), count: createSuccessCountReader(file) };
}

test("list handles missing files and preserves order, duplicates, and case across line endings", async t => {
  const { file, store, count } = await fixture(t);
  assert.deepEqual(await store.list(), { rows: [], version: "" });
  assert.equal(await store.clear(""), "changed");
  await writeFile(file, "\uFEFF  A@example.test \r\n \nB@example.test\rA@example.test");
  const snapshot = await store.list();
  assert.deepEqual(snapshot?.rows, ["A@example.test", "B@example.test", "A@example.test"]);
  assert.equal(await count(), snapshot?.rows.length);
});

test("an append, identical-length replacement, missing or invalid version cannot erase newer data", async t => {
  const { file, store } = await fixture(t);
  await writeFile(file, "a@example.test");
  const old = await store.list();
  await writeFile(file, "b@example.test");
  assert.equal(await store.clear(old?.version), "changed");
  const current = await store.list();
  await appendFile(file, "\nc@example.test");
  for (const token of [current?.version, undefined, {}, file]) assert.equal(await store.clear(token), "changed");
  assert.equal(await readFile(file, "utf8"), "b@example.test\nc@example.test");
});

test("clear respects native pending receipts, empties only the previewed file and invalidates counts", async t => {
  const { root, file, store, count } = await fixture(t);
  const pending = join(root, "auto_create_success_pending.jsonl");
  const other = join(root, "other.txt");
  await writeFile(file, "a@example.test\r\nb@example.test\n");
  await writeFile(other, "keep");
  const before = await store.list();
  assert.equal(await count(), 2);
  await writeFile(pending, "{}\n");
  assert.equal(await store.clear(before?.version), "busy");
  assert.equal(await count(), 2);
  await writeFile(pending, "");
  assert.equal(await store.clear(before?.version), "cleared");
  assert.equal(await readFile(file, "utf8"), "");
  assert.equal(await count(), 0);
  assert.equal(await store.clear(before?.version), "changed");
  assert.equal(await readFile(other, "utf8"), "keep");
  await appendFile(file, "later@example.test\n");
  assert.equal(await count(), 1);
  assert.equal(await store.clear(before?.version), "changed");
});

test("fresh files without a pending log support one successful clear across two callers", async t => {
  const { file, store } = await fixture(t);
  await writeFile(file, "winner@example.test\n");
  const version = (await store.list())?.version;
  const results = await Promise.all([store.clear(version), createSuccessAccounts(file).clear(version)]);
  assert.deepEqual(results.sort(), ["changed", "cleared"]);
});

test("directories, bad encoding and shared hard links fail closed", async t => {
  const { root, file, store, count } = await fixture(t);
  assert.equal(await createSuccessAccounts(root).list(), null);
  await writeFile(file, Buffer.from([0xff]));
  assert.equal(await store.list(), null);
  assert.equal(await count(), null);
  await writeFile(file, "keep@example.test");
  const version = (await store.list())?.version;
  await link(file, join(root, "other.txt"));
  assert.equal(await store.list(), null);
  assert.equal(await count(), null);
  assert.equal(await store.clear(version), "failed");
  assert.equal(await readFile(file, "utf8"), "keep@example.test");
});

test("deletion is unavailable while status is unresolved, running, paused or still draining", () => {
  const idle = { mode: "stopped" as const, busy: false, activeOwnedProfiles: 0, reservedSlots: 0 };
  assert.equal(canClearSuccessAccounts(idle), true);
  assert.equal(canClearSuccessAccounts(null), false);
  for (const patch of [{ mode: "running" }, { mode: "paused" }, { busy: true },
    { activeOwnedProfiles: 1 }, { reservedSlots: 1 }, { pendingNoiWorkflowCount: 1 },
    { stopIncomplete: { phase: "drain", pendingTasks: 1 } }] as const) {
    assert.equal(canClearSuccessAccounts({ ...idle, ...patch }), false);
  }
});
