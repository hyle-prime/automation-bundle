import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { ChatGptExtensionBridge, chatGptStartupUrl } from "../src/core/chatgptExtensionBridge.js";

// Isolated browser, auth file and dummy forms. No production bridge state or
// user profiles are read or changed; every browser request is intercepted.
const scratch = await mkdtemp(join(tmpdir(), "gla-native-login-"));
const cache = join(process.env.LOCALAPPDATA!, "ms-playwright");
const executablePath = (await readdir(cache)).filter(name => /^chromium-\d+$/.test(name)).sort().reverse()
  .map(name => join(cache, name, "chrome-win64", "chrome.exe")).find(existsSync);
if (!executablePath) throw new Error("Installed extension-capable Chromium is required");
const authPath = join(scratch, "auth.json");
const bridge = new ChatGptExtensionBridge({ portRange: [0], nativeAuthStatePath: authPath,
  registrationWindowActivation: async () => ({ status: "unsupported", elapsedMs: 0 }) });
const endpoint = await bridge.start();
const nonce = bridge.registerJob({ profileName: "local-native-fixture", browserProvider: "gologin", loginUntilStopped: true,
  account: { username: "fixture@example.invalid", password: "fixture-password", totpSecret: "JBSWY3DPEHPK3PXP" } });
bridge.releaseHold(nonce);
const metrics: unknown[] = [];
const results: string[] = [];
const events: unknown[] = [];
bridge.on("event", event => {
  if (event.notes === "validation_hold_launch_ready") { bridge.releaseLaunchHold(nonce); bridge.releaseHold(nonce); }
  events.push({ type: event.type, state: event.state, notes: event.notes, helperVersion: event.helperVersion });
  if (event.type === "input_telemetry") metrics.push(event.inputTelemetry);
  if (event.type === "result") results.push(String(event.status));
});
let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
try {
  context = await chromium.launchPersistentContext(join(scratch, "browser"), { headless: true, executablePath,
    env: { ...process.env, GLA_CHATGPT_BRIDGE_AUTH_PATH: authPath },
    args: [`--disable-extensions-except=${resolve("extensions/chatgpt-login-helper")}`, `--load-extension=${resolve("extensions/chatgpt-login-helper")}`] });
  const page = await context.newPage();
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15_000 });
  console.log("nativeProbe", await worker.evaluate('nativeBridgeTransport.request("/extension-event",{type:"presence_no_nonce"})'));
  const submits: string[] = [];
  await page.exposeFunction("fixtureSubmit", (kind: string, value: string) => {
    assert.equal(value, kind === "email" ? "fixture@example.invalid" : "fixture-password");
    submits.push(kind);
  });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    const step = url.pathname.includes("password") ? "password" : url.pathname.includes("success") ? "success" : "email";
    const body = step === "success" ? '<button data-testid="accounts-profile-button">Account</button><div contenteditable="true" id="prompt-textarea"></div>'
      : `<form onsubmit="event.preventDefault();fixtureSubmit('${step}',this.querySelector('input').value).then(()=>setTimeout(()=>location.href='https://${step === "email" ? "auth.openai.com/local-password" : "chatgpt.com/local-success"}',200))"><input type="${step === "email" ? "email" : "password"}" name="${step === "email" ? "email" : "current-password"}"><button type="submit">Continue</button></form>`;
    await route.fulfill({ contentType: "text/html", body: '<style>input,button{display:block;height:40px;margin:10px}</style>' + body });
  });
  const started = Date.now();
  await page.goto(chatGptStartupUrl(nonce, endpoint.port, "https://auth.openai.com/local-email", "browser"));
  try {
    await page.waitForFunction(() => document.getElementById("gla-chatgpt-helper-marker")?.textContent?.includes("logged_in"), undefined, { timeout: 45_000 });
  } catch (error) {
    console.log(JSON.stringify({ marker: await page.locator("#gla-chatgpt-helper-marker").textContent().catch(() => null), events: events.slice(-8), submits }));
    throw error;
  }
  const deadline = Date.now() + 5000;
  while (!results.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(submits, ["email", "password"]);
  assert.deepEqual(results, ["login_success"]);
  const evidence = { fixtureOnly: true, actualNativeMessaging: true, realNetworkRequests: 0,
    elapsedMs: Date.now() - started, submits, results, inputTelemetry: metrics };
  await writeFile(resolve("artifacts/native-login-pipeline-canary.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally { await context?.close(); await bridge.stop(); }
