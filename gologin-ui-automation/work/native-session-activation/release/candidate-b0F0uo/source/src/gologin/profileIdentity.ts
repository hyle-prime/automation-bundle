import type { Locator } from "playwright";

export type RuntimeState = "running" | "stopped" | "unknown";

export interface VerifiedProfileIdentity {
  profileId: string;
  profileName: string;
  status: RuntimeState;
}

export class ProfileIdentityError extends Error {
  constructor(
    public readonly code: "PROFILE_NOT_FOUND" | "PROFILE_ID_MISMATCH" | "PROFILE_NAME_MISMATCH" | "PROFILE_ROW_DISCONNECTED" | "PROFILE_ALREADY_RUNNING" | "PROFILE_RUNTIME_UNKNOWN" | "PROFILE_NOT_OWNED",
    message: string
  ) {
    super(message);
    this.name = "ProfileIdentityError";
  }
}

export interface ProfileRowSnapshot {
  renderedText: string;
  cellTexts: string[];
  html: string;
  rowText: string;
  connected: boolean;
}

function normalizedRenderedLines(value: string): string[] {
  return value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function readRenderedLines(snapshot: Pick<ProfileRowSnapshot, "renderedText" | "cellTexts">): string[] {
  const rendered = normalizedRenderedLines(snapshot.renderedText);
  if (rendered.length) return rendered;
  return snapshot.cellTexts.flatMap(normalizedRenderedLines);
}

export function profileIdFromSnapshot(snapshot: ProfileRowSnapshot): string | null {
  const routeIds = [...snapshot.html.matchAll(/#\/update\/([a-f0-9]{24})(?![a-f0-9])/ig)].map((match) => match[1]!);
  const candidateIds = routeIds.length
    ? routeIds
    : [...snapshot.html.matchAll(/(?<![a-f0-9])([a-f0-9]{24})(?![a-f0-9])/ig)].map((match) => match[1]!);
  const unique = [...new Set(candidateIds.map((id) => id.toLowerCase()))];
  return unique.length === 1 ? unique[0]! : null;
}

function statusFromRowText(text: string): RuntimeState {
  if (/\bStop\b|running|starting/i.test(text)) return "running";
  if (/\bRun\b|\bready\b|stopped/i.test(text)) return "stopped";
  return "unknown";
}

export function validateProfileIdentityEvidence(
  evidence: { exactName: string; profileId: string | null; rowText: string },
  expectedName: string,
  expectedId?: string
): VerifiedProfileIdentity {
  if (evidence.exactName !== expectedName) {
    throw new ProfileIdentityError(
      "PROFILE_NAME_MISMATCH",
      `Expected profile name ${expectedName}, but the selected row belongs to ${evidence.exactName || "an unknown profile"}.`
    );
  }
  if (!evidence.profileId) {
    throw new ProfileIdentityError("PROFILE_ID_MISMATCH", `Profile ID for ${expectedName} was not exposed by the selected row.`);
  }
  if (expectedId && evidence.profileId !== expectedId) {
    throw new ProfileIdentityError(
      "PROFILE_ID_MISMATCH",
      `Expected profile ID ${expectedId} for ${expectedName}, but the selected row exposes ${evidence.profileId}.`
    );
  }
  return {
    profileId: evidence.profileId,
    profileName: expectedName,
    status: statusFromRowText(evidence.rowText)
  };
}

export function identityFromProfileRowSnapshot(
  snapshot: ProfileRowSnapshot,
  expectedName: string,
  expectedId?: string
): VerifiedProfileIdentity {
  if (!snapshot.connected) {
    throw new ProfileIdentityError("PROFILE_ROW_DISCONNECTED", `Profile row for ${expectedName} was detached before verification.`);
  }
  const lines = readRenderedLines(snapshot);
  return validateProfileIdentityEvidence({
    exactName: lines[0] ?? "",
    profileId: profileIdFromSnapshot(snapshot),
    rowText: snapshot.rowText || lines.join("\n")
  }, expectedName, expectedId);
}

export function validateFreshProfileRowSnapshots(
  initial: ProfileRowSnapshot,
  fresh: ProfileRowSnapshot,
  expectedName: string,
  expectedId: string
): VerifiedProfileIdentity {
  identityFromProfileRowSnapshot(initial, expectedName, expectedId);
  return identityFromProfileRowSnapshot(fresh, expectedName, expectedId);
}

export async function snapshotProfileRow(row: Locator): Promise<ProfileRowSnapshot> {
  return row.evaluate((element) => {
    const htmlElement = element as HTMLElement;
    const cells = element.querySelectorAll('[role="cell"],td,[data-field],[data-column-id]');
    return {
      renderedText: typeof htmlElement.innerText === "string" ? htmlElement.innerText : "",
      cellTexts: [...cells].map((cell) => {
        const item = cell as HTMLElement;
        return typeof item.innerText === "string" ? item.innerText : "";
      }),
      html: element.outerHTML,
      rowText: typeof htmlElement.innerText === "string" ? htmlElement.innerText : "",
      connected: element.isConnected
    };
  });
}
