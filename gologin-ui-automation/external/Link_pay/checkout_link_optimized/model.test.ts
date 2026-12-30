import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseLines,
  parseOutcomes,
  fitDecision,
  probability,
  evaluate,
  binsFromPredictions,
  assessPriority,
  legacyAudit,
} from "./src/model.ts";
const id = (n: number, c = "2") =>
  n.toString(16).padStart(32, "0").slice(0, 5) +
  c +
  n.toString(16).padStart(32, "0").slice(6);
test("parser validates origin and distinguishes pending", () => {
  assert.equal(
    parseLines("https://evil.example/checkout/openai_llc/oaics_" + id(1))[0].id,
    undefined,
  );
  assert.equal(
    parseOutcomes(id(1) + " PENDING\n" + id(1) + " X").errors.length,
    1,
  );
  const result = parseOutcomes(id(1) + " PENDING\n" + id(2) + " X\n" + id(3));
  assert.equal(result.pending, 1);
  assert.deepEqual(
    result.rows.map((r) => r.actual),
    [true, false],
  );
});
test("empty and single-class baseline", () => {
  assert.equal(probability(fitDecision([]), id(1)), null);
  assert.equal(
    probability(fitDecision([{ id: id(1), actual: true }]), id(2)),
    2 / 3,
  );
});
test("nested held-out results are complete and deterministic", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: id(i + 1, i % 2 ? "5" : "2"),
    actual: i % 2 === 0,
  }));
  const original = JSON.stringify(rows);
  const result = evaluate(rows);
  assert.equal(result.predictions.length, 40);
  assert.equal(new Set(result.predictions.map((r) => r.id)).size, 40);
  assert.equal(JSON.stringify(rows), original);
  assert.deepEqual(evaluate(rows), result);
  const model = fitDecision(rows);
  assert.equal(model.family, "logistic");
  assert.ok(
    probability(model, id(99, "2"))! > probability(model, id(99, "5"))!,
  );
});
test("priority requires prospective sample support and Wilson bounds", () => {
  assert.equal(assessPriority(0.9, []).tier, "U");
  for (const [n, s, tier] of [
    [19, 19, "U"],
    [20, 20, "S"],
    [20, 18, "A"],
    [20, 15, "U"],
  ] as const) {
    const bins = binsFromPredictions(
      Array.from({ length: n }, (_, i) => ({ p: 0.85, actual: i < s })),
    );
    assert.equal(assessPriority(0.85, bins).tier, tier);
  }
  const bins = binsFromPredictions([
    { p: 0.2, actual: true },
    { p: 0.4, actual: false },
    { p: 1, actual: true },
  ]);
  assert.equal(
    bins.reduce((n, b) => n + b.n, 0),
    3,
  );
  assert.equal(bins[1].n, 1);
});
test("legacy audit relearns without held-out row", () => {
  const result = legacyAudit([
    { id: id(1), actual: true },
    { id: id(2), actual: false },
  ]);
  assert.equal(result.heldOut.S.n + result.heldOut.A.n, 0);
});
test("original 104 demonstrate why in-sample grades are misleading", () => {
  const source = readFileSync(
    new URL("./src/data/linksData.ts", import.meta.url),
    "utf8",
  );
  const match = /RAW_DATASET_TEXT\s*=\s*`([\s\S]*?)`/.exec(source);
  assert.ok(match);
  const rows = parseOutcomes(match[1]).rows;
  assert.equal(rows.length, 104);
  const audit = legacyAudit(rows);
  assert.equal(audit.inSample.S.success + audit.inSample.A.success, 37);
  assert.equal(audit.heldOut.S.n + audit.heldOut.A.n, 3);
  assert.equal(audit.heldOut.S.success + audit.heldOut.A.success, 0);
  const evaluation = evaluate(rows);
  assert.equal(evaluation.predictions.length, 104);
  assert.ok(evaluation.baselineBrier !== null);
});
