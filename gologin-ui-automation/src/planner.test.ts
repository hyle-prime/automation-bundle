import assert from "node:assert/strict";
import test from "node:test";
import { AutomationConfigSchema } from "./config/schema.js";
import { buildPlan } from "./planner.js";

test("groups identical profiles and detects advanced edits", () => {
  const config = AutomationConfigSchema.parse({
    profiles: [
      { name: "one", os: "Windows", advanced: { language: "en-US" } },
      { name: "two", os: "Windows", advanced: { language: "en-US" } }
    ]
  });
  const plan = buildPlan(config);
  assert.equal(plan.profileCount, 2);
  assert.deepEqual(plan.identicalGroups, [["one", "two"]]);
  assert.equal(plan.perProfileAdvanced.length, 2);
});
