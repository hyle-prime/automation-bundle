import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { chromium } from "playwright";
import { DevtoolsSession } from "./mcp/adapters/devtoolsSession.js";

const executable = [chromium.executablePath(), "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"].find(existsSync);
test("local Chromium exercises DevTools panels, scoped storage, trace, screenshot and navigation cleanup", { skip: !executable, timeout: 60000 }, async () => {
  const server = createServer((request, response) => {
    response.setHeader("content-type", request.url === "/data" ? "application/json" : "text/html");
    response.end(request.url === "/data" ? '{"theme":"dark","token":"response-secret"}' : '<style>h1 { color: rgb(1, 2, 3) }</style><h1 id="heading">Local diagnostics</h1><input value="dom-secret"><script>window.fixtureValue=42;localStorage.setItem("token","storage-secret");localStorage.setItem("theme","light");document.cookie="normal=cookie-secret";console.log("fixture-ready");</script>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string"); const origin = `http://127.0.0.1:${address.port}`;
  const allocator = createTcpServer(); await new Promise<void>(resolve => allocator.listen(0, "127.0.0.1", resolve));
  const debugAddress = allocator.address(); assert.ok(debugAddress && typeof debugAddress !== "string"); const debugPort = debugAddress.port;
  await new Promise<void>(resolve => allocator.close(() => resolve()));
  const browser = await chromium.launch({ executablePath: executable, headless: true, args: [`--remote-debugging-port=${debugPort}`] });
  let closed = 0;
  const session = new DevtoolsSession({ durationMs: 30000, maxEvents: 500, maxBytes: 131072, onClose: () => closed++ });
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 300 } }); await page.goto(origin);
    await page.evaluate(async () => {
      await new Promise<void>((resolve, reject) => { const open = indexedDB.open("fixture", 1); open.onupgradeneeded = () => open.result.createObjectStore("items"); open.onsuccess = () => { open.result.close(); resolve(); }; open.onerror = () => reject(open.error); });
      await (await window.caches.open("fixture-cache")).put("/cached", new Response("cached text"));
    });
    const targets: any[] = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const target = targets.find(item => item.url === page.url()); assert.ok(target);
    await session.connect(`http://127.0.0.1:${debugPort}`, { targetId: target.id, url: page.url() }); assert.ok(session.alive);
    assert.equal((await session.evaluate("window.fixtureValue")).result && ((await session.evaluate("window.fixtureValue")).result as any).value, 42);
    const document = await session.command("DOM.getDocument", { depth: 2 }); const root = (document.root as any).nodeId;
    const heading = await session.command("DOM.querySelector", { nodeId: root, selector: "#heading" }); const nodeId = heading.nodeId;
    await session.command("CSS.enable"); const computed = await session.command("CSS.getComputedStyleForNode", { nodeId }); assert.ok(Array.isArray(computed.computedStyle));
    await session.command("CSS.getMatchedStylesForNode", { nodeId }); await session.command("DOM.getBoxModel", { nodeId });
    assert.ok(!JSON.stringify(await session.command("DOM.getOuterHTML", { nodeId: root })).includes("value=\"dom-secret\""));
    await session.command("Debugger.enable");
    const events = session.events() as any; const script = events.events.find((item: any) => item.method === "Debugger.scriptParsed" && item.params.url === origin + "/"); assert.ok(script, "Sources script event");
    const source = await session.command("Debugger.getScriptSource", { scriptId: script.params.scriptId }); assert.ok(typeof source.scriptSource === "string");
    await session.command("Profiler.enable"); await session.command("Profiler.startPreciseCoverage", { detailed: true }); assert.ok(Array.isArray((await session.command("Profiler.takePreciseCoverage")).result)); await session.command("Profiler.stopPreciseCoverage");
    await session.command("Profiler.start"); assert.ok((await session.command("Profiler.stop")).profile);
    await session.command("Performance.enable"); assert.ok(Array.isArray((await session.command("Performance.getMetrics")).metrics));
    await session.command("HeapProfiler.enable"); await session.command("HeapProfiler.startSampling"); assert.ok((await session.command("HeapProfiler.getSamplingProfile")).profile); await session.command("HeapProfiler.stopSampling"); assert.ok(Number((await session.command("Memory.getDOMCounters")).nodes) > 0);
    await session.command("DOMStorage.enable"); const storage = await session.command("DOMStorage.getDOMStorageItems", { storageId: { securityOrigin: origin, isLocalStorage: true } }); assert.ok(!JSON.stringify(storage).includes("storage-secret"));
    assert.ok(!JSON.stringify(await session.command("Network.getCookies", { urls: [page.url()] })).includes("cookie-secret"));
    const frameTree = await session.command("Page.getFrameTree"); const frameId = (frameTree.frameTree as any).frame.id; assert.ok((await session.command("Storage.getStorageKeyForFrame", { frameId })).storageKey);
    await session.command("Storage.getUsageAndQuota", { origin }); await session.command("IndexedDB.enable"); assert.deepEqual((await session.command("IndexedDB.requestDatabaseNames", { securityOrigin: origin })).databaseNames, ["fixture"]);
    await session.command("IndexedDB.requestDatabase", { securityOrigin: origin, databaseName: "fixture" }); await session.command("IndexedDB.requestData", { securityOrigin: origin, databaseName: "fixture", objectStoreName: "items", skipCount: 0, pageSize: 10 });
    const caches = await session.command("CacheStorage.requestCacheNames", { securityOrigin: origin }); const cacheId = (caches.caches as any[])[0].cacheId;
    await session.command("CacheStorage.requestEntries", { cacheId, pageSize: 10 }); await session.command("CacheStorage.requestCachedResponse", { cacheId, requestURL: origin + "/cached", requestHeaders: [] });
    await session.command("Network.enable"); await page.evaluate(() => fetch("/data").then(response => response.json()));
    const networkEvents = session.events() as any; const request = networkEvents.events.find((item: any) => item.method === "Network.requestWillBeSent" && item.params.request.url === origin + "/data"); assert.ok(request);
    const body = await session.command("Network.getResponseBody", { requestId: request.params.requestId }); assert.ok(!JSON.stringify(body).includes("response-secret"));
    for (const domain of ["ServiceWorker", "Security", "Accessibility", "Audits"]) await session.command(`${domain}.enable`);
    assert.ok(Array.isArray((await session.command("Accessibility.getFullAXTree")).nodes)); await session.command("Page.getLayoutMetrics"); await session.command("Page.getResourceTree"); await session.command("Page.getAppManifest");
    const screenshot = await session.command("Page.captureScreenshot"); assert.equal(screenshot.format, "jpeg"); assert.equal(screenshot.pixelsRedacted, false); assert.ok(typeof screenshot.data === "string" && Buffer.from(screenshot.data, "base64")[0] === 0xff);
    assert.equal((await session.command("Tracing.start")).scope, "browser"); await page.evaluate(() => performance.mark("fixture-mark")); await session.command("Tracing.end");
    assert.ok((session.events() as any).events.some((item: any) => item.method === "Tracing.dataCollected"));
    await session.command("Debugger.pause");
    const execution = page.evaluate(() => 123);
    const pauseDeadline = Date.now() + 3000;
    while (!(session.events() as any).events.some((item: any) => item.method === "Debugger.paused") && Date.now() < pauseDeadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok((session.events() as any).events.some((item: any) => item.method === "Debugger.paused"));
    await session.command("Debugger.resume"); await execution;
    await page.reload(); assert.equal(session.alive, false); await session.close(); assert.equal(closed, 1); assert.equal(page.isClosed(), false);
  } finally { await session.close(); await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
