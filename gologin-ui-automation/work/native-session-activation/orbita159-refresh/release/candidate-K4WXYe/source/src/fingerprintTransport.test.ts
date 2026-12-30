import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canonicalProbePayload,
  decodeProbeTitleFrames,
  encodeProbeTitleFrames,
  FINGERPRINT_PROBE_VERSION,
  MAX_PROBE_CHUNKS,
  MAX_PROBE_FRAME_LENGTH,
  parseProbeTitleFrame,
  ProbeFrameCollector,
  ProbeTransportError,
  waitForProbePayload,
  type ProbePayload,
  type ProbeTransportContext
} from "./core/fingerprintProbe.js";
import { fingerprintTransportContext } from "./core/fingerprintRuntimeService.js";
import {
  readObservedFingerprintRegistry,
  registerObservedProfile
} from "./core/observedFingerprintRegistry.js";
import type { ObservedFingerprintValues } from "./core/types.js";
import {
  identityFromProfileRowSnapshot,
  type ProfileRowSnapshot
} from "./gologin/profileRuntime.js";

const PROFILE_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const PROFILE_B = "bbbbbbbbbbbbbbbbbbbbbbbb";

function context(overrides: Partial<ProbeTransportContext> = {}): ProbeTransportContext {
  return {
    sessionId: "session-1",
    jobId: "job-1",
    profileId: PROFILE_A,
    profileName: "profile-a",
    phase: "A",
    attemptId: "attempt-1",
    ...overrides
  };
}

function values(overrides: Partial<ObservedFingerprintValues> = {}): ObservedFingerprintValues {
  return {
    userAgent: "Chrome/148",
    platform: "Win32",
    language: "en-US",
    languages: ["en-US", "en"],
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 },
    viewport: { innerWidth: 1900, innerHeight: 940, outerWidth: 1920, outerHeight: 1040 },
    devicePixelRatio: 1,
    visualViewportScale: 1,
    timezone: "Asia/Bangkok",
    canvasHash: "canvas-a",
    clientRectsHash: "rect-a",
    webglVendor: "Google Inc.",
    webglRenderer: "ANGLE Intel",
    webglImageHash: "webgl-a",
    ...overrides
  };
}

function payload(expected = context(), overrides: Partial<ProbePayload> = {}): ProbePayload {
  return {
    probeVersion: FINGERPRINT_PROBE_VERSION,
    sessionId: expected.sessionId,
    jobId: expected.jobId,
    profileId: expected.profileId,
    profileName: expected.profileName,
    phase: expected.phase,
    attemptId: expected.attemptId,
    measuredAt: "2026-07-12T00:00:00.000Z",
    storageMarker: "storage-marker-test",
    values: values(),
    ...overrides
  };
}

function allFrames(expected = context(), observed = payload(expected), chunkLength?: number): string[] {
  const encoded = encodeProbeTitleFrames(observed, expected, chunkLength);
  return [...encoded.dataFrames, encoded.completionFrame];
}

function expectCode(error: unknown, code: ProbeTransportError["code"]): boolean {
  return error instanceof ProbeTransportError && error.code === code;
}

function replacePart(frame: string, index: number, replacement: string): string {
  const parts = frame.split("|");
  parts[index] = replacement;
  return parts.join("|");
}

function framesForJson(json: string, header: ProbeTransportContext, chunkLength = 64, hashOverride?: string): string[] {
  const encoded = Buffer.from(json, "utf8").toString("base64url");
  const chunks = Array.from(
    { length: Math.ceil(encoded.length / chunkLength) },
    (_, index) => encoded.slice(index * chunkLength, (index + 1) * chunkLength)
  );
  const hash = hashOverride ?? createHash("sha256").update(json, "utf8").digest("base64url");
  const prefix = `GLAFP2|DATA|${header.sessionId}|${header.jobId}|${header.profileId}|${header.phase}|${header.attemptId}`;
  return [
    ...chunks.map((chunk, index) => `${prefix}|${index}|${chunks.length}|${hash}|${chunk}`),
    `GLAFP2|DONE|${header.sessionId}|${header.jobId}|${header.profileId}|${header.phase}|${header.attemptId}|${chunks.length}|${hash}|COMPLETE`
  ];
}

test("GLAFP2 accepts a one-chunk canonical payload", () => {
  const expected = context({ sessionId: "s", jobId: "j", profileName: "p" });
  const observed = payload(expected);
  const frames = allFrames(expected, observed, 1024);
  assert.equal(frames.length, 2);
  assert.deepEqual(decodeProbeTitleFrames(frames, expected), observed);
});

test("GLAFP2 accepts multiple chunks delivered out of order", () => {
  const expected = context();
  const frames = allFrames(expected);
  assert.ok(frames.length > 2);
  assert.deepEqual(decodeProbeTitleFrames(frames.reverse(), expected), payload(expected));
});

test("GLAFP2 preserves long renderer strings", () => {
  const expected = context();
  const observed = payload(expected, { values: values({ webglRenderer: "ANGLE-".repeat(500) }) });
  assert.equal(decodeProbeTitleFrames(allFrames(expected, observed), expected).values.webglRenderer, observed.values.webglRenderer);
});

test("GLAFP2 preserves long language arrays", () => {
  const expected = context();
  const languages = Array.from({ length: 120 }, (_, index) => `lang-${index}`);
  const observed = payload(expected, { values: values({ languages }) });
  assert.deepEqual(decodeProbeTitleFrames(allFrames(expected, observed), expected).values.languages, languages);
});

test("GLAFP2 preserves Unicode payload values", () => {
  const expected = context({ profileName: "hồ-sơ-测试" });
  const observed = payload(expected, { values: values({ language: "vi-VN-测试", webglRenderer: "Bộ dựng hình Ω" }) });
  assert.deepEqual(decodeProbeTitleFrames(allFrames(expected, observed), expected), observed);
});

test("missing one DATA chunk is incomplete", () => {
  const expected = context();
  const frames = allFrames(expected);
  frames.splice(1, 1);
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_INCOMPLETE"));
});

test("duplicate chunk with different data is rejected", () => {
  const expected = context();
  const frames = allFrames(expected);
  const conflict = replacePart(frames[0]!, 10, `${frames[0]!.split("|")[10]!.slice(0, -1)}A`);
  assert.throws(() => decodeProbeTitleFrames([frames[0]!, conflict, ...frames.slice(1)], expected), (error) => expectCode(error, "PROBE_CHUNK_CONFLICT"));
});

test("identical duplicate chunk is explicitly tolerated", () => {
  const expected = context();
  const frames = allFrames(expected);
  assert.deepEqual(decodeProbeTitleFrames([frames[0]!, frames[0]!, ...frames.slice(1)], expected), payload(expected));
});

test("chunk index outside range is rejected", () => {
  const expected = context();
  const frames = allFrames(expected);
  frames[0] = replacePart(frames[0]!, 7, frames[0]!.split("|")[8]!);
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_FRAME_INVALID"));
});

test("zero and excessive totalChunks are rejected", () => {
  const expected = context();
  const first = allFrames(expected)[0]!;
  assert.throws(() => parseProbeTitleFrame(replacePart(first, 8, "0"), expected), (error) => expectCode(error, "PROBE_FRAME_INVALID"));
  assert.throws(() => parseProbeTitleFrame(replacePart(first, 8, String(MAX_PROBE_CHUNKS + 1)), expected), (error) => expectCode(error, "PROBE_FRAME_INVALID"));
});

test("inconsistent totalChunks across frames is rejected", () => {
  const expected = context();
  const frames = allFrames(expected);
  frames[1] = replacePart(frames[1]!, 8, String(Number(frames[1]!.split("|")[8]) - 1));
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_CHUNK_CONFLICT"));
});

test("truncated JSON with matching hash is rejected after integrity verification", () => {
  const expected = context();
  const truncated = canonicalProbePayload(payload(expected)).slice(0, -1);
  assert.throws(() => decodeProbeTitleFrames(framesForJson(truncated, expected), expected), (error) => expectCode(error, "PROBE_PAYLOAD_INVALID"));
});

test("truncated or overlong title frame is rejected", () => {
  const expected = context();
  const frames = allFrames(expected);
  frames[0] = frames[0]!.slice(0, -3);
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_HASH_MISMATCH"));
  assert.throws(() => parseProbeTitleFrame(`GLAFP2|${"x".repeat(MAX_PROBE_FRAME_LENGTH)}`, expected), (error) => expectCode(error, "PROBE_FRAME_INVALID"));
});

test("wrong payload hash is rejected", () => {
  const expected = context();
  const frames = allFrames(expected).map((frame) => replacePart(frame, frame.includes("|DATA|") ? 9 : 8, "A".repeat(43)));
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_HASH_MISMATCH"));
});

test("one-byte payload mutation after hashing is rejected", () => {
  const expected = context();
  const frames = allFrames(expected);
  const chunk = frames[0]!.split("|")[10]!;
  frames[0] = replacePart(frames[0]!, 10, `${chunk[0] === "A" ? "B" : "A"}${chunk.slice(1)}`);
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_HASH_MISMATCH"));
});

test("valid JSON mutation retaining the old hash is rejected", () => {
  const expected = context();
  const original = payload(expected);
  const oldHash = createHash("sha256").update(canonicalProbePayload(original), "utf8").digest("base64url");
  const changed = payload(expected, { values: values({ canvasHash: "canvas-b" }) });
  assert.throws(
    () => decodeProbeTitleFrames(framesForJson(canonicalProbePayload(changed), expected, 64, oldHash), expected),
    (error) => expectCode(error, "PROBE_HASH_MISMATCH")
  );
});

test("completion marker is mandatory", () => {
  const expected = context();
  assert.throws(() => decodeProbeTitleFrames(allFrames(expected).slice(0, -1), expected), (error) => expectCode(error, "PROBE_INCOMPLETE"));
});

test("completion hash mismatch is rejected", () => {
  const expected = context();
  const frames = allFrames(expected);
  frames[frames.length - 1] = replacePart(frames.at(-1)!, 8, "A".repeat(43));
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_CHUNK_CONFLICT"));
});

test("completion total mismatch is rejected", () => {
  const expected = context();
  const frames = allFrames(expected);
  frames[frames.length - 1] = replacePart(frames.at(-1)!, 7, String(Number(frames.at(-1)!.split("|")[7]) - 1));
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_CHUNK_CONFLICT"));
});

for (const [label, override] of [
  ["session ID", { sessionId: "session-2" }],
  ["job ID", { jobId: "job-2" }],
  ["profile ID", { profileId: PROFILE_B }],
  ["run phase", { phase: "B" as const }],
  ["attempt ID", { attemptId: "attempt-2" }]
] as const) {
  test(`wrong ${label} is rejected`, () => {
    const expected = context();
    const received = context(override);
    assert.throws(() => decodeProbeTitleFrames(allFrames(received), expected), (error) => expectCode(error, "PROBE_CONTEXT_MISMATCH"));
  });
}

test("profile A chunks cannot be completed by profile B DONE", () => {
  const expected = context();
  const other = context({ profileId: PROFILE_B, profileName: "profile-b" });
  const frames = allFrames(expected);
  frames[frames.length - 1] = allFrames(other).at(-1)!;
  assert.throws(() => decodeProbeTitleFrames(frames, expected), (error) => expectCode(error, "PROBE_CONTEXT_MISMATCH"));
});

test("valid hash-consistent Run A payload is rejected for expected Run B", () => {
  const payloadContext = context({ phase: "A" });
  const expected = context({ phase: "B" });
  const received = payload(payloadContext);
  assert.throws(
    () => decodeProbeTitleFrames(framesForJson(canonicalProbePayload(received), expected), expected),
    (error) => expectCode(error, "PROBE_CONTEXT_MISMATCH")
  );
});

test("payload JSON profile metadata must match its frame metadata", () => {
  const expected = context();
  const received = payload(context({ profileId: PROFILE_B, profileName: "profile-b" }));
  assert.throws(
    () => decodeProbeTitleFrames(framesForJson(canonicalProbePayload(received), expected), expected),
    (error) => expectCode(error, "PROBE_CONTEXT_MISMATCH")
  );
});

function titleHarness() {
  const listeners = new Set<(title: string) => void>();
  let unsubscribeCount = 0;
  return {
    subscribe(listener: (title: string) => void) {
      listeners.add(listener);
      return () => { if (listeners.delete(listener)) unsubscribeCount += 1; };
    },
    emit(title: string) { for (const listener of [...listeners]) listener(title); },
    get listeners() { return listeners.size; },
    get unsubscribeCount() { return unsubscribeCount; }
  };
}

test("timeout returns a typed error and cleans timer/listener state", async () => {
  const harness = titleHarness();
  await assert.rejects(waitForProbePayload(harness.subscribe, context(), { timeoutMs: 10 }), (error) => expectCode(error, "PROBE_TIMEOUT"));
  assert.equal(harness.listeners, 0);
  assert.equal(harness.unsubscribeCount, 1);
});

test("abort returns a typed error and removes the listener", async () => {
  const harness = titleHarness();
  const controller = new AbortController();
  const waiting = waitForProbePayload(harness.subscribe, context(), { timeoutMs: 1000, signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, (error) => expectCode(error, "PROBE_ABORTED"));
  assert.equal(harness.listeners, 0);
  assert.equal(harness.unsubscribeCount, 1);
});

test("successful collection removes timer/listener state", async () => {
  const expected = context();
  const harness = titleHarness();
  const waiting = waitForProbePayload(harness.subscribe, expected, { timeoutMs: 1000 });
  for (const frame of allFrames(expected)) harness.emit(frame);
  assert.deepEqual(await waiting, payload(expected));
  assert.equal(harness.listeners, 0);
  assert.equal(harness.unsubscribeCount, 1);
});

test("a retry does not accept stale chunks from a previous attempt", async () => {
  const previous = context({ sessionId: "attempt-1" });
  const retry = context({ sessionId: "attempt-2" });
  const harness = titleHarness();
  const waiting = waitForProbePayload(harness.subscribe, retry, { timeoutMs: 1000 });
  harness.emit(allFrames(previous)[0]!);
  await assert.rejects(waiting, (error) => expectCode(error, "PROBE_CONTEXT_MISMATCH"));
  assert.equal(harness.listeners, 0);
});

test("profile mismatch is rejected before any registry run write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-transport-registry-"));
  const path = join(directory, "observed.json");
  try {
    await registerObservedProfile({
      profileId: PROFILE_A,
      profileName: "profile-a",
      createdJobId: "job-1",
      probeVersion: FINGERPRINT_PROBE_VERSION,
      probeHash: "probe-hash"
    }, path);
    const expected = context();
    const received = context({ profileId: PROFILE_B, profileName: "profile-b" });
    assert.throws(() => decodeProbeTitleFrames(allFrames(received), expected), (error) => expectCode(error, "PROBE_CONTEXT_MISMATCH"));
    const registry = await readObservedFingerprintRegistry(path);
    assert.equal(registry.entries[PROFILE_A]!.runs.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("exact row identity can register and bind transport to that exact profile ID", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-transport-identity-"));
  const path = join(directory, "observed.json");
  const row: ProfileRowSnapshot = {
    renderedText: "profile-a\nSettings\nRun\nready",
    cellTexts: ["profile-a", "Settings", "Run", "ready"],
    html: `<tr data-profile-id="${PROFILE_A}"><td>profile-a</td></tr>`,
    rowText: "profile-aSettingsRunready",
    connected: true
  };
  try {
    const identity = identityFromProfileRowSnapshot(row, "profile-a", PROFILE_A);
    const entry = await registerObservedProfile({
      profileId: identity.profileId,
      profileName: identity.profileName,
      createdJobId: "job-1",
      probeVersion: FINGERPRINT_PROBE_VERSION,
      probeHash: "probe-hash"
    }, path);
    const bound = fingerprintTransportContext(entry, { profileId: PROFILE_A, profileName: "profile-a", phase: "A" }, "session-1", "attempt-1");
    assert.deepEqual(bound, context());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
