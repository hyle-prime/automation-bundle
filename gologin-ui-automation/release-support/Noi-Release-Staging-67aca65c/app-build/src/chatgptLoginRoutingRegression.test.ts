import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";

type LoginSnapshot = {
  href: string;
  text?: string;
  renderedSelectors?: string[];
  renderedActions?: string[];
  offerLikely?: boolean;
};

async function helperSource(): Promise<string> {
  return readFile(join(
    process.cwd(),
    "extensions",
    "chatgpt-login-helper",
    "content.js"
  ), "utf8");
}

function loginDetectorSource(source: string): string {
  const challengesStart = source.indexOf("  const HARD_MANUAL_CHALLENGES = [");
  const challengesEnd = source.indexOf("\n  ];", challengesStart) + "\n  ];".length;
  const detectorStart = source.indexOf("  function detectState() {");
  const detectorEnd = source.indexOf("\n  function renderedMatches", detectorStart);
  assert.ok(challengesStart >= 0 && challengesEnd > challengesStart);
  assert.ok(detectorStart >= 0 && detectorEnd > detectorStart);
  return [source.slice(challengesStart, challengesEnd), source.slice(detectorStart, detectorEnd)].join("\n");
}

function detectLoginState(source: string, snapshot: LoginSnapshot): string {
  const selectors = {
    totpInput: ["totp-input"],
    passwordInput: ["password-input"],
    emailInput: ["email-input"],
    loggedOutHome: ["login-cta"],
    loggedInNegative: ["login-cta", "signup-cta"],
    loggedInProfileControl: ["profile-control"],
    loggedInComposerControl: ["composer-control"]
  };
  const rendered = new Set(snapshot.renderedSelectors ?? []);
  const actions = snapshot.renderedActions ?? [];
  const hostname = new URL(snapshot.href).hostname;
  return runInNewContext([
    loginDetectorSource(source),
    "detectState();"
  ].join("\n"), {
    SELECTORS: selectors,
    location: { href: snapshot.href, hostname },
    urlKind: () => "chatgpt",
    visibleText: () => snapshot.text ?? "",
    document: { querySelectorAll: () => [] },
    rendered: () => false,
    hasRendered(requested: string[]) {
      return requested.some((selector) => rendered.has(selector));
    },
    loginEntryCandidates: () => rendered.has("login-cta") || actions.some(text => /^(Log in|Login|ลงชื่อเข้าใช้)$/i.test(text)) ? [{}] : [],
    buttonByTextRendered(pattern: RegExp) {
      return actions.some((text) => {
        pattern.lastIndex = 0;
        return pattern.test(text);
      }) ? {} : null;
    },
    singleRenderedControlByText(pattern: RegExp) {
      const matches = actions.filter((text) => { pattern.lastIndex = 0; return pattern.test(text); });
      return matches.length === 1 ? {} : null;
    },
    hasLoginFormRendered() {
      return selectors.emailInput.concat(selectors.passwordInput, selectors.totpInput)
        .some((selector) => rendered.has(selector));
    },
    claimFreeOfferButton: () => snapshot.offerLikely === true ? {} : null,
    INVALID_TOTP: /$a/,
    INVALID_CREDENTIALS: /$a/,
    ALTERNATE_AUTH_METHOD: /try another method/i,
    lastManualActionReason: ""
  });
}

test("login routing leaves a promo shell and anonymous composer pending", async () => {
  const source = await helperSource();
  assert.equal(detectLoginState(source, {
    href: "https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing",
    text: "ChatGPT Plans Plus free for 1 month Claim free offer",
    offerLikely: true
  }), "unknown");
  assert.equal(detectLoginState(source, {
    href: "https://chatgpt.com/",
    renderedSelectors: ["composer-control"],
    text: "What are you working on?"
  }), "unknown");
});

test("login routing recognizes a rendered covered Login action before authenticated signals", async () => {
  const source = await helperSource();
  assert.equal(detectLoginState(source, {
    href: "https://chatgpt.com/",
    renderedSelectors: ["login-cta", "composer-control"],
    text: "What are you working on?"
  }), "logged_out_home");
});

test("login routing observes email after an initial unknown page without restarting", async () => {
  const source = await helperSource();
  const pending: LoginSnapshot = { href: "https://chatgpt.com/", text: "Loading" };
  const email: LoginSnapshot = {
    href: "https://auth.openai.com/log-in",
    text: "Log in or sign up Email address Continue",
    renderedSelectors: ["email-input"]
  };
  assert.equal(detectLoginState(source, pending), "unknown");
  assert.equal(detectLoginState(source, email), "email_step");
  assert.match(source, /state = nextState \|\| "unknown";\s*continue;/);
});

test("login routing requires both profile and composer controls for a strong authenticated shell", async () => {
  const source = await helperSource();
  assert.equal(detectLoginState(source, {
    href: "https://chatgpt.com/",
    renderedSelectors: ["profile-control", "composer-control"],
    text: "Where should we begin?"
  }), "logged_in");
  assert.equal(detectLoginState(source, {
    href: "https://chatgpt.com/",
    renderedSelectors: ["profile-control", "composer-control"],
    text: "Verify you are human"
  }), "manual_action_required");
});

test("finishLoggedIn rechecks the page after its async phase lookup", async () => {
  const source = await helperSource();
  const start = source.indexOf("  async function finishLoggedIn(config) {");
  const end = source.indexOf("\n  async function activateLoginHome", start);
  assert.ok(start >= 0 && end > start);
  const observedStates = ["logged_in", "email_step"];
  let results = 0;
  const result = await runInNewContext([
    source.slice(start, end),
    "finishLoggedIn({});"
  ].join("\n"), {
    detectState: () => observedStates.shift() || "email_step",
    SESSION_PHASE_KEY: "fixture-phase",
    sessionGet: async () => "",
    claimFreeOfferButton: () => null,
    sendResult: async () => { results += 1; },
    sendState: async () => undefined,
    updateMarker: () => undefined,
    sleep: async () => undefined,
    captureClaimScreenshot: async () => ({ ok: false }),
    isLoginResumeState: (state: string) => ["logged_out_home", "email_step", "password_step", "totp_step"].includes(state)
  });
  assert.equal(result, "email_step");
  assert.equal(results, 0);
});

test("claim loop gives a detected manual challenge precedence over claim completion", async () => {
  const source = await helperSource();
  const start = source.indexOf("  async function clickClaimOfferAndWait(timeoutMs) {");
  const end = source.indexOf("\n  function detectState()", start);
  assert.ok(start >= 0 && end > start);
  const claimLoop = source.slice(start, end);
  assert.match(claimLoop, /if \(currentState === "manual_action_required"\) return currentState;/);
  assert.match(claimLoop, /if \(state === "manual_action_required"\) return state;/);
  assert.doesNotMatch(claimLoop, /if \(clickedFinal\) return "claim_offer_completed"/);
});

test("running login resumes email after a stale authenticated observation without terminating the job", async () => {
  const source = await helperSource();
  const start = source.indexOf("  async function runLogin(config) {");
  const end = source.indexOf("\n  let runInProgress", start);
  assert.ok(start >= 0 && end > start);
  for (const initial of ["unknown", "logged_in", "offer_prompt"]) {
    let clock = 0;
    let waits = 0;
    let finishes = 0;
    let emailFills = 0;
    const results: string[] = [];
    await runInNewContext(`${source.slice(start, end)}\nrunLogin({ loginExpiresAt: 100 });`, {
      Date: { now: () => clock++ },
      TIMEOUTS: { extensionBootMs: 1, pollMs: 1 },
      diagnoseLoginWorkerVersion: async () => undefined,
    loginStateWaitOptions: (_config: unknown, _recovery: unknown, options: unknown) => options,
      waitForState: async () => waits++ === 0 ? initial : "email_step",
      sendState: async () => undefined,
      finishLoggedIn: async () => {
        finishes++;
        if (initial !== "unknown" && finishes === 1) return "unknown";
        results.push("verified_login");
        return "done";
      },
      fillEmailStep: async () => { emailFills++; return "logged_in"; },
      sendResult: async (_config: unknown, state: string) => { results.push(state); },
      sleep: async () => undefined,
      lastManualActionReason: ""
    });
    assert.equal(emailFills, 1, initial);
    assert.deepEqual(results, ["verified_login"], initial);
    assert.ok(clock < 100, "must finish without reaching retry deadline");
  }
});

test("running login stops for a real security challenge without requesting credentials", async () => {
  const source = await helperSource();
  const start = source.indexOf("  async function runLogin(config) {");
  const end = source.indexOf("\n  let runInProgress", start);
  const results: string[] = [];
  await runInNewContext(`${source.slice(start, end)}\nrunLogin({ loginExpiresAt: 100 });`, {
    Date: { now: () => 0 },
    TIMEOUTS: { extensionBootMs: 1 },
    diagnoseLoginWorkerVersion: async () => undefined,
    loginStateWaitOptions: (_config: unknown, _recovery: unknown, options: unknown) => options,
    waitForState: async () => "manual_action_required",
    sendState: async () => undefined,
    lastManualActionReason: "human_verification",
    fillEmailStep: async () => { assert.fail("challenge cannot release credentials"); },
    sendResult: async (_config: unknown, state: string, note: string) => { results.push(state, note); }
  });
  assert.deepEqual(results, ["manual_action_required", "manual_action:human_verification"]);
});

test("auth login suppresses an untyped manual state and resumes the email step", async () => {
  const source = await helperSource();
  const start = source.indexOf("  async function runLogin(config) {");
  const end = source.indexOf("\n  let runInProgress", start);
  let clock = 0;
  let waits = 0;
  let emailFills = 0;
  const states: string[] = [];
  const results: string[] = [];
  await runInNewContext(`${source.slice(start, end)}\nrunLogin({ loginExpiresAt: 100 });`, {
    Date: { now: () => clock++ },
    TIMEOUTS: { extensionBootMs: 1, pollMs: 1 },
    location: { hostname: "chatgpt.com", pathname: "/auth/login" },
    visibleText: () => "Log in or sign up",
    HARD_MANUAL_CHALLENGES: [],
    diagnoseLoginWorkerVersion: async () => undefined,
    loginStateWaitOptions: (_config: unknown, _recovery: unknown, options: unknown) => options,
    waitForState: async () => waits++ === 0 ? "manual_action_required" : "email_step",
    sendState: async (_config: unknown, state: string, note: string) => { states.push(`${state}:${note}`); },
    fillEmailStep: async () => { emailFills++; return "logged_in"; },
    finishLoggedIn: async () => { results.push("verified_login"); return "done"; },
    sendResult: async (_config: unknown, state: string) => { results.push(state); },
    sleep: async () => undefined,
    lastManualActionReason: ""
  });
  assert.equal(emailFills, 1);
  assert.deepEqual(results, ["verified_login"]);
  assert.ok(states.some((entry) => entry === "unknown:auth_login_manual_suppressed:unknown"));
});
