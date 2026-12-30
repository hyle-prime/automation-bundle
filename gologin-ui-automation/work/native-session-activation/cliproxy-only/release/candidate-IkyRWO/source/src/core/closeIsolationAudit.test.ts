import assert from 'node:assert/strict';
import test from 'node:test';
import { AutoCreateSupervisor } from './autoCreateSupervisor.js';
import { AutoCreateProxyPool } from './autoCreateProxyPool.js';
import { emptyAutoCreateRegistry } from './autoCreateRegistry.js';
import type { AutoCreatePersistedSlot, AutoCreateRegistry, AutoCreateProfileState } from './autoCreateTypes.js';
import { finishClosedProfileResources } from './autoCreateProduction.js';

const at = '2026-01-01T00:00:00.000Z';
function slot(index = 1, state: AutoCreateProfileState = 'WORKFLOW_ACTIVE'): AutoCreatePersistedSlot {
  return { slot: index, operationId: 'op-' + index, ownerGeneration: 2, ownerRevision: 1,
    profileId: index.toString(16).padStart(24, '0'), profileName: 'synthetic-' + index,
    state, networkMode: 'noi', noiStage: 'LOGIN_DISPATCHED', accountState: 'login_pending',
    loginAttempts: 1, proxyFailureCount: 0, createdAt: at, updatedAt: at,
    ...(state === 'WORKFLOW_ACTIVE' ? { workflowLeaseId: 'lease-' + index, workflowLeaseState: 'active' as const, workflowLeaseRevision: 1 } : {}) };
}
test('UR-002 late Native release and stale receipt leave reused slot and sibling intact', {timeout: 5000}, async () => {
  const closed = slot(1), sibling = slot(2);
  let durable: AutoCreateRegistry = { ...emptyAutoCreateRegistry(), generation: 2, mode: 'running', slots: [closed, sibling] };
  const native = new Set([closed.operationId, sibling.operationId]);
  const forgotten: string[] = [], errors: string[] = [];
  let acknowledge!: () => void;
  const gate = new Promise<void>(resolve => { acknowledge = resolve; });
  let release: Promise<void> | undefined;
  const deps: any = {
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 0; } }),
    async loadRegistry() { return structuredClone(durable); },
    async saveRegistry(next: AutoCreateRegistry) { durable = structuredClone(next); return structuredClone(next); },
    async inspectPhysicalProfile(row: AutoCreatePersistedSlot) { return row.operationId === closed.operationId ? 'stopped' : 'running'; },
    async inspectProfile() { return 'running'; },
    discardClosedProfiles: true, closedObservationMode: 'enforce',
    async observeOwnedProfilesBatch(rows: AutoCreatePersistedSlot[]) {
      return new Map(rows.map(row => [row.operationId, row.operationId === closed.operationId ? 'stopped' : 'running']));
    },
    async discardClosedProfile(row: AutoCreatePersistedSlot) {
      await finishClosedProfileResources({
        cancel() {},
        async forgetLocal() { forgotten.push(row.operationId); },
        releaseNative() {
          release = gate.then(() => { native.delete(row.operationId); });
          return release;
        },
        reportNativeError() { errors.push(row.operationId); }
      });
    },
    now: () => Date.parse(at), schedule: () => 1, clearSchedule() {}
  };
  const supervisor = new AutoCreateSupervisor(deps);
  const internal = supervisor as any;
  internal.experimentalNoiMode = true;
  await supervisor.tick();
  await Promise.all(internal.activeReconcileTasks.values());
  assert.deepEqual(forgotten, [closed.operationId]);
  assert.deepEqual(durable.slots.map(row => row.operationId), [sibling.operationId]);
  assert.ok(release);
  assert.ok(native.has(closed.operationId));

  // Model reuse explicitly. Admission is outside this isolation check.
  const replacement = { ...slot(3), slot: closed.slot };
  internal.registry.slots.push(replacement);
  native.add(replacement.operationId);
  const before = structuredClone(internal.registry.slots);
  const persisted = structuredClone(durable);
  acknowledge();
  await release;
  assert.equal(await supervisor.recordWorkflowEvent({
    kind: 'TERMINAL_SUCCESS', generation: 2, operationId: closed.operationId,
    profileId: closed.profileId!, workflowLeaseId: 'lease-1', revision: 2, receiptId: 'late'
  }), false);
  assert.deepEqual(internal.registry.slots, before);
  assert.deepEqual(durable, persisted);
  assert.deepEqual(native, new Set([sibling.operationId, replacement.operationId]));
  assert.deepEqual(errors, []);
});

