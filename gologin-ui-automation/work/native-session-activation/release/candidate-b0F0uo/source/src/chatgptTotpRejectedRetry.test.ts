import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const claim = source.slice(source.indexOf("  function claimLoginSubmit"), source.indexOf("  async function fillEmailStep"));
const step = source.slice(source.indexOf("  async function fillTotpStep"), source.indexOf("  function createRegistrationTransitionWatch"));
function fixture(changeAt: string = "", owned = true) {
  const input = { isConnected: true, value: "" };
  const config = { nonce: "fixture", loginSubmittedControls: new WeakSet<object>(owned ? [input] : []) };
  let state = "invalid_totp", submits = 0, receipts = 0, requests = 0, waits = 0;
  const globals: Record<string, unknown> = {
    automationOwnershipLost: false, SELECTORS: { totpInput: ["input"] }, TIMEOUTS: {}, Date,
    waitForVisible: async () => input,
    writableRenderedMatches: () => [input], detectState: () => state,
    sleep: async () => { assert.equal(config.loginSubmittedControls.has(input), true); if (changeAt === "delay") state = "unknown"; },
    requestTotpCode: async () => { requests++; if (changeAt === "request") globals.automationOwnershipLost = true; return "123456"; },
    fillInput: async (_input: object, code: string) => { input.value = code; state = "totp_step"; return true; },
    loginPreDispatchExhausted: async () => false,
    authorizeUntilStoppedAction: async () => true,
    submitClaimedLoginStep: async () => { submits++; state = "logged_in"; return true; },
    sendAutomationSubmitReceipt: async () => { receipts++; return true; },
    loginTransitionTimeout: () => 1, loginStateWaitOptions: () => ({}),
    waitForState: async () => { waits++; return state; }, sendState: async () => {},
    observeLoginBootstrapState: async () => state, loginTransitionSnapshot: () => ""
  };
  const api = runInNewContext(`${claim}\n${step}\n({ fillTotpStep, claimLoginSubmit })`, globals);
  return { api, config, input, globals, setState: (v: string) => state = v, counts: () => ({ submits, receipts, requests, waits }) };
}
test("explicitly rejected owned TOTP gets one fresh-code retry while original claim stays held", async () => {
  const f = fixture();
  assert.equal(await f.api.fillTotpStep(f.config, true, {}), "logged_in");
  assert.deepEqual(f.counts(), { submits: 1, receipts: 1, requests: 1, waits: 1 });
  f.setState("invalid_totp");
  assert.equal(await f.api.fillTotpStep(f.config, true, {}), "invalid_totp");
  assert.equal(f.counts().submits, 1);
  assert.equal(f.config.loginSubmittedControls.has(f.input), true);
});
test("pending state and an unowned replacement control never grant a retry", async () => {
  for (const owned of [true, false]) {
    const f = fixture("", owned); if (owned) f.setState("totp_step");
    await f.api.fillTotpStep(f.config, true, {});
    assert.equal(f.counts().submits, 0); assert.equal(f.counts().requests, 0);
    assert.equal(f.counts().waits, 1);
  }
});
test("refused retry remains pending on the bounded observer instead of returning into a hot loop", async () => {
  const f = fixture("", false); f.setState("totp_step");
  let release!: (state: string) => void;
  f.globals.waitForState = async (states: string[], timeout: number) => {
    assert.ok(states.includes("invalid_totp")); assert.equal(timeout, 30000);
    return new Promise<string>(resolve => { release = resolve; });
  };
  let completed = false;
  const pending = f.api.fillTotpStep(f.config, true, {}).then(() => { completed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false); assert.equal(f.counts().submits, 0);
  release("unknown"); await pending;
});
test("navigation during delay or lost ownership during code request refuses all retry input", async () => {
  for (const changeAt of ["delay", "request"]) {
    const f = fixture(changeAt);
    assert.equal(await f.api.fillTotpStep(f.config, true, {}), "unknown");
    assert.equal(f.counts().submits, 0); assert.equal(f.input.value, "");
    assert.equal(f.config.loginSubmittedControls.has(f.input), true);
  }
});
