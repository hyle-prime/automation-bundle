import assert from "node:assert/strict";
import test from "node:test";
import { JobRunner } from "../src/core/jobRunner.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/core/types.js";

async function runWithDispatchData(command: "quick-create" | "bulk-edit", data: Record<string, unknown>) {
  const runner = new JobRunner() as JobRunner & { dispatch: () => Promise<Record<string, unknown>> };
  runner.dispatch = async () => data;
  return runner.run({ command, settings: DEFAULT_RUNTIME_SETTINGS, execute: command === "quick-create" });
}

test("AUD-COR-001: 6 created, 1 login success and 5 login failures is partial", async () => {
  const data = {
    creation: { requested: 6, success: 6, failed: 0, outcomes: ["p1", "p2", "p3", "p4", "p5", "p6"] },
    chatGptLogin: { total: 6, success: 1, manualActionRequired: 0, failed: 5 }
  };
  const result = await runWithDispatchData("quick-create", data);
  console.log("AUD-COR-001 1/6 actual:", result);
  assert.equal(String(result.status), "partial");
  assert.deepEqual(result.data, data, "Partial result must retain every successful profile and failed login.");
});

test("AUD-COR-002: bulk edit 8 of 10 targets is partial", async () => {
  const data = {
    operation: "bulk-edit",
    requested: 10,
    success: 8,
    failed: 2,
    outcomes: Array.from({ length: 10 }, (_, index) => ({ profile: `p${index + 1}`, status: index < 8 ? "success" : "failed" }))
  };
  const result = await runWithDispatchData("bulk-edit", data);
  console.log("AUD-COR-002 8/10 actual:", result);
  assert.equal(String(result.status), "partial");
  assert.deepEqual(result.data, data);
});

test("AUD-COR-001: created profile requiring manual action is partial, not success", async () => {
  const data = {
    creation: { requested: 1, success: 1, failed: 0 },
    chatGptLogin: { total: 1, success: 0, manualActionRequired: 1, failed: 0 },
    outcomes: [{ profile: "p1", status: "manual_action_required" }]
  };
  const result = await runWithDispatchData("quick-create", data);
  console.log("AUD-COR-001 manual-action actual:", result);
  assert.equal(String(result.status), "partial");
  assert.deepEqual(result.data, data);
});
