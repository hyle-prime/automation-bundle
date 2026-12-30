import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium, type Page } from "playwright";

const source = await readFile("extensions/chatgpt-login-helper/content.js", "utf8");
const executablePath = process.env.GLA_CANARY_CHROMIUM || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const install = source.replace("  main();", `
  const clicks = [];
  activateLoginPointer = async (element) => { clicks.push(element.id); element.click(); return true; };
  sendState = async () => {};
  window.sidebarFixture = {
    clicks, detectState, revealResponsiveAuthenticatedSidebar,
    config: { nonce: "fixture-only", mode: "login", loginExpiresAt: Date.now() + 60000 },
    recovery: { attempts: 0 }
  };
`);
const base = `<!doctype html><meta charset="utf-8">
  <button id="sidebar-toggle" aria-label="Show sidebar">Open navigation</button>
  <div id="prompt-textarea" contenteditable="true" role="textbox" aria-label="Chat with ChatGPT">Ask anything</div>`;

async function fixture(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 624, height: 881 } });
    await page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: base }));
    await page.goto("https://chatgpt.com/");
    await page.evaluate(() => {
      document.querySelector("#sidebar-toggle")!.addEventListener("click", () => {
        const profile = document.createElement("button");
        profile.setAttribute("aria-label", "Open profile menu");
        profile.setAttribute("aria-haspopup", "menu");
        profile.textContent = "Account";
        document.body.append(profile);
      });
    });
    await page.addScriptTag({ content: install });
    await run(page);
  } finally { await browser.close(); }
}
const reveal = (page: Page) => page.evaluate("sidebarFixture.revealResponsiveAuthenticatedSidebar(sidebarFixture.config, sidebarFixture.recovery)");
const calls = (page: Page) => page.evaluate("sidebarFixture.clicks");

test("observed 624x881 Show sidebar opens native profile menu before authenticated classification", { timeout: 30000 }, async () => {
  await fixture(async page => {
    assert.equal(await page.locator('[data-testid="open-sidebar-button"]').count(), 0);
    assert.equal(await page.evaluate("sidebarFixture.detectState()"), "unknown");
    assert.equal(await reveal(page), true);
    assert.deepEqual(await calls(page), ["sidebar-toggle"]);
    assert.equal(await page.locator('button[aria-label="Open profile menu"][aria-haspopup="menu"]').count(), 1);
    assert.equal(await page.evaluate("sidebarFixture.detectState()"), "logged_in");
  });
});

test("one observed toggle matching both old and new selectors is deduplicated", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.locator("#sidebar-toggle").evaluate(element => element.setAttribute("data-testid", "open-sidebar-button"));
    assert.equal(await reveal(page), true);
    assert.deepEqual(await calls(page), ["sidebar-toggle"]);
  });
});

test("signed-out Login or signup controls prevent sidebar recovery and authenticated classification", { timeout: 30000 }, async () => {
  await fixture(async page => {
    for (const [testId, text] of [["login-button", "Log in"], ["signup-button", "Sign up"]]) {
      await page.evaluate(({ testId, text }) => {
        document.querySelector("#negative")?.remove();
        const negative = document.createElement("button"); negative.id = "negative";
        negative.dataset.testid = testId; negative.textContent = text; document.body.append(negative);
      }, { testId, text });
      assert.equal(await reveal(page), false);
      assert.notEqual(await page.evaluate("sidebarFixture.detectState()"), "logged_in");
    }
    assert.deepEqual(await calls(page), []);
  });
});

test("duplicate visible sidebar controls cannot cause a speculative click", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.locator("#sidebar-toggle").evaluate(element => document.body.append(element.cloneNode(true)));
    assert.equal(await reveal(page), false);
    assert.deepEqual(await calls(page), []);
  });
});

test("hidden sidebar control cannot cause a click", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.locator("#sidebar-toggle").evaluate(element => { (element as HTMLElement).hidden = true; });
    assert.equal(await reveal(page), false);
    assert.deepEqual(await calls(page), []);
  });
});

test("unknown modal prevents sidebar recovery", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => {
      const modal = document.createElement("dialog"); modal.textContent = "Unexpected content";
      document.body.append(modal); modal.showModal();
    });
    assert.equal(await reveal(page), false);
    assert.deepEqual(await calls(page), []);
  });
});

test("rendered authentication form prevents sidebar recovery", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => {
      const input = document.createElement("input"); input.type = "password";
      document.body.append(input);
    });
    assert.equal(await page.evaluate("sidebarFixture.detectState()"), "password_step");
    assert.equal(await reveal(page), false);
    assert.deepEqual(await calls(page), []);
  });
});

test("expired, idle and registration jobs cannot reveal sidebar", { timeout: 30000 }, async () => {
  await fixture(async page => {
    for (const overrides of [{ loginExpiresAt: 0 }, { nonce: "" }, { mode: "registration" }]) {
      assert.equal(await page.evaluate(overrides => {
        const f = (window as any).sidebarFixture;
        return f.revealResponsiveAuthenticatedSidebar({ ...f.config, ...overrides }, f.recovery);
      }, overrides), false);
    }
    assert.deepEqual(await calls(page), []);
  });
});

test("non-opening sidebar action is attempted at most once per recovery", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.locator("#sidebar-toggle").evaluate(element => element.replaceWith(element.cloneNode(true)));
    assert.equal(await reveal(page), true);
    assert.equal(await page.evaluate("sidebarFixture.detectState()"), "unknown");
    for (let attempt = 0; attempt < 4; attempt += 1) assert.equal(await reveal(page), false);
    assert.deepEqual(await calls(page), ["sidebar-toggle"]);
  });
});
