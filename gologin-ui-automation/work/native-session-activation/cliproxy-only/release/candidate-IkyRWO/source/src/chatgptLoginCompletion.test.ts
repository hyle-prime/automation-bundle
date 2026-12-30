import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const steps = source.slice(source.indexOf("  async function fillPasswordStep"), source.indexOf("  function createRegistrationTransitionWatch"));
for (const kind of ["password", "totp"] as const) {
  for (const submitted of [false, true]) {
    for (const observed of ["logged_in", "offer_prompt", "manual_action_required"]) {
      test(`${kind} ${submitted ? "already submitted" : "new submit"} observes responsive completion and ${observed}`, async () => {
        const input = { value: "", closest: () => null };
        const recovery = { attempts: 0 };
        let submits = 0;
        let observes = 0;
        const observe = async (_config: unknown, actual: unknown) => {
          assert.equal(actual, recovery);
          observes++;
          return observed;
        };
        const api = runInNewContext(`${steps}\n({fillPasswordStep,fillTotpStep})`, {
          Date, SELECTORS: { passwordInput: [], totpInput: [] },
          detectState: () => "totp_step",
          TIMEOUTS: { passwordStepMs: 1, totpStepMs: 1, finalSuccessMs: 1 },
          waitForVisible: async () => input,
          requestAccount: async () => ({ password: "fixture-only" }),
          requestTotpCode: async () => "123456",
          fillInput: async (_input: unknown, value: string) => { input.value = value; return true; },
          loginPreDispatchExhausted: async () => false,
    authorizeUntilStoppedAction: async () => true,
          claimLoginSubmit: () => true,
          submitClaimedLoginStep: async () => { submits++; return true; },
          sendAutomationSubmitReceipt: async () => true,
          sendState: async () => {}, compactPasswordSnapshot: () => "metadata",
          focusProfileBrowserWindowOnce: async () => true,
          loginTransitionTimeout: () => 1,
          observeLoginBootstrapState: observe,
          loginStateWaitOptions: (config: unknown, actual: unknown, options: object) => ({
            ...options, beforeObserve: () => observe(config, actual)
          }),
          waitForState: async (states: string[], _timeout: number, options: { beforeObserve: () => Promise<string> }) => {
            assert.ok(states.includes(observed));
            return options.beforeObserve();
          }
        });
        const config = { loginSubmittedControls: new Set(submitted ? [input] : []) };
        const result = kind === "password"
          ? await api.fillPasswordStep(config, recovery)
          : await api.fillTotpStep(config, false, recovery);
        assert.equal(result, observed);
        assert.equal(observes, 1);
        assert.equal(submits, submitted ? 0 : 1);
      });
    }
  }
}

for (const phase of ["", "totp_step"]) {
  test(`authenticated offer completes login without interacting with subscription (phase=${phase || "preexisting"})`, async () => {
    const finish = source.slice(source.indexOf("  async function finishLoggedIn"), source.indexOf("  async function activateLoginHome"));
    const results: unknown[][] = [];
    const run = runInNewContext(`${finish}\nfinishLoggedIn`, {
      detectState: () => "offer_prompt", SESSION_PHASE_KEY: "phase",
      sessionGet: async () => phase,
      sendResult: async (...args: unknown[]) => results.push(args),
      clickClaimOfferAndWait: () => { throw new Error("Login must not interact with an offer"); }
    });
    assert.equal(await run({}), "done");
    assert.deepEqual(results[0]?.slice(1), ["logged_in", phase ? "login_success" : "already_logged_in_preexisting"]);
  });
}
