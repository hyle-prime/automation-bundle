import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { atomicUpdateJson, readJsonStrict } from "./utils/atomicFile.js";

interface CounterState { version: 1; count: number }
function isCounterState(value: unknown): value is CounterState {
  return Boolean(value)
    && typeof value === "object"
    && (value as Partial<CounterState>).version === 1
    && Number.isInteger((value as Partial<CounterState>).count);
}

test("atomic JSON update serializes concurrent writers without corrupting JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-atomic-state-"));
  const path = join(directory, "state.json");
  try {
    await Promise.all(Array.from({ length: 20 }, (_, index) => atomicUpdateJson(
      path,
      `writer-${index}`,
      isCounterState,
      () => ({ version: 1, count: 0 }),
      (state) => ({ ...state, count: state.count + 1 })
    )));
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { version: 1, count: 20 });
    assert.equal((await readdir(directory)).some((name) => name.endsWith(".tmp")), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("malformed persisted JSON is backed up and never replaced with defaults", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-malformed-state-"));
  const path = join(directory, "state.json");
  try {
    await writeFile(path, "{truncated", "utf8");
    await assert.rejects(() => readJsonStrict(path, isCounterState), /original preserved and backed up/);
    assert.equal(await readFile(path, "utf8"), "{truncated");
    assert.equal((await readdir(directory)).some((name) => name.includes(".corrupt-") && name.endsWith(".bak")), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
