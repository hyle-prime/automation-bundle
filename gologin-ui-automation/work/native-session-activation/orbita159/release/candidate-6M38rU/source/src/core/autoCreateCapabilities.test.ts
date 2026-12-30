import assert from "node:assert/strict";
import test from "node:test";
import { autoCreateCapabilities, assertResumeAllowed, assertControlTarget, resumeMessage,
  latestSnapshot, assertStartIntent, safeControl } from "./autoCreateCapabilities.js";
import type { AutoCreateSnapshot } from "./autoCreateTypes.js";

const ready = { mode: "paused" as const, stopRequested: false, retainedNoiOwners: false,
  needsNoiTransport: false, noiTransportAvailable: false, hasAccounts: true,
  pendingTasks: false, reconciliationRequired: false, pauseRequested: false };
const target = { runId: "run", generation: 3 };
const paused = { ...target, mode: "paused", revision: 7 } as AutoCreateSnapshot;

for (const [override, code, label] of [
  [{ stopRequested: true }, "STOP_UNCONFIRMED", /Stop/],
  [{ retainedNoiOwners: true, needsNoiTransport: true }, "NOI_TRANSPORT_UNAVAILABLE", /connection/],
  [{ retainedNoiOwners: true, noiTransportAvailable: true }, "NOI_RECONCILE", /Nối/],
  [{ hasAccounts: false }, "RESUME", /queue/],
  [{ pendingTasks: true }, "BUSY", /in progress/],
  [{ reconciliationRequired: true }, "RESUME", /reconciliation/],
  [{ pauseRequested: true }, "BUSY", /Pause/],
  [{ mode: "stopped" }, "RESUME", /paused/]
] as const) {
  test("Resume decision " + JSON.stringify(override), () => {
    const decision = autoCreateCapabilities({ ...ready, ...override });
    assert.equal(decision.canResume, false);
    assert.equal(decision.canPause, false);
    assert.match(resumeMessage(decision), label);
    assert.throws(() => assertResumeAllowed(decision), new RegExp("AC_START_" + code));
  });
}

test("a stale Start cannot become Resume and a stale Resume cannot become Start", () => {
  const current = { ...paused, capabilities: autoCreateCapabilities(ready) };
  const stopped = { ...current, mode: "stopped" as const };
  assertStartIntent(current, target, "resume");
  assertStartIntent(stopped, target, "start");
  assert.throws(() => assertStartIntent(current, target, "start"));
  assert.throws(() => assertStartIntent(stopped, target, "resume"));
  assert.throws(() => assertStartIntent(paused, target, "resume"));
  assert.throws(() => assertControlTarget(current, { ...target, runId: "other" }));
  assert.throws(() => assertControlTarget(current, { ...target, generation: 2 }));
  assert.throws(() => assertControlTarget(current, undefined as never));
  assert.equal(current.capabilities.canResume, true);
  assert.equal(autoCreateCapabilities({ ...ready, mode: "running" }).canPause, true);
  assert.equal(autoCreateCapabilities({ ...ready, mode: "running", pauseRequested: true }).canPause, false);
});

test("newer push survives a delayed poll, duplicate, stale command response and replaced run", () => {
  const newer = { ...paused, revision: 8, capabilities: autoCreateCapabilities(ready) };
  const replacement = { ...paused, runId: "another", generation: 1, revision: 9 };
  let state = latestSnapshot(null, newer);
  for (const stale of [paused, { ...paused, revision: 8 }, { ...paused, revision: undefined }]) {
    state = latestSnapshot(state, stale);
    assert.equal(state, newer);
  }
  assert.equal(latestSnapshot(state, replacement), replacement);
  assert.equal(latestSnapshot(replacement, newer), replacement);
});

test("non-start IPC errors expose only fixed messages", async () => {
  for (const action of ["pause", "stop", "status"] as const) {
    await assert.rejects(safeControl(action, async () => {
      throw new Error("canary\n" + encodeURIComponent("canary://private"), { cause: ["canary"] });
    }), error => error instanceof Error && !JSON.stringify([error.message, error.stack, error.cause]).includes("canary")
      && error.message.includes(action));
  }
});
