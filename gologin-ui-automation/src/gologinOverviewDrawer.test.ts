import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { closeProfileOverviewIfOpen } from "./gologin/advancedSettings.js";
const executablePath = [process.env.GLA_CANARY_CHROMIUM, chromium.executablePath(), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
  .find((path): path is string => Boolean(path && existsSync(path)));
async function fixture(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.setContent(`<div width="560px" id="drawer" style="position:fixed;top:0;left:1200px;width:560px;height:700px">
      <button id="close"><span><svg width="16" height="16"></svg></span></button><div>Profile Overview</div></div>
      <script>window.clicks=0;document.querySelector('#close').onclick=()=>{window.clicks++;setTimeout(()=>{document.querySelector('#drawer').style.left='1200px'},80)};</script>`);
    await run(page);
  } finally { await browser.close(); }
}
test("six offscreen Overview drawers cause no close clicks or hidden-state timeout", { skip: !executablePath }, async () => {
  await fixture(async page => {
    assert.equal(await page.getByText("Profile Overview", { exact: true }).isVisible(), true);
    for (let index = 0; index < 6; index++) assert.equal(await closeProfileOverviewIfOpen(page), true);
    assert.equal(await page.evaluate("window.clicks"), 0);
  });
});
test("visible Overview close waits for its offscreen transition with heading still CSS-visible", { skip: !executablePath }, async () => {
  await fixture(async page => {
    await page.locator("#drawer").evaluate(element => { (element as HTMLElement).style.left = "500px"; });
    assert.equal(await closeProfileOverviewIfOpen(page), true);
    assert.equal(await page.evaluate("window.clicks"), 1);
    assert.equal(await page.locator("#drawer").evaluate(element => element.getBoundingClientRect().left), 1200);
    assert.equal(await page.getByText("Profile Overview", { exact: true }).isVisible(), true);
  });
});
test("stuck or intercepted Overview close refuses further settings navigation", { skip: !executablePath }, async () => {
  await fixture(async page => {
    await page.locator("#drawer").evaluate(element => { (element as HTMLElement).style.left = "500px"; });
    await page.locator("#close").evaluate(element => { (element as HTMLButtonElement).onclick = () => {}; });
    assert.equal(await closeProfileOverviewIfOpen(page, 100), false);
    await page.locator("body").evaluate(element => { element.insertAdjacentHTML("beforeend", '<div style="position:fixed;inset:0;background:black;z-index:999">Blocked</div>'); });
    assert.equal(await closeProfileOverviewIfOpen(page, 100), false);
    assert.equal(await page.evaluate("window.clicks"), 0);
  });
});
test("ambiguous Overview headings cannot be treated as a closed drawer", { skip: !executablePath }, async () => {
  await fixture(async page => {
    await page.locator("body").evaluate(element => element.insertAdjacentHTML("beforeend", '<div>Profile Overview</div>'));
    assert.equal(await closeProfileOverviewIfOpen(page), false);
    assert.equal(await page.evaluate("window.clicks"), 0);
  });
});
