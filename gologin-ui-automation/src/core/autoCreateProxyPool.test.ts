import { DEFAULT_AUTO_CREATE_SETTINGS, normalizeAutoCreateSettings } from "./autoCreateTypes.js";
import test from "node:test";
import assert from "node:assert/strict";
import { AutoCreateProxyPool } from "./autoCreateProxyPool.js";

test("proxy pool revalidates unused candidates and never shares active endpoints", async () => {
  let fetches = 0;
  const rounds = new Map<string, number[]>([
    ["1.1.1.1:1001", [20, 5000]],
    ["2.2.2.2:1002", [40, 15]],
    ["3.3.3.3:1003", [60, 25]]
  ]);
  const pool = new AutoCreateProxyPool({
    async fetchCandidates(quantity) {
      fetches += 1;
      assert.equal(quantity, 20);
      return [...rounds.keys()];
    },
    async probe(endpoint) { return rounds.get(endpoint)?.shift() ?? null; },
    now: () => new Date("2026-01-01T00:00:00.000Z")
  });
  const first = await pool.acquire();
  assert.equal(first.endpoint, "1.1.1.1:1001");
  const second = await pool.acquire();
  assert.equal(second.endpoint, "2.2.2.2:1002");
  assert.notEqual(first.endpoint, second.endpoint);
  assert.equal(fetches, 1);
  assert.deepEqual(pool.activeEndpoints.sort(), ["1.1.1.1:1001", "2.2.2.2:1002"]);
});

test("proxy pool refills after all current candidates fail", async () => {
  let fetches = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() {
      fetches += 1;
      return fetches === 1 ? ["1.1.1.1:1001"] : ["2.2.2.2:1002"];
    },
    async probe(endpoint) { return endpoint.startsWith("2.") ? 100 : null; }
  });
  assert.equal((await pool.acquire()).endpoint, "2.2.2.2:1002");
  assert.equal(fetches, 2);
});

test("proxy acquisition honors cancellation", async () => {
  const controller = new AbortController();
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { controller.abort(new Error("stopped")); return ["1.1.1.1:1001"]; },
    async probe() { return 1; }
  });
  await assert.rejects(pool.acquire(controller.signal), /stopped/);
});

test("runtime settings configure actual fetch quantity protocol and latency threshold", async () => {
  let requested = 0;
  let observedProtocol = "";
  const pool = new AutoCreateProxyPool({
    async fetchCandidates(quantity) { requested = quantity; return ["1.1.1.1:1001", "2.2.2.2:1002"]; },
    async probe(endpoint, protocol) { observedProtocol = protocol; return endpoint.startsWith("1.") ? 501 : 499; }
  });
  pool.configure({ batchSize: 17, protocol: "http", maxLatencyMs: 500 });
  assert.equal((await pool.acquire()).endpoint, "2.2.2.2:1002");
  assert.equal(requested, 17);
  assert.equal(observedProtocol, "http");
});

test("proxy source configuration reaches the provider adapter and is retained on acquisition", async () => {
  let source = "", apiUrl = "", protocol = "";
  const pool = new AutoCreateProxyPool({
    async fetchCandidates(_quantity, _signal, options) {
      source = options?.source ?? ""; apiUrl = options?.trustSourceApiUrl ?? "";
      protocol = options?.protocol ?? "";
      return [{ endpoint: "4.4.4.4:1004", provider: "trustsource" }];
    },
    async probe() { return 10; }
  });
  pool.configure({ source: "trustsource", trustSourceApiUrl: "http://approved.invalid", protocol: "socks5" });
  const acquired = await pool.acquire();
  assert.equal(source, "trustsource");
  assert.equal(apiUrl, "http://approved.invalid");
  assert.equal(protocol, "socks5");
  assert.equal(acquired.provider, "trustsource");
});

test("restored active endpoints remain reserved after a new pool instance", async () => {
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["1.1.1.1:1001", "2.2.2.2:1002"]; },
    async probe(endpoint) { return endpoint.startsWith("1.") ? 1 : 2; }
  });
  pool.reserve("1.1.1.1:1001");
  assert.equal((await pool.acquire()).endpoint, "2.2.2.2:1002");
});

test("nine concurrent acquisitions share one measured Top-N batch and receive unique endpoints", async () => {
  let fetches = 0, probes = 0;
  const endpoints = Array.from({ length: 9 }, (_, index) => `10.0.0.${index + 1}:${1000 + index}`);
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { fetches += 1; return endpoints; },
    async probe(endpoint) { probes += 1; return Number(endpoint.split(":")[1]); }
  });
  const acquired = await Promise.all(Array.from({ length: 9 }, () => pool.acquire()));
  assert.equal(fetches, 1);
  assert.equal(probes, 9, "each Top-N candidate is measured once for the fill burst");
  assert.equal(new Set(acquired.map((item) => item.endpoint)).size, 9);
});

test("an endpoint is issued at most once during one batch even after release", async () => {
  let fetches = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() {
      fetches += 1;
      return fetches === 1 ? ["1.1.1.1:1001", "2.2.2.2:1002"]
        : ["1.1.1.1:1001", "3.3.3.3:1003"];
    },
    async probe(endpoint) { return Number(endpoint.split(".")[0]); }
  });
  pool.beginBatch();
  const first = await pool.acquire();
  assert.equal(first.endpoint, "1.1.1.1:1001");
  pool.release(first.endpoint, true);
  const second = await pool.acquire();
  assert.equal(second.endpoint, "2.2.2.2:1002");
  pool.release(second.endpoint, false);
  const third = await pool.acquire();
  assert.equal(third.endpoint, "3.3.3.3:1003");
  assert.deepEqual(pool.usedEndpoints.sort(), ["1.1.1.1:1001", "2.2.2.2:1002", "3.3.3.3:1003"]);
});

test("a new batch clears proxy history and may use the endpoint again", async () => {
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() { return ["1.1.1.1:1001"]; }, async probe() { return 1; }
  });
  pool.beginBatch();
  const first = await pool.acquire();
  pool.release(first.endpoint, true);
  pool.beginBatch();
  assert.equal((await pool.acquire()).endpoint, first.endpoint);
});

test("a refill containing only previously used endpoints is skipped", async () => {
  let fetches = 0;
  const pool = new AutoCreateProxyPool({
    async fetchCandidates() {
      fetches += 1;
      if (fetches <= 2) return ["1.1.1.1:1001"];
      return ["2.2.2.2:1002"];
    },
    async probe() { return 1; }
  });
  pool.beginBatch();
  const first = await pool.acquire();
  pool.release(first.endpoint, true);
  const second = await pool.acquire();
  assert.equal(second.endpoint, "2.2.2.2:1002");
  assert.equal(fetches, 3);
});

test("Auto Create defaults to 20 probes and preserves explicit batch settings", () => {
  assert.equal(DEFAULT_AUTO_CREATE_SETTINGS.proxyBatchSize, 20);
  assert.equal(normalizeAutoCreateSettings().proxyBatchSize, 20);
  assert.equal(normalizeAutoCreateSettings({proxyBatchSize: 0}).proxyBatchSize, 20);
  assert.equal(normalizeAutoCreateSettings({proxyBatchSize: 7}).proxyBatchSize, 7);
  assert.equal(new URL(normalizeAutoCreateSettings().trustSourceApiUrl).searchParams.get("count"), "20");
});
