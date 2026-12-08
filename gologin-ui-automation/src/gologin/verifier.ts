import type { Locator, Page } from "playwright";
import { identityFromProfileRowSnapshot, snapshotProfileRow } from "./profileIdentity.js";
import {
  revealProfileRow,
  type ProfileRowPollDiagnostics,
  type ProfileSearchMemo,
  type ProfileSearchResolutionDiagnostics
} from "./selectors.js";
import { goToProfileList } from "./navigator.js";

export type VerificationStatus = "success" | "unknown" | "failed";

export async function verifyValue(locator: Locator, expected: string): Promise<VerificationStatus> {
  try {
    const actual = await locator.inputValue();
    return actual === expected ? "success" : "failed";
  } catch {
    return "unknown";
  }
}

export async function verifyProfileExists(
  page: Page,
  name: string,
  timeoutMs = 30000
): Promise<VerificationStatus> {
  if (!/#\/profileList/.test(page.url())) await goToProfileList(page);
  try {
    const row = await revealProfileRow(page, name, timeoutMs);
    return row ? "success" : "unknown";
  } catch {
    return "unknown";
  }
}

export interface ExactProfileVerification {
  status: "success" | "unknown";
  profileId?: string;
  errorCode?: "PROFILE_CREATION_CONFIRMATION_TIMEOUT";
}

export async function verifyExactProfileExists(
  page: Page,
  name: string,
  options: {
    timeoutMs?: number;
    expectedId?: string;
    preferExactSearch?: boolean;
    preferCurrentViewport?: boolean;
    searchMemo?: ProfileSearchMemo;
    searchDetectionTimeoutMs?: number;
    onSearchResolution?: (diagnostics: ProfileSearchResolutionDiagnostics) => void | Promise<void>;
    signal?: AbortSignal;
    onPoll?: (diagnostics: ProfileRowPollDiagnostics) => void | Promise<void>;
  } = {}
): Promise<ExactProfileVerification> {
  // revealProfileRow owns the exact-row polling deadline. When creation has
  // already returned to #/profileList, repeating the global UI-settle wait
  // adds several seconds per profile and does not improve identity evidence.
  if (!/#\/profileList/.test(page.url())) await goToProfileList(page);
  const row = await revealProfileRow(page, name, {
    timeoutMs: options.timeoutMs ?? 30000,
    expectedId: options.expectedId,
    preferExactSearch: options.preferExactSearch,
    preferCurrentViewport: options.preferCurrentViewport,
    searchMemo: options.searchMemo,
    searchDetectionTimeoutMs: options.searchDetectionTimeoutMs,
    onSearchResolution: options.onSearchResolution,
    signal: options.signal,
    onPoll: options.onPoll
  });
  if (!row) return { status: "unknown", errorCode: "PROFILE_CREATION_CONFIRMATION_TIMEOUT" };
  const initial = await snapshotProfileRow(row);
  const confirmed = identityFromProfileRowSnapshot(initial, name, options.expectedId);
  if (!initial.connected) return { status: "unknown", errorCode: "PROFILE_CREATION_CONFIRMATION_TIMEOUT" };
  return { status: "success", profileId: confirmed.profileId };
}
