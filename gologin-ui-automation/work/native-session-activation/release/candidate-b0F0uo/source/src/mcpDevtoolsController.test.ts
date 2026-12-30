import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GpmMcpController, type Adapter, type DevtoolsAdapter } from "./mcp/controller.js";
import type { GpmApiClient } from "./gpm/apiClient.js";
import { BrowserActionError } from "./mcp/adapters/cdpAdapter.js";

class FixtureAdapter implements Adapter {
  disconnected = false;
  async connect() {}
  async tabs() { return [{ tabId: "fixture-tab", url: "https://fixture.example/", title: "Fixture", owned: false }]; }
  async createTab() { return { tabId: "fixture-tab" }; }
  async closeTab() {}
  async snapshot() { return { snapshotId: "snapshot", url: "https://fixture.example/", text: "Ready", elements: [] }; }
  async action() { return { verified: true }; }
  async disconnect() { this.disconnected = true; }
  async diagnosticsTarget(tabId: string) {
    if (tabId !== "fixture-tab") throw new Error("unknown tab");
    return { targetId: "cdp-page-one", url: "https://fixture.example/" };
  }
}

class FixtureDevtools implements DevtoolsAdapter {
  alive = true;
  closes = 0;
  calls = 0;
  lastConnection?: { endpoint: string; target: { targetId: string; url: string }; identity?: string };
  lastEvaluate?: { expression: string; options?: Record<string, unknown> };
  failEvaluation = false;
  private onClose: () => void;
  constructor(onClose: () => void) { this.onClose = onClose; }
  async connect(endpoint: string, target: { targetId: string; url: string }, identity?: string) {
    this.lastConnection = { endpoint, target, identity };
  }
  async command(method: string, params: Record<string, unknown> = {}) { this.calls++; return { method, params, marker: "PRIVATE_PROTOCOL_RESULT" }; }
  events() { return { events: [] }; }
  async evaluate(expression: string, options?: { allowSideEffects?: boolean; awaitPromise?: boolean; timeoutMs?: number }) {
    this.calls++;
    this.lastEvaluate = { expression, options: options as Record<string, unknown> };
    if (this.failEvaluation) throw new BrowserActionError("dispatched evaluation timed out", true);
    return { value: "PRIVATE_EVALUATION_RESULT" };
  }
  async close() { if (!this.alive) return; this.closes++; this.alive = false; this.onClose(); }
  expire() { this.alive = false; this.onClose(); }
}

async function harness(options: { fullControl?: boolean; enableDevtools?: boolean; enableEvaluate?: boolean; enableDebuggerControl?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "gpm-mcp-devtools-controller-"));
  const adapters: FixtureAdapter[] = [];
  const diagnostics: FixtureDevtools[] = [];
  const client = {
    apiVersion: "v3",
    listProfiles: async () => [{ id: "one", name: "One" }, { id: "two", name: "Two" }],
    getProfile: async (id: string) => ({ id, name: id, raw_proxy: "", profile_path: `C:/fixture/${id}` }),
    startProfile: async (id: string) => ({ profile_id: id, remote_debugging_port: id === "one" ? 12345 : 12346 })
  } as unknown as GpmApiClient;
  const controller = new GpmMcpController({
    client,
    adapterFactory: () => { const adapter = new FixtureAdapter(); adapters.push(adapter); return adapter; },
    devtoolsFactory: settings => { const diagnostic = new FixtureDevtools(settings.onClose); diagnostics.push(diagnostic); return diagnostic; },
    allowBrowserLifecycle: true, resolveExisting: async () => ({ endpoint: "http://127.0.0.1:12345", browserIdentity: "fixture-browser" }),
    checkBridge: false, verifyStopped: async () => {}, minFreeMemoryMB: 0,
    journalPath: join(directory, "journal.json"), lockPath: join(directory, "automation.lock"),
    fullControl: true, enableDevtools: true, enableEvaluate: true, enableDebuggerControl: false, ...options
  });
  return { controller, adapters, diagnostics, directory, cleanup: async () => { await controller.shutdown(); await rm(directory, { recursive: true, force: true }); } };
}

async function start(controller: GpmMcpController, profileId = "one") {
  const result = await controller.call("gpm_session", { operation: "attach", profileId, requestId: `attach-${profileId}` });
  assert.equal(result.status, "success");
  const session = result.session as { profileId: string; sessionId: string; runtimeGeneration: number };
  return { profileId: session.profileId, sessionId: session.sessionId, runtimeGeneration: session.runtimeGeneration, tabId: "fixture-tab" };
}

async function open(controller: GpmMcpController, target: Awaited<ReturnType<typeof start>>, requestId = "open-diagnostic") {
  return controller.call("gpm_devtools", { ...target, operation: "open", requestId });
}

test("DevTools and evaluation capability flags gate independently", async () => {
  const disabled = await harness({ fullControl: false, enableDevtools: true, enableEvaluate: true });
  try {
    const target = await start(disabled.controller);
    await assert.rejects(open(disabled.controller, target), /DevTools requires its enabled capability/);
    assert.equal(disabled.diagnostics.length, 0);
  } finally { await disabled.cleanup(); }

  const evaluateOff = await harness({ fullControl: true, enableDevtools: true, enableEvaluate: false });
  try {
    const target = await start(evaluateOff.controller);
    const opened = await open(evaluateOff.controller, target);
    await assert.rejects(evaluateOff.controller.call("gpm_evaluate", { ...target, diagnosticId: opened.diagnosticId, requestId: "eval-disabled", expression: "1" }), /Console evaluation is disabled/);
    assert.equal(evaluateOff.diagnostics[0]!.calls, 0);
  } finally { await evaluateOff.cleanup(); }
});

test("diagnostic handles bind to profile, tab, session generation, and current live target", async () => {
  const fixture = await harness();
  try {
    const one = await start(fixture.controller, "one");
    const two = await start(fixture.controller, "two");
    const opened = await open(fixture.controller, one);
    const diagnosticId = String(opened.diagnosticId);
    await assert.rejects(fixture.controller.call("gpm_devtools", { ...one, profileId: "two", sessionId: two.sessionId, runtimeGeneration: two.runtimeGeneration, operation: "events", diagnosticId }), /does not match/);
    await assert.rejects(fixture.controller.call("gpm_devtools", { ...one, tabId: "wrong-tab", operation: "events", diagnosticId }), /does not match/);
    await assert.rejects(fixture.controller.call("gpm_devtools", { ...one, runtimeGeneration: one.runtimeGeneration + 1, operation: "events", diagnosticId }), /does not match/);
    assert.equal(fixture.diagnostics[0]!.calls, 0);
  } finally { await fixture.cleanup(); }
});

test("evaluation passes bounded options, replays by exact request ID, and keeps source/results out of journal", async () => {
  const fixture = await harness();
  const marker = "PRIVATE_EVALUATION_RESULT";
  const expression = "document.title + ' PRIVATE_SOURCE_MARKER'";
  try {
    const target = await start(fixture.controller);
    const opened = await open(fixture.controller, target);
    const request = { ...target, diagnosticId: opened.diagnosticId, requestId: "eval-once", expression, awaitPromise: true, timeoutMs: 1700 };
    const first = await fixture.controller.call("gpm_evaluate", request);
    const replay = await fixture.controller.call("gpm_evaluate", request);
    assert.deepEqual(first, replay);
    assert.equal(first.status, "success");
    assert.equal(fixture.diagnostics[0]!.calls, 1);
    assert.deepEqual(Object.keys(fixture.diagnostics[0]!.lastEvaluate!.options!).sort(), ["allowSideEffects", "awaitPromise", "timeoutMs"]);
    assert.deepEqual(fixture.diagnostics[0]!.lastEvaluate!.options, { allowSideEffects: false, awaitPromise: true, timeoutMs: 1700 });
    assert.equal(fixture.diagnostics[0]!.lastEvaluate!.expression, expression);
    const journal = await readFile(join(fixture.directory, "journal.json"), "utf8");
    assert.ok(!journal.includes(marker));
    assert.ok(!journal.includes(expression));
    assert.ok(!journal.includes("PRIVATE_SOURCE_MARKER"));
    // The journal may retain opaque replay metadata (including resultId), but
    // never the browser result associated with that handle.
    assert.ok(journal.includes("eval-once"));
  } finally { await fixture.cleanup(); }
});

test("closing or expiring diagnostics drops handles and retained results; release closes diagnostics without closing browser", async () => {
  const fixture = await harness();
  try {
    const target = await start(fixture.controller);
    const opened = await open(fixture.controller, target);
    const diagnosticId = String(opened.diagnosticId);
    const result = await fixture.controller.call("gpm_evaluate", { ...target, diagnosticId, requestId: "eval-for-close", expression: "'private'" });
    assert.equal(result.status, "success");
    await fixture.controller.call("gpm_devtools", { ...target, operation: "close", diagnosticId });
    assert.equal(fixture.diagnostics[0]!.closes, 1);
    const closedReplay = await open(fixture.controller, target);
    assert.equal(closedReplay.status, "failed");
    assert.equal((closedReplay.error as { code: string }).code, "stale_diagnostic");
    assert.equal(fixture.diagnostics.length, 1, "replaying an expired open must not create a new diagnostic");
    await assert.rejects(fixture.controller.call("gpm_devtools", { ...target, operation: "events", diagnosticId }), /does not match/);
    const diagnostic2 = await open(fixture.controller, target, "open-after-close");
    const diagnosticId2 = String(diagnostic2.diagnosticId);
    for (let index = 0; index < 100; index++) {
      await fixture.controller.call("gpm_evaluate", { ...target, diagnosticId: diagnosticId2, requestId: `eval-expiry-${index}`, expression: `'expires-${index}'` });
    }
    await assert.rejects(fixture.controller.call("gpm_evaluate", { ...target, diagnosticId: diagnosticId2, requestId: "eval-expiry-over-limit", expression: "'over-limit'" }), /retained results/);
    fixture.diagnostics[1]!.expire();
    assert.equal((await open(fixture.controller, target, "open-after-close")).status, "failed");
    assert.equal(fixture.diagnostics.length, 2);
    await assert.rejects(fixture.controller.call("gpm_devtools", { ...target, operation: "events", diagnosticId: diagnosticId2 }), /does not match/);
    const afterExpiry = await open(fixture.controller, target, "open-after-expiry");
    const afterExpiryId = String(afterExpiry.diagnosticId);
    const afterExpiryResult = await fixture.controller.call("gpm_evaluate", { ...target, diagnosticId: afterExpiryId, requestId: "eval-after-expiry", expression: "'fresh'" });
    assert.equal(afterExpiryResult.status, "success", "expiry must clear retained results and release the diagnostic slot");
    await fixture.controller.call("gpm_session", { profileId: target.profileId, sessionId: target.sessionId, runtimeGeneration: target.runtimeGeneration, operation: "release", requestId: "release-with-diagnostic" });
    assert.equal(fixture.diagnostics[2]!.closes, 1);
    assert.equal(fixture.adapters[0]!.disconnected, true);
  } finally { await fixture.cleanup(); }
});

test("schemas reject unknown methods and unbounded or unknown parameters", async () => {
  const fixture = await harness();
  try {
    const target = await start(fixture.controller);
    const opened = await open(fixture.controller, target);
    const base = { ...target, operation: "command", diagnosticId: opened.diagnosticId, requestId: "bad-command" };
    await assert.rejects(fixture.controller.call("gpm_devtools", { ...base, method: "Runtime.evaluate", params: {} }));
    await assert.rejects(fixture.controller.call("gpm_devtools", { ...base, method: "not.a.method", params: {} }));
    await assert.rejects(fixture.controller.call("gpm_devtools", { ...base, method: "CSS.enable", params: {}, extra: true }));
    assert.equal(fixture.diagnostics[0]!.calls, 0);
  } finally { await fixture.cleanup(); }
});

test("debugger mutations are independently gated and dispatched evaluation failures are uncertain", async () => {
  const fixture = await harness({ enableDebuggerControl: false });
  try {
    const target = await start(fixture.controller);
    const opened = await open(fixture.controller, target);
    const command = { ...target, operation: "command", diagnosticId: opened.diagnosticId, requestId: "debugger-disabled", method: "Debugger.pause", params: {} };
    await assert.rejects(fixture.controller.call("gpm_devtools", command), /Debugger control is disabled/);
    assert.equal(fixture.diagnostics[0]!.calls, 0);
    fixture.diagnostics[0]!.failEvaluation = true;
    const result = await fixture.controller.call("gpm_evaluate", { ...target, diagnosticId: opened.diagnosticId, requestId: "eval-timeout", expression: "sideEffect()", allowSideEffects: true });
    assert.equal(result.status, "uncertain");
    assert.equal(result.retryAllowed, false);
    const replay = await fixture.controller.call("gpm_evaluate", { ...target, diagnosticId: opened.diagnosticId, requestId: "eval-timeout", expression: "sideEffect()", allowSideEffects: true });
    assert.equal(replay.status, "uncertain");
    assert.equal(fixture.diagnostics[0]!.calls, 1);
  } finally { await fixture.cleanup(); }
});
