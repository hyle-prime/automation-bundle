import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { unlink } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";
import {
  ChatGptExtensionBridge,
  EXPECTED_CHATGPT_HELPER_VERSION
} from "../src/core/chatgptExtensionBridge.js";

const browserExecutable = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const onePixelPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4p8AAAAASUVORK5CYII=";

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, () => {
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("Attacker test server did not expose a TCP port."));
      else resolve(address.port);
    });
  });
}

test("AUD-SEC-001: a web origin must not use a URL nonce to access bridge capabilities", async () => {
  const bridge = new ChatGptExtensionBridge({ portRange: [0] });
  const endpoint = await bridge.start();
  const observedRequests: Array<{ path: string; origin?: string; secFetchSite?: string }> = [];
  const observedUpgrades: Array<{ origin?: string; secFetchSite?: string }> = [];
  const bridgeServer = (bridge as unknown as { server: Server }).server;
  bridgeServer.prependListener("request", (request) => {
    observedRequests.push({
      path: request.url ?? "",
      origin: typeof request.headers.origin === "string" ? request.headers.origin : undefined,
      secFetchSite: typeof request.headers["sec-fetch-site"] === "string"
        ? request.headers["sec-fetch-site"]
        : undefined
    });
  });
  bridgeServer.prependListener("upgrade", (request) => {
    observedUpgrades.push({
      origin: typeof request.headers.origin === "string" ? request.headers.origin : undefined,
      secFetchSite: typeof request.headers["sec-fetch-site"] === "string"
        ? request.headers["sec-fetch-site"]
        : undefined
    });
  });

  const account = { username: "dummy-user@example.invalid", password: "dummy-password", totpSecret: "JBSWY3DPEHPK3PXP" };
  const credentialNonce = bridge.registerJob({ profileName: "credential-profile", account: { ...account } });
  const totpNonce = bridge.registerJob({ profileName: "totp-profile", account: { ...account } });
  const resultNonce = bridge.registerJob({ profileName: "result-profile", account: { ...account } });
  const eventNonce = bridge.registerJob({ profileName: "event-profile", account: { ...account } });
  const websocketNonce = bridge.registerJob({ profileName: "websocket-profile", account: { ...account } });
  const screenshotNonce = bridge.registerJob({ profileName: "screenshot-profile", account: { ...account } });
  const resultEvent = bridge.waitForEvent((event) => event.nonce === resultNonce && event.type === "result", 2_000);
  const forgedEvent = bridge.waitForEvent((event) => event.nonce === eventNonce && event.type === "state", 2_000);

  const attackerServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><title>local web-origin harness</title>");
  });
  const attackerPort = await listen(attackerServer);
  const browser = await chromium.launch({ executablePath: browserExecutable, headless: true });
  let screenshotPath: string | undefined;
  let evidence: Record<string, unknown>;

  try {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${attackerPort}/?gla_job=${credentialNonce}`);
    evidence = await page.evaluate(async ({ bridgeHttp, bridgeWs, helperVersion, nonces, png }) => {
      const post = async (path: string, body: Record<string, unknown>) => {
        try {
          const response = await fetch(`${bridgeHttp}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body)
          });
          return { readable: true, status: response.status, body: await response.json() };
        } catch (error) {
          return { readable: false, error: error instanceof Error ? error.message : String(error) };
        }
      };

      const nonceFromUrl = new URL(location.href).searchParams.get("gla_job");
      const credential = await post("/credential-request", {
        nonce: nonceFromUrl,
        helperVersion,
        state: "email_step"
      });
      const totp = await post("/totp-request", {
        nonce: nonces.totp,
        helperVersion,
        state: "totp_step"
      });
      const fakeResult = await post("/login-result", {
        nonce: nonces.result,
        helperVersion,
        state: "logged_in",
        notes: "forged_by_web_origin"
      });
      const fakeEvent = await post("/extension-event", {
        type: "state",
        nonce: nonces.event,
        helperVersion,
        state: "password_step",
        notes: "forged_by_web_origin"
      });
      const screenshot = await post("/claim-screenshot", {
        nonce: nonces.screenshot,
        helperVersion,
        imageData: png
      });
      const websocket = await new Promise<Record<string, unknown>>((resolve) => {
        const socket = new WebSocket(bridgeWs);
        const timer = setTimeout(() => resolve({ opened: false, reason: "timeout" }), 2_000);
        socket.onerror = () => {
          clearTimeout(timer);
          resolve({ opened: false, reason: "socket_error" });
        };
        socket.onopen = () => {
          socket.send(JSON.stringify({
            type: "account_request",
            nonce: nonces.websocket,
            helperVersion,
            state: "email_step"
          }));
        };
        socket.onmessage = (message) => {
          clearTimeout(timer);
          const body = JSON.parse(String(message.data)) as Record<string, unknown>;
          socket.close();
          resolve({ opened: true, body });
        };
      });

      return { nonceFromUrl, credential, totp, fakeResult, fakeEvent, websocket, screenshot };
    }, {
      bridgeHttp: `http://${endpoint.host}:${endpoint.port}`,
      bridgeWs: `ws://${endpoint.host}:${endpoint.port}`,
      helperVersion: EXPECTED_CHATGPT_HELPER_VERSION,
      nonces: {
        totp: totpNonce,
        result: resultNonce,
        event: eventNonce,
        websocket: websocketNonce,
        screenshot: screenshotNonce
      },
      png: onePixelPng
    });

    const resultEventValue = await resultEvent;
    const forgedEventValue = await forgedEvent;
    const screenshot = evidence.screenshot as { body?: { screenshotPath?: string } };
    screenshotPath = screenshot.body?.screenshotPath;
    evidence = {
      ...evidence,
      observedRequests,
      observedUpgrades,
      forgedResultAcceptedByBridge: resultEventValue.status === "login_success",
      forgedExtensionEventAcceptedByBridge: forgedEventValue.state === "password_step"
    };
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => attackerServer.close(() => resolve()));
    await bridge.stop();
    if (screenshotPath) await unlink(screenshotPath).catch(() => undefined);
  }

  console.log("AUD-SEC-001 actual evidence:", JSON.stringify(evidence, null, 2));
  const credential = evidence.credential as { readable?: boolean; body?: Record<string, unknown> };
  const totp = evidence.totp as { readable?: boolean; body?: Record<string, unknown> };
  const websocket = evidence.websocket as { opened?: boolean; body?: Record<string, unknown> };
  const screenshot = evidence.screenshot as { readable?: boolean; status?: number };

  assert.equal(evidence.nonceFromUrl, null, "A bearer credential nonce must not be readable from the web page URL.");
  assert.equal(credential.readable && credential.body?.password === "dummy-password", false, "A web origin must not read username/password.");
  assert.equal(totp.readable && typeof totp.body?.code === "string", false, "A web origin must not read TOTP.");
  assert.equal(evidence.forgedResultAcceptedByBridge, false, "A web origin must not forge a final login result.");
  assert.equal(evidence.forgedExtensionEventAcceptedByBridge, false, "A web origin must not forge extension state.");
  assert.equal(websocket.opened, false, "A web origin must not open the credential WebSocket.");
  assert.equal(websocket.body?.password === "dummy-password", false, "A web-origin WebSocket must not read credentials.");
  assert.equal(screenshot.readable && screenshot.status === 200, false, "A web origin must not upload an artifact.");
});
