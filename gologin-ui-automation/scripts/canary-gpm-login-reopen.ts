// Live GPM lifecycle canary. All auth pages are intercepted local fixtures;
// fixture credentials never reach an external service. Existing profiles stay intact.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { chromium, type Browser } from "playwright";
import { GpmApiClient } from "../src/gpm/apiClient.js";
import { GpmProvider } from "../src/core/browserProviders/gpmProvider.js";
import { ChatGptExtensionBridge } from "../src/core/chatgptExtensionBridge.js";
import { buildGpmCreateBody, loginCreatedGpmProfiles, type GpmCreatedItem } from "../src/core/gpmQuickCreateService.js";

if (process.env.RUN_GPM_REOPEN_CANARY !== "1") throw new Error("Explicit canary opt-in required");
const client = new GpmApiClient({ apiVersion: "v3", port: 19995, timeoutMs: 60000 });
const helper = resolve("extensions/chatgpt-login-helper");
const provider = new GpmProvider(client, "reopen-canary", { helperExtensionPath: helper });
const bridge = new ChatGptExtensionBridge();
const controller = new AbortController();
const name = `lc-${randomUUID().slice(0, 8)}`;
const existingId = process.env.GPM_REOPEN_EXISTING_PROFILE_ID?.trim();
let profileId: string | undefined;
let connected: Browser | undefined;
let running: ReturnType<typeof loginCreatedGpmProfiles> | undefined;
const evidence: Record<string, unknown> = {};
const before = (await client.listProfiles()).map(p => p.id).sort();
const states: string[] = [];
bridge.on("event", e => { states.push(`${e.type}:${e.state ?? ""}:${e.status ?? ""}`); });
const logger = { async write(r: any) { if (["chatgpt:profile_opened", "chatgpt:failed"].includes(r.action)) console.log(r.action); } };
const waitFor = async (condition: () => boolean, label: string, ms = 30000) => {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) await new Promise(r => setTimeout(r, 200));
  assert.ok(condition(), label);
};
const fixture = (path: string) => {
  const style = "<style>body{font:18px Arial;padding:30px}input,button{display:block;margin:20px;padding:12px}</style>";
  if (path.includes("password")) return `${style}<form onsubmit="event.preventDefault();location.href='https://chatgpt.com/canary-success'"><input name="current-password" type="password" autocomplete="current-password"><button type="submit">Continue</button></form>`;
  if (path.includes("success")) return `${style}<button data-testid="accounts-profile-button">Account</button><div id="prompt-textarea" contenteditable="true">Message</div>`;
  return `${style}<form onsubmit="event.preventDefault();location.href='https://auth.openai.com/canary-password'"><input name="email" type="email" autocomplete="email"><button type="submit">Continue</button></form>`;
};
try {
  console.log(existingId ? "Using a stopped existing profile without changing its proxy or startup configuration" : "Creating one isolated GPM canary");
  let profile;
  if (existingId) profile = await client.getProfile(existingId);
  else try {
    profile = await client.createProfile(buildGpmCreateBody({ apiVersion: "v3", name, rawProxy: "127.0.0.1:9", browserVersion: "142.0.7444.163", groupId: "", correlation: name }));
  } catch (error) {
    profile = (await client.listProfiles()).find(p => p.name === name);
    if (!profile) throw error;
  }
  profileId = profile.id;
  const item: GpmCreatedItem = { itemId: name, originalIndex: 0, createConfirmed: true, configurationAccepted: true, fingerprintVerified: "unverified", profile: { provider: "gpm", instanceId: "reopen-canary", profileId, name } };
  let startSettled = false;
  let startupUrl = "";
  const capturingProvider = {
    async updateProfile(id: string, body: Record<string, unknown>, signal?: AbortSignal) {
      startupUrl = String(body.startup_urls);
      // Reuse mode verifies helper/browser lifetime; the separate binding
      // regression tests cover startup persistence without changing user config.
      return existingId ? profile! : await provider.updateProfile(id, body, signal);
    },
    async startProfile(...args: Parameters<typeof provider.startProfile>) {
      try { return await provider.startProfile(...args); }
      finally { startSettled = true; }
    }
  };
  running = loginCreatedGpmProfiles(capturingProvider, [item], [{ username: "fixture@example.invalid", password: "local-fixture-only" }], 1, false, logger as never, controller.signal, { bridge, persistentBridge: true, inputTransport: "dom", startupBaseUrl: "https://auth.openai.com/canary-email" });
  await waitFor(() => startSettled, "bad-proxy start dispatched", 90000);
  const job = [...(bridge as any).jobs.values()][0];
  assert.ok(job && bridge.hasNonce(job.nonce), "job survives unavailable proxy");
  evidence[existingId ? "jobRetained" : "badProxyJobRetained"] = true;
  console.log("Job retained; closing only the test profile before manual-equivalent reopen");
  await client.stopProfile(profileId);
  if (!existingId) await client.updateProfile(profileId, { raw_proxy: "", startup_urls: "about:blank" });
  assert.equal(new URL(startupUrl).searchParams.get("gla_job"), job.nonce);
  for (let reopen = 1; reopen <= 2; reopen++) {
    console.log(`Manual-equivalent reopen ${reopen} without extra helper launch arguments`);
    const runtime = await client.startProfile(profileId);
    connected = await chromium.connectOverCDP(`http://127.0.0.1:${runtime.remote_debugging_port}`);
    const context = connected.contexts()[0]!;
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (["chatgpt.com", "auth.openai.com"].includes(url.hostname)) await route.fulfill({ contentType: "text/html", body: fixture(url.pathname) });
      else await route.abort();
    });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(startupUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector('[data-testid="accounts-profile-button"]', { timeout: 45000 });
    await waitFor(() => states.filter(s => s === "result:logged_in:login_success").length >= reopen, `automatic success on reopen ${reopen}`);
    assert.equal(bridge.hasNonce(job.nonce), true);
    evidence[`reopen${reopen}AutomaticLogin`] = true;
    if (reopen === 1) { await client.stopProfile(profileId); await connected.close(); connected = undefined; }
    else {
      controller.abort(new Error("canary Stop"));
      assert.equal(bridge.hasNonce(job.nonce), false);
      await page.goto(startupUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3000);
      assert.equal(await page.locator('input[type="email"]').inputValue(), "");
      evidence.stopPreventsFill = true;
    }
  }
  await running;
  const after = (await client.listProfiles()).filter(p => existingId || p.id !== profileId).map(p => p.id).sort();
  assert.deepEqual(after, before);
  evidence.existingProfilesPreserved = true;
  console.log("PASS: actual GPM browser, two reopens, fixture auto-login and Stop");
} finally {
  controller.abort();
  await running?.catch(() => undefined);
  if (profileId) await client.stopProfile(profileId).catch(() => undefined);
  await connected?.close().catch(() => undefined);
  await bridge.stop();
  if (profileId && !existingId) await client.deleteProfile(profileId).catch(() => undefined);
  await writeFile(resolve("artifacts/gpm-login-reopen-evidence.json"), JSON.stringify({ ...evidence, states }, null, 2));
}
