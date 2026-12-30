import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNoiNavigationJournalTrial } from "./noiNavigationJournalTrial.js";

test("durable navigation receipt survives restart and changed document", async () => {
  const dir = await mkdtemp(join(tmpdir(), "noi-navigation-test-")), path = join(dir, "journal.json");
  const owner = { profileId: "a".repeat(24), operationId: "op", generation: 3, revision: 1 };
  const claim = { nonce: "secret-nonce", bootstrapAttemptId: "secret-attempt", tabId: 1, documentId: "secret-document" };
  const signal = new AbortController().signal;
  try {
    const a = createNoiNavigationJournalTrial(path), b = createNoiNavigationJournalTrial(path);
    const concurrent = await Promise.all([a.reserve(owner, claim, signal), b.reserve(owner, claim, signal)]);
    assert.deepEqual(concurrent.sort(), ["exists", "reserved"]);
    assert.equal(await createNoiNavigationJournalTrial(path).reserve(owner, { ...claim, documentId: "new", tabId: 2 }, signal), "exists");
    const contents = await readFile(path, "utf8");
    for (const secret of [claim.nonce, claim.bootstrapAttemptId, claim.documentId]) assert.equal(contents.includes(secret), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("aborted operation cannot reserve navigation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "noi-navigation-test-"));
  try {
    const controller = new AbortController(); controller.abort();
    const journal = createNoiNavigationJournalTrial(join(dir, "journal.json"));
    assert.equal(await journal.reserve({ profileId: "a".repeat(24), operationId: "op", generation: 1, revision: 1 },
      { nonce: "n", bootstrapAttemptId: "b", tabId: 0, documentId: "d" }, controller.signal), "rejected");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
