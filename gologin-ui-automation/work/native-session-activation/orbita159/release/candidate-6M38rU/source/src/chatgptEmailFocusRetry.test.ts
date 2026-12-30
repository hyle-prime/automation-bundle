import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const emailStep = source.slice(source.indexOf("  async function fillEmailStep("), source.indexOf("  async function diagnoseLoginSubmit("));

test("email focus failures reuse only the username and can recover after more than six polls", async () => {
  let requests = 0, fills = 0, submits = 0;
  const input = { value: "" };
  const account = { username: "fixture@example.invalid", password: "fixture-private" };
  const api = runInNewContext(`${emailStep}\n({ fillEmailStep })`, {
    loginCookieConsentDialogs: () => [], SELECTORS: { emailInput: "fixture" },
    TIMEOUTS: { emailStepMs: 1, passwordStepMs: 1 },
    waitForVisible: async () => input, loginPreDispatchExhausted: async () => false,
    requestAccount: async () => { requests++; return account; },
    fillInput: async (_input: unknown, username: string) => {
      fills++; if (fills <= 8) return false; input.value = username; return true;
    },
    authorizeUntilStoppedAction: async () => true,
    submitClaimedLoginStep: async () => { submits++; return true; },
    sendAutomationSubmitReceipt: async () => true,
    waitForState: async () => "password_step", loginTransitionTimeout: () => 1,
    sendState: async () => {}
  });
  const config: Record<string, any> = {};
  for (let i = 0; i < 8; i++) {
    assert.equal(await api.fillEmailStep(config, {}), "email_input_missing");
    assert.equal(config.loginEmailAccounts.get(input).password, "");
  }
  assert.equal(await api.fillEmailStep(config, {}), "password_step");
  assert.equal(requests, 1);
  assert.equal(submits, 1);
  assert.equal(account.password, "");
  assert.equal(config.loginEmailAccounts.has(input), false);
});

for (const arrivesDuring of ["render", "credentials", "authorization"]) {
  test(`consent arriving during ${arrivesDuring} is resolved before email submit`, async () => {
    let consent = false, announced = false;
    let fills = 0, submits = 0;
    const input = { value: "" };
    const events: string[] = [];
    const arrive = (phase: string) => {
      if (!announced && phase === arrivesDuring) { consent = true; announced = true; }
    };
    const api = runInNewContext(`${emailStep}\n({fillEmailStep})`, {
      loginCookieConsentDialogs: () => consent ? [{}] : [],
      SELECTORS: { emailInput: [] }, TIMEOUTS: { emailStepMs: 1, passwordStepMs: 1 },
      waitForVisible: async () => { arrive("render"); return input; },
      loginPreDispatchExhausted: async () => false,
      requestAccount: async () => { arrive("credentials"); return { username: "fixture@example.invalid", password: "" }; },
      observeLoginBootstrapState: async () => { events.push("cookie_closed"); consent = false; return "email_step"; },
      fillInput: async (_input: unknown, value: string) => { assert.equal(consent, false); fills++; input.value = value; return true; },
      authorizeUntilStoppedAction: async () => { arrive("authorization"); return true; },
      submitClaimedLoginStep: async () => { assert.equal(consent, false); submits++; events.push("email_submitted"); return true; },
      sendAutomationSubmitReceipt: async () => true, waitForState: async () => "password_step",
      loginTransitionTimeout: () => 1, sendState: async () => {}
    });
    const config = {};
    assert.equal(await api.fillEmailStep(config, {}), "email_step");
    assert.equal(submits, 0);
    if (arrivesDuring !== "authorization") assert.equal(fills, 0);
    assert.equal(await api.fillEmailStep(config, {}), "password_step");
    assert.deepEqual(events, ["cookie_closed", "email_submitted"]);
  });
}
