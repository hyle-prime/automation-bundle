import test from "node:test";
import assert from "node:assert/strict";
import { productionProcessChecks } from "./autoCreateProduction.js";
import { mapAutoCreateLogin } from "./autoCreateProduction.js";
import type { ProcessEvidence } from "./autoCreateProcessOwnership.js";

const profileId = "a".repeat(24);
const identity = "102:638910000000000000";
const directory = "C:\\profiles\\" + profileId;
const subject = { operationId: "test-production", profileId, localProfileDirectory: directory, browserProcessIdentity: identity };
const running = { state: "running", identity, directory } as const;
const stopped = { state: "stopped" } as const;

test("Noi receipt timeout and exhausted applied-rotation budget keep distinct completion outcomes",()=>{
 assert.equal(mapAutoCreateLogin("manual_action_required","noi_rotation_receipt_unconfirmed").login,"noi_rotation_unconfirmed");
 assert.equal(mapAutoCreateLogin("manual_action_required","auto_create_ctrl_shift_9_exhausted").login,"handoff_unconfirmed");
});

test("a later owned cleanup startup can recover after the initial inventory retry window",async()=>{
 let scans=0;
 const read=async()=>++scans<=5?{state:"unknown" as const,reason:"BROWSER_COMMAND_UNAVAILABLE" as const}:running;
 const make=()=>productionProcessChecks({...subject,networkMode:"noi"},new AbortController().signal,()=>true,()=>{},read,async()=>{});
 await assert.rejects(make().startup());
 assert.deepEqual(await make().startup(),{localProfileDirectory:directory,browserProcessIdentity:identity});
 assert.equal(scans,6);
});

test("Noi startup retries a transient unreadable process until a fresh complete scan succeeds", async () => {
  let scans = 0;
  const checks = productionProcessChecks({ ...subject, networkMode: "noi", noiProcessIdentity: identity },
    new AbortController().signal, () => true, () => {}, async () => ++scans < 3
      ? { state: "unknown", reason: "BROWSER_COMMAND_UNAVAILABLE" } : running,
    async () => {});
  assert.deepEqual(await checks.startup(), { localProfileDirectory: directory, browserProcessIdentity: identity });
  assert.equal(scans, 3);
});

test("Noi startup stops retrying on cancellation, changed ownership or conflicting identity", async () => {
  for (const scenario of ["cancel", "retired", "conflict"] as const) {
    let scans = 0, owned = true;
    const controller = new AbortController();
    const checks = productionProcessChecks({ ...subject, networkMode: "noi", noiProcessIdentity: identity },
      controller.signal, () => owned, () => {}, async () => {
        scans++;
        return scans === 1 ? { state: "unknown", reason: "BROWSER_COMMAND_UNAVAILABLE" }
          : { state: "unknown", reason: "IDENTITY_CONFLICT" };
      }, async () => { if (scenario === "cancel") controller.abort(); if (scenario === "retired") owned = false; });
    await assert.rejects(checks.startup(), { code: scenario === "conflict" ? "IDENTITY_CONFLICT" : "CANCELLED" });
    assert.equal(scans, scenario === "conflict" ? 2 : 1);
  }
});

function fixture(read: () => Promise<ProcessEvidence>, owner = subject) {
  const controller = new AbortController();
  const events: string[] = [];
  const received: string[] = [];
  let current = true;
  const checks = productionProcessChecks(owner, controller.signal, () => current, event => events.push(event.eventCode), read);
  return { controller, events, checks, retire() { current = false; }, received, async stop() {
    if (await checks.verifyProcess() && current) received.push(identity);
  } };
}

test("production startup requires a current identity and binds both fields from one snapshot", async () => {
  let scans = 0;
  const f = fixture(async () => { scans++; return running; });
  assert.deepEqual(await f.checks.startup(), { localProfileDirectory: directory, browserProcessIdentity: identity });
  assert.equal(scans, 1);
  assert.deepEqual(f.events, ["INVENTORY_STARTED", "INVENTORY_RUNNING"]);
  await f.stop();
  assert.deepEqual(f.received, [identity]);
  assert.equal(await f.checks.verifyAbsent(), false);
});

for (const observation of [stopped, { state: "unknown", reason: "TIMEOUT" } as const,
  { ...running, identity: "102:638910000000000001" }]) {
  test("production rejects missing or replaced process " + JSON.stringify(observation), async () => {
    const f = fixture(async () => observation);
    await assert.rejects(f.checks.startup());
    await f.stop();
    assert.deepEqual(f.received, []);
    assert.equal(await f.checks.verifyAbsent(), observation.state === "stopped");
    assert.equal(f.events.includes("INVENTORY_RUNNING"), false);
  });
}

test("legacy missing identity permits absence proof but never authorizes Stop", async () => {
  let snapshot: ProcessEvidence = running;
  const f = fixture(async () => snapshot, { ...subject, browserProcessIdentity: "" });
  await f.stop();
  assert.deepEqual(f.received, []);
  snapshot = stopped;
  assert.equal(await f.checks.verifyAbsent(), true);
});

for (const action of ["cancel", "replace"]) {
  test("production rejects " + action + " while observing process", async () => {
    const f = fixture(async () => {
      if (action === "cancel") f.controller.abort();
      else f.retire();
      return running;
    });
    await f.stop();
    assert.deepEqual(f.received, []);
    assert.equal(await f.checks.verifyAbsent(), false);
    assert.equal(f.events.includes("INVENTORY_RUNNING"), false);
  });
}


test("production inventory integration preserves reason, limits retries and excludes raw canaries", async () => {
  const { inspectProfileEvidence } = await import("./autoCreateProcessOwnership.js");
  const { projectDiagnostic } = await import("../utils/autoCreateDiagnostics.js");
  const controller = new AbortController();
  const sink: unknown[] = [];
  let scans = 0;
  const owner = { ...subject, networkMode: "noi" as const, noiProcessIdentity: identity, operationId: "PRIVATE_CANARY" };
  const checks = productionProcessChecks(owner, controller.signal, () => true,
    event => sink.push(projectDiagnostic(event)),
    () => inspectProfileEvidence(profileId, "C:\\profiles", directory, controller.signal, identity, async () => {
      scans++;
      return JSON.stringify({ complete: true, count: 1, rows: [
        { name: "chrome.exe", pid: 102, created: identity.split(":")[1], command: null }
      ] });
    }), async () => {});
  await assert.rejects(checks.startup(), { code: "BROWSER_COMMAND_UNAVAILABLE" });
  assert.equal(scans, 10);
  const serialized = JSON.stringify(sink);
  assert.match(serialized, /INVENTORY_RETRIED/);
  assert.match(serialized, /BROWSER_COMMAND_UNAVAILABLE/);
  assert.doesNotMatch(serialized, /PRIVATE_CANARY|chrome\.exe|638910000000000000|INVENTORY_RUNNING/);
});

test("production Stop verifies Nối binding, preserves incomplete exit and observes replacement", async () => {
  const receiver: { current: string; stops: string[] } = { current: running.identity, stops: [] };
  const checks = productionProcessChecks({ ...subject, networkMode: "noi", noiProcessIdentity: identity,
    browserProcessIdentity: "102:638910000000000001" }, new AbortController().signal, () => true, () => {},
    async () => receiver.current ? { ...running, identity: receiver.current } : stopped);
  if (await checks.verifyProcess()) receiver.stops.push(receiver.current);
  assert.equal(await checks.verifyAbsent(), false);
  receiver.current = "102:638910000000000001";
  if (await checks.verifyProcess()) receiver.stops.push(receiver.current);
  assert.equal(await checks.verifyAbsent(), false);
  assert.deepEqual(receiver.stops, [identity]);
  receiver.current = "";
  assert.equal(await checks.verifyAbsent(), true);
});

for (const scenario of ["wrong ID", "route switch", "owner change", "process replaced", "success"]) {
  test("production rotation readback " + scenario, async () => {
    const { verifyRotationReadback } = await import("./autoCreateProduction.js");
    let route = scenario === "wrong ID" ? profileId + "1" : profileId;
    let owned = true;
    let processCurrent = true;
    const reads: string[] = [];
    const result = await verifyRotationReadback({
      profileId, active: () => owned, url: () => "https://synthetic.invalid/#/update/" + route,
      open: async options => {
        assert.deepEqual(options, { readOnly: true });
        return true;
      },
      verifyProcess: async () => processCurrent,
      read: async () => {
        reads.push(route);
        if (scenario === "route switch") route += "?other";
        if (scenario === "owner change") owned = false;
        if (scenario === "process replaced") processCurrent = false;
        return true;
      }
    });
    assert.deepEqual(reads, scenario === "wrong ID" ? [] : [profileId]);
    assert.equal(result, scenario === "success");
  });
}

for (const separator of [" ", "="]) test("production ownership with " + (separator === "=" ? "inline" : "separated") + " directory", async () => {
  const { inspectProfileEvidence } = await import("./autoCreateProcessOwnership.js");
  const command = 'orbita.exe --user-data-dir' + separator + '"' + directory + '"';
  const raw = JSON.stringify({complete:true, count:1, rows:[{pid:102, name:"orbita.exe", created:identity.split(":")[1], command}]});
  const signal = new AbortController().signal;
  const f = fixture(() => inspectProfileEvidence(profileId, "C:\\profiles", directory, signal, identity, async () => raw));
  await f.stop();
  assert.deepEqual(f.received, separator === "=" ? [identity] : []);
  if (separator === "=") assert.deepEqual(await f.checks.startup(), {localProfileDirectory:directory, browserProcessIdentity:identity});
  else await assert.rejects(f.checks.startup(), {code:"INVALID_COMMAND"});
  assert.equal(await f.checks.verifyAbsent(), false);
});
