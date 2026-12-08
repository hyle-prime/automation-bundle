import assert from "node:assert/strict";
import test from "node:test";
import { runWorkerPool } from "./core/workerPool.js";

test("worker pool respects maxParallel=1", async () => {
  let active = 0;
  let maxActive = 0;
  const results = await runWorkerPool({
    items: [1, 2, 3],
    maxParallel: 1,
    worker: async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return item * 2;
    }
  });
  assert.equal(maxActive, 1);
  assert.deepEqual(results.map((result) => result.value), [2, 4, 6]);
});

test("worker pool respects maxParallel=2 and continues after failures", async () => {
  let active = 0;
  let maxActive = 0;
  const results = await runWorkerPool({
    items: [1, 2, 3, 4],
    maxParallel: 2,
    worker: async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (item === 2) throw new Error("planned failure");
      return item;
    }
  });
  assert.equal(maxActive, 2);
  assert.equal(results[1]?.status, "rejected");
  assert.deepEqual(results.filter((result) => result.status === "fulfilled").map((result) => result.value), [1, 3, 4]);
});

test("worker pool keeps result order independent of connection completion order", async () => {
  const completions: string[] = [];
  const items = [
    { profile: "US-001", nonce: "nonce-a", account: "user-a@example.test", delay: 20 },
    { profile: "US-002", nonce: "nonce-b", account: "user-b@example.test", delay: 1 }
  ];
  const results = await runWorkerPool({
    items,
    maxParallel: 2,
    worker: async (item) => {
      await new Promise((resolve) => setTimeout(resolve, item.delay));
      completions.push(item.nonce);
      return { profile: item.profile, nonce: item.nonce, account: item.account };
    }
  });

  assert.deepEqual(completions, ["nonce-b", "nonce-a"]);
  assert.deepEqual(results.map((result) => result.value?.account), ["user-a@example.test", "user-b@example.test"]);
  assert.deepEqual(results.map((result) => result.value?.nonce), ["nonce-a", "nonce-b"]);
});

test("worker pool cancellation stops queued work and classifies interrupted work", async () => {
  const controller = new AbortController();
  const started: number[] = [];
  const resultsPromise = runWorkerPool({
    items: [1, 2, 3],
    maxParallel: 1,
    signal: controller.signal,
    worker: async (item, _index, signal) => {
      started.push(item);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(resolve, 5000);
        signal?.addEventListener("abort", () => {
          clearTimeout(timeout);
          reject(signal.reason);
        }, { once: true });
      });
      return item;
    }
  });
  controller.abort(new Error("test stop"));
  const results = await resultsPromise;
  assert.deepEqual(started, [1]);
  assert.deepEqual(results.map((result) => result.status), ["stopped", "stopped", "stopped"]);
});

test("twelve registration-like workers progress independently while OTP and network peers are slow", async () => {
  let releaseLateOtp!: () => void;
  let releaseSlowNetwork!: () => void;
  const lateOtp = new Promise<void>((resolve) => { releaseLateOtp = resolve; });
  const slowNetwork = new Promise<void>((resolve) => { releaseSlowNetwork = resolve; });
  const completions: string[] = [];
  const starts: string[] = [];
  const items = Array.from({ length: 12 }, (_, index) => ({
    profile: `TH-fixture-${index + 1}`,
    orderId: `order-fixture-${index + 1}`,
    mode: index < 9 ? "fast" : index < 11 ? "late-otp" : "slow-network"
  }));

  const resultsPromise = runWorkerPool({
    items,
    maxParallel: 12,
    worker: async (item) => {
      starts.push(item.profile);
      if (item.mode === "late-otp") await lateOtp;
      if (item.mode === "slow-network") await slowNetwork;
      completions.push(item.profile);
      return { profile: item.profile, orderId: item.orderId };
    }
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(starts.length, 12, "all workers must start without a global serial lock");
  assert.equal(completions.length, 9, "fast siblings must finish while three peers remain slow");

  releaseLateOtp();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(completions.length, 11, "late OTP siblings must not wait for the network-stalled peer");

  releaseSlowNetwork();
  const results = await resultsPromise;
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 12);
  assert.deepEqual(
    results.map((result) => result.value),
    items.map((item) => ({ profile: item.profile, orderId: item.orderId })),
    "each worker result must retain its own profile/order correlation"
  );
});
