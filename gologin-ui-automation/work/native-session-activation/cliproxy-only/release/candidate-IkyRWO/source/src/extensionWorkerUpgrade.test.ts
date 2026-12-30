import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, type BrowserContext, type Worker } from "playwright";

async function executable(): Promise<string> {
  const cache = join(process.env.LOCALAPPDATA || tmpdir(), "ms-playwright");
  const installed = (await readdir(cache).catch(() => [] as string[])).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()
    .map((name) => join(cache, name, "chrome-win64", "chrome.exe")).find(existsSync);
  const path = process.env.GLA_CANARY_EXTENSION_CHROMIUM || process.env.GLA_CANARY_CHROMIUM || installed || chromium.executablePath();
  assert.ok(existsSync(path), "An installed Chromium is required; set GLA_CANARY_EXTENSION_CHROMIUM.");
  return path;
}
async function worker(context: BrowserContext): Promise<Worker> {
  return context.serviceWorkers()[0] || context.waitForEvent("serviceworker", { timeout: 15000 });
}
test("same persistent extension profile upgrades an old cached worker to the new entry and trusted pointer", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "gla-worker-upgrade-"));
  const extensionPath = join(scratch, "extension");
  const profilePath = join(scratch, "profile");
  let context: BrowserContext | undefined;
  try {
    await cp(new URL("../extensions/chatgpt-login-helper/", import.meta.url), extensionPath, { recursive: true });
    const manifestPath = join(extensionPath, "manifest.json");
    const currentManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const currentWorker = currentManifest.background.service_worker as string;
    assert.equal(currentWorker, "noi-free-worker.js");
    const oldManifest = { ...currentManifest, version: "0.1.124", background: { service_worker: "service_worker.js" } };
    await writeFile(manifestPath, JSON.stringify(oldManifest));
    // A deliberately minimal legacy package fixture makes the stale module
    // distinguishable without depending on a historical user checkout.
    await writeFile(join(extensionPath, "service_worker.js"), 'importScripts("trusted_input.js");globalThis.workerBuild="legacy-worker";');
    await writeFile(join(extensionPath, "trusted_input.js"), 'globalThis.GlaTrustedInput={build:"legacy-input",capabilities:{click:false},dispatch:async()=>({ok:false,reason:"invalid_trusted_input_request"})};');
    const options = { executablePath: await executable(), headless: true,
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`] };
    context = await chromium.launchPersistentContext(profilePath, options);
    const before = await (await worker(context)).evaluate(() => {
      const module = (globalThis as unknown as { GlaTrustedInput: { build: string; capabilities: { click: boolean } } }).GlaTrustedInput;
      return { build: module.build, click: module.capabilities.click };
    });
    assert.deepEqual(before, { build: "legacy-input", click: false });
    await context.close(); context = undefined;
    // Same extension location, key, and persistent browser profile; no cache
    // deletion or fresh browser identity is used for the upgrade.
    await cp(new URL("../extensions/chatgpt-login-helper/", import.meta.url), extensionPath, { recursive: true });
    context = await chromium.launchPersistentContext(profilePath, options);
    const upgradedWorker = await worker(context);
    assert.equal(new URL(upgradedWorker.url()).pathname.split("/").at(-1), currentWorker);
    assert.equal(await upgradedWorker.evaluate("typeof authorizeHelperPage === 'function'"), true);
    const after = await upgradedWorker.evaluate(() => {
      const module = (globalThis as unknown as { GlaTrustedInput: { build: string; capabilities: { click: boolean; capturePublicLoginShell: boolean } } }).GlaTrustedInput;
      return { build: module.build, capabilities: module.capabilities };
    });
    assert.equal(after.build, "20261117-signup-reliability");
    assert.equal(after.capabilities.click, true);
    assert.equal(after.capabilities.capturePublicLoginShell, true);
    assert.equal((after.capabilities as { publicBootstrapFocus?: boolean }).publicBootstrapFocus, true);
    assert.equal((after.capabilities as { clickFocus?: boolean }).clickFocus, true);
    const page = await context.newPage();
    await page.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body:
      '<button data-gla-trusted-target="00000000-0000-4000-8000-000000000001" onclick="document.body.dataset.auth=\'email-step\';document.body.dataset.trusted=String(event.isTrusted)">Log in</button>' }));
    await page.goto("https://chatgpt.com/");
    const result = await upgradedWorker.evaluate(async () => {
      const globals = globalThis as unknown as {
        chrome: { tabs: { query(query: unknown, callback: (tabs: Array<{ id: number; windowId: number; url: string }>) => void): void } };
        GlaTrustedInput: { dispatch(payload: unknown, sender: unknown, authorize: () => Promise<{ ok: boolean }>): Promise<{ ok: boolean; inputDispatched: boolean }> };
      };
      const tabs = await new Promise<Array<{ id: number; windowId: number; url: string }>>((resolve) => globals.chrome.tabs.query({}, resolve));
      const tab = tabs.find((item) => item.url === "https://chatgpt.com/");
      if (!tab) throw new Error("Synthetic public fixture tab missing");
      return globals.GlaTrustedInput.dispatch({ action: "click", nonce: "isolated-owner-nonce", token: "00000000-0000-4000-8000-000000000001" }, { tab }, async () => ({ ok: true }));
    });
    assert.equal(result.ok, true);
    assert.equal(result.inputDispatched, true);
    assert.equal(await page.locator("body").getAttribute("data-auth"), "email-step");
    assert.equal(await page.locator("body").getAttribute("data-trusted"), "true");
  } finally {
    await context?.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
