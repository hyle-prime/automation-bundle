import type { Page } from "playwright";
import { capturePage } from "../utils/screenshots.js";
import { addProfileButton, profileRows, uiText } from "./selectors.js";
import { goToProfileList, openAddProfileMenu } from "./navigator.js";

export interface DiscoveryResult {
  version: string | null;
  title: string;
  url: string;
  loggedIn: boolean;
  visibleProfiles: number | null;
  hasCreateProfile: boolean;
  hasDefaultSettings: boolean;
  hasBulkActions: boolean;
  nativeMassCreation: "available" | "paid-plan-required" | "unknown";
  batchLimit: number | null;
  screenshotPath?: string;
  snapshotPath: string;
  uncertain: string[];
}

export async function discover(page: Page): Promise<DiscoveryResult> {
  await goToProfileList(page);
  const title = await page.title();
  const version = title.match(/Gologin\s+([\d.]+)/i)?.[1] ?? null;
  const hasCreateProfile = await addProfileButton(page).isVisible().catch(() => false);
  const visibleProfiles = await profileRows(page).count().catch(() => null);
  const loggedIn = /#\/profileList/.test(page.url()) && hasCreateProfile;

  let hasDefaultSettings = false;
  let nativeMassCreation: DiscoveryResult["nativeMassCreation"] = "unknown";
  let batchLimit: number | null = null;
  if (hasCreateProfile) {
    await openAddProfileMenu(page);
    hasDefaultSettings = await page.getByText(uiText.defaultSettings, { exact: true }).isVisible().catch(() => false);
    const batchInput = page.locator('input[type="number"][min="1"]').first();
    if (await batchInput.isVisible().catch(() => false)) {
      const max = await batchInput.getAttribute("max");
      batchLimit = max ? Number(max) : null;
    }
    const body = await page.locator("body").innerText();
    if (/\bTrial\b|\bFree\b/i.test(body)) {
      nativeMassCreation = "paid-plan-required";
    } else {
      nativeMassCreation = batchLimit ? "unknown" : "unknown";
    }
    await page.keyboard.press("Escape");
  }

  const checkboxCount = await profileRows(page).locator('input[type="checkbox"]').count().catch(() => 0);
  const hasBulkActions = checkboxCount > 0;
  const capture = await capturePage(page, "discovery-main");
  return {
    version,
    title,
    url: page.url(),
    loggedIn,
    visibleProfiles,
    hasCreateProfile,
    hasDefaultSettings,
    hasBulkActions,
    nativeMassCreation,
    batchLimit,
    ...capture,
    uncertain: [
      "The profile table has no stable accessibility row role; a GoLogin 4.3.3 DOM fallback is required.",
      "Default profile settings auto-save in 4.3.3 and do not expose one global Save button.",
      "Native mass creation is not clicked during discovery because the action may create profiles immediately."
    ]
  };
}
