import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_RUNTIME_SETTINGS as defaults } from "../../../core/types.js";
import { editKey, editSection, editSetting, finishSave, readDraft } from "./settingsDraft.js";

test("refresh updates clean siblings and preserves edited fields and explicit clears", () => {
  const draft = editSection(editSetting(new Map(), "appPath", undefined), "novProxy", { state: "draft" });
  const stored = { ...defaults, appPath: "external", novProxy: { ...defaults.novProxy, city: "updated" } };
  const { settings } = readDraft(stored, draft);
  assert.equal(settings.appPath, undefined);
  assert.equal(settings.novProxy.city, "updated");
  assert.equal(settings.novProxy.state, "draft");
  assert.equal(stored.appPath, "external");
});

test("successful save releases only submitted revisions and uses normalized response", () => {
  const sent = editSection(new Map(), "gpm", { port: 1234, groupId: "all" });
  const edited = editSection(sent, "gpm", { port: 9876 });
  const next = finishSave(edited, sent, true);
  const stored = { ...defaults, gpm: { ...defaults.gpm, port: 1234, groupId: "all" } };
  assert.equal(readDraft(stored, next).settings.gpm.port, 9876);
  assert.equal(readDraft(stored, next).settings.gpm.groupId, "");
  assert.equal(finishSave(sent, sent, true).size, 0);
});

test("late success cannot clear newly typed key even if retyped identically", () => {
  const sent = editKey(editKey(new Map(), "novKey", "sample"), "cliKey", "example");
  for (const input of ["sample", "changed", ""]) {
    const edited = editKey(sent, "novKey", input);
    const next = finishSave(edited, sent, true);
    assert.equal(next.size, 1);
    assert.equal(readDraft(defaults, next).novProxyApiKeyInput, input);
    assert.equal(readDraft(defaults, next).cliproxyApiKeyInput, "");
  }
});

test("failure retains submitted and later edits", () => {
  const sent = editSetting(new Map(), "debugPort", 3456);
  const current = editKey(sent, "cliKey", "synthetic");
  assert.equal(finishSave(current, sent, false), current);
});

test("a clean draft does not create a second provider or a proxy password field", () => {
  const draft = readDraft(defaults, new Map());
  assert.equal(Object.hasOwn(draft.settings, "noiProxy"), false);
  assert.equal(Object.hasOwn(draft, "noiProxyPasswordInput"), false);
});

test("stored gateway credentials cannot reappear when saving Cliproxy edits", () => {
  const stale = { ...defaults, noiProxy: { provider: "711proxy", password: "stale-secret", port: -1 } };
  const edit = editSection(new Map(), "cliproxy", { startingPort: 1200 });
  const next = readDraft(stale, editKey(edit, "cliKey", "replacement"));
  assert.equal(next.settings.cliproxy.startingPort, 1200);
  assert.equal(next.cliproxyApiKeyInput, "replacement");
  assert.equal(Object.hasOwn(next.settings, "noiProxy"), false);
  assert.equal(JSON.stringify(next).includes("stale-secret"), false);
  assert.equal(stale.noiProxy.password, "stale-secret");
});
