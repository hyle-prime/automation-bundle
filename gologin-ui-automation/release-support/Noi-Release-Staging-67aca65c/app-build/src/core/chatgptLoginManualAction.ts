export function chatGptLoginManualAction(status: string, notes?: string) {
  if (status === "invalid_totp" && notes === "totp_code_unavailable") {
    return {
      label: "MFA verification required",
      message: "The helper could not obtain an MFA code. Enter a current code from your authenticator app in this profile."
    };
  }
  if (status === "manual_action_required" && notes?.split(";", 1)[0] === "manual_action:payment_confirmation") {
    return {
      label: "Checkout requires review",
      message: "Review the checkout page in this profile."
    };
  }
  return undefined;
}
