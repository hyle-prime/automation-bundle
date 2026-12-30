import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyEvidence } from "./autoCreateEvidence.js";
import { writeAutoCreateRegistry, readAutoCreateRegistry } from "./autoCreateRegistry.js";
import { autoCreateCompletionEventId, createAutoCreateControlStore } from "./autoCreateControlStore.js";
import type { AutoCreateRegistry } from "./autoCreateTypes.js";

test("evidence survives restart and registry discards extensions and inconsistent evidence", async () => {
 const folder = await mkdtemp(join(tmpdir(), "synthetic-evidence-"));
 try {
  const path = join(folder, "registry.json");
  const evidence = classifyEvidence("manual_action_required", "manual_action:human_verification");
  const registry: AutoCreateRegistry = { version: 1, runId: "synthetic-run", mode: "paused", generation: 2,
   targetSlots: 1, updatedAt: "2026-01-01T00:00:00.000Z", slots: [{slot: 1, operationId: "synthetic-op",
    state: "LOGIN_UNCONFIRMED", loginAttempts: 1, proxyFailureCount: 0, createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z", evidence: Object.assign({}, evidence, { metadata: "synthetic_private_canary" }) }] };
  await writeAutoCreateRegistry(registry, "synthetic-save", path);
  assert.doesNotMatch(await readFile(path,"utf8"), /synthetic_private_canary/);
  const loaded = await readAutoCreateRegistry(path);
  assert.equal(loaded.mode, "stopped");
  assert.deepEqual(loaded.slots[0].evidence, evidence);
  const raw = JSON.parse(await readFile(path,"utf8"));
  raw.slots[0].evidence.reasonCode = "unrecognized_enum";
  await writeFile(path, JSON.stringify(raw));
  assert.equal((await readAutoCreateRegistry(path)).slots[0].evidence, undefined);
 } finally { await rm(folder,{recursive:true,force:true}); }
});

test("completion inbox stores only normalized evidence and restart preserves deduplication", async () => {
 const folder = await mkdtemp(join(tmpdir(), "synthetic-completion-"));
 try {
  const path = join(folder,"control.json"); const store = createAutoCreateControlStore(path);
  await store.ensureCommitted();
  const evidence = classifyEvidence("page_timeout", "page_timeout");
  const base = { owner: {generation:2,operationId:"synthetic-op"}, slot:1, profileId:"1".repeat(24),
    attemptId:"synthetic-op:login:1", outcome:"unknown" as const };
  const event = {...base, eventId:autoCreateCompletionEventId(base), status:"pending" as const, attempts:0,
    receivedAt:"2026-01-01T00:00:00.000Z", updatedAt:"2026-01-01T00:00:00.000Z",
    evidence:Object.assign({},evidence,{metadata:"synthetic_private_canary"})};
  await store.acceptCompletion(event);
  assert.doesNotMatch(await readFile(path,"utf8"),/synthetic_private_canary/);
  const restarted = createAutoCreateControlStore(path);
  assert.deepEqual((await restarted.pendingCompletions())[0].evidence,evidence);
  await restarted.acceptCompletion(event);
  assert.equal((await restarted.pendingCompletions()).length,1);
 } finally { await rm(folder,{recursive:true,force:true}); }
});

