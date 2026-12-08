import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseCountryFromProfileName } from "./core/countries.js";
import {
  assertSafeNovProxyCredentials,
  buildNovProxyUrl,
  maskApiKey,
  maskProxy,
  parseNovProxyResponse,
  redactNovProxyUrl,
  resolveSafeNovProxyStartingPort,
  resolveNovProxyKey
} from "./core/novProxyService.js";

test("parses NovProxy response lines", () => {
  assert.deepEqual(parseNovProxyResponse("host.test:443:user:pass\n1.2.3.4:8000:u:p", 2), [
    { host: "host.test", port: 443, username: "user", password: "pass" },
    { host: "1.2.3.4", port: 8000, username: "u", password: "p" }
  ]);
});

test("parses NovProxy auth-first response lines", () => {
  assert.deepEqual(parseNovProxyResponse("user:pass@host.test:443", 1), [
    { host: "host.test", port: 443, username: "user", password: "pass" }
  ]);
});

test("rejects malformed NovProxy response lines", () => {
  assert.throws(() => parseNovProxyResponse("host:443:user", 1), /malformed/);
  assert.throws(() => parseNovProxyResponse("host:not-a-port:user:pass", 1), /invalid/);
  assert.throws(() => parseNovProxyResponse("user:pass@host.test:not-a-port", 1), /malformed/);
});

test("rejects when NovProxy returns fewer proxies than requested", () => {
  assert.throws(
    () => parseNovProxyResponse("host.test:443:user:pass", 2),
    /returned 1 proxies/
  );
});

test("masks proxy password and API key", () => {
  assert.equal(maskProxy({ host: "host.test", port: 443, username: "user", password: "secret" }), "host.test:443:user:***");
  assert.equal(maskApiKey("real-secret-key"), "********");
});

test("builds NovProxy URL and redacts key for logs", () => {
  const url = buildNovProxyUrl({
    key: "real-secret-key",
    country: "US",
    state: "Random",
    city: "Random",
    port: 443,
    protocol: "socks5",
    num: 3
  });
  assert.equal(url.searchParams.get("country"), "US");
  assert.equal(url.searchParams.get("num"), "3");
  assert.equal(url.searchParams.has("state"), false);
  assert.equal(url.searchParams.has("city"), false);
  assert.match(url.toString(), /real-secret-key/);
  assert.doesNotMatch(redactNovProxyUrl(url.toString()), /real-secret-key/);
});

test("builds NovProxy URL with explicit state and city when configured", () => {
  const url = buildNovProxyUrl({
    key: "real-secret-key",
    country: "US",
    state: "California",
    city: "Los Angeles",
    port: 443,
    protocol: "socks5",
    num: 1
  });
  assert.equal(url.searchParams.get("state"), "California");
  assert.equal(url.searchParams.get("city"), "Los Angeles");
});

test("shifts a NovProxy batch range that would allocate blocked port 445", () => {
  assert.equal(resolveSafeNovProxyStartingPort(443, 1), 443);
  assert.equal(resolveSafeNovProxyStartingPort(443, 2), 443);
  assert.equal(resolveSafeNovProxyStartingPort(443, 3), 446);
  assert.equal(resolveSafeNovProxyStartingPort(443, 6), 446);
  assert.equal(resolveSafeNovProxyStartingPort(445, 1), 446);
  assert.throws(() => resolveSafeNovProxyStartingPort(65534, 3), /exceeds 65535/);
});

test("rejects a blocked proxy port before profile creation", () => {
  assert.throws(
    () => assertSafeNovProxyCredentials([
      { host: "host.test", port: 445, username: "user", password: "secret" }
    ]),
    /blocked proxy port 445/
  );
  assert.doesNotThrow(() => assertSafeNovProxyCredentials([
    { host: "host.test", port: 446, username: "user", password: "secret" }
  ]));
});

test("rotate proxy country parsing rejects non-country names", () => {
  assert.equal(parseCountryFromProfileName("US-001"), "US");
  assert.equal(parseCountryFromProfileName("profile-001"), null);
});

test(".env.local is ignored by gitignore", async () => {
  const gitignore = await readFile(".gitignore", "utf8");
  assert.match(gitignore, /^\.env\.local$/m);
});

test("NovProxy key loads from an explicitly configured environment", async () => {
  const previous = process.env.NOVPROXY_KEY;
  process.env.NOVPROXY_KEY = "fixture-only-novproxy-key";
  try {
    const status = await resolveNovProxyKey({});
    assert.equal(status.source, "env");
    assert.equal(status.key, "fixture-only-novproxy-key");
  } finally {
    if (previous === undefined) delete process.env.NOVPROXY_KEY;
    else process.env.NOVPROXY_KEY = previous;
  }
});
