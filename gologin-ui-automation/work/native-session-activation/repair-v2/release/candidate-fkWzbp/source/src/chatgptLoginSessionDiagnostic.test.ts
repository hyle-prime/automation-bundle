import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const functions = source.slice(source.indexOf("  function loginDiagnosticStartupHashAllowed"), source.indexOf("  async function diagnoseLoginStall"));
function fixture(overrides: Record<string, unknown> = {}) {
  const notes: string[] = [];
  let networkCalls = 0;
  const context: Record<string, any> = {
    document: { readyState: "complete", querySelector: () => null, querySelectorAll: () => [] },
    location: { protocol: "https:", hostname: "chatgpt.com", pathname: "/", hash: "" },
    URLSearchParams, Set, renderedMatches: () => [],
    automationOwnershipLost: false, loginTransitionTimeout: () => 60000, detectState: () => "unknown",
    hasRendered: () => false, SELECTORS: { loggedInProfileControl: ["[data-testid=accounts-profile-button]"], emailInput: ["email"], passwordInput: ["password"], totpInput: ["totp"] }, hasLoginFormRendered: () => false,
    loginHasUnknownBlockingDialog: () => false, authorizeUntilStoppedAction: async () => true,
    rendered: (e: {visible?:boolean}) => e.visible !== false, elementText: (e: {text?:string}) => e.text || "", LOGIN_ENTRY_TEXT: /^(Log in|Login)$/i,
    sendState: async (_config: unknown, _state: unknown, note: string) => { notes.push(note); },
    fetch: () => { networkCalls++; throw new Error("forbidden_network"); }, ...overrides
  };
  const api = runInNewContext(`${functions}\n({diagnoseLoginTopology, diagnoseLoginDocument})`, context);
  return { api, context, notes, networkCalls: () => networkCalls };
}
const config = () => ({ nonce: "fixture", mode: "login", port: 8765, transport: "browser" });
test("guarded topology metadata runs once without any session network request", async () => {
  const f = fixture(), recovery = {};
  await f.api.diagnoseLoginTopology(config(), recovery, "unknown");
  await f.api.diagnoseLoginTopology(config(), recovery, "unknown");
  assert.equal(f.notes.length, 2); assert.equal(f.networkCalls(), 0);
  assert.equal(f.notes[0], "login_topology:ready=complete;buttons=0;headers=0;loginButtons=0;loginButtonsRendered=0;loginAnchors=0;loginAnchorsRendered=0;profiles=0;profilesRendered=0;sidebars=0;sidebarsRendered=0;ids=none");
  assert.equal(f.notes[1], "login_control_candidates:count=0");
  assert.ok(!functions.includes("/api/auth/session")); assert.ok(!functions.includes("fetch("));
  assert.equal(f.context.detectState(), "unknown");
});
test("private routes, auth forms, payment inputs, ownership and known state suppress topology", async () => {
  for (const overrides of [
    { location: { protocol: "https:", hostname: "chatgpt.com", pathname: "/c/private", hash: "" } },
    { location: { protocol: "https:", hostname: "chatgpt.com", pathname: "/", hash: "#settings" } },
    { hasLoginFormRendered: () => true }, { hasRendered: () => true }, { automationOwnershipLost: true },
    { document: { querySelector: () => ({}), querySelectorAll: () => [] } }, { detectState: () => "logged_in" }
  ]) {
    const f = fixture(overrides); await f.api.diagnoseLoginTopology(config(), {}, "unknown");
    assert.equal(f.networkCalls(), 0); assert.deepEqual(f.notes, []);
  }
});
test("ownership, nonce or form change during authorization discards topology", async () => {
  for (const change of ["ownership", "nonce", "form"] as const) {
    const cfg = config(); const f = fixture();
    f.context.authorizeUntilStoppedAction = async () => { if (change === "ownership") f.context.automationOwnershipLost = true; if (change === "nonce") cfg.nonce = "different"; if (change === "form") f.context.hasLoginFormRendered = () => true; return true; };
    await f.api.diagnoseLoginTopology(cfg, {}, "unknown");
    assert.equal(f.notes.length, 0); assert.equal(f.networkCalls(), 0);
  }
});
test("DOM values stay private while totals and rendered known controls differ", async () => {
  const buttons = [{text:"Log in", visible:false}, {text:"Login"}, {text:"secret@example.test secret-token"}];
  const f = fixture({ document: { readyState: "secret-ready", querySelector: () => null,
    querySelectorAll: (selector: string) => selector === "button" ? buttons : selector === "a" ? [{text:"Log in",visible:false}] : [] } });
  await f.api.diagnoseLoginTopology(config(), {}, "unknown");
  assert.match(f.notes[0]!, /ready=unknown;buttons=2;.*loginButtons=2;loginButtonsRendered=1;loginAnchors=1;loginAnchorsRendered=0/);
  assert.ok(!f.notes.join().includes("secret")); assert.equal(f.networkCalls(), 0);
});

test("production startup hash accepts only matching job port and supported transport", async () => {
  for (const [hash, allowed] of [
    ["#gla_job=fixture&gla_port=8765", true],
    ["#gla_job=fixture&gla_port=8765&gla_transport=browser", true],
    ["#gla_job=other&gla_port=8765", false], ["#gla_job=fixture&gla_port=8766", false],
    ["#gla_job=fixture&gla_port=8765&gla_job=fixture", false],
    ["#gla_job=fixture&gla_port=8765&gla_transport=dom", false],
    ["#gla_job=fixture&gla_port=8765&gla_transport=unknown", false],
    ["#settings", false], ["#pricing", false], ["#gla_job=fixture&gla_port=8765&unknown=secret", false]
  ] as const) {
    const f = fixture({location:{protocol:"https:",hostname:"chatgpt.com",pathname:"/",hash}});
    const recovery = {};
    await f.api.diagnoseLoginTopology(config(), recovery, "unknown");
    assert.equal(f.notes.length, allowed ? 2 : 0, hash); assert.equal(f.networkCalls(), 0);
    if (allowed) {
      assert.match(f.notes[0]!, /^login_topology:/);
      assert.equal(f.notes[1], "login_control_candidates:count=0");
    }
    await f.api.diagnoseLoginTopology(config(), recovery, "unknown");
    assert.equal(f.notes.length, allowed ? 2 : 0, hash);
  }
  const f = fixture({location:{protocol:"https:",hostname:"chatgpt.com",pathname:"/",hash:"#gla_job=fixture&gla_port=8765&gla_transport=dom"}});
  await f.api.diagnoseLoginTopology({...config(),transport:"dom"}, {}, "unknown");
  assert.equal(f.notes.length,2);
  assert.match(f.notes[0]!, /^login_topology:/);
  assert.equal(f.notes[1], "login_control_candidates:count=0");
});
test("document diagnostic counts auth page safely once with fixed origin enum", async () => {
  const f = fixture({location:{protocol:"https:",hostname:"auth.openai.com",pathname:"/secret",hash:""}, document:{readyState:"complete",body:{children:[{},{}]},querySelectorAll:()=>[{}]},renderedMatches:()=>[{},{}]});
  const recovery={};
  await f.api.diagnoseLoginDocument(config(),recovery,"password_step");
  await f.api.diagnoseLoginDocument(config(),recovery,"unknown");
  assert.deepEqual(f.notes,["login_document:origin=auth;ready=complete;bodyChildren=2;forms=1;authInputs=2;scripts=1;iframes=1;dialogs=1"]);
  assert.equal(f.networkCalls(),0); assert.ok(!f.notes.join().includes("secret"));
});
test("document diagnostic discards fresh ownership loss and never reads values", async () => {
  const f=fixture(); f.context.authorizeUntilStoppedAction=async()=>{f.context.automationOwnershipLost=true;return true;};
  await f.api.diagnoseLoginDocument(config(),{},"unknown"); assert.deepEqual(f.notes,[]);
});
