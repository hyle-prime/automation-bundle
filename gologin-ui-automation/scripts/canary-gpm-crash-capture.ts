import { chromium } from "playwright";
import { resolve } from "node:path";
import { writeFile, readdir } from "node:fs/promises";
import { connect } from "node:net";
import { GpmApiClient } from "../src/gpm/apiClient.js";
import { buildGpmCreateBody } from "../src/core/gpmQuickCreateService.js";

if (process.env.RUN_GPM_CRASH_CANARY !== "1") throw new Error("Explicit canary opt-in required");
if (process.env.GPM_CANARY_LOGIN_FIXTURE === "1") {
  const occupied = await new Promise<boolean>(r => {
    const socket = connect({ host: "127.0.0.1", port: 38476 });
    socket.once("connect", () => { socket.destroy(); r(true); });
    socket.once("error", () => { socket.destroy(); r(false); });
  });
  if (occupied) throw new Error("Operator still owns the native bridge; stop its batch before the fixture canary.");
}
const client = new GpmApiClient({ apiVersion: "v3", port: 19995, timeoutMs: 30_000 });
const proxySource = process.env.GPM_CANARY_PROXY_PROFILE ? (await client.listProfiles()).find(p => p.name === process.env.GPM_CANARY_PROXY_PROFILE) : undefined;
if (process.env.GPM_CANARY_PROXY_PROFILE && !proxySource?.raw_proxy) throw new Error("Requested existing canary proxy source is unavailable");
const profile = await client.createProfile({ ...buildGpmCreateBody({ apiVersion: "v3", name: `operator-capture-canary-${Date.now()}`, rawProxy: proxySource?.raw_proxy ?? "", browserVersion: "142.0.7444.163", groupId: "", correlation: "capture-canary", gpmProfile: { os: "macos" } }), startup_urls: "about:blank" });
const evidence: Record<string, unknown> = { profileId: profile.id, os: "macos", baselineAt: new Date().toISOString() };
let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
const dumps = resolve(process.env.LOCALAPPDATA!, "CrashDumps");
const before = new Set(await readdir(dumps));
try {
  const runtime = await client.startProfile(profile.id, undefined, { helperExtensionPath: resolve("extensions/chatgpt-login-helper"), languageCode: "th-TH" });
  const endpoint = `http://127.0.0.1:${runtime.remote_debugging_port}`;
  const deadline = Date.now() + 30_000;
  while (true) { try { await fetch(`${endpoint}/json/version`).then(r => r.json()); break; } catch (error) { if (Date.now() > deadline) throw error; await new Promise(r => setTimeout(r, 100)); } }
  if (process.env.GPM_CANARY_LOGIN_FIXTURE === "1") {
    process.env.RUN_GPM_HELPER_CANARY = "1";
    process.env.GPM_CANARY_CDP_PORT = String(runtime.remote_debugging_port);
    process.env.GPM_CANARY_STALL = "1";
    await import("./canary-gpm-login-helper.js");
    evidence.stallThenLoginFixturePassed = true;
    evidence.newCrashDumps = (await readdir(dumps)).filter(name => !before.has(name) && name.startsWith("chrome.exe."));
  } else {
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0]!;
  const page = context.pages()[0]!;
  if (process.env.GPM_CANARY_LIVE_SHELL !== "1") await page.route("https://chatgpt.com/**", route => route.fulfill({ contentType: "text/html", body: '<button>Log in</button><div contenteditable="true"></div>' }));
  await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
  if (process.env.GPM_CANARY_LIVE_SHELL === "1") await page.locator("body").waitFor({ timeout: 30_000 });
  const worker = context.serviceWorkers().find(w => w.url().includes("service_worker")) || await context.waitForEvent("serviceworker", { timeout: 10_000 });
  evidence.captureStartedAt = new Date().toISOString();
  try {
    evidence.result = await worker.evaluate(async () => {
      const state = globalThis as unknown as { chrome: { tabs: { query: (q: object, cb: (tabs: { id: number }[]) => void) => void }; storage: { session: { set: (v: object) => Promise<void> } } }; GlaTrustedInput: { capturePublicLoginShell: (p: object, s: object, a: () => Promise<object>) => Promise<Record<string, unknown>> } };
      const tabs = await new Promise<{ id: number }[]>(r => state.chrome.tabs.query({}, r));
      await state.chrome.storage.session.set({ gla_chatgpt_helper_input_transport: "dom" });
      const result = await state.GlaTrustedInput.capturePublicLoginShell({ nonce: "canary-only", domain: "chatgpt.com" }, { frameId: 0, tab: tabs[0] }, async () => ({ ok: true }));
      return { ok: result.ok, reason: result.reason };
    });
  } catch { evidence.captureChannelLost = true; }
  // Observe asynchronously reported crashes without sending more protocol input.
  await new Promise(r => setTimeout(r, 5_000));
  evidence.browserConnectedAfterCapture = browser.isConnected();
  evidence.newCrashDumps = (await readdir(dumps)).filter(name => !before.has(name) && name.startsWith("chrome.exe."));
  }
} finally {
  await browser?.close().catch(() => {});
  await client.stopProfile(profile.id).catch(() => {});
  await client.deleteProfile(profile.id);
  evidence.cleanedOwnedProfile = true;
  await writeFile(resolve("artifacts/gpm-crash-capture-evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
}
