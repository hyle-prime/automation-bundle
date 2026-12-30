import assert from "node:assert/strict";
import test from "node:test";
import { assertNovProxyRotationProvider, withProfileRestartCompensation } from "./core/rotateProxyService.js";

test("rotate refuses a cached Cliproxy profile before fetching a NovProxy credential", () => {
  assert.throws(
    () => assertNovProxyRotationProvider("US-002", "cliproxy"),
    /supports NovProxy profiles only/
  );
  assert.doesNotThrow(() => assertNovProxyRotationProvider("US-001", "novproxy"));
  assert.doesNotThrow(() => assertNovProxyRotationProvider("legacy-profile", undefined));
});

test("rotate compensation restarts a profile when mutation fails after stop", async () => {
  const calls: string[] = [];
  const result = await withProfileRestartCompensation({
    wasRunning: true,
    stop: async () => { calls.push("stop"); return "stopped"; },
    mutate: async () => { calls.push("mutate"); throw new Error("save failed"); },
    restart: async () => { calls.push("restart"); return "running"; }
  });
  assert.deepEqual(calls, ["stop", "mutate", "restart"]);
  assert.match(String(result.mutationError), /save failed/);
  assert.equal(result.restartStatus, "running");
  assert.equal(result.stoppedByOperation, true);
});

test("rotate compensation reports mutation and restart failures separately", async () => {
  const result = await withProfileRestartCompensation({
    wasRunning: true,
    stop: async () => "stopped",
    mutate: async () => { throw new Error("verification failed"); },
    restart: async () => { throw new Error("restart failed"); }
  });
  assert.match(String(result.mutationError), /verification failed/);
  assert.match(String(result.recoveryError), /restart failed/);
});

test("rotate compensation never starts a profile that was originally stopped", async () => {
  let restartCalls = 0;
  const result = await withProfileRestartCompensation({
    wasRunning: false,
    stop: async () => "stopped",
    mutate: async () => "saved",
    restart: async () => { restartCalls += 1; return "running"; }
  });
  assert.equal(result.mutation, "saved");
  assert.equal(result.stoppedByOperation, false);
  assert.equal(restartCalls, 0);
});

test("rotate compensation treats an unknown stop as unsafe and still attempts recovery", async () => {
  let mutationCalls = 0;
  let restartCalls = 0;
  const result = await withProfileRestartCompensation({
    wasRunning: true,
    stop: async () => "unknown",
    mutate: async () => { mutationCalls += 1; return "saved"; },
    restart: async () => { restartCalls += 1; return "running"; }
  });
  assert.equal(mutationCalls, 0);
  assert.equal(restartCalls, 1);
  assert.match(String(result.mutationError), /could not be verified/);
});
