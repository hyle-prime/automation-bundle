import assert from "node:assert/strict";
import test from "node:test";
import { ensureWindowsAppData } from "./windowsAppData.js";

for (const initial of [undefined, "", "  "]) {
  test("restores missing Windows APPDATA " + JSON.stringify(initial), () => {
    const env: NodeJS.ProcessEnv = { APPDATA: initial, LOCALAPPDATA: "C:/Users/Tester/AppData/Local" };
    ensureWindowsAppData(env, "win32", () => "D:/Redirected/Roaming");
    assert.equal(env.APPDATA, "D:/Redirected/Roaming");
    assert.equal(env.LOCALAPPDATA, "C:/Users/Tester/AppData/Local");
  });
}
test("preserves an explicitly configured roaming folder", () => {
  const env = { APPDATA: "D:/Existing/Roaming" };
  ensureWindowsAppData(env, "win32", () => assert.fail("must not resolve again"));
  assert.equal(env.APPDATA, "D:/Existing/Roaming");
});
test("does not synthesize Windows paths on other platforms", () => {
  const env: NodeJS.ProcessEnv = {};
  ensureWindowsAppData(env, "linux", () => assert.fail("Windows only"));
  assert.equal(env.APPDATA, undefined);
});
test("rejects an unresolved folder without changing the environment", () => {
  const env: NodeJS.ProcessEnv = {};
  assert.throws(() => ensureWindowsAppData(env, "win32", () => "relative/path"), /WINDOWS_APPDATA_UNAVAILABLE/);
  assert.equal(env.APPDATA, undefined);
});
