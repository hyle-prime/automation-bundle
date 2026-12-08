import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGpmMcpServer } from "./mcp/server.js";
import type { GpmApiClient } from "./gpm/apiClient.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobJournal } from "./mcp/jobJournal.js";

test("official MCP protocol exposes nine validated tools and sanitized profile listing", async () => {
  const api = { apiVersion: "v3", listProfiles: async () => [{ id: "fixture-id", name: "Fixture", raw_proxy: "secret-proxy", browser_version: "142" }] } as unknown as GpmApiClient;
  const { server, controller } = createGpmMcpServer({ client: api, journalPath: undefined });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "protocol-test", version: "1.0.0" });
  try {
    await server.connect(serverTransport); await client.connect(clientTransport);
    const catalog = (await client.listTools()).tools;
    assert.equal(catalog.length, 9);
    assert.ok(catalog.some(tool => tool.name === "gpm_devtools"));
    assert.equal(catalog.find(tool => tool.name === "gpm_evaluate")?.annotations?.destructiveHint, true);
    const profiles = await client.callTool({ name: "gpm_profiles", arguments: {} });
    assert.equal(profiles.isError, false);
    assert.ok(!JSON.stringify(profiles).includes("secret-proxy"));
    const invalid = await client.callTool({ name: "gpm_action", arguments: { profileId: "one" } });
    assert.equal(invalid.isError, true);
  } finally { await client.close(); await controller.shutdown(); await server.close(); }
});

test("MCP replays ambiguous durable failure as uncertain without retrying", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gpm-protocol-uncertain-"));
  const journalPath = join(directory, "requests.json");
  const args = { operation: "attach", profileId: "one", requestId: "uncertain-request", closeOwnedBrowser: false };
  const journal = new JobJournal(journalPath);
  await assert.rejects(journal.execute(args.requestId, { name: "gpm_session", request: args }, async () => { throw new Error("private dispatch detail"); }));
  await journal.close();
  let dispatched = 0;
  const api = { apiVersion: "v3", getProfile: async () => { dispatched++; throw new Error("Should never be called"); } } as unknown as GpmApiClient;
  const { server, controller } = createGpmMcpServer({ client: api, journalPath });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "uncertain-protocol-test", version: "1.0.0" });
  try {
    await server.connect(serverTransport); await client.connect(clientTransport);
    const output = await client.callTool({ name: "gpm_session", arguments: args });
    assert.equal(output.isError, true);
    assert.equal((output.structuredContent as Record<string, unknown>)?.status, "uncertain");
    assert.equal(dispatched, 0);
    assert.ok(!JSON.stringify(output).includes("private dispatch detail"));
  } finally { await client.close(); await controller.shutdown(); await server.close(); await rm(directory, { recursive: true }); }
});

test("DevTools screenshot is delivered as an MCP image without duplicating pixels in metadata", async () => {
  const { server, controller } = createGpmMcpServer();
  const pixels = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  controller.call = async () => ({ status: "success", diagnosticId: "fixture", result: { data: pixels, format: "jpeg", pixelsRedacted: false } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "screenshot-protocol-test", version: "1.0.0" });
  try {
    await server.connect(serverTransport); await client.connect(clientTransport);
    const output = await client.callTool({ name: "gpm_devtools", arguments: {
      operation: "command", profileId: "one", sessionId: "session", runtimeGeneration: 1,
      tabId: "tab", diagnosticId: "fixture", requestId: "screenshot", method: "Page.captureScreenshot"
    } });
    assert.equal(output.isError, false);
    const image = (output.content as { type: string; data?: string; mimeType?: string }[]).find(item => item.type === "image");
    assert.equal(image?.mimeType, "image/jpeg");
    assert.equal(image?.data, pixels);
    assert.ok(!JSON.stringify(output.structuredContent).includes(pixels));
    assert.equal((output.structuredContent as any).result.imageDelivered, true);
    assert.equal((output.structuredContent as any).result.pixelsRedacted, false);
  } finally { await client.close(); await controller.shutdown(); await server.close(); }
});
