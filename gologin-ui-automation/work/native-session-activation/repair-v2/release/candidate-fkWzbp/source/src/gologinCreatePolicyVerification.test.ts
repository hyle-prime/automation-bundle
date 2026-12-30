import assert from "node:assert/strict";
import test from "node:test";
import { withSettingsVerification, type ProfileCreationOutcome } from "./gologin/profiles.js";

const confirmed: ProfileCreationOutcome = {
  name: "policy-US-001", status: "success", rowConfirmed: true,
  confirmedProfileId: "1234567890abcdef12345678", submissionPerformed: true,
  profileMayExist: true, recovered: false
};

for (const verified of ["failed", "unknown"] as const) {
  test(`post-save ${verified} settings retain exact identity and forbid Create retry`, () => {
    const outcome = withSettingsVerification(confirmed, verified);
    assert.equal(outcome.status, verified);
    assert.equal(outcome.settingsVerified, verified);
    assert.equal(outcome.rowConfirmed, true);
    assert.equal(outcome.confirmedProfileId, confirmed.confirmedProfileId);
    assert.equal(outcome.submissionPerformed, true);
    assert.equal(outcome.profileMayExist, true);
    assert.equal(outcome.retryable, false);
    assert.equal(outcome.errorCode, "PROFILE_POST_CREATE_VERIFICATION_INCOMPLETE");
  });
}

test("readback failure for reconciled creation retains recovery identity without resubmission", () => {
  const outcome = withSettingsVerification({ ...confirmed, recovered: true, submissionPerformed: false }, "failed");
  assert.equal(outcome.recovered, true);
  assert.equal(outcome.submissionPerformed, false);
  assert.equal(outcome.confirmedProfileId, confirmed.confirmedProfileId);
  assert.equal(outcome.rowConfirmed, true);
  assert.equal(outcome.retryable, false);
});

test("successful settings verification clears stale settings error only", () => {
  const outcome = withSettingsVerification({ ...confirmed, errorCode: "old", retryable: true }, "success");
  assert.equal(outcome.settingsVerified, "success");
  assert.equal(outcome.status, "success");
  assert.equal(outcome.errorCode, undefined);
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.confirmedProfileId, confirmed.confirmedProfileId);
});
