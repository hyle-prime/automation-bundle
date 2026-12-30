import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, access, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { atomicUpdateJson } from "./utils/atomicFile.js";
import {
  readAssignmentLedgerForTest,
  readAccountAssignment,
  migrateAssignmentLedgerV2,
  bindLegacyAssignmentSecret,
  finalizeAssignmentOnce,
  recordAccountAssignmentResult,
  reserveAccountAssignments
} from "./core/accountAssignmentLedger.js";

const account = {
  username: "account@example.invalid",
  password: "test-password",
  totpSecret: "JBSWY3DPEHPK3PXP"
};

for (const action of ["read", "reserve"] as const) test(`missing assignment secret fails closed on ${action}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-missing-secret-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    await reserveAccountAssignments([{ account: { ...account }, profile: "profile-001" }], { paths, jobId: "job-1" });
    const before = await readFile(paths.ledgerPath, "utf8");
    await unlink(paths.secretPath);
    await assert.rejects(action === "read" ? readAccountAssignment(account.username, paths)
      : reserveAccountAssignments([{ account: { ...account }, profile: "profile-002" }], { paths, jobId: "job-2" }));
    assert.equal(await readFile(paths.ledgerPath, "utf8"), before);
    await assert.rejects(access(paths.secretPath));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

for (const mode of ["replaced-secret", "unbound-legacy"] as const) test(`${mode} cannot silently change account identity`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-secret-binding-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    await reserveAccountAssignments([{ account: { ...account }, profile: "profile-001" }], { paths, jobId: "job-1" });
    const ledger = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    if (mode === "unbound-legacy") { delete ledger.secretFingerprint; await writeFile(paths.ledgerPath, JSON.stringify(ledger)); }
    else await writeFile(paths.secretPath, JSON.stringify({ version: 1, secret: Buffer.alloc(32, 9).toString("base64") }));
    const evidence = await readFile(paths.ledgerPath, "utf8");
    await assert.rejects(readAccountAssignment(account.username, paths));
    await assert.rejects(reserveAccountAssignments([{ account: { ...account }, profile: "profile-002" }], { paths, jobId: "job-2" }));
    assert.equal(await readFile(paths.ledgerPath, "utf8"), evidence);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a malformed assignment entry fails closed without rewriting the ledger", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-malformed-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    const [entry] = await reserveAccountAssignments([{ account: { ...account }, profile: "profile-001" }], { paths, jobId: "job-1" });
    const ledger = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    ledger.assignments[entry!.correlationId].correlationId = "different-correlation";
    const evidence = JSON.stringify(ledger);
    await writeFile(paths.ledgerPath, evidence, "utf8");
    await assert.rejects(readAccountAssignment(account.username, paths));
    await assert.rejects(reserveAccountAssignments([{ account: { ...account }, profile: "profile-002" }], { paths, jobId: "job-2" }));
    assert.equal(await readFile(paths.ledgerPath, "utf8"), evidence);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a malformed assignment secret cannot initialize a new ledger", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-invalid-secret-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    const evidence = JSON.stringify({ version: 1, secret: "invalid" });
    await writeFile(paths.secretPath, evidence, "utf8");
    await assert.rejects(reserveAccountAssignments([{ account, profile: "profile-001" }], { paths, jobId: "job-1" }));
    assert.equal(await readFile(paths.secretPath, "utf8"), evidence);
    await assert.rejects(access(paths.ledgerPath));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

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
    assert.equal((await readAccountAssignment(account.username, paths))?.jobId, "operation-001");
    await assert.rejects(finalizeAssignmentOnce({ ...input, result: "failed" }), /receipt conflicts|terminal result conflicts/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("v2 migration preserves the account identity binding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-binding-migration-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    const [entry] = await reserveAccountAssignments([{ account, profile: "profile-001" }], { paths, jobId: "job-1" });
    const before = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    await migrateAssignmentLedgerV2(paths);
    const after = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    assert.equal(after.secretFingerprint, before.secretFingerprint);
    assert.equal((await readAccountAssignment(account.username, paths))?.correlationId, entry!.correlationId);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a mismatched finalization receipt key cannot authorize a second effect", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-receipt-conflict-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    const [entry] = await reserveAccountAssignments([{ account, profile: "profile-001" }], { paths, jobId: "job-1" });
    const input = { correlationId: entry!.correlationId, profile: "profile-001", jobId: "job-1",
      effectId: "effect_12345678901234567890", result: "success" as const, paths };
    await finalizeAssignmentOnce(input);
    const ledger = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    ledger.receipts = { "incorrect-key": ledger.receipts[input.effectId] };
    const evidence = JSON.stringify(ledger);
    await writeFile(paths.ledgerPath, evidence, "utf8");
    await assert.rejects(finalizeAssignmentOnce(input));
    assert.equal(await readFile(paths.ledgerPath, "utf8"), evidence);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an empty v2 migration permits the first verified reservation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-empty-migration-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    await migrateAssignmentLedgerV2(paths);
    const [entry] = await reserveAccountAssignments([{ account, profile: "profile-001" }], { paths, jobId: "job-1" });
    assert.equal((await readAccountAssignment(account.username, paths))?.correlationId, entry!.correlationId);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("legacy binding requires evidence for every account and preserves assignments", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-reconcile-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    const second = { ...account, username: "second@example.invalid" };
    const entries = await reserveAccountAssignments([{ account, profile: "profile-001" },
      { account: second, profile: "profile-002" }], { paths, jobId: "job-1" });
    const legacy = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    delete legacy.secretFingerprint;
    const evidence = JSON.stringify(legacy);
    await writeFile(paths.ledgerPath, evidence, "utf8");
    for (const names of [[account.username], [account.username, "wrong@example.invalid"],
      [account.username, account.username]]) {
      await assert.rejects(bindLegacyAssignmentSecret(names, paths));
      assert.equal(await readFile(paths.ledgerPath, "utf8"), evidence);
    }
    await bindLegacyAssignmentSecret([second.username, account.username], paths);
    assert.equal((await readAccountAssignment(account.username, paths))?.correlationId, entries[0]?.correlationId);
    assert.equal((await readAccountAssignment(second.username, paths))?.correlationId, entries[1]?.correlationId);
    const after = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    assert.deepEqual(after.assignments, legacy.assignments);
    assert.doesNotMatch(JSON.stringify(after), /second@example\.invalid|account@example\.invalid/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("legacy binding refuses a secret changed while waiting for the ledger lock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gla-account-bind-race-"));
  const paths = { secretPath: join(directory, "secret.json"), ledgerPath: join(directory, "ledger.json") };
  try {
    await reserveAccountAssignments([{ account, profile: "profile-001" }], { paths, jobId: "job-1" });
    const legacy = JSON.parse(await readFile(paths.ledgerPath, "utf8"));
    delete legacy.secretFingerprint;
    const evidence = JSON.stringify(legacy);
    await writeFile(paths.ledgerPath, evidence, "utf8");
    let release!: () => void, entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { entered = resolve; });
    const holder = atomicUpdateJson<any>(paths.ledgerPath, "fixture-lock", (_): _ is any => true,
      () => { throw new Error("missing fixture"); }, async state => { entered(); await blocked; return state; });
    await locked;
    let reachedLedger!: () => void;
    const bindingReachedLedger = new Promise<void>(resolve => { reachedLedger = resolve; });
    const rejected = assert.rejects(bindLegacyAssignmentSecret([account.username], {
      secretPath: paths.secretPath,
      get ledgerPath() { reachedLedger(); return paths.ledgerPath; }
    }), /Assignment identity changed/);
    try {
      await Promise.race([bindingReachedLedger, rejected.then(() => {
        throw new Error("Binding settled before reaching the held ledger lock.");
      })]);
      const replacement = join(directory, "replacement-secret.json");
      await writeFile(replacement, JSON.stringify({ version: 1, secret: Buffer.alloc(32, 9).toString("base64") }));
      await rename(replacement, paths.secretPath);
    } finally { release(); await holder; }
    await rejected;
    assert.deepEqual(JSON.parse(await readFile(paths.ledgerPath, "utf8")), legacy);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
