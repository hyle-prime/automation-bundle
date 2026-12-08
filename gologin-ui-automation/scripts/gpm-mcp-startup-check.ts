import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Production entry point, independent stdio clients, one journal, mock API only.
// No connections to GPM browser endpoints; lifecycle disabled for every client.
const directory = await mkdtemp(join(tmpdir(), "gpm-mcp-startup-"));
const journalPath = join(directory, "requests.json");
let profileReads = 0;
let unexpectedApiCalls = 0;
const fixture = createServer((request, response) => {
  response.setHeader("Content-Type", "application/json");
  if (request.method !== "GET" || !request.url?.startsWith("/api/v3/profiles?")) {
    unexpectedApiCalls++; response.writeHead(500).end(); return;
  }
  profileReads++;
  response.end(JSON.stringify({ success: true, message: "OK", data: [{ id: "fixture", name: "Startup fixture", raw_proxy: "private-fixture-value" }], pagination: { total: 1, page: 1, page_size: 100, total_page: 1 } }));
});
await new Promise<void>(done => fixture.listen(0, "127.0.0.1", done));
const port = (fixture.address() as { port: number }).port;
const clients: Client[] = [];
const spawn = async () => {
  const client = new Client({ name: "startup-concurrency-check", version: "1.0.0" });
  clients.push(client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("dist/mcp/main.js")], cwd: resolve("."), stderr: "pipe", env: { ...process.env as Record<string,string>, GPM_MCP_FULL_CONTROL: "true", GPM_MCP_DEVTOOLS: "true", GPM_MCP_EVALUATE: "true", GPM_MCP_DEBUGGER_CONTROL: "true", GPM_MCP_API_VERSION: "v3", GPM_MCP_PORT: String(port), GPM_MCP_JOURNAL_PATH: journalPath, GPM_MCP_LOCK_PATH: join(directory, "automation.lock"), GPM_MCP_ALLOW_BROWSER_LIFECYCLE: "false", GPM_MCP_ALLOWED_ORIGINS: "[]" } }));
  return client;
};
const listing = async (client: Client) => {
  assert.equal((await client.listTools()).tools.length, 9);
  const output = await client.callTool({ name: "gpm_profiles", arguments: {} });
  assert.equal(output.isError, false);
  assert.equal((output.structuredContent as Record<string,unknown>).total, 1);
  assert.ok(!JSON.stringify(output).includes("private-fixture-value"));
};
const deniedMutation = (client: Client, requestId: string) => client.callTool({ name: "gpm_session", arguments: { operation: "start", profileId: "fixture", requestId } });
try {
  const [first, second, third] = await Promise.all([spawn(), spawn(), spawn()]);
  await Promise.all([first, second, third].map(listing));
  assert.equal(existsSync(`${journalPath}.writer.lock`), false, "Discovery/read-only must not reserve writer ownership");
  assert.equal(existsSync(journalPath), false, "Read-only must not create a request journal");
  const owned = await deniedMutation(first, "first-disabled-lifecycle");
  assert.equal((owned.structuredContent as any).error.code, "lifecycle_disabled");
  const before = await readFile(journalPath, "utf8");
  const conflict = await deniedMutation(second, "second-conflicting-writer");
  assert.equal(conflict.isError, true);
  assert.equal((conflict.structuredContent as any).error.code, "writer_busy");
  assert.equal((conflict.structuredContent as any).retryAllowed, true);
  assert.equal(await readFile(journalPath, "utf8"), before, "Rejected writer must not overwrite journal");
  await listing(second);
  await listing(third);
  const conflictShutdownStarted = Date.now();
  await second.close();
  const conflictShutdownMs = Date.now() - conflictShutdownStarted;
  assert.ok(conflictShutdownMs < 1500, "Writer-conflicted client should exit on stdin EOF before SDK's 2s kill fallback");
  await first.close();
  const deadline = Date.now() + 5000;
  while (existsSync(`${journalPath}.writer.lock`) && Date.now() < deadline) await new Promise(done => setTimeout(done, 25));
  assert.equal(existsSync(`${journalPath}.writer.lock`), false, "Disconnected controller must release writer ownership");
  const next = await deniedMutation(third, "third-after-owner-shutdown");
  assert.equal((next.structuredContent as any).error.code, "lifecycle_disabled");
  assert.equal(JSON.parse(await readFile(journalPath, "utf8")).entries.length, 2, "New writer reloads and preserves prior journal entries");
  assert.equal(unexpectedApiCalls, 0);
  const report = { checkedAt: new Date().toISOString(), status: "success", productionEntryPoint: "dist/mcp/main.js", clients: 3, simultaneousHandshakes: 3, toolsPerClient: 9, profileReads, readOnlyDoesNotClaimWriter: true, writerConflictDoesNotBreakReadOnly: true, writerConflictPreservesJournal: true, writerShutdownAllowsFreshWriter: true, conflictShutdownMs, lifecycleApiCalls: unexpectedApiCalls, liveGpmConnections: 0 };
  await writeFile(resolve("artifacts/gpm-mcp-startup-check.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  await new Promise<void>(done => fixture.close(() => done()));
  assert.ok(resolve(directory).startsWith(resolve(tmpdir(), "gpm-mcp-startup-")));
  await rm(directory, { recursive: true });
}
