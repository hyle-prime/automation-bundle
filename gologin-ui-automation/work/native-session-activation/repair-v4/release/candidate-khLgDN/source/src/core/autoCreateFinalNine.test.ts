import assert from "node:assert/strict";
import { win32 } from "node:path";
import test from "node:test";
import { projectDiagnostic } from "../utils/autoCreateDiagnostics.js";
import { inspectProfileEvidence } from "./autoCreateProcessOwnership.js";
import { productionProcessChecks } from "./autoCreateProduction.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry, isAutoCreateRegistry } from "./autoCreateRegistry.js";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import type { AutoCreatePersistedSlot as Slot, AutoCreateRegistry } from "./autoCreateTypes.js";

const root = "C:\\Fixture\\profiles";
const canary = "SYNTHETIC_PRIVATE_MARKER";
const now = new Date(1_000_000).toISOString();
const id = (slot: number) => String(slot).padStart(24, "0");
const directory = (slot: number) => win32.join(root, id(slot));
const identity = (slot: number) => String(100 + slot) + ":63800000000000000" + slot;

function initialState(): AutoCreateRegistry {
  const registry = emptyAutoCreateRegistry(9, now);
  registry.generation = 3;
  registry.mode = "running";
  registry.slots = Array.from({ length: 9 }, (_, index): Slot => {
    const slot = index + 1;
    return {
      slot, operationId: canary + "-op-" + slot, ownerGeneration: slot === 7 ? 2 : 3, ownerRevision: 1,
      profileName: "fixture-" + slot, profileId: id(slot), localProfileDirectory: directory(slot),
      noiProcessIdentity: identity(slot), networkMode: "noi", state: "CLEANUP_PENDING",
      closeIntentId: "intent-" + slot, closeReason: "terminal_exhausted", closeInitiator: "noi_offer_terminal",
      completionReceiptId: "receipt-" + slot, loginAttempts: 1, proxyFailureCount: 0, createdAt: now, updatedAt: now
    };
  });
  registry.noiOfferReceipts = registry.slots.map(({ operationId, slot }) => ({
    terminalId: "offer-exhausted:" + operationId, operationId, profileId: id(slot), generation: slot === 7 ? 2 : 3,
    requestId: "00000000-0000-4000-8000-00000000000" + slot, revision: "1",
    observationId: "obs-" + slot, attemptId: "attempt-" + slot, documentId: "doc-" + slot
  }));
  assert.ok(isAutoCreateRegistry(registry));
  return registry;
}

for (const reverseRows of [false, true]) for (const reverseCallbacks of [false, true]) {
  test("nine production inventory bindings, reversed rows=" + reverseRows + ", reversed callbacks=" + reverseCallbacks, async () => {
    const initial = initialState();
    let disk = JSON.stringify(initial);
    const read = (): AutoCreateRegistry => JSON.parse(disk);
    const diagnostics: string[] = [];
    const effects: unknown[] = [];
    const unexpected: string[] = [];
    const rows = initial.slots.filter(s => s.slot !== 2).map(({ slot }) => ({
      slot, actualIdentity: slot === 5 ? "105:638000000000009999" : identity(slot),
      command: 'orbita.exe "--user-data-dir=' + directory(slot) + '" --fixture=' + canary,
      state: "running"
    }));
    if (reverseRows) rows.reverse();
    const snapshot = () => rows.filter(row => row.state !== "gone").map(row => ({ ...row }));
    const pending: Array<() => void> = [];
    let hold = true;
    const forbidden = async (): Promise<never> => {
      unexpected.push("unrelated mutation");
      throw new Error("unexpected dependency");
    };
    const results: string[] = [];
    function checks(slot: Slot, signal: AbortSignal, owned = () => true) {
      return productionProcessChecks(slot, signal, owned, event => diagnostics.push(JSON.stringify(projectDiagnostic(event))),
        () => inspectProfileEvidence(slot.profileId, root, slot.localProfileDirectory, signal, slot.noiProcessIdentity, async pid => {
          if (pid !== 100 + slot.slot) unexpected.push("wrong provider target");
          const inventory = snapshot().map(row => ({
            name: "orbita.exe", pid: 100 + row.slot, created: row.actualIdentity.split(":")[1],
            command: row.slot === 4 && slot.slot === 4 ? null : row.command
          }));
          if (hold) await new Promise<void>(resolve => pending.push(resolve));
          return JSON.stringify({ complete: slot.slot !== 9, count: inventory.length, rows: inventory });
        }));
    }
    const dependencies: AutoCreateSupervisorDependencies = {
      now: () => Date.parse(now),
      proxyPool: new AutoCreateProxyPool({ fetchCandidates: forbidden, probe: forbidden }),
      createProfile: forbidden, retryProfile: forbidden, healthCheck: forbidden, rotateRunningProfile: forbidden,
      deleteProfileCache: forbidden, inspectProfile: forbidden,
      async loadRegistry() { return read(); },
      async saveRegistry(next) {
        disk = JSON.stringify(next);
        if (!isAutoCreateRegistry(read())) unexpected.push("invalid registry");
        if (JSON.stringify(read().noiOfferReceipts) !== JSON.stringify(initial.noiOfferReceipts)) unexpected.push("lost receipt");
        return read();
      },
      async writeDiagnostic(event) { diagnostics.push(JSON.stringify(projectDiagnostic(event))); },
      async inspectPhysicalProfile(slot, signal) {
        const result = await checks(slot, signal).observe();
        results.push(slot.slot + ":" + (result.state === "unknown" ? result.reason : result.state));
        return result.state;
      },
      async stopOwnedProfile(slot, signal, current) {
        const target = rows.find(row => id(row.slot) === slot.profileId);
        if (!target || target.state === "gone" || signal.aborted) throw new Error("not running");
        // PID reused after physical inspection, before the receiver authorizes the effect.
        if (slot.slot === 6) target.actualIdentity = "106:638000000000009996";
        const matched = await checks(slot, signal, current).verifyProcess();
        if (!matched || !current?.()) throw new Error("unverified target");
        const checkpoint = read().slots.find(row => row.operationId === slot.operationId);
        effects.push([target.slot, target.actualIdentity, slot.operationId, checkpoint?.noiCloseDispatch, checkpoint?.profileId, checkpoint?.completionReceiptId]);
        target.state = target.slot === 3 ? "exiting" : "gone";
        if (target.slot === 3) throw new Error("lost ACK " + canary);
      }
    };
    const supervisor = new AutoCreateSupervisor(dependencies);
    const live = await supervisor["ensureRegistry"]();
    const reconcile = (instance: AutoCreateSupervisor, slot: Slot) =>
      instance["reconcileNoiCleanup"](structuredClone(slot), new AbortController().signal, 3);
    const jobs = live.slots.map(slot => reconcile(supervisor, slot));
    jobs.push(reconcile(supervisor, live.slots[2]));
    assert.equal(pending.length, 10);
    // Replace one owner and revise another while all ten observations are parked.
    Object.assign(live.slots[6], { operationId: "replacement", ownerGeneration: 3, closeIntentId: "replacement-intent",
      completionReceiptId: "replacement-receipt", state: "STALE_ISOLATED" });
    Object.assign(live.slots[7], { ownerRevision: 2, state: "STALE_ISOLATED" });
    await dependencies.saveRegistry!(live, "replacement");
    const expected = read();
    hold = false;
    if (reverseCallbacks) pending.reverse();
    for (const resume of pending) resume();
    await Promise.all(jobs);

    for (const result of ["4:BROWSER_COMMAND_UNAVAILABLE", "5:IDENTITY_CONFLICT", "6:running",
      "7:running", "8:running", "9:INCOMPLETE_INVENTORY"]) assert.ok(results.includes(result), result);
    assert.deepEqual(read().slots.filter(s => s.slot >= 7), expected.slots.slice(6));
    assert.equal(read().slots.find(s => s.slot === 6)?.noiCloseDispatch, "may_have_run");
    assert.equal(rows.find(r => r.slot === 6)?.actualIdentity, "106:638000000000009996");
    // A competing writer can invalidate an absence probe. Reconcile fresh, serially, after restart.
    assert.deepEqual(read().slots.filter(s => s.slot >= 3).map(s => s.slot), [3, 4, 5, 6, 7, 8, 9]);
    assert.equal(read().slots.find(s => s.slot === 3)?.noiCloseDispatch, "may_have_run");
    assert.equal(rows.find(row => row.slot === 3)?.state, "exiting");
    const restarted = new AutoCreateSupervisor(dependencies);
    const loaded = await restarted["ensureRegistry"]();
    assert.deepEqual(loaded, read());
    for (const slot of [...loaded.slots]) await reconcile(restarted, slot);
    assert.deepEqual(effects.sort(), [1, 3].map(n => [n, identity(n), canary + "-op-" + n, "may_have_run", id(n), "receipt-" + n]));
    assert.deepEqual(unexpected, []);
    assert.deepEqual(read().slots.map(s => s.slot), [3, 4, 5, 6, 7, 8, 9]);
    for (const retained of read().slots) {
      const original = expected.slots[retained.slot - 1];
      for (const key of ["operationId", "ownerGeneration", "profileId", "noiProcessIdentity", "completionReceiptId"] as const) {
        assert.equal(retained[key], original[key], key + " slot " + retained.slot);
      }
    }
    assert.equal(read().slots[0].noiCloseDispatch, "may_have_run");
    assert.deepEqual(read().noiOfferReceipts, initial.noiOfferReceipts);
    const slow = rows.find(row => row.slot === 3)!;
    slow.state = "gone";
    await reconcile(restarted, loaded.slots.find(slot => slot.slot === 3)!);
    assert.deepEqual(read().slots.map(s => s.slot), [4, 5, 6, 7, 8, 9]);
    assert.deepEqual(read().noiOfferReceipts, initial.noiOfferReceipts);
    assert.equal(effects.length, 2);
    assert.deepEqual(unexpected, []);
    assert.ok(diagnostics.length > 0);
    assert.equal(diagnostics.join("").includes(canary), false);
    assert.equal(diagnostics.join("").includes("user-data-dir"), false);
  });
}

