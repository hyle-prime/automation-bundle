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
