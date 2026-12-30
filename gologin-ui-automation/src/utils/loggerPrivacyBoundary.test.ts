import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Logger, type LogRecord } from "./logger.js";

const fields = [
  "PAN", "cardNumber", "cvv", "cvc", "security_code",
  "payment_card", "card_number", "cardExpiry", "cardholderName"
];

for (const field of fields) {
  test("dry-run logger protects nested " + field, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "logger-boundary-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const output = t.mock.method(console, "log", () => {});
    const sink: LogRecord[] = [];
    const logger = new Logger("dry-run", dir, record => { sink.push(record); });
    const marker = "SYNTHETIC_PRIVATE_VALUE";
    await logger.write({
      action: "fixture:boundary", status: "warning", message: "fixture diagnostic",
      details: { entries: [{ detail: { [field]: marker, retryable: true } }] }
    });
    const file = await readFile(logger.logPath, "utf8");
    assert.equal(sink.length, 1);
    assert.equal(output.mock.callCount(), 1);
    const stdout = JSON.stringify(output.mock.calls[0].arguments);
    assert.match(stdout, /fixture diagnostic/);
    for (const record of [JSON.parse(file), sink[0]]) {
      assert.equal(record.action, "fixture:boundary");
      assert.equal(record.status, "warning");
      assert.equal(record.details.entries[0].detail.retryable, true);
    }
    const leaks = [file, JSON.stringify(sink), stdout].map(value => value.includes(marker));
    assert.deepEqual(leaks, [false, false, false], "file, sink, console");
  });
}

for (const label of ["password: ", "token: ", "cvv="]) {
  test("dry-run logger protects free text " + label.trim(), async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "logger-text-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const output = t.mock.method(console, "log", () => {});
    const sink: LogRecord[] = [];
    const logger = new Logger("dry-run", dir, record => { sink.push(record); });
    const marker = "SYNTHETIC_PRIVATE_TEXT";
    const error = new Error("fixture diagnostic " + label + marker);
    const publicMessage = logger.publicError(error);
    await logger.write({ action: "fixture:boundary", status: "failed", message: error.message });
    const file = await readFile(logger.logPath, "utf8");
    assert.equal(sink.length, 1);
    assert.equal(output.mock.callCount(), 1);
    const stdout = JSON.stringify(output.mock.calls[0].arguments);
    assert.equal(JSON.parse(file).action, "fixture:boundary");
    assert.equal(sink[0].status, "failed");
    assert.match(stdout, /fixture:boundary/);
    assert.equal(logger.publicError(new Error("ordinary diagnostic")), "ordinary diagnostic");
    const leaks = [file, JSON.stringify(sink), stdout, publicMessage].map(value => value.includes(marker));
    assert.deepEqual(leaks, [false, false, false, false], "file, sink, console, publicError");
  });
}
