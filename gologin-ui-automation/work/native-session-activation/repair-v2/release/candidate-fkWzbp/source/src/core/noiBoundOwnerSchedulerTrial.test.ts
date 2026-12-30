import test from "node:test";
import assert from "node:assert/strict";
import { createNoiBootstrapWiringTrial } from "./noiBootstrapWiringTrial.js";
import { createNoiBoundOwnerSchedulerTrial } from "./noiBoundOwnerSchedulerTrial.js";
import { runFreshNoiPipeline, type NoiPipelineAdapter } from "./autoCreateNoiPipeline.js";
import type { NoiBoundChannel } from "./autoCreateNoiPipeline.js";

const profileId = "a".repeat(24), nonce = "b".repeat(48), attempt = "c".repeat(48);
const owner = { operationId: "op", generation: 1, slot: 1 }, profile = { profileId, name: "profile" };
const requestId = "01234567-89ab-4cde-8fab-0123456789ab";
const claim = { nonce, attemptId: attempt, tabId: 7, documentId: "doc" };
const helperSession = { clientId: "e".repeat(32), hello: "04" + "f".repeat(128) };
function setup(timeout = 5000) {
  const bridge = { profileId, nonce, bootstrapAttemptId: attempt, tabId: 7, documentId: "doc", revision: 1 };
  const row = { profileId, operationId: owner.operationId, generation: owner.generation, ownerRevision: 1 };
  const wiring = createNoiBootstrapWiringTrial({ bridgeSnapshot: () => [bridge], registrySnapshot: () => [row], async verifyRoute() { return false; } });
  return createNoiBoundOwnerSchedulerTrial(wiring, timeout);
}
test("pipeline dispatches only inside authenticated observation and ignores duplicate", async () => {
  const scheduler = setup(), controller = new AbortController(), steps: string[] = [];
  let waiting!: () => void; const registered = new Promise<void>(r => { waiting = r; });
  const adapter: NoiPipelineAdapter = {
    async persist(c) { steps.push(c.stage); return true; }, async canDispatch() { return true; },
    async createDirect() { return profile; }, async bindProfile() { steps.push("bind"); return true; },
    async withBoundOwner(o,p,s,callback) { waiting(); return scheduler.withBoundOwner(o,p,s,callback); },
    async requestProxy(_o,_p,id) { assert.equal(id,requestId); steps.push("proxy"); return "APPLIED"; },
    async verifyConnectivity() { return false; }, async beginLogin() { steps.push("login"); return true; }
  };
  const pipeline = runFreshNoiPipeline(owner, requestId, adapter, controller.signal);
  await registered;
  const wrong = { profileId, operationId: "other", generation: 1, claim, helperSession, async command() { return "UNKNOWN"; }, signal: controller.signal, async verifyPeerAndDocument() { return true; } };
  await scheduler.onObservation(wrong);
  const observation = { ...wrong, operationId: "op" };
  await Promise.all([scheduler.onObservation(observation), scheduler.onObservation(observation)]);
  assert.equal((await pipeline).state,"RECONCILE_REQUIRED");
  assert.equal(steps.filter(x => x === "proxy").length,1); assert.ok(!steps.includes("login"));
});
test("timeout revokes callback signal and a late native observation cannot dispatch", async () => {
  const scheduler = setup(15), controller = new AbortController(); let release!: () => void;
  const gate = new Promise<void>(r => { release = r; }); let effects = 0;
  const task = scheduler.withBoundOwner(owner, profile, controller.signal, async signal => {
    await gate; if (!signal.aborted) effects++; return true;
  });
  const obs = scheduler.onObservation({ profileId, operationId: "op", generation: 1, claim, helperSession, async command() { return "UNKNOWN"; },
    signal: controller.signal, async verifyPeerAndDocument() { return true; } });
  assert.equal(await task,undefined); release(); await obs; assert.equal(effects,0);
});
test("command channel rejects another profile and expires with native scope", async () => {
  const scheduler = setup(), controller = new AbortController(); let sent = 0, channel: NoiBoundChannel | undefined;
  const task = scheduler.withBoundOwner(owner, profile, controller.signal, async (signal, liveChannel) => {
    channel = liveChannel; assert.equal(await liveChannel.command({},signal), "ACCEPTED"); return true;
  });
  const frame = { profileId: "d".repeat(24), operationId: "op", generation: 1, claim, helperSession,
    signal: controller.signal, async command() { sent++; return "ACCEPTED"; }, async verifyPeerAndDocument() { return true; } };
  await scheduler.onObservation(frame); assert.equal(sent,0);
  await scheduler.onObservation({ ...frame, profileId }); assert.equal(await task,true); assert.equal(sent,1);
  assert.ok(channel); assert.equal(await channel.command({},controller.signal),"UNKNOWN"); assert.equal(sent,1);
});
test("navigation channel does not send while current route is unverified", async () => {
  const scheduler = setup(), controller = new AbortController(); let navigations = 0;
  const task = scheduler.withBoundOwner(owner, profile, controller.signal, async (signal, channel) => {
    assert.ok(channel.navigate); return channel.navigate({}, signal);
  });
  await scheduler.onObservation({ profileId, operationId: "op", generation: 1, claim, helperSession,
    signal: controller.signal, async command() { return "UNKNOWN"; },
    async navigate() { navigations++; return "DISPATCHED"; }, async verifyPeerAndDocument() { return true; } });
  assert.equal(await task, "UNKNOWN"); assert.equal(navigations,0);
});
test("owner bind channel is valid only during the paired native scope", async () => {
  const scheduler = setup(), controller = new AbortController(); let bound = 0, channel: NoiBoundChannel | undefined;
  const task = scheduler.withBoundOwner(owner, profile, controller.signal, async (signal, value) => {
    channel = value; assert.ok(value.ownerBind); return value.ownerBind({}, signal);
  });
  await scheduler.onObservation({ profileId, operationId: "op", generation: 1, claim, helperSession,
    signal: controller.signal, async command() { return "UNKNOWN"; }, async ownerBind() { bound++; return "ACCEPTED"; },
    async verifyPeerAndDocument() { return true; } });
  assert.equal(await task, "ACCEPTED"); assert.equal(bound,1); assert.ok(channel?.ownerBind);
  assert.equal(await channel.ownerBind({},controller.signal),"UNKNOWN"); assert.equal(bound,1);
});

test('scope handler suppresses a proof when registry revision changes during signing',async()=>{
 const bridge={profileId,nonce,bootstrapAttemptId:attempt,tabId:7,documentId:'doc',revision:1};
 const row={profileId,operationId:'op',generation:1,ownerRevision:7};
 const wiring=createNoiBootstrapWiringTrial({bridgeSnapshot:()=>[bridge],registrySnapshot:()=>[row],async verifyRoute(){return false;}});
 const scheduler=createNoiBoundOwnerSchedulerTrial(wiring),controller=new AbortController();
 let handler:((id:string,signal:AbortSignal)=>Promise<Record<string,unknown>|null>)|undefined,effects=0;
 const task=scheduler.withBoundOwner(owner,profile,controller.signal,async(signal,channel)=>{
  assert.equal(channel.ownerRevision,7);assert.ok(channel.registerScopeHandler);
  channel.registerScopeHandler(async()=>{row.ownerRevision++;return {signature:'fixture'};});
  assert.equal(await handler!('1'.repeat(32),signal),null);
  assert.equal(await channel.command({},signal),'UNKNOWN');
  assert.throws(()=>channel.registerScopeHandler!(()=>Promise.resolve(null)));
  return true;
 });
 await scheduler.onObservation({profileId,operationId:'op',generation:1,claim,helperSession,signal:controller.signal,
  async verifyPeerAndDocument(){return true;},async command(){effects++;return 'ACCEPTED';},registerScopeHandler(fn){handler=fn;}});
 assert.equal(await task,true);assert.equal(effects,0);
});
