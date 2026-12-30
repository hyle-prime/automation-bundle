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
  stages?: string[];
  review?: (profile: { profileId: string }) => void | Promise<void>;
  clock?: ReturnType<typeof reviewClock>;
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
    AbortController, AbortSignal, setTimeout: options.clock?.schedule ?? setTimeout,
    clearTimeout: options.clock?.cancel ?? clearTimeout, queueMicrotask, console, Date
  });
  await assert.rejects(exports.loginChatGptForCreatedProfilesBatch({
    createdProfiles: [profile], accounts: [{ username: "fixture@example.invalid", password: "", totpSecret: "" }],
    maxParallel: 1, autoArrangeProfileWindows: false, autoCreateOfferGate: true,
    settings: {}, goLoginPage: {}, signal: controller.signal,
    logger: { write: async (row: { details?: { stage?: string } }) => {
      if (row.details?.stage) options.stages?.push(row.details.stage);
    }, writeDiagnostic() {} },
    onAutoCreateWorkflowStarted: async () => { calls.push("binding"); await options.bind?.(); calls.push("bound"); },
    onAutoCreateSuccessOwnerReview: options.review,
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

test("a rejected ownership receipt cannot consume a late success or poison a new independent prepare", async () => {
  let preparations = 0;
  const stages: string[] = [];
  const calls = await fixture({
    stages,
    bind: async () => { if (++preparations === 1) throw new Error("private_marker"); },
    run: async ({ observe, bind, calls }) => {
      assert.equal(await bind(), false);
      observe("wrong"); observe("fixture", "other");
      observe(); observe();
      await nextTurn();
      assert.deepEqual(calls, ["binding"]);
      assert.deepEqual(await Promise.all([bind(), bind()]), [true, true]);
      await nextTurn();
      observe();
      assert.equal(await bind(), true);
    }
  });
  assert.deepEqual(calls, ["binding", "binding", "bound", "notified"]);
  assert.deepEqual(stages.filter(stage => stage.startsWith("success_")), [
    "success_owner_unconfirmed", "success_payment_observed", "success_waiting_for_owner"
  ]);
});

test("early success survives an unsuccessful prepare without authorizing a callback", async () => {
  let attempts = 0;
  const calls = await fixture({
    bind: async () => { if (++attempts === 1) throw new Error("rejected"); },
    run: async ({ observe, bind, calls }) => {
      observe();
      assert.equal(await bind(), false);
      await nextTurn();
      assert.deepEqual(calls, ["binding"]);
      assert.equal(await bind(), true);
      await nextTurn();
    }
  });
  assert.deepEqual(calls, ["binding", "binding", "bound", "notified"]);
});

test("a retired attempt cannot replay prepare or deliver a waiting success", async () => {
  const stages: string[] = [];
  const calls = await fixture({
    stages,
    bind: async () => { throw new Error("rejected"); },
    run: async ({ observe, bind, abort }) => {
      assert.equal(await bind(), false);
      abort();
      observe(); observe();
      assert.equal(await bind(), false);
      await nextTurn();
    }
  });
  assert.deepEqual(calls, ["binding"]);
  assert.equal(stages.filter(stage => stage === "success_owner_retired").length, 1);
});

function reviewClock() {
  const pending = new Set<() => void>();
  return {
    schedule(fn: () => void, ms: number) {
      if (ms !== 15_000) return setTimeout(fn, ms);
      pending.add(fn);
      return fn;
    },
    cancel(timer: (() => void) | NodeJS.Timeout) {
      if (typeof timer === "function") pending.delete(timer);
      else clearTimeout(timer);
    },
    expire() {
      for (const fn of [...pending]) {
        pending.delete(fn);
        fn();
      }
    },
    pending
  };
}

test("BUG-028 11411 late observation without independent prepare enters review once, never starts a workflow", async () => {
  const clock = reviewClock();
  const stages: string[] = [];
  const reviews: string[] = [];
  const calls = await fixture({
    clock, stages, review: profile => { reviews.push(profile.profileId); },
    run: async ({ observe, calls }) => {
      observe("other"); observe("fixture", "other");
      assert.equal(clock.pending.size, 0);
      observe(); observe();
      assert.equal(clock.pending.size, 1);
      assert.deepEqual(reviews, []);
      clock.expire();
      await nextTurn();
      observe(); clock.expire();
      await nextTurn();
      assert.deepEqual(reviews, ["a".repeat(24)]);
      assert.deepEqual(calls, []);
    }
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(stages.filter(stage => stage.startsWith("success_")),
    ["success_payment_observed", "success_waiting_for_owner", "success_owner_review_required"]);
});

test("BUG-028 an independent prepare after review can still deliver exactly once", async () => {
  const clock = reviewClock();
  let reviews = 0;
  const calls = await fixture({ clock, review: () => { reviews++; }, run: async ({ observe, bind }) => {
    observe(); clock.expire();
    await nextTurn();
    assert.equal(reviews, 1);
    assert.equal(await bind(), true);
    observe();
    await nextTurn();
  } });
  assert.deepEqual(calls, ["binding", "bound", "notified"]);
});

test("BUG-028 abort or verified binding cancels review before expiry", async () => {
  for (const abortFirst of [true, false]) {
    const clock = reviewClock();
    let reviews = 0;
    await fixture({ clock, review: () => { reviews++; }, run: async ({ observe, bind, abort }) => {
      observe();
      assert.equal(clock.pending.size, 1);
      if (abortFirst) abort(); else assert.equal(await bind(), true);
      assert.equal(clock.pending.size, 0);
      clock.expire();
      await nextTurn();
    } });
    assert.equal(reviews, 0);
  }
});

test("BUG-028 listener teardown flushes one pending review and suppresses private failure text", async () => {
  const clock = reviewClock();
  const stages: string[] = [];
  let reviews = 0;
  const calls = await fixture({ clock, stages, review: async () => { reviews++; throw Error("private_marker"); },
    run: async ({ observe }) => { observe(); } });
  await nextTurn();
  assert.equal(reviews, 1);
  assert.equal(clock.pending.size, 0);
  assert.deepEqual(calls, []);
  assert.equal(stages.filter(stage => stage === "success_owner_review_failed").length, 1);
  assert.ok(!stages.join("").includes("private_marker"));
});
