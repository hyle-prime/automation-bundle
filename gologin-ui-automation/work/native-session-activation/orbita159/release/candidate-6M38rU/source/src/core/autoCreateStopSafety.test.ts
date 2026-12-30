import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function fixture(overrides: Partial<AutoCreateSupervisorDependencies> = {}) {
  const date = new Date(0).toISOString();
  let stored = emptyAutoCreateRegistry(9, date);
  stored.mode = "running";
  stored.generation = 1;
  stored.slots = [{
    slot: 1, operationId: "synthetic-unresolved-owner", ownerGeneration: 1, ownerRevision: 3,
    profileId: "a".repeat(24), profileName: "synthetic-test-owner",
    state: "RUNNING", createdAt: date, updatedAt: date, loginAttempts: 0, proxyFailureCount: 0
  }];
  let aborts = 0, mutations = 0, writes = 0;
  const deps: AutoCreateSupervisorDependencies = {
    proxyPool: new AutoCreateProxyPool({
      async fetchCandidates() { throw new Error("No network in this test"); },
      async probe() { throw new Error("No probe in this test"); }
    }),
    async createProfile() { mutations++; throw new Error("No Create"); },
    async retryProfile() { mutations++; throw new Error("No retry"); },
    async inspectProfile() { return "unknown"; },
    async healthCheck() { return null; },
    async rotateRunningProfile() { mutations++; throw new Error("No rotation"); },
    async stopOwnedProfile() { mutations++; throw new Error("No physical Stop"); },
    async deleteProfileCache() { mutations++; throw new Error("No deletion"); },
    async loadRegistry() { return structuredClone(stored); },
    async saveRegistry(next) { writes++; stored = structuredClone(next); return next; },
    now: () => 0,
    stopDrainTimeoutMs: 15,
    schedule: () => null,
    clearSchedule() {},
    ...overrides
  };
  const supervisor = new AutoCreateSupervisor(deps);
  return { supervisor, get mutations() { return mutations; }, get writes() { return writes; },
    get stored() { return stored; }, recordAbort() { aborts++; }, get aborts() { return aborts; } };
}

async function finite<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Stop failed to finish within the test safety budget")), 1000);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test("drained Stop preserves owner when a browser may still exist", async () => {
  const f = fixture();
  const stopped = await finite(f.supervisor.stop());
  assert.equal(stopped.mode, "stopped");
  assert.equal(stopped.stopCompletion?.phase, "owner-reconciliation");
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("Stop retains a late Create result until its owner is reconciled", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  const result = { profile: { name: "synthetic-test-owner", profileId: "a".repeat(24) }, login: "pending" };
  supervisor.lateCreations.set("synthetic-unresolved-owner", result);
  const stopped = await finite(f.supervisor.stop());
  assert.equal(stopped.stopCompletion?.phase, "owner-reconciliation");
  assert.equal(supervisor.lateCreations.get("synthetic-unresolved-owner"), result);
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("completion received after Stop is persisted for its original owner and survives restart", async () => {
  const storedEvents: any[] = [];
  const completion = deferred<{ login: "success" }>();
  const controlStore = {
    async readWorkflowLease() { return null; }, async pendingCompletions() { return structuredClone(storedEvents); },
    async acceptCompletion(event: any) { storedEvents.push(structuredClone(event)); return event; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>;
  const f = fixture({ controlStore });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a";
  slot.accountCorrelationId = "synthetic-ledger-a";
  const account = { correlationId: "runtime-a", state: "reserved", account: { password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  const profile = { name: slot.profileName, profileId: slot.profileId, accountCorrelationId: slot.accountCorrelationId };
  await supervisor.bindProfileResult(slot, account, { profile, login: "pending", completion: completion.promise }, 1);
  const stopping = f.supervisor.stop();
  await new Promise(resolve => setTimeout(resolve, 30));
  const stopped = await finite(stopping);
  assert.equal(stopped.stopIncomplete?.phase, "drain");
  completion.resolve({ login: "success" });
  await Promise.allSettled([...supervisor.pendingLoginTasks]);
  assert.equal(storedEvents.length, 1);
  assert.equal(storedEvents[0].owner.operationId, "synthetic-unresolved-owner");
  assert.equal(storedEvents[0].accountCorrelationId, "synthetic-ledger-a");
  assert.equal(storedEvents[0].outcome, "success");
  const restarted = fixture({ controlStore, async loadRegistry() { return structuredClone(f.stored); } });
  const loaded = await (restarted.supervisor as any).ensureRegistry();
  assert.equal(loaded.slots[0].operationId, "synthetic-unresolved-owner");
  assert.equal((await controlStore.pendingCompletions())[0].eventId, storedEvents[0].eventId);
  assert.equal(f.mutations, 0);
});

test("a rejected waiter after Stop is retained as unknown for its original owner", async () => {
  const completion = deferred<{ login: "success" }>();
  const durable = new Map<string, any>();
  const controlStore = {
    async readWorkflowLease() { return null; }, async pendingCompletions() { return [...durable.values()]; },
    async acceptCompletion(event: any) { durable.set(event.eventId, structuredClone(event)); return event; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>;
  const f = fixture({ controlStore });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a"; slot.accountCorrelationId = "synthetic-ledger-a";
  const account = { correlationId: "runtime-a", state: "reserved", account: { password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  await supervisor.bindProfileResult(slot, account, { profile: { name: slot.profileName, profileId: slot.profileId,
    accountCorrelationId: slot.accountCorrelationId }, login: "pending", completion: completion.promise }, 1);
  const stopped = await f.supervisor.stop();
  assert.equal(stopped.stopIncomplete?.phase, "drain");
  completion.reject(new Error("synthetic disconnect"));
  await Promise.allSettled([...supervisor.pendingLoginTasks]);
  assert.equal(durable.size, 1);
  const event = [...durable.values()][0];
  assert.equal(event.outcome, "unknown");
  assert.equal(event.owner.operationId, "synthetic-unresolved-owner");
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("late completion after slot reassignment is isolated under its original identity", async () => {
  const completion = deferred<{ login: "success" }>();
  const durable = new Map<string, any>();
  const controlStore = {
    async readWorkflowLease() { return null; }, async pendingCompletions() { return []; },
    async acceptCompletion(event: any) { durable.set(event.eventId, structuredClone(event)); return event; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>;
  const f = fixture({ controlStore });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a"; slot.accountCorrelationId = "synthetic-ledger-a";
  const account = { correlationId: "runtime-a", state: "reserved", account: { password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  await supervisor.bindProfileResult(slot, account, { profile: { name: slot.profileName, profileId: slot.profileId,
    accountCorrelationId: slot.accountCorrelationId }, login: "pending", completion: completion.promise }, 1);
  registry.slots[0] = { ...registry.slots[0], operationId: "replacement", profileId: "b".repeat(24), accountRuntimeId: "runtime-b" };
  const replacement = structuredClone(registry.slots[0]);
  completion.resolve({ login: "success" });
  await Promise.allSettled([...supervisor.pendingLoginTasks]);
  assert.equal(durable.size, 1);
  assert.equal([...durable.values()][0].status, "isolated");
  assert.equal([...durable.values()][0].owner.operationId, "synthetic-unresolved-owner");
  assert.deepEqual(registry.slots[0], replacement);
  assert.equal(f.mutations, 0);
});

test("Stop freezes a legacy owner's generation before incrementing the run", async () => {
  const completion = deferred<{ login: "success" }>();
  const durable = new Map<string, any>();
  const controlStore = {
    async readWorkflowLease() { return null; }, async pendingCompletions() { return [...durable.values()]; },
    async acceptCompletion(event: any) { durable.set(event.eventId, structuredClone(event)); return event; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>;
  const f = fixture({ controlStore });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  delete slot.ownerGeneration;
  slot.accountRuntimeId = "runtime-a"; slot.accountCorrelationId = "synthetic-ledger-a";
  const account = { correlationId: "runtime-a", state: "reserved", account: { password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  await supervisor.bindProfileResult(slot, account, { profile: { name: slot.profileName, profileId: slot.profileId,
    accountCorrelationId: slot.accountCorrelationId }, login: "pending", completion: completion.promise }, 1);
  // Model a legacy slot that was loaded without ownerGeneration.
  delete registry.slots[0].ownerGeneration;
  await f.supervisor.stop();
  completion.resolve({ login: "success" });
  await Promise.allSettled([...supervisor.pendingLoginTasks]);
  assert.equal(f.stored.slots[0]?.ownerGeneration, 1);
  assert.equal(durable.size, 1);
  assert.equal([...durable.values()][0].owner.generation, 1);
  assert.equal(f.mutations, 0);
});

test("Pause and Resume preserve the original generation of a legacy owner", async () => {
  const f = fixture();
  const registry = await (f.supervisor as any).ensureRegistry();
  delete registry.slots[0].ownerGeneration;
  (f.supervisor as any).accounts.set("runtime-a", { correlationId: "runtime-a", state: "reserved",
    account: { username: "fixture@example.invalid", password: "", totpSecret: "" } });
  await f.supervisor.pause();
  assert.equal(f.stored.slots[0]?.ownerGeneration, 1);
  await f.supervisor.resume();
  assert.equal(f.stored.slots[0]?.ownerGeneration, 1);
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("a stopped completion survives a failed store write and Stop retries only the durable receipt", async () => {
  const completion = deferred<{ login: "success" }>();
  const storedEvents: any[] = [];
  let fail = true;
  const controlStore = {
    async readWorkflowLease() { return null; }, async pendingCompletions() { return structuredClone(storedEvents); },
    async acceptCompletion(event: any) { if (fail) throw new Error("synthetic storage outage");
      if (!storedEvents.some(existing => existing.eventId === event.eventId)) storedEvents.push(structuredClone(event));
      return event; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>;
  const f = fixture({ controlStore });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a"; slot.accountCorrelationId = "synthetic-ledger-a";
  const account = { correlationId: "runtime-a", state: "reserved", account: { password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  await supervisor.bindProfileResult(slot, account, { profile: { name: slot.profileName, profileId: slot.profileId,
    accountCorrelationId: slot.accountCorrelationId }, login: "pending", completion: completion.promise }, 1);
  const first = await finite(f.supervisor.stop());
  assert.equal(first.stopIncomplete?.phase, "drain");
  completion.resolve({ login: "success" });
  await Promise.allSettled([...supervisor.pendingLoginTasks]);
  assert.equal(supervisor.stoppedCompletions.size, 1);
  assert.equal(storedEvents.length, 0);
  await assert.rejects(f.supervisor.start({ accountsText: "" }), /STOP_UNCONFIRMED|OWNER_RECONCILE/);
  fail = false;
  const second = await finite(f.supervisor.stop());
  assert.equal(second.stopCompletion?.phase, "owner-reconciliation");
  assert.equal(storedEvents.length, 1);
  assert.equal(storedEvents[0].outcome, "success");
  assert.equal(supervisor.stoppedCompletions.size, 0);
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("receipt commit followed by lost acknowledgement does not create a duplicate on Stop retry", async () => {
  const completion = deferred<{ login: "success" }>();
  const durable = new Map<string, any>();
  let loseAck = true;
  const controlStore = {
    async readWorkflowLease() { return null; }, async pendingCompletions() { return [...durable.values()]; },
    async acceptCompletion(event: any) {
      if (!durable.has(event.eventId)) durable.set(event.eventId, structuredClone(event));
      if (loseAck) { loseAck = false; throw new Error("synthetic lost acknowledgement"); }
      return structuredClone(durable.get(event.eventId));
    }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>;
  const f = fixture({ controlStore });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a"; slot.accountCorrelationId = "synthetic-ledger-a";
  const account = { correlationId: "runtime-a", state: "reserved", account: { password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  await supervisor.bindProfileResult(slot, account, { profile: { name: slot.profileName, profileId: slot.profileId,
    accountCorrelationId: slot.accountCorrelationId }, login: "pending", completion: completion.promise }, 1);
  await f.supervisor.stop();
  completion.resolve({ login: "success" });
  await Promise.allSettled([...supervisor.pendingLoginTasks]);
  assert.equal(durable.size, 1);
  assert.equal(supervisor.stoppedCompletions.size, 1);
  await f.supervisor.stop();
  assert.equal(durable.size, 1);
  assert.equal(supervisor.stoppedCompletions.size, 0);
  assert.equal([...durable.values()][0].owner.operationId, "synthetic-unresolved-owner");
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("completion arriving during Stop intent persistence is retained before Stop acknowledges", async () => {
  const completion = deferred<{ login: "success" }>();
  const entered = deferred<void>();
  const release = deferred<void>();
  const storedEvents: any[] = [];
  let disk: any;
  const controlStore = {
    async readWorkflowLease() { return null; }, async pendingCompletions() { return structuredClone(storedEvents); },
    async acceptCompletion(event: any) { storedEvents.push(structuredClone(event)); return event; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>;
  const f = fixture({ controlStore, stopDrainTimeoutMs: 1000,
    async saveRegistry(next, operationId) {
      if (operationId.startsWith("stop-intent-")) { entered.resolve(); await release.promise; }
      disk = structuredClone(next); return structuredClone(next);
    } });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a"; slot.accountCorrelationId = "synthetic-ledger-a";
  const account = { correlationId: "runtime-a", state: "reserved", account: { password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  await supervisor.bindProfileResult(slot, account, { profile: { name: slot.profileName, profileId: slot.profileId,
    accountCorrelationId: slot.accountCorrelationId }, login: "pending", completion: completion.promise }, 1);
  const stopping = f.supervisor.stop();
  await entered.promise;
  completion.resolve({ login: "success" });
  await Promise.allSettled([...supervisor.pendingLoginTasks]);
  assert.equal(storedEvents.length, 1);
  assert.equal(storedEvents[0].owner.operationId, slot.operationId);
  release.resolve();
  const stopped = await stopping;
  assert.equal(stopped.stopCompletion?.phase, "owner-reconciliation");
  assert.equal(disk.slots[0].operationId, "synthetic-unresolved-owner");
  assert.equal(storedEvents[0].outcome, "success");
  assert.equal(f.mutations, 0);
});

test("Stop persists a late confirmed profile identity for restart without claiming completion", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  registry.slots[0].profileName = undefined;
  registry.slots[0].profileId = undefined;
  registry.slots[0].state = "CREATE_UNKNOWN";
  supervisor.lateCreations.set("synthetic-unresolved-owner", {
    profile: { name: "late-profile", profileId: "b".repeat(24) }, login: "pending"
  });
  const result = await f.supervisor.stop();
  assert.equal(result.stopCompletion?.phase, "owner-reconciliation");
  assert.equal(f.stored.slots[0]?.profileName, "late-profile");
  assert.equal(f.stored.slots[0]?.profileId, "b".repeat(24));
  assert.equal(f.stored.slots[0]?.state, "STALE_ISOLATED");
  const restarted = fixture({ async loadRegistry() { return structuredClone(f.stored); } });
  const loaded = await (restarted.supervisor as any).ensureRegistry();
  assert.equal(loaded.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(loaded.slots[0]?.profileId, "b".repeat(24));
  assert.equal(loaded.slots[0]?.state, "STALE_ISOLATED");
  assert.equal(f.mutations, 0);
});

test("Stop rejects a conflicting late Create identity without overwriting its owner", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  supervisor.lateCreations.set("synthetic-unresolved-owner", {
    profile: { name: "different-profile", profileId: "b".repeat(24) }, login: "pending"
  });
  const stopped = await f.supervisor.stop();
  assert.equal(stopped.stopIncomplete?.phase, "stop-intent");
  assert.equal(f.stored.slots[0]?.profileId, "a".repeat(24));
  assert.equal(f.stored.slots[0]?.profileName, "synthetic-test-owner");
  assert.equal(supervisor.lateCreations.size, 1);
  assert.equal(f.mutations, 0);
});

test("a late login callback from an earlier attempt cannot reach durable completion", async () => {
  let received = 0;
  const f = fixture({ controlStore: {
    async readWorkflowLease() { return null; },
    async acceptCompletion(event: any) { received++; return event; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]> });
  const registry = await (f.supervisor as any).ensureRegistry();
  const slot = registry.slots[0];
  slot.loginAttempts = 2;
  slot.accountRuntimeId = "current-account";
  const account = { correlationId: "current-account" };
  (f.supervisor as any).accounts.set("current-account", account);
  await (f.supervisor as any).acceptCompletedLogin(slot, account,
    { name: slot.profileName, profileId: slot.profileId }, { login: "success" }, 1);
  assert.equal(received, 0);
  assert.equal((f.supervisor as any).completedLogins.size, 0);
  assert.equal(f.mutations, 0);
});

test("bridge receipt persists only for the exact owner, profile and attempt", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountCorrelationId = "synthetic_correlation_12345"; slot.loginAttempts = 1;
  const owner = { operationId: slot.operationId, generation: 1, slot: 1, attempt: 1 };
  const observation = { profileId: slot.profileId, loginAttemptId: "fixture_attempt_1", state: "logged_in" as const, status: "login_success" as const };
  const durable = new Map<string, unknown>();
  const store = { async record(identity: any, state: string, status: string) {
    durable.set(identity.operationId, { identity: structuredClone(identity), state, status }); return "stored" as const;
  } };
  assert.equal(await f.supervisor.persistBridgeLoginReceipt(owner, slot.profileName, observation, store), true);
  assert.equal(durable.size, 1);
  assert.equal(await f.supervisor.persistBridgeLoginReceipt({ ...owner, attempt: 2 }, slot.profileName, observation, store), false);
  assert.equal(await f.supervisor.persistBridgeLoginReceipt(owner, slot.profileName, { ...observation, profileId: "b".repeat(24) }, store), false);
  assert.equal(durable.size, 1);
});

test("a delayed receipt write does not hold the state writer or acknowledge a replaced owner", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountCorrelationId = "synthetic_correlation_12345"; slot.loginAttempts = 1;
  const owner = { operationId: slot.operationId, generation: 1, slot: 1, attempt: 1 };
  const observation = { profileId: slot.profileId, loginAttemptId: "fixture_attempt_1", state: "logged_in" as const, status: "login_success" as const };
  const started = deferred<void>(), release = deferred<void>();
  const durable: any[] = [];
  const store = { async record(identity: any, state: string, status: string) {
    started.resolve(); await release.promise;
    durable.push({ identity: structuredClone(identity), state, status }); return "stored" as const;
  } };
  const pending = f.supervisor.persistBridgeLoginReceipt(owner, slot.profileName, observation, store);
  await started.promise;
  try {
    await finite(supervisor.withStateWriter(async () => {
      registry.slots[0] = { ...slot, operationId: "replacement-owner", ownerGeneration: 2 };
    }));
  } finally { release.resolve(); }
  assert.equal(await pending, false);
  assert.equal(durable.length, 1);
  assert.equal(durable[0].identity.operationId, owner.operationId);
  assert.equal(registry.slots[0].operationId, "replacement-owner");
});

test("expired owner with unknown profile retains ownership without finalizing its account", async () => {
  let finalized = 0;
  const f = fixture({ now: () => 20 * 60_000 + 1,
    async finalizeUnconfirmedAccount() { finalized++; } });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  delete slot.profileId; delete slot.profileName;
  slot.state = "CREATE_UNKNOWN"; slot.accountCorrelationId = "synthetic_correlation_12345";
  const result = await supervisor.expireOwnedSlot(structuredClone(slot), new AbortController().signal, 1);
  assert.equal(result, true);
  assert.equal(finalized, 0);
  assert.equal(f.mutations, 0);
  assert.equal(f.stored.slots.length, 1);
  assert.equal(f.stored.slots[0].operationId, slot.operationId);
  assert.equal(f.stored.slots[0].state, "STALE_ISOLATED");
});

test("expired deadline stops the verified owner once and retains its active workflow lease", async () => {
  let physical = "running", stopCount = 0;
  const f = fixture({ now: () => 20 * 60_000 + 1,
    async stopOwnedProfile(_slot, _signal, shouldMutate) {
      assert.equal(shouldMutate?.(), true); stopCount++; physical = "stopped";
    } });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.workflowLeaseState = "active"; slot.workflowLeaseId = "synthetic-lease"; slot.workflowLeaseRevision = 1;
  let lostEvents = 0;
  supervisor.recordWorkflowEvent = async () => { lostEvents++; return true; };
  assert.equal(await supervisor.expireOwnedSlot(structuredClone(slot), new AbortController().signal, 1), true);
  assert.equal(lostEvents, 0);
  assert.equal(stopCount, 1);
  assert.equal(physical, "stopped");
  assert.equal(f.mutations, 0);
  assert.equal(f.stored.slots[0].workflowLeaseState, "active");
  assert.equal(f.stored.slots[0].operationId, slot.operationId);
  assert.equal(f.stored.slots[0].deadlineStopDispatch, "may_have_run");
  await supervisor.expireOwnedSlot(structuredClone(supervisor.registry.slots[0]), new AbortController().signal, 1);
  assert.equal(stopCount, 1);
});

test("a lost deadline Stop response keeps the owner and never reissues Stop", async () => {
  let calls = 0;
  const f = fixture({ now: () => 20 * 60_000 + 1,
    async stopOwnedProfile() { calls++; throw new Error("unknown result"); } });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.workflowLeaseState = "active"; slot.workflowLeaseId = "synthetic-lease"; slot.workflowLeaseRevision = 1;
  await supervisor.expireOwnedSlot(structuredClone(slot), new AbortController().signal, 1);
  await supervisor.expireOwnedSlot(structuredClone(supervisor.registry.slots[0]), new AbortController().signal, 1);
  assert.equal(calls, 1);
  assert.equal(f.stored.slots[0].deadlineStopDispatch, "may_have_run");
  assert.equal(f.stored.slots[0].workflowLeaseState, "active");
});

test("Nối expiry scheduler dispatches one Stop for an expired verified owner", async () => {
  let physical = "running", calls = 0;
  const f = fixture({ now: () => 20 * 60_000 + 1,
    async stopOwnedProfile() { calls++; physical = "stopped"; } });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.networkMode = "noi"; slot.workflowLeaseState = "active";
  slot.workflowLeaseId = "synthetic-lease"; slot.workflowLeaseRevision = 1;
  supervisor.scheduleNoiExpiryChecks(new AbortController().signal, 1);
  await Promise.all([...supervisor.activeReconcileTasks.values()]);
  assert.equal(calls, 1);
  assert.equal(physical, "stopped");
  assert.equal(f.stored.slots[0].operationId, slot.operationId);
  assert.equal(f.stored.slots[0].deadlineStopDispatch, "may_have_run");
});

test("failed isolation write keeps an expired unidentified owner and does not finalize it", async () => {
  let finalized = 0;
  const f = fixture({ now: () => 20 * 60_000 + 1,
    async saveRegistry() { throw new Error("synthetic storage failure"); },
    async finalizeUnconfirmedAccount() { finalized++; } });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  delete slot.profileId; delete slot.profileName;
  slot.state = "CREATE_UNKNOWN"; slot.accountCorrelationId = "synthetic_correlation_12345";
  await assert.rejects(supervisor.expireOwnedSlot(structuredClone(slot), new AbortController().signal, 1));
  assert.equal(finalized, 0);
  assert.equal(f.mutations, 0);
  assert.equal(supervisor.registry.slots[0].operationId, slot.operationId);
  assert.equal(supervisor.registry.slots[0].state, "CREATE_UNKNOWN");
});

test("an isolated completion waiting for the writer cannot isolate a newer attempt", async () => {
  const entered = deferred<void>(), release = deferred<void>();
  const f = fixture({ controlStore: {
    async readWorkflowLease() { return null; },
    async acceptCompletion(event: any) { return { ...event, status: "isolated" }; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]> });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.loginAttempts = 1; slot.accountRuntimeId = "runtime-a";
  const account = { correlationId: "runtime-a" };
  supervisor.accounts.set(account.correlationId, account);
  const original = supervisor.withStateWriter.bind(supervisor);
  supervisor.withStateWriter = async (action: () => Promise<unknown>) => {
    entered.resolve(); await release.promise; return original(action);
  };
  const pending = supervisor.acceptCompletedLogin(slot, account,
    { name: slot.profileName, profileId: slot.profileId }, { login: "success" }, 1);
  await entered.promise;
  registry.slots[0] = { ...registry.slots[0], loginAttempts: 2, state: "LOGIN_PENDING" };
  release.resolve(); await pending;
  assert.equal(registry.slots[0].loginAttempts, 2);
  assert.equal(registry.slots[0].state, "LOGIN_PENDING");
  assert.equal(f.mutations, 0);
});

test("a late profile result cannot overwrite a replacement owner's runtime handle", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const oldSlot = structuredClone(registry.slots[0]);
  registry.slots[0] = { ...registry.slots[0], operationId: "replacement-operation", profileId: "b".repeat(24) };
  const replacement = { name: "replacement", profileId: "b".repeat(24), proxyEndpoint: "" };
  supervisor.runtimeProfiles.set(1, replacement);
  const account = { correlationId: "old-account", state: "reserved" };
  await assert.rejects(supervisor.bindProfileResult(oldSlot, account,
    { profile: { name: "old", profileId: "a".repeat(24), proxyEndpoint: "" }, login: "success" }, 1));
  assert.equal(supervisor.runtimeProfiles.get(1), replacement);
  assert.equal(registry.slots[0].operationId, "replacement-operation");
  assert.equal(f.mutations, 0);
});

test("a profile result with a conflicting durable account identity cannot be bound", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a";
  slot.accountCorrelationId = "ledger-a";
  const before = structuredClone(slot);
  const account = { correlationId: "runtime-a", state: "reserved" };
  await assert.rejects(supervisor.bindProfileResult(slot, account, {
    profile: { name: slot.profileName, profileId: slot.profileId, proxyEndpoint: "",
      accountCorrelationId: "ledger-b", accountJobId: slot.operationId },
    accountCorrelationId: "ledger-b", login: "success"
  }, 1));
  assert.deepEqual(registry.slots[0], before);
  assert.equal(supervisor.runtimeProfiles.size, 0);
  assert.equal(f.mutations, 0);
});

test("a profile result with conflicting name cannot rewrite the reserved identity", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a";
  const account = { correlationId: "runtime-a", state: "reserved" };
  supervisor.accounts.set(account.correlationId, account);
  const before = structuredClone(slot);
  await assert.rejects(supervisor.bindProfileResult(slot, account, {
    profile: { name: "different-profile", profileId: slot.profileId, proxyEndpoint: "" }, login: "success"
  }, 1));
  assert.deepEqual(registry.slots[0], before);
  assert.equal(supervisor.runtimeProfiles.size, 0);
  assert.equal(f.mutations, 0);
});

test("a profile result from an older login attempt cannot regress the owner", async () => {
  const f = fixture();
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a";
  slot.loginAttempts = 2;
  const account = { correlationId: "runtime-a", state: "reserved" };
  supervisor.accounts.set(account.correlationId, account);
  const before = structuredClone(slot);
  await assert.rejects(supervisor.bindProfileResult(slot, account, {
    profile: { name: slot.profileName, profileId: slot.profileId, proxyEndpoint: "" }, login: "success"
  }, 1));
  assert.deepEqual(registry.slots[0], before);
  assert.equal(supervisor.runtimeProfiles.size, 0);
});

test("a rejected login waiter records an unknown outcome rather than inventing failure", async () => {
  const completion = deferred<{ login: "success" }>();
  const durable: any[] = [];
  const f = fixture({ controlStore: {
    async readWorkflowLease() { return null; },
    async acceptCompletion(event: any) { durable.push(structuredClone(event)); return event; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]> });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.accountRuntimeId = "runtime-a"; slot.accountCorrelationId = "synthetic-ledger-a";
  const account = { correlationId: "runtime-a", state: "reserved", account: { password: "", totpSecret: "" } };
  supervisor.accounts.set(account.correlationId, account);
  await supervisor.bindProfileResult(slot, account, { profile: { name: slot.profileName, profileId: slot.profileId,
    accountCorrelationId: slot.accountCorrelationId }, login: "pending", completion: completion.promise }, 1);
  completion.reject(new Error("synthetic disconnected waiter"));
  await Promise.allSettled([...supervisor.pendingLoginTasks]);
  assert.equal(durable.length, 1);
  assert.equal(durable[0].outcome, "unknown");
  assert.equal(f.mutations, 0);
});

test("a persisted completion from an earlier attempt cannot finalize the current attempt", async () => {
  let finalizes = 0;
  const marks: Array<{ eventId: string; status: string }> = [];
  const f = fixture({
    async finalizeAccount() { finalizes++; return { receiptId: "fixture-receipt" }; },
    controlStore: {
      async readWorkflowLease() { return null; },
      async pendingCompletions() { return []; },
      async markCompletion(eventId: string, status: string) { marks.push({ eventId, status }); }
    } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>
  });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.loginAttempts = 2;
  slot.accountRuntimeId = "synthetic-account";
  supervisor.accounts.set(slot.accountRuntimeId, { correlationId: slot.accountRuntimeId, state: "login_pending" });
  supervisor.completedLogins.set(1, { operationId: slot.operationId, ownerGeneration: 1,
    attemptId: `${slot.operationId}:login:1`, accountRuntimeId: slot.accountRuntimeId,
    profile: { name: slot.profileName, profileId: slot.profileId }, login: "success", eventId: "old-event" });
  await supervisor.applyCompletedLogins(new AbortController().signal, 1);
  assert.equal(finalizes, 0);
  assert.equal(registry.slots[0].loginAttempts, 2);
  assert.equal(registry.slots[0].state, "RUNNING");
  assert.deepEqual(marks, [{ eventId: "old-event", status: "isolated" }]);
  assert.equal(f.mutations, 0);
});

test("isolating an old completion cannot delete the replacement completion", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const f = fixture({ controlStore: {
    async readWorkflowLease() { return null; },
    async pendingCompletions() { return []; },
    async markCompletion() { entered.resolve(); await release.promise; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]> });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.loginAttempts = 2;
  slot.accountRuntimeId = "new-account";
  supervisor.accounts.set("new-account", { correlationId: "new-account", state: "login_pending" });
  supervisor.completedLogins.set(1, { operationId: slot.operationId, ownerGeneration: 1,
    attemptId: `${slot.operationId}:login:1`, accountRuntimeId: "new-account",
    profile: { name: slot.profileName, profileId: slot.profileId }, login: "success", eventId: "old-event" });
  supervisor.pendingLoginSlots.add(1);
  const applying = supervisor.applyCompletedLogins(new AbortController().signal, 1);
  await entered.promise;
  const replacement = { operationId: slot.operationId, attemptId: `${slot.operationId}:login:2` };
  supervisor.completedLogins.set(1, replacement);
  release.resolve();
  await applying;
  assert.equal(supervisor.completedLogins.get(1), replacement);
  assert.equal(supervisor.pendingLoginSlots.has(1), true);
  assert.equal(slot.loginAttempts, 2);
  assert.equal(f.mutations, 0);
});

test("a delayed completion acknowledgement cannot delete the next attempt", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const f = fixture({ controlStore: {
    async readWorkflowLease() { return null; },
    async pendingCompletions() { return []; },
    async markCompletion() { entered.resolve(); await release.promise; }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]> });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.loginAttempts = 1;
  slot.accountRuntimeId = "synthetic-account";
  supervisor.accounts.set(slot.accountRuntimeId, { correlationId: slot.accountRuntimeId, state: "login_pending" });
  supervisor.completedLogins.set(1, { operationId: slot.operationId, ownerGeneration: 1,
    attemptId: `${slot.operationId}:login:1`, accountRuntimeId: slot.accountRuntimeId,
    profile: { name: slot.profileName, profileId: slot.profileId }, login: "unknown", eventId: "old-event" });
  supervisor.pendingLoginSlots.add(1);
  const applying = supervisor.applyCompletedLogins(new AbortController().signal, 1);
  await entered.promise;
  const replacement = { operationId: slot.operationId, attemptId: `${slot.operationId}:login:2` };
  supervisor.completedLogins.set(1, replacement);
  release.resolve();
  await applying;
  assert.equal(supervisor.completedLogins.get(1), replacement);
  assert.equal(supervisor.pendingLoginSlots.has(1), true);
  assert.equal(f.mutations, 0);
});

test("a finalized old attempt cannot change a newer attempt while finalization waits", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const receipts: string[] = [];
  const f = fixture({
    async finalizeAccount() { entered.resolve(); await release.promise; receipts.push("old-attempt"); return { receiptId: "old-receipt" }; },
    controlStore: {
      async readWorkflowLease() { return null; }, async pendingCompletions() { return []; },
      async markCompletion() {}
    } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>
  });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const slot = registry.slots[0];
  slot.loginAttempts = 1;
  slot.accountRuntimeId = "synthetic-account";
  supervisor.accounts.set(slot.accountRuntimeId, { correlationId: slot.accountRuntimeId, state: "login_pending" });
  supervisor.completedLogins.set(1, { operationId: slot.operationId, ownerGeneration: 1,
    attemptId: `${slot.operationId}:login:1`, accountRuntimeId: slot.accountRuntimeId,
    profile: { name: slot.profileName, profileId: slot.profileId }, login: "success", eventId: "old-event" });
  const applying = supervisor.applyCompletedLogins(new AbortController().signal, 1);
  await entered.promise;
  slot.loginAttempts = 2;
  slot.state = "LOGIN_PENDING";
  release.resolve();
  await applying;
  assert.deepEqual(receipts, ["old-attempt"]);
  assert.equal(registry.slots[0].loginAttempts, 2);
  assert.equal(registry.slots[0].state, "LOGIN_PENDING");
  assert.notEqual(registry.slots[0].accountState, "consumed_success");
  assert.equal(f.mutations, 0);
});

test("a completion persisted late cannot overwrite a replacement owner's completion", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const durableEvents: any[] = [];
  const f = fixture({ controlStore: {
    async readWorkflowLease() { return null; },
    async acceptCompletion(event: any) {
      entered.resolve(); await release.promise; durableEvents.push(structuredClone(event)); return event;
    }
  } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]> });
  const supervisor = f.supervisor as any;
  const registry = await supervisor.ensureRegistry();
  const oldSlot = registry.slots[0];
  oldSlot.loginAttempts = 1;
  oldSlot.accountRuntimeId = "old-account";
  const account = { correlationId: "old-account" };
  supervisor.accounts.set(account.correlationId, account);
  const finishing = supervisor.acceptCompletedLogin(oldSlot, account,
    { name: oldSlot.profileName, profileId: oldSlot.profileId }, { login: "success" }, 1);
  await entered.promise;
  registry.slots[0] = { ...oldSlot, operationId: "new-operation", ownerGeneration: 2 };
  const replacement = { operationId: "new-operation" };
  supervisor.completedLogins.set(1, replacement);
  release.resolve();
  await finishing;
  assert.equal(supervisor.completedLogins.get(1), replacement);
  assert.equal(registry.slots[0].operationId, "new-operation");
  assert.equal(durableEvents.length, 1);
  assert.equal(durableEvents[0].owner.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("legacy Stop returns with an uncooperative tick and retains the unresolved owner", async () => {
  const entered = deferred<void>();
  const blocked = deferred<"unknown">();
  const f = fixture({ async inspectProfile(_slot, signal) {
    signal.addEventListener("abort", () => f.recordAbort(), { once: true });
    entered.resolve();
    return blocked.promise;
  } });
  const tick = f.supervisor.tick();
  await entered.promise;
  const first = f.supervisor.stop();
  assert.equal(f.supervisor.stop(), first, "a concurrent Stop must not initiate another drain");
  const stopped = await finite(first);
  assert.equal(stopped.mode, "stopped");
  assert.equal(stopped.busy, true);
  assert.equal(stopped.stopCompletion, undefined);
  assert.equal(stopped.stopIncomplete?.phase, "drain");
  assert.ok((stopped.stopIncomplete?.pendingTasks ?? 0) >= 1,
    "every unresolved scheduler/reconciliation task remains recorded at the Stop deadline");
  assert.equal(stopped.stopIncomplete?.retainedOwnerSlots, 1);
  assert.equal(f.stored.slots.length, 1);
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.aborts, 1);
  assert.equal(f.mutations, 0);
  await assert.rejects(f.supervisor.start({ accountsText: "" }), /STOP_UNCONFIRMED/);
  await assert.rejects(f.supervisor.resume(), /STOP_UNCONFIRMED/);
  const stillPending = await finite(f.supervisor.stop());
  assert.equal(stillPending.stopIncomplete?.phase, "drain");
  assert.equal(f.stored.slots.length, 1);
  assert.equal(f.mutations, 0);
  blocked.resolve("unknown");
  await tick;
  const completed = await finite(f.supervisor.stop());
  assert.equal(completed.stopIncomplete, undefined);
  assert.equal(completed.stopCompletion?.phase, "owner-reconciliation");
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("legacy Stop has a bounded registry-read failure and does not imply no owners", async () => {
  const f = fixture({ async loadRegistry() { return new Promise(() => {}); } });
  const stopped = await finite(f.supervisor.stop());
  assert.deepEqual(stopped.stopIncomplete, { phase: "registry", pendingTasks: 0 });
  assert.equal(f.writes, 0);
  assert.equal(f.mutations, 0);
  await assert.rejects(f.supervisor.resume(), /STOP_UNCONFIRMED/);
});

test("legacy Stop has a bounded persist failure before attempting to drain", async () => {
  const f = fixture({ async saveRegistry() { return new Promise(() => {}); } });
  const stopped = await finite(f.supervisor.stop());
  assert.deepEqual(stopped.stopIncomplete, { phase: "stop-intent", pendingTasks: 0, retainedOwnerSlots: 1 });
  assert.equal(f.mutations, 0);
  assert.equal(f.stored.mode, "running", "the in-flight write is not a durable Stop");
  assert.equal(f.stored.slots.length, 1);
  await assert.rejects(f.supervisor.resume(), /STOP_UNCONFIRMED/);
});

test("cooperative Stop retains unverified ownership without closing its browser", async () => {
  const entered = deferred<void>();
  const f = fixture({ async inspectProfile(_slot, signal) {
    entered.resolve();
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve("unknown"), { once: true }));
  } });
  const tick = f.supervisor.tick();
  await entered.promise;
  const stopped = await finite(f.supervisor.stop());
  await tick;
  assert.equal(stopped.stopIncomplete, undefined);
  assert.equal(stopped.mode, "stopped");
  assert.deepEqual(stopped.stopCompletion, {
    phase: "owner-reconciliation", generation: stopped.generation, retainedOwnerSlots: 1
  });
  assert.deepEqual((await f.supervisor.status()).stopCompletion, stopped.stopCompletion);
  assert.equal(stopped.reservedSlots, 1);
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.mutations, 0);
});

test("safety V2 reports a pending worker without removing task bookkeeping or ownership", async () => {
  const f = fixture({
    controlStore: { async readWorkflowLease() { return null; } } as unknown as NonNullable<AutoCreateSupervisorDependencies["controlStore"]>
  });
  const worker = deferred<void>();
  const active = (f.supervisor as unknown as { activeSlotTasks: Map<number, Promise<void>> }).activeSlotTasks;
  active.set(1, worker.promise);
  try {
    const stopped = await finite(f.supervisor.stop());
    assert.deepEqual(stopped.stopIncomplete, { phase: "drain", pendingTasks: 1, retainedOwnerSlots: 1 });
    assert.equal(active.get(1), worker.promise);
    assert.equal(f.stored.slots[0]?.profileId, "a".repeat(24));
    assert.equal(f.mutations, 0);
  } finally {
    worker.resolve();
  }
});

test("owner-free Stop reports completion only after the empty registry was saved", async () => {
  const empty = emptyAutoCreateRegistry(9);
  const f = fixture({ async loadRegistry() { return structuredClone(empty); } });
  const stopped = await finite(f.supervisor.stop());
  assert.equal(stopped.stopIncomplete, undefined);
  assert.deepEqual(stopped.stopCompletion, {
    phase: "complete", generation: stopped.generation, retainedOwnerSlots: 0
  });
  assert.equal(f.stored.generation, stopped.generation);
  assert.deepEqual(f.stored.slots, []);
  assert.equal(f.stored.mode, "stopped");
  assert.equal(f.writes, 2, "Stop intent and final empty registry were saved");
  assert.equal(f.mutations, 0);
});

test("Stop cannot clear an owner that appears before the reset writer executes", async () => {
  const empty = emptyAutoCreateRegistry(9);
  const f = fixture({ async loadRegistry() { return structuredClone(empty); } });
  const supervisor = f.supervisor as any;
  const originalWriter = supervisor.withStateWriter.bind(supervisor);
  let calls = 0;
  supervisor.withStateWriter = (action: () => Promise<unknown>) => originalWriter(async () => {
    calls++;
    if (calls === 2) {
      const owner = {
        slot: 1, operationId: "late-owner", profileId: "b".repeat(24), state: "RUNNING",
        loginAttempts: 0, proxyFailureCount: 0, createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString()
      };
      supervisor.registry.slots.push(owner);
      f.stored.slots.push(structuredClone(owner) as typeof f.stored.slots[number]);
    }
    return action();
  });
  const result = await finite(f.supervisor.stop());
  assert.notEqual(result.stopCompletion?.phase, "complete");
  assert.equal((await f.supervisor.status()).slots[0]?.operationId, "op-abe7ff633744b2b8505887cb7ddd5b743ddacd42f14024eedee83016233cff01");
  assert.equal(f.stored.slots[0]?.operationId, "late-owner");
  assert.equal(f.mutations, 0);
});

test("an empty registry reset that has not persisted is not a completed Stop", async () => {
  const empty = emptyAutoCreateRegistry(9);
  const inFlight = deferred<void>();
  const f = fixture({
    async loadRegistry() { return structuredClone(empty); },
    async saveRegistry(next, operationId) {
      if (operationId.startsWith("stop-reset-")) await inFlight.promise;
      return next;
    }
  });
  try {
    const stopped = await finite(f.supervisor.stop());
    assert.equal(stopped.stopCompletion, undefined);
    assert.deepEqual(stopped.stopIncomplete, { phase: "reset", pendingTasks: 0, retainedOwnerSlots: 0 });
    assert.equal(f.mutations, 0);
  } finally {
    inFlight.resolve();
  }
});

test("drained Stop preserves detached evidence and advances the generation", async () => {
  const f = fixture();
  const registry = await (f.supervisor as any).ensureRegistry();
  registry.detachedNoiOwners = [{ ...registry.slots[0], operationId: "old-detached", profileId: "b".repeat(24) }];
  registry.detachedNoiLoginOwners = [{ ...registry.slots[0], operationId: "old-login", profileId: "c".repeat(24) }];
  registry.noiOfferReceipts = [{ operationId: "old-terminal" }];
  const [a, b] = await Promise.all([f.supervisor.stop(), f.supervisor.stop()]);
  assert.equal(a, b);
  assert.equal(a.generation, 2);
  assert.equal(a.stopCompletion?.phase, "owner-reconciliation");
  assert.equal(f.stored.slots[0]?.operationId, "synthetic-unresolved-owner");
  assert.equal(f.stored.detachedNoiOwners?.[0]?.operationId, "old-detached");
  assert.equal(f.stored.detachedNoiLoginOwners?.[0]?.operationId, "old-login");
  assert.equal(f.stored.noiOfferReceipts?.[0]?.operationId, "old-terminal");
  assert.equal(f.writes, 1);
  assert.equal(f.mutations, 0);
});

test("failed owner-free final reset does not report completion", async () => {
  const empty = emptyAutoCreateRegistry(9);
  const f = fixture({ async loadRegistry() { return structuredClone(empty); }, async saveRegistry(next, operationId) {
    if (operationId.startsWith("stop-reset-")) throw new Error("fixture write failure");
    return structuredClone(next);
  } });
  const stopped = await f.supervisor.stop();
  assert.equal(stopped.stopIncomplete?.phase, "reset");
  assert.equal(stopped.stopCompletion, undefined);
  assert.deepEqual(stopped.slots, []);
  assert.equal(f.mutations, 0);
});

test("a stale completion after Stop cannot modify the retained owner", async () => {
  const f = fixture();
  const registry = await (f.supervisor as any).ensureRegistry();
  const oldSlot = structuredClone(registry.slots[0]);
  await f.supervisor.stop();
  const retained = structuredClone(f.stored.slots);
  await (f.supervisor as any).acceptCompletedLogin(oldSlot,
    { correlationId: "old-account" }, { name: oldSlot.profileName, profileId: oldSlot.profileId },
    { login: "success" }, 1);
  assert.deepEqual(f.stored.slots, retained);
  assert.equal((f.supervisor as any).completedLogins.size, 0);
  assert.equal(f.mutations, 0);
});

test("deadline Stop refuses an owner revision change while the receiver waits", async () => {
  const ready = deferred<void>(), resume = deferred<void>();
  const receiver = { running: true };
  const f = fixture({ now: () => 20 * 60_000,
    async stopOwnedProfile(_slot, _signal, allowed) {
      ready.resolve();
      await resume.promise;
      if (!allowed?.()) throw new Error("stale");
      receiver.running = false;
    } });
  const s = f.supervisor as any;
  const registry = await s.ensureRegistry();
  const pending = s.expireOwnedSlot(structuredClone(registry.slots[0]), new AbortController().signal, 1);
  await finite(ready.promise);
  s.registry.slots[0].ownerRevision++;
  resume.resolve();
  await finite(pending);
  assert.equal(receiver.running, true);
  assert.equal(s.registry.slots.length, 1);
});

test("deadline Stop cannot release an owner on UI-only absence", async () => {
  const receiver = { running: true, requested: false };
  const f = fixture({ now: () => 20 * 60_000,
    async stopOwnedProfile() { receiver.requested = true; },
    async inspectProfile() { return "stopped"; } });
  const s = f.supervisor as any;
  const slot = structuredClone((await s.ensureRegistry()).slots[0]);
  await s.expireOwnedSlot(slot, new AbortController().signal, 1);
  assert.deepEqual(receiver, { running: true, requested: true });
  assert.equal(f.stored.slots.length, 1);
  assert.equal(f.stored.slots[0].operationId, slot.operationId);
});

test("deadline Stop never replaces an existing uncertain close intent", async () => {
  const receiver = { running: true };
  const f = fixture({ now: () => 20 * 60_000,
    async stopOwnedProfile() { receiver.running = false; } });
  const s = f.supervisor as any;
  const slot = (await s.ensureRegistry()).slots[0];
  slot.closeIntentId = "previous-unknown";
  slot.state = "CLEANUP_PENDING";
  await s.expireOwnedSlot(structuredClone(slot), new AbortController().signal, 1);
  assert.equal(receiver.running, true);
  assert.equal(s.registry.slots[0].closeIntentId, "previous-unknown");
});

test("restart with a partial Nối close record must not issue a second Stop at expiry", async () => {
  const receiver = { running: true, requests: 1 };
  const f = fixture({ now: () => 20 * 60_000, async stopOwnedProfile() {
    receiver.requests++; receiver.running = false;
  } });
  Object.assign(f.stored.slots[0], { networkMode: "noi", noiCloseDispatch: "may_have_run" });
  const before = structuredClone(f.stored);
  const s = f.supervisor as any;
  await s.expireOwnedSlot(structuredClone((await s.ensureRegistry()).slots[0]), new AbortController().signal, 1);
  assert.deepEqual(receiver, { running: true, requests: 1 });
  assert.deepEqual(f.stored, before);
});

test("an unresolved deadline dispatch survives clock rollback and cannot stop twice", async () => {
  let stops = 0;
  const f = fixture({ now: () => 1, async inspectProfile() { return "stopped"; },
    async inspectPhysicalProfile() { return "stopped"; }, async stopOwnedProfile() { stops++; } });
  Object.assign(f.stored.slots[0], { deadlineStopDispatch: "may_have_run", closeIntentId: "stored" });
  const s = f.supervisor as any;
  const row = (await s.ensureRegistry()).slots[0];
  await s.reconcileSlots(new AbortController().signal, 1, [structuredClone(row)]);
  assert.equal(stops, 0);
  assert.equal(f.stored.slots.length, 1);
});

test("a successful Stop must not drop an unresolved assignment at the deadline", async () => {
  let stops = 0;
  const f = fixture({ now: () => 20 * 60_000, async inspectPhysicalProfile() { return "stopped"; },
    async stopOwnedProfile() { stops++; } });
  Object.assign(f.stored.slots[0], { state: "LOGIN_PENDING", accountState: "login_pending", accountCorrelationId: "ledger" });
  const s = f.supervisor as any;
  const row = (await s.ensureRegistry()).slots[0];
  await s.expireOwnedSlot(structuredClone(row), new AbortController().signal, 1);
  assert.equal(stops, 1);
  assert.equal(f.stored.slots[0]?.accountCorrelationId, "ledger");
  assert.equal(f.stored.slots[0]?.accountState, "login_pending");
});

test("public status suppresses untrusted registry text and keeps a usable control target", async () => {
  const f = fixture();
  const value = "https://example.invalid/?session=PRIVATE_TEXT";
  f.stored.runId = value;
  Object.assign(f.stored.slots[0], { operationId: value, createdAt: value, updatedAt: value, workflowLeaseState: value });
  const status = await f.supervisor.status();
  assert.equal(JSON.stringify(status).includes("PRIVATE_TEXT"), false);
  assert.equal((await f.supervisor.pause(status)).mode, "paused");
  assert.equal(f.stored.runId, value);
  assert.equal(f.stored.slots[0].operationId, value);
});
test("opaque legacy operation cannot leak a token through public status", async () => {
  const f = fixture();
  const value = "PRIVATE_SESSION_TOKEN_123";
  f.stored.slots[0].operationId = value;
  const status = await f.supervisor.status();
  assert.equal(JSON.stringify(status).includes(value), false);
  assert.equal(f.stored.slots[0].operationId, value);
});

test("Operator Stop forgets live owners without waiting for profile exit", async () => {
  const f = fixture({ sessionOnly: true });
  assert.equal((await f.supervisor.status()).slots.length, 1);
  const stopped = await f.supervisor.stop();
  assert.equal(stopped.mode, "stopped");
  assert.deepEqual(stopped.slots, []);
  assert.equal(stopped.stopIncomplete, undefined);
  assert.equal(f.mutations, 0);
  assert.equal(f.writes, 0);
});

test("session Stop joins concurrent calls and allows retry after uncertain exit", async () => {
  let attempts = 0;
  const f = fixture({ sessionOnly: true, async finishSessionStop(slots) {
    assert.equal(slots.length, 1);
    if (++attempts === 1) throw new Error("uncertain");
  } });
  await f.supervisor.status();
  const first = f.supervisor.stop();
  assert.equal(first, f.supervisor.stop());
  const retained = await first;
  assert.ok(retained.stopIncomplete);
  assert.equal(retained.slots.length, 1);
  const done = await f.supervisor.stop();
  assert.equal(done.stopIncomplete, undefined);
  assert.deepEqual(done.slots, []);
  assert.equal(attempts, 2);
});

test("stale stop cannot release a replacement reservation", async () => {
  const fs = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const ledger = await import("./accountAssignmentLedger.js");
  const dir = await fs.mkdtemp(join(tmpdir(), "stop-ledger-"));
  const paths = { ledgerPath: join(dir, "test.json"), secretPath: join(dir, "secret.json") };
  const row = { correlationId: "a".repeat(64), profile: "profile-1", assignedAt: new Date().toISOString(),
    jobId: "new-job", result: "reserved" as const };
  try {
    await fs.writeFile(paths.ledgerPath, JSON.stringify({ version: 1, assignments: { [row.correlationId]: row } }));
    assert.equal(await ledger.releaseStoppedReservation({ ...row, jobId: "old-job" }, paths), false);
    assert.equal(await ledger.releaseStoppedReservation(row, paths), true);
    assert.equal(await ledger.releaseStoppedReservation(row, paths), false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});


test('another slot writer does not veto fresh absence for an unchanged owner', async () => {
  const probe = deferred<'stopped'>(); let entered = false;
  const f = fixture({async inspectPhysicalProfile(){entered=true; return probe.promise;}});
  const supervisor = f.supervisor as any; await supervisor.ensureRegistry();
  const owner = structuredClone(supervisor.registry.slots[0]);
  const releasing = supervisor.removeSlotAndPersist(owner,'release-cross-slot',new AbortController().signal,1);
  while (!entered) await new Promise<void>(resolve=>setImmediate(resolve));
  await supervisor.withStateWriter(async()=>{supervisor.registry.targetSlots=8; await supervisor.persistUnlocked('unrelated-writer');});
  probe.resolve('stopped'); assert.equal(await releasing,true); assert.equal(f.stored.slots.length,0);
});

for (const change of ['revision','profile','operation','generation','pause'] as const) test(`${change} during final physical probe retains owner`, async () => {
  const probe = deferred<'stopped'>(); let entered = false;
  const f = fixture({async inspectPhysicalProfile(){entered=true; return probe.promise;}});
  const supervisor = f.supervisor as any; await supervisor.ensureRegistry(); const owner=structuredClone(supervisor.registry.slots[0]);
  const releasing = supervisor.removeSlotAndPersist(owner,'release-stale',new AbortController().signal,1);
  while (!entered) await new Promise<void>(resolve=>setImmediate(resolve));
  await supervisor.withStateWriter(async()=>{
    const row=supervisor.registry.slots[0];
    if(change==='revision') row.ownerRevision++;
    if(change==='profile') row.profileId='b'.repeat(24);
    if(change==='operation') row.operationId='replacement';
    if(change==='generation') supervisor.registry.generation++;
    if(change==='pause') supervisor.registry.mode='paused';
  });
  probe.resolve('stopped'); assert.equal(await releasing,false); assert.equal(supervisor.registry.slots.length,1);
});

test('physical evidence expiring behind the writer cannot release a slot', async t => {
  let clock=0; t.mock.method(performance,'now',()=>clock);
  const probe=deferred<'stopped'>(), blocker=deferred<void>(); let entered=false, blocking=false;
  const f=fixture({async inspectPhysicalProfile(){entered=true;return probe.promise;}});
  const supervisor=f.supervisor as any; await supervisor.ensureRegistry();
  const releasing=supervisor.removeSlotAndPersist(structuredClone(supervisor.registry.slots[0]),'aged-proof',new AbortController().signal,1);
  while(!entered) await new Promise<void>(resolve=>setImmediate(resolve));
  const writer=supervisor.withStateWriter(async()=>{blocking=true;await blocker.promise;});
  while(!blocking) await new Promise<void>(resolve=>setImmediate(resolve));
  probe.resolve('stopped'); await new Promise<void>(resolve=>setImmediate(resolve));
  clock=5_001; blocker.resolve(); await writer;
  assert.equal(await releasing,false); assert.equal(supervisor.registry.slots.length,1);
});
