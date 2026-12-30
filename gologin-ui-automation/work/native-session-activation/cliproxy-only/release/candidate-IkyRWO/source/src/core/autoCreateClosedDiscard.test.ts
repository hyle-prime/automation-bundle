import assert from 'node:assert/strict';
import test from 'node:test';
import { AutoCreateSupervisor } from './autoCreateSupervisor.js';
import { AutoCreateProxyPool } from './autoCreateProxyPool.js';
import { emptyAutoCreateRegistry } from './autoCreateRegistry.js';
import type { AutoCreatePersistedSlot, AutoCreateRegistry, AutoCreateProfileState } from './autoCreateTypes.js';
import type { AutoCreateWorkflowLease } from './autoCreateControlStore.js';

const at = '2026-01-01T00:00:00.000Z';
function slot(index = 1, state: AutoCreateProfileState = 'WORKFLOW_ACTIVE'): AutoCreatePersistedSlot {
  return { slot: index, operationId: 'op-' + index, ownerGeneration: 2, ownerRevision: 1,
    profileId: index.toString(16).padStart(24, '0'), profileName: 'synthetic-' + index,
    state, networkMode: 'noi', noiStage: 'LOGIN_DISPATCHED', accountState: 'login_pending',
    loginAttempts: 1, proxyFailureCount: 0, createdAt: at, updatedAt: at,
    ...(state === 'WORKFLOW_ACTIVE' ? { workflowLeaseId: 'lease-' + index, workflowLeaseState: 'active' as const, workflowLeaseRevision: 1 } : {}) };
}
function fixture(initial?: AutoCreateRegistry) {
  let durable = JSON.stringify(initial ?? { ...emptyAutoCreateRegistry(), mode: 'running', generation: 2, slots: [slot()] });
  let physical: 'running' | 'stopped' | 'unknown' = 'stopped';
  let saveFailure = false, releaseFailure = false;
  const receiver = new Set<string>(), leases = new Map<string, AutoCreateWorkflowLease>(), revoked = new Set<string>();
  const releases: string[] = [];
  let completionWrites = 0, leaseWrites = 0, stops = 0, registryWrites = 0;
  const original: AutoCreateRegistry = JSON.parse(durable);
  for (const owner of [...original.slots, ...(original.detachedNoiOwners ?? []), ...(original.closedNoiReviews ?? [])]) {
    receiver.add(owner.operationId);
    if (owner.workflowLeaseId) leases.set(owner.operationId, { leaseId: owner.workflowLeaseId,
      owner: { generation: owner.ownerGeneration!, operationId: owner.operationId }, profileId: owner.profileId!,
      revision: 1, state: 'active', startedAt: at, updatedAt: at, lastHeartbeatAt: at });
  }
  const deps: any = {
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
    async createProfile() { throw Error('unexpected create'); }, async retryProfile() { throw Error('unexpected retry'); },
    async inspectProfile() { return physical; }, async inspectPhysicalProfile() { return physical; },
    async healthCheck() { return 0; }, async rotateRunningProfile() { throw Error('unexpected rotation'); },
    async stopOwnedProfile() { stops++; }, async deleteProfileCache() { throw Error('unexpected cache deletion'); },
    async loadRegistry() { return JSON.parse(durable); },
    async saveRegistry(next: AutoCreateRegistry) { if (saveFailure) throw Error('synthetic write failure'); await deps.beforeRegistrySave?.(next); durable = JSON.stringify(next); registryWrites++; return JSON.parse(durable); },
    discardClosedProfiles: true, closedObservationMode: 'enforce',
    async discardClosedProfile(owner: AutoCreatePersistedSlot) { if (releaseFailure) throw Error('synthetic receiver failure'); receiver.delete(owner.operationId); releases.push(owner.operationId); },
    controlStore: { async ensureCommitted() {}, async pendingCompletions() { return []; },
      async readWorkflowLease(operationId: string) { return leases.get(operationId) ?? null; },
      async recordWorkflowLease(value: AutoCreateWorkflowLease) { leaseWrites++; if (revoked.has(value.owner.operationId)) throw Error('revoked'); leases.set(value.owner.operationId, value); return value; },
      async acceptCompletion(value: any) { completionWrites++; if (revoked.has(value.owner.operationId)) throw Error('revoked'); return value; }, async markCompletion() {},
      async forgetOwner(owner: { generation: number; operationId: string }, profileId: string) {
        const lease = leases.get(owner.operationId);
        assert.ok(!lease || (lease.owner.generation === owner.generation && lease.profileId === profileId));
        revoked.add(owner.operationId); leases.delete(owner.operationId);
      }
    }, now: () => Date.parse(at), schedule: () => 1, clearSchedule() {}
  };
  const make = () => { const sup = new AutoCreateSupervisor(deps); (sup as any).experimentalNoiMode = true; return sup; };
  let supervisor = make();
  return { get supervisor() { return supervisor; }, deps, receiver, leases, releases,
    get registry(): AutoCreateRegistry { return JSON.parse(durable); }, get registryWrites() { return registryWrites; }, get completionWrites() { return completionWrites; }, get leaseWrites() { return leaseWrites; }, get stops() { return stops; },
    setPhysical(value: typeof physical) { physical = value; }, failSave(value: boolean) { saveFailure = value; }, failRelease(value: boolean) { releaseFailure = value; },
    async restart() { supervisor = make(); await supervisor.status(); },
    async tick() { await supervisor.tick(); await Promise.all((supervisor as any).activeReconcileTasks.values()); }
  };
}

for (const state of ['WORKFLOW_ACTIVE', 'LOGIN_PENDING', 'STALE_ISOLATED', 'CLEANUP_PENDING', 'TERMINAL_SUCCESS', 'RUNNING'] as const) {
  test('closed ' + state + ' releases receiver session and slot without retaining owner', async () => {
    const f = fixture({ ...emptyAutoCreateRegistry(), mode: 'running', generation: 2, slots: [slot(1, state)] });
    await f.tick();
    assert.equal(f.registry.slots.length, 0);
    assert.equal(f.registry.detachedNoiOwners?.length ?? 0, 0);
    assert.equal(f.registry.closedNoiReviews?.length ?? 0, 0);
    assert.equal(f.receiver.size, 0);
    assert.equal(f.leases.size, 0);
    assert.equal(f.stops, 0);
    await f.restart();
    assert.equal(f.registry.slots.length, 0);
    assert.equal(f.releases.length, 1);
  });
}
for (const physical of ['running', 'unknown'] as const) test(physical + ' is not closure evidence', async () => {
  const f = fixture(); f.setPhysical(physical); await f.tick();
  assert.equal(f.registry.slots.length, 1); assert.equal(f.receiver.size, 1); assert.equal(f.leases.size, 1);
});
test('migrates all 64 historically closed detached owners while preserving unrelated active slot', async () => {
  const closed = Array.from({ length: 64 }, (_, i) => ({ ...slot(i + 1), state: 'CLOSE_OBSERVED' as const }));
  const active = { ...slot(65), slot: 1 };
  const f = fixture({ ...emptyAutoCreateRegistry(), mode: 'stopped', generation: 3, slots: [active], detachedNoiOwners: closed });
  f.setPhysical('unknown'); await f.supervisor.status();
  assert.equal(f.registry.detachedNoiOwners?.length ?? 0, 0);
  assert.deepEqual(f.registry.slots, [active]);
  assert.deepEqual([...f.receiver], [active.operationId]);
  assert.deepEqual([...f.leases.keys()], [active.operationId]);
  assert.equal(f.releases.length, 64);
  await f.restart(); assert.equal(f.releases.length, 64);
});
test('receiver failure retains only a retryable closed slot; restart finishes deletion', async () => {
  const f = fixture(); f.failRelease(true); await f.tick();
  assert.equal(f.registry.slots[0].state, 'CLOSE_OBSERVED');
  assert.equal(f.receiver.size, 1);
  f.failRelease(false); await f.restart();
  assert.equal(f.receiver.size, 0); assert.equal(f.registry.slots.length, 0); assert.equal(f.leases.size, 0);
});
test('registry write failure never advertises released capacity and is retryable', async () => {
  const f = fixture(); await f.supervisor.status(); f.failSave(true); await f.tick();
  assert.equal(f.registry.slots.length, 1); assert.equal(f.receiver.size, 1);
  f.failSave(false); await f.tick();
  assert.equal(f.registry.slots.length, 0); assert.equal(f.receiver.size, 0);
});
test('post-receiver final registry failure recovers from serialized closure intent', async () => {
  const f = fixture(); const release = f.deps.discardClosedProfile;
  f.deps.discardClosedProfile = async (owner: AutoCreatePersistedSlot) => { await release(owner); f.failSave(true); };
  await f.tick(); assert.equal(f.receiver.size, 0); assert.equal(f.registry.slots[0].state, 'CLOSE_OBSERVED');
  f.failSave(false); f.deps.discardClosedProfile = release; await f.restart();
  assert.equal(f.registry.slots.length, 0); assert.equal(f.leases.size, 0);
});
test('late workflow receipt cannot recreate deleted owner or mutate replacement slot', async () => {
  const f = fixture(); await f.tick();
  const internal = f.supervisor as any; const replacement = { ...slot(2), slot: 1 };
  internal.registry.slots = [replacement];
  const accepted = await f.supervisor.recordWorkflowEvent({ kind: 'TERMINAL_SUCCESS', generation: 2,
    operationId: 'op-1', profileId: slot().profileId!, workflowLeaseId: 'lease-1', revision: 2, receiptId: 'late' });
  assert.equal(accepted, false); assert.deepEqual(internal.registry.slots, [replacement]); assert.equal(f.leaseWrites, 0);
});
test('late login completion after disposal is dropped rather than persisted as stopped work', async () => {
  const f = fixture({ ...emptyAutoCreateRegistry(), mode: 'running', generation: 2, slots: [slot(1, 'LOGIN_PENDING')] });
  await f.supervisor.status(); const internal = f.supervisor as any;
  const account = { correlationId: 'synthetic-account', account: { username: 'synthetic@example.test', password: 'synthetic-secret', totpSecret: 'synthetic-totp' }, state: 'reserved', attempts: 1 };
  internal.accounts.set(account.correlationId, account);
  internal.registry.slots[0].accountRuntimeId = account.correlationId;
  let resolve!: (value: any) => void;
  const completion = new Promise<any>(r => { resolve = r; });
  await internal.bindProfileResult(internal.registry.slots[0], account, { profile: { name: 'synthetic-1', profileId: slot().profileId!, proxyEndpoint: '' }, login: 'pending', completion }, 1, 2);
  const pending = [...internal.pendingLoginTasks];
  await f.tick(); resolve({ login: 'success' }); await Promise.all(pending);
  assert.equal(f.registry.slots.length, 0); assert.equal(f.completionWrites, 0); assert.equal(internal.stoppedCompletions.size, 0);
  assert.equal(account.account.password, ''); assert.equal(account.account.totpSecret, '');
});
test('owner replacement during physical observation cannot discard replacement', async () => {
  const f = fixture(); await f.supervisor.status(); const internal = f.supervisor as any;
  const replacement = { ...slot(2), slot: 1 };
  f.deps.inspectPhysicalProfile = async () => { internal.registry.slots = [replacement]; return 'stopped'; };
  await f.tick(); assert.deepEqual(internal.registry.slots, [replacement]); assert.equal(f.releases.length, 0);
});

test('Stop drops proven closed pending task without awaiting a nonexistent outcome', async () => {
  const f = fixture({ ...emptyAutoCreateRegistry(), mode: 'running', generation: 2, slots: [slot(1, 'LOGIN_PENDING')] });
  await f.supervisor.status(); const internal = f.supervisor as any;
  const account = { correlationId: 'stopping-account', account: { username: 'synthetic@example.test', password: '', totpSecret: '' }, state: 'reserved', attempts: 1 };
  internal.accounts.set(account.correlationId, account); internal.registry.slots[0].accountRuntimeId = account.correlationId;
  await internal.bindProfileResult(internal.registry.slots[0], account, { profile: { name: 'synthetic-1', profileId: slot().profileId!, proxyEndpoint: '' }, login: 'pending', completion: new Promise(() => {}) }, 1, 2);
  const result = await f.supervisor.stop();
  assert.equal(result.stopIncomplete, undefined); assert.equal(f.registry.slots.length, 0);
  assert.equal(f.receiver.size, 0); assert.equal(internal.pendingLoginTasks.size, 0); assert.equal(internal.stoppedCompletions.size, 0);
});
test('nine confirmed closures share one batch and release all nine slots', async () => {
  const f = fixture({ ...emptyAutoCreateRegistry(), mode: 'running', generation: 2, slots: Array.from({length:9},(_,i)=>slot(i+1)) });
  let batches = 0;
  f.deps.observeOwnedProfilesBatch = async (owners: AutoCreatePersistedSlot[]) => { batches++; return new Map(owners.map(owner=>[owner.operationId,'stopped'])); };
  f.deps.inspectPhysicalProfile = async () => { throw Error('unexpected individual probe'); };
  await f.tick(); assert.equal(batches,1); assert.equal(f.registry.slots.length,0); assert.equal(f.receiver.size,0); assert.equal(f.leases.size,0);
});
test('concurrent exact owner discard joins one receiver cleanup', async () => {
  const f = fixture(); await f.supervisor.status(); const internal = f.supervisor as any;
  const owner = structuredClone(internal.registry.slots[0]); const signal = new AbortController().signal;
  assert.deepEqual(await Promise.all([internal.discardClosedOwner(owner,signal),internal.discardClosedOwner(owner,signal)]),[true,true]);
  assert.equal(f.releases.length,1); assert.equal(f.receiver.size,0); assert.equal(f.registry.slots.length,0);
});

test('legacy standalone closed review is removed without disturbing another active owner', async () => {
  const active=slot(2);
  const f=fixture({...emptyAutoCreateRegistry(),mode:'stopped',generation:2,slots:[active],reviewSalt:'synthetic',reviewRecords:[{
    operationId:'op-1',profileId:slot().profileId!,profileName:'synthetic-1',accountMasked:'s***@example.test',
    accountReviewDigest:'synthetic-digest',reason:'email_verification_after_totp',closedAt:at
  }]});
  await f.supervisor.status();assert.equal(f.registry.reviewRecords,undefined);assert.deepEqual(f.registry.slots,[active]);
  assert.deepEqual([...f.receiver],['op-2']);assert.deepEqual([...f.leases.keys()],['op-2']);
});
test('closed review and detached login owners are both discarded on load', async () => {
  const review={...slot(1,'STALE_ISOLATED'),closedObservedAt:at};
  const login={...slot(2,'LOGIN_PENDING'),closedObservedAt:at};
  const f=fixture({...emptyAutoCreateRegistry(),mode:'stopped',generation:2,slots:[],closedNoiReviews:[review],detachedNoiLoginOwners:[login]});
  await f.supervisor.status();assert.equal(f.registry.closedNoiReviews,undefined);assert.equal(f.registry.detachedNoiLoginOwners,undefined);
  assert.equal(f.receiver.size,0);assert.equal(f.leases.size,0);
});

test('startup coalesces 65 exact owner releases before one registry commit', async () => {
  const owners=Array.from({length:65},(_,i)=>({...slot(i+1),state:'CLOSE_OBSERVED' as const}));
  const f=fixture({...emptyAutoCreateRegistry(),mode:'stopped',generation:2,slots:[],detachedNoiOwners:owners});
  const release=f.deps.discardClosedProfile;
  let flushes=0, initializes=0;
  let batch: Array<{owner:AutoCreatePersistedSlot;resolve:()=>void;reject:(error:unknown)=>void}>=[];
  f.deps.controlStore.ensureCommitted=async()=>{initializes++;};
  f.deps.discardClosedProfile=(owner:AutoCreatePersistedSlot)=>new Promise<void>((resolve,reject)=>{
    batch.push({owner,resolve,reject});
    if(batch.length!==1)return;
    queueMicrotask(()=>{
      const entries=batch;batch=[];flushes++;
      for(const entry of entries)release(entry.owner).then(entry.resolve,entry.reject);
    });
  });
  f.deps.beforeRegistrySave=()=>{assert.equal(f.receiver.size,0);assert.equal(f.leases.size,0);};
  await (f.supervisor as any).ensureRegistry();
  assert.equal(flushes,1);assert.equal(initializes,1);assert.equal(f.registryWrites,1);
  assert.equal(f.registry.detachedNoiOwners,undefined);assert.equal(f.receiver.size,0);assert.equal(f.leases.size,0);
  assert.equal(new Set(f.releases).size,65);
});
test('batch migration commits only verified releases and retries failed exact owners', async () => {
  const owners=Array.from({length:65},(_,i)=>({...slot(i+1),state:'CLOSE_OBSERVED' as const}));
  const f=fixture({...emptyAutoCreateRegistry(),mode:'stopped',generation:2,slots:[],detachedNoiOwners:owners});
  const release=f.deps.discardClosedProfile;
  const failed=new Set(['op-3','op-42','op-65']);
  f.deps.discardClosedProfile=async(owner:AutoCreatePersistedSlot)=>{if(failed.has(owner.operationId))throw Error('native release unconfirmed');await release(owner);};
  await (f.supervisor as any).ensureRegistry();
  assert.equal(f.registryWrites,1);assert.deepEqual(f.registry.detachedNoiOwners?.map(owner=>owner.operationId),[...failed]);
  assert.deepEqual([...f.receiver],[...failed]);assert.deepEqual([...f.leases.keys()],[...failed]);
  failed.clear();await f.restart();
  assert.equal(f.registryWrites,2);assert.equal(f.registry.detachedNoiOwners,undefined);assert.equal(f.receiver.size,0);assert.equal(f.leases.size,0);
  assert.equal(f.releases.length,65);
});
test('failed batch commit retains all closure evidence after resources were released', async () => {
  const owners=Array.from({length:65},(_,i)=>({...slot(i+1),state:'CLOSE_OBSERVED' as const}));
  const f=fixture({...emptyAutoCreateRegistry(),mode:'stopped',generation:2,slots:[],detachedNoiOwners:owners});
  f.failSave(true);await (f.supervisor as any).ensureRegistry();
  assert.equal(f.registry.detachedNoiOwners?.length,65);assert.equal(f.receiver.size,0);assert.equal(f.leases.size,0);
  f.failSave(false);await f.restart();
  assert.equal(f.registry.detachedNoiOwners,undefined);assert.equal(f.receiver.size,0);assert.equal(f.leases.size,0);
});
test('migration limits concurrent native cleanup to 128 owners', async () => {
  const owners=Array.from({length:260},(_,i)=>({...slot(i+1),state:'CLOSE_OBSERVED' as const}));
  const f=fixture({...emptyAutoCreateRegistry(),mode:'stopped',generation:2,slots:[],detachedNoiOwners:owners});
  const release=f.deps.discardClosedProfile;let active=0,peak=0;
  f.deps.discardClosedProfile=async(owner:AutoCreatePersistedSlot)=>{active++;peak=Math.max(peak,active);try{await release(owner);}finally{active--;}};
  await (f.supervisor as any).ensureRegistry();
  assert.equal(peak,128);assert.equal(f.receiver.size,0);assert.equal(f.leases.size,0);assert.equal(f.registry.detachedNoiOwners,undefined);
});

test('physical closure cancels production attempt before the first registry write', async () => {
  const f = fixture(); let cancelled = false;
  f.deps.cancelClosedProfile = () => { cancelled = true; };
  f.deps.beforeRegistrySave = () => { assert.equal(cancelled, true); };
  await f.tick(); assert.equal(cancelled, true); assert.equal(f.registry.slots.length, 0);
});
