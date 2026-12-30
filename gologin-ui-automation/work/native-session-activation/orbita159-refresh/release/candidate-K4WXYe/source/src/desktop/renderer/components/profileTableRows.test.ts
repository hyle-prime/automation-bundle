import test from "node:test";
import assert from "node:assert/strict";
import { profileTableRows } from "./profileTableRows.js";

for (const size of [0, 1, 9, 16, 17, 100, 1000]) {
  test(`profile table preserves first match and row order for ${size} results`, () => {
    const results = Array.from({ length: size }, (_, i) => Object.freeze({
      name: ["__proto__", "", "A", "a", "A ", "constructor"][i % 6],
      status: "success" as const, action: "test", profileId: String(i)
    }));
    const config = Array.from({ length: size + 1 }, (_, i) => ({
      name: results[size - i]?.name ?? "missing", index: 2 * i, status: i % 2 ? "invalid" : "valid"
    }));
    const expected = config.map(({ index, name, status }) => ({
      index, name, invalid: status === "invalid", result: results.find((r) => r.name === name)
    }));
    const actual = profileTableRows(Object.freeze(config), Object.freeze(results));
    assert.deepEqual(actual, expected);
    actual.forEach((row, i) => assert.equal(row.result, expected[i].result));
    assert.deepEqual(profileTableRows([], results), []);
    const only = profileTableRows(undefined, results);
    assert.equal(only.length, size);
    only.forEach((row, i) => {
      assert.deepEqual(row, { index: i + 1, name: results[i].name, invalid: false, result: results[i] });
      assert.equal(row.result, results[i]);
    });
  });
}
