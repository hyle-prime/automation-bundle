import assert from 'node:assert/strict';
import test from 'node:test';
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from './autoCreateSupervisor.js';
import { AutoCreateProxyPool } from './autoCreateProxyPool.js';
import { emptyAutoCreateRegistry } from './autoCreateRegistry.js';
import type { AutoCreatePersistedSlot, AutoCreateRegistry } from './autoCreateTypes.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  let now = 1000;
  const at = new Date(now).toISOString();
  const owner: AutoCreatePersistedSlot = { slot: 1, operationId: 'synthetic-completion', ownerGeneration: 19,
    ownerRevision: 1, profileId: 'a'.repeat(24), profileName: 'synthetic-profile', networkMode: 'noi',
    noiStage: 'LOGIN_DISPATCHED', state: 'LOGIN_PENDING', accountState: 'login_pending', accountRuntimeId: 'runtime',
    accountCorrelationId: 'claim', loginAttempts: 1, proxyFailureCount: 0,
    localProfileDirectory: 'C:\\synthetic\\profile', noiProcessIdentity: '123:638000000000000000',
    createdAt: at, updatedAt: at };
  let disk = JSON.stringify({ ...emptyAutoCreateRegistry(1, at), generation: 19, mode: 'running', slots: [owner] });
  const entered = deferred(), release = deferred();
  const receipts: any[] = [{ eventId: 'synthetic-event', owner: { generation: 19, operationId: owner.operationId },
    slot: 1, profileId: owner.profileId, accountCorrelationId: 'claim', attemptId: owner.operationId + ':login:1',
    outcome: 'success', evidence: { outcome: 'success', authentication: 'authenticated', offer: 'unknown',
      handoff: 'unknown', confidence: 'confirmed', needsReview: false }, status: 'pending', attempts: 0,
    receivedAt: at, updatedAt: at }];
  const receiver = { stops: 0, running: true, finalizeCalls: 0, effects: new Map<string, string>() };
  let lease: any = null;
  let failWrite: 'before' | 'after' | undefined;
  let failAck = false;
  const forbidden = async (): Promise<never> => { throw Error('Unexpected external operation'); };
  const deps: AutoCreateSupervisorDependencies = {
    now: () => now, schedule: () => null, clearSchedule() {},
    proxyPool: new AutoCreateProxyPool({ fetchCandidates: forbidden, probe: forbidden }),
    async loadRegistry() { return JSON.parse(disk); },
    async saveRegistry(next) {
      const fail = failWrite; failWrite = undefined;
      if (fail === 'before') throw Error('Synthetic before-write failure');
      disk = JSON.stringify(next);
      if (fail === 'after') throw Error('Synthetic lost write ACK');
      return JSON.parse(disk);
    },
    controlStore: {
      async ensureCommitted() {},
      async pendingCompletions() { return structuredClone(receipts.filter(row => ['pending', 'retryable'].includes(row.status))); },
      async readWorkflowLease(operationId) { return lease?.owner.operationId === operationId ? structuredClone(lease) : null; },
      async recordWorkflowLease(value) { lease = structuredClone(value); return value; },
      async acceptCompletion(value) { return value; },
      async markCompletion(id, status, fields) {
        const receipt = receipts.find(row => row.eventId === id);
        if (!receipt) throw Error('Unknown synthetic event');
        if (status === 'committed' && failAck) { failAck = false; throw Error('Synthetic receipt ACK unavailable'); }
        Object.assign(receipt, fields, { status, attempts: receipt.attempts + Number(status === 'retryable') });
      }
    },
    createProfile: forbidden, retryProfile: forbidden, rotateRunningProfile: forbidden,
    healthCheck: forbidden, inspectProfile: forbidden, deleteProfileCache: forbidden,
    async inspectPhysicalProfile() { return receiver.running ? 'running' : 'stopped'; },
    async stopOwnedProfile(_owner, _signal, valid) {
      assert.equal(valid?.(), true); receiver.stops++; receiver.running = false;
    },
    async finalizeAccount(_profile, _state, context) {
      receiver.finalizeCalls++;
      const key = context!.effectId;
      if (!receiver.effects.has(key)) receiver.effects.set(key, 'synthetic-finalization-receipt');
      entered.resolve(); await release.promise;
      return { receiptId: receiver.effects.get(key)! };
    }
  };
  const make = () => {
    const supervisor: any = new AutoCreateSupervisor(deps);
    supervisor.experimentalNoiMode = true;
    supervisor.accounts.set('runtime', { correlationId: 'runtime', state: 'login_pending', attempts: 1,
      account: { username: '', password: '', totpSecret: '' } });
    return supervisor;
  };
  const supervisor = make();
  const settle = async (instance = supervisor) => { await Promise.allSettled(instance.activeReconcileTasks.values()); };
  return { supervisor, owner, receiver, receipts, deps, release,
    saved: (): AutoCreateRegistry => JSON.parse(disk),
    async start() { await supervisor.tick(); await entered.promise; },
    async finish() { release.resolve(); await settle(); },
    async tick(instance = supervisor) { await instance.tick(); await settle(instance); },
    async terminal(kind: 'TERMINAL_SUCCESS' | 'TERMINAL_FAILURE') {
      assert.equal(await supervisor.recordWorkflowEvent({ kind, generation: 19, operationId: owner.operationId,
        profileId: owner.profileId, workflowLeaseId: 'synthetic-lease', revision: 2, receiptId: 'synthetic-terminal' }), true);
    },
    async queue() { assert.equal(await supervisor.queueWorkflowCleanup(owner.profileId, owner.operationId, 'synthetic-lease'), true); },
    async restart() { const instance = make(); await instance.status(); return instance; },
    failNextWrite(value: typeof failWrite) { failWrite = value; },
    failNextAck() { failAck = true; },
    advance() { now += 2000; }
  };
}


import {createAutoCreateControlStore,autoCreateCompletionEventId} from './autoCreateControlStore.js';
import {mapAutoCreateLogin} from './autoCreateProduction.js';
import {safeLoginReason,classifyEvidence} from './autoCreateEvidence.js';
for (const reason of ['manual_action_unknown', 'manual_action_after_claim_offer_click']) {
  test('manual alias blocks success ' + reason, () => {
    const result = mapAutoCreateLogin('login_success', safeLoginReason(reason));
    assert.equal(result.login, 'unknown');
    assert.equal(result.evidence?.confidence, 'conflicting');
  });
}

for (const mode of ['during', 'evidence', 'after']) {
  test('completion conflict ' + mode, async () => {
    const f = fixture();
    const store = createAutoCreateControlStore(null);
    await store.ensureCommitted();
    Object.assign(f.deps.controlStore!, store);
    const first = f.receipts[0];
    first.eventId = autoCreateCompletionEventId(first);
    first.evidence = classifyEvidence('success', mode === 'evidence' ? 'manual_action:security_review' : 'success');
    await store.acceptCompletion(first);
    const conflict = () => store.acceptCompletion({ ...first, outcome: 'invalid_totp', evidence: classifyEvidence('invalid_totp') });
    if (mode === 'during') {
      await f.start();
      await conflict();
    }
    await f.finish();
    await f.tick();
    if (mode === 'after') await conflict();
    assert.equal(f.receiver.finalizeCalls, mode === 'evidence' ? 0 : 1);
    assert.equal((await store.acceptCompletion(first)).status, mode === 'after' ? 'committed' : 'isolated');
    assert.equal(f.saved().slots[0]?.accountState === 'consumed_success', mode === 'after');
  });
}
