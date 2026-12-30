import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoCreateSupervisor } from './autoCreateSupervisor.js';
import { AutoCreateProxyPool } from './autoCreateProxyPool.js';
import { emptyAutoCreateRegistry } from './autoCreateRegistry.js';
import type { AutoCreateWorkflowLease } from './autoCreateControlStore.js';

const profileId = 'a'.repeat(24), operationId = 'old-op', leaseId = 'old-lease';
function fixture(options: { physical?: 'stopped' | 'running' | 'unknown'; closedObserved?: boolean; pending?: boolean; failArchive?: boolean; failSave?: boolean; afterArchive?: () => void; probe?: () => Promise<'stopped' | 'running' | 'unknown'> } = {}) {
  let physical = options.physical ?? 'stopped', creates = 0, stops = 0;
  const now = new Date().toISOString(); let saved = emptyAutoCreateRegistry();
  saved.mode = 'stopped'; saved.generation = 5;
  saved.slots = [{ slot: 1, operationId, ownerGeneration: 4, ownerRevision: 2, networkMode: 'noi', noiStage: 'LOGIN_DISPATCHED', noiRequestId: '11111111-1111-4111-8111-111111111111', profileId, profileName: 'profile-fixture', state: options.closedObserved ? 'CLOSE_OBSERVED' : 'WORKFLOW_ACTIVE', accountState: 'consumed_success', workflowLeaseState: 'active', workflowLeaseId: leaseId, workflowLeaseRevision: 1, completionReceiptId: 'login-receipt', lastCompletionEventId: 'login-event', loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let lease: AutoCreateWorkflowLease = { leaseId, owner: {generation:4, operationId}, profileId, revision:1, state:'active', startedAt:now, updatedAt:now, lastHeartbeatAt:now };
  const history: unknown[] = [];
  const supervisor = new AutoCreateSupervisor({ freshStartOnStart:true, maxParallelSlotPipelines:1,
    async archivePreviousRun(registry) { if(options.failArchive) throw Error('archive failed'); history.push(structuredClone(registry)); options.afterArchive?.(); },
    proxyPool: new AutoCreateProxyPool({async fetchCandidates(){return ['192.0.2.1:8000'];},async probe(){return 1;}}),
    async createProfile(){creates++;throw Error('not run in test');}, async retryProfile(){throw Error('unexpected');},
    async inspectProfile(){return 'running';}, async inspectPhysicalProfile(){return options.probe ? options.probe() : physical;},
    async healthCheck(){return 1;}, async rotateRunningProfile(){}, async stopOwnedProfile(){stops++;}, async deleteProfileCache(){},
    async loadRegistry(){return structuredClone(saved);}, async saveRegistry(value){if(options.failSave && value.detachedNoiOwners?.length) throw Error('save failed'); saved=structuredClone(value);return structuredClone(value);},
    controlStore:{async ensureCommitted(){},async pendingCompletions(){return options.pending?[{owner:{operationId,generation:4},status:'retryable'}]:[];},
      async readWorkflowLease(){return structuredClone(lease);},async recordWorkflowLease(next:AutoCreateWorkflowLease){lease=structuredClone(next);return structuredClone(next);},async acceptCompletion(v:unknown){return v;},async markCompletion(){} } as any,
    schedule(){return 1;},clearSchedule(){} });
  return {supervisor, history, get saved(){return saved;},get lease(){return lease;},get creates(){return creates;},get stops(){return stops;}, setPhysical(value:typeof physical){physical=value;}};
}
const input = 'new@example.invalid\tfixture-password\tJBSWY3DPEHPK3PXP';

test('fresh Start detaches absent old workflow without changing its durable lease', async()=>{
  const f=fixture(); const snapshot=await f.supervisor.start({accountsText:input});
  assert.equal(snapshot.reservedSlots,0); assert.equal(f.saved.slots.length,0);
  assert.equal(f.saved.detachedNoiOwners?.[0]?.operationId,operationId); assert.equal(f.lease.state,'active');
  assert.equal(f.history.length,1); assert.equal(f.stops,0);
});
test('restart during closed-observation grace can detach an absent workflow',async()=>{
  const f=fixture({closedObserved:true}); await f.supervisor.start({accountsText:input});
  assert.equal(f.saved.slots.length,0); assert.equal(f.saved.detachedNoiOwners?.[0]?.state,'CLOSE_OBSERVED');
  assert.equal(f.lease.state,'active');
});
test('late terminal receipt is retained for detached identity without stopping a new profile',async()=>{
  const f=fixture();await f.supervisor.start({accountsText:input});
  assert.equal(await f.supervisor.recordWorkflowEvent({kind:'TERMINAL_SUCCESS',generation:4,operationId,profileId,workflowLeaseId:leaseId,revision:2,receiptId:'late'}),true);
  assert.equal(f.saved.detachedNoiOwners?.[0]?.workflowLeaseState,'terminal_success');assert.equal(f.lease.terminalReceiptId,'late');
  assert.equal(await f.supervisor.queueWorkflowCleanup(profileId,operationId,leaseId),true);assert.equal(f.stops,0);
});
for(const physical of ['running','unknown'] as const) test(`${physical} prior browser remains protected`,async()=>{
  const f=fixture({physical}); await assert.rejects(f.supervisor.start({accountsText:input}),/AC_START_NOI_RECONCILE/);assert.equal(f.history.length,0);
});
test('pending retryable completion prevents detaching old workflow',async()=>{
  const f=fixture({pending:true});await assert.rejects(f.supervisor.start({accountsText:input}),/AC_START_NOI_RECONCILE/);assert.equal(f.history.length,0);
});
test('browser returning before final probe blocks detachment',async()=>{
  let count=0;const f=fixture({probe:async()=>++count===1?'stopped':'running'});await assert.rejects(f.supervisor.start({accountsText:input}),/AC_START_NOI_RECONCILE/);assert.equal(f.history.length,0);
});
test('a completion arriving during archive is retained and blocks Start',async()=>{
  const opts: { pending?: boolean; afterArchive?: () => void } = {};
  opts.afterArchive = () => { opts.pending = true; };
  const f=fixture(opts); await assert.rejects(f.supervisor.start({accountsText:input}),/AC_START_NOI_RECONCILE/);
  assert.equal(f.saved.slots[0]?.operationId,operationId); assert.equal(f.lease.state,'active');
});
test('restart reconciliation repairs detached owner after durable terminal write and failed registry save',async()=>{
  const opts: { failSave?: boolean } = {}; const f=fixture(opts); await f.supervisor.start({accountsText:input});
  opts.failSave=true;
  await assert.rejects(f.supervisor.recordWorkflowEvent({kind:'TERMINAL_SUCCESS',generation:4,operationId,profileId,workflowLeaseId:leaseId,revision:2,receiptId:'late'}));
  assert.equal(f.lease.state,'terminal_success'); opts.failSave=false;
  await f.supervisor.status();
  assert.equal(f.saved.detachedNoiOwners?.[0]?.workflowLeaseState,'terminal_success');
  assert.equal(f.saved.detachedNoiOwners?.[0]?.workflowLeaseRevision,2);
});
for(const name of ['failArchive','failSave'] as const) test(`${name} keeps prior owner intact`,async()=>{
  const f=fixture({[name]:true});await assert.rejects(f.supervisor.start({accountsText:input}),/AC_START_STATE_WRITE/);assert.equal(f.saved.slots[0]?.operationId,operationId);assert.equal(f.lease.state,'active');
});
test('a detached browser reopened before admission blocks creating a new one',async()=>{
  const f=fixture();await f.supervisor.start({accountsText:input}); f.setPhysical('running');await f.supervisor.tick();assert.equal(f.creates,0);
});

for (const afterArchive of [false, true]) test(`fresh Start requires Native release, afterArchive=${afterArchive}`, async () => {
  const f = fixture();
  f.supervisor["dependencies"].confirmNoiSessionReleased = async () => afterArchive && f.history.length === 0;
  await assert.rejects(f.supervisor.start({accountsText:input}), /AC_START_NOI_RECONCILE/);
  assert.equal(f.saved.slots[0]?.operationId, operationId);
  assert.equal(f.saved.detachedNoiOwners?.length ?? 0, 0);
  assert.equal(f.history.length, afterArchive ? 1 : 0);
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
  f.supervisor["dependencies"].confirmNoiSessionReleased = async () => true;
  await f.supervisor.start({accountsText:input});
  assert.equal(f.saved.slots.length, 0);
  assert.equal(f.saved.detachedNoiOwners?.[0]?.operationId, operationId);
});

test("a detached owner with a subsequent Native admission prevents new reservations", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: input });
  let checks = 0;
  f.supervisor["dependencies"].confirmNoiSessionReleased = async () => { checks++; return false; };
  await f.supervisor.tick();
  assert.ok(checks > 0);
  assert.equal(f.saved.slots.length, 0);
  assert.equal(f.saved.detachedNoiOwners?.[0]?.operationId, operationId);
  assert.equal(f.creates, 0);
});


test("fresh Start rejects a new Nối owner written concurrently during archive verification", async () => {
  const f = fixture();
  const supervisor = f.supervisor;
  supervisor["dependencies"].confirmNoiSessionReleased = async () => {
    if (f.history.length) {
      await supervisor["withStateWriter"](async () => {
        const registry = supervisor["registry"]!;
        registry.slots.push({ ...registry.slots[0], slot: 2, operationId: "new-owner", profileId: "b".repeat(24) });
        // Production's in-memory save may return the same registry instance.
        await supervisor["dependencies"].saveRegistry!(registry, "new-owner");
      });
    }
    return true;
  };
  await assert.rejects(supervisor.start({accountsText:input}), /AC_START_NOI_RECONCILE/);
  assert.deepEqual(f.saved.slots.map(row => row.operationId), [operationId, "new-owner"]);
  assert.equal(f.stops, 0);
});

test("fresh Start rechecks the durable inbox after Native I/O following the archive", async () => {
  const opts = { pending: false };
  const f = fixture(opts);
  f.supervisor["dependencies"].confirmNoiSessionReleased = async () => {
    if (f.history.length) opts.pending = true;
    return true;
  };
  await assert.rejects(f.supervisor.start({accountsText:input}), /AC_START_NOI_RECONCILE/);
  assert.equal(f.saved.slots[0]?.operationId, operationId);
  assert.equal(f.stops, 0);
});

test("detached admission reports the old owner's conflict, elapsed time and recovery without exposing identity",async()=>{
  const f=fixture();
  const sup=f.supervisor;
  let now=1_900_000_000_000;
  const events: import("../utils/autoCreateDiagnostics.js").AutoCreateDiagnostic[]=[];
  const deps=sup["dependencies"];
  const original=deps.inspectPhysicalProfile!;
  await sup.start({accountsText:input});
  const old=structuredClone(f.saved.detachedNoiOwners![0]);
  let reason="IDENTITY_CONFLICT";
  deps.inspectPhysicalProfile=async(_slot,_signal,report)=>{report?.(reason);return "unknown";};
  deps.writeDiagnostic=async event=>{events.push(event);};
  const originalNow=sup["now"];
  Object.defineProperty(sup,"now",{value:()=>now,configurable:true});
  try {
    await sup.tick();
    assert.deepEqual(sup.snapshot().admissionHold,{slot:1,reason:"IDENTITY_CONFLICT",blockedForSeconds:0});
    now+=16000;
    await sup.tick();
    assert.deepEqual(sup.snapshot().admissionHold,{slot:1,reason:"IDENTITY_CONFLICT",blockedForSeconds:16});
    assert.equal(events.filter(row=>row.eventCode==="SLOT_RETAINED" && row.stage==="admission" && row.reasonCode===reason && row.operationId===operationId && row.generation===4).length,1);
    reason="sensitive-data-never-expose";
    await sup.tick();
    assert.equal(sup.snapshot().admissionHold?.reason,"UNCONFIRMED");
    assert.doesNotMatch(JSON.stringify([sup.snapshot(),events]),/sensitive-data-never-expose/);
    deps.inspectPhysicalProfile=async()=>"running";
    await sup.tick();
    assert.equal(sup.snapshot().admissionHold?.reason,"PROCESS_PRESENT");
    deps.inspectPhysicalProfile=original;
    deps.confirmNoiSessionReleased=async()=>false;
    await sup.tick();
    assert.equal(sup.snapshot().admissionHold?.reason,"NATIVE_UNCONFIRMED");
    assert.equal(f.creates,0);
    assert.equal(f.stops,0);
    assert.deepEqual(f.saved.detachedNoiOwners![0],old);
    deps.confirmNoiSessionReleased=async()=>true;
    await sup.tick();
    assert.equal(sup.snapshot().admissionHold,undefined);
    assert.ok(events.some(row=>row.eventCode==="ADMISSION_RESUMED" && row.operationId===operationId && row.generation===4));
    assert.equal(f.stops,0);
  } finally {Object.defineProperty(sup,"now",{value:originalNow});}
});
test("detached hold is suppressed on pause",async()=>{
  const f=fixture();
  const sup=f.supervisor;
  await sup.start({accountsText:input});
  f.setPhysical("unknown");await sup.tick();
  assert.ok(sup.snapshot().admissionHold);
  await sup.pause();assert.equal(sup.snapshot().admissionHold,undefined);
  assert.equal(f.stops,0);assert.equal(f.creates,0);
});
test("a detached probe returning after the owner changed cannot block a successor or grant a reservation",async()=>{
  const f=fixture(),sup=f.supervisor;
  await sup.start({accountsText:input});
  sup["dependencies"].inspectPhysicalProfile=async(_slot,_signal,report)=>{
    sup["registry"]!.detachedNoiOwners![0].operationId="successor";
    report?.("IDENTITY_CONFLICT");
    return "unknown";
  };
  // One tick may legitimately issue a second, fresh probe after reconciliation.
  const generation = sup.snapshot().generation;
  assert.equal(await sup["admitOneVacancy"](new AbortController().signal, generation), false);
  assert.equal(sup.snapshot().admissionHold,undefined);
  assert.equal(f.creates,0);assert.equal(f.stops,0);
  await sup.tick();
  assert.equal(sup.snapshot().admissionHold?.reason,"IDENTITY_CONFLICT");
  assert.equal(f.creates,0);assert.equal(f.stops,0);
});

test("only detached admission may resolve a verified PID reuse, with an independent Native receipt",async()=>{
  const f=fixture(),sup=f.supervisor,deps=sup["dependencies"];
  await sup.start({accountsText:input});
  const old=structuredClone(f.saved.detachedNoiOwners![0]);
  let reuse=0, native=0, released=false;
  deps.inspectPhysicalProfile=async(_owner,_signal,report)=>{report?.("IDENTITY_CONFLICT");return "unknown";};
  deps.confirmDetachedPidReuse=async owner=>{assert.deepEqual(owner,old);reuse++;return true;};
  deps.confirmNoiSessionReleased=async()=>{native++;return released;};
  assert.equal(await sup["observeNoiRelease"](old,new AbortController().signal),undefined);
  assert.equal(reuse,0);
  await sup.tick();
  assert.ok(reuse>0 && native>0);
  assert.equal(sup.snapshot().admissionHold?.reason,"NATIVE_UNCONFIRMED");
  assert.equal(f.creates,0);
  released=true;
  await sup.tick();
  assert.equal(sup.snapshot().admissionHold,undefined);
  assert.ok(f.creates>0);
  assert.equal(f.stops,0);
  assert.deepEqual(f.saved.detachedNoiOwners![0],old);
  assert.equal(f.lease.state,"active");
});
test("detached PID checks cannot skip Native release or accept a stale owner",async()=>{
  for (const variant of ["missing-native","reassigned","aborted","other-error","unconfirmed"]) {
    const f=fixture(),sup=f.supervisor,deps=sup["dependencies"];
    await sup.start({accountsText:input});
    const ctl=new AbortController();
    deps.inspectPhysicalProfile=async(_owner,_signal,report)=>{report?.(variant==="other-error"?"TIMEOUT":"IDENTITY_CONFLICT");return "unknown";};
    if (variant!=="missing-native") deps.confirmNoiSessionReleased=async()=>true;
    let probes=0;
    deps.confirmDetachedPidReuse=async()=>{
      probes++;
      if (variant==="reassigned") sup["registry"]!.detachedNoiOwners![0].ownerRevision=1234;
      if (variant==="aborted") ctl.abort();
      return variant!=="unconfirmed";
    };
    assert.equal(await sup["admitOneVacancy"](ctl.signal,sup.snapshot().generation),false);
    assert.equal(probes,["missing-native","other-error"].includes(variant)?0:1);
    assert.equal(f.creates,0);
    assert.equal(f.stops,0);
    assert.equal(f.saved.slots.length,0);
  }
});


test("multiple detached owners require a fresh inventory and independent concurrent Native receipts",async()=>{
  const f=fixture(),sup=f.supervisor,deps=sup["dependencies"];
  await sup.start({accountsText:input});
  const owners=sup["registry"]!.detachedNoiOwners!;
  owners.push({...owners[0]!,operationId:"22222222-2222-4222-8222-222222222222", profileId:"b".repeat(24),slot:2});
  let scans=0, probes=0, active=0, peak=0;
  deps.inspectDetachedProfiles=async slots=>{
    scans++;
    return new Map(slots.slice(0,scans===1?1:2).map(s=>[s.operationId,{state:"stopped" as const}]));
  };
  deps.confirmNoiSessionReleased=async owner=>{
    probes++;peak=Math.max(peak,++active);await Promise.resolve();active--;
    return owner.slot!==2;
  };
  const admit=()=>sup["admitOneVacancy"](new AbortController().signal,sup.snapshot().generation);
  assert.equal(await admit(),false);
  assert.equal(sup.snapshot().admissionHold?.reason,"UNCONFIRMED");
  assert.equal(await admit(),false);
  assert.equal(sup.snapshot().admissionHold?.reason,"NATIVE_UNCONFIRMED");
  assert.deepEqual([scans,probes,peak,f.creates,f.stops],[2,3,2,0,0]);
});
