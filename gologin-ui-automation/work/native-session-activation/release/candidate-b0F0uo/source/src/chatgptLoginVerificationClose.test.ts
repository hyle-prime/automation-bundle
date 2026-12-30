import assert from "node:assert/strict";
import test from "node:test";
import { bindAutoCreatePlacement, LoginProfileFence, closeSelectedLoginProfileForVerification, stopLoginVerificationProfileSafely } from "./core/chatgptLoginBatchService.js";

const reason = "email_verification_after_totp";

test("verified login profile is stopped and confirmed only after its process exits", async () => {
  const seen: string[] = [];
  const result = await closeSelectedLoginProfileForVerification({
    reasonCode: reason, profileId: "profile-id", startStatus: "already_running",
    close: () => stopLoginVerificationProfileSafely({
      allowed: () => true,
      captureProcess: async () => { seen.push("process"); return "pid:creation"; },
      withUi: async operation => operation(),
      identify: async () => { seen.push("identity"); return { status: "running" }; },
      stop: async (_identity, process) => { assert.equal(process, "pid:creation"); seen.push("stop"); },
      inspect: async () => { seen.push("inspect"); return "stopped"; },
      pause: async () => undefined
    })
  });
  assert.equal(result, true);
  assert.deepEqual(seen, ["process", "identity", "process", "stop", "inspect"]);
});

test("login profile close fails closed on missing process, changed owner or unknown process state", async t => {
  for (const fixture of [
    { name: "missing process", process: null, changeOwner: false, state: "stopped", expectedStops: 0 },
    { name: "changed owner", process: "pid:creation", changeOwner: true, state: "stopped", expectedStops: 0 },
    { name: "process unknown", process: "pid:creation", changeOwner: false, state: "unknown", expectedStops: 1 },
    { name: "process still running", process: "pid:creation", changeOwner: false, state: "running", expectedStops: 1 }
  ] as const) await t.test(fixture.name, async () => {
    let active = true, stops = 0;
    const result = await stopLoginVerificationProfileSafely({
      allowed: () => active, captureProcess: async () => fixture.process,
      withUi: async operation => operation(),
      identify: async () => { if (fixture.changeOwner) active = false; return {status: "running"}; },
      stop: async () => { stops++; }, inspect: async () => fixture.state, pause: async () => undefined
    });
    assert.equal(result, false);
    assert.equal(stops, fixture.expectedStops);
  });
});

test("ordinary email verification and tracking errors never invoke profile close", async () => {
  for (const notes of ["email_verification", "totp_tracking_unavailable", ""]) {
    let called = false;
    const result = await closeSelectedLoginProfileForVerification({
      reasonCode: notes, profileId: "profile-id", startStatus: "requested", close: async () => { called = true; return true; }
    });
    assert.equal(result, undefined);
    assert.equal(called, false);
  }
});


test("a stale login cannot reclaim a profile after a newer login completes", () => {
  const fence = new LoginProfileFence();
  fence.begin(["old"]);
  fence.begin(["new"]);
  fence.claim("profile", "new");
  fence.end(["new"]);
  fence.claim("profile", "old");
  assert.equal(fence.isOwner("profile", "old"), false);
  fence.begin(["newest"]);
  fence.claim("profile", "newest");
  assert.equal(fence.isOwner("profile", "newest"), true);
});

test("PID reuse during UI selection cannot deliver Stop to the replacement browser", async () => {
  let receiver = "123:638000000000000001";
  const stopped = new Set<string>();
  const confirmed = await stopLoginVerificationProfileSafely({
    allowed: () => true,
    captureProcess: async () => receiver,
    withUi: async operation => operation(),
    identify: async () => { receiver = "123:638000000000000002"; return { status: "running" }; },
    stop: async () => { stopped.add(receiver); },
    inspect: async () => stopped.has(receiver) ? "stopped" : "running",
    pause: async () => undefined
  });
  assert.equal(confirmed, false);
  assert.equal(stopped.size, 0);
});

test("Auto Create binds placement to the current owner and refuses ambiguous evidence", async () => {
  const profileId = "a".repeat(24);
  const identity = "57:638000000000000003";
  const request = { name: "fixture", profileId, dispatchId: profileId, allowed: () => true,
    observe: async () => ({state: "running" as const, directory: "fixture", identity}) };
  assert.deepEqual(await bindAutoCreatePlacement(request), new Map([["fixture", identity]]));
  await assert.rejects(bindAutoCreatePlacement({...request, dispatchId:"b".repeat(24)}), /CONFLICT/);
  await assert.rejects(bindAutoCreatePlacement({...request, observe: async () => ({state:"unknown", reason:"ACCESS_DENIED"})}), /ACCESS_DENIED/);
  await assert.rejects(bindAutoCreatePlacement({...request, observe: async () => ({state:"stopped"})}), /ABSENT/);
  let active = true;
  await assert.rejects(bindAutoCreatePlacement({...request, allowed: () => active,
    observe: async () => { active = false; return request.observe(); }}), /OWNER_CHANGED/);
});

import { clickBoundStop } from "./gologin/profileRuntime.js";

test("Stop receiver revalidates row after process verification without retargeting", () => {
  const expected = { name: "fixture", id: "a".repeat(24) };
  const effects: string[] = [];
  let id = "b".repeat(24);
  let duplicate = false;
  const row = {
    innerText: "fixture", isConnected: true,
    ownerDocument: { querySelectorAll: (): unknown[] => duplicate ? [row, row] : [row] },
    querySelectorAll: (selector: string) => selector.startsWith("a") ? [] : [{ getAttribute: () => id }]
  };
  const control = { innerText: "Stop", isConnected: true, closest: () => row, matches: () => false,
    getClientRects: () => [{}], click: () => effects.push(id) } as unknown as Element;
  assert.equal(clickBoundStop(control, expected), false);
  id = expected.id;
  duplicate = true;
  assert.equal(clickBoundStop(control, expected), false);
  duplicate = false;
  assert.equal(clickBoundStop(control, expected), true);
  assert.deepEqual(effects, [expected.id]);
});
