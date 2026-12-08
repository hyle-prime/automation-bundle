import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { chromium, type Page, type CDPSession } from "playwright";

// Isolated fixture registration only; public mode stops at the empty email form.
const source = await readFile("extensions/chatgpt-login-helper/content.js", "utf8");
const trustedSource = await readFile("extensions/chatgpt-login-helper/trusted_input.js", "utf8");
const ast = ts.createSourceFile("content.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const declarations = new Map<string, string>();
const constants = new Map<string, string>();
function collect(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name) declarations.set(node.name.text, node.getText(ast));
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    constants.set(node.name.text, `const ${node.getText(ast)};`);
  }
  ts.forEachChild(node, collect);
}
collect(ast);
const requiredFunctions = [
  "rendered", "visible", "writableInput", "interactable", "elementText", "renderedMatches",
  "singleRenderedBySelector", "renderedControlsByText", "singleRenderedControlByText",
  "singleInteractableBySelector", "recoverHiddenCookieConsent", "registrationCookieRejectControl", "registrationCookieConsentModalCount", "registrationStateAfterCookieConsent",
  "registrationCookieConsentDialogs", "registrationActiveCookieConsentDialogs", "registrationHasUnknownBlockingDialog",
  "registrationSignupControl", "waitForRegistrationSignupEntry", "dismissRegistrationCookieConsent",
  "activateRegistrationSignupEntry", "activateRegistrationElement", "fillRegistrationInput",
  "registrationMfaAuthenticatorToggle"
];
const requiredConstants = ["SELECTORS", "LOGIN_COOKIE_REJECT", "SESSION_PHASE_KEY", "MFA_AUTHENTICATOR_NAME"];
const bundle = [...requiredConstants.map((name) => {
  assert.ok(constants.has(name), `Missing constant ${name}`); return constants.get(name);
}), ...requiredFunctions.map((name) => {
  assert.ok(declarations.has(name), `Missing function ${name}`); return declarations.get(name);
})].join("\n");
const marker = "00000000-0000-4000-8000-000000000001";

async function install(page: Page) {
  let session: CDPSession | undefined;
  const runtime: { lastError?: { message: string } } = {};
  const complete = (work: Promise<unknown>, done: (result?: unknown) => void) => {
    void work.then(done, () => {
      runtime.lastError = { message: "fixture_command_failed" };
      try { done(); } finally { delete runtime.lastError; }
    });
  };
  const sandbox = {
    setTimeout, clearTimeout,
    chrome: { runtime, debugger: {
      attach(_target: unknown, _version: string, done: () => void) {
        complete(page.context().newCDPSession(page).then((cdp) => { session = cdp; }), done);
      },
      sendCommand(_target: unknown, method: string, params: never, done: (result?: unknown) => void) {
        complete(session!.send(method as never, params), done);
      },
      detach(_target: unknown, done: () => void) { complete(session!.detach(), done); },
      onDetach: { addListener() {} }
    } },
    GlaTrustedInput: undefined as unknown as { dispatch(...args: unknown[]): Promise<unknown> }
  };
  runInNewContext(trustedSource, sandbox);
  await page.exposeFunction("fixtureTransport", (payload: unknown) => sandbox.GlaTrustedInput.dispatch(
    payload, { tab: { id: 1, windowId: 1 } }, async () => ({ ok: true })
  ));
  await page.evaluate(`${bundle}
    const TIMEOUTS = {pollMs:50};
    const REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS = 0;
    const REGISTRATION_BUTTON_DELAY_RANGE_MS = 0;
    const REGISTRATION_CHARACTER_DELAY_RANGE_MS = 0;
    const REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS = 0;
    let automationOwnershipLost = false;
    let lastManualActionReason = '';
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const sleepRandomDelay = async () => {};
    const sessionSet = async () => {};
    const sendState = async () => {};
    const updateMarker = () => {};
    const detectRegistrationState = () => document.querySelector('[data-fixture-challenge]')
      ? 'manual_action_required'
      : [...document.querySelectorAll('input[type=email]')].some(rendered)
        ? 'registration_email_step' : 'registration_signup_home';
    async function dispatch(element, value) {
      element.setAttribute('data-gla-trusted-target', '${marker}');
      try { return await window.fixtureTransport({token:'${marker}', action:value===undefined?'activate':'fill',mode:'insert',value,delays:[0]}); }
      finally {element.removeAttribute('data-gla-trusted-target');}
    }
    const activateTrustedElement = async element => (await dispatch(element)).ok;
    const fillTrustedInput = async (element, value) => (await dispatch(element,value)).ok;
    window.registrationCanary = {
      start: () => activateRegistrationSignupEntry({}),
      dismiss: () => dismissRegistrationCookieConsent(),
      fill: (selector,value) => fillRegistrationInput(document.querySelector(selector),value),
      activate: selector => activateRegistrationElement(document.querySelector(selector)),
      toggle: () => {const target=registrationMfaAuthenticatorToggle();return target?activateRegistrationElement(target):false;}
    };
  `);
}

const fixture = `<!doctype html><style>dialog[data-cookie-consent]{visibility:hidden}input{display:block}dialog{max-width:90vw}</style>
<button data-testid="signup-button" onclick="window.signupClicks++;document.querySelector('#auth').showModal()">Sign up for free</button>
<dialog data-cookie-consent><form method="dialog"><h2>We use cookies</h2><button>Reject non-essential</button></form></dialog>
<dialog id="auth"><input id="email" type="email"><input id="password" type="password"><input id="otp"><input id="name"><button id="continue" onclick="this.closest('dialog').close();document.querySelector('#settings').showModal()">Continue</button></dialog>
<dialog id="settings"><button role="switch" aria-label="Authenticator app" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">Authenticator app</button></dialog>
<script>window.signupClicks=0;document.querySelector('[data-cookie-consent]').showModal()</script>`;
const browser = await chromium.launch({ executablePath: process.env.GLA_CANARY_CHROMIUM || chromium.executablePath(), headless: false });
const results: Record<string, unknown>[] = [];
let stage = "fixtures";
try {
  const sizes = [{ width: 320, height: 80 }, { width: 500, height: 110 }, { width: 516, height: 170 }, { width: 640, height: 260 }];
  // Independent fixture contexts exercise the same 16-way workload, with no real credentials.
  const outcomes = await Promise.allSettled(Array.from({ length: 16 }, async (_, index) => {
    const size = sizes[index % sizes.length]!;
    const context = await browser.newContext({ viewport: size });
    let phase = "start";
    try {
      await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: fixture }));
      const page = await context.newPage();
      await page.goto("https://chatgpt.com/__registration_fixture__");
      if (index % 2 === 0) {
        await page.evaluate(() => {
          const entry = document.querySelector('[data-testid="signup-button"]') as HTMLElement;
          entry.removeAttribute('data-testid'); entry.className = 'wm-app-loginButton'; entry.textContent = 'Log in';
          entry.style.cssText = 'position:fixed;top:4px;right:4px;width:80px;height:44px';
          const heading = document.createElement('h1');
          heading.style.cssText = 'position:fixed;top:0;right:0;margin:0;width:100px;height:60px;z-index:2';
          heading.textContent = 'Welcome'; document.body.append(heading);
        });
      }
      await install(page);
      assert.equal(await page.evaluate("registrationCanary.start()"), "registration_email_step");
      assert.equal(await page.evaluate("window.signupClicks"), 1);
      phase = "resume-email-consent-check";
      assert.equal(await page.evaluate("registrationCanary.dismiss()"), true, "normal auth dialog without cookie must not block resumed email");
      phase = "fill";
      for (const [selector, value] of [["#email", "canary@example.invalid"], ["#password", "dummy-only"], ["#otp", "000000"], ["#name", "Fixture User"]]) {
        assert.equal(await page.evaluate(([selector, value]) => (window as any).registrationCanary.fill(selector, value), [selector, value]), true);
      }
      assert.equal(await page.evaluate("registrationCanary.activate('#continue')"), true);
      phase = "mfa-toggle-fixture";
      assert.equal(await page.evaluate("registrationCanary.toggle()"), true);
      assert.equal(await page.locator('[role="switch"]').getAttribute("aria-checked"), "true");
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [size.width, size.height]);
      results.push({ index, size, status: "pass", signupClicks: 1, fixtureInputFields: 4, fixtureToggle: true });
    } catch {
      results.push({ index, size, status: "failed", phase });
      throw new Error("registration_fixture_failed");
    } finally { await context.close(); }
  }));
  assert.equal(outcomes.filter(result => result.status === "rejected").length, 0);
  stage = "blocked-cookie";
  const blockedContext = await browser.newContext({ viewport: { width: 500, height: 110 } });
  try {
    await blockedContext.route("**/*", route => route.fulfill({ contentType: "text/html", body: fixture }));
    const page = await blockedContext.newPage();
    await page.goto("https://chatgpt.com/__registration_fixture__");
    await page.evaluate(() => document.querySelector("dialog[data-cookie-consent] form")!.addEventListener("submit", event => event.preventDefault()));
    await install(page);
    const state = await page.evaluate("registrationCanary.start()");
    const signupClicks = await page.evaluate("window.signupClicks");
    results.push({ test: "blocked-cookie", state, signupClicks });
    assert.equal(state, "manual_action_required");
    assert.equal(signupClicks, 0, "blocked consent must prevent even DOM fallback signup");
    assert.equal(await page.locator("dialog[data-cookie-consent]:modal").count(), 1);
  } finally { await blockedContext.close(); }
  for (const variant of ["desktop-banner", "security-modal", "mobile-covered-entry"]) {
    stage = variant;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: fixture }));
      const page = await context.newPage();
      await page.goto("https://chatgpt.com/__registration_fixture__");
      await page.evaluate((variant) => {
        const cookie = document.querySelector("dialog[data-cookie-consent]") as HTMLDialogElement;
        (window as any).cookieClicks = 0;
        cookie.addEventListener("click", () => { (window as any).cookieClicks++; });
        if (variant === "desktop-banner") {
          cookie.close(); cookie.style.visibility = "visible"; cookie.show();
        } else if (variant === "security-modal") {
          const challenge = document.createElement("dialog");
          challenge.dataset.fixtureChallenge = "true";
          challenge.textContent = "Verify you are human";
          document.body.append(challenge); challenge.showModal();
        } else {
          cookie.close();
          const signup = document.querySelector('[data-testid="signup-button"]') as HTMLElement;
          signup.removeAttribute('data-testid');
          signup.className = 'wm-app-loginButton';
          signup.textContent = 'Log in';
          signup.style.cssText = 'position:fixed;top:4px;right:4px;width:80px;height:44px';
          const heading = document.createElement('h1');
          heading.style.cssText = 'position:fixed;top:0;right:0;margin:0;width:100px;height:60px;z-index:2';
          heading.textContent = 'Welcome';
          document.body.append(heading);
        }
      }, variant);
      await install(page);
      const state = await page.evaluate("registrationCanary.start()");
      const signupClicks = await page.evaluate("window.signupClicks");
      const cookieClicks = await page.evaluate("window.cookieClicks");
      results.push({ test: variant, state, signupClicks, cookieClicks });
      if (variant === "desktop-banner" || variant === "mobile-covered-entry") {
        assert.equal(state, "registration_email_step");
        assert.equal(cookieClicks, variant === "desktop-banner" ? 1 : 0);
        assert.equal(signupClicks, 1);
      } else {
        assert.equal(state, "manual_action_required");
        assert.equal(cookieClicks, 0);
        assert.equal(signupClicks, 0);
        assert.equal(await page.locator("dialog[data-fixture-challenge]:modal").count(), 1);
      }
    } finally { await context.close(); }
  }
  if (process.argv.includes("--live-public")) {
    stage = "public-signup-entry";
    const context = await browser.newContext({ viewport: { width: 500, height: 110 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
      stage = "public-entry-selector";
      await page.locator("button.wm-app-loginButton:visible,button.wm-app-signupButton:visible").waitFor();
      await install(page);
      stage = "public-entry-activation";
      const state = await page.evaluate("registrationCanary.start()");
      results.push({test:"public-entry-state",state});
      assert.equal(state, "registration_email_step");
      const email = page.locator('input[type="email"]:visible');
      assert.equal(await email.evaluate(element => { (element as HTMLElement).focus();return document.activeElement===element; }), true);
      results.push({ test: "public-signup-entry", viewport: "500x110", emailVisible: true, emailFocused: true, credentialsSubmitted: false });
    } finally { await context.close(); }
  }
  console.log(JSON.stringify({ ok: true, results }, null, 2));
} catch (error) {
  const networkError = error instanceof Error ? error.message.match(/net::ERR_[A-Z_]+/)?.[0] : undefined;
  console.log(JSON.stringify({ ok: false, stage, networkError, results }, null, 2));
  process.exitCode = 1;
} finally { await browser.close(); }
