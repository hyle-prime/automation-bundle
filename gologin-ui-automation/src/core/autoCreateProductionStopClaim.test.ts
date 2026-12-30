import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Page } from "playwright";
import { createProductionStopAdapter } from "./autoCreateProduction.js";
import { createAutoCreateSuccessCleanupStore } from "./autoCreateSuccessCleanupStore.js";
import type { AutoCreatePersistedSlot } from "./autoCreateTypes.js";

const unsent = "AUTO_CREATE_STOP_NOT_DISPATCHED";
const spoof = () => Object.assign(new Error("ACK lost"), { code: unsent });
const uncertain = (error: unknown) => error instanceof Error && (!("code" in error) || error.code !== unsent);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "stop-claim-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner: AutoCreatePersistedSlot = {
    slot: 1, operationId: "synthetic-owner", ownerGeneration: 7, ownerRevision: 2,
    profileName: "synthetic-profile", profileId: "a".repeat(24),
    localProfileDirectory: "C:/synthetic/profile", noiProcessIdentity: "123:12345678901234567",
    networkMode: "noi", state: "CLEANUP_PENDING", closeReason: "terminal_success",
    closeIntentId: "synthetic-close", noiCloseDispatch: "may_have_run",
    loginAttempts: 1, proxyFailureCount: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
  };
  const open = () => createAutoCreateSuccessCleanupStore(root);
  await open().commitIntent(owner);
  const file = join(root, (await readdir(root)).find(name => name.endsWith(".json"))!);
  const record = async () => JSON.parse(await readFile(file, "utf8"));
  const stages: string[] = [];
  const receiver = {
    clicks: 0, running: true, current: true,
    verifyProcess: async () => true,
    dispatch: async (): Promise<unknown> => {
      receiver.clicks++;
      receiver.running = false;
      return true;
    },
    ack: async () => {},
    verifyAbsent: async () => !receiver.running
  };
  // Keep the real adapter, journal, row verification and Stop helper. Only the
  // external session, process inventory, and renderer are synthetic.
  const snapshot = () => {
    const text = owner.profileName + "\n" + (receiver.running ? "Stop" : "Run");
    return { connected: true, renderedText: text, rowText: text, cellTexts: [], html: owner.profileId };
  };
  const button = {
    filter: () => button, count: async () => 1,
    evaluate: async (_fn: unknown, args: unknown) => {
      assert.deepEqual(args, { name: owner.profileName, id: owner.profileId });
      return receiver.dispatch();
    }
  };
  const rows = {
    first: () => rows, nth: () => rows, waitFor: async () => {},
    evaluateAll: async () => [{ index: 0, snapshot: snapshot() }],
    evaluate: async () => snapshot(), getByRole: () => button
  };
  const page = {
    url: () => "https://synthetic.invalid/#/profileList",
    locator: (selector: string) => selector === "div.gologin-table-row" ? rows : { count: async () => 0 },
    waitForFunction: async (_fn: unknown, args?: unknown) => { if (args) await receiver.ack(); }
  } as unknown as Page;
  const run = () => createProductionStopAdapter({
    logger: { async write(entry) { stages.push((entry.details as { stage: string }).stage); } },
    checks: () => receiver,
    getPage: async () => page,
    withGoLoginUi: (_operation, signal, task) => task(signal),
    successCleanupStore: open(), timeoutMs: 100
  })(structuredClone(owner), new AbortController().signal, () => receiver.current);
  return { open, owner, run, receiver, record, file, stages };
}

test("success Stop retries after the final process guard fails without dispatch", async t => {
  const f = await fixture(t);
  let probes = 0;
  f.receiver.verifyProcess = async () => ++probes !== 2;
  await assert.rejects(f.run(), { code: unsent });
  assert.equal(f.receiver.clicks, 0);
  assert.equal((await f.record()).dispatch, "intent");
  await f.run();
  assert.equal(f.receiver.clicks, 1);
  assert.equal((await f.record()).dispatch, "may_have_run");
  assert.equal(f.stages.at(-1), "stop_process_absent");
});

test("only an explicit renderer rejection permits a fresh Stop attempt", async t => {
  const f = await fixture(t);
  const click = f.receiver.dispatch;
  f.receiver.dispatch = async () => false;
  await assert.rejects(f.run(), { code: unsent });
  assert.equal(f.receiver.clicks, 0);
  f.receiver.dispatch = click;
  await f.run();
  assert.equal(f.receiver.clicks, 1);
});

for (const failure of ["missing reply", "renderer", "ACK", "physical receipt"] as const) {
  test("success Stop keeps its claim and suppresses a false unsent code after " + failure, async t => {
    const f = await fixture(t);
    if (failure === "missing reply") f.receiver.dispatch = async () => { f.receiver.clicks++; };
    if (failure === "renderer") f.receiver.dispatch = async () => { f.receiver.clicks++; throw spoof(); };
    if (failure === "ACK") f.receiver.ack = async () => { throw spoof(); };
    if (failure === "physical receipt") f.receiver.verifyAbsent = async () => { throw spoof(); };
    await assert.rejects(f.run(), uncertain);
    assert.equal(f.receiver.clicks, 1);
    assert.equal(f.stages.at(-1), "close_unconfirmed");
    f.receiver.running = true;
    await f.open().commitIntent(f.owner);
    await assert.rejects(f.run(), uncertain);
    assert.equal(f.receiver.clicks, 1);
    assert.equal((await f.record()).dispatch, "may_have_run");
  });
}

test("a stale renderer rejection cannot release a Stop claim", async t => {
  const f = await fixture(t);
  f.receiver.dispatch = async () => { f.receiver.current = false; return false; };
  await assert.rejects(f.run(), uncertain);
  assert.equal(f.receiver.clicks, 0);
  assert.equal(await f.open().claimDispatch(f.owner), false);
});

test("a failed unsent rollback must not tell the supervisor to retry", async t => {
  const f = await fixture(t);
  f.receiver.dispatch = async () => { await writeFile(f.file, "{corrupt"); return false; };
  await assert.rejects(f.run(), uncertain);
  assert.equal(f.receiver.clicks, 0);
  assert.equal(await readFile(f.file, "utf8"), "{corrupt");
  await assert.rejects(f.open().claimDispatch(f.owner), /malformed/);
});

test("deadline Stop cannot mistake a forged post-click ACK error for proof of non-dispatch", async t => {
  const f = await fixture(t);
  f.owner.closeReason = "slot_expired";
  f.receiver.ack = async () => { throw spoof(); };
  await assert.rejects(f.run(), uncertain);
  assert.equal(f.receiver.clicks, 1);
  assert.equal(f.stages.at(-1), "close_unconfirmed");
});

test("a stale callback cannot revoke the next claim for the same owner", async t => {
  const f = await fixture(t);
  const stale = await f.open().claimStop(f.owner);
  assert.ok(stale);
  await stale.releaseUndispatched(() => true);
  const current = await f.open().claimStop(f.owner);
  assert.ok(current);
  const saved = await f.record();
  await assert.rejects(stale.releaseUndispatched(() => true));
  assert.deepEqual(await f.record(), saved);
  assert.equal(await f.open().claimStop(f.owner), undefined);
});

test("legacy claims stay consumed across repeated success and restart", async t => {
  const f = await fixture(t);
  assert.equal(await f.open().claimDispatch(f.owner), true);
  const previous = await f.record();
  assert.equal(previous.version, 1);
  await f.open().commitIntent(f.owner);
  await assert.rejects(f.run(), uncertain);
  assert.equal(f.receiver.clicks, 0);
  assert.deepEqual(await f.record(), previous);
});

test("only one concurrent Stop claim wins, and a failed release cannot be reused", async t => {
  const f = await fixture(t);
  const claims = await Promise.all(Array.from({ length: 4 }, () => f.open().claimStop(f.owner)));
  const winners = claims.filter(claim => claim !== undefined);
  assert.equal(winners.length, 1);
  const claim = winners[0]!;
  await assert.rejects(claim.releaseUndispatched(() => false));
  await assert.rejects(claim.releaseUndispatched(() => true));
  assert.equal(await f.open().claimStop(f.owner), undefined);
});

test("a delayed rejection cannot clear an independently replaced claim for the same identity", async t => {
  const f = await fixture(t);
  const intent = await f.record();
  f.receiver.dispatch = async () => {
    // Simulate an independent recovery replacing the file during the renderer request.
    await writeFile(f.file, JSON.stringify(intent));
    assert.ok(await f.open().claimStop(f.owner));
    return false;
  };
  await assert.rejects(f.run(), uncertain);
  assert.equal(f.receiver.clicks, 0);
  assert.equal(await f.open().claimStop(f.owner), undefined);
});
