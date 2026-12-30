import assert from 'node:assert/strict';
import test from 'node:test';
import { AutoCreateSupervisor } from './autoCreateSupervisor.js';
import { AutoCreateProxyPool } from './autoCreateProxyPool.js';
import { emptyAutoCreateRegistry } from './autoCreateRegistry.js';
import type { AutoCreateWorkflowLease } from './autoCreateControlStore.js';

const profileId = 'a'.repeat(24), operationId = 'fixture-operation', leaseId = 'fixture-lease';
function fixture(options: { physical?: 'running' | 'stopped' | 'unknown'; pending?: boolean; active?: boolean; store?: boolean; shadow?: boolean; storeError?: boolean } = {}) {
  let now = 100_000, physical = options.physical ?? 'stopped', probes = 0, stops = 0;
  let pending = options.pending === true;
  let registry = emptyAutoCreateRegistry();
  registry.mode = 'running'; registry.generation = 2;
  const active = options.active !== false;
  registry.slots = [{ slot: 1, operationId, ownerGeneration: 2, ownerRevision: 1, profileId,
    profileName: 'profile-fixture', state: active ? 'WORKFLOW_ACTIVE' : 'RUNNING', networkMode: 'noi',
    noiStage: 'LOGIN_DISPATCHED', accountState: 'consumed_success', loginAttempts: 1, proxyFailureCount: 0,
    createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    ...(active ? { workflowLeaseId: leaseId, workflowLeaseState: 'active' as const, workflowLeaseRevision: 1 } : {}) }];
  let lease: AutoCreateWorkflowLease | null = active ? { leaseId, owner: {generation: 2, operationId}, profileId,
    revision: 1, state: 'active', startedAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    lastHeartbeatAt: new Date(now).toISOString() } : null;
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
    async createProfile() { throw Error('unexpected create'); }, async retryProfile() { throw Error('unexpected retry'); },
    async inspectProfile() { throw Error('must not inspect unrelated UI'); },
    async inspectPhysicalProfile() { probes++; return physical; }, async healthCheck() { return 0; },
    async rotateRunningProfile() { throw Error('unexpected rotation'); }, async stopOwnedProfile() { stops++; },
    async deleteProfileCache() { throw Error('unexpected deletion'); },
    async loadRegistry() { return structuredClone(registry); }, async saveRegistry(next) { registry = structuredClone(next); return structuredClone(next); },
    closedObservationMode: options.shadow ? "observe" : "enforce",
    controlStore: options.store === false ? undefined : { async ensureCommitted() {}, async pendingCompletions() { if (options.storeError) throw Error("unavailable"); return pending ? [{owner:{generation:2,operationId},status:'pending'}] : []; },
      async readWorkflowLease() { return lease && structuredClone(lease); },
      async recordWorkflowLease(value: AutoCreateWorkflowLease) { lease = structuredClone(value); return structuredClone(value); },
      async acceptCompletion(value: unknown) { return value; }, async markCompletion() {} } as any,
    now: () => now, schedule: () => 1, clearSchedule() {}
  });
  (supervisor as any).experimentalNoiMode = true;
  return { supervisor, get registry() { return registry; }, get lease() { return lease; }, get probes() { return probes; }, get stops() { return stops; },
    advance(ms: number) { now += ms; }, physical(value: typeof physical) { physical = value; }, setPending(value: boolean) { pending = value; },
    async tick() { await supervisor.tick(); for (let i = 0; i < 12; i++) await new Promise<void>(resolve => setImmediate(resolve)); } };
}

test('a closed Nối workflow detaches its owner while preserving the active lease', async () => {
  const f = fixture(); await f.tick();
  assert.equal(f.registry.slots[0]?.state, 'CLOSE_OBSERVED');
  assert.equal(f.lease?.state, 'active');
  assert.equal(f.registry.slots[0]?.closeReason, 'external_unknown');
  f.advance(16000); await f.tick();
  assert.equal(f.registry.slots.length, 0);
  assert.equal(f.registry.detachedNoiOwners?.[0]?.operationId, operationId);
  assert.equal(f.lease?.state, 'active');
  assert.equal(f.stops, 0);
});

test('a closed Nối profile without a workflow lease is also observed and released', async () => {
  const f = fixture({active: false}); await f.tick();
  assert.equal(f.registry.slots[0]?.state, 'CLOSE_OBSERVED');
  f.advance(16000); await f.tick();
  assert.equal(f.registry.slots.length, 0);
  assert.equal(f.stops, 0);
});

for (const physical of ['running', 'unknown'] as const) test(`${physical} profile retains its owner and active lease`, async () => {
  const f = fixture({physical}); await f.tick();
  assert.equal(f.registry.slots[0]?.state, 'WORKFLOW_ACTIVE');
  assert.equal(f.lease?.state, 'active');
});

test('a profile reopened during grace keeps its slot', async () => {
  const f = fixture(); await f.tick(); f.physical('running'); f.advance(16000); await f.tick();
  assert.equal(f.registry.slots.length, 1);
  assert.equal(f.registry.slots[0]?.state, 'WORKFLOW_ACTIVE');
  assert.equal(f.lease?.state, 'active');
  assert.equal(f.stops, 0);
});

test('a pending durable completion blocks a closed-profile observation', async () => {
  const f = fixture({pending: true}); await f.tick();
  assert.equal(f.registry.slots[0]?.state, 'WORKFLOW_ACTIVE');
  assert.equal(f.lease?.state, 'active');
});

test('a terminal receipt arriving during grace takes precedence over owner-lost cleanup', async () => {
  const f = fixture(); await f.tick();
  assert.equal(f.registry.slots[0]?.state, 'CLOSE_OBSERVED');
  const accepted = await f.supervisor.recordWorkflowEvent({ kind: 'TERMINAL_SUCCESS', generation: 2,
    operationId, profileId, workflowLeaseId: leaseId, revision: 2, receiptId: 'fixture-receipt' });
  assert.equal(accepted, true);
  f.advance(20000); await f.tick();
  assert.equal(f.registry.slots[0]?.state, 'TERMINAL_SUCCESS');
  assert.equal(f.lease?.state, 'terminal_success');
});

test('a completion pending before detachment prevents final slot release', async () => {
  const f = fixture(); await f.tick(); f.advance(16000);
  f.setPending(true); await f.tick();
  assert.equal(f.registry.slots.length, 1);
  assert.equal(f.stops, 0);
});

test('a late terminal receipt after detachment is recorded without stopping the profile', async () => {
  const f = fixture(); await f.tick(); f.advance(16000); await f.tick();
  assert.equal(f.registry.slots.length, 0);
  assert.equal(await f.supervisor.recordWorkflowEvent({ kind: 'TERMINAL_SUCCESS', generation: 2,
    operationId, profileId, workflowLeaseId: leaseId, revision: 2, receiptId: 'late-receipt' }), true);
  assert.equal(f.lease?.state, 'terminal_success');
  assert.equal(f.registry.detachedNoiOwners?.[0]?.workflowLeaseState, 'terminal_success');
  assert.equal(f.stops, 0);
});


test('store-disabled legacy owner is observed and released without Stop or a lease', async () => {
  const f = fixture({active:false,store:false}); await f.tick();
  assert.equal(f.registry.slots[0]?.state,'CLOSE_OBSERVED');
  f.advance(16_000); await f.tick();
  assert.equal(f.registry.slots.length,0); assert.equal(f.stops,0);
});

test('store-disabled legacy reopen restores its prior running lifecycle', async () => {
  const f = fixture({active:false,store:false}); await f.tick();
  f.physical('running'); f.advance(16_000); await f.tick();
  assert.equal(f.registry.slots[0]?.state,'RUNNING');
  assert.equal(f.registry.slots[0]?.closedObservedAt,undefined); assert.equal(f.stops,0);
});

for (const physical of ['running','unknown'] as const) test(`store-disabled ${physical} never frees capacity`, async () => {
  const f = fixture({active:false,store:false,physical}); await f.tick(); f.advance(16_000); await f.tick();
  assert.equal(f.registry.slots[0]?.state,'RUNNING'); assert.equal(f.stops,0);
});

test('store-disabled lease owner remains held instead of taking legacy path', async () => {
  const f = fixture({store:false}); await f.tick(); f.advance(16_000); await f.tick();
  assert.equal(f.registry.slots[0]?.state,'WORKFLOW_ACTIVE'); assert.equal(f.stops,0);
});

test('unavailable durable store keeps the owner', async () => {
  const f = fixture({storeError:true}); await f.tick(); f.advance(16_000); await f.tick();
  assert.equal(f.registry.slots[0]?.state,'WORKFLOW_ACTIVE'); assert.equal(f.stops,0);
});

test('observe mode reads evidence without changing state or capacity', async () => {
  const f = fixture({active:false,store:false,shadow:true}); await f.tick(); f.advance(16_000); await f.tick();
  assert.equal(f.probes,2); assert.equal(f.registry.slots[0]?.state,'RUNNING'); assert.equal(f.stops,0);
});

test('nine periodic observations share one batch while final release requires fresh single-owner reads', async () => {
  const f = fixture({active:false,store:false}); const supervisor = f.supervisor as any;
  await supervisor.ensureRegistry(); const first = structuredClone(supervisor.registry.slots[0]);
  supervisor.registry.slots = Array.from({length:9}, (_,i) => ({...first,slot:i+1,
    operationId:`batch-owner-${i}`,profileId:(i+1).toString(16).repeat(24),profileName:`batch-profile-${i}`}));
  let batches = 0;
  supervisor.dependencies.observeOwnedProfilesBatch = async (slots:any[]) => {
    batches++; assert.equal(slots.length,9); return new Map(slots.map(slot=>[slot.operationId,'stopped']));
  };
  await f.tick(); assert.equal(batches,1); assert.equal(f.probes,0);
  assert.equal(f.registry.slots.filter(row=>row.state==='CLOSE_OBSERVED').length,9);
  f.advance(16_000); await f.tick();
  assert.equal(batches,2); assert.equal(f.probes,9); assert.equal(f.registry.slots.length,0); assert.equal(f.stops,0);
});

test('active lease detachment rejects physical absence that expires during durable lease read', async t => {
  let monotonic = 1000;
  t.mock.method(performance, 'now', () => monotonic);
  const f = fixture();
  await f.tick();
  assert.equal(f.registry.slots[0]?.state, 'CLOSE_OBSERVED');
  f.advance(16_000);
  const internal = f.supervisor as any;
  const store = internal.controlStore;
  const read = store.readWorkflowLease.bind(store);
  let leaseReads = 0;
  store.readWorkflowLease = async (operation: string) => {
    leaseReads++;
    // Deterministic scheduling models six seconds passing in persistent IO,
    // after a fresh single-profile absence observation.
    monotonic += 6000;
    return read(operation);
  };
  await f.tick();
  assert.equal(leaseReads, 1);
  assert.equal(f.registry.slots.length, 1);
  assert.equal(f.registry.slots[0]?.state, 'CLOSE_OBSERVED');
  assert.equal(f.registry.detachedNoiOwners?.length ?? 0, 0);
  assert.equal(f.stops, 0);
  store.readWorkflowLease = read;
  f.physical('running'); f.advance(6000);
  await f.tick();
  assert.equal(f.registry.slots[0]?.state, 'WORKFLOW_ACTIVE');
  assert.equal(f.lease?.state, 'active');
});

for (const active of [false, true]) test(`Native release fences closed observation and retries, active=${active}`, async () => {
  const f = fixture({ active });
  let drained = false;
  const observed: string[] = [];
  f.supervisor["dependencies"].confirmNoiSessionReleased = async (owner, signal) => {
    observed.push(owner.operationId);
    assert.equal(signal.aborted, false);
    return drained;
  };
  await f.tick();
  assert.equal(observed.length, 0);
  f.advance(16000); await f.tick();
  assert.equal(f.registry.slots[0]?.state, "CLOSE_OBSERVED");
  assert.equal(f.registry.detachedNoiOwners?.length ?? 0, 0);
  assert.deepEqual(observed, [operationId]);
  drained = true;
  f.advance(6000); await f.tick();
  assert.equal(f.registry.slots.length, 0);
  assert.equal(f.registry.detachedNoiOwners?.length ?? 0, active ? 1 : 0);
  assert.equal(f.stops, 0);
  assert.deepEqual(observed, [operationId, operationId]);
});

test("active detachment rechecks pending completions after Native confirmation", async () => {
  const f = fixture();
  f.supervisor["dependencies"].confirmNoiSessionReleased = async () => { f.setPending(true); return true; };
  await f.tick(); f.advance(16000); await f.tick();
  assert.equal(f.registry.slots[0]?.operationId, operationId);
  assert.equal(f.registry.detachedNoiOwners?.length ?? 0, 0);
  assert.equal(f.lease?.state, "active");
  assert.equal(f.stops, 0);
});

