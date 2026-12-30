import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { WebSocketServer } from "ws";
import { chromium } from "playwright";
import { BrowserActionError } from "./mcp/adapters/cdpAdapter.js";
import { TargetDomAdapter } from "./mcp/adapters/targetDomAdapter.js";

test("target DOM requires explicit canonical origins and loopback metadata", async () => {
  await assert.rejects(new TargetDomAdapter({ allowedOrigins: [] }).createTab("https://example.com/"));
  assert.throws(() => new TargetDomAdapter({ allowedOrigins: ["https://auth.openai.com"] }));
  assert.throws(() => new TargetDomAdapter({ allowedOrigins: ["https://user:secret@example.com"] }));
  assert.throws(() => new TargetDomAdapter({ allowedOrigins: ["https://example.com/path"] }));
  await assert.rejects(new TargetDomAdapter({ allowedOrigins: ["https://example.com"] }).connect("http://example.com:9222"));
});

test("protected existing targets are metadata-only and disconnect emits no browser close", async () => {
  const commands: any[] = [];
  let endpoint = "";
  const server = createServer((_request, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ webSocketDebuggerUrl: `${endpoint.replace("http:", "ws:")}/devtools/browser/fixture` })); });
  const websocket = new WebSocketServer({ server });
  websocket.on("connection", socket => socket.on("message", raw => {
    const command = JSON.parse(raw.toString()); commands.push(command);
    assert.equal(command.method, "Target.getTargets", "No page instrumentation is permitted for existing targets");
    socket.send(JSON.stringify({ id: command.id, result: { targetInfos: [{ targetId: "protected", type: "page", url: "https://auth.openai.com/?token=private", title: "Protected metadata" }] } }));
  }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string"); endpoint = `http://127.0.0.1:${address.port}`;
  const adapter = new TargetDomAdapter({ allowedOrigins: [], fixtureNonce: "fixture" });
  try {
    await adapter.connect(endpoint);
    const tabs = await adapter.tabs(); assert.equal(tabs.length, 1); assert.equal(tabs[0].owned, false); assert.equal(tabs[0].url, "https://auth.openai.com/");
    await assert.rejects(adapter.snapshot(tabs[0].tabId), /owned/);
    await assert.rejects(adapter.closeTab(tabs[0].tabId), /owned/);
    await assert.rejects(adapter.action(tabs[0].tabId, { type: "navigate", url: "http://127.0.0.1:12345" }), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    await assert.rejects(adapter.createTab("https://chatgpt.com/"));
    await adapter.disconnect();
    assert.deepEqual(commands.map(command => command.method), ["Target.getTargets", "Target.getTargets"]);
  } finally { await adapter.disconnect(); await new Promise<void>(resolve => websocket.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("browser websocket must share discovery port and reject userinfo", async () => {
  let websocketUrl = "ws://127.0.0.1:1/devtools/browser/fake";
  const server = createServer((_request, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ webSocketDebuggerUrl: websocketUrl })); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  try {
    await assert.rejects(new TargetDomAdapter({ allowedOrigins: [endpoint] }).connect(endpoint), /identity/);
    websocketUrl = `ws://user:secret@127.0.0.1:${address.port}/devtools/browser/fake`;
    await assert.rejects(new TargetDomAdapter({ allowedOrigins: [endpoint] }).connect(endpoint), /loopback/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

const executable = [chromium.executablePath(), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);

test("owned target DOM fixture isolates two pages, verifies refs and preserves all pages on detach", { skip: !executable, timeout: 60_000 }, async () => {
  const nonce = "target-dom-canary";
  const otherSite = createServer((_request, response) => { response.setHeader("content-type", "text/html"); response.end("<title>Unapproved local frame</title>"); });
  await new Promise<void>(resolve => otherSite.listen(0, "127.0.0.1", resolve));
  const otherAddress = otherSite.address(); assert.ok(otherAddress && typeof otherAddress !== "string");
  const otherOrigin = `http://127.0.0.1:${otherAddress.port}`;
  const site = createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    if (request.url === "/delayed") {
      response.write(`<title>Delayed fixture</title><body data-mcp-fixture="${nonce}"><p>Loading fixture</p>`);
      setTimeout(() => response.end('<p id="completed">Delayed document ready</p></body>'), 350);
      return;
    }
    const frame = request.url === "/frame" ? `<iframe src="${otherOrigin}/"></iframe>` : "";
    const fixture = request.url === "/wrong-nonce" ? "wrong" : nonce;
    response.end(`<title>Owned fixture</title><body data-mcp-fixture="${fixture}"><label for="name">Name</label><input id="name"><input type="password" value="never-expose"><select><option value="a">A</option><option value="b">B</option></select><button onclick="document.getElementById('status').textContent='Saved'">Save</button><p id="status">Ready</p>${frame}</body>`);
  });
  await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
  const address = site.address(); assert.ok(address && typeof address !== "string"); const origin = `http://127.0.0.1:${address.port}`;
  const allocator = createTcpServer(); await new Promise<void>(resolve => allocator.listen(0, "127.0.0.1", resolve));
  const debugAddress = allocator.address(); assert.ok(debugAddress && typeof debugAddress !== "string"); const debugPort = debugAddress.port;
  await new Promise<void>(resolve => allocator.close(() => resolve()));
  const directory = await mkdtemp(join(tmpdir(), "gpm-target-dom-fixture-"));
  const context = await chromium.launchPersistentContext(directory, { executablePath: executable, headless: true, args: [`--remote-debugging-port=${debugPort}`] });
  const original = context.pages()[0];
  // Full-suite Chromium startup competes for RAM on the same Windows host.
  // Keep a bounded readiness budget; the delayed-document assertion checks real readiness.
  const adapter = new TargetDomAdapter({ allowedOrigins: [origin], fixtureNonce: nonce, timeoutMs: 5000 });
  try {
    await adapter.connect(`http://127.0.0.1:${debugPort}`);
    const metadata = await adapter.tabs(); assert.ok(metadata.some(tab => !tab.owned && tab.url === "about:blank"));
    const first = await adapter.createTab(`${origin}/?secret=private#secret`);
    const second = await adapter.createTab(`${origin}/second`);
    let firstSnapshot = await adapter.snapshot(first.tabId);
    let secondSnapshot = await adapter.snapshot(second.tabId);
    assert.equal(firstSnapshot.url, `${origin}/`);
    assert.ok(!JSON.stringify(firstSnapshot).includes("never-expose"));
    const firstName = firstSnapshot.elements.find((element: any) => element.name === "Name");
    const secondName = secondSnapshot.elements.find((element: any) => element.name === "Name"); assert.ok(firstName && secondName);
    await assert.rejects(adapter.action(second.tabId, { type: "fill", ref: firstName.ref, value: "cross-target" }, firstSnapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    assert.equal((await adapter.action(first.tabId, { type: "fill", ref: firstName.ref, value: "one-secret" }, firstSnapshot.snapshotId)).verified, true);
    assert.equal((await adapter.action(second.tabId, { type: "fill", ref: secondName.ref, value: "two-secret" }, secondSnapshot.snapshotId)).verified, true);
    await assert.rejects(adapter.action(first.tabId, { type: "fill", ref: firstName.ref, value: "repeat" }, firstSnapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    const firstPage = context.pages().find(page => page.url().startsWith(`${origin}/?`)); assert.ok(firstPage);
    const secondPage = context.pages().find(page => page.url().startsWith(`${origin}/second`)); assert.ok(secondPage);
    assert.equal(await firstPage.locator("#name").inputValue(), "one-secret");
    assert.equal(await secondPage.locator("#name").inputValue(), "two-secret");
    firstSnapshot = await adapter.snapshot(first.tabId);
    const select = firstSnapshot.elements.find((element: any) => element.tag === "select"); assert.ok(select);
    assert.equal((await adapter.action(first.tabId, { type: "select", ref: select.ref, value: "b" }, firstSnapshot.snapshotId)).verified, true);
    firstSnapshot = await adapter.snapshot(first.tabId);
    const button = firstSnapshot.elements.find((element: any) => element.name === "Save"); assert.ok(button);
    await firstPage.locator("button").evaluate(element => element.replaceWith(element.cloneNode(true)));
    await assert.rejects(adapter.action(first.tabId, { type: "click", ref: button.ref }, firstSnapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    firstSnapshot = await adapter.snapshot(first.tabId);
    const fresh = firstSnapshot.elements.find((element: any) => element.name === "Save"); assert.ok(fresh);
    assert.equal((await adapter.action(first.tabId, { type: "click", ref: fresh.ref, expect: { text: "Saved" } }, firstSnapshot.snapshotId)).verified, true);
    assert.equal((await adapter.action(first.tabId, { type: "wait", text: "Saved" })).verified, true);
    await adapter.action(first.tabId, { type: "navigate", url: `${origin}/next` });
    const delayedStart = Date.now();
    const delayed = await adapter.action(first.tabId, { type: "navigate", url: `${origin}/delayed` });
    assert.equal(delayed.verified, true);
    assert.ok(Date.now() - delayedStart >= 300, "navigation waits for the new document readiness");
    assert.equal(firstPage.url(), `${origin}/delayed`);
    assert.ok((await adapter.snapshot(first.tabId)).text.includes("Delayed document ready"));
    const documentBeforeHash = await firstPage.evaluateHandle(() => document);
    assert.equal((await adapter.action(first.tabId, { type: "navigate", url: `${origin}/delayed#same-document` })).verified, true);
    assert.equal(firstPage.url(), `${origin}/delayed#same-document`);
    assert.equal(await documentBeforeHash.evaluate(node => node === document), true, "fragment navigation preserves the document");
    await documentBeforeHash.dispose();
    await assert.rejects(adapter.action(first.tabId, { type: "click", ref: fresh.ref }, firstSnapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    assert.equal(original.url(), "about:blank"); assert.equal(original.isClosed(), false);
    const closed = firstPage.waitForEvent("close"); await adapter.closeTab(first.tabId); await closed; assert.equal(firstPage.isClosed(), true);
    await assert.rejects(adapter.createTab(`${origin}/wrong-nonce`), (error: unknown) => error instanceof BrowserActionError && error.dispatched);
    const wrongTab = (await adapter.tabs()).find(tab => tab.url === `${origin}/wrong-nonce`); assert.ok(wrongTab && wrongTab.owned);
    await assert.rejects(adapter.closeTab(wrongTab.tabId), /verification rejected/);
    assert.ok(context.pages().some(page => page.url() === `${origin}/wrong-nonce`), "uncertain nonce target is preserved");
    await assert.rejects(adapter.createTab(`${origin}/frame`), (error: unknown) => error instanceof BrowserActionError && error.dispatched);
    const frameTab = (await adapter.tabs()).find(tab => tab.url === `${origin}/frame`); assert.ok(frameTab);
    await assert.rejects(adapter.snapshot(frameTab.tabId));
    await adapter.disconnect();
    assert.equal(secondPage.isClosed(), false); assert.equal(original.isClosed(), false);
    await adapter.connect(`http://127.0.0.1:${debugPort}`);
    assert.ok((await adapter.tabs()).every(tab => !tab.owned));
  } finally {
    await adapter.disconnect(); await context.close();
    await new Promise<void>(resolve => site.close(() => resolve())); await new Promise<void>(resolve => otherSite.close(() => resolve())); await rm(directory, { recursive: true, force: true });
  }
});


test("full control permits protected target metadata but rejects non-web pages", async () => {
  const commands: any[] = [];
  let endpoint = "";
  let url = "https://chatgpt.com/?session=private";
  const server = createServer((_request, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ webSocketDebuggerUrl: `${endpoint.replace("http:", "ws:")}/devtools/browser/fixture` })); });
  const websocket = new WebSocketServer({ server });
  websocket.on("connection", socket => socket.on("message", raw => {
    const command = JSON.parse(raw.toString()); commands.push(command);
    const target = { targetId: "existing", type: "page", url, title: "Existing page" };
    const result = command.method === "Target.getTargets" ? { targetInfos: [target] } : { targetInfo: target };
    socket.send(JSON.stringify({ id: command.id, result }));
  }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string"); endpoint = `http://127.0.0.1:${address.port}`;
  const adapter = new TargetDomAdapter({ allowedOrigins: ["https://chatgpt.com"], fullControl: true });
  try {
    await adapter.connect(endpoint);
    const tab = (await adapter.tabs())[0];
    assert.deepEqual(await adapter.diagnosticsTarget(tab.tabId), { targetId: "existing", url });
    await assert.rejects(adapter.closeTab(tab.tabId), /owned/);
    for (const scheme of ["chrome://extensions/", "file:///private", "javascript:alert(1)", "about:blank"]) {
      url = scheme;
      await assert.rejects(adapter.diagnosticsTarget(tab.tabId), /not allowed/);
      await assert.rejects(adapter.createTab(scheme));
    }
    assert.ok(!commands.some(command => ["Target.closeTarget", "Input.dispatchKeyEvent", "Target.attachToTarget"].includes(command.method)));
  } finally { await adapter.disconnect(); await new Promise<void>(resolve => websocket.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("full control operates existing pages across origins, fences stale refs and gates trusted keypress", { skip: !executable, timeout: 60_000 }, async () => {
  const site = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(`<title>Existing fixture</title><label for="name">Name</label><input id="name"><p id="status">Ready</p><iframe src="about:blank"></iframe><iframe srcdoc="<p>Opaque child frame</p>"></iframe><script>addEventListener('keydown', e => { if(e.ctrlKey && e.shiftKey && e.code === 'Digit8') { if(e.isTrusted) document.getElementById('status').textContent='Trusted shortcut observed'; else { window.syntheticCount=(window.syntheticCount||0)+1; document.getElementById('status').textContent='Synthetic shortcut observed '+window.syntheticCount; } } });</script>`);
  });
  await new Promise<void>(resolve => site.listen(0, "127.0.0.1", resolve));
  const address = site.address(); assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const allocator = createTcpServer(); await new Promise<void>(resolve => allocator.listen(0, "127.0.0.1", resolve));
  const debugAddress = allocator.address(); assert.ok(debugAddress && typeof debugAddress !== "string"); const debugPort = debugAddress.port;
  await new Promise<void>(resolve => allocator.close(() => resolve()));
  const directory = await mkdtemp(join(tmpdir(), "gpm-full-dom-fixture-"));
  const context = await chromium.launchPersistentContext(directory, { executablePath: executable, headless: true, args: [`--remote-debugging-port=${debugPort}`] });
  const original = context.pages()[0]; await original.goto(`${origin}/`);
  const adapter = new TargetDomAdapter({ allowedOrigins: [], fullControl: true, timeoutMs: 5000 });
  const trusted = new TargetDomAdapter({ allowedOrigins: [], fullControl: true, enableTrustedInput: true, timeoutMs: 5000 });
  try {
    await adapter.connect(`http://127.0.0.1:${debugPort}`);
    const tab = (await adapter.tabs()).find(tab => tab.url === `${origin}/`); assert.ok(tab && !tab.owned);
    const snapshot = await adapter.snapshot(tab.tabId);
    const input = snapshot.elements.find((element: any) => element.name === "Name"); assert.ok(input);
    assert.equal((await adapter.action(tab.tabId, { type: "fill", ref: input.ref, value: "existing-value" }, snapshot.snapshotId)).verified, true);
    assert.equal(await original.locator("input").inputValue(), "existing-value");
    await assert.rejects(adapter.action(tab.tabId, { type: "keypress", key: "Ctrl+Shift+8" }), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    assert.equal((await adapter.action(tab.tabId, { type: "keypress", key: "Ctrl+Shift+8", transport: "dom", expect: { text: "Synthetic shortcut observed 1" } })).verified, true);
    assert.equal(await original.evaluate(() => (window as any).syntheticCount), 1, "one DOM keydown dispatch, no duplicate keyup");
    await assert.rejects(adapter.closeTab(tab.tabId), /owned/);
    // localhost and 127.0.0.1 are different origins even when the HTTP server is shared.
    const destination = `http://localhost:${address.port}/next`;
    assert.equal((await adapter.action(tab.tabId, { type: "navigate", url: destination })).verified, true);
    await assert.rejects(adapter.action(tab.tabId, { type: "fill", ref: input.ref, value: "stale" }, snapshot.snapshotId), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    await adapter.disconnect(); assert.equal(original.isClosed(), false);
    await trusted.connect(`http://127.0.0.1:${debugPort}`);
    const current = (await trusted.tabs()).find(tab => tab.url === destination); assert.ok(current);
    await assert.rejects(trusted.action(current.tabId, { type: "keypress", key: "Ctrl+Ctrl+8" }), (error: unknown) => error instanceof BrowserActionError && !error.dispatched);
    assert.equal((await trusted.action(current.tabId, { type: "keypress", key: "Ctrl+Shift+8", expect: { text: "Trusted shortcut observed" } })).verified, true);
    const unconfirmed = await trusted.action(current.tabId, { type: "keypress", key: "Escape" });
    assert.equal(unconfirmed.dispatched, true); assert.equal(unconfirmed.verified, false);
    await trusted.disconnect(); assert.equal(original.isClosed(), false); assert.equal(original.url(), destination);
  } finally { await adapter.disconnect(); await trusted.disconnect(); await context.close(); await new Promise<void>(resolve => site.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
