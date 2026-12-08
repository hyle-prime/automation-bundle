import assert from "node:assert/strict";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright";
import { createServer } from "vite";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/core/types.js";

const server = await createServer({ configFile: false, root: resolve("src/desktop/renderer"), plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", port: 0 } });
await server.listen();
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const fixtureSettings = { ...DEFAULT_RUNTIME_SETTINGS, browserProvider: "gpm", gpm: { ...DEFAULT_RUNTIME_SETTINGS.gpm, apiVersion: "v3", port: 19995 } };
  await page.addInitScript({ content: `(() => {
    const settings = ${JSON.stringify(fixtureSettings)};
    const state = window;
    state.gologin = {
      getSettings: async () => settings,
      saveSettings: async next => next,
      getFingerprintRegistry: async () => ({ entries: [] }),
      getAutoArrangeStatus: async () => ({ enabled: false, monitorActive: false, arranging: false, activeAutomaticArranges: 0 }),
      getRunningProfiles: async () => [],
      onJobEvent: () => () => {},
      testGpm: async () => ({ apiVersion: settings.gpm.apiVersion, port: settings.gpm.port, sender: "UI fixture", profiles: 0, groups: 0, groupOptions: [], chromiumVersions: ["142.0.7444.163"], helper: { installed: true, active: true }, checkedAt: new Date().toISOString() }),
      listRegistrationEmailServices: async () => ({ configured: false, source: "none", services: [] }),
      runJob: request => { state.captured = request; return new Promise(resolve => { state.finish = () => resolve({ status: "success", command: "quick-create", data: {} }); }); }
    };
  })();` });
  const address = server.httpServer!.address() as { port: number };
  await page.goto(`http://127.0.0.1:${address.port}`);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("heading", { name: "Quick Create", exact: true }).waitFor();
  await page.getByRole("radio", { name: /^GPM/ }).click();
  const os = page.getByRole("combobox", { name: "GPM operating system", exact: true });
  await os.waitFor();
  assert.equal(await os.inputValue(), "windows");
  await os.selectOption("macos");
  await page.getByRole("radio", { name: /^GoLogin/ }).click();
  assert.equal(await os.count(), 0);
  await page.getByRole("radio", { name: /^GPM/ }).click();
  assert.equal(await os.inputValue(), "macos");
  await page.getByRole("button", { name: /^Without proxy/ }).click();
  await page.getByRole("checkbox", { name: "ChatGPT Auto Login", exact: true }).uncheck();
  await page.getByRole("button", { name: "Create", exact: true }).last().click();
  await page.waitForFunction(() => Boolean((window as unknown as { captured?: unknown }).captured));
  const chosen = await page.evaluate(() => (window as unknown as { captured: { quickCreate: { gpmProfile: unknown } } }).captured.quickCreate.gpmProfile);
  assert.deepEqual(chosen, { os: "macos" });
  assert.equal(await os.isDisabled(), true);
  await page.evaluate(() => (window as unknown as { finish: () => void }).finish());
  await page.waitForFunction(() => !document.querySelector<HTMLSelectElement>('[aria-label="GPM operating system"]')?.disabled);
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await os.waitFor();
  await os.selectOption("macos");
  assert.equal(await os.inputValue(), "macos");
  assert.deepEqual(errors, []);
  console.log("PASS: GPM macOS selection, provider isolation, submitted Create payload, running-state lock, Register control; no real jobs dispatched.");
} finally {
  await browser.close();
  await server.close();
}
