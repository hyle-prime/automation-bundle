import assert from "node:assert/strict";
import test from "node:test";
import { isAutoCreateWorkflowStartedEvent, createAutoCreateWorkflowStartReceipt } from "./core/chatgptLoginBatchService.js";

test("Auto Create workflow lease starts only from the post-dispatch terminal login receipt", () => {
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "logged_in", notes: "login_success" }), true);
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "logged_in", notes: "already_logged_in_preexisting" }), true);
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "logged_in", notes: "auto_create_payment_success" }), false);
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "offer_prompt", notes: "login_success" }), false);
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "logged_in", notes: "claim_offer_waiting" }), false);
});

test('handoff and login result await the same durable workflow start receipt', async () => {
  let release!: () => void, starts = 0, done = false;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const start = createAutoCreateWorkflowStartReceipt(async () => { starts++; await pending; }, () => true);
  const handoff = start().then(accepted => { done = true; return accepted; });
  const login = start();
  await Promise.resolve();
  assert.equal(starts, 1);
  assert.equal(done, false);
  release();
  assert.deepEqual(await Promise.all([handoff, login]), [true, true]);
  assert.equal(await start(), true);
  assert.equal(starts, 1);
});

test('failed persistence and ownership loss cannot acknowledge a workflow handoff', async () => {
  const failed = createAutoCreateWorkflowStartReceipt(() => { throw Error('disk unavailable'); }, () => true);
  assert.equal(await failed(), false);
  let current = true;
  const retired = createAutoCreateWorkflowStartReceipt(async () => { current = false; }, () => current);
  assert.equal(await retired(), false);
});

