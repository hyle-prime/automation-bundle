import assert from "node:assert/strict";
import test from "node:test";
import { isAutoCreateWorkflowStartedEvent } from "./core/chatgptLoginBatchService.js";

test("Auto Create workflow lease starts only from the post-dispatch terminal login receipt", () => {
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "logged_in", notes: "login_success" }), true);
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "logged_in", notes: "already_logged_in_preexisting" }), true);
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "logged_in", notes: "auto_create_payment_success" }), false);
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "offer_prompt", notes: "login_success" }), false);
  assert.equal(isAutoCreateWorkflowStartedEvent({ state: "logged_in", notes: "claim_offer_waiting" }), false);
});

