import assert from "node:assert/strict";
import test from "node:test";
import { classifyEvidence, evidenceLabel, normalizeEvidence, safeLoginReason } from "./autoCreateEvidence.js";
import { mapAutoCreateLogin } from "./autoCreateProduction.js";

test("Missing MFA code cannot authorize terminal assignment or cleanup", () => {
  const result = mapAutoCreateLogin("invalid_totp", "totp_code_unavailable");
  assert.equal(result.login, "unknown");
  assert.equal(result.evidence.authentication, "unknown");
  assert.equal(result.evidence.reasonCode, "totp_code_unavailable");
  assert.equal(result.evidence.needsReview, true);
});

const cases = [
  ["login_success", undefined, "success", "success"],
  ["already_logged_in", "already_logged_in_preexisting", "already_logged_in", "already_logged_in"],
  ["invalid_credentials", undefined, "invalid_credentials", "invalid_credentials"],
  ["invalid_totp", "code_rejected", "invalid_totp", "invalid_totp"],
  ["manual_action_required", "manual_action:email_verification", "unknown", "unknown"],
  ["manual_action_required", undefined, "unknown", "unknown"],
  ["manual_action_required", "auto_create_offer_gate_upgrade", "offer_upgrade", "unknown"],
  ["manual_action_required", "auto_create_offer_gate_unconfirmed", "offer_unconfirmed", "unknown"],
  ["manual_action_required", "auto_create_ctrl_shift_9_handoff_unconfirmed", "handoff_unconfirmed", "unknown"],
  ["manual_action_required", "auto_create_ctrl_shift_9_exhausted", "handoff_unconfirmed", "unknown"],
  ["manual_action_required", "auto_create_ctrl_shift_9_timeout", "handoff_unconfirmed", "unknown"],
  ["proxy_or_page_slow", undefined, "proxy_or_page_slow", "unknown"],
  ["page_timeout", undefined, "proxy_or_page_slow", "unknown"],
  ["offer_missing", undefined, "offer_missing", "unknown"],
  ["extension_not_reloaded", undefined, "failed", "unknown"],
  [undefined, undefined, "unknown", "unknown"],
  ["unknown", undefined, "unknown", "unknown"],
  ["unexpected", undefined, "unknown", "unknown"],
  ["offer_verified", undefined, "unknown", "unknown"],
  ["success", undefined, "unknown", "success"],
  ["manual_login_observed", undefined, "unknown", "manual_login_observed"],
  ["handoff_unconfirmed", undefined, "unknown", "unknown"],
  ["email_verification", undefined, "unknown", "unknown"]
] as const;
for (const [status, reason, login, authentication] of cases) {
  test("Batch result " + status + " / " + reason + " keeps evidence separate from reducer permissions", () => {
    const result = mapAutoCreateLogin(status, reason);
    assert.equal(result.login, login);
    assert.equal(result.evidence.authentication, authentication);
    assert.deepEqual(normalizeEvidence(JSON.parse(JSON.stringify(result.evidence))), result.evidence);
    assert.ok(evidenceLabel(result.evidence).length);
  });
}

test("Absent callbacks, failed operations, slow pages and pending manual verification remain distinct", () => {
  assert.equal(classifyEvidence(undefined).outcome, "missing_callback");
  assert.equal(classifyEvidence("failed").authentication, "unknown");
  assert.notDeepEqual(classifyEvidence("page_timeout"), classifyEvidence("proxy_or_page_slow"));
  assert.equal(classifyEvidence("manual_action_required", "manual_action:email_verification_password_link_unavailable").reasonCode,
    "email_verification_password_link_unavailable");
  assert.equal(classifyEvidence("manual_action_required", "manual_action:email_verification").reasonCode, "email_verification");
  assert.equal(classifyEvidence("manual_action_required").needsReview, true);
  assert.equal(classifyEvidence("manual_action_required", "auto_create_offer_gate_upgrade").offer, "upgrade");
  assert.equal(classifyEvidence("offer_verified").offer, "verified");
  assert.equal(classifyEvidence("handoff_unconfirmed").handoff, "unconfirmed");
  assert.equal(classifyEvidence("success", "auto_create_ctrl_shift_9_accepted").handoff, "accepted");
  assert.equal(classifyEvidence("success", "auto_create_ctrl_shift_9_accepted").authentication, "success");
  assert.equal(classifyEvidence("success", "auto_create_offer_gate_upgrade").offer, "upgrade");
});

test("Conflicting result is held, unknown reason and extensions do not leak into durable or UI records", () => {
  const conflicting = mapAutoCreateLogin("login_success", "invalid_credentials");
  assert.equal(conflicting.login, "unknown");
  assert.equal(conflicting.evidence.confidence, "conflicting");
  assert.equal(conflicting.evidence.authentication, "unknown");
  assert.equal(normalizeEvidence({ ...conflicting.evidence, confidence: "observed" }), undefined);
  const canary = "synthetic_do_not_record";
  for (const reason of [canary, "auto_create_ctrl_shift_9_" + canary, { stack: canary }, [canary]]) {
    const evidence = classifyEvidence("manual_action_required", reason);
    const saved = normalizeEvidence({ ...evidence, metadata: canary });
    assert.deepEqual(saved, evidence);
    assert.doesNotMatch(JSON.stringify([saved, evidenceLabel(evidence)]), /synthetic_do_not_record/);
    assert.equal(mapAutoCreateLogin("manual_action_required", reason).login, "unknown");
  }
  assert.equal(safeLoginReason("manual_action:payment_confirmation;synthetic_do_not_record"), "payment_confirmation");
  assert.equal(normalizeEvidence(undefined), undefined);
  assert.equal(normalizeEvidence({ outcome: "success" }), undefined);
  assert.equal(normalizeEvidence({ ...classifyEvidence("success"), reasonCode: canary }), undefined);
  assert.equal(classifyEvidence(canary).outcome, "unrecognized");
});

test("manual intervention conflicts with asserted success", () => {
  for (const reason of ["manual_action:payment_confirmation", "manual_action_required", "manual_action:email_verification_after_totp"]) {
    const result = mapAutoCreateLogin("login_success",reason);
    assert.equal(result.login,"unknown");
    assert.equal(result.evidence.confidence,"conflicting");
    assert.equal(result.evidence.authentication,"unknown");
  }
});

test("email verification after TOTP has a dedicated durable reason and unknown authentication", () => {
  const result = mapAutoCreateLogin("manual_action_required", "manual_action:email_verification_after_totp");
  assert.equal(result.login, "unknown");
  assert.equal(result.evidence.authentication, "unknown");
  assert.equal(result.evidence.reasonCode, "email_verification_after_totp");
  assert.equal(normalizeEvidence(result.evidence)?.reasonCode, "email_verification_after_totp");
});

test("manual action with unknown subtype still conflicts with success after normalization", () => {
  for (const raw of ["manual_action:unknown", "manual_action:PRIVATE_TYPE;PRIVATE_SUFFIX"]) {
    const result = mapAutoCreateLogin("login_success", safeLoginReason(raw));
    assert.equal(result.login, "unknown");
    assert.equal(result.evidence.confidence, "conflicting");
    assert.equal(result.evidence.reasonCode, "manual_action_required");
    assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
  }
});