import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("Auto Create retry writes proxy and Start URL before one Save without readback", () => {
  const source = readFileSync("src/core/rotateProxyService.ts", "utf8");
  const start = source.indexOf("export async function replaceAutoCreateProfileProxy");
  const block = source.slice(start);
  const configure = block.indexOf("await configureProfileProxy");
  const startUrl = block.indexOf("await applyAdvancedFields");
  const save = block.indexOf("await saveExistingProfileSettings");
  const exactStop = block.indexOf("await stopOwnedVerifiedProfile");
  assert.ok(configure >= 0 && startUrl > configure && save > startUrl);
  assert.ok(exactStop >= 0 && exactStop < configure, "Auto Create must stop the exact profile ID before editing proxy settings");
  assert.equal(block.slice(0, save).includes("verifyProxyBeforeSave"), false);
});
