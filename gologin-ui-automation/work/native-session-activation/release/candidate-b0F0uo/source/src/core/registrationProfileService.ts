import { sessionManager } from "./session.js";
import type { ChatGptRegistrationProfileSummary } from "./chatgptRegistrationTypes.js";
import type { RuntimeSettings } from "./types.js";
import { readProfileRuntime, scanProfileRuntime } from "../gologin/profileRuntime.js";

export async function listRegistrationProfiles(
  settings: RuntimeSettings
): Promise<ChatGptRegistrationProfileSummary[]> {
  const { page } = await sessionManager.get(settings);
  const rows = await scanProfileRuntime(page);
  return rows
    .map(({ profile, status }) => ({ profile, status }))
    .sort((left, right) => left.profile.localeCompare(right.profile, undefined, {
      numeric: true,
      sensitivity: "base"
    }));
}

export async function inspectRegistrationProfile(
  settings: RuntimeSettings,
  profileName: string
): Promise<ChatGptRegistrationProfileSummary | null> {
  const normalized = profileName.trim();
  if (!normalized || normalized.length > 200) {
    throw new Error("Registration profile name must contain 1–200 characters.");
  }
  const { page } = await sessionManager.get(settings);
  const row = await readProfileRuntime(page, normalized);
  return row ? { profile: row.profile, status: row.status } : null;
}
