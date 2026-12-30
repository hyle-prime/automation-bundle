import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { chromium } from "playwright";
import { CHATGPT_EXTENSION_SELECTORS, classifyChatGptExtensionSnapshot } from "./core/chatgptExtensionStateDetector.js";
import { classifyChatGptStateSnapshot, CHATGPT_SELECTORS } from "./core/chatgptStateDetector.js";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
function functionSource(name: string, next: string) {
  const start = source.search(new RegExp(`^  (?:async )?function ${name}\\(`, "m"));
  const end = source.search(new RegExp(`^  (?:async )?function ${next}\\(`, "m"));
  assert.ok(start >= 0 && end > start, name);
  return source.slice(start, end);
}
const challengesStart = source.indexOf("  const HARD_MANUAL_CHALLENGES = [");
const challengesEnd = source.indexOf("\n  ];", challengesStart) + "\n  ];".length;
const detector = functionSource("detectState", "hasContextualPaymentSurface");
const rendered = functionSource("rendered", "writableInput");
const elementText = functionSource("elementText", "hasVisible");
const totp = functionSource("fillTotpStep", "createRegistrationTransitionWatch");
const passwordLabel = source.match(/^  const REGISTRATION_PASSWORD_CHOICE = .+;$/m)![0];
const thaiLabel = "ดำเนินการต่อด้วยรหัสผ่าน";
const form = `<h1>ตรวจสอบกล่องข้อความของคุณ</h1><form>
  <input type="text" name="code" autocomplete="one-time-code" inputmode="numeric" placeholder="รหัส">
  <button type="submit" name="intent" value="validate">ดำเนินการต่อ</button>
  <button type="submit" name="intent" value="resend">ส่งอีเมลซ้ำ</button>
  <a href="/log-in/password">${thaiLabel}</a>
</form>`;

test("observed email verification DOM selects its password link and never fills the email code", async t => {
  const executablePath = [chromium.executablePath(), "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(existsSync);
  assert.ok(executablePath);
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const cases = [
      { name: "Thai email verification", html: form, state: "email_verification_step" },
      { name: "English email verification", html: form.replace(thaiLabel, "Continue with password"), state: "email_verification_step" },
      { name: "Vietnamese email verification", html: form.replace(thaiLabel, "Tiếp tục với mật khẩu"), state: "email_verification_step" },
      { name: "missing password alternative", html: form.replace(/<a.*?<\/a>/, ""), state: "manual_action_required" },
      { name: "duplicate visible alternatives", html: form + `<a href="/log-in/password">${thaiLabel}</a>`, state: "manual_action_required" },
      { name: "hidden duplicate", html: form + `<a href="/log-in/password" hidden>${thaiLabel}</a>`, state: "email_verification_step" },
      { name: "foreign destination", html: form.replace('href="/log-in/password"', 'href="https://example.invalid/log-in/password"'), state: "manual_action_required" },
      { name: "disabled alternative", html: form.replace('<a href=', '<a aria-disabled="true" href='), state: "manual_action_required" },
      { name: "security challenge", html: "<p>Verify you are human</p>" + form, state: "manual_action_required" }
    ];
    for (const fixture of cases) await t.test(fixture.name, async () => {
      const context = await browser.newContext({ viewport: { width: 624, height: 937 } });
      try {
        const page = await context.newPage();
        await page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: fixture.html }));
        await page.goto("https://auth.openai.com/email-verification");
        const result = await page.evaluate(({ detector, rendered, elementText, challenges, passwordLabel, totp, selectors }) => {
          const setup = `
            const SELECTORS = ${JSON.stringify(selectors)};
            ${challenges}
            ${passwordLabel}
            ${rendered}
            ${elementText}
            let lastManualActionReason = "", automationOwnershipLost = false;
            const INVALID_TOTP = /invalid code/i, INVALID_CREDENTIALS = /incorrect password/i;
            const ALTERNATE_AUTH_METHOD = /passkey|security key|try another method/i;
            const visibleText = () => document.body.innerText;
            const hasRendered = selectors => selectors.some(selector => [...document.querySelectorAll(selector)].some(rendered));
            const urlKind = () => "chatgpt", loginEntryCandidates = () => [];
            const hasLoginFormRendered = () => true, claimFreeOfferButton = () => null, buttonByTextRendered = () => null;
            const hasContextualPaymentSurface = () => false;
            const interactable = element => {
              const r = element.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return hit === element || element.contains(hit);
            };
            const authorizeUntilStoppedAction = async () => true;
            const notes = [], config = {};
            let clicks = 0, codeRequests = 0;
            const sendState = async (_config, _state, note) => notes.push(note);
            const requestTotpCode = async () => { codeRequests++; throw new Error("Email codes must not request TOTP"); };
            const loginStateWaitOptions = (_config, _recovery, options) => options;
            const waitForState = async () => detectState();
            const activateLoginPointer = async (element, capture) => {
              element.addEventListener("click", event => event.preventDefault(), { once: true });
              element.click(); clicks++;
              history.replaceState(null, "", "/log-in/password");
              document.body.innerHTML = '<form><input name="current-password" type="password"><button type="submit">Continue</button></form>';
              capture({ok:true,inputDispatched:true}); return true;
            };
            ${detector}
            ${totp}
            return { detectState, continueLoginWithPassword, fillTotpStep, config, counts: () => ({ clicks, codeRequests, notes }) };
          `;
          return (async () => {
            const api = new Function(setup)();
            const initial = api.detectState();
            const refusedTotp = await api.fillTotpStep(api.config, false, {});
            const emailCodeValue = (document.querySelector('input[name="code"]') as HTMLInputElement).value;
            const next = await api.continueLoginWithPassword(api.config, {});
            return { initial, refusedTotp, emailCodeValue, next, ...api.counts() };
          })();
        }, { detector, rendered, elementText, challenges: source.slice(challengesStart, challengesEnd), passwordLabel, totp, selectors: CHATGPT_EXTENSION_SELECTORS });
        assert.equal(result.initial, fixture.state);
        assert.equal(result.refusedTotp, fixture.state);
        assert.equal(result.emailCodeValue, "");
        assert.equal(result.codeRequests, 0);
        assert.equal(result.next, fixture.state === "email_verification_step" ? "password_step" : fixture.state);
        assert.equal(result.clicks, fixture.state === "email_verification_step" ? 1 : 0);
      } finally { await context.close(); }
    });
  } finally { await browser.close(); }
});

test("snapshot classifiers distinguish email verification from authenticator OTP", () => {
  for (const text of ["ตรวจสอบกล่องข้อความของคุณ", "Check your email", "Email verification Incorrect code"]) {
    assert.equal(classifyChatGptExtensionSnapshot({ url: "https://auth.openai.com/email-verification", bodyText: text, visibleSelectors: [CHATGPT_EXTENSION_SELECTORS.totpInput[0]] }), "email_verification_step");
    assert.equal(classifyChatGptStateSnapshot({ url: "https://auth.openai.com/email-verification", bodyText: text, visibleSelectors: [CHATGPT_SELECTORS.totpInput[0]] }).state, "email_verification_step");
  }
  assert.equal(classifyChatGptStateSnapshot({ url: "https://auth.openai.com/email-verification", bodyText: "Check your email Phone verification", visibleSelectors: [CHATGPT_SELECTORS.totpInput[0]] }).state, "manual_action_required");
  assert.equal(classifyChatGptExtensionSnapshot({ url: "https://auth.openai.com/mfa-challenge/example", bodyText: "Verify your identity", visibleSelectors: [CHATGPT_EXTENSION_SELECTORS.totpInput[0]] }), "totp_step");
});

test("login follows either email to password or email verification to password before OTP", async () => {
  const start = source.indexOf("  async function runLogin(config) {");
  const end = source.indexOf("\n  let runInProgress", start);
  for (const alternative of [false, true]) {
    const actions: string[] = [];
    await runInNewContext(`${source.slice(start, end)}\nrunLogin({ loginExpiresAt: 1000, mode: "login" });`, {
      Date: { now: () => 0 }, TIMEOUTS: { extensionBootMs: 1 },
      diagnoseLoginWorkerVersion: async () => undefined,
      waitForState: async () => "email_step", loginStateWaitOptions: () => ({}),
      sendState: async () => undefined,
      fillEmailStep: async () => { actions.push("email"); return alternative ? "email_verification_step" : "password_step"; },
      continueLoginWithPassword: async () => { actions.push("password_choice"); return "password_step"; },
      fillPasswordStep: async () => { actions.push("password"); return "totp_step"; },
      fillTotpStep: async () => { actions.push("otp"); return "logged_in"; },
      finishLoggedIn: async () => "done", lastManualActionReason: ""
    });
    assert.deepEqual(actions, alternative ? ["email", "password_choice", "password", "otp"] : ["email", "password", "otp"]);
  }
});

test("a password link with an uncertain dispatch is observed without a second click", async () => {
  let clicks = 0;
  const link = { isConnected: true };
  const continuation = functionSource("continueLoginWithPassword", "hasContextualPaymentSurface");
  const api = runInNewContext(`${continuation}\n({continueLoginWithPassword})`, {
    detectState: () => "email_verification_step", loginPasswordChoice: () => link,
    authorizeUntilStoppedAction: async () => true, automationOwnershipLost: false,
    interactable: () => true, activateLoginPointer: async () => { clicks++; throw new Error("Navigation closed channel"); },
    sendState: async () => undefined, waitForState: async () => "email_verification_step", loginStateWaitOptions: () => ({})
  });
  const config = {};
  await api.continueLoginWithPassword(config, {});
  await api.continueLoginWithPassword(config, {});
  assert.equal(clicks, 1);
});

test("navigation to email verification while waiting for an OTP input releases no TOTP code", async () => {
  let detections = 0;
  const api = runInNewContext(`${totp}\n({fillTotpStep})`, {
    detectState: () => ++detections === 1 ? "totp_step" : "email_verification_step",
    SELECTORS: { totpInput: [] }, TIMEOUTS: { totpStepMs: 1 },
    waitForVisible: async () => ({ value: "" }),
    requestTotpCode: async () => assert.fail("The email verification input must not request an authenticator code")
  });
  assert.equal(await api.fillTotpStep({}, false, {}), "email_verification_step");
});
