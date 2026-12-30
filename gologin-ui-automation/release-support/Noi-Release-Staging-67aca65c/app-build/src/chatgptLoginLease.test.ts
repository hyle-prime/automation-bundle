import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket } from "ws";
import { ChatGptExtensionBridge, EXPECTED_CHATGPT_HELPER_VERSION, createNativeBridgeAuthHeaders } from "./core/chatgptExtensionBridge.js";

const secret = Buffer.alloc(32, 19).toString("base64");
const account = { username: "lease@example.invalid", password: "fixture-only", totpSecret: "JBSWY3DPEHPK3PXP" };

test("Auto Create presence exposes only the exact bound profile and account to its helper", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false, nativeAuthSecret: secret });
  const endpoint = await bridge.start();
  const profileId = "a".repeat(24);
  const nonce = bridge.registerJob({ profileName: "fixture", profileId, account,
    autoCreateOfferGate: true, loginUntilStopped: true });
  const plainNonce = bridge.registerJob({ profileName: "plain", profileId, account, loginUntilStopped: true });
  const post = async (value: string) => {
    const body = JSON.stringify({ nonce: value, loginAttemptId: "fixture-attempt", type: "presence",
      state: "boot", helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, domain: "chatgpt.com" });
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/extension-event`, {
      method: "POST", body, headers: { "content-type": "application/json",
        ...createNativeBridgeAuthHeaders(secret, "POST", "/extension-event", body) }
    });
    assert.equal(response.status, 200);
    return await response.json() as Record<string, any>;
  };
  try {
    const response = await post(nonce);
    assert.deepEqual(response.autoCreateAccountBinding, { profileId, jobId: nonce, email: account.username });
    assert.equal(JSON.stringify(response.autoCreateAccountBinding).includes(account.password), false);
    assert.equal(JSON.stringify(response.autoCreateAccountBinding).includes(account.totpSecret), false);
    assert.equal((await post(plainNonce)).autoCreateAccountBinding, undefined);
  } finally { await bridge.stop(); }
});

test("Operator login lease survives proxy outages and repeated reopen beyond the old TTL; Stop revokes it", async () => {
  let now = Date.now();
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false, nativeAuthSecret: secret, now: () => now });
  const endpoint = await bridge.start();
  const post = async (path: string, payload: Record<string, unknown>): Promise<Record<string, any> & { status: number }> => {
    const body = JSON.stringify({ helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, domain: "auth.openai.com", ...payload });
    const r = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, { method: "POST", body,
      headers: { "content-type": "application/json", ...createNativeBridgeAuthHeaders(secret, "POST", path, body, now) } });
    return { status: r.status, ...await r.json() as Record<string, any> };
  };
  const nonce = bridge.registerJob({ profileName: "same-name", browserProvider: "gpm", account, ttlMs: 1, loginUntilStopped: true, holdState: "launch_ready" });
  const other = bridge.registerJob({ profileName: "same-name", browserProvider: "gpm", account: { ...account, username: "other@example.invalid" }, loginUntilStopped: true });
  try {
    for (let reopen = 0; reopen < 10; reopen += 1) {
      now += 2 * 24 * 60 * 60_000;
      const loginAttemptId = `attempt-${reopen}`;
      const payload = { nonce, loginAttemptId };
      const presence = await post("/extension-event", { ...payload, type: "presence", state: "boot" });
      assert.equal(presence.loginUntilStopped, true);
      assert.ok(Number.isFinite(presence.loginExpiresAt));
      assert.equal(bridge.hasNonce(nonce), true);
      // Each new document must acquire a slot; a heartbeat cannot reset quotas.
      assert.equal((await post("/credential-request", { ...payload, state: "email_step" })).reason, "validation_hold");
      bridge.releaseHold(nonce);
      if (reopen > 0) {
        assert.equal((await post("/extension-event", { nonce, loginAttemptId: `attempt-${reopen - 1}`, type: "presence", state: "boot" })).reason, "stale_login_attempt");
      }
      const released = await post("/credential-request", { ...payload, state: "email_step" });
      assert.equal(released.username, account.username);
      assert.equal((await post("/totp-request", payload)).status, 200);
      assert.equal((await post("/totp-request", payload)).status, 200);
      await post("/extension-event", { ...payload, type: "presence", state: "boot" });
      assert.equal((await post("/totp-request", payload)).reason, "totp_limit_reached");
      assert.equal((await post("/credential-request", { nonce, loginAttemptId: `old-${loginAttemptId}`, state: "password_step" })).reason, "stale_login_attempt");
      const paused = await post("/login-result", { ...payload, state: "manual_action_required" });
      assert.equal(paused.preserveConfig, true);
      assert.equal(bridge.hasNonce(nonce), true);
      assert.equal(bridge.retainForManualRecovery(nonce, 1), true);
    }
    const stoppedAttempt = { nonce, loginAttemptId: "attempt-9" };
    bridge.clearNonce(nonce);
    assert.equal((await post("/credential-request", stoppedAttempt)).reason, "unknown_or_expired_nonce");
    assert.equal((await post("/extension-event", { ...stoppedAttempt, type: "presence" })).reason, "unknown_or_expired_nonce");
    assert.equal(bridge.hasNonce(other), true, "Stop for one lease cannot cross-bind the equal profile name");
  } finally { await bridge.stop(); }
});

test("email, password and success across separate documents keep automatic login evidence", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false, nativeAuthSecret: secret });
  const endpoint = await bridge.start();
  const nonce = bridge.registerJob({ profileName: "redirects", account, loginUntilStopped: true });
  const post = async (path: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify({ nonce, helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, domain: "auth.openai.com", ...payload });
    const response = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, { method: "POST", body, headers: { "content-type": "application/json", ...createNativeBridgeAuthHeaders(secret, "POST", path, body) } });
    assert.equal(response.status, 200);
    return await response.json() as Record<string, any>;
  };
  try {
    for (const state of ["email_step", "password_step"]) {
      const loginAttemptId = `document-${state}`;
      await post("/extension-event", { loginAttemptId, type: "presence", state });
      bridge.releaseHold(nonce);
      await post("/credential-request", { loginAttemptId, state });
      await post("/extension-event", { loginAttemptId, type: "automation_receipt", state, receipt: "submit_dispatched" });
    }
    await post("/extension-event", { loginAttemptId: "document-success", type: "presence", state: "logged_in" });
    const event = bridge.waitForEvent(e => e.type === "result" && e.nonce === nonce, 1000);
    const response = await post("/login-result", { loginAttemptId: "document-success", state: "logged_in", notes: "login_success" });
    assert.equal((await event).status, "login_success");
    assert.equal(response.preserveConfig, true);
    assert.equal(bridge.hasNonce(nonce), true);
  } finally { await bridge.stop(); }
});

test("HTTP and WebSocket success retain an Operator lease and stale attempts cannot submit receipts", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false, nativeAuthSecret: secret });
  const endpoint = await bridge.start();
  const socket = new WebSocket(`ws://127.0.0.1:${endpoint.port}`, { headers: createNativeBridgeAuthHeaders(secret, "GET", "/") });
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const nonce = bridge.registerJob({ profileName: "retained", account, loginUntilStopped: true });
  const request = (message: Record<string, unknown>): Promise<Record<string, any>> => new Promise((resolve) => {
    socket.once("message", raw => resolve(JSON.parse(raw.toString())));
    socket.send(JSON.stringify({ helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, nonce, ...message }));
  });
  try {
    await request({ type: "hello", loginAttemptId: "attempt-first", state: "logged_in" });
    const result = await request({ type: "result", loginAttemptId: "attempt-first", state: "logged_in", notes: "already_logged_in_preexisting" });
    assert.equal(result.preserveConfig, true);
    assert.equal(bridge.hasNonce(nonce), true);
    await request({ type: "hello", loginAttemptId: "attempt-next", state: "email_step" });
    bridge.releaseHold(nonce);
    assert.equal((await request({ type: "account_request", loginAttemptId: "attempt-first" })).reason, "stale_login_attempt");
    assert.equal((await request({ type: "account_request", loginAttemptId: "attempt-next" })).username, account.username);
    bridge.clearNonce(nonce);
    assert.equal((await request({ type: "account_request", loginAttemptId: "attempt-next" })).reason, "unknown_or_expired_nonce");
  } finally { socket.close(); await bridge.stop(); }
});
