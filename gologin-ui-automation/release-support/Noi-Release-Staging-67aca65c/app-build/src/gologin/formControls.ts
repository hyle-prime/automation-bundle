import type { Locator, Page } from "playwright";

export async function visibleFirst(locator: Locator): Promise<Locator | null> {
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    const item = locator.nth(index);
    if (await item.isVisible().catch(() => false)) return item;
  }
  return null;
}

export async function controlNearText(page: Page, label: string, selector = "input,textarea"): Promise<Locator | null> {
  const labels = page.getByText(label, { exact: true });
  const count = await labels.count();
  for (let index = 0; index < count; index += 1) {
    const source = labels.nth(index);
    if (!(await source.isVisible().catch(() => false))) continue;
    const nested = source.locator(`xpath=ancestor::div[.//${selector.replace(",", " or .//")}][1]`).locator(selector);
    const candidate = await visibleFirst(nested);
    if (candidate) return candidate;
    const following = source.locator(`xpath=following::*[self::input or self::textarea][1]`);
    if (await following.isVisible().catch(() => false)) return following;
  }
  return null;
}

export async function chooseTextOption(page: Page, label: string, value: string): Promise<boolean> {
  const control = await controlNearText(page, label, "input");
  if (!control) return false;
  const selector = control.locator(
    'xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " ant-select-selector ")][1]'
  );
  if (await selector.isVisible().catch(() => false)) await selector.click();
  else await control.click();
  const option = page.getByText(value, { exact: true }).last();
  if (!(await option.isVisible().catch(() => false))) return false;
  await option.click();
  return true;
}

export async function chooseSearchOption(
  page: Page,
  control: Locator,
  value: string
): Promise<boolean> {
  const selector = control.locator(
    'xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " ant-select-selector ")][1]'
  );
  if (!(await selector.isVisible().catch(() => false))) return false;
  await selector.click();
  await control.fill(value);
  const found = await page.waitForFunction(
    (target) =>
      [...document.querySelectorAll('[role="option"]')].some(
        (item) => item.textContent?.trim() === target
      ),
    value
  ).then(() => true).catch(() => false);
  if (!found) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return false;
  }
  await control.press("Enter");
  const selected = (await selector.innerText()).trim();
  return selected === value || selected.startsWith(`${value} `);
}

export async function fillIfVisible(locator: Locator, value: string): Promise<boolean> {
  const target = await visibleFirst(locator);
  if (!target) return false;
  if (await target.inputValue() !== value) {
    await target.fill(value);
    await target.press("Tab").catch(() => undefined);
  }
  return true;
}

export async function chooseRadioNearText(page: Page, label: string, value: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const source = page.getByText(label, { exact: true }).first();
    if (!(await source.isVisible().catch(() => false))) return false;
    const group = source.locator('xpath=ancestor::div[.//input[@type="radio"]][1]');
    const radio = group.locator(`input[type="radio"][value="${value}"]`).first();
    if (!(await radio.count())) return false;
    if (await radio.isChecked().catch(() => false)) return true;
    const labelControl = radio.locator("xpath=ancestor::label[1]");
    try {
      if (await labelControl.isVisible().catch(() => false)) {
        await labelControl.click({ timeout: 3000 });
      } else {
        await radio.click({ force: true, timeout: 3000 });
      }
    } catch {
      await radio.click({ force: true, timeout: 3000 }).catch(() => undefined);
    }
    if (await radio.isChecked().catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
}

export async function verifyRadioNearText(
  page: Page,
  label: string,
  value: string
): Promise<boolean | null> {
  const labels = page.getByText(label, { exact: true });
  const count = await labels.count();
  for (let index = 0; index < count; index += 1) {
    const source = labels.nth(index);
    if (!(await source.isVisible().catch(() => false))) continue;
    const group = source.locator('xpath=ancestor::div[.//input[@type="radio"]][1]');
    const radio = group.locator(`input[type="radio"][value="${value}"]`);
    if (!(await radio.count())) return null;
    return radio.isChecked();
  }
  return null;
}
