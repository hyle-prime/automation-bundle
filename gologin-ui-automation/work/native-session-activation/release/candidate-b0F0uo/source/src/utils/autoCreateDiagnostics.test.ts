import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { Logger, type LogRecord } from "./logger.js";

const marker = "SyntheticSensitiveMarker";
const encoded = encodeURIComponent("x/" + marker);
async function capture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "auto-privacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stdout: unknown[][] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { stdout.push(args); });
  const sink: LogRecord[] = [];
  const logger = new Logger("auto-create", root, record => { sink.push(record); });
  return { logger, root, async rows() {
    const raw = await readFile(logger.logPath, "utf8");
    for (const output of [raw, JSON.stringify(sink), JSON.stringify(stdout)]) {
      assert.ok(!output.includes(marker) && !output.includes(encoded), "canary escaped projection");
    }
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(sink, rows);
    return rows;
  } };
}

test("creation trace labels are finite and validated at JSONL, sink and console", async t => {
  const { logger, rows } = await capture(t);
  await logger.write({ action: "gologin:create-action", status: "failed",
    details: { method: marker, stage: marker, phase: marker, errorCategory: marker } });
  const valid = { method: "click", stage: "end", phase: "creating", errorCategory: "timeout" };
  await logger.write({ action: "gologin:create-action", status: "failed", details: valid });
  const [blocked, kept] = await rows();
  assert.equal(blocked.details, undefined);
  assert.deepEqual(kept.details, valid);
});

test("changing accessor cannot bypass lifecycle allowlist and registered private IDs stay private", async t => {
  const { logger, rows } = await capture(t);
  const id = "0123456789abcdef01234567";
  logger.registerSecrets([id]);
  let reads = 0;
  await logger.write({ action: "auto-create:noi-proxy", status: "success", profileId: id,
    details: { get stage() { return ++reads <= 5 ? "request" : marker; }, outcome: "PENDING" } });
  const [row] = await rows();
  assert.equal(reads, 0);
  assert.notEqual(row.profileId, id);
  assert.notEqual(row.status, "success");
});

test("structured final output uses opaque scoped IDs, bounded fields, and explicit unbound status", async t => {
  const { logger, rows } = await capture(t);
  const err = new Error("private\n" + marker);
  err.stack = marker;
  const hostile = { eventCode: "SLOT_COMMITTED", component: "supervisor", generation: 1, slot: 2,
    operationId: marker, ownerId: marker, attemptId: encoded, requestId: marker, profileId: marker,
    previousState: "LOGIN_PENDING", nextState: "LOGIN_UNCONFIRMED", result: "COMMITTED",
    stage: marker, reasonCode: marker, queueElapsedMs: -1, operationElapsedMs: 10,
    message: err.message, payload: [{ unusual: marker, err, url: "https://invalid/?" + encoded }],
    huge: 1n, toJSON() { throw err; } };
  Object.assign(hostile, { cycle: hostile });
  await Promise.all([logger.writeDiagnostic(hostile), logger.writeDiagnostic({ ...hostile, slot: undefined }),
    logger.writeDiagnostic({ ...hostile, operationId: marker + "other" }),
    logger.writeDiagnostic({ component: marker, eventCode: marker, result: marker })]);
  const [a,b,c,d] = (await rows()).map(row => row.details);
  assert.equal(a.correlationStatus, "BOUND");
  assert.match(a.operationId, /^[a-f0-9]{32}$/);
  assert.equal(a.operationId, b.operationId);
  assert.notEqual(a.operationId, a.ownerId);
  assert.notEqual(a.operationId, c.operationId);
  assert.equal(a.operationElapsedMs, 10);
  assert.equal(a.queueElapsedMs, undefined);
  assert.equal(a.nextState, "LOGIN_UNCONFIRMED");
  assert.equal(b.correlationStatus, "UNBOUND");
  assert.equal(d.correlationStatus, "UNBOUND");
});

test("serialization and sink errors are sanitized, surfaced and do not poison the next write", async t => {
  const { root } = await capture(t);
  let fail = true;
  const logger = new Logger("auto-create", root, record => {
    record.message = marker;
    if (fail) throw new Error(marker);
  });
  const event = { action: "auto-create", status: "warning" } as const;
  const stringify = t.mock.method(JSON, "stringify", () => { throw new Error(marker); });
  try { await assert.rejects(logger.write(event), { message: "Auto Create diagnostic write failed" }); }
  finally { stringify.mock.restore(); }
  await assert.rejects(logger.write(event), { message: "Auto Create diagnostic write failed" });
  fail = false;
  await logger.write(event);
  assert.ok(!(await readFile(logger.logPath, "utf8")).includes(marker));
  assert.ok(!JSON.stringify(t.mock).includes(marker));
});

test("inventory evidence at JSONL, sink and console retains bounded cause and never emits Windows inputs", async t => {
  const { logger, rows } = await capture(t);
  const sequence = [
    ["INVENTORY_STARTED", ""], ["INVENTORY_RETRIED", "BROWSER_COMMAND_UNAVAILABLE"],
    ["INVENTORY_UNKNOWN", "IDENTITY_MISMATCH"], ["INVENTORY_UNKNOWN", "AMBIGUOUS_DIRECTORY"],
    ["INVENTORY_UNKNOWN", "ACCESS_DENIED"], ["INVENTORY_UNKNOWN", "TIMEOUT"],
    ["INVENTORY_UNKNOWN", "STALE_OBSERVATION"], ["INVENTORY_ABSENT", "PROCESS_ABSENT"],
    ["INVENTORY_RUNNING", ""], ["RECONCILIATION_REQUIRED", "IDENTITY_MISSING"],
    ["SLOT_RETAINED", ""], ["SLOT_RELEASED", ""], [marker, marker]
  ];
  for (const [eventCode, reasonCode] of sequence) {
    const input = { component: "production", eventCode, reasonCode, generation: 4, slot: 3,
      operationId: marker, profileId: marker, commandLine: "--user-data-dir=" + marker,
      stdout: marker, stderr: encoded, ipc: { payload: marker }, path: "C:/" + marker,
      pid: 12345678, creationTime: marker, token: marker, error: new Error(marker) };
    await logger.writeDiagnostic(input);
  }
  const recorded = await rows();
  assert.equal(recorded.length, sequence.length);
  for (const [index, row] of recorded.entries()) {
    const [eventCode, reason] = sequence[index];
    assert.equal(row.details.eventCode, eventCode === marker ? "unknown" : eventCode);
    assert.equal(row.details.reasonCode, reason && reason !== marker ? reason : undefined);
    assert.equal(row.details.correlationStatus, eventCode === marker ? "UNBOUND" : "BOUND");
    assert.equal(row.details.pid, undefined);
    assert.equal(row.details.operationId, recorded[0].details.operationId);
  }
});
