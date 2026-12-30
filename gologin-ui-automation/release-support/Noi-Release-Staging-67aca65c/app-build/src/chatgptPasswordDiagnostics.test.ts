import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const section = source.slice(source.indexOf("  function passwordSubmitSnapshot"), source.indexOf("  async function fillPasswordStep"));
test("password diagnostics describe submitted controls without reading credential values", () => {
  const button = { value: "password", disabled: false, getAttribute: () => null, closest: () => null };
  const unknown = { ...button, value: "private-credential-must-not-be-output" };
  const input = { closest: () => ({ querySelectorAll: () => [button, unknown] }), getAttribute: () => "true" };
  Object.defineProperty(input, "value", { get: () => { throw new Error("Credential value must not be read"); } });
  const api = runInNewContext(`${section}\n({ passwordSubmitSnapshot, compactPasswordSnapshot })`, {
    submitForInput: () => button, rendered: () => true, document: { querySelectorAll: () => [{}] }
  });
  const snapshot = JSON.parse(JSON.stringify(api.passwordSubmitSnapshot(input)));
  assert.equal(snapshot.passwordInvalid, true);
  assert.equal(snapshot.alertCount, 1);
  assert.equal(snapshot.buttons[0].chosen, true);
  assert.equal(snapshot.buttons[1].intent, "other");
  assert.ok(!JSON.stringify(snapshot).includes(unknown.value));
  const compact = api.compactPasswordSnapshot(input);
  assert.ok((`password_transition_pending:${compact}`).length <= 160);
  assert.match(compact, /intent=password;disabled=0;busy=0;inert=0/);
  assert.ok(!compact.includes(unknown.value));
});
