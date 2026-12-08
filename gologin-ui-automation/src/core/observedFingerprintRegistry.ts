import { join, normalize } from "node:path";
import { atomicUpdateJson, readJsonStrict } from "../utils/atomicFile.js";
import {
  changedFields,
  environmentsComparable,
  FINGERPRINT_FIELD_CLASSIFICATION,
  fullEvidenceHash,
  stableSignature,
  volatileObservationSignature
} from "./fingerprintFields.js";
import type {
  FingerprintRegistrySummary,
  FingerprintVerificationStatus,
  ObservedFingerprintRegistry,
  ObservedFingerprintRun,
  ObservedProfileEntry,
  ProfileIsolationResult,
  RuntimeDistinctnessResult,
  RuntimeStabilityResult
} from "./fingerprintTypes.js";

const SENSITIVE_KEYS = new Set([
  "account",
  "accountcorrelationid",
  "email",
  "password",
  "totp",
  "totpsecret",
  "proxy",
  "proxycredential",
  "proxycredentials",
  "loginresult",
  "token",
  "apikey"
]);

export function defaultObservedFingerprintRegistryPath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "observed-fingerprints.json");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isEnvironment(value: unknown): value is ObservedFingerprintRun["environment"] {
  if (!value || typeof value !== "object") return false;
  const environment = value as Record<string, unknown>;
  return [
    "goLoginVersion",
    "goLoginStartedAt",
    "orbitaVersion",
    "chromiumVersion",
    "probeVersion",
    "probeHash"
  ].every((field) => typeof environment[field] === "string")
    && (environment.displayResolution === undefined || typeof environment.displayResolution === "string")
    && (environment.displayScalePercent === undefined || finite(environment.displayScalePercent))
    && (environment.monitorLabel === undefined || typeof environment.monitorLabel === "string")
    && (environment.windowMode === "windowed" || environment.windowMode === "maximized" || environment.windowMode === "unknown");
}

function numericRecord(value: unknown, fields: string[]): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return fields.every((field) => finite(record[field]));
}

function isValues(value: unknown): value is ObservedFingerprintRun["values"] {
  if (!value || typeof value !== "object") return false;
  const values = value as Record<string, unknown>;
  return ["userAgent", "platform", "language", "timezone", "canvasHash", "clientRectsHash", "webglVendor", "webglRenderer", "webglImageHash"]
    .every((field) => typeof values[field] === "string")
    && isStringArray(values.languages)
    && (values.hardwareConcurrency === null || finite(values.hardwareConcurrency))
    && (values.deviceMemory === null || finite(values.deviceMemory))
    && numericRecord(values.screen, ["width", "height", "availWidth", "availHeight", "colorDepth", "pixelDepth"])
    && numericRecord(values.viewport, ["innerWidth", "innerHeight", "outerWidth", "outerHeight"])
    && finite(values.devicePixelRatio)
    && (values.visualViewportScale === null || finite(values.visualViewportScale));
}

function isRun(value: unknown): value is ObservedFingerprintRun {
  if (!value || typeof value !== "object") return false;
  const run = value as Partial<ObservedFingerprintRun>;
  const structurallyValid = (run.phase === "A" || run.phase === "B" || run.phase === "C")
    && typeof run.measuredAt === "string"
    && isEnvironment(run.environment)
    && isValues(run.values)
    && typeof run.storageDirectory === "string"
    && typeof run.storageMarkerId === "string"
    && typeof run.stableSignature === "string"
    && typeof run.volatileObservationSignature === "string"
    && typeof run.fullEvidenceHash === "string";
  if (!structurallyValid) return false;
  const complete = run as ObservedFingerprintRun;
  const base = {
    phase: complete.phase,
    measuredAt: complete.measuredAt,
    environment: complete.environment,
    values: complete.values,
    storageDirectory: complete.storageDirectory,
    storageMarkerId: complete.storageMarkerId
  };
  return complete.stableSignature === stableSignature(complete.values)
    && complete.volatileObservationSignature === volatileObservationSignature(complete.values)
    && complete.fullEvidenceHash === fullEvidenceHash(base);
}

function isIsolation(value: unknown): value is ProfileIsolationResult {
  if (!value || typeof value !== "object") return false;
  const result = value as Partial<ProfileIsolationResult>;
  return typeof result.profileIdUnique === "boolean"
    && typeof result.storageMarkerUnique === "boolean"
    && typeof result.storageMarkerStable === "boolean"
    && typeof result.storageDirectoryUnique === "boolean";
}

function isDistinctness(value: unknown): value is RuntimeDistinctnessResult {
  if (!value || typeof value !== "object") return false;
  const result = value as Partial<RuntimeDistinctnessResult>;
  return typeof result.comparableEnvironment === "boolean"
    && typeof result.exactStableSignatureCollision === "boolean"
    && isStringArray(result.matchedProfileIds);
}

function isStability(value: unknown): value is RuntimeStabilityResult {
  if (!value || typeof value !== "object") return false;
  const result = value as Partial<RuntimeStabilityResult>;
  return typeof result.requiredRunsPresent === "boolean"
    && isStringArray(result.stableFields)
    && isStringArray(result.volatileFields)
    && typeof result.environmentChanged === "boolean";
}

function isEntry(value: unknown): value is ObservedProfileEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ObservedProfileEntry>;
  return entry.schemaVersion === 1
    && typeof entry.profileId === "string"
    && typeof entry.profileName === "string"
    && typeof entry.storageMarkerId === "string"
    && typeof entry.createdJobId === "string"
    && typeof entry.probeVersion === "string"
    && typeof entry.probeHash === "string"
    && typeof entry.goLoginVersion === "string"
    && typeof entry.orbitaVersion === "string"
    && typeof entry.chromiumVersion === "string"
    && Array.isArray(entry.runs)
    && entry.runs.every(isRun)
    && ["created", "initial_measured", "browser_restart_measured", "awaiting_gologin_restart", "verified", "partial", "unknown", "failed"].includes(String(entry.status))
    && isIsolation(entry.isolation)
    && isDistinctness(entry.distinctness)
    && isStability(entry.stability)
    && ["success", "partial", "unknown", "failed"].includes(String(entry.verification))
    && (entry.storageDirectory === undefined || typeof entry.storageDirectory === "string")
    && (entry.stableSignatureId === undefined || typeof entry.stableSignatureId === "string")
    && (entry.evidencePath === undefined || typeof entry.evidencePath === "string")
    && (entry.lastError === undefined || (
      Boolean(entry.lastError)
      && typeof entry.lastError === "object"
      && typeof entry.lastError.code === "string"
      && typeof entry.lastError.message === "string"
      && typeof entry.lastError.at === "string"
      && (entry.lastError.timestamp === undefined || typeof entry.lastError.timestamp === "string")
      && (entry.lastError.phase === undefined || entry.lastError.phase === "A" || entry.lastError.phase === "B" || entry.lastError.phase === "C")
      && (entry.lastError.retryable === undefined || typeof entry.lastError.retryable === "boolean")
      && (entry.lastError.attemptId === undefined || typeof entry.lastError.attemptId === "string")
      && (entry.lastError.processExitCode === undefined || (Number.isInteger(entry.lastError.processExitCode) && entry.lastError.processExitCode >= 0))
      && (entry.lastError.signal === undefined || typeof entry.lastError.signal === "string")
      && (entry.lastError.severity === undefined || entry.lastError.severity === "unknown" || entry.lastError.severity === "failed")
    ))
    && typeof entry.createdAt === "string"
    && typeof entry.updatedAt === "string";
}

export function isObservedFingerprintRegistry(value: unknown): value is ObservedFingerprintRegistry {
  if (!value || typeof value !== "object") return false;
  const registry = value as Partial<ObservedFingerprintRegistry>;
  return registry.schemaVersion === 1
    && registry.classificationVersion === 1
    && Boolean(registry.entries)
    && typeof registry.entries === "object"
    && !Array.isArray(registry.entries)
    && Object.entries(registry.entries).every(([profileId, entry]) => isEntry(entry) && entry.profileId === profileId)
    && typeof registry.updatedAt === "string";
}

function assertNoSensitiveData(value: unknown, path = "registry"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSensitiveData(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(key.replace(/[^a-z]/gi, "").toLowerCase())) {
      throw new Error(`Sensitive field ${path}.${key} is forbidden in the observed fingerprint registry.`);
    }
    assertNoSensitiveData(child, `${path}.${key}`);
  }
}

function emptyRegistry(now = new Date().toISOString()): ObservedFingerprintRegistry {
  return { schemaVersion: 1, classificationVersion: 1, entries: {}, updatedAt: now };
}

function pathKey(path: string | undefined): string {
  return path ? normalize(path).toLocaleLowerCase() : "";
}

function profileIsolation(
  entry: ObservedProfileEntry,
  entries: ObservedProfileEntry[]
): ProfileIsolationResult {
  const markers = entry.runs.map((run) => run.storageMarkerId).filter(Boolean);
  const directories = entry.runs.map((run) => pathKey(run.storageDirectory)).filter(Boolean);
  return {
    profileIdUnique: entries.filter((candidate) => candidate.profileId === entry.profileId).length === 1,
    storageMarkerUnique: Boolean(markers.length)
      && entries.every((candidate) => candidate.profileId === entry.profileId
        || !candidate.runs.some((run) => markers.includes(run.storageMarkerId))),
    storageMarkerStable: Boolean(markers.length) && new Set(markers).size === 1,
    storageDirectoryUnique: Boolean(directories.length)
      && new Set(directories).size === 1
      && entries.every((candidate) => candidate.profileId === entry.profileId
        || !candidate.runs.some((run) => directories.includes(pathKey(run.storageDirectory))))
  };
}

function runtimeStability(runs: ObservedFingerprintRun[]): RuntimeStabilityResult {
  const ordered = ["A", "B", "C"].flatMap((phase) => runs.filter((run) => run.phase === phase));
  const requiredRunsPresent = ["A", "B", "C"].every((phase) => ordered.some((run) => run.phase === phase));
  const environmentChanged = ordered.length > 1
    && ordered.slice(1).some((run) => !environmentsComparable(ordered[0]!.environment, run.environment));
  const volatileFields = changedFields(ordered);
  const stableFields = Object.keys(FINGERPRINT_FIELD_CLASSIFICATION)
    .filter((field) => !volatileFields.includes(field));
  return { requiredRunsPresent, stableFields, volatileFields, environmentChanged };
}

function runtimeDistinctness(
  entry: ObservedProfileEntry,
  entries: ObservedProfileEntry[]
): RuntimeDistinctnessResult {
  const latest = entry.runs.at(-1);
  if (!latest) {
    return { comparableEnvironment: false, exactStableSignatureCollision: false, matchedProfileIds: [] };
  }
  const comparable = entries.flatMap((candidate) => {
    if (candidate.profileId === entry.profileId) return [];
    const other = candidate.runs.at(-1);
    return other && environmentsComparable(latest.environment, other.environment) ? [{ candidate, other }] : [];
  });
  const matchedProfileIds = comparable
    .filter(({ other }) => other.stableSignature === latest.stableSignature)
    .map(({ candidate }) => candidate.profileId)
    .sort();
  return {
    comparableEnvironment: comparable.length > 0,
    exactStableSignatureCollision: matchedProfileIds.length > 0,
    matchedProfileIds
  };
}

function evaluation(
  entry: ObservedProfileEntry,
  entries: ObservedProfileEntry[]
): Pick<ObservedProfileEntry, "isolation" | "distinctness" | "stability" | "verification" | "status" | "stableSignatureId"> {
  const isolation = profileIsolation(entry, entries);
  const distinctness = runtimeDistinctness(entry, entries);
  const stability = runtimeStability(entry.runs);
  const isolationFailed = entry.runs.length > 0 && Object.values(isolation).some((value) => !value);
  let verification: FingerprintVerificationStatus;
  let status: ObservedProfileEntry["status"];
  if (isolationFailed) {
    verification = "failed";
    status = "failed";
  } else if (entry.lastError) {
    const failed = entry.status === "failed" || entry.lastError.severity === "failed";
    verification = failed ? "failed" : "unknown";
    status = failed ? "failed" : "unknown";
  } else if (!entry.runs.length) {
    verification = "unknown";
    status = "created";
  } else if (!entry.runs.some((run) => run.phase === "B")) {
    verification = "unknown";
    status = "initial_measured";
  } else if (!entry.runs.some((run) => run.phase === "C")) {
    verification = "unknown";
    status = "awaiting_gologin_restart";
  } else if (stability.environmentChanged) {
    verification = "unknown";
    status = "unknown";
  } else {
    const requiredChanged = stability.volatileFields.some(
      (field) => FINGERPRINT_FIELD_CLASSIFICATION[field] === "required_stable"
    );
    const environmentSensitiveChanged = stability.volatileFields.some(
      (field) => FINGERPRINT_FIELD_CLASSIFICATION[field] === "environment_sensitive"
    );
    if (requiredChanged || environmentSensitiveChanged || distinctness.exactStableSignatureCollision) {
      verification = "partial";
      status = "partial";
    } else {
      verification = "success";
      status = "verified";
    }
  }
  return {
    isolation,
    distinctness,
    stability,
    verification,
    status,
    stableSignatureId: entry.runs.at(-1)?.stableSignature
  };
}

function reevaluate(registry: ObservedFingerprintRegistry): ObservedFingerprintRegistry {
  const entries = Object.values(registry.entries);
  for (const entry of entries) Object.assign(entry, evaluation(entry, entries));
  registry.updatedAt = new Date().toISOString();
  assertNoSensitiveData(registry);
  return registry;
}

export async function registerObservedProfile(
  input: { profileId: string; profileName: string; createdJobId: string; probeVersion: string; probeHash: string },
  path = defaultObservedFingerprintRegistryPath()
): Promise<ObservedProfileEntry> {
  if (!/^[a-f0-9]{24}$/i.test(input.profileId)) {
    throw new Error(`Observed profile ID ${input.profileId} is invalid.`);
  }
  let saved!: ObservedProfileEntry;
  await atomicUpdateJson<ObservedFingerprintRegistry>(
    path,
    `fingerprint-register:${input.profileId}`,
    isObservedFingerprintRegistry,
    emptyRegistry,
    (registry) => {
      const now = new Date().toISOString();
      const existing = registry.entries[input.profileId];
      if (existing && existing.profileName !== input.profileName) {
        throw new Error(`Profile ID ${input.profileId} is already registered to ${existing.profileName}.`);
      }
      registry.entries[input.profileId] = existing ?? {
        schemaVersion: 1,
        profileId: input.profileId,
        profileName: input.profileName,
        storageMarkerId: "",
        createdJobId: input.createdJobId,
        probeVersion: input.probeVersion,
        probeHash: input.probeHash,
        goLoginVersion: "unknown",
        orbitaVersion: "unknown",
        chromiumVersion: "unknown",
        runs: [],
        status: "created",
        isolation: {
          profileIdUnique: true,
          storageMarkerUnique: false,
          storageMarkerStable: false,
          storageDirectoryUnique: false
        },
        distinctness: {
          comparableEnvironment: false,
          exactStableSignatureCollision: false,
          matchedProfileIds: []
        },
        stability: { requiredRunsPresent: false, stableFields: [], volatileFields: [], environmentChanged: false },
        verification: "unknown",
        createdAt: now,
        updatedAt: now
      };
      registry.entries[input.profileId]!.updatedAt = now;
      reevaluate(registry);
      saved = registry.entries[input.profileId]!;
      return registry;
    }
  );
  return saved;
}

export async function recordObservedFingerprintRun(
  profileId: string,
  run: ObservedFingerprintRun,
  evidencePath: string,
  path = defaultObservedFingerprintRegistryPath()
): Promise<ObservedProfileEntry> {
  let saved!: ObservedProfileEntry;
  await atomicUpdateJson<ObservedFingerprintRegistry>(
    path,
    `fingerprint-run:${profileId}:${run.phase}`,
    isObservedFingerprintRegistry,
    emptyRegistry,
    (registry) => {
      const entry = registry.entries[profileId];
      if (!entry) throw new Error(`Observed profile ${profileId} is not registered.`);
      if (entry.probeVersion !== run.environment.probeVersion || entry.probeHash !== run.environment.probeHash) {
        throw new Error("Probe version/hash mismatch; exact comparison was rejected.");
      }
      entry.runs = [...entry.runs.filter((candidate) => candidate.phase !== run.phase), run]
        .sort((left, right) => left.phase.localeCompare(right.phase));
      entry.storageMarkerId = run.storageMarkerId;
      entry.storageDirectory = run.storageDirectory;
      entry.goLoginVersion = run.environment.goLoginVersion;
      entry.orbitaVersion = run.environment.orbitaVersion;
      entry.chromiumVersion = run.environment.chromiumVersion;
      entry.evidencePath = evidencePath;
      if (!entry.lastError?.phase || entry.lastError.phase === run.phase) entry.lastError = undefined;
      entry.updatedAt = new Date().toISOString();
      reevaluate(registry);
      saved = registry.entries[profileId]!;
      return registry;
    }
  );
  return saved;
}

export async function markObservedFingerprintUnknown(
  profileId: string,
  error: {
    code: string;
    message: string;
    phase?: ObservedFingerprintRun["phase"];
    retryable?: boolean;
    attemptId?: string;
    processExitCode?: number;
    signal?: string;
    severity?: "unknown" | "failed";
  },
  path = defaultObservedFingerprintRegistryPath()
): Promise<ObservedProfileEntry> {
  let saved!: ObservedProfileEntry;
  await atomicUpdateJson<ObservedFingerprintRegistry>(
    path,
    `fingerprint-unknown:${profileId}`,
    isObservedFingerprintRegistry,
    emptyRegistry,
    (registry) => {
      const entry = registry.entries[profileId];
      if (!entry) throw new Error(`Observed profile ${profileId} is not registered.`);
      reevaluate(registry);
      const failed = entry.status === "failed" || error.severity === "failed";
      entry.verification = failed ? "failed" : "unknown";
      entry.status = failed ? "failed" : "unknown";
      const timestamp = new Date().toISOString();
      entry.lastError = { ...error, at: timestamp, timestamp };
      entry.updatedAt = entry.lastError.at;
      registry.updatedAt = entry.lastError.at;
      assertNoSensitiveData(registry);
      saved = entry;
      return registry;
    }
  );
  return saved;
}

export async function readObservedFingerprintRegistry(
  path = defaultObservedFingerprintRegistryPath()
): Promise<ObservedFingerprintRegistry> {
  return reevaluate(await readJsonStrict(path, isObservedFingerprintRegistry) ?? emptyRegistry());
}

export async function observedFingerprintSummary(
  path = defaultObservedFingerprintRegistryPath()
): Promise<FingerprintRegistrySummary> {
  const registry = await readObservedFingerprintRegistry(path);
  return {
    registryPath: path,
    entries: Object.values(registry.entries).sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  };
}
