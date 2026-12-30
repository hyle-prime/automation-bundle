import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_RUNTIME_SETTINGS } from "../core/types.js";
import { createSettingsWriter } from "./settingsWriter.js";

function fixture() {
  let state = { ...DEFAULT_RUNTIME_SETTINGS, autoArrangeEnabled: true };
  const flags = { active: true, hold: false, failWrite: false, failPublish: false };
  const calls: boolean[] = [];
  const status = () => ({ enabled: flags.active, arranging: false, monitorActive: false, activeAutomaticArranges: 0 });
  const write = createSettingsWriter({
    async persist(input) {
      if (flags.failWrite) throw Error("write");
      state = typeof input === "boolean" ? { ...state, autoArrangeEnabled: input } : input;
      return state;
    },
    status,
    async apply(value) { calls.push(value); flags.active = value; return status(); },
    defer() { return flags.hold; },
    async publish(value) { if (flags.failPublish) throw Error("publish"); return value; }
  });
  return { flags, calls, write };
}

test("failed write leaves watcher unchanged and does not poison the next save", async () => {
  const { write, flags, calls } = fixture();
  flags.failWrite = true;
  await assert.rejects(write(false), /write/);
  assert.deepEqual(calls, []);
  flags.failWrite = false;
  assert.equal((await write(false)).status.enabled, false);
});
test("overlapping toggles commit in order and preserve the latest settings", async () => {
  const { write, calls } = fixture();
  const [, , last] = await Promise.all([write({ ...DEFAULT_RUNTIME_SETTINGS, logFolder: "fixture", autoArrangeEnabled: true }), write(false), write(true)]);
  assert.equal(last.settings.logFolder, "fixture");
  assert.deepEqual(calls, [true, false, true]);
});
test("publishing failure after commit keeps applied state, batch hold prevents reactivation", async () => {
  const { write, flags, calls } = fixture();
  flags.failPublish = true;
  await assert.rejects(write(false), /publish/);
  assert.equal(flags.active, false);
  flags.failPublish = false;
  flags.hold = true;
  const result = await write(true);
  assert.equal(result.settings.autoArrangeEnabled, true);
  assert.equal(result.status.enabled, false);
  assert.deepEqual(calls, [false]);
});
