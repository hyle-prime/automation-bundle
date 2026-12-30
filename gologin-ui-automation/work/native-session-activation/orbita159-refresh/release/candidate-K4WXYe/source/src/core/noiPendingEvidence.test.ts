import assert from "node:assert/strict";
import test from "node:test";
import { ChatGptExtensionBridge, createNativeBridgeAuthHeaders, EXPECTED_CHATGPT_HELPER_VERSION,
  type TrialNoiProxyResult } from "./chatgptExtensionBridge.js";
import { createNoiExtensionProxyBridge } from "./noiExtensionProxyBridge.js";

const owner = { operationId: "fixture", slot: 2, generation: 1 };
const profile = { name: "fixture", profileId: "a".repeat(24), extensionNonce: "b".repeat(48),
  bootstrapAttemptId: "c".repeat(48), startupUrl: "https://example.invalid/" };
const requestId = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const pending = { requestId, code: "PENDING", acceptance: "ACCEPTED", ok: false };
const applied = { ...pending, code: "APPLIED", ok: true };
const signal = new AbortController().signal;

async function fixture(read: () => Promise<TrialNoiProxyResult>) {
  let prepares = 0, reads = 0;
  const bridge = {
    prepareTrialNoiProxyRequest() { prepares++; return true; },
    waitForTrialNoiProxyResult() { reads++; return read(); }
  } as unknown as ChatGptExtensionBridge;
  const session = createNoiExtensionProxyBridge(() => bridge).forOwner(owner);
  await session.registerProfile(profile, signal);
  const ops = session.operations;
  return {
    start: () => ops.requestProxy(owner, profile, requestId, signal, {} as never),
    poll: (id = requestId, active = signal) => ops.readProxyStatus!(owner, profile, id, active, {} as never),
    connected: () => ops.verifyConnectivity(owner, profile, requestId, signal),
    counters: () => [prepares, reads]
  };
}

test("pending status refreshes existing request without preparing another change", async () => {
  let current = pending;
  const f = await fixture(async () => current);
  assert.equal(await f.start(), "PENDING");
  assert.equal(await f.poll(), "PENDING");
  current = applied;
  assert.equal(await f.poll(), "APPLIED");
  assert.equal(await f.connected(), true);
  assert.deepEqual(f.counters(), [1, 3]);
});

test("status alone cannot initiate a request after restart or switch request IDs", async () => {
  const f = await fixture(async () => pending);
  assert.equal(await f.poll(), "UNKNOWN");
  assert.deepEqual(f.counters(), [0, 0]);
  assert.equal(await f.start(), "PENDING");
  assert.equal(await f.poll(other), "UNKNOWN");
  assert.deepEqual(f.counters(), [1, 1]);
});

test("wrong request, historical receipt and abort while awaiting a result never unlock connectivity", async () => {
  for (const value of [{ ...applied, requestId: other }, { ...applied, historical: true }, applied]) {
    const controller = new AbortController();
    let first = true;
    const f = await fixture(async () => {
      if (first) { first = false; return pending; }
      if (value === applied) controller.abort();
      return value;
    });
    assert.equal(await f.start(), "PENDING");
    assert.equal(await f.poll(requestId, controller.signal), "UNKNOWN");
    assert.equal(await f.connected(), false);
  }
});

test("late PENDING cannot downgrade terminal success", async () => {
  let resolve!: (value: TrialNoiProxyResult) => void;
  const delayed = new Promise<TrialNoiProxyResult>(done => { resolve = done; });
  let count = 0;
  const f = await fixture(async () => ++count === 1 ? pending : count === 2 ? delayed : applied);
  await f.start();
  const late = f.poll();
  assert.equal(await f.poll(), "APPLIED");
  resolve(pending);
  assert.equal(await late, "APPLIED");
  assert.equal(await f.connected(), true);
});

async function liveBridge() {
  const secret = "d".repeat(64);
  let now = Date.now(), authorized = true;
  const bridge = new ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false,
    nativeAuthSecret: secret, now: () => now });
  const endpoint = await bridge.start();
  const { extensionNonce: nonce, bootstrapAttemptId, profileId } = profile;
  bridge.registerJob({ profileName: profile.name, nonce, profileId, bootstrapAttemptId, loginUntilStopped: true,
    trialNoiNetworkHeld: true, noiAuthority: kind => authorized && kind === "proxy" });
  bridge.setTrialNoiBootstrapVerifier(nonce, async () => true);
  assert.equal(bridge.prepareTrialNoiProxyRequest(nonce, requestId), true);
  const send = async (payload: object) => {
    const body = JSON.stringify({ nonce, bootstrapAttemptId, tabId: 1, documentId: "doc", ...payload });
    const path = "/extension-event";
    return fetch(`http://${endpoint.host}:${endpoint.port}${path}`, { method: "POST", body,
      headers: { "content-type": "application/json", ...createNativeBridgeAuthHeaders(secret, "POST", path, body, now) } });
  };
  const presence = async (extra = {}) => (await send({ type: "noi_bootstrap_presence", gla_port: endpoint.port,
    helperVersion: EXPECTED_CHATGPT_HELPER_VERSION, ...extra })).json() as Promise<Record<string, unknown>>;
  const report = async (data: object) => (await send({ type: "noi_bootstrap_proxy_result", profileId, ...data })).status;
  await presence();
  return { presence, report, tick: () => { now += 2500; }, revoke: () => { authorized = false; },
    close: () => bridge.stop() };
}

test("bridge grants only bounded read-only status after lost ACK and PENDING, then freezes APPLIED", async () => {
  const f = await liveBridge();
  try {
    assert.ok((await f.presence()).proxyCommand);
    assert.equal((await f.presence()).proxyStatusRequest, undefined);
    f.tick();
    await f.presence();
    const read = await f.presence();
    assert.equal(read.proxyCommand, undefined);
    assert.deepEqual(read.proxyStatusRequest, { requestId, profileId: profile.profileId });
    assert.equal(await f.report(pending), 200);
    const wait = await f.presence();
    assert.equal(wait.proxyReady, false);
    assert.equal(wait.proxyStatusRequest, undefined);
    f.tick();
    await f.presence();
    assert.ok((await f.presence()).proxyStatusRequest);
    assert.equal(await f.report({ ...applied, historical: true }), 409);
    assert.equal(await f.report({ ...applied, requestId: other }), 409);
    assert.equal(await f.report({ ...applied, documentId: "stale" }), 409);
    assert.equal(await f.report(applied), 200);
    assert.equal(await f.report(pending), 409);
    f.tick();
    await f.presence();
    const done = await f.presence();
    assert.equal(done.proxyStatusRequest, undefined);
    assert.equal(done.proxyCommand, undefined);
    assert.equal(done.proxyApplied, true);
  } finally { await f.close(); }
});

test("revocation after PENDING prevents late result, status or change", async () => {
  const f = await liveBridge();
  try {
    assert.ok((await f.presence()).proxyCommand);
    assert.equal(await f.report(pending), 200);
    f.revoke();
    f.tick();
    await f.presence();
    assert.equal(await f.report(applied), 409);
    const reply = await f.presence();
    assert.equal(reply.proxyStatusRequest, undefined);
    assert.equal(reply.proxyCommand, undefined);
    assert.notEqual(reply.proxyApplied, true);
  } finally { await f.close(); }
});

test("a superseded bootstrap document cannot report or regain APPLIED", async () => {
  const f = await liveBridge();
  try {
    assert.ok((await f.presence()).proxyCommand);
    assert.equal(await f.report(pending), 200);
    const replacement = await f.presence({ documentId: "replacement" });
    assert.equal(replacement.proxyCommand, undefined);
    assert.equal(await f.report({ ...pending, code: "APP_NOT_READY", acceptance: "NOT_SENT" }), 409);
    assert.equal(await f.report(applied), 409);
    assert.equal(await f.report({ ...applied, documentId: "replacement" }), 409);
    f.tick();
    await f.presence();
    const stale = await f.presence();
    assert.equal(stale.proxyStatusRequest, undefined);
    assert.equal(stale.proxyApplied, false);
    assert.equal(await f.report(applied), 409);
  } finally { await f.close(); }
});

test("malformed status tuples cannot poison a valid pending request", async () => {
  const f = await liveBridge();
  try {
    assert.ok((await f.presence()).proxyCommand);
    assert.equal(await f.report(pending), 200);
    assert.equal(await f.report({ ...applied, historical: "true" }), 409);
    assert.equal(await f.report({ ...applied, requestId: [requestId] }), 409);
    assert.equal(await f.report({ ...applied, acceptance: "UNKNOWN" }), 409);
    assert.equal(await f.report({ ...applied, ok: false }), 409);
    assert.equal(await f.report(applied), 200);
  } finally { await f.close(); }
});

test("retry a confirmed pre-dispatch failure using the same request identity", async () => {
  const f = await liveBridge();
  try {
    assert.ok((await f.presence()).proxyCommand);
    assert.equal(await f.report({ requestId, code: "APP_NOT_READY", acceptance: "NOT_SENT", ok: false }), 200);
    assert.equal((await f.presence()).proxyCommand, undefined);
    f.tick();
    await f.presence(); // Refresh the short-lived document verification.
    const retried = (await f.presence()).proxyCommand as { requestId: string };
    assert.equal(retried.requestId, requestId);
    assert.equal(await f.report({ requestId, code: "APP_NOT_READY", acceptance: "NOT_SENT", ok: false }), 409);
    f.tick();
    await f.presence();
    assert.equal((await f.presence()).proxyCommand, undefined);
    assert.equal(await f.report(applied), 200);
    assert.equal((await f.presence()).proxyApplied, true);
  } finally { await f.close(); }
});

test("ambiguous status cannot rearm change and late verified evidence can settle unknown", async () => {
  const f = await liveBridge();
  try {
    assert.ok((await f.presence()).proxyCommand);
    f.tick();
    await f.presence();
    assert.ok((await f.presence()).proxyStatusRequest);
    assert.equal(await f.report({ ...pending, code:"BUSY", acceptance:"NOT_SENT" }), 409);
    assert.equal(await f.report({ ...pending, code:"UNKNOWN", acceptance:"UNKNOWN" }), 200);
    f.tick();
    assert.equal((await f.presence()).proxyCommand, undefined);
    assert.equal((await f.presence()).proxyCommand, undefined);
    assert.equal(await f.report(applied), 200);
    assert.equal(await f.report(pending), 409);
  } finally { await f.close(); }
});

for (const replaced of [false, true]) {
  test("UNKNOWN bootstrap accepts late APPLIED only while its document owns the claim, replaced=" + replaced, async () => {
    const { Readable } = await import("node:stream");
    const secret = "d".repeat(64), port = 31319, path = "/extension-event";
    const bridge = new ChatGptExtensionBridge({ nativeAuthSecret: secret, persistNativeAuthState: false });
    const { extensionNonce: nonce, bootstrapAttemptId, profileId } = profile;
    bridge["port"] = port;
    bridge.registerJob({ profileName: profile.name, nonce, profileId, bootstrapAttemptId, loginUntilStopped: true,
      trialNoiNetworkHeld: true, noiAuthority: kind => kind === "proxy" });
    bridge.setTrialNoiBootstrapVerifier(nonce, async () => true);
    assert.equal(bridge.prepareTrialNoiProxyRequest(nonce, requestId), true);
    const send = async (payload: object) => {
      const body = JSON.stringify({ nonce, bootstrapAttemptId, tabId: 1, documentId: "doc", ...payload });
      const request = Object.assign(Readable.from([Buffer.from(body)]), { method: "POST",
        headers: createNativeBridgeAuthHeaders(secret, "POST", path, body, Date.now()) });
      let status = 0, reply: Record<string, unknown> = {};
      const response = { writeHead(code: number) { status = code; }, end(json: string) { reply = JSON.parse(json); } };
      await bridge["handleHttpEndpoint"](path, request as unknown as import("node:http").IncomingMessage,
        response as unknown as import("node:http").ServerResponse);
      return { status, reply };
    };
    const presence = { type: "noi_bootstrap_presence", gla_port: port, helperVersion: EXPECTED_CHATGPT_HELPER_VERSION };
    const report = { type: "noi_bootstrap_proxy_result", profileId, ...applied };
    await send(presence);
    assert.ok((await send(presence)).reply.proxyCommand);
    assert.equal((await send({ ...report, ok: false, code: "UNKNOWN", acceptance: "UNKNOWN" })).status, 200);
    if (replaced) assert.equal((await send({ ...presence, documentId: "replacement" })).status, 200);
    assert.equal((await send(report)).status, replaced ? 409 : 200);
    const { reply } = await send(presence);
    assert.equal(reply.proxyApplied, !replaced);
    assert.equal(reply.proxyCommand, undefined);
  });
}

test("loss of a live bridge job stops status reads without retrying a change", async t => {
  const bridge = new ChatGptExtensionBridge({ persistNativeAuthState: false });
  const nonce = profile.extensionNonce;
  const session = createNoiExtensionProxyBridge(() => bridge).forOwner(owner);
  const ops = session.operations;
  await session.registerProfile(profile, signal);
  bridge.registerJob({ nonce, profileName: profile.name, profileId: profile.profileId,
    bootstrapAttemptId: profile.bootstrapAttemptId, noiProxyRequestId: requestId,
    loginUntilStopped: true, trialNoiNetworkHeld: true, noiAuthority: () => true,
    account: { username: "offline@example.invalid", password: "synthetic", totpSecret: "" } });
  t.after(() => bridge.stop());
  const started = ops.requestProxy(owner, profile, requestId, signal, {} as never);
  bridge.clearNonce(nonce);
  const keepAlive = setTimeout(() => {}, 3000);
  t.after(() => clearTimeout(keepAlive));
  await assert.rejects(started, { reason: "job_missing" });
  assert.equal(session.getProxyDiagnostic?.()?.wait, "job_missing");
  assert.equal(await ops.verifyConnectivity(owner, profile, requestId, signal), false);
  const late = createNoiExtensionProxyBridge(() => bridge).forOwner(owner);
  await late.registerProfile(profile, signal);
  await assert.rejects(late.operations.requestProxy(owner, profile, requestId, signal, {} as never),
    { reason: "job_missing" });
});
