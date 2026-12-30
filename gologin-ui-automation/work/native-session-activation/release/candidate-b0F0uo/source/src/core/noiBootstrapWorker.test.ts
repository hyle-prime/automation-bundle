import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";

const source = readFileSync("extensions/chatgpt-login-helper/noi-bootstrap-worker.js", "utf8");
const requestId = "11111111-1111-4111-8111-111111111111";
const command = { requestId, profileId: "a".repeat(24), region: "TH", protocol: "socks5" };

async function run(result: Record<string, unknown>, suppliedCommand: unknown = command, port = 38476, diagnostic?: Record<string, unknown>, requestDiagnostic?: Record<string, unknown>, frameDocuments: string[] = ["browser-doc", "browser-doc", "browser-doc"]) {
  let listener: (message: unknown, sender: unknown, respond: (value: unknown) => void) => boolean;
  const inputs: unknown[] = [], reports: Record<string, unknown>[] = [], hosts: string[] = [];
  const context = vm.createContext({
    setTimeout,
    chrome: { runtime: { id: "fixture-extension", onMessage: { addListener(value: typeof listener) { listener = value; } } },
      webNavigation: { async getFrame() { return { documentId: frameDocuments.shift() ?? "browser-doc" }; } } },
    GlaNativeBridgeClient: { createNativeBridgeTransport: ({ hostName }: { hostName: string }) => ({ async request(_path: string, body: Record<string, unknown>) {
      hosts.push(hostName);
      if (body.type === "noi_bootstrap_presence") return { ok: true, proxyCommand: suppliedCommand };
      reports.push(body); return { ok: true };
    } }) },
    NoiProxy: { async getReadinessDiagnostic() { return diagnostic; }, getRequestDiagnostic() { return requestDiagnostic; }, async requestProxy(input: unknown) {
      inputs.push(input);
      // Match the real API's strict, three-key input boundary.
      assert.deepEqual(Object.keys(input as object).sort(), ["protocol", "region", "requestId"]);
      return result;
    } }
  });
  vm.runInContext(source, context);
  const reply = await new Promise(resolve => {
    assert.equal(listener!({ type: "NOI_BOOTSTRAP_PRESENCE", nonce: "b".repeat(48), bootstrapAttemptId: "c".repeat(48),
      documentId: "doc", gla_port: port }, { id: "fixture-extension", frameId: 0, documentId: "browser-doc", tab: { id: 1 } }, resolve), true);
  });
  return { inputs, reports, reply, hosts };
}

test("a different browser document cannot trigger a bootstrap proxy request", async () => {
  const f = await run({ requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true }, command,
    38476, undefined, undefined, ["replacement-doc"]);
  assert.equal(f.inputs.length, 0);
  assert.equal(f.hosts.length, 0);
  assert.equal((f.reply as { reason?: string }).reason, "noi_bootstrap_document_changed");
});

test("navigation after presence cannot trigger a stale bootstrap proxy request", async () => {
  const f = await run({ requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true }, command,
    38476, undefined, undefined, ["browser-doc", "replacement-doc"]);
  assert.equal(f.inputs.length, 0);
  assert.equal(f.hosts.length, 1);
  assert.equal((f.reply as { reason?: string }).reason, "noi_bootstrap_document_changed");
});

test("navigation after proxy dispatch preserves receipt but does not acknowledge the stale document", async () => {
  const f = await run({ requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true }, command,
    38476, undefined, undefined, ["browser-doc", "browser-doc", "replacement-doc"]);
  assert.equal(f.inputs.length, 1);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0]?.code, "APPLIED");
  assert.equal((f.reply as { reason?: string }).reason, "noi_bootstrap_document_changed");
  assert.notEqual((f.reply as { proxyApplied?: boolean }).proxyApplied, true);
});

test("readiness diagnostics use only bounded fields when the app is not ready", async () => {
  const f = await run({ requestId, code: "APP_NOT_READY", acceptance: "NOT_SENT", ok: false }, command, 38477,
    { readinessState: "WAIT_WINDOWS", probeNative: "UNCONFIRMED", probeRank: "NOT_ALLOWED", probeAgeMs: 123,
      probeFailures: 2, probeTrigger: "startup", proxy: "private-endpoint", nextProbeInMs: -1 });
  assert.equal(f.reports[0]?.readinessState, "WAIT_WINDOWS");
  assert.equal(f.reports[0]?.probeNative, "UNCONFIRMED");
  assert.equal(f.reports[0]?.probeRank, "NOT_ALLOWED");
  assert.equal(f.reports[0]?.probeAgeMs, 123);
  assert.equal(f.reports[0]?.nextProbeInMs, undefined);
  assert.equal(JSON.stringify(f.reports).includes("private-endpoint"), false);
});

test("request diagnostics are allowlisted and emitted on UNAVAILABLE", async () => {
  const f = await run({ requestId, code: "UNAVAILABLE", acceptance: "NOT_SENT", ok: false }, command, 38477, undefined,
    { requestPhase: "complete", failurePhase: "lock", requestFailure: "lock_unavailable", queueWaitMs: 120,
      totalWaitMs: 250, proxy: "private-endpoint", session: "private-session", readyWaitMs: -1 });
  assert.equal(f.reports[0]?.failurePhase, "lock");
  assert.equal(f.reports[0]?.requestFailure, "lock_unavailable");
  assert.equal(f.reports[0]?.queueWaitMs, 120);
  assert.equal(f.reports[0]?.totalWaitMs, 250);
  assert.equal(f.reports[0]?.readyWaitMs, undefined);
  assert.doesNotMatch(JSON.stringify(f.reports), /private-endpoint|private-session/);
});

test("bootstrap selects only the relay for the originating Operator", async () => {
  const result = { requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true };
  const legacy = await run(result);
  const companion = await run(result, command, 38477);
  assert.deepEqual(legacy.hosts, ["com.gla_chatgpt_login_bridge", "com.gla_chatgpt_login_bridge"]);
  assert.deepEqual(companion.hosts, ["com.gla_chatgpt_login_bridge_autocreate", "com.gla_chatgpt_login_bridge_autocreate"]);
});

test("bootstrap sends exactly the proxy API fields and returns only sanitized outcome", async () => {
  const f = await run({ requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true, proxy: "private-endpoint", session: "private-session" });
  assert.equal(f.inputs.length, 1);
  assert.equal(f.reports[0]?.profileId, command.profileId);
  assert.equal(f.reports[0]?.code, "APPLIED");
  assert.equal(f.reports[0]?.ok, true);
  assert.equal((f.reply as { proxyApplied?: boolean })?.proxyApplied, true);
  assert.equal(JSON.stringify(f.reports).includes("private-"), false);
});

test("historical APPLIED cannot be reported as a current proxy success", async () => {
  const f = await run({ requestId, code: "APPLIED", acceptance: "ACCEPTED", ok: true, historical: true });
  assert.equal(f.inputs.length, 1);
  assert.equal(f.reports[0]?.code, "UNKNOWN");
  assert.equal(f.reports[0]?.ok, false);
});

test("malformed command does not invoke proxy API", async () => {
  const f = await run({}, { ...command, extra: "unexpected" });
  assert.equal(f.inputs.length, 0);
  assert.equal(f.reports.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(f.reply)), { ok: false, reason: "noi_bootstrap_command_invalid" });
});

test("unrecognized definite pre-dispatch failure is a fixed failed result", async () => {
  const f = await run({ requestId, code: "STORAGE_FULL", acceptance: "NOT_SENT", ok: false });
  assert.equal(f.reports[0]?.code, "FAILED");
  assert.equal(f.reports[0]?.acceptance, "NOT_SENT");
});

test("invalid proxy observations preserve their specific reason without copying response text", async () => {
  for (const [value, issue] of [
    [{ requestId, historical: true }, "historical_reply"],
    [{ requestId: "private-test-id" }, "wrong_request"],
    [{ requestId, code: "APPLIED", ok: false }, "invalid_applied"],
    [{ requestId, code: "private-test-code" }, "invalid_code"]
  ] as const) {
    const f = await run(value);
    assert.equal(f.reports[0]?.receiptIssue, issue);
    assert.equal(f.reports[0]?.ok, false);
    assert.equal(JSON.stringify(f.reports).includes("private-test"), false);
  }
});
