import type { ChatGptAccountInput, SafeChatGptAccountPreview } from "./chatgptLoginTypes.js";
export { redactChatGptSensitive } from "./chatgptRedaction.js";

const BASE32_TOTP = /^[A-Z2-7]+=*$/;

function normalizeSecret(secret: string): string {
  return secret.replace(/\s+/g, "").toUpperCase();
}

export function validateTotpSecret(secret: string): boolean {
  const normalized = normalizeSecret(secret);
  return normalized.length >= 16 && BASE32_TOTP.test(normalized);
}

export function parseChatGptAccountLines(
  text: string,
  options: { allowAccountReuse?: boolean } = {}
): ChatGptAccountInput[] {
  const accounts: ChatGptAccountInput[] = [];
  const seen = new Map<string, number>();
  const lines = text.split(/\r?\n/);
  for (const [index, rawLine] of lines.entries()) {
    if (!rawLine.trim()) continue;
    const columns = rawLine.split("\t");
    if (columns.length !== 3) {
      throw new Error(`Account line ${index + 1} must contain exactly username, password, and 2FA secret separated by TAB.`);
    }
    const username = columns[0]!.trim();
    const password = columns[1] ?? "";
    const totpSecret = normalizeSecret(columns[2]!.trim());
    if (!username) throw new Error(`Account line ${index + 1} is missing username.`);
    if (!password) throw new Error(`Account line ${index + 1} is missing password.`);
    if (!totpSecret) throw new Error(`Account line ${index + 1} is missing 2FA secret.`);
    if (!validateTotpSecret(totpSecret)) throw new Error(`Account line ${index + 1} has an invalid 2FA secret.`);
    const accountKey = username.toLocaleLowerCase();
    const previousLine = seen.get(accountKey);
    if (previousLine !== undefined && !options.allowAccountReuse) {
      throw new Error(`Account line ${index + 1} duplicates line ${previousLine}; allowAccountReuse is false.`);
    }
    seen.set(accountKey, index + 1);
    accounts.push({ username, password, totpSecret });
  }
  return accounts;
}

const PREVIEW_EMAIL = /^([a-z0-9])[a-z0-9_%+-]*(?:\.[a-z0-9_%+-]+)*@((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})$/i;

export function safeChatGptAccountPreview(account: ChatGptAccountInput): SafeChatGptAccountPreview {
  const email = PREVIEW_EMAIL.exec(account.username);
  return {
    username: email ? `${email[1]}***@${email[2]}` : "***",
    passwordMasked: "***",
    totpSecretMasked: "***"
  };
}
