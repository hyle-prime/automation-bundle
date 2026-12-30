import assert from "node:assert/strict";
import test from "node:test";
import { progressCounts, progressLogMetrics } from "./jobProgressMetrics.js";

test("login phase starts even without a profile, terminal events count once and expire with logs", () => {
  const profiles = { a: { name: "a", status: "success" }, b: { name: "b", status: "success" } };
  const pending = [{ action: "chatgpt:pending" }];
  const count = (logs: { action: string; profile?: string }[], check = true) =>
    progressCounts(profiles, progressLogMetrics(logs, check).terminalProfiles).complete;
  assert.equal(count([]), 2);
  assert.equal(count(pending), 0);
  assert.equal(count(pending, false), 2);
  for (const suffix of ["login_success", "already_logged_in", "claim_offer_waiting_for_user",
    "claim_offer_completed", "manual_action_required", "invalid_credentials", "invalid_totp", "failed", "stopped"]) {
    const event = { action: "chatgpt:" + suffix, profile: "a" };
    assert.equal(count([event, event, ...pending]), 1);
    assert.equal(count([{ ...event, action: event.action + "_partial" }]), 0);
    assert.equal(count([...pending, event, { ...event, profile: "b" }]), 2);
    assert.equal(count(pending), 0);
  }
});

test("last capability record wins even when its message is absent", () => {
  const action = "create:batch-capability";
  const logs = [{ action, message: "unavailable" }, { action, message: "available" }, { action: "other" }];
  assert.equal(progressLogMetrics(logs, false).batchMessage, "available");
  assert.equal(progressLogMetrics([...logs, { action }], false).batchMessage, undefined);
});

test("matches filtered counts and first active row for all status rotations", () => {
  const statuses = ["success", "failed", "skipped", "unknown", "creating", "running", "verifying", "queued"];
  for (let length = 0; length <= 18; length++) {
    for (let offset = 0; offset < statuses.length; offset++) {
      const rows = Array.from({ length }, (_, i) => ({ name: String(i % 4), status: statuses[(i + offset) % statuses.length] }));
      for (const terminals of [undefined, new Set<string>(), new Set(["1", "2"])]) {
        assert.deepEqual(progressCounts({ ...Object.fromEntries(rows.map((row, i) => [String(i), row])) }, terminals), {
          total: length,
          complete: rows.filter(p => ["failed", "skipped", "unknown"].includes(p.status)
            || (p.status === "success" && (!terminals || terminals.has(p.name)))).length,
          failed: rows.filter(p => p.status === "failed").length,
          unknown: rows.filter(p => p.status === "unknown").length,
          activeIndex: rows.findIndex(p => ["running", "creating", "verifying"].includes(p.status))
        });
      }
    }
  }
});
