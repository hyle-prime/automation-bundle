import assert from "node:assert/strict";
import test from "node:test";
import { reserveQuickCreateAssignments } from "./core/quickCreateService.js";
import type { reserveAccountAssignments } from "./core/accountAssignmentLedger.js";
import { reserveAccountAssignments as reserveLedger } from "./core/accountAssignmentLedger.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const rows = [{ account: { username: "fixture@example.invalid", password: "fixture", totpSecret: "fixture" }, profile: "worker" }];
const entry = { correlationId: "opaque-correlation", profile: "worker", assignedAt: "2026-01-01T00:00:00Z", jobId: "owner-op", result: "reserved" as const };

test("supervised reservation passes the same operation ID and awaits binding", async () => {
  const order: string[] = [];
  const reserve: typeof reserveAccountAssignments = async (_rows, options) => {
    assert.equal(options?.jobId, "owner-op"); order.push("reserved"); return [entry];
  };
  await reserveQuickCreateAssignments(rows, { supervised: true, createdJobId: "owner-op",
    onAssignments: async assignments => { assert.equal(assignments[0]!.jobId, "owner-op"); order.push("bound"); } }, reserve);
  order.push("create");
  assert.deepEqual(order, ["reserved", "bound", "create"]);
});

test("competing supervised reservations cannot both authorize Create for one account", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-assignment-race-"));
  try {
    const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
    await reserveLedger([{ account: { ...rows[0]!.account, username: "other@example.invalid" }, profile: "other" }],
      { paths, jobId: "other-op" });
    const receiver = new Map<string, string>();
    const reserve: typeof reserveAccountAssignments = (input, options) => reserveLedger(input, { ...options, paths });
    const attempt = async (jobId: string) => {
      await reserveQuickCreateAssignments(rows, { supervised: true, createdJobId: jobId, allowAccountReuse: true,
        onAssignments: () => {} }, reserve);
      receiver.set(jobId, rows[0]!.profile);
    };
    const results = await Promise.allSettled([attempt("owner-op-1"), attempt("owner-op-2")]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(receiver.size, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("reservation failure, absent binding, mismatched receipt and rejected callback all block Create", async () => {
  for (const mode of ["write-failed", "callback-absent", "receipt-empty", "id-mismatch", "callback-failed"] as const) {
    let creates = 0, reserves = 0;
    const reserve: typeof reserveAccountAssignments = async () => {
      reserves++;
      if (mode === "write-failed") throw new Error("write failed");
      if (mode === "receipt-empty") return [];
      return [{ ...entry, jobId: mode === "id-mismatch" ? "different-op" : "owner-op" }];
    };
    await assert.rejects(async () => {
      await reserveQuickCreateAssignments(rows, { supervised: true, createdJobId: "owner-op",
        onAssignments: mode === "callback-absent" ? undefined : async () => {
          if (mode === "callback-failed") throw new Error("binding failed");
        } }, reserve);
      creates++;
    });
    assert.equal(creates, 0, mode);
    if (mode === "callback-absent") assert.equal(reserves, 0);
  }
});

test("legacy Quick Create leaves assignment ID generation to the ledger", async () => {
  await reserveQuickCreateAssignments(rows, { supervised: false, createdJobId: "quick-create-untracked" }, async (_rows, options) => {
    assert.equal(options?.jobId, undefined);
    return [entry];
  });
});
