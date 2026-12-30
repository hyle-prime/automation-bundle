import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
const content = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const diagnostic = content.slice(content.indexOf("  async function diagnoseLoginWorkerVersion"), content.indexOf("  function loginStateWaitOptions"));
function fixture(overrides: Record<string, unknown> = {}) {
  const notes: string[] = [], captures: string[] = [];
  const api = runInNewContext(`${diagnostic}\n({ diagnoseLoginStall, diagnoseLoginWorkerVersion })`, {
    Date: { now: () => 60000 },
    sendRuntime: async () => ({ ok: true, workerBuild: "20261008-login-pointer", trustedInputBuild: "20261117-signup-reliability", pointerSupported: true, publicBootstrapFocus: true, clickFocus: true }),
    loginEntryCandidates: () => [{ closest: () => true }], interactable: () => true, rendered: () => true,
    sessionGet: async () => "private-value-must-not-appear", SESSION_PHASE_KEY: "phase",
    hasRendered: () => false, hasLoginFormRendered: () => false,
    SELECTORS: { loggedInProfileControl: ["profile"], loggedInComposerControl: ["composer"] },
    document: { querySelector: () => null, querySelectorAll: () => [], visibilityState: "hidden" },
    location: { hostname: "chatgpt.com", pathname: "/" },
    loginCookieConsentDialogs: () => [], loginHasUnknownBlockingDialog: () => false,
    renderedMatches: () => [],
    sendState: async (_c: unknown, _s: unknown, n: string) => notes.push(n),
    captureClaimScreenshot: async (_c: unknown, _s: unknown, n: string) => { captures.push(n); return { ok: true }; },
    ...overrides
  });
  return { api, notes, captures };
}
test("stalled login emits bounded metadata once and never an arbitrary phase/value", async () => {
  const f = fixture(); const recovery = { observationStartedAt: 1 };
  await f.api.diagnoseLoginStall({ nonce: "fixture" }, recovery, "unknown");
  await f.api.diagnoseLoginStall({ nonce: "fixture" }, recovery, "unknown");
  assert.equal(f.notes.length, 3); assert.equal(f.captures.length, 1);
  assert.ok(f.notes[1]!.length <= 160);
  assert.match(f.notes[0]!, /input=current;pointer=1;focus=1$/);
  assert.match(f.notes[1]!, /vis=0;age=1;ph=none$/);
  assert.ok(!f.notes[1]!.includes("private-value"));
  assert.equal(f.notes[2], "login_controls:pt=0;st=0;sa=0;sar=0;ids=none");
});
test("no diagnostic action before delay or on a live auth transition", async () => {
  const f = fixture();
  await f.api.diagnoseLoginStall({ nonce: "fixture" }, { observationStartedAt: 40000 }, "unknown");
  await f.api.diagnoseLoginStall({ nonce: "fixture" }, { observationStartedAt: 1 }, "totp_step");
  assert.deepEqual(f.notes, []); assert.deepEqual(f.captures, []);
});
test("forms, account controls and private conversation routes suppress screenshots", async () => {
  for (const overrides of [{ hasLoginFormRendered: () => true }, { hasRendered: () => true }, { location: { hostname: "chatgpt.com", pathname: "/c/private" } }, { document: { querySelector: () => ({}), querySelectorAll: () => [], visibilityState: "visible" } }]) {
    const f = fixture(overrides);
    await f.api.diagnoseLoginStall({ nonce: "fixture" }, { observationStartedAt: 1 }, "unknown");
    assert.equal(f.notes.length, 3); assert.equal(f.captures.length, 0);
  }
});
const worker = readFileSync("extensions/chatgpt-login-helper/service_worker.js", "utf8");
const capture = worker.slice(worker.indexOf("function captureVisibleTabPng"), worker.indexOf("chrome.runtime.onMessage.addListener"));
test("visible-tab capture uses and rechecks the exact owner window/tab", async () => {
  const gets: number[] = [], windows: number[] = [];
  const api = runInNewContext(`${capture}\n({ captureVisibleTabPng })`, { chrome: { runtime: {}, tabs: {
    get: (id: number, callback: (tab: object) => void) => { gets.push(id); callback({ id, active: true, windowId: 7 }); },
    captureVisibleTab: (window: number, _options: object, callback: (data: string) => void) => { windows.push(window); callback("data:image/png;base64,fixture"); }
  } } });
  const result = await api.captureVisibleTabPng({ id: 3, windowId: 7 });
  assert.equal(result.ok, true); assert.deepEqual(gets, [3, 3]); assert.deepEqual(windows, [7]);
});
test("capture is discarded if owner tab becomes inactive; inactive initial tab is not captured", async () => {
  for (const initiallyActive of [true, false]) {
    let gets = 0, captures = 0;
    const api = runInNewContext(`${capture}\n({ captureVisibleTabPng })`, { chrome: { runtime: {}, tabs: {
      get: (_id: number, callback: (tab: object) => void) => callback({ active: initiallyActive && ++gets === 1, windowId: 7 }),
      captureVisibleTab: (_window: number, _options: object, callback: (data: string) => void) => { captures++; callback("private-image"); }
    } } });
    const result = await api.captureVisibleTabPng({ id: 3, windowId: 7 });
    assert.equal(result.ok, false); assert.equal(result.imageData, undefined);
    assert.equal(captures, initiallyActive ? 1 : 0);
  }
});

test("startup worker diagnostic reports current capabilities once and stall does not ping again", async () => {
  let pings = 0;
  const f = fixture({ sendRuntime: async () => {
    pings++;
    return { ok: true, workerBuild: "20261008-login-pointer", trustedInputBuild: "20261117-signup-reliability", pointerSupported: true, publicBootstrapFocus: true, clickFocus: true };
  } });
  const config = { nonce: "fixture" }, recovery = { observationStartedAt: 1 };
  await f.api.diagnoseLoginWorkerVersion(config, recovery, "unknown");
  await f.api.diagnoseLoginWorkerVersion(config, recovery, "email_step");
  await f.api.diagnoseLoginStall(config, recovery, "unknown");
  assert.equal(pings, 1);
  assert.equal(f.notes.filter(note => note.startsWith("login_worker:")).length, 1);
  assert.equal(f.notes[0], "login_worker:build=current;input=current;pointer=1;focus=1");
  assert.equal(f.notes.length, 3);
});

test("worker diagnostics distinguish failed pings, missing modules and legacy builds without echoing unknown strings", async () => {
  for (const [worker, expected] of [[{ ok: false }, "ping_failed"], [{ ok: true }, "missing"], [{ ok: true, trustedInputBuild: "private-untrusted-build" }, "legacy"]] as const) {
    const f = fixture({ sendRuntime: async () => worker });
    await f.api.diagnoseLoginWorkerVersion({ nonce: "fixture" }, {}, "unknown");
    assert.match(f.notes[0], new RegExp(`input=${expected};pointer=0;focus=0$`));
    assert.ok(!f.notes[0].includes("private-untrusted"));
  }
});
