import { readProfileCreationAttempt } from "../src/core/profileCreationLedger.js";
import { inspectRegistrationProfile, listRegistrationProfiles } from "../src/core/registrationProfileService.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/core/types.js";
import { readVerifiedProfileIdentity } from "../src/gologin/profileRuntime.js";

const target = process.argv[2]?.trim();

if (!target) {
  throw new Error("Usage: npx tsx scripts/reconcile-registration-profile.ts <exact-profile-name>");
}

try {
  const rows = await listRegistrationProfiles(DEFAULT_RUNTIME_SETTINGS);
  const exact = rows.filter((row) => row.profile === target);
  const inspected = await inspectRegistrationProfile(DEFAULT_RUNTIME_SETTINGS, target);
  const ledger = await readProfileCreationAttempt(target);
  const { page } = await sessionManager.get(DEFAULT_RUNTIME_SETTINGS);
  const identity = await readVerifiedProfileIdentity(page, target).catch(() => null);

  process.stdout.write(`${JSON.stringify({
    target,
    totalRenderedProfiles: rows.length,
    exactRenderedCount: exact.length,
    exactStatus: exact[0]?.status ?? null,
    inspected: inspected
      ? { profile: inspected.profile, status: inspected.status }
      : null,
    verifiedIdentity: identity
      ? { profileName: identity.profileName, status: identity.status, hasProfileId: true }
      : null,
    ledger: ledger
      ? {
          profileName: ledger.profileName,
          submissionPerformed: ledger.submissionPerformed,
          confirmationStatus: ledger.confirmationStatus,
          hasConfirmedProfileId: Boolean(ledger.confirmedProfileId),
          errorCode: ledger.errorCode ?? null,
          updatedAt: ledger.updatedAt
        }
      : null
  }, null, 2)}\n`);
} finally {
  await sessionManager.close();
}
