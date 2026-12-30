import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("extensions/chatgpt-login-helper/content.js", "utf8");
const start = source.indexOf("  function isAutoCreatePaymentSuccessUrl");
const end = source.indexOf("\n  function loginUrlStallDecision", start);
assert.ok(start >= 0 && end > start);
const block = source.slice(start, end);

test("Auto Create reports the exact payment-success route once", async () => {
  const calls: unknown[][] = [];
  const context = {
    URL,
    location: { href: "https://chatgpt.com/payments/success?session=fixture" },
    sendState: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
    updateMarker: () => undefined
  };
  const api = runInNewContext(`${block}\n({ isAutoCreatePaymentSuccessUrl, reportAutoCreatePaymentSuccess });`, context);
  const config = { nonce: "fixture_nonce", mode: "login", autoCreateOfferGate: true };
  assert.equal(api.isAutoCreatePaymentSuccessUrl(), true);
  assert.equal(await api.reportAutoCreatePaymentSuccess(config), true);
  assert.equal(await api.reportAutoCreatePaymentSuccess(config), false);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(1), ["logged_in", "auto_create_payment_success"]);
});

test("lookalike payment-success routes are rejected", () => {
  const api = runInNewContext(`${block}\nisAutoCreatePaymentSuccessUrl`, {
    URL,
    location: { href: "https://chatgpt.com/" },
    sendState: async () => ({ ok: true }),
    updateMarker: () => undefined
  });
  for (const url of [
    "http://chatgpt.com/payments/success",
    "https://chatgpt.com.evil.test/payments/success",
    "https://user@chatgpt.com/payments/success",
    "https://chatgpt.com/payments/successful"
  ]) assert.equal(api(url), false, url);
});
