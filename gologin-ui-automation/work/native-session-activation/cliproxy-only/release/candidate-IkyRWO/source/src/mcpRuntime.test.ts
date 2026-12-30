import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationCoordinator } from "./core/automationCoordinator.js";
import { JobJournal, JournalUncertainError, JournalWriterBusyError } from "./mcp/jobJournal.js";
import { WorkspaceOwnership } from "./mcp/ownership.js";
import { Scheduler, SchedulerCancelledError } from "./mcp/scheduler.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function temporary(task: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "gpm-mcp-runtime-"));
  try { await task(directory); }
  finally { await rm(directory, { force: true, recursive: true }); }
}

test("scheduler overlaps profiles but serializes same profile in FIFO order", async () => {
  const scheduler = new Scheduler({ maxConcurrent: 2, maxQueued: 4 });
  const gate = deferred();
  const order: string[] = [];
  const first = scheduler.run("a", async () => { order.push("a1"); await gate.promise; });
  const second = scheduler.run("a", async () => { order.push("a2"); });
  const third = scheduler.run("b", async () => { order.push("b1"); await gate.promise; });
  const fourth = scheduler.run("a", async () => { order.push("a3"); });
  assert.deepEqual(order, ["a1", "b1"]);
  assert.deepEqual(scheduler.stats(), { running: 2, queued: 2, closed: false });
  gate.resolve();
  await Promise.all([first, second, third, fourth]);
  assert.deepEqual(order, ["a1", "b1", "a2", "a3"]);
});

test("scheduler bounds queue and cancelled queued work never executes", async () => {
  const scheduler = new Scheduler({ maxConcurrent: 1, maxQueued: 1 });
  const gate = deferred();
  const first = scheduler.run("a", async () => gate.promise);
  const abort = new AbortController();
  let executed = false;
  const queued = scheduler.run("a", async () => { executed = true; }, abort.signal);
  const rejected = assert.rejects(queued, (error: unknown) => error instanceof SchedulerCancelledError && !error.dispatched);
  await assert.rejects(scheduler.run("b", async () => undefined), /queue is full/);
  abort.abort();
  await rejected;
  const replacement = scheduler.run("b", async () => "replacement");
  gate.resolve();
  await first;
  assert.equal(await replacement, "replacement");
  assert.equal(executed, false);
});

test("scheduler close signals running jobs and retains capacity until they actually settle", async () => {
  const scheduler = new Scheduler({ maxConcurrent: 1, maxQueued: 2 });
  const gate = deferred();
  let runningSignal!: AbortSignal;
  const running = scheduler.run("a", async (signal) => { runningSignal = signal; await gate.promise; return "side effect"; });
  const runningRejected = assert.rejects(running, (error: unknown) => error instanceof SchedulerCancelledError && error.dispatched);
  const queued = scheduler.run("b", async () => assert.fail("must not run"));
  const queuedRejected = assert.rejects(queued, /before dispatch/);
  let closed = false;
  const closing = scheduler.close().then(() => { closed = true; });
  await queuedRejected;
  assert.equal(runningSignal.aborted, true);
  assert.equal(scheduler.stats().running, 1);
  assert.equal(closed, false);
  await assert.rejects(scheduler.run("c", async () => undefined), /closed/);
  gate.resolve();
  await Promise.all([runningRejected, closing, scheduler.drain()]);
  assert.equal(closed, true);
  assert.equal(scheduler.stats().running, 0);
});

test("scheduler in-flight cancellation never releases same-profile queue early", async () => {
  const scheduler = new Scheduler({ maxConcurrent: 2, maxQueued: 2 });
  const gate = deferred();
  const abort = new AbortController();
  const running = scheduler.run("a", async () => gate.promise, abort.signal);
  const rejected = assert.rejects(running, /effects may have occurred/);
  let nextRan = false;
  const next = scheduler.run("a", async () => { nextRan = true; });
  abort.abort();
  await tick();
  assert.equal(nextRan, false);
  gate.resolve();
  await Promise.all([rejected, next]);
  assert.equal(nextRan, true);
});

test("ownership concurrent retains share lock until last release, with release/acquire race", async () => temporary(async (directory) => {
  const lockPath = join(directory, "automation.lock");
  const ownership = new WorkspaceOwnership({ lockPath, checkBridge: false });
  const [one, two] = await Promise.all([ownership.retain(), ownership.retain()]);
  await assert.rejects(new AutomationCoordinator(lockPath).runExclusive("competing", async () => undefined, { timeoutMs: 0 }), /locked/);
  await one.release();
  await assert.rejects(new AutomationCoordinator(lockPath).runExclusive("competing", async () => undefined, { timeoutMs: 0 }), /locked/);
  const releasing = two.release();
  const next = ownership.retain();
  await releasing;
  const lease = await next;
  await assert.rejects(new AutomationCoordinator(lockPath).runExclusive("competing", async () => undefined, { timeoutMs: 0 }), /locked/);
  await lease.release();
  await lease.release();
  assert.equal(await new AutomationCoordinator(lockPath).runExclusive("available", async () => "ok", { timeoutMs: 0 }), "ok");
}));

test("ownership rejects acquisition conflicts and can acquire after failure", async () => temporary(async (directory) => {
  const lockPath = join(directory, "automation.lock");
  const coordinator = new AutomationCoordinator(lockPath);
  const gate = deferred();
  const started = deferred();
  const active = coordinator.runExclusive("desktop", async () => { started.resolve(); await gate.promise; });
  await started.promise;
  const ownership = new WorkspaceOwnership({ lockPath, checkBridge: false, timeoutMs: 0 });
  const failures = await Promise.allSettled([ownership.retain(), ownership.retain()]);
  assert.ok(failures.every((result) => result.status === "rejected"));
  gate.resolve();
  await active;
  const lease = await ownership.retain();
  await lease.release();
}));

test("ownership conservatively refuses an occupied persistent helper bridge", async () => temporary(async (directory) => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const ownership = new WorkspaceOwnership({ lockPath: join(directory, "automation.lock"), bridgePort: address.port });
  try { await assert.rejects(ownership.retain(), /bridge is occupied/); }
  finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  const lease = await ownership.retain();
  await lease.release();
}));

test("unused journals can share a path and flush or close without filesystem work", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const first = new JobJournal(path);
  const second = new JobJournal(path);
  await Promise.all([first.flush(), second.flush()]);
  assert.deepEqual(await readdir(directory), []);
  await Promise.all([first.close(), second.close()]);
  await assert.rejects(first.ready(), /closed/);
  await assert.rejects(second.execute("late", {}, async () => assert.fail("closed journal must not dispatch")), /closed/);
  assert.deepEqual(await readdir(directory), []);
}));

test("journal initializes once on demand and a competing first mutation cannot dispatch", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const journal = new JobJournal(path);
  const competing = new JobJournal(path);
  try {
    await Promise.all([journal.ready(), journal.ready()]);
    assert.deepEqual(await readdir(directory), ["journal.json.writer.lock"]);
    const lock = await readFile(`${path}.writer.lock`, "utf8");
    await assert.rejects(competing.execute("first", {}, async () => assert.fail("competing writer must not dispatch")), JournalWriterBusyError);
    await assert.rejects(competing.ready(), JournalWriterBusyError);
    assert.equal(await readFile(`${path}.writer.lock`, "utf8"), lock);
    assert.deepEqual(await readdir(directory), ["journal.json.writer.lock"]);
  } finally {
    await competing.close();
    await journal.close();
  }
}));

test("journal close during initialization releases ownership and refuses dispatch", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const journal = new JobJournal(path);
  const initializing = journal.ready();
  const pending = journal.execute("pending", {}, async () => assert.fail("initializing journal must not dispatch after close"));
  const closing = journal.close();
  const pendingRejected = assert.rejects(pending, /closed/);
  await assert.rejects(journal.execute("late", {}, async () => assert.fail("closing journal must not dispatch")), /closed/);
  await Promise.all([initializing, closing, pendingRejected]);
  await assert.rejects(journal.ready(), /closed/);
  assert.deepEqual(await readdir(directory), []);
  const reopened = new JobJournal(path);
  try { await reopened.ready(); }
  finally { await reopened.close(); }
}));

test("journal contention retries on the same instance and reloads durable entries without redispatch", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const first = new JobJournal(path);
  const competing = new JobJournal(path);
  let calls = 0;
  try {
    await first.execute("before-contention", { value: 1 }, async () => { calls += 1; return "first"; });
    const lock = await readFile(`${path}.writer.lock`, "utf8");
    await assert.rejects(competing.execute("new", {}, async () => assert.fail("busy writer must not dispatch")), (error: unknown) => {
      assert.ok(error instanceof JournalWriterBusyError);
      assert.equal(error.code, "writer_busy");
      assert.equal(error.message.includes(path), false);
      assert.equal(error.message.includes("PID"), false);
      return true;
    });
    assert.equal(await readFile(`${path}.writer.lock`, "utf8"), lock);
    // The first writer can keep committing while the competing instance is idle.
    await first.execute("during-contention", {}, async () => { calls += 1; return "later"; });
    await first.close();
    assert.equal(await competing.execute("before-contention", { value: 1 }, async () => assert.fail("must replay first result")), "first");
    assert.equal(await competing.execute("during-contention", {}, async () => assert.fail("must reload latest result")), "later");
    assert.equal(await competing.execute("new", {}, async () => { calls += 1; return "new"; }), "new");
    assert.equal(calls, 3);
    assert.equal((await competing.status()).length, 3);
  } finally { await Promise.all([first.close(), competing.close()]); }
}));

test("journal acquisition filesystem failures remain sticky and are not writer contention", async () => temporary(async (directory) => {
  const parent = join(directory, "file-blocks-parent");
  await writeFile(parent, "obstruction");
  const journal = new JobJournal(join(parent, "journal.json"));
  const failed = (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error instanceof JournalWriterBusyError, false);
    return true;
  };
  await assert.rejects(journal.ready(), failed);
  await unlink(parent);
  await mkdir(parent);
  await assert.rejects(journal.execute("retry", {}, async () => assert.fail("filesystem failure must stay sticky")), failed);
  assert.deepEqual(await readdir(parent), []);
  await assert.rejects(journal.close(), failed);
}));

test("journal durably records intent before dispatch, coalesces duplicates, and replays on restart", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const journal = new JobJournal(path);
  const gate = deferred();
  let calls = 0;
  const task = async () => {
    calls += 1;
    const stored = JSON.parse(await readFile(path, "utf8"));
    assert.equal(stored.entries[0].state, "pending");
    assert.equal(JSON.stringify(stored).includes("secret-value"), false);
    await gate.promise;
    return { ok: true };
  };
  const first = journal.execute("req", { text: "secret-value", x: 1 }, task);
  const duplicate = journal.execute("req", { x: 1, text: "secret-value" }, task);
  await tick();
  gate.resolve();
  assert.deepEqual(await Promise.all([first, duplicate]), [{ ok: true }, { ok: true }]);
  assert.equal(calls, 1);
  await assert.rejects(journal.execute("req", { x: 2 }, task), /different payload/);
  const status = await journal.status();
  status[0].state = "pending";
  assert.equal((await journal.status())[0].state, "succeeded");
  await journal.close();
  const reopened = new JobJournal(path);
  try {
    assert.deepEqual(await reopened.execute("req", { x: 1, text: "secret-value" }, async () => assert.fail("replay must not dispatch")), { ok: true });
  } finally { await reopened.close(); }
}));

test("journal prior pending remains uncertain across restart without dispatch", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const journal = new JobJournal(path);
  // An unserializable outcome leaves the durable intent pending after the task settles.
  await assert.rejects(journal.execute("pending", { op: "click" }, async () => 1n), JournalUncertainError);
  await journal.close();
  const reopened = new JobJournal(path);
  try {
    await assert.rejects(reopened.execute("pending", { op: "click" }, async () => assert.fail("must not redispatch")), JournalUncertainError);
  } finally { await reopened.close(); }
}));

test("journal fails closed on persistence error, malformed data, and capacity", async () => temporary(async (directory) => {
  let calls = 0;
  const task = async () => { calls += 1; return { ok: true }; };
  const blocked = new JobJournal(directory);
  await assert.rejects(blocked.execute("a", {}, task));
  await assert.rejects(blocked.close());
  const failingPath = join(directory, "intent-fail.json");
  const failing = new JobJournal(failingPath);
  await failing.status(); // Loading succeeded; obstruction now tests the intent write itself.
  await mkdir(failingPath);
  await assert.rejects(failing.execute("a", {}, task));
  await assert.rejects(failing.close());
  assert.equal(calls, 0);
  const malformed = join(directory, "malformed.json");
  await writeFile(malformed, "{}");
  await assert.rejects(new JobJournal(malformed).execute("a", {}, task), /Malformed/);
  const bounded = new JobJournal(undefined, 1);
  await bounded.execute("a", {}, task);
  await assert.rejects(bounded.execute("b", {}, task), /full/);
  assert.deepEqual(await bounded.execute("a", {}, task), { ok: true });
  assert.equal(calls, 1);
}));

test("journal reports uncertain if terminal persistence fails after an action", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const journal = new JobJournal(path);
  let calls = 0;
  await assert.rejects(journal.execute("terminal-fail", {}, async () => {
    calls += 1;
    // Replace the file with a directory to force atomic rename failure after intent.
    await unlink(path);
    await mkdir(path);
    return { ok: true };
  }), JournalUncertainError);
  assert.equal(calls, 1);
  assert.equal((await journal.status())[0].state, "pending");
  await assert.rejects(journal.execute("another", {}, async () => { calls += 1; }));
  assert.equal(calls, 1);
  await assert.rejects(journal.flush());
  await assert.rejects(journal.close());
  assert.equal(await new AutomationCoordinator(`${path}.writer.lock`).runExclusive("available", async () => "ok", { timeoutMs: 0 }), "ok");
}));

test("journal supports void terminal outcomes without redispatch", async () => {
  const journal = new JobJournal();
  let calls = 0;
  assert.equal(await journal.execute("void", {}, async () => { calls += 1; }), undefined);
  assert.equal(await journal.execute("void", {}, async () => { calls += 1; }), undefined);
  assert.equal(calls, 1);
});

test("journal optional undefined payload fields fingerprint like omitted JSON fields", async () => {
  const journal = new JobJournal();
  let calls = 0;
  await journal.execute("optional", { op: "click", optional: undefined, array: [undefined] }, async () => { calls += 1; return "ok"; });
  assert.equal(await journal.execute("optional", { array: [null], op: "click" }, async () => assert.fail("must not redispatch")), "ok");
  assert.equal(calls, 1);
});

test("journal failures are replayed without raw exceptions or redispatch", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const journal = new JobJournal(path);
  await assert.rejects(journal.execute("fail", { password: "private" }, async () => {
    throw Object.assign(new Error("private exception"), { code: "BEFORE_DISPATCH" });
  }), /private exception/);
  assert.equal((await readFile(path, "utf8")).includes("private"), false);
  await journal.close();
  const reopened = new JobJournal(path);
  try {
    await assert.rejects(reopened.execute("fail", { password: "private" }, async () => assert.fail("must not retry")), /before dispatch/);
  } finally { await reopened.close(); }
}));

test("journal refuses competing writers before loading or mutating and releases only its own lock", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const journal = new JobJournal(path);
  await journal.ready();
  await journal.execute("first", {}, async () => "saved");
  const original = await readFile(path, "utf8");
  const lock = await readFile(`${path}.writer.lock`, "utf8");
  const competing = new JobJournal(path);
  await assert.rejects(competing.ready(), JournalWriterBusyError);
  await assert.rejects(competing.execute("second", {}, async () => assert.fail("competing writer must not dispatch")), JournalWriterBusyError);
  await competing.close();
  assert.equal(await readFile(path, "utf8"), original);
  assert.equal(await readFile(`${path}.writer.lock`, "utf8"), lock);
  const closing = journal.close();
  assert.equal(journal.close(), closing);
  await closing;
  await assert.rejects(journal.execute("late", {}, async () => assert.fail("closed journal must not dispatch")), /closed/);
  const reopened = new JobJournal(path);
  try {
    await reopened.ready();
    assert.equal(await reopened.execute("first", {}, async () => assert.fail("must replay")), "saved");
    assert.equal(await reopened.execute("second", {}, async () => "new"), "new");
    assert.equal((await reopened.status()).length, 2);
  } finally { await reopened.close(); }
}));

test("journal close drains live work before releasing its writer lock", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  const journal = new JobJournal(path);
  const started = deferred();
  const gate = deferred();
  const active = journal.execute("active", {}, async () => { started.resolve(); await gate.promise; return "done"; });
  await started.promise;
  const closing = journal.close();
  const competing = new JobJournal(path);
  await assert.rejects(competing.ready(), JournalWriterBusyError);
  await competing.close();
  gate.resolve();
  await Promise.all([active, closing]);
  const reopened = new JobJournal(path);
  try {
    assert.equal(await reopened.execute("active", {}, async () => assert.fail("must replay terminal result")), "done");
  } finally { await reopened.close(); }
}));

test("journal releases writer ownership if loading fails", async () => temporary(async (directory) => {
  const path = join(directory, "journal.json");
  await writeFile(path, "{}");
  const malformed = new JobJournal(path);
  await assert.rejects(malformed.ready(), /Malformed/);
  await writeFile(path, JSON.stringify({ version: 1, entries: [] }));
  // A load failure is not contention and must stay sticky even after disk repair.
  await assert.rejects(malformed.execute("retry", {}, async () => assert.fail("load failure must not reset")), /Malformed/);
  await assert.rejects(malformed.close(), /Malformed/);
  const repaired = new JobJournal(path);
  try { await repaired.ready(); }
  finally { await repaired.close(); }
}));
