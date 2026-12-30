const SENSITIVE_KEY = /password|totp|totpSecret|totpCode|code|secret|authorization|cookie|token|session|localStorage|sessionStorage/i;
const IDENTITY_KEY = /username|email|account/i;

export function redactChatGptSensitive(input: unknown, key = ""): unknown {
  if (SENSITIVE_KEY.test(key)) return "***";
  if (IDENTITY_KEY.test(key) && typeof input === "string") {
    return input.replace(/\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi, "$1***@$2");
  }
  if (Array.isArray(input)) return input.map((item) => redactChatGptSensitive(item));
  if (input && typeof input === "object") {
    return Object.fromEntries(
      Object.entries(input).map(([childKey, child]) => [childKey, redactChatGptSensitive(child, childKey)])
    );
  }
  return input;
}
