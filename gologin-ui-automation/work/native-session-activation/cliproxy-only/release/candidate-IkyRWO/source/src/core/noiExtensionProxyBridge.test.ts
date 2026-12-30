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

// The supervisor checks the 90s pre-dispatch deadline before the next status
// poll. The helper can make progress independently between those two reads.
async function windowsFixture() {
  let prepares = 0, waits = 0;
  const reads: [string, string][] = [];
  const waiting = {
    jobPresent: true, jobCompleted: false, networkHeld: true, bootstrapSeen: true,
    commandPrepared: true, documentRevoked: false, commandIssued: false, resultSeen: false,
    readinessState: "WAIT_WINDOWS"
  };
  let live: Record<string, unknown> | undefined = waiting;
  let offline = false;
  const bridge = {
    prepareTrialNoiProxyRequest() { prepares++; return true; },
    async waitForTrialNoiProxyResult() {
      waits++;
      return { requestId, code: "PENDING", acceptance: "UNKNOWN", ok: false,
        readiness: { readinessState: "WAIT_WINDOWS" } };
    },
    trialNoiProxyDiagnostic(nonce: string, id: string) {
      reads.push([nonce, id]);
      if (!live) throw new Error("private-transport-fault");
      return { ...live };
    }
  } as unknown as ChatGptExtensionBridge;
  const session = createNoiExtensionProxyBridge(() => offline ? undefined : bridge).forOwner(owner);
  const signal = new AbortController().signal;
  await session.registerProfile(profile, signal);
  const diagnostic = () => session.getProxyDiagnostic?.();
  assert.equal(diagnostic()?.readinessState, undefined);
  assert.equal(reads.length, 0);
  assert.equal(await session.operations.requestProxy(owner, profile, requestId, signal, {} as never), "PENDING");
  assert.equal(diagnostic()?.readinessState, "WAIT_WINDOWS");
  return {
    diagnostic, waiting, reads, session, signal,
    snapshot(value: Record<string, unknown> | undefined) { live = value; },
    disconnect() { offline = true; },
    counters: () => [prepares, waits]
  };
}

test("Windows deadline rechecks the exact live request before polling, even after a lost ACK", async () => {
  const f = await windowsFixture();
  const before = f.reads.length;
  f.snapshot({ ...f.waiting, readinessState: "WAIT_PAIRING" });
  assert.equal(f.diagnostic()?.readinessState, "WAIT_PAIRING");
  f.snapshot({ ...f.waiting, readinessState: undefined, commandIssued: true });
  const issued = f.diagnostic();
  assert.equal(issued?.commandIssued, true);
  assert.equal(issued?.resultSeen, false);
  assert.equal(issued?.readinessState, undefined);
  f.snapshot({ ...f.waiting, commandIssued: true, resultSeen: true });
  const received = f.diagnostic();
  assert.equal(received?.resultSeen, true);
  assert.equal(received?.readinessState, undefined);
  assert.equal(issued?.resultSeen, false, "earlier snapshots must stay independent");
  assert.deepEqual(f.reads.slice(before), Array.from({ length: 3 }, () => [profile.extensionNonce, requestId]));
  assert.deepEqual(f.counters(), [1, 1], "observations cannot rearm the command or poll");
  assert.equal(await f.session.operations.verifyConnectivity(owner, profile, requestId, f.signal), false);
});

test("missing or inconsistent evidence cannot revive a cached Windows deadline", async () => {
  const f = await windowsFixture();
  for (const patch of [{ jobPresent: false }, { jobCompleted: true }, { networkHeld: false },
    { commandPrepared: false }, { documentRevoked: true }, { resultSeen: true }, { commandIssued: true },
    { readinessState: undefined }, { bootstrapSeen: false }]) {
    f.snapshot({ ...f.waiting, ...patch });
    assert.equal(f.diagnostic()?.readinessState, undefined, JSON.stringify(patch));
  }
  f.snapshot({});
  assert.equal(f.diagnostic()?.readinessState, undefined);
  f.snapshot(undefined);
  const failed = f.diagnostic();
  assert.equal(failed?.readinessState, undefined);
  assert.doesNotMatch(JSON.stringify(failed), /private-transport-fault/);
  f.snapshot(f.waiting);
  assert.equal(f.diagnostic()?.readinessState, "WAIT_WINDOWS");
  f.disconnect();
  assert.equal(f.diagnostic()?.readinessState, undefined);
  assert.deepEqual(f.counters(), [1, 1]);
});

test("foreign requests cannot turn current Windows evidence into their own diagnosis", async () => {
  const f = await windowsFixture();
  const before = f.reads.length;
  assert.equal(await f.session.operations.readProxyStatus!(owner, profile,
    "22222222-2222-4222-8222-222222222222", f.signal, {} as never), "UNKNOWN");
  assert.deepEqual(f.diagnostic(), { wait: "request_mismatch" });
  assert.equal(await f.session.operations.readProxyStatus!({ ...owner, generation: 4 }, profile,
    requestId, f.signal, {} as never), "UNKNOWN");
  assert.deepEqual(f.diagnostic(), { wait: "owner_mismatch" });
  assert.equal(f.reads.length, before);
  assert.deepEqual(f.counters(), [1, 1]);
});
