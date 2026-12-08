import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { DevtoolsSession, DEVTOOLS_METHODS, redactDevtools } from "./mcp/adapters/devtoolsSession.js";
import { BrowserActionError } from "./mcp/adapters/cdpAdapter.js";

async function fixture(options: { wrongTarget?: boolean; wrongAfterAttach?: boolean; durationMs?: number; maxBytes?: number; maxEvents?: number; lostAck?: string[]; lateTraceAck?: "success" | "error"; content?: string; contentBase64?: boolean } = {}) {
  let endpoint = "", socket!: WebSocket, targetReads = 0;
  const commands: any[] = [];
  const server = createServer((_req, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: endpoint.replace("http:", "ws:") + "/devtools/browser/fixture" })));
  const wss = new WebSocketServer({ server });
  wss.on("connection", client => {
    socket = client;
    client.on("message", raw => {
      const cmd = JSON.parse(raw.toString()); commands.push(cmd); let result: any = {};
      if (cmd.method === "Target.getTargetInfo") result = { targetInfo: { targetId: "page1", type: "page", url: options.wrongTarget || options.wrongAfterAttach && ++targetReads > 1 ? "https://foreign.test/" : "https://example.test/" } };
      if (cmd.method === "Target.attachToTarget") result = { sessionId: "session1" };
      if (cmd.method === "Page.getFrameTree") result = { frameTree: { frame: { id: "frame1", url: "https://example.test/" } } };
      if (cmd.method === "Page.getResourceTree") result = { frameTree: { frame: { id: "frame1", url: "https://example.test/" }, resources: [{ url: "https://example.test/data" }] } };
      if (cmd.method === "Page.getResourceContent") result = { content: options.contentBase64 ? Buffer.from(options.content ?? "").toString("base64") : options.content, base64Encoded: options.contentBase64 ?? false };
      if (cmd.method === "CacheStorage.requestCachedResponse") result = { response: { body: Buffer.from(options.content ?? "").toString("base64") } };
      if (cmd.method === "DOM.getDocument") result = { root: { nodeId: 1, nodeName: "HTML" } };
      if (cmd.method === "DOM.getOuterHTML") result = { outerHTML: '<input value="secret-dom"><textarea>secret-text</textarea>' };
      if (cmd.method === "DOMStorage.getDOMStorageItems") result = { entries: [["theme", "light"], ["%2574oken", "storage-secret"]] };
      if (cmd.method === "Network.getCookies") result = { cookies: [{ name: "normal", value: "cookie-secret", domain: "example.test" }] };
      if (cmd.method === "CacheStorage.requestCacheNames") result = { caches: [{ cacheId: "cache1" }] };
      if (cmd.method === "Debugger.getScriptSource") result = { scriptSource: "a".repeat(100000) };
      if (cmd.method === "Page.captureScreenshot") result = { data: "abTOKENcd==" };
      if (cmd.method === "Debugger.setBreakpointByUrl") result = { breakpointId: "owned1" };
      if (cmd.method === "Tracing.end") {
        client.send(JSON.stringify({ method: "Tracing.dataCollected", params: { value: [{ name: "fixture-timing" }] } }));
        client.send(JSON.stringify({ method: "Tracing.tracingComplete", params: {} }));
      }
      if (cmd.method === "Debugger.pause") client.send(JSON.stringify({ sessionId: "session1", method: "Debugger.paused", params: {} }));
      if (cmd.method === "Runtime.evaluate" && cmd.params.expression === "never") return;
      if (options.lostAck?.includes(cmd.method)) {
        if (cmd.method === "Tracing.start" && options.lateTraceAck) setTimeout(() => { if (client.readyState === 1) client.send(JSON.stringify({ id: cmd.id, ...(options.lateTraceAck === "success" ? { result: {} } : { error: { code: -32000, message: "Trace already active" } }) })); }, 5050);
        return;
      }
      if (cmd.method === "Security.enable") { client.send(JSON.stringify({ id: cmd.id, error: { code: -32601, message: "unsupported secret" } })); return; }
      client.send(JSON.stringify({ id: cmd.id, result }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string"); endpoint = `http://127.0.0.1:${address.port}`;
  let closed = 0;
  const session = new DevtoolsSession({ durationMs: options.durationMs ?? 10000, maxBytes: options.maxBytes ?? 4096, maxEvents: options.maxEvents ?? 5, onClose: () => closed++ });
  return { session, commands, endpoint, get closed() { return closed; },
    connect: () => session.connect(endpoint, { targetId: "page1", url: "https://example.test/" }),
    send: (method: string, params: any = {}, sessionId = "session1") => socket.send(JSON.stringify({ method, params, sessionId })),
    dispose: async () => { await session.close(); for (const client of wss.clients) client.terminate(); await new Promise<void>(resolve => wss.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}
async function until(predicate: () => boolean) {
  const end = Date.now() + 2000; while (!predicate() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(predicate());
}
test("DevTools redacts decoded credentials, DOM values, storage tuples and cookie values while preserving URLs", () => {
  const text = JSON.stringify(redactDevtools({ url: "https://example.test/path?theme=dark&%2574oken=url-secret", headers: { "%2541uthorization": "header-secret" }, cookie: { value: "cookie-secret" }, entries: [["password", "tuple-secret"]], nodeName: "INPUT", attributes: ["type", "text", "value", "dom-secret"] }));
  for (const secret of ["url-secret", "header-secret", "cookie-secret", "tuple-secret", "dom-secret"]) assert.ok(!text.includes(secret));
  assert.ok(text.includes("https://example.test/path?theme=dark"));
  assert.equal((redactDevtools({ name: "ordinary", value: "hidden", domain: "example.test" }) as any).value, "[redacted]");
  for (const key of ["auth", "credential", "jwt", "csrf", "xsrf", "gla_job", "gla_port", "otp", "totp", "Proxy-Authorization", "x-api-key"]) {
    assert.ok(!JSON.stringify(redactDevtools({ entries: [[key, "opaque-value"]], property: { name: key, value: { type: "string", value: "opaque-value" } } })).includes("opaque-value"), key);
  }
});
test("cached responses and resource content decode and structurally redact JSON; binary content is omitted", async () => {
  for (const contentBase64 of [true, false]) {
    const f = await fixture({ content: JSON.stringify({ password: "opaque-password", token: "opaque-token", nested: { auth: "opaque-auth" }, theme: "light" }), contentBase64 });
    try {
      await f.connect(); await f.session.command("Page.getResourceTree"); await f.session.command("CacheStorage.requestCacheNames", { securityOrigin: "https://example.test" });
      const resource = await f.session.command("Page.getResourceContent", { frameId: "frame1", url: "https://example.test/data" });
      const cached = await f.session.command("CacheStorage.requestCachedResponse", { cacheId: "cache1", requestURL: "https://example.test/data", requestHeaders: [] });
      for (const result of [resource, cached]) { const text = JSON.stringify(result); for (const secret of ["opaque-password", "opaque-token", "opaque-auth"]) assert.ok(!text.includes(secret)); assert.ok(text.includes("light")); assert.equal(result.base64Encoded, false); }
    } finally { await f.dispose(); }
  }
  const f = await fixture({ content: "binary\u0000secret", contentBase64: true });
  try { await f.connect(); await f.session.command("Page.getResourceTree"); assert.ok((await f.session.command("Page.getResourceContent", { frameId: "frame1", url: "https://example.test/data" })).omitted); } finally { await f.dispose(); }
});
test("network events omit raw Cookie and Set-Cookie header blocks and structurally redact nested JSON postData", async () => {
  const f = await fixture();
  try {
    await f.connect(); await f.session.command("Network.enable");
    f.send("Network.responseReceivedExtraInfo", {
      requestId: "request1", headersText: "HTTP/1.1 200 OK\r\nSet-Cookie: sid=opaque-cookie-secret\r\n",
      headers: { "Set-Cookie": "sid=opaque-cookie-secret", "Content-Type": "application/json" },
    });
    f.send("Network.webSocketHandshakeResponseReceived", {
      requestId: "request1", response: { requestHeadersText: "GET / HTTP/1.1\r\nCookie: sid=opaque-request-cookie\r\n", headersText: "HTTP/1.1 101 Switching Protocols\r\nSet-Cookie: sid=opaque-response-cookie\r\n" },
    });
    f.send("Network.requestWillBeSent", {
      requestId: "request1", request: { url: "https://example.test/data", postData: JSON.stringify({ theme: "light", nested: { "%2563redential": "opaque-credential", csrf: "opaque-csrf", auth: { value: "opaque-auth" } } }), postDataEntries: [{ bytes: Buffer.from("opaque-encoded-secret").toString("base64") }] },
    });
    await until(() => Number(f.session.events().latest) === 3);
    const report = f.session.events() as any, serialized = JSON.stringify(report);
    for (const secret of ["opaque-cookie-secret", "opaque-request-cookie", "opaque-response-cookie", "opaque-credential", "opaque-csrf", "opaque-auth", Buffer.from("opaque-encoded-secret").toString("base64")]) assert.ok(!serialized.includes(secret), secret);
    assert.ok(!serialized.includes("headersText") && !serialized.includes("requestHeadersText"));
    assert.ok(serialized.includes("application/json"));
    assert.equal(report.events[2].params.request.postData.theme, "light");
    assert.equal(report.events[2].params.request.postData.nested.csrf, "[redacted]");
  } finally { await f.dispose(); }
});
test("lost target instrumentation ACKs still clean own session; ambiguous global trace never ends another trace", { timeout: 12000 }, async () => {
  const starts = ["Profiler.start", "Profiler.startPreciseCoverage", "HeapProfiler.startSampling", "Tracing.start"];
  const f = await fixture({ lostAck: starts });
  try {
    await f.connect(); await f.session.command("Profiler.enable"); await f.session.command("HeapProfiler.enable");
    const results = await Promise.allSettled(starts.map(method => f.session.command(method)));
    assert.ok(results.every(result => result.status === "rejected" && result.reason instanceof BrowserActionError && result.reason.dispatched));
    assert.equal(f.session.events().traceState, "uncertain");
    await assert.rejects(f.session.command("Tracing.start"), /uncertain/); await assert.rejects(f.session.command("Tracing.end"), /does not own/);
    await f.session.close();
    for (const method of ["Profiler.stop", "Profiler.stopPreciseCoverage", "HeapProfiler.stopSampling"]) assert.ok(f.commands.some(cmd => cmd.method === method && cmd.sessionId === "session1"));
    assert.ok(!f.commands.some(cmd => cmd.method === "Tracing.end"));
  } finally { await f.dispose(); }
});
test("late trace ACKs reconcile ownership: success cleans own trace; rejection never ends foreign trace", { timeout: 12000 }, async () => {
  await Promise.all((["success", "error"] as const).map(async lateTraceAck => {
    const f = await fixture({ lostAck: ["Tracing.start"], lateTraceAck });
    try {
      await f.connect(); await assert.rejects(f.session.command("Tracing.start"), (error: any) => error instanceof BrowserActionError && error.dispatched);
      await f.session.close(); assert.equal(f.commands.some(cmd => cmd.method === "Tracing.end"), lateTraceAck === "success");
    } finally { await f.dispose(); }
  }));
});
test("target identity is checked before and after attach; wrong identity never enables page domains", async () => {
  for (const options of [{ wrongTarget: true }, { wrongAfterAttach: true }]) {
    const f = await fixture(options); try { await assert.rejects(f.connect(), /identity changed/); assert.ok(!f.commands.some(cmd => cmd.method === "Page.enable")); assert.equal(f.closed, 1); } finally { await f.dispose(); }
  }
});
test("allowlist, strict parameters, observed handles and current origin protect protocol dispatch", async () => {
  const f = await fixture(); try {
    await f.connect(); const before = f.commands.length;
    for (const method of ["Runtime.evaluate", "Network.getAllCookies", "Storage.clearDataForOrigin", "Browser.close", "DOM.setAttributeValue", "Fetch.enable", "Input.dispatchMouseEvent"]) { assert.ok(!DEVTOOLS_METHODS.includes(method as any)); await assert.rejects(f.session.command(method), /Unsupported/); }
    await assert.rejects(f.session.command("DOM.getOuterHTML", { nodeId: 99 }), /Unknown/);
    await assert.rejects(f.session.command("Page.getFrameTree", { arbitrary: true }), /Unsupported/);
    await assert.rejects(f.session.command("Network.getCookies", { urls: ["https://foreign.test/"] }), /current page/);
    await assert.rejects(f.session.command("Storage.getUsageAndQuota", { origin: "https://foreign.test" }), /foreign/);
    await assert.rejects(f.session.command("CacheStorage.requestEntries", { cacheId: "foreign" }), /Unknown/);
    await assert.rejects(f.session.command("Network.getResponseBody", { requestId: "foreign" }), /Unknown/);
    await assert.rejects(f.session.command("Debugger.setBreakpointByUrl", { url: "https://example.test/", lineNumber: 0, condition: "fetch('/mutate')" }), /Unsupported/);
    assert.equal(f.commands.length, before);
    await f.session.command("DOM.getDocument"); assert.ok(!JSON.stringify(await f.session.command("DOM.getOuterHTML", { nodeId: 1 })).includes("secret-dom"));
    assert.ok(!JSON.stringify(await f.session.command("Network.getCookies", { urls: ["https://example.test/"] })).includes("cookie-secret"));
    assert.ok(!JSON.stringify(await f.session.command("DOMStorage.getDOMStorageItems", { storageId: { securityOrigin: "https://example.test", isLocalStorage: true } })).includes("storage-secret"));
    await f.session.command("CacheStorage.requestCacheNames", { securityOrigin: "https://example.test" }); await f.session.command("CacheStorage.requestEntries", { cacheId: "cache1" });
    await assert.rejects(f.session.command("Security.enable"), (error: any) => error.code === "unsupported" && !error.message.includes("secret"));
  } finally { await f.dispose(); }
});
test("events isolate sessions, bound retained output, invalidate on reload and revoke once", async () => {
  const f = await fixture({ maxBytes: 1024, maxEvents: 3 }); try {
    await f.connect(); f.send("Runtime.consoleAPICalled", { value: "foreign" }, "other");
    for (let i = 0; i < 10; i++) f.send("Runtime.consoleAPICalled", { value: "ok", i });
    await until(() => Number(f.session.events().next) === 10);
    const report = f.session.events() as any; assert.equal(report.events.length, 3); assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 1024); assert.ok(!JSON.stringify(report).includes("foreign"));
    const first = f.session.events(0, 1) as any; assert.equal(first.next, 8); assert.equal(first.latest, 10);
    const second = f.session.events(first.next, 1) as any; assert.equal(second.next, 9);
    f.send("Page.frameNavigated", { frame: { id: "frame1", url: "https://example.test/" } }); await until(() => !f.session.alive);
    await f.session.close(); assert.equal(f.closed, 1); assert.ok(f.commands.some(cmd => cmd.method === "Target.detachFromTarget"));
  } finally { await f.dispose(); }
});
test("bounded sources retain truncation metadata, tracing waits for final events, foreign pauses are not resumed", async () => {
  const f = await fixture({ maxBytes: 1024 }); try {
    await f.connect(); await f.session.command("Debugger.enable");
    f.send("Debugger.scriptParsed", { scriptId: "script1", url: "https://example.test/" }); await until(() => Number(f.session.events().latest) > 0);
    const source = await f.session.command("Debugger.getScriptSource", { scriptId: "script1" }); assert.equal(source.truncated, true); assert.ok(Buffer.byteLength(JSON.stringify(source)) <= 1024);
    await assert.rejects(f.session.command("Tracing.end"), /does not own/);
    await f.session.command("Tracing.start"); await f.session.command("Tracing.end");
    assert.ok((f.session.events() as any).events.some((event: any) => event.method === "Tracing.dataCollected"));
    f.send("Debugger.paused", { reason: "other", hitBreakpoints: ["foreign1"] }); await until(() => Number(f.session.events().latest) >= 4);
    await f.session.close(); assert.ok(!f.commands.some(command => command.method === "Debugger.resume"));
  } finally { await f.dispose(); }
});
test("raw browser websocket binds identity and target loss closes the capability", async () => {
  const f = await fixture(); try {
    const ws = f.endpoint.replace("http:", "ws:") + "/devtools/browser/fixture";
    await assert.rejects(f.session.connect(ws, { targetId: "page1", url: "https://example.test/" }, ws.replace("fixture", "other")), /identity changed/);
    await f.session.connect(ws, { targetId: "page1", url: "https://example.test/" }, ws);
    f.send("Target.detachedFromTarget", { sessionId: "session1" }, ""); await until(() => !f.session.alive); await f.session.close(); assert.equal(f.closed, 1);
  } finally { await f.dispose(); }
});
test("TTL cleanup stops only owned instrumentation and preserves screenshot bytes", async () => {
  const f = await fixture({ durationMs: 150 }); try {
    await f.connect(); await f.session.command("Debugger.enable"); await f.session.command("Debugger.setBreakpointByUrl", { url: "https://example.test/", lineNumber: 0 }); await f.session.command("Debugger.pause");
    await f.session.command("Profiler.enable"); await f.session.command("Profiler.start"); await f.session.command("HeapProfiler.startSampling"); await f.session.command("Tracing.start");
    const image = await f.session.command("Page.captureScreenshot"); assert.equal(image.data, "abTOKENcd=="); assert.equal(image.pixelsRedacted, false);
    await until(() => !f.session.alive); await f.session.close();
    for (const method of ["Debugger.resume", "Debugger.removeBreakpoint", "Profiler.stop", "HeapProfiler.stopSampling", "Tracing.end"]) assert.ok(f.commands.some(cmd => cmd.method === method), method);
    assert.ok(!f.commands.some(cmd => cmd.method === "Browser.close")); assert.equal(f.closed, 1);
  } finally { await f.dispose(); }
});
test("evaluation forces throwOnSideEffect and timeout reports dispatched uncertainty", async () => {
  const f = await fixture(); try {
    await f.connect(); await f.session.evaluate("1 + 1"); assert.equal(f.commands.find(cmd => cmd.method === "Runtime.evaluate").params.throwOnSideEffect, true);
    await assert.rejects(f.session.evaluate("never", { timeoutMs: 1 }), (error: any) => error instanceof BrowserActionError && error.dispatched);
  } finally { await f.dispose(); }
});
