import assert from "node:assert/strict";
import test from "node:test";
import { parseDebugInventory, debugProcessIdentity, waitForProfileDebugEndpoint, selectProfileDebugEndpoint, userDataDirectoriesFromCommandLine } from "./profileBrowserCdp.js";

const profileId = "0123456789abcdef01234567";
const profilesRoot = "C:\\Users\\tester\\AppData\\Roaming\\GoLogin\\profiles";
const expectedUserData = `${profilesRoot}\\${profileId}`;

const endpoint = (port: number, userDataDirectory: string, overrides: Partial<{
  pid: number; browser: boolean; listening: boolean;
}> = {}) => ({
  endpoint: `http://127.0.0.1:${port}`,
  port,
  pids: [overrides.pid ?? port],
  owners: [{
    creationTicks: "638000000000000001",
    pid: overrides.pid ?? port,
    userDataDirectories: [userDataDirectory],
    browser: overrides.browser ?? true,
    listening: overrides.listening ?? true
  }]
});

test("CDP selection binds the exact profile directory instead of the first matching page", () => {
  const unrelated = endpoint(41001, `${profilesRoot}\\other-profile-000000000000000000000000`);
  const exact = endpoint(41002, expectedUserData);
  assert.equal(selectProfileDebugEndpoint([unrelated, exact], profileId, profilesRoot, 9223)?.port, 41002);
});

test("CDP selection fails closed when more than one process claims the profile", () => {
  const first = endpoint(41001, expectedUserData);
  const second = endpoint(41002, expectedUserData);
  assert.equal(selectProfileDebugEndpoint([first, second], profileId, profilesRoot, 9223), null);
});

test("CDP selection rejects a non-browser or non-listening owner", () => {
  assert.equal(selectProfileDebugEndpoint([
    endpoint(41001, expectedUserData, { browser: false }),
    endpoint(41002, expectedUserData, { listening: false })
  ], profileId, profilesRoot, 9223), null);
});

test("user-data-dir parsing keeps the exact Windows directory", () => {
  assert.deepEqual(userDataDirectoriesFromCommandLine(
    `orbita.exe --user-data-dir="${expectedUserData}" --remote-debugging-port=41001`
  ), [expectedUserData]);
});


const discoveryOptions = { host: "127.0.0.1" as const, desktopPort: 9223, knownPorts: new Set<number>(),
  timeoutMs: 5000, profileId, profilesRoot };

test("CDP rejects PID reuse on the same port between inventory and target read", async () => {
  const exact = endpoint(42001, expectedUserData);
  const replacement = endpoint(42001, expectedUserData);
  replacement.owners[0]!.creationTicks = "638000000000000002";
  let reads = 0;
  await assert.rejects(waitForProfileDebugEndpoint({ ...discoveryOptions, discovery: {
    list: async () => [reads ? replacement : exact], read: async () => { reads++; return [{ type: "page" }]; }
  }}), /IDENTITY_CHANGED/);
  assert.equal(reads, 1);
});

test("CDP provider failures are bounded and sanitized, never converted to empty inventory", async () => {
  let lists = 0;
  await assert.rejects(waitForProfileDebugEndpoint({ ...discoveryOptions, discovery: {
    list: async () => { if (++lists === 1) throw Object.assign(new Error("canary"), {code: "EPERM"});
      return [endpoint(42001, expectedUserData)]; },
    read: async () => [{ type: "page" }]
  }}), error => error instanceof Error && /ACCESS_DENIED/.test(error.message) && !error.message.includes("canary"));
  assert.equal(lists, 1);
});

test("CDP selection requires creation evidence and an exact loopback endpoint", () => {
  const exact = endpoint(42001, expectedUserData);
  assert.equal(selectProfileDebugEndpoint([{...exact, endpoint: "http://127.0.0.1:9223"}], profileId, profilesRoot, 9223), null);
  exact.owners[0]!.creationTicks = "";
  assert.equal(selectProfileDebugEndpoint([exact], profileId, profilesRoot, 9223), null);
});

test("CDP complete inventory preserves creation evidence and confirms a stable listener", async () => {
  const row = { Port: 43000, PID: 45, CreationTicks: "638000000000000009", Name: "chrome.exe",
    CommandLine: 'chrome.exe --remote-debugging-port=43000 --user-data-dir="' + expectedUserData + '"', Listening: true };
  assert.deepEqual(parseDebugInventory("[]"), []);
  for (const malformed of ["", "canary", "null", "{}", "[", JSON.stringify([row, null]),
    JSON.stringify([row, row]), JSON.stringify([{ ...row, CreationTicks: null }])]) {
    assert.throws(() => parseDebugInventory(malformed), /INVALID_DEBUG_INVENTORY/);
  }
  const result = await waitForProfileDebugEndpoint({ ...discoveryOptions, discovery: {
    list: async () => parseDebugInventory(JSON.stringify([row])),
    read: async () => [{ type: "page" }]
  }});
  assert.equal(debugProcessIdentity(result), "45:638000000000000009");
});

test("CDP cancellation after inventory prevents reading a stale endpoint", async () => {
  const controller = new AbortController();
  let reads = 0;
  await assert.rejects(waitForProfileDebugEndpoint({ ...discoveryOptions, signal: controller.signal, discovery: {
    list: async () => { controller.abort(); return [endpoint(42001, expectedUserData)]; },
    read: async () => { reads++; return [{ type: "page" }]; }
  }}), { name: "AbortError" });
  assert.equal(reads, 0);
});

test("CDP refuses a pre-launch port and duplicate claims before reading targets", async () => {
  let reads = 0;
  await assert.rejects(waitForProfileDebugEndpoint({ ...discoveryOptions, knownPorts: new Set([42001]), discovery: {
    list: async () => [endpoint(42001, expectedUserData)],
    read: async () => { reads++; return [{ type: "page" }]; }
  }}), /DEBUG_PORT_PREEXISTING/);
  assert.equal(reads, 0);
  assert.equal(selectProfileDebugEndpoint([endpoint(42001, expectedUserData, { pid: 4294967296 })], profileId, profilesRoot, 9223), null);
});

test("CDP rejects a separated directory argument as ownership evidence", () => {
  const row = { Port: 43000, PID: 45, CreationTicks: "638000000000000009", Name: "chrome.exe",
    CommandLine: 'chrome.exe --remote-debugging-port=43000 --user-data-dir "' + expectedUserData + '"', Listening: true };
  const endpoints = parseDebugInventory(JSON.stringify([row]));
  assert.equal(selectProfileDebugEndpoint(endpoints, profileId, profilesRoot, 9223), null);
});
