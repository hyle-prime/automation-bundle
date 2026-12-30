import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoCreateSupervisor, AUTO_CREATE_SLOT_MAX_AGE_MS } from './autoCreateSupervisor.js';
import { AutoCreateProxyPool } from './autoCreateProxyPool.js';
import { emptyAutoCreateRegistry } from './autoCreateRegistry.js';

function fixture(active = false, withStore = false) {
  let now=2_000_000, physical: 'running'|'stopped'|'unknown'='running', stops=0, failRelease=false, pending=false;
  let registry=emptyAutoCreateRegistry(); registry.mode='running';registry.generation=2;
  const operationId='deadline-owner', profileId='a'.repeat(24), leaseId='deadline-lease';
  registry.slots=[{slot:1,operationId,profileId,profileName:'deadline-profile',ownerGeneration:2,ownerRevision:1,
    state:active?'WORKFLOW_ACTIVE':'RUNNING',networkMode:'noi',noiStage:'LOGIN_DISPATCHED',
    accountState:'consumed_success',loginAttempts:1,proxyFailureCount:0,
    createdAt:new Date(now-AUTO_CREATE_SLOT_MAX_AGE_MS-1).toISOString(),updatedAt:new Date(now).toISOString(),
    ...(active?{workflowLeaseId:leaseId,workflowLeaseState:'active' as const,workflowLeaseRevision:1}:{})}];
  const lease=active?{leaseId,profileId,owner:{generation:2,operationId},revision:1,state:'active',
    startedAt:new Date(now).toISOString(),updatedAt:new Date(now).toISOString(),lastHeartbeatAt:new Date(now).toISOString()}:null;
  const supervisor=new AutoCreateSupervisor({
    proxyPool:new AutoCreateProxyPool({async fetchCandidates(){return[];},async probe(){return 0;}}),
    async createProfile(){throw Error('unexpected create');},async retryProfile(){throw Error('unexpected retry');},
    async inspectProfile(){return physical;},async inspectPhysicalProfile(){return physical;},async healthCheck(){return 0;},
    async rotateRunningProfile(){throw Error('unexpected rotation');},
    async stopOwnedProfile(){stops++;physical='stopped';throw Error('ACK lost after receiver closed process');},
    async deleteProfileCache(){throw Error('unexpected cache mutation');},
    async loadRegistry(){return structuredClone(registry);},
    async saveRegistry(next){if(failRelease && next.slots.length===0)throw Error('release storage unavailable');registry=structuredClone(next);return structuredClone(next);},
    controlStore:withStore?{async ensureCommitted(){},async pendingCompletions(){return pending?[{owner:{generation:2,operationId},status:'pending'}]:[];},
      async readWorkflowLease(){return structuredClone(lease);},async acceptCompletion(v:unknown){return v;},async markCompletion(){}} as any:undefined,
    now:()=>now,schedule:()=>1,clearSchedule(){}
  });
  (supervisor as any).experimentalNoiMode=true;
  return {supervisor,get registry(){return registry;},get stops(){return stops;},get lease(){return lease;},
    physical(value:typeof physical){physical=value;},failRelease(value:boolean){failRelease=value;},pending(value:boolean){pending=value;},
    async tick(ms=6000){now+=ms;await supervisor.tick();for(let i=0;i<15;i++)await new Promise<void>(r=>setImmediate(r));}};
}

test('legacy deadline lost ACK is reconciled without replaying Stop',async()=>{
  const f=fixture();await f.tick();assert.equal(f.stops,1);
  assert.equal(f.registry.slots[0]?.deadlineStopDispatch,'may_have_run');
  await f.tick();assert.equal(f.registry.slots[0]?.state,'CLOSE_OBSERVED');
  assert.equal(f.registry.slots[0]?.closeReason,'slot_expired');
  await f.tick(16000);assert.equal(f.registry.slots.length,0);assert.equal(f.stops,1);
});

test('deadline unknown inventory holds until fresh absence and grace',async()=>{
  const f=fixture();await f.tick();f.physical('unknown');await f.tick(16000);
  assert.equal(f.registry.slots.length,1);assert.equal(f.stops,1);
  f.physical('stopped');await f.tick();assert.equal(f.registry.slots[0]?.state,'CLOSE_OBSERVED');
  await f.tick(16000);assert.equal(f.registry.slots.length,0);assert.equal(f.stops,1);
});

test('failed deadline release checkpoint retains owner and retries observation only',async()=>{
  const f=fixture();await f.tick();await f.tick();f.failRelease(true);await f.tick(16000);
  assert.equal(f.registry.slots.length,1);assert.equal(f.registry.slots[0]?.deadlineStopDispatch,'may_have_run');
  f.failRelease(false);await f.tick();assert.equal(f.registry.slots.length,0);assert.equal(f.stops,1);
});

for(const physical of ['running','unknown'] as const)test(`deadline ${physical} does not release or replay`,async()=>{
  const f=fixture();await f.tick();f.physical(physical);await f.tick(16000);await f.tick(16000);
  assert.equal(f.registry.slots.length,1);assert.equal(f.stops,1);assert.equal(f.registry.slots[0]?.deadlineStopDispatch,'may_have_run');
});

test('pending completion blocks deadline absence reconciliation',async()=>{
  const f=fixture(false,true);await f.tick();f.pending(true);await f.tick(16000);
  assert.equal(f.registry.slots.length,1);assert.equal(f.stops,1);
  f.pending(false);await f.tick();await f.tick(16000);assert.equal(f.registry.slots.length,0);assert.equal(f.stops,1);
});

test('active deadline lease detaches for late completion instead of discarding owner',async()=>{
  const f=fixture(true,true);await f.tick();await f.tick();await f.tick(16000);
  assert.equal(f.registry.slots.length,0);assert.equal(f.registry.detachedNoiOwners?.[0]?.operationId,'deadline-owner');
  assert.equal(f.registry.detachedNoiOwners?.[0]?.deadlineStopDispatch,'may_have_run');
  assert.equal(f.lease?.state,'active');assert.equal(f.stops,1);
});
