import assert from "node:assert/strict";
import test from "node:test";
import { retry } from "./utils/retry.js";

test("retry uses bounded exponential backoff only for retryable failures", async () => {
  let attempts = 0;
  const result = await retry(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error("transient");
    return "ok";
  }, {
    attempts: 4,
    delayMs: 1,
    jitterRatio: 0,
    shouldRetry: (error) => error instanceof Error && error.message === "transient"
  });
  assert.equal(result, "ok");
  assert.equal(attempts, 3);

  attempts = 0;
  await assert.rejects(() => retry(async () => {
    attempts += 1;
    throw new Error("invalid credential");
  }, {
    attempts: 4,
    delayMs: 1,
    shouldRetry: () => false
  }), /invalid credential/);
  assert.equal(attempts, 1);
});

test("retry backoff is cancelled immediately", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const running = retry(async () => {
    attempts += 1;
    throw new Error("transient");
  }, {
    attempts: 5,
    delayMs: 60_000,
    jitterRatio: 0,
    signal: controller.signal
  });
  controller.abort(new Error("stopped"));
  await assert.rejects(() => running, /stopped/);
  assert.equal(attempts, 1);
});
