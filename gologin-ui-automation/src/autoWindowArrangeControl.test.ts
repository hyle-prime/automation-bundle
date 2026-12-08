import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { AutoWindowArrangeControl } from "./core/autoWindowArrangeControl.js";

test("disabled automatic arrange control skips tasks until explicitly resumed", async () => {
  const control = new AutoWindowArrangeControl();
  let calls = 0;

  await control.setEnabled(false);
  const skipped = await control.run(async () => {
    calls += 1;
    return "moved";
  });
  assert.deepEqual(skipped, { executed: false });
  assert.equal(calls, 0);

  await control.setEnabled(true);
  const executed = await control.run(async () => {
    calls += 1;
    return "moved";
  });
  assert.deepEqual(executed, { executed: true, value: "moved" });
  assert.equal(calls, 1);
});

test("disabling waits for the active automatic arrange and blocks every later task", async () => {
  const control = new AutoWindowArrangeControl();
  let release: (() => void) | undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const active = control.run(async () => {
    calls += 1;
    await released;
    return "complete";
  });

  let pauseCompleted = false;
  const pausing = control.setEnabled(false).then(() => { pauseCompleted = true; });
  await delay(5);
  assert.equal(pauseCompleted, false);

  const skippedWhilePausing = await control.run(async () => {
    calls += 1;
    return "unexpected";
  });
  assert.deepEqual(skippedWhilePausing, { executed: false });
  assert.equal(calls, 1);

  release!();
  assert.deepEqual(await active, { executed: true, value: "complete" });
  await pausing;
  assert.equal(pauseCompleted, true);
  assert.equal(control.getActiveCount(), 0);

  const skippedAfterPause = await control.run(async () => "unexpected");
  assert.deepEqual(skippedAfterPause, { executed: false });
});
