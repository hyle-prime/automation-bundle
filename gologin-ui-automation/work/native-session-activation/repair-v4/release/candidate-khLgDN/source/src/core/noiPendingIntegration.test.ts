import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { ChatGptExtensionBridge, createNativeBridgeAuthHeaders } from "./chatgptExtensionBridge.js";
import { createNoiExtensionProxyBridge } from "./noiExtensionProxyBridge.js";

type Message = Record<string, unknown>;
type Listener = (message: Message, sender: Message, reply: (value: Message) => void) => void;
const worker = readFileSync("extensions/chatgpt-login-helper/noi-bootstrap-worker.js", "utf8");
const page = readFileSync("extensions/chatgpt-login-helper/noi-bootstrap.js", "utf8");

async function bootstrap() {
  const nativeAuthSecret = Buffer.alloc(32, 11).toString("base64");
  let now = Date.now();
  const bridge = new ChatGptExtensionBridge({
    portRange: [0], nativeAuthSecret, persistNativeAuthState: false, now: () => now
  });
  const endpoint = await bridge.start();
  const owner = { operationId: "offline", slot: 1, generation: 4 };
  const profile = { name: "offline", profileId: "c".repeat(24), extensionNonce: "a".repeat(48),
    bootstrapAttemptId: "b".repeat(48) };
  const requestId = "11111111-1111-4111-8111-111111111111";
  const sender = { id: "helper", tab: { id: 3 }, frameId: 0, documentId: "bootstrap-document" };
  const nonce = profile.extensionNonce;
  const session = createNoiExtensionProxyBridge(() => bridge).forOwner(owner);
  const operations = session.operations;
  const controller = new AbortController();
  const signal = controller.signal;
  const receiver = {
    changes: [] as string[], reads: [] as string[], reports: [] as unknown[],
    readiness: "READY",
    applied: false, historical: false, authorized: true, dropReport: false, notReadyOnce: false, notReadyCount: 0,
    lastPresence: {} as Message, reportMessages: [] as Message[], beforeNotReady: undefined as undefined | (() => Promise<void>)
  };
  bridge.registerJob({
    profileName: profile.name, nonce, profileId: profile.profileId, bootstrapAttemptId: profile.bootstrapAttemptId,
    noiProxyRequestId: requestId, trialNoiNetworkHeld: true, loginUntilStopped: true,
    account: { username: "offline@example.invalid", password: "synthetic", totpSecret: "" },
    noiAuthority: kind => receiver.authorized && kind === "proxy"
  });
  await session.registerProfile(profile, signal);
  bridge.setTrialNoiBootstrapVerifier(nonce, async (id, claim) =>
    id === profile.profileId && claim.documentId === sender.documentId && session.verifyBootstrap(profile, claim));

  async function request(path: string, message: Message) {
    if (message.type === "noi_bootstrap_presence") receiver.lastPresence = message;
    if (message.type === "noi_bootstrap_proxy_result") {
      receiver.reportMessages.push(message);
      if (receiver.dropReport) return { ok: false };
      receiver.reports.push(message.code);
    }
    const body = JSON.stringify(message);
    const response = await fetch("http://" + endpoint.host + ":" + endpoint.port + path, {
      method: "POST", headers: { "content-type": "application/json",
        ...createNativeBridgeAuthHeaders(nativeAuthSecret, "POST", path, body, now) }, body
    });
    return response.json();
  }
  let listener!: Listener;
  function restartWorker() {
    runInNewContext(worker, {
      chrome: {
        runtime: { id: sender.id, onMessage: { addListener(fn: Listener) { listener = fn; } } },
        webNavigation: { getFrame: async () => ({ documentId: sender.documentId }) }
      },
      GlaNativeBridgeClient: { createNativeBridgeTransport: () => ({ request }) },
      NoiBootstrapReadiness: async () => ({ readinessState: receiver.readiness, secret: "private-fixture",
        probeNative: receiver.readiness === "READY" ? "RECENT" : "UNCONFIRMED", nextProbeInMs: 45000 }),
      NoiProxy: {
        async requestProxy(change: { requestId: string }) {
          receiver.changes.push(change.requestId);
          if (receiver.notReadyOnce || receiver.notReadyCount > 0) {
            receiver.notReadyCount = Math.max(0, receiver.notReadyCount - 1);
            receiver.notReadyOnce = false;
            await receiver.beforeNotReady?.();
            return { requestId: change.requestId, code: "APP_NOT_READY", ok: false, acceptance: "NOT_SENT" };
          }
          return { requestId: change.requestId, code: "PENDING", ok: false, acceptance: "ACCEPTED" };
        },
        async getReadinessDiagnostic() { return { readinessState: "WAIT_WINDOWS", probeNative: "UNCONFIRMED" }; },
        async getRequestStatus(id: string) {
          receiver.reads.push(id);
          return { requestId: id, code: receiver.applied ? "APPLIED" : "PENDING",
            ok: receiver.applied, acceptance: "ACCEPTED", historical: receiver.historical };
        }
      },
      setTimeout: (fn: () => void) => fn()
    });
  }
  restartWorker();
  // Drive the real page interval one pulse at a time. A premature clearInterval
  // leaves no way for the worker to learn about the eventual status.
  let pulse: (() => void) | undefined;
  let reply!: Promise<Message>;
  const params = new URLSearchParams({ gla_job: nonce, gla_boot: profile.bootstrapAttemptId,
    gla_port: String(endpoint.port) });
  function openPage() {
    runInNewContext(page, {
      URLSearchParams, location: { hash: "#" + params }, document: { getElementById: () => ({}) },
      chrome: { runtime: { sendMessage(message: Message) {
        reply = new Promise(resolve => listener(message, sender, resolve));
        return reply;
      } } },
      setTimeout() { return 1; },
      clearTimeout() {},
      setInterval(fn: () => void) { pulse = fn; return 1; },
      clearInterval() { pulse = undefined; }
    });
    return reply;
  }
  return {
    receiver, requestId, restartWorker, openPage, advance: (ms: number) => { now += ms; },
    verified: () => bridge.hasVerifiedNoiBootstrap(nonce),
    live: (): Record<string, unknown> => bridge.trialNoiProxyDiagnostic(nonce, requestId), diagnostic: () => session.getProxyDiagnostic?.(),
    replay: (message: Message) => request("/extension-event", message),
    async forceStatusObservation() {
      now += 3000;
      await request("/extension-event", receiver.lastPresence);
      await new Promise<void>(resolve => setImmediate(resolve));
      return request("/extension-event", receiver.lastPresence);
    },
    async tick() {
      // The page clears its in-flight guard in promise finalization.
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(pulse, "bootstrap stopped before a confirmed receipt");
      now += 500;
      pulse();
      return reply;
    },
    async refresh() { now += 2_500; await this.tick(); return this.tick(); },
    polling: () => !!pulse,
    held: () => bridge.trialNoiProxyDiagnostic(nonce, requestId).networkHeld,
    start: () => operations.withBoundOwner(owner, profile, signal,
      (scope, channel) => operations.requestProxy(owner, profile, requestId, scope, channel)),
    poll: () => operations.withBoundOwner(owner, profile, signal,
      (scope, channel) => operations.readProxyStatus!(owner, profile, requestId, scope, channel)),
    async close() { controller.abort(); await bridge.stop(); }
  };
}

test("bootstrap page + worker + bridge refresh PENDING after worker restart without replay", { timeout: 15_000 }, async t => {
  const f = await bootstrap();
  t.after(f.close);
  const start = f.start();
  t.after(async () => { await start; });
  const firstReply = await f.openPage();
  assert.equal(firstReply.ok, true, JSON.stringify(firstReply));
  await f.tick();
  assert.deepEqual(f.receiver.reports, ["PENDING"]);
  assert.equal(await start, "PENDING");
  assert.equal(f.polling(), true);
  assert.deepEqual(f.receiver.changes, [f.requestId]);
  f.restartWorker();
  f.receiver.applied = true;
  f.receiver.historical = true;
  await f.refresh();
  assert.equal(await f.poll(), "PENDING");
  assert.equal(f.held(), true);
  await f.tick();
  assert.equal(await f.poll(), "PENDING");
  assert.equal(f.diagnostic()?.statusIssue, "historical_reply");
  assert.equal(f.diagnostic()?.statusGrants, 1);
  assert.ok(Number(f.diagnostic()?.receiptAgeMs) > 0);
  f.receiver.historical = false;
  assert.equal((await f.refresh()).proxyApplied, true);
  assert.equal(await f.poll(), "APPLIED");
  assert.equal(f.diagnostic()?.statusIssue, undefined);
  assert.equal(f.polling(), false);
  assert.equal(f.held(), true, "a proxy receipt alone must not release credentials");
  assert.deepEqual(f.receiver.reports, ["PENDING", "APPLIED"]);
  assert.deepEqual(f.receiver.reads, [f.requestId, f.requestId]);
  assert.deepEqual(f.receiver.changes, [f.requestId]);
});

test("lost PENDING report and revoked authority never replay a bootstrap effect", { timeout: 15_000 }, async t => {
  const f = await bootstrap();
  t.after(f.close);
  f.receiver.dropReport = true;
  const start = f.start();
  t.after(async () => { await start; });
  await f.openPage();
  await f.tick();
  assert.deepEqual(f.receiver.changes, [f.requestId]);
  f.restartWorker();
  f.receiver.dropReport = false;
  f.receiver.applied = true;
  f.receiver.authorized = false;
  await f.refresh();
  assert.deepEqual(f.receiver.reads, []);
  assert.deepEqual(f.receiver.reports, []);
  assert.equal(f.held(), true);
  f.receiver.authorized = true;
  await f.refresh();
  assert.deepEqual(f.receiver.reports, ["APPLIED"]);
  assert.equal(await start, "APPLIED");
  assert.deepEqual(f.receiver.reads, [f.requestId]);
  assert.deepEqual(f.receiver.changes, [f.requestId]);
});

test("pre-dispatch not-ready is retried through the real page and worker with the same request", { timeout: 15_000 }, async t => {
  const f = await bootstrap();
  t.after(f.close);
  f.receiver.notReadyOnce = true;
  const start = f.start();
  t.after(async () => { await start; });
  await f.openPage();
  await f.tick();
  assert.deepEqual(f.receiver.reports, ["APP_NOT_READY"]);
  await f.refresh();
  assert.equal(await start, "PENDING");
  assert.deepEqual(f.receiver.changes, [f.requestId, f.requestId]);
  f.receiver.applied = true;
  assert.equal((await f.refresh()).proxyApplied, true);
  assert.equal(await f.poll(), "APPLIED");
});


test("multiple confirmed pre-dispatch failures can recover using the same logical request", { timeout: 10_000 }, async t => {
  const f = await bootstrap();
  f.receiver.notReadyCount = 2;
  const start = f.start();
  t.after(async () => { await f.close(); await start; });
  await f.openPage();
  await f.tick();
  await f.refresh();
  assert.deepEqual(f.receiver.reports, ["APP_NOT_READY", "APP_NOT_READY"]);
  await f.refresh();
  assert.equal(f.receiver.changes.length, 3, "a second NOT_SENT receipt must permit another authorized attempt");
  assert.equal(await start, "PENDING");
  assert.deepEqual(f.receiver.changes, [f.requestId, f.requestId, f.requestId]);
  assert.equal(f.held(), true);
  f.receiver.applied = true;
  assert.equal((await f.refresh()).proxyApplied, true);
  assert.equal(await f.poll(), "APPLIED");
});


test("an overlapping status observation cannot discard an original NOT_SENT receipt", { timeout: 10_000 }, async t => {
  const f = await bootstrap();
  f.receiver.notReadyOnce = true;
  f.receiver.beforeNotReady = async () => {
    const observation = await f.forceStatusObservation();
    assert.equal(observation.proxyStatusRequest.requestId, f.requestId);
  };
  const start = f.start();
  t.after(async () => { await f.close(); await start; });
  await f.openPage();
  await f.tick();
  await f.refresh();
  assert.equal(await start, "PENDING");
  assert.equal(f.receiver.changes.length, 2);
  const stale = await f.replay(f.receiver.reportMessages[0]);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "noi_bootstrap_proxy_dispatch_stale");
  assert.equal(f.held(), true);
  f.receiver.applied = true;
  assert.equal((await f.refresh()).proxyApplied, true);
});

test("verified bootstrap waits through Windows health interval, retains one request and never starts on a status poll", { timeout: 10000 }, async t => {
  const f = await bootstrap();
  f.receiver.readiness = "WAIT_WINDOWS";
  const start = f.start();
  t.after(async () => { await f.close(); await start; });
  await f.openPage();
  await f.tick();
  assert.equal(f.live().commandIssued, false);
  assert.equal(f.live().readinessState, "WAIT_WINDOWS");
  assert.equal(f.receiver.lastPresence.secret, undefined);
  f.advance(241000);
  await f.tick();
  assert.equal(f.verified(), true);
  assert.equal(f.held(), true);
  f.advance(59000);
  f.restartWorker();
  f.receiver.readiness = "WAIT_PAIRING";
  await f.refresh();
  assert.equal(f.live().readinessState, "WAIT_PAIRING");
  assert.deepEqual(f.receiver.changes, []);
  f.receiver.readiness = "READY";
  await f.refresh();
  assert.deepEqual(f.receiver.changes, [f.requestId]);
  assert.equal(await start, "PENDING");
  f.receiver.readiness = "WAIT_WINDOWS";
  f.receiver.applied = true;
  await f.refresh();
  assert.equal(await f.poll(), "APPLIED");
  assert.deepEqual(f.receiver.changes, [f.requestId]);
  assert.deepEqual(f.receiver.reads, [f.requestId]);
});
