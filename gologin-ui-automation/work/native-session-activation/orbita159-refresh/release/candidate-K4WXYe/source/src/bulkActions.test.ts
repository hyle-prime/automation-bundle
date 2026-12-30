import assert from "node:assert/strict";
import test from "node:test";
import { bulkSelectionOutcome } from "./gologin/bulkActions.js";

test("bulk selection cancels the entire mutation when any target is missing", () => {
  const result = bulkSelectionOutcome(["Profile A", "Profile B"], ["profile a"]);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.items.map((item) => item.status), ["skipped", "failed"]);
  assert.equal(result.summary.success, 0);
});
import { bulkEdit } from "./gologin/bulkActions.js";
import type { Page } from "playwright";

test("extra selections and duplicate targets cannot authorize bulk actions", () => {
  for (const [targets, checked] of [
    [["A"], ["A", "B"]], [["A", "A"], ["A", "A"]], [["A", "B"], ["A", "A"]]
  ] as const) {
    assert.equal(bulkSelectionOutcome([...targets], [...checked]).status, "failed");
  }
});

function fixture(extra = 0, fail = false) {
  const rows = ["A", "B", "C"].map((name, index) => ({
    name, id: String(index + 1).repeat(24), checked: index === 0, valid: true
  }));
  let calls = 0;
  let checks = 0;
  const page = {
    url: () => "https://example.invalid/#/profileList",
    waitForFunction: async () => {}, waitForTimeout: async () => {},
    evaluate: async () => ({ rows: structuredClone(rows), totals: [extra + rows.filter(row => row.checked).length] }),
    getByText: () => ({
      first() { return this; }, count: async () => 1, isVisible: async () => true,
      click: async () => { calls++; }
    }),
    locator: (selector: string) => ({
      count: async () => 0, first() { return this; }, waitFor: async () => {},
      check: async () => {
        checks++;
        rows[1]!.checked = true;
        if (fail) throw new Error("detached after check");
      },
      uncheck: async () => {
        const target = rows.find(row => selector.includes(row.id));
        if (target) target.checked = false;
      }
    })
  } as unknown as Page;
  const run = () => bulkEdit(page, { profiles: ["A","B"], actions: { updateFingerprint: true } } as Parameters<typeof bulkEdit>[1],
    { write: async () => {} } as unknown as Parameters<typeof bulkEdit>[2], true);
  return { rows, run, checks: () => checks, calls: () => calls };
}

test("bulk checks exact set and restores preexisting checks", async () => {
  const f = fixture();
  await f.run();
  assert.equal(f.calls(), 1);
  assert.deepEqual(f.rows.map(r => r.checked), [true,false,false]);
});

test("hidden extra selection blocks dispatch", async () => {
  const f = fixture(1);
  assert.equal((await f.run()).status, "failed");
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.rows.map(r => r.checked), [true,false,false]);
});

test("failed check cannot clear user selections", async () => {
  const f = fixture(0, true);
  assert.equal((await f.run()).status, "failed");
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.rows.map(r => r.checked), [true,false,false]);
  assert.equal(f.checks(), 1);
});

test("duplicate rendered targets refuse even the first check", async () => {
  const f = fixture();
  f.rows[2]!.name = "B";
  assert.equal((await f.run()).status, "failed");
  assert.equal(f.checks(), 0);
  assert.equal(f.calls(), 0);
});
