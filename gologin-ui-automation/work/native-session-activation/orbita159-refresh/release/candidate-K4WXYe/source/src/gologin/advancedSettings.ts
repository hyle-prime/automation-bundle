import type { Locator, Page } from "playwright";
import type { AdvancedConfig, ProfileConfig } from "../config/schema.js";
import type { Logger } from "../utils/logger.js";
import { visibleFirst } from "./formControls.js";
import { applyExactProfileNameFilter, placeholders, revealProfileRow } from "./selectors.js";
import { goToProfileList } from "./navigator.js";
import { type VerificationStatus } from "./verifier.js";
import { waitForEnabled } from "../utils/wait.js";
import { capturePage } from "../utils/screenshots.js";

// Legacy shared template also used by GPM. GoLogin Operator has its own policy.
export const CREATION_ADVANCED_DEFAULTS: AdvancedConfig = {
  canvas: "noise", clientRects: "noise", webglImage: "noise", webrtc: "off"
};

export { RequiredProfileCreationFieldError } from "./profilePolicyControls.js";
import {
  RequiredProfileCreationFieldError, applyAdvancedPolicyControls,
  verifyAdvancedPolicyControls, verifyLocationPolicyControls,
  enforceRequiredControl, uniqueVisibleControl, setInputControl,
  readInputControl, readSelectNearLabel, setSelectNearLabel, openPolicyTab, verifySettingsIdentity
} from "./profilePolicyControls.js";

async function revealAdvancedStartUrlControl(page: Page, creating: boolean): Promise<void> {
  if (creating && /#\/newProfile(?:[/?]|$)/.test(page.url())) {
    // The create flow has just opened Advanced. Prove the same tab is still
    // uniquely visible and selected in a single read; never infer a field value.
    const active = await page.getByRole("tab", { name: "Advanced", exact: true })
      .filter({ visible: true })
      .evaluateAll(tabs => tabs.length === 1 && tabs[0]?.getAttribute("aria-selected") === "true")
      .catch(() => false);
    // The following setSelectNearLabel call validates the actual Start URL
    // control. No separate lookup of the same label is needed on this path.
    if (active) return;
  }
  if (!(await openPolicyTab(page, "Advanced"))) return;
  await uniqueVisibleControl(page.getByText("Start URL", { exact: true }));
}

async function fillField(
  page: Page,
  logger: Logger,
  profile: string,
  field: string,
  locator: ReturnType<Page["locator"]>,
  value: string,
  requiredBeforeSubmit = false
): Promise<void> {
  const target = await uniqueVisibleControl(locator);
  const entered = await setInputControl(target, value);
  if (entered === "unknown") {
    await logger.write({
      action: `advanced:${field}`,
      profile,
      status: requiredBeforeSubmit ? "failed" : "warning",
      message: "Field not present"
    });
    if (requiredBeforeSubmit) {
      throw new RequiredProfileCreationFieldError(
        `Required ${field} field is unavailable before profile creation.`,
        "PROFILE_CREATION_REQUIRED_FIELD_UNAVAILABLE"
      );
    }
    return;
  }
  const status = entered;
  await logger.write({
    action: `advanced:${field}`,
    profile,
    status: status === "failed" ? "failed" : requiredBeforeSubmit ? "success" : "unknown",
    message: status === "success"
      ? requiredBeforeSubmit
        ? "Value matches before submit; persistence verification pending"
        : "Value entered; persistence verification pending"
      : "Value could not be entered"
  });
  if (requiredBeforeSubmit && status !== "success") {
    throw new RequiredProfileCreationFieldError(
      `Required ${field} value did not match before profile creation.`,
      "PROFILE_CREATION_REQUIRED_FIELD_MISMATCH"
    );
  }
}

export async function applyAdvancedFields(
  page: Page,
  profileName: string,
  advanced: AdvancedConfig,
  logger: Logger,
  requiredBeforeSubmit = false
): Promise<void> {
  if (advanced.webrtc === "real") {
    throw new RequiredProfileCreationFieldError(
      "WebRTC real mode is unsupported by the current GoLogin form.",
      "PROFILE_CREATION_REQUIRED_FIELD_UNAVAILABLE"
    );
  }
  const userAgent = page.getByPlaceholder(placeholders.userAgentExisting).or(page.getByPlaceholder(placeholders.userAgentCreate));
  if (advanced.userAgent) await fillField(page, logger, profileName, "userAgent", userAgent, advanced.userAgent, requiredBeforeSubmit);
  if (advanced.platform) await fillField(page, logger, profileName, "platform", page.getByPlaceholder(placeholders.platform), advanced.platform, requiredBeforeSubmit);
  if (advanced.startUrl) {
    await revealAdvancedStartUrlControl(page, requiredBeforeSubmit);
    const mode = await setSelectNearLabel(page, "Start URL", "Specified pages");
    if (requiredBeforeSubmit) enforceRequiredControl("startUrlMode", mode);
    await fillField(
      page,
      logger,
      profileName,
      "startUrl",
      page.getByPlaceholder(placeholders.startUrl),
      advanced.startUrl,
      true
    );
  }
  if (advanced.launchArgs) {
    await fillField(page, logger, profileName, "launchArgs", page.getByPlaceholder(placeholders.launchArgs), advanced.launchArgs.join("\n"), requiredBeforeSubmit);
  }
  if (advanced.dns !== undefined) {
    await fillField(page, logger, profileName, "dns", page.getByPlaceholder(placeholders.customDns), advanced.dns, requiredBeforeSubmit);
  }

  await applyAdvancedPolicyControls(page, profileName, advanced, logger, requiredBeforeSubmit);

}

export async function openAdvancedTab(page: Page): Promise<boolean> {
  const tab = page.getByRole("tab", { name: "Advanced", exact: true })
    .or(page.getByText("Advanced", { exact: true }))
    .first();
  if (!(await tab.isVisible().catch(() => false))) return false;
  await tab.click();
  return page.getByText("Canvas", { exact: true }).first()
    .waitFor({ state: "visible", timeout: 5000 })
    .then(() => true)
    .catch(() => false);
}

async function ensureBrowserEvaluateHelpers(page: Page): Promise<void> {
  await page.evaluate("globalThis.__name = globalThis.__name || ((target) => target)").catch(() => undefined);
}

async function visibleInViewport(locator: Locator): Promise<boolean> {
  if (!(await locator.isVisible().catch(() => false))) return false;
  return locator.evaluate(function (element) {
    const rect = (element as HTMLElement).getBoundingClientRect();
    return rect.width > 0
      && rect.height > 0
      && rect.bottom > 0
      && rect.right > 0
      && rect.top < window.innerHeight
      && rect.left < window.innerWidth;
  }).catch(() => false);
}

async function pinnedVisibleProfileRow(page: Page, profileName: string): Promise<Locator | null> {
  await page.evaluate(function (name) {
    const pinned = document.querySelectorAll("[data-gologin-open-settings-row]");
    for (let index = 0; index < pinned.length; index += 1) {
      pinned[index]?.removeAttribute("data-gologin-open-settings-row");
    }
    function normalize(value: string | null): string {
      return (value ?? "").replace(/\s+/g, " ").trim();
    }
    function visible(element: Element): boolean {
      const item = element as HTMLElement;
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      return Boolean(rect.width && rect.height)
        && style.visibility !== "hidden"
        && style.display !== "none"
        && rect.right > 0
        && rect.left < window.innerWidth;
    }
    const rows = document.querySelectorAll("div.gologin-table-row");
    let row: Element | null = null;
    for (let index = 0; index < rows.length; index += 1) {
      const element = rows[index]!;
      if (!visible(element)) continue;
      const rendered = (element as HTMLElement).innerText.replace(/\r\n?/g, "\n");
      const renderedName = rendered.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
      if (renderedName === name) {
        row = element;
        break;
      }
    }
    row?.setAttribute("data-gologin-open-settings-row", "true");
  }, profileName).catch(() => undefined);
  const row = page.locator('[data-gologin-open-settings-row="true"]').first();
  if (!(await row.count().catch(() => 0))) return null;
  return await visibleInViewport(row) ? row : null;
}

async function revealPinnedProfileRow(page: Page, profileName: string, timeoutMs = 30000): Promise<Locator | null> {
  // filterProfileList has already narrowed the table to the exact name. Avoid
  // traversing unrelated virtual rows when the filtered row is visible.
  await revealProfileRow(page, profileName, {
    timeoutMs: Math.min(timeoutMs, 10000),
    preferExactSearch: true,
    preferCurrentViewport: true
  }).catch(() => null);
  return pinnedVisibleProfileRow(page, profileName);
}

async function profileSettingsDomSignal(page: Page, profileName: string): Promise<boolean> {
  const profileLiteral = JSON.stringify(profileName);
  return page.evaluate<boolean>(`(() => {
    const text = (document.body?.innerText || document.body?.textContent || "").replace(/\\s+/g, " ");
    const titleSignal = document.title.includes("Edit Browser Profile");
    const bodySignal = text.includes("Edit Browser Profile")
      || text.includes("Browser Profile Name")
      || text.includes("Profile Summary")
      || text.includes("Proxy")
      || text.includes(${profileLiteral});
    return /^#\\/update\\/[a-zA-Z0-9_-]+/.test(window.location.hash) && (titleSignal || bodySignal);
  })()`).catch(() => false);
}

export async function isProfileSettingsOpen(page: Page, profileName: string): Promise<boolean> {
  if (await profileSettingsDomSignal(page, profileName)) return true;
  const hasUpdateRoute = /#\/update\/[a-zA-Z0-9_-]+/.test(page.url());
  const titleSignal = (await page.title().catch(() => "")).includes("Edit Browser Profile");
  const saveVisible = await visibleInViewport(page.getByRole("button", { name: "Save", exact: true }).last());
  const overviewTabVisible = await visibleInViewport(page.getByRole("tab", { name: "Overview", exact: true }).first());
  const proxyHostVisible = await visibleInViewport(page.getByPlaceholder(placeholders.proxyHost).first());
  const profileValueVisible = await page.evaluate<boolean>(`(() => {
    const name = ${JSON.stringify(profileName)};
    const inputs = Array.from(document.querySelectorAll("input"));
    return inputs.some((input) => {
      const element = input;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return element.value === name
        && Boolean(rect.width && rect.height)
        && style.visibility !== "hidden"
        && style.display !== "none"
        && rect.bottom > 0
        && rect.right > 0
        && rect.top < window.innerHeight
        && rect.left < window.innerWidth;
    });
  })()`).catch(() => false);
  const bodyText = await page.locator("body").innerText({ timeout: 1000 }).catch(() => "");
  const bodySignal = bodyText.includes("Edit Browser Profile")
    || bodyText.includes("Browser Profile Name")
    || bodyText.includes("Profile Summary")
    || bodyText.includes("Proxy");
  return (hasUpdateRoute && (saveVisible || overviewTabVisible || proxyHostVisible || profileValueVisible))
    || (hasUpdateRoute && titleSignal)
    || (hasUpdateRoute && bodySignal)
    || (saveVisible && (overviewTabVisible || proxyHostVisible || profileValueVisible));
}

async function waitForProfileSettings(page: Page, profileName: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isProfileSettingsOpen(page, profileName)
      && await verifySettingsIdentity(page, profileName) === "success") return true;
    await page.waitForTimeout(150);
  }
  return false;
}

async function tryRouteFromProfileListDom(page: Page, profileName: string, readOnly = false, timeoutMs = 30000): Promise<boolean> {
  const found = await page.evaluate(function (name) {
      function normalize(value: string | null): string {
        return (value ?? "").replace(/\s+/g, " ").trim();
      }
      const rows = document.querySelectorAll("div.gologin-table-row");
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]!;
        const rendered = (row as HTMLElement).innerText.replace(/\r\n?/g, "\n");
        const renderedName = rendered.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
        if (renderedName !== name) continue;
        const text = normalize(rendered);
        const match = row.outerHTML.match(/[a-f0-9]{24}/i);
        return match ? { id: match[0], text } : null;
      }
      return null;
  }, profileName).catch(() => null);
  if (!found) return false;
  if (!readOnly && /\bStop\b|running|starting/i.test(found.text)) {
    throw new Error(`Profile ${profileName} is running; stop it before editing`);
  }
  const route = `#/update/${found.id}`;
  const navigated = await page.evaluate(`setTimeout(() => { window.location.hash = ${JSON.stringify(route)}; }, 0); true`)
    .then(() => true)
    .catch(() => false);
  if (!navigated) return false;
  return waitForProfileSettings(page, profileName, Math.min(timeoutMs, 10000));
}

async function clickVisibleMenuItem(page: Page, row: Locator): Promise<boolean> {
  const items = page.getByText(/^(Settings|Edit|Profile settings)$/i);
  for (let index = 0; index < await items.count().catch(() => 0); index += 1) {
    const item = items.nth(index);
    if (!(await visibleInViewport(item))) continue;
    const rowAncestor = item.locator(
      'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " gologin-table-row ")][1]'
    );
    if (await rowAncestor.count().catch(() => 0)) continue;
    await item.click({ timeout: 5000 }).catch(async () => {
      await item.dispatchEvent("click").catch(() => undefined);
    });
    return true;
  }

  const rowBox = await row.boundingBox().catch(() => null);
  const menuItemPoint = await page.evaluate(function (rowRect) {
    const elements = document.querySelectorAll("div,span,button,[role=menuitem]");
    for (let index = 0; index < elements.length; index += 1) {
      const item = elements[index] as HTMLElement;
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      const text = (item.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!/^(Settings|Edit|Profile settings)$/i.test(text)) continue;
      if (style.visibility === "hidden" || style.display === "none") continue;
      if (!rect.width || !rect.height || rect.left < 0 || rect.top < 0) continue;
      if (rect.left >= window.innerWidth || rect.top >= window.innerHeight) continue;
      if (rowRect && rect.top >= rowRect.y && rect.top <= rowRect.y + rowRect.height) continue;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  }, rowBox);
  if (!menuItemPoint) return false;
  await page.mouse.click(menuItemPoint.x, menuItemPoint.y);
  return true;
}

async function clickRowActionMenu(page: Page, row: Locator): Promise<boolean> {
  const explicit = row.locator(
    'button[aria-label*="menu" i],button[aria-label*="more" i],button[aria-label*="option" i],button[title*="menu" i],button[title*="more" i],button[title*="option" i],[role=button][aria-label*="menu" i],[role=button][aria-label*="more" i],[role=button][title*="menu" i],[role=button][title*="more" i]'
  );
  for (let index = 0; index < await explicit.count().catch(() => 0); index += 1) {
    const candidate = explicit.nth(index);
    if (!(await visibleInViewport(candidate))) continue;
    await candidate.click({ timeout: 5000 });
    return true;
  }

  const point = await row.evaluate(function (rowElement) {
    function visible(element: Element): boolean {
      const item = element as HTMLElement;
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      return Boolean(rect.width && rect.height)
        && style.visibility !== "hidden"
        && style.display !== "none"
        && rect.left >= 0
        && rect.top >= 0
        && rect.left < window.innerWidth
        && rect.top < window.innerHeight;
    }
    let run: Element | null = null;
    const buttons = rowElement.querySelectorAll("button");
    for (let index = 0; index < buttons.length; index += 1) {
      const button = buttons[index]!;
      if (/^(Run|Stop)$/i.test((button.textContent ?? "").trim())) {
        run = button;
        break;
      }
    }
    const runRect = run?.getBoundingClientRect();
    if (!runRect) return null;
    let target: { x: number; y: number; area: number } | null = null;
    const elements = rowElement.querySelectorAll("div,button,svg,[role=button]");
    for (let index = 0; index < elements.length; index += 1) {
      const element = elements[index]!;
      const item = element as HTMLElement;
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      const text = (item.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!visible(element)) continue;
      if (/^(Run|Stop)$/i.test(text)) continue;
      if (style.cursor !== "pointer") continue;
      if (rect.left < runRect.right + 4 || rect.left > runRect.right + 100) continue;
      if (!(rect.top < runRect.bottom + 12 && rect.bottom > runRect.top - 12)) continue;
      const area = rect.width * rect.height;
      if (!target || area < target.area) target = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, area };
    }
    return target ? { x: target.x, y: target.y } : null;
  }).catch(() => null);
  if (!point) return false;
  await page.mouse.click(point.x, point.y);
  return true;
}

async function tryRowSettingsText(page: Page, row: Locator, profileName: string): Promise<boolean> {
  if (!(await visibleInViewport(row))) return false;
  await row.hover({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  const settingsTrigger = row.getByText("Settings", { exact: true }).first();
  if (!(await visibleInViewport(settingsTrigger))) return false;
  await settingsTrigger.click({ timeout: 5000 }).catch(async () => {
    await settingsTrigger.dispatchEvent("click").catch(() => undefined);
  });
  return waitForProfileSettings(page, profileName);
}

async function tryRowActionMenu(page: Page, row: Locator, profileName: string): Promise<boolean> {
  if (!(await visibleInViewport(row))) return false;
  await row.hover({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  if (!(await clickRowActionMenu(page, row))) return false;
  await page.waitForTimeout(500);
  if (!(await clickVisibleMenuItem(page, row))) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return false;
  }
  return waitForProfileSettings(page, profileName);
}

async function tryRouteFromRowDom(page: Page, row: Locator, profileName: string): Promise<boolean> {
  const profileId = await row.evaluate((element, name) => {
    const rendered = (element as HTMLElement).innerText.replace(/\r\n?/g, "\n");
    const renderedName = rendered.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
    if (renderedName !== name) return null;
    const match = element.outerHTML.match(/[a-f0-9]{24}/i);
    return match ? match[0] : null;
  }, profileName).catch(() => null);
  if (!profileId) return false;
  const route = `#/update/${profileId}`;
  const navigated = await page.evaluate(`setTimeout(() => { window.location.hash = ${JSON.stringify(route)}; }, 0); true`)
    .then(() => true)
    .catch(() => false);
  if (!navigated) return false;
  return waitForProfileSettings(page, profileName, 10000);
}

export interface OpenProfileSettingsOptions {
  /** View saved settings without editing or saving, including running profiles. */
  readOnly?: boolean;
}

/** GoLogin keeps closed Overview drawers rendered beyond the viewport. */
export async function closeProfileOverviewIfOpen(page: Page, timeoutMs = 3000): Promise<boolean> {
  const overview = page.getByText("Profile Overview", { exact: true });
  try {
    const count = await overview.count();
    if (!count) return true;
    if (count !== 1) return false;
    const open = await overview.evaluate(element => {
      if (!element.isConnected) throw new Error("Overview changed during inspection");
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0
        && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight;
    });
    if (!open) return true;
    const drawer = page.locator("[width]").filter({ has: overview }).last();
    const close = drawer.locator("svg").first().locator("../..");
    await close.click({ timeout: timeoutMs });
    const heading = await overview.elementHandle();
    if (!heading) return true;
    try {
      await page.waitForFunction(element => {
        if (!element?.isConnected) return true;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return style.display === "none" || style.visibility === "hidden" || !rect.width || !rect.height
          || rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight;
      }, heading, { timeout: timeoutMs });
    } finally { await heading.dispose(); }
    return true;
  } catch { return false; }
}

export async function openExistingProfileSettings(
  page: Page,
  profile: ProfileConfig,
  options: OpenProfileSettingsOptions = {}
): Promise<boolean> {
  await ensureBrowserEvaluateHelpers(page);
  await goToProfileList(page);
  const overview = page.getByText("Profile Overview", { exact: true });
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (!(await closeProfileOverviewIfOpen(page))) return false;

    await applyExactProfileNameFilter(page, profile.name);
    if (await tryRouteFromProfileListDom(page, profile.name, options.readOnly === true)) return true;
    const row = await revealPinnedProfileRow(page, profile.name);
    if (!row) return false;
    const text = await row.innerText();
    if (!options.readOnly && /\bStop\b|running|starting/i.test(text)) {
      throw new Error(`Profile ${profile.name} is running; stop it before editing`);
    }
    if (await tryRouteFromRowDom(page, row, profile.name)) return true;
    if (await tryRowSettingsText(page, row, profile.name)) return true;
    if (await tryRowActionMenu(page, row, profile.name)) return true;

    await row.hover({ timeout: 5000 }).catch(() => undefined);
    const settingsTrigger = row.getByText("Settings", { exact: true });
    if (await settingsTrigger.count()) {
      if (await settingsTrigger.isVisible().catch(() => false)) await settingsTrigger.click();
      else await settingsTrigger.dispatchEvent("click");
    } else {
      const nameCell = row.getByText(profile.name, { exact: true }).first();
      if (await nameCell.isVisible().catch(() => false)) {
        await nameCell.click({ timeout: 5000 }).catch(() => row.click({ timeout: 5000 }));
      } else {
        await row.click({ timeout: 5000 }).catch(() => undefined);
      }
    }

    const drawerOpened = await overview.waitFor({ state: "visible", timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    if (!drawerOpened) continue;

    const drawer = page.locator('div[width="560px"]').last();
    const menuTrigger = drawer.locator("svg").nth(1).locator(
      'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " ella6391 ")][1]'
    );
    if (!(await menuTrigger.count()) || !(await visibleInViewport(menuTrigger))) continue;
    await menuTrigger.click({ force: true, timeout: 5000 }).catch(async () => {
      await menuTrigger.evaluate(function (element) {
        (element as HTMLElement).click();
      }).catch(() => undefined);
    });

    let settings: Awaited<ReturnType<typeof visibleFirst>> = null;
    for (let wait = 0; wait < 20 && !settings; wait += 1) {
      const candidates = page.getByText("Settings", { exact: true });
      for (let index = 0; index < await candidates.count(); index += 1) {
        const candidate = candidates.nth(index);
        if (!(await candidate.isVisible().catch(() => false))) continue;
        const rowAncestor = candidate.locator(
          'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " gologin-table-row ")][1]'
        );
        if (!(await rowAncestor.count())) {
          settings = candidate;
          break;
        }
      }
      if (!settings) await page.waitForTimeout(100);
    }
    if (!settings) continue;
    await settings.click();
    const opened = await waitForProfileSettings(page, profile.name, 10000);
    if (!opened) continue;
    await page.getByRole("tab", { name: "Overview", exact: true }).waitFor({ state: "visible" });
    return true;
  }
  await capturePage(page, `open-settings-${profile.name}-failed`).catch(() => undefined);
  return false;
}

export async function saveExistingProfileSettings(
  page: Page,
  timeoutMs = 15000,
  guard?: { verify: () => Promise<void>; assertTarget: () => void }
): Promise<void> {
  let save = page.getByRole("button", { name: "Save", exact: true }).last();
  if (!(await save.isVisible({ timeout: 1000 }).catch(() => false))) {
    const saveText = await visibleFirst(page.getByText("Save", { exact: true }));
    const saveButton = saveText?.locator("xpath=ancestor::button[1]").first();
    if (saveButton && await saveButton.isVisible().catch(() => false)) {
      save = saveButton;
    }
  }
  await waitForEnabled(save, timeoutMs);
  if (guard) {
    await guard.verify();
    guard.assertTarget();
  }
  await save.click();
  await page.waitForURL(/#\/profileList/, { timeout: Math.max(30000, timeoutMs) });
}

async function openProfileStartUrlField(page: Page, profileName: string): Promise<Locator> {
  const profile: ProfileConfig = { name: profileName, tags: [], advanced: {} };
  if (!(await openExistingProfileSettings(page, profile))) {
    throw new Error(`Profile settings for ${profileName} could not be opened to access the Start URL.`);
  }
  if (!(await openAdvancedTab(page))) {
    throw new Error(`Advanced settings for ${profileName} could not be opened.`);
  }
  const field = page.getByPlaceholder(placeholders.startUrl).first();
  if (!(await field.isVisible().catch(() => false))) {
    throw new Error(`Start URL field for ${profileName} is unavailable.`);
  }
  return field;
}

export async function readProfileStartUrl(
  page: Page,
  profileName: string
): Promise<string> {
  const field = await openProfileStartUrlField(page, profileName);
  const value = await field.inputValue();
  await goToProfileList(page);
  return value;
}

export async function writeProfileStartUrlAndReadBack(
  page: Page,
  profileName: string,
  nextUrl: string,
  timeoutMs = 15000
): Promise<string> {
  const field = await openProfileStartUrlField(page, profileName);
  await field.fill(nextUrl);
  if (await field.inputValue() !== nextUrl) {
    throw new Error(`Start URL for ${profileName} could not be set exactly before save.`);
  }
  await saveExistingProfileSettings(page, timeoutMs);
  const persistedField = await openProfileStartUrlField(page, profileName);
  const persisted = await persistedField.inputValue();
  await goToProfileList(page);
  return persisted;
}

export async function replaceProfileStartUrl(
  page: Page,
  profileName: string,
  nextUrl: string,
  timeoutMs = 15000
): Promise<string> {
  const previous = await readProfileStartUrl(page, profileName);
  try {
    const persisted = await writeProfileStartUrlAndReadBack(page, profileName, nextUrl, timeoutMs);
    if (persisted !== nextUrl) {
      throw new Error(`Start URL persistence verification failed for ${profileName}.`);
    }
    return previous;
  } catch (error) {
    let restoreError: unknown;
    try {
      const restored = await writeProfileStartUrlAndReadBack(page, profileName, previous, timeoutMs);
      if (restored !== previous) throw new Error(`Start URL rollback verification failed for ${profileName}.`);
    } catch (failure) {
      restoreError = failure;
    }
    if (restoreError) {
      throw new AggregateError([error, restoreError], `Start URL update and rollback both failed for ${profileName}.`);
    }
    throw error;
  }
}

export function mergedAdvanced(profile: ProfileConfig): AdvancedConfig {
  return {
    ...profile.advanced,
    timezone: profile.advanced.timezone ?? profile.timezone,
    language: profile.advanced.language ?? profile.language,
    resolution: profile.advanced.resolution ?? profile.resolution,
    startUrl: profile.advanced.startUrl ?? profile.startUrl
  };
}

export async function verifyAdvancedFieldsPersisted(
  page: Page,
  profile: ProfileConfig,
  logger: Logger
): Promise<VerificationStatus> {
  if (!(await openExistingProfileSettings(page, profile))) {
    await logger.write({ action: "advanced:verify", profile: profile.name, status: "unknown", message: "Profile could not be reopened" });
    return "unknown";
  }
  return verifyAdvancedFieldsOnOpenPage(page, profile, logger);
}

function combinedStatus(statuses: VerificationStatus[]): VerificationStatus {
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("unknown")) return "unknown";
  return "success";
}

export async function verifyAdvancedFieldsOnOpenPage(
  page: Page,
  profile: ProfileConfig,
  logger: Logger
): Promise<VerificationStatus> {
  const advanced = mergedAdvanced(profile);
  const statuses: VerificationStatus[] = await verifyLocationPolicyControls(page, advanced, logger, profile.name);
  if (!(await openPolicyTab(page, "Advanced"))) {
    await logger.write({ action: "advanced:verify", profile: profile.name, status: "unknown", message: "Advanced tab unavailable or ambiguous during readback" });
    return "unknown";
  }
  const directFields: Array<[string, string | undefined, ReturnType<Page["locator"]>]> = [
    ["userAgent", advanced.userAgent, page.getByPlaceholder(placeholders.userAgentExisting).or(page.getByPlaceholder(placeholders.userAgentCreate))],
    ["platform", advanced.platform, page.getByPlaceholder(placeholders.platform)],
    ["startUrl", advanced.startUrl, page.getByPlaceholder(placeholders.startUrl)],
    ["launchArgs", advanced.launchArgs?.join("\n"), page.getByPlaceholder(placeholders.launchArgs)],
    ["dns", advanced.dns, page.getByPlaceholder(placeholders.customDns)]
  ];
  for (const [field, expected, locator] of directFields) {
    if (expected === undefined) continue;
    const status = await readInputControl(await uniqueVisibleControl(locator), expected);
    statuses.push(status);
    await logger.write({
      action: `advanced:verify:${field}`,
      profile: profile.name,
      status,
      message: status === "success" ? "Persisted value verified after reopen" : "Persisted value could not be confirmed"
    });
  }

  if (advanced.startUrl !== undefined) statuses.push(await readSelectNearLabel(page, "Start URL", "Specified pages"));
  statuses.push(...await verifyAdvancedPolicyControls(page, advanced, logger, profile.name));
  return combinedStatus(statuses);
}
