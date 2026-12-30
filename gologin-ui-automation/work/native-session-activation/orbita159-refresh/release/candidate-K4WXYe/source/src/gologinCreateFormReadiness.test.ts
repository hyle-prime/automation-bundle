import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { chromium } from "playwright";
import { goToNewProfile } from "./gologin/navigator.js";

const executablePath = [
  process.env.GLA_CANARY_CHROMIUM,
  chromium.executablePath(),
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
].find((path): path is string => Boolean(path && existsSync(path)));

test("new profile waits for the field it needs, even when Overview renders separately", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: '<button onclick="this.dataset.clicked=String(1 + Number(this.dataset.clicked || 0));location.hash=\'#/newProfile\'">Add profile</button><main></main>'
    }));
    await page.goto("http://creation-fixture.test/#/profileList");
    page.setDefaultTimeout(3000);
    const ctl = new AbortController();
    const navigation = goToNewProfile(page, ctl.signal);
    await page.waitForURL(/#\/newProfile/);
    // No Overview text exists. Only publishing the actual name field makes the form usable.
    await page.locator("main").evaluate(main => { main.innerHTML = '<input placeholder="Profile Name">'; });
    await navigation;
    assert.equal(await page.getByPlaceholder("Profile Name").isVisible(), true);
    assert.equal(await page.getByRole("button", { name: "Add profile" }).getAttribute("data-clicked"), "1");

    // Conversely, a heading alone must not let configuration race ahead of the field.
    await page.goto("http://creation-fixture.test/another-form#/profileList");
    await page.locator("main").evaluate(main => { main.textContent = "Overview"; });
    page.setDefaultTimeout(750);
    await assert.rejects(goToNewProfile(page), { name: "TimeoutError" });
    assert.equal(await page.getByRole("button", { name: "Add profile" }).getAttribute("data-clicked"), "1");
  } finally {
    await browser.close();
  }
});
