import assert from "node:assert/strict";
import test from "node:test";
import { ProbeTransportError } from "./core/fingerprintProbe.js";
import {
  classifyProbeTransportFailure,
  FingerprintProbeTransportError
} from "./core/fingerprintRuntimeService.js";

function processFailure(message: string, code = 1) {
  return Object.assign(new Error(message), { code, signal: null });
}

test("collector exit 1 with zero frames maps to a typed no-frame error", () => {
  const cause = processFailure("Probe title evidence incomplete (0/0; completion=False)");
  const error = classifyProbeTransportFailure(cause);
  assert.ok(error instanceof FingerprintProbeTransportError);
  assert.equal(error.code, "PROBE_TRANSPORT_NO_FRAMES");
  assert.equal(error.processExitCode, 1);
  assert.equal(error.retryable, true);
  assert.equal(error.cause, cause);
  assert.notEqual(error.code, "1");
});

test("collector exit after partial frames maps to incomplete", () => {
  const error = classifyProbeTransportFailure(processFailure("Probe title evidence incomplete (2/4; completion=False)"), 2);
  assert.equal(error.code, "PROBE_TRANSPORT_INCOMPLETE");
  assert.equal(error.processExitCode, 1);
});

test("collector timeout maps to PROBE_TRANSPORT_TIMEOUT", () => {
  const cause = Object.assign(new Error("operation timed out"), { code: "ETIMEDOUT", killed: true });
  const error = classifyProbeTransportFailure(cause);
  assert.equal(error.code, "PROBE_TRANSPORT_TIMEOUT");
  assert.equal(error.retryable, true);
});

test("missing DONE maps to PROBE_TRANSPORT_INCOMPLETE", () => {
  const cause = new ProbeTransportError("PROBE_INCOMPLETE", "completion missing");
  const error = classifyProbeTransportFailure(cause, 3);
  assert.equal(error.code, "PROBE_TRANSPORT_INCOMPLETE");
  assert.equal(error.cause, cause);
});

test("hash and context failures map to PROBE_TRANSPORT_INTEGRITY_FAILED", () => {
  for (const cause of [
    new ProbeTransportError("PROBE_HASH_MISMATCH", "hash mismatch"),
    new ProbeTransportError("PROBE_CONTEXT_MISMATCH", "context mismatch"),
    new ProbeTransportError("PROBE_CHUNK_CONFLICT", "chunk conflict")
  ]) {
    const error = classifyProbeTransportFailure(cause, 2);
    assert.equal(error.code, "PROBE_TRANSPORT_INTEGRITY_FAILED");
    assert.equal(error.retryable, false);
  }
});

test("abort maps to the cancellation domain without a numeric error code", () => {
  const controller = new AbortController();
  controller.abort();
  const error = classifyProbeTransportFailure(Object.assign(new Error("aborted"), { code: 1 }), 0, controller.signal);
  assert.equal(error.code, "MEASUREMENT_ABORTED");
  assert.equal(error.processExitCode, 1);
  assert.equal(error.retryable, false);
});
