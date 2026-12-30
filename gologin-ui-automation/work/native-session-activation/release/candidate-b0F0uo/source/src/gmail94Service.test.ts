import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { REGISTRATION_EMAIL_PROVIDERS, resolveRegistrationEmailProvider } from "./core/chatgptRegistrationTypes.js";
import { Gmail94Client, Gmail94Error, resolveGmail94Key, type Gmail94Lease } from "./core/gmail94Service.js";
import {
  GMAIL94_BATCH_CREATE_MIN_INTERVAL_MS,
  cancelRegistrationEmailOrderIfUnused,
  createBatchRegistrationEmailOrderFactory,
  createRegistrationEmailOrder,
  listRegistrationEmailServices,
  waitForRegistrationEmailOtp
} from "./core/registrationEmailProviderService.js";

const FAKE_KEY = "gmail94-test-secret";
const json = (body: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(body), { status, headers });
const lease = (suffix = "one"): Gmail94Lease => ({
  provider: "gmail94", serviceCode: "chatgpt", runId: `run-${suffix}`,
  orderId: `order-${suffix}`, email: `${suffix}@example.test`,
  orderCreatedAt: "2026-09-04T00:00:00.000Z", status: "waiting_code",
  lastSeenOtpCount: 0, usedOtpIndexes: []
});

function harness(responses: Array<Response | Error>, start = Date.parse("2026-09-04T00:00:00Z")) {
  let now = start;
  const requests: Array<{ url: URL; options?: RequestInit }> = [];
  const delays: number[] = [];
  const client = new Gmail94Client(FAKE_KEY, {
    fetch: async (url, options) => {
      requests.push({ url: new URL(String(url)), options });
      const response = responses.shift();
      assert.ok(response, "Unexpected additional provider request");
      if (response instanceof Error) throw response;
      return response;
    },
    now: () => now,
    sleep: async (ms, signal) => { signal?.throwIfAborted(); delays.push(ms); now += ms; }
  });
  return { client, requests, delays };
}

test("provider choice preserves OtpGmail defaults and rejects untrusted IDs", () => {
  assert.equal(resolveRegistrationEmailProvider(), "otpgmail");
  assert.equal(resolveRegistrationEmailProvider("gmail94"), "gmail94");
  for (const value of [null, "other", "__proto__", {}, 1]) {
    assert.throws(() => resolveRegistrationEmailProvider(value));
  }
  assert.equal(REGISTRATION_EMAIL_PROVIDERS.otpgmail.serviceCode, "dr");
  assert.equal(REGISTRATION_EMAIL_PROVIDERS.gmail94.serviceCode, "chatgpt");
});

test("Gmail94 verifies the key before returning public service slugs", async () => {
  const h = harness([
    json({ success: true, data: { name: "fixture", money: "0" } }),
    json({ status: true, data: [{ id: 21, name: "CHATGPT", slug: "chatgpt", price: "1000" }] })
  ]);
  assert.deepEqual(await h.client.listServices(), [{ code: "chatgpt", name: "CHATGPT", status: null }]);
  assert.equal(h.requests[0]!.url.pathname, "/api/profile");
  assert.equal(h.requests[0]!.url.searchParams.get("token"), FAKE_KEY);
  assert.equal(h.requests[1]!.url.pathname, "/api/services");
  assert.equal(h.requests[1]!.url.searchParams.has("token"), false);
  assert.equal(JSON.stringify(h.client).includes(FAKE_KEY), false);
});

test("403 blocks the gate without creating an order or exposing response secrets", async () => {
  const h = harness([json({ success: false, message: `Unauthorized token=${FAKE_KEY}` }, 403)]);
  await assert.rejects(h.client.listServices(), (error: unknown) => {
    assert.ok(error instanceof Gmail94Error);
    assert.equal(error.code, "PROVIDER_AUTH_FAILED");
    assert.equal(error.retryable, false);
    assert.equal(`${error}${JSON.stringify(error)}`.includes(FAKE_KEY), false);
    return true;
  });
  assert.equal(h.requests.length, 1);
});

test("creation uses the documented token query and returns an isolated lease", async () => {
  const h = harness([json({ success: true, data: { order_id: "fixture-order", email: "fixture@example.test" } })]);
  const result = await h.client.createOrder({ runId: "fixture-run", serviceCode: "chatgpt" });
  const request = h.requests[0]!;
  assert.equal(request.url.origin, "https://gmail94.com");
  assert.equal(request.url.pathname, "/api/otp/create");
  assert.equal(request.url.searchParams.get("service"), "chatgpt");
  assert.equal(request.url.searchParams.get("token"), FAKE_KEY);
  assert.equal(request.options?.method, "GET");
  assert.equal(request.options?.redirect, "error");
  assert.equal(request.options?.cache, "no-store");
  assert.equal(result.provider, "gmail94");
  assert.equal(result.runId, "fixture-run");
  assert.equal(result.orderId, "fixture-order");
  assert.equal(result.lastSeenOtpCount, 0);
  assert.equal(JSON.stringify(result).includes(FAKE_KEY), false);
});

test("ambiguous creation failures NEVER retry the side-effecting GET", async () => {
  for (const response of [
    new Error(`fetch failed https://gmail94.com/api/otp/create?token=${FAKE_KEY}`),
    json({ success: false }, 503),
    new Response("not json", { status: 200 }),
    json({ success: true, data: { email: "fixture@example.test" } })
  ]) {
    const h = harness([response]);
    await assert.rejects(h.client.createOrder({ runId: "fixture", serviceCode: "chatgpt" }), (error: unknown) => {
      assert.ok(error instanceof Gmail94Error);
      assert.equal(error.code, "PROVIDER_ORDER_OUTCOME_UNKNOWN");
      assert.equal(error.retryable, false);
      assert.equal(String(error).includes(FAKE_KEY), false);
      return true;
    });
    assert.equal(h.requests.length, 1);
    assert.deepEqual(h.delays, []);
  }
});

test("creation rate limits do not purchase another order automatically", async () => {
  const h = harness([json({}, 429, { "Retry-After": "10" })]);
  await assert.rejects(h.client.createOrder({ runId: "fixture", serviceCode: "chatgpt" }), (error: unknown) => {
    assert.ok(error instanceof Gmail94Error);
    assert.equal(error.code, "PROVIDER_RATE_LIMITED");
    assert.equal(error.retryAfterMs, 10_000);
    assert.equal(error.retryable, false);
    return true;
  });
  assert.equal(h.requests.length, 1);
});

test("Gmail94 batch creation paces concurrent requests without reordering runs", async () => {
  let now = 0;
  let activeCreates = 0;
  let maxActiveCreates = 0;
  const starts: number[] = [];
  const delays: number[] = [];
  const createOrder = createBatchRegistrationEmailOrderFactory({
    provider: "gmail94",
    now: () => now,
    sleep: async (ms, signal) => {
      signal?.throwIfAborted();
      delays.push(ms);
      now += ms;
    },
    createOrder: async (options) => {
      starts.push(now);
      activeCreates += 1;
      maxActiveCreates = Math.max(maxActiveCreates, activeCreates);
      await Promise.resolve();
      activeCreates -= 1;
      return { ...lease(options.runId), runId: options.runId };
    }
  });

  const orders = await Promise.all(["one", "two", "three"].map((runId) => createOrder({
    provider: "gmail94",
    runId,
    serviceCode: "chatgpt"
  })));

  assert.deepEqual(orders.map((order) => order.runId), ["one", "two", "three"]);
  assert.deepEqual(starts, [
    0,
    GMAIL94_BATCH_CREATE_MIN_INTERVAL_MS,
    GMAIL94_BATCH_CREATE_MIN_INTERVAL_MS * 2
  ]);
  assert.deepEqual(delays, [GMAIL94_BATCH_CREATE_MIN_INTERVAL_MS, GMAIL94_BATCH_CREATE_MIN_INTERVAL_MS]);
  assert.equal(maxActiveCreates, 1);
});

test("polling retains leading zeroes and binds receipt to its run and order", async () => {
  // Pending shape observed from one authorized Gmail94 order on 2026-09-04.
  const h = harness([json({ success: true, otp: null, otps: [], is_new: false }), json({ success: true, otp: "001234" })]);
  const original = lease();
  const result = await h.client.waitForOtp({ lease: original, timeoutMs: 20_000 });
  assert.equal(result.receipt.code, "001234");
  assert.equal(result.receipt.runId, original.runId);
  assert.equal(result.receipt.orderId, original.orderId);
  assert.equal(result.receipt.receivedAt, null);
  assert.equal(result.receipt.index, 0);
  assert.deepEqual(result.lease.usedOtpIndexes, [0]);
  assert.equal(original.lastSeenOtpCount, 0);
  assert.deepEqual(h.delays, [4_000]);
  assert.ok(h.requests.every(({ url }) => url.pathname === "/api/otp/read" && url.searchParams.get("order_id") === original.orderId));
});

test("a consumed scalar OTP is never reused as a fresh resend or MFA code", async () => {
  const h = harness([json({ success: true, otp: "123456" })]);
  const result = await h.client.waitForOtp({ lease: lease(), timeoutMs: 10_000 });
  await assert.rejects(h.client.waitForOtp({ lease: result.lease, timeoutMs: 10_000 }), { code: "PROVIDER_NEW_OTP_UNSUPPORTED" });
  assert.equal(h.requests.length, 1);
});

test("read retries honor Retry-After and never call create", async () => {
  const h = harness([
    json({}, 429, { "Retry-After": "6" }),
    new Error("temporary network failure"),
    json({ success: true, otp: "123456" })
  ]);
  await h.client.waitForOtp({ lease: lease(), timeoutMs: 20_000 });
  assert.deepEqual(h.delays, [6_000, 4_000]);
  assert.ok(h.requests.every(({ url }) => url.pathname === "/api/otp/read"));
});

test("HTTP-date Retry-After and deadline prevent premature polling", async () => {
  const h = harness([json({}, 429, { "Retry-After": "Fri, 04 Sep 2026 00:01:00 GMT" })]);
  await assert.rejects(h.client.waitForOtp({ lease: lease(), timeoutMs: 10_000 }), { code: "OTP_TIMEOUT" });
  assert.deepEqual(h.delays, [10_000]);
  assert.equal(h.requests.length, 1);
});

test("unknown pending/error responses fail closed rather than accepting stale data", async () => {
  for (const response of [
    json({ success: false, message: "Undocumented pending/error" }),
    json({ success: true, otp: 123456 }),
    json({ success: true }),
    json({ success: true, otp: "not-a-code" })
  ]) {
    const h = harness([response]);
    await assert.rejects(h.client.waitForOtp({ lease: lease(), timeoutMs: 10_000 }), Gmail94Error);
    assert.equal(h.requests.length, 1);
  }
});

test("abort and invalid input send no provider requests", async () => {
  const h = harness([]);
  const controller = new AbortController();
  controller.abort(new Error("stopped"));
  await assert.rejects(h.client.waitForOtp({ lease: lease(), timeoutMs: 10_000, signal: controller.signal }), /stopped/);
  await assert.rejects(h.client.createOrder({ runId: "", serviceCode: "chatgpt" }), { code: "PROVIDER_INPUT_INVALID" });
  assert.equal(h.requests.length, 0);
});

test("Gmail94 cancellation is explicitly unsupported and makes no request", async () => {
  const original = lease();
  assert.deepEqual(await cancelRegistrationEmailOrderIfUnused({ lease: original }), { lease: original, cancelled: false, supported: false });
});

test("Gmail94 key resolver uses only its dedicated env/config variable", async () => {
  const previous = process.env.GMAIL94_API_KEY;
  const directory = await mkdtemp(join(tmpdir(), "gmail94-config-test-"));
  try {
    process.env.GMAIL94_API_KEY = "env-fixture";
    assert.deepEqual(await resolveGmail94Key(directory), { source: "env", key: "env-fixture" });
    delete process.env.GMAIL94_API_KEY;
    assert.deepEqual(await resolveGmail94Key(directory), { source: "none" });
    await writeFile(join(directory, ".env.local"), "OTPGMAIL_API_KEY=unrelated\nGMAIL94_API_KEY='local-fixture'\n");
    assert.deepEqual(await resolveGmail94Key(directory), { source: "env-local", key: "local-fixture" });
  } finally {
    if (previous === undefined) delete process.env.GMAIL94_API_KEY;
    else process.env.GMAIL94_API_KEY = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("adapter routes independent orders to Gmail94 without cross-run state", async () => {
  const previousKey = process.env.GMAIL94_API_KEY;
  const previousFetch = globalThis.fetch;
  const calls: URL[] = [];
  let orderCount = 0;
  process.env.GMAIL94_API_KEY = FAKE_KEY;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.pathname === "/api/profile") return json({ success: true, data: {} });
    if (url.pathname === "/api/services") return json({ status: true, data: [{ name: "CHATGPT", slug: "chatgpt" }] });
    if (url.pathname === "/api/otp/create") {
      const index = ++orderCount;
      return json({ success: true, data: { order_id: `fixture-${index}`, email: `mail${index}@example.test` } });
    }
    assert.equal(url.pathname, "/api/otp/read");
    return json({ success: true, otp: url.searchParams.get("order_id") === "fixture-1" ? "111111" : "222222" });
  };
  try {
    assert.equal((await listRegistrationEmailServices("gmail94")).configured, true);
    const [one, two] = await Promise.all(["run-one", "run-two"].map((runId) =>
      createRegistrationEmailOrder({ provider: "gmail94", runId, serviceCode: "chatgpt" })));
    const results = await Promise.all([one!, two!].map((active) => waitForRegistrationEmailOtp({ lease: active, timeoutMs: 10_000 })));
    assert.equal(results[0]!.receipt.runId, "run-one");
    assert.equal(results[0]!.receipt.code, "111111");
    assert.equal(results[1]!.receipt.runId, "run-two");
    assert.equal(results[1]!.receipt.code, "222222");
    assert.notEqual(results[0]!.receipt.orderId, results[1]!.receipt.orderId);
    assert.ok(calls.every((url) => url.origin === "https://gmail94.com"));
    const before = calls.length;
    await assert.rejects(listRegistrationEmailServices("invalid" as "gmail94"));
    assert.equal(calls.length, before);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.GMAIL94_API_KEY;
    else process.env.GMAIL94_API_KEY = previousKey;
  }
});
