import test from "node:test";
import assert from "node:assert/strict";
import { createNoiBootstrapScopeTrial, type BootstrapScope } from "./noiBootstrapScopeTrial.js";

const owner = { profileId: "a".repeat(24), operationId: "op", generation: 1, revision: 1 };
const claim = { nonce: "n", bootstrapAttemptId: "b", tabId: 4, documentId: "doc" };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function fixture() {
  const controller = new AbortController(); let valid = true;
  const scope: BootstrapScope = { owner, claim, signal: controller.signal, async verifyPeerAndDocument() { return true; } };
  const deps = { current: () => valid, async verifyRoute() { return true; } };
  return { controller, scope, deps, invalidate: () => { valid = false; } };
}
test("readiness requires the live scope and exact owner and document", async () => {
  const f = fixture(); const authority = createNoiBootstrapScopeTrial(f.deps);
  assert.equal(await authority.ready(owner, claim), false);
  await authority.withinScope(f.scope, async () => {
    assert.equal(await authority.ready(owner, claim), true);
    assert.equal(await authority.ready({ ...owner, generation: 2 }, claim), false);
    assert.equal(await authority.ready(owner, { ...claim, documentId: "new" }), false);
  });
  assert.equal(await authority.ready(owner, claim), false);
});
test("abort or changed owner during async route verification revokes hint", async () => {
  for (const mode of ["abort", "owner"] as const) {
    const f = fixture(), waiting = deferred(), release = deferred();
    f.deps.verifyRoute = async () => { waiting.resolve(); await release.promise; return true; };
    const authority = createNoiBootstrapScopeTrial(f.deps);
    await authority.withinScope(f.scope, async () => {
      const pending = authority.ready(owner, claim); await waiting.promise;
      if (mode === "abort") f.controller.abort(); else f.invalidate();
      release.resolve(); assert.equal(await pending, false);
    });
  }
});
test("document becomes stale after route verification", async () => {
  const f = fixture(); let calls = 0;
  f.scope.verifyPeerAndDocument = async () => ++calls === 1;
  const authority = createNoiBootstrapScopeTrial(f.deps);
  await authority.withinScope(f.scope, async () => assert.equal(await authority.ready(owner, claim), false));
});
test("duplicate native scope cannot replace an active owner", async () => {
  const f = fixture(); const authority = createNoiBootstrapScopeTrial(f.deps); let called = false;
  await authority.withinScope(f.scope, async () => {
    await authority.withinScope({ ...f.scope }, async () => { called = true; });
    assert.equal(called, false); assert.equal(await authority.ready(owner, claim), true);
  });
});
