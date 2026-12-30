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
  if (status === "manual_action_required" && ["manual_action:unknown", "manual_action_unknown"].includes(notes?.split(";", 1)[0] ?? "")) {
    return {
      label: "Review login page",
      message: "The helper could not identify this page. Check the open tab and complete any required verification manually."
    };
  }
  return undefined;
}

// Version values arrive from the extension. Only display recognized build IDs.
export function displayHelperVersion(value: unknown): string {
  if (value == null || value === "") return "missing";
  return typeof value === "string" && /^v?\d{1,4}\.\d{1,4}\.\d{1,5}(?: build [a-zA-Z0-9._-]{1,80})?$/.test(value)
    ? value : "unrecognized";
}

export function helperMismatchMessage(actual: unknown, expected: unknown): string {
  return `Helper reported ${displayHelperVersion(actual)}. Operator requires ${displayHelperVersion(expected)}. Check the extension loaded in this profile.`;
}
