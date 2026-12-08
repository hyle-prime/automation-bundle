import type { Locator, Page } from "playwright";
import { goToProfileList } from "../src/gologin/navigator.js";
import { readRenderedLines, snapshotProfileRow } from "../src/gologin/profileIdentity.js";
import { sessionManager } from "../src/core/session.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/core/types.js";
import { capturePage, setScreenshotRoot } from "../src/utils/screenshots.js";

interface ClickableMeta {
  tag: string;
  text: string;
  ariaLabel: string | null;
  title: string | null;
  role: string | null;
  box: { x: number; y: number; width: number; height: number } | null;
}

interface DiagnosticResult {
  profile: string;
  openedSettings: boolean;
  strategy: string | null;
  beforeScreenshot?: string;
  afterScreenshot?: string;
  rowText?: string;
  visibleButtons: ClickableMeta[];
  error?: string;
  pinDebug?: unknown;
  routeDebug?: unknown;
}

const profileName = process.argv[2]?.trim();
if (!profileName) {
  console.error("Usage: npx tsx scripts/debug-open-settings.ts <profile-name>");
  process.exit(1);
}

let lastRouteDebug: unknown = null;

function compactText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, 220);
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

async function ensureBrowserEvaluateHelpers(page: Page): Promise<void> {
  await page.evaluate("globalThis.__name = globalThis.__name || ((target) => target)").catch(() => undefined);
}

async function filterProfileList(page: Page, profile: string): Promise<void> {
  const search = page.getByPlaceholder("Search...").first();
  if (!(await search.isVisible().catch(() => false))) {
    const point = await page.evaluate(function () {
      let target: { x: number; y: number; area: number } | null = null;
      const elements = document.querySelectorAll("div,svg");
      for (let index = 0; index < elements.length; index += 1) {
        const item = elements[index] as HTMLElement;
        const rect = item.getBoundingClientRect();
        const style = getComputedStyle(item);
        if (!rect.width || !rect.height || style.visibility === "hidden" || style.display === "none") continue;
        if (style.cursor !== "pointer") continue;
        if (rect.left < 250 || rect.left > 330 || rect.top < 80 || rect.top > 140) continue;
        const area = rect.width * rect.height;
        if (!target || area > target.area) target = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, area };
      }
      return target ? { x: target.x, y: target.y } : null;
    }).catch(() => null);
    if (!point) return;
    await page.mouse.click(point.x, point.y);
    await search.waitFor({ state: "visible", timeout: 3000 }).catch(() => undefined);
  }
  if (!(await search.isVisible().catch(() => false))) return;
  const current = await search.inputValue().catch(() => "");
  if (current === profile) return;
  await search.fill(profile);
  await page.waitForTimeout(500);
}

async function pinnedVisibleProfileRow(page: Page, profile: string): Promise<Locator | null> {
  const rows = page.locator("div.gologin-table-row");
  const count = await rows.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    if (!(await visibleInViewport(row))) continue;
    const initial = await snapshotProfileRow(row).catch(() => null);
    if (!initial || readRenderedLines(initial)[0] !== profile) continue;
    const fresh = await snapshotProfileRow(row).catch(() => null);
    if (!fresh?.connected || readRenderedLines(fresh)[0] !== profile) continue;
    if (await visibleInViewport(row)) return row;
  }
  return null;
}

async function revealPinnedProfileRow(page: Page, profile: string, timeoutMs = 30000): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const row = await pinnedVisibleProfileRow(page, profile);
    if (row) return row;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await page.waitForTimeout(Math.min(250, remaining));
  }
  return null;
}

async function profileRowPinDebug(page: Page, profile: string): Promise<unknown> {
  return page.evaluate(function (name) {
    function renderedName(element: HTMLElement): string {
      return (element.innerText ?? "")
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)[0] ?? "";
    }
    const rows = document.querySelectorAll("div.gologin-table-row");
    const results = [];
    for (let index = 0; index < rows.length && index < 40; index += 1) {
      const element = rows[index]!;
      const item = element as HTMLElement;
      const rect = item.getBoundingClientRect();
      const style = getComputedStyle(item);
      const text = (item.innerText ?? "").replace(/\s+/g, " ").trim();
      results.push({
        text: text.slice(0, 120),
        matches: renderedName(item) === name,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        display: style.display,
        visibility: style.visibility,
        attr: item.getAttribute("data-gologin-open-settings-row")
      });
    }
    return results;
  }, profile).catch((error) => String(error));
}

async function clickableMetadata(row: Locator): Promise<ClickableMeta[]> {
  return row.evaluate(function (element) {
    const candidates = [
      ...element.querySelectorAll("button,a,[role=button],svg")
    ].filter((item) => {
      const target = item as HTMLElement;
      const rect = target.getBoundingClientRect();
      return Boolean(rect.width && rect.height && target.offsetParent !== null);
    }).slice(0, 80);
    return candidates.map((item) => {
      const rect = item.getBoundingClientRect();
      return {
        tag: item.tagName,
        text: (item.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
        ariaLabel: item.getAttribute("aria-label"),
        title: item.getAttribute("title"),
        role: item.getAttribute("role"),
        box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      };
    });
  });
}

async function clickIfVisible(locator: Locator): Promise<boolean> {
  const count = await locator.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
    const item = locator.nth(index);
    if (!(await visibleInViewport(item))) continue;
    await item.click({ timeout: 5000 }).catch(async () => {
      await item.dispatchEvent("click").catch(() => undefined);
    });
    return true;
  }
  return false;
}

async function tryMenuItem(page: Page): Promise<boolean> {
  const items = page.getByText(/^(Settings|Edit|Profile settings)$/i);
  const count = await items.count().catch(() => 0);
  for (let index = 0; index < count; index += 1) {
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
  return false;
}

async function closeOverviewIfOpen(page: Page): Promise<void> {
  const overview = page.getByText("Profile Overview", { exact: true });
  if (!(await overview.isVisible().catch(() => false))) return;
  await page.keyboard.press("Escape").catch(() => undefined);
  await overview.waitFor({ state: "hidden", timeout: 1500 }).catch(() => undefined);
}

async function settingsDomSignal(page: Page, profile: string): Promise<{
  ok: boolean;
  hash: string;
  titleSignal: boolean;
  bodySignal: boolean;
}> {
  const profileLiteral = JSON.stringify(profile);
  return page.evaluate<{
    ok: boolean;
    hash: string;
    titleSignal: boolean;
    bodySignal: boolean;
  }>(`(() => {
    const text = (document.body?.innerText || document.body?.textContent || "").replace(/\\s+/g, " ");
    const hash = window.location.hash;
    const titleSignal = document.title.includes("Edit Browser Profile");
    const bodySignal = text.includes("Edit Browser Profile")
      || text.includes("Browser Profile Name")
      || text.includes("Profile Summary")
      || text.includes("Proxy")
      || text.includes(${profileLiteral});
    return {
      ok: /^#\\/update\\/[a-zA-Z0-9_-]+/.test(hash) && (titleSignal || bodySignal),
      hash,
      titleSignal,
      bodySignal
    };
  })()`).catch(() => ({ ok: false, hash: "", titleSignal: false, bodySignal: false }));
}

async function isSettingsOpen(page: Page, profile: string): Promise<boolean> {
  const domSignal = await settingsDomSignal(page, profile);
  if (domSignal.ok) return true;
  const hasUpdateRoute = /#\/update\/[a-zA-Z0-9_-]+/.test(page.url());
  const titleSignal = (await page.title().catch(() => "")).includes("Edit Browser Profile");
  const saveVisible = await visibleInViewport(page.getByRole("button", { name: "Save", exact: true }).last());
  const overviewTabVisible = await visibleInViewport(page.getByRole("tab", { name: "Overview", exact: true }).first());
  const ipVisible = await visibleInViewport(page.getByPlaceholder("IP Address").first());
  const nameVisible = await page.evaluate<boolean>(`(() => {
    const name = ${JSON.stringify(profile)};
    const inputs = Array.from(document.querySelectorAll("input"));
    return inputs.some((input) => {
      const rect = input.getBoundingClientRect();
      const style = getComputedStyle(input);
      return input.value === name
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
    || bodyText.includes("Proxy")
    || bodyText.includes(profile);
  return (hasUpdateRoute && (saveVisible || overviewTabVisible || ipVisible || nameVisible))
    || (hasUpdateRoute && titleSignal)
    || (hasUpdateRoute && bodySignal)
    || (saveVisible && (overviewTabVisible || ipVisible || nameVisible));
}

async function clickRowActionMenu(page: Page, row: Locator): Promise<boolean> {
  const explicitMenu = row.locator(
    'button[aria-label*="menu" i],button[aria-label*="more" i],button[aria-label*="option" i],button[title*="menu" i],button[title*="more" i],button[title*="option" i],[role=button][aria-label*="menu" i],[role=button][aria-label*="more" i],[role=button][title*="menu" i],[role=button][title*="more" i]'
  );
  if (await clickIfVisible(explicitMenu)) return true;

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

async function strategyRowButton(page: Page, row: Locator, profile: string): Promise<boolean> {
  await closeOverviewIfOpen(page);
  if (!(await visibleInViewport(row))) return false;
  await row.hover({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  const candidates = row.getByRole("button", { name: /settings|edit|profile settings/i })
    .or(row.locator('[aria-label*="Settings" i], [aria-label*="Edit" i], [title*="Settings" i], [title*="Edit" i]'))
    .or(row.getByText(/^(Settings|Edit|Profile settings)$/i));
  if (!(await clickIfVisible(candidates))) return false;
  await page.waitForTimeout(1000);
  return isSettingsOpen(page, profile);
}

async function strategyRowMenu(page: Page, row: Locator, profile: string): Promise<boolean> {
  await closeOverviewIfOpen(page);
  if (!(await visibleInViewport(row))) return false;
  await row.hover({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(250);
  const clicked = await clickRowActionMenu(page, row);
  if (!clicked) return false;
  await page.waitForTimeout(500);
  if (!(await tryMenuItem(page))) return false;
  await page.waitForTimeout(1000);
  return isSettingsOpen(page, profile);
}

async function strategyOverviewDrawer(page: Page, row: Locator, profile: string): Promise<boolean> {
  await closeOverviewIfOpen(page);
  if (!(await visibleInViewport(row))) return false;
  const nameCell = row.getByText(profile, { exact: true }).first();
  if (await nameCell.isVisible().catch(() => false)) {
    await nameCell.click({ timeout: 5000 }).catch(() => row.click({ timeout: 5000 }));
  } else {
    await row.click({ timeout: 5000 }).catch(() => undefined);
  }
  const overview = page.getByText("Profile Overview", { exact: true });
  const opened = await overview.waitFor({ state: "visible", timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  if (!opened) return false;
  const drawer = page.locator('div[width="560px"]').filter({ has: overview }).last();
  const menuCandidates = drawer.locator(
    'button[aria-label*="menu" i],button[aria-label*="more" i],button[title*="menu" i],button[title*="more" i],[role=button][aria-label*="menu" i],[role=button][aria-label*="more" i],svg'
  );
  let clickedMenu = false;
  for (let index = await menuCandidates.count().catch(() => 0) - 1; index >= 0; index -= 1) {
    const item = menuCandidates.nth(index);
    if (!(await visibleInViewport(item))) continue;
    await item.click({ timeout: 5000, force: true }).catch(async () => {
      await item.locator("xpath=ancestor::*[self::button or @role='button'][1]").click({ force: true, timeout: 3000 }).catch(() => undefined);
    });
    clickedMenu = true;
    await page.waitForTimeout(500);
    if (await tryMenuItem(page)) {
      await page.waitForTimeout(1000);
      return isSettingsOpen(page, profile);
    }
  }
  return clickedMenu && isSettingsOpen(page, profile);
}

async function strategyRouteFromDom(page: Page, row: Locator, profile: string): Promise<boolean> {
  if (!(await visibleInViewport(row))) return false;
  const route = await row.evaluate((rowElement, name) => {
    const item = rowElement as HTMLElement;
    const lines = (item.innerText ?? "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!rowElement.isConnected || lines[0] !== name) return null;
    const rect = rowElement.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0
      || rect.top >= window.innerHeight || rect.left >= window.innerWidth) return null;
    const routeMatch = rowElement.outerHTML.match(/#\/update\/[a-zA-Z0-9_-]+/);
    if (routeMatch) return routeMatch[0];
    const idMatch = rowElement.outerHTML.match(/[a-f0-9]{24}/i);
    return idMatch ? "#/update/" + idMatch[0] : null;
  }, profile).catch(() => null);
  lastRouteDebug = { route, urlBefore: page.url() };
  if (!route) return false;
  const navigated = await page.evaluate(`setTimeout(() => { window.location.hash = ${JSON.stringify(route)}; }, 0); true`)
    .then(() => true)
    .catch((error) => {
      lastRouteDebug = { route, urlBefore: page.url(), navigateError: String(error).slice(0, 300) };
      return false;
    });
  if (!navigated) return false;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const open = await isSettingsOpen(page, profile).catch((error) => {
      lastRouteDebug = { route, url: page.url(), open: false, detectError: String(error).slice(0, 300) };
      return false;
    });
    lastRouteDebug = { route, url: page.url(), open, signal: await settingsDomSignal(page, profile) };
    if (open) return true;
    await page.waitForTimeout(150);
  }
  lastRouteDebug = { route, url: page.url(), open: false, signal: await settingsDomSignal(page, profile) };
  return false;
}

async function strategyCoordinateFallback(page: Page, row: Locator, profile: string): Promise<boolean> {
  await closeOverviewIfOpen(page);
  if (!(await visibleInViewport(row))) return false;
  await row.hover({ timeout: 5000 }).catch(() => undefined);
  const box = await row.boundingBox().catch(() => null);
  if (!box) return false;
  const points = [
    { x: box.x + box.width - 32, y: box.y + box.height / 2 },
    { x: box.x + box.width - 64, y: box.y + box.height / 2 },
    { x: box.x + box.width - 96, y: box.y + box.height / 2 }
  ];
  for (const point of points) {
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(500);
    if (await tryMenuItem(page)) {
      await page.waitForTimeout(1000);
      if (await isSettingsOpen(page, profile)) return true;
    }
    if (await isSettingsOpen(page, profile)) return true;
  }
  return false;
}

async function run(): Promise<DiagnosticResult> {
  process.env.ELECTRON_RUN_AS_NODE = "";
  delete process.env.ELECTRON_RUN_AS_NODE;
  setScreenshotRoot("artifacts/screenshots");
  const settings = { ...DEFAULT_RUNTIME_SETTINGS, timeoutMs: 60000 };
  const { page } = await sessionManager.get(settings);
  await ensureBrowserEvaluateHelpers(page);
  await goToProfileList(page);
  await filterProfileList(page, profileName);
  const row = await revealPinnedProfileRow(page, profileName, 60000);
  if (!row) {
    const capture = await capturePage(page, `debug-open-settings-${profileName}-row-not-found`);
    return {
      profile: profileName,
      openedSettings: false,
      strategy: null,
      beforeScreenshot: capture.screenshotPath,
      visibleButtons: [],
      error: "Profile row was not found",
      pinDebug: await profileRowPinDebug(page, profileName)
    };
  }

  const before = await capturePage(page, `debug-open-settings-${profileName}-before`);
  const rowText = compactText(await row.innerText().catch(() => ""));
  const visibleButtons = await clickableMetadata(row);

  const strategies: Array<[string, (currentRow: Locator) => Promise<boolean>]> = [
    ["dom route", (currentRow) => strategyRouteFromDom(page, currentRow, profileName)],
    ["row hover settings/edit button", (currentRow) => strategyRowButton(page, currentRow, profileName)],
    ["row action menu", (currentRow) => strategyRowMenu(page, currentRow, profileName)],
    ["overview drawer settings", (currentRow) => strategyOverviewDrawer(page, currentRow, profileName)],
    ["row coordinate fallback", (currentRow) => strategyCoordinateFallback(page, currentRow, profileName)]
  ];

  for (let index = 0; index < strategies.length; index += 1) {
    const [name, attempt] = strategies[index]!;
    const currentRow = index === 0
      ? row
      : await (async () => {
          await goToProfileList(page).catch(() => undefined);
          await filterProfileList(page, profileName).catch(() => undefined);
          return revealPinnedProfileRow(page, profileName, 30000);
        })();
    if (!currentRow) continue;
    const ok = await attempt(currentRow).catch(() => false);
    const afterAttempt = await capturePage(page, `debug-open-settings-${profileName}-${name}`);
    if (ok) {
      return {
        profile: profileName,
        openedSettings: true,
        strategy: name,
        beforeScreenshot: before.screenshotPath,
        afterScreenshot: afterAttempt.screenshotPath,
        rowText,
        visibleButtons
      };
    }
  }

  const after = await capturePage(page, `debug-open-settings-${profileName}-failed`);
  return {
    profile: profileName,
    openedSettings: false,
    strategy: null,
    beforeScreenshot: before.screenshotPath,
    afterScreenshot: after.screenshotPath,
    rowText,
    visibleButtons,
    error: "No strategy opened profile settings",
    routeDebug: lastRouteDebug
  };
}

try {
  const result = await run();
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.openedSettings ? 0 : 1;
} finally {
  await sessionManager.close();
}
