import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { basename, join, normalize } from "node:path";
import { promisify } from "node:util";
import type { Page } from "playwright";
import type { Logger } from "../utils/logger.js";
import { atomicWriteFile } from "../utils/atomicFile.js";
import {
  readProfileStartUrl,
  writeProfileStartUrlAndReadBack
} from "../gologin/advancedSettings.js";
import { findGoLoginExecutable } from "../gologin/launcher.js";
import {
  readVerifiedProfileIdentity,
  startVerifiedProfile,
  stopOwnedVerifiedProfile,
  type OwnedProfileStart
} from "../gologin/profileRuntime.js";
import {
  decodeProbeTitleFrames,
  ensureFingerprintProbe,
  fingerprintProbeUrl,
  parseProbeTitleFrame,
  probeContextHash,
  verifyProbeStartUrl,
  ProbeTransportError,
  type FingerprintProbeArtifact,
  type ProbePayload,
  type ProbeTransportContext,
  type ProbeUrlVerification
} from "./fingerprintProbe.js";
import {
  fullEvidenceHash,
  sha256Id,
  stableSignature,
  volatileObservationSignature
} from "./fingerprintFields.js";
import {
  observedFingerprintSummary,
  markObservedFingerprintUnknown,
  recordObservedFingerprintRun,
  registerObservedProfile
} from "./observedFingerprintRegistry.js";
import { sessionManager } from "./session.js";
import type {
  FingerprintMeasurementRequest,
  MeasurementEnvironment,
  ObservedFingerprintRun,
  ObservedProfileEntry,
  RuntimeSettings
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface ProbeProcessSnapshot {
  pid: number;
  commandLine: string;
  executablePath: string;
  storageDirectory: string;
  titles: string[];
  goLoginVersion: string;
  orbitaVersion: string;
  chromiumVersion: string;
  goLoginStartedAt: string;
  displayResolution?: string;
  displayScalePercent?: number;
  monitorLabel?: string;
  windowMode: "windowed" | "maximized" | "unknown";
}

const PROBE_WINDOW_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class GlaWindowNative {
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool IsZoomed(IntPtr hWnd);
}
'@
$profileId = $env:GLA_PROFILE_ID
$sessionId = $env:GLA_PROBE_SESSION
$jobId = $env:GLA_PROBE_JOB
$phase = $env:GLA_PROBE_PHASE
$attemptId = $env:GLA_PROBE_ATTEMPT
$deadline = [DateTime]::UtcNow.AddMilliseconds([int]$env:GLA_PROBE_TIMEOUT_MS)
$processInfo = $null
do {
  $processInfo = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -match '^(chrome|orbita).*\.exe$' -and
    $_.CommandLine -and
    $_.CommandLine -match [regex]::Escape($profileId) -and
    $_.CommandLine -match '(?i)--user-data-dir'
  } | ForEach-Object {
    $process = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
    if ($process -and $process.MainWindowHandle -ne 0) {
      [pscustomobject]@{ Cim = $_; Process = $process }
    }
  } | Select-Object -First 1
  if (-not $processInfo) { Start-Sleep -Milliseconds 100 }
} while (-not $processInfo -and [DateTime]::UtcNow -lt $deadline)
if (-not $processInfo) { throw "No windowed Orbita process matched profile ID $profileId" }
$seen = @{}
$total = 0
$payloadHash = ''
$completion = $null
$dataPattern = 'GLAFP2\|DATA\|' + [regex]::Escape($sessionId) + '\|' + [regex]::Escape($jobId) + '\|' + [regex]::Escape($profileId) + '\|' + [regex]::Escape($phase) + '\|' + [regex]::Escape($attemptId) + '\|(\d+)\|(\d+)\|([A-Za-z0-9_-]{43})\|([A-Za-z0-9_-]+)'
$donePattern = 'GLAFP2\|DONE\|' + [regex]::Escape($sessionId) + '\|' + [regex]::Escape($jobId) + '\|' + [regex]::Escape($profileId) + '\|' + [regex]::Escape($phase) + '\|' + [regex]::Escape($attemptId) + '\|(\d+)\|([A-Za-z0-9_-]{43})\|COMPLETE'
do {
  $process = Get-Process -Id $processInfo.Cim.ProcessId -ErrorAction SilentlyContinue
  if (-not $process) { throw 'Owned Orbita process exited before probe evidence completed' }
  $title = $process.MainWindowTitle
  if ($title -match $dataPattern) {
    $capturedFrame = [string]$Matches[0]
    $index = [int]$Matches[1]
    $frameTotal = [int]$Matches[2]
    $frameHash = [string]$Matches[3]
    if ($total -eq 0) { $total = $frameTotal; $payloadHash = $frameHash }
    if ($total -ne $frameTotal -or $payloadHash -ne $frameHash) { throw 'Probe DATA frame metadata conflict' }
    if ($seen.ContainsKey($index) -and $seen[$index] -ne $capturedFrame) { throw "Probe DATA chunk $index conflicts with an earlier frame" }
    $seen[$index] = $capturedFrame
  } elseif ($title -match $donePattern) {
    $capturedFrame = [string]$Matches[0]
    $doneTotal = [int]$Matches[1]
    $doneHash = [string]$Matches[2]
    if ($completion -and $completion -ne $capturedFrame) { throw 'Probe completion frame conflict' }
    $completion = $capturedFrame
    if ($total -eq 0) { $total = $doneTotal; $payloadHash = $doneHash }
    if ($total -ne $doneTotal -or $payloadHash -ne $doneHash) { throw 'Probe completion metadata conflict' }
  }
  if ($completion -and $total -gt 0 -and $seen.Count -eq $total) { break }
  Start-Sleep -Milliseconds 60
} while ([DateTime]::UtcNow -lt $deadline)
if (-not $completion -or $total -le 0 -or $seen.Count -ne $total) { throw "Probe title evidence incomplete ($($seen.Count)/$total; completion=$([bool]$completion))" }
$process = Get-Process -Id $processInfo.Cim.ProcessId
$screen = [System.Windows.Forms.Screen]::FromHandle($process.MainWindowHandle)
$dpi = [GlaWindowNative]::GetDpiForWindow($process.MainWindowHandle)
$windowMode = if ([GlaWindowNative]::IsZoomed($process.MainWindowHandle)) { 'maximized' } else { 'windowed' }
$executablePath = $processInfo.Cim.ExecutablePath
$chromiumVersion = (Get-Item -LiteralPath $executablePath).VersionInfo.ProductVersion
$versionPath = Join-Path (Split-Path -Parent $executablePath) 'version'
$orbitaVersion = if (Test-Path -LiteralPath $versionPath) { (Get-Content -LiteralPath $versionPath -Raw).Trim() } else { 'unknown' }
$goLoginVersion = (Get-Item -LiteralPath $env:GLA_GOLOGIN_EXE).VersionInfo.ProductVersion
$goLoginProcess = Get-Process GoLogin -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
$goLoginStartedAt = if ($goLoginProcess) { $goLoginProcess.StartTime.ToUniversalTime().ToString('o') } else { 'unknown' }
[pscustomobject]@{
  pid = [int]$processInfo.Cim.ProcessId
  commandLine = [string]$processInfo.Cim.CommandLine
  executablePath = [string]$executablePath
  titles = @(@($seen.GetEnumerator() | Sort-Object Name | ForEach-Object { $_.Value }) + @($completion))
  goLoginVersion = [string]$goLoginVersion
  orbitaVersion = [string]$orbitaVersion
  chromiumVersion = [string]$chromiumVersion
  goLoginStartedAt = [string]$goLoginStartedAt
  displayResolution = "$($screen.Bounds.Width)x$($screen.Bounds.Height)"
  displayScalePercent = [math]::Round(($dpi / 96.0) * 100, 2)
  monitorLabel = [string]$screen.DeviceName
  windowMode = $windowMode
} | ConvertTo-Json -Compress -Depth 4
`;

function storageDirectoryFromCommandLine(commandLine: string, expectedProfileId: string): string {
  const match = commandLine.match(/--user-data-dir=(?:"([^"]+)"|([^\s]+))/i);
  const path = normalize(match?.[1] ?? match?.[2] ?? "");
  if (!path || basename(path).toLocaleLowerCase() !== expectedProfileId.toLocaleLowerCase()) {
    throw new Error(`Orbita user-data-dir does not match expected profile ID ${expectedProfileId}.`);
  }
  return path;
}

async function captureProbeProcess(
  context: ProbeTransportContext,
  goLoginExecutable: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ProbeProcessSnapshot> {
  signal?.throwIfAborted();
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    PROBE_WINDOW_SCRIPT
  ], {
    windowsHide: true,
    timeout: timeoutMs + 5000,
    maxBuffer: 1024 * 1024 * 2,
    env: {
      ...process.env,
      GLA_PROFILE_ID: context.profileId,
      GLA_PROBE_SESSION: context.sessionId,
      GLA_PROBE_JOB: context.jobId,
      GLA_PROBE_PHASE: context.phase,
      GLA_PROBE_ATTEMPT: context.attemptId,
      GLA_PROBE_TIMEOUT_MS: String(timeoutMs),
      GLA_GOLOGIN_EXE: goLoginExecutable
    },
    signal
  });
  signal?.throwIfAborted();
  const parsed = JSON.parse(stdout.trim()) as Omit<ProbeProcessSnapshot, "storageDirectory">;
  return {
    ...parsed,
    storageDirectory: storageDirectoryFromCommandLine(parsed.commandLine, context.profileId),
    windowMode: parsed.windowMode === "windowed" || parsed.windowMode === "maximized" ? parsed.windowMode : "unknown"
  };
}

function payloadFromSnapshot(snapshot: ProbeProcessSnapshot, context: ProbeTransportContext): ProbePayload {
  return decodeProbeTitleFrames(snapshot.titles, context);
}

export function fingerprintTransportContext(
  entry: Pick<ObservedProfileEntry, "profileId" | "profileName" | "createdJobId">,
  request: FingerprintMeasurementRequest,
  sessionId: string,
  attemptId: string
): ProbeTransportContext {
  if (entry.profileId !== request.profileId || entry.profileName !== request.profileName) {
    throw new Error(`Fingerprint registry identity mismatch for ${request.profileName}/${request.profileId}.`);
  }
  return {
    sessionId,
    jobId: entry.createdJobId,
    profileId: entry.profileId,
    profileName: entry.profileName,
    phase: request.phase,
    attemptId
  };
}

function evidenceRoot(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", "fingerprint-evidence");
}

async function writeEvidence(profileId: string, run: ObservedFingerprintRun): Promise<string> {
  const directory = join(evidenceRoot(), profileId);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `run-${run.phase}.json`);
  await atomicWriteFile(path, JSON.stringify(run, null, 2));
  return path;
}

export class FingerprintMeasurementError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "FingerprintMeasurementError";
  }
}

export type FingerprintProbeTransportErrorCode =
  | "PROBE_TRANSPORT_FAILED"
  | "PROBE_TRANSPORT_TIMEOUT"
  | "PROBE_TRANSPORT_NO_FRAMES"
  | "PROBE_TRANSPORT_INCOMPLETE"
  | "PROBE_TRANSPORT_INTEGRITY_FAILED"
  | "MEASUREMENT_ABORTED";

export class FingerprintProbeTransportError extends Error {
  readonly retryable: boolean;
  readonly processExitCode: number | null;
  readonly signal: string | null;

  constructor(
    public readonly code: FingerprintProbeTransportErrorCode,
    message: string,
    diagnostics: { retryable: boolean; processExitCode?: number | null; signal?: string | null },
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "FingerprintProbeTransportError";
    this.retryable = diagnostics.retryable;
    this.processExitCode = diagnostics.processExitCode ?? null;
    this.signal = diagnostics.signal ?? null;
  }
}

function processDiagnostics(error: unknown): { processExitCode: number | null; signal: string | null } {
  if (!error || typeof error !== "object") return { processExitCode: null, signal: null };
  const code = "code" in error ? error.code : undefined;
  const signal = "signal" in error ? error.signal : undefined;
  return {
    processExitCode: typeof code === "number" && Number.isInteger(code) ? code : null,
    signal: typeof signal === "string" ? signal : null
  };
}

export function classifyProbeTransportFailure(
  error: unknown,
  receivedFrames = 0,
  signal?: AbortSignal
): FingerprintProbeTransportError {
  if (error instanceof FingerprintProbeTransportError) return error;
  const diagnostics = processDiagnostics(error);
  const rawCode = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const aborted = signal?.aborted
    || rawCode === "ABORT_ERR"
    || (error instanceof Error && error.name === "AbortError");
  if (aborted || (error instanceof ProbeTransportError && error.code === "PROBE_ABORTED")) {
    return new FingerprintProbeTransportError(
      "MEASUREMENT_ABORTED",
      "Fingerprint measurement was aborted.",
      { ...diagnostics, retryable: false },
      { cause: error }
    );
  }
  const timedOut = rawCode === "ETIMEDOUT"
    || (error && typeof error === "object" && "killed" in error && error.killed === true)
    || /\b(?:timed out|timeout)\b/i.test(message)
    || (error instanceof ProbeTransportError && error.code === "PROBE_TIMEOUT");
  if (timedOut) {
    return new FingerprintProbeTransportError(
      "PROBE_TRANSPORT_TIMEOUT",
      "Fingerprint probe transport timed out.",
      { ...diagnostics, retryable: true },
      { cause: error }
    );
  }
  if (error instanceof ProbeTransportError) {
    if (error.code === "PROBE_INCOMPLETE") {
      return new FingerprintProbeTransportError(
        receivedFrames === 0 ? "PROBE_TRANSPORT_NO_FRAMES" : "PROBE_TRANSPORT_INCOMPLETE",
        receivedFrames === 0
          ? "Fingerprint probe transport completed without any frame."
          : "Fingerprint probe transport did not receive a complete DATA/DONE sequence.",
        { ...diagnostics, retryable: true },
        { cause: error }
      );
    }
    return new FingerprintProbeTransportError(
      "PROBE_TRANSPORT_INTEGRITY_FAILED",
      "Fingerprint probe transport integrity validation failed.",
      { ...diagnostics, retryable: false },
      { cause: error }
    );
  }
  const incomplete = message.match(/probe title evidence incomplete \((\d+)\/(\d+); completion=(?:true|false)\)/i);
  const observedFrames = incomplete ? Number(incomplete[1]) : receivedFrames;
  if (observedFrames === 0 && (incomplete || diagnostics.processExitCode !== null)) {
    return new FingerprintProbeTransportError(
      "PROBE_TRANSPORT_NO_FRAMES",
      "Fingerprint probe collector exited without receiving any GLAFP2 frame.",
      { ...diagnostics, retryable: true },
      { cause: error }
    );
  }
  if (observedFrames > 0 || incomplete) {
    return new FingerprintProbeTransportError(
      "PROBE_TRANSPORT_INCOMPLETE",
      "Fingerprint probe collector exited before receiving a complete DATA/DONE sequence.",
      { ...diagnostics, retryable: true },
      { cause: error }
    );
  }
  return new FingerprintProbeTransportError(
    "PROBE_TRANSPORT_FAILED",
    "Fingerprint probe collector failed.",
    { ...diagnostics, retryable: true },
    { cause: error }
  );
}

export interface FingerprintMeasurementDependencies {
  summary: typeof observedFingerprintSummary;
  getPage: (settings: RuntimeSettings, signal?: AbortSignal) => Promise<Page>;
  readIdentity: typeof readVerifiedProfileIdentity;
  ensureProbe: typeof ensureFingerprintProbe;
  readStartUrl: typeof readProfileStartUrl;
  writeStartUrl: typeof writeProfileStartUrlAndReadBack;
  verifyProbeUrl: typeof verifyProbeStartUrl;
  startProfile: typeof startVerifiedProfile;
  stopProfile: typeof stopOwnedVerifiedProfile;
  findExecutable: typeof findGoLoginExecutable;
  captureProcess: typeof captureProbeProcess;
  decodePayload: typeof payloadFromSnapshot;
  writeRunEvidence: typeof writeEvidence;
  recordRun: typeof recordObservedFingerprintRun;
  markUnknown: typeof markObservedFingerprintUnknown;
  newId: () => string;
  nowMs: () => number;
}

const DEFAULT_MEASUREMENT_DEPENDENCIES: FingerprintMeasurementDependencies = {
  summary: observedFingerprintSummary,
  getPage: async (settings, signal) => (await sessionManager.get(settings, signal)).page,
  readIdentity: readVerifiedProfileIdentity,
  ensureProbe: ensureFingerprintProbe,
  readStartUrl: readProfileStartUrl,
  writeStartUrl: writeProfileStartUrlAndReadBack,
  verifyProbeUrl: verifyProbeStartUrl,
  startProfile: startVerifiedProfile,
  stopProfile: stopOwnedVerifiedProfile,
  findExecutable: findGoLoginExecutable,
  captureProcess: captureProbeProcess,
  decodePayload: payloadFromSnapshot,
  writeRunEvidence: writeEvidence,
  recordRun: recordObservedFingerprintRun,
  markUnknown: markObservedFingerprintUnknown,
  newId: randomUUID,
  nowMs: Date.now
};

interface MeasurementLogContext {
  jobId: string;
  profileId: string;
  profileName: string;
  phase: FingerprintMeasurementRequest["phase"];
  attemptId: string;
  sessionId: string;
}

type MeasurementTerminalStatus = "success" | "partial" | "unknown" | "failed";

async function logMeasurementEvent(
  logger: Logger,
  context: MeasurementLogContext,
  event: string,
  status: "started" | "success" | "partial" | "failed" | "warning" | "error" | "unknown",
  level: "info" | "debug" | "warn" | "error",
  details: Record<string, unknown>,
  message?: string
): Promise<void> {
  await logger.write({
    action: event,
    event,
    level,
    status,
    profile: context.profileName,
    jobId: context.jobId,
    profileId: context.profileId,
    profileName: context.profileName,
    phase: context.phase,
    attemptId: context.attemptId,
    sessionId: context.sessionId,
    message,
    details
  });
}

export function sanitizedStartUrlMetadata(value: string): {
  scheme: string;
  host: string;
  pathBasename: string;
  sanitizedUrlHash: string;
} {
  let scheme = "invalid";
  let host = "";
  let pathBasename = "";
  try {
    const parsed = new URL(value);
    scheme = parsed.protocol.replace(/:$/, "");
    host = parsed.hostname;
    pathBasename = basename(decodeURIComponent(parsed.pathname));
  } catch {
    // Hash still correlates invalid values without logging them.
  }
  return { scheme, host, pathBasename, sanitizedUrlHash: sha256Id(value) };
}

export function verifyRestoredStartUrl(expected: string, actual: string): {
  valid: boolean;
  mode: "exact" | "probe-semantic";
  verification?: ProbeUrlVerification;
} {
  try {
    const parsed = new URL(expected);
    if (parsed.protocol === "file:" && [...parsed.searchParams.keys()].some((key) => key.toLocaleLowerCase() === "ctx")) {
      const verification = verifyProbeStartUrl(expected, actual);
      return { valid: verification.valid, mode: "probe-semantic", verification };
    }
  } catch {
    // Non-URL originals use exact comparison.
  }
  return { valid: expected === actual, mode: "exact" };
}

function errorCode(error: unknown, fallback: string): string {
  if (!error || typeof error !== "object" || !("code" in error)) return fallback;
  return typeof error.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code : fallback;
}

function errorDiagnostics(error: unknown): {
  retryable: boolean;
  processExitCode?: number;
  signal?: string;
} {
  if (error instanceof FingerprintProbeTransportError) {
    return {
      retryable: error.retryable,
      processExitCode: error.processExitCode ?? undefined,
      signal: error.signal ?? undefined
    };
  }
  if (error instanceof AggregateError) {
    for (const item of error.errors) {
      const details = errorDiagnostics(item);
      if (details.processExitCode !== undefined || details.signal !== undefined || details.retryable) return details;
    }
  }
  return {
    retryable: Boolean(error && typeof error === "object" && "retryable" in error && error.retryable)
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function measurementError(error: unknown, code: string, retryable: boolean): FingerprintMeasurementError {
  return error instanceof FingerprintMeasurementError
    ? error
    : new FingerprintMeasurementError(code, errorMessage(error), retryable, { cause: error });
}

function combineErrors(primary: unknown | undefined, cleanup: unknown): unknown {
  if (!primary) return cleanup;
  const aggregate = new AggregateError([primary, cleanup], "Fingerprint measurement and cleanup both failed.");
  Object.assign(aggregate, {
    code: errorCode(primary, "FINGERPRINT_MEASUREMENT_UNKNOWN"),
    retryable: primary instanceof FingerprintMeasurementError ? primary.retryable : false
  });
  return aggregate;
}

function summarizeTransport(titles: string[], context: ProbeTransportContext): {
  totalChunks: number;
  receivedChunks: number;
  doneSeen: boolean;
  payloadHash: string;
} {
  const indices = new Set<number>();
  let totalChunks = 0;
  let payloadHash = "";
  let doneSeen = false;
  for (const title of titles) {
    const frame = parseProbeTitleFrame(title, context);
    if (!frame) continue;
    totalChunks = frame.metadata.totalChunks;
    payloadHash = frame.metadata.payloadHash;
    if (frame.type === "DATA") indices.add(frame.metadata.chunkIndex);
    else doneSeen = true;
  }
  return { totalChunks, receivedChunks: indices.size, doneSeen, payloadHash };
}

export async function registerQuickCreateFingerprintProfiles(
  page: Page,
  profiles: Array<{ name: string; status: "success" | "failed" | "unknown" }>,
  createdJobId: string
): Promise<{
  entries: ObservedProfileEntry[];
  failures: Array<{ profileName: string; code: string; message: string }>;
}> {
  const artifact = await ensureFingerprintProbe();
  const entries: ObservedProfileEntry[] = [];
  const failures: Array<{ profileName: string; code: string; message: string }> = [];
  for (const profile of profiles) {
    if (profile.status !== "success") continue;
    try {
      const identity = await readVerifiedProfileIdentity(page, profile.name);
      entries.push(await registerObservedProfile({
        profileId: identity.profileId,
        profileName: identity.profileName,
        createdJobId,
        probeVersion: artifact.version,
        probeHash: artifact.hash
      }));
    } catch (error) {
      failures.push({
        profileName: profile.name,
        code: errorCode(error, "PROFILE_REGISTRATION_FAILED"),
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return { entries, failures };
}

export async function measureObservedFingerprint(
  request: FingerprintMeasurementRequest,
  settings: RuntimeSettings,
  logger: Logger,
  signal?: AbortSignal,
  dependencyOverrides: Partial<FingerprintMeasurementDependencies> = {}
): Promise<ObservedProfileEntry> {
  const dependencies = { ...DEFAULT_MEASUREMENT_DEPENDENCIES, ...dependencyOverrides };
  const summary = await dependencies.summary();
  const entry = summary.entries.find((candidate) => candidate.profileId === request.profileId);
  if (!entry || entry.profileName !== request.profileName) {
    throw new Error(`Fingerprint registry identity mismatch for ${request.profileName}/${request.profileId}.`);
  }
  const attemptId = dependencies.newId();
  const sessionId = dependencies.newId();
  const startedAt = dependencies.nowMs();
  const logContext: MeasurementLogContext = {
    jobId: entry.createdJobId,
    profileId: entry.profileId,
    profileName: entry.profileName,
    phase: request.phase,
    attemptId,
    sessionId
  };
  await logMeasurementEvent(logger, logContext, "fingerprint:measurement-start", "started", "info", {
    probeVersion: entry.probeVersion,
    probeHash: entry.probeHash,
    expectedProfileId: request.profileId,
    phase: request.phase,
    attemptId
  });

  let page: Page | undefined;
  let originalStartUrl: string | undefined;
  let startUrlMutationAttempted = false;
  let startUrlRestored = true;
  let profileStopped = true;
  let owned: OwnedProfileStart | undefined;
  let operationError: unknown;
  let result: ObservedProfileEntry | undefined;
  let runRecorded = false;
  try {
    if (request.phase === "B" && !entry.runs.some((run) => run.phase === "A")) {
      throw new FingerprintMeasurementError("FINGERPRINT_PHASE_PREREQUISITE", "Run B requires a completed Run A.", false);
    }
    if (request.phase === "C" && !entry.runs.some((run) => run.phase === "B")) {
      throw new FingerprintMeasurementError("FINGERPRINT_PHASE_PREREQUISITE", "Run C requires completed Runs A and B plus a manual GoLogin restart.", false);
    }
    page = await dependencies.getPage(settings, signal);
    const artifact = await dependencies.ensureProbe();
    if (artifact.version !== entry.probeVersion || artifact.hash !== entry.probeHash) {
      throw new FingerprintMeasurementError("PROBE_VERSION_MISMATCH", "Registered probe version/hash no longer matches the local offline probe.", false);
    }

    try {
      const identity = await dependencies.readIdentity(page, request.profileName, request.profileId, settings.timeoutMs);
      await logMeasurementEvent(logger, logContext, "fingerprint:profile-identity-verified", "success", "info", {
        expectedName: request.profileName,
        expectedId: request.profileId,
        renderedName: identity.profileName,
        renderedId: identity.profileId,
        rowConnected: true,
        freshQueryUsed: true,
        accepted: true
      });
    } catch (error) {
      await logMeasurementEvent(logger, logContext, "fingerprint:profile-identity-verified", "warning", "warn", {
        expectedName: request.profileName,
        expectedId: request.profileId,
        rowConnected: false,
        freshQueryUsed: true,
        accepted: false,
        errorCode: errorCode(error, "PROFILE_IDENTITY_UNKNOWN")
      });
      throw error;
    }

    try {
      originalStartUrl = await dependencies.readStartUrl(page, request.profileName);
      await logMeasurementEvent(logger, logContext, "fingerprint:start-url-original-read", "success", "info", {
        ...sanitizedStartUrlMetadata(originalStartUrl),
        readSuccess: true
      });
    } catch (error) {
      await logMeasurementEvent(logger, logContext, "fingerprint:start-url-original-read", "warning", "warn", {
        readSuccess: false,
        errorCode: errorCode(error, "START_URL_READ_FAILED")
      });
      throw new FingerprintMeasurementError("START_URL_READ_FAILED", errorMessage(error), true, { cause: error });
    }

    const transportContext = fingerprintTransportContext(entry, request, sessionId, attemptId);
    const probe = fingerprintProbeUrl(artifact, transportContext, sessionId);
    const logicalContext = { protocolVersion: 2 as const, ...probe.context };
    const expectedContextHash = probeContextHash(logicalContext);
    const encodedContextLength = new URL(probe.url).searchParams.get("ctx")?.length ?? 0;
    await logMeasurementEvent(logger, logContext, "fingerprint:probe-context-created", "success", "info", {
      protocolVersion: 2,
      sessionId,
      jobId: entry.createdJobId,
      profileId: entry.profileId,
      phase: request.phase,
      attemptId,
      contextHash: expectedContextHash,
      encodedContextLength
    });
    await logMeasurementEvent(logger, logContext, "fingerprint:start-url-probe-write-start", "started", "info", {
      expectedProbeFilename: basename(artifact.path),
      expectedContextHash
    });
    startUrlMutationAttempted = true;
    startUrlRestored = false;
    let persistedProbeUrl: string;
    try {
      persistedProbeUrl = await dependencies.writeStartUrl(page, request.profileName, probe.url, settings.timeoutMs);
    } catch (error) {
      await logMeasurementEvent(logger, logContext, "fingerprint:start-url-probe-readback", "warning", "warn", {
        expectedProbeFilename: basename(artifact.path),
        schemeMatch: false,
        pathSemanticMatch: false,
        contextDecodeSuccess: false,
        expectedContextHash,
        semanticMatch: false,
        errorCode: "PROBE_URL_PERSISTENCE_FAILED"
      });
      throw new FingerprintMeasurementError("PROBE_URL_PERSISTENCE_FAILED", errorMessage(error), true, { cause: error });
    }
    const urlVerification = dependencies.verifyProbeUrl(probe.url, persistedProbeUrl);
    const actualContextHash = urlVerification.actualContext ? probeContextHash(urlVerification.actualContext) : undefined;
    await logMeasurementEvent(
      logger,
      logContext,
      "fingerprint:start-url-probe-readback",
      urlVerification.valid ? "success" : "warning",
      urlVerification.valid ? "info" : "warn",
      {
        expectedProbeFilename: basename(artifact.path),
        actualProbeFilename: sanitizedStartUrlMetadata(persistedProbeUrl).pathBasename,
        schemeMatch: (() => { try { return new URL(persistedProbeUrl).protocol === "file:"; } catch { return false; } })(),
        pathSemanticMatch: urlVerification.probeFileMatches,
        contextDecodeSuccess: urlVerification.contextDecoded,
        decodedJobId: urlVerification.actualContext?.jobId,
        decodedProfileId: urlVerification.actualContext?.profileId,
        decodedPhase: urlVerification.actualContext?.phase,
        expectedContextHash,
        actualDecodedContextHash: actualContextHash,
        semanticMatch: urlVerification.semanticContextMatches,
        errorCode: urlVerification.errorCode
      }
    );
    if (!urlVerification.valid) {
      throw new FingerprintMeasurementError(
        "PROBE_URL_PERSISTENCE_FAILED",
        `Persisted probe URL failed semantic verification (${urlVerification.errorCode ?? "unknown"}).`,
        true
      );
    }

    await logMeasurementEvent(logger, logContext, "fingerprint:profile-start-requested", "started", "info", {
      operationToken: attemptId,
      ownershipExpected: true
    });
    profileStopped = false;
    owned = await dependencies.startProfile(page, request, attemptId, settings.timeoutMs);
    await logMeasurementEvent(logger, logContext, "fingerprint:profile-start-confirmed", "success", "info", {
      operationToken: attemptId,
      ownershipConfirmed: owned.startedByOperation,
      renderedProfileId: owned.identity.profileId
    });
    await logMeasurementEvent(logger, logContext, "fingerprint:transport-start", "started", "info", {
      protocol: "GLAFP2",
      expectedSessionId: sessionId,
      expectedJobId: entry.createdJobId,
      expectedProfileId: entry.profileId,
      expectedPhase: request.phase,
      expectedAttemptId: attemptId
    });
    const goLoginExecutable = await dependencies.findExecutable(settings.appPath);
    let snapshot: ProbeProcessSnapshot | undefined;
    let payload: ProbePayload;
    try {
      snapshot = await dependencies.captureProcess(probe.context, goLoginExecutable, Math.max(30000, settings.timeoutMs), signal);
      payload = dependencies.decodePayload(snapshot, probe.context);
      const transport = summarizeTransport(snapshot.titles, probe.context);
      await logMeasurementEvent(logger, logContext, "fingerprint:transport-complete", "success", "info", {
        protocol: "GLAFP2",
        totalChunks: transport.totalChunks,
        receivedChunks: transport.receivedChunks,
        doneSeen: transport.doneSeen,
        payloadHash: transport.payloadHash,
        payloadHashMatch: true
      });
    } catch (error) {
      const transportError = classifyProbeTransportFailure(error, snapshot?.titles.length ?? 0, signal);
      await logMeasurementEvent(logger, logContext, "fingerprint:transport-frame-rejected", "warning", "warn", {
        protocol: "GLAFP2",
        expectedSessionId: sessionId,
        expectedJobId: entry.createdJobId,
        expectedProfileId: entry.profileId,
        expectedPhase: request.phase,
        expectedAttemptId: attemptId,
        receivedFrames: snapshot?.titles.length ?? 0,
        doneSeen: false,
        payloadHashMatch: false,
        rejectionCode: transportError.code,
        processExitCode: transportError.processExitCode,
        signal: transportError.signal,
        retryable: transportError.retryable
      });
      throw transportError;
    }
    if (request.phase === "C") {
      const runB = entry.runs.find((run) => run.phase === "B");
      if (!runB || snapshot.goLoginStartedAt === "unknown" || Date.parse(snapshot.goLoginStartedAt) <= Date.parse(runB.measuredAt)) {
        throw new Error("Run C was refused because a GoLogin restart after Run B could not be verified.");
      }
    }
    const environment: MeasurementEnvironment = {
      goLoginVersion: snapshot.goLoginVersion,
      orbitaVersion: snapshot.orbitaVersion,
      chromiumVersion: snapshot.chromiumVersion,
      goLoginStartedAt: snapshot.goLoginStartedAt,
      probeVersion: artifact.version,
      probeHash: artifact.hash,
      displayResolution: snapshot.displayResolution,
      displayScalePercent: snapshot.displayScalePercent,
      monitorLabel: snapshot.monitorLabel,
      windowMode: snapshot.windowMode
    };
    const base = {
      phase: request.phase,
      measuredAt: payload.measuredAt,
      environment,
      values: payload.values,
      storageDirectory: snapshot.storageDirectory,
      storageMarkerId: sha256Id(payload.storageMarker)
    } satisfies Omit<ObservedFingerprintRun, "stableSignature" | "volatileObservationSignature" | "fullEvidenceHash">;
    const run: ObservedFingerprintRun = {
      ...base,
      stableSignature: stableSignature(payload.values),
      volatileObservationSignature: volatileObservationSignature(payload.values),
      fullEvidenceHash: fullEvidenceHash(base)
    };
    const evidencePath = await dependencies.writeRunEvidence(request.profileId, run);
    result = await dependencies.recordRun(request.profileId, run, evidencePath);
    runRecorded = true;
    await logMeasurementEvent(logger, logContext, "fingerprint:registry-write", "success", "info", {
      entryStatusBefore: entry.status,
      entryStatusAfter: result.status,
      runPhase: request.phase,
      validRunAdded: true,
      evidencePath,
      evidenceHash: run.fullEvidenceHash
    });
  } catch (error) {
    operationError = error;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (owned && page) {
      await logMeasurementEvent(logger, logContext, "fingerprint:profile-stop-requested", "started", "info", {
        operationToken: attemptId,
        ownershipConfirmed: true
      });
      try {
        const stopped = await dependencies.stopProfile(page, owned, attemptId, settings.timeoutMs);
        profileStopped = stopped === "stopped";
        await logMeasurementEvent(logger, logContext, "fingerprint:profile-stop-confirmed", profileStopped ? "success" : "warning", profileStopped ? "info" : "warn", {
          operationToken: attemptId,
          stoppedState: stopped,
          ownershipConfirmed: true
        });
      } catch (error) {
        profileStopped = false;
        cleanupErrors.push(new FingerprintMeasurementError("PROFILE_STOP_FAILED", errorMessage(error), true, { cause: error }));
        await logMeasurementEvent(logger, logContext, "fingerprint:profile-stop-confirmed", "error", "error", {
          operationToken: attemptId,
          ownershipConfirmed: true,
          errorCode: errorCode(error, "PROFILE_STOP_FAILED")
        });
      }
    }
    if (startUrlMutationAttempted && originalStartUrl !== undefined && page) {
      const originalMetadata = sanitizedStartUrlMetadata(originalStartUrl);
      await logMeasurementEvent(logger, logContext, "fingerprint:start-url-rollback-start", "started", "info", {
        originalUrlSanitizedHash: originalMetadata.sanitizedUrlHash,
        restoreWriteStarted: true
      });
      try {
        const restoredReadBack = await dependencies.writeStartUrl(page, request.profileName, originalStartUrl, settings.timeoutMs);
        const restoreVerification = verifyRestoredStartUrl(originalStartUrl, restoredReadBack);
        await logMeasurementEvent(logger, logContext, "fingerprint:start-url-rollback-readback", restoreVerification.valid ? "success" : "error", restoreVerification.valid ? "info" : "error", {
          originalUrlSanitizedHash: originalMetadata.sanitizedUrlHash,
          restoreWriteResult: true,
          readBackResult: restoreVerification.valid,
          comparisonMode: restoreVerification.mode,
          exactOrSemanticMatch: restoreVerification.valid,
          errorCode: restoreVerification.valid ? undefined : "START_URL_ROLLBACK_FAILED"
        });
        if (!restoreVerification.valid) {
          throw new FingerprintMeasurementError("START_URL_ROLLBACK_FAILED", "Start URL rollback read-back did not match the original URL.", true);
        }
        startUrlRestored = true;
        await logMeasurementEvent(logger, logContext, "fingerprint:start-url-rollback-complete", "success", "info", {
          originalUrlSanitizedHash: originalMetadata.sanitizedUrlHash,
          restoreWriteResult: true,
          readBackResult: true,
          exactOrSemanticMatch: true
        });
      } catch (error) {
        startUrlRestored = false;
        const rollbackError = measurementError(error, "START_URL_ROLLBACK_FAILED", true);
        cleanupErrors.push(rollbackError);
        await logMeasurementEvent(logger, logContext, "fingerprint:start-url-rollback-failed", "error", "error", {
          originalUrlSanitizedHash: originalMetadata.sanitizedUrlHash,
          restoreWriteResult: false,
          readBackResult: false,
          exactOrSemanticMatch: false,
          errorCode: rollbackError.code
        });
      }
    }
    for (const cleanupError of cleanupErrors) {
      operationError = combineErrors(operationError, cleanupError);
    }
  }
  if (operationError) {
    const code = errorCode(operationError, "FINGERPRINT_MEASUREMENT_UNKNOWN");
    const diagnostics = errorDiagnostics(operationError);
    const retryable = operationError instanceof FingerprintMeasurementError
      ? operationError.retryable
      : diagnostics.retryable;
    try {
      const unknown = await dependencies.markUnknown(request.profileId, {
        code,
        message: errorMessage(operationError),
        phase: request.phase,
        retryable,
        attemptId,
        processExitCode: diagnostics.processExitCode,
        signal: diagnostics.signal,
        severity: startUrlRestored && profileStopped ? "unknown" : "failed"
      });
      await logMeasurementEvent(logger, logContext, "fingerprint:registry-write", "unknown", "warn", {
        entryStatusBefore: entry.status,
        entryStatusAfter: unknown.status,
        runPhase: request.phase,
        validRunAdded: false,
        runPreserved: entry.runs.length > 0,
        errorCode: code,
        processExitCode: diagnostics.processExitCode,
        signal: diagnostics.signal,
        retryable
      });
    } catch (registryError) {
      operationError = combineErrors(operationError, registryError);
      await logMeasurementEvent(logger, logContext, "fingerprint:registry-write", "error", "error", {
        entryStatusBefore: entry.status,
        runPhase: request.phase,
        validRunAdded: false,
        errorCode: errorCode(registryError, "REGISTRY_WRITE_FAILED")
      });
    }
    const terminalStatus: MeasurementTerminalStatus = startUrlRestored && profileStopped ? "unknown" : "failed";
    await logMeasurementEvent(logger, logContext, "fingerprint:measurement-terminal", terminalStatus, terminalStatus === "failed" ? "error" : "warn", {
      terminalStatus,
      errorCode: errorCode(operationError, code),
      processExitCode: diagnostics.processExitCode,
      signal: diagnostics.signal,
      retryable,
      runRecorded,
      startUrlRestored,
      profileStopped,
      durationMs: Math.max(0, dependencies.nowMs() - startedAt)
    });
    throw operationError;
  }
  if (!result) {
    const missing = new FingerprintMeasurementError("FINGERPRINT_RESULT_MISSING", "Fingerprint measurement completed without a registry result.", false);
    await logMeasurementEvent(logger, logContext, "fingerprint:measurement-terminal", "failed", "error", {
      terminalStatus: "failed",
      errorCode: missing.code,
      runRecorded,
      startUrlRestored,
      profileStopped,
      durationMs: Math.max(0, dependencies.nowMs() - startedAt)
    });
    throw missing;
  }
  const terminalStatus: MeasurementTerminalStatus = result.verification;
  await logMeasurementEvent(logger, logContext, "fingerprint:measurement-terminal", terminalStatus, terminalStatus === "success" ? "info" : terminalStatus === "failed" ? "error" : "warn", {
    terminalStatus,
    runRecorded,
    startUrlRestored,
    profileStopped,
    durationMs: Math.max(0, dependencies.nowMs() - startedAt)
  });
  return result;
}
