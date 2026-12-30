import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearLegacyAutoCreateState } from "./autoCreateReset.js";

test("primary Operator clears legacy slots, control, locks and partial writes only", () => {
  const dir = mkdtempSync(join(tmpdir(), "operator-session-"));
  try {
    const keep = ["accounts.json", "auto-create-registry.json.bak", "settings.json"];
    for (const name of [...keep, "auto-create-registry.json", "auto-create-registry.json.lock",
      "auto-create-control-v2.json", "auto-create-control-v2.json.221.123456abcdef.tmp"]) {
      writeFileSync(join(dir, name), "corrupt");
    }
    clearLegacyAutoCreateState(dir);
    clearLegacyAutoCreateState(dir);
    assert.deepEqual(readdirSync(dir).sort(), keep);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
