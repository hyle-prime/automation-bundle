import assert from "node:assert/strict";
import test from "node:test";
import { autoCreateLoginDiagnosticStage, isTerminalAutoCreateOfferResult } from "./core/chatgptLoginBatchService.js";

test("Auto Create lifecycle markers separate detected form, released credentials, submit receipt and timeout", () => {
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
