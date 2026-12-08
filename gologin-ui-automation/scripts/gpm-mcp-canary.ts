import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { freemem } from "node:os";
import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { GpmApiClient } from "../src/gpm/apiClient.js";
import { resolveExistingRuntime } from "../src/mcp/profileOwnership.js";

// Existing profiles only: this script never calls profile create/start/stop/delete.
// The two temporary tabs are ours; existing targets receive metadata requests only.
const directory = resolve("artifacts");
await mkdir(directory, { recursive: true });
const runId = randomUUID();
const nonce = randomUUID();
const api = new GpmApiClient({ apiVersion: "v3", port: 19995 });
const profiles = await api.listProfiles();
const candidates: Array<{ profile: typeof profiles[number]; binding: Awaited<ReturnType<typeof resolveExistingRuntime>>; baseline: any[] }> = [];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const metadata = async (endpoint: string) => {
  const response = await fetch(`${endpoint}/json/list`, { redirect: "error", signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok); return await response.json() as any[];
};
for (const profile of profiles) {
  try {
    const binding = await resolveExistingRuntime(profile);
    candidates.push({ profile, binding, baseline: await metadata(binding.endpoint) });
  } catch { /* A non-running/unverifiable profile is never started as a fallback. */ }
  if (candidates.length === 2) break;
}
assert.equal(candidates.length, 2, "Need two independently verified existing browsers; no fallback creation permitted.");

const values = new Map<string, string[]>();
let overlapReady = false;
const fixture = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname.startsWith("/status/")) {
    response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ overlapReady })); return;
  }
  if (url.pathname.startsWith("/save/") && request.method === "POST") {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of request) { size += chunk.length; if (size > 1024) { response.writeHead(413).end(); return; } chunks.push(chunk); }
    const slot = url.pathname.slice(6);
    const value = JSON.parse(Buffer.concat(chunks).toString()).value;
    if (typeof value !== "string" || value.length > 200) { response.writeHead(400).end(); return; }
    const saved = values.get(slot) ?? []; saved.push(value); values.set(slot, saved);
    response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ count: saved.length })); return;
  }
  if (!url.pathname.startsWith("/fixture/")) { response.writeHead(404).end(); return; }
  const slot = url.pathname.slice(9);
  if (!/^[01]$/.test(slot)) { response.writeHead(400).end(); return; }
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(`<!doctype html><html><head><title>GPM MCP canary ${slot}</title></head><body data-mcp-fixture="${nonce}"><h1>MCP fixture ready</h1><label>Canary value<input id="value"></label><button id="apply">Apply canary</button><p id="saved">Saved 0</p><p id="overlap">Waiting overlap</p><script>
  document.getElementById('apply').onclick = async () => { const response = await fetch('/save/${slot}', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({value:document.getElementById('value').value}) }); const result = await response.json(); document.getElementById('saved').textContent = 'Saved '+result.count; };
  setInterval(async()=>{const r=await fetch('/status/${slot}'); if((await r.json()).overlapReady) document.getElementById('overlap').textContent='Overlap ready';},200);
  </script></body></html>`);
});
await new Promise<void>((done, reject) => { fixture.once("error", reject); fixture.listen(0, "127.0.0.1", done); });
const origin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("dist/mcp/main.js")], cwd: resolve("."), stderr: "pipe", env: { ...process.env as Record<string, string>, GPM_MCP_API_VERSION: "v3", GPM_MCP_PORT: "19995", GPM_MCP_CONCURRENCY: "2", GPM_MCP_MAX_SESSIONS: "2", GPM_MCP_ALLOWED_ORIGINS: JSON.stringify([origin]), GPM_MCP_FIXTURE_NONCE: nonce, GPM_MCP_ALLOW_BROWSER_LIFECYCLE: "false", GPM_MCP_JOURNAL_PATH: resolve(directory, `gpm-mcp-canary-journal-${runId}.json`) } });
const client = new Client({ name: "gpm-safe-canary", version: "1.0.0" });
type Target = { profileId: string; sessionId: string; runtimeGeneration: number; tabId?: string };
const sessions: Target[] = [];
const report: Record<string, any> = { runId, startedAt: new Date().toISOString(), profileCountBefore: profiles.length, resourceStartMB: Math.round(freemem() / 1048576), profilesCreated: 0, profilesStarted: 0, profilesStopped: 0, profileDeleteCalls: 0, existingTabInstrumentation: 0, transport: "fixture-scoped-cdp-dom", samples: {}, cleanup: [] };
const rpc = async (name: string, args: Record<string, any>, success = true) => {
  const result = await client.callTool({ name, arguments: args });
  const output = result.structuredContent as any;
  if (success) assert.ok(!result.isError && ["success", "queued"].includes(output?.status), `${name}: ${JSON.stringify(output)}`);
  return output;
};
const req = () => randomUUID();
const timings: Record<string, number[]> = { fill: [], click: [], snapshot: [] };
const timed = async (type: string, task: () => Promise<any>) => { const begin = performance.now(); const output = await task(); timings[type]!.push(performance.now() - begin); return output; };
const observe = async (target: Target) => (await timed("snapshot", () => rpc("gpm_snapshot", target))).snapshot;
async function cycle(slot: number, phase: string, iterations: number) {
  const target = sessions[slot]!;
  for (let i = 0; i < iterations; i++) {
    let snapshot = await observe(target);
    const field = snapshot.elements.find((item: any) => item.role === "textbox" && item.name === "Canary value");
    assert.ok(field, "Observed fixture field missing");
    const value = `${runId}-${slot}-${phase}-${i}`;
    await timed("fill", () => rpc("gpm_action", { ...target, requestId: req(), snapshotId: snapshot.snapshotId, action: { type: "fill", ref: field.ref, value } }));
    snapshot = await observe(target);
    const button = snapshot.elements.find((item: any) => item.role === "button" && item.name === "Apply canary");
    assert.ok(button, "Observed fixture button missing");
    const count = (values.get(String(slot))?.length ?? 0) + 1;
    const clickRequest = { ...target, requestId: req(), snapshotId: snapshot.snapshotId, action: { type: "click", ref: button.ref, expect: { text: `Saved ${count}` } } };
    await timed("click", () => rpc("gpm_action", clickRequest));
    if (i === 0) await rpc("gpm_action", clickRequest); // Journal replay must not click twice.
    assert.equal(values.get(String(slot))?.length, count);
    assert.equal(values.get(String(slot))?.at(-1), value, "Authoritative fixture value mismatch");
  }
}
try {
  await client.connect(transport);
  report.toolCount = (await client.listTools()).tools.length;
  for (let slot = 0; slot < 2; slot++) {
    // Stage one completes before the second browser receives even an owned tab.
    const candidate = candidates[slot]!;
    const attached = await rpc("gpm_session", { operation: "attach", profileId: candidate.profile.id, requestId: req() });
    assert.equal(attached.session.openedBySession, false);
    const target = { profileId: attached.session.profileId, sessionId: attached.session.sessionId, runtimeGeneration: attached.session.runtimeGeneration } as Target;
    sessions.push(target);
    const tabs = await rpc("gpm_tabs", { ...target, operation: "list" });
    assert.ok(tabs.tabs.every((tab: any) => !tab.owned));
    const created = await rpc("gpm_tabs", { ...target, operation: "create", url: `${origin}/fixture/${slot}`, requestId: req() });
    target.tabId = created.result.tabId;
    await cycle(slot, "stage", 1);
    const afterStage = await resolveExistingRuntime(candidate.profile);
    assert.equal(afterStage.browserIdentity, candidate.binding.browserIdentity);
    const alive = new Set((await metadata(afterStage.endpoint)).map(item => item.id));
    assert.ok(candidate.baseline.every(item => alive.has(item.id)), "A pre-existing target disappeared; stop scaling.");
  }
  const cross = await rpc("gpm_snapshot", { ...sessions[0], tabId: sessions[1]!.tabId }, false);
  assert.equal(cross.status, "failed"); report.crossProfileFence = true;
  const sequentialBegin = performance.now();
  await cycle(0, "sequential", 5); await cycle(1, "sequential", 5);
  report.sequentialMs = performance.now() - sequentialBegin;
  const parallelBegin = performance.now();
  await Promise.all([cycle(0, "parallel", 5), cycle(1, "parallel", 5)]);
  report.parallelMs = performance.now() - parallelBegin;
  const job = await rpc("gpm_job", { operation: "submit", requestId: req(), targets: sessions, steps: [{ type: "wait", text: "Overlap ready", timeoutMs: 10000 }, { type: "snapshot" }] });
  const initial = await rpc("gpm_job", { operation: "status", jobId: job.jobId }, false);
  report.observedConcurrentActive = initial.scheduler.running;
  assert.equal(initial.scheduler.running, 2, "Both independent profile jobs should be active");
  overlapReady = true;
  let status = initial;
  const deadline = Date.now() + 15000;
  while (status.status === "running" && Date.now() < deadline) { await new Promise(done => setTimeout(done, 100)); status = await rpc("gpm_job", { operation: "status", jobId: job.jobId }, false); }
  assert.equal(status.status, "success"); report.jobOutcome = status.status;
  report.verifiedFixtureSubmissions = [...values.values()].reduce((total, entries) => total + entries.length, 0);
  report.status = "success";
} catch (error) { report.status = "failed"; report.error = error instanceof Error ? error.message.slice(0, 1000) : "Canary failed"; process.exitCode = 1; }
finally {
  for (const target of sessions) {
    if (target.tabId) try { await rpc("gpm_tabs", { ...target, operation: "close", requestId: req() }); report.cleanup.push({ profileId: target.profileId, fixtureTabClosed: true }); } catch { report.cleanup.push({ profileId: target.profileId, fixtureTabClosed: false }); }
    try { const { tabId, ...session } = target; await rpc("gpm_session", { ...session, operation: "release", requestId: req(), closeOwnedBrowser: false }); } catch { report.cleanup.push({ profileId: target.profileId, releaseConfirmed: false }); }
  }
  await client.close().catch(() => {});
  await new Promise<void>(done => fixture.close(() => done()));
  report.profileCountAfter = (await api.listProfiles()).length;
  report.baseline = [];
  for (const candidate of candidates) try {
    const binding = await resolveExistingRuntime(candidate.profile); const after = await metadata(binding.endpoint);
    report.baseline.push({ profileId: candidate.profile.id, browserPid: binding.browserPid, processIdentityPreserved: binding.browserIdentity === candidate.binding.browserIdentity && binding.processStartedAt === candidate.binding.processStartedAt, targetIdsPreserved: candidate.baseline.every(item => after.some(current => current.id === item.id)), baselineTargetCount: candidate.baseline.length, finalTargetCount: after.length, targetUrlHashesPreserved: candidate.baseline.every(item => after.some(current => current.id === item.id && hash(current.url) === hash(item.url))) });
  } catch { report.baseline.push({ profileId: candidate.profile.id, processIdentityPreserved: false }); report.status = "failed"; process.exitCode = 1; }
  if (report.profileCountAfter !== report.profileCountBefore || report.baseline.some((entry: any) => !entry.processIdentityPreserved || !entry.targetIdsPreserved || !entry.targetUrlHashesPreserved) || report.cleanup.some((entry: any) => entry.fixtureTabClosed === false || entry.releaseConfirmed === false)) { report.status = "failed"; process.exitCode = 1; }
  for (const [name, samples] of Object.entries(timings)) { samples.sort((a,b) => a-b); report.samples[name] = { n: samples.length, medianMs: Math.round(samples[Math.floor(samples.length / 2)] ?? 0), p95Ms: Math.round(samples[Math.max(0, Math.ceil(samples.length * .95) - 1)] ?? 0) }; }
  report.resourceEndMB = Math.round(freemem() / 1048576); report.finishedAt = new Date().toISOString();
  const path = resolve(directory, "gpm-mcp-canary-latest.json");
  await writeFile(path, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ status: report.status, report: path, verifiedFixtureSubmissions: report.verifiedFixtureSubmissions, samples: report.samples, observedConcurrentActive: report.observedConcurrentActive, profilesPreserved: report.profileCountBefore === report.profileCountAfter, baselinePreserved: report.baseline.every((item: any) => item.processIdentityPreserved && item.targetIdsPreserved && item.targetUrlHashesPreserved), error: report.error }));
}
