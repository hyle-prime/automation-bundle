import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { AutoCreateSupervisor, AutoCreateStartUnconfirmedError, createAutoCreateConfirmation } from "./autoCreateSupervisor.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreateRegistry } from "./autoCreateTypes.js";
import { readFileSync } from "node:fs";

test("production Start always archives the previous registry and begins with empty slots", () => {
  const source = readFileSync("src/core/autoCreateProduction.ts", "utf8");
  assert.match(source, /freshStartOnStart:\s*true/);
  assert.match(source, /archivePreviousRun:\s*archiveAutoCreateRun/);
});

function fixture(archiveFails = false) {
  let saved = emptyAutoCreateRegistry();
  saved.generation = 10;
  const now = new Date().toISOString();
  saved.slots = Array.from({ length: 9 }, (_, i) => ({ slot: i + 1, operationId: `old-${i}`, ownerGeneration: 9,
    ownerRevision: 2, profileName: `old-profile-${i}`, profileId: (i + 1).toString(16).padStart(24, "0"),
    state: "WORKFLOW_ACTIVE" as const, workflowLeaseState: "active" as const, workflowLeaseId: `old-lease-${i}`,
    workflowLeaseRevision: 1, loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }));
  const history: AutoCreateRegistry[] = [];
  let creates = 0, stops = 0;
  const supervisor = new AutoCreateSupervisor({
    freshStartOnStart: true, maxParallelSlotPipelines: 9,
    async archivePreviousRun(registry) { if (archiveFails) throw new Error("archive failed"); history.push(registry); },
    proxyPool: new AutoCreateProxyPool({
      async fetchCandidates() { return Array.from({ length: 30 }, (_, i) => `192.0.2.${i + 1}:1234`); }, async probe() { return 1; }
    }),
    async createProfile(input) { creates++; return { profile: { name: `new-${creates}`,
      profileId: (100 + creates).toString(16).padStart(24, "0"), proxyEndpoint: input.proxyEndpoint }, login: "success" }; },
    async retryProfile() { throw new Error("must not retry"); }, async inspectProfile() { return "running"; },
    async healthCheck() { return 1; }, async rotateRunningProfile() {}, async stopOwnedProfile() { stops++; }, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(next); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const text = Array.from({ length: 9 }, (_, i) => `new${i}@example.invalid\tfixture-pass\tJBSWY3DPEHPK3PXP`).join("\n");
  return { supervisor, history, text, get saved() { return saved; }, get creates() { return creates; }, get stops() { return stops; } };
}

test("production fresh Start archives all nine old owners and gives the new run nine empty slots", async () => {
  const f = fixture();
  const first = await f.supervisor.start({ accountsText: f.text });
  assert.equal(first.reservedSlots, 0);
  assert.equal(first.emptySlots, 9);
  assert.equal(f.history.length, 1);
  assert.equal(f.history[0]?.slots.length, 9);
  assert.equal(f.stops, 0);
  assert.equal(f.supervisor.ownsCurrentRunProfile("1".padStart(24, "0")), false);
  assert.equal(await f.supervisor.recordWorkflowEvent({ kind: "TERMINAL_SUCCESS", generation: 9,
    operationId: "old-0", profileId: "1".padStart(24, "0"), workflowLeaseId: "old-lease-0", revision: 2 }), false);
  await f.supervisor.tick();
  for (let i = 0; i < 100 && f.creates < 9; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.creates, 9);
  assert.equal((await f.supervisor.status()).reservedSlots, 9);
  assert.equal(f.stops, 0);
});

test("archive failure prevents fresh Start from discarding any old owner", async () => {
  const f = fixture(true);
  await assert.rejects(f.supervisor.start({ accountsText: f.text }), /AC_START_STATE_WRITE/);
  assert.equal((await f.supervisor.status()).reservedSlots, 9);
  assert.equal(f.saved.slots[0]?.operationId, "old-0");
  assert.equal(f.creates, 0);
  assert.equal(f.stops, 0);
});

test("default Start retains prior owners so a restart cannot replay their capacity", async () => {
  const now = new Date().toISOString();
  let saved = emptyAutoCreateRegistry();
  saved.slots = [{ slot: 1, operationId: "retained-owner", ownerGeneration: 0, ownerRevision: 1,
    profileName: "profile-retained", profileId: "a".repeat(24), state: "WORKFLOW_ACTIVE",
    workflowLeaseState: "active", workflowLeaseId: "retained-lease", workflowLeaseRevision: 1,
    loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now }];
  let creates = 0;
  const supervisor = new AutoCreateSupervisor({
    maxParallelSlotPipelines: 9,
    proxyPool: new AutoCreateProxyPool({ async fetchCandidates() { return ["192.0.2.1:1234"]; }, async probe() { return 1; } }),
    async createProfile() { creates++; throw new Error("capacity is retained"); },
    async retryProfile() { throw new Error("must not retry"); }, async inspectProfile() { return "running"; },
    async healthCheck() { return 1; }, async rotateRunningProfile() {}, async stopOwnedProfile() {}, async deleteProfileCache() {},
    async loadRegistry() { return structuredClone(saved); },
    async saveRegistry(next) { saved = structuredClone(next); return structuredClone(next); },
    schedule() { return 1; }, clearSchedule() {}
  });
  const started = await supervisor.start({ accountsText: "new@example.invalid\tfixture-pass\tJBSWY3DPEHPK3PXP",
    settings: { targetSlots: 1 } });
  assert.equal(started.reservedSlots, 1);
  assert.equal(started.slots[0]?.operationId, "retained-owner");
  await supervisor.tick();
  assert.equal(creates, 0);
});

test("confirmed Create with failed startup retains its exact identity instead of becoming Create unknown", async () => {
  const controller = new AbortController();
  const gate = createAutoCreateConfirmation("op", controller.signal, async () => {}, () => {});
  const rejected = assert.rejects(gate.runtimeReady, (error: unknown) => {
    assert(error instanceof AutoCreateStartUnconfirmedError);
    assert.deepEqual(error.profile, { name: "created", profileId: "f".repeat(24) });
    return true;
  });
  await gate.autoCreateConfirmation.intent("op", ["created"]);
  await gate.autoCreateConfirmation.outcome("op", [{ name: "created", attemptId: "attempt", status: "success",
    submissionPerformed: true, confirmedProfileId: "f".repeat(24) }], async () => ({
      profileName: "created", profileId: "f".repeat(24), status: "stopped"
    }));
  gate.finish(new Error("Run did not dispatch"));
  await rejected;
});
