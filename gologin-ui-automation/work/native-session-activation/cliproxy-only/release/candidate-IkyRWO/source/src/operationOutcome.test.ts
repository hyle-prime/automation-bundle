import assert from "node:assert/strict";
import test from "node:test";
import { aggregateOutcomeStatus, operationOutcome } from "./core/operationOutcome.js";

test("outcome aggregation never promotes failed, unknown, or manual work to success", () => {
  assert.equal(aggregateOutcomeStatus([
    { id: "a", phase: "test", status: "success" },
    { id: "b", phase: "test", status: "failed" }
  ]), "partial");
  assert.equal(aggregateOutcomeStatus([
    { id: "a", phase: "test", status: "success" },
    { id: "b", phase: "test", status: "unknown" }
  ]), "partial");
  assert.equal(aggregateOutcomeStatus([
    { id: "a", phase: "test", status: "unknown" }
  ]), "unknown");
  assert.equal(aggregateOutcomeStatus([]), "unknown");
});

test("operation outcome preserves every item and summary count", () => {
  const result = operationOutcome([
    { id: "a", phase: "test", status: "success" },
    { id: "b", phase: "test", status: "failed" },
    { id: "c", phase: "test", status: "skipped" }
  ]);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.summary, {
    requested: 3,
    success: 1,
    failed: 1,
    stopped: 0,
    unknown: 0,
    skipped: 1
  });
});
