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

test('completion success preserves current process identity and commits its receipt', async () => {
  const f = fixture(); await f.start(); await f.finish();
  assert.equal(f.saved().slots[0]?.state, 'RUNNING');
  assert.equal(f.saved().slots[0]?.localProfileDirectory, f.owner.localProfileDirectory);
  assert.equal(f.saved().slots[0]?.accountState, 'consumed_success');
  assert.equal(f.receipts[0].status, 'committed');
  await f.tick(); assert.equal(f.receiver.effects.size, 1); assert.equal(f.receiver.finalizeCalls, 1);
});

for (const kind of ['TERMINAL_SUCCESS', 'TERMINAL_FAILURE'] as const) {
  test(`completion cannot roll back newer ${kind} after finalization await`, async () => {
    const f = fixture(); await f.start(); await f.terminal(kind); await f.finish();
    assert.equal(f.saved().slots[0]?.state, kind);
    assert.equal(f.saved().slots[0]?.workflowLeaseState, kind === 'TERMINAL_SUCCESS' ? 'terminal_success' : 'terminal_failure');
    assert.equal(f.saved().slots[0]?.accountState, 'consumed_success');
    assert.equal(f.receipts[0].status, 'committed');
    await f.queue(); await f.tick();
    assert.equal(f.receiver.stops, 1); assert.equal(f.receiver.running, false);
    assert.equal(f.saved().slots.length, 0); assert.equal(f.receiver.effects.size, 1);
  });

  test(`completion keeps cleanup queued for ${kind} while committing login success`, async () => {
    const f = fixture(); await f.start(); await f.terminal(kind); await f.queue();
    const cleanup = f.saved().slots[0]!; await f.finish();
    const committed = f.saved().slots[0]!;
    assert.equal(committed.state, 'CLEANUP_PENDING');
    for (const key of ['closeIntentId', 'closeReason', 'workflowLeaseId', 'workflowLeaseRevision', 'localProfileDirectory', 'noiProcessIdentity'] as const)
      assert.equal(committed[key], cleanup[key]);
    assert.equal(committed.accountState, 'consumed_success');
    assert.equal(committed.lastCompletionEventId, 'synthetic-event');
    assert.equal(f.receipts[0].status, 'committed');
    await f.tick(); await f.tick();
    assert.equal(f.receiver.stops, 1); assert.equal(f.receiver.running, false);
    assert.equal(f.saved().slots.length, 0); assert.equal(f.receiver.effects.size, 1);
  });
}

test('new active workflow survives completion finalization await', async () => {
  const f = fixture(); await f.start();
  assert.equal(await f.supervisor.recordWorkflowEvent({ kind: 'WORKFLOW_STARTED', generation: 19,
    operationId: f.owner.operationId, profileId: f.owner.profileId, workflowLeaseId: 'synthetic-lease', revision: 1 }), true);
  await f.finish();
  assert.equal(f.saved().slots[0]?.state, 'WORKFLOW_ACTIVE');
  assert.equal(f.receipts[0].status, 'committed'); assert.equal(f.receiver.stops, 0);
});

test('owner lost while finalizing remains closed and cannot be revived by login success', async () => {
  const f = fixture(); await f.start();
  assert.equal(await f.supervisor.recordWorkflowEvent({ kind: 'OWNER_LOST', generation: 19,
    operationId: f.owner.operationId, profileId: f.owner.profileId, workflowLeaseId: 'synthetic-lease', revision: 2 }), true);
  await f.finish();
  assert.equal(f.saved().slots[0]?.state, 'CLOSE_OBSERVED');
  assert.equal(f.saved().slots[0]?.workflowLeaseState, 'owner_lost');
  assert.equal(f.receipts[0].status, 'committed'); assert.equal(f.receiver.stops, 0);
});

test('cleanup released during finalization cannot resurrect the closed owner', async () => {
  const f = fixture(); await f.start(); await f.terminal('TERMINAL_SUCCESS'); await f.queue();
  // Do not await the deferred completion reducer; cleanup is an independent owner task.
  await f.supervisor.tick();
  await Promise.all([...f.supervisor.activeReconcileTasks.entries()]
    .filter(([key]: any) => key !== 'noi-completion-reducer').map(([, task]: any) => task));
  assert.equal(f.saved().slots.length, 0); assert.equal(f.receiver.stops, 1);
  await f.finish(); await f.tick();
  assert.equal(f.saved().slots.length, 0); assert.equal(f.receiver.stops, 1);
  assert.equal(f.receiver.effects.size, 1);
  assert.equal(f.receipts[0].status, 'pending', 'unapplied exact-owner evidence remains durable for reconciliation');
});

for (const acknowledgement of ['late', 'lost'] as const) {
  test(`completion preserves dispatched cleanup when Stop acknowledgement is ${acknowledgement}`, async () => {
    const f = fixture();
    const entered = deferred(), release = deferred();
    f.deps.stopOwnedProfile = async (_owner, _signal, valid) => {
      assert.equal(valid?.(), true);
      f.receiver.stops++; f.receiver.running = false; entered.resolve();
      await release.promise;
      if (acknowledgement === 'lost') throw Error('Synthetic Stop ACK lost after physical effect');
    };
    await f.start(); await f.terminal('TERMINAL_SUCCESS'); await f.queue();
    await f.supervisor.tick(); await entered.promise;
    assert.equal(f.saved().slots[0]?.noiCloseDispatch, 'may_have_run');
    f.release.resolve();
    await f.supervisor.activeReconcileTasks.get('noi-completion-reducer');
    assert.equal(f.saved().slots[0]?.state, 'CLEANUP_PENDING');
    assert.equal(f.saved().slots[0]?.noiCloseDispatch, 'may_have_run');
    assert.equal(f.receipts[0].status, 'committed');
    release.resolve(); await f.finish(); await f.tick(); await f.tick();
    assert.equal(f.receiver.stops, 1); assert.equal(f.receiver.running, false);
    assert.equal(f.saved().slots.length, 0); assert.equal(f.receiver.effects.size, 1);
  });
}

for (const boundary of ['owner', 'generation', 'stop', 'pause'] as const) {
  test(`completion resumed after ${boundary} cannot commit onto a different control lifetime`, async () => {
    const f = fixture(); await f.start();
    if (boundary === 'stop') { f.supervisor.stopDrainTimeoutMs = 5; await f.supervisor.stop(); }
    else if (boundary === 'pause') await f.supervisor.pause();
    else await f.supervisor.withStateWriter(async () => {
      const next = structuredClone(f.supervisor.registry);
      if (boundary === 'generation') next.generation++;
      else next.slots[0].operationId = 'replacement';
      f.supervisor.registry = await f.deps.saveRegistry!(next, 'synthetic-boundary');
    });
    const before = f.saved(); await f.finish();
    assert.deepEqual(f.saved(), before); assert.equal(f.receiver.effects.size, 1);
    assert.equal(f.receiver.stops, 0); assert.equal(f.receipts[0].status, 'pending');
  });
}

test('receipt ACK loss after cleanup-preserving commit does not repeat account finalization', async () => {
  const f = fixture(); await f.start(); await f.terminal('TERMINAL_SUCCESS'); await f.queue(); f.failNextAck();
  await f.finish();
  assert.equal(f.saved().slots[0]?.state, 'CLEANUP_PENDING');
  assert.equal(f.saved().slots[0]?.lastCompletionEventId, 'synthetic-event');
  f.advance();
  // Exercise the durable-completion fast path before independent cleanup removes the owner.
  await f.supervisor.applyCompletedLogins(f.supervisor.controller.signal, 19);
  assert.equal(f.receipts[0].status, 'committed'); assert.equal(f.receiver.finalizeCalls, 1);
  assert.equal(f.receiver.effects.size, 1); await f.tick(); assert.equal(f.receiver.stops, 1);
});

for (const failure of ['before', 'after'] as const) {
  test(`completion ${failure}-write failure retains cleanup through serialized restart`, async () => {
    const f = fixture(); await f.start(); await f.terminal('TERMINAL_SUCCESS'); await f.queue(); f.failNextWrite(failure);
    await f.finish();
    assert.equal(f.saved().slots[0]?.state, 'CLEANUP_PENDING');
    f.advance(); const restarted = await f.restart();
    await restarted.applyCompletedLogins(restarted.controller.signal, 19);
    assert.equal(f.saved().slots[0]?.state, 'CLEANUP_PENDING');
    assert.equal(f.saved().slots[0]?.accountState, 'consumed_success');
    assert.equal(f.receipts[0].status, 'committed'); assert.equal(f.receiver.effects.size, 1);
    assert.equal(f.receiver.finalizeCalls, failure === 'before' ? 2 : 1);
    await f.tick(restarted); assert.equal(f.receiver.stops, 1);
  });
}

test('saved success starts cleanup while obsolete login tasks remain pending', async () => {
  const f = fixture();
  const held = deferred();
  let cancelled = 0;
  let oldTaskSettled = false;
  try {
    await f.start();
    await f.terminal('TERMINAL_SUCCESS');
    const key = f.supervisor.reconciliationKey(f.owner);
    const oldTask = held.promise.then(() => { oldTaskSettled = true; });
    f.supervisor.activeSlotTasks.set(1, oldTask);
    f.supervisor.activeReconcileTasks.set(key, oldTask);
    f.supervisor.closedAttemptCancels.set(JSON.stringify([19, f.owner.operationId]), () => { cancelled++; });
    await f.queue();
    for (let i = 0; i < 30 && f.receiver.stops === 0; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(f.receiver.stops, 1, 'durable terminal success must not wait for an obsolete login task');
    assert.equal(cancelled, 1);
    assert.equal(oldTaskSettled, false);
    assert.equal(f.receiver.running, false);
  } finally {
    held.resolve();
    await f.finish();
  }
});

test('saved success stop survives a benign completion checkpoint for the same owner', async () => {
  const f = fixture();
  let stillOwned = false;
  try {
    await f.start();
    await f.terminal('TERMINAL_SUCCESS');
    f.deps.stopOwnedProfile = async (_owner, _signal, valid) => {
      const row = f.supervisor.registry.slots[0];
      row.ownerRevision++;
      row.accountState = 'consumed_success';
      stillOwned = valid?.() === true;
      if (!stillOwned) throw Error('Synthetic Stop cancelled by a completion checkpoint');
      f.receiver.stops++;
      f.receiver.running = false;
    };
    await f.queue();
    f.supervisor.scheduleNoiCleanups(f.supervisor.controller.signal, 19);
    await Promise.allSettled(f.supervisor.activeReconcileTasks.values());
    assert.equal(stillOwned, true, 'completion bookkeeping must preserve the terminal cleanup owner');
    assert.equal(f.receiver.stops, 1);
    assert.equal(f.receiver.running, false);
  } finally {
    await f.finish();
  }
});
