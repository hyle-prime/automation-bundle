import assert from "node:assert/strict";
import test from "node:test";
import { closeSelectedLoginProfileForVerification, autoCreateLoginDiagnosticStage, isTerminalAutoCreateOfferResult } from "./core/chatgptLoginBatchService.js";

test("Auto Create lifecycle markers separate detected form, released credentials, submit receipt and timeout", () => {
  assert.equal(autoCreateLoginDiagnosticStage({type:"state", state:"logged_in", notes:"noi_rotation_STALE_SESSION"}), "noi_rotation_STALE_SESSION");
  assert.equal(autoCreateLoginDiagnosticStage({type:"state", state:"logged_in", notes:"noi_rotation_untrusted_value"}), undefined);
  assert.equal(autoCreateLoginDiagnosticStage({ type: "presence" }), "helper_connected");
  assert.equal(autoCreateLoginDiagnosticStage({ type: "state", state: "email_step" }), "email_form_detected");
  assert.equal(autoCreateLoginDiagnosticStage({ type: "account_released", state: "email_step" }), "credentials_released");
  assert.equal(autoCreateLoginDiagnosticStage({ type: "automation_receipt", state: "email_step" }), "email_submit_dispatched");
  assert.equal(autoCreateLoginDiagnosticStage({ type: "result", state: "proxy_or_page_slow" }), "login_timeout_or_page_slow");
  assert.equal(autoCreateLoginDiagnosticStage({ type: "result", state: "manual_action_required",
    notes: "auto_create_offer_gate_unconfirmed" }), "offer_unconfirmed");
  assert.equal(autoCreateLoginDiagnosticStage({ type: "state", state: "unknown", notes: "untrusted text" }), undefined);
});

test("only an authenticated terminal offer result can override a later batch failure", () => {
  assert.equal(isTerminalAutoCreateOfferResult({ type: "result", state: "manual_action_required",
    notes: "auto_create_offer_gate_upgrade" }), true);
  assert.equal(isTerminalAutoCreateOfferResult({ type: "result", state: "manual_action_required",
    notes: "auto_create_offer_gate_unconfirmed" }), true);
  assert.equal(isTerminalAutoCreateOfferResult({ type: "state", state: "manual_action_required",
    notes: "auto_create_offer_gate_upgrade" }), false);
  assert.equal(isTerminalAutoCreateOfferResult({ type: "result", state: "manual_action_required",
    notes: "other_manual_action" }), false);
});

test("only the specific post-TOTP verification result is terminal", () => {
  assert.equal(isTerminalAutoCreateOfferResult({type: "result", state: "manual_action_required", notes: "manual_action:email_verification_after_totp"}), true);
  assert.equal(isTerminalAutoCreateOfferResult({type: "result", state: "manual_action_required", notes: "manual_action:email_verification"}), false);
  assert.equal(isTerminalAutoCreateOfferResult({type: "state", state: "manual_action_required", notes: "manual_action:email_verification_after_totp"}), false);
});

test("normal login closes only the selected profile for the post-TOTP reason", async () => {
  let closes = 0;
  const run = (reasonCode: string, startStatus: string, profileId: string | undefined, close: () => Promise<boolean> = async () => { closes++; return true; }) =>
    closeSelectedLoginProfileForVerification({ reasonCode, startStatus, profileId, close });
  assert.equal(await run("email_verification_after_totp", "requested", "id"), true);
  assert.equal(await run("email_verification_after_totp", "already_running", "id"), true);
  assert.equal(closes, 2);
  assert.equal(await run("email_verification", "already_running", "id"), undefined);
  assert.equal(await run("totp_tracking_unavailable", "already_running", "id"), undefined);
  assert.equal(await run("email_verification_after_totp", "requested", undefined), false);
  assert.equal(await run("email_verification_after_totp", "unavailable", "id"), false);
  assert.equal(closes, 2);
  assert.equal(await run("email_verification_after_totp", "already_running", "id", async () => { throw Error("identity mismatch"); }), false);
  assert.equal(await run("email_verification_after_totp", "already_running", "id", async () => false), false);
});
