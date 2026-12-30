import test from "node:test";
import assert from "node:assert/strict";
import { finishClosedProfileResources } from "./autoCreateProduction.js";

test("closed profile local cleanup completes while Native never replies", {timeout: 2000}, async () => {
  const events: string[] = [];
  await finishClosedProfileResources({
    cancel() { events.push("cancel"); },
    async forgetLocal() { events.push("local"); },
    releaseNative() { events.push("native"); return new Promise(() => {}); },
    reportNativeError() { assert.fail("pending cleanup is not a failure"); }
  });
  assert.equal(events[0], "cancel");
  assert.ok(events.includes("local"));
  assert.ok(events.includes("native"));
});

test("Native rejection cannot prevent local owner removal", async () => {
  let local = false, reported = false;
  await finishClosedProfileResources({cancel() {}, async forgetLocal() { local = true; },
    async releaseNative() { throw Error("Native unavailable"); },
    reportNativeError() { reported = true; }});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(local, true); assert.equal(reported, true);
});

test("synchronous Native failure and diagnostic failure are contained", async () => {
  let local = false;
  await finishClosedProfileResources({cancel() {}, async forgetLocal() { local = true; },
    releaseNative() { throw Error("transport unavailable"); },
    reportNativeError() { throw Error("diagnostic unavailable"); }});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(local, true);
});

test("local storage failure remains visible and cancellation already happened", async () => {
  let cancelled = false;
  await assert.rejects(finishClosedProfileResources({cancel() { cancelled = true; },
    async forgetLocal() { throw Error("disk unavailable"); }, releaseNative() { return undefined; }, reportNativeError() {}}), /disk unavailable/);
  assert.equal(cancelled, true);
});
