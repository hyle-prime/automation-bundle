import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { chromium, type Page, type CDPSession } from "playwright";
import { calculateWindowProfilePlacementPlan, watchAndPlaceProfileWindows } from "../src/core/windowArrangerService.js";

// Isolated browsers and dummy forms only. No profile, account, or auth storage reads.
const content = await readFile("extensions/chatgpt-login-helper/content.js", "utf8");
const trusted = await readFile("extensions/chatgpt-login-helper/trusted_input.js", "utf8");
const recovery = content.slice(content.indexOf("  function recoverHiddenCookieConsent()"), content.indexOf("  async function dismissLoginCookieConsent"));
const cookiePattern = content.split("\n").find((line) => line.includes("const LOGIN_COOKIE_REJECT ="))!;
const installRecovery = `${cookiePattern}\n${recovery}\nglobalThis.recoverCookie = recoverHiddenCookieConsent;`;
const executablePath = process.env.GLA_CANARY_CHROMIUM || chromium.executablePath();
const results: Record<string, unknown>[] = [];
const marker = "00000000-0000-4000-8000-000000000001";
let stage = "fixtures";

function transport(page: Page) {
  let cdp: CDPSession | undefined;
  const runtime: { lastError?: { message: string } } = {};
  const complete = (work: Promise<unknown>, done: (result?: unknown) => void) => {
    void work.then(done, () => {
      runtime.lastError = { message: "canary_command_failed" };
      try { done(); } finally { delete runtime.lastError; }
    });
  };
  const sandbox = {
    setTimeout, clearTimeout,
    chrome: { runtime, debugger: {
      attach(_target: unknown, _version: string, done: () => void) {
        complete(page.context().newCDPSession(page).then((session) => { cdp = session; }), done);
      },
      sendCommand(_target: unknown, method: string, params: never, done: (result?: unknown) => void) {
        complete(cdp!.send(method as never, params), done);
      },
      detach(_target: unknown, done: () => void) { complete(cdp!.detach(), done); },
      onDetach: { addListener() {} }
    } },
    GlaTrustedInput: undefined as unknown as { dispatch(...args: unknown[]): Promise<{ok: boolean; reason?: string}> }
  };
  runInNewContext(trusted, sandbox);
  return async (selector: string, value?: string) => {
    const target = page.locator(selector);
    assert.equal(await target.count(), 1);
    await target.evaluate((element, token) => element.setAttribute("data-gla-trusted-target", token), marker);
    try {
      return await sandbox.GlaTrustedInput.dispatch({
        token: marker, action: value === undefined ? "activate" : "fill", value,
        mode: "insert", delays: [0]
      }, { tab: { id: 1, windowId: 1 } }, async () => ({ ok: true }));
    } finally {
      await target.evaluate((element) => element.removeAttribute("data-gla-trusted-target")).catch(() => {});
    }
  };
}

const fixture = `<!doctype html><title>GLA isolated fixture</title>
<style>dialog[data-cookie-consent]{visibility:hidden} dialog{max-width:95vw} input{display:block}</style>
<button id="login" onclick="document.querySelector('#auth').showModal()">Log in</button>
<dialog data-cookie-consent><form method="dialog"><h2>We use cookies</h2><button>Reject non-essential</button></form></dialog>
<dialog id="auth"><form method="dialog"><input id="email" type="email"><input id="password" type="password"><input id="totp" inputmode="numeric"><button id="submit">Continue</button></form></dialog>
<script>document.querySelector('[data-cookie-consent]').showModal(); window.trustedClicks=0;document.addEventListener('click',e=>{if(e.isTrusted)window.trustedClicks++})</script>`;

const browser = await chromium.launch({ executablePath, headless: false });
try {
  const sizes = [{ width: 320, height: 80 }, { width: 500, height: 110 }, { width: 516, height: 170 }, { width: 640, height: 260 }];
  const jobs = Array.from({ length: 16 }, (_, index) => async () => {
    const size = sizes[index % sizes.length]!;
    const context = await browser.newContext({ viewport: size });
    let phase = "baseline";
    try {
      await context.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: fixture }));
      const page = await context.newPage();
      await page.goto("https://chatgpt.com/__gla_fixture__");
      const input = transport(page);
      const before = await input("#login");
      assert.equal(before.reason, "target_focus_changed");
      phase = "recover-cookie";
      await page.evaluate(installRecovery);
      assert.equal(await page.evaluate("recoverCookie()"), true);
      phase = "reject-cookie";
      assert.equal((await input("dialog[data-cookie-consent] button")).ok, true);
      await page.waitForFunction(() => !document.querySelector("dialog[data-cookie-consent]:modal"));
      phase = "activate-login";
      assert.equal((await input("#login")).ok, true);
      phase = "fill-email";
      assert.equal((await input("#email", "fixture@example.invalid")).ok, true);
      phase = "fill-password";
      assert.equal((await input("#password", "dummy-canary-only")).ok, true);
      phase = "fill-totp";
      assert.equal((await input("#totp", "000000")).ok, true);
      phase = "submit";
      assert.equal((await input("#submit")).ok, true);
      phase = "verify";
      assert.equal(await page.evaluate("window.trustedClicks"), 3);
      phase = "verify-viewport";
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [size.width, size.height]);
      phase = "verify-style-cleanup";
      assert.equal(await page.locator("dialog[data-cookie-consent]").getAttribute("style"), "");
      // Unknown/security modals must not be dismissed or exposed by recovery.
      await page.evaluate(() => {
        const dialog = document.createElement("dialog");
        dialog.style.visibility = "hidden";
        dialog.textContent = "Verify you are human";
        document.body.append(dialog); dialog.showModal();
      });
      assert.equal(await page.evaluate("recoverCookie()"), false);
      assert.equal(await page.locator("dialog:modal").count(), 1);
      results.push({ test: "fixture", index, viewport: `${size.width}x${size.height}`, before: before.reason, after: "pass", trustedClicks: 3 });
    } catch {
      results.push({ test: "fixture", index, phase, after: "failed" });
      throw new Error("fixture_failed");
    } finally { await context.close(); }
  });
  // Independent windows intentionally exercise the reported 16-way load.
  const outcomes = await Promise.allSettled(jobs.map((job) => job()));
  assert.equal(outcomes.filter((result) => result.status === "rejected").length, 0, "One or more small-window fixture checks failed");

  if (process.argv.includes("--live-public")) {
    stage = "public-navigation";
    const context = await browser.newContext({ viewport: { width: 500, height: 110 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
      stage = "public-login-selector";
      await page.locator("button.wm-app-loginButton:visible").waitFor();
      const input = transport(page);
      stage = "public-focus-baseline";
      const before = await input("button.wm-app-loginButton:visible");
      stage = "public-cookie-recovery";
      await page.evaluate(installRecovery);
      const recovered = await page.evaluate("recoverCookie()");
      if (recovered) {
        const rejection = await input('dialog[data-cookie-consent] button:has-text("Reject non-essential")');
        results.push({ test: "public-cookie", before: before.reason, recovered, ...rejection });
        assert.equal(rejection.ok, true);
        await page.locator("dialog[data-cookie-consent]:modal").waitFor({ state: "detached" });
      }
      const activation = await input("button.wm-app-loginButton:visible");
      results.push({ test: "public-activation", ...activation });
      assert.equal(activation.ok, true);
      stage = "public-email-ready";
      const email = page.locator('input[type="email"]:visible');
      await email.waitFor();
      assert.equal(await email.evaluate((element) => { (element as HTMLElement).focus(); return document.activeElement === element; }), true);
      // No credentials are submitted to this public page.
      results.push({ test: "public-chatgpt", viewport: "500x110", before: before.reason, recovered, activation: activation.ok,
        emailVisible: await email.isVisible(), emailFocused: true });
    } finally { await context.close(); }
  }

  if (process.argv.includes("--arrange")) {
    stage = "native-placement";
    const native = await chromium.launch({ executablePath, headless: false });
    try {
      const page = await native.newPage({ viewport: null });
      const name = `GLA-CANARY-${Date.now()}`;
      await page.setContent(`<title>${name} - local placement fixture</title><p>Local window placement test</p>`);
      const monitor = { deviceName: "fixture", primary: true,
        bounds: { left: 0, top: 0, width: 1920, height: 1080 },
        workingArea: { left: 0, top: 0, width: 1920, height: 1032 } };
      const plan = calculateWindowProfilePlacementPlan([name], 4, [monitor]);
      plan.slots[0]!.height = 258;
      for (let sample = 0; sample < 3; sample++) {
        const result = await watchAndPlaceProfileWindows(plan, { timeoutMs: 8_000, stableForMs: 500 });
        assert.equal(result.ok, true);
        assert.ok(result.slots[0]!.moveCount! <= 1);
        results.push({ test: "native-placement", sample, elapsedMs: result.elapsedMs, ...result.slots[0], title: undefined, hwnd: undefined });
      }
      const missing = structuredClone(plan);
      missing.slots[0]!.profileName += "-missing";
      const absent = await watchAndPlaceProfileWindows(missing, { timeoutMs: 1_000, stableForMs: 100 });
      assert.equal(absent.ok, false);
      assert.equal(absent.slots[0]!.moveCount, 0);
      results.push({ test: "native-wrong-target", matched: false, moveCount: 0 });
    } finally { await native.close(); }
  }
  console.log(JSON.stringify({ ok: true, results }, null, 2));
} catch (error) {
  const networkError = error instanceof Error ? error.message.match(/net::ERR_[A-Z_]+/)?.[0] : undefined;
  console.log(JSON.stringify({ ok: false, stage, networkError, completedChecks: results }, null, 2));
  process.exitCode = 1;
} finally { await browser.close(); }
