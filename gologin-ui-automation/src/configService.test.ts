import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { validateConfigFile } from "./core/configService.js";

test("config preview masks proxy passwords in rows and normalized output", async () => {
  const preview = await validateConfigFile(resolve("examples", "profiles.json"));
  assert.equal(preview.valid, true);
  assert.equal(preview.rows[0]?.data.proxy && (preview.rows[0].data.proxy as { password?: string }).password, "***");
  assert.equal(preview.normalized?.profiles[0]?.proxy?.password, "***");
});

test("config preview rejects malformed resolution, timezone and unsupported fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gologin-config-validation-"));
  const path = join(directory, "invalid.json");
  try {
    await writeFile(path, JSON.stringify({
      profiles: [{
        name: "invalid-profile",
        resolution: "wide",
        timezone: "Mars/Olympus",
        unsupportedThing: true
      }]
    }), "utf8");
    const preview = await validateConfigFile(path);
    assert.equal(preview.valid, false);
    assert.ok(preview.issues.some((issue) => issue.field?.includes("resolution")));
    assert.ok(preview.issues.some((issue) => issue.field?.includes("timezone")));
    assert.ok(preview.issues.some((issue) => issue.message.includes("Unrecognized key")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
