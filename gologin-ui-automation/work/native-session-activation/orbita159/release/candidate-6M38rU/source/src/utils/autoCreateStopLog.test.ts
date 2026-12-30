import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Logger, type LogRecord } from "./logger.js";

test("Stop logs distinguish a proven non-dispatch from an unconfirmed close in JSONL and the event sink", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "operator-stop-log-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const consoleLines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { consoleLines.push(args.join(" ")); });
  const sink: LogRecord[] = [];
  const canary = "SYNTHETIC_PRIVATE_MARKER";
  const logger = new Logger("auto-create", root, record => { sink.push(record); }, { jobId: canary });
  const labels = { closeReason: "slot_expired", closeInitiator: "slot_deadline" };
  for (const stage of ["stop_not_dispatched", "close_unconfirmed", "stop_not_dispatched_" + canary]) {
    await logger.write({
      action: "auto-create:profile-stop", status: "warning", profileName: "profile-42",
      message: canary, jobId: canary, sessionId: canary, screenshotPath: canary,
      details: { stage, ...labels, reasonCode: canary, commandLine: canary, payload: { token: canary } }
    });
  }
  const raw = await readFile(logger.logPath, "utf8");
  const file = raw.trim().split("\n").map(line => JSON.parse(line) as LogRecord);
  assert.equal(consoleLines.length, 3);
  for (const serialized of [raw, JSON.stringify(sink), JSON.stringify(consoleLines)]) {
    assert.equal(serialized.includes(canary), false);
  }
  assert.deepEqual(sink, file);
  assert.deepEqual(file.map(record => [record.sequence, record.status, record.profileName, record.details]), [
    [1, "warning", "profile-42", { ...labels, stage: "stop_not_dispatched" }],
    [2, "warning", "profile-42", { ...labels, stage: "close_unconfirmed" }],
    [3, "warning", "profile-42", undefined]
  ]);
});

test("A non-dispatch marker cannot validate a different lifecycle action or be read from an accessor", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "operator-stop-log-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logger = new Logger("auto-create", root);
  await logger.write({ action: "auto-create:run-stage", status: "success", details: { stage: "stop_not_dispatched" } });
  await logger.write({ action: "auto-create:profile-stop", status: "success", details: { stage: "stop_not_dispatched" } });
  await logger.write({ action: "auto-create:profile-stop", status: "warning",
    details: { get stage() { throw new Error("Accessor should never execute"); } } });
  const file = (await readFile(logger.logPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as LogRecord);
  assert.deepEqual(file.map(record => [record.status, record.details]), [["unknown", undefined], ["unknown", undefined], ["warning", undefined]]);
});

test("only a warning from the success listener retains a failed notification label", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "operator-success-log-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sink: LogRecord[] = [];
  const logger = new Logger("auto-create", root, record => { sink.push(record); });
  const stage = "success_notification_failed";
  for (const [action, status] of [["auto-create:success-stage", "warning"], ["auto-create:profile-stop", "warning"],
      ["auto-create:success-stage", "success"]] as const) {
    await logger.write({ action, status, details: { stage, payload: "private_marker" } });
  }
  const raw = await readFile(logger.logPath, "utf8");
  assert.ok(!raw.includes("private_marker"));
  assert.deepEqual(sink.map(row => row.details), [{ stage }, undefined, undefined]);
  assert.deepEqual(raw.trim().split("\n").map(line => JSON.parse(line)), sink);
});
