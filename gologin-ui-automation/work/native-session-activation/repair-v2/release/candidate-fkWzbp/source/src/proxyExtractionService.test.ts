import assert from "node:assert/strict";
import test from "node:test";
import {
  extractProxyCredentials,
  resolveProxyExtractionStartingPort
} from "./core/proxyExtractionService.js";
import { DEFAULT_RUNTIME_SETTINGS } from "./core/types.js";

test("standalone Cliproxy extraction fetches one batch and returns copy-ready lines", async () => {
  const calls: Array<{ country: string; port: number; num: number }> = [];
  const result = await extractProxyCredentials(
    { provider: "cliproxy", country: "us", quantity: 2 },
    DEFAULT_RUNTIME_SETTINGS,
    {
      resolveCliproxyKey: async () => ({ key: "clip-key", source: "settings" }),
      proxyPortRangeReserver: async (options) => ({
        id: "test-extractor-reservation",
        provider: options.provider,
        purpose: options.purpose,
        startingPort: 506,
        quantity: options.quantity,
        createdAt: "2026-08-09T00:00:00.000Z"
      }),
      fetchCliproxy: async (options) => {
        calls.push({ country: options.country, port: options.port, num: options.num });
        return [506, 507].map((port) => ({
          host: "clip.test",
          port,
          username: `user-${port}`,
          password: `pass-${port}`
        }));
      }
    }
  );

  assert.deepEqual(calls, [{ country: "US", port: 506, num: 2 }]);
  assert.deepEqual(result.proxies, [
    "clip.test:506:user-506:pass-506",
    "clip.test:507:user-507:pass-507"
  ]);
  assert.equal(result.protocol, "socks5");
  assert.equal(result.startingPort, 506);
});

test("standalone extraction reserves a port range outside every possible Quick Create batch", () => {
  assert.equal(resolveProxyExtractionStartingPort("cliproxy", 443, 200), 506);
  assert.equal(resolveProxyExtractionStartingPort("novproxy", 443, 60), 506);
});

test("standalone extraction also avoids ports cached by existing profiles", () => {
  assert.equal(resolveProxyExtractionStartingPort("cliproxy", 443, 2, [506, 507]), 508);
  assert.equal(resolveProxyExtractionStartingPort("novproxy", 443, 2, [506, 507]), 508);
});

test("standalone extraction enforces provider-specific quantity limits", async () => {
  await assert.rejects(
    () => extractProxyCredentials(
      { provider: "cliproxy", country: "US", quantity: 201 },
      DEFAULT_RUNTIME_SETTINGS
    ),
    /1 to 200/
  );
  await assert.rejects(
    () => extractProxyCredentials(
      { provider: "novproxy", country: "US", quantity: 61 },
      DEFAULT_RUNTIME_SETTINGS
    ),
    /1 to 60/
  );
});

test("standalone Cliproxy extraction never falls back to the NovProxy key", async () => {
  await assert.rejects(
    () => extractProxyCredentials(
      { provider: "cliproxy", country: "US", quantity: 1 },
      { ...DEFAULT_RUNTIME_SETTINGS, novProxy: { ...DEFAULT_RUNTIME_SETTINGS.novProxy, apiKey: "nov-only" } },
      { resolveCliproxyKey: async () => ({ source: "none" }) }
    ),
    /Cliproxy API key is not configured/
  );
});

test("failed Cliproxy extraction releases its pending port reservation", async () => {
  const releasedReservations: string[] = [];
  await assert.rejects(
    () => extractProxyCredentials(
      { provider: "cliproxy", country: "US", quantity: 2 },
      DEFAULT_RUNTIME_SETTINGS,
      {
        resolveCliproxyKey: async () => ({ key: "clip-key", source: "settings" }),
        proxyPortRangeReserver: async (options) => ({
          id: "failed-extractor-reservation",
          provider: options.provider,
          purpose: options.purpose,
          startingPort: 443,
          quantity: options.quantity,
          createdAt: "2026-09-05T00:00:00.000Z"
        }),
        proxyPortRangeReleaser: async (reservationId) => {
          releasedReservations.push(reservationId);
          return true;
        },
        fetchCliproxy: async () => {
          throw new Error("provider unavailable");
        }
      }
    ),
    /provider unavailable/
  );
  assert.deepEqual(releasedReservations, ["failed-extractor-reservation"]);
});
