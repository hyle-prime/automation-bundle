import test from "node:test";
import assert from "node:assert/strict";
import { startNoiPeerLifecycleTrial } from "./noiPeerLifecycleTrial.js";

const options = () => ({ bridgeSnapshot: () => [], registrySnapshot: () => [],
  browserImage: String.raw`C:\browser\chrome.exe`, profilesRoot: String.raw`C:\profiles`,
  verifyWorkerDocument: async () => false, onObservation: async () => {} });

test("trial lifecycle installs both authenticated gateway hooks and removes both once", () => {
  let helper = 0, noi = 0;
  const life = startNoiPeerLifecycleTrial({ ...options(),
    installHelper(_observer, signal) { assert.equal(signal.aborted, false); return () => { helper++; }; },
    installNoi(_observer, signal) { assert.equal(signal.aborted, false); return () => { noi++; }; } });
  life.stop(); life.stop(); assert.equal(helper, 1); assert.equal(noi, 1);
});

test("second gateway failure rolls back first and aborts its scope", () => {
  let helper = 0; let scope!: AbortSignal;
  assert.throws(() => startNoiPeerLifecycleTrial({ ...options(),
    installHelper(_observer, signal) { scope = signal; return () => { helper++; }; },
    installNoi() { throw new Error("unavailable"); } }));
  assert.equal(helper, 1); assert.equal(scope.aborted, true);
});

test("callbacks from removed gateways cannot inspect state after Stop", async () => {
  let inspectCount = 0, helper!: Parameters<Parameters<typeof startNoiPeerLifecycleTrial>[0]["installHelper"]>[0];
  const life = startNoiPeerLifecycleTrial({ ...options(), bridgeSnapshot() { inspectCount++; return []; },
    installHelper(observer) { helper = observer; return () => {}; }, installNoi() { return () => {}; } });
  life.stop(); await helper({origin:"x",clientId:"x",hello:"x"},{pid:1,created:"1"},
    {nonce:"x",attemptId:"x",tabId:1,documentId:"x"},async () => true,new AbortController().signal);
  assert.equal(inspectCount, 0);
});
