import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { setImmediate as flush } from "node:timers/promises";

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { resolve, reject, promise };
}

// Execute the actual entry point with no Electron, filesystem state or services.
async function harness(startupFailure = false) {
  const app = new EventEmitter();
  const events: string[] = [];
  const stop = deferred();
  const bridge = deferred();
  const warnings: string[] = [];
  const deadlines: number[] = [];
  let deadline: (() => void) | undefined;
  function quit() {
    let prevented = false;
    app.emit("before-quit", { preventDefault() { prevented = true; } });
    if (!prevented) events.push("quit");
  }
  Object.assign(app, { quit, requestSingleInstanceLock: () => true, whenReady: async () => {},
    exit: (code: number) => events.push("exit-" + code), isPackaged: true });
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, getURL() {}, isDestroyed: () => false });
    async loadFile() { if (startupFailure) throw Error("synthetic"); }
    isDestroyed() { return false; }
    show() { events.push("show"); }
  }
  const script = readFileSync(new URL("../../src/desktop/main.ts", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replaceAll("import.meta.url", '"file:///fake/main.js"');
  const js = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  await runInNewContext("(async()=>{" + js + "})()", {
    app, BrowserWindow: Window, JobRunner: class {}, isPrivateNoiInvocation: () => false,
    fileURLToPath: () => "", dirname: () => "", join: () => "", pathToFileURL: () => ({href:"file:///fake"}),
    process: { platform: "win32", env: {} }, ensureWindowsAppData() {}, readSettings: async () => ({}),
    setAutoWindowArrangeEnabled: async () => {}, stopAutoWindowArrange() { events.push("arrange"); },
    registerIpc: () => async () => { events.push("stop"); await stop.promise; events.push("persisted"); },
    shutdownPersistentChatGptBridge: async () => { events.push("bridge"); await bridge.promise; },
    isTrustedRendererUrl: () => true, dialog: { showErrorBox() {} },
    console: { warn: (...args: string[]) => warnings.push(...args) },
    setTimeout: (fn: () => void, delay: number) => { deadlines.push(delay); deadline = fn; return 1; }, clearTimeout: () => { deadline = undefined; }
  });
  await flush();
  return { app, events, quit, stop, bridge, warnings, deadlines, expire: () => deadline?.() };
}

test("window close and repeated quit wait for durable Stop then bridge exactly once", async () => {
  const h = await harness();
  h.app.emit("window-all-closed");
  h.quit();
  await flush();
  assert.deepEqual(h.events, ["show", "arrange", "stop"]);
  h.stop.resolve();
  await flush();
  assert.deepEqual(h.events, ["show", "arrange", "stop", "persisted", "bridge"]);
  h.bridge.resolve();
  await flush();
  h.expire();
  assert.deepEqual(h.events, ["show", "arrange", "stop", "persisted", "bridge", "quit"]);
});

test("hung disposer expires once without claiming cleanup and ignores late resolution", async () => {
  const h = await harness();
  h.quit();
  h.expire();
  await flush();
  assert.equal(h.events.filter(item => item === "quit").length, 1);
  assert.deepEqual(h.warnings, ["[OPERATOR_SHUTDOWN_TIMEOUT]"]);
  h.stop.resolve();
  h.bridge.resolve();
  await flush();
  assert.equal(h.events.filter(item => item === "quit").length, 1);
});

test("startup failure preserves exit code and waits for disposal even during another quit", async () => {
  const h = await harness(true);
  h.quit();
  assert.deepEqual(h.events, ["arrange", "stop"]);
  h.stop.resolve();
  h.bridge.resolve();
  await flush();
  assert.deepEqual(h.events, ["arrange", "stop", "persisted", "bridge", "exit-76"]);
});

import { createIpcDisposer } from "./ipcDisposal.js";
test("IPC blocks admission synchronously and keeps transports alive until Stop settles", async () => {
  const log: string[] = [];
  const stop = deferred();
  const close = deferred();
  const dispose = createIpcDisposer([
    () => log.push("fenced"),
    async () => { log.push("native"); await close.promise; },
    () => log.push("companion")
  ], async () => { log.push("stop"); await stop.promise; });
  const first = dispose();
  assert.equal(dispose(), first);
  assert.deepEqual(log, ["fenced", "stop"]);
  let done = false;
  void first.then(() => { done = true; });
  stop.resolve();
  await flush();
  assert.deepEqual(log, ["fenced", "stop", "native", "companion"]);
  assert.equal(done, false);
  close.resolve();
  await first;
  assert.equal(done, true);
});

test("rejected Stop and throwing dependency do not suppress other cleanups or leak raw errors", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  let closed = false;
  const dispose = createIpcDisposer([() => {}, () => { throw Error("private"); }, () => { closed = true; }],
    async () => { throw Error("private"); });
  await dispose();
  assert.equal(closed, true);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [["[OPERATOR_DISPOSE_FAILED]"], ["[OPERATOR_DISPOSE_FAILED]"]]);
});

test("slow Stop and bridge share a single deadline even across repeated quit requests", async () => {
  const h = await harness();
  h.quit();
  await flush();
  h.quit();
  assert.deepEqual(h.events, ["show", "arrange", "stop"]);
  h.stop.resolve();
  await flush();
  h.quit();
  assert.deepEqual(h.deadlines, [30_000]);
  assert.deepEqual(h.events, ["show", "arrange", "stop", "persisted", "bridge"]);
  h.expire();
  assert.deepEqual(h.events, ["show", "arrange", "stop", "persisted", "bridge", "quit"]);
  h.bridge.resolve();
  await flush();
  h.expire();
  assert.deepEqual(h.warnings, ["[OPERATOR_SHUTDOWN_TIMEOUT]"]);
  assert.deepEqual(h.events, ["show", "arrange", "stop", "persisted", "bridge", "quit"]);
});

test("failed persistence never reports a commit and bridge failure stays redacted", async () => {
  const h = await harness();
  h.quit();
  h.stop.reject(Error("synthetic-private-write"));
  await flush();
  assert.deepEqual(h.events, ["show", "arrange", "stop", "bridge"]);
  assert.deepEqual(h.warnings, ["[OPERATOR_IPC_STOP_FAILED]"]);
  h.bridge.reject(Error("synthetic-private-bridge"));
  await flush();
  h.expire();
  assert.deepEqual(h.events, ["show", "arrange", "stop", "bridge", "quit"]);
  assert.deepEqual(h.warnings, ["[OPERATOR_IPC_STOP_FAILED]", "[OPERATOR_BRIDGE_STOP_FAILED]"]);
});

test("startup failure keeps exit code when bridge settles after the deadline", async () => {
  const h = await harness(true);
  h.stop.resolve();
  await flush();
  assert.deepEqual(h.events, ["arrange", "stop", "persisted", "bridge"]);
  h.expire();
  assert.deepEqual(h.events, ["arrange", "stop", "persisted", "bridge", "exit-76"]);
  h.bridge.resolve();
  await flush();
  assert.deepEqual(h.events, ["arrange", "stop", "persisted", "bridge", "exit-76"]);
  assert.deepEqual(h.warnings, ["[OPERATOR_SHUTDOWN_TIMEOUT]"]);
});
