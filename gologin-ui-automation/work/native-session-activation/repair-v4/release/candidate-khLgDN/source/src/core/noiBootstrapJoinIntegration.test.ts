import test from "node:test";
import assert from "node:assert/strict";
import { createOperatorPeerObservation } from "../desktop/operatorPeerObservation.js";
import { createNoiBootstrapWiringTrial } from "./noiBootstrapWiringTrial.js";

test("peer join feeds scoped bridge verifier and revokes it when either peer closes", async () => {
  const profileId = "a".repeat(24), nonce = "b".repeat(48), attempt = "c".repeat(48);
  const bridge = { profileId, nonce, bootstrapAttemptId: attempt, tabId: 7, documentId: "doc", revision: 1 };
  const owner = { profileId, operationId: "op", generation: 1, ownerRevision: 1, profileDirectory: `C:\\profiles\\${profileId}` };
  const peer = { pid: 9, created: "100" }, root = { pid: 8, created: "90" };
  const h = new AbortController(), n = new AbortController(); let liveDocument = true;
  let entered!: () => void; const paired = new Promise<void>(r => { entered = r; });
  const wiring = createNoiBootstrapWiringTrial({ bridgeSnapshot: () => [bridge], registrySnapshot: () => [owner],
    async verifyRoute() { return true; } }); // fixture: not an actual route proof
  const join = createOperatorPeerObservation({ bridgeSnapshot: () => [bridge], registrySnapshot: () => [owner],
    browserImage: "C:\\browser.exe", profilesRoot: "C:\\profiles",
    inspect: async () => ({ state: "OBSERVED", peer, root }),
    verifyWorkerDocument: async () => liveDocument,
    onObservation: async value => { entered(); await wiring.onObservation(value); } });
  const probe = async (signal: AbortSignal) => !signal.aborted;
  const claim = { nonce, attemptId: attempt, documentId: "doc", tabId: 7 };
  const helper = join.helper({ origin: "chrome-extension://mkgohmbhiedjbkcaakpmfkpoffonapeb", clientId: "x", hello: "x" }, peer, claim, probe, h.signal, probe);
  const noi = join.noi({ origin: "chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj", clientId: "x", hello: "x" }, peer, probe, n.signal);
  try {
    await paired;
    const identity = { profileId, extensionNonce: nonce };
    const doc = { bootstrapAttemptId: attempt, tabId: 7, documentId: "doc" };
    assert.equal(await wiring.verifier(identity, doc), true);
    liveDocument = false;
    assert.equal(await wiring.verifier(identity, doc), false);
    liveDocument = true;
    n.abort();
    assert.equal(await wiring.verifier(identity, doc), false);
  } finally { h.abort(); n.abort(); await Promise.all([helper, noi]); }
});

test("ambiguous owner or nonce snapshot cannot produce readiness", async () => {
  const profileId = "a".repeat(24), nonce = "b".repeat(48), bootstrapAttemptId = "c".repeat(48);
  const bridge = { profileId, nonce, bootstrapAttemptId, tabId: 7, documentId: "doc", revision: 1 };
  const owner = { profileId, operationId: "op", generation: 1, ownerRevision: 1 };
  const observation = { profileId, operationId: "op", generation: 1,
    claim: { nonce, attemptId: bootstrapAttemptId, tabId: 7, documentId: "doc" },
    signal: new AbortController().signal, async verifyPeerAndDocument() { return true; } };
  for (const mode of ["owner", "nonce"] as const) {
    const wiring = createNoiBootstrapWiringTrial({
      registrySnapshot: () => mode === "owner" ? [owner, { ...owner, operationId: "other" }] : [owner],
      bridgeSnapshot: () => mode === "nonce" ? [bridge, { ...bridge, documentId: "other" }] : [bridge],
      async verifyRoute() { return true; }
    });
    await wiring.onObservation(observation);
    assert.equal(await wiring.verifier({ profileId, extensionNonce: nonce }, { bootstrapAttemptId, tabId: 7, documentId: "doc" }), false);
  }
});

test("initial proxy may establish identity before route exists, but navigation remains blocked", async () => {
  const profileId = "a".repeat(24), nonce = "b".repeat(48), bootstrapAttemptId = "c".repeat(48);
  const bridge = { profileId, nonce, bootstrapAttemptId, tabId: 7, documentId: "doc", revision: 1 };
  const owner = { profileId, operationId: "op", generation: 1, ownerRevision: 1 };
  const controller = new AbortController(); let peerAlive = true, routeChecks = 0, effects = 0;
  const wiring = createNoiBootstrapWiringTrial({ bridgeSnapshot: () => [bridge], registrySnapshot: () => [owner],
    async verifyRoute() { routeChecks++; return false; } });
  const observation = wiring.onObservation({ profileId, operationId: "op", generation: 1,
    claim: { nonce, attemptId: bootstrapAttemptId, tabId: 7, documentId: "doc" }, signal: controller.signal,
    async verifyPeerAndDocument() { return peerAlive; } });
  const claim = { nonce, bootstrapAttemptId, tabId: 7, documentId: "doc" };
  const profile = { profileId, extensionNonce: nonce };
  try {
    assert.equal(await wiring.identityVerifier(profile, claim), true);
    assert.equal(routeChecks, 0);
    assert.equal(await wiring.verifier(profile, claim), false);
    const effect = { async reserve() { effects++; return "reserved" as const; }, async dispatch() { effects++; return true; } };
    assert.equal(await wiring.navigateOnce(profile, claim, effect), "REJECTED");
    assert.equal(effects, 0);
    peerAlive = false;
    assert.equal(await wiring.identityVerifier(profile, claim), false);
  } finally { controller.abort(); await observation; }
});

test("initial proxy dispatch requires live identity, journals once and never needs existing route", async () => {
  const profileId = "a".repeat(24), nonce = "b".repeat(48), bootstrapAttemptId = "c".repeat(48);
  const requestId = "01234567-89ab-4cde-8fab-0123456789ab";
  const bridge = { profileId, nonce, bootstrapAttemptId, tabId: 7, documentId: "doc", revision: 1 };
  const owner = { profileId, operationId: "op", generation: 1, ownerRevision: 1 };
  const controller = new AbortController(); let saved = false, effects = 0, routeChecks = 0;
  const wiring = createNoiBootstrapWiringTrial({ bridgeSnapshot: () => [bridge], registrySnapshot: () => [owner],
    async verifyRoute() { routeChecks++; return false; } });
  const observation = wiring.onObservation({ profileId, operationId: "op", generation: 1,
    claim: { nonce, attemptId: bootstrapAttemptId, tabId: 7, documentId: "doc" }, signal: controller.signal,
    async verifyPeerAndDocument() { return true; } });
  const claim = { nonce, bootstrapAttemptId, tabId: 7, documentId: "doc" }, profile = { profileId, extensionNonce: nonce };
  const effect = { async reserve(_owner: unknown, _claim: unknown, id: string) {
      assert.equal(id, requestId); if (saved) return "exists" as const; saved = true; return "reserved" as const;
    }, async dispatch(_owner: unknown, _claim: unknown, id: string) { assert.equal(id, requestId); effects++; return true; } };
  try {
    assert.equal(await wiring.requestInitialProxyOnce(profile, claim, requestId, effect), "DISPATCHED");
    assert.equal(await wiring.requestInitialProxyOnce(profile, claim, requestId, effect), "UNKNOWN");
    assert.equal(effects, 1); assert.equal(routeChecks, 0);
    assert.equal(await wiring.requestInitialProxyOnce(profile, claim, "bad", effect), "REJECTED");
    controller.abort();
    assert.equal(await wiring.requestInitialProxyOnce(profile, claim, requestId, effect), "REJECTED");
  } finally { controller.abort(); await observation; }
});

test("a reservation that outlives its native scope cannot dispatch an initial proxy", async () => {
  const profileId = "a".repeat(24), nonce = "b".repeat(48), bootstrapAttemptId = "c".repeat(48);
  const requestId = "01234567-89ab-4cde-8fab-0123456789ab";
  const bridge = { profileId, nonce, bootstrapAttemptId, tabId: 7, documentId: "doc", revision: 1 };
  const owner = { profileId, operationId: "op", generation: 1, ownerRevision: 1 };
  const controller = new AbortController(); let saved = false, effects = 0;
  const wiring = createNoiBootstrapWiringTrial({ bridgeSnapshot: () => [bridge], registrySnapshot: () => [owner],
    async verifyRoute() { throw new Error("initial proxy must not verify a route"); } });
  const observation = wiring.onObservation({ profileId, operationId: "op", generation: 1,
    claim: { nonce, attemptId: bootstrapAttemptId, tabId: 7, documentId: "doc" }, signal: controller.signal,
    async verifyPeerAndDocument() { return true; } });
  const claim = { nonce, bootstrapAttemptId, tabId: 7, documentId: "doc" };
  try {
    const result = await wiring.requestInitialProxyOnce({ profileId, extensionNonce: nonce }, claim, requestId, {
      async reserve() { saved = true; controller.abort(); return "reserved"; },
      async dispatch() { effects++; return true; }
    });
    assert.equal(result, "UNKNOWN"); assert.equal(saved, true); assert.equal(effects, 0);
  } finally { controller.abort(); await observation; }
});

test("navigation reserves once, and peer closure never replays a reserved effect", async () => {
  const profileId = "a".repeat(24), nonce = "b".repeat(48), bootstrapAttemptId = "c".repeat(48);
  const bridge = { profileId, nonce, bootstrapAttemptId, tabId: 7, documentId: "doc", revision: 1 };
  const owner = { profileId, operationId: "op", generation: 1, ownerRevision: 1 };
  const controller = new AbortController(); let reserved = false, effects = 0;
  const wiring = createNoiBootstrapWiringTrial({ bridgeSnapshot: () => [bridge], registrySnapshot: () => [owner],
    async verifyRoute() { return true; } });
  const observation = wiring.onObservation({ profileId, operationId: "op", generation: 1,
    claim: { nonce, attemptId: bootstrapAttemptId, tabId: 7, documentId: "doc" }, signal: controller.signal,
    async verifyPeerAndDocument() { return true; } });
  const claim = { nonce, bootstrapAttemptId, tabId: 7, documentId: "doc" };
  const effect = { async reserve() { if (reserved) return "exists" as const; reserved = true; return "reserved" as const; },
    async dispatch() { effects++; controller.abort(); return true; } };
  try {
    assert.equal(await wiring.navigateOnce({ profileId, extensionNonce: nonce }, claim, effect), "UNKNOWN");
    assert.equal(await wiring.navigateOnce({ profileId, extensionNonce: nonce }, claim, effect), "REJECTED");
    assert.equal(effects, 1);
  } finally { controller.abort(); await observation; }
});
