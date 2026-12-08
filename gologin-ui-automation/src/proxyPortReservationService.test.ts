import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CachedProfileProxy } from "./core/profileProxyCacheService.js";
import {
  assertProxyPortsMatchReservation,
  releaseProxyPortRange,
  reserveProxyPortRange,
  resolveAvailableProxyStartingPort,
  type ProxyPortReservation
} from "./core/proxyPortReservationService.js";

function cachedNovProxyPorts(ports: number[]): Record<string, CachedProfileProxy> {
  return Object.fromEntries(ports.map((port) => [`US-${port}`, {
    profile: `US-${port}`,
    country: "US",
    provider: "novproxy" as const,
    protocol: "socks5" as const,
    host: "gateway.test",
    port,
    maskedProxy: `gateway.test:${port}:user:***`,
    updatedAt: "2026-08-09T00:00:00.000Z",
    lastRotated: null
  }]));
}

test("available provider port range skips every cached port in the requested batch", () => {
  assert.equal(
    resolveAvailableProxyStartingPort(
      "novproxy",
      443,
      12,
      Array.from({ length: 12 }, (_, index) => 446 + index)
    ),
    458
  );
});

test("provider responses must match the reserved port range before profile mutation", () => {
  const reservation = {
    provider: "novproxy" as const,
    startingPort: 458,
    quantity: 2
  };
  assert.doesNotThrow(() => assertProxyPortsMatchReservation([
    { host: "gateway.test", port: 458, username: "user-1", password: "secret-1" },
    { host: "gateway.test", port: 459, username: "user-2", password: "secret-2" }
  ], reservation));
  assert.throws(() => assertProxyPortsMatchReservation([
    { host: "gateway.test", port: 446, username: "user-1", password: "secret-1" },
    { host: "gateway.test", port: 447, username: "user-2", password: "secret-2" }
  ], reservation), /unexpected proxy port/);
});

test("persistent reservations prevent later Quick Create batches from reusing a provider range", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-port-reservations-"));
  const path = join(directory, "reservations.json");
  const cache = cachedNovProxyPorts(Array.from({ length: 12 }, (_, index) => 446 + index));
  const dependencies = {
    path,
    getCachedProfileProxies: async () => cache
  };
  try {
    const first = await reserveProxyPortRange({
      provider: "novproxy",
      configuredStartingPort: 443,
      quantity: 12,
      purpose: "quick-create"
    }, dependencies);
    const second = await reserveProxyPortRange({
      provider: "novproxy",
      configuredStartingPort: 443,
      quantity: 6,
      purpose: "quick-create"
    }, dependencies);

    assert.equal(first.startingPort, 458);
    assert.equal(second.startingPort, 470);
    const persisted = await readFile(path, "utf8");
    assert.doesNotMatch(persisted, /password|credential|api.?key/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent extractor and Quick Create reservations cannot receive overlapping ports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-concurrent-port-reservations-"));
  const path = join(directory, "reservations.json");
  const cache = cachedNovProxyPorts(Array.from({ length: 12 }, (_, index) => 446 + index));
  const dependencies = {
    path,
    getCachedProfileProxies: async () => cache
  };
  try {
    const reservations = await Promise.all([
      reserveProxyPortRange({
        provider: "novproxy",
        configuredStartingPort: 443,
        quantity: 6,
        purpose: "quick-create"
      }, dependencies),
      reserveProxyPortRange({
        provider: "novproxy",
        configuredStartingPort: 443,
        quantity: 6,
        purpose: "proxy-extractor"
      }, dependencies)
    ]);
    const starts = reservations.map((reservation) => reservation.startingPort).sort((a, b) => a - b);
    assert.deepEqual(starts, [458, 464]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("NovProxy and Cliproxy reserve independent numeric port spaces", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-provider-port-reservations-"));
  const path = join(directory, "reservations.json");
  const dependencies = {
    path,
    getCachedProfileProxies: async () => ({})
  };
  try {
    const novproxy = await reserveProxyPortRange({
      provider: "novproxy",
      configuredStartingPort: 443,
      quantity: 3,
      purpose: "quick-create"
    }, dependencies);
    const cliproxy = await reserveProxyPortRange({
      provider: "cliproxy",
      configuredStartingPort: 443,
      quantity: 3,
      purpose: "quick-create"
    }, dependencies);

    assert.equal(novproxy.startingPort, 446);
    assert.equal(cliproxy.startingPort, 446);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("stale Cliproxy reservations no longer exhaust the provider port range", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-stale-cliproxy-reservations-"));
  const path = join(directory, "reservations.json");
  await writeFile(path, JSON.stringify({
    version: 1,
    reservations: [{
      id: "stale-cliproxy-reservation",
      provider: "cliproxy",
      purpose: "quick-create",
      startingPort: 443,
      quantity: 2,
      createdAt: "2026-01-01T00:00:00.000Z"
    }]
  }), "utf8");
  try {
    const reservation = await reserveProxyPortRange({
      provider: "cliproxy",
      configuredStartingPort: 443,
      quantity: 2,
      purpose: "quick-create"
    }, {
      path,
      getCachedProfileProxies: async () => ({})
    });

    assert.equal(reservation.startingPort, 443);
    const persisted = JSON.parse(await readFile(path, "utf8")) as { reservations: ProxyPortReservation[] };
    assert.equal(persisted.reservations.some((item) => item.id === "stale-cliproxy-reservation"), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a released Cliproxy reservation can be allocated again immediately", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-release-cliproxy-reservation-"));
  const path = join(directory, "reservations.json");
  const dependencies = {
    path,
    getCachedProfileProxies: async () => ({})
  };
  try {
    const first = await reserveProxyPortRange({
      provider: "cliproxy",
      configuredStartingPort: 443,
      quantity: 2,
      purpose: "quick-create"
    }, dependencies);
    assert.equal(await releaseProxyPortRange(first.id, { path }), true);
    const second = await reserveProxyPortRange({
      provider: "cliproxy",
      configuredStartingPort: 443,
      quantity: 2,
      purpose: "quick-create"
    }, dependencies);

    assert.equal(second.startingPort, 443);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
