import assert from "node:assert/strict";
import test from "node:test";
import { registrationLaunchArgs } from "./core/profileDebugSession.js";

test("registration launch args preserve unrelated values and replace stale debug bindings", () => {
  const result = registrationLaunchArgs([
    "--disable-notifications",
    "--remote-debugging-address=0.0.0.0",
    "--remote-debugging-port=9222",
    "--lang=en-US"
  ].join("\n"), 45123);
  assert.deepEqual(result.split("\n"), [
    "--disable-notifications",
    "--lang=en-US",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=45123"
  ]);
  assert.equal(result.includes("0.0.0.0"), false);
  assert.equal(result.includes("9222"), false);
});
