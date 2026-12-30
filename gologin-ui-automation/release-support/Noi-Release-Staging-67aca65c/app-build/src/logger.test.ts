import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Logger } from "./utils/logger.js";
import { enforceRetention } from "./utils/retention.js";

test("Auto Create lifecycle logs retain only allowlisted stage and verified profile identifiers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-auto-diagnostics-"));
  try {
    const logger = new Logger("auto-create", directory);
    await logger.write({ action: "auto-create:login-stage", status: "started", profileName: "profile-10153",
      profileId: "a".repeat(24), jobId: "12345678-1234-1234-1234-123456789012",
      details: { stage: "email_form_detected", email: "secret@example.invalid", password: "my-password" } });
    await logger.write({ action: "auto-create:success-stage", status: "started", profileName: "user@example.invalid",
      profileId: "not-a-profile-id", details: { stage: "secret@example.invalid", raw: "my-password" } });
    const content = await readFile(logger.logPath, "utf8");
    const [valid, rejected] = content.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(valid.profileName, "profile-10153");
    assert.equal(valid.profileId, "a".repeat(24));
    assert.deepEqual(valid.details, { stage: "email_form_detected" });
    assert.equal(rejected.profileName, undefined);
    assert.equal(rejected.profileId, undefined);
    assert.equal(rejected.details, undefined);
    assert.doesNotMatch(content, /secret@example|user@example|my-password/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Auto Create Create-action diagnostics retain safe failure categories without selector data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-auto-create-trace-"));
  try {
    const logger = new Logger("auto-create", directory);
    await logger.write({ action: "gologin:create-action", status: "failed", level: "debug",
      details: { diagnostic: true, method: "click", stage: "end", phase: "create",
        errorCategory: "timeout", target: "secret@example.invalid", raw: "private-value" } });
    const line = JSON.parse((await readFile(logger.logPath, "utf8")).trim());
    assert.deepEqual(line.details, { method: "click", stage: "end", phase: "create", errorCategory: "timeout" });
    assert.doesNotMatch(JSON.stringify(line), /secret@example|private-value/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("logger redacts passwords and tokens", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-logger-"));
  try {
    const logger = new Logger("redaction-test", directory);
    await logger.write({
      action: "test",
      status: "planned",
      details: {
        proxyPassword: "secret-one",
        novProxyKey: "secret-zero",
        token: "secret-two",
        username: "raw.user@example.invalid",
        url: "https://example.test/api?key=secret-four&country=US",
        proxyUrl: "http://user:secret-three@example.test"
      }
    });
    const content = await readFile(logger.logPath, "utf8");
    assert.doesNotMatch(content, /secret-zero|secret-one|secret-two|secret-three|secret-four/);
    assert.doesNotMatch(content, /raw\.user@example\.invalid/);
    assert.match(content, /r\*\*\*@example\.invalid/);
    assert.match(content, /\*\*\*/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("logger redacts OTP values but preserves OTP lifecycle metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "logger-otp-"));
  try {
    const logger = new Logger("otp-redaction", directory);
    await logger.write({
      action: "registration:otp-received",
      status: "success",
      details: {
        otp: "123456",
        otpCode: "654321",
        otpIndex: 2,
        lastSeenOtpCount: 3
      }
    });
    const line = JSON.parse((await readFile(logger.logPath, "utf8")).trim()) as {
      details: Record<string, unknown>;
    };
    assert.equal(line.details.otp, "***");
    assert.equal(line.details.otpCode, "***");
    assert.equal(line.details.otpIndex, 2);
    assert.equal(line.details.lastSeenOtpCount, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("logger preserves exact safe diagnostics while masking raw transport and credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-logger-diagnostics-"));
  try {
    const logger = new Logger("diagnostic-redaction-test", directory);
    await logger.write({
      action: "fingerprint:diagnostic",
      status: "warning",
      details: {
        contextDecodeSuccess: true,
        actualDecodedContextHash: "abc123",
        expectedContextHash: "def456",
        encodedContextLength: 744,
        semanticMatch: true,
        pathSemanticMatch: true,
        receivedFrames: 0,
        receivedChunks: 0,
        expectedChunks: 4,
        doneSeen: false,
        payloadHashMatch: false,
        processExitCode: 1,
        retryable: true,
        encodedContext: "sensitive-context-value",
        rawContext: "sensitive-raw-context",
        rawUrl: "file:///sensitive/path?ctx=sensitive",
        chunk: "GLAFP2|DATA|sensitive-chunk",
        rawPayload: "sensitive-payload",
        rawGlafp2Chunk: "GLAFP2|DONE|sensitive-done",
        password: "sensitive-password"
      }
    });
    const content = await readFile(logger.logPath, "utf8");
    const record = JSON.parse(content) as { details: Record<string, unknown> };
    assert.equal(record.details.contextDecodeSuccess, true);
    assert.equal(record.details.actualDecodedContextHash, "abc123");
    assert.equal(record.details.expectedContextHash, "def456");
    assert.equal(record.details.encodedContextLength, 744);
    assert.equal(record.details.processExitCode, 1);
    assert.equal(record.details.retryable, true);
    for (const key of ["encodedContext", "rawContext", "rawUrl", "chunk", "rawPayload", "rawGlafp2Chunk", "password"]) {
      assert.equal(record.details[key], "***");
    }
    assert.doesNotMatch(content, /sensitive-context-value|sensitive-raw-context|sensitive\/path|sensitive-chunk|sensitive-payload|sensitive-done|sensitive-password/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent logger writes keep one valid JSON object per line", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-logger-concurrent-"));
  try {
    const logger = new Logger("concurrent-test", directory);
    await Promise.all(Array.from({ length: 30 }, (_, index) => logger.write({
      action: `event-${index}`,
      status: "started"
    })));
    const lines = (await readFile(logger.logPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 30);
    assert.equal(lines.every((line) => Boolean(JSON.parse(line))), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("job log correlation is ordered and registered secrets stay out of free-form errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-logger-job-"));
  const password = "privatePassword_!123";
  const totpSecret = "PRIVATEBASE32SECRET";
  const nonce = "private-nonce-identity";
  try {
    const records: unknown[] = [];
    const logger = new Logger("quick-create", directory, record => { records.push(record); }, { jobId: "job-test" });
    logger.registerSecrets([password, totpSecret, nonce]);
    await Promise.all(Array.from({ length: 8 }, (_, index) => logger.write({
      action: "gologin:create-action", level: "debug", status: "failed",
      message: `Failure ${index}: ${password} ${encodeURIComponent(password)}`,
      details: { diagnostic: true, nested: [totpSecret, { message: `https://example.test/?nonce=${nonce}` }] }
    })));
    const content = await readFile(logger.logPath, "utf8");
    const lines = content.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(lines.map(line => line.sequence), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(lines.every(line => line.jobId === "job-test"));
    for (const secret of [password, encodeURIComponent(password), totpSecret, nonce]) assert.ok(!content.includes(secret));
    assert.deepEqual(records, lines, "disk and sink receive exactly the same scrubbed records");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("retention removes old files but never deletes the active file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-retention-"));
  const active = join(directory, "active.jsonl");
  const old = join(directory, "old.jsonl");
  try {
    await writeFile(active, "active");
    await writeFile(old, "old");
    await utimes(old, new Date(0), new Date(0));
    await enforceRetention(directory, { maxAgeMs: 1, maxBytes: 1024, exclude: [active] });
    assert.deepEqual(await readdir(directory), ["active.jsonl"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
