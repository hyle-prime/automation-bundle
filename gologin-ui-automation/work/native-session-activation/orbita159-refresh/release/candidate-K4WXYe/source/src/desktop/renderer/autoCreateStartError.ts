/** Only these fixed messages may be shown for failed Auto Create admission. */
const reasons: Record<string, string> = {
  INPUT: "The input could not be accepted. Check the account line format.",
  BUSY: "Another operation is still active. Wait for it to finish.",
  STATE_READ: "Saved Auto Create state could not be read. Keep the saved state intact.",
  STATE_WRITE: "Auto Create could not save its state. Check the existing profile before retrying.",
  ASSIGNMENT_READ: "The saved account assignment could not be verified.",
  ASSIGNMENT_FAILED: "The previous assignment was not completed successfully. Automatic reuse is blocked.",
  BINDING_MISSING: "The saved operation is missing its original account or profile link. Check the existing profile manually.",
  BINDING_CONFLICT: "The saved account and profile links conflict. Verify the original operation before retrying.",
  NO_SLOT: "No matching saved slot remains. Check the existing profile manually.",
  SLOT_STATE: "The saved slot is not in a state that permits reuse.",
  SLOT_ID_MISSING: "The saved profile ID is missing. Check the original profile manually.",
  VERIFY_UNAVAILABLE: "The exact profile could not be verified. Check that the original profile is visible and unique.",
  CREATE_UNCONFIRMED: "The original Create record does not confirm one profile ID. Check the existing profile manually.",
  NOT_RUNNING: "A running profile could not be confirmed. Check the original profile status.",
  IDENTITY: "The exact profile identity could not be verified. Check the original profile ID.",
  MULTIPLE: "The submitted accounts are blocked for different reasons. Check each saved assignment.",
  RESUME: "The paused operation could not resume. Check its saved status.",
  START: "Auto Create failed during the start phase. Check the current operation status.",
  STOPPED: "Auto Create was superseded or stopped before it could start.",
  SAFETY_MIGRATION: "Auto Create safety state could not be committed.",
  STOP_UNCONFIRMED: "The previous Stop is not durably confirmed yet.",
  SETUP: "Auto Create could not prepare the operation. Check the current operation status.",
  GATE: "The request could not enter Auto Create. Check whether another operation is active.",
  UNEXPECTED: "Auto Create encountered an unexpected error. Check the current operation status.",
  NOI_TRANSPORT_UNAVAILABLE: "Nối is unavailable. Check Companion, Native Broker, Proof Service and the extension. No new profile was created. Status and Stop remain available.",
  NOI_UNAVAILABLE: "Nối is not ready for Auto Create. Check its connection before starting.",
  OWNER_RECONCILE: "Previous operations still need reconciliation. Check detached workflows and their final results before starting a new batch.",
  OWNER_UNRESOLVED: "Previous account assignment remains. Check the profile and its login result before retrying.",
  NOI_RECONCILE: "A profile from a previous Nối operation needs reconciliation before a new run.",
  TRANSPORT: "No verified start result reached this window. Check Auto Create status before retrying."
};

export function autoCreateStartErrorMessage(error: unknown, inputCleared = true): string {
  let message = "";
  try {
    if (typeof error === "string") message = error;
    else if (error && typeof error === "object" && "message" in error
      && typeof error.message === "string") message = error.message;
  } catch {
    // A foreign error object may have an inaccessible message property.
  }
  const tag = /\[AC_START_([A-Z_]+)\]\s*$/.exec(message)?.[1];
  const code = tag && Object.prototype.hasOwnProperty.call(reasons, tag) ? tag : "TRANSPORT";
  return `${reasons[code]} [AC_START_${code}] ${inputCleared ? "Input cleared." : "Input retained."}`;
}
