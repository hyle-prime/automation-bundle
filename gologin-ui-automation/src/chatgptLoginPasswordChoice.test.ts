import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createHash, webcrypto } from "node:crypto";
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
      { name: "email verification after TOTP survives reload", html: form, state: "manual_action_required", marker: "job-a", nonce: "job-a", mode: "login", expectedReason: "email_verification_after_totp" },
      { name: "a different job cannot reuse the TOTP marker", html: form, state: "email_verification_step", marker: "job-a", nonce: "job-b", mode: "login" },
      { name: "registration ignores the login TOTP marker", html: form, state: "email_verification_step", marker: "job-a", nonce: "job-a", mode: "registration" },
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
        if (fixture.marker) {
          await page.evaluate(async marker => {
            const bytes = new TextEncoder().encode(`gla-login-totp:${marker}`);
            const digest = await crypto.subtle.digest("SHA-256", bytes);
            const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
            sessionStorage.setItem("gla_login_totp_submitted_marker", hex);
          }, fixture.marker);
          await page.reload();
        }
        const result = await page.evaluate(async ({ detector, rendered, elementText, challenges, passwordLabel, totp, selectors, nonce, mode }) => {
          const markerBytes = nonce ? new TextEncoder().encode(`gla-login-totp:${nonce}`) : null;
          const markerDigest = markerBytes ? await crypto.subtle.digest("SHA-256", markerBytes) : null;
          const markerHex = markerDigest ? Array.from(new Uint8Array(markerDigest), byte => byte.toString(16).padStart(2, "0")).join("") : "";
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
            const notes = [], config = { nonce: ${JSON.stringify(nonce)}, mode: ${JSON.stringify(mode)}, loginTotpMarker: ${JSON.stringify(markerHex)} };
            let activeConfig = config;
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
            return { detectState, continueLoginWithPassword, fillTotpStep, config, counts: () => ({ clicks, codeRequests, notes, reason: lastManualActionReason }) };
          `;
          return (async () => {
            const api = new Function(setup)();
            const initial = api.detectState();
            const refusedTotp = await api.fillTotpStep(api.config, false, {});
            const emailCodeValue = (document.querySelector('input[name="code"]') as HTMLInputElement).value;
            const next = await api.continueLoginWithPassword(api.config, {});
            return { initial, refusedTotp, emailCodeValue, next, ...api.counts() };
          })();
        }, { detector, rendered, elementText, challenges: source.slice(challengesStart, challengesEnd), passwordLabel, totp, selectors: CHATGPT_EXTENSION_SELECTORS, nonce: fixture.nonce, mode: fixture.mode });
        assert.equal(result.initial, fixture.state);
        assert.equal(result.refusedTotp, fixture.state);
        assert.equal(result.emailCodeValue, "");
        assert.equal(result.codeRequests, 0);
        assert.equal(result.next, fixture.state === "email_verification_step" ? "password_step" : fixture.state);
        assert.equal(result.clicks, fixture.state === "email_verification_step" ? 1 : 0);
        if (fixture.expectedReason) assert.equal(result.reason, fixture.expectedReason);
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


test("TOTP login marks the job before dispatch and keeps it across navigation", async () => {
  const saved = new Map<string, string>();
  const input = { value: "", isConnected: true };
  let submitted = 0;
  const config = { mode: "login", nonce: "job-a" };
  const api = runInNewContext(`${totp}\n({fillTotpStep})`, {
    detectState: () => "totp_step",
    SELECTORS: { totpInput: [] }, TIMEOUTS: { totpStepMs: 1 },
    waitForVisible: async () => input,
    loginPreDispatchExhausted: async () => false,
    requestTotpCode: async () => "123456",
    fillInput: async (element: typeof input, value: string) => { element.value = value; return true; },
    authorizeUntilStoppedAction: async () => true,
    loginTotpMarkerFor: async () => "job-hash",
    submitClaimedLoginStep: async () => {
      submitted++;
      assert.equal(saved.get("gla_login_totp_submitted_marker"), "job-hash");
      return true;
    },
    waitForState: async () => "manual_action_required",
    loginStateWaitOptions: () => ({}), loginTransitionTimeout: () => 1, sendState: async () => undefined,
    sendAutomationSubmitReceipt: async () => true,
    automationOwnershipLost: false,
    window: { sessionStorage: { setItem: (key: string, value: string) => saved.set(key, value), getItem: (key: string) => saved.get(key) } }
  });
  assert.equal(await api.fillTotpStep(config, false, {}), "manual_action_required");
  assert.equal(submitted, 1);
  assert.equal(saved.get("gla_login_totp_submitted_marker"), "job-hash");
});

test("login reports the after-TOTP email verification reason and does not continue", async () => {
  const start = source.indexOf("  async function runLogin(config) {");
  const end = source.indexOf("\n  let runInProgress", start);
  const sent: Array<{state: string; notes: string}> = [];
  await runInNewContext(`${source.slice(start, end)}\nrunLogin({ loginExpiresAt: 1000, mode: "login" });`, {
    Date: { now: () => 0 }, TIMEOUTS: { extensionBootMs: 1 },
    diagnoseLoginWorkerVersion: async () => undefined,
    waitForState: async () => "manual_action_required", loginStateWaitOptions: () => ({}),
    sendState: async () => undefined,
    sendResult: async (_config: unknown, state: string, notes: string) => sent.push({state, notes}),
    lastManualActionReason: "email_verification_after_totp"
  });
  assert.deepEqual(sent, [{state: "manual_action_required", notes: "manual_action:email_verification_after_totp"}]);
});


test("first email verification continues through password and only the second after TOTP stops", async () => {
  const start = source.indexOf("  async function runLogin(config) {");
  const end = source.indexOf("\n  let runInProgress", start);
  const actions: string[] = [];
  const sent: Array<{state: string; notes: string}> = [];
  await runInNewContext(`${source.slice(start, end)}\nrunLogin({ loginExpiresAt: 1000, mode: "login" });`, {
    Date: { now: () => 0 }, TIMEOUTS: { extensionBootMs: 1 },
    diagnoseLoginWorkerVersion: async () => undefined,
    waitForState: async () => "email_step", loginStateWaitOptions: () => ({}),
    sendState: async () => undefined,
    fillEmailStep: async () => { actions.push("email"); return "email_verification_step"; },
    continueLoginWithPassword: async () => { actions.push("password_choice"); return "password_step"; },
    fillPasswordStep: async () => { actions.push("password"); return "totp_step"; },
    fillTotpStep: async () => { actions.push("totp"); return "manual_action_required"; },
    sendResult: async (_config: unknown, state: string, notes: string) => sent.push({state, notes}),
    lastManualActionReason: "email_verification_after_totp"
  });
  assert.deepEqual(actions, ["email", "password_choice", "password", "totp"]);
  assert.deepEqual(sent, [{state: "manual_action_required", notes: "manual_action:email_verification_after_totp"}]);
});


test("TOTP persistence stores a fingerprint, never the login nonce", async () => {
  const markerFunction = functionSource("loginTotpMarkerFor", "resolveConfig");
  const markerFor = runInNewContext(`${markerFunction}\nloginTotpMarkerFor`, {
    crypto: webcrypto, TextEncoder, Uint8Array
  });
  const nonce = "distinct-login-job";
  const marker = await markerFor(nonce);
  assert.equal(marker, createHash("sha256").update(`gla-login-totp:${nonce}`).digest("hex"));
  assert.notEqual(marker, nonce);
  assert.notEqual(marker, await markerFor("other-login-job"));
});


test("TOTP is not submitted if the navigation marker cannot be saved", async () => {
  let submitted = false;
  const input = { value: "", isConnected: true };
  const api = runInNewContext(`${totp}\n({fillTotpStep, reason: () => lastManualActionReason})`, {
    detectState: () => "totp_step", SELECTORS: { totpInput: [] }, TIMEOUTS: { totpStepMs: 1 },
    waitForVisible: async () => input, loginPreDispatchExhausted: async () => false,
    requestTotpCode: async () => "123456", fillInput: async (element: typeof input, value: string) => { element.value = value; return true; },
    authorizeUntilStoppedAction: async () => true, loginTotpMarkerFor: async () => "job-hash",
    submitClaimedLoginStep: async () => { submitted = true; return true; },
    lastManualActionReason: "",
    window: { sessionStorage: { setItem: () => { throw new Error("unavailable"); } } }
  });
  assert.equal(await api.fillTotpStep({ mode: "login", nonce: "job-a" }, false, {}), "manual_action_required");
  assert.equal(api.reason(), "totp_tracking_unavailable");
  assert.equal(submitted, false);
});


test("a definite pre-dispatch refusal clears only a newly created TOTP marker", async t => {
  for (const fixture of [
    { name: "refused before dispatch", prior: false, refused: true, retained: false },
    { name: "ambiguous dispatch", prior: false, refused: false, retained: true },
    { name: "previously submitted", prior: true, refused: true, retained: true }
  ]) await t.test(fixture.name, async () => {
    const saved = new Map<string, string>();
    if (fixture.prior) saved.set("gla_login_totp_submitted_marker", "job-hash");
    const input = { value: "", isConnected: true };
    const config: Record<string, unknown> = { mode: "login", nonce: "job-a" };
    const api = runInNewContext(`${totp}\n({fillTotpStep})`, {
      detectState: () => "totp_step", SELECTORS: { totpInput: [] }, TIMEOUTS: { totpStepMs: 1 },
      waitForVisible: async () => input, loginPreDispatchExhausted: async () => false,
      requestTotpCode: async () => "123456",
      fillInput: async (element: typeof input, value: string) => { element.value = value; return true; },
      authorizeUntilStoppedAction: async () => true, loginTotpMarkerFor: async () => "job-hash",
      submitClaimedLoginStep: async () => { config.loginTotpDefinitelyNotDispatched = fixture.refused; return false; },
      automationOwnershipLost: false, diagnoseLoginSubmit: async () => "not_dispatched", sendState: async () => undefined,
      window: { sessionStorage: {
        setItem: (key: string, value: string) => saved.set(key, value),
        getItem: (key: string) => saved.get(key),
        removeItem: (key: string) => saved.delete(key)
      } }
    });
    assert.equal(await api.fillTotpStep(config, false, {}), "totp_submit_failed");
    assert.equal(saved.has("gla_login_totp_submitted_marker"), fixture.retained);
    assert.equal(config.loginTotpSubmitted, fixture.retained);
  });
});
