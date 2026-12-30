import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "../utils/logger.js";
import { ProxyWaitError } from "../utils/proxyWaitReason.js";
import { loggedProxyOperations } from "./loggedProxyOperations.js";
import { createNoiExtensionProxyBridge } from "./noiExtensionProxyBridge.js";

test("serialized proxy logs separate reasons on consecutive reads and retain no previous receipt or raw errors", async t => {
  const dir = await mkdtemp(join(tmpdir(), "noi-reasons-"));
  t.after(async () => { await rm(dir, { force: true, recursive: true }); });
  const logger = new Logger("auto-create", dir);
  const writes: Promise<unknown>[] = [];
  const owner = { generation: 5, slot: 2, operationId: "private-operator" };
  const profile = { profileId: "a".repeat(24), name: "private-profile", extensionNonce: "b".repeat(48),
    bootstrapAttemptId: "c".repeat(48), startupUrl: "https://example.invalid" };
  const id = "11111111-1111-4111-8111-111111111111";
  const results = [
    { code: "PENDING" },
    new ProxyWaitError("job_expired", "private-expiry"),
    new ProxyWaitError("job_expired", "private-expiry-2"),
    new ProxyWaitError("authority_expired", "private-authority"),
    { code: "UNKNOWN", readiness: { requestFailure: "lock_busy" } },
    { code: "UNKNOWN", readiness: { receiptIssue: "empty_reply" } },
    { code: "UNKNOWN", readiness: { receiptIssue: "private-issue" } },
    { code: "PENDING", readiness: { statusIssue: "not_found", receiptAgeMs: 3500, statusGrants: 7 } },
    new Error("private-error"),
    { code: "APPLIED" }
  ];
  const session = createNoiExtensionProxyBridge(() => ({
    prepareTrialNoiProxyRequest: () => true,
    waitForTrialNoiProxyResult: async () => {
      const next = results.shift()!;
      if (next instanceof Error) throw next;
      return { requestId: id, ...next, acceptance: next.code === "APPLIED" ? "ACCEPTED" : "UNKNOWN", ok: next.code === "APPLIED" };
    }
  } as never)).forOwner(owner);
  const signal = new AbortController().signal;
  await session.registerProfile(profile, signal);
  const ops = loggedProxyOperations(session, owner, { write(input) {
    const write = logger.write(input);
    writes.push(write);
    return write;
  }});
  assert.equal(await ops.requestProxy(owner, profile, id, signal, {} as never), "PENDING");
  for (let i = 0; i < 6; i++) assert.equal(await ops.readProxyStatus!(owner, profile, id, signal, {} as never), "UNKNOWN");
  assert.equal(await ops.readProxyStatus!(owner, profile, id, signal, {} as never), "PENDING");
  assert.equal(await ops.readProxyStatus!(owner, profile, id, signal, {} as never), "UNKNOWN");
  assert.equal(await ops.readProxyStatus!(owner, profile, id, signal, {} as never), "APPLIED");
  await Promise.all(writes);
  const raw = await readFile(logger.logPath, "utf8");
  for (const secret of ["private-", profile.extensionNonce, id, profile.profileId]) assert.ok(!raw.includes(secret));
  const rows = raw.trim().split(/\r?\n/).map(line => JSON.parse(line)).filter(row => row.details.stage === "status");
  assert.deepEqual(rows.map(row => row.details.outcome), ["JOB_EXPIRED", "JOB_EXPIRED", "AUTHORITY_EXPIRED", "LOCK_BUSY",
    "EMPTY_REPLY", "HELPER_NO_REASON", "PENDING", "WAIT_FAILED", "APPLIED"]);
  assert.match(rows[0].message, /đã hết hạn/);
  assert.equal(rows[0].details.code, undefined);
  assert.equal(rows[1].details.reasonChanged, false);
  assert.match(rows[1].message, /2 lần liên tiếp/);
  assert.equal(rows[2].details.previousReason, "JOB_EXPIRED");
  assert.equal(rows[2].details.reasonChanged, true);
  assert.equal(rows[6].details.reasonCode, "STATUS_NOT_FOUND");
  assert.equal(rows[6].details.reasonSource, "helper_status");
  assert.equal(rows[6].details.receiptAgeMs, 3500);
  assert.equal(rows[6].details.statusGrants, 7);
  assert.equal(rows[8].details.previousReason, "WAIT_FAILED");
  assert.ok(rows[0].details.operationNumber > 0);
  for (const [index, row] of rows.entries()) {
    assert.equal(row.details.pollNumber, index + 1);
    assert.equal(row.details.slot, 2);
    assert.equal(row.details.generation, 5);
    assert.equal(row.details.reasonStreak, index === 8 ? undefined : index === 1 ? 2 : 1);
    assert.ok(!JSON.stringify(row).includes('"UNKNOWN"'));
  }
});
