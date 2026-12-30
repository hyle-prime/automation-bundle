import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OtpGmailLease, OtpGmailOtpReceipt } from "./core/chatgptRegistrationTypes.js";
import { isOtpGmailServiceAvailable, isRegistrationEmailServiceAvailable } from "./core/chatgptRegistrationTypes.js";
import {
  OTP_GMAIL_WORKER_WAIT_MAX_MS,
  resolveOtpGmailKey,
  waitForOtpGmailOtpAcrossWorkerWindows
} from "./core/otpGmailService.js";

function otpLease(): OtpGmailLease {
  return {
    runId: "test-run",
    orderId: "test-order",
    email: "test@example.invalid",
    orderCreatedAt: "2026-09-05T00:00:00.000Z",
    status: "waiting_code",
    lastSeenOtpCount: 0,
    usedOtpIndexes: []
  };
}

function otpReceipt(): OtpGmailOtpReceipt {
  return {
    runId: "test-run",
    orderId: "test-order",
    index: 0,
    code: "123456",
    observedAt: "2026-09-05T00:00:01.000Z"
  };
}

function otpTimeout(options: { deadlineReason?: string; lease?: OtpGmailLease } = {}): Error {
  return Object.assign(new Error("No new OTP arrived before the configured deadline."), {
    code: "OTP_TIMEOUT",
    retryable: false,
    ...options
  });
}

test("OtpGmail service gate rejects explicit unavailable status and zero stock", () => {
  assert.equal(isOtpGmailServiceAvailable(false), false);
  assert.equal(isOtpGmailServiceAvailable(0), false);
  assert.equal(isOtpGmailServiceAvailable("out_of_stock"), false);
  assert.equal(isOtpGmailServiceAvailable(null, 0), false);
  assert.equal(isOtpGmailServiceAvailable(null, 4), true);
  assert.equal(isOtpGmailServiceAvailable(null, 4, 5), false);
  assert.equal(isOtpGmailServiceAvailable(null, 4, 4), true);
  assert.equal(isOtpGmailServiceAvailable("available"), true);
  assert.equal(isOtpGmailServiceAvailable(null), true);
});

test("registration requires verified OtpGmail capacity without blocking Gmail94's unknown stock", () => {
  const unknown = { code: "dr", name: "OpenAI ChatGPT", status: null, stock: null };
  assert.equal(isRegistrationEmailServiceAvailable("otpgmail", unknown, 1), false);
  assert.equal(isRegistrationEmailServiceAvailable("gmail94", unknown, 1), true);
  assert.equal(isRegistrationEmailServiceAvailable("otpgmail", { ...unknown, stock: 1 }, 2), false);
  assert.equal(isRegistrationEmailServiceAvailable("otpgmail", { ...unknown, stock: 2 }, 2), true);
});

test("OtpGmail key resolves from environment without exposing its value in status", async () => {
  const previous = process.env.OTPGMAIL_API_KEY;
  process.env.OTPGMAIL_API_KEY = "environment-secret";
  try {
    const status = await resolveOtpGmailKey();
    assert.equal(status.source, "env");
    assert.equal(status.key, "environment-secret");
    assert.equal(JSON.stringify({ source: status.source }).includes("environment-secret"), false);
  } finally {
    if (previous === undefined) delete process.env.OTPGMAIL_API_KEY;
    else process.env.OTPGMAIL_API_KEY = previous;
  }
});

test("OtpGmail key falls back to the dedicated .env.local variable only", async () => {
  const previous = process.env.OTPGMAIL_API_KEY;
  delete process.env.OTPGMAIL_API_KEY;
  const directory = await mkdtemp(join(tmpdir(), "otpgmail-key-"));
  try {
    await writeFile(join(directory, ".env.local"), [
      "CLIPROXY_KEY=unrelated",
      "OTPGMAIL_API_KEY=local-secret"
    ].join("\n"), "utf8");
    const status = await resolveOtpGmailKey(directory);
    assert.equal(status.source, "env-local");
    assert.equal(status.key, "local-secret");
  } finally {
    await rm(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.OTPGMAIL_API_KEY;
    else process.env.OTPGMAIL_API_KEY = previous;
  }
});

test("OtpGmail splits a long caller deadline into Python-compatible worker windows", async () => {
  let now = 0;
  const windows: number[] = [];
  const lease = otpLease();
  const receipt = otpReceipt();
  const result = await waitForOtpGmailOtpAcrossWorkerWindows({
    lease,
    timeoutMs: 30 * 60_000,
    now: () => now,
    waitWindow: async ({ timeoutMs, lease: activeLease }) => {
      windows.push(timeoutMs);
      if (windows.length === 1) {
        now += timeoutMs;
        throw otpTimeout({
          deadlineReason: "worker_window",
          lease: { ...activeLease, lastSeenOtpCount: 1 }
        });
      }
      assert.equal(activeLease.lastSeenOtpCount, 1, "next window must receive the latest lease checkpoint");
      return { lease: { ...activeLease, lastSeenOtpCount: 2, usedOtpIndexes: [1] }, receipt };
    }
  });

  assert.deepEqual(windows, [OTP_GMAIL_WORKER_WAIT_MAX_MS, OTP_GMAIL_WORKER_WAIT_MAX_MS]);
  assert.equal(result.receipt, receipt);
  assert.equal(result.lease.lastSeenOtpCount, 2);
});

test("OtpGmail does not spin when the provider deadline causes an early OTP timeout", async () => {
  let now = 0;
  let calls = 0;
  await assert.rejects(
    waitForOtpGmailOtpAcrossWorkerWindows({
      lease: otpLease(),
      timeoutMs: 30 * 60_000,
      now: () => now,
      waitWindow: async () => {
        calls += 1;
        now += 100;
        throw otpTimeout({ deadlineReason: "first_code_deadline" });
      }
    }),
    { code: "OTP_TIMEOUT" }
  );
  assert.equal(calls, 1);
});

test("OtpGmail classifies the caller's original deadline separately from a worker window", async () => {
  let now = 0;
  const lease = otpLease();
  await assert.rejects(
    waitForOtpGmailOtpAcrossWorkerWindows({
      lease,
      timeoutMs: OTP_GMAIL_WORKER_WAIT_MAX_MS,
      now: () => now,
      waitWindow: async ({ timeoutMs, lease: activeLease }) => {
        now += timeoutMs;
        throw otpTimeout({ deadlineReason: "worker_window", lease: activeLease });
      }
    }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "OTP_TIMEOUT");
      assert.equal((error as { deadlineReason?: string }).deadlineReason, "job_deadline");
      assert.equal((error as { previousDeadlineReason?: string }).previousDeadlineReason, "worker_window");
      assert.equal((error as { lease?: OtpGmailLease }).lease, lease);
      return true;
    }
  );
});

test("OtpGmail preserves non-timeout provider failures without retrying", async () => {
  let calls = 0;
  const providerError = Object.assign(new Error("provider unavailable"), {
    code: "PROVIDER_UNAVAILABLE",
    retryable: true
  });
  await assert.rejects(
    waitForOtpGmailOtpAcrossWorkerWindows({
      lease: otpLease(),
      timeoutMs: 30 * 60_000,
      waitWindow: async () => {
        calls += 1;
        throw providerError;
      }
    }),
    providerError
  );
  assert.equal(calls, 1);
});
