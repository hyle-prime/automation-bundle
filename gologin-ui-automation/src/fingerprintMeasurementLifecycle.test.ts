import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Page } from "playwright";
import {
  decodeProbeContext,
  decodeProbeTitleFrames,
  encodeProbeContext,
  encodeProbeTitleFrames,
  FINGERPRINT_PROBE_VERSION,
  FingerprintProbeGenerationError,
  type ProbePayload,
  type ProbeTransportContext
} from "./core/fingerprintProbe.js";
import {
  FingerprintMeasurementError,
  FingerprintProbeTransportError,
  measureObservedFingerprint,
  type FingerprintMeasurementDependencies,
  type ProbeProcessSnapshot
} from "./core/fingerprintRuntimeService.js";
import {
  markObservedFingerprintUnknown,
  observedFingerprintSummary,
  readObservedFingerprintRegistry,
  registerObservedProfile
} from "./core/observedFingerprintRegistry.js";
import type {
  ObservedFingerprintRun,
  ObservedFingerprintValues,
  ObservedProfileEntry
} from "./core/fingerprintTypes.js";
import { DEFAULT_RUNTIME_SETTINGS } from "./core/types.js";
import { Logger, type LogRecord } from "./utils/logger.js";

const PROFILE_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const PROFILE_B = "bbbbbbbbbbbbbbbbbbbbbbbb";
const JOB_ID = "Job-Live-E2E-V3";
const ORIGINAL_URL = "https://user:password@example.test/path?token=credential-value";
const PROBE_PATH = "C:\\Users\\Huy\\AppData\\Local\\GoLogin UI Automation\\fingerprint-probe-1.2.1.html";

function values(): ObservedFingerprintValues {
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
    webglImageHash: "webgl-a"
  };
}

function entry(overrides: Partial<ObservedProfileEntry> = {}): ObservedProfileEntry {
  return {
    schemaVersion: 1,
    profileId: PROFILE_A,
    profileName: "Profile-UPPER-Name",
    storageMarkerId: "",
    createdJobId: JOB_ID,
    probeVersion: FINGERPRINT_PROBE_VERSION,
    probeHash: "probe-hash",
    goLoginVersion: "unknown",
    orbitaVersion: "unknown",
    chromiumVersion: "unknown",
    runs: [],
    status: "created",
    isolation: { profileIdUnique: true, storageMarkerUnique: false, storageMarkerStable: false, storageDirectoryUnique: false },
    distinctness: { comparableEnvironment: false, exactStableSignatureCollision: false, matchedProfileIds: [] },
    stability: { requiredRunsPresent: false, stableFields: [], volatileFields: [], environmentChanged: false },
    verification: "unknown",
    createdAt: "2026-07-12T00:00:00.000Z",
    updatedAt: "2026-07-12T00:00:00.000Z",
    ...overrides
  };
}

function probePayload(context: ProbeTransportContext): ProbePayload {
  return {
    probeVersion: FINGERPRINT_PROBE_VERSION,
    sessionId: context.sessionId,
    jobId: context.jobId,
    profileId: context.profileId,
    profileName: context.profileName,
    phase: context.phase,
    attemptId: context.attemptId,
    measuredAt: "2026-07-12T01:00:00.000Z",
    storageMarker: "storage-marker",
    values: values()
  };
}

function fakeRun(phase: "A" | "B" | "C" = "A"): ObservedFingerprintRun {
  return {
    phase,
    measuredAt: "2026-07-12T01:00:00.000Z",
    environment: {
      goLoginVersion: "4.3.9.170",
      orbitaVersion: "148.1.0-7",
      chromiumVersion: "148.0.7778.178",
      goLoginStartedAt: "2026-07-12T00:00:00.000Z",
      probeVersion: FINGERPRINT_PROBE_VERSION,
      probeHash: "probe-hash",
      displayResolution: "1920x1080",
      displayScalePercent: 100,
      monitorLabel: "DISPLAY1",
      windowMode: "maximized"
    },
    values: values(),
    storageDirectory: `C:\\profiles\\${PROFILE_A}`,
    storageMarkerId: "marker-id",
    stableSignature: "stable",
    volatileObservationSignature: "volatile",
    fullEvidenceHash: "evidence"
  };
}

interface FixtureOptions {
  currentEntry?: ObservedProfileEntry;
  ids?: string[];
  writeStartUrl?: (nextUrl: string) => Promise<string>;
  markUnknown?: FingerprintMeasurementDependencies["markUnknown"];
  ensureProbe?: FingerprintMeasurementDependencies["ensureProbe"];
  captureProcess?: FingerprintMeasurementDependencies["captureProcess"];
}

function fixture(options: FixtureOptions = {}) {
  const currentEntry = options.currentEntry ?? entry();
  const ids = [...(options.ids ?? ["Attempt-UPPER-01", "Session-UPPER-01"] )];
  const records: LogRecord[] = [];
  const writes: string[] = [];
  const markedErrors: Array<{
    code: string;
    phase?: string;
    retryable?: boolean;
    attemptId?: string;
    processExitCode?: number;
    signal?: string;
    severity?: "unknown" | "failed";
  }> = [];
  let startCount = 0;
  let stopCount = 0;
  let recordedRun: ObservedFingerprintRun | undefined;
  let clock = 1000;
  const page = {} as Page;
  const dependencies: Partial<FingerprintMeasurementDependencies> = {
    summary: async () => ({ registryPath: "test-registry.json", entries: [currentEntry] }),
    getPage: async () => page,
    readIdentity: async () => ({ profileId: currentEntry.profileId, profileName: currentEntry.profileName, status: "stopped" }),
    ensureProbe: options.ensureProbe ?? (async () => ({ path: PROBE_PATH, version: FINGERPRINT_PROBE_VERSION, hash: "probe-hash", source: "offline" })),
    readStartUrl: async () => ORIGINAL_URL,
    writeStartUrl: async (_page, _name, nextUrl) => {
      writes.push(nextUrl);
      if (options.writeStartUrl) return options.writeStartUrl(nextUrl);
      return nextUrl.startsWith("file:") ? nextUrl.toLowerCase() : nextUrl;
    },
    startProfile: async (_page, expected, operationToken) => {
      startCount += 1;
      return {
        identity: { profileId: expected.profileId, profileName: expected.profileName, status: "running" },
        operationToken,
        startedByOperation: true
      };
    },
    stopProfile: async () => { stopCount += 1; return "stopped"; },
    findExecutable: async () => "C:\\GoLogin\\GoLogin.exe",
    captureProcess: options.captureProcess ?? (async (context) => {
      const encoded = encodeProbeTitleFrames(probePayload(context), context);
      return {
        pid: 123,
        commandLine: `chrome.exe --user-data-dir=C:\\profiles\\${PROFILE_A}`,
        executablePath: "C:\\orbita\\chrome.exe",
        storageDirectory: `C:\\profiles\\${PROFILE_A}`,
        titles: [...encoded.dataFrames, encoded.completionFrame],
        goLoginVersion: "4.3.9.170",
        orbitaVersion: "148.1.0-7",
        chromiumVersion: "148.0.7778.178",
        goLoginStartedAt: "2026-07-12T00:00:00.000Z",
        displayResolution: "1920x1080",
        displayScalePercent: 100,
        monitorLabel: "DISPLAY1",
        windowMode: "maximized"
      } satisfies ProbeProcessSnapshot;
    }),
    decodePayload: (snapshot, context) => decodeProbeTitleFrames(snapshot.titles, context),
    writeRunEvidence: async () => "C:\\evidence\\run-A.json",
    recordRun: async (_profileId, run) => {
      recordedRun = run;
      return entry({ runs: [run], status: "verified", verification: "success", evidencePath: "C:\\evidence\\run-A.json" });
    },
    markUnknown: options.markUnknown ?? (async (_profileId, error) => {
      markedErrors.push(error);
      return entry({ runs: currentEntry.runs, status: "unknown", verification: "unknown", lastError: { ...error, at: "2026-07-12T01:00:00.000Z" } });
    }),
    newId: () => ids.shift() ?? `id-${clock}`,
    nowMs: () => { clock += 10; return clock; }
  };
  return {
    currentEntry,
    dependencies,
    records,
    writes,
    markedErrors,
    get startCount() { return startCount; },
    get stopCount() { return stopCount; },
    get recordedRun() { return recordedRun; }
  };
}

async function tempLogger(records: LogRecord[]) {
  const directory = await mkdtemp(join(tmpdir(), "gla-fingerprint-lifecycle-"));
  return { directory, logger: new Logger("fingerprint-lifecycle-test", directory, (record) => { records.push(record); }) };
}

const request = { profileId: PROFILE_A, profileName: "Profile-UPPER-Name", phase: "A" as const };
const settings = { ...DEFAULT_RUNTIME_SETTINGS, timeoutMs: 1000, restartIfNeeded: false };

test("probe generation failure is typed and terminal before URL mutation or profile start", async () => {
  const state = fixture({
    ensureProbe: async () => {
      throw new FingerprintProbeGenerationError("Generated probe JavaScript failed syntax validation.");
    }
  });
  const logs = await tempLogger(state.records);
  try {
    await assert.rejects(
      measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies),
      (error: unknown) => error instanceof FingerprintProbeGenerationError
        && error.code === "PROBE_GENERATION_FAILED"
        && error.retryable === false
    );
    assert.equal(state.writes.length, 0);
    assert.equal(state.startCount, 0);
    assert.equal(state.stopCount, 0);
    assert.equal(state.recordedRun, undefined);
    assert.equal(state.markedErrors[0]?.code, "PROBE_GENERATION_FAILED");
    assert.equal(state.markedErrors[0]?.retryable, false);
    assert.equal(state.records.filter((record) => record.event === "fingerprint:measurement-terminal").length, 1);
    const terminal = state.records.find((record) => record.event === "fingerprint:measurement-terminal");
    assert.equal(terminal?.status, "unknown");
    assert.equal((terminal?.details as { errorCode?: string })?.errorCode, "PROBE_GENERATION_FAILED");
    assert.equal(state.records.some((record) => record.event === "fingerprint:start-url-probe-write-start"), false);
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("collector exit 1 with no frames records a typed error and still stops plus rolls back", async () => {
  const state = fixture({
    captureProcess: async () => {
      throw Object.assign(new Error("Probe title evidence incomplete (0/0; completion=False)"), { code: 1, signal: null });
    }
  });
  const logs = await tempLogger(state.records);
  try {
    await assert.rejects(
      measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies),
      (error: unknown) => error instanceof FingerprintProbeTransportError
        && error.code === "PROBE_TRANSPORT_NO_FRAMES"
        && error.processExitCode === 1
    );
    assert.equal(state.startCount, 1);
    assert.equal(state.stopCount, 1);
    assert.equal(state.writes.length, 2);
    assert.equal(state.recordedRun, undefined);
    assert.equal(state.markedErrors[0]?.code, "PROBE_TRANSPORT_NO_FRAMES");
    assert.equal(state.markedErrors[0]?.processExitCode, 1);
    assert.equal(state.markedErrors[0]?.retryable, true);
    const terminals = state.records.filter((record) => record.event === "fingerprint:measurement-terminal");
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0]?.status, "unknown");
    assert.partialDeepStrictEqual(terminals[0]?.details, {
      errorCode: "PROBE_TRANSPORT_NO_FRAMES",
      processExitCode: 1,
      retryable: true,
      runRecorded: false,
      startUrlRestored: true,
      profileStopped: true
    });
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("transport failure in Run B preserves the valid Run A evidence", async () => {
  const runA = fakeRun("A");
  const state = fixture({
    currentEntry: entry({ runs: [runA], status: "initial_measured", verification: "unknown" }),
    captureProcess: async () => {
      throw Object.assign(new Error("Probe title evidence incomplete (0/0; completion=False)"), { code: 1 });
    }
  });
  const logs = await tempLogger(state.records);
  try {
    await assert.rejects(
      measureObservedFingerprint({ ...request, phase: "B" }, settings, logs.logger, undefined, state.dependencies),
      (error: unknown) => error instanceof FingerprintProbeTransportError
        && error.code === "PROBE_TRANSPORT_NO_FRAMES"
    );
    assert.equal(state.recordedRun, undefined);
    assert.equal(state.markedErrors[0]?.phase, "B");
    assert.equal(state.currentEntry.runs[0], runA);
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("probe URL write failure marks the real registry unknown with typed retryable lastError", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-fingerprint-registry-lifecycle-"));
  const path = join(directory, "observed.json");
  const logs = await tempLogger([]);
  try {
    await registerObservedProfile({ profileId: PROFILE_A, profileName: request.profileName, createdJobId: JOB_ID, probeVersion: FINGERPRINT_PROBE_VERSION, probeHash: "probe-hash" }, path);
    const state = fixture({
      writeStartUrl: async (nextUrl) => {
        if (nextUrl.startsWith("file:")) throw new Error("simulated persistence write failure");
        return nextUrl;
      },
      markUnknown: (profileId, error) => markObservedFingerprintUnknown(profileId, error, path)
    });
    state.dependencies.summary = () => observedFingerprintSummary(path);
    await assert.rejects(
      measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies),
      (error) => error instanceof FingerprintMeasurementError && error.code === "PROBE_URL_PERSISTENCE_FAILED"
    );
    const registry = await readObservedFingerprintRegistry(path);
    const saved = registry.entries[PROFILE_A]!;
    assert.equal(saved.status, "unknown");
    assert.equal(saved.verification, "unknown");
    assert.equal(saved.runs.length, 0);
    assert.deepEqual(
      { code: saved.lastError?.code, phase: saved.lastError?.phase, retryable: saved.lastError?.retryable, attemptId: saved.lastError?.attemptId },
      { code: "PROBE_URL_PERSISTENCE_FAILED", phase: "A", retryable: true, attemptId: "Attempt-UPPER-01" }
    );
    assert.equal(typeof saved.lastError?.timestamp, "string");
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("semantic read-back mismatch is unknown, logs decoded fields, and never starts or records a run", async () => {
  const state = fixture({
    writeStartUrl: async (nextUrl) => {
      if (!nextUrl.startsWith("file:")) return nextUrl;
      const url = new URL(nextUrl);
      const context = decodeProbeContext(url.searchParams.get("ctx")!);
      url.searchParams.set("ctx", encodeProbeContext({ ...context, profileId: PROFILE_B }));
      return url.href.toLowerCase();
    }
  });
  const logs = await tempLogger(state.records);
  try {
    await assert.rejects(measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies));
    assert.equal(state.startCount, 0);
    assert.equal(state.recordedRun, undefined);
    assert.equal(state.markedErrors[0]?.code, "PROBE_URL_PERSISTENCE_FAILED");
    const readBack = state.records.find((record) => record.event === "fingerprint:start-url-probe-readback")!;
    assert.equal((readBack.details as Record<string, unknown>).decodedProfileId, PROFILE_B);
    assert.equal((readBack.details as Record<string, unknown>).decodedJobId, JOB_ID);
    assert.equal((readBack.details as Record<string, unknown>).decodedPhase, "A");
    assert.equal((readBack.details as Record<string, unknown>).semanticMatch, false);
    assert.equal(state.records.filter((record) => record.event === "fingerprint:measurement-terminal").length, 1);
    assert.notEqual(state.records.at(-1)?.status, "success");
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("rollback success is read back and logged after a persistence failure", async () => {
  const state = fixture({
    writeStartUrl: async (nextUrl) => {
      if (nextUrl.startsWith("file:")) throw new Error("mutation failed");
      return nextUrl;
    }
  });
  const logs = await tempLogger(state.records);
  try {
    await assert.rejects(measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies));
    assert.deepEqual(
      state.records.filter((record) => record.event?.startsWith("fingerprint:start-url-rollback")).map((record) => record.event),
      ["fingerprint:start-url-rollback-start", "fingerprint:start-url-rollback-readback", "fingerprint:start-url-rollback-complete"]
    );
    const terminal = state.records.find((record) => record.event === "fingerprint:measurement-terminal")!;
    assert.equal((terminal.details as Record<string, unknown>).startUrlRestored, true);
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("rollback failure preserves both mutation and rollback errors", async () => {
  const state = fixture({ writeStartUrl: async () => { throw new Error("write failed"); } });
  const logs = await tempLogger(state.records);
  try {
    await assert.rejects(
      measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies),
      (error) => error instanceof AggregateError && error.errors.length === 2
    );
    assert.ok(state.records.some((record) => record.event === "fingerprint:start-url-rollback-failed"));
    const terminal = state.records.find((record) => record.event === "fingerprint:measurement-terminal")!;
    assert.equal(terminal.status, "failed");
    assert.equal((terminal.details as Record<string, unknown>).startUrlRestored, false);
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("success lifecycle logs all required stages without raw URL credentials or GLAFP2 chunks", async () => {
  const state = fixture();
  const logs = await tempLogger(state.records);
  try {
    const result = await measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies);
    assert.equal(result.verification, "success");
    assert.equal(state.startCount, 1);
    assert.equal(state.stopCount, 1);
    assert.ok(state.recordedRun);
    const required = [
      "fingerprint:measurement-start",
      "fingerprint:start-url-original-read",
      "fingerprint:probe-context-created",
      "fingerprint:start-url-probe-write-start",
      "fingerprint:start-url-probe-readback",
      "fingerprint:profile-identity-verified",
      "fingerprint:profile-start-requested",
      "fingerprint:profile-start-confirmed",
      "fingerprint:transport-start",
      "fingerprint:transport-complete",
      "fingerprint:registry-write",
      "fingerprint:profile-stop-requested",
      "fingerprint:profile-stop-confirmed",
      "fingerprint:start-url-rollback-start",
      "fingerprint:start-url-rollback-readback",
      "fingerprint:start-url-rollback-complete",
      "fingerprint:measurement-terminal"
    ];
    for (const event of required) assert.ok(state.records.some((record) => record.event === event), `missing ${event}`);
    assert.equal(state.records.filter((record) => record.event === "fingerprint:measurement-terminal").length, 1);
    assert.ok(state.records.every((record) => record.attemptId === "Attempt-UPPER-01"));
    assert.ok(state.records.every((record) => record.jobId === JOB_ID && record.profileId === PROFILE_A && record.phase === "A"));
    assert.ok(state.records.every((record) => record.sessionId === "Session-UPPER-01"));
    const raw = await readFile(logs.logger.logPath, "utf8");
    assert.doesNotMatch(raw, /credential-value|user:password|GLAFP2\|DATA\||storage-marker/);
    assert.doesNotMatch(raw, /"password"|"totp"|"apiKey"|"proxyCredential"/i);
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("failure lifecycle has one typed terminal event and no success promotion", async () => {
  const state = fixture({ writeStartUrl: async (nextUrl) => nextUrl.startsWith("file:") ? "https://wrong.example/" : nextUrl });
  const logs = await tempLogger(state.records);
  try {
    await assert.rejects(measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies));
    const terminals = state.records.filter((record) => record.event === "fingerprint:measurement-terminal");
    assert.equal(terminals.length, 1);
    assert.equal((terminals[0]!.details as Record<string, unknown>).errorCode, "PROBE_URL_PERSISTENCE_FAILED");
    assert.equal((terminals[0]!.details as Record<string, unknown>).runRecorded, false);
    assert.notEqual(terminals[0]!.status, "success");
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("existing run evidence is preserved when a later phase persistence attempt fails", async () => {
  const existingRun = fakeRun("A");
  const current = entry({ runs: [existingRun], status: "awaiting_gologin_restart" });
  let marked: ObservedProfileEntry | undefined;
  const state = fixture({
    currentEntry: current,
    writeStartUrl: async (nextUrl) => {
      if (nextUrl.startsWith("file:")) throw new Error("persistence failed");
      return nextUrl;
    },
    markUnknown: async (_profileId, error) => {
      marked = entry({ runs: [existingRun], status: "unknown", verification: "unknown", lastError: { ...error, at: "now" } });
      return marked;
    }
  });
  const logs = await tempLogger(state.records);
  try {
    await assert.rejects(measureObservedFingerprint({ ...request, phase: "B" }, settings, logs.logger, undefined, state.dependencies));
    assert.equal(marked?.runs.length, 1);
    assert.equal(marked?.runs[0], existingRun);
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});

test("two attempts for one profile have distinct and internally consistent attempt IDs", async () => {
  const state = fixture({ ids: ["attempt-1", "session-1", "attempt-2", "session-2"] });
  const logs = await tempLogger(state.records);
  try {
    await measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies);
    await measureObservedFingerprint(request, settings, logs.logger, undefined, state.dependencies);
    const starts = state.records.filter((record) => record.event === "fingerprint:measurement-start");
    assert.deepEqual(starts.map((record) => record.attemptId), ["attempt-1", "attempt-2"]);
    for (const attemptId of ["attempt-1", "attempt-2"]) {
      const records = state.records.filter((record) => record.attemptId === attemptId);
      assert.ok(records.length > 5);
      assert.equal(new Set(records.map((record) => record.attemptId)).size, 1);
      assert.equal(records.filter((record) => record.event === "fingerprint:measurement-terminal").length, 1);
    }
  } finally {
    await rm(logs.directory, { recursive: true, force: true });
  }
});
