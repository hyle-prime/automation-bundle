import assert from 'node:assert/strict';
import test from 'node:test';
import { AutoCreateSupervisor, AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS, type AutoCreateSupervisorDependencies } from './autoCreateSupervisor.js';
import { AutoCreateProxyPool } from './autoCreateProxyPool.js';
import { emptyAutoCreateRegistry } from './autoCreateRegistry.js';
import type { AutoCreateAccountRuntime, AutoCreatePersistedSlot, AutoCreateRegistry } from './autoCreateTypes.js';

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  let now = Date.UTC(2026, 0, 1);
  const date = new Date(now).toISOString();
  const owner: AutoCreatePersistedSlot = {
    slot: 1, operationId: 'synthetic-login', ownerGeneration: 3, ownerRevision: 1,
    profileId: '0123456789abcdef01234567', profileName: 'synthetic-profile',
    state: 'LOGIN_PENDING', networkMode: 'noi', noiStage: 'LOGIN_DISPATCHED',
    accountRuntimeId: 'runtime', accountCorrelationId: 'claim', accountState: 'login_pending',
    loginAttempts: 1, proxyFailureCount: 0, createdAt: date, updatedAt: date,
    deadlineAt: new Date(now + AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS).toISOString()
  };
  let disk = JSON.stringify({ ...emptyAutoCreateRegistry(1, date), runId: 'synthetic-run',
    mode: 'running', generation: 3, slots: [owner] });
  const account: AutoCreateAccountRuntime = { correlationId: 'runtime',
    account: { username: '', password: '', totpSecret: '' }, state: 'login_pending', attempts: 1 };
  const completion = deferred<{ login: 'success' }>();
  const receiver = { stops: 0, logins: 1, finalized: [] as string[] };
  let saveFailure: 'before' | 'after' | undefined;
  let readFailure = false;
  let beforeEvidenceRead: (() => Promise<void>) | undefined;
  const receipts: any[] = [];
  let lease: any = null;
  const dependencies: AutoCreateSupervisorDependencies = {
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
    now: () => now, schedule: () => 1, clearSchedule() {},
    async loadRegistry() { return JSON.parse(disk); },
    async saveRegistry(next) {
      if (saveFailure === 'before') throw Error('synthetic write failure');
      disk = JSON.stringify(next);
      if (saveFailure === 'after') throw Error('synthetic lost write acknowledgement');
      return JSON.parse(disk);
    },
    controlStore: {
      async ensureCommitted() {},
      async pendingCompletions() {
        if (readFailure) throw Error('synthetic receipt read failure');
        await beforeEvidenceRead?.();
        return structuredClone(receipts.filter(row => row.status === 'pending'));
      },
      async readWorkflowLease(operationId) { return lease?.owner.operationId === operationId ? lease : null; },
      async recordWorkflowLease(value) { lease = structuredClone(value); return value; },
      async acceptCompletion(value) { receipts.push(structuredClone(value)); return value; },
      async markCompletion(id, status) { const receipt = receipts.find(row => row.eventId === id); if (receipt) receipt.status = status; }
    },
    async createProfile() { receiver.logins++; throw Error('unexpected legacy create'); },
    async retryProfile() { receiver.logins++; throw Error('unexpected login replay'); },
    async inspectProfile() { return 'running'; }, async inspectPhysicalProfile() { return 'running'; },
    async healthCheck() { return 1; }, async rotateRunningProfile() { throw Error('unexpected rotation'); },
    async stopOwnedProfile() { receiver.stops++; }, async deleteProfileCache() { throw Error('unexpected deletion'); },
    async finalizeAccount(_profile, _state, context) { receiver.finalized.push(context!.operationId); return { receiptId: 'synthetic-finalized' }; }
  };
  const make = () => {
    const supervisor = new AutoCreateSupervisor(dependencies);
    const internal = supervisor as any;
    internal.experimentalNoiMode = true;
    internal.accounts.set('runtime', account);
    return supervisor;
  };
  const supervisor = make();
  const internal = supervisor as any;
  const saved = (): AutoCreatePersistedSlot => (JSON.parse(disk) as AutoCreateRegistry).slots[0]!;
  return { supervisor, internal, owner, account, completion, receiver, receipts, saved, dependencies,
    advance(ms: number) { now += ms; },
    failSave(value: typeof saveFailure) { saveFailure = value; },
    failRead(value: boolean) { readFailure = value; },
    setLease(value: any) { lease = value; },
    setEvidenceRead(value: typeof beforeEvidenceRead) { beforeEvidenceRead = value; },
    async restart() { const next = make(); await next.status(); return next; },
    async bind() {
      await supervisor.status();
      await internal.bindProfileResult(internal.registry.slots[0], account, {
        profile: { name: owner.profileName, profileId: owner.profileId, proxyEndpoint: '',
          accountCorrelationId: owner.accountCorrelationId, accountJobId: owner.operationId },
        login: 'pending', completion: completion.promise
      }, 1, 3, () => true);
    }
  };
}

test('Nối missing completion reaches durable UNKNOWN at the independent login deadline, without replay', async () => {
  const f = fixture(); await f.bind();
  f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS - 1); await f.supervisor.tick();
  assert.equal(f.saved().state, 'LOGIN_PENDING');
  f.advance(1); await f.supervisor.tick();
  assert.equal(f.saved().state, 'STALE_ISOLATED');
  assert.equal(f.saved().evidence?.reasonCode, 'missing_callback');
  assert.equal(f.saved().deadlineAt, undefined);
  assert.equal(f.saved().operationId, f.owner.operationId);
  assert.equal(f.saved().accountState, 'login_pending');
  assert.equal(f.internal.pendingLoginSlots.has(1), false);
  assert.equal(f.internal.pendingLoginTasks.size, 1, 'late completion remains subscribed');
  assert.equal(f.receiver.stops, 0); assert.equal(f.receiver.logins, 1);
  assert.equal((await (await f.restart()).status()).slots[0]?.state, 'STALE_ISOLATED');
});

test('Nối late completion after deadline still finalizes its exact owner once', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS); await f.supervisor.tick();
  assert.equal(f.saved().state, 'STALE_ISOLATED');
  f.completion.resolve({ login: 'success' }); await turn();
  await f.supervisor.tick(); await f.supervisor.tick();
  assert.equal(f.saved().state, 'RUNNING');
  assert.equal(f.saved().accountState, 'consumed_success');
  assert.deepEqual([...f.receiver.finalized], [f.owner.operationId]);
  assert.equal(f.receipts.length, 1); assert.equal(f.receiver.stops, 0);
});

test('Nối restart with serialized pending owner and no live waiter enforces login deadline', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS + 1);
  const restarted = await f.restart(); await restarted.tick();
  assert.equal(f.saved().state, 'STALE_ISOLATED');
  assert.equal(f.saved().operationId, f.owner.operationId);
  assert.equal(f.receiver.stops, 0); assert.equal(f.receiver.logins, 1);
});

for (const failure of ['before', 'after'] as const) {
  test(`Nối deadline ${failure}-commit persistence failure retains owner and recovers from serialized storage`, async () => {
    const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
    f.failSave(failure); await f.supervisor.tick();
    assert.equal(f.saved().operationId, f.owner.operationId);
    assert.equal(f.saved().state, failure === 'before' ? 'LOGIN_PENDING' : 'STALE_ISOLATED');
    if (failure === 'before') assert.equal(f.internal.pendingLoginSlots.has(1), true);
    f.failSave(undefined);
    const restarted = await f.restart(); await restarted.tick();
    assert.equal(f.saved().state, 'STALE_ISOLATED');
    assert.equal(f.saved().evidence?.reasonCode, 'missing_callback');
    assert.equal(f.receiver.stops, 0); assert.equal(f.receiver.logins, 1);
  });
}

test('Nối completion already available at deadline wins over missing-callback classification', async () => {
  const f = fixture(); await f.bind();
  f.completion.resolve({ login: 'success' }); await turn();
  f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS); await f.supervisor.tick();
  assert.equal(f.saved().state, 'RUNNING');
  assert.equal(f.saved().evidence?.outcome, 'success');
  assert.equal(f.receiver.finalized.length, 1); assert.equal(f.receiver.stops, 0);
});

test('Nối active workflow survives a leftover login deadline', async () => {
  const f = fixture(); await f.bind();
  await f.supervisor.recordWorkflowEvent({ kind: 'WORKFLOW_STARTED', generation: 3,
    operationId: f.owner.operationId, profileId: f.owner.profileId!, workflowLeaseId: 'synthetic-lease', revision: 1 });
  f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS); await f.supervisor.tick();
  assert.equal(f.saved().state, 'WORKFLOW_ACTIVE'); assert.equal(f.receiver.stops, 0);
});

test('Nối deadline waiting for state writer cannot mutate a replacement owner', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
  const entered = deferred(), release = deferred();
  const writer = f.internal.withStateWriter(async () => {
    entered.resolve(); await release.promise;
    const next = structuredClone(f.internal.registry);
    Object.assign(next.slots[0], { operationId: 'replacement', deadlineAt: undefined, ownerRevision: 2 });
    f.internal.registry = await f.dependencies.saveRegistry!(next, 'replacement');
  });
  await entered.promise;
  const ticking = f.supervisor.tick(); await turn();
  release.resolve(); await writer; await ticking;
  assert.equal(f.saved().operationId, 'replacement'); assert.equal(f.saved().state, 'LOGIN_PENDING');
  assert.equal(f.saved().evidence, undefined); assert.equal(f.receiver.stops, 0);
});

test('Nối Stop request during deadline evidence read prevents late deadline mutation', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
  const entered = deferred(), release = deferred(); let reads = 0;
  f.setEvidenceRead(async () => { if (++reads === 2) { entered.resolve(); await release.promise; } });
  const ticking = f.supervisor.tick();
  // The first read belongs to completion hydration; the second guards the expiry.
  await Promise.race([entered.promise, turn()]);
  f.internal.stopRequested = true; release.resolve(); await ticking;
  assert.equal(reads, 2, 'expiry checks durable receipts before claiming missing callback');
  assert.equal(f.saved().state, 'LOGIN_PENDING'); assert.equal(f.receiver.stops, 0);
});

test('Nối receipt read failure preserves pending owner until evidence can be checked', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
  f.failRead(true); await f.supervisor.tick();
  assert.equal(f.saved().state, 'LOGIN_PENDING');
  assert.equal(f.internal.pendingLoginSlots.has(1), true);
  f.failRead(false); await f.supervisor.tick();
  assert.equal(f.saved().state, 'STALE_ISOLATED'); assert.equal(f.receiver.stops, 0);
});

test('Nối receipt committed between hydration and deadline reduction is not labeled missing', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
  let reads = 0;
  f.setEvidenceRead(async () => {
    if (++reads !== 2) return;
    f.receipts.push({ eventId: 'synthetic-event', owner: { generation: 3, operationId: f.owner.operationId },
      slot: 1, profileId: f.owner.profileId, accountCorrelationId: 'claim',
      attemptId: `${f.owner.operationId}:login:1`, outcome: 'success', status: 'pending', attempts: 0,
      evidence: { outcome: 'success', authentication: 'authenticated', offer: 'unknown', handoff: 'unknown', confidence: 'confirmed', needsReview: false },
      receivedAt: f.owner.updatedAt, updatedAt: f.owner.updatedAt });
  });
  await f.supervisor.tick();
  assert.equal(reads, 2); assert.equal(f.saved().state, 'LOGIN_PENDING');
  assert.equal(f.saved().evidence, undefined); assert.equal(f.receiver.stops, 0);
  f.setEvidenceRead(undefined); await f.supervisor.tick();
  assert.equal(f.saved().state, 'RUNNING');
  assert.deepEqual(f.receiver.finalized, [f.owner.operationId]);
});

test('Nối durable workflow with an older registry projection fences missing-callback reduction', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
  f.setLease({ leaseId: 'synthetic-lease', owner: { generation: 3, operationId: f.owner.operationId },
    profileId: f.owner.profileId, state: 'active', revision: 1,
    startedAt: f.owner.updatedAt, updatedAt: f.owner.updatedAt, lastHeartbeatAt: f.owner.updatedAt });
  await f.supervisor.tick();
  assert.equal(f.saved().state, 'LOGIN_PENDING'); assert.equal(f.saved().evidence, undefined);
  assert.equal(f.internal.pendingLoginSlots.has(1), true); assert.equal(f.receiver.stops, 0);
  const restarted = await f.restart();
  assert.equal((await restarted.status()).slots[0]?.state, 'WORKFLOW_ACTIVE');
});

test('Nối failure on the deadline evidence read itself cannot consume the pending marker', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
  let reads = 0;
  f.setEvidenceRead(async () => { if (++reads === 2) throw Error('synthetic deadline read failure'); });
  await f.supervisor.tick();
  assert.equal(reads, 2); assert.equal(f.saved().state, 'LOGIN_PENDING');
  assert.equal(f.internal.pendingLoginSlots.has(1), true);
  f.setEvidenceRead(undefined); await f.supervisor.tick();
  assert.equal(f.saved().state, 'STALE_ISOLATED'); assert.equal(f.receiver.stops, 0);
});

test('Nối old late completion cannot finalize the replacement operation after isolation', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS); await f.supervisor.tick();
  assert.equal(f.saved().state, 'STALE_ISOLATED');
  await f.internal.withStateWriter(async () => {
    const next = structuredClone(f.internal.registry);
    Object.assign(next.slots[0], { operationId: 'replacement', state: 'LOGIN_PENDING',
      accountRuntimeId: 'replacement-runtime', accountCorrelationId: 'replacement-claim', ownerRevision: 1, evidence: undefined });
    f.internal.registry = await f.dependencies.saveRegistry!(next, 'replacement');
  });
  f.completion.resolve({ login: 'success' }); await turn(); await f.supervisor.tick();
  assert.equal(f.saved().operationId, 'replacement'); assert.equal(f.saved().state, 'LOGIN_PENDING');
  assert.deepEqual(f.receiver.finalized, []); assert.equal(f.receiver.stops, 0);
  assert.equal(f.receipts.length, 1); assert.equal(f.receipts[0].status, 'isolated');
});

test('Nối generation replacement during deadline evidence read fences the captured owner', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
  let reads = 0;
  f.setEvidenceRead(async () => { if (++reads === 2) f.internal.registry.generation = 4; });
  await f.supervisor.tick();
  assert.equal(reads, 2); assert.equal(f.saved().state, 'LOGIN_PENDING');
  assert.equal(f.internal.pendingLoginSlots.has(1), true); assert.equal(f.receiver.stops, 0);
});

test('Nối stalled deadline receipt read stays single-flight and cannot hold another owners state writer', async () => {
  const f = fixture(); await f.bind(); f.advance(AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS);
  await f.internal.withStateWriter(async () => {
    const next = structuredClone(f.internal.registry);
    next.slots.push({ ...next.slots[0], slot: 2, operationId: 'independent', profileId: '1123456789abcdef01234567',
      profileName: 'independent-profile', state: 'RUNNING', accountState: 'consumed_success', deadlineAt: undefined });
    f.internal.registry = await f.dependencies.saveRegistry!(next, 'independent');
  });
  const entered = deferred(), release = deferred(); let reads = 0;
  f.setEvidenceRead(async () => { if (++reads === 2) { entered.resolve(); await release.promise; } });
  await f.supervisor.tick(); await entered.promise;
  const taskKeys = () => [...f.internal.activeReconcileTasks.keys()].filter((key: string) => key.startsWith('login-deadline:'));
  assert.equal(taskKeys().length, 1);
  assert.equal(await f.supervisor.recordWorkflowEvent({ kind: 'WORKFLOW_STARTED', generation: 3,
    operationId: 'independent', profileId: '1123456789abcdef01234567', workflowLeaseId: 'independent-lease', revision: 1 }), true);
  assert.equal(f.internal.registry.slots[1].state, 'WORKFLOW_ACTIVE');
  await f.supervisor.tick();
  assert.equal(taskKeys().length, 1, 'another tick cannot duplicate the blocked deadline reduction');
  assert.equal(reads, 3, 'only independent completion hydration reads again');
  release.resolve(); await Promise.all(f.internal.activeReconcileTasks.values());
  assert.equal(f.saved().state, 'STALE_ISOLATED'); assert.equal(taskKeys().length, 0);
  assert.equal(f.receiver.stops, 0); assert.equal(f.receiver.logins, 1);
});
