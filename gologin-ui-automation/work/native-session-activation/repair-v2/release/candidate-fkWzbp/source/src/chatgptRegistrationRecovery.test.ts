import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { CHATGPT_REGISTRATION_JOB_TIMEOUT_MS } from "./core/chatgptRegistrationTypes.js";
import { ChatGptExtensionBridge, EXPECTED_CHATGPT_HELPER_VERSION, createNativeBridgeAuthHeaders } from "./core/chatgptExtensionBridge.js";

type Json = Record<string, any>;
const minute = 60_000;
const content = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8");
const worker = readFileSync(new URL("../extensions/chatgpt-login-helper/native_bridge_client.js", import.meta.url), "utf8") + "\n" + readFileSync(new URL("../extensions/chatgpt-login-helper/service_worker.js", import.meta.url), "utf8");
const service = readFileSync(new URL("./core/chatgptRegistrationService.ts", import.meta.url), "utf8");
function section(source: string, start: string, end: string) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to).replace(/^export /gm, "");
}
const budgetSource = section(service, "export function registrationWaitBudget", "function createRegistrationEventLatch");
const transitionSource = section(content, "function registrationTransitionTimeout", "const REGISTRATION_ONBOARDING");
const actionSource = section(content, "function normalizeRegistrationAction", "async function runRegistration");
const runSource = section(content, "async function runRegistration", "async function runLogin");

test("a registration confirmation window is bounded independently of the 60-minute lease", () => {
  const timeout = runInNewContext(`${transitionSource} registrationTransitionTimeout;`, { Date: { now: () => 1000 } });
  assert.equal(timeout({ mode: "registration", registrationExpiresAt: 1000 + 60 * minute }, 2 * minute), 2 * minute);
  assert.equal(timeout({ mode: "registration", registrationExpiresAt: 1600 }, 2 * minute), 600);
  assert.equal(timeout({ mode: "registration", registrationExpiresAt: 999 }, 2 * minute), 0);
});

test("anti-stall changes preserve the original activation transport, selectors and routing", async () => {
  const source = section(content, "async function activateRegistrationElement", "async function waitForSingleRegistrationControl");
  let clicks = 0, keyboardCommands = 0, delays = 0;
  const link = {
    tagName: "A", isConnected: true, disabled: false,
    getAttribute: (name: string) => name === "href" ? "/log-in/password" : null,
    scrollIntoView() {}, focus() {}, click() { clicks++; }
  };
  const activate = runInNewContext(`${source} activateRegistrationElement;`, {
    REGISTRATION_BUTTON_DELAY_RANGE_MS: [11000, 18000], rendered: () => true,
    sleepRandomDelay: async () => { delays++; },
    activateTrustedElement: async () => { keyboardCommands++; return true; }
  });
  assert.equal(await activate(link), true);
  assert.deepEqual({ clicks, keyboardCommands, delays }, { clicks: 0, keyboardCommands: 1, delays: 1 });
  link.disabled = true;
  assert.equal(await activate(link), false);
  assert.equal(clicks, 0);
  assert.doesNotMatch(content, /registrationAuthSignupLink|registration_signup_redirected|registration_login_route_switching_to_signup/);
  assert.doesNotMatch(source, /tagName|getAttribute\?\.\("href"\)/);
  assert.match(content, /registrationPasswordInput: \["input\[name=\\"new-password\\"\]"\]/);
});

test("a stalled transition reports its checkpoint, observes late progress, and never replays the action", async () => {
  let now = 1000;
  const reports: Json[] = [];
  const source = section(content, "function createRegistrationTransitionWatch", "function registrationSubmitIn");
  const wait = runInNewContext(`${transitionSource} ${source} waitForRegistrationState;`, {
    Date: { now: () => now }, automationOwnershipLost: false, SESSION_PHASE_KEY: "phase",
    sessionGet: async () => "registration_email_submitted", TIMEOUTS: { pollMs: 500 },
    registrationStateForPhase: () => now < 1000 + 5 * minute ? "registration_password_choice" : "registration_password_step",
    sleep: async (ms: number) => { now += ms; },
    sendState: async (_config: Json, state: string, notes: string) => { reports.push({ at: now, state, notes }); },
    logRegistrationDomEvidence: () => ({ capture: "fixture-no-values" })
  });
  const result = await wait(["registration_password_step"], 2 * minute, {
    config: { mode: "registration", registrationExpiresAt: 1000 + 60 * minute }, action: "password_choice", returnLastOnTimeout: true
  });
  assert.equal(result, "registration_password_step");
  assert.equal(now, 1000 + 5 * minute);
  assert.equal(reports[0]?.at, 1000 + 2 * minute);
  assert.equal(reports[0]?.state, "proxy_or_page_slow");
  assert.match(reports[0]?.notes, /password_choice.*pending/);
  assert.ok(reports.length <= 6, "diagnostics must not run on every 500ms DOM poll");
  assert.doesNotMatch(source, /\.click\(|activateRegistrationElement|fillInput|requestRegistrationOtp/);
});

test("a submitted transition stops at a regressed page instead of consuming the full recovery lease", async () => {
  let now = 1000;
  const context: Json = {
    Date: { now: () => now }, automationOwnershipLost: false, SESSION_PHASE_KEY: "phase",
    sessionGet: async () => "registration_password_choice_submitted", TIMEOUTS: { pollMs: 500 },
    registrationStateForPhase: () => "registration_email_step",
    sleep: async (ms: number) => { now += ms; }, sendState: async () => {},
    logRegistrationDomEvidence: () => ({}), lastManualActionReason: ""
  };
  const source = section(content, "function createRegistrationTransitionWatch", "function registrationSubmitIn");
  const wait = runInNewContext(`${source} waitForRegistrationState;`, context);
  const state = await wait(["registration_password_step"], 2 * minute, {
    config: { mode: "registration", registrationExpiresAt: 1000 + 60 * minute },
    action: "password_choice",
    returnLastOnTimeout: true
  });
  assert.equal(state, "manual_action_required");
  assert.equal(now, 1000 + 2 * minute);
  assert.equal(context.lastManualActionReason, "registration_password_choice_regressed_to_registration_email_step");
});

test("onboarding interrupts a pending transition, and lost ownership stops observation", async () => {
  const source = section(content, "function createRegistrationTransitionWatch", "function registrationSubmitIn");
  let now = 1000, observed = "registration_onboarding_step";
  const context: Json = {
    Date: { now: () => now }, automationOwnershipLost: false, SESSION_PHASE_KEY: "phase",
    sessionGet: async () => "registration_otp_submitted", TIMEOUTS: { pollMs: 500 },
    registrationStateForPhase: () => observed, sleep: async (ms: number) => { now += ms; },
    sendState: async () => {}, logRegistrationDomEvidence: () => ({})
  };
  const wait = runInNewContext(`${transitionSource} ${source} waitForRegistrationState;`, context);
  const options = { config: { mode: "registration", registrationExpiresAt: 1000 + 60 * minute }, action: "otp_submit" };
  assert.equal(await wait(["registration_profile_step"], 2 * minute, options), "registration_onboarding_step");
  observed = "registration_password_error_page";
  assert.equal(await wait(["registration_otp_step"], 2 * minute, options), "registration_password_error_page");
  context.automationOwnershipLost = true;
  observed = "unknown";
  assert.equal(await wait(["registration_profile_step"], 2 * minute, options), "proxy_or_page_slow");
  assert.equal(now, 1000);
});

test("pending observation expires exactly with the lease and never redispatches a submitted form", async () => {
  for (const step of ["registration_email_step", "registration_password_step", "registration_otp_step", "registration_profile_step"]) {
    let now = 1000;
    const source = section(content, "function createRegistrationTransitionWatch", "function registrationSubmitIn");
    const wait = runInNewContext(`${transitionSource} ${source} waitForRegistrationState;`, {
      Date: { now: () => now }, automationOwnershipLost: false, SESSION_PHASE_KEY: "phase",
      sessionGet: async () => "submitted", TIMEOUTS: { pollMs: 500 },
      registrationStateForPhase: () => step, sleep: async (ms: number) => { now += ms; },
      sendState: async () => {}, logRegistrationDomEvidence: () => ({})
    });
    const state = await wait(["logged_in"], 1000, {
      config: { mode: "registration", registrationExpiresAt: 6000 }, action: "submit", returnLastOnTimeout: true
    });
    assert.equal(state, "proxy_or_page_slow", `must not feed ${step} back to the submit dispatcher`);
    assert.equal(now, 6000);
  }
});

test("registration action journal confirms submitted only after an observed transition", async () => {
  let phase = "registration_password_step";
  let stored: Json | null = null;
  let removed = 0;
  const action = {
    id: "00000000-0000-4000-8000-000000000010",
    step: "password_submit", status: "intent",
    sourceState: "registration_password_step", createdAt: 1000
  };
  const context: Json = {
    TIMEOUTS: { passwordStepMs: 120000, totpStepMs: 120000, finalSuccessMs: 180000 },
    SESSION_PHASE_KEY: "phase", SESSION_REGISTRATION_ACTION_KEY: "action",
    sessionGet: async (key: string) => key === "phase" ? phase : stored,
    sessionSet: async (key: string, value: Json | string) => { if (key === "phase") phase = String(value); else stored = value as Json; },
    sessionRemove: async () => { stored = null; removed++; },
    registrationTransitionTimeout: (_config: Json, fallback: number) => fallback,
    registrationStateForPhase: () => "registration_password_step",
    waitForRegistrationState: async (_states: string[], _timeout: number, options: Json) => {
      assert.equal(phase, "registration_password_dispatched");
      assert.equal(options.action, "password_submit");
      return "registration_otp_step";
    },
    sendState: async () => ({ ok: true })
  };
  const api = runInNewContext(`${actionSource}\n({beginRegistrationAction,markRegistrationActionDispatched,reconcileRegistrationAction});`, context);
  stored = action;
  assert.equal(await api.beginRegistrationAction("password_submit"), null, "existing intent is the idempotency guard");
  assert.equal(await api.markRegistrationActionDispatched(action), true);
  assert.equal(phase, "registration_password_dispatched");
  assert.equal(await api.reconcileRegistrationAction({ mode: "registration" }, { ...action, status: "dispatched" }), "registration_otp_step");
  assert.equal(phase, "registration_password_submitted");
  assert.equal(stored, null);
  assert.equal(removed, 1);
  assert.doesNotMatch(actionSource, /activateRegistrationElement|submitCurrentStep|\.click\(/);
});

test("slow MFA secret rendering re-queries replaced controls and yields to onboarding", async () => {
  let now = 1000, onboarding = false, reports = 0, snapshots = 0;
  const originalRoot = {}, replacementRoot = {}, input = {};
  const watch = section(content, "function createRegistrationTransitionWatch", "async function waitForRegistrationState");
  const wait = section(content, "async function waitForRegistrationMfaSecret", "function registrationMfaToggleIsOn");
  const read = runInNewContext(`${watch} ${wait} waitForRegistrationMfaSecret;`, {
    Date: { now: () => now }, automationOwnershipLost: false,
    registrationOnboardingContinue: () => onboarding,
    registrationMfaSetupInput: () => input,
    registrationMfaSetupRoot: () => now >= 20_000 ? replacementRoot : originalRoot,
    registrationMfaSecret: (root: object) => now >= 41_000 && root === replacementRoot ? "fixture-secret" : "",
    sendState: async () => { reports++; }, logRegistrationDomEvidence: () => { snapshots++; return {}; },
    sleep: async (ms: number) => { now += ms; }
  });
  const config = { mode: "registration", registrationExpiresAt: 1000 + 60 * minute };
  assert.equal(await read(originalRoot, 5000, config), "fixture-secret");
  assert.equal(now, 41_000);
  assert.equal(reports, 2);
  assert.equal(snapshots, 0, "MFA progress must not snapshot secret-bearing controls");
  onboarding = true;
  assert.equal(await read(originalRoot, 5000, config), "");
});

test("slow MFA confirmation reports pending and persists before success; failed persistence is never success", async () => {
  for (const persistenceOk of [true, false]) {
    let now = 1000, phase = "registration_mfa_setup", activates = 0, fills = 0, snapshots = 0, enrollmentRequests = 0;
    const order: string[] = [];
    const input = { form: {} }, root = {}, verify = {};
    const watch = section(content, "function createRegistrationTransitionWatch", "async function waitForRegistrationState");
    const setup = section(content, "async function submitRegistrationMfaSetup", "function registrationKeyEvent");
    const run = runInNewContext(`${transitionSource} ${watch} ${setup} submitRegistrationMfaSetup;`, {
      Date: { now: () => now }, automationOwnershipLost: false, SESSION_PHASE_KEY: "phase",
      sessionSet: async (_key: string, value: string) => { phase = value; },
      registrationOnboardingContinue: () => false,
      registrationMfaSetupInput: () => now >= 181_000 ? null : input,
      registrationMfaSetupControls: () => now >= 181_000
        ? { recognized: false, stage: "none", inputs: [] }
        : { recognized: true, stage: "code", root, inputs: [input] },
      registrationMfaSetupRoot: () => root, registrationMfaSecret: () => "fixture-secret",
      registrationSubmitIn: () => verify,
      requestRegistrationMfaEnrollment: async () => ({
        code: "123456",
        validForMs: ++enrollmentRequests === 1 ? 1000 : 30000
      }),
      fillRegistrationInput: async () => { fills++; return true; },
      activateRegistrationElement: async () => { activates++; return true; },
      REGISTRATION_MFA_CHARACTER_DELAY_RANGE_MS: [300, 650], REGISTRATION_MFA_FIELD_SETTLE_DELAY_RANGE_MS: [4000, 6500],
      REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS: [4000, 6500],
      REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS: 45_000,
      maximumDelayMs: (range: number[]) => range[1],
      registrationMfaToggleIsOn: () => true, INVALID_TOTP: /invalid/, visibleErrorText: () => "",
      completeRegistrationMfaEnrollment: async () => {
        order.push("persist");
        return { ok: persistenceOk, accountRecordPersisted: persistenceOk };
      },
      sendRegistrationSuccess: async (_config: Json, accountRecordPersisted: boolean) => {
        assert.equal(accountRecordPersisted, true);
        order.push("logged_in");
      },
      sendState: async (_config: Json, state: string) => { if (state === "proxy_or_page_slow") order.push("pending"); },
      sendResult: async (_config: Json, state: string) => { order.push(state); },
      logRegistrationDomEvidence: () => { snapshots++; return {}; }, sleep: async (ms: number) => { now += ms; }
    });
    assert.equal(await run({ mode: "registration", registrationExpiresAt: 1000 + 60 * minute }), persistenceOk);
    assert.deepEqual({ activates, fills, snapshots, enrollmentRequests }, { activates: 1, fills: 1, snapshots: 0, enrollmentRequests: 2 });
    assert.ok(order.includes("pending"));
    assert.deepEqual(order.slice(-2), ["persist", persistenceOk ? "logged_in" : "manual_action_required"]);
    assert.equal(phase, persistenceOk ? "registration_mfa_verified" : "registration_mfa_verifying");
  }
});

test("MFA refreshes a code consumed by slow input and refuses an unusable second window", async () => {
  for (const secondValidityMs of [30_000, 10_000]) {
    let now = 1000, requests = 0, fills = 0, activations = 0;
    const results: Array<{ state: string; notes: string }> = [];
    const input = { form: {} }, root = {}, verify = {};
    const setup = section(content, "async function submitRegistrationMfaSetup", "function registrationKeyEvent");
    const run = runInNewContext(`${setup} submitRegistrationMfaSetup;`, {
      Date: { now: () => now }, automationOwnershipLost: false, SESSION_PHASE_KEY: "phase",
      registrationOnboardingContinue: () => false, registrationMfaSetupInput: () => activations ? null : input,
      registrationMfaSetupControls: () => activations
        ? { recognized: false, stage: "none", inputs: [] }
        : { recognized: true, stage: "code", root, inputs: [input] },
      registrationMfaSetupRoot: () => root, registrationMfaSecret: () => "fixture-secret",
      requestRegistrationMfaEnrollment: async () => ({ code: "123456", validForMs: ++requests === 1 ? 30_000 : secondValidityMs }),
      REGISTRATION_MFA_CHARACTER_DELAY_RANGE_MS: [300, 650],
      REGISTRATION_MFA_FIELD_SETTLE_DELAY_RANGE_MS: [4000, 6500],
      REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS: [4000, 6500],
      REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS: 45_000,
      maximumDelayMs: (range: number[]) => range[1],
      sendState: async () => ({ ok: true }),
      fillRegistrationInput: async () => { fills += 1; if (fills === 1) now += 22_000; return true; },
      sleep: async (ms: number) => { now += ms; }, sessionSet: async () => {},
      registrationSubmitIn: () => verify,
      activateRegistrationElement: async () => { activations += 1; return true; },
      createRegistrationTransitionWatch: () => ({ deadline: now + 1000, check: async () => {} }),
      registrationTransitionTimeout: (_config: Json, timeout: number) => timeout,
      registrationMfaToggleIsOn: () => true, INVALID_TOTP: /invalid/, visibleErrorText: () => "",
      completeRegistrationMfaEnrollment: async () => ({ ok: true, accountRecordPersisted: true }),
      sendRegistrationSuccess: async () => ({ ok: true }),
      sendResult: async (_config: Json, state: string, notes: string) => { results.push({ state, notes }); }
    });
    const outcome = await run({ mode: "registration" });
    assert.equal(requests, 2);
    if (secondValidityMs === 30_000) {
      assert.equal(outcome, true);
      assert.equal(fills, 2);
      assert.equal(activations, 1);
      assert.deepEqual(results, []);
    } else {
      assert.equal(outcome, false);
      assert.equal(fills, 1);
      assert.equal(activations, 0);
      assert.deepEqual(results, [{ state: "manual_action_required", notes: "mfa_totp_generation_unavailable" }]);
    }
  }
});

test("in-profile success banner is gated by persisted TXT and accepted registration result", async () => {
  const source = section(
    content,
    "async function sendRegistrationSuccess",
    "async function captureClaimScreenshot"
  );
  let response: Json = { ok: true, terminal: true };
  let shown = 0;
  const submitted: Json[] = [];
  const publish = runInNewContext(`${source} sendRegistrationSuccess;`, {
    sendResult: async (config: Json, state: string, notes: string) => {
      submitted.push({ config, state, notes });
      return response;
    },
    showRegistrationSuccessBanner: () => { shown += 1; }
  });

  await publish({ nonce: "fixture" }, false);
  assert.equal(shown, 0, "an unconfirmed TXT write must never show success");
  await publish({ nonce: "fixture" }, true);
  assert.equal(shown, 1);
  response = { ok: false, terminal: true };
  await publish({ nonce: "fixture" }, true);
  assert.equal(shown, 1, "a rejected terminal result must never show success");
  assert.deepEqual(
    submitted.map(({ state, notes }) => ({ state, notes })),
    Array.from({ length: 3 }, () => ({ state: "logged_in", notes: "registration_success" }))
  );
});

test("success banner is isolated inside the profile page and remains for exactly three minutes", () => {
  class FakeStyle {
    readonly values = new Map<string, { value: string; priority: string }>();
    setProperty(name: string, value: string, priority = "") {
      this.values.set(name, { value, priority });
    }
  }
  class FakeElement {
    id = "";
    className = "";
    textContent = "";
    readonly style = new FakeStyle();
    readonly attributes = new Map<string, string>();
    readonly children: FakeElement[] = [];
    parent: FakeElement | null = null;
    shadowRoot: FakeElement | null = null;
    isConnected = false;
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    attachShadow() {
      this.shadowRoot = new FakeElement();
      return this.shadowRoot;
    }
    append(...children: FakeElement[]) {
      for (const child of children) {
        child.parent = this;
        child.isConnected = this.isConnected;
        this.children.push(child);
      }
    }
    remove() {
      if (this.parent) {
        const index = this.parent.children.indexOf(this);
        if (index >= 0) this.parent.children.splice(index, 1);
      }
      this.parent = null;
      this.isConnected = false;
    }
  }

  const documentElement = new FakeElement();
  documentElement.isConnected = true;
  const findById = (root: FakeElement, id: string): FakeElement | null => {
    if (root.id === id) return root;
    for (const child of root.children) {
      const found = findById(child, id);
      if (found) return found;
    }
    return null;
  };
  const visibleText = (root: FakeElement | null): string => root
    ? [root.textContent, ...root.children.map(visibleText), visibleText(root.shadowRoot)].join(" ")
    : "";
  const storage = new Map<string, string>();
  let now = 1_000;
  let timerDelay = 0;
  let timerCallback: (() => void) | null = null;
  const source = section(content, "const REGISTRATION_SUCCESS_BANNER_ID", "function hasDelay");
  assert.match(source, /width: min\(360px, calc\(100% - 20px\)\)/);
  assert.match(source, /margin: 10px 0 0 10px/);
  assert.doesNotMatch(source, /width: min\(760px|margin: 14px auto/);
  const banner = runInNewContext(`${source} ({
    show: showRegistrationSuccessBanner,
    restore: restoreRegistrationSuccessBanner
  });`, {
    Date: { now: () => now },
    window: {
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key)
      }
    },
    document: {
      documentElement,
      body: null,
      createElement: () => new FakeElement(),
      getElementById: (id: string) => findById(documentElement, id)
    },
    setTimeout: (callback: () => void, delay: number) => {
      timerCallback = callback;
      timerDelay = delay;
      return 7;
    },
    clearTimeout: () => undefined
  }) as { show(): boolean; restore(): boolean };

  assert.equal(banner.show(), true);
  const host = findById(documentElement, "gla-chatgpt-registration-success-banner");
  assert.ok(host, "banner must be mounted in the profile document");
  assert.equal(host.style.values.get("position")?.value, "fixed");
  assert.equal(host.style.values.get("position")?.priority, "important");
  assert.equal(host.style.values.get("z-index")?.value, "2147483647");
  assert.equal(host.style.values.get("pointer-events")?.value, "none");
  assert.match(visibleText(host), /Đăng ký thành công/);
  assert.match(visibleText(host), /Đã ghi đầy đủ thông tin tài khoản vào file TXT/);
  assert.equal(timerDelay, 180_000);
  assert.equal(storage.get("gla_chatgpt_registration_success_banner_until"), "181000");

  (timerCallback as (() => void) | null)?.();
  assert.equal(findById(documentElement, "gla-chatgpt-registration-success-banner"), null);
  assert.equal(storage.has("gla_chatgpt_registration_success_banner_until"), false);

  now = 10_000;
  storage.set("gla_chatgpt_registration_success_banner_until", "70000");
  assert.equal(banner.restore(), true);
  assert.equal(timerDelay, 60_000, "reload restoration must preserve the original expiry");
});

test("Register holds each exact profile, lease and OTP through a slow-page report and user-directed reopen", async () => {
  let now = Date.now();
  const startedAt = now, authSecret = Buffer.alloc(32, 7).toString("base64");
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false, now: () => now, nativeAuthSecret: authSecret });
  const endpoint = await bridge.start();
  const events: Json[] = [];
  bridge.on("event", (event) => events.push(event));
  const post = async (path: string, payload: Json): Promise<Json & { status: number }> => {
    const body = JSON.stringify({ helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, domain: "auth.openai.com", ...payload });
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}${path}`, {
      method: "POST", body, headers: createNativeBridgeAuthHeaders(authSecret, "POST", path, body, now)
    });
    return { status: response.status, ...await response.json() as Json };
  };
  try {
    const nonces = Array.from({ length: 3 }, (_, i) => bridge.registerJob({
      profileName: `register-reopen-${i}`, mode: "registration", ttlMs: CHATGPT_REGISTRATION_JOB_TIMEOUT_MS,
      registration: { runId: `run-${i}`, password: "fixture-only", fullName: "Fixture", birthdate: "2002-01-01", maxRetries: 2 }
    }));
    nonces.forEach((nonce, i) => {
      assert.ok(bridge.setRegistrationEmail(nonce, `run-${i}@example.invalid`));
      assert.ok(bridge.setRegistrationOtp(nonce, `12345${i}`, `order-${i}:0`));
    });
    now += 30 * minute;
    for (const [i, nonce] of nonces.entries()) {
      const slow = await post("/login-result", { nonce, state: "proxy_or_page_slow" });
      assert.equal(slow.terminal, false);
      const pause = await post("/login-result", { nonce, state: "manual_action_required", notes: "human_checkpoint" });
      assert.equal(pause.terminal, true); // Halt this document, not its Operator job.
      assert.equal(pause.preserveConfig, true);
      assert.equal(pause.retryable, false);
      const resumed = await post("/extension-event", { nonce, type: "presence" });
      assert.equal(resumed.registrationExpiresAt, startedAt + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS);
      const email = await post("/credential-request", { nonce, state: "registration_email_step" });
      assert.equal(email.email, `run-${i}@example.invalid`);
      const otp = await post("/totp-request", { nonce, state: "registration_otp_step" });
      assert.equal(otp.receiptId, `order-${i}:0`);
      assert.equal(otp.code, `12345${i}`);
    }
    assert.equal(events.filter((event) => event.type === "result").length, 0);
    const rejected = await post("/login-result", { nonce: nonces[0], state: "registration_account_exists" });
    assert.equal(rejected.terminal, true);
    assert.equal(bridge.hasNonce(nonces[0]!), false);
    assert.equal(bridge.hasNonce(nonces[1]!), true);
    bridge.clearNonce(nonces[1]!); // Explicit Stop revokes recovery immediately.
    assert.equal((await post("/extension-event", { nonce: nonces[1], type: "presence" })).status, 403);
    now = startedAt + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS;
    assert.equal((await post("/credential-request", { nonce: nonces[2], state: "registration_email_step" })).status, 403);
  } finally { await bridge.stop(); }
});

function workerRuntime(local: Json, clock: { now: number }) {
  let listener: (message: Json, sender: Json, reply: (value: Json) => void) => void;
  let response: Json = { ok: true };
  const storage = (values: Json) => ({
    async get(keys: string | string[]) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((key) => key in values).map((key) => [key, values[key]])); },
    async set(update: Json) { Object.assign(values, update); },
    async remove(keys: string | string[]) { for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key]; },
    async setAccessLevel() {}
  });
  runInNewContext(worker, {
    importScripts() {}, URL, Date: { now: () => clock.now },
    chrome: { storage: { local: storage(local), session: storage({}) }, tabs: { onRemoved: { addListener() {} } },
      runtime: { id: "fixture", onInstalled: { addListener() {} }, onMessage: { addListener(value: typeof listener) { listener = value; } },
        sendNativeMessage(_host: string, _payload: Json, reply: (value: Json) => void) { reply(response); } } }
  });
  return {
    response(value: Json) { response = value; },
    send(type: string, payload: Json = {}) {
      return new Promise<Json>((resolve) => listener({ source: "gla_chatgpt_helper", type, payload }, {
        id: "fixture", frameId: 0, url: "https://chatgpt.com/", tab: { id: 1, windowId: 1 }
      }, resolve));
    }
  };
}

test("Register worker restart at minute 30 restores phase and nonce, with no secrets or deadline renewal", async () => {
  const clock = { now: Date.now() }, local: Json = {};
  const expiresAt = clock.now + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS;
  let runtime = workerRuntime(local, clock);
  await runtime.send("gla_chatgpt_nonce_set", { nonce: "registration-fixture" });
  await runtime.send("gla_chatgpt_port_set", { port: 38476 });
  runtime.response({ ok: true, mode: "registration", registrationExpiresAt: expiresAt });
  await runtime.send("gla_chatgpt_extension_event", { type: "presence", nonce: "registration-fixture", domain: "chatgpt.com" });
  const action = {
    id: "00000000-0000-4000-8000-000000000020", step: "password_submit",
    status: "dispatched", sourceState: "registration_password_step", createdAt: clock.now
  };
  await runtime.send("gla_chatgpt_phase_set", { phase: "registration_password_dispatched" });
  assert.equal((await runtime.send("gla_chatgpt_registration_action_set", { action })).ok, true);
  clock.now += 30 * minute;
  runtime = workerRuntime(local, clock);
  assert.equal((await runtime.send("gla_chatgpt_nonce_get")).nonce, "registration-fixture");
  assert.equal((await runtime.send("gla_chatgpt_phase_get")).phase, "registration_password_dispatched");
  assert.equal(
    JSON.stringify((await runtime.send("gla_chatgpt_registration_action_get")).action),
    JSON.stringify(action)
  );
  await runtime.send("gla_chatgpt_phase_set", { phase: "registration_otp_step" });
  assert.equal(local.gla_chatgpt_helper_storage_expires_at, expiresAt);
  assert.deepEqual(Object.keys(local).sort(), [
    "gla_chatgpt_helper_nonce", "gla_chatgpt_helper_phase", "gla_chatgpt_helper_port", "gla_chatgpt_helper_registration_action",
    "gla_chatgpt_helper_registration_expires_at", "gla_chatgpt_helper_storage_expires_at"
  ]);
  clock.now = expiresAt;
  assert.equal((await workerRuntime(local, clock).send("gla_chatgpt_nonce_get")).nonce, "");
  await runtime.send("gla_chatgpt_nonce_set", { nonce: "other-run" });
  assert.equal(local.gla_chatgpt_helper_registration_expires_at, undefined);
  assert.equal(local.gla_chatgpt_helper_registration_action, undefined);
});

test("Register can reach its email page after 20 minutes, without renewing its original job deadline", async () => {
  let now = 1_000, observed = "unknown";
  const startedAt = now, config = { mode: "registration", registrationExpiresAt: now + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS };
  let requests = 0;
  const run = runInNewContext(`${runSource} runRegistration;`, {
    Date: { now: () => now }, REGISTRATION_JOB_TIMEOUT_MS: CHATGPT_REGISTRATION_JOB_TIMEOUT_MS,
    SESSION_PHASE_KEY: "phase", sessionGet: async () => "", automationOwnershipLost: false,
    registrationStateForPhase: () => observed, TIMEOUTS: { pollMs: 500 },
    sleep: async (ms: number) => { now += ms; if (now >= startedAt + 20 * minute) observed = "registration_email_step"; },
    captureClaimScreenshot: async () => ({ ok: true }), sendState: async () => ({ ok: true }), registrationDomSignature: () => "fixture",
    logRegistrationDomEvidence: () => ({}), SELECTORS: { registrationEmailInput: [] },
    singleWritableBySelector: () => ({}), registrationContinueButton: () => ({}),
    requestRegistrationData: async () => { requests++; throw new Error("email-page-reached"); }
  });
  await assert.rejects(run(config), /email-page-reached/);
  assert.equal(requests, 1);
  assert.equal(config.registrationExpiresAt, startedAt + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS);
});

test("restored empty password form submits once and waits past the old 2-minute boundary", async () => {
  let now = 1000, phase = "registration_password_submitted", filled = 0, submitted = 0;
  const input = { value: "" };
  const run = runInNewContext(`${transitionSource} ${runSource} runRegistration;`, {
    Date: { now: () => now }, REGISTRATION_JOB_TIMEOUT_MS: CHATGPT_REGISTRATION_JOB_TIMEOUT_MS,
    SESSION_PHASE_KEY: "phase", sessionGet: async () => phase, sessionSet: async (_key: string, value: string) => { phase = value; },
    automationOwnershipLost: false, registrationPasswordSubmittedInDocument: false,
    registrationStateForPhase: () => now < 1000 + 5 * minute ? "unknown" : "registration_password_step",
    sleep: async (ms: number) => { now += ms; }, captureClaimScreenshot: async () => ({ ok: true }), registrationDomSignature: () => "fixture",
    sendState: async () => ({ ok: true }), logRegistrationDomEvidence: () => ({}), SELECTORS: { registrationPasswordInput: [] },
    singleWritableBySelector: () => input, requestRegistrationData: async () => ({ password: "fixture-only", maxRetries: 2 }),
    clearRegistrationPasswordErrorReloadCount() {}, REGISTRATION_CHARACTER_DELAY_RANGE_MS: [158, 355],
    REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS: [1223, 2000], REGISTRATION_BUTTON_DELAY_RANGE_MS: [11000, 18000],
    fillInput: async (_input: Json, value: string) => { filled++; input.value = value; return true; },
    sleepRandomDelay: async () => {}, submitCurrentStep: async () => { submitted++; return true; }, TIMEOUTS: { totpStepMs: 120000, pollMs: 500 },
    beginRegistrationAction: async () => ({
      id: "00000000-0000-4000-8000-000000000001", step: "password_submit",
      status: "intent", sourceState: "registration_password_step", createdAt: now
    }),
    clearRegistrationAction: async () => true,
    markRegistrationActionDispatched: async () => true,
    reconcileRegistrationAction: async (_config: Json, action: Json) => {
      assert.equal(action.step, "password_submit");
      assert.equal(_config.registrationExpiresAt - now, 55 * minute);
      now += 20 * minute;
      throw new Error("delayed-transition-observed");
    },
    waitForRegistrationState: async (_states: string[], timeout: number, options: Json) => {
      assert.equal(timeout, 2 * minute);
      assert.equal(options.action, "password_submit");
      assert.equal(options.config.registrationExpiresAt - now, 55 * minute);
      now += 20 * minute;
      throw new Error("delayed-transition-observed");
    }
  });
  await assert.rejects(run({ mode: "registration", registrationExpiresAt: now + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS }), /delayed-transition-observed/);
  assert.equal(filled, 1);
  assert.equal(submitted, 1);
});

test("restored OTP retry state keeps its server retry budget instead of failing immediately", async () => {
  let now = 1000, phase = "registration_otp_submitted";
  const notes: string[] = [];
  const run = runInNewContext(`${runSource} runRegistration;`, {
    Date: { now: () => now }, REGISTRATION_JOB_TIMEOUT_MS: CHATGPT_REGISTRATION_JOB_TIMEOUT_MS,
    SESSION_PHASE_KEY: "phase", sessionGet: async () => phase,
    sessionSet: async (_key: string, value: string) => { phase = value; },
    automationOwnershipLost: false,
    registrationStateForPhase: () => "invalid_totp",
    logRegistrationDomEvidence: () => ({}),
    sendState: async (_config: Json, _state: string, note: string) => {
      notes.push(note);
      return { ok: true, registrationOtpRetryCount: 2 };
    },
    sendResult: async () => { throw new Error("retry-budget-was-lost"); },
    clearRegistrationPasswordErrorReloadCount: () => {},
    singleRenderedControlByText: () => ({}),
    activateRegistrationElement: async () => true,
    REGISTRATION_BUTTON_DELAY_RANGE_MS: [11000, 18000],
    singleWritableBySelector: () => { throw new Error("otp-retry-resumed"); },
    SELECTORS: { registrationOtpInput: [] },
    TIMEOUTS: { pollMs: 500 }
  });
  await assert.rejects(run({
    mode: "registration",
    registrationExpiresAt: now + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS,
    registrationMaxRetries: 2,
    registrationOtpRetryCount: 1
  }), /otp-retry-resumed/);
  assert.ok(notes.includes("otp_resend_requested"));
  assert.equal(phase, "registration_waiting_resent_otp_acknowledged");
});

test("Operator keeps one registration through delayed reopen and a simulated 50-minute flow", async () => {
  let now = Date.now();
  const startedAt = now, expiresAt = now + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS;
  class Clock extends Date { constructor(value?: any) { super(value ?? now); } static now() { return now; } }
  const waitBudgets: number[] = [];
  let created = 0, polled = 0, cancelled = 0, persisted = 0, cleared = 0, disposed = 0;
  let handler: (record: Json) => Promise<Json>;
  let browserReply: (event: Json) => void;
  let finalReply: (event: Json) => void;
  const terminal = new Promise<Json>((resolve) => { finalReply = resolve; });
  const lease = { provider: "otpgmail", runId: "fixture", orderId: "order-fixture", email: "fixture@example.invalid", orderCreatedAt: new Date(startedAt).toISOString(), usedOtpIndexes: [], lastSeenOtpCount: 0 };
  const runtime = { startedAt: new Date(startedAt).toISOString(), expiresAt, history: [], profileName: "fixture-profile",
    ownedStart: undefined, terminal, emailReady: "email" };
  const bridge = {
    async start() {},
    waitForEvent(_predicate: unknown, timeout: number) {
      waitBudgets.push(timeout);
      if (waitBudgets.length === 3) { now += 10 * minute; return Promise.resolve({ type: "state", state: "registration_otp_step", timestamp: new Date(now).toISOString() }); }
      return new Promise<Json>((resolve) => { browserReply = resolve; });
    },
    setRegistrationEmail(_nonce: string, email: string) { assert.equal(email, lease.email); return true; },
    setRegistrationMfaCompletionHandler(_nonce: string, value: typeof handler) { handler = value; return true; },
    setRegistrationOtp(_nonce: string, _code: string, receipt: string) {
      assert.equal(receipt, "order-fixture:0");
      void (async () => {
        now += 10 * minute;
        await handler({ email: lease.email, password: "fixture-only", totpSecret: "fixture-only" });
        const event = { type: "result", state: "logged_in", notes: "registration_success" };
        browserReply(event); finalReply(event);
      })();
      return true;
    },
    clearNonce() { cleared++; }
  };
  const orchestration = section(service, "async function runPreparedRegistrationFlow", "async function runSingleChatGptRegistrationCore");
  const compiled = ts.transpileModule(`${budgetSource}\n${orchestration}\nrunPreparedRegistrationFlow;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = runInNewContext(compiled, {
    Date: Clock, AbortController, AbortSignal, CHATGPT_REGISTRATION_JOB_TIMEOUT_MS,
    waitForRegistrationEventLatch(latch: unknown, timeout: number) {
      waitBudgets.push(timeout);
      if (latch === terminal) return terminal;
      now += 10 * minute;
      return Promise.resolve({ type: "state", state: "registration_email_step" });
    },
    isTerminalBridgeEvent: (event: Json) => event.type === "result", randomUUID: () => "idempotent-fixture",
    createRegistrationEmailOrder: async () => { created++; return lease; },
    waitForRegistrationEmailOtp: async ({ lease: currentLease, timeoutMs, notBefore }: Json) => {
      assert.equal(currentLease, lease); assert.equal(timeoutMs, 30 * minute);
      assert.equal(notBefore, lease.orderCreatedAt); // Do not discard delivery before a slow DOM renders.
      now += 10 * minute; polled++;
      return { lease: { ...lease, usedOtpIndexes: [0], lastSeenOtpCount: 1 }, receipt: { orderId: lease.orderId, index: 0, code: "123456" } };
    },
    appendChatGptRegistrationAccount: async () => { persisted++; return { path: "fixture-store", appended: true }; },
    cancelRegistrationEmailOrderIfUnused: async () => { cancelled++; },
    terminalOutcome: () => ({ status: "success", state: "SUCCESS", keepOpen: false }),
    failureState: (error: unknown) => { throw error; },
    maskNonce: () => "[fixture]",
    pushHistory() {}, logRegistrationProfileLeftOpen: async () => {}, persistRegistrationResult: async () => {},
    disposeRegistrationFlowRuntime: async () => { disposed++; }, resolveRegistrationEmailProvider: () => "otpgmail"
  });
  let launches = 0;
  const result = await run({ input: { domTimeoutMs: minute, otpTimeoutMs: CHATGPT_REGISTRATION_JOB_TIMEOUT_MS, authTimeoutMs: minute },
    settings: {}, logger: { write: async () => {} }, bridge, persistentBridge: true, page: {}, runId: "fixture", nonce: "fixture",
    identity: { profileId: "fixture-id" }, runtime,
    startProfileRun: async (name: string, remainingMs: number) => {
      launches++;
      assert.equal(name, "fixture-profile");
      assert.equal(remainingMs, 60 * minute);
      assert.equal(created, 0, "manual recovery must not allocate another email order");
      assert.equal(cleared, 0, "registration must remain active while waiting for reopen");
      now += 10 * minute;
      return { status: "requested", profileId: "fixture-id" };
    }
  });
  assert.equal(result.status, "success");
  assert.equal(result.result.account_output_path, "fixture-store");
  assert.deepEqual(waitBudgets, [60 * minute, 50 * minute, 40 * minute, 20 * minute]);
  assert.equal(launches, 1);
  assert.equal(runtime.expiresAt, expiresAt, "manual reopen never renews the job deadline");
  assert.deepEqual({ created, polled, cancelled, persisted, cleared, disposed }, { created: 1, polled: 1, cancelled: 0, persisted: 1, cleared: 1, disposed: 1 });
  assert.equal(now - startedAt, 50 * minute);
});

test("all Operator waits are capped by the original deadline; UI defaults match without altering input delays", () => {
  const budget = runInNewContext(ts.transpileModule(`${budgetSource}\nregistrationWaitBudget;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    { Date: { now: () => 1000 }, CHATGPT_REGISTRATION_JOB_TIMEOUT_MS });
  assert.equal(budget(1000 + 5 * minute, CHATGPT_REGISTRATION_JOB_TIMEOUT_MS), 5 * minute);
  assert.equal(budget(1000 + CHATGPT_REGISTRATION_JOB_TIMEOUT_MS, 60_000), 60_000);
  assert.throws(() => budget(999), /recovery window expired/);
  const ui = readFileSync(new URL("./desktop/renderer/pages/RegisterChatGpt.tsx", import.meta.url), "utf8");
  assert.equal((ui.match(/useState\(CHATGPT_REGISTRATION_JOB_TIMEOUT_MS\)/g) ?? []).length, 3);
  assert.match(content, /REGISTRATION_CHARACTER_DELAY_RANGE_MS = \[158, 355\]/);
  assert.match(content, /REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS = \[1223, 2000\]/);
  assert.match(content, /REGISTRATION_BUTTON_DELAY_RANGE_MS = \[11000, 18000\]/);
  assert.match(content, /createRegistrationTransitionWatch\(\s*config,\s*"mfa_entry"/);
  assert.doesNotMatch(content, /const entryDeadline = Date\.now\(\) \+ REGISTRATION_MFA_ENTRY_TIMEOUT_MS/);
  assert.match(service, /waitAbort\.abort/);
});
