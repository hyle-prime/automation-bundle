import { test } from "node:test";
import assert from "node:assert/strict";
import { createNoiLatencyPoll } from "./noiLatencyPoll.js";

function deferred() {
  let resolve!: (value: string) => void;
  let reject!: () => void;
  const promise = new Promise<string>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function setup() {
  const reads: ReturnType<typeof deferred>[] = [];
  const events: (string | boolean)[] = [];
  const poll = createNoiLatencyPoll<string>(() => {
    const read = deferred();
    reads.push(read);
    return read.promise;
  }, value => events.push(value), value => events.push(value),
  value => events.push("error=" + value), value => events.push("offline=" + value));
  return { ...poll, events, reads };
}

test("late observation cannot undo action and double click cannot duplicate it", async () => {
  const p = setup();
  const old = p.refresh();
  const action = deferred();
  let count = 0;
  const click = () => p.change(() => { count++; return action.promise; });
  const first = click();
  await click();
  await p.refresh();
  assert.equal(count, 1);
  assert.equal(p.reads.length, 1);
  action.resolve("new");
  await first;
  p.reads[0].resolve("old");
  await old;
  assert.deepEqual(p.events, [true, "error=false", "new", "offline=false", false]);
});

test("stalled IPC bounded, latest observation wins even if older read rejects", async () => {
  const p = setup();
  const first = p.refresh();
  await p.refresh();
  await p.refresh();
  assert.equal(p.reads.length, 1);
  const second = p.refresh();
  for (let i = 0; i < 100; i++) await p.refresh();
  assert.equal(p.reads.length, 2);
  assert.equal(p.events.at(-1), "offline=true");
  p.reads[1].resolve("fresh");
  await second;
  p.reads[0].reject();
  await first;
  assert.deepEqual(p.events.slice(-2), ["fresh", "offline=false"]);
});

test("failed action fences old read, next poll recovers without hiding action error", async () => {
  const p = setup();
  const old = p.refresh();
  await p.change(async () => { throw Error(); });
  p.reads[0].resolve("stale");
  await old;
  const failed = p.refresh();
  p.reads[1].reject();
  await failed;
  const next = p.refresh();
  p.reads[2].resolve("current");
  await next;
  assert.deepEqual(p.events, [true, "error=false", "error=true", false, "offline=true", "current", "offline=false"]);
});

test("unmount suppresses late read and action results and further dispatch", async () => {
  const p = setup();
  const read = p.refresh();
  const action = deferred();
  const change = p.change(() => action.promise);
  p.dispose();
  action.reject();
  p.reads[0].resolve("late");
  await Promise.all([read, change]);
  await p.refresh();
  assert.equal(p.reads.length, 1);
  assert.deepEqual(p.events, [true, "error=false"]);
});
