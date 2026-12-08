import assert from "node:assert/strict";
import { writeFile, mkdtemp } from "node:fs/promises";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium, type Page } from "playwright";
import { ChatGptExtensionBridge, chatGptStartupUrl } from "../src/core/chatgptExtensionBridge.js";

if (process.env.RUN_GPM_HELPER_CANARY !== "1") throw new Error("Explicit opt-in required");
const port = Number(process.env.GPM_CANARY_CDP_PORT);
const executable = process.env.GPM_CANARY_EXECUTABLE;
if (!executable && (!Number.isInteger(port) || port < 1024)) throw new Error("Verified GPM CDP port required");
const browser = executable ? undefined : await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = executable
  ? await chromium.launchPersistentContext(await mkdtemp(resolve(tmpdir(), "gpm-helper-canary-")), { executablePath: executable, headless: false, ignoreDefaultArgs: ["--disable-extensions"], args: [`--load-extension=${resolve("extensions/chatgpt-login-helper")}`], timeout: 20000 })
  : browser!.contexts()[0]!;
const originalTabs = new Set(context.pages());
const bridge = new ChatGptExtensionBridge();
const endpoint = await bridge.start();
const results: string[] = [];
bridge.on("event", event => {
  if (event.notes === "validation_hold_launch_ready") bridge.releaseHold(event.nonce);
  if (event.type === "result") results.push(String(event.status));
});
const nonce = bridge.registerJob({ profileName: "GPM fixture canary", browserProvider: "gpm", account: { username: "fixture@example.invalid", password: "local-only-fixture" }, loginUntilStopped: true, holdState: "launch_ready" });
await bridge.start();
const url = chatGptStartupUrl(nonce, endpoint.port, "https://auth.openai.com/gla-canary-email", "dom");
let page: Page | undefined;
const evidence: Record<string, unknown> = {};
const stallDiagnostics: string[] = [];
bridge.on("event", event => {
  if (event.notes?.startsWith("login_stall_capture_failed:")) stallDiagnostics.push(event.notes);
});
const style = "<style>body{font:18px Arial;padding:30px}input,button{display:block;padding:12px;margin:20px}</style>";
try {
  for (let attempt = 1; attempt <= 2; attempt++) {
    page = await context.newPage();
    await page.exposeFunction("glaCanarySubmit", (step: string, value: string) => {
      assert.equal(value, step === "email" ? "fixture@example.invalid" : "local-only-fixture");
      evidence[`${step}Filled${attempt}`] = true;
    });
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.includes("password") || path.includes("success")) {
        // Model the async auth response while the submitted document emits its
        // automation receipt. Verify actual input rather than only a result label.
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      const body = path.includes("password")
        ? '<form onsubmit="event.preventDefault();glaCanarySubmit(\'password\',this.querySelector(\'input\').value).then(()=>location.href=\'https://chatgpt.com/gla-canary-success\')"><input name="current-password" type="password"><button type="submit">Continue</button></form>'
        : path.includes("success")
          ? '<button data-testid="accounts-profile-button">Account</button><div contenteditable="true" id="prompt-textarea">Message</div>'
          : '<form onsubmit="event.preventDefault();glaCanarySubmit(\'email\',this.querySelector(\'input\').value).then(()=>location.href=\'https://auth.openai.com/gla-canary-password\')"><input name="email" type="email"><button type="submit">Continue</button></form>';
      await route.fulfill({ contentType: "text/html", body: style + body });
    });
    if (attempt === 1 && process.env.GPM_CANARY_STALL === "1") {
      const shellUrl = chatGptStartupUrl(nonce, endpoint.port, "https://chatgpt.com/", "dom");
      await page.route("https://chatgpt.com/?**", route => route.fulfill({ contentType: "text/html", body: style + '<div>Loading fixture</div>' }));
      await page.goto(shellUrl, { waitUntil: "domcontentloaded" });
      const diagnosticDeadline = Date.now() + 55_000;
      while (!stallDiagnostics.includes("login_stall_capture_failed:gpm4_dom_transport") && Date.now() < diagnosticDeadline) await new Promise(r => setTimeout(r, 100));
      assert(stallDiagnostics.includes("login_stall_capture_failed:gpm4_dom_transport"), "GPM stalled-shell capture must be skipped before login");
      assert(!page.isClosed(), "browser must survive stalled-shell diagnostics");
      evidence.stalledShellSurvived = true;
      console.log("PASS: stalled shell crosses diagnostic threshold without debugger capture or browser closure");
    }
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="accounts-profile-button"]', { timeout: 45000 });
    await page.waitForFunction(() => document.getElementById("gla-chatgpt-helper-marker")?.textContent?.includes("logged_in"), undefined, { timeout: 15000 });
    const deadline = Date.now() + 5000;
    while (results.length < attempt && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(results[attempt - 1], "login_success");
    assert.equal(bridge.hasNonce(nonce), true);
    evidence[`tabReopen${attempt}AutomaticLogin`] = true;
    console.log(`PASS: automatic email/password redirect login ${attempt}`);
    if (attempt === 1) { await page.close(); page = undefined; }
  }
  bridge.clearNonce(nonce);
  await page!.goto(url, { waitUntil: "domcontentloaded" });
  await page!.waitForTimeout(3000);
  assert.equal(await page!.locator('input[type="email"]').inputValue(), "");
  evidence.stopBlocksFill = true;
  console.log("PASS: Stop prevents credentials and further filling");
} finally {
  await page?.close().catch(() => undefined);
  await bridge.stop();
  evidence.originalTabsPreserved = [...originalTabs].every(tab => !tab.isClosed());
  if (browser) await browser.close();
  else await context.close();
  await writeFile("artifacts/gpm-login-helper-live-evidence.json", JSON.stringify({ ...evidence, results }, null, 2));
}
