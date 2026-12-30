import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

const content = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const diagnostic = content.slice(content.indexOf("  async function diagnoseLoginControlCandidates"), content.indexOf("  async function diagnoseLoginTopology"));

function control(attributes: Record<string, string> = {}, classes: string[] = [], isRendered = true) {
  return {
    isRendered,
    classList: classes,
    getAttribute: (name: string) => {
      assert.ok(["aria-label", "role", "aria-haspopup"].includes(name), `Unexpected attribute read: ${name}`);
      return attributes[name] ?? null;
    },
    get textContent(): never { throw new Error("DOM text must not be read"); },
    get id(): never { throw new Error("DOM IDs must not be read"); },
    get value(): never { throw new Error("Input values must not be read"); }
  };
}

function fixture(controls: ReturnType<typeof control>[], overrides: Record<string, unknown> = {}) {
  const notes: string[] = [];
  const api = runInNewContext(`${diagnostic}\n({ diagnoseLoginControlCandidates })`, {
    document: { querySelectorAll: (selector: string) => {
      assert.equal(selector, 'button,[role="button"]');
      return controls;
    } },
    rendered: (element: ReturnType<typeof control>) => element.isRendered,
    loginTopologyDiagnosticAllowed: () => true,
    sendState: async (_config: unknown, state: string, note: string) => {
      assert.equal(state, "unknown");
      notes.push(note);
    },
    ...overrides
  });
  return { api, notes };
}

test("candidate diagnostics group only fixed public metadata from the same control", async () => {
  const f = fixture([
    control({ "aria-label": "Open profile menu", role: "button", "aria-haspopup": "menu" }, ["wm-app-profileButton", "private@example.com", "wm-header-menu", "private-user"]),
    control({ "aria-label": "Your profile", role: "menuitem", "aria-haspopup": "dialog" }),
    control({ "aria-label": "private@example.com", role: "private-user", "aria-haspopup": "private@example.com" }, ["wm-sidebar-avatar"])
  ]);
  const recovery = {};
  await f.api.diagnoseLoginControlCandidates({ nonce: "secret-nonce" }, recovery, "unknown");
  await f.api.diagnoseLoginControlCandidates({ nonce: "secret-nonce" }, recovery, "unknown");
  assert.deepEqual(f.notes, [
    "login_control_candidates:i=1;l=1;r=button;p=menu;c=wm-app-profileButton,wm-header-menu;tr=0",
    "login_control_candidates:i=2;l=6;r=menuitem;p=dialog;c=none;tr=0",
    "login_control_candidates:i=3;l=0;r=none;p=none;c=wm-sidebar-avatar;tr=0"
  ]);
  assert.ok(!f.notes.join(" ").includes("private"));
  assert.ok(!f.notes.join(" ").includes("secret"));
});

test("unapproved labels, classes, digit and hex suffixes never become candidates", async () => {
  const f = fixture([
    control({ "aria-label": "Profile private@example.com" }, ["wm-app-profile-a1b2c3", "wm-app-profile-abcdef", "wm-sidebar-account012345", "wm-app-profile-ABCDEF", "account-menu-private@example.com"]),
    control({ "aria-label": "Open profile menu" }, ["wm-app-profileButton"], false)
  ]);
  await f.api.diagnoseLoginControlCandidates({ nonce: "fixture" }, {}, "unknown");
  assert.deepEqual(f.notes, ["login_control_candidates:count=0"]);
});

test("rendered candidates and class metadata are bounded with explicit truncation", async () => {
  const longToken = "wm-sidebar-profile" + "Z".repeat(32);
  const f = fixture([
    ...Array.from({ length: 12 }, () => control({ "aria-label": "Account" }, [longToken], false)),
    control({ "aria-label": "Settings", role: "button", "aria-haspopup": "false" }, [longToken, "wm-header-account" + "Y".repeat(32), "wm-app-menu"]),
    ...Array.from({ length: 9 }, () => control({ "aria-label": "Open menu", role: "button", "aria-haspopup": "true" }, ["wm-app-menu"]))
  ]);
  await f.api.diagnoseLoginControlCandidates({ nonce: "fixture" }, {}, "unknown");
  assert.equal(f.notes.length, 8);
  assert.ok(f.notes.every(note => note.length <= 160));
  assert.match(f.notes[0]!, /l=8;r=button;p=false;.*;tr=1$/);
  assert.match(f.notes[7]!, /i=8;l=9;r=button;p=true;.*;tr=1$/);
});

test("unknown state and topology ownership gate are required and rechecked between notes", async () => {
  const controls = [control({ "aria-label": "Account" }), control({ "aria-label": "Profile" })];
  const denied = fixture(controls, { loginTopologyDiagnosticAllowed: () => false });
  await denied.api.diagnoseLoginControlCandidates({ nonce: "fixture" }, {}, "unknown");
  assert.deepEqual(denied.notes, []);
  const state = fixture(controls);
  await state.api.diagnoseLoginControlCandidates({ nonce: "fixture" }, {}, "logged_in");
  assert.deepEqual(state.notes, []);
  let checks = 0;
  const lost = fixture(controls, { loginTopologyDiagnosticAllowed: () => ++checks < 3 });
  await lost.api.diagnoseLoginControlCandidates({ nonce: "fixture" }, {}, "unknown");
  assert.equal(lost.notes.length, 1);
});

test("topology invokes candidate diagnostics only after its existing authorization", () => {
  const topology = content.slice(content.indexOf("  async function diagnoseLoginTopology"), content.indexOf("  async function diagnoseLoginStall"));
  assert.ok(topology.indexOf("await authorizeUntilStoppedAction(config)") < topology.indexOf("await diagnoseLoginControlCandidates(config, recovery, state)"));
  assert.ok(!diagnostic.includes("authorizeUntilStoppedAction"));
});

test("responsive shell metadata redacts private labels and excludes text, values and URLs", async () => {
  const start = content.indexOf("  async function diagnoseResponsiveLoginControls");
  const end = content.indexOf("  async function diagnoseLoginTopology", start);
  const notes: string[] = [];
  const controls = [
    { tagName: "BUTTON", classList: [], attributes: { "aria-label": "Open navigation menu", title: "Profile", "aria-haspopup": "menu" } },
    { tagName: "DIV", classList: [], attributes: { "aria-label": "private@example.invalid", title: "private-account-name", role: "button" } }
  ].map(entry => ({ ...entry,
    getAttribute: (name: string) => entry.attributes[name as keyof typeof entry.attributes] ?? null,
    get textContent(): never { throw Error("No page text"); },
    get value(): never { throw Error("No input values"); }
  }));
  const api = runInNewContext(`${content.slice(start, end)};({ diagnoseResponsiveLoginControls })`, {
    document: { querySelectorAll: () => controls }, rendered: () => true,
    loginTopologyDiagnosticAllowed: () => true,
    sendState: async (_config: unknown, _state: unknown, note: string) => { notes.push(note); }
  });
  const recovery = {};
  await api.diagnoseResponsiveLoginControls({ nonce: "private-nonce" }, recovery, "unknown");
  await api.diagnoseResponsiveLoginControls({ nonce: "private-nonce" }, recovery, "unknown");
  assert.equal(notes.length, 2);
  assert.match(notes[0], /a=open_navigation_menu;t=profile;p=menu/);
  assert.match(notes[1], /a=redacted;t=redacted/);
  assert.ok(notes.every(note => note.length <= 160));
  assert.ok(!notes.join(" ").includes("private"));
});
