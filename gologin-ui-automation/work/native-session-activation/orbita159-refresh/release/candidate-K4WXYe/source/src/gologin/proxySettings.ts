import type { Locator, Page } from "playwright";
import type { ProfileConfig } from "../config/schema.js";
import type { Logger } from "../utils/logger.js";
import { placeholders } from "./selectors.js";
import { fillIfVisible } from "./formControls.js";
import { verifyValue, type VerificationStatus } from "./verifier.js";
import { openExistingProfileSettings, saveExistingProfileSettings } from "./advancedSettings.js";
import { stopSubmittedCreationProfile, type SubmittedProfileCreationOwnership } from "./profileRuntime.js";
import { goToProfileList } from "./navigator.js";
import { clickReadyPolicyControl, uniqueVisibleControl, verifySettingsIdentity } from "./profilePolicyControls.js";

type ProxyConfig = NonNullable<ProfileConfig["proxy"]>;

function combinedStatus(statuses: VerificationStatus[]): VerificationStatus {
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("unknown")) return "unknown";
  return "success";
}

function protocolLabel(type: string): string {
  return type.toUpperCase();
}

const protocolOptions = ["Auto", "HTTP", "SOCKS4", "SOCKS5"] as const;
type ProtocolSelectionStatus = "selected" | "auto" | "missing";

async function openProxyTab(page: Page, fastCreate = false): Promise<boolean> {
  if (fastCreate) {
    const tab = page.getByRole("tab", { name: "Proxy", exact: true }).filter({ visible: true });
    const target = await tab.count() === 0 ? page.getByText("Proxy", { exact: true }).filter({ visible: true }) : tab;
    if (await target.count() !== 1) return false;
    if (await target.getAttribute("aria-selected") !== "true") await clickReadyPolicyControl(target);
    return true;
  }
  const proxy = page.getByRole("tab", { name: "Proxy", exact: true })
    .or(page.getByText("Proxy", { exact: true }))
    .first();
  if (!(await proxy.isVisible().catch(() => false))) return false;
  await proxy.click();
  return true;
}

async function protocolTextNearProxyFields(page: Page, labels: readonly string[]) {
  const host = page.getByPlaceholder(placeholders.proxyHost).first();
  const hostBox = await host.boundingBox().catch(() => null);
  let best: { locator: ReturnType<Page["getByText"]>; score: number } | null = null;

  for (const label of labels) {
    const candidates = page.getByText(label, { exact: true });
    for (let index = 0; index < await candidates.count().catch(() => 0); index += 1) {
      const candidate = candidates.nth(index);
      if (!(await candidate.isVisible().catch(() => false))) continue;
      const box = await candidate.boundingBox().catch(() => null);
      if (!box) continue;
      if (box.x < 240 || box.x > 1200) continue;
      if (hostBox && Math.abs(box.y - hostBox.y) > 180) continue;
      const meta = await candidate.evaluate((element) => {
        const item = element as HTMLElement;
        return {
          className: String(item.className),
          cursor: getComputedStyle(item).cursor
        };
      }).catch(() => ({ className: "", cursor: "" }));
      const selectLike = /ant-select/.test(meta.className);
      if (!hostBox && meta.cursor !== "pointer" && !selectLike) continue;
      const score = hostBox
        ? Math.abs(box.y - hostBox.y) + Math.abs(box.x - hostBox.x)
        : box.y + box.x;
      const adjustedScore = score
        + box.width / 10
        - (meta.cursor === "pointer" ? 1000 : 0)
        - (selectLike ? 500 : 0);
      if (!best || adjustedScore < best.score) best = { locator: candidate, score: adjustedScore };
    }
  }

  return best?.locator ?? null;
}

async function clickProtocolTextNearProxyFields(page: Page, labels: readonly string[]): Promise<boolean> {
  const target = await protocolTextNearProxyFields(page, labels);
  if (!target) return false;
  const box = await target.boundingBox().catch(() => null);
  const hostBox = await page.getByPlaceholder(placeholders.proxyHost).first().boundingBox().catch(() => null);
  if (box) {
    const x = hostBox && hostBox.x > box.x
      ? Math.min(hostBox.x - 20, box.x + 260)
      : box.x + box.width / 2;
    await page.mouse.click(x, box.y + box.height / 2);
  } else {
    await target.click({ timeout: 5000 }).catch(async () => {
      await target.dispatchEvent("click").catch(() => undefined);
    });
  }
  return true;
}

async function selectProxyProtocol(page: Page, type: string, fastCreate = false): Promise<ProtocolSelectionStatus> {
  const select = await savedProxySelect(page);
  if (select) {
    if (await readSavedProxyProtocol(page) === type) return "selected";
    const dropdown = await openSavedProxyDropdown(page, select, undefined, fastCreate);
    const labelPattern = type === "http" || type === "https"
      ? new RegExp(`^${type}(?:\\s+Proxy)?$`, "i")
      : new RegExp(`^Socks\\s*${type.slice(-1)}(?:\\s+Proxy)?$`, "i");
    const target = dropdown && await uniqueVisibleControl(dropdown.locator('.ant-select-item-option').filter({ hasText: labelPattern }));
    if (target) {
      await clickSavedProxyOption(page, select, dropdown, target);
      return await readSavedProxyProtocol(page) === type ? "selected" : "missing";
    }
    await page.keyboard.press("Escape");
    return await readSavedProxyProtocol(page) === "auto" ? "auto" : "missing";
  }
  const label = protocolLabel(type);
  if (await protocolTextNearProxyFields(page, [label])) return "selected";
  if (!(await clickProtocolTextNearProxyFields(page, protocolOptions))) return "missing";
  await page.waitForTimeout(250);
  if (await clickProtocolTextNearProxyFields(page, [label])) {
    await page.waitForTimeout(250);
    return await protocolTextNearProxyFields(page, [label]) ? "selected" : "missing";
  }
  if (await protocolTextNearProxyFields(page, [label])) return "selected";
  if (await protocolTextNearProxyFields(page, ["Auto"])) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return "auto";
  }
  return "missing";
}

export async function configureProfileProxy(
  page: Page,
  profileName: string,
  proxy: ProxyConfig | undefined,
  logger: Logger,
  actionPrefix = "create:proxy"
): Promise<void> {
  const fastCreate = /#\/newProfile(?:[/?]|$)/.test(page.url());
  if (!(await openProxyTab(page, fastCreate)) && fastCreate) throw new Error("Proxy tab is unavailable or ambiguous on the Create form.");
  if (!proxy) {
    const direct = page.locator('input[type="radio"][value="direct"]').first();
    if (!(await direct.count())) {
      await logger.write({
        action: actionPrefix,
        profile: profileName,
        status: "warning",
        message: "Without proxy control was not found"
      });
      return;
    }
    // GoLogin 4.8.x can render `direct` as checked before its create-form
    // model has received a selection event. Clicking an already-selected
    // radio does not emit `change`, so move to the visible custom option first
    // and then back to direct. Otherwise the submitted profile can be left in
    // "Choose location or proxy" even though the radio looked selected.
    if (await direct.isChecked().catch(() => false)) {
      const custom = page.locator('input[type="radio"][value="custom"]').first();
      const customLabel = custom.locator("xpath=ancestor::label[1]");
      if (await customLabel.isVisible().catch(() => false)) {
        await customLabel.click({ timeout: 5000 });
        await page.waitForTimeout(150);
      }
    }
    const directLabel = direct.locator("xpath=ancestor::label[1]");
    if (await directLabel.isVisible().catch(() => false)) {
      await directLabel.click({ timeout: 5000 }).catch(async () => {
        await direct.evaluate((element) => (element as HTMLInputElement).click());
      });
    } else {
      await direct.evaluate((element) => (element as HTMLInputElement).click());
    }
    await page.waitForTimeout(250);
    const directSelected = await direct.isChecked().catch(() => false);
    await logger.write({
      action: actionPrefix,
      profile: profileName,
      status: directSelected ? "success" : "failed",
      message: "Without proxy selected"
    });
    if (!directSelected) throw new Error("Without proxy/direct mode could not be selected before profile creation.");
    return;
  }

  const customMode = page.getByText("Your proxy", { exact: true });
  if (fastCreate) await clickReadyPolicyControl(customMode);
  else await customMode.click();
  const fields = [
    [placeholders.proxyHost, proxy.host],
    [placeholders.proxyPort, String(proxy.port)],
    [placeholders.proxyUsername, proxy.username],
    [placeholders.proxyPassword, proxy.password]
  ] as const;
  for (const [placeholder, value] of fields) {
    if (!value) continue;
    const ok = await fillIfVisible(page.getByPlaceholder(placeholder), value);
    await logger.write({
      action: `${actionPrefix}:${placeholder}`,
      profile: profileName,
      status: ok ? "success" : "warning",
      message: ok ? "Field filled" : "Field unavailable"
    });
  }
  const protocolSelected = await selectProxyProtocol(page, proxy.type, fastCreate);
  await logger.write({
    action: `${actionPrefix}:type`,
    profile: profileName,
    status: protocolSelected === "selected" ? "success" : "warning",
    message: protocolSelected === "selected"
      ? `Proxy protocol ${protocolLabel(proxy.type)} selected`
      : protocolSelected === "auto"
        ? `GoLogin Create exposes Auto; explicit ${protocolLabel(proxy.type)} must be finalized in saved settings before login`
        : `Proxy protocol ${protocolLabel(proxy.type)} could not be selected`
  });
  if (protocolSelected === "missing") throw new Error("Requested proxy protocol could not be selected or staged before submission");
}

export function normalizeSavedProxyProtocol(label: string): string | null {
  const value = label.trim().toLowerCase().replace(/\s+/g, "");
  if (value === "http" || value === "httpproxy") return "http";
  if (value === "https" || value === "httpsproxy") return "https";
  if (value === "socks4" || value === "socks4proxy") return "socks4";
  if (value === "socks5" || value === "socks5proxy") return "socks5";
  if (value === "auto") return "auto";
  return null;
}

async function savedProxySelect(page: Page) {
  const host = await uniqueVisibleControl(page.getByPlaceholder(placeholders.proxyHost, { exact: true }));
  if (!host) return null;
  return uniqueVisibleControl(host.locator('xpath=ancestor::div[.//input[@role="combobox"]][1]').locator('.ant-select'));
}

/** Open the observed Ant control once, or reuse its already-open owned popup. */
export async function openSavedProxyDropdown(page: Page, select: Locator, signal?: AbortSignal, fastCreate = false): Promise<Locator> {
  const checked = async <T>(operation: Promise<T>): Promise<T> => {
    try { return await operation; } finally { signal?.throwIfAborted(); }
  };
  signal?.throwIfAborted();
  const combo = select.locator('input[role="combobox"]');
  const inner = select.locator('.ant-select-selector');
  if (await checked(combo.count()) !== 1 || await checked(inner.count()) !== 1
    || !(await checked(inner.isVisible()))) throw new Error("Saved proxy dropdown control is not unique and visible");
  const controls = await checked(combo.getAttribute("aria-controls"));
  // Observed rc_select_*_list IDs are safe CSS identifiers. Refuse unknown
  // ownership rather than interpolating arbitrary selectors or using any popup.
  if (!controls || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(controls)) {
    throw new Error("Saved proxy dropdown ownership is missing or invalid");
  }
  const expanded = await checked(combo.getAttribute("aria-expanded"));
  if (expanded !== "true" && expanded !== "false") throw new Error("Saved proxy dropdown expansion state unavailable");
  if (expanded === "false") {
    signal?.throwIfAborted();
    if (fastCreate) await checked(clickReadyPolicyControl(inner, { timeout: 5000, signal }));
    else await checked(inner.click({ timeout: 5000 }));
  }
  await checked(select.locator('input[role="combobox"][aria-expanded="true"]').waitFor({ state: "attached", timeout: 5000 }));
  if (await checked(combo.getAttribute("aria-controls")) !== controls) throw new Error("Saved proxy dropdown ownership changed");
  const ownedList = page.locator(`#${controls}`);
  await checked(ownedList.waitFor({ state: "attached", timeout: 5000 }));
  if (await checked(ownedList.count()) !== 1) throw new Error("Saved proxy dropdown ownership is ambiguous");
  const dropdown = ownedList.locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " ant-select-dropdown ")][1]');
  await checked(dropdown.waitFor({ state: "visible", timeout: 5000 }));
  if (await checked(dropdown.count()) !== 1 || !(await checked(dropdown.isVisible()))) {
    throw new Error("Saved proxy owned dropdown unavailable");
  }
  return dropdown;
}

/** The live option can keep animating despite being exposed and unobstructed.
 * Read ownership and the hit target together, then issue one native click. */
export async function clickSavedProxyOption(
  page: Page, select: Locator, dropdown: Locator, option: Locator, signal?: AbortSignal
): Promise<void> {
  const checked = async <T>(operation: Promise<T>): Promise<T> => {
    try { return await operation; } finally { signal?.throwIfAborted(); }
  };
  signal?.throwIfAborted();
  if (await checked(select.count()) !== 1 || await checked(dropdown.count()) !== 1
    || await checked(option.count()) !== 1) throw new Error("Saved proxy option target is ambiguous");
  const selectHandle = await checked(select.elementHandle());
  try {
    const dropdownHandle = await checked(dropdown.elementHandle());
    try {
      if (!selectHandle || !dropdownHandle) throw new Error("Saved proxy option ownership unavailable");
      const point = await checked(option.evaluate((element, owners) => {
        const { select: selectElement, dropdown: dropdownElement } = owners;
        if (!element.isConnected || !selectElement?.isConnected || !dropdownElement?.isConnected) return null;
        const combos = selectElement.querySelectorAll('input[role="combobox"]');
        if (combos.length !== 1) return null;
        const combo = combos[0]!;
        if (combo.matches(':disabled') || combo.closest('[inert], [aria-disabled="true"], .ant-select-disabled')) return null;
        const controls = combo.getAttribute("aria-controls");
        if (combo.getAttribute("aria-expanded") !== "true" || !controls || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(controls)) return null;
        const lists = document.querySelectorAll(`#${controls}`);
        if (lists.length !== 1 || lists[0]!.closest('.ant-select-dropdown') !== dropdownElement
          || element.closest('.ant-select-dropdown') !== dropdownElement || !element.matches('.ant-select-item-option')) return null;
        if (element.closest('[inert], [aria-disabled="true"], .ant-select-item-option-disabled') || element.matches(':disabled')) return null;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        if (rect.width <= 0 || rect.height <= 0 || style.visibility !== "visible" || style.display === "none"
          || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
        const hit = document.elementFromPoint(x, y);
        return hit && (hit === element || element.contains(hit)) ? { x, y } : null;
      }, { select: selectHandle, dropdown: dropdownHandle }));
      if (!point) throw new Error("Saved proxy option ownership or native hit target unavailable");
      signal?.throwIfAborted();
      await checked(page.mouse.click(point.x, point.y));
    } finally { await dropdownHandle?.dispose(); }
  } finally { await selectHandle?.dispose(); }
}

async function readSavedProxyProtocol(page: Page): Promise<string | null> {
  const select = await savedProxySelect(page);
  const item = select && await uniqueVisibleControl(select.locator('.ant-select-selection-item'));
  return item ? normalizeSavedProxyProtocol((await item.getAttribute("title")) ?? await item.innerText()) : null;
}

declare const settingsHandoffBrand: unique symbol;
export type VerifiedProxySettingsHandoff = { readonly [settingsHandoffBrand]: true };
const settingsHandoffs = new WeakMap<VerifiedProxySettingsHandoff, { page: Page; name: string; id: string }>();

/** One-use capability, issued only after opening and checking saved settings. */
export function consumeVerifiedProxySettingsHandoff(
  handoff: VerifiedProxySettingsHandoff, page: Page, name: string, id?: string
): boolean {
  const identity = settingsHandoffs.get(handoff);
  settingsHandoffs.delete(handoff);
  return Boolean(identity && identity.page === page && identity.name === name && identity.id === id);
}

export function finalizeCreatedProfileProxyProtocol(
  page: Page, profile: ProfileConfig, logger: Logger, confirmedProfileId: string,
  creationOwnership?: SubmittedProfileCreationOwnership, signal?: AbortSignal
): Promise<void>;
export function finalizeCreatedProfileProxyProtocol(
  page: Page, profile: ProfileConfig, logger: Logger, confirmedProfileId: string,
  creationOwnership: SubmittedProfileCreationOwnership | undefined, signal: AbortSignal | undefined,
  options: { handoff: true }
): Promise<VerifiedProxySettingsHandoff | undefined>;

/** Create only exposes Auto in GoLogin 4.22. Finalize its saved protocol on
 * the confirmed creation identity before the readonly eligibility gate. */
export async function finalizeCreatedProfileProxyProtocol(
  page: Page, profile: ProfileConfig, logger: Logger, confirmedProfileId: string,
  creationOwnership?: SubmittedProfileCreationOwnership,
  signal?: AbortSignal,
  options?: { handoff: true }
): Promise<void | VerifiedProxySettingsHandoff> {
  if (!profile.proxy) return;
  let handedOff = false;
  const handoff = () => {
    if (!options?.handoff) return;
    signal?.throwIfAborted();
    const token = Object.freeze({}) as VerifiedProxySettingsHandoff;
    settingsHandoffs.set(token, { page, name: profile.name, id: confirmedProfileId });
    handedOff = true;
    return token;
  };
  const openAndCheck = async (readOnly: boolean) => {
    if (!(await openExistingProfileSettings(page, profile, { readOnly }))
      || await verifySettingsIdentity(page, profile.name, confirmedProfileId) !== "success") {
      throw new Error("Created profile identity unavailable for proxy finalization");
    }
    if (!(await openProxyTab(page))) throw new Error("Saved proxy tab unavailable");
    await page.waitForFunction(() => {
      const custom = document.querySelector<HTMLInputElement>('input[type="radio"][value="custom"]');
      const host = document.querySelector<HTMLInputElement>('input[placeholder="IP Address"]');
      const port = document.querySelector<HTMLInputElement>('input[placeholder="port"]');
      return Boolean(custom?.checked && host?.value && port?.value);
    }, undefined, { timeout: 15000 });
  };
  try {
    signal?.throwIfAborted();
    await openAndCheck(true);
    signal?.throwIfAborted();
    const savedProtocol = await readSavedProxyProtocol(page);
    if (savedProtocol === profile.proxy.type) return handoff();
    if (!savedProtocol) throw new Error("Saved proxy protocol could not be identified; finalization refused");
    await logger.write({ action: "create:proxy:finalize:started", profile: profile.name, status: "started", message: "Saved protocol requires explicit finalization" });
    // Current-invocation submitted creations may be stopped only after an
    // explicit read-only protocol mismatch. Standalone callers keep the guard.
    if (creationOwnership) {
      await stopSubmittedCreationProfile(page, creationOwnership, {
        profileName: profile.name, profileId: confirmedProfileId
      }, 30000, signal);
    }
    signal?.throwIfAborted();
    await openAndCheck(false);
    signal?.throwIfAborted();
    const select = await savedProxySelect(page);
    if (!select) throw new Error("Saved proxy protocol control unavailable");
    signal?.throwIfAborted();
    const dropdown = await openSavedProxyDropdown(page, select, signal);
    const label = { http: "HTTP Proxy", https: "HTTPS Proxy", socks4: "Socks 4 Proxy", socks5: "Socks 5 Proxy" }[profile.proxy.type];
    const options = dropdown?.locator('.ant-select-item-option').filter({ hasText: new RegExp(`^${label}$`) });
    await options?.waitFor({ state: "visible", timeout: 5000 }).catch(() => undefined);
    signal?.throwIfAborted();
    const option = options && await uniqueVisibleControl(options);
    signal?.throwIfAborted();
    if (!option) { await page.keyboard.press("Escape"); throw new Error("Requested saved proxy protocol unavailable"); }
    signal?.throwIfAborted();
    await clickSavedProxyOption(page, select, dropdown, option, signal);
    signal?.throwIfAborted();
    if (await readSavedProxyProtocol(page) !== profile.proxy.type) throw new Error("Saved proxy protocol selection did not match");
    let saveUncertain = false;
    await logger.write({ action: "create:proxy:finalize:save", profile: profile.name, status: "started", message: "Saving explicit proxy protocol on confirmed profile" });
    signal?.throwIfAborted();
    try { await saveExistingProfileSettings(page); } catch { saveUncertain = true; }
    // Read after every Save, including an ambiguous navigation timeout.
    await openAndCheck(true);
    const status = await verifyProxyOnOpenPage(page, profile, logger, "create:proxy:finalize:verify");
    await logger.write({ action: "create:proxy:finalize", profile: profile.name, status,
      message: "Explicit saved proxy protocol and connection fields checked after Save",
      details: { saveUncertain } });
    if (status !== "success") throw new Error("Saved proxy protocol finalization could not be verified");
    return handoff();
  } finally {
    if (!handedOff) await goToProfileList(page).catch(async () => {
      await logger.write({ action: "create:proxy:finalize:restoreList", profile: profile.name,
        status: "warning", message: "Profile list restoration after proxy finalization did not complete" });
    });
  }
}

export async function verifyProxyOnCreateForm(
  page: Page,
  profile: ProfileConfig,
  logger: Logger,
  actionPrefix = "proxy:pre-submit"
): Promise<VerificationStatus> {
  if (!profile.proxy) return "success";
  // Creation verifies the current form immediately after configuring Proxy.
  // Opening the same tab and clicking the radio again can reset form state.
  const custom = page.locator('input[type="radio"][value="custom"]');
  if (await custom.count() !== 1 || !(await custom.isChecked({ timeout: 1500 }).catch(() => false))) {
    await logger.write({ action: `${actionPrefix}:mode`, profile: profile.name, status: "unknown",
      message: "Custom proxy selection is not confirmed on the current Create form" });
    return "unknown";
  }

  const checks: Array<[field: string, placeholder: string, expected: string | null]> = [
    ["host", placeholders.proxyHost, profile.proxy.host],
    ["port", placeholders.proxyPort, String(profile.proxy.port)]
  ];
  if (profile.proxy.username) {
    checks.push(["username", placeholders.proxyUsername, profile.proxy.username]);
  }
  // Preserve the password presence check without transporting its value back.
  if (profile.proxy.password) {
    checks.push(["password", placeholders.proxyPassword, null]);
  }
  const statuses = await page.locator('input[placeholder]').filter({ visible: true }).evaluateAll((inputs, fields) =>
    fields.map(([, placeholder, expected]): VerificationStatus => {
      const candidates = inputs.filter(input => input.getAttribute("placeholder") === placeholder);
      const input = candidates[0];
      if (candidates.length !== 1 || !(input instanceof HTMLInputElement) || !input.isConnected) return "unknown";
      const matches = expected === null ? input.value.length > 0 : input.value === expected;
      return matches ? "success" : "failed";
    }), checks);
  for (const [index, [field]] of checks.entries()) {
    const status = statuses[index]!;
    await logger.write({
      action: `${actionPrefix}:${field}`,
      profile: profile.name,
      status,
      message: status === "success" ? `Proxy ${field} verified before submit` : `Proxy ${field} unavailable, ambiguous or mismatched before submit`
    });
  }
  return combinedStatus(statuses);
}

export async function verifyProxyBeforeSave(
  page: Page,
  profile: ProfileConfig,
  logger: Logger,
  actionPrefix = "proxy:pre-submit"
): Promise<VerificationStatus> {
  if (!profile.proxy) return "success";
  await openProxyTab(page);
  await page.getByText("Your proxy", { exact: true }).click().catch(() => undefined);
  const statuses: VerificationStatus[] = [];
  const label = protocolLabel(profile.proxy.type);
  const explicitProtocolSelected = await protocolTextNearProxyFields(page, [label]);
  const autoProtocolSelected = !explicitProtocolSelected && await protocolTextNearProxyFields(page, ["Auto"]);
  const protocolStatus: VerificationStatus = explicitProtocolSelected || autoProtocolSelected ? "success" : "failed";
  statuses.push(protocolStatus);
  await logger.write({
    action: `${actionPrefix}:type`,
    profile: profile.name,
    status: protocolStatus,
    message: explicitProtocolSelected
      ? `Proxy protocol ${label} is selected before save`
      : autoProtocolSelected
        ? `GoLogin Auto proxy type is selected before save; explicit ${label} option is not exposed`
        : `Proxy protocol ${label} is not selected before save`
  });

  for (const [field, placeholder, expected] of [
    ["host", placeholders.proxyHost, profile.proxy.host],
    ["port", placeholders.proxyPort, String(profile.proxy.port)]
  ] as const) {
    const status = await verifyValue(page.getByPlaceholder(placeholder).first(), expected);
    statuses.push(status);
    await logger.write({
      action: `${actionPrefix}:${field}`,
      profile: profile.name,
      status,
      message: status === "success"
        ? `Proxy ${field} matches before save`
        : `Proxy ${field} does not match before save`
    });
  }
  if (profile.proxy.username) {
    const status = await verifyValue(page.getByPlaceholder(placeholders.proxyUsername).first(), profile.proxy.username);
    statuses.push(status);
    await logger.write({
      action: `${actionPrefix}:username`,
      profile: profile.name,
      status,
      message: status === "success"
        ? "Proxy username matches before save"
        : "Proxy username does not match before save"
    });
  }
  if (profile.proxy.password) {
    const password = page.getByPlaceholder(placeholders.proxyPassword).first();
    const passwordSet = (await password.inputValue().catch(() => "")).length > 0;
    const passwordStatus: VerificationStatus = passwordSet ? "success" : "failed";
    statuses.push(passwordStatus);
    await logger.write({
      action: `${actionPrefix}:password`,
      profile: profile.name,
      status: passwordStatus,
      message: passwordSet ? "Proxy password field was filled before save" : "Proxy password field was empty before save"
    });
  }
  return combinedStatus(statuses);
}

function statusFromProtocolSummary(text: string, expected: string): VerificationStatus {
  const match = text.match(/Proxy:\s*([a-z0-9]+)/i);
  if (!match) return "unknown";
  return match[1]!.toLowerCase() === expected.toLowerCase() ? "success" : "failed";
}

async function verifyTextInput(
  page: Page,
  placeholder: string | RegExp,
  expected: string
): Promise<VerificationStatus> {
  return verifyValue(page.getByPlaceholder(placeholder).first(), expected);
}

export async function verifyProxyOnOpenPage(
  page: Page,
  profile: ProfileConfig,
  logger: Logger,
  actionPrefix = "create:verify:proxy"
): Promise<VerificationStatus> {
  if (!(await openProxyTab(page))) {
    await logger.write({
      action: actionPrefix,
      profile: profile.name,
      status: "unknown",
      message: "Proxy tab was not found after reopening the profile"
    });
    return "unknown";
  }

  if (!profile.proxy) {
    const direct = page.locator('input[type="radio"][value="direct"]');
    const proxyStatus: VerificationStatus = !(await direct.count())
      ? "unknown"
      : await direct.isChecked()
        ? "success"
        : "failed";
    await logger.write({
      action: actionPrefix,
      profile: profile.name,
      status: proxyStatus,
      message: proxyStatus === "success"
        ? "Without proxy/direct connection persisted"
        : proxyStatus === "failed"
          ? "Profile reopened with a non-direct proxy mode"
          : "Direct proxy radio could not be read back"
    });
    return proxyStatus;
  }

  const statuses: VerificationStatus[] = [];
  // Saved forms render default HTTP controls before profile hydration.
  // Read the selected mode; never change it merely to make verification pass.
  const hydrated = await page.waitForFunction(() => {
    const custom = document.querySelector<HTMLInputElement>('input[type="radio"][value="custom"]');
    const host = document.querySelector<HTMLInputElement>('input[placeholder="IP Address"]');
    return Boolean(custom?.checked && host?.value);
  }, undefined, { timeout: 15000 }).then(() => true).catch(() => false);
  if (!hydrated) {
    await logger.write({ action: actionPrefix, profile: profile.name, status: "unknown",
      message: "Saved custom proxy controls did not become ready for readback" });
    return "unknown";
  }
  const actualProtocol = await readSavedProxyProtocol(page);
  const summaryStatus: VerificationStatus = actualProtocol === null ? "unknown"
    : actualProtocol === profile.proxy.type ? "success" : "failed";
  statuses.push(summaryStatus);
  await logger.write({
    action: `${actionPrefix}:type`,
    profile: profile.name,
    status: summaryStatus,
    message: summaryStatus === "success"
      ? `${profile.proxy.type} persisted`
      : summaryStatus === "failed"
        ? "Proxy protocol did not match"
        : "Proxy protocol could not be read back"
  });

  for (const [field, placeholder, expected] of [
    ["host", placeholders.proxyHost, profile.proxy.host],
    ["port", placeholders.proxyPort, String(profile.proxy.port)],
    ["username", placeholders.proxyUsername, profile.proxy.username]
  ] as const) {
    if (!expected) continue;
    const status = await verifyTextInput(page, placeholder, expected);
    statuses.push(status);
    await logger.write({
      action: `${actionPrefix}:${field}`,
      profile: profile.name,
      status,
      message: status === "success"
        ? `Proxy ${field} persisted`
        : `Proxy ${field} could not be verified`
    });
  }

  const password = page.getByPlaceholder(placeholders.proxyPassword).first();
  const passwordPresent = await password.isVisible().catch(() => false);
  let passwordStatus: VerificationStatus = "unknown";
  if (passwordPresent && profile.proxy.password) {
    const actual = await password.inputValue().catch(() => "");
    passwordStatus = actual === profile.proxy.password ? "success" : /^[*•]+$/.test(actual) ? "unknown" : "failed";
  }
  if (profile.proxy.password) statuses.push(passwordStatus);
  await logger.write({
    action: `${actionPrefix}:password`,
    profile: profile.name,
    status: passwordStatus,
    message: passwordStatus === "success"
      ? "Proxy password persisted"
      : passwordPresent
        ? "Proxy password field is present or masked"
        : "Proxy password field could not be detected"
  });

  return combinedStatus(statuses);
}
