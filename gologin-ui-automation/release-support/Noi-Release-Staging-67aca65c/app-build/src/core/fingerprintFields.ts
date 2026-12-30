import { createHash } from "node:crypto";
import type {
  FieldClassification,
  MeasurementEnvironment,
  ObservedFingerprintRun,
  ObservedFingerprintValues
} from "./fingerprintTypes.js";

export const FINGERPRINT_CLASSIFICATION_VERSION = 1 as const;

export const FINGERPRINT_FIELD_CLASSIFICATION: Readonly<Record<string, FieldClassification>> = {
  userAgent: "required_stable",
  platform: "required_stable",
  language: "expected_shared",
  languages: "expected_shared",
  hardwareConcurrency: "required_stable",
  deviceMemory: "required_stable",
  timezone: "required_stable",
  webglVendor: "required_stable",
  webglRenderer: "required_stable",
  webglImageHash: "required_stable",
  canvasHash: "environment_sensitive",
  clientRectsHash: "environment_sensitive",
  screen: "environment_sensitive",
  viewport: "environment_sensitive",
  devicePixelRatio: "environment_sensitive",
  visualViewportScale: "environment_sensitive"
};

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, normalize(child)])
  );
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export function sha256Id(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("base64url");
}

function classifiedValues(
  values: ObservedFingerprintValues,
  classification: FieldClassification
): Record<string, unknown> {
  const record = values as unknown as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(FINGERPRINT_FIELD_CLASSIFICATION)
      .filter(([, kind]) => kind === classification)
      .map(([field]) => [field, record[field]])
  );
}

export function stableSignature(values: ObservedFingerprintValues): string {
  return sha256Id({
    classificationVersion: FINGERPRINT_CLASSIFICATION_VERSION,
    fields: classifiedValues(values, "required_stable")
  });
}

export function volatileObservationSignature(values: ObservedFingerprintValues): string {
  return sha256Id({
    classificationVersion: FINGERPRINT_CLASSIFICATION_VERSION,
    fields: classifiedValues(values, "environment_sensitive")
  });
}

export function fullEvidenceHash(
  run: Omit<ObservedFingerprintRun, "stableSignature" | "volatileObservationSignature" | "fullEvidenceHash">
): string {
  return sha256Id(run);
}

export function environmentsComparable(left: MeasurementEnvironment, right: MeasurementEnvironment): boolean {
  const required: Array<keyof MeasurementEnvironment> = [
    "goLoginVersion",
    "orbitaVersion",
    "chromiumVersion",
    "probeVersion",
    "probeHash",
    "displayResolution",
    "displayScalePercent",
    "monitorLabel",
    "windowMode"
  ];
  return required.every((field) => left[field] !== undefined && left[field] === right[field]);
}

export function changedFields(
  runs: ObservedFingerprintRun[],
  classification?: FieldClassification
): string[] {
  if (runs.length < 2) return [];
  const fields = Object.entries(FINGERPRINT_FIELD_CLASSIFICATION)
    .filter(([, kind]) => !classification || kind === classification)
    .map(([field]) => field);
  const values = runs.map((run) => run.values as unknown as Record<string, unknown>);
  return fields.filter((field) => {
    const first = canonicalJson(values[0]?.[field]);
    return values.slice(1).some((value) => canonicalJson(value[field]) !== first);
  });
}
