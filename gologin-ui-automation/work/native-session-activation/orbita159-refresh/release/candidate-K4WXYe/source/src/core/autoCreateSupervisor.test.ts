import { projectDiagnostic } from "../utils/autoCreateDiagnostics.js";
import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS, AutoCreateSupervisor, readOrReopenOwnedProfile,
  recoverCreatedProfileEvidence, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreateRegistry } from "./autoCreateTypes.js";

const line = (index: number) => `account${index}@example.invalid\tpassword-${index}\tJBSWY3DPEHPK3PXP`;

const passThroughControlStore = () => ({
  async ensureCommitted() {},
  async acceptCompletion(event: any) { return event; },
  async pendingCompletions() { return [] as any[]; },
  async markCompletion() {},
  async recordWorkflowLease(lease: any) { return lease; },
  async readWorkflowLease() { return null; }
});

function fixture(options: { login?: "success" | "invalid_credentials" | "offer_verified" | "offer_missing" | "offer_upgrade" | "proxy_or_page_slow" | "failed" | "unknown";
  registry?: AutoCreateRegistry; emailAfterTotp?: boolean; physicalUnknown?: boolean; stopFails?: boolean; runtime?: "running" | "stopped" | "unknown"; health?: number | null;
  maxParallelSlotPipelines?: number; beforeSave?: (next: AutoCreateRegistry) => Promise<void>;
  afterSave?: (next: AutoCreateRegistry) => Promise<void>; beforeLoad?: () => Promise<void> } = {}) {
  let registry = options.registry ? structuredClone(options.registry) : emptyAutoCreateRegistry();
  let created = 0;
  let cleaned = 0;
  let stopped = 0;
  let recovered = 0;
  let rotated = 0;
  let retried = 0;
  const retryEndpoints: string[] = [];
  const usedAccounts: string[] = [];
  const placements: string[][] = [];
  let now = 1_000_000;
  let runtime = options.runtime ?? "running";
  const timers: Array<() => void> = [];
  const scheduledDelays: number[] = [];
  const candidates = Array.from({ length: 60 }, (_, index) => `10.0.0.${index + 1}:${1000 + index}`);
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return candidates; },
    async probe(endpoint) { return 10 + Number(endpoint.split(":")[1]) % 100; }
  });
  const dependencies: AutoCreateSupervisorDependencies = {
    maxParallelSlotPipelines: options.maxParallelSlotPipelines,
    proxyPool: pool,
    async createProfile(input) {
      created += 1;
      if (options.emailAfterTotp && created > 1) runtime = "running";
      usedAccounts.push(input.account.username);
      placements.push([...input.placementProfileNames]);
      await input.transition("CREATING");
      await input.transition("STARTING", { profileName: `profile-${created}`,
        profileId: created.toString(16).padStart(24, "0") });
      return {
        profile: { name: `profile-${created}`, profileId: created.toString(16).padStart(24, "0"),
          proxyEndpoint: input.proxyEndpoint, extensionNonce: `nonce-${created}` },
        login: options.emailAfterTotp && created > 1 ? "success" : options.login ?? "success",
        ...(options.emailAfterTotp && created === 1 ? { evidence: { outcome: "manual_action_required" as const, authentication: "unknown" as const,
          reasonCode: "email_verification_after_totp" as const, offer: "unknown" as const, handoff: "unknown" as const, confidence: "unconfirmed" as const, needsReview: true } } : {})
      };
    },
    async retryProfile(input) {
      retried += 1;
      retryEndpoints.push(input.proxyEndpoint);
      return { profile: { ...input.profile, proxyEndpoint: input.proxyEndpoint }, login: options.login ?? "success" };
    },
    async inspectProfile() { return runtime; },
    ...(options.emailAfterTotp ? { async inspectPhysicalProfile() { return options.physicalUnknown ? "unknown" as const : runtime; } } : {}),
    async healthCheck() { return options.health === undefined ? 50 : options.health; },
    async rotateRunningProfile() { rotated += 1; },
    async recoverInterruptedProfile(slot) {
      recovered += 1;
      return { endpoint: slot.pendingProxyMasked, browserProcessIdentity: "42:133000000000000000",
        localProfileDirectory: "C:/synthetic/verified" };
    },
    async stopOwnedProfile() { stopped += 1; if (options.stopFails) throw new Error("stop failed"); runtime = "stopped"; },
    async deleteProfileCache() { cleaned += 1; },
    async loadRegistry() { await options.beforeLoad?.(); return structuredClone(registry); },
    async saveRegistry(next) { await options.beforeSave?.(next); registry = structuredClone(next); await options.afterSave?.(next); return structuredClone(registry); },
    now: () => now,
    schedule(callback, delay) { timers.push(callback); scheduledDelays.push(delay); return callback; },
    clearSchedule(handle) { const index = timers.indexOf(handle as () => void); if (index >= 0) timers.splice(index, 1); }
  };
  const supervisor = new AutoCreateSupervisor(dependencies);
  return { supervisor, get registry() { return registry; }, get created() { return created; }, get cleaned() { return cleaned; },
    get stopped() { return stopped; },
    get recovered() { return recovered; },
    get rotated() { return rotated; },
    get retried() { return retried; },
    get retryEndpoints() { return retryEndpoints; },
    get usedAccounts() { return usedAccounts; },
    get placements() { return placements; },
    restart() { return new AutoCreateSupervisor(dependencies); },
    setRuntime(value: "running" | "stopped" | "unknown") { runtime = value; },
    advance(ms: number) { now += ms; }, timers, scheduledDelays };
}

test("supervisor creates sequentially to nine reserved slots and never a tenth", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: Array.from({ length: 12 }, (_, index) => line(index + 1)).join("\n") });
  for (let index = 0; index < 20; index += 1) await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(f.created, 9);
  assert.equal(status.reservedSlots, 9);
  assert.equal(status.activeOwnedProfiles, 9);
  assert.equal(status.queuedAccounts, 3);
  assert.equal(status.queueProgress?.total, 12);
  assert.equal(status.queueProgress?.reached, 9);
  assert.deepEqual(Object.values(status.queueProgress!.bySlot), [1,2,3,4,5,6,7,8,9]);
  assert.equal(new Set(status.slots.map((slot) => slot.slot)).size, 9);
});

test("pause blocks replenishment and cooperative Stop retains unverified ownership", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n") });
  await f.supervisor.tick();
  assert.equal(f.created, 1);
  await f.supervisor.pause();
  await f.supervisor.tick();
  assert.equal(f.created, 1);
  const paused = await f.supervisor.status();
  assert.equal(paused.mode, "paused");
  const [owner] = paused.slots;
  assert.ok(owner);
  assert.equal(owner.email, undefined);

  const stoppedStatus = await f.supervisor.stop();
  assert.equal(stoppedStatus.mode, "stopped");
  assert.equal(stoppedStatus.stopIncomplete, undefined, "the worker drain completed normally");
  assert.deepEqual(stoppedStatus.stopCompletion, {
    phase: "owner-reconciliation", generation: stoppedStatus.generation, retainedOwnerSlots: 1
  });
  assert.equal(stoppedStatus.slots[0]?.operationId, owner.operationId);
  assert.equal(stoppedStatus.reservedSlots, 1);
  assert.equal(stoppedStatus.emptySlots, stoppedStatus.settings.targetSlots - 1);
  assert.equal(stoppedStatus.queuedAccounts, 0);
  assert.equal(f.cleaned, 0);
  assert.equal(f.stopped, 0, "Stop must not close profiles merely to free the slot");

  await f.supervisor.tick();
  assert.equal(f.created, 1);
  assert.equal((await f.supervisor.status()).slots[0]?.operationId, owner.operationId);
});

test("unknown runtime keeps its slot and cannot create a replacement", async () => {
  const f = fixture({ runtime: "unknown" });
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n") });
  await f.supervisor.tick();
  await f.supervisor.tick();
  assert.equal(f.created, 2, "second account fills the next empty slot, not the unknown slot");
  assert.equal((await f.supervisor.status()).reservedSlots, 2);
});

test("invalid credentials clean the profile and advance to the next account", async () => {
  const f = fixture({ login: "invalid_credentials" });
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n"), settings: { cleanupLocalCache: true } });
  await f.supervisor.tick();
  assert.equal(f.cleaned, 1);
  assert.equal((await f.supervisor.status()).invalidAccounts, 1);
  await f.supervisor.tick();
  assert.equal(f.created, 2);
});

test("invalid credentials always stop the owned browser before freeing a slot when cache deletion is off", async () => {
  const f = fixture({ login: "invalid_credentials" });
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n"),
    settings: { targetSlots: 1, cleanupLocalCache: false } });
  await f.supervisor.tick();
  assert.equal(f.stopped, 1);
  assert.equal(f.cleaned, 0);
  assert.equal((await f.supervisor.status()).reservedSlots, 0);
  await f.supervisor.tick();
  assert.equal(f.created, 2);
});

test("a drained batch persists stopped instead of idling in running with zero slots", async () => {
  const f = fixture({ login: "invalid_credentials" });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(status.slots.length, 0);
  assert.equal(status.queuedAccounts, 0);
  assert.equal(status.mode, "stopped");
});

for (const scenario of [
  { login: "success" as const, outcome: "success" as const },
  { login: "invalid_credentials" as const, outcome: "invalid" as const }
]) {
  test(`synchronous ${scenario.outcome} finalization receives the exact operation effect context`, async () => {
    let registry = emptyAutoCreateRegistry(), context: { generation: number; operationId: string; effectId: string } | undefined;
    const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
    const supervisor = new AutoCreateSupervisor({
      proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
      async createProfile(input) { return { profile: { name: "profile", profileId: "9".padStart(24, "0"),
        proxyEndpoint: input.proxyEndpoint, accountCorrelationId: "opaque-correlation", accountJobId: input.operationId },
        login: scenario.login }; },
      async retryProfile(input) { return { profile: input.profile, login: scenario.login }; },
      async inspectProfile() { return "stopped"; }, async healthCheck() { return 10; },
      async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
      async finalizeAccount(_profile, outcome, received) { assert.equal(outcome, scenario.outcome); context = received; },
      async loadRegistry() { return structuredClone(registry); },
      async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
      schedule() { return 1; }, clearSchedule() {}
    });
    await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, maxAccountAttempts: 1 } });
    await supervisor.tick();
    assert.ok(context?.operationId);
    assert.equal(context?.effectId.length, 43);
  });
}

test("a synchronous profile start failure rotates through new proxies and exhausts cleanly", async () => {
  const f = fixture({ login: "proxy_or_page_slow" });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(status.reservedSlots, 0);
  assert.equal(status.exhaustedAccounts, 1);
  assert.equal(f.retried, 2);
  assert.equal(new Set(f.retryEndpoints).size, 2);
  assert.equal(f.stopped, 1);
});

test("an asynchronous failed browser start retries the same profile with a different proxy", async () => {
  let registry = emptyAutoCreateRegistry(), firstProxy = "", retryProxy = "", retries = 0;
  let finish!: (value: { login: "proxy_or_page_slow"; message: string }) => void;
  const completion = new Promise<{ login: "proxy_or_page_slow"; message: string }>((resolve) => { finish = resolve; });
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; },
    async probe(endpoint) { return endpoint.endsWith("1001") ? 10 : 20; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async createProfile(input) {
      firstProxy = input.proxyEndpoint;
      return { profile: { name: "profile", profileId: "a".padStart(24, "0"),
        proxyEndpoint: input.proxyEndpoint }, login: "pending", completion };
    },
    async retryProfile(input) {
      retries += 1; retryProxy = input.proxyEndpoint;
      return { profile: { ...input.profile, proxyEndpoint: input.proxyEndpoint }, login: "success" };
    },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, maxAccountAttempts: 3 } });
  await supervisor.tick();
  assert.equal((await supervisor.status()).slots[0]?.state, "LOGIN_PENDING");
  finish({ login: "proxy_or_page_slow", message: "Profile did not remain running." });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  assert.equal(retries, 1);
  assert.notEqual(retryProxy, firstProxy);
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
});

test("synchronous success retries the same durable effect after finalize fails once", async () => {
  let registry = emptyAutoCreateRegistry(), now = 1_000_000, finalizes = 0;
  const effects: string[] = [];
  let creates = 0, retries = 0, stops = 0;
  const durable = new Map<string, any>();
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, prepareSafetyV2: async () => {},
    controlStore: {
      async ensureCommitted() {}, async acceptCompletion(event) { durable.set(event.eventId, durable.get(event.eventId) ?? event); return durable.get(event.eventId); },
      async pendingCompletions() { return [...durable.values()].filter((event) => ["pending", "retryable"].includes(event.status)); },
      async markCompletion(eventId, status, fields) { const event = durable.get(eventId); if (event) durable.set(eventId,
        { ...event, ...fields, status, attempts: event.attempts + (status === "retryable" ? 1 : 0) }); },
      async recordWorkflowLease(lease) { return lease; }, async readWorkflowLease() { return null; }
    },
    async createProfile(input) { creates += 1; return { profile: { name: "profile", profileId: "a".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint, accountCorrelationId: "opaque", accountJobId: input.operationId }, login: "success" }; },
    async retryProfile(input) { retries += 1; return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { stops += 1; }, async deleteProfileCache() {},
    async finalizeAccount(_profile, _outcome, context) { effects.push(context!.effectId); if (++finalizes === 1) throw new Error("temporary"); return { receiptId: "receipt" }; },
    async loadRegistry() { return structuredClone(registry); }, async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  assert.equal((await supervisor.status()).slots[0]?.state, "LOGIN_PENDING");
  now += 500;
  await supervisor.tick();
  assert.equal(creates, 1);
  assert.equal(retries, 0);
  assert.equal(stops, 0);
  assert.equal(finalizes, 1);
  now += 1_001;
  await supervisor.tick();
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
  assert.equal(finalizes, 2);
  assert.equal(new Set(effects).size, 1);
});

test("an unconfirmed offer preserves the profile for review without retrying", async () => {
  const f = fixture({ login: "offer_missing" });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, maxAccountAttempts: 1 } });
  await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(f.created, 1);
  assert.equal(f.retried, 0);
  assert.equal(f.stopped, 0);
  assert.equal(status.slots[0]?.state, "STALE_ISOLATED");
  assert.equal(status.slots[0]?.reviewReason, "offer_unconfirmed");
  assert.equal(status.reservedSlots, 1);
});

test("Upgrade stops the owned profile, changes proxy, restarts once, then closes after a second Upgrade", async () => {
  const f = fixture({ login: "offer_upgrade" });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, maxAccountAttempts: 1 } });
  await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(f.created, 1);
  assert.equal(f.retried, 1, "the first Upgrade must run exactly one proxy replacement cycle");
  assert.equal(f.stopped, 1, "the second Upgrade must close the owned profile");
  assert.equal(status.exhaustedAccounts, 1);
  assert.equal(status.reservedSlots, 0);
  assert.equal(f.usedAccounts.length, 1);
});

test("Upgrade proxy retry can recover on its second offer check", async () => {
  let registry = emptyAutoCreateRegistry(), retries = 0, stops = 0, creates = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; }, async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async createProfile(input) {
      creates += 1;
      return { profile: { name: "profile-upgrade", profileId: "a".repeat(24), proxyEndpoint: input.proxyEndpoint },
        login: "offer_upgrade" };
    },
    async retryProfile(input) { retries += 1; return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { stops += 1; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, maxAccountAttempts: 1 } });
  await supervisor.tick();
  assert.equal(creates, 1);
  assert.equal(retries, 1);
  assert.equal(stops, 0);
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
  assert.equal(registry.slots[0]?.offerCheckFailures, 0);
});

test("closing a profile under offer review does not requeue the same account", async () => {
  const f = fixture({ login: "offer_missing" });
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n"),
    settings: { targetSlots: 1, closedGraceMs: 1_000 } });
  await f.supervisor.tick();
  assert.equal((await f.supervisor.status()).slots[0]?.reviewReason, "offer_unconfirmed");
  f.setRuntime("stopped");
  await f.supervisor.tick();
  f.advance(1_001);
  await f.supervisor.tick();
  assert.deepEqual(f.usedAccounts, ["account1@example.invalid", "account2@example.invalid"]);
  assert.equal(f.retried, 0);
});

test("a completed offer verification can never requeue the same account after profile closure", async () => {
  const f = fixture({ login: "offer_verified" });
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n"),
    settings: { targetSlots: 1, closedGraceMs: 1000 } });
  await f.supervisor.tick();
  assert.equal((await f.supervisor.status()).slots[0]?.state, "CLEANUP_PENDING");
  f.setRuntime("stopped");
  await f.supervisor.tick();
  f.advance(1000);
  await f.supervisor.tick();
  await f.supervisor.tick();
  assert.deepEqual(f.usedAccounts, ["account1@example.invalid", "account2@example.invalid"]);
});

for (const outcome of ["failed", "unknown"] as const) {
  test(`unclassified ${outcome} login result preserves the running profile`, async () => {
    const f = fixture({ login: outcome });
    await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
    await f.supervisor.tick();
    const status = await f.supervisor.status();
    assert.equal(status.slots[0]?.state, "LOGIN_UNCONFIRMED");
    assert.equal(status.reservedSlots, 1);
    assert.equal(f.stopped, 0);
    await f.supervisor.tick();
    assert.equal(f.stopped, 0);
    assert.equal(f.created, 1);
  });
}

test("a running unconfirmed login is isolated for review after its bounded recovery deadline", async () => {
  const f = fixture({ login: "failed" });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await f.supervisor.tick();
  assert.equal((await f.supervisor.status()).slots[0]?.state, "LOGIN_UNCONFIRMED");
  f.advance(2 * 60_000);
  await f.supervisor.tick();
  assert.equal(f.retried, 0);
  assert.equal((await f.supervisor.status()).slots[0]?.state, "STALE_ISOLATED");
  assert.equal((await f.supervisor.status()).slots[0]?.reviewReason, "login_unconfirmed");
});

test("a preserved unconfirmed profile entering closed grace is not retried immediately", async () => {
  const f = fixture({ login: "failed" });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, closedGraceMs: 1000 } });
  await f.supervisor.tick();
  f.setRuntime("stopped");
  await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(status.slots[0]?.state, "PROFILE_CLOSED_GRACE");
  assert.equal(f.created, 1);
  assert.equal(f.stopped, 0);
});

test("an observed closed profile no longer reserves a window placement slot", async () => {
  const f = fixture({ health: null });
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n"), settings: {
    targetSlots: 2, consecutiveProxyFailures: 1
  } });
  await f.supervisor.tick();
  assert.deepEqual(f.placements[0], []);
  f.setRuntime("stopped");
  f.advance(60_000);
  await f.supervisor.tick();
  assert.equal((await f.supervisor.status()).slots.some((slot) => slot.state === "PROFILE_CLOSED_GRACE"), true);
  assert.deepEqual(f.placements[1], [], "the stopped profile must not consume a 3x3 placement cell");
  assert.equal(f.rotated, 0, "a stopped profile must not be restarted for proxy recovery");
});

test("a closed profile is detected before RESTARTING recovery can reopen it", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, closedGraceMs: 1000 } });
  await f.supervisor.tick();
  f.registry.slots[0]!.state = "RESTARTING";
  f.registry.slots[0]!.accountState = "reserved";
  f.setRuntime("stopped");
  await f.supervisor.tick();
  assert.equal((await f.supervisor.status()).slots[0]?.state, "PROFILE_CLOSED_GRACE");
  assert.equal(f.recovered, 0);
});

test("a preserved unconfirmed profile returning during closed grace stays unconfirmed", async () => {
  const f = fixture({ login: "failed" });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, closedGraceMs: 1000 } });
  await f.supervisor.tick();
  f.setRuntime("stopped");
  await f.supervisor.tick();
  f.setRuntime("running");
  await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(status.slots[0]?.state, "LOGIN_UNCONFIRMED");
  assert.equal(status.slots[0]?.closedObservedAt, undefined);
  assert.equal(f.created, 1);
  assert.equal(f.stopped, 0);
});

test("concurrent ticks share one create pipeline", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n") });
  await Promise.all(Array.from({ length: 20 }, () => f.supervisor.tick()));
  assert.equal(f.created, 1);
});

test("production parallel mode reserves all nine vacancies while the shared proxy batch is still loading", async () => {
  let releaseFetch!: () => void, created = 0;
  const placementIndices: number[] = [];
  const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  let registry = emptyAutoCreateRegistry();
  const endpoints = Array.from({ length: 9 }, (_, index) => `10.0.0.${index + 1}:${1000 + index}`);
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { await fetchGate; return endpoints; },
    async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, maxParallelSlotPipelines: 9,
    async createProfile(input) { created += 1; placementIndices.push(input.placementSlotIndex); return { profile: { name: `parallel-${created}`,
      profileId: created.toString(16).padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: Array.from({ length: 9 }, (_, index) => line(index + 1)).join("\n"),
    settings: { targetSlots: 9 } });
  await supervisor.tick();
  const loading = await supervisor.status();
  assert.equal(loading.reservedSlots, 9);
  assert.equal(loading.slots.filter((slot) => slot.state === "PROXY_POOL_LOADING").length, 9);
  assert.equal(created, 0);
  releaseFetch();
  for (let attempt = 0; attempt < 200 && (await supervisor.status()).busy; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(created, 9);
  assert.deepEqual([...placementIndices].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal((await supervisor.status()).reservedSlots, 9);
});

test("a blocked owner inspection cannot prevent six retained owners from reserving three proven vacancies", async () => {
  const now = new Date().toISOString();
  let registry = emptyAutoCreateRegistry(9, now);
  registry.slots = Array.from({ length: 6 }, (_, index) => ({
    slot: index + 1,
    operationId: `retained-${index + 1}`,
    ownerGeneration: 0,
    ownerRevision: 1,
    state: "RUNNING" as const,
    profileName: `retained-profile-${index + 1}`,
    profileId: (index + 1).toString(16).padStart(24, "0"),
    accountState: "consumed_success" as const,
    loginAttempts: 1,
    proxyFailureCount: 0,
    createdAt: now,
    updatedAt: now
  }));
  const blockedInspect = new Promise<"running">(() => {});
  let created = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() {
      return Array.from({ length: 30 }, (_, index) => `10.20.0.${index + 1}:${2000 + index}`);
    },
    async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    maxParallelSlotPipelines: 9,
    async createProfile(input) {
      created += 1;
      return { profile: { name: `new-profile-${created}`,
        profileId: (100 + created).toString(16).padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" };
    },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile(slot) { return slot.slot === 1 ? blockedInspect : "running"; },
    async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });

  await supervisor.start({ accountsText: Array.from({ length: 9 }, (_, index) => line(index + 1)).join("\n"),
    settings: { targetSlots: 9 } });
  await Promise.all(Array.from({ length: 100 }, () => supervisor.tick()));
  const reserved = await supervisor.status();
  assert.equal(reserved.reservedSlots, 9, "the hanging inspection retains one owner but cannot block empty slots");
  assert.equal(new Set(reserved.slots.map((slot) => slot.slot)).size, 9);
  for (let attempt = 0; attempt < 200 && created < 3; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(created, 3);
  assert.equal((await supervisor.status()).reservedSlots, 9);
});

test("a legacy suspect result is isolated after inspection without stopping or replaying an active workflow", async () => {
  const now = new Date().toISOString();
  let registry = emptyAutoCreateRegistry(2, now);
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [0, 1].map((index) => ({
    slot: index + 1, operationId: `suspect-${index}`, ownerGeneration: 1, ownerRevision: 1,
    state: "PROXY_SUSPECT" as const, profileName: `profile-${index + 1}`,
    profileId: (index + 1).toString(16).padStart(24, "0"), accountState: "reserved" as const,
    ...(index === 1 ? { workflowLeaseState: "active" as const, workflowLeaseId: "active-lease", workflowLeaseRevision: 1 } : {}),
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now
  }));
  let retries = 0, stops = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 1; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, maxParallelSlotPipelines: 9,
    async createProfile() { throw new Error("must not create"); },
    async retryProfile() { retries++; throw new Error("must not replay"); },
    async inspectProfile() { await new Promise((resolve) => setTimeout(resolve, 10)); return "running"; },
    async healthCheck() { return 1; }, async rotateRunningProfile() {},
    async stopOwnedProfile() { stops++; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await supervisor.tick();
  assert.equal(registry.slots[0]?.state, "STALE_ISOLATED");
  assert.equal(registry.slots[0]?.reviewReason, "login_unconfirmed");
  assert.equal(registry.slots[1]?.state, "PROXY_SUSPECT");
  assert.equal(registry.slots[1]?.workflowLeaseState, "active");
  assert.equal(retries, 0);
  assert.equal(stops, 0);
});

test("a late suspect inspection cannot isolate a newly active workflow", async () => {
  const now = new Date().toISOString();
  let registry = emptyAutoCreateRegistry(1, now);
  registry.mode = "running"; registry.generation = 1;
  const profileId = "b".repeat(24);
  registry.slots = [{ slot: 1, operationId: "late-suspect", ownerGeneration: 1, ownerRevision: 1,
    state: "PROXY_SUSPECT", profileName: "profile-1", profileId, accountState: "reserved",
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let finishInspect!: (value: "running") => void, entered!: () => void;
  const inspectEntered = new Promise<void>((resolve) => { entered = resolve; });
  const inspectResult = new Promise<"running">((resolve) => { finishInspect = resolve; });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 1; } }),
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { entered(); return inspectResult; }, async healthCheck() { return 1; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { throw new Error("must not stop"); }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const tick = supervisor.tick();
  await inspectEntered;
  assert.equal(await supervisor.recordWorkflowEvent({ kind: "WORKFLOW_STARTED", generation: 1,
    operationId: "late-suspect", profileId, workflowLeaseId: "new-lease", revision: 1 }), true);
  finishInspect("running");
  await tick;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registry.slots[0]?.state, "WORKFLOW_ACTIVE");
  assert.equal(registry.slots[0]?.reviewReason, undefined);
});

test("an unchanged reconciliation does not immediately reschedule an inspect loop", async () => {
  const now = new Date(1_000).toISOString();
  const registry = emptyAutoCreateRegistry(1, now);
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "stable-owner", ownerGeneration: 1, ownerRevision: 1,
    state: "RUNNING", profileName: "profile-stable", profileId: "a".repeat(24),
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  const scheduled: number[] = [];
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 1; } }),
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "running"; }, async healthCheck() { return 1; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); }, async saveRegistry(next) { return structuredClone(next); },
    now: () => 1_000, schedule(_callback, delay) { scheduled.push(delay); return 1; }, clearSchedule() {}
  });
  await supervisor.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(scheduled, [1000]);
});

test("Start reclaims only unnamed pre-effect restart slots before filling capacity", async () => {
  const now = new Date().toISOString();
  let registry = emptyAutoCreateRegistry(9, now);
  registry.generation = 7;
  registry.slots = [
    { slot: 1, operationId: "stale-proxy-loading", ownerGeneration: 7, ownerRevision: 2,
      state: "PROXY_POOL_LOADING", accountState: "reserved", loginAttempts: 0, proxyFailureCount: 0,
      createdAt: now, updatedAt: now },
    { slot: 2, operationId: "stale-proxy-selected", ownerGeneration: 7, ownerRevision: 3,
      state: "PROXY_SELECTED", accountState: "reserved", proxyMasked: "10.30.0.1:3001",
      loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }
  ];
  let created = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() {
      return Array.from({ length: 30 }, (_, index) => `10.30.0.${index + 1}:${3001 + index}`);
    },
    async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    maxParallelSlotPipelines: 9,
    async createProfile(input) {
      created += 1;
      return { profile: { name: `restart-profile-${created}`,
        profileId: (200 + created).toString(16).padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" };
    },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });

  await supervisor.start({ accountsText: Array.from({ length: 9 }, (_, index) => line(index + 1)).join("\n"),
    settings: { targetSlots: 9 } });
  assert.equal(registry.slots.some((slot) => slot.operationId.startsWith("stale-proxy-")), false);
  await supervisor.tick();
  assert.equal((await supervisor.status()).reservedSlots, 9);
  for (let attempt = 0; attempt < 300 && created < 9; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(created, 9);
});

for (const state of ["CREATE_INTENT", "CREATING"] as const) test(`restart retains unnamed ${state} without proof Create did not run`, async () => {
  const f = fixture();
  const date = new Date().toISOString();
  f.registry.slots = [{ slot: 1, operationId: `uncertain-${state}`, ownerGeneration: 0,
    state, accountState: "reserved", loginAttempts: 1, proxyFailureCount: 0, createdAt: date, updatedAt: date }];
  const fakeReceiver = { profiles: [{ operationId: `uncertain-${state}`, profileId: "c".repeat(24) }] };
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  assert.equal(f.registry.slots[0]?.operationId, `uncertain-${state}`);
  await f.supervisor.tick();
  assert.equal(fakeReceiver.profiles.length, 1);
  assert.equal(f.created, 0);
});

test("cleanup transition and replacement reservation use the current persisted registry", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: [line(1), line(2)].join("\n"),
    settings: { closedGraceMs: 1000, cleanupLocalCache: true } });
  await f.supervisor.tick();
  f.setRuntime("stopped");
  await f.supervisor.tick();
  f.advance(1000);
  await f.supervisor.tick();
  assert.equal(f.cleaned, 1);
  assert.equal(f.created, 2, "the freed slot is filled in the same current registry, without losing its reservation");
  assert.equal((await f.supervisor.status()).reservedSlots, 1);
});

test("Pause during proxy acquisition releases the intent and Resume continues the same queue", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let registry = emptyAutoCreateRegistry();
  let creates = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { await gate; return ["10.0.0.1:1001", "10.0.0.2:1002"]; },
    async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: passThroughControlStore(),
    async createProfile(input) { creates += 1; return { profile: { name: "profile", profileId: "1".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { cleanupLocalCache: true } });
  const pending = supervisor.tick();
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.pause();
  release();
  await pending;
  assert.equal(creates, 0);
  assert.equal((await supervisor.status()).reservedSlots, 0);
  await supervisor.resume();
  await supervisor.tick();
  assert.equal(creates, 1);
});

test("a failed cleanup remains reserved and is reconciled on a later tick", async () => {
  let registry = emptyAutoCreateRegistry();
  let cleanupAttempts = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async createProfile(input) { return { profile: { name: "profile", profileId: "1".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "invalid_credentials" }; },
    async retryProfile(input) { return { profile: input.profile, login: "invalid_credentials" }; },
    async inspectProfile() { return "stopped"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {},
    async stopOwnedProfile() {},
    async deleteProfileCache() { cleanupAttempts += 1; if (cleanupAttempts === 1) throw Object.assign(new Error("locked"), { code: "AUTO_CREATE_CACHE_NOT_DISPATCHED" }); },
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { cleanupLocalCache: true } });
  await supervisor.tick();
  assert.equal((await supervisor.status()).reservedSlots, 1);
  assert.equal((await supervisor.status()).slots[0]?.state, "CLEANUP_PENDING");
  await supervisor.tick();
  assert.equal(cleanupAttempts, 2);
  assert.equal((await supervisor.status()).reservedSlots, 0);
});

test("a failing cleanup cannot block an independent queued account from filling remaining capacity", async () => {
  const now = new Date().toISOString();
  const registry = emptyAutoCreateRegistry(2, now);
  registry.slots = [{ slot: 1, operationId: "stuck-cleanup", ownerGeneration: 0, ownerRevision: 1,
    state: "CLEANUP_PENDING", closeIntentId: "stuck-cleanup-stop", profileName: "stuck-profile", profileId: "a".padStart(24, "0"),
    accountState: "consumed_success", loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), creates = 0, cleanupAttempts = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
    async createProfile(input) { creates += 1; return { profile: { name: "new-profile",
      profileId: "b".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {},
    async stopOwnedProfile() { cleanupAttempts += 1; throw new Error("GoLogin Stop unavailable"); },
    async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    schedule() { return 1; }, clearSchedule() {}
  });

  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 2 } });
  await supervisor.tick();
  assert.equal(cleanupAttempts, 1);
  assert.equal(creates, 1);
  assert.equal((await supervisor.status()).reservedSlots, 2);
});

test("failed slot removal persist keeps the owner until a later reconciled removal", async () => {
  let registry = emptyAutoCreateRegistry(), failRemove = true;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
    async createProfile(input) { return { profile: { name: "profile", profileId: "6".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint }, login: "invalid_credentials" }; },
    async retryProfile(input) { return { profile: input.profile, login: "invalid_credentials" }; },
    async inspectProfile() { return "stopped"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next, operationId) {
      if (failRemove && operationId.endsWith("-terminal-cleanup")) { failRemove = false; throw new Error("remove write failed"); }
      registry = structuredClone(next); return structuredClone(registry);
    },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  assert.equal((await supervisor.status()).reservedSlots, 1);
  assert.equal(registry.slots.length, 1, "disk and RAM retain the owner after remove failure");
  await supervisor.tick();
  assert.equal((await supervisor.status()).reservedSlots, 0);
  assert.equal(registry.slots.length, 0);
});

test("a profile closed during proxy rotation is detected instead of being restarted", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: line(1) });
  await f.supervisor.tick();
  const slot = f.registry.slots[0]!;
  slot.state = "STOPPING_FOR_PROXY";
  slot.previousProxyMasked = slot.proxyMasked;
  slot.pendingProxyMasked = "10.0.0.99:1999";
  slot.pendingProxyProtocol = "socks5";
  f.setRuntime("stopped");
  // Production registry loading marks the previous run stopped on restart.
  f.registry.mode = "stopped";
  const resumed = f.restart();
  await resumed.start({ accountsText: line(2) });
  await resumed.tick();
  const recovered = (await resumed.status()).slots[0]!;
  assert.equal(f.recovered, 0);
  assert.equal(recovered.state, "PROFILE_CLOSED_GRACE");
  assert.equal(f.registry.slots[0]?.pendingProxyMasked, "10.0.0.99:1999");
});

test("running rotation recovery still performs readback instead of assuming the pending proxy committed", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: line(1) });
  await f.supervisor.tick();
  const slot = f.registry.slots[0]!;
  slot.state = "PROXY_REPLACING";
  slot.browserProcessIdentity = "42:133000000000000000";
  slot.localProfileDirectory = "C:/synthetic/verified";
  slot.previousProxyMasked = slot.proxyMasked;
  slot.pendingProxyMasked = "10.0.0.88:1888";
  slot.pendingProxyProtocol = "socks5";
  // Production registry loading marks the previous run stopped on restart.
  f.registry.mode = "stopped";
  const resumed = f.restart();
  await resumed.start({ accountsText: line(2) });
  await resumed.tick();
  assert.equal(f.recovered, 1);
  assert.equal(f.registry.slots[0]?.proxyMasked, "10.0.0.88:1888");
});

test("a pasted reserved account rebinds to its existing owned profile after app restart", async () => {
  const correlationId = "ledger_correlation_identifier_12345";
  let registry = emptyAutoCreateRegistry();
  registry.slots = [{ slot: 1, operationId: "existing-operation", state: "LOGIN_PENDING",
    profileName: "profile-existing", profileId: "1".padStart(24, "0"),
    accountCorrelationId: correlationId, accountMasked: "a***@example.invalid", accountState: "reserved",
    proxyMasked: "10.0.0.1:1001", proxyProvider: "cliproxy", proxyLatencyMs: 10,
    loginAttempts: 1, proxyFailureCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }];
  let retries = 0;
  let creates = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.2:1002"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async resolveAccountAssignment() { return { correlationId, profile: "profile-existing",
      assignedAt: new Date().toISOString(), jobId: "existing-operation", result: "reserved" }; },
    async recoverCreatedProfile() { return { status: "confirmed", name: "profile-existing", profileId: "1".padStart(24, "0") }; },
    async createProfile(input) { creates += 1; return { profile: { name: "new", profileId: "2".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile(input) { retries += 1; return { profile: { ...input.profile, proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1) });
  await supervisor.tick();
  assert.equal(creates, 0);
  assert.equal(retries, 1);
  assert.equal((await supervisor.status()).slots[0]?.email, undefined);
});

test("a preserved unconfirmed login rebinds after Operator restart without retrying or stopping", async () => {
  const correlationId = "unconfirmed_correlation_identifier_12345";
  let registry = emptyAutoCreateRegistry();
  registry.slots = [{ slot: 1, operationId: "unconfirmed-operation", state: "LOGIN_UNCONFIRMED",
    profileName: "profile-unconfirmed", profileId: "7".padStart(24, "0"),
    accountCorrelationId: correlationId, accountMasked: "a***@example.invalid", accountState: "reserved",
    proxyMasked: "10.0.0.1:1001", proxyProvider: "cliproxy", proxyLatencyMs: 10,
    loginAttempts: 1, proxyFailureCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }];
  let retries = 0;
  let stops = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.2:1002"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async resolveAccountAssignment() { return { correlationId, profile: "profile-unconfirmed",
      assignedAt: new Date().toISOString(), jobId: "unconfirmed-operation", result: "reserved" }; },
    async recoverCreatedProfile() { return { status: "confirmed", name: "profile-unconfirmed", profileId: "7".padStart(24, "0") }; },
    async createProfile() { throw new Error("Must not create a replacement"); },
    async retryProfile(input) { retries += 1; return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; },
    async healthCheck() { return 10; },
    async rotateRunningProfile() {},
    async stopOwnedProfile() { stops += 1; },
    async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; },
    clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  const status = await supervisor.status();
  assert.equal(status.slots[0]?.state, "LOGIN_UNCONFIRMED");
  assert.equal(status.reservedSlots, 1);
  assert.equal(retries, 0);
  assert.equal(stops, 0);
});

test("a rebound pending account is queued again when its persisted profile is stopped", async () => {
  const correlationId = "stopped_pending_correlation_12345";
  let now = 1_000_000;
  let registry = emptyAutoCreateRegistry();
  registry.slots = [{ slot: 1, operationId: "stopped-pending-operation", state: "LOGIN_PENDING",
    profileName: "profile-stopped", profileId: "9".padStart(24, "0"),
    accountCorrelationId: correlationId, accountMasked: "a***@example.invalid", accountState: "reserved",
    proxyMasked: "10.0.0.1:1001", proxyProvider: "cliproxy", proxyLatencyMs: 10,
    loginAttempts: 1, proxyFailureCount: 0, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() }];
  let creates = 0;
  let retries = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.2:1002"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async resolveAccountAssignment() { return { correlationId, profile: "profile-stopped",
      assignedAt: new Date(now).toISOString(), jobId: "stopped-pending-operation", result: "reserved" }; },
    async recoverCreatedProfile() { return { status: "confirmed", name: "profile-stopped", profileId: "9".padStart(24, "0") }; },
    async createProfile(input) { creates += 1; return { profile: { name: "replacement-profile",
      profileId: "a".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile(input) { retries += 1; return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "stopped"; },
    async healthCheck() { return 10; }, async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, closedGraceMs: 1000 } });
  await supervisor.tick();
  assert.equal(registry.slots[0]?.state, "PROFILE_CLOSED_GRACE");
  now += 1000;
  await supervisor.tick();
  assert.equal(retries, 0);
  assert.equal(creates, 1);
  assert.equal(registry.slots[0]?.profileName, "replacement-profile");
  assert.equal(registry.slots[0]?.state, "RUNNING");
});

test("orphaned legacy reserved assignment without an owned slot may enter a new queue", async () => {
  const correlationId = "legacy_reserved_correlation_12345";
  let registry = emptyAutoCreateRegistry();
  let creates = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async resolveAccountAssignment() { return { correlationId, profile: "legacy-profile",
      assignedAt: new Date().toISOString(), jobId: "legacy-job", result: "reserved" }; },
    async createProfile(input) { creates += 1; return { profile: { name: "new-profile",
      profileId: "5".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1) });
  await supervisor.tick();
  assert.equal(creates, 1);
});

test("terminal assignments without an active owned slot may be explicitly reused", async () => {
  for (const result of ["success", "failed"] as const) {
    let creates = 0;
    const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
    const supervisor = new AutoCreateSupervisor({
      proxyPool: pool,
      async resolveAccountAssignment() { return { correlationId: `terminal_${result}_correlation_12345`, profile: "old",
        assignedAt: new Date().toISOString(), jobId: "old-job", result }; },
      async createProfile(input) { creates += 1; return { profile: { name: "new-profile",
        profileId: "6".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
      async retryProfile(input) { return { profile: input.profile, login: "success" }; },
      async inspectProfile() { return "unknown"; }, async healthCheck() { return null; },
      async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
      async loadRegistry() { return emptyAutoCreateRegistry(); }, async saveRegistry(next) { return structuredClone(next); },
      schedule() { return 1; }, clearSchedule() {}
    });
    await supervisor.start({ accountsText: line(1) });
    await supervisor.tick();
    assert.equal(creates, 1);
  }
});

const legacyReasons = {
  legacy_confirmed: "",
  legacy_ledger_id: "",
  legacy_no_binding: "BINDING_MISSING",
  legacy_no_name: "BINDING_MISSING",
  legacy_no_correlation: "BINDING_MISSING",
  legacy_wrong_account: "BINDING_CONFLICT",
  legacy_wrong_job: "BINDING_CONFLICT",
  legacy_wrong_name: "BINDING_CONFLICT",
  legacy_no_ledger: "CREATE_UNCONFIRMED",
  legacy_no_confirmed_id: "CREATE_UNCONFIRMED",
  legacy_wrong_id: "IDENTITY",
  legacy_duplicate_row: "VERIFY_UNAVAILABLE",
  legacy_closed: "NOT_RUNNING",
  legacy_failed: "ASSIGNMENT_FAILED",
  legacy_recovered: "CREATE_UNCONFIRMED",
  legacy_foreign_id: "IDENTITY"
} as const;

type OwnedStartCase = keyof typeof legacyReasons | "active" | "closed" | "missing" | "wrong_id" | "wrong_name" | "old_job" | "wrong_account"
  | "duplicate_slot" | "duplicate_row" | "missing_id" | "failed" | "no_slot" | "no_ledger" | "wrong_receipt"
  | "not_running" | "stale" | "unknown_status" | "foreign_id" | "reserved_orphan";

async function assignedStartFixture(which: OwnedStartCase) {
  const profileId = "123456789abcdef012345678";
  const otherId = "abcdef0123456789abcdef01";
  const profileName = "owned-profile";
  const op = "owned-operation";
  const correlationId = "owned_assignment_12345678901234";
  const now = new Date().toISOString();
  let registry = emptyAutoCreateRegistry();
  const legacy = which.startsWith("legacy_");
  const legacyReason = legacy ? legacyReasons[which as keyof typeof legacyReasons] : undefined;
  const closed = ["closed", "wrong_receipt", "not_running", "stale", "unknown_status"].includes(which);
  registry.slots = [{
    slot: 1, operationId: op, state: legacy ? "CREATE_UNKNOWN" : closed ? "PROFILE_CLOSED_GRACE" : "RUNNING",
    accountCorrelationId: ["legacy_no_binding", "legacy_no_correlation"].includes(which) ? undefined : correlationId,
    profileName: ["legacy_no_binding", "legacy_no_name"].includes(which) ? undefined : profileName,
    profileId: ["missing_id", "legacy_no_binding", "legacy_ledger_id", "legacy_foreign_id"].includes(which) ? undefined : profileId,
    accountState: legacy ? "reserved" : "consumed_success", loginAttempts: 1, proxyFailureCount: 0, createdAt: now,
    updatedAt: now, closedObservedAt: closed ? now : undefined
  }];
  if (which === "legacy_foreign_id") {
    registry.slots.push({ ...registry.slots[0]!, slot: 2, profileId, operationId: "unrelated",
      accountCorrelationId: "different_assignment", profileName: "different-profile" });
  }
  if (which === "no_slot" || which === "reserved_orphan") registry.slots = [];
  if (which === "duplicate_slot" || which === "foreign_id") {
    registry.slots.push({ ...registry.slots[0]!, slot: 2, operationId: "different",
      ...(which === "foreign_id" ? { accountCorrelationId: "another_account_id", profileName: "foreign" } : {}) });
  }
  const count = { creates: 0, runs: 0, retries: 0, finalizations: 0, saves: 0, reads: 0 };
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: passThroughControlStore(),
    async resolveAccountAssignment() {
      return { correlationId: which === "wrong_account" || which === "legacy_wrong_account" ? "other_assignment_123456789" : correlationId,
        profile: which === "wrong_name" || which === "legacy_wrong_name" ? "other" : profileName, assignedAt: now,
        jobId: which === "old_job" || which === "legacy_wrong_job" ? "old" : op,
        result: which === "failed" || which === "legacy_failed" ? "failed" : which === "reserved_orphan" ? "reserved" : "success" };
    },
    async recoverCreatedProfile(slot, _signal, shouldReopen) {
      count.reads++;
      const exact = { profileName, profileId, status: "running" as const };
      if (legacy) assert.equal(shouldReopen, undefined);
      return recoverCreatedProfileEvidence(slot, which === "no_ledger" || which === "legacy_no_ledger" ? null : {
        jobId: op, profileName, attemptId: "attempt", submissionPerformed: true, confirmationStatus: "confirmed",
        confirmedProfileId: which === "legacy_no_confirmed_id" ? undefined : profileId, updatedAt: now,
        recoveredFromAttemptId: which === "legacy_recovered" ? "prior-attempt" : undefined
      }, async (name, id) => {
        if (legacy) {
          if (which === "legacy_duplicate_row") throw new Error("Fixture private detail must never reach the UI");
          return { ...exact, status: which === "legacy_closed" ? "unknown" as const : "running" as const,
            profileId: which === "legacy_wrong_id" ? otherId : profileId };
        }
        return readOrReopenOwnedProfile(name, id, shouldReopen ?? (() => false),
          async () => {
            if (which === "missing" || which === "duplicate_row") throw new Error("Unique row not found.");
            return { ...exact, profileId: which === "wrong_id" ? otherId : profileId,
              status: closed ? "unknown" : "running" };
          },
          async () => {
            if (which === "stale") registry.slots[0]!.operationId = "reused";
            return { ...exact, status: which === "unknown_status" ? "unknown" : "stopped" };
          },
          async () => {
            count.runs++;
            assert.equal(name, profileName);
            assert.equal(id, profileId);
            return { profile: name, profileId: which === "wrong_receipt" ? otherId : id, status: "requested" };
          },
          async () => ({ ...exact, status: which === "not_running" ? "stopped" : "running" }));
      });
    },
    async createProfile() { count.creates++; throw new Error("Must not create"); },
    async retryProfile() { count.retries++; throw new Error("Must not retry login"); },
    async finalizeAccount() { count.finalizations++; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 1; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return registry; },
    async saveRegistry(next) { count.saves++; registry = structuredClone(next); return registry; },
    schedule() { return 1; }, clearSchedule() {}
  });
  if (which === "active" || which === "closed" || legacyReason === "") {
    const status = await supervisor.start({ accountsText: line(1) });
    assert.equal(status.queuedAccounts, 0);
    await supervisor.tick();
    await supervisor.tick();
    assert.equal(registry.slots.length, 1);
    const bound = registry.slots[0]!;
    assert.equal(bound.operationId, op);
    assert.equal(bound.accountCorrelationId, correlationId);
    assert.equal(bound.profileName, profileName);
    assert.equal(bound.profileId, profileId);
    assert.equal(bound.state, "RUNNING");
    assert.equal(bound.accountState, "consumed_success");
    assert.equal(bound.closedObservedAt, undefined);
    assert.equal(bound.loginAttempts, 1);
    assert.equal(count.reads, 1);
  } else {
    const failClosed = registry.slots.length > 0;
    if (failClosed) {
      await assert.rejects(supervisor.start({ accountsText: line(1) }), /already assigned or unavailable/);
    } else {
      const status = await supervisor.start({ accountsText: line(1) });
      assert.equal(status.queuedAccounts, 1);
    }
    if (legacy) assert.equal(registry.slots[0]?.state, "CREATE_UNKNOWN");
    assert.equal(count.saves, failClosed ? 0 : 1);
  }
  assert.equal(count.creates, 0);
  assert.equal(count.retries, 0);
  assert.equal(count.finalizations, 0);
  assert.equal(count.runs, ["closed", "wrong_receipt", "not_running"].includes(which) ? 1 : 0);
}

for (const variant of ["active", "closed", "missing", "wrong_id", "wrong_name", "old_job", "wrong_account",
  "duplicate_slot", "duplicate_row", "missing_id", "failed", "no_slot", "no_ledger", "wrong_receipt", "not_running",
  "stale", "unknown_status", "foreign_id", "reserved_orphan"] as const) {
  test("verified account reuse: " + variant, async () => assignedStartFixture(variant));
}

for (const variant of Object.keys(legacyReasons) as (keyof typeof legacyReasons)[]) {
  test("verified account reuse: " + variant, async () => assignedStartFixture(variant));
}

test("proxy allocation failure before Create returns the account and slot to the queue", async () => {
  let registry = emptyAutoCreateRegistry();
  let creates = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { throw new Error("provider unavailable"); }, async probe() { return null; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async createProfile(input) { creates += 1; return { profile: { name: "new", profileId: "3".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "unknown"; }, async healthCheck() { return null; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1) });
  await supervisor.tick();
  const status = await supervisor.status();
  assert.equal(creates, 0);
  assert.equal(status.reservedSlots, 0);
  assert.equal(status.queuedAccounts, 1);
});

test("a pre-intent Create failure releases its slot and account instead of creating a ghost owner", async () => {
  let registry = emptyAutoCreateRegistry(), attempts = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; }, async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
    async createProfile() { attempts += 1; throw new Error("UI coordinator unavailable before intent"); },
    async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "unknown"; }, async healthCheck() { return null; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });

  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  let status = await supervisor.status();
  assert.equal(attempts, 1);
  assert.equal(status.reservedSlots, 0);
  assert.equal(status.queuedAccounts, 1);
  await supervisor.tick();
  status = await supervisor.status();
  assert.equal(attempts, 2, "the same queued account remains eligible for a fresh pre-intent attempt");
  assert.equal(status.reservedSlots, 0);
});

test("a post-intent Create failure remains isolated for exact reconciliation", async () => {
  let registry = emptyAutoCreateRegistry();
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
    async createProfile(input) {
      await input.transition("CREATING", { profileName: "profile-intent-persisted" });
      throw new Error("Create outcome unknown after intent");
    },
    async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "unknown"; }, async healthCheck() { return null; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });

  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  const status = await supervisor.status();
  assert.equal(status.reservedSlots, 1);
  assert.equal(status.queuedAccounts, 0);
  assert.equal(status.slots[0]?.state, "CREATE_UNKNOWN");
  assert.equal(registry.slots[0]?.profileName, "profile-intent-persisted");
});

test("restart retains an unnamed CREATE_UNKNOWN slot when receiver may already have created a profile", async () => {
  const now = new Date().toISOString();
  const registry = emptyAutoCreateRegistry();
  registry.mode = "running"; registry.generation = 3;
  registry.slots = [{ slot: 1, operationId: "unnamed-unknown", ownerGeneration: 3, ownerRevision: 1,
    state: "CREATE_UNKNOWN", accountState: "reserved", proxyMasked: "10.0.0.1:1001",
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), recoveries = 0, mutations = 0;
  const fakeReceiver = { profiles: [{ operationId: "unnamed-unknown", profileId: "b".repeat(24) }] };
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
    async recoverCreatedProfile() { recoveries += 1; return { status: "unknown" }; },
    async createProfile() { mutations += 1; throw new Error("must not create"); },
    async retryProfile() { mutations += 1; throw new Error("must not retry"); },
    async inspectProfile() { mutations += 1; return "unknown"; }, async healthCheck() { return null; },
    async rotateRunningProfile() { mutations += 1; }, async stopOwnedProfile() { mutations += 1; },
    async deleteProfileCache() { mutations += 1; },
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    schedule() { return 1; }, clearSchedule() {}
  });

  await supervisor.tick();
  assert.equal(saved.slots.length, 1);
  assert.equal(saved.slots[0]?.operationId, "unnamed-unknown");
  assert.equal(saved.slots[0]?.state, "STALE_ISOLATED");
  assert.equal(fakeReceiver.profiles.length, 1);
  assert.equal(recoveries, 0);
  assert.equal(mutations, 0);
});

test("restart converts a running STARTING owner without a receipt into bounded login recovery", async () => {
  const now = new Date().toISOString(), profileId = "e".padStart(24, "0");
  const registry = emptyAutoCreateRegistry();
  registry.mode = "running"; registry.generation = 4;
  registry.slots = [{ slot: 1, operationId: "starting-without-receipt", ownerGeneration: 4, ownerRevision: 1,
    state: "STARTING", profileName: "profile-starting", profileId, accountState: "reserved",
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), mutations = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
    async createProfile() { mutations += 1; throw new Error("must not create"); },
    async retryProfile() { mutations += 1; throw new Error("must not retry"); },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() { mutations += 1; }, async stopOwnedProfile() { mutations += 1; },
    async deleteProfileCache() { mutations += 1; },
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    schedule() { return 1; }, clearSchedule() {}
  });

  await supervisor.tick();
  assert.equal(saved.slots[0]?.state, "LOGIN_UNCONFIRMED");
  assert.equal(saved.slots[0]?.profileId, profileId);
  assert.equal(mutations, 0);
});

test("failed slot reservation persist rolls back capacity before the next tick", async () => {
  let registry = emptyAutoCreateRegistry(), failReserve = true, creates = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
    async createProfile(input) { creates += 1; return { profile: { name: "profile", profileId: "5".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next, operationId) {
      if (failReserve && operationId.endsWith("-reserve")) { failReserve = false; throw new Error("reserve write failed"); }
      registry = structuredClone(next); return structuredClone(registry);
    },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  assert.equal((await supervisor.status()).reservedSlots, 0);
  assert.equal(registry.slots.length, 0);
  assert.equal(creates, 0);
  await supervisor.tick();
  assert.equal(creates, 1);
  assert.equal((await supervisor.status()).reservedSlots, 1);
});

test("pending login does not block creating another profile below the slot target", async () => {
  let registry = emptyAutoCreateRegistry();
  let creates = 0;
  let resolveLogin!: (value: { login: "success" }) => void;
  const completion = new Promise<{ login: "success" }>((resolve) => { resolveLogin = resolve; });
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async createProfile(input) { creates += 1; return { profile: { name: `profile-${creates}`,
      profileId: creates.toString(16).padStart(24, "0"), proxyEndpoint: input.proxyEndpoint },
      login: "pending", completion }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: [line(1), line(2)].join("\n") });
  await supervisor.tick();
  assert.equal((await supervisor.status()).slots[0]?.state, "LOGIN_PENDING");
  await supervisor.tick();
  assert.equal(creates, 2);
  assert.equal((await supervisor.status()).slots.filter((slot) => slot.state === "LOGIN_PENDING").length, 2);
  resolveLogin({ login: "success" });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  assert.equal((await supervisor.status()).slots.filter((slot) => slot.state === "RUNNING").length, 2);
});

test("a persisted LOGIN_PENDING slot without a live waiter is reconciled instead of blocking forever", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, closedGraceMs: 1000 } });
  await f.supervisor.tick();
  f.registry.slots[0]!.state = "LOGIN_PENDING";
  f.registry.slots[0]!.accountState = "login_pending";
  f.setRuntime("stopped");
  const restarted = f.restart();
  await restarted.tick();
  assert.equal(f.registry.slots[0]?.state, "PROFILE_CLOSED_GRACE");
  f.advance(15_000);
  await restarted.tick();
  assert.equal(f.registry.slots.length, 0);
});

test("an asynchronous missing-offer result remains isolated for review", async () => {
  let registry = emptyAutoCreateRegistry();
  let retries = 0;
  let stopped = 0;
  let resolveLogin!: (value: { login: "offer_missing"; message: string }) => void;
  const completion = new Promise<{ login: "offer_missing"; message: string }>((resolve) => { resolveLogin = resolve; });
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; },
    async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: passThroughControlStore(),
    async createProfile(input) {
      return { profile: { name: "profile", profileId: "8".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint },
        login: "pending", completion };
    },
    async retryProfile(input) { retries += 1; return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; },
    async healthCheck() { return 10; },
    async rotateRunningProfile() {},
    async stopOwnedProfile() { stopped += 1; },
    async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; },
    clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, maxAccountAttempts: 1 } });
  await supervisor.tick();
  resolveLogin({ login: "offer_missing", message: "Thai offer missing" });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  const status = await supervisor.status();
  assert.equal(retries, 0);
  assert.equal(stopped, 0);
  assert.equal(status.slots[0]?.state, "STALE_ISOLATED");
  assert.equal(registry.slots[0]?.reviewReason, "offer_unconfirmed");
});

test("an asynchronous Upgrade performs one proxy retry and closes after the second Upgrade", async () => {
  let registry = emptyAutoCreateRegistry(), retries = 0, stops = 0;
  let runtime: "running" | "stopped" = "running";
  let resolveFirst!: (value: { login: "offer_upgrade" }) => void;
  let resolveSecond!: (value: { login: "offer_upgrade" }) => void;
  const first = new Promise<{ login: "offer_upgrade" }>((resolve) => { resolveFirst = resolve; });
  const second = new Promise<{ login: "offer_upgrade" }>((resolve) => { resolveSecond = resolve; });
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; }, async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, maxParallelSlotPipelines: 9, controlStore: passThroughControlStore(),
    async createProfile(input) {
      return { profile: { name: "profile-upgrade", profileId: "b".repeat(24), proxyEndpoint: input.proxyEndpoint },
        login: "pending", completion: first };
    },
    async retryProfile(input) {
      retries += 1;
      return { profile: { ...input.profile, proxyEndpoint: input.proxyEndpoint }, login: "pending", completion: second };
    },
    async inspectProfile() { return runtime; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { stops += 1; runtime = "stopped"; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, maxAccountAttempts: 1 } });
  await supervisor.tick();
  resolveFirst({ login: "offer_upgrade" });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  for (let attempt = 0; attempt < 50 && retries === 0; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retries, 1);
  assert.equal(registry.slots[0]?.offerCheckFailures, 1);
  resolveSecond({ login: "offer_upgrade" });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  for (let attempt = 0; attempt < 50 && stops === 0; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stops, 1);
  assert.equal(registry.slots.length, 0);
});

test("a current-run isolated Upgrade is migrated into the proxy retry path", async () => {
  let registry = emptyAutoCreateRegistry(), retries = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; }, async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, maxParallelSlotPipelines: 9,
    async createProfile(input) {
      return { profile: { name: "profile-upgrade", profileId: "c".repeat(24), proxyEndpoint: input.proxyEndpoint },
        login: "offer_missing" };
    },
    async retryProfile(input) { retries += 1; return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  for (let attempt = 0; attempt < 50 && (await supervisor.status()).slots[0]?.state !== "STALE_ISOLATED"; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const liveRegistry = (supervisor as unknown as { registry: AutoCreateRegistry }).registry;
  liveRegistry.slots[0]!.reviewReason = "offer_upgrade";
  await supervisor.tick();
  for (let attempt = 0; attempt < 50 && retries === 0; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retries, 1);
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
});

test("workflow ownership cannot be granted while an Upgrade retry is stopping or editing a profile", async () => {
  let registry = emptyAutoCreateRegistry(), entered!: () => void, release!: () => void;
  const retryEntered = new Promise<void>((resolve) => { entered = resolve; });
  const retryGate = new Promise<void>((resolve) => { release = resolve; });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({
      async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; }, async probe() { return 10; }
    }),
    async createProfile(input) {
      return { profile: { name: "profile-upgrade", profileId: "d".repeat(24), proxyEndpoint: input.proxyEndpoint },
        login: "offer_upgrade" };
    },
    async retryProfile(input) {
      await input.transition("STOPPING_FOR_PROXY");
      entered();
      await retryGate;
      return { profile: input.profile, login: "success" };
    },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  const tick = supervisor.tick();
  await retryEntered;
  const slot = registry.slots[0]!;
  assert.equal(slot.state, "STOPPING_FOR_PROXY");
  assert.equal(await supervisor.recordWorkflowEvent({ kind: "WORKFLOW_STARTED", generation: slot.ownerGeneration!,
    operationId: slot.operationId, profileId: slot.profileId!, workflowLeaseId: "unsafe-lease", revision: 1 }), false);
  release();
  await tick;
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
});

test("an Upgrade retry exception is isolated and never replays the proxy mutation", async () => {
  let registry = emptyAutoCreateRegistry(), retries = 0;
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({
      async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002", "10.0.0.3:1003"]; }, async probe() { return 10; }
    }),
    async createProfile(input) {
      return { profile: { name: "profile-upgrade", profileId: "e".repeat(24), proxyEndpoint: input.proxyEndpoint },
        login: "offer_upgrade" };
    },
    async retryProfile(input) {
      retries += 1;
      await input.transition("RESTARTING");
      throw new Error("lost response after proxy mutation");
    },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  assert.equal(retries, 1);
  assert.equal((await supervisor.status()).slots[0]?.state, "STALE_ISOLATED");
  assert.equal((await supervisor.status()).slots[0]?.reviewReason, "retry_unconfirmed");
  await supervisor.tick();
  assert.equal(retries, 1);
});

test("a persisted second Upgrade is cleaned up even without an in-memory account", async () => {
  const now = new Date().toISOString();
  let runtime: "running" | "stopped" = "running", stops = 0;
  let registry = emptyAutoCreateRegistry(1, now);
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "upgrade-limit", ownerGeneration: 1, ownerRevision: 1,
    state: "PROXY_SUSPECT", profileName: "profile-upgrade", profileId: "f".repeat(24),
    accountState: "reserved", offerCheckFailures: 2, loginAttempts: 2, proxyFailureCount: 0,
    createdAt: now, updatedAt: now }];
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } }),
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return runtime; }, async healthCheck() { return 10; }, async rotateRunningProfile() {},
    async stopOwnedProfile() { stops += 1; runtime = "stopped"; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registry.slots[0]?.state, "CLEANUP_PENDING");
  await supervisor.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stops, 1);
  assert.equal(registry.slots.length, 0);
});

test("a workflow lease arriving during second-Upgrade inspection wins over stale cleanup", async () => {
  const now = new Date().toISOString(), profileId = "9".repeat(24);
  let registry = emptyAutoCreateRegistry(1, now);
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "upgrade-inspect-race", ownerGeneration: 1, ownerRevision: 1,
    state: "PROXY_SUSPECT", profileName: "profile-upgrade", profileId, accountState: "reserved",
    offerCheckFailures: 2, loginAttempts: 2, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let inspectEntered!: () => void, releaseInspect!: (value: "running") => void;
  const entered = new Promise<void>((resolve) => { inspectEntered = resolve; });
  const inspected = new Promise<"running">((resolve) => { releaseInspect = resolve; });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } }),
    controlStore: passThroughControlStore(),
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { inspectEntered(); return inspected; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { throw new Error("must not stop"); }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const tick = supervisor.tick();
  await entered;
  assert.equal(await supervisor.recordWorkflowEvent({ kind: "WORKFLOW_STARTED", generation: 1,
    operationId: "upgrade-inspect-race", profileId, workflowLeaseId: "lease-wins", revision: 1 }), true);
  releaseInspect("running");
  await tick;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registry.slots[0]?.state, "WORKFLOW_ACTIVE");
  assert.equal(registry.slots[0]?.workflowLeaseId, "lease-wins");
});

test("an active workflow lease is durably revoked before migrating an isolated Upgrade", async () => {
  const now = new Date().toISOString(), profileId = "8".repeat(24);
  let registry = emptyAutoCreateRegistry(1, now), retries = 0;
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "upgrade-migration-lease", ownerGeneration: 1, ownerRevision: 1,
    state: "STALE_ISOLATED", profileName: "profile-upgrade", profileId, accountRuntimeId: "runtime-upgrade",
    accountState: "reserved", reviewReason: "offer_upgrade", loginAttempts: 1, proxyFailureCount: 0,
    createdAt: now, updatedAt: now }];
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } }),
    controlStore: passThroughControlStore(),
    async createProfile() { throw new Error("must not create"); },
    async retryProfile(input) { retries += 1; assert.equal(input.shouldMutate?.(), true);
      return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const internal = supervisor as unknown as { accounts: Map<string, any>; accountOrder: string[] };
  internal.accounts.set("runtime-upgrade", { correlationId: "runtime-upgrade", account: {
    username: "fixture@example.invalid", password: "fixture", totpSecret: "JBSWY3DPEHPK3PXP"
  }, state: "reserved", attempts: 1 });
  internal.accountOrder.push("runtime-upgrade");
  assert.equal(await supervisor.recordWorkflowEvent({ kind: "WORKFLOW_STARTED", generation: 1,
    operationId: "upgrade-migration-lease", profileId, workflowLeaseId: "active-before-migration", revision: 1 }), true);
  await supervisor.tick();
  for (let attempt = 0; attempt < 50 && retries === 0; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retries, 1);
  assert.equal(registry.slots[0]?.state, "RUNNING");
  assert.equal(registry.slots[0]?.workflowLeaseState, "owner_lost");
});

test("a profile reaching the 15-minute slot lifetime is stopped, verified absent, and releases its slot", async () => {
  let now = 15 * 60_000, runtime: "running" | "stopped" = "running", stops = 0;
  const profileId = "7".repeat(24), createdAt = new Date(0).toISOString();
  let registry = emptyAutoCreateRegistry(1, createdAt);
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "expired-owner", ownerGeneration: 1, ownerRevision: 1,
    state: "RUNNING", profileName: "profile-expired", profileId, accountState: "consumed_success",
    loginAttempts: 1, proxyFailureCount: 0, createdAt, updatedAt: createdAt }];
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } }),
    controlStore: passThroughControlStore(),
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return runtime; }, async inspectPhysicalProfile() { return runtime; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { stops += 1; runtime = "stopped"; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.tick();
  for (let attempt = 0; attempt < 50 && registry.slots.length; attempt += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stops, 1);
  assert.equal(registry.slots.length, 0);
});

test("a slot younger than 15 minutes remains owned", async () => {
  const now = 15 * 60_000 - 1, createdAt = new Date(0).toISOString();
  let registry = emptyAutoCreateRegistry(1, createdAt), stops = 0;
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "young-owner", ownerGeneration: 1, ownerRevision: 1,
    state: "RUNNING", profileName: "profile-young", profileId: "6".repeat(24), accountState: "consumed_success",
    loginAttempts: 1, proxyFailureCount: 0, createdAt, updatedAt: createdAt }];
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } }),
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; }, async rotateRunningProfile() {},
    async stopOwnedProfile() { stops += 1; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stops, 0);
  assert.equal(registry.slots.length, 1);
});

test("an expired ambiguous slot retains its owner for reconciliation", async () => {
  const now = 15 * 60_000 + 1, createdAt = new Date(0).toISOString();
  let finalized = 0;
  let registry = emptyAutoCreateRegistry(1, createdAt);
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "expired-ambiguous", ownerGeneration: 1, ownerRevision: 1,
    state: "CREATE_UNKNOWN", profileName: "profile-ambiguous", accountState: "reserved",
    accountCorrelationId: "opaque-correlation-identifier-12345",
    loginAttempts: 1, proxyFailureCount: 0, createdAt, updatedAt: createdAt }];
  const supervisor = new AutoCreateSupervisor({
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } }),
    async recoverCreatedProfile() { return { status: "unknown" }; },
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "unknown"; }, async healthCheck() { return null; }, async rotateRunningProfile() {},
    async stopOwnedProfile() { throw new Error("must not stop unknown identity"); }, async deleteProfileCache() {},
    async finalizeUnconfirmedAccount(slot, context) {
      finalized += 1;
      assert.equal(slot.operationId, context.operationId);
      assert.equal(context.effectId.length, 43);
    },
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(registry.slots.length, 1);
  assert.equal(registry.slots[0]?.operationId, "expired-ambiguous");
  assert.equal(registry.slots[0]?.state, "STALE_ISOLATED");
  assert.equal(registry.slots[0]?.accountCorrelationId, "opaque-correlation-identifier-12345");
  assert.equal(finalized, 0);
});

test("an asynchronous unclassified login failure preserves the running profile", async () => {
  let registry = emptyAutoCreateRegistry();
  let stopped = 0;
  let resolveLogin!: (value: { login: "failed"; message: string }) => void;
  const completion = new Promise<{ login: "failed"; message: string }>((resolve) => { resolveLogin = resolve; });
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["10.0.0.1:1001"]; },
    async probe() { return 10; }
  });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: passThroughControlStore(),
    async createProfile(input) {
      return { profile: { name: "profile", profileId: "5".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint },
        login: "pending", completion };
    },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; },
    async healthCheck() { return 10; },
    async rotateRunningProfile() {},
    async stopOwnedProfile() { stopped += 1; },
    async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; },
    clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  resolveLogin({ login: "failed", message: "unclassified login worker failure" });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  const status = await supervisor.status();
  assert.equal(status.slots[0]?.state, "LOGIN_UNCONFIRMED");
  assert.equal(status.reservedSlots, 1);
  assert.equal(stopped, 0);
});

test("Stop retains an aborted login as unconfirmed without a durable completion store", async () => {
  let registry = emptyAutoCreateRegistry();
  let completionSettled = false;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async createProfile(input) {
      const completion = new Promise<{ login: "success" }>((_resolve, reject) => {
        input.signal.addEventListener("abort", () => { completionSettled = true; reject(input.signal.reason); }, { once: true });
      });
      return { profile: { name: "profile", profileId: "4".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint },
        login: "pending", completion };
    },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1) });
  await supervisor.tick();
  const stopped = await supervisor.stop();
  assert.equal(completionSettled, true);
  assert.equal(stopped.mode, "stopped");
  assert.equal(stopped.slots.length, 1, "draining does not prove that the browser stopped");
  assert.equal(registry.slots[0]?.profileId, "4".padStart(24, "0"));
  assert.equal(stopped.reservedSlots, 1);
  assert.equal(stopped.stopCompletion, undefined);
  assert.equal(stopped.stopIncomplete?.phase, "drain");
  assert.equal(stopped.stopIncomplete?.retainedOwnerSlots, 1);
});

test("Stop bounds an uncooperative completion and preserves its unresolved owner", async () => {
  let registry = emptyAutoCreateRegistry();
  const completion = new Promise<{ login: "success" }>(() => undefined);
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), stopDrainTimeoutMs: 5,
    async createProfile(input) { return { profile: { name: "profile", profileId: "e".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint }, login: "pending", completion }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  const stopped = await supervisor.stop();
  assert.equal(stopped.mode, "stopped");
  assert.equal(stopped.slots[0]?.state, "STALE_ISOLATED");
  assert.equal(stopped.reservedSlots, 1);
});

test("transient finalize failure retains the completion and commits it on a later tick", async () => {
  let registry = emptyAutoCreateRegistry();
  let now = 1_000_000;
  let resolveLogin!: (value: { login: "success" }) => void;
  const completion = new Promise<{ login: "success" }>((resolve) => { resolveLogin = resolve; });
  let finalizes = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: passThroughControlStore(),
    async createProfile(input) {
      return { profile: { name: "profile", profileId: "7".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint },
        login: "pending", completion };
    },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async finalizeAccount() { if (++finalizes === 1) throw new Error("temporary ledger failure"); },
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  resolveLogin({ login: "success" });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  assert.equal((await supervisor.status()).slots[0]?.state, "LOGIN_PENDING");
  now += 1_001;
  await supervisor.tick();
  assert.equal(finalizes, 2);
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
});

test("a first inbox write failure retains the completion payload until durable acceptance", async () => {
  let registry = emptyAutoCreateRegistry();
  let now = 1_000_000, accepts = 0;
  let resolveLogin!: (value: { login: "success" }) => void;
  const completion = new Promise<{ login: "success" }>((resolve) => { resolveLogin = resolve; });
  const durable = new Map<string, any>();
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: {
      async ensureCommitted() {},
      async acceptCompletion(event) { if (++accepts === 1) throw new Error("first inbox write failed");
        durable.set(event.eventId, event); return event; },
      async pendingCompletions() { return [...durable.values()]; },
      async markCompletion(eventId, status) { const event = durable.get(eventId); if (event) durable.set(eventId, { ...event, status }); },
      async recordWorkflowLease(lease) { return lease; }, async readWorkflowLease() { return null; }
    },
    async createProfile(input) { return { profile: { name: "profile", profileId: "b".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint }, login: "pending", completion }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async finalizeAccount() {}, async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  resolveLogin({ login: "success" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await supervisor.status()).slots[0]?.state, "LOGIN_PENDING");
  now += 1_001;
  await supervisor.tick();
  assert.equal(accepts, 2);
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
});

test("a crash between state transition and inbox ACK cannot apply one completion twice", async () => {
  let registry = emptyAutoCreateRegistry();
  let now = 1_000_000, failCommit = true, retries = 0;
  let resolveLogin!: (value: { login: "offer_missing" }) => void;
  const completion = new Promise<{ login: "offer_missing" }>((resolve) => { resolveLogin = resolve; });
  const pendingRetry = new Promise<{ login: "success" }>(() => undefined);
  const durable = new Map<string, any>();
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001", "10.0.0.2:1002"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: {
      async ensureCommitted() {},
      async acceptCompletion(event) { durable.set(event.eventId, durable.get(event.eventId) ?? event); return durable.get(event.eventId); },
      async pendingCompletions() { return [...durable.values()].filter((event) => ["pending", "retryable"].includes(event.status)); },
      async markCompletion(eventId, status, fields) {
        if (status === "committed" && failCommit) { failCommit = false; throw new Error("lost ACK write"); }
        const event = durable.get(eventId); if (event) durable.set(eventId, { ...event, ...fields, status,
          attempts: event.attempts + (status === "retryable" ? 1 : 0) });
      },
      async recordWorkflowLease(lease) { return lease; }, async readWorkflowLease() { return null; }
    },
    async createProfile(input) { return { profile: { name: "profile", profileId: "c".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint }, login: "pending", completion }; },
    async retryProfile(input) { retries += 1; return { profile: input.profile, login: "pending", completion: pendingRetry }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1, maxAccountAttempts: 2 } });
  await supervisor.tick();
  resolveLogin({ login: "offer_missing" });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  assert.equal(registry.slots[0]?.reviewReason, "offer_unconfirmed");
  const committedEvent = registry.slots[0]?.lastCompletionEventId;
  assert.ok(committedEvent);
  assert.equal(retries, 0);
  now += 2_000;
  await supervisor.tick();
  assert.equal(registry.slots[0]?.lastCompletionEventId, committedEvent, "replay only commits the ACK marker");
  assert.equal(registry.slots[0]?.reviewReason, "offer_unconfirmed");
  assert.notEqual(registry.slots[0]?.state, "CLEANUP_PENDING");
});

test("failed registry commit rolls back the in-memory completion marker before retry", async () => {
  let registry = emptyAutoCreateRegistry();
  let now = 1_000_000, failRegistryCommit = true;
  const effectIds: string[] = [];
  let resolveLogin!: (value: { login: "success" }) => void;
  const completion = new Promise<{ login: "success" }>((resolve) => { resolveLogin = resolve; });
  const durable = new Map<string, any>();
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: {
      async ensureCommitted() {},
      async acceptCompletion(event) { durable.set(event.eventId, durable.get(event.eventId) ?? event); return durable.get(event.eventId); },
      async pendingCompletions() { return [...durable.values()].filter((event) => ["pending", "retryable"].includes(event.status)); },
      async markCompletion(eventId, status, fields) { const event = durable.get(eventId); if (event) durable.set(eventId,
        { ...event, ...fields, status, attempts: event.attempts + (status === "retryable" ? 1 : 0) }); },
      async recordWorkflowLease(lease) { return lease; }, async readWorkflowLease() { return null; }
    },
    async createProfile(input) { return { profile: { name: "profile", profileId: "1".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint }, login: "pending", completion }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async finalizeAccount(_profile, _outcome, context) { effectIds.push(context!.effectId); return { receiptId: "ledger-receipt" }; },
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) {
      if (failRegistryCommit && next.slots[0]?.lastCompletionEventId) {
        failRegistryCommit = false;
        throw new Error("registry commit failed");
      }
      registry = structuredClone(next); return structuredClone(registry);
    },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  resolveLogin({ login: "success" });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.tick();
  assert.equal(registry.slots[0]?.lastCompletionEventId, undefined);
  assert.equal((await supervisor.status()).slots[0]?.state, "LOGIN_PENDING");
  now += 1_001;
  await supervisor.tick();
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
  assert.equal(new Set(effectIds).size, 1, "retry reuses the exact ledger effect ID");
});

test("completion retry exhaustion isolates the owner and cannot resume on later ticks", async () => {
  let registry = emptyAutoCreateRegistry();
  let now = 1_000_000, finalizes = 0;
  let resolveLogin!: (value: { login: "success" }) => void;
  const completion = new Promise<{ login: "success" }>((resolve) => { resolveLogin = resolve; });
  const durable = new Map<string, any>();
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: {
      async ensureCommitted() {},
      async acceptCompletion(event) { durable.set(event.eventId, durable.get(event.eventId) ?? event); return durable.get(event.eventId); },
      async pendingCompletions() { return [...durable.values()].filter((event) => ["pending", "retryable"].includes(event.status)); },
      async markCompletion(eventId, status, fields) { const event = durable.get(eventId); if (event) durable.set(eventId,
        { ...event, ...fields, status, attempts: event.attempts + (status === "retryable" ? 1 : 0) }); },
      async recordWorkflowLease(lease) { return lease; }, async readWorkflowLease() { return null; }
    },
    async createProfile(input) { return { profile: { name: "profile", profileId: "d".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint }, login: "pending", completion }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async finalizeAccount() { finalizes += 1; throw new Error("persistent ledger outage"); },
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  resolveLogin({ login: "success" });
  await new Promise((resolve) => setImmediate(resolve));
  for (let attempt = 0; attempt < 10; attempt += 1) { now += 61_000; await supervisor.tick(); }
  const attemptsAtIsolation = finalizes;
  assert.equal((await supervisor.status()).slots[0]?.state, "STALE_ISOLATED");
  now += 600_000;
  await supervisor.tick();
  assert.equal(finalizes, attemptsAtIsolation, "isolated completion never runs again");
});

test("a login completion that never settles is isolated after its independent deadline", async () => {
  let registry = emptyAutoCreateRegistry();
  let now = 1_000_000;
  const completion = new Promise<{ login: "success" }>(() => undefined);
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: passThroughControlStore(),
    async createProfile(input) {
      return { profile: { name: "profile", profileId: "9".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint },
        login: "pending", completion };
    },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  now += AUTO_CREATE_LOGIN_PENDING_TIMEOUT_MS + 1;
  await supervisor.tick();
  assert.equal((await supervisor.status()).slots[0]?.state, "STALE_ISOLATED");
});

test("an active workflow lease fences health rotation and records external owner loss", async () => {
  const f = fixture({ health: null, runtime: "running" });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1,
    healthIntervalMs: 5_000, consecutiveProxyFailures: 1 } });
  await f.supervisor.tick();
  const slot = f.registry.slots[0]!;
  assert.equal(await f.supervisor.recordWorkflowEvent({ kind: "WORKFLOW_STARTED",
    generation: slot.ownerGeneration!, operationId: slot.operationId, profileId: slot.profileId!,
    workflowLeaseId: "lease-fixture", revision: 1 }), true);
  f.advance(10_000);
  await f.supervisor.tick();
  assert.equal(f.rotated, 0);
  f.setRuntime("stopped");
  await f.supervisor.tick();
  const current = f.registry.slots[0]!;
  assert.equal(current.state, "CLOSE_OBSERVED");
  assert.equal(current.workflowLeaseState, "owner_lost");
  assert.equal(f.stopped, 0);
});

test("terminal workflow success persists cleanup intent for retryable profile Stop", async () => {
  const f = fixture();
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await f.supervisor.tick();
  const slot = f.registry.slots[0]!;
  assert.equal(await f.supervisor.recordWorkflowEvent({ kind: "WORKFLOW_STARTED",
    generation: slot.ownerGeneration!, operationId: slot.operationId, profileId: slot.profileId!,
    workflowLeaseId: "terminal-cleanup-lease", revision: 1 }), true);
  const terminal = await f.supervisor.markWorkflowTerminal(slot.profileId!, true, "terminal-receipt");
  assert.ok(terminal);
  const scheduledBefore = f.scheduledDelays.length;
  assert.equal(await f.supervisor.queueWorkflowCleanup(slot.profileId!, terminal!.operationId,
    terminal!.workflowLeaseId), true);
  assert.deepEqual(f.scheduledDelays.slice(scheduledBefore), [0], "a durable cleanup intent wakes the scheduler");
  const queued = f.registry.slots[0]!;
  assert.equal(queued.state, "CLEANUP_PENDING");
  assert.equal(queued.closeReason, "terminal_success");
  assert.ok(queued.closeIntentId);
});

test("workflow preparation atomically recovers a confirmed CREATE_UNKNOWN owner before granting its lease", async () => {
  const now = new Date().toISOString(), operationId = "late-create-op";
  const profileId = "c".padStart(24, "0"), profileName = "profile-late-confirmed";
  const registry = emptyAutoCreateRegistry();
  registry.mode = "running"; registry.generation = 7;
  registry.slots = [{ slot: 1, operationId, ownerGeneration: 7, ownerRevision: 3,
    state: "CREATE_UNKNOWN", profileName, accountRuntimeId: "runtime-account",
    accountCorrelationId: "opaque-correlation", accountState: "reserved", loginAttempts: 1,
    proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), recoveries = 0;
  const leases: any[] = [];
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, prepareSafetyV2: async () => {},
    controlStore: {
      async ensureCommitted() {}, async acceptCompletion(event) { return event; }, async pendingCompletions() { return []; },
      async markCompletion() {}, async recordWorkflowLease(lease) { leases.push(lease); return lease; },
      async readWorkflowLease() { return null; }
    },
    async recoverCreatedProfile(slot, _signal, shouldReopen) {
      recoveries += 1;
      assert.equal(slot.operationId, operationId);
      assert.equal(shouldReopen, undefined, "workflow preparation may verify but never reopen the browser");
      return { status: "confirmed", name: profileName, profileId };
    },
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    schedule() { return 1; }, clearSchedule() {}
  });

  const leaseId = await supervisor.markWorkflowStarted(profileId, profileName);
  assert.ok(leaseId);
  assert.equal(recoveries, 1);
  assert.equal(leases.length, 1);
  assert.equal(saved.slots[0]?.profileId, profileId);
  assert.equal(saved.slots[0]?.state, "WORKFLOW_ACTIVE");
  assert.equal(saved.slots[0]?.workflowLeaseState, "active");
});

test("workflow preparation refuses ambiguous CREATE_UNKNOWN owners without recovery or a lease", async () => {
  const now = new Date().toISOString(), profileId = "d".padStart(24, "0"), profileName = "duplicate-name";
  const registry = emptyAutoCreateRegistry();
  registry.mode = "running"; registry.generation = 2;
  registry.slots = [1, 2].map((slot) => ({ slot, operationId: `ambiguous-${slot}`, ownerGeneration: 2,
    ownerRevision: 1, state: "CREATE_UNKNOWN" as const, profileName, accountState: "reserved" as const,
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }));
  let saved = structuredClone(registry), recoveries = 0, leases = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, prepareSafetyV2: async () => {},
    controlStore: { ...passThroughControlStore(), async recordWorkflowLease(lease) { leases += 1; return lease; } },
    async recoverCreatedProfile() { recoveries += 1; return { status: "confirmed", name: profileName, profileId }; },
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "unknown"; }, async healthCheck() { return null; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    schedule() { return 1; }, clearSchedule() {}
  });

  assert.equal(await supervisor.markWorkflowStarted(profileId, profileName), null);
  assert.equal(recoveries, 0);
  assert.equal(leases, 0);
  assert.deepEqual(saved.slots.map((slot) => slot.state), ["CREATE_UNKNOWN", "CREATE_UNKNOWN"]);
});

test("restart reconciles a durable active lease before any profile mutation", async () => {
  const now = new Date().toISOString();
  const registry = emptyAutoCreateRegistry();
  registry.slots = [{ slot: 1, operationId: "lease-restart-op", ownerGeneration: 0, ownerRevision: 1,
    state: "RUNNING", profileName: "profile", profileId: "f".padStart(24, "0"),
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), mutations = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    controlStore: {
      async ensureCommitted() {}, async acceptCompletion(event) { return event; }, async pendingCompletions() { return []; },
      async markCompletion() {}, async recordWorkflowLease(lease) { return lease; },
      async readWorkflowLease() { return { leaseId: "durable-lease", owner: { generation: 0,
        operationId: "lease-restart-op" }, profileId: "f".padStart(24, "0"), revision: 2,
        state: "active" as const, startedAt: now, updatedAt: now, lastHeartbeatAt: now }; }
    },
    async createProfile() { mutations += 1; throw new Error("must not create"); },
    async retryProfile() { mutations += 1; throw new Error("must not retry"); },
    async inspectProfile() { mutations += 1; return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() { mutations += 1; }, async stopOwnedProfile() { mutations += 1; },
    async deleteProfileCache() { mutations += 1; }, async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const status = await supervisor.status();
  assert.equal(status.slots[0]?.state, "WORKFLOW_ACTIVE");
  assert.equal(saved.slots[0]?.workflowLeaseId, "durable-lease");
  assert.equal(mutations, 0);
});

test("restart rebinds a successful active workflow owner without requeue or Create", async () => {
  const now = new Date().toISOString(), operationId = "active-workflow-op", correlationId = "opaque_active_correlation_123";
  const profileId = "f".padStart(24, "0");
  const registry = emptyAutoCreateRegistry();
  registry.slots = [{ slot: 1, operationId, ownerGeneration: 0, ownerRevision: 2,
    state: "WORKFLOW_ACTIVE", profileName: "profile-active", profileId,
    accountCorrelationId: correlationId, accountState: "consumed_success", loginAttempts: 1, proxyFailureCount: 0,
    workflowLeaseId: "active-lease", workflowLeaseState: "active", workflowLeaseRevision: 1,
    workflowLeaseUpdatedAt: now, createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), creates = 0, reopenAuthorizations = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {},
    async resolveAccountAssignment(account) { return account.username.startsWith("account1@")
      ? { correlationId, profile: "profile-active", assignedAt: now, jobId: operationId, result: "success" as const }
      : null; },
    async recoverCreatedProfile(_slot, _signal, shouldReopen) {
      if (shouldReopen !== undefined) reopenAuthorizations += 1;
      return { status: "confirmed", name: "profile-active", profileId };
    },
    async createProfile() { creates += 1; throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "stopped"; }, async healthCheck() { return 10; }, async rotateRunningProfile() {},
    async stopOwnedProfile() {}, async deleteProfileCache() {}, async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); }, schedule() { return 1; }, clearSchedule() {}
  });
  const started = await supervisor.start({ accountsText: [line(1), line(2)].join("\n"), settings: { targetSlots: 2 } });
  assert.equal(started.queuedAccounts, 1, "only the unrelated second account remains queued");
  assert.equal(started.slots[0]?.state, "WORKFLOW_ACTIVE");
  assert.equal(saved.slots[0]?.workflowLeaseId, "active-lease");
  assert.equal(reopenAuthorizations, 0, "an active workflow lease must never authorize reopening its stopped profile");
  await supervisor.tick();
  assert.equal(creates, 1, "only the unrelated queued account may fill the remaining capacity");
  assert.equal(saved.slots.filter((slot) => slot.profileId === profileId).length, 1);
});

test("restart hydration preserves the exact operation ID for ledger finalization", async () => {
  const now = new Date().toISOString();
  const profileId = "2".padStart(24, "0"), operationId = "restart-operation", correlationId = "opaque_restart_correlation_123";
  const registry = emptyAutoCreateRegistry();
  registry.slots = [{ slot: 1, operationId, ownerGeneration: 0, ownerRevision: 1,
    state: "LOGIN_PENDING", profileName: "profile-restart", profileId,
    accountCorrelationId: correlationId, accountState: "login_pending", loginAttempts: 1,
    proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), observedJobId = "";
  const event = { eventId: "event-restart", attemptId: `${operationId}:login:1`,
    owner: { generation: 0, operationId }, slot: 1, profileId, accountCorrelationId: correlationId,
    outcome: "success" as const, status: "pending" as const, attempts: 0, receivedAt: now, updatedAt: now };
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, prepareSafetyV2: async () => {},
    controlStore: {
      async ensureCommitted() {}, async acceptCompletion(value) { return value; }, async pendingCompletions() { return [event]; },
      async markCompletion() {}, async recordWorkflowLease(lease) { return lease; }, async readWorkflowLease() { return null; }
    },
    async resolveAccountAssignment() { return { correlationId, profile: "profile-restart", assignedAt: now,
      jobId: operationId, result: "reserved" }; },
    async recoverCreatedProfile() { return { status: "confirmed", name: "profile-restart", profileId }; },
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async finalizeAccount(profile) { observedJobId = profile.accountJobId ?? ""; return { receiptId: "receipt" }; },
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  assert.equal(observedJobId, operationId);
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
});

test("restart restores a future completion retry as pending and cannot replay login", async () => {
  let nowMs = 1_000_000;
  const now = new Date(nowMs).toISOString();
  const profileId = "b".padStart(24, "0"), operationId = "future-retry-op", correlationId = "opaque_future_correlation_123";
  const registry = emptyAutoCreateRegistry();
  registry.slots = [{ slot: 1, operationId, ownerGeneration: 0, ownerRevision: 1,
    state: "LOGIN_PENDING", profileName: "profile-future", profileId,
    accountCorrelationId: correlationId, accountState: "login_pending", loginAttempts: 1,
    proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), creates = 0, retries = 0, stops = 0, finalizes = 0;
  const event = { eventId: "event-future", attemptId: `${operationId}:login:1`,
    owner: { generation: 0, operationId }, slot: 1, profileId, accountCorrelationId: correlationId,
    outcome: "success" as const, status: "retryable" as const, attempts: 1,
    nextAttemptAt: new Date(nowMs + 10_000).toISOString(), receivedAt: now, updatedAt: now };
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, prepareSafetyV2: async () => {},
    controlStore: {
      async ensureCommitted() {}, async acceptCompletion(value) { return value; }, async pendingCompletions() { return [event]; },
      async markCompletion() {}, async recordWorkflowLease(lease) { return lease; }, async readWorkflowLease() { return null; }
    },
    async resolveAccountAssignment() { return { correlationId, profile: "profile-future", assignedAt: now,
      jobId: operationId, result: "reserved" }; },
    async recoverCreatedProfile() { return { status: "confirmed", name: "profile-future", profileId }; },
    async createProfile() { creates += 1; throw new Error("must not create"); },
    async retryProfile() { retries += 1; throw new Error("must not retry"); },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { stops += 1; }, async deleteProfileCache() {},
    async finalizeAccount(profile) { assert.equal(profile.accountJobId, operationId); finalizes += 1; return { receiptId: "receipt" }; },
    async loadRegistry() { return structuredClone(saved); }, async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    now: () => nowMs, schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  assert.deepEqual({ creates, retries, stops, finalizes }, { creates: 0, retries: 0, stops: 0, finalizes: 0 });
  nowMs += 10_001;
  await supervisor.tick();
  assert.equal(finalizes, 1);
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
});

test("recovery retry preserves the exact operation binding through strict v2 finalization", async () => {
  const now = new Date().toISOString();
  const operationId = "recovery-operation", profileId = "c".padStart(24, "0"), correlationId = "opaque_recovery_correlation_123";
  const registry = emptyAutoCreateRegistry(); registry.mode = "stopped";
  registry.slots = [{ slot: 1, operationId, ownerGeneration: 0, ownerRevision: 1,
    state: "LOGIN_PENDING", profileName: "profile-recovery", profileId, proxyMasked: "10.0.0.1:1001",
    accountCorrelationId: correlationId, accountState: "reserved", loginAttempts: 0, proxyFailureCount: 1,
    createdAt: now, updatedAt: now }];
  let saved = structuredClone(registry), retries = 0, finalJobId = "", finalOperationId = "";
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.2:1002"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, prepareSafetyV2: async () => {}, controlStore: passThroughControlStore(),
    async resolveAccountAssignment() { return { correlationId, profile: "profile-recovery", assignedAt: now,
      jobId: operationId, result: "reserved" }; },
    async recoverCreatedProfile() { return { status: "confirmed", name: "profile-recovery", profileId }; },
    async createProfile() { throw new Error("must not create"); },
    async retryProfile(input) { retries += 1; assert.equal(input.profile.accountJobId, operationId);
      return { profile: input.profile, login: "success" }; },
    async finalizeAccount(profile, _outcome, context) { finalJobId = profile.accountJobId ?? "";
      finalOperationId = context?.operationId ?? ""; return { receiptId: "receipt" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(saved); }, async saveRegistry(next) { saved = structuredClone(next); return structuredClone(saved); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  assert.equal(retries, 1);
  assert.equal(finalJobId, operationId);
  assert.equal(finalOperationId, operationId);
  assert.equal((await supervisor.status()).slots[0]?.state, "RUNNING");
});

test("a workflow lease granted while stop is queued fences the stop at its final mutation boundary", async () => {
  let registry = emptyAutoCreateRegistry();
  let stopEffects = 0;
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  let supervisor!: AutoCreateSupervisor;
  supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    async createProfile(input) {
      return { profile: { name: "profile", profileId: "a".padStart(24, "0"), proxyEndpoint: input.proxyEndpoint },
        login: "invalid_credentials" };
    },
    async retryProfile(input) { return { profile: input.profile, login: "invalid_credentials" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {},
    async stopOwnedProfile(slot, _signal, shouldMutate) {
      await supervisor.recordWorkflowEvent({ kind: "WORKFLOW_STARTED", generation: slot.ownerGeneration!,
        operationId: slot.operationId, profileId: slot.profileId!, workflowLeaseId: "late-lease", revision: 1 });
      if (shouldMutate?.()) stopEffects += 1;
    },
    async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  assert.equal(stopEffects, 0);
  assert.equal((await supervisor.status()).slots[0]?.state, "WORKFLOW_ACTIVE");
});

test("a failed older transition cannot roll back a concurrently arriving workflow lease", async () => {
  const nowText = new Date(1_000_000).toISOString();
  let registry = emptyAutoCreateRegistry();
  registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "race-operation", ownerGeneration: 1, ownerRevision: 1,
    state: "CLEANUP_PENDING", profileName: "profile", profileId: "3".padStart(24, "0"), proxyMasked: "10.0.0.1:1001",
    closeReason: "terminal_invalid", closeInitiator: "fixture", closeIntentId: "stop-intent",
    accountState: "consumed_success", loginAttempts: 1, proxyFailureCount: 0, createdAt: nowText, updatedAt: nowText }];
  let releaseSave!: () => void, enteredSave!: () => void, stopEffects = 0;
  const saveEntered = new Promise<void>((resolve) => { enteredSave = resolve; });
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  let running = true;
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(),
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return running ? "running" : "stopped"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { stopEffects += 1; running = false; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) {
      if (next.slots[0]?.state === "CLEANUP_PENDING" && next.slots[0]?.closeReceiptId) {
        enteredSave(); await saveGate; throw new Error("older transition write failed");
      }
      registry = structuredClone(next); return structuredClone(registry);
    },
    now: () => 1_000_000, schedule() { return 1; }, clearSchedule() {}
  });
  const tick = supervisor.tick();
  await saveEntered;
  const lease = supervisor.recordWorkflowEvent({ kind: "WORKFLOW_STARTED", generation: 1,
    operationId: "race-operation", profileId: "3".padStart(24, "0"), workflowLeaseId: "race-lease", revision: 1 });
  releaseSave();
  await tick;
  assert.equal(await lease, true);
  assert.equal((await supervisor.status()).slots[0]?.state, "WORKFLOW_ACTIVE");
  assert.equal(registry.slots[0]?.workflowLeaseId, "race-lease");
  assert.equal(stopEffects, 1, "the older stop may dispatch once but cannot erase the later lease");
});

test("Stop serialized behind a failed transition remains durably stopped", async () => {
  const nowText = new Date(1_000_000).toISOString();
  let registry = emptyAutoCreateRegistry(); registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "stop-race-op", ownerGeneration: 1, ownerRevision: 1,
    state: "CLEANUP_PENDING", profileName: "profile", profileId: "4".padStart(24, "0"),
    closeReason: "terminal_invalid", closeInitiator: "fixture", closeIntentId: "stop-intent",
    loginAttempts: 1, proxyFailureCount: 0, createdAt: nowText, updatedAt: nowText }];
  let releaseSave!: () => void, enteredSave!: () => void;
  const saveEntered = new Promise<void>((resolve) => { enteredSave = resolve; });
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  let running = true;
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(),
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return running ? "running" : "stopped"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { running = false; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) {
      if (next.slots[0]?.closeReceiptId && next.mode === "running") {
        enteredSave(); await saveGate; throw new Error("older transition write failed");
      }
      registry = structuredClone(next); return structuredClone(registry);
    },
    now: () => 1_000_000, schedule() { return 1; }, clearSchedule() {}
  });
  const tick = supervisor.tick();
  await saveEntered;
  const stopping = supervisor.stop();
  releaseSave();
  await tick;
  const stopped = await stopping;
  assert.equal(stopped.mode, "stopped");
  assert.equal(registry.mode, "stopped");
  assert.equal(registry.generation, 2);
});

test("Stop returns bounded and keeps an admission barrier while the state writer is hung", async () => {
  const nowText = new Date(1_000_000).toISOString();
  let registry = emptyAutoCreateRegistry(); registry.mode = "running"; registry.generation = 1;
  registry.slots = [{ slot: 1, operationId: "writer-hang-op", ownerGeneration: 1, ownerRevision: 1,
    state: "CLEANUP_PENDING", profileName: "profile", profileId: "7".padStart(24, "0"),
    closeReason: "terminal_invalid", closeInitiator: "fixture", closeIntentId: "stop-intent",
    loginAttempts: 1, proxyFailureCount: 0, createdAt: nowText, updatedAt: nowText }];
  let releaseSave!: () => void, enteredSave!: () => void, blocked = true;
  const saveEntered = new Promise<void>((resolve) => { enteredSave = resolve; });
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  let running = true;
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), stopDrainTimeoutMs: 5,
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return running ? "running" : "stopped"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() { running = false; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) {
      if (blocked && next.slots[0]?.closeReceiptId && next.mode === "running") {
        enteredSave(); await saveGate; blocked = false;
      }
      registry = structuredClone(next); return structuredClone(registry);
    },
    now: () => 1_000_000, schedule() { return 1; }, clearSchedule() {}
  });
  const tick = supervisor.tick();
  await saveEntered;
  const before = Date.now();
  const firstStop = await supervisor.stop();
  assert.ok(Date.now() - before < 200, "Stop must not wait for an unbounded writer");
  assert.equal(firstStop.mode, "running");
  await assert.rejects(supervisor.start({ accountsText: line(2) }), /STOP_UNCONFIRMED/);
  releaseSave();
  await tick;
  const confirmed = await supervisor.stop();
  assert.equal(confirmed.mode, "stopped");
});

test("Stop remains bounded when its own stop-intent save never settles", async () => {
  let registry = emptyAutoCreateRegistry(); registry.mode = "running"; registry.generation = 1;
  let releaseSave!: () => void, stopSaveStarted!: () => void, blocked = true;
  const saveStarted = new Promise<void>((resolve) => { stopSaveStarted = resolve; });
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), stopDrainTimeoutMs: 5,
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "unknown"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next, operationId) {
      if (blocked && operationId.startsWith("stop-intent-")) {
        stopSaveStarted(); await saveGate; blocked = false;
      }
      registry = structuredClone(next); return structuredClone(registry);
    },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.status();
  const stopping = supervisor.stop();
  await saveStarted;
  const before = Date.now();
  const unconfirmed = await stopping;
  assert.ok(Date.now() - before < 200);
  assert.equal(unconfirmed.mode, "stopped", "in-memory intent may be visible but remains admission-blocked");
  await assert.rejects(supervisor.start({ accountsText: line(1) }), /STOP_UNCONFIRMED/);
  releaseSave();
  await new Promise((resolve) => setImmediate(resolve));
  const confirmed = await supervisor.stop();
  assert.equal(confirmed.mode, "stopped");
  assert.equal(registry.mode, "stopped");
});

test("Stop remains bounded when stop-incomplete persistence never settles", async () => {
  let registry = emptyAutoCreateRegistry(), releaseLogin!: () => void, releaseSave!: () => void;
  const completion = new Promise<{ login: "success" }>((resolve) => { releaseLogin = () => resolve({ login: "success" }); });
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), stopDrainTimeoutMs: 5,
    async createProfile(input) { return { profile: { name: "profile", profileId: "8".padStart(24, "0"),
      proxyEndpoint: input.proxyEndpoint }, login: "pending", completion }; },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next, operationId) {
      if (operationId.startsWith("stop-incomplete-")) await saveGate;
      registry = structuredClone(next); return structuredClone(registry);
    },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await supervisor.tick();
  const before = Date.now();
  const unconfirmed = await supervisor.stop();
  assert.ok(Date.now() - before < 200);
  assert.equal(unconfirmed.reservedSlots, 1);
  await assert.rejects(supervisor.start({ accountsText: line(2) }), /STOP_UNCONFIRMED/);
  releaseSave(); releaseLogin();
  await new Promise((resolve) => setImmediate(resolve));
  const confirmed = await supervisor.stop();
  assert.equal(confirmed.mode, "stopped");
});

test("Stop remains bounded when stop-reset persistence never settles", async () => {
  let registry = emptyAutoCreateRegistry(), releaseSave!: () => void, block = true;
  registry.mode = "running"; registry.generation = 1;
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return []; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), stopDrainTimeoutMs: 5,
    async createProfile() { throw new Error("must not create"); }, async retryProfile() { throw new Error("must not retry"); },
    async inspectProfile() { return "unknown"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next, operationId) {
      if (block && operationId.startsWith("stop-reset-")) { await saveGate; block = false; }
      registry = structuredClone(next); return structuredClone(registry);
    },
    schedule() { return 1; }, clearSchedule() {}
  });
  await supervisor.status();
  const before = Date.now();
  const unconfirmed = await supervisor.stop();
  assert.ok(Date.now() - before < 200);
  await assert.rejects(supervisor.start({ accountsText: line(1) }), /STOP_UNCONFIRMED/);
  releaseSave();
  await new Promise((resolve) => setImmediate(resolve));
  const confirmed = await supervisor.stop();
  assert.equal(confirmed.mode, "stopped");
  assert.equal(confirmed.slots.length, 0);
});

test("Stop aborts admission before a stalled registry readiness can resolve", async () => {
  let releaseLoad!: () => void, creates = 0;
  const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
  const registry = emptyAutoCreateRegistry();
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => {}, stopDrainTimeoutMs: 5,
    async createProfile() { creates += 1; throw new Error("must not create after Stop"); },
    async retryProfile() { throw new Error("must not retry"); }, async inspectProfile() { return "unknown"; },
    async healthCheck() { return 10; }, async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { await loadGate; return structuredClone(registry); },
    async saveRegistry(next) { return structuredClone(next); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const starting = supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await new Promise((resolve) => setImmediate(resolve));
  const before = Date.now();
  const unconfirmed = await supervisor.stop();
  assert.ok(Date.now() - before < 200);
  assert.equal(unconfirmed.mode, "stopped");
  releaseLoad();
  await assert.rejects(starting, /superseded|stopped/i);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(creates, 0);
  await assert.rejects(supervisor.start({ accountsText: line(2) }), /STOP_UNCONFIRMED/);
});

for (const count of [1, 2]) test(`parallel admission claims ${count} accounts once while the first pipeline persist is delayed`, async () => {
  let entered!: () => void, release!: () => void;
  const enteredGate = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let delayed = false;
  const f = fixture({ maxParallelSlotPipelines: 9, async beforeSave(next) {
    if (!delayed && next.slots.some(slot => slot.state === "PROXY_POOL_LOADING")) {
      delayed = true; entered(); await gate;
    }
  } });
  await f.supervisor.start({ accountsText: Array.from({ length: count }, (_, index) => line(index + 1)).join("\n"), settings: { targetSlots: 9 } });
  const ticking = f.supervisor.tick();
  await enteredGate;
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await ticking;
  for (let i = 0; i < 200 && (await f.supervisor.status()).busy; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(f.created, count);
  assert.equal(new Set(f.usedAccounts).size, count);
  assert.equal(f.registry.slots.length, count);
  assert.equal(new Set(f.registry.slots.map(slot => slot.accountRuntimeId)).size, count);
});

test("a reservation save failure rolls back the slot and account before another admission", async () => {
  let fail = true;
  const f = fixture({ maxParallelSlotPipelines: 9, async beforeSave(next) {
    if (fail && next.slots.some(slot => slot.state === "CREATE_INTENT" && slot.accountState === "reserved")) {
      fail = false; throw new Error("fixture reservation save rejected");
    }
  } });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 9 } });
  await f.supervisor.tick();
  assert.equal(f.created, 0);
  assert.equal((await f.supervisor.status()).queuedAccounts, 1);
  assert.equal((await f.supervisor.status()).slots.length, 0);
  await Promise.all(Array.from({ length: 10 }, () => f.supervisor.tick()));
  for (let i = 0; i < 200 && (await f.supervisor.status()).busy; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(f.created, 1);
  assert.equal(f.registry.slots.length, 1);
});

test("an error after reservation commit keeps the claim and pauses admission", async () => {
  let fail = true;
  const f = fixture({ maxParallelSlotPipelines: 9, async afterSave(next) {
    if (fail && next.slots.some(slot => slot.state === "CREATE_INTENT" && slot.accountState === "reserved")) {
      fail = false; throw new Error("fixture lock release failed after commit");
    }
  } });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 9 } });
  await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(status.mode, "paused");
  assert.equal(status.queuedAccounts, 0);
  assert.equal(status.slots.length, 1);
  assert.equal(f.created, 0);
  await f.supervisor.tick();
  assert.equal(f.created, 0);
});

test("a reservation failure with unreadable commit state retains the claim and pauses", async () => {
  let readFails = false;
  const f = fixture({ maxParallelSlotPipelines: 9,
    async beforeLoad() { if (readFails) throw new Error("fixture read unavailable"); },
    async beforeSave(next) {
      if (next.slots.some(slot => slot.state === "CREATE_INTENT" && slot.accountState === "reserved")) {
        readFails = true; throw new Error("fixture commit outcome unknown");
      }
    }
  });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 9 } });
  await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(status.mode, "paused");
  assert.equal(status.queuedAccounts, 0);
  assert.equal(status.slots.length, 1);
  await f.supervisor.tick();
  assert.equal(f.created, 0);
});

test("Stop while a reservation save is blocked prevents dispatch after release", async () => {
  let entered!: () => void, release!: () => void;
  const enteredGate = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let delayed = false;
  const f = fixture({ maxParallelSlotPipelines: 9, async beforeSave(next) {
    if (!delayed && next.slots.some(slot => slot.state === "CREATE_INTENT" && slot.accountState === "reserved")) {
      delayed = true; entered(); await gate;
    }
  } });
  await f.supervisor.start({ accountsText: line(1), settings: { targetSlots: 9 } });
  const ticking = f.supervisor.tick();
  await enteredGate;
  const stopping = f.supervisor.stop();
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await Promise.all([ticking, stopping]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.created, 0);
  assert.equal((await f.supervisor.status()).mode, "stopped");
});

test("control decisions match committed state, failed pause, replay and restart", async () => {
  let fail = true;
  const f = fixture({ beforeSave: async next => {
    if (next.mode === "paused" && fail) throw new Error("synthetic");
  } });
  const current = await f.supervisor.start({ accountsText: line(1) });
  assert.equal(current.capabilities?.canPause, true);
  await assert.rejects(f.supervisor.pause(current));
  assert.equal(f.supervisor.snapshot().capabilities?.canPause, true);
  fail = false;
  const paused = await f.supervisor.pause(current);
  assert.equal(paused.capabilities?.canResume, true);
  assert.equal((await f.restart().status()).capabilities?.canResume, false);
  const settled = await Promise.allSettled([f.supervisor.resume(paused), f.supervisor.resume(paused)]);
  assert.equal(settled.filter(x => x.status === "fulfilled").length, 1);
  await assert.rejects(f.supervisor.pause(current));
  assert.equal(f.registry.mode, "running");
  assert.equal(f.created, 0);
});

test("nine pending owners retain distinct receipts and diagnostic identities across Pause and Stop", async () => {
  let registry = emptyAutoCreateRegistry();
  let now = 1_000_000;
  const jobs = new Map<string, (value: {login: "success" | "unknown" | "failed"}) => void>();
  const events: Record<string,string|number>[] = [];
  const receipts = new Map<string, import("./autoCreateControlStore.js").AutoCreateDurableCompletion>();
  const turn = () => new Promise<void>(done => setImmediate(done));
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return Array.from({length:9}, (_,i)=> "10.0.0.1:" + (1001+i)); }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool,
    maxParallelSlotPipelines: 9,
    async writeDiagnostic(event) { events.push(projectDiagnostic(event)); },
    controlStore: { ...passThroughControlStore(), async acceptCompletion(event) {
      receipts.set(event.eventId, event);
      return event;
    } },
    async createProfile(input) {
      const id = String(jobs.size + 1).padStart(24,"0");
      const completion = new Promise<{login: "success" | "unknown" | "failed"}>(done => jobs.set(id, done));
      return { profile: { name: "profile" + id, profileId: id, proxyEndpoint: input.proxyEndpoint },
        login: "pending", completion };
    },
    async retryProfile(input) { return { profile: input.profile, login: "success" }; },
    async inspectProfile() { return "running"; }, async healthCheck() { return 10; },
    async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { registry = structuredClone(next); return structuredClone(registry); },
    now: () => now, schedule() { return 1; }, clearSchedule() {}
  });

  await supervisor.start({ accountsText: Array.from({length:9}, (_,i)=>line(i+1)).join("\n"), settings:{targetSlots:9} });
  await supervisor.tick();
  for (let i=0; i<20 && supervisor.snapshot().busy; i++) await turn();
  assert.equal(jobs.size,9);
  const owners = structuredClone(registry.slots);
  assert.equal(owners.filter(row=>row.state==="LOGIN_PENDING").length,9);
  const paused = await supervisor.pause();
  assert.equal(paused.capabilities?.canPause,false);
  const deliver = (index:number) => {
    const done = jobs.get(owners[index]!.profileId!)!;
    done({ login: (["success","unknown","failed"] as const)[index%3]! });
  };
  [6,3,4,7,2,8,5,1].forEach(deliver);
  await turn();
  assert.equal(receipts.size,8);
  assert.equal(supervisor.snapshot().successfulAccounts,0);
  await supervisor.stop();
  deliver(0);
  await turn();
  assert.equal([...receipts.values()].length,9);
  for (const [index,owner] of owners.entries()) {
    const matches = [...receipts.values()].filter(r=>r.owner.operationId===owner.operationId);
    assert.equal(matches.length,1);
    assert.equal(matches[0].profileId,owner.profileId);
    assert.equal(matches[0].outcome,["success","unknown","failed"][index%3]);
    const alias = projectDiagnostic({component:"supervisor",eventCode:"COMPLETION_RECEIVED",operationId:owner.operationId});
    const rows = events.filter(e=>e.operationId===alias.operationId && String(e.eventCode).startsWith("COMPLETION_"));
    assert.equal(rows.length,1);
    assert.equal(rows[0]?.slot,owner.slot);
    assert.equal(rows[0]?.correlationStatus,"BOUND");
    assert.ok(!JSON.stringify(events).includes(owner.profileId!));
  }
  assert.equal(supervisor.snapshot().mode,"stopped");
});

test("email verification after TOTP retains review, account and cache while releasing capacity", async () => {
  const f = fixture({ login: "unknown", emailAfterTotp: true });
  await f.supervisor.start({ accountsText: `${line(1)}\n${line(2)}`, settings: { targetSlots: 1, cleanupLocalCache: true } });
  for (let i = 0; i < 5; i++) await f.supervisor.tick();
  const status = await f.supervisor.status();
  assert.equal(f.stopped, 1);
  assert.equal(f.cleaned, 0);
  assert.equal(f.created, 2);
  assert.equal(status.reviewRecords?.length, 1);
  assert.equal(status.reviewRecords?.[0]?.reason, "email_verification_after_totp");
  assert.equal(status.reviewRecords?.[0]?.profileIdSuffix, "000000000001");
  assert.equal(status.reviewRecords?.[0]?.closeStatus, "confirmed_at_review");
  assert.deepEqual(Object.keys(status.reviewRecords![0]!).sort(), ["closeStatus", "closedAt", "profileIdSuffix", "reason"]);
  assert.equal(status.slots.length, 1);
  assert.equal(status.slots[0]?.reviewReason, undefined);
  const restarted = f.restart();
  const restored = await restarted.status();
  assert.equal(restored.reviewRecords?.[0]?.reason, "email_verification_after_totp");
});

test("Stop aborts admission even if safety preparation settles after Stop completes", async () => {
  let releaseLoad!: () => void, creates = 0;
  const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
  const registry = emptyAutoCreateRegistry();
  const pool = new AutoCreateProxyPool({ async fetchCandidates() { return ["10.0.0.1:1001"]; }, async probe() { return 10; } });
  const supervisor = new AutoCreateSupervisor({
    proxyPool: pool, controlStore: passThroughControlStore(), prepareSafetyV2: async () => { await loadGate; }, stopDrainTimeoutMs: 5,
    async createProfile() { creates += 1; throw new Error("must not create after Stop"); },
    async retryProfile() { throw new Error("must not retry"); }, async inspectProfile() { return "unknown"; },
    async healthCheck() { return 10; }, async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(registry); },
    async saveRegistry(next) { return structuredClone(next); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const starting = supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  await new Promise((resolve) => setImmediate(resolve));
  await supervisor.stop();
  releaseLoad();
  await assert.rejects(starting, /AC_START_STOPPED/);
  assert.equal(creates, 0);
  assert.equal(supervisor.snapshot().mode, "stopped");
});

test("reviewed account remains blocked after registry reload while new accounts proceed", async () => {
  const first = fixture({ login: "unknown", emailAfterTotp: true });
  await first.supervisor.start({ accountsText: line(1), settings: { targetSlots: 1 } });
  for (let i = 0; i < 3; i++) await first.supervisor.tick();
  const persisted = structuredClone(first.registry);
  assert.equal(persisted.reviewRecords?.length, 1);
  assert.equal(persisted.slots.length, 0);
  persisted.mode = "stopped";
  const fresh = fixture({ registry: persisted });
  await fresh.supervisor.start({ accountsText: `${line(1)}\n${line(3)}`, settings: { targetSlots: 1 } });
  await fresh.supervisor.tick();
  assert.equal(fresh.supervisor.snapshot().queueProgress?.reached, 2);
  assert.deepEqual(fresh.usedAccounts, ["account3@example.invalid"]);
  assert.equal((await fresh.supervisor.status()).reviewRecords?.length, 1);
});

for (const scenario of ["physicalUnknown", "stopFails"] as const) test(`review slot is retained if ${scenario}`, async () => {
  const f = fixture({ login: "unknown", emailAfterTotp: true, [scenario]: true });
  await f.supervisor.start({ accountsText: `${line(1)}\n${line(2)}`, settings: { targetSlots: 1, cleanupLocalCache: true } });
  for (let i = 0; i < 4; i++) await f.supervisor.tick();
  assert.equal(f.created, 1);
  assert.equal(f.cleaned, 0);
  assert.equal((await f.supervisor.status()).reviewRecords?.length, 0);
  assert.equal((await f.supervisor.status()).slots.length, 1);
});

test("failed durable review write retains the slot and never starts the next account", async () => {
  const f = fixture({ login: "unknown", emailAfterTotp: true,
    async beforeSave(next) { if (next.reviewRecords?.length) throw new Error("review write failed"); } });
  await f.supervisor.start({ accountsText: `${line(1)}\n${line(2)}`, settings: { targetSlots: 1 } });
  for (let i = 0; i < 4; i++) { try { await f.supervisor.tick(); } catch {} }
  assert.equal(f.created, 1);
  assert.equal(f.registry.slots.length, 1);
  assert.equal(f.registry.reviewRecords?.length ?? 0, 0);
  assert.equal(f.cleaned, 0);
});

test("public review projection never reveals stored names, credentials or digest", async () => {
  const registry = emptyAutoCreateRegistry();
  registry.reviewSalt = "c".repeat(64);
  registry.reviewRecords = [{ operationId: "secret-operation", profileId: "abcdef123456abcdef123456", profileName: "secret-password",
    accountMasked: "secret-2fa", accountReviewDigest: "d".repeat(64), reason: "email_verification_after_totp", closedAt: "2026-01-01T00:00:00.000Z" }];
  const f = fixture({ registry });
  const status = await f.supervisor.status();
  assert.equal(status.reviewRecords?.[0]?.profileIdSuffix, "abcdef123456");
  const json = JSON.stringify(status.reviewRecords);
  assert.doesNotMatch(json, /secret|dddddddd|abcdef123456abcdef123456/);
});

test("queue position counts original nonblank rows and survives pause without another reservation", async () => {
  const f = fixture();
  const start = await f.supervisor.start({ accountsText: [line(1), "  ", line(2)].join("\r\n") });
  assert.deepEqual(start.queueProgress, { reached: 0, total: 2, bySlot: {} });
  await f.supervisor.tick();
  const paused = await f.supervisor.pause();
  assert.deepEqual(paused.queueProgress, { reached: 1, total: 2, bySlot: { 1: 1 } });
  assert.equal(f.restart().snapshot().queueProgress, undefined);
  await f.supervisor.stop();
  assert.equal(f.supervisor.snapshot().queueProgress, undefined);
});
