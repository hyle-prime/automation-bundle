import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { chromium } from "playwright";
import { CHATGPT_EXTENSION_SELECTORS, classifyChatGptExtensionSnapshot } from "./core/chatgptExtensionStateDetector.js";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const executablePath = [process.env.GLA_CANARY_CHROMIUM, chromium.executablePath(), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]
  .find((path): path is string => Boolean(path && existsSync(path)));
const selector = 'button[aria-label="Open profile menu"][aria-haspopup="menu"]';

test("observed native profile menu requires the exact label and menu semantics", { skip: !executablePath }, async () => {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }));
    await page.goto("https://chatgpt.com/");
    const selectorsStart = source.indexOf("  const SELECTORS = {");
    const selectorsEnd = source.indexOf("\n  const HARD_MANUAL_CHALLENGES", selectorsStart);
    const detectorStart = source.indexOf("  function detectState() {");
    const detectorEnd = source.indexOf("\n  function renderedMatches", detectorStart);
    const challengesEnd = source.indexOf("\n  const ALTERNATE_AUTH_METHOD");
    const challengesStart = source.indexOf("  const HARD_MANUAL_CHALLENGES");
    const controlStart = source.indexOf("  function renderedControlsByText(");
    const controlEnd = source.indexOf("  function visibleErrorText(", controlStart);
    assert.ok(controlStart >= 0 && controlEnd > controlStart);
    const run = `${source.slice(controlStart, controlEnd)}\n${source.slice(selectorsStart, selectorsEnd)}\n${source.slice(challengesStart, challengesEnd)}\n${source.slice(detectorStart, detectorEnd)}\n`;
    const cases = [
      { menu: '<button aria-label="Open profile menu" aria-haspopup="menu">Account</button>', composer: true, expected: "logged_in" },
      { menu: '<button aria-label="Open profile menu" aria-haspopup="dialog">Account</button>', composer: true, expected: "unknown" },
      { menu: '<button aria-label="Open menu" aria-haspopup="menu">Menu</button>', composer: true, expected: "unknown" },
      { menu: '<div aria-label="Open profile menu" aria-haspopup="menu">Account</div>', composer: true, expected: "unknown" },
      { menu: '<button style="display:none" aria-label="Open profile menu" aria-haspopup="menu">Account</button>', composer: true, expected: "unknown" },
      { menu: '', composer: true, expected: "unknown" },
      { menu: '<button aria-label="Open profile menu" aria-haspopup="menu">Account</button>', composer: false, expected: "unknown" }
    ];
    for (const c of cases) {
      await page.setContent(`${c.menu}${c.composer ? '<div id="prompt-textarea" contenteditable="true">Composer</div>' : ''}`);
      const state = await page.evaluate(`(() => {
        const rendered = e => Boolean(e.getClientRects().length) && getComputedStyle(e).visibility !== 'hidden';
        const hasRendered = selectors => selectors.some(s => [...document.querySelectorAll(s)].some(rendered));
        const visibleText = () => document.body.innerText;
        const elementText = e => e.getAttribute('aria-label') || e.innerText || '';
        const urlKind = () => 'chatgpt';
        const loginEntryCandidates = () => [];
        const buttonByTextRendered = () => null;
        const claimFreeOfferButton = () => null;
        const INVALID_TOTP = /invalid code/i, INVALID_CREDENTIALS = /incorrect password/i, ALTERNATE_AUTH_METHOD = /try another method/i;
        let lastManualActionReason = '';
        ${run}
        const hasLoginFormRendered = () => hasRendered([...SELECTORS.emailInput,...SELECTORS.passwordInput,...SELECTORS.totpInput]);
        return detectState();
      })()`);
      assert.equal(state, c.expected, c.menu || "anonymous composer");
    }
    assert.ok(CHATGPT_EXTENSION_SELECTORS.loggedInProfileControl.includes(selector as never));
    assert.equal(classifyChatGptExtensionSnapshot({ url: "https://chatgpt.com/", bodyText: "", visibleSelectors: [selector, "#prompt-textarea"] }), "logged_in");
    assert.equal(classifyChatGptExtensionSnapshot({ url: "https://chatgpt.com/", bodyText: "", visibleSelectors: ["#prompt-textarea"] }), "unknown");
  } finally { await browser.close(); }
});
