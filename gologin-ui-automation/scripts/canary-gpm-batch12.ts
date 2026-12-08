import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { GpmApiClient } from "../src/gpm/apiClient.js";
import { runGpmQuickCreate } from "../src/core/gpmQuickCreateService.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/core/types.js";
import { Logger } from "../src/utils/logger.js";

if (process.env.RUN_GPM_BATCH12_CANARY !== "1") throw new Error("Explicit opt-in required");
const client = new GpmApiClient({ apiVersion: "v3", port: 19995 });
const before = await client.listProfiles();
assert.ok(before.length === 0 || (before.length === 1 && before[0]!.id === "e3f39766-2649-4206-b61a-43688d2c5524"), "Only the owned initial canary may be deleted by this test");
const settings = { ...DEFAULT_RUNTIME_SETTINGS, browserProvider: "gpm" as const, gpm: { ...DEFAULT_RUNTIME_SETTINGS.gpm, apiVersion: "v3" as const, port: 19995, browserVersion: "142.0.7444.163" } };
const logger = new Logger("gpm-batch12-canary", "artifacts");
const ids: string[] = [];
const evidence: Record<string, unknown> = {};
const connectReady = async (port: number) => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (response.ok && (await response.json() as { webSocketDebuggerUrl?: string }).webSocketDebuggerUrl) {
        return await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      }
    } catch { /* API acknowledgement can precede the browser debug server. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("GPM debug endpoint did not become ready after start");
};
try {
  const started = Date.now();
  const result = await runGpmQuickCreate(12, settings, logger, undefined, { proxyMode: "direct", browserProvider: "gpm" }, "gpm-batch12-canary");
  for (const outcome of result.outcomes) if (typeof outcome.profileId === "string") ids.push(outcome.profileId);
  evidence.createElapsedMs = Date.now() - started;
  evidence.created = result.created;
  assert.equal(result.created, 12);
  const profiles = await client.listProfiles();
  assert.equal(profiles.length, 12);
  assert.deepEqual(new Set(profiles.map(p => p.id)), new Set(ids));
  for (const id of ids) await client.updateProfile(id, { startup_urls: "about:blank" });
  let next = 0;
  const opened: Array<{ id: string; port?: number }> = [];
  const launchStarted = Date.now();
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++]!;
      const runtime = await client.startProfile(id, undefined, { windowSize: { width: 550, height: 460 } });
      const browser = await connectReady(runtime.remote_debugging_port!);
      assert.ok(browser.contexts()[0]!.pages().length > 0, "Real browser page must exist");
      opened.push({ id, port: runtime.remote_debugging_port });
      await browser.close();
      console.log(`Browser verified ${opened.length}/12`);
    }
  };
  const launches = await Promise.allSettled([worker(), worker()]);
  for (const launch of launches) if (launch.status === "rejected") throw launch.reason;
  evidence.openElapsedMs = Date.now() - launchStarted;
  evidence.opened = opened.length;
  assert.equal(opened.length, 12);
  // Reconnect all twelve endpoints after every start, proving earlier browsers
  // survived rather than only counting successful start responses.
  for (const runtime of opened) {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${runtime.port}`);
    assert.ok(browser.contexts()[0]!.pages().length > 0);
    await browser.close();
  }
  evidence.allTwelveAliveTogether = true;
  console.log("PASS: 12 created, 12 opened, all 12 browser endpoints alive together");
} finally {
  // These IDs were created by this canary; no user profiles are targeted.
  for (const id of ids) {
    await client.stopProfile(id).catch(() => undefined);
    await client.deleteProfile(id).catch(() => undefined);
  }
  evidence.remainingProfiles = (await client.listProfiles()).length;
  await writeFile("artifacts/gpm-batch12-live-evidence.json", JSON.stringify(evidence, null, 2));
}
