import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reserveAccountAssignments } from "./core/accountAssignmentLedger.js";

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
