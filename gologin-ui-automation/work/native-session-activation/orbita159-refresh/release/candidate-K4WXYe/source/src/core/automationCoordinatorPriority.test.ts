import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AutomationCoordinator } from "./automationCoordinator.js";
import { autoCreateUiPriority } from "./autoCreateProduction.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cleanup-priority-"));
  const path = join(root, "lock");
  const coordinator = new AutomationCoordinator(path);
  const entered = deferred(), gate = deferred();
  const order: string[] = [];
  const pending: Promise<unknown>[] = [];
  const first = coordinator.runExclusive("active", async () => {
    order.push("active"); entered.resolve(); await gate.promise;
  });
  pending.push(first);
  t.after(async () => {
    gate.resolve();
    await Promise.allSettled(pending);
    await rm(root, { recursive: true, force: true });
  });
  await entered.promise;
  const enqueue = (id: string, options: Parameters<AutomationCoordinator["runExclusive"]>[2] = {}) => {
    const result = coordinator.runExclusive(id, async () => {
      assert.equal(JSON.parse(await readFile(path, "utf8")).operationId, id);
      order.push(id);
    }, options);
    pending.push(result);
    return result;
  };
  return { coordinator, path, order, gate, pending, enqueue };
}

test("cleanup passes queued creates without preempting active UI work", async t => {
  const f = await fixture(t);
  f.enqueue("create-1"); f.enqueue("create-2");
  f.enqueue("stop", { priority: "cleanup" });
  f.enqueue("cache", { priority: "cleanup" });
  assert.deepEqual(f.order, ["active"]);
  f.gate.resolve(); await Promise.all(f.pending);
  assert.deepEqual(f.order, ["active", "stop", "cache", "create-1", "create-2"]);
});

test("three cleanup turns yield to a queued normal operation and preserve each FIFO", async t => {
  const f = await fixture(t);
  f.enqueue("create-1"); f.enqueue("create-2");
  for (let i = 1; i <= 7; i++) f.enqueue(`cleanup-${i}`, { priority: "cleanup" });
  f.gate.resolve(); await Promise.all(f.pending);
  assert.deepEqual(f.order, ["active", "cleanup-1", "cleanup-2", "cleanup-3", "create-1",
    "cleanup-4", "cleanup-5", "cleanup-6", "create-2", "cleanup-7"]);
});

test("cancelled and expired cleanup entries never dispatch or strand the next owner", async t => {
  const f = await fixture(t);
  const abort = new AbortController();
  const cancelled = assert.rejects(f.enqueue("cancelled", { priority: "cleanup", signal: abort.signal }), /cancel/);
  abort.abort(new Error("cancel")); await cancelled;
  await assert.rejects(f.enqueue("expired", { priority: "cleanup", timeoutMs: 10 }), /deadline/);
  f.enqueue("create"); f.enqueue("stop", { priority: "cleanup" });
  f.gate.resolve(); await Promise.allSettled(f.pending);
  assert.deepEqual(f.order, ["active", "stop", "create"]);
});

test("cleanup keeps its turn behind an aborted task until physical lock release", async t => {
  const root = await mkdtemp(join(tmpdir(), "cleanup-drain-"));
  const path = join(root, "lock");
  const coordinator = new AutomationCoordinator(path);
  const entered = deferred(), gate = deferred(), controller = new AbortController();
  const order: string[] = [];
  const first = coordinator.runExclusive("active", async () => {
    entered.resolve(); await gate.promise; order.push("settled");
  }, { signal: controller.signal, queueDuringDrain: true });
  const rejected = assert.rejects(first, /cancel/);
  await entered.promise;
  const normal = coordinator.runExclusive("create", async () => { order.push("create"); });
  const cleanup = coordinator.runExclusive("stop", async () => {
    assert.equal(JSON.parse(await readFile(path, "utf8")).operationId, "stop");
    order.push("stop");
  }, { priority: "cleanup" });
  try {
    controller.abort(new Error("cancel")); await rejected;
    assert.equal(JSON.parse(await readFile(path, "utf8")).operationId, "active");
    assert.deepEqual(order, []);
    gate.resolve(); await Promise.all([normal, cleanup]);
    assert.deepEqual(order, ["settled", "stop", "create"]);
  } finally {
    gate.resolve(); await Promise.allSettled([first, normal, cleanup]);
    await rm(root, { recursive: true, force: true });
  }
});

test("release failure blocks priority cleanup until reconciliation", async t => {
  const root = await mkdtemp(join(tmpdir(), "cleanup-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const coordinator = new AutomationCoordinator(join(root, "lock"), async (_path, held) => {
    await held.handle.close(); throw new Error("release failed");
  });
  await assert.rejects(coordinator.runExclusive("active", async () => {}), /release failed/);
  await assert.rejects(coordinator.runExclusive("stop", async () => assert.fail("unsafe dispatch"),
    { priority: "cleanup" }), /reconciliation/);
});

test("only owned Stop and cache cleanup receive production priority", () => {
  for (const operation of ["stop-owned:fixture", "delete-cache:fixture"]) {
    assert.equal(autoCreateUiPriority(operation), "cleanup");
  }
  for (const operation of ["noi-create:fixture", "create:fixture", "inspect:fixture", "prefix:stop-owned:fixture"]) {
    assert.equal(autoCreateUiPriority(operation), "normal");
  }
});
