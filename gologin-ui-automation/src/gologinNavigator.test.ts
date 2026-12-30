import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { chromium, type Page } from "playwright";
import { GoLoginNavigationBlockedError, goToProfileList } from "./gologin/navigator.js";

const executablePath = [
  process.env.GLA_CANARY_CHROMIUM,
  chromium.executablePath(),
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
].find((path): path is string => Boolean(path && existsSync(path)));

test("profile-list navigation refuses to click through a visible modal", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button onclick="location.hash='#/profileList'">All profiles</button>
      <div class="ant-modal-wrap" style="position:fixed;inset:0">Open dialog</div>
    `);

    await assert.rejects(
      goToProfileList(page),
      (error) => error instanceof GoLoginNavigationBlockedError
        && error.code === "GOLOGIN_NAVIGATION_BLOCKED"
    );
    assert.equal(await page.evaluate(() => location.hash), "");
  } finally {
    await browser.close();
  }
});

test("profile-list navigation reports a modal already open on the profile-list route", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<div class="gologin-table-row">Profile</div><div aria-modal="true">Open dialog</div>');
    await page.evaluate(() => { location.hash = "#/profileList"; });

    await assert.rejects(goToProfileList(page), GoLoginNavigationBlockedError);
  } finally {
    await browser.close();
  }
});

test("profile-list navigation classifies a modal that appears during click", async () => {
  let overlayChecks = 0;
  const page = {
    url: () => "https://app.gologin.test/#/newProfile",
    locator: () => ({
      count: async () => overlayChecks++ === 0 ? 0 : 1,
      nth: () => ({ isVisible: async () => true })
    }),
    getByRole: () => ({
      isVisible: async () => true,
      click: async () => { throw new Error("pointer intercepted"); }
    })
  } as unknown as Page;

  await assert.rejects(goToProfileList(page), GoLoginNavigationBlockedError);
});

test("profile-list navigation falls back to the verified hash when the visible control never becomes actionable", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`
      <button disabled>All profiles</button>
      <div class="gologin-table-row">Profile</div>
    `);

    await goToProfileList(page);
    assert.equal(await page.evaluate(() => location.hash), "#/profileList");
  } finally {
    await browser.close();
  }
});
