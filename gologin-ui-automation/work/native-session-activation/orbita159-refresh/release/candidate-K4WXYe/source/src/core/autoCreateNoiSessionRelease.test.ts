import assert from "node:assert/strict";
import test from "node:test";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import type { AutoCreateRegistry } from "./autoCreateTypes.js";

function fixture() {
  const initial = emptyAutoCreateRegistry(1);
  initial.generation = 7;
  initial.mode = "running";
  const now = new Date(1000).toISOString();
  initial.slots = [{ slot: 1, operationId: "native-close", ownerGeneration: 7, ownerRevision: 4,
    networkMode: "noi", state: "CLEANUP_PENDING", profileName: "synthetic", profileId: "a".repeat(24),
    noiProcessIdentity: "74:133000000000000000", localProfileDirectory: "C:/fake/owner",
    closeIntentId: "close-once", loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let disk = JSON.stringify(initial);
  const read = (): AutoCreateRegistry => JSON.parse(disk);
  const receiver = { running: true, nativeSession: true, stops: 0, reads: [] as string[], sessionStops: 0 };
  const forbidden = async (): Promise<never> => { throw new Error("unexpected operation"); };
  const deps: AutoCreateSupervisorDependencies = {
    now: () => 1000, schedule: () => 1, clearSchedule() {},
    proxyPool: new AutoCreateProxyPool({ fetchCandidates: forbidden, probe: forbidden }),
    createProfile: forbidden, retryProfile: forbidden, healthCheck: forbidden, rotateRunningProfile: forbidden,
    inspectProfile: forbidden, deleteProfileCache: forbidden,
    async loadRegistry() { return read(); },
    async saveRegistry(next) { disk = JSON.stringify(next); return read(); },
    async inspectPhysicalProfile() { return receiver.running ? "running" : "stopped"; },
    async stopOwnedProfile(_owner, _signal, current) {
      assert.ok(current?.());
      receiver.stops++;
      receiver.running = false;
    },
    async finishSessionStop() { receiver.sessionStops++; receiver.running = false; },
    async confirmNoiSessionReleased(owner, signal) {
      receiver.reads.push(owner.noiProcessIdentity!);
      return !signal.aborted && !receiver.running && !receiver.nativeSession;
    }
  };
  const restart = async () => {
    const supervisor = new AutoCreateSupervisor(deps);
    await supervisor.status();
    return supervisor;
  };
  return { receiver, read, deps, restart };
}

async function reconcile(supervisor: AutoCreateSupervisor) {
  const slot = structuredClone(supervisor["registry"]!.slots[0]);
  await supervisor["reconcileNoiCleanup"](slot, supervisor["controller"].signal, 7);
}

test("a stopped Nối browser remains reserved across restart until Native is drained, with one Stop", async () => {
  const f = fixture();
  await reconcile(await f.restart());
  assert.equal(f.receiver.running, false);
  assert.equal(f.receiver.stops, 1);
  assert.equal(f.read().slots[0]?.noiCloseDispatch, "may_have_run");
  assert.deepEqual(f.receiver.reads, ["74:133000000000000000"]);
  const restarted = await f.restart();
  await reconcile(restarted);
  assert.equal(f.read().slots.length, 1);
  f.receiver.nativeSession = false;
  await reconcile(restarted);
  assert.equal(f.read().slots.length, 0);
  assert.equal(f.receiver.stops, 1);
  assert.equal(f.receiver.reads.length, 3);
});

test("a Native error leaves the owner intact and recovery only observes", async () => {
  const f = fixture();
  const check = f.deps.confirmNoiSessionReleased;
  f.deps.confirmNoiSessionReleased = () => { throw new Error("synthetic provider fault"); };
  const supervisor = await f.restart();
  await reconcile(supervisor);
  assert.equal(f.read().slots[0]?.operationId, "native-close");
  f.receiver.nativeSession = false;
  f.deps.confirmNoiSessionReleased = check;
  await reconcile(supervisor);
  assert.equal(f.read().slots.length, 0);
  assert.equal(f.receiver.stops, 1);
});

test("a stalled Native check expires, aborts the observer and never accepts its late success", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  let signal: AbortSignal | undefined;
  let resume!: (value: boolean) => void;
  f.deps.confirmNoiSessionReleased = (_owner, value) => {
    signal = value;
    return new Promise(resolve => { resume = resolve; });
  };
  const supervisor = await f.restart();
  const task = reconcile(supervisor);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(signal);
  t.mock.timers.tick(5001);
  await task;
  assert.ok(signal.aborted);
  resume(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.read().slots[0]?.noiCloseDispatch, "may_have_run");
  assert.equal(f.receiver.stops, 1);
});

test("Native I/O leaves the writer available and changed ownership rejects a late confirmation", async () => {
  const f = fixture();
  let resume!: (value: boolean) => void;
  f.deps.confirmNoiSessionReleased = () => new Promise(resolve => { resume = resolve; });
  const supervisor = await f.restart();
  const pending = reconcile(supervisor);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(resume);
  await supervisor["withStateWriter"](async () => {
    Object.assign(supervisor["registry"]!.slots[0], { ownerRevision: 6, ownerGeneration: 8 });
    await supervisor["persistUnlocked"]("changed-owner");
  });
  resume(true);
  await pending;
  assert.equal(f.read().slots[0]?.ownerGeneration, 8);
  assert.equal(f.receiver.stops, 1);
});

test("Stop cancels an unresolved Native confirmation and preserves the old owner", async () => {
  const f = fixture();
  let signal: AbortSignal | undefined;
  f.deps.confirmNoiSessionReleased = (_owner, value) => {
    signal = value;
    return new Promise(() => {});
  };
  const supervisor = await f.restart();
  const pending = reconcile(supervisor);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(signal);
  await supervisor.stop();
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(f.read().slots[0]?.operationId, "native-close");
  assert.equal(f.receiver.stops, 1);
});

test("session-only Stop retains named owners until drain and retry does not repeat shutdown", async () => {
  const f = fixture();
  f.deps.sessionOnly = true;
  const supervisor = await f.restart();
  const result = await supervisor.stop();
  assert.equal(result.stopIncomplete?.phase, "drain");
  assert.equal(result.slots.length, 1);
  assert.equal(f.receiver.sessionStops, 1);
  f.receiver.nativeSession = false;
  const done = await supervisor.stop();
  assert.equal(done.stopIncomplete, undefined);
  assert.equal(done.slots.length, 0);
  assert.equal(f.receiver.sessionStops, 1);
  assert.equal(f.receiver.reads.length, 2);
});


test("a valid Native reply after the physical proof expired cannot authorize release", async t => {
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);
  const f = fixture();
  f.deps.confirmNoiSessionReleased = async () => { monotonic += 5001; return true; };
  await reconcile(await f.restart());
  assert.equal(f.read().slots[0]?.noiCloseDispatch, "may_have_run");
  assert.equal(f.receiver.stops, 1);
});

test("a running or unknown browser cannot be released by a positive Native reply", async () => {
  const f = fixture();
  f.receiver.nativeSession = false;
  f.deps.inspectPhysicalProfile = async () => "unknown";
  const supervisor = await f.restart();
  await reconcile(supervisor);
  assert.equal(f.receiver.reads.length, 0);
  assert.equal(f.read().slots[0]?.operationId, "native-close");
  assert.equal(f.receiver.stops, 0);
  f.deps.inspectPhysicalProfile = async () => "running";
  await reconcile(supervisor);
  assert.equal(f.receiver.reads.length, 0);
  assert.equal(f.read().slots[0]?.noiCloseDispatch, "may_have_run");
  assert.equal(f.receiver.stops, 1);
});

