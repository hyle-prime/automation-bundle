import assert from "node:assert/strict";
import test from "node:test";
import { bulkSelectionOutcome } from "./gologin/bulkActions.js";

test("bulk selection cancels the entire mutation when any target is missing", () => {
  const result = bulkSelectionOutcome(["Profile A", "Profile B"], ["profile a"]);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.items.map((item) => item.status), ["skipped", "failed"]);
  assert.equal(result.summary.success, 0);
});
