import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { Logger } from "../utils/logger.js";
import { JobRunner } from "./jobRunner.js";
import type { JobRequest } from "./types.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { AutomationCoordinator } from "./automationCoordinator.js";

for (const kind of ["error", "string", "hostile"] as const) {
  test(`terminal log failure preserves the job result and keeps ${kind} rejection private`, async (t) => {
    const canary = "SYNTHETIC_PRIVATE_PATH";
    const rejection = kind === "error" ? new Error(canary) : kind === "string" ? canary : {
      toString() { throw new Error(canary); }
    };
    const output = t.mock.method(console, "error", () => {});
    const actions: string[] = [];
    t.mock.method(Logger.prototype, "write", async (event: Parameters<Logger["write"]>[0]) => {
      actions.push(event.action);
      if (event.action === "job:terminal") throw rejection;
    });
    const runner = new JobRunner(false, async () => {
      if (kind === "string") throw new Error("dispatch failed");
      return { status: "success" };
    });
    const events: unknown[] = [];
    runner.subscribe(event => events.push(event));
    const result = await runner.run({
      command: "dry-run",
      settings: { debugHost: "127.0.0.1", screenshotFolder: tmpdir(), logFolder: tmpdir() } as JobRequest["settings"]
    });
    assert.equal(result.status, kind === "string" ? "failed" : "success");
    if (kind === "string") assert.equal(result.error, "dispatch failed");
    assert.equal(runner.isRunning(), false);
    assert.deepEqual(actions, ["job:log-start", "job:terminal"]);
    assert.equal(output.mock.callCount(), 1);
    assert.ok(!JSON.stringify([output.mock.calls[0].arguments, events, result]).includes(canary));
    assert.deepEqual(output.mock.calls[0].arguments, [`Failed to write terminal job record for job ${result.jobId}.`]);
  });
}

for (const kind of ["dispatch", "hostile", "open", "revoked"] as const) {
  test("job failure protects disk, events, console and result for " + kind, async t => {
    const root = await mkdtemp(join(tmpdir(), "job-privacy-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const canary = "SYNTHETIC_CANARY_923";
    const output = t.mock.method(console, "log", () => {});
    const warnings = t.mock.method(console, "error", () => {});
    if (kind === "open") t.mock.method(Logger.prototype, "write", async () => {
      throw new Error("cannot open " + canary);
    });
    let dispatched = false;
    const runner = new JobRunner(false, async (_, logger) => {
      dispatched = true;
      if (kind === "revoked") {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        throw proxy;
      }
      if (kind === "hostile") throw { toString() { throw Error(canary); } };
      logger.registerSecrets([canary]);
      await logger.write({ action: "fixture", status: "failed", message: "Authorization: Bearer HEADER_FIXTURE_X" });
      throw Error("Request failed " + canary + " token=TOKEN_FIXTURE_Y");
    }, new AutomationCoordinator(join(root, "guard.lock")));
    const events: unknown[] = [];
    runner.subscribe(event => events.push(event));
    const result = await runner.run({ command: "dry-run",
      settings: { debugHost: "127.0.0.1", screenshotFolder: root, logFolder: root } as JobRequest["settings"] });
    assert.equal(result.status, "failed");
    assert.equal(dispatched, kind !== "open");
    assert.equal(runner.isRunning(), false);
    const file = kind === "open" ? "" : await readFile(result.logPath!, "utf8");
    if (kind === "dispatch") assert.match(file, /Request failed/);
    const publicText = JSON.stringify([result, events, file, output.mock.calls.map(c => c.arguments),
      warnings.mock.calls.map(c => c.arguments)]);
    for (const secret of [canary, "HEADER_FIXTURE_X", "TOKEN_FIXTURE_Y"]) assert.equal(publicText.includes(secret), false);
  });
}
