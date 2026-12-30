import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger, type LogRecord } from "./utils/logger.js";

test("sink sees exactly the persisted snapshot even with a stateful serializer", async t => {
  const root = await mkdtemp(join(tmpdir(), "logger-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const delivered: LogRecord[] = [];
  const logger = new Logger("fixture", root, record => { delivered.push(record); });
  await logger.write({ action: "gologin:create-action", level: "debug", status: "started",
    details: { token: "CANARY", value: { toJSON: () => ++calls } } });
  const line = await readFile(logger.logPath, "utf8");
  assert.doesNotMatch(line, /CANARY/);
  assert.deepEqual(delivered, [JSON.parse(line)]);
  assert.equal(calls, 1);
});

test("missing directory recovers once and sink failure never replays a persisted record", async t => {
  const root = await mkdtemp(join(tmpdir(), "logger-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logs = join(root, "logs");
  const seen: number[] = [];
  const logger = new Logger("auto-create", logs, async record => {
    seen.push(record.sequence!);
    record.status = "failed";
    if (record.sequence === 2) throw Object.assign(new Error("CANARY"), { code: "ENOENT", syscall: "open" });
  });
  const event = { action: "gologin:create-action", level: "debug", status: "started" } as const;
  await logger.write(event);
  await rename(logs, join(root, "old"));
  await Promise.all([
    assert.rejects(logger.write(event), { message: "Auto Create diagnostic write failed" }),
    logger.write(event)
  ]);
  assert.deepEqual(seen, [1, 2, 3]);
  const lines = (await readFile(logger.logPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(lines.map(r => [r.sequence, r.status]), [[2, "started"], [3, "started"]]);
});
