import assert from "node:assert/strict";
import test from "node:test";
import { admitLoginBatchAfterArrangement, verifiedLoginWindowPlacement, placedLoginProfileNames,
  reconcileProfileStartDispatchWithHelper, releasePlacedLoginProfile, attachLoginJobAbort,
  resolveLoginPlacementNames } from "./core/chatgptLoginBatchService.js";
import { runWorkerPool } from "./core/workerPool.js";
import { ProfileStartClickError, type ProfileStartDispatch } from "./gologin/profileRuntime.js";
import type { WorkerPoolItemResult } from "./core/workerPool.js";
import type { WindowProfilePlacementResult } from "./core/windowArrangerService.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("login batch abort synchronously clears only jobs registered by this batch", () => {
  const controller = new AbortController(), registered = new Set<string>(), cleared: string[] = [];
  const detach = attachLoginJobAbort(controller.signal, nonce => cleared.push(nonce), registered);
  registered.add("job-a"); registered.add("job-b");
  controller.abort();
  assert.deepEqual(cleared, ["job-a", "job-b"]);
  detach();
  const already = new AbortController(); already.abort();
  assert.throws(() => attachLoginJobAbort(already.signal, nonce => cleared.push(nonce), new Set()));
  assert.deepEqual(cleared, ["job-a", "job-b"]);
});

test("detaching login abort leaves retained jobs untouched by later cancellation", () => {
  const controller = new AbortController(), cleared: string[] = [];
  const detach = attachLoginJobAbort(controller.signal, nonce => cleared.push(nonce), new Set(["job-a"]));
  detach(); controller.abort();
  assert.deepEqual(cleared, []);
});

test("continuous Auto Create placement includes existing owned windows and the new login profile", () => {
  assert.deepEqual(resolveLoginPlacementNames(["new-profile"], ["existing-1", "existing-2", "new-profile"]),
    ["existing-1", "existing-2", "new-profile"]);
  assert.throws(() => resolveLoginPlacementNames(["new-profile"], ["existing-1"]), /include every login profile/);
  assert.throws(() => resolveLoginPlacementNames(["new-profile"], ["new-profile", "new-profile"]), /unique/);
});

test("all six parallel login workers wait until window arrangement is verified", async () => {
  const placement = deferred<void>();
  const jobs = Array.from({ length: 6 }, () => deferred<string>());
  const admitted: number[] = [];
  let arrangements = 0;
  const completed = admitLoginBatchAfterArrangement({
    arrange: async () => { arrangements += 1; await placement.promise; },
    admit: () => runWorkerPool({ items: jobs, maxParallel: 6, worker: async (job, index) => {
      admitted.push(index);
      return job.promise;
    } })
  });
  await flush();
  assert.equal(arrangements, 1);
  assert.deepEqual(admitted, [], "no worker can start while placement is pending");
  placement.resolve();
  await flush();
  assert.deepEqual(admitted, [0, 1, 2, 3, 4, 5], "placement must not serialize login workers");
  jobs.forEach((job, index) => job.resolve(`login-${index}`));
  const results = await completed;
  assert.equal(arrangements, 1);
  assert.deepEqual(results.map((result) => result.value), jobs.map((_, index) => `login-${index}`));
});

test("arrangement failure prevents every login admission", async () => {
  const failure = new Error("only five of six windows verified");
  let admitted = 0;
  await assert.rejects(admitLoginBatchAfterArrangement({
    arrange: async () => { throw failure; },
    admit: async () => { admitted += 1; }
  }), (error) => error === failure);
  assert.equal(admitted, 0);
});

test("cancellation before arrangement skips both placement and login admission", async () => {
  const controller = new AbortController();
  controller.abort();
  let actions = 0;
  await assert.rejects(admitLoginBatchAfterArrangement({ signal: controller.signal,
    arrange: async () => { actions += 1; }, admit: async () => { actions += 1; }
  }), { name: "AbortError" });
  assert.equal(actions, 0);
});

test("cancellation during placement prevents credential and worker admission", async () => {
  const controller = new AbortController();
  let admitted = 0;
  await assert.rejects(admitLoginBatchAfterArrangement({ signal: controller.signal,
    arrange: async () => { controller.abort(); }, admit: async () => { admitted += 1; }
  }), { name: "AbortError" });
  assert.equal(admitted, 0);
});

test("disabled arrangement admits parallel workers immediately", async () => {
  const result = await admitLoginBatchAfterArrangement({ admit: async () => "admitted" });
  assert.equal(result, "admitted");
});

function placement(names: string[], ok = true): WindowProfilePlacementResult {
  return { ok, elapsedMs: 20, stableForMs: 750,
    slots: names.map((profileName, index) => ({ profileName, index, placed: true,
      left: index * 400, top: 0, width: 400, height: 600 })) };
}

test("one missing window isolates only that profile while eight verified windows remain eligible", () => {
  const names = Array.from({length:9},(_,i)=>`profile-${7048+i}`);
  const result = placement(names, false);
  result.slots[7]!.placed = false;
  const eligible = placedLoginProfileNames(result,names);
  assert.equal(eligible.size,8);
  assert.equal(eligible.has("profile-7055"),false);
  assert.equal(eligible.has("profile-7048"),true);
  assert.throws(()=>placedLoginProfileNames(placement([...names.slice(1),names[1]!]),names));
  assert.throws(()=>placedLoginProfileNames(placement([...names.slice(1),"unrelated"]),names));
});

test("a lost launch hold never throws across admitted siblings", () => {
  const names = ["good-first", "expired", "throws", "good-last", "missing"];
  const placed = new Set(names.slice(0,4));
  const released: string[] = [];
  const outcomes = names.map(name => releasePlacedLoginProfile(name,name,placed,nonce=>{
    if(nonce === "throws") throw new Error("bridge state changed");
    if(nonce === "expired") return false;
    released.push(nonce); return true;
  }));
  assert.deepEqual(released,["good-first","good-last"]);
  assert.deepEqual(outcomes.map(Boolean),[false,true,true,false,true]);
});

test("placement requires successful verification of every exact profile, once", () => {
  const names = ["profile-6909", "profile-6910", "profile-6911"];
  assert.equal(verifiedLoginWindowPlacement(placement(names), names), true);
  assert.equal(verifiedLoginWindowPlacement(placement([...names].reverse()), names), true);
  assert.equal(verifiedLoginWindowPlacement(placement(names, false), names), false);
  assert.equal(verifiedLoginWindowPlacement(placement(names.slice(1)), names), false);
  assert.equal(verifiedLoginWindowPlacement(placement([...names, "other"]), names), false);
  assert.equal(verifiedLoginWindowPlacement(placement([names[0]!, names[0]!, names[2]!]), names), false);
  assert.equal(verifiedLoginWindowPlacement(placement([names[0]!, names[1]!, "other"]), names), false);
  const partial = placement(names);
  partial.slots[1]!.placed = false;
  assert.equal(verifiedLoginWindowPlacement(partial, names), false);
});

test("a twelve-profile batch admits helper-confirmed ambiguous Run clicks after exact placement", async () => {
  const profiles = Array.from({ length: 12 }, (_, index) => `profile-${8342 + index}`);
  const ids = profiles.map((_, index) => `${index + 1}`.padStart(24, "0"));
  const nonces = profiles.map((_, index) => `nonce-${index}`);
  const ambiguous = new Set([1, 8, 10]);
  const dispatches: WorkerPoolItemResult<ProfileStartDispatch>[] = profiles.map((profile, index) =>
    ambiguous.has(index)
      ? { index, status: "rejected", reason: new ProfileStartClickError(ids[index]!, profile, new Error("Run click timed out")) }
      : { index, status: "fulfilled", value: { profile, profileId: ids[index], status: "requested" } });
  const helperConfirmed = new Set([...ambiguous].map(index => nonces[index]!));
  const reconciled = await Promise.all(dispatches.map((result, index) => reconcileProfileStartDispatchWithHelper({
    result, profile: profiles[index]!, profileId: ids[index],
    isHelperReady: () => helperConfirmed.has(nonces[index]!), waitForHelper: async () => false
  })));
  assert.ok(reconciled.every(item => item.result.status === "fulfilled" && item.result.value?.status !== "unavailable"));
  assert.equal(reconciled.filter(item => item.reason === "helper_confirmed").length, 3);

  const registered = new Set(nonces);
  const admitted = new Set<string>();
  await admitLoginBatchAfterArrangement({
    arrange: async () => assert.equal(verifiedLoginWindowPlacement(placement(profiles), profiles), true),
    admit: async () => {
      const placed = placedLoginProfileNames(placement(profiles), profiles);
      profiles.forEach((profile, index) => {
        const error = releasePlacedLoginProfile(profile, nonces[index]!, placed, nonce => {
          if (!registered.has(nonce)) return false;
          admitted.add(nonce);
          return true;
        });
        assert.equal(error, undefined);
      });
    }
  });
  assert.equal(admitted.size, 12);
});

import { createLoginAdmissionResultWaiter } from "./core/chatgptLoginBatchService.js";

function resultWaiterFixture(timeoutMs = 60 * 60_000) {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { deadline: number; callback: () => void }>();
  const listeners = new Set<(event: { terminal: boolean; result: string }) => void>();
  const controller = new AbortController();
  const waiter = createLoginAdmissionResultWaiter({ timeoutMs, signal: controller.signal,
    predicate: (event: { terminal: boolean; result: string }) => event.terminal,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    scheduleTimeout: (callback, delay) => {
      const id = ++nextId;
      timers.set(id, { deadline: now + delay, callback });
      return () => { timers.delete(id); };
    }
  });
  return { waiter, controller, timers, listeners,
    advance: (elapsed: number) => {
      now += elapsed;
      for (const timer of [...timers.values()]) if (timer.deadline <= now) timer.callback();
    },
    emit: (event: { terminal: boolean; result: string }) => {
      for (const listener of [...listeners]) listener(event);
    }
  };
}

test("full terminal login deadline starts at admission after startup and arrangement", async () => {
  const fixture = resultWaiterFixture();
  fixture.advance(240_000 + 90_000);
  assert.equal(fixture.timers.size, 0, "startup and arrangement must consume no login-result budget");
  fixture.waiter.admit();
  assert.equal(fixture.timers.size, 1);
  fixture.advance(59 * 60_000);
  assert.equal(fixture.listeners.size, 1, "terminal listener survives the old registration-relative deadline");
  fixture.waiter.admit();
  assert.equal(fixture.timers.size, 1, "duplicate admission cannot extend the deadline");
  const rejected = assert.rejects(fixture.waiter.promise, /after login admission/);
  fixture.advance(60_000);
  await rejected;
  assert.equal(fixture.listeners.size, 0);
  assert.equal(fixture.timers.size, 0);
});

test("terminal startup errors are captured before login admission without arming a timer", async () => {
  const fixture = resultWaiterFixture();
  fixture.emit({ terminal: false, result: "presence" });
  assert.equal(fixture.listeners.size, 1);
  fixture.emit({ terminal: true, result: "extension_not_reloaded" });
  assert.deepEqual(await fixture.waiter.promise, { terminal: true, result: "extension_not_reloaded" });
  fixture.waiter.admit();
  assert.equal(fixture.timers.size, 0);
  assert.equal(fixture.listeners.size, 0);
});

test("terminal login success removes its admitted timer and listener", async () => {
  const fixture = resultWaiterFixture();
  fixture.waiter.admit();
  fixture.emit({ terminal: true, result: "login_success" });
  assert.equal((await fixture.waiter.promise).result, "login_success");
  assert.equal(fixture.timers.size, 0);
  assert.equal(fixture.listeners.size, 0);
});

for (const admitted of [false, true]) test(`abort cleans terminal result waiter before/after admission: ${admitted}`, async () => {
  const fixture = resultWaiterFixture();
  if (admitted) fixture.waiter.admit();
  const rejected = assert.rejects(fixture.waiter.promise, { name: "AbortError" });
  fixture.controller.abort();
  await rejected;
  fixture.waiter.admit();
  assert.equal(fixture.listeners.size, 0);
  assert.equal(fixture.timers.size, 0);
});
