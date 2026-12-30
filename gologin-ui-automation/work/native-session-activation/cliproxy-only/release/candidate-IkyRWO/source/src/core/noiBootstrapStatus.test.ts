import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

type Row = Record<string, unknown>;
const source = readFileSync("extensions/chatgpt-login-helper/noi-bootstrap-worker.js", "utf8");
const identity = { requestId: "12345678-1234-4234-9234-123456789abc", profileId: "a".repeat(24) };
const command = { ...identity, region: "TH", protocol: "socks5" };
const pending = { requestId: identity.requestId, code: "PENDING", acceptance: "ACCEPTED", ok: false };
const applied = { ...pending, code: "APPLIED", ok: true };
const statusGrant = { ok: true, proxyStatusRequest: identity };
const issue = { ok: true, proxyCommand: command };

function fixture() {
  let listener!: (message: Row, sender: Row, send: (v: Row) => void) => void;
  const f = {
    document: "doc-a", starts: 0, requestOptions: [] as Row[], reads: [] as string[], reports: [] as Row[], presences: [] as Row[],
    ack: true, grant: statusGrant as Row, result: applied as Row,
    read: async (): Promise<Row> => f.result,
    send: (grant: Row = statusGrant) => new Promise<Row>(resolve => {
      f.grant = grant;
      listener({ type: "NOI_BOOTSTRAP_PRESENCE", nonce: "job", bootstrapAttemptId: "attempt",
        documentId: "untrusted", gla_port: 38477 },
      { id: "helper", tab: { id: 8 }, frameId: 0, documentId: "doc-a" }, resolve);
    }),
  };
  function restart() {
    runInNewContext(source, {
      chrome: {
        runtime: { id: "helper", onMessage: { addListener(fn: typeof listener) { listener = fn; } } },
        webNavigation: { getFrame: async () => ({ documentId: f.document }) },
      },
      GlaNativeBridgeClient: { createNativeBridgeTransport: () => ({
        async request(_route: string, message: Row) {
          if (message.type === "noi_bootstrap_presence") { f.presences.push(message); return f.grant; }
          f.reports.push(message);
          return { ok: f.ack };
        },
      }) },
      NoiProxy: {
        async requestProxy(options: Row) { f.starts++; f.requestOptions.push(options); return pending; },
        async getRequestStatus(id: string) { f.reads.push(id); return f.read(); },
      },
      setTimeout: (fn: () => void) => fn(),
    });
  }
  restart();
  return Object.assign(f, { restart });
}

test("bootstrap PENDING waits for fresh grants, survives worker restart and never retries start", async () => {
  const f = fixture();
  const initial = await f.send(issue);
  assert.equal(initial.proxyApplied, false);
  assert.equal(initial.proxyCommand, undefined, "bootstrap page must continue sending presence");
  assert.deepEqual(f.reads, []);
  assert.equal(f.reports[0]?.code, "PENDING");
  f.restart();
  f.result = pending;
  assert.equal((await f.send()).proxyApplied, false);
  f.result = applied;
  assert.equal((await f.send()).proxyApplied, true);
  assert.deepEqual(f.reads, [identity.requestId, identity.requestId]);
  assert.equal(f.starts, 1);
  assert.deepEqual(f.reports.map(r => r.code), ["PENDING", "PENDING", "APPLIED"]);
  for (const r of f.reports) {
    assert.equal(r.documentId, "doc-a");
    assert.equal(r.profileId, identity.profileId);
    assert.equal(r.requestId, identity.requestId);
    assert.equal(r.bootstrapAttemptId, "attempt");
  }
});

test("bootstrap status cannot publish absent, historical, contradictory or failed reads", async () => {
  const f = fixture();
  for (const result of [{ ...applied, historical: true }, { ...applied, requestId: "other" },
    { ...applied, ok: false }, { ...pending, code: "NOT_FOUND", acceptance: "NOT_SENT" },
    { ...pending, code: "UNKNOWN" }, { ...pending, code: "BUSY", acceptance: "NOT_SENT" }]) {
    f.result = result;
    assert.notEqual((await f.send()).proxyApplied, true);
  }
  f.read = async () => { throw Error("storage unavailable"); };
  assert.notEqual((await f.send()).proxyApplied, true);
  assert.equal(f.reads.length, 7);
  assert.equal(f.reports.length, 0);
  assert.equal(f.starts, 0);
});

test("bootstrap cannot send stale status after navigation or use an unconfirmed ACK", async () => {
  const f = fixture();
  f.ack = false;
  assert.equal((await f.send()).reason, "noi_bootstrap_receipt_unconfirmed");
  assert.equal(f.reports.length, 1);
  f.ack = true;
  f.read = async () => { f.document = "doc-b"; return applied; };
  assert.equal((await f.send()).reason, "noi_bootstrap_document_changed");
  assert.equal(f.reports.length, 1);
  assert.equal(f.starts, 0);
});

test("bootstrap rejects conflicting grants, denied commands and extra fields before any effect", async () => {
  const f = fixture();
  for (const grant of [{ ...issue, ...statusGrant }, { ...issue, ok: false },
    { ok: true, proxyStatusRequest: command }, { ...statusGrant, ok: false }]) {
    assert.equal((await f.send(grant)).ok, false);
  }
  assert.equal(f.starts, 0);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.reports, []);
});

test("bootstrap status reports terminal failure without replay", async () => {
  const f = fixture();
  f.result = { ...pending, code: "FAILED" };
  assert.equal((await f.send()).proxyApplied, false);
  assert.equal(f.reports[0]?.code, "FAILED");
  assert.equal(f.starts, 0);
});


test("dispatch receipt identifiers are echoed only for original commands", async () => {
  const f = fixture();
  const dispatchId = "b".repeat(32);
  await f.send({ ok: true, proxyCommand: { ...command, dispatchId } });
  assert.equal(f.reports.at(-1)?.dispatchId, dispatchId);
  assert.deepEqual(Object.keys(f.requestOptions[0]).sort(), ["protocol", "region", "requestId"]);
  await f.send(statusGrant);
  assert.equal(Object.hasOwn(f.reports.at(-1)!, "dispatchId"), false);
  assert.equal(f.starts, 1);
});

test("status issues are isolated from receipts and carried on the next presence", async () => {
  for (const [result, reason] of [
    [{ ...pending, historical: true }, "historical_reply"],
    [{ ...pending, requestId: "unrelated" }, "wrong_request"],
    [{ ...pending, code: "NOT_FOUND" }, "not_found"],
    [{ ...pending, code: "BUSY" }, "busy"],
    [{ ...pending, code: "UNKNOWN" }, "no_detail"],
    [{ ...pending, code: "private-invalid-code" }, "invalid_code"],
    [{ ...pending, acceptance: "REFUSED" }, "bad_acceptance"],
    [{ ...pending, ok: true }, "bad_flag"],
    [undefined, "read_exception"]
  ] as const) {
    const f = fixture();
    f.read = async () => { if (!result) throw new Error("private-error"); return result; };
    await f.send();
    assert.equal(f.reports.length, 0);
    await f.send({ ok: true });
    assert.equal(f.presences[1]?.statusIssue, reason);
    assert.equal(f.presences[1]?.statusRequestId, identity.requestId);
    await f.send({ ok: true });
    assert.equal(f.presences[2]?.statusIssue, undefined);
    assert.doesNotMatch(JSON.stringify(f.presences), /private-|unrelated/);
    assert.equal(f.starts, 0);
  }
});
