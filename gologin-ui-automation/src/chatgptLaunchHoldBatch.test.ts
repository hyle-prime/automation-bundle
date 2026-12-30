import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as bridgeModule from "./core/chatgptExtensionBridge.js";
import * as ownership from "./core/autoCreateProcessOwnership.js";
import * as poolModule from "./core/workerPool.js";
import * as retryModule from "./utils/retry.js";
import * as manualModule from "./core/chatgptLoginManualAction.js";
import { ProfileStartClickError } from "./gologin/profileRuntime.js";
import { DEFAULT_RUNTIME_SETTINGS } from "./core/types.js";

const source = readFileSync("src/core/chatgptLoginBatchService.ts", "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const nativeRequire = createRequire(new URL("./core/chatgptLoginBatchService.ts", import.meta.url));

// Execute the complete production batch orchestrator, including its failure
// cleanup loop. Only external UI/placement effects are replaced; nonce storage,
// result waiters, startup reconciliation, admission and cleanup remain real.
test("production batch keeps all twelve jobs when three Run acknowledgements time out after opening", async () => {
  const bridge = new bridgeModule.ChatGptExtensionBridge({ portRange: [0], persistNativeAuthState: false });
  bridge.setMaxListeners(32); // Twelve independent result/startup listeners are expected.
  const profiles = Array.from({ length: 12 }, (_, i) => ({ name: `fixture-${i}`, profileId: String(i + 1).padStart(24, "0"), extensionNonce: `fixture-nonce-${i}` }));
  const ambiguous = new Set([1, 8, 10]);
  const calls: string[] = [], admitted: string[] = [];
  let loginUiReady = 0, workflowStarted = 0;
  const logs: Array<{ action: string; profile?: string }> = [];
  let plan: any;
  const runtime = {
    ProfileStartClickError,
    requestProfileStart: async (_page: unknown, name: string) => {
      const index = profiles.findIndex(p => p.name === name), p = profiles[index]!;
      calls.push(name);
      bridge.emit("event", { nonce: p.extensionNonce, profileName: name, type: "state", state: "boot", helperVersion: bridgeModule.EXPECTED_CHATGPT_HELPER_VERSION });
      if (ambiguous.has(index)) throw new ProfileStartClickError(p.profileId, name, new Error("click acknowledgement timed out after opening"));
      return { profile: name, profileId: p.profileId, status: "requested" };
    },
    readVerifiedProfileIdentity: () => { throw new Error("a connected helper must prevent another UI lookup or Run"); }
  };
  const pending = new Set(profiles.slice(0,5).map(p => p.profileId));
  const modules: Record<string, unknown> = {
    "../gologin/creationActionTrace.js": { setCreationActionContext() {} },
    "../gologin/profileRuntime.js": runtime,
    "../gologin/selectors.js": { createProfileSearchMemo: () => ({}) },
    "../utils/retry.js": retryModule,
    "./chatgptLoginManualAction.js": manualModule,
    "./chatgptExtensionBridge.js": { ...bridgeModule, ChatGptExtensionBridge: class { constructor() { return bridge; } } },
    "./chatgptExtensionBridgeRuntime.js": { supportsPersistentChatGptBridgeRuntime: () => false },
    "./workerPool.js": poolModule,
    "./autoCreateProcessOwnership.js": { ...ownership, inspectStartupProfile: async (id: string) => pending.delete(id) ? {state:"stopped"} : ({
      state: "running", identity: Number(id) + ":638000000000000001", directory: "C:\\fixture\\GoLogin\\profiles\\" + id
    }) },
    "./windowArrangerService.js": {
      scanWindowProfiles: async () => ({ monitors: [] }),
      calculateWindowProfilePlacementPlan: (names: string[], columns: number) => (plan = {
        columns, rows: 3, monitor: { deviceName: "fixture" },
        slots: names.map(profileName => ({ profileName, left: 0, top: 0, width: 500, height: 300 }))
      }),
      watchAndPlaceProfileWindows: async (_plan: unknown, options: { processIdentities: Map<string, string>; onPlaced(name: string): void }) => {
        assert.equal(options.processIdentities.size, profiles.length);
        for (const p of profiles) assert.equal(options.processIdentities.get(p.name), Number(p.profileId) + ":638000000000000001");
        // This assertion fails against the original implementation: it had
        // already deleted the three live helper jobs before arrangement.
        for (const p of profiles) assert.equal(bridge.hasNonce(p.extensionNonce), true, p.name);
        for (const p of profiles) { options.onPlaced(p.name); admitted.push(p.name); }
        queueMicrotask(() => {
          for (const p of profiles) bridge.emit("event", {
            nonce: p.extensionNonce, profileName: p.name, type: "result", state: "logged_in",
            status: "login_success", notes: "login_success", helperVersion: bridgeModule.EXPECTED_CHATGPT_HELPER_VERSION
          });
        });
        return { ok: true, slots: plan.slots.map((slot: object) => ({ ...slot, placed: true })) };
      }
    }
  };
  const exports: Record<string, any> = {};
  runInNewContext(compiled, { exports, require: (name: string) => modules[name] ?? nativeRequire(name),
    setTimeout, clearTimeout, queueMicrotask, AbortController, AbortSignal, process: { env: { APPDATA: "C:\\fixture" } }, console, Date });
  try {
    const result = await exports.loginChatGptForCreatedProfilesBatch({
      createdProfiles: profiles, accounts: profiles.map(() => ({ username: "fixture@example.invalid", password: "dummy", totpSecret: "" })),
      maxParallel: 3, autoArrangeProfileWindows: true, autoCreateOfferGate: true,
      settings: DEFAULT_RUNTIME_SETTINGS, goLoginPage: {},
      onAutoCreateWorkflowStarted: () => { workflowStarted += 1; },
      onLoginUiReady: () => { loginUiReady += 1; },
      logger: { write: async (record: { action: string; profile?: string }) => { logs.push(record); } }
    });
    assert.equal(result.success, 12);
    assert.equal(result.failed, 0);
    assert.equal(admitted.length, 12);
    assert.equal(loginUiReady, 1, "the shared GoLogin UI lease is released once startup is verified");
    assert.equal(workflowStarted, 12, "each accepted downstream workflow persists its ownership receipt");
    assert.equal(calls.length, 12, "no ambiguous Run may be replayed");
    assert.equal(new Set(calls).size, 12);
    assert.equal(logs.filter(log => log.action === "chatgpt:profile_start_dispatch_failed").length, 0);
    assert.equal(logs.filter(log => log.action === "chatgpt:profile-login-admitted").length, 12);
    assert.equal(profiles.some(p => bridge.hasNonce(p.extensionNonce)), false, "normal completion still revokes credentials");
    assert.equal(bridge.listenerCount("event"), 0, "batch completion removes every temporary waiter");
  } finally { await bridge.stop(); }
});

import { waitForPlacementProcess } from "./core/chatgptLoginBatchService.js";

test("placement retries an unavailable process inventory until a complete scan confirms the profile", async () => {
  let scans = 0;
  const expected = { state: "running" as const, identity: "102:638910000000000000", directory: "C:\\profiles\\fixture" };
  const actual = await waitForPlacementProcess(async () => ++scans < 3
    ? { state: "unknown" as const, reason: "BROWSER_COMMAND_UNAVAILABLE" as const, retryReason: "PERSISTENT" as const }
    : expected, () => true, new AbortController().signal, 1000, async () => {});
  assert.deepEqual(actual, expected);
  assert.equal(scans, 3);
});

for (const change of ["disappears", "becomes readable"] as const) {
  test('placement waits for the target when an unrelated unreadable browser ' + change + ' during startup', async () => {
    const id = "a".repeat(24), root = "C:\\profiles";
    const signal = new AbortController().signal;
    const other = { pid: 17, created: "638000000000000000", name: "chrome.exe" };
    const main = { ...other, pid: 18, command: 'chrome.exe --user-data-dir=' + root + '\\' + id };
    const snapshots = [
      [{ ...other, command: null }],
      change === "disappears" ? [] : [{ ...other, command: "chrome.exe --user-data-dir=C:\\other" }],
      [main]
    ];
    let polls = 0;
    const result = await waitForPlacementProcess(() => ownership.inspectStartupProfile(
      id, root, undefined, signal, undefined, async () => {
        const rows = snapshots.shift()!;
        return JSON.stringify({ complete: true, count: rows.length, rows });
      }
    ), () => true, signal, 1000, async () => { polls++; });
    assert.deepEqual(result, { state: "running", identity: main.pid + ":" + main.created, directory: root + "\\" + id });
    assert.equal(polls, 1);
  });
}

test("placement retains the unavailable inventory reason when its retry deadline expires", async () => {
  const unavailable = { state: "unknown" as const, reason: "BROWSER_COMMAND_UNAVAILABLE" as const, retryReason: "PERSISTENT" as const };
  assert.deepEqual(await waitForPlacementProcess(async () => unavailable, () => true,
    new AbortController().signal, 0), unavailable);
});

test("placement stops polling on cancellation, ownership loss or deadline", async () => {
  const controller = new AbortController();
  let active = true;
  const stopped = async () => ({ state: "stopped" as const });
  await assert.rejects(waitForPlacementProcess(stopped, () => active, controller.signal, 0), /PROCESS_TIMEOUT/);
  await assert.rejects(waitForPlacementProcess(stopped, () => active, controller.signal, 1000,
    async () => { active = false; }), /OWNER_CHANGED/);
  await assert.rejects(waitForPlacementProcess(stopped, () => true, controller.signal, 1000,
    async () => { controller.abort(); }), {name:"AbortError"});
});

test("a transient inventory change cannot bypass the placement deadline or an identity conflict", async () => {
  const signal = new AbortController().signal;
  const pending = { state: "unknown", reason: "UNCONFIRMED", retryReason: "DISAPPEARED" } as const;
  await assert.rejects(waitForPlacementProcess(async () => pending, () => true, signal, 0), /PLACEMENT_PROCESS_TIMEOUT/);

  const conflict = { state: "unknown", reason: "IDENTITY_CONFLICT", retryReason: "PID_REUSED" } as const;
  let polls = 0;
  const result = await waitForPlacementProcess(async () => polls ? conflict : pending,
    () => true, signal, 1000, async () => { assert.equal(++polls, 1); });
  assert.equal(result, conflict);
});

test("placement never retries ambiguous process identity", async () => {
  const conflict = { state: "unknown" as const, reason: "AMBIGUOUS_DIRECTORY" as const };
  assert.equal(await waitForPlacementProcess(async () => conflict, () => true,
    new AbortController().signal, 1000, async () => assert.fail("unexpected poll")), conflict);
});
