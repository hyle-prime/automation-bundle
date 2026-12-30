import assert from "node:assert/strict";
import test from "node:test";
import { currentAutoCreateStatus, startReplacementAutoCreate } from "./autoCreateIpcSession.js";
import type { AutoCreateSnapshot } from "../core/autoCreateTypes.js";
function fake(runId: string) {
  const state = { runId, generation: 0, mode: "stopped", stopIncomplete: undefined } as AutoCreateSnapshot;
  return { state, starts: 0, snapshot: () => state, status: async () => state,
    async start() { this.starts++; state.mode = "running"; return state; } };
}
function gate() { let resolve!: () => void; const promise = new Promise<void>(done => resolve = done); return { promise, resolve }; }

test("fake IPC first Start admits the old target and starts replacement with a newly initialized registry", async () => {
  const previous = fake("first-hydration");
  const next = fake("replacement-hydration");
  let current = previous;
  const result = await startReplacementAutoCreate({ admitted: previous, target: previous.snapshot(),
    request: { accountsText: "synthetic" }, replace: async () => current = next,
    isCurrent: value => value === current, assertAdmission() {} });
  assert.equal(result, next);
  assert.equal(next.starts, 1);
  assert.equal(previous.starts, 0);
});

test("fake IPC rejects stale admission before replacing or starting", async () => {
  const previous = fake("actual");
  let replacements = 0;
  await assert.rejects(startReplacementAutoCreate({ admitted: previous,
    target: { runId: "older", generation: 0 }, request: { accountsText: "synthetic" },
    replace: async () => { replacements++; return previous; }, isCurrent: () => true, assertAdmission() {} }), /AC_START_STOPPED/);
  assert.equal(replacements, 0);
  assert.equal(previous.starts, 0);
});

test("fake IPC Stop during replacement cancels pending Start", async () => {
  const previous = fake("old");
  const next = fake("new");
  const pending = gate();
  let stopped = false;
  const start = startReplacementAutoCreate({ admitted: previous, target: previous.snapshot(),
    request: { accountsText: "synthetic" }, replace: async () => { await pending.promise; return next; },
    isCurrent: () => true, assertAdmission() { if (stopped) throw new Error("stopped"); } });
  stopped = true;
  pending.resolve();
  await assert.rejects(start, /stopped/);
  assert.equal(next.starts, 0);
});

test("fake IPC stale status from replaced supervisor never receives a newer revision", async () => {
  const previous = fake("old");
  const next = fake("new");
  const pending = gate();
  const entered = gate();
  previous.status = async () => { entered.resolve(); await pending.promise; return previous.state; };
  let current = previous;
  let revision = 0;
  const stamped: string[] = [];
  const input = { ensure: async () => current, isCurrent: (value: typeof previous) => value === current,
    stamp: (state: AutoCreateSnapshot) => { stamped.push(state.runId); return { ...state, revision: ++revision }; } };
  const oldResponse = currentAutoCreateStatus(input);
  await entered.promise;
  current = next;
  const newResponse = await currentAutoCreateStatus(input);
  pending.resolve();
  const late = await oldResponse;
  assert.equal(newResponse.runId, "new");
  assert.equal(late.runId, "new");
  assert.deepEqual(stamped, ["new", "new"]);
  assert.equal(late.revision, 2);
});

test("Stop invalidates the admitted target before the replacement status settles", async () => {
  const previous = fake("previous");
  const next = fake("new");
  const pending = gate();
  const entered = gate();
  const target = previous.snapshot();
  let epoch = 0;
  next.status = async () => { entered.resolve(); await pending.promise; return next.snapshot(); };
  const start = startReplacementAutoCreate({ admitted: previous, target, request: {accountsText:"synthetic"},
    replace: async () => next, isCurrent: () => true,
    assertAdmission() { if (epoch) throw new Error("stopped"); } });
  await entered.promise;
  epoch++;
  pending.resolve();
  await assert.rejects(start, /stopped/);
  assert.equal(next.starts,0);
});
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { assertStartIntent, assertControlTarget, safeControl } from "../core/autoCreateCapabilities.js";
import { canClearSuccessAccounts } from "./autoCreateClearGuard.js";
import { assertAutoCreateAdmission } from "../core/autoCreateTransport.js";

// Exercise the registered handlers without loading Electron or production services.
function fakeControls(enabled: boolean, blockPause = false, blockSetup = false, reservedSlots = 0) {
  const source = readFileSync(new URL("../../src/desktop/ipc.ts", import.meta.url), "utf8");
  const section = (from: string, to: string) => {
    const start = source.indexOf(from), end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start);
    return source.slice(start, end);
  };
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<AutoCreateSnapshot>>();
  const setup = gate();
  const entered = gate(), release = gate();
  const { state } = fake("synthetic");
  state.settings = { proxySource: "local" } as unknown as AutoCreateSnapshot["settings"];
  state.activeOwnedProfiles = 0;
  state.busy = false;
  state.reservedSlots = reservedSlots;
  const clears: unknown[] = [];
  const clearEntered = gate(), clearRelease = gate();
  const successAccounts = {
    async clear(version: unknown) {
      clears.push(version);
      clearEntered.resolve();
      await clearRelease.promise;
      return "cleared";
    }
  };
  let stops = 0;
  const supervisor = {
    snapshot: () => ({ ...state }), status: async () => ({ ...state }),
    async start() { state.mode = "running"; state.generation++; },
    async pause() {
      const before = { ...state };
      state.mode = "paused"; state.generation++;
      state.capabilities = { canResume: true } as AutoCreateSnapshot["capabilities"];
      entered.resolve();
      if (blockPause) {
        await release.promise;
        Object.assign(state, before);
        throw new Error("synthetic persistence failure");
      }
    },
    async resume() { state.mode = "running"; state.generation++; },
    async stop() { stops++; await release.promise; state.mode = "stopped"; state.generation++; return this.snapshot(); }
  };
  if (!blockPause) release.resolve();
  const code = section("let autoCreatePreviousArrangeEnabled", "const autoCreate = async") +
    "const autoCreate = async () => autoCreateSupervisor ??= fakeSupervisor;\n" +
    section('handle("auto-create:success-clear"', 'handle("auto-create:status"');
  runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    companion: undefined, handle: handlers.set.bind(handlers), runner: { isRunning: () => false },
    autoCreateSupervisor: supervisor, fakeSupervisor: supervisor, canClearSuccessAccounts, successAccounts,
    assertStartIntent, assertControlTarget, safeControl, assertAutoCreateAdmission, startReplacementAutoCreate,
    getAutoWindowArrangeStatus: () => ({ enabled }),
    setAutoWindowArrangeEnabled: async (value: boolean) => { enabled = value; },
    automationCoordinator: { runExclusive: async (_name: string, work: () => Promise<void>) => {
      if (blockSetup) { entered.resolve(); await setup.promise; }
      return work();
    } }
  });
  const invoke = (action: string, ...args: unknown[]) => handlers.get("auto-create:" + action)!(null, ...args);
  return { invoke, clears, clearEntered: clearEntered.promise, clearRelease: clearRelease.resolve,
    clear: (version: string) => invoke("success-clear", version) as unknown as Promise<string>, setupDone: setup.resolve, target: supervisor.snapshot(), start: () => invoke("start", {}, supervisor.snapshot(), "start"),
    entered: entered.promise, release: release.resolve, enabled: () => enabled, stops: () => stops };
}

test("Stop reaches the same supervisor during failed Pause persistence only for the admitted target", async () => {
  const ui = fakeControls(false, true);
  const running = await ui.start();
  const pause = assert.rejects(ui.invoke("pause", running), /could not be confirmed/);
  await ui.entered;
  await assert.rejects(ui.invoke("stop", { ...running, runId: "foreign" }));
  await assert.rejects(ui.invoke("stop", { ...running, generation: running.generation - 1 }));
  assert.equal(ui.stops(), 0);
  const stop = ui.invoke("stop", running);
  ui.release();
  const [result] = await Promise.all([stop, pause]);
  assert.equal(result.mode, "stopped");
  assert.equal(ui.stops(), 1);
});

for (const initial of [true, false]) test("Pause and Resume preserve original arrange=" + initial, async () => {
  const ui = fakeControls(initial);
  const running = await ui.start();
  assert.equal(ui.enabled(), false);
  const paused = await ui.invoke("pause", running);
  await assert.rejects(ui.invoke("stop", running));
  const resumed = await ui.invoke("start", undefined, paused, "resume");
  assert.equal(ui.enabled(), false);
  await ui.invoke("stop", resumed);
  assert.equal(ui.enabled(), initial);
});

test("Stop before queued setup prevents late arrange mutation", async () => {
  const ui = fakeControls(true, false, true);
  const start = assert.rejects(ui.start(), /AC_START_STOPPED/);
  await ui.entered;
  const stopped = await ui.invoke("stop", ui.target);
  ui.setupDone();
  await start;
  assert.equal(stopped.mode, "stopped");
  assert.equal(ui.stops(), 1);
  assert.equal(ui.enabled(), true);
});

test("IPC rejects clear when a stopped owner still holds a reservation", async () => {
  const ui = fakeControls(false, false, false, 1);
  ui.clearRelease();
  assert.equal(await ui.clear("first"), "busy");
  assert.deepEqual(ui.clears, []);
});

test("IPC serializes Start with clear and rechecks a queued clear after Start", async () => {
  const ui = fakeControls(false);
  const first = ui.clear("preview");
  await ui.clearEntered;
  const start = ui.start();
  const late = ui.clear("obsolete");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(ui.clears, ["preview"]);
  ui.clearRelease();
  assert.equal(await first, "cleared");
  assert.equal((await start).mode, "running");
  assert.equal(await late, "busy");
  assert.deepEqual(ui.clears, ["preview"]);
});
