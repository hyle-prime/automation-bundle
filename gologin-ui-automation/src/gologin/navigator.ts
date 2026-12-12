import type { Page } from "playwright";
import { addProfileButton, placeholders, uiText } from "./selectors.js";
import { waitForUiSettled } from "../utils/wait.js";
import { recordCreationUiIntent } from "./creationUiDiagnostics.js";

const BLOCKING_OVERLAY_SELECTOR = '[role="dialog"][aria-modal="true"],[aria-modal="true"],.ant-modal-wrap,.ant-drawer-mask';

export class GoLoginNavigationBlockedError extends Error {
  readonly code = "GOLOGIN_NAVIGATION_BLOCKED";

  constructor() {
    super("GoLogin navigation is blocked by an open dialog. Finish or close that dialog before refreshing running profiles.");
    this.name = "GoLoginNavigationBlockedError";
  }
}

async function hasVisibleBlockingOverlay(page: Page): Promise<boolean> {
  const overlays = page.locator(BLOCKING_OVERLAY_SELECTOR);
  const count = await overlays.count();
  for (let index = 0; index < count; index += 1) {
    if (await overlays.nth(index).isVisible().catch(() => false)) return true;
  }
  return false;
}

export async function goToProfileList(page: Page): Promise<void> {
  if (await hasVisibleBlockingOverlay(page)) throw new GoLoginNavigationBlockedError();
  if (!/#\/profileList/.test(page.url())) {
    const button = page.getByRole("button", { name: uiText.allProfiles, exact: true });
    if (await button.isVisible().catch(() => false)) {
      try {
        await button.click();
      } catch (error) {
        if (await hasVisibleBlockingOverlay(page)) throw new GoLoginNavigationBlockedError();
        throw error;
      }
    } else {
      await page.evaluate(() => {
        window.location.hash = "#/profileList";
      });
    }
    await page.waitForURL(/#\/profileList/);
  }
  await waitForUiSettled(page);
  await page.locator("div.gologin-table-row").first().waitFor({ state: "visible", timeout: 10000 }).catch(() => undefined);
}

export async function openAddProfileMenu(page: Page): Promise<void> {
  const add = addProfileButton(page);
  const wrapper = add.locator("..");
  await recordCreationUiIntent(page, "native_batch_menu");
  await wrapper.getByRole("button").nth(1).click();
  await page.getByText(uiText.addMultiple, { exact: true }).waitFor({ state: "visible" });
}

export async function goToNewProfile(page: Page, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await recordCreationUiIntent(page, "profile_prepare");
  signal?.throwIfAborted();
  await addProfileButton(page).click();
  signal?.throwIfAborted();
  await page.waitForURL(/#\/newProfile/);
  signal?.throwIfAborted();
  await page.getByPlaceholder(placeholders.profileName).first().waitFor({ state: "visible" });
  signal?.throwIfAborted();
}

export async function goToDefaultSettings(page: Page): Promise<void> {
  await goToProfileList(page);
  await openAddProfileMenu(page);
  await page.getByText(uiText.defaultSettings, { exact: true }).click();
  await page.waitForURL(/default-profile-settings/);
  await page.getByText("Default profile settings", { exact: true }).last().waitFor({ state: "visible" });
}
