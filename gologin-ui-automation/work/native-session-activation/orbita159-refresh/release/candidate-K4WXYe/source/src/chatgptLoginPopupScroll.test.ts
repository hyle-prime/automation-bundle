import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chromium } from "playwright";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8").replace(/\r\n/g, "\n");
const entry = "  main();\n})();";
assert.equal(source.split(entry).length, 2);

// Keep the suite path used by the project runner. Reload replaces scroll/click.
const memory = '<div aria-hidden="true" data-state="open" style="position:fixed;inset:0;background:#0005"></div>'
  + '<section role="dialog" aria-modal="true" data-state="open" style="position:fixed;inset:5%;overflow:auto;background:white">'
  + '<form><h2>คำตอบที่ตรงใจและเฉพาะคุณมากขึ้น</h2><div style="height:950px">Long content</div>'
  + '<a href="https://help.openai.com/en/articles/8590148-memory-faq">Memory FAQ</a>'
  + '<button type="button">การตั้งค่า</button><button type="submit" disabled>เข้าใจแล้ว</button></form></section>';

test("Memory popup and offer check across real offline Chrome document reloads", { timeout: 75000 }, async t => {
  const browser = await chromium.launch({
    executablePath: process.env.TRUSTED_INPUT_TEST_BROWSER || "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true, args: ["--disable-background-networking", "--disable-extensions"]
  });
  try {
    for (const [name, covered, expected] of [
      ["clean page", 0, "offer_ready"], ["one popup", 1, "offer_ready"],
      ["late popup twice", 2, "offer_ready"], ["persistent popup", 4, "manual_action_required"],
      ["other dialog", 1, "manual_action_required"], ["different header after reload", 1, "offer_upgrade"]
    ] as const) {
      await t.test(name, async () => {
        const context = await browser.newContext({ offline: true, serviceWorkers: "block", viewport: { width: 420, height: 380 } });
        try {
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", error => errors.push(error.message));
          let documents = 0;
          const url = "https://chatgpt.com/";
          await context.route("**/*", route => {
            if (route.request().url() !== url || !route.request().isNavigationRequest()) return route.abort();
            const index = documents++;
            const label = index < covered || name === "different header after reload" ? "Upgrade" : "Try dots for free";
            const popup = index >= covered ? "" : name === "other dialog" ? memory.replace("คำตอบ", "Other") : memory;
            return route.fulfill({ contentType: "text/html; charset=utf-8", body:
              '<!doctype html><header><button class="text-text-header-upgrade">' + label + '</button></header>'
              + '<button data-testid="accounts-profile-button">Profile</button><textarea id="prompt-textarea"></textarea>'
              + (name === "late popup twice" ? "<script>setTimeout(()=>document.body.insertAdjacentHTML('beforeend',"
                + JSON.stringify(popup) + "),450)</script>" : popup) });
          });
          const instrumented = source.replace(entry, `
            window.addEventListener("DOMContentLoaded", async () => {
              const log = event => sessionStorage.setItem("trace", (sessionStorage.getItem("trace") || "") + event);
              document.addEventListener("click", () => log("click"), true);
              document.addEventListener("submit", event => { event.preventDefault(); log("submit"); }, true);
              const originalHeader = autoCreateHeaderPlanControl;
              autoCreateHeaderPlanControl = (...args) => {
                if (document.querySelector('[aria-modal="true"]')) log("covered");
                return originalHeader(...args);
              };
              activeConfig = { nonce: "fixture", loginAttemptId: "doc", mode: "login",
                loginTotpMarker: await loginTotpMarkerFor("fixture"), loginUrlAfterTotp: true,
                loginExpiresAt: Date.now() + 60000, autoCreateOfferGate: true };
              authorizeUntilStoppedAction = async () => true;
              const status = await waitForAutoCreateOfferGate(activeConfig, 6500);
              if (status !== "memory_nux_reloading") document.body.dataset.result = status;
            }, { once: true });
          })();`);
          await page.addInitScript({ content: instrumented });
          await page.goto(url, { waitUntil: "commit" });
          await page.waitForSelector("body[data-result]", { timeout: 10000, state: "attached" })
            .catch(err => { throw new Error(String(err) + " " + JSON.stringify(errors)); });
          assert.deepEqual(errors, []);
          assert.equal(await page.locator("body").getAttribute("data-result"), expected);
          assert.equal(documents, name === "other dialog" ? 1 : 1 + Math.min(covered, 3));
          assert.equal(await page.evaluate(() => sessionStorage.getItem("trace")), null);
        } finally { await context.close(); }
      });
    }
  } finally { await browser.close(); }
});
