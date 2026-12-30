import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Logger, type LogRecord } from "./logger.js";

const marker = "PRIVATE_FIXTURE_ONLY";
async function capture(t: TestContext, command = "dry-run") {
  const dir = await mkdtemp(join(tmpdir(), "log-audit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const consoleOutput: string[] = [];
  t.mock.method(console, "log", (...values: unknown[]) => { consoleOutput.push(JSON.stringify(values)); });
  const delivered: LogRecord[] = [];
  const logger = new Logger(command, dir, row => { delivered.push(row); });
  return { logger, async records() {
    const file = await readFile(logger.logPath, "utf8");
    for (const text of [file, JSON.stringify(delivered), JSON.stringify(consoleOutput)]) {
      assert.ok(!text.includes(marker), "private fixture reached an output");
    }
    assert.deepEqual(delivered, file.trim().split("\n").map(line => JSON.parse(line)));
    return delivered;
  } };
}

test("redaction covers values materialized by a custom serializer exactly once", async t => {
  const { logger, records } = await capture(t);
  let calls = 0;
  logger.registerSecrets(["registered-" + marker]);
  await logger.write({ action: "fixture", status: "warning", details: { nested: {
    toJSON() {
      calls++;
      return [{ cardNumber: marker, token: marker, summary: "registered-" + marker, retryable: false }];
    }
  } } });
  const [row] = await records();
  assert.equal(calls, 1);
  assert.deepEqual(row.details, { nested: [{ cardNumber: "***", token: "***", summary: "***", retryable: false }] });
});

test("a JSON property named __proto__ cannot supply lifecycle fields or inherited getters", async t => {
  const { logger, records } = await capture(t, "auto-create");
  let reads = 0;
  const inherited = { get stage() { reads++; return "stop_process_absent"; } };
  await logger.write({ action: "auto-create:profile-stop", status: "success",
    details: { ["__proto__"]: inherited } });
  const [row] = await records();
  assert.equal(reads, 0);
  assert.equal(row.status, "unknown");
  assert.equal(row.details, undefined);
});

test("quoted or spaced sensitive labels mask text without hiding unrelated diagnostic properties", async t => {
  const { logger, records } = await capture(t);
  for (const label of ["card number", "CARD-EXPIRY", "security_code", "cvv2", "access_token", "cardholderName", "PAN"]) {
    const message = "Failure " + JSON.stringify({ [label]: "prefix " + marker });
    assert.ok(!logger.publicError(new Error(message)).includes(marker));
    await logger.write({ action: "fixture", status: "failed", message,
      details: { notes: [message], cardCount: 3, otpIndex: 1, retryable: true, elapsedMs: 12 } });
  }
  const rows = await records();
  assert.equal(rows.length, 7);
  for (const row of rows) {
    assert.match(row.message!, /^Failure /);
    assert.deepEqual(row.details, { notes: [row.message], cardCount: 3, otpIndex: 1, retryable: true, elapsedMs: 12 });
  }
});
