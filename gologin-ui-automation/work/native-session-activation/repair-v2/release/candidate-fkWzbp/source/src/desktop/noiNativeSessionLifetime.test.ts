import test from "node:test";
import assert from "node:assert/strict";
import { createNativeSessionProcessInspector, createNoiNativeSessionLifetime, type NativeProcessInspector, type NativeProcessObservation } from "./noiNativeSessionLifetime.js";
import type { Admission, NativeBrowserPeer, NativeClaim } from "./noiNativeGateway.js";

type Accepted = Extract<Admission, { ok: true }>;
const image = String.raw`C:\Pinned\Browser\chrome.exe`;
const live = (created = "100", executable = image): NativeProcessObservation => ({ state: "present", created, image: executable });
const absent: NativeProcessObservation = { state: "absent" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function clock() {
  let now = 0, next = 0;
  const tasks = new Map<number, { at: number; run: () => void }>();
  return {
    schedule(run: () => void, delay: number) { const id = ++next; tasks.set(id, { at: now + delay, run }); return id; },
    clearSchedule(id: unknown) { tasks.delete(id as number); },
    advance(ms: number) {
      now += ms;
      for (const [id, task] of [...tasks]) if (task.at <= now && tasks.delete(id)) task.run();
    },
    pending: () => tasks.size
  };
}
function fixture() {
  const scheduler = clock();
  const rows = new Map<number, NativeProcessObservation>();
  const receiver = new Map<string, { claim: NativeClaim; admission: Accepted }>();
  const effects: string[] = [];
  const inspections: number[][] = [];
  let inspect: NativeProcessInspector = async pids => new Map(pids.flatMap(pid => rows.has(pid) ? [[pid, rows.get(pid)!] as const] : []));
  let releaseMode: "ok" | "false" | "throw" = "ok";
  const same = (claim: NativeClaim, admission: Accepted) => JSON.stringify(receiver.get(claim.clientId)) === JSON.stringify({ claim, admission });
  const watcher = createNoiNativeSessionLifetime({
    browserImage: image, ...scheduler,
    inspect: async (pids, signal) => { inspections.push([...pids]); return inspect(pids, signal); },
    isCurrent: same,
    release(claim, admission) {
      if (releaseMode === "throw") throw Error("synthetic unavailable");
      if (releaseMode === "false") return false;
      if (!same(claim, admission)) return false;
      receiver.delete(claim.clientId); effects.push(claim.clientId); return true;
    }
  });
  function pair(index: number, browser: NativeBrowserPeer = { pid: index + 1000, created: "100" }) {
    const claim: NativeClaim = { origin: "chrome-extension://" + "a".repeat(32), clientId: index.toString(16).padStart(32, "0"), hello: "04" + "b".repeat(128) };
    const admission: Accepted = { ok: true, hello: "04" + "c".repeat(128), fingerprint: "d".repeat(12) };
    receiver.set(claim.clientId, structuredClone({ claim, admission }));
    return { claim, admission, browser };
  }
  return { watcher, scheduler, rows, receiver, effects, inspections, pair,
    inspectWith: (value: NativeProcessInspector) => { inspect = value; },
    releaseWith: (value: typeof releaseMode) => { releaseMode = value; } };
}

test("successive closed browser incarnations return actual receiver capacity beyond 32", async t => {
  const f = fixture(); t.after(f.watcher.close);
  for (let i = 1; i <= 40; i++) {
    const p = f.pair(i); f.rows.set(p.browser.pid, live());
    assert.equal(f.watcher.track(p.claim, p.admission, p.browser), true);
    assert.equal(f.receiver.size, 1);
    await f.watcher.sweep();
    assert.equal(f.receiver.size, 1);
    f.rows.set(p.browser.pid, absent);
    await f.watcher.sweep();
    assert.equal(f.receiver.size, 0);
    assert.equal(f.watcher.trackedCount(), 0);
    assert.equal(f.effects.length, i);
    assert.equal(f.watcher.track(p.claim, p.admission, p.browser), false);
  }
  assert.equal(new Set(f.effects).size, 40);
});

test("inspection exception, UNKNOWN and missing rows preserve a verified active session", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const p = f.pair(1); f.rows.set(p.browser.pid, live());
  f.watcher.track(p.claim, p.admission, p.browser); await f.watcher.sweep();
  f.rows.set(p.browser.pid, { state: "unknown" }); await f.watcher.sweep();
  f.rows.delete(p.browser.pid); await f.watcher.sweep();
  f.inspectWith(async () => { throw Error("synthetic access denied"); }); await f.watcher.sweep();
  assert.equal(f.receiver.size, 1); assert.equal(f.effects.length, 0);
  assert.equal(f.watcher.trackedCount(), 1);
});

test("initial absence is not revocation authority; later verified lifetime can be reclaimed", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const p = f.pair(1); f.rows.set(p.browser.pid, absent);
  f.watcher.track(p.claim, p.admission, p.browser); await f.watcher.sweep();
  assert.equal(f.receiver.size, 1);
  f.rows.set(p.browser.pid, live()); await f.watcher.sweep();
  f.rows.set(p.browser.pid, absent); await f.watcher.sweep();
  assert.equal(f.receiver.size, 0); assert.equal(f.effects.length, 1);
});

for (const observation of [live("101"), live("100", String.raw`C:\Other\chrome.exe`)]) {
  test("initial path or creation mismatch cannot arm revocation", async t => {
    const f = fixture(); t.after(f.watcher.close);
    const p = f.pair(1); f.rows.set(p.browser.pid, observation);
    f.watcher.track(p.claim, p.admission, p.browser); await f.watcher.sweep();
    f.rows.set(p.browser.pid, absent); await f.watcher.sweep();
    assert.equal(f.receiver.size, 1); assert.equal(f.effects.length, 0);
  });
}

test("PID reuse retires only the previously verified incarnation and preserves its new peer", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const old = f.pair(1); f.rows.set(old.browser.pid, live());
  f.watcher.track(old.claim, old.admission, old.browser); await f.watcher.sweep();
  const newer = f.pair(2, { pid: old.browser.pid, created: "200" });
  f.rows.set(old.browser.pid, live("200")); f.watcher.track(newer.claim, newer.admission, newer.browser);
  await f.watcher.sweep();
  assert.deepEqual(f.effects, [old.claim.clientId]);
  assert.equal(f.receiver.has(newer.claim.clientId), true); assert.equal(f.watcher.trackedCount(), 1);
  assert.deepEqual(f.inspections.at(-1), [old.browser.pid]);
});

test("replacement admission during an awaited observation cannot inherit old absence proof", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const old = f.pair(1); f.rows.set(old.browser.pid, live());
  f.watcher.track(old.claim, old.admission, old.browser); await f.watcher.sweep();
  const wait = deferred<ReadonlyMap<number, NativeProcessObservation>>();
  f.inspectWith(async () => wait.promise);
  const pending = f.watcher.sweep(); await Promise.resolve();
  const admission: Accepted = { ...old.admission, hello: "04" + "e".repeat(128) };
  f.receiver.set(old.claim.clientId, { claim: old.claim, admission });
  assert.equal(f.watcher.track(old.claim, admission, { pid: 9999, created: "200" }), true);
  wait.resolve(new Map([[old.browser.pid, absent]])); await pending;
  assert.equal(f.receiver.size, 1); assert.equal(f.effects.length, 0); assert.equal(f.watcher.trackedCount(), 1);
});

test("one sweep batches 32 peers and concurrent sweeps share the same observation", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const wait = deferred<ReadonlyMap<number, NativeProcessObservation>>();
  f.inspectWith(async () => wait.promise);
  for (let i = 1; i <= 32; i++) {
    const p = f.pair(i); assert.equal(f.watcher.track(p.claim, p.admission, p.browser), true);
    f.rows.set(p.browser.pid, live());
  }
  assert.equal(f.inspections.length, 0, "admission is nonblocking");
  const a = f.watcher.sweep(), b = f.watcher.sweep();
  assert.equal(a, b); await Promise.resolve();
  assert.equal(f.inspections.length, 1); assert.equal(f.inspections[0].length, 32);
  wait.resolve(f.rows); await a;
  assert.equal(f.receiver.size, 32);
  const overflow = f.pair(33);
  assert.equal(f.watcher.track(overflow.claim, overflow.admission, overflow.browser), false);
  assert.equal(f.watcher.trackedCount(), 32);
});

test("shutdown cancels a hanging inspector without removing any receiver session", async () => {
  const f = fixture(); const p = f.pair(1); f.rows.set(p.browser.pid, live());
  f.watcher.track(p.claim, p.admission, p.browser); await f.watcher.sweep();
  const wait = deferred<ReadonlyMap<number, NativeProcessObservation>>();
  let observedSignal: AbortSignal | undefined;
  f.inspectWith(async (_pids, signal) => { observedSignal = signal; return wait.promise; });
  const pending = f.watcher.sweep(); await Promise.resolve();
  f.watcher.close(); await pending;
  assert.equal(observedSignal?.aborted, true); assert.equal(f.scheduler.pending(), 0);
  wait.resolve(new Map([[p.browser.pid, absent]])); await Promise.resolve();
  assert.equal(f.receiver.size, 1); assert.equal(f.effects.length, 0);
  assert.equal(f.watcher.track(p.claim, p.admission, p.browser), false);
});

for (const failure of ["false", "throw"] as const) test("release " + failure + " preserves claim for a fresh bounded retry", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const p = f.pair(1); f.rows.set(p.browser.pid, live());
  f.watcher.track(p.claim, p.admission, p.browser); await f.watcher.sweep();
  f.releaseWith(failure); f.rows.set(p.browser.pid, absent); await f.watcher.sweep();
  assert.equal(f.receiver.size, 1); assert.equal(f.watcher.trackedCount(), 1);
  f.releaseWith("ok"); f.rows.set(p.browser.pid, { state: "unknown" }); await f.watcher.sweep();
  assert.equal(f.effects.length, 0, "do not reuse earlier absence across a failed release");
  f.rows.set(p.browser.pid, absent); await f.watcher.sweep(); await f.watcher.sweep();
  assert.equal(f.receiver.size, 0); assert.equal(f.effects.length, 1);
});

test("duplicate broker callback is harmless but cannot remap an existing session", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const p = f.pair(1); f.rows.set(p.browser.pid, live());
  assert.equal(f.watcher.track(p.claim, p.admission, p.browser), true);
  assert.equal(f.watcher.track(p.claim, p.admission, p.browser), true);
  assert.equal(f.watcher.track(p.claim, p.admission, { ...p.browser, created: "200" }), false);
  assert.equal(f.watcher.track(p.claim, p.admission, { ...p.browser, pid: 9999 }), false);
  await f.watcher.sweep(); f.rows.set(p.browser.pid, absent); await f.watcher.sweep();
  assert.equal(f.effects.length, 1); assert.equal(f.watcher.trackedCount(), 0);
});

test("expired receiver sessions disappear from watcher without another side effect", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const p = f.pair(1); f.watcher.track(p.claim, p.admission, p.browser);
  f.receiver.delete(p.claim.clientId); await f.watcher.sweep();
  assert.equal(f.inspections.length, 0); assert.equal(f.effects.length, 0); assert.equal(f.watcher.trackedCount(), 0);
});

test("observation timeout ignores late evidence and permits a later fresh sweep", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const p = f.pair(1); f.rows.set(p.browser.pid, live());
  f.watcher.track(p.claim, p.admission, p.browser); await f.watcher.sweep();
  const wait = deferred<ReadonlyMap<number, NativeProcessObservation>>();
  f.inspectWith(async () => wait.promise);
  const pending = f.watcher.sweep(); await Promise.resolve();
  f.scheduler.advance(5_000); await pending;
  wait.resolve(new Map([[p.browser.pid, absent]])); await Promise.resolve();
  assert.equal(f.receiver.size, 1); assert.equal(f.effects.length, 0);
  f.inspectWith(async () => new Map([[p.browser.pid, absent]])); await f.watcher.sweep();
  assert.equal(f.receiver.size, 0); assert.equal(f.effects.length, 1);
});

test("mutating broker input after track cannot change the captured identity", async t => {
  const f = fixture(); t.after(f.watcher.close);
  const p = f.pair(1); const id = p.claim.clientId, pid = p.browser.pid;
  f.rows.set(pid, live()); f.watcher.track(p.claim, p.admission, p.browser);
  p.claim.clientId = "f".repeat(32); p.admission.hello = "04" + "f".repeat(128); p.browser.pid = 9999;
  await f.watcher.sweep(); f.rows.set(pid, absent); await f.watcher.sweep();
  assert.deepEqual(f.effects, [id]); assert.equal(f.receiver.size, 0);
});

test("invalid claims and unaccepted admissions cannot create lifecycle watches", () => {
  const f = fixture(); const p = f.pair(1);
  try {
    assert.equal(f.watcher.track(p.claim, { ok: false, error: "UNAVAILABLE" }, p.browser), false);
    assert.equal(f.watcher.track({ ...p.claim, origin: "https://invalid.example" }, p.admission, p.browser), false);
    assert.equal(f.watcher.track(p.claim, p.admission, { pid: 0, created: "100" }), false);
    assert.equal(f.watcher.track(p.claim, p.admission, { pid: 1, created: "00" }), false);
    assert.equal(f.watcher.trackedCount(), 0); assert.equal(f.scheduler.pending(), 0);
  } finally { f.watcher.close(); }
});

test("Windows adapter batches requested identities without CommandLine and preserves explicit unknown", async () => {
  let calls = 0;
  const inspect = createNativeSessionProcessInspector({ platform: "win32", run: async script => {
    calls++;
    assert.match(script, /foreach\(\$target in @\(10,20,30\)\)/);
    assert.match(script, /NoProcessFoundForGivenId/);
    assert.match(script, /\$null=\$p.Handle/);
    assert.match(script, /ToFileTimeUtc/);
    assert.match(script, /MainModule.FileName/);
    assert.doesNotMatch(script, /CommandLine|Win32_Process|Stop-Process|taskkill/i);
    return JSON.stringify([{ pid: 10, ...live() }, { pid: 20, state: "absent" }, { pid: 30, state: "unknown" }]);
  }});
  const result = await inspect([10, 20, 30], new AbortController().signal);
  assert.equal(calls, 1);
  assert.deepEqual([...result], [[10, live()], [20, absent], [30, { state: "unknown" }]]);
});

for (const output of ["invalid", "[]", "{}", '[{"pid":10,"state":"absent"}]',
  '[{"pid":10,"state":"absent"},{"pid":10,"state":"absent"}]',
  '[{"pid":10,"state":"absent"},{"pid":999,"state":"absent"}]']) {
  test("malformed or partial inventory never turns missing rows into absence: " + output, async () => {
    const inspect = createNativeSessionProcessInspector({ platform: "win32", run: async () => output });
    assert.deepEqual([...await inspect([10, 20], new AbortController().signal)],
      [[10, { state: "unknown" }], [20, { state: "unknown" }]]);
  });
}

test("Windows adapter fails closed for read error, cancellation and unavailable platform", async () => {
  const signal = new AbortController().signal;
  const failure = createNativeSessionProcessInspector({ platform: "win32", run: async () => { throw Error("synthetic denied"); } });
  assert.deepEqual([...await failure([10], signal)], [[10, { state: "unknown" }]]);
  let calls = 0;
  const unavailable = createNativeSessionProcessInspector({ platform: "linux", run: async () => { calls++; return "[]"; } });
  assert.deepEqual([...await unavailable([10], signal)], [[10, { state: "unknown" }]]);
  const controller = new AbortController();
  const cancelled = createNativeSessionProcessInspector({ platform: "win32", run: async () => {
    calls++; controller.abort(); return '[{"pid":10,"state":"absent"}]';
  }});
  assert.deepEqual([...await cancelled([10], controller.signal)], [[10, { state: "unknown" }]]);
  assert.equal(calls, 1);
});

test("Windows adapter treats inaccessible image and malformed creation as unknown", async () => {
  const inspect = createNativeSessionProcessInspector({ platform: "win32", run: async () => JSON.stringify([
    { pid: 10, state: "present", image: null, created: "100" },
    { pid: 20, state: "present", image, created: "000" },
    { pid: 30, state: "present", image: "relative.exe", created: "100" }
  ]) });
  assert.deepEqual([...await inspect([10, 20, 30], new AbortController().signal)],
    [[10, { state: "unknown" }], [20, { state: "unknown" }], [30, { state: "unknown" }]]);
});
