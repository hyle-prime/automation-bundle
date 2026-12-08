import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { atomicWriteFile } from "../utils/atomicFile.js";
import { AutomationCoordinator } from "./automationCoordinator.js";
import { validateTotpSecret } from "./chatgptAccountParser.js";

export const CHATGPT_REGISTRATION_ACCOUNTS_PATH = resolve(
  "artifacts",
  "chatgpt-registration-accounts.txt"
);

const accountStoreCoordinators = new Map<string, AutomationCoordinator>();

function coordinatorFor(path: string): AutomationCoordinator {
  let coordinator = accountStoreCoordinators.get(path);
  if (!coordinator) {
    coordinator = new AutomationCoordinator(`${path}.lock`);
    accountStoreCoordinators.set(path, coordinator);
  }
  return coordinator;
}

export interface ChatGptRegistrationAccountRecord {
  runId: string;
  email: string;
  password: string;
  totpSecret: string;
}

function singleLineField(name: string, value: string): string {
  if (!value || /[\t\r\n]/.test(value)) {
    throw new Error(`${name} must be a non-empty single-line value without TAB characters.`);
  }
  return value;
}

async function readExistingAccountText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export async function appendChatGptRegistrationAccount(
  record: ChatGptRegistrationAccountRecord,
  options: { path?: string } = {}
): Promise<{ path: string; appended: boolean }> {
  const path = options.path ?? CHATGPT_REGISTRATION_ACCOUNTS_PATH;
  const email = singleLineField("email", record.email.trim());
  const password = singleLineField("password", record.password);
  const totpSecret = singleLineField(
    "totpSecret",
    record.totpSecret.replace(/\s+/g, "").toUpperCase()
  );
  if (!email.includes("@")) throw new Error("email is invalid.");
  if (!validateTotpSecret(totpSecret)) throw new Error("totpSecret is invalid.");

  const line = `${email}\t${password}\t${totpSecret}`;
  return coordinatorFor(path).runExclusive(`registration-account:${record.runId}`, async () => {
    const existing = await readExistingAccountText(path);
    const lines = existing.split(/\r?\n/).filter(Boolean);
    if (lines.includes(line)) {
      return { path, appended: false };
    }
    const emailPrefix = `${email}\t`;
    if (lines.some((candidate) => candidate.startsWith(emailPrefix))) {
      throw new Error("Refusing to append a second record for the same registration email.");
    }
    const next = existing
      ? `${existing.replace(/[\r\n]+$/g, "")}\n${line}\n`
      : `${line}\n`;
    await atomicWriteFile(path, next);
    return { path, appended: true };
  });
}
