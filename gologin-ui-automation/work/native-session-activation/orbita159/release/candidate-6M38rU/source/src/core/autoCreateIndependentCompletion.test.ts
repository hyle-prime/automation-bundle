import assert from "node:assert/strict";
import test from "node:test";
import { AutoCreateSupervisor, type AutoCreateSupervisorDependencies } from "./autoCreateSupervisor.js";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";
import { emptyAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { AutoCreateRegistry } from "./autoCreateTypes.js";

for (const order of ["AB", "BA", "late-B", "blocked-ack"] as const) {
  test(`Nối independently commits B while A waits (${order})`, async () => {
    const date = new Date(1000).toISOString();
    let disk: AutoCreateRegistry = { ...emptyAutoCreateRegistry(9, date), generation: 19, mode: "running",
      slots: ["a", "b"].map((id, i) => ({
        slot: i + 1, operationId: id, ownerGeneration: 19, ownerRevision: 1,
        profileId: id.repeat(24), profileName: "synthetic-" + id, networkMode: "noi",
        state: "LOGIN_PENDING", accountState: "login_pending", accountRuntimeId: "runtime-" + id,
        accountCorrelationId: "correlation-" + id, loginAttempts: 1, proxyFailureCount: 0,
        noiStage: "LOGIN_DISPATCHED", noiRequestId: "request-" + id, createdAt: date, updatedAt: date
      })) };
    const events = disk.slots.map(row => ({
      owner: { generation: 19, operationId: row.operationId }, attemptId: row.operationId + ":login:1",
      slot: row.slot, profileId: row.profileId, accountCorrelationId: row.accountCorrelationId,
      eventId: row.operationId, outcome: "success", status: "pending"
    }));
    if (order === "BA") events.reverse();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let visible = order !== "late-B";
    const effects: string[] = [], marks: string[] = [];
    const forbidden = async (): Promise<never> => { throw Error("unexpected external operation"); };
    const deps: AutoCreateSupervisorDependencies = {
      now: () => 1000, schedule: () => null, clearSchedule() {},
      proxyPool: new AutoCreateProxyPool({ fetchCandidates: forbidden, probe: forbidden }),
      async loadRegistry() { return structuredClone(disk); },
      async saveRegistry(next) { disk = JSON.parse(JSON.stringify(next)); return structuredClone(disk); },
      stopOwnedProfile: forbidden, createProfile: forbidden, retryProfile: forbidden, rotateRunningProfile: forbidden,
      inspectProfile: forbidden, deleteProfileCache: forbidden, async healthCheck() { return null; },
      async inspectPhysicalProfile() { return "running"; },
      async finalizeAccount(profile) {
        effects.push(profile.accountJobId!);
        if (profile.accountJobId === "a" && order !== "blocked-ack") await gate;
        return { receiptId: "receipt-" + profile.accountJobId };
      },
      controlStore: {
        async ensureCommitted() {}, async readWorkflowLease() { return null; },
        async pendingCompletions() {
          return structuredClone(events.filter(e => e.status === "pending" && (visible || e.eventId === "a")));
        },
        async markCompletion(id: string, status: string) {
          if (order === "blocked-ack" && id === "a") await gate;
          marks.push(id + ":" + status);
          events.find(e => e.eventId === id)!.status = status;
        }
      } as any
    };
    const s: any = new AutoCreateSupervisor(deps);
    s.experimentalNoiMode = true;
    s.registry = structuredClone(disk);
    s.settings.targetSlots = 2;
    for (const row of disk.slots) s.accounts.set(row.accountRuntimeId, {
      correlationId: row.accountRuntimeId, state: "login_pending", attempts: 1,
      account: { username: row.operationId + "@example.invalid", password: "", totpSecret: "" }
    });
    try {
      await s.tick();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.ok(effects.includes("a"));
      visible = true;
      for (let n = 0; n < 3; n++) await s.tick();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(disk.slots[1].accountState, "consumed_success");
      assert.equal(disk.slots[1].completionReceiptId, "receipt-b");
      assert.equal(disk.slots[0].accountState, order === "blocked-ack" ? "consumed_success" : "login_pending");
      assert.deepEqual(marks, ["b:committed"]);
      assert.deepEqual([...effects].sort(), ["a", "b"]);
    } finally {
      release();
      await Promise.allSettled(s.activeReconcileTasks.values());
    }
    await s.tick();
    await Promise.allSettled(s.activeReconcileTasks.values());
    assert.deepEqual(disk.slots.map(row => row.completionReceiptId), ["receipt-a", "receipt-b"]);
    assert.deepEqual(marks, ["b:committed", "a:committed"]);
    assert.deepEqual([...effects].sort(), ["a", "b"]);
  });
}
