import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { launchCompanion } from "./noiCompanionRuntime.mjs";
import { createNoiCompanionService, type NoiCompanionObservation } from "./noiCompanionService.js";

test("invalid installation and conflicting listener never launch", async () => {
  for (const invalid of [true, false]) {
    let launches = 0;
    const service = createNoiCompanionService({ verifyInstalled: async () => !invalid,
      inspect: async () => "conflict", launch: async () => { launches++; } });
    assert.equal(await service.ensure(), false);
    assert.equal(launches, 0);
    assert.equal(service.status().phase, invalid ? "invalid-installation" : "conflict");
    service.close();
  }
});

test("concurrent requests share one launch and require process observation", async () => {
  let observation: NoiCompanionObservation = "absent", launches = 0;
  const service = createNoiCompanionService({ verifyInstalled: async () => true,
    inspect: async () => observation, launch: async () => { launches++; observation = "ready"; }, pollMs: 1 });
  const results = await Promise.all(Array.from({ length: 100 }, () => service.ensure()));
  assert.ok(results.every(Boolean));
  assert.equal(launches, 1);
  service.close();
});

test("hung launch times out without allowing duplicate launch", async () => {
  let launches = 0;
  const service = createNoiCompanionService({ verifyInstalled: async () => true,
    inspect: async () => "absent", launch: () => { launches++; return new Promise(() => {}); }, timeoutMs: 15, pollMs: 1 });
  assert.equal(await service.ensure(), false);
  assert.equal(await service.ensure(), false);
  assert.equal(launches, 1);
  assert.equal(service.status().phase, "unconfirmed");
  service.close();
});

test("ready is rechecked and loss does not retain cached readiness", async () => {
  let observation: NoiCompanionObservation = "ready";
  let now = 1;
  const service = createNoiCompanionService({ verifyInstalled: async () => true,
    inspect: async () => observation, launch: async () => {}, timeoutMs: 10, pollMs: 1, now: () => now });
  assert.equal(await service.ensure(), true);
  assert.equal(service.isReady(), true);
  observation = "conflict";
  now += 5_001;
  assert.equal(service.isReady(), false);
  assert.equal(await service.ensure(), false);
  assert.equal(service.status().phase, "conflict");
  service.close();
});

test("health cache coalesces repeated UI polling for five seconds", async () => {
  let now = 1, inspections = 0;
  const service = createNoiCompanionService({ verifyInstalled: async () => true,
    inspect: async () => { inspections++; return "ready"; }, launch: async () => {}, now: () => now });
  assert.equal(await service.ensure(), true);
  now += 4_999;
  assert.equal(await service.ensure(), true);
  assert.equal(inspections, 1);
  now += 1;
  assert.equal(await service.ensure(), true);
  assert.equal(inspections, 2);
  service.close();
});

test("close releases pending verification and late completion cannot revive state", async () => {
  let verified!: (ok: boolean) => void, launches = 0;
  const service = createNoiCompanionService({ verifyInstalled: () => new Promise(resolve => { verified = resolve; }),
    inspect: async () => "ready", launch: async () => { launches++; } });
  const result = service.ensure();
  service.close();
  assert.equal(await result, false);
  verified(true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(service.status().phase, "closed");
  assert.equal(launches, 0);
});

test("a launch acknowledgement alone never reports ready", async () => {
  let launches = 0;
  const service = createNoiCompanionService({ verifyInstalled: async () => true, inspect: async () => "absent",
    launch: async () => { launches++; }, timeoutMs: 10, pollMs: 1, cooldownMs: 1 });
  assert.equal(await service.ensure(), false);
  assert.equal(await service.ensure(), false);
  assert.equal(launches, 1);
  service.close();
});

test("Windows observations distinguish loss and failed inspection without forwarding exception text", async () => {
  const events: string[] = [];
  let calls = 0, now = 50000;
  const service = createNoiCompanionService({
    now: () => now, verifyInstalled: async () => true,
    inspect: async () => { if (++calls === 1) return "ready"; throw Error("private-path"); },
    launch: async () => { throw Error("unexpected launch"); },
    observe: event => events.push(event)
  });
  assert.equal(await service.ensure(), true);
  now += 10000;
  assert.equal(await service.ensure(), false);
  assert.deepEqual(events, ["verified", "inspect-error"]);
  assert.equal(service.isReady(), false);
  service.close();
});

test("fresh start bypasses TTL and refuses a partial Native stack without launching duplicates", async () => {
  for (const missing of ["native-missing","broker-missing","proof-missing"] as const) {
    let state: NoiCompanionObservation = "ready", launches = 0;
    const service = createNoiCompanionService({verifyInstalled: async()=>true, inspect:async()=>state, launch:async()=>{launches++;}});
    assert.equal(await service.ensure(),true);
    state=missing;
    assert.equal(await service.ensure(true),false);
    assert.equal(service.status().lastObservation,missing);
    assert.equal(service.isReady(),false);
    assert.equal(launches,0);
    state="ready";
    assert.equal(await service.ensure(),true);
    service.close();
  }
});

test("recovery respects startup grace, cooldown, attempt cap and verified recovery",async()=>{
  let now=100000, attempts=0, state:NoiCompanionObservation="native-missing";
  const service=createNoiCompanionService({now:()=>now,verifyInstalled:async()=>true,inspect:async()=>state,
    launch:async()=>{throw Error("duplicate");},recover:async()=>{attempts++;return {exit:Promise.resolve("deferred" as const)};},timeoutMs:12,pollMs:2});
  assert.equal(await service.ensure(),false);
  assert.equal(attempts,0);
  for(const delta of [21000,10000,61000,61000]){
    now+=delta;
    assert.equal(await service.ensure(),false);
  }
  assert.equal(attempts,2);
  state="ready";
  assert.equal(await service.ensure(),true);
  service.close();
});

test("Start queues exactly one fresh inspection after a background sample already in progress", async () => {
  for (const [oldState, nextState] of [["ready", "conflict"], ["native-missing", "ready"]] as const) {
    let sample!: () => void, continueCheck!: () => void, inspections = 0, verifications = 0;
    const started = new Promise<void>(resolve => { sample = resolve; });
    const pending = new Promise<void>(resolve => { continueCheck = resolve; });
    const service = createNoiCompanionService({
      verifyInstalled: async () => { verifications++; return true; },
      inspect: async () => {
        if (++inspections !== 1) return nextState;
        sample();
        await pending;
        return oldState;
      },
      launch: async () => { throw Error("unexpected launch"); }
    });
    const background = service.ensure();
    await started;
    const starts = Array.from({length: 20}, () => service.ensure(true));
    continueCheck();
    assert.equal(await background, oldState === "ready");
    assert.deepEqual(await Promise.all(starts), Array(20).fill(nextState === "ready"));
    assert.equal(inspections, 2);
    assert.equal(verifications, 2);
    assert.equal(service.isReady(), nextState === "ready");
    service.close();
  }
});

test("close cancels a queued fresh check without a new launch or inspection", async () => {
  let checks = 0;
  const service = createNoiCompanionService({
    verifyInstalled: () => { checks++; return new Promise(() => {}); },
    inspect: async () => "absent",
    launch: async () => { throw Error("unexpected launch"); }
  });
  const checksInFlight = [service.ensure(), service.ensure(true), service.ensure(true)];
  service.close();
  assert.deepEqual(await Promise.all(checksInFlight), [false, false, false]);
  assert.equal(checks, 1);
  assert.equal(service.status().phase, "closed");
});

test("confirmed failed launch or recovery requires cooldown and fresh absence before a bounded retry", async () => {
  for (const recovery of [false, true]) {
    let now = 100_000, starts = 0, recoveries = 0;
    let state: NoiCompanionObservation = recovery ? "native-missing" : "absent";
    const fail = () => {
      state = "conflict";
      return { exit: Promise.resolve("failed-absent" as const) };
    };
    const service = createNoiCompanionService({
      verifyInstalled: async () => true, inspect: async () => state,
      now: () => now, pollMs: 1, timeoutMs: 40,
      launch: async () => { starts++; return fail(); },
      recover: async () => { recoveries++; return fail(); }
    });
    if (recovery) {
      assert.equal(await service.ensure(), false);
      now += 20_000;
    }
    assert.equal(await service.ensure(), false);
    assert.equal(starts + recoveries, 1);
    now += (recovery ? 60_000 : 15_000) - 1;
    state = "absent";
    assert.equal(await service.ensure(), false);
    assert.equal(starts + recoveries, 1);
    now++;
    state = "conflict";
    assert.equal(await service.ensure(), false);
    assert.equal(starts + recoveries, 1);
    state = "absent";
    assert.equal(await service.ensure(), false);
    assert.equal(starts + recoveries, 2);
    assert.equal(recoveries, recovery ? 1 : 0);
    now += 120_000;
    state = "absent";
    assert.equal(await service.ensure(), false);
    assert.equal(starts + recoveries, 2);
    state = "ready";
    assert.equal(await service.ensure(), true);
    service.close();
  }
});

test("ambiguous launch or recovery cannot be repeated on a partial or absent stack", async () => {
  for (const recovery of [false, true]) {
    let now = 100_000, attempts = 0;
    let state: NoiCompanionObservation = recovery ? "native-missing" : "absent";
    const effect = async () => { attempts++; state = "conflict"; return {exit: Promise.resolve("unconfirmed" as const)}; };
    const service = createNoiCompanionService({verifyInstalled: async () => true, inspect: async () => state,
      now: () => now, launch: effect, recover: effect, pollMs: 1, timeoutMs: 20});
    if (recovery) {
      assert.equal(await service.ensure(), false);
      now += 20_000;
    }
    assert.equal(await service.ensure(), false);
    state = "native-missing";
    for (let i = 0; i < 2; i++) {
      now += 61_000;
      assert.equal(await service.ensure(), false);
    }
    state = "absent";
    now += 61_000;
    assert.equal(await service.ensure(), false);
    assert.equal(attempts, 1);
    service.close();
  }
});

test("an exit received during inspection requires a newer observation and cannot unlock a later launch", async () => {
  for (const stale of [false, true]) {
    let sendExit!: (value: "failed-absent") => void;
    const exit = new Promise<"failed-absent">(resolve => { sendExit = resolve; });
    let now = 100_000, launches = 0, samples = 0;
    const service = createNoiCompanionService({
      now: () => now, pollMs: 1, verifyInstalled: async () => true,
      inspect: async () => {
        samples++;
        if (samples === 1) return "absent";
        if (stale && samples === 2) return "ready";
        if (stale && samples === 3) return "absent";
        if (samples === (stale ? 4 : 2)) {
          now += 30_000;
          sendExit("failed-absent");
          await Promise.resolve();
          return "absent";
        }
        if (stale && samples === 5) return "absent";
        return "ready";
      },
      launch: async () => {
        launches++;
        if (launches === 1) return { exit };
        return {exit: Promise.resolve("unconfirmed" as const)};
      }
    });
    assert.equal(await service.ensure(), true);
    if (stale) {
      now += 30_000;
      assert.equal(await service.ensure(), true);
    }
    assert.equal(launches, stale ? 2 : 1);
    service.close();
  }
});

test("launcher receipt is bounded and accepts only the dedicated exit of the matching child", async () => {
  for (const [recover, code, signal, expired, expected] of [
    [false, 72, null, false, "failed-absent"], [true, 72, null, false, "failed-absent"],
    [true, 73, null, false, "deferred"], [false, 73, null, false, "unconfirmed"],
    [false, 0, null, false, "unconfirmed"], [false, 1, null, false, "unconfirmed"],
    [true, 72, "SIGTERM", false, "unconfirmed"], [false, 72, null, true, "unconfirmed"]
  ] as const) {
    let expire!: () => void, starts = 0;
    const child = Object.assign(new EventEmitter(), {unref() {}});
    // Run only the exported wrapper, with no real filesystem, launcher, timers or child processes.
    const launch = runInNewContext("(" + launchCompanion.toString() + ")", {
      plain: async () => true, dirname: () => ".", process: {env: {Node_Options: "test", NODE_PATH: "test"}},
      setTimeout(callback: () => void, ms: number) {
        assert.ok(ms > 0 && ms <= 45_000);
        expire = callback;
        return { unref() {} };
      },
      clearTimeout() {},
      spawn(_node: string, args: string[], options: {env: object}) {
        starts++;
        assert.deepEqual([...args], recover ? ["fixture", "--recover"] : ["fixture"]);
        assert.equal(Object.keys(options.env).length, 0);
        queueMicrotask(() => child.emit("spawn"));
        return child;
      }
    }) as typeof launchCompanion;
    await assert.rejects(launch("fixture", recover, AbortSignal.abort()));
    assert.equal(starts, 0);
    const result = await launch("fixture", recover);
    assert.equal(starts, 1);
    if (expired) expire();
    child.emit("exit", code, signal);
    assert.equal(await result.exit, expected);
    assert.equal(child.listenerCount("exit"), 0);
  }
});
