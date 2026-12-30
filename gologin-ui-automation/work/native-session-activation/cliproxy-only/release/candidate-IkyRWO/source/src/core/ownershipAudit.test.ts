import test from "node:test";
import assert from "node:assert/strict";
import { confirmDetachedPidReuse, inspectProfileEvidence, inspectProfilesEvidence, inspectStartupProfile } from "./autoCreateProcessOwnership.js";

const root = "C:\\profiles";
const id = "a".repeat(24);
const dir = root + "\\" + id;
const other = root + "\\" + "b".repeat(24);
const signal = new AbortController().signal;
const owner = { operationId: "A", profileId: id, localProfileDirectory: dir,
  networkMode: "noi", noiProcessIdentity: "100:638700000000000000" };

function inventory(command: string | null, pid = 101, name = "orbita.exe") {
  return async () => JSON.stringify({ complete: true, count: 1,
    rows: [{ pid, name, created: "638700000000000001", command }] });
}

for (const args of [
  '" --user-data-dir=' + dir + '"',
  '--user-data-dir=' + dir + ' --other " --user-data-dir=' + other + '"',
  '--user-data-dir=' + dir + ' --other "\t--type=renderer"',
  '" -- " --user-data-dir=' + dir,
  '"--user-data-dir =' + dir + '"'
]) {
  test("ambiguous ownership arguments fail closed " + args, async () => {
    const provider = inventory("orbita.exe " + args);
    const expected = { state: "unknown", reason: "INVALID_COMMAND" };
    for (const inspect of [inspectProfileEvidence, inspectStartupProfile]) {
      assert.deepEqual(await inspect(id, root, dir, signal, undefined, provider), expected);
    }
    const batch = await inspectProfilesEvidence([owner], root, signal, provider);
    assert.deepEqual(batch.get("A"), expected);
    assert.equal(await confirmDetachedPidReuse(owner, root, signal, inventory("orbita.exe " + args, 100)), false);
  });
}

test("a reused PID with unreadable crashpad command cannot confirm detachment", async () => {
  assert.equal(await confirmDetachedPidReuse(owner, root, signal,
    inventory(null, 100, "orbita_crashpad_handler.exe")), false);
});

test("quoted unrelated text and positional switches do not identify an owner", async () => {
  const provider = inventory('orbita.exe "--other= --user-data-dir=' + dir + '" -- " --user-data-dir=' + dir + '"');
  assert.deepEqual(await inspectProfileEvidence(id, root, dir, signal, undefined, provider), { state: "stopped" });
});
