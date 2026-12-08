import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GpmMcpController, type Adapter } from "./mcp/controller.js";
import type { GpmApiClient } from "./gpm/apiClient.js";
import { BrowserActionError } from "./mcp/adapters/cdpAdapter.js";
import { McpControlError } from "./mcp/contracts.js";

class FixtureAdapter implements Adapter {
  fills = 0; disconnected = false;
  async connect() {}
  async tabs() { return [{ tabId: "fixture-tab", url: "http://localhost/", title: "Fixture", owned: true }]; }
  async createTab() { return { tabId: "fixture-tab" }; }
  async closeTab() {}
  async snapshot() { return { snapshotId: "snapshot", url: "http://localhost/", text: "Ready", elements: [{ ref: "field", role: "textbox", name: "Name", tag: "input" }] }; }
  async action(_tabId: string, action: any) {
    if (action.type === "fill") this.fills++;
    if (action.type === "click") throw new BrowserActionError("fixture dispatched", true);
    if (action.type === "wait") await new Promise(resolve => setTimeout(resolve, 80));
    return { verified: true, dispatched: action.type !== "wait" };
  }
  async disconnect() { this.disconnected = true; }
}

async function harness(overrides: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "gpm-mcp-controller-"));
  const adapters: FixtureAdapter[] = []; let starts = 0; let stops = 0;
  const client = {
    apiVersion: "v3", listProfiles: async () => [{ id: "one", name: "One", raw_proxy: "never-return-proxy-credential", browser_version: "142" }],
    getProfile: async (id: string) => ({ id, name: id, raw_proxy: "", profile_path: "C:/fixture" }),
    startProfile: async (id: string) => { starts++; return { profile_id: id, remote_debugging_port: 12345 }; },
    stopProfile: async () => { stops++; }
  } as unknown as GpmApiClient;
  const controller = new GpmMcpController({ client, adapterFactory: () => { const adapter = new FixtureAdapter(); adapters.push(adapter); return adapter; }, allowBrowserLifecycle: true, resolveExisting: async () => ({ endpoint: "http://127.0.0.1:12345", browserIdentity: "fixture" }), checkBridge: false, verifyStopped: async () => {}, minFreeMemoryMB: 0, maxConcurrent: 2, journalPath: join(directory, "journal.json"), lockPath: join(directory, "automation.lock"), ...overrides });
  return { controller, adapters, starts: () => starts, stops: () => stops, cleanup: async () => { await controller.shutdown(); assert.ok(resolve(directory).startsWith(resolve(tmpdir(), "gpm-mcp-controller-"))); await rm(directory, { recursive: true }); } };
}

async function start(controller: GpmMcpController, profileId: string) {
  const result = await controller.call("gpm_session", { operation: "start", profileId, requestId: `start-${profileId}` });
  assert.equal(result.status, "success"); const session = result.session as { profileId: string; sessionId: string; runtimeGeneration: number }; return { profileId: session.profileId, sessionId: session.sessionId, runtimeGeneration: session.runtimeGeneration };
}

test("MCP controller sanitizes list, journals dispatch and fences targets", async () => {
  const fixture = await harness();
  try {
    assert.ok(!JSON.stringify(await fixture.controller.call("gpm_profiles", {})).includes("never-return-proxy-credential"));
    await assert.rejects(fixture.controller.call("gpm_session", { operation: "attach", profileId: "one" }), /requestId/);
    const target = await start(fixture.controller, "one");
    assert.equal(fixture.starts(), 1);
    const request = { ...target, tabId: "fixture-tab", requestId: "fill-1", snapshotId: "snapshot", action: { type: "fill", ref: "field", value: "private-value" } };
    assert.equal((await fixture.controller.call("gpm_action", request)).status, "success");
    assert.equal((await fixture.controller.call("gpm_action", request)).status, "success");
    assert.equal(fixture.adapters[0]!.fills, 1);
    await assert.rejects(fixture.controller.call("gpm_action", { ...request, action: { ...request.action, value: "different" } }), /different payload/);
    await assert.rejects(fixture.controller.call("gpm_snapshot", { ...target, runtimeGeneration: 99, tabId: "fixture-tab" }), /does not match/);
    await assert.rejects(fixture.controller.call("gpm_snapshot", { ...target, profileId: "another", tabId: "fixture-tab" }), /does not match/);
    const uncertain = await fixture.controller.call("gpm_action", { ...target, tabId: "fixture-tab", snapshotId: "snapshot", requestId: "click-uncertain", action: { type: "click", ref: "button" } });
    assert.equal(uncertain.status, "uncertain");
    await fixture.controller.call("gpm_session", { ...target, operation: "release", requestId: "release-1" });
    assert.equal(fixture.stops(), 0);
    assert.equal(fixture.adapters[0]!.disconnected, true);
  } finally { await fixture.cleanup(); }
});

test("MCP verified existing attachment never starts or closes profiles; identity changes discard connection", async () => {
  const fixture = await harness({ allowBrowserLifecycle: false });
  try {
    await assert.rejects(fixture.controller.call("gpm_session", { operation: "start", profileId: "one", requestId: "disabled-start" }), /disabled/);
    const attached = await fixture.controller.call("gpm_session", { operation: "attach", profileId: "one", requestId: "attach-existing" });
    assert.equal(attached.status, "success");
    const session = attached.session as Record<string, unknown>;
    assert.equal(session.openedBySession, false);
    assert.equal(fixture.starts(), 0);
    await assert.rejects(fixture.controller.call("gpm_session", { profileId: "one", sessionId: session.sessionId, runtimeGeneration: session.runtimeGeneration, operation: "release", requestId: "unsafe-close", closeOwnedBrowser: true }), /Closing browser profiles is disabled/);
    await fixture.controller.call("gpm_session", { profileId: "one", sessionId: session.sessionId, runtimeGeneration: session.runtimeGeneration, operation: "release", requestId: "safe-release" });
    assert.equal(fixture.stops(), 0);
  } finally { await fixture.cleanup(); }
  let resolution = 0;
  const changing = await harness({ resolveExisting: async () => ({ endpoint: "http://127.0.0.1:12345", browserIdentity: String(++resolution) }) });
  try {
    const output = await changing.controller.call("gpm_session", { operation: "attach", profileId: "one", requestId: "changing-identity" });
    assert.equal(output.status, "failed"); assert.equal(output.error, "identity_changed");
    assert.equal(changing.adapters[0]!.disconnected, true); assert.equal(changing.starts(), 0); assert.equal(changing.stops(), 0);
  } finally { await changing.cleanup(); }
});

test("MCP cancelled in-flight job keeps uncertain outcome and preserves browsers", async () => {
  const fixture = await harness();
  try {
    const target = await start(fixture.controller, "one");
    const result = await fixture.controller.call("gpm_job", { operation: "submit", requestId: "job-1", targets: [{ ...target, tabId: "fixture-tab" }], steps: [{ type: "wait", text: "Ready" }] });
    await fixture.controller.call("gpm_job", { operation: "cancel", jobId: result.jobId });
    await new Promise(resolve => setTimeout(resolve, 120));
    const status = await fixture.controller.call("gpm_job", { operation: "status", jobId: result.jobId });
    assert.equal(status.status, "uncertain");
    assert.equal(fixture.stops(), 0);
  } finally { await fixture.cleanup(); }
});

test("MCP does not start an already running profile or claim ambiguous start failed cleanly", async () => {
  const fixture = await harness({ verifyStopped: async () => { throw new McpControlError("profile_running", "Already running."); } });
  try {
    const result = await fixture.controller.call("gpm_session", { operation: "start", profileId: "one", requestId: "owned-check" });
    assert.equal(result.status, "failed"); assert.equal(fixture.starts(), 0); assert.equal(fixture.stops(), 0);
  } finally { await fixture.cleanup(); }
  const ambiguous = await harness({ client: { apiVersion: "v3", getProfile: async (id: string) => ({ id, name: id, raw_proxy: "", profile_path: "C:/fixture" }), startProfile: async () => { throw new Error("timeout"); } } });
  try {
    const result = await ambiguous.controller.call("gpm_session", { operation: "start", profileId: "one", requestId: "uncertain-start" });
    assert.equal(result.status, "uncertain"); assert.equal(result.browserMayBeOpen, true);
  } finally { await ambiguous.cleanup(); }
});
