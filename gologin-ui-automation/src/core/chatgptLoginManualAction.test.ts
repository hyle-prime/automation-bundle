import assert from "node:assert/strict";
import test from "node:test";
import { chatGptLoginManualAction } from "./chatgptLoginManualAction.js";

test("an unavailable code asks for manual MFA without relabeling a rejected code", () => {
  assert.equal(chatGptLoginManualAction("invalid_totp", "totp_code_unavailable")?.label, "MFA verification required");
  assert.equal(chatGptLoginManualAction("invalid_totp", "code_rejected"), undefined);
  assert.equal(chatGptLoginManualAction("filling_totp", "totp_code_unavailable"), undefined);
});

test("a payment confirmation is a checkout handoff, distinct from other manual states", () => {
  assert.equal(
    chatGptLoginManualAction("manual_action_required", "manual_action:payment_confirmation;root=1;payment=1")?.label,
    "Checkout requires review"
  );
  assert.equal(chatGptLoginManualAction("manual_action_required", "manual_action:password"), undefined);
  assert.equal(chatGptLoginManualAction("login_success", "manual_action:payment_confirmation"), undefined);
});
