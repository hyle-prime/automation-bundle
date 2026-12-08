import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const pointer = source.slice(source.indexOf("  async function activateLoginPointer"), source.indexOf("  function submitForInput"));
const submit = source.slice(source.indexOf("  async function submitCurrentStep"), source.indexOf("  function loginEntryCandidates"));
for (const outcome of [{ ok: true, inputDispatched: true }, { ok: false, inputDispatched: true }, { ok: false }]) {
  test(`login submit observes a pointer dispatch without a second form/key fallback (${JSON.stringify(outcome)})`, async () => {
    let presses = 0;
    const button = { isConnected: true, disabled: false, getAttribute: () => null, closest: () => null };
    const form = { contains: (candidate: unknown) => candidate === button, querySelectorAll: () => [button] };
    const api = runInNewContext(`${pointer}\n${submit}\n({submitCurrentStep})`, {
      automationOwnershipLost: false, interactable: () => true,
      sessionGet: async () => "browser", SESSION_TRANSPORT_KEY: "transport",
      performTrustedInput: async (_button: unknown, action: string) => { assert.equal(action, "click"); presses++; return outcome; },
      submitForInput: () => button,
      loginSubmitCandidates: () => [button],
      activateElement: () => { throw Error("Login must not enter legacy activation"); },
      requestSubmit: () => { throw Error("Uncertain pointer must not submit again"); },
      dispatchEnter: () => { throw Error("Uncertain pointer must not press Enter again"); }
    });
    assert.equal(await api.submitCurrentStep({ closest: () => form }, "password_step", true), true);
    assert.equal(presses, 1);
  });
}
test("ambiguous, disabled, covered or unrelated form controls refuse pointer submit", async () => {
  for (const kind of ["ambiguous", "disabled", "covered", "outside"]) {
    let presses = 0;
    const button = { isConnected: true, disabled: kind === "disabled", getAttribute: () => null, closest: () => null };
    const form = { contains: () => kind !== "outside", querySelectorAll: () => kind === "ambiguous" ? [button, button] : [button] };
    const api = runInNewContext(`${pointer}\n${submit}\n({submitCurrentStep})`, {
      automationOwnershipLost: false, interactable: () => kind !== "covered",
      sessionGet: async () => "browser", SESSION_TRANSPORT_KEY: "transport",
      performTrustedInput: async () => { presses++; return { ok: true }; }, submitForInput: () => button,
      loginSubmitCandidates: () => form.querySelectorAll().filter(item => !item.disabled)
    });
    assert.equal(await api.submitCurrentStep({ closest: () => form }, "totp_step", true), false);
    assert.equal(presses, 0);
  }
});
test("registration retains its existing default activation path", async () => {
  let legacy = 0;
  const api = runInNewContext(`${submit}\n({submitCurrentStep})`, {
    submitForInput: () => ({}), activateElement: async () => { legacy++; return true; }, updateMarker: () => {}
  });
  assert.equal(await api.submitCurrentStep({}, "password_step"), true); assert.equal(legacy, 1);
});
test("explicit DOM login transport activates a unique ready button without browser input", async () => {
  let legacy = 0;
  const button = { isConnected: true, getAttribute: () => null, closest: () => null };
  const api = runInNewContext(`${pointer}\n${submit}\n({submitCurrentStep,activateLoginPointer})`, {
    automationOwnershipLost: false, sessionGet: async () => "dom", SESSION_TRANSPORT_KEY: "transport",
    submitForInput: () => button, loginSubmitCandidates: () => [button], interactable: () => true,
    activateElement: async (_button: unknown, metadata: { immediate: boolean }) => { assert.equal(metadata.immediate, true); legacy++; return true; }, updateMarker: () => {},
    performTrustedInput: () => { throw Error("DOM transport must not dispatch pointer"); }
  });
  assert.equal(await api.submitCurrentStep({}, "password_step", true), true);
  assert.equal(await api.activateLoginPointer({ isConnected: true, getAttribute: () => null, closest: () => null }), true);
  assert.equal(legacy, 2);
});
