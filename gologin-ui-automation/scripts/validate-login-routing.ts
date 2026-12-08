import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

// All requests are fulfilled locally. No real account, profile, or bridge is used.
const source = await readFile("extensions/chatgpt-login-helper/content.js", "utf8");
assert.equal(source.split("  main();").length, 2);
const exposed = source.replace("  main();", "window.__routingCanary = { detectState, loginButton };");
const browser = await chromium.launch({
  executablePath: process.env.GLA_CANARY_CHROMIUM || chromium.executablePath(),
  headless: true
});
try {
  for (const viewport of [{ width: 320, height: 120 }, { width: 480, height: 170 }, { width: 1280, height: 720 }]) {
    const context = await browser.newContext({ viewport, serviceWorkers: "block" });
    await context.route("**/*", (route) => route.fulfill({ body: "<!doctype html><html><body></body></html>", contentType: "text/html" }));
    try {
      const page = await context.newPage();
      await page.goto("https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing");
      await page.addScriptTag({ content: exposed });
      const state = () => page.evaluate<string>("__routingCanary.detectState()");
      await page.setContent('<div id="prompt-textarea" contenteditable="true">Fixture composer</div>');
      assert.equal(await state(), "unknown", "anonymous composer and promo URL cannot prove authentication");
      await page.evaluate(() => {
        const login = document.createElement("button");
        login.dataset.testid = "login-button";
        login.textContent = "Log in";
        login.style.marginTop = "900px";
        login.onclick = () => {
          const email = document.createElement("input");
          email.name = "email";
          email.type = "email";
          document.body.replaceChildren(email);
        };
        document.body.append(login);
      });
      assert.equal(await state(), "logged_out_home", "offscreen rendered CTA prevents premature completion");
      assert.equal(await page.evaluate("__routingCanary.loginButton()"), null, "do not click off-canvas controls");
      await page.locator('[data-testid="login-button"]').scrollIntoViewIfNeeded();
      assert.equal(await page.evaluate("__routingCanary.loginButton()?.dataset.testid"), "login-button");
      // Simulate the user's manual open, not a claim of trusted click compatibility.
      await page.evaluate("__routingCanary.loginButton().click()");
      assert.equal(await state(), "email_step");
      await page.setContent('<button data-testid="accounts-profile-button">Fixture account</button><div id="prompt-textarea">Fixture composer</div>');
      assert.equal(await state(), "logged_in", "promo URL without an offer does not trap authenticated users");
      await page.evaluate(() => {
        const offer = document.createElement("button");
        offer.setAttribute("aria-label", "Claim free offer");
        offer.textContent = "Claim free offer";
        document.body.append(offer);
      });
      assert.equal(await state(), "offer_prompt");
      await page.evaluate(() => document.body.append(" Verify you are human"));
      assert.equal(await state(), "manual_action_required");
      console.log(JSON.stringify({ viewport, checks: 8, result: "pass", liveChatGpt: false }));
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
