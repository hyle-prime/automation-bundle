import type { Locator, Page } from "playwright";
import type { AdvancedConfig } from "../config/schema.js";
import type { Logger } from "../utils/logger.js";
import type { VerificationStatus } from "./verifier.js";

export class RequiredProfileCreationFieldError extends Error {
  readonly batchFatal = true;
  constructor(message: string, readonly code: "PROFILE_CREATION_REQUIRED_FIELD_UNAVAILABLE" | "PROFILE_CREATION_REQUIRED_FIELD_MISMATCH") {
    super(message);
    this.name = "RequiredProfileCreationFieldError";
  }
}

/** Current GoLogin DOM uses adjacent exact labels and Ant controls. Never pick
 * first/last to conceal multiple matching controls or force a hidden input. */
export async function uniqueVisibleControl(locator: Locator): Promise<Locator | null> {
  const visible: Locator[] = [];
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible()) visible.push(candidate);
  }
  return visible.length === 1 ? visible[0]! : null;
}

// Scope the one-read lookup to ordinary settings on the new-profile form.
const fastCreationLabels = new Set([
  "Start URL", "Enable Local Storage", "Enable Extension storage",
  "Enable browser bookmark saving", "Enable browser history saving", "Enable password saving",
  "Enable Google services", "Enable System Extensions", "Enable potentially vulnerable plugins"
]);

async function nearLabel(page: Page, label: string, predicate: string, selector: string): Promise<Locator | null> {
  const labels = page.getByText(label, { exact: true });
  if (fastCreationLabels.has(label) && /#\/newProfile(?:[/?]|$)/.test(page.url())) {
    // Both uniqueness conditions stay on the live locator, including after a re-render.
    // A hidden second control is still ambiguous, so filter visibility only at the end.
    const body = page.locator("body").filter({ hasNot: labels.filter({ visible: true }).nth(1) });
    const section = body.getByText(label, { exact: true }).filter({ visible: true })
      .locator(`xpath=ancestor::div[${predicate}][1]`)
      .filter({ hasNot: page.locator(selector).nth(1) });
    const candidate = section.locator(selector).filter({ visible: true });
    if (await candidate.count() === 1) return candidate;
    // Duplicate headings may include one broad, invalid scope and one valid scope.
    // Preserve the established disambiguation for that case, and every other miss.
  }
  const candidates: Locator[] = [];
  const labelCount = await labels.count();
  for (let index = 0; index < labelCount; index += 1) {
    const source = labels.nth(index);
    if (!(await source.isVisible())) continue;
    const section = source.locator(`xpath=ancestor::div[${predicate}][1]`);
    // A heading sharing the toggle label has a broad ancestor with many
    // switches; it cannot satisfy the unique local-control requirement.
    const local = section.locator(selector);
    if (await local.count() !== 1) continue;
    // The local scope was counted above. Avoid counting it twice more through
    // uniqueVisibleControl; the locator still resolves afresh when used.
    const candidate = local.nth(0);
    if (await candidate.isVisible()) candidates.push(candidate);
  }
  return candidates.length === 1 ? candidates[0]! : null;
}

export async function readSwitchControl(control: Locator | null): Promise<boolean | null> {
  if (!control) return null;
  const value = await control.getAttribute("aria-checked");
  return value === "true" ? true : value === "false" ? false : null;
}

export async function setSwitchControl(control: Locator | null, desired: boolean): Promise<VerificationStatus> {
  const current = await readSwitchControl(control);
  if (current === null || !control || !(await control.isEnabled())) return "unknown";
  if (current === desired) return "success";
  await clickReadyPolicyControl(control, { switchState: current });
  await waitForControlValue(control, "aria-checked", String(desired));
  const readback = await readSwitchControl(control);
  return readback === null ? "unknown" : readback === desired ? "success" : "failed";
}

export async function switchNearLabel(page: Page, label: string): Promise<Locator | null> {
  return nearLabel(page, label, './/*[@role="switch"]', '[role="switch"]');
}

export async function readRadioNearLabel(page: Page, label: string, value: string): Promise<VerificationStatus> {
  const source = await uniqueVisibleControl(page.getByText(label, { exact: true }));
  if (!source) return "unknown";
  const group = source.locator('xpath=ancestor::div[.//input[@type="radio"]][1]');
  const radio = group.locator(`input[type="radio"][value="${value}"]`);
  if (await radio.count() !== 1) return "unknown";
  return await radio.isChecked() ? "success" : "failed";
}

export async function setRadioNearLabel(page: Page, label: string, value: string): Promise<VerificationStatus> {
  const source = await uniqueVisibleControl(page.getByText(label, { exact: true }));
  if (!source) return "unknown";
  const group = source.locator('xpath=ancestor::div[.//input[@type="radio"]][1]');
  const radio = group.locator(`input[type="radio"][value="${value}"]`);
  if (await radio.count() !== 1 || !(await radio.isEnabled())) return "unknown";
  if (await radio.isChecked()) return "success";
  const wrapper = await uniqueVisibleControl(radio.locator("xpath=ancestor::label[1]"));
  if (!wrapper) return "unknown";
  await clickReadyPolicyControl(wrapper);
  await waitForControlValue(radio, "checked", "true");
  return readRadioNearLabel(page, label, value);
}

async function selectNearLabel(page: Page, label: string): Promise<Locator | null> {
  return nearLabel(page, label, './/input[@role="combobox"]', '.ant-select');
}

export async function readSelectNearLabel(page: Page, label: string, expected: string): Promise<VerificationStatus> {
  const select = await selectNearLabel(page, label);
  if (!select) return "unknown";
  return readSelectedOption(select, expected);
}

async function readSelectedOption(select: Locator, expected: string): Promise<VerificationStatus> {
  const item = await uniqueVisibleControl(select.locator('.ant-select-selection-item'));
  if (!item) return "unknown";
  const selected = (await item.getAttribute("title")) ?? (await item.innerText()).trim();
  return selected === expected ? "success" : "failed";
}

export async function setSelectNearLabel(page: Page, label: string, value: string, searchText?: string): Promise<VerificationStatus> {
  const select = await selectNearLabel(page, label);
  if (!select || await select.getAttribute("aria-disabled") === "true") return "unknown";
  if (await readSelectedOption(select, value) === "success") return "success";
  await clickReadyPolicyControl(select);
  const dropdowns = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
  await dropdowns.waitFor({ state: "visible", timeout: 3000 }).catch(() => undefined);
  const dropdown = await uniqueVisibleControl(dropdowns);
  if (!dropdown) { await page.keyboard.press("Escape"); return "unknown"; }
  const options = dropdown.locator('.ant-select-item-option');
  const matching = options.filter({ hasText: new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) });
  let option = await uniqueVisibleControl(matching);
  // When a separate search term is supplied, search immediately instead of
  // waiting for a virtualized option that is not mounted yet.
  if (!option && searchText === undefined) {
    await matching.waitFor({ state: "visible", timeout: 3000 }).catch(() => undefined);
    option = await uniqueVisibleControl(matching);
  }
  if (!option) {
    // Searchable IANA/GPU selectors may virtualize options until entered.
    const search = await uniqueVisibleControl(select.locator('input[role="combobox"]'));
    if (search && await search.getAttribute("readonly") === null) {
      await search.fill(searchText ?? value);
      await matching.waitFor({ state: "visible", timeout: 3000 }).catch(() => undefined);
      option = await uniqueVisibleControl(matching);
    }
  }
  if (!option) option = await findVirtualizedSelectOption(dropdown, value, await uniqueVisibleControl(select.locator('input[role="combobox"]')));
  if (!option) {
    await page.keyboard.press("Escape");
    return "unknown";
  }
  await clickReadyPolicyControl(option);
  await waitForControlValue(select, "selection", value);
  return readSelectNearLabel(page, label, value);
}

/** Navigate the observed Ant virtualized option list with its focused
 * combobox. This never scrolls GoLogin or its profile table programmatically. */
export async function findVirtualizedSelectOption(dropdown: Locator, value: string, combobox: Locator | null): Promise<Locator | null> {
  if (!combobox) return null;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matching = dropdown.locator('.ant-select-item-option').filter({ hasText: new RegExp(`^${escaped}$`) });
  await combobox.press("Home");
  const deadline = Date.now() + 5000;
  let lastActive = "";
  let unchanged = 0;
  for (let step = 0; step < 64 && Date.now() < deadline; step += 1) {
    await waitForRendererFrames(combobox);
    const option = await uniqueVisibleControl(matching);
    if (option) return option;
    const active = await uniqueVisibleControl(dropdown.locator('.ant-select-item-option-active'));
    const activeValue = active ? (await active.getAttribute("title")) ?? await active.innerText() : "";
    unchanged = activeValue && activeValue === lastActive ? unchanged + 1 : 0;
    if (unchanged >= 2) return null;
    lastActive = activeValue;
    await combobox.press("ArrowDown");
  }
  return null;
}

async function waitForRendererFrames(control: Locator): Promise<void> {
  await control.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

/** Use the verified hit target directly when exposed. A native switch in a
 * clipped scrolling panel can also be activated by its keyboard control. */
export async function clickReadyPolicyControl(
  control: Locator,
  { switchState, timeout, signal }: { switchState?: boolean; timeout?: number; signal?: AbortSignal } = {}
): Promise<void> {
  signal?.throwIfAborted();
  const ready = await control.evaluate((element, expectedSwitchState) => {
    const item = element as HTMLElement;
    if (!item.isConnected || item.matches(":disabled") || item.closest('[inert], [aria-hidden="true"], [aria-disabled="true"]')) return false;
    if (expectedSwitchState !== undefined && item.getAttribute("aria-checked") !== String(expectedSwitchState)) return false;
    const style = getComputedStyle(item);
    if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none") return false;
    const rect = item.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (rect.width <= 0 || rect.height <= 0 || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    const hit = document.elementFromPoint(x, y);
    return !!hit && (hit === item || item.contains(hit));
  }, switchState, { timeout });
  signal?.throwIfAborted();
  if (ready === false && switchState !== undefined) {
    if (await pressClippedSwitch(control, switchState)) return;
    // Read again before falling back to click. The model may have hydrated
    // while the keyboard target was being checked.
    if (await readSwitchControl(control) !== switchState) return;
  }
  signal?.throwIfAborted();
  await control.click({ ...(ready === true ? { force: true } : {}), timeout });
}

/** Native Space activation avoids scrolling and frame waits for switches
 * clipped by a settings panel. The handle binds the exact inspected button. */
async function pressClippedSwitch(control: Locator, current: boolean): Promise<boolean> {
  const inspected = await control.evaluateHandle((element, expected) => {
    if (!(element instanceof HTMLButtonElement) || !element.isConnected
      || !element.matches('button[type="button"][role="switch"]') || element.tabIndex < 0
      || element.matches(":disabled") || element.closest('[inert], [aria-hidden="true"], [aria-disabled="true"]')
      || element.getAttribute("aria-checked") !== expected) return null;
    const style = getComputedStyle(element);
    if (style.visibility !== "visible" || style.pointerEvents === "none") return null;

    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    let clippedPanel: HTMLElement | null = null;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const parentStyle = getComputedStyle(parent);
      const bounds = parent.getBoundingClientRect();
      const left = bounds.left + parent.clientLeft;
      const top = bounds.top + parent.clientTop;
      const outsideX = x < left || x >= left + parent.clientWidth;
      const outsideY = y < top || y >= top + parent.clientHeight;
      // A collapsed/hidden ancestor is not a usable scrolling panel.
      if ((outsideX && /^(hidden|clip)$/.test(parentStyle.overflowX))
        || (outsideY && /^(hidden|clip)$/.test(parentStyle.overflowY))) return null;
      if ((outsideX && /^(auto|scroll)$/.test(parentStyle.overflowX) && parent.scrollWidth > parent.clientWidth)
        || (outsideY && /^(auto|scroll)$/.test(parentStyle.overflowY) && parent.scrollHeight > parent.clientHeight)) {
        clippedPanel = parent;
        break;
      }
    }
    if (!clippedPanel) return null;

    // The panel must itself be exposed. An unrelated modal, popup or covering
    // surface should still block activation even though the switch is clipped.
    const panel = clippedPanel.getBoundingClientRect();
    const left = Math.max(0, panel.left), right = Math.min(innerWidth, panel.right);
    const top = Math.max(0, panel.top), bottom = Math.min(innerHeight, panel.bottom);
    if (left >= right || top >= bottom) return null;
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    if (!hit || !clippedPanel.contains(hit)) return null;
    for (const overlay of document.querySelectorAll('[aria-modal="true"], dialog[open], .ant-modal-wrap, .ant-drawer-mask, .ant-select-dropdown:not(.ant-select-dropdown-hidden)')) {
      if (overlay.contains(element)) continue;
      const overlayStyle = getComputedStyle(overlay);
      if (overlay.getClientRects().length && overlayStyle.visibility === "visible") return null;
    }
    element.focus({ preventScroll: true });
    return element.isConnected && document.activeElement === element && element.getAttribute("aria-checked") === expected
      ? element : null;
  }, String(current));
  try {
    const button = inspected.asElement();
    if (!button) return false;
    await button.press("Space", { timeout: 1500 });
    return true;
  } finally {
    await inspected.dispose();
  }
}

/** Poll committed values with timers: requestAnimationFrame is throttled in
 * background Electron windows and is not evidence that a setting was saved. */
async function waitForControlValue(control: Locator, kind: string, expected: string): Promise<void> {
  await control.evaluate(async (element, target) => {
    const deadline = Date.now() + 1500;
    while (element.isConnected && Date.now() < deadline) {
      const matches = target.kind === "checked"
        ? (element as HTMLInputElement).checked === (target.expected === "true")
        : target.kind === "selection"
          ? Array.from(element.querySelectorAll(".ant-select-selection-item"))
            .some(item => (item.getAttribute("title") ?? item.textContent?.trim()) === target.expected)
          : element.getAttribute(target.kind) === target.expected;
      if (matches) return;
      await new Promise<void>(resolve => setTimeout(resolve, 20));
    }
  }, { kind, expected });
}

export async function readInputControl(control: Locator | null, expected: string): Promise<VerificationStatus> {
  if (!control) return "unknown";
  return await control.inputValue() === expected ? "success" : "failed";
}

export async function setInputControl(control: Locator | null, value: string): Promise<VerificationStatus> {
  if (!control || !(await control.isEnabled())) return "unknown";
  if (await control.inputValue() === value) return "success";
  await control.fill(value);
  await control.press("Tab");
  return readInputControl(control, value);
}

export async function inputNearLabel(page: Page, label: string): Promise<Locator | null> {
  return nearLabel(page, label, './/input[not(@role="combobox")]', 'input:not([role="combobox"])');
}

export function enforceRequiredControl(field: string, status: VerificationStatus): void {
  if (status === "success") return;
  throw new RequiredProfileCreationFieldError(
    `Required ${field} ${status === "failed" ? "did not match" : "was unavailable or ambiguous"} before profile creation.`,
    status === "failed" ? "PROFILE_CREATION_REQUIRED_FIELD_MISMATCH" : "PROFILE_CREATION_REQUIRED_FIELD_UNAVAILABLE"
  );
}

async function recordControl(logger: Logger, name: string, field: string, status: VerificationStatus, required: boolean): Promise<void> {
  await logger.write({ action: `advanced:${field}`, profile: name, status, message: status === "success" ? "Desired value matches; saved-settings readback pending" : "Control unavailable, ambiguous, or mismatched" });
  if (required) enforceRequiredControl(field, status);
}

const switchFields = [
  ["doNotTrack", "DoNotTrack"], ["fontMasking", "Enable fonts list masking"],
  ["mediaDeviceMasking", "Mask Media Devices"], ["localStorage", "Enable Local Storage"],
  ["extensionStorage", "Enable Extension storage"],
  ["potentiallyVulnerablePlugins", "Enable potentially vulnerable plugins"],
  ["googleServices", "Enable Google services"], ["bookmarkSaving", "Enable browser bookmark saving"],
  ["historySaving", "Enable browser history saving"], ["passwordSaving", "Enable password saving"],
  ["systemExtensions", "Enable System Extensions"]
] as const;

const radioFields = [
  ["canvas", "Canvas"], ["clientRects", "Client Rects"], ["audioContext", "Audio Context"],
  ["webglImage", "WebGL Image"], ["webglMetadata", "WebGL Metadata"], ["webrtc", "WebRTC"]
] as const;

export function radioValue(field: string, value: string): string {
  if (field === "webrtc") {
    if (value === "real") enforceRequiredControl("webrtc real mode (unsupported)", "unknown");
    return value === "off" ? "false" : "true";
  }
  return field === "webglMetadata" && value === "real" ? "off" : value;
}

/** GoLogin exposes installed major-version choices as Chrome N. */
export function orbitaOptionLabel(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  const value = version.trim();
  return /^\d+$/.test(value) ? `Chrome ${value}` : value;
}

export async function applyAdvancedPolicyControls(page: Page, name: string, advanced: AdvancedConfig, logger: Logger, required: boolean): Promise<void> {
  // GoLogin 4.22.2.17 exposes no IndexedDB control. An explicit requirement
  // cannot silently succeed or be implemented through an invented selector.
  if (advanced.indexedDb !== undefined) await recordControl(logger, name, "indexedDb (unsupported)", "unknown", required);
  for (const [field, label] of switchFields) {
    const value = advanced[field];
    if (value === undefined) continue;
    await recordControl(logger, name, field, await setSwitchControl(await switchNearLabel(page, label), value), required);
  }
  const languageBasedOnIp = advanced.languageBasedOnIp ?? (advanced.language || advanced.acceptLanguage ? false : undefined);
  if (languageBasedOnIp !== undefined) {
    await recordControl(logger, name, "languageBasedOnIp", await setSwitchControl(await switchNearLabel(page, "Languages"), languageBasedOnIp), required);
  }
  const language = advanced.language ?? advanced.acceptLanguage;
  if (language !== undefined && languageBasedOnIp !== true) await recordControl(logger, name, "language", await setInputControl(await uniqueVisibleControl(page.getByPlaceholder("Accept language")), language), required);
  for (const [field, label] of radioFields) {
    const value = advanced[field];
    if (value === undefined) continue;
    await recordControl(logger, name, field, await setRadioNearLabel(page, label, radioValue(field, value)), required);
  }
  for (const [field, label, value] of [
    ["resolution", "Screen Resolution", advanced.resolution], ["cpuThreads", "CPU Threads", advanced.cpuThreads?.toString()],
    ["ramGb", "RAM", advanced.ramGb?.toString()], ["orbitaVersion", "Orbita version", orbitaOptionLabel(advanced.orbitaVersion)],
    ["webglVendor", "WebGL Vendor", advanced.webglVendor], ["webglRenderer", "WebGL Renderer", advanced.webglRenderer]
  ] as const) {
    if (value !== undefined) await recordControl(logger, name, field, await setSelectNearLabel(page, label, value), required);
  }
  for (const [field, label] of [["videoInputs", "Video Inputs"], ["audioInputs", "Audio Inputs"], ["audioOutputs", "Audio Outputs"]] as const) {
    const value = advanced[field];
    if (value !== undefined) await recordControl(logger, name, field, await setInputControl(await inputNearLabel(page, label), String(value)), required);
  }
}

export async function verifyAdvancedPolicyControls(page: Page, advanced: AdvancedConfig, logger?: Logger, name?: string): Promise<VerificationStatus[]> {
  const statuses: VerificationStatus[] = [];
  const record = async (field: string, status: VerificationStatus) => {
    statuses.push(status);
    if (logger) await logger.write({ action: `advanced:verify:${field}`, profile: name, status, message: status === "success" ? "Setting matches during readback" : "Setting mismatched, unavailable, or ambiguous during readback" });
  };
  if (advanced.indexedDb !== undefined) await record("indexedDb (unsupported)", "unknown");
  for (const [field, label] of switchFields) {
    const expected = advanced[field];
    if (expected === undefined) continue;
    const actual = await readSwitchControl(await switchNearLabel(page, label));
    await record(field, actual === null ? "unknown" : actual === expected ? "success" : "failed");
  }
  const languageBasedOnIp = advanced.languageBasedOnIp ?? (advanced.language || advanced.acceptLanguage ? false : undefined);
  if (languageBasedOnIp !== undefined) {
    const actual = await readSwitchControl(await switchNearLabel(page, "Languages"));
    await record("languageBasedOnIp", actual === null ? "unknown" : actual === languageBasedOnIp ? "success" : "failed");
  }
  const language = advanced.language ?? advanced.acceptLanguage;
  if (language !== undefined && languageBasedOnIp !== true) await record("language", await readInputControl(await uniqueVisibleControl(page.getByPlaceholder("Accept language")), language));
  for (const [field, label] of radioFields) {
    const expected = advanced[field];
    if (expected !== undefined) await record(field, await readRadioNearLabel(page, label, radioValue(field, expected)));
  }
  for (const [field, label, expected] of [
    ["resolution", "Screen Resolution", advanced.resolution], ["cpuThreads", "CPU Threads", advanced.cpuThreads?.toString()], ["ramGb", "RAM", advanced.ramGb?.toString()],
    ["orbitaVersion", "Orbita version", orbitaOptionLabel(advanced.orbitaVersion)], ["webglVendor", "WebGL Vendor", advanced.webglVendor], ["webglRenderer", "WebGL Renderer", advanced.webglRenderer]
  ] as const) {
    if (expected !== undefined) await record(field, await readSelectNearLabel(page, label, expected));
  }
  for (const [field, label] of [["videoInputs", "Video Inputs"], ["audioInputs", "Audio Inputs"], ["audioOutputs", "Audio Outputs"]] as const) {
    const expected = advanced[field];
    if (expected !== undefined) await record(field, await readInputControl(await inputNearLabel(page, label), String(expected)));
  }
  return statuses;
}

export async function openPolicyTab(page: Page, name: string): Promise<boolean> {
  const tab = await uniqueVisibleControl(page.getByRole("tab", { name, exact: true }));
  if (!tab) return false;
  if (await tab.getAttribute("aria-selected") === "true") return true;
  await clickReadyPolicyControl(tab);
  const selected = await page.waitForFunction((target) => Array.from(document.querySelectorAll('[role="tab"]'))
    .some((element) => element.textContent?.trim() === target && element.getAttribute("aria-selected") === "true"), name, { timeout: 3000 })
    .then(() => true).catch(() => false);
  return selected;
}

async function optionRadio(page: Page, label: string, value: string): Promise<Locator | null> {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wrapper = await uniqueVisibleControl(page.locator("label").filter({ hasText: new RegExp(`^${escaped}$`) }));
  if (!wrapper) return null;
  const radio = wrapper.locator(`input[type="radio"][value="${value}"]`);
  return await radio.count() === 1 ? radio : null;
}

async function setOptionRadio(page: Page, label: string, value: string): Promise<VerificationStatus> {
  const radio = await optionRadio(page, label, value);
  if (!radio || !(await radio.isEnabled())) return "unknown";
  if (await radio.isChecked()) return "success";
  const wrapper = radio.locator("xpath=ancestor::label[1]");
  await clickReadyPolicyControl(wrapper);
  await waitForControlValue(radio, "checked", "true");
  return await radio.isChecked() ? "success" : "failed";
}

// GoLogin hides dependent location fields when Block is chosen. Its profile
// summary can be inspected later when an explicit settings readback is requested.
async function readGeolocationBlock(page: Page): Promise<VerificationStatus> {
  const summaries = page.getByText(/^Geolocation:\s*block$/i);
  const summary = await uniqueVisibleControl(summaries);
  if (summary) return "success";
  const radio = await optionRadio(page, "Block", "block");
  if (!radio) return "unknown";
  return radio.isChecked({ timeout: 1000 }).then(checked => checked ? "success" : "failed").catch(() => "unknown" as const);
}

async function setGeolocationBlock(page: Page): Promise<VerificationStatus> {
  const radio = await optionRadio(page, "Block", "block");
  if (!radio || !(await radio.isEnabled())) return "unknown";
  await clickReadyPolicyControl(radio.locator("xpath=ancestor::label[1]"));
  return "success"; // Click dispatched; this is not saved-setting verification.
}

async function readOptionRadio(page: Page, label: string, value: string): Promise<VerificationStatus> {
  const radio = await optionRadio(page, label, value);
  if (!radio) return "unknown";
  // Reopening an update route renders default radios before the saved model
  // hydrates. Wait read-only for the requested state, never click during QA.
  await radio.evaluate(async (element) => {
    const deadline = Date.now() + 4000;
    while (!(element as HTMLInputElement).checked && element.isConnected && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  });
  return await radio.isChecked() ? "success" : "failed";
}

const osValues = { Windows: "win", "Windows 10": "win", "Windows 11": "win11", "Mac Intel": "mac", "Mac ARM": "macArm", Linux: "lin", Android: "android" } as const;
export async function setProfileOperatingSystem(page: Page, os: keyof typeof osValues): Promise<void> {
  enforceRequiredControl("Overview tab", await openPolicyTab(page, "Overview") ? "success" : "unknown");
  enforceRequiredControl("operatingSystem", await setOptionRadio(page, os === "Windows" ? "Windows 10" : os, osValues[os]));
}
export async function verifyProfileOperatingSystem(page: Page, os: keyof typeof osValues): Promise<VerificationStatus> {
  if (!(await openPolicyTab(page, "Overview"))) return "unknown";
  // Saved-model readback retains its hydration gate; creation does not need
  // this extra renderer-frame wait after every tab or setting change.
  const tab = await uniqueVisibleControl(page.getByRole("tab", { name: "Overview", exact: true }));
  if (tab) await waitForRendererFrames(tab);
  // Saved edit uses Windows for win; Create uses Windows 10.
  return readOptionRadio(page, os === "Windows" || os === "Windows 10" ? "Windows" : os, osValues[os]);
}

// The GoLogin option displays an offset, while the configuration stores IANA names.
export function timezoneOptionLabel(value: string): string {
  return value === "Asia/Bangkok" ? "Asia/Bangkok (+07:00)" : value;
}

export async function readGeolocationAccuracy(page: Page, expected: number): Promise<VerificationStatus> {
  // Only the text shown in the supplied GoLogin UI has been observed. Do not
  // move an unverified slider; reject creation if the required value differs.
  const label = await uniqueVisibleControl(page.getByText(/^Accuracy \(meters\)\s*\d+(?:\.\d+)?$/, { exact: false }));
  if (!label) return "unknown";
  const match = (await label.innerText()).trim().match(/^Accuracy \(meters\)\s*(\d+(?:\.\d+)?)$/);
  return !match ? "unknown" : Number(match[1]) === expected ? "success" : "failed";
}

export async function applyLocationPolicyControls(page: Page, name: string, advanced: AdvancedConfig, logger: Logger): Promise<void> {
  if (advanced.timezone !== undefined) {
    enforceRequiredControl("Timezone tab", await openPolicyTab(page, "Timezone") ? "success" : "unknown");
    const basedOnIp = /^(auto|proxy|based-on-ip)$/i.test(advanced.timezone);
    await recordControl(logger, name, "timezoneBasedOnIp", await setSwitchControl(await switchNearLabel(page, "Fill timezone based on the external IP"), basedOnIp), true);
    if (!basedOnIp) await recordControl(logger, name, "timezone", await setSelectNearLabel(page, "Fill timezone based on the external IP", timezoneOptionLabel(advanced.timezone), advanced.timezone === "Asia/Bangkok" ? advanced.timezone : undefined), true);
  }
  if (advanced.geolocation !== undefined || advanced.geolocationBasedOnIp !== undefined || advanced.geolocationLatitude !== undefined || advanced.geolocationLongitude !== undefined || advanced.geolocationAccuracy !== undefined) {
    enforceRequiredControl("Geolocation tab", await openPolicyTab(page, "Geolocation") ? "success" : "unknown");
    if (advanced.geolocation !== undefined) {
      const label = advanced.geolocation[0]!.toUpperCase() + advanced.geolocation.slice(1);
      const status = advanced.geolocation === "block" ? await setGeolocationBlock(page) : await setOptionRadio(page, label, advanced.geolocation);
      if (advanced.geolocation === "block") {
        await logger.write({ action: "advanced:geolocation", profile: name, status,
          message: status === "success" ? "Block click dispatched; saved-setting readback was not performed" : "Block control unavailable or ambiguous" });
        enforceRequiredControl("geolocation", status);
      } else await recordControl(logger, name, "geolocation", status, true);
    }
    if (advanced.geolocation === "block") return;
    if (advanced.geolocationBasedOnIp !== undefined) await recordControl(logger, name, "geolocationBasedOnIp", await setSwitchControl(await switchNearLabel(page, "Fill geolocation based on the external IP"), advanced.geolocationBasedOnIp), true);
    for (const [field, label, value] of [["geolocationLatitude", "Latitude", advanced.geolocationLatitude], ["geolocationLongitude", "Longitude", advanced.geolocationLongitude]] as const) {
      if (value !== undefined) await recordControl(logger, name, field, await setInputControl(await inputNearLabel(page, label), String(value)), true);
    }
    if (advanced.geolocationAccuracy !== undefined) await recordControl(logger, name, "geolocationAccuracy", await readGeolocationAccuracy(page, advanced.geolocationAccuracy), true);
  }
}

export async function verifyLocationPolicyControls(page: Page, advanced: AdvancedConfig, logger?: Logger, name?: string): Promise<VerificationStatus[]> {
  const statuses: VerificationStatus[] = [];
  const record = async (field: string, status: VerificationStatus) => {
    statuses.push(status);
    if (logger) await logger.write({ action: `advanced:verify:${field}`, profile: name, status, message: status === "success" ? "Setting matches during readback" : "Setting mismatched, unavailable, or ambiguous during readback" });
  };
  if (advanced.timezone !== undefined) {
    if (!(await openPolicyTab(page, "Timezone"))) await record("timezone", "unknown");
    else {
      const expected = /^(auto|proxy|based-on-ip)$/i.test(advanced.timezone);
      const actual = await readSwitchControl(await switchNearLabel(page, "Fill timezone based on the external IP"));
      await record("timezoneBasedOnIp", actual === null ? "unknown" : actual === expected ? "success" : "failed");
      if (!expected) await record("timezone", await readSelectNearLabel(page, "Fill timezone based on the external IP", timezoneOptionLabel(advanced.timezone)));
    }
  }
  if (advanced.geolocation !== undefined || advanced.geolocationBasedOnIp !== undefined || advanced.geolocationLatitude !== undefined || advanced.geolocationLongitude !== undefined || advanced.geolocationAccuracy !== undefined) {
    if (!(await openPolicyTab(page, "Geolocation"))) await record("geolocation", "unknown");
    else {
      if (advanced.geolocation !== undefined) await record("geolocation", advanced.geolocation === "block"
        ? await readGeolocationBlock(page) : await readOptionRadio(page, advanced.geolocation[0]!.toUpperCase() + advanced.geolocation.slice(1), advanced.geolocation));
      if (advanced.geolocation === "block") return statuses;
      if (advanced.geolocationBasedOnIp !== undefined) {
        const actual = await readSwitchControl(await switchNearLabel(page, "Fill geolocation based on the external IP"));
        await record("geolocationBasedOnIp", actual === null ? "unknown" : actual === advanced.geolocationBasedOnIp ? "success" : "failed");
      }
      for (const [field, label, value] of [["geolocationLatitude", "Latitude", advanced.geolocationLatitude], ["geolocationLongitude", "Longitude", advanced.geolocationLongitude]] as const) {
        if (value !== undefined) await record(field, await readInputControl(await inputNearLabel(page, label), String(value)));
      }
      if (advanced.geolocationAccuracy !== undefined) await record("geolocationAccuracy", await readGeolocationAccuracy(page, advanced.geolocationAccuracy));
    }
  }
  return statuses;
}

/** Opening an edit route can show defaults before the requested saved profile
 * model is loaded. Identity must match before settings are judged. */
export async function verifySettingsIdentity(page: Page, name: string, expectedId?: string): Promise<VerificationStatus> {
  const routeId = page.url().match(/#\/update\/([^/?#]+)/)?.[1];
  if (!routeId || expectedId && routeId !== expectedId) return "unknown";
  const control = await inputNearLabel(page, "Browser Profile Name");
  if (!control) return "unknown";
  await control.evaluate(async (element, expected) => {
    const deadline = Date.now() + 5000;
    while ((element as HTMLInputElement).value !== expected && element.isConnected && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }, name);
  if (page.url().match(/#\/update\/([^/?#]+)/)?.[1] !== routeId) return "unknown";
  return await control.inputValue() === name ? "success" : "unknown";
}
