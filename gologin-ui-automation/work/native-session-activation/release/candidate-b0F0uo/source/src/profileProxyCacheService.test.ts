import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCachedProfileProxy } from "./core/profileProxyCacheService.js";

const legacy = {
  profile: "US-001",
  country: "US",
  protocol: "socks5" as const,
  host: "legacy.test",
  port: 443,
  maskedProxy: "legacy.test:443:user:***",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastRotated: null
};

test("legacy proxy cache entries migrate to NovProxy provider", () => {
  assert.equal(normalizeCachedProfileProxy(legacy).provider, "novproxy");
});

test("Cliproxy cache entries preserve their provider", () => {
  assert.equal(normalizeCachedProfileProxy({ ...legacy, provider: "cliproxy" }).provider, "cliproxy");
});
