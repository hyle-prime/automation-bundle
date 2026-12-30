import type { Page } from "playwright";
import type { BulkConfig } from "../config/schema.js";
import type { Logger } from "../utils/logger.js";
import { capturePage } from "../utils/screenshots.js";
import { goToProfileList } from "./navigator.js";
import { actionText, revealProfileRow } from "./selectors.js";
import type { ProxySchema } from "../config/schema.js";
import type { z } from "zod";
import { operationOutcome } from "../core/operationOutcome.js";
import type { ItemOutcome, OperationOutcome } from "../core/types.js";

type ProxyConfig = z.infer<typeof ProxySchema>;

export function bulkSelectionOutcome(requested: string[], selected: string[]): OperationOutcome {
  const selectedKeys = new Set(selected.map((name) => name.toLocaleLowerCase()));
  const complete = requested.every((name) => selectedKeys.has(name.toLocaleLowerCase()));
  return operationOutcome(requested.map((name): ItemOutcome => selectedKeys.has(name.toLocaleLowerCase())
    ? { id: name, phase: "bulk-selection", status: complete ? "success" : "skipped" }
    : {
        id: name,
        phase: "bulk-selection",
        status: "failed",
        error: { code: "PROFILE_NOT_FOUND", message: "Profile could not be selected.", retryable: false }
      }));
}

async function selectProfiles(page: Page, names: string[], logger: Logger): Promise<string[]> {
  await goToProfileList(page);
  const selected: string[] = [];
  for (const name of names) {
    const row = await revealProfileRow(page, name);
    if (!row) {
      await logger.write({ action: "bulk:select", profile: name, status: "warning", message: "Profile is not visible in the current table view" });
      continue;
    }
    const checkbox = row.locator('input[type="checkbox"]').first();
    if (!(await checkbox.isVisible().catch(() => false))) {
      await logger.write({ action: "bulk:select", profile: name, status: "warning", message: "Row checkbox was not found" });
      continue;
    }
    await checkbox.check({ force: true });
    selected.push(name);
  }
  return selected;
}

async function clearSelection(page: Page): Promise<void> {
  const checked = page.locator('div.gologin-table-row input[type="checkbox"]:checked');
  while (await checked.count()) await checked.first().uncheck({ force: true });
}

async function openBulkAction(page: Page, name: string): Promise<boolean> {
  const action = actionText(page, name);
  if (!(await action.count())) return false;
  if (await action.isVisible().catch(() => false)) await action.click();
  else await action.dispatchEvent("click");
  return true;
}

function formatProxy(proxy: ProxyConfig): string {
  const credentials = proxy.username
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ?? "")}@`
    : "";
  return `${proxy.type}://${credentials}${proxy.host}:${proxy.port}`;
}

async function visibleModal(page: Page) {
  return page.locator('body > [role="presentation"]:visible').last();
}

async function runFolderAction(page: Page, folder: string, logger: Logger): Promise<void> {
  if (!(await openBulkAction(page, "Add to Folder"))) {
    await logger.write({ action: "bulk:folder", status: "warning", message: "Add to Folder is unavailable" });
    return;
  }
  const modal = await visibleModal(page);
  const option = modal.getByText(folder, { exact: true }).last();
  if (!(await option.isVisible().catch(() => false))) {
    await logger.write({ action: "bulk:folder", status: "warning", message: `Folder "${folder}" does not exist; automatic folder creation is not attempted` });
    await page.keyboard.press("Escape");
    return;
  }
  await option.click();
  await logger.write({ action: "bulk:folder", status: "unknown", message: `Folder action submitted for ${folder}; row-level folder verification is not exposed` });
}

async function runTagActions(
  page: Page,
  addTags: string[] | undefined,
  removeTags: string[] | undefined,
  logger: Logger
): Promise<void> {
  if (addTags?.length) {
    if (!(await openBulkAction(page, "Edit tags"))) {
      await logger.write({ action: "bulk:addTags", status: "warning", message: "Edit tags is unavailable" });
    } else {
      const input = page.getByPlaceholder("Add tag...").last();
      for (const tag of addTags) {
        await input.fill(tag);
        await input.press("Enter");
        const verified = await page.getByText(tag, { exact: true }).last().isVisible().catch(() => false);
        await logger.write({ action: "bulk:addTag", status: verified ? "success" : "unknown", message: verified ? `Tag ${tag} is visible in the editor` : `Could not verify tag ${tag}` });
      }
      await page.keyboard.press("Escape");
    }
  }
  if (removeTags?.length) {
    await logger.write({
      action: "bulk:removeTags",
      status: "warning",
      message: "GoLogin 4.3.3 exposes Delete tag, which can remove a workspace tag globally; automatic removal is blocked"
    });
  }
}

async function runProxyAction(
  page: Page,
  proxy: ProxyConfig,
  selectedCount: number,
  logger: Logger
): Promise<void> {
  if (!(await openBulkAction(page, "Proxy"))) {
    await logger.write({ action: "bulk:proxy", status: "warning", message: "Proxy action is unavailable" });
    return;
  }
  const modal = await visibleModal(page);
  const input = modal.getByPlaceholder("Paste each proxy from the new string");
  if (!(await input.isVisible().catch(() => false))) {
    await logger.write({ action: "bulk:proxy", status: "warning", message: "Proxy textarea was not found" });
    await page.keyboard.press("Escape");
    return;
  }
  await input.fill(Array.from({ length: selectedCount }, () => formatProxy(proxy)).join("\n"));
  const update = modal.getByRole("button", { name: "Update Proxy", exact: true });
  await update.click();
  await modal.waitFor({ state: "hidden" }).catch(() => undefined);
  await logger.write({ action: "bulk:proxy", status: "unknown", message: "Proxy update submitted; GoLogin does not expose complete proxy credentials for read-back verification" });
}

async function extensionCards(page: Page, extension: string) {
  const names = page.getByText(new RegExp(extension.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
  const cards = [];
  for (let index = 0; index < await names.count(); index += 1) {
    const name = names.nth(index);
    if (!(await name.isVisible().catch(() => false))) continue;
    const card = name.locator(
      'xpath=ancestor::div[.//button[normalize-space()="Remove"] or .//a[normalize-space()="Install"]][1]'
    );
    if (await card.count()) {
      const cardName = (await card.innerText()).split("\n")[0]?.trim();
      if (cardName?.localeCompare(extension.trim(), undefined, { sensitivity: "accent" }) === 0) {
        cards.push(card);
      }
    }
  }
  return cards;
}

async function runExtensionAction(
  page: Page,
  addExtensions: string[] | undefined,
  removeExtensions: string[] | undefined,
  logger: Logger
): Promise<void> {
  const requests = [
    ...(addExtensions ?? []).map((name) => ({ name, desired: "Remove", action: "Install" })),
    ...(removeExtensions ?? []).map((name) => ({ name, desired: "Install", action: "Remove" }))
  ];
  if (!requests.length) return;
  if (!(await openBulkAction(page, "Edit extensions"))) {
    await logger.write({ action: "bulk:extensions", status: "warning", message: "Edit extensions is unavailable" });
    return;
  }
  const modal = await visibleModal(page);
  const search = modal.getByPlaceholder("Search extensions...");
  for (const request of requests) {
    await search.fill(request.name);
    const cards = await extensionCards(page, request.name);
    if (!cards.length) {
      await logger.write({ action: `bulk:extension:${request.action.toLowerCase()}`, status: "warning", message: `${request.name} was not found` });
      continue;
    }
    for (const card of cards) {
      const cardName = (await card.innerText()).split("\n")[0] || request.name;
      const desired = card.getByText(request.desired, { exact: true });
      if (await desired.isVisible().catch(() => false)) {
        await logger.write({ action: `bulk:extension:${request.action.toLowerCase()}`, status: "success", message: `${cardName} already has the requested state` });
        continue;
      }
      const control = card.getByText(request.action, { exact: true });
      if (!(await control.isVisible().catch(() => false))) {
        await logger.write({ action: `bulk:extension:${request.action.toLowerCase()}`, status: "unknown", message: `${cardName} has a mixed or unsupported state` });
        continue;
      }
      await control.click();
      const verified = await desired.waitFor({ state: "visible", timeout: 10000 }).then(() => true).catch(() => false);
      await logger.write({ action: `bulk:extension:${request.action.toLowerCase()}`, status: verified ? "success" : "unknown", message: verified ? `${cardName} state verified` : `${cardName} state could not be verified` });
    }
  }
  await page.keyboard.press("Escape");
}

async function runBookmarksAction(page: Page, bookmarks: string[], logger: Logger): Promise<void> {
  if (!(await openBulkAction(page, "Edit bookmarks"))) {
    await logger.write({ action: "bulk:bookmarks", status: "warning", message: "Edit bookmarks is unavailable" });
    return;
  }
  const modal = await visibleModal(page);
  const input = modal.getByPlaceholder(/folder::name::url/);
  await input.fill(bookmarks.join("\n"));
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await modal.waitFor({ state: "hidden" }).catch(() => undefined);
  await logger.write({ action: "bulk:bookmarks", status: "unknown", message: "Bookmarks submitted; the bulk dialog does not provide a read-back view" });
}

async function readWorkspaceProfileCount(page: Page): Promise<number | null> {
  const text = await page.locator("body").innerText();
  const match = text.match(/(\d+)\s+of\s+\d+\s+profiles/i);
  return match ? Number(match[1]) : null;
}

async function runCloneAction(page: Page, count: number, selectedCount: number, logger: Logger): Promise<void> {
  const before = await readWorkspaceProfileCount(page);
  for (let index = 0; index < count; index += 1) {
    if (!(await openBulkAction(page, "Clone"))) {
      await logger.write({ action: "bulk:clone", status: "warning", message: "Clone is unavailable" });
      return;
    }
    await page.waitForTimeout(500);
  }
  const expected = before === null ? null : before + count * selectedCount;
  const verified = await page.waitForFunction(
    (target) => {
      const match = document.body.innerText.match(/(\d+)\s+of\s+\d+\s+profiles/i);
      return target === null || (match && Number(match[1]) >= target);
    },
    expected,
    { timeout: 15000 }
  ).then(() => expected !== null).catch(() => false);
  await logger.write({ action: "bulk:clone", status: verified ? "success" : "unknown", message: verified ? `Workspace count reached at least ${expected}` : "Clone dispatched but count could not be verified" });
}

export async function bulkEdit(
  page: Page,
  config: BulkConfig,
  logger: Logger,
  execute: boolean,
  signal?: AbortSignal
): Promise<OperationOutcome> {
  signal?.throwIfAborted();
  const requested = Object.entries(config.actions).filter(([, value]) => value !== undefined && (!Array.isArray(value) || value.length));
  await logger.write({ action: "bulk:plan", status: execute ? "started" : "planned", message: `${config.profiles.length} profiles, actions: ${requested.map(([name]) => name).join(", ")}` });
  if (!execute) {
    return operationOutcome(config.profiles.map((profile) => ({
      id: profile,
      phase: "bulk-plan",
      status: "success"
    })));
  }

  const selected = await selectProfiles(page, config.profiles, logger);
  const selection = bulkSelectionOutcome(config.profiles, selected);
  if (selected.length !== config.profiles.length) {
    await clearSelection(page);
    await logger.write({
      action: "bulk:selection-incomplete",
      status: "failed",
      message: `Bulk action cancelled because only ${selected.length} of ${config.profiles.length} profiles were selected`
    });
    return selection;
  }

  try {
    signal?.throwIfAborted();
    if (config.actions.folder) await runFolderAction(page, config.actions.folder, logger);
    signal?.throwIfAborted();
    await runTagActions(page, config.actions.addTags, config.actions.removeTags, logger);
    signal?.throwIfAborted();
    if (config.actions.proxy) await runProxyAction(page, config.actions.proxy, selected.length, logger);
    signal?.throwIfAborted();
    await runExtensionAction(page, config.actions.addExtensions, config.actions.removeExtensions, logger);
    if (config.actions.bookmarks?.length) await runBookmarksAction(page, config.actions.bookmarks, logger);
    if (config.actions.clone) await runCloneAction(page, config.actions.clone, selected.length, logger);
    if (config.actions.updateFingerprint) {
      const opened = await openBulkAction(page, "Update fingerprint");
      await logger.write({ action: "bulk:updateFingerprint", status: opened ? "unknown" : "warning", message: opened ? "Update fingerprint dispatched; fingerprint values are not exposed for deterministic read-back" : "Update fingerprint is unavailable" });
    }
    return operationOutcome(config.profiles.map((profile) => ({
      id: profile,
      phase: "bulk-verification",
      status: "unknown",
      error: {
        code: "BULK_VERIFICATION_UNKNOWN",
        message: "Bulk actions were submitted but complete per-profile verification is unavailable.",
        retryable: false
      }
    })));
  } catch (error) {
    const capture = await capturePage(page, "bulk-edit");
    await logger.write({ action: "bulk:edit", status: "error", message: error instanceof Error ? error.message : String(error), screenshotPath: capture.screenshotPath });
    return operationOutcome(config.profiles.map((profile) => ({
      id: profile,
      phase: "bulk-edit",
      status: "failed",
      error: {
        code: "BULK_EDIT_FAILED",
        message: error instanceof Error ? error.message : String(error),
        retryable: false
      }
    })));
  } finally {
    await clearSelection(page);
  }
}

export async function removeExtension(
  page: Page,
  extension: string,
  logger: Logger,
  execute: boolean,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  await logger.write({
    action: "extension:remove-default",
    status: execute ? "warning" : "planned",
    message: execute
      ? "GoLogin 4.3.3 default settings page exposes no default-extension editor; existing profiles will be cleaned and new-profile state will be checked"
      : extension
  });
  await goToProfileList(page);
  await page.locator("div.gologin-table-row").first().waitFor({ state: "visible", timeout: 10000 }).catch(() => undefined);
  const names = await page.locator("div.gologin-table-row").evaluateAll((rows) =>
    rows
      .map((row) => (row as HTMLElement).innerText.split("\n")[0]?.trim())
      .filter((name): name is string => Boolean(name))
  );
  if (!execute) {
    await logger.write({ action: "extension:remove-existing", status: "planned", message: `Would inspect ${names.length} visible profiles for ${extension}` });
    return;
  }

  signal?.throwIfAborted();
  const headerCheckbox = page.locator('input[type="checkbox"]:visible:not([role="switch"])').first();
  await headerCheckbox.check({ force: true });
  const selectedText = await page.getByText(/Selected \d+/).first().innerText().catch(() => `Selected ${names.length}`);
  if (!(await openBulkAction(page, "Edit extensions"))) {
    await clearSelection(page);
    throw new Error("Edit extensions is unavailable");
  }
  const modal = await visibleModal(page);
  const search = modal.getByPlaceholder("Search extensions...");
  await search.fill(extension);
  const cards = await extensionCards(page, extension);
  if (!cards.length) {
    await logger.write({ action: "extension:remove-existing", status: "warning", message: `${extension} was not found in the catalog` });
  } else {
    for (const card of cards) {
      const cardName = (await card.innerText()).split("\n")[0] || extension;
      const remove = card.getByText("Remove", { exact: true });
      if (await remove.isVisible().catch(() => false)) {
        await remove.click();
        const verified = await card.getByText("Install", { exact: true }).waitFor({ state: "visible", timeout: 10000 }).then(() => true).catch(() => false);
        await logger.write({ action: "extension:remove-existing", status: verified ? "success" : "unknown", message: verified ? `${cardName} removed from ${selectedText}` : `${cardName} removal could not be verified` });
      } else {
        const absent = await card.getByText("Install", { exact: true }).isVisible().catch(() => false);
        await logger.write({ action: "extension:remove-existing", status: absent ? "success" : "unknown", message: absent ? `${cardName} is already absent for ${selectedText}` : `${cardName} has a mixed state` });
      }
    }
  }
  await page.keyboard.press("Escape");
  await clearSelection(page);
  await logger.write({
    action: "extension:policy-warning",
    status: "warning",
    message: "If the extension returns, inspect Windows/Chromium extension policy or another system component that forces installation"
  });
}
