import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");

function functionSource(name: string, next: string): string {
  const start = source.indexOf(`  function ${name}(`);
  const end = source.indexOf(`\n  function ${next}(`, start);
  assert.ok(start >= 0 && end > start, name);
  return source.slice(start, end);
}

const successPredicate = functionSource("explicitLoginSuccessRoute", "loginUrlStallDecision");
const stallDecision = functionSource("loginUrlStallDecision", "opaqueLoginWatchKey");
const readReloadCount = functionSource("readLoginUrlReloadCount", "writeLoginUrlReloadCount");
const writeReloadCount = functionSource("writeLoginUrlReloadCount", "clearLoginUrlReloadState");
const reloadValidity = functionSource("loginUrlReloadStillValid", "maybeReloadStalledLoginUrl");
const budgetClear = functionSource("loginUrlReloadBudgetShouldClear", "maybeReloadStalledLoginUrl");
const detectorStart = source.indexOf("  function detectState() {");
const detectorEnd = source.indexOf("\n  function loginPasswordChoice()", detectorStart);
assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);
const detector = source.slice(detectorStart, detectorEnd);

test("exact ChatGPT root and mweb fallback routes are explicit login-success signals", () => {
  const check = runInNewContext(`${successPredicate}\nisExplicitLoginSuccessUrl`, { URL, URLSearchParams, Set });
  assert.equal(check("https://chatgpt.com/"), true);
  assert.equal(check("https://chatgpt.com"), true);
  assert.equal(check("https://chatgpt.com/?mweb_fallback=1"), true);
  assert.equal(check("https://chatgpt.com/?x=1&mweb_fallback=1#ready"), false);
  assert.equal(check("https://chatgpt.com/?mweb_fallback=1#ready"), false);
  assert.equal(check("https://chatgpt.com/?mweb_fallback=1#gla_job=87904484641c96c599255ac1a64d4c51c9c3e943afaab5c3&gla_port=38476"), true);
  assert.equal(check("https://chatgpt.com/?mweb_fallback=1#gla_job=fixture_nonce_1234&gla_port=38476&gla_transport=dom"), true);
  assert.equal(check("https://chatgpt.com/?mweb_fallback=1#gla_job=fixture_nonce_1234&gla_port=38476&foreign=1"), false);
  assert.equal(check("https://chatgpt.com/?mweb_fallback=1#gla_job=fixture_nonce_1234&gla_job=other_nonce_5678&gla_port=38476"), false);
  assert.equal(check("https://user:password@chatgpt.com/?mweb_fallback=1#gla_job=fixture_nonce_1234&gla_port=38476"), false);
  assert.equal(check("https://chatgpt.com/?mweb_fallback=1#gla_job=short&gla_port=38476"), false);
  assert.equal(check("https://chatgpt.com/?mweb_fallback=1#gla_job=fixture_nonce_1234&gla_port=99999"), false);
  assert.equal(check("https://chatgpt.com/#gla_job=fixture_nonce_1234&gla_port=38476"), true);
  assert.equal(check("https://chatgpt.com/?model=auto"), false);
  assert.equal(check("https://chatgpt.com/#foreign"), false);
  assert.equal(check("https://chatgpt.com/c/example?mweb_fallback=1"), false);
  assert.equal(check("https://example.com/?mweb_fallback=1"), false);
  assert.equal(check("http://chatgpt.com/?mweb_fallback=1"), false);
});

test("active login detector accepts exact routes after TOTP", () => {
  const classify = (href: string) => runInNewContext(`${successPredicate}\n${detector}\ndetectState();`, {
    URL,
    URLSearchParams,
    Set,
    location: { href, hostname: "chatgpt.com" },
    activeConfig: { mode: "login", nonce: "fixture_nonce_1234", loginUrlAfterTotp: true },
    urlKind: () => "chatgpt",
    visibleText: () => "",
    visibleErrorText: () => "",
    SELECTORS: {
      totpInput: [], passwordInput: [], emailInput: [], loggedInNegative: [],
      loggedInProfileControl: [], loggedInComposerControl: []
    },
    hasRendered: () => false,
    HARD_MANUAL_CHALLENGES: [],
    loginPasswordChoice: () => null,
    INVALID_TOTP: /invalid code/i,
    INVALID_CREDENTIALS: /incorrect password/i,
    hasContextualPaymentSurface: () => false,
    ALTERNATE_AUTH_METHOD: /$a/,
    loginEntryCandidates: () => [],
    buttonByTextRendered: () => null,
    singleRenderedControlByText: (pattern: RegExp) => pattern.test("เปลี่ยนแพ็กเกจ") ? {} : null,
    hasLoginFormRendered: () => false,
    claimFreeOfferButton: () => null,
    lastManualActionReason: ""
  });
  assert.equal(classify("https://chatgpt.com/"), "logged_in");
  assert.equal(classify("https://chatgpt.com/?mweb_fallback=1"), "logged_in");
  assert.equal(classify("https://chatgpt.com/#gla_job=fixture_nonce_1234&gla_port=38476"), "logged_in");
});

test("before TOTP Thai account UI does not complete an active login", () => {
  const classify = (planLabel: string, loggedOut: boolean) => runInNewContext(
    `${successPredicate}\n${detector}\ndetectState();`,
    {
      URL,
      URLSearchParams,
      Set,
      location: { href: "https://chatgpt.com/", hostname: "chatgpt.com" },
      activeConfig: { mode: "login" },
      urlKind: () => "chatgpt",
      visibleText: () => "",
      visibleErrorText: () => "",
      SELECTORS: {
        totpInput: [], passwordInput: [], emailInput: [], loggedInNegative: [],
        loggedInProfileControl: [], loggedInComposerControl: []
      },
      hasRendered: () => false,
      HARD_MANUAL_CHALLENGES: [],
      loginPasswordChoice: () => null,
      INVALID_TOTP: /invalid code/i,
      INVALID_CREDENTIALS: /incorrect password/i,
      hasContextualPaymentSurface: () => false,
      ALTERNATE_AUTH_METHOD: /$a/,
      loginEntryCandidates: () => loggedOut ? [{}] : [],
      buttonByTextRendered: () => null,
      singleRenderedControlByText: (pattern: RegExp) => planLabel && pattern.test(planLabel) ? {} : null,
      hasLoginFormRendered: () => false,
      claimFreeOfferButton: () => null,
      lastManualActionReason: ""
    }
  );
  assert.equal(classify("ข้อเสนอฟรี", false), "unknown");
  assert.equal(classify("เปลี่ยนแพ็กเกจ", false), "unknown");
  assert.equal(classify("", true), "logged_out_home");
  assert.equal(classify("", false), "unknown");
});

test("phone verification copy does not override a rendered login credential field", () => {
  const classify = (hasEmail: boolean) => runInNewContext(
    `${successPredicate}\n${detector}\ndetectState();`,
    {
      URL,
      URLSearchParams,
      Set,
      location: { href: "https://chatgpt.com/auth/login?next=%2F", hostname: "chatgpt.com" },
      activeConfig: { mode: "login" },
      urlKind: () => "chatgpt",
      visibleText: () => "Log in or sign up Phone verification",
      visibleErrorText: () => "",
      SELECTORS: {
        totpInput: ["totp"], passwordInput: ["password"], emailInput: ["email"],
        loggedInNegative: [], loggedInProfileControl: [], loggedInComposerControl: []
      },
      hasRendered: (selectors: string[]) => hasEmail && selectors.includes("email"),
      HARD_MANUAL_CHALLENGES: [["phone_verification", /phone verification/i]],
      loginPasswordChoice: () => null,
      INVALID_TOTP: /invalid code/i,
      INVALID_CREDENTIALS: /incorrect password/i,
      hasContextualPaymentSurface: () => false,
      ALTERNATE_AUTH_METHOD: /$a/,
      loginEntryCandidates: () => [],
      buttonByTextRendered: () => null,
      singleRenderedControlByText: () => null,
      hasLoginFormRendered: () => hasEmail,
      claimFreeOfferButton: () => null,
      lastManualActionReason: ""
    }
  );
  assert.equal(classify(true), "email_step");
  assert.equal(classify(false), "manual_action_required");
});

test("mweb URL waits for authenticated evidence and cannot override login forms or challenges", () => {
  const classify = (options: { challenge?: boolean; email?: boolean; password?: boolean; payment?: boolean; passkey?: boolean; loggedOut?: boolean; authenticated?: boolean }) => runInNewContext(
    `${successPredicate}\n${detector}\ndetectState();`,
    {
      URL,
      URLSearchParams,
      Set,
      location: { href: "https://chatgpt.com/?mweb_fallback=1", hostname: "chatgpt.com" },
      activeConfig: { mode: "login" },
      urlKind: () => "chatgpt",
      visibleText: () => options.challenge ? "Verify you are human" : options.passkey ? "Try another method" : "",
      visibleErrorText: () => "",
      SELECTORS: {
        totpInput: ["totp"], passwordInput: ["password"], emailInput: ["email"],
        loggedInNegative: [], loggedInProfileControl: [], loggedInComposerControl: []
      },
      hasRendered: (selectors: string[]) => Boolean(options.password && selectors.includes("password") || options.email && selectors.includes("email")),
      HARD_MANUAL_CHALLENGES: [["human_verification", /verify you are human/i]],
      loginPasswordChoice: () => null,
      INVALID_TOTP: /invalid code/i,
      INVALID_CREDENTIALS: /incorrect password/i,
      hasContextualPaymentSurface: () => options.payment === true,
      ALTERNATE_AUTH_METHOD: /try another method/i,
      loginEntryCandidates: () => options.loggedOut ? [{}] : [],
      buttonByTextRendered: () => null,
      singleRenderedControlByText: () => options.authenticated ? {} : null,
      hasLoginFormRendered: () => options.password === true || options.email === true,
      claimFreeOfferButton: () => null,
      lastManualActionReason: ""
    }
  );
  assert.equal(classify({}), "unknown");
  assert.equal(classify({ email: true }), "email_step");
  assert.equal(classify({ challenge: true }), "manual_action_required");
  assert.equal(classify({ password: true }), "password_step");
  assert.equal(classify({ payment: true }), "manual_action_required");
  assert.equal(classify({ passkey: true }), "manual_action_required");
  assert.equal(classify({ loggedOut: true }), "logged_out_home");
  assert.equal(classify({ authenticated: true }), "unknown");
});

test("login URL watchdog reloads only after a stable 30-second stall and stays bounded", () => {
  const decide = runInNewContext(`${stallDecision}\nloginUrlStallDecision`, {
    LOGIN_URL_STALL_MS: 30_000,
    LOGIN_URL_STALL_MAX_RELOADS: 3
  });
  const base = {
    active: true,
    terminal: false,
    href: "https://auth.openai.com/log-in/password",
    observedHref: "https://auth.openai.com/log-in/password",
    state: "password_step",
    observedState: "password_step",
    elapsedMs: 30_000,
    reloadCount: 0
  };
  assert.equal(decide({ ...base, elapsedMs: 29_999 }), "wait");
  assert.equal(decide(base), "reload");
  assert.equal(decide({ ...base, href: "https://chatgpt.com/" }), "progress");
  assert.equal(decide({ ...base, state: "totp_step" }), "progress");
  assert.equal(decide({ ...base, terminal: true }), "inactive");
  assert.equal(decide({ ...base, active: false }), "inactive");
  assert.equal(decide({ ...base, reloadCount: 3 }), "limit");
});

test("reload budget is total per login job and does not reset when routes alternate", () => {
  const values = new Map<string, string>();
  const api = runInNewContext(`${readReloadCount}\n${writeReloadCount}\n({ readLoginUrlReloadCount, writeLoginUrlReloadCount });`, {
    JSON,
    LOGIN_URL_STALL_STORAGE_KEY: "watchdog",
    window: { sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); }
    } }
  });
  assert.equal(api.readLoginUrlReloadCount("job-a"), 0);
  assert.equal(api.writeLoginUrlReloadCount("job-a", 1), true);
  assert.equal(api.readLoginUrlReloadCount("job-a"), 1);
  assert.equal(api.writeLoginUrlReloadCount("job-a", 3), true);
  assert.equal(api.readLoginUrlReloadCount("job-a"), 3);
  assert.equal(api.readLoginUrlReloadCount("job-b"), 0);
});

test("scheduled reload is cancelled when ownership, URL, state or terminal status changes", () => {
  const valid = runInNewContext(`${reloadValidity}\nloginUrlReloadStillValid`);
  const base = {
    active: true,
    currentNonce: "job-a",
    scheduledNonce: "job-a",
    href: "https://auth.openai.com/log-in",
    scheduledHref: "https://auth.openai.com/log-in",
    state: "unknown",
    scheduledState: "unknown",
    terminal: false
  };
  assert.equal(valid(base), true);
  assert.equal(valid({ ...base, active: false }), false);
  assert.equal(valid({ ...base, currentNonce: "job-b" }), false);
  assert.equal(valid({ ...base, href: "https://chatgpt.com/" }), false);
  assert.equal(valid({ ...base, state: "password_step" }), false);
  assert.equal(valid({ ...base, terminal: true }), false);
});

test("transient terminal DOM does not reset the reload budget for the same live job", () => {
  const shouldClear = runInNewContext(`${budgetClear}\nloginUrlReloadBudgetShouldClear`);
  assert.equal(shouldClear({ jobEnded: false, previousJobKey: "job-a", currentJobKey: "job-a", terminal: true }), false);
  assert.equal(shouldClear({ jobEnded: false, previousJobKey: "job-a", currentJobKey: "job-b", terminal: false }), true);
  assert.equal(shouldClear({ jobEnded: true, previousJobKey: "job-a", currentJobKey: "job-a", terminal: false }), true);
});
