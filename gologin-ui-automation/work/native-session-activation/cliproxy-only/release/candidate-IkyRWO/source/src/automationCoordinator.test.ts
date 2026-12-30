import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, access, unlink, utimes, readFile, mkdir, open, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationCoordinator, lockOwnerMatchesObservedProcess } from "./core/automationCoordinator.js";

test("lock publication waits for complete owner initialization", async t => {
  const directory = await mkdtemp(join(tmpdir(), "gla-lock-publication-"));
  const path = join(directory, "automation.lock");
  const probe = await open(join(directory, "probe"), "w");
  const prototype = Object.getPrototypeOf(probe);
  const write = prototype.writeFile;
  await probe.close();
  await unlink(join(directory, "probe"));
  let release!: () => void, markWriting!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { markWriting = resolve; });
  t.mock.method(prototype, "writeFile", async function(this: typeof probe, ...args: unknown[]) {
    markWriting();
    await gate;
    return Reflect.apply(write, this, args);
  });
  const operation = new AutomationCoordinator(path).runExclusive("initialized", async () => {
    const owner = JSON.parse(await readFile(path, "utf8"));
    assert.equal(owner.operationId, "initialized");
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.version, 2);
  });
  try {
    await writing;
    await assert.rejects(access(path), { code: "ENOENT" });
    release();
    await operation;
    assert.deepEqual(await readdir(directory), []);
  } finally {
    release();
    await operation.catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

for (const fault of ["writeFile", "sync"] as const) {
  test(`lock initialization ${fault} failure leaves no blocking lock`, async t => {
    const directory = await mkdtemp(join(tmpdir(), "gla-lock-init-fault-"));
    const path = join(directory, "automation.lock");
    const probe = await open(join(directory, "probe"), "w");
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    await unlink(join(directory, "probe"));
    const mock = t.mock.method(prototype, fault, async () => {
      throw Object.assign(new Error("initialization failed"), { code: "EIO" });
    });
    try {
      await assert.rejects(new AutomationCoordinator(path).runExclusive("failed", async () => assert.fail("unsafe")), /initialization failed/);
      assert.deepEqual(await readdir(directory), []);
      mock.mock.restore();
      assert.equal(await new AutomationCoordinator(path).runExclusive("retry", async () => "ok"), "ok");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}

test("independent coordinators cannot overwrite a published owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-lock-contenders-"));
  const path = join(directory, "automation.lock");
  let active = 0, maximum = 0;
  try {
    await Promise.all(Array.from({ length: 4 }, (_, i) => new AutomationCoordinator(path).runExclusive(`owner-${i}`, async () => {
      maximum = Math.max(maximum, ++active);
      assert.equal(JSON.parse(await readFile(path, "utf8")).operationId, `owner-${i}`);
      await new Promise(resolve => setTimeout(resolve, 5));
      --active;
    })));
    assert.equal(maximum, 1);
    assert.deepEqual(await readdir(directory), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("automation coordinator serializes in-process operations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-"));
  const coordinator = new AutomationCoordinator(join(directory, "automation.lock"));
  let active = 0;
  let maxActive = 0;
  try {
    await Promise.all(["one", "two"].map((id) => coordinator.runExclusive(id, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
    })));
    assert.equal(maxActive, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("automation coordinator refuses a live cross-process owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-live-"));
  const lockPath = join(directory, "automation.lock");
  await writeFile(lockPath, JSON.stringify({
    version: 1,
    ownerToken: "live-owner",
    pid: process.pid,
    operationId: "desktop-job",
    createdAt: new Date().toISOString()
  }));
  try {
    await assert.rejects(
      () => new AutomationCoordinator(lockPath).runExclusive("cli-job", async () => undefined, { timeoutMs: 20 }),
      (error: unknown) => (error as { code?: string }).code === "workspace_busy"
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const fault of ["close", "unlink"]) {
  test(`release ${fault} failure refuses the next mutation promptly instead of stranding the local gate`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-release-"));
    const path = join(directory, "automation.lock");
    const coordinator = new AutomationCoordinator(path, async (_path, held) => {
      await held.handle.close();
      throw new Error(`fixture ${fault} failure`);
    });
    try {
      await assert.rejects(coordinator.runExclusive("first", async () => "ok"), /fixture/);
      let dispatched = false;
      await assert.rejects(coordinator.runExclusive("next", async () => { dispatched = true; }), /reconciliation/);
      assert.equal(dispatched, false);
      await access(path);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}

test("queued deadline and cancellation preserve tail continuity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-queue-"));
  const coordinator = new AutomationCoordinator(join(directory, "automation.lock"));
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = coordinator.runExclusive("first", async () => { started(); await gate; });
  try {
    await ready;
    await assert.rejects(coordinator.runExclusive("deadline", async () => assert.fail("must not execute"), { timeoutMs: 10 }), /deadline exceeded/);
    const abort = new AbortController();
    const cancelled = coordinator.runExclusive("cancel", async () => assert.fail("must not execute"), { signal: abort.signal });
    abort.abort(new Error("fixture cancel"));
    await assert.rejects(cancelled, /fixture cancel/);
    const tail = coordinator.runExclusive("tail", async () => "ok");
    release(); await first;
    assert.equal(await tail, "ok");
  } finally { release(); await first; await rm(directory, { recursive: true, force: true }); }
});

test("running deadline retains file ownership until the task settles and blocks later mutations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-hung-"));
  const path = join(directory, "automation.lock");
  const coordinator = new AutomationCoordinator(path);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await assert.rejects(coordinator.runExclusive("hung", async () => gate,
      { timeoutMs: 100, taskTimeoutMs: 30 }), /deadline exceeded/);
    await access(path);
    await assert.rejects(coordinator.runExclusive("next", async () => assert.fail("unsafe")), /reconciliation/);
    release();
    for (let index = 0; index < 50; index++) {
      try { await access(path); } catch { break; }
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    await assert.rejects(access(path));
    assert.equal(await coordinator.runExclusive("reconciled-instance", async () => "ok"), "ok",
      "the same coordinator may continue only after the ambiguous task settles and releases its lock");
    assert.equal(await new AutomationCoordinator(path).runExclusive("new-instance", async () => "ok"), "ok");
  } finally { release(); await rm(directory, { recursive: true, force: true }); }
});

test("release never removes a replacement owner's lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-owner-"));
  const path = join(directory, "automation.lock");
  try {
    await new AutomationCoordinator(path).runExclusive("first", async () => {
      await unlink(path);
      await writeFile(path, JSON.stringify({ version: 1, ownerToken: "replacement", pid: process.pid,
        operationId: "replacement", createdAt: new Date().toISOString() }));
    });
    await access(path);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("automation coordinator recovers a dead process lock without deleting live locks", async t => {
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("fake"), { code: "ESRCH" }); });
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-stale-"));
  const lockPath = join(directory, "automation.lock");
  await writeFile(lockPath, JSON.stringify({
    version: 1,
    ownerToken: "dead-owner",
    pid: 2147483647,
    operationId: "dead-job",
    createdAt: new Date(0).toISOString()
  }));
  try {
    const result = await new AutomationCoordinator(lockPath).runExclusive("replacement", async () => "ok");
    assert.equal(result, "ok");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("automation coordinator recovers a legacy lock whose PID was reused", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-reused-pid-"));
  const lockPath = join(directory, "automation.lock");
  await writeFile(lockPath, JSON.stringify({
    version: 1,
    ownerToken: "stale-reused-owner",
    pid: process.pid,
    operationId: "old-desktop-job",
    createdAt: new Date(0).toISOString()
  }));
  try {
    const result = await new AutomationCoordinator(lockPath).runExclusive("replacement", async () => "ok");
    assert.equal(result, "ok");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("lock process identity distinguishes PID reuse for legacy and current locks", () => {
  const observedStartedAtMs = Date.parse("2026-12-14T15:17:03.000Z");
  assert.equal(lockOwnerMatchesObservedProcess({
    version: 1,
    ownerToken: "legacy-stale",
    pid: 18_564,
    operationId: "old-job",
    createdAt: "2026-12-14T15:00:38.589Z"
  }, observedStartedAtMs), false);
  assert.equal(lockOwnerMatchesObservedProcess({
    version: 1,
    ownerToken: "legacy-live",
    pid: 18_564,
    operationId: "current-job",
    createdAt: "2026-12-14T15:20:00.000Z"
  }, observedStartedAtMs), true);
  assert.equal(lockOwnerMatchesObservedProcess({
    version: 2,
    ownerToken: "v2-live",
    pid: 18_564,
    operationId: "current-job",
    createdAt: "2026-12-14T15:20:00.000Z",
    processStartedAt: "2026-12-14T15:17:03.000Z"
  }, observedStartedAtMs), true);
  assert.equal(lockOwnerMatchesObservedProcess({
    version: 2,
    ownerToken: "v2-stale",
    pid: 18_564,
    operationId: "old-job",
    createdAt: "2026-12-14T15:00:38.589Z",
    processStartedAt: "2026-12-14T14:59:00.000Z"
  }, observedStartedAtMs), false);
});

test("proxy extraction can use an independent coordinator while an automation job holds its lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-independent-"));
  const automation = new AutomationCoordinator(join(directory, "automation.lock"));
  const extraction = new AutomationCoordinator(join(directory, "proxy-extraction.lock"));
  let releaseAutomation!: () => void;
  let markAutomationStarted!: () => void;
  const automationStarted = new Promise<void>((resolve) => { markAutomationStarted = resolve; });
  const holdAutomation = new Promise<void>((resolve) => { releaseAutomation = resolve; });
  try {
    const automationRun = automation.runExclusive("quick-create", async () => {
      markAutomationStarted();
      await holdAutomation;
    });
    await automationStarted;

    const extractionResult = await extraction.runExclusive("proxy:extract:cliproxy", async () => "fetched");
    assert.equal(extractionResult, "fetched");

    releaseAutomation();
    await automationRun;
  } finally {
    releaseAutomation?.();
    await rm(directory, { recursive: true, force: true });
  }
});

const fakeOwner = { version: 1, ownerToken: "old", operationId: "prior", pid: 12345,
  createdAt: "2026-01-01T00:00:00.000Z" };

for (const code of ["EACCES", "EINVAL", "EIO", "EPERM", undefined]) {
  test(`uncertain lock owner probe ${code} retains the lock`, async t => {
    const directory = await mkdtemp(join(tmpdir(), "gla-probe-"));
    const path = join(directory, "automation.lock");
    t.mock.method(process, "kill", () => { throw Object.assign(new Error("fake"), { code }); });
    try {
      await writeFile(path, JSON.stringify(fakeOwner));
      let effects = 0;
      await assert.rejects(new AutomationCoordinator(path).runExclusive("new", async () => ++effects,
        { timeoutMs: 0 }), { code: "workspace_busy" });
      assert.equal(effects, 0);
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), fakeOwner);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}

test("invalid or interrupted writes never become stale through age", async t => {
  const directory = await mkdtemp(join(tmpdir(), "gla-invalid-"));
  const path = join(directory, "automation.lock");
  const probe = t.mock.method(process, "kill", () => { throw Object.assign(new Error("fake"), { code: "ESRCH" }); });
  try {
    for (const raw of ["{", ...[{ pid: -1 }, { pid: 1.5 }, { pid: 2 ** 32 }, { ownerToken: "" },
      { createdAt: "bad" }, { version: 2, processStartedAt: "bad" }].map(fields => JSON.stringify({ ...fakeOwner, ...fields }))]) {
      await writeFile(path, raw);
      await utimes(path, new Date(0), new Date(0));
      await assert.rejects(new AutomationCoordinator(path).runExclusive("new", async () => assert.fail("unsafe"),
        { timeoutMs: 0 }), { code: "workspace_busy" });
      assert.equal(await readFile(path, "utf8"), raw);
    }
    assert.equal(probe.mock.callCount(), 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("one stale reclaimer cannot remove a successor during another reclaim", async t => {
  const directory = await mkdtemp(join(tmpdir(), "gla-reclaim-"));
  const path = join(directory, "automation.lock");
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("fake"), { code: "ESRCH" }); });
  try {
    await writeFile(path, JSON.stringify(fakeOwner));
    await mkdir(path + ".reclaim");
    await assert.rejects(new AutomationCoordinator(path).runExclusive("new", async () => assert.fail("unsafe"),
      { timeoutMs: 0 }), { code: "workspace_busy" });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), fakeOwner);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test("probe completion cannot remove a changed operation with the same token", async t => {
  const directory = await mkdtemp(join(tmpdir(), "gla-replaced-"));
  const path = join(directory, "automation.lock");
  const replacement = { ...fakeOwner, operationId: "successor" };
  const { writeFileSync } = await import("node:fs");
  t.mock.method(process, "kill", () => {
    writeFileSync(path, JSON.stringify(replacement));
    throw Object.assign(new Error("fake"), { code: "ESRCH" });
  });
  try {
    await writeFile(path, JSON.stringify(fakeOwner));
    await assert.rejects(new AutomationCoordinator(path).runExclusive("new", async () => assert.fail("unsafe"),
      { timeoutMs: 0 }), { code: "workspace_busy" });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), replacement);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
