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


test("legacy draft gets 711 defaults and provider edits preserve refreshed siblings", () => {
  const legacy = { ...defaults, noiProxy: undefined };
  assert.equal(readDraft(legacy, new Map()).settings.noiProxy.provider, "711proxy");
  const draft = editSection(new Map(), "noiProxy", { provider: "cliproxy" });
  const refreshed = { ...defaults, noiProxy: { ...readDraft(legacy, new Map()).settings.noiProxy, username: "external" } };
  const settings = readDraft(refreshed, draft).settings;
  assert.equal(settings.noiProxy.provider, "cliproxy");
  assert.equal(settings.noiProxy.username, "external");
  assert.equal(refreshed.noiProxy.provider, "711proxy");
});

test("711 password draft is isolated from settings and late save preserves retyping", () => {
  const sent = editKey(new Map(), "noiPassword", "synthetic secret");
  const initial = readDraft(defaults, sent);
  assert.equal(initial.noiProxyPasswordInput, "synthetic secret");
  assert.equal(JSON.stringify(initial.settings).includes("synthetic secret"), false);
  const current = editKey(sent, "noiPassword", "synthetic secret");
  const afterSave = finishSave(current, sent, true);
  assert.equal(readDraft(defaults, afterSave).noiProxyPasswordInput, "synthetic secret");
  assert.equal(finishSave(current, sent, false), current);
  assert.equal(readDraft(defaults, finishSave(sent, sent, true)).noiProxyPasswordInput, "");
});
