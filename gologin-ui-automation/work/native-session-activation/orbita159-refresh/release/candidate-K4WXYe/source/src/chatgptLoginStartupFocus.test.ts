import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const fn = source.slice(source.indexOf("  async function focusZeroEventLoginStartup"), source.indexOf("  async function activateLoginHome"));
for (const kind of ["zero", "events", "changed-state", "changed-control", "dialog"] as const) {
  test(`startup focus only once for same zero-event CTA: ${kind}`, async () => {
    let pulses = 0, observations = 0;
    const login = { isConnected: true };
    const document = { hasFocus: () => false, visibilityState: "hidden" };
    const api = runInNewContext(`${fn}\n({focusZeroEventLoginStartup})`, {
      document, automationOwnershipLost: false, detectState: () => kind === "changed-state" ? "email_step" : "logged_out_home",
      hasLoginFormRendered: () => false, loginHasUnknownBlockingDialog: () => kind === "dialog", loginCookieConsentDialogs: () => [],
      loginEntryCandidates: () => [login], loginButton: () => kind === "changed-control" ? {} : login,
      authorizeUntilStoppedAction: async () => true, basePayload: () => ({}),
      sendRuntime: async (_type: string, payload: { action: string }) => { assert.equal(payload.action, "activate_startup_once"); pulses++; return { ok: true }; },
      observeLoginBootstrapState: async () => { observations++; return "logged_out_home"; }
    });
    const recovery = {};
    const evidence = { ok: true, inputDispatched: true, observedEvents: { trusted: kind === "events" ? 1 : 0, untrusted: 0, clicks: 0 } };
    for (let i = 0; i < 2; i++) await api.focusZeroEventLoginStartup({}, recovery, login, document, evidence);
    assert.equal(pulses, kind === "zero" ? 1 : 0);
    assert.equal(observations, kind === "zero" ? 1 : 0);
  });
}
