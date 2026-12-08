export type FingerprintVerificationStatus = "success" | "partial" | "unknown" | "failed";

export type FingerprintWorkflowStatus =
  | "created"
  | "initial_measured"
  | "browser_restart_measured"
  | "awaiting_gologin_restart"
  | "verified"
  | "partial"
  | "unknown"
  | "failed";

export type FingerprintRunPhase = "A" | "B" | "C";

export type FieldClassification =
  | "required_stable"
  | "expected_shared"
  | "environment_sensitive"
  | "optional"
  | "unsupported";

export interface ProfileIsolationResult {
  profileIdUnique: boolean;
  storageMarkerUnique: boolean;
  storageMarkerStable: boolean;
  storageDirectoryUnique: boolean;
}

export interface RuntimeDistinctnessResult {
  comparableEnvironment: boolean;
  exactStableSignatureCollision: boolean;
  matchedProfileIds: string[];
}

export interface RuntimeStabilityResult {
  requiredRunsPresent: boolean;
  stableFields: string[];
  volatileFields: string[];
  environmentChanged: boolean;
}

export interface MeasurementEnvironment {
  goLoginVersion: string;
  orbitaVersion: string;
  chromiumVersion: string;
  goLoginStartedAt: string;
  probeVersion: string;
  probeHash: string;
  displayResolution?: string;
  displayScalePercent?: number;
  monitorLabel?: string;
  windowMode: "windowed" | "maximized" | "unknown";
}

export interface ObservedFingerprintValues {
  userAgent: string;
  platform: string;
  language: string;
  languages: string[];
  hardwareConcurrency: number | null;
  deviceMemory: number | null;
  screen: {
    width: number;
    height: number;
    availWidth: number;
    availHeight: number;
    colorDepth: number;
    pixelDepth: number;
  };
  viewport: {
    innerWidth: number;
    innerHeight: number;
    outerWidth: number;
    outerHeight: number;
  };
  devicePixelRatio: number;
  visualViewportScale: number | null;
  timezone: string;
  canvasHash: string;
  clientRectsHash: string;
  webglVendor: string;
  webglRenderer: string;
  webglImageHash: string;
}

export interface ObservedFingerprintRun {
  phase: FingerprintRunPhase;
  measuredAt: string;
  environment: MeasurementEnvironment;
  values: ObservedFingerprintValues;
  storageDirectory: string;
  storageMarkerId: string;
  stableSignature: string;
  volatileObservationSignature: string;
  fullEvidenceHash: string;
}

export interface ObservedProfileEntry {
  schemaVersion: 1;
  profileId: string;
  profileName: string;
  storageMarkerId: string;
  storageDirectory?: string;
  createdJobId: string;
  probeVersion: string;
  probeHash: string;
  goLoginVersion: string;
  orbitaVersion: string;
  chromiumVersion: string;
  runs: ObservedFingerprintRun[];
  stableSignatureId?: string;
  status: FingerprintWorkflowStatus;
  isolation: ProfileIsolationResult;
  distinctness: RuntimeDistinctnessResult;
  stability: RuntimeStabilityResult;
  verification: FingerprintVerificationStatus;
  evidencePath?: string;
  lastError?: {
    code: string;
    message: string;
    at: string;
    timestamp?: string;
    phase?: FingerprintRunPhase;
    retryable?: boolean;
    attemptId?: string;
    processExitCode?: number;
    signal?: string;
    severity?: "unknown" | "failed";
  };
  createdAt: string;
  updatedAt: string;
}

export interface ObservedFingerprintRegistry {
  schemaVersion: 1;
  classificationVersion: 1;
  entries: Record<string, ObservedProfileEntry>;
  updatedAt: string;
}

export interface FingerprintMeasurementRequest {
  profileId: string;
  profileName: string;
  phase: FingerprintRunPhase;
}

export interface FingerprintRegistrySummary {
  registryPath: string;
  entries: ObservedProfileEntry[];
}
