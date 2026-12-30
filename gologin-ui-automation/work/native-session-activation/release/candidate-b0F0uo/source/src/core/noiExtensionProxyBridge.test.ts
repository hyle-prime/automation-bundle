import assert from "node:assert/strict";
import test from "node:test";
import type { ChatGptExtensionBridge } from "./chatgptExtensionBridge.js";
import { createNoiExtensionProxyBridge } from "./noiExtensionProxyBridge.js";

const owner = { operationId: "op-1", generation: 3, slot: 2 };
const profile = {
  name: "profile-1",
  profileId: "a".repeat(24),
  extensionNonce: "b".repeat(48),
  bootstrapAttemptId: "c".repeat(48),
  startupUrl: "https://chatgpt.com/auth/login"
};
const requestId = "11111111-1111-4111-8111-111111111111";

function fakeBridge(result: { requestId: string; code: string; acceptance: string; ok: boolean }) {
  return {
    prepareTrialNoiProxyRequest: () => true,
    waitForTrialNoiProxyResult: async () => result,
    waitForTrialNoiProxyResultForAttempt: async () => result
  } as never;
}

test("extension transport binds the exact profile and accepts one APPLIED receipt", async () => {
  const bridge = createNoiExtensionProxyBridge(() => fakeBridge({
    requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true
  }));
  const session = bridge.forOwner(owner);
  assert.equal(await session.registerProfile(profile, new AbortController().signal), true);
  const result = await session.operations.withBoundOwner(owner, profile, new AbortController().signal,
    (signal, channel) => session.operations.requestProxy(owner, profile, requestId, signal, channel));
  assert.equal(result, "APPLIED");
  assert.equal(await session.verifyNetwork(profile, requestId), true);
  assert.equal(await session.operations.beginLogin(owner, profile, new AbortController().signal), true);
});

test("extension transport rejects a foreign owner or profile", async () => {
  const bridge = createNoiExtensionProxyBridge(() => fakeBridge({
    requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true
  }));
  const session = bridge.forOwner(owner);
  assert.equal(await session.registerProfile(profile, new AbortController().signal), true);
  const foreign = { ...profile, profileId: "d".repeat(24) };
  assert.equal(await session.operations.requestProxy({ ...owner, slot: 1 }, profile, requestId,
    new AbortController().signal, {} as never), "UNKNOWN");
  assert.equal(await session.operations.bindProfile(owner, foreign, new AbortController().signal, {} as never), false);
});

test("extension transport stays unavailable until the shared bridge exists", async () => {
  const bridge = createNoiExtensionProxyBridge(() => undefined);
  const session = bridge.forOwner(owner);
  assert.equal(await session.registerProfile(profile, new AbortController().signal), true);
  assert.equal(await session.verifyStarted(profile, new AbortController().signal), false);
  assert.equal(await session.operations.requestProxy(owner, profile, requestId,
    new AbortController().signal, {} as never), "UNKNOWN");
});

test("login attempt verification waits for the prebound proxy request instead of comparing two UUIDs", async () => {
  const bridge = createNoiExtensionProxyBridge(() => fakeBridge({
    requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true
  }));
  const session = bridge.forOwner(owner);
  assert.equal(await session.registerProfile(profile, new AbortController().signal), true);
  assert.equal(await session.verifyNetwork(profile, "22222222-2222-4222-8222-222222222222"), true);
  assert.equal(await session.operations.beginLogin(owner, profile, new AbortController().signal), true);
});

test("aborted proxy wait records bounded diagnostic evidence without exposing job identifiers", async () => {
  const controller = new AbortController();
  const bridge = createNoiExtensionProxyBridge(() => ({
    prepareTrialNoiProxyRequest: () => true,
    waitForTrialNoiProxyResult: async () => { controller.abort(); throw new Error('sensitive detail'); },
    trialNoiProxyDiagnostic: () => ({ jobPresent: true, bootstrapSeen: true, commandIssued: true, resultSeen: false })
  } as never));
  const session = bridge.forOwner(owner);
  assert.equal(await session.registerProfile(profile, new AbortController().signal), true);
  assert.equal(await session.operations.requestProxy(owner, profile, requestId, controller.signal, {} as never), 'UNKNOWN');
  assert.deepEqual(session.getProxyDiagnostic?.(), { wait: 'aborted', jobPresent: true, bootstrapSeen: true, commandIssued: true, resultSeen: false });
  assert.equal(JSON.stringify(session.getProxyDiagnostic?.()).includes('sensitive detail'), false);
});

test("unknown receipt is polled again and can become applied", async () => {
  let calls = 0;
  const bridge = createNoiExtensionProxyBridge(() => ({
    prepareTrialNoiProxyRequest: () => true,
    waitForTrialNoiProxyResult: async () => ++calls === 1
      ? { requestId, code: "UNKNOWN", acceptance: "UNKNOWN", ok: false }
      : { requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true }
  } as never));
  const session = bridge.forOwner(owner);
  const signal = new AbortController().signal;
  assert.equal(await session.registerProfile(profile, signal), true);
  assert.equal(await session.operations.requestProxy(owner, profile, requestId, signal, {} as never), "UNKNOWN");
  assert.equal(await session.operations.readProxyStatus!(owner, profile, requestId, signal, {} as never), "APPLIED");
  assert.equal(calls, 2);
});

test("pending observations retain bootstrap diagnostics and use a short status window", async () => {
  let timeout = 0;
  const bridge = createNoiExtensionProxyBridge(() => ({
    prepareTrialNoiProxyRequest: () => true,
    waitForTrialNoiProxyResult: async (_nonce: string, id: string, _signal: AbortSignal, timeoutMs: number) => {
      timeout = timeoutMs ?? 0;
      return { code: "PENDING", requestId: id, acceptance: "UNKNOWN" };
    },
    trialNoiProxyDiagnostic: () => ({ bootstrapSeen: true, commandIssued: true, resultSeen: false })
  } as unknown as ChatGptExtensionBridge));
  const signal = new AbortController().signal;
  const session = bridge.forOwner(owner);
  await session.registerProfile(profile, signal);
  const outcome = await session.operations.withBoundOwner(owner, profile, signal,
    (boundSignal, channel) => session.operations.requestProxy(owner, profile, requestId, boundSignal, channel));
  assert.equal(outcome, "PENDING");
  assert.equal(timeout, 15_000);
  const diagnostic = session.getProxyDiagnostic?.();
  assert.equal(diagnostic?.bootstrapSeen, true);
  assert.equal(diagnostic?.resultSeen, false);
});
