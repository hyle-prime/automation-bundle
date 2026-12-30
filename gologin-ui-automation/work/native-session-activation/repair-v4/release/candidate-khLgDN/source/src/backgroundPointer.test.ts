import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, cp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";

type Result = { ok: boolean; inputDispatched?: boolean; fallbackAllowed?: boolean; screenshotBase64?: string; reason?: string };
async function existingChromium(): Promise<string> {
  const cache = join(process.env.LOCALAPPDATA || tmpdir(), "ms-playwright");
  const installed = (await readdir(cache).catch(() => [] as string[])).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()
    .map((name) => join(cache, name, "chrome-win64", "chrome.exe")).find(existsSync);
  const executable = process.env.GLA_CANARY_EXTENSION_CHROMIUM || process.env.GLA_CANARY_CHROMIUM || installed || chromium.executablePath();
  assert.ok(existsSync(executable), "An installed Chromium is required; set GLA_CANARY_EXTENSION_CHROMIUM to its executable.");
  return executable;
}
test("public bootstrap readies two independent background targets while auth clicks retain their baseline", async () => {
  const browser = await chromium.launch({ executablePath: await existingChromium(), headless: true });
  const originals = ["chrome", "GlaTrustedInput"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  try {
    const pages = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()]);
    const token = "00000000-0000-4000-8000-000000000001";
    for (const page of pages.slice(0, 2)) await page.setContent(`<button data-gla-trusted-target="${token}" onclick="document.body.dataset.auth='email-step';document.body.dataset.trusted=String(event.isTrusted)">Log in</button>`);
    const sessions = await Promise.all(pages.slice(0, 2).map((page) => page.context().newCDPSession(page)));
    const commands: Array<{ tabId: number; method: string; type?: string; enabled?: boolean }> = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const blocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    let first = true;
    const runtime: { lastError?: { message: string } } = {};
    const chrome = { runtime, debugger: {
      attach: (_target: unknown, _version: unknown, done: () => void) => done(),
      detach: (_target: unknown, done: () => void) => done(),
      onDetach: { addListener: () => undefined },
      sendCommand: (target: { tabId: number }, method: string, params: Record<string, unknown>, done: (result?: unknown) => void) => {
        commands.push({ ...target, method, type: params.type as string, enabled: params.enabled as boolean });
        void (async () => {
          if (target.tabId === 1 && first) { first = false; firstStarted(); await blocked; }
          return sessions[target.tabId - 1]!.send(method as never, params as never);
        })().then(done, () => { runtime.lastError = { message: "sanitized CDP error" }; done(); delete runtime.lastError; });
      }
    } };
    Object.defineProperty(globalThis, "chrome", { value: chrome, configurable: true });
    const moduleUrl = new URL("../extensions/chatgpt-login-helper/trusted_input.js", import.meta.url).href;
    await import(moduleUrl + "?background-pointer-test");
    const transport = (globalThis as unknown as { GlaTrustedInput: { dispatch(payload: unknown, sender: unknown, authorize: () => Promise<{ ok: boolean }>): Promise<Result>;
      capturePublicLoginShell(payload: unknown, sender: unknown, authorize: () => Promise<{ ok: boolean }>): Promise<Result> } }).GlaTrustedInput;
    const payload = { action: "click", nonce: "test-owner-nonce", token, publicBootstrap: true };
    const allow = async () => ({ ok: true });
    const firstResult = transport.dispatch(payload, { tab: { id: 1, windowId: 10 } }, allow);
    await started;
    const secondResult = await transport.dispatch(payload, { tab: { id: 2, windowId: 11 } }, allow);
    assert.equal(secondResult.ok, true);
    assert.equal(await pages[1]!.locator("body").getAttribute("data-auth"), "email-step");
    assert.equal(await pages[1]!.locator("body").getAttribute("data-trusted"), "true");
    releaseFirst();
    assert.equal((await firstResult).ok, true);
    assert.equal(await pages[0]!.locator("body").getAttribute("data-auth"), "email-step");
    assert.equal(commands.some((entry) => /activateTarget/i.test(entry.method)), false);
    for (const tabId of [1, 2]) {
      const tabCommands = commands.filter((entry) => entry.tabId === tabId);
      assert.equal(tabCommands.filter((entry) => entry.method === "Page.bringToFront").length, 1);
      assert.ok(tabCommands.findIndex((entry) => entry.method === "Page.bringToFront") < tabCommands.findIndex((entry) => entry.method === "Runtime.evaluate"));
      assert.ok(tabCommands.findIndex((entry) => entry.method === "Page.bringToFront") < tabCommands.findIndex((entry) => entry.method === "Input.dispatchMouseEvent"));
      assert.deepEqual(commands.filter((entry) => entry.tabId === tabId && entry.method === "Input.dispatchMouseEvent").map((entry) => entry.type), ["mousePressed", "mouseReleased"]);
      assert.deepEqual(commands.filter((entry) => entry.tabId === tabId && entry.method === "Emulation.setFocusEmulationEnabled").map((entry) => entry.enabled), [true, false]);
    }
    // Synthetic auth/registration submit: no production credentials or network.
    for (const page of pages.slice(0, 2)) await page.setContent(`<form onsubmit="event.preventDefault();document.body.dataset.auth='submitted';document.body.dataset.submitTrusted=String(event.isTrusted)"><input type="password" value="synthetic-fixture"><button type="submit" data-gla-trusted-target="${token}" onclick="document.body.dataset.clickTrusted=String(event.isTrusted)">Continue</button></form>`);
    const authCommandStart = commands.length;
    const authResults = await Promise.all([1, 2].map((tabId) => transport.dispatch({ action: "click", nonce: "test-owner-nonce", token },
      { tab: { id: tabId, windowId: 20 + tabId }, url: "https://auth.openai.com/log-in/password" }, allow)));
    for (const [index, result] of authResults.entries()) {
      assert.equal(result.ok, true);
      assert.equal(result.inputDispatched, true);
      assert.equal(result.fallbackAllowed, false);
      assert.equal(await pages[index]!.locator("body").getAttribute("data-auth"), "submitted");
      assert.equal(await pages[index]!.locator("body").getAttribute("data-click-trusted"), "true");
      assert.equal(await pages[index]!.locator("body").getAttribute("data-submit-trusted"), "true");
      const tabCommands = commands.slice(authCommandStart).filter((entry) => entry.tabId === index + 1);
      assert.equal(tabCommands.some((entry) => /activateTarget|bringToFront/i.test(entry.method)), false);
      assert.deepEqual(tabCommands.filter((entry) => entry.method === "Emulation.setFocusEmulationEnabled").map((entry) => entry.enabled), [true, false]);
      assert.deepEqual(tabCommands.filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => entry.type), ["mousePressed", "mouseReleased"]);
    }
    assert.equal(commands.slice(authCommandStart).some((entry) => /activateTarget|bringToFront/i.test(entry.method)), false);
    // A same-document navigation on press must still release exactly once.
    await pages[0]!.setContent(`<button data-gla-trusted-target="${token}" onmousedown="location.hash='navigated-after-press'">Continue</button>`);
    const navigationCommandStart = commands.length;
    const navigationResult = await transport.dispatch({ action: "click", nonce: "test-owner-nonce", token }, { tab: { id: 1, windowId: 10 } }, allow);
    assert.equal(navigationResult.ok, true);
    assert.equal(navigationResult.inputDispatched, true);
    assert.equal(navigationResult.fallbackAllowed, false);
    assert.match(pages[0]!.url(), /#navigated-after-press$/);
    assert.deepEqual(commands.slice(navigationCommandStart).filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => entry.type), ["mousePressed", "mouseReleased"]);
    assert.deepEqual(commands.slice(navigationCommandStart).filter((entry) => entry.method === "Emulation.setFocusEmulationEnabled").map((entry) => entry.enabled), [true, false]);
    // Route only this isolated fixture to a local synthetic public shell.
    await pages[0]!.route("https://chatgpt.com/**", (route) => route.fulfill({ contentType: "text/html", body: "<button>Log in</button>" }));
    await pages[0]!.goto("https://chatgpt.com/");
    const captureSender = { tab: { id: 1, windowId: 10 }, url: "https://chatgpt.com/" };
    const capture = await transport.capturePublicLoginShell({ nonce: "test-owner-nonce" }, captureSender, allow);
    assert.equal(capture.ok, true);
    assert.ok(capture.screenshotBase64 && capture.screenshotBase64.length > 100);
    for (const privateHtml of ["<button>Log in</button><input type=password>",
      '<button>Log in</button><button data-testid="profile-button">Profile</button>',
      "<button>Log in</button><textarea>private draft</textarea>"]) {
      await pages[0]!.setContent(privateHtml);
      const denied = await transport.capturePublicLoginShell({ nonce: "test-owner-nonce" }, captureSender, allow);
      assert.equal(denied.ok, false);
      assert.equal(denied.screenshotBase64, undefined);
    }
    await pages[0]!.goto("https://chatgpt.com/c/private-conversation");
    assert.equal((await transport.capturePublicLoginShell({ nonce: "test-owner-nonce" }, captureSender, allow)).ok, false);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
    await browser.close();
  }
});

test("actual extension package loads its declared trusted module build in isolated Chromium", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "gla-packaged-pointer-"));
  const extensionPath = join(scratch, "extension");
  await cp(new URL("../extensions/chatgpt-login-helper/", import.meta.url), extensionPath, { recursive: true });
  const context = await chromium.launchPersistentContext(join(scratch, "profile"), {
    executablePath: await existingChromium(), headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 10000 });
    const evidence = await worker.evaluate(() => {
      const module = (globalThis as unknown as { GlaTrustedInput: { build: string; capabilities: { click: boolean; capturePublicLoginShell: boolean; clickFocus: boolean; publicBootstrapFocus: boolean; bootstrapTabReady: boolean } } }).GlaTrustedInput;
      return { build: module.build, capabilities: module.capabilities };
    });
    assert.equal(evidence.build, "20261117-signup-reliability");
    assert.equal(evidence.capabilities.click, true);
    assert.equal(evidence.capabilities.capturePublicLoginShell, true);
    assert.equal(evidence.capabilities.clickFocus, true);
    assert.equal(evidence.capabilities.publicBootstrapFocus, true);
    assert.equal(evidence.capabilities.bootstrapTabReady, true);
    const workerSource = await readFile(join(extensionPath, "service_worker.js"), "utf8");
    assert.match(workerSource, /importScripts\("trusted_input\.js\?build=20261130-native-pipeline"\)/);
  } finally {
    await context.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
