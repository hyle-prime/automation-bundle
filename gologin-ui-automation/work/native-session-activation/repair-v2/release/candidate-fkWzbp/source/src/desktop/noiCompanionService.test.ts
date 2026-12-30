import assert from "node:assert/strict";
import test from "node:test";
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
    launch:async()=>{throw Error("duplicate");},recover:async()=>{attempts++;},timeoutMs:12,pollMs:2});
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
