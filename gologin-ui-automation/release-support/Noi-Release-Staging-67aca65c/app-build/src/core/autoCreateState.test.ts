import test from "node:test";
import assert from "node:assert/strict";
import { emptyAutoCreateRegistry, isAutoCreateRegistry, readAutoCreateRegistry, writeAutoCreateRegistry } from "./autoCreateRegistry.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { occupiedAutoCreateSlots, reserveAutoCreateSlot, transitionAutoCreateSlot } from "./autoCreateState.js";

test("create intents and unknown effects reserve the nine-slot quota", () => {
  const registry = emptyAutoCreateRegistry(9, "2026-01-01T00:00:00.000Z");
  for (let index = 0; index < 9; index += 1) {
    const slot = reserveAutoCreateSlot(registry, `2026-01-01T00:00:0${index}.000Z`, `op-${index}`);
    assert.equal(slot?.slot, index + 1);
    if (index % 2) transitionAutoCreateSlot(registry, slot!.slot, slot!.operationId, "CREATE_UNKNOWN");
  }
  assert.equal(occupiedAutoCreateSlots(registry), 9);
  assert.equal(reserveAutoCreateSlot(registry), null);
  assert.equal(isAutoCreateRegistry(registry), true);
});

test("persisted registry rejects secret-shaped fields", () => {
  const registry = emptyAutoCreateRegistry();
  const slot = reserveAutoCreateSlot(registry)!;
  Object.assign(slot, { email: "secret@example.com", password: "secret" });
  assert.equal(isAutoCreateRegistry(registry), false);
});

test("stale operation cannot transition a reused slot", () => {
  const registry = emptyAutoCreateRegistry();
  const slot = reserveAutoCreateSlot(registry)!;
  assert.throws(() => transitionAutoCreateSlot(registry, slot.slot, "other", "CREATING"), /operation changed/);
});

test("persisted running registry never grants automatic resume after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-registry-"));
  const path = join(directory, "registry.json");
  try {
    const registry = emptyAutoCreateRegistry();
    registry.mode = "running";
    await writeAutoCreateRegistry(registry, "fixture", path);
    assert.equal((await readAutoCreateRegistry(path)).mode, "stopped");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
