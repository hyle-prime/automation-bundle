import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page } from "playwright";
import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { AdvancedSchema } from "./config/schema.js";
import { applyLocationPolicyControls, verifyLocationPolicyControls, readGeolocationAccuracy, setSelectNearLabel, timezoneOptionLabel } from "./gologin/profilePolicyControls.js";
import type { Logger } from "./utils/logger.js";

const executablePath = [process.env.GLA_CANARY_CHROMIUM, chromium.executablePath(),
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"].find((path): path is string => Boolean(path && existsSync(path)));

test("manual coordinates are bounded and timezone maps to the observed option", () => {
  assert.equal(timezoneOptionLabel("Asia/Bangkok"), "Asia/Bangkok (+07:00)");
  assert.equal(timezoneOptionLabel("UTC"), "UTC");
  assert.equal(AdvancedSchema.safeParse({ geolocationLatitude: 13.7563, geolocationLongitude: 100.5018, geolocationAccuracy: 10 }).success, true);
  assert.equal(AdvancedSchema.safeParse({ geolocationLatitude: 91 }).success, false);
  assert.equal(AdvancedSchema.safeParse({ geolocationLongitude: -181 }).success, false);
  assert.equal(AdvancedSchema.safeParse({ geolocationAccuracy: -1 }).success, false);
});

test("accuracy requires exactly one visible, observed value", async () => {
  const makePage = (labels: string[]) => ({ getByText: () => ({
    count: async () => labels.length,
    nth: (index: number) => ({ isVisible: async () => true, innerText: async () => labels[index] }) as unknown as Locator
  }) }) as unknown as Page;
  assert.equal(await readGeolocationAccuracy(makePage(["Accuracy (meters) 10"]), 10), "success");
  assert.equal(await readGeolocationAccuracy(makePage(["Accuracy (meters) 20"]), 10), "failed");
  assert.equal(await readGeolocationAccuracy(makePage([]), 10), "unknown");
  assert.equal(await readGeolocationAccuracy(makePage(["Accuracy (meters) 10", "Accuracy (meters) 10"]), 10), "unknown");
});

test("Bangkok search uses IANA name and commits the exact offset option", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div><span>Fill timezone based on the external IP</span>
      <div class="ant-select"><span class="ant-select-selection-item" title="Other">Other</span>
      <input role="combobox"></div></div>
      <div class="ant-select-dropdown ant-select-dropdown-hidden" style="min-height:24px"><div class="ant-select-item-option" style="display:none">Asia/Bangkok (+07:00)</div></div>
      <script>
        const select = document.querySelector('.ant-select'), search = select.querySelector('input');
        const dropdown = document.querySelector('.ant-select-dropdown'), option = dropdown.firstElementChild;
        window.searches = [];
        select.addEventListener('click', () => dropdown.classList.remove('ant-select-dropdown-hidden'));
        search.addEventListener('input', () => { window.searches.push(search.value); option.style.display = search.value === 'Asia/Bangkok' ? 'block' : 'none'; });
        option.addEventListener('click', () => { const item = select.querySelector('.ant-select-selection-item'); item.title = item.textContent = option.textContent; dropdown.classList.add('ant-select-dropdown-hidden'); });
      </script>`);
    const result = await setSelectNearLabel(page, "Fill timezone based on the external IP", "Asia/Bangkok (+07:00)", "Asia/Bangkok");
    assert.equal(result, "success");
    assert.deepEqual(await page.evaluate(() => (window as unknown as { searches: string[] }).searches), ["Asia/Bangkok"]);
    assert.equal(await page.locator('.ant-select-selection-item').getAttribute('title'), 'Asia/Bangkok (+07:00)');
  } finally { await browser.close(); }
});

test("Block survives geolocation controls disappearing and verifies the exact summary", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button role="tab" aria-selected="true">Geolocation</button>
      <div id="options"><label><input type="radio" name="geo" value="prompt" checked>Prompt</label>
      <label><input type="radio" name="geo" value="block">Block</label></div>
      <div id="location-fields">Fill geolocation based on the external IP</div><div id="summary">Geolocation: prompt</div>
      <script>document.querySelector('[value=block]').addEventListener('change', () => {
        document.querySelector('#options').remove(); document.querySelector('#location-fields').remove();
        document.querySelector('#summary').textContent = 'Geolocation: block';
      });</script>`);
    const advanced = { geolocation: "block" as const, geolocationBasedOnIp: false,
      geolocationLatitude: 13.7563, geolocationLongitude: 100.5018, geolocationAccuracy: 10 };
    const logger = { write: async () => undefined } as unknown as Logger;
    await applyLocationPolicyControls(page, "fixture", advanced, logger);
    assert.equal(await page.locator('#summary').innerText(), 'Geolocation: block');
    assert.deepEqual(await verifyLocationPolicyControls(page, advanced), ["success"]);
  } finally { await browser.close(); }
});

test("Block creation proceeds after the click without waiting for a readback", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<button role="tab" aria-selected="true">Geolocation</button>
      <div id="options"><label><input type="radio" name="geo" value="block">Block</label></div>
      <div id="summary">Geolocation: pending</div><script>
        document.querySelector('[value=block]').addEventListener('change', () => document.querySelector('#options').remove());
      </script>`);
    const logger = { write: async () => undefined } as unknown as Logger;
    await applyLocationPolicyControls(page, "fixture", { geolocation: "block", geolocationBasedOnIp: false }, logger);
    assert.equal(await page.locator('#options').count(), 0);
    assert.equal(await page.locator('#summary').innerText(), 'Geolocation: pending');
  } finally { await browser.close(); }
});
