import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Exercise exactly the persisted Codex stdio launch command, without browser mutations.
const run = promisify(execFile);
const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "codex mcp get gpm-login-controller --json"], { windowsHide: true });
const configuration = JSON.parse(stdout);
assert.equal(configuration.enabled, true);
assert.equal(configuration.transport.type, "stdio");
const client = new Client({ name: "gpm-config-smoke", version: "1.0.0" });
const transport = new StdioClientTransport({ command: configuration.transport.command, args: configuration.transport.args, cwd: configuration.transport.cwd ?? resolve("."), env: { ...process.env, ...configuration.transport.env } as Record<string,string>, stderr: "pipe" });
try {
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 9);
  const result = await client.callTool({ name: "gpm_profiles", arguments: {} });
  assert.equal(result.isError, false);
  const report = { checkedAt: new Date().toISOString(), server: configuration.name, configurationVerified: true, launchCommandVerified: true, protocol: "MCP stdio", toolCount: tools.length, tools: tools.map(tool => tool.name), profileCount: (result.structuredContent as Record<string,unknown>).total, browserMutations: 0, currentChatHostDiscoveryVerified: false };
  await writeFile(resolve("artifacts/gpm-mcp-config-smoke.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally { await client.close(); }
