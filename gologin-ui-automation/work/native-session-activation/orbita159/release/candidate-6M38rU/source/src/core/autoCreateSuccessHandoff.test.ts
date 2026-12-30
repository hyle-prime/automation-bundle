import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

const source = new URL("../../src/core/chatgptLoginBatchService.ts", import.meta.url);
const compiled = ts.transpileModule(readFileSync(source, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;
const localRequire = createRequire(import.meta.url);

// Exercise the real batch listener and its shared workflow-start receipt. The
// in-memory bridge stops the fixture before any launch or external operation.
async function fixture(options: {
  run: (context: { observe: (name?: string, nonce?: string) => void; bind: () => Promise<boolean>;
    abort: () => void; calls: string[] }) => Promise<void>;
  bind?: () => Promise<void>;
  notify?: () => void | Promise<void>;
}) {
  const profile = { name: "fixture", profileId: "a".repeat(24), extensionNonce: "fixture-nonce" };
  const calls: string[] = [];
  const controller = new AbortController();
  const done = new Error("end of local fixture");
  let bind!: () => Promise<boolean>;
  const bridge = Object.assign(new EventEmitter(), {
    endpoint: { host: "fixture.invalid", port: 0 },
    registerJob() {}, clearNonce() {}, async stop() {},
    setAutoCreateWorkflowPrepareHandler(_nonce: string, prepare: () => Promise<boolean>) { bind = prepare; },
    async start() {
      await options.run({
        observe: (profileName = profile.name, nonce = profile.extensionNonce) => {
          bridge.emit("event", { type: "state", state: "logged_in",
            notes: "auto_create_payment_success", nonce, profileName });
        },
        bind, abort: () => controller.abort(), calls
      });
      throw done;
    }
  });
  const modules: Record<string, unknown> = {
    "./chatgptExtensionBridgeRuntime.js": { supportsPersistentChatGptBridgeRuntime: () => false },
    "./chatgptExtensionBridge.js": { ...localRequire("./chatgptExtensionBridge.js"),
      ChatGptExtensionBridge: class { constructor() { return bridge; } } }
  };
  const exports: Record<string, any> = {};
  runInNewContext(compiled, {
    exports, require: (name: string) => modules[name] ?? localRequire(name),
    AbortController, AbortSignal, setTimeout, clearTimeout, queueMicrotask, console, Date
  });
  await assert.rejects(exports.loginChatGptForCreatedProfilesBatch({
    createdProfiles: [profile], accounts: [{ username: "fixture@example.invalid", password: "", totpSecret: "" }],
    maxParallel: 1, autoArrangeProfileWindows: false, autoCreateOfferGate: true,
    settings: {}, goLoginPage: {}, signal: controller.signal,
    logger: { write: async () => {}, writeDiagnostic() {} },
    onAutoCreateWorkflowStarted: async () => { calls.push("binding"); await options.bind?.(); calls.push("bound"); },
    onAutoCreatePaymentSuccess: () => { calls.push("notified"); return options.notify?.(); }
  }), (error: unknown) => {
    if (error !== done) throw error;
    return true;
  });
  assert.equal(bridge.listenerCount("event"), 0);
  return calls;
}

test("success before workflow preparation waits for the exact independent owner receipt", async () => {
  const calls = await fixture({ run: async ({ observe, bind, calls }) => {
    observe(); observe();
    await nextTurn();
    assert.deepEqual(calls, []);
    assert.equal(await bind(), true);
    await nextTurn();
    observe();
  } });
  assert.deepEqual(calls, ["binding", "bound", "notified"]);
});

test("success while binding waits until persistence completes and coalesces duplicates", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const calls = await fixture({ bind: () => held, run: async ({ observe, bind, calls }) => {
    const receipt = bind();
    await nextTurn();
    observe(); observe();
    await nextTurn();
    try { assert.deepEqual(calls, ["binding"]); }
    finally { release(); }
    assert.equal(await receipt, true);
    await nextTurn();
  } });
  assert.deepEqual(calls, ["binding", "bound", "notified"]);
});

test("after binding only matching notifications run, once even during async delivery", async () => {
  const calls = await fixture({ notify: async () => { await nextTurn(); }, run: async ({ observe, bind, calls }) => {
    assert.equal(await bind(), true);
    observe("wrong"); observe("fixture", "wrong");
    await nextTurn();
    assert.deepEqual(calls, ["binding", "bound"]);
    observe(); observe();
    await nextTurn();
    await nextTurn();
    observe();
  } });
  assert.deepEqual(calls, ["binding", "bound", "notified"]);
});

test("failed owner persistence or cancellation never delivers queued success", async () => {
  const failed = await fixture({ bind: async () => { throw new Error("fixture rejection"); },
    run: async ({ observe, bind }) => {
      observe();
      assert.equal(await bind(), false);
      observe();
      await nextTurn();
    } });
  assert.deepEqual(failed, ["binding"]);
  const cancelled = await fixture({ run: async ({ observe, bind, abort }) => {
    assert.equal(await bind(), true);
    abort();
    observe();
    await nextTurn();
  } });
  assert.deepEqual(cancelled, ["binding", "bound"]);
});

test("cancellation during an outstanding owner receipt discards early success", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const calls = await fixture({ bind: () => pending, run: async ({ observe, bind, abort }) => {
    const receipt = bind();
    await nextTurn();
    observe();
    abort();
    release();
    assert.equal(await receipt, false);
    await nextTurn();
  } });
  assert.deepEqual(calls, ["binding", "bound"]);
});

for (const kind of ["throw", "reject"]) {
  test(`a callback that fails by ${kind} permits a later signal to be accepted once`, async () => {
    let attempts = 0;
    const calls = await fixture({
      notify: () => {
        if (++attempts > 1) return;
        if (kind === "throw") throw new Error("fixture failure");
        return Promise.reject(new Error("fixture failure"));
      },
      run: async ({ observe, bind }) => {
        assert.equal(await bind(), true);
        observe();
        await nextTurn();
        observe(); observe();
        await nextTurn();
        observe();
      }
    });
    assert.deepEqual(calls, ["binding", "bound", "notified", "notified"]);
  });
}
