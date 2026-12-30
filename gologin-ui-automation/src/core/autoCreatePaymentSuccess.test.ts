import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendAutoCreateSuccessAccount, finalizeAutoCreatePaymentSuccess } from "./autoCreatePaymentSuccess.js";

test("queued success cleanup does not claim the browser has stopped", async () => {
  const stages: string[] = [];
  const result = await finalizeAutoCreatePaymentSuccess({
    email: "synthetic@example.invalid", delayMs: 0, wait: async () => undefined,
    confirmAccountSaved: async () => true,
    onStage: stage => { stages.push(stage); },
    stopProfile: async () => "cleanup_queued" as const
  });
  assert.equal(result, "already_present");
  assert.deepEqual(stages, ["success_wait_started", "success_account_saved",
    "success_stop_started", "success_cleanup_queued"]);
  assert.equal(stages.includes("success_stop_completed"), false);
});

test("success account writer appends one email idempotently", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-success-"));
  const path = join(directory, "success_accounts.txt");
  try {
    assert.equal(await appendAutoCreateSuccessAccount("user@example.test", path), "appended");
    assert.equal(await appendAutoCreateSuccessAccount("USER@example.test", path), "already_present");
    assert.equal(await readFile(path, "utf8"), "user@example.test\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("payment success waits, persists the email, then stops the profile", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-finalize-"));
  const path = join(directory, "success_accounts.txt");
  const order: string[] = [];
  try {
    await finalizeAutoCreatePaymentSuccess({
      email: "winner@example.test",
      path,
      delayMs: 30_000,
      wait: async (delayMs) => { assert.equal(delayMs, 30_000); order.push("wait"); },
      onStage: (stage) => { order.push(stage); },
      stopProfile: async () => {
        assert.equal(await readFile(path, "utf8"), "winner@example.test\n");
        order.push("stop");
      }
    });
    assert.deepEqual(order, ["success_wait_started", "wait", "success_account_saved",
      "success_stop_started", "stop", "success_stop_completed"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed email write keeps the owned profile open", async () => {
  let stopped = false;
  const result = await finalizeAutoCreatePaymentSuccess({
    email: "invalid-email",
    delayMs: 0,
    wait: async () => undefined,
    stopProfile: async () => { stopped = true; }
  });
  assert.equal(result, "write_failed");
  assert.equal(stopped, false);
});

test("cleanup requires a confirmed account receipt when the extension is the writer", async () => {
  let stopped = false;
  const result = await finalizeAutoCreatePaymentSuccess({ email: "winner@example.test", delayMs: 0,
    wait: async () => undefined, confirmAccountSaved: async () => false,
    stopProfile: async () => { stopped = true; }
  });
  assert.equal(result, "write_failed");
  assert.equal(stopped, false);
});

test("a retired run cannot persist success or close its old browser after the wait", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-retired-success-"));
  const path = join(directory, "success_accounts.txt");
  let current = true, stopped = false;
  try {
    await assert.rejects(finalizeAutoCreatePaymentSuccess({ email: "old@example.test", path,
      wait: async () => { current = false; }, shouldContinue: () => current,
      stopProfile: async () => { stopped = true; }
    }), /retired run/);
    await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
    assert.equal(stopped, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a diagnostics failure cannot prevent an already-saved success from reaching cleanup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "auto-create-finalize-diagnostics-"));
  const path = join(directory, "success_accounts.txt");
  let stopped = false;
  try {
    await finalizeAutoCreatePaymentSuccess({
      email: "winner@example.test", path, delayMs: 0, wait: async () => undefined,
      onStage: () => { throw new Error("diagnostics unavailable"); },
      stopProfile: async () => { stopped = true; }
    });
    assert.equal(await readFile(path, "utf8"), "winner@example.test\n");
    assert.equal(stopped, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
