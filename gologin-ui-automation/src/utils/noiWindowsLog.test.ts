import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Logger, type LogRecord } from "./logger.js";

const marker = "SYNTHETIC_WINDOWS_PRIVATE_MARKER";
const action = "noi:windows-listener";
async function capture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "noi-log-privacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const consoleLines: unknown[][] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { consoleLines.push(args); });
  const sink: LogRecord[] = [];
  const logger = new Logger("noi-windows", dir, row => { sink.push(row); }, { jobId: marker });
  return { logger, async read() {
    const raw = await readFile(logger.logPath, "utf8");
    const rows: LogRecord[] = raw.trim().split("\n").map(line => JSON.parse(line));
    for (const out of [raw, JSON.stringify(sink), JSON.stringify(consoleLines)]) {
      assert.equal(out.includes(marker), false, "private marker escaped");
    }
    assert.deepEqual(rows, sink);
    assert.equal(consoleLines.length, rows.length);
    return rows;
  } };
}

test("Windows listener accepts only fixed observations across file, sink and console", async t => {
  const { logger, read } = await capture(t);
  const codes = ["verified", "absent", "conflict", "native-missing", "broker-missing", "proof-missing",
    "invalid-installation", "inspect-error", "timeout", "launch-error", "verify-error"];
  for (const observation of codes) {
    await logger.write({ action, status: observation === "verified" ? "success" : "warning",
      details: { observation, unexpected: marker }, message: marker, profile: marker, screenshotPath: marker });
  }
  const rows = await read();
  assert.deepEqual(rows.map(r => r.details), codes.map(observation => ({ observation })));
  assert.deepEqual(rows.map(r => r.sequence), codes.map((_, i) => i + 1));
  assert.deepEqual(rows.map(r => r.status), codes.map(code => code === "verified" ? "success" : "warning"));
  assert.ok(rows.every(r => r.command === "noi-windows" && r.action === action && r.jobId === undefined));
});

test("Unexpected Windows input cannot emit arbitrary text or manufacture success", async t => {
  const { logger, read } = await capture(t);
  const circular: Record<string, unknown> = { data: marker };
  circular.self = circular;
  let reads = 0;
  const accessor = { get observation() { reads++; return marker; } };
  for (const details of [{ observation: marker }, { observation: "verified " + marker },
    { observation: [marker] }, { observation: circular }, accessor, {}, null, { observation: "absent" }]) {
    await logger.write({ action, status: "success", details });
  }
  await logger.write({ action: marker, status: "success", details: { observation: "verified" } });
  const rows = await read();
  assert.equal(rows.length, 9);
  assert.equal(reads, 0);
  assert.ok(rows.every(r => r.status === "unknown" && r.details === undefined));
});
