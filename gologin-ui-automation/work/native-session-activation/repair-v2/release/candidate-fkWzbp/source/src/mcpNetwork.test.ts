import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { NetworkCapture, redactNetwork, networkBody } from "./mcp/adapters/networkCapture.js";

test("Network results redact nested credentials, session links, headers and plaintext identifiers", () => {
  const result = JSON.stringify(redactNetwork({
    plan_name: "chatgptplusplan", currency: "THB", checkout_ui_mode: "hosted", promo_campaign_id: "plus-1-month-free",
    nested: { access_token: "private-token", email: "person@example.com", checkout_session_id: "opaque", headers: { cookie: "private-cookie" } },
    error: "person@example.com token=abcdef cs_live_private https://checkout.example.com/session"
  }));
  for (const secret of ["private-token", "person@example.com", "opaque", "private-cookie", "abcdef", "cs_live_private", "https://checkout.example.com"]) assert.ok(!result.includes(secret));
  assert.ok(result.includes("chatgptplusplan") && result.includes("plus-1-month-free"));
  assert.ok(!result.includes("headers"));
  const form = networkBody("currency=THB&email=a%40b.com&session=abc&session_id=opaque&promo_campaign_id=plus-1-month-free");
  assert.deepEqual(form, { currency: "THB", email: "[redacted]", session: "[redacted]", session_id: "[redacted]", promo_campaign_id: "plus-1-month-free" });
  const encoded = JSON.stringify(redactNetwork("email=a%2540b.com&session=abc"));
  assert.ok(!encoded.includes("abc") && !encoded.includes("a%") && !encoded.includes("a@b.com"));
  assert.deepEqual(networkBody('{"%74oken":"abc123","%2565mail":"a@b.com","%68eaders":{"cookie":"private"}}'), { token: "[redacted]", email: "[redacted]" });
});

test("passive capture isolates target events, collects POST/body, keeps redirects and detaches without closing", { timeout: 20_000 }, async () => {
  let endpoint = ""; let socket!: WebSocket;
  const commands: any[] = [];
  const server = createServer((_req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ webSocketDebuggerUrl: endpoint.replace("http:", "ws:") + "/devtools/browser/fixture" })); });
  const wss = new WebSocketServer({ server });
  wss.on("connection", client => {
    socket = client;
    client.on("message", raw => {
      const cmd = JSON.parse(raw.toString()); commands.push(cmd);
      let result: any = {};
      if (cmd.method === "Target.getTargetInfo") result = { targetInfo: { targetId: "page1", type: "page", url: "https://chatgpt.com/" } };
      if (cmd.method === "Target.attachToTarget") result = { sessionId: "session1" };
      if (cmd.method === "Network.enable") {
        // Chromium may emit events before acknowledging enable.
        client.send(JSON.stringify({ sessionId: "session1", method: "Network.requestWillBeSent", params: { requestId: "early", request: { url: "https://chatgpt.com/checkout/session/short?email=a%40b.com", method: "POST", postData: "currency=THB&email=a%40b.com&session=short" } } }));
        client.send(JSON.stringify({ sessionId: "session1", method: "Network.loadingFailed", params: { requestId: "early" } }));
      }
      if (cmd.method === "Network.getResponseBody") result = { body: JSON.stringify({ checkout_session_id: "cs_live_secret", url: "https://checkout.example.com/private", message: "created", amount: 0 }), base64Encoded: false };
      client.send(JSON.stringify({ id: cmd.id, result }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string"); endpoint = "http://127.0.0.1:" + address.port;
  const capture = new NetworkCapture({ urlContains: "checkout", method: "POST", durationMs: 10_000, maxRequests: 4 });
  const send = (method: string, params: any, sessionId = "session1") => socket.send(JSON.stringify({ method, params, sessionId }));
  try {
    await capture.connect(endpoint, { targetId: "page1", url: "https://chatgpt.com/" });
    send("Network.requestWillBeSent", { requestId: "foreign", request: { url: "https://chatgpt.com/checkout", method: "POST", postData: '{"secret":"foreign"}' } }, "other-session");
    send("Network.requestWillBeSent", { requestId: "one", request: { url: "https://chatgpt.com/backend-api/payments/checkout?token=secret", method: "POST", postData: '{"plan_name":"chatgptplusplan","currency":"THB","promo_campaign_id":"plus-1-month-free","email":"person@example.com"}', headers: { authorization: "never-return" } } });
    send("Network.responseReceived", { requestId: "one", response: { status: 200, headers: { cookie: "never-return" } } });
    send("Network.loadingFinished", { requestId: "one", encodedDataLength: 100 });
    send("Network.requestWillBeSent", { requestId: "redirect", request: { url: "https://chatgpt.com/checkout", method: "POST" } });
    send("Network.requestWillBeSent", { requestId: "redirect", redirectResponse: { status: 302 }, request: { url: "https://payment.example.com/private", method: "GET" } });
    send("Network.requestWillBeSent", { requestId: "big", request: { url: "https://chatgpt.com/checkout", method: "POST" } });
    send("Network.loadingFinished", { requestId: "big", encodedDataLength: 999_999 });
    const deadline = Date.now() + 3000;
    let report: any;
    do { report = capture.read(); if (report.requests.length === 4 && report.requests[1].state === "complete") break; await new Promise(resolve => setTimeout(resolve, 10)); } while (Date.now() < deadline);
    assert.equal(report.requests.length, 4);
    assert.equal(report.requests[0].state, "network_failed", "events emitted before enable ACK are captured");
    assert.equal(report.requests[1].statusCode, 200); assert.equal(report.requests[1].payload.currency, "THB");
    assert.equal(report.requests[1].response.message, "created"); assert.equal(report.requests[2].state, "redirected");
    assert.equal(report.requests[2].statusCode, 302); assert.ok(report.requests[3].response.omitted);
    const serialized = JSON.stringify(report);
    for (const secret of ["foreign", "person@example.com", "never-return", "cs_live_secret", "https://checkout.example.com/private", "?token", "/short", "a%40b.com"]) assert.ok(!serialized.includes(secret));
    await capture.stop();
    assert.equal(capture.read().state, "stopped");
    assert.ok(commands.some(cmd => cmd.method === "Network.disable"));
    assert.ok(commands.some(cmd => cmd.method === "Target.detachFromTarget"));
    assert.ok(!commands.some(cmd => /close|Fetch\.|Runtime\.|Input\.|Debugger\./i.test(cmd.method)));
  } finally {
    await capture.stop();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
