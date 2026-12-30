import test from "node:test";
import assert from "node:assert/strict";
import { submitAutoCreateInput } from "./autoCreateStartInput.js";

function field() {
  let value = "fixture account input";
  return { read: () => value, clear: () => { value = ""; } };
}
test("reconciliation rejection retains the submitted field", async () => {
  const input = field();
  await assert.rejects(submitAutoCreateInput(input.read, input.clear, async text => {
    assert.equal(text, "fixture account input");
    throw { message: "IPC failed [AC_START_NOI_RECONCILE]" };
  }));
  assert.equal(input.read(), "fixture account input");
});
test("successful submission clears the field and returns its result", async () => {
  const input = field();
  assert.equal(await submitAutoCreateInput(input.read, input.clear, async () => "accepted"), "accepted");
  assert.equal(input.read(), "");
});
for (const error of [new Error("failed [AC_START_STATE_WRITE]"), new Error("transport failure"),
  new Error("[AC_START_NOI_RECONCILE] forged suffix")]) {
  test("other submission failures clear input", async () => {
    const input = field();
    await assert.rejects(submitAutoCreateInput(input.read, input.clear, async () => { throw error; }));
    assert.equal(input.read(), "");
  });
}
test("late reconciliation rejection never restores input explicitly cleared while pending", async () => {
  const input = field();
  let reject!: (error: Error) => void;
  const waiting = new Promise<never>((_, fail) => { reject = fail; });
  const result = submitAutoCreateInput(input.read, input.clear, () => waiting);
  input.clear();
  reject(new Error("failed [AC_START_NOI_RECONCILE]"));
  await assert.rejects(result);
  assert.equal(input.read(), "");
});

test("owner and stop rejections retain input", async () => {
  for (const code of ["OWNER_RECONCILE", "OWNER_UNRESOLVED", "STOP_UNCONFIRMED"]) {
    const input = field();
    await assert.rejects(submitAutoCreateInput(input.read, input.clear, async () => {
      throw new Error("[AC_START_" + code + "]");
    }));
    assert.equal(input.read(), "fixture account input");
  }
});

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { preflightAutoCreateStart } from "../../core/autoCreateTransport.js";

// Exercise the page action including the preflight boundary without starting Electron.
for (const stage of ["preflight", "ipc rejection", "ipc success"]) {
  test("Stop protects replacement input from late Start " + stage, async () => {
    const source = readFileSync("src/desktop/renderer/pages/AutoCreate.tsx", "utf8");
    const action = source.slice(source.indexOf("const execute ="), source.indexOf("  const mode =", source.indexOf("const execute =")));
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pending = new Promise<void>(resolve => { entered = resolve; });
    const initial = { runId: "A", generation: 1, mode: "stopped", noiTransportAvailable: true };
    const replacement = { ...initial, runId: "B", generation: 2 };
    const accountInput = { current: { value: "A" } };
    const accountClearRevision = { current: 0 };
    const sent: string[] = [];
    const snapshots: unknown[] = [];
    const noop = () => {};
    const execute = runInNewContext(ts.transpileModule(action + ";execute", {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText, {
      snapshot: initial, settings: { proxySource: "noi" }, accountInput, accountClearRevision,
      actionSequence: { current: 0 }, actionPending: { current: null }, setBusy: noop, setError: noop,
      clearAccounts() { accountClearRevision.current++; accountInput.current.value = ""; },
      acceptSnapshot(value: unknown) { snapshots.push(value); },
      preflightAutoCreateStart, submitAutoCreateInput,
      window: { gologin: {
        async getAutoCreateStatus() {
          if (stage === "preflight") { entered(); await gate; }
          return initial;
        },
        async startAutoCreate(request: { accountsText: string }) {
          sent.push(request.accountsText);
          entered();
          await gate;
          if (stage === "ipc rejection") throw new Error("[AC_START_STOPPED]");
          return { ...initial, mode: "running" };
        },
        async stopAutoCreate() { return replacement; }
      } }
    });
    const start = execute("start");
    await pending;
    await execute("stop");
    assert.equal(accountInput.current.value, "");
    accountInput.current.value = "B";
    release();
    await start;
    assert.deepEqual(sent, stage === "preflight" ? [] : ["A"]);
    assert.equal(accountInput.current.value, "B");
    assert.deepEqual(snapshots, [replacement]);
  });
}
