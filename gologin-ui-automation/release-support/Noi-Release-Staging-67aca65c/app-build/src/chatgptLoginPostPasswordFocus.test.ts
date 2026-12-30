import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { ChatGptExtensionBridge, EXPECTED_CHATGPT_HELPER_VERSION, createNativeBridgeAuthHeaders } from "./core/chatgptExtensionBridge.js";

const content = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const step = content.slice(content.indexOf("  async function fillPasswordStep"), content.indexOf("  async function fillTotpStep"));

for (const kind of ["ready", "stalled", "stop", "changed"] as const) {
  test(`password transition continues without waiting for native focus: ${kind}`, async () => {
    let now = 0, state = "password_step", focusCalls = 0;
    const context: Record<string, any> = {
      Date: { now: () => now }, TIMEOUTS: { passwordStepMs: 5000, totpStepMs: 5000 }, SELECTORS: { passwordInput: [] },
      automationOwnershipLost: false,
      waitForVisible: async () => input,
      loginPreDispatchExhausted: async () => false,
      requestAccount: async () => ({ password: "fixture-password" }),
      fillInput: async (_input: unknown, value: string) => { input.value = value; return true; },
      authorizeUntilStoppedAction: async () => {
        if (now >= 3000 && kind === "stop") context.automationOwnershipLost = true;
        if (now >= 3000 && kind === "changed") state = "totp_step";
        return !context.automationOwnershipLost;
      },
      submitClaimedLoginStep: async () => true,
      sendAutomationSubmitReceipt: async () => true,
      sendState: async () => {}, compactPasswordSnapshot: () => "metadata",
      focusProfileBrowserWindowOnce: async () => { focusCalls++; return new Promise(() => {}); },
      loginTransitionTimeout: () => 5000,
      observeLoginBootstrapState: async () => state,
      detectState: () => state,
      waitForState: async (_wanted: string[], _timeout: number, options: { beforeObserve(): Promise<string> }) => {
        if (kind === "ready") { state = "totp_step"; return options.beforeObserve(); }
        now = 3100;
        await options.beforeObserve();
        // Give the one recovery request a turn to start, then let the next
        // state arrive while native focus is still unresolved.
        await Promise.resolve(); await Promise.resolve();
        state = "totp_step";
        return options.beforeObserve();
      }
    };
    const input = { isConnected: true, value: "" };
    const config = { nonce: "fixture", loginSubmittedControls: new WeakSet() };
    const run = runInNewContext(`${step};fillPasswordStep`, context);
    assert.equal(await run(config, {}), "totp_step");
    assert.equal(focusCalls, kind === "stalled" ? 1 : 0);
  });
}

for (const kind of ["stop", "advanced", "invalid_totp"] as const) {
  test(`queued native focus authorization is revoked after ${kind}`, async () => {
    const secret = Buffer.alloc(32, 23).toString("base64");
    let check!: () => boolean, release!: () => void, started!: () => void;
    const pending = new Promise<void>(r => { release = r; });
    const arrived = new Promise<void>(r => { started = r; });
    const bridge = new ChatGptExtensionBridge({ portRange: [0], nativeAuthSecret: secret, persistNativeAuthState: false,
      registrationWindowActivation: async (_name, _provider, canActivate) => {
        check = canActivate!; started(); await pending;
        return { status: check() ? "activated" : "not_activated", elapsedMs: 0 };
      }
    });
    const endpoint = await bridge.start();
    bridge.registerJob({ nonce: "fixture", profileName: "fixture", account: { username: "fixture@example.invalid", password: "dummy", totpSecret: "" } });
    const post = async (path: string, payload: object) => {
      const body = JSON.stringify({ helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, nonce: "fixture", domain: "auth.openai.com", ...payload });
      return fetch(`http://${endpoint.host}:${endpoint.port}${path}`, { method: "POST", headers: { "content-type": "application/json", ...createNativeBridgeAuthHeaders(secret, "POST", path, body) }, body });
    };
    try {
      const request = post("/registration-window-activation", { action: "activate_once", state: "password_step" });
      await arrived;
      assert.equal(check(), true);
      if (kind === "stop") bridge.clearNonce("fixture");
      else await post("/extension-event", { type: "state", state: kind === "invalid_totp" ? "invalid_totp" : "totp_step" });
      assert.equal(check(), false);
      release();
      assert.equal((await (await request).json()).ok, false);
    } finally { release(); await bridge.stop(); }
  });
}
