import assert from "node:assert/strict";
import test from "node:test";
import type { LogRecord } from "../../core/types.js";
import { buildChatGptRows, countVerifiedGpmProfiles } from "./chatGptStatus.js";

const oldBuild = "v0.1.157 build 20261215-login-classifier-recovery";
const expected = "v0.1.211 build 20261221-windows-readiness";
function entry(status: string, data: Record<string, unknown> = {}, message?: string): LogRecord {
  return {
    command: "create-profiles", action: "chatgpt:" + status, profile: "profile-10051",
    timestamp: "2026-12-21T00:00:00Z", status: "started", message,
    details: { provider: "gpm", instanceId: "first", profileId: "one", helperVersion: expected,
      expectedHelperVersion: expected, extensionEvent: "presence", ...data }
  };
}
const ready = entry("chatgpt_tab_ready");
const rejected = entry("extension_not_reloaded", { helperVersion: oldBuild });
const firstRow = (logs: LogRecord[]) => buildChatGptRows(logs, "first")[0]!;

test("a rejected presence overrides an earlier match, even after browser launch and telemetry", () => {
  const logs = [ready, rejected, entry("profile_opened", { extensionEvent: undefined }),
    entry("input-telemetry", { diagnostic: true }), entry("chatgpt_tab_ready", { extensionEvent: "denied" })];
  const row = firstRow(logs);
  assert.equal(countVerifiedGpmProfiles(logs, "first"), 0);
  assert.equal(row.login, "extension_not_reloaded");
  assert.equal(row.extension, "Version mismatch");
  assert.ok(row.notes.includes(oldBuild) && row.notes.includes(expected));
  assert.equal(row.browser, "profile_opened");
  const recovered = firstRow([...logs, ready]);
  assert.equal(recovered.helperVerified, true);
  assert.equal(recovered.manualAction, undefined);
  assert.equal(recovered.login, "");
  assert.ok(!recovered.notes.includes(oldBuild));
});

test("preflight, unbound reports, missing build and explicitly rejected matches are never verified", () => {
  for (const data of [
    { helperRuntimeVerified: false }, { expectedHelperVersion: undefined }, { helperVersion: undefined },
    { extensionEvent: "presence_no_nonce" }, { extensionEvent: "denied" }, { extensionEvent: undefined },
    { profileId: "" }, { helperVersion: "unrecognized", expectedHelperVersion: "unrecognized" }
  ]) assert.equal(countVerifiedGpmProfiles([entry("chatgpt_tab_ready", data)], "first"), 0);
  assert.equal(firstRow([entry("extension_not_reloaded")]).helperVerified, false);
  assert.match(firstRow([entry("extension_not_reloaded", { helperVersion: undefined })]).notes, /missing/);
});

test("different builds cannot appear verified even if the action says ready", () => {
  const row = firstRow([entry("chatgpt_tab_ready", { helperVersion: oldBuild })]);
  assert.equal(row.helperVerified, false);
  assert.equal(row.manualAction?.label, "Helper rejected");
  const unsafe = firstRow([entry("extension_not_reloaded", { helperVersion: "private@example.com" })]);
  assert.doesNotMatch(unsafe.notes, /private|example/);
});

test("each GPM instance has its own verified profile count and a new start resets it", () => {
  const logs = [ready, ready, entry("extension_not_reloaded", { instanceId: "second", helperVersion: oldBuild })];
  assert.equal(countVerifiedGpmProfiles(logs, "first"), 1);
  assert.equal(countVerifiedGpmProfiles(logs, "second"), 0);
  assert.equal(buildChatGptRows(logs, "first").length, 2);
  logs.push(entry("starting_profile", { extensionEvent: undefined, helperVersion: undefined }));
  assert.equal(countVerifiedGpmProfiles(logs, "first"), 0);
});

test("both unknown manual-action formats stay readable through heartbeats", () => {
  for (const reason of ["manual_action:unknown;private=data", "manual_action_unknown"]) {
    const logs = [entry("manual_action_required", { extensionEvent: "result" }, reason), ready,
      entry("manual_action_required", {}, "GPM helper event: presence")];
    const row = firstRow(logs);
    assert.equal(row.manualAction?.label, "Review login page");
    assert.match(row.notes, /manually/);
    assert.doesNotMatch(row.notes, /private/);
    const done = firstRow([...logs, entry("login_success", { extensionEvent: "result" })]);
    assert.equal(done.manualAction, undefined);
    assert.equal(done.notes, "");
  }
});

test("GoLogin uses structured notes when the message is already translated", () => {
  const row = firstRow([entry("manual_action_required", { provider: "gologin", extensionEvent: "state",
    notes: "manual_action:unknown" }, "Manual action required")]);
  assert.equal(row.manualAction?.label, "Review login page");
  assert.equal(row.login, "manual_action_required");
});

