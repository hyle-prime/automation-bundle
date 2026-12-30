import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { autoCreateCompletionEventId, createAutoCreateControlStore } from "./autoCreateControlStore.js";

async function journal(t: TestContext) {
  const directory = await fs.mkdtemp(join(tmpdir(), "control-audit-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return join(directory, "control.json");
}

for (const persistent of [false, true]) {
  test(`release reconciles exact owner after ${persistent ? "persistent" : "one"} EIO`, async t => {
    const path = await journal(t);
    const read = fs.readFile;
    let faults = 0;
    try {
      t.mock.method(fs, "readFile", async (...args: unknown[]) => {
        if (args[0] === path + ".lock" && (persistent || !faults)) {
          faults++;
          throw Object.assign(new Error("fake EIO"), { code: "EIO" });
        }
        return Reflect.apply(read, fs, args);
      });
      syncBuiltinESMExports();
      const result = createAutoCreateControlStore(path).ensureCommitted();
      if (persistent) {
        await assert.rejects(result, { code: "EIO" });
        await fs.access(path + ".lock");
      } else {
        await result;
        await assert.rejects(fs.access(path + ".lock"), { code: "ENOENT" });
      }
      assert.ok(faults > 0);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    await createAutoCreateControlStore(path).ensureCommitted();
    await assert.rejects(fs.access(path + ".lock"), { code: "ENOENT" });
  });
}

test("late retry and receipt cannot overwrite a conflict after reopening", async t => {
  const path = await journal(t);
  const store = createAutoCreateControlStore(path);
  await store.ensureCommitted();
  const input = { owner: { operationId: "owner", generation: 1 }, attemptId: "a",
    slot: 1, profileId: "a".repeat(24), outcome: "success" as const };
  const eventId = autoCreateCompletionEventId(input);
  const now = new Date().toISOString();
  const event = { ...input, eventId, status: "pending" as const, attempts: 0, receivedAt: now, updatedAt: now };
  await store.acceptCompletion(event);
  const isolated = await store.acceptCompletion({ ...event, outcome: "failed" });
  assert.equal(isolated.status, "isolated");
  const reopened = createAutoCreateControlStore(path);
  await store.markCompletion(eventId, "retryable");
  assert.deepEqual(await reopened.pendingCompletions(), []);
  await store.markCompletion(eventId, "committed", { receiptId: "late" });
  assert.deepEqual(await reopened.acceptCompletion(event), isolated);
});
