import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import {
  ChatGptExtensionBridge,
  EXPECTED_CHATGPT_HELPER_VERSION,
  chatGptStartupUrl,
  createNativeBridgeAuthHeaders,
  generateChatGptLoginNonce,
  maskNonce,
  type BridgeStartResult
} from "./core/chatgptExtensionBridge.js";
import type { ChatGptAccountInput } from "./core/chatgptLoginTypes.js";
import type { BrowserProvider } from "./core/browserProviders/types.js";
import { releasePlacedLoginProfile } from "./core/chatgptLoginBatchService.js";
import { createLoginReceiptStore } from "./core/autoCreateLoginReceiptStore.js";

const testSecret = "JBSWY3DPEHPK3PXP";
const nativeAuthSecret = Buffer.alloc(32, 7).toString("base64");

test("workflow prepare waits for durable ownership before acknowledging the companion", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "prepare-fixture", profileId: "b".repeat(24),
      account: account("prepare@example.invalid", "fixture"), autoCreateOfferGate: true });
    let entered!: () => void, release!: (value: boolean) => void;
    const observed = new Promise<void>(resolve => { entered = resolve; });
    const persisted = new Promise<boolean>(resolve => { release = resolve; });
    bridge.setAutoCreateWorkflowPrepareHandler(nonce, async () => { entered(); return persisted; });
    let acknowledged = false;
    const prepared = nativePost(endpoint, "/extension-event", helperPayload({ type: "state", nonce,
      state: "logged_in", notes: "auto_create_workflow_prepared" })).then(reply => {
        acknowledged = true; return reply;
      });
    await observed;
    assert.equal(acknowledged, false);
    release(true);
    assert.equal((await prepared).status, 200);
  });
});

test("late workflow preparation cannot acknowledge an owner removed during persistence", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "retired-prepare-fixture", profileId: "c".repeat(24),
      account: account("prepare@example.invalid", "fixture"), autoCreateOfferGate: true });
    let entered!: () => void, release!: (value: boolean) => void;
    const observed = new Promise<void>(resolve => { entered = resolve; });
    const persisted = new Promise<boolean>(resolve => { release = resolve; });
    bridge.setAutoCreateWorkflowPrepareHandler(nonce, async () => { entered(); return persisted; });
    const prepared = nativePost(endpoint, "/extension-event", helperPayload({ type: "state", nonce,
      state: "logged_in", notes: "auto_create_workflow_prepared" }));
    await observed;
    bridge.clearNonce(nonce);
    release(true);
    assert.equal((await prepared).status, 409);
  });
});

test("a terminal result is not acknowledged or emitted before its durable receiver commits", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "receipt-fixture", profileId: "a".repeat(24),
      account: account("fixture@example.invalid", "fixture"), autoCreateOfferGate: true });
    let release!: (value: boolean) => void, entered!: () => void;
    const observed = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<boolean>(resolve => { release = resolve; });
    const durable: unknown[] = [];
    (bridge as any).setAutoCreateLoginReceiptHandler(nonce, async (event: unknown) => {
      entered(); if (!await pending) return false; durable.push(structuredClone(event)); return true;
    });
    const received: unknown[] = [];
    bridge.on("event", event => { if (event.type === "result") received.push(event); });
    const result = nativePost(endpoint, "/login-result", helperPayload({ type: "login-result", nonce,
      state: "logged_in", notes: "login_success" }));
    await observed;
    assert.equal(durable.length, 0);
    assert.equal(received.length, 0);
    release(true);
    assert.equal((await result).status, 200);
    assert.equal(durable.length, 1);
    assert.equal(received.length, 1);
  });
});

test("a failed durable receipt does not acknowledge or emit the terminal result", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "receipt-fixture", profileId: "a".repeat(24),
      account: account("fixture@example.invalid", "fixture"), autoCreateOfferGate: true });
    bridge.setAutoCreateLoginReceiptHandler(nonce, async () => { throw new Error("synthetic storage failure"); });
    const received: unknown[] = [];
    bridge.on("event", event => { if (event.type === "result") received.push(event); });
    const response = await nativePost(endpoint, "/login-result", helperPayload({ type: "login-result", nonce,
      state: "logged_in", notes: "login_success" }));
    assert.equal(response.status, 503);
    assert.equal(received.length, 0);
    assert.equal(bridge.hasNonce(nonce), true);
  });
});

test("a receipt completing after its job is removed cannot emit or acknowledge", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "receipt-fixture", profileId: "a".repeat(24),
      account: account("fixture@example.invalid", "fixture"), autoCreateOfferGate: true });
    let release!: (value: boolean) => void, entered!: () => void;
    const pending = new Promise<boolean>(resolve => { release = resolve; });
    const observed = new Promise<void>(resolve => { entered = resolve; });
    const durable: string[] = [], emitted: unknown[] = [];
    bridge.setAutoCreateLoginReceiptHandler(nonce, async event => { entered(); await pending; durable.push(event.profileId); return true; });
    bridge.on("event", event => { if (event.type === "result") emitted.push(event); });
    const result = nativePost(endpoint, "/login-result", helperPayload({ type: "login-result", nonce,
      state: "logged_in", notes: "login_success" }));
    await observed;
    bridge.clearNonce(nonce);
    release(true);
    assert.equal((await result).status, 503);
    assert.deepEqual(durable, ["a".repeat(24)]);
    assert.equal(emitted.length, 0);
  });
});

test("WebSocket terminal result is denied when durable receipt fails", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "receipt-fixture", profileId: "a".repeat(24),
      account: account("fixture@example.invalid", "fixture"), autoCreateOfferGate: true });
    bridge.setAutoCreateLoginReceiptHandler(nonce, async () => false);
    const received: unknown[] = [];
    bridge.on("event", event => { if (event.type === "result") received.push(event); });
    const socket = await connect(endpoint);
    try {
      const response = await request(socket, helperPayload({ type: "result", nonce, state: "logged_in", notes: "login_success" }));
      assert.equal(response.type, "denied");
      assert.equal(response.reason, "login_receipt_unconfirmed");
      assert.equal(received.length, 0);
      assert.equal(bridge.hasNonce(nonce), true);
    } finally { socket.close(); }
  });
});

test("HTTP terminal ACK follows a receipt that survives a journal restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-bridge-receipt-"));
  try {
    const path = join(directory, "receipts.json");
    await withBridge(async (bridge, endpoint) => {
      const nonce = bridge.registerJob({ profileName: "receipt-fixture", profileId: "a".repeat(24),
        account: account("fixture@example.invalid", "fixture"), autoCreateOfferGate: true, loginUntilStopped: true });
      const attemptId = "fixture_attempt_1";
      assert.equal((await nativePost(endpoint, "/extension-event", helperPayload({ type: "presence", nonce, loginAttemptId: attemptId }))).status, 200);
      const store = createLoginReceiptStore(path);
      bridge.setAutoCreateLoginReceiptHandler(nonce, async observation => (await store.record({
        generation: 1, operationId: "fixture-owner", slot: 1, profileId: observation.profileId,
        accountCorrelationId: "opaque_account_correlation", attempt: 1, bridgeAttemptId: observation.loginAttemptId!
      }, observation.state, observation.status)) !== "conflict");
      const payload = helperPayload({ type: "login-result", nonce, loginAttemptId: attemptId,
        state: "logged_in", notes: "login_success" });
      assert.equal((await nativePost(endpoint, "/login-result", payload)).status, 200);
      const journal = createLoginReceiptStore(path);
      assert.equal((await journal.list()).length, 1);
      assert.equal((await nativePost(endpoint, "/login-result", payload)).status, 200);
      const records = await createLoginReceiptStore(path).list();
      assert.equal(records.length, 1);
      assert.equal(records[0]?.operationId, "fixture-owner");
      assert.doesNotMatch(JSON.stringify(records), /fixture@example|fixture-password|nonce/i);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a receipt committed before a lost ACK is retained and accepted only as an identical duplicate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-bridge-receipt-"));
  try {
    const path = join(directory, "receipts.json");
    await withBridge(async (bridge, endpoint) => {
      const nonce = bridge.registerJob({ profileName: "receipt-fixture", profileId: "a".repeat(24),
        account: account("fixture@example.invalid", "fixture"), autoCreateOfferGate: true, loginUntilStopped: true });
      const attemptId = "fixture_attempt_1";
      assert.equal((await nativePost(endpoint, "/extension-event", helperPayload({ type: "presence", nonce, loginAttemptId: attemptId }))).status, 200);
      let loseAck = true;
      bridge.setAutoCreateLoginReceiptHandler(nonce, async observation => {
        const result = await createLoginReceiptStore(path).record({ generation: 1, operationId: "fixture-owner", slot: 1,
          profileId: observation.profileId, accountCorrelationId: "opaque_account_correlation", attempt: 1,
          bridgeAttemptId: observation.loginAttemptId! }, observation.state, observation.status);
        if (loseAck) { loseAck = false; throw new Error("synthetic failure after commit"); }
        return result !== "conflict";
      });
      const received: unknown[] = [];
      bridge.on("event", event => { if (event.type === "result") received.push(event); });
      const payload = helperPayload({ type: "login-result", nonce, loginAttemptId: attemptId, state: "logged_in" });
      assert.equal((await nativePost(endpoint, "/login-result", payload)).status, 503);
      assert.equal(received.length, 0);
      assert.equal((await createLoginReceiptStore(path).list()).length, 1);
      assert.equal((await nativePost(endpoint, "/login-result", payload)).status, 200);
      assert.equal(received.length, 1);
      assert.equal((await createLoginReceiptStore(path).list()).length, 1);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("only a verified current Nối bootstrap satisfies startup evidence", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = 'a'.repeat(48), bootstrapAttemptId = 'b'.repeat(48), profileId = 'c'.repeat(24);
    bridge.registerJob({ noiAuthority: kind => kind === 'proxy', profileName: 'fixture-profile', profileId, nonce,
      bootstrapAttemptId, account: account('fixture@example.invalid', 'fixture-password'),
      loginUntilStopped: true, trialNoiNetworkHeld: true });
    let complete!: (value: boolean) => void;
    let ready = new Promise<boolean>(resolve => { complete = resolve; });
    bridge.setTrialNoiBootstrapVerifier(nonce, () => ready);
    const presence = (documentId: string) => nativePost(endpoint, '/extension-event', helperPayload({
      type: 'noi_bootstrap_presence', nonce, bootstrapAttemptId, tabId: 1, documentId, gla_port: endpoint.port }));
    assert.equal(bridge.hasVerifiedNoiBootstrap(nonce), false);
    await presence('first');
    assert.equal(bridge.hasVerifiedNoiBootstrap(nonce), false);
    complete(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(bridge.hasVerifiedNoiBootstrap(nonce), true);
    ready = new Promise<boolean>(resolve => { complete = resolve; });
    await presence('replacement');
    assert.equal(bridge.hasVerifiedNoiBootstrap(nonce), false);
    complete(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(bridge.hasVerifiedNoiBootstrap(nonce), false);
    bridge.clearNonce(nonce);
    assert.equal(bridge.hasVerifiedNoiBootstrap(nonce), false);
  });
});

test("conflicting duplicate Nối result is rejected without changing the accepted receipt", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = 'a'.repeat(48), bootstrapAttemptId = 'b'.repeat(48), profileId = 'c'.repeat(24);
    const requestId = '11111111-1111-4111-8111-111111111111';
    bridge.registerJob({ noiAuthority: kind => kind === "proxy", profileName: 'fixture-profile', profileId, nonce, bootstrapAttemptId,
      account: account('fixture@example.invalid', 'fixture-password'), loginUntilStopped: true, trialNoiNetworkHeld: true });
    assert.equal(bridge.prepareTrialNoiProxyRequest(nonce, requestId), true);
    bridge.setTrialNoiBootstrapVerifier(nonce, async () => true);
    for (let probe = 0; probe < 2; probe++) await nativePost(endpoint, '/extension-event', helperPayload({ type: 'noi_bootstrap_presence',
      nonce, bootstrapAttemptId, tabId: 1, documentId: 'fixture', gla_port: endpoint.port }));
    const body = { type: 'noi_bootstrap_proxy_result', tabId: 1, documentId: 'fixture', nonce, bootstrapAttemptId, profileId, requestId,
      code: 'APPLIED', acceptance: 'ACCEPTED', ok: true };
    assert.equal((await nativePost(endpoint, '/extension-event', body)).status, 200);
    assert.equal((await nativePost(endpoint, '/extension-event', { ...body, ok: false })).status, 409);
    const stored = await bridge.waitForTrialNoiProxyResult(nonce, requestId, new AbortController().signal, 1000);
    assert.equal(stored.ok, true);
  });
});

test("clearing a Nối login job fences an in-flight network verifier and subsequent credentials", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = 'b'.repeat(48), profileId = 'a'.repeat(24), attemptId = '01234567-89ab-4cde-8fab-0123456789ab';
    bridge.registerJob({ profileName: 'profile-1', profileId, nonce,
      account: account('fixture@example.invalid', 'fixture-password'), loginUntilStopped: true,
      trialNoiNetworkHeld: true });
    let finish!: (value: boolean) => void;
    let entered!: () => void;
    const began = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<boolean>(resolve => { finish = resolve; });
    bridge.setTrialNoiNetworkVerifier(nonce, async () => { entered(); return pending; });
    assert.equal((await nativePost(endpoint, '/extension-event', helperPayload({ type: 'presence', nonce,
      loginAttemptId: attemptId }))).status, 200);
    const release = bridge.releaseTrialNoiNetworkHold(nonce, attemptId);
    await began;
    bridge.clearNonce(nonce);
    finish(true);
    assert.equal(await release, false);
    assert.equal(bridge.hasNonce(nonce), false);
    const response = await nativePost(endpoint, '/credential-request', helperPayload({ type: 'credential-request',
      nonce, loginAttemptId: attemptId, state: 'email_step' }));
    assert.notEqual(response.status, 200);
  });
});

test("native proxy readiness evidence remains bounded and cannot release credentials", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = 'b'.repeat(48), bootstrapAttemptId = 'c'.repeat(48), profileId = 'a'.repeat(24);
    const requestId = '11111111-1111-4111-8111-111111111111';
    bridge.registerJob({ noiAuthority: kind => kind === "proxy", profileName: 'profile-1', profileId, nonce, bootstrapAttemptId,
      account: account('fixture@example.invalid', 'fixture-password'), loginUntilStopped: true, trialNoiNetworkHeld: true });
    assert.equal(bridge.prepareTrialNoiProxyRequest(nonce, requestId), true);
    bridge.setTrialNoiBootstrapVerifier(nonce, async () => true);
    for (let probe = 0; probe < 2; probe++) await nativePost(endpoint, '/extension-event', helperPayload({ type: 'noi_bootstrap_presence',
      nonce, bootstrapAttemptId, tabId: 1, documentId: 'fixture', gla_port: endpoint.port }));
    const presence = await nativePost(endpoint, '/extension-event', helperPayload({ type: 'noi_bootstrap_presence', nonce,
      bootstrapAttemptId, tabId: 1, documentId: 'doc', gla_port: endpoint.port }));
    assert.equal(presence.status, 200);
    const response = await nativePost(endpoint, '/extension-event', { type: 'noi_bootstrap_proxy_result', tabId: 1, documentId: 'fixture', nonce,
      bootstrapAttemptId, profileId, requestId, code: 'APP_NOT_READY', acceptance: 'NOT_SENT', ok: false,
      readinessState: 'WAIT_WINDOWS', probeNative: 'UNCONFIRMED', probeAgeMs: 123, probeRank: 'private-secret' });
    assert.equal(response.status, 200);
    const result = await bridge.waitForTrialNoiProxyResult(nonce, requestId, new AbortController().signal, 1000);
    assert.deepEqual(result.readiness, { readinessState: 'WAIT_WINDOWS', probeNative: 'UNCONFIRMED', probeAgeMs: 123 });
    const credentials = await nativePost(endpoint, '/credential-request', helperPayload({ type: 'credential-request', nonce, state: 'email_step' }));
    assert.notEqual(credentials.status, 200);
    assert.doesNotMatch(JSON.stringify(result), /private-secret|fixture-password/);
  });
});

test("Nối request diagnostics survive an unavailable result without exposing unapproved data", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = 'd'.repeat(48), bootstrapAttemptId = 'e'.repeat(48), profileId = 'a'.repeat(24);
    const requestId = '11111111-1111-4111-8111-111111111111';
    bridge.registerJob({ noiAuthority: kind => kind === "proxy", profileName: 'profile-1', profileId, nonce, bootstrapAttemptId,
      account: account('fixture@example.invalid', 'fixture-password'), loginUntilStopped: true, trialNoiNetworkHeld: true });
    assert.equal(bridge.prepareTrialNoiProxyRequest(nonce, requestId), true);
    bridge.setTrialNoiBootstrapVerifier(nonce, async () => true);
    for (let probe = 0; probe < 2; probe++) await nativePost(endpoint, '/extension-event', helperPayload({ type: 'noi_bootstrap_presence',
      nonce, bootstrapAttemptId, tabId: 1, documentId: 'fixture', gla_port: endpoint.port }));
    const result = await nativePost(endpoint, '/extension-event', { type: 'noi_bootstrap_proxy_result', tabId: 1, documentId: 'fixture', nonce,
      bootstrapAttemptId, profileId, requestId, code: 'UNAVAILABLE', acceptance: 'NOT_SENT', ok: false,
      requestPhase: 'complete', failurePhase: 'dispatch', requestFailure: 'remote_unavailable',
      queueWaitMs: 345, dispatchWaitMs: 40, password: 'private-password', extra: 'private-data' });
    assert.equal(result.status, 200);
    const recorded = await bridge.waitForTrialNoiProxyResult(nonce, requestId, new AbortController().signal, 1000);
    assert.deepEqual(recorded.readiness, { requestPhase: 'complete', failurePhase: 'dispatch',
      requestFailure: 'remote_unavailable', queueWaitMs: 345, dispatchWaitMs: 40 });
    assert.doesNotMatch(JSON.stringify(recorded), /private-password|private-data/);
  });
});

async function withBridge(
  run: (bridge: ChatGptExtensionBridge, endpoint: BridgeStartResult) => Promise<void>,
  registrationBirthdateInput?: (
    profileName: string,
    isoBirthdate: string,
    browserProvider?: BrowserProvider
  ) => Promise<{ status: "filled"; elapsedMs: number }>,
  registrationWindowActivation?: (
    profileName: string,
    browserProvider?: BrowserProvider
  ) => Promise<{ status: "activated"; elapsedMs: number }>
): Promise<void> {
  const bridge = new ChatGptExtensionBridge({
    portRange: [0],
    credentialTtlMs: 30_000,
    nativeAuthSecret,
    persistNativeAuthState: false,
    registrationBirthdateInput,
    registrationWindowActivation
  });
  const endpoint = await bridge.start();
  try {
    await run(bridge, endpoint);
  } finally {
    await bridge.stop();
  }
}

function connect(endpoint: BridgeStartResult): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${endpoint.host}:${endpoint.port}`, {
      headers: createNativeBridgeAuthHeaders(nativeAuthSecret, "GET", "/")
    });
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

function request(socket: WebSocket, message: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("message timeout")), 2000);
    socket.once("message", (raw) => {
      clearTimeout(timeout);
      resolve(JSON.parse(raw.toString()) as Record<string, unknown>);
    });
    socket.send(JSON.stringify(message));
  });
}

function account(username: string, password: string): ChatGptAccountInput {
  return { username, password, totpSecret: testSecret };
}

function helperPayload(message: Record<string, unknown>): Record<string, unknown> {
  return { helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, ...message };
}

test("email verification remains an intermediate observation before the password submit receipt", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "password-choice-fixture", account: account("fixture@example.invalid", "fixture-password") });
    const observed = bridge.waitForEvent(event => event.nonce === nonce && event.state === "email_verification_step", 1000);
    const state = await nativePost(endpoint, "/extension-event", helperPayload({ type: "state", nonce, state: "email_verification_step" }));
    assert.equal(state.status, 200);
    assert.equal((await observed).state, "email_verification_step");
    assert.equal((await nativePost(endpoint, "/credential-request", helperPayload({ type: "credential-request", nonce, state: "password_step" }))).status, 200);
    assert.equal((await nativePost(endpoint, "/extension-event", helperPayload({ type: "automation_receipt", nonce, state: "password_step", receipt: "submit_dispatched" }))).status, 200);
    const result = bridge.waitForEvent(event => event.nonce === nonce && event.type === "result", 1000);
    await nativePost(endpoint, "/login-result", helperPayload({ type: "login-result", nonce, state: "logged_in", notes: "login_success" }));
    assert.equal((await result).status, "login_success");
  });
});

async function nativePost(
  endpoint: BridgeStartResult,
  path: string,
  payload: Record<string, unknown>
): Promise<Response> {
  const body = JSON.stringify(payload);
  return fetch(`http://${endpoint.host}:${endpoint.port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...createNativeBridgeAuthHeaders(nativeAuthSecret, "POST", path, body)
    },
    body
  });
}

async function nativeGet(endpoint: BridgeStartResult, path: string): Promise<Response> {
  const pathname = new URL(path, "http://bridge.test").pathname;
  return fetch(`http://${endpoint.host}:${endpoint.port}${path}`, {
    headers: createNativeBridgeAuthHeaders(nativeAuthSecret, "GET", pathname)
  });
}

async function browserPost(
  endpoint: BridgeStartResult,
  path: string,
  origin: string,
  payload: Record<string, unknown>
): Promise<Response> {
  return fetch(`http://${endpoint.host}:${endpoint.port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin
    },
    body: JSON.stringify(helperPayload(payload))
  });
}

function expectBrowserWebSocketRejected(endpoint: BridgeStartResult, origin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${endpoint.host}:${endpoint.port}`, {
      headers: { origin }
    });
    const timeout = setTimeout(() => {
      socket.terminate();
      reject(new Error("browser WebSocket rejection timed out"));
    }, 2000);
    socket.once("open", () => {
      clearTimeout(timeout);
      socket.terminate();
      reject(new Error("browser WebSocket unexpectedly opened"));
    });
    socket.once("unexpected-response", (_request, response) => {
      clearTimeout(timeout);
      response.resume();
      resolve();
    });
    socket.once("error", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

async function invokeNativeRelay(
  message: Record<string, unknown>,
  nativeAuthStatePath: string
): Promise<Record<string, unknown>> {
  const executable = resolve("extensions", "chatgpt-login-helper", "native-host", "gla_chatgpt_native_relay.exe");
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(payload.length, 0);
  const child = spawn(executable, [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, GLA_CHATGPT_BRIDGE_AUTH_PATH: nativeAuthStatePath }
  });
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  child.stdin.end(Buffer.concat([length, payload]));
  await new Promise<void>((resolveClose, rejectClose) => {
    child.once("error", rejectClose);
    child.once("close", (code) => {
      if (code === 0) resolveClose();
      else rejectClose(new Error(`native relay exited ${code}: ${Buffer.concat(errors).toString("utf8")}`));
    });
  });
  const framed = Buffer.concat(output);
  assert.ok(framed.length >= 4);
  const responseLength = framed.readUInt32LE(0);
  assert.equal(framed.length, responseLength + 4);
  return JSON.parse(framed.subarray(4).toString("utf8")) as Record<string, unknown>;
}

test("generates long unique ChatGPT login nonces", () => {
  const nonces = Array.from({ length: 100 }, () => generateChatGptLoginNonce());
  assert.equal(new Set(nonces).size, nonces.length);
  assert.ok(nonces.every((nonce) => nonce.length >= 32));
  assert.ok(nonces.every((nonce) => /^[a-f0-9]+$/.test(nonce)));
  assert.ok(nonces.every((nonce) => nonce === nonce.toLowerCase()));
  assert.match(
    chatGptStartupUrl(nonces[0]!),
    /^https:\/\/chatgpt\.com\/\?promo_campaign=plus-1-month-free&gla_job=.+&gla_port=38476#pricing&gla_job=.+&gla_port=38476$/
  );
  const legacyUrl = new URL(chatGptStartupUrl(nonces[0]!, 38476, "https://chatgpt.com/", "dom"));
  assert.equal(legacyUrl.searchParams.get("gla_transport"), "dom");
  assert.match(legacyUrl.hash, /(?:^|&)gla_transport=dom(?:&|$)/);
  assert.notEqual(maskNonce(nonces[0]!), nonces[0]);
});

test("browser origins cannot read credentials or TOTP even with a known nonce", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "security-test",
      account: {
        username: "dummy@example.invalid",
        password: "dummy-password",
        totpSecret: testSecret
      }
    });

    for (const origin of ["https://chatgpt.com", "https://attacker.example"]) {
      const credentialResponse = await browserPost(endpoint, "/credential-request", origin, {
        type: "credential-request",
        nonce,
        state: "email_step"
      });
      assert.equal(credentialResponse.status, 401);
      assert.equal(credentialResponse.headers.get("access-control-allow-origin"), null);
      assert.doesNotMatch(await credentialResponse.text(), /dummy@example\.invalid|dummy-password/);

      const totpResponse = await browserPost(endpoint, "/totp-request", origin, {
        type: "totp-request",
        nonce,
        state: "totp_step"
      });
      assert.equal(totpResponse.status, 401);
      assert.equal(totpResponse.headers.get("access-control-allow-origin"), null);
      assert.doesNotMatch(await totpResponse.text(), /\"code\"\s*:/);

      const enrollmentResponse = await browserPost(endpoint, "/mfa-enrollment", origin, {
        type: "mfa-enrollment",
        nonce,
        state: "registration_mfa_setup",
        secret: testSecret
      });
      assert.equal(enrollmentResponse.status, 401);
      assert.equal(enrollmentResponse.headers.get("access-control-allow-origin"), null);
      assert.doesNotMatch(await enrollmentResponse.text(), new RegExp(testSecret));
    }
  });
});

test("browser origins cannot forge login results or extension events", async () => {
  await withBridge(async (bridge, endpoint) => {
    const resultNonce = bridge.registerJob({ profileName: "result-security-test" });
    const resultResponse = await browserPost(endpoint, "/login-result", "https://chatgpt.com", {
      type: "login-result",
      nonce: resultNonce,
      state: "logged_in"
    });
    assert.equal(resultResponse.status, 401);
    assert.equal(bridge.hasNonce(resultNonce), true);

    const eventNonce = bridge.registerJob({ profileName: "event-security-test" });
    const eventResponse = await browserPost(endpoint, "/extension-event", "https://attacker.example", {
      type: "state",
      nonce: eventNonce,
      state: "logged_in"
    });
    assert.equal(eventResponse.status, 401);
    assert.equal(bridge.hasNonce(eventNonce), true);
  });
});

test("registration jobs reuse the native login bridge without exposing data before it is ready", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "registration-profile",
      mode: "registration",
      registration: {
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "1990-01-02",
        maxRetries: 2
      }
    });

    const presence = await nativePost(endpoint, "/extension-event", helperPayload({
      type: "presence",
      source: "gla_chatgpt_helper",
      nonce,
      state: "boot"
    }));
    assert.equal(presence.status, 200);
    const presenceBody = await presence.json() as Record<string, unknown>;
    assert.equal(presenceBody.mode, "registration");
    assert.equal(presenceBody.registrationMaxRetries, 2);
    assert.equal(presenceBody.registrationOtpRetryCount, 0);

    const pendingCredential = await nativePost(endpoint, "/credential-request", helperPayload({
      type: "credential-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_email_step"
    }));
    assert.equal(pendingCredential.status, 409);
    assert.equal((await pendingCredential.json() as Record<string, unknown>).reason, "registration_email_pending");

    assert.equal(bridge.setRegistrationEmail(nonce, "registration@example.test"), true);
    const credential = await nativePost(endpoint, "/credential-request", helperPayload({
      type: "credential-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_password_step"
    }));
    const credentialBody = await credential.json() as Record<string, unknown>;
    assert.equal(credential.status, 200);
    assert.equal(credentialBody.mode, "registration");
    assert.equal(credentialBody.email, undefined);
    assert.equal(credentialBody.password, "registration-password");
    assert.equal(credentialBody.fullName, undefined);
    assert.equal(credentialBody.birthdate, undefined);

    for (let retry = 0; retry < 8; retry += 1) {
      const repeatedCredential = await nativePost(endpoint, "/credential-request", helperPayload({
        type: "credential-request",
        source: "gla_chatgpt_helper",
        nonce,
        state: "registration_password_step"
      }));
      assert.equal(repeatedCredential.status, 200, "same-state recovery must not consume the credential cap");
    }

    const profileCredential = await nativePost(endpoint, "/credential-request", helperPayload({
      type: "credential-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_profile_step"
    }));
    const profileCredentialBody = await profileCredential.json() as Record<string, unknown>;
    assert.equal(profileCredentialBody.password, undefined);
    assert.equal(profileCredentialBody.fullName, "Example Person");
    assert.equal(profileCredentialBody.birthdate, "1990-01-02");

    const pendingOtp = await nativePost(endpoint, "/totp-request", helperPayload({
      type: "totp-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_otp_step"
    }));
    assert.equal(pendingOtp.status, 409);
    assert.equal((await pendingOtp.json() as Record<string, unknown>).reason, "registration_otp_pending");

    assert.equal(bridge.setRegistrationOtp(nonce, "123456", "order-1:0"), true);
    const otp = await nativePost(endpoint, "/totp-request", helperPayload({
      type: "totp-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_otp_step"
    }));
    const otpBody = await otp.json() as Record<string, unknown>;
    assert.equal(otp.status, 200);
    assert.equal(otpBody.code, "123456");
    assert.equal(otpBody.receiptId, "order-1:0");

    for (let replay = 0; replay < 8; replay += 1) {
      const repeatedOtp = await nativePost(endpoint, "/totp-request", helperPayload({
        type: "totp-request",
        source: "gla_chatgpt_helper",
        nonce,
        state: "registration_otp_step"
      }));
      assert.equal(repeatedOtp.status, 200, "re-reading one receipt must not consume the OTP cap");
      assert.equal((await repeatedOtp.json() as Record<string, unknown>).receiptId, "order-1:0");
    }

    const resend = await nativePost(endpoint, "/extension-event", helperPayload({
      type: "state",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_otp_step",
      notes: "otp_resend_requested"
    }));
    assert.equal(resend.status, 200);
    const resendBody = await resend.json() as Record<string, unknown>;
    assert.equal(resendBody.registrationMaxRetries, 2);
    assert.equal(resendBody.registrationOtpRetryCount, 1);

    const duplicateResend = await nativePost(endpoint, "/extension-event", helperPayload({
      type: "state",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_otp_step",
      notes: "otp_resend_requested"
    }));
    assert.equal(duplicateResend.status, 200);
    const duplicateResendBody = await duplicateResend.json() as Record<string, unknown>;
    assert.equal(duplicateResendBody.registrationOtpRetryCount, 1);
    assert.equal(duplicateResendBody.duplicateTransition, true);

    const clearedOtp = await nativePost(endpoint, "/totp-request", helperPayload({
      type: "totp-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_otp_step"
    }));
    assert.equal(clearedOtp.status, 409);
  });
});

test("registration provider terminal state remains typed for helper reconnects", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "TH-provider-terminal",
      mode: "registration",
      registration: {
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "2002-01-01",
        maxRetries: 2,
        email: "registration@example.test"
      }
    });

    assert.equal(bridge.setRegistrationTerminal(nonce, {
      state: "PROVIDER_ERROR",
      reason: "PROVIDER_ORDER_TERMINAL"
    }), true);

    const otp = await nativePost(endpoint, "/totp-request", helperPayload({
      type: "totp-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_otp_step"
    }));
    const otpBody = await otp.json() as Record<string, unknown>;
    assert.equal(otp.status, 410);
    assert.equal(otpBody.terminal, true);
    assert.equal(otpBody.retryable, false);
    assert.equal(otpBody.state, "PROVIDER_ERROR");
    assert.equal(otpBody.reason, "PROVIDER_ORDER_TERMINAL");

    const presence = await nativePost(endpoint, "/extension-event", helperPayload({
      type: "presence",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_otp_step"
    }));
    const presenceBody = await presence.json() as Record<string, unknown>;
    assert.equal(presence.status, 410);
    assert.equal(presenceBody.terminal, true);
    assert.equal(presenceBody.reason, "PROVIDER_ORDER_TERMINAL");
  });
});

test("registration birthdate input is bound to the exact profile and server-side default", async () => {
  const calls: Array<{ profileName: string; isoBirthdate: string; browserProvider?: BrowserProvider }> = [];
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "TH-birthdate-test",
      browserProvider: "gpm",
      mode: "registration",
      registration: {
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "2002-01-01",
        maxRetries: 2,
        email: "registration@example.test"
      }
    });
    const response = await nativePost(endpoint, "/registration-birthdate-input", helperPayload({
      type: "registration-birthdate-input",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_profile_step",
      birthdate: "1999-12-31"
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as Record<string, unknown>).ok, true);
    assert.deepEqual(calls, [{ profileName: "TH-birthdate-test", isoBirthdate: "2002-01-01", browserProvider: "gpm" }]);
  }, async (profileName, isoBirthdate, browserProvider) => {
    calls.push({ profileName, isoBirthdate, browserProvider });
    return { status: "filled", elapsedMs: 12 };
  });
});

test("registration window activation is bound to the exact profile and password state", async () => {
  const calls: Array<{ profileName: string; browserProvider?: BrowserProvider }> = [];
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "TH-window-focus-test",
      browserProvider: "gpm",
      mode: "registration",
      registration: {
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "2002-01-01",
        maxRetries: 2,
        email: "registration@example.test"
      }
    });
    const invalidState = await nativePost(endpoint, "/registration-window-activation", helperPayload({
      type: "registration-window-activation",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_email_step"
    }));
    assert.equal(invalidState.status, 400);
    assert.deepEqual(calls, []);

    const response = await nativePost(endpoint, "/registration-window-activation", helperPayload({
      type: "registration-window-activation",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_password_step",
      profileName: "attacker-selected-profile",
      focusedBefore: false,
      visibilityBefore: "hidden"
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json() as Record<string, unknown>).ok, true);
    assert.deepEqual(calls, [{ profileName: "TH-window-focus-test", browserProvider: "gpm" }]);
  }, undefined, async (profileName, browserProvider) => {
    calls.push({ profileName, browserProvider });
    return { status: "activated", elapsedMs: 15 };
  });
});

test("login focus pulse is allowed only once, only after password submit state, and uses the exact profile", async () => {
  const calls: string[] = [];
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "login-window-focus-test",
      mode: "login",
      account: {
        username: "login@example.test",
        password: "login-password",
        totpSecret: "JBSWY3DPEHPK3PXP"
      }
    });
    for (const state of ["chatgpt_logged_out_home", "email_step", "totp_step", "logged_in"]) {
      const invalidState = await nativePost(endpoint, "/registration-window-activation", helperPayload({
        type: "registration-window-activation",
        source: "gla_chatgpt_helper",
        nonce,
        state,
        action: "activate_once"
      }));
      assert.equal(invalidState.status, 400);
    }
    assert.deepEqual(calls, []);

    const first = await nativePost(endpoint, "/registration-window-activation", helperPayload({
      type: "registration-window-activation",
      source: "gla_chatgpt_helper",
      nonce,
      state: "password_step",
      action: "activate_once",
      profileName: "attacker-selected-profile",
      focusedBefore: false,
      visibilityBefore: "hidden"
    }));
    assert.equal(first.status, 200);
    assert.equal((await first.json() as Record<string, unknown>).status, "activated");

    const duplicate = await nativePost(endpoint, "/registration-window-activation", helperPayload({
      type: "registration-window-activation",
      source: "gla_chatgpt_helper",
      nonce,
      state: "password_step",
      action: "activate_once"
    }));
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json() as Record<string, unknown>).status, "already_activated_once");
    assert.deepEqual(calls, ["login-window-focus-test"]);
  }, undefined, async (profileName) => {
    calls.push(profileName);
    return { status: "activated", elapsedMs: 15 };
  });
});

test("different login profiles can request their one post-password focus pulse concurrently without a lease queue", async () => {
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;
  await withBridge(async (bridge, endpoint) => {
    const firstNonce = bridge.registerJob({
      profileName: "TH-focus-first",
      account: account("first@example.test", "first-password")
    });
    const secondNonce = bridge.registerJob({
      profileName: "TH-focus-second",
      account: account("second@example.test", "second-password")
    });
    const activateOnce = (nonce: string) => nativePost(
      endpoint,
      "/registration-window-activation",
      helperPayload({
        type: "registration-window-activation",
        source: "gla_chatgpt_helper",
        nonce,
        state: "password_step",
        action: "activate_once"
      })
    );

    const [first, second] = await Promise.all([
      activateOnce(firstNonce),
      activateOnce(secondNonce)
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(new Set(calls), new Set(["TH-focus-first", "TH-focus-second"]));
    assert.equal(maxActive, 2);
  }, undefined, async (profileName) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    calls.push(profileName);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    return { status: "activated", elapsedMs: 5 };
  });
});

test("concurrent bridge starts serialize only the shared native auth-state publication", async () => {
  let activeWrites = 0;
  let maxActiveWrites = 0;
  let completedWrites = 0;
  await withBridge(async (bridge, endpoint) => {
    const testBridge = bridge as unknown as {
      writeNativeAuthState(port: number): Promise<void>;
    };
    testBridge.writeNativeAuthState = async (port) => {
      assert.equal(port, endpoint.port);
      activeWrites += 1;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
      activeWrites -= 1;
      completedWrites += 1;
    };

    const starts = await Promise.all(Array.from({ length: 8 }, () => bridge.start()));

    assert.ok(starts.every((started) => started.port === endpoint.port));
    assert.equal(completedWrites, 8);
    assert.equal(maxActiveWrites, 1);
  });
});

test("registration success requires verified MFA and retains material until orchestration persists it", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "registration-success",
      mode: "registration",
      registration: {
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "1990-01-02",
        maxRetries: 1,
        email: "registration@example.test"
      }
    });
    const premature = await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result",
      source: "gla_chatgpt_helper",
      nonce,
      state: "logged_in",
      notes: "registration_success"
    }));
    assert.equal(premature.status, 409);
    assert.equal((await premature.json() as Record<string, unknown>).reason, "mfa_not_verified");

    const enrollment = await nativePost(endpoint, "/mfa-enrollment", helperPayload({
      type: "mfa-enrollment",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_mfa_setup",
      secret: testSecret
    }));
    const enrollmentBody = await enrollment.json() as Record<string, unknown>;
    assert.equal(enrollment.status, 200);
    assert.match(String(enrollmentBody.code), /^\d{6}$/);
    assert.ok(Number(enrollmentBody.validForMs) > 0);
    assert.doesNotMatch(JSON.stringify(enrollmentBody), new RegExp(testSecret));

    const completed = await nativePost(endpoint, "/mfa-enrollment-complete", helperPayload({
      type: "mfa-enrollment-complete",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_mfa_setup"
    }));
    assert.equal(completed.status, 200);

    const eventPromise = bridge.waitForEvent(
      (event) => event.type === "result" && event.nonce === nonce,
      1000
    );
    const response = await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result",
      source: "gla_chatgpt_helper",
      nonce,
      state: "logged_in",
      notes: "registration_success"
    }));
    assert.equal(response.status, 200);
    const event = await eventPromise;
    assert.equal(event.mode, "registration");
    assert.equal(event.state, "logged_in");
    assert.equal(event.status, "login_success");
    assert.equal(bridge.hasNonce(nonce), true);
    const material = bridge.registrationMfaMaterial(nonce);
    assert.deepEqual(material, {
      totpSecret: testSecret
    });
    if (material) {
      material.totpSecret = "";
    }
    bridge.clearNonce(nonce);
    assert.equal(bridge.hasNonce(nonce), false);
  });
});

test("registration MFA completion waits for account record persistence", async () => {
  await withBridge(async (bridge, endpoint) => {
    let persisted:
      | { runId?: string; email: string; password: string; totpSecret: string }
      | undefined;
    const nonce = bridge.registerJob({
      profileName: "registration-persist-before-success",
      mode: "registration",
      registration: {
        runId: "run-persist-success",
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "1990-01-02",
        maxRetries: 1,
        email: "registration@example.test"
      }
    });
    assert.equal(bridge.setRegistrationMfaCompletionHandler(nonce, async (record) => {
      persisted = {
        runId: record.runId,
        email: record.email,
        password: record.password,
        totpSecret: record.totpSecret
      };
      return { path: "artifacts/chatgpt-registration-accounts.txt", appended: true };
    }), true);

    const enrollment = await nativePost(endpoint, "/mfa-enrollment", helperPayload({
      type: "mfa-enrollment",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_mfa_setup",
      secret: testSecret
    }));
    assert.equal(enrollment.status, 200);

    const completed = await nativePost(endpoint, "/mfa-enrollment-complete", helperPayload({
      type: "mfa-enrollment-complete",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_mfa_setup"
    }));
    assert.equal(completed.status, 200);
    assert.equal((await completed.json() as Record<string, unknown>).accountRecordPersisted, true);
    assert.deepEqual(persisted, {
      runId: "run-persist-success",
      email: "registration@example.test",
      password: "registration-password",
      totpSecret: testSecret
    });

    const response = await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result",
      source: "gla_chatgpt_helper",
      nonce,
      state: "logged_in",
      notes: "registration_success"
    }));
    assert.equal(response.status, 200);
  });
});

test("registration MFA completion refuses success when account record persistence fails", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "registration-persist-failure",
      mode: "registration",
      registration: {
        runId: "run-persist-failure",
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "1990-01-02",
        maxRetries: 1,
        email: "registration@example.test"
      }
    });
    assert.equal(bridge.setRegistrationMfaCompletionHandler(nonce, async () => {
      throw new Error("planned persistence failure");
    }), true);

    const enrollment = await nativePost(endpoint, "/mfa-enrollment", helperPayload({
      type: "mfa-enrollment",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_mfa_setup",
      secret: testSecret
    }));
    assert.equal(enrollment.status, 200);

    const completed = await nativePost(endpoint, "/mfa-enrollment-complete", helperPayload({
      type: "mfa-enrollment-complete",
      source: "gla_chatgpt_helper",
      nonce,
      state: "registration_mfa_setup"
    }));
    assert.equal(completed.status, 500);
    assert.equal((await completed.json() as Record<string, unknown>).reason, "mfa_account_record_persist_failed");

    const response = await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result",
      source: "gla_chatgpt_helper",
      nonce,
      state: "logged_in",
      notes: "registration_success"
    }));
    assert.equal(response.status, 409);
    assert.equal((await response.json() as Record<string, unknown>).reason, "mfa_not_verified");
  });
});

test("browser origins cannot open the sensitive WebSocket transport", async () => {
  await withBridge(async (_bridge, endpoint) => {
    await expectBrowserWebSocketRejected(endpoint, "https://chatgpt.com");
    await expectBrowserWebSocketRejected(endpoint, "https://attacker.example");
  });
});

test("native relay authenticates to the bridge without trusting the page port", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "gla-native-auth-test-"));
  const nativeAuthStatePath = join(temporaryDirectory, "bridge-auth.json");
  const bridge = new ChatGptExtensionBridge({
    portRange: [0],
    credentialTtlMs: 30_000,
    nativeAuthStatePath
  });
  const endpoint = await bridge.start();
  try {
    const nonce = bridge.registerJob({
      profileName: "native-security-test",
      account: {
        username: "dummy@example.invalid",
        password: "dummy-password",
        totpSecret: testSecret
      }
    });
    const response = await invokeNativeRelay({
      path: "/credential-request",
      payload: helperPayload({
        type: "credential-request",
        nonce,
        state: "email_step",
        bridgePort: endpoint.port === 65535 ? 65534 : endpoint.port + 1
      })
    }, nativeAuthStatePath);
    assert.equal(response.ok, true);
    assert.equal(response.transport, "native");
    assert.equal(response.username, "dummy@example.invalid");
    assert.equal(response.password, "dummy-password");
  } finally {
    await bridge.stop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("native relay forwards the serialized registration birthdate request", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "gla-native-birthdate-test-"));
  const nativeAuthStatePath = join(temporaryDirectory, "bridge-auth.json");
  const calls: Array<{ profileName: string; isoBirthdate: string }> = [];
  const bridge = new ChatGptExtensionBridge({
    portRange: [0],
    credentialTtlMs: 30_000,
    nativeAuthStatePath,
    registrationBirthdateInput: async (profileName, isoBirthdate) => {
      calls.push({ profileName, isoBirthdate });
      return { status: "filled", elapsedMs: 9 };
    }
  });
  await bridge.start();
  try {
    const nonce = bridge.registerJob({
      profileName: "TH-native-birthdate",
      mode: "registration",
      registration: {
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "2002-01-01",
        maxRetries: 1,
        email: "registration@example.test"
      }
    });
    const response = await invokeNativeRelay({
      path: "/registration-birthdate-input",
      payload: helperPayload({
        type: "registration-birthdate-input",
        nonce,
        state: "registration_profile_step"
      })
    }, nativeAuthStatePath);
    assert.equal(response.ok, true);
    assert.equal(response.status, "filled");
    assert.equal(response.httpStatus, 200);
    assert.deepEqual(calls, [{ profileName: "TH-native-birthdate", isoBirthdate: "2002-01-01" }]);
  } finally {
    await bridge.stop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("native relay forwards exact-profile registration window activation", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "gla-native-window-focus-test-"));
  const nativeAuthStatePath = join(temporaryDirectory, "bridge-auth.json");
  const calls: string[] = [];
  const bridge = new ChatGptExtensionBridge({
    portRange: [0],
    credentialTtlMs: 30_000,
    nativeAuthStatePath,
    registrationWindowActivation: async (profileName) => {
      calls.push(profileName);
      return { status: "activated", elapsedMs: 8 };
    }
  });
  await bridge.start();
  try {
    const nonce = bridge.registerJob({
      profileName: "TH-native-window-focus",
      mode: "registration",
      registration: {
        password: "registration-password",
        fullName: "Example Person",
        birthdate: "2002-01-01",
        maxRetries: 1,
        email: "registration@example.test"
      }
    });
    const response = await invokeNativeRelay({
      path: "/registration-window-activation",
      payload: helperPayload({
        type: "registration-window-activation",
        nonce,
        state: "registration_password_step",
        focusedBefore: false,
        visibilityBefore: "hidden"
      })
    }, nativeAuthStatePath);
    assert.equal(response.ok, true);
    assert.equal(response.status, "activated");
    assert.equal(response.httpStatus, 200);
    assert.deepEqual(calls, ["TH-native-window-focus"]);
  } finally {
    await bridge.stop();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("native request authentication rejects replay", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "replay-test" });
    const body = JSON.stringify(helperPayload({ type: "state", nonce, state: "boot" }));
    const headers = {
      "content-type": "application/json",
      ...createNativeBridgeAuthHeaders(nativeAuthSecret, "POST", "/extension-event", body)
    };
    const first = await fetch(`http://${endpoint.host}:${endpoint.port}/extension-event`, {
      method: "POST",
      headers,
      body
    });
    assert.equal(first.status, 200);
    const replay = await fetch(`http://${endpoint.host}:${endpoint.port}/extension-event`, {
      method: "POST",
      headers,
      body
    });
    assert.equal(replay.status, 401);
  });
});

test("rejects extension messages with a wrong nonce", async () => {
  await withBridge(async (_bridge, endpoint) => {
    const socket = await connect(endpoint);
    try {
      const response = await request(socket, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "hello",
        source: "chatgpt-login-helper",
        nonce: "wrong-nonce",
        state: "logged_out_home"
      });
      assert.equal(response.type, "denied");
      assert.equal(response.reason, "unknown_or_expired_nonce");
    } finally {
      socket.close();
    }
  });
});

test("does not return an account for an unknown nonce", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a")
    });
    assert.ok(bridge.hasNonce(nonce));
    const socket = await connect(endpoint);
    try {
      const response = await request(socket, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "account_request",
        source: "chatgpt-login-helper",
        nonce: "unknown-nonce"
      });
      assert.equal(response.type, "denied");
    } finally {
      socket.close();
    }
  });
});

test("allows diagnostic probe nonce without releasing credentials", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "probe-profile" });
    const socket = await connect(endpoint);
    try {
      const hello = await request(socket, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "hello",
        source: "chatgpt-login-helper",
        nonce,
        state: "logged_out_home"
      });
      assert.equal(hello.type, "ack");
      const accountResponse = await request(socket, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "account_request",
        source: "chatgpt-login-helper",
        nonce
      });
      assert.equal(accountResponse.type, "denied");
      assert.equal(accountResponse.reason, "account_unavailable");
    } finally {
      socket.close();
    }
  });
});

test("accepts sanitized HTTP diagnostic beacon for a known nonce", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "probe-profile" });
    const eventPromise = bridge.waitForEvent((event) => event.type === "beacon" && event.nonce === nonce, 1000);
    const response = await nativePost(endpoint, "/beacon", helperPayload({
        type: "diagnostic_beacon",
        source: "chatgpt-login-helper",
        nonce,
        state: "logged_out_home",
        domain: "chatgpt.com"
      }));
    assert.equal(response.ok, true);
    const event = await eventPromise;
    assert.equal(event.profileName, "probe-profile");
    assert.equal(event.state, "chatgpt_logged_out_home");
    assert.equal(event.domain, "chatgpt.com");
  });
});

test("rejects HTTP diagnostic beacon for an unknown nonce", async () => {
  await withBridge(async (_bridge, endpoint) => {
    const response = await nativePost(endpoint, "/beacon", helperPayload({
        type: "diagnostic_beacon",
        source: "chatgpt-login-helper",
        nonce: "unknown",
        state: "logged_out_home",
        domain: "chatgpt.com"
      }));
    assert.equal(response.status, 403);
  });
});

test("accepts safe no-nonce extension presence without releasing credentials", async () => {
  await withBridge(async (bridge, endpoint) => {
    const eventPromise = bridge.waitForEvent((event) => event.type === "presence_no_nonce", 1000);
    const response = await nativeGet(endpoint, "/extension-event?type=presence_no_nonce&source=gla_chatgpt_helper&domain=chatgpt.com&state=boot");
    assert.equal(response.ok, true);
    const event = await eventPromise;
    assert.equal(event.nonce, "");
    assert.equal(event.state, "boot");
    assert.equal(event.domain, "chatgpt.com");
  });
});

test("maps each nonce to its exact account even when connections arrive out of order", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonceA = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a")
    });
    const nonceB = bridge.registerJob({
      profileName: "US-002",
      account: account("user-b@example.test", "dummy-b")
    });

    const socketB = await connect(endpoint);
    const socketA = await connect(endpoint);
    try {
      const responseB = await request(socketB, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "account_request",
        source: "chatgpt-login-helper",
        nonce: nonceB
      });
      const responseA = await request(socketA, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "account_request",
        source: "chatgpt-login-helper",
        nonce: nonceA
      });

      assert.equal(responseB.type, "account");
      assert.equal(responseB.username, "user-b@example.test");
      assert.equal(responseB.password, "dummy-b");
      assert.equal(responseA.type, "account");
      assert.equal(responseA.username, "user-a@example.test");
      assert.equal(responseA.password, "dummy-a");
    } finally {
      socketA.close();
      socketB.close();
    }
  });
});

test("allows the same nonce to request credentials again after auth-page redirect", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a")
    });
    const socket = await connect(endpoint);
    try {
      const emailResponse = await request(socket, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "account_request",
        source: "chatgpt-login-helper",
        nonce,
        state: "email_step"
      });
      const passwordResponse = await request(socket, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "account_request",
        source: "chatgpt-login-helper",
        nonce,
        state: "password_step"
      });

      assert.equal(emailResponse.type, "account");
      assert.equal(passwordResponse.type, "account");
      assert.equal(passwordResponse.username, "user-a@example.test");
      assert.equal(passwordResponse.password, "dummy-a");
    } finally {
      socket.close();
    }
  });
});

test("does not classify a manual login as automatic success when credentials were released without a submit receipt", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a")
    });

    const credentialResponse = await nativePost(endpoint, "/credential-request", helperPayload({
        type: "credential-request",
        source: "gla_chatgpt_helper",
        nonce,
        state: "email_step"
      }));
    assert.equal(credentialResponse.ok, true);

    const eventPromise = bridge.waitForEvent((event) => event.type === "result" && event.nonce === nonce, 1000);
    const resultResponse = await nativePost(endpoint, "/login-result", helperPayload({
        type: "login-result",
        source: "gla_chatgpt_helper",
        nonce,
        state: "logged_in",
        notes: "already_logged_in_preexisting"
      }));
    assert.equal(resultResponse.ok, true);
    const event = await eventPromise;
    assert.equal(event.status, "manual_login_observed");
    assert.match(String(event.notes), /missing_automation_receipt/);
  });
});

test("input telemetry drops secrets and cannot announce state or satisfy a submit receipt", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "telemetry-test", account: account("fixture@example.test", "dummy") });
    const eventPromise = bridge.waitForEvent((event) => event.type === "input_telemetry", 1000);
    const response = await nativePost(endpoint, "/extension-event", helperPayload({
      type: "input_telemetry", nonce, domain: "chatgpt.com", state: "password_step", receipt: "submit_dispatched",
      inputTelemetry: {
        action: "fill", mode: "keyboard", transport: "browser", ok: true, trusted: 42, untrusted: 0,
        commandMs: 20, waitMs: 120, queueMs: -1, detachMs: "dummy-secret", browserBuild: "Chrome/150.0.0.0",
        reason: "dummy-secret", value: "dummy-secret", password: "dummy-secret", nonce: "dummy-secret"
      }
    }));
    assert.equal(response.status, 200);
    const event = await eventPromise;
    assert.equal(event.state, undefined);
    assert.equal(event.status, undefined);
    assert.equal(event.username, undefined);
    assert.deepEqual(event.inputTelemetry, {
      action: "fill", mode: "keyboard", transport: "browser", ok: true, reason: "unclassified",
      trusted: 42, untrusted: 0, commandMs: 20, waitMs: 120, browserBuild: "Chrome/150.0.0.0"
    });
    assert.equal(JSON.stringify(event).includes("dummy-secret"), false);
    const resultPromise = bridge.waitForEvent((item) => item.type === "result", 1000);
    await nativePost(endpoint, "/login-result", helperPayload({ type: "login-result", nonce, state: "logged_in", notes: "login_success" }));
    const result = await resultPromise;
    assert.equal(result.status, "manual_login_observed");
    assert.match(String(result.notes), /actionable_login_state/);
    assert.doesNotMatch(String(result.notes), /password_step/);
  });
});

test("input telemetry requires the current helper, a live nonce and a valid metric shape", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "telemetry-validation", account: account("fixture@example.test", "dummy") });
    const payload = helperPayload({ type: "input_telemetry", nonce, inputTelemetry: { action: "fill", mode: "keyboard", transport: "browser" } });
    assert.equal((await nativePost(endpoint, "/extension-event", { ...payload, nonce: "missing" })).status, 403);
    assert.equal((await nativePost(endpoint, "/extension-event", { ...payload, helperVersion: "old" })).status, 409);
    assert.equal((await nativePost(endpoint, "/extension-event", { ...payload, inputTelemetry: { action: "arbitrary" } })).status, 400);
  });
});

test("pointer telemetry accepts only bounded metrics and cannot prove login", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "pointer-telemetry", account: account("fixture@example.test", "dummy") });
    const eventPromise = bridge.waitForEvent(event => event.type === "input_telemetry", 1000);
    assert.equal((await nativePost(endpoint, "/extension-event", helperPayload({ type: "input_telemetry", nonce,
      inputTelemetry: { action: "click", mode: "key", transport: "browser", ok: false, reason: "target_occluded", clicks: 0, value: "private" }
    }))).status, 200);
    const event = await eventPromise;
    assert.equal(event.inputTelemetry?.reason, "target_occluded"); assert.equal(event.state, undefined);
    assert.ok(!JSON.stringify(event).includes("private"));
  });
});

test("classifies logged_in as automatic success only after credential release and submit receipt", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-receipt-success",
      account: account("receipt@example.test", "receipt-password")
    });
    await nativePost(endpoint, "/extension-event", helperPayload({
      type: "state",
      source: "gla_chatgpt_helper",
      nonce,
      state: "password_step"
    }));
    await nativePost(endpoint, "/credential-request", helperPayload({
      type: "credential-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "password_step"
    }));
    const receipt = await nativePost(endpoint, "/extension-event", helperPayload({
      type: "automation_receipt",
      source: "gla_chatgpt_helper",
      nonce,
      state: "password_step",
      receipt: "submit_dispatched"
    }));
    assert.equal(receipt.status, 200);

    const eventPromise = bridge.waitForEvent((event) => event.type === "result" && event.nonce === nonce, 1000);
    const result = await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result",
      source: "gla_chatgpt_helper",
      nonce,
      state: "logged_in",
      notes: "login_success"
    }));
    assert.equal(result.status, 200);
    assert.equal((await eventPromise).status, "login_success");
  });
});

test("HTTP transient unknown result keeps the nonce alive for the next login document", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "transition-test",
      account: account("user-transition@example.test", "dummy-transition")
    });
    const statePromise = bridge.waitForEvent(
      (event) => event.type === "state" && event.nonce === nonce && event.notes === "email_input_missing",
      1000
    );
    const response = await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result",
      source: "gla_chatgpt_helper",
      nonce,
      state: "unknown",
      notes: "email_input_missing"
    }));
    const body = await response.json() as Record<string, unknown>;

    assert.equal(response.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.terminal, false);
    assert.equal(body.retryable, true);
    assert.equal(bridge.hasNonce(nonce), true);
    assert.equal((await statePromise).profileName, "transition-test");

    const credentialResponse = await nativePost(endpoint, "/credential-request", helperPayload({
      type: "credential-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "password_step"
    }));
    assert.equal(credentialResponse.status, 200);
    assert.equal((await credentialResponse.json() as Record<string, unknown>).password, "dummy-transition");
  });
});

test("WebSocket transient result is non-terminal and cannot wake a terminal result waiter", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "ws-transition-test",
      account: account("user-ws-transition@example.test", "dummy-transition")
    });
    let terminalResults = 0;
    const onEvent = (event: { type?: string; nonce?: string }) => {
      if (event.type === "result" && event.nonce === nonce) terminalResults += 1;
    };
    bridge.on("event", onEvent);
    const socket = await connect(endpoint);
    try {
      const response = await request(socket, {
        helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
        type: "result",
        source: "chatgpt-login-helper",
        nonce,
        state: "unknown",
        notes: "password_input_missing"
      });
      assert.equal(response.type, "ack");
      assert.equal(response.terminal, false);
      assert.equal(response.retryable, true);
      assert.equal(bridge.hasNonce(nonce), true);
      assert.equal(terminalResults, 0);
    } finally {
      bridge.off("event", onEvent);
      socket.close();
    }
  });
});

test("terminal login result explicitly closes the nonce lifecycle", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "terminal-test",
      account: account("user-terminal@example.test", "dummy-terminal")
    });
    await nativePost(endpoint, "/credential-request", helperPayload({
      type: "credential-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "password_step"
    }));
    await nativePost(endpoint, "/extension-event", helperPayload({
      type: "automation_receipt",
      source: "gla_chatgpt_helper",
      nonce,
      state: "password_step",
      receipt: "submit_dispatched"
    }));
    const resultPromise = bridge.waitForEvent(
      (event) => event.type === "result" && event.nonce === nonce,
      1000
    );
    const response = await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result",
      source: "gla_chatgpt_helper",
      nonce,
      state: "logged_in",
      notes: "login_success"
    }));
    const body = await response.json() as Record<string, unknown>;

    assert.equal(body.terminal, true);
    assert.equal(body.retryable, false);
    assert.equal((await resultPromise).status, "login_success");
    assert.equal(bridge.hasNonce(nonce), false);
  });
});

test("six manual-action jobs retain isolated memory-only credentials for one user-initiated reopen", async () => {
  await withBridge(async (bridge, endpoint) => {
    const accounts = Array.from({ length: 6 }, (_, index) =>
      account(`user-${index + 1}@example.test`, `dummy-${index + 1}`)
    );
    const nonces = accounts.map((item, index) => bridge.registerJob({
      profileName: `TH-${600 + index}`,
      account: item
    }));

    await Promise.all(nonces.map((nonce) => nativePost(endpoint, "/credential-request", helperPayload({
      type: "credential-request",
      source: "gla_chatgpt_helper",
      nonce,
      state: "email_step"
    }))));

    const manualResponses = await Promise.all(nonces.map(async (nonce) => {
      const response = await nativePost(endpoint, "/login-result", helperPayload({
        type: "login-result",
        source: "gla_chatgpt_helper",
        nonce,
        state: "manual_action_required",
        notes: "manual_action:email_verification"
      }));
      return response.json() as Promise<Record<string, unknown>>;
    }));
    assert.ok(manualResponses.every((response) => response.terminal === true));
    assert.ok(manualResponses.every((response) => response.preserveConfig === true));
    assert.ok(nonces.every((nonce) => bridge.hasNonce(nonce)));

    for (const item of accounts) {
      item.password = "";
      item.totpSecret = "";
    }

    const reopenedCredentials = await Promise.all(nonces.map(async (nonce) => {
      const response = await nativePost(endpoint, "/credential-request", helperPayload({
        type: "credential-request",
        source: "gla_chatgpt_helper",
        nonce,
        state: "password_step"
      }));
      return response.json() as Promise<Record<string, unknown>>;
    }));
    assert.deepEqual(
      reopenedCredentials.map((response) => response.username),
      Array.from({ length: 6 }, (_, index) => `user-${index + 1}@example.test`)
    );
    assert.deepEqual(
      reopenedCredentials.map((response) => response.password),
      Array.from({ length: 6 }, (_, index) => `dummy-${index + 1}`)
    );

    const successResponses = await Promise.all(nonces.map(async (nonce) => {
      const response = await nativePost(endpoint, "/login-result", helperPayload({
        type: "login-result",
        source: "gla_chatgpt_helper",
        nonce,
        state: "logged_in",
        notes: "login_success"
      }));
      return response.json() as Promise<Record<string, unknown>>;
    }));
    assert.ok(successResponses.every((response) => response.preserveConfig === false));
    assert.ok(nonces.every((nonce) => !bridge.hasNonce(nonce)));
  });
});

test("rejects credential release when helper build id is missing or stale", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a")
    });
    const eventPromise = bridge.waitForEvent(
      (event) => event.nonce === nonce && event.status === "extension_not_reloaded",
      1000
    );
    const response = await nativePost(endpoint, "/credential-request", {
        type: "credential-request",
        source: "gla_chatgpt_helper",
        nonce,
        state: "email_step",
        helperVersion: "old-build"
      });
    assert.equal(response.status, 409);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.reason, "extension_not_reloaded");
    const event = await eventPromise;
    assert.equal(event.helperVersion, "old-build");
  });
});

for (const automated of [false, true]) {
  test(`authenticated offer is ${automated ? "automatic success with receipts" : "a preexisting session without receipts"}`, async () => {
    await withBridge(async (bridge, endpoint) => {
      const nonce = bridge.registerJob({ profileName: "offer-login-fixture", account: account("offer@example.test", "dummy") });
      if (automated) {
        await nativePost(endpoint, "/credential-request", helperPayload({ type: "credential-request", nonce, state: "password_step" }));
        await nativePost(endpoint, "/extension-event", helperPayload({ type: "automation_receipt", nonce, state: "password_step", receipt: "submit_dispatched" }));
      }
      await nativePost(endpoint, "/extension-event", helperPayload({ type: "state", nonce, state: "offer_prompt" }));
      const result = bridge.waitForEvent(event => event.type === "result" && event.nonce === nonce, 1000);
      await nativePost(endpoint, "/login-result", helperPayload({ type: "login-result", nonce, state: "logged_in", notes: automated ? "login_success" : "already_logged_in_preexisting" }));
      assert.equal((await result).status, automated ? "login_success" : "already_logged_in");
    });
  });
}

test("Auto Create offer gate is delivered to the helper and missing offer is terminal", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "auto-create-offer-gate",
      account: account("offer-gate@example.test", "dummy"),
      autoCreateOfferGate: true
    });
    const presenceResponse = await nativePost(endpoint, "/extension-event", helperPayload({
      type: "presence",
      nonce,
      state: "logged_in"
    }));
    const presence = await presenceResponse.json() as Record<string, unknown>;
    assert.equal(presence.autoCreateOfferGate, true);

    const result = bridge.waitForEvent(event => event.type === "result" && event.nonce === nonce, 1000);
    await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result",
      nonce,
      state: "offer_missing",
      notes: "auto_create_thai_offer_missing"
    }));
    assert.equal((await result).status, "offer_missing");
  });
});

test("Auto Create bridge accepts payment success after the login terminal result", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "payment-success-profile",
      account: account("payment-success@example.test", "dummy"),
      loginUntilStopped: true,
      autoCreateOfferGate: true
    });
    const loginAttemptId = "payment_attempt_1234";
    await nativePost(endpoint, "/extension-event", helperPayload({
      type: "presence", nonce, state: "logged_in", loginAttemptId
    }));
    const loginResult = bridge.waitForEvent(event => event.nonce === nonce && event.type === "result", 1000);
    await nativePost(endpoint, "/login-result", helperPayload({
      type: "login-result", nonce, state: "logged_in", notes: "already_logged_in_preexisting", loginAttemptId
    }));
    assert.equal((await loginResult).status, "already_logged_in");

    const paymentEvent = bridge.waitForEvent(event => event.nonce === nonce
      && event.notes === "auto_create_payment_success", 1000);
    const response = await nativePost(endpoint, "/extension-event", helperPayload({
      type: "state", nonce, state: "logged_in", notes: "auto_create_payment_success", loginAttemptId
    }));
    assert.equal(response.status, 200);
    assert.equal((await paymentEvent).profileName, "payment-success-profile");
  });
});

test("maps manual Claim offer completion to claim_offer_completed", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a")
    });
    await nativePost(endpoint, "/extension-event", helperPayload({
      type: "state",
      source: "gla_chatgpt_helper",
      nonce,
      state: "offer_prompt"
    }));
    const eventPromise = bridge.waitForEvent((event) => event.type === "result" && event.nonce === nonce, 1000);
    const response = await nativePost(endpoint, "/login-result", helperPayload({
        type: "login-result",
        source: "gla_chatgpt_helper",
        nonce,
        state: "logged_in",
        notes: "claim_offer_completed"
      }));
    assert.equal(response.ok, true);
    const event = await eventPromise;
    assert.equal(event.status, "claim_offer_completed");
  });
});

test("keeps a post-Claim manual page manual over HTTP", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a")
    });
    const eventPromise = bridge.waitForEvent((event) => event.type === "result" && event.nonce === nonce, 1000);
    const response = await nativePost(endpoint, "/login-result", helperPayload({
        type: "login-result",
        source: "gla_chatgpt_helper",
        nonce,
        state: "manual_action_required",
        notes: "manual_action_after_claim_offer_click"
      }));
    assert.equal(response.ok, true);
    const body = await response.json() as Record<string, unknown>;
    const event = await eventPromise;
    assert.equal(event.status, "manual_action_required");
    assert.equal(body.preserveConfig, true);
    assert.equal(bridge.hasNonce(nonce), true);
  });
});

test("keeps a post-Claim manual page manual over WebSocket", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a")
    });
    const eventPromise = bridge.waitForEvent((event) => event.type === "result" && event.nonce === nonce, 1000);
    const socket = await connect(endpoint);
    try {
      const response = await request(socket, helperPayload({
        type: "result",
        source: "gla_chatgpt_helper",
        nonce,
        state: "manual_action_required",
        notes: "manual_action_after_claim_offer_click"
      }));
      assert.equal(response.type, "ack");
      assert.equal(response.preserveConfig, true);
      const event = await eventPromise;
      assert.equal(event.status, "manual_action_required");
      assert.equal(bridge.hasNonce(nonce), true);
    } finally {
      socket.close();
    }
  });
});

test("nine login jobs isolate one missing window and retain eight usable native bridge jobs", async () => {
  await withBridge(async (bridge, endpoint) => {
    const names = Array.from({length:9},(_,i)=>`profile-${7048+i}`);
    const nonces = names.map(profileName => bridge.registerJob({profileName, launchHeld:true,
      account: account("fixture@example.test","fixture-password")}));
    const placed = new Set(names.filter(name=>name!=="profile-7055"));
    for(let i=0;i<names.length;i++) {
      const error = releasePlacedLoginProfile(names[i]!,nonces[i]!,placed,nonce=>bridge.releaseLaunchHold(nonce));
      if(error) bridge.clearNonce(nonces[i]!);
    }
    for(let i=0;i<names.length;i++) {
      const reply = await nativePost(endpoint,"/credential-request",helperPayload({
        nonce:nonces[i],type:"credential-request",state:"email_step",source:"gla_chatgpt_helper"}));
      assert.equal(reply.status,names[i]==="profile-7055"?403:200,names[i]);
    }
  });
});

test("HTTP launch gate denies secrets until arrangement release and preserves scenario holds", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "arrange-first-http",
      account: account("fixture@example.test", "fixture-password"), launchHeld: true, holdState: "password_step" });
    const post = async (path: string, state: string, type = "state") => nativePost(endpoint, path,
      helperPayload({ type, source: "gla_chatgpt_helper", nonce, state }));
    const presence = await post("/extension-event", "logged_in", "presence");
    assert.equal((await presence.json() as Record<string, unknown>).launchHeld, true);
    const held = await post("/extension-event", "launch_ready");
    assert.equal((await held.json() as Record<string, unknown>).holdState, "launch_ready");
    // Releasing the independent validation scenario must not open the launch gate.
    assert.equal(bridge.releaseHold(nonce), true);
    const activation = await nativePost(endpoint, "/registration-window-activation", helperPayload({
      nonce, state: "chatgpt_logged_out_home", action: "activate_startup_once" }));
    assert.equal(activation.status, 409);
    assert.equal((await activation.json() as Record<string, unknown>).reason, "validation_hold");
    for (const path of ["/credential-request", "/totp-request"]) {
      const denied = await post(path, path === "/totp-request" ? "totp_step" : "email_step");
      assert.equal(denied.status, 409);
      const body = await denied.json() as Record<string, unknown>;
      assert.equal(body.reason, "validation_hold");
      assert.equal(body.password, undefined);
      assert.equal(body.code, undefined);
    }
    assert.equal(bridge.releaseLaunchHold(nonce), true);
    const released = await post("/extension-event", "launch_ready");
    assert.equal((await released.json() as Record<string, unknown>).launchHeld, false);
    assert.equal((await post("/credential-request", "email_step")).status, 200);
    assert.equal((await post("/totp-request", "totp_step")).status, 200);
    bridge.clearNonce(nonce);
    assert.equal(bridge.releaseLaunchHold(nonce), false);
    assert.equal((await post("/credential-request", "email_step")).status, 403);

    const separate = bridge.registerJob({ profileName: "independent-holds",
      launchHeld: true, holdState: "password_step", account: account("fixture@example.test", "fixture") });
    assert.equal(bridge.releaseLaunchHold(separate), true);
    const scenario = await nativePost(endpoint, "/extension-event", helperPayload({
      nonce: separate, type: "state", state: "password_step" }));
    assert.equal((await scenario.json() as Record<string, unknown>).holdState, "password_step");
  });
});

test("HTTP until-Stop login releases credentials after launch admission without disabling scenario holds", async () => {
  await withBridge(async (bridge, endpoint) => {
    const loginAttemptId = "attempt_until_stop_http";
    const post = (nonce: string, path: string, state: string) => nativePost(endpoint, path,
      helperPayload({ type: path === "/totp-request" ? "totp-request" : "credential-request",
        source: "gla_chatgpt_helper", nonce, state, loginAttemptId }));
    const presence = (nonce: string) => nativePost(endpoint, "/extension-event", helperPayload({
      type: "presence", source: "gla_chatgpt_helper", nonce, state: "email_step", loginAttemptId
    }));
    const admitted = bridge.registerJob({ profileName: "until-stop-http", loginUntilStopped: true,
      launchHeld: true, account: account("fixture@example.test", "fixture-password") });
    assert.equal((await presence(admitted)).status, 200);
    assert.equal((await post(admitted, "/credential-request", "email_step")).status, 409);
    assert.equal(bridge.releaseLaunchHold(admitted), true);
    assert.equal((await post(admitted, "/credential-request", "email_step")).status, 200);
    assert.equal((await post(admitted, "/totp-request", "totp_step")).status, 200);
    assert.equal(bridge.hasNonce(admitted), true, "until-Stop keeps the admitted job alive");

    const scenario = bridge.registerJob({ profileName: "until-stop-scenario-http", loginUntilStopped: true,
      launchHeld: true, holdState: "password_step",
      account: account("scenario@example.test", "fixture-password") });
    assert.equal((await presence(scenario)).status, 200);
    assert.equal(bridge.releaseLaunchHold(scenario), true);
    const held = await post(scenario, "/credential-request", "password_step");
    assert.equal(held.status, 409);
    assert.equal((await held.json() as Record<string, unknown>).holdState, "password_step");
    assert.equal(bridge.releaseHold(scenario), true);
    assert.equal((await post(scenario, "/credential-request", "password_step")).status, 200);
    bridge.clearNonce(scenario);
    assert.equal((await post(scenario, "/credential-request", "password_step")).status, 403);
  });
});

test("WebSocket launch gate advertises hold, releases secrets only afterward, and respects cancellation", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "arrange-first-ws", launchHeld: true,
      loginUntilStopped: true, account: account("fixture@example.test", "fixture-password") });
    const socket = await connect(endpoint);
    try {
      const send = (type: string, state = "unknown") => request(socket, helperPayload({
        nonce, type, state, loginAttemptId: "attempt_until_stop_ws"
      }));
      assert.equal((await send("hello")).launchHeld, true);
      const held = await send("state", "launch_ready");
      assert.equal(held.holdState, "launch_ready");
      assert.equal(held.reason, "validation_hold");
      for (const type of ["account_request", "totp_request"]) {
        const denied = await send(type);
        assert.equal(denied.reason, "validation_hold");
        assert.equal(denied.password, undefined);
        assert.equal(denied.code, undefined);
      }
      assert.equal(bridge.releaseLaunchHold(nonce), true);
      assert.equal((await send("state", "launch_ready")).launchHeld, false);
      assert.equal((await send("account_request", "email_step")).type, "account");
      assert.equal((await send("totp_request", "totp_step")).type, "totp_code");
      assert.equal(bridge.hasNonce(nonce), true, "until-Stop keeps the admitted WebSocket job alive");
      bridge.clearNonce(nonce);
      assert.equal(bridge.releaseLaunchHold(nonce), false);
      assert.equal((await send("account_request")).reason, "unknown_or_expired_nonce");
    } finally { socket.close(); }
  });
});

test("bounded login deadline starts anew once launch hold releases without extending on repeat release", async () => {
  const startedAt = Date.now();
  let now = startedAt;
  const bridge = new ChatGptExtensionBridge({ portRange: [0], credentialTtlMs: 30_000,
    nativeAuthSecret, persistNativeAuthState: false, now: () => now });
  const endpoint = await bridge.start();
  try {
    const nonce = bridge.registerJob({ profileName: "launch-deadline", launchHeld: true });
    const presence = async () => (await (await nativePost(endpoint, "/extension-event", helperPayload({
      nonce, type: "presence", state: "unknown" }))).json()) as Record<string, unknown>;
    assert.equal((await presence()).loginExpiresAt, startedAt + 30_000);
    now = startedAt + 10_000;
    assert.equal(bridge.releaseLaunchHold(nonce), true);
    assert.equal((await presence()).loginExpiresAt, startedAt + 40_000);
    now = startedAt + 15_000;
    assert.equal(bridge.releaseLaunchHold(nonce), true);
    assert.equal((await presence()).loginExpiresAt, startedAt + 40_000);
    now = startedAt + 40_001;
    assert.equal(bridge.releaseLaunchHold(nonce), false);
  } finally { await bridge.stop(); }
});

test("can hold and release an extension state for validation scenarios", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({
      profileName: "US-001",
      account: account("user-a@example.test", "dummy-a"),
      holdState: "password_step"
    });
    const holdEventPromise = bridge.waitForEvent(
      (event) => event.nonce === nonce && event.notes === "validation_hold_password_step",
      1000
    );
    const held = await nativePost(endpoint, "/extension-event", helperPayload({
        type: "state",
        source: "gla_chatgpt_helper",
        nonce,
        state: "password_step"
      }));
    assert.equal(held.ok, true);
    assert.equal((await held.json() as Record<string, unknown>).holdState, "password_step");
    assert.equal((await holdEventPromise).state, "password_step");

    assert.equal(bridge.releaseHold(nonce), true);
    const released = await nativePost(endpoint, "/extension-event", helperPayload({
        type: "state",
        source: "gla_chatgpt_helper",
        nonce,
        state: "password_step"
      }));
    assert.equal(released.ok, true);
    assert.equal((await released.json() as Record<string, unknown>).holdState, undefined);
  });
});

test("startup focus cap is separate from post-password focus and uses the nonce profile", async () => {
  const calls: string[] = [];
  await withBridge(async (bridge, endpoint) => {
    const nonce = bridge.registerJob({ profileName: "startup-focus-exact", mode: "login", account: {
      username: "fixture@example.test", password: "fixture", totpSecret: "JBSWY3DPEHPK3PXP"
    } });
    const request = async (state: string, action: string) => nativePost(endpoint, "/registration-window-activation", helperPayload({
      type: "registration-window-activation", source: "gla_chatgpt_helper", nonce, state, action,
      profileName: "untrusted-other-profile"
    }));
    assert.equal((await request("email_step", "activate_startup_once")).status, 400);
    assert.equal((await request("chatgpt_logged_out_home", "activate_startup_once")).status, 200);
    assert.equal((await (await request("chatgpt_logged_out_home", "activate_startup_once")).json() as Record<string, unknown>).status, "already_activated_once");
    assert.equal((await request("password_step", "activate_once")).status, 200);
    assert.equal((await (await request("password_step", "activate_once")).json() as Record<string, unknown>).status, "already_activated_once");
    assert.deepEqual(calls, ["startup-focus-exact", "startup-focus-exact"]);
  }, undefined, async (profileName) => { calls.push(profileName); return { status: "activated", elapsedMs: 1 }; });
});

test("Nối presence needs committed authority and a verified document, release rechecks revocation", async () => {
  await withBridge(async (bridge, endpoint) => {
    const nonce = "c".repeat(48), bootstrapAttemptId = "d".repeat(48), profileId = "e".repeat(24);
    const requestId = "22222222-2222-4222-8222-222222222222";
    let phase = "pending";
    const receiver = { changes: 0, deliveries: 0 };
    bridge.registerJob({ profileName: "offline", nonce, profileId, bootstrapAttemptId, noiProxyRequestId: requestId,
      loginUntilStopped: true, trialNoiNetworkHeld: true, account: account("offline@example.invalid", "synthetic"),
      noiAuthority: (kind: string) => phase === kind });
    bridge.setTrialNoiBootstrapVerifier(nonce, async () => true);
    const post = (body: Record<string, unknown>) => nativePost(endpoint, "/extension-event", helperPayload(body));
    async function probe() {
      const reply = await (await post({ type: "noi_bootstrap_presence", nonce, bootstrapAttemptId,
        tabId: 1, documentId: "browser-doc", gla_port: endpoint.port })).json();
      if (reply.proxyCommand) receiver.changes++;
    }
    await probe();
    assert.equal(receiver.changes, 0);
    const report = { type: "noi_bootstrap_proxy_result", nonce, bootstrapAttemptId, profileId, requestId,
      tabId: 1, documentId: "browser-doc", code: "APPLIED", acceptance: "ACCEPTED", ok: true };
    assert.equal((await post(report)).status, 409);
    phase = "proxy";
    assert.equal(bridge.prepareTrialNoiProxyRequest(nonce, requestId), true);
    await probe(); await probe();
    assert.equal(receiver.changes, 1);
    assert.equal((await post({ ...report, documentId: "previous" })).status, 409);
    assert.equal((await post(report)).status, 200);
    const loginAttemptId = "01234567-89ab-4cde-8fab-0123456789ab";
    await post({ type: "presence", nonce, loginAttemptId });
    let revoke = false;
    bridge.setTrialNoiNetworkVerifier(nonce, async () => { if (revoke) phase = "stopped"; return true; });
    const request = async () => {
      const response = await nativePost(endpoint, "/credential-request", helperPayload({ type: "credential-request",
        nonce, loginAttemptId, state: "email_step" }));
      if (response.status === 200 && (await response.json()).username) receiver.deliveries++;
    };
    assert.equal(await bridge.releaseTrialNoiNetworkHold(nonce, loginAttemptId), false);
    await request();
    phase = "login"; revoke = true;
    assert.equal(await bridge.releaseTrialNoiNetworkHold(nonce, loginAttemptId), false);
    await request();
    assert.equal(receiver.deliveries, 0);
    phase = "login"; revoke = false;
    assert.equal(await bridge.releaseTrialNoiNetworkHold(nonce, loginAttemptId), true);
    await request();
    assert.equal(receiver.deliveries, 1);
    phase = "stopped";
    await request();
    assert.equal(receiver.deliveries, 1);
  });
});
