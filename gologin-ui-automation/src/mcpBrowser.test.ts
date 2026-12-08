import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { chromium } from "playwright";
import { BrowserActionError, CdpAdapter, guardBrowserUrl, guardCdpEndpoint } from "./mcp/adapters/cdpAdapter.js";

test("browser and endpoint guards reject unsafe destinations", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,test", "file:///tmp/test", "https://user:secret@example.com"]) assert.throws(() => guardBrowserUrl(url));
  for (const url of ["https://chatgpt.com", "https://auth.openai.com", "https://foo.openai.com"]) assert.throws(() => guardBrowserUrl(url, true));
  assert.equal(guardBrowserUrl("https://example.com").origin, "https://example.com");
  assert.throws(() => guardBrowserUrl("https://example.com", false, ["https://allowed.example"]));
  for (const url of ["http://example.com:9222", "http://127.0.0.1.evil.com:9222", "http://user:secret@localhost:9222"]) assert.throws(() => guardCdpEndpoint(url));
  assert.equal(guardCdpEndpoint("127.0.0.1:9222").hostname, "127.0.0.1");
});

const executable = [chromium.executablePath(), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);

test("CDP fixture verifies ownership, snapshots, stale refs, readback and disconnect", { skip: !executable, timeout: 60_000 }, async () => {
  const site = createServer((request, response) => {
    if (request.url === "/redirect") { response.writeHead(302, { location: "https://auth.openai.com/" }); response.end(); return; }
    response.setHeader("content-type", "text/html");
    response.end('<title>Fixture</title><label for="name">Name</label><input id="name"><input type="password" value="never-expose"><select id="choice"><option value="a">A</option><option value="b">B</option></select><button onclick="document.getElementById(\'status\').textContent=\'Saved\'">Save</button><p id="status">Ready</p>');
  });
  await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
  const address = site.address(); assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const allocator = createTcpServer();
  await new Promise<void>(resolve => allocator.listen(0, "127.0.0.1", resolve));
  const debugAddress = allocator.address(); assert.ok(debugAddress && typeof debugAddress !== "string");
  const debugPort = debugAddress.port;
  await new Promise<void>(resolve => allocator.close(() => resolve()));
  const directory = await mkdtemp(join(tmpdir(), "gpm-mcp-fixture-"));
  const context = await chromium.launchPersistentContext(directory, { executablePath: executable, headless: true, args: [`--remote-debugging-port=${debugPort}`] });
  const adapter = new CdpAdapter({ allowedOrigins: [origin], timeoutMs: 5000 });
  try {
    await adapter.connect(`http://127.0.0.1:${debugPort}`);
    const original = (await adapter.tabs()).find(tab => !tab.owned); assert.ok(original);
    await assert.rejects(adapter.closeTab(original.tabId), /owned/);
    const { tabId } = await adapter.createTab(`${origin}/?token=secret#private`);
    let snapshot = await adapter.snapshot(tabId);
    assert.equal(snapshot.url, `${origin}/`);
    assert.ok(!JSON.stringify(snapshot).includes("never-expose"));
    const name = snapshot.elements.find(element => element.name === "Name"); assert.ok(name);
    await assert.rejects(adapter.action(tabId, { type: "fill", ref: name.ref, value: "wrong" }, "wrong-id"), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    assert.equal((await adapter.action(tabId, { type: "fill", ref: name.ref, value: "sensitive-fixture" }, snapshot.snapshotId)).verified, true);
    await assert.rejects(adapter.action(tabId, { type: "fill", ref: name.ref, value: "reused" }, snapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    snapshot = await adapter.snapshot(tabId);
    assert.ok(!JSON.stringify(snapshot).includes("sensitive-fixture"));
    const choice = snapshot.elements.find(element => element.tag === "select"); assert.ok(choice);
    assert.equal((await adapter.action(tabId, { type: "select", ref: choice.ref, value: "b" }, snapshot.snapshotId)).verified, true);
    snapshot = await adapter.snapshot(tabId);
    const save = snapshot.elements.find(element => element.name === "Save"); assert.ok(save);
    const ownedPage = context.pages().find(page => page.url().startsWith(origin)); assert.ok(ownedPage);
    await ownedPage.locator("button").evaluate(element => element.replaceWith(element.cloneNode(true)));
    await assert.rejects(adapter.action(tabId, { type: "click", ref: save.ref }, snapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    snapshot = await adapter.snapshot(tabId);
    const freshSave = snapshot.elements.find(element => element.name === "Save"); assert.ok(freshSave);
    assert.equal((await adapter.action(tabId, { type: "click", ref: freshSave.ref, expect: { text: "Saved" } }, snapshot.snapshotId)).verified, true);
    snapshot = await adapter.snapshot(tabId);
    const savedButton = snapshot.elements.find(element => element.name === "Save"); assert.ok(savedButton);
    await assert.rejects(adapter.action(tabId, { type: "click", ref: savedButton.ref, expect: { text: "Never exists" } }, snapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && error.dispatched);
    await assert.rejects(adapter.action(tabId, { type: "click", ref: savedButton.ref }, snapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    await assert.rejects(adapter.action(tabId, { type: "navigate", url: "javascript:alert(1)" }), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    const redirected = await adapter.createTab();
    await assert.rejects(adapter.action(redirected.tabId, { type: "navigate", url: `${origin}/redirect` }), (error: unknown) => error instanceof BrowserActionError && error.dispatched);
    await adapter.closeTab(redirected.tabId);
    await adapter.disconnect();
    assert.ok(context.pages().some(page => page.url().startsWith(origin)), "disconnect preserves attached pages");
    await adapter.connect(`http://127.0.0.1:${debugPort}`);
    assert.ok((await adapter.tabs()).every(tab => !tab.owned));
  } finally {
    await adapter.disconnect(); await context.close();
    await new Promise<void>(resolve => site.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy protected preflight rejects before Playwright attachment", async () => {
  const site = createServer((_request, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify([{ type: "page", url: "https://auth.openai.com/" }])); });
  await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
  const address = site.address(); assert.ok(address && typeof address !== "string");
  try { await assert.rejects(new CdpAdapter({ legacyV3: true }).connect(`http://127.0.0.1:${address.port}`), /protected domain/); }
  finally { await new Promise<void>(resolve => site.close(() => resolve())); }
});

test("discovery readiness polls metadata then rejects protected target without attaching", async () => {
  let requests = 0;
  const site = createServer((_request, response) => {
    requests += 1;
    if (requests < 3) { response.writeHead(503); response.end(); return; }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify([{ type: "page", url: "https://chatgpt.com/" }]));
  });
  await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
  const address = site.address(); assert.ok(address && typeof address !== "string");
  try {
    await assert.rejects(new CdpAdapter({ legacyV3: true, timeoutMs: 1500 }).connect(`http://127.0.0.1:${address.port}`), /protected domain/);
    assert.equal(requests, 3);
  } finally { await new Promise<void>(resolve => site.close(() => resolve())); }
});

test("discovery polling is bounded and never follows redirects", async () => {
  let unavailable = false;
  const site = createServer((request, response) => {
    if (unavailable) { response.writeHead(503); response.end(); return; }
    if (request.url === "/json/list") { response.writeHead(302, { location: "/forbidden" }); response.end(); return; }
    assert.fail("Discovery followed redirect");
  });
  await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
  const address = site.address(); assert.ok(address && typeof address !== "string");
  try {
    await assert.rejects(new CdpAdapter({ timeoutMs: 400 }).connect(`http://127.0.0.1:${address.port}`), /redirect rejected/);
    unavailable = true;
    const start = Date.now();
    await assert.rejects(new CdpAdapter({ timeoutMs: 250 }).connect(`http://127.0.0.1:${address.port}`), /readiness timeout/);
    assert.ok(Date.now() - start < 1000, "readiness respects the configured overall bound");
  }
  finally { await new Promise<void>(resolve => site.close(() => resolve())); }
});
