import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Logger } from "./utils/logger.js";
import { enforceRetention } from "./utils/retention.js";

test("Auto Create save failure preserves the stage and keeps canaries out of serialized outputs", async t => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-save-failure-"));
  const canary = "SYNTHETIC_PRIVATE_MARKER";
  const output: string[] = [];
  const sink: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => { output.push(JSON.stringify(args)); });
  try {
    const logger = new Logger("auto-create", directory, record => {
      sink.push(JSON.stringify(record));
      if (sink.length === 3) throw new Error(canary);
    });
    const event = {
      action: "auto-create:success-stage", status: "warning" as const, message: canary,
      profileName: canary, screenshotPath: canary,
      details: { stage: "success_account_save_failed", password: canary, raw: canary }
    };
    await logger.write(event);
    await logger.writeDiagnostic({ component: "supervisor", eventCode: "STORE_FAILED",
      operationId: canary, generation: 1, slot: 1, reasonCode: canary });
    await assert.rejects(logger.write(event), { message: "Auto Create diagnostic write failed" });
    const file = await readFile(logger.logPath, "utf8");
    assert.equal(output.length, 2);
    assert.equal(sink.length, 3);
    assert.deepEqual(file.trim().split("\n"), sink);
    for (const value of [file, ...sink, ...output]) assert.ok(!value.includes(canary));
    assert.deepEqual(JSON.parse(sink[0]).details, { stage: "success_account_save_failed" });
    assert.equal(JSON.parse(sink[1]).details.correlationStatus, "BOUND");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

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

test("Auto Create proxy diagnostics preserve bounded stages and suppress sensitive fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "noi-log-"));
  try {
    const logger = new Logger("auto-create", directory);
    await logger.write({ action: "auto-create:noi-proxy", status: "warning", profileName: "profile-10706",
      profileId: "a".repeat(24), details: { stage: "request", outcome: "REJECTED", code: "APP_NOT_READY", acceptance: "NOT_SENT", elapsedMs: 30000, wait: "wait_failed", jobPresent: true, bootstrapSeen: false, commandIssued: false, resultSeen: false, readinessState: "WAIT_WINDOWS", probeNative: "UNCONFIRMED", probeAgeMs: 123, probeFailures: 2,
        proxy: "192.0.2.1:1234", email: "private@example.invalid", password: "do-not-log" } });
    const content = await readFile(logger.logPath, "utf8");
    const row = JSON.parse(content.trim());
    assert.equal(row.action, "auto-create:noi-proxy");
    assert.equal(row.profileName, "profile-10706");
    assert.deepEqual(row.details, { stage: "request", reasonCode: "WAIT_FAILED", reasonSource: "bridge", outcome: "REJECTED", code: "APP_NOT_READY", acceptance: "NOT_SENT", elapsedMs: 30000, wait: "wait_failed", jobPresent: true, bootstrapSeen: false, commandIssued: false, resultSeen: false, readinessState: "WAIT_WINDOWS", probeNative: "UNCONFIRMED", probeAgeMs: 123, probeFailures: 2 });
    assert.doesNotMatch(content, /192\.0\.2\.1|private@example|do-not-log/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("pipeline and stop diagnostics survive Auto Create redaction without exposing private fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "noi-pipeline-log-"));
  try {
    const logger = new Logger("auto-create", directory);
    const profileId = "a".repeat(24);
    const jobId = "12345678-1234-1234-1234-123456789012";
    await logger.write({ action: "auto-create:noi-proxy", status: "warning", profileId, jobId,
      details: { stage: "pipeline_diagnostic", generation: 3, slot: 2, phase: "profile_gate", outcome: "failed",
        reason: "gate_rejected", password: "private-password", email: "private@example.invalid" } });
    await logger.write({ action: "auto-create:noi-proxy", status: "warning", profileId, jobId,
      details: { stage: "startup_verification_failed", step: "bridge_binding", aborted: false } });
    await logger.write({ action: "auto-create:profile-stop", status: "started", profileId, jobId,
      details: { stage: "stop_waiting_for_ui", closeReason: "noi_proxy_request_failed", closeInitiator: "noi_pipeline" } });
    await logger.write({ action: "auto-create:noi-proxy", status: "warning", profileId, jobId,
      details: { stage: "pipeline_diagnostic", phase: "private@example.invalid", reason: "private-password", outcome: "failed" } });
    await logger.write({ action: "auto-create:noi-proxy", status: "warning", profileId, jobId,
      details: { stage: "request", outcome: "REJECTED", code: "UNAVAILABLE", acceptance: "NOT_SENT",
        requestPhase: "complete", failurePhase: "dispatch", requestFailure: "remote_unavailable",
        queueWaitMs: 345, dispatchWaitMs: 40, extra: "private-password" } });
    await logger.write({ action: "auto-create:noi-proxy", status: "warning", profileId, jobId,
      details: { stage: "startup_verification_failed", step: "profile_directory", inventoryCode: "ACCESS_DENIED", error: "private-password" } });
    const content = await readFile(logger.logPath, "utf8");
    const rows = content.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(rows[0].details, { stage: "pipeline_diagnostic", generation: 3, slot: 2, phase: "profile_gate", outcome: "failed", reason: "gate_rejected" });
    assert.deepEqual(rows[1].details, { stage: "startup_verification_failed", step: "bridge_binding", aborted: false });
    assert.deepEqual(rows[2].details, { stage: "stop_waiting_for_ui", closeReason: "noi_proxy_request_failed", closeInitiator: "noi_pipeline" });
    assert.deepEqual(rows[3].details, { stage: "pipeline_diagnostic", outcome: "failed" });
    assert.deepEqual(rows[4].details, { stage: "request", reasonCode: "REMOTE_UNAVAILABLE", reasonSource: "helper_request", outcome: "REJECTED", code: "UNAVAILABLE", acceptance: "NOT_SENT",
      requestPhase: "complete", failurePhase: "dispatch", requestFailure: "remote_unavailable", queueWaitMs: 345, dispatchWaitMs: 40 });
    assert.deepEqual(rows[5].details, { stage: "startup_verification_failed", step: "profile_directory", inventoryCode: "ACCESS_DENIED" });
    assert.doesNotMatch(content, /private-password|private@example/);
  } finally { await rm(directory, { recursive: true, force: true }); }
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
  const active = join(directory, "2024-02-29T10-11-12-123Z-quick-create.jsonl");
  const old = join(directory, "2024-02-29T10-11-12-123Z-auto-create.jsonl");
  try {
    await writeFile(active, "active");
    await writeFile(old, "old");
    await utimes(active, new Date(0), new Date(0));
    await utimes(old, new Date(0), new Date(0));
    await enforceRetention(directory, { maxAgeMs: 1, maxBytes: 1024, exclude: [active] });
    assert.deepEqual(await readdir(directory), ["2024-02-29T10-11-12-123Z-quick-create.jsonl"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("auth contention and watchdog diagnostics contain only constrained values", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-log-"));
  try {
    const logger = new Logger("auto-create", dir);
    const details = { stage: "run_bridge_failed", authOperation: "auth_replace", authSyscall: "rename",
      authAttempts: 7, reasonCode: "ERRNO_EPERM", authCode: "EPERM" };
    for (const item of [details, { ...details, authSyscall: "private" },
      { stage: "run_watchdog_cleared", reasonCode: "CHATGPT_EXTENSION_NOT_READY", bootstrapSeen: true, resultSeen: false }]) {
      await logger.write({ action: "auto-create:run-stage", status: "warning", details: { ...item, path: "private" } });
    }
    const data = await readFile(logger.logPath, "utf8");
    const rows = data.trim().split("\n").map(s => JSON.parse(s));
    assert.deepEqual(rows[0].details, details);
    assert.equal(rows[1].details.authOperation, undefined);
    assert.equal(rows[2].details.bootstrapSeen, true);
    assert.equal(rows[2].details.reasonCode, "CHATGPT_EXTENSION_NOT_READY");
    assert.doesNotMatch(data, /private/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("pre-dispatch waits expose only bounded causes, never session material", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ready-log-"));
  try {
    const logger = new Logger("auto-create", directory);
    const reasons = ["WAIT_WINDOWS", "WAIT_PAIRING", "WAIT_PERMISSION", "EXPIRED", "MISSING_NOI", "PROBE_TIMEOUT"];
    for (const reason of reasons) {
      await logger.write({ action: "auto-create:noi-proxy", status: "started", details: {
        stage: "status", outcome: "PENDING", jobPresent: true, bootstrapSeen: true, commandIssued: false,
        readinessState: reason === "PROBE_TIMEOUT" ? "UNCONFIRMED" : reason, nextProbeInMs: 45000,
        probeIssue: reason === "PROBE_TIMEOUT" ? "probe_timeout" : "private-data", sessionId: "private-session"
      } });
    }
    const data = await readFile(logger.logPath, "utf8");
    assert.deepEqual(data.trim().split("\n").map(line => JSON.parse(line).details.reasonCode), reasons);
    assert.doesNotMatch(data, /private-/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Electron keeps file and UI logging alive after the launcher closes stdout", async t => {
  const directory = await mkdtemp(join(tmpdir(), "operator-epipe-"));
  const previous = Object.getOwnPropertyDescriptor(process.versions, "electron");
  const rows: number[] = [];
  let attempts = 0;
  t.mock.method(console, "log", () => {
    attempts++;
    throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
  });
  try {
    Object.defineProperty(process.versions, "electron", { value: "fixture", configurable: true });
    for (const command of ["noi-windows", "auto-create"]) {
      const logger = new Logger(command, directory, record => { rows.push(record.sequence!); });
      const action = command === "noi-windows" ? "noi:windows-listener" : "auto-create";
      await Promise.all([logger.write({ action, status: "started" }), logger.write({ action, status: "success" })]);
      const lines = (await readFile(logger.logPath, "utf8")).trim().split("\n");
      assert.deepEqual(lines.map(line => JSON.parse(line).sequence), [1, 2]);
    }
    assert.equal(attempts, 0);
    assert.deepEqual(rows, [1, 2, 1, 2]);
  } finally {
    if (previous) Object.defineProperty(process.versions, "electron", previous);
    else Reflect.deleteProperty(process.versions, "electron");
    await rm(directory, { recursive: true, force: true });
  }
});

test("the CLI still prints status to its terminal", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cli-stdout-"));
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => { lines.push(line); });
  try {
    await new Logger("check", directory).write({ action: "diagnostics", status: "success" });
    assert.deepEqual(lines, ["SUCCESS diagnostics"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
