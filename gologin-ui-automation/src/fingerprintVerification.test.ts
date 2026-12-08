import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reserveAccountAssignments } from "./core/accountAssignmentLedger.js";
import {
  environmentsComparable,
  FINGERPRINT_CLASSIFICATION_VERSION,
  FINGERPRINT_FIELD_CLASSIFICATION,
  fullEvidenceHash,
  stableSignature,
  volatileObservationSignature
} from "./core/fingerprintFields.js";
import { ensureFingerprintProbe, FINGERPRINT_PROBE_VERSION } from "./core/fingerprintProbe.js";
import {
  observedFingerprintSummary,
  markObservedFingerprintUnknown,
  readObservedFingerprintRegistry,
  recordObservedFingerprintRun,
  registerObservedProfile
} from "./core/observedFingerprintRegistry.js";
import { quickCreateCompletionStatus, QUICK_CREATE_ACCOUNT_POLICY } from "./core/quickCreateService.js";
import type {
  MeasurementEnvironment,
  ObservedFingerprintRun,
  ObservedFingerprintValues
} from "./core/types.js";
import {
  identityFromProfileRowSnapshot,
  ProfileIdentityError,
  type ProfileRowSnapshot,
  validateFreshProfileRowSnapshots,
  validateProfileIdentityEvidence
} from "./gologin/profileRuntime.js";

const IDS = [
  "aaaaaaaaaaaaaaaaaaaaaaaa",
  "bbbbbbbbbbbbbbbbbbbbbbbb",
  "cccccccccccccccccccccccc",
  "dddddddddddddddddddddddd",
  "eeeeeeeeeeeeeeeeeeeeeeee",
  "ffffffffffffffffffffffff"
];

function environment(overrides: Partial<MeasurementEnvironment> = {}): MeasurementEnvironment {
  return {
    goLoginVersion: "4.3.9.170",
    goLoginStartedAt: "2026-07-11T10:00:00.000Z",
    orbitaVersion: "148.1.0-7",
    chromiumVersion: "148.0.7778.178",
    probeVersion: FINGERPRINT_PROBE_VERSION,
    probeHash: "probe-hash",
    displayResolution: "1920x1080",
    displayScalePercent: 100,
    monitorLabel: "DISPLAY1",
    windowMode: "maximized",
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
    webglVendor: "Google Inc. (Intel)",
    webglRenderer: "ANGLE Intel A",
    webglImageHash: "webgl-a",
    ...overrides
  };
}

function run(
  phase: "A" | "B" | "C",
  marker: string,
  storageDirectory: string,
  fieldOverrides: Partial<ObservedFingerprintValues> = {},
  environmentOverrides: Partial<MeasurementEnvironment> = {}
): ObservedFingerprintRun {
  const observed = values(fieldOverrides);
  const base = {
    phase,
    measuredAt: `2026-07-11T1${phase === "A" ? "1" : phase === "B" ? "2" : "3"}:00:00.000Z`,
    environment: environment(environmentOverrides),
    values: observed,
    storageDirectory,
    storageMarkerId: marker
  };
  return {
    ...base,
    stableSignature: stableSignature(observed),
    volatileObservationSignature: volatileObservationSignature(observed),
    fullEvidenceHash: fullEvidenceHash(base)
  };
}

async function tempRegistry(): Promise<{ directory: string; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "gla-fingerprint-"));
  return { directory, path: join(directory, "observed.json") };
}

async function register(path: string, profileId: string, profileName: string) {
  return registerObservedProfile({
    profileId,
    profileName,
    createdJobId: "job-test",
    probeVersion: FINGERPRINT_PROBE_VERSION,
    probeHash: "probe-hash"
  }, path);
}

test("field classification is versioned and separates stable from environment-sensitive fields", () => {
  assert.equal(FINGERPRINT_CLASSIFICATION_VERSION, 1);
  assert.equal(FINGERPRINT_FIELD_CLASSIFICATION.userAgent, "required_stable");
  assert.equal(FINGERPRINT_FIELD_CLASSIFICATION.canvasHash, "environment_sensitive");
  assert.equal(FINGERPRINT_FIELD_CLASSIFICATION.screen, "environment_sensitive");
  assert.equal(FINGERPRINT_FIELD_CLASSIFICATION.viewport, "environment_sensitive");
});

test("screen and viewport are distinct evidence and volatile changes do not change stable identity", () => {
  const first = values();
  const second = values({
    canvasHash: "canvas-b",
    screen: { ...first.screen, width: 1536 },
    viewport: { ...first.viewport, innerWidth: 1516 }
  });
  assert.notDeepEqual(first.screen, first.viewport);
  assert.equal(stableSignature(first), stableSignature(second));
  assert.notEqual(volatileObservationSignature(first), volatileObservationSignature(second));
});

test("offline probe declares a blocking CSP, separates dimensions, and contains no network client", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-probe-"));
  try {
    const artifact = await ensureFingerprintProbe(join(directory, "probe.html"));
    assert.match(artifact.source, /connect-src 'none'/);
    assert.match(artifact.source, /availWidth/);
    assert.match(artifact.source, /innerWidth/);
    assert.match(artifact.source, /outerWidth/);
    assert.doesNotMatch(artifact.source, /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/);
    assert.equal((await readFile(artifact.path, "utf8")), artifact.source);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("profile ID and storage marker are unique and stable for independent profiles", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await register(state.path, IDS[1]!, "profile-002");
    for (const phase of ["A", "B", "C"] as const) {
      await recordObservedFingerprintRun(IDS[0]!, run(phase, "marker-1", `C:\\profiles\\${IDS[0]}`), "evidence-1", state.path);
      await recordObservedFingerprintRun(IDS[1]!, run(phase, "marker-2", `C:\\profiles\\${IDS[1]}`, { hardwareConcurrency: 16 }), "evidence-2", state.path);
    }
    const summary = await observedFingerprintSummary(state.path);
    assert.equal(summary.entries.length, 2);
    assert.ok(summary.entries.every((entry) => Object.values(entry.isolation).every(Boolean)));
    assert.ok(summary.entries.every((entry) => entry.verification === "success"));
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("shared storage directory is a hard isolation failure", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await register(state.path, IDS[1]!, "profile-002");
    await recordObservedFingerprintRun(IDS[0]!, run("A", "marker-1", "C:\\profiles\\shared"), "one", state.path);
    await recordObservedFingerprintRun(IDS[1]!, run("A", "marker-2", "C:\\profiles\\shared"), "two", state.path);
    const entries = (await observedFingerprintSummary(state.path)).entries;
    assert.ok(entries.every((entry) => entry.verification === "failed"));
    assert.ok(entries.every((entry) => !entry.isolation.storageDirectoryUnique));
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("shared storage marker is a hard isolation failure", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await register(state.path, IDS[1]!, "profile-002");
    await recordObservedFingerprintRun(IDS[0]!, run("A", "shared-marker", `C:\\profiles\\${IDS[0]}`), "one", state.path);
    await recordObservedFingerprintRun(IDS[1]!, run("A", "shared-marker", `C:\\profiles\\${IDS[1]}`), "two", state.path);
    assert.ok((await observedFingerprintSummary(state.path)).entries.every((entry) => entry.verification === "failed"));
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("Canvas collision alone does not fail profiles", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await register(state.path, IDS[1]!, "profile-002");
    for (const phase of ["A", "B", "C"] as const) {
      await recordObservedFingerprintRun(IDS[0]!, run(phase, "m1", `C:\\profiles\\${IDS[0]}`, { canvasHash: "shared", hardwareConcurrency: 8 }), "one", state.path);
      await recordObservedFingerprintRun(IDS[1]!, run(phase, "m2", `C:\\profiles\\${IDS[1]}`, { canvasHash: "shared", hardwareConcurrency: 16 }), "two", state.path);
    }
    const entries = (await observedFingerprintSummary(state.path)).entries;
    assert.ok(entries.every((entry) => entry.verification === "success"));
    assert.ok(entries.every((entry) => !entry.distinctness.exactStableSignatureCollision));
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("Canvas change after GoLogin restart creates partial without a new stable identity", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    const a = run("A", "marker", `C:\\profiles\\${IDS[0]}`);
    const b = run("B", "marker", `C:\\profiles\\${IDS[0]}`);
    const c = run("C", "marker", `C:\\profiles\\${IDS[0]}`, { canvasHash: "changed" });
    await recordObservedFingerprintRun(IDS[0]!, a, "a", state.path);
    await recordObservedFingerprintRun(IDS[0]!, b, "b", state.path);
    const entry = await recordObservedFingerprintRun(IDS[0]!, c, "c", state.path);
    assert.equal(entry.verification, "partial");
    assert.equal(a.stableSignature, c.stableSignature);
    assert.ok(entry.stability.volatileFields.includes("canvasHash"));
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("required stable field change in a comparable environment creates partial", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await recordObservedFingerprintRun(IDS[0]!, run("A", "marker", `C:\\profiles\\${IDS[0]}`), "a", state.path);
    await recordObservedFingerprintRun(IDS[0]!, run("B", "marker", `C:\\profiles\\${IDS[0]}`), "b", state.path);
    const entry = await recordObservedFingerprintRun(IDS[0]!, run("C", "marker", `C:\\profiles\\${IDS[0]}`, { platform: "Linux x86_64" }), "c", state.path);
    assert.equal(entry.verification, "partial");
    assert.ok(entry.stability.volatileFields.includes("platform"));
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("environment change produces unknown instead of a collision or instability claim", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await recordObservedFingerprintRun(IDS[0]!, run("A", "marker", `C:\\profiles\\${IDS[0]}`), "a", state.path);
    await recordObservedFingerprintRun(IDS[0]!, run("B", "marker", `C:\\profiles\\${IDS[0]}`), "b", state.path);
    const entry = await recordObservedFingerprintRun(IDS[0]!, run("C", "marker", `C:\\profiles\\${IDS[0]}`, {}, { monitorLabel: "DISPLAY2" }), "c", state.path);
    assert.equal(entry.verification, "unknown");
    assert.equal(entry.stability.environmentChanged, true);
    assert.equal(environmentsComparable(environment(), environment({ monitorLabel: "DISPLAY2" })), false);
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("probe version/hash mismatch is rejected from exact comparison", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await assert.rejects(
      recordObservedFingerprintRun(IDS[0]!, run("A", "marker", `C:\\profiles\\${IDS[0]}`, {}, { probeHash: "other" }), "a", state.path),
      /version\/hash mismatch/
    );
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("tampered full evidence integrity hash is rejected", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    const tampered = { ...run("A", "marker", `C:\\profiles\\${IDS[0]}`), fullEvidenceHash: "tampered" };
    await assert.rejects(
      recordObservedFingerprintRun(IDS[0]!, tampered, "a", state.path),
      /does not match its schema/
    );
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("exact stable-signature collision is detected only in a comparable environment", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await register(state.path, IDS[1]!, "profile-002");
    for (const phase of ["A", "B", "C"] as const) {
      await recordObservedFingerprintRun(IDS[0]!, run(phase, "m1", `C:\\profiles\\${IDS[0]}`), "one", state.path);
      await recordObservedFingerprintRun(IDS[1]!, run(phase, "m2", `C:\\profiles\\${IDS[1]}`, { canvasHash: "different-volatile" }), "two", state.path);
    }
    const entries = (await observedFingerprintSummary(state.path)).entries;
    assert.ok(entries.every((entry) => entry.distinctness.exactStableSignatureCollision));
    assert.ok(entries.every((entry) => entry.verification === "partial"));
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("only shared UA or timezone is not a collision", () => {
  const first = values({ hardwareConcurrency: 8 });
  const second = values({ hardwareConcurrency: 16 });
  assert.equal(first.userAgent, second.userAgent);
  assert.equal(first.timezone, second.timezone);
  assert.notEqual(stableSignature(first), stableSignature(second));
});

test("missing Run C never reports success and five pass plus one unknown makes batch partial", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await recordObservedFingerprintRun(IDS[0]!, run("A", "marker", `C:\\profiles\\${IDS[0]}`), "a", state.path);
    const entry = await recordObservedFingerprintRun(IDS[0]!, run("B", "marker", `C:\\profiles\\${IDS[0]}`), "b", state.path);
    assert.equal(entry.verification, "unknown");
    assert.equal(entry.status, "awaiting_gologin_restart");
    assert.equal(quickCreateCompletionStatus({ success: 6, failed: 0, unknown: 0 }, undefined, false, "unknown"), "partial");
    assert.equal(quickCreateCompletionStatus({ success: 1, failed: 0, unknown: 0 }, undefined, false, "failed"), "failed");
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("measurement retry replaces a phase and never creates a new profile entry", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await recordObservedFingerprintRun(IDS[0]!, run("A", "marker", `C:\\profiles\\${IDS[0]}`), "first", state.path);
    const entry = await recordObservedFingerprintRun(IDS[0]!, run("A", "marker", `C:\\profiles\\${IDS[0]}`, { canvasHash: "retry" }), "retry", state.path);
    assert.equal(entry.runs.length, 1);
    assert.equal((await observedFingerprintSummary(state.path)).entries.length, 1);
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("unknown retry preserves previously successful evidence", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await recordObservedFingerprintRun(IDS[0]!, run("A", "marker", `C:\\profiles\\${IDS[0]}`), "a", state.path);
    const entry = await markObservedFingerprintUnknown(IDS[0]!, {
      code: "PROFILE_ID_MISMATCH",
      message: "Expected profile identity was not verified."
    }, state.path);
    assert.equal(entry.verification, "unknown");
    assert.equal(entry.runs.length, 1);
    assert.equal(entry.lastError?.code, "PROFILE_ID_MISMATCH");
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("updating profile B never returns profile A with a failed attempt to created", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await register(state.path, IDS[1]!, "profile-002");
    const failedAt = await markObservedFingerprintUnknown(IDS[0]!, {
      code: "PROBE_TRANSPORT_NO_FRAMES",
      message: "No frame was received.",
      phase: "A",
      retryable: true,
      attemptId: "attempt-a",
      processExitCode: 1
    }, state.path);
    await markObservedFingerprintUnknown(IDS[1]!, {
      code: "PROBE_TRANSPORT_TIMEOUT",
      message: "Timed out.",
      phase: "A",
      retryable: true,
      attemptId: "attempt-b"
    }, state.path);
    const entryA = (await observedFingerprintSummary(state.path)).entries.find((entry) => entry.profileId === IDS[0]);
    assert.equal(entryA?.status, "unknown");
    assert.equal(entryA?.verification, "unknown");
    assert.deepEqual(entryA?.lastError, failedAt.lastError);
    assert.equal(entryA?.lastError?.processExitCode, 1);
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("fatal cleanup failure remains failed after another registry update and reload", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await markObservedFingerprintUnknown(IDS[0]!, {
      code: "START_URL_ROLLBACK_FAILED",
      message: "Rollback failed.",
      phase: "A",
      retryable: true,
      attemptId: "attempt-fatal",
      severity: "failed"
    }, state.path);
    await register(state.path, IDS[1]!, "profile-002");
    const reloaded = await readObservedFingerprintRegistry(state.path);
    assert.equal(reloaded.entries[IDS[0]!]?.status, "failed");
    assert.equal(reloaded.entries[IDS[0]!]?.verification, "failed");
    assert.equal(reloaded.entries[IDS[0]!]?.lastError?.code, "START_URL_ROLLBACK_FAILED");
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("successful retry of the failed phase supersedes lastError", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await markObservedFingerprintUnknown(IDS[0]!, {
      code: "PROBE_TRANSPORT_NO_FRAMES",
      message: "No frame was received.",
      phase: "A",
      retryable: true,
      attemptId: "attempt-old"
    }, state.path);
    const retried = await recordObservedFingerprintRun(
      IDS[0]!,
      run("A", "marker", `C:\\profiles\\${IDS[0]}`),
      "retry-evidence",
      state.path
    );
    assert.equal(retried.lastError, undefined);
    assert.equal(retried.status, "initial_measured");
    assert.equal(retried.runs.length, 1);
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("success in another phase does not silently clear the previous phase error", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await recordObservedFingerprintRun(IDS[0]!, run("A", "marker", `C:\\profiles\\${IDS[0]}`), "a", state.path);
    await markObservedFingerprintUnknown(IDS[0]!, {
      code: "PROBE_TRANSPORT_INCOMPLETE",
      message: "Run B incomplete.",
      phase: "B",
      retryable: true,
      attemptId: "attempt-b"
    }, state.path);
    const unrelated = await recordObservedFingerprintRun(
      IDS[0]!,
      run("A", "marker", `C:\\profiles\\${IDS[0]}`, { canvasHash: "a-retry" }),
      "a-retry",
      state.path
    );
    assert.equal(unrelated.lastError?.phase, "B");
    assert.equal(unrelated.status, "unknown");
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("collision reevaluation preserves another profile error state", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await register(state.path, IDS[1]!, "profile-002");
    await markObservedFingerprintUnknown(IDS[0]!, {
      code: "PROBE_TRANSPORT_NO_FRAMES",
      message: "No frame was received.",
      phase: "A",
      attemptId: "attempt-a"
    }, state.path);
    for (const phase of ["A", "B", "C"] as const) {
      await recordObservedFingerprintRun(IDS[1]!, run(phase, "marker-b", `C:\\profiles\\${IDS[1]}`), `b-${phase}`, state.path);
    }
    const entryA = (await observedFingerprintSummary(state.path)).entries.find((entry) => entry.profileId === IDS[0]);
    assert.equal(entryA?.status, "unknown");
    assert.equal(entryA?.lastError?.attemptId, "attempt-a");
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("registered profile with no run and no failed attempt remains created", async () => {
  const state = await tempRegistry();
  try {
    const entry = await register(state.path, IDS[0]!, "profile-001");
    assert.equal(entry.status, "created");
    assert.equal(entry.lastError, undefined);
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("reload normalizes a legacy created status when lastError exists", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await markObservedFingerprintUnknown(IDS[0]!, {
      code: "PROBE_TRANSPORT_NO_FRAMES",
      message: "No frame was received.",
      phase: "A",
      attemptId: "attempt-legacy"
    }, state.path);
    const persisted = JSON.parse(await readFile(state.path, "utf8")) as {
      entries: Record<string, { status: string }>;
    };
    persisted.entries[IDS[0]!]!.status = "created";
    await writeFile(state.path, JSON.stringify(persisted), "utf8");
    const reloaded = await readObservedFingerprintRegistry(state.path);
    assert.equal(reloaded.entries[IDS[0]!]!.status, "unknown");
    assert.equal(reloaded.entries[IDS[0]!]!.lastError?.attemptId, "attempt-legacy");
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("one profile ID cannot be registered to a different profile name", async () => {
  const state = await tempRegistry();
  try {
    await register(state.path, IDS[0]!, "profile-001");
    await assert.rejects(register(state.path, IDS[0]!, "profile-002"), /already registered/);
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("registry concurrent writes preserve every profile", async () => {
  const state = await tempRegistry();
  try {
    await Promise.all(IDS.slice(0, 5).map((id, index) => register(state.path, id, `profile-00${index + 1}`)));
    assert.equal((await observedFingerprintSummary(state.path)).entries.length, 5);
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("malformed registry is backed up and never overwritten", async () => {
  const state = await tempRegistry();
  try {
    await writeFile(state.path, "{malformed", "utf8");
    await assert.rejects(readObservedFingerprintRegistry(state.path), /backed up/);
    assert.equal(await readFile(state.path, "utf8"), "{malformed");
    assert.ok((await readdir(state.directory)).some((name) => name.includes(".corrupt-") && name.endsWith(".bak")));
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("one account can be assigned to three profiles while registry remains account-free", async () => {
  const state = await tempRegistry();
  try {
    const account = { username: "test@example.invalid", password: "not-real", totpSecret: "TESTONLY" };
    const assignments = await reserveAccountAssignments(
      ["profile-001", "profile-002", "profile-003"].map((profile) => ({ account, profile })),
      {
        allowAccountReuse: QUICK_CREATE_ACCOUNT_POLICY.allowAccountReuse,
        paths: { secretPath: join(state.directory, "secret.json"), ledgerPath: join(state.directory, "ledger.json") }
      }
    );
    assert.equal(QUICK_CREATE_ACCOUNT_POLICY.requireUniqueAccount, false);
    assert.equal(assignments.length, 3);
    await Promise.all(IDS.slice(0, 3).map((id, index) => register(state.path, id, `profile-00${index + 1}`)));
    const registryText = await readFile(state.path, "utf8");
    assert.doesNotMatch(registryText, /test@example|not-real|TESTONLY|correlationId|password|totp|loginResult|proxyCredential/i);
  } finally {
    await rm(state.directory, { recursive: true, force: true });
  }
});

test("row reorder or expected profile ID mismatch stops before an action is selected", () => {
  const reordered = { exactName: "profile-002", profileId: IDS[1]!, rowText: "profile-002\nRun\nready" };
  assert.throws(
    () => validateProfileIdentityEvidence(reordered, "profile-001", IDS[0]),
    (error) => error instanceof ProfileIdentityError && error.code === "PROFILE_NAME_MISMATCH"
  );
  assert.throws(
    () => validateProfileIdentityEvidence({ ...reordered, exactName: "profile-001" }, "profile-001", IDS[0]),
    (error) => error instanceof ProfileIdentityError && error.code === "PROFILE_ID_MISMATCH"
  );
});

function rowSnapshot(
  name: string,
  id = IDS[0]!,
  overrides: Partial<ProfileRowSnapshot> = {}
): ProfileRowSnapshot {
  return {
    renderedText: `${name}\r\nSettings\r\nRun\r\nready\r\nAdd note\r\n-\r\nChoose location or proxy`,
    cellTexts: [],
    html: `<div class="gologin-table-row" data-profile-id="${id}"></div>`,
    rowText: `${name}\nSettings\nRun\nready`,
    connected: true,
    ...overrides
  };
}

test("real GoLogin rendered row identity ignores concatenated textContent evidence", () => {
  const snapshot = rowSnapshot("fp-runtime-e2e-01", IDS[0], {
    renderedText: "fp-runtime-e2e-01\nSettings\nRun\nready\nAdd note\n-\nChoose location or proxy"
  });
  const identity = identityFromProfileRowSnapshot(snapshot, "fp-runtime-e2e-01", IDS[0]);
  assert.equal(identity.profileName, "fp-runtime-e2e-01");
  assert.equal(identity.profileId, IDS[0]);
});

test("identity mismatch cases fail closed before start, stop, or click", () => {
  let clicks = 0;
  let starts = 0;
  let stops = 0;
  const act = (initial: ProfileRowSnapshot, fresh: ProfileRowSnapshot, name: string, id: string) => {
    validateFreshProfileRowSnapshots(initial, fresh, name, id);
    clicks += 1;
    starts += 1;
    stops += 1;
  };

  assert.throws(
    () => act(rowSnapshot("fp-runtime-e2e-02"), rowSnapshot("fp-runtime-e2e-02"), "fp-runtime-e2e-01", IDS[0]!),
    (error) => error instanceof ProfileIdentityError && error.code === "PROFILE_NAME_MISMATCH"
  );
  assert.throws(
    () => act(rowSnapshot("fp-runtime-e2e-01", IDS[1]), rowSnapshot("fp-runtime-e2e-01", IDS[1]), "fp-runtime-e2e-01", IDS[0]!),
    (error) => error instanceof ProfileIdentityError && error.code === "PROFILE_ID_MISMATCH"
  );
  assert.throws(
    () => act(rowSnapshot("profile-010"), rowSnapshot("profile-010"), "profile-01", IDS[0]!),
    (error) => error instanceof ProfileIdentityError && error.code === "PROFILE_NAME_MISMATCH"
  );
  assert.equal(clicks, 0);
  assert.equal(starts, 0);
  assert.equal(stops, 0);
});

test("fresh row reorder aborts and disconnected row fails closed", () => {
  let clicks = 0;
  const initial = rowSnapshot("fp-runtime-e2e-01", IDS[0]);
  assert.throws(
    () => {
      validateFreshProfileRowSnapshots(initial, rowSnapshot("fp-runtime-e2e-02", IDS[1]), "fp-runtime-e2e-01", IDS[0]!);
      clicks += 1;
    },
    (error) => error instanceof ProfileIdentityError
      && (error.code === "PROFILE_NAME_MISMATCH" || error.code === "PROFILE_ID_MISMATCH")
  );
  assert.throws(
    () => {
      validateFreshProfileRowSnapshots(initial, rowSnapshot("fp-runtime-e2e-01", IDS[0], { connected: false }), "fp-runtime-e2e-01", IDS[0]!);
      clicks += 1;
    },
    (error) => error instanceof ProfileIdentityError && error.code === "PROFILE_ROW_DISCONNECTED"
  );
  assert.equal(clicks, 0);
});

test("rendered identity normalizes CRLF and edge whitespace without fuzzy internal matching", () => {
  const valid = rowSnapshot("fp-runtime-e2e-01", IDS[0], {
    renderedText: "  fp-runtime-e2e-01  \r\n\r\n Settings \r\n Run "
  });
  assert.equal(identityFromProfileRowSnapshot(valid, "fp-runtime-e2e-01", IDS[0]).profileName, "fp-runtime-e2e-01");
  const internalWhitespace = rowSnapshot("fp-runtime-e2e-01", IDS[0], {
    renderedText: "fp-runtime-e2e- 01\nSettings\nRun"
  });
  assert.throws(
    () => identityFromProfileRowSnapshot(internalWhitespace, "fp-runtime-e2e-01", IDS[0]),
    (error) => error instanceof ProfileIdentityError && error.code === "PROFILE_NAME_MISMATCH"
  );
});

test("rendered identity fallback uses explicit cell text and never concatenated row text", () => {
  const fallback = rowSnapshot("ignored", IDS[0], {
    renderedText: "",
    cellTexts: ["fp-runtime-e2e-01", "Settings", "Run", "ready"],
    rowText: "fp-runtime-e2e-01SettingsRunready"
  });
  assert.equal(identityFromProfileRowSnapshot(fallback, "fp-runtime-e2e-01", IDS[0]).profileName, "fp-runtime-e2e-01");
  assert.throws(
    () => identityFromProfileRowSnapshot({ ...fallback, cellTexts: [] }, "fp-runtime-e2e-01", IDS[0]),
    (error) => error instanceof ProfileIdentityError && error.code === "PROFILE_NAME_MISMATCH"
  );
});
