import type { AdvancedConfig } from "../config/schema.js";
import type { ProfileCreationLedgerEntry } from "../core/profileCreationLedger.js";

// Location controls have their own tabs and are applied before Advanced.
// Unknown/future fields and explicit clear values must still take the checked path.
export function needsAdvancedCreationTab(advanced: AdvancedConfig): boolean {
  return Object.entries(advanced).some(([key, value]) =>
    value !== undefined && !["timezone", "geolocation", "geolocationBasedOnIp",
      "geolocationLatitude", "geolocationLongitude", "geolocationAccuracy"].includes(key)
  );
}

export interface ProfileSearchResult {
  found: boolean;
  profileId?: string;
}

export interface ProfileCreationFlowOutcome {
  status: "success" | "unknown" | "failed";
  errorCode?: string;
  retryable: boolean;
  submissionPerformed: boolean;
  profileMayExist: boolean;
  rowConfirmed: boolean;
  confirmedProfileId?: string;
  recovered: boolean;
  confirmationSkipped?: boolean;
}

export class ProfileCreationRejectedError extends Error {
  readonly code = "PROFILE_CREATION_REJECTED";
  readonly retryable = false;
  readonly submissionPerformed = true;
}

export async function runProfileCreationFlow(input: {
  priorAttempt: ProfileCreationLedgerEntry | null;
  reconcile: () => Promise<ProfileSearchResult>;
  prepare: () => Promise<void>;
  submitOnce: () => Promise<boolean>;
  confirm: () => Promise<ProfileSearchResult>;
  deferConfirmation?: boolean;
  skipConfirmation?: boolean;
}): Promise<ProfileCreationFlowOutcome> {
  const priorMayExist = Boolean(input.priorAttempt?.submissionPerformed)
    && input.priorAttempt?.errorCode !== "PROFILE_CREATION_REJECTED";
  const reconciled = await input.reconcile();
  if (reconciled.found) {
    if (!priorMayExist) {
      return {
        status: "failed",
        errorCode: "DUPLICATE_PROFILE_NAME_DETECTED",
        retryable: false,
        submissionPerformed: false,
        profileMayExist: true,
        rowConfirmed: true,
        confirmedProfileId: reconciled.profileId,
        recovered: false
      };
    }
    return {
      status: "success",
      retryable: false,
      submissionPerformed: false,
      profileMayExist: true,
      rowConfirmed: true,
      confirmedProfileId: reconciled.profileId,
      recovered: true
    };
  }
  if (priorMayExist) {
    return {
      status: "unknown",
      errorCode: "PROFILE_CREATION_RECONCILIATION_PENDING",
      retryable: true,
      submissionPerformed: false,
      profileMayExist: true,
      rowConfirmed: false,
      recovered: false
    };
  }

  await input.prepare();
  let submitted = false;
  try {
    if (submitted) throw new Error("Create submission was already performed for this attempt.");
    submitted = await input.submitOnce();
  } catch (error) {
    if (error instanceof ProfileCreationRejectedError) {
      return {
        status: "failed",
        errorCode: error.code,
        retryable: error.retryable,
        submissionPerformed: error.submissionPerformed,
        profileMayExist: false,
        rowConfirmed: false,
        recovered: false
      };
    }
    throw error;
  }
  if (input.skipConfirmation) {
    return {
      status: "success",
      retryable: false,
      submissionPerformed: submitted,
      profileMayExist: true,
      rowConfirmed: false,
      recovered: false,
      confirmationSkipped: true
    };
  }
  if (input.deferConfirmation) {
    return {
      status: "unknown",
      errorCode: "PROFILE_CREATION_CONFIRMATION_DEFERRED",
      retryable: true,
      submissionPerformed: submitted,
      profileMayExist: true,
      rowConfirmed: false,
      recovered: false
    };
  }
  const confirmed = await input.confirm();
  if (!confirmed.found) {
    return {
      status: "unknown",
      errorCode: "PROFILE_CREATION_CONFIRMATION_TIMEOUT",
      retryable: true,
      submissionPerformed: submitted,
      profileMayExist: true,
      rowConfirmed: false,
      recovered: false
    };
  }
  return {
    status: "success",
    retryable: false,
    submissionPerformed: submitted,
    profileMayExist: true,
    rowConfirmed: true,
    confirmedProfileId: confirmed.profileId,
    recovered: false
  };
}
