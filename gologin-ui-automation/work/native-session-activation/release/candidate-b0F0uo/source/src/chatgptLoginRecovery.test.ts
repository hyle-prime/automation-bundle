import assert from "node:assert/strict";
import { mkdtemp, readFile, rmdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WebSocket } from "ws";
import {
  CHATGPT_LOGIN_JOB_TIMEOUT_MS,
  ChatGptExtensionBridge,
  EXPECTED_CHATGPT_HELPER_VERSION,
  createNativeBridgeAuthHeaders
} from "./core/chatgptExtensionBridge.js";

const content = readFileSync(new URL("../extensions/chatgpt-login-helper/content.js", import.meta.url), "utf8");
const worker = readFileSync(new URL("../extensions/chatgpt-login-helper/native_bridge_client.js", import.meta.url), "utf8") + "\n" + readFileSync(new URL("../extensions/chatgpt-login-helper/service_worker.js", import.meta.url), "utf8");
const authSecret = Buffer.alloc(32, 9).toString("base64");
const dummyAccount = { username: "recovery@example.invalid", password: "fixture-only", totpSecret: "JBSWY3DPEHPK3PXP" };
type Json = Record<string, any>;

test("slow HTTP/WS results remain progress; 16 isolated jobs survive reopen past the old deadlines", async () => {
  let now = Date.now();
  const startedAt = now;
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false, nativeAuthSecret: authSecret, now: () => now });
  const endpoint = await bridge.start();
  const post = async (path: string, payload: Json): Promise<Json & { status: number }> => {
    const body = JSON.stringify({ helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, domain: "auth.openai.com", ...payload });
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}${path}`, {
      method: "POST", body,
      headers: { "content-type": "application/json", ...createNativeBridgeAuthHeaders(authSecret, "POST", path, body, now) }
    });
    return { status: response.status, ...await response.json() as Json };
  };
  let socket: WebSocket | undefined;
  try {
    const nonces = Array.from({ length: 16 }, (_, index) => bridge.registerJob({
      profileName: `recovery-${index}`, account: { ...dummyAccount, username: `fixture-${index}@example.invalid` },
      ttlMs: CHATGPT_LOGIN_JOB_TIMEOUT_MS
    }));
    const abort = new AbortController();
    let terminalSeen = false;
    const waiter = bridge.waitForEvent((event) => event.type === "result", 10_000, abort.signal)
      .then(() => { terminalSeen = true; }, () => undefined);
    now += 25 * 60_000;
    for (const [index, nonce] of nonces.entries()) {
      const slow = await post("/login-result", { nonce, state: "proxy_or_page_slow" });
      assert.equal(slow.terminal, false);
      assert.equal(slow.retryable, true);
      const presence = await post("/extension-event", { nonce, type: "presence", state: "boot" });
      assert.equal(presence.loginExpiresAt, startedAt + CHATGPT_LOGIN_JOB_TIMEOUT_MS);
      const credentials = await post("/credential-request", { nonce, state: "password_step" });
      assert.equal(credentials.username, `fixture-${index}@example.invalid`);
      assert.equal(credentials.password, dummyAccount.password);
    }
    socket = new WebSocket(`ws://${endpoint.host}:${endpoint.port}`, {
      headers: createNativeBridgeAuthHeaders(authSecret, "GET", "/", "", now)
    });
    await new Promise<void>((resolve, reject) => { socket!.once("open", resolve); socket!.once("error", reject); });
    const reply = new Promise<Json>((resolve) => socket!.once("message", (data) => resolve(JSON.parse(data.toString()))));
    socket.send(JSON.stringify({ type: "result", nonce: nonces[0], state: "proxy_or_page_slow", helperVersion: EXPECTED_CHATGPT_HELPER_VERSION }));
    assert.equal((await reply).terminal, false);
    assert.equal(terminalSeen, false);
    abort.abort();
    await waiter;

    const manual = await post("/login-result", { nonce: nonces[0], state: "manual_action_required" });
    assert.equal(manual.preserveConfig, true);
    const resumed = await post("/extension-event", { nonce: nonces[0], type: "presence" });
    assert.equal(resumed.loginExpiresAt, startedAt + CHATGPT_LOGIN_JOB_TIMEOUT_MS);
    const invalid = await post("/login-result", { nonce: nonces[1], state: "invalid_credentials" });
    assert.equal(invalid.terminal, true);
    assert.equal(bridge.hasNonce(nonces[1]!), false);
    assert.equal(bridge.hasNonce(nonces[2]!), true);
    const success = await post("/login-result", { nonce: nonces[2], state: "logged_in" });
    assert.equal(success.preserveConfig, false);
    assert.equal(bridge.hasNonce(nonces[2]!), false);
    bridge.clearNonce(nonces[3]!); // Explicit stop must not leave a resumable ticket.
    assert.equal((await post("/extension-event", { nonce: nonces[3], type: "presence" })).status, 403);
    now = startedAt + CHATGPT_LOGIN_JOB_TIMEOUT_MS;
    assert.ok(nonces.every((nonce) => !bridge.hasNonce(nonce)));
    assert.equal((await post("/credential-request", { nonce: nonces[0], state: "password_step" })).status, 403);
  } finally {
    if (socket) {
      const closed = new Promise<void>((resolve) => socket!.once("close", () => resolve()));
      socket.close();
      await closed;
    }
    await bridge.stop();
  }
});

test("native relay lease covers job deadlines; slow registration pages also remain resumable", async () => {
  const folder = await mkdtemp(join(tmpdir(), "gla-recovery-test-"));
  const authPath = join(folder, "bridge-auth.json");
  const bridge = new ChatGptExtensionBridge({ portRange: [0], nativeAuthStatePath: authPath, nativeAuthSecret: authSecret });
  try {
    const endpoint = await bridge.start();
    const initial = JSON.parse(await readFile(authPath, "utf8")) as Json;
    const before = Date.now();
    bridge.registerJob({ profileName: "long-login", account: dummyAccount, ttlMs: CHATGPT_LOGIN_JOB_TIMEOUT_MS });
    await bridge.start();
    const refreshed = JSON.parse(await readFile(authPath, "utf8")) as Json;
    assert.ok(refreshed.expiresAt >= before + CHATGPT_LOGIN_JOB_TIMEOUT_MS);
    assert.ok(refreshed.expiresAt > initial.expiresAt);
    const nonce = bridge.registerJob({ profileName: "unchanged-register", mode: "registration", registration: {
      password: "fixture", fullName: "Fixture", birthdate: "2002-01-01", maxRetries: 0
    } });
    const body = JSON.stringify({ nonce, state: "proxy_or_page_slow", helperVersion: EXPECTED_CHATGPT_HELPER_VERSION });
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/login-result`, {
      method: "POST", body, headers: createNativeBridgeAuthHeaders(authSecret, "POST", "/login-result", body)
    });
    assert.equal((await response.json() as Json).terminal, false);
    assert.equal(bridge.hasNonce(nonce), true);
  } finally {
    await bridge.stop();
    await rmdir(folder);
  }
});

function workerHarness(local: Json, clock: { now: number }) {
  const session: Json = {};
  let listener: (message: Json, sender: Json, reply: (result: Json) => void) => void;
  const store = (values: Json) => ({
    async get(keys: string | string[]) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((key) => key in values).map((key) => [key, values[key]])); },
    async set(update: Json) { Object.assign(values, update); },
    async remove(keys: string | string[]) { for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key]; },
    async setAccessLevel() {}
  });
  let response: Json = { ok: true };
  runInNewContext(worker, {
    importScripts() {}, URL, Date: { now: () => clock.now },
    chrome: {
      storage: { local: store(local), session: store(session) },
      tabs: { onRemoved: { addListener() {} } },
      runtime: {
        id: "fixture", onInstalled: { addListener() {} },
        onMessage: { addListener(value: typeof listener) { listener = value; } },
        sendNativeMessage(_host: string, _payload: Json, reply: (result: Json) => void) { reply(response); }
      }
    }
  });
  return {
    setResponse(value: Json) { response = value; },
    send(type: string, payload: Json = {}) {
      return new Promise<Json>((resolve) => listener({ source: "gla_chatgpt_helper", type, payload }, {
        id: "fixture", frameId: 0, url: "https://chatgpt.com/", tab: { id: 1, windowId: 1 }
      }, resolve));
    }
  };
}

test("real worker code restores only its nonce after restart at 30 minutes and never renews the absolute deadline", async () => {
  const local: Json = {};
  const clock = { now: Date.now() };
  const expiresAt = clock.now + CHATGPT_LOGIN_JOB_TIMEOUT_MS;
  let runtime = workerHarness(local, clock);
  await runtime.send("gla_chatgpt_nonce_set", { nonce: "fixture-resume" });
  await runtime.send("gla_chatgpt_port_set", { port: 38476 });
  runtime.setResponse({ ok: true, mode: "login", loginExpiresAt: expiresAt });
  await runtime.send("gla_chatgpt_extension_event", { type: "presence", nonce: "fixture-resume", domain: "chatgpt.com" });
  clock.now += 30 * 60_000;
  runtime = workerHarness(local, clock); // New worker + empty session, preserved local storage.
  assert.equal((await runtime.send("gla_chatgpt_nonce_get")).nonce, "fixture-resume");
  assert.equal((await runtime.send("gla_chatgpt_port_get")).port, 38476);
  await runtime.send("gla_chatgpt_phase_set", { phase: "password_step" });
  assert.equal(local.gla_chatgpt_helper_storage_expires_at, expiresAt);
  assert.deepEqual(Object.keys(local).sort(), [
    "gla_chatgpt_helper_login_expires_at", "gla_chatgpt_helper_nonce", "gla_chatgpt_helper_phase",
    "gla_chatgpt_helper_port", "gla_chatgpt_helper_storage_expires_at"
  ]);
  clock.now = expiresAt;
  assert.equal((await workerHarness(local, clock).send("gla_chatgpt_nonce_get")).nonce, "");
  await runtime.send("gla_chatgpt_nonce_remove");
  assert.equal(local.gla_chatgpt_helper_login_expires_at, undefined);
});

test("new registration nonce cannot inherit the previous Login recovery deadline", async () => {
  const clock = { now: Date.now() };
  const local: Json = {
    gla_chatgpt_helper_nonce: "previous-login",
    gla_chatgpt_helper_storage_expires_at: clock.now + CHATGPT_LOGIN_JOB_TIMEOUT_MS,
    gla_chatgpt_helper_login_expires_at: clock.now + CHATGPT_LOGIN_JOB_TIMEOUT_MS
  };
  const runtime = workerHarness(local, clock);
  await runtime.send("gla_chatgpt_nonce_set", { nonce: "new-registration" });
  assert.equal(local.gla_chatgpt_helper_login_expires_at, undefined);
  assert.equal(local.gla_chatgpt_helper_storage_expires_at, clock.now + 12 * 60_000);
});

function functionSource(start: string, end: string) {
  const from = content.indexOf(start);
  const to = content.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return content.slice(from, to);
}

test("Login accepts an actionable page appearing at minute 20 and reuses the server deadline on reopen", async () => {
  let now = 1000;
  const startedAt = now;
  const config = { mode: "login", loginExpiresAt: startedAt + CHATGPT_LOGIN_JOB_TIMEOUT_MS };
  let passwordCalls = 0;
  let completed = false;
  const run = runInNewContext(`${functionSource("async function runLogin", "let runInProgress")} runLogin;`, {
    Date: { now: () => now }, LOGIN_JOB_TIMEOUT_MS: CHATGPT_LOGIN_JOB_TIMEOUT_MS,
    TIMEOUTS: { extensionBootMs: 180000, pollMs: 500 },
    diagnoseLoginWorkerVersion: async () => undefined,
    loginStateWaitOptions: (_config: unknown, _recovery: unknown, options: unknown) => options,
    waitForState: async (_states: string[], ms: number) => { now += ms; return now >= startedAt + 20 * 60_000 ? "password_step" : "unknown"; },
    sendState: async () => {}, sleep: async (ms: number) => { now += ms; },
    fillPasswordStep: async () => { passwordCalls += 1; return "logged_in"; },
    finishLoggedIn: async () => { completed = true; return "done"; },
    isLoginResumeState: () => false,
    sendResult: async () => { throw new Error("must not terminate before the delayed page"); }
  });
  await run(config);
  assert.equal(passwordCalls, 1);
  assert.equal(completed, true);
  assert.equal(config.loginExpiresAt, startedAt + CHATGPT_LOGIN_JOB_TIMEOUT_MS);
});

test("Login field transitions use remaining time; Register and input timing stay unchanged", async () => {
  const timeout = runInNewContext(`${functionSource("function loginTransitionTimeout", "const REGISTRATION_ONBOARDING")} loginTransitionTimeout;`, {
    Date: { now: () => 1000 }
  });
  assert.equal(timeout({ mode: "login", loginExpiresAt: 901000 }, 120000), 900000);
  assert.equal(timeout({ mode: "registration", loginExpiresAt: 901000 }, 120000), 120000);
  assert.equal(timeout({ mode: "login", loginExpiresAt: 500 }, 120000), 0);
  for (const name of ["passwordStepMs", "totpStepMs", "finalSuccessMs"]) {
    assert.ok(content.includes(`loginTransitionTimeout(config, TIMEOUTS.${name})`));
  }
  const batch = await readFile(new URL("./core/chatgptLoginBatchService.ts", import.meta.url), "utf8");
  assert.match(batch, /ttlMs: CHATGPT_LOGIN_JOB_TIMEOUT_MS/);
  assert.match(batch, /CHATGPT_LOGIN_JOB_TIMEOUT_MS \+ 5_000/);
  assert.match(batch, /pair\.eventController\.abort\(\)/);
});

test("temporary TOTP bridge failure retries without falsely declaring an invalid code", async () => {
  let response: Json = { ok: false, reason: "native_bridge_unreachable" };
  const request = runInNewContext([
    functionSource("function sendRuntimeBounded", "async function requestNoiOfferRotation"),
    functionSource("async function requestTotpCode", "async function requestRegistrationOtp"),
    "requestTotpCode;"
  ].join("\n"), {
    setTimeout, clearTimeout, RUNTIME_REQUEST_TIMEOUT_MS: 15_000,
    sendRuntime: async () => response, basePayload: () => ({}), sessionSet: async () => {},
    updateMarker: () => {}, SESSION_PHASE_KEY: "phase"
  });
  await assert.rejects(request({ nonce: "fixture" }), /totp_bridge_temporarily_unavailable/);
  response = { ok: false, reason: "totp_limit_reached" };
  assert.equal(await request({ nonce: "fixture" }), "");
  response = { ok: true, nonce: "fixture", code: "123456" };
  assert.equal(await request({ nonce: "fixture" }), "123456");
});
