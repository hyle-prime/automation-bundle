import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutomationCoordinator } from "./automationCoordinator.js";
import { waitForNoiLaunch } from "./chatgptLoginUiHandoff.js";

test("slow creation leaves the entire placement window available", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  let commit!: () => void, ready!: () => void;
  const committed = new Promise<void>(resolve => { commit = resolve; });
  const ui = new Promise<void>(resolve => { ready = resolve; });
  const controller = new AbortController();
  const run = waitForNoiLaunch(ui, new Promise<void>(() => {}), controller.signal,
    reason => controller.abort(reason), 90000, {committed, timeoutMs:140000});
  t.mock.timers.tick(88900);
  commit();
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(45000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(controller.signal.aborted,false);
  ready();
  await run;
});

test("cancelled UI task drains before eight independent queued slots enter", async () => {
  const dir = await mkdtemp(join(tmpdir(),"ui-drain-"));
  const coordinator = new AutomationCoordinator(join(dir,"test.lock"));
  const controller = new AbortController();
  let started!: () => void, release!: () => void;
  const active = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events:number[] = [];
  try {
    const first = coordinator.runExclusive("first",async () => {
      started(); await gate; events.push(1);
    },{signal:controller.signal,queueDuringDrain:true});
    await active;
    const others = Array.from({length:8},(_,i) => coordinator.runExclusive("slot"+i,async () => {
      events.push(i+2);
    },{queueDuringDrain:true}));
    const done = Promise.allSettled(others);
    controller.abort(new Error("cancelled"));
    await assert.rejects(first,/cancelled/);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(events,[]);
    release();
    assert.ok((await done).every(result=>result.status==="fulfilled"));
    assert.deepEqual(events,[1,2,3,4,5,6,7,8,9]);
  } finally { release(); await rm(dir,{recursive:true,force:true}); }
});
