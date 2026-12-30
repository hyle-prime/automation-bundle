import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readAssignmentLedgerForTest,
  finalizeAssignmentOnce,
  recordAccountAssignmentResult,
  reserveAccountAssignments
} from "./core/accountAssignmentLedger.js";

const account = {
  username: "account@example.invalid",
  password: "test-password",
  totpSecret: "JBSWY3DPEHPK3PXP"
};

test("account assignment ledger blocks cross-run reuse without persisting credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-ledger-"));
  const paths = {
    secretPath: join(directory, "secret.json"),
    ledgerPath: join(directory, "ledger.json")
  };
  try {
    await reserveAccountAssignments([{ account: { ...account }, profile: "profile-001" }], { paths, jobId: "job-1" });
    await assert.rejects(
      () => reserveAccountAssignments([{ account: { ...account }, profile: "profile-002" }], { paths, jobId: "job-2" }),
      /already assigned.*allowAccountReuse is false/
    );
    const raw = await readFile(paths.ledgerPath, "utf8");
    assert.doesNotMatch(raw, /account@example\.invalid|test-password|JBSWY3DPEHPK3PXP/);
    const reused = await reserveAccountAssignments(
      [{ account: { ...account }, profile: "profile-002" }],
      { paths, jobId: "job-3", allowAccountReuse: true }
    );
    assert.equal(reused[0]?.profile, "profile-002");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("assignment result update is idempotent and bound to the original profile", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-result-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    const [reserved] = await reserveAccountAssignments(
      [{ account: { ...account }, profile: "profile-001" }],
      { paths, jobId: "job-1" }
    );
    const updated = await recordAccountAssignmentResult(reserved!.correlationId, "success", {
      paths, profile: "profile-001", jobId: "job-1"
    });
    assert.equal(updated.result, "success");
    assert.equal((await recordAccountAssignmentResult(reserved!.correlationId, "success", {
      paths, profile: "profile-001", jobId: "job-1"
    })).result, "success");
    for (const result of ["failed", "unknown", "reserved"] as const) {
      await assert.rejects(recordAccountAssignmentResult(reserved!.correlationId, result, {
        paths, profile: "profile-001", jobId: "job-1"
      }), /terminal result conflicts/);
    }
    assert.equal((await readAssignmentLedgerForTest(paths.ledgerPath))?.assignments[reserved!.correlationId]?.result, "success");
    await assert.rejects(recordAccountAssignmentResult(reserved!.correlationId, "failed", {
      paths, profile: "profile-002"
    }), /profile changed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy reservation generates an ID while explicit owner reservation preserves its ID", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-owner-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    const [legacy] = await reserveAccountAssignments([{ account, profile: "legacy" }], { paths });
    assert.match(legacy!.jobId, /^[a-f0-9-]{36}$/);
    const [owned] = await reserveAccountAssignments([{ account, profile: "owned" }], {
      paths, allowAccountReuse: true, jobId: "slot-operation"
    });
    assert.equal(owned!.jobId, "slot-operation");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("effect finalization migrates v1, returns one receipt and rejects conflicting replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-effect-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    const [reserved] = await reserveAccountAssignments([{ account, profile: "profile-001" }],
      { paths, jobId: "operation-001" });
    const input = { correlationId: reserved!.correlationId, profile: "profile-001", jobId: "operation-001",
      effectId: "effect_12345678901234567890", result: "success" as const, paths };
    const first = await finalizeAssignmentOnce(input);
    const replay = await finalizeAssignmentOnce(input);
    assert.equal(replay.receiptId, first.receiptId);
    assert.equal((await readAssignmentLedgerForTest(paths.ledgerPath))?.version, 2);
    await assert.rejects(finalizeAssignmentOnce({ ...input, result: "failed" }), /receipt conflicts|terminal result conflicts/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
