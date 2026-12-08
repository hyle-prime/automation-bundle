import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  base64UrlFromBase64,
  decodeProbeTitleFrames,
  ensureFingerprintProbe,
  FINGERPRINT_PROBE_VERSION,
  fingerprintProbeHash,
  fingerprintProbeUrl,
  FingerprintProbeGenerationError,
  generateFingerprintProbeArtifact,
  validateGeneratedFingerprintProbe,
  type GeneratedProbeArtifact
} from "./core/fingerprintProbe.js";

function runtimeContext() {
  return {
    jobId: "Job-UPPER-V4",
    profileId: "aaaaaaaaaaaaaaaaaaaaaaaa",
    profileName: "Profile-UPPER-V4",
    phase: "A" as const,
    attemptId: "Attempt-UPPER-V4"
  };
}

async function executeProductionProbe() {
  const generated = generateFingerprintProbeArtifact();
  const artifact = {
    path: "C:\\probe\\fingerprint-probe-1.2.1.html",
    version: generated.version,
    hash: generated.logicalHash,
    source: generated.html
  };
  const probe = fingerprintProbeUrl(artifact, runtimeContext(), "Session-UPPER-V4");
  const titles: string[] = [];
  const status = { textContent: "" };
  const storage = new Map<string, string>();
  const networkCalls: string[] = [];
  const document = {
    body: { appendChild: () => undefined },
    querySelector: (selector: string) => selector === "#status" ? status : null,
    createElement: (tag: string) => {
      if (tag === "canvas") {
        const context2d = {
          textBaseline: "", font: "", fillStyle: "", globalCompositeOperation: "",
          fillRect: () => undefined, fillText: () => undefined, beginPath: () => undefined,
          arc: () => undefined, fill: () => undefined
        };
        return {
          width: 0,
          height: 0,
          getContext: (kind: string) => kind === "2d" ? context2d : null,
          toDataURL: () => "data:image/png;base64,offline"
        };
      }
      return {
        style: { cssText: "" },
        textContent: "",
        getClientRects: () => [{ width: 137.25, height: 17.5 }],
        remove: () => undefined
      };
    }
  } as Record<string, unknown>;
  Object.defineProperty(document, "title", {
    configurable: true,
    get: () => titles.at(-1) ?? "",
    set: (value: string) => { titles.push(String(value)); }
  });
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); }
  };
  const navigator = {
    userAgent: "Offline Chrome/148",
    platform: "Win32",
    language: "en-US",
    languages: ["en-US", "en"],
    hardwareConcurrency: 8,
    deviceMemory: 8,
    sendBeacon: () => { networkCalls.push("sendBeacon"); return false; }
  };
  const screen = { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 };
  const window = { innerWidth: 1280, innerHeight: 720, outerWidth: 1300, outerHeight: 760, devicePixelRatio: 1, visualViewport: { scale: 1 } };
  const network = (name: string) => () => { networkCalls.push(name); throw new Error(`${name} is forbidden`); };
  const fakeSetInterval = (callback: () => void) => {
    for (let index = 0; index < 300; index += 1) callback();
    return 1;
  };
  const run = new Function(
    "document", "location", "localStorage", "navigator", "screen", "window", "crypto", "btoa",
    "TextEncoder", "TextDecoder", "URLSearchParams", "Intl", "Date", "Math", "Uint8Array",
    "JSON", "Object", "Array", "String", "Number", "setInterval", "fetch", "XMLHttpRequest", "WebSocket",
    generated.inlineScript
  );
  run(
    document,
    { search: new URL(probe.url.toLocaleLowerCase("en-US")).search },
    localStorage,
    navigator,
    screen,
    window,
    webcrypto,
    (value: string) => Buffer.from(value, "binary").toString("base64"),
    TextEncoder,
    TextDecoder,
    URLSearchParams,
    Intl,
    Date,
    Math,
    Uint8Array,
    JSON,
    Object,
    Array,
    String,
    Number,
    fakeSetInterval,
    network("fetch"),
    network("XMLHttpRequest"),
    network("WebSocket")
  );
  for (let attempt = 0; attempt < 50 && !titles.some((title) => title.startsWith("GLAFP2|DONE|")); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return { generated, probe, titles, storage, networkCalls };
}

test("generated production probe 1.2.1 inline script parses as a complete program", () => {
  const generated = generateFingerprintProbeArtifact();
  validateGeneratedFingerprintProbe(generated);
  assert.equal(generated.version, "1.2.1");
  assert.equal(generated.version, FINGERPRINT_PROBE_VERSION);
  assert.match(generated.html, /fingerprint-probe|Offline fingerprint probe/);
  assert.doesNotMatch(generated.inlineScript, /\/\+\/g|\/\/\/g/);
  assert.doesNotThrow(() => new Function(generated.inlineScript));
});

test("production Base64URL conversion handles plus, slash, and padding", () => {
  assert.equal(base64UrlFromBase64("+/8="), "-_8");
});

test("syntax-invalid generated probe fails before an existing artifact is replaced", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-probe-generation-"));
  const path = join(directory, "probe.html");
  try {
    await writeFile(path, "existing-valid-artifact", "utf8");
    const valid = generateFingerprintProbeArtifact();
    const invalidScript = "void (async () => { if ( })();";
    const invalidHtml = valid.html.replace(valid.inlineScript, invalidScript);
    const invalid: GeneratedProbeArtifact = {
      html: invalidHtml,
      inlineScript: invalidScript,
      version: valid.version,
      logicalHash: fingerprintProbeHash(invalidHtml)
    };
    await assert.rejects(
      ensureFingerprintProbe(path, () => invalid),
      (error: unknown) => error instanceof FingerprintProbeGenerationError
        && error.code === "PROBE_GENERATION_FAILED"
        && error.retryable === false
    );
    assert.equal(await readFile(path, "utf8"), "existing-valid-artifact");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("actual production probe runtime decodes lowercase ctx and emits valid DATA plus DONE", async () => {
  const result = await executeProductionProbe();
  const frames = result.titles.filter((title) => title.startsWith("GLAFP2|"));
  assert.ok(frames.some((title) => title.startsWith("GLAFP2|DATA|")));
  assert.ok(frames.some((title) => title.startsWith("GLAFP2|DONE|")));
  const payload = decodeProbeTitleFrames(frames, result.probe.context);
  assert.equal(payload.profileName, "Profile-UPPER-V4");
  assert.equal(payload.phase, "A");
  assert.equal(payload.storageMarker, result.storage.get("gla-observed-profile-storage-marker-v1"));
  assert.match(payload.storageMarker, /^[a-f0-9]{64}$/);
  assert.match(frames.find((title) => title.startsWith("GLAFP2|DONE|")) ?? "", /\|[A-Za-z0-9_-]{43}\|COMPLETE$/);
});

test("actual production probe runtime performs no network operation", async () => {
  const result = await executeProductionProbe();
  assert.deepEqual(result.networkCalls, []);
  assert.match(result.generated.html, /connect-src 'none'/);
  assert.doesNotMatch(result.generated.inlineScript, /\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/);
});
