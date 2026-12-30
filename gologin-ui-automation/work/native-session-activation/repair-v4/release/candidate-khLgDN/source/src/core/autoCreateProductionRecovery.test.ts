import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAutoCreateProductionSupervisor } from "./autoCreateProduction.js";
import { autoCreateCompletionEventId } from "./autoCreateControlStore.js";
import { defaultAutoCreateRegistryPath, emptyAutoCreateRegistry, readAutoCreateRegistry,
  writeAutoCreateRegistry } from "./autoCreateRegistry.js";
import type { RuntimeSettings } from "./types.js";

async function isolated(run: (open: () => ReturnType<typeof createAutoCreateProductionSupervisor>) => Promise<void>) {
  const old = process.env.LOCALAPPDATA;
  const dir = await mkdtemp(join(tmpdir(), "ac-restart-"));
  process.env.LOCALAPPDATA = dir;
  try {
    await run(() => createAutoCreateProductionSupervisor({ logFolder: dir, timeoutMs: 1000 } as RuntimeSettings));
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = old;
    await rm(dir, { recursive: true, force: true });
  }
}

function prior() {
  const state = emptyAutoCreateRegistry(1);
  state.generation = 3;
  state.mode = "running";
  state.slots.push({ slot: 1, operationId: "synthetic-op", ownerGeneration: 3, networkMode: "noi",
    state: "CREATING", noiStage: "CREATE_MAY_HAVE_RUN", accountState: "reserved",
    loginAttempts: 0, proxyFailureCount: 0, createdAt: state.updatedAt, updatedAt: state.updatedAt });
  return state;
}

test("production recovers an ambiguous Create through Stop and instance replacement", () => isolated(async open => {
  await writeAutoCreateRegistry(prior(), "fixture");
  const instance = open();
  assert.equal((await instance.status()).mode, "stopped");
  const receiver = { stops: 0 };
  instance["dependencies"].stopOwnedProfile = async () => { receiver.stops++; };
  const stopped = await instance.stop();
  assert.equal(stopped.stopCompletion?.phase, "owner-reconciliation");
  const restored = open();
  await restored.status();
  assert.deepEqual(restored["registry"]!.slots, (await readAutoCreateRegistry()).slots);
  assert.equal(restored["registry"]!.slots[0]?.noiStage, "CREATE_MAY_HAVE_RUN");
  assert.equal(restored["registry"]!.slots[0]?.ownerGeneration, 3);
  assert.equal(restored["registry"]!.generation, 4);
  assert.equal(receiver.stops, 0);
}));

test("production saves completion evidence across a fresh instance without an environment flag", () => isolated(async open => {
  const store = open()["controlStore"]!;
  await store.ensureCommitted();
  const base = { owner: { operationId: "synthetic-op", generation: 3 }, slot: 1, attemptId: "synthetic-op:login:1",
    profileId: "a".repeat(24), outcome: "handoff_unconfirmed" as const };
  const now = new Date().toISOString();
  const event = { ...base, eventId: autoCreateCompletionEventId(base), status: "pending" as const,
    receivedAt: now, updatedAt: now, attempts: 0 };
  await store.acceptCompletion(event);
  assert.deepEqual(await open()["controlStore"]!.pendingCompletions(), [event]);
}));

test("a stale production writer cannot erase a replacement owner during Stop", () => isolated(async open => {
  const stale = open();
  await stale.status();
  const replacement = prior();
  await writeAutoCreateRegistry(replacement, "replacement");
  assert.ok((await stale.stop()).stopIncomplete);
  assert.deepEqual((await readAutoCreateRegistry()).slots, replacement.slots);
}));

test("corrupt registry is preserved and blocks production initialization", () => isolated(async open => {
  await writeAutoCreateRegistry(prior(), "fixture");
  await writeFile(defaultAutoCreateRegistryPath(), "{");
  await assert.rejects(open().status(), /malformed/);
  assert.equal(await readFile(defaultAutoCreateRegistryPath(), "utf8"), "{");
}));

test("desktop startup, shutdown and Stop never purge ownership files", async () => {
  for (const file of ["main.ts", "ipc.ts"]) {
    const source = await readFile(new URL("../desktop/" + file, import.meta.url), "utf8");
    assert.equal(source.includes("clearLegacyAutoCreateState("), false, file);
  }
});

test("production cannot infer release from companion readiness or a missing observer", () => isolated(async open => {
  const row = prior().slots[0]!;
  const signal = new AbortController().signal;
  const check = open()["dependencies"].confirmNoiSessionReleased;
  assert.ok(check);
  assert.equal(await check(row, signal), false);
}));

test("production requires an idle broker and an empty Native queue for the exact browser", () => isolated(async () => {
  let idle = false, drained = false;
  const inspected: Array<number | null> = [];
  const expected = "71:638000000000000000";
  const row = { ...prior().slots[0]!, noiProcessIdentity: expected };
  const stop = new AbortController();
  const { confirmNativeRelease } = await import("./autoCreateNoiProductionBridge.js");
  const check = () => confirmNativeRelease(row, stop.signal, {
    isIdle: () => idle,
    isNativePidDrained: (pid: number | null) => { inspected.push(pid); return drained; }
  });
  assert.equal(check(), false);
  idle = true;
  assert.equal(check(), false);
  drained = true;
  assert.equal(check(), true);
  assert.equal(inspected.at(-1), 71);
  row.noiProcessIdentity = "71:bad";
  assert.equal(check(), false);
  row.noiProcessIdentity = expected;
  stop.abort();
  assert.equal(check(), false);
}));
