import assert from "node:assert/strict";
import test from "node:test";
import type { Page, Locator } from "playwright";
import type { Logger } from "./utils/logger.js";
import { normalizeSavedProxyProtocol, verifyProxyOnOpenPage } from "./gologin/proxySettings.js";

const profile = { name: "fixture", tags: [], advanced: {}, proxy: {
  type: "socks5" as const, host: "127.0.0.1", port: 1080, username: "fixture", password: "fixture-password"
} };
function fixture(protocol = "socks5", password = profile.proxy.password, ready = true) {
  let hydrated = false;
  let proxyModeClicks = 0;
  const records: unknown[] = [];
  const control = (value = "", isTab = false): Locator => {
    const loc = { first: () => loc, or: () => loc, count: async () => 1, nth: () => loc,
      locator: () => control(protocol), getAttribute: async () => value,
      isVisible: async () => true,
      click: async () => { if (!isTab) proxyModeClicks++; },
      inputValue: async () => value,
      innerText: async () => `Proxy: ${hydrated ? protocol : "http"}`
    } as unknown as Locator;
    return loc;
  };
  const values = new Map([
    ["IP Address", profile.proxy.host], ["port", String(profile.proxy.port)],
    ["Proxy Username", profile.proxy.username], ["Proxy Password", password]
  ]);
  const page = {
    getByRole: () => control("", true), getByText: () => control(),
    getByPlaceholder: (name: string) => control(values.get(name)),
    locator: () => control(),
    waitForFunction: async () => { if (!ready) throw new Error("not ready"); hydrated = true; }
  } as unknown as Page;
  return { page, records, modeClicks: () => proxyModeClicks,
    logger: { write: async (record: unknown) => { records.push(record); } } as unknown as Logger };
}
test("saved proxy readback waits past default HTTP and never selects a proxy mode", async () => {
  const f = fixture();
  assert.equal(await verifyProxyOnOpenPage(f.page, profile, f.logger), "success");
  assert.equal(f.modeClicks(), 0);
});
test("a hydrated protocol mismatch still fails required readback", async () => {
  const f = fixture("http");
  assert.equal(await verifyProxyOnOpenPage(f.page, profile, f.logger), "failed");
});
test("a saved proxy password mismatch participates in the combined result", async () => {
  const f = fixture("socks5", "different-password");
  assert.equal(await verifyProxyOnOpenPage(f.page, profile, f.logger), "failed");
  assert.ok(!JSON.stringify(f.records).includes("different-password"));
});
test("unhydrated proxy controls stay unknown without changing mode", async () => {
  const f = fixture("socks5", profile.proxy.password, false);
  assert.equal(await verifyProxyOnOpenPage(f.page, profile, f.logger), "unknown");
  assert.equal(f.modeClicks(), 0);
});
test("saved protocol labels normalize explicitly while Auto remains Auto", () => {
  assert.equal(normalizeSavedProxyProtocol("Socks 5 Proxy"), "socks5");
  assert.equal(normalizeSavedProxyProtocol("HTTP Proxy"), "http");
  assert.equal(normalizeSavedProxyProtocol("Auto"), "auto");
  assert.equal(normalizeSavedProxyProtocol("unrecognized"), null);
});
