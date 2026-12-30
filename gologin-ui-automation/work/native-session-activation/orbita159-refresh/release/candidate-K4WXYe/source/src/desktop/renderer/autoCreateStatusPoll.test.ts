import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { latestSnapshot } from "../../core/autoCreateCapabilities.js";
import type { AutoCreateSnapshot } from "../../core/autoCreateTypes.js";

async function mount() {
  const source = readFileSync("src/desktop/renderer/pages/AutoCreate.tsx", "utf8");
  const effect = source.slice(source.indexOf("useEffect(() =>"), source.indexOf("const clearAccounts"));
  const helper = effect.includes("pollAutoCreateStatus(") ? await import("./autoCreateStatusPoll.js") : {};
  let snapshot: AutoCreateSnapshot | null = null;
  let error = "", unavailable = false, subscribed = true, cancelled = false;
  let push!: (value: AutoCreateSnapshot) => void, tick!: () => void, dispose!: () => void;
  const reads: { resolve(value: AutoCreateSnapshot): void; reject(reason: Error): void }[] = [];
  runInNewContext(ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    ...helper, accountInput: { current: null },
    useEffect(fn: () => () => void) { dispose = fn(); },
    acceptSnapshot(value: AutoCreateSnapshot) { snapshot = latestSnapshot(snapshot, value); },
    setError(value: string) { error = value; },
    setStatusUnavailable(value: boolean) { unavailable = value; },
    window: {
      gologin: {
        getAutoCreateStatus: () => new Promise<AutoCreateSnapshot>((resolve, reject) => reads.push({ resolve, reject })),
        onAutoCreateSnapshot(listener: typeof push) { push = listener; return () => { subscribed = false; }; }
      },
      setInterval(fn: () => void, ms: number) { assert.equal(ms, 2000); tick = fn; return 42; },
      clearInterval(id: number) { assert.equal(id, 42); cancelled = true; }
    }
  });
  return { reads, tick, push, dispose, state: () => ({ snapshot, unavailable, error, subscribed, cancelled }),
    actionFailure() { error = "Pause could not be confirmed."; } };
}
const value = (revision: number) => ({ revision } as AutoCreateSnapshot);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("initial failure clears after a good poll without clearing an action error", async () => {
  const page = await mount();
  page.reads[0].reject(new Error("synthetic"));
  await flush();
  assert.equal(page.state().unavailable, true);
  page.actionFailure();
  page.tick();
  page.reads[1].resolve(value(2));
  await flush();
  assert.equal(page.state().unavailable, false);
  assert.equal(page.state().snapshot?.revision, 2);
  assert.equal(page.state().error, "Pause could not be confirmed.");
});

test("push resolves initial warning and supersedes a concurrent failure", async () => {
  const page = await mount();
  page.reads[0].reject(new Error());
  await flush();
  page.tick();
  page.push(value(4));
  page.reads[1].reject(new Error());
  await flush();
  assert.equal(page.state().unavailable, false);
  assert.equal(page.state().error, "");
  assert.equal(page.state().snapshot?.revision, 4);
});

test("wedged read coalesces ticks but cannot stall updates or reinstate a warning", async () => {
  const page = await mount();
  page.tick();
  assert.equal(page.reads.length, 1);
  page.tick();
  page.tick();
  assert.equal(page.reads.length, 2);
  assert.equal(page.state().unavailable, true);
  page.reads[1].resolve(value(3));
  await flush();
  page.reads[0].reject(new Error());
  await flush();
  assert.equal(page.state().unavailable, false);
  assert.equal(page.state().snapshot?.revision, 3);
});

test("slow status still delivers a newer revision, late older polls cannot rewind it", async () => {
  const page = await mount();
  page.tick(); page.tick(); page.tick();
  page.push(value(4));
  page.reads[0].resolve(value(5));
  await flush();
  page.reads[1].resolve(value(3));
  await flush();
  assert.equal(page.state().snapshot?.revision, 5);
});

test("cleanup prevents queued ticks, push, resolution and rejection from updating UI", async () => {
  const page = await mount();
  page.tick(); page.tick(); page.tick();
  page.dispose();
  page.tick();
  page.push(value(4));
  page.reads[0].resolve(value(5));
  page.reads[1].reject(new Error());
  await flush();
  assert.equal(page.reads.length, 2);
  assert.deepEqual(page.state(), { snapshot: null, unavailable: true, error: "", subscribed: false, cancelled: true });
});

test("a prolonged outage bounds pending reads and push remains independent", async () => {
  const page = await mount();
  for (let i = 0; i < 100; ++i) page.tick();
  assert.equal(page.reads.length, 2);
  page.push(value(10));
  assert.equal(page.state().snapshot?.revision, 10);
  page.reads[0].resolve(value(3));
  await flush();
  page.tick();
  assert.equal(page.reads.length, 3);
  assert.equal(page.state().snapshot?.revision, 10);
  page.dispose();
});
