import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { nativeFrame } from "./noiNativeGateway.js";
import { attachNoiPeerGatewaysTrial } from "./noiPeerGatewaysTrial.js";

test("actual trial gateways reject invalid broker identity without authorizing an observation", async () => {
  const hi = new PassThrough(), ho = new PassThrough(), ni = new PassThrough(), no = new PassThrough();
  let observed = 0, admissions = 0;
  const deps = { admit: async () => { admissions++; return { ok: false as const, error: "UNAVAILABLE" }; },
    isPending: () => false, release: () => {} };
  const lifecycle = attachNoiPeerGatewaysTrial({
    bridgeSnapshot: () => [], registrySnapshot: () => [], browserImage: String.raw`C:\browser\chrome.exe`,
    profilesRoot: String.raw`C:\profiles`, verifyWorkerDocument: async () => false,
    onObservation: async () => { observed++; },
    helper: { ...deps, input: hi, output: ho }, noi: { ...deps, input: ni, output: no }
  });
  // The real Helper gateway rejects the Nối origin before calling proof.
  hi.write(nativeFrame({ v: 2, op: "verified-helper-claim", requestId: "1".repeat(32),
    origin: "chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj", clientId: "2".repeat(32),
    hello: "04" + "3".repeat(128), nonce: "4".repeat(48), attemptId: "5".repeat(48),
    documentId: "doc", tabId: 1, browserPid: 1, browserCreated: "1" }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(admissions, 0); assert.equal(observed, 0);
  lifecycle.stop(); hi.destroy(); ho.destroy(); ni.destroy(); no.destroy();
});
