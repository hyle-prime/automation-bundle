import test from "node:test";
import assert from "node:assert/strict";
import { drainAutoCreateLogin } from "./autoCreateLoginDrain.js";

test("login rejection still drains Quick Create finally before rejecting Stop-bound completion", async () => {
  let release!: () => void;
  const fullRun = new Promise<void>((resolve) => { release = resolve; });
  let settled = false;
  const drained = drainAutoCreateLogin(Promise.reject(new Error("login stopped")), fullRun)
    .finally(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  release();
  await assert.rejects(drained, /login stopped/);
  assert.equal(settled, true);
});

test("successful login is returned only after the full lifecycle settles", async () => {
  let release!: () => void;
  const fullRun = new Promise<void>((resolve) => { release = resolve; });
  let settled = false;
  const drained = drainAutoCreateLogin(Promise.resolve("success"), fullRun)
    .finally(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  release();
  assert.equal(await drained, "success");
});
