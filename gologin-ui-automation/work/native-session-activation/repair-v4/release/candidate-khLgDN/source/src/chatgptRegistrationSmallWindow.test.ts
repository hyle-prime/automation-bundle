import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

type Json = Record<string, any>;

const content = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8");

function section(start: string, end: string): string {
  const from = content.indexOf(start);
  const to = content.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing source section: ${start}`);
  return content.slice(from, to);
}

const consentStateSource = section(
  "  async function registrationStateAfterCookieConsent(expectedState)",
  "  async function waitForSingleRegistrationControl"
);
const consentDismissalSource = section(
  "  function registrationCookieConsentDialogs()",
  "  async function registrationStateAfterCookieConsent"
);
const runSource = section("  async function runRegistration(config)", "  async function runLogin(config)");

test("registration state delivery times out when Chrome drops the extension callback", async () => {
  const stateSource = section("  async function sendState(config, state, notes, domEvidence)", "  async function sendAutomationSubmitReceipt");
  const send = runInNewContext(`${stateSource}\nsendState;`, {
    updateMarker: () => {},
    sendRuntime: () => new Promise(() => {}),
    basePayload: () => ({}),
    setTimeout: (callback: () => void, ms: number) => {
      assert.equal(ms, 15_000);
      callback();
      return 1;
    },
    clearTimeout: () => {},
    waitForHoldRelease: () => { throw new Error("state should not enter hold"); }
  });
  assert.equal((await send({ port: 38476 }, "registration_email_step", "detected")).reason, "state_ack_timeout");
});

test("Thai DOM diagnostics stay within the bridge UTF-8 body limit without dropping email state", async () => {
  const stateSource = section("  async function sendState(config, state, notes, domEvidence)", "  async function sendAutomationSubmitReceipt");
  const evidence = { controls: [
    ...Array.from({ length: 30 }, () => ({ tag: "button", text: "ปฏิเสธส่วนที่ไม่สำคัญ".repeat(4) })),
    { tag: "input", type: "email", name: "email" }
  ] };
  let delivered: Json | undefined;
  const send = runInNewContext(`${stateSource}\nsendState;`, {
    updateMarker: () => {},
    sendRuntime: async (_type: string, payload: Json) => { delivered = payload; return { ok: true }; },
    basePayload: (_config: Json, state: string) => ({ state, nonce: "fixture" }),
    TextEncoder,
    setTimeout,
    clearTimeout
  });
  await send({ port: 38476 }, "registration_email_step", "detected", evidence);
  assert.equal(delivered?.state, "registration_email_step");
  assert.ok(Buffer.byteLength(JSON.stringify(delivered), "utf8") <= 4000);
  assert.equal(delivered?.domEvidence.controls[0].type, "email");
  assert.equal(evidence.controls.length, 31);
});

test("registration accepts the relay acknowledgement after ten seconds without sending the state twice", async () => {
  const stateSource = section("  async function sendState(config, state, notes, domEvidence)", "  async function sendAutomationSubmitReceipt");
  let calls = 0;
  let timerCleared = false;
  const send = runInNewContext(`${stateSource}\nsendState;`, {
    updateMarker: () => {},
    sendRuntime: async () => { calls += 1; return { ok: true }; },
    basePayload: () => ({}),
    setTimeout: (_callback: () => void, ms: number) => {
      assert.ok(ms > 10_000, "content timeout must allow the native relay to return first");
      return 1;
    },
    clearTimeout: () => { timerCleared = true; }
  });
  assert.equal((await send({ port: 38476 }, "registration_email_step", "detected")).ok, true);
  assert.equal(calls, 1);
  assert.equal(timerCleared, true);
});

test("registration drops oversized headings as well as controls while preserving workflow state", async () => {
  const stateSource = section("  async function sendState(config, state, notes, domEvidence)", "  async function sendAutomationSubmitReceipt");
  let delivered: Json | undefined;
  const send = runInNewContext(`${stateSource}\nsendState;`, {
    updateMarker: () => {},
    sendRuntime: async (_type: string, payload: Json) => { delivered = payload; return { ok: true }; },
    basePayload: (_config: Json, state: string) => ({ state, nonce: "fixture" }),
    TextEncoder,
    setTimeout,
    clearTimeout
  });
  await send({ port: 38476 }, "registration_email_step", "detected", { headings: ["เราใช้คุกกี้".repeat(300)], controls: [] });
  assert.equal(delivered?.state, "registration_email_step");
  assert.equal(delivered?.domEvidence, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(delivered), "utf8") < 4096);
});

test("registration never clicks a reject label outside an identified consent dialog", () => {
  let lookups = 0;
  const resolve = runInNewContext(`${consentDismissalSource}\nregistrationCookieRejectControl;`, {
    document: { querySelectorAll: () => [] },
    rendered: () => true,
    recoverHiddenCookieConsent: () => false,
    singleRenderedControlByText: () => { lookups += 1; return { click() {} }; },
    LOGIN_COOKIE_REJECT: /Reject non-essential/
  });
  assert.equal(resolve(), null);
  assert.equal(lookups, 0);
});

test("registration retries a rejected oversized diagnostic once without replaying a form action", async () => {
  const stateSource = section("  async function sendState(config, state, notes, domEvidence)", "  async function sendAutomationSubmitReceipt");
  const payloads: Json[] = [];
  const send = runInNewContext(`${stateSource}\nsendState;`, {
    updateMarker: () => {},
    sendRuntime: async (_type: string, payload: Json) => {
      payloads.push(JSON.parse(JSON.stringify(payload)));
      return payloads.length === 1 ? { ok: false, reason: "request_too_large" } : { ok: true };
    },
    basePayload: (_config: Json, state: string) => ({ state, nonce: "fixture" }),
    TextEncoder,
    setTimeout,
    clearTimeout
  });
  assert.equal((await send({ port: 38476 }, "registration_email_step", "detected", { controls: [] })).ok, true);
  assert.equal(payloads.length, 2);
  assert.ok(payloads[0]?.domEvidence);
  assert.equal(payloads[1]?.domEvidence, undefined);
  assert.equal(payloads[1]?.state, "registration_email_step");
});

test("registration recognizes the observed Thai cookie modal and dismisses only its reject button", async () => {
  let visible = true;
  const heading = { innerText: "เราใช้คุกกี้" };
  const reject = { innerText: "ปฏิเสธส่วนที่ไม่สำคัญ" };
  const banner = {
    querySelectorAll: () => [heading],
    getAttribute: (name: string) => name === "aria-modal" ? "true" : null,
    matches: () => false
  };
  const context: Json = {
    document: {
      querySelectorAll(selector: string) {
        if (selector === '[role="dialog"][aria-modal="true"]') return visible ? [banner] : [];
        return [];
      }
    },
    rendered: (element: unknown) => visible && element === banner,
    elementText: (element: Json) => element.innerText || "",
    LOGIN_COOKIE_REJECT: /^(?:ปฏิเสธส่วนที่ไม่สำคัญ)$/u,
    singleRenderedControlByText(pattern: RegExp, _selector: string, root: unknown) {
      return visible && root === banner && pattern.test(reject.innerText) ? reject : null;
    },
    recoverHiddenCookieConsent: () => false,
    activateRegistrationElement: async (element: unknown) => {
      assert.equal(element, reject);
      visible = false;
      return true;
    },
    REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS: 0,
    Date,
    sleep: async () => {},
    console: { info() {} }
  };
  const detect = runInNewContext(`${consentDismissalSource}\n({ known: registrationCookieConsentDialogs, blocked: registrationHasUnknownBlockingDialog, dismiss: dismissRegistrationCookieConsent });`, context) as Json;
  assert.equal(detect.known().length, 1);
  assert.equal(detect.blocked(), false);
  assert.equal(await detect.dismiss(), true);
  assert.equal(detect.known().length, 0);
});

test("registration resolves the exact mobile entry when layout hit testing misses, but never behind a modal", () => {
  const resolver = section("  function registrationSignupControl()", "  async function waitForRegistrationSignupEntry");
  const target = { tagName: "BUTTON" };
  for (const scenario of ["covered", "foreign-modal", "cookie-modal", "wrong-origin", "ambiguous"]) {
    const context = {
      location: { hostname: scenario === "wrong-origin" ? "auth.openai.com" : "chatgpt.com" },
      registrationHasUnknownBlockingDialog: () => scenario === "foreign-modal",
      registrationCookieConsentModalCount: () => scenario === "cookie-modal" ? 1 : 0,
      SELECTORS: { registrationSignup: ["signup"], loggedOutHome: ["login"] },
      singleRenderedControlByText: () => null,
      singleInteractableBySelector: () => null,
      singleRenderedBySelector: (selectors: string[]) => selectors[0] === "button.wm-app-loginButton" && scenario !== "ambiguous" ? target : null
    };
    const resolve = runInNewContext(`${resolver}\nregistrationSignupControl`, context);
    assert.equal(resolve(), scenario === "covered" ? target : null, scenario);
  }
});

test("registration does not click Sign up or use its DOM fallback while known cookie consent remains", async () => {
  let signupLookups = 0;
  let activationCalls = 0;
  const context: Json = {
    lastManualActionReason: "",
    dismissRegistrationCookieConsent: async () => false,
    detectRegistrationState: () => "registration_signup_home",
    registrationSignupControl: () => {
      signupLookups += 1;
      return {};
    },
    activateRegistrationElement: async () => {
      activationCalls += 1;
      return true;
    },
    waitForRegistrationSignupEntry: async () => "registration_email_step",
    sessionSet: async () => {},
    SESSION_PHASE_KEY: "phase",
    sendState: async () => {}
  };
  const activate = runInNewContext(`${consentStateSource}\nactivateRegistrationSignupEntry;`, context);

  assert.equal(await activate({}), "manual_action_required");
  assert.equal(context.lastManualActionReason, "registration_cookie_consent_not_dismissed");
  assert.equal(signupLookups, 0);
  assert.equal(activationCalls, 0);
});

test("registration consent dismissal preserves a visible non-modal cookie banner and scopes its reject action", async () => {
  let visible = true;
  let root: unknown = null;
  let activatedRoot: unknown = null;
  const cookieDialog = { matches: () => false };
  const reject = { scrollIntoView() {}, click() { visible = false; } };
  const dismiss = runInNewContext(`${consentDismissalSource}\ndismissRegistrationCookieConsent;`, {
    document: {
      querySelectorAll(selector: string) {
        if (selector === "dialog[data-cookie-consent]") return [cookieDialog];
        return [];
      }
    },
    rendered: () => visible,
    recoverHiddenCookieConsent: () => false,
    singleRenderedControlByText(_pattern: RegExp, _selector: string, candidateRoot: unknown) {
      root = candidateRoot;
      return visible && candidateRoot === cookieDialog ? reject : null;
    },
    LOGIN_COOKIE_REJECT: /Reject non-essential/,
    Date,
    sleep: async () => {},
    activateRegistrationElement: async () => {
      activatedRoot = root;
      visible = false;
      return true;
    },
    REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS: 0,
    console: { info() {} }
  });
  assert.equal(await dismiss(), true);
  assert.equal(activatedRoot, cookieDialog);
});

test("registration consent dismissal refuses ambiguous known consent or a known consent behind an unknown blocker", async () => {
  for (const scenario of ["ambiguous-known", "unknown-blocking"]) {
    let rejectLookups = 0;
    const known = scenario === "ambiguous-known"
      ? [{ matches: () => false }, { matches: () => false }]
      : [{ matches: () => false }];
    const unknown = scenario === "unknown-blocking" ? [{ matches: () => true }] : [];
    const dismiss = runInNewContext(`${consentDismissalSource}\ndismissRegistrationCookieConsent;`, {
      document: {
        querySelectorAll(selector: string) {
          if (selector === "dialog[data-cookie-consent]") return known;
          if (selector === "dialog:modal") return unknown;
          if (selector === "[role=\"dialog\"][aria-modal=\"true\"]") return [];
          return [];
        }
      },
      rendered: () => true,
      recoverHiddenCookieConsent: () => false,
      singleRenderedControlByText: () => {
        rejectLookups += 1;
        return { click() {} };
      },
      LOGIN_COOKIE_REJECT: /Reject non-essential/,
      Date,
      sleep: async () => {},
      activateRegistrationElement: async () => {
        throw new Error("must not activate a reject action through an ambiguous or unknown modal");
      },
      REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS: 0,
      console: { info() {} }
    });
    assert.equal(await dismiss(), false, scenario);
    assert.equal(rejectLookups, 0, scenario);
  }
});

test("registration consent dismissal leaves an unrelated rendered auth dialog to the state detector when no cookie is active", async () => {
  let rejectLookups = 0;
  const dismiss = runInNewContext(`${consentDismissalSource}\ndismissRegistrationCookieConsent;`, {
    document: {
      querySelectorAll(selector: string) {
        if (selector === "dialog[data-cookie-consent]") return [];
        if (selector === "dialog:modal") return [];
        if (selector === "[role=\"dialog\"][aria-modal=\"true\"]") return [{}];
        return [];
      }
    },
    rendered: () => true,
    recoverHiddenCookieConsent: () => false,
    singleRenderedControlByText: () => {
      rejectLookups += 1;
      return { click() {} };
    },
    LOGIN_COOKIE_REJECT: /Reject non-essential/,
    Date,
    sleep: async () => {},
    activateRegistrationElement: async () => {
      throw new Error("must not target an unrelated auth dialog");
    },
    REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS: 0,
    console: { info() {} }
  });

  assert.equal(await dismiss(), true);
  assert.equal(rejectLookups, 0);
});

test("registration rechecks consent before the bounded Sign up DOM fallback", async () => {
  let dismissCalls = 0;
  let signupLookups = 0;
  let activationCalls = 0;
  const signup = { click() { throw new Error("DOM fallback must not click after consent reappears"); } };
  const context: Json = {
    lastManualActionReason: "",
    dismissRegistrationCookieConsent: async () => ++dismissCalls === 1,
    detectRegistrationState: () => "registration_signup_home",
    registrationSignupControl: () => {
      signupLookups += 1;
      return signup;
    },
    activateRegistrationElement: async () => {
      activationCalls += 1;
      return true;
    },
    waitForRegistrationSignupEntry: async () => "registration_signup_home",
    sessionSet: async () => {},
    SESSION_PHASE_KEY: "phase",
    REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS: 0,
    sendState: async () => {}
  };
  const activate = runInNewContext(`${consentStateSource}\nactivateRegistrationSignupEntry;`, context);

  assert.equal(await activate({}), "manual_action_required");
  assert.equal(dismissCalls, 2);
  assert.equal(signupLookups, 1);
  assert.equal(activationCalls, 1);
  assert.equal(context.lastManualActionReason, "registration_cookie_consent_not_dismissed");
});

test("resumed registration email re-detects after consent recovery before requesting registration data", async () => {
  for (const scenario of [
    { name: "consent remains", dismissed: false, observed: "registration_email_step", reason: "registration_cookie_consent_not_dismissed" },
    { name: "manual challenge appears", dismissed: true, observed: "manual_action_required", reason: "security_challenge" }
  ]) {
    let requests = 0;
    const results: Json[] = [];
    const context: Json = {
      Date: { now: () => 1_000 },
      REGISTRATION_JOB_TIMEOUT_MS: 60_000,
      SESSION_PHASE_KEY: "phase",
      automationOwnershipLost: false,
      lastManualActionReason: scenario.reason,
      sessionGet: async () => "",
      registrationStateForPhase: () => "registration_email_step",
      document: { querySelectorAll: () => [{}] },
      dismissRegistrationCookieConsent: async () => scenario.dismissed,
      detectRegistrationState: () => scenario.observed,
      TIMEOUTS: { pollMs: 1 },
      logRegistrationDomEvidence: () => ({}),
      sendState: async () => ({ ok: true }),
      captureClaimScreenshot: async () => ({ ok: true }),
      sendResult: async (_config: Json, state: string, notes: string) => {
        results.push({ state, notes });
      },
      registrationDomSignature: () => "fixture",
      requestRegistrationData: async () => {
        requests += 1;
        throw new Error("registration data must not be requested behind consent or a challenge");
      },
      sleep: async () => {}
    };
    const runRegistration = runInNewContext(`${runSource}\nrunRegistration;`, context);

    await runRegistration({ mode: "registration", registrationExpiresAt: 61_000 });
    assert.equal(requests, 0, scenario.name);
    assert.equal(results.length, 1, scenario.name);
    assert.equal(results[0]?.state, "manual_action_required", scenario.name);
    assert.equal(context.lastManualActionReason, scenario.reason, scenario.name);
  }
});

test("registration retries an unacknowledged email-step state before requesting email data", async () => {
  let deliveries = 0;
  let requests = 0;
  const context: Json = {
    Date: { now: () => 1_000 },
    REGISTRATION_JOB_TIMEOUT_MS: 60_000,
    SESSION_PHASE_KEY: "phase",
    automationOwnershipLost: false,
    sessionGet: async () => "",
    registrationStateForPhase: () => "registration_email_step",
    detectRegistrationState: () => "registration_email_step",
    document: { querySelectorAll: () => [] },
    TIMEOUTS: { pollMs: 1 },
    logRegistrationDomEvidence: () => ({}),
    sendState: async () => ({ ok: ++deliveries > 1 }),
    singleWritableBySelector: () => ({}),
    registrationContinueButton: () => ({}),
    SELECTORS: { registrationEmailInput: ["email"] },
    requestRegistrationData: async () => {
      requests += 1;
      context.automationOwnershipLost = true;
      return null;
    },
    sleep: async () => {}
  };
  const runRegistration = runInNewContext(`${runSource}\nrunRegistration;`, context);

  await runRegistration({ mode: "registration", registrationExpiresAt: 61_000 });
  assert.equal(deliveries, 2);
  assert.equal(requests, 1);
});

test("registration does not reject a fresh profile during the public-home login illusion", async () => {
  let now = 1_000;
  const reported: string[] = [];
  const context: Json = {
    Date: { now: () => now },
    REGISTRATION_JOB_TIMEOUT_MS: 60_000,
    REGISTRATION_FRESH_PROFILE_AUTH_STABILITY_MS: 5_000,
    SESSION_PHASE_KEY: "phase",
    automationOwnershipLost: false,
    sessionGet: async () => "",
    registrationStateForPhase: () => now < 5_750 ? "logged_in" : "registration_signup_home",
    TIMEOUTS: { pollMs: 1 },
    logRegistrationDomEvidence: () => ({}),
    sendState: async (_config: Json, state: string) => {
      reported.push(state);
      return { ok: true };
    },
    activateRegistrationSignupEntry: async () => {
      context.automationOwnershipLost = true;
      return "unknown";
    },
    sendResult: async () => { throw new Error("fresh profile must not be rejected"); },
    sleep: async (ms: number) => { now += ms; }
  };
  const runRegistration = runInNewContext(`${runSource}\nrunRegistration;`, context);

  await runRegistration({ mode: "registration", registrationExpiresAt: 61_000 });
  assert.equal(now, 5_750);
  assert.deepEqual(reported, ["registration_signup_home"]);
});

test("registration rejects an already-authenticated fresh profile only after five stable seconds", async () => {
  let now = 1_000;
  const reported: Array<{ state: string; at: number }> = [];
  const results: Array<{ state: string; reason: string; at: number }> = [];
  const context: Json = {
    Date: { now: () => now },
    REGISTRATION_JOB_TIMEOUT_MS: 60_000,
    REGISTRATION_FRESH_PROFILE_AUTH_STABILITY_MS: 5_000,
    SESSION_PHASE_KEY: "phase",
    automationOwnershipLost: false,
    sessionGet: async () => "",
    registrationStateForPhase: () => "logged_in",
    TIMEOUTS: { pollMs: 1 },
    logRegistrationDomEvidence: () => ({}),
    sendState: async (_config: Json, state: string) => {
      reported.push({ state, at: now });
      return { ok: true };
    },
    sendResult: async (_config: Json, state: string, reason: string) => {
      results.push({ state, reason, at: now });
    },
    sleep: async (ms: number) => { now += ms; }
  };
  const runRegistration = runInNewContext(`${runSource}\nrunRegistration;`, context);

  await runRegistration({ mode: "registration", registrationExpiresAt: 61_000 });
  assert.deepEqual(reported, [{ state: "logged_in", at: 6_000 }]);
  assert.deepEqual(results, [{ state: "manual_action_required", reason: "registration_profile_not_fresh", at: 6_000 }]);
});
