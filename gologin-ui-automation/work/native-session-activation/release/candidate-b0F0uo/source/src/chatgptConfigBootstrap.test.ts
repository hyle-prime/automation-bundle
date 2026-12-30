import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const start = source.indexOf("  function settleWithin(");
const end = source.indexOf("\n  function rendered(", start);
assert.ok(start >= 0 && end > start);
const bootstrapSource = source.slice(start, end);

function fixture(href: string) {
  const never = () => new Promise(() => undefined);
  const parsed = new URL(href);
  return runInNewContext(`${bootstrapSource}\n({ resolveConfig });`, {
    NOI_OFFER_ROTATION_KEY: "rotation", SESSION_STORAGE_ACK_MS: 5,
    SESSION_KEY: "nonce",
    SESSION_PORT_KEY: "port",
    SESSION_PHASE_KEY: "phase",
    SESSION_TRANSPORT_KEY: "transport",
    SESSION_REGISTRATION_ACTION_KEY: "registration-action",
    DEFAULT_BRIDGE_PORT: 38476,
    chrome: { storage: { session: { get: never, set: never, remove: never } } },
    sendRuntime: never,
    location: { href, hash: parsed.hash, pathname: parsed.pathname },
    history: { replaceState: () => undefined },
    URL,
    URLSearchParams,
    currentLoginAttemptId: () => "attempt-fixture",
    normalizeBridgePort: (value: unknown) => Number(value) || 38476,
    setTimeout,
    clearTimeout
  }) as { resolveConfig(): Promise<Record<string, unknown>> };
}

test("URL login config cannot remain at boot when storage and service-worker persistence never acknowledge", async () => {
  const api = fixture("https://chatgpt.com/#gla_job=nonce-fixture&gla_port=38476");
  const started = Date.now();
  const config = await api.resolveConfig();
  assert.equal(config.nonce, "nonce-fixture");
  assert.equal(config.port, 38476);
  assert.equal(config.transport, "browser");
  assert.equal(config.loginAttemptId, "attempt-fixture");
  assert.ok(Date.now() - started < 250, "bootstrap must be bounded even when every persistence callback is lost");
});

test("stored config reads are performed concurrently and remain bounded when callbacks are lost", async () => {
  const api = fixture("https://chatgpt.com/");
  const started = Date.now();
  const config = await api.resolveConfig();
  assert.equal(config.nonce, "");
  assert.equal(config.port, 38476);
  assert.equal(config.transport, "browser");
  assert.ok(Date.now() - started < 250);
});
