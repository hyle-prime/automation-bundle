import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../extensions/chatgpt-login-helper/trusted_input.js", import.meta.url), "utf8");
const workerSource = readFileSync(new URL("../extensions/chatgpt-login-helper/service_worker.js", import.meta.url), "utf8");
const sender = { id: "fixture", frameId: 0, url: "https://chatgpt.com/", tab: { id: 1, windowId: 10 } };
const payload = {
  nonce: "fixture-nonce", domain: "chatgpt.com", token: "00000000-0000-4000-8000-000000000001",
  action: "fill", mode: "keyboard", value: "Ab", delays: [0, 0]
};
type Result = Record<string, unknown>;
type Interaction = { acquire(): Promise<Result>; validate(): Promise<Result>; release(): Promise<void> };
type Inspector = (payload: unknown, sender: unknown, phase: string, expected: unknown, command: unknown) => Promise<Result>;
type Command = { tabId: number; method: string; params?: Record<string, unknown> };

function harness(options: {
  attachError?: boolean;
  detachError?: boolean;
  inspection?: Result;
  screenshotData?: string;
  command?: (entry: Command) => Promise<void> | void;
} = {}) {
  const calls: Command[] = [];
  let detachListener: (source: { tabId: number }) => void = () => {};
  const runtime: { lastError?: { message: string } } = {};
  const callback = (done: (value?: unknown) => void, value: unknown, error = false) => {
    if (error) runtime.lastError = { message: "private-error-detail" };
    try { done(value); } finally { delete runtime.lastError; }
  };
  const context = {
    setTimeout, clearTimeout, chrome: {
      runtime,
      debugger: {
        attach(target: { tabId: number }, _version: string, done: () => void) {
          calls.push({ ...target, method: "attach" });
          callback(done, undefined, options.attachError);
        },
        detach(target: { tabId: number }, done: () => void) {
          calls.push({ ...target, method: "detach" });
          callback(done, undefined, options.detachError);
        },
        sendCommand(target: { tabId: number }, method: string, params: Record<string, unknown>, done: (value?: unknown) => void) {
          const entry = { ...target, method, params };
          calls.push(entry);
          void Promise.resolve().then(() => options.command?.(entry)).then(
            () => callback(done, method === "Runtime.evaluate" ? { result: { value: options.inspection ?? { ok: true, key: "Enter" } } } : method === "Page.captureScreenshot" ? { data: options.screenshotData ?? "fixture-png" } : {}),
            () => callback(done, undefined, true)
          );
        },
        onDetach: { addListener(listener: typeof detachListener) { detachListener = listener; } }
      }
    },
    GlaTrustedInput: undefined as unknown as {
      build: string; capabilities: { click: boolean; capturePublicLoginShell: boolean; clickFocus: boolean; publicBootstrapFocus: boolean; bootstrapTabReady: boolean; sharedClickLease: boolean };
      dispatch(payload: unknown, sender: unknown, authorize: (payload: unknown, sender: unknown) => Promise<Result>, targetInspector?: Inspector, interaction?: Interaction): Promise<Result>;
    }
  };
  runInNewContext(source, context);
  return { calls, module: context.GlaTrustedInput, dispatch: context.GlaTrustedInput.dispatch, detach: () => detachListener({ tabId: 1 }) };
}
const allow = async () => ({ ok: true });

test('scoped incremental school input appends only the suffix and never clears the prefix',async()=>{
 const runtime=harness();const expected:unknown[]=[];
 const inspector:Inspector=async(_payload,_sender,phase,value)=>{expected.push([phase,value]);return {ok:true};};
 const result=await runtime.dispatch({...payload,value:'Ab C',startValue:'Ab',delays:[0,0,0,0]},sender,allow,inspector);
 assert.equal(result.ok,true);
 const keys=runtime.calls.filter(call=>call.method==='Input.dispatchKeyEvent'&&call.params?.type==='keyDown').map(call=>call.params?.key);
 assert.deepEqual(keys,[' ','C']);assert(!runtime.calls.some(call=>call.params?.key==='Backspace'));
 assert(expected.some((pair:any)=>pair[1]==='Ab'));assert.deepEqual(expected.at(-1),['check','Ab C']);
});
test('incremental fill requires a scoped inspector and a matching nonempty shorter prefix',async()=>{
 for(const startValue of ['', 'wrong','Ab']){
  const runtime=harness();const result=await runtime.dispatch({...payload,startValue},sender,allow,async()=>({ok:true}));assert.equal(result.ok,false);assert.equal(runtime.calls.length,0);
 }
 const runtime=harness();const result=await runtime.dispatch({...payload,value:'Ab C',startValue:'Ab',delays:[0,0,0,0]},sender,allow);assert.equal(result.ok,false);assert.equal(runtime.calls.length,0);
});
test('changed school prefix is rejected before dispatching any extra character',async()=>{
 const runtime=harness();const result=await runtime.dispatch({...payload,value:'Ab C',startValue:'Ab',delays:[0,0,0,0]},sender,allow,async(_p,_s,phase)=>phase==='prepare'?{ok:true}:{ok:false,reason:'student_input_value_changed'});
 assert.equal(result.ok,false);assert(!runtime.calls.some(call=>call.method==='Input.dispatchKeyEvent'));
});

test("click lease waits for preceding same-window fill to finish before acquisition", async () => {
  let releaseFill!: () => void;
  let fillEntered!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseFill = resolve; });
  const started = new Promise<void>((resolve) => { fillEntered = resolve; });
  let first = true;
  const runtime = harness({ inspection: { ok: true, key: "Enter", x: 30, y: 40 }, async command(entry) {
    if (first && entry.method === "Input.dispatchKeyEvent") { first = false; fillEntered(); await blocked; }
  } });
  let acquired = false;
  const lifecycle = { async acquire() { acquired = true; return { ok: true }; }, validate: allow, async release() {} };
  const fill = runtime.dispatch(payload, sender, allow);
  await started;
  const click = runtime.dispatch({ ...payload, action: "click" }, sender, allow, undefined, lifecycle);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(acquired, false);
  releaseFill();
  assert.equal((await fill).ok, true);
  assert.equal((await click).ok, true);
  assert.equal(acquired, true);
});

test("click lease loss before activation prevents all focus, target and mouse commands", async () => {
  const runtime = harness();
  let releases = 0;
  const result = await runtime.dispatch({ ...payload, action: "click", publicBootstrap: true }, sender, allow, undefined, {
    acquire: allow, async validate() { return { ok: false, reason: "login_input_lease_expired" }; }, async release() { releases++; }
  });
  assert.equal(result.reason, "login_input_lease_expired");
  assert.equal(result.inputDispatched, false);
  assert.equal(result.fallbackAllowed, false);
  assert.deepEqual(runtime.calls.map((entry) => entry.method), ["attach", "detach"]);
  assert.equal(releases, 1);
});

test("click lease expiry after fresh target inspection prevents mouse press", async () => {
  const runtime = harness({ inspection: { ok: true, x: 30, y: 40 } });
  let validations = 0;
  let releases = 0;
  const result = await runtime.dispatch({ ...payload, action: "click", publicBootstrap: true }, sender, allow, undefined, {
    acquire: allow, async validate() { return ++validations < 3 ? { ok: true } : { ok: false, reason: "login_input_lease_expired" }; }, async release() { releases++; }
  });
  assert.equal(result.reason, "login_input_lease_expired");
  assert.equal(result.inputDispatched, false);
  assert.equal(runtime.calls.filter((entry) => entry.method === "Runtime.evaluate").length, 2);
  assert.equal(runtime.calls.some((entry) => entry.method.startsWith("Input.")), false);
  assert.equal(runtime.calls.at(-1)?.method, "detach");
  assert.equal(releases, 1);
});

test("lease expiring during focus enable prevents subsequent public tab activation", async () => {
  const runtime = harness();
  let validations = 0;
  let releases = 0;
  const result = await runtime.dispatch({ ...payload, action: "click", publicBootstrap: true }, sender, allow, undefined, {
    acquire: allow, async validate() { return ++validations === 1 ? { ok: true } : { ok: false, reason: "login_input_lease_expired" }; }, async release() { releases++; }
  });
  assert.equal(result.reason, "login_input_lease_expired");
  assert.equal(result.inputDispatched, false);
  assert.deepEqual(runtime.calls.map((entry) => entry.method), ["attach", "Emulation.setFocusEmulationEnabled", "Emulation.setFocusEmulationEnabled", "detach"]);
  assert.equal(releases, 1);
});

test("cancelled click lease acquisition never attaches or releases another lease", async () => {
  const runtime = harness();
  let releases = 0;
  const result = await runtime.dispatch({ ...payload, action: "click" }, sender, allow, undefined, {
    async acquire() { return { ok: false, reason: "login_input_lease_cancelled" }; }, validate: allow, async release() { releases++; }
  });
  assert.equal(result.reason, "login_input_lease_cancelled");
  assert.equal(result.inputDispatched, false);
  assert.equal(runtime.calls.length, 0);
  assert.equal(releases, 0);
});

test("ownership lost while awaiting shared lease releases it without attaching", async () => {
  const runtime = harness();
  let checks = 0;
  let releases = 0;
  const result = await runtime.dispatch({ ...payload, action: "click" }, sender, async () => ({ ok: ++checks === 1, reason: "tab_not_owner" }), undefined, {
    acquire: allow, validate: allow, async release() { releases++; }
  });
  assert.equal(result.reason, "tab_not_owner");
  assert.equal(result.inputDispatched, false);
  assert.equal(runtime.calls.length, 0);
  assert.equal(releases, 1);
});

test("shared lease releases only after mouse release attempt, focus cleanup and detach", async () => {
  for (const releaseFails of [false, true]) {
    const runtime = harness({ inspection: { ok: true, x: 30, y: 40 }, command(entry) {
      if (releaseFails && entry.params?.type === "mouseReleased") throw new Error("private uncertain mouse release");
    } });
    let releaseCalls = 0;
    const result = await runtime.dispatch({ ...payload, action: "click", publicBootstrap: true }, sender, allow, undefined, {
      acquire: allow, validate: allow, async release() {
        releaseCalls++;
        assert.equal(runtime.calls.at(-1)?.method, "detach");
        assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => entry.params?.type), ["mousePressed", "mouseReleased"]);
        assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Emulation.setFocusEmulationEnabled").map((entry) => entry.params?.enabled), [true, false]);
      }
    });
    assert.equal(result.inputDispatched, true);
    assert.equal(result.fallbackAllowed, false);
    assert.equal(result.ok, !releaseFails);
    assert.equal(releaseCalls, 1);
  }
});

test("non-click operations ignore optional interaction lifecycle", async () => {
  for (const action of ["fill", "activate", "enter", "capture"]) {
    const runtime = harness();
    const unexpected = async (): Promise<never> => { assert.fail("non-click operation requested shared click lease"); };
    assert.equal((await runtime.dispatch({ ...payload, action }, sender, allow, undefined, {
      acquire: unexpected, validate: unexpected, release: unexpected
    })).ok, true);
  }
});

test("trusted transport rejects malformed requests and non-owners before attaching", async () => {
  const runtime = harness();
  for (const invalid of [
    { ...payload, token: "arbitrary-selector" }, { ...payload, value: "a\nb" },
    { ...payload, value: "x".repeat(513) }, { ...payload, delays: [0] },
    { ...payload, delays: [0, 2001] }, { ...payload, action: "click-at-coordinates" }
  ]) {
    const result = await runtime.dispatch(invalid, sender, allow);
    assert.ok(["invalid_token", "invalid_fill", "unsupported_action"].includes(String(result.reason)));
    assert.equal(result.fallbackAllowed, false);
  }
  const rejected = await runtime.dispatch(payload, sender, async () => ({ ok: false, reason: "tab_not_owner" }));
  assert.equal(rejected.inputDispatched, false);
  assert.equal(rejected.fallbackAllowed, false);
  assert.equal(runtime.calls.length, 0);
});

test("attach denial permits compatibility fallback without detaching another debugger", async () => {
  const runtime = harness({ attachError: true });
  const result = await runtime.dispatch(payload, sender, allow);
  assert.equal(result.reason, "debugger_attach_failed");
  assert.equal(result.fallbackAllowed, true);
  assert.equal(result.inputDispatched, false);
  assert.deepEqual(runtime.calls.map((entry) => entry.method), ["attach"]);
  assert.equal(JSON.stringify(result).includes("private-error-detail"), false);
});

test("unsupported native input is rejected before mutation and owned debugger is released", async () => {
  const runtime = harness({ inspection: { ok: false, reason: "unsupported_input_type", fallbackAllowed: true } });
  const result = await runtime.dispatch(payload, sender, allow);
  assert.equal(result.fallbackAllowed, true);
  assert.equal(result.inputDispatched, false);
  assert.deepEqual(runtime.calls.map((entry) => entry.method), ["attach", "Emulation.setFocusEmulationEnabled", "Runtime.evaluate", "Emulation.setFocusEmulationEnabled", "detach"]);
});

test("an uncertain keyDown only sends keyUp, never replays input or permits DOM fallback", async () => {
  const runtime = harness({ command(entry) {
    if (entry.method === "Input.dispatchKeyEvent" && entry.params?.type === "keyDown") throw new Error("connection lost");
  } });
  const result = await runtime.dispatch({ ...payload, action: "activate" }, sender, allow);
  assert.equal(result.ok, false);
  assert.equal(result.inputDispatched, true);
  assert.equal(result.released, true);
  assert.equal(result.fallbackAllowed, false);
  assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Input.dispatchKeyEvent").map((entry) => entry.params?.type), ["keyDown", "keyUp"]);
  assert.equal(runtime.calls.at(-1)?.method, "detach");
});

test("detach during activation stops immediately without another keyDown or another detach", async () => {
  const runtime = harness({ command(entry) {
    if (entry.method === "Input.dispatchKeyEvent" && entry.params?.type === "keyDown") runtime.detach();
  } });
  const result = await runtime.dispatch({ ...payload, action: "activate" }, sender, allow);
  assert.equal(result.reason, "debugger_detached");
  assert.equal(result.inputDispatched, true);
  assert.equal(result.released, false);
  assert.equal(result.fallbackAllowed, false);
  assert.equal(runtime.calls.filter((entry) => entry.method === "Input.dispatchKeyEvent").length, 1);
  assert.equal(runtime.calls.some((entry) => entry.method === "detach"), false);
});

test("detach failure after input cannot trigger a second fill", async () => {
  const runtime = harness({ detachError: true });
  const result = await runtime.dispatch(payload, sender, allow);
  assert.equal(result.reason, "debugger_detach_failed");
  assert.equal(result.fallbackAllowed, false);
  assert.equal(result.inputDispatched, true);
  assert.equal(runtime.calls.filter((entry) => entry.method === "attach").length, 1);
});

test("same-window requests serialize and reauthorize while independent windows proceed", async () => {
  let release!: () => void;
  let entered!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const firstAttached = new Promise<void>((resolve) => { entered = resolve; });
  let first = true;
  const runtime = harness({ async command(entry) {
    if (entry.tabId === 1 && first) { first = false; entered(); await blocked; }
  } });
  const publicClick = { ...payload, action: "click", publicBootstrap: true };
  const active = runtime.dispatch(publicClick, sender, allow);
  await firstAttached;
  let authorizeSecond = false;
  const queued = runtime.dispatch(publicClick, { ...sender, tab: { id: 2, windowId: 10 } }, async () => {
    authorizeSecond = true;
    return { ok: false, reason: "tab_not_owner" };
  });
  const parallel = await runtime.dispatch(publicClick, { ...sender, tab: { id: 3, windowId: 11 } }, allow);
  assert.equal(parallel.ok, true);
  assert.equal(authorizeSecond, false);
  assert.equal(runtime.calls.some((entry) => entry.tabId === 2), false);
  release();
  assert.equal((await active).ok, true);
  assert.equal((await queued).reason, "tab_not_owner");
  assert.equal(authorizeSecond, true);
  assert.equal(runtime.calls.some((entry) => entry.tabId === 2), false);
});

test("service-worker authorization requires the owner, nonce, allowed HTTPS origin and top frame", async () => {
  const context = {
    URL, chrome: { runtime: { id: "fixture" }, tabs: { get: async () => ({ url: sender.url }) } }, storageGet: async () => "fixture-nonce",
    authorizeTrustedInput: undefined as unknown as (payload: unknown, sender: unknown) => Promise<Result>
  };
  const start = workerSource.indexOf("const GLA_SOURCE");
  const end = workerSource.search(/\r?\ntry \{\r?\n  chrome\.storage/);
  assert.ok(start >= 0 && end > start);
  runInNewContext(workerSource.slice(start, end), context);
  const authorize = context.authorizeTrustedInput;
  for (const invalidSender of [
    { ...sender, id: "other-extension" }, { ...sender, frameId: 1 },
    { ...sender, url: "http://chatgpt.com/" }, { ...sender, url: "https://other.test/" },
    { ...sender, url: "https://auth.openai.com/" }
  ]) assert.equal((await authorize(payload, invalidSender)).reason, "trusted_sender_rejected");
  assert.equal((await authorize({ ...payload, nonce: "expired" }, sender)).reason, "trusted_nonce_rejected");
  assert.equal((await authorize(payload, sender)).ok, true);
  assert.equal((await authorize(payload, { ...sender, tab: { id: 2, windowId: 11 } })).reason, "tab_not_owner");
});

test("uncertain pointer press attempts exactly one press and release without fallback", async () => {
  const runtime = harness({ inspection: { ok: true, x: 100, y: 80 }, command(entry) {
    if (entry.method === "Input.dispatchMouseEvent" && entry.params?.type === "mousePressed") throw new Error("lost response");
  } });
  const result = await runtime.dispatch({ ...payload, action: "click" }, sender, allow);
  assert.equal(result.inputDispatched, true);
  assert.equal(result.released, true);
  assert.equal(result.fallbackAllowed, false);
  assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => entry.params?.type), ["mousePressed", "mouseReleased"]);
});
test("occluded pointer target refuses all mouse input", async () => {
  const runtime = harness({ inspection: { ok: false, reason: "target_occluded" } });
  const result = await runtime.dispatch({ ...payload, action: "click" }, sender, allow);
  assert.equal(result.reason, "target_occluded");
  assert.equal(result.inputDispatched, false);
  assert.equal(result.fallbackAllowed, false);
  assert.equal(runtime.calls.some((entry) => entry.method === "Input.dispatchMouseEvent"), false);
});
test("pointer reinspection fails closed when target changed before press", async () => {
  let inspections = 0;
  const runtime = harness({ inspection: { ok: true, x: 100, y: 80 }, command(entry) {
    if (entry.method === "Runtime.evaluate" && ++inspections === 2) throw new Error("target replaced");
  } });
  const result = await runtime.dispatch({ ...payload, action: "click" }, sender, allow);
  assert.equal(result.inputDispatched, false);
  assert.equal(result.fallbackAllowed, false);
  assert.equal(runtime.calls.some((entry) => entry.method === "Input.dispatchMouseEvent"), false);
});

test("public capture uses the window queue and rechecks authorization before and after capture", async () => {
  const runtime = harness({ inspection: { ok: true }, screenshotData: "fixture-png" });
  let checks = 0;
  const result = await runtime.dispatch({ ...payload, action: "capture" }, sender, async () => { checks++; return { ok: true }; });
  assert.equal(result.ok, true);
  assert.equal(checks, 3);
  assert.equal(result.screenshotBase64, "fixture-png");
  assert.equal(result.inputDispatched, false);
  assert.equal(result.fallbackAllowed, false);
  assert.equal(runtime.calls.some((entry) => entry.method.startsWith("Input.")), false);
  assert.equal(runtime.calls.filter((entry) => entry.method === "Runtime.evaluate").length, 2);
});
test("public capture discards screenshot if ownership changes after capture", async () => {
  const runtime = harness({ inspection: { ok: true } });
  let checks = 0;
  const result = await runtime.dispatch({ ...payload, action: "capture" }, sender, async () => ({ ok: ++checks < 3 }));
  assert.equal(result.ok, false);
  assert.equal(result.screenshotBase64, undefined);
  assert.equal(result.fallbackAllowed, false);
});
test("public capture refuses unverified private shell before screenshot", async () => {
  const runtime = harness({ inspection: { ok: false, reason: "public_shell_private_state" } });
  const result = await runtime.dispatch({ ...payload, action: "capture" }, sender, allow);
  assert.equal(result.ok, false);
  assert.equal(runtime.calls.some((entry) => entry.method === "Page.captureScreenshot"), false);
});

test("trusted module exposes build and pointer/capture capabilities with safe validation categories", async () => {
  const runtime = harness();
  assert.equal(runtime.module.build, "20261117-signup-reliability");
  assert.equal(runtime.module.capabilities.click, true);
  assert.equal(runtime.module.capabilities.capturePublicLoginShell, true);
  assert.equal(runtime.module.capabilities.clickFocus, true);
  assert.equal(runtime.module.capabilities.publicBootstrapFocus, true);
  assert.equal(runtime.module.capabilities.bootstrapTabReady, true);
  assert.equal(runtime.module.capabilities.sharedClickLease, true);
  const cases = [
    [{ ...payload, action: "unknown-secret-action" }, sender, "unsupported_action"],
    [payload, { tab: { id: "secret-tab", windowId: 10 } }, "invalid_sender"],
    [{ ...payload, token: "secret-invalid-token" }, sender, "invalid_token"],
    [{ ...payload, holdMs: 76 }, sender, "invalid_hold"],
    [{ ...payload, delays: [] }, sender, "invalid_fill"]
  ] as const;
  for (const [request, origin, reason] of cases) {
    const result = await runtime.dispatch(request, origin, allow);
    assert.equal(result.reason, reason);
    assert.equal(result.build, runtime.module.build);
    assert.equal(result.fallbackAllowed, false);
    assert.equal(JSON.stringify(result).includes("secret"), false);
  }
  assert.equal(runtime.calls.length, 0);
});

test("public bootstrap accepts only a boolean flag and explicit click action", async () => {
  const runtime = harness();
  for (const flag of [null, 1, "true", {}]) {
    const result = await runtime.dispatch({ ...payload, action: "click", publicBootstrap: flag }, sender, allow);
    assert.equal(result.reason, "invalid_public_bootstrap");
    assert.equal(result.inputDispatched, false);
    assert.equal(result.fallbackAllowed, false);
  }
  for (const action of ["fill", "activate", "enter", "capture"]) {
    assert.equal((await runtime.dispatch({ ...payload, action, publicBootstrap: true }, sender, allow)).reason, "invalid_public_bootstrap");
  }
  assert.equal(runtime.calls.length, 0);
});

test("public pointer focus brackets revalidation and one mouse pair before detach", async () => {
  const runtime = harness({ inspection: { ok: true, x: 100, y: 80 } });
  let checks = 0;
  const result = await runtime.dispatch({ ...payload, action: "click", publicBootstrap: true }, sender, async () => {
    checks++;
    return { ok: true };
  });
  assert.equal(result.ok, true);
  assert.equal(checks, 3);
  assert.deepEqual(runtime.calls.map((entry) => entry.method), ["attach", "Emulation.setFocusEmulationEnabled",
    "Page.bringToFront", "Runtime.evaluate", "Runtime.evaluate", "Input.dispatchMouseEvent", "Input.dispatchMouseEvent",
    "Emulation.setFocusEmulationEnabled", "detach"]);
  assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Emulation.setFocusEmulationEnabled").map((entry) => entry.params?.enabled), [true, false]);
  assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => entry.params?.type), ["mousePressed", "mouseReleased"]);
});

test("public bootstrap reauthorizes after tab readiness before target preparation", async () => {
  const runtime = harness({ inspection: { ok: true, x: 100, y: 80 } });
  let checks = 0;
  const result = await runtime.dispatch({ ...payload, action: "click", publicBootstrap: true }, sender, async () => {
    checks++;
    if (checks === 2) {
      assert.equal(runtime.calls.at(-1)?.method, "Page.bringToFront");
      return { ok: false, reason: "tab_not_owner" };
    }
    return { ok: true };
  });
  assert.equal(result.reason, "tab_not_owner");
  assert.equal(result.inputDispatched, false);
  assert.equal(result.fallbackAllowed, false);
  assert.deepEqual(runtime.calls.map((entry) => entry.method), ["attach", "Emulation.setFocusEmulationEnabled",
    "Page.bringToFront", "Emulation.setFocusEmulationEnabled", "detach"]);
});

test("uncertain public tab activation fails before target preparation or input", async () => {
  const runtime = harness({ command(entry) {
    if (entry.method === "Page.bringToFront") throw new Error("private activation acknowledgement lost");
  } });
  const result = await runtime.dispatch({ ...payload, action: "click", publicBootstrap: true }, sender, allow);
  assert.equal(result.ok, false);
  assert.equal(result.inputDispatched, false);
  assert.equal(result.fallbackAllowed, false);
  assert.deepEqual(runtime.calls.map((entry) => entry.method), ["attach", "Emulation.setFocusEmulationEnabled",
    "Page.bringToFront", "Emulation.setFocusEmulationEnabled", "detach"]);
  assert.equal(JSON.stringify(result).includes("private"), false);
});

test("default auth clicks use focus emulation regardless of public bootstrap flag", async () => {
  for (const publicBootstrap of [undefined, false]) {
    const runtime = harness({ inspection: { ok: true, x: 100, y: 80 } });
    assert.equal((await runtime.dispatch({ ...payload, action: "click", publicBootstrap }, sender, allow)).ok, true);
    assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Emulation.setFocusEmulationEnabled").map((entry) => entry.params?.enabled), [true, false]);
    assert.equal(runtime.calls.some((entry) => entry.method === "Page.bringToFront"), false);
  }
});

test("background fills bracket typing with focus emulation without activating the tab", async () => {
  const runtime = harness();
  const result = await runtime.dispatch(payload, sender, allow);
  assert.equal(result.ok, true);
  assert.deepEqual(runtime.calls.filter(entry => entry.method === "Emulation.setFocusEmulationEnabled").map(entry => entry.params?.enabled), [true, false]);
  assert.equal(runtime.calls.some(entry => entry.method === "Page.bringToFront"), false);
  assert.ok(runtime.calls.findIndex(entry => entry.method === "Emulation.setFocusEmulationEnabled") < runtime.calls.findIndex(entry => entry.method === "Runtime.evaluate"));
});

test("keyboard activation enter and capture do not emulate focus", async () => {
  for (const action of ["activate", "enter", "capture"]) {
    const runtime = harness();
    assert.equal((await runtime.dispatch({ ...payload, action }, sender, allow)).ok, true);
    assert.equal(runtime.calls.some((entry) => entry.method.startsWith("Emulation.")), false);
    assert.equal(runtime.calls.some((entry) => entry.method === "Page.bringToFront"), false);
  }
});

test("unsupported or uncertain focus enable cleans up and detaches before any input", async () => {
  const runtime = harness({ command(entry) {
    if (entry.method === "Emulation.setFocusEmulationEnabled" && entry.params?.enabled === true) throw new Error("lost acknowledgement or unsupported command");
  } });
  const result = await runtime.dispatch({ ...payload, action: "click" }, sender, allow);
  assert.equal(result.ok, false);
  assert.equal(result.inputDispatched, false);
  assert.equal(result.fallbackAllowed, false);
  assert.deepEqual(runtime.calls.map((entry) => entry.method), ["attach", "Emulation.setFocusEmulationEnabled", "Emulation.setFocusEmulationEnabled", "detach"]);
  assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Emulation.setFocusEmulationEnabled").map((entry) => entry.params?.enabled), [true, false]);
});

test("focus cleanup failure preserves dispatched input and still attempts detach without replay", async () => {
  for (const detachError of [false, true]) {
    const runtime = harness({ detachError, inspection: { ok: true, x: 100, y: 80 }, command(entry) {
      if (entry.method === "Emulation.setFocusEmulationEnabled" && entry.params?.enabled === false) throw new Error("private cleanup failure");
    } });
    const result = await runtime.dispatch({ ...payload, action: "click" }, sender, allow);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "focus_cleanup_failed");
    assert.equal(result.inputDispatched, true);
    assert.equal(result.released, true);
    assert.equal(result.fallbackAllowed, false);
    assert.equal(runtime.calls.at(-1)?.method, "detach");
    assert.deepEqual(runtime.calls.filter((entry) => entry.method === "Input.dispatchMouseEvent").map((entry) => entry.params?.type), ["mousePressed", "mouseReleased"]);
    assert.equal(JSON.stringify(result).includes("private"), false);
  }
});

test("navigation after a pointer press never reinspects or replays the submitted target", async () => {
  let navigated = false;
  const runtime = harness({ inspection: { ok: true, x: 100, y: 80 }, command(entry) {
    if (entry.method === "Runtime.evaluate" && navigated) throw new Error("old document replaced");
    if (entry.method === "Input.dispatchMouseEvent" && entry.params?.type === "mousePressed") navigated = true;
  } });
  const result = await runtime.dispatch({ ...payload, action: "click" }, sender, allow);
  assert.equal(result.ok, true);
  assert.equal(result.inputDispatched, true);
  assert.equal(result.fallbackAllowed, false);
  const pressIndex = runtime.calls.findIndex((entry) => entry.params?.type === "mousePressed");
  assert.deepEqual(runtime.calls.slice(pressIndex).map((entry) => entry.method), ["Input.dispatchMouseEvent", "Input.dispatchMouseEvent", "Emulation.setFocusEmulationEnabled", "detach"]);
});
