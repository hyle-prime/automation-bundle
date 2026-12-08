import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { chromium } from "playwright";
const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const candidates = source.slice(source.indexOf("  function loginSubmitCandidates"), source.indexOf("  async function dispatchEnter"));
const prepare = candidates + source.slice(source.indexOf("  async function prepareLoginSubmitControl"), source.indexOf("  async function submitClaimedLoginStep"));
const dispatch = source.slice(source.indexOf("  async function submitClaimedLoginStep"), source.indexOf("  async function fillEmailStep"));
function fixture(outcome: unknown, retry = false) {
  const form = { querySelectorAll: () => [submit] }, input = { isConnected: true, closest: () => form }, submit = { isConnected: true, closest: (selector: string) => selector === "form" ? form : null, getAttribute: () => null };
  const config = { loginSubmittedControls: new WeakSet(retry ? [input] : []), loginTotpRetryControl: input, loginTotpRetryUsed: retry, loginTotpRetryClaimed: false };
  let presses = 0, prepared = true;
  const globals = { rendered: () => true, automationOwnershipLost: false, sessionGet: async () => "browser", SESSION_TRANSPORT_KEY: "transport",
    prepareLoginSubmitControl: async () => prepared ? submit : null, authorizeUntilStoppedAction: async () => true,
    submitForInput: () => submit, loginSubmitCandidates: () => [submit], interactable: () => true,
    performTrustedInput: async () => { presses++; if (outcome instanceof Error) throw outcome; return outcome; } };
  const api = runInNewContext(`${dispatch}\n({submitClaimedLoginStep})`, globals);
  return { config, input, api, presses: () => presses, setPrepared: (value: boolean) => { prepared = value; } };
}
test("readiness refusals do not claim or consume the three pointer attempts", async () => {
  const f = fixture({ ok: false, inputDispatched: false });
  f.setPrepared(false);
  for (let i = 0; i < 8; i++) assert.equal(await f.api.submitClaimedLoginStep(f.config, f.input, "email_step"), false);
  assert.equal(f.config.loginSubmittedControls.has(f.input), false);
  f.setPrepared(true);
  for (let i = 0; i < 4; i++) await f.api.submitClaimedLoginStep(f.config, f.input, "email_step");
  assert.equal(f.presses(), 3);
  assert.equal(f.config.loginSubmittedControls.has(f.input), false);
});
for (const outcome of [{ ok: false, inputDispatched: true }, { ok: false }, new Error("lost response")]) {
  test(`uncertain pointer retains claim and never dispatches twice: ${String(outcome)}`, async () => {
    const f = fixture(outcome);
    await f.api.submitClaimedLoginStep(f.config, f.input, "email_step");
    await f.api.submitClaimedLoginStep(f.config, f.input, "email_step");
    assert.equal(f.presses(), 1);
    assert.equal(f.config.loginSubmittedControls.has(f.input), true);
  });
}
test("rejected TOTP retry predispatch failure never releases original claim or retry cap", async () => {
  const f = fixture({ ok: false, inputDispatched: false }, true);
  await f.api.submitClaimedLoginStep(f.config, f.input, "totp_step", true);
  await f.api.submitClaimedLoginStep(f.config, f.input, "totp_step", true);
  assert.equal(f.presses(), 1);
  assert.equal(f.config.loginSubmittedControls.has(f.input), true);
  assert.equal(f.config.loginTotpRetryUsed, true);
  assert.equal(f.config.loginTotpRetryClaimed, true);
});
test("small real browser form prepares offscreen submit then trusted CDP pointer transitions", async () => {
  const cache = join(process.env.LOCALAPPDATA || tmpdir(), "ms-playwright");
  const installed = (await readdir(cache).catch(() => [] as string[])).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()
    .map((name) => join(cache, name, "chrome-win64", "chrome.exe")).find(existsSync);
  const executablePath = process.env.GLA_CANARY_EXTENSION_CHROMIUM || process.env.GLA_CANARY_CHROMIUM || installed || chromium.executablePath();
  assert.ok(existsSync(executablePath), "Installed Chromium required; set GLA_CANARY_EXTENSION_CHROMIUM.");
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 500, height: 300 } });
    await page.setContent('<form onsubmit="event.preventDefault();document.body.dataset.auth=\'password-step\'"><input type=email style="margin-top:500px"><div style="height:500px"></div><button type=submit>Continue</button></form>');
    await page.locator("input").evaluate((el) => el.scrollIntoView({ block: "center" }));
    assert.ok(await page.locator("button").evaluate((el) => el.getBoundingClientRect().top >= innerHeight));
    // Background Chromium can suspend rAF. Preparation must never depend on
    // it or foreground activation to complete its fresh layout/hit checks.
    await page.evaluate(() => { window.requestAnimationFrame = () => { throw new Error("rAF must not be required"); }; });
    const evaluated = `(async()=>{${prepare}\nglobalThis.automationOwnershipLost=false;globalThis.rendered=e=>{const r=e.getBoundingClientRect();return !!(r.width&&r.height)};globalThis.submitForInput=i=>i.closest('form').querySelector('button');globalThis.interactable=e=>{const r=e.getBoundingClientRect();const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return h===e||e.contains(h)};return !!(await prepareLoginSubmitControl(document.querySelector('input')))})()`;
    assert.equal(await page.evaluate(evaluated), true);
    const rect = await page.locator("button").boundingBox(); assert.ok(rect);
    const cdp = await page.context().newCDPSession(page);
    for (const type of ["mousePressed", "mouseReleased"] as const) await cdp.send("Input.dispatchMouseEvent", { type, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, button: "left", clickCount: 1 });
    assert.equal(await page.locator("body").getAttribute("data-auth"), "password-step");
  } finally { await browser.close(); }
});

test("nested scroll clipping is repaired even when submit center is inside the viewport", async () => {
  const browser = await chromium.launch({ executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 620, height: 250 } });
    await page.setContent(`<style>body{margin:0}#scroll{height:130px;overflow:auto}input{display:block;height:40px}button{display:block;height:40px;width:300px}.gap{height:80px}</style>
      <div id="scroll"><form onsubmit="event.preventDefault();document.body.dataset.result='submitted'"><input type=email><div class="gap"></div><button type=submit>Continue</button><div class="gap"></div></form></div>`);
    const state = await page.locator("button").evaluate(el => {
      const r=el.getBoundingClientRect(), x=r.left+r.width/2,y=r.top+r.height/2;
      return {centerInside:y>0 && y<innerHeight,hit:document.elementFromPoint(x,y)===el};
    });
    assert.equal(state.centerInside,true);
    assert.equal(state.hit,false);
    const evaluated = `(async()=>{${prepare}\nglobalThis.automationOwnershipLost=false;globalThis.rendered=e=>{const r=e.getBoundingClientRect();return !!(r.width&&r.height)};globalThis.submitForInput=i=>i.closest('form').querySelector('button');globalThis.interactable=e=>{const r=e.getBoundingClientRect();const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return h===e||e.contains(h)};return !!(await prepareLoginSubmitControl(document.querySelector('input')))})()`;
    assert.equal(await page.evaluate(evaluated),true);
    assert.ok(await page.locator("#scroll").evaluate(el=>el.scrollTop)>0);
    await page.locator("button").click();
    assert.equal(await page.locator("body").getAttribute("data-result"),"submitted");
    await page.evaluate(()=>{const cover=document.createElement('div');cover.style.cssText='position:fixed;inset:0;background:white;z-index:9999';document.body.append(cover);});
    assert.equal(await page.evaluate(evaluated),false,"an independent overlay must still block submit");
  } finally { await browser.close(); }
});

for (const step of ["email", "password", "totp"] as const) {
  test(`${step} exhausted predispatch budget blocks further credential requests and fills`, async () => {
    const startName = step === "email" ? "fillEmailStep" : step === "password" ? "fillPasswordStep" : "fillTotpStep";
    const nextName = step === "email" ? "diagnoseLoginSubmit" : step === "password" ? "fillTotpStep" : "createRegistrationTransitionWatch";
    const start = source.indexOf(`  async function ${startName}`);
    const end = source.indexOf(step === "totp" ? `  function ${nextName}` : `  async function ${nextName}`, start);
    const exhausted = source.slice(source.indexOf("  async function loginPreDispatchExhausted"), source.indexOf("  function claimLoginSubmit"));
    const input = { isConnected: true, value: "", closest: () => null };
    const config = { loginPreDispatchAttempts: new WeakMap([[input, 3]]) };
    let requests = 0, fills = 0, notes = 0;
    const api = runInNewContext(`${exhausted}\n${source.slice(start, end)}\n({${startName}})`, {
      SELECTORS: { emailInput: [], passwordInput: [], totpInput: [] }, TIMEOUTS: {},
      detectState: () => `${step}_step`,
      waitForVisible: async () => input, loginCookieConsentDialogs: () => [],
      requestAccount: async () => { requests++; return {}; }, requestTotpCode: async () => { requests++; return "123456"; },
      fillInput: async () => { fills++; return true; },
      sendState: async (_config: unknown, state: string, note: string) => {
        assert.equal(state, "manual_action_required"); assert.equal(note, "login_submit_blocked:predispatch_exhausted"); notes++;
      }
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = step === "totp" ? await api[startName](config, false, {}) : await api[startName](config, {});
      assert.equal(result, "manual_action_required");
    }
    assert.equal(requests, 0);
    assert.equal(fills, 0);
    assert.equal(notes, 4);
  });
}

test("observed password form validates the password when an implicit submit offers an email code", async () => {
  const browser = await chromium.launch({ executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: true });
  try {
    const page = await browser.newPage();
    const validation = '<button type="submit" name="intent" value="validate">Continue</button>';
    const alternate = '<button name="intent" value="email-code">Log in with a one-time code</button>';
    const submitForInput = source.slice(source.indexOf("  function submitForInput"), source.indexOf("  function loginSubmitCandidates"));
    for (const reverse of [false, true]) {
      const html = `<form onsubmit="event.preventDefault();document.body.dataset.submitted=event.submitter.value">
        <input type="password" name="current-password" autocomplete="current-password webauthn">
        <button type="button" aria-label="Show password">Show password</button>
        ${reverse ? alternate + validation : validation + alternate}</form>`;
      await page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
      await page.goto("https://auth.openai.com/log-in/password");
      const evaluate = `(async()=>{
        ${prepare}
        ${submitForInput}
        globalThis.automationOwnershipLost=false;
        globalThis.rendered=e=>{const r=e.getBoundingClientRect();return !!(r.width&&r.height)&&getComputedStyle(e).display!=='none'};
        globalThis.interactable=e=>{const r=e.getBoundingClientRect();const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return h===e||e.contains(h)};
        const target=await prepareLoginSubmitControl(document.querySelector('input[name="current-password"]'));
        return target?.value??null;
      })()`;
      assert.equal(await page.evaluate(evaluate), "validate");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      assert.equal(await page.locator("body").getAttribute("data-submitted"), "validate");
      await page.locator('button[value="validate"]').evaluate(button => button.after(button.cloneNode(true)));
      assert.equal(await page.evaluate(evaluate), null, "two password validation controls require disambiguation");
      await page.unrouteAll();
    }
  } finally { await browser.close(); }
});
