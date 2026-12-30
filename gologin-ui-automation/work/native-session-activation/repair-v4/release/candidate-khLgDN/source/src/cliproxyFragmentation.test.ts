import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fetchReservedCliproxyCredentials } from "./core/cliproxyAllocationService.js";
import { reserveProxyPortRange, reservedProxyPorts, resolveAvailableCliproxyPorts } from "./core/proxyPortReservationService.js";
import type { CachedProfileProxy } from "./core/profileProxyCacheService.js";
import { extractProxyCredentials } from "./core/proxyExtractionService.js";
import { DEFAULT_RUNTIME_SETTINGS } from "./core/types.js";

const occupied = Array.from({ length: 2558 }, (_, i) => i + 443).filter(p => p % 3 === 0);
const cache: Record<string, CachedProfileProxy> = Object.fromEntries(occupied.map(port => [String(port), {
  profile: `TH-${port}`, country: "TH", provider: "cliproxy", protocol: "socks5", host: "fixture.test",
  port, maskedProxy: "***", updatedAt: new Date().toISOString(), lastRotated: null
}]));

test("16 proxies fit fragmented free space without crossing occupied or unsafe ports", () => {
  const ports = resolveAvailableCliproxyPorts(443, 16, occupied);
  assert.equal(ports.length, 16);
  assert.equal(new Set(ports).size, 16);
  assert.ok(ports.every(port => !occupied.includes(port) && port !== 445));
  assert.throws(() => resolveAvailableCliproxyPorts(443, 16,
    Array.from({ length: 2558 }, (_, i) => i + 443).filter(p => p !== 500)), /only 1 unused ports/);
});

test("concurrent fragmented reservations persist exact disjoint ports and migrate v1 safely", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gla-fragmented-"));
  const path = join(dir, "reservations.json");
  try {
    const options = { provider: "cliproxy" as const, configuredStartingPort: 443, quantity: 16, purpose: "quick-create" as const };
    const dependencies = { path, getCachedProfileProxies: async () => cache };
    const [a, b] = await Promise.all([reserveProxyPortRange(options, dependencies), reserveProxyPortRange(options, dependencies)]);
    const first = reservedProxyPorts(a), second = reservedProxyPorts(b);
    assert.equal(first.length, 16);
    assert.equal(second.length, 16);
    assert.ok(second.every(port => !first.includes(port) && !occupied.includes(port)));
    const state = JSON.parse(await readFile(path, "utf8"));
    assert.equal(state.version, 2, "old binaries must reject the new non-contiguous schema");
    assert.deepEqual(state.reservations.map((r: { ports: number[] }) => r.ports).flat().sort((a: number, b: number) => a - b), [...first, ...second].sort((a, b) => a - b));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("fragmented fetch requests only reserved ranges and validates each response before continuing", async () => {
  const reservation = { id: "fixture", provider: "cliproxy" as const, purpose: "quick-create" as const,
    startingPort: 500, quantity: 4, ports: [500, 501, 600, 601], createdAt: new Date().toISOString() };
  const calls: Array<{ port: number; num: number }> = [];
  const proxies = await fetchReservedCliproxyCredentials(reservation, "fixture-key", "TH", async options => {
    calls.push({ port: options.port, num: options.num });
    return Array.from({ length: options.num }, (_, index) => ({ host: "fixture.test", port: options.port + index, username: "u", password: "p" }));
  });
  assert.deepEqual(calls, [{ port: 500, num: 2 }, { port: 600, num: 2 }]);
  assert.deepEqual(proxies.map(p => p.port), reservation.ports);
  let count = 0;
  await assert.rejects(fetchReservedCliproxyCredentials(reservation, "fixture", "TH", async () => {
    count++;
    return [{ host: "fixture.test", port: 500, username: "u", password: "p" }];
  }), /returned 1 proxies, but 2 were requested/);
  assert.equal(count, 1);
});

test("failure in a later fragmented range releases the whole unassigned reservation", async () => {
  const released: string[] = [];
  await assert.rejects(extractProxyCredentials({ provider: "cliproxy", country: "TH", quantity: 2 }, DEFAULT_RUNTIME_SETTINGS, {
    resolveCliproxyKey: async () => ({ key: "fixture", source: "settings" }),
    proxyPortRangeReserver: async () => ({ id: "fragmented", provider: "cliproxy", purpose: "proxy-extractor", startingPort: 500, quantity: 2, ports: [500, 600], createdAt: new Date().toISOString() }),
    proxyPortRangeReleaser: async id => { released.push(id); return true; },
    fetchCliproxy: async options => {
      if (options.port === 600) throw new Error("provider unavailable");
      return [{ host: "fixture.test", port: 500, username: "u", password: "p" }];
    }
  }), /provider unavailable/);
  assert.deepEqual(released, ["fragmented"]);
});

test("100 consecutive batches reuse 16 stopped ports without touching running or unknown assignments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gla-recycle-"));
  const path = join(dir, "reservations.json");
  const workingCache: Record<string, CachedProfileProxy> = {};
  const entry = (profile: string, port: number): CachedProfileProxy => ({
    profile, port, provider: "cliproxy", country: "TH", protocol: "socks5", host: "fixture.test",
    maskedProxy: "***", updatedAt: new Date().toISOString(), lastRotated: null
  });
  // All provider ports are occupied; only this exact stopped pool may be reused.
  for (let port = 443; port <= 3000; port++) workingCache[`protected-${port}`] = entry(`protected-${port}`, port);
  let stopped: string[] = [];
  for (let port = 500; port < 516; port++) stopped.push(`protected-${port}`);
  try {
    for (let round = 0; round < 100; round++) {
      const result = await reserveProxyPortRange({ provider: "cliproxy", configuredStartingPort: 443,
        quantity: 16, purpose: "quick-create", recycleEvidence: {
          observedAt: Date.now(), stoppedProfiles: stopped, protectedPorts: [499, 516]
        } }, { path, getCachedProfileProxies: async () => workingCache });
      assert.deepEqual(reservedProxyPorts(result), Array.from({ length: 16 }, (_, i) => 500 + i));
      stopped = reservedProxyPorts(result).map(port => {
        const name = `round-${round}-${port}`;
        workingCache[name] = entry(name, port);
        return name;
      });
    }
    assert.equal(JSON.parse(await readFile(path, "utf8")).version, 3);
    await assert.rejects(reserveProxyPortRange({ provider: "cliproxy", configuredStartingPort: 443,
      quantity: 16, purpose: "quick-create", recycleEvidence: {
        observedAt: Date.now(), stoppedProfiles: stopped, protectedPorts: [500]
      } }, { path, getCachedProfileProxies: async () => workingCache }), /only 15 unused ports/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a concurrent pending reservation and stale evidence cannot recycle the same stopped ports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gla-recycle-race-"));
  const path = join(dir, "reservations.json");
  const workingCache = Object.fromEntries(Array.from({ length: 2558 }, (_, i) => {
    const port = i + 443, profile = `p-${port}`;
    return [profile, { profile, port, provider: "cliproxy" as const, country: "TH", protocol: "socks5" as const,
      host: "fixture.test", maskedProxy: "***", updatedAt: "2026-01-01T00:00:00.000Z", lastRotated: null }];
  }));
  const options = { provider: "cliproxy" as const, configuredStartingPort: 443, quantity: 16,
    purpose: "quick-create" as const, recycleEvidence: { observedAt: Date.now(),
      stoppedProfiles: Array.from({ length: 16 }, (_, i) => `p-${500 + i}`), protectedPorts: [] } };
  try {
    const results = await Promise.allSettled([0, 1].map(() => reserveProxyPortRange(options, { path, getCachedProfileProxies: async () => workingCache })));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    await assert.rejects(reserveProxyPortRange({ ...options, recycleEvidence: { ...options.recycleEvidence, observedAt: Date.now() - 20000 } },
      { path, getCachedProfileProxies: async () => workingCache }), /unused ports/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
