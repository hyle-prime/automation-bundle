import assert from "node:assert/strict";
import test from "node:test";
import { ChatGptExtensionBridge } from "../src/core/chatgptExtensionBridge.js";
import { JobRunner } from "../src/core/jobRunner.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/core/types.js";
import { runWorkerPool } from "../src/core/workerPool.js";

test("AUD-REL-001: stop requested immediately before dispatch completion cannot end in success", async () => {
  const runner = new JobRunner() as JobRunner & { dispatch: () => Promise<Record<string, unknown>> };
  runner.dispatch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return { completedSideEffect: true };
  };
  const statuses: string[] = [];
  runner.subscribe((event) => {
    if (event.type === "job") statuses.push(event.status);
  });

  const pending = runner.run({ command: "discover", settings: DEFAULT_RUNTIME_SETTINGS });
  setTimeout(() => runner.stop(), 5);
  const result = await pending;
  console.log("AUD-REL-001 dispatch actual:", { statuses, result });

  assert.equal(result.status, "stopped");
  assert.deepEqual(statuses, ["running", "stopped"], "No success event may follow stopped.");
});

test("AUD-REL-001: abort interrupts waitForEvent and cleans its timer/listener", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [0] });
  const controller = new AbortController();
  const startedAt = Date.now();
  const waiting = (bridge.waitForEvent as unknown as (
    predicate: () => boolean,
    timeoutMs: number,
    signal: AbortSignal
  ) => Promise<unknown>)(() => false, 250, controller.signal);
  setTimeout(() => controller.abort(new Error("verification abort")), 10);
  const error = await waiting.then(() => undefined, (reason: unknown) => reason);
  const elapsedMs = Date.now() - startedAt;
  const listenerCount = bridge.listenerCount("event");
  console.log("AUD-REL-001 wait actual:", { elapsedMs, listenerCount, error: error instanceof Error ? error.message : error });

  assert.ok(elapsedMs < 100, `Abort should reject promptly; actual ${elapsedMs}ms.`);
  assert.equal(listenerCount, 0, "Abort must remove the event listener.");
  assert.match(error instanceof Error ? error.message : String(error), /abort/i);
});

test("AUD-REL-001: worker pool stops scheduling new items after abort", async () => {
  const controller = new AbortController();
  const started: number[] = [];
  const results = await (runWorkerPool as unknown as (input: Record<string, unknown>) => Promise<unknown>)({
    items: [1, 2, 3],
    maxParallel: 1,
    signal: controller.signal,
    worker: async (item: number) => {
      started.push(item);
      if (item === 1) {
        setTimeout(() => controller.abort(), 5);
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      return item;
    }
  });
  console.log("AUD-REL-001 worker-pool actual:", { started, results });
  assert.deepEqual(started, [1], "No new worker may start after abort.");
});

test("AUD-REL-001: stopped result retains completed side-effect data", async () => {
  const runner = new JobRunner() as JobRunner & { dispatch: () => Promise<Record<string, unknown>> };
  runner.dispatch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { createdProfiles: ["profile-001", "profile-002", "profile-003"], requested: 6 };
  };
  const pending = runner.run({ command: "quick-create", settings: DEFAULT_RUNTIME_SETTINGS, quantity: 6, execute: true });
  setTimeout(() => runner.stop(), 5);
  const result = await pending;
  console.log("AUD-REL-001 partial-side-effect actual:", result);
  assert.equal(result.status, "stopped");
  assert.deepEqual(result.data, { createdProfiles: ["profile-001", "profile-002", "profile-003"], requested: 6 });
});
