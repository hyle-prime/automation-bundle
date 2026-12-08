import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AutomationCoordinator } from "./core/automationCoordinator.js";

test("automation coordinator serializes in-process operations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-"));
  const coordinator = new AutomationCoordinator(join(directory, "automation.lock"));
  let active = 0;
  let maxActive = 0;
  try {
    await Promise.all(["one", "two"].map((id) => coordinator.runExclusive(id, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
    })));
    assert.equal(maxActive, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("automation coordinator refuses a live cross-process owner", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-live-"));
  const lockPath = join(directory, "automation.lock");
  await writeFile(lockPath, JSON.stringify({
    version: 1,
    ownerToken: "live-owner",
    pid: process.pid,
    operationId: "desktop-job",
    createdAt: new Date().toISOString()
  }));
  try {
    await assert.rejects(
      () => new AutomationCoordinator(lockPath).runExclusive("cli-job", async () => undefined, { timeoutMs: 20 }),
      /locked by desktop-job/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("automation coordinator recovers a dead process lock without deleting live locks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-stale-"));
  const lockPath = join(directory, "automation.lock");
  await writeFile(lockPath, JSON.stringify({
    version: 1,
    ownerToken: "dead-owner",
    pid: 2147483647,
    operationId: "dead-job",
    createdAt: new Date(0).toISOString()
  }));
  try {
    const result = await new AutomationCoordinator(lockPath).runExclusive("replacement", async () => "ok");
    assert.equal(result, "ok");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("proxy extraction can use an independent coordinator while an automation job holds its lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-coordinator-independent-"));
  const automation = new AutomationCoordinator(join(directory, "automation.lock"));
  const extraction = new AutomationCoordinator(join(directory, "proxy-extraction.lock"));
  let releaseAutomation!: () => void;
  let markAutomationStarted!: () => void;
  const automationStarted = new Promise<void>((resolve) => { markAutomationStarted = resolve; });
  const holdAutomation = new Promise<void>((resolve) => { releaseAutomation = resolve; });
  try {
    const automationRun = automation.runExclusive("quick-create", async () => {
      markAutomationStarted();
      await holdAutomation;
    });
    await automationStarted;

    const extractionResult = await extraction.runExclusive("proxy:extract:cliproxy", async () => "fetched");
    assert.equal(extractionResult, "fetched");

    releaseAutomation();
    await automationRun;
  } finally {
    releaseAutomation?.();
    await rm(directory, { recursive: true, force: true });
  }
});
