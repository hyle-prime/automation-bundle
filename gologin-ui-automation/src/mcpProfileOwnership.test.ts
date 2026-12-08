import assert from "node:assert/strict";
import test from "node:test";
import { win32 } from "node:path";
import { gpmProfileSchema } from "./gpm/schemas.js";
import { resolveExistingRuntime, resolveProfileDirectory, validateBrowserIdentity, verifyProfileStopped, type BrowserProcessEvidence, type ProfileOwnershipDependencies, type RuntimeSnapshot } from "./mcp/profileOwnership.js";

const root = "C:\\GPM_Profile";
const directory = `${root}\\profile-a`;
const profile = gpmProfileSchema.parse({ id: "a", name: "Fixture", profile_path: "profile-a" });
const processRow: BrowserProcessEvidence = { pid: 42, startedAt: "2026-10-10T01:00:00.000Z", main: true, inspectable: true, directories: [directory], ports: ["9222"] };
function snapshot(row: Partial<BrowserProcessEvidence> = {}): RuntimeSnapshot {
  return { processes: [{ ...processRow, ...row }], listeners: [{ pid: 42, port: 9222, address: "127.0.0.1" }] };
}
function fixture(overrides: Partial<ProfileOwnershipDependencies> = {}): ProfileOwnershipDependencies {
  return {
    platform: "win32",
    async profileSavePath() { return root; },
    async canonicalPath(path) { return win32.normalize(path); },
    async snapshot() { return snapshot(); },
    async version(endpoint) { assert.equal(endpoint, "http://127.0.0.1:9222"); return { webSocketDebuggerUrl: "ws://localhost:9222/devtools/browser/fixture-id" }; },
    ...overrides
  };
}

test("existing runtime binds a relative profile directory, process generation and browser identity", async () => {
  let snapshots = 0;
  const result = await resolveExistingRuntime(profile, fixture({ async snapshot() { snapshots += 1; return snapshot(); } }));
  assert.deepEqual(result, { endpoint: "http://127.0.0.1:9222", browserPid: 42, processStartedAt: processRow.startedAt, profileDirectory: directory, browserIdentity: "ws://127.0.0.1:9222/devtools/browser/fixture-id" });
  assert.equal(snapshots, 2, "runtime evidence is reacquired after metadata verification");
});

test("absolute directories bypass settings and canonical aliases match case insensitively", async () => {
  const absolute = gpmProfileSchema.parse({ id: "a", name: "Fixture", profile_path: "C:\\alias\\profile-a" });
  const deps = fixture({
    async profileSavePath() { assert.fail("absolute profile should not read settings"); },
    async canonicalPath(path) { return path.startsWith("C:\\alias") ? directory.toUpperCase() : win32.normalize(path); }
  });
  assert.equal((await resolveExistingRuntime(absolute, deps)).browserPid, 42);
});

test("directory resolver rejects traversal, root-only and escaping canonical junctions", async () => {
  for (const path of ["..\\outside", "C:relative", ".", "", "\\\\server\\share", "\\rooted-without-drive", "C:\\profile:stream", "bad\npath"]) {
    const input = gpmProfileSchema.parse({ id: "a", name: "Fixture", profile_path: path });
    await assert.rejects(resolveProfileDirectory(input, fixture()), /directory|root/);
  }
  await assert.rejects(resolveProfileDirectory(profile, fixture({ async canonicalPath(path) { return path === directory ? "C:\\outside\\profile-a" : path; } })), /outside/);
  await assert.rejects(resolveProfileDirectory(profile, fixture({ platform: "linux" })), /Windows/);
});

test("zero or multiple main processes fail before any metadata request", async () => {
  for (const processes of [[], [processRow, { ...processRow, pid: 43 }], [{ ...processRow, main: false }]]) {
    await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return { processes, listeners: snapshot().listeners }; }, async version() { assert.fail("unproven process must not fetch metadata"); } })), /exactly one/);
  }
});

test("port bounds, missing flags and ambiguous flags fail closed", async () => {
  for (const ports of [[], ["0"], ["65536"], ["-1"], ["9222.5"], ["9222evil"], ["9222", "9223"]]) {
    await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return snapshot({ ports }); } })), /port|identity/);
  }
  await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return snapshot({ directories: [directory, directory] }); } })), /ambiguous/);
  await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return snapshot({ startedAt: "" }); } })), /identity/);
  await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return snapshot({ inspectable: false }); } })), /inspect/);
});

test("a listener owned by another PID or not bound to loopback cannot prove ownership", async () => {
  for (const listeners of [[], [{ pid: 43, port: 9222, address: "127.0.0.1" }], [{ pid: 42, port: 9222, address: "0.0.0.0" }], [...snapshot().listeners, { pid: 43, port: 9222, address: "::1" }], [...snapshot().listeners, ...snapshot().listeners]]) {
    await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return { processes: [processRow], listeners }; } })), /listener/);
  }
});

test("metadata identity must be local, unauthenticated, browser-scoped and on the proven port", () => {
  for (const value of [undefined, {}, { webSocketDebuggerUrl: 3 }]) assert.throws(() => validateBrowserIdentity(value, 9222), /identity/);
  for (const value of ["ws://evil.example:9222/devtools/browser/id", "ws://127.0.0.1:9223/devtools/browser/id", "ws://user:secret@127.0.0.1:9222/devtools/browser/id", "wss://127.0.0.1:9222/devtools/browser/id", "ws://127.0.0.1:9222/devtools/page/id", "ws://127.0.0.1:9222/devtools/browser/id?token=secret", "ws://127.0.0.1:9222/devtools/browser/id#fragment"]) {
    assert.throws(() => validateBrowserIdentity({ webSocketDebuggerUrl: value }, 9222), /identity/);
  }
  assert.equal(validateBrowserIdentity({ webSocketDebuggerUrl: "ws://[::1]:9222/devtools/browser/id" }, 9222), "ws://127.0.0.1:9222/devtools/browser/id");
});

test("PID, creation time, debugging port and listener are rechecked after HTTP", async () => {
  for (const altered of [snapshot({ pid: 43 }), snapshot({ startedAt: "2026-10-10T01:00:01.000Z" }), { processes: [{ ...processRow, ports: ["9223"] }], listeners: [{ pid: 42, port: 9223, address: "127.0.0.1" }] }, { processes: [processRow], listeners: [] }]) {
    let calls = 0;
    await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return ++calls === 1 ? snapshot() : altered; } })), /changed|listener/);
    assert.equal(calls, 2);
  }
});

test("canonical profile directory is rechecked after metadata and cannot switch roots", async () => {
  let roots = 0;
  await assert.rejects(resolveExistingRuntime(profile, fixture({ async profileSavePath() { return ++roots === 1 ? root : "C:\\OtherRoot"; } })), /exactly one|changed/);
});

test("stopped-profile ownership uses the same relative path resolver", async () => {
  await assert.rejects(verifyProfileStopped(profile, fixture()), /already running/);
  await verifyProfileStopped(profile, fixture({ async snapshot() { return { processes: [], listeners: [] }; } }));
  await verifyProfileStopped(profile, fixture({ async snapshot() { return snapshot({ directories: [`${root}\\profile-ab`] }); } }));
});

test("attach uses positive process evidence while stopped verification remains strict", async () => {
  const unknown = { ...processRow, pid: 99, inspectable: false, main: false, directories: [], ports: [] };
  const deps = fixture({ async snapshot() { return { ...snapshot(), processes: [processRow, unknown] }; } });
  assert.equal((await resolveExistingRuntime(profile, deps)).browserPid, 42);
  await assert.rejects(verifyProfileStopped(profile, fixture({ async snapshot() { return { processes: [unknown], listeners: [] }; } })), /inspect/);
  await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return { ...snapshot(), processes: [processRow, { ...unknown, directories: [directory] }] }; } })), /inspect/);
  await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return { ...snapshot(), processes: [processRow, { ...unknown, ports: ["9222"] }] }; } })), /Conflicting/);
  await assert.rejects(resolveExistingRuntime(profile, fixture({ async snapshot() { return { ...snapshot(), processes: [processRow, { ...unknown, pid: 42 }] }; } })), /Conflicting/);
  const unrelatedMissing = fixture({ async snapshot() { return { ...snapshot(), processes: [processRow, { ...processRow, pid: 100, directories: ["C:\\Gone"] }] }; }, async canonicalPath(path) { if (path === "C:\\Gone") throw new Error("gone"); return path; } });
  assert.equal((await resolveExistingRuntime(profile, unrelatedMissing)).browserPid, 42);
});
