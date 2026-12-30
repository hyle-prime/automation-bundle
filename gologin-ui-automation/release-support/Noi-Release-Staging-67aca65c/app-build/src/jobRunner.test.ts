import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationCoordinator } from "./core/automationCoordinator.js";
import { JobRunner, profileStatus } from "./core/jobRunner.js";
import { DEFAULT_RUNTIME_SETTINGS } from "./core/types.js";

test("real jobs require the exact typed confirmation", async () => {
  const runner = new JobRunner(true);
  await assert.rejects(
    () => runner.run({
      command: "remove-extension",
      settings: DEFAULT_RUNTIME_SETTINGS,
      extension: "Avira",
      execute: true,
      confirmation: "run real job"
    }),
    /RUN REAL JOB/
  );
});

test("Create diagnostic probes remain durable without overwriting profile terminal state", async () => {
  const logFolder = await mkdtemp(join(tmpdir(), "gla-job-create-trace-"));
  const events: import("./core/types.js").JobEvent[] = [];
  const runner = new JobRunner(false, async (_request, logger) => {
    await logger.write({ action: "create:complete", profile: "profile-1", status: "success" });
    await logger.write({ action: "gologin:create-action", profile: "profile-1", level: "debug", status: "failed",
      details: { diagnostic: true, operationId: 1, method: "waitFor", errorCategory: "timeout" } });
    await logger.write({ action: "gologin:create-action", profile: "profile-1", level: "warn", status: "warning",
      details: { diagnostic: true, stage: "summary" } });
    return { status: "success" };
  }, new AutomationCoordinator(join(logFolder, "automation.lock")));
  runner.subscribe(event => events.push(event));
  try {
    const result = await runner.run({ command: "discover", settings: { ...DEFAULT_RUNTIME_SETTINGS, logFolder } });
    const profileEvents = events.filter(event => event.type === "profile");
    assert.equal(profileEvents.length, 1);
    assert.equal(profileEvents[0].status, "success");
    assert.ok(events.some(event => event.type === "log" && event.record.level === "warn"));
    assert.ok(!events.some(event => event.type === "log" && event.record.level === "debug"));
    const lines = (await readFile(result.logPath!, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.ok(lines.some(line => line.level === "debug" && line.details.method === "waitFor"));
    assert.ok(lines.every(line => line.jobId === result.jobId));
    assert.ok(lines[0].details.logPath === result.logPath);
  } finally { await rm(logFolder, { recursive: true, force: true }); }
});

test("profile status becomes success only on a completion event", () => {
  assert.equal(profileStatus({
    timestamp: new Date().toISOString(),
    command: "quick-create",
    action: "advanced:canvas",
    profile: "profile-001",
    status: "success"
  }), "running");
  assert.equal(profileStatus({
    timestamp: new Date().toISOString(),
    command: "quick-create",
    action: "create:verify:proxy",
    profile: "profile-001",
    status: "success"
  }), "verifying");
  assert.equal(profileStatus({
    timestamp: new Date().toISOString(),
    command: "quick-create",
    action: "create:complete",
    profile: "profile-001",
    status: "success"
  }), "success");
});

test("registration browser-left-open lifecycle cannot overwrite a terminal profile result", () => {
  const timestamp = new Date().toISOString();
  assert.equal(profileStatus({
    timestamp,
    command: "register-chatgpt",
    action: "registration:profile-terminal",
    profile: "TH-terminal",
    status: "failed"
  }), "failed");
  assert.equal(profileStatus({
    timestamp,
    command: "register-chatgpt",
    action: "registration:profile-left-open",
    profile: "TH-terminal",
    status: "success",
    details: { terminalStatus: "failed", terminalState: "PROVIDER_ERROR" }
  }), "failed");
  assert.equal(profileStatus({
    timestamp,
    command: "register-chatgpt",
    action: "registration:profile-left-open",
    profile: "TH-success",
    status: "success",
    details: { terminalStatus: "success", terminalState: "SUCCESS" }
  }), "success");
});

test("registration terminal profile events are visible before a pending sibling finishes", async () => {
  const logFolder = await mkdtemp(join(tmpdir(), "gla-job-registration-progress-"));
  let releasePending!: () => void;
  let markTerminalEventsWritten!: () => void;
  const pending = new Promise<void>((resolve) => { releasePending = resolve; });
  const terminalEventsWritten = new Promise<void>((resolve) => { markTerminalEventsWritten = resolve; });
  const runner = new JobRunner(false, async (_request, logger) => {
    for (let index = 0; index < 9; index += 1) {
      await logger.write({
        action: "registration:profile-terminal",
        profile: `TH-success-${index + 1}`,
        status: "success",
        message: "Registration profile finished.",
        details: { terminalStatus: "success", terminalState: "SUCCESS" }
      });
    }
    for (let index = 0; index < 2; index += 1) {
      await logger.write({
        action: "registration:profile-terminal",
        profile: `TH-terminal-${index + 1}`,
        status: "failed",
        message: "Registration profile finished.",
        details: {
          terminalStatus: "failed",
          terminalState: "PROVIDER_ERROR",
          errorCategory: "PROVIDER_ORDER_TERMINAL"
        }
      });
    }
    markTerminalEventsWritten();
    await pending;
    await logger.write({
      action: "registration:profile-terminal",
      profile: "TH-pending-1",
      status: "failed",
      message: "Registration profile finished.",
      details: { terminalStatus: "failed", terminalState: "OTP_TIMEOUT" }
    });
    return { status: "partial", summary: { total: 12, success: 9, failed: 3 } };
  }, new AutomationCoordinator(join(logFolder, "automation.lock")));
  const profileEvents: Array<{ profile: string; status: string }> = [];
  runner.subscribe((event) => {
    if (event.type === "profile") profileEvents.push({ profile: event.profile, status: event.status });
  });

  try {
    const running = runner.run({
      command: "discover",
      settings: { ...DEFAULT_RUNTIME_SETTINGS, logFolder }
    });
    await terminalEventsWritten;
    assert.equal(profileEvents.length, 11, "completed siblings must update before the pending worker resolves");
    assert.equal(profileEvents.filter((event) => event.status === "success").length, 9);
    assert.equal(profileEvents.filter((event) => event.status === "failed").length, 2);
    assert.equal(profileEvents.some((event) => event.profile === "TH-pending-1"), false);

    releasePending();
    const result = await running;
    assert.equal(result.status, "partial");
    assert.equal(profileEvents.length, 12);
    assert.deepEqual(profileEvents.at(-1), { profile: "TH-pending-1", status: "failed" });
  } finally {
    releasePending();
    await rm(logFolder, { recursive: true, force: true });
  }
});

test("stopped is terminal even when dispatch finishes afterward", async () => {
  const logFolder = await mkdtemp(join(tmpdir(), "gla-job-stop-"));
  let markDispatchStarted!: () => void;
  let finishDispatch!: () => void;
  const dispatchStarted = new Promise<void>((resolve) => { markDispatchStarted = resolve; });
  const dispatchFinished = new Promise<void>((resolve) => { finishDispatch = resolve; });
  const runner = new JobRunner(false, async () => {
    markDispatchStarted();
    await dispatchFinished;
    return { sideEffects: ["profile-001"] };
  }, new AutomationCoordinator(join(logFolder, "automation.lock")));
  const statuses: string[] = [];
  runner.subscribe((event) => {
    if (event.type === "job") statuses.push(event.status);
  });
  try {
    const running = runner.run({
      command: "discover",
      settings: { ...DEFAULT_RUNTIME_SETTINGS, logFolder }
    });
    await dispatchStarted;
    assert.equal(runner.stop(), true);
    finishDispatch();
    const result = await running;
    assert.equal(result.status, "stopped");
    assert.deepEqual(result.data, { sideEffects: ["profile-001"] });
    assert.deepEqual(statuses, ["running", "stopped"]);
  } finally {
    await rm(logFolder, { recursive: true, force: true });
  }
});

test("structured partial dispatch data produces a partial job result", async () => {
  const logFolder = await mkdtemp(join(tmpdir(), "gla-job-partial-"));
  const runner = new JobRunner(false, async () => ({
    status: "partial",
    created: 6,
    login: { success: 1, failed: 4, manualActionRequired: 1 }
  }), new AutomationCoordinator(join(logFolder, "automation.lock")));
  try {
    const result = await runner.run({
      command: "discover",
      settings: { ...DEFAULT_RUNTIME_SETTINGS, logFolder }
    });
    assert.equal(result.status, "partial");
    assert.equal((result.data as { created: number }).created, 6);
    const records = (await readFile(result.logPath!, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { action: string });
    assert.equal(records.filter((record) => record.action === "job:terminal").length, 1);
  } finally {
    await rm(logFolder, { recursive: true, force: true });
  }
});

test("terminal logs retain the error cause with secrets redacted", async () => {
  const logFolder = await mkdtemp(join(tmpdir(), "gla-job-cause-"));
  const runner = new JobRunner(false, async () => {
    throw new Error("No unused Cliproxy port range is available. https://fixture.test/?key=private-key&token=private-token");
  }, new AutomationCoordinator(join(logFolder, "automation.lock")));
  try {
    const result = await runner.run({ command: "discover", settings: { ...DEFAULT_RUNTIME_SETTINGS, logFolder } });
    const text = await readFile(result.logPath!, "utf8");
    assert.match(text, /No unused Cliproxy port range/);
    assert.doesNotMatch(text, /private-key|private-token/);
  } finally { await rm(logFolder, { recursive: true, force: true }); }
});

test("registration password is cleared after a failed dispatch", async () => {
  const logFolder = await mkdtemp(join(tmpdir(), "gla-job-registration-secret-"));
  const registration = {
    profileCreation: {
      browserProvider: "gologin" as const,
      proxyMode: "pasted" as const,
      pastedProxyText: "socks5://host.test:443:user:temporary-proxy-secret"
    },
    serviceCode: "verified-by-provider-at-runtime",
    password: "temporary-registration-secret",
    fullName: "Example User",
    birthdate: "1990-01-01",
    headless: false as const,
    domTimeoutMs: 60_000,
    otpTimeoutMs: 180_000,
    authTimeoutMs: 180_000,
    maxRetries: 2
  };
  const runner = new JobRunner(false, async () => {
    throw new Error("provider unavailable");
  }, new AutomationCoordinator(join(logFolder, "automation.lock")));
  try {
    const result = await runner.run({
      command: "register-chatgpt",
      settings: { ...DEFAULT_RUNTIME_SETTINGS, logFolder },
      execute: true,
      confirmation: "RUN REAL JOB",
      registration
    });
    assert.equal(result.status, "failed");
    assert.equal(registration.password, "");
    assert.equal(registration.profileCreation.pastedProxyText, "");
  } finally {
    await rm(logFolder, { recursive: true, force: true });
  }
});
