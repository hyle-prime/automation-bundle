import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeProbeContext,
  encodeProbeContext,
  fingerprintProbeUrl,
  FINGERPRINT_PROBE_VERSION,
  MAX_PROBE_CONTEXT_HEX_LENGTH,
  ProbeTransportError,
  verifyProbeStartUrl,
  type FingerprintProbeArtifact,
  type FingerprintProbeContext
} from "./core/fingerprintProbe.js";

const PROFILE_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const PROFILE_B = "bbbbbbbbbbbbbbbbbbbbbbbb";

function logical(overrides: Partial<FingerprintProbeContext> = {}): FingerprintProbeContext {
  return {
    protocolVersion: 2,
    sessionId: "Session-UPPER-01",
    jobId: "Job-Live-E2E-V3",
    profileId: PROFILE_A,
    profileName: "Profile-UPPER-Name",
    phase: "A",
    attemptId: "Attempt-UPPER-01",
    ...overrides
  };
}

function artifact(path = "C:\\Users\\Huy\\AppData\\Local\\GoLogin UI Automation\\fingerprint-probe-1.2.1.html"): FingerprintProbeArtifact {
  return { path, version: FINGERPRINT_PROBE_VERSION, hash: "probe-hash", source: "offline" };
}

function urlFor(context = logical(), path?: string): string {
  return fingerprintProbeUrl(artifact(path), {
    jobId: context.jobId,
    profileId: context.profileId,
    profileName: context.profileName,
    phase: context.phase,
    attemptId: context.attemptId
  }, context.sessionId).url;
}

function withCtx(url: string, value: string, key = "ctx"): string {
  const parsed = new URL(url);
  parsed.search = "";
  parsed.searchParams.set(key, value);
  return parsed.href;
}

test("lowercasing the complete GoLogin file URL preserves exact semantic context", () => {
  const expected = urlFor();
  const verification = verifyProbeStartUrl(expected, expected.toLocaleLowerCase("en-US"));
  assert.equal(verification.valid, true);
  assert.equal(verification.probeFileMatches, true);
  assert.equal(verification.contextDecoded, true);
  assert.equal(verification.semanticContextMatches, true);
  assert.deepEqual(verification.actualContext, logical());
});

test("lowercase hex restores uppercase job, profile name, session, and attempt values", () => {
  const encoded = encodeProbeContext(logical());
  assert.match(encoded, /^[0-9a-f]+$/);
  assert.deepEqual(decodeProbeContext(encoded), logical());
});

for (const phase of ["A", "B", "C"] as const) {
  test(`lowercased URL restores phase ${phase}`, () => {
    const expected = urlFor(logical({ phase }));
    assert.equal(verifyProbeStartUrl(expected, expected.toLowerCase()).actualContext?.phase, phase);
  });
}

test("a different probe path is rejected", () => {
  const expected = urlFor();
  const actual = urlFor(logical(), "C:\\Users\\Huy\\AppData\\Local\\GoLogin UI Automation\\other-probe-1.2.1.html").toLowerCase();
  const result = verifyProbeStartUrl(expected, actual);
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "PROBE_URL_PATH_MISMATCH");
});

test("a different profile context is rejected even with the correct probe path", () => {
  const result = verifyProbeStartUrl(urlFor(), urlFor(logical({ profileId: PROFILE_B })).toLowerCase());
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "PROBE_URL_CONTEXT_MISMATCH");
});

test("a different phase context is rejected even with the correct profile", () => {
  const result = verifyProbeStartUrl(urlFor(), urlFor(logical({ phase: "B" })).toLowerCase());
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "PROBE_URL_CONTEXT_MISMATCH");
});

test("invalid and odd-length context hex fail closed", () => {
  assert.throws(() => decodeProbeContext("zz"), (error) => error instanceof ProbeTransportError && error.code === "PROBE_CONTEXT_INVALID");
  assert.throws(() => decodeProbeContext("abc"), (error) => error instanceof ProbeTransportError && error.code === "PROBE_CONTEXT_INVALID");
  assert.equal(verifyProbeStartUrl(urlFor(), withCtx(urlFor(), "abc")).errorCode, "PROBE_URL_CONTEXT_INVALID");
});

test("context exceeding the encoded size limit fails closed", () => {
  assert.throws(
    () => decodeProbeContext("aa".repeat((MAX_PROBE_CONTEXT_HEX_LENGTH / 2) + 1)),
    (error) => error instanceof ProbeTransportError && error.code === "PROBE_CONTEXT_INVALID"
  );
});

test("invalid UTF-8, JSON, and schema contexts fail closed", () => {
  assert.throws(() => decodeProbeContext("ff"), (error) => error instanceof ProbeTransportError && error.code === "PROBE_CONTEXT_INVALID");
  assert.throws(() => decodeProbeContext(Buffer.from("not-json", "utf8").toString("hex")), (error) => error instanceof ProbeTransportError && error.code === "PROBE_CONTEXT_INVALID");
  assert.throws(
    () => decodeProbeContext(Buffer.from(JSON.stringify({ protocolVersion: 2 }), "utf8").toString("hex")),
    (error) => error instanceof ProbeTransportError && error.code === "PROBE_CONTEXT_INVALID"
  );
});

test("duplicate or unrelated URL parameters are not trusted", () => {
  const expected = urlFor();
  const duplicate = new URL(expected);
  duplicate.searchParams.append("CTX", duplicate.searchParams.get("ctx")!);
  assert.equal(verifyProbeStartUrl(expected, duplicate.href).errorCode, "PROBE_URL_CONTEXT_MISSING");
  const unrelated = new URL(expected);
  unrelated.searchParams.set("profileid", PROFILE_B);
  assert.equal(verifyProbeStartUrl(expected, unrelated.href).errorCode, "PROBE_URL_CONTEXT_MISSING");
});
