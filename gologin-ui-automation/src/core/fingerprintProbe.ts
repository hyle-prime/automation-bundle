import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicWriteFile } from "../utils/atomicFile.js";
import type { ObservedFingerprintValues } from "./fingerprintTypes.js";

export const FINGERPRINT_PROBE_VERSION = "1.2.1";
export const FINGERPRINT_TITLE_PROTOCOL = "GLAFP2" as const;
export const FINGERPRINT_TITLE_PREFIX = FINGERPRINT_TITLE_PROTOCOL;
export const FINGERPRINT_CONTEXT_PROTOCOL_VERSION = 2 as const;
export const MAX_PROBE_CONTEXT_BYTES = 4096;
export const MAX_PROBE_CONTEXT_HEX_LENGTH = MAX_PROBE_CONTEXT_BYTES * 2;
export const MAX_PROBE_CHUNKS = 128;
export const PROBE_DEFAULT_CHUNK_LENGTH = 64;
export const MAX_PROBE_CHUNK_LENGTH = 1024;
export const MAX_PROBE_FRAME_LENGTH = 1200;
export const MAX_PROBE_PAYLOAD_BYTES = 64 * 1024;

export type ProbeRunPhase = "A" | "B" | "C";

export interface FingerprintProbeContext {
  protocolVersion: 2;
  sessionId: string;
  jobId: string;
  profileId: string;
  profileName: string;
  phase: ProbeRunPhase;
  attemptId: string;
}

export type ProbeTransportContext = Omit<FingerprintProbeContext, "protocolVersion">;

export interface ProbeFrameMetadata {
  protocol: "GLAFP2";
  sessionId: string;
  jobId: string;
  profileId: string;
  phase: ProbeRunPhase;
  attemptId: string;
  chunkIndex: number;
  totalChunks: number;
  payloadHash: string;
}

export interface ProbePayload {
  probeVersion: string;
  sessionId: string;
  jobId: string;
  profileId: string;
  profileName: string;
  phase: ProbeRunPhase;
  attemptId: string;
  measuredAt: string;
  storageMarker: string;
  values: ObservedFingerprintValues;
}

export type ProbeTitleFrame =
  | { type: "DATA"; metadata: ProbeFrameMetadata; chunk: string }
  | {
      type: "DONE";
      metadata: Omit<ProbeFrameMetadata, "chunkIndex">;
      completion: "COMPLETE";
    };

export interface FingerprintProbeArtifact {
  path: string;
  version: string;
  hash: string;
  source: string;
}

export interface GeneratedProbeArtifact {
  html: string;
  inlineScript: string;
  version: string;
  logicalHash: string;
}

export class FingerprintProbeGenerationError extends Error {
  readonly code = "PROBE_GENERATION_FAILED" as const;
  readonly retryable = false;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FingerprintProbeGenerationError";
  }
}

export function base64UrlFromBase64(value: string): string {
  return value.split("+").join("-").split("/").join("_").replace(/=+$/g, "");
}

const BROWSER_BASE64_URL_FUNCTION = "(value) => value.split('+').join('-').split('/').join('_').replace(/=+$/g, '')";

export interface ProbeUrlVerification {
  valid: boolean;
  probeFileMatches: boolean;
  contextDecoded: boolean;
  semanticContextMatches: boolean;
  actualContext?: FingerprintProbeContext;
  errorCode?:
    | "PROBE_URL_INVALID"
    | "PROBE_URL_SCHEME_MISMATCH"
    | "PROBE_URL_PATH_MISMATCH"
    | "PROBE_URL_CONTEXT_MISSING"
    | "PROBE_URL_CONTEXT_INVALID"
    | "PROBE_URL_CONTEXT_MISMATCH";
}

export class ProbeTransportError extends Error {
  constructor(
    public readonly code:
      | "PROBE_CONTEXT_INVALID"
      | "PROBE_FRAME_INVALID"
      | "PROBE_CONTEXT_MISMATCH"
      | "PROBE_CHUNK_CONFLICT"
      | "PROBE_INCOMPLETE"
      | "PROBE_HASH_MISMATCH"
      | "PROBE_PAYLOAD_INVALID"
      | "PROBE_TIMEOUT"
      | "PROBE_ABORTED",
    message: string
  ) {
    super(message);
    this.name = "ProbeTransportError";
  }
}

function normalizeCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeCanonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => [key, normalizeCanonical((value as Record<string, unknown>)[key])])
  );
}

export function canonicalProbePayload(payload: ProbePayload): string {
  return JSON.stringify(normalizeCanonical(payload));
}

export function probePayloadHash(payload: ProbePayload): string {
  return createHash("sha256").update(canonicalProbePayload(payload), "utf8").digest("base64url");
}

const CONTEXT_KEYS = [
  "attemptId",
  "jobId",
  "phase",
  "profileId",
  "profileName",
  "protocolVersion",
  "sessionId"
] as const;

function fingerprintContext(context: ProbeTransportContext): FingerprintProbeContext {
  return { protocolVersion: FINGERPRINT_CONTEXT_PROTOCOL_VERSION, ...context };
}

export function canonicalProbeContext(context: FingerprintProbeContext): string {
  return JSON.stringify(normalizeCanonical(context));
}

function isFingerprintProbeContext(value: unknown): value is FingerprintProbeContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<FingerprintProbeContext>;
  const keys = Object.keys(candidate).sort();
  if (keys.length !== CONTEXT_KEYS.length || keys.some((key, index) => key !== CONTEXT_KEYS[index])) return false;
  return candidate.protocolVersion === FINGERPRINT_CONTEXT_PROTOCOL_VERSION
    && typeof candidate.sessionId === "string"
    && typeof candidate.jobId === "string"
    && typeof candidate.profileId === "string"
    && typeof candidate.profileName === "string"
    && typeof candidate.phase === "string"
    && typeof candidate.attemptId === "string";
}

export function encodeProbeContext(context: FingerprintProbeContext): string {
  if (!isFingerprintProbeContext(context)) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", "Probe context schema is invalid.");
  }
  assertProbeTransportContext(context);
  const bytes = Buffer.from(canonicalProbeContext(context), "utf8");
  if (bytes.length > MAX_PROBE_CONTEXT_BYTES) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", "Probe context exceeds the byte limit.");
  }
  return bytes.toString("hex");
}

export function decodeProbeContext(encoded: string): FingerprintProbeContext {
  if (!encoded || encoded.length > MAX_PROBE_CONTEXT_HEX_LENGTH || encoded.length % 2 !== 0 || !/^[0-9a-f]+$/.test(encoded)) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", "Probe context is not canonical lowercase hexadecimal data.");
  }
  let json: string;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "hex"));
  } catch (error) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", `Probe context is not valid UTF-8: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch (error) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", `Probe context JSON is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isFingerprintProbeContext(parsed) || canonicalProbeContext(parsed) !== json) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", "Probe context schema or canonical form is invalid.");
  }
  assertProbeTransportContext(parsed);
  return parsed;
}

export function probeContextHash(context: FingerprintProbeContext): string {
  return createHash("sha256").update(canonicalProbeContext(context), "utf8").digest("base64url");
}

function validToken(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,64}$/.test(value);
}

export function assertProbeTransportContext(context: ProbeTransportContext): void {
  if (!validToken(context.sessionId) || !validToken(context.jobId) || !validToken(context.attemptId)) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", "Probe session/job/attempt ID contains unsupported characters or length.");
  }
  if (!/^[a-f0-9]{24}$/i.test(context.profileId)) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", "Probe profile ID must be exactly 24 hexadecimal characters.");
  }
  if (!context.profileName.trim() || context.profileName.length > 256 || context.profileName.includes("|")) {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", "Probe profile name is invalid.");
  }
  if (context.phase !== "A" && context.phase !== "B" && context.phase !== "C") {
    throw new ProbeTransportError("PROBE_CONTEXT_INVALID", "Probe run phase is invalid.");
  }
}

function sameExpectedMetadata(
  metadata: Omit<ProbeFrameMetadata, "chunkIndex">,
  expected: ProbeTransportContext
): boolean {
  return metadata.protocol === FINGERPRINT_TITLE_PROTOCOL
    && metadata.sessionId === expected.sessionId
    && metadata.jobId === expected.jobId
    && metadata.profileId === expected.profileId
    && metadata.phase === expected.phase
    && metadata.attemptId === expected.attemptId;
}

function validateFrameLimits(totalChunks: number, payloadHash: string): void {
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_PROBE_CHUNKS) {
    throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe total chunk count is outside the allowed range.");
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(payloadHash)) {
    throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe payload hash is not a SHA-256 base64url value.");
  }
}

export function encodeProbeTitleFrames(
  payload: ProbePayload,
  expected: ProbeTransportContext,
  chunkLength = PROBE_DEFAULT_CHUNK_LENGTH
): { payloadHash: string; dataFrames: string[]; completionFrame: string } {
  assertProbeTransportContext(expected);
  if (
    payload.sessionId !== expected.sessionId
    || payload.jobId !== expected.jobId
    || payload.profileId !== expected.profileId
    || payload.profileName !== expected.profileName
    || payload.phase !== expected.phase
    || payload.attemptId !== expected.attemptId
    || payload.probeVersion !== FINGERPRINT_PROBE_VERSION
  ) {
    throw new ProbeTransportError("PROBE_CONTEXT_MISMATCH", "Probe payload metadata does not match its transport context.");
  }
  if (!Number.isInteger(chunkLength) || chunkLength < 1 || chunkLength > MAX_PROBE_CHUNK_LENGTH) {
    throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe chunk length is outside the allowed range.");
  }
  const canonical = canonicalProbePayload(payload);
  const bytes = Buffer.from(canonical, "utf8");
  if (bytes.length > MAX_PROBE_PAYLOAD_BYTES) {
    throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe payload exceeds the byte limit.");
  }
  const encoded = bytes.toString("base64url");
  const chunks = Array.from(
    { length: Math.ceil(encoded.length / chunkLength) },
    (_, index) => encoded.slice(index * chunkLength, (index + 1) * chunkLength)
  );
  validateFrameLimits(chunks.length, probePayloadHash(payload));
  const payloadHash = probePayloadHash(payload);
  const prefix = `${FINGERPRINT_TITLE_PROTOCOL}|DATA|${expected.sessionId}|${expected.jobId}|${expected.profileId}|${expected.phase}|${expected.attemptId}`;
  const dataFrames = chunks.map((chunk, chunkIndex) =>
    `${prefix}|${chunkIndex}|${chunks.length}|${payloadHash}|${chunk}`
  );
  const completionFrame = `${FINGERPRINT_TITLE_PROTOCOL}|DONE|${expected.sessionId}|${expected.jobId}|${expected.profileId}|${expected.phase}|${expected.attemptId}|${chunks.length}|${payloadHash}|COMPLETE`;
  if ([...dataFrames, completionFrame].some((frame) => frame.length > MAX_PROBE_FRAME_LENGTH)) {
    throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe title frame exceeds the length limit.");
  }
  return { payloadHash, dataFrames, completionFrame };
}

export function parseProbeTitleFrame(title: string, expected: ProbeTransportContext): ProbeTitleFrame | null {
  assertProbeTransportContext(expected);
  const start = title.indexOf(`${FINGERPRINT_TITLE_PROTOCOL}|`);
  if (start < 0) return null;
  const frame = title.slice(start);
  if (frame.length > MAX_PROBE_FRAME_LENGTH || frame.includes("\n") || frame.includes("\r")) {
    throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe title frame is truncated or exceeds the length limit.");
  }
  const parts = frame.split("|");
  if (parts[0] !== FINGERPRINT_TITLE_PROTOCOL) {
    throw new ProbeTransportError("PROBE_FRAME_INVALID", "Unsupported probe title protocol.");
  }
  if (parts[1] === "DATA") {
    if (parts.length !== 11) throw new ProbeTransportError("PROBE_FRAME_INVALID", "Malformed probe DATA frame.");
    const metadata: ProbeFrameMetadata = {
      protocol: FINGERPRINT_TITLE_PROTOCOL,
      sessionId: parts[2]!,
      jobId: parts[3]!,
      profileId: parts[4]!,
      phase: parts[5] as ProbeRunPhase,
      attemptId: parts[6]!,
      chunkIndex: Number(parts[7]),
      totalChunks: Number(parts[8]),
      payloadHash: parts[9]!
    };
    validateFrameLimits(metadata.totalChunks, metadata.payloadHash);
    if (!sameExpectedMetadata(metadata, expected)) {
      throw new ProbeTransportError("PROBE_CONTEXT_MISMATCH", "Probe DATA frame metadata does not match the expected operation.");
    }
    if (!Number.isInteger(metadata.chunkIndex) || metadata.chunkIndex < 0 || metadata.chunkIndex >= metadata.totalChunks) {
      throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe chunk index is outside the allowed range.");
    }
    const chunk = parts[10]!;
    if (!chunk || chunk.length > MAX_PROBE_CHUNK_LENGTH || !/^[A-Za-z0-9_-]+$/.test(chunk)) {
      throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe chunk encoding is invalid.");
    }
    return { type: "DATA", metadata, chunk };
  }
  if (parts[1] === "DONE") {
    if (parts.length !== 10 || parts[9] !== "COMPLETE") {
      throw new ProbeTransportError("PROBE_FRAME_INVALID", "Malformed probe completion frame.");
    }
    const metadata: Omit<ProbeFrameMetadata, "chunkIndex"> = {
      protocol: FINGERPRINT_TITLE_PROTOCOL,
      sessionId: parts[2]!,
      jobId: parts[3]!,
      profileId: parts[4]!,
      phase: parts[5] as ProbeRunPhase,
      attemptId: parts[6]!,
      totalChunks: Number(parts[7]),
      payloadHash: parts[8]!
    };
    validateFrameLimits(metadata.totalChunks, metadata.payloadHash);
    if (!sameExpectedMetadata(metadata, expected)) {
      throw new ProbeTransportError("PROBE_CONTEXT_MISMATCH", "Probe completion metadata does not match the expected operation.");
    }
    return { type: "DONE", metadata, completion: "COMPLETE" };
  }
  throw new ProbeTransportError("PROBE_FRAME_INVALID", "Unknown probe frame type.");
}

function constantTimeHashMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, "base64url");
  const expectedBytes = Buffer.from(expected, "base64url");
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function validPayloadMetadata(payload: unknown, expected: ProbeTransportContext): payload is ProbePayload {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const candidate = payload as Partial<ProbePayload>;
  return candidate.probeVersion === FINGERPRINT_PROBE_VERSION
    && candidate.sessionId === expected.sessionId
    && candidate.jobId === expected.jobId
    && candidate.profileId === expected.profileId
    && candidate.profileName === expected.profileName
    && candidate.phase === expected.phase
    && candidate.attemptId === expected.attemptId;
}

export class ProbeFrameCollector {
  private readonly chunks = new Map<number, string>();
  private completion?: Omit<ProbeFrameMetadata, "chunkIndex">;
  private totalChunks?: number;
  private payloadHash?: string;
  private disposed = false;

  constructor(readonly expected: ProbeTransportContext) {
    assertProbeTransportContext(expected);
  }

  acceptTitle(title: string): boolean {
    if (this.disposed) throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe collector is disposed.");
    const frame = parseProbeTitleFrame(title, this.expected);
    if (!frame) return false;
    const metadata = frame.metadata;
    if (
      (this.totalChunks !== undefined && this.totalChunks !== metadata.totalChunks)
      || (this.payloadHash !== undefined && this.payloadHash !== metadata.payloadHash)
    ) {
      throw new ProbeTransportError("PROBE_CHUNK_CONFLICT", "Probe frames disagree on total chunks or payload hash.");
    }
    this.totalChunks = metadata.totalChunks;
    this.payloadHash = metadata.payloadHash;
    if (frame.type === "DONE") {
      if (this.completion && (
        this.completion.totalChunks !== metadata.totalChunks
        || this.completion.payloadHash !== metadata.payloadHash
      )) {
        throw new ProbeTransportError("PROBE_CHUNK_CONFLICT", "Conflicting probe completion frames were received.");
      }
      this.completion = metadata;
      return this.ready;
    }
    const dataMetadata = frame.metadata;
    const existing = this.chunks.get(dataMetadata.chunkIndex);
    if (existing !== undefined && existing !== frame.chunk) {
      throw new ProbeTransportError("PROBE_CHUNK_CONFLICT", `Probe chunk ${dataMetadata.chunkIndex} was duplicated with different data.`);
    }
    this.chunks.set(dataMetadata.chunkIndex, frame.chunk);
    return this.ready;
  }

  get ready(): boolean {
    return Boolean(this.completion)
      && this.totalChunks !== undefined
      && this.chunks.size === this.totalChunks;
  }

  decode(): ProbePayload {
    if (this.disposed) throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe collector is disposed.");
    if (!this.ready || !this.completion || this.totalChunks === undefined || !this.payloadHash) {
      throw new ProbeTransportError("PROBE_INCOMPLETE", `Probe evidence is incomplete (${this.chunks.size}/${this.totalChunks ?? 0} chunks or completion missing).`);
    }
    const encoded = Array.from({ length: this.totalChunks }, (_, index) => this.chunks.get(index) ?? "").join("");
    if (!encoded || encoded.length > MAX_PROBE_CHUNKS * MAX_PROBE_CHUNK_LENGTH || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe payload encoding is invalid or exceeds limits.");
    }
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.length > MAX_PROBE_PAYLOAD_BYTES || bytes.toString("base64url") !== encoded) {
      throw new ProbeTransportError("PROBE_FRAME_INVALID", "Probe payload is truncated or not canonical base64url.");
    }
    const json = bytes.toString("utf8");
    const actualHash = createHash("sha256").update(json, "utf8").digest("base64url");
    if (!constantTimeHashMatches(actualHash, this.payloadHash)) {
      throw new ProbeTransportError("PROBE_HASH_MISMATCH", "Probe payload SHA-256 does not match the frame metadata.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(json) as unknown;
    } catch (error) {
      throw new ProbeTransportError("PROBE_PAYLOAD_INVALID", `Probe payload JSON is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!validPayloadMetadata(parsed, this.expected)) {
      throw new ProbeTransportError("PROBE_CONTEXT_MISMATCH", "Probe payload metadata does not match the expected operation.");
    }
    if (canonicalProbePayload(parsed) !== json) {
      throw new ProbeTransportError("PROBE_CONTEXT_MISMATCH", "Probe payload metadata/canonical form does not match the expected operation.");
    }
    return parsed;
  }

  dispose(): void {
    this.disposed = true;
    this.chunks.clear();
    this.completion = undefined;
    this.totalChunks = undefined;
    this.payloadHash = undefined;
  }
}

export function decodeProbeTitleFrames(titles: Iterable<string>, expected: ProbeTransportContext): ProbePayload {
  const collector = new ProbeFrameCollector(expected);
  try {
    for (const title of titles) collector.acceptTitle(title);
    return collector.decode();
  } finally {
    collector.dispose();
  }
}

export type ProbeTitleSubscriber = (listener: (title: string) => void) => () => void;

export function waitForProbePayload(
  subscribe: ProbeTitleSubscriber,
  expected: ProbeTransportContext,
  options: { timeoutMs: number; signal?: AbortSignal }
): Promise<ProbePayload> {
  return new Promise((resolve, reject) => {
    const collector = new ProbeFrameCollector(expected);
    let settled = false;
    let unsubscribe: () => void = () => {};
    const cleanup = () => {
      clearTimeout(timer);
      unsubscribe();
      options.signal?.removeEventListener("abort", onAbort);
      collector.dispose();
    };
    const finish = (error?: unknown, payload?: ProbePayload) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(payload!);
    };
    const onAbort = () => finish(new ProbeTransportError("PROBE_ABORTED", "Probe collection was aborted."));
    const timer = setTimeout(
      () => finish(new ProbeTransportError("PROBE_TIMEOUT", "Probe collection timed out.")),
      Math.max(1, options.timeoutMs)
    );
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const release = subscribe((title) => {
      if (settled) return;
      try {
        if (collector.acceptTitle(title)) finish(undefined, collector.decode());
      } catch (error) {
        finish(error);
      }
    });
    unsubscribe = release;
    if (settled) unsubscribe();
  });
}

function contextHexFromUrl(url: URL): string | undefined {
  const entries = [...url.searchParams.entries()];
  const contexts = entries.filter(([key]) => key.toLocaleLowerCase() === "ctx");
  if (contexts.length !== 1 || entries.some(([key]) => key.toLocaleLowerCase() !== "ctx")) return undefined;
  return contexts[0]![1];
}

function windowsFilePathKey(url: URL): string {
  return normalize(fileURLToPath(url)).replace(/\\/g, "/").toLocaleLowerCase("en-US");
}

export function verifyProbeStartUrl(expectedUrl: string, actualUrl: string): ProbeUrlVerification {
  let expected: URL;
  let actual: URL;
  try {
    expected = new URL(expectedUrl);
    actual = new URL(actualUrl);
  } catch {
    return { valid: false, probeFileMatches: false, contextDecoded: false, semanticContextMatches: false, errorCode: "PROBE_URL_INVALID" };
  }
  if (expected.protocol !== "file:" || actual.protocol !== "file:") {
    return { valid: false, probeFileMatches: false, contextDecoded: false, semanticContextMatches: false, errorCode: "PROBE_URL_SCHEME_MISMATCH" };
  }
  let expectedPath: string;
  let actualPath: string;
  try {
    expectedPath = windowsFilePathKey(expected);
    actualPath = windowsFilePathKey(actual);
  } catch {
    return { valid: false, probeFileMatches: false, contextDecoded: false, semanticContextMatches: false, errorCode: "PROBE_URL_INVALID" };
  }
  const probeFileMatches = expectedPath === actualPath
    && basename(expectedPath) === basename(actualPath);
  if (!probeFileMatches) {
    return { valid: false, probeFileMatches: false, contextDecoded: false, semanticContextMatches: false, errorCode: "PROBE_URL_PATH_MISMATCH" };
  }
  const expectedHex = contextHexFromUrl(expected);
  const actualHex = contextHexFromUrl(actual);
  if (!expectedHex || !actualHex) {
    return { valid: false, probeFileMatches: true, contextDecoded: false, semanticContextMatches: false, errorCode: "PROBE_URL_CONTEXT_MISSING" };
  }
  let expectedContext: FingerprintProbeContext;
  let actualContext: FingerprintProbeContext;
  try {
    expectedContext = decodeProbeContext(expectedHex);
    actualContext = decodeProbeContext(actualHex);
  } catch {
    return { valid: false, probeFileMatches: true, contextDecoded: false, semanticContextMatches: false, errorCode: "PROBE_URL_CONTEXT_INVALID" };
  }
  const semanticContextMatches = canonicalProbeContext(expectedContext) === canonicalProbeContext(actualContext);
  return {
    valid: semanticContextMatches,
    probeFileMatches: true,
    contextDecoded: true,
    semanticContextMatches,
    actualContext,
    errorCode: semanticContextMatches ? undefined : "PROBE_URL_CONTEXT_MISMATCH"
  };
}

function probeSource(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'">
  <meta name="referrer" content="no-referrer">
  <title>Offline fingerprint probe</title>
  <style>body{font:14px system-ui;background:#101411;color:#dce8df;padding:24px}code{word-break:break-all}</style>
</head>
<body>
  <h1>Offline profile verification</h1>
  <p>This local page does not send network requests and does not read accounts, cookies, tokens, passwords, TOTP, or proxy credentials.</p>
  <code id="status">measuring</code>
  <script>
  void (async () => {
    'use strict';
    const VERSION = ${JSON.stringify(FINGERPRINT_PROBE_VERSION)};
    const PROTOCOL = ${JSON.stringify(FINGERPRINT_TITLE_PROTOCOL)};
    const MAX_CHUNKS = ${MAX_PROBE_CHUNKS};
    const CHUNK_LENGTH = ${PROBE_DEFAULT_CHUNK_LENGTH};
    const MAX_FRAME_LENGTH = ${MAX_PROBE_FRAME_LENGTH};
    const MAX_CONTEXT_HEX_LENGTH = ${MAX_PROBE_CONTEXT_HEX_LENGTH};
    const params = new URLSearchParams(location.search);
    const base64Url = ${BROWSER_BASE64_URL_FUNCTION};
    const canonical = (value) => {
      if (Array.isArray(value)) return value.map(canonical);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
    };
    const sha256 = async (text) => {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
      let binary = ''; for (const byte of digest) binary += String.fromCharCode(byte);
      return base64Url(btoa(binary));
    };
    const shortHash = (value) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      let result = 0x811c9dc5;
      for (let index = 0; index < text.length; index += 1) {
        result ^= text.charCodeAt(index); result = Math.imul(result, 0x01000193);
      }
      return (result >>> 0).toString(16).padStart(8, '0');
    };
    const contextEntries = [...params.entries()].filter(([key]) => key.toLowerCase() === 'ctx');
    if (contextEntries.length !== 1 || [...params.keys()].some((key) => key.toLowerCase() !== 'ctx')) {
      document.title = 'GLAFP2|ERROR|INVALID_CONTEXT'; return;
    }
    const contextHex = contextEntries[0][1];
    let probeContext;
    try {
      if (!contextHex || contextHex.length > MAX_CONTEXT_HEX_LENGTH || contextHex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(contextHex)) throw new Error('hex');
      const bytes = new Uint8Array(contextHex.length / 2);
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(contextHex.slice(index * 2, index * 2 + 2), 16);
      const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      probeContext = JSON.parse(json);
      const expectedKeys = ['attemptId','jobId','phase','profileId','profileName','protocolVersion','sessionId'];
      const actualKeys = Object.keys(probeContext).sort();
      if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys) || JSON.stringify(canonical(probeContext)) !== json) throw new Error('schema');
    } catch {
      document.title = 'GLAFP2|ERROR|INVALID_CONTEXT'; return;
    }
    const { sessionId, jobId, profileId, profileName, phase, attemptId, protocolVersion } = probeContext;
    if (protocolVersion !== 2 || !/^[A-Za-z0-9._:-]{1,64}$/.test(sessionId) || !/^[A-Za-z0-9._:-]{1,64}$/.test(jobId)
      || !/^[A-Za-z0-9._:-]{1,64}$/.test(attemptId) || !/^[a-f0-9]{24}$/i.test(profileId)
      || !/^[ABC]$/.test(phase) || !profileName || profileName.length > 256 || profileName.includes('|')) {
      document.title = 'GLAFP2|ERROR|INVALID_CONTEXT'; return;
    }
    const markerKey = 'gla-observed-profile-storage-marker-v1';
    let storageMarker = localStorage.getItem(markerKey);
    if (!storageMarker) {
      const markerBytes = new Uint8Array(32); crypto.getRandomValues(markerBytes);
      storageMarker = [...markerBytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(markerKey, storageMarker);
    }
    const canvasHash = () => {
      const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 80;
      const context = canvas.getContext('2d'); context.textBaseline = 'top'; context.font = '18px Arial'; context.fillStyle = '#f60';
      context.fillRect(12, 12, 100, 38); context.fillStyle = '#069'; context.fillText('GoLogin offline verification', 16, 18);
      context.globalCompositeOperation = 'multiply'; context.fillStyle = 'rgba(0,140,90,.65)'; context.beginPath(); context.arc(210, 38, 25, 0, Math.PI * 2); context.fill();
      return shortHash(canvas.toDataURL());
    };
    const clientRectsHash = () => {
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:0;top:0;width:137.25px;font:13.5px Arial;letter-spacing:.17px;visibility:hidden';
      host.textContent = 'Client rectangles offline verification'; document.body.appendChild(host);
      const values = [...host.getClientRects()].map((rect) => [rect.width, rect.height]); host.remove(); return shortHash(values);
    };
    const webgl = () => {
      const canvas = document.createElement('canvas'); canvas.width = 96; canvas.height = 96;
      const context = canvas.getContext('webgl', { preserveDrawingBuffer: true }) || canvas.getContext('experimental-webgl', { preserveDrawingBuffer: true });
      if (!context) return { vendor: 'unavailable', renderer: 'unavailable', imageHash: 'unavailable' };
      const extension = context.getExtension('WEBGL_debug_renderer_info');
      const vendor = extension ? context.getParameter(extension.UNMASKED_VENDOR_WEBGL) : context.getParameter(context.VENDOR);
      const renderer = extension ? context.getParameter(extension.UNMASKED_RENDERER_WEBGL) : context.getParameter(context.RENDERER);
      context.clearColor(0.17, 0.43, 0.71, 1); context.clear(context.COLOR_BUFFER_BIT);
      const pixels = new Uint8Array(96 * 96 * 4); context.readPixels(0, 0, 96, 96, context.RGBA, context.UNSIGNED_BYTE, pixels);
      return { vendor: String(vendor), renderer: String(renderer), imageHash: shortHash([...pixels]) };
    };
    const webglResult = webgl();
    const payload = {
      probeVersion: VERSION, sessionId, jobId, profileId, profileName, phase, attemptId,
      measuredAt: new Date().toISOString(), storageMarker,
      values: {
        userAgent: navigator.userAgent, platform: navigator.platform, language: navigator.language,
        languages: [...navigator.languages], hardwareConcurrency: navigator.hardwareConcurrency ?? null,
        deviceMemory: navigator.deviceMemory ?? null,
        screen: { width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight, colorDepth: screen.colorDepth, pixelDepth: screen.pixelDepth },
        viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight, outerWidth: window.outerWidth, outerHeight: window.outerHeight },
        devicePixelRatio: window.devicePixelRatio, visualViewportScale: window.visualViewport ? window.visualViewport.scale : null,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, canvasHash: canvasHash(), clientRectsHash: clientRectsHash(),
        webglVendor: webglResult.vendor, webglRenderer: webglResult.renderer, webglImageHash: webglResult.imageHash
      }
    };
    const canonicalJson = JSON.stringify(canonical(payload));
    const payloadHash = await sha256(canonicalJson);
    const bytes = new TextEncoder().encode(canonicalJson);
    let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
    const encoded = base64Url(btoa(binary));
    const chunks = Array.from({ length: Math.ceil(encoded.length / CHUNK_LENGTH) }, (_, index) => encoded.slice(index * CHUNK_LENGTH, (index + 1) * CHUNK_LENGTH));
    if (!chunks.length || chunks.length > MAX_CHUNKS) { document.title = 'GLAFP2|ERROR|PAYLOAD_LIMIT'; return; }
    const prefix = PROTOCOL + '|DATA|' + sessionId + '|' + jobId + '|' + profileId + '|' + phase + '|' + attemptId;
    const frames = chunks.map((chunk, index) => prefix + '|' + index + '|' + chunks.length + '|' + payloadHash + '|' + chunk);
    frames.push(PROTOCOL + '|DONE|' + sessionId + '|' + jobId + '|' + profileId + '|' + phase + '|' + attemptId + '|' + chunks.length + '|' + payloadHash + '|COMPLETE');
    if (frames.some((frame) => frame.length > MAX_FRAME_LENGTH)) { document.title = 'GLAFP2|ERROR|FRAME_LIMIT'; return; }
    let frameIndex = 0;
    const publish = () => {
      document.title = frames[frameIndex];
      document.querySelector('#status').textContent = 'evidence frame ' + (frameIndex + 1) + '/' + frames.length;
      frameIndex = (frameIndex + 1) % frames.length;
    };
    publish(); setInterval(publish, 120);
  })();
  </script>
</body>
</html>`;
}

export function extractFingerprintProbeInlineScript(html: string): string {
  const match = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/i);
  if (!match?.[1]) {
    throw new FingerprintProbeGenerationError("Generated probe HTML does not contain exactly one inline script.");
  }
  if ((html.match(/<script(?:\s|>)/gi) ?? []).length !== 1) {
    throw new FingerprintProbeGenerationError("Generated probe HTML contains an unexpected script count.");
  }
  return match[1];
}

export function generateFingerprintProbeArtifact(): GeneratedProbeArtifact {
  const html = probeSource();
  return {
    html,
    inlineScript: extractFingerprintProbeInlineScript(html),
    version: FINGERPRINT_PROBE_VERSION,
    logicalHash: fingerprintProbeHash(html)
  };
}

export function validateGeneratedFingerprintProbe(artifact: GeneratedProbeArtifact): void {
  if (artifact.version !== FINGERPRINT_PROBE_VERSION) {
    throw new FingerprintProbeGenerationError("Generated probe version does not match the production probe version.");
  }
  if (artifact.logicalHash !== fingerprintProbeHash(artifact.html)) {
    throw new FingerprintProbeGenerationError("Generated probe logical hash does not match its HTML source.");
  }
  if (extractFingerprintProbeInlineScript(artifact.html) !== artifact.inlineScript) {
    throw new FingerprintProbeGenerationError("Generated probe inline script does not match its HTML source.");
  }
  try {
    new Function(artifact.inlineScript);
  } catch (error) {
    throw new FingerprintProbeGenerationError(
      `Generated probe JavaScript failed syntax validation: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

export function fingerprintProbeHash(source = probeSource()): string {
  return createHash("sha256").update(source, "utf8").digest("base64url");
}

export function defaultFingerprintProbePath(): string {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || process.env.TMP || ".";
  return join(base, "GoLogin UI Automation", `fingerprint-probe-${FINGERPRINT_PROBE_VERSION}.html`);
}

export async function ensureFingerprintProbe(
  path = defaultFingerprintProbePath(),
  generate: () => GeneratedProbeArtifact = generateFingerprintProbeArtifact
): Promise<FingerprintProbeArtifact> {
  let generated: GeneratedProbeArtifact;
  try {
    generated = generate();
    validateGeneratedFingerprintProbe(generated);
  } catch (error) {
    if (error instanceof FingerprintProbeGenerationError) throw error;
    throw new FingerprintProbeGenerationError("Fingerprint probe generation failed.", { cause: error });
  }
  try {
    await atomicWriteFile(path, generated.html);
    const readBack = await readFile(path, "utf8");
    if (readBack !== generated.html || fingerprintProbeHash(readBack) !== generated.logicalHash) {
      throw new FingerprintProbeGenerationError("Published probe artifact failed read-back integrity verification.");
    }
  } catch (error) {
    if (error instanceof FingerprintProbeGenerationError) throw error;
    throw new FingerprintProbeGenerationError("Fingerprint probe artifact could not be published atomically.", { cause: error });
  }
  return {
    path,
    version: generated.version,
    hash: generated.logicalHash,
    source: generated.html
  };
}

export function fingerprintProbeUrl(
  artifact: FingerprintProbeArtifact,
  input: Omit<ProbeTransportContext, "sessionId">,
  sessionId: string = randomUUID()
): { url: string; context: ProbeTransportContext } {
  const context: ProbeTransportContext = { ...input, sessionId };
  assertProbeTransportContext(context);
  const url = pathToFileURL(artifact.path);
  url.searchParams.set("ctx", encodeProbeContext(fingerprintContext(context)));
  return { url: url.href, context };
}
