import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { acceptOwnedNativeBrokerAsync, nativeFrame, startNoiNativeCandidate, type NativeClaim, type SignedAdmission } from "./noiNativeGateway.js";
import { createNoiNativeSessionLifetime, type NativeProcessInspector, type NativeProcessObservation } from "./noiNativeSessionLifetime.js";

const claim: NativeClaim = { origin: "chrome-extension://oelcilnmihgpeihnmngcabdaolmcfdpj",
  clientId: "b".repeat(32), hello: "04" + "c".repeat(128) };
const signed = { ok: true as const, hello: "04" + "d".repeat(128), fingerprint: "e".repeat(12), installationProof: "f".repeat(128) };
const frame = nativeFrame({ v: 1, op: "verified-native", requestId: "a".repeat(32), ...claim, browserPid: 123, browserCreated: "100" });
const image = "C:\\Pinned\\Browser\\chrome.exe";
const live = { state: "present" as const, created: "100", image };
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => {resolve = r;});
  return { promise, resolve };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture(t: test.TestContext, options: {
  inspect?: NativeProcessInspector; admit?: () => Promise<SignedAdmission>; bind?: () => boolean; writer?: Writable;
} = {}) {
  const from = new PassThrough(), to = options.writer ?? new PassThrough();
  const responses: SignedAdmission[] = [];
  const entries = new Set<string>([signed.hello]);
  let pending = true, revoked = 0, released = 0, tracked = 0, failed = 0;
  let row: NativeProcessObservation | undefined = live;
  const lifetime = createNoiNativeSessionLifetime({
    browserImage: image,
    inspect: options.inspect ?? (async () => row ? new Map([[123, row]]) : new Map()),
    isCurrent: (_, a) => entries.has(a.hello),
    release: (_, a) => {released++; return entries.delete(a.hello);}
  });
  to.on("data", (chunk: Buffer) => responses.push(JSON.parse(chunk.subarray(4).toString()).response));
  const reader = acceptOwnedNativeBrokerAsync(from, to, { admit: options.admit ?? (async () => signed) }, {
    isPending: (_, a) => pending && a.ok && entries.has(a.hello),
    releasePending: (_, a) => { revoked++; if (a.ok) entries.delete(a.hello); },
    trackNativeSession: (c, a, browser) => {
      assert.deepEqual(c, claim); assert.deepEqual(a, signed); assert.deepEqual(browser, {pid: 123, created: "100"});
      tracked++; return options.bind?.() ?? true;
    }
  }, () => { failed++; }, lifetime);
  t.after(() => { reader(); lifetime.close(); from.destroy(); to.destroy(); });
  return { from, reader, responses, lifetime, entries, setRow: (v?: NativeProcessObservation) => { row = v; },
    revoke: () => { pending = false; }, counts: () => ({ revoked, released, tracked, failed }) };
}

for (const [label, row] of [
  ["missing", undefined], ["absent", {state: "absent"}], ["unknown", {state: "unknown"}],
  ["reused PID", {...live, created: "200"}], ["wrong binary", {...live, image: "C:\\Other\\chrome.exe"}]
] as const) test("required final browser inspection rejects " + label, async t => {
  const f = fixture(t); f.setRow(row); f.from.write(frame); await tick();
  assert.deepEqual(f.responses, [{ok: false, error: "UNAVAILABLE"}]);
  assert.equal(f.entries.size, 0); assert.equal(f.lifetime.trackedCount(), 0);
  assert.deepEqual(f.counts(), { revoked: 1, released: 0, tracked: 0, failed: 0 });
  assert.equal(f.reader.isIdle(), true);
});

test("verified at admission, then closed before first scheduled sweep", async t => {
  const f = fixture(t); f.from.write(frame); await tick();
  assert.deepEqual(f.responses, [signed]); assert.equal(f.entries.size, 1);
  assert.equal(f.lifetime.trackedCount(), 1); assert.equal(f.reader.isIdle(), true);
  f.setRow({state: "absent"}); await f.lifetime.sweep(); await f.lifetime.sweep();
  assert.equal(f.entries.size, 0); assert.equal(f.lifetime.trackedCount(), 0);
  assert.deepEqual(f.counts(), {revoked: 0, released: 1, tracked: 1, failed: 0});
});

for (const mode of ["disconnect", "revoked", "replaced", "timeout"] as const)
  test("an in-flight browser check fails closed on " + mode, async t => {
    t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1_000});
    const ready = deferred<AbortSignal>(), result = deferred<ReadonlyMap<number, NativeProcessObservation>>();
    const f = fixture(t, { inspect: async (pids, signal) => {
      assert.deepEqual(pids, [123]); ready.resolve(signal); return result.promise;
    }, admit: async () => { t.mock.timers.tick(1_300); return signed; }});
    f.from.write(frame); await tick(); assert.equal(f.responses.length, 0);
    const signal = await ready.promise;
    assert.equal(f.reader.isIdle(), false);
    if (mode === "disconnect") f.reader();
    if (mode === "revoked") f.revoke();
    if (mode === "replaced") { f.entries.delete(signed.hello); f.entries.add("replacement"); }
    if (mode === "timeout") { t.mock.timers.tick(2_200); await tick(); }
    if (mode === "disconnect" || mode === "timeout") {
      await tick(); assert.equal(signal.aborted, true); assert.equal(f.entries.size, 0);
    }
    result.resolve(new Map([[123, live]])); await tick();
    assert.deepEqual(f.responses, mode === "disconnect" ? [] : [{ok: false, error: "UNAVAILABLE"}]);
    assert.deepEqual([...f.entries], mode === "replaced" ? ["replacement"] : []);
    assert.equal(f.counts().revoked, 1); assert.equal(f.counts().tracked, 0);
    await f.lifetime.sweep(); assert.equal(f.lifetime.trackedCount(), 0);
    assert.equal(f.reader.isIdle(), mode !== "disconnect");
  });

test("inspection exceptions and refused or throwing browser bindings never grant admission", async t => {
  for (const options of [{ inspect: async () => { throw Error(); } }, { bind: () => false }, { bind: () => { throw Error(); } }]) {
    const f = fixture(t, options); f.from.write(frame); await tick();
    assert.deepEqual(f.responses, [{ok: false, error: "UNAVAILABLE"}]);
    assert.equal(f.entries.size, 0); assert.equal(f.counts().revoked, 1);
    await f.lifetime.sweep(); assert.equal(f.lifetime.trackedCount(), 0);
  }
});

test("reader is busy across split input, expired proof and late proof cleanup", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1_000});
  const late = deferred<SignedAdmission>();
  const f = fixture(t, {admit: () => late.promise});
  assert.equal(f.reader.isIdle(), true);
  f.from.write(frame.subarray(0, 2)); assert.equal(f.reader.isIdle(), false);
  f.from.write(frame.subarray(2)); await tick(); assert.equal(f.reader.isIdle(), false);
  t.mock.timers.tick(3_500); await tick();
  assert.deepEqual(f.responses, [{ok: false, error: "UNAVAILABLE"}]); assert.equal(f.reader.isIdle(), false);
  late.resolve(signed); await tick();
  assert.equal(f.counts().revoked, 1); assert.equal(f.entries.size, 0); assert.equal(f.responses.length, 1);
  assert.equal(f.reader.isIdle(), true); f.reader(); assert.equal(f.reader.isIdle(), false);
});

test("reader stays busy until broker response flush", async t => {
  const flush = deferred<() => void>();
  const f = fixture(t, { writer: new Writable({write(_, __, done) { flush.resolve(done); }}) });
  f.from.write(frame); const done = await flush.promise; await tick(); assert.equal(f.reader.isIdle(), false);
  done(); await tick(); assert.equal(f.reader.isIdle(), true);
});

test("an unstarted or stopped candidate is never ready or drained", () => {
  const candidate = startNoiNativeCandidate("", {admitNative: () => signed, isPending: () => false, releasePending() {}}, false);
  assert.equal(candidate.isReady(), false); assert.equal(candidate.isIdle(), false); candidate.stop();
  assert.equal(candidate.isReady(), false); assert.equal(candidate.isIdle(), false);
});

test("a frame buffered behind an expired proof cannot start a new proof after its own budget", async t => {
  t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 1_000});
  let calls = 0;
  const late = deferred<SignedAdmission>();
  const f = fixture(t, {admit: () => { calls++; return late.promise; }});
  const second = nativeFrame({ v: 1, op: "verified-native", requestId: "9".repeat(32), ...claim, browserPid: 123, browserCreated: "100" });
  f.from.write(Buffer.concat([frame, second])); await tick();
  t.mock.timers.tick(3_500); await tick();
  assert.equal(calls, 1);
  assert.deepEqual(f.responses, [{ok: false, error: "UNAVAILABLE"}, {ok: false, error: "UNAVAILABLE"}]);
  assert.equal(f.reader.isIdle(), false);
  late.resolve(signed); await tick();
  assert.equal(f.reader.isIdle(), true); assert.equal(f.entries.size, 0);
});

test("an older standalone sweep cannot revoke a newly verified watch for the same peer", async t => {
  const older = deferred<ReadonlyMap<number, NativeProcessObservation>>();
  let inspections = 0;
  const f = fixture(t, {inspect: async () => ++inspections === 1 ? older.promise : new Map([[123, live]])});
  assert.equal(f.lifetime.track(claim, signed, {pid: 123, created: "100"}), true);
  const sweeping = f.lifetime.sweep(); await tick();
  f.from.write(frame); await tick(); assert.deepEqual(f.responses, [signed]);
  older.resolve(new Map([[123, {state:"absent"}]])); await sweeping;
  assert.equal(f.counts().released, 0);
  assert.equal(f.entries.size, 1); assert.equal(f.lifetime.trackedCount(), 1);
});
