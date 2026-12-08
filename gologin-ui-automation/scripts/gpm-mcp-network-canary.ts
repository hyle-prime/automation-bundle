import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { GpmApiClient } from "../src/gpm/apiClient.js";
import { resolveExistingRuntime } from "../src/mcp/profileOwnership.js";

// Existing profiles 209/210 only. No lifecycle API, Input, screenshot or Debugger calls.
const profileIds = ["3635ec80-ae97-44ea-aa48-2b4c98f1269b", "ab951fe9-c91e-4ce2-920d-b7528108a992"];
const runId = randomUUID(), nonce = randomUUID();
const directory = resolve("artifacts");
await mkdir(directory, { recursive: true });
const report: Record<string, any> = { runId, startedAt: new Date().toISOString(), status: "failed", profilesCreated: 0, profilesStarted: 0, profilesStopped: 0, profilesDeleted: 0, existingTabInstrumentation: 0, trustedInput: false, captures: [], cleanup: [], baseline: [] };
const api = new GpmApiClient({ apiVersion: "v3", port: 19995 });
const metadata = async (endpoint: string) => {
  const response = await fetch(`${endpoint}/json/list`, { redirect: "error", signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok); return await response.json() as Array<{ id: string; url: string }>;
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Candidate = { profile: Awaited<ReturnType<typeof api.listProfiles>>[number]; binding: Awaited<ReturnType<typeof resolveExistingRuntime>>; baseline: Array<{ id: string; urlHash: string }> };
type Session = { profileId: string; sessionId: string; runtimeGeneration: number; tabId?: string; captureId?: string };
const candidates: Candidate[] = [], sessions: Session[] = [];
const posts = [0, 0];
const fixture = createServer(async (request, response) => {
  const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  const slot = Number(pathname.at(-1));
  if (![0, 1].includes(slot)) { response.writeHead(404).end(); return; }
  if (pathname === `/checkout/${slot}` && request.method === "POST") {
    let bytes = 0;
    for await (const chunk of request) { bytes += chunk.length; if (bytes > 4096) { response.writeHead(413).end(); return; } }
    posts[slot]++;
    response.writeHead(201, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify({ message: `fixture created ${slot}`, email: "canary@example.invalid", token: "canary-sensitive-token", session_id: "canary-sensitive-session", checkout_url: "https://example.invalid/private-payment-link" })); return;
  }
  if (pathname !== `/fixture/${slot}`) { response.writeHead(404).end(); return; }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(`<!doctype html><title>Network canary ${slot}</title><body data-mcp-fixture="${nonce}"><button id="checkout">Create fixture checkout</button><p id="status">Ready ${slot}</p><script>document.getElementById('checkout').onclick=async()=>{const r=await fetch('/checkout/${slot}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({plan_name:'fixture-plus-${slot}',currency:'USD',checkout_mode:'subscription',promo:'fixture-promo-${slot}',email:'canary@example.invalid',token:'canary-sensitive-token',session_id:'canary-sensitive-session',payment_link:'https://example.invalid/private-payment-link'})});const data=await r.json();document.getElementById('status').textContent=data.message;};</script></body>`);
});
const client = new Client({ name: "gpm-network-canary", version: "1.0.0" });
let connected = false, listening = false;
const rpc = async (name: string, args: Record<string, any>) => {
  const result = await client.callTool({ name, arguments: args });
  const output = result.structuredContent as any;
  assert.ok(!result.isError && output?.status === "success", `${name}: ${JSON.stringify(output)}`);
  return output;
};
const sessionTarget = ({ profileId, sessionId, runtimeGeneration }: Session) => ({ profileId, sessionId, runtimeGeneration });
try {
  const profiles = await api.listProfiles(); report.profileCountBefore = profiles.length;
  for (const profileId of profileIds) {
    const profile = profiles.find(item => item.id === profileId); assert.ok(profile, "Required existing canary profile missing");
    const binding = await resolveExistingRuntime(profile);
    const baseline = (await metadata(binding.endpoint)).map(item => ({ id: item.id, urlHash: hash(item.url) }));
    candidates.push({ profile, binding, baseline });
  }
  await new Promise<void>((done, reject) => { fixture.once("error", reject); fixture.listen(0, "127.0.0.1", done); }); listening = true;
  const origin = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
  const env = { ...process.env as Record<string, string>, GPM_MCP_API_VERSION: "v3", GPM_MCP_PORT: "19995", GPM_MCP_FULL_CONTROL: "true", GPM_MCP_TRUSTED_INPUT: "false", GPM_MCP_FIXTURE_NONCE: nonce, GPM_MCP_ALLOWED_ORIGINS: JSON.stringify([origin]), GPM_MCP_ALLOW_BROWSER_LIFECYCLE: "false", GPM_MCP_CONCURRENCY: "2", GPM_MCP_MAX_SESSIONS: "2", GPM_MCP_JOURNAL_PATH: resolve(directory, `gpm-mcp-network-canary-journal-${runId}.json`) };
  // Use the default shared automation lock, even if the invoking environment overrides it.
  delete (env as Record<string, string>).GPM_MCP_LOCK_PATH;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/mcp/main.js")], cwd: resolve("."), stderr: "pipe", env })); connected = true;
  assert.ok((await client.listTools()).tools.some(tool => tool.name === "gpm_network"));
  for (const [slot, candidate] of candidates.entries()) {
    const attached = await rpc("gpm_session", { operation: "attach", profileId: candidate.profile.id, requestId: randomUUID() });
    assert.equal(attached.session.openedBySession, false);
    const session: Session = sessionTarget(attached.session); sessions.push(session);
    const created = await rpc("gpm_tabs", { ...session, operation: "create", url: `${origin}/fixture/${slot}`, requestId: randomUUID() }); session.tabId = created.result.tabId;
    const started = await rpc("gpm_network", { ...session, operation: "start", requestId: randomUUID(), urlContains: "/checkout/", method: "POST", durationMs: 30000, maxRequests: 2 }); session.captureId = started.captureId;
  }
  await Promise.all(sessions.map(async (session, slot) => {
    const target = { ...sessionTarget(session), tabId: session.tabId! };
    const snapshot = (await rpc("gpm_snapshot", target)).snapshot;
    const button = snapshot.elements.find((element: any) => element.role === "button" && element.name === "Create fixture checkout"); assert.ok(button);
    await rpc("gpm_action", { ...target, requestId: randomUUID(), snapshotId: snapshot.snapshotId, action: { type: "click", ref: button.ref, expect: { text: `fixture created ${slot}` } } });
    let capture: any;
    const deadline = Date.now() + 10000;
    do {
      capture = (await rpc("gpm_network", { ...target, captureId: session.captureId, operation: "read" })).capture;
      if (capture.requests.length === 1 && capture.requests[0].state === "complete") break;
      await new Promise(done => setTimeout(done, 100));
    } while (Date.now() < deadline);
    assert.equal(capture.requests.length, 1); const request = capture.requests[0];
    assert.equal(request.state, "complete"); assert.equal(request.statusCode, 201);
    assert.equal(request.payload.plan_name, `fixture-plus-${slot}`); assert.equal(request.payload.currency, "USD"); assert.equal(request.payload.checkout_mode, "subscription"); assert.equal(request.payload.promo, `fixture-promo-${slot}`);
    assert.equal(request.response.message, `fixture created ${slot}`);
    const serialized = JSON.stringify(capture);
    for (const sensitive of ["canary@example.invalid", "canary-sensitive-token", "canary-sensitive-session", "private-payment-link"]) assert.ok(!serialized.includes(sensitive));
    assert.equal(capture.headersIncluded, false); assert.equal(capture.intercepted, false);
    report.captures.push({ profileId: session.profileId, requestCount: 1, statusCode: request.statusCode, payload: request.payload, response: request.response, secretsRedacted: true, headersIncluded: false, intercepted: false });
  }));
  assert.deepEqual(posts, [1, 1]); report.postCounts = posts; report.status = "success";
} catch (error) {
  report.error = error instanceof Error ? error.message.slice(0, 1000) : "Canary failed";
  process.exitCode = 1;
} finally {
  for (const session of sessions) {
    const target = { ...sessionTarget(session), tabId: session.tabId! };
    const cleanup: Record<string, any> = { profileId: session.profileId }; report.cleanup.push(cleanup);
    if (session.captureId) try { await rpc("gpm_network", { ...target, captureId: session.captureId, operation: "stop" }); cleanup.captureStopped = true; } catch { cleanup.captureStopped = false; }
    if (session.tabId) try { await rpc("gpm_tabs", { ...target, operation: "close", requestId: randomUUID() }); cleanup.fixtureTabClosed = true; } catch { cleanup.fixtureTabClosed = false; }
    try { await rpc("gpm_session", { ...sessionTarget(session), operation: "release", requestId: randomUUID(), closeOwnedBrowser: false }); cleanup.sessionReleased = true; } catch { cleanup.sessionReleased = false; }
  }
  if (connected) await client.close().catch(() => {});
  if (listening) await new Promise<void>(done => fixture.close(() => done()));
  try { report.profileCountAfter = (await api.listProfiles()).length; } catch { report.profileCountAfter = null; }
  for (const candidate of candidates) try {
    const binding = await resolveExistingRuntime(candidate.profile); const after = await metadata(binding.endpoint);
    report.baseline.push({ profileId: candidate.profile.id, browserPid: binding.browserPid, processIdentityPreserved: binding.browserPid === candidate.binding.browserPid && binding.browserIdentity === candidate.binding.browserIdentity && binding.processStartedAt === candidate.binding.processStartedAt, originalTargetsPreserved: candidate.baseline.every(item => after.some(current => current.id === item.id && hash(current.url) === item.urlHash)), originalTargetCount: candidate.baseline.length, finalTargetCount: after.length });
  } catch { report.baseline.push({ profileId: candidate.profile.id, processIdentityPreserved: false, originalTargetsPreserved: false }); }
  if (report.profileCountBefore !== report.profileCountAfter || report.baseline.some((item: any) => !item.processIdentityPreserved || !item.originalTargetsPreserved) || report.cleanup.some((item: any) => item.captureStopped === false || item.fixtureTabClosed === false || !item.sessionReleased)) { report.status = "failed"; process.exitCode = 1; }
  report.finishedAt = new Date().toISOString();
  const path = resolve(directory, "gpm-mcp-network-canary.json");
  await writeFile(path, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ status: report.status, path, postCounts: report.postCounts, baselinePreserved: report.baseline.length === 2 && report.baseline.every((item: any) => item.processIdentityPreserved && item.originalTargetsPreserved), error: report.error }));
}
